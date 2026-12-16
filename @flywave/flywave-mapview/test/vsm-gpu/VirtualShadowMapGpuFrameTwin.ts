/* Copyright (C) 2025 flywave.gl contributors */

/**
 * CPU twin orchestration and full-state comparison for the per-frame VSM page management orchestrator.
 *
 * The twin drives the phase-1/2 CPU transcriptions in exactly the order UE runs the passes (see the
 * UE order table in `VirtualShadowMapArrayCacheManager.ts`): frame clears, InitPageRectBounds, page
 * marking, the BuildPageAllocations chain, UpdateHZB, PostRender. It is an independent N-version
 * implementation: it never reads a GPU buffer, it only consumes the same frame description the GPU
 * orchestrator used (`IVirtualShadowMapArrayFrameData` + the synthetic device-Z values).
 *
 * Comparison strength (the phase's audit conclusions):
 *   - outputs written "thread i -> slot i", or reduced with min/max/OR, are compared bit-exactly in
 *     both dispatch modes;
 *   - outputs whose *positions* are chosen by an atomic counter are compared as multisets of
 *     virtual pages (normal mode), or bit-exactly when the counter order is the twin's serialization
 *     (serial mode).
 */

import { assert } from "chai";

import { type VirtualShadowMapGpuBuffers } from "../../src/composing/vsm/gpu/VirtualShadowMapGpuBuffers";
import {
    type IVirtualShadowMapGpuLayout,
    VSM_GPU_STAT_DEFERRED_RECEIVER_MASK,
    VSM_GPU_STAT_DEFERRED_STATIC_CACHE_COPY
} from "../../src/composing/vsm/gpu/VirtualShadowMapGpuLayout";
import {
    generateHierarchicalPageFlags,
    propagateMappedMips
} from "../../src/composing/vsm/reference/VirtualShadowMapPageManagement";
import {
    type IVsmNextVirtualShadowMapData,
    VirtualShadowMapPageManagementState
} from "../../src/composing/vsm/reference/VirtualShadowMapPageManagementState";
import {
    type IVirtualShadowMapPageMarkingTwinContext,
    createVirtualShadowMapPageMarkingTwinContext,
    generatePageFlagsFromPixels,
    markCoarsePages
} from "../../src/composing/vsm/reference/VirtualShadowMapPageMarkingReference";
import {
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
    type IVirtualShadowMapArrayFrameData,
    type VirtualShadowMapArray
} from "../../src/composing/vsm/VirtualShadowMapArray";
import {
    PHYSICAL_PAGE_LIST_AVAILABLE,
    PHYSICAL_PAGE_LIST_EMPTY,
    PHYSICAL_PAGE_LIST_LRU,
    PHYSICAL_PAGE_LIST_REQUESTED,
    VSM_FLAG_ALLOCATED,
    VSM_MAX_MIP_LEVELS,
    VSM_PAGE_TABLE_TEX2D_SIZE_X
} from "../../src/composing/vsm/VirtualShadowMapDefinitions";
import {
    ShadowDecodePageTable,
    VirtualShadowMapHandle
} from "../../src/composing/vsm/VirtualShadowMapPageAccess";
import { decodeVirtualShadowMapProjectionShaderData } from "../../src/composing/vsm/VirtualShadowMapProjectionData";
import { GetVirtualShadowMapCvarInt } from "../../src/composing/vsm/VirtualShadowMapSettings";
import {
    type IGpuBufferMismatch,
    type IVirtualShadowMapGpuTestContext,
    assertGpuBufferExact,
    findGpuBufferMismatches,
    readVirtualShadowMapGpuBuffer
} from "./VirtualShadowMapGpuTestUtils";
import { createTwinPixelInputs } from "./VirtualShadowMapMarkingScenario";

/** `VSM_PAGE_MARKING_GROUP_SIZE_XY` in the twin (64 threads per group). */
const TWIN_MARKING_THREADS_PER_GROUP = 64;

/** Snapshot of every GPU buffer the orchestrator touches. */
export interface IVirtualShadowMapGpuFrameReadback {
    pageTable: Uint32Array;
    pageFlags: Uint32Array;
    pageRequestFlags: Uint32Array;
    pageMeta: Uint32Array;
    pageLists: Int32Array;
    dirtyPageFlags: Uint32Array;
    uncachedPageRectBounds: Uint32Array;
    allocatedPageRectBounds: Uint32Array;
    initArgs: Uint32Array;
    hzbArgs: Uint32Array;
    pagesToInit: Uint32Array;
    pagesForHZB: Uint32Array;
    pagePool: Uint32Array;
    stats: Uint32Array;
}

/** Reads every buffer of the orchestrator's array. */
export async function readVirtualShadowMapFrameBuffers(
    context: IVirtualShadowMapGpuTestContext,
    buffers: VirtualShadowMapGpuBuffers
): Promise<IVirtualShadowMapGpuFrameReadback> {
    return {
        pageTable: (await readVirtualShadowMapGpuBuffer(
            context,
            buffers,
            "pageTable"
        )) as Uint32Array,
        pageFlags: (await readVirtualShadowMapGpuBuffer(
            context,
            buffers,
            "pageFlags"
        )) as Uint32Array,
        pageRequestFlags: (await readVirtualShadowMapGpuBuffer(
            context,
            buffers,
            "pageRequestFlags"
        )) as Uint32Array,
        pageMeta: (await readVirtualShadowMapGpuBuffer(
            context,
            buffers,
            "pageMeta"
        )) as Uint32Array,
        pageLists: (await readVirtualShadowMapGpuBuffer(
            context,
            buffers,
            "pageLists"
        )) as Int32Array,
        dirtyPageFlags: (await readVirtualShadowMapGpuBuffer(
            context,
            buffers,
            "dirtyPageFlags"
        )) as Uint32Array,
        uncachedPageRectBounds: (await readVirtualShadowMapGpuBuffer(
            context,
            buffers,
            "uncachedPageRectBounds"
        )) as Uint32Array,
        allocatedPageRectBounds: (await readVirtualShadowMapGpuBuffer(
            context,
            buffers,
            "allocatedPageRectBounds"
        )) as Uint32Array,
        initArgs: (await readVirtualShadowMapGpuBuffer(
            context,
            buffers,
            "initArgs"
        )) as Uint32Array,
        hzbArgs: (await readVirtualShadowMapGpuBuffer(context, buffers, "hzbArgs")) as Uint32Array,
        pagesToInit: (await readVirtualShadowMapGpuBuffer(
            context,
            buffers,
            "pagesToInit"
        )) as Uint32Array,
        pagesForHZB: (await readVirtualShadowMapGpuBuffer(
            context,
            buffers,
            "pagesForHZB"
        )) as Uint32Array,
        pagePool: (await readVirtualShadowMapGpuBuffer(
            context,
            buffers,
            "pagePool"
        )) as Uint32Array,
        stats: (await readVirtualShadowMapGpuBuffer(context, buffers, "stats")) as Uint32Array
    };
}

/**
 * Twin orchestrator: the same per-frame sequence against `VirtualShadowMapPageManagementState`.
 *
 * The twin's own previous-frame buffers are snapshotted at the end of each frame, exactly like the
 * GPU's ping-pong (the caller feeds the GPU readback back into `updateFrame`).
 */
export class VirtualShadowMapFrameTwin {
    readonly state: VirtualShadowMapPageManagementState;
    readonly array: VirtualShadowMapArray;

    private m_markingContext: IVirtualShadowMapPageMarkingTwinContext | null = null;

    constructor(array: VirtualShadowMapArray) {
        this.array = array;
        this.state = new VirtualShadowMapPageManagementState({
            maxPhysicalPages: array.maxPhysicalPages,
            physicalPoolTextureWidth:
                (array.layout.pageManagement.uniforms.PhysicalPageRowMask + 1) * 128,
            pageTableEntriesPerRow: array.layout.pageTableWidth / VSM_PAGE_TABLE_TEX2D_SIZE_X,
            numFullShadowMaps: array.numFullShadowMaps,
            allocatePhysicalPagePool: true
        });
        this.state.numSinglePageShadowMaps = array.numSinglePageShadowMaps;
    }

    /** Runs one frame of the twin; `deviceZ` is the same synthetic depth the GPU marking reads. */
    runFrame(frame: IVirtualShadowMapArrayFrameData, deviceZ: Float32Array, width: number): void {
        const state = this.state;

        // ---- BeginMarkPages clears -----------------------------------------------------------
        state.pageTable.fill(0);
        state.pageFlags.fill(0);
        for (const mip of state.pageFlagMips) mip.data.fill(0);
        state.pageRequestFlags.fill(0);
        state.dirtyPageFlags.fill(0);
        state.stats.fill(0);
        state.initializePagesIndirectArgs.set([0, 1, 1]);
        state.pagesForHZBIndirectArgs.set([0, 1, 1, 0, 0, 1, 1, 0]);
        state.physicalPagesToInitialize.fill(0);
        state.physicalPagesForHZB.fill(0);

        // ---- Frame inputs --------------------------------------------------------------------
        state.pass.sceneFrameNumber = frame.sceneFrameNumber;
        state.pass.maxPageAgeSinceLastRequest = this.array.config.maxPageAgeSinceLastRequest;
        state.pass.bDynamicPageInvalidation = 1;
        state.pass.bAllocateViaLRU = this.array.config.cacheAllocateViaLRU ? 1 : 0;
        state.pass.deferredInvalidationBudget = this.array.config.deferredInvalidationBudget;
        state.pass.bUseClearedFlags = this.array.config.useClearedFlags ? 1 : 0;
        state.pass.bForceFullHZBUpdate = this.array.config.forceFullHZBUpdate ? 1 : 0;
        state.staticHZBArrayIndex = this.array.config.staticHZBArrayIndex;

        state.projectionData.clear();
        for (const id of frame.perPageIds) {
            // `GetDataIndex()` is the VSM id, and the buffer is laid out by id (368 bytes each).
            state.setProjectionData(
                id,
                decodeVirtualShadowMapProjectionShaderData(
                    frame.projectionData,
                    VirtualShadowMapHandle.MakeFromId(id)
                )
            );
        }
        state.nextVirtualShadowMapData = frame.nextData.map(
            (entry): IVsmNextVirtualShadowMapData => ({
                flags: entry.flags,
                nextVirtualShadowMapId: entry.nextVirtualShadowMapId,
                pageAddressOffset: [entry.pageAddressOffset[0], entry.pageAddressOffset[1]]
            })
        );

        // ---- UpdatePhysicalPageAddresses (ShadowSceneRenderer.cpp:797-803, before BeginMarkPages)
        // Runs after this frame's NextData/ProjectionData inputs are in place, before the clears.
        updatePhysicalPageAddresses(state, frame.cacheDataAvailable);

        // ---- InitPageRectBounds ---------------------------------------------------------------
        const numPageRects =
            (this.array.numFullShadowMaps + this.array.numSinglePageShadowMaps) *
            VSM_MAX_MIP_LEVELS;
        initPageRectBounds(state, this.array.numSinglePageShadowMaps, numPageRects);

        // ---- Page marking (coarse first, exactly like BeginMarkPages) -------------------------
        this.m_markingContext = createVirtualShadowMapPageMarkingTwinContext(
            state,
            frame.projectionData,
            frame.pageMarkingView
        );
        markCoarsePages(
            this.m_markingContext,
            this.array.numFullShadowMaps,
            this.array.numSinglePageShadowMaps,
            Array.from(frame.perPageIds),
            GetVirtualShadowMapCvarInt(
                this.array.config.cvarValues,
                "r.Shadow.Virtual.MarkCoarsePagesDirectional"
            )
        );
        generatePageFlagsFromPixels(
            this.m_markingContext,
            createTwinPixelInputs(deviceZ, width),
            Array.from(frame.directionalLightIds)
        );

        // ---- BuildPageAllocations -------------------------------------------------------------
        const hasCacheData = frame.cacheDataAvailable;
        updatePhysicalPages(state, hasCacheData);
        packAvailablePages(state);
        appendPhysicalPageLists(state, true, false);
        appendPhysicalPageLists(state, true, true);
        for (const id of frame.perPageIds) {
            allocateNewPageMappingsForVirtualShadowMap(
                state,
                VirtualShadowMapHandle.MakeFromId(id)
            );
        }
        generateHierarchicalPageFlags(state);
        if (this.array.numFullShadowMaps > 0) {
            for (const id of frame.perPageIds) {
                propagateMappedMips(state, VirtualShadowMapHandle.MakeFromId(id));
            }
        }
        selectPagesToInitialize(state);
        initializePhysicalPagesIndirect(state);
        appendPhysicalPageLists(state, false, false);
        appendPhysicalPageLists(state, false, true);

        // ---- UpdateHZB selection (HZB build passes are phase 6) -------------------------------
        if (this.array.config.useHzbOcclusion) {
            selectPagesForHZBAndUpdateDirtyFlags(state);
        }

        // ---- PostRender ----------------------------------------------------------------------
        updateAndClearDirtyFlagsCS(state);

        // Ping-pong: the next frame reads these as PrevPageRequestFlags / PrevPhysicalPageLists.
        state.prevPageRequestFlags = new Uint32Array(state.pageRequestFlags);
        state.snapshotListsToPrevious();
    }
}

// ---------------------------------------------------------------------------------------------
// Comparison helpers
// ---------------------------------------------------------------------------------------------

/** Full 92-slot stats expectation (named stats + both port-only guard slots). */
export function expectedFrameStatsBuffer(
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

/** Compressed page-flag arena (base + mips) of the twin. */
function packTwinPageFlags(state: VirtualShadowMapPageManagementState): Uint32Array {
    const arena = new Uint32Array(
        state.pageFlags.length +
            state.pageFlagMips.reduce((sum, mip) => sum + mip.width * mip.height, 0)
    );
    arena.set(state.pageFlags, 0);
    let offset = state.pageFlags.length;
    for (const mip of state.pageFlagMips) {
        arena.set(mip.data, offset);
        offset += mip.width * mip.height;
    }
    return arena;
}

/** Virtual page key of one physical page's metadata. */
function metaVirtualKey(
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

interface IPageTableEntry {
    physicalPageIndex: number;
    secondary: boolean;
    validForRendering: boolean;
    lodOffset: number;
}

/** Virtual texel -> decoded page table entry. */
function collectPageTableMapping(
    table: Uint32Array | Int32Array,
    layout: IVirtualShadowMapGpuLayout
): Map<number, IPageTableEntry> {
    const result = new Map<number, IPageTableEntry>();
    for (let index = 0; index < table.length; ++index) {
        const value = table[index] >>> 0;
        if (value === 0) continue;
        const decoded = ShadowDecodePageTable(value);
        if (!decoded.bAnyLODValid) continue;
        result.set(index, {
            physicalPageIndex: vsmPhysicalPageAddressToIndex(layout.pageManagement, [
                decoded.PhysicalAddress.x,
                decoded.PhysicalAddress.y
            ]),
            secondary: decoded.bIsSecondaryRequest,
            validForRendering: decoded.bThisLODValidForRendering,
            lodOffset: decoded.LODOffset
        });
    }
    return result;
}

/** Allocated metadata entries keyed by virtual page; duplicate keys are a hard failure. */
function metaMapOf(
    meta: Uint32Array | Int32Array,
    layout: IVirtualShadowMapGpuLayout,
    label: string
): Map<string, number> {
    const map = new Map<string, number>();
    for (
        let physicalPageIndex = 0;
        physicalPageIndex < layout.maxPhysicalPages;
        ++physicalPageIndex
    ) {
        const flags = meta[physicalPageIndex * layout.pageMetaStride] >>> 0;
        if ((flags & VSM_FLAG_ALLOCATED) === 0) continue;
        const key = metaVirtualKey(meta, physicalPageIndex, layout.pageMetaStride);
        assert.isFalse(map.has(key), `${label}: duplicate metadata virtual key ${key}`);
        map.set(key, flags);
    }
    return map;
}

/** Multiset of the virtual pages whose pool slice was fully cleared (pairing independent). */
function clearedVirtualKeyMultiset(
    pool: Uint32Array | Int32Array,
    meta: Uint32Array | Int32Array,
    layout: IVirtualShadowMapGpuLayout
): string[] {
    const keys: string[] = [];
    for (let arrayIndex = 0; arrayIndex < 2; ++arrayIndex) {
        for (let page = 0; page < layout.maxPhysicalPages; ++page) {
            const base = (arrayIndex * layout.maxPhysicalPages + page) * layout.pageArea;
            let cleared = true;
            for (let i = 0; i < layout.pageArea; ++i) {
                if (pool[base + i] >>> 0 !== 0) {
                    cleared = false;
                    break;
                }
            }
            if (!cleared) continue;
            keys.push(metaVirtualKey(meta, page, layout.pageMetaStride));
        }
    }
    return keys.sort();
}

/** Multiset of the virtual pages behind an atomic-counter-selected page list. */
function selectedVirtualKeyMultiset(
    list: Uint32Array | Int32Array,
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
        keys.push(metaVirtualKey(meta, page, layout.pageMetaStride) + (isStatic ? "/S" : "/D"));
    }
    return keys.sort();
}

/** Pairing-independent shape of one physical page list. */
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
            keys.push(metaVirtualKey(meta, item, layout.pageMetaStride));
        }
    }
    return { count, empty, keys: keys.sort() };
}

/** Result of one comparison: mismatch counters per buffer class, for the report table. */
export interface IVirtualShadowMapFrameCompareResult {
    label: string;
    mode: "serial" | "normal";
    checked: string[];
    mismatchCount: number;
}

const index = (mismatches: IGpuBufferMismatch[]) => mismatches.length;

function expectExact(
    actual: ArrayLike<number>,
    expected: ArrayLike<number>,
    label: string
): number {
    const mismatches = findGpuBufferMismatches(actual, expected);
    assert.deepEqual(
        mismatches,
        [],
        `${label}: ${mismatches.length} mismatch(es); first: ${JSON.stringify(
            mismatches[0] ?? null
        )}`
    );
    return index(mismatches);
}

/**
 * Bit-exact comparison of every buffer (serial mode).
 *
 * Every buffer in this list is order-independent: "thread i writes slot i" (page table, meta,
 * rect bounds, dirty flags, args), a min/max/OR reduction (page flags, rect bounds), or a counter
 * whose final value is the sum of its increments (args, stats). The page lists are bit-exact only
 * because the serial kernels reproduce the twin's atomic order.
 */
export function compareVirtualShadowMapFrameSerial(
    label: string,
    layout: IVirtualShadowMapGpuLayout,
    gpu: IVirtualShadowMapGpuFrameReadback,
    twin: VirtualShadowMapPageManagementState,
    expectStats: boolean
): IVirtualShadowMapFrameCompareResult {
    const checked: string[] = [];
    let mismatches = 0;
    const exact = (name: string, actual: ArrayLike<number>, expected: ArrayLike<number>) => {
        mismatches += expectExact(actual, expected, `${label} ${name}`);
        checked.push(name);
    };

    exact("pageRequestFlags", gpu.pageRequestFlags, twin.pageRequestFlags);
    exact("pageMeta", gpu.pageMeta, twin.physicalPageMetaData);
    exact("pageLists", gpu.pageLists, twin.physicalPageLists);
    exact("pageFlags", gpu.pageFlags, packTwinPageFlags(twin));
    exact("pageTable", gpu.pageTable, twin.pageTable);
    exact("dirtyPageFlags", gpu.dirtyPageFlags, twin.dirtyPageFlags);
    exact("uncachedPageRectBounds", gpu.uncachedPageRectBounds, twin.uncachedPageRectBounds);
    exact("allocatedPageRectBounds", gpu.allocatedPageRectBounds, twin.allocatedPageRectBounds);
    exact("initArgs", gpu.initArgs, twin.initializePagesIndirectArgs);
    exact("hzbArgs", gpu.hzbArgs, twin.pagesForHZBIndirectArgs);
    exact("pagesToInit", gpu.pagesToInit, twin.physicalPagesToInitialize);
    exact("pagesForHZB", gpu.pagesForHZB, twin.physicalPagesForHZB);
    exact("pagePool", gpu.pagePool, twin.physicalPagePool!);
    if (expectStats) {
        exact("stats", gpu.stats, expectedFrameStatsBuffer(layout, twin.stats));
    } else {
        exact("stats", gpu.stats, new Uint32Array(layout.statsElementCount));
    }
    // Guard slots must be zero in every mode, every frame (phase 3/5 deferrals).
    assert.equal(gpu.stats[VSM_GPU_STAT_DEFERRED_STATIC_CACHE_COPY], 0, `${label} guard 90`);
    assert.equal(gpu.stats[VSM_GPU_STAT_DEFERRED_RECEIVER_MASK], 0, `${label} guard 91`);

    return { label, mode: "serial", checked, mismatchCount: mismatches };
}

/**
 * Comparison of every buffer in normal (parallel) mode.
 *
 * Bit-exact: page flags (OR/max), rect bounds (min/max), dirty flags (slot i), pageRequestFlags
 * (same value at the same texel), the indirect args (counter sums) and stats (counter sums).
 * Multiset + count: pagesToInit / pagesForHZB / page lists / cleared pool slices, whose positions or
 * values depend on the wave-order allocation pairing. Page table: mapped virtual texel set and the
 * secondary / valid-for-rendering / LODOffset bits are pairing independent; the physical page is
 * compared as a multiset, with an injectivity check restricted to LODOffset == 0 entries (only those
 * are one-to-one mappings of a virtual page).
 */
export function compareVirtualShadowMapFrameNormal(
    label: string,
    layout: IVirtualShadowMapGpuLayout,
    gpu: IVirtualShadowMapGpuFrameReadback,
    twin: VirtualShadowMapPageManagementState,
    expectStats: boolean
): IVirtualShadowMapFrameCompareResult {
    const checked: string[] = [];
    let mismatches = 0;

    // Bit-exact reductions.
    mismatches += expectExact(gpu.pageFlags, packTwinPageFlags(twin), `${label} pageFlags`);
    checked.push("pageFlags");
    mismatches += expectExact(
        gpu.uncachedPageRectBounds,
        twin.uncachedPageRectBounds,
        `${label} uncachedPageRectBounds`
    );
    checked.push("uncachedPageRectBounds");
    mismatches += expectExact(
        gpu.allocatedPageRectBounds,
        twin.allocatedPageRectBounds,
        `${label} allocatedPageRectBounds`
    );
    checked.push("allocatedPageRectBounds");
    mismatches += expectExact(gpu.dirtyPageFlags, twin.dirtyPageFlags, `${label} dirtyPageFlags`);
    checked.push("dirtyPageFlags");
    mismatches += expectExact(
        gpu.pageRequestFlags,
        twin.pageRequestFlags,
        `${label} pageRequestFlags`
    );
    checked.push("pageRequestFlags");
    mismatches += expectExact(gpu.initArgs, twin.initializePagesIndirectArgs, `${label} initArgs`);
    checked.push("initArgs");
    mismatches += expectExact(gpu.hzbArgs, twin.pagesForHZBIndirectArgs, `${label} hzbArgs`);
    checked.push("hzbArgs");

    if (expectStats) {
        mismatches += expectExact(
            gpu.stats,
            expectedFrameStatsBuffer(layout, twin.stats),
            `${label} stats`
        );
    } else {
        mismatches += expectExact(
            gpu.stats,
            new Uint32Array(layout.statsElementCount),
            `${label} stats`
        );
    }
    checked.push("stats");
    assert.equal(gpu.stats[VSM_GPU_STAT_DEFERRED_STATIC_CACHE_COPY], 0, `${label} guard 90`);
    assert.equal(gpu.stats[VSM_GPU_STAT_DEFERRED_RECEIVER_MASK], 0, `${label} guard 91`);

    // Page table: virtual keys and per-entry bits.
    const gpuMapping = collectPageTableMapping(gpu.pageTable, layout);
    const twinMapping = collectPageTableMapping(twin.pageTable, layout);
    assert.deepEqual(
        Array.from(gpuMapping.keys()).sort((a, b) => a - b),
        Array.from(twinMapping.keys()).sort((a, b) => a - b),
        `${label} pageTable mapped virtual texels`
    );
    for (const [texel, entry] of gpuMapping) {
        const expected = twinMapping.get(texel)!;
        assert.equal(entry.secondary, expected.secondary, `${label} pageTable secondary @${texel}`);
        assert.equal(
            entry.validForRendering,
            expected.validForRendering,
            `${label} pageTable validForRendering @${texel}`
        );
        assert.equal(entry.lodOffset, expected.lodOffset, `${label} pageTable LODOffset @${texel}`);
    }
    checked.push("pageTable(virtual keys + bits)");
    // Physical page assignment: physical identity is pairing dependent (the AVAILABLE list's tail
    // is ordered by wave-order EMPTY pushes), so only range and injectivity are checked here.
    for (const entry of gpuMapping.values()) {
        assert.isBelow(
            entry.physicalPageIndex,
            layout.maxPhysicalPages,
            `${label} physical page index in range`
        );
    }
    const gpuDirect = Array.from(gpuMapping.values())
        .filter(entry => entry.lodOffset === 0)
        .map(entry => entry.physicalPageIndex);
    assert.equal(
        new Set(gpuDirect).size,
        gpuDirect.length,
        `${label} each LODOffset==0 physical page is used once`
    );
    checked.push("pageTable(physical multiset + injective direct mappings)");

    // Metadata: the set of allocated virtual pages and their physical flags.
    const gpuMeta = metaMapOf(gpu.pageMeta, layout, `${label} GPU meta`);
    const twinMeta = metaMapOf(twin.physicalPageMetaData, layout, `${label} twin meta`);
    assert.deepEqual(
        Array.from(gpuMeta.keys()).sort(),
        Array.from(twinMeta.keys()).sort(),
        `${label} allocated virtual page set`
    );
    for (const [key, flags] of gpuMeta) {
        assert.equal(flags, twinMeta.get(key), `${label} meta flags for ${key}`);
    }
    checked.push("pageMeta(virtual keys + flags)");

    // Lists: count / INDEX_NONE count / virtual membership.
    for (const list of [
        PHYSICAL_PAGE_LIST_LRU,
        PHYSICAL_PAGE_LIST_AVAILABLE,
        PHYSICAL_PAGE_LIST_EMPTY,
        PHYSICAL_PAGE_LIST_REQUESTED
    ]) {
        const actual = listVirtualShape(gpu.pageLists, gpu.pageMeta, layout, list);
        const expected = listVirtualShape(
            twin.physicalPageLists,
            twin.physicalPageMetaData,
            layout,
            list
        );
        assert.equal(actual.count, expected.count, `${label} list ${list} count`);
        assert.equal(actual.empty, expected.empty, `${label} list ${list} INDEX_NONE entries`);
        assert.deepEqual(actual.keys, expected.keys, `${label} list ${list} virtual membership`);
    }
    checked.push("pageLists(virtual shape)");

    // Selected page lists: multiset of virtual pages behind the atomic-counter slots.
    const initSlots = (gpu.initArgs[0] >>> 0) / 16;
    const twinInitSlots = (twin.initializePagesIndirectArgs[0] >>> 0) / 16;
    assert.equal(initSlots, twinInitSlots, `${label} init group count`);
    assert.deepEqual(
        selectedVirtualKeyMultiset(gpu.pagesToInit, gpu.pageMeta, layout, initSlots),
        selectedVirtualKeyMultiset(
            twin.physicalPagesToInitialize,
            twin.physicalPageMetaData,
            layout,
            twinInitSlots
        ),
        `${label} pagesToInit virtual multiset`
    );
    const hzbSlots = (gpu.hzbArgs[0] >>> 0) / 16;
    const twinHzbSlots = (twin.pagesForHZBIndirectArgs[0] >>> 0) / 16;
    assert.equal(hzbSlots, twinHzbSlots, `${label} HZB group count`);
    assert.deepEqual(
        selectedVirtualKeyMultiset(gpu.pagesForHZB, gpu.pageMeta, layout, hzbSlots),
        selectedVirtualKeyMultiset(
            twin.physicalPagesForHZB,
            twin.physicalPageMetaData,
            layout,
            twinHzbSlots
        ),
        `${label} pagesForHZB virtual multiset`
    );
    checked.push("pagesToInit/pagesForHZB(virtual multisets)");

    // Pool: the same virtual pages were fully cleared.
    assert.deepEqual(
        clearedVirtualKeyMultiset(gpu.pagePool, gpu.pageMeta, layout),
        clearedVirtualKeyMultiset(twin.physicalPagePool!, twin.physicalPageMetaData, layout),
        `${label} cleared virtual pages`
    );
    checked.push("pagePool(cleared virtual multiset)");

    return { label, mode: "normal", checked, mismatchCount: mismatches };
}

/** Threads per page-marking group used by the twin (kept for the report's cross-check). */
export const VSM_TWIN_MARKING_THREADS_PER_GROUP = TWIN_MARKING_THREADS_PER_GROUP;

/** Re-exported for the test's guard assertions. */
export { assertGpuBufferExact };
