/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import { StarsNodeMaterial } from "../src/atmosphere/StarsNodeMaterial";

describe("StarsNodeMaterial defaults（星空点尺寸与强度）", function () {
    it("pointSize 假定的像素面积必须等于真正光栅化的点尺寸", function () {
        // pointSize 只进入立体角公式（把一颗星的通量摊到多大面积上），不改变
        // 绘制尺寸；两者不一致时调大 pointSize 只会把点调暗，不会把点画大
        // （2026-11-10 把 pointSize 调到 6 而 size 仍是 1，就是这么错的）。
        const material = new StarsNodeMaterial();
        expect(material.size).to.equal(1);
        expect(material.sizeAttenuation).to.equal(false);
        expect(material.pointSize.value).to.equal(material.size);
    });

    it("默认强度与主题文档一致（atmosphere.stars.intensity @default 5e5）", function () {
        const material = new StarsNodeMaterial();
        expect(material.intensity.value).to.equal(5e5);
    });
});
