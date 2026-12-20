/* Copyright (C) 2025 flywave.gl contributors */

/**
 * 3000-tree A/B bench: the same deterministic transform table drives a GLB
 * InstancedMesh forest, a shared-asset Nanite forest, and a two-level HLOD
 * dataset built from `mesh-instancing` tiles.
 */

import {
    createDefaultHlodProxyFactories,
    createThreeSceneFromGLTF,
    GeoCoordinates,
    GLTFLoader,
    loadGLTF,
    type HlodProxyFactory,
    type HlodProxyLoadRequest,
    type HlodSystem,
    type MapAnchor,
    NaniteLoader,
    postProcessGLTF
} from "@flywave/flywave.gl";
import {
    Group,
    InstancedMesh,
    Matrix4,
    Mesh,
    MeshStandardNodeMaterial,
    PlaneGeometry,
    Quaternion,
    Vector3,
    type BufferGeometry,
    type Material,
    type Object3D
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

const BASE_URL = "/nanite-forest-benchmark";
const ANCHOR = { lat: 37.4, lng: 123.8, alt: 0 };
const PARAMS = new URLSearchParams(window.location.search);

// Background tabs throttle requestAnimationFrame to zero; NaniteLoader yields
// through rAF between container parses, so keep the bench loadable off-screen.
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

class TrackedHlodFactory implements HlodProxyFactory {
    readonly type: string;
    private readonly m_objects = new Set<Object3D>();

    constructor(
        private readonly m_inner: HlodProxyFactory,
        private readonly m_state: () => { mode: Mode; shadows: boolean }
    ) {
        this.type = m_inner.type;
    }

    async load(request: HlodProxyLoadRequest) {
        const proxy = await this.m_inner.load(request);
        this.m_objects.add(proxy.object);
        this.applyOne(proxy.object);
        return proxy;
    }

    setMode(): void {
        for (const object of this.m_objects) {
            object.visible = this.m_state().mode === "hlod";
        }
    }

    setShadows(): void {
        for (const object of this.m_objects) {
            this.applyShadowFlags(object);
        }
    }

    get trackedCount(): number {
        return this.m_objects.size;
    }

    private applyOne(object: Object3D): void {
        object.visible = this.m_state().mode === "hlod";
        this.applyShadowFlags(object);
    }

    private applyShadowFlags(object: Object3D): void {
        const shadows = this.m_state().shadows;
        object.traverse(child => {
            child.castShadow = shadows;
            child.receiveShadow = shadows;
        });
    }
}

function createPanel(): {
    status: HTMLPreElement;
    buttons: Map<Mode, HTMLButtonElement>;
    shadowButton: HTMLButtonElement;
} {
    const panel = document.createElement("div");
    panel.style.cssText = [
        "position:absolute",
        "top:12px",
        "left:12px",
        "z-index:20",
        "color:#fff",
        "font:12px/1.5 monospace",
        "background:rgba(8,14,22,0.82)",
        "padding:10px 12px",
        "border-radius:6px",
        "min-width:360px"
    ].join(";");

    const title = document.createElement("div");
    title.textContent = "3000-tree forest · GLB / Nanite / HLOD";
    title.style.cssText = "font-weight:bold;margin-bottom:8px";
    panel.appendChild(title);

    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px";
    panel.appendChild(row);

    const labels: Array<[Mode, string]> = [
        ["glb", "1 GLB InstancedMesh"],
        ["nanite", "2 Nanite"],
        ["hlod", "3 HLOD 数据"]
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
    shadowButton.textContent = "阴影: 开";
    shadowButton.style.marginLeft = "auto";
    row.appendChild(shadowButton);

    const status = document.createElement("pre");
    status.style.cssText = "margin:0;white-space:pre-wrap;max-width:520px";
    panel.appendChild(status);
    document.body.appendChild(panel);

    const style = document.createElement("style");
    style.textContent = [
        "#nanite-forest-panel button{",
        "  background:#243447;color:#dbe7f3;border:1px solid #456;",
        "  border-radius:4px;padding:5px 9px;cursor:pointer;font:inherit",
        "}",
        "#nanite-forest-panel button.active{background:#1976d2;border-color:#64b5f6;color:#fff}",
        "#nanite-forest-panel button:hover{border-color:#64b5f6}"
    ].join("\n");
    document.head.appendChild(style);
    panel.id = "nanite-forest-panel";

    return { status, buttons, shadowButton };
}

function buildMatrix(instance: LayoutInstance): Matrix4 {
    return new Matrix4().compose(
        new Vector3(...instance.local),
        new Quaternion(...instance.rotation),
        new Vector3(...instance.scale)
    );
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

    const response = await fetch(`${BASE_URL}/positions.json`);
    if (!response.ok) {
        throw new Error(`positions.json request failed: ${response.status}`);
    }
    const layout = (await response.json()) as Layout;
    if (layout.count !== layout.instances.length) {
        throw new Error(`position count mismatch: ${layout.count} != ${layout.instances.length}`);
    }

    const panel = createPanel();
    const setStatus = (text: string): void => {
        panel.status.textContent = text;
    };
    setStatus("初始化地图与阴影...");

    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const { mapView } = await createExampleMap(canvas, {
        projection: "mercator",
        themeObject: {
            extends: "resources/tilezen_base.json",
            enableShadows: true,
            lights: [
                { type: "ambient", name: "ambientLight", color: "#ffffff", intensity: 0.55 },
                {
                    type: "directional",
                    name: "sunLight",
                    color: "#fff4e0",
                    intensity: 1.5,
                    direction: { x: 0.55, y: 0.35, z: 1 }
                }
            ],
            postEffects: { antialiasing: "smaa" }
        },
        lookAt: {
            target: { lat: ANCHOR.lat, lng: ANCHOR.lng, alt: ANCHOR.alt },
            distance: 900,
            tilt: 62,
            heading: 28
        },
        enableShadows: true,
        shadowCascades: 3,
        shadowMapSize: 2048,
        shadowMaxDistance: 1600,
        enableNativeWebglAntialias: false,
        controlsUi: "compact",
        addBackgroundDatasource: true
    });
    mapView.shadowsEnabled = true;

    setStatus("构建 GLB / Nanite / HLOD 场景...");
    let currentMode: Mode = PARAMS.get("mode") === "nanite" ? "nanite" : PARAMS.get("mode") === "hlod" ? "hlod" : "glb";
    let shadowsOn = PARAMS.get("shadows") !== "0";
    const state = (): { mode: Mode; shadows: boolean } => ({
        mode: currentMode,
        shadows: shadowsOn
    });

    const glbGroup = new Group() as Group & MapAnchor;
    glbGroup.name = "benchmark-glb";
    glbGroup.anchor = new GeoCoordinates(ANCHOR.lat, ANCHOR.lng, ANCHOR.alt);
    mapView.mapAnchors.add(glbGroup);

    const naniteGroup = new Group() as Group & MapAnchor;
    naniteGroup.name = "benchmark-nanite";
    naniteGroup.anchor = glbGroup.anchor;
    mapView.mapAnchors.add(naniteGroup);

    const groundGroup = new Group() as Group & MapAnchor;
    groundGroup.name = "benchmark-ground";
    groundGroup.anchor = glbGroup.anchor;
    mapView.mapAnchors.add(groundGroup);
    const ground = new Mesh(
        new PlaneGeometry(1100, 1100),
        new MeshStandardNodeMaterial({ color: 0x40513c, roughness: 0.98, metalness: 0 })
    );
    ground.name = "benchmark-shadow-receiver";
    ground.position.z = -0.08;
    ground.receiveShadow = true;
    groundGroup.add(ground);

    setStatus(`加载 ${layout.instances.length} 棵树 / GLB + Nanite 资产...`);
    const species = [...new Set(layout.instances.map(item => item.species))].sort();
    const bySpecies = new Map<string, LayoutInstance[]>();
    for (const item of layout.instances) {
        const list = bySpecies.get(item.species) ?? [];
        list.push(item);
        bySpecies.set(item.species, list);
    }

    interface SourcePart {
        geometry: BufferGeometry;
        material: Material | Material[];
    }
    const sourceParts = new Map<string, SourcePart[]>();
    const naniteAssets = new Map<string, Awaited<ReturnType<NaniteLoader["load"]>>>();
    const loader = new NaniteLoader();
    for (const name of species) {
        setStatus(`加载 ${name}.glb ...`);
        const gltf = await loadGLTF(`${BASE_URL}/species/${name}.glb`, GLTFLoader);
        const { scene } = createThreeSceneFromGLTF(postProcessGLTF(gltf));
        scene.updateMatrixWorld(true);
        const parts: SourcePart[] = [];
        scene.traverse(child => {
            if (!(child instanceof Mesh)) {
                return;
            }
            const geometry = child.geometry.clone();
            geometry.applyMatrix4(child.matrixWorld);
            geometry.computeBoundingSphere();
            parts.push({ geometry, material: child.material as Material | Material[] });
        });
        sourceParts.set(name, parts);
        setStatus(`加载 ${name}.nanite ...`);
        naniteAssets.set(name, await loader.load(`${BASE_URL}/species/${name}.nanite`));
    }

    for (const name of species) {
        const items = bySpecies.get(name) ?? [];
        for (const part of sourceParts.get(name) ?? []) {
            const instanced = new InstancedMesh(part.geometry, part.material, items.length);
            instanced.name = `glb-${name}`;
            instanced.frustumCulled = false;
            items.forEach((item, index) => instanced.setMatrixAt(index, buildMatrix(item)));
            instanced.instanceMatrix.needsUpdate = true;
            glbGroup.add(instanced);
        }

        const asset = naniteAssets.get(name);
        if (asset) {
            for (const item of items) {
                const instance = asset.instantiate(buildMatrix(item));
                instance.name = `nanite-${name}`;
                naniteGroup.add(instance);
            }
        }
    }

    const factories = createDefaultHlodProxyFactories({
        loader,
        naniteSystem: () => mapView.naniteSystem
    }).map(inner => new TrackedHlodFactory(inner, state));
    setStatus("加载 HLOD 清单与瓦片...");
    let hlodSystem: HlodSystem | undefined;
    try {
        hlodSystem = await mapView.loadHlod(`${BASE_URL}/hlod/hlod.manifest.json`, {
            proxyFactories: factories,
            proxyLoadConcurrency: 2,
            onNeedsUpdate: () => mapView.update()
        });
    } catch (error) {
        errors.push(`HLOD load failed: ${String(error)}`);
    }

    const applyMode = (mode: Mode): void => {
        currentMode = mode;
        glbGroup.visible = mode === "glb";
        naniteGroup.visible = mode === "nanite";
        for (const factory of factories) {
            factory.setMode();
        }
        for (const [buttonMode, button] of panel.buttons) {
            button.classList.toggle("active", buttonMode === mode);
        }
        mapView.update();
    };

    const applyShadows = (enabled: boolean): void => {
        shadowsOn = enabled;
        for (const group of [glbGroup, naniteGroup, groundGroup]) {
            group.traverse(child => {
                child.castShadow = enabled && child !== ground;
                child.receiveShadow = enabled;
            });
        }
        for (const factory of factories) {
            factory.setShadows();
        }
        panel.shadowButton.textContent = `阴影: ${enabled ? "开" : "关"}`;
        mapView.update();
    };

    for (const [mode, button] of panel.buttons) {
        button.onclick = () => applyMode(mode);
    }
    panel.shadowButton.onclick = () => applyShadows(!shadowsOn);
    window.addEventListener("keydown", event => {
        const modes: Record<string, Mode> = { "1": "glb", "2": "nanite", "3": "hlod" };
        const mode = modes[event.key];
        if (mode) {
            applyMode(mode);
        } else if (event.key.toLowerCase() === "s") {
            applyShadows(!shadowsOn);
        }
    });

    applyMode(currentMode);
    applyShadows(shadowsOn);
    logExampleInfo("nanite-forest-benchmark", mapView);

    const updateStatus = (): void => {
        const ready = hlodSystem?.tiles.filter(tile => tile.status === "ready").length ?? 0;
        const visibleHlod = hlodSystem?.tiles.filter(tile => tile.opacity > 0.001).length ?? 0;
        const activeLevels = hlodSystem
            ? hlodSystem.roots.map(root => hlodSystem.getActiveLevelIndex(root.id)).join(",")
            : "-";
        panel.status.textContent =
            `模式 ${currentMode} · 树 ${layout.count} · 物种 ${species.length}\n` +
            `阴影 ${shadowsOn ? "开" : "关"}（全局 ${mapView.shadowsEnabled ? "开" : "关"}）\n` +
            `HLOD ${hlodSystem?.tiles.length ?? 0} tiles / ${hlodSystem?.levels.length ?? 0} levels · ready ${ready} · visible ${visibleHlod}\n` +
            `HLOD active levels ${activeLevels} · tracked proxies ${factories.reduce(
                (sum, factory) => sum + factory.trackedCount,
                0
            )}\n` +
            `快捷键 1/2/3 切换，S 切阴影\n` +
            (errors.length > 0 ? `ERROR ${errors[0]}\n` : "");
    };
    updateStatus();
    setInterval(updateStatus, 300);

    (window as unknown as { forestBenchmark: unknown }).forestBenchmark = {
        mapView,
        layout,
        hlodSystem,
        setMode: applyMode,
        setShadows: applyShadows,
        state
    };
}

main().catch(error => {
    const banner = document.createElement("pre");
    banner.style.cssText =
        "position:absolute;inset:20px;z-index:99;color:#f88;background:#000c;padding:16px";
    banner.textContent = String(error instanceof Error ? error.stack ?? error.message : error);
    document.body.appendChild(banner);
});
