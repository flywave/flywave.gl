/* Copyright (C) 2026 flywave.gl contributors */

/**
 * High-poly forest A/B bench. One deterministic 800-tree transform table drives
 * a GLB InstancedMesh arm, a shared-asset Nanite arm, and an HLOD arm that is
 * explicitly marked "pending high-poly proxy" (no low-poly data is loaded).
 * Only the arm requested by ?mode loads assets: the other arms create no
 * geometry and register no scene nodes. Shadows, VSM and per-frame statistics
 * are live so the three arms can be compared on equal terms.
 */

import {
    createThreeSceneFromGLTF,
    GeoCoordinates,
    GLTFLoader,
    loadGLTF,
    type MapAnchor,
    type MapView,
    type NaniteMesh,
    NaniteLoader,
    postProcessGLTF,
    type Theme,
    unpackVisibleClusterWords
} from "@flywave/flywave.gl";
import {
    Group,
    InstancedMesh,
    LinearMipmapLinearFilter,
    Matrix4,
    Mesh,
    MeshStandardNodeMaterial,
    PlaneGeometry,
    Quaternion,
    RepeatWrapping,
    SRGBColorSpace,
    Vector3,
    type BufferGeometry,
    type Material,
    type Texture
} from "three/webgpu";

import { createExampleMap, logExampleInfo } from "../common";

type Mode = "glb" | "nanite" | "hlod";

interface LayoutInstance {
    id: string;
    species: string;
    local: [number, number, number];
    rotation: [number, number, number, number];
    scale: [number, number, number];
}

interface Layout {
    anchor: { lat: number; lng: number; alt: number };
    count: number;
    instances: LayoutInstance[];
}

interface CutoutAudit {
    material: string;
    alphaMode: string;
    alphaTest: number;
    cutoutMips?: number;
    srgb: boolean;
}

interface StatsSnapshot {
    mode: Mode;
    totalInstances: number;
    submittedInstances: number;
    glbTriangles: number;
    rasterTriangles: number;
    drawnClusters: number;
    occludedCandidates: number;
    frameP50: number;
    frameP95: number;
    shadows: boolean;
    vsm: boolean;
    errors: string[];
}

interface ForestHighpolyHook {
    mapView: MapView;
    layout: Layout;
    state(): { mode: Mode; shadows: boolean; vsm: boolean };
    setMode(mode: Mode): Promise<void>;
    setShadows(enabled: boolean): void;
    setVsm(enabled: boolean): void;
    stats(): StatsSnapshot;
    cutReport(): Promise<unknown[]>;
    shadowPixelProbe(): Promise<{ off: number; on: number; delta: number }>;
    materialAudit(): CutoutAudit[];
}

declare global {
    interface Window {
        forestHighpoly?: ForestHighpolyHook;
    }
}

const ANCHOR = { lat: 37.4, lng: 123.8, alt: 0 };
const PARAMS = new URLSearchParams(window.location.search);
const ASSET_BASE = (
    PARAMS.get("base") ?? "http://127.0.0.1/植被/nanite-forest-highpoly/"
).replace(/\/*$/, "/");
const SPECIES_FILE = "fir_a";
const INITIAL_MODE: Mode =
    PARAMS.get("mode") === "nanite" ? "nanite" : PARAMS.get("mode") === "hlod" ? "hlod" : "glb";
const INITIAL_SHADOWS = PARAMS.get("shadows") !== "0";
const INITIAL_VSM = PARAMS.get("vsm") === "1";

function numberParam(name: string, fallback: number): number {
    const raw = PARAMS.get(name);
    if (raw === null) {
        return fallback;
    }
    const value = Number.parseFloat(raw);
    return Number.isFinite(value) ? value : fallback;
}

const VIEW = {
    distance: numberParam("dist", 200),
    tilt: numberParam("tilt", 62),
    heading: numberParam("heading", 28)
};
// The source tree is ~1.301 m tall; scale 8 makes each tree ~10.4 m so a 200 m
// camera distance yields ~50 px trees and sub-pixel cluster edges (Nanite LODs).
const TREE_SCALE = 8;
const INSTANCE_COUNT = Math.max(1, Math.round(numberParam("count", 800)));

// Background tabs throttle rAF to zero. NaniteLoader yields through rAF between
// container parses, so keep the bench loadable off-screen (same as benchmark).
const nativeRaf = window.requestAnimationFrame.bind(window);
const nativeCancelRaf = window.cancelAnimationFrame.bind(window);
let offscreenRaf = false;
const rafProbe = new Promise<void>(resolve => {
    let fired = false;
    nativeRaf(() => {
        fired = true;
        resolve();
    });
    window.setTimeout(() => {
        if (!fired) {
            offscreenRaf = true;
        }
        resolve();
    }, 150);
});
window.requestAnimationFrame = (callback: FrameRequestCallback): number =>
    offscreenRaf ? window.setTimeout(() => callback(performance.now()), 16) : nativeRaf(callback);
window.cancelAnimationFrame = (handle: number): void => {
    if (offscreenRaf) {
        window.clearTimeout(handle);
    } else {
        nativeCancelRaf(handle);
    }
};

function buildLights(shadows: boolean): Theme["lights"] {
    return [
        { type: "ambient", name: "ambientLight", color: "#ffffff", intensity: 0.55 },
        {
            type: "directional",
            name: "sunLight",
            color: "#fff4e0",
            intensity: 1.5,
            direction: { x: 0.55, y: 0.35, z: 1 },
            castShadow: shadows
        }
    ];
}

function buildMatrix(instance: LayoutInstance): Matrix4 {
    return new Matrix4().compose(
        new Vector3(...instance.local),
        new Quaternion(...instance.rotation),
        new Vector3(...instance.scale)
    );
}

function formatCount(value: number): string {
    return Math.round(value).toLocaleString("en-US");
}

function countTriangles(geometry: BufferGeometry): number {
    const count = geometry.index ? geometry.index.count : geometry.attributes.position.count;
    return Math.floor(count / 3);
}

function auditMaterials(materials: Material[]): CutoutAudit[] {
    return materials.map(material => {
        const standard = material as MeshStandardNodeMaterial;
        const map = standard.map as Texture | null | undefined;
        return {
            material: material.name || "(unnamed)",
            alphaMode: standard.alphaTest > 0 ? "MASK" : "OPAQUE",
            alphaTest: standard.alphaTest,
            cutoutMips: map?.mipmaps?.length ?? 0,
            srgb: map?.colorSpace === SRGBColorSpace
        };
    });
}

/**
 * Both arms use the engine's cutout convention: MASK base colors get
 * applyAlphaCutoutMipsToTexture (RGB dilation + coverage mips) inside
 * createThreeSceneFromGLTF and NaniteMaterialFactory respectively. The GLB
 * conversion already ran that chain; here we align the remaining texture
 * settings with NaniteMaterialFactory.configureTexture (no anisotropy) and
 * report the resulting state so MASK assets can be compared honestly.
 */
function normalizeGlbMaterials(meshes: InstancedMesh[]): CutoutAudit[] {
    const materials = new Map<Material, true>();
    for (const mesh of meshes) {
        const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const material of list) {
            materials.set(material, true);
            const standard = material as MeshStandardNodeMaterial;
            const map = standard.map as Texture | null | undefined;
            if (!map) {
                continue;
            }
            map.flipY = false;
            map.wrapS = RepeatWrapping;
            map.wrapT = RepeatWrapping;
            map.minFilter = LinearMipmapLinearFilter;
            map.anisotropy = 1;
            if (standard.alphaTest > 0) {
                map.colorSpace = SRGBColorSpace;
            }
        }
    }
    return auditMaterials([...materials.keys()]);
}

function createPanel(): {
    status: HTMLPreElement;
    buttons: Map<Mode, HTMLButtonElement>;
    shadowButton: HTMLButtonElement;
    vsmButton: HTMLButtonElement;
    setStatus(text: string): void;
} {
    const panel = document.createElement("div");
    panel.id = "nanite-forest-highpoly-panel";
    panel.style.cssText = [
        "position:absolute",
        "top:12px",
        "left:12px",
        "z-index:20",
        "color:#fff",
        "font:12px/1.5 monospace",
        "background:rgba(8,14,22,0.84)",
        "padding:10px 12px",
        "border-radius:6px",
        "min-width:420px"
    ].join(";");

    const title = document.createElement("div");
    title.textContent = "High-poly forest · GLB / Nanite / HLOD";
    title.style.cssText = "font-weight:bold;margin-bottom:8px";
    panel.appendChild(title);

    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px";
    panel.appendChild(row);

    const labels: Array<[Mode, string]> = [
        ["glb", "1 GLB InstancedMesh"],
        ["nanite", "2 Nanite"],
        ["hlod", "3 HLOD (pending)"]
    ];
    const buttons = new Map<Mode, HTMLButtonElement>();
    for (const [mode, label] of labels) {
        const button = document.createElement("button");
        button.textContent = label;
        button.dataset.mode = mode;
        buttons.set(mode, button);
        row.appendChild(button);
    }
    const shadowButton = document.createElement("button");
    shadowButton.style.marginLeft = "auto";
    row.appendChild(shadowButton);
    const vsmButton = document.createElement("button");
    row.appendChild(vsmButton);

    const status = document.createElement("pre");
    status.style.cssText = "margin:0;white-space:pre-wrap;max-width:640px";
    panel.appendChild(status);
    document.body.appendChild(panel);

    const style = document.createElement("style");
    style.textContent = [
        "#nanite-forest-highpoly-panel button{",
        "  background:#243447;color:#dbe7f3;border:1px solid #456;",
        "  border-radius:4px;padding:5px 9px;cursor:pointer;font:inherit",
        "}",
        "#nanite-forest-highpoly-panel button.active{",
        "  background:#1976d2;border-color:#64b5f6;color:#fff",
        "}",
        "#nanite-forest-highpoly-panel button:hover{border-color:#64b5f6}"
    ].join("\n");
    document.head.appendChild(style);

    const setStatus = (text: string): void => {
        status.textContent = text;
    };
    return { status, buttons, shadowButton, vsmButton, setStatus };
}

/**
 * This example owns its layout: INSTANCE_COUNT trees in a 60 m radius disk,
 * random yaw and scale 8 +/- 20%. The old benchmark positions (175-420 m ring,
 * scale ~1) do not fit the 1.301 m fir and are deliberately not reused.
 * A deterministic LCG keeps every reload byte-identical for A/B measurements.
 */
function buildLayout(count: number): Layout {
    let seed = 0x1a2b3c4d;
    const random = (): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 0x100000000;
    };
    const instances: LayoutInstance[] = [];
    for (let index = 0; index < count; index++) {
        const radius = 60 * Math.sqrt(random());
        const angle = random() * Math.PI * 2;
        const yaw = random() * Math.PI;
        const scale = TREE_SCALE * (0.8 + 0.4 * random());
        instances.push({
            id: `fir-${index.toString().padStart(4, "0")}`,
            species: SPECIES_FILE,
            local: [radius * Math.cos(angle), radius * Math.sin(angle), 0],
            rotation: [0, 0, Math.sin(yaw), Math.cos(yaw)],
            scale: [scale, scale, scale]
        });
    }
    return { anchor: ANCHOR, count, instances };
}

async function fetchInputTriangles(errors: string[]): Promise<number> {
    try {
        const response = await fetch(`${ASSET_BASE}species/${SPECIES_FILE}.stats.json`);
        if (!response.ok) {
            return 0;
        }
        const stats = (await response.json()) as {
            stats?: { inputTriangles?: number };
        };
        return stats.stats?.inputTriangles ?? 0;
    } catch (error) {
        errors.push(`stats.json: ${String(error)}`);
        return 0;
    }
}

interface GlbArm {
    meshes: InstancedMesh[];
    triangles: number;
    audit: CutoutAudit[];
}

async function loadGlbArm(layout: Layout): Promise<GlbArm> {
    const gltf = await loadGLTF(`${ASSET_BASE}species/${SPECIES_FILE}.glb`, GLTFLoader);
    // This conversion already applies the same MASK cutout mip chain as the
    // Nanite material factory, and bakes the glTF Y-up scene rotation into each
    // cloned geometry (Nanite asset bounds are Z-up as well).
    const { scene } = createThreeSceneFromGLTF(postProcessGLTF(gltf));
    scene.updateMatrixWorld(true);
    const parts: Array<{ geometry: BufferGeometry; material: Material | Material[] }> = [];
    scene.traverse(child => {
        if (!(child instanceof Mesh)) {
            return;
        }
        const geometry = child.geometry.clone();
        geometry.applyMatrix4(child.matrixWorld);
        geometry.computeBoundingSphere();
        parts.push({ geometry, material: child.material });
    });
    const meshes = parts.map(part => {
        const instanced = new InstancedMesh(part.geometry, part.material, layout.instances.length);
        instanced.name = `highpoly-glb-${SPECIES_FILE}`;
        instanced.frustumCulled = false;
        layout.instances.forEach((item, index) => instanced.setMatrixAt(index, buildMatrix(item)));
        instanced.instanceMatrix.needsUpdate = true;
        return instanced;
    });
    const triangles = parts.reduce((sum, part) => sum + countTriangles(part.geometry), 0);
    return { meshes, triangles, audit: normalizeGlbMaterials(meshes) };
}

function releaseGlbArm(arm: GlbArm | undefined): void {
    if (!arm) {
        return;
    }
    const materials = new Set<Material>();
    for (const mesh of arm.meshes) {
        mesh.removeFromParent();
        mesh.geometry.dispose();
        const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const material of list) {
            materials.add(material);
        }
    }
    for (const material of materials) {
        material.dispose();
    }
}

function naniteAudit(template: NaniteMesh): CutoutAudit[] {
    return template.asset.meta.materials.map(definition => ({
        material: definition.name,
        alphaMode: definition.alphaMode ?? "OPAQUE",
        alphaTest: definition.alphaCutoff ?? 0,
        srgb: true
    }));
}

/**
 * The cut pipeline is private engine state. This cast mirrors nanite-test's
 * cutReport() path and is used only for readback; no engine source is changed.
 * GpuCutPipeline.requestStats() is deliberately NOT used: it sums counter[0..M)
 * as per-material index counts, but no compute kernel ever increments those
 * slots (only counter[M] = drawn clusters). stats.triangles is therefore always
 * 0. The visible-cluster records are the authoritative per-frame source.
 */
interface CutReadback {
    materialCount: number;
    drawnClusters: number;
    software: Uint32Array;
    hardware: Uint32Array;
}

interface BackendPipeline {
    readonly resource: { clusterTriangles(cluster: number): number };
    readonly counterAttribute: unknown;
    readbackForTest(renderer: unknown): Promise<CutReadback>;
}

function trianglesFromReadback(pipeline: BackendPipeline, readback: CutReadback): number {
    let triangles = 0;
    const accumulate = (words: Uint32Array): void => {
        for (let index = 0; index + 1 < words.length; index += 2) {
            const record = unpackVisibleClusterWords(words[index], words[index + 1]);
            triangles += pipeline.resource.clusterTriangles(record.clusterIndex);
        }
    };
    accumulate(readback.software);
    accumulate(readback.hardware);
    return triangles;
}

function backendPipelines(mapView: MapView): BackendPipeline[] {
    const backend = (
        mapView as unknown as {
            m_naniteSystem?: { m_backend?: { pipelines?: BackendPipeline[] } };
        }
    ).m_naniteSystem?.m_backend;
    return backend?.pipelines ?? [];
}

async function main(): Promise<void> {
    await rafProbe;
    const errors: string[] = [];
    window.addEventListener("error", event => {
        errors.push(event.message);
    });
    window.addEventListener("unhandledrejection", event => {
        errors.push(String(event.reason));
    });

    const panel = createPanel();
    const { setStatus } = panel;
    setStatus(`生成布局：${formatCount(INSTANCE_COUNT)} 棵 fir_a（半径 60m，scale 8±20%）...`);
    const layout = buildLayout(INSTANCE_COUNT);
    const inputTriangles = await fetchInputTriangles(errors);
    const anchor = layout.anchor ?? ANCHOR;

    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const { mapView } = await createExampleMap(canvas, {
        projection: "mercator",
        themeObject: {
            extends: "resources/tilezen_base.json",
            enableShadows: INITIAL_SHADOWS,
            lights: buildLights(INITIAL_SHADOWS),
            postEffects: { antialiasing: "smaa" }
        },
        lookAt: {
            target: { lat: anchor.lat, lng: anchor.lng, alt: anchor.alt },
            distance: VIEW.distance,
            tilt: VIEW.tilt,
            heading: VIEW.heading
        },
        enableShadows: INITIAL_SHADOWS,
        shadowCascades: 3,
        shadowMapSize: 2048,
        shadowMaxDistance: 300,
        enableNativeWebglAntialias: false,
        controlsUi: "compact",
        addBackgroundDatasource: true
    });
    // MapView.ready only awaits the renderer backend. getTheme() awaits
    // MapViewThemeManager.m_themeReadyPromise, which resolves after setTheme()
    // finished. All sync theme APIs (patchTheme/getThemeSync) throw before then.
    await mapView.getTheme();
    mapView.shadowsEnabled = INITIAL_SHADOWS;

    const glbGroup = new Group() as Group & MapAnchor;
    glbGroup.name = "highpoly-glb";
    glbGroup.anchor = new GeoCoordinates(anchor.lat, anchor.lng, anchor.alt);
    mapView.mapAnchors.add(glbGroup);
    const naniteGroup = new Group() as Group & MapAnchor;
    naniteGroup.name = "highpoly-nanite";
    naniteGroup.anchor = glbGroup.anchor;
    mapView.mapAnchors.add(naniteGroup);
    const groundGroup = new Group() as Group & MapAnchor;
    groundGroup.name = "highpoly-ground";
    groundGroup.anchor = glbGroup.anchor;
    mapView.mapAnchors.add(groundGroup);
    const ground = new Mesh(
        new PlaneGeometry(220, 220),
        new MeshStandardNodeMaterial({ color: 0x40513c, roughness: 0.98, metalness: 0 })
    );
    ground.name = "highpoly-shadow-receiver";
    ground.position.z = -0.08;
    groundGroup.add(ground);

    let currentMode: Mode = INITIAL_MODE;
    let shadowsOn = INITIAL_SHADOWS;
    let vsmRequested = INITIAL_VSM;
    let vsmOn = false;
    let glbArm: GlbArm | undefined;
    let naniteTemplate: NaniteMesh | undefined;
    let naniteInstances: NaniteMesh[] = [];
    let materialAudit: CutoutAudit[] = [];
    let switching = false;
    let rasterTriangles = 0;
    let drawnClusters = 0;
    let occludedCandidates = 0;
    const frameSamples: number[] = [];

    function configureVsmOptions(): void {
        mapView.mapRenderingManager.virtualShadowMapOptions = {
            cvarOverrides: {
                "r.Shadow.Virtual.MaxPhysicalPages": 2048,
                "r.Shadow.Virtual.Clipmap.FirstLevel": 6,
                "r.Shadow.Virtual.Clipmap.LastLevel": 22
            }
        };
    }

    function patchThemeSafe(delta: Theme): void {
        // main() awaits getTheme() before any toggle, so this normally cannot
        // throw. A concurrent setTheme() still makes patchTheme synchronous-only;
        // never let that abort the handler or the boot sequence.
        try {
            mapView.patchTheme(delta);
        } catch (error) {
            errors.push(`patchTheme deferred: ${String(error)}`);
        }
    }

    function applyShadows(enabled: boolean): void {
        shadowsOn = enabled;
        // All three gates: theme (survives async theme reload), its sun light,
        // and the MapView/renderer switch. Object flags alone changed no pixel.
        patchThemeSafe({ enableShadows: enabled, lights: buildLights(enabled) });
        mapView.shadowsEnabled = enabled;
        ground.receiveShadow = enabled;
        for (const mesh of glbArm?.meshes ?? []) {
            mesh.castShadow = enabled;
            mesh.receiveShadow = enabled;
        }
        for (const instance of naniteInstances) {
            instance.castShadow = enabled;
            instance.receiveShadow = enabled;
        }
        const nextVsm = enabled && vsmRequested;
        if (nextVsm && !vsmOn) {
            configureVsmOptions();
        }
        vsmOn = nextVsm;
        mapView.mapRenderingManager.setVirtualShadowMaps(vsmOn);
        panel.shadowButton.textContent = `阴影: ${enabled ? "开" : "关"}`;
        panel.vsmButton.textContent = `VSM: ${vsmOn ? "开" : "关"}`;
        mapView.update();
    }

    function applyVsm(enabled: boolean): void {
        vsmRequested = enabled;
        const mrm = mapView.mapRenderingManager;
        const effective = enabled && shadowsOn;
        if (effective && !vsmOn) {
            configureVsmOptions();
        }
        mrm.setVirtualShadowMaps(effective);
        vsmOn = effective;
        panel.vsmButton.textContent = `VSM: ${vsmOn ? "开" : "关"}`;
        mapView.update();
    }

    function refreshButtons(): void {
        for (const [mode, button] of panel.buttons) {
            button.classList.toggle("active", mode === currentMode);
        }
    }

    async function setMode(mode: Mode): Promise<void> {
        const alreadyActive =
            currentMode === mode &&
            (mode === "hlod" || glbArm !== undefined || naniteInstances.length > 0);
        if (switching || alreadyActive) {
            return;
        }
        switching = true;
        releaseGlbArm(glbArm);
        glbArm = undefined;
        for (const instance of naniteInstances) {
            instance.removeFromParent();
        }
        naniteInstances = [];
        rasterTriangles = 0;
        drawnClusters = 0;
        occludedCandidates = 0;
        currentMode = mode;
        refreshButtons();
        try {
            if (mode === "glb") {
                setStatus(`按需加载 GLB：${SPECIES_FILE}.glb × ${layout.count} ...`);
                glbArm = await loadGlbArm(layout);
                for (const mesh of glbArm.meshes) {
                    glbGroup.add(mesh);
                }
                materialAudit = glbArm.audit;
            } else if (mode === "nanite") {
                setStatus(`按需加载 Nanite：${SPECIES_FILE}.nanite × ${layout.count} ...`);
                const loader = new NaniteLoader();
                naniteTemplate ??= await loader.load(
                    `${ASSET_BASE}species/${SPECIES_FILE}.nanite`
                );
                naniteInstances = layout.instances.map(item => {
                    const instance = naniteTemplate!.instantiate(buildMatrix(item));
                    instance.name = `highpoly-nanite-${SPECIES_FILE}`;
                    return instance;
                });
                for (const instance of naniteInstances) {
                    naniteGroup.add(instance);
                }
                materialAudit = naniteAudit(naniteTemplate);
            } else {
                materialAudit = [];
                setStatus("HLOD 臂：等待 fir_a 高模代理，未加载低模代理（避免虚假对比）");
            }
            applyShadows(shadowsOn);
            frameSamples.length = 0;
        } catch (error) {
            errors.push(`mode ${mode}: ${String(error)}`);
            setStatus(`加载失败: ${String(error)}`);
        } finally {
            switching = false;
        }
    }

    function snapshot(): StatsSnapshot {
        const sorted = [...frameSamples].sort((a, b) => a - b);
        const pick = (fraction: number): number =>
            sorted.length > 0 ? sorted[Math.floor(fraction * (sorted.length - 1))] : 0;
        const active =
            currentMode !== "hlod" && (glbArm !== undefined || naniteInstances.length > 0);
        return {
            mode: currentMode,
            totalInstances: layout.count,
            submittedInstances: active ? layout.count : 0,
            glbTriangles:
                glbArm && currentMode === "glb"
                    ? glbArm.triangles
                    : inputTriangles * layout.count,
            rasterTriangles: currentMode === "nanite" ? rasterTriangles : 0,
            drawnClusters: currentMode === "nanite" ? drawnClusters : 0,
            occludedCandidates: currentMode === "nanite" ? occludedCandidates : 0,
            frameP50: pick(0.5),
            frameP95: pick(0.95),
            shadows: shadowsOn,
            vsm: vsmOn,
            errors: [...errors]
        };
    }

    function updatePanel(): void {
        const snap = snapshot();
        const cutout = materialAudit.length
            ? materialAudit
                  .map(entry => `${entry.material}:${entry.alphaMode}/t=${entry.alphaTest}`)
                  .join(" | ")
            : "n/a";
        panel.status.textContent =
            `模式 ${snap.mode} · 实例 ${formatCount(snap.totalInstances)} · ` +
            `可见实例(提交) ${formatCount(snap.submittedInstances)}\n` +
            `机位 dist ${VIEW.distance}m / tilt ${VIEW.tilt}° / heading ${VIEW.heading}° · ` +
            `scale ${TREE_SCALE}±20%\n` +
            `帧时间 p50 ${snap.frameP50.toFixed(1)}ms / p95 ${snap.frameP95.toFixed(1)}ms ` +
            `(${frameSamples.length} 帧)\n` +
            `Nanite 光栅三角形/帧 ${formatCount(snap.rasterTriangles)} · ` +
            `绘制簇 ${formatCount(snap.drawnClusters)}\n` +
            `GLB 臂三角形 ${formatCount(snap.glbTriangles)} ` +
            `(${formatCount(inputTriangles)}/株 × ${formatCount(snap.totalInstances)})\n` +
            `遮挡候选 ${formatCount(snap.occludedCandidates)} · ` +
            `阴影 ${snap.shadows ? "开" : "关"} · VSM ${snap.vsm ? "开" : "关"}\n` +
            `材质链 ${cutout}\n` +
            (snap.mode === "hlod"
                ? "HLOD: 待高模代理，本臂 0 几何 / 0 实例\n"
                : "") +
            (errors.length > 0 ? `ERROR ${errors[0]}\n` : "");
    }

    async function readCutReport(): Promise<void> {
        const pipelines = backendPipelines(mapView);
        if (currentMode !== "nanite" || pipelines.length === 0 || switching) {
            return;
        }
        const renderer = mapView.renderer as unknown as {
            getArrayBufferAsync(attribute: unknown): Promise<ArrayBuffer>;
        };
        let triangles = 0;
        let clusters = 0;
        let occluded = 0;
        for (const pipeline of pipelines) {
            try {
                const readback = await pipeline.readbackForTest(renderer as never);
                const counter = new Uint32Array(
                    await renderer.getArrayBufferAsync(pipeline.counterAttribute)
                );
                clusters += readback.drawnClusters;
                triangles += trianglesFromReadback(pipeline, readback);
                // counter[M + COUNTER_OCCLUDED], same slot as nanite-test cutReport().
                occluded += counter[readback.materialCount + 4] ?? 0;
            } catch (error) {
                errors.push(`cut readback: ${String(error)}`);
            }
        }
        rasterTriangles = triangles;
        drawnClusters = clusters;
        occludedCandidates = occluded;
    }

    async function cutReport(): Promise<unknown[]> {
        await readCutReport();
        return [
            {
                triangles: rasterTriangles,
                drawnClusters: drawnClusters,
                occludedCandidates: occludedCandidates,
                readbackPath:
                    "visible clusters -> resource.clusterTriangles + counter[M+4]"
            }
        ];
    }

    async function shadowPixelProbe(): Promise<{ off: number; on: number; delta: number }> {
        const source = mapView.renderer.domElement;
        const probe = document.createElement("canvas");
        probe.width = 64;
        probe.height = 64;
        const context = probe.getContext("2d", { willReadFrequently: true });
        if (!context) {
            throw new Error("2D canvas unavailable for shadow pixel probe");
        }
        const luminance = (): number => {
            context.drawImage(source, 0, 0, 64, 64);
            const data = context.getImageData(0, 0, 64, 64).data;
            let sum = 0;
            for (let i = 0; i < data.length; i += 4) {
                sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
            }
            return sum / (64 * 64);
        };
        const capture = async (enabled: boolean): Promise<number> => {
            applyShadows(enabled);
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
            mapView.update();
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
            return luminance();
        };
        const off = await capture(false);
        const on = await capture(true);
        return { off, on, delta: on - off };
    }

    for (const [mode, button] of panel.buttons) {
        button.onclick = () => {
            void setMode(mode);
        };
    }
    panel.shadowButton.onclick = () => applyShadows(!shadowsOn);
    panel.vsmButton.onclick = () => applyVsm(!vsmOn);
    window.addEventListener("keydown", event => {
        const modes: Record<string, Mode> = { "1": "glb", "2": "nanite", "3": "hlod" };
        const mode = modes[event.key];
        if (mode) {
            void setMode(mode);
        } else if (event.key.toLowerCase() === "s") {
            applyShadows(!shadowsOn);
        } else if (event.key.toLowerCase() === "v") {
            applyVsm(!vsmOn);
        }
    });

    applyShadows(INITIAL_SHADOWS);
    applyVsm(INITIAL_VSM);
    logExampleInfo("nanite-forest-highpoly", mapView);

    let lastFrame = performance.now();
    let lastStatsAt = 0;
    let lastCutAt = 0;
    let cutPending = false;
    const tick = (now: number): void => {
        requestAnimationFrame(tick);
        const delta = now - lastFrame;
        lastFrame = now;
        if (delta > 0 && delta < 1000) {
            frameSamples.push(delta);
            if (frameSamples.length > 240) {
                frameSamples.shift();
            }
        }
        try {
            mapView.update();
        } catch (error) {
            errors.push(`frame: ${String(error)}`);
        }
        if (now - lastStatsAt > 300) {
            lastStatsAt = now;
            updatePanel();
        }
        if (now - lastCutAt > 800 && !cutPending && !switching && currentMode === "nanite") {
            lastCutAt = now;
            cutPending = true;
            void readCutReport().then(() => {
                cutPending = false;
            });
        }
    };
    requestAnimationFrame(tick);

    window.forestHighpoly = {
        mapView,
        layout,
        state: () => ({ mode: currentMode, shadows: shadowsOn, vsm: vsmOn }),
        setMode,
        setShadows: applyShadows,
        setVsm: applyVsm,
        stats: snapshot,
        cutReport,
        shadowPixelProbe,
        materialAudit: () => [...materialAudit]
    };

    // Install the hook and the stats tick before the blocking asset load so a
    // failed arm still leaves a live panel and an inspectable debug handle.
    await setMode(INITIAL_MODE);
}

void main().catch((error: unknown) => {
    const banner = document.createElement("pre");
    banner.style.cssText =
        "position:absolute;inset:20px;z-index:99;color:#f88;background:#000c;padding:16px";
    banner.textContent = String(error instanceof Error ? error.stack ?? error.message : error);
    document.body.appendChild(banner);
});
