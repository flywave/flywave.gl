/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import type { QualityPreset, QualityPresetConfig } from "../../src/clouds/QualityPresets";

import {
    clampShadowCascadeCount,
    DEFAULT_SHADOW_MAP_SIZE,
    lightShaftIterations,
    MAX_SHADOW_CASCADE_COUNT,
    MAX_SHADOW_MAP_SIZE,
    MIN_SHADOW_MAP_SIZE,
    qualityPresets,
    type QualityPreset,
    snapShadowMapSize
} from "../../src/clouds/QualityPresets";

describe("QualityPresets（云质量预设）", function () {
    it("四个预设全部存在", function () {
        expect(Object.keys(qualityPresets).sort()).to.deep.equal([
            "high",
            "low",
            "medium",
            "ultra"
        ]);
    });

    it("high 基准值（文档化数值，改动即破坏兼容）", function () {
        const p = qualityPresets.high;
        expect(p.resolutionScale).to.equal(1);
        expect(p.hazeEnabled).to.equal(true);
        expect(p.accuratePhaseFunction).to.equal(false);
        expect(p.maxIterationCount).to.equal(500);
        expect(p.minStepSize).to.equal(50);
        expect(p.maxStepSize).to.equal(1000);
        expect(p.maxRayDistance).to.equal(2e5);
        expect(p.perspectiveStepScale).to.equal(1.01);
        expect(p.minDensity).to.equal(1e-5);
        expect(p.minExtinction).to.equal(1e-5);
        expect(p.minTransmittance).to.equal(1e-2);
        expect(p.maxIterationCountToGround).to.equal(3);
        expect(p.maxIterationCountToSun).to.equal(2);
        expect(p.shadowCascadeCount).to.equal(3);
        expect(p.shadowMapSize).to.equal(512);
        expect(p.shadowMaxIterationCount).to.equal(50);
        expect(p.shadowMinStepSize).to.equal(100);
        // 200 m with about 8 samples across the shell: indistinguishable from
        // 100 m in the cloud image at 25-35% less frame time; 100 m again for
        // thin shells and high sun, where 200 m thins the shadows.
        expect(p.shadowMaxStepSize).to.equal(200);
        expect(p.shadowSamplesPerShell).to.equal(8);
        expect(p.shadowMinTransmittance).to.equal(1e-4);
        expect(p.maxShadowLengthIterationCount).to.equal(500);
        expect(p.minShadowLengthStepSize).to.equal(50);
        expect(p.maxShadowLengthRayDistance).to.equal(2e5);
    });

    it("low：迭代/级联/影长全面收缩", function () {
        const low = qualityPresets.low;
        const high = qualityPresets.high;
        expect(low.maxIterationCount).to.be.below(high.maxIterationCount);
        expect(low.maxRayDistance).to.be.below(high.maxRayDistance);
        expect(low.shadowCascadeCount).to.be.below(high.shadowCascadeCount);
        expect(low.shadowMapSize).to.be.below(high.shadowMapSize);
        expect(low.shadowMaxIterationCount).to.be.below(high.shadowMaxIterationCount);
        expect(low.maxShadowLengthIterationCount).to.be.below(high.maxShadowLengthIterationCount);
        // Light shafts: longer first steps and shorter rays, on top of the count
        expect(low.minShadowLengthStepSize).to.be.above(high.minShadowLengthStepSize);
        expect(low.maxShadowLengthRayDistance).to.be.below(high.maxShadowLengthRayDistance);
        // Sampling density thresholds are looser (more aggressive early exit)
        expect(low.minDensity).to.be.above(high.minDensity);
        expect(low.minTransmittance).to.be.above(high.minTransmittance);
        // The shadow step keeps its sizing by the iteration cap alone
        expect(low.shadowSamplesPerShell).to.equal(50);
        expect(low.shadowMaxStepSize).to.equal(1000);
    });

    it("medium：介于 low 与 high 之间", function () {
        const medium = qualityPresets.medium;
        const high = qualityPresets.high;
        const low = qualityPresets.low;
        expect(medium.maxIterationCount).to.equal(high.maxIterationCount);
        expect(medium.shadowMapSize).to.equal(qualityPresets.low.shadowMapSize);
        expect(medium.maxShadowLengthIterationCount).to.equal(300);
        expect(medium.maxIterationCountToGround).to.equal(1);
        expect(medium.minShadowLengthStepSize).to.equal(100);
        expect(medium.maxShadowLengthRayDistance).to.equal(1e5);
        // The shadow step keeps its sizing by the iteration cap alone
        expect(medium.shadowSamplesPerShell).to.equal(50);
        expect(medium.shadowMaxStepSize).to.equal(1000);
        // strictly between low and high on both light-shaft parameters
        expect(medium.minShadowLengthStepSize).to.be.within(
            high.minShadowLengthStepSize,
            low.minShadowLengthStepSize
        );
        expect(medium.maxShadowLengthRayDistance).to.be.within(
            low.maxShadowLengthRayDistance,
            high.maxShadowLengthRayDistance
        );
    });

    it("ultra：精确相位函数 + 更小步长，其余继承 high", function () {
        const ultra = qualityPresets.ultra;
        expect(ultra.accuratePhaseFunction).to.equal(true);
        expect(ultra.minStepSize).to.equal(10);
        // The map size is allocated as written, and ultra keeps the high
        // preset's 512 rather than a 1024 that would quadruple the march.
        expect(ultra.shadowMapSize).to.equal(512);
        expect(ultra.maxIterationCount).to.equal(qualityPresets.high.maxIterationCount);
        expect(ultra.maxShadowLengthIterationCount).to.equal(500);
        expect(ultra.shadowSamplesPerShell).to.equal(qualityPresets.high.shadowSamplesPerShell);
        expect(ultra.shadowMaxStepSize).to.equal(qualityPresets.high.shadowMaxStepSize);
        expect(ultra.minShadowLengthStepSize).to.equal(qualityPresets.high.minShadowLengthStepSize);
        expect(ultra.maxShadowLengthRayDistance).to.equal(
            qualityPresets.high.maxShadowLengthRayDistance
        );
    });

    it("所有预设满足数值域不变量（步长/阈值关系）", function () {
        for (const [name, p] of Object.entries(qualityPresets)) {
            expect(p.minStepSize, `${name}.minStepSize`).to.be.at.most(p.maxStepSize);
            expect(p.minStepSize, `${name}.minStepSize>0`).to.be.above(0);
            expect(p.shadowMinStepSize, `${name}.shadowMinStepSize`).to.be.at.most(
                p.shadowMaxStepSize
            );
            expect(p.shadowSamplesPerShell, `${name}.shadowSamplesPerShell`).to.be.above(0);
            expect(p.minTransmittance, `${name}.minTransmittance`).to.be.above(0);
            expect(p.minTransmittance, `${name}.minTransmittance<=1`).to.be.at.most(1);
            expect(p.shadowMinTransmittance, `${name}.shadowMinTransmittance`).to.be.above(0);
            expect(p.maxIterationCountToSun, `${name}.sunMarch`).to.be.at.least(0);
            expect(p.shadowCascadeCount, `${name}.cascades`).to.be.within(1, 4);
            expect(p.minShadowLengthStepSize, `${name}.minShadowLengthStepSize`).to.be.above(0);
            expect(p.maxShadowLengthRayDistance, `${name}.maxShadowLengthRayDistance`).to.be.above(
                p.minShadowLengthStepSize
            );
            // Allocated as written: the preset must not be snapped to another size
            expect(snapShadowMapSize(p.shadowMapSize), `${name}.shadowMapSize`).to.equal(
                p.shadowMapSize
            );
        }
    });
});

describe("阴影步进策略（穿过云层的采样数）", function () {
    // The shader's step for a ray crossing `path` metres of cloud shell: about
    // shadowSamplesPerShell samples, never more steps than the iteration cap
    // asks for, within the step bounds (createShadowMarchClouds in cloudTsl.ts).
    const step = (p: QualityPresetConfig, path: number): number =>
        Math.min(
            p.shadowMaxStepSize,
            Math.max(
                p.shadowMinStepSize,
                path / Math.min(p.shadowSamplesPerShell, p.shadowMaxIterationCount)
            )
        );
    // The sizing before the sample target existed.
    const legacyStep = (p: QualityPresetConfig, path: number): number =>
        Math.min(
            p.shadowMaxStepSize,
            Math.max(p.shadowMinStepSize, path / p.shadowMaxIterationCount)
        );
    // Path through a layer of `thickness` metres when the sun is `elevation` degrees up.
    const path = (thickness: number, elevation: number): number =>
        thickness / Math.sin((elevation * Math.PI) / 180);

    it("high：900 m 层在正午太阳下取 200 m，薄层或高太阳回到 100 m，两者之间平滑过渡", function () {
        const high = qualityPresets.high;
        expect(step(high, path(900, 34))).to.equal(200);
        expect(step(high, path(900, 10))).to.equal(200);
        // A 350 m layer: about 3.5 samples even at the fine step
        expect(step(high, path(350, 83))).to.equal(100);
        expect(step(high, path(350, 34))).to.equal(100);
        // Between the bounds: 8 samples across
        const mid = path(900, 69);
        expect(step(high, mid)).to.be.above(100);
        expect(step(high, mid)).to.be.below(200);
        expect(mid / step(high, mid)).to.approximately(8, 1e-6);
        let previous = 0;
        for (let p = 100; p <= 40000; p += 137) {
            const s = step(high, p);
            expect(s, `path ${p}`).to.be.within(100, 200);
            expect(s, `path ${p}`).to.be.at.least(previous);
            previous = s;
        }
    });

    it("low 与 medium：没有采样目标，步长与改动前逐点一致", function () {
        for (const name of ["low", "medium"] as const) {
            const p = qualityPresets[name];
            for (let path_ = 100; path_ <= 40000; path_ += 97) {
                expect(step(p, path_), `${name} path ${path_}`).to.equal(legacyStep(p, path_));
            }
        }
    });
});

describe("snapShadowMapSize（阴影图尺寸规整到管线能分配的值）", function () {
    it("向下取到 2 的幂并钳制到 [MIN, MAX]；非正/非有限值回退默认", function () {
        const cases: ReadonlyArray<[number, number]> = [
            [-5, DEFAULT_SHADOW_MAP_SIZE],
            [0, DEFAULT_SHADOW_MAP_SIZE],
            [Number.NaN, DEFAULT_SHADOW_MAP_SIZE],
            [Number.NEGATIVE_INFINITY, DEFAULT_SHADOW_MAP_SIZE],
            [Number.POSITIVE_INFINITY, DEFAULT_SHADOW_MAP_SIZE],
            [1e-9, MIN_SHADOW_MAP_SIZE],
            [128, MIN_SHADOW_MAP_SIZE],
            [256, 256],
            [300, 256],
            [511.9, 256],
            [512, 512],
            [600, 512],
            [1023, 512],
            [1024, 1024],
            [1025, MAX_SHADOW_MAP_SIZE],
            [4096, MAX_SHADOW_MAP_SIZE]
        ];
        for (const [value, expected] of cases) {
            expect(snapShadowMapSize(value), `value ${value}`).to.equal(expected);
        }
    });

    it("回退值可指定；结果只会是范围内的 2 的幂", function () {
        expect(snapShadowMapSize(Number.NaN, 256)).to.equal(256);
        expect(snapShadowMapSize(0, 1024)).to.equal(1024);
        for (let value = -4; value <= 2100; value += 37) {
            const size = snapShadowMapSize(value);
            expect(size).to.be.at.least(MIN_SHADOW_MAP_SIZE);
            expect(size).to.be.at.most(MAX_SHADOW_MAP_SIZE);
            expect(Math.log2(size) % 1, `value ${value}`).to.equal(0);
        }
    });

    it("默认值与范围端点自洽", function () {
        expect(snapShadowMapSize(DEFAULT_SHADOW_MAP_SIZE)).to.equal(DEFAULT_SHADOW_MAP_SIZE);
        expect(DEFAULT_SHADOW_MAP_SIZE).to.equal(qualityPresets.high.shadowMapSize);
    });
});

describe("clampShadowCascadeCount（级联数钳制）", function () {
    it("钳制到 [1, MAX]，取整，非有限值回退 MAX", function () {
        const cases: ReadonlyArray<[number, number]> = [
            [-5, 1],
            [0, 1],
            [0.4, 1],
            [1, 1],
            [2, 2],
            [2.6, 3],
            [3, 3],
            [4, 3],
            [99, 3],
            [Number.NaN, 3],
            [Number.POSITIVE_INFINITY, 3]
        ];
        for (const [value, expected] of cases) {
            expect(clampShadowCascadeCount(value), `value ${value}`).to.equal(expected);
        }
        expect(clampShadowCascadeCount(7, 2)).to.equal(2);
    });

    it("MAX 与管线实际渲染的级联数一致", function () {
        expect(MAX_SHADOW_CASCADE_COUNT).to.equal(qualityPresets.high.shadowCascadeCount);
        for (const p of Object.values(qualityPresets)) {
            expect(clampShadowCascadeCount(p.shadowCascadeCount)).to.equal(p.shadowCascadeCount);
        }
    });
});

describe("lightShaftIterations（光柱步数 = 预设值 × 开关）", function () {
    it("开启时等于预设的步数，关闭时恒为 0", function () {
        for (const [name, p] of Object.entries(qualityPresets)) {
            expect(lightShaftIterations(name as QualityPreset, true), name).to.equal(
                p.maxShadowLengthIterationCount
            );
            expect(lightShaftIterations(name as QualityPreset, false), name).to.equal(0);
        }
    });

    it("low 预设重新开启后回到 200 而不是写死的 500", function () {
        expect(lightShaftIterations("low", false)).to.equal(0);
        expect(lightShaftIterations("low", true)).to.equal(200);
    });
});
