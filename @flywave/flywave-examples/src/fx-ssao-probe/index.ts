/* Copyright (C) 2025 flywave.gl contributors */

/**
 * SSAO probe range: synthetic geometry whose occlusion readings can be judged
 * at a glance, independent of terrain or imagery luck.
 *
 *  - Sphere on a plane — the classic contact-occlusion ring: its tightness
 *    tracks the AO radius, its darkness the intensity.
 *  - Slat wall — pairs of walls with gaps of 2/4/8/16/32 m: a radius sweep.
 *    A well-tuned radius darkens gaps narrower than ~2×radius and leaves wide
 *    gaps' centers clean.
 *  - Box city — ground-level darkening and vertical corner shading on
 *    building-like masses.
 *  - Colonnade — curved-surface self-occlusion on cylinder flanks.
 *
 * All state goes through `mapView.patchTheme({ postEffects: { ssao } })` —
 * the same path a theme JSON takes. An `ssaoProbeDebug` handle on the window
 * exposes the mapView for pixel-diff automation.
 */

import {
    ArcGISTileProvider,
    GeoCoordinates,
    type MapAnchor,
    type MapView,
    type Theme
} from "@flywave/flywave.gl";

import {
    applyPanelStyle,
    createExampleGui,
    createExampleMap,
    demoTerrain,
    logExampleInfo
} from "../common";

import {
    buildProbeGroup,
    PROBE_CENTER as CENTER,
    PROBE_PLATEAU_ALT as PLATEAU_ALT
} from "./probeScene";

const GUI_STATE = {
    enabled: true,
    applyMode: "material" as "post" | "material",
    radius: 12,
    intensity: 1,
    samples: 16,
    fadeEnd: 6000
};

function buildTheme(): Theme {
    return {
        extends: "resources/tilezen_base_globe.json",
        lights: [],
        atmosphere: {
            enabled: true,
            // Fixed mid-morning sun so the probe readings stay comparable
            // across sessions.
            sunTime: new Date().setHours(11, 0, 0, 0)
        },
        postEffects: {
            antialiasing: "smaa",
            ssao: { ...GUI_STATE }
        }
    };
}

function pushState(mapView: MapView): void {
    mapView.patchTheme({ postEffects: { ssao: { ...GUI_STATE } } });
    mapView.update();
}

function setupGui(mapView: MapView): void {
    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);

    const ssaoFolder = gui.addFolder("SSAO");
    ssaoFolder
        .add(GUI_STATE, "enabled")
        .name("enabled")
        .onChange(() => pushState(mapView));
    ssaoFolder
        .add(GUI_STATE, "applyMode", ["post", "material"])
        .name("apply mode")
        .onChange(() => pushState(mapView));
    ssaoFolder
        .add(GUI_STATE, "radius", 2, 60, 1)
        .name("radius (m)")
        .onChange(() => pushState(mapView));
    ssaoFolder
        .add(GUI_STATE, "intensity", 0, 3, 0.05)
        .name("intensity")
        .onChange(() => pushState(mapView));
    ssaoFolder
        .add(GUI_STATE, "samples", 8, 32, 1)
        .name("samples")
        .onChange(() => pushState(mapView));
    ssaoFolder
        .add(GUI_STATE, "fadeEnd", 1000, 20000, 500)
        .name("fade end (m)")
        .onChange(() => pushState(mapView));
    ssaoFolder.open();

    pushState(mapView);
}

/** Example entry. */
async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;

    const { mapView } = await createExampleMap(canvas, {
        themeObject: buildTheme(),
        lookAt: {
            // Frame the whole probe range: sphere (west), slats (south),
            // box city (north-east), colonnade (center-south).
            target: { ...CENTER, alt: PLATEAU_ALT + 15 },
            zoomLevel: 16.6,
            tilt: 45,
            heading: 0
        }
    });
    logExampleInfo("fx-ssao-probe", mapView);
    Object.assign(window, { __ssaoProbeDebug: { mapView } });

    const { materials } = buildProbeGroup(mapView);

    const terrain = demoTerrain();
    // The probe camera must hold its framing; terrain raycast collision would
    // slide it off the lookAt (it participates in collision by default).
    terrain.enableCameraCollision = false;
    mapView.setElevationSource(terrain);
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }));

    await mapView.getTheme();
    // AO-aware materials: wire the factor node AFTER the VRM exists (the
    // texture node is stable across rebuilds — only its value swaps).
    const vrm = mapView.mapRenderingManager.viewRenderManager;
    if (vrm != null) {
        for (const m of materials) m.aoFactorNode = vrm.ssaoFactorTextureNode;
    }
    setupGui(mapView);
}

void main();
