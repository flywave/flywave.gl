/* Copyright (C) 2026 flywave.gl contributors */

// @ts-nocheck — TSL node types in @types/three are stricter than the runtime API.

/**
 * P-C: wave/subgroup intrinsics exposed by three r187 (`SubgroupFunctionNode`).
 *
 * Probes every control primitive a VSM port would want: ballot, all/any,
 * add/inclusive/exclusive, broadcast, elect, min/max/xor/mul — in compute and
 * in fragment — plus one wave-aggregated atomic allocation and a 1024-element
 * exclusive prefix sum built on subgroup scans.
 *
 * The device must expose the `subgroups` feature. When it does not, the
 * subgroup kernels fail compilation and the exact error text is reported.
 */

import {
    Mesh,
    MeshBasicNodeMaterial,
    NearestFilter,
    NoColorSpace,
    OrthographicCamera,
    PlaneGeometry,
    RGBAFormat,
    RenderTarget,
    Scene,
    StorageBufferAttribute,
    UnsignedByteType
} from "three/webgpu";
import {
    Fn,
    If,
    Loop,
    atomicAdd,
    countLeadingZeros,
    countOneBits,
    float,
    globalId,
    localId,
    min,
    screenCoordinate,
    select,
    shiftLeft,
    storage,
    subgroupAdd,
    subgroupAll,
    subgroupAny,
    subgroupBallot,
    subgroupBroadcast,
    subgroupBroadcastFirst,
    subgroupElect,
    subgroupExclusiveAdd,
    subgroupInclusiveAdd,
    subgroupMax,
    subgroupMin,
    subgroupMul,
    subgroupXor,
    uint,
    workgroupArray,
    workgroupBarrier
} from "three/tsl";

import {
    type GpuErrorTracker,
    type ProbeResult,
    type ShaderCapture,
    findSnippet,
    packBitsToBytes,
    settleDevice,
    sleep,
    unpackBits
} from "./probeShared";

const THREADS = 256;
const RECORD_SLOTS = 20;

const popcount = (words: number[]): number => {
    let total = 0;
    for (const word of words) {
        let v = word >>> 0;
        while (v !== 0) {
            v &= v - 1;
            total++;
        }
    }
    return total;
};

const xorRange = (n: number): number => {
    let value = 0;
    for (let i = 0; i < n; i++) value ^= i;
    return value >>> 0;
};

const boolToUint = (condition: any): any => select(condition, uint(1), uint(0));

const makeFullscreenSetup = (material: MeshBasicNodeMaterial) => {
    const scene = new Scene();
    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    camera.position.z = 1;
    const quad = new Mesh(new PlaneGeometry(2, 2), material);
    quad.frustumCulled = false;
    scene.add(quad);
    return { scene, camera };
};

const makeTarget = (width: number, height: number): RenderTarget => {
    const target = new RenderTarget(width, height, {
        format: RGBAFormat,
        type: UnsignedByteType,
        minFilter: NearestFilter,
        magFilter: NearestFilter,
        depthBuffer: false,
        stencilBuffer: false
    });
    target.texture.colorSpace = NoColorSpace;
    return target;
};

/** Shared TSL prologue: subgroup size and lane index, computed on the GPU. */
const makeSubgroupPrelude = () => {
    const ballotAll = subgroupBallot(uint(1).equal(uint(1)));
    const size = countOneBits(ballotAll.x)
        .add(countOneBits(ballotAll.y))
        .add(countOneBits(ballotAll.z))
        .add(countOneBits(ballotAll.w))
        .toVar();
    const lane = subgroupExclusiveAdd(uint(1)).toVar();
    return { ballotAll, size, lane };
};

export async function runProbeC(
    renderer: any,
    capture: ShaderCapture,
    tracker: GpuErrorTracker
): Promise<ProbeResult[]> {
    const results: ProbeResult[] = [];
    const device = renderer?.backend?.device;
    const features: string[] = [...(device?.features ?? [])];
    const subgroupFeatures = features.filter(name => name.includes("subgroup"));
    const mark = tracker.mark();
    const featureDescription =
        `device.features subgroup*=[${subgroupFeatures.join(", ")}]` +
        `, renderer.hasFeature('subgroups')=${renderer.hasFeature("subgroups")}`;

    // ---------------------------------------------------------------------
    // P-C.1: compute-stage subgroup semantics.
    // ---------------------------------------------------------------------
    const recordAttribute = new StorageBufferAttribute(THREADS * RECORD_SLOTS, 1, Uint32Array);
    const recordNode = storage(recordAttribute, "uint", THREADS * RECORD_SLOTS);
    const cCapture = capture.mark();
    const computeKernel = Fn(() => {
        const { ballotAll, size, lane } = makeSubgroupPrelude();
        const base = localId.x.mul(uint(RECORD_SLOTS));
        const addAll = subgroupAdd(uint(1));
        const inclusive = subgroupInclusiveAdd(uint(1));
        const broadcast = subgroupBroadcast(lane.mul(uint(10)).add(uint(7)), uint(3));
        const broadcastFirst = subgroupBroadcastFirst(lane.mul(uint(10)).add(uint(7)));
        const ballotZero = subgroupBallot(lane.equal(uint(0)));
        const zeroPopcount = countOneBits(ballotZero.x)
            .add(countOneBits(ballotZero.y))
            .add(countOneBits(ballotZero.z))
            .add(countOneBits(ballotZero.w));
        recordNode.element(base).assign(localId.x);
        recordNode.element(base.add(uint(1))).assign(lane);
        recordNode.element(base.add(uint(2))).assign(size);
        recordNode.element(base.add(uint(3))).assign(ballotAll.x);
        recordNode.element(base.add(uint(4))).assign(ballotAll.y);
        recordNode.element(base.add(uint(5))).assign(ballotAll.z);
        recordNode.element(base.add(uint(6))).assign(ballotAll.w);
        recordNode.element(base.add(uint(7))).assign(addAll);
        recordNode.element(base.add(uint(8))).assign(inclusive);
        recordNode.element(base.add(uint(9))).assign(broadcast);
        recordNode.element(base.add(uint(10))).assign(broadcastFirst);
        recordNode.element(base.add(uint(11))).assign(zeroPopcount);
        recordNode.element(base.add(uint(12))).assign(boolToUint(subgroupAll(lane.lessThan(size))));
        recordNode.element(base.add(uint(13))).assign(boolToUint(subgroupAny(lane.equal(uint(0)))));
        recordNode.element(base.add(uint(14))).assign(subgroupMin(lane));
        recordNode.element(base.add(uint(15))).assign(subgroupMax(lane));
        recordNode.element(base.add(uint(16))).assign(subgroupXor(lane));
        recordNode.element(base.add(uint(17))).assign(subgroupMul(uint(1)));
        recordNode.element(base.add(uint(18))).assign(boolToUint(subgroupElect()));
        recordNode.element(base.add(uint(19))).assign(uint(0));
    })().computeKernel([THREADS, 1, 1]);

    try {
        renderer.compute(computeKernel, [1, 1, 1]);
    } catch (error) {
        tracker.push(`subgroup compute kernel: ${(error as Error)?.message ?? String(error)}`);
    }
    let records = new Uint32Array(0);
    try {
        records = new Uint32Array(
            await renderer.getArrayBufferAsync(
                recordAttribute,
                null,
                0,
                THREADS * RECORD_SLOTS * 4
            )
        );
    } catch (error) {
        tracker.push(`subgroup record readback: ${(error as Error)?.message ?? String(error)}`);
    }
    await settleDevice(renderer);
    const computeErrors = tracker.since(mark);

    let subgroupSize = 0;
    const sizeCounts = new Map<number, number>();
    if (records.length >= THREADS * RECORD_SLOTS) {
        for (let i = 0; i < THREADS; i++) {
            const size = records[i * RECORD_SLOTS + 2];
            sizeCounts.set(size, (sizeCounts.get(size) ?? 0) + 1);
            if (subgroupSize === 0) subgroupSize = size;
        }
    }
    const failures: string[] = [];
    let electOk = true;
    if (records.length >= THREADS * RECORD_SLOTS && subgroupSize > 0) {
        const laneOwners = new Map<number, number>();
        for (let i = 0; i < THREADS; i++) {
            const o = i * RECORD_SLOTS;
            const lane = records[o + 1];
            const size = records[o + 2];
            const expectedXor = xorRange(size);
            if (lane !== i % size) failures.push(`local=${i} lane=${lane} expected=${i % size}`);
            if (records[o + 7] !== size) failures.push(`local=${i} subgroupAdd=${records[o + 7]}`);
            if (records[o + 8] !== lane + 1) failures.push(`local=${i} inclusiveAdd`);
            if (records[o + 9] !== 37) failures.push(`local=${i} broadcast`);
            if (records[o + 10] !== 7) failures.push(`local=${i} broadcastFirst`);
            if (records[o + 11] !== 1) failures.push(`local=${i} ballotZeroPopcount`);
            if (records[o + 12] !== 1) failures.push(`local=${i} subgroupAll(lane<size)`);
            if (records[o + 13] !== 1) failures.push(`local=${i} subgroupAny(lane==0)`);
            if (records[o + 14] !== 0) failures.push(`local=${i} subgroupMin`);
            if (records[o + 15] !== size - 1) failures.push(`local=${i} subgroupMax`);
            if (records[o + 16] !== expectedXor) failures.push(`local=${i} subgroupXor`);
            if (records[o + 17] !== 1) failures.push(`local=${i} subgroupMul`);
            if (popcount([records[o + 3], records[o + 4], records[o + 5], records[o + 6]]) !== size) {
                failures.push(`local=${i} ballot popcount`);
            }
            const subgroupId = Math.floor(i / size);
            if (records[o + 18] === 1) {
                laneOwners.set(subgroupId, (laneOwners.get(subgroupId) ?? 0) + 1);
            }
        }
        const expectedSubgroups = Math.floor(THREADS / subgroupSize);
        for (let s = 0; s < expectedSubgroups; s++) {
            if (laneOwners.get(s) !== 1) {
                electOk = false;
                failures.push(`subgroup ${s} elect count=${laneOwners.get(s) ?? 0}`);
            }
        }
    }
    const cSnippet = findSnippet(capture.since(cCapture), [
        "enable subgroups",
        "subgroupBallot",
        "subgroupExclusiveAdd",
        "subgroupBroadcast"
    ]);
    results.push({
        name: "P-C.1 subgroups feature + compute-stage intrinsics",
        pass:
            records.length >= THREADS * RECORD_SLOTS &&
            subgroupSize > 0 &&
            failures.length === 0 &&
            electOk &&
            computeErrors.length === 0,
        detail:
            `${featureDescription}; subgroupSize=${subgroupSize || "n/a"}` +
            `, sizeDistribution=${JSON.stringify([...sizeCounts.entries()])}` +
            `, invocations=${THREADS}, failures=${failures.length}` +
            `${failures.length ? ` [${failures.slice(0, 4).join("; ")}]` : ""}` +
            `, gpuErrors=${computeErrors.length}${
                computeErrors.length ? ` [${computeErrors[0]}]` : ""
            }; WGSL: ${cSnippet.snippet}`
    });

    // Without the feature every later subgroup kernel fails the same way.
    if (!renderer.hasFeature("subgroups")) {
        const reason = computeErrors[0] ?? "device does not expose the 'subgroups' feature";
        for (const name of [
            "P-C.2 fragment-stage subgroup intrinsics",
            "P-C.3 wave-aggregated atomic allocation",
            "P-C.4 subgroup-assisted 1024-element exclusive scan"
        ]) {
            results.push({ name, pass: false, detail: `skipped: ${reason}` });
        }
        return results;
    }

    // ---------------------------------------------------------------------
    // P-C.2: fragment-stage subgroup intrinsics, packed into one u32/pixel.
    // bit 0..7 = subgroup size; bit 8..25 = invariant pass flags.
    // ---------------------------------------------------------------------
    const fragMark = tracker.mark();
    const fragCapture = capture.mark();
    const fragSize = 64;
    const fragMaterial = new MeshBasicNodeMaterial();
    fragMaterial.depthTest = false;
    fragMaterial.depthWrite = false;
    fragMaterial.toneMapped = false;
    fragMaterial.fragmentNode = Fn(() => {
        const { ballotAll, size, lane } = makeSubgroupPrelude();
        const inclusive = subgroupInclusiveAdd(uint(1));
        const addAll = subgroupAdd(uint(1));
        const broadcast = subgroupBroadcast(lane.mul(uint(10)).add(uint(7)), uint(3));
        const broadcastFirst = subgroupBroadcastFirst(lane.mul(uint(10)).add(uint(7)));
        const ballotZero = subgroupBallot(lane.equal(uint(0)));
        const zeroPopcount = countOneBits(ballotZero.x)
            .add(countOneBits(ballotZero.y))
            .add(countOneBits(ballotZero.z))
            .add(countOneBits(ballotZero.w));
        const xorLane = subgroupXor(lane);
        const xorOk = xorLane
            .equal(uint(0))
            .or(size.bitAnd(uint(3)).notEqual(uint(0)));
        const allFalse = subgroupAll(uint(0).equal(uint(1)));
        const anyFalse = subgroupAny(uint(0).equal(uint(1)));
        const bitOf = (condition: any, shift: number) =>
            select(condition, shiftLeft(uint(1), uint(shift)), uint(0));
        let bits = size.bitAnd(uint(0xff));
        bits = bits.bitOr(bitOf(size.greaterThan(uint(0)), 8));
        bits = bits.bitOr(bitOf(lane.lessThan(size), 9));
        bits = bits.bitOr(bitOf(inclusive.equal(lane.add(uint(1))), 10));
        bits = bits.bitOr(bitOf(addAll.equal(size), 11));
        bits = bits.bitOr(bitOf(broadcast.equal(uint(37)), 12));
        bits = bits.bitOr(bitOf(broadcastFirst.equal(uint(7)), 13));
        bits = bits.bitOr(bitOf(zeroPopcount.equal(uint(1)), 14));
        bits = bits.bitOr(bitOf(subgroupAll(lane.lessThan(size)), 15));
        bits = bits.bitOr(bitOf(subgroupAny(lane.equal(uint(0))), 16));
        bits = bits.bitOr(bitOf(subgroupMin(lane).equal(uint(0)), 17));
        bits = bits.bitOr(bitOf(subgroupMax(lane).equal(size.sub(uint(1))), 18));
        bits = bits.bitOr(bitOf(xorOk, 19));
        bits = bits.bitOr(bitOf(subgroupMul(uint(1)).equal(uint(1)), 20));
        bits = bits.bitOr(bitOf(subgroupAll(uint(1).equal(uint(1))), 21));
        bits = bits.bitOr(bitOf(subgroupAny(uint(1).equal(uint(1))), 22));
        bits = bits.bitOr(bitOf(allFalse.not(), 23));
        bits = bits.bitOr(bitOf(anyFalse.not(), 24));
        bits = bits.bitOr(
            bitOf(
                countOneBits(ballotAll.x)
                    .add(countOneBits(ballotAll.y))
                    .add(countOneBits(ballotAll.z))
                    .add(countOneBits(ballotAll.w))
                    .equal(size),
                25
            )
        );
        // 31 - countLeadingZeros(x) must match the CPU for x != 0 and x == 0.
        const clzProbe = select(
            uint(screenCoordinate.x).bitAnd(uint(1)).equal(uint(0)),
            uint(0),
            uint(0x00010000)
        );
        const clzValue = uint(31).sub(countLeadingZeros(clzProbe));
        bits = bits.bitOr(bitOf(clzValue.equal(select(clzProbe.equal(uint(0)), uint(0xffffffff), uint(16))), 26));
        return packBitsToBytes(bits);
    })();
    const fragSetup = makeFullscreenSetup(fragMaterial);
    const fragTarget = makeTarget(fragSize, fragSize);
    try {
        renderer.setRenderTarget(fragTarget);
        renderer.render(fragSetup.scene, fragSetup.camera);
        renderer.setRenderTarget(null);
    } catch (error) {
        tracker.push(`subgroup fragment draw: ${(error as Error)?.message ?? String(error)}`);
    }
    let fragData: Uint8Array | null = null;
    try {
        fragData = (await renderer.readRenderTargetPixelsAsync(
            fragTarget,
            0,
            0,
            fragSize,
            fragSize
        )) as Uint8Array;
    } catch (error) {
        tracker.push(`subgroup fragment readback: ${(error as Error)?.message ?? String(error)}`);
    }
    await settleDevice(renderer);
    const fragErrors = tracker.since(fragMark);
    const fragBits = new Map<number, number>();
    const fragSizes = new Map<number, number>();
    if (fragData) {
        for (let i = 0; i < fragSize * fragSize; i++) {
            const bits = unpackBits(fragData, i);
            const size = bits & 0xff;
            fragSizes.set(size, (fragSizes.get(size) ?? 0) + 1);
            for (let bit = 8; bit <= 26; bit++) {
                if ((bits & (1 << bit)) !== 0) fragBits.set(bit, (fragBits.get(bit) ?? 0) + 1);
            }
        }
    }
    const fragTotal = fragSize * fragSize;
    const fragFailedBits: string[] = [];
    for (let bit = 8; bit <= 26; bit++) {
        if ((fragBits.get(bit) ?? 0) !== fragTotal) fragFailedBits.push(`bit${bit}`);
    }
    const fSnippet = findSnippet(capture.since(fragCapture), [
        "enable subgroups",
        "subgroupBallot",
        "subgroupExclusiveAdd"
    ]);
    results.push({
        name: "P-C.2 fragment-stage subgroup intrinsics",
        pass:
            fragData !== null &&
            fragTotal > 0 &&
            fragFailedBits.length === 0 &&
            [...fragSizes.keys()].every(size => size === subgroupSize) &&
            fragErrors.length === 0,
        detail:
            `pixels=${fragTotal}, sizeDistribution=${JSON.stringify([...fragSizes.entries()])}` +
            `, computeSubgroupSize=${subgroupSize}` +
            `, failedInvariantBits=[${fragFailedBits.join(",")}]` +
            `, gpuErrors=${fragErrors.length}${
                fragErrors.length ? ` [${fragErrors[0]}]` : ""
            }; WGSL: ${fSnippet.snippet}`
    });

    // ---------------------------------------------------------------------
    // P-C.3: one atomicAdd per subgroup; each lane gets a unique offset.
    // ---------------------------------------------------------------------
    const waveMark = tracker.mark();
    const waveCapture = capture.mark();
    const offsetAttribute = new StorageBufferAttribute(THREADS, 1, Uint32Array);
    const counterAttribute = new StorageBufferAttribute(8, 1, Uint32Array);
    const offsetNode = storage(offsetAttribute, "uint", THREADS);
    const counterNode = storage(counterAttribute, "uint", 8).toAtomic();
    const waveKernel = Fn(() => {
        const { size, lane } = makeSubgroupPrelude();
        const base = uint(0).toVar();
        If(lane.equal(uint(0)), () => {
            base.assign(atomicAdd(counterNode.element(uint(0)), size));
            atomicAdd(counterNode.element(uint(1)), uint(1));
        });
        const waveBase = subgroupBroadcast(base, uint(0));
        offsetNode.element(localId.x).assign(waveBase.add(lane));
    })().computeKernel([THREADS, 1, 1]);
    renderer.compute(waveKernel, [1, 1, 1]);
    const offsets = new Uint32Array(
        await renderer.getArrayBufferAsync(offsetAttribute, null, 0, THREADS * 4)
    );
    const counters = new Uint32Array(
        await renderer.getArrayBufferAsync(counterAttribute, null, 0, 32)
    );
    await settleDevice(renderer);
    const waveErrors = tracker.since(waveMark);
    const seenOffsets = new Uint8Array(THREADS);
    let waveBad = 0;
    for (let i = 0; i < THREADS; i++) {
        const offset = offsets[i];
        if (offset < THREADS) {
            if (seenOffsets[offset] === 1) waveBad++;
            seenOffsets[offset] = 1;
        } else {
            waveBad++;
        }
    }
    for (let i = 0; i < THREADS; i++) if (seenOffsets[i] !== 1) waveBad++;
    const expectedSubgroups = subgroupSize > 0 ? THREADS / subgroupSize : 0;
    const contiguousOk =
        subgroupSize > 0 &&
        records.length >= THREADS * RECORD_SLOTS &&
        offsets.every((offset, i) => {
            const baseLane = records[i * RECORD_SLOTS + 1];
            const baseOffset = offsets[Math.floor(i / subgroupSize) * subgroupSize];
            return offset === baseOffset + baseLane && baseOffset % subgroupSize === 0;
        });
    const wSnippet = findSnippet(capture.since(waveCapture), [
        "atomicAdd",
        "subgroupBroadcast",
        "subgroupExclusiveAdd"
    ]);
    results.push({
        name: "P-C.3 wave-aggregated atomic allocation",
        pass:
            waveBad === 0 &&
            counters[0] === THREADS &&
            counters[1] === expectedSubgroups &&
            contiguousOk &&
            waveErrors.length === 0,
        detail:
            `offsetsUniqueBad=${waveBad}, counter=${counters[0]}/${THREADS}` +
            `, leaderAtomics=${counters[1]}/${expectedSubgroups}` +
            `, contiguousPerSubgroup=${contiguousOk}` +
            `, gpuErrors=${waveErrors.length}${
                waveErrors.length ? ` [${waveErrors[0]}]` : ""
            }; WGSL: ${wSnippet.snippet}`
    });

    // ---------------------------------------------------------------------
    // P-C.4: 1024-element exclusive scan: subgroup scan + cross-subgroup scan.
    // ---------------------------------------------------------------------
    const scanMark = tracker.mark();
    const scanCapture = capture.mark();
    const elementCount = 1024;
    const scanInput = new StorageBufferAttribute(elementCount, 1, Uint32Array);
    const scanInputArray = scanInput.array as Uint32Array;
    for (let i = 0; i < elementCount; i++) scanInputArray[i] = (Math.imul(i, 53) + 7) % 89;
    const scanOutput = new StorageBufferAttribute(elementCount, 1, Uint32Array);
    const scanIn = storage(scanInput, "uint", elementCount).toReadOnly();
    const scanOut = storage(scanOutput, "uint", elementCount);
    const subgroupTotals = workgroupArray("uint", 32);
    const subgroupOffsets = workgroupArray("uint", 32);
    const scanKernel = Fn(() => {
        const { size, lane } = makeSubgroupPrelude();
        const base = localId.x.mul(uint(4));
        const i0 = scanIn.element(base).toVar();
        const i1 = scanIn.element(base.add(uint(1))).toVar();
        const i2 = scanIn.element(base.add(uint(2))).toVar();
        const i3 = scanIn.element(base.add(uint(3))).toVar();
        const localSum = i0.add(i1).add(i2).add(i3);
        const lanePrefix = subgroupExclusiveAdd(localSum).toVar();
        const subgroupTotal = subgroupAdd(localSum).toVar();
        const subgroupId = localId.x.div(size);
        If(lane.equal(uint(0)), () => {
            subgroupTotals.element(subgroupId).assign(subgroupTotal);
        });
        workgroupBarrier();
        If(localId.x.equal(uint(0)), () => {
            const running = uint(0).toVar();
            Loop(
                { name: "q", start: uint(0), end: uint(THREADS).div(size), type: "uint" },
                ({ q }: any) => {
                    subgroupOffsets.element(q).assign(running);
                    running.assign(running.add(subgroupTotals.element(q)));
                }
            );
        });
        workgroupBarrier();
        const exclusive = subgroupOffsets.element(subgroupId).add(lanePrefix);
        scanOut.element(base).assign(exclusive.add(i0));
        scanOut.element(base.add(uint(1))).assign(exclusive.add(i0).add(i1));
        scanOut.element(base.add(uint(2))).assign(exclusive.add(i0).add(i1).add(i2));
        scanOut.element(base.add(uint(3))).assign(exclusive.add(i0).add(i1).add(i2).add(i3));
    })().computeKernel([THREADS, 1, 1]);
    renderer.compute(scanKernel, [1, 1, 1]);
    const scanWords = new Uint32Array(
        await renderer.getArrayBufferAsync(scanOutput, null, 0, elementCount * 4)
    );
    await settleDevice(renderer);
    const scanErrors = tracker.since(scanMark);
    let scanMismatches = 0;
    let firstScan = "";
    let running = 0;
    for (let i = 0; i < elementCount; i++) {
        running = (running + scanInputArray[i]) >>> 0;
        if (scanWords[i] !== running) {
            scanMismatches++;
            if (!firstScan) firstScan = `[${i}] gpu=${scanWords[i]} cpu=${running}`;
        }
    }
    const sSnippet = findSnippet(capture.since(scanCapture), [
        "subgroupExclusiveAdd",
        "subgroupAdd",
        "workgroupBarrier"
    ]);
    results.push({
        name: "P-C.4 subgroup-assisted 1024-element exclusive scan",
        pass: scanMismatches === 0 && scanErrors.length === 0,
        detail:
            `elements=${elementCount}, subgroupSize=${subgroupSize}` +
            `, mismatches=${scanMismatches}${firstScan ? `, first=${firstScan}` : ""}` +
            `, gpuErrors=${scanErrors.length}${
                scanErrors.length ? ` [${scanErrors[0]}]` : ""
            }; WGSL: ${sSnippet.snippet}`
    });

    return results;
}
