/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Minimal MapView performance repro — migrated from the standalone harness
 * into the official examples so it can be built and served from source.
 *
 * Configuration is read from the URL query once, at creation time; every
 * combination is a full page reload (never a runtime toggle). AA is fixed to
 * TAA — `aa=none` leaves only the `output` MRT entry, which lets a material's
 * `mrtNode` replace the whole fragment output and generate a zero-member
 * `struct OutputType` (WebGPU validation error → device lost → WebGL2).
 *
 * Query params:
 *   all=0|1           clouds + atmosphere + shadows 四件套
 *   clouds=0|1        cloud layer (implies atmosphere master switch)
 *   atmosphere=0|1    sky + aerial perspective (lighting=false etc.)
 *   shadows=0|1       sun cascaded shadows (4 x 2048)
 *   terrain=0|1       DEM + imagery terrain (needs terrainUrl)
 *   terrainUrl=...    DEM tile template, e.g. /tiles/xfz-dsm-pure/{z}/{x}/{y}.webp
 *   imageryUrl=...    imagery tile template for the terrain
 *   terrainEncoding=terrarium|mapbox   (default terrarium)
 *   tilesetUrl=...    repeatable 3D Tiles tileset.json URL; each mounts one
 *                     TileRenderDataSource with scene-1 options (errorTarget 200,
 *                     enableCameraCollision false)
 *   tilesets=0|1      master gate for the tilesetUrl sources (default: on when
 *                     at least one tilesetUrl is given)
 *   wind=0|1          cloud wind velocities (localWeather/shape/shapeDetail);
 *                     0 zeroes them for time-independent pictures (default 1)
 *   quality=low|medium|high|ultra      cloud preset (default high)
 *   pixelRatio=<num>  (default 1)
 *
 * window.__repro = { config, ready, frameCount, rendererInfo(), healthy(),
 *                    warnings, lastError, dispose() }
 */

import {
    type AntialiasingMode,
    type CloudConfig,
    CustomTileProvider,
    DEMTerrainSource,
    ellipsoidProjection,
    GeoCoordinates,
    MapView,
    TileRenderDataSource,
    type ToneMappingMode
} from "@flywave/flywave.gl";

type DemEncoding = "terrarium" | "mapbox";
import { BoxGeometry, Mesh, MeshStandardMaterial, Vector3 } from "three/webgpu";

const qs = new URLSearchParams(location.search);
const has = (k: string): boolean => qs.has(k);
const flag = (k: string): boolean => ["1", "true", "yes", "on"].includes((qs.get(k) || "").toLowerCase());

function pick(key: string, fallback: boolean): boolean {
    if (has(key)) return flag(key);
    if (has("all")) return flag("all");
    return fallback;
}

const clouds = pick("clouds", false);
const aerial = pick("atmosphere", false);
const shadows = pick("shadows", false);
const terrain = has("terrain") ? flag("terrain") : false;
const atmosphereMaster = clouds || aerial; // engine hard constraint: clouds need atmosphere.enabled
const quality = (qs.get("quality") || "high") as CloudConfig["quality"];
const pixelRatio = Number(qs.get("pixelRatio") || "1") || 1;
const aa: AntialiasingMode = "taa";
const terrainUrl = qs.get("terrainUrl") || "";
const terrainEncoding = (qs.get("terrainEncoding") || "terrarium") as DemEncoding;
const imageryUrl = qs.get("imageryUrl") || "";
const tilesetUrls = qs.getAll("tilesetUrl").filter(url => url.length > 0);
const tilesets = has("tilesets") ? flag("tilesets") : tilesetUrls.length > 0;
const wind = has("wind") ? flag("wind") : true;

const config = {
    all: has("all") ? flag("all") : null,
    clouds,
    atmosphere: atmosphereMaster,
    aerialPerspective: aerial,
    terrain,
    shadows,
    tilesets,
    tilesetUrls,
    wind,
    aa,
    quality,
    pixelRatio,
    terrainUrl: terrainUrl || null,
    imageryUrl: imageryUrl || null,
    note: "AA fixed to taa; switch config via full page reload"
};

const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
const hud = document.getElementById("reproHud") as HTMLDivElement | null;
const warnings: string[] = [];
const state = { deviceLost: false, fatal: null as string | null, frameCount: 0, ready: false };
let mapView: MapView | null = null;
let rafId = 0;

const SUN_TIME = 1718935200000; // scene-1 rendering.atmosphere.sunTime

function aerialConfig(on: boolean) {
    return on
        ? { lighting: false, transmittance: true, inscattering: true, moonScattering: false }
        : { lighting: false, transmittance: false, inscattering: false, moonScattering: false };
}

const cloudConfig: CloudConfig = { quality, coverage: 0.25, scatteringCoefficient: 1.09 };
if (!wind) {
    // CloudRenderNode seeds non-zero wind at texture init; explicit zero vectors
    // (accepted by setConfig / pendingConfig) remove the last time-dependent state.
    cloudConfig.localWeatherVelocity = [0, 0];
    cloudConfig.shapeVelocity = [0, 0, 0];
    cloudConfig.shapeDetailVelocity = [0, 0, 0];
}

const atmosphereOptions = {
    enabled: atmosphereMaster,
    sunTime: SUN_TIME,
    sunIntensity: 1,
    clouds: clouds ? cloudConfig : false,
    aerialPerspective: aerialConfig(aerial),
    heightFog: { enabled: false },
    showGround: true
};

const theme = {
    enableShadows: shadows,
    clearColor: "#0b1018",
    atmosphere: { ...atmosphereOptions },
    postEffects: {
        antialiasing: aa,
        fsr: { ratio: 1, sharpness: 0.9, dynamicResolution: { enabled: false } }
    },
    toneMappingMode: "neutral" as ToneMappingMode,
    toneMappingExposure: 3
};

const options = {
    canvas,
    projection: ellipsoidProjection, // ellipsoid: type=ProjectionType.Spherical, atmosphere/clouds still active
    target: new GeoCoordinates(34.43358831307955, 109.27991142687513, 369.2269485620782),
    zoomLevel: 20,
    tilt: 76.393,
    heading: -35.7827,
    pixelRatio,
    alpha: false,
    enableNativeWebglAntialias: false,
    synchronousRendering: true,
    enableShadows: shadows,
    shadowCascades: 4,
    shadowMapSize: 2048,
    shadowFilter: "pcf-soft" as const,
    atmosphereOptions,
    theme,
    decoderCount: 1
};

function addProbeMesh(): void {
    if (!mapView) return;
    try {
        const world = mapView.projection.projectPoint(
            new GeoCoordinates(34.43358831307955, 109.27991142687513, 300),
            new Vector3()
        );
        const mesh = new Mesh(
            new BoxGeometry(80, 80, 80),
            new MeshStandardMaterial({ color: 0x9fb3c8, roughness: 0.9 })
        );
        mesh.position.copy(world);
        mesh.castShadow = shadows;
        mesh.receiveShadow = shadows;
        mapView.scene.add(mesh);
    } catch (e) {
        warnings.push("probe mesh failed: " + (e instanceof Error ? e.message : String(e)));
    }
}

function pickBootError(): string | null {
    const logs = (window as unknown as { __reproConsole?: Array<{ text: string }> }).__reproConsole;
    if (logs) {
        for (let i = logs.length - 1; i >= 0; i--) {
            if (/struct\s+OutputType\s*\{\s*\}|Async render pipeline creation failed|GPUValidationError|Device Lost/i.test(logs[i].text)) {
                return logs[i].text;
            }
        }
    }
    return state.fatal;
}

function rendererInfo() {
    const info = mapView?.renderer?.info;
    return {
        drawCalls: (info?.render?.drawCalls as number) || 0,
        triangles: (info?.render?.triangles as number) || 0,
        textures: (info?.memory?.textures as number) || 0,
        programs: (info?.memory?.programs as number) || 0,
        calls: (info?.render?.calls as number) || 0,
        frameCalls: (info?.render?.frameCalls as number) || 0,
        pixelRatio: mapView ? mapView.pixelRatio : null,
        canvas: { width: canvas.width, height: canvas.height }
    };
}

function healthy() {
    const r = mapView?.renderer;
    const isWebGPU = !!(r?.backend && (r.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend === true);
    const calls = (r?.info?.render?.calls as number) || 0;
    return { isWebGPU, calls, deviceLost: state.deviceLost || /device lost/i.test(pickBootError() || "") };
}

function dispose(): void {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    if (mapView) {
        try { mapView.dispose(); } catch (e) { state.fatal = String(e); }
        mapView = null;
    }
}

const repro = {
    config,
    rendererInfo,
    healthy,
    dispose,
    warnings,
    get ready() { return state.ready; },
    get frameCount() { return state.frameCount; },
    get lastError() { return pickBootError(); }
};
(window as unknown as { __repro: typeof repro }).__repro = repro;

function paintHud(): void {
    if (!hud) return;
    const h = healthy();
    const r = rendererInfo();
    hud.textContent =
        `config=${JSON.stringify(config)}\n` +
        `ready=${state.ready} frames=${state.frameCount} ${h.isWebGPU ? "[WebGPU]" : "[NOT WebGPU]"} calls=${h.calls} ` +
        `drawCalls=${r.drawCalls} tris=${r.triangles} programs=${r.programs} deviceLost=${h.deviceLost}\n` +
        (warnings.length ? "warnings: " + warnings.join(" | ") + "\n" : "") +
        (repro.lastError ? "lastError: " + repro.lastError + "\n" : "");
}

function tick(): void {
    rafId = requestAnimationFrame(tick);
    if (!mapView) return;
    try {
        mapView.renderSync(performance.now());
    } catch (e) {
        if (!state.fatal) state.fatal = String(e instanceof Error ? e.message : e);
    }
    state.frameCount++;
    if (!state.ready && state.frameCount >= 32) state.ready = true;
    if (state.frameCount % 30 === 0) paintHud();
}

async function boot(): Promise<void> {
    try {
        if (!("gpu" in navigator)) warnings.push("navigator.gpu missing: need localhost secure context");
        mapView = new MapView(options);
        (window as unknown as { __mv: MapView }).__mv = mapView;
        const renderer = mapView.renderer;
        if (renderer) {
            const prev = renderer.onDeviceLost;
            renderer.onDeviceLost = (info) => {
                state.deviceLost = true;
                state.fatal = "device lost: " + ((info && info.message) || "unknown");
                if (typeof prev === "function") prev.call(renderer, info);
            };
        }
        await mapView.ready;
        addProbeMesh();

        if (terrain) {
            if (terrainUrl) {
                try {
                    // DEMTerrainSource.source string would be downloaded as a description JSON;
                    // wrap the URL template in a DemSourceDescription (toolkit MapRenderEngine parity).
                    const src = new DEMTerrainSource({
                        source: {
                            tiles: [terrainUrl],
                            scheme: "xyz",
                            bounds: [-180, -85.0511, 180, 85.0511],
                            minzoom: 0,
                            maxzoom: 14,
                            tileSize: 256,
                            type: "raster-dem"
                        },
                        encoding: terrainEncoding,
                        name: "perf_repro_dem_terrain",
                        tileMeshDetailLevel: 5
                    });
                    await mapView.setElevationSource(src);
                    if (imageryUrl) {
                        src.addWebTileDataSource(new CustomTileProvider({
                            tileUrlTemplate: imageryUrl,
                            minDataLevel: 0,
                            maxDataLevel: 20,
                            subdomains: []
                        }));
                    }
                } catch (e) {
                    warnings.push("DEM terrain source failed: " + (e instanceof Error ? e.message : String(e)));
                }
            } else {
                warnings.push("terrain=1 without terrainUrl: no DEM source mounted");
            }
        }

        if (tilesets) {
            for (let i = 0; i < tilesetUrls.length; i++) {
                try {
                    // Canonical mount (fx-atmosphere-3dtiles / data-multi-source):
                    // one TileRenderDataSource per tileset, added through MapView.
                    // Scene-1 options: errorTarget 200, no camera collision.
                    const source = new TileRenderDataSource({
                        url: tilesetUrls[i],
                        name: "perf_repro_tiles3d_" + i,
                        errorTarget: 200,
                        enableCameraCollision: false
                    });
                    await mapView.addDataSource(source);
                } catch (e) {
                    warnings.push(
                        "3D Tiles source failed: " + (e instanceof Error ? e.message : String(e))
                    );
                }
            }
        }

        mapView.renderSync(performance.now());
        state.frameCount = 1;
        paintHud();
        tick();
    } catch (e) {
        state.fatal = e instanceof Error ? e.stack || e.message : String(e);
        paintHud();
    }
}

void boot();
