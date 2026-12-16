/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Renderer context shared by the T2b-2 suites: the T2a renderer setup (reversed depth, 96x96)
 * plus the adapter's compute limits (the VSM prefix-sum kernels use 1024-thread groups).
 */

import { WebGPURenderer } from "three/webgpu";

import { type IVsmTestGpuDevice, VsmTestGpuErrors } from "./VsmDepthPrepassTestUtils";

export interface IVsmViewTestContext {
    renderer: WebGPURenderer;
    device: IVsmTestGpuDevice;
    errors: VsmTestGpuErrors;
    canvas: HTMLCanvasElement;
}

interface IAdapterLimits {
    limits?: Record<string, number>;
}

export async function createVsmViewTestContext(
    width: number,
    height: number
): Promise<IVsmViewTestContext | null> {
    const objectPrototype = Object.prototype as { should?: unknown };
    if (Object.prototype.hasOwnProperty.call(Object.prototype, "should")) {
        delete objectPrototype.should;
    }
    const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<unknown | null> } })
        .gpu;
    if (gpu === undefined) return null;
    let adapter: IAdapterLimits | null = null;
    try {
        adapter = (await gpu.requestAdapter()) as IAdapterLimits | null;
    } catch {
        return null;
    }
    if (adapter === null) return null;
    const limits = adapter.limits ?? {};
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    document.body.appendChild(canvas);
    const renderer = new WebGPURenderer({
        canvas,
        reversedDepthBuffer: true,
        requiredLimits: {
            maxComputeInvocationsPerWorkgroup: limits.maxComputeInvocationsPerWorkgroup ?? 256,
            maxComputeWorkgroupSizeX: limits.maxComputeWorkgroupSizeX ?? 256
        }
    });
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
    const deviceLimits = (device as unknown as { limits: Record<string, number> }).limits;
    // eslint-disable-next-line no-console
    console.log(
        `VSM context limits: invocations=${deviceLimits.maxComputeInvocationsPerWorkgroup} ` +
            `sizeX=${deviceLimits.maxComputeWorkgroupSizeX} ` +
            `storage=${deviceLimits.maxStorageBuffersPerShaderStage}`
    );
    return { renderer, device, errors, canvas };
}

export function disposeVsmViewTestContext(context: IVsmViewTestContext | null): void {
    if (context === null) return;
    context.renderer.dispose();
    context.canvas.remove();
}
