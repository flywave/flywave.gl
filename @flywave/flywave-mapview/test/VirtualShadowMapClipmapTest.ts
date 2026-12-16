/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import { Matrix } from "../src/composing/vsm/ue-math/Matrix";
import { FLT_MAX } from "../src/composing/vsm/ue-math/UnrealMathUtility";
import { ViewMatrices } from "../src/composing/vsm/ue-math/ViewMatrices";
import {
    type VirtualShadowMapClipmapCacheManager,
    type VirtualShadowMapClipmapDependentView,
    type VirtualShadowMapClipmapLightSceneInfo,
    GetLevelRadius,
    InterpolateResolutionBias,
    PackClipmapLevelAndCount,
    VirtualShadowMapClipmap,
    VirtualShadowMapClipmapConfig,
    VirtualShadowMapPerLightCacheEntry
} from "../src/composing/vsm/VirtualShadowMapClipmap";
import {
    VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE,
    VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL,
    VSM_PROJ_FLAG_UNCACHED,
    VSM_PROJ_FLAG_USE_RECEIVER_MASK
} from "../src/composing/vsm/VirtualShadowMapDefinitions";
import {
    type VirtualShadowMapCvarLookup,
    VirtualShadowMapDefaultCvarValues
} from "../src/composing/vsm/VirtualShadowMapSettings";

/**
 * Hand-derived expectations for the clipmap math. All numbers are computed from
 * Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapClipmap.cpp
 * with the chosen fixture:
 *   - light direction (0, 0, -1)  ->  WorldToLightViewRotationMatrix is diag(-1, 1, -1, 1) except
 *     for the +-4.371139e-8 off-diagonal terms produced by the *float* UE_PI constant in
 *     TInverseRotationMatrix (InverseRotationMatrix.h:38-50)
 *   - camera origin (0, 0, 1000), 90 degree FOV (ProjectionScale.X = 1), 8192 px wide
 *     -> LodScale = 0.5 / 1 * (16384 / 8192) = 1  ->  Log2(1) = 0  ->  ResolutionLodBias = 0
 *   - FirstLevel = LastLevel = 6  ->  one level, RawLevelRadius = 2^(6+1) = 128
 */
const LightSceneInfo: VirtualShadowMapClipmapLightSceneInfo = {
    LightDirection: { X: 0, Y: 0, Z: -1 },
    VSMResolutionLodBias: 0,
    SourceRadius: 0,
    VSMTexelDitherScale: 0,
    LightId: 3
};

const DependentView: VirtualShadowMapClipmapDependentView = {
    SceneRendererPrimaryViewId: 3,
    PersistentViewIdIndex: 7
};

class FakeCacheManager implements VirtualShadowMapClipmapCacheManager {
    public Entry: VirtualShadowMapPerLightCacheEntry | null = null;

    constructor(private readonly CacheEnabled: boolean) {}

    public IsCacheEnabled(): boolean {
        return this.CacheEnabled;
    }

    public FindCreateLightCacheEntry(
        _LightSceneInfoId: number,
        _UniqueViewKey: number,
        LevelCount: number,
        _ShadowTypeId: number
    ): VirtualShadowMapPerLightCacheEntry {
        if (this.Entry === null || this.Entry.ShadowMapEntries.length !== LevelCount) {
            this.Entry = new VirtualShadowMapPerLightCacheEntry(LevelCount);
        }
        return this.Entry;
    }

    /** Simulates the frame-end "this light was rendered" marking. */
    public MarkRendered(FrameNumber: number): void {
        if (this.Entry !== null) {
            this.Entry.RenderedFrameNumber = FrameNumber;
        }
    }
}

function makePerspectiveCamera(
    ViewOrigin: { X: number; Y: number; Z: number },
    ProjectionScaleX = 1
): ViewMatrices {
    // UE-style reversed-Z perspective matrix; only M[0][0], M[1][1] and M[3][3] are read by the
    // clipmap.
    const Projection = new Matrix([
        [ProjectionScaleX, 0, 0, 0],
        [0, ProjectionScaleX, 0, 0],
        [0, 0, 0, 1],
        [0, 0, 100, 0]
    ]);
    return new ViewMatrices({
        ViewOrigin,
        ViewRotationMatrix: Matrix.identity(),
        ProjectionMatrix: Projection
    });
}

function makeConfig(FirstLevel = 6, LastLevel = 6): VirtualShadowMapClipmapConfig {
    const Config = new VirtualShadowMapClipmapConfig();
    Config.FirstLevel = FirstLevel;
    Config.LastLevel = LastLevel;
    Config.ResolutionLodBias = 0;
    Config.ResolutionLodBiasMoving = 0;
    return Config;
}

function isEqualVector(
    Actual: { X: number; Y: number; Z: number },
    X: number,
    Y: number,
    Z: number
): void {
    expect(Actual.X).to.be.closeTo(X, 1e-9);
    expect(Actual.Y).to.be.closeTo(Y, 1e-9);
    expect(Actual.Z).to.be.closeTo(Z, 1e-9);
}

/** Same as isEqualVector but with an explicit tolerance (for the float-PI-sized terms). */
function isEqualVectorApprox(
    Actual: { X: number; Y: number; Z: number },
    X: number,
    Y: number,
    Z: number,
    Tolerance: number
): void {
    expect(Actual.X).to.be.closeTo(X, Tolerance);
    expect(Actual.Y).to.be.closeTo(Y, Tolerance);
    expect(Actual.Z).to.be.closeTo(Z, Tolerance);
}

function expectMatrixEquals(Actual: Matrix, Expected: number[][]): void {
    for (let Row = 0; Row < 4; Row++) {
        for (let Col = 0; Col < 4; Col++) {
            expect(Actual.M[Row][Col]).to.be.closeTo(Expected[Row][Col], 1e-9);
        }
    }
}

describe("VirtualShadowMapClipmap", function () {
    it("computes level radii (VirtualShadowMapClipmap.cpp:175-180)", function () {
        expect(GetLevelRadius(6)).to.equal(128);
        expect(GetLevelRadius(0)).to.equal(2);
        expect(GetLevelRadius(-1)).to.equal(1);
        expect(GetLevelRadius(-2)).to.equal(0.5);
        expect(GetLevelRadius(22)).to.equal(8388608);
    });

    it("packs the clipmap level and count (VirtualShadowMapClipmap.cpp:528-538)", function () {
        // ((6 + 1024) << 16) | (0 << 8) | 1
        expect(PackClipmapLevelAndCount(6, 0, 1)).to.equal((1030 << 16) | 1);
        // ClipmapLevel = FirstLevel + ClipmapIndex = 8
        expect(PackClipmapLevelAndCount(6, 2, 5)).to.equal((1032 << 16) | (2 << 8) | 5);
        // Negative absolute level: ((-2 + 1024) << 16) | (0 << 8) | 1
        expect(PackClipmapLevelAndCount(-2, 0, 1)).to.equal((1022 << 16) | 1);
    });

    it("clamps the moving resolution bias (VirtualShadowMapArray.cpp:5712-5715)", function () {
        // FMath::Lerp(A, FMath::Max(A, B), Alpha)
        expect(InterpolateResolutionBias(1, 3, 0.5)).to.equal(2);
        expect(InterpolateResolutionBias(1, 3, 1)).to.equal(3);
        expect(InterpolateResolutionBias(1, 3, 0)).to.equal(1);
        // The moving bias can never be lower than the non-moving one.
        expect(InterpolateResolutionBias(1, 0, 1)).to.equal(1);
        expect(InterpolateResolutionBias(-2, -2, 0.5)).to.equal(-2);

        // FMath::Lerp with T = float rounds every intermediate. Independently computed from
        // UnrealMathUtility.h:1121-1126:
        //   A = -2.2140882831438837, B = 1.0194657792447144, Alpha = 0.9477089424570057
        //   float32 stepwise: A + (Alpha * (B - A)) = 0.8503797054290771
        //   (a double intermediate rounded once would give 0.8503798246383667, one float32 ulp off)
        expect(
            InterpolateResolutionBias(-2.2140882831438837, 1.0194657792447144, 0.9477089424570057)
        ).to.equal(0.8503797054290771);
    });

    it("derives the default config from the CVar snapshot it is given", function () {
        // When no explicit config is passed, InConfig must come from the same Cvars snapshot the
        // constructor reads internally (Clipmap.cpp:182-197).
        const Cvars: VirtualShadowMapCvarLookup = {
            ...VirtualShadowMapDefaultCvarValues,
            "r.Shadow.Virtual.Clipmap.FirstLevel": 9,
            "r.Shadow.Virtual.Clipmap.LastLevel": 10,
            "r.Shadow.Virtual.Clipmap.FirstCoarseLevel": -1,
            "r.Shadow.Virtual.Clipmap.LastCoarseLevel": -1
        };
        const Clipmap = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            LightSceneInfo,
            makePerspectiveCamera({ X: 0, Y: 0, Z: 1000 }),
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            undefined,
            Cvars
        );
        expect(Clipmap.FirstLevel).to.equal(9);
        expect(Clipmap.GetLevelCount()).to.equal(2);
        expect(Clipmap.GetConfig().LastLevel).to.equal(10);
    });

    it("rounds the light VSM resolution bias to float before adding (Clipmap.cpp:252)", function () {
        // VirtualShadowMapClipmap.cpp:252 is float `+=`; LightSceneProxy.h:131 returns float.
        // A = f32(1.2967771291732788), light bias = 0.5859537450399053 (not float-representable):
        //   UE:    f32(A + f32(0.5859537450399053)) = 1.8827309608459473
        //   buggy: f32(A + 0.5859537450399053)      = 1.8827308416366577
        const Config = makeConfig();
        Config.ResolutionLodBias = 1.2967771291732788;
        Config.ResolutionLodBiasMoving = Config.ResolutionLodBias;
        const Clipmap = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            { ...LightSceneInfo, VSMResolutionLodBias: 0.5859537450399053 },
            makePerspectiveCamera({ X: 0, Y: 0, Z: 1000 }),
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            Config
        );
        expect(Clipmap.ResolutionLodBias).to.equal(1.8827309608459473);
    });

    it("derives the default config from the CVars (VirtualShadowMapClipmap.cpp:182-197)", function () {
        const Global = VirtualShadowMapClipmapConfig.GetGlobal();
        expect(Global.FirstLevel).to.equal(6);
        expect(Global.LastLevel).to.equal(22);
        expect(Global.FirstCoarseLevel).to.equal(15);
        expect(Global.LastCoarseLevel).to.equal(18);
        expect(Global.ResolutionLodBias).to.equal(0);
        expect(Global.ResolutionLodBiasMoving).to.equal(0);
        expect(Global.bForceInvalidate).to.equal(false);
        expect(Global.bCullDynamicTightly).to.equal(true);
        expect(Global.bUseReceiverMask).to.equal(true);
    });

    it("builds the light rotation and snaps the level (VirtualShadowMapClipmap.cpp:214-391)", function () {
        const Clipmap = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            LightSceneInfo,
            makePerspectiveCamera({ X: 0, Y: 0, Z: 1000 }),
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            makeConfig()
        );

        // FInverseRotationMatrix(LightDirection.Rotation()) * FaceMatrix
        //
        // Independently computed from InverseRotationMatrix.h:38-50 with the *float* UE_PI
        // (3.1415927410125732): Pitch = (Rot.Pitch * UE_PI) / 180 = -1.57079637..., so
        // cos(Pitch) = -4.371139000186241e-08 (not 0) and sin(Pitch) = -0.999999999999999.
        // FaceMatrix then gives the signs below.
        expectMatrixEquals(Clipmap.WorldToLightViewRotationMatrix, [
            [-0.999999999999999, 0, -4.371139000186241e-8, 0],
            [0, 1, 0, 0],
            [4.371139000186241e-8, 0, -0.999999999999999, 0],
            [0, 0, 0, 1]
        ]);

        expect(Clipmap.GetLevelCount()).to.equal(1);
        expect(Clipmap.GetClipmapLevel(0)).to.equal(6);
        expect(Clipmap.GetMaxRadius()).to.equal(128);
        expect(Clipmap.ResolutionLodBias).to.equal(0);

        // ViewCenter = W * (0,0,1000) = (4.371139e-05, 0, -999.999999999998); the X component is
        // far below one snap cell, so CenterSnapUnits = (0, 0) and the world center is the camera
        // position plus the same 4.371139e-05 cm term (W^T * snapped view center).
        isEqualVectorApprox(
            Clipmap.LevelData[0].WorldCenter,
            4.371139000186237e-5,
            0,
            999.999999999998,
            1e-12
        );
        // CornerOffset = -(0) + 2, (0) + 2
        expect(Clipmap.LevelData[0].CornerOffset).to.deep.equal({ X: 2, Y: 2 });
        // SnappedPageOriginLi = (-4.371139e-05, 0), SnappedPageOriginLn is the same grid point
        // (WorldOrigin is within half a radius of itself), so the relative offset stays (2, 2).
        expect(Clipmap.LevelData[0].RelativeCornerOffset).to.deep.equal({ X: 2, Y: 2 });

        isEqualVectorApprox(
            Clipmap.GetPreViewTranslation(0),
            -4.371139000186237e-5,
            0,
            -999.999999999998,
            1e-12
        );
        // 2^(2 * ceil(6 - 3 - 0)) = 2^6
        expect(Clipmap.LevelData[0].WPODistanceDisableThresholdSquared).to.equal(64);
        expect(Clipmap.LevelData[0].DynamicDepthCullRange).to.deep.equal({ X: 0, Y: FLT_MAX });
    });

    it("maps the level range into clip space with reversed depth (Clipmap.cpp:452-468)", function () {
        const Clipmap = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            LightSceneInfo,
            makePerspectiveCamera({ X: 0, Y: 0, Z: 1000 }),
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            makeConfig()
        );

        const ViewToClip = Clipmap.GetViewToClipMatrix(0);
        const HalfLevelDim = 2 * GetLevelRadius(6); // 256
        // Width/Height = HalfLevelDim = 256 -> 1/256
        expect(ViewToClip.M[0][0]).to.equal(1 / HalfLevelDim);
        expect(ViewToClip.M[1][1]).to.equal(1 / HalfLevelDim);

        // ViewRadiusZ = 128 * 1000 = 128000; ZScale = 0.5 / 128000
        const ViewRadiusZ = 128 * 1000;
        expect(ViewToClip.M[2][2]).to.equal(-0.5 / ViewRadiusZ);
        // ZOffset = ViewRadiusZ + ViewCenterDeltaZ(0) -> 1 - ZOffset * ZScale = 0.5
        expect(ViewToClip.M[3][2]).to.equal(0.5);

        // The full clipmap width (+-HalfLevelDim = +-2R) maps to NDC [-1, 1].
        expect(
            ViewToClip.transformPosition({ X: HalfLevelDim, Y: HalfLevelDim, Z: 0 })
        ).to.deep.equal({ X: 1, Y: 1, Z: 0.5, W: 1 });
        expect(
            ViewToClip.transformPosition({ X: -HalfLevelDim, Y: -HalfLevelDim, Z: 0 })
        ).to.deep.equal({ X: -1, Y: -1, Z: 0.5, W: 1 });

        // Reversed-Z: z = +ViewRadiusZ maps to 0 (far), z = -ViewRadiusZ maps to 1 (near).
        expect(ViewToClip.transformPosition({ X: 0, Y: 0, Z: ViewRadiusZ }).Z).to.equal(0);
        expect(ViewToClip.transformPosition({ X: 0, Y: 0, Z: -ViewRadiusZ }).Z).to.equal(1);
    });

    it("keeps the relative corner offset stable under level-radius translations", function () {
        const Base = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            LightSceneInfo,
            makePerspectiveCamera({ X: 0, Y: 0, Z: 1000 }),
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            makeConfig()
        );

        // Shift the camera by exactly one level radius along world X: in light view this is
        // -128 (WorldToLightView X is negated).
        const Shifted = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            LightSceneInfo,
            makePerspectiveCamera({ X: 128, Y: 0, Z: 1000 }),
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            makeConfig()
        );

        // CornerOffset moves by exactly one radius (one snap cell)...
        expect(Shifted.LevelData[0].CornerOffset).to.deep.equal({ X: 3, Y: 2 });
        expect(Base.LevelData[0].CornerOffset).to.deep.equal({ X: 2, Y: 2 });
        // ...while the offset relative to the LastLevel snap grid is unchanged.
        expect(Shifted.LevelData[0].RelativeCornerOffset).to.deep.equal(
            Base.LevelData[0].RelativeCornerOffset
        );
        // WorldCenter = W^T * (-128, 0, -999.999999999998); the tiny X term is the float-PI
        // off-diagonal of W. See the first test for the derivation.
        isEqualVectorApprox(
            Shifted.LevelData[0].WorldCenter,
            128.0000437113901,
            0,
            999.999999999998,
            1e-12
        );
    });

    it("rounds a non-integer camera translation with RoundToDouble", function () {
        const Clipmap = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            LightSceneInfo,
            makePerspectiveCamera({ X: 100, Y: 0, Z: 1000 }),
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            makeConfig()
        );

        // ViewCenter.X = -100 * 0.999999999999999 + 1000 * 4.371139e-08 = -99.999999956...
        // round(-99.999999956 / 128) = round(-0.78124999966) = -1
        // CornerOffset.X = -(-1) + 2 = 3; WorldCenter.X = 128.0000437
        expect(Clipmap.LevelData[0].CornerOffset.X).to.equal(3);
        isEqualVectorApprox(
            Clipmap.LevelData[0].WorldCenter,
            128.00004371139008,
            0,
            999.999998776079,
            1e-12
        );
        // RelativeCornerOffset.X = (128.0000437 - 99.999999956 + 256) / 128 = 2.21875..., truncated
        // to 2.
        expect(Clipmap.LevelData[0].RelativeCornerOffset.X).to.equal(2);
    });

    it("invalidates a cached level when the Z guardband is exceeded (CacheManager.cpp:276-284)", function () {
        const Build = (CameraZ: number, Cache: FakeCacheManager) =>
            new VirtualShadowMapClipmap(
                Cache,
                LightSceneInfo,
                makePerspectiveCamera({ X: 0, Y: 0, Z: CameraZ }),
                { X: 8192, Y: 4320 },
                DependentView,
                0,
                makeConfig()
            );

        const Cache = new FakeCacheManager(true);
        Build(1000, Cache);
        Cache.MarkRendered(1);
        Build(1000, Cache);
        Cache.MarkRendered(2);

        // ViewRadiusZ = 128 * 1000 = 128000; the guard trips when
        // |ViewCenterZ - cached| + LevelRadius > 0.9 * ViewRadiusZ, i.e. beyond 115072 cm.
        // Move the camera by 120000 cm in world Z: light-view Z is negated, so DeltaZ = 120000.
        const Moved = Build(1000 - 120000, Cache);
        const Entry = Moved.PerLightCacheEntry!.ShadowMapEntries[0];
        expect(Entry.ViewCenterZ).to.be.closeTo(118999.99999999988, 1e-9);
        expect(Entry.ViewRadiusZ).to.equal(128000);
        // Invalidation resets ViewCenterDeltaZ to 0, so the ortho bias row is back to 0.5
        // (a kept entry would give 1 - (128000 + 120000) * 0.5 / 128000 = 0.03125).
        expect(Moved.LevelData[0].ViewToClip.M[3][2]).to.equal(0.5);
    });

    it("applies the resolution LOD bias including the Max(0, ...) clamp", function () {
        // ProjectionScale.X = 0.5 -> LodScale = 0.5 / 0.5 * (16384 / 8192) = 2 -> Log2(2) = 1
        const Biased = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            LightSceneInfo,
            makePerspectiveCamera({ X: 0, Y: 0, Z: 1000 }, 0.5),
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            makeConfig()
        );
        expect(Biased.ResolutionLodBias).to.equal(1);
        // 2^(2 * ceil(6 - 3 - 1)) = 2^4 = 16
        expect(Biased.LevelData[0].WPODistanceDisableThresholdSquared).to.equal(16);

        // Moving bias: Lerp(1, max(1, 3), 0.5) = 2, + Log2(1) = 2
        const Config = makeConfig();
        Config.ResolutionLodBias = 1;
        Config.ResolutionLodBiasMoving = 3;
        const Moving = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            LightSceneInfo,
            makePerspectiveCamera({ X: 0, Y: 0, Z: 1000 }),
            { X: 8192, Y: 4320 },
            DependentView,
            0.5,
            Config
        );
        expect(Moving.ResolutionLodBias).to.equal(2);
        // 2^(2 * ceil(6 - 3 - 2)) = 2^2 = 4
        expect(Moving.LevelData[0].WPODistanceDisableThresholdSquared).to.equal(4);

        // Negative bias is clamped to 0 (Clipmap.cpp:254).
        const Negative = makeConfig();
        Negative.ResolutionLodBias = -4;
        Negative.ResolutionLodBiasMoving = -4;
        const Clamped = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            LightSceneInfo,
            makePerspectiveCamera({ X: 0, Y: 0, Z: 1000 }),
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            Negative
        );
        expect(Clamped.ResolutionLodBias).to.equal(0);
    });

    it("computes the projection shader data (Clipmap.cpp:540-608)", function () {
        const Clipmap = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            LightSceneInfo,
            makePerspectiveCamera({ X: 0, Y: 0, Z: 1000 }),
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            makeConfig()
        );

        const Data = Clipmap.ComputeProjectionShaderData(0);

        // LightDirection is negated to match FLightShaderParameters.
        isEqualVector(Data.LightDirection, 0, 0, 1);
        // Light view center = (4.371139e-05, 0, 999.999999999998); PreViewTranslation is its
        // negation. The float32 High/Low split leaves a small Low residual in X and Z.
        isEqualVectorApprox(
            Data.ClipmapWorldOriginOffset,
            -4.371138857095502e-5,
            0,
            2.0463630789890885e-12,
            1e-15
        );
        isEqualVectorApprox(Data.PreViewTranslationHigh, -4.371138857095502e-5, 0, -1000, 1e-15);
        isEqualVectorApprox(
            Data.PreViewTranslationLow,
            -1.4309073674209638e-12,
            0,
            2.0463630789890885e-12,
            1e-24
        );
        // PackClipmapLevelAndCount(6, 0, 1) = ((6 + 1024) << 16) | (0 << 8) | 1
        expect(Data.ClipmapLevel_ClipmapLevelCountRemaining).to.equal(67502081);
        // PackCullingViewId(3, 7) = ((3 + 1) << 16) | (7 + 1)
        expect(Data.PackedCullingViewId).to.equal(262152);
        // MarkCoarsePagesDirectional == 2 -> FORCE_CACHE_DYNAMIC_COARSE; no coarse levels because
        // FirstCoarseLevel is -1, and the light is uncached on its first frame.
        expect(Data.Flags).to.equal(
            VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE | VSM_PROJ_FLAG_UNCACHED
        );
        expect(Data.MinMipLevel).to.equal(0);
        expect(Data.LightId).to.equal(3);
        expect(Data.DynamicDepthCullRange).to.deep.equal({ X: 0, Y: FLT_MAX });

        // ShadowViewToClipMatrix is FMatrix44f of the level ViewToClip: 1 / (2 * 128) = 1/256.
        expect(Data.ShadowViewToClipMatrix.M[0][0]).to.equal(0.00390625);
        // FMatrix44f of -(0.5 / 128000), i.e. float32(-1/256000)
        expect(Data.ShadowViewToClipMatrix.M[2][2]).to.equal(-0.000003906250185536919);
        expect(Data.ShadowViewToClipMatrix.M[3][2]).to.equal(0.5);

        // TranslatedWorldToShadowUVMatrix = (WorldToLightView * ViewToClip) * scale/bias,
        // evaluated independently for this fixture (float32 values):
        //   row0 = [-1/512, 0, 1.7074761201295308e-13, 0]
        //   row1 = [0, -1/512, 0, 0]
        //   row2 = [8.537380524753502e-11, 0, 3.906250185536919e-06, 0]
        //   row3 = [0.5, 0.5, 0.5, 1]
        const Uv = Data.TranslatedWorldToShadowUVMatrix.M;
        expect(Uv[0][0]).to.equal(-0.001953125);
        expect(Uv[0][1]).to.equal(0);
        expect(Uv[0][2]).to.equal(1.7074761201295308e-13);
        expect(Uv[1][1]).to.equal(-0.001953125);
        expect(Uv[2][0]).to.equal(8.537380524753502e-11);
        expect(Uv[2][2]).to.equal(0.000003906250185536919);
        expect(Uv[3][0]).to.equal(0.5);
        expect(Uv[3][1]).to.equal(0.5);
        expect(Uv[3][2]).to.equal(0.5);
        expect(Uv[3][3]).to.equal(1);

        // The UV matrix and its inverse (stored in the struct) undo each other.
        const WorldCenterTranslated = { X: 0, Y: 0, Z: 0 };
        const UvResult =
            Data.TranslatedWorldToShadowUVMatrix.transformPosition(WorldCenterTranslated);
        expect(UvResult.X).to.be.closeTo(0.5, 1e-6);
        expect(UvResult.Y).to.be.closeTo(0.5, 1e-6);
        expect(UvResult.Z).to.be.closeTo(0.5, 1e-6);
        const Back = Data.ShadowUVToTranslatedWorldMatrix.transformPosition({
            X: UvResult.X,
            Y: UvResult.Y,
            Z: UvResult.Z
        });
        // The inverse is a float32 matrix whose row 2 is near-singular (3.9e-6), so the
        // round-trip amplification is ~5e-6 in translated-world cm units.
        expect(Back.X).to.be.closeTo(0, 1e-4);
        expect(Back.Y).to.be.closeTo(0, 1e-4);
        expect(Back.Z).to.be.closeTo(0, 1e-4);
    });

    it("sets the coarse / receiver mask / uncached flags (Clipmap.cpp:575-604)", function () {
        const Config = makeConfig();
        Config.FirstCoarseLevel = 6;
        Config.LastCoarseLevel = 6;
        Config.bUseReceiverMask = true;
        Config.bIsFirstPersonShadow = true;
        Config.bHasPrefilteredDistant = true;

        const Clipmap = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            LightSceneInfo,
            makePerspectiveCamera({ X: 0, Y: 0, Z: 1000 }),
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            Config
        );
        const Data = Clipmap.ComputeProjectionShaderData(0);
        expect(Data.Flags & VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL).to.not.equal(0);
        expect(Data.Flags & VSM_PROJ_FLAG_USE_RECEIVER_MASK).to.not.equal(0);
        expect(Data.Flags & VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE).to.not.equal(0);
        expect(Data.Flags & VSM_PROJ_FLAG_UNCACHED).to.not.equal(0);
        // Prefiltered distant copies the level cull range into the shader data.
        expect(Data.DynamicDepthCullRange.X).to.not.equal(0);
    });

    it("drops the uncached flag once the cache entry survives a frame", function () {
        const CacheManager = new FakeCacheManager(true);
        const Camera = makePerspectiveCamera({ X: 0, Y: 0, Z: 1000 });
        const First = new VirtualShadowMapClipmap(
            CacheManager,
            LightSceneInfo,
            Camera,
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            makeConfig()
        );
        expect(First.ComputeProjectionShaderData(0).Flags & VSM_PROJ_FLAG_UNCACHED).to.not.equal(0);

        // Frame 1 rendered; the next Update() sees an unchanged key and marks the entry cached.
        CacheManager.MarkRendered(1);
        const Second = new VirtualShadowMapClipmap(
            CacheManager,
            LightSceneInfo,
            Camera,
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            makeConfig()
        );
        expect(Second.ComputeProjectionShaderData(0).Flags & VSM_PROJ_FLAG_UNCACHED).to.equal(0);
    });

    it("gates WPO-threshold invalidation on the InvalidateOnScaleChange CVar (CacheManager.cpp:286-297)", function () {
        const Build = (
            Cvars: VirtualShadowMapCvarLookup,
            ProjectionScaleX: number,
            Cache: FakeCacheManager
        ) =>
            new VirtualShadowMapClipmap(
                Cache,
                LightSceneInfo,
                makePerspectiveCamera({ X: 0, Y: 0, Z: 1000 }, ProjectionScaleX),
                { X: 8192, Y: 4320 },
                DependentView,
                0,
                makeConfig(),
                Cvars
            );

        // Default CVar value is 0: a WPO threshold change must NOT invalidate the cached level.
        // Frame 1 is the first sight of the light; frame 2 is the uncached->cached transition, so
        // only frame 3 starts with a valid cache entry.
        const Cache = new FakeCacheManager(true);
        Build(VirtualShadowMapDefaultCvarValues, 1, Cache);
        Cache.MarkRendered(1);
        Build(VirtualShadowMapDefaultCvarValues, 1, Cache);
        Cache.MarkRendered(2);
        // ProjectionScale 0.5 -> ResolutionLodBias 1 -> threshold 2^(2*ceil(6-3-1)) = 16, while
        // the entry still holds 2^(2*ceil(6-3-0)) = 64 from the first frame.
        const NotInvalidated = Build(VirtualShadowMapDefaultCvarValues, 0.5, Cache);
        expect(NotInvalidated.LevelData[0].WPODistanceDisableThresholdSquared).to.equal(16);
        expect(
            NotInvalidated.PerLightCacheEntry!.ShadowMapEntries[0]
                .WPODistanceDisableThresholdSquared
        ).to.equal(64);

        // With the CVar at 1 the same threshold change invalidates and refreshes the entry.
        const EnabledCvars: VirtualShadowMapCvarLookup = {
            ...VirtualShadowMapDefaultCvarValues,
            "r.Shadow.Virtual.Clipmap.WPODisableDistance.InvalidateOnScaleChange": 1
        };
        const Cache2 = new FakeCacheManager(true);
        Build(EnabledCvars, 1, Cache2);
        Cache2.MarkRendered(1);
        Build(EnabledCvars, 1, Cache2);
        Cache2.MarkRendered(2);
        const Invalidated = Build(EnabledCvars, 0.5, Cache2);
        expect(Invalidated.LevelData[0].WPODistanceDisableThresholdSquared).to.equal(16);
        expect(
            Invalidated.PerLightCacheEntry!.ShadowMapEntries[0].WPODistanceDisableThresholdSquared
        ).to.equal(16);
    });

    it("covers multi-level clipmaps and view matrices (Clipmap.cpp:356-526)", function () {
        const Clipmap = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            LightSceneInfo,
            makePerspectiveCamera({ X: 0, Y: 0, Z: 1000 }),
            { X: 8192, Y: 4320 },
            DependentView,
            0,
            makeConfig(6, 8)
        );

        expect(Clipmap.GetLevelCount()).to.equal(3);
        expect(Clipmap.GetMaxRadius()).to.equal(512);
        // The light view keeps world Y, so every level center stays at Y = 0; X carries the
        // 4.371139e-05 cm float-PI term derived in the first test.
        for (const Level of Clipmap.LevelData) {
            expect(Level.WorldCenter.X).to.be.closeTo(4.371139000186237e-5, 1e-12);
            expect(Level.WorldCenter.Y).to.equal(0);
            expect(Level.WorldCenter.Z).to.be.closeTo(999.999999999998, 1e-9);
            expect(Level.CornerOffset).to.deep.equal({ X: 2, Y: 2 });
            expect(Level.RelativeCornerOffset).to.deep.equal({ X: 2, Y: 2 });
        }

        const View = Clipmap.GetViewMatrices(1);
        isEqualVectorApprox(View.getViewOrigin(), 4.371139000186237e-5, 0, 999.999999999998, 1e-12);
        // GetViewMatrices passes the level ViewToClip through unchanged; level 7 has radius 256,
        // so Width = 2 * 256 = 512 -> 1/512, and the reversed-Z bias row is 0.5.
        const Level7ViewToClip = View.getProjectionMatrix();
        expect(Level7ViewToClip.M[0][0]).to.equal(0.001953125);
        // FMatrix44f of -(0.5 / 256000)
        expect(Level7ViewToClip.M[2][2]).to.equal(-0.000001953125);
        expect(Level7ViewToClip.M[3][2]).to.equal(0.5);
        expect(Clipmap.GetViewToClipMatrix(1).M[0][0]).to.equal(0.001953125);
    });

    it("handles orthographic cameras (Clipmap.cpp:229-321)", function () {
        // Orthographic projection: M[3][3] = 1; OrthoWidth = 512 -> ClipToView.M[0][0] = 512.
        const Projection = new Matrix([
            [1 / 512, 0, 0, 0],
            [0, 1 / 512, 0, 0],
            [0, 0, -1, 0],
            [0, 0, 0, 1]
        ]);
        const Camera = new ViewMatrices({
            ViewOrigin: { X: 0, Y: 0, Z: 1000 },
            ViewRotationMatrix: Matrix.identity(),
            ProjectionMatrix: Projection,
            CameraToViewTarget: { X: 10, Y: 20, Z: 30 }
        });

        const Clipmap = new VirtualShadowMapClipmap(
            new FakeCacheManager(true),
            LightSceneInfo,
            Camera,
            { X: 800, Y: 600 },
            DependentView,
            0,
            makeConfig(6, 6)
        );

        // ProjectViewOrigin = true: WorldOrigin = camera origin + CameraToViewTarget.
        isEqualVector(Clipmap.WorldOrigin, 10, 20, 1030);
        // CameraViewportWidth = max(ceil(512 * 2), 800) = 1024
        // LodScale = 0.5 / 1 * (16384 / 1024) = 8 -> Log2(8) = 3
        expect(Clipmap.ResolutionLodBias).to.equal(3);
        // FirstLevel = FloorToInt(Log2(512)) = 9; LastLevel = max(9, 6) = 9
        expect(Clipmap.FirstLevel).to.equal(9);
        expect(Clipmap.GetLevelCount()).to.equal(1);
        expect(Clipmap.GetClipmapLevel(0)).to.equal(9);
        expect(Clipmap.GetMaxRadius()).to.equal(1024);
    });
});
