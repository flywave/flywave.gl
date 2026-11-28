/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import { CloudLayers } from "../../src/clouds/CloudLayer";
import { ShapeDetailOverride } from "../../src/clouds/ShapeDetailOverride";

const amounts = (layers: CloudLayers): number[] => layers.map(layer => layer.shapeDetailAmount);

/** A stack with distinct amounts per slot, including an explicit 0 (cirrus). */
function makeLayers(): CloudLayers {
    return new CloudLayers([
        { altitude: 1400, height: 900, shapeDetailAmount: 0.7 },
        { altitude: 3000, height: 800, shapeDetailAmount: 0.35 },
        { altitude: 7500, height: 500, shapeDetailAmount: 0 },
        { altitude: 9000, height: 600, shapeDetailAmount: 1 }
    ]);
}

describe("ShapeDetailOverride（CloudConfig.shapeDetail 运行时开关）", function () {
    it("关闭把各层清零，重新开启恢复到关闭前的值", function () {
        const layers = makeLayers();
        const override = new ShapeDetailOverride();
        override.apply(layers, false);
        expect(amounts(layers)).to.deep.equal([0, 0, 0, 0]);
        expect(override.active).to.equal(true);
        override.apply(layers, true);
        expect(amounts(layers)).to.deep.equal([0.7, 0.35, 0, 1]);
        expect(override.active).to.equal(false);
    });

    it("显式 0 的层恢复后仍是 0（不会被默认值顶成 1）", function () {
        const layers = makeLayers();
        const override = new ShapeDetailOverride();
        override.apply(layers, false);
        override.apply(layers, true);
        expect(layers[2].shapeDetailAmount).to.equal(0);
    });

    it("对未压制的层，开启是空操作（不改动任何层）", function () {
        const layers = makeLayers();
        const before = amounts(layers);
        new ShapeDetailOverride().apply(layers, true);
        expect(amounts(layers)).to.deep.equal(before);
    });

    it("重复关闭 / 重复开启幂等，且不会把清零值当成用户值缓存", function () {
        const layers = makeLayers();
        const override = new ShapeDetailOverride();
        override.apply(layers, false);
        override.apply(layers, false);
        override.apply(layers, true);
        override.apply(layers, true);
        expect(amounts(layers)).to.deep.equal([0.7, 0.35, 0, 1]);
    });

    it("新 layers 应用后旧缓存失效：恢复不会用旧栈的值覆盖新栈", function () {
        const layers = makeLayers();
        const override = new ShapeDetailOverride();
        override.apply(layers, false);
        layers.replace([
            { altitude: 2000, height: 500, shapeDetailAmount: 0.2 },
            { altitude: 6000, height: 400, shapeDetailAmount: 0.9 }
        ]);
        override.reset();
        override.apply(layers, true);
        expect(amounts(layers)).to.deep.equal([0.2, 0.9, 1, 1]);
    });

    it("CloudRenderNode 的调用顺序：先 layers 后开关，开关 false 压过新栈", function () {
        const layers = new CloudLayers(CloudLayers.DEFAULT);
        const override = new ShapeDetailOverride();
        layers.replace([{ altitude: 1400, height: 900, shapeDetailAmount: 0.5 }]);
        override.reset();
        override.apply(layers, false);
        expect(amounts(layers)).to.deep.equal([0, 0, 0, 0]);
        layers.replace([{ altitude: 1400, height: 900, shapeDetailAmount: 0.5 }]);
        override.reset();
        override.apply(layers, false);
        override.apply(layers, true);
        expect(amounts(layers)).to.deep.equal([0.5, 1, 1, 1]);
    });
});
