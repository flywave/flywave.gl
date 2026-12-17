/* Copyright (C) 2025 flywave.gl contributors */
/* Port of Unreal Engine's dynamic resolution heuristic
 * (Engine/Private/DynamicResolution.cpp and
 * RenderCore/Private/DynamicRenderScaling.cpp, UE 5.9) — the frame-time
 * driven controller behind r.DynamicRes.*, keeping its model, its defaults
 * and its step-by-step arithmetic. Single budget (UE's "primary screen
 * percentage"): there is one scene pass to scale. */

/**
 * Settings of the heuristic. Field names and defaults follow UE's
 * `DynamicRenderScaling::FHeuristicSettings` and the r.DynamicRes.* cvars.
 */
export interface IDynamicResolutionSettings {
    /**
     * Frame's time budget in milliseconds (r.DynamicRes.FrameTimeBudget).
     * 0 disables the heuristic, like UE's kBudgetMsDisabled.
     */
    frameTimeBudgetMs: number;
    /** Targeted GPU headroom, as a fraction of the budget (r.DynamicRes.TargetedGPUHeadRoomPercentage / 100). */
    targetedHeadRoom: number;
    /** Minimal resolution fraction (r.DynamicRes.MinScreenPercentage / 100). */
    minResolutionFraction: number;
    /** Maximal resolution fraction (r.DynamicRes.MaxScreenPercentage / 100). */
    maxResolutionFraction: number;
    /** Number of frames kept in the history (r.DynamicRes.HistorySize). */
    historySize: number;
    /** Recursive weight of frame N-1 against frame N (r.DynamicRes.FrameWeightExponent). */
    frameWeightExponent: number;
    /**
     * Minimal number of frames between resolution changes
     * (r.DynamicRes.MinResolutionChangePeriod), important to avoid input
     * sample position interferences in the temporal upsample.
     */
    minResolutionChangePeriod: number;
    /** Amortization blend factor when scaling resolution back up (r.DynamicRes.IncreaseAmortizationBlendFactor). */
    increaseAmortizationFactor: number;
    /** Minimal change of the fraction to allow a resolution change (r.DynamicRes.ChangePercentageThreshold / 100). */
    changeThreshold: number;
    /** Maximum number of consecutive frames tolerated over budget (r.DynamicRes.MaxConsecutiveOverBudgetGPUFrameCount). */
    maxConsecutiveOverBudgetFrameCount: number;
}

/** UE's defaults, with r.DynamicRes.FrameTimeBudget set for 60 Hz (UE ships 33.3). */
export const DYNAMIC_RESOLUTION_DEFAULTS: Readonly<IDynamicResolutionSettings> = Object.freeze({
    frameTimeBudgetMs: 1000 / 60,
    // UE: CVarTargetedGPUHeadRoomPercentage = 10.0
    targetedHeadRoom: 0.1,
    // UE: kDefaultMinResolutionFraction / kDefaultMaxResolutionFraction
    minResolutionFraction: 0.5,
    maxResolutionFraction: 1.0,
    // UE: CVarHistorySize = 16
    historySize: 16,
    // UE: CVarFrameWeightExponent = 0.9
    frameWeightExponent: 0.9,
    // UE: CVarFrameChangePeriod = 8
    minResolutionChangePeriod: 8,
    // UE: kDefaultIncreaseAmortizationFactor = 0.9
    increaseAmortizationFactor: 0.9,
    // UE: kDefaultChangeThreshold = 0.02
    changeThreshold: 0.02,
    // UE: CVarMaxConsecutiveOverBudgetGPUFrameCount = 2
    maxConsecutiveOverBudgetFrameCount: 2
});

/** One frame of the history (`FrameHistoryEntry`). */
interface IFrameHistoryEntry {
    /** Resolution fraction the frame was rendered at. */
    resolutionFraction: number;
    /** The frame's measured cost, in milliseconds. */
    frameTimeMs: number;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * UE's dynamic resolution heuristic, ported from
 * `FDynamicResolutionHeuristicProxy`. Feed it one measured frame per call
 * (`pushFrameTime`), then read `resolutionFraction` for the next frame.
 *
 * UE's model (comment kept from its source): this assumes the GPU busy time
 * is directly proportional to ResolutionFraction^2, but in practice this is
 * more `A * ResolutionFraction^2 + B` with `B >= 0` non constant unknown cost
 * such as unscaled post processing, vertex fetching & processing, occlusion
 * queries, shadow map rendering. This assumption means it may drop
 * ResolutionFraction lower than needed, or be slower to increase resolution.
 *
 * What is measured, and how, is the caller's job: `ViewRenderManager` feeds
 * the frame's GPU busy time — the render and compute passes drained from
 * three's timestamp query pools plus the FSR core's own timer (its compute
 * runs outside three's backend) — as `TotalFrameGPUBusyTimeMs` stands in UE.
 * Frame intervals are not usable as a load measure: under vsync they equal the
 * refresh period whether the GPU is idle or saturated. There is accordingly no
 * counterpart of `r.DynamicRes.UseCPUTimeLogic` (UE's legacy game / render
 * thread bound checks, off by default there too).
 */
export class DynamicResolutionHeuristic {
    private readonly m_settings: IDynamicResolutionSettings;

    /** Ring buffer of the last `historySize` frames (`History`). */
    private readonly m_history: IFrameHistoryEntry[] = [];
    /** Index of the most recent entry in the ring buffer, -1 when empty (`PreviousFrameIndex`). */
    private m_previousFrameIndex = -1;
    /** Number of valid entries (`HistorySize`). */
    private m_historyCount = 0;

    /** Fraction the current frame is rendered at (`CurrentFrameResolutionFractions`). */
    private m_currentFraction = 1;
    /** Frames since the fraction last changed (`NumberOfFramesSinceScreenPercentageChange`). */
    private m_framesSinceChange = 0;
    /** Frames whose timing to ignore, e.g. right after a reset (`IgnoreFrameRemainingCount`). */
    private m_ignoreFramesRemaining = 0;

    constructor(settings: Partial<IDynamicResolutionSettings> = {}) {
        this.m_settings = { ...DYNAMIC_RESOLUTION_DEFAULTS, ...settings };
        this.reset();
    }

    /**
     * Replaces the settings (UE re-reads its cvars every frame). The history
     * is kept: it holds measured frame times, which do not depend on the
     * settings. A shrunken `historySize` is honoured by the next refresh,
     * which only browses as many entries as it allows.
     */
    configure(settings: Partial<IDynamicResolutionSettings>): void {
        Object.assign(this.m_settings, settings);
        // A smaller history must not keep browsing stale slots.
        const size = this.historyCapacity;
        if (this.m_history.length > size) {
            // Keep the newest entries, most recent last.
            const keep = this.entriesNewestFirst().slice(0, size).reverse();
            this.m_history.length = 0;
            for (const entry of keep) {
                this.m_history.push(entry);
            }
            this.m_previousFrameIndex = this.m_history.length - 1;
            this.m_historyCount = Math.min(this.m_historyCount, size);
        }
    }

    /** The ring's capacity: the configured history size, at least one. */
    private get historyCapacity(): number {
        return Math.max(1, Math.floor(this.m_settings.historySize));
    }

    /** The valid entries, most recent first. */
    private entriesNewestFirst(): IFrameHistoryEntry[] {
        const out: IFrameHistoryEntry[] = [];
        for (let i = 0; i < this.m_historyCount; i++) {
            out.push(this.getPreviousFrameEntry(i));
        }
        return out;
    }

    /** The settings in force. */
    get settings(): Readonly<IDynamicResolutionSettings> {
        return this.m_settings;
    }

    /** UE's `ResetInternal`: forget the history and start over at full resolution. */
    reset(): void {
        this.m_previousFrameIndex = -1;
        this.m_historyCount = 0;
        this.m_history.length = 0;
        this.m_framesSinceChange = 0;
        this.m_currentFraction = 1;
        // Ignore the previous frame's timing: it was measured across a stall
        // (tab switch, first frame, graph rebuild), not at this fraction.
        this.m_ignoreFramesRemaining = 1;
    }

    /** The resolution fraction to render the next frame at. */
    get resolutionFraction(): number {
        return this.m_currentFraction;
    }

    /** Whether the heuristic can change the resolution this frame (diagnostics). */
    get canChangeResolution(): boolean {
        return this.m_framesSinceChange >= this.m_settings.minResolutionChangePeriod;
    }

    /** Valid frames in the history (diagnostics). */
    get historySize(): number {
        return this.m_historyCount;
    }

    /**
     * Records a frame. UE splits this into `CreateNewPreviousFrameTimings`
     * (append the measurement) and `RefreshCurrentFrameResolutionFraction`
     * (derive the next fraction); both run once per frame, so they are one
     * call here.
     *
     * @param frameTimeMs - The frame's measured cost, in milliseconds
     */
    pushFrameTime(frameTimeMs: number): void {
        this.recordFrame(frameTimeMs);
        this.refreshFraction();
    }

    /** `CreateNewPreviousFrameTimings_RenderThread`. */
    private recordFrame(frameTimeMs: number): void {
        // Early return if want to ignore frames.
        if (this.m_ignoreFramesRemaining > 0) {
            this.m_ignoreFramesRemaining--;
            return;
        }
        const size = this.historyCapacity;
        // Update history state.
        const index = (this.m_previousFrameIndex + 1) % size;
        this.m_history[index] = {
            resolutionFraction: this.m_currentFraction,
            frameTimeMs
        };
        this.m_previousFrameIndex = index;
        this.m_historyCount = Math.min(this.m_historyCount + 1, size);
    }

    /** `RefreshCurrentFrameResolutionFraction_RenderThread`, single budget. */
    private refreshFraction(): void {
        const s = this.m_settings;
        // Global constants.
        const maxConsecutiveOverBudgetFrameCount = Math.max(
            s.maxConsecutiveOverBudgetFrameCount,
            2
        );
        const canChangeResolution = this.m_framesSinceChange >= s.minResolutionChangePeriod;

        // New resolution fraction to use for this frame. Starts at the
        // current one, so an empty history keeps rendering at it.
        let newFraction = this.m_currentFraction;

        // Whether there is an over budget panic (`bGlobalGPUOverBudgetPanic`).
        let overBudgetPanic = false;

        const budgetMs = s.frameTimeBudgetMs;
        const budgetHistorySize = Math.min(this.m_historyCount, this.historyCapacity);

        // Early return if not enough data to work with.
        if (budgetHistorySize > 0 && budgetMs > 0) {
            const budgetTargetMs = budgetMs * (1 - s.targetedHeadRoom);

            // UE: NewFrameResolutionFraction = 0.0f — a weighted MEAN over the
            // history, accumulated from zero.
            newFraction = 0;

            // Total weight of newFraction.
            let totalWeight = 0;
            // Frame weight.
            let weight = 1;
            // Number of consecutive frames that have been over budget.
            let consecutiveOverBudgetFrameCount = 0;
            // Whether to continue browsing the frame history.
            let carryOnBrowsingFrameHistory = true;
            // Number of frames browsed.
            let frameCount = 0;

            for (
                let browsingFrameId = 0;
                browsingFrameId < budgetHistorySize && carryOnBrowsingFrameHistory;
                browsingFrameId++
            ) {
                const entry = this.getPreviousFrameEntry(browsingFrameId);
                const frameTimeMs = entry.frameTimeMs;

                // Whether the frame is over budget.
                const hasOverBudget = frameTimeMs > budgetMs;

                // Look if this is multiple consecutive over budget frames.
                if (hasOverBudget) {
                    consecutiveOverBudgetFrameCount++;

                    // Max number of over budget frames where reached: ignore
                    // frames in history that happen before consecutive over
                    // budget frames.
                    if (consecutiveOverBudgetFrameCount === maxConsecutiveOverBudgetFrameCount) {
                        carryOnBrowsingFrameHistory = false;
                    }
                } else {
                    consecutiveOverBudgetFrameCount = 0;
                }

                // Estimate the suggested resolution fraction that could have
                // been used (quadratic model: cost scales with fraction²).
                const suggestedFraction =
                    Math.sqrt(budgetTargetMs / frameTimeMs) * entry.resolutionFraction;

                newFraction += suggestedFraction * weight;
                totalWeight += weight;
                frameCount++;

                weight *= s.frameWeightExponent;
            }

            newFraction /= totalWeight;

            // If immediate previous frames were over budget, react immediately.
            overBudgetPanic = frameCount > 0 && consecutiveOverBudgetFrameCount === frameCount;

            // If over budget, reset history size so that this frame really
            // behaves as a first frame after a history reset.
            if (overBudgetPanic) {
                this.m_historyCount = 0;
                this.m_previousFrameIndex = -1;
            }
            // If not immediately over budget, refine the new resolution fraction.
            else {
                // If scaling the resolution, look if this is above a threshold
                // compared to the current one (`DoesResolutionChangeEnough`).
                if (
                    !this.doesResolutionChangeEnough(
                        this.m_currentFraction,
                        newFraction,
                        canChangeResolution
                    )
                ) {
                    newFraction = this.m_currentFraction;
                }

                // If scaling the resolution up, amortize to avoid oscillations.
                if (newFraction > this.m_currentFraction) {
                    newFraction =
                        this.m_currentFraction +
                        (newFraction - this.m_currentFraction) * s.increaseAmortizationFactor;
                }
            }

            // Clamp resolution fraction.
            newFraction = clamp(newFraction, s.minResolutionFraction, s.maxResolutionFraction);
        }

        // Update the current frame's resolution fraction.
        {
            // The change threshold avoids very small changes.
            const wouldBeWorthChangingRes = this.m_currentFraction !== newFraction;

            // Do not change resolution too often to avoid interferences with
            // temporal sub pixel samples in the upsample — unless the last
            // frames were all over budget, which reacts immediately.
            this.m_framesSinceChange =
                wouldBeWorthChangingRes && (canChangeResolution || overBudgetPanic)
                    ? 0
                    : this.m_framesSinceChange + 1;
            if (wouldBeWorthChangingRes && (canChangeResolution || overBudgetPanic)) {
                this.m_currentFraction = newFraction;
            }
        }
    }

    /** `GetPreviousFrameEntry`: the n-th most recent history entry. */
    private getPreviousFrameEntry(browsingFrameId: number): IFrameHistoryEntry {
        const size = Math.max(this.m_history.length, 1);
        const index = (((this.m_previousFrameIndex - browsingFrameId) % size) + size) % size;
        return this.m_history[index];
    }

    /** `FHeuristicSettings::DoesResolutionChangeEnough`. */
    private doesResolutionChangeEnough(
        currentFraction: number,
        newFraction: number,
        canChangeResolution: boolean
    ): boolean {
        const { changeThreshold, minResolutionFraction, maxResolutionFraction } = this.m_settings;
        if (changeThreshold === 0) {
            return true;
        }

        const increaseThreshold = currentFraction * (1 + changeThreshold);
        const decreaseThreshold = currentFraction * (1 - changeThreshold);
        return (
            canChangeResolution &&
            (newFraction > increaseThreshold ||
                newFraction < decreaseThreshold ||
                (newFraction !== currentFraction && newFraction === minResolutionFraction) ||
                (newFraction !== currentFraction && newFraction === maxResolutionFraction))
        );
    }
}
