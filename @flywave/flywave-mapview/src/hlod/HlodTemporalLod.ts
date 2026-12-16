/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Stateless temporal LOD transition, ported line by line from UE 5.8.4
 * `FTemporalLODState` (`SceneManagement.cpp:93-127`, declaration in
 * `SceneManagement.h:87-106`).
 *
 * UE keeps two camera-origin samples and their times. A new sample replaces the
 * older pair only once `time1 < now - lag`; the blend factor is then
 * `(now - lag - time0) / (time1 - time0)`, clamped to `[0, 1]`. With no lag the
 * transition is disabled and returns 0. `lod.TemporalLag` defaults to 0.5 s
 * (`SceneManagement.cpp:28-30`).
 *
 * `GetTemporalLODTransition` drives both sides of a dithered hand-over: the
 * fading-out primitive uses `T` and the fading-in primitive uses `T - 1`
 * (`SceneVisibility.cpp:5164-5167`, `MaterialTemplate.ush:4494-4497`). The
 * caller, not this state, decides which tiles are fading.
 */

/** UE `lod.TemporalLag` default, in seconds (`SceneManagement.cpp:28-30`). */
export const HLOD_TEMPORAL_LAG_DEFAULT = 0.5;

export class HlodTemporalLodState {
    private m_time0 = 0;
    private m_time1 = 0;
    private m_lag = 0;
    private m_origin0: readonly [number, number, number] = [0, 0, 0];
    private m_origin1: readonly [number, number, number] = [0, 0, 0];

    /**
     * UE `FTemporalLODState::UpdateTemporalLODTransition`.
     *
     * @param time - render time in seconds
     * @param origin - camera origin in the same coordinate frame for both samples
     * @param disabled - UE `View.bDisableDistanceBasedFadeTransitions`
     */
    update(
        time: number,
        origin: readonly [number, number, number],
        disabled: boolean = false
    ): void {
        let ok = false;
        if (!disabled) {
            ok = true;
            this.m_lag = HLOD_TEMPORAL_LAG_DEFAULT;
            if (this.m_time1 < time - this.m_lag) {
                if (this.m_time0 < this.m_time1) {
                    this.m_origin0 = this.m_origin1;
                    this.m_time0 = this.m_time1;
                }
                this.m_origin1 = origin;
                this.m_time1 = time;
                if (this.m_time1 <= this.m_time0) {
                    ok = false;
                }
            }
        }
        if (!ok) {
            this.m_origin0 = origin;
            this.m_origin1 = origin;
            this.m_time0 = time;
            this.m_time1 = time;
            this.m_lag = 0;
        }
    }

    /** UE `FTemporalLODState::GetTemporalLODTransition`. */
    transition(time: number): number {
        if (this.m_lag === 0) {
            return 0;
        }
        const span = this.m_time1 - this.m_time0;
        if (!(span > 0)) {
            return 0;
        }
        const value = (time - this.m_lag - this.m_time0) / span;
        return Math.min(1, Math.max(0, value));
    }

    /** Camera sample that the current blend factor is measured against. */
    get sampleOrigin(): readonly [number, number, number] {
        return this.m_origin1;
    }

    /** Diagnostic: the active lag (0 while the transition is disabled). */
    get lag(): number {
        return this.m_lag;
    }

    /** Time of the newest camera sample (`TemporalLODTime[1]`). */
    get sampleTime(): number {
        return this.m_time1;
    }
}
