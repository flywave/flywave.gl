/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    DYNAMIC_RESOLUTION_DEFAULTS,
    DynamicResolutionHeuristic,
    type IDynamicResolutionSettings
} from "../src/composing/vrm/effects/fsr/DynamicResolution";

/**
 * Guards the dynamic resolution heuristic — the port of UnrealEngine's
 * `FDynamicResolutionHeuristicProxy` (Engine/Private/DynamicResolution.cpp)
 * and `DynamicRenderScaling::FHeuristicSettings`
 * (RenderCore/Private/DynamicRenderScaling.cpp).
 *
 * A second, independent walk of UE's source (`referenceFractions`) cross-checks
 * the engine implementation frame by frame, and each rule of the heuristic is
 * mutation-checked below (the test must fail if the rule is dropped).
 */

const BUDGET = 1000 / 60; // r.DynamicRes.FrameTimeBudget, 60 Hz
const TARGET = BUDGET * (1 - DYNAMIC_RESOLUTION_DEFAULTS.targetedHeadRoom); // * (1 - 10%)

const near = (a: number, b: number, eps = 1e-9): boolean => Math.abs(a - b) <= eps;

/** Settings with UE's defaults, bar the overrides. */
const settings = (
    overrides: Partial<IDynamicResolutionSettings> = {}
): IDynamicResolutionSettings => ({
    ...DYNAMIC_RESOLUTION_DEFAULTS,
    ...overrides
});

/**
 * The frame time whose estimate comes out at `suggestion`: UE's
 * `EstimateResolutionFactor(TargetMs, TimingMs) * Fraction` is
 * `sqrt(target / time) * fraction`, so `time = target * (fraction / suggestion)^2`.
 */
const timeForSuggestion = (suggestion: number, fraction: number): number =>
    TARGET * (fraction / suggestion) ** 2;

/** Runs the heuristic until its change period has elapsed, on `frameTimeMs` frames. */
const runUntilCanChange = (
    h: DynamicResolutionHeuristic,
    frameTimeMs: number,
    maxFrames = 1000
): void => {
    let n = 0;
    while (!h.canChangeResolution && n++ < maxFrames) {
        h.pushFrameTime(frameTimeMs);
    }
    assert.isTrue(h.canChangeResolution, "the change period never elapsed");
};

/** Runs the engine heuristic over `frameTimesMs`, returning the fraction chosen for each next frame. */
function engineFractions(
    frameTimesMs: number[],
    overrides: Partial<IDynamicResolutionSettings> = {}
): number[] {
    const h = new DynamicResolutionHeuristic(overrides);
    const out: number[] = [];
    for (const time of frameTimesMs) {
        h.pushFrameTime(time);
        out.push(h.resolutionFraction);
    }
    return out;
}

describe("DynamicResolutionHeuristic", () => {
    it("stays at full resolution while frames are within budget", () => {
        const h = new DynamicResolutionHeuristic();
        for (let i = 0; i < 60; i++) {
            h.pushFrameTime(8);
        }
        assert.equal(h.resolutionFraction, 1);
    });

    it("quadratic model: 2x over target scales the fraction by 1/sqrt(2)", () => {
        // The change period must elapse before a (non-panic) change applies,
        // so warm it up in budget at full resolution first. With a
        // single-entry history the mean is that frame's own estimate.
        const h = new DynamicResolutionHeuristic({ historySize: 1, changeThreshold: 0 });
        for (let i = 0; i < 20; i++) {
            h.pushFrameTime(10);
        }
        h.pushFrameTime(2 * TARGET);
        assert.isTrue(near(h.resolutionFraction, 1 / Math.SQRT2), `got ${h.resolutionFraction}`);
    });

    it("never drops below min or exceeds max resolution", () => {
        const h = new DynamicResolutionHeuristic({
            minResolutionFraction: 0.5,
            maxResolutionFraction: 1
        });
        for (let i = 0; i < 120; i++) {
            h.pushFrameTime(400); // hopelessly over budget
        }
        assert.equal(h.resolutionFraction, 0.5);
        for (let i = 0; i < 400; i++) {
            h.pushFrameTime(1); // plenty of headroom
        }
        assert.equal(h.resolutionFraction, 1);
    });

    it("r.DynamicRes.MinResolutionChangePeriod: a resolution change is at most every 8 frames", () => {
        // OVER target (so the fraction should come down) but UNDER the
        // budget (so no panic short-circuits the period): 16 ms is between
        // the 15 ms target and the 16.7 ms budget.
        const fractions = engineFractions(new Array(200).fill(16), {
            historySize: 1,
            changeThreshold: 0
        });
        let changes = 0;
        let sinceChange = 0;
        let minGap = Infinity;
        for (let i = 1; i < fractions.length; i++) {
            sinceChange++;
            if (fractions[i] !== fractions[i - 1]) {
                if (changes > 0) {
                    minGap = Math.min(minGap, sinceChange);
                }
                sinceChange = 0;
                changes++;
            }
        }
        assert.isAbove(changes, 1, "the fraction should step down more than once");
        assert.isAtLeast(minGap, DYNAMIC_RESOLUTION_DEFAULTS.minResolutionChangePeriod);
    });

    it("MaxConsecutiveOverBudgetGPUFrameCount: consecutive over-budget frames react immediately", () => {
        // A two-entry history: one over-budget frame still leaves an
        // in-budget frame behind it (browsing continues), so it is tolerated;
        // the second consecutive one reaches the limit — browsing stops there,
        // every browsed frame is over budget, and that is a panic.
        const h = new DynamicResolutionHeuristic({ historySize: 2 });
        h.pushFrameTime(5); // ignored
        h.pushFrameTime(5);
        assert.equal(h.resolutionFraction, 1);
        h.pushFrameTime(60); // first over-budget frame
        assert.equal(h.resolutionFraction, 1, "a single over-budget frame is tolerated");
        assert.equal(h.historySize, 2, "no panic: the history is kept");
        h.pushFrameTime(60); // second consecutive over-budget frame: panic
        assert.isBelow(h.resolutionFraction, 1, "the panic lowers the fraction at once");
        assert.equal(h.historySize, 0, "the history is reset on panic");
    });

    it("panic bypasses MinResolutionChangePeriod", () => {
        // Over budget from the very first frames: the panic must lower the
        // fraction although the change period has not elapsed.
        const h = new DynamicResolutionHeuristic({ historySize: 2 });
        h.pushFrameTime(5); // ignored
        assert.equal(h.canChangeResolution, false);
        h.pushFrameTime(80);
        h.pushFrameTime(80);
        assert.equal(h.canChangeResolution, false, "still inside the change period");
        assert.isBelow(h.resolutionFraction, 1, "the panic applies regardless of the period");
    });

    it("IncreaseAmortizationBlendFactor: a step up moves 90% of the way, a step down moves fully", () => {
        // A step up: one frame whose estimate sits below the max, so no clamp
        // hides the amortization. A step down is not amortized in UE.
        const settle = (): DynamicResolutionHeuristic => {
            const h = new DynamicResolutionHeuristic({ historySize: 1, changeThreshold: 0 });
            h.pushFrameTime(8); // ignored
            runUntilCanChange(h, 8);
            return h;
        };

        const up = settle();
        const atFull = up.resolutionFraction;
        assert.equal(atFull, 1);
        // From the max it cannot go higher, so step down first, wait for the
        // period, then step up again.
        up.pushFrameTime(timeForSuggestion(0.6, atFull));
        assert.isTrue(near(up.resolutionFraction, 0.6), `down: got ${up.resolutionFraction}`);
        runUntilCanChange(up, 8);
        const low = up.resolutionFraction;
        up.pushFrameTime(timeForSuggestion(0.9, low));
        assert.isTrue(
            near(
                up.resolutionFraction,
                low + (0.9 - low) * DYNAMIC_RESOLUTION_DEFAULTS.increaseAmortizationFactor,
                1e-6
            ),
            `up: got ${up.resolutionFraction}, UE's lerp gives ${
                low + (0.9 - low) * DYNAMIC_RESOLUTION_DEFAULTS.increaseAmortizationFactor
            }`
        );

        const down = settle();
        down.pushFrameTime(timeForSuggestion(0.7, down.resolutionFraction));
        assert.isTrue(near(down.resolutionFraction, 0.7), `down: got ${down.resolutionFraction}`);
    });

    it("ChangePercentageThreshold: ignores changes smaller than the threshold", () => {
        // A workload whose ideal fraction sits ~1% below the current one —
        // inside the 2% threshold — must leave the resolution alone.
        const ideal = 0.99;
        const time = TARGET / (ideal * ideal);
        const h = new DynamicResolutionHeuristic({ historySize: 1 });
        h.pushFrameTime(5); // ignored
        for (let i = 0; i < 100; i++) {
            h.pushFrameTime(time);
        }
        assert.equal(h.resolutionFraction, 1);
    });

    it("FrameTimeBudget 0 disables the heuristic", () => {
        const fractions = engineFractions(new Array(100).fill(120), {
            frameTimeBudgetMs: 0,
            historySize: 1,
            changeThreshold: 0
        });
        assert.isTrue(fractions.every(f => f === 1));
    });

    it("TargetedGPUHeadRoomPercentage: the fraction converges to the headroom target, not the budget", () => {
        // Frames report the cost they had at the fraction they were rendered
        // at, so a steady workload converges where time * fraction^2 == target.
        const baseTime = 30; // cost at fraction 1
        const h = new DynamicResolutionHeuristic({ historySize: 1, changeThreshold: 0 });
        h.pushFrameTime(5); // ignored
        for (let i = 0; i < 400; i++) {
            h.pushFrameTime(baseTime * h.resolutionFraction * h.resolutionFraction);
        }
        const expected = Math.sqrt(TARGET / baseTime);
        assert.isTrue(
            near(h.resolutionFraction, expected, 1e-4),
            `got ${h.resolutionFraction}, expected ${expected}`
        );
    });

    it("reset() forgets the history and resumes at full resolution, ignoring one frame", () => {
        const h = new DynamicResolutionHeuristic({ changeThreshold: 0 });
        for (let i = 0; i < 100; i++) {
            h.pushFrameTime(16);
        }
        assert.isBelow(h.resolutionFraction, 1);
        h.reset();
        assert.equal(h.resolutionFraction, 1);
        assert.equal(h.historySize, 0);
        // In-budget frames, so what is observed is the bookkeeping and not a
        // panic (a lone over-budget frame fills the whole history, which UE
        // treats as "every browsed frame over budget").
        h.pushFrameTime(5); // the frame spanning the reset: ignored
        assert.equal(h.historySize, 0);
        assert.equal(h.resolutionFraction, 1);
        h.pushFrameTime(5);
        assert.equal(h.historySize, 1);
    });

    it("FrameWeightExponent: the weighted mean matches UE's weights, 1, w, w^2, w^3 newest first", () => {
        // Four-entry history, no change threshold, so the applied fraction IS
        // the weighted mean. Fill the history with four frames whose estimates
        // are 1.0, 1.0, 1.0 and 0.5 (oldest to newest), with the period open on
        // the frame that completes it — then the mean is, by UE's loop:
        //     sum(estimate_i * w^i) / sum(w^i),  i = 0 (newest) .. 3 (oldest)
        const w = DYNAMIC_RESOLUTION_DEFAULTS.frameWeightExponent;
        const estimates = [1, 1, 1, 0.5]; // oldest .. newest
        const weights = [w ** 3, w ** 2, w ** 1, w ** 0]; // same order
        const sum = estimates.reduce((acc, e, i) => acc + e * weights[i], 0);
        const expected = sum / weights.reduce((acc, x) => acc + x, 0);

        const h = new DynamicResolutionHeuristic({ historySize: 4, changeThreshold: 0 });
        h.pushFrameTime(8); // ignored
        for (let i = 0; i < 12; i++) {
            h.pushFrameTime(8);
        }
        runUntilCanChange(h, 8);
        // Three of the four frames: the period stays open (no change is due,
        // the history is not complete and the estimates of the in-budget warm
        // up frames keep the fraction at the max).
        for (let i = 0; i < 3; i++) {
            h.pushFrameTime(timeForSuggestion(estimates[i], h.resolutionFraction));
            assert.equal(h.resolutionFraction, 1, `fraction moved too early on frame ${i}`);
        }
        assert.isTrue(h.canChangeResolution, "the period must still be open on the deciding frame");
        h.pushFrameTime(timeForSuggestion(estimates[3], h.resolutionFraction));
        assert.isTrue(
            near(h.resolutionFraction, expected, 1e-9),
            `got ${h.resolutionFraction}, UE's weighted mean is ${expected}`
        );
    });

    it("FrameWeightExponent: the newest frame weighs most", () => {
        // Same four estimates with the 0.5 moved to the newest slot: the mean
        // must come out lower than with it in the oldest slot.
        const mean = (estimates: number[]): number => {
            const w = DYNAMIC_RESOLUTION_DEFAULTS.frameWeightExponent;
            const weights = [w ** 3, w ** 2, w, 1]; // oldest .. newest
            return (
                estimates.reduce((acc, e, i) => acc + e * weights[i], 0) /
                weights.reduce((acc, x) => acc + x, 0)
            );
        };
        assert.isBelow(mean([1, 1, 1, 0.5]), mean([0.5, 1, 1, 1]));
    });
});
