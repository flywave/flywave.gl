/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck — TSL-typed node graph (same convention as ViewRenderManager)

/**
 * Runtime capability probe for the Nanite renderer.
 *
 * The rasterizer chooses its visibility-buffer write path from these flags:
 * - `vec2u64`: 64-bit min/max atomics through the `atomic-vec2u-min-max`
 *   WebGPU feature (WGSL extension `atomic_vec2u_min_max`). Shipped in
 *   Chrome 155 (stable 2026-10) / Edge 157 (2026-11). three r187 does not
 *   know the feature (its GPUFeatureName table has no entry), so the device
 *   must be created with the feature requested explicitly by the host
 *   (`requiredNaniteFeatures`).
 * - `native64`: future WGSL 64-bit integer atomics (`atomic<u64>`); probed
 *   by name so switching is a one-line change when the spec lands.
 * - `fallback32`: two-pass 32-bit path (UE `NaniteWritePixel.ush`
 *   `DEPTH_ONLY` branch): pass 1 atomicMax depth, pass 2 replays triangles
 *   and writes the payload where the depth matches.
 *
 * The visibility-buffer layout is 8 bytes/pixel in every mode, so switching
 * the write implementation does not change the buffer or the resolve.
 */

import type { WebGPURenderer } from "three/webgpu";

export type VisibilityWriteMode = "vec2u64" | "native64" | "fallback32";

export interface NaniteCapabilities {
    /** Compute passes available (WebGPU backend). */
    compute: boolean;
    /** 32-bit storage-buffer atomics (`atomicMax` etc.). */
    storageBufferAtomics: boolean;
    /** 兼容别名：visibilityWrite !== "fallback32"。 */
    atomic64MinMax: boolean;
    /** 可见性缓冲写入路径（见模块注释）。 */
    visibilityWrite: VisibilityWriteMode;
    /** 设备实际暴露的 64 位原子 feature 名（空数组 = 无）。 */
    atomicFeatures: string[];
}

/**
 * 64 位原子相关的 GPU feature 名。GPU feature 用连字符（Chrome 状态页：
 * atomic-vec2u-min-max），WGSL `enable` 用下划线；两个都探测。
 * native64 为未来 WGSL 原生 64 位原子预留的候选名，spec 落地后按实际名修正。
 */
const VEC2U_ATOMIC_FEATURES = ["atomic-vec2u-min-max", "atomic_vec2u_min_max"];
const NATIVE64_ATOMIC_FEATURES = ["atomic64", "shader-atomic-int64", "shader-int64-atomics"];

interface DeviceAccessor {
    backend?: { device?: GPUDevice };
}

/** 探测设备已启用的 feature；three r187 不会请求扩展 feature，需宿主建设备时请求。 */
function atomicFeaturesOf(device: GPUDevice): { vec2u: string[]; native64: string[] } {
    const vec2u: string[] = [];
    const native64: string[] = [];
    for (const name of VEC2U_ATOMIC_FEATURES) {
        if (device.features.has(name as GPUFeatureName)) vec2u.push(name);
    }
    for (const name of NATIVE64_ATOMIC_FEATURES) {
        if (device.features.has(name as GPUFeatureName)) native64.push(name);
    }
    return { vec2u, native64 };
}

/** Probes the live device; safe to call before the first frame. */
export function detectNaniteCapabilities(renderer: WebGPURenderer): NaniteCapabilities {
    const device = (renderer as unknown as DeviceAccessor).backend?.device;
    if (!device) {
        return {
            compute: false,
            storageBufferAtomics: false,
            atomic64MinMax: false,
            visibilityWrite: "fallback32",
            atomicFeatures: []
        };
    }
    const atomic = atomicFeaturesOf(device);
    const visibilityWrite: VisibilityWriteMode =
        atomic.native64.length > 0
            ? "native64"
            : atomic.vec2u.length > 0
              ? "vec2u64"
              : "fallback32";
    return {
        compute: true,
        storageBufferAtomics: true,
        // three r187 只请求它自己 GPUFeatureName 常量表里的 feature（不含该扩展），
        // 所以 device.features 是权威答案；宿主需要时用 requiredNaniteFeatures 自建设备。
        atomic64MinMax: visibilityWrite !== "fallback32",
        visibilityWrite,
        atomicFeatures: [...atomic.native64, ...atomic.vec2u]
    };
}

/**
 * 宿主创建 GPUDevice 时应请求的 Nanite feature 列表（"留余地"的接线点）：
 * three r187 的设备创建只请求它自己的 GPUFeatureName 常量表，不含
 * `atomic-vec2u-min-max`；需要 64 位可见性缓冲单次原子写的宿主应自建设备并
 * 把本函数的结果放进 `requiredFeatures`，再传给 WebGPURenderer 的 device 参数。
 */
export function requiredNaniteFeatures(adapter: GPUAdapter | null): GPUFeatureName[] {
    if (!adapter) return [];
    const out: GPUFeatureName[] = [];
    for (const name of [...NATIVE64_ATOMIC_FEATURES, ...VEC2U_ATOMIC_FEATURES]) {
        if (adapter.features.has(name as GPUFeatureName)) out.push(name as GPUFeatureName);
    }
    return out;
}
