/* Copyright (C) 2026 flywave.gl contributors */

import { assert } from "chai";

import {
    buildGridMapping,
    calculateGridZParams,
    computeDepthFromZSlice,
    computeNormalizedZSliceFromDepth,
    computeZSliceFromDepth,
    convertFromDeviceZ,
    convertToDeviceZ,
    createInvDeviceZToWorldZTransform,
    createInvDeviceZToWorldZTransformOrtho,
    FLT_EPSILON,
    getFroxelGridPrevUVMaxForTemporalBlend,
    getFroxelGridSize,
    getFroxelGridUVMaxForSampling,
    getFroxelToScreenSVPosRatio,
    getHistoryUVScale,
    getScreenToResourceUV,
    getSVPosToVolumeUV,
    getViewGridUVToViewRectUV,
    getVolumetricFogGridZParams,
    invDeviceZFromThreeProjection,
    quantizeHistoryMissSuperSampleCount,
    volumetricFogFrameJitterOffsets,
    volumetricFogTemporalRandom,
    WEBGPU_MAX_3D_TEXTURE_DIMENSION
} from "../src/atmosphere/VolumetricFogGrid";

/**
 * Pure CPU math for the froxel grid (no GPU device, no three renderer).
 * Every group names the Unreal Engine function it ports, so a future UE
 * upgrade can re-check the closed form without reading the shader code.
 */

const closeTo = (actual: number, expected: number, epsilon: number, label: string): void => {
    assert.isFinite(actual, `${label}: expected a finite number`);
    assert.isAtMost(
        Math.abs(actual - expected),
        epsilon,
        `${label}: ${actual} vs ${expected} (tol ${epsilon})`
    );
};

describe("VolumetricFogGrid (CPU, UE RenderUtils.h / FroxelGridUtils.cpp / SceneRendering.cpp)", () => {
    describe("calculateGridZParams (UE RenderUtils.h:721-739)", () => {
        const cases: Array<{
            name: string;
            near: number;
            far: number;
            scale: number;
            slices: number;
        }> = [
            { name: "UE defaults", near: 0.1, far: 6000, scale: 32, slices: 64 },
            { name: "large world extent", near: 0.5, far: 400000, scale: 32, slices: 64 },
            { name: "short fog range", near: 1, far: 60, scale: 16, slices: 32 },
            { name: "start-distance clamped near", near: 35, far: 6000, scale: 32, slices: 64 }
        ];

        for (const c of cases) {
            it(`round-trips slice <-> depth: ${c.name}`, () => {
                const params = calculateGridZParams(c.near, c.far, c.scale, c.slices);
                // UE Common.ush:2437-2441 — slice 0 is the near plane + 0.095 m,
                // slice GridSizeZ is exactly the far plane.
                const firstDepth = computeDepthFromZSlice(params, 0);
                const lastDepth = computeDepthFromZSlice(params, c.slices);
                closeTo(firstDepth, c.near + 0.095, 1e-6, "first slice depth");
                closeTo(lastDepth, c.far, 1e-4, "last slice depth");
                for (const z of [0, 1, 7, c.slices / 2, c.slices - 1, c.slices]) {
                    const depth = computeDepthFromZSlice(params, z);
                    closeTo(computeZSliceFromDepth(params, depth), z, 1e-9, `slice ${z}`);
                }
                // UE HeightFogCommon.ush:592-595 — normalized slice is slice/Z.
                closeTo(
                    computeNormalizedZSliceFromDepth(
                        params,
                        computeDepthFromZSlice(params, 17),
                        c.slices
                    ),
                    17 / c.slices,
                    1e-9,
                    "normalized slice"
                );
            });
        }

        it("lets the fog start distance win over the camera near plane (VolumetricFog.cpp:1364-1369)", () => {
            const near = 0.1;
            const start = 35;
            const far = 6000;
            const actual = getVolumetricFogGridZParams(start, near, far, 64, 32);
            const expected = calculateGridZParams(start, far, 32, 64);
            assert.deepEqual(actual, expected);
            assert.notDeepEqual(actual, calculateGridZParams(near, far, 32, 64));
        });
    });

    describe("getFroxelGridSize (UE FroxelGridUtils.cpp:20-31)", () => {
        it("rounds view resolution up to whole grid pixels", () => {
            assert.deepEqual(getFroxelGridSize({ x: 1600, y: 900 }, 16, 64), {
                x: 100,
                y: 57,
                z: 64,
                pixelSize: 16
            });
            assert.deepEqual(getFroxelGridSize({ x: 1600, y: 757 }, 16, 64), {
                x: 100,
                y: 48,
                z: 64,
                pixelSize: 16
            });
        });

        it("floors the requested pixel size and both grid dimensions to at least 1", () => {
            assert.deepEqual(getFroxelGridSize({ x: 33, y: 7 }, 3.9, 0), {
                x: 11,
                y: 3,
                z: 1,
                pixelSize: 3
            });
            assert.deepEqual(getFroxelGridSize({ x: 5, y: 5 }, 0.2, 64), {
                x: 5,
                y: 5,
                z: 64,
                pixelSize: 1
            });
        });

        it("grows the pixel size when the grid would exceed the 3D texture dimension", () => {
            const grid = getFroxelGridSize({ x: 5000, y: 4000 }, 16, 64, 100);
            assert.deepEqual(grid, { x: 100, y: 80, z: 64, pixelSize: 50 });
            assert.isAtMost(grid.x, 100);
            assert.isAtMost(grid.y, 100);
            assert.strictEqual(WEBGPU_MAX_3D_TEXTURE_DIMENSION, 2048);
        });
    });

    describe("UV clamp helpers (UE FroxelGridUtils.cpp:6-18)", () => {
        const rect = { x: 1600, y: 757 };
        const grid = { x: 100, y: 48, z: 64 };
        const ps = 16;

        it("subtracts (PS/2 + 1) for sampling but not for temporal blend", () => {
            const sampling = getFroxelGridUVMaxForSampling(rect, grid, ps);
            const blend = getFroxelGridPrevUVMaxForTemporalBlend(rect, grid, ps);
            closeTo(sampling.x, 0.994375, 1e-12, "sampling UVMax.x");
            closeTo(sampling.y, 0.98828125, 1e-12, "sampling UVMax.y");
            closeTo(blend.x, 1, 1e-12, "blend UVMax.x");
            closeTo(blend.y, 1, 1e-12, "blend UVMax.y");
            closeTo(
                blend.y - sampling.y,
                (ps / 2 + 1) / (grid.y * ps),
                1e-12,
                "half-texel protection"
            );
        });

        it("derives SVPosToVolumeUV and overhang from the resource grid", () => {
            assert.deepEqual(getSVPosToVolumeUV(grid, ps), {
                x: 1 / (100 * 16),
                y: 1 / (48 * 16)
            });
            assert.deepEqual(getFroxelToScreenSVPosRatio(rect, grid, ps), {
                x: (100 * 16) / 1600,
                y: (48 * 16) / 757
            });
        });
    });

    describe("REGRESSION: getScreenToResourceUV = ViewGrid / ResourceGrid (SceneRendering.cpp:1812)", () => {
        it("scales by the rounded-up grid, not viewRect / (resourceGrid * pixelSize)", () => {
            // UE ComputeVolumeUVFromNDC (HeightFogCommon.ush:602-607) defines
            // froxels over the ceil'd view grid. The old expression squeezed Y
            // by the overhang (757 / 768 = 0.98568) and shifted near the edge.
            const rect = { x: 1600, y: 757 };
            const resourceGrid = { x: 100, y: 48, z: 64 };
            const actual = getScreenToResourceUV(rect, resourceGrid, 16);
            assert.deepEqual(actual, { x: 1, y: 1 });
            const oldStyle = {
                x: rect.x / (resourceGrid.x * 16),
                y: rect.y / (resourceGrid.y * 16)
            };
            assert.isTrue(
                Math.abs(actual.y - oldStyle.y) > 1e-2,
                "must differ from the old formula"
            );
        });

        it("keeps the two axes independent for a non-square overhang", () => {
            const resourceGrid = { x: 100, y: 48, z: 64 };
            const actual = getScreenToResourceUV({ x: 1234, y: 757 }, resourceGrid, 16);
            // ceil(1234/16) = 78, ceil(757/16) = 48.
            closeTo(actual.x, 78 / 100, 1e-12, "x scale");
            closeTo(actual.y, 48 / 48, 1e-12, "y scale");
        });
    });

    describe("REGRESSION: getHistoryUVScale = PrevRect * CurViewGrid / (CurRect * PrevResourceGrid)", () => {
        const ps = 16;
        const resourceGrid = { x: 100, y: 48 };

        it("UE SceneRendering.cpp:1800-1812 + HeightFogCommon.ush:639, static resolution", () => {
            const rect = { x: 1600, y: 757 };
            const viewGrid = { x: 100, y: 48 };
            const scale = getHistoryUVScale(rect, rect, viewGrid, resourceGrid);
            assert.deepEqual(scale, { x: 1, y: 1 });
            // The pre-fix expression was prevRect / (resourceGrid * PS); it
            // compressed Y by 0.482 resource texels even with a static camera.
            const oldStyle = {
                x: rect.x / (resourceGrid.x * ps),
                y: rect.y / (resourceGrid.y * ps)
            };
            closeTo(oldStyle.y, 0.9856770833333334, 1e-12, "old-style Y scale");
            assert.isTrue(
                Math.abs(scale.y - oldStyle.y) > 1e-2,
                "must differ from the old formula"
            );
        });

        it("UE dynamic resolution: the per-axis scale follows the CURRENT view grid", () => {
            const prevRect = { x: 1600, y: 757 };
            const curRect = { x: 1280, y: 605 };
            const curViewGrid = { x: 80, y: 38 };
            const scale = getHistoryUVScale(prevRect, curRect, curViewGrid, resourceGrid);
            closeTo(scale.x, 1, 1e-12, "x scale");
            closeTo(scale.y, 0.990564738292011, 1e-12, "y scale");
            const oldStyle = {
                x: prevRect.x / (resourceGrid.x * ps),
                y: prevRect.y / (resourceGrid.y * ps)
            };
            closeTo(oldStyle.y, 0.9856770833333334, 1e-12, "old-style Y scale");
            assert.isTrue(
                Math.abs(scale.y - oldStyle.y) > 4e-3,
                "must differ from the old formula"
            );
        });

        it("the fixup ratio is PrevScale / CurScale (SceneRendering.cpp:1805, usf:816)", () => {
            const prevRect = { x: 1600, y: 757 };
            const curRect = { x: 1280, y: 605 };
            const prevScale = getViewGridUVToViewRectUV(prevRect, { x: 100, y: 48 }, ps);
            const curScale = getViewGridUVToViewRectUV(curRect, { x: 80, y: 38 }, ps);
            closeTo(prevScale.x / curScale.x, 1, 1e-12, "x fixup");
            closeTo(prevScale.y / curScale.y, 757 / 768 / (605 / 608), 1e-12, "y fixup");
        });
    });

    describe("volumetricFogTemporalRandom (UE VolumetricFog.cpp:270-281)", () => {
        it("returns voxel centres when jitter or temporal reprojection is off", () => {
            assert.deepEqual(volumetricFogTemporalRandom(17, false, true), [0.5, 0.5, 0.5]);
            assert.deepEqual(volumetricFogTemporalRandom(17, true, false), [0.5, 0.5, 0.5]);
        });

        it("uses Halton R2/R3/R5 and wraps frame indices to 1024", () => {
            // frame 0 -> (.5,.5,.5); frame 1 -> (.5,.3333,.2); frame 1025 == 1.
            const f1 = volumetricFogTemporalRandom(1, true, true);
            closeTo(f1[0], 0.5, 1e-12, "R2(1)");
            closeTo(f1[1], 1 / 3, 1e-12, "R3(1)");
            closeTo(f1[2], 1 / 5, 1e-12, "R5(1)");
            assert.deepEqual(volumetricFogTemporalRandom(1025, true, true), f1);
            const f13 = volumetricFogTemporalRandom(13, true, true);
            // 13 = 0b1101, radical inverse in base 2 = 1/2 + 1/8 + 1/16.
            closeTo(f13[0], 1 / 2 + 1 / 8 + 1 / 16, 1e-12, "R2(13)");
        });

        it("quantizes HistoryMissSuperSampleCount and lays out 16 jitter slots", () => {
            assert.strictEqual(quantizeHistoryMissSuperSampleCount(0), 1);
            assert.strictEqual(quantizeHistoryMissSuperSampleCount(3), 4);
            assert.strictEqual(quantizeHistoryMissSuperSampleCount(7), 8);
            assert.strictEqual(quantizeHistoryMissSuperSampleCount(9), 16);
            const offsets = volumetricFogFrameJitterOffsets(1, true, true, 4);
            assert.lengthOf(offsets, 16);
            assert.deepEqual(offsets[0], volumetricFogTemporalRandom(1, true, true));
            assert.deepEqual(offsets[3], volumetricFogTemporalRandom(-2, true, true));
            assert.deepEqual(offsets[4], [0, 0, 0]);
        });
    });

    describe("InvDeviceZ transform (UE SceneView.cpp:498-575, Common.ush:1354-1377)", () => {
        it("round-trips scene depth through reversed device Z", () => {
            // three r187 reversed depth: elements[10] = near/(far-near) (tiny
            // positive), elements[14] = far*near/(far-near); the engine passes
            // depthMul = -elements[10], depthAdd = elements[14] (SceneView.cpp:529).
            const depthMul = -2.5000000625000018e-8;
            const depthAdd = 0.10000000250000006;
            const inv = createInvDeviceZToWorldZTransform(depthMul, depthAdd, 1e-13);
            closeTo(inv.c2, 1 / depthAdd, 1e-9, "c2");
            closeTo(inv.c3, depthMul / depthAdd - 1e-13, 1e-12, "c3");
            for (const depth of [0.1, 1, 60, 6000]) {
                const deviceZ = convertToDeviceZ(depth, inv);
                // The UE fudge factor shifts the far end; tolerance grows with
                // depth (the lab's L2 uses 0.2 m absolute at 60 m).
                closeTo(
                    convertFromDeviceZ(deviceZ, inv),
                    depth,
                    Math.max(2e-3, depth * 3e-3),
                    "roundtrip"
                );
            }
        });

        it("guards a zero depth-add and keeps FLT_EPSILON at UE's fp32 value", () => {
            const inv = createInvDeviceZToWorldZTransform(1, 0);
            assert.isFinite(inv.c2);
            assert.strictEqual(FLT_EPSILON, 1.1920928955078125e-7);
            const ortho = createInvDeviceZToWorldZTransformOrtho(2, -3);
            assert.deepEqual(ortho, { c0: 0.5, c1: 2.5, c2: 0, c3: 1 });
        });

        it("pulls perspective/ortho flags out of a three-style projection matrix", () => {
            const perspective = invDeviceZFromThreeProjection({
                elements: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -1, 0, 0, 0, -2, 0]
            });
            assert.deepEqual(perspective, { depthMul: 1, depthAdd: -2, perspective: true });
            const ortho = invDeviceZFromThreeProjection({
                elements: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, -2, 1]
            });
            assert.isFalse(ortho.perspective);
        });
    });

    describe("buildGridMapping (view rect vs allocated capacity)", () => {
        it("uses capacity for the resource grid and the active rect for the view grid", () => {
            const mapping = buildGridMapping({ x: 1600, y: 757 }, { x: 1600, y: 900 }, 16, 64);
            assert.deepEqual(mapping.viewGrid, { x: 100, y: 48, z: 64, pixelSize: 16 });
            assert.deepEqual(mapping.resourceGrid, { x: 100, y: 57, z: 64, pixelSize: 16 });
            assert.deepEqual(mapping.groups, { x: 25, y: 12, z: 16 });
            assert.deepEqual(mapping.screenToResourceUV, { x: 1, y: 48 / 57 });
            assert.deepEqual(mapping.svPosToVolumeUV, {
                x: 1 / (100 * 16),
                y: 1 / (57 * 16)
            });
            assert.isBelow(mapping.uvMaxForSampling.y, mapping.uvMaxForTemporalBlend.y);
        });
    });
});
