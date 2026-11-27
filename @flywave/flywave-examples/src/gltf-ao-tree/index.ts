/* Copyright (C) 2025 flywave.gl contributors */

/**
 * AO bench: a white slab with three white boxes plus Sponza rendered as a
 * shared white-clay AoStandardMaterial (all engine glTF pipeline materials)
 * on AO-aware terrain. White surfaces make the screen-space SSAO contact
 * bands unambiguous; the boxes are placed close together so the occlusion
 * relationships (A shades B, B touches C) are verifiable, the helmet adds curved cavities
 * (ear sockets, neck) plus panel gaps for a proper PBR read. GUI toggles SSAO on/off, apply mode (material | post),
 * radius/intensity, the screen-space sun shadow and the sun time.
 * Automation hook: `window.aoTreeDebug` (mapView + controls).
 */

import {
    AoStandardMaterial,
    ArcGISTileProvider,
    createThreeSceneFromGLTF,
    type MapAnchor,
    type MapView,
    ellipsoidProjection,
    GLTFLoader,
    GeoCoordinates,
    loadGLTF,
    LoggerManager,
    postProcessGLTF,
    type Theme
} from "@flywave/flywave.gl";

import { Box3, BoxGeometry, Color, Group, Mesh, Vector3 } from "three/webgpu";
import * as THREE from "three/webgpu";

import {
    applyPanelStyle,
    createExampleGui,
    createExampleMap,
    demoTerrain,
    logExampleInfo
} from "../common";

const logger = LoggerManager.instance.create("flywave-examples/gltf-ao-tree");

/** Placement: flat Shandong site (same DEM neighborhood as the probe range). */
// The bench site sits on a ~870 m mountain slope; the slab floats above the
// valley floor at 500 m so the trees read against the sky/valley background.
// Do NOT query elevationProvider here: before the terrain tiles load it
// returns 0 (miss) and the whole bench sinks 870 m underground.
// Flat open-sea site (Yellow Sea): no DEM tiles out here, so the ground is
// the 0 m ellipsoid and lookAt's ground raycast cannot drift into a mountain
// slope (the previous inland mountain site put the camera 270 m below the
// bench). alt 2 keeps the slab just above the water.
const ANCHOR = { lat: 37.40, lng: 122.60, alt: 2 };

/** Sponza (glTF-Sample-Assets build) packed into one self-contained GLB. */
const MODEL_URL = "/Xbot.glb";
/** Auto-fit target for the model's longest dimension (m). */
const MODEL_TARGET_SIZE = 6;
/** Slab-top height in group-local z (slab spans z ∈ [0, 1]). */
const SLAB_TOP_Z = 1;

/**
 * Load the bench model through the engine glTF pipeline (materials come out
 * as AoStandardMaterial, so they adopt the material-mode AO automatically via
 * the VRM's global factor). ORIENTATION: handled by the engine —
 * createThreeSceneFromGLTF applies applyUpAxisRotation (default upAxis="y",
 * the glTF spec) to stand the model upright in the engine's Z-up world. Do
 * NOT add another rotation here (a second +90° lays the model on its back).
 * Auto-fit scales the longest dimension to MODEL_TARGET_SIZE and seats the
 * model's bounding-box bottom on the slab.
 *
 * NOTE: the local Sponza copy (resources/sponza) is incomplete — 15 of its
 * 69 textures are missing on disk — so the bench uses the self-contained
 * DamagedHelmet instead. loadGLTF also cannot serve external-resource .gltf
 * files (no resourcePath is forwarded to GLTFLoader.parse), which another
 * reason to prefer the packed GLB here.
 */
async function loadBenchModel(): Promise<Group | undefined> {
    try {
        const gltf = await loadGLTF(MODEL_URL, GLTFLoader);
        const processed = postProcessGLTF(gltf);
        const { scene } = createThreeSceneFromGLTF(processed);
        // 白膜（clay）：所有 mesh 共享一份纯白 AoStandardMaterial——AO 是纯
        // 几何遮蔽效果，贴图模型上读不出暗带；白膜 + Sponza 的密集建筑细节
        // （拱廊/立柱/檐口）让接触遮蔽一目了然。共享单材质 = 单管线。
        const clay = new AoStandardMaterial({
            color: new Color(0xffffff),
            roughness: 0.85,
            metalness: 0,
            side: THREE.DoubleSide
        });
        scene.traverse(object => {
            const mesh = object as Mesh;
            if (mesh.isMesh === true) {
                mesh.material = clay;
                mesh.castShadow = true;
                mesh.receiveShadow = true;
                // This Sponza copy carries ~192 corrupted vertices in one
                // primitive's POSITION data (poly.pizza download artifact —
                // the GLB bytes themselves are clean, the NaNs appear during
                // GLTFLoader's decode). NaN vertices poison every bounding
                // box and make the WHOLE model invisible; dropping them to
                // the origin leaves a black star of degenerate triangles.
                // So: drop every triangle that references a NaN vertex.
                const posAttr = mesh.geometry.attributes.position;
                const idxAttr = mesh.geometry.index;
                if (posAttr && idxAttr) {
                    const bad = new Set<number>();
                    for (let i = 0; i < posAttr.count; i++) {
                        if (
                            Number.isNaN(posAttr.getX(i)) ||
                            Number.isNaN(posAttr.getY(i)) ||
                            Number.isNaN(posAttr.getZ(i))
                        ) {
                            bad.add(i);
                        }
                    }
                    if (bad.size > 0) {
                        const src = idxAttr.array;
                        const kept: number[] = [];
                        let dropped = 0;
                        for (let t = 0; t < src.length; t += 3) {
                            const a = src[t];
                            const b = src[t + 1];
                            const c = src[t + 2];
                            if (bad.has(a) || bad.has(b) || bad.has(c)) {
                                dropped++;
                                continue;
                            }
                            kept.push(a, b, c);
                        }
                        mesh.geometry.setIndex(kept);
                        // boundingBox AND boundingSphere must both be
                        // invalidated: a stale NaN sphere makes the frustum
                        // culler drop the mesh from every frame (invisible
                        // model), the stale NaN box breaks only the fit.
                        mesh.geometry.boundingBox = null;
                        mesh.geometry.boundingSphere = null;
                        mesh.geometry.computeBoundingBox();
                        mesh.geometry.computeBoundingSphere();
                        logger.warn(
                            `Sponza primitive: dropped ${dropped} triangles touching ${bad.size} NaN vertices`
                        );
                    }
                }
            }
        });
        // ORIENTATION 已由引擎处理：createThreeSceneFromGLTF 内部
        // applyUpAxisRotation 默认 upAxis="y"（glTF 规范）把模型立正到引擎
        // Z-up 世界。这里**不得**再叠加 rotation——多转一次即放倒
        //（实测二次 +90° 让头盔面朝天躺平，矩阵列点积 0.13）。
        const wrap = new Group();
        wrap.add(scene);
        // Auto-fit：最长边归一到 MODEL_TARGET_SIZE。
        const raw = new Box3().setFromObject(wrap);
        const rawSize = raw.getSize(new Vector3());
        wrap.scale.setScalar(MODEL_TARGET_SIZE / Math.max(rawSize.x, rawSize.y, rawSize.z));
        // Seat: re-measure after scaling, center on the slab slot next to the
        // white boxes, drop the bounding-box bottom onto the slab top.
        const fitted = new Box3().setFromObject(wrap);
        const center = fitted.getCenter(new Vector3());
        wrap.position.x += 0 - center.x;
        wrap.position.y += -4 - center.y;
        wrap.position.z += SLAB_TOP_Z - fitted.min.z;
        return wrap;
    } catch (error) {
        logger.warn(`could not load ${MODEL_URL}; the bench continues with the boxes only.`, error);
        return undefined;
    }
}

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

/** Structural no-op toggle: rebuilds the post chain once to release a held
 * black first frame (see the call site in main). */
function mvBlackFix(mapView: MapView): void {
    mapView.patchTheme({ postEffects: { ssao: { enabled: false } } });
    mapView.update();
    setTimeout(() => {
        mapView.patchTheme({
            postEffects: {
                ssao: {
                    enabled: true,
                    applyMode: GUI_STATE.applyMode,
                    radius: GUI_STATE.radius,
                    intensity: GUI_STATE.intensity
                }
            }
        });
        mapView.update();
    }, 1000);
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
            target: { ...ANCHOR, alt: ANCHOR.alt + 6 },
            distance: 60,
            zoomLevel: 20,
            tilt: 38,
            heading: 205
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
    // 白盒挪到板角保留（简化对照）；画面中心让给 Xbot 模型。
    mkBox(10, 10, 10, 18, 20);
    mkBox(6, 14, 6, 26, 9);
    mkBox(14, 4, 6, 18, 27);

    // 复杂模型：Xbot（three.js 官方示例角色资产；材质经引擎管线输出为
    // AoStandardMaterial，自动携带材质模式 AO 因子）。
    const benchModel = await loadBenchModel();
    if (benchModel != null) {
        group.add(benchModel);
    }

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

    // Initial framing: Sponza fills the frame on load (distance tuned for a
    // 24 m model + contact bands), then hand control back to the user
    // (controls stay ENABLED — the camera remains operable).
    mapView.lookAt({
        target: { latitude: ANCHOR.lat, longitude: ANCHOR.lng, altitude: ANCHOR.alt + 6 },
        distance: 60,
        zoomLevel: 20,
        tilt: 38,
        heading: 205
    });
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

    // Re-issue the framing once terrain/atmosphere are actually alive: the
    // first lookAt above runs while elevation tiles are still loading, its
    // ground raycast misses (0-altitude miss) and parks the camera wrong.
    // The re-issue lands on real ground and puts Sponza back in frame.
    mapView.lookAt({
        target: { latitude: ANCHOR.lat, longitude: ANCHOR.lng, altitude: ANCHOR.alt + 6 },
        distance: 60,
        zoomLevel: 20,
        tilt: 38,
        heading: 205
    });
    mapView.update();
    await new Promise(r => setTimeout(r, 2500));
    // Startup black-frame self-heal: the first graph build can sample the
    // atmosphere LUTs before their async compute lands; the on-demand loop
    // then HOLDS that black frame. A harmless structural toggle (ssao
    // off→on) flips the rebuild fingerprint and wakes the loop with a live
    // graph.
    mvBlackFix(mapView);

    Object.assign(window, {
        aoTreeDebug: {
            mapView,
            controls
        }
    });
}

void main();
