/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Shadow performance stress test.
 *
 * The page is a measurement bench, not a pretty scene: it wires the heaviest
 * realistic setup a globe scene can carry and then lets you toggle the single
 * variable that matters — shadow casting — while the HUD reports the frame
 * rate, frame time percentiles, draw calls and triangle counts.
 *
 * The load, from bottom to top:
 * 1. GLOBAL terrain: AWS `elevation-tiles-prod` terrarium DEM (zoom 0..15) for
 *    the whole planet, draped with Esri World Imagery at `imageryLevelOffset: 1`
 *    (2x2 child mosaic per terrain tile, 4x texels at the same mesh count).
 * 2. A procedural city: an `InstancedMesh` of up to 4096 boxes (one draw call
 *    per pass) that all cast and receive shadows.
 * 3. Real glTF models: up to 800 clones of `f4/models/LibOut_CherryTree.glb`
 *    (separate draw calls, the worst case for per-object overhead) that also
 *    cast and receive shadows.
 *
 * The engine's shadow path is the atmosphere sun light (CascadedShadowMapsNode,
 * 4 x 2048^2 cascades). The switch is `Theme.enableShadows` — MapViewThemeManager
 * re-syncs `mapView.shadowsEnabled` from it once the theme resolves, so a
 * `MapViewOptions.enableShadows` value alone is transient. Nothing in this
 * example touches the cascade setup, so the numbers reflect the shipping
 * defaults.
 *
 * Measurement notes:
 * - `mapView.shadowsEnabled = x` clears the tile cache (tile objects bake their
 *   cast/receive flags), so each A/B leg waits for the tile pipeline to settle
 *   before sampling; the settling wait is visible in the HUD.
 * - Frames are sampled from `MapViewEventNames.Render` (one event per rendered
 *   frame) while `beginAnimation()` keeps the on-demand loop spinning.
 * - The A/B benchmark runs 6 s shadows ON, then 6 s shadows OFF, at the same
 *   camera pose and model load, and prints/renders the comparison.
 *
 * URL flags:
 *   ?shadows=0              — start with shadows disabled
 *   ?buildings=1800         — initial instance count (0..4096)
 *   ?trees=200              — initial glTF clone count (0..800)
 *   ?cascades=2             — sun-shadow cascades (2..4, constructor-time)
 *   ?mapsize=1024           — shadow map size per cascade (1024/2048)
 *   ?filter=pcf             — shadow filter ("pcf" or the default "pcf-soft")
 *   ?shadowdist=3000        — max shadow distance in metres (0 = automatic)
 *   ?dist=1200              — pin the camera distance for reproducible A/B runs
 *   ?orbit=1                — orbit the camera around the target while measuring
 *   ?benchmark=1            — auto-run the A/B benchmark after the load settles
 *   ?renderer=webgl         — force the WebGL2 backend (handled by the factory)
 */

import {
    type ILogger,
    type MapView,
    ArcGISTileProvider,
    DEMTerrainSource,
    GeoCoordinates,
    LoggerManager
} from "@flywave/flywave.gl";

import { applyPanelStyle, createExampleGui, createExampleMap, logExampleInfo } from "../common";
import { ShadowDiagnostics } from "./shadow-diagnostics";
import { ShadowLab } from "./shadow-lab";
import {
    DEFAULT_BUILDINGS,
    DEFAULT_TREES,
    MAX_BUILDINGS,
    MAX_TREES,
    SITE,
    StressField
} from "./shadow-stress-field";

const logger: ILogger = LoggerManager.instance.create("flywave-examples/fx-shadow-stress");

/** Ground-level camera pose used for the measurement. */
const VIEW = { zoomLevel: 17.3, tilt: 55, heading: 24 };
/**
 * Unix-ms timestamp at local solar noon for the given longitude. The
 * atmosphere derives the sun direction from the timestamp; anchoring to solar
 * noon keeps the scene in daylight regardless of the machine clock/timezone.
 */
function solarNoonTimestamp(longitudeDeg: number): number {
    const now = new Date();
    const utcHour = 12 - longitudeDeg / 15;
    const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    return dayStart + ((utcHour + 24) % 24) * 3600 * 1000;
}

/** Timestamp of the given solar hour (local solar time) at the site. */
function solarHourTimestamp(hour: number): number {
    return solarNoonTimestamp(SITE.lng) + (hour - 12) * 3600 * 1000;
}

/**
 * The global DEM: AWS Open Data "Terrain Tiles" terrarium service. No token,
 * CORS enabled, covers the whole planet at zoom 0..15. The encoding MUST be
 * declared explicitly — the decoder defaults to mapbox and would misread
 * terrarium heights by orders of magnitude.
 */
function createGlobalTerrain(): DEMTerrainSource {
    return new DEMTerrainSource({
        source: {
            type: "raster-dem",
            minzoom: 0,
            maxzoom: 15,
            tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"],
            bounds: [-180, -85.0511, 180, 85.0511],
            scheme: "xyz",
            tileSize: 256,
            attribution: "Terrain: AWS Open Data Terrain Tiles / Mapzen"
        },
        encoding: "terrarium"
    });
}

/** Shadow budget values carried in the URL (constructor-time options). */
interface IShadowConfig {
    cascades: number;
    mapSize: number;
    filter: "pcf" | "pcf-soft";
    maxDistance: number;
}

/** Re-open the page with the given constructor-time shadow budget. */
function reloadWithShadowConfig(config: IShadowConfig): void {
    const params = new URLSearchParams(window.location.search);
    params.set("cascades", String(config.cascades));
    params.set("mapsize", String(config.mapSize));
    params.set("filter", config.filter);
    params.set("shadowdist", String(config.maxDistance));
    window.location.search = params.toString();
}

/** Wire the dat.GUI panel: load size, shadows switch, sun hour, benchmark button. */
function setupGui(
    mapView: MapView,
    lab: ShadowLab,
    initialShadow: IShadowConfig,
    onRunDiagnostics: () => void
): void {
    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);

    const loadFolder = gui.addFolder("Stress load");
    const buildingsController = loadFolder
        .add(lab.state, "buildings", [0, 500, 1000, 1800, 2500, 3200, MAX_BUILDINGS])
        .name("buildings")
        .onFinishChange(value => {
            lab.rebuild(Number(value), lab.state.trees);
        });
    const treesController = loadFolder
        .add(lab.state, "trees", [0, 100, 200, 400, 600, MAX_TREES])
        .name("glTF clones")
        .onFinishChange(value => {
            lab.rebuild(lab.state.buildings, Number(value));
        });
    loadFolder.open();
    lab.registerCountRefresh(() => {
        buildingsController.updateDisplay();
        treesController.updateDisplay();
    });

    const shadowFolder = gui.addFolder("Shadows");
    shadowFolder
        .add(lab.state, "shadows")
        .name("cast shadows")
        .onChange(value => {
            lab.setShadows(Boolean(value));
        });
    shadowFolder
        .add(
            {
                benchmark: (): void => {
                    void lab.runBenchmark();
                }
            },
            "benchmark"
        )
        .name("run A/B benchmark (6s each)");
    shadowFolder.add({ diagnostics: onRunDiagnostics }, "diagnostics").name("run diagnostics");
    shadowFolder.open();

    // Shadow budget. Cascades and map size are baked into the CSM node on the
    // first shadow pass (see MapViewOptions.shadowCascades/shadowMapSize), so
    // changing them re-opens the page with the new URL; the filter and the max
    // distance apply live.
    const shadowConfig: IShadowConfig = { ...initialShadow };
    const applyLiveShadowOptions = (): void => {
        mapView.patchTheme({
            atmosphere: {
                sunShadowFilter: shadowConfig.filter,
                sunShadowMaxDistance: shadowConfig.maxDistance
            }
        });
        mapView.update();
    };
    const configFolder = gui.addFolder("Shadow config");
    configFolder
        .add(shadowConfig, "cascades", { "2": 2, "3": 3, "4": 4 })
        .name("cascades (reload)")
        .onFinishChange(() => {
            reloadWithShadowConfig(shadowConfig);
        });
    configFolder
        .add(shadowConfig, "mapSize", { "1024": 1024, "2048": 2048 })
        .name("map size (reload)")
        .onFinishChange(() => {
            reloadWithShadowConfig(shadowConfig);
        });
    configFolder
        .add(shadowConfig, "filter", ["pcf-soft", "pcf"])
        .name("filter")
        .onFinishChange(applyLiveShadowOptions);
    configFolder
        .add(shadowConfig, "maxDistance", {
            auto: 0,
            "3000 m": 3000,
            "5000 m": 5000,
            "10000 m": 10000,
            "20000 m": 20000
        })
        .name("max distance")
        .onFinishChange(applyLiveShadowOptions);
    configFolder.open();

    const sunFolder = gui.addFolder("Sun");
    sunFolder
        .add({ hour: 15 }, "hour", [9, 11, 13, 15, 17])
        .name("solar hour")
        .onChange(value => {
            mapView.patchTheme({
                atmosphere: {
                    sunTime: solarHourTimestamp(Number(value)),
                    sunTimeTransitionDuration: 0
                }
            });
            mapView.update();
        });

    // A moving camera exercises culling, tile updates and per-frame CSM
    // fitting — a frozen scene under-reports the shadow cost.
    const cameraFolder = gui.addFolder("Camera");
    const orbitState = { orbit: lab.orbitEnabled, speed: lab.orbitSpeedDeg };
    cameraFolder
        .add(orbitState, "orbit")
        .name("orbit camera")
        .onChange(value => {
            lab.setOrbit(Boolean(value));
        });
    cameraFolder
        .add(orbitState, "speed", 2, 40, 1)
        .name("orbit speed °/s")
        .onChange(value => {
            lab.setOrbitSpeed(Number(value));
        });
}

/** One-line footnote about the renderer and the A/B toggle behavior. */
function addFootnotes(): void {
    const note = document.createElement("div");
    note.textContent =
        "Global DEM (AWS terrarium 0–15) + Esri World Imagery draped at imageryLevelOffset 1 — " +
        "toggling shadows clears the tile cache (tile objects bake cast/receive flags). " +
        "Add ?renderer=webgl to force the WebGL2 backend.";
    Object.assign(note.style, {
        position: "absolute",
        right: "12px",
        bottom: "12px",
        maxWidth: "46vw",
        padding: "6px 10px",
        color: "#e8eaed",
        font: "12px/1.4 sans-serif"
    } as CSSStyleDeclaration);
    applyPanelStyle(note);
    document.body.appendChild(note);
}
/** Example entry. */
async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const urlParams = new URLSearchParams(window.location.search);
    const initialBuildings = Number(urlParams.get("buildings") ?? DEFAULT_BUILDINGS);
    const initialTrees = Number(urlParams.get("trees") ?? DEFAULT_TREES);
    const enableShadows = urlParams.get("shadows") !== "0";

    // Shadow budget: cascades/map size must be constructor-time options, filter
    // and max distance can also be theme-patched live by the GUI.
    const initialShadow: IShadowConfig = {
        cascades: Math.min(4, Math.max(2, Number(urlParams.get("cascades") ?? 4))),
        mapSize: Number(urlParams.get("mapsize") ?? 2048) === 1024 ? 1024 : 2048,
        filter: urlParams.get("filter") === "pcf" ? "pcf" : "pcf-soft",
        maxDistance: Math.max(0, Number(urlParams.get("shadowdist") ?? 0))
    };

    const { mapView } = await createExampleMap(canvas, {
        enableShadows,
        shadowCascades: initialShadow.cascades,
        shadowMapSize: initialShadow.mapSize,
        shadowFilter: initialShadow.filter,
        shadowMaxDistance: initialShadow.maxDistance,
        themeObject: {
            extends: "resources/tilezen_base_globe.json",
            // Theme.enableShadows is the authoritative switch: MapViewThemeManager
            // re-syncs `mapView.shadowsEnabled` from it once the theme resolves.
            enableShadows,
            atmosphere: {
                enabled: true,
                // Mid-afternoon solar time: long enough shadows to be obvious,
                // high enough to stay out of the horizon-scattering regime.
                sunTime: solarHourTimestamp(15),
                sunTimeTransitionDuration: 0
            }
        },
        controlsUi: "compact",
        lookAt: {
            target: { lat: SITE.lat, lng: SITE.lng },
            zoomLevel: VIEW.zoomLevel,
            tilt: VIEW.tilt,
            heading: VIEW.heading
        }
    });
    let mrmAntialiasing: string | null = null;
    logExampleInfo("fx-shadow-stress", mapView);

    // Virtual Shadow Maps (UE 5.8.4 port): ?vsm=1 replaces the cascaded shadow-map factor
    // with the ported VSM pipeline (page marking -> clipmap allocation -> physical page pool
    // -> SMRT sampling -> per-page HZB cull) for the whole scene. The ported shadow node
    // attaches to the atmosphere sun on the first updated frame once pages are allocated.
    // Isolation switches for the black-frame investigation:
    //   ?prepass=1  — enable ONLY the T2a depth pre-pass (no VSM): bisects the VSM hookup
    //                 from the pre-pass it implicitly enables.
    if (mrmAntialiasing !== null) {
        (mapView.mapRenderingManager as unknown as { antialiasing: string }).antialiasing =
            mrmAntialiasing;
    }
    if (urlParams.get("prepass") === "1") {
        mapView.mapRenderingManager.setVirtualShadowMapDepthPrepass(true);
    }
    // ?aa=none|smaa|taa|fsr overrides the default FSR chain: bisects upscaler interactions
    // with the VSM shadow node.
    const aa = urlParams.get("aa");
    if (aa !== null) {
        mrmAntialiasing = aa as never;
    }
    if (urlParams.get("vsm") === "1") {
        const mrm = mapView.mapRenderingManager;
        const vsmCvarOverrides: Record<string, number> = {
            "r.Shadow.Virtual.MaxPhysicalPages": 2048,
            "r.Shadow.Virtual.Clipmap.FirstLevel": 6,
            "r.Shadow.Virtual.Clipmap.LastLevel": 22
        };
        // ?smrt=0 — SMRT off: RayCountDirectional=0 dispatches to UE's plain depth-compare
        // projection (Projection.usf:391-404). Bisects trace-math artifacts (long rays
        // crossing terrain skirts/LOD steps at aerial distances) from page-content bugs.
        if (urlParams.get("smrt") === "0") {
            vsmCvarOverrides["r.Shadow.Virtual.SMRT.RayCountDirectional"] = 0;
        }
        // ?nocull=1 — disable the receiver backface culling gate (CullBackfacingPixels=0).
        // ?nobias=1 — disable the receiver normal offset (NormalBias=0). Together they
        // bisect the 2026-12-15 11:21 sampling-node change that silenced all drop shadows.
        if (urlParams.get("nocull") === "1") {
            vsmCvarOverrides["r.Shadow.Virtual.CullBackfacingPixels"] = 0;
        }
        if (urlParams.get("nobias") === "1") {
            vsmCvarOverrides["r.Shadow.Virtual.NormalBias"] = 0;
        }
        // ?vsmcache=0 — static page cache off for the VIEW layer only (pre-cache
        // behaviour: every caster change redraws the whole pool). This does NOT touch the
        // r.Shadow.Virtual.Cache CVar: the UE default (1) stays in force at the array
        // layer, whose Cache=0 branch is a separate configuration.
        const vsmOptions: NonNullable<typeof mrm.virtualShadowMapOptions> = {
            cvarOverrides: vsmCvarOverrides
        };
        if (urlParams.get("vsmcache") === "0") {
            vsmOptions.staticPageCache = false;
        }
        mrm.virtualShadowMapOptions = vsmOptions;
        mrm.setVirtualShadowMaps(true);
    }

    // Global terrain + draped satellite imagery (one imagery level finer than
    // the mesh). Imagery must go through the terrain source: a standalone
    // raster layer would be coplanar with the draped surface and depth-fight.
    const terrain = createGlobalTerrain();
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }), {
        imageryLevelOffset: 1
    });
    await mapView.setElevationSource(terrain);

    // Re-apply the pose: the constructor's lookAt ran before the elevation
    // source existed, which changes the terrain-relative camera distance.
    // `?dist=<m>` pins an exact camera distance (terrain-independent), which is
    // what makes FPS/draw-call numbers comparable across page reloads.
    const fixedDistance = Number(urlParams.get("dist"));
    if (Number.isFinite(fixedDistance) && fixedDistance > 0) {
        mapView.lookAt({
            target: new GeoCoordinates(SITE.lat, SITE.lng),
            distance: fixedDistance,
            tilt: VIEW.tilt,
            heading: VIEW.heading
        });
    } else {
        mapView.lookAt({
            target: new GeoCoordinates(SITE.lat, SITE.lng),
            zoomLevel: VIEW.zoomLevel,
            tilt: VIEW.tilt,
            heading: VIEW.heading
        });
    }
    mapView.update();

    // Create the HUD, controls and benchmark panel BEFORE the terrain wait so
    // the frame rate is observable during the load as well.
    const field = new StressField(mapView);
    const lab = new ShadowLab(mapView, field);
    lab.state.buildings = Number.isFinite(initialBuildings)
        ? Math.min(initialBuildings, MAX_BUILDINGS)
        : DEFAULT_BUILDINGS;
    lab.state.trees = Number.isFinite(initialTrees)
        ? Math.min(initialTrees, MAX_TREES)
        : DEFAULT_TREES;
    lab.state.shadows = mapView.shadowsEnabled;
    if (urlParams.get("orbit") === "1") {
        lab.setOrbit(true);
    }
    const diagnostics = new ShadowDiagnostics(mapView, field, lab);
    setupGui(mapView, lab, initialShadow, () => {
        void diagnostics.run();
    });
    addFootnotes();
    lab.start();

    await field.prepare();
    lab.rebuild(lab.state.buildings, lab.state.trees);
    if (urlParams.get("cube") === "1") {
        lab.state.buildings = Number(urlParams.get("buildings") ?? 0) || 0;
        lab.rebuild(lab.state.buildings, 0);
        const cube = field.addDebugCube(40);
        logExampleInfo("debug cube", mapView);
    }

    // ?mover=1 — a continuously oscillating debug cube: the static-page-cache demo caster.
    // With VSM on (UE r.Shadow.Virtual.Cache=1, the default), its frames redraw ONLY the
    // pages it covers — watch the on-panel "last draw" stay well below the pool total.
    // ?vsmcache=0 shows the pre-cache behaviour where every mover frame redraws the whole
    // pool (46 pages on this load vs. single digits). The panel numbers are structural
    // counters, not frame timings.
    if (urlParams.get("mover") === "1") {
        const mover = field.addDebugCube(30);
        if (mover !== null) {
            const baseX = mover.position.x;
            const moverTimer = setInterval(() => {
                mover.position.x = baseX + 14 * Math.sin((Date.now() / 1000) * 1.1);
            }, 33);
            const hud = document.createElement("div");
            hud.style.cssText =
                "position:fixed;left:12px;bottom:44px;z-index:10;padding:6px 10px;" +
                "background:rgba(0,0,0,0.72);color:#9f9;font:12px monospace;white-space:pre;";
            document.body.appendChild(hud);
            const hudTimer = setInterval(() => {
                const view = mapView.mapRenderingManager.getVirtualShadowMapSystem();
                hud.textContent =
                    view === undefined
                        ? "VSM off"
                        : `VSM static cache  renders ${view.pageDepthRenderCount}  skips ${view.pageDepthSkipCount}\n` +
                          `mover-partials ${view.pageDepthCasterPartialDrawCount}  full-fallbacks ${view.pageDepthCasterFullFallbackCount}\n` +
                          `last draw: ${view.lastPageDepthRenderedPages} pages`;
            }, 500);
            window.addEventListener("beforeunload", () => {
                clearInterval(moverTimer);
                clearInterval(hudTimer);
            });
        }
    }

    // Console/config handle for automation runs (benchmarks, screenshots).
    // Diagnostics: sample the physical page pool's depth content (non-zero = the page
    // depth pass actually rasterized casters there).
    (window as unknown as Record<string, unknown>).__vsmDebugPool = async (): Promise<string> => {
        const view = (
            mapView.mapRenderingManager as unknown as {
                getVirtualShadowMapSystem():
                    | {
                          pageDepthPoolTexture: unknown;
                          array: { layout: { maxPhysicalPages: number } };
                          debugSamplingState: unknown;
                      }
                    | undefined;
            }
        ).getVirtualShadowMapSystem();
        if (view === undefined) return "no vsm view";
        const { FloatType, RGBAFormat, RenderTarget, QuadMesh, NodeMaterial } = await import(
            "three/webgpu"
        );
        const { Fn, textureLoad, ivec2, screenCoordinate, vec4 } = await import("three/tsl");
        const tex = view.pageDepthPoolTexture as never;
        const width = (tex as { width: number }).width;
        const height = (tex as { height: number }).height;
        const target = new RenderTarget(width, height, {
            type: FloatType,
            format: RGBAFormat,
            depthBuffer: false
        });
        const material = new NodeMaterial();
        const v4c = vec4 as unknown as (...args: unknown[]) => unknown;
        material.fragmentNode = Fn(() => {
            const value = textureLoad(tex, ivec2(screenCoordinate), 0);
            return v4c(value, 0, 0, 1) as never;
        })();
        const quad = new QuadMesh(material);
        const renderer = ((mapView as unknown as { m_renderer?: unknown }).m_renderer ??
            (window as unknown as { __vsmRenderer?: unknown }).__vsmRenderer) as unknown as {
            getRenderTarget(): unknown;
            setRenderTarget(t: unknown): void;
            render(q: unknown): void;
            readRenderTargetPixelsAsync(
                t: unknown,
                x: number,
                y: number,
                w: number,
                h: number
            ): Promise<Float32Array>;
            getSize(t: { x: number; y: number }): { x: number; y: number };
        };
        if (renderer === undefined) return "no renderer handle";
        const previous = renderer.getRenderTarget();
        renderer.setRenderTarget(target);
        (quad.render as unknown as (r: unknown) => void)(renderer);
        renderer.setRenderTarget(previous);
        const pixels = (await renderer.readRenderTargetPixelsAsync(
            target,
            0,
            0,
            width,
            height
        )) as Float32Array;
        let nonZero = 0;
        let maxDepth = 0;
        const stride = width * height;
        for (let i = 0; i < stride; ++i) {
            const d = pixels[i * 4];
            if (d > 0) nonZero++;
            if (d > maxDepth) maxDepth = d;
        }
        material.dispose();
        target.dispose();
        return JSON.stringify({
            pool: [width, height],
            nonZeroTexels: nonZero,
            nonZeroPct: Math.round((nonZero / stride) * 10000) / 100,
            maxDepth: Math.round(maxDepth * 1000) / 1000
        });
    };

    // Diagnostics: dump the physical page pool's depth channel as PNG data URLs (grayscale,
    // depth/max). `down8` = whole pool at 1/8 resolution (band structure); `hot` = the
    // full-resolution 512x512 window with the most non-zero texels (caster raster detail).
    (window as unknown as Record<string, unknown>).__vsmDebugPoolDump =
        async (): Promise<string> => {
            const view = (
                mapView.mapRenderingManager as unknown as {
                    getVirtualShadowMapSystem(): { pageDepthPoolTexture: unknown } | undefined;
                }
            ).getVirtualShadowMapSystem();
            if (view === undefined) return "no vsm view";
            const { FloatType, RGBAFormat, RenderTarget, QuadMesh, NodeMaterial } = await import(
                "three/webgpu"
            );
            const { Fn, textureLoad, ivec2, screenCoordinate, vec4 } = await import("three/tsl");
            const tex = view.pageDepthPoolTexture as never;
            const width = (tex as { width: number }).width;
            const height = (tex as { height: number }).height;
            const target = new RenderTarget(width, height, {
                type: FloatType,
                format: RGBAFormat,
                depthBuffer: false
            });
            const material = new NodeMaterial();
            const v4c = vec4 as unknown as (...args: unknown[]) => unknown;
            material.fragmentNode = Fn(() => {
                const value = textureLoad(tex, ivec2(screenCoordinate), 0);
                return v4c(value, 0, 0, 1) as never;
            })();
            const quad = new QuadMesh(material);
            const renderer = ((mapView as unknown as { m_renderer?: unknown }).m_renderer ??
                (window as unknown as { __vsmRenderer?: unknown }).__vsmRenderer) as unknown as {
                getRenderTarget(): unknown;
                setRenderTarget(t: unknown): void;
                render(q: unknown): void;
                readRenderTargetPixelsAsync(
                    t: unknown,
                    x: number,
                    y: number,
                    w: number,
                    h: number
                ): Promise<Float32Array>;
                getSize(t: { x: number; y: number }): { x: number; y: number };
            };
            if (renderer === undefined) return "no renderer handle";
            const previous = renderer.getRenderTarget();
            renderer.setRenderTarget(target);
            (quad.render as unknown as (r: unknown) => void)(renderer);
            renderer.setRenderTarget(previous);
            const pixels = (await renderer.readRenderTargetPixelsAsync(
                target,
                0,
                0,
                width,
                height
            )) as Float32Array;
            material.dispose();
            target.dispose();

            const canvas = document.createElement("canvas");
            const ctx = canvas.getContext("2d");
            if (ctx === null) return "no 2d ctx";
            const toDataUrl = (
                w: number,
                h: number,
                sample: (x: number, y: number) => number,
                maxV: number
            ): string => {
                canvas.width = w;
                canvas.height = h;
                const img = ctx.createImageData(w, h);
                for (let y = 0; y < h; ++y) {
                    for (let x = 0; x < w; ++x) {
                        const v = sample(x, y);
                        const g = maxV > 0 ? Math.round(Math.min(1, v / maxV) * 255) : 0;
                        const o = (y * w + x) * 4;
                        img.data[o] = g;
                        img.data[o + 1] = g;
                        img.data[o + 2] = g;
                        img.data[o + 3] = 255;
                    }
                }
                ctx.putImageData(img, 0, 0);
                return canvas.toDataURL("image/png");
            };

            let maxDepth = 0;
            const stride = width * height;
            for (let i = 0; i < stride; ++i) {
                const d = pixels[i * 4];
                if (d > maxDepth) maxDepth = d;
            }
            const down = 8;
            const dw = Math.floor(width / down),
                dh = Math.floor(height / down);
            const down8 = toDataUrl(
                dw,
                dh,
                (x, y) => pixels[(y * down * width + x * down) * 4],
                maxDepth
            );

            // hottest 512x512 full-res window (non-zero count)
            let bestX = 0,
                bestY = 0,
                bestCount = -1;
            for (let wy = 0; wy + 512 <= height; wy += 256) {
                for (let wx = 0; wx + 512 <= width; wx += 256) {
                    let count = 0;
                    for (let y = wy; y < wy + 512; y += 2) {
                        for (let x = wx; x < wx + 512; x += 2) {
                            if (pixels[(y * width + x) * 4] > 0) count++;
                        }
                    }
                    if (count > bestCount) {
                        bestCount = count;
                        bestX = wx;
                        bestY = wy;
                    }
                }
            }
            const hot = toDataUrl(
                512,
                512,
                (x, y) => pixels[((bestY + y) * width + bestX + x) * 4],
                maxDepth
            );
            return JSON.stringify({
                pool: [width, height],
                maxDepth: Math.round(maxDepth * 100000) / 100000,
                hotWindow: [bestX, bestY],
                nonZeroInHot: bestCount * 4,
                down8,
                hot
            });
        };

    // GPU per-pixel verdict sink: replays the plain (smrt=0) sampling path in-shader for every
    // screen pixel — depth-prepass unprojection instead of positionWorld, a constant receiver
    // normal (arg), the same receiver bias / backface gate / level selection / depth compare —
    // and outputs (selectedAbsoluteLevel, sampledDepth, referenceZ, verdict) for readback.
    const VSM_SINK_VERSION = "1215-1327-v6";
    (window as unknown as Record<string, unknown>).__vsmDebugVerdict = async (
        normalArg?: [number, number, number],
        mode?: string
    ): Promise<string> => {
        const view = (
            mapView.mapRenderingManager as unknown as {
                getVirtualShadowMapSystem():
                    | {
                          m_lastSubmission: {
                              frame: {
                                  pageMarkingView: {
                                      SVPositionToTranslatedWorld: { value: ArrayLike<number> };
                                  };
                              };
                          };
                          m_lastFrameData: { clipmaps: Array<{ baseVirtualShadowMapId: number }> };
                          m_lastViewInput: {
                              viewOrigin: { X: number; Y: number; Z: number };
                              viewToClip: { M: number[][] };
                          };
                          m_lastLightDirection: { X: number; Y: number; Z: number };
                          m_frameIndex: number;
                          m_array: {
                              buffers: { attribute(name: string): { count: number } };
                              layout: {
                                  pageTableWidth: number;
                                  pageManagement: {
                                      uniforms: {
                                          PageTableRowShift: number;
                                          PageTableRowMask: number;
                                      };
                                  };
                              };
                          };
                          m_pageDepthPass: { poolTexture: unknown };
                      }
                    | undefined;
            }
        ).getVirtualShadowMapSystem();
        if (view === undefined) return "no vsm view";
        const prepass =
            (mapView.mapRenderingManager as unknown as Record<string, unknown>).vsmDepthPrepass !==
            undefined
                ? (mapView.mapRenderingManager as unknown as Record<string, unknown>)
                      .vsmDepthPrepass
                : Object.values(mapView.mapRenderingManager).find(
                      v => v !== null && typeof v === "object" && "depthSource" in (v as object)
                  );
        const depthTex = (
            prepass as { depthSource: { texture: { width: number; height: number } } }
        ).depthSource.texture;
        const mv = view.m_lastSubmission.frame.pageMarkingView;
        const engine = await import("three/webgpu");
        const tsl = await import("three/tsl");
        const vsmMod = (await import("@flywave/flywave-mapview")) as unknown as Record<string, any>;
        const {
            FloatType,
            RGBAFormat,
            RenderTarget,
            QuadMesh,
            NodeMaterial,
            Matrix4,
            Vector2,
            Vector3
        } = engine;
        const {
            Fn,
            textureLoad,
            ivec2,
            screenCoordinate,
            uniform,
            float,
            uint,
            int,
            If,
            select,
            max,
            dot,
            length,
            vec3,
            vec4
        } = tsl;
        const storageOf = (
            tsl as unknown as {
                storage: (attribute: unknown, type: string, count: number) => unknown;
            }
        ).storage;
        const v4c = vec4 as unknown as (...args: unknown[]) => unknown;
        const renderer = ((mapView as unknown as { m_renderer?: unknown }).m_renderer ??
            (window as unknown as { __vsmRenderer?: unknown }).__vsmRenderer) as unknown as {
            getRenderTarget(): unknown;
            setRenderTarget(t: unknown): void;
            render(q: unknown): void;
            readRenderTargetPixelsAsync(
                t: unknown,
                x: number,
                y: number,
                w: number,
                h: number
            ): Promise<Float32Array>;
            getSize(t: { x: number; y: number }): { x: number; y: number };
        };
        const rtSize = new Vector2();
        renderer.getSize(rtSize);
        const buffers = view.m_array.buffers;
        const layout = view.m_array.layout;
        const U = layout.pageManagement.uniforms;
        const pdAttr = buffers.attribute("projectionData");
        const ptAttr = buffers.attribute("pageTable");
        const light = view.m_lastLightDirection;
        const lightLen = Math.hypot(light.X, light.Y, light.Z);
        const ctx = {
            projectionData: storageOf(pdAttr, "uint", pdAttr.count),
            pageTable: storageOf(ptAttr, "uint", ptAttr.count),
            pageTableWidth: uniform(layout.pageTableWidth, "uint"),
            physicalPagePool: view.m_pageDepthPass.poolTexture,
            primaryPreViewTranslationHigh: uniform(vec3(0, 0, 0)),
            primaryPreViewTranslationLow: uniform(vec3(0, 0, 0)),
            pageTableRowShift: uniform(U.PageTableRowShift, "uint"),
            pageTableRowMask: uniform(U.PageTableRowMask, "uint")
        } as unknown as Record<string, any>;
        const vo = view.m_lastViewInput.viewOrigin;
        const cmX = vo.X * 100,
            cmY = vo.Y * 100,
            cmZ = vo.Z * 100;
        const hiX = Math.fround(-cmX),
            hiY = Math.fround(-cmY),
            hiZ = Math.fround(-cmZ);
        ctx.primaryPreViewTranslationHigh.value.set(hiX, hiY, hiZ);
        ctx.primaryPreViewTranslationLow.value.set(
            Math.fround(-cmX - hiX),
            Math.fround(-cmY - hiY),
            Math.fround(-cmZ - hiZ)
        );
        const nrmValue = normalArg ?? [0, 0, 1];
        const nrm = uniform(new Vector3(nrmValue[0], nrmValue[1], nrmValue[2]));
        const ldir = uniform(
            new Vector3(light.X / lightLen, light.Y / lightLen, light.Z / lightLen)
        );
        const cotan = uniform(view.m_lastViewInput.viewToClip.M[0][0]);
        const nbias = uniform(0.0005);
        const srad = uniform(0);
        const vsmId = uniform(view.m_lastFrameData.clipmaps[0].baseVirtualShadowMapId, "uint");
        const SmatSrc = mv.SVPositionToTranslatedWorld as unknown as {
            elements?: ArrayLike<number>;
            value?: { elements?: ArrayLike<number> } | ArrayLike<number>;
        };
        const SmatArr = (SmatSrc.elements ??
            (typeof SmatSrc.value === "object" && SmatSrc.value !== null
                ? (SmatSrc.value as { elements?: ArrayLike<number> }).elements ??
                  (SmatSrc.value as ArrayLike<number>)
                : SmatSrc)) as ArrayLike<number>;
        const Smat = uniform(new Matrix4().fromArray(Array.from(SmatArr as ArrayLike<number>)));
        const scaleU = uniform(depthTex.width / rtSize.x);
        const scaleV = uniform(depthTex.height / rtSize.y);
        const SmatA: any = Smat;
        const nrmA: any = nrm;
        const ldirA: any = ldir;
        const cotanA: any = cotan;
        const nbiasA: any = nbias;
        const sradA: any = srad;
        const scaleUA: any = scaleU;
        const scaleVA: any = scaleV;
        const vsmIdA: any = vsmId;
        const node = Fn(() => {
            // The depth pre-pass renders at the dynamic-resolution scene-pass size
            // (1131x545), while this sink pass renders at the canvas size (1280x617):
            // map the sink pixel into the pre-pass texel grid, then feed the pre-pass
            // texel CENTER (dx+0.5, dy+0.5) to SVPositionToTranslatedWorld — the
            // matrix was built for the pre-pass ViewSize, not the canvas size.
            const dxI: any = int((screenCoordinate.x as unknown as any).mul(scaleUA)).toVar();
            const dyI: any = int((screenCoordinate.y as unknown as any).mul(scaleVA)).toVar();
            const devZ = textureLoad(depthTex as never, ivec2(dxI, dyI) as never, 0);
            const w4: any = SmatA.mul(
                v4c(dxI.toFloat().add(0.5), dyI.toFloat().add(0.5), devZ, 1.0)
            );
            const P: any = w4.xyz.div(w4.w).toVar();
            const nb: any = max(float(2.0), nbiasA.mul(length(P)).div(cotanA));
            const Pb: any = P.add(nrmA.mul(nb)).toVar();
            const gate: any = dot(nrmA, ldirA).greaterThanEqual(
                max(sradA.abs(), float(0.1)).negate()
            );
            const out: any = (v4c(-2, 0, 0, 1) as any).toVar();
            if (mode === "pos") {
                // raw reconstructed translated-world position (cm) + deviceZ
                out.assign(v4c(P.x, P.y, P.z, devZ));
            }
            If(mode === "pos" ? uint(0).notEqual(uint(0)) : gate, () => {
                const lvlF: any = vsmMod
                    .calcBiasedAbsoluteClipmapLevelForSampling(ctx, vsmIdA, Pb)
                    .toVar();
                const lvl = lvlF.floor().toInt();
                const packed = vsmMod
                    .vsmProjectionInt(ctx, vsmId, vsmMod.VSM_PSD_OFFSET_CLIPMAP_LEVEL_PACKED)
                    .toVar();
                const baseL = select(
                    packed.equal(-1),
                    int(vsmMod.VSM_PACKED_CLIP_LEVEL_BIAS),
                    packed.shiftRight(16).sub(vsmMod.VSM_PACKED_CLIP_LEVEL_BIAS)
                ).toVar();
                const rem = select(packed.equal(-1), int(-1), packed.bitAnd(0xff)).toVar();
                const idx: any = (
                    (max as unknown as (...a: unknown[]) => any)(int(0), lvl.sub(baseL)) as any
                ).toVar();
                If(idx.lessThan(rem), () => {
                    const handle: any = vsmIdA.add(uint(idx)).toVar();
                    const vts = vsmMod.getViewToShadowTranslation(ctx, handle);
                    const sp = Pb.add(vts);
                    const uvz: any = (
                        vsmMod.vsmProjectionMulRowVector(
                            ctx,
                            handle,
                            vsmMod.VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV,
                            v4c(sp.x, sp.y, sp.z, 1.0)
                        ) as any
                    ).xyz.toVar();
                    const sm: any = vsmMod.sampleVirtualShadowMapClipmap(ctx, handle, uvz.xy);
                    const ob: any = select(
                        sm.bValid.notEqual(0),
                        vsmMod.computeVirtualShadowMapOptimalSlopeBias(ctx, handle, sm, sp, nrm),
                        float(0.0)
                    );
                    const verdict = select(
                        sm.bValid.notEqual(0).and(sm.Depth.sub(ob).greaterThan(uvz.z)),
                        float(1.0),
                        float(0.0)
                    );
                    if (mode === "page") {
                        // R/G = uvz.xy raw; B/A = L17 slot matrix row0 words (64/68 bytes)
                        out.assign(
                            v4c(
                                uvz.x,
                                uvz.y,
                                vsmMod.vsmProjectionFloat(ctx, uint(8203), 64),
                                vsmMod.vsmProjectionFloat(ctx, uint(8203), 68)
                            )
                        );
                    } else if (mode === "raw") {
                        // [uv.x, uv.y, uv.z, handle] full precision (no row rounding below)
                        out.assign(v4c(uvz.x, uvz.y, uvz.z, float(handle)));
                    } else if (mode === "sm") {
                        // [sm.bValid, sm.Depth, pageTable word the shader reads, flat index]
                        const bpX: any = uint((uvz.x as any).mul(128.0)).toVar();
                        const bpY: any = uint((uvz.y as any).mul(128.0)).toVar();
                        const fullId: any = handle.sub(uint(8192)).add(uint(1)).toVar();
                        const tOffX: any = fullId
                            .bitAnd(ctx.pageTableRowMask)
                            .mul(uint(128))
                            .toVar();
                        const tOffY: any = fullId
                            .shiftRight(ctx.pageTableRowShift)
                            .mul(uint(128))
                            .toVar();
                        const addrX: any = tOffX.add(bpX).toVar();
                        const addrY: any = tOffY.add(bpY).toVar();
                        const flat: any = addrY.mul(ctx.pageTableWidth).add(addrX).toVar();
                        const cw: any = ctx.pageTable.element(flat).toVar();
                        out.assign(v4c(sm.bValid, sm.Depth, float(cw), float(flat)));
                    } else if (mode === "smt") {
                        // [PhysicalTexelAddressX, PhysicalTexelAddressY, sm.Depth, sm.bValid]
                        out.assign(
                            v4c(
                                float(sm.PhysicalTexelAddressX),
                                float(sm.PhysicalTexelAddressY),
                                sm.Depth,
                                sm.bValid
                            )
                        );
                    } else if (mode === "smtB") {
                        // [VirtualTexelAddressX, VirtualTexelAddressY, uvz.y * 10000, uvz.x * 10000]
                        out.assign(
                            v4c(
                                float(sm.VirtualTexelAddressX),
                                float(sm.VirtualTexelAddressY),
                                uvz.y.mul(10000.0),
                                uvz.x.mul(10000.0)
                            )
                        );
                    } else if (mode === "dbg") {
                        // [direct textureLoad at shader-computed phys texel, sm.Depth, addrX, addrY]
                        const bpX: any = uint((uvz.x as any).mul(128.0)).toVar();
                        const bpY: any = uint((uvz.y as any).mul(128.0)).toVar();
                        const fullId: any = handle.sub(uint(8192)).add(uint(1)).toVar();
                        const tOffX: any = fullId
                            .bitAnd(ctx.pageTableRowMask)
                            .mul(uint(128))
                            .toVar();
                        const tOffY: any = fullId
                            .shiftRight(ctx.pageTableRowShift)
                            .mul(uint(128))
                            .toVar();
                        const flat2: any = tOffY
                            .add(bpY)
                            .mul(ctx.pageTableWidth)
                            .add(tOffX.add(bpX))
                            .toVar();
                        const cw2: any = ctx.pageTable.element(flat2).toVar();
                        const pX2: any = cw2.bitAnd(uint(0x3ff)).toVar();
                        const pY2: any = cw2.shiftRight(uint(10)).bitAnd(uint(0x3ff)).toVar();
                        const vtx: any = uint((uvz.x as any).mul(16384.0))
                            .bitAnd(uint(127))
                            .toVar();
                        const vty: any = uint((uvz.y as any).mul(16384.0))
                            .bitAnd(uint(127))
                            .toVar();
                        const aX: any = pX2.mul(uint(128)).add(vtx).toVar();
                        const aY: any = pY2.mul(uint(128)).add(vty).toVar();
                        const d1: any = textureLoad(
                            ctx.physicalPagePool,
                            ivec2(aX.toInt(), aY.toInt()),
                            0
                        ).toVar();
                        out.assign(v4c(d1, sm.Depth, float(aX), float(aY)));
                    } else {
                        out.assign(v4c(verdict, sm.Depth, uvz.z, lvlF)); // verdict, sampledDepth, referenceZ, biasedLevel
                    }
                }).Else(() => {
                    // raw mode: (-1, biasedLevel, idx, remaining) so out-of-range levels stay readable
                    if (mode === "raw") {
                        out.assign(v4c(-1, lvlF, float(idx), float(rem)));
                    } else {
                        out.assign(v4c(-1, 0, 0, 0));
                    }
                });
            });
            return out;
        })();
        const material = new NodeMaterial();
        material.fragmentNode = node;
        const width = rtSize.x;
        const height = rtSize.y;
        const rt = new RenderTarget(width, height, {
            type: FloatType,
            format: RGBAFormat,
            depthBuffer: false
        });
        const quad = new QuadMesh(material);
        const previous = renderer.getRenderTarget();
        renderer.setRenderTarget(rt);
        (quad.render as unknown as (r: unknown) => void)(renderer);
        renderer.setRenderTarget(previous);
        const pixels = (await renderer.readRenderTargetPixelsAsync(
            rt,
            0,
            0,
            width,
            height
        )) as Float32Array;
        material.dispose();
        rt.dispose();
        const rows: Record<string, Record<string, number[]>> = {};
        const rowList =
            mode === "raw" ||
            mode === "pos" ||
            mode === "sm" ||
            mode === "dbg" ||
            mode === "smt" ||
            mode === "smtB"
                ? [100, 122, 140, 160, 200, 494]
                : [122, 124];
        for (const y of rowList) {
            const row: Record<string, number[]> = {};
            for (let x = 660; x <= 780; x += 20) {
                // WebGPU readRenderTargetPixelsAsync returns top-down rows (row 0 = screen top);
                // measured 2026-12-15 with a screenCoordinate.y probe. No Y flip.
                const i = (y * width + x) * 4;
                row[String(x)] =
                    mode === "raw" ||
                    mode === "pos" ||
                    mode === "sm" ||
                    mode === "dbg" ||
                    mode === "smt" ||
                    mode === "smtB"
                        ? [
                              Number(pixels[i].toPrecision(7)),
                              Number(pixels[i + 1].toPrecision(7)),
                              Number(pixels[i + 2].toPrecision(7)),
                              Number(pixels[i + 3].toPrecision(7))
                          ]
                        : [
                              Math.round(pixels[i]),
                              Math.round(pixels[i + 1] * 100000) / 100000,
                              Math.round(pixels[i + 2] * 100000) / 100000,
                              Math.round(pixels[i + 3])
                          ];
            }
            rows[String(y)] = row;
        }
        return JSON.stringify({
            sinkVersion: VSM_SINK_VERSION,
            size: [width, height],
            normal: nrmValue,
            rows
        });
    };

    (window as unknown as { __shadowStress: unknown }).__shadowStress = {
        mapView,
        lab,
        field,
        rebuild: (buildings: number, trees: number) => {
            lab.rebuild(buildings, trees);
        },
        setShadows: (enabled: boolean) => {
            lab.setShadows(enabled);
        },
        runBenchmark: () => lab.runBenchmark(),
        lastRuns: () => lab.lastRuns,
        setOrbit: (enabled: boolean) => {
            lab.setOrbit(enabled);
        },
        orbitEnabled: () => lab.orbitEnabled,
        setShadowConfig: (
            cascades: number,
            mapSize: number,
            filter: "pcf" | "pcf-soft",
            maxDistance: number
        ) => {
            // Cascades/map size are baked into the CSM node at first shadow pass:
            // re-open the page with the new budget. Filter/distance apply live.
            if (cascades !== mapView.shadowCascades || mapSize !== mapView.shadowMapSize) {
                reloadWithShadowConfig({ cascades, mapSize, filter, maxDistance });
                return;
            }
            mapView.patchTheme({
                atmosphere: {
                    sunShadowFilter: filter,
                    sunShadowMaxDistance: maxDistance
                }
            });
            mapView.update();
        },
        diagnostics: () => diagnostics.run(),
        lastDiagnostics: () => diagnostics.lastReport
    };

    if (urlParams.get("benchmark") === "1") {
        void lab.runBenchmark();
    }
}

main().catch(error => {
    logger.error("example failed:", error);
});
