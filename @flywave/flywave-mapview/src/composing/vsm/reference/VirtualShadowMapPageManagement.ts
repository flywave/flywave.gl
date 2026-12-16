/* Copyright (C) 2025 flywave.gl contributors */

/**
 * CPU twin for verification only; not used at runtime.
 *
 * Line-by-line transcription of the UE 5.8.4 Virtual Shadow Map page management kernels that
 * live in
 *   Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPageManagement.usf
 * (GenerateHierarchicalPageFlags, PropagateMappedMips), plus:
 *   - the dirty page flag encoding from
 *     Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPageOverlap.ush:397-464
 *   - the C++ pass order of FVirtualShadowMapArray::BeginMarkPages / BuildPageAllocations /
 *     PostRender (Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/
 *     VirtualShadowMapArray.cpp:2516-2900, :3227-3552, :1934-2160)
 *
 * All interlocked operations are modelled sequentially (see the physical page management
 * module for the parallel-semantics notes).
 */

import {
    VSM_FLAG_ANY_UNCACHED,
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_MAX_MIP_LEVELS,
    VSM_PAGE_FLAGS_BITS_MASK
} from "../VirtualShadowMapDefinitions";
import { VirtualShadowMapHandle } from "../VirtualShadowMapPageAccess";
import { LightType_Directional } from "../VirtualShadowMapProjectionData";
import {
    type IVsmTexture2D,
    type VirtualShadowMapPageManagementState
} from "./VirtualShadowMapPageManagementState";
import {
    type Int2,
    calcPageOffset,
    getPageTableTexelIndex,
    isVirtualShadowMapPageAddressValid,
    shadowDecodePageTable,
    shadowEncodePageTableMip,
    vsmPhysicalPageAddressToIndex
} from "./VirtualShadowMapPageTableAccess";
import {
    allocateNewPageMappingsForVirtualShadowMap,
    appendPhysicalPageLists,
    clearPageTableForVirtualShadowMap,
    initializePhysicalPagesIndirect,
    initPageRectBounds,
    packAvailablePages,
    selectPagesToInitialize,
    updateAndClearDirtyFlagsCS,
    updatePhysicalPageAddresses,
    updatePhysicalPages
} from "./VirtualShadowMapPhysicalPageManagement";

/** Reads one page table texel (Texture2D<uint>). */
function readPageTableTexel(
    state: VirtualShadowMapPageManagementState,
    table: Uint32Array,
    texelAddress: Int2
): number {
    return table[getPageTableTexelIndex(state.layout, texelAddress)];
}

/** Writes one page table texel (RWTexture2D<uint>). */
function writePageTableTexel(
    state: VirtualShadowMapPageManagementState,
    table: Uint32Array,
    texelAddress: Int2,
    value: number
): void {
    table[getPageTableTexelIndex(state.layout, texelAddress)] = value >>> 0;
}

/** InterlockedMin on a uint texel of the rect bounds buffer. */
function interlockedMin(target: Int32Array, index: number, value: number): void {
    if (value < target[index]) {
        target[index] = value;
    }
}

/** InterlockedMax on a uint texel of the rect bounds buffer. */
function interlockedMax(target: Int32Array, index: number, value: number): void {
    if (value > target[index]) {
        target[index] = value;
    }
}

/**
 * ProcessMipLevel (VirtualShadowMapPageManagement.usf:97-106). Returns true when the value was
 * already the flag for this H-mip, meaning whoever wrote it continues up the hierarchy.
 */
export function processMipLevel(
    outPageFlagMip: IVsmTexture2D,
    flag: number,
    pageOffset: Int2,
    hMipLevel: number
): boolean {
    // shift to the appropriate mip level
    const mipTexelX = pageOffset[0] >>> hMipLevel;
    const mipTexelY = pageOffset[1] >>> hMipLevel;
    const index = mipTexelY * outPageFlagMip.width + mipTexelX;

    const previousValue = outPageFlagMip.data[index];
    outPageFlagMip.data[index] = (previousValue | flag) >>> 0;
    // If this was already the value for this HMip, then whoever did that will continue up the
    // hierarchy.
    return previousValue === flag;
}

/**
 * GenerateHierarchicalPageFlags (VirtualShadowMapPageManagement.usf:162-264). Dispatch:
 * DivideAndRoundUp(MaxPhysicalPages, DefaultCSGroupX) (VirtualShadowMapArray.cpp:3383-3393).
 */
export function generateHierarchicalPageFlags(state: VirtualShadowMapPageManagementState): void {
    const maxPhysicalPages = state.layout.maxPhysicalPages;

    for (let threadId = 0; threadId < maxPhysicalPages; ++threadId) {
        const metaDataFlags = state.getMetaFlags(threadId);

        if (metaDataFlags === 0) {
            continue;
        }

        // Use the group ID to ensure the compiler knows it is scalar / uniform
        const virtualShadowMapHandle = VirtualShadowMapHandle.MakeFromId(
            state.getMetaVirtualShadowMapId(threadId)
        );
        const globalPageTableEntryIndex = calcPageOffset(
            state.layout,
            virtualShadowMapHandle,
            state.getMetaMipLevel(threadId),
            state.getMetaPageAddress(threadId)
        );

        const flag =
            readPageTableTexel(state, state.pageFlags, globalPageTableEntryIndex) &
            VSM_PAGE_FLAGS_BITS_MASK;
        if (flag !== 0) {
            let mipLevel = state.getMetaMipLevel(threadId);
            const pageAddress = state.getMetaPageAddress(threadId);
            // No hierarchy to propagate to for single-page pages.
            if (virtualShadowMapHandle.IsSinglePage()) {
                // Note: we need to set the page rect bounds for the last mip level, since that
                // is the only one that is valid, logically, for a single-page VSM.
                mipLevel = VSM_MAX_MIP_LEVELS - 1;
            }

            // Compute the min/max rect of active pages
            const pageBoundIndex = virtualShadowMapHandle.Id * VSM_MAX_MIP_LEVELS + mipLevel;
            interlockedMin(state.allocatedPageRectBounds, pageBoundIndex * 4 + 0, pageAddress[0]);
            interlockedMin(state.allocatedPageRectBounds, pageBoundIndex * 4 + 1, pageAddress[1]);
            interlockedMax(state.allocatedPageRectBounds, pageBoundIndex * 4 + 2, pageAddress[0]);
            interlockedMax(state.allocatedPageRectBounds, pageBoundIndex * 4 + 3, pageAddress[1]);

            // Only add to the rendering page rect bounds if there is anything uncached
            if ((flag & VSM_FLAG_ANY_UNCACHED) !== 0) {
                interlockedMin(
                    state.uncachedPageRectBounds,
                    pageBoundIndex * 4 + 0,
                    pageAddress[0]
                );
                interlockedMin(
                    state.uncachedPageRectBounds,
                    pageBoundIndex * 4 + 1,
                    pageAddress[1]
                );
                interlockedMax(
                    state.uncachedPageRectBounds,
                    pageBoundIndex * 4 + 2,
                    pageAddress[0]
                );
                interlockedMax(
                    state.uncachedPageRectBounds,
                    pageBoundIndex * 4 + 3,
                    pageAddress[1]
                );
            }

            // No hierarchy to propagate to for single-page pages.
            if (virtualShadowMapHandle.IsSinglePage()) {
                continue;
            }

            // Loop over H flag levels, this builds a mip pyramid over _each_ mip level in the
            // page table; the 0-th level in this hierarchy is the page table mip level itself.
            const maxHLevel = VSM_MAX_MIP_LEVELS - mipLevel;

            // Manually unrolled to work with "array" of textures,
            // NOTE: returns when done!
            let bDone = false;
            for (let level = 0; level < 6; ++level) {
                if (level < maxHLevel && !bDone) {
                    bDone = processMipLevel(
                        state.pageFlagMips[level],
                        flag,
                        globalPageTableEntryIndex,
                        level + 1
                    );
                }
            }

            // TODO(vsm-deferred, GUARDED): receiver-mask hierarchy
            // (ProjectionData.bUseReceiverMask, VirtualShadowMapPageManagement.usf:238-262).
            // The receiver-mask buffers are not modelled yet, so the twin cannot execute this
            // branch; it must be implemented before T1a-3's receiver-mask follow-up. Fail loudly
            // instead of silently returning a result that UE would not produce (the GPU kernel
            // increments a port-only stats slot on the same condition).
            if (state.getProjectionData(virtualShadowMapHandle.Id).useReceiverMask) {
                throw new Error(
                    "VSM twin: GenerateHierarchicalPageFlags reached the deferred receiver-mask " +
                        "hierarchy (ProjectionData.bUseReceiverMask, req. r.Shadow.Virtual." +
                        "UseReceiverMaskDirectional); implement it before relying on this path"
                );
            }
        }
    }
}

/**
 * FMappedMipPropagator::Run (VirtualShadowMapPageManagement.usf:271-385).
 * Only the level-0 page coordinates are visited (GetLoopEnd(0) == 128).
 */
export function propagateMappedMips(
    state: VirtualShadowMapPageManagementState,
    virtualShadowMapHandle: VirtualShadowMapHandle
): void {
    if (virtualShadowMapHandle.IsSinglePage()) {
        return;
    }

    const projectionData = state.getProjectionData(virtualShadowMapHandle.Id);

    if (projectionData.lightType === LightType_Directional) {
        const loopEndXY = VSM_LEVEL0_DIM_PAGES_XY;
        for (let pageY = 0; pageY < loopEndXY; ++pageY) {
            for (let pageX = 0; pageX < loopEndXY; ++pageX) {
                const level0Page: Int2 = [pageX, pageY];
                // Directional lights propagate pages to their coarser/larger clipmap levels
                // (and only use mip0 pages).
                // Each clipmap level is a separate VSM, so we gather any mapped coarser pages
                // as necessary and write only our own page output.
                // There's also technically a race similar to below with other threads writing
                // the PT data we are reading, but it's still deterministic as long as we only
                // look at pages with "bThisLODValid".

                const page0Offset = calcPageOffset(
                    state.layout,
                    virtualShadowMapHandle,
                    0,
                    level0Page
                );
                const page0 = shadowDecodePageTable(
                    readPageTableTexel(state, state.pageTable, page0Offset)
                );

                if (!page0.thisLODValid) {
                    const offsetScale = VSM_LEVEL0_DIM_PAGES_XY >> 2;
                    const basePage: Int2 = [
                        level0Page[0] - offsetScale * projectionData.clipmapCornerRelativeOffset[0],
                        level0Page[1] - offsetScale * projectionData.clipmapCornerRelativeOffset[1]
                    ];

                    // Search for first mapped page past this one
                    const remainingLevels = projectionData.clipmapLevelCountRemaining;
                    for (let clipmapOffset = 1; clipmapOffset < remainingLevels; ++clipmapOffset) {
                        const clipmapLevelHandle = virtualShadowMapHandle.MakeOffset(clipmapOffset);
                        const levelProjectionData = state.getProjectionData(clipmapLevelHandle.Id);
                        const levelOffsetX =
                            offsetScale * levelProjectionData.clipmapCornerRelativeOffset[0];
                        const levelOffsetY =
                            offsetScale * levelProjectionData.clipmapCornerRelativeOffset[1];

                        const levelPage: Int2 = [
                            (basePage[0] + (levelOffsetX << clipmapOffset)) >> clipmapOffset,
                            (basePage[1] + (levelOffsetY << clipmapOffset)) >> clipmapOffset
                        ];
                        if (isVirtualShadowMapPageAddressValid(levelPage, 0)) {
                            const levelPageOffset = calcPageOffset(
                                state.layout,
                                clipmapLevelHandle,
                                0,
                                levelPage
                            );
                            const page = shadowDecodePageTable(
                                readPageTableTexel(state, state.pageTable, levelPageOffset)
                            );
                            if (page.thisLODValid) {
                                writePageTableTexel(
                                    state,
                                    state.pageTable,
                                    page0Offset,
                                    shadowEncodePageTableMip(page.physicalAddress, clipmapOffset)
                                );
                                break;
                            }
                        } else {
                            // TODO: We're off the edge... can this ever even happen in
                            // practice given the construction?
                        }
                    }
                }
            }
        }
    } else {
        // Local lights propagate pages to their coarser mips.
        // VirtualShadowMapPageManagement.usf:339: int MinLevel = Setup.MipLevelStart;
        // FPerPageDispatchSetup sets MipLevelStart from ProjectionData.MinMipLevel
        // (VirtualShadowMapPerPageDispatch.ush:65, :90) and GetLoopEnd shifts by that level
        // (:74-77), so the loop origin and extent move with the light's min mip.
        const minLevel = projectionData.minMipLevel;
        const loopEndXY = VSM_LEVEL0_DIM_PAGES_XY >> minLevel;
        for (let pageY = 0; pageY < loopEndXY; ++pageY) {
            for (let pageX = 0; pageX < loopEndXY; ++pageX) {
                const minLevelPage: Int2 = [pageX, pageY];

                let mappedPageLevel = -1;
                let mappedPhysicalAddress: Int2 = [0, 0];

                for (let level = VSM_MAX_MIP_LEVELS - 1; level >= minLevel; --level) {
                    const levelDelta = level - minLevel;
                    const vPage: Int2 = [
                        minLevelPage[0] >> levelDelta,
                        minLevelPage[1] >> levelDelta
                    ];
                    const pageOffset = calcPageOffset(
                        state.layout,
                        virtualShadowMapHandle,
                        level,
                        vPage
                    );
                    const page = shadowDecodePageTable(
                        readPageTableTexel(state, state.pageTable, pageOffset)
                    );

                    if (page.thisLODValid) {
                        // This page is mapped, so leave it alone and propagate downwards
                        mappedPageLevel = level;
                        mappedPhysicalAddress = page.physicalAddress;
                    } else if (mappedPageLevel >= 0) {
                        // This page is not mapped; replace it with our suitably offset parent
                        // mapped page
                        // Ensure only one thread writes each value to avoid races, but we read
                        // on all threads as the broadcast.
                        // Note that this can race with the other threads reading this value,
                        // but since bThisLODValid will always be false on these updated pages
                        // the values will be ignored. As long as the writes to the page table
                        // are atomic (currently a single DWORD), this is safe.
                        if (
                            vPage[0] << levelDelta === minLevelPage[0] &&
                            vPage[1] << levelDelta === minLevelPage[1]
                        ) {
                            const mipOffset = mappedPageLevel - level;
                            writePageTableTexel(
                                state,
                                state.pageTable,
                                pageOffset,
                                shadowEncodePageTableMip(mappedPhysicalAddress, mipOffset)
                            );
                        }
                    }
                }
            }
        }
    }
}

/** VSM_MARK_PAGE_DIRTY_FLAG_* (VirtualShadowMapPageOverlap.ush:398-403). */
export const VSM_MARK_PAGE_DIRTY_FLAG_DYNAMIC = 1;
export const VSM_MARK_PAGE_DIRTY_FLAG_STATIC = 2;
export const VSM_MARK_PAGE_DIRTY_FLAG_INVALIDATE_DYNAMIC = 4;
export const VSM_MARK_PAGE_DIRTY_FLAG_INVALIDATE_STATIC = 8;
export const VSM_MARK_PAGE_DIRTY_FLAG_WPO_ALLOWED = 16;
export const VSM_MARK_PAGE_DIRTY_FLAG_INVALIDATE_LOD_DELTA = 32;

/** VirtualShadowMapGetMarkPageDirtyFlags (VirtualShadowMapPageOverlap.ush:405-426). */
export function virtualShadowMapGetMarkPageDirtyFlags(
    bCacheAsStatic: boolean,
    bInvalidatePage: boolean,
    bWPOAllowed: boolean,
    bInvalidateLODDelta: boolean
): number {
    let flags = bCacheAsStatic ? VSM_MARK_PAGE_DIRTY_FLAG_STATIC : VSM_MARK_PAGE_DIRTY_FLAG_DYNAMIC;
    if (bInvalidatePage) {
        flags |= bCacheAsStatic
            ? VSM_MARK_PAGE_DIRTY_FLAG_INVALIDATE_STATIC
            : VSM_MARK_PAGE_DIRTY_FLAG_INVALIDATE_DYNAMIC;
    } else if (bWPOAllowed) {
        flags |= VSM_MARK_PAGE_DIRTY_FLAG_WPO_ALLOWED;
    }
    if (bInvalidateLODDelta) {
        // Additive bit: independent of the must-respect invalidate path; budget-gated
        // downstream.
        flags |= VSM_MARK_PAGE_DIRTY_FLAG_INVALIDATE_LOD_DELTA;
    }
    return flags;
}

/**
 * VirtualShadowMapMarkPageDirty (VirtualShadowMapPageOverlap.ush:428-464).
 * Writes the Shadow.Virtual.DirtyPageFlags slices that UpdateAndClearDirtyFlags consumes.
 */
export function virtualShadowMapMarkPageDirty(
    state: VirtualShadowMapPageManagementState,
    pageFlagOffset: Int2,
    markPageDirtyFlags: number
): boolean {
    const physicalPage = shadowDecodePageTable(
        readPageTableTexel(state, state.pageTable, pageFlagOffset)
    );
    if (physicalPage.thisLODValid) {
        // Mark the page dirty so we regenerate HZB, etc.
        const physicalPageIndex = vsmPhysicalPageAddressToIndex(
            state.layout,
            physicalPage.physicalAddress
        );
        const maxPhysicalPages = state.layout.maxPhysicalPages;
        if (markPageDirtyFlags & VSM_MARK_PAGE_DIRTY_FLAG_DYNAMIC) {
            state.dirtyPageFlags[physicalPageIndex] = 1;
        }
        if (markPageDirtyFlags & VSM_MARK_PAGE_DIRTY_FLAG_STATIC) {
            state.dirtyPageFlags[maxPhysicalPages * 1 + physicalPageIndex] = 1;
        }
        if (markPageDirtyFlags & VSM_MARK_PAGE_DIRTY_FLAG_INVALIDATE_DYNAMIC) {
            state.dirtyPageFlags[maxPhysicalPages * 2 + physicalPageIndex] = 1;
        }
        if (markPageDirtyFlags & VSM_MARK_PAGE_DIRTY_FLAG_INVALIDATE_STATIC) {
            state.dirtyPageFlags[maxPhysicalPages * 3 + physicalPageIndex] = 1;
        }
        if (markPageDirtyFlags & VSM_MARK_PAGE_DIRTY_FLAG_WPO_ALLOWED) {
            state.dirtyPageFlags[maxPhysicalPages * 4 + physicalPageIndex] = 1;
        }
        if (markPageDirtyFlags & VSM_MARK_PAGE_DIRTY_FLAG_INVALIDATE_LOD_DELTA) {
            state.dirtyPageFlags[maxPhysicalPages * 5 + physicalPageIndex] = 1;
        }
        return true;
    }
    return false;
}

/**
 * FVirtualShadowMapArray::BeginMarkPages (VirtualShadowMapArray.cpp:2516-2900), restricted to
 * the passes in scope:
 *   - clear PageTable and PageFlags (base + 6 mips, :2939-2943)
 *   - clear PageRequestFlags (ClearPageTable stride 1, clear value 0) for every VSM
 *   - InitPageRectBounds (:2796-2816)
 * The page marking passes themselves (VirtualShadowMapPageMarking.usf) are out of scope; the
 * caller seeds PageRequestFlags between beginMarkPages and buildPageAllocations.
 *
 * TODO(vsm-deferred): page marking (VirtualShadowMapPageMarking.usf), receiver mask clearing
 * for the local-light layout (:2740-2776) and the Nanite visualization slice clear.
 */
export function beginMarkPages(
    state: VirtualShadowMapPageManagementState,
    virtualShadowMapIds: readonly number[]
): void {
    // AddClearPageTableUAVPass(PageTableRDG, 0u) / AddClearPageTableUAVPass(PageFlagsRDG, 0u).
    // UE clears those through the per-page dispatcher over every VSM in the bins; the twin
    // clears the whole atlas, which covers the same texels for the ids it models.
    state.pageTable.fill(0);
    state.pageFlags.fill(0);
    for (const mip of state.pageFlagMips) {
        mip.data.fill(0);
    }

    for (const virtualShadowMapId of virtualShadowMapIds) {
        clearPageTableForVirtualShadowMap(
            state,
            VirtualShadowMapHandle.MakeFromId(virtualShadowMapId),
            {
                dest: {
                    data: state.pageRequestFlags,
                    width: state.layout.pageTableWidth,
                    height: state.layout.pageTableHeight
                },
                clearValue: 0,
                sampleStride: 1
            }
        );
    }

    const numSinglePageShadowMaps = state.numSinglePageShadowMaps;
    const numPageRectsToClear =
        (state.numFullShadowMaps + numSinglePageShadowMaps) * VSM_MAX_MIP_LEVELS;
    initPageRectBounds(state, numSinglePageShadowMaps, numPageRectsToClear);
}

/**
 * FVirtualShadowMapArray::BuildPageAllocations (VirtualShadowMapArray.cpp:3227-3552).
 * Order: UpdatePhysicalPages, PackAvailablePages, Append(EMPTY->AVAILABLE),
 * AllocateNewPageMappings, GenerateHierarchicalPageFlags, PropagateMappedMips,
 * SelectPagesToInitialize, InitializePhysicalPagesIndirect, Append(AVAILABLE->REQUESTED).
 *
 * TODO(vsm-deferred): passes outside the minimal scope are not issued here:
 *   - PropagateFilterableRequestsCS (prefiltered distant, :3244-3260)
 *   - SelectPagesToPostProcessCS / MergeStaticPhysicalPagesIndirectCS (static cache merge,
 *     :1971-2005) and the filterable page post process chain (:2027-2150)
 *   - the HZB build passes driven by SelectPagesForHZBAndUpdateDirtyFlags (the selection kernel
 *     is ported in the physical page module, the HZB reduce kernels are not)
 */
export function buildPageAllocations(
    state: VirtualShadowMapPageManagementState,
    virtualShadowMapIds: readonly number[],
    hasCacheData: boolean
): void {
    // Update cached or newly invalidated pages with respect to the new requests
    updatePhysicalPages(state, hasCacheData);

    // Pack the LRU list (single 1024-thread group)
    packAvailablePages(state);

    // Add any newly empty pages to the list of available pages to allocate
    // We add them at the end so that they take priority over any pages with valid cached data
    appendPhysicalPageLists(state, true, false);
    appendPhysicalPageLists(state, true, true);

    for (const virtualShadowMapId of virtualShadowMapIds) {
        allocateNewPageMappingsForVirtualShadowMap(
            state,
            VirtualShadowMapHandle.MakeFromId(virtualShadowMapId)
        );
    }

    generateHierarchicalPageFlags(state);

    // NOTE: We could skip this (in shader) for shadow maps that only have 1 mip (ex. clipmaps)
    if (state.numFullShadowMaps > 0) {
        for (const virtualShadowMapId of virtualShadowMapIds) {
            propagateMappedMips(state, VirtualShadowMapHandle.MakeFromId(virtualShadowMapId));
        }
    }

    selectPagesToInitialize(state);
    initializePhysicalPagesIndirect(state);

    // Put any remaining available pages back into the sorted list for next frame
    appendPhysicalPageLists(state, false, false);
    appendPhysicalPageLists(state, false, true);
}

/**
 * UpdatePhysicalPageAddresses (VirtualShadowMapArray.cpp:2400-2488). Runs before
 * BeginMarkPages in ShadowSceneRenderer.cpp:794-898.
 */
export function updatePhysicalPageAddressesPass(
    state: VirtualShadowMapPageManagementState,
    hasCacheData: boolean
): void {
    updatePhysicalPageAddresses(state, hasCacheData);
}

/**
 * FVirtualShadowMapArray::PostRender (VirtualShadowMapArray.cpp:1934-1957) restricted to
 * UpdateAndClearDirtyFlags.
 */
export function postRender(state: VirtualShadowMapPageManagementState): void {
    updateAndClearDirtyFlagsCS(state);
}

/** Copies the live buffers into the "previous frame" slots, as the cache manager does. */
export function snapshotFrameToPrevious(state: VirtualShadowMapPageManagementState): void {
    state.prevPageRequestFlags = new Uint32Array(state.pageRequestFlags);
    state.snapshotListsToPrevious();
}
