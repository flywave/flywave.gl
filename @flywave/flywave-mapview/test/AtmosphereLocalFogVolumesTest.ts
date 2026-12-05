/* Copyright (C) 2025 flywave.gl contributors */

import { ProjectionType } from "@flywave/flywave-geoutils";
import { assert } from "chai";
import { Vector3 } from "three/webgpu";

import { AtmosphereSystem } from "../src/composing/AtmosphereSystem";

/**
 * Guards the `atmosphere.localFogVolumes` theme section on its way to the
 * context instances (UE `LocalFogVolumeCommon.ush` preparation):
 *
 *  - the instance build applies UE's own guards: both-extinctions-zero
 *    volumes are dropped, `SafeFallOff = max(falloff, 1) × 0.01`, radius,
 *    phase and sort-priority clamps;
 *  - the ECEF → unit-sphere transform comes from the local ENU frame;
 *  - the empty ↔ non-empty transition is structural and mirrored into
 *    `vrm.config.localFogVolumes`; every value edit is uniform-only.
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
    vrmConfig: FakeVrmConfig;
    vrm: { config: FakeVrmConfig; needsUpdate: boolean };
    projection: {
        type: ProjectionType;
        projectPoint(geo: unknown, result?: Vector3): Vector3;
        surfaceNormal(): { x: number; y: number; z: number };
    };
}

const EARTH_RADIUS = 6378137;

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
    // A point on the equator where the local ENU frame is exact:
    // up = +X, east = +Y, north = +Z.
    const projection = {
        type: ProjectionType.Spherical,
        projectPoint(_geo: unknown, result: Vector3 = new Vector3()): Vector3 {
            return result.set(EARTH_RADIUS, 0, 0);
        },
        surfaceNormal(): { x: number; y: number; z: number } {
            return { x: 1, y: 0, z: 0 };
        }
    };
    Object.assign(system, {
        m_atmosphereEnabled: atmosphereEffective,
        m_cloudsEnabled: false,
        m_heightFogEnabled: false,
        m_heightFogShadows: true,
        m_localFogVolumeInstances: [],
        m_atmosphereContext: { localFogVolumeInstances: [] },
        m_shadowCascades: 4,
        m_shadowMapSize: 2048,
        m_shadowFilter: "pcf-soft",
        m_shadowMaxDistance: undefined,
        m_csmShadowNode: undefined,
        m_atmosphereLight: undefined,
        m_skyNode: undefined,
        m_skyEnvironmentNode: undefined,
        mapView: {
            projection,
            mapRenderingManager: { viewRenderManager: vrm },
            scene: {},
            shadowsEnabled: true,
            update: () => {}
        }
    });
    return { system, self, vrmConfig, vrm, projection };
}

type PrivateFog = {
    updateLocalFogVolumes(volumes?: unknown): void;
    applyAtmosphereEnabled(): void;
};

const privates = (harness: Harness): PrivateFog => harness.system as never as PrivateFog;

const instanceOf = (harness: Harness): any[] => harness.self.m_localFogVolumeInstances as any[];

const atmosphereOn = (harness: Harness): boolean => harness.self.m_atmosphereEnabled === true;

/** Config where every atmosphere flag matches the desired state. */
function fullyReconciled(harness: Harness): void {
    const effective = atmosphereOn(harness);
    harness.vrmConfig.lensFlare.enabled = effective;
    harness.vrmConfig.aerialPerspective.enabled = effective;
    harness.vrmConfig.clouds.enabled = false;
    harness.vrmConfig.heightFog.enabled = false;
    harness.vrmConfig.localFogVolumes.enabled = effective && instanceOf(harness).length > 0;
}

describe("Atmosphere local fog volumes", () => {
    const volume = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
        center: { longitude: 0, latitude: 0, altitude: 0 },
        radius: 200,
        radialFogDensity: 0.002,
        heightFogDensity: 0.001,
        heightFogFalloff: 500,
        heightFogOffset: 0.1,
        phaseG: 0.2,
        sortPriority: 0,
        fogAlbedo: "#ff0000",
        fogEmissive: "#0000ff",
        ...overrides
    });

    it("builds instances with UE's guards applied", () => {
        const harness = createHarness(true);
        privates(harness).updateLocalFogVolumes([
            volume(),
            // Both extinctions zero: UE skips the volume entirely.
            volume({ radialFogDensity: 0, heightFogDensity: 0 }),
            // Missing values take the documented defaults.
            volume({
                radius: undefined,
                radialFogDensity: undefined,
                heightFogDensity: undefined,
                heightFogFalloff: undefined,
                heightFogOffset: undefined,
                phaseG: undefined,
                sortPriority: undefined
            }),
            // UE's SafeFallOff guard: max(falloff, 1) × 0.01.
            volume({ heightFogFalloff: 0.2, phaseG: 5, sortPriority: 1000 })
        ]);

        const instances = instanceOf(harness);
        assert.equal(instances.length, 3, "zero-density volume dropped");

        const first = instances[0];
        assert.equal(first.radius, 200);
        assert.equal(first.radialFogDensity, 0.002);
        assert.equal(first.heightFogDensity, 0.001);
        assert.equal(first.safeFalloff, 5, "max(500, 1) × 0.01");
        assert.equal(first.heightFogOffset, 0.1);
        assert.equal(first.phaseG, 0.2);
        assert.equal(first.sortPriority, 0);
        assert.closeTo(first.albedo.x, 1, 1e-6, "red albedo");
        assert.closeTo(first.albedo.y, 0, 1e-6);
        assert.closeTo(first.emissive.z, 1, 1e-6, "blue emissive");

        const defaults = instances[1];
        assert.equal(defaults.radius, 100);
        assert.equal(defaults.radialFogDensity, 0.002);
        assert.equal(defaults.heightFogDensity, 0.001);
        assert.equal(defaults.safeFalloff, 10, "default falloff 1000");
        assert.equal(defaults.phaseG, 0.2);
        assert.equal(defaults.sortPriority, 0);

        const guarded = instances[2];
        assert.equal(guarded.safeFalloff, 0.01, "falloff below 1 is clamped");
        assert.equal(guarded.phaseG, 0.99, "phase clamped below the HG singularity");
        assert.equal(guarded.sortPriority, 127, "priority clamped to int8");
    });

    it("builds the inverse transform from the local ENU frame", () => {
        const harness = createHarness(true);
        privates(harness).updateLocalFogVolumes([volume({ radius: 200, rotation: [0, 0, 0] })]);
        const instance = instanceOf(harness)[0];

        // center = (R, 0, 0); local basis is east=+Y, north=+Z, up=+X. The
        // inverse transform maps a world offset (dx, dy, dz) to
        // (dy/r, dz/r, dx/r) in unit-sphere coordinates.
        const local = new Vector3(3, 4, 5).applyMatrix4(instance.invTransform);
        assert.closeTo(local.x, 4 / 200, 1e-9);
        assert.closeTo(local.y, 5 / 200, 1e-9);
        assert.closeTo(local.z, 3 / 200, 1e-9);
    });

    it("keeps the previous instances when the section is untouched", () => {
        const harness = createHarness(true);
        privates(harness).updateLocalFogVolumes([volume()]);
        privates(harness).updateLocalFogVolumes(undefined);
        assert.equal(instanceOf(harness).length, 1);
    });

    it("drops every volume outside the spherical projection", () => {
        const harness = createHarness(true);
        harness.projection.type = ProjectionType.Planar;
        privates(harness).updateLocalFogVolumes([volume()]);
        assert.equal(instanceOf(harness).length, 0);
    });

    describe("structural reconcile", () => {
        it("inserts the pass for the first volume and forces one rebuild", () => {
            const harness = createHarness(true);
            fullyReconciled(harness);

            privates(harness).updateLocalFogVolumes([volume()]);
            privates(harness).applyAtmosphereEnabled();

            assert.equal(harness.vrmConfig.localFogVolumes.enabled, true);
            assert.equal(harness.vrm.needsUpdate, true);
        });

        it("keeps value edits uniform-only while volumes stay present", () => {
            const harness = createHarness(true);
            privates(harness).updateLocalFogVolumes([volume()]);
            fullyReconciled(harness);
            harness.vrm.needsUpdate = false;

            privates(harness).updateLocalFogVolumes([
                volume({ radialFogDensity: 0.01, radius: 500, fogAlbedo: "#00ff00" })
            ]);
            privates(harness).applyAtmosphereEnabled();

            assert.equal(instanceOf(harness).length, 1);
            assert.equal(harness.vrm.needsUpdate, false, "no pipeline rebuild");
        });

        it("removes the pass when the last volume goes away", () => {
            const harness = createHarness(true);
            privates(harness).updateLocalFogVolumes([volume()]);
            fullyReconciled(harness);
            harness.vrm.needsUpdate = false;

            privates(harness).updateLocalFogVolumes([]);
            privates(harness).applyAtmosphereEnabled();

            assert.equal(instanceOf(harness).length, 0);
            assert.equal(harness.vrmConfig.localFogVolumes.enabled, false);
            assert.equal(harness.vrm.needsUpdate, true);
        });

        it("keeps the pass off when the atmosphere is disabled", () => {
            const harness = createHarness(false);
            privates(harness).updateLocalFogVolumes([volume()]);
            harness.vrmConfig.localFogVolumes.enabled = true;

            privates(harness).applyAtmosphereEnabled();

            assert.equal(harness.vrmConfig.localFogVolumes.enabled, false);
            assert.equal(harness.vrm.needsUpdate, true);
        });
    });

    it("is reached from updateOptions", () => {
        const harness = createHarness(true);
        harness.system.updateOptions({ localFogVolumes: [volume()] } as never);
        assert.equal(instanceOf(harness).length, 1);
        assert.equal(harness.vrmConfig.localFogVolumes.enabled, true);
    });
});
