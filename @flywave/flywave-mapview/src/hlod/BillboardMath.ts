/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Pure CPU twin of the UE 5.9 `SpeedTreeBillboard` material function and
 * `SpeedTreeBillboardMaster` pixel chain, plus the v8 billboard card geometry.
 *
 * Anchors (dump line numbers refer to
 * `/private/var/tmp/billboard-design/speedtree/dump/`):
 * - `SpeedTreeBillboard.uasset.txt`: all expression nodes
 * - `SpeedTreeBillboardMaster.uasset.txt`: root material wiring
 * - `SpeedTreeImportFactory.cpp:2312-2363, 2383-2393` (`src/part2.txt:34-115`)
 * - `HLSLMaterialTranslator.cpp:10105` / `MaterialExpressionsToMIR.cpp:1373`
 *   for the material `Normalize` node: `x * rsqrt(dot(x, x))`
 *
 * Units: metres (UE centimetres divided by 100).
 */

import type { BillboardFrameMeta, BillboardMeta, BillboardVec3 } from "./BillboardMeta";

export type BillboardVec2 = readonly [number, number];

/** UE `Normalize` node epsilon guard (`HLSLMaterialTranslator.cpp:10105` has none). */
export const BILLBOARD_NORMALIZE_EPS = 1e-12;
/** `SpeedTreeBillboard.Multiply_7` / `Constant_1`: `k = 1.75 / BillboardCount`. */
export const BILLBOARD_K_NUMERATOR = 1.75;
/** `SpeedTreeBillboard.Add_1.ConstB`: `OpacityScale = billboardSaturate(lerp(...) + 0.02)`. */
export const BILLBOARD_OPACITY_BIAS = 0.02;
/** `SpeedTreeBillboard.If_0.ConstB`: WPO collapse threshold. */
export const BILLBOARD_COLLAPSE_THRESHOLD = 0.1;
/**
 * `SpeedTreeBillboard.Constant3Vector_2 = (1,1,0)` in UE's view frame
 * (X=forward, Y=right, Z=up), i.e. ViewForward + ViewRight, expressed in
 * three's camera frame (X=right, Y=up, -Z=forward).
 */
export const BILLBOARD_VIEW_PLUS_RIGHT_CAMERA: BillboardVec3 = [1, 0, -1];

export function ueNormalize(v: BillboardVec3): BillboardVec3 {
    // UE `MaterialExpressionsToMIR.cpp:1373`: `Input * rsqrt(dot(Input, Input))`
    // (HLSLMaterialTranslator.cpp:10105 emits `normalize(x)`). The max() guard
    // only protects zero-length vectors (e.g. V_perp at exact top-down view)
    // from NaN/Inf; for any non-degenerate vector it is bit-close to UE.
    const d = Math.max(v[0] * v[0] + v[1] * v[1] + v[2] * v[2], BILLBOARD_NORMALIZE_EPS);
    const inv = 1 / Math.sqrt(d);
    return [v[0] * inv, v[1] * inv, v[2] * inv];
}

export function billboardDot(a: BillboardVec3, b: BillboardVec3): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function billboardCross(a: BillboardVec3, b: BillboardVec3): BillboardVec3 {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function billboardSaturate(x: number): number {
    return Math.min(1, Math.max(0, x));
}

export function mix(a: number, b: number, alpha: number): number {
    return a + (b - a) * alpha;
}

/** Card tangent-Y in instance-local Z-up space (`SpeedTreeImportFactory.cpp:2347`). */
export function frameTangentY(frame: BillboardFrameMeta): BillboardVec3 {
    return frame.kind === "top" ? [0, -1, 0] : [0, 0, -1];
}

/**
 * Side card yaw from `SpeedTreeImportFactory.cpp:2343`:
 * `90 - 360 * i / N` degrees, `N_i = (-sin yaw, cos yaw, 0)`,
 * `T_i = (cos yaw, sin yaw, 0)`. Top card uses `N = +Z`, `T = +X`.
 */
export function cardBasis(
    frame: BillboardFrameMeta,
    sideViewCount: number
): { readonly N: BillboardVec3; readonly T: BillboardVec3; readonly B: BillboardVec3 } {
    if (frame.kind === "top") {
        return { N: [0, 0, 1], T: [1, 0, 0], B: [0, -1, 0] };
    }
    const yawDegrees = 90 - (360 * frame.index) / sideViewCount;
    const yaw = (yawDegrees * Math.PI) / 180;
    const sin = Math.sin(yaw);
    const cos = Math.cos(yaw);
    return { N: [-sin, cos, 0], T: [cos, sin, 0], B: [0, 0, -1] };
}

export interface BillboardCardGeometryData {
    readonly positions: number[];
    readonly normals: number[];
    readonly tangentXs: number[];
    readonly tangentYs: number[];
    readonly uvs: number[];
    readonly indices: number[];
    /** One basis (T, B, N) per frame, used by the CPU normal twin and tests. */
    readonly bases: ReadonlyArray<{
        readonly T: BillboardVec3;
        readonly B: BillboardVec3;
        readonly N: BillboardVec3;
    }>;
}

/**
 * Builds all N(+1) card quads in instance-local Z-up space.
 *
 * Corner order `(1,1),(0,1),(0,0),(1,0)` and quad indices `0,1,2,0,2,3` come
 * from `SpeedTreeImportFactory.cpp:2318-2325`; positions from `:2359` (side) and
 * the top-down card contract. three uses counter-clockwise front faces (UE uses
 * the opposite winding), so each card's triangle order is flipped only when
 * `cross(p1 - p0, p2 - p0)` points away from `N`. This guarantees that with
 * `side = FrontSide` the visible face is the normal side for both side and top
 * cards.
 */
export function createBillboardCardGeometry(meta: BillboardMeta): BillboardCardGeometryData {
    const positions: number[] = [];
    const normals: number[] = [];
    const tangentXs: number[] = [];
    const tangentYs: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    const bases: Array<{
        readonly T: BillboardVec3;
        readonly B: BillboardVec3;
        readonly N: BillboardVec3;
    }> = [];
    const corners: readonly BillboardVec2[] = [
        [1, 1],
        [0, 1],
        [0, 0],
        [1, 0]
    ];

    for (const frame of meta.frames) {
        const { T, B, N } = cardBasis(frame, meta.sideViewCount);
        bases.push({ T, B, N });
        const vertexBase = positions.length / 3;
        const height = meta.card.top - meta.card.bottom;
        for (const [x, y] of corners) {
            let p: BillboardVec3;
            if (frame.kind === "top") {
                const W = meta.card.width;
                const h = meta.card.topCardHeight;
                if (h === null) {
                    throw new Error("[hlod-billboard] top-down frame requires card.topCardHeight");
                }
                p = [(x - 0.5) * W, (y - 0.5) * W, h];
            } else {
                const W = meta.card.width;
                const offset = x * W - W / 2;
                const z = y * height + meta.card.bottom;
                p = [T[0] * offset, T[1] * offset, z];
            }
            positions.push(p[0], p[1], p[2]);
            normals.push(N[0], N[1], N[2]);
            tangentXs.push(T[0], T[1], T[2]);
            tangentYs.push(B[0], B[1], B[2]);
            const [leftU, bottomV, widthU, heightV] = frame.uvRect;
            uvs.push(leftU + x * widthU, bottomV + y * heightV);
        }
        const p0: BillboardVec3 = [
            positions[vertexBase * 3],
            positions[vertexBase * 3 + 1],
            positions[vertexBase * 3 + 2]
        ];
        const p1: BillboardVec3 = [
            positions[(vertexBase + 1) * 3],
            positions[(vertexBase + 1) * 3 + 1],
            positions[(vertexBase + 1) * 3 + 2]
        ];
        const p2: BillboardVec3 = [
            positions[(vertexBase + 2) * 3],
            positions[(vertexBase + 2) * 3 + 1],
            positions[(vertexBase + 2) * 3 + 2]
        ];
        const edge1: BillboardVec3 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
        const edge2: BillboardVec3 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
        const triNormal = billboardCross(edge1, edge2);
        const flip = billboardDot(triNormal, N) < 0;
        const quad = [0, 1, 2, 0, 2, 3];
        for (let i = 0; i < quad.length; i += 3) {
            const a = quad[i];
            const b = quad[i + 1];
            const c = quad[i + 2];
            if (flip) {
                indices.push(vertexBase + a, vertexBase + c, vertexBase + b);
            } else {
                indices.push(vertexBase + a, vertexBase + b, vertexBase + c);
            }
        }
    }
    return { positions, normals, tangentXs, tangentYs, uvs, indices, bases };
}

export interface BillboardOpacityInputs {
    /** `TransformPosition(Local(0,0,0) -> World)` (`TransformPosition_0`). */
    readonly origin: BillboardVec3;
    /** `CameraPositionWS_0` (RTE render camera position). */
    readonly cameraPosition: BillboardVec3;
    /** `ObjectOrientation` = world unit +Z axis (`ObjectOrientation_1`). */
    readonly objectOrientation: BillboardVec3;
    /** `VertexNormalWS_6` in world space. */
    readonly vertexNormalWS: BillboardVec3;
    /**
     * `Transform(World -> Local, VertexNormalWS).z` (`Transform_0` + `ComponentMask_0.B`).
     * UE `HLSLMaterialTranslator.cpp:11344` uses the full inverse
     * `LocalToRelativeWorld.Inverse()` (includes non-uniform scale), so for a
     * scale=(0.7,0.7,1.25) instance with local +Z normal, `n_z = 1/1.25 = 0.8`.
     */
    readonly vertexNormalLocalZ: number;
    /** `BillboardCount` scalar parameter (`ScalarParameter_0`, importer `:1475`). */
    readonly billboardCount: number;
}

export interface BillboardOpacityBreakdown {
    readonly V: BillboardVec3;
    readonly A: BillboardVec3;
    readonly c: number;
    readonly Vperp: BillboardVec3;
    readonly d: number;
    readonly nz: number;
    readonly k: number;
    readonly lerp: number;
    readonly opacityScale: number;
    /** `SpeedTreeBillboard.If_0`: true keeps the wind WPO (0 here), false collapses. */
    readonly collapse: boolean;
}

/**
 * `SpeedTreeBillboard` vertex-stage opacity scale, node for node:
 * `Subtract_0` -> `Normalize_1` (V), `DotProduct_1` / `Multiply_3` /
 * `Subtract_2` -> `Normalize_0` (V_perp), `DotProduct_0` -> `Multiply_1` (d*d),
 * `Divide_1` (1.75 / count) -> `Multiply_7` (d*d*k), `Transform_0` /
 * `ComponentMask_0` (n_z), `Multiply_4/5/6` (c^8) -> `LinearInterpolate_1`,
 * `Add_1` (+0.02) -> `Saturate_1`. `If_0` compares against `ConstB = 0.1`.
 */
export function billboardOpacityScale(inputs: BillboardOpacityInputs): BillboardOpacityBreakdown {
    const O = inputs.origin;
    const C = inputs.cameraPosition;
    const V = ueNormalize([O[0] - C[0], O[1] - C[1], O[2] - C[2]]);
    const A = ueNormalize(inputs.objectOrientation);
    const c = billboardDot(A, V);
    const Vperp = ueNormalize([V[0] - A[0] * c, V[1] - A[1] * c, V[2] - A[2] * c]);
    const d = billboardDot(Vperp, inputs.vertexNormalWS);
    const k = BILLBOARD_K_NUMERATOR / inputs.billboardCount;
    const c2 = c * c;
    const c4 = c2 * c2;
    const c8 = c4 * c4;
    const d2k = d * d * k;
    const lerp = mix(d2k, inputs.vertexNormalLocalZ, c8);
    const opacityScale = billboardSaturate(lerp + BILLBOARD_OPACITY_BIAS);
    return {
        V,
        A,
        c,
        Vperp,
        d,
        nz: inputs.vertexNormalLocalZ,
        k,
        lerp,
        opacityScale,
        collapse: !(opacityScale > BILLBOARD_COLLAPSE_THRESHOLD)
    };
}

export interface BillboardNormalInputs {
    /** `N_ts = NormalRoughness.rgb * 2 - 1` (`ConstantBiasScale_1`). */
    readonly nTs: BillboardVec3;
    /** Card basis in world space (T = tangentX, B = tangentY, N = normal). */
    readonly T: BillboardVec3;
    readonly B: BillboardVec3;
    readonly N: BillboardVec3;
    /** `V = Normalize(O - CameraPositionWS)` from the vertex stage. */
    readonly V: BillboardVec3;
    /**
     * UE view `(1,1,0)` = ViewForward + ViewRight transformed into world space
     * (`Transform_3`); in three's camera frame this is `(1,0,-1)`.
     */
    readonly viewPlusXYWorld: BillboardVec3;
}

export interface BillboardNormalBreakdown {
    /** Tangent-space `Normal` output (`Normalize_3` / `FunctionOutput_2`). */
    readonly tangentNormal: BillboardVec3;
    /** The same normal transformed from card tangent space into world space. */
    readonly worldNormal: BillboardVec3;
}

/** Transforms a three camera-frame vector (right, up, back) into world space. */
export function billboardCameraVectorToWorld(
    v: BillboardVec3,
    right: BillboardVec3,
    up: BillboardVec3,
    back: BillboardVec3
): BillboardVec3 {
    return [
        right[0] * v[0] + up[0] * v[1] + back[0] * v[2],
        right[1] * v[0] + up[1] * v[1] + back[1] * v[2],
        right[2] * v[0] + up[2] * v[1] + back[2] * v[2]
    ];
}

/**
 * `SpeedTreeBillboard` Normal output (`SpeedTreeBillboard.uasset.txt:77-94,
 * 161-168, 189-202`) with `Transform_3` (View->Tangent of UE `(1,1,0)` =
 * ViewForward + ViewRight, i.e. three camera-frame `(1,0,-1)`),
 * `Transform_1` (World->Tangent of `V`), `Multiply_8` (* -1),
 * `Multiply_11`/`Multiply_13`/`Add_2`/`Normalize_3`.
 * `B = cross(N, T)` is image-down (`TangentY = Rot(0,0,-1)`, v8 importer), so
 * `Transform_ViewToTangent(v).xy = (dot(v, T), dot(v, B))`.
 */
export function billboardNormalOutput(inputs: BillboardNormalInputs): BillboardNormalBreakdown {
    const { nTs, T, B, N, V, viewPlusXYWorld } = inputs;
    const viewPlusTangentXY: BillboardVec2 = [
        billboardDot(viewPlusXYWorld, T),
        billboardDot(viewPlusXYWorld, B)
    ];
    const vTangent: BillboardVec3 = [billboardDot(V, T), billboardDot(V, B), billboardDot(V, N)];
    const raw: BillboardVec3 = [
        nTs[0] * viewPlusTangentXY[0] - vTangent[0] * nTs[2],
        nTs[1] * viewPlusTangentXY[1] - vTangent[1] * nTs[2],
        -vTangent[2] * nTs[2]
    ];
    const tangentNormal = ueNormalize(raw);
    const worldNormal = ueNormalize([
        T[0] * tangentNormal[0] + B[0] * tangentNormal[1] + N[0] * tangentNormal[2],
        T[1] * tangentNormal[0] + B[1] * tangentNormal[1] + N[1] * tangentNormal[2],
        T[2] * tangentNormal[0] + B[2] * tangentNormal[1] + N[2] * tangentNormal[2]
    ]);
    return { tangentNormal, worldNormal };
}

export interface BillboardV78NormalInputs {
    /** `N_ts = NormalRoughness.rgb * 2 - 1` (v8 importer `BiasScale`, :1199-1203). */
    readonly nTs: BillboardVec3;
    /** Card basis in world space (T = tangentX, B = tangentY, N = normal). */
    readonly T: BillboardVec3;
    readonly B: BillboardVec3;
    readonly N: BillboardVec3;
    /**
     * `WorldPosition_1` (WPT_CameraRelative) = `TranslatedWorldPosition`
     * (`HLSLMaterialTranslator.cpp:6291-6296`), i.e. pixel world - camera
     * position (vector from camera to pixel).
     */
    readonly worldPositionCameraRelative: BillboardVec3;
}

/**
 * UE 5.9 `SpeedTreeBillboardNormals` world-space `NormalWS` output, node for
 * node (`SpeedTreeBillboardNormals.uasset.txt:36-79, 127-128`;
 * raw `MaterialExpressionConstant_3.R = 0`):
 * - `FunctionInput_0(Normal)` = `nTs`; `ComponentMask_12` (.rg),
 *   `Constant_3` (0), `AppendVector_3` -> `(nTs.r, nTs.g, 0)`;
 * - `Transform_15` (Tangent -> World, `MaterialTemplate.ush:4744-4753`
 *   columns T, B, N) -> `nTs.r*T + nTs.g*B`;
 * - `ComponentMask_13` (.b) * `Multiply_9.ConstB` (-1) -> `-nTs.b`;
 * - `WorldPosition_1` (WPT_CameraRelative) -> `Normalize_1`;
 * - `Multiply_6` -> `(-nTs.b) * normalize(WP - CameraPosition)`;
 * - `Add_3` -> `FunctionOutput_0(NormalWS)`, normalized as the material
 *   world-space Normal (`MaterialTemplate.ush:4335`, bTangentSpaceNormal=false).
 */
export function billboardNormalOutputV78(
    inputs: BillboardV78NormalInputs
): { readonly worldNormal: BillboardVec3 } {
    const { nTs, T, B, N, worldPositionCameraRelative } = inputs;
    const tangentXY0: BillboardVec3 = [nTs[0], nTs[1], 0];
    const transformed: BillboardVec3 = [
        T[0] * tangentXY0[0] + B[0] * tangentXY0[1] + N[0] * tangentXY0[2],
        T[1] * tangentXY0[0] + B[1] * tangentXY0[1] + N[1] * tangentXY0[2],
        T[2] * tangentXY0[0] + B[2] * tangentXY0[1] + N[2] * tangentXY0[2]
    ];
    const toPixel = ueNormalize(worldPositionCameraRelative);
    const negZ = nTs[2] * -1;
    const worldNormal = ueNormalize([
        transformed[0] + negZ * toPixel[0],
        transformed[1] + negZ * toPixel[1],
        transformed[2] + negZ * toPixel[2]
    ]);
    return { worldNormal };
}
