/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import type { WebGPURenderer } from "three/webgpu";

import type { NaniteMesh } from "../src/composing/nanite/NaniteMesh";
import {
    type NaniteStreamingAsset,
    sumNaniteStreamingStats
} from "../src/composing/nanite/NaniteStreamingStats";
import type { NaniteFrameState, NaniteSystem } from "../src/composing/nanite/NaniteSystem";
import { NaniteSystem as NaniteSystemClass } from "../src/composing/nanite/NaniteSystem";

/**
 * HUD streaming numbers (`NaniteSystem.stats`) must be recorded every frame,
 * independent of `pageByteBudget`. The regression this pins: `evictIfNeeded`
 * returned before the accounting when no budget was configured, so a scene
 * that streamed pages fine still showed `页 0/0` in the status overlay.
 *
 * `NaniteSystem` only needs a renderer for the capability probe, and the probe
 * reads `renderer.backend.device` defensively (absent device → fallback32).
 * A plain object therefore constructs the system, and the per-frame path is
 * exercised without a WebGPU device or any drawing.
 */

interface FakeAsset extends NaniteStreamingAsset {
    readonly name: string;
    readonly usedVertices: number;
    readonly resource: {
        arenaStats(): { capacityVertices: number; usedVertices: number };
        meta: { hasUVs: boolean };
    };
}

function fakeAsset(
    name: string,
    loadedPages: number,
    totalPages: number,
    usedVertices: number,
    hasUVs = true
): FakeAsset {
    return {
        name,
        loadedPages,
        totalPages,
        usedVertices,
        resource: {
            arenaStats: () => ({ capacityVertices: usedVertices, usedVertices }),
            meta: { hasUVs }
        }
    };
}

function instance(asset: FakeAsset): { asset: FakeAsset } {
    return { asset };
}

/** Same formula as `NaniteSystem.byteStride`: 3+3 (+2) floats × 4 bytes. */
const bytesOf = (asset: FakeAsset): number =>
    asset.usedVertices * (asset.resource.meta.hasUVs ? 32 : 24);

const FRAME = {} as NaniteFrameState;

describe("NaniteStreamingStats (HUD accounting, budget-independent)", () => {
    it("reports the pages of a loaded asset without a memory budget", () => {
        const tree = fakeAsset("hornbeam", 3, 17, 100);
        const totals = sumNaniteStreamingStats([instance(tree)], [], bytesOf);
        assert.deepEqual(totals, { liveBytes: 3200, loadedPages: 3, totalPages: 17 });
    });

    it("counts an asset shared by several instances exactly once", () => {
        const tree = fakeAsset("hornbeam", 2, 10, 128);
        const instances = [instance(tree), instance(tree), instance(tree), instance(tree)];
        const totals = sumNaniteStreamingStats(instances, [], bytesOf);
        assert.deepEqual(totals, { liveBytes: 4096, loadedPages: 2, totalPages: 10 });
    });

    it("adds assets retained from earlier budgeted frames, once each", () => {
        const visible = fakeAsset("visible", 2, 5, 32);
        const retained = fakeAsset("retained", 4, 9, 64);
        const totals = sumNaniteStreamingStats(
            [instance(visible)],
            [visible, retained, retained],
            bytesOf
        );
        assert.deepEqual(totals, { liveBytes: 3072, loadedPages: 6, totalPages: 14 });
    });

    it("reports zeros for an empty scene", () => {
        const totals = sumNaniteStreamingStats([], [], bytesOf);
        assert.deepEqual(totals, { liveBytes: 0, loadedPages: 0, totalPages: 0 });
    });

    it("drops the numbers of an asset whose instances were all removed", () => {
        const before = sumNaniteStreamingStats(
            [instance(fakeAsset("gone", 5, 5, 16))],
            [],
            bytesOf
        );
        assert.equal(before.loadedPages, 5);
        const after = sumNaniteStreamingStats([], [], bytesOf);
        assert.deepEqual(after, { liveBytes: 0, loadedPages: 0, totalPages: 0 });
    });
});

describe("NaniteSystem.stats (per-frame recording, budget-independent)", () => {
    /** The capability probe treats an absent device as fallback32; no GPU is touched. */
    function makeSystem(): NaniteSystem {
        const system = new NaniteSystemClass({} as unknown as WebGPURenderer);
        // No page streaming in these tests (importanceOf needs real transforms).
        system.pageBudgetPerFrame = 0;
        return system;
    }

    const meshOf = (asset: FakeAsset): NaniteMesh => ({ asset } as unknown as NaniteMesh);

    it("records page counters without a memory budget", () => {
        const system = makeSystem();
        const tree = fakeAsset("hornbeam", 3, 17, 100);
        assert.equal(system.pageByteBudget, 0);
        system.update([meshOf(tree)], FRAME);
        assert.deepEqual(
            {
                liveBytes: system.stats.liveBytes,
                budget: system.stats.budget,
                loadedPages: system.stats.loadedPages,
                totalPages: system.stats.totalPages
            },
            { liveBytes: 3200, budget: 0, loadedPages: 3, totalPages: 17 }
        );
    });

    it("counts a shared asset once across its instances", () => {
        const system = makeSystem();
        const tree = fakeAsset("hornbeam", 4, 19, 128);
        system.update([meshOf(tree), meshOf(tree), meshOf(tree)], FRAME);
        assert.equal(system.stats.loadedPages, 4);
        assert.equal(system.stats.totalPages, 19);
        assert.equal(system.stats.liveBytes, 128 * 32);
    });

    it("records the same numbers with a budget configured", () => {
        const system = makeSystem();
        system.pageByteBudget = 1 << 20;
        const tree = fakeAsset("hornbeam", 2, 11, 64);
        system.update([meshOf(tree)], FRAME);
        assert.equal(system.stats.budget, 1 << 20);
        assert.equal(system.stats.loadedPages, 2);
        assert.equal(system.stats.totalPages, 11);
        assert.equal(system.stats.liveBytes, 64 * 32);
        assert.isFalse(system.stats.overBudget);
    });

    it("clears the counters when the last instance is removed", () => {
        const system = makeSystem();
        const tree = fakeAsset("hornbeam", 5, 5, 64);
        system.update([meshOf(tree)], FRAME);
        assert.equal(system.stats.loadedPages, 5);
        system.update([], FRAME);
        assert.deepEqual(
            {
                liveBytes: system.stats.liveBytes,
                loadedPages: system.stats.loadedPages,
                totalPages: system.stats.totalPages
            },
            { liveBytes: 0, loadedPages: 0, totalPages: 0 }
        );
    });
});

describe("NaniteSystem backend lifecycle (empty scene stops rendering)", () => {
    interface CountingBackend {
        updates: number;
        deactivations: number;
        disposals: number;
        update(): void;
        deactivate(): void;
        dispose(): void;
    }

    function makeSystem(): { system: NaniteSystem; backend: CountingBackend } {
        const system = new NaniteSystemClass({} as unknown as WebGPURenderer);
        system.pageBudgetPerFrame = 0;
        const backend: CountingBackend = {
            updates: 0,
            deactivations: 0,
            disposals: 0,
            update: () => {
                backend.updates++;
            },
            deactivate: () => {
                backend.deactivations++;
            },
            dispose: () => {
                backend.disposals++;
            }
        };
        system.attachBackend(backend);
        return { system, backend };
    }

    const meshOf = (asset: FakeAsset): NaniteMesh => ({ asset } as unknown as NaniteMesh);

    it("deactivates the backend exactly once when the last instance is removed", () => {
        const { system, backend } = makeSystem();
        const tree = fakeAsset("hornbeam", 5, 5, 64);
        system.update([meshOf(tree)], FRAME);
        assert.equal(backend.updates, 1);
        assert.equal(backend.deactivations, 0);

        system.update([], FRAME);
        assert.equal(backend.deactivations, 1);

        // Empty frames afterwards do no backend work at all.
        system.update([], FRAME);
        system.update([], FRAME);
        assert.equal(backend.updates, 1);
        assert.equal(backend.deactivations, 1);
    });

    it("renders again when instances come back after the empty scene", () => {
        const { system, backend } = makeSystem();
        const tree = fakeAsset("hornbeam", 5, 5, 64);
        system.update([meshOf(tree)], FRAME);
        system.update([], FRAME);
        system.update([meshOf(tree)], FRAME);
        assert.equal(backend.updates, 2);
        assert.equal(backend.deactivations, 1);
        // And the statistics track the instance set through the cycle.
        assert.equal(system.stats.loadedPages, 5);
    });

    it("does not deactivate a backend that never saw an instance", () => {
        const { system, backend } = makeSystem();
        system.update([], FRAME);
        system.update([], FRAME);
        assert.equal(backend.updates, 0);
        assert.equal(backend.deactivations, 0);
    });
});
