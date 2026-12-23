/* Copyright (C) 2025 flywave.gl contributors */

import {
    BufferGeometry,
    Float32BufferAttribute,
    Group,
    InstancedMesh,
    Matrix4,
    Uint16BufferAttribute,
    Quaternion,
    Vector3
} from "three/webgpu";

import { applyHlodShadowFlags } from "./HlodShadowFlags";
import type { HlodProxy } from "./HlodProxyFactory";
import type { ImpostorAtlasAsset } from "./ImpostorAtlasLoader";
import { type ImpostorInstance, type ImpostorInstancesPayload } from "./ImpostorMeta";
import {
    type TraditionalBillboardsMaterialBundle,
    createTraditionalBillboardsMaterial
} from "./TraditionalBillboardsMaterialFactory";
import {
    type TraditionalBillboardsCards,
    parseTraditionalBillboardsCards
} from "./TraditionalBillboardsMeta";

/** Builds the 81-vertex / 72-triangle 9-card fan mesh from `cards.json`. */
export function createTraditionalBillboardsGeometry(
    cards: TraditionalBillboardsCards
): BufferGeometry {
    const geometry = new BufferGeometry();
    const position = new Float32Array(cards.position.length * 3);
    const normal = new Float32Array(cards.normal.length * 3);
    const tangentX = new Float32Array(cards.tangentX.length * 3);
    const tangentYFlip = new Float32Array(cards.flipTangentY.length);
    const uv = new Float32Array(cards.uv0.length * 2);
    for (let i = 0; i < cards.position.length; i++) {
        position.set(cards.position[i], i * 3);
        normal.set(cards.normal[i], i * 3);
        tangentX.set(cards.tangentX[i], i * 3);
        tangentYFlip[i] = cards.flipTangentY[i] ? -1 : 1;
        uv.set(cards.uv0[i], i * 2);
    }
    // UE 5.9 uses left-handed clockwise front faces (truth mesh fan triangles
    // (c*9+i+1, c*9+i, c*9)); three/WebGPU expects right-handed CCW front faces.
    // Flip the wind order once so FrontSide (UE TwoSided=False) renders the
    // card's +normal side without enabling two-sided rasterisation.
    const index = new Uint16Array(cards.index.length * 3);
    for (let i = 0; i < cards.index.length; i++) {
        const tri = cards.index[i];
        index.set([tri[0], tri[2], tri[1]], i * 3);
    }
    geometry.setAttribute("position", new Float32BufferAttribute(position, 3));
    geometry.setAttribute("normal", new Float32BufferAttribute(normal, 3));
    geometry.setAttribute("tangentX", new Float32BufferAttribute(tangentX, 3));
    geometry.setAttribute("tangentYFlip", new Float32BufferAttribute(tangentYFlip, 1));
    geometry.setAttribute("uv", new Float32BufferAttribute(uv, 2));
    geometry.setIndex(new Uint16BufferAttribute(index, 1));
    geometry.computeBoundingSphere();
    return geometry;
}

export interface TraditionalBillboardsProxyOptions {
    /** External TAA/TSR jitter sequence length (1 = non-temporal AA, static dither). */
    readonly temporalJitterSequenceLength?: number;
}

export interface TraditionalBillboardsProxyContext {
    readonly payload: ImpostorInstancesPayload;
    readonly baseUrl: string;
    readonly atlases: ReadonlyMap<string, ImpostorAtlasAsset>;
    readonly signal?: AbortSignal;
    readonly options?: TraditionalBillboardsProxyOptions;
    /** Called once when the proxy is disposed (atlas reference release). */
    readonly releaseAtlases?: () => void;
}

/**
 * Creates the `InstancedMesh` group for a `traditional-billboards` species.
 * Atlas reference ownership stays with the caller (`ImpostorInstancedHlodProxyFactory`).
 */
export async function createTraditionalBillboardsProxy(
    context: TraditionalBillboardsProxyContext
): Promise<HlodProxy> {
    const { payload, baseUrl, atlases, signal, options, releaseAtlases } = context;
    const group = new Group();
    group.name = "hlod-traditional-billboards";
    const bundles: TraditionalBillboardsMaterialBundle[] = [];
    const geometries: BufferGeometry[] = [];

    try {
        for (const entry of payload.assets) {
            if (signal?.aborted === true) throw abortError();
            const metaUrl = new URL(entry.asset, baseUrl).href;
            const atlas = atlases.get(metaUrl);
            const cfg = atlas?.meta.traditionalBillboards;
            if (!atlas || !cfg) {
                throw new Error(
                    `[hlod-tradbb] missing traditionalBillboards metadata for ${metaUrl}`
                );
            }
            const cardsUrl = new URL(cfg.cards.url, metaUrl).href;
            const cardsResponse = await fetch(cardsUrl, { signal });
            if (!cardsResponse.ok) {
                throw new Error(
                    `[hlod-tradbb] ${cardsUrl}: cards request failed (${cardsResponse.status})`
                );
            }
            const cards = parseTraditionalBillboardsCards(await cardsResponse.json(), cardsUrl);
            if (cards.species !== atlas.meta.species) {
                throw new Error(
                    `[hlod-tradbb] ${cardsUrl}: species "${cards.species}" does not match ` +
                        `"${atlas.meta.species}"`
                );
            }
            const bundle = createTraditionalBillboardsMaterial({
                meta: atlas.meta,
                baseColor: atlas.baseColor,
                normalDepth: atlas.normalDepth
            });
            bundle.setTemporalJitterIndex(0, options?.temporalJitterSequenceLength ?? 1);
            bundles.push(bundle);
            const geometry = createTraditionalBillboardsGeometry(cards);
            geometries.push(geometry);

            const mesh = new InstancedMesh(geometry, bundle.material, entry.instances.length);
            mesh.name = `hlod-tradbb-${atlas.meta.species}`;
            fillInstanceMatrices(mesh, entry.instances);
            // UE `M_Billboard` casts shadows; three's Mesh defaults to false.
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            const maxScale = Math.max(1, ...entry.instances.map(i => Math.max(...i.scale)));
            if (mesh.boundingSphere) {
                mesh.boundingSphere.radius +=
                    maxScale * atlas.meta.pivot.objectRadius * (2 + cfg.material.spriteExpansion);
            }
            mesh.onBeforeRender = () => {
                bundle.setShadowPass(false);
            };
            mesh.onBeforeShadow = (_renderer, _object, _camera, shadowCamera) => {
                bundle.setShadowPass(true, shadowCamera);
            };
            mesh.onAfterShadow = () => {
                bundle.setShadowPass(false);
            };
            group.add(mesh);
        }
    } catch (error) {
        for (const bundle of bundles) bundle.dispose();
        for (const geometry of geometries) geometry.dispose();
        throw error;
    }

    applyHlodShadowFlags(group);
    return new TraditionalBillboardsInstancedHlodProxy(group, bundles, geometries, releaseAtlases);
}

function fillInstanceMatrices(mesh: InstancedMesh, instances: readonly ImpostorInstance[]): void {
    const matrix = new Matrix4();
    const translation = new Vector3();
    const rotation = new Quaternion();
    const scale = new Vector3();
    instances.forEach((instance, index) => {
        translation.set(...instance.translation);
        rotation.set(...instance.rotation);
        scale.set(...instance.scale);
        matrix.compose(translation, rotation, scale);
        mesh.setMatrixAt(index, matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
}

class TraditionalBillboardsInstancedHlodProxy implements HlodProxy {
    readonly object: Group;
    private readonly m_bundles: readonly TraditionalBillboardsMaterialBundle[];
    private readonly m_geometries: readonly BufferGeometry[];
    private readonly m_releaseAtlases?: () => void;
    private m_disposed = false;

    constructor(
        object: Group,
        bundles: readonly TraditionalBillboardsMaterialBundle[],
        geometries: readonly BufferGeometry[],
        releaseAtlases?: () => void
    ) {
        this.object = object;
        this.m_bundles = bundles;
        this.m_geometries = geometries;
        this.m_releaseAtlases = releaseAtlases;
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
        for (const bundle of this.m_bundles) bundle.dispose();
        for (const geometry of this.m_geometries) geometry.dispose();
        this.object.clear();
        this.m_releaseAtlases?.();
    }
}

function abortError(): Error {
    const error = new Error("[hlod-tradbb] proxy load aborted");
    error.name = "AbortError";
    return error;
}
