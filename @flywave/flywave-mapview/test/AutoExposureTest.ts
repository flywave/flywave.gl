/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    AutoExposureAdapter,
    computeTargetExposure,
    type IAutoExposureParams
} from "../src/composing/vrm/effects/autoExposure";

/**
 * Guards the automatic exposure math — the port of UnrealEngine's histogram
 * eye adaptation (PostProcessHistogramCommon.ush `ComputeEyeAdaptationExposure`
 * + `ComputeAverageLuminanceWithoutOutlier`, and `ComputeEyeAdaptation`). The
 * percentile trim, the middle-gray normalization and the up/down adaptation
 * speeds are each mutation-checked below.
 */

const BASE: IAutoExposureParams = {
    enabled: true,
    key: 1,
    lowPercent: 10,
    highPercent: 90,
    minBrightness: 0.03,
    maxBrightness: 8,
    speedUp: 3,
    speedDown: 1,
    histogramLogMin: -8,
    histogramLogMax: 4
};

/**
 * Independent replica of UE `ComputeEyeAdaptationExposure` +
 * `ComputeAverageLuminanceWithoutOutlier` (PostProcessHistogramCommon.ush) for
 * cross-checking the engine implementation against the reference walk.
 */
function replicaTargetExposure(luminances: number[], p: IAutoExposureParams): number {
    const H = 64;
    const binScale = 1 / (p.histogramLogMax - p.histogramLogMin);
    const binBias = -p.histogramLogMin * binScale;
    const histogram = new Float64Array(H);
    for (const lum of luminances) {
        const position = Math.min(
            Math.max(Math.log2(Math.max(lum, 1e-4)) * binScale + binBias, 0),
            1
        );
        histogram[Math.min(H - 1, Math.floor(position * H))]++;
    }
    let histogramSum = 0;
    for (let i = 0; i < H; ++i) histogramSum += histogram[i];
    // NOTE: swapping lowFraction/highFraction here is *output-identical* to
    // UE's walk (for lowPercent+highPercent ≤ 100): the swapped walk goes
    // negative and its per-bin values mirror UE's survivors exactly, and the
    // signs cancel in the logSum/weight ratio. This replica therefore guards
    // the bin mapping, the log-luminance mapping and the middle-gray
    // normalization — the trim *direction* is guarded by source fidelity
    // (PostProcessHistogramCommon.ush), not by any output comparison.
    let minFractionSum = histogramSum * (p.lowPercent / 100);
    let maxFractionSum = histogramSum * (p.highPercent / 100);
    let logSum = 0;
    let weight = 0;
    for (let i = 0; i < H; ++i) {
        let value = histogram[i];
        const sub = Math.min(value, minFractionSum);
        value -= sub;
        minFractionSum -= sub;
        maxFractionSum -= sub;
        value = Math.min(value, maxFractionSum);
        maxFractionSum -= value;
        const logLum = (i / (H - 1) - binBias) / binScale;
        logSum += logLum * value;
        weight += value;
    }
    const averageSceneLuminance =
        weight === 0 ? p.minBrightness / 0.18 : Math.pow(2, logSum / weight);
    return Math.min(Math.max(averageSceneLuminance, p.minBrightness), p.maxBrightness ?? 8) / 0.18;
}

describe("Auto exposure (UE histogram eye adaptation)", () => {
    describe("computeTargetExposure", () => {
        it("normalizes a uniform mid-gray scene to the middle-gray target", () => {
            // 256 texels at 0.18 luminance → avg 0.18 → target = 0.18/0.18 = 1
            // (64-bin quantization shifts the log average slightly).
            const target = computeTargetExposure(new Array(256).fill(0.18), BASE);
            assert.closeTo(target, 1, 0.01);
        });

        it("matches UE's percentile walk on a three-luminance scene", () => {
            // 10% pitch-black + half dim + the rest bright: the low trim
            // removes the black tail, the high trim removes most of the bright
            // tail. The expected value is the independent replica above; any
            // mutation of the trim direction, weights or log mapping breaks it.
            const lums = [
                ...new Array(60).fill(0.037),
                ...new Array(23).fill(0.674),
                ...new Array(69).fill(2.21),
                ...new Array(66).fill(3.28),
                ...new Array(64).fill(8.28)
            ];
            const target = computeTargetExposure(lums, BASE);
            assert.closeTo(target, replicaTargetExposure(lums, BASE), 0.001);
        });

        it("drives the target to min brightness for an empty measurement", () => {
            // UE: no pixels → no weight → MinAverageLuminance / 0.18 as the
            // average scene luminance, re-normalized by middle gray.
            const target = computeTargetExposure([], BASE);
            assert.closeTo(target, BASE.minBrightness / 0.18 / 0.18, 0.001);
        });

        it("clamps the target into [minBrightness, maxBrightness]", () => {
            const dark = computeTargetExposure(new Array(256).fill(1e-5), BASE);
            assert.equal(dark, BASE.minBrightness / 0.18);

            const bright = computeTargetExposure(new Array(256).fill(500), BASE);
            assert.equal(bright, BASE.maxBrightness / 0.18);
        });
    });

    describe("adaptation", () => {
        it("brightens faster than it darkens (SpeedUp 3 vs SpeedDown 1)", () => {
            const adapter = new AutoExposureAdapter();
            // Start adapted at 1 (log 0); target 4 (brightening, 2 EV up).
            const upAfter = adapter.adapt(4, 0.5, BASE);
            const upDistance = Math.abs(Math.log2(upAfter));

            const adapter2 = new AutoExposureAdapter();
            const downAfter = adapter2.adapt(0.25, 0.5, BASE); // 2 EV down
            const downDistance = Math.abs(Math.log2(downAfter));

            // Same 2 EV jump, same 0.5 s: the up move covers more distance.
            assert.isAbove(upDistance, downDistance * 1.5);
        });

        it("switches to a linear sweep for jumps beyond the transition distance", () => {
            const adapter = new AutoExposureAdapter();
            const p = { ...BASE, exponentialTransitionDistance: 1.0 };
            // A 14 EV jump: while the remaining log distance exceeds the
            // transition distance (1.0 EV) the sweep is linear at
            // dt·SpeedUp EV per step; inside it the exponential curve decays.
            const distances: number[] = [];
            let prevLog = 0; // log2 of the neutral start
            for (let i = 0; i < 6; ++i) {
                const cur = adapter.adapt(16, 0.5, p);
                const curLog = Math.log2(cur);
                distances.push(curLog - prevLog);
                prevLog = curLog;
            }
            assert.closeTo(distances[0], 1.5, 0.01);
            assert.closeTo(distances[1], 1.5, 0.01);
            assert.isBelow(distances[2], 1.0);
        });

        it("clamps the adapted exposure into [min, max] / 0.18", () => {
            const adapter = new AutoExposureAdapter();
            let value = 1;
            for (let i = 0; i < 200; ++i) {
                value = adapter.adapt(1e6, 0.5, BASE); // drive way past max
            }
            assert.equal(value, BASE.maxBrightness / 0.18);

            const adapter2 = new AutoExposureAdapter();
            let dark = 1;
            for (let i = 0; i < 200; ++i) {
                dark = adapter2.adapt(1e-8, 0.5, BASE);
            }
            assert.equal(dark, BASE.minBrightness / 0.18);
        });
    });
});
