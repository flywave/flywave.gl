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
