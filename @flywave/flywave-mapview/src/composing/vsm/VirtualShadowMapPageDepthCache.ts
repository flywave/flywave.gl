/* Copyright (C) 2026 flywave contributors */

/**
 * Phase-5 page-depth cache bookkeeping: the CPU-side provenance of what the physical page
 * pool currently contains, and the predicate that lets a frame skip the page depth pass
 * entirely when nothing it would draw has changed.
 *
 * UE counterpart: `FVirtualShadowMapArrayCacheManager` keeps the cached/uncached page state
 * in GPU memory (page-table flags, per-frame KEEP_PAGE chains). The flywave pool is a
 * rasterized depth attachment cleared and redrawn by `VirtualShadowMapPageDepthPass`, so the
 * "is this page's depth still valid" knowledge lives on the CPU, expressed as the exact
 * provenance of the last full drawing:
 *   - the composed world -> shadow-UV-clip matrix per VSM id (every page of that id was
 *     rasterized with it; a changed matrix means the pages cover different world content),
 *   - the allocation snapshot (canvas page + physical pool page tuples) the drawing covered,
 *   - the UE travel direction and a caster-set signature at drawing time.
 *
 * A frame may skip the pass iff, for every level of this frame, the composed matrix is
 * unchanged and every allocated (canvas, physical) tuple was part of that provenance. The
 * skip is exact, not heuristic: the pool then still holds precisely what this frame's full
 * drawing would produce, because every input of the drawing is bit-identical.
 */

import { type Vector } from "./ue-math/Vector";
import { type IVsmShadowCaster } from "./VirtualShadowMapCasterCollect";

/** One allocated page: [canvasPageX, canvasPageY, poolPageX, poolPageY]. */
export type VsmAllocatedPage = [number, number, number, number];

/** The provenance of the pool content after one full page depth drawing. */
export interface IVirtualShadowMapPageDepthCacheState {
    /**
     * World-anchored composed world->shadowUV-clip matrix (three column-major, 16 f64s)
     * per VSM id: the band frame's camera translation cancelled, so it changes only when
     * the level's snapped centre (or its Z range) moves.
     */
    composedMatrices: Map<number, number[]>;
    /** The allocation snapshot the drawing covered (per VSM id). */
    allocations: Map<number, VsmAllocatedPage[]>;
    /** UE travel direction the drawing used. */
    lightDirection: Vector;
    /** The caster-set signature captured with the drawing. */
    casterSignature: number[];
}

/** A frame's per-level inputs the skip predicate consumes. */
export interface IVirtualShadowMapPageDepthCacheLevel {
    handleId: number;
    /** The level's index within its clipmap (the page tables address by this). */
    mipLevel: number;
    /**
     * Composed world->shadow-UV-clip matrix in the BAND frame (applied to the scene's
     * camera-relative vertices; feeds the actual drawing and the HZB sphere projection).
     */
    composedMatrix: number[];
    /**
     * The same composition in the WORLD-ANCHORED frame (applied to absolute world
     * positions): the band frame's per-frame camera translation is cancelled, so the
     * value only moves when the clipmap level's snapped centre moves (a page pan). This
     * is what the skip predicate compares.
     */
    worldComposedMatrix: number[];
    allocatedPages: readonly VsmAllocatedPage[];
}

/**
 * Camera-independent caster signature: identity and world matrix per caster entry. Shadow
 * pages are light-space, so the camera frustum is deliberately not part of it. The
 * flywave scene graph is relative-to-eye (matrixWorld translations carry
 * `-cameraWorldPosition`), so the translation column is compared WITH the camera world
 * position added back: during a camera translation of world-static casters the signature
 * stays bit-identical (the f64 `anchor - camera + camera` round trip is exact whenever
 * the subtraction is, and the residual is far below page granularity otherwise), which
 * is what lets the page-depth pass skip on sub-snap camera moves.
 */
export function buildCasterSignature(
    casters: readonly IVsmShadowCaster[],
    cameraTranslation?: { x: number; y: number; z: number }
): number[] {
    const signature: number[] = [];
    const camera =
        cameraTranslation !== undefined
            ? [cameraTranslation.x, cameraTranslation.y, cameraTranslation.z]
            : null;
    for (const caster of casters) {
        const elements = caster.object.matrixWorld.elements;
        signature.push(caster.object.id, caster.geometry.id);
        for (let i = 0; i < 16; ++i) {
            // Translation column = elements 12..14 only (15 is the homogeneous 1).
            const value =
                camera !== null && i >= 12 && i <= 14 ? elements[i] + camera[i - 12] : elements[i];
            signature.push(value);
        }
    }
    return signature;
}

/** Exact element-wise compare of two flat number sequences. */
function numberSequenceChanged(
    previous: ArrayLike<number> | undefined,
    current: ArrayLike<number>
): boolean {
    if (previous === undefined || previous.length !== current.length) return true;
    for (let i = 0; i < current.length; ++i) {
        if (previous[i] !== current[i]) return true;
    }
    return false;
}

/**
 * Tolerance for the world-anchored composed matrix's TRANSLATION elements (indices 12..14).
 * The camera's light-view Z is deliberately unsnapped (UE's Z guardband rides it), so the
 * world-frame translation drifts by ~cm per frame while the rasterized output stays put —
 * the drift cancels exactly in the matrix product but survives as ~1e-8-scale f32/f64
 * rounding of the ~1e8-magnitude ECEF-centimetre inputs. 1e-5 clip units is four orders
 * below a page pan (a snap step moves the translation by >= 0.5 clip units) and two orders
 * below one texel at the finest clipmap level, so it can never mask a real change.
 */
export const VSM_WORLD_TRANSLATION_EPSILON = 1e-5;

/** Compare with {@link VSM_WORLD_TRANSLATION_EPSILON} slack on the translation column. */
function worldComposedMatrixChanged(
    previous: ArrayLike<number> | undefined,
    current: ArrayLike<number>
): boolean {
    if (previous === undefined || previous.length !== current.length) return true;
    for (let i = 0; i < current.length; ++i) {
        const difference = previous[i] - current[i];
        if (i >= 12 ? Math.abs(difference) > VSM_WORLD_TRANSLATION_EPSILON : difference !== 0) {
            return true;
        }
    }
    return false;
}

/**
 * Whether every page of this frame's allocation was part of the state's drawing. A page
 * freed since the drawing needs nothing (the page table no longer references it); a page
 * that moved, or a newly allocated page, is not covered.
 */
export function allocationCoveredByState(
    pages: readonly VsmAllocatedPage[],
    snapshot: readonly VsmAllocatedPage[] | undefined
): boolean {
    if (pages.length === 0) return true;
    if (snapshot === undefined) return false;
    for (const page of pages) {
        let found = false;
        for (const cached of snapshot) {
            if (
                cached[0] === page[0] &&
                cached[1] === page[1] &&
                cached[2] === page[2] &&
                cached[3] === page[3]
            ) {
                found = true;
                break;
            }
        }
        if (!found) return false;
    }
    return true;
}

/**
 * The skip predicate: true iff running the page depth pass this frame would produce a pool
 * bit-identical to the one the state describes, i.e. the pass can be skipped entirely.
 */
export function canSkipPageDepthRender(
    levels: readonly IVirtualShadowMapPageDepthCacheLevel[],
    lightDirection: Vector,
    casterSignature: number[],
    state: IVirtualShadowMapPageDepthCacheState
): boolean {
    if (
        lightDirection.X !== state.lightDirection.X ||
        lightDirection.Y !== state.lightDirection.Y ||
        lightDirection.Z !== state.lightDirection.Z
    ) {
        return false;
    }
    if (numberSequenceChanged(state.casterSignature, casterSignature)) return false;
    for (const level of levels) {
        if (worldComposedMatrixChanged(
            state.composedMatrices.get(level.handleId),
            level.worldComposedMatrix
        )) {
            return false;
        }
        if (
            !allocationCoveredByState(level.allocatedPages, state.allocations.get(level.handleId))
        ) {
            return false;
        }
    }
    return true;
}
