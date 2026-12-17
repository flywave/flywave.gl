/* Copyright (C) 2025 flywave.gl contributors */

import { setNaniteDebugFlags } from "@flywave/flywave.gl";

import { createExampleMap, logExampleInfo } from "../common";

async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    // `?aa=smaa|taa|none` (default smaa): TAA has history/ghosting; useful for
    // A/B on distant foliage aliasing.
    const params = new URLSearchParams(location.search);
    const aaParam = params.get("aa");
    const antialiasing =
        aaParam === "taa"
            ? ("taa" as const)
            : aaParam === "none"
            ? ("none" as const)
            : ("smaa" as const);
    // Camera override so a reported view can be reproduced exactly:
    //   ?lat=36.6444&lng=116.9970&distance=807&tilt=61.4&heading=35.1
    const numberParam = (name: string, fallback: number): number => {
        const raw = params.get(name);
        const value = raw === null ? Number.NaN : Number(raw);
        return Number.isFinite(value) ? value : fallback;
    };
    const { mapView } = await createExampleMap(canvas, {
        themeObject: {
            extends: "resources/tilezen_base.json",
            postEffects: { antialiasing }
        },
        projection: "mercator",
        addBackgroundDatasource: true,
        lookAt: {
            target: {
                lat: numberParam("lat", 36.65),
                lng: numberParam("lng", 117.0),
                alt: 0
            },
            distance: numberParam("distance", 1200),
            tilt: numberParam("tilt", 60),
            heading: numberParam("heading", 20)
        }
    });

    // Diagnostic switches for the nanite runtime:
    //   ?nooccl=1       disable HZB occlusion culling
    //   ?mode=hardware  force the hardware rasterizer (A/B against software)
    if (params.get("nooccl") === "1" || params.get("mode") !== null) {
        const naniteConfig: { occlusion?: boolean; rasterizer?: "hardware" | "software" } = {};
        if (params.get("nooccl") === "1") {
            naniteConfig.occlusion = false;
        }
        const mode = params.get("mode");
        if (mode === "hardware" || mode === "software") {
            naniteConfig.rasterizer = mode;
        }
        mapView.applyNaniteTheme(naniteConfig);
    }
    // ?viz=flat|uv|mip|tex|norm — software-raster resolve colour probes (same switch as
    // nanite-test): mip shows the analytic mip level, tex the unlit albedo with its alpha cut.
    {
        const viz = params.get("viz");
        setNaniteDebugFlags({
            resolveViz:
                viz === "flat" || viz === "uv" || viz === "mip" || viz === "tex" || viz === "norm"
                    ? viz
                    : "off"
        });
    }

    const status = document.createElement("div");
    status.style.cssText =
        "position:absolute;top:8px;left:8px;z-index:10;color:#fff;font:12px/1.5 monospace;" +
        "background:rgba(0,0,0,0.65);padding:8px 10px;border-radius:4px;white-space:pre;pointer-events:none";
    document.body.appendChild(status);

    // Diagnostics: long tasks (main-thread hitches) since the first frame and
    // the manifest load time.
    const longTasks: number[] = [];
    try {
        new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
                longTasks.push(entry.duration);
            }
        }).observe({ entryTypes: ["longtask"] });
    } catch {
        // longtask is not available in every browser.
    }
    const loadStarted = performance.now();

    // `?manifest=/hlod-volume/hlod.manifest.json` switches to the larger
    // 92-tree dataset; the default is the 24-tree map fixture.
    const manifestUrl = params.get("manifest") ?? "/hlod-test/hlod.manifest.json";
    // No sceneAdapter: this example has no separate source instances, so the
    // finest HLOD level stays visible down to the camera instead of blanking.
    const proxyErrors: string[] = [];
    const system = await mapView.loadHlod(manifestUrl, {
        onNeedsUpdate: () => mapView.update(),
        // Parse large GLB/Nanite tiles two at a time and yield between them.
        proxyLoadConcurrency: 2
    });
    system.addEventListener("hlod-proxy-load-failed", event => {
        const payload = event as unknown as {
            tileId: string;
            levelId: string;
            error: Error;
        };
        proxyErrors.push(`${payload.tileId}/${payload.levelId}: ${payload.error.message}`);
        if (proxyErrors.length > 3) {
            proxyErrors.shift();
        }
    });
    const loadMs = performance.now() - loadStarted;
    logExampleInfo("hlod-test", mapView);
    (window as unknown as { hlodTest: unknown }).hlodTest = { mapView, system };

    let frames = 0;
    let fps = 0;
    let last = performance.now();
    const tick = () => {
        frames++;
        const now = performance.now();
        if (now - last >= 1000) {
            fps = Math.round((frames * 1000) / (now - last));
            frames = 0;
            last = now;
        }
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);

    const update = () => {
        const tiles = system.tiles;
        const ready = tiles.filter(tile => tile.status === "ready").length;
        const loading = tiles.filter(tile => tile.status === "loading").length;
        const visible = tiles.filter(
            tile => tile.status === "ready" && tile.opacity > 0.001
        ).length;
        const camera = mapView.camera.position;
        status.textContent =
            `HLOD · ${tiles.length} tiles / ${system.levels.length} levels · ${manifestUrl}\n` +
            `manifest tileSize ${system.manifest?.tileSize ?? "?"} m\n` +
            `camera ${camera.x.toFixed(0)},${camera.y.toFixed(0)},${camera.z.toFixed(0)}\n` +
            `roots ${system.roots
                .map(
                    root =>
                        `${root.id}@${root.distance.toFixed(0)}m/L${system.getActiveLevelIndex(
                            root.id
                        )}`
                )
                .join(" ")}\n` +
            `ready ${ready} · visible ${visible} · loading ${loading} · fps ${fps}\n` +
            `load ${loadMs.toFixed(0)}ms · longtask ${longTasks.length} (max ${Math.max(
                0,
                ...longTasks
            ).toFixed(0)}ms, sum ${longTasks.reduce((a, b) => a + b, 0).toFixed(0)}ms)\n` +
            `decode ${mapView.naniteSystem?.stats.decodePages ?? 0}p / ${(
                mapView.naniteSystem?.stats.decodeMs ?? 0
            ).toFixed(0)}ms · structure ${(mapView.naniteSystem?.stats.structureMs ?? 0).toFixed(
                0
            )}ms · update max ${(mapView.naniteSystem?.stats.maxUpdateMs ?? 0).toFixed(0)}ms\n` +
            `active ${tiles
                .filter(tile => tile.status === "ready" && tile.opacity > 0.001)
                .map(tile => `${tile.id}:${tile.opacity.toFixed(2)}`)
                .join(" ")}\n` +
            (proxyErrors.length > 0 ? `PROXY ERR ${proxyErrors.join(" | ")}\n` : "") +
            `滚轮缩放：<900 L0（本示例无源，最细层覆盖到 0）· >900 L1`;
    };
    update();
    setInterval(update, 250);
}

main().catch(error => {
    console.error("hlod-test failed", error);
    const el = document.createElement("pre");
    el.style.cssText =
        "position:absolute;inset:20px;z-index:99;color:#f88;background:#000c;padding:16px";
    el.textContent = String(error instanceof Error ? error.stack ?? error.message : error);
    document.body.appendChild(el);
});
