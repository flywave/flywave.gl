/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    SW_DISPATCH_GROUPS_PER_KERNEL,
    swDispatchChunks
} from "../src/composing/nanite/NaniteSwDispatchChunks";

const CASES = [
    { name: "zero", count: 0, expected: [] },
    { name: "negative", count: -4, expected: [] },
    { name: "non-finite", count: Number.NaN, expected: [] },
    { name: "single group", count: 1, expected: [{ start: 0, count: 1 }] },
    { name: "exactly one kernel", count: 8, expected: [{ start: 0, count: 8 }] },
    {
        name: "one past the limit",
        count: 9,
        expected: [
            { start: 0, count: 8 },
            { start: 8, count: 1 }
        ]
    },
    {
        name: "two full kernels",
        count: 16,
        expected: [
            { start: 0, count: 8 },
            { start: 8, count: 8 }
        ]
    },
    {
        name: "32 materials (complex.nanite)",
        count: 32,
        expected: [
            { start: 0, count: 8 },
            { start: 8, count: 8 },
            { start: 16, count: 8 },
            { start: 24, count: 8 }
        ]
    },
    {
        name: "33 materials",
        count: 33,
        expected: [
            { start: 0, count: 8 },
            { start: 8, count: 8 },
            { start: 16, count: 8 },
            { start: 24, count: 8 },
            { start: 32, count: 1 }
        ]
    }
] as const;

describe("NaniteSwDispatchChunks (WebGPU storage-buffer limit)", () => {
    it("uses 8 groups per kernel (binMeta + 8 dispatch = 9 < 10)", () => {
        assert.strictEqual(SW_DISPATCH_GROUPS_PER_KERNEL, 8);
    });

    for (const row of CASES) {
        it(`partitions ${row.name}`, () => {
            assert.deepEqual(swDispatchChunks(row.count), [...row.expected]);
        });
    }

    it("supports a custom kernel size without gaps or overlaps", () => {
        const chunks = swDispatchChunks(14, 3);
        assert.deepEqual(chunks, [
            { start: 0, count: 3 },
            { start: 3, count: 3 },
            { start: 6, count: 3 },
            { start: 9, count: 3 },
            { start: 12, count: 2 }
        ]);
        assert.strictEqual(
            chunks.reduce((sum, chunk) => sum + chunk.count, 0),
            14
        );
    });

    it("never exceeds the per-kernel limit and stays contiguous", () => {
        for (const count of [1, 3, 8, 9, 15, 17, 32, 40, 99]) {
            const chunks = swDispatchChunks(count);
            let next = 0;
            for (const chunk of chunks) {
                assert.strictEqual(chunk.start, next);
                assert.isAtMost(chunk.count, SW_DISPATCH_GROUPS_PER_KERNEL);
                next += chunk.count;
            }
            assert.strictEqual(next, count);
        }
    });
});
