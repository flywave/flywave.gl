/* Copyright (C) 2026 flywave contributors */

/**
 * CPU reference (float32) of the phase-6 per-page HZB, the twin of
 * `gpu/VirtualShadowMapHZBKernels.ts`:
 *   - {@link buildHzbPage}: the BuildHZBPerPage + Top reduction
 *     (VirtualShadowMapPhysicalPageManagement.usf:1741-1893). `min` is an exact operation, so
 *     the straight per-level reduction is bit-identical to the LDS tree of the normal kernels
 *     and to the serial kernel's read-back-from-lower-mip order.
 *   - {@link isCasterVisibleMaskedHzb}: the non-Nanite occlusion predicate
 *     (`IsVisibleMaskedHZB(handle, MipLevel, Rect, true, true, 0U, 0xFFFFFFFF, ...)` of
 *     VirtualShadowMapBuildPerPageDrawCommands.usf:320) with SetupPageHZBRect's page-level
 *     clamp branch (VirtualShadowMapPageOverlap.ush:228-234), IsPageVisibleHZB (.ush:243-267)
 *     and IsVisibleHZBArray (NaniteHZBCull.ush:265-270).
 */

import {
    VSM_HZB_MIP_DIMS,
    VSM_HZB_MIP_OFFSETS,
    VSM_HZB_WORDS_PER_PAGE
} from "./gpu/VirtualShadowMapHZBKernels";
import { VSM_MAX_MIP_LEVELS, VSM_PAGE_SIZE } from "./VirtualShadowMapDefinitions";
import { ShadowDecodePageTable } from "./VirtualShadowMapPageAccess";

/** One physical page's full pyramid: 5461 f32 words in the {@link VSM_HZB_MIP_OFFSETS} layout. */
export type VsmHzbPage = Float32Array;

/**
 * Reduces one physical page's 128x128 device depths into the seven-mip furthest-depth pyramid
 * (reversed depth: "furthest" = the minimum). Level k stores `VSM_HZB_MIP_DIMS[k]`^2 values.
 */
export function buildHzbPage(pageDepths: Float32Array): VsmHzbPage {
    const page = new Float32Array(VSM_HZB_WORDS_PER_PAGE);
    // Level 0: the 2x2 min of each 128x128 footprint (BuildHZBPerPage base level).
    const dim0 = VSM_HZB_MIP_DIMS[0];
    for (let y = 0; y < dim0; ++y) {
        for (let x = 0; x < dim0; ++x) {
            const sx = x * 2;
            const sy = y * 2;
            const minZ = Math.min(
                Math.min(
                    pageDepths[sy * VSM_PAGE_SIZE + sx],
                    pageDepths[sy * VSM_PAGE_SIZE + sx + 1]
                ),
                Math.min(
                    pageDepths[(sy + 1) * VSM_PAGE_SIZE + sx],
                    pageDepths[(sy + 1) * VSM_PAGE_SIZE + sx + 1]
                )
            );
            page[VSM_HZB_MIP_OFFSETS[0] + y * dim0 + x] = minZ;
        }
    }
    // Levels 1..6: the 2x2 min of the previous level (BuildHZBPerPage loop + Top kernel).
    for (let mip = 1; mip < VSM_HZB_MIP_DIMS.length; ++mip) {
        const dim = VSM_HZB_MIP_DIMS[mip];
        const prev = VSM_HZB_MIP_DIMS[mip - 1];
        const prevOffset = VSM_HZB_MIP_OFFSETS[mip - 1];
        for (let y = 0; y < dim; ++y) {
            for (let x = 0; x < dim; ++x) {
                const px = prevOffset + y * 2 * prev + x * 2;
                const minZ = Math.min(
                    Math.min(page[px], page[px + 1]),
                    Math.min(page[px + prev], page[px + prev + 1])
                );
                page[VSM_HZB_MIP_OFFSETS[mip] + y * dim + x] = minZ;
            }
        }
    }
    return page;
}

/** The accessors the occlusion predicate reads (each mirrors one GPU buffer/texture). */
export interface IHzbTestAccessors {
    /** The (current-frame) page-table word of one page of one level. */
    pageTable(vsmId: number, mipLevel: number, px: number, py: number): number;
    /** The (current-frame) page-flag word of one page of one level (flat arena). */
    pageFlags(mipLevel: number, px: number, py: number): number;
    /** The allocated page rect bounds [x0, y0, x1, y1] of one level (inclusive). */
    allocatedBounds(vsmId: number, mipLevel: number): [number, number, number, number];
    /** The previous-frame pyramid of a physical page: texel (x, y) of the 4x4 mip. */
    hzbMip4(pageId: number, x: number, y: number): number;
    /** Physical pages per pool row (segment addressing). */
    physicalPagesX: number;
}

export interface IHzbTestRequest {
    vsmId: number;
    mipLevel: number;
    /** Inclusive pixel rect in the level's virtual canvas. */
    rect: [number, number, number, number];
    /** The caster's nearest device depth. */
    nearestDepth: number;
}

/** Page-local clamp of one HZB texel coordinate into the page (.ush:257-259). */
function clampLocal(value: number, page: number, pageShift: number): number {
    return Math.min(Math.max(value - (page << pageShift), 0), 3);
}

/**
 * The occlusion predicate: true iff at least one allocated page of the rect can show the caster
 * (`Rect.Depth >= MinDepth`, inverted Z). Mirrors the ported kernel statement by statement.
 */
export function isCasterVisibleMaskedHzb(
    accessors: IHzbTestAccessors,
    request: IHzbTestRequest
): boolean {
    const { vsmId, mipLevel, rect, nearestDepth } = request;
    if (vsmId === 0xffffffff) return true; // invalid handle: always visible (.ush:278-281)

    const [px0, py0, px1, py1] = rect;
    // SetupPageHZBRect page-level clamp (.ush:228-234): HZBTexels = int4(xy, max(xy, zw)) >> 5.
    const hx0 = Math.max(0, px0) >> 5;
    const hy0 = Math.max(0, py0) >> 5;
    const hx1 = Math.max(px0, px1) >> 5;
    const hy1 = Math.max(py0, py1) >> 5;
    const pageShift = 2; // VSM_LOG2_PAGE_SIZE - 1 - HZBLevel

    // VirtualShadowMapGetPageRect (.ush:16-18).
    const ux0 = Math.max(0, px0) >> 7;
    const uy0 = Math.max(0, py0) >> 7;
    const ux1 = Math.max(px0, px1) >> 7;
    const uy1 = Math.max(py0, py1) >> 7;

    // VirtualShadowMapClipPageRect (.ush:21-27).
    const [bx0, by0, bx1, by1] = accessors.allocatedBounds(vsmId, mipLevel);
    const rx0 = Math.max(ux0, bx0);
    const ry0 = Math.max(uy0, by0);
    const rx1 = Math.min(ux1, bx1);
    const ry1 = Math.min(uy1, by1);

    for (let py = ry0; py <= ry1; ++py) {
        for (let px = rx0; px <= rx1; ++px) {
            // HZBPageFlags[PageFlagOffset] (.ush:305); unmapped pages are skipped (= occluded).
            const flag = accessors.pageFlags(mipLevel, px, py);
            if (flag === 0) continue;
            // The accessors receive LEVEL-LOCAL page coordinates; translating them to the page
            // table atlas (CalcPageTableLevelOffset) is the caller's mapping, mirroring the GPU
            // kernel that applies the same offset before its table read.
            const entry = accessors.pageTable(vsmId, mipLevel, px, py);
            const page = ShadowDecodePageTable(entry);
            if (!page.bThisLODValid) continue;
            const pageId =
                page.PhysicalAddress.y * accessors.physicalPagesX + page.PhysicalAddress.x;
            const lx0 = clampLocal(hx0, px, pageShift);
            const ly0 = clampLocal(hy0, py, pageShift);
            const lx1 = clampLocal(hx1, px, pageShift);
            const ly1 = clampLocal(hy1, py, pageShift);
            let minZ = 1;
            for (let y = ly0; y <= ly1; ++y) {
                for (let x = lx0; x <= lx1; ++x) {
                    minZ = Math.min(minZ, accessors.hzbMip4(pageId, x, y));
                }
            }
            // IsVisibleHZBArray: inverted Z (.ush:265-270).
            if (nearestDepth >= minZ) return true;
        }
    }
    return false;
}

/** Test helper: reads one word of the pyramid built by {@link buildHzbPage} at mip `mip`. */
export function hzbWord(page: VsmHzbPage, mip: number, x: number, y: number): number {
    const dim = VSM_HZB_MIP_DIMS[mip];
    return page[VSM_HZB_MIP_OFFSETS[mip] + y * dim + x];
}

/** Test helper: the flat page-flag arena index of one level (see VirtualShadowMapGpuLayout). */
export function pageFlagArenaIndexForTest(level: number, x: number, y: number): number {
    // Mirrors the runtime accumulation in the cull kernel.
    let offset = 0;
    for (let k = 0; k < level; ++k) {
        const dim = VSM_PAGE_SIZE >> k;
        offset += dim * dim;
    }
    const width = VSM_PAGE_SIZE >> level;
    return offset + y * width + x;
}

/** The number of mip levels the pyramid spans (asserted to match the layout constant). */
export function hzbMipCount(): number {
    return VSM_HZB_MIP_DIMS.length;
}

/** Guard: the pyramid word count must match the layout's page-flag arena bookkeeping domain. */
export function assertHzbInvariants(): void {
    if (VSM_MAX_MIP_LEVELS !== 8) {
        throw new Error(`VSM_MAX_MIP_LEVELS changed: ${VSM_MAX_MIP_LEVELS}`);
    }
    if (VSM_HZB_WORDS_PER_PAGE !== 5461) {
        throw new Error(`VSM_HZB_WORDS_PER_PAGE changed: ${VSM_HZB_WORDS_PER_PAGE}`);
    }
    void pageFlagArenaIndexForTest(0, 0, 0);
}
