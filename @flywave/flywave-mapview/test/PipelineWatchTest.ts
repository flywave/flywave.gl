/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    PipelineWatch,
    installPipelineWatch,
    type IPipelineWatchEvent
} from "../src/composing/PipelineWatch";

/**
 * Guards the TSL/pipeine recompilation sentinel: hook installation must be
 * fully reversible, the shader ledger must distinguish new WGSL strings from
 * evicted-and-rebuilt ones, and the expected/unexpected classification must
 * follow the view-render manager's structural `needsUpdate` snapshot.
 */

interface IFakeHarness {
    mapView: any;
    renderer: {
        backend: Record<string, unknown>;
        debug: { onNodeBuilderCreated: ((b: unknown, t: unknown) => void) | null };
        info: { frame: number; memory: { programs: number; programsSize: number } };
        _pipelines: {
            caches: Map<string, unknown>;
            programs: {
                vertex: Map<string, unknown>;
                fragment: Map<string, unknown>;
                compute: Map<string, unknown>;
            };
        };
    };
    backendProto: Record<string, unknown>;
    backend: Record<string, unknown>;
    pipelineUtilsProto: Record<string, unknown>;
    pipelineUtils: Record<string, unknown>;
    debug: { onNodeBuilderCreated: ((nodeBuilder: unknown, target: unknown) => void) | null };
    vrm: { needsUpdate: boolean };
    setInfoFrame: (frame: number) => void;
    willRender: () => void;
    afterRender: () => void;
    frame: (n: number) => void;
}

/**
 * Builds a renderer-shaped fake without a GPU. Like real three, the wrapped
 * surfaces live on prototypes, so hook installation shadows them with own
 * properties and disposal must delete the shadows again.
 */
function makeHarness(): IFakeHarness {
    const listeners = new Map<string, Set<() => void>>();
    const backendProto: Record<string, unknown> = {
        createProgram: function () {
            /* original no-op */
        }
    };
    const backend: Record<string, unknown> = Object.create(backendProto);
    const pipelineUtilsProto: Record<string, unknown> = {
        createRenderPipeline: function () {
            /* original no-op */
        },
        createComputePipeline: function () {
            /* original no-op */
        }
    };
    const pipelineUtils: Record<string, unknown> = Object.create(pipelineUtilsProto);
    // r187 keeps pipelineUtils as a public instance property on the backend.
    backend.pipelineUtils = pipelineUtils;
    const debug = { onNodeBuilderCreated: null as ((b: unknown, t: unknown) => void) | null };
    const renderer = {
        backend,
        debug,
        info: { frame: 0, memory: { programs: 0, programsSize: 0 } },
        _pipelines: {
            caches: new Map<string, unknown>(),
            programs: {
                vertex: new Map<string, unknown>(),
                fragment: new Map<string, unknown>(),
                compute: new Map<string, unknown>()
            }
        }
    };
    const vrm = { needsUpdate: false };
    const mapView = {
        renderer,
        mapRenderingManager: { viewRenderManager: vrm },
        addEventListener: (type: string, fn: () => void) => {
            let set = listeners.get(type);
            if (set === undefined) {
                set = new Set();
                listeners.set(type, set);
            }
            set.add(fn);
        },
        removeEventListener: (type: string, fn: () => void) => {
            listeners.get(type)?.delete(fn);
        }
    };
    return {
        mapView,
        renderer,
        backendProto,
        backend,
        pipelineUtilsProto,
        pipelineUtils,
        debug,
        vrm,
        setInfoFrame: (frame: number) => {
            renderer.info.frame = frame;
        },
        willRender: () => listeners.get("will-render")?.forEach(fn => fn()),
        afterRender: () => listeners.get("didrender")?.forEach(fn => fn()),
        frame: (n: number) => {
            renderer.info.frame = n;
            listeners.get("will-render")?.forEach(fn => fn());
            listeners.get("didrender")?.forEach(fn => fn());
        }
    };
}

describe("PipelineWatch (TSL recompilation sentinel)", () => {
    it("wraps the backend hooks on install and fully restores them on dispose", () => {
        const harness = makeHarness();
        const protoCreateProgram = harness.backendProto.createProgram;
        const protoCreateRenderPipeline = harness.pipelineUtilsProto.createRenderPipeline;

        const watch = installPipelineWatch(harness.mapView as never);
        assert.notEqual(
            harness.backend.createProgram,
            protoCreateProgram,
            "install shadows the prototype method"
        );
        assert.notEqual(harness.pipelineUtils.createRenderPipeline, protoCreateRenderPipeline);
        assert.isTrue(typeof harness.debug.onNodeBuilderCreated === "function");

        watch.dispose();
        assert.strictEqual(
            harness.backend.createProgram,
            protoCreateProgram,
            "dispose must delete the shadow"
        );
        assert.strictEqual(harness.pipelineUtils.createRenderPipeline, protoCreateRenderPipeline);
        assert.isNull(harness.debug.onNodeBuilderCreated);
        assert.isFalse(watch.report().installed);
    });

    it("restores own-property hooks instead of deleting them", () => {
        const harness = makeHarness();
        // A backend that carries createProgram as an own property (not the
        // real three shape — guards the restore branch).
        const ownOriginal = function () {
            /* own */
        };
        (harness.backend as Record<string, unknown>).createProgram = ownOriginal;

        const watch = installPipelineWatch(harness.mapView as never);
        assert.notEqual(harness.backend.createProgram, ownOriginal);
        watch.dispose();
        assert.strictEqual(
            harness.backend.createProgram,
            ownOriginal,
            "own property must be restored, not deleted"
        );
    });

    it("counts a fresh WGSL string once and a repeated string as churn", () => {
        const harness = makeHarness();
        const watch = installPipelineWatch(harness.mapView as never);
        harness.frame(1);
        const program = { code: "void main() {}", stage: "vertex", name: "m1" };
        (harness.backend.createProgram as (p: unknown) => void)(program);
        harness.afterRender();

        let report = watch.report();
        assert.equal(report.recentEvents.filter(e => e.kind === "new-wgsl").length, 1);

        watch.markBaseline("test");
        harness.frame(2);
        // Same code string again = the shader was evicted and rebuilt.
        (harness.backend.createProgram as (p: unknown) => void)(program);
        harness.afterRender();

        report = watch.report();
        const rebuild = report.recentEvents.find(e => e.kind === "wgsl-rebuild");
        assert.isDefined(rebuild, "repeated code hash must be classified as churn");
        assert.equal(rebuild?.codeBytes, program.code.length);
        assert.equal(report.sinceBaseline?.newShaders, 0);
        assert.equal(report.sinceBaseline?.rebuiltShaders, 1);
    });

    it("labels compiles during a structural needsUpdate frame as expected", () => {
        const harness = makeHarness();
        // Strict 1-frame window: isolates the flip-frame classification from
        // the default rebuild-tail hold (covered by its own test below).
        const watch = installPipelineWatch(harness.mapView as never, { expectedHoldFrames: 1 });
        harness.frame(1);
        watch.markBaseline("test");

        // Structural flip pending → this frame's compiles are expected.
        harness.vrm.needsUpdate = true;
        harness.frame(2);
        (harness.backend.createProgram as (p: unknown) => void)({
            code: "b",
            stage: "fragment",
            name: "m2"
        });
        harness.afterRender();

        let report = watch.report();
        assert.equal(report.sinceBaseline?.newShaders, 1);
        assert.equal(
            report.sinceBaseline?.unexpected,
            0,
            "expected compiles must not count as unexpected"
        );
        assert.isTrue(report.recentEvents.every(e => e.expected));

        // Back to steady state → any new compile is a cache miss.
        harness.vrm.needsUpdate = false;
        harness.frame(3);
        (harness.backend.createProgram as (p: unknown) => void)({
            code: "c",
            stage: "fragment",
            name: "m3"
        });
        harness.afterRender();

        report = watch.report();
        assert.equal(report.sinceBaseline?.newShaders, 2);
        assert.equal(report.sinceBaseline?.unexpected, 1, "steady-state compiles are unexpected");
    });

    it("holds the expected window open for the rebuild tail", () => {
        const harness = makeHarness();
        // three's deferred build queue compiles scene materials over the
        // frames FOLLOWING a structural flip (needsUpdate resets after the
        // first frame) — the window must cover that tail.
        const watch = installPipelineWatch(harness.mapView as never, { expectedHoldFrames: 2 });
        harness.frame(1);
        watch.markBaseline("test");

        harness.vrm.needsUpdate = true;
        harness.frame(2); // flip frame: expected
        harness.vrm.needsUpdate = false;
        harness.frame(3); // tail frame 1: expected (hold)
        (harness.backend.createProgram as (p: unknown) => void)({
            code: "tail",
            stage: "fragment",
            name: "deferred"
        });
        harness.afterRender();
        assert.equal(watch.report().sinceBaseline?.unexpected, 0, "tail frame is expected");

        harness.frame(4); // hold exhausted → steady state
        (harness.backend.createProgram as (p: unknown) => void)({
            code: "after",
            stage: "fragment",
            name: "m6"
        });
        harness.afterRender();
        assert.equal(watch.report().sinceBaseline?.unexpected, 1);
    });

    it("markExpectedRebuild arms a one-shot expected frame", () => {
        const harness = makeHarness();
        const watch = installPipelineWatch(harness.mapView as never);
        harness.frame(1);
        watch.markBaseline("test");

        watch.markExpectedRebuild("known flip");
        harness.frame(2);
        (harness.backend.createProgram as (p: unknown) => void)({
            code: "d",
            stage: "vertex",
            name: "m4"
        });
        harness.afterRender();
        assert.equal(watch.report().sinceBaseline?.unexpected, 0);

        // The arm is one-shot: the next unexpected frame counts again.
        harness.frame(3);
        (harness.backend.createProgram as (p: unknown) => void)({
            code: "e",
            stage: "vertex",
            name: "m5"
        });
        harness.afterRender();
        assert.equal(watch.report().sinceBaseline?.unexpected, 1);
    });

    it("attributes TSL builds and pipeline creations to their materials", () => {
        const harness = makeHarness();
        const watch = installPipelineWatch(harness.mapView as never);
        harness.frame(7);

        harness.debug.onNodeBuilderCreated?.(
            {},
            { material: { name: "DEMTileBaseMaterial", type: "MeshStandardNodeMaterial" } }
        );
        (harness.pipelineUtils.createRenderPipeline as (ro: unknown) => void)({
            material: { name: "SolidLineMaterial", type: "SolidLineMaterial" },
            pipeline: { cacheKey: "11,22,abc" }
        });
        harness.afterRender();

        const events = watch.report().recentEvents;
        const build = events.find((e: IPipelineWatchEvent) => e.kind === "tsl-build");
        assert.equal(build?.materialName, "DEMTileBaseMaterial");
        assert.equal(build?.frame, 7, "events must carry the frame snapshot from WillRender");
        const pipeline = events.find((e: IPipelineWatchEvent) => e.kind === "new-pipeline");
        assert.equal(pipeline?.cacheKey, "11,22,abc");
    });

    it("auto-baselines after the configured frame count and reports zero deltas while idle", () => {
        const harness = makeHarness();
        const watch = installPipelineWatch(harness.mapView as never, { autoBaselineFrames: 2 });
        assert.isNull(watch.report().baseline);
        harness.frame(1);
        harness.frame(2);
        assert.isNotNull(watch.report().baseline, "auto baseline after 2 frames");
        assert.equal(watch.report().baseline?.reason, "auto");

        // Steady state: camera moves produce frames but zero compiles.
        harness.frame(3);
        harness.frame(4);
        const since = watch.report().sinceBaseline;
        assert.equal(since?.tslBuilds, 0);
        assert.equal(since?.newShaders, 0);
        assert.equal(since?.pipelinesCreated, 0);
        assert.equal(since?.unexpected, 0);
    });

    it("reads live totals from renderer internals with watch-side fallbacks", () => {
        const harness = makeHarness();
        const watch = installPipelineWatch(harness.mapView as never);
        (harness.renderer._pipelines.programs.vertex as Map<string, unknown>).set("a", 1);
        (harness.renderer._pipelines.programs.fragment as Map<string, unknown>).set("b", 2);
        (harness.renderer._pipelines.caches as Map<string, unknown>).set("k", 3);
        harness.frame(1);
        const report = watch.report();
        assert.equal(report.uniqueShaders, 2);
        assert.equal(report.uniquePipelines, 1);
        assert.equal(report.installed, true);
    });

    it(" PipelineWatch construction does not install; install is idempotent", () => {
        const harness = makeHarness();
        const watch = new PipelineWatch(harness.mapView as never);
        assert.isNull(harness.debug.onNodeBuilderCreated, "constructor must not hook");
        watch.install();
        const wrapped = harness.backend.createProgram;
        watch.install();
        assert.strictEqual(
            harness.backend.createProgram,
            wrapped,
            "second install must not double-wrap"
        );
    });

    it("original createProgram still runs through the wrapper", () => {
        const harness = makeHarness();
        let called = 0;
        harness.backendProto.createProgram = function () {
            called++;
        };
        const watch = installPipelineWatch(harness.mapView as never);
        (harness.backend.createProgram as (p: unknown) => void)({
            code: "x",
            stage: "vertex",
            name: "m"
        });
        assert.equal(called, 1, "the original method must still run");
        watch.dispose();
    });
});
