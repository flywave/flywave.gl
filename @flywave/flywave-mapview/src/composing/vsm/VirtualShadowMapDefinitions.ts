/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Virtual Shadow Map (VSM) shared constants.
 *
 * Ported line-by-line from Unreal Engine 5.8.4:
 *   - Engine/Shaders/Shared/VirtualShadowMapDefinitions.h          (all #defines, GetMipLevelLocal,
 *                                                                   EVSMStatSection)
 *   - Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPageAccessCommon.ush
 *                                                                   (page flag / extended flag macros)
 *   - Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPhysicalPageManagement.usf
 *                                                                   (PHYSICAL_PAGE_LIST_* macros)
 *   - Engine/Source/Runtime/Core/Public/CoreTypes.h                (INDEX_NONE)
 *
 * Conventions:
 *   - Export names are the UE macro names verbatim so that a shader line can be matched to a TS
 *     line by name alone. Do not rename them.
 *   - The `u`/`U` literal suffixes of HLSL/C++ have no TS equivalent and are dropped; the values
 *     are identical.
 *   - JS bitwise operators produce signed int32. Any value that uses bit 31 (the page table
 *     encoding does) is therefore normalized with `>>> 0` at the point where a UE `uint` value is
 *     produced, so that the exported constant carries the unsigned mathematical value UE has.
 *     This is a representation decision only (TS has no unsigned 32-bit type); the bit pattern is
 *     unchanged.
 */

// ---------------------------------------------------------------------------------------------
// VirtualShadowMapDefinitions.h
// ---------------------------------------------------------------------------------------------

// Page size is 128x128
export const VSM_LOG2_PAGE_SIZE = 7;
export const VSM_PAGE_SIZE = 1 << VSM_LOG2_PAGE_SIZE;
export const VSM_PAGE_SIZE_MASK = VSM_PAGE_SIZE - 1;

// Page table size is 128x128 (total 16k)
export const VSM_LOG2_LEVEL0_DIM_PAGES_XY = 7;
export const VSM_LEVEL0_DIM_PAGES_XY = 1 << VSM_LOG2_LEVEL0_DIM_PAGES_XY;
export const VSM_MAX_MIP_LEVELS = VSM_LOG2_LEVEL0_DIM_PAGES_XY + 1;
export const VSM_VIRTUAL_MAX_RESOLUTION_XY = VSM_LEVEL0_DIM_PAGES_XY * VSM_PAGE_SIZE;
export const VSM_RASTER_WINDOW_PAGES = 4;

// Number of per-page slices in Shadow.Virtual.DirtyPageFlags.
export const VSM_DIRTY_PAGE_FLAGS_NUM_SLICES = 6;

// 1x border for bilinear filtering
export const VSM_PREFILTERED_DISTANT_BORDER_SIZE = 1;
export const VSM_PREFILTERED_DISTANT_PAGE_SIZE =
    VSM_PAGE_SIZE + 2 * VSM_PREFILTERED_DISTANT_BORDER_SIZE;

// receiver mask is 8x8
export const VSM_LOG2_RECEIVER_MASK_SIZE = 3;
export const VSM_RECEIVER_MASK_SIZE = 1 << VSM_LOG2_RECEIVER_MASK_SIZE;
export const VSM_RECEIVER_MASK_MASK = VSM_RECEIVER_MASK_SIZE - 1;
export const VSM_RECEIVER_MASK_SUBMASK = VSM_RECEIVER_MASK_MASK >> 1;

// Page table layout in a 2D texture (array, probably or atlas perhaps) base level, with space for
// mips next to it
export const VSM_PAGE_TABLE_TEX2D_SIZE_X = VSM_LEVEL0_DIM_PAGES_XY;
export const VSM_PAGE_TABLE_TEX2D_SIZE_Y = VSM_LEVEL0_DIM_PAGES_XY + VSM_LEVEL0_DIM_PAGES_XY / 2;

// Visualization modes (VirtualShadowMapDefinitions.h:40-52)
export const VIRTUAL_SHADOW_MAP_VISUALIZE_NONE = 0;
export const VIRTUAL_SHADOW_MAP_VISUALIZE_SHADOW_FACTOR = 1 << 0;
export const VIRTUAL_SHADOW_MAP_VISUALIZE_CLIPMAP_OR_MIP = 1 << 1;
export const VIRTUAL_SHADOW_MAP_VISUALIZE_VIRTUAL_PAGE = 1 << 2;
export const VIRTUAL_SHADOW_MAP_VISUALIZE_CACHED_PAGE = 1 << 3;
export const VIRTUAL_SHADOW_MAP_VISUALIZE_SMRT_RAY_COUNT = 1 << 4;
export const VIRTUAL_SHADOW_MAP_VISUALIZE_CLIPMAP_VIRTUAL_SPACE = 1 << 5;
export const VIRTUAL_SHADOW_MAP_VISUALIZE_GENERAL_DEBUG = 1 << 6;
export const VIRTUAL_SHADOW_MAP_VISUALIZE_DIRTY_PAGE = 1 << 7;
export const VIRTUAL_SHADOW_MAP_VISUALIZE_GPU_INVALIDATED_PAGE = 1 << 8;
export const VIRTUAL_SHADOW_MAP_VISUALIZE_MERGED_PAGE = 1 << 9;
export const VIRTUAL_SHADOW_MAP_VISUALIZE_NANITE_OVERDRAW = 1 << 10;
export const VIRTUAL_SHADOW_MAP_VISUALIZE_SHADOW_CASTERS = 1 << 11;

// Bias used to store negative clip levels in less than 32 bits
export const VSM_PACKED_CLIP_LEVEL_BIAS = 1024;

// Projection-data flags (VirtualShadowMapDefinitions.h:57-64)
export const VSM_PROJ_FLAG_CURRENT_DISTANT_LIGHT = 1 << 0;
// Used to indicate that the light is uncached and should only render to dynamic pages
export const VSM_PROJ_FLAG_UNCACHED = 1 << 1;
// Used to indicate that the light is not referenced/rendered to this render
export const VSM_PROJ_FLAG_UNREFERENCED = 1 << 2;
// Used to indicate that the clip level is a coarse level
export const VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL = 1 << 3;
// Used to indicate that this is a "first-person" shadow
export const VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW = 1 << 4;
// Used to enable receiver masks on this light
export const VSM_PROJ_FLAG_USE_RECEIVER_MASK = 1 << 5;
// Used to prevent invalidations of dynamic coarse pages, that is pages NOT marked with detail
// geometry.
export const VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE = 1 << 6;
// Allocate and update a filterable shadow representation
export const VSM_PROJ_FLAG_HAS_PREFILTERED_DISTANT = 1 << 7;

// Hard limit for max distant lights supported 8k for now - we may revise later. We need to keep
// them in a fixed range for now to make allocation easy and minimize overhead for indexing.
export const VSM_MAX_SINGLE_PAGE_SHADOW_MAPS = 1024 * 8;

export const VSM_INVALIDATION_PAYLOAD_FLAG_NONE = 0;
export const VSM_INVALIDATION_PAYLOAD_FLAG_FORCE_STATIC = 1 << 0;
// 8 bit flags, 24 bit VSM ID
export const VSM_INVALIDATION_PAYLOAD_FLAG_BITS = 8;

// Stats indices (VirtualShadowMapDefinitions.h:75-101)
export const VSM_STAT_REQUESTED_THIS_FRAME_PAGES = 0;
export const VSM_STAT_STATIC_CACHED_PAGES = 1;
export const VSM_STAT_STATIC_INVALIDATED_PAGES = 2;
export const VSM_STAT_DYNAMIC_CACHED_PAGES = 3;
export const VSM_STAT_DYNAMIC_INVALIDATED_PAGES = 4;
export const VSM_STAT_EMPTY_PAGES = 5;
export const VSM_STAT_NON_NANITE_INSTANCES_TOTAL = 6;
export const VSM_STAT_NON_NANITE_INSTANCES_DRAWN = 7;
export const VSM_STAT_NON_NANITE_INSTANCES_HZB_CULLED = 8;
export const VSM_STAT_NON_NANITE_INSTANCES_PAGE_MASK_CULLED = 9;
export const VSM_STAT_NON_NANITE_INSTANCES_EMPTY_RECT_CULLED = 10;
export const VSM_STAT_NON_NANITE_INSTANCES_FRUSTUM_CULLED = 11;
export const VSM_STAT_NUM_PAGES_TO_MERGE = 12;
export const VSM_STAT_NUM_PAGES_TO_CLEAR = 13;
export const VSM_STAT_NUM_HZB_PAGES_BUILT = 14;
export const VSM_STAT_ALLOCATED_NEW = 15;
export const VSM_STAT_NANITE_CLUSTERS_HW = 16;
export const VSM_STAT_NANITE_CLUSTERS_SW = 17;
export const VSM_STAT_NANITE_TRIANGLES = 18;
export const VSM_STAT_NANITE_INSTANCES_MAIN = 19;
export const VSM_STAT_NANITE_INSTANCES_POST = 20;
export const VSM_STAT_WPO_CONSIDERED_PAGES = 21;
export const VSM_STAT_OVERFLOW_FLAGS = 22;
export const VSM_STAT_PREFILTERED_DISTANT_PAGES = 23;
export const VSM_STAT_TMP_2 = 24;
export const VSM_STAT_TMP_3 = 25;
export const VSM_STAT_NUM = 26;

export const VSM_STAT_OVERFLOW_FLAG_MARKING_JOB_QUEUE = 1 << 0;
export const VSM_STAT_OVERFLOW_FLAG_OPP_MAX_LIGHTS = 1 << 1;
export const VSM_STAT_OVERFLOW_FLAG_PAGE_POOL = 1 << 2;
export const VSM_STAT_OVERFLOW_FLAG_VISIBLE_INSTANCES = 1 << 3;
export const VSM_STAT_OVERFLOW_FLAG_NUM = 4;

export const VSM_STATUS_MSG_PAGE_MANAGEMENT = 0;
export const VSM_STATUS_MSG_OVERFLOW = 1;

// Projection Shader Data
export const VSM_PSD_STRIDE = 16 * 23;

// Nanite Performance Feedback
export const VSM_NPF_HEADER_TOTAL_HW_CLUSTERS = 0;
export const VSM_NPF_HEADER_TOTAL_SW_CLUSTERS = 1;
export const VSM_NPF_SIZEOF_HEADER = 2;
export const VSM_NPF_ENTRY_HW_CLUSTERS = 0;
export const VSM_NPF_ENTRY_SW_CLUSTERS = 1;
export const VSM_NPF_SIZEOF_ENTRY = 2;

// Throttle Buffer
export const VSM_TB_HEADER_TOTAL_HW_CLUSTERS = 0;
export const VSM_TB_HEADER_TOTAL_SW_CLUSTERS = 1;
export const VSM_TB_HEADER_MAX_HW_CLUSTERS = 2;
export const VSM_TB_HEADER_MAX_SW_CLUSTERS = 3;
export const VSM_TB_HEADER_TOTAL_THROTTLE = 4;
export const VSM_TB_SIZEOF_HEADER = 5;
export const VSM_TB_ENTRY_HW_CLUSTERS = 0;
export const VSM_TB_ENTRY_SW_CLUSTERS = 1;
export const VSM_TB_ENTRY_THROTTLE = 2;
export const VSM_TB_SIZEOF_ENTRY = 3;

// Next data
export const VSM_NEXT_FLAG_KEEP_PAGE = 1 << 0;
export const VSM_NEXT_FLAG_ID_VALID = 1 << 1;

/**
 * VirtualShadowMapDefinitions.h:178-196
 *
 * ExtraBias must >= 0
 *
 * The whole expression is HLSL `float` arithmetic, so it is simulated operation by operation in
 * float32 (left to right, as written). `log2` is the HLSL intrinsic: the CPU reference value used
 * here is `fround(Math.log2(x))`; the GPU's hardware approximation may differ by 1 ulp from that,
 * which this CPU-side simulation cannot model.
 *
 * Note: the HLSL `uint(max(floor(MipLevelFloat), 0.0f))` conversion is the truncating float->uint
 * cast; since the value is already clamped to >= 0 and floored, truncation is a no-op.
 */
export function GetMipLevelLocal(
    footprint: number,
    mipMode: number,
    shadowMapResolutionLodBias: number,
    globalResolutionLodBias: number,
    extraBias = 0.0
): number {
    let mipLevelFloat = Math.fround(
        Math.fround(Math.log2(Math.fround(footprint))) + Math.fround(shadowMapResolutionLodBias)
    );
    mipLevelFloat = Math.fround(mipLevelFloat + Math.fround(globalResolutionLodBias));
    mipLevelFloat = Math.fround(mipLevelFloat + Math.fround(extraBias));
    let mipLevel = Math.trunc(Math.max(Math.floor(mipLevelFloat), 0.0));
    mipLevel = Math.min(mipLevel, VSM_MAX_MIP_LEVELS - 1);

    if (mipMode === 1) {
        // Even mips
        mipLevel &= ~1;
    } else if (mipMode === 2) {
        // Odd mips
        mipLevel |= 1;
    }

    return mipLevel >>> 0;
}

/**
 * VirtualShadowMapDefinitions.h:198-213
 *
 * `EVSMStatSection::Type`; kept as a namespace-like object with the same member names.
 */
export const EVSMStatSection = {
    None: 0,
    Basic: 1 << 0,

    PhysicalPages: 1 << 1,
    NonNanite: 1 << 2,
    Clusters: 1 << 3,

    MAX: 1 << 4,

    All: (1 << 4) - 1
} as const;

// ---------------------------------------------------------------------------------------------
// VirtualShadowMapPageAccessCommon.ush - page flags
// ---------------------------------------------------------------------------------------------

// NOTE: These page flags are combined hierarchically using bitwise *OR*, so plan/negate them
// appropriately
// Marks pages that are allocated
export const VSM_FLAG_ALLOCATED = 1 << 0;
// Marks pages whose dynamic pages are uncached
export const VSM_FLAG_DYNAMIC_UNCACHED = 1 << 1;
// Marks pages whose static pages are uncached
export const VSM_FLAG_STATIC_UNCACHED = 1 << 2;
// Marks pages that are _not_ coarse (i.e., "normal" pages) that should include all geometry and
// conversely to mark geometry that is "detail geometry" and which can skip rendering to coarse
// pages
export const VSM_FLAG_DETAIL_GEOMETRY = 1 << 3;
// Marks page requested by primary visiblitity (pixels / froxels)
export const VSM_FLAG_PRIMARY_REQUEST = 1 << 4;
// Marks page that is requested by secondary visiblitity - that is prefiltered distant because it is
// the prefiltered fallback to some primary requested page
export const VSM_FLAG_SECONDARY_REQUEST = 1 << 5;

// If the total bit count needs to change be sure it doesn't overlow the page flags for all Hmips
export const VSM_PAGE_FLAGS_BITS_PER_HMIP = 6;
export const VSM_PAGE_FLAGS_BITS_MASK = (1 << VSM_PAGE_FLAGS_BITS_PER_HMIP) - 1;

// Convenience
export const VSM_FLAG_ANY_UNCACHED = VSM_FLAG_DYNAMIC_UNCACHED | VSM_FLAG_STATIC_UNCACHED;
export const VSM_FLAG_AUX_MASK =
    VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_PRIMARY_REQUEST | VSM_FLAG_SECONDARY_REQUEST;
// Testing (see TestPageFlagMask)
// Flags in this subset are tested non-exclusively (pass if any in the mask is set in the flags)
export const VSM_FLAG_TEST_ANY_MASK = VSM_FLAG_ANY_UNCACHED | VSM_FLAG_ALLOCATED;
// Flags in this subset are tested exclusively (pass if all in mask are set in flags)
export const VSM_FLAG_TEST_ALL_MASK =
    VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_PRIMARY_REQUEST | VSM_FLAG_SECONDARY_REQUEST;

// Stored in the physical meta data flags and must be higher than the VSM_*_FLAG
// These are *NOT* valid to be used with hierarchical flag lookups!

// Set whenever a dynamic page has been initialized; i.e. it is cleared, or has just a copy of the
// static data
export const VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED = 1 << 6;
// Set whenever a static page has been initialized; i.e. it is cleared with no data in it
export const VSM_EXTENDED_FLAG_STATIC_INITIALIZED = 1 << 7;
// Set whenever a static page has something new written into it
export const VSM_EXTENDED_FLAG_DYNAMIC_DIRTY = 1 << 8;
// Set whenever a static page has something new written into it
export const VSM_EXTENDED_FLAG_STATIC_DIRTY = 1 << 9;
// The next time this page is rendered, clear the dynamic portion and re-render
export const VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC = 1 << 10;
// The next time this page is rendered, clear the static portion and re-render
export const VSM_EXTENDED_FLAG_INVALIDATE_STATIC = 1 << 11;
// Propogated from the NaniteView for convenience; allows skipping separate static/dynamic
// rendering and associated merge
export const VSM_EXTENDED_FLAG_VIEW_UNCACHED = 1 << 12;
// Set on physical pages that are unreferenced in the current render pass/frame. We can keep these
// alive and cached if space permits but otherwise ignore them.
export const VSM_EXTENDED_FLAG_UNREFERENCED = 1 << 13;
// A bit messy, but this flag forces a page to be considered cached even if an UNCACHED flag is set.
// This is currently used so that we still consider these pages during rendering/instance cull
// (generally for WPO disable/enable purposes) but will not actually clear, draw, or merge them this
// frame.
export const VSM_EXTENDED_FLAG_FORCE_CACHED = 1 << 14;
// Pages marked as deferred invalidation are invalidated in UpdatePhysicalPages usin a per-frame
// budget (r.Shadow.Virtual.DeferredInvalidationBudget). The flag is not cleared until processed.
export const VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION = 1 << 15;

export const VSM_EXTENDED_FLAG_ANY_INITIALIZED =
    VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED | VSM_EXTENDED_FLAG_STATIC_INITIALIZED;
export const VSM_EXTENDED_FLAG_ANY_DIRTY =
    VSM_EXTENDED_FLAG_DYNAMIC_DIRTY | VSM_EXTENDED_FLAG_STATIC_DIRTY;
export const VSM_EXTENDED_FLAG_ANY_INVALIDATED =
    VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC | VSM_EXTENDED_FLAG_INVALIDATE_STATIC;

// Page table entry flags (VirtualShadowMapPageAccessCommon.ush:256-259)
export const VSM_PHYSICAL_PAGE_SECONDARY_REQUEST_FLAG = 0x20000000;
export const VSM_PHYSICAL_PAGE_VALID_FOR_RENDERING_FLAG = 0x40000000;
export const VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG = 0x80000000;
export const VSM_PHYSICAL_PAGE_INVALID = 0x00000000;

// ---------------------------------------------------------------------------------------------
// VirtualShadowMapPhysicalPageManagement.usf - physical page lists
// ---------------------------------------------------------------------------------------------

// Stores available pages (i.e. ones not used this frame) for allocation in LRU order
export const PHYSICAL_PAGE_LIST_LRU = 0;
// Packed available list
// Pages invalidated this frame will be added to the end. Allocations come from the end.
export const PHYSICAL_PAGE_LIST_AVAILABLE = 1;
// Stores invalidated/empty pages temporarily before they are re-added to the AVAILABLE list
export const PHYSICAL_PAGE_LIST_EMPTY = 2;
// Stores pages requested/used this frame, not available for allocation
export const PHYSICAL_PAGE_LIST_REQUESTED = 3;
// Number of page lists
export const PHYSICAL_PAGE_LIST_COUNT = 4;

// UE core macro (Engine/Source/Runtime/Core/Public/CoreTypes.h), used by the page management
// shaders as the sentinel for "no page".
export const INDEX_NONE = -1;
