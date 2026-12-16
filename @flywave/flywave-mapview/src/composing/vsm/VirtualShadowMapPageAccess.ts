/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Virtual shadow map handle and page-table addressing / (en|de)coding.
 *
 * Ported line-by-line from Unreal Engine 5.8.4:
 *   - Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapHandle.ush
 *   - Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPageAccessCommon.ush
 *   - Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPageOverlap.ush (TestPageFlagMask)
 *
 * Naming: TS symbols are the UE names without the `F` prefix (`FVirtualShadowMapHandle` ->
 * `VirtualShadowMapHandle`, `FVSMPageOffset` -> `VSMPageOffset`, ...).
 *
 * Representation notes (representation only, the bit patterns match UE):
 *   - HLSL `uint` is a JS number kept in unsigned 32-bit range. Every place where UE relies on
 *     unsigned shifts uses `>>>` (a bare JS `>>` is an arithmetic shift on a signed int32).
 *   - HLSL `uint2`/`int2` are `{ x, y }` objects.
 *   - Shader code reads the `VirtualShadowMap` uniform buffer directly. Phase 1 has no uniform
 *     buffer, so the fields that are read are passed explicitly as a
 *     `VirtualShadowMapUniformParameters` subset (see VirtualShadowMapArray.h:157-190).
 *   - Texture reads (page table / page flags) are passed in as lookup callbacks; the GPU resource
 *     binding itself is out of scope for phase 1.
 *   - `checkSlow` is compiled out in shader builds and has no numeric effect; the conditions are
 *     kept as comments.
 */

import { type Vector2D } from "./ue-math/Vector";
import {
    VSM_FLAG_TEST_ALL_MASK,
    VSM_FLAG_TEST_ANY_MASK,
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_LOG2_LEVEL0_DIM_PAGES_XY,
    VSM_LOG2_PAGE_SIZE,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_PAGE_SIZE,
    VSM_PAGE_SIZE_MASK,
    VSM_PAGE_TABLE_TEX2D_SIZE_X,
    VSM_PAGE_TABLE_TEX2D_SIZE_Y,
    VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG,
    VSM_PHYSICAL_PAGE_SECONDARY_REQUEST_FLAG,
    VSM_PHYSICAL_PAGE_VALID_FOR_RENDERING_FLAG,
    VSM_VIRTUAL_MAX_RESOLUTION_XY
} from "./VirtualShadowMapDefinitions";

/** HLSL `uint2` / `int2`. */
export interface UInt2 {
    x: number;
    y: number;
}

/**
 * The subset of `FVirtualShadowMapUniformParameters` (VirtualShadowMapArray.h:157-190) that the
 * page access shaders read. Field names match the shader's `VirtualShadowMap.` members.
 */
export interface VirtualShadowMapUniformParameters {
    /** Used to map a linear page index to x,y page coordinate. */
    PhysicalPageRowMask: number;
    PhysicalPageRowShift: number;
    /** Page table texture row packing (set per frame from the cache manager). */
    PageTableRowShift: number;
    PageTableRowMask: number;
    /** Set to 0 if separate static caching is disabled. */
    StaticCachedArrayIndex: number;
    /** Set to 0 if separate static caching is disabled OR separate dynamic HZB is disabled. */
    StaticHZBArrayIndex: number;
}

/** Reads one uint from the page table texture at `TexelAddress`. */
export type PageTableLookup = (texelAddress: UInt2) => number;

/** Reads one uint from the page flags texture at `TexelAddress`. */
export type PageFlagsLookup = (texelAddress: UInt2) => number;

// ---------------------------------------------------------------------------------------------
// VirtualShadowMapHandle.ush
// ---------------------------------------------------------------------------------------------

/**
 * Abstraction to facilitate passing meta-data (which is sometimes compiletime constant) along in
 * addition to just an index.
 */
export class VirtualShadowMapHandle {
    public Id: number;
    public bIsSinglePageSM: boolean;

    private constructor(Id: number, bIsSinglePageSM: boolean) {
        // FVirtualShadowMapHandle::Id is a uint (VirtualShadowMapHandle.ush:12).
        this.Id = Id >>> 0;
        this.bIsSinglePageSM = bIsSinglePageSM;
    }

    /** VirtualShadowMapHandle.ush:15-21 */
    public static MakeFromId(VirtualShadowMapId: number): VirtualShadowMapHandle {
        return new VirtualShadowMapHandle(
            VirtualShadowMapId >>> 0,
            VirtualShadowMapId >>> 0 < VSM_MAX_SINGLE_PAGE_SHADOW_MAPS
        );
    }

    /** VirtualShadowMapHandle.ush:23-29 */
    public static MakeFromIdDirectional(VirtualShadowMapId: number): VirtualShadowMapHandle {
        return new VirtualShadowMapHandle(VirtualShadowMapId >>> 0, false);
    }

    /** VirtualShadowMapHandle.ush:31-37 */
    public static MakeFromFullIndex(FullVirtualShadowMapIndex: number): VirtualShadowMapHandle {
        return new VirtualShadowMapHandle(
            (FullVirtualShadowMapIndex + VSM_MAX_SINGLE_PAGE_SHADOW_MAPS) >>> 0,
            false
        );
    }

    /** VirtualShadowMapHandle.ush:39-45 */
    public static MakeInvalid(): VirtualShadowMapHandle {
        return new VirtualShadowMapHandle(0xffffffff, false);
    }

    /**
     * Note: signed offset, can go both ways.
     * (VirtualShadowMapHandle.ush:50-59)
     */
    public MakeOffset(Offset: number): VirtualShadowMapHandle {
        // checkSlow(IsValid());
        // checkSlow(int(Id) + Offset >= 0);
        return new VirtualShadowMapHandle(((this.Id | 0) + Offset) >>> 0, this.bIsSinglePageSM);
    }

    /** VirtualShadowMapHandle.ush:61-64 */
    public IsValid(): boolean {
        return this.Id !== 0xffffffff;
    }

    /** VirtualShadowMapHandle.ush:66-69 */
    public IsSinglePage(): boolean {
        return this.bIsSinglePageSM;
    }

    /** VirtualShadowMapHandle.ush:71-74 */
    public GetDataIndex(): number {
        return this.Id;
    }
}

// ---------------------------------------------------------------------------------------------
// VirtualShadowMapPageAccessCommon.ush - level math
// ---------------------------------------------------------------------------------------------

/** PageAccessCommon.ush:72-75 */
export function CalcLog2LevelDimsPages(Level: number): number {
    return VSM_LOG2_LEVEL0_DIM_PAGES_XY - Level; // log2( VSM_LEVEL0_DIM_PAGES_XY >> Level )
}

/** PageAccessCommon.ush:77-80 */
export function CalcLevelDimsPages(Level: number): number {
    return (1 << CalcLog2LevelDimsPages(Level)) >>> 0;
}

/** PageAccessCommon.ush:82-85 */
export function CalcLevelDimsTexels(Level: number): number {
    return (VSM_VIRTUAL_MAX_RESOLUTION_XY >>> Level) >>> 0;
}

/** PageAccessCommon.ush:87-100 */
export function CalcLevelOffsets(MipLevel: number): UInt2 {
    const Result: UInt2 = { x: 0, y: 0 };
    if (MipLevel > 0) {
        // Lay out the mip tail below in address space so we can wrap the X coord using POT
        Result.y += VSM_LEVEL0_DIM_PAGES_XY;

        const MaxMask = ((1 << (VSM_MAX_MIP_LEVELS - 1)) - 1) >>> 0;
        const StartBit = VSM_MAX_MIP_LEVELS - MipLevel;
        Result.x += (MaxMask & (MaxMask << StartBit)) >>> 0;
    }
    return Result;
}

/** PageAccessCommon.ush:102-121 (FVirtualSMLevelOffset) */
export class VirtualSMLevelOffset {
    public bIsSinglePageSM: boolean;
    public LevelTexelOffset: UInt2;

    constructor(bIsSinglePageSM = false, LevelTexelOffset: UInt2 = { x: 0, y: 0 }) {
        this.bIsSinglePageSM = bIsSinglePageSM;
        this.LevelTexelOffset = LevelTexelOffset;
    }

    /** PageAccessCommon.ush:107-110 */
    public GetPacked(): number {
        return ((this.LevelTexelOffset.x << 16) | this.LevelTexelOffset.y) >>> 0;
    }

    /** PageAccessCommon.ush:112-120 */
    public static Unpack(PackedLevelOffset: number): VirtualSMLevelOffset {
        const Result = new VirtualSMLevelOffset();
        Result.LevelTexelOffset.x = PackedLevelOffset >>> 16;
        Result.LevelTexelOffset.y = PackedLevelOffset & 0xffff;
        // We can derive the bIsSinglePageSM flag from the level offset since it will always be in
        // the 0th page
        Result.bIsSinglePageSM =
            Result.LevelTexelOffset.x < VSM_PAGE_SIZE && Result.LevelTexelOffset.y < VSM_PAGE_SIZE;
        return Result;
    }
}

/**
 * Compute the offset for a mip level page table given a shadow map ID and a level.
 * (PageAccessCommon.ush:127-155, both overloads)
 */
export function CalcPageTableLevelOffset(
    VirtualShadowMapHandle: VirtualShadowMapHandle,
    MipLevel: number,
    VirtualShadowMap: VirtualShadowMapUniformParameters
): VirtualSMLevelOffset;
export function CalcPageTableLevelOffset(
    VirtualShadowMapId: number,
    MipLevel: number,
    VirtualShadowMap: VirtualShadowMapUniformParameters
): VirtualSMLevelOffset;
export function CalcPageTableLevelOffset(
    VirtualShadowMapHandleOrId: VirtualShadowMapHandle | number,
    MipLevel: number,
    VirtualShadowMap: VirtualShadowMapUniformParameters
): VirtualSMLevelOffset {
    const Handle =
        typeof VirtualShadowMapHandleOrId === "number"
            ? VirtualShadowMapHandle.MakeFromId(VirtualShadowMapHandleOrId)
            : VirtualShadowMapHandleOrId;

    const Result = new VirtualSMLevelOffset();
    Result.bIsSinglePageSM = Handle.IsSinglePage();
    if (Result.bIsSinglePageSM) {
        // Map into single page at 0,0
        Result.LevelTexelOffset.y = Handle.Id >>> VSM_LOG2_PAGE_SIZE;
        Result.LevelTexelOffset.x = Handle.Id & VSM_PAGE_SIZE_MASK;
    } else {
        // Skip the first one as we reserve that for the single-page bozos
        const FullId = (((Handle.Id - VSM_MAX_SINGLE_PAGE_SHADOW_MAPS) >>> 0) + 1) >>> 0;
        Result.LevelTexelOffset.y =
            ((FullId >>> VirtualShadowMap.PageTableRowShift) * VSM_PAGE_TABLE_TEX2D_SIZE_Y) >>> 0;
        Result.LevelTexelOffset.x =
            ((FullId & VirtualShadowMap.PageTableRowMask) * VSM_PAGE_TABLE_TEX2D_SIZE_X) >>> 0;

        const LevelOffsets = CalcLevelOffsets(MipLevel);
        Result.LevelTexelOffset.x = (Result.LevelTexelOffset.x + LevelOffsets.x) >>> 0;
        Result.LevelTexelOffset.y = (Result.LevelTexelOffset.y + LevelOffsets.y) >>> 0;
    }
    return Result;
}

/** PageAccessCommon.ush:157-160 */
export function CalcPageOffsetInFullLevel(Level: number, PageAddress: UInt2): UInt2 {
    return PageAddress;
}

/** PageAccessCommon.ush:162-187 (FVSMPageOffset) */
export class VSMPageOffset {
    public TexelAddress: UInt2;

    constructor(TexelAddress: UInt2 = { x: 0, y: 0 }) {
        this.TexelAddress = TexelAddress;
    }

    /** Returns the address formated for resource (texture / buffer) access. */
    public GetResourceAddress(): UInt2 {
        return this.TexelAddress;
    }

    /** PageAccessCommon.ush:175-178 */
    public GetPacked(): number {
        return ((this.TexelAddress.x << 16) | this.TexelAddress.y) >>> 0;
    }

    /** PageAccessCommon.ush:180-186 */
    public static Unpack(Packed: number): VSMPageOffset {
        const Result = new VSMPageOffset();
        Result.TexelAddress.x = Packed >>> 16;
        Result.TexelAddress.y = Packed & 0xffff;
        return Result;
    }
}

/**
 * Compute the offset for page within a level page table given a level and PageAddress.
 * (PageAccessCommon.ush:192-215, all three overloads)
 */
export function CalcPageOffset(
    LevelOffset: VirtualSMLevelOffset,
    Level: number,
    PageAddress: UInt2,
    VirtualShadowMap: VirtualShadowMapUniformParameters
): VSMPageOffset;
export function CalcPageOffset(
    VirtualShadowMapHandle: VirtualShadowMapHandle,
    Level: number,
    PageAddress: UInt2,
    VirtualShadowMap: VirtualShadowMapUniformParameters
): VSMPageOffset;
export function CalcPageOffset(
    VirtualShadowMapId: number,
    Level: number,
    PageAddress: UInt2,
    VirtualShadowMap: VirtualShadowMapUniformParameters
): VSMPageOffset;
export function CalcPageOffset(
    LevelOffsetOrHandleOrId: VirtualSMLevelOffset | VirtualShadowMapHandle | number,
    Level: number,
    PageAddress: UInt2,
    VirtualShadowMap: VirtualShadowMapUniformParameters
): VSMPageOffset {
    let LevelOffset: VirtualSMLevelOffset;
    if (LevelOffsetOrHandleOrId instanceof VirtualSMLevelOffset) {
        LevelOffset = LevelOffsetOrHandleOrId;
    } else if (LevelOffsetOrHandleOrId instanceof VirtualShadowMapHandle) {
        LevelOffset = CalcPageTableLevelOffset(LevelOffsetOrHandleOrId, Level, VirtualShadowMap);
    } else {
        LevelOffset = CalcPageTableLevelOffset(LevelOffsetOrHandleOrId, Level, VirtualShadowMap);
    }

    // checkSlow(LevelOffset.bIsSinglePageSM == (LevelOffset.LevelOffset < VSM_MAX_SINGLE_PAGE_SHADOW_MAPS));
    const Result = new VSMPageOffset();
    Result.TexelAddress = { ...LevelOffset.LevelTexelOffset };

    if (!LevelOffset.bIsSinglePageSM) {
        const OffsetInFullLevel = CalcPageOffsetInFullLevel(Level, PageAddress);
        Result.TexelAddress.x += OffsetInFullLevel.x;
        Result.TexelAddress.y += OffsetInFullLevel.y;
    }

    return Result;
}

/** PageAccessCommon.ush:217-220 */
export function IsVirtualShadowMapPageAddressValid(PageAddress: UInt2, Level: number): boolean {
    return (
        PageAddress.x >= 0 &&
        PageAddress.y >= 0 &&
        PageAddress.x < CalcLevelDimsPages(Level) &&
        PageAddress.y < CalcLevelDimsPages(Level)
    );
}

/** Linearlize a physical page address to a linear offset (PageAccessCommon.ush:222-226) */
export function VSMPhysicalPageAddressToIndex(
    PhysicalPageAddress: UInt2,
    VirtualShadowMap: VirtualShadowMapUniformParameters
): number {
    return (
        ((PhysicalPageAddress.y << VirtualShadowMap.PhysicalPageRowShift) +
            PhysicalPageAddress.x) >>>
        0
    );
}

/** PageAccessCommon.ush:228-234 */
export function VSMPhysicalIndexToPageAddress(
    PageIndex: number,
    VirtualShadowMap: VirtualShadowMapUniformParameters
): UInt2 {
    const PageAddress: UInt2 = { x: 0, y: 0 };
    PageAddress.x = PageIndex & VirtualShadowMap.PhysicalPageRowMask;
    PageAddress.y = PageIndex >>> VirtualShadowMap.PhysicalPageRowShift;
    return PageAddress;
}

// ---------------------------------------------------------------------------------------------
// VirtualShadowMapPageAccessCommon.ush - page table entry encoding
// ---------------------------------------------------------------------------------------------

/**
 * Current page table format:
 * NOTE: Some redundancy in flags and encoding, but we have spare bits for now
 *   [0:9] PageAddress.x
 *   [10:19] PageAddress.y
 *   [20:25] LODOffset
 *   [26:28] (currently unused)
 *   [29] bIsSecondaryRequest
 *   [30] bThisLODValidForRendering
 *   [31] bAnyLODValid
 * (PageAccessCommon.ush:237-254)
 */
export class ShadowPhysicalPage {
    /** Physical page address X, Y */
    public PhysicalAddress: UInt2;
    /**
     * 0 if page is mapped at this mip/clipmap level; 1 if mapped at next courser level, etc.
     * [0..64)
     */
    public LODOffset: number;
    /** Valid physical page mapped at some LOD level */
    public bAnyLODValid: boolean;
    /** VSM_PHYSICAL_PAGE_SECONDARY_REQUEST_FLAG */
    public bIsSecondaryRequest: boolean;
    /** Valid physical page mapped for rendering into */
    public bThisLODValidForRendering: boolean;
    /** Valid page mapped at this specific level (equivalent to bAnyMipValid && LODOffset == 0) */
    public bThisLODValid: boolean;

    constructor() {
        this.PhysicalAddress = { x: 0, y: 0 };
        this.LODOffset = 0;
        this.bAnyLODValid = false;
        this.bIsSecondaryRequest = false;
        this.bThisLODValidForRendering = false;
        this.bThisLODValid = false;
    }
}

/** PageAccessCommon.ush:261-269 (the 3-argument overload). */
export function ShadowEncodePageTable(
    PhysicalAddress: UInt2,
    bValidForRendering: boolean,
    bIsSecondaryRequest: boolean
): number;
/** PageAccessCommon.ush:270-275 (the LODOffset overload). */
export function ShadowEncodePageTable(PhysicalAddress: UInt2, LODOffset: number): number;
export function ShadowEncodePageTable(
    PhysicalAddress: UInt2,
    bValidForRenderingOrLODOffset: boolean | number,
    bIsSecondaryRequest?: boolean
): number {
    if (typeof bValidForRenderingOrLODOffset === "number") {
        // These are hierarchical pointers to coarser pages that are mapped, so never valid for
        // rendering directly
        // See PropagateMappedMips
        const LODOffset = bValidForRenderingOrLODOffset;
        return (
            (VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG |
                (LODOffset << 20) |
                (PhysicalAddress.y << 10) |
                PhysicalAddress.x) >>>
            0
        );
    }

    const bValidForRendering = bValidForRenderingOrLODOffset;
    return (
        ((PhysicalAddress.y << 10) |
            PhysicalAddress.x |
            (bValidForRendering
                ? VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG | VSM_PHYSICAL_PAGE_VALID_FOR_RENDERING_FLAG
                : VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG) |
            (bIsSecondaryRequest === true ? VSM_PHYSICAL_PAGE_SECONDARY_REQUEST_FLAG : 0)) >>>
        0
    );
}

/** PageAccessCommon.ush:277-287 */
export function ShadowDecodePageTable(Value: number): ShadowPhysicalPage {
    const Result = new ShadowPhysicalPage();
    Result.PhysicalAddress = { x: Value & 0x3ff, y: (Value >>> 10) & 0x3ff };
    Result.LODOffset = (Value >>> 20) & 0x3f;
    Result.bAnyLODValid = (Value & VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG) !== 0;
    Result.bIsSecondaryRequest = (Value & VSM_PHYSICAL_PAGE_SECONDARY_REQUEST_FLAG) !== 0;
    Result.bThisLODValidForRendering = (Value & VSM_PHYSICAL_PAGE_VALID_FOR_RENDERING_FLAG) !== 0;
    Result.bThisLODValid = Result.bAnyLODValid && Result.LODOffset === 0;
    return Result;
}

/**
 * PageAccessCommon.ush:289-297.
 *
 * The texture read `InPageTable[VSMPageOffset.GetResourceAddress()]` is passed in as a lookup so
 * that the pure-TS layer can be exercised without a GPU resource.
 */
export function ShadowGetPhysicalPage(
    VSMPageOffset: VSMPageOffset,
    PageTable: PageTableLookup
): ShadowPhysicalPage {
    return ShadowDecodePageTable(PageTable(VSMPageOffset.GetResourceAddress()));
}

/** PageAccessCommon.ush:299-302 */
export function VirtualShadowMapGetPageFlag(
    VSMPageOffset: VSMPageOffset,
    PageFlags: PageFlagsLookup
): number {
    return PageFlags(VSMPageOffset.GetResourceAddress());
}

/**
 * Returns true if the page is valid *for rendering*
 * (PageAccessCommon.ush:305-313)
 *
 * `PhysicalTexelAddress` is the `inout uint2` argument; it is written before returning.
 */
export function VirtualToPhysicalTexelBase(
    PageTableLevelOffset: VirtualSMLevelOffset,
    Level: number,
    VirtualTexelAddress: UInt2,
    PhysicalTexelAddress: UInt2,
    VirtualShadowMap: VirtualShadowMapUniformParameters,
    PageTable: PageTableLookup
): ShadowPhysicalPage {
    const VPageX = VirtualTexelAddress.x >>> VSM_LOG2_PAGE_SIZE;
    const VPageY = VirtualTexelAddress.y >>> VSM_LOG2_PAGE_SIZE;

    const PhysicalPageEntry = ShadowGetPhysicalPage(
        CalcPageOffset(PageTableLevelOffset, Level, { x: VPageX, y: VPageY }, VirtualShadowMap),
        PageTable
    );
    PhysicalTexelAddress.x =
        PhysicalPageEntry.PhysicalAddress.x * VSM_PAGE_SIZE +
        (VirtualTexelAddress.x & VSM_PAGE_SIZE_MASK);
    PhysicalTexelAddress.y =
        PhysicalPageEntry.PhysicalAddress.y * VSM_PAGE_SIZE +
        (VirtualTexelAddress.y & VSM_PAGE_SIZE_MASK);
    return PhysicalPageEntry;
}

/** Returns true if the page is valid *for rendering* (PageAccessCommon.ush:316-319) */
export function VirtualToPhysicalTexelForRendering(
    PageTableLevelOffset: VirtualSMLevelOffset,
    Level: number,
    VirtualTexelAddress: UInt2,
    PhysicalTexelAddress: UInt2,
    VirtualShadowMap: VirtualShadowMapUniformParameters,
    PageTable: PageTableLookup
): boolean {
    return VirtualToPhysicalTexelBase(
        PageTableLevelOffset,
        Level,
        VirtualTexelAddress,
        PhysicalTexelAddress,
        VirtualShadowMap,
        PageTable
    ).bThisLODValidForRendering;
}

/** Returns true if the page is valid at all (PageAccessCommon.ush:322-330, both overloads) */
export function VirtualToPhysicalTexel(
    PageTableLevelOffset: VirtualSMLevelOffset,
    Level: number,
    VirtualTexelAddress: UInt2,
    PhysicalTexelAddress: UInt2,
    VirtualShadowMap: VirtualShadowMapUniformParameters,
    PageTable: PageTableLookup
): boolean;
export function VirtualToPhysicalTexel(
    VirtualShadowMapHandle: VirtualShadowMapHandle,
    Level: number,
    VirtualTexelAddress: UInt2,
    PhysicalTexelAddress: UInt2,
    VirtualShadowMap: VirtualShadowMapUniformParameters,
    PageTable: PageTableLookup
): boolean;
export function VirtualToPhysicalTexel(
    PageTableLevelOffsetOrHandle: VirtualSMLevelOffset | VirtualShadowMapHandle,
    Level: number,
    VirtualTexelAddress: UInt2,
    PhysicalTexelAddress: UInt2,
    VirtualShadowMap: VirtualShadowMapUniformParameters,
    PageTable: PageTableLookup
): boolean {
    const PageTableLevelOffset =
        PageTableLevelOffsetOrHandle instanceof VirtualSMLevelOffset
            ? PageTableLevelOffsetOrHandle
            : CalcPageTableLevelOffset(PageTableLevelOffsetOrHandle, Level, VirtualShadowMap);
    return VirtualToPhysicalTexelBase(
        PageTableLevelOffset,
        Level,
        VirtualTexelAddress,
        PhysicalTexelAddress,
        VirtualShadowMap,
        PageTable
    ).bThisLODValid;
}

/** PageAccessCommon.ush:332-345 */
export function VirtualToPhysicalPage(
    PageTableLevelOffset: VirtualSMLevelOffset,
    Level: number,
    VirtualPageAddress: UInt2,
    PhysicalPageAddress: UInt2,
    VirtualShadowMap: VirtualShadowMapUniformParameters,
    PageTable: PageTableLookup
): boolean {
    const LevelDimsPages = VSM_LEVEL0_DIM_PAGES_XY >>> Level;
    if (
        VirtualPageAddress.x < 0 ||
        VirtualPageAddress.y < 0 ||
        VirtualPageAddress.x >= LevelDimsPages ||
        VirtualPageAddress.y >= LevelDimsPages
    ) {
        return false;
    }

    const PhysicalPageEntry = ShadowGetPhysicalPage(
        CalcPageOffset(PageTableLevelOffset, Level, VirtualPageAddress, VirtualShadowMap),
        PageTable
    );
    if (PhysicalPageEntry.bThisLODValid) {
        PhysicalPageAddress.x = PhysicalPageEntry.PhysicalAddress.x;
        PhysicalPageAddress.y = PhysicalPageEntry.PhysicalAddress.y;
    }
    return PhysicalPageEntry.bThisLODValid;
}

/** PageAccessCommon.ush:347-354 (FShadowPageTranslationResult) */
export class ShadowPageTranslationResult {
    public bValid = false;
    public LODOffset = 0;
    public VirtualTexelAddress: UInt2 = { x: 0, y: 0 };
    public VirtualTexelAddressFloat: Vector2D = { X: 0, Y: 0 };
    public PhysicalTexelAddress: UInt2 = { x: 0, y: 0 };
}

/**
 * Finds the best-resolution mapped page at the given UV
 * (PageAccessCommon.ush:357-371)
 *
 * `ShadowMapUV` is an HLSL float2 (x,y); the UE vector type `Vector2D` (X,Y) is used so that the
 * struct field names match the rest of this port.
 */
export function ShadowVirtualToPhysicalUV(
    VirtualShadowMapHandle: VirtualShadowMapHandle,
    ShadowMapUV: Vector2D,
    MinMipLevel: number,
    VirtualShadowMap: VirtualShadowMapUniformParameters,
    PageTable: PageTableLookup
): ShadowPageTranslationResult {
    // ShadowMapUV is an HLSL float2: coerce on entry and keep every product in float32
    // (PageAccessCommon.ush:359, 366).
    const UVX = Math.fround(ShadowMapUV.X);
    const UVY = Math.fround(ShadowMapUV.Y);
    const vPage: UInt2 = {
        x: Math.trunc(Math.fround(UVX * VSM_LEVEL0_DIM_PAGES_XY)),
        y: Math.trunc(Math.fround(UVY * VSM_LEVEL0_DIM_PAGES_XY))
    };
    const PhysicalPageEntry = ShadowGetPhysicalPage(
        CalcPageOffset(
            VirtualShadowMapHandle,
            MinMipLevel,
            { x: vPage.x >>> MinMipLevel, y: vPage.y >>> MinMipLevel },
            VirtualShadowMap
        ),
        PageTable
    );

    const Result = new ShadowPageTranslationResult();
    Result.bValid = PhysicalPageEntry.bAnyLODValid;
    Result.LODOffset = VirtualShadowMapHandle.IsSinglePage()
        ? VSM_MAX_MIP_LEVELS - 1
        : PhysicalPageEntry.LODOffset + MinMipLevel;
    // TODO: Can optimize this slightly based on relative offset
    const LevelDimsTexels = Math.fround(CalcLevelDimsTexels(Result.LODOffset));
    Result.VirtualTexelAddressFloat = {
        X: Math.fround(UVX * LevelDimsTexels),
        Y: Math.fround(UVY * LevelDimsTexels)
    };
    Result.VirtualTexelAddress = {
        x: Math.trunc(Result.VirtualTexelAddressFloat.X),
        y: Math.trunc(Result.VirtualTexelAddressFloat.Y)
    };
    Result.PhysicalTexelAddress = {
        x:
            PhysicalPageEntry.PhysicalAddress.x * VSM_PAGE_SIZE +
            (Result.VirtualTexelAddress.x & VSM_PAGE_SIZE_MASK),
        y:
            PhysicalPageEntry.PhysicalAddress.y * VSM_PAGE_SIZE +
            (Result.VirtualTexelAddress.y & VSM_PAGE_SIZE_MASK)
    };

    return Result;
}

/** PageAccessCommon.ush:373-377 (FPageInfo) */
export interface PageInfo {
    ViewId: number;
    /** Write to static page vs dynamic page */
    bStaticPage: boolean;
}

/** PageAccessCommon.ush:379-385 */
export function PackPageInfo(PageInfo: PageInfo): number {
    // TODO: Line up the bit encoding here with the max view count from Nanite
    return (PageInfo.ViewId | (PageInfo.bStaticPage ? 1 << 16 : 0)) >>> 0;
}

/** PageAccessCommon.ush:387-393 */
export function UnpackPageInfo(PackedData: number): PageInfo {
    return {
        ViewId: PackedData & 0xffff,
        bStaticPage: ((PackedData >>> 16) & 0x1) !== 0
    };
}

/** PageAccessCommon.ush:395-398 */
export function GetVirtualShadowMapStaticArrayIndex(
    VirtualShadowMap: VirtualShadowMapUniformParameters
): number {
    return VirtualShadowMap.StaticCachedArrayIndex;
}

/** PageAccessCommon.ush:400-403 */
export function GetVirtualShadowMapHZBArrayIndex(
    bUseStaticOcclusion: boolean,
    VirtualShadowMap: VirtualShadowMapUniformParameters
): number {
    return bUseStaticOcclusion ? VirtualShadowMap.StaticHZBArrayIndex : 0;
}

/**
 * VirtualShadowMapPageOverlap.ush:75-85
 *
 * NOTE: Only VSM_FLAG_* are allowed to be used here, not VSM_EXTENDED_*, as this does a
 * hierarchical page flag lookup.
 */
export function TestPageFlagMask(PageFlags: number, PageFlagMask: number): boolean {
    // This mask consists of flags that we are testing for if any are set.
    const AnyMask = PageFlagMask & VSM_FLAG_TEST_ANY_MASK;
    if ((PageFlags & AnyMask) === 0) {
        return false;
    }
    // sub-mask for flag types where all must be set to pass
    const AllMask = PageFlagMask & VSM_FLAG_TEST_ALL_MASK;
    return (PageFlags & AllMask) === AllMask;
}
