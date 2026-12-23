/* Copyright (C) 2026 flywave.gl contributors */

/**
 * End-to-end demo of the editor -> flywave-hlod build -> engine render pipeline:
 * 2000 instanced trees over a 150 m disk, published as two HLOD levels —
 * `veg-l0` (Nanite instances) and `veg-impostor` (impostor cards ported line by
 * line from UE 5.9 ImpostorBaker). The default view loads the hybrid
 * `published-impostor` manifest; `?manifest=` can load the Nanite-only
 * `published/hlod.manifest.json` or the UE 5.9 SpeedTree billboard
 * `published-billboard/hlod.manifest.json`. The panel reads the live HLOD
 * selection together with the Nanite cut-report counters; no engine source is changed.
 */

import {
    type HlodProxyLoadRequest,
    type HlodSystem,
    type MapAnchor,
    type MapView,
    createDefaultHlodProxyFactories,
    GeoCoordinates,
    GlbHlodProxyFactory,
    mercatorProjection,
    unpackVisibleClusterWords
} from "@flywave/flywave.gl";
import { Group, Mesh, MeshStandardNodeMaterial, PlaneGeometry } from "three/webgpu";

import { createExampleMap, logExampleInfo } from "../common";

const DEFAULT_MANIFEST =
    "http://127.0.0.1/植被/nanite-hlod-forest/published-impostor/hlod.manifest.json";
const PARAMS = new URLSearchParams(window.location.search);
const SHOT = PARAMS.get("shot") === "far" ? "far" : "near";
// HLOD tiles live in a flat world-Cartesian metre frame centred on (0,0,0): the
// projection of this geo point is the forest centre and every tile anchor is
// offset from it. Targeting (0,0) instead puts the camera one earth half-circumference
// away, leaving all tiles idle. unprojectPoint keeps the conversion in the engine's
// own projection, as in hlod-test's geo lookAt.
const FOREST_CENTER = mercatorProjection.unprojectPoint({ x: 0, y: 0, z: 0 });

// Background/off-screen tabs throttle rAF to zero; NaniteLoader yields through rAF
// between container parses. Use the same setTimeout fallback as nanite-forest-highpoly.
const nativeRaf = window.requestAnimationFrame.bind(window);
const nativeCancelRaf = window.cancelAnimationFrame.bind(window);
let offscreenRaf = false;
let rafProbeDone = false;
nativeRaf(() => {
    rafProbeDone = true;
});
window.setTimeout(() => {
    if (!rafProbeDone) {
        offscreenRaf = true;
    }
}, 150);
window.requestAnimationFrame = (callback: FrameRequestCallback): number =>
    offscreenRaf ? window.setTimeout(() => callback(performance.now()), 16) : nativeRaf(callback);
window.cancelAnimationFrame = (handle: number): void => {
    if (offscreenRaf) {
        window.clearTimeout(handle);
    } else {
        nativeCancelRaf(handle);
    }
};

function numberParam(name: string, fallback: number): number {
    const raw = PARAMS.get(name);
    const value = raw === null ? Number.NaN : Number(raw);
    return Number.isFinite(value) ? value : fallback;
}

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

interface StatsSnapshot {
    manifestUrl: string;
    shot: string;
    camera: [number, number, number];
    distanceToCenter: number;
    visibleByLevel: Record<string, string[]>;
    readyTiles: number;
    loadingTiles: number;
    rasterTriangles: number;
    drawnClusters: number;
    glbProxyTriangles: number;
    frameP50: number;
    frameP95: number;
    errors: string[];
}

interface ForestHook {
    mapView: MapView;
    system: HlodSystem;
    manifestUrl: string;
    stats(): StatsSnapshot;
    cutReport(): Promise<unknown[]>;
}

declare global {
    interface Window {
        naniteHlodForest?: ForestHook;
    }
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

function formatCount(value: number): string {
    return Math.round(value).toLocaleString("en-US");
}

async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const distance = numberParam("dist", SHOT === "far" ? 450 : 150);
    const shadows = PARAMS.get("shadows") === "1";
    const { mapView } = await createExampleMap(canvas, {
        themeObject: {
            extends: "resources/tilezen_base.json",
            enableShadows: shadows,
            // Planar mercator lighting/shadows come from theme lights
            // (MapViewEnvironment.updateLights); the atmosphere sun light is
            // hidden on planar projections. Keep the same directional light in
            // both states — only castShadow toggles with ?shadows.
            lights: [
                { type: "ambient", name: "ambientLight", color: "#ffffff", intensity: 0.55 },
                {
                    type: "directional",
                    name: "sunLight",
                    color: "#fff4e0",
                    intensity: 1.5,
                    direction: { x: 0.55, y: 0.35, z: 1 },
                    castShadow: shadows,
                    shadowBias: 0,
                    shadowNormalBias: 0.05
                }
            ],
            postEffects: { antialiasing: "smaa" }
        },
        projection: "mercator",
        lookAt: {
            target: FOREST_CENTER,
            distance,
            tilt: numberParam("tilt", 55),
            heading: numberParam("heading", 30)
        },
        enableShadows: shadows,
        enableNativeWebglAntialias: false,
        controlsUi: "compact",
        addBackgroundDatasource: true
    });
    // MapView.ready only awaits the backend; sync theme APIs throw until
    // getTheme() resolves. Touch theme/shadows only after this await.
    await mapView.getTheme();
    mapView.shadowsEnabled = shadows;

    // Same pattern as nanite-forest-highpoly: a local ground plane anchored at
    // the forest centre covers the 150 m disk (340 m square), no extra fetch.
    const groundAnchor = new GeoCoordinates(
        FOREST_CENTER.latitude,
        FOREST_CENTER.longitude,
        FOREST_CENTER.altitude ?? 0
    );
    const groundGroup = new Group() as Group & MapAnchor;
    groundGroup.name = "nanite-hlod-forest-ground";
    groundGroup.anchor = groundAnchor;
    mapView.mapAnchors.add(groundGroup);
    const ground = new Mesh(
        new PlaneGeometry(340, 340),
        new MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.98, metalness: 0 })
    );
    ground.name = "nanite-hlod-forest-ground-plane";
    ground.position.z = -0.02;
    ground.receiveShadow = shadows;
    groundGroup.add(ground);

    const panel = document.createElement("div");
    panel.style.cssText =
        "position:absolute;top:8px;left:8px;z-index:10;color:#fff;font:12px/1.5 monospace;" +
        "background:rgba(0,0,0,0.65);padding:8px 10px;border-radius:4px;white-space:pre;" +
        "pointer-events:none";
    document.body.appendChild(panel);

    const errors: string[] = [];
    const pushError = (message: string): void => {
        errors.push(message);
        if (errors.length > 3) {
            errors.shift();
        }
    };
    const manifestUrl = PARAMS.get("manifest") ?? DEFAULT_MANIFEST;
    // Probe hooks for impostor-vs-source comparison. Default: z-up GLB proxies
    // and frag-depth impostors (shipping configuration).
    const glbUpAxisRaw = PARAMS.get("glbUpAxis");
    const glbUpAxis =
        glbUpAxisRaw === "x" || glbUpAxisRaw === "y" || glbUpAxisRaw === "z" ? glbUpAxisRaw : "z";
    const impostorDepthMode =
        PARAMS.get("impostorDepthMode") === "no-pdo" ? "no-pdo" : "frag-depth";
    const proxyFactories = createDefaultHlodProxyFactories({
        glbUpAxis,
        impostorDepthMode,
        impostorBlendMultipleFrames: PARAMS.get("impostorSingleFrame") !== "1",
        impostorClampFrameUVs:
            PARAMS.get("impostorClampFrameUVs") === "1" && PARAMS.get("impostorNoUvClamp") !== "1",
        naniteSystem: () => mapView.naniteSystem
    });
    if (shadows) {
        // The internal glTF loader does not set three's default shadow flags,
        // and applyHlodShadowFlags only ORs existing flags; mark GLB meshes as
        // casters explicitly so they project onto the ground plane.
        proxyFactories[0] = new (class extends GlbHlodProxyFactory {
            override async load(request: HlodProxyLoadRequest) {
                const proxy = await super.load(request);
                proxy.object.traverse(child => {
                    if (child instanceof Mesh) {
                        child.castShadow = true;
                    }
                });
                return proxy;
            }
        })({ upAxis: glbUpAxis });
    }
    const loadStarted = performance.now();
    const system = await mapView.loadHlod(manifestUrl, {
        proxyFactories,
        onNeedsUpdate: () => mapView.update(),
        proxyLoadConcurrency: 2
    });
    const loadMs = performance.now() - loadStarted;
    system.addEventListener("hlod-proxy-load-failed", event => {
        const payload = event as unknown as { tileId: string; levelId: string; error: Error };
        pushError(`${payload.tileId}/${payload.levelId}: ${payload.error.message}`);
    });

    let rasterTriangles = 0;
    let drawnClusters = 0;
    let readPending = false;

    async function readCutReport(): Promise<void> {
        const pipelines = backendPipelines(mapView);
        if (pipelines.length === 0 || readPending) {
            return;
        }
        readPending = true;
        const renderer = mapView.renderer as unknown as {
            getArrayBufferAsync(attribute: unknown): Promise<ArrayBuffer>;
        };
        let triangles = 0;
        let clusters = 0;
        try {
            for (const pipeline of pipelines) {
                const readback = await pipeline.readbackForTest(renderer as never);
                clusters += readback.drawnClusters;
                triangles += trianglesFromReadback(pipeline, readback);
            }
            rasterTriangles = triangles;
            drawnClusters = clusters;
        } catch (error) {
            pushError(`cut readback: ${String(error)}`);
        } finally {
            readPending = false;
        }
    }

    function snapshot(): StatsSnapshot {
        const camera: [number, number, number] = [
            mapView.camera.position.x,
            mapView.camera.position.y,
            mapView.camera.position.z
        ];
        const visibleByLevel: Record<string, string[]> = {};
        let glbProxyTriangles = 0;
        for (const tile of system.tiles) {
            if (tile.status !== "ready" || tile.opacity <= 0.001) {
                continue;
            }
            const levelId = tile.tile.levelId;
            (visibleByLevel[levelId] ??= []).push(tile.id);
            if (tile.tile.type === "glb") {
                glbProxyTriangles += tile.tile.triangles;
            }
        }
        return {
            manifestUrl,
            shot: SHOT,
            camera,
            distanceToCenter: Math.hypot(camera[0], camera[1], camera[2]),
            visibleByLevel,
            readyTiles: system.tiles.filter(tile => tile.status === "ready").length,
            loadingTiles: system.tiles.filter(tile => tile.isLoading).length,
            rasterTriangles,
            drawnClusters,
            glbProxyTriangles,
            frameP50: percentile(0.5),
            frameP95: percentile(0.95),
            errors: [...errors]
        };
    }

    const frameSamples: number[] = [];
    function percentile(fraction: number): number {
        if (frameSamples.length === 0) {
            return 0;
        }
        const sorted = [...frameSamples].sort((a, b) => a - b);
        return sorted[Math.floor(fraction * (sorted.length - 1))];
    }

    function updatePanel(): void {
        const snap = snapshot();
        const levels = system.levels
            .map(level => {
                const ids = snap.visibleByLevel[level.id] ?? [];
                const shown = ids.slice(0, 4).join(",") + (ids.length > 4 ? ",..." : "");
                return `  ${level.id} visible ${ids.length} [${shown || "-"}]`;
            })
            .join("\n");
        panel.textContent =
            `Nanite HLOD forest · ${SHOT} · dist ${snap.distanceToCenter.toFixed(0)} m ` +
            `(url ${distance.toFixed(0)})\n` +
            `manifest ${manifestUrl}\n` +
            `camera ${snap.camera.map(value => value.toFixed(0)).join(",")}\n` +
            `${levels}\n` +
            `ready ${snap.readyTiles} · loading ${snap.loadingTiles}\n` +
            `Nanite raster tris/frame ${formatCount(snap.rasterTriangles)} · ` +
            `drawn clusters ${formatCount(snap.drawnClusters)}\n` +
            `GLB proxy tris (visible) ${formatCount(snap.glbProxyTriangles)}\n` +
            `frame p50 ${snap.frameP50.toFixed(1)} ms / p95 ${snap.frameP95.toFixed(1)} ms\n` +
            `manifest load ${loadMs.toFixed(0)} ms` +
            (snap.errors.length > 0 ? `\nERROR ${snap.errors[0]}` : "");
    }

    window.naniteHlodForest = {
        mapView,
        system,
        manifestUrl,
        stats: snapshot,
        cutReport: async () => {
            await readCutReport();
            return [
                {
                    triangles: rasterTriangles,
                    drawnClusters,
                    readbackPath: "visible clusters -> resource.clusterTriangles"
                }
            ];
        }
    };
    logExampleInfo("nanite-hlod-forest", mapView);

    let lastFrame = performance.now();
    let lastPanelAt = 0;
    let lastCutAt = 0;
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
        if (now - lastPanelAt > 300) {
            lastPanelAt = now;
            updatePanel();
        }
        if (now - lastCutAt > 800) {
            lastCutAt = now;
            void readCutReport();
        }
    };
    requestAnimationFrame(tick);
}

main().catch(error => {
    const el = document.createElement("pre");
    el.style.cssText =
        "position:absolute;inset:20px;z-index:99;color:#f88;background:#000c;padding:16px";
    el.textContent = String(error instanceof Error ? error.stack ?? error.message : error);
    document.body.appendChild(el);
});
