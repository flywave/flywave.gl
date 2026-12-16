/* Copyright (C) 2025 flywave.gl contributors */

/**
 * CPU twin for verification only; not used at runtime.
 *
 * Buffer/state container for the UE 5.8.4 Virtual Shadow Map page management kernels.
 *
 * UE sources:
 *   - Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPhysicalPageManagement.usf
 *   - Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPageManagement.usf
 *   - Engine/Shaders/Shared/VirtualShadowMapDefinitions.h
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.cpp
 *     (buffer allocation sizes and the per-frame uniform parameters)
 *
 * All GPU resources are modelled with typed arrays and the UE indexing math. Atomics are
 * modelled as sequential operations (see the per-kernel comments for the places where real
 * GPU execution order matters).
 */

import { Matrix } from "../ue-math/Matrix";
import {
    INDEX_NONE,
    VSM_DIRTY_PAGE_FLAGS_NUM_SLICES,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_PAGE_SIZE,
    VSM_STAT_NUM
} from "../VirtualShadowMapDefinitions";
import {
    type VirtualShadowMapProjectionShaderData,
    decodePackedClipmapLevel,
    decodeProjectionFlags,
    LightType_Directional
} from "../VirtualShadowMapProjectionData";
import {
    type IVirtualShadowMapPageManagementLayout,
    type IVirtualShadowMapPageManagementLayoutOptions,
    createPageManagementLayout,
    VSM_PPM_FLAGS,
    VSM_PPM_LAST_REQUESTED_SCENE_FRAME_NUMBER,
    VSM_PPM_MIP_LEVEL,
    VSM_PPM_PAGE_ADDRESS_X,
    VSM_PPM_PAGE_ADDRESS_Y,
    VSM_PPM_STRIDE,
    VSM_PPM_VIRTUAL_SHADOW_MAP_ID
} from "./VirtualShadowMapPageTableAccess";

/**
 * A Texture2D<uint> modelled as a flat typed array plus its width. The width is carried
 * explicitly because HLSL `texel.y * SizeX + texel.x` indexing needs it; typed arrays have no
 * `width` property.
 */
export interface IVsmTexture2D {
    data: Uint32Array;
    width: number;
    height: number;
}

/**
 * Decoded view of FVirtualShadowMapProjectionShaderData
 * (VirtualShadowMapProjectionStructs.ush:48-56, the "derived data for convenience" members)
 * consumed by the page management kernels. It is produced from the contract's
 * `VirtualShadowMapProjectionShaderData` through `decodeProjectionFlags` and
 * `decodePackedClipmapLevel` (VirtualShadowMapProjectionStructs.ush:90-128) so the packing
 * semantics live in one place.
 */
export interface IVirtualShadowMapProjectionData {
    /** LightType (LightDefinitions.h:5-9). */
    lightType: number;
    /** VSM_PROJ_FLAG_UNCACHED. */
    unCached: boolean;
    /** VSM_PROJ_FLAG_UNREFERENCED. */
    unReferenced: boolean;
    /** VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE. */
    forceCacheDynamicCoarse: boolean;
    /** VSM_PROJ_FLAG_USE_RECEIVER_MASK (out of the minimal scope, kept for fidelity). */
    useReceiverMask: boolean;
    /** VSM_PROJ_FLAG_HAS_PREFILTERED_DISTANT. */
    hasPrefilteredDistant: boolean;
    /** ProjectionData.MinMipLevel (only meaningful for local lights). */
    minMipLevel: number;
    /** ProjectionData.ClipmapLevel (absolute, can be negative). */
    clipmapLevel: number;
    /** ProjectionData.ClipmapLevelIndex. */
    clipmapLevelIndex: number;
    /** ProjectionData.ClipmapLevelCountRemaining. */
    clipmapLevelCountRemaining: number;
    /** ProjectionData.ClipmapCornerRelativeOffset (int2, page space). */
    clipmapCornerRelativeOffset: [number, number];
}

/**
 * Zero-initialized FVirtualShadowMapProjectionShaderData, used for VSM ids without an uploaded
 * entry. This is an authoring helper for the twin/tests, not a UE function.
 */
export function makeEmptyProjectionShaderData(): VirtualShadowMapProjectionShaderData {
    return {
        ShadowViewToClipMatrix: new Matrix(),
        TranslatedWorldToShadowUVMatrix: new Matrix(),
        ShadowUVToTranslatedWorldMatrix: new Matrix(),
        TranslatedWorldToShadowUVNormalMatrix: new Matrix(),
        LightDirection: { X: 0, Y: 0, Z: 0 },
        LightType: LightType_Directional,
        PreViewTranslationHigh: { X: 0, Y: 0, Z: 0 },
        LightRadius: 0,
        PreViewTranslationLow: { X: 0, Y: 0, Z: 0 },
        ResolutionLodBias: 0,
        ClipmapWorldOriginOffset: { X: 0, Y: 0, Z: 0 },
        LightSourceRadius: 0,
        ClipmapCornerRelativeOffset: { X: 0, Y: 0 },
        // -1 == not a clipmap (VirtualShadowMapProjectionStructs.ush:92)
        ClipmapLevel_ClipmapLevelCountRemaining: -1,
        PackedCullingViewId: 0,
        Flags: 0,
        ClipmapLevelWPODistanceDisableThresholdSquared: 0,
        TexelDitherScale: 0,
        MinMipLevel: 0,
        LightId: 0,
        DynamicDepthCullRange: { X: 0, Y: 0 }
    };
}

/** Thin adapter: packed shader data -> the derived members the page management kernels read. */
export function decodeVirtualShadowMapProjectionData(
    data: VirtualShadowMapProjectionShaderData
): IVirtualShadowMapProjectionData {
    const flags = decodeProjectionFlags(data.Flags);
    const clipmap = decodePackedClipmapLevel(data.ClipmapLevel_ClipmapLevelCountRemaining);
    return {
        lightType: data.LightType,
        unCached: flags.bUnCached,
        unReferenced: flags.bUnreferenced,
        forceCacheDynamicCoarse: flags.bForceCacheDynamicCoarse,
        useReceiverMask: flags.bUseReceiverMask,
        hasPrefilteredDistant: flags.bHasPrefilteredDistant,
        minMipLevel: data.MinMipLevel,
        clipmapLevel: clipmap.ClipmapLevel,
        clipmapLevelIndex: clipmap.ClipmapLevelIndex,
        clipmapLevelCountRemaining: clipmap.ClipmapLevelCountRemaining,
        clipmapCornerRelativeOffset: [
            data.ClipmapCornerRelativeOffset.X,
            data.ClipmapCornerRelativeOffset.Y
        ]
    };
}

/**
 * FNextVirtualShadowMapData (VirtualShadowMapDefinitions.h:170-175). Uploaded as an SRV and
 * indexed by the *previous* frame's VirtualShadowMapId. UE builds it as a TArray that is sized
 * to the largest previous id (VirtualShadowMapArray.cpp:905-914); the twin uses a sparse JS
 * array with the same indexing and `length` semantics.
 */
export interface IVsmNextVirtualShadowMapData {
    flags: number;
    nextVirtualShadowMapId: number;
    pageAddressOffset: [number, number];
}

/**
 * Per-frame parameters that UE passes as loose shader parameters / uniforms to the page
 * management kernels (VirtualShadowMapArray.cpp:3281-3300, :2516-2530, :3438-3442).
 */
export interface IVirtualShadowMapPageManagementPassParameters {
    /** VirtualShadowMap.SceneFrameNumber. */
    sceneFrameNumber: number;
    /** VirtualShadowMap.MaxPageAgeSinceLastRequest (GVSMMaxPageAgeSinceLastRequest). */
    maxPageAgeSinceLastRequest: number;
    /** bDynamicPageInvalidation (always 1 outside debug skips). */
    bDynamicPageInvalidation: number;
    /** bAllocateViaLRU (r.Shadow.Virtual.Cache.AllocateViaLRU). */
    bAllocateViaLRU: number;
    /** DeferredInvalidationBudget (r.Shadow.Virtual.DeferredInvalidationBudget). */
    deferredInvalidationBudget: number;
    /** bUseClearedFlags (r.Shadow.Virtual.ForceFullPageClears == 0). */
    bUseClearedFlags: number;
    /** bForceFullHZBUpdate (SelectPagesForHZBAndUpdateDirtyFlagsCS). */
    bForceFullHZBUpdate: number;
}

/** Values mirroring the defaults of the corresponding UE cvars / setup code. */
export function makeDefaultPassParameters(): IVirtualShadowMapPageManagementPassParameters {
    return {
        sceneFrameNumber: 0,
        maxPageAgeSinceLastRequest: 2,
        bDynamicPageInvalidation: 1,
        bAllocateViaLRU: 1,
        deferredInvalidationBudget: -1,
        bUseClearedFlags: 1,
        bForceFullHZBUpdate: 0
    };
}

/** Options for {@link VirtualShadowMapPageManagementState}. */
export interface IVirtualShadowMapPageManagementStateOptions
    extends IVirtualShadowMapPageManagementLayoutOptions {
    /** Number of full shadow maps (ids VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + [0, N)). */
    numFullShadowMaps?: number;
    /**
     * Array size of the physical page pool (UE uses 2: static + dynamic; 3 with Nanite
     * visualization, VirtualShadowMapArray.cpp:2416-2418).
     */
    physicalPagePoolArraySize?: number;
    /** Allocate the physical page pool backing store (tests that inspect texels need it). */
    allocatePhysicalPagePool?: boolean;
}

/**
 * Holds every buffer the page management passes read/write.
 *
 * Buffer sizes follow VirtualShadowMapArray.cpp:
 *   - page tables / page flags / page request flags: pageTableWidth x pageTableHeight
 *     (:2637-2652)
 *   - physical page meta data: MaxPhysicalPages * 6 uints (:1131)
 *   - physical page lists: 4 * (MaxPhysicalPages + 1) ints (:2791-2794)
 *   - dirty page flags: 6 * MaxPhysicalPages + 1 uints (:2786-2788)
 *   - page rect bounds: (8192 + NumFullShadowMaps) * MaxMipLevels FIntVector4 (:2796-2799)
 */
export class VirtualShadowMapPageManagementState {
    readonly layout: IVirtualShadowMapPageManagementLayout;
    readonly numFullShadowMaps: number;
    readonly physicalPagePoolArraySize: number;

    /** PageRequestFlags (Texture2D<uint>). */
    readonly pageRequestFlags: Uint32Array;
    /** OutPageFlags / InPageFlags mip 0 (Texture2D<uint>). */
    readonly pageFlags: Uint32Array;
    /** OutPageFlagMips_0..5 = page flag texture mips 1..6. */
    readonly pageFlagMips: IVsmTexture2D[];
    /** OutPageTable (Texture2D<uint>). */
    readonly pageTable: Uint32Array;
    /** PrevPageTable, only used by tests to seed cache state. */
    prevPageTable: Uint32Array | null = null;
    /** PrevPageRequestFlags (UpdatePhysicalPageAddresses). */
    prevPageRequestFlags: Uint32Array | null = null;

    /** OutPhysicalPageMetaData / PhysicalPageMetaData (StructuredBuffer<FPhysicalPageMetaData>). */
    readonly physicalPageMetaData: Uint32Array;
    /** OutPhysicalPageLists (StructuredBuffer<int>, 4 lists of MaxPhysicalPages + 1). */
    readonly physicalPageLists: Int32Array;
    /** PrevPhysicalPageLists (last frame's lists). */
    readonly prevPhysicalPageLists: Int32Array;
    /** Shadow.Virtual.DirtyPageFlags (+1 trailing budget atomic). */
    readonly dirtyPageFlags: Uint32Array;

    /** OutUncachedPageRectBounds (StructuredBuffer<uint4>). */
    readonly uncachedPageRectBounds: Int32Array;
    /** OutAllocatedPageRectBounds (StructuredBuffer<uint4>). */
    readonly allocatedPageRectBounds: Int32Array;

    /** NextVirtualShadowMapData SRV content (indexed by previous VSM id). */
    nextVirtualShadowMapData: IVsmNextVirtualShadowMapData[] = [];
    /**
     * ProjectionData per VSM id (the ProjectionData ByteAddressBuffer in UE). Missing ids decode
     * from a zero-initialized entry so runs stay deterministic (see getProjectionData).
     */
    readonly projectionData = new Map<number, VirtualShadowMapProjectionShaderData>();

    /** Stats buffer (VSM_STAT_NUM uints). */
    readonly stats: Int32Array = new Int32Array(VSM_STAT_NUM);

    /**
     * UniformParameters.StaticCachedArrayIndex / StaticHZBArrayIndex
     * (VirtualShadowMapArray.cpp:1017-1034). The minimal scope is uncached, i.e. 0/0.
     */
    staticCachedArrayIndex = 0;
    staticHZBArrayIndex = 0;
    /** UniformParameters.NumSinglePageShadowMaps. */
    numSinglePageShadowMaps = 0;

    /** OutInitializePagesIndirectArgsBuffer (1D dispatch args, x/y/z). */
    readonly initializePagesIndirectArgs: Uint32Array = new Uint32Array(3);
    /** OutPhysicalPagesToInitialize (StructuredBuffer<uint>). */
    readonly physicalPagesToInitialize: Int32Array;
    /** OutPagesForHZBIndirectArgsBuffer (2 x 4 uint args). */
    readonly pagesForHZBIndirectArgs: Uint32Array = new Uint32Array(8);
    /** OutPhysicalPagesForHZB. */
    readonly physicalPagesForHZB: Int32Array;

    /** OutPhysicalPagePool (Texture2DArray<uint>), null when not allocated. */
    physicalPagePool: Uint32Array | null = null;

    /** Loose per-pass parameters (see IVirtualShadowMapPageManagementPassParameters). */
    readonly pass: IVirtualShadowMapPageManagementPassParameters;

    constructor(options: IVirtualShadowMapPageManagementStateOptions) {
        this.layout = createPageManagementLayout(options);
        this.numFullShadowMaps = options.numFullShadowMaps ?? 1;
        this.physicalPagePoolArraySize = options.physicalPagePoolArraySize ?? 2;

        const pageTableTexels = this.layout.pageTableWidth * this.layout.pageTableHeight;
        this.pageRequestFlags = new Uint32Array(pageTableTexels);
        this.pageFlags = new Uint32Array(pageTableTexels);
        this.pageTable = new Uint32Array(pageTableTexels);

        this.pageFlagMips = [];
        for (let hMip = 1; hMip <= 6; ++hMip) {
            const width = Math.max(1, this.layout.pageTableWidth >> hMip);
            const height = Math.max(1, this.layout.pageTableHeight >> hMip);
            this.pageFlagMips.push({ data: new Uint32Array(width * height), width, height });
        }

        const maxPhysicalPages = this.layout.maxPhysicalPages;
        this.physicalPageMetaData = new Uint32Array(maxPhysicalPages * VSM_PPM_STRIDE);
        this.physicalPageLists = new Int32Array(4 * (maxPhysicalPages + 1));
        this.prevPhysicalPageLists = new Int32Array(4 * (maxPhysicalPages + 1));
        this.dirtyPageFlags = new Uint32Array(
            maxPhysicalPages * VSM_DIRTY_PAGE_FLAGS_NUM_SLICES + 1
        );

        const numPageRectSlots =
            (VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + this.numFullShadowMaps) * VSM_MAX_MIP_LEVELS;
        this.uncachedPageRectBounds = new Int32Array(numPageRectSlots * 4);
        this.allocatedPageRectBounds = new Int32Array(numPageRectSlots * 4);

        const allocatedPhysicalPages = 2 * maxPhysicalPages;
        this.physicalPagesToInitialize = new Int32Array(allocatedPhysicalPages + 1);
        this.physicalPagesForHZB = new Int32Array(allocatedPhysicalPages + 1);

        if (options.allocatePhysicalPagePool !== false) {
            const pageArea = VSM_PAGE_SIZE * VSM_PAGE_SIZE;
            this.physicalPagePool = new Uint32Array(
                maxPhysicalPages * pageArea * this.physicalPagePoolArraySize
            );
        }

        this.pass = makeDefaultPassParameters();
    }

    /** FPhysicalPageMetaData accessor: Flags. */
    getMetaFlags(physicalPageIndex: number): number {
        return this.physicalPageMetaData[physicalPageIndex * VSM_PPM_STRIDE + VSM_PPM_FLAGS];
    }

    setMetaFlags(physicalPageIndex: number, value: number): void {
        this.physicalPageMetaData[physicalPageIndex * VSM_PPM_STRIDE + VSM_PPM_FLAGS] = value >>> 0;
    }

    getMetaLastRequestedSceneFrameNumber(physicalPageIndex: number): number {
        return this.physicalPageMetaData[
            physicalPageIndex * VSM_PPM_STRIDE + VSM_PPM_LAST_REQUESTED_SCENE_FRAME_NUMBER
        ];
    }

    setMetaLastRequestedSceneFrameNumber(physicalPageIndex: number, value: number): void {
        this.physicalPageMetaData[
            physicalPageIndex * VSM_PPM_STRIDE + VSM_PPM_LAST_REQUESTED_SCENE_FRAME_NUMBER
        ] = value >>> 0;
    }

    getMetaVirtualShadowMapId(physicalPageIndex: number): number {
        return this.physicalPageMetaData[
            physicalPageIndex * VSM_PPM_STRIDE + VSM_PPM_VIRTUAL_SHADOW_MAP_ID
        ];
    }

    setMetaVirtualShadowMapId(physicalPageIndex: number, value: number): void {
        this.physicalPageMetaData[
            physicalPageIndex * VSM_PPM_STRIDE + VSM_PPM_VIRTUAL_SHADOW_MAP_ID
        ] = value >>> 0;
    }

    getMetaMipLevel(physicalPageIndex: number): number {
        return this.physicalPageMetaData[physicalPageIndex * VSM_PPM_STRIDE + VSM_PPM_MIP_LEVEL];
    }

    setMetaMipLevel(physicalPageIndex: number, value: number): void {
        this.physicalPageMetaData[physicalPageIndex * VSM_PPM_STRIDE + VSM_PPM_MIP_LEVEL] =
            value >>> 0;
    }

    getMetaPageAddress(physicalPageIndex: number): [number, number] {
        const base = physicalPageIndex * VSM_PPM_STRIDE;
        return [
            this.physicalPageMetaData[base + VSM_PPM_PAGE_ADDRESS_X],
            this.physicalPageMetaData[base + VSM_PPM_PAGE_ADDRESS_Y]
        ];
    }

    setMetaPageAddress(physicalPageIndex: number, pageAddress: [number, number]): void {
        const base = physicalPageIndex * VSM_PPM_STRIDE;
        this.physicalPageMetaData[base + VSM_PPM_PAGE_ADDRESS_X] = pageAddress[0] >>> 0;
        this.physicalPageMetaData[base + VSM_PPM_PAGE_ADDRESS_Y] = pageAddress[1] >>> 0;
    }

    /** GetPhysicalPageListStart (VirtualShadowMapPhysicalPageManagement.usf:45-48). */
    getPhysicalPageListStart(pageList: number): number {
        return pageList * (this.layout.maxPhysicalPages + 1);
    }

    /** GetPhysicalPageListItem (.usf:50-53). */
    getPhysicalPageListItem(pageList: number, index: number): number {
        return this.physicalPageLists[this.getPhysicalPageListStart(pageList) + index];
    }

    /** SetPhysicalPageListItem (.usf:55-59). */
    setPhysicalPageListItem(pageList: number, index: number, value: number): void {
        // check(Index < VirtualShadowMap.MaxPhysicalPages);
        this.physicalPageLists[this.getPhysicalPageListStart(pageList) + index] = value;
    }

    /** GetPhysicalPageListCount (.usf:61-64). */
    getPhysicalPageListCount(pageList: number): number {
        return this.physicalPageLists[
            this.getPhysicalPageListStart(pageList) + this.layout.maxPhysicalPages
        ];
    }

    /** SetPhysicalPageListCount (.usf:66-69). */
    setPhysicalPageListCount(pageList: number, newCount: number): void {
        this.physicalPageLists[
            this.getPhysicalPageListStart(pageList) + this.layout.maxPhysicalPages
        ] = newCount;
    }

    /** GetVirtualShadowMapProjectionData (.usf:290, :518). */
    getProjectionData(virtualShadowMapId: number): IVirtualShadowMapProjectionData {
        // UE reads the ProjectionData buffer directly; an id outside the uploaded range would
        // read garbage there. The twin decodes a zero-initialized entry so runs stay
        // deterministic (design decision, documented in the report).
        return decodeVirtualShadowMapProjectionData(
            this.projectionData.get(virtualShadowMapId) ?? makeEmptyProjectionShaderData()
        );
    }

    setProjectionData(
        virtualShadowMapId: number,
        projectionData: VirtualShadowMapProjectionShaderData
    ): void {
        this.projectionData.set(virtualShadowMapId, projectionData);
    }

    /** StatsBufferInterlockedInc (VirtualShadowMapStats.ush). */
    incStat(stat: number): void {
        this.stats[stat] += 1;
    }

    /**
     * Reads a page rect bounds entry: (minX, minY, maxX, maxY) inclusive page coordinates
     * (VirtualShadowMapPageManagement.usf:196-210).
     */
    getPageRectBounds(
        buffer: "uncached" | "allocated",
        virtualShadowMapId: number,
        mipLevel: number
    ): [number, number, number, number] {
        const target =
            buffer === "uncached" ? this.uncachedPageRectBounds : this.allocatedPageRectBounds;
        const index = (virtualShadowMapId * VSM_MAX_MIP_LEVELS + mipLevel) * 4;
        return [target[index], target[index + 1], target[index + 2], target[index + 3]];
    }

    /** Copies the current lists into PrevPhysicalPageLists (the C++ ping-pong). */
    snapshotListsToPrevious(): void {
        this.prevPhysicalPageLists.set(this.physicalPageLists);
    }
}

/** Re-exported for tests that want to name the sentinel without importing the contract. */
export const VSM_INDEX_NONE = INDEX_NONE;
