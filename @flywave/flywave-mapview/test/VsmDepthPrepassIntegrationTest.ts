/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Integration tests for the VSM depth pre-pass opt-in path:
 * `MapRenderingManager.setVirtualShadowMapDepthPrepass` -> `ViewRenderManager`.
 *
 * Verifies that the default is strictly off (no pre-pass object, no hook), that
 * enabling installs a pre-pass whose source becomes valid on the next rendered frame,
 * and that disabling removes it again. The main pass output is compared through the
 * real VRM pipeline with the pre-pass off vs on.
 */

import { assert } from "chai";
import { color } from "three/tsl";
import {
    BoxGeometry,
    Mesh,
    MeshBasicNodeMaterial,
    RenderTarget,
    Scene,
    UnsignedByteType
} from "three/webgpu";

import { MapRenderingManager } from "../src/composing/MapRenderingManager";
import { ViewRenderManager } from "../src/composing/vrm/ViewRenderManager";
import { VsmDepthPrepass } from "../src/composing/vsm/VsmDepthPrepass";
import {
    type IVsmTestContext,
    createPerspectiveCamera,
    createVsmDepthTestContext,
    disposeVsmDepthTestContext,
    readTextureChannelR,
    waitForGpu
} from "./VsmDepthPrepassTestUtils";

type VsmHost = ViewRenderManager & { vsmDepthPrepass?: VsmDepthPrepass };

function configureVrm(vrm: ViewRenderManager): void {
    vrm.config.antialiasing = "none";
    vrm.config.toneMappingMode = "none";
    vrm.config.lensFlare.enabled = false;
    vrm.config.autoExposure.enabled = false;
}

describe("VsmDepthPrepass integration", function () {
    this.timeout(300000);

    let context: IVsmTestContext | null = null;

    before(async function () {
        this.timeout(180000);
        context = await createVsmDepthTestContext(96, 96);
        if (context === null) this.skip();
    });

    after(() => {
        disposeVsmDepthTestContext(context);
        context = null;
    });

    it("opens and closes the opt-in without changing the picture", async () => {
        const ctx = context!;
        const vrm = new ViewRenderManager(ctx.renderer);
        configureVrm(vrm);
        const mrm = new MapRenderingManager(96, 96, undefined);
        mrm.viewRenderManager = vrm;

        const scene = new Scene();
        const material = new MeshBasicNodeMaterial();
        material.colorNode = color(0x88aa88);
        scene.add(new Mesh(new BoxGeometry(2, 2, 2), material));
        const camera = createPerspectiveCamera();

        const host = vrm as VsmHost;
        try {
            // Default: strictly off.
            assert.isUndefined(mrm.getVirtualShadowMapDepthSource());
            assert.isUndefined(host.vsmDepthPrepass);
            mrm.render(ctx.renderer, scene, camera, true);
            await waitForGpu(ctx.device);
            assert.isUndefined(mrm.getVirtualShadowMapDepthSource());
            assert.isUndefined(host.vsmDepthPrepass);
            assert.isUndefined(
                (vrm as unknown as { vsmDepthPrepass?: VsmDepthPrepass }).vsmDepthPrepass
            );

            // Capture the VRM output with the pre-pass off.
            const output = new RenderTarget(96, 96, {
                type: UnsignedByteType,
                depthBuffer: true
            });
            try {
                ctx.renderer.setRenderTarget(output);
                mrm.render(ctx.renderer, scene, camera, true);
                ctx.renderer.setRenderTarget(null);
                await waitForGpu(ctx.device);
                const offPixels = await readTextureChannelR(ctx.renderer, output.texture, 96, 96);

                // Enable: the pre-pass exists from the next render on.
                mrm.setVirtualShadowMapDepthPrepass(true);
                mrm.render(ctx.renderer, scene, camera, true);
                await waitForGpu(ctx.device);
                const source = mrm.getVirtualShadowMapDepthSource();
                assert.isDefined(source);
                assert.instanceOf(host.vsmDepthPrepass, VsmDepthPrepass);
                assert.isTrue(source!.valid);
                assert.isTrue(source!.isCurrentFrame);
                assert.strictEqual(source!.tier, "prepass");

                // Second enabled frame exercises the RenderPipeline callback path
                // (the first frame after a build has no callback slot yet).
                mrm.render(ctx.renderer, scene, camera, true);
                await waitForGpu(ctx.device);
                assert.isTrue(source!.valid);
                assert.strictEqual(source!.tier, "prepass");

                // Main pass output must be unchanged with the pre-pass on.
                ctx.renderer.setRenderTarget(output);
                mrm.render(ctx.renderer, scene, camera, true);
                ctx.renderer.setRenderTarget(null);
                await waitForGpu(ctx.device);
                const onPixels = await readTextureChannelR(ctx.renderer, output.texture, 96, 96);
                assert.strictEqual(onPixels.length, offPixels.length);
                for (let i = 0; i < onPixels.length; i++) {
                    if (onPixels[i] !== offPixels[i]) {
                        assert.fail(`VRM output changed at pixel ${i}`);
                    }
                }
            } finally {
                output.dispose();
            }

            // Disable: the hook and the source disappear.
            mrm.setVirtualShadowMapDepthPrepass(false);
            assert.isUndefined(mrm.getVirtualShadowMapDepthSource());
            assert.isUndefined(host.vsmDepthPrepass);
            mrm.render(ctx.renderer, scene, camera, true);
            await waitForGpu(ctx.device);
            assert.isUndefined(mrm.getVirtualShadowMapDepthSource());

            await new Promise(resolve => setTimeout(resolve, 30));
            ctx.errors.assertNone("opt-in integration");
        } finally {
            mrm.viewRenderManager = undefined;
            vrm.dispose();
        }
    });
});
