/* Copyright (C) 2025 flywave.gl contributors */

/**
 * 细轨 AA 稳定性实验台：用货场孪生 `railway-track` story 的同一份站场股道数据、
 * 同一机位（260 m / 45° / 正北）复现那组"亚像素细线"内容，并可在同一画面上
 * 切换 none / taa / smaa / fsr、固定比例与动态分辨率，用来对比细轨的时域稳定性。
 *
 * 为什么单开一页：细轨的宽度在这个机位只有约 0.3 个显示像素，累积/上采样策略的
 * 差异会被放大到肉眼可见；在内置浏览器被遮挡（rAF 停摆）或静态截图里都看不出来。
 * 判读方法见页面底部读数与 `window.__railLab` 钩子（外部脚本逐帧取数）。
 */

import {
    type MapAnchor,
    type Theme,
    GeoCoordinates,
    MapView,
    MapViewEventNames
} from "@flywave/flywave.gl";

import * as THREE from "three/webgpu";

import { applyPanelStyle, createExampleGui, createExampleMap } from "../common";
import { RAILWAY_TRACKS } from "./tracks";
import { buildRailwayScene } from "./railway";

/** The story's view target: the middle of the yard's four running tracks. */
const CENTER = { lat: 37.6895, lng: 112.6342 };
/** The story's camera: 260 m out, 45° down, north-up. */
const VIEW = { distance: 260, tilt: 45, heading: 0 };

const getMapCanvas = (): HTMLCanvasElement => {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    if (!canvas) {
        throw new Error("Map canvas not found");
    }
    return canvas;
};

/** GUI state, mirrored into the theme through `postEffects`. */
const state = {
    antialiasing: "fsr" as "none" | "taa" | "smaa" | "fsr",
    ratio: 1.5,
    sharpness: 0.8,
    // Neutral baseline: the fixed 1.5x the engine's default ratio describes.
    // Turning this on lets UE's heuristic pick the scale — on a GPU-bound view
    // it pins to the floor (0.5 = 2x), which is the worst case for thin lines.
    dynamicResolution: false
};

let mapView: MapView;
const guiControllers: Array<{ updateDisplay(): unknown }> = [];

/** Pushes the GUI state into the theme (one patch: mode + ratio + scale heuristic). */
function apply(): void {
    // dat.gui hands dropdown values back as strings — coerce before use.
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

/** Bottom readout: AA mode, the scene pass size actually upscaled, GPU cost. */
function updateReadout(): void {
    const el = document.getElementById("railReadout");
    if (!el) {
        return;
    }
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
    const mode = vrm?.config?.antialiasing ?? "none";
    if (mode !== "fsr" || core == null) {
        el.textContent = `antialiasing: ${mode} (full resolution)`;
        return;
    }
    const share =
        ((core.renderWidth * core.renderHeight) / (core.displayWidth * core.displayHeight)) * 100;
    const how = manager.fsr.dynamicResolution.enabled
        ? `dynamic ${(vrm.dynamicResolutionFraction * 100).toFixed(1)}%`
        : `ratio ${manager.fsr.ratio.toFixed(2)}x`;
    const gpuMs = vrm.frameGpuMs ?? 0;
    const frame = gpuMs > 0 ? `  ·  GPU ${gpuMs.toFixed(1)} ms` : "";
    el.textContent =
        `FSR (${how}) — scene pass ${core.renderWidth}x${core.renderHeight} -> ` +
        `${core.displayWidth}x${core.displayHeight} (${share.toFixed(1)}% of the pixels)` +
        `  ·  ${core.jitterPhaseCount} jitter phases${frame}`;
}

async function main(): Promise<void> {
    const canvas = getMapCanvas();

    const { mapView: view } = await createExampleMap(canvas, {
        // Deliberately minimal: no imagery, no terrain, no atmosphere — the
        // yard story's rails sit on a black background, and a streamed basemap
        // would bury them (and its collision raycasts would move the camera).
        themeObject: {
            clearColor: "#050507",
            enableShadows: false,
            atmosphere: { enabled: false },
            lights: [
                {
                    type: "ambient",
                    name: "rail-ambient",
                    color: "#8f9bb0",
                    intensity: 0.55
                },
                {
                    type: "directional",
                    name: "rail-sun",
                    color: "#fff0d8",
                    intensity: 2.1,
                    direction: { x: 0.35, y: -0.8, z: 0.5 }
                }
            ],
            postEffects: {
                antialiasing: "fsr",
                fsr: { ratio: 1.5, sharpness: 0.8, dynamicResolution: { enabled: false } }
            }
        } satisfies Theme,
        lookAt: {
            target: { lat: CENTER.lat, lng: CENTER.lng, alt: 0 },
            distance: VIEW.distance,
            tilt: VIEW.tilt,
            heading: VIEW.heading
        },
        // A stability lab: the camera stays where the comparison started.
        controls: false
    });
    mapView = view;

    // The tracks ride in one MapAnchor at the story's centre. The anchor's
    // local frame is the projection's ECEF world frame; orient it to the local
    // ENU basis so the geometry's z is "up" (MapAnchors only writes position).
    const rails = buildRailwayScene(RAILWAY_TRACKS, CENTER);
    const holder: MapAnchor<THREE.Group> = new THREE.Group();
    const rad = Math.PI / 180;
    const east = new THREE.Vector3(-Math.sin(CENTER.lng * rad), Math.cos(CENTER.lng * rad), 0);
    const up = new THREE.Vector3(
        Math.cos(CENTER.lat * rad) * Math.cos(CENTER.lng * rad),
        Math.cos(CENTER.lat * rad) * Math.sin(CENTER.lng * rad),
        Math.sin(CENTER.lat * rad)
    );
    const north = new THREE.Vector3().crossVectors(up, east);
    holder.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(east, north, up));
    holder.add(rails);
    holder.anchor = new GeoCoordinates(CENTER.lat, CENTER.lng, 0);
    mapView.mapAnchors.add(holder);

    //* GUI.
    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);
    guiControllers.push(
        gui
            .add(state, "antialiasing", ["none", "taa", "smaa", "fsr"])
            .name("antialiasing")
            .onChange(apply),
        gui.add(state, "ratio", [1.0, 1.3, 1.5]).name("fsr ratio").onChange(apply),
        gui.add(state, "sharpness", 0, 1, 0.05).name("fsr sharpness").onChange(apply),
        gui
            .add(state, "dynamicResolution")
            .name("dynamic resolution")
            .onChange(apply)
    );
    gui.open();

    const readout = document.createElement("div");
    readout.id = "railReadout";
    readout.style.cssText =
        "position:fixed;left:50%;bottom:14px;transform:translateX(-50%);padding:8px 14px;" +
        "background:rgba(8,10,14,.84);border:1px solid rgba(255,255,255,.12);border-radius:9px;" +
        "color:#cfd8e3;font:12px/1.5 ui-monospace,Menlo,monospace;z-index:6;pointer-events:none;";
    document.body.appendChild(readout);

    mapView.addEventListener(MapViewEventNames.AfterRender, () => updateReadout());
    updateReadout();

    // Continuous frames: the point of this page is the rails' temporal
    // behaviour — an on-demand map would render one frame and stop, freezing
    // the accumulation (and the dynamic resolution heuristic's feedback).
    mapView.beginAnimation();

    // Automation hook for frame-by-frame stability measurements.
    (window as unknown as { __railLab: object }).__railLab = {
        mapView,
        state,
        apply,
        updateReadout
    };
}

main().catch((error: unknown) => {
    console.error("Example initialization failed:", error);
});
