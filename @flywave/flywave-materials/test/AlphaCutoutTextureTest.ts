/* Copyright (C) 2026 flywave.gl contributors */

import { assert } from "chai";

import {
    buildAlphaCutoutMips,
    DEFAULT_ALPHA_COVERAGE_THRESHOLDS,
    dilateRgbIntoTransparent,
    scaleChannelForAlphaCoverage
} from "../src/AlphaCutoutTexture";

function makeTexture(
    width: number,
    height: number,
    pixel: (x: number, y: number) => [number, number, number, number]
): Uint8ClampedArray {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const [r, g, b, a] = pixel(x, y);
            const i = (y * width + x) * 4;
            data[i] = r;
            data[i + 1] = g;
            data[i + 2] = b;
            data[i + 3] = a;
        }
    }
    return data;
}

function coverage(data: Uint8ClampedArray, channel: number, threshold: number): number {
    let passed = 0;
    const count = data.length / 4;
    for (let i = channel; i < data.length; i += 4) {
        if (data[i] / 255 >= threshold) passed++;
    }
    return passed / count;
}

describe("AlphaCutoutTexture (UE alpha-cutout mip alignment)", () => {
    it("matches UE's default AlphaCoverageThresholds (alpha only, 0.75)", () => {
        assert.deepEqual(DEFAULT_ALPHA_COVERAGE_THRESHOLDS, [0, 0, 0, 0.75]);
    });

    describe("dilateRgbIntoTransparent", () => {
        it("fills every alpha==0 texel with the nearest visible RGB without touching alpha", () => {
            const data = makeTexture(5, 5, (x, y) =>
                x === 2 && y === 2 ? [10, 200, 30, 255] : [0, 0, 0, 0]
            );
            const filled = dilateRgbIntoTransparent(data, 5, 5);
            assert.strictEqual(filled, 24);
            for (let y = 0; y < 5; y++) {
                for (let x = 0; x < 5; x++) {
                    const i = (y * 5 + x) * 4;
                    assert.deepEqual(
                        [data[i], data[i + 1], data[i + 2]],
                        [10, 200, 30],
                        `rgb at (${x},${y})`
                    );
                    assert.strictEqual(data[i + 3], x === 2 && y === 2 ? 255 : 0);
                }
            }
        });

        it("honours maxDistance (only the requested neighbourhood is filled)", () => {
            const data = makeTexture(5, 5, (x, y) =>
                x === 2 && y === 2 ? [1, 2, 3, 255] : [0, 0, 0, 0]
            );
            const filled = dilateRgbIntoTransparent(data, 5, 5, 1);
            assert.strictEqual(filled, 8);
            for (const [x, y] of [
                [1, 1],
                [2, 1],
                [3, 1],
                [1, 2],
                [3, 2],
                [1, 3],
                [2, 3],
                [3, 3]
            ]) {
                const i = (y * 5 + x) * 4;
                assert.deepEqual([data[i], data[i + 1], data[i + 2]], [1, 2, 3]);
            }
            // corners stay transparent black at distance 1
            const corner = (4 * 5 + 4) * 4;
            assert.deepEqual([data[corner], data[corner + 1], data[corner + 2]], [0, 0, 0]);
        });

        it("dilateMinAlpha ignores low-alpha border colors as dilation sources", () => {
            const data = makeTexture(6, 6, (x, y) => {
                if (x >= 2 && x <= 3 && y >= 2 && y <= 3) return [20, 200, 40, 255];
                // Low-alpha teal texel far from the opaque block: if it seeded the
                // BFS its neighbours would turn teal before the green wave arrives.
                if (x === 5 && y === 1) return [10, 150, 150, 50];
                return [0, 0, 0, 0];
            });
            const filled = buildAlphaCutoutMips(data, 6, 6, {
                dilateMinAlpha: 0.5,
                thresholds: [0, 0, 0, 0]
            })[0].data;
            for (let y = 0; y < 6; y++) {
                for (let x = 0; x < 6; x++) {
                    const i = (y * 6 + x) * 4;
                    assert.deepEqual(
                        [filled[i], filled[i + 1], filled[i + 2]],
                        [20, 200, 40],
                        `rgb at (${x},${y})`
                    );
                    const expectedAlpha =
                        x === 5 && y === 1 ? 50 : x >= 2 && x <= 3 && y >= 2 && y <= 3 ? 255 : 0;
                    assert.strictEqual(filled[i + 3], expectedAlpha);
                }
            }
        });

        it("is a no-op with no visible texels (and never invents color)", () => {
            const data = makeTexture(2, 2, () => [0, 0, 0, 0]);
            const filled = dilateRgbIntoTransparent(data, 2, 2);
            assert.strictEqual(filled, 0);
            assert.deepEqual(Array.from(data), new Array(16).fill(0));
        });
    });

    describe("buildAlphaCutoutMips", () => {
        it("builds the full halving chain down to 1x1 and keeps level 0 intact", () => {
            const base = makeTexture(8, 8, (x, y) => [
                x * 30,
                y * 30,
                (x + y) * 15,
                x === y ? 255 : 0
            ]);
            const original = base.slice();
            const mips = buildAlphaCutoutMips(base, 8, 8, {
                thresholds: [0, 0, 0, 0],
                dilate: false
            });
            assert.deepEqual(
                mips.map(m => [m.width, m.height]),
                [
                    [8, 8],
                    [4, 4],
                    [2, 2],
                    [1, 1]
                ]
            );
            assert.deepEqual(Array.from(mips[0].data), Array.from(original));
        });

        it("averages sRGB mips in linear light (black/white 2x2 -> 188, not 127)", () => {
            const texture = makeTexture(2, 2, (x, y) =>
                x === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255]
            );
            const srgb = buildAlphaCutoutMips(texture, 2, 2, {
                srgb: true,
                thresholds: [0, 0, 0, 0],
                dilate: false
            });
            assert.strictEqual(srgb[srgb.length - 1].data[0], 188);
            const linear = buildAlphaCutoutMips(texture, 2, 2, {
                srgb: false,
                thresholds: [0, 0, 0, 0],
                dilate: false
            });
            assert.strictEqual(linear[linear.length - 1].data[0], 128);
        });

        it("dilation prevents black transparent texels from darkening mip RGB", () => {
            const texture = makeTexture(4, 4, (x, y) =>
                (x + y) % 2 === 0 ? [20, 200, 40, 255] : [0, 0, 0, 0]
            );
            const dilated = buildAlphaCutoutMips(texture, 4, 4, {
                thresholds: [0, 0, 0, 0],
                dilate: true
            });
            const raw = buildAlphaCutoutMips(texture, 4, 4, {
                thresholds: [0, 0, 0, 0],
                dilate: false
            });
            // level 1 (2x2): each cell covers 2 opaque + 2 transparent texels
            const d = dilated[1].data;
            const r = raw[1].data;
            assert.deepEqual([d[0], d[1], d[2], d[3]], [20, 200, 40, 128]);
            assert.deepEqual([r[0], r[1], r[2], r[3]], [10, 100, 20, 128]);
        });

        it("preserves alpha coverage per enabled threshold channel across mips", () => {
            // Deterministic varied alpha pattern so scaling has a real distribution.
            const width = 32;
            const height = 32;
            const texture = makeTexture(width, height, (x, y) => {
                const alpha = ((x * 7 + y * 13) % 17) * 15;
                return [200, 120, 40, alpha];
            });
            const threshold = 0.75;
            const target = coverage(texture, 3, threshold);
            assert.isAbove(target, 0.05);
            assert.isBelow(target, 0.95);
            const mips = buildAlphaCutoutMips(texture, width, height, {
                thresholds: [0, 0, 0, threshold],
                dilate: false
            });
            for (let level = 1; level < mips.length; level++) {
                const mip = mips[level];
                const cells = mip.width * mip.height;
                const actual = coverage(mip.data, 3, threshold);
                const allowed = 2 / cells;
                assert.closeTo(
                    actual,
                    target,
                    allowed,
                    `mip ${level} coverage ${actual} vs base ${target}`
                );
            }
        });

        it("scales only channels with a non-zero threshold (RGB untouched for [0,0,0,0.75])", () => {
            const width = 16;
            const height = 16;
            const texture = makeTexture(width, height, (x, y) => [
                (x * 17) % 256,
                (y * 19) % 256,
                (x * y * 5) % 256,
                ((x + y * 3) % 11) * 20
            ]);
            const scaled = buildAlphaCutoutMips(texture, width, height, {
                thresholds: [0, 0, 0, 0.75],
                dilate: false
            });
            const unscaled = buildAlphaCutoutMips(texture, width, height, {
                thresholds: [0, 0, 0, 0],
                dilate: false
            });
            for (let level = 1; level < scaled.length; level++) {
                const a = scaled[level].data;
                const b = unscaled[level].data;
                assert.lengthOf(a, b.length);
                for (let i = 0; i < a.length; i += 4) {
                    assert.strictEqual(a[i], b[i], `R level ${level} @${i}`);
                    assert.strictEqual(a[i + 1], b[i + 1], `G level ${level} @${i}`);
                    assert.strictEqual(a[i + 2], b[i + 2], `B level ${level} @${i}`);
                }
            }
        });

        it("scaleChannelForAlphaCoverage preserves a mixed distribution without overshoot", () => {
            const values = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
            const level = new Float32Array(values.length * 4);
            values.forEach((v, i) => {
                level[i * 4 + 3] = v;
            });
            // At threshold 0.75 only 0.8/0.9 pass: target 0.2
            scaleChannelForAlphaCoverage(level, 3, 0.75, 0.2);
            let passed = 0;
            for (let i = 3; i < level.length; i += 4) {
                if (level[i] >= 0.75) passed++;
            }
            assert.closeTo(passed / values.length, 0.2, 0.11);
        });

        it("handles all-transparent and all-opaque textures without NaN/overflow", () => {
            const transparent = buildAlphaCutoutMips(
                makeTexture(4, 4, () => [0, 0, 0, 0]),
                4,
                4
            );
            assert.lengthOf(transparent, 3);
            assert.isTrue(transparent.every(mip => Array.from(mip.data).every(v => v === 0)));
            const opaque = buildAlphaCutoutMips(
                makeTexture(4, 4, () => [100, 150, 200, 255]),
                4,
                4
            );
            const last = opaque[opaque.length - 1];
            assert.deepEqual(Array.from(last.data), [100, 150, 200, 255]);
        });

        it("rejects a byte length that does not match width*height*4", () => {
            assert.throws(() => buildAlphaCutoutMips(new Uint8ClampedArray(15), 2, 2));
        });
    });
});
