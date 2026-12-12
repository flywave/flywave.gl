/* Copyright (C) 2025 flywave.gl contributors */
/* Scene content ported from @pmndrs/upscaler v0.6.0 examples (MIT, (c) Dennis Smolek /
 * Poimandres) — upstream examples/s3-how-low — rendered here through THIS engine's
 * map pipeline (MapView scene pass at reduced resolution + the vendored FSR core in
 * the VRM chain), which is the integration the upstream demo does not cover.
 */

import {
    GeoCoordinates,
    MapView,
    MapViewEventNames,
    type MapAnchor
} from "@flywave/flywave.gl";

import * as THREE from "three/webgpu";

import { createExampleGui, applyPanelStyle } from "../common";
import type GUI from "dat.gui";

import { buildYardScene } from "./scene";

/** Scene center (Shandong, China) — same plateau spot as the post-effects lab. */
const CENTER = { lat: 36.4902, lng: 118.1742 };
/** Anchor altitude — the local DEM around Taiyi/Shandong is ~500 m (the post-effects
 * lab's PLATEAU_ALT); anything lower buries the yard inside the streamed terrain. */
const YARD_ALT = 4;

const getMapCanvas = (): HTMLCanvasElement => {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    if (!canvas) throw new Error("Map canvas element not found");
    return canvas;
};

/** GUI state, mirrored into the theme through `postEffects.fsr`. */
const state = {
    antialiasing: "fsr" as "smaa" | "fsr",
    ratio: 1.5,
    sharpness: 0.8,
    dynamicResolution: true
};

let mapView: MapView;

/** dat.gui repaints a controller only when told to; `apply()` can also be driven programmatically. */
const guiControllers: Array<{ updateDisplay(): unknown }> = [];

/**
 * Pushes the GUI state into the engine. `fsr` is a theme field, so one patch
 * carries the mode, the ratio and the dynamic resolution switch together;
 * the rendering manager syncs it into the VRM and rebuilds the graph only
 * when something structural changed.
 */
function apply(): void {
    // dat.gui's option controller hands dropdown values back as STRINGS
    // (lil-gui converted; dat.gui does not) — coerce before anything reads them.
    state.ratio = Number(state.ratio);
    state.sharpness = Number(state.sharpness);
    mapView.patchTheme({
        postEffects: {
            antialiasing: state.antialiasing,
            fsr: {
                ratio: state.ratio,
                sharpness: state.sharpness,
                dynamicResolution: { enabled: state.dynamicResolution }
            }
        }
    });
    guiControllers.forEach(controller => controller.updateDisplay());
    updateReadout();
}

/** Readout: the scene pass resolution the FSR core upscales, and how it was chosen. */
function updateReadout(): void {
    const el = document.getElementById("fsrReadout");
    if (!el) return;
    const manager = mapView.mapRenderingManager;
    const vrm = manager.viewRenderManager;
    const node = vrm?.m_fsrNode as unknown as
        | {
              upscaler: {
                  _core: {
                      renderWidth: number;
                      renderHeight: number;
                      displayWidth: number;
                      displayHeight: number;
                      jitterPhaseCount: number;
                  };
              };
          }
        | undefined;
    const core = node?.upscaler?._core;
    if (vrm?.config?.antialiasing !== "fsr" || core == null) {
        el.textContent = `antialiasing: ${vrm?.config?.antialiasing ?? "none"} (full resolution)`;
        return;
    }
    const share =
        ((core.renderWidth * core.renderHeight) /
            (core.displayWidth * core.displayHeight)) *
        100;
    const dynamic = manager.fsr.dynamicResolution.enabled;
    const scale = vrm.dynamicResolutionFraction;
    const how = dynamic
        ? `dynamic ${(scale * 100).toFixed(1)}%`
        : `ratio ${manager.fsr.ratio.toFixed(2)}x`;
    // GPU cost of one frame (render passes + FSR compute), from the engine's
    // timestamp probe. Not the frame interval: under vsync that is the refresh
    // period whenever the GPU keeps up, and an idle gap otherwise.
    const gpuMs = vrm?.frameGpuMs ?? 0;
    const frame = gpuMs > 0 ? `  ·  GPU ${gpuMs.toFixed(1)} ms` : "";
    el.textContent =
        `FSR (${how}) — scene pass ${core.renderWidth}x${core.renderHeight} -> ` +
        `${core.displayWidth}x${core.displayHeight} (${share.toFixed(1)}% of the pixels)` +
        `${frame}`;
}

async function main(): Promise<void> {
    const canvas = getMapCanvas();

    const { mapView: view } = await (await import("../common")).createExampleMap(canvas, {
        // Deliberately MINIMAL theme, no `extends`: streaming tilezen terrain
        // would bury the yard (local DEM ≈ 500 m) and its collision raycasts
        // shove the camera kilometres away (verified 14 km drift). With no data
        // sources the yard sits on the atmosphere's ground sphere at alt 4 and
        // the camera stays put.
        themeObject: {
            lights: [],
            // Authoritative shadow switch — theme level, not the map options.
            enableShadows: true,
            atmosphere: {
                enabled: true,
                // Fixed mid-morning sun over Shandong (UTC 03:30 = 11:30 local
                // even in December): "黑屏先查太阳" — a Date.now() sunTime at
                // 17:00 local is after winter sunset and the whole yard is night.
                sunTime: new Date().setUTCHours(3, 30, 0, 0),
                sunTimeTransitionDuration: 0
            },
            postEffects: {
                antialiasing: "fsr"
            }
        },
        lookAt: {
            target: { lat: CENTER.lat, lng: CENTER.lng, alt: YARD_ALT + 4 },
            zoomLevel: 19.35,
            tilt: 28,
            heading: 0
        }
    });
    mapView = view;

    // OPEN BUG (2026-12-12): with aerial perspective ON, the composite's
    // surface branch blacks out anchored content — the sky branch and the
    // raw background still render, so the frame reads as "atmosphere over
    // nothing". Bisected: aerial off ⇒ the yard renders perfectly (SMAA and
    // FSR alike). Shipped off here until the surface branch is fixed; the sky
    // itself keeps rendering through scene.backgroundNode.
    view.mapRenderingManager.viewRenderManager.config.aerialPerspective.enabled = false;

    //* The yard: one anchor carries the whole ported scene. The anchor's local
    // frame is Z-up; the ported yard is three's Y-up, so the group rotates
    // +90° about X to stand it on the ground plane. The scene pass sees it as
    // ordinary static world geometry — exactly what the camera-velocity MRT
    // measures, so the FSR reprojection is exact for every prop (the spoked
    // wheel is deliberately not spun: object motion is outside the map
    // velocity model, and a spinning 48-spoke wheel would smear).
    // The yard was authored as a THREE.Scene container; as an anchor payload it
    // rides as a plain group (Object3D under the anchor's ENU frame).
    const { scene: props } = buildYardScene();
    // The yard is authored Y-up (three convention); the ENU tangent frame is
    // Z-up, so the props rotate +90° about X inside the anchor.
    props.rotation.x = Math.PI / 2;
    const holder = new THREE.Group();
    holder.add(props);
    // SPHERICAL UP: MapAnchors.update only writes the anchor POSITION (in the
    // projection's ECEF world frame, where Z is the EARTH'S POLAR AXIS) and
    // never touches rotation. Left unoriented, the yard's "up" points at the
    // pole — a 53.5° lean at this latitude (measured: ECEF up here is
    // (-0.379, 0.709, 0.594) vs the yard's unaligned (0,0,1)). Orient the
    // anchor to the local ENU frame so its Z is the geodetic vertical.
    const lat = (CENTER.lat * Math.PI) / 180;
    const lng = (CENTER.lng * Math.PI) / 180;
    const east = new THREE.Vector3(-Math.sin(lng), Math.cos(lng), 0);
    const up = new THREE.Vector3(
        Math.cos(lat) * Math.cos(lng),
        Math.cos(lat) * Math.sin(lng),
        Math.sin(lat)
    );
    const north = new THREE.Vector3().crossVectors(up, east);
    const yard: MapAnchor<THREE.Group> = new THREE.Group();
    yard.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(east, north, up));
    yard.add(holder);
    yard.anchor = new GeoCoordinates(CENTER.lat, CENTER.lng, YARD_ALT);
    mapView.mapAnchors.add(yard);

    //* GUI.
    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);
    guiControllers.push(
        gui.add(state, "antialiasing", ["smaa", "fsr"]).name("antialiasing").onChange(apply),
        gui.add(state, "ratio", [1.0, 1.3, 1.5, 1.7, 2.0]).name("fsr ratio").onChange(apply),
        gui.add(state, "sharpness", 0, 1, 0.05).name("fsr sharpness").onChange(apply),
        // UE's dynamic resolution: the heuristic varies the render scale to hold
        // the frame time budget; the ratio above is the fixed fallback.
        gui.add(state, "dynamicResolution").name("dynamic resolution").onChange(apply)
    );
    gui.open();

    const readout = document.createElement("div");
    readout.id = "fsrReadout";
    readout.style.cssText =
        "position:fixed;left:50%;bottom:14px;transform:translateX(-50%);padding:8px 14px;" +
        "background:rgba(8,10,14,.84);border:1px solid rgba(255,255,255,.12);border-radius:9px;" +
        "color:#cfd8e3;font:12px/1.5 ui-monospace,Menlo,monospace;z-index:6;pointer-events:none;";
    document.body.appendChild(readout);

    // The readout follows the rendered frames: the graph builds on the first
    // one, and the dynamic resolution keeps moving the scale afterwards. The
    // GPU cost updates a couple of readbacks behind the frame it describes.
    mapView.addEventListener(MapViewEventNames.AfterRender, () => updateReadout());

    (window as unknown as { __fsrMapYard: object }).__fsrMapYard = {
        mapView,
        state,
        apply,
        updateReadout
    };
}

try {
    await main();
} catch (error) {
    console.error("Example initialization failed:", error);
}
