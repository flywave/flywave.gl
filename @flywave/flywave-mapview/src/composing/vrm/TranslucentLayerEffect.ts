/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
import { type ITranslucentLayerConfig } from "@flywave/flywave-datasource-protocol";
import { type Object3D, Color } from "three/webgpu";

interface InternalLayerConfig extends ITranslucentLayerConfig {
    parsedColor?: Color;
}

/** Object3D.layers bit for translucent objects (bit 10) */
export const TRANSLUCENT_LAYER_BIT = 10;

/** Object3D.layers bit for gaussian splat depth prepass (bit 12) */
export const SPLAT_DEPTH_LAYER_BIT = 12;

/**
 * Object3D.layers bit for outlined objects (bit 11). The ViewRenderManager
 * renders only bit-11 objects into a dedicated outline mask pass whose depth
 * buffer gives the FULL silhouette (occluded parts included) consumed by
 * `vrm/effects/outline`.
 */
export const OUTLINE_LAYER_BIT = 11;

/**
 * Registry of primitives flagged for the UE CustomDepth pass.
 *
 * UE counterparts (`PrimitiveSceneProxy.h:1670-1689`, `PrimitiveSceneProxy.cpp:140-143`,
 * `SceneVisibility.cpp:2148-2151`): per-object `bRenderCustomDepth` ≙ enabling
 * `Object3D.layers` bit 10 (`TRANSLUCENT_LAYER_BIT`) via `addObject`;
 * `CustomDepthStencilValue` ≙ the layer id (`layerId`) grouping registered
 * objects into stencil classes; `bHasCustomDepthPrimitives` ≙ `hasObjects`,
 * which gates creation of `CustomDepthPass` and the single-sampled scene pass.
 * The post-process X-ray material (`XRayPostProcessMaterial`) reads CustomDepth
 * against SceneDepth; no material edits or shader recompiles on registration.
 */
export class TranslucentLayerEffect {
    private readonly layers = new Map<string, InternalLayerConfig>();

    /** Registered roots keyed by the layer id they were registered under. */
    private readonly registeredObjects = new Map<Object3D, string>();

    // ================ Public API ================

    addLayer(layerId: string, config: ITranslucentLayerConfig = {}): void {
        if (this.layers.has(layerId)) {
            this.updateLayer(layerId, config);
            return;
        }
        const parsedColor = config.color ? new Color(config.color) : undefined;
        this.layers.set(layerId, { ...config, parsedColor });
    }

    updateLayer(layerId: string, config: Partial<ITranslucentLayerConfig>): void {
        const existing = this.layers.get(layerId);
        if (!existing) throw new Error(`Layer "${layerId}" does not exist`);
        let parsedColor = existing.parsedColor;
        if (config.color && config.color !== existing.color) {
            parsedColor = new Color(config.color);
        }
        this.layers.set(layerId, { ...existing, ...config, parsedColor });
    }

    removeLayer(layerId: string): void {
        this.layers.delete(layerId);
    }

    addObject(object: Object3D, layerId: string): void {
        if (this.registeredObjects.has(object)) return;
        if (!this.layers.has(layerId)) {
            this.addLayer(layerId);
        }
        object.traverse(child => {
            child.layers.enable(TRANSLUCENT_LAYER_BIT);
        });
        this.registeredObjects.set(object, layerId);
    }

    removeObject(object: Object3D): void {
        if (!this.registeredObjects.has(object)) return;
        object.traverse(child => {
            child.layers.disable(TRANSLUCENT_LAYER_BIT);
        });
        this.registeredObjects.delete(object);
    }

    /**
     * Unregister every mesh of one layer (or all layers), including meshes
     * whose tiles went inactive before a disable reached them — the per-tile
     * disable path only revisits ACTIVE tiles, so without this sweep stale
     * registrations keep `hasObjects` true and the ghost pass armed forever.
     */
    clearObjects(layerId?: string): void {
        for (const [object, owner] of this.registeredObjects) {
            if (layerId !== undefined && owner !== layerId) continue;
            object.traverse(child => {
                child.layers.disable(TRANSLUCENT_LAYER_BIT);
            });
            this.registeredObjects.delete(object);
        }
    }

    /** Iterate the registered roots of one layer (or all) for bookkeeping. */
    forEachRegistered(callback: (object: Object3D) => void, layerId?: string): void {
        for (const [object, owner] of this.registeredObjects) {
            if (layerId !== undefined && owner !== layerId) continue;
            callback(object);
        }
    }

    get hasObjects(): boolean {
        return this.registeredObjects.size > 0;
    }

    /**
     * Blend factor (0-1) of the first registered layer, for the node-graph
     * blend. Defaults to 0.4 when no `mixFactor` is configured: 0 makes the
     * ghost invisible, 1 renders it solid (fully replaces the scene color).
     */
    get mixFactor(): number {
        for (const config of this.layers.values()) {
            return config.mixFactor ?? 0.4;
        }
        return 0.4;
    }

    /**
     * Explicit highlight color of the first registered layer, or undefined
     * when the layer was registered without one. Undefined means the occluded
     * part is rendered with the object's own material in the second draw;
     * a configured color instead renders a flat UE-style emissive highlight.
     */
    get highlightColor(): Color | undefined {
        for (const config of this.layers.values()) {
            return config.color ? config.parsedColor : undefined;
        }
        return undefined;
    }

    /**
     * Width of the UE DepthFade see-through transition of the first registered
     * layer, in metres per km of view depth. Falls back to 5; 0 = hard edge.
     */
    get fadeDistance(): number {
        for (const config of this.layers.values()) {
            return config.fadeDistance ?? 5;
        }
        return 5;
    }

    /** No-op kept for MapRenderingManager.setSize (legacy call site). */
    setSize(_width: number, _height: number): void {}

    dispose(): void {
        for (const [obj] of this.registeredObjects) {
            obj.traverse(child => {
                child.layers.disable(TRANSLUCENT_LAYER_BIT);
            });
        }
        this.registeredObjects.clear();
        this.layers.clear();
    }
}
