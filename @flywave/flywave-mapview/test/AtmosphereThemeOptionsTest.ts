/* Copyright (C) 2025 flywave.gl contributors */

import { ProjectionType } from "@flywave/flywave-geoutils";
import { assert } from "chai";

import { AtmosphereSystem } from "../src/composing/AtmosphereSystem";

/**
 * Guards two uniform-only `theme.atmosphere` knobs on their way from the theme
 * to the nodes that draw them:
 *
 *  - `stars.intensity` → `SkyNode.starsNode.intensity`;
 *  - `sunIntensity` → the sun light's `directIntensity` (direct sunlight only).
 *
 * Both must reach their live uniform on the next frame and must not request a
 * pipeline rebuild (`needsUpdate` disposes + recompiles the whole TSL chain).
 * A theme without the field leaves the current value alone, and a non-finite
 * value must never reach the shader (NaN would black out what it feeds);
 * negative values clamp to 0 instead of subtracting light.
 *
 * No GPU device and no renderer: `updateOptions()` only reads plain fields for
 * these patches, so the system is built from its prototype with those fields
 * stubbed (the real constructor needs a MapView and fetches the moon textures).
 */

interface ThemeKnobHarness {
    system: AtmosphereSystem;
    /** The uniform objects the nodes read. */
    stars: { value: number };
    sun: { value: number };
    /** The clouds take the sun's strength from the atmosphere context. */
    context: { sunIntensity: number };
    vrm: {
        config: { lensFlare: { enabled: boolean }; aerialPerspective: { enabled: boolean } };
        needsUpdate: boolean;
    };
}

function createHarness(): ThemeKnobHarness {
    // Atmosphere off on a planar map: its own reconcile is then a no-op, so
    // any `needsUpdate` below is attributable to the patch under test.
    const vrm = {
        config: { lensFlare: { enabled: false }, aerialPerspective: { enabled: false } },
        needsUpdate: false
    };
    const system = Object.create(AtmosphereSystem.prototype) as AtmosphereSystem;
    const harness: ThemeKnobHarness = {
        system,
        stars: { value: 5e5 },
        sun: { value: 1 },
        context: { sunIntensity: 1 },
        vrm
    };
    Object.assign(system, {
        m_skyNode: { starsNode: { intensity: harness.stars } },
        m_atmosphereLight: { directIntensity: harness.sun },
        m_csmShadowNode: undefined,
        m_atmosphereContext: harness.context,
        m_atmosphereEnabled: false,
        m_shadowCascades: 4,
        m_shadowMapSize: 2048,
        m_shadowFilter: "pcf-soft",
        m_shadowMaxDistance: undefined,
        mapView: {
            projection: { type: ProjectionType.Planar },
            mapRenderingManager: { viewRenderManager: vrm },
            scene: {}
        }
    });
    return harness;
}

const KNOBS = [
    {
        field: "stars",
        /** The engine default: `StarsNodeMaterial.intensity`. */
        defaultValue: 5e5,
        read: (h: ThemeKnobHarness): { value: number } => h.stars,
        patch: (value: unknown): Record<string, unknown> => ({ stars: { intensity: value } })
    },
    {
        field: "sunIntensity",
        /** The engine default: the light's `directIntensity`. */
        defaultValue: 1,
        read: (h: ThemeKnobHarness): { value: number } => h.sun,
        patch: (value: unknown): Record<string, unknown> => ({ sunIntensity: value })
    }
];

for (const knob of KNOBS) {
    describe(`AtmosphereSystem.updateOptions ${knob.field}`, function () {
        it("writes the theme value into the live uniform without a rebuild", function () {
            const harness = createHarness();

            harness.system.updateOptions(knob.patch(3e6));

            assert.strictEqual(knob.read(harness).value, 3e6);
            assert.strictEqual(harness.vrm.needsUpdate, false, "a uniform edit must not rebuild");
        });

        it("applies every later patch to the same uniform", function () {
            const harness = createHarness();

            harness.system.updateOptions(knob.patch(2e6));
            harness.system.updateOptions(knob.patch(0));

            assert.strictEqual(knob.read(harness).value, 0);
        });

        it("leaves the current value alone when the theme does not mention it", function () {
            const harness = createHarness();
            harness.system.updateOptions(knob.patch(2e6));

            harness.system.updateOptions({ clouds: false });

            assert.strictEqual(knob.read(harness).value, 2e6);
        });

        it("clamps a negative value to 0 instead of subtracting light", function () {
            const harness = createHarness();

            harness.system.updateOptions(knob.patch(-5));

            assert.strictEqual(knob.read(harness).value, 0);
        });

        for (const [label, value] of [
            ["NaN", Number.NaN],
            ["Infinity", Number.POSITIVE_INFINITY],
            ["-Infinity", Number.NEGATIVE_INFINITY]
        ] as const) {
            it(`ignores a ${label} value`, function () {
                const harness = createHarness();

                harness.system.updateOptions(knob.patch(value));

                assert.strictEqual(knob.read(harness).value, knob.defaultValue);
            });
        }
    });
}

describe("AtmosphereSystem.updateOptions sunIntensity reaches the clouds' input", function () {
    it("writes the same value into the atmosphere context the cloud shader reads", function () {
        const harness = createHarness();

        harness.system.updateOptions({ sunIntensity: 2.5 });

        assert.strictEqual(harness.sun.value, 2.5);
        assert.strictEqual(harness.context.sunIntensity, 2.5);
    });

    it("a clamped value reaches both the same way", function () {
        const harness = createHarness();

        harness.system.updateOptions({ sunIntensity: -1 });

        assert.strictEqual(harness.sun.value, 0);
        assert.strictEqual(harness.context.sunIntensity, 0);
    });

    it("an ignored value leaves the context alone", function () {
        const harness = createHarness();
        harness.system.updateOptions({ sunIntensity: 2 });

        harness.system.updateOptions({ sunIntensity: Number.NaN });

        assert.strictEqual(harness.sun.value, 2);
        assert.strictEqual(harness.context.sunIntensity, 2);
    });
});
