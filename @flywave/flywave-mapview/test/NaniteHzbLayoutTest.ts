/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    HZB_BASE_TILE,
    hzbActiveEnd,
    hzbActiveFits,
    hzbFloatCount,
    hzbLevelCount,
    hzbLevels
} from "../src/composing/nanite/NaniteHzbLayout";

/**
 * Layout of a view's HZB pyramid (UE `HZBSize` + `MipLevelForRect`, NaniteHZBCull.ush:97-101 /
 * :138-139; `RoundUpToPowerOfTwo( ViewRect.Width() ) >> SizeShift`,
 * SceneTextureReductions.cpp:132-139 for the half-resolution mip 0).
 *
 * Every assertion is against an independent closed form: the level chain is `ceil(size / 2^(l+1))`
 * until 1×1, the table of a chain is `base[0] = 3 · levels` followed by the running cell sum, and
 * the UE level selection is transcribed from the shader (firstbithigh, MipOffset = log2(4) − 1,
 * +1 when the footprint exceeds 4 texels).
 *
 * The last group is the proof the kernel relies on: a level index selected for a view can never
 * reach the level count of that same view, for any rect and any size — so the HZB reader needs no
 * clamp and the views table needs no per-row level count (an earlier design added a
 * `VIEW_HZB_LEVELS` column; it is not needed).
 */

/** UE `HZB_BASE_TILE` / `HZB_FOOTPRINT`: mip 0 tile = 2 pixels, footprint = 4 texels */
const FOOTPRINT_PIXELS = 4;
/** UE `MipOffset = log2(DesiredFootprintPixels) − 1` (NaniteHZBCull.ush:42-66) */
const MIP_OFFSET = 1;

/** Sizes named by the design, including the 2560×1440 drawing buffer the stall was measured on */
const DESIGN_SIZES: ReadonlyArray<readonly [number, number]> = [
    [1, 1],
    [2, 2],
    [3, 3],
    [1279, 719],
    [1280, 720],
    [1920, 1080],
    [2048, 2048],
    [2560, 1440],
    [3840, 2160],
    [5120, 2880]
];

/** Smallest k with 2^k ≥ m (m ≥ 1) */
function ceilLog2(m: number): number {
    let k = 0;
    let p = 1;
    while (p < m) {
        p *= 2;
        k++;
    }
    return k;
}

/** Independent closed form of a level's grid: ceil(size / 2^(level + 1)), at least 1 */
function closedGrid(size: number, level: number): number {
    return Math.max(1, Math.ceil(size / 2 ** (level + 1)));
}

/** Independent closed form of the level count: 1 (the 1×1 top) + ceil(log2(mip-0 grid)) */
function closedLevelCount(width: number, height: number): number {
    return 1 + ceilLog2(Math.max(closedGrid(width, 0), closedGrid(height, 0)));
}

/** Independent closed form of a level's base: 3 · levels (the table) + every cell before it */
function closedBase(width: number, height: number, level: number): number {
    let base = 3 * closedLevelCount(width, height);
    for (let k = 0; k < level; k++) {
        base += closedGrid(width, k) * closedGrid(height, k);
    }
    return base;
}

/** Independent closed form of the floats of a pyramid: base of the level past the top */
function closedFloatCount(width: number, height: number): number {
    return closedBase(width, height, closedLevelCount(width, height));
}

/** UE firstbithigh: index of the highest set bit, −1 for 0 (`31 − countLeadingZeros`) */
function firstBitHigh(value: number): number {
    return value > 0 ? 31 - Math.clz32(value) : -1;
}

/**
 * UE `MipLevelForRect` (NaniteHZBCull.ush:42-66) on HZB texel coordinates:
 *   level = max( max(firstbithigh(z − x), firstbithigh(w − y)) − MipOffset, 0 )
 *   level += any( (zw >> level) − (xy >> level) > MaxPixelOffset ) ? 1 : 0
 * The second line shifts the *coordinates*, not the spans (sub is after the shifts), which is what
 * the kernel does (`texels.z.shiftRight(level).sub(texels.x.shiftRight(level))`).
 */
function referenceMipLevel(x0: number, y0: number, x1: number, y1: number): number {
    const m = Math.max(firstBitHigh(x1 - x0), firstBitHigh(y1 - y0));
    let level = Math.max(m - MIP_OFFSET, 0);
    const spanX = (x1 >> level) - (x0 >> level);
    const spanY = (y1 >> level) - (y0 >> level);
    if (Math.max(spanX, spanY) > FOOTPRINT_PIXELS - 1) {
        level += 1;
    }
    return level;
}

/**
 * `GetScreenRect` for the whole view (NaniteHZBCull.ush:69-105): pixels (0,0)..(w−1,h−1), mip 0
 * is half resolution (`Rect.HZBTexels = Rect.HZBTexels >> 1`).
 */
function fullViewTexels(width: number, height: number): [number, number, number, number] {
    return [0, 0, (width - 1) >> 1, (height - 1) >> 1];
}

describe("NaniteHzbLayout (UE HZB mip chain: half-resolution mip 0, HZBSize as data)", () => {
    it("pins HZB_BASE_TILE to UE's half-resolution mip 0", () => {
        assert.equal(HZB_BASE_TILE, 2);
    });

    describe("level chain against the closed form", () => {
        for (const [width, height] of DESIGN_SIZES) {
            it(`matches ceil(size / 2^(l+1)) for ${width}x${height}`, () => {
                const levels = hzbLevels(width, height);
                assert.equal(levels.length, closedLevelCount(width, height));
                for (let l = 0; l < levels.length; l++) {
                    assert.equal(levels[l].w, closedGrid(width, l), `w of level ${l}`);
                    assert.equal(levels[l].h, closedGrid(height, l), `h of level ${l}`);
                    assert.equal(
                        levels[l].base,
                        closedBase(width, height, l),
                        `base of level ${l}`
                    );
                    assert.equal(levels[l].tile, HZB_BASE_TILE << l, `tile of level ${l}`);
                }
            });
        }

        it("holds for every size up to 160x160", () => {
            for (let width = 1; width <= 160; width++) {
                for (let height = 1; height <= 160; height++) {
                    const levels = hzbLevels(width, height);
                    assert.equal(
                        levels.length,
                        closedLevelCount(width, height),
                        `level count of ${width}x${height}`
                    );
                    for (let l = 0; l < levels.length; l++) {
                        const level = levels[l];
                        assert.equal(level.w, closedGrid(width, l));
                        assert.equal(level.h, closedGrid(height, l));
                        assert.equal(level.base, closedBase(width, height, l));
                        assert.equal(level.tile, HZB_BASE_TILE << l);
                    }
                }
            }
        });

        it("treats fractional, empty and non-finite sizes as whole pixels", () => {
            assert.equal(hzbLevelCount(0, 0), 1);
            assert.equal(hzbLevelCount(-5, -5), 1);
            assert.equal(
                Number.isFinite(hzbLevelCount(Number.NaN, Number.POSITIVE_INFINITY)),
                true
            );
            assert.equal(hzbLevelCount(Number.NaN, 10), hzbLevelCount(1, 10));
            assert.deepEqual(hzbLevels(5.9, 5.1), hzbLevels(5, 5));
        });
    });

    describe("table and cell layout", () => {
        it("starts the cells at 3 · levels (base[0]) and sums each level", () => {
            for (const [width, height] of DESIGN_SIZES) {
                const levels = hzbLevels(width, height);
                assert.equal(levels[0].base, 3 * levels.length);
                let cells = 0;
                for (let l = 0; l < levels.length; l++) {
                    if (l > 0) {
                        assert.equal(
                            levels[l].base,
                            levels[l - 1].base + levels[l - 1].w * levels[l - 1].h
                        );
                    }
                    cells += levels[l].w * levels[l].h;
                }
                assert.equal(hzbFloatCount(width, height), 3 * levels.length + cells);
                assert.equal(hzbActiveEnd(levels), hzbFloatCount(width, height));
            }
        });

        it("keeps grids and bases strictly decreasing/increasing down to a 1x1 top level", () => {
            for (let width = 1; width <= 64; width++) {
                for (let height = 1; height <= 64; height++) {
                    const levels = hzbLevels(width, height);
                    const top = levels[levels.length - 1];
                    assert.equal(top.w, 1);
                    assert.equal(top.h, 1);
                    for (let l = 1; l < levels.length; l++) {
                        assert.isAtMost(levels[l].w, levels[l - 1].w);
                        assert.isAtMost(levels[l].h, levels[l - 1].h);
                        assert.isAbove(levels[l].base, levels[l - 1].base);
                        assert.isAbove(levels[l].w * levels[l].h, 0);
                    }
                    for (let l = 0; l < levels.length - 1; l++) {
                        assert.isAtLeast(Math.max(levels[l].w, levels[l].h), 2);
                    }
                }
            }
        });

        it("equals the closed-form float count (Σ w·h + 3·levels)", () => {
            for (let width = 1; width <= 128; width++) {
                for (let height = 1; height <= 128; height++) {
                    assert.equal(hzbFloatCount(width, height), closedFloatCount(width, height));
                }
            }
            for (const [width, height] of DESIGN_SIZES) {
                assert.equal(hzbFloatCount(width, height), closedFloatCount(width, height));
            }
        });

        it("returns a fresh chain per call (callers mutate their own copy)", () => {
            const first = hzbLevels(64, 64);
            first[0].base = -1;
            first.pop();
            assert.equal(hzbLevels(64, 64)[0].base, 3 * hzbLevelCount(64, 64));
            assert.equal(hzbLevels(64, 64).length, closedLevelCount(64, 64));
        });
    });

    describe("a view inside a capacity fits its pyramid", () => {
        const CAPACITIES: ReadonlyArray<readonly [number, number]> = [
            [1, 1],
            [64, 64],
            [96, 54],
            [200, 200],
            [1279, 719],
            [1280, 720],
            [1920, 1080],
            [2048, 2048],
            [2560, 1440],
            [3840, 2160],
            [5120, 2880]
        ];

        it("accepts every active size that lies inside the capacity", () => {
            for (const [capWidth, capHeight] of CAPACITIES) {
                for (let width = 1; width <= Math.min(96, capWidth); width++) {
                    for (let height = 1; height <= Math.min(96, capHeight); height++) {
                        assert.isTrue(
                            hzbActiveFits(capWidth, capHeight, width, height),
                            `${width}x${height} in ${capWidth}x${capHeight}`
                        );
                        assert.isAtMost(
                            hzbActiveEnd(hzbLevels(width, height)),
                            hzbFloatCount(capWidth, capHeight)
                        );
                    }
                }
            }
        });

        it("accepts the design sizes inside equal or larger capacities", () => {
            for (const [capWidth, capHeight] of CAPACITIES) {
                for (const [width, height] of DESIGN_SIZES) {
                    if (width <= capWidth && height <= capHeight) {
                        assert.isTrue(hzbActiveFits(capWidth, capHeight, width, height));
                    } else {
                        assert.isFalse(hzbActiveFits(capWidth, capHeight, width, height));
                    }
                }
            }
        });

        it("accepts the boundary pairs of a 2560x1440 capacity", () => {
            for (const width of [1, 2, 3, 1279, 1280, 2559, 2560]) {
                for (const height of [1, 2, 3, 719, 720, 1439, 1440]) {
                    assert.isTrue(hzbActiveFits(2560, 1440, width, height), `${width}x${height}`);
                }
            }
            // One pixel over the capacity is not a smaller view — UE clips the view rect to the
            // raster context, so the level table would address texels the pass never wrote.
            assert.isFalse(hzbActiveFits(2559, 1440, 2560, 1440));
            assert.isFalse(hzbActiveFits(2560, 1439, 2560, 1440));
            assert.isFalse(hzbActiveFits(1, 1, 2, 2));
        });

        it("rejects empty and non-finite sizes", () => {
            assert.isFalse(hzbActiveFits(2560, 1440, 0, 720));
            assert.isFalse(hzbActiveFits(2560, 1440, 1280, 0));
            assert.isFalse(hzbActiveFits(0, 0, 0, 0));
            assert.isFalse(hzbActiveFits(Number.NaN, 1440, 1280, 720));
            assert.isFalse(hzbActiveFits(2560, Number.POSITIVE_INFINITY, 1280, 720));
        });
    });

    describe("a selected level index never reaches the level count", () => {
        it("selects the hand-derived level for the whole view on the design sizes", () => {
            const expected: ReadonlyArray<readonly [number, number, number]> = [
                [1, 1, 0],
                [2, 2, 0],
                [3, 3, 0],
                [1279, 719, 8],
                [1280, 720, 8],
                [1920, 1080, 8],
                [2048, 2048, 8],
                [2560, 1440, 9],
                [3840, 2160, 9],
                [5120, 2880, 10]
            ];
            for (const [width, height, level] of expected) {
                const [x0, y0, x1, y1] = fullViewTexels(width, height);
                assert.equal(referenceMipLevel(x0, y0, x1, y1), level, `${width}x${height}`);
                assert.isBelow(level, hzbLevelCount(width, height));
            }
        });

        it("holds for every rect at the coarse sizes (all pixel rects, overlaps or not)", () => {
            // `getScreenRect` shifts before clamping: x0 is `max(pixels.x, 0)` and x1 is
            // `min(pixels.z, size − 1)`, and the texel rect takes `max(x0, x1)`, so x0 can be the
            // raw width when a rect clamps at the right edge (then the span is 0). Enumerate raw
            // pixel coordinates to cover the alignment cases as well as the "nice" rects.
            for (let width = 1; width <= 8; width++) {
                for (let height = 1; height <= 8; height++) {
                    const levels = hzbLevelCount(width, height);
                    const [wx0, wy0, wx1, wy1] = fullViewTexels(width, height);
                    const wholeViewLevel = referenceMipLevel(wx0, wy0, wx1, wy1);
                    for (let x0 = 0; x0 <= width; x0++) {
                        for (let x1 = 0; x1 <= width - 1; x1++) {
                            for (let y0 = 0; y0 <= height; y0++) {
                                for (let y1 = 0; y1 <= height - 1; y1++) {
                                    const level = referenceMipLevel(
                                        x0 >> 1,
                                        y0 >> 1,
                                        Math.max(x0, x1) >> 1,
                                        Math.max(y0, y1) >> 1
                                    );
                                    assert.isBelow(
                                        level,
                                        levels,
                                        `${width}x${height} rect ${x0},${y0}..${x1},${y1}`
                                    );
                                    // A smaller rect never selects a coarser level than the whole
                                    // view: the first term falls with the span and the +1 cannot
                                    // overtake it (the whole-view level is max(fbh-1, 0)).
                                    assert.isAtMost(level, wholeViewLevel);
                                }
                            }
                        }
                    }
                }
            }
        });

        it("holds for every size up to 512x512 (closed form)", () => {
            // The whole-view rect is the worst case: at the selected level a smaller rect's span
            // is floor(span / 2^k) for k ≥ 0, and the whole view's span at its own level is 2 or
            // 3 (so the footprint adjustment is exactly the "does a smaller rect cross 4 texels"
            // case, which can add at most one level and only when the first term was smaller).
            // `hzbLevelCount` is pinned to `closedLevelCount` by the tests above.
            for (let width = 1; width <= 512; width++) {
                for (let height = 1; height <= 512; height++) {
                    const [x0, y0, x1, y1] = fullViewTexels(width, height);
                    assert.isBelow(
                        referenceMipLevel(x0, y0, x1, y1),
                        closedLevelCount(width, height)
                    );
                }
            }
        });

        it("holds across large sizes and their neighbours", () => {
            const widths = [1, 2, 3, 4, 5, 6, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65];
            for (const baseWidth of [1279, 1280, 1920, 2047, 2048, 2049, 2560, 3840, 5120]) {
                widths.push(baseWidth - 1, baseWidth, baseWidth + 1);
            }
            for (const width of widths) {
                for (const height of widths) {
                    assert.equal(
                        hzbLevelCount(width, height),
                        closedLevelCount(width, height),
                        `level count of ${width}x${height}`
                    );
                    const [x0, y0, x1, y1] = fullViewTexels(width, height);
                    assert.isBelow(
                        referenceMipLevel(x0, y0, x1, y1),
                        hzbLevelCount(width, height),
                        `${width}x${height}`
                    );
                }
            }
        });
    });
});
