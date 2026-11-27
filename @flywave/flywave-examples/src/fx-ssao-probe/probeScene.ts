/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Single source of truth for the SSAO probe range: an ANALYTIC primitive
 * table (group-local frame, z = radial zenith) from which BOTH the rendered
 * three scene and the CPU ray-tracing ground truth (fx-ssao-verify) are
 * generated. Keeping one table guarantees the verification compares the GPU
 * result against exactly the geometry that is on screen.
 */

import {
    BoxGeometry,
    Color,
    CylinderGeometry,
    Group,
    Mesh,
    SphereGeometry,
    Vector3
} from "three/webgpu";
import {
    AoStandardMaterial,
    GeoCoordinates,
    type MapAnchor,
    type MapView
} from "@flywave/flywave.gl";

export const PROBE_CENTER = { lat: 36.4902, lng: 118.1742 };
export const PROBE_PLATEAU_ALT = 500;

export type ProbePrimitive =
    | {
          kind: "box";
          center: [number, number, number];
          half: [number, number, number];
          color: number;
      }
    | { kind: "sphere"; center: [number, number, number]; r: number; color: number }
    | {
          kind: "cylinderZ";
          center: [number, number, number];
          r: number;
          halfLen: number;
          color: number;
      };

/**
 * The four probe stations on a 700×700 slab:
 *  - sphere on plane (contact ring)
 *  - slat wall pairs with gaps 2/4/8/16/32 m (radius sweep)
 *  - 3×3 box city (base/corner occlusion)
 *  - 4-column colonnade (curved-surface self-occlusion)
 */
export const PROBE_PRIMITIVES: ProbePrimitive[] = [
    { kind: "box", center: [0, 0, 1], half: [350, 350, 1], color: 0xd8d2c8 },
    { kind: "sphere", center: [-170, 40, 30], r: 30, color: 0xe8e4dc },
    // slat walls: pairs opening along x, gaps 2/4/8/16/32 m
    ...[2, 4, 8, 16, 32].flatMap((gap, i): ProbePrimitive[] => {
        const cx = -120 + i * 60;
        return [-1, 1].map(
            (side): ProbePrimitive => ({
                kind: "box",
                center: [cx + side * (9 + gap / 2), -170, 10],
                half: [9, 1, 10],
                color: 0xece8e0
            })
        );
    }),
    // box city 3×3
    ...[0, 1, 2].flatMap((gx): ProbePrimitive[] =>
        [0, 1, 2].map((gy): ProbePrimitive => {
            const height = 35 + ((gx * 3 + gy) % 5) * 12;
            return {
                kind: "box",
                center: [-60 + gx * 60, 60 + gy * 60, height / 2],
                half: [13, 13, height / 2],
                color: 0xdcd6cc
            };
        })
    ),
    // colonnade
    ...[0, 1, 2, 3].map(
        (i): ProbePrimitive => ({
            kind: "cylinderZ",
            center: [-135 + i * 90, -60, 35],
            r: 9,
            halfLen: 35,
            color: 0xe4dfd5
        })
    )
];

/**
 * Build the anchored probe group on the map. The group's quaternion rotates
 * local +z onto the radial zenith at PROBE_CENTER (on the globe the scene
 * frame is Earth-centered — no axis is "up"); all meshes are children of
 * that one group so they share a single consistent tangent frame.
 *
 * Returns the group handle (its position/quaternion at capture time are what
 * the CPU tracer transforms rays with).
 */
export function buildProbeGroup(mapView: MapView): {
    group: MapAnchor;
    materials: AoStandardMaterial[];
} {
    const group = new Group() as unknown as MapAnchor;
    const materials: AoStandardMaterial[] = [];
    const world = new Vector3();
    mapView.projection.projectPoint(
        new GeoCoordinates(PROBE_CENTER.lat, PROBE_CENTER.lng, PROBE_PLATEAU_ALT),
        world
    );
    group.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), world.clone().normalize());
    group.anchor = new GeoCoordinates(PROBE_CENTER.lat, PROBE_CENTER.lng, PROBE_PLATEAU_ALT);
    mapView.mapAnchors.add(group);

    for (const prim of PROBE_PRIMITIVES) {
        let geometry: BoxGeometry | SphereGeometry | CylinderGeometry;
        let position: [number, number, number];
        if (prim.kind === "box") {
            geometry = new BoxGeometry(prim.half[0] * 2, prim.half[1] * 2, prim.half[2] * 2);
            position = prim.center;
        } else if (prim.kind === "sphere") {
            geometry = new SphereGeometry(prim.r, 48, 32);
            position = prim.center;
        } else {
            // three cylinders are y-axis; the group frame is z-up.
            geometry = new CylinderGeometry(prim.r, prim.r, prim.halfLen * 2, 32);
            geometry.rotateX(Math.PI / 2);
            position = prim.center;
        }
        const material = new AoStandardMaterial({ color: new Color(prim.color) });
        materials.push(material);
        const mesh = new Mesh(geometry, material);
        mesh.position.set(position[0], position[1], position[2]);
        (group as unknown as { add(child: object): void }).add(mesh);
    }
    return { group, materials };
}
