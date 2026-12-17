/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Projected-decals showcase (public API only).
 *
 * Decals are a MapView-level post effect (ViewRenderManager chain, same home
 * as bloom/SSAO/SSR). Two kinds of receiving surfaces, so both decal behaviors
 * are visible (bench in ./scene):
 *
 *  - the flat top of a mesa with a pillar ring: decals lie on the plaza, and
 *    the pillars in front of them prove the depth occlusion (a decal behind a
 *    pillar stays hidden);
 *  - the natural terrain around it: terrain decals are box projections, so
 *    the pattern drapes over gullies and slopes. Their box depth is derived
 *    from the elevation data under the footprint and re-derived as that data
 *    refines (a box too shallow for the relief clips the decal).
 *
 * Three plaza decals show the per-decal knobs — tint, opacity, emissive, yaw —
 * and the stacking order (registration order = paint order); the panel drives
 * `postEffects.decals.enabled` and the primary decal through the public
 * MapView.addDecal/removeDecal API, and switches between camera views.
 *
 * `?test=1` runs the in-page decal cases (same window.__naniteTestResults
 * convention as the nanite page; scripts/nanite-gpu-tests.mjs drives it by URL).
 */

import { ArcGISTileProvider, type IDecalDef, type MapView, type Theme } from "@flywave/flywave.gl";

import {
    applyPanelStyle,
    createExampleGui,
    createExampleMap,
    demoTerrain,
    logExampleInfo
} from "../common";
import {
    addScene,
    applyView,
    makeDecalTexture,
    plazaGeo,
    terrainBox,
    terrainDecal,
    terrainDecalHolds,
    terrainRelief,
    TERRAIN_DECALS,
    type ITerrainDecalSpec,
    VIEWS
} from "./scene";

/** How often the terrain decals' boxes are re-checked against the elevation data (ms). */
const TERRAIN_SYNC_MS = 1000;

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

/** The three plaza decals, in paint order (first registered = bottom). */
function addPlazaDecals(mapView: MapView): IDecalDef[] {
    const fade = { fadeStart: 3000, fadeEnd: 6000 };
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
    // The pillar south of it stands between the decal and the plaza camera:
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

/**
 * The terrain decals, registered as their footprints' elevation data arrives
 * (the elevation provider answers nothing until the tiles stream in) and kept
 * in step with it: a box that no longer holds the relief is re-derived and
 * the decal re-registered in place (same slot, same stacking order).
 */
function addTerrainDecals(mapView: MapView): void {
    const textures = new Map<string, string>();
    const registered = new Map<ITerrainDecalSpec, IDecalDef>();
    const sync = (): void => {
        for (const spec of TERRAIN_DECALS) {
            const relief = terrainRelief(mapView, spec.x, spec.y, spec.half);
            if (relief === null) {
                continue; // elevation data not in yet
            }
            const live = registered.get(spec);
            if (live !== undefined && terrainDecalHolds(live, relief)) {
                continue;
            }
            if (live === undefined) {
                let texture = textures.get(spec.label);
                if (texture === undefined) {
                    texture = makeDecalTexture(spec.label, "checker");
                    textures.set(spec.label, texture);
                }
                const def = terrainDecal(mapView, spec, texture);
                if (def === null) {
                    continue;
                }
                mapView.addDecal(def);
                registered.set(spec, def);
            } else {
                // The ground outgrew the box (finer elevation data): re-derive
                // it in place — a registered def keeps its slot and order.
                const box = terrainBox(relief, spec.half);
                live.position.altitude = box.altitude;
                live.size = box.size;
                mapView.addDecal(live);
            }
            mapView.update();
        }
    };
    window.setInterval(sync, TERRAIN_SYNC_MS);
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
    const { mapView } = await createExampleMap(canvas, { themeObject: buildTheme() });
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

    const [primaryDef, stackedDef] = addPlazaDecals(mapView);

    // The camera goes through the public lookAt with an altitude-carrying
    // target ({latitude, longitude, altitude}): a plain {lat, lng, alt} would
    // DROP the altitude (LatLngLike has no alt) and put the camera below the
    // plaza. Views use an explicit distance — `zoomLevel` maps to a distance
    // through the viewport height, so the framing would change with the window.
    applyView(mapView, VIEWS.overview);
    mapView.update();

    // ---- 控制面板：开关 + 主贴花旋钮 + 视角 + 移除叠放贴花 ----
    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);
    const state: IDecalState = {
        enabled: true,
        opacity: primaryDef.opacity ?? 1,
        emissive: primaryDef.emissive ?? 0,
        fadeEnd: primaryDef.fadeEnd ?? 6000,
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
    folder.add(state, "fadeEnd", 500, 6000, 100).name("主贴花 fadeEnd (m)").onChange(apply);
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

    const views = gui.addFolder("View / 视角");
    const viewActions = {
        overview: (): void => applyView(mapView, VIEWS.overview),
        plaza: (): void => applyView(mapView, VIEWS.plaza),
        gully: (): void => applyView(mapView, VIEWS.gully),
        slope: (): void => applyView(mapView, VIEWS.slope)
    };
    views.add(viewActions, "overview").name("全景（广场 + 地形贴花）");
    views.add(viewActions, "plaza").name("广场贴花特写");
    views.add(viewActions, "gully").name("地形贴花 D · 冲沟");
    views.add(viewActions, "slope").name("地形贴花 E · 西坡");
    views.open();

    // ---- 地形贴花：随高程数据到达落地，并在数据细化后同步盒子 ----
    // ?test=1 时页面的地形贴花不挂：用例自带探针，测量中途冒出来的贴花会压在探针上。
    const testing = new URLSearchParams(window.location.search).get("test") === "1";
    if (!testing) {
        addTerrainDecals(mapView);
    }

    // ---- ?test=1：贴花页内用例（与 nanite 页同一 __naniteTestResults 约定）----
    if (testing) {
        void (async () => {
            const { SKIPPED } = await import("../nanite-test/unit-test-types");
            const out = window as unknown as { __naniteTestResults?: unknown };
            out.__naniteTestResults = { done: false };
            try {
                const { decalKernelCases } = await import("./decal-kernel-tests");
                const results: Array<{
                    name: string;
                    passed: boolean;
                    skipped: boolean;
                    detail: string;
                }> = [];
                for (const testCase of decalKernelCases) {
                    const outcome = await testCase.run({
                        pipelines: [],
                        rasters: [],
                        renderer: mapView.renderer,
                        shadow: null,
                        camera: mapView.camera
                    });
                    if (outcome === null) {
                        results.push({
                            name: testCase.name,
                            passed: true,
                            skipped: false,
                            detail: ""
                        });
                        console.info(`[fx-decal] PASS — ${testCase.name}`);
                    } else if (outcome === SKIPPED) {
                        results.push({
                            name: testCase.name,
                            passed: false,
                            skipped: true,
                            detail: ""
                        });
                        console.info(`[fx-decal] SKIP — ${testCase.name}`);
                    } else {
                        const detail = typeof outcome === "string" ? outcome : String(outcome);
                        results.push({
                            name: testCase.name,
                            passed: false,
                            skipped: false,
                            detail
                        });
                        console.error(`[fx-decal] FAIL ${detail} — ${testCase.name}`);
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
                    results: [
                        { name: "harness", passed: false, skipped: false, detail: String(error) }
                    ]
                };
            }
        })();
    }

    // 自动化/调试钩子（nanite 页同款约定；贴花用例从这里取 mapView）
    Object.assign(window, { naniteTest: { mapView } });
}

void main();
