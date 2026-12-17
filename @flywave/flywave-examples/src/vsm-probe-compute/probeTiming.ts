/* Copyright (C) 2026 flywave.gl contributors */

// @ts-nocheck — TSL node types in @types/three are stricter than the runtime API.

/**
 * Task B: paired frame-cost measurement for the 56-tap SMRT-like pass.
 *
 * Same page, same shader, same 2048x2048 u32 depth pool as P-A.2. The only
 * difference between the two states is the uniform `uRays`: 0 taps vs
 * 7 rays x 8 steps = 56 data-dependent storage-buffer loads. Each sample is
 * `performance.now()` -> render -> `queue.onSubmittedWorkDone()` -> now, and
 * the two states alternate within every pair.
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
    Loop,
    atomicMax,
    bitcast,
    float,
    globalId,
    max,
    screenCoordinate,
    select,
    storage,
    uint,
    uniform
} from "three/tsl";

import {
    type GpuErrorTracker,
    type ProbeResult,
    hash32Node,
    median,
    packBitsToBytes,
    settleDevice
} from "./probeShared";

const WIDTH = 2560;
const HEIGHT = 1440;
const DEPTH_SIZE = 2048;
const DEPTH_TEXELS = DEPTH_SIZE * DEPTH_SIZE;
const SAMPLES = 30;

const mad = (values: number[]): number => {
    const center = median(values);
    return median(values.map(value => Math.abs(value - center)));
};

const makeTarget = (): RenderTarget => {
    const target = new RenderTarget(WIDTH, HEIGHT, {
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

export async function runTapTiming(
    renderer: any,
    tracker: GpuErrorTracker
): Promise<ProbeResult[]> {
    const mark = tracker.mark();
    const device = (renderer as any).backend.device;

    // Same deterministic two-writer depth pool as P-A.1.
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
        atomicMax(depthAtomic.element(texel), bits);
    })().computeKernel([256, 1, 1]);
    renderer.compute(writerKernel, [DEPTH_TEXELS / 128, 1, 1]);

    // Same ray-march shape as P-A.2; only the uniform ray count changes.
    const uRays = uniform(7, "uint");
    const material = new MeshBasicNodeMaterial();
    material.depthTest = false;
    material.depthWrite = false;
    material.toneMapped = false;
    material.fragmentNode = Fn(() => {
        const px = uint(screenCoordinate.x);
        const py = uint(screenCoordinate.y);
        const acc = float(0).toVar();
        Loop({ name: "r", start: uint(0), end: uRays, type: "uint" }, ({ r }: any) => {
            const seed = hash32Node(
                px.bitXor(py.shiftLeft(uint(11))).bitXor(r.mul(uint(0x27d4eb2d)))
            );
            const sx = seed.bitAnd(uint(2047)).toVar();
            const sy = seed.shiftRight(uint(11)).bitAnd(uint(2047)).toVar();
            Loop({ name: "s", start: uint(0), end: uint(8), type: "uint" }, () => {
                const index = sy.shiftLeft(uint(11)).bitOr(sx);
                const bits = depthRead.element(index).toVar();
                acc.assign(max(acc, bitcast(bits, "float")));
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

    const scene = new Scene();
    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    camera.position.z = 1;
    const quad = new Mesh(new PlaneGeometry(2, 2), material);
    quad.frustumCulled = false;
    scene.add(quad);
    const target = makeTarget();

    const renderOnce = async (rays: number): Promise<number> => {
        uRays.value = rays;
        const start = performance.now();
        renderer.setRenderTarget(target);
        renderer.render(scene, camera);
        renderer.setRenderTarget(null);
        await device.queue.onSubmittedWorkDone();
        return performance.now() - start;
    };

    // Warm-up (pipeline compile + depth fill).
    await renderOnce(7);
    await renderOnce(0);
    await renderOnce(7);
    await renderOnce(0);
    await settleDevice(renderer, 100);

    const tiers = [
        { taps: 56, rays: 7 },
        { taps: 32, rays: 4 },
        { taps: 16, rays: 2 },
        { taps: 8, rays: 1 }
    ];
    const results: ProbeResult[] = [];
    const summary: string[] = [];

    for (const tier of tiers) {
        const low: number[] = [];
        const high: number[] = [];
        const diffs: number[] = [];
        for (let i = 0; i < SAMPLES; i++) {
            let lowSample: number;
            let highSample: number;
            if (i % 2 === 0) {
                lowSample = await renderOnce(0);
                highSample = await renderOnce(tier.rays);
            } else {
                highSample = await renderOnce(tier.rays);
                lowSample = await renderOnce(0);
            }
            low.push(lowSample);
            high.push(highSample);
            diffs.push(highSample - lowSample);
        }
        const lowMedian = median(low);
        const highMedian = median(high);
        const diffMedian = median(diffs);
        const drift = median(low.slice(0, 10)) - median(low.slice(low.length - 10, low.length));
        summary.push(
            `taps=${tier.taps}: 0=${lowMedian.toFixed(2)}ms/${mad(low).toFixed(2)}` +
                `, N=${highMedian.toFixed(2)}ms/${mad(high).toFixed(2)}` +
                `, diff=${diffMedian.toFixed(2)}ms/${mad(diffs).toFixed(2)}`
        );
        void drift;
        results.push({
            name: `B paired cost, taps=${tier.taps} (rays=${tier.rays}) vs taps=0`,
            pass: tracker.since(mark).length === 0,
            detail:
                `samples=${SAMPLES} alternating pairs; ` +
                `0-tap median=${lowMedian.toFixed(2)}ms MAD=${mad(low).toFixed(2)}ms; ` +
                `${tier.taps}-tap median=${highMedian.toFixed(2)}ms MAD=${mad(high).toFixed(
                    2
                )}ms; ` +
                `paired diff median=${diffMedian.toFixed(2)}ms MAD=${mad(diffs).toFixed(2)}ms; ` +
                `perTap=${(diffMedian / tier.taps).toFixed(3)}ms/tap`
        });
    }

    // Final zero-tap check: if the GPU state drifted, this differs from the
    // paired baselines above.
    const finalZero: number[] = [];
    for (let i = 0; i < 10; i++) finalZero.push(await renderOnce(0));
    await settleDevice(renderer, 50);
    const errors = tracker.since(mark);
    const info = (renderer as any).backend?.device
        ? `userAgent=${(navigator as any).userAgent}`
        : "no device";
    results.push({
        name: "B summary / drift check",
        pass: errors.length === 0,
        detail:
            summary.join("; ") +
            `; final 0-tap median=${median(finalZero).toFixed(2)}ms` +
            ` (MAD ${mad(finalZero).toFixed(2)}ms); ${info}` +
            `; gpuErrors=${errors.length}${errors.length ? ` [${errors[0]}]` : ""}`
    });

    return results;
}
