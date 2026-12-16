/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    beginMarkPages,
    generateHierarchicalPageFlags,
    postRender,
    propagateMappedMips,
    snapshotFrameToPrevious,
    updatePhysicalPageAddressesPass,
    virtualShadowMapMarkPageDirty,
    VSM_MARK_PAGE_DIRTY_FLAG_INVALIDATE_DYNAMIC
} from "../src/composing/vsm/reference/VirtualShadowMapPageManagement";
import {
    type IVsmTexture2D,
    makeEmptyProjectionShaderData,
    VirtualShadowMapPageManagementState
} from "../src/composing/vsm/reference/VirtualShadowMapPageManagementState";
import {
    type Int2,
    calcPageOffset,
    calcPageTableLevelOffset,
    createPageManagementLayout,
    getPageTableTexelIndex,
    shadowDecodePageTable
} from "../src/composing/vsm/reference/VirtualShadowMapPageTableAccess";
import {
    allocateNewPageMappingsForVirtualShadowMap,
    appendPhysicalPageLists,
    clearPageTableForVirtualShadowMap,
    getPhysicalPagePoolIndex,
    initializePhysicalPagesIndirect,
    initPageRectBounds,
    packAvailablePages,
    pushPhysicalPageList,
    selectPagesToInitialize,
    updatePhysicalPages
} from "../src/composing/vsm/reference/VirtualShadowMapPhysicalPageManagement";
import {
    INDEX_NONE,
    VSM_EXTENDED_FLAG_ANY_INITIALIZED,
    VSM_EXTENDED_FLAG_DYNAMIC_DIRTY,
    VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED,
    VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC,
    VSM_EXTENDED_FLAG_INVALIDATE_STATIC,
    VSM_EXTENDED_FLAG_STATIC_DIRTY,
    VSM_EXTENDED_FLAG_STATIC_INITIALIZED,
    VSM_EXTENDED_FLAG_UNREFERENCED,
    VSM_EXTENDED_FLAG_VIEW_UNCACHED,
    VSM_FLAG_ALLOCATED,
    VSM_FLAG_AUX_MASK,
    VSM_FLAG_DETAIL_GEOMETRY,
    VSM_FLAG_DYNAMIC_UNCACHED,
    VSM_FLAG_PRIMARY_REQUEST,
    VSM_FLAG_STATIC_UNCACHED,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_NEXT_FLAG_KEEP_PAGE,
    VSM_PACKED_CLIP_LEVEL_BIAS,
    VSM_PROJ_FLAG_UNCACHED,
    VSM_STAT_ALLOCATED_NEW,
    VSM_STAT_EMPTY_PAGES,
    VSM_STAT_NUM_PAGES_TO_CLEAR,
    VSM_STAT_REQUESTED_THIS_FRAME_PAGES
} from "../src/composing/vsm/VirtualShadowMapDefinitions";
import { VirtualShadowMapHandle } from "../src/composing/vsm/VirtualShadowMapPageAccess";
import { type VirtualShadowMapProjectionShaderData } from "../src/composing/vsm/VirtualShadowMapProjectionData";

/**
 * UE 5.8.4 Virtual Shadow Map page management, CPU twin
 * (`r.Shadow.Virtual.Cache=0` minimal loop: directional clipmap, dynamic pages, no static
 * cache slices).
 *
 * Every expected value below is derived by hand from the UE shader logic; the comments cite
 * `file:line` of the source statement that produces it. The twin itself is only used to run
 * the transcription - expected values are never read back out of the implementation.
 *
 * Scale: MaxPhysicalPages = 16 (pool texture 2048 x 128 texels -> 16 x 1 pages), page table
 * atlas 4 entries per row (512 x 192 texels). The first full VSM id is 8192, so its page table
 * block starts at texel (128, 0) (VirtualShadowMapPageAccessCommon.ush:127-147).
 */

const VSM_ID = VSM_MAX_SINGLE_PAGE_SHADOW_MAPS; // 8192, first full (non single-page) VSM
const VSM_ID_B = VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 1; // 8193, second full VSM
const VSM_ID_C = VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 2; // 8194, third full VSM
const MAX_PHYSICAL_PAGES = 16;
/** Pool texture width in texels: 16 pages of 128 texels per row (2048 / 128 = 16). */
const PHYSICAL_POOL_TEXTURE_WIDTH = 16 * 128;
const PHYSICAL_PAGES_PER_ROW = 16;
const PAGE_TABLE_ENTRIES_PER_ROW = 4; // PageTableRowShift = 2, PageTableRowMask = 3
const PAGE_TABLE_BLOCK_X = 128; // VSM_ID -> full id 1 -> 1 * 128

/**
 * Request flags produced by the page marking passes for a primary, detail-geometry request
 * (VirtualShadowMapPageMarking.ush:104: VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY |
 * VSM_FLAG_PRIMARY_REQUEST = 1 | 8 | 16 = 25).
 */
const PRIMARY_DETAIL_REQUEST =
    VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_PRIMARY_REQUEST;
/** VirtualShadowMapPageMarking.ush:822: VSM_FLAG_ALLOCATED | VSM_FLAG_PRIMARY_REQUEST. */
const PRIMARY_ONLY_REQUEST = VSM_FLAG_ALLOCATED | VSM_FLAG_PRIMARY_REQUEST;

/** VSM_FLAG_AUX_MASK part of a primary detail request (24). */
const PRIMARY_DETAIL_AUX = PRIMARY_DETAIL_REQUEST & VSM_FLAG_AUX_MASK;
/** VSM_FLAG_AUX_MASK part of a primary-only request (16). */
const PRIMARY_ONLY_AUX = PRIMARY_ONLY_REQUEST & VSM_FLAG_AUX_MASK;

/**
 * Fresh allocation page flags (VirtualShadowMapPhysicalPageManagement.usf:512):
 * VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED | VSM_FLAG_STATIC_UNCACHED | RequestAuxFlags
 * = 1 | 2 | 4 | 24 = 31.
 */
const FRESH_ALLOCATION_FLAGS =
    VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED | VSM_FLAG_STATIC_UNCACHED | PRIMARY_DETAIL_AUX;

/** SelectPagesToInitialize adds INITIALIZED|DIRTY for both slices (.usf:886, :901) = 960. */
const CLEARED_FLAGS =
    VSM_EXTENDED_FLAG_STATIC_INITIALIZED |
    VSM_EXTENDED_FLAG_STATIC_DIRTY |
    VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED |
    VSM_EXTENDED_FLAG_DYNAMIC_DIRTY;

/** Cached page re-requested with no invalidation: ALLOCATED | aux (.usf:317, :421). */
const CACHED_PAGE_FLAGS = VSM_FLAG_ALLOCATED | PRIMARY_DETAIL_AUX;

function makeState(
    options: {
        maxPhysicalPages?: number;
        numFullShadowMaps?: number;
        pageTableEntriesPerRow?: number;
        allocatePhysicalPagePool?: boolean;
    } = {}
): VirtualShadowMapPageManagementState {
    // The constructor installs makeDefaultPassParameters(); tests mutate `state.pass` per frame.
    return new VirtualShadowMapPageManagementState({
        maxPhysicalPages: options.maxPhysicalPages ?? MAX_PHYSICAL_PAGES,
        physicalPoolTextureWidth: PHYSICAL_POOL_TEXTURE_WIDTH,
        pageTableEntriesPerRow: options.pageTableEntriesPerRow ?? PAGE_TABLE_ENTRIES_PER_ROW,
        numFullShadowMaps: options.numFullShadowMaps ?? 1,
        allocatePhysicalPagePool: options.allocatePhysicalPagePool
    });
}

/** Test-side scan: physical page whose metadata maps (vsmId, mip, pageAddress). */
function findPhysicalPage(
    state: VirtualShadowMapPageManagementState,
    virtualShadowMapId: number,
    mipLevel: number,
    pageAddress: Int2
): number {
    for (let pageIndex = 0; pageIndex < state.layout.maxPhysicalPages; ++pageIndex) {
        if ((state.getMetaFlags(pageIndex) & VSM_FLAG_ALLOCATED) === 0) {
            continue;
        }
        if (state.getMetaVirtualShadowMapId(pageIndex) !== virtualShadowMapId) {
            continue;
        }
        if (state.getMetaMipLevel(pageIndex) !== mipLevel) {
            continue;
        }
        const address = state.getMetaPageAddress(pageIndex);
        if (address[0] === pageAddress[0] && address[1] === pageAddress[1]) {
            return pageIndex;
        }
    }
    return -1;
}

/** Page table texel for a virtual page (CalcPageOffset). */
function pageTableTexel(
    state: VirtualShadowMapPageManagementState,
    virtualShadowMapId: number,
    mipLevel: number,
    pageAddress: Int2
): number {
    return getPageTableTexelIndex(
        state.layout,
        calcPageOffset(
            state.layout,
            VirtualShadowMapHandle.MakeFromId(virtualShadowMapId),
            mipLevel,
            pageAddress
        )
    );
}

function readPageTableEntry(
    state: VirtualShadowMapPageManagementState,
    virtualShadowMapId: number,
    mipLevel: number,
    pageAddress: Int2
): number {
    return state.pageTable[pageTableTexel(state, virtualShadowMapId, mipLevel, pageAddress)];
}

function readPageFlagEntry(
    state: VirtualShadowMapPageManagementState,
    virtualShadowMapId: number,
    mipLevel: number,
    pageAddress: Int2
): number {
    return state.pageFlags[pageTableTexel(state, virtualShadowMapId, mipLevel, pageAddress)];
}

/** Seeds PageRequestFlags the way the (out of scope) page marking passes would. */
function writePageRequest(
    state: VirtualShadowMapPageManagementState,
    pageAddress: Int2,
    flags: number,
    virtualShadowMapId: number = VSM_ID
): void {
    state.pageRequestFlags[pageTableTexel(state, virtualShadowMapId, 0, pageAddress)] = flags;
}

/** Seeds metadata for a physical page exactly like a previous frame would have left it. */
function seedPhysicalPage(
    state: VirtualShadowMapPageManagementState,
    physicalPageIndex: number,
    flags: number,
    virtualShadowMapId: number,
    mipLevel: number,
    pageAddress: Int2,
    lastRequestedSceneFrameNumber: number
): void {
    state.setMetaFlags(physicalPageIndex, flags);
    state.setMetaVirtualShadowMapId(physicalPageIndex, virtualShadowMapId);
    state.setMetaMipLevel(physicalPageIndex, mipLevel);
    state.setMetaPageAddress(physicalPageIndex, pageAddress);
    state.setMetaLastRequestedSceneFrameNumber(physicalPageIndex, lastRequestedSceneFrameNumber);
}

/** Seeds PrevPhysicalPageLists with a full REQUESTED list in the given order. */
function seedPrevRequestedList(
    state: VirtualShadowMapPageManagementState,
    order: readonly number[]
): void {
    assert.lengthOf(order, state.layout.maxPhysicalPages);
    const start = state.getPhysicalPageListStart(3 /* PHYSICAL_PAGE_LIST_REQUESTED */);
    for (let index = 0; index < order.length; ++index) {
        state.prevPhysicalPageLists[start + index] = order[index];
    }
    state.prevPhysicalPageLists[start + state.layout.maxPhysicalPages] =
        state.layout.maxPhysicalPages;
}

/** Identity list [0..count-1]. */
function identityOrder(count: number): number[] {
    return Array.from({ length: count }, (_, index) => index);
}

/** Seeds the prev->next virtual shadow map mapping so cached pages survive the next frame. */
function seedNextDataKeepPage(
    state: VirtualShadowMapPageManagementState,
    pageAddressOffset: Int2
): void {
    state.nextVirtualShadowMapData[VSM_ID] = {
        flags: VSM_NEXT_FLAG_KEEP_PAGE,
        nextVirtualShadowMapId: VSM_ID,
        pageAddressOffset
    };
}

interface IFrameOptions {
    hasCacheData: boolean;
    sceneFrameNumber: number;
    virtualShadowMapIds?: number[];
}

/**
 * The frame is split into the three groups of passes of BuildPageAllocations so tests can
 * observe intermediate list state. The overall order matches ShadowSceneRenderer.cpp:794-898
 * and FVirtualShadowMapArray::BuildPageAllocations (VirtualShadowMapArray.cpp:3227-3552).
 */
function runFramePrefix(
    state: VirtualShadowMapPageManagementState,
    requests: Array<{ page: Int2; flags: number }>,
    options: IFrameOptions
): void {
    const ids = options.virtualShadowMapIds ?? [VSM_ID];
    state.pass.sceneFrameNumber = options.sceneFrameNumber;

    postRender(state);
    updatePhysicalPageAddressesPass(state, options.hasCacheData);
    beginMarkPages(state, ids);
    for (const request of requests) {
        writePageRequest(state, request.page, request.flags);
    }

    // UpdatePhysicalPages, PackAvailablePages, Append(EMPTY->AVAILABLE)
    updatePhysicalPages(state, options.hasCacheData);
    packAvailablePages(state);
    appendPhysicalPageLists(state, true, false);
    appendPhysicalPageLists(state, true, true);
}

/** AllocateNewPageMappings, GenerateHierarchicalPageFlags, PropagateMappedMips. */
function runFrameAllocate(
    state: VirtualShadowMapPageManagementState,
    options: IFrameOptions
): void {
    const ids = options.virtualShadowMapIds ?? [VSM_ID];
    for (const virtualShadowMapId of ids) {
        allocateNewPageMappingsForVirtualShadowMap(
            state,
            VirtualShadowMapHandle.MakeFromId(virtualShadowMapId)
        );
    }
    generateHierarchicalPageFlags(state);
    if (state.numFullShadowMaps > 0) {
        for (const virtualShadowMapId of ids) {
            propagateMappedMips(state, VirtualShadowMapHandle.MakeFromId(virtualShadowMapId));
        }
    }
}

/** SelectPagesToInitialize, InitializePhysicalPagesIndirect, Append(AVAILABLE->REQUESTED). */
function runFrameFinish(state: VirtualShadowMapPageManagementState, options: IFrameOptions): void {
    selectPagesToInitialize(state);
    initializePhysicalPagesIndirect(state);
    appendPhysicalPageLists(state, false, false);
    appendPhysicalPageLists(state, false, true);
    snapshotFrameToPrevious(state);
}

/** One full frame (prefix + allocate + finish). */
function runFrame(
    state: VirtualShadowMapPageManagementState,
    requests: Array<{ page: Int2; flags: number }>,
    options: IFrameOptions
): void {
    runFramePrefix(state, requests, options);
    runFrameAllocate(state, options);
    runFrameFinish(state, options);
}

function readList(state: VirtualShadowMapPageManagementState, pageList: number): number[] {
    const count = state.getPhysicalPageListCount(pageList);
    const items: number[] = [];
    for (let index = 0; index < count; ++index) {
        items.push(state.getPhysicalPageListItem(pageList, index));
    }
    return items;
}

interface IProjectionOverrides {
    lightType?: number;
    flags?: number;
    minMipLevel?: number;
    clipmapLevel?: number;
    clipmapLevelIndex?: number;
    clipmapLevelCountRemaining?: number;
    clipmapCornerRelativeOffset?: Int2;
}

/**
 * Builds the packed FVirtualShadowMapProjectionShaderData the page management kernels consume
 * (VirtualShadowMapProjectionStructs.ush:14-56). The clipmap fields are packed like the
 * shader's decode expects (VirtualShadowMapProjectionStructs.ush:90-103):
 * `(ClipmapLevel + VSM_PACKED_CLIP_LEVEL_BIAS) << 16 | ClipmapLevelIndex << 8 |
 * ClipmapLevelCountRemaining`.
 */
function makeProjection(
    overrides: IProjectionOverrides = {}
): VirtualShadowMapProjectionShaderData {
    const data = makeEmptyProjectionShaderData();
    if (overrides.lightType !== undefined) {
        data.LightType = overrides.lightType;
    }
    if (overrides.flags !== undefined) {
        data.Flags = overrides.flags;
    }
    if (overrides.minMipLevel !== undefined) {
        data.MinMipLevel = overrides.minMipLevel;
    }
    if (overrides.clipmapLevelCountRemaining !== undefined) {
        data.ClipmapLevel_ClipmapLevelCountRemaining =
            ((((overrides.clipmapLevel ?? 0) + VSM_PACKED_CLIP_LEVEL_BIAS) << 16) |
                ((overrides.clipmapLevelIndex ?? 0) << 8) |
                (overrides.clipmapLevelCountRemaining & 0xff)) >>>
            0;
    }
    if (overrides.clipmapCornerRelativeOffset !== undefined) {
        data.ClipmapCornerRelativeOffset = {
            X: overrides.clipmapCornerRelativeOffset[0],
            Y: overrides.clipmapCornerRelativeOffset[1]
        };
    }
    return data;
}

const page = (x: number, y: number): Int2 => [x, y];

describe("VirtualShadowMapPageManagement (UE 5.8.4 CPU twin)", function () {
    describe("first frame allocation", function () {
        it("maps four requested pages to four distinct uncached physical pages", function () {
            const state = makeState();
            const requests = [
                { page: page(0, 0), flags: PRIMARY_DETAIL_REQUEST },
                { page: page(1, 0), flags: PRIMARY_DETAIL_REQUEST },
                { page: page(0, 1), flags: PRIMARY_DETAIL_REQUEST },
                { page: page(1, 1), flags: PRIMARY_DETAIL_REQUEST }
            ];
            const options: IFrameOptions = { hasCacheData: false, sceneFrameNumber: 0 };

            runFramePrefix(state, requests, options);
            // First frame: every LRU entry is INDEX_NONE (.usf:462-472), so PackAvailablePages
            // yields an empty AVAILABLE list and the EMPTY->AVAILABLE append puts all 16 pages
            // back (.usf:743-751).
            assert.equal(state.getPhysicalPageListCount(1), MAX_PHYSICAL_PAGES);
            assert.equal(state.getPhysicalPageListCount(3), 0);

            runFrameAllocate(state, options);

            // One AVAILABLE entry consumed per allocation (.usf:487)
            assert.equal(state.getPhysicalPageListCount(1), MAX_PHYSICAL_PAGES - 4);
            assert.equal(state.getPhysicalPageListCount(3), 4);

            const assigned: number[] = [];
            for (const request of requests) {
                const entry = shadowDecodePageTable(
                    readPageTableEntry(state, VSM_ID, 0, request.page)
                );
                assert.isTrue(entry.anyLODValid, "bAnyLODValid (ShadowEncodePageTable)");
                assert.isTrue(entry.thisLODValid, "mapped at this LOD (LODOffset == 0)");
                assert.isTrue(
                    entry.thisLODValidForRendering,
                    "fresh allocations are always valid for rendering (.usf:515)"
                );
                assert.isFalse(entry.isSecondaryRequest);
                // The exact bit pattern is pinned by the seeded-AVAILABLE test below; here the
                // assignment order is the GPU scheduler's choice, so only the decoded meaning is
                // asserted.
                const physicalPage =
                    entry.physicalAddress[1] * PHYSICAL_PAGES_PER_ROW + entry.physicalAddress[0];
                assigned.push(physicalPage);
                // OutPageFlags = ALLOCATED | DYNAMIC_UNCACHED | STATIC_UNCACHED | aux (.usf:512)
                assert.equal(
                    readPageFlagEntry(state, VSM_ID, 0, request.page),
                    FRESH_ALLOCATION_FLAGS
                );
                assert.equal(FRESH_ALLOCATION_FLAGS, 31);
                // Flags | LastRequested | VSM id | mip | page (.usf:525-529)
                assert.equal(state.getMetaVirtualShadowMapId(physicalPage), VSM_ID);
                assert.equal(state.getMetaMipLevel(physicalPage), 0);
                assert.deepEqual(state.getMetaPageAddress(physicalPage), request.page);
                assert.equal(state.getMetaLastRequestedSceneFrameNumber(physicalPage), 0);
            }
            assert.equal(state.stats[VSM_STAT_ALLOCATED_NEW], 4);
            // PopPhysicalPageList hands out distinct pages (.usf:487, :90-105)
            assert.equal(new Set(assigned).size, 4);
            // REQUESTED holds exactly the allocated pages before the final append (.usf:493)
            assert.sameMembers(readList(state, 3), assigned);
            assert.equal(state.stats[VSM_STAT_REQUESTED_THIS_FRAME_PAGES], 4);
            // UpdatePhysicalPages pushed every pool page to EMPTY on the first frame (.usf:465)
            assert.equal(state.stats[VSM_STAT_EMPTY_PAGES], MAX_PHYSICAL_PAGES);

            runFrameFinish(state, options);

            // SelectPagesToInitialize ORs in INITIALIZED|DIRTY for each slice (.usf:905)
            for (const physicalPage of assigned) {
                assert.equal(state.getMetaFlags(physicalPage), 31 | CLEARED_FLAGS);
                assert.equal(31 | CLEARED_FLAGS, 991);
            }
            // SelectPagesToInitialize emitted a static + dynamic clear for each page (.usf:884)
            assert.equal(state.stats[VSM_STAT_NUM_PAGES_TO_CLEAR], 8);
            // GenerateHierarchicalPageFlags rect bounds over pages (0,0)..(1,1) (.usf:196-210)
            assert.deepEqual(state.getPageRectBounds("allocated", VSM_ID, 0), [0, 0, 1, 1]);
            assert.deepEqual(state.getPageRectBounds("uncached", VSM_ID, 0), [0, 0, 1, 1]);

            // The final AVAILABLE->REQUESTED append builds next frame's LRU: the four requested
            // pages come first, then the remaining 12 (.usf:743-751)
            const requested = readList(state, 3);
            assert.equal(requested.length, MAX_PHYSICAL_PAGES);
            assert.equal(new Set(requested).size, MAX_PHYSICAL_PAGES);
            assert.sameMembers(requested.slice(0, 4), assigned);
        });

        it("encodes the page table entry for a hand-seeded AVAILABLE order", function () {
            const state = makeState();
            // beginMarkPages clears the lists and resets the counters; the test then seeds the
            // AVAILABLE list directly instead of relying on the first-frame EMPTY path.
            beginMarkPages(state, [VSM_ID]);
            const requests: Int2[] = [page(0, 0), page(1, 0), page(0, 1), page(1, 1)];
            for (const request of requests) {
                writePageRequest(state, request, PRIMARY_DETAIL_REQUEST);
            }
            // PopPhysicalPageList reads the list from the end (.usf:96-104), so seeding
            // [15, 14, ..., 0] hands out 0, 1, 2, 3 in allocation order.
            state.setPhysicalPageListCount(1, MAX_PHYSICAL_PAGES);
            for (let index = 0; index < MAX_PHYSICAL_PAGES; ++index) {
                state.setPhysicalPageListItem(1, index, MAX_PHYSICAL_PAGES - 1 - index);
            }

            allocateNewPageMappingsForVirtualShadowMap(
                state,
                VirtualShadowMapHandle.MakeFromId(VSM_ID)
            );

            // (PhysicalPage.y << 10) | PhysicalPage.x | 0xC0000000
            // physical 0 -> (0,0), 1 -> (1,0), 2 -> (2,0), 3 -> (3,0)
            assert.equal(readPageTableEntry(state, VSM_ID, 0, page(0, 0)), 0xc0000000);
            assert.equal(readPageTableEntry(state, VSM_ID, 0, page(1, 0)), 0xc0000001);
            assert.equal(readPageTableEntry(state, VSM_ID, 0, page(0, 1)), 0xc0000002);
            assert.equal(readPageTableEntry(state, VSM_ID, 0, page(1, 1)), 0xc0000003);
            for (const request of requests) {
                assert.equal(readPageFlagEntry(state, VSM_ID, 0, request), FRESH_ALLOCATION_FLAGS);
            }
            for (let physicalPage = 0; physicalPage < 4; ++physicalPage) {
                assert.equal(state.getMetaFlags(physicalPage), FRESH_ALLOCATION_FLAGS);
                assert.deepEqual(state.getMetaPageAddress(physicalPage), requests[physicalPage]);
            }
            assert.deepEqual(readList(state, 3), [0, 1, 2, 3]);
            assert.equal(state.getPhysicalPageListCount(1), MAX_PHYSICAL_PAGES - 4);
        });

        it("selects and clears the physical pages, static slice emitted first", function () {
            const state = makeState();
            runFrame(state, [{ page: page(3, 4), flags: PRIMARY_DETAIL_REQUEST }], {
                hasCacheData: false,
                sceneFrameNumber: 0
            });

            const physicalPage = findPhysicalPage(state, VSM_ID, 0, page(3, 4));
            assert.isAtLeast(physicalPage, 0);

            // EmitPageToProcess: TILES_PER_PAGE_1D = 16 groups per emitted page (.usf:842)
            assert.equal(state.initializePagesIndirectArgs[0], 2 * 16);
            // Static page is emitted as PhysicalPageIndex + MaxPhysicalPages (.usf:884)
            assert.equal(state.physicalPagesToInitialize[0], physicalPage + MAX_PHYSICAL_PAGES);
            assert.equal(state.physicalPagesToInitialize[1], physicalPage);

            // STATIC_UNCACHED is set on a fresh allocation (.usf:512), so
            // InitializePhysicalPagesIndirectCS clears both slices to zero (.usf:1009-1016).
            assert.isNotNull(state.physicalPagePool);
            const pool = state.physicalPagePool!;
            const pageArea = 128 * 128;
            for (let arrayIndex = 0; arrayIndex < 2; ++arrayIndex) {
                const base = getPhysicalPagePoolIndex(
                    state,
                    (physicalPage & (PHYSICAL_PAGES_PER_ROW - 1)) * 128,
                    (physicalPage >> 4) * 128,
                    arrayIndex
                );
                let nonZero = 0;
                for (let texel = 0; texel < pageArea; ++texel) {
                    if (pool[base + texel] !== 0) {
                        nonZero += 1;
                    }
                }
                assert.equal(nonZero, 0, `physical page slice ${arrayIndex} cleared`);
            }
        });
    });

    describe("physical page list overflow", function () {
        it("rejects a push past the list capacity instead of overwriting the counter", function () {
            const state = makeState();
            const pageList = 3; // PHYSICAL_PAGE_LIST_REQUESTED
            state.setPhysicalPageListCount(pageList, MAX_PHYSICAL_PAGES - 1);

            // Offset 15 < MaxPhysicalPages -> stored normally (.usf:78-81)
            assert.isTrue(pushPhysicalPageList(state, pageList, 42));
            assert.equal(state.getPhysicalPageListItem(pageList, MAX_PHYSICAL_PAGES - 1), 42);
            assert.equal(state.getPhysicalPageListCount(pageList), MAX_PHYSICAL_PAGES);

            // Offset 16 == MaxPhysicalPages -> the guard rejects it (.usf:78, :84-86). The
            // counter keeps incrementing, but it must NOT be overwritten by the page index
            // (which is what `Offset <= MaxPhysicalPages` would do).
            assert.isFalse(pushPhysicalPageList(state, pageList, 43));
            assert.equal(state.getPhysicalPageListCount(pageList), MAX_PHYSICAL_PAGES + 1);
            assert.equal(
                state.getPhysicalPageListItem(pageList, MAX_PHYSICAL_PAGES),
                MAX_PHYSICAL_PAGES + 1
            );
        });
    });

    describe("cache hit", function () {
        it("re-requested pages stay cached, keep REQUESTED order and are not reallocated", function () {
            const state = makeState();
            // Previous frame left this REQUESTED (== next frame's LRU input) order.
            const previousOrder = [3, 1, 2, 0, ...identityOrder(MAX_PHYSICAL_PAGES).slice(4)];
            const assignments: Array<[number, Int2]> = [
                [3, page(0, 0)],
                [1, page(1, 0)],
                [2, page(0, 1)],
                [0, page(1, 1)]
            ];
            for (const [physicalPage, pageAddress] of assignments) {
                seedPhysicalPage(
                    state,
                    physicalPage,
                    FRESH_ALLOCATION_FLAGS | VSM_EXTENDED_FLAG_ANY_INITIALIZED,
                    VSM_ID,
                    0,
                    pageAddress,
                    0
                );
            }
            seedPrevRequestedList(state, previousOrder);
            seedNextDataKeepPage(state, [0, 0]);
            state.pass.sceneFrameNumber = 1;
            state.pass.maxPageAgeSinceLastRequest = 2;

            // UpdatePhysicalPageAddresses keeps the cached metadata (KEEP_PAGE, zero offset)
            updatePhysicalPageAddressesPass(state, true);
            for (const [physicalPage] of assignments) {
                assert.equal(
                    state.getMetaFlags(physicalPage),
                    FRESH_ALLOCATION_FLAGS | VSM_EXTENDED_FLAG_ANY_INITIALIZED
                );
            }

            beginMarkPages(state, [VSM_ID]);
            for (const [, pageAddress] of assignments) {
                writePageRequest(state, pageAddress, PRIMARY_DETAIL_REQUEST);
            }
            updatePhysicalPages(state, true);

            // Cached page flags: ALLOCATED | aux, no UNCACHED bits (.usf:317-421)
            for (const [, pageAddress] of assignments) {
                assert.equal(readPageFlagEntry(state, VSM_ID, 0, pageAddress), CACHED_PAGE_FLAGS);
                // Not rendered this frame: bPageValidForRendering == false (.usf:442, :452)
                const entry = shadowDecodePageTable(
                    readPageTableEntry(state, VSM_ID, 0, pageAddress)
                );
                assert.isTrue(entry.anyLODValid);
                assert.isFalse(entry.thisLODValidForRendering);
            }
            // Initialized flags survive (.usf:427); no new allocations
            for (const [physicalPage] of assignments) {
                assert.equal(
                    state.getMetaFlags(physicalPage),
                    CACHED_PAGE_FLAGS | VSM_EXTENDED_FLAG_ANY_INITIALIZED
                );
            }
            assert.equal(state.stats[VSM_STAT_ALLOCATED_NEW], 0);

            // REQUESTED receives the four pages in the previous frame's order (.usf:389, :472).
            // The push order comes from whichever thread processes the slot, so the GPU result
            // is a permutation of this set: assert the multiset, not the order.
            const requested = readList(state, 3);
            assert.lengthOf(requested, 4);
            assert.sameMembers(requested, [3, 1, 2, 0]);
        });

        it("packs unreferenced pages into AVAILABLE preserving LRU order", function () {
            const state = makeState();
            const previousOrder = [3, 1, 2, 0, ...identityOrder(MAX_PHYSICAL_PAGES).slice(4)];
            const kept: Array<[number, Int2]> = [
                [3, page(0, 0)],
                [1, page(1, 0)],
                [2, page(0, 1)],
                [0, page(1, 1)]
            ];
            for (const [physicalPage, pageAddress] of kept) {
                seedPhysicalPage(
                    state,
                    physicalPage,
                    CACHED_PAGE_FLAGS | VSM_EXTENDED_FLAG_ANY_INITIALIZED,
                    VSM_ID,
                    0,
                    pageAddress,
                    0
                );
            }
            seedPrevRequestedList(state, previousOrder);
            seedNextDataKeepPage(state, [0, 0]);
            state.pass.sceneFrameNumber = 1;
            state.pass.maxPageAgeSinceLastRequest = 2;

            updatePhysicalPageAddressesPass(state, true);
            beginMarkPages(state, [VSM_ID]);
            updatePhysicalPages(state, true);

            // Nothing was requested: the four live pages are kept but marked UNREFERENCED
            // (.usf:306) and keep their LRU slots (.usf:472).
            for (let index = 0; index < 4; ++index) {
                assert.equal(state.getPhysicalPageListItem(0, index), previousOrder[index]);
                const flags = state.getMetaFlags(previousOrder[index]);
                assert.equal(
                    flags & VSM_EXTENDED_FLAG_UNREFERENCED,
                    VSM_EXTENDED_FLAG_UNREFERENCED
                );
            }
            for (let index = 4; index < MAX_PHYSICAL_PAGES; ++index) {
                assert.equal(state.getPhysicalPageListItem(0, index), INDEX_NONE);
            }

            // PackAvailablePages copies the non-INDEX_NONE LRU entries in order (.usf:685-722).
            // The order is inherited from the hand-seeded LRU, not from thread scheduling.
            packAvailablePages(state);
            assert.deepEqual(readList(state, 1), [3, 1, 2, 0]);
        });
    });

    describe("unreferenced pages and ageing", function () {
        it("keeps unreferenced pages until MaxPageAgeSinceLastRequest, then expires them", function () {
            const state = makeState();
            const firstPages = [page(0, 0), page(1, 0), page(0, 1), page(1, 1)];
            runFrame(
                state,
                firstPages.map(pageAddress => ({
                    page: pageAddress,
                    flags: PRIMARY_DETAIL_REQUEST
                })),
                { hasCacheData: false, sceneFrameNumber: 0 }
            );
            const oldPhysicalPages = firstPages.map(pageAddress =>
                findPhysicalPage(state, VSM_ID, 0, pageAddress)
            );
            for (const physicalPage of oldPhysicalPages) {
                assert.isAtLeast(physicalPage, 0);
            }

            // Frame 2: two different pages are requested; old pages age 2 - 0 = 2 <= 2
            seedNextDataKeepPage(state, [0, 0]);
            runFrame(
                state,
                [
                    { page: page(2, 0), flags: PRIMARY_DETAIL_REQUEST },
                    { page: page(3, 0), flags: PRIMARY_DETAIL_REQUEST }
                ],
                { hasCacheData: true, sceneFrameNumber: 2 }
            );

            for (const physicalPage of oldPhysicalPages) {
                // NextPhysicalFlags = PrevPhysicalFlags | UNREFERENCED (.usf:306)
                const flags = state.getMetaFlags(physicalPage);
                assert.equal(
                    flags & VSM_EXTENDED_FLAG_UNREFERENCED,
                    VSM_EXTENDED_FLAG_UNREFERENCED
                );
                assert.equal(flags & VSM_FLAG_ALLOCATED, VSM_FLAG_ALLOCATED);
                assert.equal(
                    flags & VSM_EXTENDED_FLAG_ANY_INITIALIZED,
                    VSM_EXTENDED_FLAG_ANY_INITIALIZED
                );
            }
            // Only ALLOCATED is written to the hierarchical page flags (.usf:313)
            for (const pageAddress of firstPages) {
                assert.equal(readPageFlagEntry(state, VSM_ID, 0, pageAddress), VSM_FLAG_ALLOCATED);
            }
            // Rect bounds: only the uncached pages count (.usf:204)
            assert.deepEqual(state.getPageRectBounds("uncached", VSM_ID, 0), [2, 0, 3, 0]);
            assert.deepEqual(state.getPageRectBounds("allocated", VSM_ID, 0), [0, 0, 3, 1]);

            // Frame 4: age 4 - 0 = 4 > 2 -> the old pages become invalid (.usf:291) and are
            // pushed to EMPTY (.usf:465), then appended to the AVAILABLE tail (.usf:743-751)
            seedNextDataKeepPage(state, [0, 0]);
            runFrame(
                state,
                [
                    { page: page(2, 0), flags: PRIMARY_DETAIL_REQUEST },
                    { page: page(3, 0), flags: PRIMARY_DETAIL_REQUEST }
                ],
                { hasCacheData: true, sceneFrameNumber: 4 }
            );

            for (const physicalPage of oldPhysicalPages) {
                assert.equal(state.getMetaFlags(physicalPage), 0);
            }
            const requested = readList(state, 3);
            assert.equal(requested.length, MAX_PHYSICAL_PAGES);
            // No physical page is lost or duplicated in the final LRU list (.usf:754-769)
            const requestedSet = new Set(requested);
            assert.equal(requestedSet.size, MAX_PHYSICAL_PAGES);
            for (const physicalPage of oldPhysicalPages) {
                assert.isTrue(requestedSet.has(physicalPage));
            }
        });
    });

    describe("pool exhaustion", function () {
        it("leaves excess requests unmapped instead of overflowing the pool", function () {
            const state = makeState();
            const requests: Array<{ page: Int2; flags: number }> = [];
            for (let x = 0; x < 20; ++x) {
                requests.push({ page: page(x, 0), flags: PRIMARY_DETAIL_REQUEST });
            }
            const options: IFrameOptions = { hasCacheData: false, sceneFrameNumber: 0 };
            runFramePrefix(state, requests, options);
            runFrameAllocate(state, options);

            // PopPhysicalPageList keeps decrementing past zero (.usf:96-104), so the four
            // failed pops leave AVAILABLE at -4; AppendPhysicalPageLists clamps with
            // max(0, ...) and copies nothing (.usf:743)
            assert.equal(state.getPhysicalPageListCount(1), -4);

            runFrameFinish(state, options);

            let mappedCount = 0;
            let unmappedCount = 0;
            for (const request of requests) {
                const entry = shadowDecodePageTable(
                    readPageTableEntry(state, VSM_ID, 0, request.page)
                );
                if (entry.anyLODValid) {
                    mappedCount += 1;
                } else {
                    unmappedCount += 1;
                    // AllocateNewPageMappings writes nothing on overflow (.usf:531-538)
                    assert.equal(readPageTableEntry(state, VSM_ID, 0, request.page), 0);
                    assert.equal(readPageFlagEntry(state, VSM_ID, 0, request.page), 0);
                }
            }
            assert.equal(mappedCount, MAX_PHYSICAL_PAGES);
            assert.equal(unmappedCount, 4);
            assert.equal(state.stats[VSM_STAT_ALLOCATED_NEW], MAX_PHYSICAL_PAGES);

            const requested = readList(state, 3);
            assert.equal(requested.length, MAX_PHYSICAL_PAGES);
            assert.equal(new Set(requested).size, MAX_PHYSICAL_PAGES);
        });
    });

    describe("invalidation flag propagation", function () {
        it("propagates PrevPageRequestFlags invalidation bits into the physical page metadata", function () {
            const state = makeState();
            // Previous frame: physical page 0 maps (VSM_ID, mip 0, page(0,0)).
            seedPhysicalPage(
                state,
                0,
                FRESH_ALLOCATION_FLAGS | VSM_EXTENDED_FLAG_ANY_INITIALIZED,
                VSM_ID,
                0,
                page(0, 0),
                0
            );
            seedNextDataKeepPage(state, [0, 0]);
            // PrevPageRequestFlags as the (out of scope) cache invalidation passes would leave it:
            // one invalidation bit plus request bits that must be masked off by ANY_INVALIDATED.
            state.prevPageRequestFlags = new Uint32Array(state.pageTable.length);
            state.prevPageRequestFlags[pageTableTexel(state, VSM_ID, 0, page(0, 0))] =
                VSM_FLAG_ALLOCATED | PRIMARY_DETAIL_AUX | VSM_EXTENDED_FLAG_INVALIDATE_STATIC;

            updatePhysicalPageAddressesPass(state, true);

            // .usf:206-212:
            //   InvalidationFlags = PrevPageRequestFlags[PrevGlobalPageTexel] & ANY_INVALIDATED
            //   if (InvalidationFlags != 0) Flags |= InvalidationFlags
            // Only the 2048 INVALIDATE_STATIC bit may be added; the 1|24 request bits are masked.
            assert.equal(
                state.getMetaFlags(0),
                FRESH_ALLOCATION_FLAGS |
                    VSM_EXTENDED_FLAG_ANY_INITIALIZED |
                    VSM_EXTENDED_FLAG_INVALIDATE_STATIC
            );
        });

        it("propagates INVALIDATE_DYNAMIC to a dynamic-only invalidation", function () {
            const state = makeState();
            const cachedPage = page(7, 7);
            const physicalPage = 5;
            seedPhysicalPage(
                state,
                physicalPage,
                FRESH_ALLOCATION_FLAGS | VSM_EXTENDED_FLAG_ANY_INITIALIZED,
                VSM_ID,
                0,
                cachedPage,
                0
            );
            seedPrevRequestedList(state, [
                5,
                ...identityOrder(MAX_PHYSICAL_PAGES).filter(index => index !== 5)
            ]);
            seedNextDataKeepPage(state, [0, 0]);
            state.pass.sceneFrameNumber = 1;

            updatePhysicalPageAddressesPass(state, true);
            beginMarkPages(state, [VSM_ID]);
            writePageRequest(state, cachedPage, PRIMARY_DETAIL_REQUEST);
            updatePhysicalPages(state, true);

            // The page is mapped but (cache hit) not valid for rendering this frame
            const cachedTexel = pageTableTexel(state, VSM_ID, 0, cachedPage);
            const cachedEntry = shadowDecodePageTable(state.pageTable[cachedTexel]);
            assert.isTrue(cachedEntry.anyLODValid);
            assert.isFalse(cachedEntry.thisLODValidForRendering);

            // Dirty flag written while rendering the page
            // (VirtualShadowMapPageOverlap.ush:445-448)
            assert.isTrue(
                virtualShadowMapMarkPageDirty(
                    state,
                    calcPageOffset(
                        state.layout,
                        VirtualShadowMapHandle.MakeFromId(VSM_ID),
                        0,
                        cachedPage
                    ),
                    VSM_MARK_PAGE_DIRTY_FLAG_INVALIDATE_DYNAMIC
                )
            );
            // PostRender folds the dirty slice into the physical flags (.usf:1614-1621).
            // The cache-hit UpdatePhysicalPages above already reduced the flags to
            // ALLOCATED | aux (25) plus INITIALIZED (192), i.e. 217.
            postRender(state);
            assert.equal(
                state.getMetaFlags(physicalPage),
                CACHED_PAGE_FLAGS |
                    VSM_EXTENDED_FLAG_ANY_INITIALIZED |
                    VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC
            );
            assert.equal(
                CACHED_PAGE_FLAGS |
                    VSM_EXTENDED_FLAG_ANY_INITIALIZED |
                    VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC,
                25 + 192 + 1024
            );

            // Next frame in the real pass order: UpdatePhysicalPageAddresses, BeginMarkPages,
            // page marking, UpdatePhysicalPages (ShadowSceneRenderer.cpp:794-898).
            updatePhysicalPageAddressesPass(state, true);
            beginMarkPages(state, [VSM_ID]);
            writePageRequest(state, cachedPage, PRIMARY_DETAIL_REQUEST);
            updatePhysicalPages(state, true);

            // Dynamic-only invalidation -> DYNAMIC_UNCACHED (.usf:332-336)
            const expectedFlags =
                VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED | PRIMARY_DETAIL_AUX;
            assert.equal(expectedFlags, 1 | 2 | 24);
            assert.equal(readPageFlagEntry(state, VSM_ID, 0, cachedPage), expectedFlags);
            assert.equal(
                state.getMetaFlags(physicalPage),
                expectedFlags | VSM_EXTENDED_FLAG_ANY_INITIALIZED
            );
            // Invalidated pages are rendered again: bThisLODValidForRendering (.usf:442)
            assert.isTrue(
                shadowDecodePageTable(readPageTableEntry(state, VSM_ID, 0, cachedPage))
                    .thisLODValidForRendering
            );
        });

        it("treats a detail-geometry flag mismatch as a full invalidation", function () {
            const state = makeState();
            const cachedPage = page(4, 2);
            const physicalPage = 6;
            // Cached with DETAIL_GEOMETRY (aux = 24), no initialized flags.
            seedPhysicalPage(state, physicalPage, CACHED_PAGE_FLAGS, VSM_ID, 0, cachedPage, 0);
            seedPrevRequestedList(state, [
                6,
                ...identityOrder(MAX_PHYSICAL_PAGES).filter(index => index !== 6)
            ]);
            seedNextDataKeepPage(state, [0, 0]);
            state.pass.sceneFrameNumber = 1;

            updatePhysicalPageAddressesPass(state, true);
            beginMarkPages(state, [VSM_ID]);
            // Request without DETAIL_GEOMETRY (aux = 16)
            writePageRequest(state, cachedPage, PRIMARY_ONLY_REQUEST);
            updatePhysicalPages(state, true);

            // RequestAuxFlags != PhysicalPageAuxFlags -> STATIC|DYNAMIC UNCACHED (.usf:397-401),
            // then the new aux flags are ORed in (.usf:421)
            const expectedFlags =
                VSM_FLAG_ALLOCATED |
                VSM_FLAG_DYNAMIC_UNCACHED |
                VSM_FLAG_STATIC_UNCACHED |
                PRIMARY_ONLY_AUX;
            assert.equal(expectedFlags, 1 | 2 | 4 | 16);
            assert.equal(readPageFlagEntry(state, VSM_ID, 0, cachedPage), expectedFlags);
            assert.equal(state.getMetaFlags(physicalPage), expectedFlags);
            // Full invalidation means the page has to be rendered into again
            assert.isTrue(
                shadowDecodePageTable(readPageTableEntry(state, VSM_ID, 0, cachedPage))
                    .thisLODValidForRendering
            );
        });
    });

    describe("projection flags", function () {
        it("marks the physical page view-uncached when VSM_PROJ_FLAG_UNCACHED is set", function () {
            const state = makeState();
            state.setProjectionData(VSM_ID, makeProjection({ flags: VSM_PROJ_FLAG_UNCACHED }));

            runFrame(state, [{ page: page(0, 0), flags: PRIMARY_DETAIL_REQUEST }], {
                hasCacheData: false,
                sceneFrameNumber: 0
            });

            const physicalPage = findPhysicalPage(state, VSM_ID, 0, page(0, 0));
            assert.isAtLeast(physicalPage, 0);
            // AllocateNewPageMappings: PhysicalFlags = bUnCached ? VIEW_UNCACHED : 0 (.usf:519)
            const flags = state.getMetaFlags(physicalPage);
            assert.equal(flags & VSM_EXTENDED_FLAG_VIEW_UNCACHED, VSM_EXTENDED_FLAG_VIEW_UNCACHED);
            // SelectPagesToInitialize skips the static clear for view-uncached pages
            // (.usf:879-880), so only the dynamic page is emitted (.usf:893-897)
            assert.equal(state.initializePagesIndirectArgs[0], 16);
            assert.equal(state.physicalPagesToInitialize[0], physicalPage);
            assert.equal(flags & VSM_EXTENDED_FLAG_STATIC_INITIALIZED, 0);
            assert.equal(
                flags & VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED,
                VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED
            );
        });
    });

    describe("clipmap panning", function () {
        it("moves a cached page mapping by NextVirtualShadowMapData.PageAddressOffset", function () {
            const state = makeState();
            const previousPage = page(10, 10);
            const physicalPage = 5;
            seedPhysicalPage(state, physicalPage, CACHED_PAGE_FLAGS, VSM_ID, 0, previousPage, 0);
            seedPrevRequestedList(state, [
                5,
                ...identityOrder(MAX_PHYSICAL_PAGES).filter(index => index !== 5)
            ]);
            // Clipmap panned by (+2, -1) between frames
            // (VirtualShadowMapCacheManager.cpp:301-302)
            seedNextDataKeepPage(state, [2, -1]);
            state.pass.sceneFrameNumber = 1;

            updatePhysicalPageAddressesPass(state, true);
            // Mapping followed the pan; other fields unchanged (.usf:189-197)
            assert.deepEqual(state.getMetaPageAddress(physicalPage), [12, 9]);
            assert.equal(state.getMetaVirtualShadowMapId(physicalPage), VSM_ID);
            assert.equal(state.getMetaFlags(physicalPage), CACHED_PAGE_FLAGS);

            beginMarkPages(state, [VSM_ID]);
            writePageRequest(state, page(12, 9), PRIMARY_DETAIL_REQUEST);
            updatePhysicalPages(state, true);

            assert.equal(state.stats[VSM_STAT_ALLOCATED_NEW], 0);
            assert.isAtLeast(findPhysicalPage(state, VSM_ID, 0, page(12, 9)), 0);
            assert.equal(findPhysicalPage(state, VSM_ID, 0, previousPage), -1);
            assert.equal(readPageTableEntry(state, VSM_ID, 0, previousPage), 0);
            const entry = shadowDecodePageTable(readPageTableEntry(state, VSM_ID, 0, page(12, 9)));
            assert.isTrue(entry.thisLODValid);
            assert.deepEqual(entry.physicalAddress, [
                physicalPage & (PHYSICAL_PAGES_PER_ROW - 1),
                physicalPage >> 4
            ]);
        });

        it("drops the page when the panned address leaves the level", function () {
            const state = makeState();
            seedPhysicalPage(state, 5, CACHED_PAGE_FLAGS, VSM_ID, 0, page(10, 10), 0);
            seedPrevRequestedList(state, [
                5,
                ...identityOrder(MAX_PHYSICAL_PAGES).filter(index => index !== 5)
            ]);
            seedNextDataKeepPage(state, [-20, 0]);
            state.pass.sceneFrameNumber = 1;

            updatePhysicalPageAddressesPass(state, true);
            // IsVirtualShadowMapPageAddressValid fails -> bKeepPage = false -> Flags = 0
            // (.usf:214-218)
            assert.equal(state.getMetaFlags(5), 0);
        });
    });

    describe("hierarchical page flags and page rect bounds", function () {
        it("ORs page flags up the H-mip pyramid and tracks min/max page rects", function () {
            const state = makeState();
            // InitPageRectBounds sets every rect to (128, 128, 0, 0) (.usf:129)
            initPageRectBounds(state, 0, 1 * 8);
            assert.deepEqual(state.getPageRectBounds("allocated", VSM_ID, 0), [128, 128, 0, 0]);
            assert.deepEqual(state.getPageRectBounds("uncached", VSM_ID, 0), [128, 128, 0, 0]);

            const flagsA = CACHED_PAGE_FLAGS; // 25, no uncached bits
            const flagsB = VSM_FLAG_ALLOCATED | VSM_FLAG_DYNAMIC_UNCACHED; // 3
            state.pageFlags[pageTableTexel(state, VSM_ID, 0, page(5, 5))] = flagsA;
            state.pageFlags[pageTableTexel(state, VSM_ID, 0, page(9, 2))] = flagsB;
            seedPhysicalPage(state, 0, flagsA, VSM_ID, 0, page(5, 5), 0);
            seedPhysicalPage(state, 1, flagsB, VSM_ID, 0, page(9, 2), 0);

            generateHierarchicalPageFlags(state);

            assert.deepEqual(state.getPageRectBounds("allocated", VSM_ID, 0), [5, 2, 9, 5]);
            // Only page (9,2) carries an uncached bit (.usf:204)
            assert.deepEqual(state.getPageRectBounds("uncached", VSM_ID, 0), [9, 2, 9, 2]);

            // HMip 1 texel = (PageOffset.TexelAddress >> 1) (.usf:97-106); the VSM block
            // origin is x = 128, so (5,5) -> (66, 2) and (9,2) -> (68, 1).
            const mipStride1 = state.layout.pageTableWidth >> 1;
            assert.equal(state.pageFlagMips[0].data[2 * mipStride1 + 66], flagsA);
            assert.equal(state.pageFlagMips[0].data[1 * mipStride1 + 68], flagsB);
            // HMip 2: (133 >> 2, 5 >> 2) = (33, 1) and (137 >> 2, 2 >> 2) = (34, 0)
            const mipStride2 = state.layout.pageTableWidth >> 2;
            assert.equal(state.pageFlagMips[1].data[1 * mipStride2 + 33], flagsA);
            assert.equal(state.pageFlagMips[1].data[0 * mipStride2 + 34], flagsB);
            // The pyramid keeps going up while the ORed value changes (.usf:225-236)
            const mipStride3 = state.layout.pageTableWidth >> 3;
            assert.equal(state.pageFlagMips[2].data[0 * mipStride3 + (133 >> 3)], flagsA);
        });
    });

    describe("ClearPageTable range", function () {
        it("clears only the level-0 texels of the target VSM page table block", function () {
            const state = makeState({ numFullShadowMaps: 2 });
            state.pageTable.fill(0xdeadbeef);
            state.pageFlags.fill(0xdeadbeef);

            // FClearPageTableWorker only visits mip level 0 for a directional VSM
            // (VirtualShadowMapPerPageDispatch.ush:93-96 sets MipLevelEnd = 1)
            clearPageTableForVirtualShadowMap(state, VirtualShadowMapHandle.MakeFromId(VSM_ID), {
                dest: {
                    data: state.pageTable,
                    width: state.layout.pageTableWidth,
                    height: state.layout.pageTableHeight
                },
                clearValue: 0,
                sampleStride: 1
            });

            const targetBlock = VSM_ID - VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 1; // FullId 1
            const targetX = (targetBlock & (PAGE_TABLE_ENTRIES_PER_ROW - 1)) * 128;
            assert.equal(targetX, PAGE_TABLE_BLOCK_X);
            const otherX = (2 & (PAGE_TABLE_ENTRIES_PER_ROW - 1)) * 128; // VSM_ID_B, FullId 2

            let cleared = 0;
            for (let y = 0; y < state.layout.pageTableHeight; ++y) {
                for (let x = 0; x < state.layout.pageTableWidth; ++x) {
                    const value = state.pageTable[y * state.layout.pageTableWidth + x];
                    const inTargetBlock = x >= targetX && x < targetX + 128 && y < 128;
                    if (inTargetBlock) {
                        assert.equal(value, 0, `target texel (${x},${y}) cleared`);
                        cleared += 1;
                    } else {
                        assert.equal(value, 0xdeadbeef, `texel (${x},${y}) untouched`);
                    }
                }
            }
            assert.equal(cleared, 128 * 128);

            // The second VSM's block and the single-page region stay untouched
            assert.equal(state.pageTable[0 * state.layout.pageTableWidth + otherX], 0xdeadbeef);
            assert.equal(state.pageTable[0 * state.layout.pageTableWidth + 0], 0xdeadbeef);
            // Mip tail of the target block (y >= 128) is untouched (directional clears mip 0)
            assert.equal(state.pageTable[128 * state.layout.pageTableWidth + targetX], 0xdeadbeef);
            // The level offsets stay inside the block (CalcLevelOffsets, .ush:87-100)
            const levelOffset = calcPageTableLevelOffset(
                state.layout,
                VirtualShadowMapHandle.MakeFromId(VSM_ID),
                3
            );
            assert.equal(levelOffset.LevelTexelOffset.x, targetX + 96);
            assert.equal(levelOffset.LevelTexelOffset.y, 128);
        });

        it("writes the 2x2 stride-2 footprint and the mip chain (receiver mask path)", function () {
            const state = makeState();
            const destWidth = state.layout.pageTableWidth * 2;
            const destHeight = state.layout.pageTableHeight * 2;
            const dest = new Uint32Array(destWidth * destHeight);
            dest.fill(0xdeadbeef);
            // Receiver mask textures are allocated 2x in size and carry mips
            // (VirtualShadowMapArray.cpp:2762-2775); the mip arrays are sized the same way.
            const destMips: Array<IVsmTexture2D | null> = [];
            for (let hMip = 1; hMip <= 6; ++hMip) {
                const width = (state.layout.pageTableWidth * 2) >> hMip;
                const height = (state.layout.pageTableHeight * 2) >> hMip;
                const data = new Uint32Array(width * height);
                data.fill(0xdeadbeef);
                destMips.push({ data, width, height });
            }

            clearPageTableForVirtualShadowMap(state, VirtualShadowMapHandle.MakeFromId(VSM_ID), {
                dest: { data: dest, width: destWidth, height: destHeight },
                destMips,
                clearValue: 0,
                sampleStride: 2
            });

            // Page (0,0) has its 2x2 block at (256, 0) in the doubled texture
            assert.equal(dest[0 * destWidth + 256], 0);
            assert.equal(dest[0 * destWidth + 257], 0);
            assert.equal(dest[1 * destWidth + 256], 0);
            assert.equal(dest[1 * destWidth + 257], 0);
            // Columns 0..255 are outside the target block of this VSM
            assert.equal(dest[0 * destWidth + 255], 0xdeadbeef);
            // Rows >= 256 are the mip tail, which a directional clear never visits
            assert.equal(dest[256 * destWidth + 256], 0xdeadbeef);
            // Last level-0 page (127,127) sits at texel (128 + 127, 127) = (255,127), so its
            // 2x2 footprint is (510,254)..(511,255)
            assert.equal(dest[254 * destWidth + 510], 0);
            assert.equal(dest[255 * destWidth + 511], 0);

            // ClearMip for page (0,0) at HMip 1: ((128*2)>>1, (0*2)>>1) = (128, 0)
            const mip1 = destMips[0]!;
            assert.equal(mip1.data[0 * mip1.width + 128], 0);
            assert.equal(mip1.data[0 * mip1.width + 127], 0xdeadbeef);
            assert.equal(destMips.length, 6);
        });
    });

    describe("ClearPageTable mip tail for non-directional maps (uint underflow + mip bounds)", function () {
        // A non-directional VSM visits mip levels 0..7 (VirtualShadowMapPerPageDispatch.ush:79-99),
        // so `MipLevel + HMipLevel` reaches 8..14 and `CalcLevelDimsPages` underflows:
        // CalcLog2LevelDimsPages is uint (PageAccessCommon.ush:72-75), so `7 - Level` wraps and the
        // shift count is masked to 5 bits (WGSL/Metal; verified on the local device: level 8..15 ->
        // 2^31..2^24). The guard therefore passes for every page coordinate, while UE's write still
        // lands in the mip level's own texture and is dropped when it leaves that texture's bounds.
        //
        // Layout: pageTableEntriesPerRow = 2 -> atlas 256 x 192 texels (one row; 1 full map + the
        // single-page entry). VSM_ID = 8192 -> full id 1 -> block origin (128, 0), and for mip
        // levels > 0 CalcLevelOffsets adds (127 & (127 << (8 - L)), 128):
        //   L=6 -> (252, 128), L=7 -> (254, 128)
        // Mip dimensions: h=1 128x96, h=2 64x48, h=3 32x24, h=4 16x12, h=5 8x6, h=6 4x3.
        const makeStateWithMips = (): {
            state: VirtualShadowMapPageManagementState;
            dest: IVsmTexture2D;
            destMips: Array<IVsmTexture2D | null>;
        } => {
            const state = makeState({ pageTableEntriesPerRow: 2 });
            const makeArray = (width: number, height: number): IVsmTexture2D => {
                const data = new Uint32Array(width * height);
                data.fill(0xdeadbeef);
                return { data, width, height };
            };
            const dest = makeArray(state.layout.pageTableWidth, state.layout.pageTableHeight);
            const destMips: Array<IVsmTexture2D | null> = [];
            for (let hMip = 1; hMip <= 6; ++hMip) {
                destMips.push(
                    makeArray(
                        state.layout.pageTableWidth >> hMip,
                        state.layout.pageTableHeight >> hMip
                    )
                );
            }
            return { state, dest, destMips };
        };

        it("writes through the underflowed guard and drops texels outside the mip", function () {
            const { state, dest, destMips } = makeStateWithMips();
            // LIGHT_TYPE_DIRECTIONAL = 0; any other value keeps MipLevelEnd at MaxMipLevels.
            state.setProjectionData(VSM_ID, makeProjection({ lightType: 1 }));
            clearPageTableForVirtualShadowMap(state, VirtualShadowMapHandle.MakeFromId(VSM_ID), {
                dest,
                destMips,
                clearValue: 0,
                sampleStride: 1
            });

            // --- (a) underflow write at MipLevel 6, HMipLevel 2: Level = 8 ---
            // CalcLevelDimsPages(8) = 1u << (0u - 1u) = 1u << 31 = 0x80000000, so the guard admits
            // both page coordinates. HMipOffset = (252 >> 2, 128 >> 2) = (63, 32); mip2 is 64x48.
            // Page (0,0) -> texel (63,32) -> index 32 * 64 + 63 = 2111.
            const mip2 = destMips[1]!;
            assert.equal(
                mip2.data[2111],
                0,
                "mip2 page(0,0) written through the underflowed guard"
            );
            // Page (0,1) -> texel (63,33) -> index 33 * 64 + 63 = 2175.
            assert.equal(mip2.data[2175], 0, "mip2 page(0,1) written");
            // Page (1,0) -> texel (64,32); 64 is outside the mip2 width (64), so UE's texture drops
            // it. The flat index 32 * 64 + 64 = 2112 is still inside the array (it is texel (0,33),
            // which no other level writes), which is exactly the row-wrap the twin must suppress.
            assert.equal(mip2.data[2112], 0xdeadbeef, "mip2 page(1,0) row-wrap is suppressed");
            assert.equal(mip2.data[2113], 0xdeadbeef, "mip2 texel (1,33) stays untouched");

            // --- (b) bounds drop at MipLevel 6, HMipLevel 5: Level = 11 ---
            // CalcLevelDimsPages(11) = 1u << (0u - 4u) = 1u << 28. HMipOffset = (252 >> 5,
            // 128 >> 5) = (7, 4); mip5 is 8x6. Page (1,0) -> texel (8,4), outside the width; the
            // flat index 4 * 8 + 8 = 40 is texel (0,5), written by no other level, so only the
            // explicit mip bound keeps it at 0xdeadbeef.
            const mip5 = destMips[4]!;
            assert.equal(mip5.data[39], 0, "mip5 page(0,0) -> texel (7,4) written");
            assert.equal(mip5.data[40], 0xdeadbeef, "mip5 page(1,0) row-wrap is suppressed");
            // Page (0,1) -> texel (7,5) -> index 5 * 8 + 7 = 47 written.
            assert.equal(mip5.data[47], 0, "mip5 page(0,1) -> texel (7,5) written");

            // --- (c) MipLevel 7, HMipLevel 1: Level = 8 ---
            // Offset (254 >> 1, 128 >> 1) = (127, 64); mip1 is 128x96, so page (0,0) writes texel
            // (127,64) -> index 64 * 128 + 127 = 8319 (inside the mip).
            const mip1 = destMips[0]!;
            assert.equal(mip1.data[8319], 0, "mip1 MipLevel 7 page(0,0) written");

            // --- (d) MipLevel 6, HMipLevel 6: Level = 12 (1u << 27) ---
            // Offset (252 >> 6, 128 >> 6) = (3, 2); mip6 is 4x3 -> texel (3,2) -> index 11 written.
            // Page (1,0) -> texel (4,2) is outside the width and its flat index 12 is out of the
            // 12-element array, so the hardware drops it as well.
            const mip6 = destMips[5]!;
            assert.equal(mip6.data[11], 0, "mip6 page(0,0) -> texel (3,2) written");

            // --- (e) single-page map: MipLevel 7, HMipLevel 1: Level = 8 ---
            // Single-page level offset = (id & 127, id >> 7) = (5, 0); HMipOffset = (2, 0) and mip1
            // is 128x96 -> texel (2,0) -> index 2. No full-map level writes texel (1,0).
            const single = makeStateWithMips();
            clearPageTableForVirtualShadowMap(single.state, VirtualShadowMapHandle.MakeFromId(5), {
                dest: single.dest,
                destMips: single.destMips,
                clearValue: 0,
                sampleStride: 1
            });
            assert.equal(single.destMips[0]!.data[2], 0, "single-page mip1 texel (2,0) written");
            assert.equal(
                single.destMips[0]!.data[1],
                0xdeadbeef,
                "single-page mip1 texel (1,0) untouched"
            );
            // MipLevel 7 + HMipLevel 6 = 13 -> 1u << 26; offset (5 >> 6, 0 >> 6) = (0, 0), mip6 is
            // 4x3 -> texel (0,0) written, (1,0) untouched.
            assert.equal(single.destMips[5]!.data[0], 0, "single-page mip6 texel (0,0) written");
            assert.equal(
                single.destMips[5]!.data[1],
                0xdeadbeef,
                "single-page mip6 texel (1,0) untouched"
            );
        });
    });

    describe("page table atlas layout", function () {
        it("rejects a non power-of-two page table row count", function () {
            // VirtualShadowMapArray.cpp:2641:
            // check(FMath::IsPowerOfTwo(NumPageTablesEntriesPerRow)) — the row mask/shift math and
            // the mip tail layout both assume a POT row width.
            assert.throws(
                () =>
                    createPageManagementLayout({
                        maxPhysicalPages: 16,
                        physicalPoolTextureWidth: 2048,
                        pageTableEntriesPerRow: 3
                    }),
                /IsPowerOfTwo\(NumPageTablesEntriesPerRow\)/
            );
            // 2 and 64 (the UE default) stay valid.
            assert.equal(
                createPageManagementLayout({
                    maxPhysicalPages: 16,
                    physicalPoolTextureWidth: 2048,
                    pageTableEntriesPerRow: 2
                }).uniforms.PageTableRowMask,
                1
            );
        });

        it("derives MaxPhysicalPages from the physical pool texture width", function () {
            // VirtualShadowMapArray.cpp:1008-1016: PhysicalPagesX = 16384 / 128 = 128,
            // PhysicalPagesY = DivideAndRoundUp(300, 128) = 3, MaxPhysicalPages = 384
            const layout = createPageManagementLayout({
                maxPhysicalPages: 300,
                physicalPoolTextureWidth: 16384
            });
            assert.equal(layout.maxPhysicalPages, 384);
            assert.equal(layout.uniforms.PhysicalPageRowShift, 7);
            assert.equal(layout.uniforms.PhysicalPageRowMask, 127);

            const small = createPageManagementLayout({
                maxPhysicalPages: 16,
                physicalPoolTextureWidth: 2048
            });
            assert.equal(small.maxPhysicalPages, 16);
            assert.equal(small.uniforms.PhysicalPageRowShift, 4);
            assert.equal(small.uniforms.PhysicalPageRowMask, 15);
        });

        it("rejects a non-power-of-two physical page row width (VirtualShadowMapArray.cpp:1010)", function () {
            // 1280 texels / 128 = 10 pages per row, which fails UE's
            // check(FMath::IsPowerOfTwo(PhysicalPagesX)).
            assert.throws(
                () =>
                    createPageManagementLayout({
                        maxPhysicalPages: 10,
                        physicalPoolTextureWidth: 1280
                    }),
                /IsPowerOfTwo/
            );
        });

        it("places a second atlas row for extra full shadow maps", function () {
            // VirtualShadowMapArray.cpp:2636-2646: NumEntriesRequired = 3 + 1 = 4,
            // NumPageTableRows = DivideAndRoundUp(4, 2) = 2 -> atlas 256 x 384
            // NOTE: the physical pool is quantized to whole rows, so 16 pages per row means any
            // maxPhysicalPages up to 16 yields the same 16-page pool; 16 is the factual pool size
            // here (the old 2 was silently rounded up to 16).
            const state = makeState({
                maxPhysicalPages: 16,
                pageTableEntriesPerRow: 2,
                numFullShadowMaps: 3
            });
            assert.equal(state.layout.pageTableWidth, 256);
            assert.equal(state.layout.pageTableHeight, 384);

            // FullId 3 -> (3 & 1) * 128 = 128, (3 >> 1) * 192 = 192
            assert.equal(pageTableTexel(state, VSM_ID_C, 0, page(0, 0)), 192 * 256 + 128);
            assert.equal(state.pageTable.length, 256 * 384);

            beginMarkPages(state, [VSM_ID_C]);
            writePageRequest(state, page(0, 0), PRIMARY_DETAIL_REQUEST, VSM_ID_C);
            // One page in the AVAILABLE list (.usf:487); seed it so the pop is deterministic
            state.setPhysicalPageListCount(1, 1);
            state.setPhysicalPageListItem(1, 0, 0);
            allocateNewPageMappingsForVirtualShadowMap(
                state,
                VirtualShadowMapHandle.MakeFromId(VSM_ID_C)
            );
            // physical page 0 -> (0,0) -> 0xC0000000 in the second atlas row
            assert.equal(readPageTableEntry(state, VSM_ID_C, 0, page(0, 0)), 0xc0000000);
            assert.equal(readPageFlagEntry(state, VSM_ID_C, 0, page(0, 0)), FRESH_ALLOCATION_FLAGS);
        });
    });

    describe("PropagateMappedMips", function () {
        it("writes a hierarchical pointer to the first coarser mapped clipmap level", function () {
            const state = makeState({ numFullShadowMaps: 2 });
            state.projectionData.clear();
            // Base clipmap level: two remaining levels, no corner offset
            state.setProjectionData(VSM_ID, makeProjection({ clipmapLevelCountRemaining: 2 }));
            state.setProjectionData(VSM_ID_B, makeProjection({ clipmapLevelCountRemaining: 1 }));

            // Coarser level VSM (VSM_ID_B) maps page (1,1) to physical page 4.
            const physicalPage = 4;
            const physicalAddress = [
                physicalPage & (PHYSICAL_PAGES_PER_ROW - 1),
                physicalPage >> 4
            ];
            state.pageTable[pageTableTexel(state, VSM_ID_B, 0, page(1, 1))] =
                (0xc0000000 | (physicalAddress[1] << 10) | physicalAddress[0]) >>> 0;

            propagateMappedMips(state, VirtualShadowMapHandle.MakeFromId(VSM_ID));

            // LevelPage = (BasePage + (LevelOffset << 1)) >> 1 (.usf:317); with a zero corner
            // offset, base page (2,3) looks up coarser page (1,1).
            const mapped = shadowDecodePageTable(readPageTableEntry(state, VSM_ID, 0, page(2, 3)));
            assert.isTrue(mapped.anyLODValid);
            assert.isFalse(mapped.thisLODValid, "hierarchical pointer is not this-LOD valid");
            assert.equal(mapped.lodOffset, 1);
            assert.deepEqual(mapped.physicalAddress, physicalAddress);
            assert.equal(
                readPageTableEntry(state, VSM_ID, 0, page(2, 3)),
                (0x80000000 | (1 << 20) | (physicalAddress[1] << 10) | physicalAddress[0]) >>> 0
            );

            // Base page (0,0) looks up coarser page (0,0), which is unmapped: nothing is written
            assert.equal(readPageTableEntry(state, VSM_ID, 0, page(0, 0)), 0);
            // The coarser level's own entry is left alone
            assert.equal(
                readPageTableEntry(state, VSM_ID_B, 0, page(1, 1)),
                (0xc0000000 | (physicalAddress[1] << 10) | physicalAddress[0]) >>> 0
            );
        });

        it("starts the local-light loop at MinMipLevel", function () {
            const state = makeState();
            // Spot light (LIGHT_TYPE_SPOT = 2) with MinMipLevel = 2; not a clipmap (-1 packed).
            state.setProjectionData(VSM_ID, makeProjection({ lightType: 2, minMipLevel: 2 }));
            // Level-3 page (0,0) is mapped to physical page 2 (address (2,0)).
            state.pageTable[pageTableTexel(state, VSM_ID, 3, page(0, 0))] = 0xc0000002;

            propagateMappedMips(state, VirtualShadowMapHandle.MakeFromId(VSM_ID));

            // MinLevel = 2 (.usf:339) -> LoopEndXY = 128 >> 2 = 32 and
            // vPage = minLevelPage >> (Level - 2). For minLevelPage (0,0): level 3 maps (0,0),
            // level 2 sees it unmapped and writes ANY_MIP_VALID | (3 - 2) << 20 | (0 << 10) | 2
            // (.usf:374-378).
            assert.equal(readPageTableEntry(state, VSM_ID, 2, page(0, 0)), 0x80100002);
            assert.equal(readPageTableEntry(state, VSM_ID, 2, page(1, 1)), 0x80100002);
            // minLevelPage (2,0) is outside the level-3 page's subtree: no pointer
            assert.equal(readPageTableEntry(state, VSM_ID, 2, page(2, 0)), 0);
            // Levels below MinLevel are never visited: level 0/1 stay untouched
            assert.equal(readPageTableEntry(state, VSM_ID, 0, page(0, 0)), 0);
            assert.equal(readPageTableEntry(state, VSM_ID, 1, page(0, 0)), 0);
            // The mapped level-3 page itself keeps its 1:1 entry
            assert.equal(readPageTableEntry(state, VSM_ID, 3, page(0, 0)), 0xc0000002);
        });
    });
});
