/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Instance-row plan for one asset's Nanite cut-pipeline chunks.
 *
 * `GpuCutPipeline` allocates its writable buffers for `maxInstances × viewCount` rows and three r187
 * keys compute pipelines per node (`Pipelines._getComputeCacheKey = node.id + "," + stage.id`,
 * `three/src/renderers/common/Pipelines.js:429-433`), so a chunk's kernels cannot be shared with
 * another chunk: the only way to avoid a second chunk is to size the first one for the instances the
 * asset actually has. This module answers that sizing question. It owns no GPU state, imports
 * nothing and is pinned by `test/NaniteChunkPlanTest.ts`.
 *
 * Rules (reviewer rulings R1-R3, 2026-12-14):
 * - the first chunk is the smallest bucket that covers the asset's instance count;
 * - the byte cap only limits chunks above {@link NANITE_MIN_CHUNK_ROWS}: an asset never gets fewer
 *   rows per chunk than the 256 it had before the change (R1);
 * - growth chunks are the largest bucket the remaining row budget admits, so the number of chunk
 *   creations stays logarithmic in the instance count (R3);
 * - the plan never exceeds the row budget (default 1024 = the old 4 × 256), so "nearest 1024,
 *   farthest dropped" is unchanged (R2).
 *
 * R2 sizing input: the caller passes the number of Nanite meshes of the asset in the collected
 * instance list at the moment the asset's first chunk is created. `collectNaniteInstances` skips
 * meshes whose `visible === false` or that sit under an invisible ancestor, so instances shown later
 * are not counted here and can trigger a growth chunk.
 */

/** Rows per chunk a fresh asset starts with, smallest first. */
export const NANITE_CHUNK_BUCKETS: readonly number[] = [64, 128, 256, 512];

/**
 * R1 floor: the byte cap never shrinks a chunk below this. 256 is the pre-change chunk size, so a
 * large asset (whose per-row state would exceed the byte cap) keeps exactly today's chunks.
 */
export const NANITE_MIN_CHUNK_ROWS = 256;

/** Rows per asset across all chunks (= the old `m_maxInstances × m_maxPipelineChunks` = 4 × 256). */
export const NANITE_ROW_BUDGET = 1024;

/** Default per-buffer byte cap; only applies above {@link NANITE_MIN_CHUNK_ROWS} rows. */
export const NANITE_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/** One chunk's slot range: `[start, start + rows)`. */
export interface NaniteChunkRange {
    /** First slot (instance row) of the chunk. */
    start: number;
    /** Rows the chunk owns. */
    rows: number;
}

/** Inputs of {@link planRows} / {@link growPlan}. */
export interface NaniteChunkPlanOptions {
    /**
     * Nanite meshes of this asset in the collected instance list (R2). Invisible instances are not
     * in that list; instances shown later can trigger a growth chunk.
     */
    total: number;
    /** Row budget per asset (default {@link NANITE_ROW_BUDGET}). */
    maxRows?: number;
    /** Ascending row buckets (default {@link NANITE_CHUNK_BUCKETS}). */
    buckets?: readonly number[];
    /**
     * Bytes of writable per-row cut state (counter/stack, mask, candidates, binning, instance
     * table). 0 / undefined disables the byte cap.
     */
    bytesPerRow?: number;
    /** Per-buffer byte cap (default {@link NANITE_MAX_BUFFER_BYTES}). */
    maxBufferBytes?: number;
}

/** Whole, non-negative count; non-finite values become 0. */
function wholeCount(value: number): number {
    return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/** Ascending, positive, de-duplicated buckets; an empty or invalid ladder falls back to the default. */
function normalizedBuckets(buckets: readonly number[] | undefined): number[] {
    const out: number[] = [];
    for (const bucket of buckets ?? NANITE_CHUNK_BUCKETS) {
        if (!Number.isFinite(bucket) || bucket <= 0) {
            continue;
        }
        const rows = Math.floor(bucket);
        if (out.indexOf(rows) < 0) {
            out.push(rows);
        }
    }
    out.sort((a, b) => a - b);
    return out.length > 0 ? out : NANITE_CHUNK_BUCKETS.slice();
}

/**
 * R1: usable rows per chunk from the byte budget. At or below {@link NANITE_MIN_CHUNK_ROWS} the cap
 * does not apply, so the result is never below 256; only larger chunks are limited.
 */
function rowsWithinByteCap(
    bytesPerRow: number | undefined,
    maxBufferBytes: number | undefined
): number {
    if (bytesPerRow === undefined || !Number.isFinite(bytesPerRow) || bytesPerRow <= 0) {
        return Number.POSITIVE_INFINITY;
    }
    const cap = maxBufferBytes ?? NANITE_MAX_BUFFER_BYTES;
    const fitting = Number.isFinite(cap) && cap > 0 ? Math.floor(cap / bytesPerRow) : 0;
    return Math.max(NANITE_MIN_CHUNK_ROWS, fitting);
}

/** The smallest bucket covering `count`, capped at the largest bucket. */
export function bucketRows(
    count: number,
    buckets: readonly number[] = NANITE_CHUNK_BUCKETS
): number {
    const ladder = normalizedBuckets(buckets);
    const n = wholeCount(count);
    if (n <= 0) {
        return ladder[0];
    }
    for (const rows of ladder) {
        if (n <= rows) {
            return rows;
        }
    }
    return ladder[ladder.length - 1];
}

/** The largest bucket (or byte-capped bucket) that fits `limit` rows; `limit` itself if none fits. */
function largestFittingBucket(limit: number, ladder: readonly number[], rowCap: number): number {
    let best = 0;
    for (const bucket of ladder) {
        const rows = Math.min(bucket, rowCap);
        if (rows <= limit && rows > best) {
            best = rows;
        }
    }
    return best > 0 ? best : Math.min(limit, rowCap);
}

/**
 * Chunk rows for an asset with `total` instances: the first chunk is the bucket covering the count,
 * later chunks are the largest bucket the remaining row budget admits. The result never exceeds
 * `maxRows`, every entry is at most the largest bucket, and `capacity(plan) >= min(total, maxRows)`.
 */
export function planRows(options: NaniteChunkPlanOptions): number[] {
    const ladder = normalizedBuckets(options.buckets);
    const budget = wholeCount(options.maxRows ?? NANITE_ROW_BUDGET);
    const total = wholeCount(options.total);
    const rowCap = rowsWithinByteCap(options.bytesPerRow, options.maxBufferBytes);
    const needed = Math.min(total, budget);
    const rows: number[] = [];
    if (needed <= 0) {
        return rows;
    }
    const first = Math.min(bucketRows(total, ladder), rowCap, budget);
    if (first <= 0) {
        return rows;
    }
    rows.push(first);
    let planned = first;
    while (planned < needed) {
        const left = budget - planned;
        if (left <= 0) {
            break;
        }
        const chunk = Math.min(largestFittingBucket(left, ladder, rowCap), left);
        if (chunk <= 0) {
            break;
        }
        rows.push(chunk);
        planned += chunk;
    }
    return rows;
}

/**
 * Grows an existing plan towards `options.total` without ever shrinking it (R3 high-water mark):
 * the returned array has `existing` as a prefix and only appends chunks by the same rule as
 * {@link planRows}. Passing a longer plan than the budget allows keeps it unchanged.
 */
export function growPlan(existing: readonly number[], options: NaniteChunkPlanOptions): number[] {
    const ladder = normalizedBuckets(options.buckets);
    const budget = wholeCount(options.maxRows ?? NANITE_ROW_BUDGET);
    const total = wholeCount(options.total);
    const rowCap = rowsWithinByteCap(options.bytesPerRow, options.maxBufferBytes);
    const needed = Math.min(total, budget);
    const rows = existing.map(wholeCount);
    if (rows.length === 0) {
        return planRows(options);
    }
    let planned = capacity(rows);
    while (planned < needed) {
        const left = budget - planned;
        if (left <= 0) {
            break;
        }
        const chunk = Math.min(largestFittingBucket(left, ladder, rowCap), left);
        if (chunk <= 0) {
            break;
        }
        rows.push(chunk);
        planned += chunk;
    }
    return rows;
}

/** Slot ranges of a plan, in chunk order. */
export function ranges(rows: readonly number[]): NaniteChunkRange[] {
    const out: NaniteChunkRange[] = [];
    let start = 0;
    for (const value of rows) {
        const chunk = wholeCount(value);
        out.push({ start, rows: chunk });
        start += chunk;
    }
    return out;
}

/** Total rows a plan covers (= the slot capacity the caller must not exceed). */
export function capacity(rows: readonly number[]): number {
    let total = 0;
    for (const value of rows) {
        total += wholeCount(value);
    }
    return total;
}

/** Index of the chunk owning `slot`, or -1 when the slot is outside the plan. */
export function chunkOfSlot(rows: readonly number[], slot: number): number {
    if (!Number.isFinite(slot)) {
        return -1;
    }
    const target = Math.floor(slot);
    if (target < 0) {
        return -1;
    }
    let start = 0;
    for (let chunk = 0; chunk < rows.length; chunk++) {
        const end = start + wholeCount(rows[chunk]);
        if (target < end) {
            return chunk;
        }
        start = end;
    }
    return -1;
}
