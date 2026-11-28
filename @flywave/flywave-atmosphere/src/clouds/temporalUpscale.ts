/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Temporal upscale building blocks shared by the JS side (jitter table) and
 * the resolve shader of the cloud pass.
 *
 * The low-resolution image is upscaled by a factor of BLOCK (a power of two):
 * every low-res texel covers a BLOCK×BLOCK block of full-res pixels. Over
 * BLOCK² frames the low-res sample is jittered to each pixel center of the
 * block in Bayer order, and the pixel under the sample displays it while the
 * others keep their history. After a full cycle every pixel has shown a sample
 * taken exactly at its own center.
 */

export const MAX_UPSCALE_BLOCK = 8;

/**
 * Snap a configured resolution scale to a supported block: a power of two in
 * [1, 8], rounded DOWN (3 → 2, 6 → 4, 16 → 8). Anything at or below 1, and
 * any non-finite value, means full resolution (block 1).
 */
export function snapUpscaleBlock(scale: number): number {
    if (!Number.isFinite(scale)) return 1;
    let block = 1;
    while (block < MAX_UPSCALE_BLOCK && block * 2 <= scale) block *= 2;
    return block;
}

/** Number of frames of one complete jitter cycle for an upscale block. */
export function upscalePhaseCount(block: number): number {
    return block > 1 ? block * block : 1;
}

/**
 * Standard ordered-dither (Bayer) matrix of size n×n for a power of two n:
 * `bayerMatrix(n)[y][x]` is the phase, in [0, n²), at which pixel (x, y) of a
 * block displays the jittered sample. Values are a permutation of [0, n²).
 */
export function bayerMatrix(n: number): number[][] {
    const levels = Math.round(Math.log2(n));
    if (!(n >= 1) || 2 ** levels !== n) {
        throw new Error(`bayerMatrix: ${n} is not a power of two`);
    }
    const matrix = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
            // Per bit level (least significant first) the 2×2 pattern
            // M₂(y, x) = 2·(x ⊕ y) + y; finer levels take the higher bits.
            let value = 0;
            for (let level = 0; level < levels; level++) {
                const xb = (x >> level) & 1;
                const yb = (y >> level) & 1;
                value += (2 * (xb ^ yb) + yb) * 4 ** (levels - 1 - level);
            }
            matrix[y][x] = value;
        }
    }
    return matrix;
}

/**
 * Position of the low-res sample inside its texel during `phase` of the n×n
 * Bayer cycle, in texel units: the center of the pixel that displays it.
 * `bayerMatrix(n)[y][x] === phase` for the returned (x, y).
 */
export function bayerPhaseOffset(n: number, phase: number): readonly [number, number] {
    const matrix = bayerMatrix(n);
    for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
            if (matrix[y][x] === phase) return [(x + 0.5) / n, (y + 0.5) / n];
        }
    }
    throw new RangeError(`bayerPhaseOffset: phase ${phase} is out of range for n = ${n}`);
}
