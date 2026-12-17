/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import * as sinon from "sinon";
import { type WebGPURenderer, Matrix4 } from "three/webgpu";

import type { NaniteMesh } from "../src/composing/nanite/NaniteMesh";
import { type NaniteVertexRange } from "../src/composing/nanite/NaniteResource";
import { type NaniteFrameState, NaniteSystem } from "../src/composing/nanite/NaniteSystem";

/**
 * `NaniteSystem.isStreaming` is the signal MapView keeps its on-demand render loop alive on
 * while Nanite vertex pages stream. Pages are scheduled inside `update()`, i.e. only while
 * frames are rendered; when the signal was missing the loop stopped as soon as the camera was
 * still and every asset froze at its streaming frontier — the DAG groups whose child pages had
 * not arrived were drawn as their coarse parent clusters (a tile of trees showed bare trunks).
 *
 * The signal must hold exactly while a page the view needs is on its way to the screen: from
 * the `loadNextPage()` call until a frame after the page decoded. A failed load, a complete
 * asset, an empty scene, and (under a byte budget) a load that only refills an unused page
 * must not hold it, or the loop would never idle.
 */

/**
 * The slice of `NaniteAsset` that page streaming touches. A supertype of the real class, so a
 * fake can stand in for an asset with one assertion.
 */
interface StreamingAssetSlice {
    readonly manifestUrl: string;
    readonly loadedPages: number;
    readonly totalPages: number;
    readonly isComplete: boolean;
    streamingOrder: number[] | null;
    loadNextPage(): Promise<NaniteVertexRange[]>;
    readonly meta: {
        readonly boundsMin: [number, number, number];
        readonly boundsMax: [number, number, number];
    };
    readonly resource: {
        readonly totalPages: number;
        isPageLoaded(pageIndex: number): boolean;
        arenaStats(): { capacityVertices: number; usedVertices: number };
        readonly meta: { readonly hasUVs: boolean };
    };
}

interface PendingLoad {
    /** Settles the load and lets the promise callbacks run before resolving. */
    settle(outcome: "resolve" | "reject"): Promise<void>;
}

/** An asset whose page loads stay in flight until the test settles them. */
class FakeAsset implements StreamingAssetSlice {
    readonly resource: StreamingAssetSlice["resource"];
    readonly meta = {
        boundsMin: [0, 0, 0] as [number, number, number],
        boundsMax: [10, 10, 10] as [number, number, number]
    };

    streamingOrder: number[] | null = null;
    loadCalls = 0;
    readonly pending: PendingLoad[] = [];

    constructor(
        readonly manifestUrl: string,
        public loadedPages: number,
        readonly totalPages: number
    ) {
        this.resource = {
            totalPages,
            isPageLoaded: pageIndex => pageIndex < this.loadedPages,
            arenaStats: () => ({ capacityVertices: 64, usedVertices: 64 }),
            meta: { hasUVs: true }
        };
    }

    get isComplete(): boolean {
        return this.loadedPages >= this.totalPages;
    }

    loadNextPage(): Promise<NaniteVertexRange[]> {
        this.loadCalls++;
        if (this.isComplete) {
            return Promise.resolve([]);
        }
        return new Promise<NaniteVertexRange[]>((resolve, reject) => {
            this.pending.push({
                settle: async outcome => {
                    if (outcome === "resolve") {
                        this.loadedPages++;
                        resolve([]);
                    } else {
                        reject(new Error("page fetch failed"));
                    }
                    // The settle handlers of the tracked load are microtasks.
                    await new Promise<void>(done => setTimeout(done, 0));
                }
            });
        });
    }
}

function meshOf(asset: StreamingAssetSlice): NaniteMesh {
    return { asset, matrixWorld: new Matrix4() } as NaniteMesh;
}

interface StreamingCase {
    name: string;
    loadedPages: number;
    totalPages: number;
    pageBudgetPerFrame: number;
    pageByteBudget: number;
    /** The mirror cut's wanted pages, as `runMirrorCut` would leave them. */
    streamingOrder: number[] | null;
    emptyScene?: boolean;
    settle?: "resolve" | "reject";
    expected: {
        /** After the first update started its loads. */
        firstUpdate: boolean;
        /** After the first load settled. */
        settled: boolean;
        /** After a second update consumed the decoded page. */
        secondUpdate: boolean;
        loadsAfterFirstUpdate: number;
        loadsAfterSecondUpdate: number;
    };
}

const UNBUDGETED = { pageBudgetPerFrame: 2, pageByteBudget: 0 };
const BUDGETED = { pageBudgetPerFrame: 2, pageByteBudget: 1 << 20 };

const cases: StreamingCase[] = [
    {
        ...UNBUDGETED,
        name: "an unbudgeted asset with one page left streams until that page is drawn",
        loadedPages: 2,
        totalPages: 3,
        streamingOrder: null,
        settle: "resolve",
        expected: {
            firstUpdate: true,
            settled: true,
            secondUpdate: false,
            loadsAfterFirstUpdate: 1,
            loadsAfterSecondUpdate: 1
        }
    },
    {
        ...UNBUDGETED,
        name: "an unbudgeted asset with several pages left keeps streaming on its next page",
        loadedPages: 0,
        totalPages: 4,
        streamingOrder: null,
        settle: "resolve",
        expected: {
            firstUpdate: true,
            settled: true,
            secondUpdate: true,
            loadsAfterFirstUpdate: 1,
            loadsAfterSecondUpdate: 2
        }
    },
    {
        ...UNBUDGETED,
        name: "a failed load does not keep streaming; the next frame that renders retries",
        loadedPages: 0,
        totalPages: 4,
        streamingOrder: null,
        settle: "reject",
        expected: {
            firstUpdate: true,
            settled: false,
            secondUpdate: true,
            loadsAfterFirstUpdate: 1,
            loadsAfterSecondUpdate: 2
        }
    },
    {
        ...UNBUDGETED,
        name: "a complete asset never streams",
        loadedPages: 3,
        totalPages: 3,
        streamingOrder: null,
        expected: {
            firstUpdate: false,
            settled: false,
            secondUpdate: false,
            loadsAfterFirstUpdate: 0,
            loadsAfterSecondUpdate: 0
        }
    },
    {
        name: "a page budget of zero schedules nothing and never streams",
        loadedPages: 0,
        totalPages: 4,
        pageBudgetPerFrame: 0,
        pageByteBudget: 0,
        streamingOrder: null,
        expected: {
            firstUpdate: false,
            settled: false,
            secondUpdate: false,
            loadsAfterFirstUpdate: 0,
            loadsAfterSecondUpdate: 0
        }
    },
    {
        ...UNBUDGETED,
        name: "an empty scene never streams",
        loadedPages: 0,
        totalPages: 4,
        streamingOrder: null,
        emptyScene: true,
        expected: {
            firstUpdate: false,
            settled: false,
            secondUpdate: false,
            loadsAfterFirstUpdate: 0,
            loadsAfterSecondUpdate: 0
        }
    },
    {
        ...BUDGETED,
        name: "a budgeted asset streams while a wanted page is unloaded, then stops",
        loadedPages: 1,
        totalPages: 4,
        streamingOrder: [1],
        settle: "resolve",
        expected: {
            firstUpdate: true,
            settled: true,
            secondUpdate: false,
            loadsAfterFirstUpdate: 1,
            loadsAfterSecondUpdate: 2
        }
    },
    {
        ...BUDGETED,
        name: "a budgeted asset whose wanted pages are all loaded does not stream on a refill",
        loadedPages: 1,
        totalPages: 4,
        streamingOrder: [0],
        settle: "resolve",
        expected: {
            firstUpdate: false,
            settled: false,
            secondUpdate: false,
            loadsAfterFirstUpdate: 1,
            loadsAfterSecondUpdate: 2
        }
    },
    {
        ...BUDGETED,
        name: "a budgeted asset streams before the mirror cut has named its wanted pages",
        loadedPages: 0,
        totalPages: 4,
        streamingOrder: null,
        settle: "resolve",
        expected: {
            firstUpdate: true,
            settled: true,
            secondUpdate: true,
            loadsAfterFirstUpdate: 1,
            loadsAfterSecondUpdate: 2
        }
    }
];

describe("NaniteSystem.isStreaming (keeps the on-demand render loop alive while pages stream)", () => {
    const frame = {} as NaniteFrameState;

    for (const testCase of cases) {
        it(testCase.name, async () => {
            const warn = sinon.stub(console, "warn");
            try {
                const system = new NaniteSystem({} as WebGPURenderer);
                system.pageBudgetPerFrame = testCase.pageBudgetPerFrame;
                system.pageByteBudget = testCase.pageByteBudget;
                const asset = new FakeAsset(
                    "fake://tile.nanite",
                    testCase.loadedPages,
                    testCase.totalPages
                );
                asset.streamingOrder = testCase.streamingOrder;
                const instances = testCase.emptyScene ? [] : [meshOf(asset)];

                system.update(instances, frame);
                assert.equal(
                    asset.loadCalls,
                    testCase.expected.loadsAfterFirstUpdate,
                    "loads started by the first update"
                );
                assert.equal(
                    system.isStreaming,
                    testCase.expected.firstUpdate,
                    "streaming after the first update"
                );

                if (testCase.settle && asset.pending.length > 0) {
                    await asset.pending[0].settle(testCase.settle);
                }
                assert.equal(
                    system.isStreaming,
                    testCase.expected.settled,
                    "streaming after the first load settled"
                );

                system.update(instances, frame);
                assert.equal(
                    asset.loadCalls,
                    testCase.expected.loadsAfterSecondUpdate,
                    "loads started by the second update"
                );
                assert.equal(
                    system.isStreaming,
                    testCase.expected.secondUpdate,
                    "streaming after the second update"
                );

                // A load still in flight at disposal must not outlive the system.
                system.dispose();
                assert.isFalse(system.isStreaming, "streaming after dispose");
            } finally {
                warn.restore();
            }
        });
    }

    it("a page decoded after the consuming frame asks for exactly one more frame", async () => {
        const system = new NaniteSystem({} as WebGPURenderer);
        system.pageBudgetPerFrame = 2;
        const asset = new FakeAsset("fake://tile.nanite", 0, 1);
        const instances = [meshOf(asset)];

        system.update(instances, frame);
        assert.isTrue(system.isStreaming, "the only page is in flight");
        await asset.pending[0].settle("resolve");
        assert.isTrue(asset.isComplete);
        assert.isTrue(system.isStreaming, "the decoded page has not been drawn yet");

        system.update(instances, frame);
        assert.isFalse(system.isStreaming, "drawn: nothing is in flight and nothing is pending");
    });
});
