/* Copyright (C) 2025 flywave.gl contributors */

//    Mocha discourages using arrow functions, see https://mochajs.org/#arrow-functions

import { expect } from "chai";
import { PhysicalLightingModel } from "three/webgpu";

import { FlywaveStandardMaterial } from "../src/FlywaveStandardMaterial";
import { TwoSidedFoliageLightingModel } from "../src/TwoSidedFoliageLightingModel";

describe("FlywaveStandardMaterial foliage shading (UE Two Sided Foliage)", function () {
    describe("#constructor()", function () {
        it("defaults to the standard lighting model", function () {
            const material = new FlywaveStandardMaterial();
            expect(material.foliage).to.equal(false);
            expect(material.setupLightingModel()).to.be.instanceOf(PhysicalLightingModel);
            expect(material.setupLightingModel()).not.to.be.instanceOf(
                TwoSidedFoliageLightingModel
            );
        });

        it("uses the Two Sided Foliage lighting model when marked as foliage", function () {
            const material = new FlywaveStandardMaterial({ foliage: true });
            expect(material.foliage).to.equal(true);
            expect(material.setupLightingModel()).to.be.instanceOf(TwoSidedFoliageLightingModel);
        });
    });

    describe("masked alpha cutoff", function () {
        it("keeps the fixed alphaTest cutoff (no per-mip threshold fade node)", function () {
            const material = new FlywaveStandardMaterial({
                alphaTest: 0.5,
                alphaCoverage: { texture: {} as any, uvChannel: 0 }
            });
            expect(material.alphaTest).to.equal(0.5);
            expect(material.alphaTestNode).to.equal(null);
        });
    });

    describe("#clone()", function () {
        it("keeps the foliage flag and the lighting model on nanite batch/resolve clones", function () {
            const material = new FlywaveStandardMaterial({ foliage: true });
            const clone = material.clone();
            expect(clone.foliage).to.equal(true);
            expect(clone.setupLightingModel()).to.be.instanceOf(TwoSidedFoliageLightingModel);
        });
    });

    describe("#customProgramCacheKey()", function () {
        it("separates foliage and non-foliage program caches", function () {
            const foliage = new FlywaveStandardMaterial({ foliage: true });
            const plain = new FlywaveStandardMaterial();
            expect(foliage.customProgramCacheKey()).not.to.equal(plain.customProgramCacheKey());
        });
    });
});
