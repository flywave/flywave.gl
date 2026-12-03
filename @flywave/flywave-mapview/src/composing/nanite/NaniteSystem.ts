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

import { Vector3 } from "three/webgpu";

import { detectNaniteCapabilities, type NaniteCapabilities } from "./NaniteCapabilities";
import type { OcclusionSource } from "./NaniteCutPipeline";
import type { NaniteMesh } from "./NaniteMesh";
import type { NaniteAsset } from "./NaniteLoader";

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
    /**
     * Live-vertex memory budget in bytes across all assets (position+normal
     * +uv floats per vertex). 0 = unbounded (default; no eviction). When the
     * total exceeds the budget, whole assets outside the current visible
     * instance set are evicted least-recently-seen first.
     */
    private m_pageByteBudget = 0;
    /** Asset → last frame index it appeared in the visible instance list. */
    private readonly m_lastSeenFrame = new Map<NaniteAsset, number>();
    private m_frameIndex = 0;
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

    /** Live-vertex memory budget in bytes (0 = unbounded; no eviction). */
    get pageByteBudget(): number {
        return this.m_pageByteBudget;
    }
    set pageByteBudget(budget: number) {
        this.m_pageByteBudget = Math.max(0, Math.floor(budget));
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
        this.m_frameIndex++;
        this.evictIfNeeded(instances);
        if (instances.length > 0) {
            this.schedulePages(instances, frame);
            this.m_backend?.update(instances, frame);
        }
    }

    /** Bytes of live (decoded) vertex data for one asset. */
    private liveBytes(asset: NaniteAsset): number {
        const stride = asset.resource.meta.hasUVs ? 32 : 24;
        return asset.resource.arenaStats().usedVertices * stride;
    }

    /**
     * UE StreamingManager-style budget eviction, whole-asset granularity:
     * when live vertex bytes exceed {@link pageByteBudget}, assets OUTSIDE the
     * current visible instance set are evicted least-recently-seen first (all
     * pages of the asset at once). Per-page LRU inside a visible asset needs a
     * CPU-visible cut signal and is deliberately not approximated here.
     */
    private evictIfNeeded(instances: NaniteMesh[]): void {
        const budget = this.m_pageByteBudget;
        if (budget <= 0) {
            return;
        }
        // Refresh visibility recency.
        for (const mesh of instances) {
            this.m_lastSeenFrame.set(mesh.asset, this.m_frameIndex);
        }

        let total = 0;
        for (const mesh of instances) {
            total += this.liveBytes(mesh.asset);
        }
        const seenAssets = [...this.m_lastSeenFrame.entries()].filter(([, seen]) => seen > 0);
        for (const [asset] of seenAssets) {
            if (!instances.some(mesh => mesh.asset === asset)) {
                total += this.liveBytes(asset);
            }
        }
        if (total <= budget) {
            return;
        }

        // Eviction candidates: assets absent from the visible set, oldest
        // first. Evict whole assets until under budget.
        const absent = seenAssets
            .filter(([asset]) => !instances.some(mesh => mesh.asset === asset))
            .sort((a, b) => a[1] - b[1]);
        for (const [asset, seen] of absent) {
            if (total <= budget) {
                break;
            }
            const bytes = this.liveBytes(asset);
            if (bytes === 0) {
                continue;
            }
            const resource = asset.resource;
            for (let p = 0; p < resource.totalPages; p++) {
                resource.freePage(p);
            }
            total -= bytes;
            // Drop the recency entry: a re-appearance starts fresh (and the
            // streaming scheduler re-loads its pages immediately).
            this.m_lastSeenFrame.delete(asset);
        }
    }

    /**
     * Advances streaming for assets that are not complete, most important
     * asset first. Importance is the solid angle of the instance bounds
     * `(radius / distance)²` in the RTE frame — a big, close asset hogs the
     * budget before a distant one, instead of whichever instance happened to
     * come first in the scene-graph walk. `loadNextPage` coalesces concurrent
     * calls per asset, so this stays idempotent under the per-frame budget.
     *
     * Pages decode strictly coarse-to-fine (`NaniteResource.decodePage`
     * enforces the order), so there is no intra-asset page priority yet —
     * that, and eviction, need a per-page availability bitfield through the
     * GPU cut (replacing the sequential `groupMaxPage` gate).
     */
    private schedulePages(instances: NaniteMesh[], frame: NaniteFrameState): void {
        let budget = this.m_pageBudgetPerFrame;
        if (budget <= 0) {
            return;
        }

        // Best importance per asset (instances of one asset share it).
        const wanted = new Map<NaniteAsset, number>();
        for (const mesh of instances) {
            const asset = mesh.asset;
            if (asset.isComplete || wanted.has(asset)) {
                continue;
            }
            wanted.set(asset, this.importanceOf(mesh, frame));
        }
        if (wanted.size === 0) {
            return;
        }

        const ordered = [...wanted.entries()].sort((a, b) => b[1] - a[1]);
        for (const [asset] of ordered) {
            if (budget <= 0) {
                break;
            }
            budget--;
            asset.loadNextPage().catch(error => {
                // Decode failures only stall that asset's fine pages; the root
                // page keeps it renderable.
                console.warn(`Nanite page streaming failed for ${asset.manifestUrl}:`, error);
            });
        }
    }

    /** Solid angle of the instance bounds as seen from the camera (RTE frame). */
    private importanceOf(mesh: NaniteMesh, frame: NaniteFrameState): number {
        const m = mesh.matrixWorld.elements;
        // Max basis-column length = the instance's largest scale factor.
        const sx = Math.hypot(m[0], m[1], m[2]);
        const sy = Math.hypot(m[4], m[5], m[6]);
        const sz = Math.hypot(m[8], m[9], m[10]);
        const maxScale = Math.max(sx, sy, sz);

        const meta = mesh.asset.meta;
        const cx = (meta.boundsMin[0] + meta.boundsMax[0]) * 0.5;
        const cy = (meta.boundsMin[1] + meta.boundsMax[1]) * 0.5;
        const cz = (meta.boundsMin[2] + meta.boundsMax[2]) * 0.5;
        // Local radius first (both points in the asset's local frame), then
        // transform the center; radius scales with the instance's max scale.
        this.m_boundsCorner.set(meta.boundsMax[0], meta.boundsMax[1], meta.boundsMax[2]);
        const localRadius = this.m_boundsCenter.set(cx, cy, cz).distanceTo(this.m_boundsCorner);
        this.m_boundsCenter.applyMatrix4(mesh.matrixWorld);
        const radius = localRadius * maxScale;
        const distance = this.m_boundsCenter.length();
        const d = Math.max(distance, radius, 1e-3);
        return (radius / d) * (radius / d);
    }

    private readonly m_boundsCenter = new Vector3();
    private readonly m_boundsCorner = new Vector3();

    dispose(): void {
        this.m_disposed = true;
        this.m_backend?.dispose();
        this.m_backend = null;
    }
}
