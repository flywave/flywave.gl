/* Copyright (C) 2026 flywave contributors */

/**
 * UE 5.8.4 static page-cache semantics for the page-depth pass, CPU side
 * (`r.Shadow.Virtual.Cache=1`, VirtualShadowMapCacheManager.cpp:97-102 - the UE default).
 *
 * UE classifies every primitive static or dynamic and invalidates only the pages the
 * changed primitive overlaps (`OnPrimitiveUpdated`, VirtualShadowMapCacheManager.cpp:548-593;
 * per-instance page overlap, VirtualShadowMapCacheInvalidation.ush). The flywave pool is a
 * rasterized depth attachment driven by CPU provenance (VirtualShadowMapPageDepthCache), so
 * the same semantics are expressed as:
 *   1. a per-caster classification (this file) standing in for UE's
 *      `EShadowCacheInvalidationBehavior` + `IsMeshShapeOftenMoving`
 *      (PrimitiveSceneProxy.h:769-774, SceneTypes.h:222-235), and
 *   2. a per-caster page attribution - the canvas-page rectangle each caster's world bounds
 *      cover per clipmap level - standing in for UE's GPU per-instance overlap test
 *      (`CalcClipSpaceRadiusEstimate` + page-rect overlap, VirtualShadowMapPageOverlap.ush:348+).
 *
 * Design decisions forced by the host (all deviations from UE are documented here):
 *   - UE reads the mobility flag set in the editor; three.js has no mobility. "auto" derives
 *     dynamism from observed state: skinned/morph-animated meshes are "often moving" (UE
 *     `IsMeshShapeOftenMoving`), everything else invalidates only when its world matrix
 *     actually changed (UE `Auto`).
 *   - `EShadowCacheInvalidationBehavior.Rigid` suppresses WPO invalidations; flywave has no
 *     WPO classification, so "rigid" behaves exactly like "auto" (declared no-op).
 *   - UE keeps a second (static) copy of the whole physical page pool so pages invalidated
 *     by a dynamic caster can re-initialize from the static content
 *     (`StaticCachedArrayIndex`, VirtualShadowMapArray.cpp:1028-1030). The CPU driver instead
 *     re-renders a dirty page from its full caster set (the band pass redraws every caster
 *     overlapping the level, scissored to the dirty pages), which is byte-equivalent output
 *     without doubling the pool.
 *   - The bounding sphere replaces UE's exact per-instance bounds; the page rectangle is the
 *     exact ellipsoid AABB of the sphere under the level's affine clip mapping, dilated by
 *     one page to absorb f32-vs-f64 rounding at the geometry boundary.
 */

import { SkinnedMesh, type Mesh } from "three/webgpu";
import { type IVsmShadowCaster } from "./VirtualShadowMapCasterCollect";

/**
 * UE `EShadowCacheInvalidationBehavior` (SceneTypes.h:222-235). Set per object via
 * `object.userData.vsmShadowCacheBehavior`; the default is "auto".
 */
export type VsmShadowCacheBehavior = "auto" | "always" | "rigid" | "static";

const BEHAVIORS: readonly VsmShadowCacheBehavior[] = ["auto", "always", "rigid", "static"];

/**
 * Reads the per-object invalidation override. Anything but the exact UE-named strings
 * falls back to "auto". UE default is `Auto` (SceneTypes.h:224-225).
 */
export function readShadowCacheInvalidationBehavior(object: Mesh): VsmShadowCacheBehavior {
    const raw: unknown = object.userData["vsmShadowCacheBehavior"];
    if (typeof raw === "string" && (BEHAVIORS as readonly string[]).includes(raw)) {
        return raw as VsmShadowCacheBehavior;
    }
    return "auto";
}

/**
 * UE `IsMeshShapeOftenMoving` (PrimitiveSceneProxy.h:771-774) analog: skinned and
 * morph-animated meshes animate every frame from the renderer's point of view (their world
 * matrices are stable; only their vertices move), so their pages are treated as dynamic.
 * `matrixAutoUpdate`/attachment-driven objects are NOT classified here - their motion shows
 * up as a matrix change, which the `Auto` path already invalidates.
 */
export function isCasterOftenMoving(mesh: Mesh): boolean {
    if (mesh instanceof SkinnedMesh) return true;
    const morph = mesh.morphTargetInfluences;
    return morph !== undefined && morph.length > 0;
}

/** Per-caster cache entry: identity, classification and the cancelled world matrix. */
export interface IVsmCasterCacheEntry {
    /**
     * Stable identity: object id and geometry id packed into one exact float64 (three ids
     * are small sequential integers, so the product stays far below 2^53). A geometry swap
     * on the same object is a different entry (old removed, new added).
     */
    readonly key: number;
    /** UE invalidation behavior classification. */
    readonly behavior: VsmShadowCacheBehavior;
    /** UE `IsMeshShapeOftenMoving` analog: page set is dynamic every frame. */
    readonly oftenMoving: boolean;
    /**
     * World matrix elements with the camera translation cancelled (the same convention as
     * `buildCasterSignature`): during a camera translation of a world-static caster the
     * elements stay bit-identical, so camera motion alone never invalidates pages.
     */
    readonly elements: number[];
}

/**
 * Tolerance for a caster's rotation/scale elements. A world-static object's matrix is
 * rebuilt every frame by the scene graph; the residual f32 noise on the rotation block is
 * orders below this value, while a real rotation of any visible geometry moves elements by
 * far more (a 0.1 m lever arm rotated by 1e-4 rad moves ~1e-5 m - still below a texel).
 */
export const VSM_CASTER_TRANSFORM_EPSILON = 1e-7;
/**
 * Tolerance for the translation column (metres). RTE rebuilding quantizes translations to
 * the f32 ulp of ECEF-scale positions (~1e-3 m at ground level); 1e-4 m sits below any
 * texel at the finest clipmap level while absorbing that noise.
 */
export const VSM_CASTER_TRANSLATION_EPSILON = 1e-4;

/**
 * Builds this frame's per-caster entries (the per-caster decomposition of
 * `buildCasterSignature`). Camera translation is cancelled on the translation column so
 * that camera motion never marks a world-static caster as changed.
 */
export function buildCasterCacheEntries(
    casters: readonly IVsmShadowCaster[],
    cameraTranslation?: { x: number; y: number; z: number }
): IVsmCasterCacheEntry[] {
    const entries: IVsmCasterCacheEntry[] = [];
    // Same array form as buildCasterSignature's cancellation.
    const camera =
        cameraTranslation !== undefined
            ? [cameraTranslation.x, cameraTranslation.y, cameraTranslation.z]
            : null;
    for (const caster of casters) {
        const elements = caster.object.matrixWorld.elements;
        const copy: number[] = new Array(16);
        for (let i = 0; i < 16; ++i) {
            copy[i] =
                camera !== null && i >= 12 && i <= 14 ? elements[i] + camera[i - 12] : elements[i];
        }
        const behavior = readShadowCacheInvalidationBehavior(caster.object);
        entries.push({
            key: caster.object.id * 4294967296 + caster.geometry.id,
            behavior,
            oftenMoving: behavior === "auto" && isCasterOftenMoving(caster.object),
            elements: copy
        });
    }
    return entries;
}

/** Whether a caster's world matrix moved beyond the invalidation tolerances. */
export function casterEntryChanged(previous: number[], current: number[]): boolean {
    for (let i = 0; i < 16; ++i) {
        const difference = previous[i] - current[i];
        const epsilon =
            i >= 12 && i <= 14 ? VSM_CASTER_TRANSLATION_EPSILON : VSM_CASTER_TRANSFORM_EPSILON;
        if (Math.abs(difference) > epsilon) return true;
    }
    return false;
}

/** Result of comparing two frames' caster entries. */
export interface IVsmCasterCacheDiff {
    /** Keys whose page attribution must be invalidated (changed, added, or often-moving). */
    readonly changed: ReadonlySet<number>;
    /** Keys that disappeared since the previous frame (their old pages are dirty). */
    readonly removed: ReadonlySet<number>;
    /** `removed.size / previous.length`; identity churn above the guard forces a full redraw. */
    readonly churn: number;
    /** True when no entry changed, was added, or is often-moving. */
    readonly unchanged: boolean;
}

/**
 * Diffuses two frames' entries under the UE invalidation semantics:
 *   - `Auto`: invalidate on an observed matrix change (SceneTypes.h:224-225);
 *   - `Always`: invalidate every frame (SceneTypes.h:226-227);
 *   - `Static`: suppress transform invalidations (SceneTypes.h:230-234; the visual result
 *     of actually moving such an object is undefined in UE too);
 *   - `Rigid`: no-op here (no WPO classification, see the header).
 * Entries classified "often moving" invalidate every frame regardless of their matrix.
 */
export function diffCasterCacheEntries(
    previous: readonly IVsmCasterCacheEntry[],
    current: readonly IVsmCasterCacheEntry[]
): IVsmCasterCacheDiff {
    const changed = new Set<number>();
    const removed = new Set<number>();
    const currentKeys = new Set<number>();
    for (const entry of current) {
        currentKeys.add(entry.key);
        if (entry.behavior === "always" || entry.oftenMoving) {
            changed.add(entry.key);
        }
    }
    const previousByKey = new Map<number, IVsmCasterCacheEntry>();
    for (const entry of previous) {
        previousByKey.set(entry.key, entry);
        if (!currentKeys.has(entry.key)) removed.add(entry.key);
    }
    // Second pass for changes (the first loop only classifies removals).
    for (const entry of current) {
        if (changed.has(entry.key)) continue;
        if (entry.behavior === "static") continue; // transform invalidations suppressed
        const previousEntry = previousByKey.get(entry.key);
        if (
            previousEntry === undefined ||
            casterEntryChanged(previousEntry.elements, entry.elements)
        ) {
            changed.add(entry.key);
        }
    }
    const churn = previous.length > 0 ? removed.size / previous.length : current.length > 0 ? 1 : 0;
    return {
        changed,
        removed,
        churn,
        unchanged: changed.size === 0 && removed.size === 0
    };
}

/** Inclusive canvas-page rectangle [x0, y0, x1, y1], each component clamped to [0, 127]. */
export type VsmCasterPageRect = [number, number, number, number];

/**
 * Canvas-page rectangle a caster's world bounding sphere covers for one clipmap level.
 * `worldComposedMatrix` is the level's world-anchored composed matrix (it carries the
 * metres->centimetres x100 scale internally, so inputs are ABSOLUTE METRES - the same
 * convention `renderPageDepthsForFrame` compares), and the attribution is independent of
 * the camera like the pages themselves.
 *
 * The sphere maps to an ellipse under the level's affine clip transform; the rectangle is
 * its exact AABB (half extents = radius times the row norms of the linear part), dilated by
 * one page on every side and clamped to the canvas. Returns `null` when the sphere projects
 * entirely outside the canvas, and `undefined` when the projection is degenerate (the w row
 * is not the plain [0,0,0,1] ortho row the fold produces) - the caller must then fall back
 * to a conservative full invalidation of the level.
 */
export function casterPageRect(
    worldComposedMatrix: ArrayLike<number>,
    absoluteCentreM: { x: number; y: number; z: number },
    radiusM: number
): VsmCasterPageRect | null | undefined {
    const e = worldComposedMatrix;
    const w =
        e[3] * absoluteCentreM.x + e[7] * absoluteCentreM.y + e[11] * absoluteCentreM.z + e[15];
    if (Math.abs(w - 1) > 1e-6) return undefined;
    const centerX =
        e[0] * absoluteCentreM.x + e[4] * absoluteCentreM.y + e[8] * absoluteCentreM.z + e[12];
    const centerY =
        e[1] * absoluteCentreM.x + e[5] * absoluteCentreM.y + e[9] * absoluteCentreM.z + e[13];
    const radiusX = radiusM * Math.sqrt(e[0] * e[0] + e[4] * e[4] + e[8] * e[8]);
    const radiusY = radiusM * Math.sqrt(e[1] * e[1] + e[5] * e[5] + e[9] * e[9]);
    // The fold's UV mapping: u = clipX * 0.5 + 0.5, v = 0.5 - clipY * 0.5; one page spans
    // 1/128 of the canvas in u and v (VSM_LEVEL0_DIM_PAGES_XY = 128).
    const uMin = (centerX - radiusX) * 0.5 + 0.5;
    const uMax = (centerX + radiusX) * 0.5 + 0.5;
    const vMin = 0.5 - (centerY + radiusY) * 0.5;
    const vMax = 0.5 - (centerY - radiusY) * 0.5;
    const dilation = 1;
    const x0 = Math.floor(uMin * 128) - dilation;
    const x1 = Math.ceil(uMax * 128) - 1 + dilation;
    const y0 = Math.floor(vMin * 128) - dilation;
    const y1 = Math.ceil(vMax * 128) - 1 + dilation;
    if (x1 < 0 || y1 < 0 || x0 > 127 || y0 > 127) return null;
    const clamp = (value: number): number => Math.min(127, Math.max(0, value));
    return [clamp(x0), clamp(y0), clamp(x1), clamp(y1)];
}

/** Per-level attribution of one caster: handleId -> covered page rectangle. */
export type VsmCasterLevelAttribution = Map<number, VsmCasterPageRect | null>;

/** The whole frame's attribution: caster key -> per-level rectangles. */
export type VsmCasterAttribution = Map<number, VsmCasterLevelAttribution>;

/** One frame's attribution plus the levels whose projection was degenerate for any caster. */
export interface IVsmCasterAttributionResult {
    readonly attribution: VsmCasterAttribution;
    /**
     * Levels where at least one caster's sphere projected degenerately (the level's w row
     * is not the plain ortho row): the caller must invalidate those levels in full.
     */
    readonly degenerateLevels: ReadonlySet<number>;
}

/**
 * Computes this frame's page attribution for every caster and clipmap level.
 *
 * `casters` carry camera-relative world spheres (`IVsmShadowCaster.worldSphere`); adding the
 * primary view origin (metres) reconstructs the absolute world centre in the same f64
 * arithmetic the signature uses for its translation cancellation. The centre stays in
 * METRES - the world-anchored matrix scales by 100 itself. `viewOriginMetres` may be
 * undefined for a degenerate frame - the sphere is then treated as already absolute (the
 * synthetic test scenes pass absolute positions).
 */
export function computeCasterAttribution(
    levels: readonly { handleId: number; worldComposedMatrix: number[] }[],
    casters: readonly IVsmShadowCaster[],
    viewOriginMetres?: { x: number; y: number; z: number }
): IVsmCasterAttributionResult {
    const attribution: VsmCasterAttribution = new Map();
    const degenerateLevels = new Set<number>();
    for (const caster of casters) {
        const key = caster.object.id * 4294967296 + caster.geometry.id;
        const perLevel: VsmCasterLevelAttribution = new Map();
        const centerX = caster.worldSphere.center.x + (viewOriginMetres?.x ?? 0);
        const centerY = caster.worldSphere.center.y + (viewOriginMetres?.y ?? 0);
        const centerZ = caster.worldSphere.center.z + (viewOriginMetres?.z ?? 0);
        const absoluteCentreM = { x: centerX, y: centerY, z: centerZ };
        const radiusM = caster.worldSphere.radius;
        for (const level of levels) {
            const rect = casterPageRect(level.worldComposedMatrix, absoluteCentreM, radiusM);
            if (rect === undefined) degenerateLevels.add(level.handleId);
            // undefined (degenerate) collapses to null ("no pages"); the degenerate set
            // carries the full-invalidation requirement per level.
            perLevel.set(level.handleId, rect ?? null);
        }
        attribution.set(key, perLevel);
    }
    return { attribution, degenerateLevels };
}

/**
 * Canvas-page membership test: whether the allocated page's (canvasX, canvasY) lies inside
 * the rectangle. Page coordinates match `VsmAllocatedPage` slots 0/1.
 */
export function pageRectCoversPage(
    rect: VsmCasterPageRect,
    canvasX: number,
    canvasY: number
): boolean {
    return canvasX >= rect[0] && canvasX <= rect[2] && canvasY >= rect[1] && canvasY <= rect[3];
}
