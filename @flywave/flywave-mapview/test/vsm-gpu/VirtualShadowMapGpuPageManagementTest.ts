/* Copyright (C) 2025 flywave.gl contributors */

/**
 * GPU ↔ CPU-twin differential tests for the first three Virtual Shadow Map page management
 * kernels (phase 2, step T1a-1):
 *
 *   InitPageRectBounds       (.usf:116-144)
 *   AppendPhysicalPageLists  (.usf:731-799)
 *   ClearPageTableCS         (.usf:637-643 with FClearPageTableWorker/Run .usf:572-633)
 *
 * Every kernel is driven in two dispatches that share the UE statement body:
 *   - serial: dispatch (1,1,1), one thread walks the index space in the twin's order;
 *   - normal: the UE dispatch; for ClearPageTable the per-page dispatcher's bin 0 (and bin 3 for
 *     single-page maps).
 * Both must match the twin (`reference/VirtualShadowMapPhysicalPageManagement.ts`) bit for bit.
 *
 * The GPU suites skip cleanly when the karma browser has no WebGPU adapter, so the default
 * (disable-gpu) karma run stays green.
 */

import { assert } from "chai";

import {
    type VirtualShadowMapGpuBufferName,
    VirtualShadowMapGpuBuffers
} from "../../src/composing/vsm/gpu/VirtualShadowMapGpuBuffers";
import {
    pageFlagsArenaIndex,
    pageTableElementIndex
} from "../../src/composing/vsm/gpu/VirtualShadowMapGpuLayout";
import {
    createAppendPhysicalPageListsKernels,
    createClearPageTableKernels,
    createInitPageRectBoundsKernels,
    createVirtualShadowMapGpuLayoutUniforms,
    getAppendPhysicalPageListsDispatch,
    getInitPageRectBoundsDispatch,
    VSM_GPU_DEFAULT_CS_GROUP_X
} from "../../src/composing/vsm/gpu/VirtualShadowMapPageManagementKernels";
import {
    calcVirtualShadowMapPerPageMipRange,
    forEachVirtualShadowMapPage,
    getPerPageLoopEnd,
    VirtualShadowMapPerPageBinBuilder
} from "../../src/composing/vsm/gpu/VirtualShadowMapPerPageDispatch";
import {
    appendPhysicalPageLists,
    clearPageTableForVirtualShadowMap,
    forEachPageOfVirtualShadowMap,
    initPageRectBounds
} from "../../src/composing/vsm/reference/VirtualShadowMapPhysicalPageManagement";
import {
    INDEX_NONE,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS
} from "../../src/composing/vsm/VirtualShadowMapDefinitions";
import { VirtualShadowMapHandle } from "../../src/composing/vsm/VirtualShadowMapPageAccess";
import {
    type IVirtualShadowMapGpuTestContext,
    assertGpuBufferExact,
    createVirtualShadowMapGpuTestContext,
    disposeVirtualShadowMapGpuTestContext,
    readVirtualShadowMapGpuBuffer,
    runKernel
} from "./VirtualShadowMapGpuTestUtils";
import {
    type IVirtualShadowMapPageScenario,
    createVirtualShadowMapPageScenario,
    packTwinPageFlagsArena,
    seedVirtualShadowMapGpuBuffers
} from "./VirtualShadowMapPageScenario";

const SMALL_LAYOUT = {
    maxPhysicalPages: 36,
    numFullShadowMaps: 2,
    pageTableEntriesPerRow: 1
};

/** Creates the GPU side of one scenario (buffers + per-layout uniforms). */
function createGpuSide(scenario: IVirtualShadowMapPageScenario) {
    const buffers = new VirtualShadowMapGpuBuffers(scenario.layout);
    seedVirtualShadowMapGpuBuffers(buffers, scenario);
    const uniforms = createVirtualShadowMapGpuLayoutUniforms(scenario.layout);
    uniforms.numSinglePageShadowMaps.value = scenario.numSinglePageShadowMaps;
    return { buffers, uniforms };
}

// ---------------------------------------------------------------------------------------------
// CPU-only structural tests (no WebGPU needed)
// ---------------------------------------------------------------------------------------------
describe("VSM GPU layout", () => {
    it("sizes every buffer from the twin layout and the UE allocations", () => {
        const scenario = createVirtualShadowMapPageScenario({
            seed: 1,
            ...SMALL_LAYOUT,
            numSinglePageShadowMaps: 0
        });
        const { layout, state } = scenario;
        assert.equal(layout.maxPhysicalPages, state.layout.maxPhysicalPages);
        assert.equal(layout.pageTableWidth, state.layout.pageTableWidth);
        assert.equal(layout.pageTableHeight, state.layout.pageTableHeight);
        assert.equal(layout.pageTableElementCount, state.pageTable.length);
        assert.equal(layout.pageRequestFlagsElementCount, state.pageRequestFlags.length);
        assert.equal(layout.physicalPageListStride, layout.maxPhysicalPages + 1);
        assert.equal(layout.pageListsElementCount, state.physicalPageLists.length);
        assert.equal(layout.dirtyPageFlagsElementCount, state.dirtyPageFlags.length);
        assert.equal(layout.pageMetaElementCount, state.physicalPageMetaData.length);
        assert.equal(layout.pageRectElementCount, state.uncachedPageRectBounds.length);
        assert.equal(layout.pageRectElementCount, state.allocatedPageRectBounds.length);
        // Shadow.Virtual.StatsBuffer = VSM_STAT_NUM + MaxPageAreaDiagnosticSlots * 2
        // (VirtualShadowMapArray.cpp:2636, .h:542) = 26 + 32 * 2 = 90, plus the two PORT-ONLY
        // deferred-branch guard slots appended by T1a-3 (B1 static-cache copy, B2 receiver mask)
        // so every UE slot keeps its index. The twin only models the 26 named stat slots.
        assert.equal(layout.statsElementCount, 92);

        // Page flag arena = base level + the twin's six mip levels.
        let arenaSize = state.pageFlags.length;
        for (const mip of state.pageFlagMips) arenaSize += mip.data.length;
        assert.equal(layout.pageFlagsArenaElementCount, arenaSize);
        // Independent check with literal UE geometry (SMALL_LAYOUT: 1 page-table entry per row, 3
        // rows -> 128 x 576 texels): 128*576 + 64*288 + 32*144 + 16*72 + 8*36 + 4*18 + 2*9.
        assert.equal(layout.pageTableWidth, 128);
        assert.equal(layout.pageTableHeight, 576);
        assert.equal(layout.pageFlagsArenaElementCount, 98298);
        assert.equal(layout.pageFlagsMips.length, 7); // base + OutPageFlagsMips_0..5
        for (let level = 1; level < 7; ++level) {
            assert.equal(layout.pageFlagsMips[level].width, state.pageFlagMips[level - 1].width);
            assert.equal(layout.pageFlagsMips[level].height, state.pageFlagMips[level - 1].height);
        }

        // Projection data covers the VSM id space (8192 single-page ids + full maps).
        assert.equal(layout.projectionDataStrideBytes, 368);
        assert.equal(layout.projectionDataElementCount, layout.numShadowMapSlots * 92);
        assert.equal(layout.numShadowMapSlots, VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 2);
    });

    it("maps flat texel indices exactly like the twin's getPageTableTexelIndex", () => {
        const scenario = createVirtualShadowMapPageScenario({
            seed: 2,
            ...SMALL_LAYOUT,
            numSinglePageShadowMaps: 0
        });
        const { layout } = scenario;
        for (const [x, y] of [
            [0, 0],
            [1, 3],
            [127, 191],
            [63, 320]
        ]) {
            assert.equal(pageTableElementIndex(layout, x, y), y * layout.pageTableWidth + x);
        }
        for (let level = 0; level < layout.pageFlagsMips.length; ++level) {
            const mip = layout.pageFlagsMips[level];
            assert.equal(pageFlagsArenaIndex(layout, level, 0, 0), mip.offset);
            assert.equal(pageFlagsArenaIndex(layout, level, 2, 1), mip.offset + mip.width + 2);
        }
    });

    it("derives the dispatch group counts from DivideAndRoundUp", () => {
        assert.deepEqual(getInitPageRectBoundsDispatch(0), [0, 1, 1]);
        assert.deepEqual(getInitPageRectBoundsDispatch(1), [1, 1, 1]);
        assert.deepEqual(getInitPageRectBoundsDispatch(VSM_GPU_DEFAULT_CS_GROUP_X), [1, 1, 1]);
        assert.deepEqual(getInitPageRectBoundsDispatch(VSM_GPU_DEFAULT_CS_GROUP_X + 1), [2, 1, 1]);
        assert.deepEqual(getAppendPhysicalPageListsDispatch("copy", 300), [2, 1, 1]);
        assert.deepEqual(getAppendPhysicalPageListsDispatch("counts", 300), [1, 1, 1]);
    });
});

describe("VSM per-page dispatch", () => {
    it("assigns the four UE bins (CalcBin, VirtualShadowMapArray.cpp:1550-1565)", () => {
        const builder = new VirtualShadowMapPerPageBinBuilder();
        builder.add(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 0, 0); // full, minMip 0 -> bin 0
        builder.add(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 1, 1); // full, minMip 1 -> bin 0
        builder.add(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 2, 3); // full, minMip 3 -> bin 1
        builder.add(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 3, 4); // full, minMip 4 -> bin 2
        builder.add(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 4, 6); // full, minMip 6 -> bin 3
        builder.add(7, 0); // single page -> bin 3
        builder.add(INDEX_NONE, 0); // skipped
        const result = builder.build();

        assert.deepEqual(
            result.bins.map(bin => bin.numIds),
            [2, 1, 1, 2]
        );
        assert.deepEqual(
            result.bins.map(bin => bin.idsOffset),
            [0, 2, 3, 4]
        );
        assert.deepEqual(Array.from(result.ids), [
            VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 0,
            VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 1,
            VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 2,
            VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 3,
            VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 4,
            7
        ]);

        // Dispatch descriptors: bin 0 = 8x8 groups, bin 1 = 4x4, bin 2 = 1x1, bin 3 = one thread/id.
        assert.deepEqual(
            result.passes.map(pass => pass.dispatch),
            [
                [8, 8, 2],
                [4, 4, 1],
                [1, 1, 1],
                [1, 1, 1]
            ]
        );
        // bin 3: PerPageDispatchDimXY = ceil(numIds / 64) * 8 = 8 for two ids.
        assert.deepEqual(
            result.passes.map(pass => pass.perPageDispatchDimXY),
            [64, 32, 8, 8]
        );
        assert.deepEqual(
            result.passes.map(pass => pass.useThreadPerId),
            [false, false, false, true]
        );
    });

    it("keeps the UE mip range for directional, non-directional and single-page maps", () => {
        assert.deepEqual(calcVirtualShadowMapPerPageMipRange(false, 0, 0), {
            mipLevelStart: 0,
            mipLevelEnd: 1
        });
        assert.deepEqual(calcVirtualShadowMapPerPageMipRange(false, 2, 0), {
            mipLevelStart: 2,
            mipLevelEnd: 1
        });
        assert.deepEqual(calcVirtualShadowMapPerPageMipRange(false, 0, 1), {
            mipLevelStart: 0,
            mipLevelEnd: VSM_MAX_MIP_LEVELS
        });
        assert.deepEqual(calcVirtualShadowMapPerPageMipRange(true, 0, 0), {
            mipLevelStart: VSM_MAX_MIP_LEVELS - 1,
            mipLevelEnd: VSM_MAX_MIP_LEVELS
        });
        assert.equal(getPerPageLoopEnd(0), 128);
        assert.equal(getPerPageLoopEnd(7), 1);
    });

    it("walks pages in the same serialization order as the twin", () => {
        const scenario = createVirtualShadowMapPageScenario({
            seed: 3,
            ...SMALL_LAYOUT,
            numSinglePageShadowMaps: 0,
            projectionMinMipLevels: [0, 1]
        });
        const handle = VirtualShadowMapHandle.MakeFromId(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 0);
        const twinVisits: string[] = [];
        forEachPageOfVirtualShadowMap(scenario.state, handle, (mipLevel, pageAddress) => {
            twinVisits.push(`${mipLevel}:${pageAddress[0]},${pageAddress[1]}`);
        });
        const serialVisits: string[] = [];
        forEachVirtualShadowMapPage(false, 0, 0, visit => {
            serialVisits.push(`${visit.mipLevel}:${visit.pageAddress[0]},${visit.pageAddress[1]}`);
        });
        assert.deepEqual(serialVisits, twinVisits);

        // A single-page map only visits the last mip.
        const singleVisits: string[] = [];
        forEachVirtualShadowMapPage(true, 0, 0, visit => {
            singleVisits.push(`${visit.mipLevel}:${visit.pageAddress[0]},${visit.pageAddress[1]}`);
        });
        assert.deepEqual(singleVisits, ["7:0,0"]);
    });
});

describe("VSM ClearPageTable factory", () => {
    it("rejects sampleStride 2 (receiver masks are deferred)", () => {
        const scenario = createVirtualShadowMapPageScenario({
            seed: 4,
            ...SMALL_LAYOUT,
            numSinglePageShadowMaps: 0
        });
        const buffers = new VirtualShadowMapGpuBuffers(scenario.layout);
        const uniforms = createVirtualShadowMapGpuLayoutUniforms(scenario.layout);
        try {
            assert.throws(
                () => createClearPageTableKernels(buffers, uniforms, "pageFlags", 0, 2),
                /sampleStride=2 is not ported/
            );
            // The supported path still builds.
            const kernels = createClearPageTableKernels(buffers, uniforms, "pageFlags", 0, 1);
            assert.equal(kernels.sampleStride.value, 1);
        } finally {
            buffers.dispose();
        }
    });
});

// ---------------------------------------------------------------------------------------------
// GPU differential tests
// ---------------------------------------------------------------------------------------------
describe("VSM GPU page management kernels (UE 5.8.4)", function () {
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

    describe("InitPageRectBounds (.usf:116-144)", () => {
        const scenarios: Array<{
            name: string;
            options: Parameters<typeof createVirtualShadowMapPageScenario>[0];
        }> = [
            {
                name: "two full shadow maps, 16 rects (< one group)",
                options: {
                    seed: 11,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 0
                }
            },
            {
                name: "43 shadow maps, 344 rects (not a multiple of 256)",
                options: {
                    seed: 12,
                    ...SMALL_LAYOUT,
                    numFullShadowMaps: 40,
                    numSinglePageShadowMaps: 3
                }
            },
            {
                name: "zero rects",
                options: {
                    seed: 13,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 0,
                    numPageRectsToClear: 0
                }
            },
            {
                name: "single-page maps only",
                options: {
                    seed: 14,
                    ...SMALL_LAYOUT,
                    numFullShadowMaps: 0,
                    numSinglePageShadowMaps: 2
                }
            }
        ];

        for (const scenario of scenarios) {
            for (const mode of ["serial", "normal"] as const) {
                it(`${mode}: ${scenario.name}`, async () => {
                    assert.isNotNull(context);
                    const pageScenario = createVirtualShadowMapPageScenario(scenario.options);
                    const { buffers, uniforms } = createGpuSide(pageScenario);
                    const kernels = createInitPageRectBoundsKernels(
                        buffers,
                        uniforms,
                        pageScenario.numPageRectsToClear
                    );
                    try {
                        initPageRectBounds(
                            pageScenario.state,
                            pageScenario.numSinglePageShadowMaps,
                            pageScenario.numPageRectsToClear
                        );
                        const kernel = mode === "serial" ? kernels.serial : kernels.normal;
                        await runKernel(context!, kernel, `${mode} InitPageRectBounds`);
                        // A zero-sized dispatch is never submitted, so three has no GPU buffer to
                        // read back; the untouched CPU-side attribute array is the ground truth.
                        const readOrCpu = async (name: VirtualShadowMapGpuBufferName) =>
                            kernel.dispatch.some(value => value === 0)
                                ? buffers.array(name)
                                : await readVirtualShadowMapGpuBuffer(context!, buffers, name);

                        assertGpuBufferExact(
                            await readOrCpu("uncachedPageRectBounds"),
                            pageScenario.state.uncachedPageRectBounds,
                            `${mode} OutUncachedPageRectBounds`
                        );
                        assertGpuBufferExact(
                            await readOrCpu("allocatedPageRectBounds"),
                            pageScenario.state.allocatedPageRectBounds,
                            `${mode} OutAllocatedPageRectBounds`
                        );
                        assertGpuBufferExact(
                            await readOrCpu("pageLists"),
                            pageScenario.state.physicalPageLists,
                            `${mode} physical page list counters`
                        );
                        context!.errors.assertNone(`${mode} InitPageRectBounds`);
                    } finally {
                        buffers.dispose();
                    }
                });
            }
        }

        it("normal: one group per 256 rects, unused threads stay inside the guard", async () => {
            assert.isNotNull(context);
            const scenario = createVirtualShadowMapPageScenario({
                seed: 15,
                ...SMALL_LAYOUT,
                numFullShadowMaps: 40,
                numSinglePageShadowMaps: 3
            });
            assert.equal(scenario.numPageRectsToClear, 344);
            const { buffers, uniforms } = createGpuSide(scenario);
            const kernels = createInitPageRectBoundsKernels(
                buffers,
                uniforms,
                scenario.numPageRectsToClear
            );
            try {
                assert.deepEqual(kernels.normal.dispatch, [2, 1, 1]);
                initPageRectBounds(
                    scenario.state,
                    scenario.numSinglePageShadowMaps,
                    scenario.numPageRectsToClear
                );
                await runKernel(context!, kernels.normal, "InitPageRectBounds guard");
                assertGpuBufferExact(
                    await readVirtualShadowMapGpuBuffer(
                        context!,
                        buffers,
                        "uncachedPageRectBounds"
                    ),
                    scenario.state.uncachedPageRectBounds,
                    "guard: OutUncachedPageRectBounds"
                );
            } finally {
                buffers.dispose();
            }
        });
    });

    describe("AppendPhysicalPageLists (.usf:731-799)", () => {
        const scenarios: Array<{
            name: string;
            options: Parameters<typeof createVirtualShadowMapPageScenario>[0];
            appendEmptyToAvailable: boolean;
            modes: Array<"copy" | "counts">;
        }> = [
            {
                name: "EMPTY -> AVAILABLE with INDEX_NONE holes",
                options: {
                    seed: 21,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 0,
                    listCounts: { empty: 20, available: 4, requested: 3 }
                },
                appendEmptyToAvailable: true,
                modes: ["copy", "counts"]
            },
            {
                name: "AVAILABLE -> REQUESTED, output nearly full (truncation guard)",
                options: {
                    seed: 22,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 0,
                    listCounts: { available: 30, requested: 31, empty: 8 }
                },
                appendEmptyToAvailable: false,
                modes: ["copy", "counts"]
            },
            {
                name: "empty input list",
                options: {
                    seed: 23,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 0,
                    listCounts: { empty: 0, available: 7, requested: 0 }
                },
                appendEmptyToAvailable: true,
                modes: ["copy", "counts"]
            },
            {
                name: "input count equal to the pool size, output already has items",
                options: {
                    seed: 24,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 0,
                    listCounts: { available: 36, requested: 5 }
                },
                appendEmptyToAvailable: false,
                modes: ["copy", "counts"]
            },
            {
                name: "negative input count (robustness of the max(0, min(...)) guard)",
                options: {
                    seed: 25,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 0,
                    listCounts: { empty: -3, available: 9 }
                },
                appendEmptyToAvailable: true,
                modes: ["copy", "counts"]
            },
            {
                // MaxPhysicalPages - OutputCount is negative: CopyCount must clamp to 0 and the
                // counts pass keeps the (already too large) output count, exactly like UE.
                name: "output count above the pool size (negative copy count)",
                options: {
                    seed: 27,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 0,
                    listCounts: { available: 10, requested: 41 }
                },
                appendEmptyToAvailable: false,
                modes: ["copy", "counts"]
            }
        ];

        for (const scenario of scenarios) {
            for (const mode of ["serial", "normal"] as const) {
                it(`${mode}: ${scenario.name}`, async () => {
                    assert.isNotNull(context);
                    const pageScenario = createVirtualShadowMapPageScenario(scenario.options);
                    const { buffers, uniforms } = createGpuSide(pageScenario);
                    const kernels = createAppendPhysicalPageListsKernels(buffers, uniforms);
                    kernels.bAppendEmptyToAvailable.value = scenario.appendEmptyToAvailable ? 1 : 0;
                    try {
                        const runPass = async (passMode: "copy" | "counts") => {
                            kernels.bUpdateCounts.value = passMode === "counts" ? 1 : 0;
                            appendPhysicalPageLists(
                                pageScenario.state,
                                scenario.appendEmptyToAvailable,
                                passMode === "counts"
                            );
                            const kernel = mode === "serial" ? kernels.serial : kernels.normal;
                            const dispatch =
                                mode === "serial"
                                    ? kernel.dispatch
                                    : getAppendPhysicalPageListsDispatch(
                                          passMode,
                                          pageScenario.layout.maxPhysicalPages
                                      );
                            await runKernel(
                                context!,
                                { kernel: kernel.kernel, dispatch },
                                `${mode} AppendPhysicalPageLists ${passMode}`
                            );
                        };
                        await runPass("copy");
                        await runPass("counts");

                        assertGpuBufferExact(
                            await readVirtualShadowMapGpuBuffer(context!, buffers, "pageLists"),
                            pageScenario.state.physicalPageLists,
                            `${mode} OutPhysicalPageLists (${scenario.name})`
                        );
                        context!.errors.assertNone(`${mode} AppendPhysicalPageLists`);
                    } finally {
                        buffers.dispose();
                    }
                });
            }
        }

        it("normal: a pool larger than one 256-thread group copies in two groups", async () => {
            assert.isNotNull(context);
            const scenario = createVirtualShadowMapPageScenario({
                seed: 26,
                maxPhysicalPages: 300,
                numFullShadowMaps: 2,
                pageTableEntriesPerRow: 1,
                numSinglePageShadowMaps: 0,
                listCounts: { available: 300, requested: 0 }
            });
            const { buffers, uniforms } = createGpuSide(scenario);
            const kernels = createAppendPhysicalPageListsKernels(buffers, uniforms);
            kernels.bAppendEmptyToAvailable.value = 0;
            kernels.bUpdateCounts.value = 0;
            try {
                appendPhysicalPageLists(scenario.state, false, false);
                await runKernel(
                    context!,
                    {
                        kernel: kernels.normal.kernel,
                        dispatch: getAppendPhysicalPageListsDispatch("copy", 300)
                    },
                    "AppendPhysicalPageLists multi-group copy"
                );
                assertGpuBufferExact(
                    await readVirtualShadowMapGpuBuffer(context!, buffers, "pageLists"),
                    scenario.state.physicalPageLists,
                    "multi-group copy"
                );
            } finally {
                buffers.dispose();
            }
        });
    });

    describe("ClearPageTableCS (.usf:637-643, worker .usf:572-633)", () => {
        const clearScenarios: Array<{
            name: string;
            options: Parameters<typeof createVirtualShadowMapPageScenario>[0];
            target: "pageTable" | "pageRequestFlags" | "pageFlags";
        }> = [
            {
                name: "page table, two full maps + one single-page map (bin 0 + bin 3)",
                options: {
                    seed: 31,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 1
                },
                target: "pageTable"
            },
            {
                name: "page request flags, two full maps",
                options: {
                    seed: 32,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 0
                },
                target: "pageRequestFlags"
            },
            {
                name: "page flags arena including all six mips, two full maps",
                options: {
                    seed: 33,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 0
                },
                target: "pageFlags"
            },
            {
                name: "min mip level 1 gives an empty directional range",
                options: {
                    seed: 34,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 0,
                    projectionMinMipLevels: [1, 0]
                },
                target: "pageTable"
            },
            {
                name: "non-directional map visits every mip level",
                options: {
                    seed: 35,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 0,
                    projectionLightTypes: [1, 0]
                },
                target: "pageTable"
            },
            {
                // M1: the mip tail of a non-directional map reaches MipLevel + HMipLevel = 8..14,
                // where CalcLevelDimsPages underflows, and the single-page map runs mip 7 only.
                // The arena must apply UE's per-mip texture bounds to both.
                name: "page flags, non-directional full map + single-page map (underflow and bounds)",
                options: {
                    seed: 36,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 1,
                    singlePageVirtualShadowMapIds: [5],
                    projectionLightTypes: [1, 1]
                },
                target: "pageFlags"
            },
            {
                // M3: the single-page level offset is (id & 127, id >> 7); ids around the mask
                // boundary catch a wrong VSM_PAGE_SIZE_MASK (PageAccessCommon.ush:131-134).
                name: "page table, single-page ids 5/127/128/8191",
                options: {
                    seed: 37,
                    ...SMALL_LAYOUT,
                    numFullShadowMaps: 1,
                    numSinglePageShadowMaps: 4,
                    singlePageVirtualShadowMapIds: [5, 127, 128, 8191]
                },
                target: "pageTable"
            },
            {
                // bin 3 with more than one 8x8 group: dispatch [ceil(70/64), 1, 1] and a row pitch
                // of 2 * 8 (VirtualShadowMapArray.cpp:1652-1660).
                name: "page table, 70 single-page maps (bin 3 with two groups)",
                options: {
                    seed: 38,
                    ...SMALL_LAYOUT,
                    numFullShadowMaps: 0,
                    numSinglePageShadowMaps: 70,
                    singlePageVirtualShadowMapIds: Array.from({ length: 70 }, (_, id) => id)
                },
                target: "pageTable"
            },
            {
                // bins 1 and 2: MinMipLevel 2 -> bin 1 (4x4 groups), MinMipLevel 4 -> bin 2 (1x1
                // group); both maps are non-directional so the mip range is not empty.
                name: "page table, bins 1 and 2 (MinMipLevel 2 and 4, non-directional)",
                options: {
                    seed: 39,
                    ...SMALL_LAYOUT,
                    numSinglePageShadowMaps: 0,
                    projectionLightTypes: [1, 1],
                    projectionMinMipLevels: [2, 4]
                },
                target: "pageTable"
            }
        ];

        for (const clearScenario of clearScenarios) {
            for (const mode of ["serial", "normal"] as const) {
                it(`${mode}: ${clearScenario.name}`, async () => {
                    assert.isNotNull(context);
                    const scenario = createVirtualShadowMapPageScenario(clearScenario.options);
                    const { buffers, uniforms } = createGpuSide(scenario);
                    const kernels = createClearPageTableKernels(
                        buffers,
                        uniforms,
                        clearScenario.target,
                        0
                    );
                    try {
                        const ids = [
                            ...scenario.fullVirtualShadowMapIds,
                            ...scenario.singlePageVirtualShadowMapIds
                        ];
                        const minMipLevels = ids.map(
                            id => scenario.projection.get(id)?.MinMipLevel ?? 0
                        );
                        const builder = new VirtualShadowMapPerPageBinBuilder();
                        ids.forEach((id, index) => {
                            builder.add(id, minMipLevels[index]);
                        });
                        const perPage = builder.build();

                        // Twin: clear every VSM one by one (UE runs them through the per-page pass).
                        for (const id of ids) {
                            const handle = VirtualShadowMapHandle.MakeFromId(id);
                            clearPageTableForVirtualShadowMap(scenario.state, handle, {
                                dest: {
                                    data:
                                        clearScenario.target === "pageTable"
                                            ? scenario.state.pageTable
                                            : clearScenario.target === "pageRequestFlags"
                                            ? scenario.state.pageRequestFlags
                                            : scenario.state.pageFlags,
                                    width: scenario.layout.pageTableWidth,
                                    height: scenario.layout.pageTableHeight
                                },
                                destMips:
                                    clearScenario.target === "pageFlags"
                                        ? scenario.state.pageFlagMips
                                        : undefined,
                                clearValue: 0,
                                sampleStride: 1
                            });
                        }

                        if (mode === "serial") {
                            for (const id of ids) {
                                kernels.serialVirtualShadowMapId.value = id;
                                await runKernel(
                                    context!,
                                    kernels.serial,
                                    `serial ClearPageTable id=${id}`
                                );
                            }
                        } else {
                            for (const pass of perPage.passes) {
                                kernels.setPerPagePass(pass);
                                await runKernel(
                                    context!,
                                    { kernel: kernels.normal.kernel, dispatch: pass.dispatch },
                                    `normal ClearPageTable bin=${pass.binIndex}`
                                );
                            }
                        }

                        if (
                            clearScenario.target === "pageTable" ||
                            clearScenario.target === "pageRequestFlags"
                        ) {
                            assertGpuBufferExact(
                                await readVirtualShadowMapGpuBuffer(
                                    context!,
                                    buffers,
                                    clearScenario.target
                                ),
                                clearScenario.target === "pageTable"
                                    ? scenario.state.pageTable
                                    : scenario.state.pageRequestFlags,
                                `${mode} ${clearScenario.target}`
                            );
                        } else {
                            assertGpuBufferExact(
                                await readVirtualShadowMapGpuBuffer(context!, buffers, "pageFlags"),
                                packTwinPageFlagsArena(scenario),
                                `${mode} page flags arena (base + 6 mips)`
                            );
                        }
                        context!.errors.assertNone(`${mode} ClearPageTable`);
                    } finally {
                        buffers.dispose();
                    }
                });
            }
        }
    });

    describe("GPU error channel", () => {
        it("records a deliberate validation error", async () => {
            // Self-check of the harness: if the tracker or `since(mark)` silently dropped errors,
            // every "0 GPU errors" assertion in this suite would be vacuous. A separate context
            // keeps the deliberate error out of the other suites' absolute assertions.
            const local = await createVirtualShadowMapGpuTestContext();
            assert.isNotNull(local);
            try {
                const mark = local!.errors.mark();
                // Writing to a destroyed buffer is a validation error reported through
                // `uncapturederror` (it does not throw, unlike an invalid createBuffer call).
                const buffer = local!.device.createBuffer({
                    label: "deliberate error",
                    size: 4,
                    // GPUBufferUsage.STORAGE (1 << 7); the WebGPU enum is not in lib.dom.
                    usage: 1 << 7
                });
                buffer.destroy();
                local!.device.queue.writeBuffer(buffer, 0, new Uint8Array(4));
                await local!.device.queue.onSubmittedWorkDone();
                for (
                    let attempt = 0;
                    attempt < 100 && local!.errors.since(mark).length === 0;
                    ++attempt
                ) {
                    await new Promise(resolve => setTimeout(resolve, 10));
                }
                assert.isAtLeast(
                    local!.errors.since(mark).length,
                    1,
                    "the error tracker must record the validation error"
                );
                assert.isAtLeast(local!.errors.errors.length, 1);
            } finally {
                disposeVirtualShadowMapGpuTestContext(local);
            }
        });
    });
});
