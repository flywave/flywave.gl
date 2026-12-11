/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Physical atmosphere facade example.
 *
 * `theme.atmosphere` switches on the engine's physical sky: Rayleigh-scattered
 * blue at noon, orange Mie-dominated glow when the sun grazes the horizon and
 * stars at night. A single `sunTime` (Unix epoch ms) drives sun AND moon
 * positions, light direction and color temperature, so a 0-24h slider is the
 * whole demo. Also shown: `sunCastShadow` (the atmosphere sun as shadow
 * caster), volumetric `clouds` with a quality preset, the `agx-punchy` tone
 * mapping look, a star-brightness slider (`atmosphere.stars.intensity`, log
 * spaced because the useful range spans several decades), and a planet view
 * that pulls the camera back to see the atmosphere limb from space.
 *
 * Aerial perspective note: the same scattering model tints distant terrain
 * toward the sky color (haze grows with distance) — most visible at low sun
 * angles from the surface view.
 */

import { type MapView, type Theme, ArcGISTileProvider } from "@flywave/flywave.gl";
import { type GUI } from "dat.gui";

import {
    applyPanelStyle,
    createExampleGui,
    createExampleMap,
    demoTerrain,
    logExampleInfo
} from "../common";

/** Scene center (Shandong, China) — same local DEM as terrain-dem. */
const CENTER = { lat: 36.4862, lng: 118.1727 };

/** Surface vs planet camera presets. Zoom ~3 reveals the atmosphere limb. */
const ZOOM_SURFACE = 15;
const ZOOM_PLANET = 3;

/**
 * Stars slider range, the real `atmosphere.stars.intensity` values. Below the
 * minimum the night sky is empty; the maximum is far past "white dots in
 * daylight" and still holds the old default (2.78e7) for comparison.
 */
const STAR_INTENSITY_RANGE = [1e4, 1e8] as const;

/** GUI state defaults (24h clock; 10.5 = mid morning). */
const DEFAULTS = {
    hour: 10.5,
    shadows: true,
    clouds: "low" as "off" | "low" | "high",
    // Cloud raymarch runs at 1/N resolution and is upscaled back with temporal
    // accumulation; 4 is the default, 8 renders 1/8 resolution (cheaper march,
    // 64-frame convergence cycle), 1 renders full resolution. The finer the
    // softer the speckle (measured grain 4.8 → 1.3), the higher the cost.
    cloudResolution: "4" as "1" | "2" | "4" | "8",
    // Samples the high-frequency shape-detail texture that carves the fine
    // "cauliflower" structure into the cloud surfaces. Off reads much softer
    // (user's pick on the live scene, 2026-11-30): the layers'
    // shapeDetailAmount is zeroed at runtime.
    cloudShapeDetail: false,
    exposure: 1.0,
    // Mirror the VRM lens-flare defaults (ViewRenderManager.config.lensFlare):
    // the sliders start where the engine starts, so moving one is a pure delta.
    bloomIntensity: 0.2,
    ghostIntensity: 0.003,
    haloIntensity: 0.04,
    glareIntensity: 0.000025,
    // Same for the star catalogue (StarsNodeMaterial.intensity).
    starIntensity: 5e5,
    // And the sun's direct light (AtmosphereLight.directIntensity, 1 = physical).
    sunIntensity: 1.0
};

/** Inline theme: tilezen globe surface + physical atmosphere + filmic look. */
function buildTheme(): Theme {
    const clouds = cloudsConfig(DEFAULTS.clouds);
    return {
        extends: "resources/tilezen_base_globe.json",
        atmosphere: {
            enabled: true,
            // Mid morning local time; the engine derives sun/moon positions
            // from this timestamp (wall-clock now when omitted).
            sunTime: hourToSunTime(DEFAULTS.hour),
            sunTimeTransitionDuration: 0,
            // With enableShadows on, the atmosphere sun light casts the
            // scene's sun shadows (terrain, buildings, anchors).
            sunCastShadow: DEFAULTS.shadows,
            clouds: clouds === false ? false : { ...clouds, shapeDetail: DEFAULTS.cloudShapeDetail }
        },
        // AgX "punchy" keeps the bright sun disk and deep sky saturated
        // without clipping, out of the box.
        toneMappingMode: "agx-punchy",
        toneMappingExposure: DEFAULTS.exposure
    };
}

/** Map a 0-24 hour-of-day value onto today's date as a Unix-ms sun time. */
function hourToSunTime(hour: number): number {
    const h = Math.floor(hour);
    const m = Math.round((hour - h) * 60);
    return new Date().setHours(h, m, 0, 0);
}

/**
 * Clouds preset: `false` disables the volumetric raymarcher entirely;
 * `quality` picks a step-count/shadow bundle ("low" is interactive-safe).
 */
function cloudsConfig(mode: "off" | "low" | "high"): false | { quality: "low" | "high" } {
    return mode === "off" ? false : { quality: mode };
}

/** Apply one GUI change: patch the atmosphere sub-object, then redraw. */
function patchAtmosphere(mapView: MapView, patch: Theme["atmosphere"]): void {
    mapView.patchTheme({ atmosphere: patch });
    mapView.update();
}

/**
 * Log-spaced slider for a value that acts over several decades, which a
 * linear slider cannot cover. It is a stock dat.GUI slider driving a hidden
 * log10 property, so the thumb spends equal travel on every factor of 10,
 * while the number box always shows the real value. The box also accepts a
 * typed real value (Enter, or leaving the field).
 *
 * The range must contain the current value: dat.GUI clamps the initial value.
 */
function addLogSlider(
    gui: GUI,
    name: string,
    [min, max]: readonly [number, number],
    get: () => number,
    set: (value: number) => void
): void {
    const proxy = { log: Math.log10(get()) };
    const controller = gui.add(proxy, "log", Math.log10(min), Math.log10(max), 0.001).name(name);
    // Looked up in the DOM: the ESM build of dat.GUI (what the bundle uses)
    // keeps the number box on a separate object, so no property names it.
    const box = controller.domElement.querySelector("input");
    if (box == null) {
        throw new Error(`addLogSlider("${name}"): dat.GUI created no number box`);
    }

    // Two significant digits: fine enough to see a step, steady enough to read.
    const quantize = (value: number): number => Number(value.toPrecision(2));

    // dat.GUI rewrites the box with the log value after every change.
    const updateDisplay = controller.updateDisplay.bind(controller);
    controller.updateDisplay = (): typeof controller => {
        updateDisplay();
        box.value = String(get());
        return controller;
    };

    controller.onChange((log: number) => set(quantize(10 ** log)));

    // The box holds the real value, not the log dat.GUI would parse it as.
    box.addEventListener(
        "change",
        event => {
            event.stopImmediatePropagation();
            const typed = Number(box.value);
            if (Number.isFinite(typed) && typed >= min && typed <= max) {
                set(quantize(typed));
                proxy.log = Math.log10(get());
            }
            controller.updateDisplay();
        },
        true
    );
    // The stock box steps its value on a vertical drag; that drag would move
    // the log, so take it away.
    box.addEventListener("mousedown", event => event.stopImmediatePropagation(), true);

    controller.updateDisplay();
}

/** Wire the control panel: sun timeline, shadows, clouds, stars, exposure, views. */
function setupGui(mapView: MapView): void {
    const state = { ...DEFAULTS, zoomSurface: ZOOM_SURFACE, zoomPlanet: ZOOM_PLANET };

    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);

    const sun = gui.addFolder("Sun & Sky");
    sun.add(state, "hour", 0, 24, 0.25)
        .name("sun time (0-24h)")
        .onChange((hour: number) => {
            patchAtmosphere(mapView, {
                sunTime: hourToSunTime(hour),
                sunTimeTransitionDuration: 0
            });
        });
    sun.add(state, "shadows")
        .name("sun shadows")
        .onChange(enabled => {
            patchAtmosphere(mapView, { sunCastShadow: enabled });
        });
    // Direct sunlight only: the sky and the skylight in the shadows keep
    // their level, so this brightens sunlit surfaces without the lift that
    // raising the exposure gives. 1 is the physical sunlight.
    sun.add(state, "sunIntensity", 0, 6, 0.1)
        .name("sun intensity")
        .onChange(value => {
            patchAtmosphere(mapView, { sunIntensity: value });
        });
    sun.add(state, "clouds", ["off", "low", "high"])
        .name("clouds quality")
        .onChange((mode: "off" | "low" | "high") => {
            patchAtmosphere(mapView, { clouds: cloudsConfig(mode) });
        });
    // Grain control: the raymarch renders at 1/N size and is temporally
    // upscaled; the speckle in the clouds is the upscale. 1 = full resolution,
    // softest clouds, noticeably more GPU time. Switching recompiles the cloud
    // shader once (a short hitch).
    sun.add(state, "cloudResolution", ["8", "4", "2", "1"])
        .name("clouds resolution")
        .onChange(value => {
            patchAtmosphere(mapView, {
                clouds: { resolutionScale: Number(value) as 1 | 2 | 4 | 8 }
            });
        });
    // Shape structure, not speckle: this toggles the detail texture that gives
    // the clouds their small-scale surface bumps. Off = smoother silhouettes.
    sun.add(state, "cloudShapeDetail")
        .name("clouds shape detail")
        .onChange(enabled => {
            patchAtmosphere(mapView, { clouds: { shapeDetail: enabled } });
        });
    // Stars are not day/night gated: they show wherever the sky is dark
    // enough, so the same value reads as a night sky and, too high, as dots in
    // the daytime sky. Drag after dark and check against the day sky.
    addLogSlider(
        sun,
        "stars intensity",
        STAR_INTENSITY_RANGE,
        () => state.starIntensity,
        value => {
            state.starIntensity = value;
            patchAtmosphere(mapView, { stars: { intensity: value } });
        }
    );
    sun.add(state, "exposure", 0.1, 3, 0.05)
        .name("exposure")
        .onChange(exposure => {
            mapView.patchTheme({ toneMappingExposure: exposure });
            mapView.update();
        });

    // Lens flare intensities, edited as the real values. Each range brackets
    // the useful band of its effect, so the slider's whole travel is spent
    // where the effect visibly changes. The ranges were tuned on the live sun:
    // glare only changes within 0..0.00005 (anything above reads as oversized
    // white spikes), bloom wants room in both directions. The step sets the
    // snapping and the displayed decimals (dat.GUI derives its precision from
    // it); for finer values than dragging gives, type the number into the box
    // and press Enter. The values only override this page (patchTheme); the
    // engine defaults live in the VRM.
    const flare = gui.addFolder("Lens flare");
    const flareSliders: { key: keyof typeof DEFAULTS; min: number; max: number; step: number }[] = [
        { key: "bloomIntensity", min: 0, max: 1, step: 0.0001 },
        { key: "ghostIntensity", min: 0, max: 0.02, step: 0.0001 },
        { key: "haloIntensity", min: 0, max: 0.15, step: 0.0001 },
        { key: "glareIntensity", min: 0, max: 0.00005, step: 0.000001 }
    ];
    for (const { key, min, max, step } of flareSliders) {
        flare
            .add(state, key, min, max, step)
            .name(key.replace("Intensity", ""))
            .onChange((value: number) => {
                mapView.patchTheme({ lensFlare: { [key]: value } });
                mapView.update();
            });
    }
    flare.open();
    sun.open();

    const views = gui.addFolder("Views");
    views
        .add(
            {
                planet: () => {
                    // Far out: the globe shrinks and the Rayleigh shell shows
                    // as a glowing rim against space.
                    mapView.zoomLevel = state.zoomPlanet;
                    mapView.update();
                }
            },
            "planet"
        )
        .name("Planet view (limb)");
    views
        .add(
            {
                surface: () => {
                    mapView.zoomLevel = state.zoomSurface;
                    mapView.update();
                }
            },
            "surface"
        )
        .name("Surface view");
    views.open();
}

/** Example entry: map + local DEM terrain + atmosphere GUI. */
async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    // enableShadows is the view-wide shadow switch; the atmosphere sun light
    // casts the actual shadows (atmosphere.sunCastShadow tunes it at runtime).
    const { mapView } = await createExampleMap(canvas, {
        enableShadows: true,
        themeObject: buildTheme(),
        lookAt: {
            target: { ...CENTER, alt: 300 },
            zoomLevel: ZOOM_SURFACE,
            tilt: 35,
            heading: 0
        }
    });
    logExampleInfo("fx-atmosphere-sky", mapView);

    // Local DEM (offline) gives the sun something to shade and a horizon for
    // the aerial-perspective haze.
    const terrain = demoTerrain();
    mapView.setElevationSource(terrain);
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }));

    // patchTheme throws before the theme finished loading; getTheme() resolves
    // exactly then and is race-free even if the load already completed.
    await mapView.getTheme();
    setupGui(mapView);
}

void main();
