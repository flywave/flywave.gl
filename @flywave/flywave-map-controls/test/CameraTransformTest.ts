/* Copyright (C) 2025 flywave.gl contributors */

import { sphereProjection } from "@flywave/flywave-geoutils";
import { type MapView } from "@flywave/flywave-mapview";
import { expect } from "chai";
import { Vector3 } from "three/webgpu";

import { EllipsoidCameraTransform } from "../src/EllipsoidCameraTransform";

//    Mocha discourages using arrow functions, see https://mochajs.org/#arrow-functions

function isFiniteMatrix(elements: number[]): boolean {
    return elements.every(Number.isFinite);
}

describe("EllipsoidCameraTransform", function () {
    let transform: EllipsoidCameraTransform;

    beforeEach(function () {
        // The pivot/rotation math only reads `cameraToWorld`; a projection stub
        // is enough to exercise it without a renderer or a real MapView.
        transform = new EllipsoidCameraTransform({
            projection: sphereProjection
        } as unknown as MapView);
        transform.cameraToWorld.identity();
    });

    it("ignores a non-finite rotation angle instead of poisoning the camera matrix", function () {
        transform.rotateAroundPivot(0, 0, 0, 0, 0, 1, Number.NaN);

        expect(isFiniteMatrix(Array.from(transform.cameraToWorld.elements))).to.be.true;
    });

    it("ignores a non-finite rotation axis instead of poisoning the camera matrix", function () {
        transform.rotateAroundPivot(0, 0, 0, Number.NaN, Number.NaN, Number.NaN, 0.5);

        expect(isFiniteMatrix(Array.from(transform.cameraToWorld.elements))).to.be.true;
    });

    it("clamps the tilt-limit asin argument when a camera axis drifts above unit length", function () {
        const elements = transform.cameraToWorld.elements;
        // Reproduces the drift measured after repeated rotations: the gravity
        // projection lands at 1 + 1e-15 (> 1, where Math.asin returns NaN),
        // with a negative Y projection so the z branch runs asin(zComponent).
        elements[4] = 0;
        elements[5] = 0;
        elements[6] = -0.5;
        elements[8] = 0;
        elements[9] = 0;
        elements[10] = 1 + 1e-15;
        const before = Array.from(elements);

        transform.applyTiltLimit(new Vector3(), new Vector3(0, 0, 1), Math.PI * 0.01);

        const after = Array.from(transform.cameraToWorld.elements);
        expect(isFiniteMatrix(after)).to.be.true;
        // The argument was clamped to 1 and the correction applied, not skipped.
        expect(after).to.not.deep.equal(before);
    });

    it("keeps rotating by finite angles", function () {
        transform.rotateAroundPivot(0, 0, 0, 0, 0, 1, Math.PI / 2);

        const elements = transform.cameraToWorld.elements;
        expect(isFiniteMatrix(Array.from(elements))).to.be.true;
        expect(elements[0]).to.be.closeTo(0, 1e-12);
        expect(elements[1]).to.be.closeTo(-1, 1e-12);
    });
});

describe("EllipsoidCameraTransform per-frame levelling", function () {
    // Orbit view: the camera hangs 2e7 m over the pivot, which sits on top of
    // the sphere; gravity points down -Z. The controls level the camera
    // against the ground normal at the pivot on every frame.
    const pivot = new Vector3(0, 0, 6.4e6);
    const gravity = new Vector3(0, 0, -1);
    // 1.8 degrees short of the horizon, as MapControls configures it.
    const tiltLimit = Math.PI * 0.01;
    let transform: EllipsoidCameraTransform;

    beforeEach(function () {
        transform = new EllipsoidCameraTransform({
            projection: sphereProjection
        } as unknown as MapView);
    });

    /** Projection of a camera axis (0 = right, 4 = screen-up, 8 = backward) onto gravity. */
    function ontoGravity(axis: number): number {
        const e = transform.cameraToWorld.elements;
        return -e[axis + 2];
    }

    /** Looking down at the pivot, right-hand side lowered by `sideTilt`. */
    function sideTiltedCamera(sideTilt: number): void {
        const c = Math.cos(sideTilt);
        const s = Math.sin(sideTilt);
        transform.cameraToWorld.fromArray([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 2.64e7, 1]);
    }

    /** Looking down at the pivot, tilted about the right axis by `tilt` (radians from nadir). */
    function upTiltedCamera(tilt: number): void {
        const c = Math.cos(tilt);
        const s = Math.sin(tilt);
        transform.cameraToWorld.fromArray([1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 2.64e7, 1]);
    }

    it("leaves an idle camera untouched when it is level within noise", function () {
        // The ground normal at the pivot carries a few 1e-9 rad of noise. From
        // orbit the pivot is 2e7 m away, so levelling that moved the camera by
        // millimetres frame after frame and it never came to rest.
        sideTiltedCamera(4e-9);
        const before = Array.from(transform.cameraToWorld.elements);

        for (let i = 0; i < 5; ++i) {
            transform.smartBalance(pivot, gravity, 0.1);
            transform.applyTiltLimit(pivot, gravity, tiltLimit);
        }

        expect(Array.from(transform.cameraToWorld.elements)).to.deep.equal(before);
    });

    it("leaves a camera at the tilt limit within noise untouched", function () {
        // 4e-9 rad past the limit, and 4e-9 rad past the nadir the other way.
        const limitAngle = Math.PI / 2 - tiltLimit;
        for (const tilt of [limitAngle + 4e-9, -4e-9]) {
            upTiltedCamera(tilt);
            const before = Array.from(transform.cameraToWorld.elements);

            transform.applyTiltLimit(pivot, gravity, tiltLimit);

            expect(Array.from(transform.cameraToWorld.elements), `tilt ${tilt}`).to.deep.equal(
                before
            );
        }
    });

    it("still levels a sideways tilted camera, about the pivot", function () {
        sideTiltedCamera(0.1);
        const distanceToPivot = 2.64e7 - pivot.z;

        transform.smartBalance(pivot, gravity, 0.1);

        // One step of 10% of the tilt.
        expect(ontoGravity(0)).to.be.closeTo(Math.sin(0.1 * 0.9), 1e-9);
        const e = transform.cameraToWorld.elements;
        expect(Math.hypot(e[12] - pivot.x, e[13] - pivot.y, e[14] - pivot.z)).to.be.closeTo(
            distanceToPivot,
            1e-6
        );
    });

    it("still halves a tilt that carries the screen-up axis below the ground plane", function () {
        upTiltedCamera(-Math.asin(0.2));

        transform.applyTiltLimit(pivot, gravity, tiltLimit);

        expect(ontoGravity(4)).to.be.closeTo(Math.sin(Math.asin(0.2) * 0.5), 1e-9);
    });

    it("still pulls a camera past the tilt limit halfway back", function () {
        upTiltedCamera((89.5 * Math.PI) / 180);
        // How far (radians) the backward axis is short of the limit.
        const excess = (): number => Math.asin(ontoGravity(8)) + tiltLimit;
        const excessBefore = excess();

        transform.applyTiltLimit(pivot, gravity, tiltLimit);

        const excessAfter = excess();
        expect(excessAfter).to.be.closeTo(excessBefore / 2, 1e-4);
        expect(excessAfter).to.be.lessThan(excessBefore);
    });
});
