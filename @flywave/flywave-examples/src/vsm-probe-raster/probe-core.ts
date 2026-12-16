/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Shared plumbing for the VSM raster probe page (second feasibility round).
 *
 * Everything here is deliberately minimal: one WebGPURenderer with
 * `reversedDepthBuffer: true`, depth-only pool render targets, a 64x64
 * "depth export" pass that turns `depth32float` into a readback-able
 * RGBA32Float image, and CPU-side timing helpers.
 */

import {
    BoxGeometry,
    BufferGeometry,
    DepthTexture,
    DoubleSide,
    Float32BufferAttribute,
    FloatType,
    Mesh,
    MeshBasicNodeMaterial,
    NearestFilter,
    NoColorSpace,
    NodeMaterial,
    OrthographicCamera,
    RGBAFormat,
    RenderTarget,
    Scene,
    Sphere,
    UnsignedByteType,
    Vector3,
    WebGPURenderer,
    type Node
} from "three/webgpu";
import {
    cameraProjectionMatrixInverse,
    cameraWorldMatrix,
    ivec2,
    int,
    positionGeometry,
    screenCoordinate,
    textureLoad,
    uniform,
    vec4
} from "three/tsl";

/** One row of the fact table. */
export interface ProbeResult {
    name: string;
    pass: boolean;
    detail: string;
}

/** Everything a probe needs from the page. */
export interface ProbeEnv {
    renderer: WebGPURenderer;
    canvas: HTMLCanvasElement;
    gpuErrors: string[];
    log: (line: string) => void;
}

/** Depth pool: one colour attachment (for preview) plus a float depth texture. */
export interface DepthPool {
    rt: RenderTarget;
    depth: DepthTexture;
    width: number;
    height: number;
}

/**
 * Creates the probe renderer. `reversedDepthBuffer: true` is the setting under
 * test: the driver maps `LessEqualDepth` to WGSL `greater-equal`, and the clear
 * depth becomes `1 - clearDepth` (= 0).
 */
export async function createProbeRenderer(
    canvas: HTMLCanvasElement,
    width: number,
    height: number
): Promise<WebGPURenderer> {
    // Chrome's default device limit for maxTextureDimension2D is 8192 even when
    // the adapter reports 16384. A 16384-wide VSM pool therefore requires an
    // explicit `requiredLimits` request at device creation.
    const adapter = await (navigator as any).gpu?.requestAdapter?.();
    const requiredLimits: Record<string, number> = {};
    if ((adapter?.limits?.maxTextureDimension2D ?? 0) >= 16384) {
        requiredLimits.maxTextureDimension2D = 16384;
    }
    const renderer = new WebGPURenderer({
        canvas,
        antialias: false,
        reversedDepthBuffer: true,
        powerPreference: "high-performance",
        requiredLimits
    });
    renderer.setPixelRatio(1);
    renderer.setSize(width, height, false);
    await renderer.init();
    renderer.autoClear = false;
    renderer.autoClearColor = false;
    renderer.autoClearDepth = false;
    renderer.autoClearStencil = false;
    return renderer;
}

/** Collects WebGPU validation / device-loss errors for the current probe run. */
export function installGpuErrorSink(renderer: WebGPURenderer, sink: string[]): void {
    const device = getDevice(renderer);
    if (!device) {
        sink.push("no GPUDevice available on renderer.backend");
        return;
    }
    device.addEventListener("uncapturederror", (event: any) => {
        sink.push(`uncaptured: ${String(event.error?.message ?? event.error)}`);
    });
    device.lost.then((info: any) => {
        sink.push(`device lost: ${info.reason} ${info.message}`);
    });
}

/** `renderer.backend` is public but `device` is not part of the TS surface. */
export function getDevice(renderer: WebGPURenderer): any {
    const backend = renderer.backend as any;
    return backend?.device ?? null;
}

/** Creates the depth pool. With a reversed depth renderer three forces Depth32Float. */
export function createDepthPool(width: number, height: number): DepthPool {
    const depth = new DepthTexture(width, height, FloatType);
    depth.name = `vsm-pool-depth-${width}x${height}`;
    const rt = new RenderTarget(width, height, {
        depthBuffer: true,
        stencilBuffer: false,
        depthTexture: depth,
        format: RGBAFormat,
        type: UnsignedByteType,
        colorSpace: NoColorSpace,
        minFilter: NearestFilter,
        magFilter: NearestFilter,
        generateMipmaps: false,
        samples: 0
    });
    rt.texture.name = `vsm-pool-color-${width}x${height}`;
    return { rt, depth, width, height };
}

/** Disposes both attachments of a pool. */
export function disposeDepthPool(pool: DepthPool): void {
    pool.rt.dispose();
    pool.depth.dispose();
}

/**
 * Clears the pool depth to `getClearDepth()` (0 under reversed depth) without
 * touching colour. Also marks the attachment as initialised so the renderer
 * does not insert its one-shot implicit clear.
 */
export function clearPoolDepth(renderer: WebGPURenderer, pool: DepthPool): void {
    const previous = renderer.getRenderTarget();
    renderer.setRenderTarget(pool.rt);
    renderer.clear(false, true, false);
    if (previous !== pool.rt) {
        renderer.setRenderTarget(previous);
    }
}

/**
 * Draws without clearing anything: depth accumulated in previous render calls
 * is loaded (`loadOp: load`) and the hardware `greater-equal` test keeps the
 * larger (nearer under reversed-Z) value.
 */
export function renderRetained(
    renderer: WebGPURenderer,
    pool: DepthPool,
    scene: Scene,
    camera: OrthographicCamera
): void {
    renderer.setRenderTarget(pool.rt);
    renderer.render(scene, camera);
}

/** A fullscreen triangle that writes its own depth and/or a colour node. */
export interface FullscreenPass {
    scene: Scene;
    camera: OrthographicCamera;
    mesh: Mesh;
    material: NodeMaterial;
}

/**
 * Builds a clip-space fullscreen triangle. Vertex positions are unprojected
 * from NDC z = 0.5 (the value UE's `EmitCubemapShadowVS` uses) so that the
 * triangle is never clipped by the reversed depth range; the real depth comes
 * from `material.depthNode` in the fragment stage.
 */
export function createFullscreenPass(
    createColorNode: () => any,
    options: {
        depthNode?: () => any;
        colorWrite?: boolean;
        depthTest?: boolean;
        depthWrite?: boolean;
    } = {}
): FullscreenPass {
    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 1000);
    camera.updateMatrixWorld(true);

    const geometry = new BufferGeometry();
    geometry.setAttribute(
        "position",
        new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3)
    );
    geometry.boundingSphere = new Sphere(new Vector3(0.5, 0.5, 0), 4);

    const material = new NodeMaterial();
    material.side = DoubleSide;
    material.depthTest = options.depthTest !== false;
    material.depthWrite = options.depthWrite !== false;
    material.colorWrite = options.colorWrite !== false;

    const unprojected = cameraProjectionMatrixInverse.mul(
        vec4(positionGeometry.xy, 0.5, 1.0)
    );
    material.positionNode = cameraWorldMatrix.mul(
        vec4(unprojected.xyz.div(unprojected.w), 1.0)
    ).xyz;
    material.colorNode = createColorNode();
    if (options.depthNode) {
        material.depthNode = options.depthNode();
    }

    const mesh = new Mesh(geometry, material);
    mesh.frustumCulled = false;
    const scene = new Scene();
    scene.add(mesh);
    return { scene, camera, mesh, material };
}

/**
 * Reads a window of a depth texture through a fullscreen pass into an
 * RGBA32Float render target, then maps it back with `readRenderTargetPixelsAsync`.
 * (`copyTextureToBuffer` on `depth32float` is probed separately in R1.)
 */
export class DepthWindowExporter {
    readonly rt: RenderTarget;
    private readonly pass: FullscreenPass;
    private readonly originX = uniform(0, "int");
    private readonly originY = uniform(0, "int");

    constructor(depthTexture: DepthTexture, size: number) {
        this.rt = new RenderTarget(size, size, {
            depthBuffer: false,
            stencilBuffer: false,
            format: RGBAFormat,
            type: FloatType,
            colorSpace: NoColorSpace,
            minFilter: NearestFilter,
            magFilter: NearestFilter,
            generateMipmaps: false,
            samples: 0
        });
        this.pass = createFullscreenPass(
            () => {
                const x = int(screenCoordinate.x).add(this.originX);
                const y = int(screenCoordinate.y).add(this.originY);
                // Depth textures are declared as texture_depth_2d and textureLoad
                // returns f32; the TS texture node type still says vec4.
                const depth: any = textureLoad(depthTexture, ivec2(x, y));
                return vec4(depth, depth, depth, 1.0);
            },
            { depthTest: false, depthWrite: false }
        );
    }

    /** Reads a `size x size` window whose top-left texel is `(x, y)` in the depth texture. */
    async read(renderer: WebGPURenderer, x: number, y: number): Promise<Float32Array> {
        this.originX.value = x;
        this.originY.value = y;
        const previous = renderer.getRenderTarget();
        renderer.setRenderTarget(this.rt);
        renderer.render(this.pass.scene, this.pass.camera);
        renderer.setRenderTarget(previous);
        const pixels = await renderer.readRenderTargetPixelsAsync(
            this.rt,
            0,
            0,
            this.rt.width,
            this.rt.height
        );
        return pixels as Float32Array;
    }

    dispose(): void {
        this.rt.dispose();
    }
}

/** Returns the red channel of an RGBA readback at `(x, y)`. */
export function channelAt(
    pixels: Float32Array,
    size: number,
    x: number,
    y: number,
    channel = 0
): number {
    return pixels[(y * size + x) * 4 + channel];
}

/** Creates a box mesh and adds it to a scene. */
export function addBox(
    scene: Scene,
    x: number,
    y: number,
    z: number,
    size: number,
    color: number
): Mesh {
    const material = new MeshBasicNodeMaterial();
    material.color.set(color);
    const box = new Mesh(new BoxGeometry(size, size, size), material);
    box.position.set(x, y, z);
    box.frustumCulled = false;
    scene.add(box);
    return box;
}

/** Waits until all submissions are done on the GPU (rough GPU-side wall clock). */
export async function waitGpu(renderer: WebGPURenderer): Promise<void> {
    const device = getDevice(renderer);
    if (device?.queue?.onSubmittedWorkDone) {
        await device.queue.onSubmittedWorkDone();
    }
}

export interface SubmitTiming {
    /** `performance.now` around the JS submit section (all render calls). */
    cpuMs: number;
    /** Time spent waiting for the GPU to drain after submitting. */
    gpuMs: number;
}

/** Times one submit section plus a full queue drain. */
export async function timeSubmit(
    renderer: WebGPURenderer,
    submit: () => void
): Promise<SubmitTiming> {
    const start = performance.now();
    submit();
    const submitted = performance.now();
    await waitGpu(renderer);
    const drained = performance.now();
    return { cpuMs: submitted - start, gpuMs: drained - submitted };
}

/** Awaits one animation frame and returns its timestamp. */
function nextFrame(): Promise<number> {
    return new Promise(resolve => requestAnimationFrame(resolve));
}

/**
 * Repeats `submit` once per animation frame and returns frame intervals (ms).
 * Headless Chrome must be kept active, otherwise rAF stalls and the numbers are
 * meaningless (see the probe notes).
 */
export async function measureFrameIntervals(
    renderer: WebGPURenderer,
    submit: () => void,
    frames: number
): Promise<number[]> {
    const stamps: number[] = [];
    for (let i = 0; i < frames; i++) {
        const stamp = await nextFrame();
        stamps.push(stamp);
        submit();
    }
    await waitGpu(renderer);
    const intervals: number[] = [];
    for (let i = 1; i < stamps.length; i++) {
        intervals.push(stamps[i] - stamps[i - 1]);
    }
    return intervals;
}

/** Median of a numeric sample (ignores empty input). */
export function median(values: number[]): number {
    if (values.length === 0) {
        return Number.NaN;
    }
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

export function formatMs(value: number): string {
    return Number.isFinite(value) ? value.toFixed(2) : "n/a";
}

/** 0.5 / 0.99 as float32 bit patterns (for the compute depth buffer). */
export function floatBits(value: number): number {
    const buffer = new Float32Array([value]);
    return new Uint32Array(buffer.buffer)[0];
}
