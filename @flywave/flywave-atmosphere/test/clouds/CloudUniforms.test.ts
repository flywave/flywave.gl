/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import { CloudLayers } from "../../src/clouds/CloudLayer";
import { CloudUniforms } from "../../src/clouds/CloudUniforms";
import { DEFAULT_SHADOW_MAP_SIZE, qualityPresets } from "../../src/clouds/QualityPresets";

describe("CloudUniforms（默认层打包）", function () {
    let u: CloudUniforms;
    beforeEach(function () {
        u = new CloudUniforms(new CloudLayers(CloudLayers.DEFAULT));
    });

    it("层几何打包：altitude 与 altitude+height", function () {
        expect(u.minLayerHeights.value.toArray()).to.deep.equal([750, 1000, 7500, 0]);
        expect(u.maxLayerHeights.value.toArray()).to.deep.equal([1400, 2200, 8000, 0]);
    });

    it("层材质标量打包", function () {
        expect(u.densityScales.value.toArray()).to.deep.equal([0.2, 0.2, 0.003, 0.2]);
        expect(u.shapeAmounts.value.toArray()).to.deep.equal([1, 1, 0.4, 1]);
        expect(u.shapeDetailAmounts.value.toArray()).to.deep.equal([1, 1, 0, 1]);
        expect(u.weatherExponents.value.toArray()).to.deep.equal([1, 1, 1, 1]);
        expect(u.shapeAlteringBiases.value.toArray()).to.deep.equal([0.35, 0.35, 0.35, 0.35]);
        expect(u.coverageFilterWidths.value.toArray()).to.deep.equal([0.6, 0.6, 0.5, 0.6]);
    });

    it("密度剖面打包为默认剖面", function () {
        expect(u.densityProfileExpTerms.value.toArray()).to.deep.equal([0, 0, 0, 0]);
        expect(u.densityProfileLinearTerms.value.toArray()).to.deep.equal([0.75, 0.75, 0.75, 0.75]);
        expect(u.densityProfileConstantTerms.value.toArray()).to.deep.equal([
            0.25, 0.25, 0.25, 0.25
        ]);
    });

    it("云层总包络与层间空隙", function () {
        expect(u.minHeight.value).to.equal(750);
        expect(u.maxHeight.value).to.equal(8000);
        expect(u.minIntervalHeights.value.toArray()).to.deep.equal([0, 2200, 0]);
        expect(u.maxIntervalHeights.value.toArray()).to.deep.equal([750, 7500, 0]);
    });

    it("云影包络只统计 shadow=true 且 height>0 的层", function () {
        expect(u.shadowTopHeight.value).to.equal(2200);
        expect(u.shadowBottomHeight.value).to.equal(750);
        expect(u.shadowLayerMask.value.toArray()).to.deep.equal([1, 1, 0, 0]);
    });

    it("units 默认值（m → km，与大气 LUT 单位约定一致）", function () {
        expect(u.worldToUnit.value).to.equal(0.001);
    });
});

describe("CloudUniforms（边界回退）", function () {
    it("全部层 height=0：minHeight 回退为 0", function () {
        const u = new CloudUniforms(
            new CloudLayers([
                { altitude: 100 },
                { altitude: 200 },
                { altitude: 300 },
                { altitude: 400 }
            ])
        );
        expect(u.minHeight.value).to.equal(0);
        expect(u.maxHeight.value).to.equal(0);
        expect(u.shadowTopHeight.value).to.equal(0);
    });

    it("densityScale=0 的层不计入包络", function () {
        const u = new CloudUniforms(
            new CloudLayers([
                { altitude: 100, height: 50, densityScale: 0 },
                { altitude: 200, height: 50, densityScale: 0.2 }
            ])
        );
        expect(u.minHeight.value).to.equal(200);
        expect(u.maxHeight.value).to.equal(250);
    });

    it("无 shadow 层时 shadowBottomHeight 回退为 0", function () {
        const u = new CloudUniforms(
            new CloudLayers([{ altitude: 100, height: 50, shadow: false }])
        );
        expect(u.shadowTopHeight.value).to.equal(0);
        expect(u.shadowBottomHeight.value).to.equal(0);
        expect(u.shadowLayerMask.value.toArray()).to.deep.equal([0, 0, 0, 0]);
    });

    it("自定义层配置后包络正确", function () {
        const u = new CloudUniforms(
            new CloudLayers([
                { altitude: 100, height: 100, shadow: true },
                { altitude: 500, height: 100, shadow: false }
            ])
        );
        expect(u.minHeight.value).to.equal(100);
        expect(u.maxHeight.value).to.equal(600);
        expect(u.shadowTopHeight.value).to.equal(200);
        expect(u.shadowBottomHeight.value).to.equal(100);
        expect(u.shadowLayerMask.value.toArray()).to.deep.equal([1, 0, 0, 0]);
    });
});

describe("CloudUniforms（质量预设与动态更新）", function () {
    it("applyQualityPreset 落地到 uniform.value", function () {
        const u = new CloudUniforms();
        u.applyQualityPreset("low");
        expect(u.maxIterationCount.value).to.equal(200);
        expect(u.minStepSize.value).to.equal(100);
        expect(u.shadowCascadeCount.value).to.equal(2);
        expect(u.maxShadowLengthIterationCount.value).to.equal(200);
        expect(u.minShadowLengthStepSize.value).to.equal(200);
        expect(u.maxShadowLengthRayDistance.value).to.equal(5e4);
        expect(u.hazeEnabled.value).to.equal(1);
        expect(u.shadowSamplesPerShell.value).to.equal(50);
        u.applyQualityPreset("high");
        expect(u.maxIterationCount.value).to.equal(500);
        expect(u.shadowCascadeCount.value).to.equal(3);
        // The shadow step: 100-200 m with about 8 samples across the shell
        expect(u.shadowMinStepSize.value).to.equal(100);
        expect(u.shadowMaxStepSize.value).to.equal(200);
        expect(u.shadowSamplesPerShell.value).to.equal(8);
        u.applyQualityPreset("ultra");
        expect(u.accuratePhaseFunction.value).to.equal(1);
        expect(u.minStepSize.value).to.equal(10);
    });

    it("没应用过预设时，阴影步长由步数上限单独决定（改动前的取法）", function () {
        const u = new CloudUniforms();
        expect(u.shadowSamplesPerShell.value).to.equal(50);
        expect(u.shadowMaxIterationCount.value).to.be.at.most(u.shadowSamplesPerShell.value);
    });

    it("光柱的步数、首步步长、最远追踪距离逐个预设落地，且换来换去不残留", function () {
        const u = new CloudUniforms();
        for (const preset of ["low", "medium", "high", "ultra", "medium"] as const) {
            u.applyQualityPreset(preset);
            const p = qualityPresets[preset];
            expect(u.maxShadowLengthIterationCount.value, `${preset}.iterations`).to.equal(
                p.maxShadowLengthIterationCount
            );
            expect(u.minShadowLengthStepSize.value, `${preset}.step`).to.equal(
                p.minShadowLengthStepSize
            );
            expect(u.maxShadowLengthRayDistance.value, `${preset}.distance`).to.equal(
                p.maxShadowLengthRayDistance
            );
        }
        // high is the reference march: the uniforms' own defaults
        const fresh = new CloudUniforms();
        u.applyQualityPreset("high");
        expect(u.minShadowLengthStepSize.value).to.equal(fresh.minShadowLengthStepSize.value);
        expect(u.maxShadowLengthRayDistance.value).to.equal(fresh.maxShadowLengthRayDistance.value);
    });

    it("阴影纹素尺寸的默认值是默认阴影图尺寸的倒数", function () {
        const u = new CloudUniforms();
        expect(u.shadowTexelSize.value.toArray()).to.deep.equal([
            1 / DEFAULT_SHADOW_MAP_SIZE,
            1 / DEFAULT_SHADOW_MAP_SIZE
        ]);
    });

    it("layers.set + updateLayers 后包络重算（set 是逐层部分更新，其余层保持默认）", function () {
        const u = new CloudUniforms(new CloudLayers(CloudLayers.DEFAULT));
        u.layers.set([{ altitude: 2000, height: 500, shadow: true }]);
        u.updateLayers();
        // Layer 0 is replaced with 2000-2500; layer 1 (1000-2200) and layer 2
        // (7500-8000) keep their defaults
        expect(u.minLayerHeights.value.x).to.equal(2000);
        expect(u.minHeight.value).to.equal(1000);
        expect(u.maxHeight.value).to.equal(8000);
        expect(u.shadowTopHeight.value).to.equal(2500);
        expect(u.shadowBottomHeight.value).to.equal(1000);
    });

    it("关键性能相关默认值（守卫：改动需同步性能审计结论）", function () {
        // With accurateSunSkyLight=1 the primary march queries the atmosphere LUT at
        // every sample (a performance hotspot); with multiScatteringOctaves=8 there are
        // 8 phase function evaluations per sample. These two defaults directly determine
        // the GPU cost of the cloud pass, so any change must be reflected in the
        // performance audit conclusions in docs.
        const u = new CloudUniforms();
        expect(u.accurateSunSkyLight.value).to.equal(1);
        expect(u.multiScatteringOctaves.value).to.equal(8);
        expect(u.turbulenceEnabled.value).to.equal(1);
        expect(u.maxIterationCount.value).to.equal(500);
    });
});

describe("CloudUniforms（第 4 层，alpha 通道）", function () {
    const layerSummary = (u: CloudUniforms): number[] => [
        u.minHeight.value,
        u.maxHeight.value,
        u.shadowBottomHeight.value,
        u.shadowTopHeight.value
    ];

    it("四层全配时第 4 层计入 marching 壳与阴影范围", function () {
        const u = new CloudUniforms(
            new CloudLayers([
                { altitude: 1500, height: 1000, densityScale: 0.2, shadow: true },
                { altitude: 5000, height: 800, densityScale: 0.05, shadow: true },
                { altitude: 9000, height: 600, densityScale: 0.01, shadow: true },
                { channel: "a", altitude: 12000, height: 1500, densityScale: 0.05, shadow: true }
            ])
        );
        // maxHeight/shadowTop at 13500: the fourth layer sits above the other three,
        // so leaving it out of the loops put it outside the march shell for good.
        expect(layerSummary(u)).to.deep.equal([1500, 13500, 1500, 13500]);
        expect(u.shadowLayerMask.value.toArray()).to.deep.equal([1, 1, 1, 1]);
    });

    it("第 4 层在最底层时下移壳底与阴影底", function () {
        // The low layer must sit in slot 3: slots 1 and 2 are left inert.
        const u = new CloudUniforms(
            new CloudLayers([
                { altitude: 3000, height: 1000, densityScale: 0.2, shadow: true },
                {},
                {},
                { channel: "a", altitude: 500, height: 400, densityScale: 0.1, shadow: true }
            ])
        );
        expect(layerSummary(u)).to.deep.equal([500, 4000, 500, 4000]);
    });

    it("只给前三层时结果与以往一致（第 4 槽惰性）", function () {
        const u = new CloudUniforms(
            new CloudLayers([
                { altitude: 1500, height: 1000, densityScale: 0.2, shadow: true },
                { altitude: 5000, height: 800, densityScale: 0.05, shadow: true },
                { altitude: 9000, height: 600, densityScale: 0.01, shadow: false }
            ])
        );
        expect(layerSummary(u)).to.deep.equal([1500, 9600, 1500, 5800]);
    });

    it("第 4 层 shadow=false 不进阴影范围，但仍在 marching 壳内", function () {
        const u = new CloudUniforms(
            new CloudLayers([
                { altitude: 1500, height: 1000, densityScale: 0.2, shadow: true },
                { channel: "a", altitude: 12000, height: 1500, densityScale: 0.05, shadow: false }
            ])
        );
        expect(layerSummary(u)).to.deep.equal([1500, 13500, 1500, 2500]);
    });

    it("replace 后重算：换一套层数包络跟随", function () {
        const u = new CloudUniforms(new CloudLayers(CloudLayers.DEFAULT));
        u.layers.replace([
            { channel: "r", altitude: 1400, height: 900, densityScale: 0.18, shadow: true },
            { channel: "g", altitude: 8000, height: 500, densityScale: 0.02, shadow: false }
        ]);
        u.updateLayers();
        expect(layerSummary(u)).to.deep.equal([1400, 8500, 1400, 2300]);
        // Slots the array does not mention are inert, not the default cirrus.
        expect(u.maxLayerHeights.value.z).to.equal(0);
        expect(u.densityScales.value.z).to.equal(0.2);
    });
});

describe("CloudUniforms（地面反照开关）", function () {
    it("groundBounceEnabled 默认关闭，任何预设都不会打开它", function () {
        const u = new CloudUniforms();
        expect(u.groundBounceEnabled.value).to.equal(0);
        for (const preset of ["low", "medium", "high", "ultra"] as const) {
            u.applyQualityPreset(preset);
            expect(u.groundBounceEnabled.value, preset).to.equal(0);
            // the preset still owns the march length the switch would use
            expect(u.maxIterationCountToGround.value, preset).to.equal(
                qualityPresets[preset].maxIterationCountToGround
            );
        }
    });

    it("每级联阴影纹素世界尺寸默认为 1（无阴影级联时无害）", function () {
        const u = new CloudUniforms();
        expect(u.shadowTexelWorldSizes.map(s => s.value)).to.deep.equal([1, 1, 1, 1]);
    });
});
