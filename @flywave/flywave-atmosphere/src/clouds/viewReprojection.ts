/* Copyright (C) 2025 flywave.gl contributors */

import { type Matrix4 } from "three/webgpu";

/**
 * Reprojection matrices consumed by the cloud temporal resolve.
 *
 * Both map into the PREVIOUS frame's clip space and both start from
 * `previousProjectionMatrix * previousViewMatrix` (world -> previous clip).
 * The caller jitters the projection copy with the CURRENT frame's jitter, so
 * the history is addressed as if it had been rendered with that same jitter.
 *
 * - `outPrevViewProjection`: world -> previous clip. Used by cloud pixels,
 *   whose front position is known in world space.
 * - `outViewReprojection`: current VIEW space -> previous clip, i.e.
 *   `world -> previous clip` composed with the current camera's world matrix
 *   (view -> world). Used by non-cloud pixels, which only have a view-space
 *   position along the ray. Re-projecting in view space keeps the precision
 *   error small (the world frame here is ECEF, ~6.4e6 m from the origin).
 *
 * Matches the reference `CloudsMaterial.copyCameraSettings`:
 * `viewReprojectionMatrix = reprojectionMatrix * camera.matrixWorld`.
 */
export function computeCloudReprojectionMatrices(
    previousProjectionMatrix: Matrix4,
    previousViewMatrix: Matrix4,
    currentCameraWorldMatrix: Matrix4,
    outPrevViewProjection: Matrix4,
    outViewReprojection: Matrix4
): void {
    outPrevViewProjection.multiplyMatrices(previousProjectionMatrix, previousViewMatrix);
    outViewReprojection.multiplyMatrices(outPrevViewProjection, currentCameraWorldMatrix);
}

/**
 * The projection the reprojection of one frame starts from, as the reference
 * builds it (`CloudsMaterial.copyCameraSettings`: "Jitter the previous
 * projection matrix with the current jitter").
 *
 * `previousProjectionMatrix` is what the previous frame stored
 * (`copyReprojectionMatrix`: its camera projection WITHOUT the upscale
 * jitter — the jitter only ever lives in that frame's inverse projection).
 * Each frame's low-res samples sit on the centre of the pixel that displays
 * them, so the history holds every world point at its un-jittered position.
 * Adding the CURRENT jitter here cancels the current frame's render jitter in
 * `currentUv - previousUv`: the velocity is the true motion of the point and
 * the history fetch lands on the same world point. Reprojecting with the
 * PREVIOUS jitter instead offsets every fetch by (previous jitter - current
 * jitter) — up to a block diagonal at scale 4, different every frame.
 *
 * @param out - Receives the jittered copy.
 * @param previousProjectionMatrix - The previous frame's camera projection.
 * @param jitterX - The current frame's upscale jitter (`elements[8] += 2j`).
 * @param jitterY - The current frame's upscale jitter (`elements[9] += 2j`).
 * @returns `out`.
 */
export function jitterReprojectionMatrix(
    out: Matrix4,
    previousProjectionMatrix: Matrix4,
    jitterX: number,
    jitterY: number
): Matrix4 {
    out.copy(previousProjectionMatrix);
    out.elements[8] += jitterX * 2;
    out.elements[9] += jitterY * 2;
    return out;
}
