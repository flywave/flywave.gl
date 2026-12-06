/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Projected-decals showcase (public API only).
 *
 * Decals are a MapView-level post effect (ViewRenderManager chain, same home
 * as bloom/SSAO/SSR). The bench is a flat-topped mesa with a pillar ring
 * (see ./scene): decals lie on the plaza top, and the pillars in front of
 * them prove the depth occlusion (a decal behind a pillar stays hidden).
 * Three decals show the per-decal knobs — tint, opacity, emissive, yaw — and
 * the stacking order (registration order = paint order); the panel drives
 * `postEffects.decals.enabled` and the primary decal through the public
 * MapView.addDecal/removeDecal API.
 *
 * `?test=1` runs the in-page decal cases (same window.__naniteTestResults
 * convention as the nanite page; scripts/nanite-gpu-tests.mjs drives it by URL).
 */

import {
    ArcGISTileProvider,
    type IDecalDef,
    type MapView,
    type Theme
} from "@flywave/flywave.gl";

import { applyPanelStyle, createExampleGui, createExampleMap, demoTerrain, logExampleInfo } from "../common";
import {
    CENTER,
    DEFAULT_VIEW,
    addScene,
    makeDecalTexture,
    plazaGeo,
    PLATEAU_ALT
} from "./scene";

/** Theme: daylight globe + the decal stage switched on. */
function buildTheme(): Theme {
    return {
        extends: "resources/tilezen_base_globe.json",
        lights: [],
        atmosphere: {
            enabled: true,
            sunTime: new Date().setHours(15, 0, 0, 0)
        },
        postEffects: {
            antialiasing: "smaa",
            decals: { enabled: true }
        }
    };
}

/** The three demo decals, in paint order (first registered = bottom). */
function addDecals(mapView: MapView): IDecalDef[] {
    const fade = { fadeStart: 1200, fadeEnd: 2400 };
    const primary: IDecalDef = {
        position: plazaGeo(mapView, 0, 0),
        yaw: 0,
        size: [4, 70, 70],
        texture: makeDecalTexture("A"),
        tint: 0xffffff,
        opacity: 1,
        emissive: 0,
        ...fade
    };
    // Registered after the primary, so it lies ON TOP of it where the two
    // overlap (registration order = stacking order): its north-west corner
    // covers the primary's north-east corner, semi-transparent.
    const stacked: IDecalDef = {
        position: plazaGeo(mapView, 55, 55),
        yaw: Math.PI / 4,
        size: [4, 40, 40],
        texture: makeDecalTexture("B"),
        tint: 0xffd24a,
        opacity: 0.85,
        emissive: 0,
        ...fade
    };
    // The pillar south of it stands between the decal and the default camera:
    // the strip of the decal behind the pillar is not drawn (depth occlusion).
    const occluded: IDecalDef = {
        position: plazaGeo(mapView, -125, -20),
        yaw: 0,
        size: [4, 40, 40],
        texture: makeDecalTexture("C"),
        tint: 0x7fc4ff,
        opacity: 1,
        emissive: 0.4,
        ...fade
    };
    mapView.addDecal(primary);
    mapView.addDecal(stacked);
    mapView.addDecal(occluded);
    mapView.update();
    return [primary, stacked, occluded];
}

interface IDecalState {
    enabled: boolean;
    opacity: number;
    emissive: number;
    fadeEnd: number;
    yawDeg: number;
}

async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const { mapView } = await createExampleMap(canvas, {
        themeObject: buildTheme(),
        lookAt: {
            // The plaza top center, with an explicit distance: `zoomLevel` maps
            // to a distance through the viewport height, a distance does not.
            // `target.alt` is honored here (createExampleMap wraps the target
            // in a GeoCoordinates) — a plain {lat, lng, alt} handed to
            // mapView.lookAt later would DROP the altitude (LatLngLike has no
            // alt), putting the camera below the plaza.
            target: { lat: CENTER.lat, lng: CENTER.lng, alt: PLATEAU_ALT },
            ...DEFAULT_VIEW
        }
    });
    logExampleInfo("fx-decal", mapView);

    // Scene before the elevation source (mapAnchors placement is settled in
    // this order; the SSAO probe does the same).
    addScene(mapView);

    const terrain = demoTerrain();
    // The demo camera must hold its framing: the terrain raycast collision
    // would slide it off the lookAt.
    terrain.enableCameraCollision = false;
    mapView.setElevationSource(terrain);
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }));

    const [primaryDef, stackedDef] = addDecals(mapView);

    // ---- 控制面板：开关 + 主贴花旋钮 + 移除叠放贴花 ----
    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);
    const state: IDecalState = {
        enabled: true,
        opacity: primaryDef.opacity ?? 1,
        emissive: primaryDef.emissive ?? 0,
        fadeEnd: primaryDef.fadeEnd ?? 2400,
        yawDeg: 0
    };
    const apply = (): void => {
        mapView.patchTheme({ postEffects: { decals: { enabled: state.enabled } } });
        // opacity / emissive / fade are read off the def every frame; only the
        // placement (yaw) needs the def re-registered — re-adding a registered
        // def updates it in place and keeps its paint order.
        primaryDef.opacity = state.opacity;
        primaryDef.emissive = state.emissive;
        primaryDef.fadeEnd = state.fadeEnd;
        const yaw = (state.yawDeg * Math.PI) / 180;
        if (primaryDef.yaw !== yaw) {
            primaryDef.yaw = yaw;
            mapView.addDecal(primaryDef);
        }
        mapView.update();
    };
    const folder = gui.addFolder("Decals / 贴花");
    folder.add(state, "enabled").name("enabled").onChange(apply);
    folder.add(state, "opacity", 0, 1, 0.05).name("主贴花 opacity").onChange(apply);
    folder.add(state, "emissive", 0, 2, 0.1).name("主贴花 emissive").onChange(apply);
    folder.add(state, "fadeEnd", 100, 3000, 50).name("主贴花 fadeEnd (m)").onChange(apply);
    folder.add(state, "yawDeg", 0, 360, 5).name("主贴花 yaw (°)").onChange(apply);
    folder
        .add(
            {
                removeStacked: () => {
                    mapView.removeDecal(stackedDef);
                }
            },
            "removeStacked"
        )
        .name("移除叠放贴花");
    folder.open();

    // ---- ?test=1：贴花页内用例（与 nanite 页同一 __naniteTestResults 约定）----
    const params = new URLSearchParams(window.location.search);
    if (params.get("test") === "1") {
        void (async () => {
            const { SKIPPED } = await import("../nanite-test/unit-test-types");
            const out = window as unknown as { __naniteTestResults?: unknown };
            out.__naniteTestResults = { done: false };
            try {
                const { decalKernelCases } = await import("./decal-kernel-tests");
                const results: Array<{ name: string; passed: boolean; skipped: boolean; detail: string }> = [];
                for (const testCase of decalKernelCases) {
                    const outcome = await testCase.run({
                        pipelines: [],
                        rasters: [],
                        renderer: mapView.renderer,
                        shadow: null,
                        camera: mapView.camera
                    });
                    if (outcome === null) {
                        results.push({ name: testCase.name, passed: true, skipped: false, detail: "" });
                        console.info(`[fx-decal] PASS — ${testCase.name}`);
                    } else if (outcome === SKIPPED) {
                        results.push({ name: testCase.name, passed: false, skipped: true, detail: "" });
                        console.info(`[fx-decal] SKIP — ${testCase.name}`);
                    } else {
                        results.push({ name: testCase.name, passed: false, skipped: false, detail: outcome });
                        console.error(`[fx-decal] FAIL ${outcome} — ${testCase.name}`);
                    }
                }
                out.__naniteTestResults = {
                    done: true,
                    passed: results.filter(r => r.passed).length,
                    failed: results.filter(r => !r.passed && !r.skipped).length,
                    skipped: results.filter(r => r.skipped).length,
                    results
                };
            } catch (error) {
                out.__naniteTestResults = {
                    done: true,
                    passed: 0,
                    failed: 1,
                    skipped: 0,
                    results: [{ name: "harness", passed: false, skipped: false, detail: String(error) }]
                };
            }
        })();
    }

    // 自动化/调试钩子（nanite 页同款约定；贴花用例从这里取 mapView）
    Object.assign(window, { naniteTest: { mapView } });
}

void main();
