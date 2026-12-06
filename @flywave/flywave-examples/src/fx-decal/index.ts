/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Projected-decals showcase (public API only).
 *
 * Decals are a MapView-level post effect (ViewRenderManager chain, same home
 * as bloom/SSAO/SSR) — this page is their primary demo/test host, decoupled
 * from the nanite rig: a plaza + pillars scene renders the depth that the
 * decal layer reconstructs, so occlusion (a decal hidden behind a pillar)
 * is directly visible. Three decals demonstrate multi-slot blending, tint
 * and yaw; the panel drives postEffects.decals.enabled and the per-decal
 * knobs through patchTheme / addDecal-removeDecal.
 *
 * `?test=1` runs the decal coverage kernel case (same window.__naniteTestResults
 * convention as the nanite page; scripts/nanite-gpu-tests.mjs drives it by URL).
 */

import {
    ArcGISTileProvider,
    GeoCoordinates,
    type MapAnchor,
    type MapView,
    type Theme
} from "@flywave/flywave.gl";

import { BoxGeometry, Color, Mesh, MeshBasicNodeMaterial } from "three/webgpu";

import { applyPanelStyle, createExampleGui, createExampleMap, demoTerrain, logExampleInfo } from "../common";

/** Scene center (Shandong, China; same plateau trick as the post-effects lab). */
const CENTER = { lat: 36.4902, lng: 118.1742 };
const PLATEAU_ALT = 500;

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

/** High-contrast decal texture: 45° stripes + border + U corner (canvas → data URL). */
function makeDecalTexture(label = "U"): string {
    const c = document.createElement("canvas");
    c.width = 256;
    c.height = 256;
    const g = c.getContext("2d")!;
    g.fillStyle = "#d8d8d8";
    g.fillRect(0, 0, 256, 256);
    g.fillStyle = "#ff7f27";
    for (let i = -256; i < 256; i += 64) {
        g.save();
        g.translate(i, 0);
        g.rotate(Math.PI / 4);
        g.fillRect(0, -400, 24, 800);
        g.restore();
    }
    g.strokeStyle = "#111";
    g.lineWidth = 10;
    g.strokeRect(5, 5, 246, 246);
    g.fillStyle = "#111";
    g.fillRect(0, 0, 60, 60);
    g.fillStyle = "#fff";
    g.font = "bold 40px monospace";
    g.fillText(label, 14, 44);
    return c.toDataURL("image/png");
}

/** Plaza + pillars: the depth scene the decals land on (pillars = occluders). */
function addScene(mapView: MapView): void {
    const plaza: MapAnchor<Mesh> = new Mesh(
        // [VIS-TEST] 纯红广场——不可能与地形色混淆
        new BoxGeometry(420, 420, 8),
        new MeshBasicNodeMaterial({ color: new Color(0xff0000) })
    );
    plaza.position.setZ(4);
    plaza.anchor = new GeoCoordinates(CENTER.lat, CENTER.lng, PLATEAU_ALT - 2);
    mapView.mapAnchors.add(plaza);

    // [VIS-TEST] 柱子全部纯绿/纯蓝交替
    const pillarColors = [0x00ff00, 0x0000ff, 0x00ff00, 0x0000ff, 0x00ff00, 0x0000ff];
    pillarColors.forEach((color, i) => {
        const angle = (i / pillarColors.length) * Math.PI * 2;
        const height = 120 + i * 18;
        const pillar: MapAnchor<Mesh> = new Mesh(
            new BoxGeometry(55, 55, height),
            new MeshBasicNodeMaterial({ color: new Color(color) })
        );
        pillar.position.setZ(height / 2);
        pillar.anchor = new GeoCoordinates(
            CENTER.lat + Math.sin(angle) * 0.0009,
            CENTER.lng + Math.cos(angle) * 0.0012,
            PLATEAU_ALT
        );
        mapView.mapAnchors.add(pillar);
    });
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
            // 靶点在场景上方 400m（lab 同款）：相机在广场板之上俯视，
            // 贴花与柱子遮挡关系直接可见
            // lab 同款成熟构图（靶点在场景上方，相机俯视整个贴花场）；
            // target 用普通对象（lab 同款）——GeoCoordinates 实例在 lookAt 里走另一条
            // 处理路径，机位会变（实测相机 1.8km vs lab 2.7km，场景出框）
            target: { lat: CENTER.lat, lng: CENTER.lng, alt: PLATEAU_ALT + 400 },
            zoomLevel: 16,
            tilt: 40,
            heading: 1.2
        }
    });
    logExampleInfo("fx-decal", mapView);

    // 场景先于地形接线（lab 同款顺序——mapAnchors 的落位在 add 时按当前状态定，
    // 顺序不同会落错半球，实测 7 个锚点全被甩到南太平洋）
    addScene(mapView);
    const terrain = demoTerrain();
    mapView.setElevationSource(terrain);
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }));

    // 主贴花（橙条纹）+ 叠放的第二张（黄 tint、yaw 90°、半透明）+ 柱子后面
    // 的一张（默认被柱子挡住 = 遮挡正确性的直接参照；GUI 里可拖出来）
    const primaryDef = {
        position: new GeoCoordinates(CENTER.lat, CENTER.lng, PLATEAU_ALT),
        yaw: 0,
        size: [3, 60, 60],
        texture: makeDecalTexture(),
        tint: 0xffffff,
        opacity: 1,
        emissive: 0,
        fadeStart: 2000,
        fadeEnd: 8000
    };
    const stackedDef = {
        position: new GeoCoordinates(CENTER.lat + 0.00008, CENTER.lng + 0.00008, PLATEAU_ALT),
        yaw: Math.PI / 2,
        size: [3, 30, 30],
        texture: makeDecalTexture(),
        tint: 0xffe066,
        opacity: 0.85,
        emissive: 0,
        fadeStart: 2000,
        fadeEnd: 8000
    };
    const occludedDef = {
        position: new GeoCoordinates(CENTER.lat + Math.sin(Math.PI / 3) * 0.0009, CENTER.lng + Math.cos(Math.PI / 3) * 0.0012, PLATEAU_ALT),
        yaw: 0,
        size: [3, 40, 40],
        texture: makeDecalTexture("V"),
        tint: 0x66ccff,
        opacity: 1,
        emissive: 0.4,
        fadeStart: 2000,
        fadeEnd: 8000
    };
    mapView.addDecal(primaryDef);
    mapView.addDecal(stackedDef);
    mapView.addDecal(occludedDef);
    mapView.update();

    // ---- 控制面板：开关 + 逐贴花旋钮 + 增删 ----
    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);
    const state: IDecalState = {
        enabled: true,
        opacity: 1,
        emissive: 0,
        fadeEnd: 8000,
        yawDeg: 0
    };
    const apply = (): void => {
        mapView.patchTheme({ postEffects: { decals: { enabled: state.enabled } } });
        (primaryDef as unknown as { opacity: number }).opacity = state.opacity;
        (primaryDef as unknown as { emissive: number }).emissive = state.emissive;
        (primaryDef as unknown as { fadeEnd: number }).fadeEnd = state.fadeEnd;
        (primaryDef as unknown as { yaw: number }).yaw = (state.yawDeg * Math.PI) / 180;
        mapView.removeDecal(primaryDef);
        mapView.addDecal(primaryDef);
        mapView.update();
    };
    const folder = gui.addFolder("Decals / 贴花");
    folder.add(state, "enabled").name("enabled").onChange(apply);
    folder.add(state, "opacity", 0, 1, 0.05).name("主贴花 opacity").onChange(apply);
    folder.add(state, "emissive", 0, 2, 0.1).name("主贴花 emissive").onChange(apply);
    folder.add(state, "fadeEnd", 2000, 20000, 500).name("fadeEnd (m)").onChange(apply);
    folder.add(state, "yawDeg", 0, 360, 5).name("主贴花 yaw (°)").onChange(apply);
    folder
        .add(
            {
                removeStacked: () => {
                    mapView.removeDecal(stackedDef);
                    mapView.update();
                }
            },
            "removeStacked"
        )
        .name("移除叠放贴花");
    folder.open();

    // ---- ?test=1：贴花内核用例（与 nanite 页同一 __naniteTestResults 约定）----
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

    // 自动化/调试钩子（nanite 页同款约定；贴花内核用例从这里取 mapView）
    Object.assign(window, { naniteTest: { mapView } });
}

void main();
