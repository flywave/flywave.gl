/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Virtual Shadow Map CVar defaults and ShadowQuality scalability presets (pure data, no wiring).
 *
 * Sources (UE 5.8.4):
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.cpp
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapClipmap.cpp
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapCacheManager.cpp
 *   - Engine/Config/BaseScalability.ini  ([ShadowQuality@0..3] / [ShadowQuality@Cine])
 *
 * Object keys are the literal CVar names so that a `TEXT("r.Shadow...")` line can be matched by
 * name. Every entry records its declaration site (`File:Line`) and the declared default value.
 * Enum-like CVars keep the numeric value UE uses (`bool` -> 0/1 is *not* applied: UE's
 * TAutoConsoleVariable<bool> stores true/false, which is recorded as a boolean here).
 */

export interface VirtualShadowMapCvar {
    /** Declaration file and line range in UE 5.8.4. */
    Declaration: string;
    /** Declared default value. */
    Value: number | boolean;
}

export const VirtualShadowMapCvars = {
    "r.Shadow.Virtual.Enable": {
        Declaration: "VirtualShadowMapArray.cpp:160-171",
        Value: 0
    },
    "r.Shadow.Virtual.MaxPhysicalPages": {
        Declaration: "VirtualShadowMapArray.cpp:173-182",
        Value: 2048
    },
    "r.Shadow.Virtual.DeferredInvalidationBudget": {
        Declaration: "VirtualShadowMapArray.cpp:119-128",
        Value: -1
    },
    "r.Shadow.Virtual.DynamicHZB": {
        Declaration: "VirtualShadowMapArray.cpp:184-190",
        Value: 0
    },
    "r.Shadow.Virtual.PrefilteredDistant": {
        Declaration: "VirtualShadowMapArray.cpp:816-822",
        Value: false
    },
    "r.Shadow.Virtual.UseHZB": {
        Declaration: "VirtualShadowMapArray.cpp:623-629",
        Value: 1
    },
    "r.Shadow.Virtual.CullBackfacingPixels": {
        Declaration: "VirtualShadowMapArray.cpp:470-475",
        Value: 1
    },
    "r.Shadow.Virtual.MarkPixelPages": {
        Declaration: "VirtualShadowMapArray.cpp:411-416",
        Value: 1
    },
    "r.Shadow.Virtual.PageMarkingPixelStrideX": {
        Declaration: "VirtualShadowMapArray.cpp:644-651",
        Value: 2
    },
    "r.Shadow.Virtual.PageMarkingPixelStrideY": {
        Declaration: "VirtualShadowMapArray.cpp:653-658",
        Value: 2
    },
    "r.Shadow.Virtual.PageDilationBorderSizeDirectional": {
        Declaration: "VirtualShadowMapArray.cpp:369-375",
        Value: Math.fround(0.05)
    },
    "r.Shadow.Virtual.PageDilationBorderSizeLocal": {
        Declaration: "VirtualShadowMapArray.cpp:402-408",
        Value: Math.fround(0.05)
    },
    "r.Shadow.Virtual.NonNanite.IncludeInCoarsePages": {
        Declaration: "VirtualShadowMapArray.cpp:438-443",
        Value: 1
    },
    "r.Shadow.Virtual.CoarsePagePixelThresholdDynamic": {
        Declaration: "VirtualShadowMapArray.cpp:505-510",
        Value: Math.fround(16.0)
    },
    "r.Shadow.Virtual.CoarsePagePixelThresholdStatic": {
        Declaration: "VirtualShadowMapArray.cpp:512-518",
        Value: Math.fround(1.0)
    },
    "r.Shadow.Virtual.CoarsePagePixelThresholdDynamicNanite": {
        Declaration: "VirtualShadowMapArray.cpp:520-526",
        Value: Math.fround(4.0)
    },
    "r.Shadow.Virtual.ScreenRayLength": {
        Declaration: "VirtualShadowMapArray.cpp:660-665",
        Value: Math.fround(0.015)
    },
    "r.Shadow.Virtual.NormalBias": {
        Declaration: "VirtualShadowMapArray.cpp:667-672",
        Value: Math.fround(0.5)
    },

    // SMRT (shadow map ray tracing)
    "r.Shadow.Virtual.SMRT.AdaptiveRayCount": {
        Declaration: "VirtualShadowMapArray.cpp:675-679",
        Value: 1
    },
    "r.Shadow.Virtual.SMRT.RayCountLocal": {
        Declaration: "VirtualShadowMapArray.cpp:682-687",
        Value: 7
    },
    "r.Shadow.Virtual.SMRT.SamplesPerRayLocal": {
        Declaration: "VirtualShadowMapArray.cpp:689-694",
        Value: 8
    },
    "r.Shadow.Virtual.SMRT.MaxRayAngleFromLight": {
        Declaration: "VirtualShadowMapArray.cpp:696-703",
        Value: Math.fround(0.03)
    },
    "r.Shadow.Virtual.SMRT.ExtrapolateMaxSlopeLocal": {
        Declaration: "VirtualShadowMapArray.cpp:705-711",
        Value: Math.fround(0.05)
    },
    "r.Shadow.Virtual.SMRT.TexelDitherScaleLocal": {
        Declaration: "VirtualShadowMapArray.cpp:714-720",
        Value: Math.fround(2.0)
    },
    "r.Shadow.Virtual.SMRT.MaxSlopeBiasLocal": {
        Declaration: "VirtualShadowMapArray.cpp:722-727",
        Value: Math.fround(50.0)
    },
    "r.Shadow.Virtual.SMRT.RayCountDirectional": {
        Declaration: "VirtualShadowMapArray.cpp:729-734",
        Value: 7
    },
    "r.Shadow.Virtual.SMRT.SamplesPerRayDirectional": {
        Declaration: "VirtualShadowMapArray.cpp:736-741",
        Value: 8
    },
    "r.Shadow.Virtual.SMRT.ExtrapolateMaxSlopeDirectional": {
        Declaration: "VirtualShadowMapArray.cpp:743-749",
        Value: Math.fround(5.0)
    },
    "r.Shadow.Virtual.SMRT.TexelDitherScaleDirectional": {
        Declaration: "VirtualShadowMapArray.cpp:752-758",
        Value: Math.fround(2.0)
    },
    "r.Shadow.Virtual.SMRT.RayLengthScaleDirectional": {
        Declaration: "VirtualShadowMapArray.cpp:760-766",
        Value: Math.fround(1.5)
    },
    "r.Shadow.Virtual.SMRT.SamplesPerRayHair": {
        Declaration: "VirtualShadowMapArray.cpp:768-773",
        Value: 1
    },

    // Clipmap
    "r.Shadow.Virtual.ResolutionLodBiasDirectional": {
        Declaration: "VirtualShadowMapClipmap.cpp:42-47",
        Value: Math.fround(0.0)
    },
    "r.Shadow.Virtual.ResolutionLodBiasDirectionalMoving": {
        Declaration: "VirtualShadowMapClipmap.cpp:49-55",
        Value: Math.fround(0.0)
    },
    "r.Shadow.Virtual.ResolutionLodBiasLocal": {
        Declaration: "Shadows/ShadowSceneRenderer.cpp:61-66",
        Value: Math.fround(0.0)
    },
    "r.Shadow.Virtual.ResolutionLodBiasLocalMoving": {
        Declaration: "Shadows/ShadowSceneRenderer.cpp:68-74",
        Value: Math.fround(1.0)
    },
    "r.Shadow.Virtual.Clipmap.FirstLevel": {
        Declaration: "VirtualShadowMapClipmap.cpp:57-62",
        Value: 6
    },
    "r.Shadow.Virtual.Clipmap.LastLevel": {
        Declaration: "VirtualShadowMapClipmap.cpp:63-68",
        Value: 22
    },
    "r.Shadow.Virtual.Clipmap.FirstCoarseLevel": {
        Declaration: "VirtualShadowMapClipmap.cpp:70-75",
        Value: 15
    },
    "r.Shadow.Virtual.Clipmap.LastCoarseLevel": {
        Declaration: "VirtualShadowMapClipmap.cpp:77-82",
        Value: 18
    },
    "r.Shadow.Virtual.Clipmap.ZRangeScale": {
        Declaration: "VirtualShadowMapClipmap.cpp:84-89",
        Value: Math.fround(1000.0)
    },
    "r.Shadow.Virtual.Clipmap.MinCameraViewportWidth": {
        Declaration: "VirtualShadowMapClipmap.cpp:91-97",
        Value: 0
    },
    "r.Shadow.Virtual.Clipmap.WPODisableDistance": {
        Declaration: "VirtualShadowMapClipmap.cpp:99-104",
        Value: 1
    },
    "r.Shadow.Virtual.Clipmap.WPODisableDistance.LodBias": {
        Declaration: "VirtualShadowMapClipmap.cpp:106-112",
        Value: 3
    },
    "r.Shadow.Virtual.Clipmap.WPODisableDistance.InvalidateOnScaleChange": {
        Declaration: "VirtualShadowMapCacheManager.cpp:189-196",
        Value: 0
    },
    "r.Shadow.Virtual.Clipmap.CullDynamicTightly": {
        Declaration: "VirtualShadowMapClipmap.cpp:152-158",
        Value: true
    },
    "r.Shadow.Virtual.Cache.ForceInvalidateDirectional": {
        Declaration: "VirtualShadowMapClipmap.cpp:36-40",
        Value: 0
    },
    "r.Shadow.Virtual.MarkCoarsePagesDirectional": {
        Declaration: "VirtualShadowMapClipmap.cpp:142-150",
        Value: 2
    },
    "r.Shadow.Virtual.MarkCoarsePagesLocal": {
        Declaration: "VirtualShadowMapArray.cpp:427-434",
        Value: 2
    },
    "r.Shadow.Virtual.UseReceiverMaskDirectional": {
        Declaration: "VirtualShadowMapClipmap.cpp:160-165",
        Value: true
    },
    "r.Shadow.Virtual.UseReceiverMaskLocal": {
        Declaration: "VirtualShadowMapArray.cpp:775-781",
        Value: false
    },

    // Ortho camera clipmap setup
    "r.Ortho.VSM.EstimateClipmapLevels": {
        Declaration: "VirtualShadowMapClipmap.cpp:114-119",
        Value: true
    },
    "r.Ortho.VSM.ClipmapLODBias": {
        Declaration: "VirtualShadowMapClipmap.cpp:121-126",
        Value: 0
    },
    "r.Ortho.VSM.ProjectViewOrigin": {
        Declaration: "VirtualShadowMapClipmap.cpp:128-133",
        Value: true
    },
    "r.Ortho.VSM.RayCastViewOrigin": {
        Declaration: "VirtualShadowMapClipmap.cpp:135-140",
        Value: true
    },

    // First person shadows
    "r.FirstPerson.Shadow.Virtual.Clipmap.PixelRequestBias": {
        Declaration: "VirtualShadowMapArray.cpp:377-383",
        Value: Math.fround(2.0)
    },
    "r.FirstPerson.Shadow.Virtual.Clipmap.RequestMinLevelClamp": {
        Declaration: "VirtualShadowMapArray.cpp:385-391",
        Value: 8
    },

    // Caching
    "r.Shadow.Virtual.Cache": {
        Declaration: "VirtualShadowMapCacheManager.cpp:97-102",
        Value: 1
    },
    "r.Shadow.Virtual.Cache.InvalidateUseHZB": {
        Declaration: "VirtualShadowMapCacheManager.cpp:104-109",
        Value: 1
    },
    "r.Shadow.Virtual.Cache.DeformableMeshesInvalidate": {
        Declaration: "VirtualShadowMapCacheManager.cpp:111-116",
        Value: 1
    },
    "r.Shadow.Virtual.Cache.MaxPageAgeSinceLastRequest": {
        Declaration: "VirtualShadowMapCacheManager.cpp:128-133",
        Value: 1000
    },
    "r.Shadow.Virtual.Cache.MaxLightAgeSinceLastRequest": {
        Declaration: "VirtualShadowMapCacheManager.cpp:135-140",
        Value: 10
    },
    "r.Shadow.Virtual.Cache.FramesStaticThreshold": {
        Declaration: "VirtualShadowMapCacheManager.cpp:142-147",
        Value: 100
    },
    "r.Shadow.Virtual.Cache.CPUCullInvalidationsOutsideLightRadius": {
        Declaration: "VirtualShadowMapCacheManager.cpp:198-204",
        Value: 1
    }
} as const;

export type VirtualShadowMapCvarName = keyof typeof VirtualShadowMapCvars;

/**
 * Complete CVar state: every declared CVar must be present. Indexing with a string that is not a
 * declared CVar name is a compile error, which is what makes a misspelled key (e.g. a dropped
 * "Disable" in `...WPODisableDistance.InvalidateOnScaleChange`) fail to build instead of silently
 * reading `undefined`.
 */
export type VirtualShadowMapCvarLookup = {
    [Name in VirtualShadowMapCvarName]: number | boolean;
};

/** Returns the declared default value of a VSM CVar. */
export function GetVirtualShadowMapCvarDefault(Name: VirtualShadowMapCvarName): number | boolean {
    return VirtualShadowMapCvars[Name].Value;
}

/**
 * `CVarName -> declared default` lookup, i.e. the console variable state of a fresh process.
 * Phase 1 has no console variable system, so the clipmap reads this table.
 *
 * Values are typed per UE's declaration: `bool` CVars stay booleans, `float` CVars are stored with
 * their float32 value (S6), integer CVars as integers.
 */
const VirtualShadowMapCvarTable: Readonly<Record<string, VirtualShadowMapCvar>> =
    VirtualShadowMapCvars;

export const VirtualShadowMapDefaultCvarValues: VirtualShadowMapCvarLookup = (() => {
    const Values: Record<string, number | boolean> = {};
    for (const Name of Object.keys(VirtualShadowMapCvarTable)) {
        Values[Name] = VirtualShadowMapCvarTable[Name].Value;
    }
    return Values as VirtualShadowMapCvarLookup;
})();

/** `CVar.GetValueOnRenderThread() != 0` for int and bool CVars, with the bool case explicit. */
export function GetVirtualShadowMapCvarBool(
    Cvars: VirtualShadowMapCvarLookup,
    Name: VirtualShadowMapCvarName
): boolean {
    const Value = Cvars[Name];
    return typeof Value === "boolean" ? Value : Value !== 0;
}

/** Integer CVar as a JS number (UE `int32`). */
export function GetVirtualShadowMapCvarInt(
    Cvars: VirtualShadowMapCvarLookup,
    Name: VirtualShadowMapCvarName
): number {
    const Value = Cvars[Name];
    return typeof Value === "boolean" ? (Value ? 1 : 0) : Math.trunc(Value);
}

/** Float CVar rounded to float32, i.e. the value UE's `float` variable holds. */
export function GetVirtualShadowMapCvarFloat(
    Cvars: VirtualShadowMapCvarLookup,
    Name: VirtualShadowMapCvarName
): number {
    const Value = Cvars[Name];
    return Math.fround(typeof Value === "boolean" ? (Value ? 1 : 0) : Value);
}

/**
 * `[ShadowQuality@*]` scalability overrides of VSM CVars (BaseScalability.ini:132-314).
 *
 * Only the `r.Shadow.Virtual.*` entries of each section are listed. The local-light entries are
 * included because the ini sets them in the same sections, even though the phase-1 clipmap only
 * consumes the directional ones.
 */
export interface ShadowQualityPreset {
    /** Section name in BaseScalability.ini. */
    Section: string;
    /** CVar name -> value, exactly as written in the ini. */
    Overrides: Record<string, number>;
}

export const ShadowQualityPresets: Record<string, ShadowQualityPreset> = {
    ShadowQuality_0: {
        Section: "[ShadowQuality@0]",
        Overrides: {
            "r.Shadow.Virtual.MaxPhysicalPages": 512,
            "r.Shadow.Virtual.ResolutionLodBiasDirectional": 0.0,
            "r.Shadow.Virtual.ResolutionLodBiasDirectionalMoving": 0.0,
            "r.Shadow.Virtual.ResolutionLodBiasLocal": 1.0,
            "r.Shadow.Virtual.ResolutionLodBiasLocalMoving": 2.0,
            "r.Shadow.Virtual.SMRT.RayCountDirectional": 0,
            "r.Shadow.Virtual.SMRT.SamplesPerRayDirectional": 2,
            "r.Shadow.Virtual.SMRT.RayCountLocal": 0,
            "r.Shadow.Virtual.SMRT.SamplesPerRayLocal": 2,
            "r.Shadow.Virtual.MarkCoarsePagesLocal": 2
        }
    },
    ShadowQuality_1: {
        Section: "[ShadowQuality@1]",
        Overrides: {
            "r.Shadow.Virtual.MaxPhysicalPages": 512,
            "r.Shadow.Virtual.ResolutionLodBiasDirectional": 0.0,
            "r.Shadow.Virtual.ResolutionLodBiasDirectionalMoving": 0.0,
            "r.Shadow.Virtual.ResolutionLodBiasLocal": 1.0,
            "r.Shadow.Virtual.ResolutionLodBiasLocalMoving": 2.0,
            "r.Shadow.Virtual.SMRT.RayCountDirectional": 4,
            "r.Shadow.Virtual.SMRT.SamplesPerRayDirectional": 2,
            "r.Shadow.Virtual.SMRT.RayCountLocal": 4,
            "r.Shadow.Virtual.SMRT.SamplesPerRayLocal": 2,
            "r.Shadow.Virtual.MarkCoarsePagesLocal": 2
        }
    },
    ShadowQuality_2: {
        Section: "[ShadowQuality@2]",
        Overrides: {
            "r.Shadow.Virtual.MaxPhysicalPages": 2048,
            "r.Shadow.Virtual.ResolutionLodBiasDirectional": 0.0,
            "r.Shadow.Virtual.ResolutionLodBiasDirectionalMoving": 0.0,
            "r.Shadow.Virtual.ResolutionLodBiasLocal": 0.0,
            "r.Shadow.Virtual.ResolutionLodBiasLocalMoving": 1.0,
            "r.Shadow.Virtual.SMRT.RayCountDirectional": 8,
            "r.Shadow.Virtual.SMRT.SamplesPerRayDirectional": 4,
            "r.Shadow.Virtual.SMRT.RayCountLocal": 4,
            "r.Shadow.Virtual.SMRT.SamplesPerRayLocal": 4,
            "r.Shadow.Virtual.MarkCoarsePagesLocal": 2
        }
    },
    ShadowQuality_3: {
        Section: "[ShadowQuality@3]",
        Overrides: {
            "r.Shadow.Virtual.MaxPhysicalPages": 4096,
            "r.Shadow.Virtual.ResolutionLodBiasDirectional": -1.5,
            "r.Shadow.Virtual.ResolutionLodBiasDirectionalMoving": -1.5,
            "r.Shadow.Virtual.ResolutionLodBiasLocal": 0.0,
            "r.Shadow.Virtual.ResolutionLodBiasLocalMoving": 1.0,
            "r.Shadow.Virtual.SMRT.RayCountDirectional": 8,
            "r.Shadow.Virtual.SMRT.SamplesPerRayDirectional": 4,
            "r.Shadow.Virtual.SMRT.RayCountLocal": 8,
            "r.Shadow.Virtual.SMRT.SamplesPerRayLocal": 4,
            "r.Shadow.Virtual.MarkCoarsePagesLocal": 1
        }
    },
    ShadowQuality_Cine: {
        Section: "[ShadowQuality@Cine]",
        Overrides: {
            "r.Shadow.Virtual.MaxPhysicalPages": 8192,
            "r.Shadow.Virtual.ResolutionLodBiasDirectional": -1.5,
            "r.Shadow.Virtual.ResolutionLodBiasDirectionalMoving": -1.5,
            "r.Shadow.Virtual.ResolutionLodBiasLocal": 0.0,
            "r.Shadow.Virtual.ResolutionLodBiasLocalMoving": 0.0,
            "r.Shadow.Virtual.SMRT.RayCountDirectional": 16,
            "r.Shadow.Virtual.SMRT.SamplesPerRayDirectional": 8,
            "r.Shadow.Virtual.SMRT.RayCountLocal": 16,
            "r.Shadow.Virtual.SMRT.SamplesPerRayLocal": 8,
            "r.Shadow.Virtual.MarkCoarsePagesLocal": 1
        }
    }
};
