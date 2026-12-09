/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import { uniform, vec4 } from "three/tsl";

import BloomNode from "../src/tsl/BloomNode";

/**
 * Structural guard for the compact bloom: the old UnrealBloom port allocated
 * five horizontal + five vertical mip targets and ran twelve full-screen
 * passes. The compact implementation must stay at three targets (bright,
 * down, out) so a future edit does not silently re-introduce the pass chain.
 */
describe("BloomNode（compact bloom）", function () {
    it("只有 bright/down/out 三个 RT，且不再有旧 mip 字段", function () {
        const node = new BloomNode(uniform(vec4(1, 1, 1, 1)), 1, 0.5, 0.1) as any;

        assert.isDefined(node._renderTargetBright);
        assert.isDefined(node._renderTargetDown);
        assert.isDefined(node._renderTargetOut);
        assert.isUndefined(node._nMips);
        assert.isUndefined(node._renderTargetsHorizontal);
        assert.isUndefined(node._renderTargetsVertical);

        node.dispose();
    });

    it("bright/down/out 分辨率为 1/2、1/8、1/4", function () {
        const node = new BloomNode(uniform(vec4(1, 1, 1, 1))) as any;
        node.setSize(1280, 640);

        assert.equal(node._renderTargetBright.width, 640);
        assert.equal(node._renderTargetBright.height, 320);
        assert.equal(node._renderTargetDown.width, 160);
        assert.equal(node._renderTargetDown.height, 80);
        assert.equal(node._renderTargetOut.width, 320);
        assert.equal(node._renderTargetOut.height, 160);

        node.dispose();
    });
});
