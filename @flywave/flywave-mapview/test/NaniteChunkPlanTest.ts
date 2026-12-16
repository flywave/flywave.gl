/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    bucketRows,
    capacity,
    chunkOfSlot,
    growPlan,
    NANITE_CHUNK_BUCKETS,
    NANITE_MAX_BUFFER_BYTES,
    NANITE_MIN_CHUNK_ROWS,
    NANITE_ROW_BUDGET,
    planRows,
    ranges
} from "../src/composing/nanite/NaniteChunkPlan";

/**
 * Row plan of the per-asset Nanite cut-pipeline chunks (option A+, rulings R1-R3 of 2026-12-14).
 *
 * The assertions are the ruling text turned into tables: first chunk = smallest bucket covering the
 * instance count; the byte cap never drops a chunk below the pre-change 256 rows; growth chunks are
 * the largest bucket the remaining budget admits; the plan never shrinks and never exceeds the
 * 1024-row budget, so "nearest 1024, farthest dropped" is unchanged. Slot ranges are checked as a
 * partition, which is what the renderer relies on when it maps a persistent slot to its chunk.
 */

/** Hornbeam per-row writable bytes (measured chunk 17,878,688 B at 256 rows / 10^6 B units). */
const HORNBEAM_BYTES_PER_ROW = 67_112;
/** ≥10k-cluster asset: the byte cap would admit ~99 rows, below the R1 floor. */
const LARGE_ASSET_BYTES_PER_ROW = 672_768;

/** Counts named by the design/rulings, with the plan a fresh asset gets at each. */
const PLAN_TABLE: ReadonlyArray<readonly [number, readonly number[]]> = [
    [0, []],
    [1, [64]],
    [64, [64]],
    [65, [128]],
    [500, [512]],
    [512, [512]],
    [513, [512, 512]],
    [1024, [512, 512]],
    [1025, [512, 512]],
    [5000, [512, 512]]
];

describe("NaniteChunkPlan (first chunk from the instance count, byte-capped growth)", () => {
    it("pins the ruling constants", () => {
        assert.deepEqual(NANITE_CHUNK_BUCKETS, [64, 128, 256, 512]);
        assert.equal(NANITE_MIN_CHUNK_ROWS, 256);
        assert.equal(NANITE_ROW_BUDGET, 1024);
        assert.equal(NANITE_MAX_BUFFER_BYTES, 64 * 1024 * 1024);
    });

    describe("bucketRows", () => {
        const BUCKETS: ReadonlyArray<readonly [number, number]> = [
            [0, 64],
            [1, 64],
            [63, 64],
            [64, 64],
            [65, 128],
            [127, 128],
            [128, 128],
            [129, 256],
            [255, 256],
            [256, 256],
            [257, 512],
            [511, 512],
            [512, 512],
            [513, 512],
            [1024, 512],
            [5000, 512]
        ];
        for (const [count, expected] of BUCKETS) {
            it(`covers ${count} instances with ${expected} rows`, () => {
                assert.equal(bucketRows(count), expected);
            });
        }

        it("uses a custom ladder and falls back to the default for an empty one", () => {
            assert.equal(bucketRows(20, [32, 16]), 32);
            assert.equal(bucketRows(0, [32, 16]), 16);
            assert.equal(bucketRows(300, [16]), 16);
            assert.equal(bucketRows(300, []), 512);
        });
    });

    describe("planRows table (fresh asset, no byte cap)", () => {
        for (const [total, expected] of PLAN_TABLE) {
            it(`plans ${total} instances as [${expected.join(", ")}]`, () => {
                assert.deepEqual(planRows({ total }), expected);
            });
        }

        it("keeps capacity between the need and the budget", () => {
            for (let total = 0; total <= 2100; total += 7) {
                const rows = planRows({ total });
                assert.isAtLeast(capacity(rows), Math.min(total, NANITE_ROW_BUDGET));
                assert.isAtMost(capacity(rows), NANITE_ROW_BUDGET);
                for (const chunk of rows) {
                    assert.isAtLeast(chunk, 1);
                    assert.isAtMost(chunk, 512);
                }
            }
            assert.equal(capacity(planRows({ total: 5000 })), NANITE_ROW_BUDGET);
        });

        it("handles an empty budget and negative counts", () => {
            assert.deepEqual(planRows({ total: 500, maxRows: 0 }), []);
            assert.deepEqual(planRows({ total: -5 }), []);
            assert.deepEqual(planRows({ total: Number.NaN }), []);
        });
    });

    describe("R1: the byte cap only limits growth above 256 rows", () => {
        it("keeps 512-row chunks for hornbeam-sized per-row state", () => {
            const options = {
                total: 500,
                bytesPerRow: HORNBEAM_BYTES_PER_ROW,
                maxBufferBytes: NANITE_MAX_BUFFER_BYTES
            };
            assert.deepEqual(planRows(options), [512]);
        });

        it("never drops below 256 rows for a 10k-cluster asset", () => {
            for (const total of [500, 1024, 5000]) {
                const rows = planRows({
                    total,
                    bytesPerRow: LARGE_ASSET_BYTES_PER_ROW,
                    maxBufferBytes: NANITE_MAX_BUFFER_BYTES
                });
                for (const chunk of rows) {
                    assert.isAtLeast(chunk, NANITE_MIN_CHUNK_ROWS);
                }
            }
            assert.deepEqual(
                planRows({ total: 500, bytesPerRow: LARGE_ASSET_BYTES_PER_ROW }),
                [256, 256]
            );
            assert.deepEqual(
                planRows({ total: 5000, bytesPerRow: LARGE_ASSET_BYTES_PER_ROW }),
                [256, 256, 256, 256]
            );
        });

        it("still uses the small bucket for a tiny count (the cap is not the reason there)", () => {
            assert.deepEqual(planRows({ total: 1, bytesPerRow: LARGE_ASSET_BYTES_PER_ROW }), [64]);
        });

        it("shrinks large chunks only (rowsWithinByteCap floor is 256)", () => {
            // 64 MiB / 1 MB = 64 rows before the R1 floor, 256 after it.
            assert.deepEqual(planRows({ total: 500, bytesPerRow: 1_000_000 }), [256, 256]);
        });
    });

    describe("R3: high-water mark, growth chunks and idempotence", () => {
        it("never shrinks and keeps the existing plan as a prefix", () => {
            let rows: number[] = [];
            for (const total of [1, 10, 65, 200, 500, 700, 1024, 5000]) {
                const grown = growPlan(rows, { total });
                assert.deepEqual(grown.slice(0, rows.length), rows, `prefix at ${total}`);
                assert.isAtLeast(capacity(grown), capacity(rows), `capacity at ${total}`);
                rows = grown;
            }
            assert.deepEqual(growPlan([512, 512, 512], { total: 1 }), [512, 512, 512]);
        });

        it("turns a 10-instance first sighting into one 512-row growth chunk", () => {
            const first = planRows({ total: 10 });
            assert.deepEqual(first, [64]);
            assert.deepEqual(growPlan(first, { total: 500 }), [64, 512]);
            assert.deepEqual(growPlan(first, { total: 2000 }), [64, 512, 256, 128, 64]);
        });

        it("makes a fresh plan match planRows and stops at the budget", () => {
            assert.deepEqual(growPlan([], { total: 65 }), [128]);
            assert.deepEqual(growPlan([], { total: 5000 }), [512, 512]);
            assert.deepEqual(growPlan([64, 512], { total: 5000 }), [64, 512, 256, 128, 64]);
        });

        it("uses the largest bucket fitting the remaining budget", () => {
            // After [64] there are 960 rows left; 512 is the largest bucket that fits.
            assert.deepEqual(growPlan([64], { total: 500 }), [64, 512]);
            // After [512] there are 512 rows left.
            assert.deepEqual(growPlan([512], { total: 2000 }), [512, 512]);
        });
    });

    describe("slot ranges", () => {
        it("partitions [0, capacity) contiguously", () => {
            for (const [, plan] of PLAN_TABLE) {
                const list = ranges(plan);
                let expectedStart = 0;
                for (let chunk = 0; chunk < list.length; chunk++) {
                    assert.equal(list[chunk].start, expectedStart);
                    assert.equal(list[chunk].rows, plan[chunk]);
                    expectedStart += plan[chunk];
                }
                assert.equal(expectedStart, capacity(plan));
            }
        });

        it("maps every slot to exactly one chunk", () => {
            const plan = [64, 512];
            assert.deepEqual(ranges(plan), [
                { start: 0, rows: 64 },
                { start: 64, rows: 512 }
            ]);
            assert.equal(chunkOfSlot(plan, 0), 0);
            assert.equal(chunkOfSlot(plan, 63), 0);
            assert.equal(chunkOfSlot(plan, 64), 1);
            assert.equal(chunkOfSlot(plan, 575), 1);
            assert.equal(chunkOfSlot(plan, 576), -1);
            assert.equal(chunkOfSlot(plan, -1), -1);
            assert.equal(chunkOfSlot(plan, Number.NaN), -1);
            assert.equal(chunkOfSlot(plan, 63.9), 0);
            assert.equal(chunkOfSlot([], 0), -1);
        });
    });
});
