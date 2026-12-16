/* Copyright (C) 2025 flywave.gl contributors */

/**
 * The three Virtual Shadow Map page management compute kernels of step T1a-1, ported line by line
 * from Unreal Engine 5.8.4
 * `Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPhysicalPageManagement.usf`:
 *
 *   - InitPageRectBounds          .usf:116-144   (+ numthreads VSM_DEFAULT_CS_GROUP_X, .usf:113)
 *   - AppendPhysicalPageLists     .usf:731-799   (copy and count-update variants)
 *   - ClearPageTableCS            .usf:637-643   (+ FClearPageTableWorker .usf:572-633,
 *                                                 ClearMip .usf:560-568)
 *
 * Every kernel exists in two forms that call the *same* statement-emitting function:
 *   - `normal`: the UE dispatch and workgroup size, indices from `globalId` / `dispatchThreadId`;
 *   - `serial`: dispatch (1,1,1) with a single thread that walks the index space ascending in the
 *     CPU twin's serialization order (`reference/VirtualShadowMapPhysicalPageManagement.ts`).
 * The serial form is what proves bit-exact equality with the twin, including list order.
 *
 * Representation notes (see the phase report for the full list):
 *   - UE's page table / page flags / page request flags textures become flat u32 storage buffers.
 *     Index = `y * width + x` (the twin's `getPageTableTexelIndex`); the page flag mip levels share
 *     one arena whose per-level width/height/offset are uniforms.
 *   - UE's `VirtualShadowMap` uniform buffer is modelled with scalar u32 uniforms.
 *   - The `PAGE_TABLE_TEX2D_SIZE_X/Y` and `VSM_MAX_SINGLE_PAGE_SHADOW_MAPS` compile-time constants
 *     stay compile-time constants, exactly as in the shader.
 */

import { Fn, globalId } from "three/tsl";

import {
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_LOG2_LEVEL0_DIM_PAGES_XY,
    VSM_LOG2_PAGE_SIZE,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_PAGE_SIZE_MASK,
    VSM_PAGE_TABLE_TEX2D_SIZE_X,
    VSM_PAGE_TABLE_TEX2D_SIZE_Y
} from "../VirtualShadowMapDefinitions";
import {
    VSM_PSD_DECODE_OFFSET_LIGHT_TYPE,
    VSM_PSD_DECODE_OFFSET_MIN_MIP_LEVEL
} from "../VirtualShadowMapProjectionData";
import { type VirtualShadowMapGpuBuffers } from "./VirtualShadowMapGpuBuffers";
import { type IVirtualShadowMapGpuLayout, divideAndRoundUp } from "./VirtualShadowMapGpuLayout";
import { type IVirtualShadowMapPerPagePass } from "./VirtualShadowMapPerPageDispatch";
import {
    type TslNode,
    If,
    max,
    min,
    select,
    uint,
    uniform,
    vsmLoop
} from "./VirtualShadowMapTslInterop";

/** `VSM_DEFAULT_CS_GROUP_X` (VirtualShadowMapArray.cpp:1503-1516, .usf:113). */
export const VSM_GPU_DEFAULT_CS_GROUP_X = 256;
/** `PER_PAGE_THREAD_GROUP_SIZE_XY` (VirtualShadowMapArray.cpp:1503). */
export const VSM_GPU_PER_PAGE_THREAD_GROUP_SIZE_XY = 8;
/** `PHYSICAL_PAGE_LIST_*` (.usf:33-44). */
export const VSM_GPU_PHYSICAL_PAGE_LIST_LRU = 0;
export const VSM_GPU_PHYSICAL_PAGE_LIST_AVAILABLE = 1;
export const VSM_GPU_PHYSICAL_PAGE_LIST_EMPTY = 2;
export const VSM_GPU_PHYSICAL_PAGE_LIST_REQUESTED = 3;

/** A compiled kernel plus the dispatch the harness has to issue. */
export interface IVirtualShadowMapGpuKernel {
    kernel: TslNode;
    dispatch: [number, number, number];
    serial: boolean;
}

/** Uniforms that mirror the `VirtualShadowMap` uniform buffer fields these kernels read. */
export interface IVirtualShadowMapGpuLayoutUniforms {
    maxPhysicalPages: TslNode;
    /** `VirtualShadowMap.MaxPhysicalPages + 1` (.usf:45-48). */
    physicalPageListStride: TslNode;
    physicalPageRowMask: TslNode;
    physicalPageRowShift: TslNode;
    pageTableRowMask: TslNode;
    pageTableRowShift: TslNode;
    pageTableWidth: TslNode;
    /** Per-mip page flag arena geometry (width, height and element offset for levels 0..6). */
    pageFlagsMipWidth: TslNode[];
    pageFlagsMipHeight: TslNode[];
    pageFlagsMipOffset: TslNode[];
    /** `VirtualShadowMap.NumSinglePageShadowMaps` (.usf:127). */
    numSinglePageShadowMaps: TslNode;
    /** Element offset of `VSM_PSD_DECODE_OFFSET_LIGHT_TYPE` / `..._MIN_MIP_LEVEL` in u32s. */
    projectionLightTypeWord: TslNode;
    projectionMinMipLevelWord: TslNode;
    projectionDataStrideWords: TslNode;
}

/**
 * Creates the layout-derived uniforms once per layout. Everything the kernels need from the UE
 * uniform buffer lives here so a kernel never bakes a layout number into the shader text.
 */
export function createVirtualShadowMapGpuLayoutUniforms(
    layout: IVirtualShadowMapGpuLayout
): IVirtualShadowMapGpuLayoutUniforms {
    return {
        maxPhysicalPages: uniform(layout.maxPhysicalPages, "uint"),
        physicalPageListStride: uniform(layout.physicalPageListStride, "uint"),
        physicalPageRowMask: uniform(layout.pageManagement.uniforms.PhysicalPageRowMask, "uint"),
        physicalPageRowShift: uniform(layout.pageManagement.uniforms.PhysicalPageRowShift, "uint"),
        pageTableRowMask: uniform(layout.pageManagement.uniforms.PageTableRowMask, "uint"),
        pageTableRowShift: uniform(layout.pageManagement.uniforms.PageTableRowShift, "uint"),
        pageTableWidth: uniform(layout.pageTableWidth, "uint"),
        pageFlagsMipWidth: layout.pageFlagsMips.map(mip => uniform(mip.width, "uint")),
        pageFlagsMipHeight: layout.pageFlagsMips.map(mip => uniform(mip.height, "uint")),
        pageFlagsMipOffset: layout.pageFlagsMips.map(mip => uniform(mip.offset, "uint")),
        numSinglePageShadowMaps: uniform(0, "uint"),
        projectionLightTypeWord: uniform(Math.floor(VSM_PSD_DECODE_OFFSET_LIGHT_TYPE / 4), "uint"),
        projectionMinMipLevelWord: uniform(
            Math.floor(VSM_PSD_DECODE_OFFSET_MIN_MIP_LEVEL / 4),
            "uint"
        ),
        projectionDataStrideWords: uniform(Math.floor(layout.projectionDataStrideBytes / 4), "uint")
    };
}

/** Reads `ProjectionData[slot].MinMipLevel` (VirtualShadowMapProjectionStructs.ush:112). */
function readProjectionMinMipLevel(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    virtualShadowMapId: TslNode
): TslNode {
    const projectionData = buffers.views("projectionData").ro;
    return projectionData
        .element(
            virtualShadowMapId
                .mul(uniforms.projectionDataStrideWords)
                .add(uniforms.projectionMinMipLevelWord)
        )
        .toVar();
}

/** Reads `ProjectionData[slot].LightType` (VirtualShadowMapProjectionStructs.ush:22). */
function readProjectionLightType(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    virtualShadowMapId: TslNode
): TslNode {
    const projectionData = buffers.views("projectionData").ro;
    return projectionData
        .element(
            virtualShadowMapId
                .mul(uniforms.projectionDataStrideWords)
                .add(uniforms.projectionLightTypeWord)
        )
        .toVar();
}

/**
 * `FPerPageDispatchSetup::ExecuteInternal` mip range (VirtualShadowMapPerPageDispatch.ush:79-99):
 *   single page -> [VSM_MAX_MIP_LEVELS - 1, VSM_MAX_MIP_LEVELS)
 *   directional -> end = 1
 *   both        -> start = ProjectionData.MinMipLevel
 */
function calcMipLevelRange(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    virtualShadowMapId: TslNode
): { mipLevelStart: TslNode; mipLevelEnd: TslNode } {
    const isSinglePage = virtualShadowMapId.lessThan(uint(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS));
    const minMipLevel = readProjectionMinMipLevel(buffers, uniforms, virtualShadowMapId);
    const lightType = readProjectionLightType(buffers, uniforms, virtualShadowMapId);
    const mipLevelStart = select(isSinglePage, uint(VSM_MAX_MIP_LEVELS - 1), minMipLevel).toVar();
    const mipLevelEnd = select(
        isSinglePage,
        uint(VSM_MAX_MIP_LEVELS),
        select(lightType.equal(uint(0)), uint(1), uint(VSM_MAX_MIP_LEVELS))
    ).toVar();
    return { mipLevelStart, mipLevelEnd };
}

/**
 * `CalcPageTableLevelOffset` (VirtualShadowMapPageAccessCommon.ush:127-155).
 *
 * Returns the `FVirtualSMLevelOffset` texel offset (`LevelTexelOffset`) and the packed
 * `bIsSinglePageSM` flag.
 */
function calcPageTableLevelOffset(
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    virtualShadowMapId: TslNode,
    mipLevel: TslNode
): { x: TslNode; y: TslNode; isSinglePage: TslNode } {
    const isSinglePage = virtualShadowMapId.lessThan(uint(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS));
    const offsetX = uint(0).toVar();
    const offsetY = uint(0).toVar();

    // Single-page shadow maps are folded into the first page (0,0).
    If(isSinglePage, () => {
        offsetY.assign(virtualShadowMapId.shiftRight(uint(7)));
        offsetX.assign(virtualShadowMapId.bitAnd(uint(VSM_PAGE_SIZE_MASK)));
    }).Else(() => {
        // Skip the first entry as it is reserved for the single-page maps (.ush:236-241).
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

        // CalcLevelOffsets (VirtualShadowMapPageAccessCommon.ush:87-100).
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
 * `CalcPageOffset` (VirtualShadowMapPageAccessCommon.ush:192-215) for the tile/page address:
 * full shadow maps add the page address to the level offset, single-page maps do not.
 */
function calcPageOffset(
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    virtualShadowMapId: TslNode,
    mipLevel: TslNode,
    pageX: TslNode,
    pageY: TslNode
): { x: TslNode; y: TslNode; levelX: TslNode; levelY: TslNode; isSinglePage: TslNode } {
    const levelOffset = calcPageTableLevelOffset(uniforms, virtualShadowMapId, mipLevel);
    const levelX = levelOffset.x.toVar();
    const levelY = levelOffset.y.toVar();
    const x = levelX.toVar();
    const y = levelY.toVar();
    If(levelOffset.isSinglePage.not(), () => {
        x.addAssign(pageX);
        y.addAssign(pageY);
    });
    // The level offset (without the page address) is what ClearMip shifts down (.usf:560-568);
    // the page offset is the base-level texel address (.usf:585).
    return { x, y, levelX, levelY, isSinglePage: levelOffset.isSinglePage };
}

/** `CalcLevelDimsPages` (VirtualShadowMapPageAccessCommon.ush:77-80). */
function calcLevelDimsPages(mipLevel: TslNode): TslNode {
    return uint(1).shiftLeft(uint(VSM_LOG2_LEVEL0_DIM_PAGES_XY).sub(mipLevel));
}

/** Flat page table / page request flag index (`y * width + x`). */
function pageTableIndex(
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    x: TslNode,
    y: TslNode
): TslNode {
    return y.mul(uniforms.pageTableWidth).add(x);
}

// ---------------------------------------------------------------------------------------------
// InitPageRectBounds (.usf:116-144)
// ---------------------------------------------------------------------------------------------

/** Result of {@link createInitPageRectBoundsKernels}. */
export interface IInitPageRectBoundsKernels {
    normal: IVirtualShadowMapGpuKernel;
    serial: IVirtualShadowMapGpuKernel;
    /** `NumPageRectsToClear` uniform. */
    numPageRectsToClear: TslNode;
}

/** Dispatch for the UE `[numthreads(256,1,1)]` pass (VirtualShadowMapArray.cpp:2810-2816). */
export function getInitPageRectBoundsDispatch(
    numPageRectsToClear: number
): [number, number, number] {
    return [divideAndRoundUp(numPageRectsToClear, VSM_GPU_DEFAULT_CS_GROUP_X), 1, 1];
}

/**
 * `InitPageRectBounds` (.usf:116-144) in both dispatches.
 *
 * The statement emitter is shared: `emitIndex(index)` is exactly the UE thread body. The serial
 * kernel walks `index = 0 .. NumPageRectsToClear - 1` in ascending order, which is also the twin's
 * loop order.
 */
export function createInitPageRectBoundsKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    numPageRectsToClear: number
): IInitPageRectBoundsKernels {
    const numPageRectsToClearUniform = uniform(numPageRectsToClear, "uint");
    const uncachedBounds = buffers.views("uncachedPageRectBounds").rw;
    const allocatedBounds = buffers.views("allocatedPageRectBounds").rw;
    const pageLists = buffers.views("pageLists").rw;

    /** SetPhysicalPageListCount (.usf:66-69). */
    const setPhysicalPageListCount = (pageList: number, count: TslNode) => {
        pageLists
            .element(
                uint(pageList).mul(uniforms.physicalPageListStride).add(uniforms.maxPhysicalPages)
            )
            .assign(count);
    };

    const emitIndex = (index: TslNode) => {
        const rectOffset = index.toVar();
        If(
            index.greaterThanEqual(uniforms.numSinglePageShadowMaps.mul(uint(VSM_MAX_MIP_LEVELS))),
            () => {
                // The full shadow maps are offset to a distant part of the ID range (.usf:126-131).
                rectOffset.addAssign(
                    uint(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS * VSM_MAX_MIP_LEVELS).sub(
                        uniforms.numSinglePageShadowMaps.mul(uint(VSM_MAX_MIP_LEVELS))
                    )
                );
            }
        );

        // uint4 Empty = uint4(VSM_LEVEL0_DIM_PAGES_XY, VSM_LEVEL0_DIM_PAGES_XY, 0, 0);
        const base = rectOffset.mul(uint(4));
        uncachedBounds.element(base).assign(uint(VSM_LEVEL0_DIM_PAGES_XY));
        uncachedBounds.element(base.add(uint(1))).assign(uint(VSM_LEVEL0_DIM_PAGES_XY));
        uncachedBounds.element(base.add(uint(2))).assign(uint(0));
        uncachedBounds.element(base.add(uint(3))).assign(uint(0));
        allocatedBounds.element(base).assign(uint(VSM_LEVEL0_DIM_PAGES_XY));
        allocatedBounds.element(base.add(uint(1))).assign(uint(VSM_LEVEL0_DIM_PAGES_XY));
        allocatedBounds.element(base.add(uint(2))).assign(uint(0));
        allocatedBounds.element(base.add(uint(3))).assign(uint(0));

        // Clear the various list counters (.usf:133-143).
        If(index.equal(uint(0)), () => {
            // These lists are going to start "full" before packing
            setPhysicalPageListCount(VSM_GPU_PHYSICAL_PAGE_LIST_LRU, uniforms.maxPhysicalPages);
            // These start empty and are added to as elements are removed from the LRU one
            setPhysicalPageListCount(VSM_GPU_PHYSICAL_PAGE_LIST_AVAILABLE, uint(0));
            setPhysicalPageListCount(VSM_GPU_PHYSICAL_PAGE_LIST_EMPTY, uint(0));
            setPhysicalPageListCount(VSM_GPU_PHYSICAL_PAGE_LIST_REQUESTED, uint(0));
        });
    };

    const normalKernel = Fn(() => {
        // `globalId` is typed, the uniform nodes are dynamic: keep the dispatch id untyped.
        const dispatchThreadId: TslNode = globalId;
        const index: TslNode = dispatchThreadId.x.toVar();
        If(index.lessThan(numPageRectsToClearUniform), () => {
            emitIndex(index);
        });
    })().computeKernel([VSM_GPU_DEFAULT_CS_GROUP_X, 1, 1]);

    const serialKernel = Fn(() => {
        vsmLoop(
            { start: uint(0), end: numPageRectsToClearUniform, type: "uint" },
            ({ i: index }) => {
                emitIndex(index);
            }
        );
    })().computeKernel([1, 1, 1]);

    return {
        normal: {
            kernel: normalKernel,
            dispatch: getInitPageRectBoundsDispatch(numPageRectsToClear),
            serial: false
        },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true },
        numPageRectsToClear: numPageRectsToClearUniform
    };
}

// ---------------------------------------------------------------------------------------------
// AppendPhysicalPageLists (.usf:731-799)
// ---------------------------------------------------------------------------------------------

/** Result of {@link createAppendPhysicalPageListsKernels}. */
export interface IAppendPhysicalPageListsKernels {
    normal: IVirtualShadowMapGpuKernel;
    serial: IVirtualShadowMapGpuKernel;
    /** `bAppendEmptyToAvailable` (EMPTY -> AVAILABLE when 1, AVAILABLE -> REQUESTED when 0). */
    bAppendEmptyToAvailable: TslNode;
    /** `bUpdateCounts` (1 = the single-group count update pass). */
    bUpdateCounts: TslNode;
}

/** Dispatch of the two AppendPhysicalPageLists passes (VirtualShadowMapArray.cpp:2350-2372). */
export function getAppendPhysicalPageListsDispatch(
    mode: "copy" | "counts",
    maxPhysicalPages: number
): [number, number, number] {
    return mode === "counts"
        ? [1, 1, 1]
        : [divideAndRoundUp(maxPhysicalPages, VSM_GPU_DEFAULT_CS_GROUP_X), 1, 1];
}

/**
 * `AppendPhysicalPageLists` (.usf:731-799) in both dispatches.
 *
 * `emitThread(threadId)` is the UE thread body. The serial kernel runs it for every
 * `threadId = 0 .. MaxPhysicalPages - 1`; the copy branch only writes when `threadId < CopyCount`
 * and the count branch only writes for `threadId == 0`, exactly like the real dispatch.
 */
export function createAppendPhysicalPageListsKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms
): IAppendPhysicalPageListsKernels {
    const pageLists = buffers.views("pageLists").rw;
    const bAppendEmptyToAvailable = uniform(0, "uint");
    const bUpdateCounts = uniform(0, "uint");

    /** GetPhysicalPageListCount (.usf:61-64). */
    const listCountOffset = (pageList: TslNode) =>
        pageList.mul(uniforms.physicalPageListStride).add(uniforms.maxPhysicalPages);

    const emitThread = (threadId: TslNode) => {
        // We only need two variants currently, EMPTY->AVAILABLE and AVAILABLE->REQUESTED.
        const inputList = select(
            bAppendEmptyToAvailable.notEqual(uint(0)),
            uint(VSM_GPU_PHYSICAL_PAGE_LIST_EMPTY),
            uint(VSM_GPU_PHYSICAL_PAGE_LIST_AVAILABLE)
        ).toVar();
        const outputList = select(
            bAppendEmptyToAvailable.notEqual(uint(0)),
            uint(VSM_GPU_PHYSICAL_PAGE_LIST_AVAILABLE),
            uint(VSM_GPU_PHYSICAL_PAGE_LIST_REQUESTED)
        ).toVar();

        const inputCount = pageLists.element(listCountOffset(inputList)).toVar();
        const outputCount = pageLists.element(listCountOffset(outputList)).toVar();
        // int CopyCount = max(0, min(InputCount, int(MaxPhysicalPages) - OutputCount));
        const copyCount = max(
            min(inputCount, uniforms.maxPhysicalPages.toInt().sub(outputCount)),
            0
        ).toVar();

        If(bUpdateCounts.notEqual(uint(0)), () => {
            // Update pass (after copy pass): only thread 0 (.usf:756-777).
            If(threadId.equal(uint(0)), () => {
                pageLists.element(listCountOffset(outputList)).assign(outputCount.add(copyCount));
                pageLists.element(listCountOffset(inputList)).assign(0);
            });
        }).Else(() => {
            // Copy pass: threads < CopyCount copy one item, order preserving (.usf:788-796).
            If(threadId.toInt().lessThan(copyCount), () => {
                const inputItem = pageLists
                    .element(inputList.mul(uniforms.physicalPageListStride).add(threadId))
                    .toVar();
                pageLists
                    .element(
                        outputList
                            .mul(uniforms.physicalPageListStride)
                            .add(outputCount.add(threadId))
                    )
                    .assign(inputItem);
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
            ({ i: threadId }) => {
                emitThread(threadId);
            }
        );
    })().computeKernel([1, 1, 1]);

    return {
        normal: {
            kernel: normalKernel,
            dispatch: getAppendPhysicalPageListsDispatch("copy", buffers.layout.maxPhysicalPages),
            serial: false
        },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true },
        bAppendEmptyToAvailable,
        bUpdateCounts
    };
}

// ---------------------------------------------------------------------------------------------
// ClearPageTableCS (.usf:637-643, FClearPageTableWorker .usf:572-633, ClearMip .usf:560-568)
// ---------------------------------------------------------------------------------------------

/** Destination of a ClearPageTable pass (VirtualShadowMapArray.cpp:2738, :2943-2944). */
export type VirtualShadowMapGpuClearPageTableTarget =
    | "pageTable"
    | "pageRequestFlags"
    | "pageFlags";

/** Result of {@link createClearPageTableKernels}. */
export interface IClearPageTableKernels {
    normal: IVirtualShadowMapGpuKernel;
    serial: IVirtualShadowMapGpuKernel;
    target: VirtualShadowMapGpuClearPageTableTarget;
    clearValue: TslNode;
    sampleStride: TslNode;
    virtualShadowMapIdsOffset: TslNode;
    numVirtualShadowMapIds: TslNode;
    perPageDispatchDimXY: TslNode;
    useThreadPerId: TslNode;
    serialVirtualShadowMapId: TslNode;
    /** Applies one `IVirtualShadowMapPerPagePass` to the normal kernel's uniforms. */
    setPerPagePass: (pass: IVirtualShadowMapPerPagePass) => void;
}

/** Dispatch of one per-page pass (`FPerPageShaderDispatcher::AddPass`, .cpp:1649-1665). */
export function getClearPageTableDispatch(
    pass: IVirtualShadowMapPerPagePass
): [number, number, number] {
    return [pass.dispatch[0], pass.dispatch[1], pass.dispatch[2]];
}

/**
 * `ClearPageTableCS` (.usf:637-643) with `FClearPageTableWorker::Run` (.usf:572-633).
 *
 * The per-page dispatch setup is `FPerPageDispatchSetup::Execute`
 * (VirtualShadowMapPerPageDispatch.ush:106-119): the thread-per-id bin walks 2D page coordinates
 * from `DispatchThreadId.xy` with a stride of `PerPageDispatchDimXY`, the other bins take the VSM id
 * from `VirtualShadowMapIds[IdsOffset + DispatchThreadId.z]`.
 *
 * `emitPage(mipLevel, pageX, pageY)` is the worker body, shared by both variants. The serial kernel
 * walks the twin's order (`mipLevel`, then `pageY`, then `pageX`).
 *
 * TODO(vsm-deferred): the `SampleStride == 2` branch (.usf:590-609) belongs to the receiver-mask
 * buffers, which are out of the minimal scope; the factory throws for `sampleStride != 1`.
 */
export function createClearPageTableKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    target: VirtualShadowMapGpuClearPageTableTarget,
    clearValue = 0,
    sampleStride = 1
): IClearPageTableKernels {
    // TODO(vsm-deferred): the SampleStride == 2 branch (.usf:590-609) belongs to the receiver-mask
    // buffers, which are out of the minimal scope.
    if (sampleStride !== 1) {
        throw new Error(
            `ClearPageTable sampleStride=${sampleStride} is not ported (receiver masks are ` +
                `TODO(vsm-deferred)); only sampleStride 1 is supported`
        );
    }
    const destination = buffers.views(target).rw;
    // Page flags are the only target with mip levels (SampleStride 1 -> 7 mips, .cpp:2649-2651).
    const destinationMips = target === "pageFlags" ? buffers.views("pageFlags").rw : null;
    const virtualShadowMapIds = buffers.views("vsmIds").ro;

    const clearValueUniform = uniform(clearValue, "uint");
    const sampleStrideUniform = uniform(sampleStride, "uint");
    const virtualShadowMapIdsOffset = uniform(0, "uint");
    const numVirtualShadowMapIds = uniform(0, "uint");
    const perPageDispatchDimXY = uniform(VSM_GPU_PER_PAGE_THREAD_GROUP_SIZE_XY, "uint");
    const useThreadPerId = uniform(0, "uint");
    const serialVirtualShadowMapId = uniform(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS, "uint");

    /**
     * ClearMip (.usf:560-568):
     *   LevelDim = CalcLevelDimsPages(MipLevel + HMipLevel) * SampleStrideLocal
     *   HMipOffset = (LevelOffset.LevelTexelOffset * SampleStrideLocal) >> HMipLevel
     *   if (all(PageCoord < LevelDim)) OutDestBufferMip[HMipOffset + PageCoord] = ClearValue
     *
     * Two details matter here:
     *   - `CalcLevelDimsPages` is uint arithmetic (`1u << (7u - Level)`), so for
     *     MipLevel + HMipLevel > 7 the subtraction underflows and the shift count wraps. WGSL and
     *     Metal mask the shift count to 5 bits (verified on this device: Level 8..15 -> 2^31..2^24),
     *     so the guard passes for every page coordinate. HLSL leaves out-of-range shifts undefined
     *     (the result is hardware dependent); this port follows the WGSL/Metal modulo semantics plus
     *     UE's per-mip texture bounds. The local-light stage (non-directional full maps reach this
     *     tail) still needs a reference run on UE hardware to confirm the real D3D behaviour.
     *   - UE writes into the mip level's own texture, and the resource drops out-of-bounds writes.
     *     The arena replacement has to apply that bound explicitly, otherwise a row overflow would
     *     wrap into the next mip's rows.
     */
    const emitClearMip = (
        mipLevel: TslNode,
        pageX: TslNode,
        pageY: TslNode,
        levelOffsetX: TslNode,
        levelOffsetY: TslNode,
        hMipLevel: number
    ) => {
        if (destinationMips === null) return;
        const levelDim = calcLevelDimsPages(mipLevel.add(uint(hMipLevel)))
            .mul(sampleStrideUniform)
            .toVar();
        const hMipOffsetX = levelOffsetX
            .mul(sampleStrideUniform)
            .shiftRight(uint(hMipLevel))
            .toVar();
        const hMipOffsetY = levelOffsetY
            .mul(sampleStrideUniform)
            .shiftRight(uint(hMipLevel))
            .toVar();
        If(pageX.lessThan(levelDim).and(pageY.lessThan(levelDim)), () => {
            const texelX = hMipOffsetX.add(pageX).toVar();
            const texelY = hMipOffsetY.add(pageY).toVar();
            If(
                texelX
                    .lessThan(uniforms.pageFlagsMipWidth[hMipLevel])
                    .and(texelY.lessThan(uniforms.pageFlagsMipHeight[hMipLevel])),
                () => {
                    const index = uniforms.pageFlagsMipOffset[hMipLevel]
                        .add(texelY.mul(uniforms.pageFlagsMipWidth[hMipLevel]))
                        .add(texelX);
                    destinationMips.element(index).assign(clearValueUniform);
                }
            );
        });
    };

    /** FClearPageTableWorker::Run body for one page (.usf:580-632). */
    const emitPage = (
        virtualShadowMapId: TslNode,
        mipLevel: TslNode,
        pageX: TslNode,
        pageY: TslNode
    ) => {
        const pageOffset = calcPageOffset(uniforms, virtualShadowMapId, mipLevel, pageX, pageY);
        // TODO(vsm-deferred): stride 2 (receiver masks) writes a 2x2 footprint; not in scope.
        destination
            .element(pageTableIndex(uniforms, pageOffset.x, pageOffset.y))
            .assign(clearValueUniform);

        // DO_MIP_LEVEL(0..5): the base level is not part of the mip UAV array, so the six mip
        // levels 1..6 (VSM_LOG2_PAGE_SIZE - 1) are cleared (.usf:592-608). ClearMip shifts the
        // *level* offset, not the page address.
        for (let hMipLevel = 1; hMipLevel < VSM_LOG2_PAGE_SIZE; ++hMipLevel) {
            emitClearMip(mipLevel, pageX, pageY, pageOffset.levelX, pageOffset.levelY, hMipLevel);
        }
    };

    /** FPerPageDispatchSetup::ExecuteInternal for one VSM (.ush:74-99, :106-119). */
    const emitVirtualShadowMap = (
        virtualShadowMapId: TslNode,
        loopStartX: TslNode,
        loopStartY: TslNode,
        loopStride: TslNode
    ) => {
        const mipRange = calcMipLevelRange(buffers, uniforms, virtualShadowMapId);
        // NOTE: each loop needs an explicit `name`. TSL names a single-parameter loop "i", and a
        // nested loop with the same name shadows the outer one, so the page-Y expression would
        // print as the page-X variable inside the innermost loop.
        vsmLoop(
            {
                start: mipRange.mipLevelStart,
                end: mipRange.mipLevelEnd,
                type: "uint",
                name: "mipLevel"
            },
            ({ mipLevel }) => {
                // GetLoopEnd (VirtualShadowMapPerPageDispatch.ush:74-77):
                // `VSM_LEVEL0_DIM_PAGES_XY >> MipLevel` — a plain right shift, not the
                // CalcLevelDimsPages left-shift form.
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
        const threadPerId = useThreadPerId.notEqual(uint(0));
        const linearThreadId = dispatchThreadId.y
            .mul(perPageDispatchDimXY)
            .add(dispatchThreadId.x)
            .toVar();
        const valid = uint(0).toVar();
        const virtualShadowMapId = uint(0).toVar();

        If(threadPerId, () => {
            // regular loop, one thread does all the work (.ush:30-40)
            If(linearThreadId.lessThan(numVirtualShadowMapIds), () => {
                valid.assign(uint(1));
                virtualShadowMapId.assign(
                    virtualShadowMapIds.element(virtualShadowMapIdsOffset.add(linearThreadId))
                );
            });
        }).Else(() => {
            // Dispatch-stride loop (.ush:44-49)
            valid.assign(uint(1));
            virtualShadowMapId.assign(
                virtualShadowMapIds.element(virtualShadowMapIdsOffset.add(dispatchThreadId.z))
            );
        });

        // LoopStart / LoopStride as runtime selects so both branches share one loop nest.
        const loopStartX = select(threadPerId, uint(0), dispatchThreadId.x).toVar();
        const loopStartY = select(threadPerId, uint(0), dispatchThreadId.y).toVar();
        const loopStride = select(threadPerId, uint(1), perPageDispatchDimXY).toVar();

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

    const setPerPagePass = (pass: IVirtualShadowMapPerPagePass) => {
        virtualShadowMapIdsOffset.value = pass.idsOffset;
        numVirtualShadowMapIds.value = pass.numIds;
        perPageDispatchDimXY.value = pass.perPageDispatchDimXY;
        useThreadPerId.value = pass.useThreadPerId ? 1 : 0;
    };

    return {
        normal: {
            kernel: normalKernel,
            dispatch: [1, 1, 1],
            serial: false
        },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true },
        target,
        clearValue: clearValueUniform,
        sampleStride: sampleStrideUniform,
        virtualShadowMapIdsOffset,
        numVirtualShadowMapIds,
        perPageDispatchDimXY,
        useThreadPerId,
        serialVirtualShadowMapId,
        setPerPagePass
    };
}
