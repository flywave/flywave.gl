/* Copyright (C) 2025 flywave.gl contributors */

/**
 * The four list-based Virtual Shadow Map page management compute kernels of step T1a-2, ported
 * line by line from Unreal Engine 5.8.4
 * `Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPhysicalPageManagement.usf`:
 *
 *   - UpdatePhysicalPageAddresses  .usf:154-222  (+ numthreads VSM_DEFAULT_CS_GROUP_X, .usf:153)
 *   - UpdatePhysicalPages          .usf:235-473  (+ numthreads VSM_DEFAULT_CS_GROUP_X, .usf:234)
 *   - AllocateNewPageMappings      .usf:475-541 (core), :649-666 (FAllocateNewPageMappingsWorker),
 *                                                :671-679 (AllocateNewPageMappingsCS, 8x8)
 *   - PackAvailablePages           .usf:685-722  (+ NUM_THREADS_PER_GROUP 1024, .usf:682)
 *
 * Dispatch sizes are taken from the C++ side:
 *   - UpdatePhysicalPageAddresses / UpdatePhysicalPages: DivideAndRoundUp(MaxPhysicalPages,
 *     DefaultCSGroupX = 256) groups of 256 x 1 x 1 (VirtualShadowMapArray.cpp:2477-2485 and
 *     :3305-3311).
 *   - PackAvailablePages: exactly one 1024-thread group (1,1,1) (VirtualShadowMapArray.cpp:3330-3345);
 *     the 256 x 4 fallback keeps the same 1024-element chunk per UE loop iteration.
 *   - AllocateNewPageMappingsCS: the per-page dispatcher bins (VirtualShadowMapPerPageDispatch.ush
 *     :106-119, VirtualShadowMapArray.cpp:1644-1665): bin 0 is 8 x 8 groups of 8 x 8 threads, bin 3
 *     is one thread per VSM id.
 *
 * Every kernel exists in two forms that call the *same* statement-emitting function:
 *   - `normal`: the UE dispatch and workgroup size;
 *   - `serial`: dispatch (1,1,1) with a single thread walking the index space in the CPU twin's
 *     serialization order (`reference/VirtualShadowMapPhysicalPageManagement.ts`), which is what
 *     proves bit-exact equality including list order.
 *
 * Platform / representation decisions (details in the phase report):
 *   - UE's page table / page flags / page request flags textures are flat u32 storage buffers
 *     indexed `y * width + x`; the page flag mip levels share one arena.
 *   - `WaveInterlockedAddScalar_` is hoisted out of the branches that call it in HLSL: WGSL requires
 *     subgroup collectives in uniform control flow, so every call site passes a 0/1 (or 0/-1) mask
 *     and inactive lanes contribute nothing. Equivalence: the total added to the counter and the
 *     set of returned offsets are exactly those of UE's conditional calls (one valid wave-ordered
 *     serialization).
 *   - The page list buffer is bound once as an atomic `array<atomic<i32>>`; ordinary item reads and
 *     writes use `atomicLoad`/`atomicStore` so a kernel that also needs the counter does not have to
 *     bind the same buffer twice (the device budget is 8 storage buffers per stage).
 *   - `StatsBufferInterlockedInc` is UE's `VSM_GENERATE_STATS` permutation. The port makes it a
 *     compile-time option (`generateStats`); UpdatePhysicalPages needs 9 storage bindings with stats
 *     and 8 without, so the production default is off. Tests run both.
 */

import { Fn, globalId, workgroupId } from "three/tsl";

import { VSM_PPM_STRIDE } from "../reference/VirtualShadowMapPageTableAccess";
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
    VSM_EXTENDED_FLAG_FORCE_CACHED,
    VSM_EXTENDED_FLAG_INVALIDATE_STATIC,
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
    VSM_PAGE_SIZE_MASK,
    VSM_PAGE_TABLE_TEX2D_SIZE_X,
    VSM_PAGE_TABLE_TEX2D_SIZE_Y,
    VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG,
    VSM_PHYSICAL_PAGE_SECONDARY_REQUEST_FLAG,
    VSM_PHYSICAL_PAGE_VALID_FOR_RENDERING_FLAG,
    VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE,
    VSM_PROJ_FLAG_UNCACHED,
    VSM_PROJ_FLAG_UNREFERENCED,
    VSM_PROJ_FLAG_USE_RECEIVER_MASK,
    VSM_STAT_ALLOCATED_NEW,
    VSM_STAT_DYNAMIC_CACHED_PAGES,
    VSM_STAT_DYNAMIC_INVALIDATED_PAGES,
    VSM_STAT_EMPTY_PAGES,
    VSM_STAT_REQUESTED_THIS_FRAME_PAGES,
    VSM_STAT_STATIC_CACHED_PAGES,
    VSM_STAT_STATIC_INVALIDATED_PAGES,
    VSM_STAT_WPO_CONSIDERED_PAGES
} from "../VirtualShadowMapDefinitions";
import {
    VSM_PSD_DECODE_OFFSET_FLAGS,
    VSM_PSD_DECODE_OFFSET_LIGHT_TYPE,
    VSM_PSD_DECODE_OFFSET_MIN_MIP_LEVEL
} from "../VirtualShadowMapProjectionData";
import { type VirtualShadowMapGpuBuffers } from "./VirtualShadowMapGpuBuffers";
import { type IVirtualShadowMapGpuLayout, divideAndRoundUp } from "./VirtualShadowMapGpuLayout";
import {
    type IVirtualShadowMapGpuKernel,
    type IVirtualShadowMapGpuLayoutUniforms,
    VSM_GPU_DEFAULT_CS_GROUP_X,
    VSM_GPU_PER_PAGE_THREAD_GROUP_SIZE_XY
} from "./VirtualShadowMapPageManagementKernels";
import {
    type TslNode,
    atomicAdd,
    atomicLoad,
    atomicStore,
    If,
    int,
    max,
    min,
    select,
    uint,
    uniform,
    vsmLoop
} from "./VirtualShadowMapTslInterop";
import { threadGroupPrefixSum, waveInterlockedAddScalar } from "./VirtualShadowMapWaveOps";

/** Offsets inside FPhysicalPageMetaData (VirtualShadowMapDefinitions.h:147-155). */
const VSM_PPM_FLAGS = 0;
const VSM_PPM_LAST_REQUESTED_SCENE_FRAME_NUMBER = 1;
const VSM_PPM_VIRTUAL_SHADOW_MAP_ID = 2;
const VSM_PPM_MIP_LEVEL = 3;
const VSM_PPM_PAGE_ADDRESS_X = 4;
const VSM_PPM_PAGE_ADDRESS_Y = 5;

/** `NUM_THREADS_PER_GROUP` for PackAvailablePages (.usf:682). */
export const VSM_PACK_AVAILABLE_PAGES_NUM_THREADS = 1024;
/** The 256 x 4 fallback keeps the same 1024-element chunk per UE loop iteration. */
export const VSM_PACK_AVAILABLE_PAGES_FALLBACK_THREADS = 256;

/** A compiled kernel plus the dispatch the harness has to issue. */
export type { IVirtualShadowMapGpuKernel };

/**
 * `true` (default) selects UE's `COMPILER_SUPPORTS_WAVE_VOTE` branch (WaveOpUtil.ush:42-64);
 * `false` selects the per-lane `InterlockedAdd` fallback (WaveOpUtil.ush:127-147).
 */
export interface IVirtualShadowMapPageListKernelOptions {
    useSubgroups?: boolean;
}

// ---------------------------------------------------------------------------------------------
// Node-side page access helpers (VirtualShadowMapPageAccessCommon.ush)
// ---------------------------------------------------------------------------------------------

/** `CalcPageTableLevelOffset` (PageAccessCommon.ush:127-155) as u32 nodes. */
function calcPageTableLevelOffset(
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    virtualShadowMapId: TslNode,
    mipLevel: TslNode
): { x: TslNode; y: TslNode; isSinglePage: TslNode } {
    const isSinglePage = virtualShadowMapId.lessThan(uint(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS));
    const offsetX = uint(0).toVar();
    const offsetY = uint(0).toVar();

    If(isSinglePage, () => {
        // Map into single page at 0,0 (PageAccessCommon.ush:129-134).
        offsetY.assign(virtualShadowMapId.shiftRight(uint(VSM_LOG2_PAGE_SIZE)));
        offsetX.assign(virtualShadowMapId.bitAnd(uint(VSM_PAGE_SIZE_MASK)));
    }).Else(() => {
        // Skip the first entry as it is reserved for the single-page maps (.ush:136-141).
        const fullId = virtualShadowMapId
            .sub(uint(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS))
            .add(uint(1))
            .toVar();
        offsetY.assign(
            fullId.shiftRight(uniforms.pageTableRowShift).mul(uint(VSM_PAGE_TABLE_TEX2D_SIZE_Y))
        );
        offsetX.assign(
            fullId.bitAnd(uniforms.pageTableRowMask).mul(uint(VSM_PAGE_TABLE_TEX2D_SIZE_X))
        );

        // CalcLevelOffsets (PageAccessCommon.ush:87-100).
        If(mipLevel.greaterThan(uint(0)), () => {
            offsetY.addAssign(uint(VSM_LEVEL0_DIM_PAGES_XY));
            const maxMask = uint((1 << (VSM_MAX_MIP_LEVELS - 1)) - 1);
            const startBit = uint(VSM_MAX_MIP_LEVELS).sub(mipLevel);
            offsetX.addAssign(maxMask.bitAnd(maxMask.shiftLeft(startBit)));
        });
    });

    return { x: offsetX, y: offsetY, isSinglePage };
}

/**
 * `CalcPageOffset` (PageAccessCommon.ush:192-215) returning the flat texel index. The page address
 * is passed as u32; a signed page address is bit-reinterpreted (`uint(pageAddress)`), which is the
 * same modulo-2^32 addition HLSL performs for `int + uint`.
 */
function calcPageOffsetTexel(
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    virtualShadowMapId: TslNode,
    mipLevel: TslNode,
    pageAddressX: TslNode,
    pageAddressY: TslNode
): { x: TslNode; y: TslNode; index: TslNode } {
    const levelOffset = calcPageTableLevelOffset(uniforms, virtualShadowMapId, mipLevel);
    const x = select(levelOffset.isSinglePage, levelOffset.x, levelOffset.x.add(pageAddressX));
    const y = select(levelOffset.isSinglePage, levelOffset.y, levelOffset.y.add(pageAddressY));
    const index = y.mul(uniforms.pageTableWidth).add(x).toVar();
    return { x, y, index };
}

/** `IsVirtualShadowMapPageAddressValid` (PageAccessCommon.ush:217-220) for a signed int2. */
function isPageAddressValid(
    pageAddressX: TslNode,
    pageAddressY: TslNode,
    mipLevel: TslNode
): TslNode {
    // CalcLevelDimsPages is uint arithmetic: `1u << (7u - Level)`. WGSL masks the shift count to
    // 5 bits; the explicit & 31 makes the modulo semantics local to this port.
    const shift = uint(VSM_MAX_MIP_LEVELS - 1)
        .sub(mipLevel)
        .bitAnd(uint(31));
    const levelDim = uint(1).shiftLeft(shift).toVar();
    return pageAddressX
        .greaterThanEqual(int(0))
        .and(pageAddressY.greaterThanEqual(int(0)))
        .and(pageAddressX.lessThan(levelDim.toInt()))
        .and(pageAddressY.lessThan(levelDim.toInt()));
}

/** `VSMPhysicalIndexToPageAddress` (PageAccessCommon.ush:228-234). */
function physicalIndexToPageAddress(
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    physicalPageIndex: TslNode
): { x: TslNode; y: TslNode } {
    return {
        x: physicalPageIndex.bitAnd(uniforms.physicalPageRowMask),
        y: physicalPageIndex.shiftRight(uniforms.physicalPageRowShift)
    };
}

/** `ShadowEncodePageTable` (PageAccessCommon.ush:261-269). */
function encodePageTable(
    physicalAddressX: TslNode,
    physicalAddressY: TslNode,
    validForRendering: TslNode,
    isSecondaryRequest: TslNode
): TslNode {
    // NOTE: the JS bitwise OR of the two flag constants is a *signed* int32 (-1073741824), and
    // TSL's `uint()` clamps negative values to 0. Shift the combined constant back into u32 range
    // before handing it to the node graph.
    const validForRenderingFlags =
        (VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG | VSM_PHYSICAL_PAGE_VALID_FOR_RENDERING_FLAG) >>> 0;
    const validFlags = select(
        validForRendering,
        uint(validForRenderingFlags),
        uint(VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG)
    );
    return physicalAddressY
        .shiftLeft(uint(10))
        .bitOr(physicalAddressX)
        .bitOr(validFlags)
        .bitOr(select(isSecondaryRequest, uint(VSM_PHYSICAL_PAGE_SECONDARY_REQUEST_FLAG), uint(0)))
        .toVar();
}

/** A `bool` node as a u32 0/1 mask (for the hoisted wave operations). */
function boolMask(condition: TslNode): TslNode {
    return select(condition, uint(1), uint(0));
}

/** A `bool` node as an i32 0/1 mask. */
function intBoolMask(condition: TslNode): TslNode {
    return select(condition, int(1), int(0));
}

/**
 * One u32 word of `GetVirtualShadowMapProjectionData` (VirtualShadowMapProjectionStructs.ush:48-128).
 * `virtualShadowMapId` is clamped by the caller; ids outside the uploaded range decode from
 * whatever the buffer holds, exactly like UE's ByteAddressBuffer read.
 */
function readProjectionWord(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    virtualShadowMapId: TslNode,
    byteOffset: number
): TslNode {
    return buffers
        .views("projectionData")
        .ro.element(
            virtualShadowMapId
                .mul(uniforms.projectionDataStrideWords)
                .add(uint(Math.floor(byteOffset / 4)))
        )
        .toVar();
}

/** Extra uniforms every list kernel shares: buffer sizes used for clamped reads. */
interface IPageListSharedUniforms {
    pageTableElementCount: TslNode;
}

function createPageListSharedUniforms(layout: IVirtualShadowMapGpuLayout): IPageListSharedUniforms {
    return {
        pageTableElementCount: uniform(layout.pageTableElementCount, "uint")
    };
}

/** `StatsBufferInterlockedInc` (VirtualShadowMapStats.ush) for one named slot. */
function createStatIncrement(stats: TslNode): (stat: number) => void {
    return (stat: number) => {
        // InterlockedAdd; the return value is unused.
        atomicAdd(stats.element(uint(stat)), uint(1));
    };
}

// ---------------------------------------------------------------------------------------------
// UpdatePhysicalPageAddresses (.usf:153-222)
// ---------------------------------------------------------------------------------------------

/** Options of {@link createUpdatePhysicalPageAddressesKernels}. */
export interface IUpdatePhysicalPageAddressesOptions
    extends IVirtualShadowMapPageListKernelOptions {
    /**
     * The `HAS_CACHE_DATA` permutation (.usf:162 / :164-219): true keeps pages that the
     * `NextVirtualShadowMapData` mapping carries into this frame; false only zeroes the flags.
     */
    hasCacheData: boolean;
}

/** Result of {@link createUpdatePhysicalPageAddressesKernels}. */
export interface IUpdatePhysicalPageAddressesKernels {
    normal: IVirtualShadowMapGpuKernel;
    serial: IVirtualShadowMapGpuKernel;
    hasCacheData: boolean;
    /** `NextVirtualShadowMapDataCount` (VirtualShadowMapArray.cpp:2483). */
    nextVirtualShadowMapDataCount: TslNode;
}

/** `DivideAndRoundUp(GetMaxPhysicalPages(), DefaultCSGroupX)` (.cpp:2477-2485). */
export function getUpdatePhysicalPageAddressesDispatch(
    maxPhysicalPages: number
): [number, number, number] {
    return [divideAndRoundUp(maxPhysicalPages, VSM_GPU_DEFAULT_CS_GROUP_X), 1, 1];
}

/**
 * `UpdatePhysicalPageAddresses` (.usf:153-222) in both dispatches.
 *
 * The cache permutation is a compile-time replacement of the whole body (UE's `#if HAS_CACHE_DATA`)
 * and produces a second kernel variant; both variants are tested.
 */
export function createUpdatePhysicalPageAddressesKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    options: IUpdatePhysicalPageAddressesOptions
): IUpdatePhysicalPageAddressesKernels {
    const hasCacheData = options.hasCacheData;
    const shared = createPageListSharedUniforms(buffers.layout);
    const pageMeta = buffers.views("pageMeta").rw;
    // These views are only referenced by the cache permutation, so the no-cache kernel does not
    // bind them at all (UE declares them under the permutation as well).
    const nextMap = hasCacheData ? buffers.views("nextMap").ro : null;
    const prevPageRequestFlags = hasCacheData ? buffers.views("prevPageRequestFlags").ro : null;
    const nextVirtualShadowMapDataCount = uniform(0, "uint");

    const metaBase = (physicalPageIndex: TslNode) => physicalPageIndex.mul(uint(VSM_PPM_STRIDE));
    const readMeta = (physicalPageIndex: TslNode, field: number) =>
        pageMeta.element(metaBase(physicalPageIndex).add(uint(field)));
    const writeMeta = (physicalPageIndex: TslNode, field: number, value: TslNode) => {
        pageMeta.element(metaBase(physicalPageIndex).add(uint(field))).assign(value);
    };

    /** UE thread body for one `Index.x` (.usf:154-222). */
    const emitThread = (index: TslNode) => {
        const active = index.lessThan(uniforms.maxPhysicalPages);
        If(active, () => {
            const physicalPageIndex = index.toVar();
            if (!hasCacheData) {
                // #else branch (.usf:219-221).
                writeMeta(physicalPageIndex, VSM_PPM_FLAGS, uint(0));
                return;
            }

            const prevFlags = readMeta(physicalPageIndex, VSM_PPM_FLAGS).toVar();
            const prevMipLevel = readMeta(physicalPageIndex, VSM_PPM_MIP_LEVEL).toVar();
            const prevPageAddressX = readMeta(physicalPageIndex, VSM_PPM_PAGE_ADDRESS_X).toVar();
            const prevPageAddressY = readMeta(physicalPageIndex, VSM_PPM_PAGE_ADDRESS_Y).toVar();

            // FVSMPageOffset PrevGlobalPageOffset = FVSMPageOffset::Unpack(0u) (.usf:172).
            const prevGlobalIndex = uint(0).toVar();
            const keepPage = uint(0).toVar();

            If(prevFlags.notEqual(uint(0)), () => {
                // FVirtualShadowMapHandle::MakeFromId / IsValid / GetDataIndex (.usf:178-181).
                const prevVirtualShadowMapId = readMeta(
                    physicalPageIndex,
                    VSM_PPM_VIRTUAL_SHADOW_MAP_ID
                ).toVar();
                const idValid = prevVirtualShadowMapId.notEqual(uint(0xffffffff));
                If(
                    idValid.and(prevVirtualShadowMapId.lessThan(nextVirtualShadowMapDataCount)),
                    () => {
                        const prevGlobal = calcPageOffsetTexel(
                            uniforms,
                            prevVirtualShadowMapId,
                            prevMipLevel,
                            prevPageAddressX,
                            prevPageAddressY
                        );
                        prevGlobalIndex.assign(prevGlobal.index);
                        const nextBase = prevVirtualShadowMapId.mul(uint(4)).toVar();
                        const nextFlags = nextMap!.element(nextBase).toVar();

                        // Check if it maps to a valid virtual shadow map for which we wish to keep data
                        // (.usf:187-213).
                        If(
                            nextFlags.bitAnd(uint(VSM_NEXT_FLAG_KEEP_PAGE)).notEqual(uint(0)),
                            () => {
                                const nextVirtualShadowMapId = nextMap!
                                    .element(nextBase.add(uint(1)))
                                    .toVar();
                                const pageAddressOffsetX = nextMap!
                                    .element(nextBase.add(uint(2)))
                                    .toVar();
                                const pageAddressOffsetY = nextMap!
                                    .element(nextBase.add(uint(3)))
                                    .toVar();
                                // Clipmap panning; zeroed otherwise so safe (.usf:193-194).
                                const testPageAddressX = prevPageAddressX
                                    .toInt()
                                    .add(pageAddressOffsetX.toInt())
                                    .toVar();
                                const testPageAddressY = prevPageAddressY
                                    .toInt()
                                    .add(pageAddressOffsetY.toInt())
                                    .toVar();
                                If(
                                    isPageAddressValid(
                                        testPageAddressX,
                                        testPageAddressY,
                                        prevMipLevel
                                    ),
                                    () => {
                                        // Valid physical page in the cache (.usf:199-203).
                                        writeMeta(
                                            physicalPageIndex,
                                            VSM_PPM_VIRTUAL_SHADOW_MAP_ID,
                                            nextVirtualShadowMapId
                                        );
                                        writeMeta(
                                            physicalPageIndex,
                                            VSM_PPM_PAGE_ADDRESS_X,
                                            testPageAddressX.toUint()
                                        );
                                        writeMeta(
                                            physicalPageIndex,
                                            VSM_PPM_PAGE_ADDRESS_Y,
                                            testPageAddressY.toUint()
                                        );
                                        keepPage.assign(uint(1));
                                    }
                                );
                            }
                        );
                    }
                );
            });

            If(keepPage.notEqual(uint(0)), () => {
                // Propogate any invalidation flags from the previous page requests (.usf:206-215).
                // The lookup uses the page offset computed from the *previous* metadata, before the
                // clipmap-panning update above.
                const safePrevIndex = min(prevGlobalIndex, shared.pageTableElementCount.sub(1));
                const prevRequestFlags = prevPageRequestFlags!.element(safePrevIndex).toVar();
                const invalidationFlags = prevRequestFlags.bitAnd(
                    uint(VSM_EXTENDED_FLAG_ANY_INVALIDATED)
                );
                If(invalidationFlags.notEqual(uint(0)), () => {
                    writeMeta(physicalPageIndex, VSM_PPM_FLAGS, prevFlags.bitOr(invalidationFlags));
                });
            }).Else(() => {
                // Only need to zero out flags for it to be considered invalid (.usf:217-218).
                writeMeta(physicalPageIndex, VSM_PPM_FLAGS, uint(0));
            });
        });
    };

    const normalKernel = Fn(() => {
        const dispatchThreadId: TslNode = globalId;
        emitThread(dispatchThreadId.x);
    })().computeKernel([VSM_GPU_DEFAULT_CS_GROUP_X, 1, 1]);

    const serialKernel = Fn(() => {
        vsmLoop(
            { start: uint(0), end: uniforms.maxPhysicalPages, type: "uint" },
            ({ i: index }) => {
                emitThread(index);
            }
        );
    })().computeKernel([1, 1, 1]);

    return {
        normal: {
            kernel: normalKernel,
            dispatch: getUpdatePhysicalPageAddressesDispatch(buffers.layout.maxPhysicalPages),
            serial: false
        },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true },
        hasCacheData,
        nextVirtualShadowMapDataCount
    };
}

// ---------------------------------------------------------------------------------------------
// UpdatePhysicalPages (.usf:234-473)
// ---------------------------------------------------------------------------------------------

/** Options of {@link createUpdatePhysicalPagesKernels}. */
export interface IUpdatePhysicalPagesOptions extends IVirtualShadowMapPageListKernelOptions {
    /** `HAS_CACHE_DATA` permutation (.usf:239 / :260-437). */
    hasCacheData: boolean;
    /**
     * `VSM_GENERATE_STATS` permutation (VirtualShadowMapStats.ush). Off (the default) removes the
     * stats binding; the kernel needs 9 storage bindings with stats and 8 without.
     */
    generateStats?: boolean;
}

/** Result of {@link createUpdatePhysicalPagesKernels}. */
export interface IUpdatePhysicalPagesKernels {
    normal: IVirtualShadowMapGpuKernel;
    serial: IVirtualShadowMapGpuKernel;
    hasCacheData: boolean;
    generateStats: boolean;
    /** `VirtualShadowMap.SceneFrameNumber`. */
    sceneFrameNumber: TslNode;
    /** `GVSMMaxPageAgeSinceLastRequest` (.cpp:3296). */
    maxPageAgeSinceLastRequest: TslNode;
    bDynamicPageInvalidation: TslNode;
    bAllocateViaLRU: TslNode;
    deferredInvalidationBudget: TslNode;
}

/** `DivideAndRoundUp(GetMaxPhysicalPages(), DefaultCSGroupX)` (.cpp:3305-3311). */
export function getUpdatePhysicalPagesDispatch(maxPhysicalPages: number): [number, number, number] {
    return [divideAndRoundUp(maxPhysicalPages, VSM_GPU_DEFAULT_CS_GROUP_X), 1, 1];
}

/**
 * `UpdatePhysicalPages` (.usf:234-473) in both dispatches.
 *
 * The kernel is the branch-heaviest one of the page management family: requested / unreferenced /
 * too old / dynamic-only invalidation / full invalidation / bSkipDynamicInvalidations / deferred
 * budget 0, -1, > 0 / FORCE_CACHED / LRU slot. The twin covers the same branches; every one of
 * them has a GPU scenario (`VirtualShadowMapGpuPageListTest.ts`).
 */
export function createUpdatePhysicalPagesKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    options: IUpdatePhysicalPagesOptions
): IUpdatePhysicalPagesKernels {
    const hasCacheData = options.hasCacheData;
    const generateStats = options.generateStats === true;
    const useSubgroups = options.useSubgroups !== false;

    const pageMeta = buffers.views("pageMeta").rw;
    const pageLists = buffers.views("pageLists").atomic;
    const pageTable = buffers.views("pageTable").rw;
    const pageFlags = buffers.views("pageFlags").rw;
    const pageRequestFlags = buffers.views("pageRequestFlags").ro;
    const prevPageLists = buffers.views("prevPageLists").ro;
    const dirtyPageFlags = buffers.views("dirtyPageFlags").atomic;
    const stats = generateStats ? buffers.views("stats").atomic : null;

    const sceneFrameNumber = uniform(0, "uint");
    const maxPageAgeSinceLastRequest = uniform(0, "int");
    const bDynamicPageInvalidation = uniform(1, "int");
    const bAllocateViaLRU = uniform(1, "int");
    const deferredInvalidationBudget = uniform(-1, "int");

    const maxPhysicalPagesInt = uniforms.maxPhysicalPages.toInt();
    const listStart = (pageList: number) => uint(pageList).mul(uniforms.physicalPageListStride);
    const listCounter = (pageList: number) => listStart(pageList).add(uniforms.maxPhysicalPages);
    const listItemPointer = (pageList: number, index: TslNode) =>
        pageLists.element(listStart(pageList).add(index));

    const metaBase = (physicalPageIndex: TslNode) => physicalPageIndex.mul(uint(VSM_PPM_STRIDE));
    const readMeta = (physicalPageIndex: TslNode, field: number) =>
        pageMeta.element(metaBase(physicalPageIndex).add(uint(field)));
    const writeMeta = (physicalPageIndex: TslNode, field: number, value: TslNode) => {
        pageMeta.element(metaBase(physicalPageIndex).add(uint(field))).assign(value);
    };
    const incStat = generateStats ? createStatIncrement(stats!) : (_stat: number) => {};

    /**
     * `PushPhysicalPageList` (.usf:71-87) hoisted to uniform control flow. `activeMask` is 1 for a
     * lane that executes UE's call, 0 otherwise. Returns the counter value before this lane's own
     * addition (UE's `Offset`).
     */
    const pushPhysicalPageList = (
        pageList: number,
        physicalPageIndex: TslNode,
        activeMask: TslNode
    ) => {
        const offset = waveInterlockedAddScalar(
            pageLists.element(listCounter(pageList)),
            intBoolMask(activeMask.notEqual(uint(0))),
            { useSubgroups, elementType: "int" }
        ).original.toVar();
        // The write itself stays behind the exact UE guards.
        If(activeMask.notEqual(uint(0)), () => {
            If(offset.lessThan(maxPhysicalPagesInt), () => {
                atomicStore(listItemPointer(pageList, offset.toUint()), physicalPageIndex);
            });
        });
        return offset;
    };

    /** UE thread body for one physical page list index (.usf:235-473). */
    const emitThread = (physicalPageListIndex: TslNode) => {
        const active = physicalPageListIndex.lessThan(uniforms.maxPhysicalPages).toVar();

        // PhysicalPageIndex = PhysicalPageListIndex by default (.usf:250).
        const physicalPageIndex = int(0).toVar();
        const pageIndexValid = uint(1).toVar();
        If(active, () => {
            if (hasCacheData) {
                If(bAllocateViaLRU.notEqual(int(0)), () => {
                    // LastFrameLRUList[PhysicalPageListIndex] (.usf:261-267).
                    const prevItem = prevPageLists
                        .element(listStart(PHYSICAL_PAGE_LIST_REQUESTED).add(physicalPageListIndex))
                        .toVar();
                    physicalPageIndex.assign(prevItem);
                    // UE relies on the previous frame's REQUESTED list being a full valid
                    // permutation (`checkSlow` only); the twin skips out-of-range entries, so the
                    // serial kernel has to skip them too to stay bit-identical.
                    pageIndexValid.assign(
                        boolMask(
                            prevItem
                                .greaterThanEqual(int(0))
                                .and(prevItem.lessThan(maxPhysicalPagesInt))
                        )
                    );
                }).Else(() => {
                    physicalPageIndex.assign(physicalPageListIndex.toInt());
                });
            } else {
                physicalPageIndex.assign(physicalPageListIndex.toInt());
            }
        });

        const enabled = active.and(pageIndexValid.notEqual(uint(0))).toVar();
        const metaIndex = select(enabled, physicalPageIndex, int(0)).toUint();

        const nextPhysicalFlags = uint(0).toVar();
        const requestedPushMask = uint(0).toVar();
        const deferredSlotMask = uint(0).toVar();
        let deferredSlotResult: { original: TslNode; added: TslNode } | null = null;

        if (hasCacheData) {
            const prevFlags = readMeta(metaIndex, VSM_PPM_FLAGS).toVar();
            const prevMipLevel = readMeta(metaIndex, VSM_PPM_MIP_LEVEL).toVar();
            const prevPageAddressX = readMeta(metaIndex, VSM_PPM_PAGE_ADDRESS_X).toVar();
            const prevPageAddressY = readMeta(metaIndex, VSM_PPM_PAGE_ADDRESS_Y).toVar();
            const prevVirtualShadowMapId = readMeta(
                metaIndex,
                VSM_PPM_VIRTUAL_SHADOW_MAP_ID
            ).toVar();
            const prevLastRequestedSceneFrame = readMeta(
                metaIndex,
                VSM_PPM_LAST_REQUESTED_SCENE_FRAME_NUMBER
            ).toVar();

            const idValid = prevVirtualShadowMapId.notEqual(uint(0xffffffff));
            const safeVirtualShadowMapId = min(
                prevVirtualShadowMapId,
                uint(buffers.layout.numShadowMapSlots - 1)
            );
            const globalPageOffset = calcPageOffsetTexel(
                uniforms,
                prevVirtualShadowMapId,
                prevMipLevel,
                prevPageAddressX,
                prevPageAddressY
            );
            const safeGlobalPageOffset = min(
                globalPageOffset.index,
                uint(buffers.layout.pageTableElementCount - 1)
            );
            const requestFlagsRaw = pageRequestFlags.element(safeGlobalPageOffset).toVar();
            const requestFlags = select(
                prevFlags.notEqual(uint(0)).and(idValid),
                requestFlagsRaw,
                uint(0)
            ).toVar();
            const bRequestedThisFrame = requestFlags.notEqual(uint(0));

            const projectionFlags = readProjectionWord(
                buffers,
                uniforms,
                safeVirtualShadowMapId,
                VSM_PSD_DECODE_OFFSET_FLAGS
            );
            // A meta entry without a valid id has no projection data; UE would read whatever the
            // id maps to. Mask the derived flags so a run stays deterministic (tests never seed
            // that state).
            const projectionFlagsSafe = select(
                prevFlags.notEqual(uint(0)).and(idValid),
                projectionFlags,
                uint(0)
            );
            const bUnreferenced = projectionFlagsSafe
                .bitAnd(uint(VSM_PROJ_FLAG_UNREFERENCED))
                .notEqual(uint(0));
            const bForceCacheDynamicCoarse = projectionFlagsSafe
                .bitAnd(uint(VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE))
                .notEqual(uint(0));
            const bUseReceiverMask = projectionFlagsSafe
                .bitAnd(uint(VSM_PROJ_FLAG_USE_RECEIVER_MASK))
                .notEqual(uint(0));
            const bUnCached = projectionFlagsSafe
                .bitAnd(uint(VSM_PROJ_FLAG_UNCACHED))
                .notEqual(uint(0));

            // int(VirtualShadowMap.SceneFrameNumber - PrevMetaData.LastRequestedSceneFrameNumber)
            // (.usf:294): uint subtraction, then a bit-preserving int cast.
            const physicalPageRequestedAge = sceneFrameNumber
                .sub(prevLastRequestedSceneFrame)
                .toInt()
                .toVar();

            // .usf:300-302.
            const live = prevFlags
                .notEqual(uint(0))
                .and(
                    bRequestedThisFrame
                        .or(bUnreferenced)
                        .or(physicalPageRequestedAge.lessThanEqual(maxPageAgeSinceLastRequest))
                )
                .and(enabled)
                .toVar();
            const unreferencedBranch = live
                .and(bRequestedThisFrame.not().or(bUnreferenced))
                .toVar();
            const requestedBranch = live.and(bRequestedThisFrame).and(bUnreferenced.not()).toVar();

            const requestAuxFlags = requestFlags.bitAnd(uint(VSM_FLAG_AUX_MASK)).toVar();
            const requestDetailGeometryFlag = requestFlags
                .bitAnd(uint(VSM_FLAG_DETAIL_GEOMETRY))
                .toVar();
            const bIsStaticInvalidated = prevFlags
                .bitAnd(uint(VSM_EXTENDED_FLAG_INVALIDATE_STATIC))
                .notEqual(uint(0))
                .toVar();
            // .usf:308-310.
            const bSkipDynamicInvalidations = prevVirtualShadowMapId
                .lessThan(uint(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS))
                .or(
                    requestDetailGeometryFlag
                        .equal(uint(0))
                        .and(bForceCacheDynamicCoarse)
                        .and(bIsStaticInvalidated.not())
                )
                .toVar();

            // The deferred-invalidation budget slot is an atomic consumed only for the candidates;
            // hoist the wave aggregation and feed it a 0/1 mask (.usf:365-383). The result is used
            // by the requested branch below.
            deferredSlotMask.assign(
                boolMask(
                    requestedBranch
                        .and(bDynamicPageInvalidation.notEqual(int(0)))
                        .and(bSkipDynamicInvalidations.not())
                        .and(
                            prevFlags
                                .bitAnd(uint(VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION))
                                .notEqual(uint(0))
                        )
                        .and(deferredInvalidationBudget.greaterThan(int(0)))
                )
            );
            deferredSlotResult = waveInterlockedAddScalar(
                dirtyPageFlags.element(
                    uniforms.maxPhysicalPages.mul(uint(VSM_DIRTY_PAGE_FLAGS_NUM_SLICES))
                ),
                deferredSlotMask,
                { useSubgroups, elementType: "uint" }
            );

            // .usf:313-315 metadata refresh happens for every kept page.
            If(live, () => {
                writeMeta(metaIndex, VSM_PPM_VIRTUAL_SHADOW_MAP_ID, prevVirtualShadowMapId);
                writeMeta(metaIndex, VSM_PPM_PAGE_ADDRESS_X, prevPageAddressX);
                writeMeta(metaIndex, VSM_PPM_PAGE_ADDRESS_Y, prevPageAddressY);
            });

            // Unreferenced branch (.usf:317-330).
            If(unreferencedBranch, () => {
                nextPhysicalFlags.assign(prevFlags.bitOr(uint(VSM_EXTENDED_FLAG_UNREFERENCED)));
                // We only want to set ALLOCATED so that it gets picked up by invalidation, but not
                // by any rendering this frame (.usf:326).
                pageFlags.element(safeGlobalPageOffset).assign(uint(VSM_FLAG_ALLOCATED));
            });

            // Requested branch (.usf:332-433 + :435-467).
            If(requestedBranch, () => {
                const nextPageFlags = uint(VSM_FLAG_ALLOCATED).toVar();
                const keepDeferredInvalidationFlag = uint(0).toVar();

                If(
                    bDynamicPageInvalidation.notEqual(int(0)).and(bSkipDynamicInvalidations.not()),
                    () => {
                        If(
                            prevFlags
                                .bitAnd(uint(VSM_EXTENDED_FLAG_ANY_INVALIDATED))
                                .notEqual(uint(0)),
                            () => {
                                If(
                                    prevFlags
                                        .bitAnd(uint(VSM_EXTENDED_FLAG_INVALIDATE_STATIC))
                                        .equal(uint(0)),
                                    () => {
                                        // ONLY dynamic is invalidated (.usf:340).
                                        nextPageFlags.assign(
                                            nextPageFlags.bitOr(uint(VSM_FLAG_DYNAMIC_UNCACHED))
                                        );
                                    }
                                ).Else(() => {
                                    // Invalidate both (.usf:345).
                                    nextPageFlags.assign(
                                        nextPageFlags.bitOr(uint(VSM_FLAG_ANY_UNCACHED))
                                    );
                                });
                            }
                        );

                        If(
                            prevFlags
                                .bitAnd(uint(VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION))
                                .notEqual(uint(0)),
                            () => {
                                // bWithinBudget (.usf:357-383): budget < 0 is unbounded, 0 is
                                // disabled, > 0 grants a slot from the hoisted atomic counter.
                                const withinBudget = select(
                                    deferredInvalidationBudget.lessThan(int(0)),
                                    uint(1),
                                    select(
                                        deferredInvalidationBudget.equal(int(0)),
                                        uint(0),
                                        boolMask(
                                            deferredSlotResult!.original.lessThan(
                                                deferredInvalidationBudget.toUint()
                                            )
                                        )
                                    )
                                ).toVar();
                                If(withinBudget.notEqual(uint(0)), () => {
                                    nextPageFlags.assign(
                                        nextPageFlags.bitOr(uint(VSM_FLAG_ANY_UNCACHED))
                                    );
                                }).Else(() => {
                                    keepDeferredInvalidationFlag.assign(uint(1));
                                });
                            }
                        );

                        // Always invalidate dynamic when using receiver mask (.usf:385-389).
                        If(bUseReceiverMask, () => {
                            nextPageFlags.assign(
                                nextPageFlags.bitOr(uint(VSM_FLAG_DYNAMIC_UNCACHED))
                            );
                        });
                    }
                ).Else(() => {
                    keepDeferredInvalidationFlag.assign(
                        boolMask(
                            prevFlags
                                .bitAnd(uint(VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION))
                                .notEqual(uint(0))
                        )
                    );
                });

                const physicalPageAuxFlags = prevFlags.bitAnd(uint(VSM_FLAG_AUX_MASK)).toVar();
                // bRequestedThisFrame is necessarily true in this branch (.usf:391).
                incStat(VSM_STAT_REQUESTED_THIS_FRAME_PAGES);
                writeMeta(metaIndex, VSM_PPM_LAST_REQUESTED_SCENE_FRAME_NUMBER, sceneFrameNumber);

                // If the detail geometry flag doesn't match the cached page we treat it as a full
                // invalidation (.usf:399-403).
                If(requestAuxFlags.notEqual(physicalPageAuxFlags), () => {
                    nextPageFlags.assign(
                        nextPageFlags.bitOr(
                            uint(VSM_FLAG_STATIC_UNCACHED | VSM_FLAG_DYNAMIC_UNCACHED)
                        )
                    );
                    physicalPageAuxFlags.assign(requestAuxFlags);
                });

                If(nextPageFlags.bitAnd(uint(VSM_FLAG_STATIC_UNCACHED)).notEqual(uint(0)), () => {
                    incStat(VSM_STAT_STATIC_INVALIDATED_PAGES);
                }).Else(() => {
                    incStat(VSM_STAT_STATIC_CACHED_PAGES);
                });
                If(nextPageFlags.bitAnd(uint(VSM_FLAG_DYNAMIC_UNCACHED)).notEqual(uint(0)), () => {
                    incStat(VSM_STAT_DYNAMIC_INVALIDATED_PAGES);
                }).Else(() => {
                    incStat(VSM_STAT_DYNAMIC_CACHED_PAGES);
                });

                nextPageFlags.assign(nextPageFlags.bitOr(physicalPageAuxFlags));

                const physicalFlags = select(
                    bUnCached,
                    uint(VSM_EXTENDED_FLAG_VIEW_UNCACHED),
                    uint(0)
                );
                nextPhysicalFlags.assign(
                    nextPageFlags
                        .bitOr(physicalFlags)
                        // Maintain any previous initialized flags (.usf:424).
                        .bitOr(prevFlags.bitAnd(uint(VSM_EXTENDED_FLAG_ANY_INITIALIZED)))
                        .bitOr(
                            select(
                                keepDeferredInvalidationFlag.notEqual(uint(0)),
                                uint(VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION),
                                uint(0)
                            )
                        )
                        .toVar()
                );

                // bPageValidForRendering is captured *before* the FORCE_CACHED flag is added
                // (.usf:426-433), and that flag never reaches the physical metadata.
                const bPageValidForRendering = nextPageFlags
                    .bitAnd(uint(VSM_FLAG_ANY_UNCACHED))
                    .notEqual(uint(0))
                    .toVar();
                If(
                    bSkipDynamicInvalidations
                        .not()
                        .and(
                            prevFlags.bitAnd(uint(VSM_EXTENDED_FLAG_FORCE_CACHED)).notEqual(uint(0))
                        ),
                    () => {
                        // NOTE: WPO can only ever be dynamic cached (.usf:441-444).
                        nextPageFlags.assign(nextPageFlags.bitOr(uint(VSM_FLAG_DYNAMIC_UNCACHED)));
                        incStat(VSM_STAT_WPO_CONSIDERED_PAGES);
                    }
                );

                const physicalPageAddress = physicalIndexToPageAddress(
                    uniforms,
                    physicalPageIndex.toUint()
                );
                pageTable.element(safeGlobalPageOffset).assign(
                    // .usf:452: the third argument is a hardcoded `false`; an already mapped
                    // page is never re-encoded as a secondary request. (The twin does the same
                    // at reference/VirtualShadowMapPhysicalPageManagement.ts:550-559.)
                    encodePageTable(
                        physicalPageAddress.x,
                        physicalPageAddress.y,
                        bPageValidForRendering,
                        uint(0).notEqual(uint(0))
                    )
                );
                pageFlags.element(safeGlobalPageOffset).assign(nextPageFlags);
            });

            requestedPushMask.assign(boolMask(requestedBranch));
        }

        // ---------------------------------------------------------------------------------
        // Hoisted wave operations (uniform control flow)
        // ---------------------------------------------------------------------------------

        // PushPhysicalPageList(PHYSICAL_PAGE_LIST_REQUESTED, PhysicalPageIndex) (.usf:394).
        pushPhysicalPageList(PHYSICAL_PAGE_LIST_REQUESTED, physicalPageIndex, requestedPushMask);
        // PushPhysicalPageList(PHYSICAL_PAGE_LIST_EMPTY, PhysicalPageIndex) (.usf:455-459).
        const emptyPushMask = boolMask(enabled.and(nextPhysicalFlags.equal(uint(0))));
        pushPhysicalPageList(PHYSICAL_PAGE_LIST_EMPTY, physicalPageIndex, emptyPushMask);
        If(emptyPushMask.notEqual(uint(0)), () => {
            incStat(VSM_STAT_EMPTY_PAGES);
        });

        If(enabled, () => {
            // OutPhysicalPageMetaData[PhysicalPageIndex].Flags = NextPhysicalFlags (.usf:462).
            writeMeta(metaIndex, VSM_PPM_FLAGS, nextPhysicalFlags);
            // Write out the LRU list while maintaining order (.usf:464-466).
            const removed = requestedPushMask
                .notEqual(uint(0))
                .or(nextPhysicalFlags.equal(uint(0)));
            atomicStore(
                listItemPointer(PHYSICAL_PAGE_LIST_LRU, physicalPageListIndex),
                select(removed, int(INDEX_NONE), physicalPageIndex)
            );
        });
    };

    const normalKernel = Fn(() => {
        const dispatchThreadId: TslNode = globalId;
        emitThread(dispatchThreadId.x);
    })().computeKernel([VSM_GPU_DEFAULT_CS_GROUP_X, 1, 1]);

    const serialKernel = Fn(() => {
        vsmLoop(
            { start: uint(0), end: uniforms.maxPhysicalPages, type: "uint" },
            ({ i: index }) => {
                emitThread(index);
            }
        );
    })().computeKernel([1, 1, 1]);

    return {
        normal: {
            kernel: normalKernel,
            dispatch: getUpdatePhysicalPagesDispatch(buffers.layout.maxPhysicalPages),
            serial: false
        },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true },
        hasCacheData,
        generateStats,
        sceneFrameNumber,
        maxPageAgeSinceLastRequest,
        bDynamicPageInvalidation,
        bAllocateViaLRU,
        deferredInvalidationBudget
    };
}

// ---------------------------------------------------------------------------------------------
// PackAvailablePages (.usf:682-722)
// ---------------------------------------------------------------------------------------------

/** Options of {@link createPackAvailablePagesKernels}. */
export interface IPackAvailablePagesOptions {
    /** Threads in the single UE group: 1024 (`NUM_THREADS_PER_GROUP`) or the 256 x 4 fallback. */
    numThreadsPerGroup: number;
}

/** Result of {@link createPackAvailablePagesKernels}. */
export interface IPackAvailablePagesKernels {
    normal: IVirtualShadowMapGpuKernel;
    serial: IVirtualShadowMapGpuKernel;
    numThreadsPerGroup: number;
    /** Rounds the 1024-element chunk is split into (1 for 1024, 4 for 256). */
    roundsPerChunk: number;
    /** Total rounds over the whole pool (`ceil(Max / 1024) * roundsPerChunk`). */
    rounds: number;
}

/** PackAvailablePages always dispatches one group (VirtualShadowMapArray.cpp:3330-3345). */
export function getPackAvailablePagesDispatch(): [number, number, number] {
    return [1, 1, 1];
}

/**
 * `PackAvailablePages` (.usf:682-722).
 *
 * The parallel form is exactly UE's: `ThreadGroupPrefixSum(SumValue, GroupIndex, GroupCount)` over
 * the uniform `GroupStart` loop, with `TotalCount` carried between rounds. The 1024-thread group is
 * the production dispatch; the 256 x 4 variant scans the same 1024-element chunk in four rounds
 * (same offsets, same result).
 *
 * The serial form walks the list ascending in one thread: the elements past `MaxPhysicalPages` are
 * `INDEX_NONE` by the caller-side select (.usf:699-703) and produce no write, so one sequential
 * pass over `[0, Max)` visits exactly the same elements with the same running total.
 */
export function createPackAvailablePagesKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    options: IPackAvailablePagesOptions
): IPackAvailablePagesKernels {
    const numThreadsPerGroup = options.numThreadsPerGroup;
    if (
        numThreadsPerGroup !== VSM_PACK_AVAILABLE_PAGES_NUM_THREADS &&
        numThreadsPerGroup !== VSM_PACK_AVAILABLE_PAGES_FALLBACK_THREADS
    ) {
        throw new Error(
            `PackAvailablePages supports ${VSM_PACK_AVAILABLE_PAGES_NUM_THREADS} or ` +
                `${VSM_PACK_AVAILABLE_PAGES_FALLBACK_THREADS} threads per group, got ` +
                `${numThreadsPerGroup}`
        );
    }
    const roundsPerChunk = VSM_PACK_AVAILABLE_PAGES_NUM_THREADS / numThreadsPerGroup;
    const rounds =
        Math.ceil(buffers.layout.maxPhysicalPages / VSM_PACK_AVAILABLE_PAGES_NUM_THREADS) *
        roundsPerChunk;

    const pageLists = buffers.views("pageLists").atomic;
    const listStart = (pageList: number) => uint(pageList).mul(uniforms.physicalPageListStride);
    const listItemPointer = (pageList: number, index: TslNode) =>
        pageLists.element(listStart(pageList).add(index));
    const readListItem = (pageList: number, index: TslNode) =>
        atomicLoad(listItemPointer(pageList, index));
    const setPhysicalPageListCount = (pageList: number, count: TslNode) => {
        // The atomic pointer has to be a storage element access; a bare address expression is not
        // addressable in WGSL (`cannot take the address of value of type 'u32'`).
        atomicStore(pageLists.element(listStart(pageList).add(uniforms.maxPhysicalPages)), count);
    };

    // Local thread index of the 1024-thread group the prefix-sum helper scans. The helper walks
    // one chunk of `numThreadsPerGroup` per round; four 256-thread rounds equal one 1024-thread
    // UE `GroupStart` iteration and carry `TotalCount` the same way.
    const normalKernel = Fn(() => {
        const groupIndex = (globalId.x as TslNode).toVar();
        const result = threadGroupPrefixSum(
            groupIndex,
            elementIndex => {
                // ListIndex = GroupStart + GroupIndex (.usf:699-701); the helper's element index
                // already includes the round offset.
                const inRange = elementIndex.lessThan(uniforms.maxPhysicalPages);
                const safeIndex = select(
                    inRange,
                    elementIndex,
                    uniforms.maxPhysicalPages.sub(uint(1))
                );
                const item = readListItem(PHYSICAL_PAGE_LIST_LRU, safeIndex).toVar();
                return select(inRange.and(item.notEqual(int(INDEX_NONE))), uint(1), uint(0));
            },
            (elementIndex, offset, value) => {
                // `value` is 0 for the caller-side `ListIndex < Max ? item : INDEX_NONE` slots
                // (.usf:699-703); those reads land on the counter / next list, so the write has to
                // be gated by the value, not by the raw item.
                If(value.notEqual(uint(0)), () => {
                    const item = readListItem(PHYSICAL_PAGE_LIST_LRU, elementIndex).toVar();
                    atomicStore(listItemPointer(PHYSICAL_PAGE_LIST_AVAILABLE, offset), item);
                });
            },
            { numThreadsPerGroup, rounds }
        );
        If(groupIndex.equal(uint(0)), () => {
            // Set total number (.usf:720-721).
            setPhysicalPageListCount(PHYSICAL_PAGE_LIST_AVAILABLE, result.groupSum);
        });
    })().computeKernel([numThreadsPerGroup, 1, 1]);

    const serialKernel = Fn(() => {
        const totalCount = uint(0).toVar();
        vsmLoop(
            {
                start: uint(0),
                end: uniforms.maxPhysicalPages,
                type: "uint",
                name: "listIndex"
            },
            ({ listIndex }) => {
                const item = readListItem(PHYSICAL_PAGE_LIST_LRU, listIndex).toVar();
                If(item.notEqual(int(INDEX_NONE)), () => {
                    atomicStore(listItemPointer(PHYSICAL_PAGE_LIST_AVAILABLE, totalCount), item);
                    totalCount.addAssign(uint(1));
                });
            }
        );
        setPhysicalPageListCount(PHYSICAL_PAGE_LIST_AVAILABLE, totalCount);
    })().computeKernel([1, 1, 1]);

    return {
        normal: {
            kernel: normalKernel,
            dispatch: getPackAvailablePagesDispatch(),
            serial: false
        },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true },
        numThreadsPerGroup,
        roundsPerChunk,
        rounds
    };
}

// ---------------------------------------------------------------------------------------------
// AllocateNewPageMappings (.usf:475-541, worker :649-666, entry :671-679)
// ---------------------------------------------------------------------------------------------

/** Options of {@link createAllocateNewPageMappingsKernels}. */
export interface IAllocateNewPageMappingsOptions extends IVirtualShadowMapPageListKernelOptions {
    /**
     * `false` = dispatch-stride bin (bin 0: one VSM id per workgroup, uniform loops);
     * `true` = thread-per-id bin (bin 3: the VSM id varies per lane).
     */
    useThreadPerId: boolean;
    /** `VSM_GENERATE_STATS`; off by default (8 storage bindings instead of 9). */
    generateStats?: boolean;
}

/** Result of {@link createAllocateNewPageMappingsKernels}. */
export interface IAllocateNewPageMappingsKernels {
    normal: IVirtualShadowMapGpuKernel;
    serial: IVirtualShadowMapGpuKernel;
    useThreadPerId: boolean;
    useSubgroups: boolean;
    generateStats: boolean;
    /** `VirtualShadowMapIdsOffset` / `NumVirtualShadowMapIds` / `PerPageDispatchDimXY`. */
    virtualShadowMapIdsOffset: TslNode;
    numVirtualShadowMapIds: TslNode;
    perPageDispatchDimXY: TslNode;
    /** Id the serial kernel runs for (the twin loops the ids one by one). */
    serialVirtualShadowMapId: TslNode;
    /** `VirtualShadowMap.SceneFrameNumber`. */
    sceneFrameNumber: TslNode;
    /** Applies one `IVirtualShadowMapPerPagePass` to the normal kernel's uniforms. */
    setPerPagePass: (pass: {
        idsOffset: number;
        numIds: number;
        perPageDispatchDimXY: number;
        useThreadPerId: boolean;
    }) => void;
}

/**
 * `AllocateNewPageMappingsCS` (.usf:671-679) with `FAllocateNewPageMappingsWorker::Run`
 * (.usf:649-666) and the shared `AllocateNewPageMappings` body (.usf:475-541).
 *
 * Wave path: this kernel always uses UE's per-lane `InterlockedAdd` fallback
 * (WaveOpUtil.ush:127-147).
 *
 * The reason is the *loop start and stride*, not the storage-read loop bound: a loop whose bounds
 * are derived from a storage read at a uniform index is accepted by Tint (verified by the reviewer
 * with a discriminating experiment). What Tint rejects is divergent per-lane iteration counts and
 * ids inside the loop body:
 *   - bin 0 starts each lane's page walk at its own `(globalId.x, globalId.y)` and strides by
 *     `PerPageDispatchDimXY`, so two lanes of one subgroup run the loop a different number of
 *     times;
 *   - bin 3 reads a different `VirtualShadowMapIds[...]` per lane.
 * In both cases `subgroupBroadcastFirst` sits in non-uniform control flow ("must only be called
 * from subgroup uniform control flow"); the 1x1x1 serial walk is rejected as well because the
 * loop nest is the same shape. Forcing a fixed 128x128x8 loop with per-iteration masks would be
 * far more expensive than the atomic fallback. The subgroup path itself is exercised by
 * UpdatePhysicalPages (top-level wave calls) and the standalone wave-op tests.
 */
export function createAllocateNewPageMappingsKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    options: IAllocateNewPageMappingsOptions
): IAllocateNewPageMappingsKernels {
    const useThreadPerId = options.useThreadPerId;
    if (options.useSubgroups === true) {
        throw new Error(
            "AllocateNewPageMappings cannot use the subgroup path: its dynamically bounded page " +
                "loops are not WGSL uniform control flow. Use the per-lane fallback."
        );
    }
    // See the factory comment: the page loops are not uniform control flow, so only UE's per-lane
    // fallback is expressible here.
    const useSubgroups = false;
    const generateStats = options.generateStats === true;
    const shared = createPageListSharedUniforms(buffers.layout);

    const pageMeta = buffers.views("pageMeta").rw;
    const pageLists = buffers.views("pageLists").atomic;
    const pageTable = buffers.views("pageTable").rw;
    const pageFlags = buffers.views("pageFlags").rw;
    const pageRequestFlags = buffers.views("pageRequestFlags").ro;
    const vsmIds = buffers.views("vsmIds").ro;
    const stats = generateStats ? buffers.views("stats").atomic : null;

    const virtualShadowMapIdsOffset = uniform(0, "uint");
    const numVirtualShadowMapIds = uniform(0, "uint");
    const perPageDispatchDimXY = uniform(VSM_GPU_PER_PAGE_THREAD_GROUP_SIZE_XY, "uint");
    const serialVirtualShadowMapId = uniform(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS, "uint");
    const sceneFrameNumber = uniform(0, "uint");

    const listStart = (pageList: number) => uint(pageList).mul(uniforms.physicalPageListStride);
    const listItemPointer = (pageList: number, index: TslNode) =>
        pageLists.element(listStart(pageList).add(index));
    const listCounter = (pageList: number) =>
        pageLists.element(listStart(pageList).add(uniforms.maxPhysicalPages));

    const metaBase = (physicalPageIndex: TslNode) => physicalPageIndex.mul(uint(VSM_PPM_STRIDE));
    const readMeta = (physicalPageIndex: TslNode, field: number) =>
        pageMeta.element(metaBase(physicalPageIndex).add(uint(field)));
    const writeMeta = (physicalPageIndex: TslNode, field: number, value: TslNode) => {
        pageMeta.element(metaBase(physicalPageIndex).add(uint(field))).assign(value);
    };
    const incStat = generateStats ? createStatIncrement(stats!) : (_stat: number) => {};

    /** Per-page dispatch mip range (VirtualShadowMapPerPageDispatch.ush:79-99). */
    const calcMipLevelRange = (virtualShadowMapId: TslNode) => {
        const isSinglePage = virtualShadowMapId.lessThan(uint(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS));
        const minMipLevel = readProjectionWord(
            buffers,
            uniforms,
            virtualShadowMapId,
            VSM_PSD_DECODE_OFFSET_MIN_MIP_LEVEL
        );
        const lightType = readProjectionWord(
            buffers,
            uniforms,
            virtualShadowMapId,
            VSM_PSD_DECODE_OFFSET_LIGHT_TYPE
        );
        return {
            // Single-page maps visit the last mip only: [VSM_MAX_MIP_LEVELS - 1,
            // VSM_MAX_MIP_LEVELS) (VirtualShadowMapPerPageDispatch.ush:79-99).
            mipLevelStart: select(isSinglePage, uint(VSM_MAX_MIP_LEVELS - 1), minMipLevel).toVar(),
            mipLevelEnd: select(
                isSinglePage,
                uint(VSM_MAX_MIP_LEVELS),
                select(lightType.equal(uint(0)), uint(1), uint(VSM_MAX_MIP_LEVELS))
            ).toVar()
        };
    };

    /** `AllocateNewPageMappings(...)` for one page (.usf:475-541). */
    const emitPage = (
        virtualShadowMapHandleId: TslNode,
        mipLevel: TslNode,
        pageAddressX: TslNode,
        pageAddressY: TslNode
    ) => {
        const pageOffset = calcPageOffsetTexel(
            uniforms,
            virtualShadowMapHandleId,
            mipLevel,
            pageAddressX,
            pageAddressY
        );
        const safePageOffset = min(pageOffset.index, shared.pageTableElementCount.sub(1));
        const requestFlags = pageRequestFlags.element(safePageOffset).toVar();
        const pageFlagsValue = pageFlags.element(safePageOffset).toVar();

        const wantsAllocation = requestFlags
            .notEqual(uint(0))
            .and(pageFlagsValue.bitAnd(uint(VSM_PAGE_FLAGS_BITS_MASK)).equal(uint(0)))
            .toVar();

        // PopPhysicalPageList(PHYSICAL_PAGE_LIST_AVAILABLE) (.usf:90-105, called .usf:492).
        // Hoisted: the mask makes inactive lanes contribute nothing.
        const popResult = waveInterlockedAddScalar(
            listCounter(PHYSICAL_PAGE_LIST_AVAILABLE),
            select(wantsAllocation, int(-1), int(0)),
            { useSubgroups, elementType: "int" }
        );
        const popOffset = popResult.original.sub(int(1)).toVar();
        const popInRange = popOffset.greaterThanEqual(int(0)).toVar();
        const safePopOffset = min(
            max(popOffset, int(0)),
            uniforms.maxPhysicalPages.toInt().sub(int(1))
        );
        const poppedItem = atomicLoad(
            listItemPointer(PHYSICAL_PAGE_LIST_AVAILABLE, safePopOffset.toUint())
        ).toVar();
        // PopPhysicalPageList returns INDEX_NONE when the counter went below zero.
        const physicalPageIndex = select(popInRange, poppedItem, int(INDEX_NONE)).toVar();
        const allocated = wantsAllocation.and(physicalPageIndex.greaterThanEqual(int(0))).toVar();

        // PushPhysicalPageList(PHYSICAL_PAGE_LIST_REQUESTED, PhysicalPageIndex) (.usf:499).
        const pushResult = waveInterlockedAddScalar(
            listCounter(PHYSICAL_PAGE_LIST_REQUESTED),
            select(allocated, int(1), int(0)),
            { useSubgroups, elementType: "int" }
        );
        const pushOffset = pushResult.original.toVar();

        If(wantsAllocation, () => {
            incStat(VSM_STAT_REQUESTED_THIS_FRAME_PAGES);
        });

        If(allocated, () => {
            incStat(VSM_STAT_ALLOCATED_NEW);
            If(pushOffset.lessThan(uniforms.maxPhysicalPages.toInt()), () => {
                atomicStore(
                    listItemPointer(PHYSICAL_PAGE_LIST_REQUESTED, pushOffset.toUint()),
                    physicalPageIndex
                );
            });

            const physicalPageAddress = physicalIndexToPageAddress(
                uniforms,
                physicalPageIndex.toUint()
            );
            const prevMetaFlags = readMeta(physicalPageIndex, VSM_PPM_FLAGS).toVar();

            // FIRST, check if there's a valid page already mapped to this physical page. If so,
            // clear out its page table entry before reallocating (.usf:501-508).
            If(prevMetaFlags.bitAnd(uint(VSM_FLAG_ALLOCATED)).notEqual(uint(0)), () => {
                const prevVirtualShadowMapId = readMeta(
                    physicalPageIndex,
                    VSM_PPM_VIRTUAL_SHADOW_MAP_ID
                );
                const prevMipLevel = readMeta(physicalPageIndex, VSM_PPM_MIP_LEVEL);
                const prevPageAddressX = readMeta(physicalPageIndex, VSM_PPM_PAGE_ADDRESS_X);
                const prevPageAddressY = readMeta(physicalPageIndex, VSM_PPM_PAGE_ADDRESS_Y);
                const prevPageOffset = calcPageOffsetTexel(
                    uniforms,
                    prevVirtualShadowMapId,
                    prevMipLevel,
                    prevPageAddressX,
                    prevPageAddressY
                );
                const safePrevPageOffset = min(
                    prevPageOffset.index,
                    shared.pageTableElementCount.sub(1)
                );
                pageTable.element(safePrevPageOffset).assign(uint(0));
                pageFlags.element(safePrevPageOffset).assign(uint(0));
            });

            const requestAuxFlags = requestFlags.bitAnd(uint(VSM_FLAG_AUX_MASK)).toVar();
            const flags = uint(
                VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED | VSM_FLAG_STATIC_UNCACHED
            )
                .bitOr(requestAuxFlags)
                .toVar();

            // Mark this page as allocated and not cached (.usf:511-517).
            pageTable
                .element(safePageOffset)
                .assign(
                    encodePageTable(
                        physicalPageAddress.x,
                        physicalPageAddress.y,
                        uint(1).notEqual(uint(0)),
                        flags.bitAnd(uint(VSM_FLAG_SECONDARY_REQUEST)).notEqual(uint(0))
                    )
                );
            pageFlags.element(safePageOffset).assign(flags);

            const projectionFlags = readProjectionWord(
                buffers,
                uniforms,
                virtualShadowMapHandleId,
                VSM_PSD_DECODE_OFFSET_FLAGS
            );
            const physicalFlags = select(
                projectionFlags.bitAnd(uint(VSM_PROJ_FLAG_UNCACHED)).notEqual(uint(0)),
                uint(VSM_EXTENDED_FLAG_VIEW_UNCACHED),
                uint(0)
            );

            // NOTE: we cannot maintain the "initialized" flags in this path (.usf:522-527).
            writeMeta(physicalPageIndex, VSM_PPM_FLAGS, flags.bitOr(physicalFlags));
            writeMeta(
                physicalPageIndex,
                VSM_PPM_LAST_REQUESTED_SCENE_FRAME_NUMBER,
                sceneFrameNumber
            );
            writeMeta(physicalPageIndex, VSM_PPM_VIRTUAL_SHADOW_MAP_ID, virtualShadowMapHandleId);
            writeMeta(physicalPageIndex, VSM_PPM_MIP_LEVEL, mipLevel);
            writeMeta(physicalPageIndex, VSM_PPM_PAGE_ADDRESS_X, pageAddressX);
            writeMeta(physicalPageIndex, VSM_PPM_PAGE_ADDRESS_Y, pageAddressY);
        });
    };

    /** FAllocateNewPageMappingsWorker::Run for one VSM (.usf:649-666). */
    const emitVirtualShadowMap = (
        virtualShadowMapId: TslNode,
        loopStartX: TslNode,
        loopStartY: TslNode,
        loopStride: TslNode
    ) => {
        const mipRange = calcMipLevelRange(virtualShadowMapId);
        vsmLoop(
            {
                start: mipRange.mipLevelStart,
                end: mipRange.mipLevelEnd,
                type: "uint",
                name: "mipLevel"
            },
            ({ mipLevel }) => {
                // GetLoopEnd (VirtualShadowMapPerPageDispatch.ush:74-77): `128 >> MipLevel`.
                const loopEnd = uint(VSM_LEVEL0_DIM_PAGES_XY).shiftRight(mipLevel).toVar();
                vsmLoop(
                    {
                        start: loopStartY,
                        end: loopEnd,
                        condition: "<",
                        type: "uint",
                        update: loopStride,
                        name: "pageY"
                    },
                    ({ pageY }) => {
                        vsmLoop(
                            {
                                start: loopStartX,
                                end: loopEnd,
                                condition: "<",
                                type: "uint",
                                update: loopStride,
                                name: "pageX"
                            },
                            ({ pageX }) => {
                                emitPage(virtualShadowMapId, mipLevel, pageX, pageY);
                            }
                        );
                    }
                );
            }
        );
    };

    const normalKernel = Fn(() => {
        // FPerPageDispatchSetup::Execute (VirtualShadowMapPerPageDispatch.ush:106-119).
        const dispatchThreadId: TslNode = globalId;
        const linearThreadId = dispatchThreadId.y
            .mul(perPageDispatchDimXY)
            .add(dispatchThreadId.x)
            .toVar();
        const valid = uint(0).toVar();
        const virtualShadowMapId = uint(0).toVar();

        if (useThreadPerId) {
            // regular loop, one thread does all the work (.ush:30-40)
            If(linearThreadId.lessThan(numVirtualShadowMapIds), () => {
                valid.assign(uint(1));
                virtualShadowMapId.assign(
                    vsmIds.element(virtualShadowMapIdsOffset.add(linearThreadId))
                );
            });
        } else {
            // Dispatch-stride loop (.ush:44-49). DispatchThreadId.z equals the group id because the
            // thread group is 8x8x1; using workgroupId.z keeps the id provably workgroup uniform,
            // which the subgroup path of the hoisted wave operations requires.
            valid.assign(uint(1));
            virtualShadowMapId.assign(vsmIds.element(virtualShadowMapIdsOffset.add(workgroupId.z)));
        }

        let loopStartX: TslNode;
        let loopStartY: TslNode;
        let loopStride: TslNode;
        if (useThreadPerId) {
            loopStartX = uint(0);
            loopStartY = uint(0);
            loopStride = uint(1);
        } else {
            loopStartX = dispatchThreadId.x;
            loopStartY = dispatchThreadId.y;
            loopStride = perPageDispatchDimXY;
        }

        If(valid.notEqual(uint(0)), () => {
            emitVirtualShadowMap(virtualShadowMapId, loopStartX, loopStartY, loopStride);
        });
    })().computeKernel([
        VSM_GPU_PER_PAGE_THREAD_GROUP_SIZE_XY,
        VSM_GPU_PER_PAGE_THREAD_GROUP_SIZE_XY,
        1
    ]);

    const serialKernel = Fn(() => {
        emitVirtualShadowMap(serialVirtualShadowMapId, uint(0), uint(0), uint(1));
    })().computeKernel([1, 1, 1]);

    const setPerPagePass = (pass: {
        idsOffset: number;
        numIds: number;
        perPageDispatchDimXY: number;
        useThreadPerId: boolean;
    }) => {
        virtualShadowMapIdsOffset.value = pass.idsOffset;
        numVirtualShadowMapIds.value = pass.numIds;
        perPageDispatchDimXY.value = pass.perPageDispatchDimXY;
    };

    return {
        normal: { kernel: normalKernel, dispatch: [1, 1, 1], serial: false },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true },
        useThreadPerId,
        useSubgroups,
        generateStats,
        virtualShadowMapIdsOffset,
        numVirtualShadowMapIds,
        perPageDispatchDimXY,
        serialVirtualShadowMapId,
        sceneFrameNumber,
        setPerPagePass
    };
}
