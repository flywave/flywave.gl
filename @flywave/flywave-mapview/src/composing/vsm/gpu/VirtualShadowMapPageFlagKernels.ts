/* Copyright (C) 2025 flywave.gl contributors */

/**
 * The six flag / selection Virtual Shadow Map page management compute kernels of step T1a-3,
 * ported line by line from Unreal Engine 5.8.4:
 *
 *   - GenerateHierarchicalPageFlags             VirtualShadowMapPageManagement.usf:162-264
 *                                               (+ ProcessMipLevel .usf:97-106,
 *                                                numthreads VSM_DEFAULT_CS_GROUP_X .usf:161)
 *   - PropagateMappedMips                       VirtualShadowMapPageManagement.usf:394-400
 *                                               (+ FMappedMipPropagator::Run .usf:271-385,
 *                                                numthreads PER_PAGE_THREAD_GROUP_SIZE_XY .usf:393)
 *   - SelectPagesToInitializeCS                 VirtualShadowMapPhysicalPageManagement.usf:851-907
 *                                               (+ EmitPageToProcess .usf:838-849,
 *                                                numthreads VSM_DEFAULT_CS_GROUP_X .usf:850)
 *   - InitializePhysicalPagesIndirectCS         VirtualShadowMapPhysicalPageManagement.usf:992-1017
 *                                               (+ GetTileInputSetup .usf:909-924, GetTileSetup
 *                                                .usf:927-953, GetTileOffset .usf:956-966,
 *                                                numthreads TILE_THREAD_GROUP_SIZE_XY .usf:991)
 *   - UpdateAndClearDirtyFlagsCS                VirtualShadowMapPhysicalPageManagement.usf:1627-1636
 *                                               (+ UpdateAndClearDirtyFlags .usf:1580-1625)
 *   - SelectPagesForHZBAndUpdateDirtyFlagsCS    VirtualShadowMapPhysicalPageManagement.usf:1643-1681
 *                                               (+ numthreads .usf:1642)
 *
 * Dispatch sizes come from the C++ side:
 *   - GenerateHierarchicalPageFlags / SelectPagesToInitialize / UpdateAndClearDirtyFlags /
 *     SelectPagesForHZB: DivideAndRoundUp(MaxPhysicalPages, DefaultCSGroupX = 256)
 *     (VirtualShadowMapArray.cpp:3383-3393, :3434-3448, :1943-1957, :4851-4861).
 *   - PropagateMappedMips: the per-page dispatcher bins (VirtualShadowMapArray.cpp:3466-3480,
 *     VirtualShadowMapPerPageDispatch.ush:106-119).
 *   - InitializePhysicalPagesIndirectCS: an *indirect* dispatch from
 *     OutInitializePagesIndirectArgsBuffer (.cpp:3455-3470).
 *
 * Every kernel exists in two forms that call the *same* statement-emitting function:
 *   - `normal`: the UE dispatch / workgroup size, indices from `globalId` / `workgroupId`;
 *   - `serial`: dispatch (1,1,1) with a single thread that walks the index space ascending in the
 *     CPU twin's serialization order (`reference/VirtualShadowMapPhysicalPageManagement.ts` and
 *     `reference/VirtualShadowMapPageManagement.ts`), which proves bit-exact equality.
 *
 * Platform / representation decisions (details in the phase report):
 *   - WGSL has no vector atomics. UE's `InterlockedMin/Max(OutAllocatedPageRectBounds[Index].x, v)`
 *     on a `uint4` becomes four scalar atomic slots at `Index * 4 + component`; the flat buffer
 *     layout is the same, only the atomicity is expressed per component. Equivalence: min/max are
 *     commutative and associative, so per-component atomicity yields the same final values.
 *   - `WaveInterlockedAddScalar_` is hoisted out of the branches that call it in HLSL: Tint
 *     requires subgroup collectives in subgroup-uniform control flow, so every call site passes a
 *     0 / TILES_PER_PAGE_1D (or 0 / 1) mask and inactive lanes contribute nothing. Equivalence: for
 *     a uniform Value, `WaveActiveCountBits(true) * Value == WaveActiveSum(Value)` and
 *     `WavePrefixCountBits(true) * Value == WavePrefixSum(Value)`; lanes with Value == 0 neither
 *     add to the counter nor advance the prefix, so the total and the set of returned offsets are
 *     exactly those of UE's conditional calls (one valid wave-ordered serialization).
 *   - UE's page table / page flags textures are flat u32 storage buffers indexed `y * width + x`.
 *     Texture reads outside the resource return 0 and writes are dropped; the port reproduces that
 *     with an explicit range test (`select` for reads, `If` for writes) so a junk metadata entry
 *     cannot diverge from the twin through a Dawn-clamped storage read.
 *   - The physical page pool of InitializePhysicalPagesIndirectCS is an injectable u32 storage
 *     buffer in this step (production uses depth attachments in phase 3). Only the no-cache clear
 *     path is ported; the static-cache copy branch is kept in the structure and marked
 *     TODO(vsm-deferred).
 *   - The HZB build after SelectPagesForHZBAndUpdateDirtyFlagsCS belongs to phase 6; only the
 *     selection is ported here.
 */

import { Fn, globalId, workgroupId } from "three/tsl";

import { VSM_PPM_STRIDE } from "../reference/VirtualShadowMapPageTableAccess";
import {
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
    VSM_FLAG_STATIC_UNCACHED,
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_LOG2_PAGE_SIZE,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_PAGE_FLAGS_BITS_MASK,
    VSM_PAGE_SIZE,
    VSM_PAGE_SIZE_MASK,
    VSM_PAGE_TABLE_TEX2D_SIZE_X,
    VSM_PAGE_TABLE_TEX2D_SIZE_Y,
    VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG,
    VSM_PROJ_FLAG_USE_RECEIVER_MASK,
    VSM_STAT_NUM_HZB_PAGES_BUILT,
    VSM_STAT_NUM_PAGES_TO_CLEAR
} from "../VirtualShadowMapDefinitions";
import {
    VSM_PSD_DECODE_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET,
    VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL,
    VSM_PSD_DECODE_OFFSET_FLAGS,
    VSM_PSD_DECODE_OFFSET_LIGHT_TYPE,
    VSM_PSD_DECODE_OFFSET_MIN_MIP_LEVEL
} from "../VirtualShadowMapProjectionData";
import { type VirtualShadowMapGpuBuffers } from "./VirtualShadowMapGpuBuffers";
import {
    divideAndRoundUp,
    VSM_GPU_STAT_DEFERRED_RECEIVER_MASK,
    VSM_GPU_STAT_DEFERRED_STATIC_CACHE_COPY
} from "./VirtualShadowMapGpuLayout";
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
    atomicMax,
    atomicMin,
    atomicOr,
    Break,
    If,
    int,
    localId,
    min,
    select,
    uint,
    uniform,
    vsmLoop
} from "./VirtualShadowMapTslInterop";
import { waveInterlockedAddScalar } from "./VirtualShadowMapWaveOps";

/** Offsets inside FPhysicalPageMetaData (VirtualShadowMapDefinitions.h:147-155). */
const VSM_PPM_FLAGS = 0;
const VSM_PPM_VIRTUAL_SHADOW_MAP_ID = 2;
const VSM_PPM_MIP_LEVEL = 3;
const VSM_PPM_PAGE_ADDRESS_X = 4;
const VSM_PPM_PAGE_ADDRESS_Y = 5;

/** `ProjectionData.ClipmapCornerRelativeOffset` (an int2 at .ush:108-109). */
const VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_X =
    VSM_PSD_DECODE_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET;
const VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_Y = VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_X + 4;

/** `LOG2_TILE_THREAD_GROUP_SIZE_XY` / `TILE_THREAD_GROUP_SIZE_XY` (.usf:814-815). */
export const VSM_GPU_LOG2_TILE_THREAD_GROUP_SIZE_XY = 4;
export const VSM_GPU_TILE_THREAD_GROUP_SIZE_XY = 1 << VSM_GPU_LOG2_TILE_THREAD_GROUP_SIZE_XY;
/** `LOG2_TILES_PER_PAGE_1D` / `TILES_PER_PAGE_1D` (.usf:825-829). */
export const VSM_GPU_LOG2_TILES_PER_PAGE_1D =
    2 * (VSM_LOG2_PAGE_SIZE - (VSM_GPU_LOG2_TILE_THREAD_GROUP_SIZE_XY + 1));
export const VSM_GPU_TILES_PER_PAGE_1D = 1 << VSM_GPU_LOG2_TILES_PER_PAGE_1D;

/** A compiled kernel plus the dispatch the harness has to issue. */
export type { IVirtualShadowMapGpuKernel };

/** A kernel dispatched from a GPU buffer (UE's `FRDGBufferRef IndirectArgs`, .cpp:3455-3470). */
export interface IVirtualShadowMapGpuIndirectKernel {
    kernel: TslNode;
    /** Name of the buffer whose first three u32 words are the dispatch size. */
    indirectArgs: "initArgs";
    serial: false;
}

/** Options shared by the wave-using selection kernels. */
export interface IVirtualShadowMapPageFlagKernelOptions {
    /**
     * `true` (default) selects UE's `COMPILER_SUPPORTS_WAVE_VOTE` branch (WaveOpUtil.ush:42-64);
     * `false` selects the per-lane `InterlockedAdd` fallback (WaveOpUtil.ush:127-147). The serial
     * kernels always use the fallback so that their atomic sequence is the twin's.
     */
    useSubgroups?: boolean;
    /** `VSM_GENERATE_STATS` permutation; off by default (the production configuration). */
    generateStats?: boolean;
}

// ---------------------------------------------------------------------------------------------
// Node-side page access helpers (VirtualShadowMapPageAccessCommon.ush)
// ---------------------------------------------------------------------------------------------

/** `CalcPageTableLevelOffset` (PageAccessCommon.ush:127-155) as u32 nodes. */
export function calcPageTableLevelOffset(
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    virtualShadowMapId: TslNode,
    mipLevel: TslNode
): { x: TslNode; y: TslNode; isSinglePage: TslNode } {
    const isSinglePage = virtualShadowMapId.lessThan(uint(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS));
    const offsetX = uint(0).toVar();
    const offsetY = uint(0).toVar();

    If(isSinglePage, () => {
        // Map into the single page at (0,0) (PageAccessCommon.ush:129-134).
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
 * is passed as u32; a signed page address is bit-reinterpreted (`uint(pageAddress)`), the same
 * modulo-2^32 addition HLSL performs for `int + uint`.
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
function isPageAddressValidSigned(
    pageAddressX: TslNode,
    pageAddressY: TslNode,
    mipLevel: TslNode
): TslNode {
    // CalcLevelDimsPages is `1u << (7u - Level)`; the & 31 makes the WGSL shift-count modulo local.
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
export function physicalIndexToPageAddress(
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    physicalPageIndex: TslNode
): { x: TslNode; y: TslNode } {
    return {
        x: physicalPageIndex.bitAnd(uniforms.physicalPageRowMask),
        y: physicalPageIndex.shiftRight(uniforms.physicalPageRowShift)
    };
}

/** `ShadowDecodePageTable` (PageAccessCommon.ush:277-287) fields the flag kernels read. */
interface IDecodedPhysicalPage {
    physicalAddressX: TslNode;
    physicalAddressY: TslNode;
    thisLODValid: TslNode;
}

/** `ShadowDecodePageTable` (PageAccessCommon.ush:277-287). */
export function decodePageTable(value: TslNode): IDecodedPhysicalPage {
    const word = value.toVar();
    const anyLODValid = word.bitAnd(uint(VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG)).notEqual(uint(0));
    const lodOffset = word.shiftRight(uint(20)).bitAnd(uint(0x3f));
    return {
        physicalAddressX: word.bitAnd(uint(0x3ff)),
        physicalAddressY: word.shiftRight(uint(10)).bitAnd(uint(0x3ff)),
        // bThisLODValid == bAnyLODValid && LODOffset == 0
        thisLODValid: anyLODValid.and(lodOffset.equal(uint(0)))
    };
}

/** `ShadowEncodePageTable(uint2 PhysicalAddress, uint LODOffset)` (PageAccessCommon.ush:270-275). */
function encodePageTableMip(
    physicalAddressX: TslNode,
    physicalAddressY: TslNode,
    lodOffset: TslNode
): TslNode {
    return uint(VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG)
        .bitOr(lodOffset.shiftLeft(uint(20)))
        .bitOr(physicalAddressY.shiftLeft(uint(10)))
        .bitOr(physicalAddressX)
        .toVar();
}

/**
 * One u32 word of `GetVirtualShadowMapProjectionData` (VirtualShadowMapProjectionStructs.ush:48-128).
 *
 * `projectionElementCount` is the ProjectionData buffer length. UE reads the field through an SRV,
 * so an id outside the uploaded slots returns 0; Dawn clamps a storage read to the last element
 * instead (see `webgpu-metal-probe-facts`), so the in-range test is explicit here (A8).
 */
function readProjectionWord(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    virtualShadowMapId: TslNode,
    byteOffset: number,
    projectionElementCount: TslNode
): TslNode {
    const index = virtualShadowMapId
        .mul(uniforms.projectionDataStrideWords)
        .add(uint(Math.floor(byteOffset / 4)))
        .toVar();
    const safeIndex = min(index, projectionElementCount.sub(uint(1))).toVar();
    return select(
        index.lessThan(projectionElementCount),
        buffers.views("projectionData").ro.element(safeIndex),
        uint(0)
    ).toVar();
}

/** `StatsBufferInterlockedInc` (VirtualShadowMapStats.ush) for one named slot. */
function createStatIncrement(stats: TslNode): (stat: number) => void {
    return (stat: number) => {
        // InterlockedAdd; the return value is unused.
        atomicAdd(stats.element(uint(stat)), uint(1));
    };
}

/**
 * Reads one texel of a flat, non-atomic texture replacement, reproducing UE's out-of-bounds texture
 * read (0). Needed because Dawn clamps out-of-bounds storage reads to the last element
 * (see `webgpu-metal-probe-facts`), while the CPU twin's out-of-bounds read behaves like 0.
 */
function readFlatTexel(view: TslNode, index: TslNode, elementCount: TslNode): TslNode {
    const safeIndex = min(index, elementCount.sub(uint(1))).toVar();
    return select(index.lessThan(elementCount), view.element(safeIndex), uint(0)).toVar();
}

/** {@link readFlatTexel} for a view that is bound as `array<atomic<u32>>`. */
function readFlatTexelAtomic(view: TslNode, index: TslNode, elementCount: TslNode): TslNode {
    const safeIndex = min(index, elementCount.sub(uint(1))).toVar();
    return select(
        index.lessThan(elementCount),
        atomicLoad(view.element(safeIndex)),
        uint(0)
    ).toVar();
}

// ---------------------------------------------------------------------------------------------
// GenerateHierarchicalPageFlags (VirtualShadowMapPageManagement.usf:162-264)
// ---------------------------------------------------------------------------------------------

/** Result of {@link createGenerateHierarchicalPageFlagsKernels}. */
export interface IGenerateHierarchicalPageFlagsKernels {
    normal: IVirtualShadowMapGpuKernel;
    serial: IVirtualShadowMapGpuKernel;
}

/** `DivideAndRoundUp(MaxPhysicalPages, DefaultCSGroupX)` (.cpp:3383-3393). */
export function getGenerateHierarchicalPageFlagsDispatch(
    maxPhysicalPages: number
): [number, number, number] {
    return [divideAndRoundUp(maxPhysicalPages, VSM_GPU_DEFAULT_CS_GROUP_X), 1, 1];
}

/**
 * `GenerateHierarchicalPageFlags` (.usf:162-264) in both dispatches.
 *
 * `emitThread(threadId)` is the UE thread body and includes the manual PROCESS_LEVEL(0..5) unroll
 * with its `bDone` short-circuit.
 */
export function createGenerateHierarchicalPageFlagsKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms
): IGenerateHierarchicalPageFlagsKernels {
    const pageMeta = buffers.views("pageMeta").ro;
    const pageFlags = buffers.views("pageFlags").atomic;
    const uncachedBounds = buffers.views("uncachedPageRectBounds").atomic;
    const allocatedBounds = buffers.views("allocatedPageRectBounds").atomic;
    // `InPageFlags` is the *mip 0* SRV (VirtualShadowMapArray.cpp:3387-3389), not the whole mip
    // arena: an out-of-range read must return 0 rather than spill into mip 1 (A7).
    const pageTableElementCount = uniform(buffers.layout.pageTableElementCount, "uint");
    const projectionElementCount = uniform(buffers.layout.projectionDataElementCount, "uint");
    // Port-only guard counter (see VirtualShadowMapGpuLayout.ts).
    const stats = buffers.views("stats").atomic;

    const readMeta = (physicalPageIndex: TslNode, field: number) =>
        pageMeta.element(physicalPageIndex.mul(uint(VSM_PPM_STRIDE)).add(uint(field))).toVar();

    /**
     * `ProcessMipLevel` (.usf:97-106):
     *   MipTexelAddress = PageOffset.TexelAddress >> HMipLevel;
     *   InterlockedOr(OutPageFlagMip[MipTexelAddress], Flag, PreviousValue);
     *   return PreviousValue == Flag;
     * The write is dropped when the address is outside the mip (UE's per-mip resource bounds; the
     * twin drops it because its typed array is exact-sized). The returned "previous" is then 0, so
     * the caller keeps walking up, exactly like the twin's `undefined === Flag`.
     */
    const processMipLevel = (
        hMipLevel: number,
        flag: TslNode,
        texelX: TslNode,
        texelY: TslNode
    ): TslNode => {
        const width = uniforms.pageFlagsMipWidth[hMipLevel];
        const height = uniforms.pageFlagsMipHeight[hMipLevel];
        const x = texelX.shiftRight(uint(hMipLevel)).toVar();
        const y = texelY.shiftRight(uint(hMipLevel)).toVar();
        const previousValue = uint(0).toVar();
        If(x.lessThan(width).and(y.lessThan(height)), () => {
            const index = uniforms.pageFlagsMipOffset[hMipLevel].add(y.mul(width)).add(x);
            previousValue.assign(atomicOr(pageFlags.element(index), flag));
        });
        return previousValue.equal(flag);
    };

    const emitThread = (threadId: TslNode) => {
        const metaDataFlags = readMeta(threadId, VSM_PPM_FLAGS);
        If(metaDataFlags.notEqual(uint(0)), () => {
            const virtualShadowMapId = readMeta(threadId, VSM_PPM_VIRTUAL_SHADOW_MAP_ID);
            const metaMipLevel = readMeta(threadId, VSM_PPM_MIP_LEVEL);
            const pageAddressX = readMeta(threadId, VSM_PPM_PAGE_ADDRESS_X);
            const pageAddressY = readMeta(threadId, VSM_PPM_PAGE_ADDRESS_Y);

            const globalPageTableEntryIndex = calcPageOffsetTexel(
                uniforms,
                virtualShadowMapId,
                metaMipLevel,
                pageAddressX,
                pageAddressY
            );
            // `InPageFlags[...] & VSM_PAGE_FLAGS_BITS_MASK` (.usf:176). The base mip lives at arena
            // offset 0, so the page table index doubles as the arena index; the bound is the mip 0
            // element count (A7).
            const flag = readFlatTexelAtomic(
                pageFlags,
                globalPageTableEntryIndex.index,
                pageTableElementCount
            )
                .bitAnd(uint(VSM_PAGE_FLAGS_BITS_MASK))
                .toVar();

            If(flag.notEqual(uint(0)), () => {
                const isSinglePage = virtualShadowMapId.lessThan(
                    uint(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS)
                );
                // Single-page maps only have a last-mip page rect (.usf:181-187).
                const boundsMipLevel = select(
                    isSinglePage,
                    uint(VSM_MAX_MIP_LEVELS - 1),
                    metaMipLevel
                ).toVar();
                const pageBoundIndex = virtualShadowMapId
                    .mul(uint(VSM_MAX_MIP_LEVELS))
                    .add(boundsMipLevel)
                    .toVar();
                const base = pageBoundIndex.mul(uint(4)).toVar();

                // `InterlockedMin/MaxOutAllocatedPageRectBounds[PageBoundIndex].xyzw`
                // (.usf:190-193). WGSL has no vector atomics: one scalar slot per component.
                atomicMin(allocatedBounds.element(base), pageAddressX);
                atomicMin(allocatedBounds.element(base.add(uint(1))), pageAddressY);
                atomicMax(allocatedBounds.element(base.add(uint(2))), pageAddressX);
                atomicMax(allocatedBounds.element(base.add(uint(3))), pageAddressY);

                // Only add to the rendering page rect bounds if there is anything uncached
                // (.usf:196-205).
                If(flag.bitAnd(uint(VSM_FLAG_ANY_UNCACHED)).notEqual(uint(0)), () => {
                    atomicMin(uncachedBounds.element(base), pageAddressX);
                    atomicMin(uncachedBounds.element(base.add(uint(1))), pageAddressY);
                    atomicMax(uncachedBounds.element(base.add(uint(2))), pageAddressX);
                    atomicMax(uncachedBounds.element(base.add(uint(3))), pageAddressY);
                });

                // No hierarchy to propagate to for single-page pages (.usf:208-211).
                If(isSinglePage.not(), () => {
                    // uint MaxHLevel = VSM_MAX_MIP_LEVELS - MipLevel (.usf:215).
                    const maxHLevel = uint(VSM_MAX_MIP_LEVELS).sub(metaMipLevel);
                    // bool bDone = false; PROCESS_LEVEL(0..5) returns when done (.usf:219-235).
                    const done = uint(0).toVar();
                    for (let level = 0; level < 6; ++level) {
                        If(done.equal(uint(0)).and(uint(level).lessThan(maxHLevel)), () => {
                            done.assign(
                                select(
                                    processMipLevel(
                                        level + 1,
                                        flag,
                                        globalPageTableEntryIndex.x,
                                        globalPageTableEntryIndex.y
                                    ),
                                    uint(1),
                                    uint(0)
                                )
                            );
                        });
                    }
                });

                // TODO(vsm-deferred, GUARDED): receiver-mask hierarchy
                // (ProjectionData.bUseReceiverMask, VirtualShadowMapPageManagement.usf:238-262).
                // Receiver-mask buffers do not exist yet, so the branch cannot be ported in this
                // step; it must be implemented when the receiver masks land. The guard makes the
                // gap loud instead of silently dropping the work: UE fills the receiver-mask mip
                // pyramid here, so a run that reaches this path is NOT equivalent.
                If(isSinglePage.not(), () => {
                    const projectionFlags = readProjectionWord(
                        buffers,
                        uniforms,
                        virtualShadowMapId,
                        VSM_PSD_DECODE_OFFSET_FLAGS,
                        projectionElementCount
                    );
                    If(
                        projectionFlags
                            .bitAnd(uint(VSM_PROJ_FLAG_USE_RECEIVER_MASK))
                            .notEqual(uint(0)),
                        () => {
                            atomicAdd(
                                stats.element(uint(VSM_GPU_STAT_DEFERRED_RECEIVER_MASK)),
                                uint(1)
                            );
                        }
                    );
                });
            });
        });
    };

    const normalKernel = Fn(() => {
        // SV_DispatchThreadID (.usf:163): `if (ThreadId >= MaxPhysicalPages) return;`.
        const threadId: TslNode = globalId.x;
        If(threadId.lessThan(uniforms.maxPhysicalPages), () => {
            emitThread(threadId);
        });
    })().computeKernel([VSM_GPU_DEFAULT_CS_GROUP_X, 1, 1]);

    const serialKernel = Fn(() => {
        vsmLoop(
            { start: uint(0), end: uniforms.maxPhysicalPages, type: "uint" },
            ({ i: threadId }) => {
                emitThread(threadId);
            }
        );
    })().computeKernel([1, 1, 1]);

    return {
        normal: {
            kernel: normalKernel,
            dispatch: getGenerateHierarchicalPageFlagsDispatch(buffers.layout.maxPhysicalPages),
            serial: false
        },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true }
    };
}

// ---------------------------------------------------------------------------------------------
// PropagateMappedMips (VirtualShadowMapPageManagement.usf:271-400)
// ---------------------------------------------------------------------------------------------

/** Options of {@link createPropagateMappedMipsKernels}. */
export interface IPropagateMappedMipsOptions {
    /** `false` = dispatch-stride bin (bin 0); `true` = thread-per-id bin (bin 3). */
    useThreadPerId: boolean;
}

/** Result of {@link createPropagateMappedMipsKernels}. */
export interface IPropagateMappedMipsKernels {
    normal: IVirtualShadowMapGpuKernel;
    serial: IVirtualShadowMapGpuKernel;
    useThreadPerId: boolean;
    /** `VirtualShadowMapIdsOffset` / `NumVirtualShadowMapIds` / `PerPageDispatchDimXY`. */
    virtualShadowMapIdsOffset: TslNode;
    numVirtualShadowMapIds: TslNode;
    perPageDispatchDimXY: TslNode;
    /** Id the serial kernel runs for (the twin loops the ids one by one). */
    serialVirtualShadowMapId: TslNode;
    /** Applies one `IVirtualShadowMapPerPagePass` to the normal kernel's uniforms. */
    setPerPagePass: (pass: {
        idsOffset: number;
        numIds: number;
        perPageDispatchDimXY: number;
        useThreadPerId: boolean;
    }) => void;
}

/**
 * `PropagateMappedMips` (.usf:394-400) with `FMappedMipPropagator::Run` (.usf:271-385).
 *
 * Outputs: only the page table. Every write goes to a page whose `bThisLODValid` is false in the
 * input and encodes `LODOffset >= 1`, so no thread can observe its own or another thread's write as
 * a valid page. The result is therefore deterministic and the normal dispatch is compared
 * bit-exactly, not just by an invariant.
 */
export function createPropagateMappedMipsKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    options: IPropagateMappedMipsOptions
): IPropagateMappedMipsKernels {
    const useThreadPerId = options.useThreadPerId;
    const pageTable = buffers.views("pageTable").rw;
    const pageTableElementCount = uniform(buffers.layout.pageTableElementCount, "uint");
    const vsmIds = buffers.views("vsmIds").ro;

    const virtualShadowMapIdsOffset = uniform(0, "uint");
    const numVirtualShadowMapIds = uniform(0, "uint");
    const perPageDispatchDimXY = uniform(VSM_GPU_PER_PAGE_THREAD_GROUP_SIZE_XY, "uint");
    const serialVirtualShadowMapId = uniform(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS, "uint");
    const projectionElementCount = uniform(buffers.layout.projectionDataElementCount, "uint");

    const readPageTable = (index: TslNode): TslNode =>
        readFlatTexel(pageTable, index, pageTableElementCount);

    const writePageTable = (index: TslNode, value: TslNode) => {
        const safeIndex = min(index, pageTableElementCount.sub(uint(1)));
        If(index.lessThan(pageTableElementCount), () => {
            pageTable.element(safeIndex).assign(value);
        });
    };

    /**
     * `uint RemainingLevels = ProjectionData.ClipmapLevelCountRemaining;` (.usf:318): the packed
     * field is `int` (VirtualShadowMapProjectionStructs.ush:90-103); -1 (not a clipmap) converts to
     * 0xFFFFFFFF. Full shadow maps always carry a valid clipmap in UE, so the pathological bound is
     * never reached there; the tests seed a valid packed value.
     */
    const readClipmapLevelCountRemaining = (virtualShadowMapId: TslNode): TslNode => {
        const packed = readProjectionWord(
            buffers,
            uniforms,
            virtualShadowMapId,
            VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL,
            projectionElementCount
        );
        return select(
            packed.equal(uint(0xffffffff)),
            uint(0xffffffff),
            packed.bitAnd(uint(0xff))
        ).toVar();
    };

    /** `FMappedMipPropagator::Run` body for one virtual shadow map. */
    const emitVirtualShadowMap = (
        virtualShadowMapId: TslNode,
        loopStartX: TslNode,
        loopStartY: TslNode,
        loopStride: TslNode
    ) => {
        // `if (Setup.VirtualShadowMapHandle.IsSinglePage()) return;` (.usf:273-276).
        If(virtualShadowMapId.lessThan(uint(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS)).not(), () => {
            const lightType = readProjectionWord(
                buffers,
                uniforms,
                virtualShadowMapId,
                VSM_PSD_DECODE_OFFSET_LIGHT_TYPE,
                projectionElementCount
            );
            If(lightType.equal(uint(0)), () => {
                // Directional lights use mip 0 only (.usf:282-333). `GetLoopEnd(0)` == 128.
                const loopEndXY = uint(VSM_LEVEL0_DIM_PAGES_XY);
                vsmLoop(
                    {
                        start: loopStartY,
                        end: loopEndXY,
                        condition: "<",
                        type: "uint",
                        update: loopStride,
                        name: "pageY"
                    },
                    ({ pageY }) => {
                        vsmLoop(
                            {
                                start: loopStartX,
                                end: loopEndXY,
                                condition: "<",
                                type: "uint",
                                update: loopStride,
                                name: "pageX"
                            },
                            ({ pageX }) => {
                                const page0Offset = calcPageOffsetTexel(
                                    uniforms,
                                    virtualShadowMapId,
                                    uint(0),
                                    pageX,
                                    pageY
                                );
                                const page0 = decodePageTable(readPageTable(page0Offset.index));

                                If(page0.thisLODValid.not(), () => {
                                    const offsetScale = uint(VSM_LEVEL0_DIM_PAGES_XY >> 2).toInt();
                                    const cornerX = readProjectionWord(
                                        buffers,
                                        uniforms,
                                        virtualShadowMapId,
                                        VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_X,
                                        projectionElementCount
                                    ).toInt();
                                    const cornerY = readProjectionWord(
                                        buffers,
                                        uniforms,
                                        virtualShadowMapId,
                                        VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_Y,
                                        projectionElementCount
                                    ).toInt();
                                    // int2 BasePage = int2(Level0Page) - OffsetScale *
                                    //                ProjectionData.ClipmapCornerRelativeOffset
                                    const basePageX = pageX
                                        .toInt()
                                        .sub(offsetScale.mul(cornerX))
                                        .toVar();
                                    const basePageY = pageY
                                        .toInt()
                                        .sub(offsetScale.mul(cornerY))
                                        .toVar();

                                    // Search for the first mapped page past this one (.usf:316-332).
                                    const remainingLevels =
                                        readClipmapLevelCountRemaining(virtualShadowMapId);
                                    vsmLoop(
                                        {
                                            start: uint(1),
                                            end: remainingLevels,
                                            condition: "<",
                                            type: "uint",
                                            name: "clipmapOffset"
                                        },
                                        ({ clipmapOffset }) => {
                                            const clipmapLevelId =
                                                virtualShadowMapId.add(clipmapOffset);
                                            const levelCornerX = readProjectionWord(
                                                buffers,
                                                uniforms,
                                                clipmapLevelId,
                                                VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_X,
                                                projectionElementCount
                                            ).toInt();
                                            const levelCornerY = readProjectionWord(
                                                buffers,
                                                uniforms,
                                                clipmapLevelId,
                                                VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_Y,
                                                projectionElementCount
                                            ).toInt();
                                            const levelOffsetX = offsetScale
                                                .mul(levelCornerX)
                                                .toVar();
                                            const levelOffsetY = offsetScale
                                                .mul(levelCornerY)
                                                .toVar();
                                            // int2 LevelPage = (BasePage +
                                            //      (LevelOffset << ClipmapOffset)) >> ClipmapOffset;
                                            const levelPageX = basePageX
                                                .add(levelOffsetX.shiftLeft(clipmapOffset))
                                                .shiftRight(clipmapOffset)
                                                .toVar();
                                            const levelPageY = basePageY
                                                .add(levelOffsetY.shiftLeft(clipmapOffset))
                                                .shiftRight(clipmapOffset)
                                                .toVar();
                                            If(
                                                isPageAddressValidSigned(
                                                    levelPageX,
                                                    levelPageY,
                                                    uint(0)
                                                ),
                                                () => {
                                                    const levelPageOffset = calcPageOffsetTexel(
                                                        uniforms,
                                                        clipmapLevelId,
                                                        uint(0),
                                                        levelPageX.toUint(),
                                                        levelPageY.toUint()
                                                    );
                                                    const levelPage = decodePageTable(
                                                        readPageTable(levelPageOffset.index)
                                                    );
                                                    If(levelPage.thisLODValid, () => {
                                                        writePageTable(
                                                            page0Offset.index,
                                                            encodePageTableMip(
                                                                levelPage.physicalAddressX,
                                                                levelPage.physicalAddressY,
                                                                clipmapOffset
                                                            )
                                                        );
                                                        // UE `break;` (.usf:328).
                                                        Break();
                                                    });
                                                }
                                            );
                                            // NOTE: the `else` branch is a TODO comment in UE
                                            // (".usf:330-333"); nothing to emit.
                                        }
                                    );
                                });
                            }
                        );
                    }
                );
            }).Else(() => {
                // Local lights propagate pages to their coarser mips (.usf:335-384).
                // int MinLevel = Setup.MipLevelStart (.usf:339): the loop origin and extent move
                // with the light's min mip (VirtualShadowMapPerPageDispatch.ush:74-77).
                const minLevelWord = readProjectionWord(
                    buffers,
                    uniforms,
                    virtualShadowMapId,
                    VSM_PSD_DECODE_OFFSET_MIN_MIP_LEVEL,
                    projectionElementCount
                );
                const minLevel = minLevelWord.toInt().toVar();
                const loopEndXY = uint(VSM_LEVEL0_DIM_PAGES_XY).shiftRight(minLevelWord).toVar();
                vsmLoop(
                    {
                        start: loopStartY,
                        end: loopEndXY,
                        condition: "<",
                        type: "uint",
                        update: loopStride,
                        name: "pageY"
                    },
                    ({ pageY }) => {
                        vsmLoop(
                            {
                                start: loopStartX,
                                end: loopEndXY,
                                condition: "<",
                                type: "uint",
                                update: loopStride,
                                name: "pageX"
                            },
                            ({ pageX }) => {
                                const mappedPageLevel = int(-1).toVar();
                                const mappedPhysicalX = uint(0).toVar();
                                const mappedPhysicalY = uint(0).toVar();

                                // UE: for (int Level = (VSM_MAX_MIP_LEVELS - 1);
                                //          Level >= MinLevel; --Level) (.usf:344). The loop variable
                                // must be *signed*: a uint loop wraps 0 - 1 to 0xFFFFFFFF and never
                                // terminates when MinLevel == 0 (A1). With the signed form, MinLevel
                                // > 7 runs zero iterations, exactly like the C++ loop.
                                vsmLoop(
                                    {
                                        start: int(VSM_MAX_MIP_LEVELS - 1),
                                        end: minLevel,
                                        condition: ">=",
                                        type: "int",
                                        name: "level"
                                    },
                                    ({ level }) => {
                                        const levelIndex = level.toUint().toVar();
                                        // int LevelDelta = Level - MinLevel;
                                        const levelDelta = level.sub(minLevel).toVar();
                                        // uint2 vPage = MinLevelPage >> LevelDelta;
                                        const vPageX = pageX.shiftRight(levelDelta).toVar();
                                        const vPageY = pageY.shiftRight(levelDelta).toVar();
                                        const pageOffset = calcPageOffsetTexel(
                                            uniforms,
                                            virtualShadowMapId,
                                            levelIndex,
                                            vPageX,
                                            vPageY
                                        );
                                        const page = decodePageTable(
                                            readPageTable(pageOffset.index)
                                        );
                                        If(page.thisLODValid, () => {
                                            // This page is mapped, so leave it alone and
                                            // propagate downwards (.usf:355-359).
                                            mappedPageLevel.assign(level);
                                            mappedPhysicalX.assign(page.physicalAddressX);
                                            mappedPhysicalY.assign(page.physicalAddressY);
                                        }).Else(() => {
                                            If(mappedPageLevel.greaterThanEqual(int(0)), () => {
                                                // Ensure only one thread writes each value (.usf:365).
                                                If(
                                                    vPageX
                                                        .shiftLeft(levelDelta)
                                                        .equal(pageX)
                                                        .and(
                                                            vPageY
                                                                .shiftLeft(levelDelta)
                                                                .equal(pageY)
                                                        ),
                                                    () => {
                                                        const mipOffset = mappedPageLevel
                                                            .sub(level)
                                                            .toVar();
                                                        writePageTable(
                                                            pageOffset.index,
                                                            encodePageTableMip(
                                                                mappedPhysicalX,
                                                                mappedPhysicalY,
                                                                mipOffset.toUint()
                                                            )
                                                        );
                                                    }
                                                );
                                            });
                                        });
                                    }
                                );
                            }
                        );
                    }
                );
            });
        });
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
            // Dispatch-stride loop (.ush:44-49). workgroupId.z keeps the id workgroup uniform.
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
        virtualShadowMapIdsOffset,
        numVirtualShadowMapIds,
        perPageDispatchDimXY,
        serialVirtualShadowMapId,
        setPerPagePass
    };
}

// ---------------------------------------------------------------------------------------------
// SelectPagesToInitializeCS (VirtualShadowMapPhysicalPageManagement.usf:838-907)
// ---------------------------------------------------------------------------------------------

/** Result of {@link createSelectPagesToInitializeKernels}. */
export interface ISelectPagesToInitializeKernels {
    normal: IVirtualShadowMapGpuKernel;
    serial: IVirtualShadowMapGpuKernel;
    useSubgroups: boolean;
    generateStats: boolean;
    /** `bUseClearedFlags` (r.Shadow.Virtual.ForceFullPageClears == 0). */
    useClearedFlags: TslNode;
}

/** `DivideAndRoundUp(MaxPhysicalPages, DefaultCSGroupX)` (.cpp:3434-3448). */
export function getSelectPagesToInitializeDispatch(
    maxPhysicalPages: number
): [number, number, number] {
    return [divideAndRoundUp(maxPhysicalPages, VSM_GPU_DEFAULT_CS_GROUP_X), 1, 1];
}

/**
 * `SelectPagesToInitializeCS` (.usf:851-907) with `EmitPageToProcess` (.usf:838-849).
 *
 * The two wave calls of `EmitPageToProcess` are hoisted to the top of the thread body with 0 / 16
 * masks (design decision 1). Their order (static page first, then dynamic) is the order UE executes
 * them in, so the serial (single-lane, per-lane fallback) run reproduces the twin's counter
 * sequence exactly.
 */
export function createSelectPagesToInitializeKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    options: IVirtualShadowMapPageFlagKernelOptions = {}
): ISelectPagesToInitializeKernels {
    const useSubgroups = options.useSubgroups !== false;
    const generateStats = options.generateStats === true;

    const pageMeta = buffers.views("pageMeta").rw;
    const initArgs = buffers.views("initArgs").atomic;
    const pagesToInit = buffers.views("pagesToInit").rw;
    const stats = generateStats ? buffers.views("stats").atomic : null;
    const incStat = generateStats ? createStatIncrement(stats!) : (_stat: number) => {};

    const useClearedFlags = uniform(1, "uint");

    const readMetaFlags = (physicalPageIndex: TslNode) =>
        pageMeta
            .element(physicalPageIndex.mul(uint(VSM_PPM_STRIDE)).add(uint(VSM_PPM_FLAGS)))
            .toVar();
    const writeMetaFlags = (physicalPageIndex: TslNode, value: TslNode) => {
        pageMeta
            .element(physicalPageIndex.mul(uint(VSM_PPM_STRIDE)).add(uint(VSM_PPM_FLAGS)))
            .assign(value);
    };

    /**
     * `EmitPageToProcess` (.usf:838-849): each page needs TILES_PER_PAGE_1D groups launched.
     * `mask` is TILES_PER_PAGE_1D for the selected page and 0 otherwise (hoisted wave operation).
     */
    const emitPageToProcess = (pageInputIndex: TslNode, mask: TslNode, subgroups: boolean) => {
        const result = waveInterlockedAddScalar(
            initArgs.element(uint(0)),
            mask.mul(uint(VSM_GPU_TILES_PER_PAGE_1D)),
            { useSubgroups: subgroups, elementType: "uint" }
        );
        const slot = result.original.shiftRight(uint(VSM_GPU_LOG2_TILES_PER_PAGE_1D)).toVar();
        If(mask.notEqual(uint(0)), () => {
            pagesToInit.element(slot).assign(pageInputIndex);
        });
    };

    const emitBody = (physicalPageIndex: TslNode, subgroups: boolean) => {
        // `if (PhysicalPageIndex >= VirtualShadowMap.MaxPhysicalPages) return;` (.usf:853-856) is a
        // mask here: the subgroup collectives of the two hoisted wave operations must stay in
        // subgroup-uniform control flow, so the out-of-range lanes are folded into the masks
        // instead of an early return (design decision 2).
        const active = physicalPageIndex.lessThan(uniforms.maxPhysicalPages).toVar();
        const safePhysicalPageIndex = select(active, physicalPageIndex, uint(0)).toVar();
        const metaDataFlags = readMetaFlags(safePhysicalPageIndex).toVar();

        const allocated = active.and(
            metaDataFlags.bitAnd(uint(VSM_FLAG_ALLOCATED)).notEqual(uint(0))
        );
        const bUnreferenced = metaDataFlags
            .bitAnd(uint(VSM_EXTENDED_FLAG_UNREFERENCED))
            .notEqual(uint(0));
        const bFullyCached = metaDataFlags.bitAnd(uint(VSM_FLAG_ANY_UNCACHED)).equal(uint(0));
        const bForceCached = metaDataFlags
            .bitAnd(uint(VSM_EXTENDED_FLAG_FORCE_CACHED))
            .notEqual(uint(0));
        // "At least one of the pages is uncached" (.usf:877-879).
        const bUncached = allocated
            .and(bUnreferenced.not())
            .and(bFullyCached.not())
            .and(bForceCached.not());

        // Clear static page if needed and it is not already cleared (.usf:882-893).
        const bClearStatic = bUncached
            .and(metaDataFlags.bitAnd(uint(VSM_FLAG_STATIC_UNCACHED)).notEqual(uint(0)))
            .and(metaDataFlags.bitAnd(uint(VSM_EXTENDED_FLAG_VIEW_UNCACHED)).equal(uint(0)))
            .and(
                useClearedFlags
                    .equal(uint(0))
                    .or(
                        metaDataFlags
                            .bitAnd(uint(VSM_EXTENDED_FLAG_STATIC_INITIALIZED))
                            .equal(uint(0))
                    )
            );
        // Clear dynamic page if it is not already cleared, or always when the static page is
        // cleared because the initialized data is then out of date too (.usf:897-906).
        const bClearDynamic = bUncached.and(
            useClearedFlags
                .equal(uint(0))
                .or(
                    metaDataFlags.bitAnd(uint(VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED)).equal(uint(0))
                )
                .or(bClearStatic)
        );

        // Hoisted wave operations (design decision 1), in UE execution order.
        emitPageToProcess(
            safePhysicalPageIndex.add(uniforms.maxPhysicalPages),
            select(bClearStatic, uint(1), uint(0)),
            subgroups
        );
        emitPageToProcess(
            safePhysicalPageIndex,
            select(bClearDynamic, uint(1), uint(0)),
            subgroups
        );

        If(bClearStatic, () => {
            incStat(VSM_STAT_NUM_PAGES_TO_CLEAR);
        });
        If(bClearDynamic, () => {
            incStat(VSM_STAT_NUM_PAGES_TO_CLEAR);
        });

        // ClearedFlags |= STATIC_INITIALIZED | STATIC_DIRTY / DYNAMIC_... (.usf:891, :904).
        const clearedFlags = select(
            bClearStatic,
            uint(VSM_EXTENDED_FLAG_STATIC_INITIALIZED | VSM_EXTENDED_FLAG_STATIC_DIRTY),
            uint(0)
        )
            .bitOr(
                select(
                    bClearDynamic,
                    uint(VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED | VSM_EXTENDED_FLAG_DYNAMIC_DIRTY),
                    uint(0)
                )
            )
            .toVar();

        // OutPhysicalPageMetaData[PhysicalPageIndex].Flags = MetaData.Flags | ClearedFlags
        // (.usf:909); the branch is the "at least one page is uncached" else arm.
        If(bUncached, () => {
            writeMetaFlags(safePhysicalPageIndex, metaDataFlags.bitOr(clearedFlags));
        });
    };

    const normalKernel = Fn(() => {
        emitBody(globalId.x, useSubgroups);
    })().computeKernel([VSM_GPU_DEFAULT_CS_GROUP_X, 1, 1]);

    const serialKernel = Fn(() => {
        vsmLoop(
            { start: uint(0), end: uniforms.maxPhysicalPages, type: "uint" },
            ({ i: physicalPageIndex }) => {
                emitBody(physicalPageIndex, false);
            }
        );
    })().computeKernel([1, 1, 1]);

    return {
        normal: {
            kernel: normalKernel,
            dispatch: getSelectPagesToInitializeDispatch(buffers.layout.maxPhysicalPages),
            serial: false
        },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true },
        useSubgroups,
        generateStats,
        useClearedFlags
    };
}

// ---------------------------------------------------------------------------------------------
// InitializePhysicalPagesIndirectCS (VirtualShadowMapPhysicalPageManagement.usf:909-1017)
// ---------------------------------------------------------------------------------------------

/** Result of {@link createInitializePhysicalPagesKernels}. */
export interface IInitializePhysicalPagesKernels {
    normal: IVirtualShadowMapGpuIndirectKernel;
    serial: IVirtualShadowMapGpuKernel;
    /** Group count the serial kernel walks (`IndirectArgs[0]`). */
    numGroups: TslNode;
}

/**
 * `InitializePhysicalPagesIndirectCS` (.usf:992-1017) in both dispatches.
 *
 * The normal kernel is dispatched indirectly from `initArgs[0]` (`.cpp:3455-3470`); the serial
 * kernel walks `groupIndex = 0 .. numGroups - 1` and `threadId = 0 .. 15` in the twin's order.
 *
 * TODO(vsm-deferred): the static-cache branch (`bStaticCached && !VIEW_UNCACHED`, copying array
 * slice 1 into the page) requires the depth-attachment pool of phase 3; the branch is kept in the
 * structure but performs no store. Test scenarios set VSM_FLAG_STATIC_UNCACHED (the production
 * hasCacheData == false state) so both sides take the clear path.
 */
export function createInitializePhysicalPagesKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms
): IInitializePhysicalPagesKernels {
    const pageMeta = buffers.views("pageMeta").ro;
    const pagesToInit = buffers.views("pagesToInit").ro;
    const pagePool = buffers.views("pagePool").rw;
    // Port-only guard counter (see VirtualShadowMapGpuLayout.ts).
    const stats = buffers.views("stats").atomic;
    const pagePoolElementCount = uniform(buffers.layout.pagePoolElementCount, "uint");
    const pagesToInitElementCount = uniform(buffers.layout.pagesToInitElementCount, "uint");
    const numGroups = uniform(0, "uint");

    const readMeta = (physicalPageIndex: TslNode, field: number) =>
        pageMeta.element(physicalPageIndex.mul(uint(VSM_PPM_STRIDE)).add(uint(field))).toVar();

    /** `GetTileInputSetup` (.usf:909-924). */
    const getTileInputSetup = (groupIndex: TslNode) => {
        const pageInputIndex = groupIndex.shiftRight(uint(VSM_GPU_LOG2_TILES_PER_PAGE_1D)).toVar();
        const localTileIndex = groupIndex.bitAnd(uint(VSM_GPU_TILES_PER_PAGE_1D - 1)).toVar();
        const tilesPerPageXYMask = uint((1 << (VSM_GPU_LOG2_TILES_PER_PAGE_1D >> 1)) - 1);
        return {
            pageInputIndex,
            tileOffsetX: localTileIndex
                .bitAnd(tilesPerPageXYMask)
                .shiftLeft(uint(VSM_GPU_LOG2_TILE_THREAD_GROUP_SIZE_XY + 1))
                .toVar(),
            tileOffsetY: localTileIndex
                .shiftRight(uint(VSM_GPU_LOG2_TILES_PER_PAGE_1D >> 1))
                .shiftLeft(uint(VSM_GPU_LOG2_TILE_THREAD_GROUP_SIZE_XY + 1))
                .toVar()
        };
    };

    /** `OutPhysicalPagePool[uint3(PixelCoord, ArrayIndex)]` as a flat u32 index. */
    const pagePoolIndex = (pixelX: TslNode, pixelY: TslNode, arrayIndex: TslNode): TslNode => {
        const pageAddressX = pixelX.shiftRight(uint(VSM_LOG2_PAGE_SIZE));
        const pageAddressY = pixelY.shiftRight(uint(VSM_LOG2_PAGE_SIZE));
        const pageIndex = pageAddressY.shiftLeft(uniforms.physicalPageRowShift).add(pageAddressX);
        // (arrayIndex * MaxPhysicalPages + PageIndex) * pageArea + pageY * PageSize + pageX
        return arrayIndex
            .mul(uniforms.maxPhysicalPages)
            .add(pageIndex)
            .mul(uint(VSM_PAGE_SIZE * VSM_PAGE_SIZE))
            .add(pixelY.bitAnd(uint(VSM_PAGE_SIZE_MASK)).mul(uint(VSM_PAGE_SIZE)))
            .add(pixelX.bitAnd(uint(VSM_PAGE_SIZE_MASK)))
            .toVar();
    };

    /** The UE thread body: one thread of the 16x16 group (.usf:993-1016). */
    const emitThread = (groupIndex: TslNode, threadIdX: TslNode, threadIdY: TslNode) => {
        const tileInput = getTileInputSetup(groupIndex);

        // PhysicalPagesToInitialize[PageInputIndex] (GetTileSetupBase, .usf:927-953).
        const rawPageIndex = readFlatTexel(
            pagesToInit,
            tileInput.pageInputIndex,
            pagesToInitElementCount
        ).toVar();
        const pageIndex = rawPageIndex.toVar();
        const arrayIndex = uint(0).toVar();
        If(rawPageIndex.greaterThanEqual(uniforms.maxPhysicalPages), () => {
            // Request to clear the static page (.usf:941-946).
            pageIndex.assign(rawPageIndex.sub(uniforms.maxPhysicalPages));
            arrayIndex.assign(uint(1));
        });
        const physPageAddress = physicalIndexToPageAddress(uniforms, pageIndex);

        // Pixel address of this thread slot (.usf:956-966, :995).
        const basePosX = physPageAddress.x
            .shiftLeft(uint(VSM_LOG2_PAGE_SIZE))
            .add(tileInput.tileOffsetX)
            .add(threadIdX)
            .toVar();
        const basePosY = physPageAddress.y
            .shiftLeft(uint(VSM_LOG2_PAGE_SIZE))
            .add(tileInput.tileOffsetY)
            .add(threadIdY)
            .toVar();

        const metaDataFlags = readMeta(pageIndex, VSM_PPM_FLAGS);
        const bStaticCached = metaDataFlags.bitAnd(uint(VSM_FLAG_STATIC_UNCACHED)).equal(uint(0));
        const bViewUncached = metaDataFlags
            .bitAnd(uint(VSM_EXTENDED_FLAG_VIEW_UNCACHED))
            .notEqual(uint(0));

        const stride = VSM_GPU_TILE_THREAD_GROUP_SIZE_XY;
        const offsets: Array<[number, number]> = [
            [0, 0],
            [stride, 0],
            [0, stride],
            [stride, stride]
        ];

        If(bStaticCached.and(bViewUncached.not()), () => {
            // TODO(vsm-deferred, GUARDED): `OutPhysicalPagePool[BasePos + (0,0,0)] =
            // OutPhysicalPagePool[BasePos + (0,0,1)]` etc. (VirtualShadowMapPhysicalPageManagement.usf
            // :998-1005) copies the static cache slice into the page. It MUST be implemented
            // before phase 5 enables the static cache; until then this branch is a loud gap: the
            // permanent production path (hasCacheData == false) never reaches it, but the static
            // cache does (STATIC_UNCACHED == 0, VIEW_UNCACHED == 0), and the counter below makes
            // that visible instead of silently leaving the page uninitialized.
            // One increment per group (the branch is group-uniform: both predicates are
            // per-page), so the counter reads "number of initialize groups that took the
            // deferred branch" = TILES_PER_PAGE_1D per selected page.
            If(threadIdX.equal(uint(0)).and(threadIdY.equal(uint(0))), () => {
                atomicAdd(stats.element(uint(VSM_GPU_STAT_DEFERRED_STATIC_CACHE_COPY)), uint(1));
            });
        }).Else(() => {
            // Clear the page to zero (.usf:1007-1014). BasePos.z is 0 (dynamic) or 1 (static).
            for (const [offsetX, offsetY] of offsets) {
                const pixelX = basePosX.add(uint(offsetX));
                const pixelY = basePosY.add(uint(offsetY));
                const index = pagePoolIndex(pixelX, pixelY, arrayIndex);
                const safeIndex = min(index, pagePoolElementCount.sub(uint(1)));
                If(index.lessThan(pagePoolElementCount), () => {
                    pagePool.element(safeIndex).assign(uint(0));
                });
            }
        });
    };

    // `[numthreads(TILE_THREAD_GROUP_SIZE_XY, TILE_THREAD_GROUP_SIZE_XY, 1)]` (.usf:991).
    const normalKernel = Fn(() => {
        const groupIndex: TslNode = workgroupId.x;
        const threadId: TslNode = localId;
        emitThread(groupIndex, threadId.x, threadId.y);
    })().computeKernel([VSM_GPU_TILE_THREAD_GROUP_SIZE_XY, VSM_GPU_TILE_THREAD_GROUP_SIZE_XY, 1]);

    const serialKernel = Fn(() => {
        vsmLoop(
            { start: uint(0), end: numGroups, type: "uint", name: "groupIndex" },
            ({ groupIndex }) => {
                vsmLoop(
                    { start: uint(0), end: uint(16), type: "uint", name: "threadY" },
                    ({ threadY }) => {
                        vsmLoop(
                            { start: uint(0), end: uint(16), type: "uint", name: "threadX" },
                            ({ threadX }) => {
                                emitThread(groupIndex, threadX, threadY);
                            }
                        );
                    }
                );
            }
        );
    })().computeKernel([1, 1, 1]);

    return {
        normal: { kernel: normalKernel, indirectArgs: "initArgs", serial: false },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true },
        numGroups
    };
}

// ---------------------------------------------------------------------------------------------
// UpdateAndClearDirtyFlagsCS (VirtualShadowMapPhysicalPageManagement.usf:1580-1636)
// ---------------------------------------------------------------------------------------------

/** Result of {@link createUpdateAndClearDirtyFlagsKernels}. */
export interface IUpdateAndClearDirtyFlagsKernels {
    normal: IVirtualShadowMapGpuKernel;
    serial: IVirtualShadowMapGpuKernel;
}

/** `DivideAndRoundUp(MaxPhysicalPages, DefaultCSGroupX)` (.cpp:1943-1957). */
export function getUpdateAndClearDirtyFlagsDispatch(
    maxPhysicalPages: number
): [number, number, number] {
    return [divideAndRoundUp(maxPhysicalPages, VSM_GPU_DEFAULT_CS_GROUP_X), 1, 1];
}

/**
 * `UpdateAndClearDirtyFlagsCS` (.usf:1627-1636) with `UpdateAndClearDirtyFlags` (.usf:1580-1625).
 *
 * Every thread reads and writes its own metadata entry and the six DirtyPageFlags slices at its own
 * index, so both dispatches are deterministic and compared bit-exactly.
 */
export function createUpdateAndClearDirtyFlagsKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms
): IUpdateAndClearDirtyFlagsKernels {
    const pageMeta = buffers.views("pageMeta").rw;
    const dirtyPageFlags = buffers.views("dirtyPageFlags").rw;

    const readMetaFlags = (physicalPageIndex: TslNode) =>
        pageMeta.element(physicalPageIndex.mul(uint(VSM_PPM_STRIDE)).add(uint(VSM_PPM_FLAGS)));
    const writeMetaFlags = (physicalPageIndex: TslNode, value: TslNode) => {
        pageMeta
            .element(physicalPageIndex.mul(uint(VSM_PPM_STRIDE)).add(uint(VSM_PPM_FLAGS)))
            .assign(value);
    };
    const dirtyIndex = (physicalPageIndex: TslNode, slice: number) =>
        physicalPageIndex.add(uniforms.maxPhysicalPages.mul(uint(slice)));

    /** `UpdateAndClearDirtyFlags(PhysicalPageIndex)` (.usf:1580-1625), returns the new flags. */
    const updateAndClearDirtyFlags = (physicalPageIndex: TslNode): TslNode => {
        // NOTE: the reads are materialized with `.toVar()`. TSL inlines a plain expression at its
        // use site, so without the var the `bDynamicDirty` test would be re-evaluated *after* the
        // clear stores below and always see 0.
        const bDynamicDirty = dirtyPageFlags
            .element(dirtyIndex(physicalPageIndex, 0))
            .notEqual(uint(0))
            .toVar();
        const bStaticDirty = dirtyPageFlags
            .element(dirtyIndex(physicalPageIndex, 1))
            .notEqual(uint(0))
            .toVar();
        const bInvalidatesDynamic = dirtyPageFlags
            .element(dirtyIndex(physicalPageIndex, 2))
            .notEqual(uint(0))
            .toVar();
        const bInvalidatesStatic = dirtyPageFlags
            .element(dirtyIndex(physicalPageIndex, 3))
            .notEqual(uint(0))
            .toVar();
        const bWPOAllowed = dirtyPageFlags
            .element(dirtyIndex(physicalPageIndex, 4))
            .notEqual(uint(0))
            .toVar();
        const bDeferredInvalidation = dirtyPageFlags
            .element(dirtyIndex(physicalPageIndex, 5))
            .notEqual(uint(0))
            .toVar();

        // Clear the dirty/invalidation flags (.usf:1596-1602).
        for (let slice = 0; slice < 6; ++slice) {
            dirtyPageFlags.element(dirtyIndex(physicalPageIndex, slice)).assign(uint(0));
        }

        // Collect/compress them into physical page flags (.usf:1604-1624).
        const flags = readMetaFlags(physicalPageIndex).toVar();
        If(flags.notEqual(uint(0)), () => {
            // In this path it means we wrote something to the page, so no longer initialized.
            If(bDynamicDirty, () => {
                flags.assign(
                    flags
                        .bitAnd(uint(~VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED >>> 0))
                        .bitOr(uint(VSM_EXTENDED_FLAG_DYNAMIC_DIRTY))
                );
            });
            If(bStaticDirty, () => {
                flags.assign(
                    flags
                        .bitAnd(uint(~VSM_EXTENDED_FLAG_STATIC_INITIALIZED >>> 0))
                        .bitOr(uint(VSM_EXTENDED_FLAG_STATIC_DIRTY))
                );
            });
            flags.assign(
                flags.bitOr(
                    select(bInvalidatesDynamic, uint(VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC), uint(0))
                        .bitOr(
                            select(
                                bInvalidatesStatic,
                                uint(VSM_EXTENDED_FLAG_INVALIDATE_STATIC),
                                uint(0)
                            )
                        )
                        .bitOr(select(bWPOAllowed, uint(VSM_EXTENDED_FLAG_FORCE_CACHED), uint(0)))
                        .bitOr(
                            select(
                                bDeferredInvalidation,
                                uint(VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION),
                                uint(0)
                            )
                        )
                )
            );
            // Update the metadata on the page (.usf:1622).
            writeMetaFlags(physicalPageIndex, flags);
        });
        return flags;
    };

    const emitThread = (physicalPageIndex: TslNode) => {
        updateAndClearDirtyFlags(physicalPageIndex);
    };

    const normalKernel = Fn(() => {
        // if (PhysicalPageIndex >= VirtualShadowMap.MaxPhysicalPages) return; (.usf:1629-1632)
        const physicalPageIndex: TslNode = globalId.x;
        If(physicalPageIndex.lessThan(uniforms.maxPhysicalPages), () => {
            emitThread(physicalPageIndex);
        });
    })().computeKernel([VSM_GPU_DEFAULT_CS_GROUP_X, 1, 1]);

    const serialKernel = Fn(() => {
        vsmLoop(
            { start: uint(0), end: uniforms.maxPhysicalPages, type: "uint" },
            ({ i: physicalPageIndex }) => {
                emitThread(physicalPageIndex);
            }
        );
    })().computeKernel([1, 1, 1]);

    return {
        normal: {
            kernel: normalKernel,
            dispatch: getUpdateAndClearDirtyFlagsDispatch(buffers.layout.maxPhysicalPages),
            serial: false
        },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true }
    };
}

// ---------------------------------------------------------------------------------------------
// SelectPagesForHZBAndUpdateDirtyFlagsCS (VirtualShadowMapPhysicalPageManagement.usf:1643-1681)
// ---------------------------------------------------------------------------------------------

/** Result of {@link createSelectPagesForHZBAndUpdateDirtyFlagsKernels}. */
export interface ISelectPagesForHZBAndUpdateDirtyFlagsKernels {
    normal: IVirtualShadowMapGpuKernel;
    serial: IVirtualShadowMapGpuKernel;
    useSubgroups: boolean;
    generateStats: boolean;
    /** `bForceFullHZBUpdate` / `VirtualShadowMap.StaticHZBArrayIndex`. */
    forceFullHZBUpdate: TslNode;
    staticHZBArrayIndex: TslNode;
}

/** `DivideAndRoundUp(MaxPhysicalPages, DefaultCSGroupX)` (.cpp:4851-4861). */
export function getSelectPagesForHZBAndUpdateDirtyFlagsDispatch(
    maxPhysicalPages: number
): [number, number, number] {
    return [divideAndRoundUp(maxPhysicalPages, VSM_GPU_DEFAULT_CS_GROUP_X), 1, 1];
}

/**
 * `SelectPagesForHZBAndUpdateDirtyFlagsCS` (.usf:1643-1681).
 *
 * The dirty-flag update and the selection both run per physical page; only the selection part is
 * ported (the HZB build passes of phase 6 consume `hzbArgs` / `pagesForHZB`). The two
 * `WaveInterlockedAddScalar_` calls are hoisted with 0 / TILES masks, and their order (tile groups
 * first, then the top-reduction counter) matches UE.
 */
export function createSelectPagesForHZBAndUpdateDirtyFlagsKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    options: IVirtualShadowMapPageFlagKernelOptions = {}
): ISelectPagesForHZBAndUpdateDirtyFlagsKernels {
    const useSubgroups = options.useSubgroups !== false;
    const generateStats = options.generateStats === true;

    const pageMeta = buffers.views("pageMeta").rw;
    const dirtyPageFlags = buffers.views("dirtyPageFlags").rw;
    const hzbArgs = buffers.views("hzbArgs").atomic;
    const pagesForHZB = buffers.views("pagesForHZB").rw;
    const stats = generateStats ? buffers.views("stats").atomic : null;
    const incStat = generateStats ? createStatIncrement(stats!) : (_stat: number) => {};

    const forceFullHZBUpdate = uniform(0, "uint");
    const staticHZBArrayIndex = uniform(0, "uint");

    const readMetaFlags = (physicalPageIndex: TslNode) =>
        pageMeta.element(physicalPageIndex.mul(uint(VSM_PPM_STRIDE)).add(uint(VSM_PPM_FLAGS)));
    const writeMetaFlags = (physicalPageIndex: TslNode, value: TslNode) => {
        pageMeta
            .element(physicalPageIndex.mul(uint(VSM_PPM_STRIDE)).add(uint(VSM_PPM_FLAGS)))
            .assign(value);
    };
    const dirtyIndex = (physicalPageIndex: TslNode, slice: number) =>
        physicalPageIndex.add(uniforms.maxPhysicalPages.mul(uint(slice)));

    /** `UpdateAndClearDirtyFlags` (.usf:1580-1625) returning the updated flags. */
    const updateAndClearDirtyFlags = (physicalPageIndex: TslNode): TslNode => {
        // NOTE: the reads are materialized with `.toVar()`. TSL inlines a plain expression at its
        // use site, so without the var the `bDynamicDirty` test would be re-evaluated *after* the
        // clear stores below and always see 0.
        const bDynamicDirty = dirtyPageFlags
            .element(dirtyIndex(physicalPageIndex, 0))
            .notEqual(uint(0))
            .toVar();
        const bStaticDirty = dirtyPageFlags
            .element(dirtyIndex(physicalPageIndex, 1))
            .notEqual(uint(0))
            .toVar();
        const bInvalidatesDynamic = dirtyPageFlags
            .element(dirtyIndex(physicalPageIndex, 2))
            .notEqual(uint(0))
            .toVar();
        const bInvalidatesStatic = dirtyPageFlags
            .element(dirtyIndex(physicalPageIndex, 3))
            .notEqual(uint(0))
            .toVar();
        const bWPOAllowed = dirtyPageFlags
            .element(dirtyIndex(physicalPageIndex, 4))
            .notEqual(uint(0))
            .toVar();
        const bDeferredInvalidation = dirtyPageFlags
            .element(dirtyIndex(physicalPageIndex, 5))
            .notEqual(uint(0))
            .toVar();

        for (let slice = 0; slice < 6; ++slice) {
            dirtyPageFlags.element(dirtyIndex(physicalPageIndex, slice)).assign(uint(0));
        }

        const flags = readMetaFlags(physicalPageIndex).toVar();
        If(flags.notEqual(uint(0)), () => {
            If(bDynamicDirty, () => {
                flags.assign(
                    flags
                        .bitAnd(uint(~VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED >>> 0))
                        .bitOr(uint(VSM_EXTENDED_FLAG_DYNAMIC_DIRTY))
                );
            });
            If(bStaticDirty, () => {
                flags.assign(
                    flags
                        .bitAnd(uint(~VSM_EXTENDED_FLAG_STATIC_INITIALIZED >>> 0))
                        .bitOr(uint(VSM_EXTENDED_FLAG_STATIC_DIRTY))
                );
            });
            flags.assign(
                flags.bitOr(
                    select(bInvalidatesDynamic, uint(VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC), uint(0))
                        .bitOr(
                            select(
                                bInvalidatesStatic,
                                uint(VSM_EXTENDED_FLAG_INVALIDATE_STATIC),
                                uint(0)
                            )
                        )
                        .bitOr(select(bWPOAllowed, uint(VSM_EXTENDED_FLAG_FORCE_CACHED), uint(0)))
                        .bitOr(
                            select(
                                bDeferredInvalidation,
                                uint(VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION),
                                uint(0)
                            )
                        )
                )
            );
            writeMetaFlags(physicalPageIndex, flags);
        });
        return flags;
    };

    const emitThread = (physicalPageIndex: TslNode, subgroups: boolean) => {
        // `if (PhysicalPageIndex >= VirtualShadowMap.MaxPhysicalPages) return;` (.usf:1645-1648)
        // is a mask: the two hoisted wave operations have to stay in subgroup-uniform control
        // flow (design decision 2). The dirty-flag update itself stays behind the guard so an
        // out-of-range lane can never rewrite page 0's state.
        const active = physicalPageIndex.lessThan(uniforms.maxPhysicalPages).toVar();
        const safePhysicalPageIndex = select(active, physicalPageIndex, uint(0)).toVar();
        const physicalPageFlags = uint(0).toVar();
        If(active, () => {
            physicalPageFlags.assign(updateAndClearDirtyFlags(safePhysicalPageIndex));
        });

        const allocated = active.and(
            physicalPageFlags.bitAnd(uint(VSM_FLAG_ALLOCATED)).notEqual(uint(0))
        );
        const bStaticDirty = physicalPageFlags
            .bitAnd(uint(VSM_EXTENDED_FLAG_STATIC_DIRTY))
            .notEqual(uint(0));
        const bDynamicDirty = physicalPageFlags
            .bitAnd(uint(VSM_EXTENDED_FLAG_DYNAMIC_DIRTY))
            .notEqual(uint(0));
        const bUnreferenced = physicalPageFlags
            .bitAnd(uint(VSM_EXTENDED_FLAG_UNREFERENCED))
            .notEqual(uint(0));
        const bViewUncached = physicalPageFlags
            .bitAnd(uint(VSM_EXTENDED_FLAG_VIEW_UNCACHED))
            .notEqual(uint(0));
        const bHasSeparateDynamicHZB = staticHZBArrayIndex.notEqual(uint(0));
        const bNeedDynamicBuild = bViewUncached.or(bHasSeparateDynamicHZB).and(bDynamicDirty);
        // Skip it if it's not referenced (.usf:1662-1666).
        const bRebuildHZB = bStaticDirty.or(bNeedDynamicBuild).and(bUnreferenced.not());
        const selected = allocated.and(forceFullHZBUpdate.notEqual(uint(0)).or(bRebuildHZB));

        // Hoisted wave operations (design decision 1), in UE execution order (.usf:1671-1678).
        const tilesWave = waveInterlockedAddScalar(
            hzbArgs.element(uint(0)),
            select(selected, uint(VSM_GPU_TILES_PER_PAGE_1D), uint(0)),
            { useSubgroups: subgroups, elementType: "uint" }
        );
        waveInterlockedAddScalar(hzbArgs.element(uint(4)), select(selected, uint(1), uint(0)), {
            useSubgroups: subgroups,
            elementType: "uint"
        });

        If(selected, () => {
            incStat(VSM_STAT_NUM_HZB_PAGES_BUILT);
            // OutPhysicalPagesForHZB[GroupCount >> LOG2_TILES_PER_PAGE_1D] = PhysicalPageIndex
            pagesForHZB
                .element(tilesWave.original.shiftRight(uint(VSM_GPU_LOG2_TILES_PER_PAGE_1D)))
                .assign(safePhysicalPageIndex);
        });
    };

    const normalKernel = Fn(() => {
        emitThread(globalId.x, useSubgroups);
    })().computeKernel([VSM_GPU_DEFAULT_CS_GROUP_X, 1, 1]);

    const serialKernel = Fn(() => {
        vsmLoop(
            { start: uint(0), end: uniforms.maxPhysicalPages, type: "uint" },
            ({ i: physicalPageIndex }) => {
                emitThread(physicalPageIndex, false);
            }
        );
    })().computeKernel([1, 1, 1]);

    return {
        normal: {
            kernel: normalKernel,
            dispatch: getSelectPagesForHZBAndUpdateDirtyFlagsDispatch(
                buffers.layout.maxPhysicalPages
            ),
            serial: false
        },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true },
        useSubgroups,
        generateStats,
        forceFullHZBUpdate,
        staticHZBArrayIndex
    };
}
