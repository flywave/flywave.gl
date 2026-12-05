/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Automatic exposure (eye adaptation) — the port of UnrealEngine's histogram
 * eye adaptation (PostProcessHistogramCommon.ush / PostProcessEyeAdaptation.usf).
 *
 * The GPU side is a 4×4-ish luminance tap of the pre-tonemap chain (a tiny
 * RTT read back asynchronously — UnrealEngine reduces a GPU histogram; with a
 * few dozen texels the same percentile reduce runs on the CPU instead). The
 * per-frame adaptation is O(1) on the main thread.
 *
 * UE math, verified against the reference shaders:
 *  - Luminance: `max(dot(color, luminance weights), min)` (the RTT stores it).
 *  - Histogram: 64 log2-luminance bins over [HistogramLogMin, HistogramLogMax]
 *    (default [−8, 4]); positions clamp to the edge bins.
 *  - Reduce (`ComputeAverageLuminanceWithoutOutlier`): walk bins from the low
 *    end removing `Sum × LowPercent`, from the high end removing
 *    `Sum × HighPercent`, then average `log2(luminance)` over the remaining
 *    weight (`exp2` back). Empty → MinBrightness.
 *  - Target (`EyeAdaptationCommon`): `clamp(avg, MinBrightness, MaxBrightness)
 *    / 0.18` — middle gray 0.18.
 *  - Adaptation (`ComputeEyeAdaptation`, log2-exposure domain): speed =
 *    SpeedUp when brightening / SpeedDown when darkening; exponential
 *    `cur + (target − cur) × (1 − 2^(−dt·speed))` unless the log distance
 *    exceeds the exponential transition distance, in which case a linear
 *    sweep; the smoothed exposure clamps to [MinBrightness, MaxBrightness]
 *    / 0.18.
 *  - Applied scale: `key / smoothedExposure` (UE's
 *    `MiddleGreyExposureCompensation × SmoothedExposureScale`), multiplied
 *    with the user's manual exposure.
 */

import { type IAutoExposureEffect } from "@flywave/flywave-datasource-protocol";

/** UE `HISTOGRAM_SIZE` (64 bins). */
const HISTOGRAM_SIZE = 64;

/** Log-luminance floor for the eye-adaptation luminance (keeps log defined). */
const LUMINANCE_MIN = 1e-4;

/** UE's middle gray (18% reflectance calibration constant in linear units). */
const MIDDLE_GRAY = 0.18;

export type IAutoExposureParams = IAutoExposureEffect;

/** The adaptation state: the current exposure in log2 middle-gray units. */
export class AutoExposureAdapter {
    /** log2 of the adapted exposure (middle-gray units; 0 = neutral ×1). */
    private logExposure: number = 0;
    private hasMeasured: boolean = false;

    /**
     * Advance the adaptation by `dtSeconds` toward `targetExposure` and return
     * the smoothed exposure (middle-gray units). O(1).
     *
     * UE `ComputeEyeAdaptation`: the adaptation runs in the log2 domain with
     * separate up/down speeds; a jump larger than the exponential transition
     * distance switches to a linear sweep (constant rate, no slow tail).
     */
    adapt(targetExposure: number, dtSeconds: number, p: IAutoExposureParams): number {
        const logTarget = Math.log2(Math.max(targetExposure, 1e-8));
        const logDiff = logTarget - this.logExposure;

        const speed = logDiff > 0 ? p.speedUp ?? 3 : p.speedDown ?? 1;
        const logOffset = dtSeconds * speed;

        // ExponentialAdaption: cur + (target − cur) · (1 − 2^(−dt·speed))
        const logExponential = this.logExposure + logDiff * (1 - Math.pow(2, -dtSeconds * speed));
        // LinearAdaption: a constant-rate sweep toward the target.
        const logLinear =
            this.logExposure < logTarget
                ? Math.min(logTarget, this.logExposure + logOffset)
                : Math.max(logTarget, this.logExposure - logOffset);

        const startDistance = p.exponentialTransitionDistance ?? 1.0;
        const logAdapted = Math.abs(logDiff) > startDistance ? logLinear : logExponential;

        this.logExposure = logAdapted;

        // SmoothedExposure = clamp(EstimatedExposure, MinAvgLum/0.18, MaxAvgLum/0.18)
        return Math.min(
            Math.max(Math.pow(2, this.logExposure), (p.minBrightness ?? 0.03) / MIDDLE_GRAY),
            (p.maxBrightness ?? 8) / MIDDLE_GRAY
        );
    }

    /**
     * Snap to the target without adaptation (the first measurement: UE's
     * fresh-view-state path adapts from the default exposure; on an
     * on-demand renderer the first measured frame can be seconds in, so the
     * engine snaps to avoid a long wrong-exposure ramp).
     */
    snap(targetExposure: number): void {
        this.logExposure = Math.log2(Math.max(targetExposure, 1e-8));
        this.hasMeasured = true;
    }

    get hasFirstMeasurement(): boolean {
        return this.hasMeasured;
    }
}

/**
 * UE `ComputeEyeAdaptationExposure` + `ComputeAverageLuminanceWithoutOutlier`
 * on a CPU luminance array: build the 64-bin log2 histogram, trim the low and
 * high outlier percentiles, and return the target exposure
 * (`clamp(avg, min, max) / middle gray`).
 */
export function computeTargetExposure(luminances: number[], p: IAutoExposureParams): number {
    const logMin = p.histogramLogMin ?? -8;
    const logMax = p.histogramLogMax ?? 4;
    const lowFraction = (p.lowPercent ?? 10) / 100;
    const highFraction = (p.highPercent ?? 90) / 100;
    const minBrightness = p.minBrightness ?? 0.03;

    const histogram = new Float64Array(HISTOGRAM_SIZE);
    const binScale = 1 / (logMax - logMin);
    const binBias = -logMin * binScale;

    for (const lum of luminances) {
        // CalculateEyeAdaptationLuminance clamps at the luminance floor;
        // ComputeHistogramPositionFromLogLuminance clamps to the edge bins.
        const position = Math.min(
            Math.max(Math.log2(Math.max(lum, LUMINANCE_MIN)) * binScale + binBias, 0),
            1
        );
        histogram[Math.min(HISTOGRAM_SIZE - 1, Math.floor(position * HISTOGRAM_SIZE))]++;
    }

    let histogramSum = 0;
    for (let i = 0; i < HISTOGRAM_SIZE; ++i) histogramSum += histogram[i];

    // ComputeAverageLuminanceWithoutOutlier: trim the outliers at both ends,
    // then a log-luminance average over the remaining weight.
    let minFractionSum = histogramSum * lowFraction;
    let maxFractionSum = histogramSum * highFraction;
    let logLuminanceSum = 0;
    let weightSum = 0;

    for (let i = 0; i < HISTOGRAM_SIZE; ++i) {
        let value = histogram[i];

        // remove outlier at lower end
        const sub = Math.min(value, minFractionSum);
        value -= sub;
        minFractionSum -= sub;
        maxFractionSum -= sub;

        // remove outlier at upper end
        value = Math.min(value, maxFractionSum);
        maxFractionSum -= value;

        // ComputeLogLuminanceFromHistogramPosition(i / (HISTOGRAM_SIZE - 1))
        const histogramPosition = i / (HISTOGRAM_SIZE - 1);
        const logLuminance = (histogramPosition - binBias) / binScale;

        logLuminanceSum += logLuminance * value;
        weightSum += value;
    }

    // UE: `return EyeAdaptation_MinAverageLuminance / 0.18f` when no weight
    // survives the trims — the empty histogram reads as an average at the
    // minimum luminance.
    const averageSceneLuminance =
        weightSum === 0 ? minBrightness / MIDDLE_GRAY : Math.pow(2, logLuminanceSum / weightSum);

    // EyeAdaptationCommon: TargetAverageLuminance = clamp(avg, Min, Max);
    // TargetExposure = TargetAverageLuminance / 0.18.
    return (
        Math.min(Math.max(averageSceneLuminance, minBrightness), p.maxBrightness ?? 8) / MIDDLE_GRAY
    );
}

/**
 * Decode a half-float (f16) pixel buffer — the layout
 * `readRenderTargetPixelsAsync` returns for HalfFloatType render targets.
 */
export function decodeHalfFloats(pixels: Uint16Array): number[] {
    const out: number[] = [];
    for (let i = 0; i < pixels.length; ++i) {
        out.push(f16ToFloat(pixels[i]));
    }
    return out;
}

function f16ToFloat(bits: number): number {
    const sign = (bits & 0x8000) >> 15;
    const exponent = (bits & 0x7c00) >> 10;
    const fraction = bits & 0x3ff;
    if (exponent === 0) {
        return (sign ? -1 : 1) * Math.pow(2, -14) * (fraction / 1024);
    }
    if (exponent === 0x1f) {
        return fraction ? NaN : (sign ? -1 : 1) * Infinity;
    }
    return (sign ? -1 : 1) * Math.pow(2, exponent - 15) * (1 + fraction / 1024);
}
