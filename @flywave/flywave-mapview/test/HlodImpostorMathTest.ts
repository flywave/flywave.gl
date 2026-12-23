/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    applyRelativePdoToReversedDepth,
    directionToFrameGrid,
    frameGridToDirection,
    hemiOctahedronToUnitVector,
    imposterFrameTransformSetup,
    octahedronToVector,
    perspectiveDepthToViewZReversed,
    reconstructObjectPoint,
    relativePdoDistance,
    selectImpostorFrames,
    singleSampleParallax,
    unitVectorToHemiOctahedra,
    unitVectorToOctahedron,
    vec3Distance,
    vec3Dot,
    vec3Normalize,
    virtualPlaneCoordinates,
    viewZToReversedPerspectiveDepth
} from "../src/hlod/ImpostorMath";

const EPS = 1e-6;

function near(a: number, b: number, eps = EPS): void {
    assert.isBelow(Math.abs(a - b), eps, `expected ${a} ~= ${b}`);
}

function nearVec3(
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    eps = EPS
): void {
    near(a[0], b[0], eps);
    near(a[1], b[1], eps);
    near(a[2], b[2], eps);
}

describe("HLOD impostor UE 5.9 math", () => {
    it("round-trips UnitVectorToHemiOctahedra / HemiOctahedronToUnitVector", () => {
        const levels = 8;
        for (let y = 0; y < levels; y++) {
            for (let x = 0; x < levels; x++) {
                const h = [(2 * x) / (levels - 1) - 1, (2 * y) / (levels - 1) - 1] as const;
                const dir = hemiOctahedronToUnitVector(h);
                near(vec3Dot(dir, dir), 1);
                assert.isAtLeast(dir[2], -EPS);
                // `ImpostorGridToVector.Max_5` clamps N.z >= 0.001, so extreme
                // cells have up to ~1e-3 round-trip error.
                const back = unitVectorToHemiOctahedra(dir);
                near(back[0], h[0], 2e-3);
                near(back[1], h[1], 2e-3);
            }
        }
    });

    it("round-trips full-sphere octahedron encode/decode including z < 0 fold", () => {
        const samples: readonly (readonly [number, number, number])[] = [
            [0, 0, 1],
            [0, 0, -1],
            [1, 0, 0],
            [-1, 0, 0],
            [0, 1, 0],
            [0, -1, 0],
            vec3Normalize([0.4, -0.3, -0.8]),
            vec3Normalize([-0.2, 0.7, -0.5])
        ];
        for (const dir of samples) {
            const oct = unitVectorToOctahedron(dir);
            const back = octahedronToVector(oct);
            nearVec3(back, dir, 1e-5);
            const grid = directionToFrameGrid(dir, "full-sphere");
            const dirFromGrid = frameGridToDirection(grid[0], grid[1], 16, "full-sphere");
            nearVec3(dirFromGrid, dir, 1e-5);
        }
    });

    it("computes three-frame triangle weights that sum to 1", () => {
        for (const type of ["upper-hemisphere", "full-sphere"] as const) {
            for (const dir of [
                [0, 0, 1],
                vec3Normalize([0.3, -0.2, 0.9]),
                vec3Normalize([-0.8, 0.4, 0.3])
            ] as const) {
                const sel = selectImpostorFrames(dir, 16, type);
                const sum = sel.weights[0] + sel.weights[1] + sel.weights[2];
                near(sum, 1);
                assert.isAtLeast(Math.min(...sel.weights), 0);
                assert.isAtMost(Math.max(...sel.weights), 1);
                assert.equal(sel.frameIdxB[0], sel.frameIdxR[0] + 1);
                assert.equal(sel.frameIdxB[1], sel.frameIdxR[1] + 1);
            }
        }
        const diagonal = selectImpostorFrames(
            hemiOctahedronToUnitVector([0, 0]),
            8,
            "upper-hemisphere"
        );
        near(diagonal.triWeights[1], 0);
    });

    it("builds an orthonormal ImposterFrameTransform basis with pole fallback", () => {
        for (const type of ["upper-hemisphere", "full-sphere"] as const) {
            for (const [ix, iy] of [
                [0, 0],
                [3, 5],
                [15, 15]
            ] as const) {
                const basis = imposterFrameTransformSetup([ix, iy], 16, type);
                near(vec3Dot(basis.X, basis.X), 1);
                near(vec3Dot(basis.Y, basis.Y), 1);
                near(vec3Dot(basis.Z, basis.Z), 1);
                near(vec3Dot(basis.X, basis.Y), 0);
                near(vec3Dot(basis.X, basis.Z), 0);
                nearVec3(basis.Y, [
                    basis.Z[1] * basis.X[2] - basis.Z[2] * basis.X[1],
                    basis.Z[2] * basis.X[0] - basis.Z[0] * basis.X[2],
                    basis.Z[0] * basis.X[1] - basis.Z[1] * basis.X[0]
                ]);
                // Frame direction must match atlas cell (ix, iy) (guards against
                // double h = 2*u-1 encoding).
                nearVec3(basis.Z, frameGridToDirection(ix / 15, iy / 15, 16, type), 1e-5);
            }
        }
    });

    it("evaluates VirtualPlaneCoordinates_Imposter and single-sample parallax", () => {
        const basis = imposterFrameTransformSetup([8, 8], 16, "full-sphere");
        const oLocal = vec3Normalize([0.2, -0.1, 1]).map(v => v * 5) as [number, number, number];
        const dLocal = vec3Normalize([-oLocal[0], -oLocal[1], -oLocal[2]]);
        const panel = virtualPlaneCoordinates(basis, oLocal, dLocal, 20);
        near(panel[0], 0.5, 1e-5);
        near(panel[1], 0.5, 1e-5);
        const uv0: readonly [number, number] = [panel[0] / 16, panel[1] / 16];
        const uvFinal = singleSampleParallax(uv0, 0.25, basis, dLocal, 16);
        near(uvFinal[0], uv0[0] + (-0.25 * vec3Dot(dLocal, basis.X)) / 16);
        near(uvFinal[1], uv0[1] + (-0.25 * vec3Dot(dLocal, basis.Y)) / 16);
    });

    it("reconstructs the near/far capture points consistently with C++ depth d", () => {
        const basis = imposterFrameTransformSetup([8, 8], 16, "full-sphere");
        const offset: readonly [number, number, number] = [1, 2, 3];
        const R = 10;
        const scaledSize = 2 * R;
        const nearPoint = reconstructObjectPoint(basis, [0.5, 0.5], 0, scaledSize, offset);
        const farPoint = reconstructObjectPoint(basis, [0.5, 0.5], 1, scaledSize, offset);
        // d=0 is nearest to camera (along +Z_rt = -Z_bake), d=1 farthest.
        near(vec3Distance(nearPoint, offset), R);
        near(vec3Distance(farPoint, offset), R);
        nearVec3(nearPoint, [
            offset[0] + basis.Z[0] * R,
            offset[1] + basis.Z[1] * R,
            offset[2] + basis.Z[2] * R
        ]);
        nearVec3(farPoint, [
            offset[0] - basis.Z[0] * R,
            offset[1] - basis.Z[1] * R,
            offset[2] - basis.Z[2] * R
        ]);
    });

    it("closes relative PDO analytically for a known-depth golden pixel", () => {
        // Camera looks down -Z from origin, reversed depth near=1 far=0.
        // The camera-facing WPO card plane sits at viewZ = -20 m; the
        // reconstructed surface point sits 4 m BEHIND the card at viewZ = -24 m.
        const nearPlane = 1;
        const farPlane = 10000;
        const pixelWorldAfterWpo: readonly [number, number, number] = [0, 0, -20];
        const reconstructedWorld: readonly [number, number, number] = [0, 0, -24];
        const cameraVectorWS: readonly [number, number, number] = [0, 0, 1];
        const cameraDirectionVector: readonly [number, number, number] = [0, 0, -1];

        // UE `Distance_4`: A = Add_8 (reconstructed), B = WorldPosition_2
        // (`WPT_Default`, pixel's own post-WPO world position), NOT camera.
        const pdo = relativePdoDistance(
            reconstructedWorld,
            pixelWorldAfterWpo,
            cameraVectorWS,
            cameraDirectionVector,
            false
        );
        near(pdo, 4);

        // UE `ApplyPixelDepthOffsetToMaterialParameters` (PODM_LEGACY) in
        // three's reversed depth: DeviceDepth = min(D(z - PDO), D(z)).
        const ownDepth = viewZToReversedPerspectiveDepth(-20, nearPlane, farPlane);
        const finalDepth = applyRelativePdoToReversedDepth(pdo, -20, nearPlane, farPlane, false);
        const analyticDepth = viewZToReversedPerspectiveDepth(-24, nearPlane, farPlane);
        near(finalDepth, analyticDepth, 1e-9);
        assert.isBelow(finalDepth, ownDepth, "reversed depth must move only farther");
        near(perspectiveDepthToViewZReversed(finalDepth, nearPlane, farPlane), -24, 1e-6);

        // Orthographic projection has PDO = 0 (`Impostor.Multiply_2`).
        near(
            relativePdoDistance(
                reconstructedWorld,
                pixelWorldAfterWpo,
                cameraVectorWS,
                cameraDirectionVector,
                true
            ),
            0
        );
        near(applyRelativePdoToReversedDepth(pdo, -20, nearPlane, farPlane, true), ownDepth);
    });

    it("never writes a negative PDO (UE max(0, PDO) / conservative clamp)", () => {
        const finalDepth = applyRelativePdoToReversedDepth(-5, -20, 1, 10000, false);
        near(finalDepth, viewZToReversedPerspectiveDepth(-20, 1, 10000), 1e-9);
    });
});
