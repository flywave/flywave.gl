/* Copyright (C) 2026 flywave contributors */

/**
 * Table-driven CPU tests for `clipMatrixRowsFromShadowUv`: the UE row-vector
 * `TranslatedWorldToShadowUVMatrix` -> three column-vector page-depth `viewToClip` fold.
 *
 * The fold must TRANSPOSE: UE's consumer computes `uv_i = Σ_j v_j · M[j][i]` (coefficients of
 * one output component live in the UE matrix's column; the +0.5/+0.5 canvas bias lives in the
 * translation row). Reading UE rows as three coefficient rows projected the clipmap centre to
 * the canvas corner and kept the whole physical page pool empty (the live black-shadow bug).
 */

import { assert } from "chai";
import { Vector3 } from "three/webgpu";

import { Matrix } from "../src/composing/vsm/ue-math/Matrix";
import { CalcTranslatedWorldToShadowUVMatrix } from "../src/composing/vsm/VirtualShadowMapProjectionData";
import { clipMatrixRowsFromShadowUv } from "../src/composing/vsm/VirtualShadowMapView";

/** Reversed-Z orthographic viewToClip over a full canvas of half-extent `radius` cm. */
function orthoViewToClip(radiusCm: number, farCm: number, nearCm: number): Matrix {
    return new Matrix([
        [1 / radiusCm, 0, 0, 0],
        [0, 1 / radiusCm, 0, 0],
        [0, 0, 1 / (farCm - nearCm), farCm / (farCm - nearCm)],
        [0, 0, 0, 1]
    ]);
}

/** Identity-rotation view matrix (light view aligned with the world axes). */
const IDENTITY_ROTATION = new Matrix([
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1]
]);

/** Cyclic rotation x->y->z (asymmetric, so a missed transpose cannot hide). */
const CYCLIC_ROTATION = new Matrix([
    [0, 0, 1, 0],
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 0, 1]
]);

/** The UE consumer: uv = [v, 1] · M (row-vector), v in centimetres. */
function ueShadowUv(m: Matrix, vCm: readonly [number, number, number]): [number, number] {
    const rows = m.M;
    const uvx = vCm[0] * rows[0][0] + vCm[1] * rows[1][0] + vCm[2] * rows[2][0] + rows[3][0];
    const uvy = vCm[0] * rows[0][1] + vCm[1] * rows[1][1] + vCm[2] * rows[2][1] + rows[3][1];
    return [uvx, uvy];
}

/**
 * The page depth pass's compose: viewPos (cm) = 100·world (m) + translation, clip =
 * fold(viewToClip) · viewPos, uv from the clip the way the pass and the debug probes read it.
 */
function foldedUv(
    uvMatrix: Matrix,
    worldMetres: readonly [number, number, number],
    translationCm: readonly [number, number, number]
): [number, number] {
    const three = clipMatrixRowsFromShadowUv(uvMatrix);
    const v = new Vector3(
        100 * worldMetres[0] + translationCm[0],
        100 * worldMetres[1] + translationCm[1],
        100 * worldMetres[2] + translationCm[2]
    ).applyMatrix4(three);
    const w = 1;
    return [(v.x / w) * 0.5 + 0.5, 0.5 - (v.y / w) * 0.5];
}

describe("VSM clip matrix fold (UE row-vector -> three column-vector)", () => {
    const R = 1024; // level half-extent, cm
    const FAR = 4096;
    const NEAR = 1;
    let identityUv: Matrix;

    before(() => {
        identityUv = CalcTranslatedWorldToShadowUVMatrix(
            IDENTITY_ROTATION,
            orthoViewToClip(R, FAR, NEAR)
        );
    });

    it("the clipmap centre projects to the canvas centre (translation row applied)", () => {
        // The live bug: reading UE row 0 as the three x row dropped the +0.5 bias and the
        // centre landed at uv (0,0), pushing every caster outside its allocated pages.
        const uv = foldedUv(identityUv, [0, 0, 0], [0, 0, 0]);
        assert.closeTo(uv[0], 0.5, 1e-6, "eye u");
        assert.closeTo(uv[1], 0.5, 1e-6, "eye v");
        const reference = ueShadowUv(identityUv, [0, 0, 0]);
        assert.closeTo(reference[0], 0.5, 1e-6);
        assert.closeTo(reference[1], 0.5, 1e-6);
    });

    it("light-space axes map to canvas axes with the correct scale and direction", () => {
        // x = +R (canvas right edge) and y = +R (canvas top: v decreases with +y).
        const east = foldedUv(identityUv, [R / 100, 0, 0], [0, 0, 0]);
        assert.closeTo(east[0], 1.0, 1e-6, "u at +R");
        assert.closeTo(east[1], 0.5, 1e-6, "v at +R x");
        const north = foldedUv(identityUv, [0, R / 100, 0], [0, 0, 0]);
        assert.closeTo(north[0], 0.5, 1e-6, "u at +R y");
        assert.closeTo(north[1], 0.0, 1e-6, "v at +R y");
        // Depth channel: reversed near/far over the level's z range.
        const reference = ueShadowUv(identityUv, [R, 0, -NEAR]);
        const folded = foldedUv(identityUv, [R / 100, 0, -NEAR / 100], [0, 0, 0]);
        assert.closeTo(folded[0], reference[0], 1e-6);
    });

    it("an asymmetric rotation cannot be hidden by the fold (transpose proof)", () => {
        const uvMatrix = CalcTranslatedWorldToShadowUVMatrix(
            CYCLIC_ROTATION,
            orthoViewToClip(R, FAR, NEAR)
        );
        // A world point along x lands on light-space y: with the transposed fold the two uv
        // components agree with the UE consumer for arbitrary points; the pre-fix fold read
        // UE rows as three rows and returned mismatched components.
        const points: ReadonlyArray<readonly [number, number, number]> = [
            [3, -5, 7],
            [-4.1, 3.3, -2.7],
            [0.5, 0.25, -0.75]
        ];
        for (const point of points) {
            const cm: [number, number, number] = [point[0] * 100, point[1] * 100, point[2] * 100];
            const reference = ueShadowUv(uvMatrix, cm);
            const folded = foldedUv(uvMatrix, point, [0, 0, 0]);
            // The agreement is what matters here; far-outside-canvas points amplify fround
            // noise past an absolute 1e-5, so the tolerance scales with the uv magnitude.
            const tolerance = (reference: number): number =>
                Math.max(1e-5, Math.abs(reference) * 1e-7);
            assert.closeTo(folded[0], reference[0], tolerance(reference[0]), `u of (${point})`);
            assert.closeTo(folded[1], reference[1], tolerance(reference[1]), `v of (${point})`);
        }
    });

    it("a non-zero level translation (clipmap WorldCenter) shifts the projection", () => {
        // PVT = -WorldCenter: with the world centre at (R, -R, 0) cm, the eye must project to
        // the canvas quadrant opposite the centre offset — the exact configuration of a real
        // snap update.
        const translation: [number, number, number] = [-R, R, 0];
        const originShifted: [number, number, number] = [
            translation[0],
            translation[1],
            translation[2]
        ];
        const reference = ueShadowUv(identityUv, originShifted);
        const folded = foldedUv(identityUv, [0, 0, 0], translation);
        assert.closeTo(folded[0], reference[0], 1e-6, "u with translation");
        assert.closeTo(folded[1], reference[1], 1e-6, "v with translation");
        // And it must NOT be the canvas centre anymore.
        assert.isAtLeast(Math.abs(folded[0] - 0.5), 0.25);
    });
});
