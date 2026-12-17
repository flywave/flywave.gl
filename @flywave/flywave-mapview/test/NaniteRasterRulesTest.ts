/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    MAX_RASTER_EXTENT,
    ROLLING_CACHE_NO_TRIANGLE,
    findConstraintViolation,
    rasterizeTriAdaptive,
    rasterizeTriRect,
    rasterizeTriScanline,
    setupTriangle,
    subpixelCoordinates,
    simulateRollingCache,
    type RasterTriRules,
    type SubpixelVertex
} from "../src/composing/nanite/NaniteRasterRules";

/**
 * UE 5.8.4 Nanite rasterizer triangle stage transcribed to CPU
 * (NaniteRasterizer.ush FRasterTri / SetupTriangle / RasterizeTri_Rect / RasterizeTri_Scanline,
 * NaniteRasterizationCommon.ush CalculateSubpixelCoordinates, NaniteRasterizer.usf rolling wave
 * vertex cache). The in-page GPU suite runs the TSL twin (NaniteRasterizerTriangle.ts) on the same
 * inputs and requires bit-identical results, so these tests pin the transcription itself to
 * hand-derived values and to a reference point-in-triangle test.
 */

const S = 256;
const sub = (x: number, y: number, z = 0.5, w = 4): SubpixelVertex => ({ x, y, z, w });

/** 确定性伪随机（LCG），保证每次运行同一批三角形 */
function makeRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

/**
 * 读三角形的光栅覆盖（像素 "x,y" 列表）。UE 只在 Tri.bIsValid 时调 RasterizeTri（:720、:844），
 * 两条循环对无效三角形没有定义——这里同口径直接返回空。
 */
/** 边向量断言用：取反会产生 −0，数值上与 +0 相同（入参收 readonly：RasterTriRules 的边向量是 Vec2） */
const plain = (v: readonly [number, number]): [number, number] => [
    v[0] === 0 ? 0 : v[0],
    v[1] === 0 ? 0 : v[1]
];

function coverage(tri: RasterTriRules, scanline: boolean): string[] {
    if (!tri.valid) return [];
    const out: string[] = [];
    const write = (x: number, y: number): void => {
        out.push(`${x},${y}`);
    };
    if (scanline) rasterizeTriScanline(tri, write);
    else rasterizeTriRect(tri, write);
    return out;
}

/**
 * 参考判定：像素中心（x + 0.5, y + 0.5 像素 = (x·S + S/2) 子像素）在三角形内的程度。
 * 返回三条边的有向面积（与三角形同号为正），单位子像素²；全部 ≥ 0 = 中心在三角形内或边上。
 */
function edgeAreas(
    v: [SubpixelVertex, SubpixelVertex, SubpixelVertex],
    px: number,
    py: number
): [number, number, number] {
    const cx = px * S + S / 2;
    const cy = py * S + S / 2;
    const e = (a: SubpixelVertex, b: SubpixelVertex): number =>
        (b.x - a.x) * (cy - a.y) - (b.y - a.y) * (cx - a.x);
    const e0 = e(v[0], v[1]);
    const e1 = e(v[1], v[2]);
    const e2 = e(v[2], v[0]);
    // 统一成内部为正
    const sign = e0 + e1 + e2 >= 0 ? 1 : -1;
    return [e0 * sign, e1 * sign, e2 * sign];
}

describe("NaniteRasterRules (UE SetupTriangle / RasterizeTri_Rect / RasterizeTri_Scanline / rolling vertex cache)", () => {
    describe("subpixelCoordinates (UE CalculateSubpixelCoordinates + CreateRaster)", () => {
        const viewport: [number, number] = [2560, 1440];

        it("maps the NDC origin to the viewport centre in 1/256 pixel units and keeps z / 1÷w", () => {
            const v = subpixelCoordinates([0, 0, 0.5, 10], viewport);
            // x = floor(0·(2560·256·0.5) + 2560·256·0.5 + 0.5) = 327680；y 同理 = 1440·256·0.5 = 184320
            assert.deepEqual(v, { x: 327680, y: 184320, z: 0.05, w: 0.1 });
        });

        it("puts NDC (1, 1) at the top-right corner and (−1, −1) at the bottom-left (y is down)", () => {
            assert.equal(subpixelCoordinates([1, 1, 0, 1], viewport).x, 2560 * S);
            assert.equal(subpixelCoordinates([1, 1, 0, 1], viewport).y, 0);
            assert.equal(subpixelCoordinates([-1, -1, 0, 1], viewport).x, 0);
            assert.equal(subpixelCoordinates([-1, -1, 0, 1], viewport).y, 1440 * S);
        });

        it("floors to whole subpixels (0.5 px + 1/512 px → the 0.5 px subpixel)", () => {
            // NDC x = 0.5 → 0.5·327680 + 327680.5 = 491520.5（半子像素）→ floor = 491520 = 1920 px
            const v = subpixelCoordinates([0.5, 0, 0, 1], viewport);
            assert.equal(v.x, 491520);
        });
    });

    describe("setupTriangle (UE NaniteRasterizer.ush:28-130)", () => {
        const big: [number, number] = [4096, 4096];

        it("flips the winding of a back-facing triangle for a two-sided material and sets the half-plane constants", () => {
            // V0 = (0,0)，V1 = (1px,0)，V2 = (0,1px)：DetXY = 65536 > 0 → bBackFace → 边取反
            const v: [SubpixelVertex, SubpixelVertex, SubpixelVertex] = [
                sub(0, 0, 0.5, 4),
                sub(512, 0, 0.25, 8),
                sub(0, 512, 0.75, 2)
            ];
            const tri = setupTriangle(v[0], v[1], v[2], false, big);
            assert.isTrue(tri.backFace);
            assert.isTrue(tri.windingOk);
            assert.isTrue(tri.valid);
            assert.deepEqual(tri.minPx, [0, 0]);
            assert.deepEqual(tri.maxPx, [1, 1]);
            assert.deepEqual(plain(tri.edge01), [512, 0]);
            assert.deepEqual(plain(tri.edge12), [-512, 512]);
            assert.deepEqual(plain(tri.edge20), [0, -512]);
            // 重基到 MinPixel 中心 (128,128)：C0 = 256·384 − (−256)(−128)… 换绕序后
            //   C0 = Edge12.y·V1.x − Edge12.x·V1.y = 512·384 + 512·(−128) = 131072
            //   C1 = Edge20.y·V2.x − Edge20.x·V2.y = (−512)(−128) − 0 = 65536；C2 = 0·(−128) − 512·(−128) = 65536
            //   ScaleToUnit = 256 / 262144 = 1/1024；填充约定只对 Edge12（y > 0）减 1；再 × 1/256
            assert.closeTo(tri.c0, (131072 - 1) / 256, 1e-9);
            assert.closeTo(tri.c1, 256, 1e-9);
            assert.closeTo(tri.c2, 256, 1e-9);
            // float3( -Edge12.y, -Edge20.y, -Edge01.y ) / 1024：Edge01.y 取反是 −0（数值上 = 0）
            assert.deepEqual(plain(tri.baryDx as unknown as [number, number]), [-0.5, 0.5]);
            assert.deepEqual(tri.depthPlane, [0.5, (0.25 - 0.5) / 1024, (0.75 - 0.5) / 1024]);
            assert.deepEqual(tri.invW, [4, 8, 2]);
            // 覆盖：像素 (0,0) 中心 = 三角形重心；(1,0) 与 (0,1) 的中心正好落在斜边上 → 填充约定不画
            assert.deepEqual(coverage(tri, false), ["0,0"]);
            assert.deepEqual(coverage(tri, true), ["0,0"]);
        });

        it("keeps a front-facing triangle's winding and accepts it for a single-sided material", () => {
            // V0 = (0,0)，V1 = (0,1px)，V2 = (1px,0)：DetXY = −262144 < 0 → 正面
            const v: [SubpixelVertex, SubpixelVertex, SubpixelVertex] = [
                sub(0, 0),
                sub(0, 512),
                sub(512, 0)
            ];
            const tri = setupTriangle(v[0], v[1], v[2], true, big);
            assert.isFalse(tri.backFace);
            assert.isTrue(tri.valid);
            assert.deepEqual(plain(tri.edge01), [0, -512]);
            assert.deepEqual(plain(tri.edge12), [-512, 512]);
            assert.deepEqual(plain(tri.edge20), [512, 0]);
            assert.deepEqual(coverage(tri, false), ["0,0"]);
        });

        it("culls a back-facing triangle of a single-sided material (bIsValid = !bBackFace)", () => {
            const tri = setupTriangle(sub(0, 0), sub(512, 0), sub(0, 512), true, big);
            assert.isTrue(tri.backFace);
            assert.isFalse(tri.windingOk);
            assert.isFalse(tri.valid);
            assert.deepEqual(coverage(tri, false), []);
            assert.deepEqual(coverage(tri, true), []);
        });

        it("scissors the rect to the viewport and limits it to MinPixel + 63 (UE :69-73)", () => {
            // 400 px 的直角三角形，左上角在视口外 (−2000, −2000) 子像素
            const tri = setupTriangle(
                sub(-2000, -2000),
                sub(400 * S, -2000),
                sub(-2000, 400 * S),
                false,
                big
            );
            assert.isTrue(tri.valid);
            assert.deepEqual(tri.minPx, [0, 0]);
            assert.deepEqual(tri.maxPx, [MAX_RASTER_EXTENT, MAX_RASTER_EXTENT]);
        });

        it("marks a triangle whose pixels all fall outside the viewport as invalid", () => {
            const tri = setupTriangle(
                sub(-3000, 100),
                sub(-2000, 100),
                sub(-2500, 400),
                false,
                big
            );
            // MinPixel.x = max(floor((−3000 + 127)/256), 0) = 0，MaxPixel.x = floor((−2000 − 129)/256) = −9 → MinPixel > MaxPixel
            assert.isFalse(tri.valid);
            assert.isTrue(tri.windingOk);
        });
    });

    describe("RasterizeTri_Rect == RasterizeTri_Scanline, and both agree with a reference coverage test", () => {
        const viewport: [number, number] = [64, 64];
        const random = makeRandom(20261205);
        const cases: Array<[SubpixelVertex, SubpixelVertex, SubpixelVertex]> = [];
        for (let i = 0; i < 4000; i++) {
            // 三角形大小从亚像素到跨出视口：中心散在 [−8, 72] px，半径 0.2 ~ 40 px
            const cx = (random() * 80 - 8) * S;
            const cy = (random() * 80 - 8) * S;
            const r = (0.2 + random() * random() * 40) * S;
            const pick = (): SubpixelVertex =>
                sub(
                    Math.floor(cx + (random() - 0.5) * 2 * r),
                    Math.floor(cy + (random() - 0.5) * 2 * r)
                );
            cases.push([pick(), pick(), pick()]);
        }

        it("covers exactly the same pixels with both loops on every triangle (both orientations, on- and off-screen)", () => {
            let compared = 0;
            for (const v of cases) {
                for (const cull of [false, true]) {
                    const tri = setupTriangle(v[0], v[1], v[2], cull, viewport);
                    const rect = coverage(tri, false);
                    const scan = coverage(tri, true);
                    assert.sameMembers(
                        scan,
                        rect,
                        `rect != scanline for ${JSON.stringify(v)} cull=${cull}`
                    );
                    compared++;
                }
            }
            assert.isAbove(compared, 6000);
        });

        it("covers every pixel whose centre is strictly inside, and only pixels whose centre is inside or on the triangle", () => {
            let checked = 0;
            for (const v of cases) {
                const tri = setupTriangle(v[0], v[1], v[2], false, viewport);
                if (!tri.valid) continue;
                const cov = new Set(coverage(tri, true));
                for (let y = tri.minPx[1]; y <= tri.maxPx[1]; y++) {
                    for (let x = tri.minPx[0]; x <= tri.maxPx[0]; x++) {
                        const [a0, a1, a2] = edgeAreas(v, x, y);
                        const insideMargin = Math.min(a0, a1, a2) >= 2 * S; // 距三条边都 ≥ 2 子像素（1/128 px）
                        if (insideMargin) {
                            // 裁剪后的包围矩形 + MaxPixel 钳位以内的像素，中心严格在三角形内 → 必须被画
                            assert.isTrue(
                                cov.has(`${x},${y}`),
                                `missing interior pixel ${x},${y} of ${JSON.stringify(v)}`
                            );
                        }
                    }
                }
                for (const key of cov) {
                    const [x, y] = key.split(",").map(Number);
                    const [a0, a1, a2] = edgeAreas(v, x, y);
                    assert.isAtLeast(
                        Math.min(a0, a1, a2),
                        0,
                        `pixel ${key} outside triangle ${JSON.stringify(v)}`
                    );
                    checked++;
                }
            }
            assert.isAbove(checked, 10000);
        });

        it("RasterizeTri_Adaptive: pixel-programmable always scans; otherwise only when a lane is wider than 4 px", () => {
            const narrow = setupTriangle(
                sub(10 * S, 10 * S),
                sub(13 * S, 10 * S),
                sub(10 * S, 13 * S),
                false,
                viewport
            );
            const wide = setupTriangle(
                sub(10 * S, 10 * S),
                sub(30 * S, 10 * S),
                sub(10 * S, 30 * S),
                false,
                viewport
            );
            assert.equal(
                rasterizeTriAdaptive(narrow, () => undefined, false, false),
                "rect"
            );
            assert.equal(
                rasterizeTriAdaptive(narrow, () => undefined, false, true),
                "scanline"
            );
            assert.equal(
                rasterizeTriAdaptive(narrow, () => undefined, true, false),
                "scanline"
            );
            // 自己不宽、别的 lane 宽 → WaveActiveAnyTrue 为真
            assert.equal(
                rasterizeTriAdaptive(wide, () => undefined, false, true),
                "scanline"
            );
        });
    });

    describe("simulateRollingCache (UE NaniteRasterizer.usf:612-749 pixel-programmable rolling vertex cache)", () => {
        it("reads back the exact vertex slots of a FIFO-constrained triangle strip across several 32-triangle batches", () => {
            const triCount = 70;
            const slots: number[] = [];
            for (let i = 0; i < triCount; i++) slots.push(i, i + 1, i + 2);
            assert.equal(findConstraintViolation(slots), -1);
            const got = simulateRollingCache(slots, triCount + 2);
            assert.deepEqual(Array.from(got), slots);
        });

        it("leaves the lanes beyond TriRange.Num empty and pulls vertices in whole 32-blocks", () => {
            // 33 个三角形 = 两轮；第二轮只有 lane 0 有效
            const slots = [0, 1, 2, 2, 1, 3, 2, 3, 4];
            const got = simulateRollingCache(slots, 5);
            assert.deepEqual(Array.from(got), [0, 1, 2, 2, 1, 3, 2, 3, 4]);
            const single = simulateRollingCache([7, 0, 1], 8);
            assert.deepEqual(Array.from(single), [7, 0, 1]);
            assert.equal(single.length, 3);
        });

        it("reproduces UE's stale read when the index buffer violates the 32 trailing-window constraint", () => {
            // 第一轮 32 个三角形 (2i, 2i+1, 2i+2)（满足约束，最大槽位 64）把 NumCachedVerts 推到 96
            // （三批：[0,32)、[32,64)、[64,96)）；第二轮的三角形回头引用顶点 0/1/2——它们已在两批窗口
            // 之外。UE 在补批【之前】查找：(Index − 96) & 32，0 − 96 ≡ 32 (mod 64) → 选 Cached[0] =
            // [64,96) 批的 lane 0/1/2，而 MaxVertIndex = 2 < 96 不会再补批 → 读成 64/65/66。
            // 这是 UE 算法对违约数据的原样行为，也是构建链必须跑 ConstrainClusterFIFO 的原因。
            const slots: number[] = [];
            for (let i = 0; i < 32; i++) slots.push(2 * i, 2 * i + 1, 2 * i + 2);
            slots.push(0, 1, 2);
            assert.equal(findConstraintViolation(slots), 32);
            const got = simulateRollingCache(slots, 96);
            assert.deepEqual(Array.from(got.slice(0, 96)), slots.slice(0, 96));
            assert.deepEqual(Array.from(got.slice(96)), [64, 65, 66]);
        });

        it("reproduces UE's batch-boundary quirk: a triangle whose only fresh vertex is corner x and sits exactly on a 32 boundary is read from the previous block", () => {
            // 唯一的三角形 (32, 0, 1)，簇有 33 个顶点：MaxVertIndex = max(0, 1) = 0 → 只补一批 [0,32)
            // → 槽位 32 落在 (32 − 0) & 32 ≠ 0 的 Cached[0][0]…补批后读 Cached[0][0] = 顶点 0
            const got = simulateRollingCache([32, 0, 1], 33);
            assert.deepEqual(Array.from(got), [0, 0, 1]);
        });

        it("returns exactly TriRange.Num × 3 readings (lanes beyond TriRange.Num are not triangles)", () => {
            const got = simulateRollingCache([5, 6, 7], 8);
            assert.lengthOf(got, 3);
            assert.deepEqual(Array.from(got), [5, 6, 7]);
            assert.isAtLeast(ROLLING_CACHE_NO_TRIANGLE, -1);
        });

        it("findConstraintViolation mirrors VerifyClusterConstraints (max over all three corners vs each corner, < 32)", () => {
            assert.equal(findConstraintViolation([0, 1, 31, 31, 1, 2]), -1);
            assert.equal(findConstraintViolation([0, 1, 2, 0, 1, 32]), 1);
            assert.equal(findConstraintViolation([31, 0, 1]), -1);
            assert.equal(findConstraintViolation([32, 0, 1]), 0);
        });
    });
});
