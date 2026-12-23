/* Copyright (C) 2025 flywave.gl contributors */

import {
    BufferGeometry,
    Float32BufferAttribute,
    Group,
    InstancedMesh,
    Matrix4,
    Quaternion,
    Vector3
} from "three/webgpu";

import { type BillboardAtlasAsset, BillboardAtlasLoader } from "./BillboardAtlasLoader";
import { type BillboardMaterialBundle, createBillboardMaterial } from "./BillboardMaterialFactory";
import { createBillboardCardGeometry } from "./BillboardMath";
import { parseBillboardInstances } from "./BillboardMeta";
import type { HlodProxy, HlodProxyLoadRequest } from "./HlodProxyFactory";
import { applyHlodShadowFlags } from "./HlodShadowFlags";

export interface BillboardInstancedHlodProxyFactoryOptions {
    readonly billboardAtlasLoader?: BillboardAtlasLoader;
}

/** Builds the N(+1) card geometry from `billboard.json` (contract v1). */
function createBillboardCardCards(meta: BillboardAtlasAsset["meta"]): BufferGeometry {
    const data = createBillboardCardGeometry(meta);
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new Float32BufferAttribute(data.positions, 3));
    geometry.setAttribute("normal", new Float32BufferAttribute(data.normals, 3));
    geometry.setAttribute("tangentX", new Float32BufferAttribute(data.tangentXs, 3));
    geometry.setAttribute("tangentY", new Float32BufferAttribute(data.tangentYs, 3));
    geometry.setAttribute("uv", new Float32BufferAttribute(data.uvs, 2));
    geometry.setIndex(data.indices);
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    return geometry;
}

/** Loads one `billboard-instanced` tile into one `InstancedMesh` per species. */
export class BillboardInstancedHlodProxyFactory {
    readonly type = "billboard-instanced";
    private readonly m_loader: BillboardAtlasLoader;

    constructor(options: BillboardInstancedHlodProxyFactoryOptions = {}) {
        this.m_loader = options.billboardAtlasLoader ?? new BillboardAtlasLoader();
    }

    async load(request: HlodProxyLoadRequest): Promise<HlodProxy> {
        const context = `[hlod] ${request.tileId}/${request.levelId} (${request.assetUrl})`;
        const throwIfAborted = (): void => {
            if (request.signal?.aborted === true) throw abortError(context);
        };
        throwIfAborted();
        const response = await fetch(request.assetUrl, { signal: request.signal });
        if (!response.ok) {
            throw new Error(`${context}: instances request failed (${response.status})`);
        }
        const baseUrl = response.url || request.assetUrl;
        const payload = parseBillboardInstances(await response.json(), context);
        throwIfAborted();

        const group = new Group();
        group.name = "hlod-billboard-instanced";
        const assets = new Map<string, BillboardAtlasAsset>();
        const bundles: BillboardMaterialBundle[] = [];
        const geometries: BufferGeometry[] = [];
        const meshes: InstancedMesh[] = [];

        try {
            for (const entry of payload.assets) {
                const metaUrl = new URL(entry.asset, baseUrl).href;
                let atlas = assets.get(metaUrl);
                if (!atlas) {
                    throwIfAborted();
                    atlas = await this.m_loader.loadAsset(metaUrl, { signal: request.signal });
                    assets.set(metaUrl, atlas);
                }
                const bundle = createBillboardMaterial({
                    meta: atlas.meta,
                    colorOpacity: atlas.colorOpacity,
                    normalRoughness: atlas.normalRoughness,
                    subsurface: atlas.subsurface
                });
                bundles.push(bundle);
                const geometry = createBillboardCardCards(atlas.meta);
                geometries.push(geometry);
                const mesh = new InstancedMesh(geometry, bundle.material, entry.instances.length);
                mesh.name = `hlod-billboard-${atlas.meta.species}`;
                const matrix = new Matrix4();
                const translation = new Vector3();
                const rotation = new Quaternion();
                const scale = new Vector3();
                entry.instances.forEach((instance, index) => {
                    translation.set(...instance.translation);
                    rotation.set(...instance.rotation);
                    scale.set(...instance.scale);
                    matrix.compose(translation, rotation, scale);
                    mesh.setMatrixAt(index, matrix);
                });
                mesh.instanceMatrix.needsUpdate = true;
                // UE `M_Billboard` / `SpeedTreeBillboardMaster` uses masked
                // geometry shadows by default (no contact shadows,
                // `bCastDynamicShadowAsMasked=False`), so enable casting like
                // the impostor proxy and let `applyHlodShadowFlags` OR the tree.
                mesh.castShadow = true;
                mesh.receiveShadow = true;
                // Card positions are baked into the geometry (WPO only collapses
                // cards to a point), so instance bounds already cover all cards.
                mesh.computeBoundingBox();
                mesh.computeBoundingSphere();
                group.add(mesh);
                meshes.push(mesh);
            }
        } catch (error) {
            for (const bundle of bundles) bundle.dispose();
            for (const geometry of geometries) geometry.dispose();
            for (const atlas of assets.values()) this.m_loader.releaseAsset(atlas);
            throw error;
        }

        applyHlodShadowFlags(group);
        return new BillboardInstancedHlodProxy(
            group,
            [...assets.values()],
            bundles,
            geometries,
            meshes,
            this.m_loader
        );
    }
}

class BillboardInstancedHlodProxy implements HlodProxy {
    readonly object: Group;
    private readonly m_atlases: readonly BillboardAtlasAsset[];
    private readonly m_bundles: readonly BillboardMaterialBundle[];
    private readonly m_geometries: readonly BufferGeometry[];
    private readonly m_meshes: readonly InstancedMesh[];
    private readonly m_loader: BillboardAtlasLoader;
    private m_disposed = false;

    constructor(
        object: Group,
        atlases: readonly BillboardAtlasAsset[],
        bundles: readonly BillboardMaterialBundle[],
        geometries: readonly BufferGeometry[],
        meshes: readonly InstancedMesh[],
        loader: BillboardAtlasLoader
    ) {
        this.object = object;
        this.m_atlases = atlases;
        this.m_bundles = bundles;
        this.m_geometries = geometries;
        this.m_meshes = meshes;
        this.m_loader = loader;
    }

    setOpacity(opacity: number, invertDither: boolean = false): void {
        if (this.m_disposed) return;
        const clamped = Math.min(1, Math.max(0, Number.isFinite(opacity) ? opacity : 1));
        for (const bundle of this.m_bundles) {
            bundle.setFade(clamped, invertDither);
        }
        this.object.visible = clamped > 0;
    }

    dispose(): void {
        if (this.m_disposed) return;
        this.m_disposed = true;
        for (const mesh of this.m_meshes) mesh.removeFromParent();
        for (const bundle of this.m_bundles) bundle.dispose();
        for (const geometry of this.m_geometries) geometry.dispose();
        for (const atlas of this.m_atlases) this.m_loader.releaseAsset(atlas);
        this.object.clear();
    }
}

function abortError(context: string): Error {
    const error = new Error(`${context}: billboard proxy load aborted`);
    error.name = "AbortError";
    return error;
}
