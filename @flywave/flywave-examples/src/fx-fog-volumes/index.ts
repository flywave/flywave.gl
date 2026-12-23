/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Declarative fog volumes (P3) — the flywave counterpart of Unreal Engine's
 * MD_Volume mesh voxelization (`VoxelizeFogVolumePrimitives`). The concave park
 * polygon has an inverted density mask, bounded by a declared altitude band:
 * a 70 m ground-hugging fog blanket outside a 150 m clear park column. A sphere
 * and an oriented box show the two built-in shape masks.
 *
 * UE expresses this as a large Volume-domain box plus material masks
 * (`Extinction = density * (1 - insideMask)` times a height mask). Here the
 * masks are theme data: the CPU projects vertices into camera-relative ENU
 * metres and the froxel kernel evaluates every shape at each froxel.
 *
 * `window.__fv` exposes the MapView for froxel read-back; GUI toggles are
 * mirrored into `theme.atmosphere.fogVolumes`.
 */

import {
    type FeatureCollection,
    type FogVolumeConfig,
    type GeoCoordinatesLike,
    type MapView,
    type Theme,
    type VolumetricFogConfig,
    ArcGISTileProvider,
    GeoJsonDataProvider,
    GeoJsonDataSource
} from "@flywave/flywave.gl";

import {
    applyPanelStyle,
    createExampleGui,
    createExampleMap,
    demoTerrain,
    logExampleInfo
} from "../common";

/**
 * Site: Qingpu plain west of Shanghai. ArcGIS DEM probe at 121.30E/31.15N
 * returns 4.96 m and varies by <0.05 m over a 1 km grid (level 13), so the
 * ground is effectively flat and well inside the DEM source coverage.
 */
const CENTER = { longitude: 121.3, latitude: 31.15 };
const GROUND = 5;
const FOG_TOP = GROUND + 70;
const COLUMN_TOP = GROUND + 150;
const SUN_HOUR = 15.5;

/**
 * Concave 8-vertex park ring (two inward notches), ~630 m east-west by
 * ~470 m north-south. Farthest vertex is 426 m from the centroid, hence the
 * 450 m bounding sphere leaves a thin fog ring around the park.
 */
const PARK_RING: GeoCoordinatesLike[] = [
    { longitude: 121.2966, latitude: 31.1480 },
    { longitude: 121.3032, latitude: 31.1479 },
    { longitude: 121.3034, latitude: 31.1504 },
    { longitude: 121.3008, latitude: 31.1505 },
    { longitude: 121.3009, latitude: 31.1521 },
    { longitude: 121.2967, latitude: 31.1520 },
    { longitude: 121.2965, latitude: 31.1503 },
    { longitude: 121.2986, latitude: 31.1502 }
];
/** East-boundary target for the ground-level "inside" camera. */
const EAST_EDGE = { longitude: 121.3033, latitude: 31.1504, altitude: GROUND };

/** Sphere and box sit outside the inverted park shell so each shape reads alone. */
const SPHERE_CENTER = { longitude: 121.311, latitude: 31.152, altitude: GROUND + 45 };
const BOX_CENTER = { longitude: 121.289, latitude: 31.148, altitude: GROUND + 45 };

interface FogState {
    enabled: boolean;
    distance: number;
    gridPixelSize: number;
    extinction: number;
    invert: boolean;
    park: boolean;
    sphere: boolean;
    box: boolean;
    showOutline: boolean;
}

const DEFAULTS: FogState = {
    enabled: true,
    // 1200 m covers the 450 m shell plus both demo shapes. UE has no distance
    // cap (p3-04 §3); this engine clamps gridSizeZ to [8,256], so 128 (UE Cine).
    distance: 1200,
    gridPixelSize: 16,
    // 0.04/m makes the ~60 m of fog outside the boundary effectively opaque:
    // a fog wall with a top edge at 70 m, under a visible sky.
    extinction: 0.04,
    invert: true,
    park: true,
    sphere: true,
    box: true,
    showOutline: true
};

function volumes(state: FogState): FogVolumeConfig[] {
    const out: FogVolumeConfig[] = [];
    if (state.park) {
        out.push({
            shape: {
                type: "polygon",
                coordinates: PARK_RING,
                // Clear park column: ground-1 .. ground+150 m.
                minAltitude: GROUND - 1,
                maxAltitude: COLUMN_TOP,
                // Inverted shapes need an explicit outer bound; 450 m is just
                // outside the farthest vertex (426 m), leaving a thin fog ring.
                boundsRadius: 450
            },
            // Declarative height mask (UE Volume-material idiom): the fog is a
            // 70 m ground blanket, not a column reaching the sky.
            fogMinAltitude: GROUND,
            fogMaxAltitude: FOG_TOP,
            invert: state.invert,
            extinction: state.extinction,
            albedo: "#d8e2f0"
        });
    }
    if (state.sphere) {
        out.push({
            shape: { type: "sphere", center: SPHERE_CENTER, radius: 60 },
            extinction: 0.03,
            albedo: "#ffd2a6"
        });
    }
    if (state.box) {
        out.push({
            shape: {
                type: "box",
                center: BOX_CENTER,
                size: { x: 200, y: 140, z: 70 },
                heading: 30
            },
            extinction: 0.025,
            albedo: "#c9f0d2"
        });
    }
    return out;
}

function vfogConfig(state: FogState): VolumetricFogConfig {
    return {
        enabled: state.enabled,
        distance: state.distance,
        startDistance: 0,
        nearFadeInDistance: 0,
        gridPixelSize: state.gridPixelSize,
        gridSizeZ: 128,
        fogVolumes: true
    };
}

function buildTheme(state: FogState): Theme {
    return {
        extends: "resources/tilezen_base_globe.json",
        atmosphere: {
            enabled: true,
            sunTime: Date.UTC(new Date().getUTCFullYear(), 5, 21, 0, 0, 0, 0) +
                (SUN_HOUR - CENTER.longitude / 15) * 3_600_000,
            sunTimeTransitionDuration: 0,
            clouds: false,
            // Light global medium: the declarative blankets must dominate the
            // A/B, so the height-fog profile is much thinner than the default.
            heightFog: {
                enabled: true,
                density: 0.001,
                height: GROUND,
                falloff: 0.01,
                inscatteringColor: "#a8b8c8",
                directionalInscatteringColor: "#fff0dd",
                skyLightInfluence: 1
            },
            volumetricFog: vfogConfig(state),
            fogVolumes: volumes(state)
        },
        // `styles` is an async theme segment — declared here, never patched.
        styles: {
            geojson: [
                {
                    when: ["==", ["geometry-type"], "LineString"],
                    technique: "solid-line",
                    attr: { color: "#ffe14d", lineWidth: 3, metricUnit: "Pixel" }
                }
            ]
        },
        toneMappingMode: "agx-punchy",
        toneMappingExposure: 1
    };
}

/** GeoJSON line just above the fog blanket top, visible from all three cameras. */
function outlineCollection(): FeatureCollection {
    const ring = [...PARK_RING, PARK_RING[0]].map(p => [p.longitude, p.latitude, FOG_TOP + 5]);
    return {
        type: "FeatureCollection",
        features: [
            {
                type: "Feature",
                geometry: { type: "LineString", coordinates: ring },
                properties: { name: "park boundary" }
            }
        ]
    };
}

let outlineSource: GeoJsonDataSource | null = null;

async function setOutline(mapView: MapView, visible: boolean): Promise<void> {
    if (visible) {
        if (outlineSource == null) {
            outlineSource = new GeoJsonDataSource({
                name: "fog-park-outline",
                dataProvider: new GeoJsonDataProvider("fog-park-outline", outlineCollection())
            });
            await mapView.addDataSource(outlineSource);
        }
    } else if (outlineSource != null) {
        await mapView.removeDataSource(outlineSource);
        outlineSource = null;
    }
}

function setupViews(gui: ReturnType<typeof createExampleGui>, mapView: MapView): void {
    // harp.gl tilt is measured from nadir: ~80 deg is near-horizontal.
    const views = {
        // Camera in the park, ~25 m above ground and ~150 m inside the east
        // boundary, looking outward: clear near ground, fog wall beyond it.
        inside: (): void => {
            mapView.lookAt({
                target: EAST_EDGE,
                distance: 144,
                tilt: 80,
                heading: 90
            });
        },
        // Default: ~900 m outside, ~180 m above ground, looking down at the
        // clear polygon surrounded by the fog blanket.
        outside: (): void => {
            mapView.lookAt({
                target: { longitude: CENTER.longitude, latitude: CENTER.latitude, altitude: GROUND },
                distance: 920,
                tilt: 79,
                heading: 90
            });
        },
        // 700 m oblique aerial: the hole in the blanket is unmistakable.
        aerial: (): void => {
            mapView.lookAt({
                target: { longitude: CENTER.longitude, latitude: CENTER.latitude, altitude: GROUND },
                distance: 700,
                tilt: 50,
                heading: 30
            });
        }
    };
    const viewFolder = gui.addFolder("camera");
    viewFolder.add(views, "inside").name("1. inside park -> boundary");
    viewFolder.add(views, "outside").name("2. outside -> park island");
    viewFolder.add(views, "aerial").name("3. oblique aerial");
    viewFolder.open();
    // Page opens on the customer-facing outside view.
    views.outside();
}

function setupGui(mapView: MapView, state: FogState): void {
    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);
    const patch = (): void => {
        mapView.patchTheme({
            atmosphere: { volumetricFog: vfogConfig(state), fogVolumes: volumes(state) }
        });
        mapView.update();
    };
    const fog = gui.addFolder("fog volumes");
    fog.add(state, "enabled").name("volumetric fog").onChange(patch);
    fog.add(state, "extinction", 0, 0.1, 0.001).name("extinction (1/m)").onChange(patch);
    fog.add(state, "invert").name("park outside is fog").onChange(patch);
    fog.add(state, "distance", 100, 2000, 50).name("froxel distance (m)").onChange(patch);
    fog.add(state, "gridPixelSize", [16, 8]).name("grid pixel size").onChange(patch);
    fog.open();

    const shapes = gui.addFolder("shapes");
    shapes.add(state, "park").name("inverted park polygon").onChange(patch);
    shapes.add(state, "sphere").name("sphere").onChange(patch);
    shapes.add(state, "box").name("oriented box").onChange(patch);
    shapes.add(state, "showOutline").name("show polygon outline").onChange(value => {
        void setOutline(mapView, value === true);
    });
    shapes.open();
    setupViews(gui, mapView);
}

/** Footer: the UE equivalence in one line (Volume domain box + mask material). */
function addFooter(): void {
    const footer = document.createElement("div");
    Object.assign(footer.style, {
        position: "absolute",
        left: "230px",
        bottom: "16px",
        maxWidth: "720px",
        padding: "6px 10px",
        color: "#e8f0ff",
        background: "rgba(12,20,36,0.72)",
        font: "12px/1.5 sans-serif",
        pointerEvents: "none",
        zIndex: "101"
    } as CSSStyleDeclaration);
    footer.textContent =
        "UE equivalent: a Volume-domain box + material masks (Extinction = density × " +
        "(1 - insideMask) × heightMask); here the masks are theme polygons, not a material graph.";
    document.body.appendChild(footer);
}

async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const state: FogState = { ...DEFAULTS };
    const { mapView } = await createExampleMap(canvas, {
        enableShadows: true,
        minCameraHeight: 5,
        themeObject: buildTheme(state)
    });
    Object.assign(window, { __fv: mapView });
    logExampleInfo("fx-fog-volumes", mapView);

    const terrain = demoTerrain();
    mapView.setElevationSource(terrain);
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }));
    await mapView.getTheme();
    await setOutline(mapView, state.showOutline);
    setupGui(mapView, state);
    addFooter();
    mapView.update();
}

void main().catch(error => {
    console.error("fx-fog-volumes failed:", error);
});
