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

import { ImpostorAtlasLoader, type ImpostorAtlasAsset } from "./ImpostorAtlasLoader";
import {
    createImpostorMaterial,
    type ImpostorDepthMode,
    type ImpostorMaterialBundle
} from "./ImpostorMaterialFactory";
import type { HlodProxy, HlodProxyLoadRequest } from "./HlodProxyFactory";
import { applyHlodShadowFlags } from "./HlodShadowFlags";
import { parseImpostorInstances } from "./ImpostorMeta";
import {
    type TraditionalBillboardsProxyOptions,
    createTraditionalBillboardsProxy
} from "./TraditionalBillboardsHlodProxy";

export interface ImpostorInstancedHlodProxyFactoryOptions {
    readonly atlasLoader?: ImpostorAtlasLoader;
    /** Shipping default is `frag-depth`; `no-pdo` is the UE NoPDO fallback. */
    readonly depthMode?: ImpostorDepthMode;
    /** UE `Camera Push` scalar (default 1; set 0 for `no-pdo`). */
    readonly cameraPush?: number;
    /** UE `Blend Multiple Frames` static switch (default true). */
    readonly impostorBlendMultipleFrames?: boolean;
    /** UE `Clamp Frame UVs` static switch (default False per `ClampImpostorFrameUVs`). */
    readonly impostorClampFrameUVs?: boolean;
    /** Options for `impostorType === "traditional-billboards"` proxies. */
    readonly traditionalBillboards?: TraditionalBillboardsProxyOptions;
}

/**
 * Canonical 2R x 2R quad matching `Impostor_MeshCutout::GenerateMeshData`
 * (`bake-pipeline.md` C10). Position is unused by the TSL WPO graph, which
 * derives the billboard from `uv()` in instance-local space.
 */
function createImpostorQuadGeometry(): BufferGeometry {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
        "position",
        new Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3)
    );
    geometry.setAttribute("uv", new Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    return geometry;
}

/** Loads one `impostor-instanced` tile into one `InstancedMesh` per species. */
export class ImpostorInstancedHlodProxyFactory {
    readonly type = "impostor-instanced";
    private readonly m_loader: ImpostorAtlasLoader;
    private readonly m_depthMode: ImpostorDepthMode;
    private readonly m_cameraPush?: number;
    private readonly m_blendMultipleFrames?: boolean;
    private readonly m_clampFrameUVs?: boolean;
    private readonly m_traditionalOptions?: TraditionalBillboardsProxyOptions;

    constructor(options: ImpostorInstancedHlodProxyFactoryOptions = {}) {
        this.m_loader = options.atlasLoader ?? new ImpostorAtlasLoader();
        this.m_depthMode = options.depthMode ?? "frag-depth";
        this.m_cameraPush = options.cameraPush;
        this.m_blendMultipleFrames = options.impostorBlendMultipleFrames;
        this.m_clampFrameUVs = options.impostorClampFrameUVs;
        this.m_traditionalOptions = options.traditionalBillboards;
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
        const payload = parseImpostorInstances(await response.json(), context);

        const assets = new Map<string, ImpostorAtlasAsset>();
        const group = new Group();
        const bundles: ImpostorMaterialBundle[] = [];
        const geometries: BufferGeometry[] = [];
        const meshes: InstancedMesh[] = [];
        try {
            for (const entry of payload.assets) {
                const metaUrl = new URL(entry.asset, baseUrl).href;
                if (!assets.has(metaUrl)) {
                    throwIfAborted();
                    assets.set(
                        metaUrl,
                        await this.m_loader.loadAsset(metaUrl, { signal: request.signal })
                    );
                }
            }
            // Manifest tile type stays `impostor-instanced`; dispatch by the
            // species' `impostorType` declared in `impostor.json`.
            const isTraditional = [...assets.values()].some(
                atlas => atlas.meta.impostorType === "traditional-billboards"
            );
            if (isTraditional) {
                return await createTraditionalBillboardsProxy({
                    payload,
                    baseUrl,
                    atlases: assets,
                    signal: request.signal,
                    options: this.m_traditionalOptions,
                    releaseAtlases: () => {
                        for (const atlas of assets.values()) this.m_loader.releaseAsset(atlas);
                    }
                });
            }

            group.name = "hlod-impostor-instanced";
            for (const entry of payload.assets) {
                const metaUrl = new URL(entry.asset, baseUrl).href;
                const atlas = assets.get(metaUrl)!;
                const bundle = createImpostorMaterial({
                    meta: atlas.meta,
                    baseColor: atlas.baseColor,
                    normalDepth: atlas.normalDepth,
                    depthMode: this.m_depthMode,
                    cameraPush: this.m_cameraPush,
                    blendMultipleFrames: this.m_blendMultipleFrames,
                    clampFrameUVs: this.m_clampFrameUVs
                });
                bundles.push(bundle);
                const geometry = createImpostorQuadGeometry();
                geometries.push(geometry);
                const mesh = new InstancedMesh(geometry, bundle.material, entry.instances.length);
                mesh.name = `hlod-impostor-${atlas.meta.species}`;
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
                // UE `M_Impostor` / bake preset cast shadows by default; three's
                // Mesh defaults to false, and applyHlodShadowFlags only ORs
                // existing flags.
                mesh.castShadow = true;
                mesh.receiveShadow = true;
                // Conservative bounds: the WPO billboard can extend up to
                // (R + S/2*sqrt(2) + CameraPush*S/2) around every instance pivot.
                mesh.computeBoundingSphere();
                if (mesh.boundingSphere) {
                    const maxScale = Math.max(1, ...entry.instances.map(i => Math.max(...i.scale)));
                    const radius = atlas.meta.pivot.objectRadius;
                    const push = this.m_cameraPush ?? 1;
                    mesh.boundingSphere.radius += maxScale * radius * (1 + Math.SQRT2 + push);
                }
                mesh.onBeforeRender = (_renderer, _scene, camera) => {
                    const mainCamera = camera as {
                        isOrthographicCamera?: boolean;
                        near?: number;
                        far?: number;
                    };
                    if (mainCamera.isOrthographicCamera === true) return;
                    bundle.setMainCameraPass(false, mainCamera.near, mainCamera.far);
                };
                mesh.onBeforeShadow = (_renderer, _object, _camera, shadowCamera) => {
                    bundle.setShadowPass(true, shadowCamera);
                };
                mesh.onAfterShadow = () => {
                    bundle.setShadowPass(false);
                };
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
        return new ImpostorInstancedHlodProxy(
            group,
            [...assets.values()],
            bundles,
            geometries,
            meshes,
            this.m_loader
        );
    }
}

class ImpostorInstancedHlodProxy implements HlodProxy {
    readonly object: Group;
    private readonly m_atlases: readonly ImpostorAtlasAsset[];
    private readonly m_bundles: readonly ImpostorMaterialBundle[];
    private readonly m_geometries: readonly BufferGeometry[];
    private readonly m_meshes: readonly InstancedMesh[];
    private readonly m_loader: ImpostorAtlasLoader;
    private m_disposed = false;

    constructor(
        object: Group,
        atlases: readonly ImpostorAtlasAsset[],
        bundles: readonly ImpostorMaterialBundle[],
        geometries: readonly BufferGeometry[],
        meshes: readonly InstancedMesh[],
        loader: ImpostorAtlasLoader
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
    const error = new Error(`${context}: impostor proxy load aborted`);
    error.name = "AbortError";
    return error;
}
