/* Copyright (C) 2025 flywave.gl contributors */

/**
 * T2b-2 integration tests: the VSM system object behind `MapRenderingManager`, running in the
 * real render pipeline.
 *
 * Covers:
 *   A1 - default off (no VSM object, no allocation), enable, disable.
 *   A2 - per-frame execution count (one orchestrator frame per rendered frame) and the pre-pass
 *        completion ordering (VSM runs after the depth source published this frame).
 *   A3 - main-pass output is pixel-identical with VSM off and on.
 *   A4 - invalid depth frames leave the page-management state byte-identical.
 *   A5 - shadow-map render count: NOT TESTED in this harness (see the phase report).
 *   C1 - five enable/disable rounds allocate no growing GPU memory.
 *
 * Skips cleanly without WebGPU (default `--disable-gpu` karma launcher).
 */

import { assert } from "chai";
import { color } from "three/tsl";
import {
    BoxGeometry,
    DirectionalLight,
    Mesh,
    MeshBasicNodeMaterial,
    RenderTarget,
    Scene,
    UnsignedByteType
} from "three/webgpu";

import { MapRenderingManager } from "../src/composing/MapRenderingManager";
import { ViewRenderManager } from "../src/composing/vrm/ViewRenderManager";
import { VirtualShadowMapView } from "../src/composing/vsm/VirtualShadowMapView";
import { VsmDepthPrepass } from "../src/composing/vsm/VsmDepthPrepass";
import {
    type IVsmTestContext,
    createPerspectiveCamera,
    readTextureChannelR,
    waitForGpu
} from "./VsmDepthPrepassTestUtils";
import {
    createVsmViewTestContext,
    disposeVsmViewTestContext
} from "./VsmVirtualShadowMapTestUtils";

type VsmHost = ViewRenderManager & { vsmDepthPrepass?: VsmDepthPrepass };

function configureVrm(vrm: ViewRenderManager): void {
    vrm.config.antialiasing = "none";
    vrm.config.toneMappingMode = "none";
    vrm.config.lensFlare.enabled = false;
    vrm.config.autoExposure.enabled = false;
}

function createScene(): Scene {
    const scene = new Scene();
    const material = new MeshBasicNodeMaterial();
    material.colorNode = color(0x88aa88);
    const mesh = new Mesh(new BoxGeometry(2, 2, 2), material);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    scene.add(mesh);
    return scene;
}

describe("VSM system integration (T2b-2)", function () {
    this.timeout(600000);

    let context: IVsmTestContext | null = null;

    before(async function () {
        this.timeout(180000);
        context = (await createVsmViewTestContext(96, 96)) as IVsmTestContext | null;
        if (context === null) this.skip();
    });

    after(() => {
        disposeVsmViewTestContext(context as never);
        context = null;
    });

    it("A1/A2/A3: opt-in, one update per frame, identical main pass", async () => {
        const ctx = context!;
        const vrm = new ViewRenderManager(ctx.renderer);
        configureVrm(vrm);
        const mrm = new MapRenderingManager(96, 96, undefined);
        mrm.viewRenderManager = vrm;
        mrm.virtualShadowMapOptions = {
            cvarOverrides: {
                "r.Shadow.Virtual.MaxPhysicalPages": 64,
                "r.Shadow.Virtual.Clipmap.FirstLevel": 4,
                "r.Shadow.Virtual.Clipmap.LastLevel": 9
            },
            arrayOptions: {
                physicalPoolTextureWidth: 256,
                pageTableEntriesPerRow: 1,
                maxPhysicalPages: 64
            }
        };
        const scene = createScene();
        // A theme-style directional light whose travel direction is -Z.
        const sun = new DirectionalLight(0xffffff, 1);
        (sun as unknown as { type: string }).type = "AtmosphereLight";
        sun.position.set(0, 0, 1);
        sun.castShadow = false;
        scene.add(sun);
        scene.add(sun.target);
        const camera = createPerspectiveCamera();

        const host = vrm as VsmHost;
        const output = new RenderTarget(96, 96, { type: UnsignedByteType, depthBuffer: true });
        try {
            // ---- A1 default off ---------------------------------------------------------
            assert.isUndefined(mrm.getVirtualShadowMapSystem());
            // Warm up the node graph and the output target first: the first render builds the
            // whole VRM chain, and the first use of the render target allocates its textures.
            mrm.render(ctx.renderer, scene, camera, true);
            ctx.renderer.setRenderTarget(output);
            mrm.render(ctx.renderer, scene, camera, true);
            ctx.renderer.setRenderTarget(null);
            await waitForGpu(ctx.device);
            const memoryBefore = {
                textures: ctx.renderer.info.memory.textures,
                attributes: ctx.renderer.info.memory.attributes
            };
            ctx.renderer.setRenderTarget(output);
            mrm.render(ctx.renderer, scene, camera, true);
            ctx.renderer.setRenderTarget(null);
            await waitForGpu(ctx.device);
            assert.isUndefined(mrm.getVirtualShadowMapSystem());
            assert.isUndefined(mrm.getVirtualShadowMapDepthSource());
            assert.deepEqual(
                {
                    textures: ctx.renderer.info.memory.textures,
                    attributes: ctx.renderer.info.memory.attributes
                },
                memoryBefore,
                "VSM off must not allocate GPU resources"
            );
            const offPixels = await readTextureChannelR(ctx.renderer, output.texture, 96, 96);

            // ---- A2 enable: one VSM frame per rendered frame ----------------------------
            mrm.setVirtualShadowMaps(true);
            // The depth pre-pass is implied.
            mrm.render(ctx.renderer, scene, camera, true);
            await waitForGpu(ctx.device);
            const system = mrm.getVirtualShadowMapSystem();
            assert.instanceOf(system, VirtualShadowMapView);
            assert.instanceOf(host.vsmDepthPrepass, VsmDepthPrepass);
            assert.isTrue(mrm.getVirtualShadowMapDepthSource()!.valid);
            assert.isTrue(mrm.getVirtualShadowMapDepthSource()!.isCurrentFrame);
            assert.strictEqual(system!.updateCount, 1, "one orchestrator frame per rendered frame");

            // Pipeline-callback path frame (the first frame after a build has no slot yet).
            mrm.render(ctx.renderer, scene, camera, true);
            await waitForGpu(ctx.device);
            assert.strictEqual(system!.updateCount, 2);
            assert.isTrue(mrm.getVirtualShadowMapDepthSource()!.valid);

            // A frame with a forced pipeline rebuild must still update exactly once.
            vrm.needsUpdate = true;
            mrm.render(ctx.renderer, scene, camera, true);
            await waitForGpu(ctx.device);
            assert.strictEqual(system!.updateCount, 3, "pipeline rebuild frame updates once");
            const rebuildResult = system!.lastResult!;
            assert.isTrue(rebuildResult.updated);

            // ---- A3 main pass pixel identity -------------------------------------------
            ctx.renderer.setRenderTarget(output);
            mrm.render(ctx.renderer, scene, camera, true);
            ctx.renderer.setRenderTarget(null);
            await waitForGpu(ctx.device);
            const onPixels = await readTextureChannelR(ctx.renderer, output.texture, 96, 96);
            assert.strictEqual(onPixels.length, offPixels.length);
            for (let i = 0; i < onPixels.length; i++) {
                if (onPixels[i] !== offPixels[i]) {
                    assert.fail(`VRM output changed at pixel ${i} with VSM on`);
                }
            }

            // ---- A1 disable ------------------------------------------------------------
            mrm.setVirtualShadowMaps(false);
            assert.isUndefined(mrm.getVirtualShadowMapSystem());
            assert.isUndefined(mrm.getVirtualShadowMapDepthSource());
            assert.isUndefined(host.vsmDepthPrepass);
            mrm.render(ctx.renderer, scene, camera, true);
            await waitForGpu(ctx.device);
            assert.isUndefined(mrm.getVirtualShadowMapSystem());
            ctx.errors.assertNone("integration A");
        } finally {
            output.dispose();
            mrm.viewRenderManager = undefined;
            vrm.dispose();
        }
    });

    it("A4: invalid depth frames leave the GPU state byte-identical", async () => {
        const ctx = context!;
        const vrm = new ViewRenderManager(ctx.renderer);
        configureVrm(vrm);
        const mrm = new MapRenderingManager(96, 96, undefined);
        mrm.viewRenderManager = vrm;
        mrm.virtualShadowMapOptions = {
            cvarOverrides: {
                "r.Shadow.Virtual.MaxPhysicalPages": 64,
                "r.Shadow.Virtual.Clipmap.FirstLevel": 4,
                "r.Shadow.Virtual.Clipmap.LastLevel": 9
            },
            arrayOptions: {
                physicalPoolTextureWidth: 256,
                pageTableEntriesPerRow: 1,
                maxPhysicalPages: 64
            }
        };
        const scene = createScene();
        const sun = new DirectionalLight(0xffffff, 1);
        (sun as unknown as { type: string }).type = "AtmosphereLight";
        sun.position.set(0.3, 0.5, 1);
        sun.castShadow = false;
        scene.add(sun);
        scene.add(sun.target);
        const camera = createPerspectiveCamera();
        try {
            mrm.setVirtualShadowMaps(true);
            mrm.render(ctx.renderer, scene, camera, true);
            await waitForGpu(ctx.device);
            const system = mrm.getVirtualShadowMapSystem()!;
            assert.strictEqual(system.updateCount, 1);
            const before = await system.readBack();
            assert.isNotNull(before);
            const snapshot = {
                pageRequestFlags: before!.pageRequestFlags.slice(),
                pageTable: before!.pageTable.slice(),
                pageMeta: before!.pageMeta.slice(),
                stats: before!.stats.slice()
            };

            const invalidSources = [
                { valid: false, isCurrentFrame: false, reason: "depth-source-invalid" },
                { valid: true, isCurrentFrame: false, reason: "depth-source-not-current" }
            ] as const;
            for (const entry of invalidSources) {
                const result = system.renderFrame(scene, camera, {
                    texture:
                        entry.reason === "depth-source-not-current"
                            ? mrm.getVirtualShadowMapDepthSource()!.texture
                            : null,
                    width: 96,
                    height: 96,
                    frameId: 0,
                    isCurrentFrame: entry.isCurrentFrame,
                    valid: entry.valid,
                    tier: "previous",
                    requestedTier: "prepass",
                    view: {
                        projectionMatrix: camera.projectionMatrix,
                        cameraWorldMatrixInverse: camera.matrixWorldInverse,
                        viewProjectionMatrix: camera.projectionMatrix,
                        cameraNear: camera.near,
                        cameraFar: camera.far,
                        reversedDepthBuffer: true
                    },
                    setTier: () => undefined
                });
                assert.isFalse(result.updated);
                assert.strictEqual(result.skipReason, entry.reason);
            }
            assert.strictEqual(system.updateCount, 1, "invalid frames do not advance the state");
            await waitForGpu(ctx.device);
            const after = await system.readBack();
            assert.deepEqual(
                Array.from(after!.pageRequestFlags),
                Array.from(snapshot.pageRequestFlags)
            );
            assert.deepEqual(Array.from(after!.pageTable), Array.from(snapshot.pageTable));
            assert.deepEqual(Array.from(after!.pageMeta), Array.from(snapshot.pageMeta));
            assert.deepEqual(Array.from(after!.stats), Array.from(snapshot.stats));

            // A scene without any shadow-casting directional light is also frozen.
            const bareScene = createScene();
            const skipped = system.renderFrame(
                bareScene,
                camera,
                mrm.getVirtualShadowMapDepthSource()!
            );
            assert.isFalse(skipped.updated);
            assert.strictEqual(skipped.skipReason, "no-shadow-casting-light");
            assert.strictEqual(system.updateCount, 1);
            ctx.errors.assertNone("integration A4");
        } finally {
            mrm.viewRenderManager = undefined;
            vrm.dispose();
        }
    });

    it("C1: five enable/disable rounds do not grow GPU memory", async () => {
        const ctx = context!;
        const vrm = new ViewRenderManager(ctx.renderer);
        configureVrm(vrm);
        const mrm = new MapRenderingManager(96, 96, undefined);
        mrm.viewRenderManager = vrm;
        mrm.virtualShadowMapOptions = {
            cvarOverrides: {
                "r.Shadow.Virtual.MaxPhysicalPages": 64,
                "r.Shadow.Virtual.Clipmap.FirstLevel": 4,
                "r.Shadow.Virtual.Clipmap.LastLevel": 9
            },
            arrayOptions: {
                physicalPoolTextureWidth: 256,
                pageTableEntriesPerRow: 1,
                maxPhysicalPages: 64
            }
        };
        const scene = createScene();
        const sun = new DirectionalLight(0xffffff, 1);
        (sun as unknown as { type: string }).type = "AtmosphereLight";
        sun.position.set(0, 1, 1);
        sun.castShadow = false;
        scene.add(sun);
        scene.add(sun.target);
        const camera = createPerspectiveCamera();
        try {
            const counts: Array<{ textures: number; attributes: number }> = [];
            for (let round = 0; round < 5; round++) {
                mrm.setVirtualShadowMaps(true);
                mrm.render(ctx.renderer, scene, camera, true);
                mrm.render(ctx.renderer, scene, camera, true);
                await waitForGpu(ctx.device);
                assert.strictEqual(mrm.getVirtualShadowMapSystem()!.updateCount, 2);
                mrm.setVirtualShadowMaps(false);
                mrm.render(ctx.renderer, scene, camera, true);
                await waitForGpu(ctx.device);
                assert.isUndefined(mrm.getVirtualShadowMapSystem());
                counts.push({
                    textures: ctx.renderer.info.memory.textures,
                    attributes: ctx.renderer.info.memory.attributes
                });
            }
            // Round 0 pays the one-time pipeline/CSM allocations; from round 1 on the counts
            // must be stable (the VSM buffers are released with the view).
            for (let round = 2; round < counts.length; round++) {
                assert.deepEqual(
                    counts[round],
                    counts[1],
                    `round ${round} grew GPU memory: ${JSON.stringify(counts)}`
                );
            }
            ctx.errors.assertNone("integration C1");
        } finally {
            mrm.viewRenderManager = undefined;
            vrm.dispose();
        }
    });
});
