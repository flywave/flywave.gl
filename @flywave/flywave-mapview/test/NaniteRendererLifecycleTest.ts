/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import { Group, Mesh } from "three/webgpu";

import { NaniteRenderer } from "../src/composing/nanite/NaniteRenderer";

/**
 * `NaniteRenderer.deactivate()` / `dispose()` must leave nothing Nanite-owned
 * on screen. The regression: `update()` is the only place that hides the
 * resolve meshes / batched segment roots / shadow depth mesh, and an empty
 * instance list skipped it — the full-screen `nanite-resolve-*` meshes then
 * kept drawing the last visibility buffer after the last instance was removed,
 * and `dispose()` never removed them from the scene at all.
 *
 * The renderer has no constructor dependencies, so the object lists it owns
 * can be populated directly (no GPU pass involved) and the scene-graph effects
 * of the lifecycle calls are observable.
 */

interface RendererInternals {
    m_rasterList: Array<{ resolveMeshes: Mesh[] }>;
    m_shadowRasterList: Array<{ resolveMeshes: Mesh[] }>;
    m_segmentRegistry: Array<{ group: { root: Group }; shadow: boolean; post: boolean }>;
    m_renderRoot: Group | null;
    m_shadowDepthMesh: Mesh | null;
    m_instances: unknown[];
    m_mainCamera: unknown;
    m_mainPending: number;
}

function internals(renderer: NaniteRenderer): RendererInternals {
    return renderer as unknown as RendererInternals;
}

describe("NaniteRenderer lifecycle (empty scene / dispose leave no Nanite mesh)", () => {
    it("deactivate hides resolve meshes, segment roots and the shadow depth mesh", () => {
        const renderer = new NaniteRenderer();
        const scene = new Group();
        const resolve = new Mesh();
        const segmentRoot = new Group();
        const depthMesh = new Mesh();
        scene.add(resolve, segmentRoot, depthMesh);
        assert.isTrue(resolve.visible);
        assert.isTrue(segmentRoot.visible);
        assert.isTrue(depthMesh.visible);

        const state = internals(renderer);
        state.m_rasterList.push({ resolveMeshes: [resolve] });
        state.m_segmentRegistry.push({ group: { root: segmentRoot }, shadow: false, post: false });
        state.m_shadowDepthMesh = depthMesh;
        state.m_instances = [{}];
        state.m_mainCamera = {};
        state.m_mainPending = 3;
        renderer.stats.instances = 500;
        renderer.stats.visible = 145;
        renderer.stats.submitted = 145;
        renderer.shadowStats.views = 4;
        renderer.shadowStats.instances = 120;

        renderer.deactivate();

        assert.isFalse(resolve.visible);
        assert.isFalse(segmentRoot.visible);
        assert.isFalse(depthMesh.visible);
        // A stale instance list would let the scene's shadow pass relight the
        // shadow segments on an otherwise empty frame.
        assert.deepEqual(state.m_instances, []);
        assert.isNull(state.m_mainCamera);
        assert.equal(state.m_mainPending, 0);
        // update() no longer runs, so the per-frame counters must be zeroed here.
        assert.deepEqual(
            {
                instances: renderer.stats.instances,
                visible: renderer.stats.visible,
                submitted: renderer.stats.submitted
            },
            { instances: 0, visible: 0, submitted: 0 }
        );
        assert.equal(renderer.shadowStats.views, 0);
        assert.equal(renderer.shadowStats.instances, 0);
        // Objects stay parented (shared, re-shown by the next update).
        assert.strictEqual(resolve.parent, scene);
        assert.strictEqual(segmentRoot.parent, scene);
    });

    it("deactivate is idempotent", () => {
        const renderer = new NaniteRenderer();
        const scene = new Group();
        const resolve = new Mesh();
        scene.add(resolve);
        internals(renderer).m_rasterList.push({ resolveMeshes: [resolve] });
        renderer.deactivate();
        renderer.deactivate();
        assert.isFalse(resolve.visible);
    });

    it("dispose removes every Nanite-owned object from its scene", () => {
        const renderer = new NaniteRenderer();
        const scene = new Group();
        const resolve = new Mesh();
        const shadowResolve = new Mesh();
        const depthMesh = new Mesh();
        const renderRoot = new Group();
        const segmentRoot = new Group();
        scene.add(resolve, shadowResolve, depthMesh, renderRoot);
        renderRoot.add(segmentRoot);

        const state = internals(renderer);
        state.m_rasterList.push({ resolveMeshes: [resolve] });
        state.m_shadowRasterList.push({ resolveMeshes: [shadowResolve] });
        state.m_shadowDepthMesh = depthMesh;
        state.m_renderRoot = renderRoot;
        state.m_segmentRegistry.push({ group: { root: segmentRoot }, shadow: true, post: false });

        renderer.dispose();

        assert.isNull(resolve.parent);
        assert.isNull(shadowResolve.parent);
        assert.isNull(depthMesh.parent);
        assert.isNull(renderRoot.parent);
        assert.isNull(segmentRoot.parent);
        assert.lengthOf(state.m_rasterList, 0);
        assert.lengthOf(state.m_shadowRasterList, 0);
        assert.lengthOf(state.m_segmentRegistry, 0);
        assert.isNull(state.m_renderRoot);
    });
});
