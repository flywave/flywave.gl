/* Copyright (C) 2025 flywave.gl contributors */

/**
 * CPU twin for verification only; not used at runtime.
 *
 * Thin adapter between the twin's typed-array resources and the shared page access module
 * (`../VirtualShadowMapPageAccess.ts`, a transcription of
 * VirtualShadowMapPageAccessCommon.ush). Only representation conversion lives here: the twin
 * uses `[x, y]` tuples for HLSL `int2`/`uint2` and flat typed arrays for textures; the shared
 * module uses `UInt2` objects and lookup callbacks.
 *
 * The only logic in this file is the page table / physical pool *sizing* transcription of
 * VirtualShadowMapArray.cpp:1005-1044 and :2637-2652 (UE injects those into the uniform buffer;
 * the twin needs concrete buffer dimensions).
 */

import {
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_LOG2_LEVEL0_DIM_PAGES_XY,
    VSM_LOG2_PAGE_SIZE,
    VSM_MAX_MIP_LEVELS,
    VSM_PAGE_SIZE,
    VSM_PAGE_TABLE_TEX2D_SIZE_X,
    VSM_PAGE_TABLE_TEX2D_SIZE_Y
} from "../VirtualShadowMapDefinitions";
import {
    type ShadowPhysicalPage,
    type UInt2,
    type VirtualShadowMapHandle,
    type VirtualShadowMapUniformParameters,
    type VirtualSMLevelOffset,
    type VSMPageOffset,
    CalcPageOffset,
    CalcPageTableLevelOffset,
    IsVirtualShadowMapPageAddressValid,
    ShadowDecodePageTable,
    ShadowEncodePageTable,
    VSMPhysicalIndexToPageAddress,
    VSMPhysicalPageAddressToIndex
} from "../VirtualShadowMapPageAccess";

/** HLSL `int2` / `uint2` in tuple form. */
export type Int2 = [number, number];

/**
 * FPhysicalPageMetaData field offsets (VirtualShadowMapDefinitions.h:147-155).
 * 6 uints: Flags, LastRequestedSceneFrameNumber, VirtualShadowMapId, MipLevel,
 * PageAddress.x, PageAddress.y. AoS to match the GPU structured buffer.
 */
export const VSM_PPM_FLAGS = 0;
export const VSM_PPM_LAST_REQUESTED_SCENE_FRAME_NUMBER = 1;
export const VSM_PPM_VIRTUAL_SHADOW_MAP_ID = 2;
export const VSM_PPM_MIP_LEVEL = 3;
export const VSM_PPM_PAGE_ADDRESS_X = 4;
export const VSM_PPM_PAGE_ADDRESS_Y = 5;
export const VSM_PPM_STRIDE = 6;

/**
 * Addressing parameters plus the concrete buffer dimensions the twin allocates.
 * `uniforms` is exactly the shader's `VirtualShadowMap.*` subset.
 */
export interface IVirtualShadowMapPageManagementLayout {
    /** VirtualShadowMap.MaxPhysicalPages (VirtualShadowMapArray.cpp:1016). */
    maxPhysicalPages: number;
    /** Shader uniform buffer subset (row shift/mask etc.). */
    uniforms: VirtualShadowMapUniformParameters;
    /** Page table atlas width in texels. */
    pageTableWidth: number;
    /** Page table atlas height in texels. */
    pageTableHeight: number;
}

/** Options for {@link createPageManagementLayout}. */
export interface IVirtualShadowMapPageManagementLayoutOptions {
    /** r.Shadow.Virtual.MaxPhysicalPages. */
    maxPhysicalPages: number;
    /**
     * Physical page pool texture width in texels (FVirtualShadowMapCacheManager::
     * GetPhysicalMaxWidth(), VirtualShadowMapArray.cpp:1008-1011). UE halves it when prefiltered
     * distant is enabled (`IsPrefilteredDistantEnabled() ? width / 2 : width`); that branch is
     * out of the minimal scope, so the twin always uses the full width.
     */
    physicalPoolTextureWidth?: number;
    /**
     * Number of page tables that fit in one atlas row. UE derives this from
     * GetMax2DTextureDimension()/2 (VirtualShadowMapArray.cpp:2639-2642); tests override it so
     * the twin does not have to allocate the production-sized atlas.
     */
    pageTableEntriesPerRow?: number;
    /**
     * Number of full shadow maps. Only affects the page table atlas height
     * (VirtualShadowMapArray.cpp:2636-2646: NumEntriesRequired = NumFullShadowMaps + 1).
     */
    numFullShadowMaps?: number;
}

/** FMath::FloorLog2. */
function floorLog2(value: number): number {
    return Math.floor(Math.log2(value));
}

/** FMath::DivideAndRoundDown (integer). */
function divideAndRoundDown(value: number, divisor: number): number {
    return Math.floor(value / divisor);
}

/** FMath::IsPowerOfTwo (integer). */
function isPowerOfTwo(value: number): boolean {
    return value > 0 && (value & (value - 1)) === 0;
}

/**
 * VirtualShadowMapArray.cpp:1005-1044 / :2636-2652:
 *   PhysicalPagesX = DivideAndRoundDown(UsablePagePoolWidth, VSM_PAGE_SIZE)      // POT
 *   PhysicalPagesY = DivideAndRoundUp(max(1, MaxPhysicalPages), PhysicalPagesX)
 *   MaxPhysicalPages = PhysicalPagesX * PhysicalPagesY
 *   PhysicalPageRowMask = PhysicalPagesX - 1; PhysicalPageRowShift = FloorLog2(PhysicalPagesX)
 *   NumPageTablesEntriesPerRow = DivideAndRoundDown(Max2DTextureDimension / 2, 128)  // POT
 *   NumEntriesRequired = NumFullShadowMaps + 1
 *   NumPageTableRows = DivideAndRoundUp(NumEntriesRequired, NumPageTablesEntriesPerRow)
 *   PageTableTextureSize = (EntriesPerRow * 128, NumPageTableRows * 192)
 */
export function createPageManagementLayout(
    options: IVirtualShadowMapPageManagementLayoutOptions
): IVirtualShadowMapPageManagementLayout {
    const requestedPages = Math.max(1, options.maxPhysicalPages | 0);
    // NOTE: Row size in pages has to be POT since we use mask & shift in place of integer ops.
    const physicalPagesX = Math.max(
        1,
        divideAndRoundDown(options.physicalPoolTextureWidth ?? 16384, VSM_PAGE_SIZE)
    );
    // VirtualShadowMapArray.cpp:1012: check(FMath::IsPowerOfTwo(PhysicalPagesX)) — UE treats a
    // non-power-of-two row width as fatal because the mask/shift row math below assumes POT.
    if (!isPowerOfTwo(physicalPagesX)) {
        throw new Error(
            `VirtualShadowMapArray.cpp:1012 check(FMath::IsPowerOfTwo(PhysicalPagesX)) failed: ` +
                `PhysicalPagesX=${physicalPagesX}`
        );
    }
    const physicalPagesY = Math.ceil(requestedPages / physicalPagesX);
    const maxPhysicalPages = physicalPagesX * physicalPagesY;

    const entriesPerRow = options.pageTableEntriesPerRow ?? 64;
    // VirtualShadowMapArray.cpp:2641: check(FMath::IsPowerOfTwo(NumPageTablesEntriesPerRow)) —
    // the row math below is mask/shift based and the mip tail layout assumes a POT row width.
    if (!isPowerOfTwo(entriesPerRow)) {
        throw new Error(
            `VirtualShadowMapArray.cpp:2641 check(FMath::IsPowerOfTwo(NumPageTablesEntriesPerRow)) ` +
                `failed: pageTableEntriesPerRow=${entriesPerRow}`
        );
    }
    const numEntriesRequired = (options.numFullShadowMaps ?? 1) + 1;
    const numPageTableRows = Math.ceil(numEntriesRequired / entriesPerRow);

    return {
        maxPhysicalPages,
        uniforms: {
            PhysicalPageRowMask: physicalPagesX - 1,
            PhysicalPageRowShift: floorLog2(physicalPagesX),
            PageTableRowShift: floorLog2(entriesPerRow),
            PageTableRowMask: entriesPerRow - 1,
            StaticCachedArrayIndex: 0,
            StaticHZBArrayIndex: 0
        },
        pageTableWidth: entriesPerRow * VSM_PAGE_TABLE_TEX2D_SIZE_X,
        pageTableHeight: numPageTableRows * VSM_PAGE_TABLE_TEX2D_SIZE_Y
    };
}

/** Texel index inside the twin's flat page table arrays. */
export function getPageTableTexelIndex(
    layout: IVirtualShadowMapPageManagementLayout,
    texelAddress: Int2
): number {
    return texelAddress[1] * layout.pageTableWidth + texelAddress[0];
}

/** Converts a tuple address to the shared module's `UInt2`. */
function toUInt2(value: Int2): UInt2 {
    return { x: value[0], y: value[1] };
}

/** Converts the shared module's `UInt2` to a tuple address. */
function fromUInt2(value: UInt2): Int2 {
    return [value.x, value.y];
}

/** PageAccessCommon.ush:127-147 CalcPageTableLevelOffset (adapter). */
export function calcPageTableLevelOffset(
    layout: IVirtualShadowMapPageManagementLayout,
    handle: VirtualShadowMapHandle,
    mipLevel: number
): VirtualSMLevelOffset {
    return CalcPageTableLevelOffset(handle, mipLevel, layout.uniforms);
}

/** PageAccessCommon.ush:192-215 CalcPageOffset (adapter). */
export function calcPageOffset(
    layout: IVirtualShadowMapPageManagementLayout,
    handle: VirtualShadowMapHandle,
    level: number,
    pageAddress: Int2
): Int2 {
    return fromUInt2(
        CalcPageOffset(handle, level, toUInt2(pageAddress), layout.uniforms).TexelAddress
    );
}

/** PageAccessCommon.ush:206-210 (adapter returning the full FVSMPageOffset). */
export function calcPageOffsetClass(
    layout: IVirtualShadowMapPageManagementLayout,
    handle: VirtualShadowMapHandle,
    level: number,
    pageAddress: Int2
): VSMPageOffset {
    return CalcPageOffset(handle, level, toUInt2(pageAddress), layout.uniforms);
}

/** PageAccessCommon.ush:217-220 IsVirtualShadowMapPageAddressValid (adapter). */
export function isVirtualShadowMapPageAddressValid(pageAddress: Int2, level: number): boolean {
    return IsVirtualShadowMapPageAddressValid(toUInt2(pageAddress), level);
}

/** PageAccessCommon.ush:223-226 VSMPhysicalPageAddressToIndex (adapter). */
export function vsmPhysicalPageAddressToIndex(
    layout: IVirtualShadowMapPageManagementLayout,
    physicalPageAddress: Int2
): number {
    return VSMPhysicalPageAddressToIndex(toUInt2(physicalPageAddress), layout.uniforms);
}

/** PageAccessCommon.ush:228-234 VSMPhysicalIndexToPageAddress (adapter). */
export function vsmPhysicalIndexToPageAddress(
    layout: IVirtualShadowMapPageManagementLayout,
    pageIndex: number
): Int2 {
    return fromUInt2(VSMPhysicalIndexToPageAddress(pageIndex, layout.uniforms));
}

/** PageAccessCommon.ush:261-269 ShadowEncodePageTable (1:1 mapping overload, adapter). */
export function shadowEncodePageTable(
    physicalAddress: Int2,
    validForRendering: boolean,
    isSecondaryRequest: boolean
): number {
    return ShadowEncodePageTable(toUInt2(physicalAddress), validForRendering, isSecondaryRequest);
}

/** PageAccessCommon.ush:270-275 ShadowEncodePageTable (hierarchical pointer, adapter). */
export function shadowEncodePageTableMip(physicalAddress: Int2, lodOffset: number): number {
    return ShadowEncodePageTable(toUInt2(physicalAddress), lodOffset);
}

/** Tuple-form view of PageAccessCommon.ush:277-287 ShadowDecodePageTable. */
export interface IShadowPhysicalPageTuple {
    physicalAddress: Int2;
    lodOffset: number;
    anyLODValid: boolean;
    isSecondaryRequest: boolean;
    thisLODValidForRendering: boolean;
    thisLODValid: boolean;
}

/** PageAccessCommon.ush:277-287 ShadowDecodePageTable (adapter to tuple form). */
export function shadowDecodePageTable(value: number): IShadowPhysicalPageTuple {
    const decoded: ShadowPhysicalPage = ShadowDecodePageTable(value);
    return {
        physicalAddress: fromUInt2(decoded.PhysicalAddress),
        lodOffset: decoded.LODOffset,
        anyLODValid: decoded.bAnyLODValid,
        isSecondaryRequest: decoded.bIsSecondaryRequest,
        thisLODValidForRendering: decoded.bThisLODValidForRendering,
        thisLODValid: decoded.bThisLODValid
    };
}

/**
 * Gives the *mip array dimensions* used by the twin (`VSM_LEVEL0_DIM_PAGES_XY >> level`).
 *
 * This is not a faithful simulation of `CalcLevelDimsPages` for `level > 7`: the shader computes
 * `1u << (VSM_LOG2_LEVEL0_DIM_PAGES_XY - Level)` with `uint` arithmetic, so `Level > 7` underflows
 * and the shift count wraps (`CalcLog2LevelDimsPages` is `uint`, PageAccessCommon.ush:72-75).
 * Shader-behaviour simulations (e.g. ClearMip's bounds) must use
 * {@link calcLevelDimsPagesUe}; this function exists for array sizing, where the mip levels are
 * only 0..6 and the plain right shift is exact.
 */
export function calcLevelDimsPagesForLayout(level: number): number {
    return VSM_LEVEL0_DIM_PAGES_XY >> level;
}

/**
 * `CalcLevelDimsPages` (VirtualShadowMapPageAccessCommon.ush:72-80) with the shader's `uint`
 * semantics, including the underflow for `Level > VSM_LOG2_LEVEL0_DIM_PAGES_XY`:
 *
 *   CalcLog2LevelDimsPages(Level) = 7 - Level            (uint; wraps to 0xFFFFFFFF, ...)
 *   CalcLevelDimsPages(Level)     = 1u << that           (shift count masked to 5 bits)
 *
 * Level 8 gives `1u << 0xFFFFFFFF` -> `1u << 31` = 0x80000000 on the hardware; this was confirmed
 * on the local Metal device (karma probe: levels 8..15 -> 2^31..2^24). HLSL leaves the out-of-range
 * shift undefined and hardware varies, so the port follows the WGSL/Metal modulo semantics and the
 * UE per-mip texture bounds (see ClearMip in `VirtualShadowMapPhysicalPageManagement.ts`); the
 * local-light stage needs a reference run on UE hardware to confirm the real D3D behaviour.
 *
 * JS `<<` also masks the shift count to 5 bits, so `(1 << shift) >>> 0` reproduces the shader.
 */
export function calcLevelDimsPagesUe(level: number): number {
    const shift = (VSM_LOG2_LEVEL0_DIM_PAGES_XY - level) >>> 0;
    return (1 << shift) >>> 0;
}

/** Re-exported so kernels do not have to import the shared module twice. */
export { VSM_LOG2_PAGE_SIZE, VSM_MAX_MIP_LEVELS };
