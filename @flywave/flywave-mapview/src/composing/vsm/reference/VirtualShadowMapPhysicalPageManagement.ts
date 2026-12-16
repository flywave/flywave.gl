/* Copyright (C) 2025 flywave.gl contributors */

/**
 * CPU twin for verification only; not used at runtime.
 *
 * Line-by-line transcription of the UE 5.8.4 Virtual Shadow Map physical page management
 * compute shaders
 * (Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPhysicalPageManagement.usf)
 * plus the dirty-page-flag parts of
 * Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPageOverlap.ush.
 *
 * Parallel semantics: every kernel is executed by walking the dispatch thread index in
 * ascending order ("thread 0..N-1 runs sequentially"). Interlocked operations are modelled
 * as sequential read-modify-write. `WaveInterlockedAddScalar_` (WaveOpUtil.ush:53-60)
 * aggregates within one wave; in the sequential model each lane gets the counter value it
 * would observe in a wave-ordered execution, so emitted list indices match a valid GPU
 * serialization. Real GPU wave/lane order is unspecified; see the report for the
 * order-independent vs order-dependent outputs.
 */

import {
    INDEX_NONE,
    PHYSICAL_PAGE_LIST_AVAILABLE,
    PHYSICAL_PAGE_LIST_EMPTY,
    PHYSICAL_PAGE_LIST_LRU,
    PHYSICAL_PAGE_LIST_REQUESTED,
    VSM_DIRTY_PAGE_FLAGS_NUM_SLICES,
    VSM_EXTENDED_FLAG_ANY_INITIALIZED,
    VSM_EXTENDED_FLAG_ANY_INVALIDATED,
    VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION,
    VSM_EXTENDED_FLAG_DYNAMIC_DIRTY,
    VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED,
    VSM_EXTENDED_FLAG_FORCE_CACHED,
    VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC,
    VSM_EXTENDED_FLAG_INVALIDATE_STATIC,
    VSM_EXTENDED_FLAG_STATIC_DIRTY,
    VSM_EXTENDED_FLAG_STATIC_INITIALIZED,
    VSM_EXTENDED_FLAG_UNREFERENCED,
    VSM_EXTENDED_FLAG_VIEW_UNCACHED,
    VSM_FLAG_ALLOCATED,
    VSM_FLAG_ANY_UNCACHED,
    VSM_FLAG_AUX_MASK,
    VSM_FLAG_DETAIL_GEOMETRY,
    VSM_FLAG_DYNAMIC_UNCACHED,
    VSM_FLAG_SECONDARY_REQUEST,
    VSM_FLAG_STATIC_UNCACHED,
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_LOG2_PAGE_SIZE,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_NEXT_FLAG_KEEP_PAGE,
    VSM_PAGE_FLAGS_BITS_MASK,
    VSM_PAGE_SIZE,
    VSM_STAT_ALLOCATED_NEW,
    VSM_STAT_DYNAMIC_CACHED_PAGES,
    VSM_STAT_DYNAMIC_INVALIDATED_PAGES,
    VSM_STAT_EMPTY_PAGES,
    VSM_STAT_NUM_HZB_PAGES_BUILT,
    VSM_STAT_NUM_PAGES_TO_CLEAR,
    VSM_STAT_PREFILTERED_DISTANT_PAGES,
    VSM_STAT_REQUESTED_THIS_FRAME_PAGES,
    VSM_STAT_STATIC_CACHED_PAGES,
    VSM_STAT_STATIC_INVALIDATED_PAGES,
    VSM_STAT_WPO_CONSIDERED_PAGES
} from "../VirtualShadowMapDefinitions";
import { VirtualShadowMapHandle } from "../VirtualShadowMapPageAccess";
import { LightType_Directional } from "../VirtualShadowMapProjectionData";
import {
    type IVsmTexture2D,
    type VirtualShadowMapPageManagementState
} from "./VirtualShadowMapPageManagementState";
import {
    type Int2,
    calcLevelDimsPagesUe,
    calcPageOffset,
    calcPageTableLevelOffset,
    getPageTableTexelIndex,
    isVirtualShadowMapPageAddressValid,
    shadowEncodePageTable,
    vsmPhysicalIndexToPageAddress
} from "./VirtualShadowMapPageTableAccess";

/**
 * FVirtualShadowMapPageManagementShader::DefaultCSGroupX = 256
 * (VirtualShadowMapArray.cpp:1503-1516, injected as VSM_DEFAULT_CS_GROUP_X at
 * VirtualShadowMapShaders.h:62).
 */
export const VSM_DEFAULT_CS_GROUP_X = 256;
/** NUM_THREADS_PER_GROUP 1024 for PackAvailablePages (.usf:682). */
export const PACK_AVAILABLE_PAGES_NUM_THREADS_PER_GROUP = 1024;
/** LOG2_TILE_THREAD_GROUP_SIZE_XY 4, TILE_THREAD_GROUP_SIZE_XY 16 (.usf:814-815). */
export const VSM_LOG2_TILE_THREAD_GROUP_SIZE_XY = 4;
export const VSM_TILE_THREAD_GROUP_SIZE_XY = 1 << VSM_LOG2_TILE_THREAD_GROUP_SIZE_XY;
/**
 * LOG2_TILES_PER_PAGE_XY = VSM_LOG2_PAGE_SIZE - LOG2_TILE_SIZE_XY = 7 - 5 = 2,
 * LOG2_TILES_PER_PAGE_1D = 2 * 2 = 4, TILES_PER_PAGE_1D = 16 (.usf:825-829).
 */
export const VSM_LOG2_TILES_PER_PAGE_1D =
    2 * (VSM_LOG2_PAGE_SIZE - (VSM_LOG2_TILE_THREAD_GROUP_SIZE_XY + 1));
export const VSM_TILES_PER_PAGE_1D = 1 << VSM_LOG2_TILES_PER_PAGE_1D;
/** LOG2_TILES_PER_PAGE_XY (.usf:825). */
export const VSM_LOG2_TILES_PER_PAGE_XY = VSM_LOG2_TILES_PER_PAGE_1D >> 1;

/** WaveInterlockedAddScalar_ (.usf:76, :96, :359, :842, :1047, :1674) -> sequential atomic. */
function waveInterlockedAddScalar(
    buffer: Uint32Array | Int32Array,
    index: number,
    value: number
): number {
    const original = buffer[index];
    buffer[index] = (original + value) | 0;
    return original;
}

/**
 * PushPhysicalPageList (.usf:71-87).
 * Exported for the overflow-guard test: the guard only matters when a single list receives more
 * pushes than the pool holds, which the minimal frame flow does not reach on its own.
 */
export function pushPhysicalPageList(
    state: VirtualShadowMapPageManagementState,
    pageList: number,
    physicalPageIndex: number
): boolean {
    const pageListStart = state.getPhysicalPageListStart(pageList);
    // NOTE: Counter is the final element of the list
    const offset = waveInterlockedAddScalar(
        state.physicalPageLists,
        pageListStart + state.layout.maxPhysicalPages,
        1
    );
    // We have to guard against overflow as it will overwrite the counter and potentially into
    // other lists
    if (offset < state.layout.maxPhysicalPages) {
        state.physicalPageLists[pageListStart + offset] = physicalPageIndex;
        return true;
    }
    return false;
}

/** PopPhysicalPageList (.usf:90-105). Returns INDEX_NONE when the list is empty. */
function popPhysicalPageList(state: VirtualShadowMapPageManagementState, pageList: number): number {
    const pageListStart = state.getPhysicalPageListStart(pageList);
    waveInterlockedAddScalar(
        state.physicalPageLists,
        pageListStart + state.layout.maxPhysicalPages,
        -1
    );
    // We want the value *after* decrement in this case
    const offset = state.physicalPageLists[pageListStart + state.layout.maxPhysicalPages];
    return offset < 0 ? INDEX_NONE : state.physicalPageLists[pageListStart + offset];
}

/** Reads one page table texel (Texture2D<uint>). */
function readPageTable(
    table: Uint32Array,
    state: VirtualShadowMapPageManagementState,
    texelAddress: Int2
): number {
    return table[getPageTableTexelIndex(state.layout, texelAddress)];
}

/** Writes one page table texel (RWTexture2D<uint>). */
function writePageTable(
    table: Uint32Array,
    state: VirtualShadowMapPageManagementState,
    texelAddress: Int2,
    value: number
): void {
    table[getPageTableTexelIndex(state.layout, texelAddress)] = value >>> 0;
}

/**
 * InitPageRectBounds (.usf:116-144). Dispatch: DivideAndRoundUp(NumPageRectsToClear,
 * DefaultCSGroupX) groups (VirtualShadowMapArray.cpp:2810-2816).
 */
export function initPageRectBounds(
    state: VirtualShadowMapPageManagementState,
    numSinglePageShadowMaps: number,
    numPageRectsToClear: number
): void {
    // The X thread id maps to the range NumPageRectsToClear which is
    // (GetNumFullShadowMaps() + GetNumSinglePageShadowMaps()) * MaxMipLevels
    // this avoids clearing unused slots.
    for (let index = 0; index < numPageRectsToClear; ++index) {
        let rectOffset = index;
        // The full shadow maps are offset to a distant part of the ID range
        if (index >= numSinglePageShadowMaps * VSM_MAX_MIP_LEVELS) {
            rectOffset +=
                VSM_MAX_SINGLE_PAGE_SHADOW_MAPS * VSM_MAX_MIP_LEVELS -
                numSinglePageShadowMaps * VSM_MAX_MIP_LEVELS;
        }
        // uint4 Empty = uint4(VSM_LEVEL0_DIM_PAGES_XY, VSM_LEVEL0_DIM_PAGES_XY, 0, 0);
        state.uncachedPageRectBounds[rectOffset * 4 + 0] = VSM_LEVEL0_DIM_PAGES_XY;
        state.uncachedPageRectBounds[rectOffset * 4 + 1] = VSM_LEVEL0_DIM_PAGES_XY;
        state.uncachedPageRectBounds[rectOffset * 4 + 2] = 0;
        state.uncachedPageRectBounds[rectOffset * 4 + 3] = 0;
        state.allocatedPageRectBounds[rectOffset * 4 + 0] = VSM_LEVEL0_DIM_PAGES_XY;
        state.allocatedPageRectBounds[rectOffset * 4 + 1] = VSM_LEVEL0_DIM_PAGES_XY;
        state.allocatedPageRectBounds[rectOffset * 4 + 2] = 0;
        state.allocatedPageRectBounds[rectOffset * 4 + 3] = 0;

        // Clear the various list counters
        if (index === 0) {
            // These lists are going to start "full" before packing
            state.setPhysicalPageListCount(PHYSICAL_PAGE_LIST_LRU, state.layout.maxPhysicalPages);
            // These start empty and are added to as elements are removed from the LRU one
            state.setPhysicalPageListCount(PHYSICAL_PAGE_LIST_AVAILABLE, 0);
            state.setPhysicalPageListCount(PHYSICAL_PAGE_LIST_EMPTY, 0);
            state.setPhysicalPageListCount(PHYSICAL_PAGE_LIST_REQUESTED, 0);
        }
    }
}

/**
 * UpdatePhysicalPageAddresses (.usf:154-222). Dispatch: DivideAndRoundUp(MaxPhysicalPages,
 * DefaultCSGroupX) (VirtualShadowMapArray.cpp:2477-2485). `hasCacheData` is the
 * HAS_CACHE_DATA permutation (CacheManager->IsCacheDataAvailable()).
 */
export function updatePhysicalPageAddresses(
    state: VirtualShadowMapPageManagementState,
    hasCacheData: boolean
): void {
    const maxPhysicalPages = state.layout.maxPhysicalPages;

    for (let physicalPageIndex = 0; physicalPageIndex < maxPhysicalPages; ++physicalPageIndex) {
        if (!hasCacheData) {
            // #else branch (.usf:219-221)
            state.setMetaFlags(physicalPageIndex, 0);
            continue;
        }

        const prevFlags = state.getMetaFlags(physicalPageIndex);
        const prevMipLevel = state.getMetaMipLevel(physicalPageIndex);
        const prevPageAddress = state.getMetaPageAddress(physicalPageIndex);

        // FVSMPageOffset PrevGlobalPageOffset = FVSMPageOffset::Unpack(0u)
        let prevGlobalPageTexel: Int2 = [0, 0];
        let bKeepPage = false;
        if (prevFlags !== 0) {
            // Update virtual shadow map ID to the equivalent one this frame if present
            // NOTE: We need a range check as we only add elements to this mapping if they
            // exist this frame
            const prevVirtualShadowMapHandle = VirtualShadowMapHandle.MakeFromId(
                state.getMetaVirtualShadowMapId(physicalPageIndex)
            );
            if (
                prevVirtualShadowMapHandle.IsValid() &&
                prevVirtualShadowMapHandle.GetDataIndex() < state.nextVirtualShadowMapData.length
            ) {
                prevGlobalPageTexel = calcPageOffset(
                    state.layout,
                    prevVirtualShadowMapHandle,
                    prevMipLevel,
                    prevPageAddress
                );

                const nextData =
                    state.nextVirtualShadowMapData[prevVirtualShadowMapHandle.GetDataIndex()];

                // Check if it maps to a valid virtual shadow map for which we wish to keep data
                if ((nextData.flags & VSM_NEXT_FLAG_KEEP_PAGE) !== 0) {
                    const virtualShadowMapHandle = VirtualShadowMapHandle.MakeFromId(
                        nextData.nextVirtualShadowMapId
                    );
                    // Clipmap panning; zeroed otherwise so safe
                    const testPageAddress: Int2 = [
                        (prevPageAddress[0] + nextData.pageAddressOffset[0]) | 0,
                        (prevPageAddress[1] + nextData.pageAddressOffset[1]) | 0
                    ];
                    if (isVirtualShadowMapPageAddressValid(testPageAddress, prevMipLevel)) {
                        // Valid physical page in the cache!
                        // It may still be invalidated by flags or over-written by new requests
                        // this frame, but for now we will maintain it
                        state.setMetaVirtualShadowMapId(
                            physicalPageIndex,
                            virtualShadowMapHandle.Id
                        );
                        state.setMetaPageAddress(physicalPageIndex, testPageAddress);
                        // No changes to other fields
                        bKeepPage = true;
                    }
                }
            }
        }

        if (bKeepPage) {
            // Propogate any invalidation flags from the previous page requests to the
            // physical page
            const prevRequestFlags = state.prevPageRequestFlags
                ? readPageTable(state.prevPageRequestFlags, state, prevGlobalPageTexel)
                : 0;
            // NOTE: the invalidation bits come from the GPU cache invalidation passes, which
            // write VSM_EXTENDED_FLAG_INVALIDATE_STATIC (VirtualShadowMapCacheInvalidation.ush:97)
            // and the INVALIDATE_STATIC/DYNAMIC pair (:89-91, :155) into OutPageRequestFlags "to
            // be consumed by the next physical page update pass" (:17-18). Those passes
            // (VirtualShadowMapCacheGPUInvalidation.usf, VirtualShadowMapCacheLoadBalancer.usf)
            // are NOT ported by this twin and no ported pass writes PrevPageRequestFlags, so this
            // branch has no producer in the minimal loop. VirtualShadowMapMarkPageDirty writes a
            // different channel (the dirty-page flags, not PrevPageRequestFlags). The branch is
            // covered by the test "propagates PrevPageRequestFlags invalidation bits into the
            // physical page metadata", which seeds `prevPageRequestFlags` directly.
            const invalidationFlags = prevRequestFlags & VSM_EXTENDED_FLAG_ANY_INVALIDATED;
            if (invalidationFlags !== 0) {
                // Add them to any previous flags
                state.setMetaFlags(physicalPageIndex, prevFlags | invalidationFlags);
            }
        } else {
            // Only need to zero out flags for it to be considered invalid
            state.setMetaFlags(physicalPageIndex, 0);
        }
    }
}

/**
 * UpdatePhysicalPages (.usf:235-473). Dispatch: DivideAndRoundUp(MaxPhysicalPages,
 * DefaultCSGroupX) (VirtualShadowMapArray.cpp:3305-3311).
 */
export function updatePhysicalPages(
    state: VirtualShadowMapPageManagementState,
    hasCacheData: boolean
): void {
    const maxPhysicalPages = state.layout.maxPhysicalPages;

    for (
        let physicalPageListIndex = 0;
        physicalPageListIndex < maxPhysicalPages;
        ++physicalPageListIndex
    ) {
        let bRemovedPageFromList = false;

        // Use identity mapping by default
        let physicalPageIndex = physicalPageListIndex;

        if (hasCacheData && state.pass.bAllocateViaLRU) {
            // If available, use last frame's LRU ordering as the input here so we can maintain
            // that order
            // NOTE: These end up sorted into the PHYSICAL_PAGE_LIST_REQUESTED list at the end
            // of the frame
            const prevPageListStart = state.getPhysicalPageListStart(PHYSICAL_PAGE_LIST_REQUESTED);
            physicalPageIndex =
                state.prevPhysicalPageLists[prevPageListStart + physicalPageListIndex];
            // checkSlow(PhysicalPageIndex >= INDEX_NONE)
            // checkSlow(PhysicalPageIndex < VirtualShadowMap.MaxPhysicalPages)
            // UE relies on the previous frame's requested list being full; the twin skips the
            // thread rather than reading out of bounds if it is not (design decision).
            if (physicalPageIndex < 0 || physicalPageIndex >= maxPhysicalPages) {
                continue;
            }
        }

        // 1:1 read modify write is safe
        let nextPhysicalFlags = 0;

        if (hasCacheData) {
            const prevPhysicalFlagsIn = state.getMetaFlags(physicalPageIndex);
            const mipLevel = state.getMetaMipLevel(physicalPageIndex);

            if (prevPhysicalFlagsIn !== 0) {
                // Convenience
                const virtualShadowMapHandle = VirtualShadowMapHandle.MakeFromId(
                    state.getMetaVirtualShadowMapId(physicalPageIndex)
                );
                const pageAddress = state.getMetaPageAddress(physicalPageIndex);

                // Look up the request flags for this frame to see if this page was requested
                // again
                const globalPageOffset = calcPageOffset(
                    state.layout,
                    virtualShadowMapHandle,
                    mipLevel,
                    pageAddress
                );
                const requestFlags = readPageTable(state.pageRequestFlags, state, globalPageOffset);
                const bRequestedThisFrame = requestFlags !== 0;

                const physicalPageRequestedAge =
                    (state.pass.sceneFrameNumber -
                        state.getMetaLastRequestedSceneFrameNumber(physicalPageIndex)) |
                    0;

                // If the light is unreferenced we also allow its pages to live (unless
                // reallocated) regardless of age for now
                const projection = state.getProjectionData(virtualShadowMapHandle.Id);
                if (
                    bRequestedThisFrame ||
                    projection.unReferenced ||
                    physicalPageRequestedAge <= state.pass.maxPageAgeSinceLastRequest
                ) {
                    const prevPhysicalFlags = prevPhysicalFlagsIn;

                    // Update the mapping data for any valid cached pages so we don't lose it
                    state.setMetaVirtualShadowMapId(physicalPageIndex, virtualShadowMapHandle.Id);
                    state.setMetaPageAddress(physicalPageIndex, pageAddress);

                    if (!bRequestedThisFrame || projection.unReferenced) {
                        // If the page is unrefereced (i.e. we are not going to render to it
                        // this frame) we want to leave the physical metadata alone,
                        // *specifically* the invalidation flags...
                        // Tag the page so we can skip it in rendering-related tasks like
                        // clearing and merging
                        nextPhysicalFlags = prevPhysicalFlags | VSM_EXTENDED_FLAG_UNREFERENCED;

                        // NOTE: This should be unused during this render, but may be used by
                        // invalidation between frames/renders
                        // We only want to set ALLOCATED so that it gets picked up by
                        // invalidation, but not by any rendering this frame.
                        writePageTable(
                            state.pageFlags,
                            state,
                            globalPageOffset,
                            VSM_FLAG_ALLOCATED
                        );
                    } else {
                        let nextPageFlags = VSM_FLAG_ALLOCATED;
                        const requestAuxFlags = requestFlags & VSM_FLAG_AUX_MASK;
                        const requestDetailGeometryFlag = requestFlags & VSM_FLAG_DETAIL_GEOMETRY;

                        const bIsStaticInvalidated =
                            (prevPhysicalFlags & VSM_EXTENDED_FLAG_INVALIDATE_STATIC) !== 0;

                        const bSkipDynamicInvalidations =
                            virtualShadowMapHandle.IsSinglePage() ||
                            (requestDetailGeometryFlag === 0 &&
                                projection.forceCacheDynamicCoarse &&
                                !bIsStaticInvalidated);

                        let bKeepDeferredInvalidationFlag = false;
                        // Distant lights ignore invalidations as they are round-robin
                        // invalidated
                        if (state.pass.bDynamicPageInvalidation && !bSkipDynamicInvalidations) {
                            if ((prevPhysicalFlags & VSM_EXTENDED_FLAG_ANY_INVALIDATED) !== 0) {
                                if (
                                    (prevPhysicalFlags & VSM_EXTENDED_FLAG_INVALIDATE_STATIC) ===
                                    0
                                ) {
                                    // ONLY dynamic is invalidated, static can remain cached
                                    nextPageFlags |= VSM_FLAG_DYNAMIC_UNCACHED;
                                } else {
                                    // Invalidate both
                                    nextPageFlags |= VSM_FLAG_ANY_UNCACHED;
                                }
                            }

                            if (
                                (prevPhysicalFlags & VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION) !==
                                0
                            ) {
                                let bWithinBudget: boolean;
                                if (state.pass.deferredInvalidationBudget < 0) {
                                    bWithinBudget = true;
                                } else if (state.pass.deferredInvalidationBudget === 0) {
                                    bWithinBudget = false;
                                } else {
                                    // Atomic counter shares the tail of DirtyPageFlagsInOut, at
                                    // index MaxPhysicalPages * VSM_DIRTY_PAGE_FLAGS_NUM_SLICES.
                                    const slot = waveInterlockedAddScalar(
                                        state.dirtyPageFlags,
                                        maxPhysicalPages * VSM_DIRTY_PAGE_FLAGS_NUM_SLICES,
                                        1
                                    );
                                    bWithinBudget =
                                        slot >>> 0 < state.pass.deferredInvalidationBudget >>> 0;
                                }

                                if (bWithinBudget) {
                                    nextPageFlags |= VSM_FLAG_ANY_UNCACHED;
                                } else {
                                    bKeepDeferredInvalidationFlag = true;
                                }
                            }

                            // Always invalidate dynamic when using receiver mask, as the page
                            // may be incomplete
                            if (projection.useReceiverMask) {
                                nextPageFlags |= VSM_FLAG_DYNAMIC_UNCACHED;
                            }
                        } else {
                            bKeepDeferredInvalidationFlag =
                                (prevPhysicalFlags & VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION) !== 0;
                        }

                        let physicalPageAuxFlags = prevPhysicalFlags & VSM_FLAG_AUX_MASK;
                        if (bRequestedThisFrame) {
                            state.incStat(VSM_STAT_REQUESTED_THIS_FRAME_PAGES);
                            // Remove from LRU list and add to requested list
                            pushPhysicalPageList(
                                state,
                                PHYSICAL_PAGE_LIST_REQUESTED,
                                physicalPageIndex
                            );
                            state.setMetaLastRequestedSceneFrameNumber(
                                physicalPageIndex,
                                state.pass.sceneFrameNumber
                            );
                            bRemovedPageFromList = true;

                            // If the detail geometry flag doesn't match the cached page we
                            // treat it as a full invalidation.
                            if (requestAuxFlags !== physicalPageAuxFlags) {
                                nextPageFlags |=
                                    VSM_FLAG_STATIC_UNCACHED | VSM_FLAG_DYNAMIC_UNCACHED;
                                physicalPageAuxFlags = requestAuxFlags;
                            }

                            // Only increment the stats for pages requested this render,
                            // otherwise it gets confusing
                            if ((nextPageFlags & VSM_FLAG_STATIC_UNCACHED) !== 0) {
                                state.incStat(VSM_STAT_STATIC_INVALIDATED_PAGES);
                            } else {
                                state.incStat(VSM_STAT_STATIC_CACHED_PAGES);
                            }
                            if ((nextPageFlags & VSM_FLAG_DYNAMIC_UNCACHED) !== 0) {
                                state.incStat(VSM_STAT_DYNAMIC_INVALIDATED_PAGES);
                            } else {
                                state.incStat(VSM_STAT_DYNAMIC_CACHED_PAGES);
                            }
                        }
                        nextPageFlags |= physicalPageAuxFlags;

                        const physicalFlags = projection.unCached
                            ? VSM_EXTENDED_FLAG_VIEW_UNCACHED
                            : 0;
                        nextPhysicalFlags = nextPageFlags | physicalFlags;

                        // Maintain any previous initialized flags for this page
                        nextPhysicalFlags |= prevPhysicalFlags & VSM_EXTENDED_FLAG_ANY_INITIALIZED;

                        if (bKeepDeferredInvalidationFlag) {
                            nextPhysicalFlags |= VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION;
                        }

                        // If the page is going to be fully cached, but the
                        // VSM_EXTENDED_FLAG_FORCE_CACHED flag is on, we want to do something
                        // special here...
                        const bPageValidForRendering =
                            (nextPageFlags & VSM_FLAG_ANY_UNCACHED) !== 0;
                        if (
                            !bSkipDynamicInvalidations &&
                            (prevPhysicalFlags & VSM_EXTENDED_FLAG_FORCE_CACHED) !== 0
                        ) {
                            // NOTE: WPO can only ever be dynamic cached
                            nextPageFlags |= VSM_FLAG_DYNAMIC_UNCACHED;
                            state.incStat(VSM_STAT_WPO_CONSIDERED_PAGES);
                        }

                        // Map the page to the physical page
                        // If we later allocate over top of this page (for one requested this
                        // frame), we will zero this out again. See AllocateNewPageMappings
                        writePageTable(
                            state.pageTable,
                            state,
                            globalPageOffset,
                            shadowEncodePageTable(
                                vsmPhysicalIndexToPageAddress(state.layout, physicalPageIndex),
                                bPageValidForRendering,
                                false
                            )
                        );
                        writePageTable(state.pageFlags, state, globalPageOffset, nextPageFlags);
                    } // Unreferenced
                }
            }
        }

        // If page is invalidated/empty, remove it from the LRU list and add it to the
        // empty list
        // It will be re-added after packing to the end of the AVAILABLE list
        if (nextPhysicalFlags === 0) {
            state.incStat(VSM_STAT_EMPTY_PAGES);
            pushPhysicalPageList(state, PHYSICAL_PAGE_LIST_EMPTY, physicalPageIndex);
            bRemovedPageFromList = true;
        }

        state.setMetaFlags(physicalPageIndex, nextPhysicalFlags);

        // Write out the LRU list while maintaining order, with anything we removed marked as
        // INDEX_NONE
        state.setPhysicalPageListItem(
            PHYSICAL_PAGE_LIST_LRU,
            physicalPageListIndex,
            bRemovedPageFromList ? INDEX_NONE : physicalPageIndex
        );
    }
}

/**
 * PackAvailablePages (.usf:685-722). One 1024-thread group, dispatch (1,1,1)
 * (VirtualShadowMapArray.cpp:3330-3345).
 * ThreadGroupPrefixSum (ThreadGroupPrefixSum.ush:30-68) yields an exclusive prefix sum plus
 * the group sum; the sequential model computes the same per-thread offsets.
 */
export function packAvailablePages(state: VirtualShadowMapPageManagementState): void {
    const maxPhysicalPages = state.layout.maxPhysicalPages;
    const numThreads = PACK_AVAILABLE_PAGES_NUM_THREADS_PER_GROUP;
    let totalCount = 0;

    // Must be a uniform loop
    for (let groupStart = 0; groupStart < maxPhysicalPages; groupStart += numThreads) {
        const listIndices = new Int32Array(numThreads);
        const sumValues = new Int32Array(numThreads);
        for (let groupIndex = 0; groupIndex < numThreads; ++groupIndex) {
            const listIndex = groupStart + groupIndex;
            const physicalPageIndex =
                listIndex < maxPhysicalPages
                    ? state.getPhysicalPageListItem(PHYSICAL_PAGE_LIST_LRU, listIndex)
                    : INDEX_NONE;
            listIndices[groupIndex] = physicalPageIndex;
            // bool bListItemValid = PhysicalPageIndex != INDEX_NONE;
            sumValues[groupIndex] = physicalPageIndex !== INDEX_NONE ? 1 : 0;
        }

        // ThreadGroupPrefixSum(SumValue, GroupIndex, GroupCount)
        let runningTotal = 0;
        for (let groupIndex = 0; groupIndex < numThreads; ++groupIndex) {
            const offset = runningTotal;
            if (sumValues[groupIndex] !== 0) {
                state.setPhysicalPageListItem(
                    PHYSICAL_PAGE_LIST_AVAILABLE,
                    totalCount + offset,
                    listIndices[groupIndex]
                );
            }
            runningTotal += sumValues[groupIndex];
        }
        totalCount += runningTotal;
    }

    // Set total number
    state.setPhysicalPageListCount(PHYSICAL_PAGE_LIST_AVAILABLE, totalCount);
}

/**
 * AppendPhysicalPageLists (.usf:731-799). Copy pass dispatch:
 * DivideAndRoundUp(MaxPhysicalPages, DefaultCSGroupX); counts pass: (1,1,1)
 * (VirtualShadowMapArray.cpp:2350-2372).
 */
export function appendPhysicalPageLists(
    state: VirtualShadowMapPageManagementState,
    bAppendEmptyToAvailable: boolean,
    bUpdateCounts: boolean
): void {
    // We only need two variants currently, EMPTY->AVAILABLE and AVAILABLE->REQUESTED
    const inputList = bAppendEmptyToAvailable
        ? PHYSICAL_PAGE_LIST_EMPTY
        : PHYSICAL_PAGE_LIST_AVAILABLE;
    const outputList = bAppendEmptyToAvailable
        ? PHYSICAL_PAGE_LIST_AVAILABLE
        : PHYSICAL_PAGE_LIST_REQUESTED;

    // NOTE: This needs to maintain order!
    // It also needs to be robust against physical page pool overflows, ensuring that we never
    // "lose" any items in the final LRU list for the next frame.
    const inputCount = state.getPhysicalPageListCount(inputList);
    const outputCount = state.getPhysicalPageListCount(outputList);
    const copyCount = Math.max(
        0,
        Math.min(inputCount, state.layout.maxPhysicalPages - outputCount)
    );

    if (bUpdateCounts) {
        // Update pass (after copy pass). ThreadId == 0.
        const newOutputCount = outputCount + copyCount;
        state.setPhysicalPageListCount(outputList, newOutputCount);
        state.setPhysicalPageListCount(inputList, 0);
        // checkSlow(NewOutputCount == MaxPhysicalPages) for the AVAILABLE->REQUESTED variant
        return;
    }

    for (let threadId = 0; threadId < copyCount; ++threadId) {
        const inputItem = state.getPhysicalPageListItem(inputList, threadId);
        state.setPhysicalPageListItem(outputList, outputCount + threadId, inputItem);
    }
}

/**
 * AllocateNewPageMappings (.usf:475-541). Called per page by
 * FAllocateNewPageMappingsWorker (.usf:649-666) through the per-page dispatcher.
 */
export function allocateNewPageMappings(
    state: VirtualShadowMapPageManagementState,
    virtualShadowMapHandle: VirtualShadowMapHandle,
    globalPageOffset: Int2,
    mipLevel: number,
    pageAddress: Int2
): void {
    const requestFlags = readPageTable(state.pageRequestFlags, state, globalPageOffset);
    if (requestFlags !== 0) {
        // See if we already hooked this up to a mapped page
        const pageFlags =
            readPageTable(state.pageFlags, state, globalPageOffset) & VSM_PAGE_FLAGS_BITS_MASK;

        if (pageFlags === 0) {
            state.incStat(VSM_STAT_REQUESTED_THIS_FRAME_PAGES);

            const physicalPageIndex = popPhysicalPageList(state, PHYSICAL_PAGE_LIST_AVAILABLE);
            if (physicalPageIndex >= 0) {
                state.incStat(VSM_STAT_ALLOCATED_NEW);

                // Add back to the end of the requested list
                pushPhysicalPageList(state, PHYSICAL_PAGE_LIST_REQUESTED, physicalPageIndex);

                const physicalPageAddress = vsmPhysicalIndexToPageAddress(
                    state.layout,
                    physicalPageIndex
                );

                // FIRST, check if there's a valid page already mapped to this physical page
                // If so, we must go back and clear out its page table entry before we
                // reallocate this page
                {
                    const prevPhysicalFlags = state.getMetaFlags(physicalPageIndex);
                    if ((prevPhysicalFlags & VSM_FLAG_ALLOCATED) !== 0) {
                        const prevGlobalPageOffset = calcPageOffset(
                            state.layout,
                            VirtualShadowMapHandle.MakeFromId(
                                state.getMetaVirtualShadowMapId(physicalPageIndex)
                            ),
                            state.getMetaMipLevel(physicalPageIndex),
                            state.getMetaPageAddress(physicalPageIndex)
                        );
                        writePageTable(state.pageTable, state, prevGlobalPageOffset, 0);
                        writePageTable(state.pageFlags, state, prevGlobalPageOffset, 0);
                    }
                }

                const requestAuxFlags = requestFlags & VSM_FLAG_AUX_MASK;
                const flags =
                    VSM_FLAG_ALLOCATED |
                    VSM_FLAG_DYNAMIC_UNCACHED |
                    VSM_FLAG_STATIC_UNCACHED |
                    requestAuxFlags;

                // Mark this page as allocated and not cached (always valid for rendering)
                writePageTable(
                    state.pageTable,
                    state,
                    globalPageOffset,
                    shadowEncodePageTable(
                        physicalPageAddress,
                        true,
                        (flags & VSM_FLAG_SECONDARY_REQUEST) !== 0
                    )
                );
                writePageTable(state.pageFlags, state, globalPageOffset, flags);

                const projection = state.getProjectionData(virtualShadowMapHandle.Id);
                const physicalFlags = projection.unCached ? VSM_EXTENDED_FLAG_VIEW_UNCACHED : 0;

                // NOTE: We cannot maintain the "initialized" flags in this path because
                // initialized for dynamic pages can mean it has a copy of the static page
                // data, which is not valid for a reused page.
                state.setMetaFlags(physicalPageIndex, flags | physicalFlags);
                state.setMetaLastRequestedSceneFrameNumber(
                    physicalPageIndex,
                    state.pass.sceneFrameNumber
                );
                state.setMetaVirtualShadowMapId(physicalPageIndex, virtualShadowMapHandle.Id);
                state.setMetaMipLevel(physicalPageIndex, mipLevel);
                state.setMetaPageAddress(physicalPageIndex, pageAddress);
            } else {
                // We end up here if we're out of physical pages, this means some parts get no
                // physical backing provided.
                // Post this error condition back to the host somehow!
                // Probably want to know if we're getting close even.
            }
        }
    }
}

/** Per-page dispatch mip range (VirtualShadowMapPerPageDispatch.ush:74-99). */
export interface IPerPageMipRange {
    mipLevelStart: number;
    mipLevelEnd: number;
}

/** VirtualShadowMapPerPageDispatch.ush:74-77 GetLoopEnd. */
export function getPerPageLoopEnd(mipLevel: number): number {
    return VSM_LEVEL0_DIM_PAGES_XY >>> mipLevel;
}

/** VirtualShadowMapPerPageDispatch.ush:79-99 (mip range selection). */
export function calcPerPageMipRange(
    state: VirtualShadowMapPageManagementState,
    virtualShadowMapHandle: VirtualShadowMapHandle
): IPerPageMipRange {
    if (virtualShadowMapHandle.IsSinglePage()) {
        return { mipLevelStart: VSM_MAX_MIP_LEVELS - 1, mipLevelEnd: VSM_MAX_MIP_LEVELS };
    }
    const projectionData = state.getProjectionData(virtualShadowMapHandle.Id);
    let mipLevelEnd = VSM_MAX_MIP_LEVELS;
    if (projectionData.lightType === LightType_Directional) {
        mipLevelEnd = 1;
    }
    return { mipLevelStart: projectionData.minMipLevel, mipLevelEnd };
}

/**
 * Drives a per-page worker over every page of one virtual shadow map, single-threaded, in
 * (mip, pageY, pageX) order. This is exactly what the `bUseThreadPerId` bin does
 * (VirtualShadowMapPerPageDispatch.ush:106-119, VirtualShadowMapArray.cpp:1644-1652); the
 * other bins only change how the work is distributed, not which pages are visited. The
 * resulting order of atomic side effects is one valid GPU serialization (see the report).
 */
export function forEachPageOfVirtualShadowMap(
    state: VirtualShadowMapPageManagementState,
    virtualShadowMapHandle: VirtualShadowMapHandle,
    callback: (mipLevel: number, pageAddress: Int2, pageOffset: Int2) => void
): void {
    const range = calcPerPageMipRange(state, virtualShadowMapHandle);
    for (let mipLevel = range.mipLevelStart; mipLevel < range.mipLevelEnd; ++mipLevel) {
        const loopEndXY = getPerPageLoopEnd(mipLevel);
        for (let pageY = 0; pageY < loopEndXY; ++pageY) {
            for (let pageX = 0; pageX < loopEndXY; ++pageX) {
                const pageAddress: Int2 = [pageX, pageY];
                callback(
                    mipLevel,
                    pageAddress,
                    calcPageOffset(state.layout, virtualShadowMapHandle, mipLevel, pageAddress)
                );
            }
        }
    }
}

/** FAllocateNewPageMappingsWorker::Run (.usf:649-666) for one VSM. */
export function allocateNewPageMappingsForVirtualShadowMap(
    state: VirtualShadowMapPageManagementState,
    virtualShadowMapHandle: VirtualShadowMapHandle
): void {
    forEachPageOfVirtualShadowMap(
        state,
        virtualShadowMapHandle,
        (mipLevel, pageAddress, offset) => {
            allocateNewPageMappings(state, virtualShadowMapHandle, offset, mipLevel, pageAddress);
        }
    );
}

/** Parameters of FClearPageTableWorker (.usf:572-633). */
export interface IClearPageTableParameters {
    /** OutDestBuffer (base level); null when only mip levels are cleared. */
    dest: IVsmTexture2D | null;
    /** OutDestBufferMips_0..5 (mip levels 1..6); entries may be null. */
    destMips?: Array<IVsmTexture2D | null>;
    clearValue: number;
    sampleStride: number;
}

/**
 * ClearMip (.usf:560-568). `destMip` is the twin's mip array, whose width already equals the
 * atlas mip width (pageTableWidth >> hMipLevel).
 */
function clearMip(
    destMip: IVsmTexture2D | null,
    hMipLevel: number,
    levelOffsetX: number,
    levelOffsetY: number,
    pageCoord: Int2,
    sampleStrideLocal: number,
    mipLevel: number,
    clearValue: number
): void {
    if (destMip === null) {
        return;
    }
    // CalcLevelDimsPages (VirtualShadowMapPageAccessCommon.ush:77-80) is `uint` arithmetic: for
    // MipLevel + HMipLevel > 7 the subtraction underflows and the shift count wraps, so the bounds
    // check passes for every page coordinate (see calcLevelDimsPagesUe).
    const levelDim = calcLevelDimsPagesUe(mipLevel + hMipLevel) * sampleStrideLocal;
    const hMipOffsetX = ((levelOffsetX * sampleStrideLocal) >>> 0) >>> hMipLevel;
    const hMipOffsetY = ((levelOffsetY * sampleStrideLocal) >>> 0) >>> hMipLevel;
    if (pageCoord[0] < levelDim && pageCoord[1] < levelDim) {
        const texelX = hMipOffsetX + pageCoord[0];
        const texelY = hMipOffsetY + pageCoord[1];
        // UE writes into the mip level's own texture, so writes outside its bounds are discarded by
        // the resource. The twin must apply the same 2D bounds: a flat array would wrap a row
        // overflow into the next row instead of dropping it.
        if (texelX < destMip.width && texelY < destMip.height) {
            destMip.data[texelY * destMip.width + texelX] = clearValue;
        }
    }
}

/**
 * ClearPageTableCS (.usf:637-643 + FClearPageTableWorker .usf:572-633) for one VSM.
 * Dispatch: PER_PAGE_THREAD_GROUP_SIZE_XY^2 groups per VSM through the per-page dispatcher
 * (VirtualShadowMapArray.cpp:2691-2702, PER_PAGE_THREAD_GROUP_SIZE_XY = 8 at :1503).
 */
export function clearPageTableForVirtualShadowMap(
    state: VirtualShadowMapPageManagementState,
    virtualShadowMapHandle: VirtualShadowMapHandle,
    parameters: IClearPageTableParameters
): void {
    forEachPageOfVirtualShadowMap(state, virtualShadowMapHandle, (mipLevel, pageCoord, offset) => {
        const levelOffset = calcPageTableLevelOffset(
            state.layout,
            virtualShadowMapHandle,
            mipLevel
        );
        const texelX = offset[0];
        const texelY = offset[1];
        if (parameters.sampleStride === 2) {
            if (parameters.dest !== null) {
                const width = parameters.dest.width;
                const row0 = texelY * 2;
                const row1 = row0 + 1;
                parameters.dest.data[row0 * width + texelX * 2] = parameters.clearValue;
                parameters.dest.data[row0 * width + texelX * 2 + 1] = parameters.clearValue;
                parameters.dest.data[row1 * width + texelX * 2] = parameters.clearValue;
                parameters.dest.data[row1 * width + texelX * 2 + 1] = parameters.clearValue;
            }
            for (let hMip = 0; hMip < 6; ++hMip) {
                clearMip(
                    parameters.destMips?.[hMip] ?? null,
                    hMip + 1,
                    levelOffset.LevelTexelOffset.x,
                    levelOffset.LevelTexelOffset.y,
                    pageCoord,
                    2,
                    mipLevel,
                    parameters.clearValue
                );
            }
        } else {
            if (parameters.dest !== null) {
                parameters.dest.data[texelY * parameters.dest.width + texelX] =
                    parameters.clearValue;
            }
            for (let hMip = 0; hMip < 6; ++hMip) {
                clearMip(
                    parameters.destMips?.[hMip] ?? null,
                    hMip + 1,
                    levelOffset.LevelTexelOffset.x,
                    levelOffset.LevelTexelOffset.y,
                    pageCoord,
                    1,
                    mipLevel,
                    parameters.clearValue
                );
            }
        }
    });
}

/** EmitPageToProcess (.usf:838-849). */
function emitPageToProcess(
    state: VirtualShadowMapPageManagementState,
    argsBufferOffset: number,
    outSelectedPhysicalIndexBuffer: Int32Array,
    physicalPageIndex: number
): void {
    // Each page needs TILES_PER_PAGE_1D groups launched
    const groupCount = waveInterlockedAddScalar(
        state.initializePagesIndirectArgs,
        argsBufferOffset,
        VSM_TILES_PER_PAGE_1D
    );
    outSelectedPhysicalIndexBuffer[groupCount >>> VSM_LOG2_TILES_PER_PAGE_1D] = physicalPageIndex;
}

/** SelectPagesToInitializeCS (.usf:851-907). Dispatch DivideAndRoundUp(MaxPhysicalPages, 256). */
export function selectPagesToInitialize(state: VirtualShadowMapPageManagementState): void {
    const maxPhysicalPages = state.layout.maxPhysicalPages;
    // UE clears OutInitializePagesIndirectArgsBuffer every frame before this pass
    // (CreateAndClearIndirectDispatchArgs1D, VirtualShadowMapArray.cpp:3414). The twin models the
    // whole frame, so the wave counter restarts at 0; without this a multi-frame run would keep
    // incrementing the previous frame's count and re-emit stale list slots (found via the B1 guard:
    // a stale static slot pointed at an unallocated page with flags 0).
    state.initializePagesIndirectArgs[0] = 0;

    for (let physicalPageIndex = 0; physicalPageIndex < maxPhysicalPages; ++physicalPageIndex) {
        const metaDataFlags = state.getMetaFlags(physicalPageIndex);

        const bUnreferenced = (metaDataFlags & VSM_EXTENDED_FLAG_UNREFERENCED) !== 0;
        const bFullyCached = (metaDataFlags & VSM_FLAG_ANY_UNCACHED) === 0;
        const bForceCached = (metaDataFlags & VSM_EXTENDED_FLAG_FORCE_CACHED) !== 0;

        if ((metaDataFlags & VSM_FLAG_ALLOCATED) === 0) {
            // Page not used, we're done
        } else if (bUnreferenced || bFullyCached || bForceCached) {
            // Page fully cached or unreferenced. Leave the data alone.
        } else {
            // At least one of the pages is uncached
            let clearedFlags = 0;

            // Clear static page if needed and it is not already cleared
            if (
                (metaDataFlags & VSM_FLAG_STATIC_UNCACHED) !== 0 &&
                (metaDataFlags & VSM_EXTENDED_FLAG_VIEW_UNCACHED) === 0
            ) {
                if (
                    state.pass.bUseClearedFlags === 0 ||
                    (metaDataFlags & VSM_EXTENDED_FLAG_STATIC_INITIALIZED) === 0
                ) {
                    emitPageToProcess(
                        state,
                        0,
                        state.physicalPagesToInitialize,
                        physicalPageIndex + maxPhysicalPages
                    );
                    state.incStat(VSM_STAT_NUM_PAGES_TO_CLEAR);
                    clearedFlags |=
                        VSM_EXTENDED_FLAG_STATIC_INITIALIZED | VSM_EXTENDED_FLAG_STATIC_DIRTY;
                }
            }

            // Clear dynamic page if it is not already cleared
            // Also clear it in all cases if we're clearing the static page, as that means our
            // "initialized" data is also now out of date.
            if (
                state.pass.bUseClearedFlags === 0 ||
                (metaDataFlags & VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED) === 0 ||
                clearedFlags !== 0
            ) {
                emitPageToProcess(state, 0, state.physicalPagesToInitialize, physicalPageIndex);
                state.incStat(VSM_STAT_NUM_PAGES_TO_CLEAR);
                // NOTE: We also set DIRTY as we want to trigger anything related to this page
                // changing, i.e. HZB calculation, merging as appropriate.
                clearedFlags |=
                    VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED | VSM_EXTENDED_FLAG_DYNAMIC_DIRTY;
            }

            // Set cleared flags
            state.setMetaFlags(physicalPageIndex, metaDataFlags | clearedFlags);
        }
    }
}

/** FTileInputSetup / GetTileInputSetup (.usf:909-924). */
export interface ITileInputSetup {
    tileOffsetInPage: Int2;
    pageInputIndex: number;
}

/** GetTileInputSetup (.usf:915-924). */
export function getTileInputSetup(groupIndex: number): ITileInputSetup {
    // FTileInputSetup Result; Result.PageInputIndex = GroupIndex >> LOG2_TILES_PER_PAGE_1D;
    const pageInputIndex = groupIndex >>> VSM_LOG2_TILES_PER_PAGE_1D;
    // Each page has 1 << LOG2_TILES_PER_PAGE_XY groups (aka tiles) assigned to work on it.
    const localTileIndex = groupIndex & (VSM_TILES_PER_PAGE_1D - 1);
    const tilesPerPageXYMask = (1 << VSM_LOG2_TILES_PER_PAGE_XY) - 1;
    // wrap to 2D tile coord & figure out top-left corner for this workgroup
    return {
        pageInputIndex,
        tileOffsetInPage: [
            (localTileIndex & tilesPerPageXYMask) << (VSM_LOG2_TILE_THREAD_GROUP_SIZE_XY + 1),
            (localTileIndex >>> VSM_LOG2_TILES_PER_PAGE_XY) <<
                (VSM_LOG2_TILE_THREAD_GROUP_SIZE_XY + 1)
        ]
    };
}

/**
 * Index into the twin's physical page pool backing store. The pool is a Texture2DArray<uint>
 * whose level 0 slices are MaxPhysicalPages pages of 128x128 texels
 * (VirtualShadowMapArray.cpp:1005-1044). Physical page index -> page address uses the row
 * shift/mask, so the store is laid out [arrayIndex][pageIndex][y * VSM_PAGE_SIZE + x].
 */
export function getPhysicalPagePoolIndex(
    state: VirtualShadowMapPageManagementState,
    pixelX: number,
    pixelY: number,
    arrayIndex: number
): number {
    const pageArea = VSM_PAGE_SIZE * VSM_PAGE_SIZE;
    const pageAddressX = pixelX >>> VSM_LOG2_PAGE_SIZE;
    const pageAddressY = pixelY >>> VSM_LOG2_PAGE_SIZE;
    const pageIndex = (pageAddressY << state.layout.uniforms.PhysicalPageRowShift) + pageAddressX;
    return (
        (arrayIndex * state.layout.maxPhysicalPages + pageIndex) * pageArea +
        (pixelY & (VSM_PAGE_SIZE - 1)) * VSM_PAGE_SIZE +
        (pixelX & (VSM_PAGE_SIZE - 1))
    );
}

/**
 * InitializePhysicalPagesIndirectCS (.usf:992-1017).
 * Indirect dispatch: one 16x16 group per (page, tile) emitted by SelectPagesToInitialize; each
 * thread writes a 2x2 texel footprint with stride VSM_TILE_THREAD_GROUP_SIZE_XY, so a group
 * covers a 32x32 texel region of one page.
 */
export function initializePhysicalPagesIndirect(state: VirtualShadowMapPageManagementState): void {
    const numGroups = state.initializePagesIndirectArgs[0];
    const threadGroupSizeXY = VSM_TILE_THREAD_GROUP_SIZE_XY;
    const offsets: Array<[number, number]> = [
        [0, 0],
        [threadGroupSizeXY, 0],
        [0, threadGroupSizeXY],
        [threadGroupSizeXY, threadGroupSizeXY]
    ];

    for (let groupIndex = 0; groupIndex < numGroups; ++groupIndex) {
        const tileInputSetup = getTileInputSetup(groupIndex);
        let pageIndex = state.physicalPagesToInitialize[tileInputSetup.pageInputIndex];
        let arrayIndex = 0;
        if (pageIndex >= state.layout.maxPhysicalPages) {
            // Request to clear the static page
            pageIndex -= state.layout.maxPhysicalPages;
            arrayIndex = 1;
        }
        const physPageAddress = vsmPhysicalIndexToPageAddress(state.layout, pageIndex);

        const tileOffsetX = physPageAddress[0] * VSM_PAGE_SIZE + tileInputSetup.tileOffsetInPage[0];
        const tileOffsetY = physPageAddress[1] * VSM_PAGE_SIZE + tileInputSetup.tileOffsetInPage[1];

        if (state.physicalPagePool === null) {
            // The pool texture is not modelled; the selection output is still produced.
            continue;
        }

        const metaDataFlags = state.getMetaFlags(pageIndex);
        const bStaticCached = (metaDataFlags & VSM_FLAG_STATIC_UNCACHED) === 0;

        for (let threadY = 0; threadY < threadGroupSizeXY; ++threadY) {
            for (let threadX = 0; threadX < threadGroupSizeXY; ++threadX) {
                // const uint3 BasePos = GetTileOffset(GroupIndex, ...) + uint3(TileThreadID, 0);
                const baseX = tileOffsetX + threadX;
                const baseY = tileOffsetY + threadY;

                if (bStaticCached && (metaDataFlags & VSM_EXTENDED_FLAG_VIEW_UNCACHED) === 0) {
                    // TODO(vsm-deferred, GUARDED): static-cache copy
                    // (VirtualShadowMapPhysicalPageManagement.usf:998-1005). This branch is
                    // reachable in UE (only the dynamic slice invalidated: STATIC_UNCACHED == 0,
                    // DYNAMIC_UNCACHED == 1, see .usf:334-335) and MUST be implemented before
                    // phase 5 enables the static cache. The GPU kernel counts the same condition
                    // in a port-only stats slot. Fail loudly instead of returning a stale pool.
                    throw new Error(
                        "VSM twin: InitializePhysicalPagesIndirectCS reached the deferred " +
                            "static-cache copy branch (.usf:998-1005); implement it before " +
                            `phase 5 enables the static cache (page ${pageIndex}, ` +
                            `flags 0x${metaDataFlags.toString(16)}, arrayIndex ${arrayIndex})`
                    );
                    // checkSlow(BasePos.z == 0U) documents that only the dynamic slice can take
                    // the copy branch; the copy itself is the deferred part above.
                } else {
                    // Clear the page to zero
                    for (const [offsetX, offsetY] of offsets) {
                        state.physicalPagePool[
                            getPhysicalPagePoolIndex(
                                state,
                                baseX + offsetX,
                                baseY + offsetY,
                                arrayIndex
                            )
                        ] = 0;
                    }
                }
            }
        }
    }
}

/**
 * UpdateAndClearDirtyFlags (.usf:1580-1625), driven by
 * VirtualShadowMapPageOverlap.ush:397-464 (OutDirtyPageFlags slices) and the per-frame
 * UpdateAndClearDirtyFlagsCS pass (.usf:1627-1636, VirtualShadowMapArray.cpp:1938-1957).
 */
export function updateAndClearDirtyFlags(
    state: VirtualShadowMapPageManagementState,
    physicalPageIndex: number
): number {
    const maxPhysicalPages = state.layout.maxPhysicalPages;
    const bDynamicDirty = state.dirtyPageFlags[physicalPageIndex + 0 * maxPhysicalPages] !== 0;
    const bStaticDirty = state.dirtyPageFlags[physicalPageIndex + 1 * maxPhysicalPages] !== 0;
    const bInvalidatesDynamic =
        state.dirtyPageFlags[physicalPageIndex + 2 * maxPhysicalPages] !== 0;
    const bInvalidatesStatic = state.dirtyPageFlags[physicalPageIndex + 3 * maxPhysicalPages] !== 0;
    const bWPOAllowed = state.dirtyPageFlags[physicalPageIndex + 4 * maxPhysicalPages] !== 0;
    const bDeferredInvalidation =
        state.dirtyPageFlags[physicalPageIndex + 5 * maxPhysicalPages] !== 0;

    // Clear the dirty/invalidation flags
    state.dirtyPageFlags[physicalPageIndex + 0 * maxPhysicalPages] = 0;
    state.dirtyPageFlags[physicalPageIndex + 1 * maxPhysicalPages] = 0;
    state.dirtyPageFlags[physicalPageIndex + 2 * maxPhysicalPages] = 0;
    state.dirtyPageFlags[physicalPageIndex + 3 * maxPhysicalPages] = 0;
    state.dirtyPageFlags[physicalPageIndex + 4 * maxPhysicalPages] = 0;
    state.dirtyPageFlags[physicalPageIndex + 5 * maxPhysicalPages] = 0;

    // Collect/compress them into physical page flags
    let flags = state.getMetaFlags(physicalPageIndex);

    if (flags !== 0) {
        // In this path it means we wrote something to the page, so no longer initialized
        if (bDynamicDirty) {
            flags &= ~VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED;
            flags |= VSM_EXTENDED_FLAG_DYNAMIC_DIRTY;
        }
        if (bStaticDirty) {
            flags &= ~VSM_EXTENDED_FLAG_STATIC_INITIALIZED;
            flags |= VSM_EXTENDED_FLAG_STATIC_DIRTY;
        }

        flags |=
            (bInvalidatesDynamic ? VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC : 0) |
            (bInvalidatesStatic ? VSM_EXTENDED_FLAG_INVALIDATE_STATIC : 0) |
            (bWPOAllowed ? VSM_EXTENDED_FLAG_FORCE_CACHED : 0) |
            (bDeferredInvalidation ? VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION : 0);

        // Update the metadata on the page
        state.setMetaFlags(physicalPageIndex, flags);
    }

    return flags >>> 0;
}

/** UpdateAndClearDirtyFlagsCS (.usf:1627-1636). */
export function updateAndClearDirtyFlagsCS(state: VirtualShadowMapPageManagementState): void {
    const maxPhysicalPages = state.layout.maxPhysicalPages;
    for (let physicalPageIndex = 0; physicalPageIndex < maxPhysicalPages; ++physicalPageIndex) {
        updateAndClearDirtyFlags(state, physicalPageIndex);
    }
}

/**
 * SelectPagesForHZBAndUpdateDirtyFlagsCS (.usf:1643-1681). Dispatch
 * DivideAndRoundUp(MaxPhysicalPages, 256) (VirtualShadowMapArray.cpp:4855-4861).
 */
export function selectPagesForHZBAndUpdateDirtyFlags(
    state: VirtualShadowMapPageManagementState
): void {
    const maxPhysicalPages = state.layout.maxPhysicalPages;
    // Same per-frame clear as above (AddClearIndirectDispatchArgs1DPass, .cpp:4839: two groups of
    // four args, each [0, 1, 1, 0]); the tile-group counter and the top-reduction counter restart.
    state.pagesForHZBIndirectArgs[0] = 0;
    state.pagesForHZBIndirectArgs[4] = 0;
    for (let physicalPageIndex = 0; physicalPageIndex < maxPhysicalPages; ++physicalPageIndex) {
        const physicalPageFlags = updateAndClearDirtyFlags(state, physicalPageIndex);

        if ((physicalPageFlags & VSM_FLAG_ALLOCATED) !== 0) {
            const bStaticDirty = (physicalPageFlags & VSM_EXTENDED_FLAG_STATIC_DIRTY) !== 0;
            const bDynamicDirty = (physicalPageFlags & VSM_EXTENDED_FLAG_DYNAMIC_DIRTY) !== 0;
            const bUnreferenced = (physicalPageFlags & VSM_EXTENDED_FLAG_UNREFERENCED) !== 0;
            const bViewUncached = (physicalPageFlags & VSM_EXTENDED_FLAG_VIEW_UNCACHED) !== 0;
            const bHasSeparateDynamicHZB = state.staticHZBArrayIndex !== 0;
            const bNeedDynamicBuild = (bViewUncached || bHasSeparateDynamicHZB) && bDynamicDirty;

            // Skip it if it's not referenced; this is usually because we have already done
            // the HZB rebuild but haven't yet cleared these flags, which happens the next time
            // a page gets rendered.
            const bRebuildHZB = (bStaticDirty || bNeedDynamicBuild) && !bUnreferenced;

            if (state.pass.bForceFullHZBUpdate !== 0 || bRebuildHZB) {
                state.incStat(VSM_STAT_NUM_HZB_PAGES_BUILT);

                // Each page needs TILES_PER_PAGE_1D groups launched
                const groupCount = waveInterlockedAddScalar(
                    state.pagesForHZBIndirectArgs,
                    0,
                    VSM_TILES_PER_PAGE_1D
                );
                state.physicalPagesForHZB[groupCount >>> VSM_LOG2_TILES_PER_PAGE_1D] =
                    physicalPageIndex;

                // Each top-reduction needs only one group launched
                waveInterlockedAddScalar(state.pagesForHZBIndirectArgs, 0 + 4, 1);
            }
        }
    }
}

/**
 * SelectPagesToPostProcessCS (.usf:1027-1070) prefiltered-distant flag selection. Out of the
 * minimal scope (prefiltered distant disabled); only the flag accounting is modelled.
 *
 * TODO(vsm-deferred): the emitted page lists for the separable filter, border gather and merge
 * down passes (.usf:1044-1056) are not produced, so this kernel is not exercised by any test.
 */
export function selectPagesToPostProcess(state: VirtualShadowMapPageManagementState): void {
    const maxPhysicalPages = state.layout.maxPhysicalPages;
    for (let physicalPageIndex = 0; physicalPageIndex < maxPhysicalPages; ++physicalPageIndex) {
        const metaDataFlags = state.getMetaFlags(physicalPageIndex);
        if (
            (metaDataFlags & VSM_FLAG_ALLOCATED) !== 0 &&
            (metaDataFlags & VSM_EXTENDED_FLAG_UNREFERENCED) === 0 &&
            (metaDataFlags & VSM_FLAG_SECONDARY_REQUEST) !== 0 &&
            state.getProjectionData(state.getMetaVirtualShadowMapId(physicalPageIndex))
                .hasPrefilteredDistant
        ) {
            state.incStat(VSM_STAT_PREFILTERED_DISTANT_PAGES);
        }
    }
}
