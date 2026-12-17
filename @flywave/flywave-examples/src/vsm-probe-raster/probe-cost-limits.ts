/* Copyright (C) 2026 flywave.gl contributors */

/**
 * R6 (rough CPU submit cost) and R7 (pool size limit) probes.
 *
 * R6 is deliberately a CPU-side measurement: GPU timestamps are not reliable on
 * this machine, and other applications may occupy the GPU. The numbers here are
 * indicative only. Each method submits the same 200 casters x 20 pages = 4000
 * draws.
 */

import {
    ArrayCamera,
    OrthographicCamera,
    Scene,
    Vector4,
    type Mesh,
    type WebGPURenderer
} from "three/webgpu";

import {
    addBox,
    channelAt,
    clearPoolDepth,
    createDepthPool,
    DepthWindowExporter,
    disposeDepthPool,
    formatMs,
    getDevice,
    measureFrameIntervals,
    median,
    renderRetained,
    timeSubmit,
    waitGpu,
    type ProbeEnv,
    type ProbeResult
} from "./probe-core";

const OBJECTS = 200;
const PAGES = 20;
const PAGE = 128;
const WINDOW = 64;
const FRAMES = 20;

interface CostRow {
    size: string;
    method: string;
    cpuMs: number;
    gpuMs: number;
    frameMs: number;
    drawCalls: number;
}

function makeResult(name: string, pass: boolean, detail: string): ProbeResult {
    return { name, pass, detail };
}

/** Builds 200 overlapping casters spread over the orthographic view. */
function createCasterScene(): { scene: Scene; camera: OrthographicCamera; boxes: Mesh[] } {
    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
    camera.updateMatrixWorld(true);
    const scene = new Scene();
    const boxes: Mesh[] = [];
    for (let i = 0; i < OBJECTS; i++) {
        const column = i % 20;
        const row = Math.floor(i / 20);
        const x = -0.95 + column * 0.1;
        const y = -0.9 + row * 0.18;
        const z = -5 - (i % 5) * 0.5;
        const box = addBox(scene, x, y, z, 0.5, 0xffffff);
        box.userData.page = i % PAGES;
        boxes.push(box);
    }
    return { scene, camera, boxes };
}

/** R2-style submit: one render call per page, RT viewport/scissor updated per call. */
function submitPages(
    renderer: WebGPURenderer,
    pool: ReturnType<typeof createDepthPool>,
    scene: Scene,
    camera: OrthographicCamera
): void {
    for (let page = 0; page < PAGES; page++) {
        pool.rt.viewport.set(page * PAGE, 0, PAGE, PAGE);
        pool.rt.scissor.set(page * PAGE, 0, PAGE, PAGE);
        pool.rt.scissorTest = true;
        renderer.setRenderTarget(pool.rt);
        renderer.render(scene, camera);
    }
}

/**
 * Paired baseline for the R2/R3/R4 rows: the same 200 casters are submitted
 * once (no page loop) into a single page-sized viewport. Fill rate is therefore
 * equal to one page, so `on - off` isolates the per-page / per-viewport submit
 * cost rather than the cost of the scene itself.
 */
function submitOncePage(
    renderer: WebGPURenderer,
    pool: ReturnType<typeof createDepthPool>,
    scene: Scene,
    camera: OrthographicCamera
): void {
    pool.rt.viewport.set(0, 0, PAGE, PAGE);
    pool.rt.scissor.set(0, 0, PAGE, PAGE);
    pool.rt.scissorTest = true;
    renderer.setRenderTarget(pool.rt);
    renderer.render(scene, camera);
}

/** R3-style submit: one pass, viewport/scissor per object per page. */
function submitPerObject(
    renderer: WebGPURenderer,
    pool: ReturnType<typeof createDepthPool>,
    scene: Scene,
    camera: OrthographicCamera
): void {
    const backend = renderer.backend as any;
    const drawObject = (
        object: any,
        objectScene: any,
        objectCamera: any,
        geometry: any,
        material: any,
        group: any,
        lightsNode: any,
        clippingContext: any,
        passId: any
    ): void => {
        const context = (renderer as any)._currentRenderContext;
        for (let page = 0; page < PAGES; page++) {
            const x = page * PAGE;
            context.viewportValue.set(x, 0, PAGE, PAGE);
            context.viewportValue.minDepth = 0;
            context.viewportValue.maxDepth = 1;
            context.scissorValue.set(x, 0, PAGE, PAGE);
            backend.updateViewport(context);
            backend.updateScissor(context);
            renderer.renderObject(
                object,
                objectScene,
                objectCamera,
                geometry,
                material,
                group,
                lightsNode,
                clippingContext,
                passId
            );
        }
    };
    pool.rt.viewport.set(0, 0, PAGE, PAGE);
    pool.rt.scissor.set(0, 0, PAGE, PAGE);
    pool.rt.scissorTest = true;
    renderer.setRenderObjectFunction(drawObject);
    try {
        renderer.setRenderTarget(pool.rt);
        renderer.render(scene, camera);
    } finally {
        renderer.setRenderObjectFunction(null);
    }
}

/** R4-style submit: one ArrayCamera with 20 sub-viewports. */
function submitArrayCamera(
    renderer: WebGPURenderer,
    pool: ReturnType<typeof createDepthPool>,
    scene: Scene,
    camera: OrthographicCamera
): void {
    if (!camera.userData.arrayCamera) {
        const subCameras: OrthographicCamera[] = [];
        for (let page = 0; page < PAGES; page++) {
            const sub = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
            sub.position.copy(camera.position);
            sub.viewport = new Vector4(page * PAGE, 0, PAGE, PAGE);
            sub.updateMatrixWorld(true);
            subCameras.push(sub);
        }
        const arrayCamera = new ArrayCamera(subCameras as any);
        arrayCamera.position.copy(camera.position);
        arrayCamera.updateMatrixWorld(true);
        arrayCamera.updateProjectionMatrix();
        camera.userData.arrayCamera = arrayCamera;
    }
    renderer.setRenderTarget(pool.rt);
    renderer.render(scene, camera.userData.arrayCamera as ArrayCamera);
}

async function measureMethod(
    renderer: WebGPURenderer,
    submit: () => void,
    label: string,
    sizeLabel: string
): Promise<CostRow> {
    // Warmup: compile pipelines and allocate bind groups.
    submit();
    await waitGpu(renderer);

    const cpu: number[] = [];
    const gpu: number[] = [];
    for (let i = 0; i < 3; i++) {
        const sample = await timeSubmit(renderer, submit);
        cpu.push(sample.cpuMs);
        gpu.push(sample.gpuMs);
    }
    renderer.info.reset();
    submit();
    const drawCalls = renderer.info.render.drawCalls;
    await waitGpu(renderer);
    const frames = await measureFrameIntervals(renderer, submit, FRAMES);

    return {
        size: sizeLabel,
        method: label,
        cpuMs: median(cpu),
        gpuMs: median(gpu),
        frameMs: median(frames),
        drawCalls
    };
}

/** R6: rough cost of the three submission strategies at two pool sizes. */
export async function runR6(env: ProbeEnv): Promise<ProbeResult> {
    const { renderer } = env;
    const errorMark = env.gpuErrors.length;
    const rows: CostRow[] = [];
    const failures: string[] = [];

    for (const [width, height] of [
        [4096, 2048],
        [16384, 2048]
    ]) {
        const sizeLabel = `${width}x${height}`;
        let pool: ReturnType<typeof createDepthPool> | null = null;
        try {
            pool = createDepthPool(width, height);
            const { scene, camera } = createCasterScene();
            clearPoolDepth(renderer, pool);

            rows.push(
                await measureMethod(
                    renderer,
                    () => submitPages(renderer, pool!, scene, camera),
                    "R2 ON (20 pages)",
                    sizeLabel
                )
            );
            rows.push(
                await measureMethod(
                    renderer,
                    () => submitOncePage(renderer, pool!, scene, camera),
                    "R2 OFF (1 page)",
                    sizeLabel
                )
            );
            rows.push(
                await measureMethod(
                    renderer,
                    () => submitPerObject(renderer, pool!, scene, camera),
                    "R3 ON (20 pages)",
                    sizeLabel
                )
            );
            rows.push(
                await measureMethod(
                    renderer,
                    () => submitOncePage(renderer, pool!, scene, camera),
                    "R3 OFF (1 page)",
                    sizeLabel
                )
            );
            rows.push(
                await measureMethod(
                    renderer,
                    () => submitArrayCamera(renderer, pool!, scene, camera),
                    "R4 ON (20 sub-viewports)",
                    sizeLabel
                )
            );
            rows.push(
                await measureMethod(
                    renderer,
                    () => submitOncePage(renderer, pool!, scene, camera),
                    "R4 OFF (1 camera)",
                    sizeLabel
                )
            );
        } catch (error) {
            failures.push(`${sizeLabel}: ${String(error)}`);
        } finally {
            if (pool) {
                disposeDepthPool(pool);
            }
            await waitGpu(renderer);
        }
    }

    const newErrors = env.gpuErrors.slice(errorMark);
    const pass = failures.length === 0 && newErrors.length === 0 && rows.length === 12;
    for (const row of rows) {
        env.log(
            `R6 ${row.size} ${row.method}: cpu=${formatMs(row.cpuMs)}ms gpu=${formatMs(
                row.gpuMs
            )}ms frame=${formatMs(row.frameMs)}ms calls=${row.drawCalls}`
        );
    }

    // Paired deltas: per-viewport drawing ON minus the single-page baseline.
    const deltaRows: string[] = [];
    for (const size of ["4096x2048", "16384x2048"]) {
        for (const method of ["R2", "R3", "R4"]) {
            const on = rows.find(row => row.size === size && row.method.startsWith(`${method} ON`));
            const off = rows.find(
                row => row.size === size && row.method.startsWith(`${method} OFF`)
            );
            if (on && off) {
                deltaRows.push(
                    `${size} ${method} delta: cpu ${formatMs(on.cpuMs - off.cpuMs)} ms, ` +
                        `rAF ${formatMs(on.frameMs - off.frameMs)} ms ` +
                        `(on ${formatMs(on.cpuMs)} / off ${formatMs(off.cpuMs)} ms, ` +
                        `draws ${on.drawCalls} / ${off.drawCalls})`
                );
            }
        }
    }

    const summary = rows
        .map(
            row =>
                `${row.size} ${row.method}: cpu ${formatMs(row.cpuMs)} ms, gpu-wait ${formatMs(
                    row.gpuMs
                )} ms, rAF ${formatMs(row.frameMs)} ms, draws ${row.drawCalls}`
        )
        .join(" | ");

    return makeResult(
        "R6 rough CPU submit cost (200 casters x 20 pages)",
        pass,
        `${summary} | ${deltaRows.join(" | ")}${
            failures.length > 0 ? ` | failures: ${failures.join("; ")}` : ""
        }${newErrors.length > 0 ? ` | gpu errors: ${newErrors.join("; ")}` : ""}`
    );
}

/** R7: adapter/device limits and a real 16384x2048 depth pool. */
export async function runR7(env: ProbeEnv): Promise<ProbeResult> {
    const { renderer } = env;
    const device = getDevice(renderer);
    const adapter = await (navigator as any).gpu?.requestAdapter?.();
    const limits = {
        maxTextureDimension2D: device?.limits?.maxTextureDimension2D ?? -1,
        maxStorageBufferBindingSize: device?.limits?.maxStorageBufferBindingSize ?? -1,
        maxBufferSize: device?.limits?.maxBufferSize ?? -1,
        adapterMaxTextureDimension2D: adapter?.limits?.maxTextureDimension2D ?? -1
    };

    const details: string[] = [
        `device.maxTextureDimension2D=${limits.maxTextureDimension2D}`,
        `adapter.maxTextureDimension2D=${limits.adapterMaxTextureDimension2D}`,
        `maxStorageBufferBindingSize=${limits.maxStorageBufferBindingSize}`,
        `maxBufferSize=${limits.maxBufferSize}`
    ];

    let poolPass = false;
    let poolDetail = "";
    const errorMark = env.gpuErrors.length;
    try {
        const pool = createDepthPool(16384, 2048);
        const exporter = new DepthWindowExporter(pool.depth, WINDOW);
        const scene = new Scene();
        const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
        camera.updateMatrixWorld(true);
        addBox(scene, 0, 0, -5, 1.6, 0xffffff);
        clearPoolDepth(renderer, pool);
        renderRetained(renderer, pool, scene, camera);
        const pixels = await exporter.read(renderer, 8192 - 32, 1024 - 32);
        const depth = channelAt(pixels, WINDOW, 32, 32);
        poolPass = depth > 0;
        poolDetail = `16384x2048 pool centerDepth=${depth.toFixed(6)}`;
        exporter.dispose();
        renderer.setRenderTarget(null);
        disposeDepthPool(pool);
        await waitGpu(renderer);
    } catch (error) {
        poolDetail = `16384x2048 pool threw: ${String(error)}`;
    } finally {
        // Never leave the renderer bound to a pool that is about to be freed.
        renderer.setRenderTarget(null);
    }
    details.push(poolDetail);

    const newErrors = env.gpuErrors.slice(errorMark);
    const pass = poolPass && newErrors.length === 0;
    env.log(`R7 limits=${details.join(" ")}`);

    return makeResult(
        "R7 pool size limit",
        pass,
        `${details.join(" | ")}${
            newErrors.length > 0 ? ` | gpu errors: ${newErrors.join("; ")}` : ""
        }`
    );
}
