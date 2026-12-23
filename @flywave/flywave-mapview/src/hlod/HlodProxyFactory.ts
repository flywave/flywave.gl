/* Copyright (C) 2025 flywave.gl contributors */

import { float } from "three/tsl";
import {
    type Material,
    type Mesh,
    type Object3D,
    type Texture,
    BufferGeometry,
    Group
} from "three/webgpu";

import { type NaniteAsset, NaniteLoader } from "../composing/nanite/NaniteLoader";
import { NaniteMesh } from "../composing/nanite/NaniteMesh";
import type { NaniteSystem } from "../composing/nanite/NaniteSystem";
import {
    type BillboardInstancedHlodProxyFactoryOptions,
    BillboardInstancedHlodProxyFactory
} from "./BillboardHlodProxy";
import type { HlodLevelType } from "./HlodManifest";
import { applyHlodShadowFlags } from "./HlodShadowFlags";
import {
    type ImpostorInstancedHlodProxyFactoryOptions,
    ImpostorInstancedHlodProxyFactory
} from "./ImpostorHlodProxy";
import type { ImpostorDepthMode } from "./ImpostorMaterialFactory";
import { type ScreenDoorFade, createScreenDoorFade } from "./screenDoorFade";

/** A manifest tile resolved to a URL, ready for a proxy factory. */
export interface HlodProxyLoadRequest {
    tileId: string;
    levelId: string;
    type: HlodLevelType;
    /** Fully resolved asset URL (absolute, or relative to the document). */
    assetUrl: string;
    signal?: AbortSignal;
}

/**
 * A mounted proxy payload. `setOpacity` must be safe to call every frame; the
 * object is attached to the tile root by {@link HlodTile} according to the fade
 * state.
 *
 * `opacity` is the screen-door coverage of the tile: proxies that can keep
 * their materials opaque render a complemented dither mask instead of blending,
 * with `invertDither` marking the finer side of the pair. Proxies with
 * intrinsically transparent materials fall back to uniform alpha.
 */
export interface HlodProxy {
    readonly object: Object3D;
    setOpacity(opacity: number, invertDither?: boolean): void;
    dispose(): void;
}

/**
 * Loads one tile payload type (`glb` / `nanite`). Factories are injected into
 * {@link HlodSystem}; unknown types are rejected by the manifest parser before
 * a factory is ever asked.
 */
export interface HlodProxyFactory {
    readonly type: string;
    load(request: HlodProxyLoadRequest): Promise<HlodProxy>;
}

/** Registry of proxy factories keyed by tile payload type. */
export class HlodProxyRegistry {
    private readonly m_factories = new Map<string, HlodProxyFactory>();

    constructor(factories: readonly HlodProxyFactory[] = []) {
        for (const factory of factories) {
            this.register(factory);
        }
    }

    register(factory: HlodProxyFactory): void {
        if (this.m_factories.has(factory.type)) {
            throw new Error(
                `[hlod] proxy factory for type "${factory.type}" is already registered`
            );
        }
        this.m_factories.set(factory.type, factory);
    }

    get(type: string): HlodProxyFactory | undefined {
        return this.m_factories.get(type);
    }

    /** Returns the factory or throws with the caller's tile/level context. */
    require(type: string, context: string): HlodProxyFactory {
        const factory = this.m_factories.get(type);
        if (!factory) {
            throw new Error(
                `[hlod] ${context}: no proxy factory registered for level type "${type}" ` +
                    `(registered: ${
                        [...this.m_factories.keys()].map(entry => `"${entry}"`).join(", ") || "none"
                    })`
            );
        }
        return factory;
    }

    get types(): string[] {
        return [...this.m_factories.keys()];
    }
}

export interface GlbHlodProxyFactoryOptions {
    /**
     * Up axis of the source asset. HLOD proxy geometry is authored in
     * world-axis tile-local space (docs/hlod-pipeline-design.md §2), so this
     * defaults to `"z"` — no rotation is applied and the tile anchor is the only
     * placement transform.
     */
    upAxis?: "x" | "y" | "z";
}

/** Loads `mesh-merge` GLB payloads through the engine's glTF loader. */
export class GlbHlodProxyFactory implements HlodProxyFactory {
    readonly type = "glb";
    private readonly m_upAxis: "x" | "y" | "z";

    constructor(options: GlbHlodProxyFactoryOptions = {}) {
        this.m_upAxis = options.upAxis ?? "z";
    }

    async load(request: HlodProxyLoadRequest): Promise<HlodProxy> {
        throwIfAborted(request);
        // Loaded lazily: HLOD is optional, so the glTF loader must not sit on the
        // package's baseline import path.
        const { GLTFLoader, createThreeSceneFromGLTF, loadGLTF, postProcessGLTF } = await import(
            "@flywave/flywave-gltf"
        );
        const gltf = await loadGLTF(request.assetUrl, GLTFLoader);
        throwIfAborted(request);
        const { scene } = createThreeSceneFromGLTF(postProcessGLTF(gltf), {
            upAxis: this.m_upAxis
        });
        return new GlbHlodProxy(scene);
    }
}

export interface NaniteHlodProxyFactoryOptions {
    loader?: NaniteLoader;
    /**
     * Live Nanite system used for per-asset opacity during HLOD cross-fades.
     * MapView wires this to its lazily created system; without it the proxy is
     * still loaded and drawn but fades are visibility-only.
     */
    naniteSystem?: () => NaniteSystem | undefined;
}

/** Loads `nanite-proxy` single-file `.nanite` containers. */
export class NaniteHlodProxyFactory implements HlodProxyFactory {
    readonly type = "nanite";
    private readonly m_loader: NaniteLoader;
    private readonly m_system?: () => NaniteSystem | undefined;

    constructor(options: NaniteHlodProxyFactoryOptions = {}) {
        this.m_loader = options.loader ?? new NaniteLoader();
        this.m_system = options.naniteSystem;
    }

    async load(request: HlodProxyLoadRequest): Promise<HlodProxy> {
        throwIfAborted(request);
        const mesh = await this.m_loader.load(request.assetUrl, { signal: request.signal });
        throwIfAborted(request);
        // First-use construction ahead of the first visible frame (UE
        // registers render state at mesh creation): queue the asset so the
        // level-switch frame pays compile-only costs, not pipeline/buffer/
        // material construction. One asset drains per rendered frame.
        this.m_system?.()?.prewarm?.(mesh);
        return new NaniteHlodProxy(mesh, this.m_loader, this.m_system);
    }
}

export interface NaniteInstancedHlodProxyFactoryOptions {
    loader?: NaniteLoader;
}

interface InstancedPayloadInstance {
    translation: readonly [number, number, number];
    rotation: readonly [number, number, number, number];
    scale: readonly [number, number, number];
}

interface InstancedPayloadAsset {
    asset: string;
    instances: readonly InstancedPayloadInstance[];
}

interface InstancedPayload {
    assets: readonly InstancedPayloadAsset[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNumberArray(value: unknown, length: number, path: string): number[] {
    if (!Array.isArray(value) || value.length !== length) {
        throw new Error(`${path}: expected an array of ${length} numbers`);
    }
    const result: number[] = [];
    for (const entry of value) {
        if (typeof entry !== "number" || !Number.isFinite(entry)) {
            throw new Error(`${path}: expected finite numbers`);
        }
        result.push(entry);
    }
    return result;
}

function parseInstancedPayload(value: unknown, request: HlodProxyLoadRequest): InstancedPayload {
    const context = `[hlod] ${request.tileId}/${request.levelId} (${request.assetUrl})`;
    if (!isRecord(value)) {
        throw new Error(`${context}: instancing payload must be a JSON object`);
    }
    if (value.version !== 1) {
        throw new Error(
            `${context}: unsupported instancing payload version ${String(value.version)}`
        );
    }
    if (!Array.isArray(value.assets) || value.assets.length === 0) {
        throw new Error(`${context}: instancing payload has no assets`);
    }
    const assets: InstancedPayloadAsset[] = [];
    value.assets.forEach((entry, assetIndex) => {
        const path = `${context}: assets[${assetIndex}]`;
        if (!isRecord(entry)) {
            throw new Error(`${path} must be an object`);
        }
        if (typeof entry.asset !== "string" || entry.asset.length === 0) {
            throw new Error(`${path}.asset must be a non-empty string`);
        }
        if (!Array.isArray(entry.instances) || entry.instances.length === 0) {
            throw new Error(`${path}.instances must be a non-empty array`);
        }
        const instances: InstancedPayloadInstance[] = entry.instances.map(
            (instance, instanceIndex) => {
                const instancePath = `${path}.instances[${instanceIndex}]`;
                if (!isRecord(instance)) {
                    throw new Error(`${instancePath} must be an object`);
                }
                return {
                    translation: readNumberArray(
                        instance.translation,
                        3,
                        `${instancePath}.translation`
                    ) as unknown as readonly [number, number, number],
                    rotation: readNumberArray(
                        instance.rotation,
                        4,
                        `${instancePath}.rotation`
                    ) as unknown as readonly [number, number, number, number],
                    scale: readNumberArray(
                        instance.scale,
                        3,
                        `${instancePath}.scale`
                    ) as unknown as readonly [number, number, number]
                };
            }
        );
        assets.push({ asset: entry.asset, instances });
    });
    return { assets };
}

/**
 * Loads `nanite-instanced` tiles: one Nanite asset per species plus a list of
 * tile-local instance transforms. All instances of an asset share the decoded
 * resource (`NaniteMesh` only costs a transform); the asset is loaded and
 * released once per tile.
 */
export class NaniteInstancedHlodProxyFactory implements HlodProxyFactory {
    readonly type = "nanite-instanced";
    private readonly m_loader: NaniteLoader;

    constructor(options: NaniteInstancedHlodProxyFactoryOptions = {}) {
        this.m_loader = options.loader ?? new NaniteLoader();
    }

    async load(request: HlodProxyLoadRequest): Promise<HlodProxy> {
        throwIfAborted(request);
        const response = await fetch(request.assetUrl, { signal: request.signal });
        if (!response.ok) {
            throw new Error(
                `[hlod] ${request.tileId}/${request.levelId}: instancing payload request failed ` +
                    `(${response.status} ${response.statusText})`
            );
        }
        const payload = parseInstancedPayload(await response.json(), request);
        const baseUrl = response.url || request.assetUrl;
        const group = new Group();
        group.name = "hlod-nanite-instanced";
        const assets = new Map<string, NaniteAsset>();
        const meshes: NaniteMesh[] = [];
        try {
            for (const entry of payload.assets) {
                const url = new URL(entry.asset, baseUrl).href;
                let asset = assets.get(url);
                if (!asset) {
                    throwIfAborted(request);
                    asset = await this.m_loader.loadAsset(url, { signal: request.signal });
                    assets.set(url, asset);
                }
                for (const instance of entry.instances) {
                    const mesh = new NaniteMesh(asset);
                    mesh.position.set(...instance.translation);
                    mesh.quaternion.set(...instance.rotation);
                    mesh.scale.set(...instance.scale);
                    mesh.updateMatrix();
                    group.add(mesh);
                    meshes.push(mesh);
                }
            }
        } catch (error) {
            for (const asset of assets.values()) {
                this.m_loader.releaseAsset(asset);
            }
            throw error;
        }
        return new NaniteInstancedHlodProxy(group, [...assets.values()], meshes, this.m_loader);
    }
}

class NaniteInstancedHlodProxy implements HlodProxy {
    readonly object: Group;
    private readonly m_assets: readonly NaniteAsset[];
    private readonly m_meshes: readonly NaniteMesh[];
    private readonly m_loader: NaniteLoader;
    private m_disposed = false;

    constructor(
        object: Group,
        assets: readonly NaniteAsset[],
        meshes: readonly NaniteMesh[],
        loader: NaniteLoader
    ) {
        applyHlodShadowFlags(object);
        this.object = object;
        this.m_assets = assets;
        this.m_meshes = meshes;
        this.m_loader = loader;
    }

    /**
     * Species assets are shared across tiles (UE ISM: one StaticMesh asset), and
     * `NaniteRenderer.setAssetOpacity` is per asset — applying it here would fade
     * every tile sharing the species together. Until per-instance opacity is
     * ported, instanced tiles switch visibility without a cross-fade (UE's
     * dithered transition is per component).
     */
    setOpacity(opacity: number, _invertDither: boolean = false): void {
        if (this.m_disposed) {
            return;
        }
        this.object.visible = clampOpacity(opacity) > 0;
    }

    dispose(): void {
        if (this.m_disposed) {
            return;
        }
        this.m_disposed = true;
        for (const mesh of this.m_meshes) {
            mesh.removeFromParent();
        }
        for (const asset of this.m_assets) {
            this.m_loader.releaseAsset(asset);
        }
        this.object.clear();
    }
}

export interface DefaultHlodProxyFactoryOptions
    extends NaniteHlodProxyFactoryOptions,
        ImpostorInstancedHlodProxyFactoryOptions,
        BillboardInstancedHlodProxyFactoryOptions {
    glbUpAxis?: "x" | "y" | "z";
    /** Depth output strategy for `impostor-instanced` (default `frag-depth`). */
    impostorDepthMode?: ImpostorDepthMode;
}

/**
 * `glb` + `nanite` + `nanite-instanced` + `impostor-instanced` +
 * `billboard-instanced`, the complete set.
 */
export function createDefaultHlodProxyFactories(
    options: DefaultHlodProxyFactoryOptions = {}
): HlodProxyFactory[] {
    return [
        new GlbHlodProxyFactory({ upAxis: options.glbUpAxis }),
        new NaniteHlodProxyFactory(options),
        new NaniteInstancedHlodProxyFactory(options),
        new ImpostorInstancedHlodProxyFactory({
            depthMode: options.impostorDepthMode,
            cameraPush: options.cameraPush,
            impostorBlendMultipleFrames: options.impostorBlendMultipleFrames,
            impostorClampFrameUVs: options.impostorClampFrameUVs,
            traditionalBillboards: options.traditionalBillboards
        }),
        new BillboardInstancedHlodProxyFactory({
            billboardAtlasLoader: options.billboardAtlasLoader
        })
    ];
}

interface FadeMaterial {
    material: Material;
    opacity: number;
    transparent: boolean;
    /** Present for opaque materials: dithered instead of alpha-blended. */
    dither?: ScreenDoorFade;
}

class GlbHlodProxy implements HlodProxy {
    readonly object = new Group();

    private readonly m_materials: FadeMaterial[] = [];
    private readonly m_geometries = new Set<BufferGeometry>();
    private readonly m_textures = new Set<Texture>();
    private m_opacity = 1;
    private m_invertDither = false;
    private m_disposed = false;

    constructor(scene: Object3D) {
        this.object.name = "hlod-glb";
        applyHlodShadowFlags(scene);
        this.object.add(scene);
        this.collect(scene);
        this.applyFade();
    }

    setOpacity(opacity: number, invertDither: boolean = false): void {
        if (this.m_disposed) {
            return;
        }
        const clamped = clampOpacity(opacity);
        if (this.m_opacity === clamped && this.m_invertDither === invertDither) {
            return;
        }
        this.m_opacity = clamped;
        this.m_invertDither = invertDither;
        this.applyFade();
    }

    dispose(): void {
        if (this.m_disposed) {
            return;
        }
        this.m_disposed = true;
        for (const geometry of this.m_geometries) {
            geometry.dispose();
        }
        for (const texture of this.m_textures) {
            texture.dispose();
        }
        for (const entry of this.m_materials) {
            entry.material.dispose();
        }
        this.m_geometries.clear();
        this.m_textures.clear();
        this.m_materials.length = 0;
        this.object.clear();
    }

    private applyFade(): void {
        for (const entry of this.m_materials) {
            if (entry.dither) {
                entry.dither.set(this.m_opacity, this.m_invertDither);
                continue;
            }
            entry.material.opacity = entry.opacity * this.m_opacity;
            const transparent = entry.transparent || this.m_opacity < 1;
            if (entry.material.transparent !== transparent) {
                entry.material.transparent = transparent;
                entry.material.needsUpdate = true;
            }
        }
        this.object.visible = this.m_opacity > 0;
    }

    private collect(object: Object3D): void {
        object.traverse(child => {
            const mesh = child as Mesh;
            if (mesh.isMesh !== true) {
                return;
            }
            if (mesh.geometry) {
                this.m_geometries.add(mesh.geometry);
            }
            const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            for (const material of materials) {
                if (!material || this.m_materials.some(entry => entry.material === material)) {
                    continue;
                }
                const entry: FadeMaterial = {
                    material,
                    opacity: material.opacity,
                    transparent: material.transparent
                };
                if (!material.transparent) {
                    entry.dither = this.createDither(material);
                }
                this.m_materials.push(entry);
                collectTextures(material, this.m_textures);
            }
        });
    }

    /**
     * Keeps an opaque material opaque during the fade: `opacityNode` multiplies
     * the (map) alpha by the screen-door mask and an alpha test turns a fully
     * rejected pixel into a discard, so no transparent sorting is introduced.
     */
    private createDither(material: Material): ScreenDoorFade {
        const dither = createScreenDoorFade(material.opacity);
        const target = material as Material & {
            opacityNode?: unknown;
            alphaTestNode?: unknown;
            alphaTest: number;
            needsUpdate: boolean;
        };
        target.opacityNode = dither.node;
        if (!target.alphaTestNode && !(target.alphaTest > 0)) {
            // Without any alpha test a zero mask would still write opaque color.
            target.alphaTestNode = float(1e-4);
        }
        target.needsUpdate = true;
        return dither;
    }
}

class NaniteHlodProxy implements HlodProxy {
    readonly object: Object3D;
    private readonly m_mesh: NaniteMesh;
    private readonly m_loader: NaniteLoader;
    private readonly m_system?: () => NaniteSystem | undefined;
    private m_disposed = false;

    constructor(mesh: NaniteMesh, loader: NaniteLoader, system?: () => NaniteSystem | undefined) {
        applyHlodShadowFlags(mesh);
        this.m_mesh = mesh;
        this.object = mesh;
        this.m_loader = loader;
        this.m_system = system;
    }

    setOpacity(opacity: number, invertDither: boolean = false): void {
        if (this.m_disposed) {
            return;
        }
        const clamped = clampOpacity(opacity);
        const system = this.m_system?.();
        if (system) {
            system.setAssetOpacity(this.m_mesh.asset, clamped, invertDither);
        }
        this.m_mesh.visible = clamped > 0;
    }

    dispose(): void {
        if (this.m_disposed) {
            return;
        }
        this.m_disposed = true;
        this.m_system?.()?.setAssetOpacity(this.m_mesh.asset, 1);
        this.m_mesh.removeFromParent();
        this.m_loader.release(this.m_mesh);
    }
}

function throwIfAborted(request: HlodProxyLoadRequest): void {
    if (request.signal?.aborted === true) {
        const error = new Error(
            `[hlod] ${request.tileId}/${request.levelId}: proxy load aborted (${request.assetUrl})`
        );
        error.name = "AbortError";
        throw error;
    }
}

function clampOpacity(opacity: number): number {
    if (!Number.isFinite(opacity)) {
        return 1;
    }
    return Math.min(1, Math.max(0, opacity));
}

function collectTextures(material: Material, textures: Set<Texture>): void {
    const record = material as unknown as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        const value = record[key] as Texture | undefined;
        if (value && (value as { isTexture?: boolean }).isTexture === true) {
            textures.add(value);
        }
    }
}
