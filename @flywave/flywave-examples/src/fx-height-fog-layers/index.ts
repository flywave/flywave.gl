/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Height fog layers — standalone test bed for the UnrealEngine
 * ExponentialHeightFog port's second line integral
 * (`theme.atmosphere.heightFog.secondFog`, UE `SecondFogData`).
 *
 * UE sums TWO exponential height fogs on one actor: each has its own density
 * and falloff, the second one sitting `heightOffset` above the first. Both
 * line integrals are added before they multiply the ray length, and the
 * observer-height clamp takes the lower of the two caps. That gives two
 * stacked falloffs — a dense ground layer under a thinner, higher haze —
 * which a single exponential cannot express.
 *
 * Deliberately isolated: no clouds, no local fog volumes, no 3D Tiles. Every
 * parameter of both layers is on its own control, and the second layer's
 * density starts at 0, so the page opens on the single-fog picture.
 *
 * Quick A/B: raise "2nd density" from 0, or run
 * `__flywave.mapView.patchTheme({ atmosphere: { heightFog: { secondFog: { density: 0 } } } })`
 * in the page console to return to the single fog.
 */

import {
    type HeightFogConfig,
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

/** Elevated oblique view: both layers read as stacked bands over the terrain. */
const ZOOM = 13.6;
const TILT = 62;
const HEADING = 0;

const SUN_HOUR = 10.5;

/**
 * Fog state, meters / 1/m (UE semantics; UnrealEngine's UI shows density and
 * falloff ×10 larger). The first layer hugs the ground, the second is a
 * higher and thinner haze — off (density 0) until raised.
 */
const FOG_DEFAULTS = {
    // Layer 1 (UE FogData[0])
    enabled: true,
    density: 0.0015,
    height: 700,
    falloff: 0.01,
    maxOpacity: 1,
    // Layer 2 (UE FogData[1] / SecondFogData): density 0 = single fog.
    secondDensity: 0,
    secondFalloff: 0.002,
    secondHeightOffset: 250
};

type FogState = typeof FOG_DEFAULTS;

/** Inline theme: atmosphere sun + the two-layer height fog. */
function buildTheme(): Theme {
    return {
        extends: "resources/tilezen_base_globe.json",
        atmosphere: {
            enabled: true,
            // Fixed mid-morning sun; no transition so the first frame is final.
            sunTime: localSolarEpoch(SUN_HOUR),
            sunTimeTransitionDuration: 0,
            sunCastShadow: true,
            // Single-purpose page: nothing can be mistaken for a fog layer.
            clouds: false,
            heightFog: fogConfig(FOG_DEFAULTS)
        },
        toneMappingMode: "agx-punchy",
        toneMappingExposure: 1
    };
}

/** The theme's height fog section from the GUI state. */
function fogConfig(state: FogState): HeightFogConfig {
    return {
        enabled: state.enabled,
        density: state.density,
        height: state.height,
        falloff: state.falloff,
        maxOpacity: state.maxOpacity,
        secondFog: {
            density: state.secondDensity,
            falloff: state.secondFalloff,
            heightOffset: state.secondHeightOffset
        }
    };
}

/**
 * Local solar time at the scene longitude: the absolute epoch subtracts
 * `longitude / 15` hours from UTC on that day.
 */
function localSolarEpoch(timeOfDay: number): number {
    const epoch = Date.UTC(new Date().getUTCFullYear(), 5, 21, 0, 0, 0, 0);
    return epoch + (timeOfDay - CENTER.lng / 15) * 3_600_000;
}

/** Live controls for both fog layers. */
function setupGui(mapView: MapView): void {
    const state: FogState & { hour: number } = { ...FOG_DEFAULTS, hour: SUN_HOUR };
    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);

    // Every fog value is a live uniform write (no pipeline rebuild).
    const patchFog = (): void => {
        mapView.patchTheme({ atmosphere: { heightFog: fogConfig(state) } });
        mapView.update();
    };

    const first = gui.addFolder("fog layer 1 (UE FogData[0])");
    first.add(state, "enabled").onChange(patchFog);
    first.add(state, "density", 0, 0.01, 0.0001).name("density (1/m)").onChange(patchFog);
    first.add(state, "height", 0, 3000, 5).name("height (m)").onChange(patchFog);
    first.add(state, "falloff", 0, 0.1, 0.001).name("falloff (1/m)").onChange(patchFog);
    first.add(state, "maxOpacity", 0.2, 1, 0.01).name("max opacity").onChange(patchFog);
    first.open();

    // UE SecondFogData: density and falloff of the second line integral, and
    // its base height relative to layer 1 (FogData[1].Height = FogData[0].Height
    // + FogHeightOffset). Clamped like UE's ClampToValidRanges.
    const second = gui.addFolder("fog layer 2 (UE SecondFogData)");
    second
        .add(state, "secondDensity", 0, 0.01, 0.0001)
        .name("2nd density (1/m, 0 = off)")
        .onChange(patchFog);
    second.add(state, "secondFalloff", 0, 0.2, 0.001).name("2nd falloff (1/m)").onChange(patchFog);
    second
        .add(state, "secondHeightOffset", -1000, 3000, 10)
        .name("2nd height offset (m)")
        .onChange(patchFog);
    second.open();

    const light = gui.addFolder("light");
    light
        .add(state, "hour", 6, 18, 0.1)
        .name("local solar time (h)")
        .onChange(hour => {
            mapView.patchTheme({
                atmosphere: { sunTime: localSolarEpoch(hour), sunTimeTransitionDuration: 0 }
            });
            mapView.update();
        });
    light.open();
}

/** Example entry: local DEM terrain under a two-layer height fog. */
async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const { mapView } = await createExampleMap(canvas, {
        enableShadows: true,
        themeObject: buildTheme(),
        lookAt: {
            target: { ...CENTER, alt: 700 },
            zoomLevel: ZOOM,
            tilt: TILT,
            heading: HEADING
        }
    });
    logExampleInfo("fx-height-fog-layers", mapView);

    // Local DEM (offline) gives the fog a shaded ground and a horizon.
    const terrain = demoTerrain();
    mapView.setElevationSource(terrain);
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }));

    // patchTheme throws before the theme finished loading; getTheme() resolves
    // exactly then and is race-free even if the load already completed.
    await mapView.getTheme();
    setupGui(mapView);
}

void main().catch(error => {
    console.error("fx-height-fog-layers failed:", error);
});
