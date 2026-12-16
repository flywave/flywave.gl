/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { Matrix4, PerspectiveCamera, Vector3, Vector4 } from "three/webgpu";

import {
    bayerMatrix,
    bayerPhaseOffset,
    cloudUpscaleJitter
} from "../../src/clouds/temporalUpscale";
import {
    computeCloudReprojectionMatrices,
    jitterReprojectionMatrix
} from "../../src/clouds/viewReprojection";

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

/** View matrix of a camera at the origin without rotation. */
const IDENTITY = new Matrix4();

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

describe("jitterReprojectionMatrix（云时域放大的抖动账本）", function () {
    // The pixel bookkeeping of the upscale, end to end and with three's own
    // projection: a frame renders its low-res samples with the camera
    // projection + that frame's jitter, and reprojects the history through the
    // PREVIOUS camera projection + the CURRENT jitter (reference
    // `CloudsMaterial.copyCameraSettings`).
    const BLOCK = 4;
    const VW = 64;
    const VH = 32;
    const CLOUD_DISTANCE = 10000;
    const PIXEL_TOLERANCE = 1e-6;

    const camera = new PerspectiveCamera(40, VW / VH, 1, 6e5);
    camera.updateProjectionMatrix();
    const projection = camera.projectionMatrix;

    /** The projection a frame's low-res pass renders with (elements[8]/[9] += 2j). */
    const renderProjection = (jitter: readonly [number, number]): Matrix4 => {
        const m = projection.clone();
        m.elements[8] += jitter[0] * 2;
        m.elements[9] += jitter[1] * 2;
        return m;
    };

    /** Centre of low-res texel (ti, tj), in NDC. */
    const texelCentre = (ti: number, tj: number): readonly [number, number] => [
        (((ti + 0.5) * BLOCK) / VW) * 2 - 1,
        1 - (((tj + 0.5) * BLOCK) / VH) * 2
    ];

    /** The world point the texel's ray meets `distance` ahead (z = -distance, camera frame). */
    const sampleWorld = (jitter: readonly [number, number], ti: number, tj: number): Vector3 => {
        const inverse = renderProjection(jitter).invert();
        const [cx, cy] = texelCentre(ti, tj);
        const near = new Vector4(cx, cy, 0, 1).applyMatrix4(inverse);
        const direction = new Vector3(
            near.x / near.w,
            near.y / near.w,
            near.z / near.w
        ).normalize();
        return direction.multiplyScalar(CLOUD_DISTANCE / -direction.z);
    };

    /** Clip position of a world point through projection × view. */
    const clipOf = (m: Matrix4, view: Matrix4, world: Vector3): Vector4 =>
        new Vector4(world.x, world.y, world.z, 1).applyMatrix4(view).applyMatrix4(m);

    /** Clip position → display pixels (origin top-left). */
    const pixels = (clip: Vector4): readonly [number, number] => [
        ((clip.x / clip.w + 1) / 2) * VW,
        ((1 - clip.y / clip.w) / 2) * VH
    ];

    const TEXELS: ReadonlyArray<readonly [number, number]> = [
        [0, 0],
        [5, 3],
        [14, 6]
    ];

    it("是上一帧相机投影加上当帧抖动（2j 写进 elements[8]/[9]），不改入参", function () {
        const previous = projection.clone();
        const untouched = previous.clone();
        const out = new Matrix4();
        const result = jitterReprojectionMatrix(out, previous, 0.0012, -0.0007);
        expect(result).to.equal(out);
        expect(out.elements[8]).to.equal(untouched.elements[8] + 0.0024);
        expect(out.elements[9]).to.equal(untouched.elements[9] - 0.0014);
        expect(previous.equals(untouched)).to.equal(true);
        out.elements[8] -= 0.0024;
        out.elements[9] += 0.0014;
        expect(out.equals(untouched)).to.equal(true);
        // No upscale (temporalUpscale off): the plain previous projection.
        expect(jitterReprojectionMatrix(new Matrix4(), previous, 0, 0).equals(previous)).to.equal(
            true
        );
    });

    it("每一帧的低分辨率采样落在“显示它”的那个像素的中心上", function () {
        // The premise the reprojection rests on: the pixel the resolve picks
        // for a phase (`bayerMatrix[y][x] === phase`) shows a sample taken at
        // its own centre, so the history holds every point at its un-jittered
        // position.
        for (let phase = 0; phase < BLOCK * BLOCK; phase++) {
            const jitter = cloudUpscaleJitter(BLOCK, phase, VW, VH);
            const [ox, oy] = bayerPhaseOffset(BLOCK, phase);
            const px = ox * BLOCK - 0.5;
            const py = oy * BLOCK - 0.5;
            expect(bayerMatrix(BLOCK)[py][px], `phase ${phase}`).to.equal(phase);
            for (const [ti, tj] of TEXELS) {
                const [sx, sy] = pixels(clipOf(projection, IDENTITY, sampleWorld(jitter, ti, tj)));
                expect(sx, `phase ${phase} texel ${ti},${tj} x`).to.be.closeTo(
                    ti * BLOCK + px + 0.5,
                    PIXEL_TOLERANCE
                );
                expect(sy, `phase ${phase} texel ${ti},${tj} y`).to.be.closeTo(
                    tj * BLOCK + py + 0.5,
                    PIXEL_TOLERANCE
                );
            }
        }
    });

    /**
     * The resolve's history fetch for the pixel that displays the sample of
     * texel (ti, tj) of the CURRENT frame: `prevUv = screenUv - velocity`, with
     * the velocity the low-res pass reports (`currentUv - previousUv`).
     *
     * `reprojection` is the matrix the low-res pass maps the previous position
     * with — the bookkeeping under test.
     */
    const historyFetch = (
        reprojection: Matrix4,
        viewPrevious: Matrix4,
        viewCurrent: Matrix4,
        world: Vector3,
        currentJitter: readonly [number, number]
    ): readonly [number, number] => {
        // Where the sample displays: its un-jittered current position (the
        // centre of the block pixel the resolve picks for the frame's phase).
        const displayed = pixels(clipOf(projection, viewCurrent, world));
        // What the low-res pass reports: the texel centre and the reprojected previous position.
        const currentUv = pixels(clipOf(renderProjection(currentJitter), viewCurrent, world));
        const previousUv = pixels(clipOf(reprojection, viewPrevious, world));
        return [
            displayed[0] - (currentUv[0] - previousUv[0]),
            displayed[1] - (currentUv[1] - previousUv[1])
        ];
    };

    it("重投影落在上一帧历史里同一个世界点的位置上（当帧抖动被抵消）", function () {
        // Camera translated between the frames and a different jitter each
        // frame: the velocity `currentUv - previousUv` must be the point's true
        // motion, so the fetch lands where the previous resolve holds the point.
        const move = new Vector3(300, -120, 0);
        const viewPrevious = new Matrix4();
        const viewCurrent = new Matrix4();
        viewCurrent.makeTranslation(-move.x, -move.y, -move.z);
        for (const [p1, p2] of [
            [0, 1],
            [5, 10],
            [15, 0],
            [3, 3]
        ]) {
            const j2 = cloudUpscaleJitter(BLOCK, p2, VW, VH);
            for (const [ti, tj] of TEXELS) {
                // The point in the CURRENT camera's frame, then in world (previous camera) frame.
                const world = sampleWorld(j2, ti, tj).add(move);
                // Where the previous resolve holds the point: its un-jittered position.
                const history = pixels(clipOf(projection, viewPrevious, world));
                const reprojection = jitterReprojectionMatrix(
                    new Matrix4(),
                    projection,
                    j2[0],
                    j2[1]
                );
                const fetched = historyFetch(reprojection, viewPrevious, viewCurrent, world, j2);
                expect(fetched[0], `phases ${p1}→${p2} texel ${ti},${tj} x`).to.be.closeTo(
                    history[0],
                    PIXEL_TOLERANCE
                );
                expect(fetched[1], `phases ${p1}→${p2} texel ${ti},${tj} y`).to.be.closeTo(
                    history[1],
                    PIXEL_TOLERANCE
                );
            }
        }
    });

    it("反例：存成上一帧的抖动投影且不再加当帧抖动，取样位置每帧偏最多一个块对角线", function () {
        // The regression this pins: storing the jittered matrix of the previous
        // frame ("as rendered") and reprojectioning with it unchanged offsets
        // every history fetch by (previous jitter − current jitter).
        const j1 = cloudUpscaleJitter(BLOCK, 0, VW, VH);
        const j2 = cloudUpscaleJitter(BLOCK, 5, VW, VH);
        const world = sampleWorld(j2, 5, 3);
        const history = pixels(clipOf(projection, IDENTITY, world));
        const fetched = historyFetch(renderProjection(j1), IDENTITY, IDENTITY, world, j2);
        const offset = Math.hypot(fetched[0] - history[0], fetched[1] - history[1]);
        // In the upscale's matrix (bayerMatrix) phase 0 is the block's top-left
        // pixel and 5 the bottom-right one, so the two jitters are a block
        // diagonal apart: (3, 3) px at scale 4.
        expect(offset).to.be.closeTo(3 * Math.SQRT2, 3e-4);
        expect(offset, "a visible misregistration").to.be.greaterThan(1);
    });
});
