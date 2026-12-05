/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import { MapViewEnvironment, mergeAtmosphereThemeConfig } from "../src/MapViewEnvironment";

/**
 * `MapViewOptions.atmosphereOptions` is the base layer under the theme's
 * `atmosphere` section: the theme overrides it per key, recursively for nested
 * sections such as `heightFog` (the theme is authoritative over constructor
 * options, as for the other theme sections). These cases pin that contract —
 * swapping the layers or flattening the merge breaks them.
 */
describe("MapViewOptions.atmosphereOptions merge", () => {
    it("returns the base when the theme has no atmosphere section", () => {
        const base = { sunTime: 123, heightFog: { enabled: true } };
        assert.deepEqual(mergeAtmosphereThemeConfig(base, undefined), base);
    });

    it("returns the theme section when no constructor options are given", () => {
        const theme = { heightFog: { enabled: false } };
        assert.deepEqual(mergeAtmosphereThemeConfig(undefined, theme), theme);
    });

    it("returns undefined when neither layer is set", () => {
        assert.isUndefined(mergeAtmosphereThemeConfig(undefined, undefined));
    });

    it("lets the theme override flat keys and keep the rest of the base", () => {
        const merged = mergeAtmosphereThemeConfig(
            { sunTime: 1, sunIntensity: 2, heightFog: { enabled: true } },
            { sunTime: 3 }
        );
        assert.isDefined(merged);
        assert.equal(merged!.sunTime, 3, "theme wins");
        assert.equal(merged!.sunIntensity, 2, "base kept");
        assert.deepEqual(merged!.heightFog, { enabled: true });
    });

    it("merges nested sections per key", () => {
        const merged = mergeAtmosphereThemeConfig(
            { heightFog: { enabled: true, density: 0.01 } },
            { heightFog: { density: 0.02, height: 50 } }
        );
        assert.deepEqual(merged!.heightFog, {
            enabled: true,
            density: 0.02,
            height: 50
        });
    });

    it("does not mutate the inputs", () => {
        const base = { heightFog: { enabled: true, density: 0.01 } };
        const override = { heightFog: { height: 50 } };
        const baseJson = JSON.stringify(base);
        const overrideJson = JSON.stringify(override);
        mergeAtmosphereThemeConfig(base, override);
        assert.equal(JSON.stringify(base), baseJson);
        assert.equal(JSON.stringify(override), overrideJson);
    });

    it("layers the options under the theme inside updateAtmosphere", () => {
        // Pins the call-site direction too: the theme layer must override the
        // constructor options (a swapped argument pair would flip precedence
        // while the helper's own tests above would still pass).
        const harness = Object.create(MapViewEnvironment.prototype) as MapViewEnvironment;
        const captured: unknown[] = [];
        const self = harness as never as Record<string, unknown>;
        self.m_atmosphereOptions = {
            heightFog: { enabled: true, density: 0.01 }
        };
        self.m_atmosphere = { updateOptions: (value: unknown) => captured.push(value) };

        harness.updateAtmosphere({
            heightFog: { density: 0.02, height: 50 }
        });

        assert.equal(captured.length, 1);
        assert.deepEqual(captured[0], {
            heightFog: { enabled: true, density: 0.02, height: 50 }
        });
    });

    it("replaces array sections wholesale", () => {
        // Objects merge per key, but arrays (local fog volumes, priorities)
        // take the override as-is — the theme is authoritative over the
        // constructor base layer.
        const merged = mergeAtmosphereThemeConfig(
            {
                localFogVolumes: [
                    { center: { longitude: 0, latitude: 0, altitude: 0 }, radius: 100 }
                ]
            },
            { localFogVolumes: [] }
        );
        assert.deepEqual(merged!.localFogVolumes, []);
    });

    it("keeps the base value for undefined override keys", () => {
        const merged = mergeAtmosphereThemeConfig(
            { sunTime: 5, heightFog: { enabled: true } },
            { sunTime: undefined, heightFog: undefined }
        );
        assert.equal(merged!.sunTime, 5);
        assert.deepEqual(merged!.heightFog, { enabled: true });
    });
});
