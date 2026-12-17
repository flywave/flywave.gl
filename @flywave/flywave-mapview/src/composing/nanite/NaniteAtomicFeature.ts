/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Enables the WebGPU `atomic-vec2u-min-max` feature (64-bit atomic min/max on
 * `atomic<vec2u>`, W3C spec GPUFeatureName) for the nanite visibility buffer.
 *
 * Why: the visibility buffer needs (depth, payload) nearest-wins per pixel. The
 * two-buffer two-pass fallback (depth atomicMax pass → payload confirm pass)
 * re-traverses every triangle; a packed `vec2u(payload, depthBits)` single
 * `atomicMax` fuses the two passes and roughly halves raster GPU time.
 *
 * three r187 requests every feature in its own `GPUFeatureName` enum, which
 * predates this feature — so the adapter is wrapped once before the renderer
 * initializes: `requestDevice` merges the feature into `requiredFeatures` when
 * the adapter supports it, everything else passes through untouched.
 */

/** W3C WebGPU GPUFeatureName（three r187 的枚举早于该特性，需自行拼装） */
export const ATOMIC_VEC2U_FEATURE = "atomic-vec2u-min-max";

type AdapterSurface = {
    features: Set<string>;
    requestDevice: (descriptor?: {
        requiredFeatures?: string[];
        requiredLimits?: Record<string, number>;
    }) => Promise<unknown>;
};

type GpuSurface = {
    requestAdapter?: (options?: unknown) => Promise<AdapterSurface | null>;
};

let installed = false;

/**
 * 包装 `navigator.gpu.requestAdapter`（幂等）：返回的 adapter 在
 * `requestDevice` 时把 `atomic-vec2u-min-max` 并入 requiredFeatures（仅当
 * adapter 支持）。必须在任何 WebGPURenderer 初始化之前安装。
 */
export function installAtomicVec2UAdapterProxy(): void {
    if (installed || typeof navigator === "undefined") {
        return;
    }
    const gpu = (navigator as unknown as { gpu?: GpuSurface }).gpu;
    if (!gpu || typeof gpu.requestAdapter !== "function") {
        return;
    }
    const originalRequestAdapter = gpu.requestAdapter.bind(gpu);
    gpu.requestAdapter = async (options?: unknown) => {
        const adapter = await originalRequestAdapter(options);
        if (!adapter || !adapter.features.has(ATOMIC_VEC2U_FEATURE)) {
            return adapter;
        }
        // 仅当 adapter 支持该特性时包一层：requestDevice 并入 requiredFeatures
        return new Proxy(adapter, {
            get(target, key) {
                if (key === "requestDevice") {
                    return async (descriptor?: {
                        requiredFeatures?: string[];
                        requiredLimits?: Record<string, number>;
                    }) => {
                        const merged = {
                            ...(descriptor ?? {}),
                            requiredFeatures: [
                                ...new Set([
                                    ...(descriptor?.requiredFeatures ?? []),
                                    ATOMIC_VEC2U_FEATURE
                                ])
                            ]
                        };
                        return target.requestDevice(merged);
                    };
                }
                return Reflect.get(target, key, target);
            }
        });
    };
    installed = true;
}

/** 设备是否已启用该特性（three backend.device 上的 features 集合）。 */
export function deviceSupportsAtomicVec2U(renderer: unknown): boolean {
    const device = (
        renderer as {
            backend?: { device?: { features?: Set<string> } };
        }
    ).backend?.device;
    return device?.features?.has(ATOMIC_VEC2U_FEATURE) === true;
}
