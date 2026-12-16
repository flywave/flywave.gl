/* Copyright (C) 2025 flywave.gl contributors */
/* Based on @pmndrs/upscaler and @pmndrs/motion-vectors v0.6.0 (MIT, (c) Dennis Smolek / Poimandres), itself including AMD FidelityFX Super Resolution code (MIT, (c) Advanced Micro Devices). Vendored source: https://github.com/pmndrs/upscaler */
/**
 * CPU reference of the accumulate pass's motion validity clamp — the port of
 * UE TSR's `r.TSR.Velocity.WeightClamping*`
 * (`TemporalSuperResolution/TSRUpdateHistory.usf:1259-1282`).
 *
 * The production path is the WGSL block in `shaders/accumulate.ts` (inserted
 * after the lock boost, before the reactive mix); this module states the same
 * math in TypeScript so the table-driven tests in
 * `test/FsrHistoryWeightClampTest.ts` can exercise the formula without a GPU.
 * That test also pins the two together with text/order assertions on
 * `ACCUMULATE_SHADER`, so the mirror and the shader cannot drift apart.
 *
 * UE semantics this encodes:
 * - `MaxValidity = 1 - WeightClampingPixelSpeedAmplitude
 *    * saturate(OutputPixelVelocity * InvWeightClampingPixelSpeed)`;
 * - raised back by a luma-stability floor so a high-contrast edge keeps its
 *   history: `|Luma4(cur) - Luma4(hist)| / max(Luma4(cur), Luma4(hist))`,
 *   both in LINEAR color (UE's `FilteredInputColor` / history color are linear
 *   scene color; ours are conditioned, hence the invert below);
 * - `PrevWeight = min(PrevWeight, MaxValidity)`, and since `PrevWeight` is the
 *   history's normalized blend weight `(1 - alpha)`, the cap arrives as a
 *   floor on `alpha`;
 * - `OutputPixelVelocity = length(ReprojectionVector * HistoryInfo_ViewportSize)`
 *   where the reprojection vector is an NDC delta (the viewport spans 2 NDC
 *   units) and the history buffer is the display grid — so the value is
 *   "NDC x display px" = twice a display pixel per frame.
 */

export type Rgb = readonly [number, number, number];

/**
 * UE's reprojection vectors are NDC deltas and a viewport spans 2 NDC units,
 * so a velocity multiplied by a viewport size in pixels is twice the actual
 * per-frame pixel displacement. Kept explicit: it is the one convention in
 * the formula that is easy to "fix" wrongly.
 */
export const UE_NDC_SPAN = 2;

/** FSR's invertible tonemap (WGSL `tonemapInvertible`): conditioning space in. */
export function linearToConditioned(c: Rgb): Rgb {
    const m = Math.max(c[0], c[1], c[2], 0);
    return [c[0] / (1 + m), c[1] / (1 + m), c[2] / (1 + m)];
}

/** Exact inverse of {@link linearToConditioned} (WGSL `tonemapInvert`). */
export function conditionedToLinear(c: Rgb): Rgb {
    const m = Math.min(Math.max(c[0], c[1], c[2], 0), 0.999);
    return [c[0] / (1 - m), c[1] / (1 - m), c[2] / (1 - m)];
}

/** UE TSR's Luma4 (`TSRColorSpace.ush:167-190`): `r + 2g + b`, no tonemap. */
export function luma4(c: Rgb): number {
    return c[0] + 2 * c[1] + c[2];
}

/**
 * UE's `OutputPixelVelocity`: an NDC motion delta scaled by the display
 * (history) grid — `length(motion * 2 * displaySize)`. Render resolution is
 * deliberately not an input: the threshold must not depend on the upscale
 * ratio (UE divides its inverse speed by the output-to-history fraction).
 */
export function historyPixelVelocity(
    motionX: number,
    motionY: number,
    displayWidth: number,
    displayHeight: number
): number {
    return Math.hypot(motionX * UE_NDC_SPAN * displayWidth, motionY * UE_NDC_SPAN * displayHeight);
}

/**
 * The clamped history-validity ceiling: `1 - amplitude *
 * clamp(velocity / pixelSpeed, 0, 1)`, raised by the luma-stability floor.
 * The 1e-5 guard on the denominator is a deliberate deviation from UE (which
 * lets `0/0` through): a NaN here would poison alpha and, through it, the
 * stored history.
 */
export function historyWeightMaxValidity(
    pixelVelocity: number,
    amplitude: number,
    pixelSpeed: number,
    conditionedCurrent: Rgb,
    conditionedHistory: Rgb
): number {
    // A ~zero pixelSpeed means "any motion fully clamps"; a large finite
    // inverse keeps `velocity * inv` finite (velocity can be exactly 0).
    const invSpeed = pixelSpeed > 1.0e-4 ? 1 / pixelSpeed : 1.0e4;
    let maxValidity = 1 - amplitude * Math.min(Math.max(pixelVelocity * invSpeed, 0), 1);
    const curLuma = luma4(conditionedToLinear(conditionedCurrent));
    const histLuma = luma4(conditionedToLinear(conditionedHistory));
    const lumaMax = Math.max(curLuma, histLuma);
    if (lumaMax > 1.0e-5) {
        maxValidity = Math.max(maxValidity, Math.abs(curLuma - histLuma) / lumaMax);
    }
    return maxValidity;
}

/**
 * The blend weight after the clamp: `alpha` raised to `1 - maxValidity` so the
 * history's share cannot exceed the motion-clamped validity. `amplitude <= 0`
 * disables the term entirely (the WGSL block is skipped, bit-identical).
 */
export function clampHistoryAlpha(
    alpha: number,
    motionX: number,
    motionY: number,
    displayWidth: number,
    displayHeight: number,
    amplitude: number,
    pixelSpeed: number,
    conditionedCurrent: Rgb,
    conditionedHistory: Rgb
): number {
    if (!(amplitude > 0)) return alpha;
    const pixelVelocity = historyPixelVelocity(motionX, motionY, displayWidth, displayHeight);
    const maxValidity = historyWeightMaxValidity(
        pixelVelocity,
        amplitude,
        pixelSpeed,
        conditionedCurrent,
        conditionedHistory
    );
    return Math.max(alpha, 1 - maxValidity);
}

/**
 * The uniforms the accumulate pass consumes, derived from the settings:
 * amplitude clamped to [0, 1] (out-of-range settings must not push the alpha
 * floor outside [0, 1]), and `1 / pixelSpeed` with a large finite stand-in for
 * a ~zero speed so `velocity * inv` stays finite (velocity can be exactly 0 at
 * rest — `0 * inf` would be NaN). Mirrors `_writeConstants`'s staging.
 */
export function historyWeightClampUniforms(
    amplitude: number,
    pixelSpeed: number
): { amplitude: number; invPixelSpeed: number } {
    return {
        amplitude: Math.min(1, Math.max(0, amplitude)),
        invPixelSpeed: pixelSpeed > 1.0e-4 ? 1 / pixelSpeed : 1.0e4
    };
}
