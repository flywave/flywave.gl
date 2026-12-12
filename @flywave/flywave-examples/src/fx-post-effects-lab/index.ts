/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Theme-level post-effects lab: the analytic grading stages of
 * `theme.postEffects` (vignette / brightnessContrast / hueSaturation / sepia)
 * side by side with the anti-aliasing selector (`none | taa | smaa`),
 * screen-space reflections, and screen-space ambient occlusion.
 *
 * SSR is a per-object effect: the pass itself is switched on by
 * `postEffects.ssr`, but WHICH surfaces reflect is decided by
 * `mapRenderingManager.addReflectiveObject` — the mirror plaza below is the
 * only tagged object, everything else pays nothing. Tagging writes a
 * reflectivity mask into the scene pass MRT; the SSR pass reflects the
 * already-rendered frame onto those pixels (no second scene render).
 *
 * SSAO darkens contact areas between the pillars and the plaza/terrain
 * (screen-space, world-space radius). Every folder goes through
 * `mapView.patchTheme`, i.e. exactly the same path a theme JSON takes —
 * no private APIs. Changing any switch rebuilds the post-processing chain
 * once, which is why the toggles are explicit.
 */

import {
    ArcGISTileProvider,
    GeoCoordinates,
    installPipelineWatch,
    MapViewEventNames,
    type MapAnchor,
    type MapView,
    type PipelineWatch,
    type Theme
} from "@flywave/flywave.gl";

import { BoxGeometry, Color, Mesh, MeshBasicNodeMaterial, Vector2 } from "three/webgpu";

import {
    applyPanelStyle,
    createExampleGui,
    createExampleMap,
    demoTerrain,
    logExampleInfo
} from "../common";

/** Scene center (Shandong, China). */
const CENTER = { lat: 36.4902, lng: 118.1742 };

/** Ground height the lab geometry sits on (matches the DEM around CENTER). */
const PLATEAU_ALT = 500;

/** Neutral default for every grading stage — the lab starts ungraded. */
const GRADING_DEFAULTS = {
    vignette: { enabled: false, offset: 1, darkness: 1 },
    brightnessContrast: { enabled: false, brightness: 0, contrast: 0 },
    hueSaturation: { enabled: false, hue: 0, saturation: 0 },
    sepia: { enabled: false, amount: 0.6 }
};

/** SSR starts on so the mirror plaza has something to show immediately. */
const SSR_DEFAULTS = {
    enabled: true,
    resolutionScale: 0.5,
    intensity: 1,
    debug: 0
};

/**
 * SSAO starts on too: the pillar/plaza contact darkening is the AO showcase.
 * fadeEnd silences false-occlusion banding on far terrain (distance fade).
 */
const SSAO_DEFAULTS = {
    enabled: true,
    radius: 8,
    intensity: 1,
    samples: 16,
    resolutionScale: 0.5,
    fadeStart: 2000,
    fadeEnd: 6000
};

/** Post-AA sharpening starts on: imagery/text crispness is immediate. */
const SHARPEN_DEFAULTS = {
    enabled: true,
    amount: 0.35
};

/**
 * Local exposure starts on with both contrast scales at 0.8: the plaza's
 * bright pillars compress and the shadow side lifts, while the detail layer
 * keeps edges crisp. 1 (UE's default) is identity.
 */
const LOCAL_EXPOSURE_DEFAULTS = {
    enabled: true,
    highlightContrastScale: 0.8,
    shadowContrastScale: 0.8,
    detailStrength: 1,
    blurredLuminanceBlend: 0.6,
    blurredLuminanceKernelSizePercent: 50,
    middleGreyBias: 0,
    highlightThreshold: 0,
    shadowThreshold: 0,
    highlightThresholdStrength: 1,
    shadowThresholdStrength: 1
};

/**
 * FSR defaults: FSR3 Quality preset ratio, upstream default sharpness, and
 * UE's dynamic resolution heuristic switched on with a 60 Hz frame budget
 * (UE ships 33.3 ms). The ratio is what the scene pass runs at while the
 * heuristic is off.
 */
const FSR_DEFAULTS = {
    ratio: 1.5,
    sharpness: 0.8,
    dynamicResolution: {
        enabled: true,
        frameTimeBudgetMs: 1000 / 60,
        targetedHeadRoom: 0.1,
        minResolutionFraction: 0.5,
        maxResolutionFraction: 1
    }
};

/** The theme-side FSR config (the heuristic's remaining fields keep UE's defaults). */
type FsrTheme = NonNullable<NonNullable<Theme["postEffects"]>["fsr"]>;

/** GUI state mirrored into the theme through {@link applyLabState}. */
interface ILabState {
    antialiasing: "none" | "taa" | "smaa" | "fsr";
    ssr: { enabled: boolean; resolutionScale: number; intensity: number; debug: number };
    ssao: {
        enabled: boolean;
        radius: number;
        intensity: number;
        samples: number;
        resolutionScale: number;
        fadeStart: number;
        fadeEnd: number;
    };
    sharpen: { enabled: boolean; amount: number };
    vignette: { enabled: boolean; offset: number; darkness: number };
    brightnessContrast: { enabled: boolean; brightness: number; contrast: number };
    hueSaturation: { enabled: boolean; hue: number; saturation: number };
    sepia: { enabled: boolean; amount: number };
    autoExposure: {
        enabled: boolean;
        key: number;
        lowPercent: number;
        highPercent: number;
        minBrightness: number;
        maxBrightness: number;
        speedUp: number;
        speedDown: number;
    };
    localExposure: {
        enabled: boolean;
        highlightContrastScale: number;
        shadowContrastScale: number;
        detailStrength: number;
        blurredLuminanceBlend: number;
        blurredLuminanceKernelSizePercent: number;
        middleGreyBias: number;
        highlightThreshold: number;
        shadowThreshold: number;
        highlightThresholdStrength: number;
        shadowThresholdStrength: number;
    };
    fsr: typeof FSR_DEFAULTS;
}

/** Build the inline theme: daylight atmosphere + neutral post effects. */
function buildTheme(): Theme {
    return {
        extends: "resources/tilezen_base_globe.json",
        lights: [],
        atmosphere: {
            enabled: true,
            // Daylight so the grading stages are readable.
            sunTime: new Date().setHours(15, 0, 0, 0)
        },
        postEffects: {
            antialiasing: "fsr",
            ssr: { ...SSR_DEFAULTS },
            ssao: { ...SSAO_DEFAULTS },
            sharpen: { ...SHARPEN_DEFAULTS },
            vignette: { ...GRADING_DEFAULTS.vignette },
            brightnessContrast: { ...GRADING_DEFAULTS.brightnessContrast },
            hueSaturation: { ...GRADING_DEFAULTS.hueSaturation },
            sepia: { ...GRADING_DEFAULTS.sepia },
            autoExposure: {
                enabled: false,
                key: 1,
                lowPercent: 10,
                highPercent: 90,
                minBrightness: 0.03,
                maxBrightness: 8,
                speedUp: 3,
                speedDown: 1
            },
            localExposure: { ...LOCAL_EXPOSURE_DEFAULTS },
            fsr: { ...FSR_DEFAULTS, dynamicResolution: { ...FSR_DEFAULTS.dynamicResolution } }
        }
    };
}

/**
 * The mirror plaza: one dark, polished ground slab with saturated pillars
 * standing on it. The slab is the only object tagged as reflective, so the
 * SSR frame cost scales with the pixels it covers.
 */
function addMirrorPlaza(mapView: MapView): void {
    const plaza: MapAnchor<Mesh> = new Mesh(
        new BoxGeometry(420, 420, 8),
        new MeshBasicNodeMaterial({ color: new Color(0x0e1118) })
    );
    // BoxGeometry spans ±z/2; lift it so its top face is the plaza surface.
    plaza.position.setZ(4);
    plaza.anchor = new GeoCoordinates(CENTER.lat, CENTER.lng, PLATEAU_ALT - 2);
    mapView.mapAnchors.add(plaza);

    // Mirror-grade reflectivity (F0 ≈ 0.9) with a low roughness so the
    // reflections stay sharp; tune live with the SSR folder.
    mapView.mapRenderingManager.addReflectiveObject(plaza, {
        reflectivity: 0.9,
        roughness: 0.05
    });

    const pillars = [0xe74c3c, 0x3498db, 0x2ecc71, 0xf1c40f, 0xffffff, 0x9b59b6];
    pillars.forEach((color, i) => {
        const angle = (i / pillars.length) * Math.PI * 2;
        const height = 150 + i * 20;
        const pillar: MapAnchor<Mesh> = new Mesh(
            new BoxGeometry(55, 55, height),
            new MeshBasicNodeMaterial({ color: new Color(color) })
        );
        pillar.position.setZ(height / 2);
        pillar.rotateZ(angle);
        pillar.anchor = new GeoCoordinates(
            CENTER.lat + Math.sin(angle) * 0.0011,
            CENTER.lng + Math.cos(angle) * 0.0015,
            PLATEAU_ALT
        );
        mapView.mapAnchors.add(pillar);
    });
}

/**
 * The recompile sentinel (engine `PipelineWatch`): after the baseline, any new
 * WGSL string or GPU pipeline is a cache miss and turns the badge red. Healthy
 * steady state = "unexpected 0" no matter how the camera moves.
 */
let pipelineWatch: PipelineWatch | null = null;
let watchBadge: HTMLDivElement | null = null;

function updateWatchBadge(): void {
    if (watchBadge === null) return;
    if (pipelineWatch === null || !pipelineWatch.report().installed) {
        watchBadge.textContent = "pipeline watch off";
        watchBadge.style.color = "#9e9e9e";
        return;
    }
    const report = pipelineWatch.report();
    const since = report.sinceBaseline;
    const unexpected = since?.unexpected ?? 0;
    watchBadge.textContent =
        `WGSL ${report.uniqueShaders} · pipes ${report.uniquePipelines} · ` +
        `since baseline +${since?.newShaders ?? 0} wgsl / +${
            since?.pipelinesCreated ?? 0
        } pipes · unexpected ${unexpected}`;
    watchBadge.style.color = unexpected > 0 ? "#ff5252" : "#9e9e9e";
}

/** Push the whole GUI state into the theme and redraw one frame. */
function applyLabState(mapView: MapView, state: ILabState): void {
    mapView.patchTheme({
        postEffects: {
            antialiasing: state.antialiasing,
            ssr: { ...state.ssr },
            ssao: { ...state.ssao },
            sharpen: { ...state.sharpen },
            vignette: { ...state.vignette },
            brightnessContrast: { ...state.brightnessContrast },
            hueSaturation: { ...state.hueSaturation },
            sepia: { ...state.sepia },
            autoExposure: { ...state.autoExposure },
            localExposure: { ...state.localExposure },
            fsr: { ...state.fsr, dynamicResolution: { ...state.fsr.dynamicResolution } } satisfies FsrTheme
        }
    });
    mapView.update();
}

/**
 * Live state of the dynamic resolution heuristic, shown in the panel: the
 * scale the scene pass renders at and the frame interval it is reacting to.
 */
const DYNAMIC_RES_READOUT = { text: "—" };
/** Frame interval (ms) of the latest rendered frame, for the same readout. */
let lastFrameIntervalMs = 0;
let dynamicResReadoutTimer: number | undefined;
/** The panel controller showing {@link DYNAMIC_RES_READOUT}; dat.gui repaints a field only when told to. */
let dynamicResReadoutController: { updateDisplay(): unknown } | undefined;

/** Samples the engine's dynamic resolution state a few times a second. */
function startDynamicResReadout(mapView: MapView): void {
    if (dynamicResReadoutTimer !== undefined) {
        window.clearInterval(dynamicResReadoutTimer);
    }
    let lastFrameStart: number | undefined;
    mapView.addEventListener(MapViewEventNames.AfterRender, (event: { time?: number }) => {
        // The event's time is the frame's start time: the interval between
        // two of them is exactly what the heuristic is fed.
        if (lastFrameStart !== undefined && event.time !== undefined) {
            lastFrameIntervalMs = event.time - lastFrameStart;
        }
        lastFrameStart = event.time;
    });
    const update = (): void => {
        const fraction = mapView.mapRenderingManager.viewRenderManager?.dynamicResolutionFraction;
        if (fraction === undefined || Number.isNaN(fraction)) {
            DYNAMIC_RES_READOUT.text = "off";
            return;
        }
        const size = mapView.renderer.getDrawingBufferSize(new Vector2());
        const w = Math.floor(size.x * fraction);
        const h = Math.floor(size.y * fraction);
        const vrm = mapView.mapRenderingManager.viewRenderManager;
        const gpuMs = (vrm as unknown as { m_gpuFrameCost?: { lastMs: number } }).m_gpuFrameCost?.lastMs ?? 0;
        const gpu = gpuMs > 0 ? `  ·  GPU ${gpuMs.toFixed(1)} ms` : "";
        DYNAMIC_RES_READOUT.text = `${(fraction * 100).toFixed(1)}%  (${w}×${h})${gpu}`;
        dynamicResReadoutController?.updateDisplay();
    };
    dynamicResReadoutTimer = window.setInterval(update, 250);
}

/** Wire the control panel: one folder per stage, plus a global reset. */
function setupLabGui(mapView: MapView): void {
    // Start on the engine default so the panel opens showing what is running.
    const state: ILabState = {
        antialiasing: "fsr",
        ssr: { ...SSR_DEFAULTS },
        ssao: { ...SSAO_DEFAULTS },
        sharpen: { ...SHARPEN_DEFAULTS },
        vignette: { ...GRADING_DEFAULTS.vignette },
        brightnessContrast: { ...GRADING_DEFAULTS.brightnessContrast },
        hueSaturation: { ...GRADING_DEFAULTS.hueSaturation },
        sepia: { ...GRADING_DEFAULTS.sepia },
        autoExposure: {
            enabled: false,
            key: 1,
            lowPercent: 10,
            highPercent: 90,
            minBrightness: 0.03,
            maxBrightness: 8,
            speedUp: 3,
            speedDown: 1
        },
        localExposure: { ...LOCAL_EXPOSURE_DEFAULTS },
        fsr: { ...FSR_DEFAULTS, dynamicResolution: { ...FSR_DEFAULTS.dynamicResolution } }
    };

    const apply = (): void => applyLabState(mapView, state);

    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);

    const ssrFolder = gui.addFolder("SSR (via addReflectiveObject)");
    ssrFolder.add(state.ssr, "enabled").name("enabled").onChange(apply);
    ssrFolder.add(state.ssr, "intensity", 0, 2, 0.05).name("intensity").onChange(apply);
    ssrFolder.add(state.ssr, "resolutionScale", 0.25, 1, 0.05).name("resolution").onChange(apply);
    ssrFolder
        .add(state.ssr, "debug", { Off: 0, "UV encode": 1, Normals: 2 })
        .name("debug")
        .onChange(apply);
    ssrFolder.open();

    const ssaoFolder = gui.addFolder("SSAO");
    ssaoFolder.add(state.ssao, "enabled").name("enabled").onChange(apply);
    ssaoFolder.add(state.ssao, "radius", 2, 80, 1).name("radius (m)").onChange(apply);
    ssaoFolder.add(state.ssao, "intensity", 0, 3, 0.05).name("intensity").onChange(apply);
    ssaoFolder.add(state.ssao, "samples", 8, 32, 1).name("samples").onChange(apply);
    ssaoFolder.add(state.ssao, "resolutionScale", 0.25, 1, 0.05).name("resolution").onChange(apply);
    ssaoFolder.add(state.ssao, "fadeEnd", 1000, 20000, 500).name("fade end (m)").onChange(apply);
    ssaoFolder.open();

    const aaFolder = gui.addFolder("Antialiasing");
    aaFolder
        .add(state, "antialiasing", ["none", "taa", "smaa", "fsr"])
        .name("mode")
        .onChange(apply);
    aaFolder.open();

    const fsrFolder = gui.addFolder("FSR (temporal upscaler, default)");
    // The fixed ratio only applies while dynamic resolution is off.
    fsrFolder.add(state.fsr, "ratio", [1.0, 1.3, 1.5, 1.7, 2.0, 3.0]).name("ratio (fixed)").onChange(apply);
    fsrFolder.add(state.fsr, "sharpness", 0, 1, 0.05).name("sharpness").onChange(apply);
    fsrFolder.open();

    // UE's r.DynamicRes.*: the heuristic varies the render scale to hold the
    // frame time budget. The readout shows what it currently settles on.
    const dyn = state.fsr.dynamicResolution;
    const dynFolder = gui.addFolder("Dynamic resolution (UE r.DynamicRes)");
    dynFolder.add(dyn, "enabled").name("enabled").onChange(apply);
    dynFolder
        .add(dyn, "frameTimeBudgetMs", 5, 50, 0.1)
        .name("frame budget (ms)")
        .onChange(apply);
    dynFolder.add(dyn, "targetedHeadRoom", 0, 0.5, 0.01).name("headroom").onChange(apply);
    dynFolder
        .add(dyn, "minResolutionFraction", 0.25, 1, 0.01)
        .name("min scale")
        .onChange(apply);
    dynFolder
        .add(dyn, "maxResolutionFraction", 0.25, 1, 0.01)
        .name("max scale")
        .onChange(apply);
    const dynReadout = dynFolder.add(DYNAMIC_RES_READOUT, "text").name("render scale");
    dynReadout.domElement.style.pointerEvents = "none";
    dynamicResReadoutController = dynReadout;
    dynFolder.open();

    const sharpenFolder = gui.addFolder("Sharpen (post-AA)");
    sharpenFolder.add(state.sharpen, "enabled").name("enabled").onChange(apply);
    sharpenFolder.add(state.sharpen, "amount", 0, 1, 0.01).name("amount").onChange(apply);
    sharpenFolder.open();

    const vignetteFolder = gui.addFolder("Vignette");
    vignetteFolder.add(state.vignette, "enabled").onChange(apply);
    vignetteFolder.add(state.vignette, "offset", 0, 2, 0.05).name("offset").onChange(apply);
    vignetteFolder.add(state.vignette, "darkness", 0, 2, 0.05).name("darkness").onChange(apply);
    vignetteFolder.close();

    const aeFolder = gui.addFolder("Auto exposure (eye adaptation)");
    aeFolder.add(state.autoExposure, "enabled").name("enabled").onChange(apply);
    aeFolder.add(state.autoExposure, "key", 0.25, 4, 0.05).name("compensation").onChange(apply);
    aeFolder.add(state.autoExposure, "lowPercent", 1, 60, 1).name("low percent").onChange(apply);
    aeFolder.add(state.autoExposure, "highPercent", 40, 99, 1).name("high percent").onChange(apply);
    aeFolder
        .add(state.autoExposure, "minBrightness", 0.001, 1, 0.001)
        .name("min brightness")
        .onChange(apply);
    aeFolder
        .add(state.autoExposure, "maxBrightness", 0.5, 32, 0.5)
        .name("max brightness")
        .onChange(apply);
    aeFolder
        .add(state.autoExposure, "speedUp", 0.5, 8, 0.1)
        .name("speed up (ev/s)")
        .onChange(apply);
    aeFolder
        .add(state.autoExposure, "speedDown", 0.2, 8, 0.1)
        .name("speed down (ev/s)")
        .onChange(apply);
    aeFolder.close();

    // Local exposure: the toggle + the two contrast scales are what the
    // effect is for; 1 = identity on either scale.
    const leFolder = gui.addFolder("Local exposure (bilateral grid)");
    leFolder.add(state.localExposure, "enabled").name("enabled").onChange(apply);
    leFolder
        .add(state.localExposure, "highlightContrastScale", 0.2, 1, 0.01)
        .name("highlight contrast")
        .onChange(apply);
    leFolder
        .add(state.localExposure, "shadowContrastScale", 0.2, 1, 0.01)
        .name("shadow contrast")
        .onChange(apply);
    leFolder
        .add(state.localExposure, "detailStrength", 0, 2, 0.01)
        .name("detail strength")
        .onChange(apply);
    leFolder
        .add(state.localExposure, "blurredLuminanceBlend", 0, 1, 0.01)
        .name("blurred blend")
        .onChange(apply);
    leFolder
        .add(state.localExposure, "blurredLuminanceKernelSizePercent", 0, 100, 1)
        .name("blur kernel %")
        .onChange(apply);
    leFolder
        .add(state.localExposure, "middleGreyBias", -3, 3, 0.1)
        .name("middle grey bias")
        .onChange(apply);
    leFolder.open();

    const bcFolder = gui.addFolder("Brightness / Contrast");
    bcFolder.add(state.brightnessContrast, "enabled").onChange(apply);
    bcFolder
        .add(state.brightnessContrast, "brightness", -1, 1, 0.01)
        .name("brightness")
        .onChange(apply);
    bcFolder
        .add(state.brightnessContrast, "contrast", -1, 1, 0.01)
        .name("contrast")
        .onChange(apply);
    bcFolder.close();

    const hsFolder = gui.addFolder("Hue / Saturation");
    hsFolder.add(state.hueSaturation, "enabled").onChange(apply);
    hsFolder.add(state.hueSaturation, "hue", -1, 1, 0.01).name("hue").onChange(apply);
    hsFolder.add(state.hueSaturation, "saturation", -1, 1, 0.01).name("saturation").onChange(apply);
    hsFolder.close();

    const sepiaFolder = gui.addFolder("Sepia");
    sepiaFolder.add(state.sepia, "enabled").onChange(apply);
    sepiaFolder.add(state.sepia, "amount", 0, 1, 0.01).name("amount").onChange(apply);
    sepiaFolder.close();

    const watchFolder = gui.addFolder("Pipeline watch");
    watchFolder
        .add(
            {
                enabled: false
            },
            "enabled"
        )
        .name("enabled")
        .onChange((enabled: boolean): void => {
            if (enabled) {
                pipelineWatch = installPipelineWatch(mapView, { autoBaselineFrames: 240 });
                pipelineWatch.enableAlarm(true);
            } else {
                pipelineWatch?.dispose();
                pipelineWatch = null;
            }
        });
    watchFolder
        .add(
            {
                baseline: (): void => pipelineWatch?.markBaseline("manual")
            },
            "baseline"
        )
        .name("mark baseline");
    watchFolder.close();

    const badge = document.createElement("div");
    applyPanelStyle(badge);
    badge.style.cssText +=
        "position:fixed;left:12px;bottom:12px;font-size:11px;white-space:nowrap;";
    document.body.appendChild(badge);
    watchBadge = badge;
    updateWatchBadge();
    setInterval(updateWatchBadge, 500);

    gui.add(
        {
            reset: (): void => {
                // Rebuilding the panel is cheaper than tracking every
                // controller; the fresh state starts at the defaults, which
                // the end of this function pushes into the theme.
                gui.destroy();
                setupLabGui(mapView);
            }
        },
        "reset"
    ).name("Reset all");

    // Push the initial state once so the theme and the panel agree.
    applyLabState(mapView, state);
}

/** Example entry. */
async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;

    const { mapView } = await createExampleMap(canvas, {
        themeObject: buildTheme(),
        lookAt: {
            target: { ...CENTER, alt: 900 },
            zoomLevel: 16,
            tilt: 40,
            heading: 1.2
        }
    });
    logExampleInfo("fx-post-effects-lab", mapView);
    // Automation hook (not part of the public example surface).
    Object.assign(window, {
        __postLabDebug: {
            mapView,
            get watch(): PipelineWatch | null {
                return pipelineWatch;
            }
        }
    });

    addMirrorPlaza(mapView);

    // Real DEM content: the post chain is meant to be judged on streamed
    // terrain, not on the bare globe.
    const terrain = demoTerrain();
    mapView.setElevationSource(terrain);
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }));

    // The panel (and any patchTheme call) needs the resolved theme; this
    // await is race-free even if ThemeLoaded already fired.
    await mapView.getTheme();
    setupLabGui(mapView);

    // `?pipelineWatch=1`: install the recompile sentinel headlessly (same
    // wiring as the GUI checkbox) so automated runs can read
    // `__postLabDebug.watch.report()` without touching the panel.
    if (new URLSearchParams(window.location.search).has("pipelineWatch")) {
        pipelineWatch = installPipelineWatch(mapView, { autoBaselineFrames: 240 });
        pipelineWatch.enableAlarm(true);
    }

    startDynamicResReadout(mapView);
}

void main();
