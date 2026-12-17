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

import { VSM_LEVEL0_DIM_PAGES_XY, VSM_NEXT_FLAG_KEEP_PAGE } from "./VirtualShadowMapDefinitions";
import { type IVsmNextVirtualShadowMapData } from "./reference/VirtualShadowMapPageManagementState";
import { type Vector } from "./ue-math/Vector";
import { type IVsmShadowCaster } from "./VirtualShadowMapCasterCollect";
import { pageRectCoversPage, type VsmCasterPageRect } from "./VirtualShadowMapCasterCache";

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
        if (
            worldComposedMatrixChanged(
                state.composedMatrices.get(level.handleId),
                level.worldComposedMatrix
            )
        ) {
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

/** Clip-units spanned by one canvas page (2 clip units over the 128-page canvas row). */
const VSM_CLIP_UNITS_PER_PAGE = 2 / VSM_LEVEL0_DIM_PAGES_XY;

/**
 * Per-level outcome of the dirty-page decision ({@link decidePageDepthDrawing}).
 * `null` pages = full redraw of the level (every allocated page); an array = exactly the
 * pages that must be (re)rasterized; a missing handle has nothing to draw.
 */
export interface IVirtualShadowMapPageDepthDrawDecision {
    /** True when no level has anything to draw: the pass is skipped entirely. */
    readonly nothingToDraw: boolean;
    /** Total number of pages the drawing would rasterize (full + dirty levels). */
    readonly dirtyPageCount: number;
    /** Per handle: null = full redraw, array = dirty pages only. */
    readonly pagesToDraw: Map<number, readonly VsmAllocatedPage[] | null>;
}

/**
 * Whether the level's world-anchored composed matrix change is exactly the page-address
 * compensation of a snap pan: the non-translation rows are bit-identical, the X/Y
 * translation moved by exactly `-pageAddressOffset` canvas pages (a fixed world point's
 * canvas coordinate shifts opposite the window move, 1/64 clip units per page), and the Z
 * translation stayed within the world-translation epsilon. When this holds, every KEEP_PAGE
 * page the address advance re-anchored still covers precisely the world region its new
 * virtual address maps to, so its rasterized depth stays exact (UE UpdatePhysicalPageAddresses
 * semantics); when it fails, the matrix change is a real projection change (Z range, snap
 * anomaly) and the level must be redrawn in full.
 */
function isCompensatedPagePan(
    previous: ArrayLike<number> | undefined,
    current: ArrayLike<number>,
    offsetX: number,
    offsetY: number
): boolean {
    if (previous === undefined || previous.length !== current.length) return false;
    for (let i = 0; i < 12; ++i) {
        if (previous[i] !== current[i]) return false;
    }
    const expectedX = -offsetX * VSM_CLIP_UNITS_PER_PAGE;
    const expectedY = -offsetY * VSM_CLIP_UNITS_PER_PAGE;
    if (Math.abs(current[12] - previous[12] - expectedX) > VSM_WORLD_TRANSLATION_EPSILON) {
        return false;
    }
    if (Math.abs(current[13] - previous[13] - expectedY) > VSM_WORLD_TRANSLATION_EPSILON) {
        return false;
    }
    return Math.abs(current[14] - previous[14]) <= VSM_WORLD_TRANSLATION_EPSILON;
}

/**
 * Per-page dirty decision for a frame whose light direction and caster set are unchanged
 * (those force a full redraw before this function runs). The state's allocation snapshot
 * must already have been advanced by the same NextData address transform as the frame's
 * mirror (the caller does both in the frame-built hook), so KEEP_PAGE pages compare equal
 * after a snap pan and only new/moved allocations end up dirty.
 *
 * Per level:
 *  - matrix unchanged + no address offset: draw exactly the pages the snapshot lacks
 *    (new/moved allocations; a dropped cache entry empties the snapshot -> full level).
 *  - matrix changed and {@link isCompensatedPagePan} holds: same dirty computation - the
 *    panned window re-anchored the kept pages, whose content is still exact.
 *  - matrix changed otherwise (including a Z-range change with zero offsets, which is never
 *    a page pan): conservative full redraw of the level.
 *  - address offsets without a matrix move: the GPU location and the composed matrix
 *    disagree - conservative full redraw of the level.
 */
export function decidePageDepthDrawing(
    levels: readonly IVirtualShadowMapPageDepthCacheLevel[],
    state: IVirtualShadowMapPageDepthCacheState,
    nextData: readonly (IVsmNextVirtualShadowMapData | undefined)[] | undefined
): IVirtualShadowMapPageDepthDrawDecision {
    const pagesToDraw = new Map<number, readonly VsmAllocatedPage[] | null>();
    let dirtyPageCount = 0;
    let nothingToDraw = true;
    for (const level of levels) {
        const snapshot = state.allocations.get(level.handleId);
        const entry = nextData?.[level.handleId];
        const offsetX = entry !== undefined ? entry.pageAddressOffset[0] | 0 : 0;
        const offsetY = entry !== undefined ? entry.pageAddressOffset[1] | 0 : 0;
        const stateMatrix = state.composedMatrices.get(level.handleId);
        const matrixChanged = worldComposedMatrixChanged(stateMatrix, level.worldComposedMatrix);
        let pages: readonly VsmAllocatedPage[] | null;
        if (matrixChanged) {
            pages = isCompensatedPagePan(stateMatrix, level.worldComposedMatrix, offsetX, offsetY)
                ? computeDirtyPages(level.allocatedPages, snapshot)
                : null; // not a page pan the addresses compensate (Z range / anomaly): full
        } else if (offsetX === 0 && offsetY === 0) {
            pages = computeDirtyPages(level.allocatedPages, snapshot);
        } else {
            // Address offsets without a matching matrix move: the GPU page-space location and
            // the composed matrix disagree - the re-anchored kept pages cannot be trusted.
            pages = null;
        }
        if (pages === null) {
            pagesToDraw.set(level.handleId, null);
            dirtyPageCount += level.allocatedPages.length;
        } else if (pages.length > 0) {
            pagesToDraw.set(level.handleId, pages);
            dirtyPageCount += pages.length;
        }
        if (pages !== null && pages.length > 0) nothingToDraw = false;
        else if (pages === null && level.allocatedPages.length > 0) nothingToDraw = false;
    }
    return { nothingToDraw, dirtyPageCount, pagesToDraw };
}

/**
 * Pages of this frame's allocation the (advanced) snapshot does not contain, compared by
 * the full (canvasX, canvasY, poolX, poolY) key. Freed pages need nothing; a page whose
 * physical slot was reassigned to a new virtual address is a different key and comes out
 * dirty, so the slot's stale previous-tenant content gets cleared before drawing.
 */
function computeDirtyPages(
    pages: readonly VsmAllocatedPage[],
    snapshot: readonly VsmAllocatedPage[] | undefined
): VsmAllocatedPage[] {
    if (pages.length === 0) return [];
    if (snapshot === undefined || snapshot.length === 0) return pages.slice();
    const keys = new Set<number>();
    for (const page of snapshot) {
        keys.add(packPageKey(page));
    }
    const dirty: VsmAllocatedPage[] = [];
    for (const page of pages) {
        if (!keys.has(packPageKey(page))) dirty.push(page);
    }
    return dirty;
}

function packPageKey(page: VsmAllocatedPage): number {
    // Full 4-tuple key; ranges: canvas <= 128 (7+7 bits), pool <= 1024 (10+10 bits) - 34
    // bits total, exact in a float64 number.
    return ((page[0] * 128 + page[1]) * 1024 + page[2]) * 1024 + page[3];
}

/**
 * Whether a nextData entry keeps the level's cached pages (UE KEEP_PAGE flag). Levels
 * without the flag had their cache entry invalidated; the address advance drops them.
 */
export function nextDataKeepsPages(entry: IVsmNextVirtualShadowMapData | undefined): boolean {
    return entry !== undefined && (entry.flags & VSM_NEXT_FLAG_KEEP_PAGE) !== 0;
}

/**
 * Extra caster-driven dirty input for one level (UE static page cache, `OnPrimitiveUpdated`
 * -> per-instance page overlap): the page rectangles of the casters that changed, were
 * added, or were removed this frame, unioned over their previous and current attribution.
 * `full` marks a degenerate attribution (non-affine projection): every allocated page of
 * the level must redraw, the conservative equivalent of the pre-cache behaviour.
 */
export interface IVsmCasterDirtyInput {
    readonly rects: readonly VsmCasterPageRect[];
    readonly full: boolean;
}

/**
 * Unions the structural dirty decision (allocation diff / snap-pan machinery) with the
 * caster-driven rectangles: a page is drawn when its allocation is structurally dirty OR it
 * is covered by any changed caster's rectangle. Every other allocated page keeps its pooled
 * content - the UE static-cache property that one moving caster does not invalidate the
 * pages of the static casters around it.
 *
 * Never merges into a `null` (full redraw) level: a full redraw already draws everything.
 */
export function mergeDecisionWithCasterDirty(
    levels: readonly IVirtualShadowMapPageDepthCacheLevel[],
    decision: IVirtualShadowMapPageDepthDrawDecision,
    extraByHandle: ReadonlyMap<number, IVsmCasterDirtyInput>
): IVirtualShadowMapPageDepthDrawDecision {
    if (extraByHandle.size === 0) return decision;
    const pagesToDraw = new Map<number, readonly VsmAllocatedPage[] | null>();
    let dirtyPageCount = 0;
    let nothingToDraw = true;
    for (const level of levels) {
        const extra = extraByHandle.get(level.handleId);
        const structural = decision.pagesToDraw.get(level.handleId);
        let pages: readonly VsmAllocatedPage[] | null;
        if (extra !== undefined && extra.full) {
            // Degenerate attribution: every allocated page of the level redraws.
            pages = null;
        } else if (structural === null) {
            // The structural decision already redraws the full level; keep it.
            pages = null;
        } else {
            const merged: VsmAllocatedPage[] = structural !== undefined ? structural.slice() : [];
            if (extra !== undefined) {
                const mergedKeys = new Set<number>();
                for (const page of merged) mergedKeys.add(packPageKey(page));
                for (const page of level.allocatedPages) {
                    if (mergedKeys.has(packPageKey(page))) continue;
                    for (const rect of extra.rects) {
                        if (pageRectCoversPage(rect, page[0], page[1])) {
                            merged.push(page);
                            break;
                        }
                    }
                }
            }
            pages = merged;
        }
        if (pages === null) {
            pagesToDraw.set(level.handleId, null);
            dirtyPageCount += level.allocatedPages.length;
            if (level.allocatedPages.length > 0) nothingToDraw = false;
        } else if (pages.length > 0) {
            pagesToDraw.set(level.handleId, pages);
            dirtyPageCount += pages.length;
            nothingToDraw = false;
        }
        // An empty non-null page set draws nothing: the handle stays out of the map,
        // matching decidePageDepthDrawing's convention (buildSubmittedLevels skips it).
    }
    return { nothingToDraw, dirtyPageCount, pagesToDraw };
}
