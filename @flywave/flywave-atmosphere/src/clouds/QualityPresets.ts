/* Copyright (C) 2025 flywave.gl contributors */

import { Vector2 } from "three/webgpu";

export type QualityPreset = "low" | "medium" | "high" | "ultra";

/** Cascade count the cloud shadow pipeline renders and samples. */
export const MAX_SHADOW_CASCADE_COUNT = 3;

/**
 * Clamp a configured cascade count to what the cloud shadow pipeline can sample.
 * The frustum splits follow the clamped count, so the sampled cascades always
 * cover the whole shadow range.
 */
export function clampShadowCascadeCount(value: number, max = MAX_SHADOW_CASCADE_COUNT): number {
    if (!Number.isFinite(value)) return max;
    return Math.min(max, Math.max(1, Math.round(value)));
}

/**
 * Iterations of the shadow-length (light shaft) march for a quality preset
 * and the `lightShafts` switch: the preset's count while enabled, 0 while
 * disabled. Both inputs apply every time either of them changes.
 */
export function lightShaftIterations(preset: QualityPreset, enabled: boolean): number {
    return enabled ? qualityPresets[preset].maxShadowLengthIterationCount : 0;
}

export interface QualityPresetConfig {
    resolutionScale: number;
    hazeEnabled: boolean;
    accuratePhaseFunction: boolean;
    maxIterationCount: number;
    minStepSize: number;
    maxStepSize: number;
    maxRayDistance: number;
    perspectiveStepScale: number;
    minDensity: number;
    minExtinction: number;
    minTransmittance: number;
    maxIterationCountToGround: number;
    maxIterationCountToSun: number;
    shadowCascadeCount: number;
    shadowMapSize: number;
    shadowMaxIterationCount: number;
    shadowMinStepSize: number;
    shadowMaxStepSize: number;
    shadowMinTransmittance: number;
    maxShadowLengthIterationCount: number;
}

const high: QualityPresetConfig = {
    resolutionScale: 1,
    hazeEnabled: true,
    accuratePhaseFunction: false,
    maxIterationCount: 500,
    minStepSize: 50,
    maxStepSize: 1000,
    maxRayDistance: 2e5,
    perspectiveStepScale: 1.01,
    minDensity: 1e-5,
    minExtinction: 1e-5,
    minTransmittance: 1e-2,
    maxIterationCountToGround: 3,
    maxIterationCountToSun: 2,
    shadowCascadeCount: 3,
    shadowMapSize: 512,
    // Perf: BSM shadow raymarch was the #1 bottleneck. Reduced from 50
    // steps; must keep enough steps to sample the cloud layer (~650m thick)
    // — too few and ground cloud shadows disappear.
    shadowMaxIterationCount: 50,
    shadowMinStepSize: 100,
    shadowMaxStepSize: 1000,
    shadowMinTransmittance: 1e-4,
    // Perf: shadow-length march shared the same raymarcher as the main pass.
    maxShadowLengthIterationCount: 500
};

export const qualityPresets: Record<QualityPreset, QualityPresetConfig> = {
    low: {
        ...high,
        hazeEnabled: true,
        accuratePhaseFunction: false,
        maxIterationCount: 200,
        minStepSize: 100,
        maxRayDistance: 1e5,
        minDensity: 1e-4,
        minExtinction: 1e-4,
        minTransmittance: 1e-1,
        maxIterationCountToGround: 0,
        maxIterationCountToSun: 1,
        shadowCascadeCount: 2,
        shadowMapSize: 256,
        shadowMaxIterationCount: 25,
        shadowMinStepSize: 100,
        shadowMinTransmittance: 1e-2,
        maxShadowLengthIterationCount: 200
    },
    medium: {
        ...high,
        hazeEnabled: true,
        accuratePhaseFunction: false,
        minDensity: 1e-4,
        minExtinction: 1e-4,
        maxIterationCountToSun: 2,
        maxIterationCountToGround: 1,
        shadowCascadeCount: 3,
        shadowMapSize: 256,
        shadowMaxIterationCount: 50,
        shadowMinStepSize: 100,
        shadowMinTransmittance: 1e-4,
        maxShadowLengthIterationCount: 300
    },
    high: {
        ...high
    },
    ultra: {
        ...high,
        accuratePhaseFunction: true,
        minStepSize: 10,
        shadowMapSize: 1024
    }
};
