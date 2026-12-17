/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Rasters-side probes (R1-R4) for the VSM pool: reversed-depth attachment
 * semantics, per-render-call viewport/scissor, per-object viewport/scissor in a
 * single pass, and ArrayCamera multi-viewport draws.
 *
 * All depth reads go through `DepthWindowExporter` (fragment `textureLoad` of
 * the `depth32float` attachment into an RGBA32Float target).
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
    renderRetained,
    type ProbeEnv,
    type ProbeResult
} from "./probe-core";

const PAGE = 128;
const PAGE_ROW_Y = 0;
const ARRAY_ROW_Y = 256;
const WINDOW = 64;

/** Camera used by every page: orthographic, looking down -Z from the origin. */
function createPageCamera(): OrthographicCamera {
    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
    camera.updateMatrixWorld(true);
    return camera;
}

function makeResult(name: string, pass: boolean, detail: string): ProbeResult {
    return { name, pass, detail };
}

/** R1: custom depth attachment, reversed-Z, `greater` keeps the nearer box. */
export async function runR1(env: ProbeEnv): Promise<ProbeResult> {
    const { renderer } = env;
    const pool = createDepthPool(4096, 2048);
    const exporter = new DepthWindowExporter(pool.depth, WINDOW);
    const scene = new Scene();
    const camera = createPageCamera();
    const nearBox = addBox(scene, 0, 0, -5, 0.2, 0xff4040);
    const farBox = addBox(scene, 0, 0, -8, 1.6, 0x4040ff);
    const cx = pool.width / 2;
    const cy = pool.height / 2;

    const readCenter = async (): Promise<number> => {
        const pixels = await exporter.read(renderer, cx - WINDOW / 2, cy - WINDOW / 2);
        return channelAt(pixels, WINDOW, WINDOW / 2, WINDOW / 2);
    };
    // 302 px right of the centre: outside the small near box (half width 205 px),
    // still inside the wide far box (half width 1638 px).
    const readFarOnly = async (): Promise<number> => {
        const pixels = await exporter.read(renderer, cx + 302 - 2, cy - 2);
        return channelAt(pixels, WINDOW, 2, 2);
    };
    // Far outside both boxes -> must stay at the clear value 0.
    const readEmpty = async (): Promise<number> => {
        const pixels = await exporter.read(renderer, 100, 100);
        return channelAt(pixels, WINDOW, 2, 2);
    };

    const draw = (): void => {
        renderRetained(renderer, pool, scene, camera);
    };

    // (a) near box alone
    clearPoolDepth(renderer, pool);
    nearBox.visible = true;
    farBox.visible = false;
    draw();
    const nearAlone = await readCenter();

    // (b) far box alone
    clearPoolDepth(renderer, pool);
    nearBox.visible = false;
    farBox.visible = true;
    draw();
    const farAlone = await readCenter();
    const farOnly = await readFarOnly();

    // (c) far first, then near, depth kept across two render calls
    clearPoolDepth(renderer, pool);
    draw();
    nearBox.visible = true;
    farBox.visible = false;
    draw();
    const farThenNear = await readCenter();

    // (d) near first, then far: the far box must NOT overwrite the near depth
    clearPoolDepth(renderer, pool);
    nearBox.visible = true;
    farBox.visible = false;
    draw();
    nearBox.visible = false;
    farBox.visible = true;
    draw();
    const nearThenFar = await readCenter();
    const nearThenFarSide = await readFarOnly();
    const empty = await readEmpty();

    // Direct copyTextureToBuffer of depth32float.
    // WebGPU rejects partial copies of depth/stencil textures: the copy must
    // cover the entire subresource. Record that error, then do a full copy.
    let directCopyText = "not attempted";
    let fullCopyText = "not attempted";
    let fullCopyCenter = Number.NaN;
    const device = (renderer.backend as any)?.device;
    try {
        device?.pushErrorScope("validation");
        const partial = (await (renderer.backend as any).copyTextureToBuffer(
            pool.depth,
            cx,
            cy,
            4,
            4
        )) as Float32Array;
        const partialNonZero = Array.from(partial).filter(value => value !== 0).length;
        const scopeError = await device?.popErrorScope();
        directCopyText = scopeError
            ? `partial 4x4 rejected: ${scopeError.message.split("\n")[0].slice(0, 160)}`
            : `partial 4x4 accepted: first=${partial[0]} nonZero=${partialNonZero}/${partial.length}`;
    } catch (error) {
        directCopyText = `partial 4x4 threw: ${String(error)}`;
    }
    try {
        const full = (await (renderer.backend as any).copyTextureToBuffer(
            pool.depth,
            0,
            0,
            pool.width,
            pool.height
        )) as Float32Array;
        let nonZero = 0;
        for (let i = 0; i < full.length; i++) {
            if (full[i] !== 0) {
                nonZero++;
            }
        }
        const center = full[cy * pool.width + cx];
        fullCopyCenter = center;
        fullCopyText = `full ${pool.width}x${pool.height}: center=${center} nonZero=${nonZero}/${full.length}`;
    } catch (error) {
        fullCopyText = `full copy threw: ${String(error)}`;
    }

    const depthData: any = (renderer.backend as any)?.get?.(pool.depth);
    const depthFormat = depthData?.textureDescriptorGPU?.format ?? depthData?.format ?? "n/a";
    const equal = (a: number, b: number): boolean => Math.abs(a - b) < 1e-7;
    const pass =
        nearAlone > 0 &&
        farAlone > 0 &&
        nearAlone > farAlone &&
        equal(farOnly, farAlone) &&
        equal(farThenNear, nearAlone) &&
        equal(nearThenFar, nearAlone) &&
        equal(nearThenFarSide, farAlone) &&
        equal(fullCopyCenter, nearAlone) &&
        empty === 0;

    env.log(`R1 near=${nearAlone.toFixed(6)} far=${farAlone.toFixed(6)}`);
    exporter.dispose();
    renderer.setRenderTarget(null);
    disposeDepthPool(pool);

    return makeResult(
        "R1 depth attachment + reversed greater",
        pass,
        `near=${nearAlone.toFixed(6)} far=${farAlone.toFixed(
            6
        )} farFirst+thenNear=${farThenNear.toFixed(6)} nearFirst+thenFar=${nearThenFar.toFixed(
            6
        )} farOnly=${farOnly.toFixed(
            6
        )} empty=${empty} | clearDepth=${renderer.getClearDepth()} depthFormat=${depthFormat} depthType=${
            pool.depth.type
        } | copyTextureToBuffer: ${directCopyText} | ${fullCopyText}`
    );
}

/** Draws page `index` with no clear, after setting RT viewport and scissor. */
function drawPage(
    renderer: WebGPURenderer,
    pool: ReturnType<typeof createDepthPool>,
    scene: Scene,
    camera: OrthographicCamera,
    index: number
): void {
    const x = index * PAGE;
    const y = PAGE_ROW_Y;
    pool.rt.viewport.set(x, y, PAGE, PAGE);
    pool.rt.scissor.set(x, y, PAGE, PAGE);
    pool.rt.scissorTest = true;
    renderRetained(renderer, pool, scene, camera);
}

/** Reads the centre and the top-left corner of a page. */
async function readPage(
    exporter: DepthWindowExporter,
    renderer: WebGPURenderer,
    pageX: number,
    pageY: number
): Promise<{ center: number; corner: number }> {
    const centerWindow = await exporter.read(
        renderer,
        pageX + PAGE / 2 - WINDOW / 2,
        pageY + PAGE / 2 - WINDOW / 2
    );
    const cornerWindow = await exporter.read(renderer, pageX + 2, pageY + 2);
    return {
        center: channelAt(centerWindow, WINDOW, WINDOW / 2, WINDOW / 2),
        corner: channelAt(cornerWindow, WINDOW, 2, 2)
    };
}

/** R2: K render calls, RT viewport/scissor per page, depth kept across calls. */
export async function runR2(env: ProbeEnv): Promise<ProbeResult> {
    const { renderer } = env;
    const pool = createDepthPool(4096, 2048);
    const exporter = new DepthWindowExporter(pool.depth, WINDOW);
    const scene = new Scene();
    const camera = createPageCamera();
    const boxes: Mesh[] = [];
    for (let i = 0; i < 4; i++) {
        boxes.push(addBox(scene, 0, 0, -5 - i, 1.2, 0xffffff));
    }

    clearPoolDepth(renderer, pool);
    const depths: number[] = [];
    const corners: number[] = [];
    for (let i = 0; i < 4; i++) {
        boxes.forEach((box, index) => (box.visible = index === i));
        drawPage(renderer, pool, scene, camera, i);
        const sample = await readPage(exporter, renderer, i * PAGE, PAGE_ROW_Y);
        depths.push(sample.center);
        corners.push(sample.corner);
    }

    // Cross-call `greater`: re-draw page 0 with the far box; page 0 keeps its
    // near depth and the other pages are untouched.
    boxes.forEach((box, index) => (box.visible = index === 3));
    drawPage(renderer, pool, scene, camera, 0);
    const page0AfterFar = await readPage(exporter, renderer, 0, PAGE_ROW_Y);
    const page1AfterFar = await readPage(exporter, renderer, PAGE, PAGE_ROW_Y);

    const strictlyDescending =
        depths[0] > depths[1] && depths[1] > depths[2] && depths[2] > depths[3];
    const pass =
        strictlyDescending &&
        depths.every(value => value > 0) &&
        corners.every(value => value === 0) &&
        Math.abs(page0AfterFar.center - depths[0]) < 1e-7 &&
        page0AfterFar.corner === 0 &&
        Math.abs(page1AfterFar.center - depths[1]) < 1e-7 &&
        page1AfterFar.corner === 0;

    env.log(`R2 pages=${depths.map(value => value.toFixed(4)).join(",")}`);
    exporter.dispose();
    renderer.setRenderTarget(null);
    disposeDepthPool(pool);

    return makeResult(
        "R2 multi render + RT viewport/scissor",
        pass,
        `centers=[${depths.map(value => value.toFixed(6)).join(", ")}] corners=[${corners.join(
            ", "
        )}] page0AfterFar=${page0AfterFar.center.toFixed(
            6
        )} page1AfterFar=${page1AfterFar.center.toFixed(6)}`
    );
}

/**
 * R3: one render pass, per-object viewport/scissor via
 * `setRenderObjectFunction` and `backend.updateViewport/updateScissor`.
 */
export async function runR3(env: ProbeEnv): Promise<ProbeResult> {
    const { renderer } = env;
    const pool = createDepthPool(4096, 2048);
    const exporter = new DepthWindowExporter(pool.depth, WINDOW);
    const scene = new Scene();
    const camera = createPageCamera();
    const boxes: Mesh[] = [];
    for (let i = 0; i < 4; i++) {
        const box = addBox(scene, 0, 0, -5 - i, 1.2, 0xffffff);
        box.userData.page = i;
        boxes.push(box);
    }

    const backend = renderer.backend as any;
    let viewportUpdates = 0;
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
        const page = object.userData.page as number;
        const context = (renderer as any)._currentRenderContext;
        const x = page * PAGE;
        context.viewportValue.set(x, PAGE_ROW_Y, PAGE, PAGE);
        context.viewportValue.minDepth = 0;
        context.viewportValue.maxDepth = 1;
        context.scissorValue.set(x, PAGE_ROW_Y, PAGE, PAGE);
        backend.updateViewport(context);
        backend.updateScissor(context);
        viewportUpdates++;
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
    };

    clearPoolDepth(renderer, pool);
    pool.rt.viewport.set(0, PAGE_ROW_Y, PAGE, PAGE);
    pool.rt.scissor.set(0, PAGE_ROW_Y, PAGE, PAGE);
    pool.rt.scissorTest = true;

    renderer.setRenderObjectFunction(drawObject);
    try {
        renderer.setRenderTarget(pool.rt);
        renderer.render(scene, camera);
    } finally {
        renderer.setRenderObjectFunction(null);
    }

    const depths: number[] = [];
    const corners: number[] = [];
    for (let i = 0; i < 4; i++) {
        const sample = await readPage(exporter, renderer, i * PAGE, PAGE_ROW_Y);
        depths.push(sample.center);
        corners.push(sample.corner);
    }

    // State restoration: a plain render must be back on the default path.
    const restoredFunction = renderer.getRenderObjectFunction() === null;
    const restored = { depth: 0, passes: viewportUpdates };
    const scratch = createDepthPool(512, 512);
    clearPoolDepth(renderer, scratch);
    scene.children.forEach(child => (child.visible = true));
    renderer.setRenderTarget(scratch.rt);
    renderer.render(scene, camera);
    const scratchExporter = new DepthWindowExporter(scratch.depth, WINDOW);
    const scratchPixels = await scratchExporter.read(renderer, 256 - 32, 256 - 32);
    restored.depth = channelAt(scratchPixels, WINDOW, 32, 32);
    scratchExporter.dispose();
    renderer.setRenderTarget(null);
    disposeDepthPool(scratch);

    const strictlyDescending =
        depths[0] > depths[1] && depths[1] > depths[2] && depths[2] > depths[3];
    const pass =
        strictlyDescending &&
        depths.every(value => value > 0) &&
        corners.every(value => value === 0) &&
        viewportUpdates === 4 &&
        restoredFunction &&
        restored.depth > 0;

    env.log(`R3 pages=${depths.map(value => value.toFixed(4)).join(",")}`);
    exporter.dispose();
    renderer.setRenderTarget(null);
    disposeDepthPool(pool);

    return makeResult(
        "R3 single pass per-object viewport/scissor",
        pass,
        `centers=[${depths.map(value => value.toFixed(6)).join(", ")}] corners=[${corners.join(
            ", "
        )}] viewportUpdates=${viewportUpdates} renderObjectFunctionRestored=${restoredFunction} scratchCenter=${restored.depth.toFixed(
            6
        )}`
    );
}

/** R4: ArrayCamera, one draw per sub-camera with its own viewport and matrices. */
export async function runR4(env: ProbeEnv): Promise<ProbeResult> {
    const { renderer } = env;
    const pool = createDepthPool(4096, 2048);
    const exporter = new DepthWindowExporter(pool.depth, WINDOW);
    const scene = new Scene();
    const subCameras: OrthographicCamera[] = [];
    for (let i = 0; i < 4; i++) {
        const sub = createPageCamera();
        sub.position.set(i * 4, 0, 0);
        sub.viewport = new Vector4(i * PAGE, ARRAY_ROW_Y, PAGE, PAGE);
        sub.updateMatrixWorld(true);
        subCameras.push(sub);
        addBox(scene, i * 4, 0, -5 - i * 0.5, 1.2, 0xffffff);
    }
    const arrayCamera = new ArrayCamera(subCameras as any);
    arrayCamera.position.set(0, 0, 0);
    arrayCamera.updateMatrixWorld(true);
    arrayCamera.updateProjectionMatrix();

    clearPoolDepth(renderer, pool);
    renderer.info.reset();
    renderer.setRenderTarget(pool.rt);
    renderer.render(scene, arrayCamera);
    const drawCalls = renderer.info.render.drawCalls;

    const depths: number[] = [];
    const corners: number[] = [];
    for (let i = 0; i < 4; i++) {
        const sample = await readPage(exporter, renderer, i * PAGE, ARRAY_ROW_Y);
        depths.push(sample.center);
        corners.push(sample.corner);
    }

    const strictlyDescending =
        depths[0] > depths[1] && depths[1] > depths[2] && depths[2] > depths[3];
    const pass =
        strictlyDescending &&
        depths.every(value => value > 0) &&
        corners.every(value => value === 0) &&
        drawCalls === 16;

    env.log(`R4 pages=${depths.map(value => value.toFixed(4)).join(",")} calls=${drawCalls}`);
    exporter.dispose();
    renderer.setRenderTarget(null);
    disposeDepthPool(pool);

    return makeResult(
        "R4 ArrayCamera multi viewport",
        pass,
        `centers=[${depths.map(value => value.toFixed(6)).join(", ")}] corners=[${corners.join(
            ", "
        )}] drawCalls=${drawCalls} (expected 4 objects x 4 sub cameras)`
    );
}
