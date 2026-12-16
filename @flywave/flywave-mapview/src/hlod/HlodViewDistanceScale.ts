/* Copyright (C) 2025 flywave.gl contributors */

/**
 * FOV-scaled HLOD draw distances, ported from UE 5.8.4:
 * - `FCachedSystemScalabilityCVars::CalculateFieldOfViewDistanceScale`
 *   (`UnrealEngine.h:414-424`): clamp the FOV to `[MinAngle, MaxAngle]`,
 *   normalise, then lerp `MinAngleScale -> MaxAngleScale`; if the two scales are
 *   nearly equal, return `MaxAngleScale` directly.
 * - `SceneVisibility.cpp:6240-6245`: square the result into `FOVDistanceScaleSq`.
 * - `SceneVisibility.cpp:6291-6292`: both HLOD near and far draw distances are
 *   multiplied by the squared scale, i.e. the scalar distance threshold is
 *   multiplied by the scale itself.
 *
 * The CVar registration (and its defaults) is not in the local sparse UE
 * checkout, so callers must supply the four scalability values explicitly.
 * With no configuration the scale is 1 (UE's `FieldOfViewAffectsHLOD = 0`).
 */

/** UE `FMath::IsNearlyEqual` default tolerance (`KINDA_SMALL_NUMBER`). */
const NEARLY_EQUAL_EPSILON = 1e-4;

export interface HlodViewDistanceScaleConfig {
    /** UE `r.ViewDistanceScale.FieldOfViewAffectsHLOD`. */
    fieldOfViewAffectsHlod: boolean;
    /** UE `r.ViewDistanceScale.FieldOfViewMinAngle`, degrees. */
    minAngle: number;
    /** UE `r.ViewDistanceScale.FieldOfViewMaxAngle`, degrees. */
    maxAngle: number;
    /** UE `r.ViewDistanceScale.FieldOfViewMinAngleScale`. */
    minAngleScale: number;
    /** UE `r.ViewDistanceScale.FieldOfViewMaxAngleScale`. */
    maxAngleScale: number;
}

/** UE `CalculateFieldOfViewDistanceScale`. */
export function calculateHlodFovDistanceScale(
    fovDegrees: number,
    config: HlodViewDistanceScaleConfig
): number {
    const { minAngle, maxAngle, minAngleScale, maxAngleScale } = config;
    if (Math.abs(maxAngleScale - minAngleScale) <= NEARLY_EQUAL_EPSILON) {
        return maxAngleScale;
    }
    if (!(maxAngle > minAngle)) {
        return maxAngleScale;
    }
    const fov = Number.isFinite(fovDegrees) ? fovDegrees : minAngle;
    const clamped = Math.min(maxAngle, Math.max(minAngle, fov));
    const t = (clamped - minAngle) / (maxAngle - minAngle);
    return minAngleScale + (maxAngleScale - minAngleScale) * t;
}

/** UE `FOVDistanceScaleSq` applied to a scalar draw-distance threshold. */
export function scaleHlodDistance(threshold: number, scale: number): number {
    return threshold * scale;
}
