/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { texture, vec4 } from "three/tsl";
import { RenderTarget } from "three/webgpu";

import { AerialPerspectiveNode } from "../../src/atmosphere/AerialPerspectiveNode";
import { CloudRenderNode } from "../../src/atmosphere/CloudRenderNode";

/**
 * The cloud resolve ping-pongs two buffers: after every pass the frame just
 * rendered is in one buffer and the next pass writes the other. Whoever
 * samples the clouds has to follow that swap every frame.
 *
 * Regression guards for a defect measured on three r187 (2026-12-13): the
 * aerial node raised `needsUpdate` on every swap, which bumped its `version`
 * twice a frame without re-running `setup` (0 setups in 120 frames). The
 * shader kept the buffer bound at the first build, so the overlay refreshed
 * every other frame — a pan moved the clouds in two-frame steps (−8 px, 0 px,
 * −8 px, ...) while the terrain moved every frame.
 */

function makeAerial(): AerialPerspectiveNode {
    const depth = new RenderTarget(4, 4);
    return new AerialPerspectiveNode("CAMERA", vec4(0), texture(depth.texture));
}

/** A resolved frame: colour + shadow length, as CloudRenderNode's targets are laid out. */
function makeCloudFrame(): RenderTarget {
    const rt = new RenderTarget(4, 4, { count: 2 });
    rt.textures[0].name = "color";
    rt.textures[1].name = "shadowLength";
    return rt;
}

describe("AerialPerspectiveNode cloud buffer binding（云缓冲双缓冲重绑）", function () {
    it("re-binds a swapped buffer through the same texture node, without touching the graph", function () {
        const node = makeAerial();
        const first = makeCloudFrame();
        const second = makeCloudFrame();
        node.setCloudOverlay(first.textures[0]);
        node.setCloudShadowLength(first.textures[1]);
        const version = node.version;
        const state = node as unknown as {
            m_cloudOverlayTextureNode: { value: unknown };
            m_cloudShadowLengthTextureNode: { value: unknown };
        };
        const overlayNode = state.m_cloudOverlayTextureNode;
        const shadowNode = state.m_cloudShadowLengthTextureNode;
        expect(overlayNode.value).to.equal(first.textures[0]);
        expect(shadowNode.value).to.equal(first.textures[1]);

        // The swap of the next frame: new texture objects, same graph.
        node.setCloudOverlay(second.textures[0]);
        node.setCloudShadowLength(second.textures[1]);

        expect(state.m_cloudOverlayTextureNode, "the node stays in the graph").to.equal(
            overlayNode
        );
        expect(state.m_cloudShadowLengthTextureNode).to.equal(shadowNode);
        expect(overlayNode.value, "the shader now samples the new buffer").to.equal(
            second.textures[0]
        );
        expect(shadowNode.value).to.equal(second.textures[1]);
        expect(node.version, "a swap is a binding update, not a graph change").to.equal(version);

        // ... and back: that is the every-frame ping-pong.
        node.setCloudOverlay(first.textures[0]);
        node.setCloudShadowLength(first.textures[1]);
        expect(overlayNode.value).to.equal(first.textures[0]);
        expect(shadowNode.value).to.equal(first.textures[1]);
        expect(node.version).to.equal(version);
    });

    it("only the presence of an input is a graph change", function () {
        const node = makeAerial();
        const version = node.version;
        const frame = makeCloudFrame();

        node.setCloudOverlay(frame.textures[0]);
        expect(node.version, "absent → present adds the composite").to.equal(version + 1);
        node.setCloudShadowLength(frame.textures[1]);
        expect(node.version, "absent → present adds the god rays").to.equal(version + 2);

        node.setCloudOverlay(frame.textures[0]);
        expect(node.version, "the same texture again is a no-op").to.equal(version + 2);

        node.setCloudOverlay(null);
        expect(node.version, "present → absent removes the composite").to.equal(version + 3);
        node.setCloudOverlay(null);
        expect(node.version).to.equal(version + 3);
    });

    it("compositeCloudOverlay is on unless the graph turns it off", function () {
        // The upscaler graph composites the overlay after the upscaler instead
        // and clears this on its aerial instance.
        expect(makeAerial().compositeCloudOverlay).to.equal(true);
    });
});

describe("CloudRenderNode output accessors（云节点对外输出的是刚渲染完的那一帧）", function () {
    it("hand out the frame just resolved, not the buffer the next pass is about to write", function () {
        const depth = new RenderTarget(4, 4);
        const clouds = new CloudRenderNode(vec4(0), texture(depth.texture));
        const state = clouds as unknown as { resolveRT: RenderTarget; historyRT: RenderTarget };
        // The end of CloudRenderNode.renderCloudTargets: after the resolve pass
        // wrote `resolveRT`, the two targets trade places.
        const swap = (): void => {
            const written = state.resolveRT;
            state.resolveRT = state.historyRT;
            state.historyRT = written;
        };

        const first = state.resolveRT;
        swap();
        expect(clouds.overlayTexture).to.equal(first.textures[0]);
        expect(clouds.shadowLengthTexture).to.equal(first.textures[1]);

        const second = state.resolveRT;
        expect(second, "the next pass writes the other buffer").to.not.equal(first);
        swap();
        expect(clouds.overlayTexture).to.equal(second.textures[0]);
        expect(clouds.shadowLengthTexture).to.equal(second.textures[1]);
        expect(clouds.overlayTexture, "stale by now").to.not.equal(first.textures[0]);

        swap();
        expect(clouds.overlayTexture, "back to the first buffer, freshly written").to.equal(
            first.textures[0]
        );
    });
});
