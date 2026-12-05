/* Copyright (C) 2025 flywave.gl contributors */

import { ProjectionType } from "@flywave/flywave-geoutils";
import { assert } from "chai";
import { Vector3, Vector4 } from "three/webgpu";

import { AtmosphereSystem } from "../src/composing/AtmosphereSystem";

/**
 * Guards the `atmosphere.heightFog` theme section on its way to the context
 * uniforms:
 *
 *  - every numeric/color parameter is a LIVE uniform write (`updateHeightFog`)
 *    and must never set `vrm.needsUpdate` — slider edits must not rebuild the
 *    pipeline;
 *  - non-finite or malformed values are ignored (the previous value stays);
 *  - the `enabled` flip is structural: it goes through
 *    `applyAtmosphereEnabled`, which reconciles `vrm.config.heightFog.enabled`
 *    and forces exactly one rebuild.
 *
 * No GPU: the harness builds the system from its prototype with those private
 * fields stubbed (same trick as AtmosphereThemeOptionsTest — the real
 * constructor needs a MapView and fetches moon textures).
 */

interface FakeVrmConfig {
    lensFlare: { enabled: boolean };
    aerialPerspective: { enabled: boolean };
    clouds: { enabled: boolean };
    heightFog: { enabled: boolean; shadows?: boolean };
    localFogVolumes: { enabled: boolean };
}

interface Harness {
    system: AtmosphereSystem;
    self: Record<string, unknown>;
    params: Vector4;
    params2: Vector4;
    params3: Vector4;
    secondParams: Vector4;
    inscattering: Vector3;
    directional: Vector3;
    vrmConfig: FakeVrmConfig;
    vrm: { config: FakeVrmConfig; needsUpdate: boolean };
    updates: () => number;
}

function createHarness(atmosphereEffective: boolean): Harness {
    const system = Object.create(AtmosphereSystem.prototype) as AtmosphereSystem;
    const self = system as unknown as Record<string, unknown>;
    const vrmConfig: FakeVrmConfig = {
        lensFlare: { enabled: atmosphereEffective },
        aerialPerspective: { enabled: atmosphereEffective },
        clouds: { enabled: false },
        heightFog: { enabled: false },
        localFogVolumes: { enabled: false }
    };
    const vrm: Harness["vrm"] = { config: vrmConfig, needsUpdate: false };
    let updateCount = 0;
    const params = new Vector4();
    const params2 = new Vector4(0, 1, 0.5, 1000);
    const params3 = new Vector4(50000, 0, 0, 0);
    const secondParams = new Vector4();
    const inscattering = new Vector3();
    const directional = new Vector3();

    Object.assign(system, {
        m_atmosphereEnabled: atmosphereEffective,
        m_cloudsEnabled: false,
        m_heightFogEnabled: false,
        m_heightFogDensity: 6e-4,
        m_heightFogHeight: 20,
        m_heightFogFalloff: 0.02,
        m_heightFogStartDistance: 0,
        m_heightFogEndDistance: 0,
        m_heightFogMaxOpacity: 1,
        m_heightFogInscatteringColor: { r: 0.4, g: 0.47, b: 0.55 },
        m_heightFogDirectionalColor: { r: 1, g: 0.94, b: 0.87 },
        m_heightFogPhaseG: 0.7,
        m_heightFogDirectionalStartDistance: 1000,
        m_heightFogSkyDistance: 50000,
        m_heightFogShadows: true,
        m_heightFogSecondDensity: 0,
        m_heightFogSecondFalloff: 0.02,
        m_heightFogSecondHeightOffset: 0,
        m_localFogVolumeInstances: [],
        m_atmosphereContext: {
            heightFogParams: { value: params },
            heightFogParams2: { value: params2 },
            heightFogParams3: { value: params3 },
            heightFogSecondParams: { value: secondParams },
            heightFogInscattering: { value: inscattering },
            heightFogDirectional: { value: directional }
        },
        m_shadowCascades: 4,
        m_shadowMapSize: 2048,
        m_shadowFilter: "pcf-soft",
        m_shadowMaxDistance: undefined,
        m_csmShadowNode: undefined,
        m_atmosphereLight: undefined,
        mapView: {
            projection: { type: ProjectionType.Spherical },
            mapRenderingManager: { viewRenderManager: vrm },
            scene: {},
            shadowsEnabled: true,
            update: () => void updateCount++
        }
    });
    return {
        system,
        self,
        params,
        params2,
        params3,
        secondParams,
        inscattering,
        directional,
        vrmConfig,
        vrm,
        updates: () => updateCount
    };
}

/** Config where every atmosphere flag is already reconciled except heightFog. */
function fullyReconciled(harness: Harness, heightFogEnabled: boolean): void {
    harness.vrmConfig.lensFlare.enabled = atmosphereOn(harness);
    harness.vrmConfig.aerialPerspective.enabled = atmosphereOn(harness);
    harness.vrmConfig.clouds.enabled = false;
    harness.vrmConfig.heightFog.enabled = heightFogEnabled;
    harness.self.m_heightFogEnabled = heightFogEnabled;
}

function atmosphereOn(harness: Harness): boolean {
    return harness.self.m_atmosphereEnabled === true;
}

describe("Atmosphere height fog", () => {
    describe("uniform-only parameter sync", () => {
        it("writes the provided parameters into the context uniforms without a rebuild", () => {
            const harness = createHarness(true);
            const apply = (fog: unknown): void =>
                (
                    harness.system as never as {
                        updateHeightFog(fog: unknown): void;
                    }
                ).updateHeightFog(fog);

            apply({
                enabled: true,
                density: 0.01,
                height: 35,
                falloff: 0.1,
                startDistance: 500,
                endDistance: 8000,
                maxOpacity: 0.8,
                inscatteringColor: "#ffb060",
                directionalInscatteringColor: "#ffffff",
                phaseG: 0.7,
                directionalInscatteringStartDistance: 200,
                skyDistance: 60000
            });

            assert.deepEqual(
                [harness.params.x, harness.params.y, harness.params.z, harness.params.w],
                [0.01, 0.1, 35, 500]
            );
            assert.deepEqual(
                [harness.params2.x, harness.params2.y, harness.params2.z, harness.params2.w],
                [8000, 0.8, 0.7, 200]
            );
            assert.equal((harness.params3 as Vector4).x, 60000, "sky distance uniform");
            // "#ffb060" through ColorManagement lands on the linear components
            // of that color — assert relative ordering instead of raw values.
            assert.isTrue(harness.inscattering.x > harness.inscattering.z);
            assert.equal(harness.directional.x, 1);
            // Uniform-only: no pipeline rebuild, no extra mapView.update.
            assert.equal(harness.vrm.needsUpdate, false);
            assert.equal(harness.updates(), 0);
        });

        it("keeps the previous value on non-finite input and clamps negatives", () => {
            const harness = createHarness(true);
            const apply = (fog: unknown): void =>
                (
                    harness.system as never as {
                        updateHeightFog(fog: unknown): void;
                    }
                ).updateHeightFog(fog);

            apply({ density: 0.01 });
            apply({ density: Number.NaN, falloff: -5, height: Number.POSITIVE_INFINITY });

            assert.equal(harness.params.x, 0.01, "NaN density ignored");
            assert.equal(harness.params.y, 0, "negative falloff clamped to 0");
            assert.equal(harness.params.z, 20, "non-finite height ignored");
            // A malformed color keeps the previous one.
            apply({ inscatteringColor: "not-a-color" });
            assert.isTrue(harness.inscattering.x > 0.3, "fallback color kept");
        });

        it("treats the shadows toggle as structural and the flip as idempotent", () => {
            const harness = createHarness(true);
            const apply = (fog: unknown): void =>
                (
                    harness.system as never as {
                        updateHeightFog(fog: unknown): void;
                    }
                ).updateHeightFog(fog);

            harness.vrm.needsUpdate = false;
            apply({ shadows: false });
            assert.equal(harness.vrm.needsUpdate, true, "shadows flip rebuilds once");
            assert.equal(harness.self.m_heightFogShadows, false);
            // The ViewRenderManager wires the fog node's CSM input from ITS
            // config at rebuild time: without the mirror the rebuild reproduces
            // the same node and the toggle does nothing.
            assert.equal(
                harness.vrm.config.heightFog.shadows,
                false,
                "flag mirrored into the VRM config"
            );

            harness.vrm.needsUpdate = false;
            apply({ shadows: false });
            assert.equal(harness.vrm.needsUpdate, false, "redundant flip is a no-op");

            apply({ density: 0.01, shadows: false });
            assert.equal(harness.vrm.needsUpdate, false, "density stays uniform-only");
        });
    });

    describe("second fog layer (UE SecondFogData)", () => {
        /** Call the private `updateHeightFog` with the given section. */
        function applyHeightFog(harness: Harness, fog: unknown): void {
            (harness.system as never as { updateHeightFog(fog: unknown): void }).updateHeightFog(
                fog
            );
        }

        it("stays out of the fog until a secondFog section configures it", () => {
            const harness = createHarness(true);
            applyHeightFog(harness, { enabled: true, density: 0.01 });
            assert.deepEqual(
                [harness.secondParams.x, harness.secondParams.y, harness.secondParams.z],
                [0, 0.02, 20],
                "density 0 (off), UE falloff default, base at the first fog's height"
            );
        });

        it("resolves the layer height as first height + FogHeightOffset (SceneCore.cpp)", () => {
            const harness = createHarness(true);
            applyHeightFog(harness, {
                height: 35,
                secondFog: { density: 0.0003, falloff: 0.004, heightOffset: 150 }
            });
            assert.deepEqual(
                [harness.secondParams.x, harness.secondParams.y, harness.secondParams.z],
                [0.0003, 0.004, 185]
            );
        });

        it("applies UE ClampToValidRanges: density 0..1, falloff 0..0.2 (per meter)", () => {
            const harness = createHarness(true);
            applyHeightFog(harness, { secondFog: { density: 5, falloff: 3 } });
            assert.equal(harness.secondParams.x, 1, "FogDensity clamped to 10 UI units = 1/m");
            assert.equal(harness.secondParams.y, 0.2, "FogHeightFalloff clamped to 2 UI units");
            applyHeightFog(harness, { secondFog: { density: -1, falloff: -0.5 } });
            assert.equal(harness.secondParams.x, 0);
            assert.equal(harness.secondParams.y, 0);
        });

        it("keeps the previous value on non-finite input and never rebuilds", () => {
            const harness = createHarness(true);
            harness.vrm.needsUpdate = false;
            applyHeightFog(harness, { secondFog: { density: 0.001, falloff: 0.01 } });
            applyHeightFog(harness, {
                secondFog: {
                    density: Number.NaN,
                    falloff: Number.POSITIVE_INFINITY,
                    heightOffset: "x" as never
                }
            });
            assert.deepEqual(
                [harness.secondParams.x, harness.secondParams.y, harness.secondParams.z],
                [0.001, 0.01, 20]
            );
            assert.equal(harness.vrm.needsUpdate, false, "second fog is uniform-only");
            assert.equal(harness.updates(), 0);
        });
    });

    describe("enabled flip reconcile", () => {
        it("reconciles vrm.config.heightFog.enabled and forces one rebuild", () => {
            const harness = createHarness(true);
            // Every flag already matches except heightFog (false vs desired true).
            fullyReconciled(harness, false);
            harness.self.m_heightFogEnabled = true;

            (
                harness.system as never as {
                    applyAtmosphereEnabled(): void;
                }
            ).applyAtmosphereEnabled();

            assert.equal(harness.vrmConfig.heightFog.enabled, true);
            assert.equal(harness.vrm.needsUpdate, true);
        });

        it("does nothing when the flag is already reconciled", () => {
            const harness = createHarness(true);
            fullyReconciled(harness, true);
            harness.vrm.needsUpdate = false;

            (
                harness.system as never as {
                    applyAtmosphereEnabled(): void;
                }
            ).applyAtmosphereEnabled();

            assert.equal(harness.vrm.needsUpdate, false);
        });

        it("keeps height fog off when the atmosphere is disabled", () => {
            const harness = createHarness(false);
            harness.self.m_heightFogEnabled = true;
            harness.vrmConfig.heightFog.enabled = true;

            (
                harness.system as never as {
                    applyAtmosphereEnabled(): void;
                }
            ).applyAtmosphereEnabled();

            assert.equal(harness.vrmConfig.heightFog.enabled, false);
            assert.equal(harness.vrm.needsUpdate, true);
        });
    });
});
