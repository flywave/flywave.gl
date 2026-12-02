/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Scene-level Nanite manager: drives vertex-page streaming within a per-frame
 * budget and hands the visible instance list to the render backend. Instances
 * of the same asset share one {@link NaniteAsset}, not one pipeline.
 *
 * The instance list comes from the scene graph (MapView collects every
 * `isNaniteMesh` node each frame); the system owns no registry of its own, so
 * adding/removing an anchor is the only lifecycle operation needed.
 */

import type { Camera, Frustum, Object3D, WebGPURenderer } from "three/webgpu";

import { detectNaniteCapabilities, type NaniteCapabilities } from "./NaniteCapabilities";
import type { OcclusionSource } from "./NaniteCutPipeline";
import type { NaniteMesh } from "./NaniteMesh";

export interface NaniteFrameState {
    renderer: WebGPURenderer;
    scene: Object3D;
    camera: Camera;
    frustum: Frustum;
}

/** Rasterization backend (hardware or software) driven by the system. */
export interface NaniteRenderBackend {
    update(instances: NaniteMesh[], frame: NaniteFrameState): void;
    setOcclusionSource?(source: OcclusionSource | null): void;
    /** 光栅化路径：hardware = 每实例每材质间接绘制；software = 软光栅 + resolve */
    rasterizer?: "hardware" | "software";
    /** 目标屏幕误差（像素），驱动逐簇 LOD 选择 */
    errorTargetPx?: number;
    dispose(): void;
}

export class NaniteSystem {
    readonly capabilities: NaniteCapabilities;

    private m_backend: NaniteRenderBackend | null = null;
    private m_occlusion: OcclusionSource | null = null;
    /** Maximum vertex pages decoded per frame (across all instances). */
    private m_pageBudgetPerFrame = 2;
    private m_disposed = false;

    constructor(renderer: WebGPURenderer) {
        this.capabilities = detectNaniteCapabilities(renderer);
    }

    get pageBudgetPerFrame(): number {
        return this.m_pageBudgetPerFrame;
    }
    set pageBudgetPerFrame(budget: number) {
        this.m_pageBudgetPerFrame = Math.max(0, Math.floor(budget));
    }

    /** 光栅化路径（转发给 backend；缺省 hardware） */
    get rasterizer(): "hardware" | "software" {
        return this.m_backend?.rasterizer ?? "hardware";
    }
    set rasterizer(mode: "hardware" | "software") {
        if (this.m_backend) {
            this.m_backend.rasterizer = mode;
        }
    }

    /** 割的屏幕误差目标（像素，转发给 backend；缺省 1）——调大可显著降低绘制三角形数 */
    get errorTargetPx(): number {
        return this.m_backend?.errorTargetPx ?? 1;
    }
    set errorTargetPx(value: number) {
        if (this.m_backend) {
            this.m_backend.errorTargetPx = value;
        }
    }

    attachBackend(backend: NaniteRenderBackend): void {
        if (this.m_backend && this.m_backend !== backend) {
            this.m_backend.dispose();
        }
        this.m_backend = backend;
        backend.setOcclusionSource?.(this.m_occlusion);
    }

    /** Last frame's scene depth; null disables HZB occlusion culling. */
    setOcclusionSource(source: OcclusionSource | null): void {
        this.m_occlusion = source;
        this.m_backend?.setOcclusionSource?.(source);
    }

    /** Per-frame entry point, called before the scene pass. */
    update(instances: NaniteMesh[], frame: NaniteFrameState): void {
        if (this.m_disposed) {
            return;
        }
        this.schedulePages(instances);
        this.m_backend?.update(instances, frame);
    }

    /**
     * Advances streaming for assets that are not complete. `loadNextPage`
     * coalesces concurrent calls per asset, so this stays idempotent under the
     * per-frame budget.
     */
    private schedulePages(instances: NaniteMesh[]): void {
        let budget = this.m_pageBudgetPerFrame;
        for (const mesh of instances) {
            if (budget <= 0) {
                break;
            }
            const asset = mesh.asset;
            if (asset.isComplete) {
                continue;
            }
            budget--;
            asset.loadNextPage().catch(error => {
                // Decode failures only stall that asset's fine pages; the root
                // page keeps it renderable.
                console.warn(`Nanite page streaming failed for ${asset.manifestUrl}:`, error);
            });
        }
    }

    dispose(): void {
        this.m_disposed = true;
        this.m_backend?.dispose();
        this.m_backend = null;
    }
}
