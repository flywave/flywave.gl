/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Shared harness for the VSM main-view depth pre-pass (T2a) tests.
 *
 * Creates a real WebGPU renderer with the engine's reversed depth convention inside
 * an async hook (never at module scope: a top-level throw kills the karma browser
 * session), collects `uncapturederror` events, and exports depth / colour textures
 * into float render targets so `readRenderTargetPixelsAsync` can read them without
 * partial-rectangle `copyTextureToBuffer` on a depth32float texture.
 *
 * Without a WebGPU adapter every suite skips cleanly, so the default
 * `--disable-gpu` karma launcher stays green.
 */

import { assert } from "chai";
import { Fn, ivec2, screenCoordinate, texture, vec4 } from "three/tsl";
import {
    type Material,
    type Mesh,
    type Renderer,
    type RenderPipeline,
    type Scene,
    type Texture,
    FloatType,
    NodeMaterial,
    PerspectiveCamera,
    QuadMesh,
    RenderTarget,
    RGBAFormat,
    WebGPURenderer
} from "three/webgpu";

/** Minimal structural WebGPU device view (the repo does not depend on @webgpu/types). */
export interface IVsmTestGpuQueue {
    onSubmittedWorkDone(): Promise<void>;
}

export interface IVsmTestGpuDevice extends EventTarget {
    readonly queue: IVsmTestGpuQueue;
}

export interface IVsmTestGpu {
    requestAdapter(): Promise<unknown | null>;
}

export class VsmTestGpuErrors {
    readonly errors: string[] = [];
    private readonly m_seen = new WeakSet<Event>();

    attach(device: IVsmTestGpuDevice): void {
        const record = (event: Event): void => {
            if (this.m_seen.has(event)) return;
            this.m_seen.add(event);
            const error = (event as unknown as { error?: { message?: string } }).error;
            this.errors.push(error?.message ?? "unknown GPU error");
        };

        device.addEventListener("uncapturederror", record);

        // three installs the device's `onuncapturederror` property handler during
        // WebGPUBackend init. Chrome's delivery through that property and through
        // EventTarget listeners is not uniform in headless mode, so capture both; the
        // WeakSet above de-duplicates when both fire for the same event.
        const withHandler = device as IVsmTestGpuDevice & {
            onuncapturederror?: ((event: Event) => void) | null;
        };
        const previous = withHandler.onuncapturederror;
        withHandler.onuncapturederror = (event: Event): void => {
            record(event);
            previous?.call(withHandler, event);
        };
    }

    clear(): void {
        this.errors.length = 0;
    }

    assertNone(label: string): void {
        assert.deepEqual(this.errors, [], `${label}: GPU validation errors`);
    }
}

export interface IVsmTestContext {
    renderer: WebGPURenderer;
    device: IVsmTestGpuDevice;
    errors: VsmTestGpuErrors;
    canvas: HTMLCanvasElement;
}

export async function createVsmDepthTestContext(
    width = 96,
    height = 96
): Promise<IVsmTestContext | null> {
    // karma-chai installs `chai.should()`, which adds a `should` getter to
    // Object.prototype. three's `getMaterialCacheKey` walks every prototype getter of
    // the material, reads that getter, gets a Chai Assertion proxy and then throws on
    // `.isTexture`. Remove it: these suites use the assert interface only.
    const objectPrototype = Object.prototype as { should?: unknown };
    if (Object.prototype.hasOwnProperty.call(Object.prototype, "should")) {
        delete objectPrototype.should;
    }

    const gpu = (navigator as unknown as { gpu?: IVsmTestGpu }).gpu;
    if (gpu === undefined) return null;

    let adapter: unknown | null = null;
    try {
        adapter = await gpu.requestAdapter();
    } catch {
        return null;
    }
    if (adapter === null) return null;

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    document.body.appendChild(canvas);

    const renderer = new WebGPURenderer({ canvas, reversedDepthBuffer: true });
    try {
        await renderer.init();
    } catch {
        renderer.dispose();
        canvas.remove();
        return null;
    }

    const device = (renderer.backend as unknown as { device?: IVsmTestGpuDevice }).device;
    if (device === undefined) {
        renderer.dispose();
        canvas.remove();
        return null;
    }

    const errors = new VsmTestGpuErrors();
    errors.attach(device);

    return { renderer, device, errors, canvas };
}

export function disposeVsmDepthTestContext(context: IVsmTestContext | null): void {
    if (context === null) return;
    context.renderer.dispose();
    context.canvas.remove();
}

/** Waits until all submitted GPU work (including readbacks) completed. */
export async function waitForGpu(device: IVsmTestGpuDevice): Promise<void> {
    await device.queue.onSubmittedWorkDone();
}

/**
 * Exports a texture (colour or depth) to a float RGBA target through a fragment
 * `textureLoad` and reads the full target back. `depth` is returned in channel R.
 */
export async function readTextureChannelR(
    renderer: Renderer,
    sourceTexture: Texture,
    width: number,
    height: number
): Promise<Float32Array> {
    const target = new RenderTarget(width, height, {
        type: FloatType,
        format: RGBAFormat,
        depthBuffer: false
    });
    const material = new NodeMaterial();
    material.fragmentNode = Fn(() => {
        const value = texture(sourceTexture).load(ivec2(screenCoordinate));
        return vec4(value.r, 0, 0, 1);
    })();
    const quad = new QuadMesh(material);

    const previousTarget = renderer.getRenderTarget();
    try {
        renderer.setRenderTarget(target);
        quad.render(renderer);
        renderer.setRenderTarget(previousTarget);
        const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height);
        return pixels as Float32Array;
    } finally {
        renderer.setRenderTarget(previousTarget);
        material.dispose();
        target.dispose();
    }
}

/** A camera/scene/pass/pipeline trio standing in for the VRM frame flow. */
export interface IVsmTestFrameHost {
    scene: Scene;
    camera: PerspectiveCamera;
    pipeline: RenderPipeline;
    passNode: {
        readonly options?: { readonly samples?: number };
        readonly renderTarget: { readonly samples: number };
        getResolutionScale(): number;
        getTextureNode(name: string): { value: Texture | null };
        setResolutionScale(scale: number): unknown;
    };
}

export function createPerspectiveCamera(): PerspectiveCamera {
    const camera = new PerspectiveCamera(55, 1, 0.1, 200);
    camera.position.set(0, 0, 8);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    return camera;
}

/** Assigns a material to a mesh and returns the mesh (convenience for scene setup). */
export function applyMaterial(mesh: Mesh, material: Material): Mesh {
    mesh.material = material;
    return mesh;
}
