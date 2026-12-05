/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import { AtmosphereSystem } from "../src/composing/AtmosphereSystem";
import {
    SUN_SHADOW_NORMAL_BIAS_MAX,
    SUN_SHADOW_NORMAL_BIAS_MIN,
    computeSunShadowNormalBias
} from "../src/composing/SunShadowNormalBias";

/**
 * The sun-shadow receiver normal bias must be adaptive: a fixed 2 cm bias
 * left shadow acne (diagonal stripes) on facades at grazing sun elevations
 * and on the coarser far cascades. The formula scales with each cascade's
 * shadow texel size and with 1/tan(sun elevation) — the two dimensions
 * UnrealEngine applies to its CSM depth bias (texel-size lerp + slope term).
 *
 * The numbers below come from the fx-atmosphere-3dtiles page at the story
 * sun (17.7 h local solar, elevation ≈ 3.47°, sin ≈ 0.06052) and at noon
 * (≈ 51.66°, sin ≈ 0.78443), with the cascade texel sizes measured there
 * (0.107 / 0.29 / 0.858 / 5.8 m at mapSize 2048).
 */

/** Sun elevation sine at the fx-atmosphere-3dtiles story time (17.7 h). */
const STORY_ELEVATION_SIN = Math.sin((3.47 * Math.PI) / 180);
/** Sun elevation sine at local noon over the same scene. */
const NOON_ELEVATION_SIN = Math.sin((51.66 * Math.PI) / 180);

const CASCADE_TEXEL = [0.107, 0.29, 0.858, 5.8];

function assertApprox(actual: number, expected: number, epsilon: number, label: string): void {
    assert.isTrue(
        Math.abs(actual - expected) <= epsilon,
        `${label}: expected ~${expected}, got ${actual}`
    );
}

describe("SunShadowNormalBias", () => {
    describe("computeSunShadowNormalBias", () => {
        it("scales with the cascade texel size at a grazing sun (story 17.7 h)", () => {
            // Adaptive must clearly differ from the old fixed 2 cm bias — this
            // assertion is the mutation check: reverting to a constant fails it.
            assertApprox(
                computeSunShadowNormalBias(CASCADE_TEXEL[0], STORY_ELEVATION_SIN),
                1.765,
                0.01,
                "cascade 0"
            );
            assertApprox(
                computeSunShadowNormalBias(CASCADE_TEXEL[2], STORY_ELEVATION_SIN),
                14.15,
                0.05,
                "cascade 2"
            );
            assert.notEqual(
                computeSunShadowNormalBias(CASCADE_TEXEL[0], STORY_ELEVATION_SIN),
                0.02
            );
        });

        it("shrinks towards the zenith (noon needs far less bias)", () => {
            assertApprox(
                computeSunShadowNormalBias(CASCADE_TEXEL[0], NOON_ELEVATION_SIN),
                0.0846,
                0.005,
                "cascade 0 at noon"
            );
            assert.isTrue(
                computeSunShadowNormalBias(CASCADE_TEXEL[0], NOON_ELEVATION_SIN) <
                    computeSunShadowNormalBias(CASCADE_TEXEL[0], STORY_ELEVATION_SIN)
            );
        });

        it("clamps the far cascade at a grazing sun to the ceiling", () => {
            const result = computeSunShadowNormalBias(CASCADE_TEXEL[3], STORY_ELEVATION_SIN);
            assert.equal(result, SUN_SHADOW_NORMAL_BIAS_MAX);
            assert.equal(result, 15);
        });

        it("keeps the historical floor at the zenith", () => {
            assert.equal(
                computeSunShadowNormalBias(CASCADE_TEXEL[0], 1),
                SUN_SHADOW_NORMAL_BIAS_MIN
            );
        });

        it("clamps both ends of the range", () => {
            assert.equal(
                computeSunShadowNormalBias(CASCADE_TEXEL[3], 0.05),
                SUN_SHADOW_NORMAL_BIAS_MAX
            );
            assert.equal(
                computeSunShadowNormalBias(1e-6, NOON_ELEVATION_SIN),
                SUN_SHADOW_NORMAL_BIAS_MIN
            );
        });

        it("applies the user scale", () => {
            const base = computeSunShadowNormalBias(CASCADE_TEXEL[0], STORY_ELEVATION_SIN);
            assertApprox(
                computeSunShadowNormalBias(CASCADE_TEXEL[0], STORY_ELEVATION_SIN, 2),
                base * 2,
                0.02,
                "scale 2"
            );
            // A zero scale collapses to the floor, giving A/B access to the
            // "minimum bias" state.
            assert.equal(
                computeSunShadowNormalBias(CASCADE_TEXEL[0], STORY_ELEVATION_SIN, 0),
                SUN_SHADOW_NORMAL_BIAS_MIN
            );
        });

        it("never returns NaN or infinity from degenerate inputs", () => {
            for (const sin of [Number.NaN, Number.POSITIVE_INFINITY, -0.5]) {
                for (const texel of [Number.NaN, Number.NEGATIVE_INFINITY, -1, 0]) {
                    const result = computeSunShadowNormalBias(texel, sin, Number.NaN);
                    assert.isTrue(Number.isFinite(result), `texel=${texel} sin=${sin}`);
                    assert.isTrue(result >= SUN_SHADOW_NORMAL_BIAS_MIN);
                    assert.isTrue(result <= SUN_SHADOW_NORMAL_BIAS_MAX);
                }
            }
        });
    });

    describe("AtmosphereSystem.applyShadowOptions plumbing", () => {
        /**
         * Minimal harness: applyShadowOptions only reads plain fields for this
         * knob (no CSM/light access), so a prototype-built system with stubbed
         * private fields suffices — same trick as AtmosphereThemeOptionsTest.
         */
        function createHarness(): {
            system: AtmosphereSystem;
            self: Record<string, unknown>;
            updateCalls: () => number;
        } {
            const system = Object.create(AtmosphereSystem.prototype) as AtmosphereSystem;
            const self = system as unknown as Record<string, unknown>;
            let updates = 0;
            self.mapView = { update: () => void updates++ };
            self.m_shadowCascades = 4;
            self.m_shadowMapSize = 2048;
            self.m_shadowFilter = "pcf-soft";
            self.m_shadowMaxDistance = undefined;
            self.m_sunShadowNormalBiasScale = 1;
            self.m_csmShadowNode = undefined;
            self.m_atmosphereLight = undefined;
            return { system, self, updateCalls: () => updates };
        }

        it("picks up sunShadowNormalBiasScale and refreshes the frame", () => {
            const { system, self, updateCalls } = createHarness();
            (system as never as { applyShadowOptions(o: unknown): void }).applyShadowOptions({
                sunShadowNormalBiasScale: 2.5
            });
            assert.equal(self.m_sunShadowNormalBiasScale, 2.5);
            assert.equal(updateCalls(), 1);
        });

        it("ignores a redundant patch without forcing an update", () => {
            const { system, self, updateCalls } = createHarness();
            const apply = (o: unknown): void =>
                (system as never as { applyShadowOptions(o: unknown): void }).applyShadowOptions(o);
            apply({ sunShadowNormalBiasScale: 2.5 });
            apply({ sunShadowNormalBiasScale: 2.5 });
            assert.equal(self.m_sunShadowNormalBiasScale, 2.5);
            assert.equal(updateCalls(), 1);
        });

        it("ignores non-positive and non-finite scales", () => {
            const { system, self, updateCalls } = createHarness();
            const apply = (o: unknown): void =>
                (system as never as { applyShadowOptions(o: unknown): void }).applyShadowOptions(o);
            apply({ sunShadowNormalBiasScale: 0 });
            apply({ sunShadowNormalBiasScale: -1 });
            apply({ sunShadowNormalBiasScale: Number.NaN });
            assert.equal(self.m_sunShadowNormalBiasScale, 1);
            assert.equal(updateCalls(), 0);
        });
    });
});
