/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    boxCullFrustumOrtho,
    boxCullFrustumPerspective,
    effectiveMinPixelsPerEdgeHW,
    getProjectedEdgeScaleMin,
    getScreenRect,
    hzbVisible,
    mipLevelForRect,
    mirrorClusterDecision,
    NANITE_MAX_SOFTWARE_EDGE_PX,
    screenErrorRatio,
    smallEnoughToDraw,
    type MirrorView,
    type ScreenRectRules
} from "../src/composing/nanite/NaniteCullingRules";

/**
 * UE 5.8.4 culling decision formulas transcribed to CPU
 * (NaniteCullingCommon.ush GetProjectedEdgeScales, NaniteClusterCulling.usf SmallEnoughToDraw,
 * NaniteHZBCull.ush BoxCullFrustumPerspective). The in-page GPU suite recomputes every visible
 * cluster with these functions and compares against the kernel's USE_HW flag, so these tests pin
 * the transcriptions themselves to hand-derived values.
 */

const FORWARD: [number, number, number] = [0, 0, 1];

/** 本仓 reversed-Z 透视投影（列主序 16 个数），近平面处 NDC z = 1：clip.z = e10·z_view + e14，w = −z_view */
function reversedPerspective(near: number, far: number, fovY = 90): Float32Array {
    const f = 1 / Math.tan((fovY * Math.PI) / 360);
    const e = new Float32Array(16);
    e[0] = f;
    e[5] = f;
    e[11] = -1;
    e[10] = near / (far - near);
    e[14] = (near * far) / (far - near);
    return e;
}

describe("NaniteCullingRules (UE GetProjectedEdgeScales / SmallEnoughToDraw / BoxCullFrustumPerspective)", () => {
    describe("getProjectedEdgeScaleMin", () => {
        it("is (z − r)·sqrt(z² − r²) / z for a sphere centred on the view axis", () => {
            // 正对视轴：x = 0，Ty = distToT / z，MinZ = z − r ⇒ pes = (z − r)·sqrt(z² − r²)/z
            const z = 100;
            const r = 1;
            const expected = ((z - r) * Math.sqrt(z * z - r * r)) / z;
            assert.closeTo(getProjectedEdgeScaleMin([0, 0, z], r, FORWARD, 1), expected, 1e-9);
        });

        it("shrinks as the sphere moves off-axis (the nearest visible point gets closer to the near plane)", () => {
            const onAxis = getProjectedEdgeScaleMin([0, 0, 100], 5, FORWARD, 1);
            const offAxis = getProjectedEdgeScaleMin([80, 0, 60], 5, FORWARD, 1);
            assert.isBelow(offAxis, onAxis);
            assert.isAbove(offAxis, 0);
        });

        it("is 0 when the whole sphere is behind the near plane, and positive as soon as it reaches in front", () => {
            assert.equal(getProjectedEdgeScaleMin([0, 0, 0.5], 0.4, FORWARD, 1), 0); // z + r = 0.9 < near
            assert.isAbove(getProjectedEdgeScaleMin([0, 0, 0.8], 0.4, FORWARD, 1), 0); // z + r = 1.2 > near
        });

        it("grows linearly with the radius for a sphere straddling the camera (near-plane branch)", () => {
            // 球心 = 相机（x = 0，z = 0，r = 5）：DistToTSq < 0 走近平面分支，H = near
            //   By：Bx = max(0 − sqrt(r² − H²), 0) = 0 ⇒ By = near / near = 1
            //   Ty：Tx = 0 + sqrt(r² − H²) ⇒ Ty = near / sqrt(Tx² + near²) = near / r
            //   MinZ = max(z − r, near) = near ⇒ pes = MinZ · Ty = near / r
            assert.closeTo(getProjectedEdgeScaleMin([0, 0, 0], 5, FORWARD, 1), 0.2, 1e-9);
        });
    });

    describe("smallEnoughToDraw (NaniteClusterCulling.usf:287-312)", () => {
        const base = {
            projectedEdgeScaleMin: 100,
            lodError: 0.5,
            edgeLength: 2,
            uniformScale: 1,
            maxScale: 1,
            lodScale: 1000,
            lodScaleHW: 31.25
        };

        it("bVisible = pes > uniformScale · lodError · lodScale", () => {
            assert.equal(
                smallEnoughToDraw({ ...base, projectedEdgeScaleMin: 500.01 }).visible,
                true
            );
            assert.equal(
                smallEnoughToDraw({ ...base, projectedEdgeScaleMin: 499.99 }).visible,
                false
            );
        });

        it("routes to hardware when pes < maxScale · |edgeLength| · lodScaleHW (edge projects past MinPixelsPerEdgeHW)", () => {
            // 1 · 2 · 31.25 = 62.5
            assert.equal(
                smallEnoughToDraw({ ...base, projectedEdgeScaleMin: 62.49 }).useHardwareRaster,
                true
            );
            assert.equal(
                smallEnoughToDraw({ ...base, projectedEdgeScaleMin: 62.51 }).useHardwareRaster,
                false
            );
        });

        it("uses |edgeLength| (leaf clusters carry a negative EdgeLength as a marker)", () => {
            assert.equal(
                smallEnoughToDraw({ ...base, edgeLength: -2, projectedEdgeScaleMin: 62.49 })
                    .useHardwareRaster,
                true
            );
        });

        it("scales the hardware test with the instance's largest scale component and the LOD test with its smallest", () => {
            assert.equal(
                smallEnoughToDraw({ ...base, maxScale: 2, projectedEdgeScaleMin: 124.9 })
                    .useHardwareRaster,
                true
            );
            assert.equal(
                smallEnoughToDraw({ ...base, uniformScale: 2, projectedEdgeScaleMin: 999.9 })
                    .visible,
                false
            );
            assert.equal(
                smallEnoughToDraw({ ...base, uniformScale: 2, projectedEdgeScaleMin: 1000.1 })
                    .visible,
                true
            );
        });

        it("FORCE_HW_RASTER routes everything to hardware", () => {
            const r = smallEnoughToDraw({
                ...base,
                projectedEdgeScaleMin: 1e6,
                forceHardwareRaster: true
            });
            assert.equal(r.useHardwareRaster, true);
            assert.equal(r.visible, true);
        });
    });

    describe("effectiveMinPixelsPerEdgeHW (software raster's 64px validity bound, UE SetupTriangle MinPixel+63)", () => {
        it("keeps every positive threshold inside the bound (UE default 32 unchanged)", () => {
            assert.equal(NANITE_MAX_SOFTWARE_EDGE_PX, 63);
            assert.equal(effectiveMinPixelsPerEdgeHW(32), 32);
            assert.equal(effectiveMinPixelsPerEdgeHW(1), 1);
            assert.equal(effectiveMinPixelsPerEdgeHW(63), 63);
        });

        it("clamps out-of-domain thresholds instead of letting the software raster crop >64px triangles", () => {
            assert.equal(effectiveMinPixelsPerEdgeHW(64), 63);
            assert.equal(effectiveMinPixelsPerEdgeHW(1000), 63);
            // 台架"不按阈值路由"（≤0 映射为 +∞）同样落在 63：大簇仍交硬件
            assert.equal(effectiveMinPixelsPerEdgeHW(0), 63);
            assert.equal(effectiveMinPixelsPerEdgeHW(-1), 63);
            assert.equal(effectiveMinPixelsPerEdgeHW(Number.POSITIVE_INFINITY), 63);
        });

        it("routes clusters whose projected longest edge exceeds 63px to hardware even at the +∞ bench setting", () => {
            const k = 1000; // ViewToPixels
            const threshold = effectiveMinPixelsPerEdgeHW(0); // 63
            const lodScaleHW = k / threshold;
            const input = {
                lodError: 0.5,
                edgeLength: 1,
                uniformScale: 1,
                maxScale: 1,
                lodScale: 1000,
                lodScaleHW
            };
            // 投影边长 = edgeLength · k / pes：62.9px → 软件；63.1px → 硬件
            assert.equal(
                smallEnoughToDraw({ ...input, projectedEdgeScaleMin: k / 62.9 }).useHardwareRaster,
                false
            );
            assert.equal(
                smallEnoughToDraw({ ...input, projectedEdgeScaleMin: k / 63.1 }).useHardwareRaster,
                true
            );
            // 恰好 63px 走软件（判据是严格 >，与 UE SmallEnoughToDraw 的 "<" 同向）
            assert.equal(
                smallEnoughToDraw({ ...input, projectedEdgeScaleMin: k / 63 }).useHardwareRaster,
                false
            );
        });
    });

    describe("boxCullFrustumPerspective (NaniteHZBCull.ush)", () => {
        const near = 1;
        const far = 100;
        const proj = reversedPerspective(near, far);
        const clipZ: [number, number] = [-proj[10], proj[14]];

        function cullBox(center: [number, number, number], extent: [number, number, number]) {
            // 相机看 +z（UE 约定），本仓投影看 −z_view：clip = P · diag(1, 1, −1, 1) · 点
            const diag = [1, 1, -1, 1];
            const m = new Float32Array(16);
            for (let c = 0; c < 4; c++) {
                for (let r = 0; r < 4; r++) m[c * 4 + r] = proj[c * 4 + r] * diag[c];
            }
            return boxCullFrustumPerspective(center, extent, m, clipZ);
        }

        it("keeps a box fully inside the frustum, crossing nothing", () => {
            const c = cullBox([0, 0, 50], [1, 1, 1]);
            assert.isTrue(c.visible);
            assert.isFalse(c.crossesNearPlane);
            assert.isFalse(c.crossesFarPlane);
            assert.closeTo(c.maxW, 51, 1e-6);
        });

        it("flags a box straddling the near plane (crossesNearPlane, still visible)", () => {
            const c = cullBox([0, 0, 1], [1, 1, 1]);
            assert.isTrue(c.crossesNearPlane);
            assert.isTrue(c.visible);
        });

        it("flags a box straddling the far plane (crossesFarPlane, still visible)", () => {
            const c = cullBox([0, 0, 100], [1, 1, 1]);
            assert.isTrue(c.crossesFarPlane);
            assert.isTrue(c.visible);
        });

        it("culls a box entirely behind the camera and one entirely beyond the far plane", () => {
            assert.isFalse(cullBox([0, 0, -5], [1, 1, 1]).visible);
            assert.isFalse(cullBox([0, 0, 200], [1, 1, 1]).visible);
        });

        it("culls a box entirely outside a side plane but keeps one that overlaps the frustum side", () => {
            // 90° fov：z = 50 处半宽 50
            assert.isFalse(cullBox([70, 0, 50], [1, 1, 1]).visible);
            assert.isTrue(cullBox([49, 0, 50], [1, 1, 1]).visible);
        });
    });
});

describe("NaniteCullingRules mirror cut (UE ShouldVisitChildInternal + SmallEnoughToDraw on the GPU instance table)", () => {
    /** 单位模型矩阵的视图：相机在原点、看向 +Z */
    const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const view = (overrides: Partial<MirrorView> = {}): MirrorView => ({
        viewForward: FORWARD,
        nearPlane: 1,
        minScale: 1,
        maxScale: 1,
        model: IDENTITY,
        kOverTarget: 100,
        ortho: false,
        ...overrides
    });

    describe("screenErrorRatio", () => {
        it("uses GetProjectedEdgeScales' ortho branch: pes is 1 regardless of distance (NaniteCullingCommon.ush:114-118)", () => {
            // 远处（10 km）的小误差簇：透视公式下 pes ≈ 9999 → 误差像素趋近 0（"够细"）；
            // 正交投影（阴影视图的级联相机）pes 恒为 1 → 误差像素 = LODError · UniformScale · LODScale
            const sphere = [0, 0, 10000, 1];
            const perspective = screenErrorRatio(0.25, sphere, view({ kOverTarget: 50 }));
            const orthographic = screenErrorRatio(
                0.25,
                sphere,
                view({ kOverTarget: 50, ortho: true })
            );
            assert.closeTo(orthographic, 0.25 * 50, 1e-9);
            assert.isBelow(perspective, orthographic * 1e-3);
            // 正交下近面不参与：整球在"近平面之后"的透视判定（pes = 0 → 比值 0）不适用
            const behind = screenErrorRatio(
                0.25,
                sphere,
                view({ kOverTarget: 50, nearPlane: 20000 })
            );
            const behindOrtho = screenErrorRatio(
                0.25,
                sphere,
                view({ kOverTarget: 50, nearPlane: 20000, ortho: true })
            );
            assert.equal(behind, 0);
            assert.closeTo(behindOrtho, 0.25 * 50, 1e-9);
        });
        it("is LODError · UniformScale · LODScale / pes for a sphere on the view axis (unit instance)", () => {
            // 球心 (0,0,100)、半径 1：pes = (100 − 1) · sqrt(100² − 1²) / 100 ≈ 0.989951
            const pes = getProjectedEdgeScaleMin([0, 0, 100], 1, FORWARD, 1);
            assert.closeTo(
                screenErrorRatio(0.5, [0, 0, 100, 1], view({ kOverTarget: 100 })),
                (0.5 * 100) / pes,
                1e-12
            );
        });

        it("transforms the LOD sphere centre by the instance matrix and scales its radius by maxScale", () => {
            // 实例：绕 Z 转 90° + 平移到 (0,0,100)，缩放 (2, 2, 2)。局部球心 (3, 0, 0)、半径 1
            // → 世界球心 (0, 3, 100)·缩放 → (0, 6, 200)…（缩放 2 时平移也乘）：球心 (0, 6, 200)、半径 2
            const cos = Math.cos(Math.PI / 2);
            const sin = Math.sin(Math.PI / 2);
            const model = [
                2 * cos,
                2 * sin,
                0,
                0,
                -2 * sin,
                2 * cos,
                0,
                0,
                0,
                0,
                2,
                0,
                0,
                0,
                100,
                1
            ];
            const local: [number, number, number] = [3, 0, 0];
            const centre: [number, number, number] = [
                model[0] * local[0] + model[4] * local[1] + model[8] * local[2] + model[12],
                model[1] * local[0] + model[5] * local[1] + model[9] * local[2] + model[13],
                model[2] * local[0] + model[6] * local[1] + model[10] * local[2] + model[14]
            ];
            assert.deepEqual(
                centre.map(v => +v.toFixed(9)),
                [0, 6, 100]
            );
            const expected = getProjectedEdgeScaleMin(centre, 2, FORWARD, 1);
            const got = screenErrorRatio(
                0.25,
                [3, 0, 0, 1],
                view({ model, maxScale: 2, minScale: 2, kOverTarget: 50 })
            );
            assert.closeTo(got, (0.25 * 2 * 50) / expected, 1e-12);
            // 若漏乘实例矩阵（球心留在局部 (3,0,0)）：pes 完全不同，比值明显不同
            const withoutMatrix = screenErrorRatio(0.25, [3, 0, 0, 1], view({ kOverTarget: 50 }));
            assert.isAbove(Math.abs(got - withoutMatrix), 1e-3);
        });

        it("returns 0 (no refinement demand) when the whole sphere is behind the near plane", () => {
            assert.equal(screenErrorRatio(1, [0, 0, 0.5, 0.2], view()), 0);
        });
    });

    describe("mirrorClusterDecision", () => {
        const cluster = [0, 0, 100, 1];
        const group = [0, 0, 200, 5];
        it("prunes the subtree only when the consumer group is fine for every view", () => {
            // 组误差比 = 0.5 · 100 / pes(200, 5) ≈ 50 / 195 ≈ 0.256 ≤ 1 → 组够细 → pruned
            assert.equal(
                mirrorClusterDecision(5, cluster, 7, 0.5, group, -1, true, [view()]),
                "pruned"
            );
            // 两个视图里有一个觉得组不够细 → 不剪枝；簇自身 5·100/pes(100,1) 远 > 1 且无生成组 → drawn
            assert.equal(
                mirrorClusterDecision(5, cluster, 7, 0.5, group, -1, true, [
                    view(),
                    view({ kOverTarget: 1e9 })
                ]),
                "drawn"
            );
        });

        it("draws the cluster when it is small enough, has no generating group, or its children are not fully loaded", () => {
            assert.equal(
                mirrorClusterDecision(0.5, cluster, -1, 0, null, 3, true, [view()]),
                "drawn"
            );
            assert.equal(
                mirrorClusterDecision(5, cluster, -1, 0, null, -1, false, [view()]),
                "drawn"
            );
            assert.equal(
                mirrorClusterDecision(5, cluster, -1, 0, null, 3, false, [view()]),
                "drawn"
            );
        });

        it("descends when the cluster is too coarse and its children are available", () => {
            assert.equal(
                mirrorClusterDecision(5, cluster, -1, 0, null, 3, true, [view()]),
                "descend"
            );
            // 每个实例独立判定（UE 每个 FNaniteView 对全部实例做 ProcessCluster）：实例 A 觉得够细
            // 画粗簇、实例 B 觉得不够细要子簇，流式需求是两者的并集——有任一实例不够细就要下探
            assert.equal(
                mirrorClusterDecision(5, cluster, -1, 0, null, 3, true, [
                    view({ minScale: 1e-6 }),
                    view()
                ]),
                "descend"
            );
            // 全部实例都觉得够细 → 不下探
            assert.equal(
                mirrorClusterDecision(5, cluster, -1, 0, null, 3, true, [view({ minScale: 1e-6 })]),
                "drawn"
            );
        });
    });
});

describe("boxCullFrustumOrtho (UE NaniteHZBCull.ush:414-440; orthographic views and depth-clamped shadow views)", () => {
    // 正交相机：left −10 / right 10 / bottom −5 / top 5 / near 1 / far 101，reversed-Z [0,1]：
    //   x_clip = x_view / 10，y_clip = y_view / 5，z_clip = (far + z_view) / (far − near)（w = 1）
    // 列主序：col0 = (0.1,0,0,0)，col1 = (0,0.2,0,0)，col2 = (0,0,0.01,0)，col3 = (0,0,1.01,1)
    const ORTHO = [0.1, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 0.01, 0, 0, 0, 1.01, 1];
    /** 列主序 4×4 乘法 A × B（a、b 各 16 个数） */
    const mul4 = (a: number[], b: number[]): number[] => {
        const out = new Array<number>(16).fill(0);
        for (let c = 0; c < 4; c++) {
            for (let r = 0; r < 4; r++) {
                for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
            }
        }
        return out;
    };
    const closeVec = (got: readonly number[], want: readonly number[]): void => {
        assert.lengthOf(got, want.length);
        got.forEach((v, i) => assert.closeTo(v, want[i], 1e-12));
    };

    it("maps a box in the middle of the frustum to a visible clip-space AABB that crosses neither plane", () => {
        // 盒心在视轴上 5m 处（z_view = −5）、半长 1：z_clip = 0.96，ClipDelta = (0.1, 0.2, 0.01)
        const cull = boxCullFrustumOrtho([0, 0, -5], [1, 1, 1], ORTHO, true);
        closeVec(cull.rectMin, [-0.1, -0.2, 0.95]);
        closeVec(cull.rectMax, [0.1, 0.2, 0.97]);
        assert.isTrue(cull.visible);
        assert.isFalse(cull.crossesNearPlane);
        assert.isFalse(cull.crossesFarPlane);
        assert.equal(cull.maxW, 1);
    });

    it("keeps a box in front of the near plane only when near clipping is disabled (depth clamp)", () => {
        // 盒心在近平面之前（z_view = +0.5）、半长 0.5：z_clip = 1.015，RectMin.z = 1.01，RectMax.z = 1.02
        const clamped = boxCullFrustumOrtho([0, 0, 0.5], [0.5, 0.5, 0.5], ORTHO, false);
        assert.isTrue(clamped.crossesNearPlane);
        assert.isTrue(clamped.visible);
        const clipped = boxCullFrustumOrtho([0, 0, 0.5], [0.5, 0.5, 0.5], ORTHO, true);
        assert.isTrue(clipped.crossesNearPlane);
        assert.isFalse(clipped.visible);
    });

    it("rejects a box beyond the far plane and a box outside the side planes", () => {
        // 盒心 150m（远于 far = 101）：z_clip = −0.49，RectMax.z = −0.48 → 跨远面且不可见
        const far = boxCullFrustumOrtho([0, 0, -150], [1, 1, 1], ORTHO, true);
        assert.isTrue(far.crossesFarPlane);
        assert.isFalse(far.visible);
        // 盒心 x = 30（右外侧）：x_clip = 3，RectMin.x = 2.9 > 1 → 侧向剔除
        const side = boxCullFrustumOrtho([30, 0, -5], [1, 1, 1], ORTHO, true);
        assert.isFalse(side.visible);
    });

    it("scales the clip-space extent by the instance matrix (translation + uniform scale 2)", () => {
        // LocalToWorld：平移 (2, 0, −5)、缩放 2；矩阵参数 = WorldToClip × LocalToWorld
        const localToWorld = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 2, 0, -5, 1];
        const cull = boxCullFrustumOrtho([0, 0, 0], [1, 1, 1], mul4(ORTHO, localToWorld), true);
        // 盒心的裁剪坐标 (0.2, 0, 0.96)，ClipDelta = (0.2, 0.4, 0.02)
        closeVec(cull.rectMin, [0, -0.4, 0.94]);
        closeVec(cull.rectMax, [0.4, 0.4, 0.98]);
        assert.isTrue(cull.visible);
    });
});

/**
 * HZB footprint selection (UE NaniteHZBCull.ush): MipLevelForRect :42-66, GetScreenRect :69-105,
 * GetMinDepthFromHZB / IsVisibleHZB :112-201. The in-page GPU suite recomputes every occluded candidate
 * and every main-pass record with these functions (hzb-kernel-tests.ts), so these tests pin the
 * transcriptions themselves to hand-derived values and to the properties UE's comments state.
 */
describe("HZB footprint (UE NaniteHZBCull.ush MipLevelForRect / GetScreenRect / IsVisibleHZB)", () => {
    // HZB 最细一级的格子 = 2 像素（UE 的 HZB mip 0 = 半分辨率），足迹窗口 = 4 个纹素：GetScreenRect(…, 4)
    const TILE = 2;
    const FOOTPRINT = 4;
    /** firstbithigh(x) = 31 − countLeadingZeros(x)，x = 0 时 = −1 */
    const firstBitHigh = (v: number): number => (v === 0 ? -1 : 31 - Math.clz32(v));
    /** 含端点纹素矩形 [x0, y0, x1, y1] 右移 k 级后的跨度（格数 − 1） */
    const spanAt = (t: ArrayLike<number>, k: number): [number, number] => [
        (t[2] >> k) - (t[0] >> k),
        (t[3] >> k) - (t[1] >> k)
    ];

    describe("mipLevelForRect (NaniteHZBCull.ush:42-66)", () => {
        it("is firstbithigh(n − 1) − 1 for an aligned footprint, clamped at 0", () => {
            // 1 个纹素：firstbithigh(0) = −1 → max(−1 − 1, 0) = 0
            assert.equal(mipLevelForRect([5, 7, 5, 7], FOOTPRINT), 0);
            // 2 个纹素：firstbithigh(1) = 0 → max(−1, 0) = 0；3 个：firstbithigh(2) = 1 → 0
            assert.equal(mipLevelForRect([4, 4, 5, 4], FOOTPRINT), 0);
            assert.equal(mipLevelForRect([4, 4, 6, 4], FOOTPRINT), 0);
            // 4 个对齐纹素 [4..7]：firstbithigh(3) = 1 → 0；跨度 3 ≤ MaxPixelOffset 不再进级
            assert.equal(mipLevelForRect([4, 4, 7, 4], FOOTPRINT), 0);
            // 5 个纹素 [0..4]：firstbithigh(4) = 2 → 1；(4 >> 1) − 0 = 2 ≤ 3
            assert.equal(mipLevelForRect([0, 0, 4, 0], FOOTPRINT), 1);
            // 9 个纹素 [0..8]：firstbithigh(8) = 3 → 2；(8 >> 2) = 2
            assert.equal(mipLevelForRect([0, 0, 8, 0], FOOTPRINT), 2);
        });

        it("goes one level coarser when the shifted rect still spans more than 3 texels (alignment check)", () => {
            // 8 个纹素 [3..10]：firstbithigh(7) = 2 → 1；(10 >> 1) − (3 >> 1) = 5 − 1 = 4 > 3 → 2：(10 >> 2) − 0 = 2
            assert.equal(mipLevelForRect([3, 0, 10, 0], FOOTPRINT), 2);
            // 同样 8 个纹素但对齐 [4..11]：level 1 时 (11 >> 1) − (4 >> 1) = 5 − 2 = 3 ≤ 3 → 停在 1
            assert.equal(mipLevelForRect([4, 0, 11, 0], FOOTPRINT), 1);
            // y 轴超界同样进级
            assert.equal(mipLevelForRect([0, 3, 0, 10], FOOTPRINT), 2);
        });

        it("always picks the lowest level whose shifted rect fits the 4×4 footprint (exhaustive small + random view-sized rects)", () => {
            // UE 注释："Calculate lowest mip level that allows us to cover footprint of the desired size in pixels."
            // 穷举 64×64 纹素网格里的全部 x 区间 × 每 5 个 y 区间，再随机 20000 个 1280×720 内的矩形
            const check = (t: [number, number, number, number]): void => {
                const level = mipLevelForRect(t, FOOTPRINT);
                const [sx, sy] = spanAt(t, level);
                assert.isAtMost(sx, FOOTPRINT - 1, `x span at level ${level} of ${t}`);
                assert.isAtMost(sy, FOOTPRINT - 1, `y span at level ${level} of ${t}`);
                if (level > 0) {
                    const [px, py] = spanAt(t, level - 1);
                    assert.isTrue(
                        px > FOOTPRINT - 1 || py > FOOTPRINT - 1,
                        `level ${level - 1} would already fit ${t}`
                    );
                }
            };
            for (let x0 = 0; x0 < 64; x0++) {
                for (let x1 = x0; x1 < 64; x1++) {
                    for (let y0 = 0; y0 < 64; y0 += 5) {
                        for (let y1 = y0; y1 < 64; y1++) {
                            check([x0, y0, x1, y1]);
                        }
                    }
                }
            }
            let seed = 0x9e3779b9;
            const random = (): number => {
                seed =
                    (Math.imul(seed ^ (seed >>> 15), seed | 1) ^
                        (seed + Math.imul(seed ^ (seed >>> 7), seed | 61))) >>>
                    0;
                return seed / 4294967296;
            };
            for (let i = 0; i < 20000; i++) {
                const ax = Math.floor(random() * 1280);
                const bx = Math.floor(random() * 1280);
                const ay = Math.floor(random() * 720);
                const by = Math.floor(random() * 720);
                check([Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)]);
            }
        });
    });

    describe("getScreenRect (NaniteHZBCull.ush:69-105)", () => {
        const W = 2560;
        const H = 1440;
        /** NDC 包围盒（[minX, minY]、[maxX, maxY]）→ 屏幕矩形 */
        const rectOf = (min: [number, number], max: [number, number]): ScreenRectRules =>
            getScreenRect(min, max, W, H, TILE, FOOTPRINT);
        /** 像素坐标（像素中心 = p + 0.5）→ NDC */
        const ndcX = (p: number): number => (2 * p) / W - 1;
        const ndcY = (p: number): number => 1 - (2 * p) / H;

        it("maps the full view to every pixel row and column, top row first", () => {
            const rect = rectOf([-1, -1], [1, 1]);
            assert.deepEqual(rect.pixels, [0, 0, W - 1, H - 1]);
            assert.isTrue(rect.overlapsPixelCenter);
            // 整幅 1280×720 个纹素：firstbithigh(1279) = 10 → 9；(1279 >> 9, 719 >> 9) = (2, 1)
            assert.equal(rect.level, 9);
            assert.deepEqual(rect.texels, [0, 0, 2, 1]);
        });

        it("returns (left, top, right, bottom): the .xwzy swizzle pairs max.y with the first row (row 0 = top)", () => {
            // 右下四分之一：x ∈ [0, 0.5]、y ∈ [−1, −0.5]
            const rect = rectOf([0, -1], [0.5, -0.5]);
            assert.deepEqual(rect.pixels, [W / 2, (3 * H) / 4, (3 * W) / 4 - 1, H - 1]);
            assert.isTrue(rect.overlapsPixelCenter);
            // 上四分之一：y ∈ [0.5, 1] → 行 [0, H/4)
            const top = rectOf([0, 0.5], [0.5, 1]);
            assert.deepEqual(top.pixels, [W / 2, 0, (3 * W) / 4 - 1, H / 4 - 1]);
        });

        it("counts a pixel only when its centre is inside the rect (centre-sampled rasterisation)", () => {
            // 像素 10 的中心在 10.5：覆盖 [10.3, 10.6] 的矩形压到它，[10.1, 10.4] 的压不到任何中心
            const hits = rectOf([ndcX(10.3), -1], [ndcX(10.6), 1]);
            assert.deepEqual([hits.pixels[0], hits.pixels[2]], [10, 10]);
            assert.isTrue(hits.overlapsPixelCenter);
            const misses = rectOf([ndcX(10.1), -1], [ndcX(10.4), 1]);
            assert.isFalse(misses.overlapsPixelCenter);
            assert.isAbove(misses.pixels[0], misses.pixels[2]);
        });

        it("clamps the rect to the view: no overlap beyond the right / bottom edge; the left / top edge degrades to 0 >= 0", () => {
            // 右缘外：min.x′ = max.x′ = 1 → left = int(W + 0.5) = W、right = int(W − 0.5) = W − 1
            const right = rectOf([2, -1], [3, 1]);
            assert.deepEqual(right.pixels, [W, 0, W - 1, H - 1]);
            assert.isFalse(right.overlapsPixelCenter);
            // 下缘外：max.y′ = min.y′ = 0 → top = int(0.5) = 0、bottom = int(−0.5) = 0（向零截断）⟹ 0 >= 0 成立：
            // UE 在这里并不靠像素中心规则剔除左 / 上缘外的盒子（Frustum() 的侧面剔除负责）
            const bottom = rectOf([-1, -3], [1, -2]);
            assert.deepEqual(bottom.pixels, [0, H, W - 1, H - 1]);
            assert.isFalse(bottom.overlapsPixelCenter);
            const left = rectOf([-3, -1], [-2, 1]);
            assert.deepEqual(left.pixels, [0, 0, 0, H - 1]);
            assert.isTrue(left.overlapsPixelCenter);
            const top = rectOf([-1, 1], [1, 2]);
            assert.deepEqual(top.pixels, [0, 0, W - 1, 0]);
            assert.isTrue(top.overlapsPixelCenter);
            // 部分出界：钳到视图内，仍然重叠
            const straddle = rectOf([0.9, -1], [3, 1]);
            assert.deepEqual(straddle.pixels, [Math.trunc(0.95 * W + 0.5), 0, W - 1, H - 1]);
            assert.isTrue(straddle.overlapsPixelCenter);
        });

        it("is tight: exactly the pixel centres inside the rect, on both axes (random rects)", () => {
            // UE 注释："we only consider a pixel part of the footprint when its pixel center is covered by the rectangle"
            let seed = 0x51ed270b;
            const random = (): number => {
                seed =
                    (Math.imul(seed ^ (seed >>> 15), seed | 1) ^
                        (seed + Math.imul(seed ^ (seed >>> 7), seed | 61))) >>>
                    0;
                return seed / 4294967296;
            };
            // 视图内部的矩形（离边缘 ≥ 2 像素）：钳制与向零截断不参与，公式就是严格的 ceil / floor
            for (let i = 0; i < 4000; i++) {
                const x0 = random() * (2 - 4 / W) - (1 - 2 / W);
                const x1 = x0 + random() * (1 - 2 / W - x0);
                const y0 = random() * (2 - 4 / H) - (1 - 2 / H);
                const y1 = y0 + random() * (1 - 2 / H - y0);
                const rect = rectOf([x0, y0], [x1, y1]);
                // NDC x ∈ [x0, x1] ⟺ 像素中心 p + 0.5 ∈ [(x0 + 1)·W/2, (x1 + 1)·W/2]
                const left = Math.max(0, Math.ceil((x0 + 1) * (W / 2) - 0.5));
                const right = Math.min(W - 1, Math.floor((x1 + 1) * (W / 2) - 0.5));
                // 行方向翻转：NDC y ∈ [y0, y1] ⟺ 行中心 r + 0.5 ∈ [(1 − y1)·H/2, (1 − y0)·H/2]
                const top = Math.max(0, Math.ceil((1 - y1) * (H / 2) - 0.5));
                const bottom = Math.min(H - 1, Math.floor((1 - y0) * (H / 2) - 0.5));
                const expected = [left, top, right, bottom];
                assert.deepEqual(rect.pixels, expected, `pixels of [${x0}, ${y0}, ${x1}, ${y1}]`);
                assert.equal(rect.overlapsPixelCenter, right >= left && bottom >= top);
                // 纹素 = 像素 >> 1（HZB mip 0 = 半分辨率）再 >> 级号，含端点矩形取 max(min, max)
                const texel = (v: number): number => (v >> 1) >> rect.level;
                assert.deepEqual(rect.texels, [
                    texel(left),
                    texel(top),
                    texel(Math.max(left, right)),
                    texel(Math.max(top, bottom))
                ]);
            }
        });
    });

    describe("hzbVisible (GetMinDepthFromHZB 4×4 branch + IsVisibleHZB, NaniteHZBCull.ush:112-201)", () => {
        // 4×4 像素的视图：最细一级 2×2 个格子（下标 6..9），上一级 1 个格子（下标 10）
        //   表 = [2, 2, 6, 1, 1, 10]；格子 = [70, 80, 60, 90, 90]（存视轴距离：越大越远）
        const table = [2, 2, 6, 1, 1, 10, 70, 80, 60, 90, 90];
        const hz = (index: number): number => table[index];
        const rectOf = (min: [number, number], max: [number, number]): ScreenRectRules =>
            getScreenRect(min, max, 4, 4, TILE, FOOTPRINT);

        it("takes the furthest surface of every texel in the footprint: visible iff the box's nearest point is not beyond it", () => {
            const all = rectOf([-1, -1], [1, 1]);
            assert.deepEqual(all.texels, [0, 0, 1, 1]);
            assert.equal(all.level, 0);
            assert.isTrue(hzbVisible(all, 90, hz)); // 等于足迹里最远的表面：可见（Rect.Depth >= MinDepth）
            assert.isFalse(hzbVisible(all, 90.01, hz));
        });

        it("reads only the texels the rect covers (one texel = 2×2 pixels of the 4×4 view)", () => {
            // 左上角一个像素 → 纹素 (0, 0) = 70
            const corner = rectOf([-1, 0.5], [-0.5, 1]);
            assert.deepEqual(corner.pixels, [0, 0, 0, 0]);
            assert.deepEqual(corner.texels, [0, 0, 0, 0]);
            assert.equal(corner.level, 0);
            assert.isTrue(hzbVisible(corner, 70, hz));
            assert.isFalse(hzbVisible(corner, 70.01, hz));
            // 上半幅（2×2 像素）仍是同一个纹素 (0, 0)
            const upper = rectOf([-1, 0], [0, 1]);
            assert.deepEqual(upper.pixels, [0, 0, 1, 1]);
            assert.deepEqual(upper.texels, [0, 0, 0, 0]);
            assert.isTrue(hzbVisible(upper, 70, hz));
            assert.isFalse(hzbVisible(upper, 70.01, hz));
            // 其余三个象限各落在一个纹素上（格子里存 [70, 80, 60, 90] = (0,0) (1,0) (0,1) (1,1)）：
            // 右上 (1, 0) = 80、右下 (1, 1) = 90、左下 (0, 1) = 60
            const expectations: Array<[number, number, number]> = [
                [0, 0, 80],
                [0, -1, 90],
                [-1, -1, 60]
            ];
            for (const [x, y, farthest] of expectations) {
                const quadrant = rectOf([x, y], [x + 1, y + 1]);
                assert.deepEqual(quadrant.texels, [
                    x < 0 ? 0 : 1,
                    y < 0 ? 1 : 0,
                    x < 0 ? 0 : 1,
                    y < 0 ? 1 : 0
                ]);
                assert.isTrue(hzbVisible(quadrant, farthest, hz));
                assert.isFalse(hzbVisible(quadrant, farthest + 0.01, hz));
            }
        });

        it("reads the level geometry from the table at the rect's level", () => {
            // 覆盖整幅但强制在 level 1：1×1 个格子，base = 10 → 90
            const whole = rectOf([-1, -1], [1, 1]);
            const coarse: Parameters<typeof hzbVisible>[0] = {
                ...whole,
                level: 1,
                texels: [0, 0, 0, 0]
            };
            assert.isTrue(hzbVisible(coarse, 90, hz));
            assert.isFalse(hzbVisible(coarse, 90.01, hz));
        });
    });
});
