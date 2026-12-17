/* Copyright (C) 2026 flywave.gl contributors */

// @ts-nocheck — TSL node types in @types/three are stricter than the runtime API.

/**
 * P-B: TSL compute primitives that a VSM port would need — workgroup scan,
 * storage-buffer atomics, indirect dispatch, integer builtins, r32uint
 * storage textures and the live device limits.
 */

import {
    IndirectStorageBufferAttribute,
    IntType,
    NearestFilter,
    RedIntegerFormat,
    StorageBufferAttribute,
    StorageTexture,
    UnsignedIntType
} from "three/webgpu";
import {
    Fn,
    If,
    Loop,
    atomicAdd,
    atomicLoad,
    atomicMax,
    atomicOr,
    atomicStore,
    bitcast,
    countLeadingZeros,
    countTrailingZeros,
    globalId,
    int,
    ivec4,
    select,
    shiftLeft,
    shiftRight,
    storage,
    textureStore,
    uint,
    uvec4,
    workgroupArray,
    workgroupBarrier,
    wgslFn
} from "three/tsl";

import {
    type GpuErrorTracker,
    type ProbeResult,
    type ShaderCapture,
    findSnippet,
    hash32Cpu,
    hash32Node,
    settleDevice,
    sleep
} from "./probeShared";

const LIMIT_KEYS = [
    "maxStorageBuffersPerShaderStage",
    "maxStorageBuffersInFragmentStage",
    "maxStorageBufferBindingSize",
    "maxBufferSize",
    "maxComputeWorkgroupSizeX",
    "maxComputeWorkgroupSizeY",
    "maxComputeWorkgroupSizeZ",
    "maxComputeInvocationsPerWorkgroup",
    "maxComputeWorkgroupsPerDimension",
    "maxBindGroups",
    "maxUniformBufferBindingSize"
];

const pickLimits = (source: any): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const key of LIMIT_KEYS) {
        out[key] = source ? source[key] : undefined;
    }
    return out;
};

/** Read adapter/device limits and enabled features for the report. */
export async function collectDeviceCapabilities(renderer: any): Promise<Record<string, unknown>> {
    const device = renderer?.backend?.device;
    let adapter: any = null;
    try {
        adapter = await (navigator as any).gpu.requestAdapter({ featureLevel: "compatibility" });
    } catch {
        adapter = null;
    }
    return {
        userAgent: (navigator as any).userAgent,
        adapter: adapter
            ? {
                  limits: pickLimits(adapter.limits),
                  features: [...(adapter.features ?? [])],
                  info: adapter.info
                      ? {
                            vendor: adapter.info.vendor,
                            architecture: adapter.info.architecture,
                            device: adapter.info.device,
                            description: adapter.info.description
                        }
                      : null
              }
            : null,
        device: {
            limits: pickLimits(device?.limits),
            features: [...(device?.features ?? [])]
        },
        hlslCoreFeatures:
            device?.features?.has?.("core-features-and-limits") === true ? true : false,
        compatibilityMode: (renderer as any)?.backend?.compatibilityMode === true
    };
}

export async function runProbeB(
    renderer: any,
    capture: ShaderCapture,
    tracker: GpuErrorTracker,
    capabilities: Record<string, any>
): Promise<ProbeResult[]> {
    const results: ProbeResult[] = [];

    // ---------------------------------------------------------------------
    // P-B.1: single-workgroup exclusive prefix sum, 256 threads x 4 elements.
    // ---------------------------------------------------------------------
    const threads = 256;
    const elementCount = threads * 4;
    const scanInput = new StorageBufferAttribute(elementCount, 1, Uint32Array);
    const scanInputArray = scanInput.array as Uint32Array;
    for (let i = 0; i < elementCount; i++) scanInputArray[i] = (Math.imul(i, 37) + 11) % 97;
    const scanOutput = new StorageBufferAttribute(elementCount, 1, Uint32Array);
    const scanIn = storage(scanInput, "uint", elementCount).toReadOnly();
    const scanOut = storage(scanOutput, "uint", elementCount);
    const workgroup = workgroupArray("uint", threads);

    const scanMark = tracker.mark();
    const scanCapture = capture.mark();
    const scanKernel = Fn(() => {
        const tid = globalId.x;
        const base = tid.mul(uint(4));
        const i0 = scanIn.element(base).toVar();
        const i1 = scanIn.element(base.add(uint(1))).toVar();
        const i2 = scanIn.element(base.add(uint(2))).toVar();
        const i3 = scanIn.element(base.add(uint(3))).toVar();
        workgroup.element(tid).assign(i0.add(i1).add(i2).add(i3));
        workgroupBarrier();
        Loop({ name: "k", start: uint(0), end: uint(8), type: "uint" }, ({ k }: any) => {
            const offset = shiftLeft(uint(1), k);
            const previous = uint(0).toVar();
            If(tid.greaterThanEqual(offset), () => {
                previous.assign(workgroup.element(tid.sub(offset)));
            });
            workgroupBarrier();
            If(tid.greaterThanEqual(offset), () => {
                workgroup.element(tid).assign(workgroup.element(tid).add(previous));
            });
            workgroupBarrier();
        });
        const safePrevious = tid.sub(uint(1)).bitAnd(uint(threads - 1));
        const exclusive = select(tid.equal(uint(0)), uint(0), workgroup.element(safePrevious));
        scanOut.element(base).assign(exclusive.add(i0));
        scanOut.element(base.add(uint(1))).assign(exclusive.add(i0).add(i1));
        scanOut.element(base.add(uint(2))).assign(exclusive.add(i0).add(i1).add(i2));
        scanOut.element(base.add(uint(3))).assign(exclusive.add(i0).add(i1).add(i2).add(i3));
    })().computeKernel([threads, 1, 1]);
    renderer.compute(scanKernel, [1, 1, 1]);
    const scanWords = new Uint32Array(
        await renderer.getArrayBufferAsync(scanOutput, null, 0, elementCount * 4)
    );
    await settleDevice(renderer);
    let scanMismatches = 0;
    let firstScanMismatch = "";
    let running = 0;
    for (let i = 0; i < elementCount; i++) {
        running = (running + scanInputArray[i]) >>> 0;
        if (scanWords[i] !== running) {
            scanMismatches++;
            if (!firstScanMismatch) {
                firstScanMismatch = `[${i}] gpu=${scanWords[i]} cpu=${running}`;
            }
        }
    }
    const scanErrors = tracker.since(scanMark);
    const scanSnippet = findSnippet(capture.since(scanCapture), [
        "workgroupBarrier",
        "var wg",
        "workgroup"
    ]);
    results.push({
        name: "P-B.1 workgroupArray + workgroupBarrier exclusive scan (256x4)",
        pass: scanMismatches === 0 && scanErrors.length === 0,
        detail:
            `elements=${elementCount}, mismatches=${scanMismatches}` +
            `${firstScanMismatch ? `, first=${firstScanMismatch}` : ""}` +
            `, gpuErrors=${scanErrors.length}${
                scanErrors.length ? ` [${scanErrors[0]}]` : ""
            }; WGSL: ${scanSnippet.snippet}`
    });

    // ---------------------------------------------------------------------
    // P-B.2: u32 storage-buffer atomics and their return values.
    // ---------------------------------------------------------------------
    const atomicCells = new StorageBufferAttribute(16, 1, Uint32Array);
    const atomicRecords = new StorageBufferAttribute(threads * 4, 1, Uint32Array);
    const atomicLoads = new StorageBufferAttribute(8, 1, Uint32Array);
    const cell = storage(atomicCells, "uint", 16).toAtomic();
    const record = storage(atomicRecords, "uint", threads * 4);
    const loadOut = storage(atomicLoads, "uint", 8);

    const atomicsMark = tracker.mark();
    const atomicsCapture = capture.mark();
    const atomicsKernel = Fn(() => {
        const i = globalId.x;
        const old = atomicAdd(cell.element(uint(0)), uint(1)).toVar();
        record.element(i.mul(uint(4))).assign(old);
        record.element(i.mul(uint(4)).add(uint(1))).assign(atomicAdd(cell.element(uint(1)), old));
        atomicMax(cell.element(uint(2)), i.bitXor(uint(0x5a5a5a5a)));
        atomicOr(cell.element(uint(3)), shiftLeft(uint(1), i.bitAnd(uint(31))));
        atomicStore(cell.element(uint(4)), uint(0x12345678));
        atomicAdd(cell.element(uint(6)), uint(1));
        atomicAdd(cell.element(uint(8)), i);
        atomicAdd(cell.element(uint(10)), old);
        atomicAdd(cell.element(uint(11)), old.add(uint(1)));
        atomicAdd(cell.element(uint(13)), old.add(uint(0)));
        atomicAdd(cell.element(uint(14)), old.mul(uint(1)));
        atomicAdd(cell.element(uint(15)), select(uint(1).equal(uint(1)), old, uint(0)));
    })().computeKernel([threads, 1, 1]);
    const loadKernel = Fn(() => {
        atomicStore(cell.element(uint(5)), uint(0xcafebabe));
        loadOut.element(uint(0)).assign(atomicLoad(cell.element(uint(0))));
        loadOut.element(uint(1)).assign(atomicLoad(cell.element(uint(3))));
        loadOut.element(uint(2)).assign(atomicLoad(cell.element(uint(4))));
        loadOut.element(uint(3)).assign(atomicLoad(cell.element(uint(5))));
        // Independent GPU-side sum of the recorded old values: if this differs
        // from cell[1], the same 256 values summed twice disagree on the GPU.
        const replaySum = uint(0).toVar();
        Loop({ name: "m", start: uint(0), end: uint(256), type: "uint" }, ({ m }: any) => {
            replaySum.assign(replaySum.add(record.element(m.mul(uint(4)))));
        });
        atomicAdd(cell.element(uint(12)), replaySum);
    })().computeKernel([1, 1, 1]);
    renderer.compute(atomicsKernel, [1, 1, 1]);
    renderer.compute(loadKernel, [1, 1, 1]);
    const cellWords = new Uint32Array(await renderer.getArrayBufferAsync(atomicCells, null, 0, 64));
    const recordWords = new Uint32Array(
        await renderer.getArrayBufferAsync(atomicRecords, null, 0, threads * 16)
    );
    const loadWords = new Uint32Array(await renderer.getArrayBufferAsync(atomicLoads, null, 0, 32));
    await settleDevice(renderer, 250);
    const cellWords2 = new Uint32Array(
        await renderer.getArrayBufferAsync(atomicCells, null, 0, 64)
    );
    await settleDevice(renderer);

    let expectedMax = 0;
    for (let i = 0; i < threads; i++) {
        const v = (i ^ 0x5a5a5a5a) >>> 0;
        if (v > expectedMax) expectedMax = v;
    }
    const seen = new Uint8Array(threads);
    let duplicateOld = 0;
    for (let i = 0; i < threads; i++) {
        const old = recordWords[i * 4];
        if (old < threads) seen[old]++;
        else duplicateOld++;
    }
    for (let i = 0; i < threads; i++) if (seen[i] !== 1) duplicateOld++;
    const atomicsOk =
        cellWords[0] === threads &&
        cellWords[2] === expectedMax &&
        cellWords[3] === 0xffffffff &&
        cellWords[4] === 0x12345678 &&
        cellWords[6] === threads &&
        cellWords[8] === (threads * (threads - 1)) / 2 &&
        cellWords[12] === (threads * (threads - 1)) / 2 &&
        duplicateOld === 0 &&
        loadWords[0] === threads &&
        loadWords[1] === 0xffffffff &&
        loadWords[2] === 0x12345678 &&
        loadWords[3] === 0xcafebabe;
    const atomicsErrors = tracker.since(atomicsMark);
    const atomicsSnippet = findSnippet(capture.since(atomicsCapture), [
        "atomicAdd",
        "atomicMax",
        "atomicOr",
        "atomicStore",
        "atomicLoad"
    ]);
    let recordSum = 0;
    for (let i = 0; i < threads; i++) recordSum = (recordSum + recordWords[i * 4]) >>> 0;
    results.push({
        name: "P-B.2 u32 storage atomics (add/max/or/store/load)",
        pass: atomicsOk && atomicsErrors.length === 0,
        detail:
            `counter=${cellWords[0]}, oldSum=${cellWords[1]}, recordsSum=${recordSum}, max=${cellWords[2]}` +
            ` (cpu ${expectedMax}), or=${cellWords[3]}, store=${cellWords[4]}` +
            `, addOne=${cellWords[6]}, addIndex=${cellWords[8]}` +
            `, addOld2=${cellWords[10]}, addOldPlus1=${cellWords[11]}, replaySum=${cellWords[12]}` +
            `, oldSumSecondRead=${cellWords2[1]}` +
            `, addOld0=${cellWords[13]}, addOldMul1=${cellWords[14]}, addOldSelect=${cellWords[15]}` +
            `, cells=[${Array.from(cellWords).join(",")}]` +
            `, oldValueSetBad=${duplicateOld}, load=[${Array.from(loadWords.slice(0, 4))}]` +
            `, gpuErrors=${atomicsErrors.length}${
                atomicsErrors.length ? ` [${atomicsErrors[0]}]` : ""
            }; WGSL: ${atomicsSnippet.snippet}`
    });

    // ---------------------------------------------------------------------
    // P-B.2b: raw-WGSL control for the atomic-return sum. three always emits
    // `enable subgroups;` on this device (subgroups is in device.features), so
    // the control runs both with and without the extension.
    // ---------------------------------------------------------------------
    const rawMark = tracker.mark();
    const runRawVariant = async (label: string, enableSubgroups: boolean) => {
        const device = (renderer as any).backend.device;
        const usage = (globalThis as any).GPUBufferUsage;
        const mapMode = (globalThis as any).GPUMapMode;
        const cells = device.createBuffer({
            size: 16 * 4,
            usage: usage.STORAGE | usage.COPY_SRC | usage.COPY_DST
        });
        const out = device.createBuffer({
            size: threads * 4,
            usage: usage.STORAGE | usage.COPY_SRC
        });
        const readCells = device.createBuffer({
            size: 16 * 4,
            usage: usage.COPY_DST | usage.MAP_READ
        });
        const readOut = device.createBuffer({
            size: threads * 4,
            usage: usage.COPY_DST | usage.MAP_READ
        });
        const prefix = enableSubgroups ? "enable subgroups;\n" : "";
        const builtins = enableSubgroups
            ? "@builtin(global_invocation_id) gid : vec3<u32>, @builtin(subgroup_size) sg : u32"
            : "@builtin(global_invocation_id) gid : vec3<u32>";
        const code = `${prefix}
struct Cells { v : array< atomic<u32> > };
@group(0) @binding(0) var<storage, read_write> cells : Cells;
@group(0) @binding(1) var<storage, read_write> out : array<u32>;
@compute @workgroup_size(${threads})
fn main( ${builtins} ) {
    let old = atomicAdd( &cells.v[0], 1u );
    atomicAdd( &cells.v[1], old );
    out[gid.x] = old;
}`;
        const module = device.createShaderModule({ code });
        const pipeline = device.createComputePipeline({
            layout: "auto",
            compute: { module, entryPoint: "main" }
        });
        const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: cells } },
                { binding: 1, resource: { buffer: out } }
            ]
        });
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(1);
        pass.end();
        encoder.copyBufferToBuffer(cells, 0, readCells, 0, 16 * 4);
        encoder.copyBufferToBuffer(out, 0, readOut, 0, threads * 4);
        device.queue.submit([encoder.finish()]);
        await readCells.mapAsync(mapMode.READ);
        const cellWords = new Uint32Array(readCells.getMappedRange().slice(0));
        readCells.unmap();
        await readOut.mapAsync(mapMode.READ);
        const outWords = new Uint32Array(readOut.getMappedRange().slice(0));
        readOut.unmap();
        const readCells2 = device.createBuffer({
            size: 16 * 4,
            usage: usage.COPY_DST | usage.MAP_READ
        });
        const encoder2 = device.createCommandEncoder();
        encoder2.copyBufferToBuffer(cells, 0, readCells2, 0, 16 * 4);
        device.queue.submit([encoder2.finish()]);
        await readCells2.mapAsync(mapMode.READ);
        const cellWords2 = new Uint32Array(readCells2.getMappedRange().slice(0));
        readCells2.unmap();
        readCells2.destroy();
        let sum = 0;
        for (const value of outWords) sum = (sum + value) >>> 0;
        const result = {
            label,
            counter: cellWords[0],
            atomicSum: cellWords[1],
            atomicSum2: cellWords2[1],
            recordSum: sum
        };
        cells.destroy();
        out.destroy();
        readCells.destroy();
        readOut.destroy();
        return result;
    };
    let rawDetail = "";
    let rawPass = false;
    try {
        const plain = await runRawVariant("no-subgroups", false);
        const withSubgroups = await runRawVariant("enable-subgroups", true);
        await settleDevice(renderer);
        rawPass =
            plain.counter === threads &&
            plain.atomicSum === (threads * (threads - 1)) / 2 &&
            plain.recordSum === plain.atomicSum &&
            withSubgroups.counter === threads &&
            withSubgroups.atomicSum === (threads * (threads - 1)) / 2 &&
            withSubgroups.recordSum === withSubgroups.atomicSum;
        rawDetail =
            `plain={counter:${plain.counter}, atomicSum:${plain.atomicSum}, atomicSum2:${plain.atomicSum2}, recordSum:${plain.recordSum}}` +
            `, enableSubgroups={counter:${withSubgroups.counter}, atomicSum:${withSubgroups.atomicSum}, atomicSum2:${withSubgroups.atomicSum2}, recordSum:${withSubgroups.recordSum}}` +
            `, expected=${(threads * (threads - 1)) / 2}`;
        // A logical mismatch is a mechanism finding, not a WebGPU error.
    } catch (error) {
        rawDetail = `threw: ${(error as Error)?.message ?? String(error)}`;
        tracker.push(`raw control threw: ${rawDetail}`);
    }
    await settleDevice(renderer);
    const rawErrors = tracker.since(rawMark);
    results.push({
        name: "P-B.2b chained atomic-return accumulator (raw-WGSL control)",
        pass: rawPass && rawErrors.length === 0,
        detail: `${rawDetail}, gpuErrors=${rawErrors.length}${
            rawErrors.length ? ` [${rawErrors[0]}]` : ""
        }`
    });

    // ---------------------------------------------------------------------
    // P-B.3: JS dispatch vs indirect dispatch from an IndirectStorageBuffer.
    // ---------------------------------------------------------------------
    const indirectMark = tracker.mark();
    const indirectOut = new StorageBufferAttribute(1024, 1, Uint32Array);
    (indirectOut.array as Uint32Array).fill(0xdeadbeef);
    const indirectNode = storage(indirectOut, "uint", 1024);
    const indirectKernel = Fn(() => {
        indirectNode.element(globalId.x).assign(globalId.x);
    })().computeKernel([64, 1, 1]);
    const indirect = new IndirectStorageBufferAttribute(new Uint32Array([3, 1, 1]), 3);
    renderer.compute(indirectKernel, indirect);
    const indirectWords = new Uint32Array(
        await renderer.getArrayBufferAsync(indirectOut, null, 0, 1024 * 4)
    );
    await settleDevice(renderer);
    let indirectMismatches = 0;
    for (let i = 0; i < 1024; i++) {
        const expected = i < 192 ? i : 0xdeadbeef;
        if (indirectWords[i] !== expected) indirectMismatches++;
    }

    const directOut = new StorageBufferAttribute(1024, 1, Uint32Array);
    (directOut.array as Uint32Array).fill(0xdeadbeef);
    const directNode = storage(directOut, "uint", 1024);
    const directKernel = Fn(() => {
        directNode.element(globalId.x).assign(globalId.x);
    })().computeKernel([64, 1, 1]);
    renderer.compute(directKernel, [3, 1, 1]);
    const directWords = new Uint32Array(
        await renderer.getArrayBufferAsync(directOut, null, 0, 1024 * 4)
    );
    await settleDevice(renderer);
    let directMismatches = 0;
    for (let i = 0; i < 1024; i++) {
        if (directWords[i] !== indirectWords[i]) directMismatches++;
    }
    const indirectErrors = tracker.since(indirectMark);
    results.push({
        name: "P-B.3 indirect dispatch (IndirectStorageBufferAttribute)",
        pass: indirectMismatches === 0 && directMismatches === 0 && indirectErrors.length === 0,
        detail:
            `indirect [3,1,1] x 64 threads -> 192 writes, mismatches=${indirectMismatches}` +
            `, direct-vs-indirect mismatches=${directMismatches}` +
            `, gpuErrors=${indirectErrors.length}${
                indirectErrors.length ? ` [${indirectErrors[0]}]` : ""
            }`
    });

    // ---------------------------------------------------------------------
    // P-B.4: integer builtins (CLZ/CTZ/shifts/div/bitcast/mod/firstLeadingBit).
    // ---------------------------------------------------------------------
    const intCount = 256;
    const intOut = new StorageBufferAttribute(intCount * 9, 1, Uint32Array);
    const intNode = storage(intOut, "uint", intCount * 9);
    const firstLeadingBitWgsl = wgslFn(`
        fn firstLeadingBit32( x : u32 ) -> u32 {
            return firstLeadingBit( x );
        }
    `);
    const intMark = tracker.mark();
    const intCapture = capture.mark();
    const intKernel = Fn(() => {
        const i = globalId.x;
        const v = hash32Node(i.mul(uint(0x9e3779b1)));
        const base = i.mul(uint(9));
        intNode.element(base).assign(countLeadingZeros(v));
        intNode.element(base.add(uint(1))).assign(countTrailingZeros(v));
        intNode.element(base.add(uint(2))).assign(shiftLeft(v, uint(5)));
        intNode.element(base.add(uint(3))).assign(shiftRight(v, uint(7)));
        intNode.element(base.add(uint(4))).assign(v.div(uint(7)));
        intNode.element(base.add(uint(5))).assign(bitcast(bitcast(v, "float"), "uint"));
        intNode.element(base.add(uint(6))).assign(firstLeadingBitWgsl({ x: v }));
        intNode.element(base.add(uint(7))).assign(v.bitAnd(uint(0xffff)).mod(uint(1000)));
        intNode.element(base.add(uint(8))).assign(uint(31).sub(countLeadingZeros(v)));
    })().computeKernel([intCount, 1, 1]);
    renderer.compute(intKernel, [1, 1, 1]);
    const intWords = new Uint32Array(
        await renderer.getArrayBufferAsync(intOut, null, 0, intCount * 9 * 4)
    );
    await settleDevice(renderer);
    let intMismatches = 0;
    let firstIntMismatch = "";
    for (let i = 0; i < intCount; i++) {
        const v = hash32Cpu(Math.imul(i, 0x9e3779b1) >>> 0);
        const expected = [
            Math.clz32(v),
            v === 0 ? 32 : 31 - Math.clz32(v & -v),
            (v << 5) >>> 0,
            v >>> 7,
            Math.floor(v / 7),
            v,
            v === 0 ? 0xffffffff : 31 - Math.clz32(v),
            (v & 0xffff) % 1000,
            (31 - Math.clz32(v)) >>> 0
        ];
        for (let k = 0; k < 9; k++) {
            if (intWords[i * 9 + k] !== expected[k]) {
                intMismatches++;
                if (!firstIntMismatch) {
                    firstIntMismatch = `i=${i} field=${k} gpu=${intWords[i * 9 + k]} cpu=${
                        expected[k]
                    }`;
                }
            }
        }
    }
    const intErrors = tracker.since(intMark);
    const intSnippet = findSnippet(capture.since(intCapture), [
        "countLeadingZeros",
        "countTrailingZeros",
        "firstLeadingBit("
    ]);
    results.push({
        name: "P-B.4 integer builtins vs CPU",
        pass: intMismatches === 0 && intErrors.length === 0,
        detail:
            `vectors=${intCount}, mismatches=${intMismatches}` +
            `${firstIntMismatch ? `, first=${firstIntMismatch}` : ""}` +
            `, gpuErrors=${intErrors.length}${intErrors.length ? ` [${intErrors[0]}]` : ""}` +
            `; WGSL: ${intSnippet.snippet}`
    });

    // ---------------------------------------------------------------------
    // P-B.5: integer storage textures — r32uint and r32sint write, raw
    // copyTextureToBuffer readback. Read-only sampling in fragment is covered
    // by P-A.2 (fragment storage buffer) and P-B.5 is the write-side probe.
    // ---------------------------------------------------------------------
    const texSize = 64;
    const readStorageTexture = async (texture: any): Promise<Uint32Array> => {
        const device = (renderer as any).backend.device;
        const gpuTexture = (renderer as any).backend.get(texture)?.texture;
        if (!gpuTexture) throw new Error("backend has no GPUTexture for the StorageTexture");
        const usage = (globalThis as any).GPUBufferUsage;
        const mapMode = (globalThis as any).GPUMapMode;
        const readBuffer = device.createBuffer({
            size: texSize * texSize * 4,
            usage: usage.COPY_DST | usage.MAP_READ
        });
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer(
            { texture: gpuTexture, origin: { x: 0, y: 0, z: 0 } },
            { buffer: readBuffer, bytesPerRow: texSize * 4, rowsPerImage: texSize },
            { width: texSize, height: texSize, depthOrArrayLayers: 1 }
        );
        device.queue.submit([encoder.finish()]);
        await readBuffer.mapAsync(mapMode.READ);
        const words = new Uint32Array(readBuffer.getMappedRange().slice(0));
        readBuffer.unmap();
        readBuffer.destroy();
        return words;
    };

    const texMark = tracker.mark();
    const texCapture = capture.mark();
    let texResult: ProbeResult;
    try {
        const texture = new StorageTexture(texSize, texSize);
        texture.format = RedIntegerFormat;
        texture.type = UnsignedIntType;
        texture.minFilter = NearestFilter;
        texture.magFilter = NearestFilter;
        const texKernel = Fn(() => {
            const gid = globalId.xy;
            const value = gid.y.mul(uint(texSize)).add(gid.x);
            textureStore(texture, gid, uvec4(value, uint(0), uint(0), uint(1))).toWriteOnly();
        })().computeKernel([8, 8, 1]);
        renderer.compute(texKernel, [8, 8, 1]);
        const texels = await readStorageTexture(texture);
        await settleDevice(renderer);
        let texMismatches = 0;
        let firstTexMismatch = "";
        for (let i = 0; i < texSize * texSize; i++) {
            if (texels[i] !== i) {
                texMismatches++;
                if (!firstTexMismatch) firstTexMismatch = `texel ${i}: ${texels[i]}`;
            }
        }
        const texErrors = tracker.since(texMark);
        const texSnippet = findSnippet(capture.since(texCapture), [
            "texture_storage_2d",
            "textureStore"
        ]);
        texResult = {
            name: "P-B.5 r32uint StorageTexture write/readback",
            pass: texMismatches === 0 && texErrors.length === 0,
            detail:
                `${texSize}x${texSize} r32uint, mismatches=${texMismatches}` +
                `${firstTexMismatch ? `, first=${firstTexMismatch}` : ""}` +
                `, gpuErrors=${texErrors.length}${
                    texErrors.length ? ` [${texErrors[0]}]` : ""
                }; WGSL: ${texSnippet.snippet}`
        };
    } catch (error) {
        const texErrors = tracker.since(texMark);
        texResult = {
            name: "P-B.5 r32uint StorageTexture write/readback",
            pass: false,
            detail:
                `threw: ${(error as Error)?.message ?? String(error)}` +
                `, gpuErrors=${texErrors.length}${texErrors.length ? ` [${texErrors[0]}]` : ""}`
        };
    }
    results.push(texResult);

    const sintMark = tracker.mark();
    let sintResult: ProbeResult;
    try {
        const texture = new StorageTexture(texSize, texSize);
        texture.format = RedIntegerFormat;
        texture.type = IntType;
        texture.minFilter = NearestFilter;
        texture.magFilter = NearestFilter;
        const texCapture = capture.mark();
        const texKernel = Fn(() => {
            const gid = globalId.xy;
            const value = int(gid.y.mul(uint(texSize)).add(gid.x)).sub(int(20));
            textureStore(texture, gid, ivec4(value, int(0), int(0), int(1))).toWriteOnly();
        })().computeKernel([8, 8, 1]);
        renderer.compute(texKernel, [8, 8, 1]);
        const texels = await readStorageTexture(texture);
        await settleDevice(renderer);
        const signed = new Int32Array(texels.buffer, texels.byteOffset, texels.length);
        let mismatches = 0;
        let first = "";
        for (let i = 0; i < texSize * texSize; i++) {
            if (signed[i] !== i - 20) {
                mismatches++;
                if (!first) first = `texel ${i}: ${signed[i]} (expected ${i - 20})`;
            }
        }
        const errors = tracker.since(sintMark);
        const snippet = findSnippet(capture.since(texCapture), ["texture_storage_2d", "r32sint"]);
        sintResult = {
            name: "P-B.5b r32sint StorageTexture write/readback",
            pass: mismatches === 0 && errors.length === 0,
            detail:
                `${texSize}x${texSize} r32sint (values -20..${
                    texSize * texSize - 21
                }), mismatches=${mismatches}` +
                `${first ? `, first=${first}` : ""}` +
                `, gpuErrors=${errors.length}${errors.length ? ` [${errors[0]}]` : ""}` +
                `; WGSL: ${snippet.snippet}`
        };
    } catch (error) {
        const errors = tracker.since(sintMark);
        sintResult = {
            name: "P-B.5b r32sint StorageTexture write/readback",
            pass: false,
            detail:
                `threw: ${(error as Error)?.message ?? String(error)}` +
                `, gpuErrors=${errors.length}${errors.length ? ` [${errors[0]}]` : ""}`
        };
    }
    results.push(sintResult);

    // ---------------------------------------------------------------------
    // P-B.6: limits + how many storage buffers a single compute can bind.
    // Test only up to the advertised limit; exceeding it would intentionally
    // generate validation errors and is not needed to answer the question.
    // ---------------------------------------------------------------------
    const limits = capabilities?.device?.limits ?? {};
    const advertised = Number(limits.maxStorageBuffersPerShaderStage ?? 0);
    const maxTotal = advertised > 0 ? Math.min(advertised, 16) : 8;
    const bindMark = tracker.mark();
    let maxBindingsOk = 0;
    let firstBindError = "";
    for (let total = 2; total <= maxTotal; total++) {
        const readonlyCount = total - 1;
        const inputs: StorageBufferAttribute[] = [];
        const inputNodes: any[] = [];
        for (let i = 0; i < readonlyCount; i++) {
            const attribute = new StorageBufferAttribute(64, 1, Uint32Array);
            (attribute.array as Uint32Array).fill(1);
            inputs.push(attribute);
            inputNodes.push(storage(attribute, "uint", 64).toReadOnly());
        }
        const output = new StorageBufferAttribute(64, 1, Uint32Array);
        const outputNode = storage(output, "uint", 64);
        const kernel = Fn(() => {
            const i = globalId.x;
            let sum = uint(0);
            for (const input of inputNodes) sum = sum.add(input.element(i));
            outputNode.element(i).assign(sum);
        })().computeKernel([64, 1, 1]);
        try {
            renderer.compute(kernel, [1, 1, 1]);
            const words = new Uint32Array(await renderer.getArrayBufferAsync(output, null, 0, 256));
            await settleDevice(renderer);
            const errors = tracker.since(bindMark);
            if (errors.length > 0) {
                firstBindError = errors[0];
                break;
            }
            if (words[0] !== readonlyCount) {
                firstBindError = `total=${total} produced ${words[0]} (expected ${readonlyCount})`;
                break;
            }
            maxBindingsOk = total;
            void inputs;
        } catch (error) {
            firstBindError = (error as Error)?.message ?? String(error);
            break;
        }
    }
    const bindErrors = tracker.since(bindMark);
    await sleep(60);
    results.push({
        name: "P-B.6 device limits + storage-buffer binding ceiling",
        pass: maxBindingsOk >= 2 && bindErrors.length === 0,
        detail:
            `advertised maxStorageBuffersPerShaderStage=${advertised || "n/a"}` +
            `, maxStorageBufferBindingSize=${limits.maxStorageBufferBindingSize}` +
            `, maxBufferSize=${limits.maxBufferSize}` +
            `, maxWorkgroupSizeXYZ=${limits.maxComputeWorkgroupSizeX}/${limits.maxComputeWorkgroupSizeY}/${limits.maxComputeWorkgroupSizeZ}` +
            `, maxInvocations=${limits.maxComputeInvocationsPerWorkgroup}` +
            `, maxWorkgroupsPerDim=${limits.maxComputeWorkgroupsPerDimension}` +
            `, testedTotalStorageBindingsOK=${maxBindingsOk}` +
            `${firstBindError ? `, firstCeiling=${firstBindError}` : ""}` +
            `, gpuErrors=${bindErrors.length}${bindErrors.length ? ` [${bindErrors[0]}]` : ""}`
    });

    return results;
}
