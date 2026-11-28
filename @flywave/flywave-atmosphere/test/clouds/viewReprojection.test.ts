/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { Matrix4, PerspectiveCamera, Vector3, Vector4 } from "three/webgpu";

import { computeCloudReprojectionMatrices } from "../../src/clouds/viewReprojection";

/**
 * Ground truth for the cloud temporal resolve's reprojection.
 *
 * The node keeps the previous frame's projection/view matrices and the current
 * camera; non-cloud pixels only know a VIEW-space position, cloud pixels a
 * world position. Both must land on the previous frame's clip position of the
 * same world point, or the history is fetched from the wrong screen location
 * (or off-screen, which rejects the sample altogether).
 */

const EARTH_RADIUS = 6378137;
// ECEF-like frame: the camera sits on the +X axis of the ellipsoid.
const UP = new Vector3(1, 0, 0);
const NORTH = new Vector3(0, 1, 0);
const BASE = new Vector3(EARTH_RADIUS + 2000, 0, 0);

function makeCamera(position: Vector3, target: Vector3): PerspectiveCamera {
    const camera = new PerspectiveCamera(40, 16 / 9, 0.5, 6e7);
    camera.position.copy(position);
    camera.up.copy(UP);
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();
    return camera;
}

function clip(matrix: Matrix4, point: Vector4): Vector4 {
    return point.clone().applyMatrix4(matrix);
}

function expectClose(actual: Vector4, expected: Vector4, tolerance = 1e-9): void {
    const scale = Math.max(1, expected.length());
    expect(actual.clone().sub(expected).length() / scale).to.be.below(tolerance);
}

const TARGET = BASE.clone().addScaledVector(NORTH, 5000).addScaledVector(UP, -2000);

/** Camera moves of the three kinds a map view makes, plus the static case. */
const MOTIONS: ReadonlyArray<{ name: string; offset: Vector3; yaw: number }> = [
    { name: "static", offset: new Vector3(), yaw: 0 },
    {
        name: "pure translation (500 m/frame north)",
        offset: NORTH.clone().multiplyScalar(500),
        yaw: 0
    },
    { name: "pure rotation (1° about up)", offset: new Vector3(), yaw: Math.PI / 180 },
    {
        name: "translation + rotation",
        offset: NORTH.clone().multiplyScalar(-250).addScaledVector(UP, 100),
        yaw: -Math.PI / 180
    }
];

/** Distances that cover near geometry, cloud range and far terrain. */
const DISTANCES = [640, 10000, 100000];

/** Sub-pixel jitter of the current frame, in NDC offsets (elements[8]/[9] += 2j). */
const JITTERS: ReadonlyArray<[number, number]> = [
    [0, 0],
    [0.0012, -0.0007]
];

describe("computeCloudReprojectionMatrices（云时域重投影）", function () {
    for (const motion of MOTIONS) {
        for (const distance of DISTANCES) {
            for (const [jx, jy] of JITTERS) {
                it(`${motion.name}, point ${distance} m away, jitter (${jx}, ${jy})`, function () {
                    const previous = makeCamera(BASE, TARGET);
                    const moved = BASE.clone().add(motion.offset);
                    const target = moved
                        .clone()
                        .addScaledVector(NORTH, 5000)
                        .addScaledVector(UP, -2000)
                        .applyAxisAngle(UP, motion.yaw);
                    const current = makeCamera(moved, target);

                    // World point `distance` metres in front of the CURRENT camera.
                    const forward = new Vector3();
                    current.getWorldDirection(forward);
                    const world = moved.clone().addScaledVector(forward, distance);
                    // What the low-res pass knows: the view-space position of that point.
                    const view = world.clone().applyMatrix4(current.matrixWorldInverse);

                    // The previous projection carries the current frame's jitter.
                    const jitteredPreviousProjection = previous.projectionMatrix.clone();
                    jitteredPreviousProjection.elements[8] += jx * 2;
                    jitteredPreviousProjection.elements[9] += jy * 2;

                    const prevViewProjection = new Matrix4();
                    const viewReprojection = new Matrix4();
                    computeCloudReprojectionMatrices(
                        jitteredPreviousProjection,
                        previous.matrixWorldInverse,
                        current.matrixWorld,
                        prevViewProjection,
                        viewReprojection
                    );

                    const truth = clip(
                        jitteredPreviousProjection,
                        clip(previous.matrixWorldInverse, new Vector4(world.x, world.y, world.z, 1))
                    );

                    // Non-cloud pixel: view-space position through viewReprojection.
                    expectClose(
                        clip(viewReprojection, new Vector4(view.x, view.y, view.z, 1)),
                        truth
                    );
                    // Cloud pixel: world position through prevViewProjection.
                    expectClose(
                        clip(prevViewProjection, new Vector4(world.x, world.y, world.z, 1)),
                        truth
                    );
                });
            }
        }
    }

    it("静止相机：视空间点原样落到上一帧裁剪空间（速度为 0）", function () {
        const camera = makeCamera(BASE, TARGET);
        const prevViewProjection = new Matrix4();
        const viewReprojection = new Matrix4();
        computeCloudReprojectionMatrices(
            camera.projectionMatrix,
            camera.matrixWorldInverse,
            camera.matrixWorld,
            prevViewProjection,
            viewReprojection
        );
        const view = new Vector4(300, -120, -8000, 1);
        const expected = clip(camera.projectionMatrix, view);
        const actual = clip(viewReprojection, view);
        expect(actual.x / actual.w).to.approximately(expected.x / expected.w, 1e-12);
        expect(actual.y / actual.w).to.approximately(expected.y / expected.w, 1e-12);
        expect(actual.w).to.approximately(expected.w, 1e-6);
    });

    it("输出矩阵之间保持 view → world → previous clip 的链式关系", function () {
        const previous = makeCamera(BASE, TARGET);
        const current = makeCamera(BASE.clone().addScaledVector(NORTH, 800), TARGET);
        const prevViewProjection = new Matrix4();
        const viewReprojection = new Matrix4();
        computeCloudReprojectionMatrices(
            previous.projectionMatrix,
            previous.matrixWorldInverse,
            current.matrixWorld,
            prevViewProjection,
            viewReprojection
        );
        const chained = new Matrix4().multiplyMatrices(prevViewProjection, current.matrixWorld);
        expect(viewReprojection.equals(chained)).to.equal(true);
    });
});
