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

/** Shadow map size the cloud shadow pipeline allocates unless a preset says otherwise. */
export const DEFAULT_SHADOW_MAP_SIZE = 512;
/** Range of shadow map sizes the cloud shadow pipeline allocates. */
export const MIN_SHADOW_MAP_SIZE = 256;
export const MAX_SHADOW_MAP_SIZE = 1024;

/**
 * Snap a shadow map size to what the cloud shadow pipeline allocates: a power
 * of two in [MIN_SHADOW_MAP_SIZE, MAX_SHADOW_MAP_SIZE]. A size that is not a
 * positive finite number falls back to `fallback`.
 */
export function snapShadowMapSize(value: number, fallback = DEFAULT_SHADOW_MAP_SIZE): number {
    if (!Number.isFinite(value) || value <= 0) return fallback;
    const exponent = Math.floor(Math.log2(value));
    return Math.min(MAX_SHADOW_MAP_SIZE, Math.max(MIN_SHADOW_MAP_SIZE, 2 ** exponent));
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
    shadowSamplesPerShell: number;
    shadowMinTransmittance: number;
    maxShadowLengthIterationCount: number;
    minShadowLengthStepSize: number;
    maxShadowLengthRayDistance: number;
    /**
     * In-scatter sun shadowing mode (UE VolumetricCloud budget model):
     * false = fast — one Beer-shadow-map cascade tap per lit sample (the
     * default at every tier; the BSM already integrates the layer along the
     * sun ray once per frame, so re-marching it per sample repeats that work
     * for every view sample). true = hybrid — near-field sun march at full
     * octaves plus the BSM for the ray remainder (ultra only).
     */
    inScatterSunMarch: boolean;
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
    // Step bounds with about 8 samples across the cloud shell the ray
    // crosses: 200 m for a 900 m layer under the noon sun, 100 m again for a
    // thin shell or a high sun. 200 m everywhere is indistinguishable from
    // 100 m in the cloud image but thins the light edges of the shadows,
    // and under a high sun it thins the shadows of a thin layer substantially.
    shadowMinStepSize: 100,
    shadowMaxStepSize: 200,
    shadowSamplesPerShell: 8,
    shadowMinTransmittance: 1e-4,
    // Light shafts (shadow-length march). The march costs its step count per
    // low-res pixel, so the cheaper presets take longer first steps and follow
    // shorter view rays instead of only capping the count.
    maxShadowLengthIterationCount: 500,
    minShadowLengthStepSize: 50,
    maxShadowLengthRayDistance: 2e5,
    // UE-style budget: the BSM alone lights in-scatter except on ultra.
    inScatterSunMarch: false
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
        // The iteration cap alone sizes the steps (no sample target).
        shadowMinStepSize: 100,
        shadowMaxStepSize: 1000,
        shadowSamplesPerShell: 50,
        shadowMinTransmittance: 1e-2,
        maxShadowLengthIterationCount: 200,
        minShadowLengthStepSize: 200,
        maxShadowLengthRayDistance: 5e4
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
        // The iteration cap alone sizes the steps (no sample target).
        shadowMinStepSize: 100,
        shadowMaxStepSize: 1000,
        shadowSamplesPerShell: 50,
        shadowMinTransmittance: 1e-4,
        maxShadowLengthIterationCount: 300,
        minShadowLengthStepSize: 100,
        maxShadowLengthRayDistance: 1e5
    },
    high: {
        ...high
    },
    ultra: {
        ...high,
        accuratePhaseFunction: true,
        minStepSize: 10,
        // Only ultra pays the near-field sun march for in-scatter shadows.
        inScatterSunMarch: true
        // The shadow map keeps the high preset's 512: its size is applied as
        // allocated, and 1024 would quadruple the shadow march.
    }
};
