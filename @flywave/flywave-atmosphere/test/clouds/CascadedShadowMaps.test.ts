/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import {
    Matrix4,
    PerspectiveCamera,
    Vector2,
    Vector3,
    WebGPUCoordinateSystem,
    WebGLCoordinateSystem
} from "three/webgpu";

import { CascadedShadowMaps } from "../../src/clouds/CascadedShadowMaps";
import { splitFrustum } from "../../src/clouds/splitFrustum";

const EPS = 1e-6;

function makeCamera(near = 1, far = 5000): PerspectiveCamera {
    const camera = new PerspectiveCamera(60, 16 / 9, near, far);
    // The camera's flags must agree with the matrix below: FrustumCorners reads
    // the depth convention off the camera.
    camera.coordinateSystem = WebGPUCoordinateSystem;
    (camera as unknown as { _reversedDepth: boolean })._reversedDepth = true;
    // CloudRenderNode consumes a WebGPU reversed-Z projection (consistent with the
    // engine's reversedDepthBuffer); CascadedShadowMaps.setFromCamera resolves corners
    // with z_ndc: near=1 / far=0. Write a projection matrix of that shape manually to
    // bypass PerspectiveCamera's default WebGL matrix.
    const t = Math.tan(((60 / 2) * Math.PI) / 180);
    const aspect = 16 / 9;
    const proj = new Matrix4().makePerspective(
        -t * aspect,
        t * aspect,
        t,
        -t,
        near,
        far,
        WebGPUCoordinateSystem,
        true
    );
    camera.projectionMatrix.copy(proj);
    camera.projectionMatrixInverse.copy(proj).invert();
    return camera;
}

// Oblique sun direction to avoid being parallel to Object3D.DEFAULT_UP, which would degenerate lookAt
const SUN = new Vector3(0.4, -0.3, 0.85).normalize();

type Convention = {
    name: string;
    coordinateSystem: number;
    reversedDepth: boolean;
};

/**
 * Every depth convention a camera can carry. The engine renders reversed-Z,
 * but the cloud-shadow virtual camera is cloned from the geo camera and keeps
 * the flags it was constructed with (standard projection), and the WebGL2
 * fallback renders a standard [-1,1] projection.
 */
const CONVENTIONS: ReadonlyArray<Convention> = [
    {
        name: "WebGPU reversed-Z (renderer camera)",
        coordinateSystem: WebGPUCoordinateSystem,
        reversedDepth: true
    },
    {
        name: "WebGPU standard (cloned virtual shadow camera)",
        coordinateSystem: WebGPUCoordinateSystem,
        reversedDepth: false
    },
    { name: "WebGL reversed-Z", coordinateSystem: WebGLCoordinateSystem, reversedDepth: true },
    {
        name: "WebGL standard (WebGL2 fallback)",
        coordinateSystem: WebGLCoordinateSystem,
        reversedDepth: false
    }
];

/** Cascade layout for a 100 km shadow window seen through the given convention. */
function layout(convention: Convention): {
    camera: PerspectiveCamera;
    csm: CascadedShadowMaps;
    radii: number[];
} {
    const camera = new PerspectiveCamera(40, 16 / 9, 1, 1e5);
    camera.coordinateSystem = convention.coordinateSystem;
    (camera as unknown as { _reversedDepth: boolean })._reversedDepth = convention.reversedDepth;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    const csm = new CascadedShadowMaps({
        cascadeCount: 3,
        mapSize: new Vector2(512, 512),
        maxFar: 100000,
        splitLambda: 0.6,
        fade: false
    });
    csm.update(camera, SUN, undefined, 1000);
    return {
        camera,
        csm,
        radii: csm.cascades.map(cascade => 1 / cascade.projectionMatrix.elements[0])
    };
}

describe("CascadedShadowMaps（云影 CSM）", function () {
    it("update 后 far = min(maxFar, camera.far * farScale)", function () {
        const csm = new CascadedShadowMaps({
            cascadeCount: 3,
            mapSize: new Vector2(512, 512),
            maxFar: 100000,
            splitLambda: 0.6,
            fade: false
        });
        const camera = makeCamera(1, 5000);
        csm.update(camera, SUN, undefined, 1000);
        expect(csm.far).to.equal(5000);

        csm.farScale = 2;
        csm.update(camera, SUN, undefined, 1000);
        expect(csm.far).to.equal(10000);

        csm.farScale = 1;
        csm.maxFar = 3000;
        csm.update(camera, SUN, undefined, 1000);
        expect(csm.far).to.equal(3000);
    });

    it("级联区间连续覆盖 [0,1] 且与 splitFrustum 一致", function () {
        const csm = new CascadedShadowMaps({
            cascadeCount: 3,
            mapSize: new Vector2(512, 512),
            maxFar: 100000,
            splitLambda: 0.6,
            fade: false
        });
        const camera = makeCamera(1, 5000);
        csm.update(camera, SUN, undefined, 1000);
        const splits = splitFrustum("practical", 3, camera.near, csm.far, 0.6);
        let prev = 0;
        for (let i = 0; i < 3; ++i) {
            expect(csm.cascades[i].interval.x).to.approximately(prev, EPS);
            expect(csm.cascades[i].interval.y).to.approximately(splits[i], 1e-9);
            prev = splits[i];
        }
        expect(csm.cascades[2].interval.y).to.approximately(1, 1e-9);
    });

    it("matrix 与 inverseMatrix 互逆，投影为正交投影", function () {
        const csm = new CascadedShadowMaps({
            cascadeCount: 3,
            mapSize: new Vector2(512, 512),
            maxFar: 100000,
            splitLambda: 0.6,
            fade: false
        });
        csm.update(makeCamera(), SUN, undefined, 1000);
        for (const cascade of csm.cascades) {
            const m = cascade.matrix.elements;
            const inv = cascade.inverseMatrix.elements;
            // matrix × inverseMatrix ≈ I: check the diagonal and key zero entries
            expect(m[0] * inv[0] + m[4] * inv[1] + m[8] * inv[2] + m[12] * inv[3]).to.approximately(
                1,
                1e-4
            );
            expect(m[1] * inv[0] + m[5] * inv[1] + m[9] * inv[2] + m[13] * inv[3]).to.approximately(
                0,
                1e-4
            );
            // Orthographic projection signature: w row = (0,0,0,1)
            const p = cascade.projectionMatrix.elements;
            expect(p[3]).to.equal(0);
            expect(p[7]).to.equal(0);
            expect(p[11]).to.equal(0);
            expect(p[15]).to.equal(1);
        }
    });

    it("fade 开启会扩大级联包围半径（投影 x 缩放变小）", function () {
        const camera = makeCamera();
        const noFade = new CascadedShadowMaps({
            cascadeCount: 1,
            mapSize: new Vector2(512, 512),
            fade: false
        });
        const fade = new CascadedShadowMaps({
            cascadeCount: 1,
            mapSize: new Vector2(512, 512),
            fade: true
        });
        noFade.update(camera, SUN, undefined, 1000);
        fade.update(camera, SUN, undefined, 1000);
        expect(fade.cascades[0].projectionMatrix.elements[0]).to.be.below(
            noFade.cascades[0].projectionMatrix.elements[0]
        );
    });

    it("splitMode 影响 interval 划分", function () {
        const uniformCsm = new CascadedShadowMaps({
            cascadeCount: 3,
            mapSize: new Vector2(512, 512),
            splitMode: "uniform"
        });
        const logCsm = new CascadedShadowMaps({
            cascadeCount: 3,
            mapSize: new Vector2(512, 512),
            splitMode: "logarithmic"
        });
        const camera = makeCamera(1, 10000);
        uniformCsm.update(camera, SUN, undefined, 1000);
        logCsm.update(camera, SUN, undefined, 1000);
        expect(logCsm.cascades[0].interval.y).to.be.below(uniformCsm.cascades[0].interval.y);
    });

    it("cascadeCount setter 增减并复用既有对象", function () {
        const csm = new CascadedShadowMaps({
            cascadeCount: 3,
            mapSize: new Vector2(512, 512)
        });
        const first = csm.cascades[0];
        csm.cascadeCount = 2;
        expect(csm.cascades).to.have.lengthOf(2);
        expect(csm.cascades[0]).to.equal(first);
        csm.cascadeCount = 4;
        expect(csm.cascades).to.have.lengthOf(4);
        expect(csm.cascades[0]).to.equal(first);
    });

    it("update 产出有限矩阵（无 NaN）", function () {
        const csm = new CascadedShadowMaps({
            cascadeCount: 3,
            mapSize: new Vector2(512, 512),
            splitLambda: 0.6
        });
        csm.update(makeCamera(), SUN, undefined, 100000);
        for (const cascade of csm.cascades) {
            for (const m of [
                cascade.matrix,
                cascade.inverseMatrix,
                cascade.viewMatrix,
                cascade.inverseViewMatrix,
                cascade.projectionMatrix,
                cascade.inverseProjectionMatrix
            ]) {
                for (const v of m.elements) {
                    expect(v, "matrix element").to.be.finite;
                }
            }
        }
    });
    for (const convention of CONVENTIONS) {
        it(`级联布局与深度约定无关：${convention.name}`, function () {
            const { camera, csm, radii } = layout(convention);
            // Near cascade finest, far cascade coarsest.
            expect(radii[0]).to.be.below(radii[1]);
            expect(radii[1]).to.be.below(radii[2]);
            // Each cascade encloses exactly the split frustum it is selected for.
            const splits = splitFrustum("practical", 3, camera.near, csm.far, 0.6);
            for (let i = 0; i < 3; ++i) {
                const depth = camera.near + splits[i] * (csm.far - camera.near);
                const halfHeight = depth * Math.tan((20 * Math.PI) / 180);
                const halfWidth = halfHeight * (16 / 9);
                const expected = Math.sqrt(halfHeight ** 2 + halfWidth ** 2);
                expect(radii[i]).to.approximately(expected, expected * 1e-6);
            }
        });
    }

    it("四种深度约定产出同一套级联（半径与区间逐一相等）", function () {
        const layouts = CONVENTIONS.map(convention => layout(convention));
        const reference = layouts[0];
        for (const other of layouts.slice(1)) {
            for (let i = 0; i < 3; ++i) {
                expect(other.radii[i]).to.approximately(
                    reference.radii[i],
                    reference.radii[i] * 1e-9
                );
                expect(other.csm.cascades[i].interval.x).to.approximately(
                    reference.csm.cascades[i].interval.x,
                    1e-12
                );
                expect(other.csm.cascades[i].interval.y).to.approximately(
                    reference.csm.cascades[i].interval.y,
                    1e-12
                );
            }
        }
    });

    it("cascadeCount 变化后区间重新铺满 [0,1]（级联数与切分一致）", function () {
        const csm = new CascadedShadowMaps({
            cascadeCount: 3,
            mapSize: new Vector2(512, 512),
            maxFar: 100000,
            splitLambda: 0.6,
            fade: false
        });
        const camera = makeCamera(1, 5000);
        csm.cascadeCount = 2;
        csm.update(camera, SUN, undefined, 1000);
        expect(csm.cascades).to.have.lengthOf(2);
        expect(csm.cascades[0].interval.x).to.equal(0);
        expect(csm.cascades[1].interval.y).to.equal(1);
        expect(csm.cascades[0].interval.y).to.approximately(csm.cascades[1].interval.x, EPS);
        // The single split of a two-cascade layout is not the first split of three.
        const threeWay = splitFrustum("practical", 3, camera.near, csm.far, 0.6);
        expect(csm.cascades[0].interval.y).to.not.approximately(threeWay[0], 1e-3);
    });
});
