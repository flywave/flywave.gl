/* Copyright (C) 2026 flywave.gl contributors */

import { assert } from "chai";

import {
    buildQueueCullSteps,
    resolvePostBinningView,
    runNaniteComputeBatch,
    type NaniteQueueCullStep
} from "../src/composing/nanite/NaniteComputeBatch";

describe("Nanite compute batching", () => {
    describe("buildQueueCullSteps (UE per-level indirect cull, NaniteCullRaster.cpp:4500-4625)", () => {
        const cases: Array<{ levels: number; expected: NaniteQueueCullStep[] }> = [
            { levels: 0, expected: ["clear", "seed", "args0"] },
            { levels: 1, expected: ["clear", "seed", "args0", "main0"] },
            {
                levels: 2,
                expected: ["clear", "seed", "args0", "main0", "args1", "main1"]
            },
            {
                levels: 3,
                expected: ["clear", "seed", "args0", "main0", "args1", "main1", "args0", "main0"]
            },
            {
                levels: 4,
                expected: [
                    "clear",
                    "seed",
                    "args0",
                    "main0",
                    "args1",
                    "main1",
                    "args0",
                    "main0",
                    "args1",
                    "main1"
                ]
            },
            {
                levels: 9,
                expected: [
                    "clear",
                    "seed",
                    "args0",
                    "main0",
                    "args1",
                    "main1",
                    "args0",
                    "main0",
                    "args1",
                    "main1",
                    "args0",
                    "main0",
                    "args1",
                    "main1",
                    "args0",
                    "main0",
                    "args1",
                    "main1",
                    "args0",
                    "main0"
                ]
            }
        ];
        for (const { levels, expected } of cases) {
            it(`levels=${levels} emits the UE ping-pong order`, () => {
                assert.deepEqual(buildQueueCullSteps(levels), expected);
            });
        }

        it("never converts queue counts after the final level", () => {
            for (let levels = 1; levels <= 12; levels++) {
                const steps = buildQueueCullSteps(levels);
                const lastMain = Math.max(steps.lastIndexOf("main0"), steps.lastIndexOf("main1"));
                assert.strictEqual(
                    lastMain,
                    steps.length - 1,
                    `levels=${levels}: trailing args step would waste a dispatch`
                );
                const mains = steps.filter(s => s === "main0" || s === "main1");
                assert.strictEqual(mains.length, levels);
                assert.strictEqual(mains.filter(s => s === "main0").length, Math.ceil(levels / 2));
                assert.strictEqual(mains.filter(s => s === "main1").length, Math.floor(levels / 2));
            }
        });

        it("clamps invalid level counts to the seed schedule", () => {
            assert.deepEqual(buildQueueCullSteps(-3), ["clear", "seed", "args0"]);
            assert.deepEqual(buildQueueCullSteps(2.9), [
                "clear",
                "seed",
                "args0",
                "main0",
                "args1",
                "main1"
            ]);
        });
    });

    describe("resolvePostBinningView (per-view post binning dispatch slice)", () => {
        const cases: Array<{ viewCount: number; active: number; expected: number }> = [
            { viewCount: 0, active: 3, expected: 0 },
            { viewCount: 1, active: 7, expected: 0 },
            { viewCount: 4, active: 0, expected: 0 },
            { viewCount: 4, active: 3, expected: 3 },
            { viewCount: 4, active: 9, expected: 3 },
            { viewCount: 4, active: -1, expected: 0 },
            { viewCount: 4, active: Number.NaN, expected: 0 },
            { viewCount: 2.9, active: 1, expected: 1 }
        ];
        for (const { viewCount, active, expected } of cases) {
            it(`viewCount=${viewCount}, active=${String(active)} -> ${expected}`, () => {
                assert.strictEqual(resolvePostBinningView(viewCount, active), expected);
            });
        }
    });

    describe("runNaniteComputeBatch", () => {
        interface FakeNode {
            id: number;
            count?: number | null;
            dispatchSize?: unknown;
            isComputeNode?: boolean;
        }

        it("submits one renderer.compute() call with nodes in order", () => {
            const calls: Array<{ nodes: unknown; dispatchSize: unknown }> = [];
            const renderer = {
                compute: (nodes: unknown, dispatchSize?: unknown) => {
                    calls.push({ nodes, dispatchSize });
                }
            };
            const a: FakeNode = { id: 1, count: 4, dispatchSize: null };
            const b: FakeNode = { id: 2, count: null, dispatchSize: null };
            const indirect = { isIndirectStorageBufferAttribute: true };
            runNaniteComputeBatch(renderer, [
                { node: a as never },
                { node: b as never, dispatchSize: [7, 1, 1] },
                { node: a as never, dispatchSize: indirect as never }
            ]);

            assert.lengthOf(calls, 1);
            assert.strictEqual(calls[0].dispatchSize, undefined);
            assert.deepEqual(
                (calls[0].nodes as FakeNode[]).map(n => n.id),
                [1, 2, 1]
            );
            // The explicit dispatch sizes are installed on the ComputeNode for
            // three's backend, which reads node.dispatchSize when the argument is null.
            assert.deepEqual((a as FakeNode).dispatchSize, indirect);
            assert.deepEqual((b as FakeNode).dispatchSize, [7, 1, 1]);
        });

        it("leaves nodes without an explicit dispatch size untouched", () => {
            const calls: unknown[][] = [];
            const renderer = { compute: (...args: unknown[]) => calls.push(args) };
            const node: FakeNode = { id: 5, count: 12, dispatchSize: null };
            runNaniteComputeBatch(renderer, [{ node: node as never }]);
            assert.strictEqual((node as FakeNode).dispatchSize, null);
            assert.deepEqual((node as FakeNode).count, 12);
            assert.lengthOf(calls, 1);
        });

        it("is a no-op for an empty batch", () => {
            let called = 0;
            runNaniteComputeBatch({ compute: () => called++ }, []);
            assert.strictEqual(called, 0);
        });

        it("updates a reused node's dispatch size on later batches", () => {
            const calls: unknown[][] = [];
            const renderer = { compute: (...args: unknown[]) => calls.push(args) };
            const node: FakeNode = { id: 9, count: null, dispatchSize: null };
            runNaniteComputeBatch(renderer, [{ node: node as never, dispatchSize: [3, 1, 1] }]);
            runNaniteComputeBatch(renderer, [{ node: node as never, dispatchSize: [8, 2, 1] }]);
            assert.deepEqual((node as FakeNode).dispatchSize, [8, 2, 1]);
            assert.lengthOf(calls, 2);
        });
    });
});
