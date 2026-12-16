/* Copyright (C) 2025 flywave.gl contributors */

/**
 * GPU ↔ CPU-twin differential tests for the list-based Virtual Shadow Map page management kernels
 * (phase 2, step T1a-2):
 *
 *   UpdatePhysicalPageAddresses  (.usf:154-222)
 *   UpdatePhysicalPages          (.usf:235-473)
 *   PackAvailablePages           (.usf:685-722)
 *   AllocateNewPageMappings      (.usf:475-541, :649-666, :671-679)
 *
 * Each kernel runs in two dispatches that share the UE statement body:
 *   - serial: dispatch (1,1,1), one thread walks the index space in the twin's order → the output
 *     has to match `reference/VirtualShadowMapPhysicalPageManagement.ts` bit for bit (list order
 *     included);
 *   - normal: the UE dispatch. Order-independent outputs (list multisets and counts, page table
 *     bijection, metadata multisets, stats, budget grants) are compared against the twin.
 *
 * The suite skips cleanly without a WebGPU adapter (default `--disable-gpu` karma stays green).
 */

import { assert } from "chai";
import { WebGPURenderer } from "three/webgpu";

import { VirtualShadowMapGpuBuffers } from "../../src/composing/vsm/gpu/VirtualShadowMapGpuBuffers";
import { type IVirtualShadowMapGpuLayout } from "../../src/composing/vsm/gpu/VirtualShadowMapGpuLayout";
import {
    createAllocateNewPageMappingsKernels,
    createPackAvailablePagesKernels,
    createUpdatePhysicalPageAddressesKernels,
    createUpdatePhysicalPagesKernels,
    getPackAvailablePagesDispatch,
    getUpdatePhysicalPageAddressesDispatch,
    getUpdatePhysicalPagesDispatch,
    VSM_PACK_AVAILABLE_PAGES_FALLBACK_THREADS,
    VSM_PACK_AVAILABLE_PAGES_NUM_THREADS
} from "../../src/composing/vsm/gpu/VirtualShadowMapPageListKernels";
import {
    type IVirtualShadowMapGpuKernel,
    createAppendPhysicalPageListsKernels,
    createInitPageRectBoundsKernels,
    createVirtualShadowMapGpuLayoutUniforms,
    getAppendPhysicalPageListsDispatch
} from "../../src/composing/vsm/gpu/VirtualShadowMapPageManagementKernels";
import { VirtualShadowMapPerPageBinBuilder } from "../../src/composing/vsm/gpu/VirtualShadowMapPerPageDispatch";
import { makeEmptyProjectionShaderData } from "../../src/composing/vsm/reference/VirtualShadowMapPageManagementState";
import {
    type Int2,
    calcPageOffset,
    shadowDecodePageTable,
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
    initPageRectBounds,
    packAvailablePages,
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
    VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED,
    VSM_EXTENDED_FLAG_FORCE_CACHED,
    VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC,
    VSM_EXTENDED_FLAG_INVALIDATE_STATIC,
    VSM_EXTENDED_FLAG_STATIC_INITIALIZED,
    VSM_FLAG_ALLOCATED,
    VSM_FLAG_DETAIL_GEOMETRY,
    VSM_FLAG_DYNAMIC_UNCACHED,
    VSM_FLAG_PRIMARY_REQUEST,
    VSM_FLAG_SECONDARY_REQUEST,
    VSM_FLAG_STATIC_UNCACHED,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_NEXT_FLAG_KEEP_PAGE,
    VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE,
    VSM_PROJ_FLAG_UNCACHED,
    VSM_PROJ_FLAG_UNREFERENCED,
    VSM_PROJ_FLAG_USE_RECEIVER_MASK
} from "../../src/composing/vsm/VirtualShadowMapDefinitions";
import { VirtualShadowMapHandle } from "../../src/composing/vsm/VirtualShadowMapPageAccess";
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

const VSM_ID = VSM_MAX_SINGLE_PAGE_SHADOW_MAPS; // 8192, first full VSM
const VSM_ID_B = VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 1;
/** Primary request with detail geometry (VirtualShadowMapPageMarking.ush:104). */
const PRIMARY_DETAIL_REQUEST =
    VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_PRIMARY_REQUEST;
/** Primary request without detail geometry (VirtualShadowMapPageMarking.ush:822). */
const PRIMARY_ONLY_REQUEST = VSM_FLAG_ALLOCATED | VSM_FLAG_PRIMARY_REQUEST;
/** Cached page metadata that matches the primary-detail aux flags. */
const CACHED_META_FLAGS =
    VSM_FLAG_ALLOCATED |
    (PRIMARY_DETAIL_REQUEST & (VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_PRIMARY_REQUEST));

/** One physical page metadata entry in a test scenario. */
interface IMetaEntry {
    physicalPageIndex: number;
    flags: number;
    lastRequestedSceneFrameNumber?: number;
    virtualShadowMapId: number;
    mipLevel: number;
    pageAddressX: number;
    pageAddressY: number;
}

/** One FNextVirtualShadowMapData entry. */
interface INextMapEntry {
    previousVirtualShadowMapId: number;
    flags: number;
    nextVirtualShadowMapId: number;
    pageAddressOffsetX: number;
    pageAddressOffsetY: number;
}

/** A GPU side plus the extra seeding the list kernels need. */
interface IPageListGpuSide {
    buffers: VirtualShadowMapGpuBuffers;
    uniforms: ReturnType<typeof createVirtualShadowMapGpuLayoutUniforms>;
}

/** Creates the GPU buffers for a scenario (after the test has adjusted `gpuSeeds`). */
function createGpuSide(
    scenario: IVirtualShadowMapPageScenario,
    numSinglePageShadowMaps = 0
): IPageListGpuSide {
    const buffers = new VirtualShadowMapGpuBuffers(scenario.layout);
    seedVirtualShadowMapGpuBuffers(buffers, scenario);
    const uniforms = createVirtualShadowMapGpuLayoutUniforms(scenario.layout);
    uniforms.numSinglePageShadowMaps.value = numSinglePageShadowMaps;
    return { buffers, uniforms };
}

/** A fresh scenario with deterministic zeroed page-management buffers. */
function createPageListScenario(options: {
    seed: number;
    maxPhysicalPages?: number;
    numFullShadowMaps?: number;
    numSinglePageShadowMaps?: number;
    pageTableEntriesPerRow?: number;
    projectionMinMipLevels?: number[];
    projectionLightTypes?: number[];
}): IVirtualShadowMapPageScenario {
    const scenario = createVirtualShadowMapPageScenario({
        seed: options.seed,
        maxPhysicalPages: options.maxPhysicalPages ?? 16,
        numFullShadowMaps: options.numFullShadowMaps ?? 1,
        numSinglePageShadowMaps: options.numSinglePageShadowMaps ?? 0,
        pageTableEntriesPerRow: options.pageTableEntriesPerRow ?? 1,
        projectionMinMipLevels: options.projectionMinMipLevels,
        projectionLightTypes: options.projectionLightTypes
    });
    resetPageMeta(scenario);
    resetNextMap(scenario, 0);
    resetPrevPageRequestFlags(scenario);
    resetPageRequestFlags(scenario);
    resetStats(scenario);
    resetDirtyPageFlags(scenario);
    return scenario;
}

/** Zeroes the physical page metadata on both sides. */
function resetPageMeta(scenario: IVirtualShadowMapPageScenario): void {
    const meta = new Uint32Array(scenario.layout.pageMetaElementCount);
    scenario.state.physicalPageMetaData.set(meta);
    scenario.gpuSeeds.set("pageMeta", meta);
}

/** Writes one metadata entry into the scenario's seed arrays and the twin. */
function setMetaEntry(scenario: IVirtualShadowMapPageScenario, entry: IMetaEntry): void {
    const meta = scenario.gpuSeeds.get("pageMeta") as Uint32Array;
    const base = entry.physicalPageIndex * scenario.layout.pageMetaStride;
    meta[base + VSM_PPM_FLAGS] = entry.flags >>> 0;
    meta[base + VSM_PPM_LAST_REQUESTED_SCENE_FRAME_NUMBER] =
        (entry.lastRequestedSceneFrameNumber ?? 0) >>> 0;
    meta[base + VSM_PPM_VIRTUAL_SHADOW_MAP_ID] = entry.virtualShadowMapId >>> 0;
    meta[base + VSM_PPM_MIP_LEVEL] = entry.mipLevel >>> 0;
    meta[base + VSM_PPM_PAGE_ADDRESS_X] = entry.pageAddressX >>> 0;
    meta[base + VSM_PPM_PAGE_ADDRESS_Y] = entry.pageAddressY >>> 0;
    scenario.state.physicalPageMetaData.set(meta);
}

/** Rewrites the NextVirtualShadowMapData buffer and the twin's sparse array. */
function setNextMap(scenario: IVirtualShadowMapPageScenario, entries: INextMapEntry[]): void {
    let count = 0;
    for (const entry of entries) {
        count = Math.max(count, entry.previousVirtualShadowMapId + 1);
    }
    resetNextMap(scenario, count);
    const nextMap = scenario.gpuSeeds.get("nextMap") as Uint32Array;
    for (const entry of entries) {
        const base = entry.previousVirtualShadowMapId * 4;
        nextMap[base + 0] = entry.flags >>> 0;
        nextMap[base + 1] = entry.nextVirtualShadowMapId >>> 0;
        nextMap[base + 2] = entry.pageAddressOffsetX >>> 0;
        nextMap[base + 3] = entry.pageAddressOffsetY >>> 0;
        scenario.state.nextVirtualShadowMapData[entry.previousVirtualShadowMapId] = {
            flags: entry.flags,
            nextVirtualShadowMapId: entry.nextVirtualShadowMapId,
            pageAddressOffset: [entry.pageAddressOffsetX, entry.pageAddressOffsetY]
        };
    }
}

/** Resets the NextVirtualShadowMapData buffer to `count` zero entries. */
function resetNextMap(scenario: IVirtualShadowMapPageScenario, count: number): void {
    const nextMap = new Uint32Array(scenario.layout.nextMapElementCount);
    scenario.gpuSeeds.set("nextMap", nextMap);
    scenario.state.nextVirtualShadowMapData = Array.from({ length: count }, () => ({
        flags: 0,
        nextVirtualShadowMapId: 0,
        pageAddressOffset: [0, 0] as [number, number]
    }));
}

/** Resets PrevPageRequestFlags (used by the cache permutation). */
function resetPrevPageRequestFlags(scenario: IVirtualShadowMapPageScenario): void {
    const flags = new Uint32Array(scenario.layout.pageRequestFlagsElementCount);
    scenario.state.prevPageRequestFlags = flags;
    scenario.gpuSeeds.set("prevPageRequestFlags", flags);
}

/** Resets the live PageRequestFlags buffer. */
function resetPageRequestFlags(scenario: IVirtualShadowMapPageScenario): void {
    const flags = new Uint32Array(scenario.layout.pageRequestFlagsElementCount);
    scenario.state.pageRequestFlags.set(flags);
    scenario.gpuSeeds.set("pageRequestFlags", flags);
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

/** Sets one page table / page flags texel through the twin layout. */
function setPageTableTexel(
    scenario: IVirtualShadowMapPageScenario,
    texel: Int2,
    pageTableValue: number,
    pageFlagsValue: number
): void {
    const layout = scenario.layout.pageManagement;
    const index = texel[1] * layout.pageTableWidth + texel[0];
    const pageTable = scenario.gpuSeeds.get("pageTable") as Uint32Array;
    const pageFlags = scenario.gpuSeeds.get("pageFlags") as Uint32Array;
    pageTable[index] = pageTableValue >>> 0;
    pageFlags[index] = pageFlagsValue >>> 0;
    scenario.state.pageTable.set(pageTable);
    // The GPU page flags buffer is the whole mip arena; the twin keeps the base level separately.
    scenario.state.pageFlags.set(pageFlags.subarray(0, scenario.state.pageFlags.length));
}

/** Sets one request flag texel (the live buffer). */
function setRequestFlag(scenario: IVirtualShadowMapPageScenario, texel: Int2, value: number): void {
    const layout = scenario.layout.pageManagement;
    const index = texel[1] * layout.pageTableWidth + texel[0];
    const flags = scenario.gpuSeeds.get("pageRequestFlags") as Uint32Array;
    flags[index] = value >>> 0;
    scenario.state.pageRequestFlags.set(flags);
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

/** Requests one virtual page through the live PageRequestFlags buffer. */
function requestPage(
    scenario: IVirtualShadowMapPageScenario,
    virtualShadowMapId: number,
    mipLevel: number,
    pageAddressX: number,
    pageAddressY: number,
    flags = PRIMARY_DETAIL_REQUEST
): void {
    setRequestFlag(
        scenario,
        pageTexel(scenario, virtualShadowMapId, mipLevel, pageAddressX, pageAddressY),
        flags
    );
}

/** Sets one previous request flag texel (the cache-permutation source). */
function setPrevRequestFlag(
    scenario: IVirtualShadowMapPageScenario,
    texel: Int2,
    value: number
): void {
    const layout = scenario.layout.pageManagement;
    const index = texel[1] * layout.pageTableWidth + texel[0];
    const flags = scenario.gpuSeeds.get("prevPageRequestFlags") as Uint32Array;
    flags[index] = value >>> 0;
    scenario.state.prevPageRequestFlags = flags;
}

/** Overwrites the physical page lists and the occasional count. */
function setPhysicalPageLists(
    scenario: IVirtualShadowMapPageScenario,
    fill: (list: number, index: number) => number,
    counts?: Partial<Record<number, number>>
): void {
    const lists = new Int32Array(scenario.layout.pageListsElementCount);
    const stride = scenario.layout.physicalPageListStride;
    const max = scenario.layout.maxPhysicalPages;
    for (let list = 0; list < 4; ++list) {
        const start = list * stride;
        for (let index = 0; index < max; ++index) {
            lists[start + index] = fill(list, index);
        }
        lists[start + max] = counts?.[list] ?? 0;
    }
    scenario.state.physicalPageLists.set(lists);
    scenario.gpuSeeds.set("pageLists", lists);
}

/** A previous frame list array whose REQUESTED list is a full permutation 0..Max-1. */
function createPreviousLists(
    scenario: IVirtualShadowMapPageScenario,
    permutation: number[]
): Int32Array {
    const lists = new Int32Array(scenario.layout.pageListsElementCount);
    const stride = scenario.layout.physicalPageListStride;
    const start = PHYSICAL_PAGE_LIST_REQUESTED * stride;
    for (let index = 0; index < permutation.length; ++index) {
        lists[start + index] = permutation[index];
    }
    lists[start + scenario.layout.maxPhysicalPages] = permutation.length;
    return lists;
}

/** Copies the previous frame's lists (the C++ ping-pong). */
function setPreviousLists(scenario: IVirtualShadowMapPageScenario, lists: Int32Array): void {
    scenario.state.prevPhysicalPageLists.set(lists);
    scenario.gpuSeeds.set("prevPageLists", new Int32Array(lists));
}

/** Sets the projection flags of one VSM entry. */
function setProjectionFlags(
    scenario: IVirtualShadowMapPageScenario,
    virtualShadowMapId: number,
    flags: number
): void {
    const data = scenario.projection.get(virtualShadowMapId) ?? makeEmptyProjectionShaderData();
    data.Flags = flags >>> 0;
    scenario.projection.set(virtualShadowMapId, data);
    scenario.state.setProjectionData(virtualShadowMapId, data);
}

/** Reads one physical page list (items and count) out of a typed array. */
function readList(
    values: Int32Array | Uint32Array,
    layout: IVirtualShadowMapGpuLayout,
    list: number
): { items: number[]; count: number } {
    const stride = layout.physicalPageListStride;
    const start = list * stride;
    return {
        items: Array.from(values.slice(start, start + layout.maxPhysicalPages)),
        count: values[start + layout.maxPhysicalPages]
    };
}

/** Why a GPU list and the twin's list differ (empty when they match as a multiset). */
function listMismatch(
    actual: Int32Array | Uint32Array,
    expected: Int32Array | Uint32Array,
    layout: IVirtualShadowMapGpuLayout,
    list: number
): string | null {
    const a = readList(actual, layout, list);
    const e = readList(expected, layout, list);
    if (a.count !== e.count) return `count ${a.count} != ${e.count}`;
    if (!isSameMultiset(a.items, e.items)) return `items differ: ${a.items} vs ${e.items}`;
    return null;
}

/**
 * Asserts that one physical page list is bit-exact. The LRU list is written by each lane at its own
 * index (.usf:472) and is therefore deterministic even in the parallel dispatch; AVAILABLE is
 * produced by the deterministic prefix sum. Only EMPTY / REQUESTED are wave-order dependent.
 */
function assertListExact(
    actual: Int32Array | Uint32Array,
    expected: Int32Array | Uint32Array,
    layout: IVirtualShadowMapGpuLayout,
    list: number,
    label: string
): void {
    const a = readList(actual, layout, list);
    const e = readList(expected, layout, list);
    assert.deepEqual(a.items, e.items, `${label} items`);
    assert.equal(a.count, e.count, `${label} count`);
}

/** Multiset of the physical page flags words (counts are what matter for a budget grant). */
function metaFlagsMultiset(buffer: Int32Array | Uint32Array, stride: number, pages: number) {
    const flags: number[] = [];
    for (let ppi = 0; ppi < pages; ++ppi) flags.push(buffer[ppi * stride + VSM_PPM_FLAGS] >>> 0);
    return flags.sort((a, b) => a - b);
}

/** Multiset of the page flag values at every mapped page table texel. */
function mappedPageFlagsMultiset(
    pageTable: Int32Array | Uint32Array,
    pageFlagsArena: Int32Array | Uint32Array,
    elementCount: number
) {
    const values: number[] = [];
    for (let index = 0; index < elementCount; ++index) {
        if (pageTable[index] >>> 0 !== 0) values.push(pageFlagsArena[index] >>> 0);
    }
    return values.sort((a, b) => a - b);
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
function compileKernelWgsl(kernel: IVirtualShadowMapGpuKernel, name: string): string {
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
        ): {
            compute: unknown;
            build(): void;
            computeShader: string;
        };
    };
    const builder = backend.createNodeBuilder(null, renderer);
    builder.compute = kernel.kernel;
    builder.build();
    const wgsl = builder.computeShader;
    emitTslEvidence(name, wgsl);
    return wgsl;
}

/** Collects the page table mapping (virtual texel -> physical page index). */
function collectPageTableMapping(
    table: Uint32Array | Int32Array,
    layout: IVirtualShadowMapGpuLayout
): Map<number, { physicalPageIndex: number; secondary: boolean }> {
    const result = new Map<number, { physicalPageIndex: number; secondary: boolean }>();
    for (let index = 0; index < table.length; ++index) {
        const value = table[index] >>> 0;
        if (value === 0) continue;
        const decoded = shadowDecodePageTable(value);
        if (!decoded.anyLODValid) continue;
        const physicalPageIndex = vsmPhysicalPageAddressToIndex(
            layout.pageManagement,
            decoded.physicalAddress
        );
        result.set(index, {
            physicalPageIndex,
            secondary: decoded.isSecondaryRequest
        });
    }
    return result;
}

/** Virtual-page key of a metadata entry (stride from the GPU layout, not a literal). */
function metaVirtualKey(
    meta: Uint32Array | Int32Array,
    physicalPageIndex: number,
    stride: number
): string {
    return readMetaVirtualPage(meta, physicalPageIndex, stride).join("/");
}

/** `(VirtualShadowMapId, MipLevel, PageAddressX, PageAddressY)` of one metadata entry. */
function readMetaVirtualPage(
    meta: Uint32Array | Int32Array,
    physicalPageIndex: number,
    stride: number
): [number, number, number, number] {
    const base = physicalPageIndex * stride;
    return [
        meta[base + VSM_PPM_VIRTUAL_SHADOW_MAP_ID],
        meta[base + VSM_PPM_MIP_LEVEL],
        meta[base + VSM_PPM_PAGE_ADDRESS_X],
        meta[base + VSM_PPM_PAGE_ADDRESS_Y]
    ];
}

// ---------------------------------------------------------------------------------------------
// CPU-only structural tests
// ---------------------------------------------------------------------------------------------
describe("VSM page list kernels: structure (no GPU)", () => {
    it("derives the UE dispatches", () => {
        assert.deepEqual(getUpdatePhysicalPageAddressesDispatch(0), [0, 1, 1]);
        assert.deepEqual(getUpdatePhysicalPageAddressesDispatch(1), [1, 1, 1]);
        assert.deepEqual(getUpdatePhysicalPageAddressesDispatch(256), [1, 1, 1]);
        assert.deepEqual(getUpdatePhysicalPageAddressesDispatch(257), [2, 1, 1]);
        assert.deepEqual(getUpdatePhysicalPagesDispatch(512), [2, 1, 1]);
        assert.deepEqual(getPackAvailablePagesDispatch(), [1, 1, 1]);
    });

    it("computes the PackAvailablePages rounds for 1024 and 256 x 4", () => {
        const scenario = createPageListScenario({ seed: 1, maxPhysicalPages: 16 });
        const { buffers, uniforms } = createGpuSide(scenario);
        try {
            const full = createPackAvailablePagesKernels(buffers, uniforms, {
                numThreadsPerGroup: VSM_PACK_AVAILABLE_PAGES_NUM_THREADS
            });
            assert.equal(full.roundsPerChunk, 1);
            assert.equal(full.rounds, 1);
            const fallback = createPackAvailablePagesKernels(buffers, uniforms, {
                numThreadsPerGroup: VSM_PACK_AVAILABLE_PAGES_FALLBACK_THREADS
            });
            assert.equal(fallback.roundsPerChunk, 4);
            assert.equal(fallback.rounds, 4);
            assert.throws(
                () =>
                    createPackAvailablePagesKernels(buffers, uniforms, { numThreadsPerGroup: 512 }),
                /supports 1024 or 256/
            );
        } finally {
            buffers.dispose();
        }
        const large = createPageListScenario({
            seed: 2,
            maxPhysicalPages: 1030,
            numFullShadowMaps: 1
        });
        const largeSide = createGpuSide(large);
        try {
            const full = createPackAvailablePagesKernels(largeSide.buffers, largeSide.uniforms, {
                numThreadsPerGroup: VSM_PACK_AVAILABLE_PAGES_NUM_THREADS
            });
            assert.equal(full.rounds, 2);
            const fallback = createPackAvailablePagesKernels(
                largeSide.buffers,
                largeSide.uniforms,
                { numThreadsPerGroup: VSM_PACK_AVAILABLE_PAGES_FALLBACK_THREADS }
            );
            assert.equal(fallback.rounds, 8);
        } finally {
            largeSide.buffers.dispose();
        }
    });

    it("keeps the two wave paths as different WGSL", () => {
        const scenario = createPageListScenario({ seed: 3, maxPhysicalPages: 16 });
        const { buffers, uniforms } = createGpuSide(scenario);
        const subgroup = createUpdatePhysicalPagesKernels(buffers, uniforms, {
            hasCacheData: false,
            generateStats: true,
            useSubgroups: true
        });
        const fallback = createUpdatePhysicalPagesKernels(buffers, uniforms, {
            hasCacheData: false,
            generateStats: true,
            useSubgroups: false
        });
        try {
            const cacheKernels = createUpdatePhysicalPageAddressesKernels(buffers, uniforms, {
                hasCacheData: true
            });
            compileKernelWgsl(cacheKernels.serial, "update-addresses-serial-cache");
            const cachedPages = createUpdatePhysicalPagesKernels(buffers, uniforms, {
                hasCacheData: true,
                generateStats: true
            });
            compileKernelWgsl(cachedPages.serial, "update-pages-serial-cache");
            const subgroupWgsl = compileKernelWgsl(subgroup.serial, "update-pages-serial-subgroup");
            const fallbackWgsl = compileKernelWgsl(fallback.serial, "update-pages-serial-fallback");
            assert.include(subgroupWgsl, "subgroupAdd");
            assert.notMatch(fallbackWgsl, /subgroup(Add|ExclusiveAdd|BroadcastFirst|Elect)\s*\(/);
            assert.notEqual(subgroupWgsl, fallbackWgsl);
            // The page list buffer is an atomic i32 array and item writes go through atomicStore.
            assert.match(subgroupWgsl, /array<\s*atomic<i32>\s*>/);
            assert.include(subgroupWgsl, "atomicStore");
        } finally {
            buffers.dispose();
        }
    });

    it("counts the storage bindings of every kernel variant", () => {
        const scenario = createPageListScenario({ seed: 5, maxPhysicalPages: 16 });
        const { buffers, uniforms } = createGpuSide(scenario);
        const storageBindings = (wgsl: string) => (wgsl.match(/var<storage/g) ?? []).length;
        try {
            const addressNoCache = createUpdatePhysicalPageAddressesKernels(buffers, uniforms, {
                hasCacheData: false
            });
            const addressCache = createUpdatePhysicalPageAddressesKernels(buffers, uniforms, {
                hasCacheData: true
            });
            const pagesNoStats = createUpdatePhysicalPagesKernels(buffers, uniforms, {
                hasCacheData: true,
                generateStats: false
            });
            const pagesStats = createUpdatePhysicalPagesKernels(buffers, uniforms, {
                hasCacheData: true,
                generateStats: true
            });
            const pack = createPackAvailablePagesKernels(buffers, uniforms, {
                numThreadsPerGroup: VSM_PACK_AVAILABLE_PAGES_NUM_THREADS
            });
            const allocateBin0 = createAllocateNewPageMappingsKernels(buffers, uniforms, {
                useThreadPerId: false,
                generateStats: true
            });
            const allocateBin0NoStats = createAllocateNewPageMappingsKernels(buffers, uniforms, {
                useThreadPerId: false,
                generateStats: false
            });
            const allocateBin3 = createAllocateNewPageMappingsKernels(buffers, uniforms, {
                useThreadPerId: true,
                generateStats: true
            });
            const counts = {
                addressNoCache: storageBindings(
                    compileKernelWgsl(addressNoCache.normal, "update-addresses-normal-nocache")
                ),
                addressCache: storageBindings(
                    compileKernelWgsl(addressCache.normal, "update-addresses-normal-cache")
                ),
                pagesNoStats: storageBindings(
                    compileKernelWgsl(pagesNoStats.normal, "update-pages-normal-nostats")
                ),
                pagesStats: storageBindings(
                    compileKernelWgsl(pagesStats.normal, "update-pages-normal-stats")
                ),
                pack: storageBindings(compileKernelWgsl(pack.normal, "pack-normal")),
                allocateBin0: storageBindings(
                    compileKernelWgsl(allocateBin0.normal, "allocate-normal-bin0")
                ),
                allocateBin0NoStats: storageBindings(
                    compileKernelWgsl(allocateBin0NoStats.normal, "allocate-normal-bin0-nostats")
                ),
                allocateBin3: storageBindings(
                    compileKernelWgsl(allocateBin3.normal, "allocate-normal-bin3")
                )
            };
            emitTslEvidence("binding-counts", `BINDING_COUNTS ${JSON.stringify(counts)}`);
            assert.deepEqual(counts, {
                addressNoCache: 1,
                addressCache: 3,
                pagesNoStats: 8,
                pagesStats: 9,
                pack: 1,
                allocateBin0: 8,
                allocateBin0NoStats: 7,
                allocateBin3: 8
            });
            // The production default is stats-off, so every kernel stays within the WebGPU
            // baseline of 8 storage buffers per stage.
            for (const count of [counts.pagesNoStats, counts.allocateBin0]) {
                assert.isAtMost(count, 8);
            }
        } finally {
            buffers.dispose();
        }
    });

    it("matches the literal UE page-flag mip geometry (independent of the GPU layout)", () => {
        // 2 full shadow maps + the reserved single-page block, 1 page table per atlas row:
        // 3 rows of 128x192 -> 128 x 576 texels. Mip h is (128 >> h) x (576 >> h) and the arena is
        // the base followed by the six OutPageFlagsMips levels (.usf:560-568).
        const scenario = createPageListScenario({
            seed: 7,
            maxPhysicalPages: 16,
            numFullShadowMaps: 2
        });
        const layout = scenario.layout;
        assert.equal(layout.pageTableWidth, 128);
        assert.equal(layout.pageTableHeight, 576);
        const literal = [
            { level: 0, width: 128, height: 576, offset: 0 },
            { level: 1, width: 64, height: 288, offset: 73728 },
            { level: 2, width: 32, height: 144, offset: 92160 },
            { level: 3, width: 16, height: 72, offset: 96768 },
            { level: 4, width: 8, height: 36, offset: 97920 },
            { level: 5, width: 4, height: 18, offset: 98208 },
            { level: 6, width: 2, height: 9, offset: 98280 }
        ];
        assert.deepEqual(
            layout.pageFlagsMips.map(mip => ({
                level: mip.level,
                width: mip.width,
                height: mip.height,
                offset: mip.offset
            })),
            literal
        );
        assert.equal(layout.pageFlagsArenaElementCount, 98298);

        // `packTwinPageFlagsArena` must place the twin's base/mips at those same literal offsets.
        scenario.state.pageFlags.fill(0);
        for (const mip of scenario.state.pageFlagMips) mip.data.fill(0);
        scenario.state.pageFlags[5] = 0x11111111;
        scenario.state.pageFlagMips[0].data[7] = 0x22222222;
        scenario.state.pageFlagMips[5].data[3] = 0x33333333;
        const arena = packTwinPageFlagsArena(scenario);
        assert.equal(arena[5], 0x11111111);
        assert.equal(arena[73728 + 7], 0x22222222);
        assert.equal(arena[98280 + 3], 0x33333333);
    });
});

// ---------------------------------------------------------------------------------------------
// GPU differential tests
// ---------------------------------------------------------------------------------------------
describe("VSM GPU page list kernels (UE 5.8.4)", function () {
    this.timeout(240000);

    let context: IVirtualShadowMapGpuTestContext | null = null;

    before(async function () {
        this.timeout(120000);
        context = await createVirtualShadowMapGpuTestContext();
        if (context === null) this.skip();
    });

    after(() => {
        disposeVirtualShadowMapGpuTestContext(context);
        context = null;
    });

    /**
     * The stats permutation needs 9 storage bindings (8 without). The test harness requests
     * `min(adapter, 10)` normally, but can be forced to 8 by a karma-only client script; the
     * stats-on cases skip cleanly in that configuration.
     */
    const hasNineStorageBindings = (): boolean =>
        (context?.device.limits.maxStorageBuffersPerShaderStage ?? 0) >= 9;

    describe("UpdatePhysicalPageAddresses (.usf:154-222)", () => {
        /** Common cache scenario: a pool of 16 metadata entries. */
        function createAddressScenario(): IVirtualShadowMapPageScenario {
            const scenario = createPageListScenario({
                seed: 41,
                maxPhysicalPages: 16,
                numFullShadowMaps: 2
            });
            // ppi 0..4: cached pages of VSM 8192 at mip 0, distinct page addresses.
            for (let ppi = 0; ppi < 5; ++ppi) {
                setMetaEntry(scenario, {
                    physicalPageIndex: ppi,
                    flags: VSM_FLAG_ALLOCATED,
                    lastRequestedSceneFrameNumber: ppi,
                    virtualShadowMapId: VSM_ID,
                    mipLevel: 0,
                    pageAddressX: ppi,
                    pageAddressY: 0
                });
            }
            // ppi 5: a cached page whose previous request flags carry invalidation bits.
            setMetaEntry(scenario, {
                physicalPageIndex: 5,
                flags: VSM_FLAG_ALLOCATED | VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC,
                virtualShadowMapId: VSM_ID,
                mipLevel: 0,
                pageAddressX: 5,
                pageAddressY: 0
            });
            // ppi 6: cached single-page map at mip 7.
            setMetaEntry(scenario, {
                physicalPageIndex: 6,
                flags: VSM_FLAG_ALLOCATED,
                virtualShadowMapId: 7,
                mipLevel: 7,
                pageAddressX: 0,
                pageAddressY: 0
            });
            // ppi 7: stale entry with an invalid id.
            setMetaEntry(scenario, {
                physicalPageIndex: 7,
                flags: VSM_FLAG_ALLOCATED,
                virtualShadowMapId: 0xffffffff,
                mipLevel: 0,
                pageAddressX: 0,
                pageAddressY: 0
            });
            // ppi 8: the second full VSM, but its next map entry has no KEEP_PAGE.
            setMetaEntry(scenario, {
                physicalPageIndex: 8,
                flags: VSM_FLAG_ALLOCATED,
                virtualShadowMapId: VSM_ID_B,
                mipLevel: 0,
                pageAddressX: 0,
                pageAddressY: 0
            });
            // ppi 9: the second full VSM, kept.
            setMetaEntry(scenario, {
                physicalPageIndex: 9,
                flags: VSM_FLAG_ALLOCATED,
                virtualShadowMapId: VSM_ID_B,
                mipLevel: 0,
                pageAddressX: 0,
                pageAddressY: 0
            });
            // ppi 10: a page address that moves out of the mip 0 level.
            setMetaEntry(scenario, {
                physicalPageIndex: 10,
                flags: VSM_FLAG_ALLOCATED,
                virtualShadowMapId: VSM_ID,
                mipLevel: 0,
                pageAddressX: 127,
                pageAddressY: 0
            });
            // ppi 11: valid page at mip 2.
            setMetaEntry(scenario, {
                physicalPageIndex: 11,
                flags: VSM_FLAG_ALLOCATED,
                virtualShadowMapId: VSM_ID,
                mipLevel: 2,
                pageAddressX: 3,
                pageAddressY: 1
            });
            // ppi 12: flags zero.
            setMetaEntry(scenario, {
                physicalPageIndex: 12,
                flags: 0,
                virtualShadowMapId: VSM_ID,
                mipLevel: 0,
                pageAddressX: 1,
                pageAddressY: 1
            });
            for (let ppi = 13; ppi < 16; ++ppi) {
                setMetaEntry(scenario, {
                    physicalPageIndex: ppi,
                    flags: VSM_FLAG_ALLOCATED,
                    virtualShadowMapId: VSM_ID,
                    mipLevel: 0,
                    pageAddressX: ppi,
                    pageAddressY: 1
                });
            }

            setNextMap(scenario, [
                {
                    previousVirtualShadowMapId: VSM_ID,
                    flags: VSM_NEXT_FLAG_KEEP_PAGE,
                    nextVirtualShadowMapId: VSM_ID,
                    pageAddressOffsetX: 0,
                    pageAddressOffsetY: 0
                },
                {
                    previousVirtualShadowMapId: VSM_ID_B,
                    flags: VSM_NEXT_FLAG_KEEP_PAGE,
                    nextVirtualShadowMapId: VSM_ID_B,
                    pageAddressOffsetX: 0,
                    pageAddressOffsetY: 0
                },
                {
                    previousVirtualShadowMapId: 7,
                    flags: VSM_NEXT_FLAG_KEEP_PAGE,
                    nextVirtualShadowMapId: 7,
                    pageAddressOffsetX: 0,
                    pageAddressOffsetY: 0
                }
            ]);
            // The single-page id 7 must be inside the next map range.
            const nextMap = scenario.gpuSeeds.get("nextMap") as Uint32Array;
            nextMap[7 * 4 + 0] = VSM_NEXT_FLAG_KEEP_PAGE;
            nextMap[7 * 4 + 1] = 7;
            scenario.state.nextVirtualShadowMapData[7] = {
                flags: VSM_NEXT_FLAG_KEEP_PAGE,
                nextVirtualShadowMapId: 7,
                pageAddressOffset: [0, 0]
            };
            // Invalidation flags at the *old* page address of ppi 5 and ppi 0.
            setPrevRequestFlag(
                scenario,
                pageTexel(scenario, VSM_ID, 0, 5, 0),
                VSM_EXTENDED_FLAG_INVALIDATE_STATIC
            );
            setPrevRequestFlag(
                scenario,
                pageTexel(scenario, VSM_ID, 0, 0, 0),
                VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC
            );
            // A page whose address moves by a legal clipmap-pan offset: ppi 4 -> (4 + 1, 0 + 1).
            const nextMapArray = scenario.gpuSeeds.get("nextMap") as Uint32Array;
            nextMapArray[VSM_ID * 4 + 2] = 1;
            nextMapArray[VSM_ID * 4 + 3] = 0;
            scenario.state.nextVirtualShadowMapData[VSM_ID].pageAddressOffset = [1, 0];
            // ppi 8 is the *no KEEP* case: the entry for VSM_ID_B exists but carries flags 0.
            nextMapArray[VSM_ID_B * 4] = 0;
            scenario.state.nextVirtualShadowMapData[VSM_ID_B].flags = 0;
            return scenario;
        }

        for (const hasCacheData of [false, true]) {
            for (const mode of ["serial", "normal"] as const) {
                it(`${mode}: ${
                    hasCacheData ? "cache permutation" : "no cache (flags only)"
                }`, async () => {
                    assert.isNotNull(context);
                    const scenario = createAddressScenario();
                    const { buffers, uniforms } = createGpuSide(scenario);
                    const kernels = createUpdatePhysicalPageAddressesKernels(buffers, uniforms, {
                        hasCacheData
                    });
                    kernels.nextVirtualShadowMapDataCount.value =
                        scenario.state.nextVirtualShadowMapData.length;
                    try {
                        updatePhysicalPageAddresses(scenario.state, hasCacheData);
                        await runKernel(
                            context!,
                            mode === "serial" ? kernels.serial : kernels.normal,
                            `${mode} UpdatePhysicalPageAddresses`
                        );
                        const metaActual = await readVirtualShadowMapGpuBuffer(
                            context!,
                            buffers,
                            "pageMeta"
                        );
                        assertGpuBufferExact(
                            metaActual,
                            scenario.state.physicalPageMetaData,
                            `${mode} physical page metadata`
                        );
                        // No "untouched" comparisons here: the no-cache variant binds only
                        // pageMeta (1 storage buffer) and the cache variant adds the two
                        // read-only nextMap/prevPageRequestFlags views (3 total). The structural
                        // binding-count test asserts those counts, and a buffer that is not bound
                        // cannot be written by the dispatch. Comparing the CPU seed to itself
                        // would be vacuous.
                        context!.errors.assertNone(`${mode} UpdatePhysicalPageAddresses`);
                    } finally {
                        buffers.dispose();
                    }
                });
            }
        }

        it("cache: an id at or past NextVirtualShadowMapDataCount is dropped", async () => {
            assert.isNotNull(context);
            const scenario = createAddressScenario();
            // Entry VSM_ID_B exists in the buffer but the uploaded count stops before it.
            scenario.state.nextVirtualShadowMapData.length = VSM_ID_B;
            const { buffers, uniforms } = createGpuSide(scenario);
            const kernels = createUpdatePhysicalPageAddressesKernels(buffers, uniforms, {
                hasCacheData: true
            });
            kernels.nextVirtualShadowMapDataCount.value = VSM_ID_B;
            try {
                updatePhysicalPageAddresses(scenario.state, true);
                await runKernel(context!, kernels.serial, "id range guard");
                assertGpuBufferExact(
                    await readVirtualShadowMapGpuBuffer(context!, buffers, "pageMeta"),
                    scenario.state.physicalPageMetaData,
                    "id range guard metadata"
                );
            } finally {
                buffers.dispose();
            }
        });
    });

    // -----------------------------------------------------------------------------------------
    // UpdatePhysicalPages (.usf:234-473)
    // -----------------------------------------------------------------------------------------
    describe("UpdatePhysicalPages (.usf:234-473)", () => {
        interface IPassParameters {
            sceneFrameNumber: number;
            maxPageAgeSinceLastRequest: number;
            bDynamicPageInvalidation: number;
            bAllocateViaLRU: number;
            deferredInvalidationBudget: number;
        }

        const DEFAULT_PASS: IPassParameters = {
            sceneFrameNumber: 5,
            maxPageAgeSinceLastRequest: 2,
            bDynamicPageInvalidation: 1,
            bAllocateViaLRU: 1,
            deferredInvalidationBudget: -1
        };

        function applyPass(
            scenario: IVirtualShadowMapPageScenario,
            pass: Partial<IPassParameters>
        ): void {
            const merged = { ...DEFAULT_PASS, ...pass };
            scenario.state.pass.sceneFrameNumber = merged.sceneFrameNumber;
            scenario.state.pass.maxPageAgeSinceLastRequest = merged.maxPageAgeSinceLastRequest;
            scenario.state.pass.bDynamicPageInvalidation = merged.bDynamicPageInvalidation;
            scenario.state.pass.bAllocateViaLRU = merged.bAllocateViaLRU;
            scenario.state.pass.deferredInvalidationBudget = merged.deferredInvalidationBudget;
        }

        /** Cached metadata for one page: `aux` matches the primary-detail request. */
        function setCachedPage(
            scenario: IVirtualShadowMapPageScenario,
            physicalPageIndex: number,
            options: {
                flags?: number;
                lastRequestedSceneFrameNumber?: number;
                virtualShadowMapId?: number;
                mipLevel?: number;
                pageAddressX?: number;
                pageAddressY?: number;
            } = {}
        ): void {
            setMetaEntry(scenario, {
                physicalPageIndex,
                flags: options.flags ?? CACHED_META_FLAGS,
                lastRequestedSceneFrameNumber: options.lastRequestedSceneFrameNumber ?? 4,
                virtualShadowMapId: options.virtualShadowMapId ?? VSM_ID,
                mipLevel: options.mipLevel ?? 0,
                pageAddressX: options.pageAddressX ?? physicalPageIndex,
                pageAddressY: options.pageAddressY ?? 0
            });
        }

        interface IUpdatePagesRunOptions {
            scenario: IVirtualShadowMapPageScenario;
            mode: "serial" | "normal";
            hasCacheData: boolean;
            useSubgroups?: boolean;
            generateStats?: boolean;
            pass?: Partial<IPassParameters>;
            /** The deferred budget grants a subset in wave order; compare invariants only. */
            budgetLimited?: boolean;
        }

        /** Runs the twin and one GPU kernel, then compares every buffer. */
        async function runUpdatePages(options: IUpdatePagesRunOptions): Promise<void> {
            assert.isNotNull(context);
            const scenario = options.scenario;
            applyPass(scenario, options.pass ?? {});
            const generateStats = options.generateStats === true;
            const { buffers, uniforms } = createGpuSide(scenario);
            const kernels = createUpdatePhysicalPagesKernels(buffers, uniforms, {
                hasCacheData: options.hasCacheData,
                generateStats,
                useSubgroups: options.useSubgroups !== false
            });
            kernels.sceneFrameNumber.value = scenario.state.pass.sceneFrameNumber;
            kernels.maxPageAgeSinceLastRequest.value =
                scenario.state.pass.maxPageAgeSinceLastRequest;
            kernels.bDynamicPageInvalidation.value = scenario.state.pass.bDynamicPageInvalidation;
            kernels.bAllocateViaLRU.value = scenario.state.pass.bAllocateViaLRU;
            kernels.deferredInvalidationBudget.value =
                scenario.state.pass.deferredInvalidationBudget;
            const metaStride = scenario.layout.pageMetaStride;
            try {
                updatePhysicalPages(scenario.state, options.hasCacheData);
                await runKernel(
                    context!,
                    options.mode === "serial" ? kernels.serial : kernels.normal,
                    `${options.mode} UpdatePhysicalPages`
                );

                const meta = await readVirtualShadowMapGpuBuffer(context!, buffers, "pageMeta");
                const pageListsOut = await readVirtualShadowMapGpuBuffer(
                    context!,
                    buffers,
                    "pageLists"
                );
                // The no-cache permutation does not bind pageTable / pageFlags / dirtyPageFlags at
                // all (binding counts 1 vs 8), so there is nothing to read back for them.
                const cacheBound = options.hasCacheData;
                const expectedDirty = scenario.state.dirtyPageFlags;
                const dirty = cacheBound
                    ? await readVirtualShadowMapGpuBuffer(context!, buffers, "dirtyPageFlags")
                    : null;
                const pageTableOut = cacheBound
                    ? await readVirtualShadowMapGpuBuffer(context!, buffers, "pageTable")
                    : null;
                const pageFlagsOut = cacheBound
                    ? await readVirtualShadowMapGpuBuffer(context!, buffers, "pageFlags")
                    : null;

                if (options.mode === "serial") {
                    assertGpuBufferExact(meta, scenario.state.physicalPageMetaData, "serial meta");
                    if (cacheBound) {
                        assertGpuBufferExact(
                            pageTableOut!,
                            scenario.state.pageTable,
                            "serial pageTable"
                        );
                        assertGpuBufferExact(
                            pageFlagsOut!,
                            packTwinPageFlagsArena(scenario),
                            "serial pageFlags"
                        );
                        assertGpuBufferExact(dirty!, expectedDirty, "serial dirty flags");
                    }
                    assertGpuBufferExact(
                        pageListsOut,
                        scenario.state.physicalPageLists,
                        "serial lists"
                    );
                    if (generateStats) {
                        const stats = await readVirtualShadowMapGpuBuffer(
                            context!,
                            buffers,
                            "stats"
                        );
                        assertGpuBufferExact(
                            stats.subarray(0, scenario.state.stats.length),
                            scenario.state.stats,
                            "serial stats"
                        );
                        const statsSeed = scenario.gpuSeeds.get("stats") as Uint32Array;
                        assertGpuBufferExact(
                            stats.subarray(scenario.state.stats.length),
                            statsSeed.subarray(scenario.state.stats.length),
                            "serial diagnostic stats untouched"
                        );
                    }
                } else {
                    // Metadata and the page table / page flags are per-physical-page outputs and
                    // do not depend on the wave order (every page owns a distinct virtual page).
                    if (!options.budgetLimited) {
                        assertGpuBufferExact(
                            meta,
                            scenario.state.physicalPageMetaData,
                            "normal meta"
                        );
                        if (cacheBound) {
                            assertGpuBufferExact(
                                pageTableOut!,
                                scenario.state.pageTable,
                                "normal pageTable"
                            );
                            assertGpuBufferExact(
                                pageFlagsOut!,
                                packTwinPageFlagsArena(scenario),
                                "normal pageFlags"
                            );
                            assertGpuBufferExact(dirty!, expectedDirty, "normal dirty flags");
                        }
                    } else {
                        // Which deferred candidates receive the budget is wave-order dependent.
                        // Counts, the flag-value multiset and the page-flag-value multiset at the
                        // mapped texels must still agree, so a systematic shift of the grant to a
                        // different class of page is visible.
                        assert.deepEqual(
                            metaFlagsMultiset(meta, metaStride, scenario.layout.maxPhysicalPages),
                            metaFlagsMultiset(
                                scenario.state.physicalPageMetaData,
                                metaStride,
                                scenario.layout.maxPhysicalPages
                            ),
                            "normal meta flags multiset"
                        );
                        assert.deepEqual(
                            mappedPageFlagsMultiset(
                                pageTableOut!,
                                pageFlagsOut!,
                                scenario.layout.pageTableElementCount
                            ),
                            mappedPageFlagsMultiset(
                                scenario.state.pageTable,
                                packTwinPageFlagsArena(scenario),
                                scenario.layout.pageTableElementCount
                            ),
                            "normal mapped page flags multiset"
                        );
                        assert.equal(
                            dirty![expectedDirty.length - 1],
                            expectedDirty[expectedDirty.length - 1],
                            "normal deferred-budget tail counter"
                        );
                    }
                    // LRU and AVAILABLE are deterministic; only EMPTY / REQUESTED depend on the
                    // wave order.
                    assertListExact(
                        pageListsOut,
                        scenario.state.physicalPageLists,
                        scenario.layout,
                        PHYSICAL_PAGE_LIST_LRU,
                        "normal LRU"
                    );
                    assertListExact(
                        pageListsOut,
                        scenario.state.physicalPageLists,
                        scenario.layout,
                        PHYSICAL_PAGE_LIST_AVAILABLE,
                        "normal AVAILABLE"
                    );
                    for (const list of [PHYSICAL_PAGE_LIST_EMPTY, PHYSICAL_PAGE_LIST_REQUESTED]) {
                        const mismatch = listMismatch(
                            pageListsOut,
                            scenario.state.physicalPageLists,
                            scenario.layout,
                            list
                        );
                        assert.isNull(mismatch, `normal list ${list}: ${mismatch}`);
                    }
                    if (generateStats) {
                        const stats = await readVirtualShadowMapGpuBuffer(
                            context!,
                            buffers,
                            "stats"
                        );
                        assertGpuBufferExact(
                            stats.subarray(0, scenario.state.stats.length),
                            scenario.state.stats,
                            "normal stats"
                        );
                    }
                }
                context!.errors.assertNone(`${options.mode} UpdatePhysicalPages`);
            } finally {
                buffers.dispose();
            }
        }

        /** Fresh no-cache scenario: random metadata / lists / request flags. */
        function createNoCacheScenario(seed: number, pool = 16): IVirtualShadowMapPageScenario {
            return createVirtualShadowMapPageScenario({
                seed,
                maxPhysicalPages: pool,
                numFullShadowMaps: 1,
                numSinglePageShadowMaps: 0,
                pageTableEntriesPerRow: 1
            });
        }

        for (const useSubgroups of [true, false]) {
            for (const mode of ["serial", "normal"] as const) {
                it(`${mode} (${
                    useSubgroups ? "subgroup" : "per-lane"
                }): no cache empties every page`, async () => {
                    assert.isNotNull(context);
                    await runUpdatePages({
                        scenario: createNoCacheScenario(51, 16),
                        mode,
                        hasCacheData: false,
                        useSubgroups
                    });
                });
            }
        }

        it("normal: a 300-page pool uses two groups", async () => {
            assert.isNotNull(context);
            const scenario = createNoCacheScenario(52, 300);
            const { buffers, uniforms } = createGpuSide(scenario);
            const kernels = createUpdatePhysicalPagesKernels(buffers, uniforms, {
                hasCacheData: false,
                generateStats: true
            });
            try {
                assert.deepEqual(kernels.normal.dispatch, [2, 1, 1]);
            } finally {
                buffers.dispose();
            }
            await runUpdatePages({ scenario, mode: "normal", hasCacheData: false });
        });

        /** Cache scenario: eight pages, the first `requestedCount` requested. */
        function createCacheScenario(
            seed: number,
            requestedCount: number,
            options: {
                requestedPageFlags?: number;
                cachedFlags?: number;
                lastRequested?: number[];
            } = {}
        ): IVirtualShadowMapPageScenario {
            const scenario = createPageListScenario({
                seed,
                maxPhysicalPages: 8,
                numFullShadowMaps: 1
            });
            setPhysicalPageLists(
                scenario,
                (list, index) => (list === PHYSICAL_PAGE_LIST_LRU ? index : 0),
                { [PHYSICAL_PAGE_LIST_LRU]: 8 }
            );
            setPreviousLists(
                scenario,
                createPreviousLists(
                    scenario,
                    Array.from({ length: 8 }, (_, index) => index)
                )
            );
            for (let ppi = 0; ppi < 8; ++ppi) {
                setCachedPage(scenario, ppi, {
                    flags: options.cachedFlags,
                    lastRequestedSceneFrameNumber:
                        options.lastRequested?.[ppi] ?? (ppi < requestedCount ? 4 : 0)
                });
            }
            for (let ppi = 0; ppi < requestedCount; ++ppi) {
                requestPage(
                    scenario,
                    VSM_ID,
                    0,
                    ppi,
                    0,
                    options.requestedPageFlags ?? PRIMARY_DETAIL_REQUEST
                );
            }
            return scenario;
        }

        /**
         * A pool with an identity previous-REQUESTED list and the first `cachedCount` pages cached.
         * Pages past `cachedCount` keep flags 0 (empty cache slots).
         */
        function createCachedPool(seed: number, cachedCount = 8): IVirtualShadowMapPageScenario {
            const scenario = createPageListScenario({
                seed,
                maxPhysicalPages: 8,
                numFullShadowMaps: 1
            });
            setPhysicalPageLists(
                scenario,
                (list, index) => (list === PHYSICAL_PAGE_LIST_LRU ? index : 0),
                { [PHYSICAL_PAGE_LIST_LRU]: 8 }
            );
            setPreviousLists(
                scenario,
                createPreviousLists(
                    scenario,
                    Array.from({ length: 8 }, (_, index) => index)
                )
            );
            for (let ppi = 0; ppi < cachedCount; ++ppi) {
                setCachedPage(scenario, ppi);
            }
            return scenario;
        }

        /** Previous-REQUESTED list with arbitrary (possibly invalid) entries. */
        function setPreviousRequestedItems(
            scenario: IVirtualShadowMapPageScenario,
            items: number[]
        ): void {
            const lists = new Int32Array(scenario.layout.pageListsElementCount);
            const stride = scenario.layout.physicalPageListStride;
            const start = PHYSICAL_PAGE_LIST_REQUESTED * stride;
            for (let index = 0; index < items.length; ++index) {
                lists[start + index] = items[index];
            }
            lists[start + scenario.layout.maxPhysicalPages] = items.length;
            setPreviousLists(scenario, lists);
        }

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: re-requested cached pages keep their metadata and are not reallocated`, async () => {
                assert.isNotNull(context);
                await runUpdatePages({
                    scenario: createCacheScenario(53, 4),
                    mode,
                    hasCacheData: true
                });
            });
        }

        it("serial (stats on): cached pages with the stats permutation", async function () {
            assert.isNotNull(context);
            if (!hasNineStorageBindings()) this.skip();
            await runUpdatePages({
                scenario: createCacheScenario(531, 4),
                mode: "serial",
                hasCacheData: true,
                generateStats: true
            });
        });

        it("normal (stats on): cached pages with the stats permutation", async function () {
            assert.isNotNull(context);
            if (!hasNineStorageBindings()) this.skip();
            await runUpdatePages({
                scenario: createCacheScenario(532, 4),
                mode: "normal",
                hasCacheData: true,
                generateStats: true
            });
        });

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: aux mismatch, dynamic/static invalidation, FORCE_CACHED, single-page and unreferenced branches`, async () => {
                assert.isNotNull(context);
                const scenario = createPageListScenario({
                    seed: 54,
                    maxPhysicalPages: 8,
                    numFullShadowMaps: 2
                });
                setPhysicalPageLists(
                    scenario,
                    (list, index) => (list === PHYSICAL_PAGE_LIST_LRU ? index : 0),
                    { [PHYSICAL_PAGE_LIST_LRU]: 8 }
                );
                setPreviousLists(
                    scenario,
                    createPreviousLists(
                        scenario,
                        Array.from({ length: 8 }, (_, index) => index)
                    )
                );
                // 0: only the dynamic slice is invalidated.
                setCachedPage(scenario, 0, {
                    flags: CACHED_META_FLAGS | VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC
                });
                // 1: both slices are invalidated.
                setCachedPage(scenario, 1, {
                    flags:
                        CACHED_META_FLAGS |
                        VSM_EXTENDED_FLAG_INVALIDATE_STATIC |
                        VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC
                });
                // 2: WPO force-cached page; only the render flags get DYNAMIC_UNCACHED.
                setCachedPage(scenario, 2, {
                    flags: CACHED_META_FLAGS | VSM_EXTENDED_FLAG_FORCE_CACHED
                });
                // 3: single-page map; dynamic invalidations are skipped entirely.
                setCachedPage(scenario, 3, {
                    flags: CACHED_META_FLAGS | VSM_EXTENDED_FLAG_INVALIDATE_STATIC,
                    virtualShadowMapId: 7,
                    mipLevel: 7,
                    pageAddressX: 0,
                    pageAddressY: 0
                });
                // 4: cached aux 0, requested with detail geometry -> full invalidation.
                setCachedPage(scenario, 4, { flags: VSM_FLAG_ALLOCATED });
                // 5: deferred invalidation with an unbounded budget.
                setCachedPage(scenario, 5, {
                    flags: CACHED_META_FLAGS | VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION
                });
                // 6: not requested but inside the age window -> unreferenced.
                setCachedPage(scenario, 6, { lastRequestedSceneFrameNumber: 4 });
                // 7: a different VSM that is unreferenced this frame.
                setCachedPage(scenario, 7, {
                    virtualShadowMapId: VSM_ID_B,
                    pageAddressX: 0
                });
                setProjectionFlags(scenario, VSM_ID_B, VSM_PROJ_FLAG_UNREFERENCED);
                for (const ppi of [0, 1, 2, 4, 5]) {
                    requestPage(scenario, VSM_ID, 0, ppi, 0);
                }
                requestPage(scenario, 7, 7, 0, 0);
                requestPage(scenario, VSM_ID_B, 0, 0, 0);
                await runUpdatePages({ scenario, mode, hasCacheData: true });
            });
        }

        it("normal: bAllocateViaLRU=0 uses the identity page mapping", async () => {
            assert.isNotNull(context);
            await runUpdatePages({
                scenario: createCacheScenario(55, 4),
                mode: "normal",
                hasCacheData: true,
                pass: { bAllocateViaLRU: 0 }
            });
        });

        for (const budget of [0, -1]) {
            for (const mode of ["serial", "normal"] as const) {
                it(`${mode}: deferred budget ${budget}`, async () => {
                    assert.isNotNull(context);
                    const scenario = createCacheScenario(56 + budget + 2, 5);
                    for (let ppi = 0; ppi < 5; ++ppi) {
                        setCachedPage(scenario, ppi, {
                            flags: CACHED_META_FLAGS | VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION
                        });
                    }
                    await runUpdatePages({
                        scenario,
                        mode,
                        hasCacheData: true,
                        pass: { deferredInvalidationBudget: budget }
                    });
                });
            }
        }

        it("serial: deferred budget 2 grants exactly two slots in list order", async () => {
            assert.isNotNull(context);
            const scenario = createCacheScenario(61, 5);
            for (let ppi = 0; ppi < 5; ++ppi) {
                setCachedPage(scenario, ppi, {
                    flags: CACHED_META_FLAGS | VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION
                });
            }
            await runUpdatePages({
                scenario,
                mode: "serial",
                hasCacheData: true,
                pass: { deferredInvalidationBudget: 2 }
            });
        });

        it("normal: deferred budget 2 grants exactly two slots (wave order)", async () => {
            assert.isNotNull(context);
            const scenario = createCacheScenario(62, 5);
            for (let ppi = 0; ppi < 5; ++ppi) {
                setCachedPage(scenario, ppi, {
                    flags: CACHED_META_FLAGS | VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION
                });
            }
            await runUpdatePages({
                scenario,
                mode: "normal",
                hasCacheData: true,
                pass: { deferredInvalidationBudget: 2 },
                budgetLimited: true
            });
        });

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: bDynamicPageInvalidation=0 keeps the deferred flag`, async () => {
                assert.isNotNull(context);
                const scenario = createCacheScenario(63, 3);
                setCachedPage(scenario, 0, {
                    flags:
                        CACHED_META_FLAGS |
                        VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC |
                        VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION
                });
                await runUpdatePages({
                    scenario,
                    mode,
                    hasCacheData: true,
                    pass: { bDynamicPageInvalidation: 0 }
                });
            });
        }

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: a re-requested SECONDARY_REQUEST page keeps the hardcoded false encode`, async () => {
                assert.isNotNull(context);
                await runUpdatePages({
                    scenario: createCacheScenario(65, 2, {
                        requestedPageFlags: PRIMARY_DETAIL_REQUEST | VSM_FLAG_SECONDARY_REQUEST,
                        cachedFlags: CACHED_META_FLAGS | VSM_FLAG_SECONDARY_REQUEST
                    }),
                    mode,
                    hasCacheData: true
                });
            });
        }

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: forceCacheDynamicCoarse skips dynamic invalidations on a full map`, async () => {
                assert.isNotNull(context);
                const scenario = createCachedPool(66, 8);
                setCachedPage(scenario, 0, {
                    flags:
                        VSM_FLAG_ALLOCATED |
                        VSM_FLAG_PRIMARY_REQUEST |
                        VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC |
                        VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION
                });
                setProjectionFlags(scenario, VSM_ID, VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE);
                requestPage(scenario, VSM_ID, 0, 0, 0, PRIMARY_ONLY_REQUEST);
                await runUpdatePages({ scenario, mode, hasCacheData: true });
            });
        }

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: bUseReceiverMask forces DYNAMIC_UNCACHED`, async () => {
                assert.isNotNull(context);
                const scenario = createCachedPool(67, 8);
                setProjectionFlags(scenario, VSM_ID, VSM_PROJ_FLAG_USE_RECEIVER_MASK);
                requestPage(scenario, VSM_ID, 0, 0, 0);
                await runUpdatePages({ scenario, mode, hasCacheData: true });
            });
        }

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: an uncached projection sets VIEW_UNCACHED on a requested page`, async () => {
                assert.isNotNull(context);
                const scenario = createCachedPool(68, 8);
                setProjectionFlags(scenario, VSM_ID, VSM_PROJ_FLAG_UNCACHED);
                requestPage(scenario, VSM_ID, 0, 0, 0);
                await runUpdatePages({ scenario, mode, hasCacheData: true });
            });
        }

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: keeps the previous INITIALIZED bits`, async () => {
                assert.isNotNull(context);
                const scenario = createCachedPool(69, 8);
                setCachedPage(scenario, 0, {
                    flags:
                        CACHED_META_FLAGS |
                        VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED |
                        VSM_EXTENDED_FLAG_STATIC_INITIALIZED
                });
                requestPage(scenario, VSM_ID, 0, 0, 0);
                await runUpdatePages({ scenario, mode, hasCacheData: true });
            });
        }

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: invalid previous-REQUESTED entries are skipped by the whole thread`, async () => {
                assert.isNotNull(context);
                const scenario = createCachedPool(70, 8);
                // The twin's defensive `continue` (no UE counterpart; UE only has checkSlow and
                // would read out of bounds). The GPU must skip the same threads, including their
                // LRU writes, to stay bit-identical.
                setPreviousRequestedItems(scenario, [0, 1, 2, 3, -1, 99, 6, 7]);
                requestPage(scenario, VSM_ID, 0, 0, 0);
                requestPage(scenario, VSM_ID, 0, 1, 0);
                await runUpdatePages({ scenario, mode, hasCacheData: true });
            });
        }

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: cached pool with empty (flags 0) slots`, async () => {
                assert.isNotNull(context);
                const scenario = createCachedPool(71, 4);
                requestPage(scenario, VSM_ID, 0, 0, 0);
                requestPage(scenario, VSM_ID, 0, 1, 0);
                await runUpdatePages({ scenario, mode, hasCacheData: true });
            });
        }

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: cache permutation on the per-lane fallback (requested + budget masks)`, async () => {
                assert.isNotNull(context);
                const scenario = createCachedPool(72, 8);
                for (let ppi = 0; ppi < 5; ++ppi) {
                    requestPage(scenario, VSM_ID, 0, ppi, 0);
                }
                for (const ppi of [3, 4]) {
                    setCachedPage(scenario, ppi, {
                        flags: CACHED_META_FLAGS | VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION
                    });
                }
                await runUpdatePages({
                    scenario,
                    mode,
                    hasCacheData: true,
                    useSubgroups: false,
                    pass: { deferredInvalidationBudget: 2 },
                    budgetLimited: mode === "normal"
                });
            });
        }
    });

    // -----------------------------------------------------------------------------------------
    // PackAvailablePages (.usf:685-722)
    // -----------------------------------------------------------------------------------------
    describe("PackAvailablePages (.usf:685-722)", () => {
        interface IPackRunOptions {
            pool: number;
            seed: number;
            fill: (index: number) => number;
            numThreadsPerGroup: number;
            mode: "serial" | "normal";
        }

        async function runPack(options: IPackRunOptions): Promise<void> {
            assert.isNotNull(context);
            const scenario = createPageListScenario({
                seed: options.seed,
                maxPhysicalPages: options.pool
            });
            setPhysicalPageLists(
                scenario,
                (list, index) => {
                    if (list === PHYSICAL_PAGE_LIST_LRU) return options.fill(index);
                    if (list === PHYSICAL_PAGE_LIST_AVAILABLE) return 0x5555;
                    return 0x6666;
                },
                {
                    [PHYSICAL_PAGE_LIST_LRU]: scenario.layout.maxPhysicalPages,
                    [PHYSICAL_PAGE_LIST_AVAILABLE]: scenario.layout.maxPhysicalPages
                }
            );
            const { buffers, uniforms } = createGpuSide(scenario);
            const kernels = createPackAvailablePagesKernels(buffers, uniforms, {
                numThreadsPerGroup: options.numThreadsPerGroup
            });
            try {
                packAvailablePages(scenario.state);
                await runKernel(
                    context!,
                    options.mode === "serial" ? kernels.serial : kernels.normal,
                    `${options.mode} PackAvailablePages ${options.numThreadsPerGroup}`
                );
                // PackAvailablePages is deterministic: the prefix sum fixes every offset, so even
                // the parallel dispatch has to match the twin bit for bit (list order included).
                assertGpuBufferExact(
                    await readVirtualShadowMapGpuBuffer(context!, buffers, "pageLists"),
                    scenario.state.physicalPageLists,
                    `${options.mode} packed page lists`
                );
                context!.errors.assertNone(`${options.mode} PackAvailablePages`);
            } finally {
                buffers.dispose();
            }
        }

        for (const numThreadsPerGroup of [
            VSM_PACK_AVAILABLE_PAGES_NUM_THREADS,
            VSM_PACK_AVAILABLE_PAGES_FALLBACK_THREADS
        ]) {
            for (const mode of ["serial", "normal"] as const) {
                it(`${mode} (${numThreadsPerGroup} threads): pool with holes and INDEX_NONE slots`, async () => {
                    assert.isNotNull(context);
                    await runPack({
                        pool: 16,
                        seed: 71,
                        fill: index => (index % 3 === 0 ? INDEX_NONE : 7 - (index % 8)),
                        numThreadsPerGroup,
                        mode
                    });
                });

                it(`${mode} (${numThreadsPerGroup} threads): every slot INDEX_NONE`, async () => {
                    assert.isNotNull(context);
                    await runPack({
                        pool: 16,
                        seed: 72,
                        fill: () => INDEX_NONE,
                        numThreadsPerGroup,
                        mode
                    });
                });

                it(`${mode} (${numThreadsPerGroup} threads): pool above one 1024-element chunk`, async () => {
                    assert.isNotNull(context);
                    await runPack({
                        pool: 1030,
                        seed: 73,
                        fill: index => (index % 5 === 0 ? INDEX_NONE : (index * 37) % 1032),
                        numThreadsPerGroup,
                        mode
                    });
                });
            }
        }

        it("normal (1024 threads): a full 300-page pool", async () => {
            assert.isNotNull(context);
            await runPack({
                pool: 300,
                seed: 74,
                fill: index => (index % 7 === 0 ? INDEX_NONE : index % 300),
                numThreadsPerGroup: VSM_PACK_AVAILABLE_PAGES_NUM_THREADS,
                mode: "normal"
            });
        });
    });

    // -----------------------------------------------------------------------------------------
    // AllocateNewPageMappings (.usf:475-541, :649-666, :671-679)
    // -----------------------------------------------------------------------------------------
    describe("AllocateNewPageMappings (.usf:475-541)", () => {
        /** Zeroes the page table and page flags so a mapping scan is unambiguous. */
        function resetPageTableAndFlags(scenario: IVirtualShadowMapPageScenario): void {
            const pageTable = new Uint32Array(scenario.layout.pageTableElementCount);
            const pageFlags = new Uint32Array(scenario.layout.pageFlagsArenaElementCount);
            scenario.state.pageTable.set(pageTable);
            scenario.state.pageFlags.set(pageTable.subarray(0, scenario.state.pageFlags.length));
            for (const mip of scenario.state.pageFlagMips) {
                mip.data.fill(0);
            }
            scenario.gpuSeeds.set("pageTable", pageTable);
            scenario.gpuSeeds.set("pageFlags", pageFlags);
        }

        interface IAllocateScenarioOptions {
            seed: number;
            pool: number;
            numFullShadowMaps: number;
            availableCount: number;
            requests: Array<[number, number, number, number]>; // id, mip, x, y
            requestFlags?: number;
            projectionFlags?: number;
            minMipLevels?: number[];
            lightTypes?: number[];
            meta?: IMetaEntry[];
        }

        function createAllocateScenario(
            options: IAllocateScenarioOptions
        ): IVirtualShadowMapPageScenario {
            const scenario = createPageListScenario({
                seed: options.seed,
                maxPhysicalPages: options.pool,
                numFullShadowMaps: options.numFullShadowMaps,
                projectionMinMipLevels: options.minMipLevels,
                projectionLightTypes: options.lightTypes
            });
            resetPageTableAndFlags(scenario);
            const availableItems: number[] = [];
            for (let i = 0; i < options.availableCount; ++i) {
                availableItems.push((i * 3 + 1) % scenario.layout.maxPhysicalPages);
            }
            setPhysicalPageLists(
                scenario,
                (list, index) =>
                    list === PHYSICAL_PAGE_LIST_AVAILABLE
                        ? availableItems[index] ?? INDEX_NONE
                        : INDEX_NONE,
                {
                    [PHYSICAL_PAGE_LIST_AVAILABLE]: options.availableCount
                }
            );
            for (const entry of options.meta ?? []) {
                setMetaEntry(scenario, entry);
            }
            for (const [id, mip, x, y] of options.requests) {
                requestPage(
                    scenario,
                    id,
                    mip,
                    x,
                    y,
                    options.requestFlags ?? PRIMARY_DETAIL_REQUEST
                );
            }
            const projectionIds = new Set<number>();
            for (let i = 0; i < options.numFullShadowMaps; ++i) {
                projectionIds.add(VSM_ID + i);
            }
            for (const id of projectionIds) {
                if (options.projectionFlags !== undefined) {
                    setProjectionFlags(scenario, id, options.projectionFlags);
                }
            }
            return scenario;
        }

        async function runAllocate(options: {
            scenario: IVirtualShadowMapPageScenario;
            ids: number[];
            mode: "serial" | "normalBin0" | "normalBin3";
            /** Successfully backed pages (requests minus pool exhaustion). */
            expectedMappedPages: number;
            /** Pool exhaustion: which requests get the remaining pages is wave-order dependent. */
            partialAllocation?: boolean;
            /** `VSM_GENERATE_STATS`; defaults to true (8 bindings, still within the baseline). */
            generateStats?: boolean;
        }): Promise<void> {
            assert.isNotNull(context);
            const scenario = options.scenario;
            const builder = new VirtualShadowMapPerPageBinBuilder();
            for (const id of options.ids) {
                const projection = scenario.projection.get(id);
                builder.add(id, projection?.MinMipLevel ?? 0);
            }
            const perPage = builder.build();
            // The VirtualShadowMapIds SRV is the counting-sorted id list the C++ dispatcher
            // uploads; the per-page passes index it by idsOffset.
            scenario.gpuSeeds.set("vsmIds", new Uint32Array(perPage.ids));
            const { buffers, uniforms } = createGpuSide(scenario);
            const useThreadPerId = options.mode === "normalBin3";
            const generateStats = options.generateStats !== false;
            const kernels = createAllocateNewPageMappingsKernels(buffers, uniforms, {
                useThreadPerId,
                generateStats
            });
            try {
                for (const id of options.ids) {
                    allocateNewPageMappingsForVirtualShadowMap(
                        scenario.state,
                        VirtualShadowMapHandle.MakeFromId(id)
                    );
                }

                if (options.mode === "serial") {
                    for (const id of options.ids) {
                        kernels.serialVirtualShadowMapId.value = id;
                        await runKernel(context!, kernels.serial, `serial allocate id=${id}`);
                    }
                } else {
                    for (const pass of perPage.passes) {
                        assert.equal(
                            pass.useThreadPerId,
                            useThreadPerId,
                            `unexpected bin ${pass.binIndex} for ${options.mode}`
                        );
                        kernels.setPerPagePass(pass);
                        await runKernel(
                            context!,
                            { kernel: kernels.normal.kernel, dispatch: pass.dispatch },
                            `${options.mode} allocate bin=${pass.binIndex}`
                        );
                    }
                }

                const meta = await readVirtualShadowMapGpuBuffer(context!, buffers, "pageMeta");
                const pageTable = await readVirtualShadowMapGpuBuffer(
                    context!,
                    buffers,
                    "pageTable"
                );
                const pageFlags = await readVirtualShadowMapGpuBuffer(
                    context!,
                    buffers,
                    "pageFlags"
                );
                const pageListsOut = await readVirtualShadowMapGpuBuffer(
                    context!,
                    buffers,
                    "pageLists"
                );
                const stats = generateStats
                    ? await readVirtualShadowMapGpuBuffer(context!, buffers, "stats")
                    : null;
                const twinTable = collectPageTableMapping(
                    scenario.state.pageTable,
                    scenario.layout
                );
                const gpuTable = collectPageTableMapping(pageTable, scenario.layout);
                // A mapping scan that silently skips every entry would make the set comparisons
                // pass on empty-vs-empty; pin the number of backed pages instead.
                assert.equal(twinTable.size, options.expectedMappedPages, "twin mapped page count");
                assert.equal(gpuTable.size, options.expectedMappedPages, "GPU mapped page count");

                if (options.mode === "serial") {
                    assertGpuBufferExact(meta, scenario.state.physicalPageMetaData, "serial meta");
                    assertGpuBufferExact(pageTable, scenario.state.pageTable, "serial pageTable");
                    assertGpuBufferExact(
                        pageFlags,
                        packTwinPageFlagsArena(scenario),
                        "serial pageFlags"
                    );
                    assertGpuBufferExact(
                        pageListsOut,
                        scenario.state.physicalPageLists,
                        "serial lists"
                    );
                    if (stats !== null) {
                        assertGpuBufferExact(
                            stats.subarray(0, scenario.state.stats.length),
                            scenario.state.stats,
                            "serial stats"
                        );
                    }
                } else {
                    const gpuPhysical = Array.from(
                        gpuTable.values(),
                        value => value.physicalPageIndex
                    );
                    const twinPhysical = Array.from(
                        twinTable.values(),
                        value => value.physicalPageIndex
                    );
                    assert.equal(
                        new Set(gpuPhysical).size,
                        gpuPhysical.length,
                        "each physical page is used once"
                    );
                    assert.equal(
                        new Set(twinPhysical).size,
                        twinPhysical.length,
                        "twin uses each physical page once"
                    );
                    if (options.partialAllocation === true) {
                        // Pool exhaustion: the backed set is a wave-order-dependent subset of the
                        // requests. The counts, the "only requested pages are mapped" property,
                        // the flag-value multisets and the list counts are order-independent.
                        const requestedTexels = new Set<number>();
                        for (
                            let index = 0;
                            index < scenario.state.pageRequestFlags.length;
                            ++index
                        ) {
                            if (scenario.state.pageRequestFlags[index] !== 0) {
                                requestedTexels.add(index);
                            }
                        }
                        for (const index of gpuTable.keys()) {
                            assert.isTrue(
                                requestedTexels.has(index),
                                `GPU mapped an unrequested texel ${index}`
                            );
                        }
                        for (const index of twinTable.keys()) {
                            assert.isTrue(
                                requestedTexels.has(index),
                                `twin mapped an unrequested texel ${index}`
                            );
                        }
                        assert.deepEqual(
                            mappedPageFlagsMultiset(
                                pageTable,
                                pageFlags,
                                scenario.layout.pageTableElementCount
                            ),
                            mappedPageFlagsMultiset(
                                scenario.state.pageTable,
                                packTwinPageFlagsArena(scenario),
                                scenario.layout.pageTableElementCount
                            ),
                            "normal partial mapped page flags multiset"
                        );
                    } else {
                        // Same virtual pages, same physical pages, both injective (a bijection).
                        assert.deepEqual(
                            Array.from(gpuTable.keys()).sort((a, b) => a - b),
                            Array.from(twinTable.keys()).sort((a, b) => a - b),
                            "mapped virtual page set"
                        );
                        assert.isTrue(
                            isSameMultiset(gpuPhysical, twinPhysical),
                            "mapped physical page set"
                        );
                        for (const [index, entry] of gpuTable) {
                            assert.equal(
                                entry.secondary,
                                twinTable.get(index)!.secondary,
                                `secondary flag at ${index}`
                            );
                        }
                        // Page flags are per virtual page and do not depend on the allocation
                        // order.
                        assertGpuBufferExact(
                            pageFlags,
                            packTwinPageFlagsArena(scenario),
                            "normal pageFlags"
                        );
                    }
                    // Metadata: the physical page <-> virtual page pairing differs, but the set of
                    // virtual pages and the flags attached to each of them do not (except under
                    // pool exhaustion, where the backed subset itself is order-dependent).
                    const twinMeta = new Map<string, number>();
                    const gpuMeta = new Map<string, number>();
                    for (let ppi = 0; ppi < scenario.layout.maxPhysicalPages; ++ppi) {
                        const twinFlags =
                            scenario.state.physicalPageMetaData[
                                ppi * scenario.layout.pageMetaStride
                            ];
                        const gpuFlags = meta[ppi * scenario.layout.pageMetaStride];
                        if ((twinFlags & VSM_FLAG_ALLOCATED) !== 0) {
                            twinMeta.set(
                                metaVirtualKey(
                                    scenario.state.physicalPageMetaData,
                                    ppi,
                                    scenario.layout.pageMetaStride
                                ),
                                twinFlags
                            );
                        }
                        if ((gpuFlags & VSM_FLAG_ALLOCATED) !== 0) {
                            gpuMeta.set(
                                metaVirtualKey(meta, ppi, scenario.layout.pageMetaStride),
                                gpuFlags
                            );
                        }
                    }
                    if (options.partialAllocation === true) {
                        assert.equal(
                            gpuMeta.size,
                            options.expectedMappedPages,
                            "GPU allocated meta count"
                        );
                        assert.equal(
                            twinMeta.size,
                            options.expectedMappedPages,
                            "twin allocated meta count"
                        );
                        assert.deepEqual(
                            metaFlagsMultiset(
                                meta,
                                scenario.layout.pageMetaStride,
                                scenario.layout.maxPhysicalPages
                            ),
                            metaFlagsMultiset(
                                scenario.state.physicalPageMetaData,
                                scenario.layout.pageMetaStride,
                                scenario.layout.maxPhysicalPages
                            ),
                            "normal partial meta flags multiset"
                        );
                        // Metadata round-trip (order-independent): every allocated entry must
                        // name a virtual page whose GPU page table texel maps back to the same
                        // physical page. The flags multiset alone would still pass if a meta key
                        // were written to a different request page of the same flag class.
                        for (let ppi = 0; ppi < scenario.layout.maxPhysicalPages; ++ppi) {
                            const gpuFlags =
                                meta[ppi * scenario.layout.pageMetaStride + VSM_PPM_FLAGS];
                            if ((gpuFlags & VSM_FLAG_ALLOCATED) === 0) continue;
                            const [id, mipLevel, pageX, pageY] = readMetaVirtualPage(
                                meta,
                                ppi,
                                scenario.layout.pageMetaStride
                            );
                            const texel = pageTexel(scenario, id, mipLevel, pageX, pageY);
                            const entry = gpuTable.get(
                                texel[1] * scenario.layout.pageTableWidth + texel[0]
                            );
                            assert.isDefined(
                                entry,
                                `GPU meta ${ppi} points at an unmapped virtual page`
                            );
                            assert.equal(
                                entry!.physicalPageIndex,
                                ppi,
                                `GPU meta ${ppi} page table physical page`
                            );
                        }
                    } else {
                        assert.deepEqual(
                            Array.from(gpuMeta.keys()).sort(),
                            Array.from(twinMeta.keys()).sort(),
                            "allocated virtual page set"
                        );
                        for (const [key, flags] of gpuMeta) {
                            assert.equal(flags, twinMeta.get(key), `flags for ${key}`);
                        }
                    }
                    if (options.partialAllocation === true) {
                        for (const list of [
                            PHYSICAL_PAGE_LIST_AVAILABLE,
                            PHYSICAL_PAGE_LIST_REQUESTED
                        ]) {
                            assert.equal(
                                readList(pageListsOut, scenario.layout, list).count,
                                readList(scenario.state.physicalPageLists, scenario.layout, list)
                                    .count,
                                `normal partial list ${list} count`
                            );
                        }
                    } else {
                        for (const list of [
                            PHYSICAL_PAGE_LIST_AVAILABLE,
                            PHYSICAL_PAGE_LIST_REQUESTED
                        ]) {
                            const mismatch = listMismatch(
                                pageListsOut,
                                scenario.state.physicalPageLists,
                                scenario.layout,
                                list
                            );
                            assert.isNull(mismatch, `list ${list}: ${mismatch}`);
                        }
                    }
                    if (stats !== null) {
                        assertGpuBufferExact(
                            stats.subarray(0, scenario.state.stats.length),
                            scenario.state.stats,
                            "normal stats"
                        );
                    }
                }
                context!.errors.assertNone(`AllocateNewPageMappings ${options.mode}`);
            } finally {
                buffers.dispose();
            }
        }

        for (const mode of ["serial", "normalBin0"] as const) {
            it(`${mode}: direction light, four requested pages pop from the AVAILABLE tail`, async () => {
                assert.isNotNull(context);
                const scenario = createAllocateScenario({
                    seed: 81,
                    pool: 16,
                    numFullShadowMaps: 1,
                    availableCount: 8,
                    requests: [
                        [VSM_ID, 0, 0, 0],
                        [VSM_ID, 0, 1, 0],
                        [VSM_ID, 0, 32, 7],
                        [VSM_ID, 0, 127, 127]
                    ]
                });
                await runAllocate({ scenario, ids: [VSM_ID], mode, expectedMappedPages: 4 });
            });
        }

        for (const mode of ["serial", "normalBin0"] as const) {
            it(`${mode}: pool exhaustion leaves the counter negative and the excess requests unbacked`, async () => {
                assert.isNotNull(context);
                const requests: Array<[number, number, number, number]> = [];
                for (let page = 0; page < 12; ++page) {
                    requests.push([VSM_ID, 0, page, 0]);
                }
                const scenario = createAllocateScenario({
                    seed: 82,
                    pool: 8,
                    numFullShadowMaps: 1,
                    availableCount: 8,
                    requests
                });
                await runAllocate({
                    scenario,
                    ids: [VSM_ID],
                    mode,
                    expectedMappedPages: 8,
                    partialAllocation: mode === "normalBin0"
                });
            });
        }

        it("normalBin3: a single-page VSM visits mip 7 only", async () => {
            assert.isNotNull(context);
            const scenario = createAllocateScenario({
                seed: 83,
                pool: 8,
                numFullShadowMaps: 1,
                availableCount: 4,
                requests: [
                    [7, 7, 0, 0],
                    [9, 7, 0, 0]
                ]
            });
            await runAllocate({
                scenario,
                ids: [7, 9],
                mode: "normalBin3",
                expectedMappedPages: 2
            });
        });

        it("serial: a local light starts at MinMipLevel and visits every mip", async () => {
            assert.isNotNull(context);
            const scenario = createAllocateScenario({
                seed: 84,
                pool: 16,
                numFullShadowMaps: 1,
                availableCount: 8,
                minMipLevels: [6],
                lightTypes: [1],
                requests: [
                    [VSM_ID, 6, 0, 0],
                    [VSM_ID, 7, 0, 0]
                ]
            });
            await runAllocate({ scenario, ids: [VSM_ID], mode: "serial", expectedMappedPages: 2 });
        });

        it("normalBin3: a local light with MinMipLevel 6 runs the per-lane fallback", async () => {
            assert.isNotNull(context);
            const scenario = createAllocateScenario({
                seed: 85,
                pool: 16,
                numFullShadowMaps: 1,
                availableCount: 8,
                minMipLevels: [6],
                lightTypes: [1],
                requests: [
                    [VSM_ID, 6, 0, 0],
                    [VSM_ID, 7, 0, 0]
                ]
            });
            await runAllocate({
                scenario,
                ids: [VSM_ID],
                mode: "normalBin3",
                expectedMappedPages: 2
            });
        });

        for (const mode of ["serial", "normalBin0"] as const) {
            it(`${mode}: reusing a physical page clears its previous page table entry`, async () => {
                assert.isNotNull(context);
                const scenario = createAllocateScenario({
                    seed: 86,
                    pool: 8,
                    numFullShadowMaps: 1,
                    availableCount: 8,
                    meta: [
                        {
                            physicalPageIndex: 6,
                            flags:
                                VSM_FLAG_ALLOCATED |
                                VSM_FLAG_DYNAMIC_UNCACHED |
                                VSM_FLAG_STATIC_UNCACHED,
                            virtualShadowMapId: VSM_ID,
                            mipLevel: 0,
                            pageAddressX: 100,
                            pageAddressY: 100
                        }
                    ],
                    requests: [[VSM_ID, 0, 0, 0]]
                });
                // Pin the AVAILABLE list to one item (physical page 6) so both the serial and the
                // parallel dispatch are guaranteed to pop that page.
                const lists = scenario.gpuSeeds.get("pageLists") as Int32Array;
                const stride = scenario.layout.physicalPageListStride;
                lists[PHYSICAL_PAGE_LIST_AVAILABLE * stride] = 6;
                lists[PHYSICAL_PAGE_LIST_AVAILABLE * stride + scenario.layout.maxPhysicalPages] = 1;
                scenario.state.physicalPageLists.set(lists);
                const oldTexel = pageTexel(scenario, VSM_ID, 0, 100, 100);
                setPageTableTexel(scenario, oldTexel, 0xdeadbeef, 0xabcdef);
                await runAllocate({
                    scenario,
                    ids: [VSM_ID],
                    mode,
                    expectedMappedPages: 1
                });
            });
        }

        it("serial: secondary requests and uncached projection flags are encoded", async () => {
            assert.isNotNull(context);
            const scenario = createAllocateScenario({
                seed: 87,
                pool: 8,
                numFullShadowMaps: 1,
                availableCount: 4,
                requestFlags: PRIMARY_DETAIL_REQUEST | VSM_FLAG_SECONDARY_REQUEST,
                projectionFlags: VSM_PROJ_FLAG_UNCACHED,
                requests: [[VSM_ID, 0, 3, 3]]
            });
            await runAllocate({ scenario, ids: [VSM_ID], mode: "serial", expectedMappedPages: 1 });
        });

        it("normalBin0: two VSMs in one dispatch", async () => {
            assert.isNotNull(context);
            const scenario = createAllocateScenario({
                seed: 88,
                pool: 16,
                numFullShadowMaps: 2,
                availableCount: 8,
                requests: [
                    [VSM_ID, 0, 0, 0],
                    [VSM_ID, 0, 1, 0],
                    [VSM_ID_B, 0, 0, 0],
                    [VSM_ID_B, 0, 2, 2]
                ],
                lightTypes: [0, 0]
            });
            await runAllocate({
                scenario,
                ids: [VSM_ID, VSM_ID_B],
                mode: "normalBin0",
                expectedMappedPages: 4
            });
        });

        it("serial: the production stats-off kernel (7 storage bindings) allocates", async () => {
            assert.isNotNull(context);
            const scenario = createAllocateScenario({
                seed: 90,
                pool: 8,
                numFullShadowMaps: 1,
                availableCount: 4,
                requests: [
                    [VSM_ID, 0, 0, 0],
                    [VSM_ID, 0, 1, 0]
                ]
            });
            await runAllocate({
                scenario,
                ids: [VSM_ID],
                mode: "serial",
                expectedMappedPages: 2,
                generateStats: false
            });
        });

        it("serial: two VSMs allocate in id order", async () => {
            assert.isNotNull(context);
            const scenario = createAllocateScenario({
                seed: 89,
                pool: 16,
                numFullShadowMaps: 2,
                availableCount: 8,
                requests: [
                    [VSM_ID, 0, 0, 0],
                    [VSM_ID, 0, 1, 0],
                    [VSM_ID_B, 0, 0, 0],
                    [VSM_ID_B, 0, 2, 2]
                ],
                lightTypes: [0, 0]
            });
            await runAllocate({
                scenario,
                ids: [VSM_ID, VSM_ID_B],
                mode: "serial",
                expectedMappedPages: 4
            });
        });
    });

    // -----------------------------------------------------------------------------------------
    // Page-allocation chain (reference/VirtualShadowMapPageManagement.ts buildPageAllocations,
    // restricted to the passes of this step)
    // -----------------------------------------------------------------------------------------
    describe("page allocation chain", () => {
        interface IChainFrame {
            sceneFrameNumber: number;
            /** Pages requested this frame (mip, pageX, pageY) of VSM_ID. */
            requests: Array<[number, number, number]>;
            /** `NextVirtualShadowMapData` offset for the clipmap pan (frame > 0). */
            pageAddressOffset?: [number, number];
            /** Invalidation bits seeded into PrevPageRequestFlags at old page addresses. */
            invalidations?: Array<[number, number, number, number]>;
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
                    [0, 4, 0],
                    [0, 5, 0]
                ]
            },
            {
                sceneFrameNumber: 4,
                requests: [
                    [0, 1, 0],
                    [0, 10, 0],
                    [0, 11, 0],
                    [0, 12, 0],
                    [0, 13, 0]
                ],
                pageAddressOffset: [1, 0],
                // Invalidate the dynamic slice of the page that is requested again after the pan
                // (its frame-1 address was (0,0), the panned address is (1,0)).
                invalidations: [[0, 0, 0, VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC]]
            }
        ];

        async function runChain(mode: "serial" | "normal"): Promise<void> {
            assert.isNotNull(context);
            const scenario = createPageListScenario({
                seed: 91,
                maxPhysicalPages: 16,
                numFullShadowMaps: 1
            });
            // The chain starts from a frame boundary: list counts and rect bounds come from
            // InitPageRectBounds, everything else was cleared by BeginMarkPages.
            const { buffers, uniforms } = createGpuSide(scenario);
            const initKernels = createInitPageRectBoundsKernels(
                buffers,
                uniforms,
                (1 + 0) * VSM_MAX_MIP_LEVELS
            );
            const updateAddressKernels = createUpdatePhysicalPageAddressesKernels(
                buffers,
                uniforms,
                { hasCacheData: true }
            );
            const updatePagesKernels = [
                createUpdatePhysicalPagesKernels(buffers, uniforms, {
                    hasCacheData: false,
                    generateStats: false
                }),
                createUpdatePhysicalPagesKernels(buffers, uniforms, {
                    hasCacheData: true,
                    generateStats: false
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

            /** Clears the per-frame targets (BeginMarkPages). */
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
            };

            const markRequests = (frame: IChainFrame) => {
                const requestFlags = new Uint32Array(scenario.layout.pageRequestFlagsElementCount);
                // requestPage() mutates the gpuSeeds array, so reset it to the cleared frame too;
                // otherwise the previous frame's marks leak into this one.
                scenario.gpuSeeds.set("pageRequestFlags", requestFlags);
                scenario.state.pageRequestFlags.set(requestFlags);
                for (const [mip, pageX, pageY] of frame.requests) {
                    requestPage(scenario, VSM_ID, mip, pageX, pageY);
                }
                buffers.seed("pageRequestFlags", scenario.state.pageRequestFlags);
            };

            const seedPreviousFrame = (frameIndex: number) => {
                if (frameIndex === 0) return;
                const frame = FRAMES[frameIndex];
                // Previous request flags: last frame's live buffer plus manual invalidation bits.
                const prevFlags = new Uint32Array(scenario.state.pageRequestFlags);
                for (const [mip, x, y, flags] of frame.invalidations ?? []) {
                    const texel = pageTexel(scenario, VSM_ID, mip, x, y);
                    prevFlags[texel[1] * scenario.layout.pageTableWidth + texel[0]] |= flags;
                }
                scenario.state.prevPageRequestFlags = prevFlags;
                buffers.seed("prevPageRequestFlags", prevFlags);
                // Both sides start the frame from the SAME previous lists: the twin's canonical
                // output. Letting the GPU continue from its own readback would make the two chains
                // diverge across frames, so the invariant comparison would no longer start from a
                // shared state.
                scenario.state.snapshotListsToPrevious();
                buffers.seed("prevPageLists", scenario.state.prevPhysicalPageLists);
                // NextVirtualShadowMapData: keep VSM_ID, optionally panned.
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
                        `chain append ${emptyToAvailable ? "E->A" : "A->R"} ${
                            counts ? "counts" : "copy"
                        }`
                    );
                };
                await runPass(false);
                await runPass(true);
            };

            const compare = async (label: string, expectedMappedPages: number) => {
                const meta = await readVirtualShadowMapGpuBuffer(context!, buffers, "pageMeta");
                const pageTable = await readVirtualShadowMapGpuBuffer(
                    context!,
                    buffers,
                    "pageTable"
                );
                const pageFlags = await readVirtualShadowMapGpuBuffer(
                    context!,
                    buffers,
                    "pageFlags"
                );
                const pageListsOut = await readVirtualShadowMapGpuBuffer(
                    context!,
                    buffers,
                    "pageLists"
                );

                if (mode === "serial") {
                    // The serial run is bit-exact against the twin, but the mapping count is also
                    // pinned explicitly: a harness regression that leaks pages on both sides at once
                    // (empty page table on both sides) would otherwise stay invisible.
                    const twinMapping = collectPageTableMapping(
                        scenario.state.pageTable,
                        scenario.layout
                    );
                    const gpuMapping = collectPageTableMapping(pageTable, scenario.layout);
                    assert.equal(
                        twinMapping.size,
                        expectedMappedPages,
                        `${label} twin mapped count`
                    );
                    assert.equal(gpuMapping.size, expectedMappedPages, `${label} GPU mapped count`);
                    assertGpuBufferExact(
                        meta,
                        scenario.state.physicalPageMetaData,
                        `${label} meta`
                    );
                    assertGpuBufferExact(pageTable, scenario.state.pageTable, `${label} pageTable`);
                    assertGpuBufferExact(
                        pageFlags,
                        packTwinPageFlagsArena(scenario),
                        `${label} pageFlags`
                    );
                    assertGpuBufferExact(
                        pageListsOut,
                        scenario.state.physicalPageLists,
                        `${label} lists`
                    );
                } else {
                    const twinMapping = collectPageTableMapping(
                        scenario.state.pageTable,
                        scenario.layout
                    );
                    const gpuMapping = collectPageTableMapping(pageTable, scenario.layout);
                    assert.equal(
                        twinMapping.size,
                        expectedMappedPages,
                        `${label} twin mapped count`
                    );
                    assert.equal(gpuMapping.size, expectedMappedPages, `${label} GPU mapped count`);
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
                        `${label} mapped physical page set`
                    );
                    assertGpuBufferExact(
                        pageFlags,
                        packTwinPageFlagsArena(scenario),
                        `${label} pageFlags`
                    );
                    const twinMeta = new Map<string, number>();
                    const gpuMeta = new Map<string, number>();
                    for (let ppi = 0; ppi < scenario.layout.maxPhysicalPages; ++ppi) {
                        const twinFlags =
                            scenario.state.physicalPageMetaData[
                                ppi * scenario.layout.pageMetaStride
                            ];
                        const gpuFlags = meta[ppi * scenario.layout.pageMetaStride];
                        if ((twinFlags & VSM_FLAG_ALLOCATED) !== 0) {
                            twinMeta.set(
                                metaVirtualKey(
                                    scenario.state.physicalPageMetaData,
                                    ppi,
                                    scenario.layout.pageMetaStride
                                ),
                                twinFlags
                            );
                        }
                        if ((gpuFlags & VSM_FLAG_ALLOCATED) !== 0) {
                            gpuMeta.set(
                                metaVirtualKey(meta, ppi, scenario.layout.pageMetaStride),
                                gpuFlags
                            );
                        }
                    }
                    assert.deepEqual(
                        Array.from(gpuMeta.keys()).sort(),
                        Array.from(twinMeta.keys()).sort(),
                        `${label} allocated virtual page set`
                    );
                    for (const [key, flags] of gpuMeta) {
                        assert.equal(flags, twinMeta.get(key), `${label} flags for ${key}`);
                    }
                    // LRU and AVAILABLE are deterministic (per-lane LRU slot writes and the
                    // prefix-sum pack); EMPTY / REQUESTED are wave-order dependent.
                    assertListExact(
                        pageListsOut,
                        scenario.state.physicalPageLists,
                        scenario.layout,
                        PHYSICAL_PAGE_LIST_LRU,
                        `${label} LRU`
                    );
                    assertListExact(
                        pageListsOut,
                        scenario.state.physicalPageLists,
                        scenario.layout,
                        PHYSICAL_PAGE_LIST_AVAILABLE,
                        `${label} AVAILABLE`
                    );
                    for (const list of [PHYSICAL_PAGE_LIST_EMPTY, PHYSICAL_PAGE_LIST_REQUESTED]) {
                        const mismatch = listMismatch(
                            pageListsOut,
                            scenario.state.physicalPageLists,
                            scenario.layout,
                            list
                        );
                        assert.isNull(mismatch, `${label} list ${list}: ${mismatch}`);
                    }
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
                    seedPreviousFrame(frameIndex);

                    // InitPageRectBounds: list counts (and rect bounds).
                    initPageRectBounds(scenario.state, 0, VSM_MAX_MIP_LEVELS);
                    await runKernel(context!, initKernels.normal, `chain init frame ${frameIndex}`);
                    markRequests(frame);

                    const hasCacheData = frameIndex > 0;
                    // UpdatePhysicalPageAddresses.
                    updatePhysicalPageAddresses(scenario.state, hasCacheData);
                    if (hasCacheData) {
                        await runKernel(
                            context!,
                            updateAddressKernels.normal,
                            `chain addresses frame ${frameIndex}`
                        );
                    }
                    // UpdatePhysicalPages.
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
                    // PackAvailablePages.
                    packAvailablePages(scenario.state);
                    await runKernel(
                        context!,
                        mode === "serial" ? packKernels.serial : packKernels.normal,
                        `chain pack frame ${frameIndex}`
                    );
                    // Append EMPTY -> AVAILABLE.
                    await append(true);
                    // AllocateNewPageMappings.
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
                    // Append AVAILABLE -> REQUESTED.
                    await append(false);
                    await compare(`chain frame ${frameIndex} (${mode})`, frame.requests.length);
                }
            } finally {
                buffers.dispose();
            }
        }

        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: three frames (first allocation, cache hit, ageing, pan and invalidation)`, async () => {
                assert.isNotNull(context);
                await runChain(mode);
            });
        }
    });
});
