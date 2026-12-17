/* Copyright (C) 2025 flywave.gl contributors */

import * as THREE from "three/webgpu";

import { type IRailTrackFeature } from "./tracks";

/**
 * The yard's tracks as plain geometry, in the anchor's local ENU frame
 * (x = east, y = north, z = up, metres). Reproduces the 货场孪生 story's
 * procedural rail primitive — ballast ribbon, two rail heads, instanced
 * sleepers — which is what makes the content thin enough to expose an
 * upscaler's sub-pixel handling: at the story's 260 m / 45° view a 75 mm rail
 * head is a fraction of a display pixel, and the 0.6 m sleeper pitch is about
 * one pixel on and three off.
 */

/** WGS84 equatorial radius: the local tangent-plane conversion below. */
const EARTH_RADIUS = 6378137;

/** Sleeper pitch along the track (metres). */
const SLEEPER_PITCH = 0.6;
/** Ballast shoulder width (metres). */
const BALLAST_WIDTH = 3.6;
/** Rail head width / height (metres); gauge comes from the feature. The head is
 * drawn slightly wider than the real 75 mm so the two rails read at the
 * story's 260 m view instead of dissolving into the sleepers. */
const RAIL_WIDTH = 0.14;
const RAIL_HEIGHT = 0.12;
/** Sleeper dimensions (metres): length across, width along, height. */
const SLEEPER_LENGTH = 2.5;
const SLEEPER_WIDTH = 0.26;
const SLEEPER_HEIGHT = 0.19;

/** A track polyline in local ENU metres. */
type LocalPolyline = Array<[number, number]>;

/** Projects a WGS84 lng/lat onto the local tangent plane at `origin`. */
function toLocal(lng: number, lat: number, origin: { lng: number; lat: number }): [number, number] {
    const rad = Math.PI / 180;
    const east = (lng - origin.lng) * rad * EARTH_RADIUS * Math.cos(origin.lat * rad);
    const north = (lat - origin.lat) * rad * EARTH_RADIUS;
    return [east, north];
}

/** Appends one horizontal ribbon segment (two triangles) around a segment. */
function pushRibbonSegment(
    positions: number[],
    indices: number[],
    a: [number, number],
    b: [number, number],
    halfWidth: number,
    z: number
): void {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) {
        return;
    }
    // Left normal of the segment direction, scaled to the ribbon's half width.
    const nx = (-dy / len) * halfWidth;
    const ny = (dx / len) * halfWidth;
    const base = positions.length / 3;
    positions.push(
        a[0] + nx,
        a[1] + ny,
        z,
        a[0] - nx,
        a[1] - ny,
        z,
        b[0] - nx,
        b[1] - ny,
        z,
        b[0] + nx,
        b[1] + ny,
        z
    );
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

/** Builds one watertight geometry out of every segment of every track. */
function buildRibbons(
    tracks: ReadonlyArray<LocalPolyline>,
    halfWidth: number,
    z: number
): THREE.BufferGeometry {
    const positions: number[] = [];
    const indices: number[] = [];
    for (const track of tracks) {
        for (let i = 0; i + 1 < track.length; i++) {
            pushRibbonSegment(positions, indices, track[i], track[i + 1], halfWidth, z);
        }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    return geometry;
}

/**
 * The rails: two ribbons per track, offset by half the gauge. Kept as flat
 * ribbons rather than boxes — the visible part is the head, and a thin box's
 * side faces only add z-fighting at this scale.
 */
function buildRails(tracks: ReadonlyArray<LocalPolyline>, gaugeM: number): THREE.BufferGeometry {
    const positions: number[] = [];
    const indices: number[] = [];
    for (const track of tracks) {
        for (let i = 0; i + 1 < track.length; i++) {
            const a = track[i];
            const b = track[i + 1];
            const dx = b[0] - a[0];
            const dy = b[1] - a[1];
            const len = Math.hypot(dx, dy);
            if (len < 1e-6) {
                continue;
            }
            const nx = (-dy / len) * (gaugeM / 2);
            const ny = (dx / len) * (gaugeM / 2);
            const z = SLEEPER_HEIGHT + RAIL_HEIGHT;
            pushRibbonSegment(
                positions,
                indices,
                [a[0] + nx, a[1] + ny],
                [b[0] + nx, b[1] + ny],
                RAIL_WIDTH / 2,
                z
            );
            pushRibbonSegment(
                positions,
                indices,
                [a[0] - nx, a[1] - ny],
                [b[0] - nx, b[1] - ny],
                RAIL_WIDTH / 2,
                z
            );
        }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    return geometry;
}

/** One sleeper placement: centre in ENU and the track heading at that point. */
interface ISleeperPlacement {
    x: number;
    y: number;
    /** Track direction angle in the ENU plane, radians from east. */
    heading: number;
}

/** Walks each track at {@link SLEEPER_PITCH} and collects sleeper placements. */
function collectSleepers(tracks: ReadonlyArray<LocalPolyline>): ISleeperPlacement[] {
    const out: ISleeperPlacement[] = [];
    for (const track of tracks) {
        let carry = 0; // distance walked since the last sleeper
        for (let i = 0; i + 1 < track.length; i++) {
            const a = track[i];
            const b = track[i + 1];
            const dx = b[0] - a[0];
            const dy = b[1] - a[1];
            const len = Math.hypot(dx, dy);
            if (len < 1e-6) {
                continue;
            }
            const ux = dx / len;
            const uy = dy / len;
            const heading = Math.atan2(dy, dx);
            let t = SLEEPER_PITCH - carry;
            while (t <= len) {
                out.push({ x: a[0] + ux * t, y: a[1] + uy * t, heading });
                t += SLEEPER_PITCH;
            }
            carry = (carry + len) % SLEEPER_PITCH;
        }
    }
    return out;
}

/**
 * Builds the whole track scene: ballast, sleepers (one InstancedMesh), rails.
 * The group's local frame is the anchor's ENU frame, so it can be dropped into
 * a `MapAnchor` without further rotation.
 */
export function buildRailwayScene(
    features: ReadonlyArray<IRailTrackFeature>,
    origin: { lng: number; lat: number }
): THREE.Group {
    const tracks: LocalPolyline[] = features.map(feature =>
        feature.geometry.coordinates.map(([lng, lat]) => toLocal(lng, lat, origin))
    );
    const gauge = features[0]?.properties.gaugeM ?? 1.435;

    const group = new THREE.Group();
    group.name = "railway";

    const ballast = new THREE.Mesh(
        buildRibbons(tracks, BALLAST_WIDTH / 2, 0.02),
        new THREE.MeshStandardMaterial({ color: "#2b251f", roughness: 0.97, metalness: 0 })
    );
    ballast.name = "ballast";
    group.add(ballast);

    const placements = collectSleepers(tracks);
    const sleepers = new THREE.InstancedMesh(
        new THREE.BoxGeometry(SLEEPER_LENGTH, SLEEPER_WIDTH, SLEEPER_HEIGHT),
        new THREE.MeshStandardMaterial({ color: "#6e6050", roughness: 0.92, metalness: 0 }),
        placements.length
    );
    sleepers.name = "sleepers";
    const matrix = new THREE.Matrix4();
    const cross = new THREE.Vector3();
    const along = new THREE.Vector3();
    const up = new THREE.Vector3(0, 0, 1);
    for (let i = 0; i < placements.length; i++) {
        const { x, y, heading } = placements[i];
        cross.set(-Math.sin(heading), Math.cos(heading), 0); // across the track
        along.set(Math.cos(heading), Math.sin(heading), 0); // along the track
        // Local x (sleeper length) → cross, local y (width) → along, z → up.
        matrix.makeBasis(cross, along, up);
        matrix.setPosition(x, y, SLEEPER_HEIGHT / 2);
        sleepers.setMatrixAt(i, matrix);
    }
    sleepers.instanceMatrix.needsUpdate = true;
    group.add(sleepers);

    const rails = new THREE.Mesh(
        buildRails(tracks, gauge),
        new THREE.MeshStandardMaterial({ color: "#d9c9b1", roughness: 0.55, metalness: 0 })
    );
    rails.name = "rails";
    group.add(rails);

    return group;
}
