/* Copyright (C) 2025 flywave.gl contributors */

/**
 * CPU reference for the camera-velocity MRT (TAA / FSR reprojection).
 *
 * The GPU side is the TSL node built by `ViewRenderManager.buildPerPixelVelocityNode`
 * (and its vertex-stage twin `ensureCameraVelocity`). This module mirrors that formula
 * line by line so the unit tests can pin it to hand-derived values — in particular the
 * depth dependence of the translation term, which is what the Nanite software-raster
 * resolve material got wrong by feeding the constant-depth shading plane (z0) into the
 * velocity node instead of the per-pixel world point.
 *
 * Conventions (identical to the GPU side):
 * - matrices are three.js column-major `elements` arrays (4 × 4);
 * - `velocity` is an NDC delta, current − previous, produced from the *unjittered*
 *   view-projection pair (the consumers apply `(0.5, −0.5)` to make UV motion);
 * - the scene renders relative-to-eye, so the camera matrices carry rotation and
 *   projection only; the frame's camera displacement `cameraDelta = C_cur − C_prev`
 *   turns this frame's RTE point into last frame's: `p_prev = p + cameraDelta`;
 * - WebGPU depth is `[0, 1]` and reversed (`deviceZ = near / depth`), matching
 *   `MapView`'s `reversedDepthBuffer: true`.
 */

/** Lower clamp of the resolve shading plane's NDC depth (UE would keep the real depth). */
export const RESOLVE_DEPTH_MIN = 0.02;
/** Upper clamp of the resolve shading plane's NDC depth. */
export const RESOLVE_DEPTH_MAX = 0.98;

/**
 * The resolve material's constant shading-plane depth: mean NDC z of the instance
 * origins, clamped into `[RESOLVE_DEPTH_MIN, RESOLVE_DEPTH_MAX]`.
 *
 * This plane is a *shading* approximation only (fog / IBL distance). It must never
 * feed the velocity MRT: its depth is constant per view, so the translation term is
 * scaled by `z_pixel / z0` (measured 4.1x at 108 m, 19x at 499 m with near = 0.5).
 */
export function resolvePlaneNdcZ(meanOriginNdcZ: number): number {
    if (!Number.isFinite(meanOriginNdcZ)) return 0.5;
    return Math.min(RESOLVE_DEPTH_MAX, Math.max(RESOLVE_DEPTH_MIN, meanOriginNdcZ));
}

/** `m · (x, y, z, w)` for a column-major 4 × 4 matrix. */
function mul4(
    m: ArrayLike<number>,
    x: number,
    y: number,
    z: number,
    w: number
): [number, number, number, number] {
    return [
        m[0] * x + m[4] * y + m[8] * z + m[12] * w,
        m[1] * x + m[5] * y + m[9] * z + m[13] * w,
        m[2] * x + m[6] * y + m[10] * z + m[14] * w,
        m[3] * x + m[7] * y + m[11] * z + m[15] * w
    ];
}

/** `clip.xyz / clip.w` for a column-major view-projection matrix. */
function projectNdc(m: ArrayLike<number>, p: readonly number[]): [number, number, number] {
    const c = mul4(m, p[0], p[1], p[2], 1);
    return [c[0] / c[3], c[1] / c[3], c[2] / c[3]];
}

/**
 * NDC velocity (current − previous) of a static RTE world point under the camera
 * motion described by the view-projection pair and `cameraDelta`.
 *
 * `world` is the point in the CURRENT RTE frame. The previous RTE position is
 * `world + cameraDelta`; the previous clip position uses the previous matrix pair.
 * This is the formula of both `ensureCameraVelocity` and
 * `buildPerPixelVelocityNode`, and of UE's `CalculateNaniteVelocity` once the world
 * point comes from the pixel's depth (NaniteVertexDeformation.ush:348-503).
 */
export function cameraVelocityNdc(
    world: readonly number[],
    currentVP: ArrayLike<number>,
    previousVP: ArrayLike<number>,
    cameraDelta: readonly number[]
): [number, number, number] {
    const current = projectNdc(currentVP, world);
    const previous = projectNdc(previousVP, [
        world[0] + cameraDelta[0],
        world[1] + cameraDelta[1],
        world[2] + cameraDelta[2]
    ]);
    return [current[0] - previous[0], current[1] - previous[1], current[2] - previous[2]];
}

/**
 * Per-pixel RTE world point from an unjittered NDC ray and the visibility buffer's
 * device depth: `cameraWorld · inverse(projection) · (ndc.xy, deviceZ, 1)`.
 *
 * This is the CPU twin of UE's `SVPositionToTranslatedWorld`
 * (NaniteShared.cpp:304-309). `projectionInverse` must be the *reversed* WebGPU
 * projection's inverse, so `deviceZ ∈ [0, 1]` with `deviceZ = near / depth`.
 */
export function ndcToRteWorld(
    ndcXY: readonly number[],
    deviceZ: number,
    projectionInverse: ArrayLike<number>,
    cameraWorld: ArrayLike<number>
): [number, number, number] {
    const v = mul4(projectionInverse, ndcXY[0], ndcXY[1], deviceZ, 1);
    const w = mul4(cameraWorld, v[0] / v[3], v[1] / v[3], v[2] / v[3], 1);
    return [w[0] / w[3], w[1] / w[3], w[2] / w[3]];
}
