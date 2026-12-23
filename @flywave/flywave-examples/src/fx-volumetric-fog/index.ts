/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Volumetric fog (UE 5.8.4) — public example.
 *
 * The froxel grid is integrated on the GPU and consumed by the analytic
 * height fog pass (UE `PROJECT_EXPFOG_MATCHES_VFOG`): inside its coverage the
 * analytic ray integral is excluded and the volume lookup is composited
 * instead. WebGPU only; the WebGL2 fallback keeps the analytic fog.
 *
 * Quick A/B: append `?vfog=off` for the height-fog-only baseline, or toggle
 * "volumetric fog" in the panel. Automate through `window.__vfog` (MapView).
 */

import {
    type LocalFogVolumeConfig,
    type MapView,
    type Theme,
    type VolumetricFogConfig,
    ArcGISTileProvider
} from "@flywave/flywave.gl";

import {
    applyPanelStyle,
    createExampleGui,
    createExampleMap,
    demoTerrain,
    logExampleInfo
} from "../common";

const CENTER = { lat: 36.4862, lng: 118.1727 };
/** Oblique view long enough for the 60 m default fog span to read clearly. */
const ZOOM = 14.4;
const TILT = 72;
/** Looking west into the late-afternoon sun makes the forward lobe visible. */
const HEADING = 270;
/** Late afternoon: the fog's forward-scattering lobe sits near the view. */
const SUN_HOUR = 16.5;

interface FogState {
    enabled: boolean;
    analytic: boolean;
    distance: number;
    startDistance: number;
    nearFadeInDistance: number;
    scatteringDistribution: number;
    extinctionScale: number;
    gridPixelSize: number;
    lfvEnabled: boolean;
    lfvInject: boolean;
    /** Rebuilt from the live camera when the view preset changes. */
    volumes: LocalFogVolumeConfig[];
    /** Demo mode: one sphere on the view axis, sweeping across the 60 m hand-off. */
    axisMode: boolean;
    axisDistance: number;
}

const DEFAULTS: FogState = {
    enabled: new URLSearchParams(location.search).get("vfog") !== "off",
    analytic: true,
    // Demo values are stronger than the UE component defaults so the 3D
    // contribution is unmistakable at this camera; the theme TYPE keeps the
    // UE defaults (60 m / g 0.2 / extinction 1) for other consumers.
    distance: 120,
    startDistance: 0,
    // Non-UE default on this demo only: a short fade makes the froxel near
    // cut visible; the theme type itself keeps UE's 0 m component default.
    nearFadeInDistance: 3,
    scatteringDistribution: 0.6,
    extinctionScale: 2,
    gridPixelSize: 16,
    lfvEnabled: true,
    // UE r.LocalFogVolume.RenderIntoVolumetricFog default 1.
    lfvInject: true,
    axisMode: false,
    axisDistance: 35,
    // Measured from the default CENTER/ZOOM/TILT/HEADING camera: two medium
    // spheres (tau ~= 0.6/m x 15 m) and two small dense ones (6/m, which
    // is clamped to 1/m on the froxel path) offset on either side of the ray.
    volumes: [
        volume(36.4858818, 118.2519475, 3012.25, 15, 0.6, "#ffb27a"),
        volume(36.4863778, 118.2515238, 3000.03, 15, 0.6, "#ffb27a"),
        volume(36.4863322, 118.2519479, 3012.41, 3, 10, "#ff7f6a"),
        volume(36.4858374, 118.2515232, 2999.83, 3, 10, "#ff7f6a")
    ]
};

function volume(
    latitude: number,
    longitude: number,
    altitude: number,
    radius: number,
    density: number,
    albedo: string
): LocalFogVolumeConfig {
    return {
        center: { longitude, latitude, altitude },
        radius,
        radialFogDensity: density,
        heightFogDensity: density,
        heightFogFalloff: 500,
        heightFogOffset: 0,
        // The froxel path never uses LFV phase (VolumetricFog.usf:244-251);
        // keep the analytic pass aligned with the global fog lobe.
        phaseG: 0.6,
        fogAlbedo: albedo
    };
}

/** One LFV centred on the live camera's view axis at `distance` metres (JS double). */
function axisVolume(mapView: MapView, distance: number): LocalFogVolumeConfig {
    const direction = mapView.camera.getWorldDirection(mapView.camera.position.clone());
    const world = mapView.camera.position.clone().addScaledVector(direction, distance);
    const geo = mapView.projection.unprojectPoint(world);
    return volume(geo.latitude, geo.longitude, geo.altitude ?? 0, 15, 0.6, "#ffb27a");
}

function localFogVolumes(
    mapView: MapView | null,
    state: FogState
): LocalFogVolumeConfig[] {
    if (!state.lfvEnabled) return [];
    // In axis mode the single sphere is the whole demo; the other volumes are
    // hidden so the centre pixel compares the SAME sky direction on both sides
    // of the 60 m froxel/analytic hand-off.
    return state.axisMode && mapView != null
        ? [axisVolume(mapView, state.axisDistance)]
        : state.volumes;
}

/**
 * Recompute the four volumes around the CURRENT camera: a close-up pair with
 * the medium spheres (r=10 m) at 35 m (inside the 60 m froxel span) and 110 m (pure
 * analytic), plus a dense pair at the same distances to expose the 1/m clamp.
 */
function volumesAroundCamera(mapView: MapView, closeup: boolean): LocalFogVolumeConfig[] {
    const camera = mapView.camera;
    const direction = camera.getWorldDirection(camera.position.clone());
    const right = direction.clone().cross(camera.position.clone().normalize()).normalize();
    const place = (
        distance: number,
        offset: number,
        radius: number,
        density: number,
        albedo: string
    ) => {
        const world = camera.position
            .clone()
            .addScaledVector(direction, distance)
            .addScaledVector(right, offset);
        const geo = mapView.projection.unprojectPoint(world);
        return volume(geo.latitude, geo.longitude, geo.altitude ?? 0, radius, density, albedo);
    };
    if (closeup) {
        return [
            place(35, -14, 15, 0.6, "#ffb27a"),
            place(110, 14, 15, 0.6, "#ffb27a"),
            place(20, 8, 1.2, 10, "#ff7f6a"),
            place(80, 24, 1.2, 10, "#ff7f6a")
        ];
    }
    return [
        place(60, -25, 15, 0.6, "#ffb27a"),
        place(100, 30, 15, 0.6, "#ffb27a"),
        place(60, 25, 3, 10, "#ff7f6a"),
        place(100, -10, 3, 10, "#ff7f6a")
    ];
}

function localSolarEpoch(timeOfDay: number): number {
    const epoch = Date.UTC(new Date().getUTCFullYear(), 5, 21, 0, 0, 0, 0);
    return epoch + (timeOfDay - CENTER.lng / 15) * 3_600_000;
}

/** Volumetric section of the theme from the current GUI state. */
function vfogConfig(state: FogState): VolumetricFogConfig {
    return {
        enabled: state.enabled,
        distance: state.distance,
        startDistance: state.startDistance,
        nearFadeInDistance: state.nearFadeInDistance,
        scatteringDistribution: state.scatteringDistribution,
        extinctionScale: state.extinctionScale,
        gridPixelSize: state.gridPixelSize,
        localFogVolumes: state.lfvInject
    };
}

function buildTheme(state: FogState, mapView: MapView | null): Theme {
    return {
        extends: "resources/tilezen_base_globe.json",
        atmosphere: {
            enabled: true,
            sunTime: localSolarEpoch(SUN_HOUR),
            sunTimeTransitionDuration: 0,
            sunCastShadow: true,
            clouds: false,
            // The volume has no separate compositor: the analytic fog pass is
            // its consumer (UE PROJECT_EXPFOG_MATCHES_VFOG).
            localFogVolumes: localFogVolumes(mapView, state),
            heightFog: {
                enabled: state.analytic,
                // The froxel medium reads the height-fog profile. Put its
                // base near THIS camera's altitude (~2.9 km at this zoom),
                // otherwise the exponential falloff makes 60 m of fog
                // optically empty and the A/B is a no-op.
                density: 0.02,
                height: 2850,
                falloff: 0.005,
                inscatteringColor: "#a8b8c8",
                directionalInscatteringColor: "#fff0dd",
                skyLightInfluence: 1
            },
            volumetricFog: vfogConfig(state)
        },
        toneMappingMode: "agx-punchy",
        toneMappingExposure: 1
    };
}

function setupGui(mapView: MapView, state: FogState): void {
    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);

    const patchFog = (): void => {
        // Both sections are uniform-fed; toggling a pass is the only
        // structural change and is diffed before a rebuild.
        mapView.patchTheme({
            atmosphere: {
                heightFog: { enabled: state.analytic },
                localFogVolumes: localFogVolumes(mapView, state),
                volumetricFog: vfogConfig(state)
            }
        });
        mapView.update();
    };

    const fog = gui.addFolder("volumetric fog (UE component defaults)");
    fog.add(state, "enabled").name("volumetric fog").onChange(patchFog);
    fog.add(state, "analytic").name("composite with analytic fog").onChange(patchFog);
    const distanceController = fog.add(state, "distance", 5, 200, 1)
        .name("distance (m)")
        .onChange(patchFog);
    fog.add(state, "startDistance", 0, 100, 1).name("start distance (m)").onChange(patchFog);
    fog
        .add(state, "nearFadeInDistance", 0, 20, 0.5)
        .name("near fade-in (m)")
        .onChange(patchFog);
    fog
        .add(state, "scatteringDistribution", -0.9, 0.9, 0.01)
        .name("scattering g")
        .onChange(patchFog);
    fog.add(state, "extinctionScale", 0, 5, 0.05).name("extinction scale").onChange(patchFog);
    fog.add(state, "gridPixelSize", [16, 8]).name("grid pixel size").onChange(patchFog);
    fog.open();

    const lfv = gui.addFolder("local fog volumes (phase g = fog g, no froxel phase)");
    lfv.add(state, "lfvEnabled").name("present").onChange(patchFog);
    lfv.add(state, "lfvInject").name("froxel injection").onChange(patchFog);
    lfv.add(state, "axisMode").name("single sphere on view axis").onChange(patchFog);
    lfv.add(state, "axisDistance", 20, 150, 1)
        .name("LFV distance along view axis (m)")
        .onChange(patchFog);
    const views = {
        closeup: (): void => {
            const direction = mapView.camera.getWorldDirection(mapView.camera.position.clone());
            const target = mapView.projection.unprojectPoint(
                mapView.camera.position.clone().addScaledVector(direction, 110)
            );
            mapView.lookAt(
                {
                    latitude: target.latitude,
                    longitude: target.longitude,
                    altitude: target.altitude ?? 0
                },
                110,
                TILT,
                HEADING
            );
            // Re-anchor the volumes after the fly settles; from here the near
            // pair is inside 60 m and the far pair is analytic-only.
            window.setTimeout(() => {
                state.volumes = volumesAroundCamera(mapView, true);
                state.distance = 60;
                distanceController.updateDisplay();
                patchFog();
            }, 1000);
        },
        overview: (): void => {
            mapView.lookAt({
                target: { latitude: CENTER.lat, longitude: CENTER.lng, altitude: 700 },
                zoomLevel: ZOOM,
                tilt: TILT,
                heading: HEADING
            });
            window.setTimeout(() => {
                state.volumes = volumesAroundCamera(mapView, false);
                state.distance = 120;
                distanceController.updateDisplay();
                patchFog();
            }, 1000);
        }
    };
    lfv.add(views, "closeup").name("LFV closeup view");
    lfv.add(views, "overview").name("default view");
    lfv.open();
}

async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const state: FogState = { ...DEFAULTS };
    const { mapView } = await createExampleMap(canvas, {
        enableShadows: true,
        themeObject: buildTheme(state, null),
        lookAt: {
            target: { ...CENTER, alt: 700 },
            zoomLevel: ZOOM,
            tilt: TILT,
            heading: HEADING
        }
    });
    (globalThis as { __vfog?: MapView }).__vfog = mapView;
    logExampleInfo("fx-volumetric-fog", mapView);

    const terrain = demoTerrain();
    mapView.setElevationSource(terrain);
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }));

    await mapView.getTheme();
    state.volumes = volumesAroundCamera(mapView, false);
    mapView.patchTheme({ atmosphere: { localFogVolumes: state.volumes } });
    setupGui(mapView, state);
    mapView.update();
}

void main().catch(error => {
    console.error("fx-volumetric-fog failed:", error);
});
