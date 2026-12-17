/* Copyright (C) 2026 flywave.gl contributors */

// @ts-nocheck — TSL node types in @types/three are stricter than the runtime API.

/**
 * P-A: u32 depth pool in a storage buffer, fragment-side 56-tap reads and
 * the compute-before-fragment submission order.
 *
 * The GPU depth field is produced by an atomicMax compute kernel (two
 * writers per texel, mirroring UE's InterlockedMax(asuint(DeviceZ))). A
 * full-screen 2560x1440 fragment shader then performs 7 rays x 8 steps of
 * data-dependent storage-buffer loads, with the loop bounds coming from
 * uniforms and an optional per-pixel early exit. Results are packed as raw
 * u32 bits into an RGBA8 render target so readback is byte-exact.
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
    Break,
    Fn,
    If,
    Loop,
    bitcast,
    float,
    globalId,
    max,
    screenCoordinate,
    atomicMax,
    select,
    storage,
    uint,
    uniform,
    vec4
} from "three/tsl";

import {
    type GpuErrorTracker,
    type ProbeResult,
    type ShaderCapture,
    bitsToFloat,
    depthBitsAt,
    findSnippet,
    hash32Cpu,
    hash32Node,
    median,
    packBitsToBytes,
    settleDevice,
    sleep,
    unpackBits
} from "./probeShared";

export const PROBE_WIDTH = 2560;
export const PROBE_HEIGHT = 1440;
const DEPTH_SIZE = 2048;
const DEPTH_TEXELS = DEPTH_SIZE * DEPTH_SIZE;
const RAYS = 7;
const STEPS = 8;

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

/**
 * Ray origin must match `expectedRayBits` exactly. Kept in one place so the
 * CPU reference and the shader cannot drift.
 */
const raySeed = (px: number, py: number, ray: number): number =>
    hash32Cpu((px ^ (py << 11) ^ Math.imul(ray, 0x27d4eb2d)) >>> 0);

/** CPU twin of the fragment ray march (max of positive float bit patterns). */
export function expectedRayBits(
    px: number,
    py: number,
    rays: number,
    steps: number,
    depth: Uint32Array
): { bits: number; exits: number; loads: number } {
    let acc = 0;
    let exits = 0;
    let loads = 0;
    for (let ray = 0; ray < rays; ray++) {
        const seed = raySeed(px, py, ray);
        let sx = seed & 2047;
        let sy = (seed >>> 11) & 2047;
        for (let step = 0; step < steps; step++) {
            const index = ((sy << 11) | sx) >>> 0;
            const bits = depth[index];
            loads++;
            if (bits > acc) acc = bits;
            if (bits === 0) {
                exits++;
                break;
            }
            sx = (sx + (bits & 7) + 1) & 2047;
            sy = (sy + ((bits >>> 3) & 7) + 1) & 2047;
        }
    }
    return { bits: acc >>> 0, exits, loads };
}

/** Byte-exact RGBA8 round-trip calibration (no color-space surprises). */
export async function runBytePackCalibration(
    renderer: any,
    tracker: GpuErrorTracker
): Promise<ProbeResult> {
    const mark = tracker.mark();
    const size = 256;
    const target = makeTarget(size, size);
    const material = new MeshBasicNodeMaterial();
    material.depthTest = false;
    material.depthWrite = false;
    material.toneMapped = false;
    material.fragmentNode = Fn(() => {
        const px = uint(screenCoordinate.x).bitAnd(uint(255));
        const py = uint(screenCoordinate.y).bitAnd(uint(255));
        return packBitsToBytes(px.shiftLeft(uint(8)).bitOr(py));
    })();
    const { scene, camera } = makeFullscreenSetup(material);

    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    const data = (await renderer.readRenderTargetPixelsAsync(
        target,
        0,
        0,
        size,
        size
    )) as Uint8Array;
    await settleDevice(renderer);

    let mismatches = 0;
    let first = "";
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const expected = ((x << 8) | y) >>> 0;
            const got = unpackBits(data, y * size + x);
            if (got !== expected) {
                mismatches++;
                if (!first) first = `(${x},${y}) expected ${expected} got ${got}`;
            }
        }
    }
    const errors = tracker.since(mark);
    return {
        name: "Calibration: RGBA8 byte pack/readback",
        pass: mismatches === 0 && errors.length === 0,
        detail: `256x256, mismatches=${mismatches}${first ? `, first=${first}` : ""}, gpuErrors=${
            errors.length
        }${errors.length ? ` [${errors[0]}]` : ""}`
    };
}

export async function runProbeA(
    renderer: any,
    capture: ShaderCapture,
    tracker: GpuErrorTracker
): Promise<ProbeResult[]> {
    const results: ProbeResult[] = [];

    // ---------------------------------------------------------------------
    // Depth pool: 2048x2048 u32 = 16 MiB, two atomicMax writers per texel.
    // ---------------------------------------------------------------------
    const depthAttribute = new StorageBufferAttribute(DEPTH_TEXELS, 1, Uint32Array);
    const depthAtomic = storage(depthAttribute, "uint", DEPTH_TEXELS).toAtomic();
    const depthRead = storage(depthAttribute, "uint", DEPTH_TEXELS).toReadOnly();

    const writerKernel = Fn(() => {
        const gid = globalId.x;
        const texel = gid.mod(uint(DEPTH_TEXELS));
        const salt = gid.div(uint(DEPTH_TEXELS));
        const h = hash32Node(texel.add(salt.mul(uint(0x9e3779b9))));
        const bits = select(
            h.bitAnd(uint(7)).equal(uint(0)),
            uint(0),
            h.bitAnd(uint(0x007fffff)).bitOr(uint(0x3f000000))
        );
        // UE InterlockedMax(asuint(DeviceZ)) equivalent.
        atomicMax(depthAtomic.element(texel), bits);
    })().computeKernel([256, 1, 1]);

    // ---------------------------------------------------------------------
    // Fragment ray march. Loop bounds are uniforms, not compile-time constants.
    // ---------------------------------------------------------------------
    const uRaysNoExit = uniform(RAYS, "uint");
    const uStepsNoExit = uniform(STEPS, "uint");
    const uRaysExit = uniform(RAYS, "uint");
    const uStepsExit = uniform(STEPS, "uint");

    const buildRayMaterial = (
        raysUniform: any,
        stepsUniform: any,
        earlyExit: boolean
    ): MeshBasicNodeMaterial => {
        const material = new MeshBasicNodeMaterial();
        material.depthTest = false;
        material.depthWrite = false;
        material.toneMapped = false;
        material.fragmentNode = Fn(() => {
            const px = uint(screenCoordinate.x);
            const py = uint(screenCoordinate.y);
            const acc = float(0).toVar();
            Loop({ name: "r", start: uint(0), end: raysUniform, type: "uint" }, ({ r }: any) => {
                const seed = hash32Node(
                    px.bitXor(py.shiftLeft(uint(11))).bitXor(r.mul(uint(0x27d4eb2d)))
                );
                const sx = seed.bitAnd(uint(2047)).toVar();
                const sy = seed.shiftRight(uint(11)).bitAnd(uint(2047)).toVar();
                // A ray that reaches an empty texel is dead: later taps contribute
                // zero. The early-exit variant breaks, the control variant masks
                // the remaining loads, so both must produce identical results.
                const alive = uint(1).toVar();
                Loop({ name: "s", start: uint(0), end: stepsUniform, type: "uint" }, () => {
                    const index = sy.shiftLeft(uint(11)).bitOr(sx);
                    const rawBits = depthRead.element(index).toVar();
                    const bits = select(alive.equal(uint(1)), rawBits, uint(0));
                    const value = bitcast(bits, "float");
                    acc.assign(max(acc, value));
                    if (earlyExit) {
                        If(alive.equal(uint(0)), () => {
                            Break();
                        });
                    }
                    If(value.equal(float(0)), () => {
                        alive.assign(uint(0));
                    });
                    sx.assign(
                        sx
                            .add(bits.bitAnd(uint(7)))
                            .add(uint(1))
                            .bitAnd(uint(2047))
                    );
                    sy.assign(
                        sy
                            .add(bits.shiftRight(uint(3)).bitAnd(uint(7)))
                            .add(uint(1))
                            .bitAnd(uint(2047))
                    );
                });
            });
            return packBitsToBytes(bitcast(acc, "uint"));
        })();
        return material;
    };

    const noExitMaterial = buildRayMaterial(uRaysNoExit, uStepsNoExit, false);
    const exitMaterial = buildRayMaterial(uRaysExit, uStepsExit, true);
    const noExitSetup = makeFullscreenSetup(noExitMaterial);
    const exitSetup = makeFullscreenSetup(exitMaterial);

    const totalPixels = PROBE_WIDTH * PROBE_HEIGHT;
    const noExitTarget = makeTarget(PROBE_WIDTH, PROBE_HEIGHT);
    const exitTarget = makeTarget(PROBE_WIDTH, PROBE_HEIGHT);

    // ---------------------------------------------------------------------
    // CPU reference for the depth field.
    // ---------------------------------------------------------------------
    const expectedDepth = new Uint32Array(DEPTH_TEXELS);
    for (let a = 0; a < DEPTH_TEXELS; a++) {
        const a0 = depthBitsAt(a, 0);
        const a1 = depthBitsAt(a, 1);
        expectedDepth[a] = a0 > a1 ? a0 : a1;
    }

    // ---------------------------------------------------------------------
    // Submission order test: compute first, then BOTH fragment passes, with
    // no CPU-side await/readback in between.
    // ---------------------------------------------------------------------
    const markA = tracker.mark();
    const captureMarkA = capture.mark();
    renderer.compute(writerKernel, [DEPTH_TEXELS / 128, 1, 1]);
    renderer.setRenderTarget(noExitTarget);
    renderer.render(noExitSetup.scene, noExitSetup.camera);
    renderer.setRenderTarget(exitTarget);
    renderer.render(exitSetup.scene, exitSetup.camera);
    renderer.setRenderTarget(null);

    const noExitData = (await renderer.readRenderTargetPixelsAsync(
        noExitTarget,
        0,
        0,
        PROBE_WIDTH,
        PROBE_HEIGHT
    )) as Uint8Array;
    const exitData = (await renderer.readRenderTargetPixelsAsync(
        exitTarget,
        0,
        0,
        PROBE_WIDTH,
        PROBE_HEIGHT
    )) as Uint8Array;
    const depthWords = new Uint32Array(
        await renderer.getArrayBufferAsync(depthAttribute, null, 0, DEPTH_TEXELS * 4)
    );
    await settleDevice(renderer);
    const errorsA = tracker.since(markA);

    let depthMismatches = 0;
    let firstDepthMismatch = "";
    for (let a = 0; a < DEPTH_TEXELS; a++) {
        if (depthWords[a] !== expectedDepth[a]) {
            depthMismatches++;
            if (!firstDepthMismatch) {
                firstDepthMismatch = `texel ${a}: gpu=${depthWords[a]} cpu=${expectedDepth[a]}`;
            }
        }
    }
    const snippetA1 = findSnippet(capture.since(captureMarkA), ["atomicMax", "atomic<"]);
    results.push({
        name: "P-A.1 compute atomicMax depth pool (2048x2048 u32)",
        pass: depthMismatches === 0 && errorsA.length === 0,
        detail:
            `texels=${DEPTH_TEXELS}, 2 writers/texel, mismatches=${depthMismatches}` +
            `${firstDepthMismatch ? `, first=${firstDepthMismatch}` : ""}` +
            `, gpuErrors=${errorsA.length}${errorsA.length ? ` [${errorsA[0]}]` : ""}` +
            `; WGSL: ${snippetA1.snippet}`
    });

    // ---------------------------------------------------------------------
    // Fragment readback vs CPU. CPU-side evaluation is limited to a
    // deterministic sample (3.7M x 56 taps would dominate runtime).
    // ---------------------------------------------------------------------
    let nonEmpty = 0;
    for (let i = 0; i < totalPixels; i++) {
        if (unpackBits(noExitData, i) !== 0) nonEmpty++;
    }
    const sampleCount = 2048;
    let sampleMismatches = 0;
    let maxAbsError = 0;
    let sampledExits = 0;
    let firstSampleMismatch = "";
    for (let s = 0; s < sampleCount; s++) {
        const pixel = Math.floor((s * (totalPixels - 1)) / (sampleCount - 1));
        const px = pixel % PROBE_WIDTH;
        const py = Math.floor(pixel / PROBE_WIDTH);
        const expected = expectedRayBits(px, py, RAYS, STEPS, expectedDepth);
        sampledExits += expected.exits;
        const got = unpackBits(noExitData, pixel);
        if (got !== expected.bits) {
            sampleMismatches++;
            if (!firstSampleMismatch) {
                firstSampleMismatch =
                    `pixel(${px},${py}) gpu=${got} cpu=${expected.bits} ` +
                    `floatGpu=${bitsToFloat(got)} floatCpu=${bitsToFloat(expected.bits)}`;
            }
        }
        const error = Math.abs(bitsToFloat(got) - bitsToFloat(expected.bits));
        if (error > maxAbsError) maxAbsError = error;
    }
    const snippetA2 = findSnippet(capture.since(captureMarkA), ["for (", "depthBuffer["]);
    const snippetA2Decl = findSnippet(capture.since(captureMarkA), ["var<storage, read>"]);
    results.push({
        name: "P-A.2 fragment 7x8=56 data-dependent taps at 2560x1440",
        pass: errorsA.length === 0 && nonEmpty > 0,
        detail:
            `pixels=${totalPixels}, taps/pixel<=${RAYS * STEPS}, nonEmptyPixels=${nonEmpty}` +
            `, gpuErrors=${errorsA.length}${errorsA.length ? ` [${errorsA[0]}]` : ""}` +
            `; WGSL: ${snippetA2.snippet}` +
            `; readOnlyDecl: ${snippetA2Decl.snippet}`
    });
    results.push({
        name: "P-A.3 RTT readback vs CPU reference (bitwise)",
        pass: sampleMismatches === 0 && errorsA.length === 0,
        detail:
            `sample=${sampleCount} scattered pixels, bitwiseMismatches=${sampleMismatches}` +
            `${firstSampleMismatch ? `, first=${firstSampleMismatch}` : ""}` +
            `, maxAbsFloatError=${maxAbsError}, cpuPredictedEarlyExits=${sampledExits}`
    });

    // ---------------------------------------------------------------------
    // Early-exit equivalence (per-pixel divergent control flow).
    // ---------------------------------------------------------------------
    let exitMismatches = 0;
    let firstExitMismatch = "";
    for (let i = 0; i < totalPixels; i++) {
        const a = unpackBits(noExitData, i);
        const b = unpackBits(exitData, i);
        if (a !== b) {
            exitMismatches++;
            if (!firstExitMismatch) firstExitMismatch = `pixel ${i}: noExit=${a} exit=${b}`;
        }
    }
    const snippetExit = findSnippet(capture.since(captureMarkA), ["break;"]);
    results.push({
        name: "P-A.4 per-pixel early exit equivalence",
        pass: exitMismatches === 0 && errorsA.length === 0,
        detail:
            `all ${totalPixels} pixels compared, mismatches=${exitMismatches}` +
            `${firstExitMismatch ? `, first=${firstExitMismatch}` : ""}` +
            `, gpuErrors=${errorsA.length}${errorsA.length ? ` [${errorsA[0]}]` : ""}` +
            `; WGSL: ${snippetExit.snippet}`
    });

    // ---------------------------------------------------------------------
    // Uniform-driven loop bound: changing uSteps after compilation must change
    // the result (proves the bound is not baked into the shader).
    // ---------------------------------------------------------------------
    const small = makeTarget(64, 64);
    uStepsNoExit.value = 4;
    renderer.setRenderTarget(small);
    renderer.render(noExitSetup.scene, noExitSetup.camera);
    renderer.setRenderTarget(null);
    const smallData = (await renderer.readRenderTargetPixelsAsync(
        small,
        0,
        0,
        64,
        64
    )) as Uint8Array;
    await settleDevice(renderer);
    let uniformMismatches = 0;
    for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 64; x++) {
            const expected = expectedRayBits(x, y, RAYS, 4, expectedDepth);
            if (unpackBits(smallData, y * 64 + x) !== expected.bits) uniformMismatches++;
        }
    }
    uStepsNoExit.value = STEPS;
    const errorsUniform = tracker.since(markA);
    results.push({
        name: "P-A.5 compute->fragment ordering + uniform loop bounds",
        pass: uniformMismatches === 0 && errorsUniform.length === 0,
        detail:
            "compute submitted, then two fragment draws, then readbacks (no CPU sync between); " +
            `uSteps=4 after compile: mismatches=${uniformMismatches}/4096` +
            `, gpuErrors=${errorsUniform.length}${
                errorsUniform.length ? ` [${errorsUniform[0]}]` : ""
            }`
    });

    // ---------------------------------------------------------------------
    // Rough frame cost: rAF interval delta (GPU timestamps are not trusted).
    // ---------------------------------------------------------------------
    const baselineMaterial = new MeshBasicNodeMaterial();
    baselineMaterial.depthTest = false;
    baselineMaterial.depthWrite = false;
    baselineMaterial.fragmentNode = vec4(0.25, 0.5, 0.75, 1);
    const baselineSetup = makeFullscreenSetup(baselineMaterial);
    const timingTarget = makeTarget(PROBE_WIDTH, PROBE_HEIGHT);
    const measure = async (setup: { scene: Scene; camera: OrthographicCamera }, frames: number) => {
        const intervals: number[] = [];
        const renders: number[] = [];
        let last = 0;
        for (let i = 0; i < frames; i++) {
            await new Promise<void>(resolve =>
                requestAnimationFrame(() => {
                    const now = performance.now();
                    if (last > 0) intervals.push(now - last);
                    last = now;
                    const t0 = performance.now();
                    renderer.setRenderTarget(timingTarget);
                    renderer.render(setup.scene, setup.camera);
                    renderer.setRenderTarget(null);
                    renders.push(performance.now() - t0);
                    resolve();
                })
            );
        }
        return { intervals, renders };
    };
    const baseline = await measure(baselineSetup, 8);
    const heavy = await measure(noExitSetup, 45);
    const drainStart = performance.now();
    for (let i = 0; i < 20; i++) {
        renderer.setRenderTarget(timingTarget);
        renderer.render(noExitSetup.scene, noExitSetup.camera);
        renderer.setRenderTarget(null);
    }
    const device = (renderer as any).backend.device;
    await device.queue.onSubmittedWorkDone();
    const drainPerPass = (performance.now() - drainStart) / 20;
    const medianBaseline = median(baseline.intervals);
    const medianHeavy = median(heavy.intervals);
    const medianBaselineRender = median(baseline.renders);
    const medianHeavyRender = median(heavy.renders);
    await sleep(80);
    const errorsTiming = tracker.since(markA);
    results.push({
        name: "P-A.6 rough 56-tap frame cost (rAF interval delta)",
        pass: errorsTiming.length === 0,
        detail:
            `rAF median: baseline=${medianBaseline.toFixed(2)}ms, 56-tap=${medianHeavy.toFixed(
                2
            )}ms, delta=${(medianHeavy - medianBaseline).toFixed(2)}ms; ` +
            `render() submit median: baseline=${medianBaselineRender.toFixed(
                2
            )}ms, 56-tap=${medianHeavyRender.toFixed(2)}ms; ` +
            `queueDrain=${drainPerPass.toFixed(2)}ms/pass (20 back-to-back renders); ` +
            `frames=${heavy.intervals.length}; rough only (GPU timestamps unreliable)`
    });

    return results;
}
