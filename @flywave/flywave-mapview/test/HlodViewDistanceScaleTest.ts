/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    calculateHlodFovDistanceScale,
    type HlodViewDistanceScaleConfig,
    scaleHlodDistance
} from "../src/hlod/HlodViewDistanceScale";

const CONFIG: HlodViewDistanceScaleConfig = {
    fieldOfViewAffectsHlod: true,
    minAngle: 40,
    maxAngle: 120,
    minAngleScale: 1.0,
    maxAngleScale: 0.5
};

const CASES = [
    { name: "below the minimum angle", fov: 10, expected: 1.0 },
    { name: "at the minimum angle", fov: 40, expected: 1.0 },
    { name: "quarter through the range", fov: 60, expected: 0.875 },
    { name: "half through the range", fov: 80, expected: 0.75 },
    { name: "at the maximum angle", fov: 120, expected: 0.5 },
    { name: "above the maximum angle", fov: 200, expected: 0.5 },
    { name: "non-finite FOV is clamped to the minimum", fov: Number.NaN, expected: 1.0 }
] as const;

describe("HlodViewDistanceScale (UE UnrealEngine.h:414-424)", () => {
    for (const row of CASES) {
        it(`calculateHlodFovDistanceScale: ${row.name}`, () => {
            assert.closeTo(calculateHlodFovDistanceScale(row.fov, CONFIG), row.expected, 1e-12);
        });
    }

    it("returns the max scale when both scales are nearly equal", () => {
        const flat: HlodViewDistanceScaleConfig = { ...CONFIG, minAngleScale: 1, maxAngleScale: 1 };
        assert.strictEqual(calculateHlodFovDistanceScale(80, flat), 1);
    });

    it("does not divide by zero for a degenerate angle range", () => {
        const degenerate: HlodViewDistanceScaleConfig = { ...CONFIG, minAngle: 80, maxAngle: 80 };
        assert.strictEqual(calculateHlodFovDistanceScale(80, degenerate), 0.5);
    });

    it("scales a distance threshold linearly (the squared CVar reduces to scale)", () => {
        assert.closeTo(scaleHlodDistance(900, 0.75), 675, 1e-12);
        assert.closeTo(scaleHlodDistance(900, 1), 900, 1e-12);
    });
});
