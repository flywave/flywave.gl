/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    type BillboardOpacityInputs,
    BILLBOARD_COLLAPSE_THRESHOLD,
    BILLBOARD_K_NUMERATOR,
    BILLBOARD_NORMALIZE_EPS,
    BILLBOARD_OPACITY_BIAS,
    BILLBOARD_VIEW_PLUS_RIGHT_CAMERA,
    billboardCameraVectorToWorld,
    billboardCross,
    billboardDot,
    billboardNormalOutput,
    billboardNormalOutputV78,
    billboardOpacityScale,
    billboardSaturate,
    cardBasis,
    createBillboardCardGeometry,
    frameTangentY,
    ueNormalize
} from "../src/hlod/BillboardMath";
import { type BillboardVec3, parseBillboardMeta } from "../src/hlod/BillboardMeta";
import { billboardMetaJson } from "./HlodBillboardFixture";

const EPS = 1e-6;

function near(a: number, b: number, eps = EPS): void {
    assert.isBelow(Math.abs(a - b), eps, `expected ${a} ~= ${b}`);
}

function nearVec3(a: BillboardVec3, b: BillboardVec3, eps = EPS): void {
    near(a[0], b[0], eps);
    near(a[1], b[1], eps);
    near(a[2], b[2], eps);
}

/** Camera placed on `-V * distance` from the object origin, so `O - C = V`. */
function opacityForView(
    Vraw: BillboardVec3,
    N: BillboardVec3,
    localNormalZ: number,
    count = 8
): ReturnType<typeof billboardOpacityScale> {
    const V = ueNormalize(Vraw);
    const distance = 100;
    const inputs: BillboardOpacityInputs = {
        origin: [12, -5, 3],
        cameraPosition: [12 - V[0] * distance, -5 - V[1] * distance, 3 - V[2] * distance],
        objectOrientation: [0, 0, 1],
        vertexNormalWS: N,
        vertexNormalLocalZ: localNormalZ,
        billboardCount: count
    };
    return billboardOpacityScale(inputs);
}

describe("HLOD SpeedTree billboard UE 5.9 math", () => {
    const meta = parseBillboardMeta(billboardMetaJson(), "oak.billboard.json");

    it("builds N=8 side + 1 top orthonormal bases with the v8 yaw formula", () => {
        assert.equal(meta.frames.length, 9);
        for (let i = 0; i < 8; i++) {
            const basis = cardBasis(meta.frames[i], 8);
            const yawDegrees = 90 - 45 * i;
            const yaw = (yawDegrees * Math.PI) / 180;
            nearVec3(basis.N, [-Math.sin(yaw), Math.cos(yaw), 0]);
            nearVec3(basis.T, [Math.cos(yaw), Math.sin(yaw), 0]);
            nearVec3(basis.B, [0, 0, -1]);
            nearVec3(frameTangentY(meta.frames[i]), [0, 0, -1]);
            near(billboardDot(basis.T, basis.N), 0);
            near(billboardDot(basis.T, basis.B), 0);
            nearVec3(billboardCross(basis.T, basis.B), basis.N); // right-handed side basis
        }
        const top = cardBasis(meta.frames[8], 8);
        nearVec3(top.N, [0, 0, 1]);
        nearVec3(top.T, [1, 0, 0]);
        nearVec3(top.B, [0, -1, 0]);
    });

    it("builds card corners, UVs and front-face winding = normal side", () => {
        const geo = createBillboardCardGeometry(meta);
        assert.equal(geo.positions.length, 9 * 4 * 3);
        assert.equal(geo.uvs.length, 9 * 4 * 2);
        assert.equal(geo.indices.length, 9 * 6);

        // Side 0: yaw=90deg -> T=(0,1,0), N=(-1,0,0), W=10, bottom=0, top=12.
        const p0: BillboardVec3 = [geo.positions[0], geo.positions[1], geo.positions[2]];
        const p1: BillboardVec3 = [geo.positions[3], geo.positions[4], geo.positions[5]];
        const p2: BillboardVec3 = [geo.positions[6], geo.positions[7], geo.positions[8]];
        const p3: BillboardVec3 = [geo.positions[9], geo.positions[10], geo.positions[11]];
        nearVec3(p0, [0, 5, 12]); // (x,y)=(1,1), T=(0,1,0)
        nearVec3(p1, [0, -5, 12]); // (0,1)
        nearVec3(p2, [0, -5, 0]); // (0,0)
        nearVec3(p3, [0, 5, 0]); // (1,0)
        // UV = (leftU + x*widthU, bottomV + y*heightV), frame 0 rect = [0,0,.25,1/3].
        assert.closeTo(geo.uvs[0], 0.25, EPS);
        assert.closeTo(geo.uvs[1], 1 / 3, EPS);
        assert.deepEqual(geo.uvs.slice(0, 8), [0.25, 1 / 3, 0, 1 / 3, 0, 0, 0.25, 0]);
        // three CCW front-face normal from the emitted triangle order must equal N.
        const tri = (a: number, b: number, c: number): BillboardVec3 => {
            const pa: BillboardVec3 = [
                geo.positions[a * 3],
                geo.positions[a * 3 + 1],
                geo.positions[a * 3 + 2]
            ];
            const pb: BillboardVec3 = [
                geo.positions[b * 3],
                geo.positions[b * 3 + 1],
                geo.positions[b * 3 + 2]
            ];
            const pc: BillboardVec3 = [
                geo.positions[c * 3],
                geo.positions[c * 3 + 1],
                geo.positions[c * 3 + 2]
            ];
            return ueNormalize(
                billboardCross(
                    [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]],
                    [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]]
                )
            );
        };
        nearVec3(tri(geo.indices[0], geo.indices[1], geo.indices[2]), [-1, 0, 0], 1e-5);
        nearVec3(tri(geo.indices[3], geo.indices[4], geo.indices[5]), [-1, 0, 0], 1e-5);
        // Top card: N=(0,0,1), T=(1,0,0), corners at z=topCardHeight=8.
        const topBase = 8 * 4;
        const tp0: BillboardVec3 = [
            geo.positions[topBase * 3],
            geo.positions[topBase * 3 + 1],
            geo.positions[topBase * 3 + 2]
        ];
        nearVec3(tp0, [5, 5, 8]);
        const topIndexBase = 8 * 6;
        nearVec3(
            tri(
                geo.indices[topIndexBase],
                geo.indices[topIndexBase + 1],
                geo.indices[topIndexBase + 2]
            ),
            [0, 0, 1],
            1e-5
        );
    });

    it("evaluates OpacityScale for level, ±45°, top-down, top card and 60° elevation", () => {
        const k = BILLBOARD_K_NUMERATOR / 8; // 0.21875
        const levelFront = opacityForView([1, 0, 0], [-1, 0, 0], 0);
        near(levelFront.V[0], 1);
        near(levelFront.c, 0);
        near(levelFront.d, -1); // V points camera->object, front card normal = -V
        near(levelFront.k, k);
        near(levelFront.opacityScale, k + BILLBOARD_OPACITY_BIAS);
        assert.isFalse(levelFront.collapse);

        // ±45° cards: d^2 = 0.5.
        const s45 = Math.SQRT1_2;
        for (const sign of [-1, 1]) {
            const res = opacityForView([1, 0, 0], [-s45, sign * s45, 0], 0);
            near(res.d * res.d, 0.5);
            near(res.opacityScale, 0.5 * k + BILLBOARD_OPACITY_BIAS);
            assert.isFalse(res.collapse);
        }
        // ±67.5° cards drop below the 0.1 collapse threshold.
        const r67 = (67.5 * Math.PI) / 180;
        const collapsed = opacityForView([1, 0, 0], [-Math.cos(r67), Math.sin(r67), 0], 0);
        near(collapsed.opacityScale, Math.cos(r67) ** 2 * k + BILLBOARD_OPACITY_BIAS);
        assert.isTrue(collapsed.collapse, "opacityScale <= 0.1 must collapse the card");
        assert.isBelow(collapsed.opacityScale, BILLBOARD_COLLAPSE_THRESHOLD);

        // Exact top-down: c = -1, c^8 = 1, V_perp = 0 -> d = 0.
        const topDownSide = opacityForView([0, 0, -1], [-1, 0, 0], 0);
        near(topDownSide.c, -1);
        nearVec3(topDownSide.Vperp, [0, 0, 0]);
        near(topDownSide.d, 0);
        near(topDownSide.opacityScale, BILLBOARD_OPACITY_BIAS);
        assert.isTrue(topDownSide.collapse);
        const topDownTop = opacityForView([0, 0, -1], [0, 0, 1], 1);
        near(topDownTop.opacityScale, 1);
        assert.isFalse(topDownTop.collapse);

        // 60° elevation: c = -sin(60deg), V_perp = (-1,0,0), c^8 blends to n_z=0.
        const elev = (60 * Math.PI) / 180;
        const res60 = opacityForView([-Math.cos(elev), 0, -Math.sin(elev)], [-1, 0, 0], 0);
        near(res60.c, -Math.sin(elev));
        nearVec3(res60.Vperp, [-1, 0, 0]);
        near(res60.d, 1);
        const expected60 = billboardSaturate(
            k * (1 - Math.sin(elev) ** 8) + BILLBOARD_OPACITY_BIAS
        );
        near(res60.opacityScale, expected60);
    });

    it("catches the typical wrong OpacityScale variants (+0.02, c^4, d sign)", () => {
        const k = BILLBOARD_K_NUMERATOR / 8;
        const levelFront = opacityForView([1, 0, 0], [-1, 0, 0], 0);
        // Missing +0.02 bias.
        assert.isAbove(levelFront.opacityScale - BILLBOARD_OPACITY_BIAS, 0);
        assert.isAbove(Math.abs(levelFront.opacityScale - k), 0.01);
        // Using c^4 instead of c^8 at 60° elevation.
        const elev = (60 * Math.PI) / 180;
        const res60 = opacityForView([-Math.cos(elev), 0, -Math.sin(elev)], [-1, 0, 0], 0);
        const c4 = Math.sin(elev) ** 4;
        const wrongC4 = billboardSaturate((1 - c4) * k + BILLBOARD_OPACITY_BIAS);
        assert.isAbove(Math.abs(res60.opacityScale - wrongC4), 0.02);
        // Signed d (using d instead of d^2) would give a negative opacity for
        // every front-facing card; the UE chain squares d before scaling.
        assert.isBelow(levelFront.d, 0);
        assert.isAbove(levelFront.d * levelFront.d * k, 0);
    });

    it("pins Transform_3 to UE ViewForward+ViewRight and the level-view flat normal", () => {
        assert.closeTo(BILLBOARD_NORMALIZE_EPS, 1e-12, 1e-20);
        nearVec3(BILLBOARD_VIEW_PLUS_RIGHT_CAMERA, [1, 0, -1]);

        // Z-up world, level camera at -Y looking along +Y (three camera frame
        // X=right, Y=up, -Z=forward).
        const forward: BillboardVec3 = [0, 1, 0];
        const right: BillboardVec3 = [1, 0, 0];
        const up: BillboardVec3 = [0, 0, 1];
        const back: BillboardVec3 = [0, -1, 0];
        const W = billboardCameraVectorToWorld(BILLBOARD_VIEW_PLUS_RIGHT_CAMERA, right, up, back);
        // UE view (1,1,0) = ViewForward + ViewRight = (1,1,0) in this world.
        nearVec3(W, [1, 1, 0]);
        nearVec3(back, [-forward[0], -forward[1], -forward[2]]);

        // Side card facing the camera: N = -V, T = -right, B = cross(N,T) = image down.
        const N: BillboardVec3 = [0, -1, 0];
        const T: BillboardVec3 = [-1, 0, 0];
        const B: BillboardVec3 = [0, 0, -1];
        nearVec3(billboardCross(N, T), B);
        near(billboardDot(W, B), 0, 1e-12);
        near(billboardDot(W, T), -1, 1e-12);

        const nTs: BillboardVec3 = [0.6, -0.4, 0.69314718056];
        const out = billboardNormalOutput({ nTs, T, B, N, V: forward, viewPlusXYWorld: W });
        // dot(W, B) = 0 zeroes the image-down multiplier, so the tangent normal
        // is normalize((dot(W,T)*n.x, 0, n.z)) = -normalize((n.x, 0, n.z)).
        nearVec3(out.tangentNormal, ueNormalize([-nTs[0], 0, nTs[2]]));
        near(out.tangentNormal[1], 0, 1e-12);
        // World normal is horizontal (no vertical component from B).
        near(out.worldNormal[2], 0, 1e-12);
        nearVec3(
            out.worldNormal,
            ueNormalize([
                T[0] * out.tangentNormal[0] + N[0] * out.tangentNormal[2],
                T[1] * out.tangentNormal[0] + N[1] * out.tangentNormal[2],
                0
            ])
        );
        // Flipping the green normal-map channel cannot affect the level-view output.
        const flipped = billboardNormalOutput({
            nTs: [nTs[0], -nTs[1], nTs[2]],
            T,
            B,
            N,
            V: forward,
            viewPlusXYWorld: W
        });
        nearVec3(flipped.tangentNormal, out.tangentNormal, 1e-12);

        // The old literal (1,1,0) in three camera frame = right + up (not
        // forward + right) has dot(oldW, B) = -1 and tilts the normal downward.
        const oldW = billboardCameraVectorToWorld([1, 1, 0], right, up, back);
        nearVec3(oldW, [1, 0, 1]);
        near(billboardDot(oldW, B), -1, 1e-12);
        const oldOut = billboardNormalOutput({
            nTs,
            T,
            B,
            N,
            V: forward,
            viewPlusXYWorld: oldW
        });
        assert.isAbove(Math.abs(oldOut.tangentNormal[1] - out.tangentNormal[1]), 0.05);
        assert.isAbove(Math.abs(oldOut.worldNormal[2]), 0.1);
        const oldFlipped = billboardNormalOutput({
            nTs: [nTs[0], -nTs[1], nTs[2]],
            T,
            B,
            N,
            V: forward,
            viewPlusXYWorld: oldW
        });
        assert.isAbove(
            Math.abs(oldFlipped.tangentNormal[1] - oldOut.tangentNormal[1]),
            0.1,
            "the old camera-frame literal would make the level normal green-channel dependent"
        );

        // Camera pitched down 30deg: the forward term now has a downward
        // component, so dot(W, B) = sin(30deg) != 0 and the y multiplier is live.
        const pitch = Math.PI / 6;
        const fwdDown: BillboardVec3 = [Math.cos(pitch), 0, -Math.sin(pitch)];
        const rightDown = billboardCross(fwdDown, up);
        const upDown = billboardCross(rightDown, fwdDown);
        const backDown: BillboardVec3 = [-fwdDown[0], -fwdDown[1], -fwdDown[2]];
        const WDown = billboardCameraVectorToWorld(
            BILLBOARD_VIEW_PLUS_RIGHT_CAMERA,
            rightDown,
            upDown,
            backDown
        );
        near(billboardDot(WDown, B), Math.sin(pitch), 1e-12);
        const pitched = billboardNormalOutput({
            nTs,
            T,
            B,
            N,
            V: fwdDown,
            viewPlusXYWorld: WDown
        });
        assert.isAbove(Math.abs(pitched.tangentNormal[1]), 0.05);
    });

    it("SpeedTreeBillboardNormals faces the camera for a level front-facing card", () => {
        // Literal UE symbol check: N_ts=(0,0,1) -> Transform((0,0,0)) + (-1)*V.
        const T: BillboardVec3 = [1, 0, 0];
        const B: BillboardVec3 = [0, 0, -1];
        const N: BillboardVec3 = [0, -1, 0];
        const cameraPosition: BillboardVec3 = [0, -10, 0];
        const pixel: BillboardVec3 = [0, 0, 0];
        const worldPositionCameraRelative: BillboardVec3 = [
            pixel[0] - cameraPosition[0],
            pixel[1] - cameraPosition[1],
            pixel[2] - cameraPosition[2]
        ];
        const { worldNormal } = billboardNormalOutputV78({
            nTs: [0, 0, 1],
            T,
            B,
            N,
            worldPositionCameraRelative
        });
        nearVec3(worldNormal, [0, -1, 0]);
        assert.isAbove(billboardDot(worldNormal, [0, -1, 0]), 0.9999, "must face the camera");
    });

    it("SpeedTreeBillboardNormals absolute values with tilt and non-uniform scale", () => {
        // 12deg tilt about X, scale (0.9,1.1,1.05), side-0 card basis.
        // M = R_x(12deg) * diag(0.9,1.1,1.05); T_w = normalize(M*T),
        // B_w = normalize(M*B), N_w = normalize((M^-1)^T * N).
        const c = Math.cos((12 * Math.PI) / 180);
        const s = Math.sin((12 * Math.PI) / 180);
        const T: BillboardVec3 = [0, c, s];
        const B: BillboardVec3 = [0, s, -c];
        const N: BillboardVec3 = [-1, 0, 0];
        const A: BillboardVec3 = [0, -s, c];
        const nTs: BillboardVec3 = [0.4, -0.3, 0.8660254037844386];
        // Camera on the front side of the card: pixel - camera = -100*N_w.
        const front = billboardNormalOutputV78({
            nTs,
            T,
            B,
            N,
            worldPositionCameraRelative: [-N[0] * 100, -N[1] * 100, -N[2] * 100]
        });
        nearVec3(front.worldNormal, [-0.866025, 0.328886, 0.376609], 1e-5);
        // Camera looking along the instance's tilted local +Z axis:
        // pixel - camera = -100*A, so -nTs.z*V = +nTs.z*A (keeps vertical tilt).
        const alongLocalZ = billboardNormalOutputV78({
            nTs,
            T,
            B,
            N,
            worldPositionCameraRelative: [-A[0] * 100, -A[1] * 100, -A[2] * 100]
        });
        nearVec3(alongLocalZ.worldNormal, [0, 0.120731, 0.992685], 1e-5);
        // With nTs.z = 0 the camera-vector term vanishes; only T/B survive.
        const flatMap = billboardNormalOutputV78({
            nTs: [0.6, -0.4, 0],
            T,
            B,
            N,
            worldPositionCameraRelative: [-A[0] * 100, -A[1] * 100, -A[2] * 100]
        });
        nearVec3(flatMap.worldNormal, [0, 0.698539, 0.715572], 1e-5);
    });

    it("computes the SpeedTreeBillboard Normal output and world normal", () => {
        const basis = cardBasis(meta.frames[0], 8); // yaw=90deg: N=(-1,0,0), T=(0,1,0), B=(0,0,-1)
        const V = ueNormalize([1, 0, 0]);
        const viewPlusWorld: BillboardVec3 = [1, 1, 0];
        for (const nTs of [[0, 0, 1] as const, [0.6, -0.4, 0.69314718056] as const]) {
            const out = billboardNormalOutput({
                nTs: [...nTs],
                ...basis,
                V,
                viewPlusXYWorld: viewPlusWorld
            });
            near(billboardDot(out.tangentNormal, out.tangentNormal), 1, 1e-5);
            near(billboardDot(out.worldNormal, out.worldNormal), 1, 1e-5);
            // Flat normal map (nTs=(0,0,1)): normalTS = -Transform(W->T)(V)
            // = (0,0,1), and the world normal becomes -V (toward the camera,
            // i.e. the card's own normal side).
            if (nTs[0] === 0 && nTs[1] === 0) {
                nearVec3(out.tangentNormal, [0, 0, 1], 1e-5);
                nearVec3(out.worldNormal, [-1, 0, 0], 1e-5);
            }
        }
    });
});
