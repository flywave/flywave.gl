/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import {
    bayerMatrix,
    bayerPhaseOffset,
    cloudUpscaleJitter,
    MAX_UPSCALE_BLOCK,
    snapUpscaleBlock,
    upscalePhaseCount
} from "../../src/clouds/temporalUpscale";

/**
 * Temporal upscale: the low-res texel covers a BLOCK×BLOCK block of full-res
 * pixels. Over BLOCK² frames the low-res sample is jittered onto each pixel
 * center of the block, and the pixel under the sample displays it. The tables
 * here are what the cloud node jitters with; the resolve shader decides which
 * pixel is "current" with the same matrix (see bayerIndexNode in
 * CloudRenderNode.ts).
 */

/** The 4×4 pattern the cloud node used to be hard-coded to (row-major). */
const LEGACY_BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
/** Jitter offsets that went with it, in low-res texel units. */
const legacyOffset = (frame: number): [number, number] => {
    const i = LEGACY_BAYER4.indexOf(frame);
    return [((i % 4) + 0.5) / 4, (Math.floor(i / 4) + 0.5) / 4];
};
/** Row-major lookup of the legacy pattern at pixel (x, y). */
const legacyBayer4 = (x: number, y: number): number => LEGACY_BAYER4[y * 4 + x];

const BLOCKS = [1, 2, 4, 8];

describe("snapUpscaleBlock（resolutionScale 规整到支持的块大小）", function () {
    it("向下取到 2 的幂，1 与非法值表示全分辨率", function () {
        const cases: ReadonlyArray<[number, number]> = [
            [-3, 1],
            [0, 1],
            [0.5, 1],
            [1, 1],
            [1.9, 1],
            [2, 2],
            [3, 2],
            [4, 4],
            [5, 4],
            [6, 4],
            [7, 4],
            [8, 8],
            [12, 8],
            [16, 8],
            [Number.NaN, 1],
            [Number.POSITIVE_INFINITY, 1]
        ];
        for (const [value, expected] of cases) {
            expect(snapUpscaleBlock(value), `scale ${value}`).to.equal(expected);
        }
    });

    it("结果只会是 1/2/4/8，且不超过上限", function () {
        for (let value = -2; value <= 20; value += 0.25) {
            const block = snapUpscaleBlock(value);
            expect([1, 2, 4, 8]).to.include(block);
            expect(block).to.be.at.most(MAX_UPSCALE_BLOCK);
        }
    });
});

describe("upscalePhaseCount（一个抖动周期的帧数）", function () {
    it("N×N 块一个周期 N² 帧，全分辨率 1 帧", function () {
        for (const block of BLOCKS) {
            expect(upscalePhaseCount(block)).to.equal(block > 1 ? block * block : 1);
        }
    });
});

describe("bayerMatrix（N×N 抖动矩阵）", function () {
    it("4×4 与云节点原先写死的图案逐项一致", function () {
        const m = bayerMatrix(4);
        for (let y = 0; y < 4; y++) {
            for (let x = 0; x < 4; x++) {
                expect(m[y][x], `(${x}, ${y})`).to.equal(legacyBayer4(x, y));
            }
        }
    });

    it("2×2 是标准图案 [[0,2],[3,1]]", function () {
        expect(bayerMatrix(2)).to.deep.equal([
            [0, 2],
            [3, 1]
        ]);
    });

    it("每个块大小的值都是 [0, N²) 的排列", function () {
        for (const block of BLOCKS) {
            const values = bayerMatrix(block)
                .flat()
                .sort((a, b) => a - b);
            expect(values).to.deep.equal(Array.from({ length: block * block }, (_, i) => i));
        }
    });

    it("递归结构：低两位由粗坐标选 2×2 图案，高位由细坐标选减半矩阵", function () {
        for (const block of [4, 8]) {
            const m = bayerMatrix(block);
            const half = bayerMatrix(block / 2);
            const coarseShift = Math.log2(block) - 1;
            const fineMask = block / 2 - 1;
            for (let y = 0; y < block; y++) {
                for (let x = 0; x < block; x++) {
                    expect(m[y][x] % 4, `low bits (${x}, ${y})`).to.equal(
                        bayerMatrix(2)[y >> coarseShift][x >> coarseShift]
                    );
                    expect(Math.floor(m[y][x] / 4), `high bits (${x}, ${y})`).to.equal(
                        half[y & fineMask][x & fineMask]
                    );
                }
            }
        }
    });

    it("非 2 的幂直接报错", function () {
        expect(() => bayerMatrix(3)).to.throw(Error);
        expect(() => bayerMatrix(0)).to.throw(Error);
    });
});

describe("bayerPhaseOffset（某相位采样点在纹素内的位置）", function () {
    it("采样点就是显示它的那个像素的中心", function () {
        for (const block of BLOCKS.slice(1)) {
            const m = bayerMatrix(block);
            for (let phase = 0; phase < block * block; phase++) {
                const [ox, oy] = bayerPhaseOffset(block, phase);
                // which pixel displays this phase?
                let px = -1;
                let py = -1;
                for (let y = 0; y < block && px < 0; y++) {
                    for (let x = 0; x < block; x++) {
                        if (m[y][x] === phase) {
                            px = x;
                            py = y;
                            break;
                        }
                    }
                }
                expect(px).to.be.at.least(0);
                expect(ox).to.approximately((px + 0.5) / block, 1e-12);
                expect(oy).to.approximately((py + 0.5) / block, 1e-12);
            }
        }
    });

    it("4×4 的 16 个偏移与云节点原先的抖动表逐帧一致", function () {
        for (let frame = 0; frame < 16; frame++) {
            expect([...bayerPhaseOffset(4, frame)]).to.deep.equal(legacyOffset(frame));
        }
    });

    it("相位越界报错", function () {
        expect(() => bayerPhaseOffset(4, 16)).to.throw(RangeError);
        expect(() => bayerPhaseOffset(2, -1)).to.throw(RangeError);
    });
});

describe("cloudUpscaleJitter（低分辨率摄像机抖动）", function () {
    const virtualWidth = 256;
    const virtualHeight = 256;

    /** Sample offset in full-res pixels relative to the block centre (y down). */
    const offsetPixels = (block: number, frame: number): readonly [number, number] => {
        const [jx, jy] = cloudUpscaleJitter(block, frame, virtualWidth, virtualHeight);
        return [jx * virtualWidth, -jy * virtualHeight];
    };

    /** The pixel whose Bayer phase matches `phase`, or (-1, -1). */
    const displayingPixel = (block: number, phase: number): readonly [number, number] => {
        const matrix = bayerMatrix(block);
        for (let y = 0; y < block; y++) {
            for (let x = 0; x < block; x++) {
                if (matrix[y][x] === phase) return [x, y];
            }
        }
        return [-1, -1];
    };

    it("B>1：采样点就是显示它的那个像素的中心（B=2/4/8 全相位）", function () {
        for (const block of BLOCKS.slice(1)) {
            for (let phase = 0; phase < block * block; phase++) {
                const [px, py] = displayingPixel(block, phase);
                const [offsetX, offsetY] = offsetPixels(block, phase);
                expect(offsetX, `block ${block} phase ${phase} x`).to.approximately(
                    px + 0.5 - block / 2,
                    1e-12
                );
                expect(offsetY, `block ${block} phase ${phase} y`).to.approximately(
                    py + 0.5 - block / 2,
                    1e-12
                );
            }
        }
    });

    it("B>1 的抖动周期是 B² 帧", function () {
        for (const block of BLOCKS.slice(1)) {
            for (let phase = 0; phase < block * block; phase++) {
                expect(offsetPixels(block, phase), `block ${block} phase ${phase}`).to.deep.equal(
                    offsetPixels(block, phase + block * block)
                );
            }
        }
    });

    it("全分辨率（B=1）：经典 4×4 TAA 抖动，保持亚像素且 16 帧一周期", function () {
        for (let frame = 0; frame < 16; frame++) {
            const [offsetX, offsetY] = offsetPixels(1, frame);
            expect(Math.abs(offsetX), `frame ${frame} x`).to.be.at.most(0.375 + 1e-12);
            expect(Math.abs(offsetY), `frame ${frame} y`).to.be.at.most(0.375 + 1e-12);
        }
        expect(offsetPixels(1, 0)).to.deep.equal(offsetPixels(1, 16));
    });

    it("回归：2×2 块不再沿用 4×4 抖动（旧 max(B,4) 公式偏出中心 0～1 px）", function () {
        const block = 2;
        let legacyWorstError = 0;
        for (let frame = 0; frame < 16; frame++) {
            const phase = frame % (block * block);
            const [px, py] = displayingPixel(block, phase);
            const [centerX, centerY] = [px + 0.5 - block / 2, py + 0.5 - block / 2];

            // The retired formula: 4×4 table indexed by frame, 4× scale.
            const [lox, loy] = legacyOffset(frame);
            const legacyX = (lox - 0.5) * 4;
            const legacyY = (loy - 0.5) * 4;
            legacyWorstError = Math.max(
                legacyWorstError,
                Math.abs(legacyX - centerX),
                Math.abs(legacyY - centerY)
            );

            // The fixed helper puts the sample exactly on that pixel's centre.
            const [offsetX, offsetY] = offsetPixels(block, frame);
            expect(offsetX, `frame ${frame} x`).to.approximately(centerX, 1e-12);
            expect(offsetY, `frame ${frame} y`).to.approximately(centerY, 1e-12);
        }
        expect(legacyWorstError).to.equal(1);
    });
});

/**
 * Emulates one full jitter cycle on a static image, the way the resolve pass
 * works: at each phase the low-res texel of every BLOCK×BLOCK block is
 * sampled at the phase's jitter offset, and the pixel the matrix marks as
 * current displays that sample; every other pixel keeps its history.
 */
function upscaleOnce(
    block: number,
    image: (x: number, y: number) => number,
    width: number,
    height: number,
    matrix: number[][] = bayerMatrix(block),
    offset: (n: number, phase: number) => readonly [number, number] = bayerPhaseOffset
): { pixels: Float64Array; displayed: Uint8Array } {
    const pixels = new Float64Array(width * height);
    const displayed = new Uint8Array(width * height);
    const n = matrix.length;
    for (let phase = 0; phase < n * n; phase++) {
        // jittered sample position inside the block, in full-res pixels
        const [ox, oy] = offset(n, phase);
        const sampleX = ox * block - 0.5;
        const sampleY = oy * block - 0.5;
        for (let by = 0; by < height; by += block) {
            for (let bx = 0; bx < width; bx += block) {
                const sample = image(bx + sampleX, by + sampleY);
                for (let y = 0; y < Math.min(block, n); y++) {
                    for (let x = 0; x < Math.min(block, n); x++) {
                        if (matrix[y][x] === phase) {
                            pixels[(by + y) * width + bx + x] = sample;
                            displayed[(by + y) * width + bx + x] = 1;
                        }
                    }
                }
            }
        }
    }
    return { pixels, displayed };
}

/** Counters telling a converged upscale (all shown, all exact) from a broken one. */
function audit(
    result: { pixels: Float64Array; displayed: Uint8Array },
    image: (x: number, y: number) => number,
    width: number,
    height: number
): { shown: number; wrong: number } {
    let shown = 0;
    let wrong = 0;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = y * width + x;
            if (!result.displayed[i]) continue;
            shown++;
            if (result.pixels[i] !== image(x, y)) wrong++;
        }
    }
    return { shown, wrong };
}

describe("时域上采样仿真（静止图像，一个完整周期）", function () {
    const width = 24;
    const height = 16;
    // A value per pixel centre plus a sub-pixel gradient, so a sample taken
    // off the centre differs from the centre sample.
    const image = (x: number, y: number): number =>
        ((Math.floor(x) * 7 + Math.floor(y) * 13) % 97) + (x % 1) * 3 + (y % 1) * 5;

    for (const block of [2, 4, 8]) {
        it(`块 ${block}×${block}：周期结束后每个像素都显示过，且显示的是自己中心的采样值`, function () {
            const result = upscaleOnce(block, image, width, height);
            expect(audit(result, image, width, height)).to.deep.equal({
                shown: width * height,
                wrong: 0
            });
        });
    }

    it("反例：8×8 块沿用 4×4 图案与抖动（修复前 resolutionScale = 8）→ 每块 48 个像素永远是空洞", function () {
        const legacy4 = Array.from({ length: 4 }, (_, y) =>
            Array.from({ length: 4 }, (_, x) => legacyBayer4(x, y))
        );
        const result = upscaleOnce(8, image, width, height, legacy4, (n, phase) =>
            legacyOffset(phase)
        );
        // 16 of the 64 pixels per block are ever current, and those get samples
        // taken two pixels away.
        expect(audit(result, image, width, height)).to.deep.equal({
            shown: (width / 8) * (height / 8) * 16,
            wrong: (width / 8) * (height / 8) * 16
        });
    });

    it("反例：2×2 块沿用 4×4 抖动（修复前 resolutionScale = 2）→ 像素显示了偏离中心的采样", function () {
        const result = upscaleOnce(2, image, width, height, bayerMatrix(2), (n, phase) =>
            legacyOffset(phase)
        );
        expect(audit(result, image, width, height)).to.deep.equal({
            shown: width * height,
            wrong: width * height
        });
    });
});
