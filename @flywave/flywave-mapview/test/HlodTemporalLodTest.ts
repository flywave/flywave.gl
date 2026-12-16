/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import { HlodTemporalLodState, HLOD_TEMPORAL_LAG_DEFAULT } from "../src/hlod/HlodTemporalLod";

/** Table cases mirror UE `FTemporalLODState` (`SceneManagement.cpp:93-127`). */
const CASES = [
    { name: "no sample before the lag elapses", time: 0.1, expected: 0 },
    { name: "first sample becomes t1", time: 1.0, expected: 0.5 },
    { name: "second sample shifts t0/t1", time: 1.6, expected: 1 / 6 },
    { name: "blend continues between samples", time: 1.8, expected: 0.5 },
    { name: "next sample interval", time: 2.5, expected: 4 / 9 }
] as const;

const ORIGIN_A: [number, number, number] = [100, 200, 300];
const ORIGIN_B: [number, number, number] = [400, 500, 600];

describe("HlodTemporalLodState (UE FTemporalLODState)", () => {
    it("uses the UE lod.TemporalLag default", () => {
        assert.strictEqual(HLOD_TEMPORAL_LAG_DEFAULT, 0.5);
    });

    it("follows the two-sample blend table", () => {
        const state = new HlodTemporalLodState();
        for (const row of CASES) {
            state.update(row.time, ORIGIN_A);
            assert.closeTo(state.transition(row.time), row.expected, 1e-12, row.name);
        }
    });

    it("keeps the latest camera origin sample", () => {
        const state = new HlodTemporalLodState();
        state.update(0.1, ORIGIN_A);
        state.update(1.0, ORIGIN_B);
        assert.deepEqual([...state.sampleOrigin], [...ORIGIN_B]);
        assert.strictEqual(state.lag, HLOD_TEMPORAL_LAG_DEFAULT);
    });

    it("disabling transitions resets the samples and returns zero", () => {
        const state = new HlodTemporalLodState();
        state.update(0.1, ORIGIN_A);
        state.update(1.0, ORIGIN_B);
        state.update(1.8, ORIGIN_A, true);
        assert.strictEqual(state.transition(1.8), 0);
        assert.strictEqual(state.lag, 0);
        assert.deepEqual([...state.sampleOrigin], [...ORIGIN_A]);
    });

    it("a clock that does not advance past the lag keeps the current samples", () => {
        const state = new HlodTemporalLodState();
        state.update(0, ORIGIN_A);
        state.update(0.6, ORIGIN_A);
        const before = state.transition(0.6);
        state.update(0.6, ORIGIN_B);
        assert.strictEqual(state.transition(0.6), before);
        assert.deepEqual([...state.sampleOrigin], [...ORIGIN_A]);
    });

    it("the blend never leaves [0, 1]", () => {
        const state = new HlodTemporalLodState();
        state.update(0, ORIGIN_A);
        state.update(1, ORIGIN_B);
        assert.strictEqual(state.transition(-10), 0);
        assert.strictEqual(state.transition(10), 1);
    });
});
