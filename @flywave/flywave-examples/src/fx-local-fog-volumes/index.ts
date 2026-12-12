/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Local fog volumes — standalone test bed for the UE `ALocalFogVolume` port
 * (`theme.atmosphere.localFogVolumes`, `LocalFogVolumeCommon.ush`).
 *
 * Deliberately separate from the other atmosphere examples: no clouds, no
 * global height fog, no lens-flare tuning. One bounded fog volume over the
 * DEM terrain, declared in the page theme so a browser reload keeps it, and
 * every UE parameter on its own slider. Any visual difference against the
 * same page with `enabled` off comes from the local volume alone.
 *
 * Quick A/B: toggle the "enabled" checkbox (the whole volume goes away), or
 * run `__flywave.mapView.patchTheme({ atmosphere: { localFogVolumes: [] } })`
 * in the page console.
 */

import {
    type LocalFogVolumeConfig,
    type MapView,
    type Theme,
    ArcGISTileProvider
} from "@flywave/flywave.gl";

import {
    applyPanelStyle,
    createExampleGui,
    createExampleMap,
    demoTerrain,
    logExampleInfo
} from "../common";

/** Shandong scene center — same local DEM as the other terrain examples. */
const CENTER = { lat: 36.4862, lng: 118.1727 };

/** Ground-level pose looking straight at the volume. */
const ZOOM = 15;
const TILT = 35;
const HEADING = 0;

/**
 * Calibrated on the live scene (all extinctions in 1/m, UE semantics):
 * both density terms must be non-zero — the shader combines them by opacity
 * product (`T = 1 - (1-TR)(1-TH)`), so one term alone renders nothing.
 * The altitude must clear the local DEM: this terrain sits several hundred
 * metres above sea level, and a volume centred at 200 m is buried/invisible.
 */
const FOG_DEFAULTS = {
    enabled: true,
    radius: 1500,
    altitude: 1200,
    radialDensity: 0.012,
    heightDensity: 0.012,
    heightFalloff: 500,
    heightOffset: 0,
    phaseG: 0.2,
    startDistance: 0,
    sortPriority: 0,
    albedo: "#dfe8f0",
    emissive: "#000000"
};

type FogState = typeof FOG_DEFAULTS;

/** One theme volume from the GUI state. */
function fogVolume(state: FogState): LocalFogVolumeConfig {
    return {
        center: { longitude: CENTER.lng, latitude: CENTER.lat, altitude: state.altitude },
        radius: state.radius,
        radialFogDensity: state.radialDensity,
        heightFogDensity: state.heightDensity,
        heightFogFalloff: state.heightFalloff,
        heightFogOffset: state.heightOffset,
        phaseG: state.phaseG,
        startDistance: state.startDistance,
        sortPriority: state.sortPriority,
        fogAlbedo: state.albedo,
        fogEmissive: state.emissive
    };
}

/** Inline theme: globe surface + atmosphere + one local fog volume. */
function buildTheme(): Theme {
    return {
        extends: "resources/tilezen_base_globe.json",
        atmosphere: {
            enabled: true,
            // Fixed mid-morning sun; no transition so the first frame is final.
            sunTime: new Date().setHours(10, 30, 0, 0),
            sunTimeTransitionDuration: 0,
            sunCastShadow: true,
            // Single-purpose page: no clouds, so nothing can be mistaken for
            // the volume and nothing else changes between A/B frames.
            clouds: false,
            localFogVolumes: [fogVolume(FOG_DEFAULTS)]
        },
        toneMappingMode: "agx-punchy",
        toneMappingExposure: 1
    };
}

/** Live controls for every UE local fog volume parameter. */
function setupGui(mapView: MapView): void {
    const state: FogState = { ...FOG_DEFAULTS };
    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);

    // The theme replaces array sections wholesale, so rebuild the one-element
    // array on every edit; value changes stay uniform-only in the engine.
    const patchFog = (): void => {
        mapView.patchTheme({
            atmosphere: { localFogVolumes: state.enabled ? [fogVolume(state)] : [] }
        });
        mapView.update();
    };

    const folder = gui.addFolder("local fog volume");
    folder.add(state, "enabled").onChange(patchFog);
    folder.add(state, "radius", 50, 3000, 10).name("radius (m)").onChange(patchFog);
    folder.add(state, "altitude", 0, 3000, 10).name("altitude (m)").onChange(patchFog);
    folder
        .add(state, "radialDensity", 0, 0.03, 0.0005)
        .name("radial density (1/m)")
        .onChange(patchFog);
    folder
        .add(state, "heightDensity", 0, 0.03, 0.0005)
        .name("height density (1/m)")
        .onChange(patchFog);
    folder
        .add(state, "heightFalloff", 0, 3000, 10)
        .name("height falloff (UE UI)")
        .onChange(patchFog);
    folder
        .add(state, "heightOffset", -0.5, 0.5, 0.01)
        .name("height offset (unit sphere)")
        .onChange(patchFog);
    folder.add(state, "phaseG", 0, 0.95, 0.01).name("phase g").onChange(patchFog);
    folder.add(state, "startDistance", 0, 500, 5).name("start distance (m)").onChange(patchFog);
    folder.add(state, "sortPriority", -127, 127, 1).name("sort priority").onChange(patchFog);
    folder.addColor(state, "albedo").name("albedo").onChange(patchFog);
    folder.addColor(state, "emissive").name("emissive").onChange(patchFog);
    folder.open();
}

/** Example entry: map + local DEM terrain + local fog volume GUI. */
async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const { mapView } = await createExampleMap(canvas, {
        enableShadows: true,
        themeObject: buildTheme(),
        lookAt: {
            target: { ...CENTER, alt: 300 },
            zoomLevel: ZOOM,
            tilt: TILT,
            heading: HEADING
        }
    });
    logExampleInfo("fx-local-fog-volumes", mapView);

    // Local DEM (offline) gives the volume a shaded ground and a horizon.
    const terrain = demoTerrain();
    mapView.setElevationSource(terrain);
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }));

    // patchTheme throws before the theme finished loading; getTheme() resolves
    // exactly then and is race-free even if the load already completed.
    await mapView.getTheme();
    setupGui(mapView);

    // Automation hook (not part of the public example surface).
    Object.assign(window, { __fogDemo: { mapView } });
}

void main().catch(error => console.error("fx-local-fog-volumes failed:", error));
