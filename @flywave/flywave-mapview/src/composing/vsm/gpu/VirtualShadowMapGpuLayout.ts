/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Sizes and offsets of every GPU buffer the Virtual Shadow Map page management passes use.
 *
 * UE binds these resources as `Texture2D<uint>` / `RWTexture2D<uint>` / `RWStructuredBuffer` /
 * `RWBuffer`; WebGPU has no texture atomics, so the port stores the same content in flat u32
 * storage buffers indexed `y * Width + X` (the layout decision of phase 2). This module is the
 * single place that derives the element counts and offsets from the same inputs UE uses, so the
 * later kernel steps do not have to touch it again.
 *
 * UE sources (5.8.4):
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.cpp
 *       :1005-1044  physical page pool dimensions / MaxPhysicalPages
 *       :2580-2585  ProjectionData buffer (sizeof(FVirtualShadowMapProjectionShaderData) * slots)
 *       :2636-2671  page table / page flags / page request flags texture sizes and mip count
 *       :2737       page request flags (allocated without mips)
 *       :2786-2799  dirty page flags, physical page lists, page rect bounds
 *       :1170-1175  GetTotalAllocatedPhysicalPages() = 2 * MaxPhysicalPages
 *       :3414-3421  1D indirect args (3 u32) and PhysicalPagesToInitialize (2 * Max + 1)
 *       :4834-4836  PagesForHZBIndirectArgs (2 * 4 u32) and PhysicalPagesForHZB (2 * Max + 1)
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapCacheManager.cpp
 *       :1130-1132  FPhysicalPageMetaData buffer (MaxPhysicalPages * sizeof(struct))
 *   - Engine/Shaders/Shared/VirtualShadowMapDefinitions.h
 *       :147-155    FPhysicalPageMetaData field order (6 uints)
 *   - Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPhysicalPageManagement.usf
 *       :45-69      physical page list addressing (4 lists of MaxPhysicalPages + 1)
 *       :107-110    page rect bounds (uint4 per shadow map slot and mip level)
 *       :230        dirty page flags (+1 trailing deferred-invalidation budget counter)
 *
 * The CPU twin (`../reference/VirtualShadowMapPageTableAccess.ts` `createPageManagementLayout`)
 * is the reference for the page table atlas geometry; this module reuses it rather than repeating
 * the math, so the GPU and the twin cannot drift.
 */

import {
    type IVirtualShadowMapPageManagementLayout,
    createPageManagementLayout,
    VSM_PPM_STRIDE
} from "../reference/VirtualShadowMapPageTableAccess";
import {
    VSM_DIRTY_PAGE_FLAGS_NUM_SLICES,
    VSM_LOG2_PAGE_SIZE,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_PAGE_SIZE,
    VSM_PSD_STRIDE,
    VSM_STAT_NUM
} from "../VirtualShadowMapDefinitions";

/** Inputs that determine the buffer sizes. Defaults match the UE minimal scope. */
export interface IVirtualShadowMapGpuLayoutOptions {
    /** r.Shadow.Virtual.MaxPhysicalPages (VirtualShadowMapArray.cpp:1016). */
    maxPhysicalPages: number;
    /**
     * Physical page pool texture width in texels
     * (FVirtualShadowMapCacheManager::GetPhysicalMaxWidth(), VirtualShadowMapArray.cpp:1008-1011).
     */
    physicalPoolTextureWidth?: number;
    /**
     * Number of page table blocks that fit in one atlas row
     * (VirtualShadowMapArray.cpp:2639-2642; UE uses GetMax2DTextureDimension() / 2 = 8192 / 128).
     * Tests lower it so the atlas does not have to be production sized.
     */
    pageTableEntriesPerRow?: number;
    /** Number of full (clipmap) shadow maps (VirtualShadowMapArray.cpp:2636-2646). */
    numFullShadowMaps?: number;
    /**
     * Number of VSM ids the persistent buffers cover
     * (GetNumShadowMapSlots(), VirtualShadowMapArray.cpp:1004-1102). Defaults to
     * `VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + numFullShadowMaps`.
     */
    numShadowMapSlots?: number;
}

/**
 * `FVirtualShadowMapArray::MaxPageAreaDiagnosticSlots`
 * (Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.h:542).
 */
const VSM_MAX_PAGE_AREA_DIAGNOSTIC_SLOTS = 32;

/**
 * PORT-ONLY stats slots appended after UE's named stats and diagnostic area. They are loud markers
 * for the two deferred branches of step T1a-3 (not UE statistics), so they live at the end and every
 * UE slot keeps its index:
 *   - VSM_GPU_STAT_DEFERRED_STATIC_CACHE_COPY: InitializePhysicalPagesIndirectCS reached the
 *     static-cache copy branch (VirtualShadowMapPhysicalPageManagement.usf:998-1005), which must be
 *     implemented before phase 5 enables the static cache.
 *   - VSM_GPU_STAT_DEFERRED_RECEIVER_MASK: GenerateHierarchicalPageFlags reached the receiver-mask
 *     hierarchy (VirtualShadowMapPageManagement.usf:238-262), out of the minimal scope.
 */
export const VSM_GPU_STAT_DEFERRED_STATIC_CACHE_COPY =
    VSM_STAT_NUM + 2 * VSM_MAX_PAGE_AREA_DIAGNOSTIC_SLOTS;
export const VSM_GPU_STAT_DEFERRED_RECEIVER_MASK = VSM_GPU_STAT_DEFERRED_STATIC_CACHE_COPY + 1;
/** Element count of the stats buffer including the two port-only guard slots (92). */
export const VSM_GPU_STATS_ELEMENT_COUNT = VSM_GPU_STAT_DEFERRED_RECEIVER_MASK + 1;

/** One page flag mip level inside the arena. */
export interface IVirtualShadowMapGpuMipLayout {
    /** Mip level (0 = base page table resolution). */
    level: number;
    /** Mip width in texels (pageTableWidth >> level). */
    width: number;
    /** Mip height in texels (pageTableHeight >> level). */
    height: number;
    /** First element of this mip inside the page flag arena. */
    offset: number;
}

/**
 * Every GPU buffer element count plus the addressing values the kernels need.
 *
 * All buffers are `array<u32>` or `array<i32>` storage buffers; `..ElementCount` is the number of
 * 32-bit elements (not bytes), matching `StorageBufferAttribute(count, 1, Ctor)`.
 */
export interface IVirtualShadowMapGpuLayout {
    /** The twin's page table layout, reused verbatim (pageTableWidth/Height, uniforms, ...). */
    pageManagement: IVirtualShadowMapPageManagementLayout;
    /** VirtualShadowMap.MaxPhysicalPages after rounding to the pool row width. */
    maxPhysicalPages: number;
    numFullShadowMaps: number;
    numShadowMapSlots: number;

    /** Page table atlas width in texels (`NumPageTablesEntriesPerRow * 128`). */
    pageTableWidth: number;
    /** Page table atlas height in texels (`NumPageTableRows * 192`). */
    pageTableHeight: number;

    /** OutPageTable / PrevPageTable element count. */
    pageTableElementCount: number;
    /** PageRequestFlags / PrevPageRequestFlags element count (no mips, .cpp:2737). */
    pageRequestFlagsElementCount: number;
    /** OutPageFlags mip 0 followed by the 6 mip levels (one arena buffer). */
    pageFlagsMips: IVirtualShadowMapGpuMipLayout[];
    /** Total element count of the page flag arena (base + 6 mips). */
    pageFlagsArenaElementCount: number;

    /** FPhysicalPageMetaData stride in u32 elements (6, VirtualShadowMapDefinitions.h:147-155). */
    pageMetaStride: number;
    /** OutPhysicalPageMetaData / PhysicalPageMetaData element count. */
    pageMetaElementCount: number;

    /** Elements per physical page list, including the trailing counter (= Max + 1). */
    physicalPageListStride: number;
    /** Number of physical page lists (4, .usf:37-44). */
    physicalPageListCount: number;
    /** OutPhysicalPageLists / PrevPhysicalPageLists element count. */
    pageListsElementCount: number;

    /** DirtyPageFlags element count: MaxPhysicalPages * 6 + 1 budget counter (.cpp:2786-2788). */
    dirtyPageFlagsElementCount: number;

    /**
     * Number of page rect slots: `(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + NumFullShadowMaps) *
     * MaxMipLevels` (VirtualShadowMapArray.cpp:2796-2799). UE rounds the allocation up to a power
     * of two; the twin (and therefore this layout) uses the exact required count.
     */
    pageRectSlotCount: number;
    /** Elements per page rect buffer (uint4 per slot). */
    pageRectElementCount: number;

    /** Bytes per FVirtualShadowMapProjectionShaderData (368). */
    projectionDataStrideBytes: number;
    /** OutProjectionData element count (u32), .cpp:2580-2585. */
    projectionDataElementCount: number;

    /** NextVirtualShadowMapData element count (4 u32 per entry), .cpp:905-914. */
    nextMapElementCount: number;
    /** VirtualShadowMapIds SRV element count, FPerPageShaderDispatcher (per-page dispatch). */
    vsmIdsElementCount: number;
    /** Stats buffer element count (VSM_STAT_NUM + 2 * MaxPageAreaDiagnosticSlots), .cpp:2636. */
    statsElementCount: number;
    /** OutInitializePagesIndirectArgsBuffer element count (1D dispatch args, .cpp:3414). */
    initArgsElementCount: number;
    /** OutPagesForHZBIndirectArgsBuffer element count (2 * 4 args, .cpp:4834). */
    hzbArgsElementCount: number;
    /** OutPhysicalPagesToInitialize element count (2 * Max + 1, .cpp:3421). */
    pagesToInitElementCount: number;
    /** OutPhysicalPagesForHZB element count (2 * Max + 1, .cpp:4836). */
    pagesForHZBElementCount: number;
    /** Phase-6 per-page HZB pyramid words (MaxPhysicalPages * 5461). */
    hzbElementCount: number;
    /** CPU-uploaded HZB occlusion-test request words (4096 * 8). */
    hzbCullRequestsElementCount: number;
    /** HZB occlusion-test result words (4096). */
    hzbCullResultsElementCount: number;
    /**
     * OutPhysicalPagePool element count if it is modelled as a u32 storage buffer.
     * (Production replaces it with depth attachments in phase 3; see the report.)
     */
    pagePoolElementCount: number;

    /** u32 elements per page: 128 * 128. */
    pageArea: number;
}

/** Integer division rounding down (`FMath::DivideAndRoundDown`). */
function divideAndRoundDown(value: number, divisor: number): number {
    return Math.floor(value / divisor);
}

/**
 * Derives every buffer size from the same inputs as UE
 * (VirtualShadowMapArray.cpp:1005-1044, :2636-2671, :2786-2799).
 */
export function createVirtualShadowMapGpuLayout(
    options: IVirtualShadowMapGpuLayoutOptions
): IVirtualShadowMapGpuLayout {
    const numFullShadowMaps = options.numFullShadowMaps ?? 1;
    const pageManagement = createPageManagementLayout({
        maxPhysicalPages: options.maxPhysicalPages,
        physicalPoolTextureWidth: options.physicalPoolTextureWidth,
        pageTableEntriesPerRow: options.pageTableEntriesPerRow,
        numFullShadowMaps
    });
    const maxPhysicalPages = pageManagement.maxPhysicalPages;
    const pageTableWidth = pageManagement.pageTableWidth;
    const pageTableHeight = pageManagement.pageTableHeight;

    // OutPageFlagsMips_0..5 are the six mip levels above the base (ClearMip, .usf:560-568).
    // The arena keeps them back to back: offset[h] = sum of (W >> i) * (H >> i) for i < h.
    // NumMips = VSM_LOG2_PAGE_SIZE + SampleStride / 2 (VirtualShadowMapArray.cpp:2649-2651);
    // for the page flags (SampleStride 1) that is 7 mip levels: the base plus the six
    // OutPageFlagsMips_0..5 targets. The page *table* page levels (0..7) are a different axis.
    const pageFlagsMipLevels = VSM_LOG2_PAGE_SIZE;
    const pageFlagsMips: IVirtualShadowMapGpuMipLayout[] = [];
    let pageFlagsArenaElementCount = 0;
    for (let level = 0; level < pageFlagsMipLevels; ++level) {
        const width = Math.max(1, pageTableWidth >> level);
        const height = Math.max(1, pageTableHeight >> level);
        pageFlagsMips.push({ level, width, height, offset: pageFlagsArenaElementCount });
        pageFlagsArenaElementCount += width * height;
    }

    const pageRectSlotCount =
        (VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + numFullShadowMaps) * VSM_MAX_MIP_LEVELS;
    const numShadowMapSlots =
        options.numShadowMapSlots ?? VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + numFullShadowMaps;
    const pageArea = VSM_PAGE_SIZE * VSM_PAGE_SIZE;
    const totalAllocatedPhysicalPages = 2 * maxPhysicalPages;

    return {
        pageManagement,
        maxPhysicalPages,
        numFullShadowMaps,
        numShadowMapSlots,

        pageTableWidth,
        pageTableHeight,

        pageTableElementCount: pageTableWidth * pageTableHeight,
        pageRequestFlagsElementCount: pageTableWidth * pageTableHeight,
        pageFlagsMips,
        pageFlagsArenaElementCount,

        pageMetaStride: VSM_PPM_STRIDE,
        pageMetaElementCount: maxPhysicalPages * VSM_PPM_STRIDE,

        physicalPageListStride: maxPhysicalPages + 1,
        physicalPageListCount: 4,
        pageListsElementCount: 4 * (maxPhysicalPages + 1),

        dirtyPageFlagsElementCount: maxPhysicalPages * VSM_DIRTY_PAGE_FLAGS_NUM_SLICES + 1,

        pageRectSlotCount,
        pageRectElementCount: pageRectSlotCount * 4,

        projectionDataStrideBytes: VSM_PSD_STRIDE,
        projectionDataElementCount: numShadowMapSlots * divideAndRoundDown(VSM_PSD_STRIDE, 4),

        nextMapElementCount: numShadowMapSlots * 4,
        vsmIdsElementCount: numShadowMapSlots,
        // Shadow.Virtual.StatsBuffer: VSM_STAT_NUM + MaxPageAreaDiagnosticSlots * 2
        // (VirtualShadowMapArray.cpp:2636, MaxPageAreaDiagnosticSlots = 32 at .h:542) = 26 + 64,
        // plus the two port-only deferred-branch guard slots appended at the end (see above).
        statsElementCount: VSM_GPU_STATS_ELEMENT_COUNT,
        initArgsElementCount: 3,
        hzbArgsElementCount: 2 * 4,
        pagesToInitElementCount: totalAllocatedPhysicalPages + 1,
        pagesForHZBElementCount: totalAllocatedPhysicalPages + 1,
        pagePoolElementCount: totalAllocatedPhysicalPages * pageArea,
        // Phase-6 per-page HZB pyramid (VirtualShadowMapHZBKernels.ts): 7 mips
        // (64..1 texels per page) = 5461 u32 words per physical page.
        hzbElementCount: maxPhysicalPages * 5461,
        // CPU-uploaded occlusion-test requests (8 words each) and the per-request result word.
        hzbCullRequestsElementCount: 4096 * 8,
        hzbCullResultsElementCount: 4096,

        pageArea
    };
}

/** Page flag arena element index for one texel of mip `level` (.usf:560-568 ClearMip). */
export function pageFlagsArenaIndex(
    layout: IVirtualShadowMapGpuLayout,
    level: number,
    x: number,
    y: number
): number {
    const mip = layout.pageFlagsMips[level];
    return mip.offset + y * mip.width + x;
}

/** Flat texel index of the page table / page request flags buffers (`y * W + x`). */
export function pageTableElementIndex(
    layout: IVirtualShadowMapGpuLayout,
    x: number,
    y: number
): number {
    return y * layout.pageTableWidth + x;
}

/** u32 element index of one field of a projection data entry. */
export function projectionDataElementIndex(
    layout: IVirtualShadowMapGpuLayout,
    virtualShadowMapId: number,
    byteOffset: number
): number {
    return (
        virtualShadowMapId * (layout.projectionDataStrideBytes / 4) +
        divideAndRoundDown(byteOffset, 4)
    );
}

/**
 * Number of dispatch groups for the page rect / physical page count loops
 * (VirtualShadowMapArray.cpp:2810-2816 with DefaultCSGroupX = 256, :1503-1516).
 */
export function divideAndRoundUp(value: number, divisor: number): number {
    return Math.floor((value + divisor - 1) / divisor);
}
