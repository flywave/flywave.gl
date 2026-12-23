/* Copyright (C) 2025 flywave.gl contributors */

/**
 * CPU twin of UE 5.9 `M_Billboard` / `Impostor_Billboard` for
 * `traditional-billboards`. Every formula mirrors the compiled HLSL truth
 * (`hlsl/permutation_{MIP_True,NoParallax,BumpOffset,SpriteVS}/BasePass{Pixel,Vertex}Shader.usf`)
 * and the decoded engine functions (`UE-tradbb-engine-functions-decoded.md`).
 *
 * Used by numerical parity tests to validate the generated WGSL statement by
 * statement; never called in the render loop.
 *
 * Coordinate convention: vectors are in RTE world space (metres). UE's 100000 cm
 * light-ray anchor maps to 1000 m. The atlas follows `top-left-v-down` (PNG row 0
 * = frame y=0, V down), so `ueUvToTextureUv` is the identity conversion at every
 * texture sampling site; RepeatWrapping wraps the top-view card +2 UV into (1,1).
 */

import type { ImpostorMeta } from "./ImpostorMeta";
import type { TraditionalBillboardsCards } from "./TraditionalBillboardsMeta";

export type TradbbVec2 = readonly [number, number];
export type TradbbVec3 = readonly [number, number, number];
export type Vec4 = readonly [number, number, number, number];

export interface TraditionalBillboardsPermutation {
    readonly multiIterationParallax: boolean;
    readonly bumpOffsetParallax: boolean;
    readonly useSpriteVertexShader: boolean;
}

/** Maps the contract's `parallaxMode` enum to UE's two static switches. */
export function traditionalBillboardsPermutation(
    config: NonNullable<ImpostorMeta["traditionalBillboards"]>
): TraditionalBillboardsPermutation {
    return {
        multiIterationParallax: config.material.parallaxMode === "iterative",
        bumpOffsetParallax: config.material.parallaxMode === "single-sample",
        useSpriteVertexShader: config.material.useSpriteVertexShader
    };
}

export interface TraditionalBillboardsAtlasSampler {
    /** Linear RGB + linear DFAlpha at top-left v-down atlas UVs. */
    readonly baseColor: (ueUv: TradbbVec2) => Vec4;
    /** RGB encoded normal (0..1) + A depth at top-left v-down atlas UVs. */
    readonly normalDepth: (ueUv: TradbbVec2) => Vec4;
    /** Linear grey noise in [0,1] sampled at pixelPosition / 64 (UE V down). */
    readonly noise: (pixelPosition: TradbbVec2) => number;
}

export interface TraditionalBillboardsEvalInput {
    readonly meta: ImpostorMeta;
    readonly cards: TraditionalBillboardsCards;
    readonly permutation: TraditionalBillboardsPermutation;
    readonly vertexIndex: number;
    /** `modelWorldMatrix * instanceMatrix` in column-major order (16 floats). */
    readonly objectToWorld: readonly number[];
    /** Camera position in RTE world space. */
    readonly cameraWorld: TradbbVec3;
    /** Unit vector from object towards the shadow light, in RTE world space. */
    readonly shadowToLightWorld: TradbbVec3;
    readonly pixelPosition: TradbbVec2;
    /** `View.TemporalAAParams.x` (TemporalJitterIndex); 0 for non-temporal AA. */
    readonly temporalIndex: number;
    readonly shadowPass: boolean;
    readonly atlas: TraditionalBillboardsAtlasSampler;
}

export interface TraditionalBillboardsEvalResult {
    readonly topMask: number;
    readonly rayBounds: readonly [TradbbVec2, TradbbVec2];
    readonly rayDirection: TradbbVec3;
    readonly cosAZ: number;
    readonly cosPerp: number;
    readonly cosAlongZ: number;
    readonly backFaceMask: number;
    readonly wpoWorld: TradbbVec3;
    readonly finalWorld: TradbbVec3;
    readonly uvBase: TradbbVec2;
    readonly uvParallaxChoice: TradbbVec2;
    readonly uvFinal: TradbbVec2;
    readonly pomSteps: number;
    readonly pomStepSize: number;
    readonly parallaxMaskFinal: number;
    readonly virtualPlaneMask: number;
    readonly ditherPattern: number;
    readonly viewAngleDithering: number;
    readonly opacityMask: number;
    readonly normalWorld: TradbbVec3;
    readonly subsurfaceColor: TradbbVec3;
    readonly ditherSideExponent: number;
    readonly ditherTopExponent: number;
}

const POSITIVE_CLAMPED_POW_EPS = 2.980233e-8; // Common.ush:529 / BasePassPixelShader.usf:3588-3591
const DITHER_SCALE = 0.16665; // DitherTemporalAA / BasePassPixelShader.usf:6595
const LIGHT_ANCHOR_METRES = 1000; // UE SkyAtmosphereLightDirection * 100000 cm
const TEMPORAL_MODULUS = 5; // DitherTemporalAA Custom_3

/** UE HLSL `saturate`: min/max return the non-NaN operand, so saturate(NaN)=0. */
export function ueSaturate(x: number): number {
    return Number.isNaN(x) ? 0 : Math.min(Math.max(x, 0), 1);
}

/** UE HLSL `Normalize` of a float2; (0,0) has no direction and is treated as 0. */
export function ueNormalize2(x: number, y: number): TradbbVec2 {
    const len = Math.hypot(x, y);
    if (!(len > 1e-12)) return [0, 0];
    return [x / len, y / len];
}

export function normalize3(v: TradbbVec3): TradbbVec3 {
    const len = Math.hypot(v[0], v[1], v[2]);
    if (!(len > 1e-12)) return [0, 0, 0];
    return [v[0] / len, v[1] / len, v[2] / len];
}

export function dot3(a: TradbbVec3, b: TradbbVec3): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross3(a: TradbbVec3, b: TradbbVec3): TradbbVec3 {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/**
 * Single UV conversion shared by all four atlas lookups:
 * BaseColor, Normal, ScalarMaps/height and POM internal sampling.
 * UE's texture V points down with PNG row 0 at V=0 (`top-left-v-down`), so
 * raw UVs are passed through unchanged (the old `1 - v` flip was incorrect).
 */
export function ueUvToTextureUv(ueUv: TradbbVec2): TradbbVec2 {
    return [ueUv[0], ueUv[1]];
}

export function wrapRepeat(x: number): number {
    return x - Math.floor(x);
}

/** `AlphaOffset(Alpha,Offset)` — engine function dump :37-60. */
export function alphaOffset(alpha: number, offset: number): number {
    return ueSaturate((alpha - offset) / (1 - offset));
}

/** `PositiveClampedPow` — Common.ush:529, HLSL truth BasePassPixelShader.usf:3588-3591. */
export function positiveClampedPow(base: number, exponent: number): number {
    return base <= POSITIVE_CLAMPED_POW_EPS ? 0 : Math.pow(base, exponent);
}

/**
 * `DitherTemporalAA(AlphaThreshold=0, Random=1)` — engine function dump :29-103,
 * BasePassPixelShader.usf:6586-6597. `CustomExpression1` = Mod((uint)p.x + 2*(uint)p.y, 5).
 */
export function ditherTemporalAAPattern(
    pixelPosition: TradbbVec2,
    temporalIndex: number,
    noise: number
): number {
    const px = Math.trunc(Math.max(0, pixelPosition[0] + temporalIndex));
    const py = Math.trunc(Math.max(0, pixelPosition[1] + temporalIndex));
    const mod = (((px + 2 * py) % TEMPORAL_MODULUS) + TEMPORAL_MODULUS) % TEMPORAL_MODULUS;
    return 0.5 + (mod + noise) * DITHER_SCALE - 0.5;
}

/** UE TAA/TSR jitter index state machine (`SceneVisibility.cpp:5295-5383`, `5503-5504`). */
export function advanceTemporalJitterIndex(
    index: number,
    sequenceLength: number,
    cameraCut: boolean
): number {
    if (sequenceLength <= 1 || cameraCut) return 0;
    const next = index + 1;
    return next >= sequenceLength ? 0 : next;
}

/**
 * `CustomExpression0("Parallax Only Mapping")` verbatim from
 * `MIP_True/BasePassPixelShader.usf:6213-6262`. `heightSample` uses the shared
 * UE->texture UV conversion inside `ueUvToTextureUv`.
 */
export function parallaxOnlyMapping(
    uv: TradbbVec2,
    maxSteps: number,
    stepsize: number,
    uvDist: TradbbVec2,
    heightSample: (ueUv: TradbbVec2) => number,
    minMax: readonly [TradbbVec2, TradbbVec2]
): Vec4 {
    let rayheight = 1;
    let oldray = 1;
    let offset: TradbbVec2 = [0, 0];
    let oldtex = 1;
    const [minUv, maxUv] = minMax;
    const iMax = Math.floor(maxSteps + 2);
    for (let i = 0; i < iMax; i++) {
        const curUV: TradbbVec2 = [uv[0] + offset[0], uv[1] + offset[1]];
        let texatray = heightSample(curUV);
        if (
            curUV[0] < minUv[0] ||
            curUV[1] < minUv[1] ||
            curUV[0] > maxUv[0] ||
            curUV[1] > maxUv[1]
        ) {
            texatray = -1000000;
        }
        if (rayheight < texatray) {
            let xintersect = oldray - oldtex + (texatray - rayheight);
            xintersect = (texatray - rayheight) / xintersect;
            const yintersect = oldray * xintersect + rayheight * (1 - xintersect);
            offset = [offset[0] - xintersect * uvDist[0], offset[1] - xintersect * uvDist[1]];
            return [offset[0], offset[1], yintersect, 1];
        }
        oldray = rayheight;
        rayheight -= stepsize;
        offset = [offset[0] + uvDist[0], offset[1] + uvDist[1]];
        oldtex = texatray;
    }
    return [0, 0, 0, 0];
}

/** `BumpOffset_advanced` engine function dump :35-50. */
export function bumpOffsetAdvanced(
    heightTexture: number,
    textureCoordinates: TradbbVec2,
    referencePlane: number,
    heightRatioInput: number,
    cameraVectorTS: TradbbVec2
): TradbbVec2 {
    const distortion = heightRatioInput * (heightTexture - referencePlane);
    return [
        textureCoordinates[0] + cameraVectorTS[0] * distortion,
        textureCoordinates[1] + cameraVectorTS[1] * distortion
    ];
}

function column(m: readonly number[], c: number): TradbbVec3 {
    return [m[c * 4], m[c * 4 + 1], m[c * 4 + 2]];
}

function transformPoint(m: readonly number[], p: TradbbVec3): TradbbVec3 {
    const c0 = column(m, 0);
    const c1 = column(m, 1);
    const c2 = column(m, 2);
    const c3 = column(m, 3);
    return [
        c0[0] * p[0] + c1[0] * p[1] + c2[0] * p[2] + c3[0],
        c0[1] * p[0] + c1[1] * p[1] + c2[1] * p[2] + c3[1],
        c0[2] * p[0] + c1[2] * p[1] + c2[2] * p[2] + c3[2]
    ];
}

/** Evaluates one vertex of one card through the full UE 5.9 material graph. */
export function evaluateTraditionalBillboards(
    input: TraditionalBillboardsEvalInput
): TraditionalBillboardsEvalResult {
    const cfg = input.meta.traditionalBillboards;
    if (!cfg) throw new Error("traditionalBillboards config is missing");
    const m = cfg.material;
    const card = input.cards;
    const vi = input.vertexIndex;

    // ---- Instance basis (column-major objectToWorld) ----
    const c0 = column(input.objectToWorld, 0);
    const c1 = column(input.objectToWorld, 1);
    const c2 = column(input.objectToWorld, 2);
    const objectLinear: readonly [TradbbVec3, TradbbVec3, TradbbVec3] = [c0, c1, c2];
    const objectToLocal = inverse3x3(objectLinear);
    const normalMat = transpose3x3(inverse3x3(objectLinear));
    const mul3 = (
        cols: readonly [TradbbVec3, TradbbVec3, TradbbVec3],
        v: TradbbVec3
    ): TradbbVec3 => [
        cols[0][0] * v[0] + cols[1][0] * v[1] + cols[2][0] * v[2],
        cols[0][1] * v[0] + cols[1][1] * v[1] + cols[2][1] * v[2],
        cols[0][2] * v[0] + cols[1][2] * v[1] + cols[2][2] * v[2]
    ];

    const vertexLocal: TradbbVec3 = [...card.position[vi]];
    const vertexWorld = transformPoint(input.objectToWorld, vertexLocal);
    const normalLocalRaw = normalize3(card.normal[vi]);
    const tangentLocalRaw = normalize3(card.tangentX[vi]);
    const flipSign = card.flipTangentY[vi] ? -1 : 1;
    // VertexNormalWS uses the inverse-transpose (so the top card's +Z normal
    // follows the instance's local +Z axis under rotation/tilt/scale); the
    // tangent direction transforms by the forward linear map.
    const N_world = normalize3(mul3(normalMat, normalLocalRaw));
    const T_world = normalize3(mul3(objectLinear, tangentLocalRaw));
    const bRaw = cross3(N_world, T_world);
    const B_world: TradbbVec3 = [bRaw[0] * flipSign, bRaw[1] * flipSign, bRaw[2] * flipSign];

    const uv0: TradbbVec2 = [...card.uv0[vi]];
    // TopMask = saturate(floor(0.99 * UV0.r)) — BasePassPixelShader.usf:6510-6513.
    const topMask = ueSaturate(Math.floor(uv0[0] * 0.99000001));
    const referencePlane = topMask > 0.5 ? m.referencePlaneTop : m.referencePlaneSides;
    const instanceXScale = Math.hypot(c0[0], c0[1], c0[2]);
    const scaledSize = input.meta.pivot.scaledSize;

    // Internal__ImpostorInfo: BillboardCenter = ObjectOriginWorld +
    // ObjectScale.X * RotateLocalToWorld(PivotOffset) == objectToWorld * PivotOffset.
    const centerWorld = transformPoint(input.objectToWorld, [...input.meta.pivot.offsetVector]);
    const shadowToLightWorld = normalize3(input.shadowToLightWorld);
    const cameraWorld = input.cameraWorld;
    const lightPointWorld: TradbbVec3 = [
        centerWorld[0] + shadowToLightWorld[0] * LIGHT_ANCHOR_METRES,
        centerWorld[1] + shadowToLightWorld[1] * LIGHT_ANCHOR_METRES,
        centerWorld[2] + shadowToLightWorld[2] * LIGHT_ANCHOR_METRES
    ];
    const rayOriginVertexWorld = input.shadowPass ? lightPointWorld : cameraWorld;
    const rayDirectionVertex = normalize3(
        input.shadowPass
            ? shadowToLightWorld
            : [
                  cameraWorld[0] - centerWorld[0],
                  cameraWorld[1] - centerWorld[1],
                  cameraWorld[2] - centerWorld[2]
              ]
    );

    // VertexInterpolator0/1/2 — BasePassVertexShader.usf:5379-5436.
    const rayLocalVertex = mul3(objectToLocal, rayDirectionVertex);
    const nLocalRecovered = mul3(objectToLocal, N_world);
    const nRG = ueNormalize2(nLocalRecovered[0], nLocalRecovered[1]);
    const rRG = ueNormalize2(rayLocalVertex[0], rayLocalVertex[1]);
    const rLocalNormalized = normalize3(rayLocalVertex);
    const cosAZRaw = ueSaturate(nRG[0] * rRG[0] + nRG[1] * rRG[1]);
    const cosAlongZRaw = ueSaturate(rLocalNormalized[2]);
    const cosPerpRaw = Math.sqrt(Math.max(1 - cosAlongZRaw * cosAlongZRaw, 0));
    const cosAZ = alphaOffset(cosAZRaw, m.backfaceSideThreshold);
    const cosPerp = alphaOffset(cosPerpRaw, m.backfaceTopThreshold);
    const cosAlongZ = alphaOffset(cosAlongZRaw, m.backfaceTopThreshold);

    let wpoWorld: TradbbVec3;
    let finalWorld: TradbbVec3;
    let backFaceMask = 0;
    if (m.useSpriteVertexShader) {
        // SpriteVS/BasePassVertexShader.usf:5591-5632.
        const nDotR = ueSaturate(dot3(N_world, rayDirectionVertex));
        const sortBiasFactor = (1 - nDotR) * m.backfacingQuadBias;
        const sortBias: TradbbVec3 = [
            rayDirectionVertex[0] * sortBiasFactor,
            rayDirectionVertex[1] * sortBiasFactor,
            rayDirectionVertex[2] * sortBiasFactor
        ];
        const spriteCenter: TradbbVec3 = [
            centerWorld[0] - sortBias[0],
            centerWorld[1] - sortBias[1],
            centerWorld[2] - sortBias[2]
        ];
        const rayOrigin = input.shadowPass ? lightPointWorld : cameraWorld;
        const V = normalize3([
            rayOrigin[0] - spriteCenter[0],
            rayOrigin[1] - spriteCenter[1],
            rayOrigin[2] - spriteCenter[2]
        ]);
        const X = normalize3(cross3(V, [0, 0, 1]));
        const Y = normalize3(cross3(V, X));
        const uv01: TradbbVec2 = [wrapRepeat(uv0[0] * 3), wrapRepeat(uv0[1] * 3)];
        const size = scaledSize * instanceXScale * (1 + m.spriteExpansion);
        const quad: TradbbVec3 = [
            spriteCenter[0] + X[0] * (uv01[0] - 0.5) * size + Y[0] * (uv01[1] - 0.5) * size,
            spriteCenter[1] + X[1] * (uv01[0] - 0.5) * size + Y[1] * (uv01[1] - 0.5) * size,
            spriteCenter[2] + X[2] * (uv01[0] - 0.5) * size + Y[2] * (uv01[1] - 0.5) * size
        ];
        wpoWorld = [quad[0] - vertexWorld[0], quad[1] - vertexWorld[1], quad[2] - vertexWorld[2]];
        finalWorld = quad;
    } else {
        // MIP_True/BasePassVertexShader.usf:5672-5722 (WPO raw at 5541-5635).
        const sideTerm = cosAZRaw - m.backfaceSideThreshold;
        const topSideTerm = cosPerpRaw - m.backfaceTopThreshold;
        const topTerm = cosAlongZRaw - m.backfaceTopThreshold;
        backFaceMask = ueSaturate(
            Math.ceil(Math.min(sideTerm, topSideTerm) * (1 - topMask) + topTerm * topMask)
        );
        const frontVisibility = 1 - backFaceMask;
        const refOffsetFactor = (referencePlane - 0.5) * scaledSize * instanceXScale;
        const referencePlaneOffset: TradbbVec3 = [
            N_world[0] * refOffsetFactor,
            N_world[1] * refOffsetFactor,
            N_world[2] * refOffsetFactor
        ];
        const biasDot = ueSaturate(dot3(N_world, rayDirectionVertex));
        const biasFactor = (1 - biasDot) * m.backfacingQuadBias;
        const sortBias: TradbbVec3 = [
            rayDirectionVertex[0] * biasFactor,
            rayDirectionVertex[1] * biasFactor,
            rayDirectionVertex[2] * biasFactor
        ];
        wpoWorld = [
            -vertexWorld[0] * frontVisibility + referencePlaneOffset[0] - sortBias[0],
            -vertexWorld[1] * frontVisibility + referencePlaneOffset[1] - sortBias[1],
            -vertexWorld[2] * frontVisibility + referencePlaneOffset[2] - sortBias[2]
        ];
        finalWorld = [
            vertexWorld[0] * backFaceMask + referencePlaneOffset[0] - sortBias[0],
            vertexWorld[1] * backFaceMask + referencePlaneOffset[1] - sortBias[1],
            vertexWorld[2] * backFaceMask + referencePlaneOffset[2] - sortBias[2]
        ];
    }

    // ---- Fragment stage ----
    const rayOriginPixelWorld = input.shadowPass ? lightPointWorld : cameraWorld;
    const rayDirection = normalize3([
        rayOriginPixelWorld[0] - finalWorld[0],
        rayOriginPixelWorld[1] - finalWorld[1],
        rayOriginPixelWorld[2] - finalWorld[2]
    ]);
    const rayTS: TradbbVec3 = [
        dot3(T_world, rayDirection),
        dot3(B_world, rayDirection),
        dot3(N_world, rayDirection)
    ];
    // MIP_True/BasePassPixelShader.usf:6507-6509.
    const rayUv = [-rayTS[0] / rayTS[2], -rayTS[1] / rayTS[2]];
    const heightRatio = m.enableParallax > 0 ? 1 / (3 * m.enableParallax) : 0;
    const uvInitial: TradbbVec2 = [rayUv[0] * heightRatio, rayUv[1] * heightRatio]; // Local61
    const refTerm = -(1 - referencePlane); // Local68
    const local69: TradbbVec2 = [uvInitial[0] * refTerm, uvInitial[1] * refTerm];
    const uvPomStart: TradbbVec2 = [uv0[0] + local69[0], uv0[1] + local69[1]]; // Local70

    // Ray Bounds = float4(floor(uv0*3)/3, ceil(uv0*3)/3) — BasePassPixelShader.usf:6491-6495.
    const rayBounds: readonly [TradbbVec2, TradbbVec2] = [
        [Math.floor(uv0[0] * 3) / 3, Math.floor(uv0[1] * 3) / 3],
        [Math.ceil(uv0[0] * 3) / 3, Math.ceil(uv0[1] * 3) / 3]
    ];
    // Local72-Local77 (BasePassPixelShader.usf:6519-6526): lerp(MaxSteps, 8.0,
    // saturate(abs(dot(ray, cardNormalWS)))). The 8.0 is a compiled HLSL
    // literal (Internal__POM_Impostor.uasset.txt:82-87, Min Steps default 8 at
    // :120-126), NOT backfacingQuadBias (the 0.08 m vertex sort bias).
    const pomStepsFloat =
        m.maxSteps + (8 - m.maxSteps) * ueSaturate(Math.abs(dot3(rayDirection, N_world))); // Local75
    const pomSteps = Math.floor(pomStepsFloat); // Local76
    const stepsize = 1 / pomStepsFloat; // Local77
    const uvDist: TradbbVec2 = [uvInitial[0] * stepsize, uvInitial[1] * stepsize]; // Local78
    const heightSample = (ueUv: TradbbVec2): number => {
        const texUv = ueUvToTextureUv(ueUv);
        return input.atlas.normalDepth(texUv)[3];
    };
    const pom = input.permutation.multiIterationParallax
        ? parallaxOnlyMapping(uvPomStart, pomSteps, stepsize, uvDist, heightSample, rayBounds)
        : ([0, 0, 0, 0] as Vec4);
    const pomUvs: TradbbVec2 = [uvPomStart[0] + pom[0], uvPomStart[1] + pom[1]]; // Local82

    let uvParallaxChoice: TradbbVec2;
    if (m.useSpriteVertexShader) {
        // SpriteVS/BasePassPixelShader.usf:6376-6425 (virtual plane intersection).
        const planeXAxis: TradbbVec3 = [-T_world[0], -T_world[1], -T_world[2]]; // -TangentBasis.X
        const planeNormal = N_world;
        const refOffset = (referencePlane - 0.5) * scaledSize * instanceXScale;
        const referencePlanePoint: TradbbVec3 = [
            centerWorld[0] + planeNormal[0] * refOffset,
            centerWorld[1] + planeNormal[1] * refOffset,
            centerWorld[2] + planeNormal[2] * refOffset
        ];
        const vpRayOrigin = input.shadowPass ? lightPointWorld : cameraWorld;
        const o: TradbbVec3 = [
            vpRayOrigin[0] - referencePlanePoint[0],
            vpRayOrigin[1] - referencePlanePoint[1],
            vpRayOrigin[2] - referencePlanePoint[2]
        ];
        const d: TradbbVec3 = [
            finalWorld[0] - vpRayOrigin[0],
            finalWorld[1] - vpRayOrigin[1],
            finalWorld[2] - vpRayOrigin[2]
        ];
        const denom = dot3(planeNormal, d);
        const validDir = Math.abs(denom) > 1e-5;
        const t = -dot3(planeNormal, o) / (validDir ? denom : 1);
        const valid = validDir && t > 1e-5;
        const pPlane: TradbbVec3 = [t * d[0] + o[0], t * d[1] + o[1], t * d[2] + o[2]];
        const uvScale = scaledSize * instanceXScale;
        const uvPlane: TradbbVec2 = [
            dot3(planeXAxis, pPlane) / uvScale + 0.5,
            dot3(B_world, pPlane) / uvScale + 0.5
        ];
        const cell: TradbbVec2 = [Math.floor(uv0[0] * 3) / 3, Math.floor(uv0[1] * 3) / 3];
        uvParallaxChoice = valid
            ? [(1 - uvPlane[0]) / 3 + cell[0], uvPlane[1] / 3 + cell[1]]
            : [0, 0];
    } else if (input.permutation.multiIterationParallax) {
        // MIP_True/BasePassPixelShader.usf:6531: shadow replace -> uv0
        uvParallaxChoice = input.shadowPass ? uv0 : pomUvs;
    } else if (input.permutation.bumpOffsetParallax) {
        // BumpOffset_advanced with HeightTexture = NormalTex.A(uv0),
        // ReferencePlane = decl40, HeightRatioInput = 1/(EnableParallax*3),
        // CameraVectorTS = mul((float3x3)TTW, Parameters.CameraVector)
        // (BumpOffset/BasePassPixelShader.usf:6165-6177).
        const cameraVector = normalize3([
            cameraWorld[0] - finalWorld[0],
            cameraWorld[1] - finalWorld[1],
            cameraWorld[2] - finalWorld[2]
        ]);
        const cameraVectorTS: TradbbVec2 = [
            dot3(T_world, cameraVector),
            dot3(B_world, cameraVector)
        ];
        const height0 = ueUvToTextureUv(uv0);
        const heightTexture = input.atlas.normalDepth(height0)[3];
        const bumpUvs = bumpOffsetAdvanced(
            heightTexture,
            uv0,
            referencePlane,
            heightRatio,
            cameraVectorTS
        );
        uvParallaxChoice = input.shadowPass ? uv0 : bumpUvs;
    } else {
        uvParallaxChoice = uv0;
    }

    // UVs Final (MIP_True:6532-6534 clamps; NoParallax:6159 passes uv0 through).
    const clampToFrame =
        input.permutation.multiIterationParallax || input.permutation.bumpOffsetParallax;
    const uvFinal: TradbbVec2 = clampToFrame
        ? [
              Math.max(Math.min(uvParallaxChoice[0], rayBounds[1][0]), rayBounds[0][0]),
              Math.max(Math.min(uvParallaxChoice[1], rayBounds[1][1]), rayBounds[0][1])
          ]
        : [...uvParallaxChoice];

    const baseColor = input.atlas.baseColor(ueUvToTextureUv(uvFinal));
    const normalSample = input.atlas.normalDepth(ueUvToTextureUv(uvFinal));
    const normalObject: TradbbVec3 = [
        (normalSample[0] - 0.5) * 2,
        (normalSample[1] - 0.5) * 2,
        (normalSample[2] - 0.5) * 2
    ];
    // No negation, no TwoSidedSign (M_Billboard.bTangentSpaceNormal=False,
    // MIP_True/BasePassPixelShader.usf:6537-6542).
    const normalWorld = normalize3(mul3(normalMat, normalObject));

    // ViewAngleDithering — MIP_True/BasePassPixelShader.usf:6586-6608.
    const noise = input.atlas.noise(input.pixelPosition);
    const ditherPattern = ditherTemporalAAPattern(input.pixelPosition, input.temporalIndex, noise);
    const ditherSideExponent = m.ditherSideExponent * (1 - ditherPattern);
    const ditherTopExponent = m.ditherTopExponent * (1 - ditherPattern);
    const powAZ = positiveClampedPow(cosAZ, ditherSideExponent);
    const powPerp = positiveClampedPow(cosPerp, ditherTopExponent);
    const powAlongZ = positiveClampedPow(cosAlongZ, ditherTopExponent);
    const angleTerm = topMask > 0.5 ? powAlongZ : Math.min(powAZ, powPerp);
    const shadowExponent = input.shadowPass ? m.shadowDithering : 1;
    const viewAngleDithering = positiveClampedPow(angleTerm, shadowExponent);

    const parallaxMaskFinal =
        input.shadowPass || !input.permutation.multiIterationParallax ? 1 : pom[3];
    let virtualPlaneMask = 1;
    if (m.useSpriteVertexShader) {
        const rayOriginWorld = input.shadowPass ? lightPointWorld : cameraWorld;
        const dotVal = dot3(rayDirectionVertex, [
            rayOriginWorld[0] - centerWorld[0],
            rayOriginWorld[1] - centerWorld[1],
            rayOriginWorld[2] - centerWorld[2]
        ]);
        virtualPlaneMask = ueSaturate(Math.ceil(dotVal));
    }
    const opacityMask =
        Math.round(baseColor[3]) * viewAngleDithering * parallaxMaskFinal * virtualPlaneMask +
        m.maskOffset;

    // Subsurface = BaseColor.rgb * SubsurfaceColor.rgb * SubsurfaceColor.a *
    // saturate((1 - BaseColor.a - ScatterMaskMin) / ScatterMaskLength).
    const scatterMask = 1 - baseColor[3];
    const scatterSat = ueSaturate((scatterMask - m.scatterMaskMin) / m.scatterMaskLength);
    const sssGain = m.subsurfaceColor[3] * scatterSat;
    const subsurfaceColor: TradbbVec3 = [
        baseColor[0] * m.subsurfaceColor[0] * sssGain,
        baseColor[1] * m.subsurfaceColor[1] * sssGain,
        baseColor[2] * m.subsurfaceColor[2] * sssGain
    ];

    return {
        topMask,
        rayBounds,
        rayDirection,
        cosAZ,
        cosPerp,
        cosAlongZ,
        backFaceMask: backFaceMask,
        wpoWorld,
        finalWorld,
        uvBase: uv0,
        uvParallaxChoice,
        uvFinal,
        pomSteps,
        pomStepSize: stepsize,
        parallaxMaskFinal,
        virtualPlaneMask,
        ditherPattern,
        viewAngleDithering,
        opacityMask,
        normalWorld,
        subsurfaceColor,
        ditherSideExponent,
        ditherTopExponent
    };
}

function transpose3x3(
    cols: readonly [TradbbVec3, TradbbVec3, TradbbVec3]
): readonly [TradbbVec3, TradbbVec3, TradbbVec3] {
    return [
        [cols[0][0], cols[1][0], cols[2][0]],
        [cols[0][1], cols[1][1], cols[2][1]],
        [cols[0][2], cols[1][2], cols[2][2]]
    ];
}

/** Exact inverse of a 3x3 matrix given as columns (returns columns). */
function inverse3x3(
    cols: readonly [TradbbVec3, TradbbVec3, TradbbVec3]
): readonly [TradbbVec3, TradbbVec3, TradbbVec3] {
    const a = cols[0][0];
    const b = cols[1][0];
    const c = cols[2][0];
    const d = cols[0][1];
    const e = cols[1][1];
    const f = cols[2][1];
    const g = cols[0][2];
    const h = cols[1][2];
    const i = cols[2][2];
    const A = e * i - f * h;
    const B = -(d * i - f * g);
    const C = d * h - e * g;
    const D = -(b * i - c * h);
    const E = a * i - c * g;
    const F = -(a * h - b * g);
    const G = b * f - c * e;
    const H = -(a * f - c * d);
    const I = a * e - b * d;
    const det = a * A + b * B + c * C;
    if (Math.abs(det) < 1e-12) return cols;
    const inv = 1 / det;
    // adj = cofactor^T, so inverse columns are (A,B,C), (D,E,F), (G,H,I) / det.
    return [
        [A * inv, B * inv, C * inv],
        [D * inv, E * inv, F * inv],
        [G * inv, H * inv, I * inv]
    ];
}
