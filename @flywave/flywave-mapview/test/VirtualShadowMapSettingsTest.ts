/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import {
    GetVirtualShadowMapCvarDefault,
    ShadowQualityPresets,
    VirtualShadowMapCvars,
    VirtualShadowMapDefaultCvarValues
} from "../src/composing/vsm/VirtualShadowMapSettings";

/**
 * Values are transcribed from the UE 5.8.4 CVar declarations and from
 * Engine/Config/BaseScalability.ini [ShadowQuality@0..3] / [ShadowQuality@Cine] (:132-314).
 */
describe("VirtualShadowMapSettings", function () {
    it("records the declared default of every phase-1 CVar", function () {
        const Expectations: Record<string, number | boolean> = {
            "r.Shadow.Virtual.Enable": 0,
            "r.Shadow.Virtual.MaxPhysicalPages": 2048,
            "r.Shadow.Virtual.DeferredInvalidationBudget": -1,
            "r.Shadow.Virtual.Clipmap.FirstLevel": 6,
            "r.Shadow.Virtual.Clipmap.LastLevel": 22,
            "r.Shadow.Virtual.Clipmap.FirstCoarseLevel": 15,
            "r.Shadow.Virtual.Clipmap.LastCoarseLevel": 18,
            "r.Shadow.Virtual.Clipmap.ZRangeScale": 1000.0,
            "r.Shadow.Virtual.Clipmap.MinCameraViewportWidth": 0,
            "r.Shadow.Virtual.Clipmap.WPODisableDistance": 1,
            "r.Shadow.Virtual.Clipmap.WPODisableDistance.LodBias": 3,
            "r.Shadow.Virtual.Clipmap.CullDynamicTightly": true,
            "r.Shadow.Virtual.ResolutionLodBiasDirectional": 0.0,
            "r.Shadow.Virtual.ResolutionLodBiasDirectionalMoving": 0.0,
            "r.Shadow.Virtual.ResolutionLodBiasLocal": 0.0,
            "r.Shadow.Virtual.ResolutionLodBiasLocalMoving": 1.0,
            "r.Shadow.Virtual.Cache.ForceInvalidateDirectional": 0,
            "r.Shadow.Virtual.MarkCoarsePagesDirectional": 2,
            "r.Shadow.Virtual.MarkCoarsePagesLocal": 2,
            "r.Shadow.Virtual.UseReceiverMaskDirectional": true,
            "r.Shadow.Virtual.UseReceiverMaskLocal": false,
            "r.Shadow.Virtual.MarkPixelPages": 1,
            "r.Shadow.Virtual.PageMarkingPixelStrideX": 2,
            "r.Shadow.Virtual.PageMarkingPixelStrideY": 2,
            // 0.05f: UE stores the float32 literal
            "r.Shadow.Virtual.PageDilationBorderSizeDirectional": 0.05000000074505806,
            "r.Shadow.Virtual.CullBackfacingPixels": 1,
            "r.Shadow.Virtual.CoarsePagePixelThresholdDynamic": 16.0,
            "r.Shadow.Virtual.CoarsePagePixelThresholdStatic": 1.0,
            "r.Shadow.Virtual.CoarsePagePixelThresholdDynamicNanite": 4.0,
            "r.Shadow.Virtual.NonNanite.IncludeInCoarsePages": 1,
            "r.Shadow.Virtual.Cache": 1,
            "r.Shadow.Virtual.Cache.InvalidateUseHZB": 1,
            "r.Shadow.Virtual.Cache.DeformableMeshesInvalidate": 1,
            "r.Shadow.Virtual.Cache.MaxPageAgeSinceLastRequest": 1000,
            "r.Shadow.Virtual.Cache.MaxLightAgeSinceLastRequest": 10,
            "r.Shadow.Virtual.Cache.FramesStaticThreshold": 100,
            // 0.015f
            "r.Shadow.Virtual.ScreenRayLength": 0.014999999664723873,
            "r.Shadow.Virtual.NormalBias": 0.5,
            "r.Shadow.Virtual.UseHZB": 1,
            "r.Shadow.Virtual.SMRT.AdaptiveRayCount": 1,
            "r.Shadow.Virtual.SMRT.RayCountDirectional": 7,
            "r.Shadow.Virtual.SMRT.SamplesPerRayDirectional": 8,
            "r.Shadow.Virtual.SMRT.RayCountLocal": 7,
            "r.Shadow.Virtual.SMRT.SamplesPerRayLocal": 8
        };

        for (const Name of Object.keys(Expectations)) {
            expect(
                GetVirtualShadowMapCvarDefault(Name as keyof typeof VirtualShadowMapCvars)
            ).to.equal(Expectations[Name], Name);
            expect(VirtualShadowMapDefaultCvarValues[Name]).to.equal(Expectations[Name], Name);
        }
    });

    it("gives every CVar a declaration site", function () {
        for (const Name of Object.keys(VirtualShadowMapCvars)) {
            const Declaration =
                VirtualShadowMapCvars[Name as keyof typeof VirtualShadowMapCvars].Declaration;
            // e.g. "VirtualShadowMapClipmap.cpp:57-62"
            expect(Declaration).to.match(/\.cpp:\d+(-\d+)?$/);
        }
    });

    it("matches the five ShadowQuality scalability presets (BaseScalability.ini:132-314)", function () {
        expect(Object.keys(ShadowQualityPresets)).to.deep.equal([
            "ShadowQuality_0",
            "ShadowQuality_1",
            "ShadowQuality_2",
            "ShadowQuality_3",
            "ShadowQuality_Cine"
        ]);

        expect(ShadowQualityPresets.ShadowQuality_0.Section).to.equal("[ShadowQuality@0]");
        expect(ShadowQualityPresets.ShadowQuality_1.Section).to.equal("[ShadowQuality@1]");
        expect(ShadowQualityPresets.ShadowQuality_2.Section).to.equal("[ShadowQuality@2]");
        expect(ShadowQualityPresets.ShadowQuality_3.Section).to.equal("[ShadowQuality@3]");
        expect(ShadowQualityPresets.ShadowQuality_Cine.Section).to.equal("[ShadowQuality@Cine]");

        const MaxPhysicalPages = Object.keys(ShadowQualityPresets).map(
            Preset => ShadowQualityPresets[Preset].Overrides["r.Shadow.Virtual.MaxPhysicalPages"]
        );
        expect(MaxPhysicalPages).to.deep.equal([512, 512, 2048, 4096, 8192]);

        const DirectionalBias = Object.keys(ShadowQualityPresets).map(
            Preset =>
                ShadowQualityPresets[Preset].Overrides[
                    "r.Shadow.Virtual.ResolutionLodBiasDirectional"
                ]
        );
        expect(DirectionalBias).to.deep.equal([0.0, 0.0, 0.0, -1.5, -1.5]);

        const RayCountDirectional = Object.keys(ShadowQualityPresets).map(
            Preset =>
                ShadowQualityPresets[Preset].Overrides["r.Shadow.Virtual.SMRT.RayCountDirectional"]
        );
        expect(RayCountDirectional).to.deep.equal([0, 4, 8, 8, 16]);

        const MarkCoarsePagesLocal = Object.keys(ShadowQualityPresets).map(
            Preset =>
                ShadowQualityPresets[Preset].Overrides["r.Shadow.Virtual.MarkCoarsePagesLocal"]
        );
        expect(MarkCoarsePagesLocal).to.deep.equal([2, 2, 2, 1, 1]);
    });

    it("only overrides CVars that the declaration table knows about", function () {
        for (const PresetName of Object.keys(ShadowQualityPresets)) {
            const Overrides = ShadowQualityPresets[PresetName].Overrides;
            for (const CvarName of Object.keys(Overrides)) {
                expect(
                    VirtualShadowMapDefaultCvarValues[CvarName],
                    `${PresetName} overrides unknown ${CvarName}`
                ).to.not.equal(undefined);
            }
        }
    });
});
