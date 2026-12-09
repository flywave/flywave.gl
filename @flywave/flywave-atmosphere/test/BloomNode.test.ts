/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import { uniform, vec4 } from "three/tsl";

import BloomNode from "../src/tsl/BloomNode";

/**
 * The compact pass reduction fuses the mip composite into the downstream
 * material: the node still owns five separable blur levels (bright + H + V
 * each), but there must be no standalone composite material or composite
 * texture output. A future edit that re-introduces the composite pass should
 * fail here.
 */
describe("BloomNode（composite 融合）", function () {
    it("保留 5 级 mip，但没有独立 composite 材质/输出纹理", function () {
        const node = new BloomNode(uniform(vec4(1, 1, 1, 1)), 1, 0.5, 0.1) as any;

        assert.equal(node._nMips, 5);
        assert.lengthOf(node._renderTargetsHorizontal, 5);
        assert.lengthOf(node._renderTargetsVertical, 5);
        assert.isNull(node._compositeMaterial);
        assert.isUndefined(node._textureOutput);
        assert.isUndefined(node.getTextureNode);

        node.dispose();
    });
});
