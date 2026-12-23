/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Pure CPU twin of the UE 5.9 ImpostorBaker `M_Impostor` material chain.
 *
 * Every formula carries its UE anchor (material function + expression name, or
 * MaterialTemplate.ush line). Keeping the arithmetic in plain TypeScript lets
 * karma verify the exact numeric closure before the TSL transcription is run
 * on a GPU, and lets the runtime and C++ CPU baker share one reference.
 *
 * Units: metres (UE centimetres divided by 100).
 */

import type { ImpostorType } from "./ImpostorMeta";

export type ImpostorVec2 = readonly [number, number];
export type ImpostorVec3 = readonly [number, number, number];

export interface FrameBasis {
    readonly X: ImpostorVec3;
    readonly Y: ImpostorVec3;
    /** UE `ImposterFrameTransform_Setup` Z (`Z_rt = frameDirection`, object -> camera). */
    readonly Z: ImpostorVec3;
}

export interface FrameSelection {
    readonly frameIdxR: readonly [number, number];
    readonly frameIdxG: readonly [number, number];
    readonly frameIdxB: readonly [number, number];
    readonly weights: ImpostorVec3;
    readonly triWeights: ImpostorVec3;
    readonly octScaled: ImpostorVec2;
}

export function vec3Normalize(v: ImpostorVec3): ImpostorVec3 {
    const len = Math.hypot(v[0], v[1], v[2]);
    return len > 0 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 0];
}

export function vec3Cross(a: ImpostorVec3, b: ImpostorVec3): ImpostorVec3 {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function vec3Dot(a: ImpostorVec3, b: ImpostorVec3): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function vec3Distance(a: ImpostorVec3, b: ImpostorVec3): number {
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function saturate(x: number): number {
    return Math.min(1, Math.max(0, x));
}

/**
 * `Internal/UnitVectorToHemiOctahedra` `Custom_0` verbatim:
 * `N.xy /= dot(1, abs(N)); return float2(N.x + N.y, N.x - N.y);`
 * Caller clamps `N.z` with `max(N.z, 0.001)` (`ImpostorGridToVector.Max_5`).
 */
export function unitVectorToHemiOctahedra(direction: ImpostorVec3): ImpostorVec2 {
    const clamped = vec3Normalize([direction[0], direction[1], Math.max(direction[2], 0.001)]);
    const denom = Math.abs(clamped[0]) + Math.abs(clamped[1]) + Math.abs(clamped[2]);
    const nx = denom > 0 ? clamped[0] / denom : 0;
    const ny = denom > 0 ? clamped[1] / denom : 0;
    return [nx + ny, nx - ny];
}

/**
 * `Internal/HemiOctahedronToUnitVector` `Custom_0` verbatim:
 * `Oct = float2(Oct.x + Oct.y, Oct.x - Oct.y) * 0.5;`
 * `float3 N = float3(Oct, 1 - dot(1, abs(Oct))); return normalize(N);`
 */
export function hemiOctahedronToUnitVector(oct: ImpostorVec2): ImpostorVec3 {
    const x = (oct[0] + oct[1]) * 0.5;
    const y = (oct[0] - oct[1]) * 0.5;
    return vec3Normalize([x, y, 1 - (Math.abs(x) + Math.abs(y))]);
}

/**
 * Engine `UnitVectorToOctahedron` (used by `Internal/ImpostorGridToVector`
 * when `UpperHemisphereOnlyImpostor=False`): project onto the |x|+|y|+|z|=1
 * octahedron, folding the lower hemisphere around the diamond
 * (`BPVectorFunctions.OctahedronToVector` inverse).
 */
export function unitVectorToOctahedron(direction: ImpostorVec3): ImpostorVec2 {
    const n = vec3Normalize(direction);
    const l1 = Math.abs(n[0]) + Math.abs(n[1]) + Math.abs(n[2]);
    if (l1 <= 0) return [0, 0];
    const ox = n[0] / l1;
    const oy = n[1] / l1;
    if (n[2] >= 0) return [ox, oy];
    const sx = ox >= 0 ? 1 : -1;
    const sy = oy >= 0 ? 1 : -1;
    return [sx * (1 - Math.abs(oy)), sy * (1 - Math.abs(ox))];
}

/**
 * `BP__Libraries__BPVectorFunctions::OctahedronToVector` (`bake-pipeline.md` A2):
 * `z = 1 - (|ox| + |oy|)`; if `z >= 0`, `N = normalize((ox, oy, z))`;
 * else `N = normalize((sx*(1-|oy|), sy*(1-|ox|), z))`.
 */
export function octahedronToVector(oct: ImpostorVec2): ImpostorVec3 {
    const z = 1 - (Math.abs(oct[0]) + Math.abs(oct[1]));
    if (z >= 0) {
        return vec3Normalize([oct[0], oct[1], z]);
    }
    const sx = oct[0] >= 0 ? 1 : -1;
    const sy = oct[1] >= 0 ? 1 : -1;
    return vec3Normalize([sx * (1 - Math.abs(oct[1])), sy * (1 - Math.abs(oct[0])), z]);
}

/**
 * Frame direction from atlas cell `(u, v)` (`bake-pipeline.md` A2):
 * `0to1 = (x/(N-1), y/(N-1))`, `h = 2*0to1 - 1`, then layout decode.
 */
export function frameGridToDirection(
    u: number,
    v: number,
    framesXY: number,
    impostorType: ImpostorType
): ImpostorVec3 {
    const h: ImpostorVec2 = [2 * u - 1, 2 * v - 1];
    return impostorType === "upper-hemisphere"
        ? hemiOctahedronToUnitVector(h)
        : octahedronToVector(h);
}

/** Direction -> atlas cell `0to1` (inverse of {@link frameGridToDirection}). */
export function directionToFrameGrid(
    direction: ImpostorVec3,
    impostorType: ImpostorType
): ImpostorVec2 {
    const h =
        impostorType === "upper-hemisphere"
            ? unitVectorToHemiOctahedra(direction)
            : unitVectorToOctahedron(direction);
    return [(h[0] + 1) * 0.5, (h[1] + 1) * 0.5];
}

/**
 * `Internal/ImposterFrameTransform_Setup` + `ImposterFrameTransform`:
 * `oct2 = (frameIdx/(FramesXY-1) - 0.5)*2`;
 * `Z = HemiOctahedronToUnitVector(oct2)` (or engine OctahedronToUnitVector);
 * `X = normalize(float3(Z.y, -Z.x, 0))`; `Y = normalize(cross(Z, X))`.
 * Pole fallback from C++ §5.3 `frameBasis.poleFallback`.
 */
export function imposterFrameTransformSetup(
    frameIdx: readonly [number, number],
    framesXY: number,
    impostorType: ImpostorType
): FrameBasis {
    const denom = Math.max(1, framesXY - 1);
    // `oct2` is already `h = 2 * 0to1 - 1` (UE ImposterFrameTransform_Setup);
    // HemiOctahedronToUnitVector / OctahedronToVector consume h directly.
    const oct2: ImpostorVec2 = [(frameIdx[0] / denom - 0.5) * 2, (frameIdx[1] / denom - 0.5) * 2];
    const Z =
        impostorType === "upper-hemisphere"
            ? hemiOctahedronToUnitVector(oct2)
            : octahedronToVector(oct2);
    let X: ImpostorVec3 = vec3Normalize([Z[1], -Z[0], 0]);
    if (Math.hypot(X[0], X[1], X[2]) < 1e-8) {
        X = [0, 1, 0];
    }
    const Y = vec3Normalize(vec3Cross(Z, X));
    return { X, Y, Z };
}

/**
 * `Internal/Impostor_UVs_and_WPO` (`ConstantBiasScale_4`, `Multiply_66`,
 * `Floor_0`/`Floor_5`) + `Internal/TriangleInterpolator` (`Min_19`, `Abs_13`,
 * `Min_18`, `Saturate_0`) + `LinearInterpolate_6`/`Add_30`/`Add_31`.
 */
export function selectImpostorFrames(
    viewDirection: ImpostorVec3,
    framesXY: number,
    impostorType: ImpostorType
): FrameSelection {
    // ImpostorGridToVector.Max_5: max(N.z, 0.001) for hemisphere.
    const h = directionToFrameGrid(viewDirection, impostorType);
    const octUV: ImpostorVec2 = [saturate((h[0] + 1) * 0.5), saturate((h[1] + 1) * 0.5)];
    const octScaled: ImpostorVec2 = [octUV[0] * (framesXY - 1), octUV[1] * (framesXY - 1)];
    const frameIdxR: readonly [number, number] = [
        Math.floor(octScaled[0]),
        Math.floor(octScaled[1])
    ];
    const f: ImpostorVec2 = [octScaled[0] - frameIdxR[0], octScaled[1] - frameIdxR[1]];
    // TriangleInterpolator: (min(1-fx,1-fy), abs(fx-fy), min(fx,fy))
    const triWeights: ImpostorVec3 = [
        Math.min(1 - f[0], 1 - f[1]),
        Math.abs(f[0] - f[1]),
        Math.min(f[0], f[1])
    ];
    // Saturate_0: saturate(ceil(dot(fract(UV), float2(1,-1))))
    const triMask = saturate(Math.ceil(f[0] - f[1]));
    const frameIdxG: readonly [number, number] =
        triMask > 0 ? [frameIdxR[0] + 1, frameIdxR[1]] : [frameIdxR[0], frameIdxR[1] + 1];
    const frameIdxB: readonly [number, number] = [frameIdxR[0] + 1, frameIdxR[1] + 1];
    return {
        frameIdxR,
        frameIdxG,
        frameIdxB,
        weights: triWeights,
        triWeights,
        octScaled
    };
}

/**
 * `Internal/VirtualPlaneCoordinates_Imposter` (`Multiply_4`, `Divide_1`,
 * `Add_0`, `If_1` threshold 1e-5, `Divide_2`, `Add_1` +0.5).
 * `rayOriginLocal` is relative to the plane centre; `rayDirLocal` is
 * `-RayDir_Perspective` ("To Plane Local"); `uvScale` = `ScaledSize` (`2R`).
 * Returns the in-frame panel UV (before adding the atlas cell offset).
 */
export function virtualPlaneCoordinates(
    basis: FrameBasis,
    rayOriginLocal: ImpostorVec3,
    rayDirLocal: ImpostorVec3,
    uvScale: number
): ImpostorVec2 {
    const denom = vec3Dot(basis.Z, rayDirLocal);
    if (Math.abs(denom) < 1e-8) return [0, 0];
    const t = -vec3Dot(basis.Z, rayOriginLocal) / denom;
    if (t <= 1e-5) return [0, 0];
    const pPlane: ImpostorVec3 = [
        t * rayDirLocal[0] + rayOriginLocal[0],
        t * rayDirLocal[1] + rayOriginLocal[1],
        t * rayDirLocal[2] + rayOriginLocal[2]
    ];
    return [vec3Dot(basis.X, pPlane) / uvScale + 0.5, vec3Dot(basis.Y, pPlane) / uvScale + 0.5];
}

/**
 * `Internal/Impostor_Find_Intersection` single-sample path (`Subtract_0`,
 * `Divide_0`, `Multiply_1`, `Add_0`) with per-frame `RayDir Plane` from
 * `Impostor_UVs_and_WPO` (`ImposterFrameTransform` Call_37):
 * `uvFinal = uv0 + (d - 0.5) * (dot(dLocal, X_i), dot(dLocal, Y_i)) / FramesXY`.
 * `d` is our atlas depth channel (`0 = near camera, 1 = far`), so
 * `(d - 0.5) == (0.5 - d_ue)` in the UE dump.
 */
export function singleSampleParallax(
    uv0: ImpostorVec2,
    depth: number,
    basis: FrameBasis,
    rayDirLocal: ImpostorVec3,
    framesXY: number
): ImpostorVec2 {
    const k = (depth - 0.5) / framesXY;
    const rx = vec3Dot(rayDirLocal, basis.X);
    const ry = vec3Dot(rayDirLocal, basis.Y);
    return [uv0[0] + k * rx, uv0[1] + k * ry];
}

/**
 * `Internal/Impostor_UVs_and_WPO` Accurate PDO reconstruction (`Frac_7/8/10`,
 * `OneMinus_4/5/6`, `AppendVector_4`, `Subtract_7`, `Multiply_25/32`,
 * `Add_8/15`): `localP = (vec3(uvFrame, d) - 0.5)` in basis `(X_i, Y_i, -Z_i)`
 * times `ScaledSize` plus pivot, which equals the C++ §5.3 capture point
 * `X_bake*(2u-1)*R + Y_bake*(2v-1)*R + Z_bake*(2d-1)*R` (`ScaledSize=2R`).
 */
export function reconstructObjectPoint(
    basis: FrameBasis,
    uvFrame: ImpostorVec2,
    depth: number,
    scaledSize: number,
    offsetVector: ImpostorVec3
): ImpostorVec3 {
    // Transform3x3Matrix(localP; BasisX=X_i, BasisY=Y_i, BasisZ=-Z_i)
    const x = (uvFrame[0] - 0.5) * scaledSize;
    const y = (uvFrame[1] - 0.5) * scaledSize;
    const z = (depth - 0.5) * scaledSize;
    return [
        offsetVector[0] + basis.X[0] * x + basis.Y[0] * y - basis.Z[0] * z,
        offsetVector[1] + basis.X[1] * x + basis.Y[1] * y - basis.Z[1] * z,
        offsetVector[2] + basis.X[2] * x + basis.Y[2] * y - basis.Z[2] * z
    ];
}

/**
 * `Internal/Impostor_UVs_and_WPO.Accurate PDO`:
 * `FrameBlendWeights(Distance_4..6, BlendWeights)`
 * where `Distance_4` has `A = Add_8` (reconstructed world point) and
 * `B = WorldPosition_2` (`WPT_Default` = pixel's own post-WPO world position),
 * times `abs(dot(normalize(CameraVectorWS), CameraDirectionVector()))`,
 * and `Impostor.Multiply_2` applies `(1 - IsOrthographic)`.
 *
 * This is a RELATIVE distance from the reconstructed surface to the pixel's
 * own quad plane (always >= 0 thanks to Camera Push), NOT a distance to the
 * camera. `MT.ush:4801-4872` adds this PDO to the pixel's own view depth.
 */
export function relativePdoDistance(
    reconstructedWorld: ImpostorVec3,
    pixelWorldAfterWpo: ImpostorVec3,
    cameraVectorWS: ImpostorVec3,
    cameraDirectionVector: ImpostorVec3,
    isOrthographic: boolean
): number {
    if (isOrthographic) return 0;
    const dist = vec3Distance(reconstructedWorld, pixelWorldAfterWpo);
    const cv = vec3Normalize(cameraVectorWS);
    const forward = vec3Normalize(cameraDirectionVector);
    return dist * Math.abs(vec3Dot(cv, forward));
}

/** three r187 `ViewportDepthNode.viewZToReversedPerspectiveDepth` (`:221`). */
export function viewZToReversedPerspectiveDepth(viewZ: number, near: number, far: number): number {
    return (near * (viewZ + far)) / (viewZ * (near - far));
}

/** three r187 `ViewportDepthNode.perspectiveDepthToViewZ` reversed branch (`:233`). */
export function perspectiveDepthToViewZReversed(depth: number, near: number, far: number): number {
    return (near * far) / ((near - far) * depth - near);
}

/**
 * UE `MT.ush:4835-4863` (`PODM_LEGACY`) mapped to three's reversed depth:
 * `PDO = max(0, relativePdo)`; `W' = W + PDO` (`W = -pixelViewZ`), so
 * `viewZ' = pixelViewZ - PDO`; `DeviceDepth = min(D(viewZ'), D(pixelViewZ))`.
 * Orthographic cameras have PDO = 0 (`Impostor.Multiply_2`).
 */
export function applyRelativePdoToReversedDepth(
    relativePdo: number,
    pixelViewZ: number,
    near: number,
    far: number,
    isOrthographic: boolean
): number {
    const ownD = viewZToReversedPerspectiveDepth(pixelViewZ, near, far);
    if (isOrthographic) return ownD;
    const pdo = Math.max(0, relativePdo);
    const targetD = viewZToReversedPerspectiveDepth(pixelViewZ - pdo, near, far);
    return Math.min(targetD, ownD);
}
