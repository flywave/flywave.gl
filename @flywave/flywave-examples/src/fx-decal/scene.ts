/* Copyright (C) 2025 flywave.gl contributors */

/**
 * The fx-decal bench, shared by the demo page and its in-page tests.
 *
 * Geometry is authored in PLAZA-LOCAL meters: x = east, y = north, z = up,
 * origin at the center of the plaza's top surface. That is the same frame
 * `MapView.addDecal` builds for every decal, so plaza coordinates and a
 * decal's `yaw` agree directly (yaw 0 = the texture's top edge points along
 * plaza +y = north).
 */

import { type IDecalDef, GeoCoordinates, type MapAnchor, type MapView } from "@flywave/flywave.gl";
import {
    BoxGeometry,
    Color,
    Group,
    Matrix4,
    Mesh,
    MeshStandardNodeMaterial,
    Vector2,
    Vector3
} from "three/webgpu";

/** Bench site (Shandong, China; the post-effects bench area). */
export const CENTER = { lat: 36.4902, lng: 118.1742 };

/**
 * Altitude of the plaza's top surface (m). The terrain under the footprint
 * spans roughly 320–480 m, so the plaza is a mesa: its top clears the whole
 * footprint and its walls run down past the lowest ground.
 */
export const PLATEAU_ALT = 500;

/** Plaza half-extent along east and north (m). */
export const PLAZA_HALF = 210;

/** Plaza thickness (m) — reaches below the lowest terrain in the footprint. */
export const PLAZA_DEPTH = 220;

/** One occluder of the pillar ring, in plaza-local meters. */
export interface IPillar {
    x: number;
    y: number;
    /** Half-extent of the square footprint (m). */
    half: number;
    height: number;
    color: number;
}

/**
 * The pillar ring: four pillars stand along the plaza's north and east rim
 * (depth cues behind the decals), one stands south of decal C — from the
 * default camera it covers the middle of that decal.
 */
export const PILLARS: readonly IPillar[] = [
    { x: -126, y: -110, half: 20, height: 120, color: 0x8e99a4 },
    { x: 150, y: -40, half: 20, height: 90, color: 0xb3a894 },
    { x: 120, y: 110, half: 20, height: 130, color: 0x8e99a4 },
    { x: 0, y: 150, half: 20, height: 100, color: 0xb3a894 },
    { x: -120, y: 110, half: 20, height: 150, color: 0x8e99a4 }
];

/**
 * The terrain decals: square footprints on the natural ground around the
 * mesa, in plaza-local meters. D straddles the gully east of the mesa (about
 * 120 m of relief under one decal), E lies on the slope west of it.
 */
export interface ITerrainDecalSpec {
    label: string;
    x: number;
    y: number;
    /** Half-extent of the square footprint (m). */
    half: number;
    tint: number;
}

export const TERRAIN_DECALS: readonly ITerrainDecalSpec[] = [
    { label: "D", x: 430, y: -60, half: 150, tint: 0xffffff },
    { label: "E", x: -360, y: 40, half: 100, tint: 0x9fe0ff }
];

/** The plaza frame in the world frame (origin = plaza top center). */
export interface IPlazaFrame {
    origin: Vector3;
    east: Vector3;
    north: Vector3;
    up: Vector3;
}

/**
 * East/north/up basis at the plaza, built exactly like `MapView.addDecal`
 * builds a decal's frame (up = surface normal, east = pole axis × up,
 * north = up × east).
 */
export function plazaFrame(mapView: MapView): IPlazaFrame {
    // Without a result vector projectPoint answers a plain Vector3Like.
    const origin = mapView.projection.projectPoint(
        new GeoCoordinates(CENTER.lat, CENTER.lng, PLATEAU_ALT),
        new Vector3()
    );
    const up = origin.clone().normalize();
    const east = new Vector3(0, 0, 1).cross(up).normalize();
    const north = new Vector3().crossVectors(up, east);
    return { origin, east, north, up };
}

/** Plaza-local meters → geographic position (altitude defaults to the plaza top). */
export function plazaGeo(
    mapView: MapView,
    x: number,
    y: number,
    altitude = PLATEAU_ALT
): GeoCoordinates {
    const { origin, east, north, up } = plazaFrame(mapView);
    const world = origin
        .clone()
        .addScaledVector(east, x)
        .addScaledVector(north, y)
        .addScaledVector(up, altitude - PLATEAU_ALT);
    const geo = mapView.projection.unprojectPoint({ x: world.x, y: world.y, z: world.z });
    return new GeoCoordinates(geo.latitude, geo.longitude, altitude);
}

/**
 * Mesa + pillar ring. `MapAnchors` only re-positions an object every frame
 * (projected anchor − camera position): it never rotates one, and on the
 * globe the world frame is Earth-centered — no axis is "up". So the whole
 * scene hangs off ONE anchored group carrying the plaza frame (local +z =
 * radial zenith), with every mesh a child placed in plaza-local meters.
 * Anchoring the meshes themselves would leave them axis-aligned to the world
 * frame (a "horizontal" slab tilted by the site latitude, seen edge-on) and
 * `MapAnchors.update` would overwrite any `position` set on them.
 */
export function addScene(mapView: MapView): MapAnchor<Group> {
    const group: MapAnchor<Group> = new Group();
    group.name = "fx-decal-plaza";
    const { east, north, up } = plazaFrame(mapView);
    group.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(east, north, up));
    group.anchor = new GeoCoordinates(CENTER.lat, CENTER.lng, PLATEAU_ALT);
    mapView.mapAnchors.add(group);

    const lit = (color: number): MeshStandardNodeMaterial =>
        new MeshStandardNodeMaterial({ color: new Color(color), roughness: 1, metalness: 0 });

    // Mesa: BoxGeometry's material groups are +x, -x, +y, -y, +z, -z — only
    // the +z face (the plaza top) gets the light stone, every wall the dark one.
    const side = lit(0x9c9487);
    const mesa = new Mesh(new BoxGeometry(PLAZA_HALF * 2, PLAZA_HALF * 2, PLAZA_DEPTH), [
        side,
        side,
        side,
        side,
        lit(0xe4dfd4),
        side
    ]);
    mesa.position.setZ(-PLAZA_DEPTH / 2);
    group.add(mesa);

    for (const pillar of PILLARS) {
        const mesh = new Mesh(
            new BoxGeometry(pillar.half * 2, pillar.half * 2, pillar.height),
            lit(pillar.color)
        );
        mesh.position.set(pillar.x, pillar.y, pillar.height / 2);
        group.add(mesh);
    }
    return group;
}

/** Decal pattern: hazard stripes (the plaza decals) or a checkerboard (the terrain decals — draping over relief is easiest to read on a grid). */
export type DecalPattern = "stripes" | "checker";

/**
 * Decal texture: light stone base, a pattern over the WHOLE square, a dark
 * border, a north-pointing arrow badge in the center and a labeled corner
 * tag. The arrow points at the texture's top edge — north at `yaw = 0` —
 * which makes a decal's orientation readable at a glance.
 *
 * Stripes: rotated +45°, a band through (d, 0) is the line `x + y = d`, so
 * `d` has to sweep the full 0..512 range of the square's anti-diagonal.
 * (Sweeping 0..256 only paints the top-left triangle.)
 */
export function makeDecalTexture(label = "A", pattern: DecalPattern = "stripes"): string {
    const size = 256;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#ece6da";
    g.fillRect(0, 0, size, size);

    g.fillStyle = "#f0862a";
    if (pattern === "stripes") {
        for (let d = -17; d <= size * 2; d += 64) {
            g.save();
            g.translate(d, 0);
            g.rotate(Math.PI / 4);
            g.fillRect(0, -size * 2, 24, size * 4);
            g.restore();
        }
    } else {
        const cell = size / 8;
        for (let j = 0; j < 8; j++) {
            for (let i = 0; i < 8; i++) {
                if ((i + j) % 2 === 1) {
                    g.fillRect(i * cell, j * cell, cell, cell);
                }
            }
        }
    }

    g.strokeStyle = "#1c1c1c";
    g.lineWidth = 12;
    g.strokeRect(6, 6, size - 12, size - 12);

    // Center badge: north arrow.
    g.fillStyle = "#1c1c1c";
    g.beginPath();
    g.arc(size / 2, size / 2, 54, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = "#ffffff";
    g.beginPath();
    g.moveTo(size / 2, size / 2 - 34);
    g.lineTo(size / 2 - 26, size / 2 + 6);
    g.lineTo(size / 2 + 26, size / 2 + 6);
    g.closePath();
    g.fill();
    g.fillRect(size / 2 - 9, size / 2 + 6, 18, 30);

    // Corner tag (top-left).
    g.fillStyle = "#1c1c1c";
    g.fillRect(12, 12, 58, 58);
    g.fillStyle = "#ffffff";
    g.font = "bold 40px monospace";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(label, 41, 43);
    return canvas.toDataURL("image/png");
}

/** Edge samples per side of the footprint's height grid. */
const RELIEF_SAMPLES = 8;

/**
 * UE's box fade keeps the full decal weight only inside this fraction of the
 * box depth (DeferredDecal.usf:185 `saturate(4 - 4·|os.x|)`), fading out over
 * the outer quarter toward both caps.
 */
const BOX_FULL_WEIGHT = 0.75;

/** Extra box depth (m) beyond the sampled relief: the rendered mesh's LOD may differ from the elevation provider's tile. */
const BOX_MARGIN = 10;

/** Terrain relief under a square footprint. */
export interface IRelief {
    min: number;
    max: number;
}

/**
 * Min/max terrain height under a square footprint (plaza-local), sampled on a
 * 9×9 grid through the elevation provider — the numbers a terrain decal's box
 * has to hold. `null` while the footprint's elevation data is not loaded: the
 * provider answers 0 for a missing tile, and the bench sits ~300 m above sea
 * level, so a non-positive sample means "no data yet".
 */
export function terrainRelief(
    mapView: MapView,
    x: number,
    y: number,
    half: number
): IRelief | null {
    const provider = mapView.elevationProvider;
    if (provider === undefined) {
        return null;
    }
    let min = Infinity;
    let max = -Infinity;
    for (let j = 0; j <= RELIEF_SAMPLES; j++) {
        for (let i = 0; i <= RELIEF_SAMPLES; i++) {
            const geo = plazaGeo(
                mapView,
                x - half + (2 * half * i) / RELIEF_SAMPLES,
                y - half + (2 * half * j) / RELIEF_SAMPLES
            );
            const height = provider.getHeight(geo);
            if (!(height > 0)) {
                return null;
            }
            min = Math.min(min, height);
            max = Math.max(max, height);
        }
    }
    return { min, max };
}

/** Box half-depth that holds a relief inside the box's full-weight zone, plus the mesh-LOD margin. */
const boxDepth = (relief: IRelief): number =>
    (relief.max - relief.min) / 2 / BOX_FULL_WEIGHT + BOX_MARGIN;

/**
 * The box a terrain decal needs for a relief: centered on the terrain's mid
 * height, deep enough to hold the whole relief.
 */
export function terrainBox(
    relief: IRelief,
    half: number
): { altitude: number; size: [number, number, number] } {
    return { altitude: (relief.min + relief.max) / 2, size: [boxDepth(relief), half, half] };
}

/**
 * A decal on the natural terrain under `spec`'s footprint, with the box the
 * terrain calls for. `null` until the footprint's elevation data is loaded.
 */
export function terrainDecal(
    mapView: MapView,
    spec: ITerrainDecalSpec,
    texture: string
): IDecalDef | null {
    const relief = terrainRelief(mapView, spec.x, spec.y, spec.half);
    if (relief === null) {
        return null;
    }
    const box = terrainBox(relief, spec.half);
    return {
        position: plazaGeo(mapView, spec.x, spec.y, box.altitude),
        yaw: 0,
        size: box.size,
        texture,
        tint: spec.tint,
        opacity: 1,
        emissive: 0,
        fadeStart: 3000,
        fadeEnd: 8000
    };
}

/**
 * Whether a terrain decal's box still holds a relief. Elevation data refines
 * as tiles stream in (and with the camera's zoom), so the box has to be
 * re-derived whenever the ground outgrows it.
 */
export function terrainDecalHolds(def: IDecalDef, relief: IRelief): boolean {
    const mid = def.position.altitude ?? 0;
    const fullWeight = def.size[0] * BOX_FULL_WEIGHT;
    return relief.min >= mid - fullWeight && relief.max <= mid + fullWeight;
}

/** A camera view of the bench. `target` is in plaza-local meters. */
export interface IView {
    target: { x: number; y: number; altitude: number };
    tilt: number;
    heading: number;
    /** Fixed camera distance to the target (m). */
    distance?: number;
    /** Ground width (m) framed across the viewport width; the distance follows from the camera's FOV and the viewport's aspect. */
    width?: number;
}

const view = (definition: IView): IView => definition;

export const VIEWS = {
    /**
     * The whole bench: the mesa with its plaza decals between the two terrain
     * decals. From the south; the target sits east of and above the bench so
     * the group lands below the top-right GUI panel. The ground width frames
     * the same span in every aspect ratio (a portrait pane gets a wider
     * horizontal field by backing off).
     */
    overview: view({ target: { x: 120, y: 0, altitude: 640 }, width: 1250, tilt: 50, heading: 8 }),
    /** The plaza decals up close. */
    plaza: view({
        target: { x: 0, y: 0, altitude: PLATEAU_ALT },
        distance: 640,
        tilt: 50,
        heading: 15
    }),
    /** Terrain decal D over the gully. */
    gully: view({
        target: { x: 430, y: -60, altitude: 440 },
        distance: 800,
        tilt: 52,
        heading: -25
    }),
    /** Terrain decal E on the west slope. */
    slope: view({ target: { x: -360, y: 40, altitude: 355 }, distance: 650, tilt: 55, heading: 25 })
};

export type ViewName = keyof typeof VIEWS;

/** Camera distance at which `width` meters of ground span the viewport width (the vertical FOV is fixed, so the horizontal one follows the aspect). */
function frameWidthDistance(mapView: MapView, width: number): number {
    const size = mapView.renderer.getDrawingBufferSize(new Vector2());
    const fov = (mapView.camera as { fov: number }).fov;
    return width / (2 * Math.tan((fov * Math.PI) / 360) * (size.x / size.y));
}

/** Move the camera to a view. */
export function applyView(mapView: MapView, view: IView): void {
    if (view.distance === undefined && view.width === undefined) {
        throw new Error("a view needs a camera distance or a framed ground width");
    }
    const target = plazaGeo(mapView, view.target.x, view.target.y, view.target.altitude);
    mapView.lookAt({
        target: {
            latitude: target.latitude,
            longitude: target.longitude,
            altitude: target.altitude
        },
        distance: view.distance ?? frameWidthDistance(mapView, view.width ?? 0),
        tilt: view.tilt,
        heading: view.heading
    });
}
