/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Adaptive receiver normal bias for the sun-shadow cascades.
 *
 * A fixed `shadow.normalBias` (2 cm) cannot cover the shadow-depth
 * quantization error at grazing sun elevations (shadow acne as diagonal
 * stripes on sun-facing facades) nor the coarser texels of the far cascades.
 * UnrealEngine folds both dimensions into the shadow depth pass
 * (`ShadowRendering.cpp` `UpdateShaderDepthBias`: constant bias divided by
 * the cascade's subject depth range and lerped towards a texel-size-scaled
 * bias, plus a slope term of `tan(incidence)` clamped to a max, applied per
 * vertex in `ShadowDepthVertexShader.usf`). three's built-in shadow pipeline
 * renders that pass itself, so both dimensions land on the per-cascade
 * receiver `normalBias` instead:
 *
 * ```
 * normalBias = clamp(texelWorldSize / tan(sunElevation) * scale, MIN, MAX)
 * ```
 *
 * The `1/tan` slope factor is the depth gradient of every surface (ground and
 * facades alike) against the light direction; it vanishes towards the zenith
 * and grows without bound towards the horizon, where {@link MAX} keeps the
 * offset within contact range (mirroring UE's `min(DepthBias, 0.1)`
 * peter-pan protection).
 */

/** Floor (m): never below the historical fixed bias. */
export const SUN_SHADOW_NORMAL_BIAS_MIN = 0.02;

/** Ceiling (m): horizon sun would otherwise derive hundred-metre offsets on
 * far cascades; the clamp bounds shadow detachment to well under a texel of
 * receiver error at the distances those cascades cover. */
export const SUN_SHADOW_NORMAL_BIAS_MAX = 15;

/**
 * Compute the receiver normal bias (m) for one shadow cascade.
 *
 * @param texelWorldSize - One shadow-map texel's footprint in world units
 * (`(camera.right - camera.left) / mapSize.width` of the cascade).
 * @param sunElevationSin - `|sun · up|` clamped to `[0.05, 1]` (the CSM node
 * keeps `sunElevationSin` in that range; the zenith guard below tolerates 1).
 * @param scale - User multiplier (theme `atmosphere.sunShadowNormalBiasScale`).
 * @returns The bias in metres, always finite and within `[MIN, MAX]`.
 */
export function computeSunShadowNormalBias(
    texelWorldSize: number,
    sunElevationSin: number,
    scale: number = 1
): number {
    // A non-finite input would poison the uniform (NaN blackens the sampled
    // shadows); fall back to the safe floor instead.
    const raw = Math.abs(sunElevationSin);
    const s = Number.isFinite(raw) ? Math.min(Math.max(raw, 0.05), 1) : 0.05;
    const texel = Number.isFinite(texelWorldSize) && texelWorldSize > 0 ? texelWorldSize : 0;
    // 1/tan(elevation): 0 at the zenith (no bias needed), ~20 at the 0.05
    // horizon floor. The 1e-4 guard keeps the division finite at s = 1.
    const invTanElevation = Math.max(Math.sqrt(1 - s * s), 1e-4) / s;
    const adaptive = texel * invTanElevation * (Number.isFinite(scale) ? scale : 0);
    return Math.min(Math.max(adaptive, SUN_SHADOW_NORMAL_BIAS_MIN), SUN_SHADOW_NORMAL_BIAS_MAX);
}
