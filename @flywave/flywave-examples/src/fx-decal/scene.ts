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

import { GeoCoordinates, type MapAnchor, type MapView } from "@flywave/flywave.gl";
import {
    BoxGeometry,
    Color,
    Group,
    Matrix4,
    Mesh,
    MeshStandardNodeMaterial,
    Vector3
} from "three/webgpu";

/** Bench site (Shandong, China; the post-effects bench area). */
export const CENTER = { lat: 36.4902, lng: 118.1742 };

/** Default camera: the plaza's top center from the south, close enough to read the decals (`distance` — not `zoomLevel` — so the framing does not depend on the viewport height). */
export const DEFAULT_VIEW = { distance: 640, tilt: 50, heading: 15 };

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
export function plazaGeo(mapView: MapView, x: number, y: number, altitude = PLATEAU_ALT): GeoCoordinates {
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

/**
 * Decal texture: light stone base, orange hazard stripes over the WHOLE
 * square (45°), a dark border, a north-pointing arrow badge in the center and
 * a labeled corner tag. The arrow points at the texture's top edge — north at
 * `yaw = 0` — which makes a decal's orientation readable at a glance.
 *
 * Stripes: rotated +45°, a band through (d, 0) is the line `x + y = d`, so
 * `d` has to sweep the full 0..512 range of the square's anti-diagonal.
 * (Sweeping 0..256 only paints the top-left triangle.)
 */
export function makeDecalTexture(label = "A"): string {
    const size = 256;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#ece6da";
    g.fillRect(0, 0, size, size);

    g.fillStyle = "#f0862a";
    for (let d = -17; d <= size * 2; d += 64) {
        g.save();
        g.translate(d, 0);
        g.rotate(Math.PI / 4);
        g.fillRect(0, -size * 2, 24, size * 4);
        g.restore();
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
