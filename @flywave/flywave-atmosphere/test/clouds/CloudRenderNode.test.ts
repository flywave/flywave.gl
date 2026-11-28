/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { float } from "three/tsl";

import { CloudRenderNode } from "../../src/atmosphere/CloudRenderNode";
import { DEFAULT_SHADOW_MAP_SIZE } from "../../src/clouds/QualityPresets";

/**
 * The shadow maps, the ground-shadow atlas that stacks them and the cascade
 * texel snapping all follow the quality preset's map size. The preset used to
 * declare 256/512/1024 while every map was allocated at a fixed 512.
 *
 * The node is driven headless: with the cloud renderer marked ready,
 * setQuality applies a preset without a renderer, and RenderTarget.setSize
 * only records the size.
 */

interface ShadowTarget {
    width: number;
    height: number;
}

interface NodeInternals {
    cloudRenderReady: boolean;
    shadowMRT: ShadowTarget;
    shadowResolvedMRT: ShadowTarget;
    shadowHistoryMRT: ShadowTarget;
    shadowArrayTexture: ShadowTarget;
    cascadedShadowMaps: { mapSize: { x: number; y: number }; cascadeCount: number };
    cloudUniforms: { shadowTexelSize: { value: { x: number; y: number } } };
    _shadowResolveFrameCount: number;
}

const SHADOW_CASCADE_COUNT = 3;

function makeReadyNode(): NodeInternals {
    const node = new CloudRenderNode(float(0)) as unknown as NodeInternals;
    node.cloudRenderReady = true;
    return node;
}

/** Everything that must agree on the map size, as plain arrays. */
function layout(node: NodeInternals): Record<string, unknown> {
    const maps = [node.shadowMRT, node.shadowResolvedMRT, node.shadowHistoryMRT];
    return {
        maps: maps.map(rt => [rt.width, rt.height]),
        atlas: [node.shadowArrayTexture.width, node.shadowArrayTexture.height],
        cascadeMapSize: [node.cascadedShadowMaps.mapSize.x, node.cascadedShadowMaps.mapSize.y],
        texel: [
            node.cloudUniforms.shadowTexelSize.value.x,
            node.cloudUniforms.shadowTexelSize.value.y
        ]
    };
}

function expectedLayout(size: number): Record<string, unknown> {
    return {
        maps: Array.from({ length: 3 }, () => [size, size]),
        atlas: [size, size * SHADOW_CASCADE_COUNT],
        cascadeMapSize: [size, size],
        texel: [1 / size, 1 / size]
    };
}

describe("CloudRenderNode（阴影图尺寸跟随质量预设）", function () {
    it("新建节点按默认尺寸分配三张阴影图与图集", function () {
        expect(layout(makeReadyNode())).to.deep.equal(expectedLayout(DEFAULT_SHADOW_MAP_SIZE));
        expect(DEFAULT_SHADOW_MAP_SIZE).to.equal(512);
    });

    it("low：阴影图、图集、级联纹素对齐与采样纹素尺寸一起缩到 256", function () {
        const node = makeReadyNode();
        node.setQuality("low");
        expect(layout(node)).to.deep.equal(expectedLayout(256));
    });

    it("换尺寸后阴影时域解析重新起步（历史缓冲是按旧尺寸排布的）", function () {
        const node = makeReadyNode();
        node._shadowResolveFrameCount = 7;
        node.setQuality("low");
        expect(node._shadowResolveFrameCount).to.equal(0);
    });

    it("同一尺寸的预设之间切换不重新分配、不打断时域累积", function () {
        const node = makeReadyNode();
        node.setQuality("low");
        node._shadowResolveFrameCount = 9;
        // low and medium share the 256 maps
        node.setQuality("medium");
        expect(layout(node)).to.deep.equal(expectedLayout(256));
        expect(node._shadowResolveFrameCount).to.equal(9);
        // ultra keeps the high preset's 512
        node.setQuality("high");
        node.setQuality("ultra");
        expect(layout(node)).to.deep.equal(expectedLayout(512));
    });

    it("high：回到 512；来回切换后不残留", function () {
        const node = makeReadyNode();
        for (const preset of ["low", "high", "medium", "ultra", "high"] as const) {
            node.setQuality(preset);
        }
        expect(layout(node)).to.deep.equal(expectedLayout(512));
    });
});
