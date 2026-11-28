/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import {
    GROUND_ALBEDO,
    isGroundBounceActive,
    SUN_ANGULAR_RADIUS_EARTH,
    sunPenumbraTexels
} from "../../src/clouds/sunPenumbra";

describe("isGroundBounceActive（地面反照开关）", function () {
    it("只有开关打开且缩放、步数都非零时才生效", function () {
        const cases: ReadonlyArray<[boolean, number, number, boolean]> = [
            // off by default, whatever the parameters
            [false, 1, 3, false],
            [false, 2, 5, false],
            // on, with the "high" preset values
            [true, 1, 3, true],
            // zero iterations (the "low" preset) means no march to the ground
            [true, 1, 0, false],
            [true, 0, 3, false],
            [true, 0, 0, false],
            [true, 2, 1, true]
        ];
        for (const [enabled, scale, iterations, expected] of cases) {
            expect(
                isGroundBounceActive(enabled, scale, iterations),
                `${enabled}/${scale}/${iterations}`
            ).to.equal(expected);
        }
    });

    it("反照率常量与参考实现一致", function () {
        expect(GROUND_ALBEDO).to.equal(0.3);
    });
});

describe("sunPenumbraTexels（太阳角大小带来的半影宽度，单位：阴影图纹素）", function () {
    // cascade 0 of a 100 km shadow window: 2 × 9.19 km / 512
    const texel = 36;
    const at = (alpha: number, distance: number): number =>
        sunPenumbraTexels(alpha, distance, texel);

    it("真实太阳角大小（默认值）下不加宽", function () {
        expect(at(SUN_ANGULAR_RADIUS_EARTH, 2000)).to.equal(0);
        expect(at(0.001, 2000)).to.equal(0);
    });

    it("只计超出真实太阳的部分，并与到云的距离成正比", function () {
        const tenTimes = 10 * SUN_ANGULAR_RADIUS_EARTH;
        const expected =
            (2 * (Math.tan(tenTimes) - Math.tan(SUN_ANGULAR_RADIUS_EARTH)) * 2000) / texel;
        expect(at(tenTimes, 2000)).to.approximately(expected, 1e-9);
        expect(at(tenTimes, 4000)).to.approximately(2 * expected, 1e-9);
        // an illustrative magnitude: ~4.6 texels for a cloud 2 km up
        expect(expected).to.be.within(4, 5.5);
    });

    it("随角大小单调增加", function () {
        let previous = -1;
        for (let k = 1; k <= 12; k++) {
            const value = at(k * SUN_ANGULAR_RADIUS_EARTH, 2000);
            expect(value).to.be.above(previous);
            previous = value;
        }
    });

    it("距离为负（在云上方）按 0 计；纹素越大加宽越小", function () {
        expect(at(0.05, -100)).to.equal(0);
        expect(sunPenumbraTexels(0.05, 2000, 268)).to.be.below(sunPenumbraTexels(0.05, 2000, 36));
    });
});
