/* Copyright (C) 2026 flywave.gl contributors */

import type { FogVolumeConfig } from "@flywave/flywave-datasource-protocol";
import { assert } from "chai";

import { fogVolumeCapacityOverflow, nextCapacityWarning } from "../src/composing/AtmosphereSystem";

/**
 * Theme-side capacity validation for declarative fog volumes. The two helpers
 * are byte-equivalent extractions from `AtmosphereSystem.updateFogVolumes`
 * (the drop accounting and the warn-once gate), so they can be tested without
 * constructing a MapView, a projection or a renderer.
 *
 * Platform fact: WebGPU allows at most 12 uniform buffers per shader stage;
 * the froxel kernel packs all per-volume data into ONE array, giving a hard
 * budget of 16 volumes and 64 vertices (the last vertex closes the ring).
 */

const sphere = (): FogVolumeConfig => ({
    shape: { type: "sphere", center: { longitude: 0, latitude: 0, altitude: 0 }, radius: 10 },
    extinction: 0.1
});

const polygon = (vertexCount: number): FogVolumeConfig => ({
    shape: {
        type: "polygon",
        coordinates: Array.from({ length: vertexCount }, (_, i) => ({
            longitude: i / 1000,
            latitude: i / 1000,
            altitude: 0
        })),
        minAltitude: 0,
        maxAltitude: 10
    },
    extinction: 0.1
});

describe("AtmosphereSystem fog-volume theme validation (capacity + warn-once)", () => {
    describe("fogVolumeCapacityOverflow (UE platform-adaptation limits)", () => {
        it("accepts up to 16 volumes and drops the rest", () => {
            assert.deepEqual(fogVolumeCapacityOverflow([], true), {
                volumes: 0,
                vertices: 0,
                total: 0
            });
            assert.strictEqual(
                fogVolumeCapacityOverflow(Array.from({ length: 16 }, sphere), true).volumes,
                0
            );
            assert.strictEqual(
                fogVolumeCapacityOverflow(Array.from({ length: 17 }, sphere), true).volumes,
                1
            );
            const report = fogVolumeCapacityOverflow(Array.from({ length: 20 }, sphere), true);
            assert.deepEqual(report, { volumes: 4, vertices: 0, total: 4 });
        });

        it("allows 63 ring vertices plus the closing slot, not 64", () => {
            assert.strictEqual(fogVolumeCapacityOverflow([polygon(63)], true).vertices, 0);
            assert.strictEqual(fogVolumeCapacityOverflow([polygon(64)], true).vertices, 1);
            assert.strictEqual(fogVolumeCapacityOverflow([polygon(70)], true).vertices, 7);
        });

        it("ignores polygon vertices outside the Spherical preparation path", () => {
            const report = fogVolumeCapacityOverflow([polygon(80)], false);
            assert.deepEqual(report, { volumes: 0, vertices: 0, total: 0 });
        });

        it("sums volume and vertex overflow into one reported count", () => {
            const volumes = Array.from({ length: 17 }, sphere);
            volumes[0] = polygon(70);
            assert.deepEqual(fogVolumeCapacityOverflow(volumes, true), {
                volumes: 1,
                vertices: 7,
                total: 8
            });
        });

        it("does not count a polygon past the volume capacity", () => {
            const volumes = Array.from({ length: 17 }, sphere);
            volumes[16] = polygon(80);
            const report = fogVolumeCapacityOverflow(volumes, true);
            assert.deepEqual(report, { volumes: 1, vertices: 0, total: 1 });
        });

        it("treats degenerate rings as no overflow (invalid shapes are skipped)", () => {
            // `ring.length < 3` is discarded by updateFogVolumes before any
            // uniform slot is written; max(0, 2 - 63) is 0 here either way.
            assert.strictEqual(fogVolumeCapacityOverflow([polygon(2)], true).vertices, 0);
        });
    });

    describe("nextCapacityWarning (console.error emitted once per overflow episode)", () => {
        it("emits on the first overflow, then stays quiet until it clears", () => {
            assert.deepEqual(nextCapacityWarning(false, 3), { shouldWarn: true, warned: true });
            assert.deepEqual(nextCapacityWarning(true, 3), { shouldWarn: false, warned: true });
            assert.deepEqual(nextCapacityWarning(true, 0), { shouldWarn: false, warned: false });
            assert.deepEqual(nextCapacityWarning(false, 0), { shouldWarn: false, warned: false });
        });
    });
});
