/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Seeded page-management scenarios for the GPU / CPU-twin differential tests.
 *
 * One seed produces the initial content of every buffer twice: as typed arrays for the GPU
 * (`VirtualShadowMapGpuBuffers.seed`) and as the same values inside the CPU twin's
 * `VirtualShadowMapPageManagementState`. Both sides then run the same call sequence, so any
 * difference after the run is an implementation difference and nothing else.
 */

import {
    type VirtualShadowMapGpuBufferName,
    type VirtualShadowMapGpuBuffers
} from "../../src/composing/vsm/gpu/VirtualShadowMapGpuBuffers";
import {
    type IVirtualShadowMapGpuLayout,
    createVirtualShadowMapGpuLayout
} from "../../src/composing/vsm/gpu/VirtualShadowMapGpuLayout";
import {
    makeEmptyProjectionShaderData,
    VirtualShadowMapPageManagementState as PageManagementState
} from "../../src/composing/vsm/reference/VirtualShadowMapPageManagementState";
import { type IVirtualShadowMapPageManagementLayoutOptions } from "../../src/composing/vsm/reference/VirtualShadowMapPageTableAccess";
import {
    INDEX_NONE,
    PHYSICAL_PAGE_LIST_AVAILABLE,
    PHYSICAL_PAGE_LIST_EMPTY,
    PHYSICAL_PAGE_LIST_LRU,
    PHYSICAL_PAGE_LIST_REQUESTED,
    VSM_LOG2_PAGE_SIZE,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_PAGE_SIZE
} from "../../src/composing/vsm/VirtualShadowMapDefinitions";
import {
    type VirtualShadowMapProjectionShaderData,
    packVirtualShadowMapProjectionShaderData
} from "../../src/composing/vsm/VirtualShadowMapProjectionData";

/** mulberry32: small, deterministic, and good enough for buffer seeding. */
export function createSeededRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Initial list counts; omitted entries use the "fresh frame" defaults. */
export interface IVirtualShadowMapPageScenarioListCounts {
    lru?: number;
    available?: number;
    empty?: number;
    requested?: number;
}

/** Options of {@link createVirtualShadowMapPageScenario}. */
export interface IVirtualShadowMapPageScenarioOptions {
    seed: number;
    /** Requested r.Shadow.Virtual.MaxPhysicalPages (the layout rounds it to the pool row). */
    maxPhysicalPages: number;
    numFullShadowMaps: number;
    /** `VirtualShadowMap.NumSinglePageShadowMaps` (0 keeps the minimal directional clipmap). */
    numSinglePageShadowMaps: number;
    /**
     * Single-page VSM ids to seed (defaults to `0 .. numSinglePageShadowMaps - 1`). ClearPageTable
     * tests use the high ids (127/128/8191) to exercise the single-page level-offset math.
     */
    singlePageVirtualShadowMapIds?: number[];
    /** `NumPageRectsToClear`; defaults to (numFull + numSingle) * MaxMipLevels. */
    numPageRectsToClear?: number;
    pageTableEntriesPerRow?: number;
    /** `ProjectionData.MinMipLevel` per full shadow map. */
    projectionMinMipLevels?: number[];
    /** `ProjectionData.LightType` per full shadow map (0 = directional). */
    projectionLightTypes?: number[];
    listCounts?: IVirtualShadowMapPageScenarioListCounts;
}

/** Everything a test needs to run one scenario on both implementations. */
export interface IVirtualShadowMapPageScenario {
    options: IVirtualShadowMapPageScenarioOptions;
    layout: IVirtualShadowMapGpuLayout;
    twinOptions: IVirtualShadowMapPageManagementLayoutOptions;
    state: PageManagementState;
    /** Initial GPU buffer content, keyed by buffer name. */
    gpuSeeds: Map<VirtualShadowMapGpuBufferName, Uint32Array | Int32Array>;
    numSinglePageShadowMaps: number;
    numFullShadowMaps: number;
    numPageRectsToClear: number;
    fullVirtualShadowMapIds: number[];
    singlePageVirtualShadowMapIds: number[];
    /** Projection data per seeded VSM id. */
    projection: Map<number, VirtualShadowMapProjectionShaderData>;
}

/** Builds the identical initial state for the twin and for the GPU buffers. */
export function createVirtualShadowMapPageScenario(
    options: IVirtualShadowMapPageScenarioOptions
): IVirtualShadowMapPageScenario {
    const random = createSeededRandom(options.seed);
    const randomWord = () => {
        // Avoid 0 so junk content is distinguishable from a cleared texel.
        const value = Math.floor(random() * 0xfffffffe) + 1;
        return value >>> 0;
    };
    const randomInt = (maxExclusive: number) => Math.floor(random() * maxExclusive);

    const twinOptions: IVirtualShadowMapPageManagementLayoutOptions = {
        maxPhysicalPages: options.maxPhysicalPages,
        // 4 pages per pool row keeps the physical page index -> (x, y) row math exercised.
        physicalPoolTextureWidth: 4 * VSM_PAGE_SIZE,
        pageTableEntriesPerRow: options.pageTableEntriesPerRow ?? 1,
        numFullShadowMaps: options.numFullShadowMaps
    };
    const state = new PageManagementState(twinOptions);
    const layout = createVirtualShadowMapGpuLayout({
        maxPhysicalPages: options.maxPhysicalPages,
        physicalPoolTextureWidth: twinOptions.physicalPoolTextureWidth,
        pageTableEntriesPerRow: twinOptions.pageTableEntriesPerRow,
        numFullShadowMaps: options.numFullShadowMaps
    });
    const maxPhysicalPages = layout.maxPhysicalPages;

    const gpuSeeds = new Map<VirtualShadowMapGpuBufferName, Uint32Array | Int32Array>();

    // Page table / page flags / page request flags: junk everywhere so a missed clear shows up.
    const pageTable = new Uint32Array(layout.pageTableElementCount);
    for (let i = 0; i < pageTable.length; ++i) pageTable[i] = randomWord();
    state.pageTable.set(pageTable);
    gpuSeeds.set("pageTable", pageTable);

    const pageRequestFlags = new Uint32Array(layout.pageRequestFlagsElementCount);
    for (let i = 0; i < pageRequestFlags.length; ++i) pageRequestFlags[i] = randomWord();
    state.pageRequestFlags.set(pageRequestFlags);
    gpuSeeds.set("pageRequestFlags", pageRequestFlags);

    const pageFlags = new Uint32Array(layout.pageTableElementCount);
    for (let i = 0; i < pageFlags.length; ++i) pageFlags[i] = randomWord();
    state.pageFlags.set(pageFlags);

    const pageFlagsArena = new Uint32Array(layout.pageFlagsArenaElementCount);
    pageFlagsArena.set(pageFlags);
    gpuSeeds.set("pageFlags", pageFlagsArena);

    for (let level = 1; level < VSM_LOG2_PAGE_SIZE; ++level) {
        const mip = layout.pageFlagsMips[level];
        const twinMip = state.pageFlagMips[level - 1];
        for (let i = 0; i < mip.width * mip.height; ++i) {
            const value = randomWord();
            twinMip.data[i] = value;
            pageFlagsArena[mip.offset + i] = value;
        }
    }

    // Physical page metadata / dirty flags / previous lists: never touched by these three
    // kernels, but seeded so an accidental extra write is caught.
    const pageMeta = new Uint32Array(layout.pageMetaElementCount);
    for (let i = 0; i < pageMeta.length; ++i) pageMeta[i] = randomWord();
    state.physicalPageMetaData.set(pageMeta);
    gpuSeeds.set("pageMeta", pageMeta);

    const dirtyPageFlags = new Uint32Array(layout.dirtyPageFlagsElementCount);
    for (let i = 0; i < dirtyPageFlags.length; ++i) dirtyPageFlags[i] = randomWord();
    state.dirtyPageFlags.set(dirtyPageFlags);
    gpuSeeds.set("dirtyPageFlags", dirtyPageFlags);

    // Page lists: LRU holds a permutation of every physical page (the list starts "full"), the
    // other lists hold random values including INDEX_NONE, and the trailing counters are seeded.
    const pageLists = new Int32Array(layout.pageListsElementCount);
    const listStride = layout.physicalPageListStride;
    const listCounts = options.listCounts ?? {};
    const permutation = Array.from({ length: maxPhysicalPages }, (_, i) => i);
    for (let i = permutation.length - 1; i > 0; --i) {
        const j = randomInt(i + 1);
        [permutation[i], permutation[j]] = [permutation[j], permutation[i]];
    }
    const listValues: Array<{ list: number; count: number; items: (index: number) => number }> = [
        {
            list: PHYSICAL_PAGE_LIST_LRU,
            count: listCounts.lru ?? maxPhysicalPages,
            items: index => (index < permutation.length ? permutation[index] : INDEX_NONE)
        },
        {
            list: PHYSICAL_PAGE_LIST_AVAILABLE,
            count: listCounts.available ?? 0,
            items: index => (random() < 0.2 ? INDEX_NONE : randomInt(maxPhysicalPages))
        },
        {
            list: PHYSICAL_PAGE_LIST_EMPTY,
            count: listCounts.empty ?? 0,
            items: index => (random() < 0.2 ? INDEX_NONE : randomInt(maxPhysicalPages))
        },
        {
            list: PHYSICAL_PAGE_LIST_REQUESTED,
            count: listCounts.requested ?? 0,
            items: index => (random() < 0.2 ? INDEX_NONE : randomInt(maxPhysicalPages))
        }
    ];
    for (const list of listValues) {
        const start = list.list * listStride;
        for (let index = 0; index < maxPhysicalPages; ++index) {
            pageLists[start + index] = list.items(index);
        }
        // Kept raw so overflow guards can be seeded (counts above MaxPhysicalPages are legal).
        pageLists[start + maxPhysicalPages] = list.count;
    }
    state.physicalPageLists.set(pageLists);
    gpuSeeds.set("pageLists", pageLists);

    const prevPageLists = new Int32Array(layout.pageListsElementCount);
    for (let i = 0; i < prevPageLists.length; ++i)
        prevPageLists[i] = randomInt(maxPhysicalPages + 2) - 1;
    state.prevPhysicalPageLists.set(prevPageLists);
    gpuSeeds.set("prevPageLists", prevPageLists);

    // Page rect bounds: junk, including slots that the sentinel differs from.
    const uncachedPageRectBounds = new Uint32Array(layout.pageRectElementCount);
    const allocatedPageRectBounds = new Uint32Array(layout.pageRectElementCount);
    for (let i = 0; i < uncachedPageRectBounds.length; ++i) {
        uncachedPageRectBounds[i] = randomWord();
        allocatedPageRectBounds[i] = randomWord();
    }
    state.uncachedPageRectBounds.set(uncachedPageRectBounds);
    state.allocatedPageRectBounds.set(allocatedPageRectBounds);
    gpuSeeds.set("uncachedPageRectBounds", uncachedPageRectBounds);
    gpuSeeds.set("allocatedPageRectBounds", allocatedPageRectBounds);

    // Stats / indirect args / page selection buffers: seeded for the same reason as pageMeta.
    const stats = new Uint32Array(layout.statsElementCount);
    for (let i = 0; i < stats.length; ++i) stats[i] = randomWord();
    // The GPU buffer covers VSM_STAT_NUM + 2 * MaxPageAreaDiagnosticSlots (90), the twin models the
    // 26 named stat slots only.
    state.stats.set(stats.subarray(0, state.stats.length));
    gpuSeeds.set("stats", stats);

    // Projection data for the full shadow maps and for the single-page ids the tests use.
    const projection = new Map<number, VirtualShadowMapProjectionShaderData>();
    const fullVirtualShadowMapIds: number[] = [];
    for (let index = 0; index < options.numFullShadowMaps; ++index) {
        const id = VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + index;
        fullVirtualShadowMapIds.push(id);
        const data = makeEmptyProjectionShaderData();
        data.MinMipLevel = options.projectionMinMipLevels?.[index] ?? 0;
        data.LightType = options.projectionLightTypes?.[index] ?? 0;
        state.setProjectionData(id, data);
        projection.set(id, data);
    }
    const singlePageVirtualShadowMapIds =
        options.singlePageVirtualShadowMapIds ??
        Array.from({ length: options.numSinglePageShadowMaps }, (_, index) => index);

    // VirtualShadowMapIds SRV content: full maps first, then the single-page maps.
    const vsmIds = new Uint32Array(layout.vsmIdsElementCount);
    const ids = [...fullVirtualShadowMapIds, ...singlePageVirtualShadowMapIds];
    for (let index = 0; index < ids.length; ++index) vsmIds[index] = ids[index];
    gpuSeeds.set("vsmIds", vsmIds);

    const numPageRectsToClear =
        options.numPageRectsToClear ??
        (options.numFullShadowMaps + options.numSinglePageShadowMaps) * VSM_MAX_MIP_LEVELS;

    return {
        options,
        layout,
        twinOptions,
        state,
        gpuSeeds,
        numSinglePageShadowMaps: options.numSinglePageShadowMaps,
        numFullShadowMaps: options.numFullShadowMaps,
        numPageRectsToClear,
        fullVirtualShadowMapIds,
        singlePageVirtualShadowMapIds,
        projection
    };
}

/** Seeds the GPU buffers with the scenario's twin-identical content. */
export function seedVirtualShadowMapGpuBuffers(
    buffers: VirtualShadowMapGpuBuffers,
    scenario: IVirtualShadowMapPageScenario
): void {
    for (const [name, values] of scenario.gpuSeeds) {
        buffers.seed(name, values);
    }
    for (const [id, data] of scenario.projection) {
        buffers.seedProjectionData(id, packVirtualShadowMapProjectionShaderData(data));
    }
}

/** Packs the twin's page flags + mip levels into the arena layout for comparison. */
export function packTwinPageFlagsArena(scenario: IVirtualShadowMapPageScenario): Uint32Array {
    const { layout, state } = scenario;
    const arena = new Uint32Array(layout.pageFlagsArenaElementCount);
    arena.set(state.pageFlags, 0);
    for (let level = 1; level < VSM_LOG2_PAGE_SIZE; ++level) {
        const mip = layout.pageFlagsMips[level];
        arena.set(
            state.pageFlagMips[level - 1].data.subarray(0, mip.width * mip.height),
            mip.offset
        );
    }
    return arena;
}

/** A list's items plus its count, for readable assertions. */
export function readTwinPhysicalPageList(
    scenario: IVirtualShadowMapPageScenario,
    pageList: number
): { items: Int32Array; count: number } {
    const stride = scenario.layout.physicalPageListStride;
    const start = pageList * stride;
    return {
        items: scenario.state.physicalPageLists.slice(
            start,
            start + scenario.layout.maxPhysicalPages
        ),
        count: scenario.state.physicalPageLists[start + scenario.layout.maxPhysicalPages]
    };
}
