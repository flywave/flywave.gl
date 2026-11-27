/* Copyright (C) 2025 flywave.gl contributors */

/**
 * AO bench: a white slab with three white boxes, all sharing one
 * AoStandardMaterial, on AO-aware terrain. White surfaces make the
 * screen-space SSAO contact bands unambiguous; the boxes are placed close
 * together so the occlusion relationships (A shades B, B touches C) are
 * verifiable. GUI toggles SSAO on/off, apply mode (material | post),
 * radius/intensity, the screen-space sun shadow and the sun time.
 * Automation hook: `window.aoTreeDebug` (mapView + controls).
 */

import {
    AoStandardMaterial,
    ArcGISTileProvider,
    type MapAnchor,
    type MapView,
    ellipsoidProjection,
    GeoCoordinates,
    type Theme
} from "@flywave/flywave.gl";

import { BoxGeometry, Color, Group, Mesh, Vector3 } from "three/webgpu";

import {
    applyPanelStyle,
    createExampleGui,
    createExampleMap,
    demoTerrain,
    logExampleInfo
} from "../common";

/** Placement: flat Shandong site (same DEM neighborhood as the probe range). */
// The bench site sits on a ~870 m mountain slope; the slab floats above the
// valley floor at 500 m so the trees read against the sky/valley background.
// Do NOT query elevationProvider here: before the terrain tiles load it
// returns 0 (miss) and the whole bench sinks 870 m underground.
const ANCHOR = { lat: 36.4902, lng: 118.1742, alt: 500 };

// sunShadow: the screen-space shadow, fixed to test occlusion in the RAY
// frame (perpendicular distance to the ray line + along-ray window). The old
// view-z comparison flagged entire sunward slopes at grazing camera tilts
// (70°+) as dotted false shadows.
const GUI_STATE = {
    ssao: true,
    sunShadow: false,
    applyMode: "material" as "post" | "material",
    /** SSAO world-space sampling radius (m). Small values only shade
     * meter-scale crevices; terrain needs 30+ to read at mid distances. */
    radius: 40,
    /** SSAO strength multiplier. */
    intensity: 2.5,
    /** Local hour of day for the atmosphere sun (6–18), drives BOTH the
     * atmosphere lighting and the screen-space shadow ray direction. */
    sunTime: 11
};

function buildTheme(): Theme {
    return {
        extends: "resources/tilezen_base_globe.json",
        lights: [],
        atmosphere: { enabled: true, sunTime: new Date().setHours(11, 0, 0, 0) },
        postEffects: {
            antialiasing: "smaa",
            ssao: {
                enabled: true,
                applyMode: GUI_STATE.applyMode,
                radius: GUI_STATE.radius,
                intensity: GUI_STATE.intensity
            },
            screenSpaceShadow: {
                enabled: true,
                maxRayDistance: 60,
                thickness: 1.2,
                samples: 12,
                intensity: 0.7,
                fadeStart: 1200,
                fadeEnd: 3000
            }
        }
    };
}

function pushState(mapView: MapView): void {
    const now = new Date();
    const sunTime = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        Math.floor(GUI_STATE.sunTime),
        (GUI_STATE.sunTime % 1) * 60,
        0,
        0
    ).getTime();
    mapView.patchTheme({
        atmosphere: { sunTime },
        postEffects: {
            ssao: { enabled: GUI_STATE.ssao, applyMode: GUI_STATE.applyMode, radius: GUI_STATE.radius, intensity: GUI_STATE.intensity },
            screenSpaceShadow: { enabled: GUI_STATE.sunShadow }
        }
    });
    mapView.update();
}

/** Drive a burst of synchronous frames (IAB throttles rAF). */
function drive(mapView: MapView): void {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
        mapView.renderSync();
    }
}

/** Example entry. */
async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const { mapView, controls } = await createExampleMap(canvas, {
        themeObject: buildTheme(),
        lookAt: {
            target: { ...ANCHOR, alt: ANCHOR.alt + 8 },
            zoomLevel: 20.2,
            tilt: 32,
            heading: 0.8
        }
    });
    logExampleInfo("gltf-ao-tree", mapView);
    Object.assign(window, { aoTreeDebug: { mapView, controls } });

    const terrain = demoTerrain();
    terrain.enableCameraCollision = false;
    mapView.setElevationSource(terrain);
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }));

    // ONE oriented group for everything: on the sphere the scene frame is
    // Earth-centered — no axis is "up" — so rotate the group's local +Z onto
    // the radial zenith at the anchor, then place slab + tree in that single
    // tangent frame. MapAnchors only write positions, so the group keeps
    // this rotation.
    const group = new Group() as unknown as MapAnchor;
    const upDir = ellipsoidProjection
        .projectPoint(new GeoCoordinates(ANCHOR.lat, ANCHOR.lng, ANCHOR.alt), new Vector3())
        .normalize();
    group.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), upDir);
    group.anchor = new GeoCoordinates(ANCHOR.lat, ANCHOR.lng, ANCHOR.alt);
    mapView.mapAnchors.add(group);

    // 白膜 SSAO 测试场景：白色底板 + 三个相互靠近的白盒。
    // 白色材质下接触暗带/缝隙 AO 一目了然；盒子相互靠近产生可验证的
    // 遮挡关系（A 遮 B、B 贴 C）。
    const whiteMat = new AoStandardMaterial({ color: new Color(0xffffff) });
    const slab2 = new Mesh(new BoxGeometry(60, 1, 60), whiteMat);
    slab2.position.setZ(0.5);
    group.add(slab2);

    const mkBox = (w: number, h: number, d: number, x: number, y: number): void => {
        const b = new Mesh(new BoxGeometry(w, h, d), whiteMat);
        b.position.set(x, y, h / 2 + 1);
        group.add(b);
    };
    mkBox(10, 10, 10, -12, -6); // 大方块
    mkBox(6, 14, 6, 8, -2); // 高柱（贴着大方块右侧）
    mkBox(14, 4, 6, 2, 12); // 横板（跨越两者前方，与高柱相接）

    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);
    const folder = gui.addFolder("AO");
    folder
        .add(GUI_STATE, "ssao")
        .name("SSAO")
        .onChange(() => pushState(mapView));
    folder
        .add(GUI_STATE, "radius", 1, 60, 1)
        .name("radius (m)")
        .onChange(() => pushState(mapView));
    folder
        .add(GUI_STATE, "intensity", 0, 3, 0.1)
        .name("intensity")
        .onChange(() => pushState(mapView));
    folder
        .add(GUI_STATE, "applyMode", ["post", "material"])
        .name("apply mode")
        .onChange(() => pushState(mapView));
    folder
        .add(GUI_STATE, "sunShadow")
        .name("sun shadow")
        .onChange(() => pushState(mapView));
    folder
        .add(GUI_STATE, "sunTime", 6, 18, 0.25)
        .name("sun time (h)")
        .onChange(() => pushState(mapView));
    folder.open();

    await mapView.getTheme();

    // Initial framing: direct camera write, then hand control back to the
    // user (controls stay ENABLED — the camera remains operable).
    mapView.lookAt(
        { lat: ANCHOR.lat, lng: ANCHOR.lng, altitude: ANCHOR.alt + 10 } as never,
        42,
        20,
        205
    );
    pushState(mapView);

    // Warm-up sentinel: the first frames can be pre-warmup black (atmosphere
    // LUTs / CSM cascades / imagery not ready), and the on-demand loop then
    // HOLDS that black frame forever because nothing flags a new render.
    // Keep wall-clock-driven renderSync bursts until the frame reads bright,
    // so a human opening the page always lands on visible content.
    const luminance = (): number => {
        const src = document.getElementById("mapCanvas") as HTMLCanvasElement;
        const c = document.createElement("canvas");
        c.width = 64;
        c.height = 64;
        const ctx = c.getContext("2d");
        ctx.drawImage(src, 0, 0, 64, 64);
        const d = ctx.getImageData(0, 0, 64, 64).data;
        let s = 0;
        for (let i = 0; i < 64 * 64 * 4; i += 16) {
            s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        }
        return s / (64 * 4);
    };
    for (let attempt = 0; attempt < 20; attempt++) {
        if (luminance() > 25) break;
        await new Promise(r => setTimeout(r, 1500));
        drive(mapView);
    }

    Object.assign(window, {
        aoTreeDebug: {
            mapView,
            controls
        }
    });
}

void main();
