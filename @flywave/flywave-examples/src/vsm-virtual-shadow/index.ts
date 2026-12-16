/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Virtual Shadow Maps live demo: the UE 5.8.4 port running inside the engine's real render
 * loop, over the same scene shape as fx-shadow-stress — global DEM terrain draped with Esri
 * imagery and a shadow-casting block city standing on the resolved terrain heights. The
 * ported VSM system attaches its SMRT-sampled `shadow.shadowNode` to the atmosphere sun on
 * the first updated frame once pages are allocated, replacing the cascaded shadow-map factor.
 *
 * The HUD reports the phase counters: page-depth pass renders/skips (the phase-5 cache lets a
 * settled frame skip the pass entirely), covered pages, HZB builds and culled pairs.
 *
 * URL flags:
 *   ?vsm=0        — start with the virtual shadow maps disabled (CSM factor instead)
 *   ?buildings=N  — block count (default 120)
 */

import { applyPanelStyle, createExampleMap, logExampleInfo } from "../common";
import { SITE } from "../fx-shadow-stress/shadow-stress-field";
import {
    ArcGISTileProvider,
    DEMTerrainSource,
    GeoCoordinates,
    MapView
} from "@flywave/flywave.gl";
import { color } from "three/tsl";
import {
    BoxGeometry,
    Color,
    DirectionalLight,
    Group,
    HemisphereLight,
    Mesh,
    MeshStandardNodeMaterial,
    PlaneGeometry
} from "three/webgpu";

const params = new URLSearchParams(window.location.search);
const START_VSM = params.get("vsm") !== "0";
const BUILDINGS = Math.max(10, Math.min(2000, Number(params.get("buildings") ?? 120)));
const ATMO = params.get("atmo") === "1";

const banner = (text: string): void => {
    const div = document.createElement("div");
    div.style.cssText =
        "position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:99;" +
        "background:#b00020;color:#fff;padding:8px 14px;font:13px monospace;" +
        "border-radius:4px;max-width:80vw;white-space:pre-wrap";
    div.textContent = text;
    document.body.appendChild(div);
};

/** Solar-noon anchor for the site (see fx-shadow-stress): daylight regardless of machine clock. */
function solarNoonTimestamp(longitudeDeg: number): number {
    const now = new Date();
    const utcHour = 12 - longitudeDeg / 15;
    const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    return dayStart + ((utcHour + 24) % 24) * 3600 * 1000;
}

async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;

    const hud = document.createElement("div");
    hud.style.cssText =
        "position:fixed;top:8px;left:8px;z-index:10;background:rgba(0,0,0,0.62);color:#cfe;" +
        "padding:10px 12px;font:12px/1.6 monospace;border-radius:6px;white-space:pre";
    document.body.appendChild(hud);

    const { mapView } = await createExampleMap(canvas, {
        enableShadows: true,
        themeObject: {
            extends: "resources/tilezen_base_globe.json",
            enableShadows: true,
            atmosphere: ATMO
                ? {
                      enabled: true,
                      // Early afternoon: long enough shadows to be obvious, still clear of the
                      // horizon-scattering regime.
                      sunTime: solarNoonTimestamp(SITE.lng) + 2.5 * 3600 * 1000,
                      sunTimeTransitionDuration: 0
                  }
                : { enabled: false }
        },
        controlsUi: "compact",
        lookAt: {
            target: { lat: SITE.lat, lng: SITE.lng },
            distance: 900,
            tilt: 55,
            heading: 24
        }
    });
    logExampleInfo("vsm-virtual-shadow", mapView);

    // Global terrain + draped satellite imagery (the imagery rides the terrain source; a
    // standalone raster layer would z-fight with the draped surface).
    // encoding sits on the DEMTerrainSource options (NOT inside `source`): with the default
    // mapbox decoding, terrarium heights misread by orders of magnitude and the terrain
    // launches itself into orbit (VirtualShadowMapArray.cpp quotes not required to feel that).
    const terrain = new DEMTerrainSource({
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
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }), {
        imageryLevelOffset: 1
    });
    await mapView.setElevationSource(terrain);
    // Re-apply the pose: the constructor's lookAt ran before the elevation source existed,
    // which changes the terrain-relative camera distance (the fx-shadow-stress lesson).
    // Distance (not zoomLevel): zoom resolves against live terrain and can park the camera
    // hundreds of kilometres up once the elevation source lands.
    mapView.lookAt({
        target: { lat: SITE.lat, lng: SITE.lng },
        distance: 900,
        tilt: 55,
        heading: 24
    });

    // Park the anchor ON the resolved terrain: poll the elevation provider until the site
    // height is available (a miss coerces to 0, which would sink the ground plane).
    let siteHeight = 0;
    const elevationProvider = mapView.elevationProvider;
    // Level 13 resolves first (coarser tiles arrive before the level-15 ones); 30 s budget.
    for (let i = 0; i < 300 && elevationProvider !== undefined; ++i) {
        const probe = elevationProvider.getHeight(
            new GeoCoordinates(SITE.lat, SITE.lng),
            13
        );
        if (probe !== undefined && probe > 10) {
            siteHeight = probe;
            break;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
    }

    // The VSM system hooks the engine's composing layer; enabling it also enables the T2a
    // depth pre-pass it consumes. The first updated frame attaches the ported shadow node to
    // the atmosphere sun once pages are allocated (the view gates the attach itself).
    const mrm = mapView.mapRenderingManager;
    mrm.virtualShadowMapOptions = {
        cvarOverrides: {
            "r.Shadow.Virtual.MaxPhysicalPages": 2048,
            "r.Shadow.Virtual.Clipmap.FirstLevel": 6,
            "r.Shadow.Virtual.Clipmap.LastLevel": 22
        }
    };
    mrm.setVirtualShadowMaps(START_VSM);

    // Blocks standing ON the terrain: each block queries its own DEM height (the site is on
    // a hillside — a single anchor altitude would bury or float most of them), and the
    // terrain itself is the ground their shadows fall on.
    const blockMaterialA = new MeshStandardNodeMaterial();
    blockMaterialA.colorNode = color(0xd86840);
    const blockMaterialB = new MeshStandardNodeMaterial();
    blockMaterialB.colorNode = color(0x4a7ab0);
    const groundHeight = (lat: number, lng: number): number => {
        if (elevationProvider !== undefined) {
            const probe = elevationProvider.getHeight(new GeoCoordinates(lat, lng), 15);
            const fine = elevationProvider.getHeight(new GeoCoordinates(lat, lng), 13);
            if (fine !== undefined && fine > 0) return fine;
            return probe;
        }
        return siteHeight;
    };
    for (let i = 0; i < BUILDINGS; ++i) {
        const seed = (i * 1103515245 + 12345) >>> 0;
        const eastM = ((seed >>> 8) % 360) - 180;
        const northM = 40 + ((seed >>> 16) % 260); // 40..300 m north of the site
        const size = 14 + ((seed >>> 24) % 26);
        const height = size * (1.3 + ((seed >>> 4) % 100) / 100);
        const lat = SITE.lat + northM / 111000;
        const lng = SITE.lng + eastM / (111000 * Math.cos((SITE.lat * Math.PI) / 180));
        const mesh = new Mesh(
            new BoxGeometry(size, height, size),
            i % 2 ? blockMaterialA : blockMaterialB
        );
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.position.y = height / 2 + 100; // FLOAT TEST
        const blockAnchor = mesh as never as import("@flywave/flywave.gl").MapAnchor;
        blockAnchor.anchor = new GeoCoordinates(lat, lng, groundHeight(lat, lng));
        mapView.mapAnchors.add(blockAnchor);
    }

    const bar = document.createElement("div");
    bar.style.cssText = "position:fixed;bottom:8px;left:8px;z-index:10;display:flex;gap:8px";
    document.body.appendChild(bar);
    let vsmEnabled = START_VSM;
    const vsmButton = document.createElement("button");
    vsmButton.textContent = vsmEnabled ? "VSM: ON" : "VSM: OFF";
    vsmButton.style.cssText = "font:13px monospace;padding:6px 12px;cursor:pointer";
    vsmButton.addEventListener("click", () => {
        vsmEnabled = !vsmEnabled;
        mrm.setVirtualShadowMaps(vsmEnabled);
        vsmButton.textContent = vsmEnabled ? "VSM: ON" : "VSM: OFF";
    });
    bar.appendChild(vsmButton);

    let lastTime = performance.now();
    let frames = 0;
    let fps = 0;
    const tick = (): void => {
        const now = performance.now();
        if (now - lastTime >= 500) {
            fps = Math.round((frames * 1000) / (now - lastTime));
            frames = 0;
            lastTime = now;
        }
        frames++;
        const view = mrm.getVirtualShadowMapSystem();
        const counters =
            view !== undefined
                ? `renders ${view.pageDepthRenderCount}  skips ${view.pageDepthSkipCount}` +
                  `  pages ${view.lastPageDepthRenderedPages}` +
                  `\nhzb builds ${view.hzbBuildCount}  hzb culled ${view.hzbOccludedCount}` +
                  `  updates ${view.updateCount}`
                : "vsm system: none";
        hud.textContent =
            `Virtual Shadow Maps (UE 5.8.4 port)  ${fps} fps\n` +
            `vsm ${vsmEnabled ? "ON (SMRT + HZB)" : "OFF (cascaded)"}  ` +
            `${BUILDINGS} blocks  site ${Math.round(siteHeight)} m\n${counters}`;
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);

    (window as unknown as Record<string, unknown>).__vsmDemo = { mapView, mrm };
}

main().catch((error: unknown) => {
    banner(`initialization failed: ${String(error)}`);
});
window.addEventListener("error", event => {
    banner(`error: ${event.message}`);
});
