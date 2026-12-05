/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Contact shadows — standalone test bed for the UnrealEngine
 * `CastScreenSpaceShadowRay` port (`theme.postEffects.screenSpaceShadow`).
 *
 * The SSAO probe range plays the cast: a sphere on a slab (the contact
 * ring), slat walls with 2–32 m gaps, a 3×3 box city and a colonnade. From
 * every pixel one ray is traced toward the sun and the scene depth is read
 * at 8 dithered points along it; a point that has slipped behind a stored
 * surface shadows the pixel. Every UE parameter is on its own control.
 *
 * Deliberately isolated: no clouds, no height fog, no SSAO — so toggling
 * `enabled` is a clean A/B, the only difference between the two frames being
 * the contact shadow. The cascaded shadow map stays on: contact shadows are
 * the floor UNDER it (bias gaps, small casters), not a replacement.
 *
 * Quick A/B: toggle "enabled", or run
 * `__flywave.mapView.patchTheme({ postEffects: { screenSpaceShadow: { enabled: false } } })`
 * in the page console.
 */

import {
    type IScreenSpaceShadowEffect,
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
import { buildProbeGroup, PROBE_CENTER as CENTER } from "../fx-ssao-probe/probeScene";

/** Local solar time of the scene: an afternoon sun throws readable shadows. */
const SUN_HOUR = 15;

/** Framing of the sphere contact and the box-city bases. */
const ZOOM = 17.3;
const TILT = 45;
const HEADING = 1.1;

/**
 * UE light parameters (`ContactShadowLength`, `bContactShadowLengthInWS`,
 * `ContactShadowCastingIntensity`); step count (8) and compare tolerance
 * (2.0) are UE's hard-coded call-site values.
 */
const SSH = {
    enabled: true,
    /** `ContactShadowLength` as a fraction of the screen height. */
    lengthScreen: 0.08,
    /** `ContactShadowLength` in meters, used with `lengthInWorldSpace`. */
    lengthWorld: 60,
    lengthInWorldSpace: false,
    castingIntensity: 1,
    debug: 0
};

/**
 * PCSS state (`atmosphere.sunShadowPCSS*`): UE `DirectionalPCSS` on the
 * cascaded sun shadow — contact-hardening penumbrae that complement the
 * pixel-level contact shadow above.
 */
const PCSS = {
    enabled: true,
    /** UE directional `Source Angle` (full degrees). */
    sourceAngle: 0.5,
    /** Max filter radius in shadow-map UV (`PCSSParameters.y`). */
    maxFilterSize: 0.1
};

type SshState = typeof SSH;

/** One theme section from the GUI state. */
function sshConfig(state: SshState): IScreenSpaceShadowEffect {
    return {
        enabled: state.enabled,
        length: state.lengthInWorldSpace ? state.lengthWorld : state.lengthScreen,
        lengthInWorldSpace: state.lengthInWorldSpace,
        castingIntensity: state.castingIntensity,
        debug: state.debug
    };
}

/**
 * Upstream `localDateControls.ts` convention: the scene's time-of-day is
 * local solar time at the target longitude, so the absolute epoch subtracts
 * `longitude / 15` hours from UTC on that day.
 */
function getLocalEpoch(longitude: number, timeOfDay: number): number {
    const epoch = Date.UTC(new Date().getUTCFullYear(), 5, 21, 0, 0, 0, 0);
    return epoch + (timeOfDay - longitude / 15) * 3_600_000;
}

/** Inline theme: atmosphere sun with cascaded shadows + the contact shadow. */
function buildTheme(): Theme {
    return {
        extends: "resources/tilezen_base_globe.json",
        lights: [],
        atmosphere: {
            enabled: true,
            sunTime: getLocalEpoch(CENTER.lng, SUN_HOUR),
            sunTimeTransitionDuration: 0,
            sunCastShadow: true,
            sunShadowPCSS: PCSS.enabled,
            sunShadowPCSSSourceAngle: PCSS.sourceAngle,
            sunShadowPCSSMaxFilterSize: PCSS.maxFilterSize,
            // Single-purpose page: nothing else may darken the probe range.
            clouds: false
        },
        postEffects: {
            // TAA, not SMAA: the factor's dither advances with the frame index
            // exactly as in UnrealEngine, which relies on its temporal
            // antialiasing to resolve it into a smooth shadow; under a purely
            // spatial antialiasing it stays a dense dither grain.
            antialiasing: "taa",
            screenSpaceShadow: sshConfig(SSH)
        },
        toneMappingMode: "agx-punchy",
        toneMappingExposure: 1
    };
}

/** Live controls for every UE contact shadow parameter. */
function setupGui(mapView: MapView): void {
    const state: SshState & { hour: number; aa: "none" | "smaa" | "taa" } = {
        ...SSH,
        hour: SUN_HOUR,
        aa: "taa"
    };
    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);

    // `enabled` is the only structural field (one rebuild); the rest are
    // uniform writes on the next frame.
    const pushSsh = (): void => {
        mapView.patchTheme({
            postEffects: {
                antialiasing: state.aa,
                screenSpaceShadow: sshConfig(state)
            }
        });
        mapView.update();
    };

    const folder = gui.addFolder("contact shadow (UE)");
    folder.add(state, "enabled").onChange(pushSsh);
    folder
        .add(state, "lengthScreen", 0.01, 0.4, 0.005)
        .name("length (screen height)")
        .onChange(pushSsh);
    folder.add(state, "lengthWorld", 5, 300, 5).name("length (m, world space)").onChange(pushSsh);
    folder.add(state, "lengthInWorldSpace").name("length in world space").onChange(pushSsh);
    folder.add(state, "castingIntensity", 0, 1, 0.05).name("casting intensity").onChange(pushSsh);
    folder
        .add(state, "debug", {
            "0 off": 0,
            "1 depth": 1,
            "2 sun dir": 2,
            "3 center distance": 3,
            "4 occlusion": 4,
            "5 visibility": 5,
            "6 hit distance": 6
        })
        .name("debug")
        .onChange(pushSsh);
    folder.open();

    const pcssFolder = gui.addFolder("shadow pcss (UE)");
    const pushPcss = (): void => {
        mapView.patchTheme({
            atmosphere: {
                sunShadowPCSS: PCSS.enabled,
                sunShadowPCSSSourceAngle: PCSS.sourceAngle,
                sunShadowPCSSMaxFilterSize: PCSS.maxFilterSize
            }
        });
        mapView.update();
    };
    pcssFolder.add(PCSS, "enabled").name("pcss enabled").onChange(pushPcss);
    pcssFolder
        .add(PCSS, "sourceAngle", 0.05, 5, 0.05)
        .name("sun source angle (deg)")
        .onChange(pushPcss);
    pcssFolder
        .add(PCSS, "maxFilterSize", 0.005, 0.5, 0.005)
        .name("max filter size (uv)")
        .onChange(pushPcss);
    pcssFolder.open();

    const view = gui.addFolder("view");
    view.add(state, "hour", 6, 18, 0.1)
        .name("local solar time (h)")
        .onChange(hour => {
            mapView.patchTheme({
                atmosphere: {
                    sunTime: getLocalEpoch(CENTER.lng, hour),
                    sunTimeTransitionDuration: 0
                }
            });
            mapView.update();
        });
    // The ray's 8 samples are dithered per frame exactly as in UnrealEngine
    // (`StateFrameIndexMod8`); TAA resolves that grain, other modes show it.
    view.add(state, "aa", ["none", "smaa", "taa"]).name("antialiasing").onChange(pushSsh);
    view.open();
}

/** Example entry: probe range + cascaded shadows + contact shadow GUI. */
async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const { mapView } = await createExampleMap(canvas, {
        enableShadows: true,
        themeObject: buildTheme(),
        lookAt: {
            // Tight framing: sphere contact + surrounding open slab.
            target: {
                lat: CENTER.lat + 40 / 111320,
                lng: CENTER.lng - 170 / (111320 * Math.cos((CENTER.lat * Math.PI) / 180)),
                alt: 506
            },
            zoomLevel: ZOOM,
            tilt: TILT,
            heading: HEADING
        }
    });
    logExampleInfo("fx-contact-shadow", mapView);

    // The probe range also casts into the cascaded shadow map, so the two
    // shadow systems can be compared side by side on the same geometry.
    const { group } = buildProbeGroup(mapView);
    group.traverse((object: { castShadow?: boolean; receiveShadow?: boolean }) => {
        object.castShadow = true;
        object.receiveShadow = true;
    });

    const terrain = demoTerrain();
    // The probe camera must hold its framing; terrain raycast collision would
    // slide it off the lookAt (it participates in collision by default).
    terrain.enableCameraCollision = false;
    mapView.setElevationSource(terrain);
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }));

    // patchTheme throws before the theme finished loading; getTheme() resolves
    // exactly then and is race-free even if the load already completed.
    await mapView.getTheme();
    setupGui(mapView);
}

void main().catch(error => {
    console.error("fx-contact-shadow failed:", error);
});
