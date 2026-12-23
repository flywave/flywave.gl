/* Copyright (C) 2026 flywave.gl contributors */

import { assert } from "chai";
import { Matrix4, Vector2, Vector3 } from "three/webgpu";

import { type FogVolumeInstance, orderFogVolumes } from "../src/atmosphere/AtmosphereContext";
import { LOCAL_FOG_VOLUME_MAX, orderLocalFogVolumes } from "../src/atmosphere/LocalFogVolumesTsl";
import { FOG_VOLUME_MAX, FOG_VOLUME_MAX_VERTICES } from "../src/atmosphere/VolumetricFogTsl";

/**
 * UE `GetLocalFogVolumeViewSortingData` ordering, shared by the analytic LFV
 * pass and the declarative fog-volume injection. Both CPU paths pack the same
 * key (priority high bits, float32 distance bits, index low bits) and sort
 * descending, so volumes arrive far -> near and the fixed uniform slots keep a
 * deterministic layout. Capacity overflow is discarded from the far end.
 */

interface Sortable {
    id: string;
    centerECEF: { x: number; y: number; z: number };
    sortPriority: number;
}

const make = (id: string, distance: number, sortPriority: number): Sortable => ({
    id,
    centerECEF: { x: distance, y: 0, z: 0 },
    sortPriority
});

const ids = (items: ReadonlyArray<{ id: string }>): string[] => items.map(item => item.id);

const makeFogVolume = (
    id: string,
    distance: number,
    sortPriority: number
): FogVolumeInstance & { id: string } => {
    const center = new Vector3(distance, 0, 0);
    return {
        id,
        centerECEF: center,
        toLocal: new Matrix4(),
        shapeCode: 0,
        boundsRadius: 1,
        minAltitude: 0,
        maxAltitude: 0,
        fogMinLocal: -1e9,
        fogMaxLocal: 1e9,
        halfSize: new Vector3(1, 1, 1),
        extinction: 0,
        invert: false,
        vertices: [new Vector2(0, 0), new Vector2(1, 0)],
        sortPriority,
        albedo: new Vector3(1, 1, 1),
        emissive: new Vector3(0, 0, 0)
    };
};

describe("fog volume ordering (UE GetLocalFogVolumeViewSortingData)", () => {
    describe("orderLocalFogVolumes (LocalFogVolumeCommon.ush)", () => {
        const camera = { x: 0, y: 0, z: 0 };

        it("sorts lower theme priority first (UE: lower values sort farther away)", () => {
            const ordered = orderLocalFogVolumes(
                [make("p0", 100, 0), make("p10", 100, 10), make("p-5", 100, -5)],
                camera
            );
            assert.deepEqual(ids(ordered), ["p-5", "p0", "p10"]);
        });

        it("sorts far -> near inside one priority (back-to-front compositing)", () => {
            const ordered = orderLocalFogVolumes(
                [make("near", 100, 0), make("far", 300, 0), make("mid", 200, 0)],
                camera
            );
            assert.deepEqual(ids(ordered), ["far", "mid", "near"]);
        });

        it("measures distance from the camera, not from the ECEF origin", () => {
            const shiftedCamera = { x: 1000, y: 0, z: 0 };
            const ordered = orderLocalFogVolumes(
                [make("d100", 1100, 0), make("d200", 1200, 0), make("d300", 1300, 0)],
                shiftedCamera
            );
            assert.deepEqual(ids(ordered), ["d300", "d200", "d100"]);
        });

        it(`drops the far/low-priority tail past the ${LOCAL_FOG_VOLUME_MAX}-slot capacity`, () => {
            const input = Array.from({ length: LOCAL_FOG_VOLUME_MAX + 4 }, (_, i) =>
                make(`v${i}`, (i + 1) * 100, 0)
            );
            const ordered = orderLocalFogVolumes(input, camera);
            assert.lengthOf(ordered, LOCAL_FOG_VOLUME_MAX);
            assert.strictEqual(LOCAL_FOG_VOLUME_MAX, 16);
            // Sorted far -> near, the FIRST 4 entries are discarded: the
            // farthest (lowest priority) ones go, the nearest ones survive.
            assert.notInclude(ids(ordered), `v${LOCAL_FOG_VOLUME_MAX + 3}`);
            assert.notInclude(ids(ordered), `v${LOCAL_FOG_VOLUME_MAX}`);
            assert.include(ids(ordered), "v0");
            assert.include(ids(ordered), "v3");
        });

        it("keeps a caller-supplied smaller capacity", () => {
            const input = [make("a", 100, 0), make("b", 200, 0), make("c", 300, 0)];
            assert.deepEqual(ids(orderLocalFogVolumes(input, camera, 2)), ["b", "a"]);
        });

        it("treats a missing camera as zero distance and still orders by priority", () => {
            const ordered = orderLocalFogVolumes(
                [make("low", 100, -10), make("high", 900, 10)],
                null
            );
            assert.deepEqual(ids(ordered), ["low", "high"]);
        });
    });

    describe("orderFogVolumes (declarative MD_Volume equivalent)", () => {
        const camera = { x: 0, y: 0, z: 0 };

        it("uses the same priority -> distance -> index rule", () => {
            const input = [
                makeFogVolume("mid", 200, 0),
                makeFogVolume("hi", 900, 5),
                makeFogVolume("lo", 100, -5),
                makeFogVolume("far", 800, 0)
            ];
            assert.deepEqual(ids(orderFogVolumes(input, camera)), ["lo", "far", "mid", "hi"]);
        });

        it(`honours the same ${FOG_VOLUME_MAX}-volume capacity`, () => {
            const input = Array.from({ length: FOG_VOLUME_MAX + 3 }, (_, i) =>
                makeFogVolume(`f${i}`, (i + 1) * 50, 0)
            );
            const ordered = orderFogVolumes(input, camera);
            assert.lengthOf(ordered, FOG_VOLUME_MAX);
            assert.notInclude(ids(ordered), `f${FOG_VOLUME_MAX + 2}`);
            assert.include(ids(ordered), "f0");
        });
    });

    describe("platform capacity constants", () => {
        it("matches the WebGPU single-stage uniform-array budget", () => {
            // WebGPU allows at most 12 uniform buffers per stage; the port packs
            // all per-volume fields into one array with 10 vec4 slots per volume.
            assert.strictEqual(FOG_VOLUME_MAX, 16);
            assert.strictEqual(FOG_VOLUME_MAX_VERTICES, 64);
            assert.strictEqual(LOCAL_FOG_VOLUME_MAX, 16);
        });
    });
});
