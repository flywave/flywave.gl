/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    cameraVelocityNdc,
    ndcToRteWorld,
    RESOLVE_DEPTH_MAX,
    RESOLVE_DEPTH_MIN,
    resolvePlaneNdcZ
} from "../src/composing/nanite/NaniteVelocityMath";

/**
 * The camera velocity MRT is an NDC delta (current − previous) built from the
 * unjittered view-projection pair and the frame's geo camera displacement. The
 * Nanite software-raster resolve material used to feed it its constant-depth
 * shading plane (z0), which scales the translation term by `z_pixel / z0`
 * (measured 4.1x at 108 m, 19x at 499 m). These tests pin the CPU reference to
 * hand-derived values: the rotation term is depth independent, the translation
 * term is `−P[0]·Δx / z`, and each clip position divides by its own w.
 *
 * Pixel parameters: 2560 × 1440, fovY 40° (P[5] = 1978.18), near = 0.5,
 * reversed WebGPU depth (device z = near / depth).
 */

const WIDTH = 2560;
const HEIGHT = 1440;
const NEAR = 0.5;
const FY = 1978.1837420073282; // P[5] = 1 / tan(fovY / 2) at fovY = 40°
const FX = FY / (WIDTH / HEIGHT); // P[0] for the same vertical fov

/**
 * WebGPU reversed infinite perspective: clip = (fx·x, fy·y, near, −z_view),
 * so `deviceZ = near / depth` ∈ [0, 1] and the camera looks down −z.
 */
function perspective(fx: number, fy: number, near: number): number[] {
    return [fx, 0, 0, 0, 0, fy, 0, 0, 0, 0, 0, -1, 0, 0, near, 0];
}

/** Column-major Y rotation (three's Matrix4.makeRotationY layout). */
function rotationY(angle: number): number[] {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
}

/** Column-major matrix product `a · b`. */
function multiply(a: number[], b: number[]): number[] {
    const out = new Array<number>(16).fill(0);
    for (let column = 0; column < 4; column++) {
        for (let row = 0; row < 4; row++) {
            let sum = 0;
            for (let k = 0; k < 4; k++) {
                sum += a[k * 4 + row] * b[column * 4 + k];
            }
            out[column * 4 + row] = sum;
        }
    }
    return out;
}

/** Independent clip-space projection: `(vp · (p, 1)).xyz / w`. */
function expectedNdc(vp: number[], p: readonly number[]): [number, number, number] {
    const clip = [0, 0, 0, 0];
    for (let row = 0; row < 4; row++) {
        clip[row] = vp[row] * p[0] + vp[4 + row] * p[1] + vp[8 + row] * p[2] + vp[12 + row];
    }
    return [clip[0] / clip[3], clip[1] / clip[3], clip[2] / clip[3]];
}

const P = perspective(FX, FY, NEAR);
const IDENTITY_VIEW = rotationY(0);
const REST_VP = multiply(P, IDENTITY_VIEW);

describe("NaniteVelocityMath (camera velocity MRT reference)", () => {
    describe("resolve shading plane", () => {
        it("clamps the mean origin NDC z into [0.02, 0.98] (near = 0.5 → 25 m floor)", () => {
            // The Nanite canopy at ~108 m: device z = 0.5 / 108 = 0.0046 → clamped to 0.02.
            assert.equal(resolvePlaneNdcZ(0.0046), RESOLVE_DEPTH_MIN);
            assert.equal(resolvePlaneNdcZ(0.5), 0.5);
            assert.equal(resolvePlaneNdcZ(1.2), RESOLVE_DEPTH_MAX);
        });

        it("falls back to 0.5 for a non-finite mean", () => {
            assert.equal(resolvePlaneNdcZ(Number.NaN), 0.5);
            assert.equal(resolvePlaneNdcZ(Number.POSITIVE_INFINITY), 0.5);
        });
    });

    describe("cameraVelocityNdc", () => {
        it("is zero for a static camera", () => {
            const v = cameraVelocityNdc([12, -7, -80], REST_VP, REST_VP, [0, 0, 0]);
            assert.deepEqual(v, [0, 0, 0]);
        });

        it("rotation term is depth independent (k₁ = 1), +x for a camera turning left", () => {
            const yaw = 0.004;
            // three's camera looks down −z; rotation.y = +yaw turns it toward −x (left),
            // so the view matrix is R(−yaw) and the on-axis world point lands at +x.
            const yawed = multiply(P, rotationY(-yaw));
            const nearPoint = cameraVelocityNdc([0, 0, -10], yawed, REST_VP, [0, 0, 0]);
            const farPoint = cameraVelocityNdc([0, 0, -1000], yawed, REST_VP, [0, 0, 0]);
            const expected = FX * Math.tan(yaw);
            assert.closeTo(nearPoint[0], expected, 1e-9);
            assert.closeTo(farPoint[0], expected, 1e-9);
            assert.closeTo(nearPoint[0] - farPoint[0], 0, 1e-12);
            assert.isAbove(nearPoint[0], 0);
        });

        it("translation term is −P[0]·Δx / z (pure pan, no rotation)", () => {
            const depth = 100;
            const dx = 0.2;
            const v = cameraVelocityNdc([0, 0, -depth], REST_VP, REST_VP, [dx, 0, 0]);
            // Current ndc x = 0; previous RTE position = point + ΔC, so previous ndc x > 0.
            assert.closeTo(v[0], (-FX * dx) / depth, 1e-12);
            assert.isBelow(v[0], 0);
            assert.closeTo(v[1], 0, 1e-12);
        });

        it("translation term scales as 1/z (the z0-plane regression factor)", () => {
            const delta: [number, number, number] = [0.2, 0, 0];
            const at10 = cameraVelocityNdc([0, 0, -10], REST_VP, REST_VP, delta);
            const at100 = cameraVelocityNdc([0, 0, -100], REST_VP, REST_VP, delta);
            // Using the resolve plane (25 m) instead of the per-pixel depth inflates the
            // translation term by z_pixel / z_plane — exact here for x = y = 0.
            assert.closeTo(at10[0] / at100[0], 10, 1e-12);
            const plane = cameraVelocityNdc([0, 0, -25], REST_VP, REST_VP, delta);
            const surface = cameraVelocityNdc([0, 0, -100], REST_VP, REST_VP, delta);
            assert.closeTo(plane[0] / surface[0], 4, 1e-12);
        });

        it("divides each clip position by its own w", () => {
            const yaw = 0.06;
            const currentVP = multiply(P, rotationY(-yaw));
            const previousVP = multiply(P, rotationY(-2 * yaw));
            const p = [30, 20, -60];
            const current = expectedNdc(currentVP, p);
            const previous = expectedNdc(previousVP, [p[0] + 0.15, p[1] - 0.05, p[2]]);
            const v = cameraVelocityNdc(p, currentVP, previousVP, [0.15, -0.05, 0]);
            assert.closeTo(v[0], current[0] - previous[0], 1e-12);
            assert.closeTo(v[1], current[1] - previous[1], 1e-12);
            assert.closeTo(v[2], current[2] - previous[2], 1e-12);
        });

        it("keeps the +x sign when the camera moves −x", () => {
            const v = cameraVelocityNdc([30, 20, -60], REST_VP, REST_VP, [-0.2, 0, 0]);
            assert.isAbove(v[0], 0);
        });
    });

    describe("ndcToRteWorld", () => {
        const camWorld = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1];
        // Analytic inverse of `perspective`, expressed as a matrix so the code under
        // test runs the same generic path. It maps (ndc.x, ndc.y, deviceZ, 1) to the
        // homogeneous view point (ndc.x·near/fx, ndc.y·near/fy, −near, deviceZ); the
        // generic divide by w then yields z = −near/deviceZ.
        const projectionInverse = [
            NEAR / FX,
            0,
            0,
            0,
            0,
            NEAR / FY,
            0,
            0,
            0,
            0,
            0,
            1,
            0,
            0,
            -NEAR,
            0
        ];

        it("reconstructs the depth from the reversed device z", () => {
            const at25m = ndcToRteWorld([0, 0], NEAR / 25, projectionInverse, camWorld);
            const at500m = ndcToRteWorld([0, 0], NEAR / 500, projectionInverse, camWorld);
            assert.closeTo(at25m[2], -25 + 30, 1e-9);
            assert.closeTo(at500m[2], -500 + 30, 1e-9);
        });

        it("maps ndc.xy with the pixel's depth, then camera world", () => {
            const ndc = [0.5, -0.25];
            const deviceZ = NEAR / 25;
            const p = ndcToRteWorld(ndc, deviceZ, projectionInverse, camWorld);
            const depth = NEAR / deviceZ;
            assert.closeTo(p[0], 10 + (ndc[0] * depth) / FX, 1e-9);
            assert.closeTo(p[1], 20 + (ndc[1] * depth) / FY, 1e-9);
            assert.closeTo(p[2], 30 - depth, 1e-9);
        });
    });
});
