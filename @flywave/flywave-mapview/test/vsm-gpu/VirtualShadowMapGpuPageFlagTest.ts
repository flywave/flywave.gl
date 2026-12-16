/* Copyright (C) 2025 flywave.gl contributors */

/**
 * GPU ↔ CPU-twin differential tests for the flag / selection Virtual Shadow Map page management
 * kernels (phase 2, step T1a-3):
 *
 *   GenerateHierarchicalPageFlags             VirtualShadowMapPageManagement.usf:162-264
 *   PropagateMappedMips                       VirtualShadowMapPageManagement.usf:271-400
 *   SelectPagesToInitializeCS                 VirtualShadowMapPhysicalPageManagement.usf:838-907
 *   InitializePhysicalPagesIndirectCS         VirtualShadowMapPhysicalPageManagement.usf:909-1017
 *   UpdateAndClearDirtyFlagsCS                VirtualShadowMapPhysicalPageManagement.usf:1580-1636
 *   SelectPagesForHZBAndUpdateDirtyFlagsCS    VirtualShadowMapPhysicalPageManagement.usf:1643-1681
 *
 * Each kernel runs in two dispatches that share the UE statement body:
 *   - serial: dispatch (1,1,1), one thread walks the index space in the twin's order → the output
 *     has to match `reference/` bit for bit;
 *   - normal: the UE dispatch. Comparison strength is chosen per output (see each `compare*`):
 *     outputs where thread i writes slot i, or idempotent writes (rect bounds, mip flag ORs, meta,
 *     page table, counts) are compared bit-exactly; only the list slots that are handed out by an
 *     atomic counter (`pagesToInit`, `pagesForHZB`) are compared as a multiset plus count.
 *
 * The suite skips cleanly without a WebGPU adapter (default `--disable-gpu` karma stays green).
 */

import { assert } from "chai";
import { WebGPURenderer } from "three/webgpu";

import { VirtualShadowMapGpuBuffers } from "../../src/composing/vsm/gpu/VirtualShadowMapGpuBuffers";
import {
    type IVirtualShadowMapGpuLayout,
    createVirtualShadowMapGpuLayout,
    VSM_GPU_STAT_DEFERRED_RECEIVER_MASK,
    VSM_GPU_STAT_DEFERRED_STATIC_CACHE_COPY
} from "../../src/composing/vsm/gpu/VirtualShadowMapGpuLayout";
import {
    createGenerateHierarchicalPageFlagsKernels,
    createInitializePhysicalPagesKernels,
    createPropagateMappedMipsKernels,
    createSelectPagesForHZBAndUpdateDirtyFlagsKernels,
    createSelectPagesToInitializeKernels,
    createUpdateAndClearDirtyFlagsKernels,
    getGenerateHierarchicalPageFlagsDispatch,
    getSelectPagesForHZBAndUpdateDirtyFlagsDispatch,
    getSelectPagesToInitializeDispatch,
    getUpdateAndClearDirtyFlagsDispatch,
    VSM_GPU_LOG2_TILE_THREAD_GROUP_SIZE_XY,
    VSM_GPU_LOG2_TILES_PER_PAGE_1D,
    VSM_GPU_TILE_THREAD_GROUP_SIZE_XY,
    VSM_GPU_TILES_PER_PAGE_1D
} from "../../src/composing/vsm/gpu/VirtualShadowMapPageFlagKernels";
import {
    createAllocateNewPageMappingsKernels,
    createPackAvailablePagesKernels,
    createUpdatePhysicalPageAddressesKernels,
    createUpdatePhysicalPagesKernels,
    VSM_PACK_AVAILABLE_PAGES_NUM_THREADS
} from "../../src/composing/vsm/gpu/VirtualShadowMapPageListKernels";
import {
    createAppendPhysicalPageListsKernels,
    createClearPageTableKernels,
    createInitPageRectBoundsKernels,
    createVirtualShadowMapGpuLayoutUniforms,
    getAppendPhysicalPageListsDispatch
} from "../../src/composing/vsm/gpu/VirtualShadowMapPageManagementKernels";
import { VirtualShadowMapPerPageBinBuilder } from "../../src/composing/vsm/gpu/VirtualShadowMapPerPageDispatch";
import {
    generateHierarchicalPageFlags,
    propagateMappedMips
} from "../../src/composing/vsm/reference/VirtualShadowMapPageManagement";
import {
    makeEmptyProjectionShaderData,
    VirtualShadowMapPageManagementState as PageManagementState
} from "../../src/composing/vsm/reference/VirtualShadowMapPageManagementState";
import {
    type Int2,
    calcPageOffset,
    shadowDecodePageTable,
    shadowEncodePageTable,
    VSM_PPM_FLAGS,
    VSM_PPM_LAST_REQUESTED_SCENE_FRAME_NUMBER,
    VSM_PPM_MIP_LEVEL,
    VSM_PPM_PAGE_ADDRESS_X,
    VSM_PPM_PAGE_ADDRESS_Y,
    VSM_PPM_VIRTUAL_SHADOW_MAP_ID,
    vsmPhysicalPageAddressToIndex
} from "../../src/composing/vsm/reference/VirtualShadowMapPageTableAccess";
import {
    allocateNewPageMappingsForVirtualShadowMap,
    appendPhysicalPageLists,
    initializePhysicalPagesIndirect,
    initPageRectBounds,
    packAvailablePages,
    selectPagesForHZBAndUpdateDirtyFlags,
    selectPagesToInitialize,
    updateAndClearDirtyFlagsCS,
    updatePhysicalPageAddresses,
    updatePhysicalPages
} from "../../src/composing/vsm/reference/VirtualShadowMapPhysicalPageManagement";
import {
    INDEX_NONE,
    PHYSICAL_PAGE_LIST_AVAILABLE,
    PHYSICAL_PAGE_LIST_EMPTY,
    PHYSICAL_PAGE_LIST_LRU,
    PHYSICAL_PAGE_LIST_REQUESTED,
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
    VSM_FLAG_DETAIL_GEOMETRY,
    VSM_FLAG_DYNAMIC_UNCACHED,
    VSM_FLAG_SECONDARY_REQUEST,
    VSM_FLAG_STATIC_UNCACHED,
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_NEXT_FLAG_KEEP_PAGE,
    VSM_PACKED_CLIP_LEVEL_BIAS,
    VSM_PAGE_SIZE,
    VSM_PROJ_FLAG_USE_RECEIVER_MASK
} from "../../src/composing/vsm/VirtualShadowMapDefinitions";
import { VirtualShadowMapHandle } from "../../src/composing/vsm/VirtualShadowMapPageAccess";
import { type VirtualShadowMapProjectionShaderData } from "../../src/composing/vsm/VirtualShadowMapProjectionData";
import { type IVirtualShadowMapGpuTestContext } from "./VirtualShadowMapGpuTestUtils";
import {
    assertGpuBufferExact,
    createVirtualShadowMapGpuTestContext,
    disposeVirtualShadowMapGpuTestContext,
    isSameMultiset,
    readVirtualShadowMapGpuBuffer,
    runKernel
} from "./VirtualShadowMapGpuTestUtils";
import {
    type IVirtualShadowMapPageScenario,
    createVirtualShadowMapPageScenario,
    packTwinPageFlagsArena,
    seedVirtualShadowMapGpuBuffers
} from "./VirtualShadowMapPageScenario";

const VSM_ID = VSM_MAX_SINGLE_PAGE_SHADOW_MAPS;
/** A primary request with detail geometry (VirtualShadowMapPageMarking.ush:104). */
const PRIMARY_DETAIL_REQUEST =
    VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_SECONDARY_REQUEST;

/** One `FPhysicalPageMetaData` entry (6 u32, VirtualShadowMapDefinitions.h:147-155). */
interface IMetaSeed {
    physicalPageIndex: number;
    flags: number;
    lastRequestedSceneFrameNumber?: number;
    virtualShadowMapId?: number;
    mipLevel?: number;
    pageAddressX?: number;
    pageAddressY?: number;
}

/** A GPU side plus the layout uniforms shared by every kernel of the test. */
interface IFlagGpuSide {
    buffers: VirtualShadowMapGpuBuffers;
    uniforms: ReturnType<typeof createVirtualShadowMapGpuLayoutUniforms>;
}

/** Creates a scenario with all page-management buffers reset to a known state. */
function createFlagScenario(options: {
    seed: number;
    maxPhysicalPages?: number;
    numFullShadowMaps?: number;
    numSinglePageShadowMaps?: number;
    pageTableEntriesPerRow?: number;
}): IVirtualShadowMapPageScenario {
    const scenario = createVirtualShadowMapPageScenario({
        seed: options.seed,
        maxPhysicalPages: options.maxPhysicalPages ?? 16,
        numFullShadowMaps: options.numFullShadowMaps ?? 1,
        numSinglePageShadowMaps: options.numSinglePageShadowMaps ?? 0,
        pageTableEntriesPerRow: options.pageTableEntriesPerRow ?? 1
    });
    resetMeta(scenario);
    resetStats(scenario);
    resetDirtyPageFlags(scenario);
    resetPageTable(scenario);
    resetPageRequestFlags(scenario);
    resetLists(scenario);
    resetInitAndHzbArgs(scenario);
    resetPagesToInitAndForHZB(scenario);
    seedRectBoundsSentinel(scenario);
    return scenario;
}

/** Zeroes the physical page metadata on both sides. */
function resetMeta(scenario: IVirtualShadowMapPageScenario): void {
    const meta = new Uint32Array(scenario.layout.pageMetaElementCount);
    scenario.state.physicalPageMetaData.set(meta);
    scenario.gpuSeeds.set("pageMeta", meta);
}

/** Zeroes the stats buffer on both sides (the GPU buffer is wider than the twin's). */
function resetStats(scenario: IVirtualShadowMapPageScenario): void {
    scenario.state.stats.fill(0);
    scenario.gpuSeeds.set("stats", new Uint32Array(scenario.layout.statsElementCount));
}

/** Zeroes the dirty-page-flag buffer (including the deferred-budget tail slot). */
function resetDirtyPageFlags(scenario: IVirtualShadowMapPageScenario): void {
    scenario.state.dirtyPageFlags.fill(0);
    scenario.gpuSeeds.set(
        "dirtyPageFlags",
        new Uint32Array(scenario.layout.dirtyPageFlagsElementCount)
    );
}

/** Zeroes the page table on both sides. */
function resetPageTable(scenario: IVirtualShadowMapPageScenario): void {
    const pageTable = new Uint32Array(scenario.layout.pageTableElementCount);
    scenario.state.pageTable.set(pageTable);
    scenario.gpuSeeds.set("pageTable", pageTable);
}

/** Zeroes PageRequestFlags on both sides. */
function resetPageRequestFlags(scenario: IVirtualShadowMapPageScenario): void {
    const flags = new Uint32Array(scenario.layout.pageRequestFlagsElementCount);
    scenario.state.pageRequestFlags.set(flags);
    scenario.gpuSeeds.set("pageRequestFlags", flags);
}

/** Gives every physical page list the "fresh frame" defaults. */
function resetLists(scenario: IVirtualShadowMapPageScenario): void {
    const lists = new Int32Array(scenario.layout.pageListsElementCount);
    lists.fill(INDEX_NONE);
    const stride = scenario.layout.physicalPageListStride;
    lists[PHYSICAL_PAGE_LIST_LRU * stride + scenario.layout.maxPhysicalPages] =
        scenario.layout.maxPhysicalPages;
    lists[PHYSICAL_PAGE_LIST_AVAILABLE * stride + scenario.layout.maxPhysicalPages] = 0;
    lists[PHYSICAL_PAGE_LIST_EMPTY * stride + scenario.layout.maxPhysicalPages] = 0;
    lists[PHYSICAL_PAGE_LIST_REQUESTED * stride + scenario.layout.maxPhysicalPages] = 0;
    scenario.state.physicalPageLists.set(lists);
    scenario.gpuSeeds.set("pageLists", lists);
    scenario.state.prevPhysicalPageLists.fill(0);
    scenario.gpuSeeds.set("prevPageLists", new Int32Array(scenario.layout.pageListsElementCount));
}

/**
 * Seeds the indirect-args buffers with the values UE's clear passes write:
 * `CreateAndClearIndirectDispatchArgs1D` -> [0, 1, 1] and
 * `AddClearIndirectDispatchArgs1DPass(..., 2, 4)` -> [0, 1, 1, 0] twice
 * (VirtualShadowMapArray.cpp:3414, :4839).
 */
function resetInitAndHzbArgs(scenario: IVirtualShadowMapPageScenario): void {
    scenario.state.initializePagesIndirectArgs.set([0, 1, 1]);
    scenario.gpuSeeds.set("initArgs", new Uint32Array([0, 1, 1]));
    const hzb = new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0]);
    scenario.state.pagesForHZBIndirectArgs.set(hzb);
    scenario.gpuSeeds.set("hzbArgs", new Uint32Array(hzb));
}

/** Seeds the selection output buffers with junk so an accidental write shows up. */
function resetPagesToInitAndForHZB(scenario: IVirtualShadowMapPageScenario): void {
    const count = scenario.layout.pagesToInitElementCount;
    const pagesToInit = new Int32Array(count);
    const pagesForHZB = new Int32Array(count);
    for (let i = 0; i < count; ++i) {
        pagesToInit[i] = 0x5a5a0000 + i;
        pagesForHZB[i] = 0x3c3c0000 + i;
    }
    scenario.state.physicalPagesToInitialize.set(pagesToInit);
    scenario.state.physicalPagesForHZB.set(pagesForHZB);
    scenario.gpuSeeds.set("pagesToInit", new Uint32Array(pagesToInit));
    scenario.gpuSeeds.set("pagesForHZB", new Uint32Array(pagesForHZB));
}

/** Seeds every page rect slot with the InitPageRectBounds sentinel (128, 128, 0, 0). */
function seedRectBoundsSentinel(scenario: IVirtualShadowMapPageScenario): void {
    const slots = scenario.layout.pageRectSlotCount;
    const uncached = new Int32Array(slots * 4);
    const allocated = new Int32Array(slots * 4);
    for (let slot = 0; slot < slots; ++slot) {
        uncached[slot * 4 + 0] = VSM_LEVEL0_DIM_PAGES_XY;
        uncached[slot * 4 + 1] = VSM_LEVEL0_DIM_PAGES_XY;
        allocated[slot * 4 + 0] = VSM_LEVEL0_DIM_PAGES_XY;
        allocated[slot * 4 + 1] = VSM_LEVEL0_DIM_PAGES_XY;
    }
    scenario.state.uncachedPageRectBounds.set(uncached);
    scenario.state.allocatedPageRectBounds.set(allocated);
    scenario.gpuSeeds.set("uncachedPageRectBounds", new Uint32Array(uncached));
    scenario.gpuSeeds.set("allocatedPageRectBounds", new Uint32Array(allocated));
}

/** Writes metadata entries into the GPU seeds and the twin. */
function seedMetaEntries(
    scenario: IVirtualShadowMapPageScenario,
    entries: readonly IMetaSeed[]
): void {
    const meta = scenario.gpuSeeds.get("pageMeta") as Uint32Array;
    const stride = scenario.layout.pageMetaStride;
    for (const entry of entries) {
        const base = entry.physicalPageIndex * stride;
        meta[base + VSM_PPM_FLAGS] = entry.flags >>> 0;
        meta[base + VSM_PPM_LAST_REQUESTED_SCENE_FRAME_NUMBER] =
            (entry.lastRequestedSceneFrameNumber ?? 0) >>> 0;
        meta[base + VSM_PPM_VIRTUAL_SHADOW_MAP_ID] = (entry.virtualShadowMapId ?? VSM_ID) >>> 0;
        meta[base + VSM_PPM_MIP_LEVEL] = (entry.mipLevel ?? 0) >>> 0;
        meta[base + VSM_PPM_PAGE_ADDRESS_X] = (entry.pageAddressX ?? 0) >>> 0;
        meta[base + VSM_PPM_PAGE_ADDRESS_Y] = (entry.pageAddressY ?? 0) >>> 0;
    }
    scenario.state.physicalPageMetaData.set(meta);
}

/** Sets one dirty-page-flag slice of one physical page on both sides. */
function seedDirtyPageFlag(
    scenario: IVirtualShadowMapPageScenario,
    physicalPageIndex: number,
    slice: number,
    value: number
): void {
    const index = physicalPageIndex + slice * scenario.layout.maxPhysicalPages;
    scenario.state.dirtyPageFlags[index] = value >>> 0;
    const gpu = scenario.gpuSeeds.get("dirtyPageFlags") as Uint32Array;
    gpu[index] = value >>> 0;
}

/** Sets the deferred-invalidation budget counter (the extra DirtyPageFlags element). */
function seedDeferredBudget(scenario: IVirtualShadowMapPageScenario, value: number): void {
    const index = scenario.layout.maxPhysicalPages * 6;
    scenario.state.dirtyPageFlags[index] = value >>> 0;
    const gpu = scenario.gpuSeeds.get("dirtyPageFlags") as Uint32Array;
    gpu[index] = value >>> 0;
}

/** Virtual page table texel of one (VSM, mip, page address). */
function pageTexel(
    scenario: IVirtualShadowMapPageScenario,
    virtualShadowMapId: number,
    mipLevel: number,
    pageAddressX: number,
    pageAddressY: number
): Int2 {
    return calcPageOffset(
        scenario.state.layout,
        VirtualShadowMapHandle.MakeFromId(virtualShadowMapId),
        mipLevel,
        [pageAddressX, pageAddressY]
    );
}

/** Writes one page-flag texel (base mip) on both sides. */
function seedPageFlag(
    scenario: IVirtualShadowMapPageScenario,
    virtualShadowMapId: number,
    mipLevel: number,
    pageAddressX: number,
    pageAddressY: number,
    value: number
): void {
    const texel = pageTexel(scenario, virtualShadowMapId, mipLevel, pageAddressX, pageAddressY);
    const index = texel[1] * scenario.layout.pageTableWidth + texel[0];
    scenario.state.pageFlags[index] = value >>> 0;
    const gpu = scenario.gpuSeeds.get("pageFlags") as Uint32Array;
    gpu[index] = value >>> 0;
}

/** Writes one page table texel on both sides. */
function seedPageTable(
    scenario: IVirtualShadowMapPageScenario,
    virtualShadowMapId: number,
    mipLevel: number,
    pageAddressX: number,
    pageAddressY: number,
    value: number
): void {
    const texel = pageTexel(scenario, virtualShadowMapId, mipLevel, pageAddressX, pageAddressY);
    const index = texel[1] * scenario.layout.pageTableWidth + texel[0];
    scenario.state.pageTable[index] = value >>> 0;
    const gpu = scenario.gpuSeeds.get("pageTable") as Uint32Array;
    gpu[index] = value >>> 0;
}

/** Seeds the page flags of one virtual page with a "mapped" encoding (secondary flag off). */
function seedMappedPage(
    scenario: IVirtualShadowMapPageScenario,
    virtualShadowMapId: number,
    mipLevel: number,
    pageAddressX: number,
    pageAddressY: number,
    physicalAddressX: number,
    physicalAddressY: number,
    validForRendering = true
): void {
    seedPageTable(
        scenario,
        virtualShadowMapId,
        mipLevel,
        pageAddressX,
        pageAddressY,
        shadowEncodePageTable([physicalAddressX, physicalAddressY], validForRendering, false)
    );
}

/** Overrides one projection-data entry on both sides. */
function seedProjection(
    scenario: IVirtualShadowMapPageScenario,
    virtualShadowMapId: number,
    options: {
        lightType?: number;
        minMipLevel?: number;
        clipmapLevel?: number;
        clipmapLevelCountRemaining?: number;
        clipmapCornerRelativeOffset?: [number, number];
        flags?: number;
    }
): VirtualShadowMapProjectionShaderData {
    const data = scenario.projection.get(virtualShadowMapId) ?? makeEmptyProjectionShaderData();
    if (options.lightType !== undefined) data.LightType = options.lightType;
    if (options.minMipLevel !== undefined) data.MinMipLevel = options.minMipLevel;
    if (options.flags !== undefined) data.Flags = options.flags >>> 0;
    if (options.clipmapLevel !== undefined && options.clipmapLevelCountRemaining !== undefined) {
        // VirtualShadowMapProjectionStructs.ush:90-103 packing.
        data.ClipmapLevel_ClipmapLevelCountRemaining =
            (((VSM_PACKED_CLIP_LEVEL_BIAS + options.clipmapLevel) << 16) |
                options.clipmapLevelCountRemaining) >>>
            0;
    }
    if (options.clipmapCornerRelativeOffset !== undefined) {
        data.ClipmapCornerRelativeOffset = {
            X: options.clipmapCornerRelativeOffset[0],
            Y: options.clipmapCornerRelativeOffset[1]
        };
    }
    scenario.projection.set(virtualShadowMapId, data);
    scenario.state.setProjectionData(virtualShadowMapId, data);
    return data;
}

/** Removes one projection-data entry from both sides (it decodes from zeros afterwards). */
function clearProjection(
    scenario: IVirtualShadowMapPageScenario,
    virtualShadowMapId: number
): void {
    scenario.projection.delete(virtualShadowMapId);
    scenario.state.projectionData.delete(virtualShadowMapId);
}

/** Creates the GPU buffers for a scenario (after the test has adjusted `gpuSeeds`). */
function createFlagGpuSide(
    scenario: IVirtualShadowMapPageScenario,
    allocatePagePool = false
): IFlagGpuSide {
    const buffers = new VirtualShadowMapGpuBuffers(scenario.layout, { allocatePagePool });
    seedVirtualShadowMapGpuBuffers(buffers, scenario);
    const uniforms = createVirtualShadowMapGpuLayoutUniforms(scenario.layout);
    return { buffers, uniforms };
}

/** Seeds the physical page pool with a per-page pattern on both sides (junk to be cleared). */
function seedPagePoolJunk(
    scenario: IVirtualShadowMapPageScenario,
    buffers: VirtualShadowMapGpuBuffers
): void {
    const pageArea = scenario.layout.pageArea;
    const max = scenario.layout.maxPhysicalPages;
    const words = new Uint32Array(scenario.layout.pagePoolElementCount);
    for (let page = 0; page < 2 * max; ++page) {
        for (let i = 0; i < pageArea; ++i) {
            words[page * pageArea + i] = (0xa0000000 + page * 0x10000 + i) >>> 0;
        }
    }
    scenario.state.physicalPagePool!.set(words);
    buffers.seed("pagePool", words);
}

/** Multiset of the first `count` entries of an atomic-counter-selected list. */
function listPrefixMultiset(values: Int32Array | Uint32Array, count: number): number[] {
    return Array.from(values.slice(0, count), value => value >>> 0).sort((a, b) => a - b);
}

/**
 * Asserts that the first `count` slots of an atomic-counter-selected list hold the same multiset
 * as `expected` and that every slot beyond `count` is untouched (still the seeded junk). The slot
 * *positions* are deterministic (the counter advances by TILES_PER_PAGE_1D), only which page
 * lands in which slot depends on wave order.
 */
function assertSelectedListPrefix(
    actual: Int32Array | Uint32Array,
    expected: Int32Array | Uint32Array,
    count: number,
    label: string
): void {
    assert.deepEqual(
        listPrefixMultiset(actual, count),
        listPrefixMultiset(expected, count),
        `${label}: selected multiset`
    );
    assert.deepEqual(
        Array.from(actual.slice(count), value => value >>> 0),
        Array.from(expected.slice(count), value => value >>> 0),
        `${label}: slots beyond the counter`
    );
}

/**
 * The WGSL / binding-count evidence is emitted as DOM events, not `console.log` (the repository
 * bans console in tests). A karma-only client script in /tmp listens for these events and prints
 * them; a normal run has no listener and nothing is printed.
 */
function emitTslEvidence(name: string, wgsl: string): void {
    globalThis.dispatchEvent(new CustomEvent("vsm-tsl-evidence", { detail: { name, wgsl } }));
}

/** Compiles one kernel offline and returns the WGSL three generates (no GPU needed). */
function compileKernelWgsl(kernel: { kernel: unknown }, name: string): string {
    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    };
    const renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement });
    renderer.hasFeature = () => true;
    renderer.hasCompatibility = () => false;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };
    const backend = renderer.backend as unknown as {
        createNodeBuilder(
            object: unknown,
            target: unknown
        ): { compute: unknown; build(): void; computeShader: string };
    };
    const builder = backend.createNodeBuilder(null, renderer);
    builder.compute = kernel.kernel;
    builder.build();
    const wgsl = builder.computeShader;
    emitTslEvidence(name, wgsl);
    return wgsl;
}

/**
 * Full stats-buffer expectation: the twin's named slots, the two port-only deferred-branch guard
 * slots, and the UE diagnostic area (never written by these kernels). A9 compares the whole buffer,
 * not just the first VSM_STAT_NUM entries.
 */
function expectedStatsBuffer(
    layout: IVirtualShadowMapGpuLayout,
    twinStats: Int32Array,
    guards: { staticCacheCopy?: number; receiverMask?: number } = {}
): Uint32Array {
    const expected = new Uint32Array(layout.statsElementCount);
    for (let i = 0; i < twinStats.length; ++i) expected[i] = twinStats[i] >>> 0;
    expected[VSM_GPU_STAT_DEFERRED_STATIC_CACHE_COPY] = guards.staticCacheCopy ?? 0;
    expected[VSM_GPU_STAT_DEFERRED_RECEIVER_MASK] = guards.receiverMask ?? 0;
    return expected;
}

/**
 * A1 structural guard: no loop may count *down* with an unsigned induction variable. `for (var i :
 * u32 = 7; i >= 0; i--)` wraps at 0 and never terminates. Returns the number of descending loops
 * found so callers can assert the check is not vacuous.
 */
function assertNoDescendingUnsignedLoops(wgsl: string, label: string): number {
    let found = 0;
    for (const line of wgsl.split("\n")) {
        const match = /for \( var (\w+) : (u32|i32) = [^;]+; \1 (>=|>) /.exec(line);
        if (match === null) continue;
        found += 1;
        assert.equal(match[2], "i32", `${label}: unsigned descending loop "${line.trim()}"`);
    }
    return found;
}

/** Virtual-key helper for the chain: physical page -> the virtual page it currently maps. */
function metaVirtualKeyOf(
    meta: Uint32Array | Int32Array,
    physicalPageIndex: number,
    stride: number
): string {
    const base = physicalPageIndex * stride;
    return [
        meta[base + VSM_PPM_VIRTUAL_SHADOW_MAP_ID],
        meta[base + VSM_PPM_MIP_LEVEL],
        meta[base + VSM_PPM_PAGE_ADDRESS_X],
        meta[base + VSM_PPM_PAGE_ADDRESS_Y]
    ].join("/");
}

/** One page table mapping entry (virtual texel -> physical page). */
interface IPageTableMappingEntry {
    physicalPageIndex: number;
    secondary: boolean;
}

/** Collects the page table mapping (virtual texel -> physical page index). */
function collectPageTableMapping(
    table: Int32Array | Uint32Array,
    layout: IVirtualShadowMapGpuLayout
): Map<number, IPageTableMappingEntry> {
    const result = new Map<number, IPageTableMappingEntry>();
    for (let index = 0; index < table.length; ++index) {
        const value = table[index] >>> 0;
        if (value === 0) continue;
        const decoded = shadowDecodePageTable(value);
        if (!decoded.anyLODValid) continue;
        result.set(index, {
            physicalPageIndex: vsmPhysicalPageAddressToIndex(
                layout.pageManagement,
                decoded.physicalAddress
            ),
            secondary: decoded.isSecondaryRequest
        });
    }
    return result;
}

/** Virtual-key map of every allocated metadata entry; duplicate keys are a hard failure. */
function metaMapOf(
    meta: Uint32Array | Int32Array,
    layout: IVirtualShadowMapGpuLayout,
    label: string
): Map<string, number> {
    const map = new Map<string, number>();
    for (let ppi = 0; ppi < layout.maxPhysicalPages; ++ppi) {
        const flags = meta[ppi * layout.pageMetaStride] >>> 0;
        if ((flags & VSM_FLAG_ALLOCATED) === 0) continue;
        const key = metaVirtualKeyOf(meta, ppi, layout.pageMetaStride);
        assert.isFalse(map.has(key), `${label}: duplicate metadata virtual key ${key}`);
        map.set(key, flags);
    }
    return map;
}

/**
 * Multiset of the virtual pages whose page slice was fully cleared. Payload slices are indexed
 * [arrayIndex][physicalPageIndex], so a page selected for both static and dynamic clearing appears
 * twice. The physical identity depends on the wave-order allocation pairing; the virtual page does
 * not, which makes this the pairing-independent form of "which pages did the initializer clear".
 */
function clearedVirtualKeyMultiset(
    pool: Uint32Array | Int32Array,
    meta: Uint32Array | Int32Array,
    layout: IVirtualShadowMapGpuLayout
): string[] {
    const keys: string[] = [];
    const pageArea = layout.pageArea;
    for (let arrayIndex = 0; arrayIndex < 2; ++arrayIndex) {
        for (let page = 0; page < layout.maxPhysicalPages; ++page) {
            const base = (arrayIndex * layout.maxPhysicalPages + page) * pageArea;
            // "Fully cleared" is checked on every texel, not a sample: a partial clear (one tile
            // missing) must not count as initialized.
            let cleared = true;
            for (let i = 0; i < pageArea; ++i) {
                if (pool[base + i] >>> 0 !== 0) {
                    cleared = false;
                    break;
                }
            }
            if (!cleared) continue;
            keys.push(metaVirtualKeyOf(meta, page, layout.pageMetaStride));
        }
    }
    return keys.sort();
}

/**
 * Multiset of virtual pages behind an atomic-counter-selected page list. Static entries are
 * `MaxPhysicalPages + pageIndex`; the S/D suffix keeps the static and dynamic emissions distinct.
 */
function selectedVirtualKeyMultiset(
    list: Int32Array | Uint32Array,
    meta: Uint32Array | Int32Array,
    layout: IVirtualShadowMapGpuLayout,
    slots: number
): string[] {
    const keys: string[] = [];
    for (let i = 0; i < slots; ++i) {
        const value = list[i] >>> 0;
        const isStatic = value >= layout.maxPhysicalPages;
        const page = isStatic ? value - layout.maxPhysicalPages : value;
        assert.isBelow(page, layout.maxPhysicalPages, `selected entry ${i} out of range`);
        keys.push(metaVirtualKeyOf(meta, page, layout.pageMetaStride) + (isStatic ? "/S" : "/D"));
    }
    return keys.sort();
}

/**
 * Pairing-independent shape of one physical page list: its count, how many of its live entries are
 * INDEX_NONE, and the multiset of virtual pages behind the rest. Physical page identity is
 * meaningless across two chains with different allocation pairings; the virtual membership is not.
 */
function listVirtualShape(
    values: Int32Array | Uint32Array,
    meta: Uint32Array | Int32Array,
    layout: IVirtualShadowMapGpuLayout,
    list: number
): { count: number; empty: number; keys: string[] } {
    const start = list * layout.physicalPageListStride;
    const count = values[start + layout.maxPhysicalPages];
    const keys: string[] = [];
    let empty = 0;
    for (let i = 0; i < count; ++i) {
        const item = values[start + i] >>> 0;
        if (item === 0xffffffff) {
            empty += 1;
        } else {
            keys.push(metaVirtualKeyOf(meta, item, layout.pageMetaStride));
        }
    }
    return { count, empty, keys: keys.sort() };
}

/** Number of `var<storage...>` declarations (= storage bindings) of one WGSL kernel. */
function storageBindingCount(wgsl: string): number {
    return (wgsl.match(/var<storage/g) ?? []).length;
}

/** Builds the set of every kernel variant once for the structural WGSL tests. */
function createStructuralKernels() {
    const scenario = createFlagScenario({ seed: 101, maxPhysicalPages: 16, numFullShadowMaps: 1 });
    seedProjection(scenario, VSM_ID, { clipmapLevel: 0, clipmapLevelCountRemaining: 4 });
    const { buffers, uniforms } = createFlagGpuSide(scenario, true);
    const allocateBuilder = new VirtualShadowMapPerPageBinBuilder();
    allocateBuilder.add(VSM_ID, 0);
    const allocatePerPage = allocateBuilder.build();
    buffers.seed("vsmIds", new Uint32Array(allocatePerPage.ids));
    return {
        scenario,
        buffers,
        uniforms,
        generate: createGenerateHierarchicalPageFlagsKernels(buffers, uniforms),
        propagateBin0: createPropagateMappedMipsKernels(buffers, uniforms, {
            useThreadPerId: false
        }),
        propagateBin3: createPropagateMappedMipsKernels(buffers, uniforms, {
            useThreadPerId: true
        }),
        selectInit: createSelectPagesToInitializeKernels(buffers, uniforms, {
            generateStats: false
        }),
        selectInitStats: createSelectPagesToInitializeKernels(buffers, uniforms, {
            generateStats: true
        }),
        selectInitFallback: createSelectPagesToInitializeKernels(buffers, uniforms, {
            useSubgroups: false
        }),
        initialize: createInitializePhysicalPagesKernels(buffers, uniforms),
        updateDirty: createUpdateAndClearDirtyFlagsKernels(buffers, uniforms),
        selectHZB: createSelectPagesForHZBAndUpdateDirtyFlagsKernels(buffers, uniforms, {
            generateStats: false
        }),
        selectHZBStats: createSelectPagesForHZBAndUpdateDirtyFlagsKernels(buffers, uniforms, {
            generateStats: true
        }),
        selectHZBFallback: createSelectPagesForHZBAndUpdateDirtyFlagsKernels(buffers, uniforms, {
            useSubgroups: false
        }),
        // The remaining page-management kernels of this phase, for the descending-loop self-check.
        initRect: createInitPageRectBoundsKernels(buffers, uniforms, 8),
        appendLists: createAppendPhysicalPageListsKernels(buffers, uniforms),
        clearPageFlags: createClearPageTableKernels(buffers, uniforms, "pageFlags"),
        addressesNoCache: createUpdatePhysicalPageAddressesKernels(buffers, uniforms, {
            hasCacheData: false
        }),
        addressesCache: createUpdatePhysicalPageAddressesKernels(buffers, uniforms, {
            hasCacheData: true
        }),
        updatePagesNoCache: createUpdatePhysicalPagesKernels(buffers, uniforms, {
            hasCacheData: false,
            generateStats: false
        }),
        updatePagesCache: createUpdatePhysicalPagesKernels(buffers, uniforms, {
            hasCacheData: true,
            generateStats: false
        }),
        pack: createPackAvailablePagesKernels(buffers, uniforms, {
            numThreadsPerGroup: VSM_PACK_AVAILABLE_PAGES_NUM_THREADS
        }),
        allocateBin0: createAllocateNewPageMappingsKernels(buffers, uniforms, {
            useThreadPerId: false,
            generateStats: false
        }),
        allocateBin3: createAllocateNewPageMappingsKernels(buffers, uniforms, {
            useThreadPerId: true,
            generateStats: false
        })
    };
}

// ---------------------------------------------------------------------------------------------
// CPU-only structural tests
// ---------------------------------------------------------------------------------------------
describe("VSM page flag kernels: structure (no GPU)", () => {
    it("derives the UE dispatches and tile constants", () => {
        assert.deepEqual(getGenerateHierarchicalPageFlagsDispatch(0), [0, 1, 1]);
        assert.deepEqual(getGenerateHierarchicalPageFlagsDispatch(256), [1, 1, 1]);
        assert.deepEqual(getGenerateHierarchicalPageFlagsDispatch(257), [2, 1, 1]);
        assert.deepEqual(getSelectPagesToInitializeDispatch(512), [2, 1, 1]);
        assert.deepEqual(getUpdateAndClearDirtyFlagsDispatch(1), [1, 1, 1]);
        assert.deepEqual(getSelectPagesForHZBAndUpdateDirtyFlagsDispatch(513), [3, 1, 1]);
        // TILE_THREAD_GROUP_SIZE_XY 16, LOG2_TILES_PER_PAGE_1D 4, TILES_PER_PAGE_1D 16 (.usf:814-829).
        assert.equal(VSM_GPU_LOG2_TILE_THREAD_GROUP_SIZE_XY, 4);
        assert.equal(VSM_GPU_TILE_THREAD_GROUP_SIZE_XY, 16);
        assert.equal(VSM_GPU_LOG2_TILES_PER_PAGE_1D, 4);
        assert.equal(VSM_GPU_TILES_PER_PAGE_1D, 16);
    });

    it("keeps the two wave paths as different WGSL for both selection kernels", () => {
        const kernels = createStructuralKernels();
        try {
            const subgroup = compileKernelWgsl(kernels.selectInit.normal, "select-init-subgroup");
            const fallback = compileKernelWgsl(
                kernels.selectInitFallback.normal,
                "select-init-fallback"
            );
            const serial = compileKernelWgsl(kernels.selectInit.serial, "select-init-serial");
            assert.include(subgroup, "subgroupAdd");
            assert.notMatch(fallback, /subgroup(Add|ExclusiveAdd|BroadcastFirst|Elect)\s*\(/);
            assert.notEqual(subgroup, fallback);
            // The serial kernel must use the per-lane fallback so its atomic sequence is the twin's.
            assert.notMatch(serial, /subgroup(Add|ExclusiveAdd|BroadcastFirst|Elect)\s*\(/);
            assert.include(serial, "atomicAdd");

            const hzbSerial = compileKernelWgsl(kernels.selectHZB.serial, "select-hzb-serial");
            assert.notMatch(hzbSerial, /subgroup(Add|ExclusiveAdd|BroadcastFirst|Elect)\s*\(/);
            const hzbSubgroup = compileKernelWgsl(kernels.selectHZB.normal, "select-hzb-subgroup");
            const hzbFallback = compileKernelWgsl(
                kernels.selectHZBFallback.normal,
                "select-hzb-fallback"
            );
            assert.include(hzbSubgroup, "subgroupAdd");
            assert.notMatch(hzbFallback, /subgroup(Add|ExclusiveAdd|BroadcastFirst|Elect)\s*\(/);
            assert.notEqual(hzbSubgroup, hzbFallback);
        } finally {
            kernels.buffers.dispose();
        }
    });

    it("counts the storage bindings of every kernel variant", () => {
        const kernels = createStructuralKernels();
        try {
            const counts = {
                generate: storageBindingCount(compileKernelWgsl(kernels.generate.normal, "gen")),
                generateSerial: storageBindingCount(
                    compileKernelWgsl(kernels.generate.serial, "gen-serial")
                ),
                propagate: storageBindingCount(
                    compileKernelWgsl(kernels.propagateBin0.normal, "propagate")
                ),
                propagateSerial: storageBindingCount(
                    compileKernelWgsl(kernels.propagateBin0.serial, "propagate-serial")
                ),
                propagateBin3: storageBindingCount(
                    compileKernelWgsl(kernels.propagateBin3.normal, "propagate-bin3")
                ),
                selectInit: storageBindingCount(
                    compileKernelWgsl(kernels.selectInit.normal, "select-init")
                ),
                selectInitStats: storageBindingCount(
                    compileKernelWgsl(kernels.selectInitStats.normal, "select-init-stats")
                ),
                initialize: storageBindingCount(
                    compileKernelWgsl(kernels.initialize.normal, "initialize")
                ),
                initializeSerial: storageBindingCount(
                    compileKernelWgsl(kernels.initialize.serial, "initialize-serial")
                ),
                updateDirty: storageBindingCount(
                    compileKernelWgsl(kernels.updateDirty.normal, "update-dirty")
                ),
                updateDirtySerial: storageBindingCount(
                    compileKernelWgsl(kernels.updateDirty.serial, "update-dirty-serial")
                ),
                selectHZB: storageBindingCount(
                    compileKernelWgsl(kernels.selectHZB.normal, "select-hzb")
                ),
                selectHZBStats: storageBindingCount(
                    compileKernelWgsl(kernels.selectHZBStats.normal, "select-hzb-stats")
                )
            };
            emitTslEvidence("binding-counts", `BINDING_COUNTS ${JSON.stringify(counts)}`);
            assert.deepEqual(counts, {
                generate: 6,
                generateSerial: 6,
                propagate: 3,
                propagateSerial: 2,
                propagateBin3: 3,
                selectInit: 3,
                selectInitStats: 4,
                initialize: 4,
                initializeSerial: 4,
                updateDirty: 2,
                updateDirtySerial: 2,
                selectHZB: 4,
                selectHZBStats: 5
            });
            for (const count of Object.values(counts)) {
                assert.isAtMost(count, 8);
            }
        } finally {
            kernels.buffers.dispose();
        }
    });

    it("never counts down an unsigned loop induction variable (A1)", () => {
        const kernels = createStructuralKernels();
        try {
            // The three PropagateMappedMips variants carry the descending level loop; the other
            // kernels are included so a regression anywhere is caught by the same rule.
            // Every page-management kernel of the phase except the two page-marking ones (owned by
            // another implementer): T1a-1 (init/appends/clear), T1a-2 (addresses/pages/pack/
            // allocate) and T1a-3 (the six above).
            const variants: Array<[string, { kernel: unknown }]> = [
                ["propagate-bin0", kernels.propagateBin0.normal],
                ["propagate-bin3", kernels.propagateBin3.normal],
                ["propagate-serial", kernels.propagateBin0.serial],
                ["generate", kernels.generate.normal],
                ["generate-serial", kernels.generate.serial],
                ["select-init", kernels.selectInit.normal],
                ["select-init-serial", kernels.selectInit.serial],
                ["select-hzb", kernels.selectHZB.normal],
                ["select-hzb-serial", kernels.selectHZB.serial],
                ["init-rect", kernels.initRect.normal],
                ["append-lists", kernels.appendLists.normal],
                ["clear-page-flags", kernels.clearPageFlags.normal],
                ["addresses-nocache", kernels.addressesNoCache.normal],
                ["addresses-cache", kernels.addressesCache.normal],
                ["update-pages-nocache", kernels.updatePagesNoCache.normal],
                ["update-pages-cache", kernels.updatePagesCache.normal],
                ["pack", kernels.pack.normal],
                ["allocate-bin0", kernels.allocateBin0.normal],
                ["allocate-bin3", kernels.allocateBin3.normal],
                ["update-dirty", kernels.updateDirty.normal],
                ["update-dirty-serial", kernels.updateDirty.serial]
            ];
            let descending = 0;
            for (const [name, variant] of variants) {
                descending += assertNoDescendingUnsignedLoops(
                    compileKernelWgsl(variant, `descending-${name}`),
                    name
                );
            }
            // The local-light level loop is the only descending loop and it must be signed.
            assert.isAtLeast(
                descending,
                2,
                "expected the signed level loop in the Propagate variants"
            );
            const propagateWgsl = compileKernelWgsl(
                kernels.propagateBin0.serial,
                "propagate-signed-loop"
            );
            assert.match(propagateWgsl, /for \( var level : i32 = 7; level >=/);
        } finally {
            kernels.buffers.dispose();
        }
    });

    it("uses four scalar atomic slots per rect bound and six OR levels (no vector atomics)", () => {
        const kernels = createStructuralKernels();
        try {
            const wgsl = compileKernelWgsl(kernels.generate.normal, "generate-atomics");
            // WGSL has no vector atomics: min/max run on scalar `atomic<u32>` slots.
            assert.match(wgsl, /array<\s*atomic<u32>\s*>/);
            assert.include(wgsl, "atomicMin");
            assert.include(wgsl, "atomicMax");
            assert.include(wgsl, "atomicOr");
            // The manually unrolled PROCESS_LEVEL(0..5) emits six InterlockedOr sites.
            assert.isAtLeast((wgsl.match(/atomicOr\s*\(/g) ?? []).length, 6);
        } finally {
            kernels.buffers.dispose();
        }
    });

    it("keeps the initializer's indirect args buffer as an indirect storage attribute", () => {
        const kernels = createStructuralKernels();
        try {
            const attribute = kernels.buffers.attribute("initArgs") as unknown as {
                isIndirectStorageBufferAttribute?: boolean;
            };
            assert.isTrue(attribute.isIndirectStorageBufferAttribute === true);
            assert.equal(kernels.initialize.normal.indirectArgs, "initArgs");
        } finally {
            kernels.buffers.dispose();
        }
    });
});

// ---------------------------------------------------------------------------------------------
// GPU differential tests
// ---------------------------------------------------------------------------------------------
describe("VSM GPU page flag kernels (UE 5.8.4)", function () {
    this.timeout(600000);

    let context: IVirtualShadowMapGpuTestContext | null = null;

    before(async function () {
        this.timeout(180000);
        context = await createVirtualShadowMapGpuTestContext();
        if (context === null) this.skip();
    });

    after(() => {
        disposeVirtualShadowMapGpuTestContext(context);
        context = null;
    });

    const hasFourStorageBindings = (): boolean =>
        (context?.device.limits.maxStorageBuffersPerShaderStage ?? 0) >= 4;

    /** Reads one buffer with the layout's element type. */
    const readBuffer = async (
        buffers: VirtualShadowMapGpuBuffers,
        name: Parameters<VirtualShadowMapGpuBuffers["read"]>[1]
    ) => await readVirtualShadowMapGpuBuffer(context!, buffers, name);

    // -----------------------------------------------------------------------------------------
    // GenerateHierarchicalPageFlags (.usf:162-264)
    // -----------------------------------------------------------------------------------------
    describe("GenerateHierarchicalPageFlags (.usf:162-264)", () => {
        interface IGenerateCase {
            name: string;
            setup: (scenario: IVirtualShadowMapPageScenario) => void;
        }

        const cases: IGenerateCase[] = [
            {
                name: "two mip-0 pages merge into the rect bounds and OR six flag mips",
                setup: scenario => {
                    seedMetaEntries(scenario, [
                        {
                            physicalPageIndex: 1,
                            flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED,
                            virtualShadowMapId: VSM_ID,
                            mipLevel: 0,
                            pageAddressX: 3,
                            pageAddressY: 5
                        },
                        {
                            physicalPageIndex: 2,
                            flags: VSM_FLAG_ALLOCATED | VSM_FLAG_STATIC_UNCACHED,
                            virtualShadowMapId: VSM_ID,
                            mipLevel: 0,
                            pageAddressX: 9,
                            pageAddressY: 2
                        }
                    ]);
                    seedPageFlag(scenario, VSM_ID, 0, 3, 5, 3);
                    seedPageFlag(scenario, VSM_ID, 0, 9, 2, 2);
                }
            },
            {
                name: "a fully cached page updates the allocated bounds only",
                setup: scenario => {
                    seedMetaEntries(scenario, [
                        {
                            physicalPageIndex: 4,
                            flags: VSM_FLAG_ALLOCATED,
                            virtualShadowMapId: VSM_ID,
                            mipLevel: 0,
                            pageAddressX: 40,
                            pageAddressY: 41
                        }
                    ]);
                    seedPageFlag(scenario, VSM_ID, 0, 40, 41, 0x18);
                }
            },
            {
                name: "a metadata entry with Flags == 0 is skipped",
                setup: scenario => {
                    seedPageFlag(scenario, VSM_ID, 0, 0, 0, 0x3f);
                }
            },
            {
                name: "a page whose flag word masks to 0 is skipped",
                setup: scenario => {
                    seedMetaEntries(scenario, [
                        {
                            physicalPageIndex: 5,
                            flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED,
                            virtualShadowMapId: VSM_ID,
                            mipLevel: 0,
                            pageAddressX: 7,
                            pageAddressY: 7
                        }
                    ]);
                    // Only the bits above VSM_PAGE_FLAGS_BITS_MASK are set.
                    seedPageFlag(scenario, VSM_ID, 0, 7, 7, 0xffffffc0);
                }
            },
            {
                name: "a mip-5 page stops after three hierarchy levels (MaxHLevel 3)",
                setup: scenario => {
                    seedMetaEntries(scenario, [
                        {
                            physicalPageIndex: 6,
                            flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED,
                            virtualShadowMapId: VSM_ID,
                            mipLevel: 5,
                            pageAddressX: 1,
                            pageAddressY: 1
                        }
                    ]);
                    seedPageFlag(scenario, VSM_ID, 5, 1, 1, 7);
                }
            },
            {
                name: "a mip-6 page stops after two hierarchy levels (MaxHLevel 2)",
                setup: scenario => {
                    seedMetaEntries(scenario, [
                        {
                            physicalPageIndex: 7,
                            flags: VSM_FLAG_ALLOCATED | VSM_FLAG_STATIC_UNCACHED,
                            virtualShadowMapId: VSM_ID,
                            mipLevel: 6,
                            pageAddressX: 0,
                            pageAddressY: 0
                        }
                    ]);
                    seedPageFlag(scenario, VSM_ID, 6, 0, 0, 1);
                }
            },
            {
                name: "single-page maps only set the last-mip rect bounds",
                setup: scenario => {
                    seedMetaEntries(scenario, [
                        {
                            physicalPageIndex: 8,
                            flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED,
                            virtualShadowMapId: 7,
                            mipLevel: 0,
                            pageAddressX: 0,
                            pageAddressY: 0
                        }
                    ]);
                    seedPageFlag(scenario, 7, 0, 0, 0, 1);
                }
            },
            {
                name: "two same-flag pages converging on one mip texel keep the idempotent OR",
                setup: scenario => {
                    seedMetaEntries(scenario, [
                        {
                            physicalPageIndex: 9,
                            flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED,
                            virtualShadowMapId: VSM_ID,
                            mipLevel: 0,
                            pageAddressX: 0,
                            pageAddressY: 0
                        },
                        {
                            physicalPageIndex: 10,
                            flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED,
                            virtualShadowMapId: VSM_ID,
                            mipLevel: 0,
                            pageAddressX: 1,
                            pageAddressY: 0
                        }
                    ]);
                    seedPageFlag(scenario, VSM_ID, 0, 0, 0, 1);
                    seedPageFlag(scenario, VSM_ID, 0, 1, 0, 1);
                }
            },
            {
                name: "a page texel outside mip 0 reads 0, not the mip arena (A7)",
                setup: scenario => {
                    // A junk page address (mip 7 with pageY 127, which is invalid for mip 7) pushes
                    // the texel address past the mip 0 atlas into the first mip's arena block:
                    // 447 * 128 + 126 = 57342 = pageTableElementCount + 8190. UE's InPageFlags is
                    // the mip 0 SRV (VirtualShadowMapArray.cpp:3387-3389), so it must read 0.
                    const layout = scenario.layout;
                    const texelIndex = 447 * layout.pageTableWidth + 126;
                    assert.equal(texelIndex, layout.pageTableElementCount + 8190);
                    const arena = scenario.gpuSeeds.get("pageFlags") as Uint32Array;
                    arena[texelIndex] = 1;
                    scenario.state.pageFlagMips[0].data[8190] = 1;
                    seedMetaEntries(scenario, [
                        {
                            physicalPageIndex: 11,
                            flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED,
                            virtualShadowMapId: VSM_ID,
                            mipLevel: 7,
                            pageAddressX: 0,
                            pageAddressY: 127
                        }
                    ]);
                }
            }
        ];

        const runGenerate = async (
            mode: "serial" | "normal",
            generateCase: IGenerateCase
        ): Promise<void> => {
            assert.isNotNull(context);
            const scenario = createFlagScenario({
                seed: 111 + cases.indexOf(generateCase),
                maxPhysicalPages: 16,
                numFullShadowMaps: 1
            });
            generateCase.setup(scenario);
            const { buffers, uniforms } = createFlagGpuSide(scenario);
            const kernels = createGenerateHierarchicalPageFlagsKernels(buffers, uniforms);
            try {
                generateHierarchicalPageFlags(scenario.state);
                await runKernel(
                    context!,
                    mode === "serial" ? kernels.serial : kernels.normal,
                    `${mode} generate ${generateCase.name}`
                );
                assertGpuBufferExact(
                    await readBuffer(buffers, "allocatedPageRectBounds"),
                    scenario.state.allocatedPageRectBounds,
                    `${mode} OutAllocatedPageRectBounds`
                );
                assertGpuBufferExact(
                    await readBuffer(buffers, "uncachedPageRectBounds"),
                    scenario.state.uncachedPageRectBounds,
                    `${mode} OutUncachedPageRectBounds`
                );
                assertGpuBufferExact(
                    await readBuffer(buffers, "pageFlags"),
                    packTwinPageFlagsArena(scenario),
                    `${mode} page flag mip arena`
                );
                // A9: the whole stats buffer (named + diagnostic + port guard slots).
                assertGpuBufferExact(
                    await readBuffer(buffers, "stats"),
                    expectedStatsBuffer(buffers.layout, scenario.state.stats),
                    `${mode} stats`
                );
                context!.errors.assertNone(`${mode} GenerateHierarchicalPageFlags`);
            } finally {
                buffers.dispose();
            }
        };

        for (const generateCase of cases) {
            for (const mode of ["serial", "normal"] as const) {
                it(`${mode}: ${generateCase.name}`, async () => {
                    assert.isNotNull(context);
                    await runGenerate(mode, generateCase);
                });
            }
        }

        it("normal: an empty and a >256-page pool exercise the guard in two groups", async () => {
            assert.isNotNull(context);
            const scenario = createFlagScenario({
                seed: 130,
                maxPhysicalPages: 260,
                numFullShadowMaps: 1
            });
            seedMetaEntries(scenario, [
                {
                    physicalPageIndex: 0,
                    flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED,
                    virtualShadowMapId: VSM_ID,
                    mipLevel: 0,
                    pageAddressX: 0,
                    pageAddressY: 0
                },
                {
                    physicalPageIndex: 255,
                    flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED,
                    virtualShadowMapId: VSM_ID,
                    mipLevel: 0,
                    pageAddressX: 1,
                    pageAddressY: 1
                },
                {
                    physicalPageIndex: 256,
                    flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED,
                    virtualShadowMapId: VSM_ID,
                    mipLevel: 0,
                    pageAddressX: 2,
                    pageAddressY: 2
                },
                {
                    physicalPageIndex: 259,
                    flags: VSM_FLAG_ALLOCATED | VSM_FLAG_STATIC_UNCACHED,
                    virtualShadowMapId: VSM_ID,
                    mipLevel: 0,
                    pageAddressX: 3,
                    pageAddressY: 3
                }
            ]);
            seedPageFlag(scenario, VSM_ID, 0, 0, 0, 1);
            seedPageFlag(scenario, VSM_ID, 0, 1, 1, 1);
            seedPageFlag(scenario, VSM_ID, 0, 2, 2, 1);
            seedPageFlag(scenario, VSM_ID, 0, 3, 3, 1);
            const { buffers, uniforms } = createFlagGpuSide(scenario);
            const kernels = createGenerateHierarchicalPageFlagsKernels(buffers, uniforms);
            try {
                assert.deepEqual(kernels.normal.dispatch, [2, 1, 1]);
                generateHierarchicalPageFlags(scenario.state);
                await runKernel(context!, kernels.normal, "generate two groups");
                assertGpuBufferExact(
                    await readBuffer(buffers, "allocatedPageRectBounds"),
                    scenario.state.allocatedPageRectBounds,
                    "guard: OutAllocatedPageRectBounds"
                );
                assertGpuBufferExact(
                    await readBuffer(buffers, "uncachedPageRectBounds"),
                    scenario.state.uncachedPageRectBounds,
                    "guard: OutUncachedPageRectBounds"
                );
                assertGpuBufferExact(
                    await readBuffer(buffers, "pageFlags"),
                    packTwinPageFlagsArena(scenario),
                    "guard: page flag mip arena"
                );
                context!.errors.assertNone("GenerateHierarchicalPageFlags guard");
            } finally {
                buffers.dispose();
            }
        });

        it("serial+normal: the deferred receiver-mask branch is a loud gap (B2)", async () => {
            assert.isNotNull(context);
            for (const mode of ["serial", "normal"] as const) {
                const scenario = createFlagScenario({ seed: 140, maxPhysicalPages: 16 });
                seedProjection(scenario, VSM_ID, {
                    lightType: 0,
                    minMipLevel: 0,
                    flags: VSM_PROJ_FLAG_USE_RECEIVER_MASK
                });
                seedMetaEntries(scenario, [
                    {
                        physicalPageIndex: 12,
                        flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED,
                        virtualShadowMapId: VSM_ID,
                        mipLevel: 0,
                        pageAddressX: 0,
                        pageAddressY: 0
                    }
                ]);
                seedPageFlag(scenario, VSM_ID, 0, 0, 0, 1);
                const { buffers, uniforms } = createFlagGpuSide(scenario);
                const kernels = createGenerateHierarchicalPageFlagsKernels(buffers, uniforms);
                try {
                    // The twin refuses the branch instead of silently dropping the receiver-mask
                    // pyramid that UE would build (.usf:238-262).
                    assert.throws(() => {
                        generateHierarchicalPageFlags(scenario.state);
                    }, /receiver-mask hierarchy/);
                    await runKernel(
                        context!,
                        mode === "serial" ? kernels.serial : kernels.normal,
                        `${mode} receiver-mask guard`
                    );
                    // Exactly one metadata entry reaches the branch in either dispatch.
                    assertGpuBufferExact(
                        await readBuffer(buffers, "stats"),
                        expectedStatsBuffer(buffers.layout, scenario.state.stats, {
                            receiverMask: 1
                        }),
                        `${mode} receiver-mask guard stats`
                    );
                    emitTslEvidence("guard-coverage", `GUARD_RECEIVER_MASK ${mode} 1`);
                    context!.errors.assertNone(`${mode} receiver-mask guard`);
                } finally {
                    buffers.dispose();
                }
            }
        });
    });

    // -----------------------------------------------------------------------------------------
    // PropagateMappedMips (.usf:271-400)
    // -----------------------------------------------------------------------------------------
    describe("PropagateMappedMips (.usf:271-400)", () => {
        /** Four directional clipmap levels 8192..8195 with a valid packed clipmap. */
        function createClipmapScenario(): IVirtualShadowMapPageScenario {
            const scenario = createFlagScenario({
                seed: 201,
                maxPhysicalPages: 16,
                numFullShadowMaps: 4
            });
            for (let level = 0; level < 4; ++level) {
                seedProjection(scenario, VSM_ID + level, {
                    lightType: 0,
                    minMipLevel: 0,
                    clipmapLevel: level,
                    clipmapLevelCountRemaining: 4 - level,
                    clipmapCornerRelativeOffset: level === 0 ? [0, 0] : [1, 0]
                });
            }
            return scenario;
        }

        /**
         * One PropagateMappedMips run: `serial` (single lane walking the twin's order), `bin0`
         * (dispatch-stride per-page bin) or `bin3` (thread-per-id per-page bin, forced here so its
         * vSMT thread mapping is exercised independently of CalcBin's MinMipLevel routing).
         */
        const runPropagate = async (
            mode: "serial" | "bin0" | "bin3",
            scenario: IVirtualShadowMapPageScenario,
            ids: number[]
        ): Promise<void> => {
            assert.isNotNull(context);
            const { buffers, uniforms } = createFlagGpuSide(scenario);
            const builder = new VirtualShadowMapPerPageBinBuilder();
            for (const id of ids) {
                builder.add(id, scenario.projection.get(id)?.MinMipLevel ?? 0);
            }
            const perPage = builder.build();
            buffers.seed("vsmIds", new Uint32Array(perPage.ids));
            // C2: a directional full shadow map without a valid packed clipmap would make the GPU
            // (and UE) run the 0xFFFFFFFF-bounded search loop ~2^32 times while the twin's JS loop
            // skips it. The test data layer refuses that input.
            for (const id of ids) {
                if (id < VSM_MAX_SINGLE_PAGE_SHADOW_MAPS) continue;
                const data = scenario.projection.get(id) ?? makeEmptyProjectionShaderData();
                if (data.LightType !== 0) continue;
                assert.notEqual(
                    data.ClipmapLevel_ClipmapLevelCountRemaining >>> 0,
                    0xffffffff,
                    `directional full map ${id} must carry a valid packed clipmap`
                );
            }
            const useThreadPerId = mode === "bin3";
            const kernels = createPropagateMappedMipsKernels(buffers, uniforms, {
                useThreadPerId
            });
            try {
                for (const id of ids) {
                    propagateMappedMips(scenario.state, VirtualShadowMapHandle.MakeFromId(id));
                }
                if (mode === "serial") {
                    for (const id of ids) {
                        kernels.serialVirtualShadowMapId.value = id;
                        await runKernel(context!, kernels.serial, `serial propagate id=${id}`);
                    }
                } else if (mode === "bin0") {
                    for (const pass of perPage.passes) {
                        assert.isFalse(
                            pass.useThreadPerId,
                            "bin0 mode received a thread-per-id pass; pick bin3"
                        );
                        kernels.setPerPagePass(pass);
                        await runKernel(
                            context!,
                            { kernel: kernels.normal.kernel, dispatch: pass.dispatch },
                            `normal propagate bin=${pass.binIndex}`
                        );
                    }
                } else {
                    // One 8x8 group per 64 ids, one thread per id (FPerPageDispatchSetup
                    // .ush:30-40): PerPageDispatchDimXY is a row pitch, the walk starts at (0,0)
                    // with stride 1 (VirtualShadowMapArray.cpp:1655-1659).
                    const groups = Math.ceil(ids.length / 64);
                    kernels.setPerPagePass({
                        idsOffset: 0,
                        numIds: ids.length,
                        perPageDispatchDimXY: groups * 8,
                        useThreadPerId: true
                    });
                    await runKernel(
                        context!,
                        {
                            kernel: kernels.normal.kernel,
                            dispatch: [groups, 1, 1]
                        },
                        "normal propagate bin3"
                    );
                }
                // The output is deterministic: writes only produce LODOffset >= 1 entries, which no
                // thread ever reads as a valid page. Compare the whole page table bit-exactly.
                assertGpuBufferExact(
                    await readBuffer(buffers, "pageTable"),
                    scenario.state.pageTable,
                    `${mode} page table`
                );
                context!.errors.assertNone(`${mode} PropagateMappedMips`);
            } finally {
                buffers.dispose();
            }
        };

        const tests: Array<{
            name: string;
            setup: (scenario: IVirtualShadowMapPageScenario) => void;
            ids?: number[];
            /** Dispatch variants to run; serial + bin0 when omitted. */
            modes?: Array<"serial" | "bin0" | "bin3">;
            /** Extra behavioral assertions after the differential comparison. */
            verify?: (scenario: IVirtualShadowMapPageScenario) => void;
        }> = [
            {
                name: "directional level 0 gathers a mapped coarser page at clipmap offset 1",
                setup: scenario => {
                    // Level 0 page (0,0) is unmapped; level 1 page (32,0) is mapped.
                    seedMappedPage(scenario, VSM_ID + 1, 0, 32, 0, 5, 7);
                }
            },
            {
                name: "directional level 0 gathers at clipmap offset 2 when offset 1 is unmapped",
                setup: scenario => {
                    // Level 2 page (32,0) is the first mapped page on the search path of page (0,0).
                    seedMappedPage(scenario, VSM_ID + 2, 0, 32, 0, 9, 3);
                }
            },
            {
                name: "directional leaves a mapped level-0 page alone",
                setup: scenario => {
                    seedMappedPage(scenario, VSM_ID, 0, 0, 0, 1, 1);
                    seedMappedPage(scenario, VSM_ID + 1, 0, 32, 0, 5, 7);
                }
            },
            {
                name: "directional skips an invalid level page address",
                setup: scenario => {
                    // A large negative corner offset maps the level-1 page outside the level grid.
                    seedProjection(scenario, VSM_ID + 1, {
                        lightType: 0,
                        minMipLevel: 0,
                        clipmapLevel: 1,
                        clipmapLevelCountRemaining: 4,
                        clipmapCornerRelativeOffset: [-8, 0]
                    });
                    seedMappedPage(scenario, VSM_ID + 1, 0, 0, 0, 2, 2);
                },
                ids: [VSM_ID]
            },
            {
                name: "local light propagates a level-7 page down to MinMipLevel",
                setup: scenario => {
                    clearProjection(scenario, VSM_ID + 1);
                    clearProjection(scenario, VSM_ID + 2);
                    clearProjection(scenario, VSM_ID + 3);
                    seedProjection(scenario, VSM_ID, {
                        lightType: 1,
                        minMipLevel: 2
                    });
                    seedMappedPage(scenario, VSM_ID, 7, 0, 0, 4, 4);
                },
                ids: [VSM_ID]
            },
            {
                name: "local light uses the highest mapped level below the min mip",
                setup: scenario => {
                    clearProjection(scenario, VSM_ID + 1);
                    clearProjection(scenario, VSM_ID + 2);
                    clearProjection(scenario, VSM_ID + 3);
                    seedProjection(scenario, VSM_ID, {
                        lightType: 1,
                        minMipLevel: 2
                    });
                    seedMappedPage(scenario, VSM_ID, 7, 0, 0, 4, 4);
                    seedMappedPage(scenario, VSM_ID, 6, 0, 0, 6, 6);
                },
                ids: [VSM_ID]
            },
            {
                name: "local light skips writes at unaligned min-level pages",
                setup: scenario => {
                    clearProjection(scenario, VSM_ID + 1);
                    clearProjection(scenario, VSM_ID + 2);
                    clearProjection(scenario, VSM_ID + 3);
                    seedProjection(scenario, VSM_ID, {
                        lightType: 1,
                        minMipLevel: 2
                    });
                    seedMappedPage(scenario, VSM_ID, 7, 0, 0, 4, 4);
                },
                ids: [VSM_ID]
            },
            {
                name: "local light with MinMipLevel 6 only visits a 2x2 page grid",
                setup: scenario => {
                    clearProjection(scenario, VSM_ID + 1);
                    clearProjection(scenario, VSM_ID + 2);
                    clearProjection(scenario, VSM_ID + 3);
                    seedProjection(scenario, VSM_ID, {
                        lightType: 1,
                        minMipLevel: 6
                    });
                    // Level-7 page (0,0) is the parent of min-level page (0,0) at LevelDelta 1.
                    seedMappedPage(scenario, VSM_ID, 7, 0, 0, 8, 8);
                },
                ids: [VSM_ID],
                // MinMipLevel >= 6 is CalcBin's thread-per-id bin (VirtualShadowMapArray.cpp
                // :1550-1565); run the real bin3 variant for it.
                modes: ["serial", "bin3"]
            },
            {
                name: "local light with MinMipLevel 0 terminates and walks every mip (A1)",
                setup: scenario => {
                    clearProjection(scenario, VSM_ID + 1);
                    clearProjection(scenario, VSM_ID + 2);
                    clearProjection(scenario, VSM_ID + 3);
                    // GetMipLevelLocal's lower bound is 0 (VirtualShadowMapDefinitions.h:178-183)
                    // and MinMipLevel defaults to 0 (VirtualShadowMapArray.h:136): this is the
                    // default local-light case that exposed the unsigned loop underflow (A1).
                    seedProjection(scenario, VSM_ID, {
                        lightType: 1,
                        minMipLevel: 0
                    });
                    seedMappedPage(scenario, VSM_ID, 7, 0, 0, 4, 4);
                },
                ids: [VSM_ID],
                // loopEnd = 128 exceeds both the bin0 stride (64) and the bin3 stride (1), so the
                // two thread mappings are really different here.
                modes: ["serial", "bin0", "bin3"],
                verify: scenario => {
                    // Instrumentation (test-side): a write at level 0 can only come from the signed
                    // loop reaching Level = MinLevel = 0. Levels 6..0 must be written for page
                    // (0,0); level 7 holds the mapped parent itself.
                    let writes = 0;
                    for (let mip = 0; mip <= 6; ++mip) {
                        const texel = pageTexel(scenario, VSM_ID, mip, 0, 0);
                        const value =
                            scenario.state.pageTable[
                                texel[1] * scenario.layout.pageTableWidth + texel[0]
                            ] >>> 0;
                        if (value !== 0) writes += 1;
                    }
                    emitTslEvidence(
                        "prop-local-minlevel0",
                        `PROP_LOCAL_MINLEVEL0_WRITES ${writes}`
                    );
                    assert.equal(writes, 7, "minLevel 0 must propagate levels 7..0");
                }
            },
            {
                name: "single-page shadow maps return before touching the page table",
                setup: scenario => {
                    clearProjection(scenario, VSM_ID + 1);
                    clearProjection(scenario, VSM_ID + 2);
                    clearProjection(scenario, VSM_ID + 3);
                    seedMappedPage(scenario, 7, 0, 0, 0, 1, 1);
                },
                ids: [7],
                // CalcBin always routes single-page maps to the thread-per-id bin.
                modes: ["serial", "bin3"]
            },
            {
                name: "two directional VSMs propagate in one dispatch",
                setup: scenario => {
                    // Both levels search with corner offset 1; the parents of page (0,0) live at
                    // level-1 page (32,0) and level-2 page (32,0).
                    seedProjection(scenario, VSM_ID + 1, {
                        lightType: 0,
                        minMipLevel: 0,
                        clipmapLevel: 1,
                        clipmapLevelCountRemaining: 3,
                        clipmapCornerRelativeOffset: [0, 0]
                    });
                    seedMappedPage(scenario, VSM_ID + 1, 0, 32, 0, 5, 7);
                    seedMappedPage(scenario, VSM_ID + 2, 0, 32, 0, 9, 3);
                },
                ids: [VSM_ID, VSM_ID + 1]
            }
        ];

        it("serial: an out-of-range projection slot reads 0, not the last element (A8)", async () => {
            assert.isNotNull(context);
            const twinOptions = {
                maxPhysicalPages: 8,
                physicalPoolTextureWidth: 4 * VSM_PAGE_SIZE,
                pageTableEntriesPerRow: 1,
                numFullShadowMaps: 4
            };
            const state = new PageManagementState(twinOptions);
            // The page table atlas covers four full VSMs but ProjectionData only has three slots,
            // so id 8195 is inside the atlas and outside the projection data.
            const layout = createVirtualShadowMapGpuLayout({
                ...twinOptions,
                numShadowMapSlots: 3
            });
            const buffers = new VirtualShadowMapGpuBuffers(layout);
            const uniforms = createVirtualShadowMapGpuLayoutUniforms(layout);
            const id = VSM_ID + 3;
            // Map a level-7 page so the local-light branch (which a clamping read would select)
            // really writes something.
            const texel = calcPageOffset(
                state.layout,
                VirtualShadowMapHandle.MakeFromId(id),
                7,
                [0, 0]
            );
            const pageTable = new Uint32Array(layout.pageTableElementCount);
            pageTable[texel[1] * layout.pageTableWidth + texel[0]] = shadowEncodePageTable(
                [1, 1],
                true,
                false
            );
            state.pageTable.set(pageTable);
            buffers.seed("pageTable", pageTable);
            // A clamping storage read would see this last word as LightType 1 / MinMipLevel 1.
            const projection = new Uint32Array(layout.projectionDataElementCount);
            projection[projection.length - 1] = 1;
            buffers.seed("projectionData", projection);
            const kernels = createPropagateMappedMipsKernels(buffers, uniforms, {
                useThreadPerId: false
            });
            kernels.serialVirtualShadowMapId.value = id;
            try {
                propagateMappedMips(state, VirtualShadowMapHandle.MakeFromId(id));
                await runKernel(context!, kernels.serial, "serial projection out-of-range");
                assertGpuBufferExact(
                    await readBuffer(buffers, "pageTable"),
                    state.pageTable,
                    "A8 page table"
                );
                context!.errors.assertNone("A8 projection out-of-range");
            } finally {
                buffers.dispose();
            }
        });

        for (const test of tests) {
            for (const mode of test.modes ?? (["serial", "bin0"] as const)) {
                it(`${mode}: ${test.name}`, async () => {
                    assert.isNotNull(context);
                    const scenario = createClipmapScenario();
                    test.setup(scenario);
                    await runPropagate(mode, scenario, test.ids ?? [VSM_ID]);
                    test.verify?.(scenario);
                });
            }
        }
    });

    // -----------------------------------------------------------------------------------------
    // SelectPagesToInitializeCS (.usf:838-907)
    // -----------------------------------------------------------------------------------------
    describe("SelectPagesToInitializeCS (.usf:838-907)", () => {
        /** Metadata covering every branch of the selection (.usf:861-908). */
        const selectMeta: IMetaSeed[] = [
            { physicalPageIndex: 0, flags: 0 },
            {
                physicalPageIndex: 1,
                flags: VSM_FLAG_ALLOCATED
            },
            {
                physicalPageIndex: 2,
                flags:
                    VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED | VSM_EXTENDED_FLAG_UNREFERENCED
            },
            {
                physicalPageIndex: 3,
                flags:
                    VSM_FLAG_ALLOCATED |
                    VSM_FLAG_STATIC_UNCACHED |
                    VSM_FLAG_DYNAMIC_UNCACHED |
                    VSM_EXTENDED_FLAG_FORCE_CACHED
            },
            {
                physicalPageIndex: 4,
                flags: VSM_FLAG_ALLOCATED | VSM_FLAG_STATIC_UNCACHED | VSM_FLAG_DYNAMIC_UNCACHED
            },
            {
                physicalPageIndex: 5,
                flags:
                    VSM_FLAG_ALLOCATED |
                    VSM_FLAG_STATIC_UNCACHED |
                    VSM_FLAG_DYNAMIC_UNCACHED |
                    VSM_EXTENDED_FLAG_STATIC_INITIALIZED |
                    VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED
            },
            {
                physicalPageIndex: 6,
                flags:
                    VSM_FLAG_ALLOCATED |
                    VSM_FLAG_STATIC_UNCACHED |
                    VSM_FLAG_DYNAMIC_UNCACHED |
                    VSM_EXTENDED_FLAG_STATIC_INITIALIZED
            },
            {
                physicalPageIndex: 7,
                flags:
                    VSM_FLAG_ALLOCATED |
                    VSM_FLAG_STATIC_UNCACHED |
                    VSM_FLAG_DYNAMIC_UNCACHED |
                    VSM_EXTENDED_FLAG_VIEW_UNCACHED |
                    VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED
            },
            {
                physicalPageIndex: 8,
                flags:
                    VSM_FLAG_ALLOCATED |
                    VSM_FLAG_STATIC_UNCACHED |
                    VSM_FLAG_DYNAMIC_UNCACHED |
                    VSM_EXTENDED_FLAG_VIEW_UNCACHED |
                    VSM_EXTENDED_FLAG_STATIC_INITIALIZED
            },
            {
                physicalPageIndex: 9,
                flags:
                    VSM_FLAG_ALLOCATED |
                    VSM_FLAG_STATIC_UNCACHED |
                    VSM_FLAG_DYNAMIC_UNCACHED |
                    VSM_EXTENDED_FLAG_STATIC_INITIALIZED |
                    VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED |
                    VSM_EXTENDED_FLAG_UNREFERENCED
            },
            {
                physicalPageIndex: 10,
                flags:
                    VSM_FLAG_ALLOCATED |
                    VSM_FLAG_STATIC_UNCACHED |
                    VSM_FLAG_DYNAMIC_UNCACHED |
                    VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION
            }
        ];

        const runSelect = async (options: {
            mode: "serial" | "normal";
            scenario: IVirtualShadowMapPageScenario;
            useClearedFlags?: number;
            generateStats?: boolean;
            useSubgroups?: boolean;
            pool?: number;
        }): Promise<void> => {
            assert.isNotNull(context);
            const scenario = options.scenario;
            const { buffers, uniforms } = createFlagGpuSide(scenario);
            const kernels = createSelectPagesToInitializeKernels(buffers, uniforms, {
                generateStats: options.generateStats === true,
                useSubgroups: options.useSubgroups
            });
            kernels.useClearedFlags.value = options.useClearedFlags ?? 1;
            scenario.state.pass.bUseClearedFlags = options.useClearedFlags ?? 1;
            try {
                selectPagesToInitialize(scenario.state);
                await runKernel(
                    context!,
                    options.mode === "serial" ? kernels.serial : kernels.normal,
                    `${options.mode} select pages to initialize`
                );
                const meta = await readBuffer(buffers, "pageMeta");
                const initArgs = await readBuffer(buffers, "initArgs");
                const pagesToInit = await readBuffer(buffers, "pagesToInit");
                const twin = scenario.state;
                const expectedCount = twin.initializePagesIndirectArgs[0];
                assertGpuBufferExact(meta, twin.physicalPageMetaData, `${options.mode} meta flags`);
                assertGpuBufferExact(
                    initArgs,
                    twin.initializePagesIndirectArgs,
                    `${options.mode} indirect args`
                );
                // The count is deterministic (16 groups per emitted page); the slot assignment is
                // wave-order dependent, so the list itself is compared as a multiset.
                assert.equal(expectedCount % VSM_GPU_TILES_PER_PAGE_1D, 0);
                assertSelectedListPrefix(
                    pagesToInit,
                    twin.physicalPagesToInitialize,
                    expectedCount >>> VSM_GPU_LOG2_TILES_PER_PAGE_1D,
                    `${options.mode} pagesToInit`
                );
                if (options.generateStats === true) {
                    // A9: the whole stats buffer, including the port-only guard slots.
                    assertGpuBufferExact(
                        await readBuffer(buffers, "stats"),
                        expectedStatsBuffer(buffers.layout, twin.stats),
                        `${options.mode} stats`
                    );
                }
                context!.errors.assertNone(`${options.mode} SelectPagesToInitialize`);
            } finally {
                buffers.dispose();
            }
        };

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: every selection branch (useClearedFlags = 1)`, async () => {
                assert.isNotNull(context);
                const scenario = createFlagScenario({ seed: 301, maxPhysicalPages: 16 });
                seedMetaEntries(scenario, selectMeta);
                await runSelect({ mode, scenario });
            });

            it(`${mode}: useClearedFlags = 0 re-clears initialized pages`, async () => {
                assert.isNotNull(context);
                const scenario = createFlagScenario({ seed: 302, maxPhysicalPages: 16 });
                seedMetaEntries(scenario, selectMeta);
                await runSelect({ mode, scenario, useClearedFlags: 0 });
            });

            it(`${mode}: an all-cached pool emits nothing`, async () => {
                assert.isNotNull(context);
                const scenario = createFlagScenario({ seed: 303, maxPhysicalPages: 8 });
                seedMetaEntries(
                    scenario,
                    Array.from({ length: 8 }, (_, index) => ({
                        physicalPageIndex: index,
                        flags: VSM_FLAG_ALLOCATED
                    }))
                );
                await runSelect({ mode, scenario });
            });

            it(`${mode}: a 260-page pool spans two groups`, async () => {
                assert.isNotNull(context);
                const scenario = createFlagScenario({ seed: 304, maxPhysicalPages: 260 });
                seedMetaEntries(scenario, [
                    {
                        physicalPageIndex: 0,
                        flags:
                            VSM_FLAG_ALLOCATED |
                            VSM_FLAG_STATIC_UNCACHED |
                            VSM_FLAG_DYNAMIC_UNCACHED
                    },
                    {
                        physicalPageIndex: 255,
                        flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED
                    },
                    {
                        physicalPageIndex: 256,
                        flags: VSM_FLAG_ALLOCATED | VSM_FLAG_STATIC_UNCACHED
                    },
                    {
                        physicalPageIndex: 259,
                        flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED
                    }
                ]);
                await runSelect({ mode, scenario });
            });
        }

        it("normal: the stats permutation and the per-lane fallback agree with the twin", async function () {
            if (!hasFourStorageBindings()) this.skip();
            assert.isNotNull(context);
            const statsScenario = createFlagScenario({ seed: 305, maxPhysicalPages: 16 });
            seedMetaEntries(statsScenario, selectMeta);
            await runSelect({ mode: "normal", scenario: statsScenario, generateStats: true });

            const fallbackScenario = createFlagScenario({ seed: 306, maxPhysicalPages: 16 });
            seedMetaEntries(fallbackScenario, selectMeta);
            await runSelect({ mode: "normal", scenario: fallbackScenario, useSubgroups: false });
        });
    });

    // -----------------------------------------------------------------------------------------
    // InitializePhysicalPagesIndirectCS (.usf:909-1017)
    // -----------------------------------------------------------------------------------------
    describe("InitializePhysicalPagesIndirectCS (.usf:909-1017)", () => {
        interface IInitializeCase {
            name: string;
            pool: number;
            /** `pagesToInit` entries (static pages as MaxPhysicalPages + pageIndex). */
            entries: (max: number) => number[];
        }

        const cases: IInitializeCase[] = [
            {
                name: "dynamic and static entries clear their own pool slice",
                pool: 8,
                entries: max => [0, max + 1, 3, max + 7]
            },
            {
                name: "a single page still covers all 16 tiles",
                pool: 8,
                entries: () => [5]
            },
            {
                name: "three pages (non power of two) leave the rest of the pool untouched",
                pool: 8,
                entries: max => [1, 2, max + 4]
            },
            {
                name: "an empty list dispatches no groups",
                pool: 8,
                entries: () => []
            },
            {
                name: "a 260-page pool addresses pages past one dispatch group",
                pool: 260,
                entries: max => [0, max + 1, 259, max + 259]
            }
        ];

        for (const initializeCase of cases) {
            for (const mode of ["serial", "normal"] as const) {
                it(`${mode}: ${initializeCase.name}`, async () => {
                    assert.isNotNull(context);
                    const scenario = createFlagScenario({
                        seed: 401,
                        maxPhysicalPages: initializeCase.pool
                    });
                    const max = scenario.layout.maxPhysicalPages;
                    // Every page is uncached in the production (hasCacheData == false) state, so
                    // both sides take the clear branch; the static-cache copy is deferred.
                    seedMetaEntries(
                        scenario,
                        Array.from({ length: max }, (_, index) => ({
                            physicalPageIndex: index,
                            flags:
                                VSM_FLAG_ALLOCATED |
                                VSM_FLAG_STATIC_UNCACHED |
                                VSM_FLAG_DYNAMIC_UNCACHED
                        }))
                    );
                    const entries = initializeCase.entries(max);
                    const pagesToInit = scenario.gpuSeeds.get("pagesToInit") as Uint32Array;
                    for (let i = 0; i < entries.length; ++i) pagesToInit[i] = entries[i];
                    scenario.state.physicalPagesToInitialize.set(pagesToInit);
                    const groups = entries.length * VSM_GPU_TILES_PER_PAGE_1D;
                    scenario.state.initializePagesIndirectArgs[0] = groups;
                    scenario.gpuSeeds.set("initArgs", new Uint32Array([groups, 1, 1]));
                    const { buffers, uniforms } = createFlagGpuSide(scenario, true);
                    seedPagePoolJunk(scenario, buffers);
                    const kernels = createInitializePhysicalPagesKernels(buffers, uniforms);
                    try {
                        initializePhysicalPagesIndirect(scenario.state);
                        if (mode === "serial") {
                            kernels.numGroups.value = groups;
                            await runKernel(context!, kernels.serial, "serial initialize pages");
                        } else if (groups > 0) {
                            // Indirect dispatch from the very buffer the selection kernel writes
                            // (UE `PassParameters->IndirectArgs`, .cpp:3455-3470).
                            const compute = context!.renderer as unknown as {
                                compute(node: unknown, dispatch: unknown): void;
                            };
                            const mark = context!.errors.mark();
                            compute.compute(kernels.normal.kernel, buffers.attribute("initArgs"));
                            await context!.device.queue.onSubmittedWorkDone();
                            assert.deepEqual(
                                context!.errors.since(mark),
                                [],
                                "indirect initialize GPU errors"
                            );
                        }
                        // With zero groups the indirect dispatch is never submitted, so three has
                        // not created the GPU buffers; the untouched CPU-side attribute arrays are
                        // the ground truth then (same as the zero-dispatch case of the
                        // InitPageRectBounds tests).
                        const readOrCpu = async (
                            name: "pagePool" | "pagesToInit"
                        ): Promise<Uint32Array | Int32Array> =>
                            mode === "normal" && groups === 0
                                ? buffers.array(name)
                                : await readBuffer(buffers, name);
                        assertGpuBufferExact(
                            await readOrCpu("pagePool"),
                            scenario.state.physicalPagePool!,
                            `${mode} physical page pool`
                        );
                        // The selection buffers and metadata are read-only for this kernel.
                        assertGpuBufferExact(
                            await readOrCpu("pagesToInit"),
                            scenario.state.physicalPagesToInitialize,
                            `${mode} pagesToInit unchanged`
                        );
                        assertGpuBufferExact(
                            mode === "normal" && groups === 0
                                ? buffers.array("pageMeta")
                                : await readBuffer(buffers, "pageMeta"),
                            scenario.state.physicalPageMetaData,
                            `${mode} pageMeta unchanged`
                        );
                        // The initialize kernel never binds initArgs; the buffer only exists when
                        // the normal mode used it as the indirect dispatch source.
                        assertGpuBufferExact(
                            mode === "normal" && groups > 0
                                ? await readBuffer(buffers, "initArgs")
                                : buffers.array("initArgs"),
                            scenario.state.initializePagesIndirectArgs,
                            `${mode} initArgs unchanged`
                        );
                        // A9: the whole stats buffer; no page takes the deferred branch here.
                        assertGpuBufferExact(
                            mode === "normal" && groups === 0
                                ? buffers.array("stats")
                                : await readBuffer(buffers, "stats"),
                            expectedStatsBuffer(buffers.layout, scenario.state.stats),
                            `${mode} stats`
                        );
                        context!.errors.assertNone(`${mode} InitializePhysicalPages`);
                    } finally {
                        buffers.dispose();
                    }
                });
            }
        }

        it("serial+normal: the deferred static-cache copy is a loud gap (B1)", async () => {
            assert.isNotNull(context);
            for (const mode of ["serial", "normal"] as const) {
                const scenario = createFlagScenario({ seed: 480, maxPhysicalPages: 8 });
                // Only the dynamic slice is invalidated, so the static page is still cached
                // (STATIC_UNCACHED == 0, DYNAMIC_UNCACHED == 1, PPM:334-335): a dynamic entry
                // takes the static-cache copy branch, which is definitely reachable in UE.
                seedMetaEntries(scenario, [
                    {
                        physicalPageIndex: 2,
                        flags: VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED
                    }
                ]);
                const pagesToInit = new Uint32Array(scenario.layout.pagesToInitElementCount);
                pagesToInit[0] = 2;
                scenario.state.physicalPagesToInitialize.set(pagesToInit);
                scenario.gpuSeeds.set("pagesToInit", pagesToInit);
                const groups = VSM_GPU_TILES_PER_PAGE_1D;
                scenario.state.initializePagesIndirectArgs[0] = groups;
                scenario.gpuSeeds.set("initArgs", new Uint32Array([groups, 1, 1]));
                const { buffers, uniforms } = createFlagGpuSide(scenario, true);
                seedPagePoolJunk(scenario, buffers);
                const kernels = createInitializePhysicalPagesKernels(buffers, uniforms);
                try {
                    // The twin refuses the branch instead of leaving a stale pool behind.
                    assert.throws(() => {
                        initializePhysicalPagesIndirect(scenario.state);
                    }, /static-cache copy branch/);
                    if (mode === "serial") {
                        kernels.numGroups.value = groups;
                        await runKernel(context!, kernels.serial, "serial static-cache guard");
                    } else {
                        const compute = context!.renderer as unknown as {
                            compute(node: unknown, dispatch: unknown): void;
                        };
                        const mark = context!.errors.mark();
                        compute.compute(kernels.normal.kernel, buffers.attribute("initArgs"));
                        await context!.device.queue.onSubmittedWorkDone();
                        assert.deepEqual(
                            context!.errors.since(mark),
                            [],
                            "static-cache guard indirect GPU errors"
                        );
                    }
                    // One increment per 16x16 group that takes the branch (16 groups per page).
                    assertGpuBufferExact(
                        await readBuffer(buffers, "stats"),
                        expectedStatsBuffer(buffers.layout, scenario.state.stats, {
                            staticCacheCopy: groups
                        }),
                        `${mode} static-cache guard stats`
                    );
                    emitTslEvidence("guard-coverage", `GUARD_STATIC_CACHE_COPY ${mode} ${groups}`);
                    // The deferred branch performs no store.
                    assertGpuBufferExact(
                        await readBuffer(buffers, "pagePool"),
                        scenario.state.physicalPagePool!,
                        `${mode} static-cache guard pool untouched`
                    );
                    context!.errors.assertNone(`${mode} static-cache guard`);
                } finally {
                    buffers.dispose();
                }
            }
        });
    });

    // -----------------------------------------------------------------------------------------
    // UpdateAndClearDirtyFlagsCS (.usf:1580-1636)
    // -----------------------------------------------------------------------------------------
    describe("UpdateAndClearDirtyFlagsCS (.usf:1580-1636)", () => {
        const runUpdate = async (mode: "serial" | "normal", seed: number): Promise<void> => {
            assert.isNotNull(context);
            const scenario = createFlagScenario({ seed, maxPhysicalPages: 16 });
            const pageFlagsPattern = [
                VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED,
                VSM_FLAG_ALLOCATED | VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED,
                VSM_FLAG_ALLOCATED |
                    VSM_EXTENDED_FLAG_STATIC_INITIALIZED |
                    VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED,
                0,
                VSM_FLAG_ALLOCATED | VSM_EXTENDED_FLAG_FORCE_CACHED,
                VSM_FLAG_ALLOCATED | VSM_EXTENDED_FLAG_UNREFERENCED
            ];
            seedMetaEntries(
                scenario,
                Array.from({ length: 16 }, (_, index) => ({
                    physicalPageIndex: index,
                    flags: pageFlagsPattern[index % pageFlagsPattern.length],
                    virtualShadowMapId: VSM_ID,
                    mipLevel: 0,
                    pageAddressX: index,
                    pageAddressY: 0
                }))
            );
            // Cover all SIX slices (A2): pages 0..5 isolate one slice each, 6..11 set all six,
            // 12..15 alternate. The previous `(page >> slice) & 1` pattern never reached slices
            // 4/5 on a 16-page pool, so the DEFERRED_INVALIDATION composition was untested.
            const sliceHits = [0, 0, 0, 0, 0, 0];
            for (let page = 0; page < 16; ++page) {
                for (let slice = 0; slice < 6; ++slice) {
                    const hit =
                        page < 6 ? page === slice : page < 12 ? true : (page + slice) % 2 === 0;
                    if (hit) {
                        seedDirtyPageFlag(scenario, page, slice, 1 + slice);
                        sliceHits[slice] += 1;
                    }
                }
            }
            for (let slice = 0; slice < 6; ++slice) {
                assert.isAbove(sliceHits[slice], 0, `dirty slice ${slice} has no page`);
            }
            seedDeferredBudget(scenario, 1234);
            const flagsBefore = Array.from({ length: 16 }, (_, page) =>
                scenario.state.getMetaFlags(page)
            );
            const { buffers, uniforms } = createFlagGpuSide(scenario);
            const kernels = createUpdateAndClearDirtyFlagsKernels(buffers, uniforms);
            try {
                updateAndClearDirtyFlagsCS(scenario.state);
                await runKernel(
                    context!,
                    mode === "serial" ? kernels.serial : kernels.normal,
                    `${mode} update and clear dirty flags`
                );
                assertGpuBufferExact(
                    await readBuffer(buffers, "pageMeta"),
                    scenario.state.physicalPageMetaData,
                    `${mode} meta`
                );
                assertGpuBufferExact(
                    await readBuffer(buffers, "dirtyPageFlags"),
                    scenario.state.dirtyPageFlags,
                    `${mode} dirty page flags`
                );
                // Behavioral proof that every slice's composition path really ran: a bit that was
                // absent before the kernel must be set on at least one page afterwards.
                const gained = (bit: number): number => {
                    let count = 0;
                    for (let page = 0; page < 16; ++page) {
                        const after = scenario.state.getMetaFlags(page);
                        if ((flagsBefore[page] & bit) === 0 && (after & bit) !== 0) count += 1;
                    }
                    return count;
                };
                assert.isAbove(gained(VSM_EXTENDED_FLAG_DYNAMIC_DIRTY), 0, "slice 0 composed");
                assert.isAbove(gained(VSM_EXTENDED_FLAG_STATIC_DIRTY), 0, "slice 1 composed");
                assert.isAbove(gained(VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC), 0, "slice 2 composed");
                assert.isAbove(gained(VSM_EXTENDED_FLAG_INVALIDATE_STATIC), 0, "slice 3 composed");
                assert.isAbove(gained(VSM_EXTENDED_FLAG_FORCE_CACHED), 0, "slice 4 composed");
                assert.isAbove(
                    gained(VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION),
                    0,
                    "slice 5 (deferred invalidation) composed"
                );
                emitTslEvidence(
                    "update-dirty-coverage",
                    `UPD_DEFERRED_COMPOSED ${JSON.stringify(
                        Array.from({ length: 6 }, (_, slice) =>
                            gained(
                                [
                                    VSM_EXTENDED_FLAG_DYNAMIC_DIRTY,
                                    VSM_EXTENDED_FLAG_STATIC_DIRTY,
                                    VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC,
                                    VSM_EXTENDED_FLAG_INVALIDATE_STATIC,
                                    VSM_EXTENDED_FLAG_FORCE_CACHED,
                                    VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION
                                ][slice]
                            )
                        )
                    )}`
                );
                context!.errors.assertNone(`${mode} UpdateAndClearDirtyFlags`);
            } finally {
                buffers.dispose();
            }
        };

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: six dirty slices compress into the metadata flags`, async () => {
                assert.isNotNull(context);
                await runUpdate(mode, 501);
            });

            it(`${mode}: a 260-page pool spans two groups`, async () => {
                assert.isNotNull(context);
                const scenario = createFlagScenario({ seed: 502, maxPhysicalPages: 260 });
                seedMetaEntries(
                    scenario,
                    Array.from({ length: 260 }, (_, index) => ({
                        physicalPageIndex: index,
                        flags: VSM_FLAG_ALLOCATED,
                        virtualShadowMapId: VSM_ID
                    }))
                );
                for (const page of [0, 255, 256, 259]) {
                    seedDirtyPageFlag(scenario, page, page % 6, 1);
                    // Slice 5 (deferred invalidation) on the last page of the second group.
                    seedDirtyPageFlag(scenario, page, 5, 1);
                }
                const { buffers, uniforms } = createFlagGpuSide(scenario);
                const kernels = createUpdateAndClearDirtyFlagsKernels(buffers, uniforms);
                try {
                    assert.deepEqual(kernels.normal.dispatch, [2, 1, 1]);
                    updateAndClearDirtyFlagsCS(scenario.state);
                    await runKernel(context!, kernels.normal, "update dirty two groups");
                    assertGpuBufferExact(
                        await readBuffer(buffers, "pageMeta"),
                        scenario.state.physicalPageMetaData,
                        "guard meta"
                    );
                    assertGpuBufferExact(
                        await readBuffer(buffers, "dirtyPageFlags"),
                        scenario.state.dirtyPageFlags,
                        "guard dirty"
                    );
                    assert.isTrue(
                        (scenario.state.getMetaFlags(259) &
                            VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION) !==
                            0,
                        "slice 5 reached the two-group dispatch"
                    );
                    context!.errors.assertNone("UpdateAndClearDirtyFlags guard");
                } finally {
                    buffers.dispose();
                }
            });
        }
    });

    // -----------------------------------------------------------------------------------------
    // SelectPagesForHZBAndUpdateDirtyFlagsCS (.usf:1643-1681)
    // -----------------------------------------------------------------------------------------
    describe("SelectPagesForHZBAndUpdateDirtyFlagsCS (.usf:1643-1681)", () => {
        interface IHZBCase {
            name: string;
            flags: number;
            staticHZBArrayIndex: number;
            forceFullHZBUpdate: number;
            dirty: Array<[number, number]>;
            /** True when the selection must emit the page (locks the branch under test). */
            expectSelected: boolean;
        }

        const hzbCases: IHZBCase[] = [
            {
                name: "a static-dirty allocated page rebuilds its HZB",
                flags: VSM_FLAG_ALLOCATED | VSM_EXTENDED_FLAG_STATIC_DIRTY,
                staticHZBArrayIndex: 0,
                forceFullHZBUpdate: 0,
                dirty: [],
                expectSelected: true
            },
            {
                name: "a dynamic-dirty page rebuilds only with a separate dynamic HZB",
                flags: VSM_FLAG_ALLOCATED | VSM_EXTENDED_FLAG_DYNAMIC_DIRTY,
                staticHZBArrayIndex: 1,
                forceFullHZBUpdate: 0,
                dirty: [],
                expectSelected: true
            },
            {
                name: "a dynamic-dirty page without a separate HZB is skipped",
                flags: VSM_FLAG_ALLOCATED | VSM_EXTENDED_FLAG_DYNAMIC_DIRTY,
                staticHZBArrayIndex: 0,
                forceFullHZBUpdate: 0,
                dirty: [],
                expectSelected: false
            },
            {
                name: "an unreferenced page is skipped even when dirty",
                flags:
                    VSM_FLAG_ALLOCATED |
                    VSM_EXTENDED_FLAG_STATIC_DIRTY |
                    VSM_EXTENDED_FLAG_UNREFERENCED,
                staticHZBArrayIndex: 0,
                forceFullHZBUpdate: 0,
                dirty: [],
                expectSelected: false
            },
            {
                name: "a VIEW_UNCACHED dynamic-dirty page rebuilds without a separate HZB (A6)",
                flags:
                    VSM_FLAG_ALLOCATED |
                    VSM_EXTENDED_FLAG_DYNAMIC_DIRTY |
                    VSM_EXTENDED_FLAG_VIEW_UNCACHED,
                staticHZBArrayIndex: 0,
                forceFullHZBUpdate: 0,
                dirty: [],
                expectSelected: true
            },
            {
                name: "forceFullHZBUpdate selects every allocated page",
                flags: VSM_FLAG_ALLOCATED,
                staticHZBArrayIndex: 0,
                forceFullHZBUpdate: 1,
                dirty: [],
                expectSelected: true
            },
            {
                name: "dirty slices are folded into the metadata before selection",
                flags: VSM_FLAG_ALLOCATED | VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED,
                staticHZBArrayIndex: 1,
                forceFullHZBUpdate: 0,
                dirty: [[0, 1]],
                expectSelected: true
            },
            {
                name: "an unallocated page never enters the HZB list",
                flags: 0,
                staticHZBArrayIndex: 0,
                forceFullHZBUpdate: 1,
                dirty: [],
                expectSelected: false
            }
        ];

        const runHZB = async (
            mode: "serial" | "normal",
            hzbCase: IHZBCase,
            options: { generateStats?: boolean; useSubgroups?: boolean; pool?: number } = {}
        ): Promise<void> => {
            assert.isNotNull(context);
            const scenario = createFlagScenario({
                seed: 601,
                maxPhysicalPages: options.pool ?? 16
            });
            seedMetaEntries(scenario, [
                {
                    physicalPageIndex: 0,
                    flags: hzbCase.flags,
                    virtualShadowMapId: VSM_ID,
                    mipLevel: 0,
                    pageAddressX: 0,
                    pageAddressY: 0
                }
            ]);
            for (const [slice, value] of hzbCase.dirty) {
                seedDirtyPageFlag(scenario, 0, slice, value);
            }
            const { buffers, uniforms } = createFlagGpuSide(scenario);
            const kernels = createSelectPagesForHZBAndUpdateDirtyFlagsKernels(buffers, uniforms, {
                generateStats: options.generateStats === true,
                useSubgroups: options.useSubgroups
            });
            kernels.staticHZBArrayIndex.value = hzbCase.staticHZBArrayIndex;
            kernels.forceFullHZBUpdate.value = hzbCase.forceFullHZBUpdate;
            scenario.state.staticHZBArrayIndex = hzbCase.staticHZBArrayIndex;
            scenario.state.pass.bForceFullHZBUpdate = hzbCase.forceFullHZBUpdate;
            try {
                selectPagesForHZBAndUpdateDirtyFlags(scenario.state);
                await runKernel(
                    context!,
                    mode === "serial" ? kernels.serial : kernels.normal,
                    `${mode} select pages for HZB`
                );
                assertGpuBufferExact(
                    await readBuffer(buffers, "pageMeta"),
                    scenario.state.physicalPageMetaData,
                    `${mode} meta`
                );
                assertGpuBufferExact(
                    await readBuffer(buffers, "dirtyPageFlags"),
                    scenario.state.dirtyPageFlags,
                    `${mode} dirty page flags`
                );
                assertGpuBufferExact(
                    await readBuffer(buffers, "hzbArgs"),
                    scenario.state.pagesForHZBIndirectArgs,
                    `${mode} HZB indirect args`
                );
                const selectCount = scenario.state.pagesForHZBIndirectArgs[0];
                assert.equal(selectCount % VSM_GPU_TILES_PER_PAGE_1D, 0);
                // Lock the selection branch itself: a case that is expected to select must emit
                // exactly one page (16 tile groups), a skipped case must emit none.
                assert.equal(
                    selectCount > 0,
                    hzbCase.expectSelected,
                    `${mode} ${hzbCase.name}: selected`
                );
                if (hzbCase.expectSelected) {
                    assert.equal(selectCount, VSM_GPU_TILES_PER_PAGE_1D);
                }
                emitTslEvidence(
                    "hzb-coverage",
                    `HZB_SELECTED ${mode} ${hzbCase.name} ${selectCount}`
                );
                assertSelectedListPrefix(
                    await readBuffer(buffers, "pagesForHZB"),
                    scenario.state.physicalPagesForHZB,
                    selectCount >>> VSM_GPU_LOG2_TILES_PER_PAGE_1D,
                    `${mode} pagesForHZB`
                );
                if (options.generateStats === true) {
                    // A9: the whole stats buffer, including the port-only guard slots.
                    assertGpuBufferExact(
                        await readBuffer(buffers, "stats"),
                        expectedStatsBuffer(buffers.layout, scenario.state.stats),
                        `${mode} stats`
                    );
                }
                context!.errors.assertNone(`${mode} SelectPagesForHZB`);
            } finally {
                buffers.dispose();
            }
        };

        for (const hzbCase of hzbCases) {
            for (const mode of ["serial", "normal"] as const) {
                it(`${mode}: ${hzbCase.name}`, async () => {
                    assert.isNotNull(context);
                    await runHZB(mode, hzbCase);
                });
            }
        }

        it("normal: stats and the per-lane fallback agree with the twin", async function () {
            if (!hasFourStorageBindings()) this.skip();
            assert.isNotNull(context);
            await runHZB("normal", hzbCases[0], { generateStats: true });
            await runHZB("normal", hzbCases[0], { useSubgroups: false });
        });

        it("normal: a 260-page pool spans two groups", async () => {
            assert.isNotNull(context);
            await runHZB("normal", hzbCases[0], { pool: 260 });
        });
    });

    // -----------------------------------------------------------------------------------------
    // Full chain: buildPageAllocations (list + flag kernels), PostRender and UpdateHZB
    // -----------------------------------------------------------------------------------------
    describe("page flag chain", () => {
        interface IChainFrame {
            sceneFrameNumber: number;
            /** Pages requested this frame (mip, pageX, pageY) of VSM_ID. */
            requests: Array<[number, number, number]>;
            pageAddressOffset?: [number, number];
            /** Invalidation bits seeded into PrevPageRequestFlags at old page addresses. */
            invalidations?: Array<[number, number, number, number]>;
            /** Dirty slices seeded as if the shadow pass had written these pages. */
            dirtyWrites?: Array<[number, number]>;
        }

        const FRAMES: IChainFrame[] = [
            {
                sceneFrameNumber: 0,
                requests: [
                    [0, 0, 0],
                    [0, 1, 0],
                    [0, 2, 0],
                    [0, 3, 0]
                ]
            },
            {
                sceneFrameNumber: 1,
                requests: [
                    [0, 0, 0],
                    [0, 1, 0],
                    [0, 2, 0],
                    [0, 4, 0]
                ],
                dirtyWrites: [[0, 0]]
            },
            {
                sceneFrameNumber: 4,
                requests: [
                    [0, 0, 0],
                    [0, 1, 0],
                    [0, 2, 0],
                    [0, 3, 0]
                ],
                dirtyWrites: [[1, 1]]
            },
            {
                sceneFrameNumber: 5,
                requests: [
                    [0, 0, 0],
                    [0, 1, 0],
                    [0, 2, 0],
                    [0, 3, 0]
                ],
                invalidations: [[0, 0, 0, VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC]]
            },
            {
                sceneFrameNumber: 6,
                requests: [
                    [0, 1, 0],
                    [0, 2, 0],
                    [0, 3, 0],
                    [0, 4, 0]
                ],
                pageAddressOffset: [1, 0],
                invalidations: [[0, 0, 0, VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC]],
                dirtyWrites: [[0, 0]]
            }
        ];

        /**
         * The pool has exactly as many pages as the frame requests, so every page is allocated and
         * cleared every frame. The pool contents are therefore deterministic in both dispatches
         * (the physical page <-> virtual page pairing may still differ).
         */
        const chainMaxPhysicalPages = 4;

        async function runChain(mode: "serial" | "normal"): Promise<void> {
            assert.isNotNull(context);
            const scenario = createFlagScenario({
                seed: 701,
                maxPhysicalPages: chainMaxPhysicalPages,
                numFullShadowMaps: 1
            });
            seedProjection(scenario, VSM_ID, {
                lightType: 0,
                minMipLevel: 0,
                clipmapLevel: 0,
                clipmapLevelCountRemaining: 1
            });
            const { buffers, uniforms } = createFlagGpuSide(scenario, true);
            seedPagePoolJunk(scenario, buffers);

            const numPageRects = VSM_MAX_MIP_LEVELS;
            const initKernels = createInitPageRectBoundsKernels(buffers, uniforms, numPageRects);
            const updateAddressKernels = createUpdatePhysicalPageAddressesKernels(
                buffers,
                uniforms,
                { hasCacheData: true }
            );
            const updatePagesKernels = [
                createUpdatePhysicalPagesKernels(buffers, uniforms, {
                    hasCacheData: false,
                    generateStats: true
                }),
                createUpdatePhysicalPagesKernels(buffers, uniforms, {
                    hasCacheData: true,
                    generateStats: true
                })
            ];
            const packKernels = createPackAvailablePagesKernels(buffers, uniforms, {
                numThreadsPerGroup: VSM_PACK_AVAILABLE_PAGES_NUM_THREADS
            });
            const appendKernels = createAppendPhysicalPageListsKernels(buffers, uniforms);
            const allocateKernels = createAllocateNewPageMappingsKernels(buffers, uniforms, {
                useThreadPerId: false,
                generateStats: true
            });
            const allocateBuilder = new VirtualShadowMapPerPageBinBuilder();
            allocateBuilder.add(VSM_ID, 0);
            const allocatePerPage = allocateBuilder.build();
            buffers.seed("vsmIds", new Uint32Array(allocatePerPage.ids));
            const allocatePass = allocatePerPage.passes[0];
            const generateKernels = createGenerateHierarchicalPageFlagsKernels(buffers, uniforms);
            const propagateKernels = createPropagateMappedMipsKernels(buffers, uniforms, {
                useThreadPerId: false
            });
            const propagateBuilder = new VirtualShadowMapPerPageBinBuilder();
            propagateBuilder.add(VSM_ID, 0);
            const propagatePerPage = propagateBuilder.build();
            const propagatePass = propagatePerPage.passes[0];
            const selectKernels = createSelectPagesToInitializeKernels(buffers, uniforms, {
                generateStats: true
            });
            const initializeKernels = createInitializePhysicalPagesKernels(buffers, uniforms);
            const updateDirtyKernels = createUpdateAndClearDirtyFlagsKernels(buffers, uniforms);
            const selectHZBKernels = createSelectPagesForHZBAndUpdateDirtyFlagsKernels(
                buffers,
                uniforms,
                { generateStats: true }
            );

            /** Clears the per-frame targets (BeginMarkPages + the fresh selection buffers). */
            const beginFrame = () => {
                const pageTable = new Uint32Array(scenario.layout.pageTableElementCount);
                const pageFlags = new Uint32Array(scenario.layout.pageFlagsArenaElementCount);
                const requestFlags = new Uint32Array(scenario.layout.pageRequestFlagsElementCount);
                scenario.state.pageTable.set(pageTable);
                scenario.state.pageFlags.fill(0);
                for (const mip of scenario.state.pageFlagMips) mip.data.fill(0);
                scenario.state.pageRequestFlags.set(requestFlags);
                buffers.seed("pageTable", pageTable);
                buffers.seed("pageFlags", pageFlags);
                buffers.seed("pageRequestFlags", requestFlags);
                // UE allocates the indirect args and the selection buffers fresh every frame and
                // clears the args; both sides start each frame from the same cleared/junk state
                // (the twin's arrays are persistent, so the orchestrator resets them here).
                const initArgs = new Uint32Array([0, 1, 1]);
                scenario.state.initializePagesIndirectArgs.set(initArgs);
                buffers.seed("initArgs", initArgs);
                const hzbArgs = new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0]);
                scenario.state.pagesForHZBIndirectArgs.set(hzbArgs);
                buffers.seed("hzbArgs", hzbArgs);
                const count = scenario.layout.pagesToInitElementCount;
                const pagesToInit = new Int32Array(count);
                const pagesForHZB = new Int32Array(count);
                for (let i = 0; i < count; ++i) {
                    pagesToInit[i] = 0x5a5a0000 + i;
                    pagesForHZB[i] = 0x3c3c0000 + i;
                }
                scenario.state.physicalPagesToInitialize.set(pagesToInit);
                scenario.state.physicalPagesForHZB.set(pagesForHZB);
                buffers.seed("pagesToInit", pagesToInit);
                buffers.seed("pagesForHZB", pagesForHZB);
                // Simulate the shadow pass writing every physical page of the last frame: every
                // page gets its own junk pattern again, so the clear pass has work to do.
                seedPagePoolJunk(scenario, buffers);
            };

            const markRequests = (frame: IChainFrame) => {
                const requestFlags = new Uint32Array(scenario.layout.pageRequestFlagsElementCount);
                scenario.gpuSeeds.set("pageRequestFlags", requestFlags);
                scenario.state.pageRequestFlags.set(requestFlags);
                for (const [mip, pageX, pageY] of frame.requests) {
                    const texel = pageTexel(scenario, VSM_ID, mip, pageX, pageY);
                    const index = texel[1] * scenario.layout.pageTableWidth + texel[0];
                    scenario.state.pageRequestFlags[index] = PRIMARY_DETAIL_REQUEST;
                    requestFlags[index] = PRIMARY_DETAIL_REQUEST;
                }
                buffers.seed("pageRequestFlags", requestFlags);
            };

            const seedDirtyWrites = (frame: IChainFrame) => {
                const dirty = new Uint32Array(scenario.layout.dirtyPageFlagsElementCount);
                for (const [slice, value] of frame.dirtyWrites ?? []) {
                    // Simulate a depth write to every page in the dynamic slice.
                    for (let page = 0; page < chainMaxPhysicalPages; ++page) {
                        dirty[page + slice * chainMaxPhysicalPages] = value;
                    }
                }
                scenario.state.dirtyPageFlags.set(dirty);
                buffers.seed("dirtyPageFlags", dirty);
            };

            const seedPreviousFrame = (frameIndex: number) => {
                if (frameIndex === 0) return;
                const frame = FRAMES[frameIndex];
                const prevFlags = new Uint32Array(scenario.state.pageRequestFlags);
                for (const [mip, x, y, flags] of frame.invalidations ?? []) {
                    const texel = pageTexel(scenario, VSM_ID, mip, x, y);
                    prevFlags[texel[1] * scenario.layout.pageTableWidth + texel[0]] |= flags;
                }
                scenario.state.prevPageRequestFlags = prevFlags;
                buffers.seed("prevPageRequestFlags", prevFlags);
                // Each side continues from *its own* previous physical page lists, exactly like UE
                // (the lists carry physical page identity, so sharing one side's list while the
                // other has a different allocation pairing makes cache hit/miss diverge). The
                // twin snapshots its own lists here; the GPU's PrevPhysicalPageLists was seeded
                // from its own readback at the end of the previous frame (see `compare`).
                scenario.state.snapshotListsToPrevious();
                const offset = frame.pageAddressOffset ?? [0, 0];
                const nextMap = new Uint32Array(scenario.layout.nextMapElementCount);
                const nextBase = VSM_ID * 4;
                nextMap[nextBase] = VSM_NEXT_FLAG_KEEP_PAGE;
                nextMap[nextBase + 1] = VSM_ID;
                nextMap[nextBase + 2] = offset[0] >>> 0;
                nextMap[nextBase + 3] = offset[1] >>> 0;
                buffers.seed("nextMap", nextMap);
                scenario.state.nextVirtualShadowMapData = Array.from(
                    { length: VSM_ID + 1 },
                    () => ({ flags: 0, nextVirtualShadowMapId: 0, pageAddressOffset: [0, 0] })
                );
                scenario.state.nextVirtualShadowMapData[VSM_ID] = {
                    flags: VSM_NEXT_FLAG_KEEP_PAGE,
                    nextVirtualShadowMapId: VSM_ID,
                    pageAddressOffset: [offset[0], offset[1]]
                };
                updateAddressKernels.nextVirtualShadowMapDataCount.value = VSM_ID + 1;
            };

            const append = async (emptyToAvailable: boolean) => {
                const runPass = async (counts: boolean) => {
                    appendKernels.bAppendEmptyToAvailable.value = emptyToAvailable ? 1 : 0;
                    appendKernels.bUpdateCounts.value = counts ? 1 : 0;
                    appendPhysicalPageLists(scenario.state, emptyToAvailable, counts);
                    await runKernel(
                        context!,
                        {
                            kernel: appendKernels.normal.kernel,
                            dispatch: getAppendPhysicalPageListsDispatch(
                                counts ? "counts" : "copy",
                                scenario.layout.maxPhysicalPages
                            )
                        },
                        `chain append ${emptyToAvailable ? "E->A" : "A->R"} ${counts}`
                    );
                };
                await runPass(false);
                await runPass(true);
            };

            const compare = async (label: string, frameIndex: number): Promise<void> => {
                const meta = await readBuffer(buffers, "pageMeta");
                const pageTable = await readBuffer(buffers, "pageTable");
                const pageFlags = await readBuffer(buffers, "pageFlags");
                const pageListsOut = await readBuffer(buffers, "pageLists");
                const dirty = await readBuffer(buffers, "dirtyPageFlags");
                const allocatedBounds = await readBuffer(buffers, "allocatedPageRectBounds");
                const uncachedBounds = await readBuffer(buffers, "uncachedPageRectBounds");
                const initArgs = await readBuffer(buffers, "initArgs");
                const hzbArgs = await readBuffer(buffers, "hzbArgs");
                const pagesToInit = await readBuffer(buffers, "pagesToInit");
                const pagesForHZB = await readBuffer(buffers, "pagesForHZB");
                const pool = await readBuffer(buffers, "pagePool");
                assertGpuBufferExact(
                    allocatedBounds,
                    scenario.state.allocatedPageRectBounds,
                    `${label} allocated rect bounds`
                );
                assertGpuBufferExact(
                    uncachedBounds,
                    scenario.state.uncachedPageRectBounds,
                    `${label} uncached rect bounds`
                );
                assertGpuBufferExact(dirty, scenario.state.dirtyPageFlags, `${label} dirty flags`);
                assertGpuBufferExact(
                    initArgs,
                    scenario.state.initializePagesIndirectArgs,
                    `${label} init args`
                );
                assertGpuBufferExact(
                    hzbArgs,
                    scenario.state.pagesForHZBIndirectArgs,
                    `${label} HZB args`
                );
                assertGpuBufferExact(
                    pageFlags,
                    packTwinPageFlagsArena(scenario),
                    `${label} page flags`
                );
                // A9: compare the whole stats buffer every frame (all chain kernels that
                // increment stats run the stats-on permutation, so the twin's counters and the
                // GPU counters must agree exactly, diagnostic/guard slots included).
                assertGpuBufferExact(
                    await readBuffer(buffers, "stats"),
                    expectedStatsBuffer(buffers.layout, scenario.state.stats),
                    `${label} stats`
                );
                const initCount = scenario.state.initializePagesIndirectArgs[0];
                // When the normal initialize dispatch emits zero groups it is never submitted, so
                // the per-frame pool re-seed has not been uploaded and a GPU readback would return
                // the previous frame's contents. The CPU-side attribute array is the logical pool
                // in that case (same convention as the other zero-dispatch tests).
                const poolForCompare =
                    mode === "serial" || initCount > 0 ? pool : buffers.array("pagePool");
                const hzbCount = scenario.state.pagesForHZBIndirectArgs[0];
                const initSlots = initCount >>> VSM_GPU_LOG2_TILES_PER_PAGE_1D;
                const hzbSlots = hzbCount >>> VSM_GPU_LOG2_TILES_PER_PAGE_1D;
                const twinMetaArray = scenario.state.physicalPageMetaData;
                if (mode === "serial") {
                    // The serial chain is bit-exact, list order and physical page identity
                    // included.
                    assertGpuBufferExact(
                        pagesToInit,
                        scenario.state.physicalPagesToInitialize,
                        `${label} pagesToInit`
                    );
                    assertGpuBufferExact(
                        pagesForHZB,
                        scenario.state.physicalPagesForHZB,
                        `${label} pagesForHZB`
                    );
                } else {
                    // The allocated physical page <-> virtual page pairing is wave-order
                    // dependent, so the selected *physical* pages legitimately differ from the
                    // twin's. Reverse-map every entry through the metadata and compare the virtual
                    // pages instead: the set of (virtual page, static/dynamic) emissions is fixed
                    // by the per-page flags and independent of the pairing.
                    assert.deepEqual(
                        selectedVirtualKeyMultiset(pagesToInit, meta, scenario.layout, initSlots),
                        selectedVirtualKeyMultiset(
                            scenario.state.physicalPagesToInitialize,
                            twinMetaArray,
                            scenario.layout,
                            initSlots
                        ),
                        `${label} pagesToInit virtual pages`
                    );
                    assert.deepEqual(
                        selectedVirtualKeyMultiset(pagesForHZB, meta, scenario.layout, hzbSlots),
                        selectedVirtualKeyMultiset(
                            scenario.state.physicalPagesForHZB,
                            twinMetaArray,
                            scenario.layout,
                            hzbSlots
                        ),
                        `${label} pagesForHZB virtual pages`
                    );
                }

                if (mode === "serial") {
                    // Serial is bit-exact for every buffer, list order included.
                    assertGpuBufferExact(
                        meta,
                        scenario.state.physicalPageMetaData,
                        `${label} meta`
                    );
                    assertGpuBufferExact(
                        pageTable,
                        scenario.state.pageTable,
                        `${label} page table`
                    );
                    assertGpuBufferExact(
                        pageListsOut,
                        scenario.state.physicalPageLists,
                        `${label} page lists`
                    );
                    assertGpuBufferExact(
                        poolForCompare,
                        scenario.state.physicalPagePool!,
                        `${label} page pool`
                    );
                } else {
                    // Pool: the same virtual pages must have been fully cleared on both sides
                    // (the physical identity differs by pairing). Also catches partial clears.
                    const gpuClearedKeys = clearedVirtualKeyMultiset(
                        poolForCompare,
                        meta,
                        scenario.layout
                    );
                    const twinClearedKeys = clearedVirtualKeyMultiset(
                        scenario.state.physicalPagePool!,
                        twinMetaArray,
                        scenario.layout
                    );
                    assert.deepEqual(
                        gpuClearedKeys,
                        twinClearedKeys,
                        `${label} cleared virtual pages ` +
                            `gpuList=${JSON.stringify(
                                Array.from(pagesToInit.slice(0, initSlots))
                            )} ` +
                            `twinList=${JSON.stringify(
                                Array.from(
                                    scenario.state.physicalPagesToInitialize.slice(0, initSlots)
                                )
                            )} ` +
                            `gpuInitArgs=${initCount} twinInitArgs=${scenario.state.initializePagesIndirectArgs[0]}`
                    );
                    // Metadata: duplicate virtual keys would mean one virtual page is mapped by
                    // two physical pages; metaMapOf fails instead of silently collapsing them.
                    const gpuMeta = metaMapOf(meta, scenario.layout, `${label} GPU meta`);
                    const twinMeta = metaMapOf(
                        twinMetaArray,
                        scenario.layout,
                        `${label} twin meta`
                    );
                    assert.deepEqual(
                        Array.from(gpuMeta.keys()).sort(),
                        Array.from(twinMeta.keys()).sort(),
                        `${label} allocated virtual page set`
                    );
                    for (const [key, flags] of gpuMeta) {
                        assert.equal(flags, twinMeta.get(key), `${label} flags for ${key}`);
                    }
                    // Page table: the mapped virtual texel set and the secondary flags are
                    // pairing-independent; the physical page assignment is compared as a
                    // multiset plus injectivity (a bit-exact compare is impossible once the
                    // allocation pairing differs, which is exactly what the list kernels allow).
                    const gpuMapping = collectPageTableMapping(pageTable, scenario.layout);
                    const twinMapping = collectPageTableMapping(
                        scenario.state.pageTable,
                        scenario.layout
                    );
                    assert.deepEqual(
                        Array.from(gpuMapping.keys()).sort((a, b) => a - b),
                        Array.from(twinMapping.keys()).sort((a, b) => a - b),
                        `${label} mapped virtual page set`
                    );
                    const gpuPhysical = Array.from(
                        gpuMapping.values(),
                        value => value.physicalPageIndex
                    );
                    const twinPhysical = Array.from(
                        twinMapping.values(),
                        value => value.physicalPageIndex
                    );
                    assert.isTrue(
                        isSameMultiset(gpuPhysical, twinPhysical),
                        `${label} mapped physical page multiset`
                    );
                    assert.equal(
                        new Set(gpuPhysical).size,
                        gpuPhysical.length,
                        `${label} each physical page is used once`
                    );
                    for (const [index, entry] of gpuMapping) {
                        assert.equal(
                            entry.secondary,
                            twinMapping.get(index)!.secondary,
                            `${label} secondary flag at ${index}`
                        );
                    }
                    // Lists: each side's list holds its own physical page indices, so compare the
                    // virtual membership (count, INDEX_NONE count and the multiset of virtual
                    // pages) for all four lists.
                    for (const list of [
                        PHYSICAL_PAGE_LIST_LRU,
                        PHYSICAL_PAGE_LIST_AVAILABLE,
                        PHYSICAL_PAGE_LIST_EMPTY,
                        PHYSICAL_PAGE_LIST_REQUESTED
                    ]) {
                        const actual = listVirtualShape(pageListsOut, meta, scenario.layout, list);
                        const expected = listVirtualShape(
                            scenario.state.physicalPageLists,
                            twinMetaArray,
                            scenario.layout,
                            list
                        );
                        assert.equal(actual.count, expected.count, `${label} list ${list} count`);
                        assert.equal(
                            actual.empty,
                            expected.empty,
                            `${label} list ${list} INDEX_NONE entries`
                        );
                        assert.deepEqual(
                            actual.keys,
                            expected.keys,
                            `${label} list ${list} virtual pages`
                        );
                    }
                }
                // The GPU continues from its own lists next frame (UE ping-pong); capture them
                // after every assertion has passed.
                if (frameIndex < FRAMES.length - 1) {
                    buffers.seed("prevPageLists", await readBuffer(buffers, "pageLists"));
                }
                context!.errors.assertNone(label);
            };

            try {
                for (let frameIndex = 0; frameIndex < FRAMES.length; ++frameIndex) {
                    const frame = FRAMES[frameIndex];
                    beginFrame();
                    scenario.state.pass.sceneFrameNumber = frame.sceneFrameNumber;
                    scenario.state.pass.maxPageAgeSinceLastRequest = 2;
                    scenario.state.pass.bDynamicPageInvalidation = 1;
                    scenario.state.pass.bAllocateViaLRU = 1;
                    scenario.state.pass.deferredInvalidationBudget = -1;
                    scenario.state.pass.bUseClearedFlags = 1;
                    seedPreviousFrame(frameIndex);

                    initPageRectBounds(scenario.state, 0, numPageRects);
                    await runKernel(
                        context!,
                        mode === "serial" ? initKernels.serial : initKernels.normal,
                        `chain init frame ${frameIndex}`
                    );
                    markRequests(frame);

                    const hasCacheData = frameIndex > 0;
                    updatePhysicalPageAddresses(scenario.state, hasCacheData);
                    if (hasCacheData) {
                        await runKernel(
                            context!,
                            mode === "serial"
                                ? updateAddressKernels.serial
                                : updateAddressKernels.normal,
                            `chain addresses frame ${frameIndex}`
                        );
                    }
                    const updatePages = updatePagesKernels[hasCacheData ? 1 : 0];
                    updatePages.sceneFrameNumber.value = frame.sceneFrameNumber;
                    updatePages.maxPageAgeSinceLastRequest.value = 2;
                    updatePages.bDynamicPageInvalidation.value = 1;
                    updatePages.bAllocateViaLRU.value = 1;
                    updatePages.deferredInvalidationBudget.value = -1;
                    updatePhysicalPages(scenario.state, hasCacheData);
                    await runKernel(
                        context!,
                        mode === "serial" ? updatePages.serial : updatePages.normal,
                        `chain update pages frame ${frameIndex}`
                    );

                    packAvailablePages(scenario.state);
                    await runKernel(
                        context!,
                        mode === "serial" ? packKernels.serial : packKernels.normal,
                        `chain pack frame ${frameIndex}`
                    );
                    await append(true);

                    allocateNewPageMappingsForVirtualShadowMap(
                        scenario.state,
                        VirtualShadowMapHandle.MakeFromId(VSM_ID)
                    );
                    allocateKernels.sceneFrameNumber.value = frame.sceneFrameNumber;
                    if (mode === "serial") {
                        allocateKernels.serialVirtualShadowMapId.value = VSM_ID;
                        await runKernel(
                            context!,
                            allocateKernels.serial,
                            `chain allocate frame ${frameIndex}`
                        );
                    } else {
                        allocateKernels.setPerPagePass(allocatePass);
                        await runKernel(
                            context!,
                            {
                                kernel: allocateKernels.normal.kernel,
                                dispatch: allocatePass.dispatch
                            },
                            `chain allocate frame ${frameIndex}`
                        );
                    }

                    generateHierarchicalPageFlags(scenario.state);
                    await runKernel(
                        context!,
                        mode === "serial" ? generateKernels.serial : generateKernels.normal,
                        `chain generate frame ${frameIndex}`
                    );

                    propagateMappedMips(scenario.state, VirtualShadowMapHandle.MakeFromId(VSM_ID));
                    if (mode === "serial") {
                        propagateKernels.serialVirtualShadowMapId.value = VSM_ID;
                        await runKernel(
                            context!,
                            propagateKernels.serial,
                            `chain propagate frame ${frameIndex}`
                        );
                    } else {
                        propagateKernels.setPerPagePass(propagatePass);
                        await runKernel(
                            context!,
                            {
                                kernel: propagateKernels.normal.kernel,
                                dispatch: propagatePass.dispatch
                            },
                            `chain propagate frame ${frameIndex}`
                        );
                    }

                    selectPagesToInitialize(scenario.state);
                    await runKernel(
                        context!,
                        mode === "serial" ? selectKernels.serial : selectKernels.normal,
                        `chain select frame ${frameIndex}`
                    );

                    // InitializePhysicalPages: indirect dispatch in the normal mode (from the args
                    // the selection kernel just wrote), serial walk otherwise.
                    initializePhysicalPagesIndirect(scenario.state);
                    const initGroups = scenario.state.initializePagesIndirectArgs[0];
                    if (mode === "serial") {
                        initializeKernels.numGroups.value = initGroups;
                        await runKernel(
                            context!,
                            initializeKernels.serial,
                            `chain initialize frame ${frameIndex}`
                        );
                    } else if (initGroups > 0) {
                        const compute = context!.renderer as unknown as {
                            compute(node: unknown, dispatch: unknown): void;
                        };
                        const mark = context!.errors.mark();
                        compute.compute(
                            initializeKernels.normal.kernel,
                            buffers.attribute("initArgs")
                        );
                        await context!.device.queue.onSubmittedWorkDone();
                        assert.deepEqual(
                            context!.errors.since(mark),
                            [],
                            `chain initialize indirect frame ${frameIndex}`
                        );
                    }

                    await append(false);

                    // UE order (A5): the shadow rendering writes the dirty page flags, then
                    // UpdateHZB (SelectPagesForHZBAndUpdateDirtyFlags, VirtualShadowMapArray.cpp
                    // :4385 at the end of RenderVirtualShadowMapsNanite) runs, and only afterwards
                    // PostRender (UpdateAndClearDirtyFlagsCS, VirtualShadowMapArray.cpp:1934-1957,
                    // called from Shadows/ShadowSceneRenderer.cpp:780-794).
                    seedDirtyWrites(frame);
                    scenario.state.pass.bForceFullHZBUpdate = 0;
                    // A separate dynamic HZB slice makes the dirty dynamic pages selectable
                    // (HasSeparateDynamicHZB, .usf:1659).
                    scenario.state.staticHZBArrayIndex = 1;
                    selectHZBKernels.staticHZBArrayIndex.value = 1;
                    selectHZBKernels.forceFullHZBUpdate.value = 0;
                    selectPagesForHZBAndUpdateDirtyFlags(scenario.state);
                    await runKernel(
                        context!,
                        mode === "serial" ? selectHZBKernels.serial : selectHZBKernels.normal,
                        `chain select HZB frame ${frameIndex}`
                    );

                    // PostRender: UpdateAndClearDirtyFlags. The HZB selection already zeroed the
                    // six slices, exactly as in UE, so this call must be a no-op on them.
                    updateAndClearDirtyFlagsCS(scenario.state);
                    await runKernel(
                        context!,
                        mode === "serial" ? updateDirtyKernels.serial : updateDirtyKernels.normal,
                        `chain update dirty frame ${frameIndex}`
                    );

                    await compare(`chain frame ${frameIndex} (${mode})`, frameIndex);
                }
            } finally {
                buffers.dispose();
            }
        }

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: five frames (allocation, hit, ageing, invalidation, clipmap pan)`, async () => {
                assert.isNotNull(context);
                await runChain(mode);
            });
        }
    });
});
