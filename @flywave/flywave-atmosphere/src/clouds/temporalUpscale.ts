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

/**
 * NDC offset (half of the NDC shift) of the low-res sample that the cloud pass
 * traces for one frame of the upscale cycle.
 *
 * For a BLOCK×BLOCK block this is the centre of the pixel displaying the frame
 * minus the block centre, in full-res pixels:
 *
 *     (bayerPhaseOffset(BLOCK, phase) - 0.5) * BLOCK
 *
 * which is exactly what UnrealEngine's volumetric render target does
 * (`TargetCoord = CurrentPixelOffset + 0.5`, `CenterCoord =
 * DownSampleFactor / 2` in `VolumetricRenderTarget.cpp`). The table size and
 * the pixel scale must not be conflated: reusing the 4×4 table for a 2×2 block
 * (the retired `Math.max(block, 4)`) puts every displayed sample 0..1 px off
 * its own centre and cycles it at the block cadence, which reads as a small
 * jitter of the cloud image.
 *
 * Full resolution (BLOCK = 1) keeps the classic 4×4 TAA jitter, whose offsets
 * stay sub-pixel (scale 1, not the table size).
 *
 * The caller adds the returned value to projection-matrix elements [8]/[9] as
 * `2 * jitter`, and divides by the virtual (upscaled) buffer size.
 */
export function cloudUpscaleJitter(
    block: number,
    frame: number,
    virtualWidth: number,
    virtualHeight: number
): readonly [number, number] {
    const table = block > 1 ? block : 4;
    const scale = block > 1 ? block : 1;
    const [ox, oy] = bayerPhaseOffset(table, frame % upscalePhaseCount(table));
    return [((ox - 0.5) / virtualWidth) * scale, -((oy - 0.5) / virtualHeight) * scale];
}
