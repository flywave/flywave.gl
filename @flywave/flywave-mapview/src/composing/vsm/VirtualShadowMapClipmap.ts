/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Virtual shadow map clipmap: construction / per-level projection math.
 *
 * Ported line-by-line from Unreal Engine 5.8.4:
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapClipmap.h
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapClipmap.cpp:200-608
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapCacheManager.cpp:
 *     259-315 (FVirtualShadowMapCacheEntry::UpdateClipmapLevel, the Z-range part),
 *     362-406 (FVirtualShadowMapPerLightCacheEntry::Update / UpdateClipmap)
 */

import { FDFVector3 } from "./ue-math/DoubleFloat";
import { Matrix } from "./ue-math/Matrix";
import { reversedZOrthoMatrix } from "./ue-math/OrthoMatrix";
import { inverseRotationMatrix, toOrientationRotator } from "./ue-math/Rotator";
import {
    FLT_MAX,
    fmathCeilToDouble,
    fmathLerpFloat,
    fmathLog2Float,
    fmathMax,
    fmathPow,
    fmathRoundToDouble,
    fmathRoundToInt64
} from "./ue-math/UnrealMathUtility";
import {
    type Int64Point,
    type IntPoint,
    type Vector,
    type Vector2D,
    vectorGetSafeNormal
} from "./ue-math/Vector";
import { type MinimalViewMatricesInitializer, ViewMatrices } from "./ue-math/ViewMatrices";
import {
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_PACKED_CLIP_LEVEL_BIAS,
    VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE,
    VSM_PROJ_FLAG_HAS_PREFILTERED_DISTANT,
    VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL,
    VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW,
    VSM_PROJ_FLAG_UNCACHED,
    VSM_PROJ_FLAG_USE_RECEIVER_MASK,
    VSM_VIRTUAL_MAX_RESOLUTION_XY
} from "./VirtualShadowMapDefinitions";
import {
    type VirtualShadowMapProjectionShaderData,
    CalcTranslatedWorldToShadowUVMatrix,
    CalcTranslatedWorldToShadowUVNormalMatrix,
    LightType_Directional,
    matrix44f,
    PackCullingViewId
} from "./VirtualShadowMapProjectionData";
import {
    type VirtualShadowMapCvarLookup,
    GetVirtualShadowMapCvarBool,
    GetVirtualShadowMapCvarFloat,
    GetVirtualShadowMapCvarInt,
    VirtualShadowMapDefaultCvarValues
} from "./VirtualShadowMapSettings";

/**
 * The `FLightSceneInfo` data the clipmap reads through `Proxy` (VirtualShadowMapClipmap.cpp:214,
 * 252, 570, 606) and `Id.GetIndex()` (:573), passed as a plain record instead of the scene object.
 */
export interface VirtualShadowMapClipmapLightSceneInfo {
    /** Proxy->GetDirection() (VirtualShadowMapClipmap.cpp:214) */
    LightDirection: Vector;
    /** Proxy->GetVSMResolutionLodBias() (VirtualShadowMapClipmap.cpp:252) */
    VSMResolutionLodBias: number;
    /** Proxy->GetSourceRadius() (VirtualShadowMapClipmap.cpp:570) */
    SourceRadius: number;
    /** Proxy->GetVSMTexelDitherScale() (VirtualShadowMapClipmap.cpp:606) */
    VSMTexelDitherScale: number;
    /** LightSceneInfo.Id.GetIndex() (VirtualShadowMapClipmap.cpp:573) */
    LightId: number;
}

/**
 * The `FViewInfo` members the clipmap reads (SceneRendererPrimaryViewId / PersistentViewId /
 * ViewState->GetViewKey(); VirtualShadowMapClipmap.cpp:332, 572), passed as a plain record.
 */
export interface VirtualShadowMapClipmapDependentView {
    SceneRendererPrimaryViewId: number;
    PersistentViewIdIndex: number;
    /** `InDependentView->ViewState ? ViewState->GetViewKey() : 0U` (VirtualShadowMapClipmap.cpp:332) */
    ViewKey?: number;
}

/**
 * The subset of `FVirtualShadowMapArrayCacheManager` that the clipmap uses
 * (VirtualShadowMapClipmap.cpp:212, 328, 333).
 */
export interface VirtualShadowMapClipmapCacheManager {
    IsCacheEnabled(): boolean;
    FindCreateLightCacheEntry(
        LightSceneInfoId: number,
        UniqueViewKey: number,
        LevelCount: number,
        ShadowTypeId: number
    ): VirtualShadowMapPerLightCacheEntry;
}

/**
 * `FVirtualShadowMapCacheEntry`'s clipmap Z-range state (VirtualShadowMapCacheManager.h:85-86).
 */
export class VirtualShadowMapClipmapLevelCacheEntry {
    public ViewCenterZ = 0.0;
    public ViewRadiusZ = 0.0;
    public WPODistanceDisableThresholdSquared = 0.0;
    /** `FVirtualShadowMapCacheEntry::ProjectionData` (written at the end of each level's setup) */
    public ProjectionData: VirtualShadowMapProjectionShaderData | null = null;

    /**
     * FVirtualShadowMapCacheEntry::UpdateClipmapLevel (VirtualShadowMapCacheManager.cpp:259-315).
     *
     * Only the clipmap Z-range bookkeeping is ported: the `NextData` / page-space relocation output
     * that the GPU page management consumes is part of the cache manager and is out of scope for
     * phase 1.
     */
    public UpdateClipmapLevel(
        PerLightEntry: VirtualShadowMapPerLightCacheEntry,
        PageSpaceLocation: Int64Point,
        LevelRadius: number,
        ViewCenterZ: number,
        ViewRadiusZ: number,
        WPODistanceDisableThresholdSquared: number,
        Cvars: VirtualShadowMapCvarLookup
    ): void {
        // TODO(vsm-deferred): NextData.Flags / NextData.PageAddressOffset (page-space invalidation
        // handoff to the GPU page management) — needs VirtualShadowMapArrayCacheManager.
        void PageSpaceLocation;

        // Not valid if it was never rendered
        let bCacheValid = PerLightEntry.RenderedFrameNumber >= 0;

        // Not valid if radius has changed
        bCacheValid = bCacheValid && ViewRadiusZ === this.ViewRadiusZ;

        // Invalidate if the new Z radius strayed too close/outside the guardband of the cached
        // shadow map
        if (bCacheValid) {
            const DeltaZ = Math.abs(ViewCenterZ - this.ViewCenterZ);
            if (DeltaZ + LevelRadius > 0.9 * this.ViewRadiusZ) {
                bCacheValid = false;
            }
        }

        // Not valid if WPO threshold has changed
        // (r.Shadow.Virtual.Clipmap.WPODisableDistance.InvalidateOnScaleChange,
        //  VirtualShadowMapCacheManager.cpp:189-196; the correct CVar name contains "Disable").
        if (
            bCacheValid &&
            GetVirtualShadowMapCvarBool(
                Cvars,
                "r.Shadow.Virtual.Clipmap.WPODisableDistance.InvalidateOnScaleChange"
            ) &&
            WPODistanceDisableThresholdSquared !== this.WPODistanceDisableThresholdSquared
        ) {
            bCacheValid = false;
        }

        if (!bCacheValid) {
            this.ViewCenterZ = ViewCenterZ;
            this.ViewRadiusZ = ViewRadiusZ;
            this.WPODistanceDisableThresholdSquared = WPODistanceDisableThresholdSquared;
        }
    }
}

/** `FClipmapCacheKey` (VirtualShadowMapCacheManager.h:135-142). */
export interface VirtualShadowMapClipmapCacheKey {
    LightDirection: Vector;
    FirstLevel: number;
}

/**
 * The subset of `FVirtualShadowMapPerLightCacheEntry` that the clipmap reads
 * (VirtualShadowMapCacheManager.h:117-194; .cpp:362-406).
 */
export class VirtualShadowMapPerLightCacheEntry {
    public RenderedFrameNumber = -1;
    public ShadowMapEntries: VirtualShadowMapClipmapLevelCacheEntry[] = [];
    public ClipmapCacheKey: VirtualShadowMapClipmapCacheKey = {
        LightDirection: { X: 0, Y: 0, Z: 0 },
        FirstLevel: 0
    };

    public bIsUncached = false;
    public bUseReceiverMask = false;

    constructor(LevelCount: number) {
        for (let Index = 0; Index < LevelCount; Index++) {
            this.ShadowMapEntries.push(new VirtualShadowMapClipmapLevelCacheEntry());
        }
    }

    /** VirtualShadowMapCacheManager.h:117 */
    public IsUncached(): boolean {
        return this.bIsUncached;
    }

    /** VirtualShadowMapCacheManager.cpp:362-397 */
    public Update(
        InKey: VirtualShadowMapClipmapCacheKey,
        bForceInvalidate: boolean,
        bInUseReceiverMask: boolean
    ): void {
        const bKeyChanged =
            InKey.LightDirection.X !== this.ClipmapCacheKey.LightDirection.X ||
            InKey.LightDirection.Y !== this.ClipmapCacheKey.LightDirection.Y ||
            InKey.LightDirection.Z !== this.ClipmapCacheKey.LightDirection.Z ||
            InKey.FirstLevel !== this.ClipmapCacheKey.FirstLevel;

        if (bForceInvalidate || bKeyChanged) {
            this.RenderedFrameNumber = -1;
        }
        this.ClipmapCacheKey = {
            LightDirection: { ...InKey.LightDirection },
            FirstLevel: InKey.FirstLevel
        };
        // If we swap receiver mask on/off we also may need to invalidate due to incomplete pages
        if (bInUseReceiverMask !== this.bUseReceiverMask) {
            this.RenderedFrameNumber = -1;
            this.bUseReceiverMask = bInUseReceiverMask;
        }

        const bNewIsUncached = this.RenderedFrameNumber < 0;

        // On transition between uncached <-> cached we must invalidate since the static pages may
        // not be initialized
        if (bNewIsUncached !== this.bIsUncached) {
            this.RenderedFrameNumber = -1;
            this.bIsUncached = bNewIsUncached;
        }
    }

    /** VirtualShadowMapCacheManager.cpp:399-406 */
    public UpdateClipmap(
        InKey: VirtualShadowMapClipmapCacheKey,
        bForceInvalidate: boolean,
        bInUseReceiverMask: boolean
    ): void {
        this.Update(InKey, bForceInvalidate, bInUseReceiverMask);
    }
}

/** FVirtualShadowMapClipmapConfig (VirtualShadowMapClipmap.h:23-40) */
export class VirtualShadowMapClipmapConfig {
    public FirstLevel = 8;
    public LastLevel = 18;
    public FirstCoarseLevel = -1;
    public LastCoarseLevel = -1;
    public ShadowTypeId = 0;
    public ResolutionLodBias = 0.0;
    public ResolutionLodBiasMoving = 0.0;
    public bForceInvalidate = false;
    public bIsFirstPersonShadow = false;
    public bCullDynamicTightly = false;
    public bUseReceiverMask = false;
    public bHasPrefilteredDistant = false;

    /** VirtualShadowMapClipmap.cpp:182-197 */
    public static GetGlobal(
        Cvars: VirtualShadowMapCvarLookup = VirtualShadowMapDefaultCvarValues
    ): VirtualShadowMapClipmapConfig {
        const Config = new VirtualShadowMapClipmapConfig();
        const bMarkCoarsePagesDirectional =
            GetVirtualShadowMapCvarInt(Cvars, "r.Shadow.Virtual.MarkCoarsePagesDirectional") !== 0;
        Config.FirstLevel = GetVirtualShadowMapCvarInt(
            Cvars,
            "r.Shadow.Virtual.Clipmap.FirstLevel"
        );
        Config.LastLevel = GetVirtualShadowMapCvarInt(Cvars, "r.Shadow.Virtual.Clipmap.LastLevel");
        Config.FirstCoarseLevel = bMarkCoarsePagesDirectional
            ? GetVirtualShadowMapCvarInt(Cvars, "r.Shadow.Virtual.Clipmap.FirstCoarseLevel")
            : -1;
        Config.LastCoarseLevel = bMarkCoarsePagesDirectional
            ? GetVirtualShadowMapCvarInt(Cvars, "r.Shadow.Virtual.Clipmap.LastCoarseLevel")
            : -1;
        Config.ResolutionLodBias = GetVirtualShadowMapCvarFloat(
            Cvars,
            "r.Shadow.Virtual.ResolutionLodBiasDirectional"
        );
        Config.ResolutionLodBiasMoving = GetVirtualShadowMapCvarFloat(
            Cvars,
            "r.Shadow.Virtual.ResolutionLodBiasDirectionalMoving"
        );
        Config.bForceInvalidate =
            GetVirtualShadowMapCvarInt(
                Cvars,
                "r.Shadow.Virtual.Cache.ForceInvalidateDirectional"
            ) !== 0;
        Config.bCullDynamicTightly = GetVirtualShadowMapCvarBool(
            Cvars,
            "r.Shadow.Virtual.Clipmap.CullDynamicTightly"
        );
        Config.bUseReceiverMask = IsVirtualShadowMapDirectionalReceiverMaskEnabled(Cvars);
        return Config;
    }
}

/** VirtualShadowMapClipmap.cpp:167-170 */
export function IsVirtualShadowMapDirectionalReceiverMaskEnabled(
    Cvars: VirtualShadowMapCvarLookup = VirtualShadowMapDefaultCvarValues
): boolean {
    return GetVirtualShadowMapCvarBool(Cvars, "r.Shadow.Virtual.UseReceiverMaskDirectional");
}

/**
 * `FVirtualShadowMapArray::InterpolateResolutionBias` (VirtualShadowMapArray.cpp:5712-5715).
 *
 * Note: `FMath::Lerp` is `A + Alpha * (B - A)` with T = float, so every intermediate is float32;
 * the call adds a clamp through `FMath::Max(BiasNonMoving, BiasMoving)`.
 */
export function InterpolateResolutionBias(
    BiasNonMoving: number,
    BiasMoving: number,
    LightMobilityFactor: number
): number {
    const A = Math.fround(BiasNonMoving);
    const B = Math.fround(BiasMoving);
    return fmathLerpFloat(A, fmathMax(A, B), LightMobilityFactor);
}

/** FVirtualShadowMapClipmap::FLevelData (VirtualShadowMapClipmap.h:164-174) */
class VirtualShadowMapClipmapLevelData {
    public ViewToClip: Matrix = Matrix.identity();
    public WorldCenter: Vector = { X: 0, Y: 0, Z: 0 };
    /** Offset from (0,0) to clipmap corner, in level radii */
    public CornerOffset: Int64Point = { X: 0, Y: 0 };
    /** Offset from LastLevel-snapped WorldCenter to clipmap corner, in level radii */
    public RelativeCornerOffset: IntPoint = { X: 0, Y: 0 };
    public WPODistanceDisableThresholdSquared = 0.0;
    public DynamicDepthCullRange: Vector2D = { X: 0, Y: FLT_MAX };
}

/** VirtualShadowMapClipmap.h:42-184 (FVirtualShadowMapClipmap) */
export class VirtualShadowMapClipmap {
    private readonly Config: VirtualShadowMapClipmapConfig;
    private readonly LightSceneInfo: VirtualShadowMapClipmapLightSceneInfo;
    /** CVar snapshot for this clipmap (UE reads the console variables on the render thread). */
    private readonly Cvars: VirtualShadowMapCvarLookup;

    /**
     * DependentView is the 'main' or visible geometry view that this view-dependent clipmap was
     * created for. Should only be used to identify the view during shadow projection.
     */
    private readonly DependentView: VirtualShadowMapClipmapDependentView | null;

    /**
     * Origin of the clipmap in world space
     * Usually aligns with the camera position from which it was created.
     * Note that the centers of each of the levels can be different as they are snapped to page
     * alignment at their respective scales.
     */
    public WorldOrigin: Vector = { X: 0, Y: 0, Z: 0 };
    public CameraToViewTarget: Vector = { X: 0, Y: 0, Z: 0 };

    public LightDirection: Vector = { X: 0, Y: 0, Z: 0 };

    /** Directional light rotation matrix (no translation) */
    public WorldToLightViewRotationMatrix: Matrix = Matrix.identity();

    public FirstLevel = 0;
    public ResolutionLodBias = 0.0;

    public LevelData: VirtualShadowMapClipmapLevelData[] = [];

    public PerLightCacheEntry: VirtualShadowMapPerLightCacheEntry | null = null;

    constructor(
        CacheManager: VirtualShadowMapClipmapCacheManager,
        LightSceneInfo: VirtualShadowMapClipmapLightSceneInfo,
        CameraViewMatrices: ViewMatrices,
        CameraViewRectSize: IntPoint,
        DependentView: VirtualShadowMapClipmapDependentView | null,
        LightMobilityFactor: number,
        InConfig?: VirtualShadowMapClipmapConfig,
        Cvars: VirtualShadowMapCvarLookup = VirtualShadowMapDefaultCvarValues
    ) {
        // When no explicit config is supplied it must be derived from the same CVar snapshot the
        // rest of the constructor uses; otherwise InConfig and Cvars could describe two different
        // console-variable states.
        this.Config = InConfig ?? VirtualShadowMapClipmapConfig.GetGlobal(Cvars);
        this.LightSceneInfo = LightSceneInfo;
        this.DependentView = DependentView;
        this.Cvars = Cvars;

        this.LightDirection = vectorGetSafeNormal(LightSceneInfo.LightDirection);
        const WorldToLightRotationMatrix = inverseRotationMatrix(
            toOrientationRotator(this.LightDirection)
        );

        const FaceMatrix = Matrix.fromPlanes(
            { X: 0, Y: 0, Z: 1, W: 0 },
            { X: 0, Y: 1, Z: 0, W: 0 },
            { X: -1, Y: 0, Z: 0, W: 0 },
            { X: 0, Y: 0, Z: 0, W: 1 }
        );

        this.WorldToLightViewRotationMatrix = WorldToLightRotationMatrix.multiply(FaceMatrix);
        // Pure rotation matrix
        const ViewToWorldRotationMatrix = this.WorldToLightViewRotationMatrix.getTransposed();

        // Optionally clamp camera viewport to avoid excessively low resolution shadows with
        // dynamic resolution
        const MinCameraViewportWidth = GetVirtualShadowMapCvarInt(
            Cvars,
            "r.Shadow.Virtual.Clipmap.MinCameraViewportWidth"
        );
        const bIsOrthographicCamera = !CameraViewMatrices.isPerspectiveProjection();

        let CameraViewportWidth = CameraViewRectSize.X;
        if (bIsOrthographicCamera) {
            CameraViewportWidth = fmathMax(
                Math.ceil(CameraViewMatrices.getClipToView().M[0][0] * 2.0),
                CameraViewportWidth
            );
        }
        CameraViewportWidth = fmathMax(MinCameraViewportWidth, CameraViewportWidth);

        // NOTE: Rotational (roll) invariance of the directional light depends on square pixels so
        // we just base everything on the camera X scales/resolution
        // NOTE: 0.5 because we double the size of the clipmap region below to handle snapping
        let LodScale = Math.fround(0.5 / CameraViewMatrices.getProjectionScale().X);
        LodScale = Math.fround(
            LodScale * Math.fround(VSM_VIRTUAL_MAX_RESOLUTION_XY / CameraViewportWidth)
        );

        // For now we adjust resolution by just biasing the page we look up in. This is wasteful in
        // terms of page table vs. just resizing the virtual shadow maps for each clipmap, but
        // convenient for now. This means we need to additionally bias which levels are present.
        let ResolutionLodBias = Math.fround(
            InterpolateResolutionBias(
                this.Config.ResolutionLodBias,
                this.Config.ResolutionLodBiasMoving,
                LightMobilityFactor
            ) + fmathLog2Float(LodScale)
        );
        // `ResolutionLodBias += GetLightSceneInfo().Proxy->GetVSMResolutionLodBias()` is a float
        // += (VirtualShadowMapClipmap.cpp:252; LightSceneProxy.h:131 returns float).
        ResolutionLodBias = Math.fround(
            ResolutionLodBias + Math.fround(LightSceneInfo.VSMResolutionLodBias)
        );
        // Clamp negative absolute resolution biases as they would exceed the maximum
        // resolution/ranges allocated
        this.ResolutionLodBias = Math.fround(fmathMax(0.0, ResolutionLodBias));

        this.WorldOrigin = CameraViewMatrices.getViewOrigin();
        this.CameraToViewTarget = { X: 0, Y: 0, Z: 0 };
        if (
            bIsOrthographicCamera &&
            GetVirtualShadowMapCvarBool(Cvars, "r.Ortho.VSM.ProjectViewOrigin")
        ) {
            /**
             * If enabled, use the ViewTarget location as the WorldOrigin location, this helps with
             * scaling VSMs in Ortho as the clipmaps emanate more evenly from the focus of the view.
             */
            this.CameraToViewTarget = CameraViewMatrices.getCameraToViewTarget();
            // TODO(vsm-deferred): the zero-length CameraToViewTarget raycast
            // (r.Ortho.VSM.RayCastViewOrigin) needs UWorld::LineTraceSingleByObjectType, which is
            // outside the phase-1 scope. The condition below is kept so the branch is visible:
            // if (CameraToViewTarget.Length() == 0.0f &&
            //     CVarOrthoVSMRayCastViewOrigin && DependentView && DependentView->Family &&
            //     DependentView->Family->Scene) { ... WorldOrigin + ViewForward * Hit.Distance ... }
            this.WorldOrigin = {
                X: this.WorldOrigin.X + this.CameraToViewTarget.X,
                Y: this.WorldOrigin.Y + this.CameraToViewTarget.Y,
                Z: this.WorldOrigin.Z + this.CameraToViewTarget.Z
            };
        }

        this.FirstLevel = this.Config.FirstLevel;
        let LastLevel = this.Config.LastLevel;
        if (
            bIsOrthographicCamera &&
            GetVirtualShadowMapCvarBool(Cvars, "r.Ortho.VSM.EstimateClipmapLevels")
        ) {
            /**
             * For Ortho projections, this branch bases the first level VSM on the set OrthoWidth.
             */
            const OrthoFirstLevel = Math.floor(
                fmathLog2Float(Math.fround(CameraViewMatrices.getClipToView().M[0][0]))
            );
            if (OrthoFirstLevel > this.FirstLevel) {
                // Only apply the ortho level if it above the desired minimum first level.
                this.FirstLevel = OrthoFirstLevel;
            }
            // Allow manual correction using the Ortho only FirstLevel bias.
            this.FirstLevel = fmathMax(
                this.FirstLevel + GetVirtualShadowMapCvarInt(Cvars, "r.Ortho.VSM.ClipmapLODBias"),
                0
            );
        }

        LastLevel = fmathMax(this.FirstLevel, LastLevel);
        const LevelCount = LastLevel - this.FirstLevel + 1;

        // Per-clipmap projection data
        this.LevelData = [];
        for (let LevelIndex = 0; LevelIndex < LevelCount; LevelIndex++) {
            this.LevelData.push(new VirtualShadowMapClipmapLevelData());
        }

        // Enable various fast paths if we are not storing cache data
        const bUncached = this.Config.bForceInvalidate || !CacheManager.IsCacheEnabled();

        // TODO: We need a light/cache entry for every light/VSM now, but scene captures may not
        // have persistent view state for indexing.
        const UniqueViewKey = DependentView?.ViewKey ?? 0;
        this.PerLightCacheEntry = CacheManager.FindCreateLightCacheEntry(
            LightSceneInfo.LightId,
            UniqueViewKey,
            LevelCount,
            this.Config.ShadowTypeId
        );
        this.PerLightCacheEntry.UpdateClipmap(
            { LightDirection: this.LightDirection, FirstLevel: this.FirstLevel },
            bUncached,
            this.Config.bUseReceiverMask
        );

        const RadiiPerLevel = 4;
        const SnappedOriginLn = this.WorldToLightViewRotationMatrix.transformPosition(
            this.WorldOrigin
        );
        {
            const RadiusLn = Math.trunc(GetLevelRadius(LastLevel));
            const OriginSnapUnitsLn: Int64Point = {
                X: fmathRoundToInt64(SnappedOriginLn.X / RadiusLn),
                Y: fmathRoundToInt64(SnappedOriginLn.Y / RadiusLn)
            };
            SnappedOriginLn.X = OriginSnapUnitsLn.X * RadiusLn;
            SnappedOriginLn.Y = OriginSnapUnitsLn.Y * RadiusLn;
        }

        // We expand the depth range of the clipmap level to allow for camera movement without
        // having to invalidate cached shadow data
        // (See VirtualShadowMapCacheManager::UpdateClipmap for invalidation logic.)
        // This also better accomodates SMRT where we want to avoid stepping outside of the Z
        // bounds of a given clipmap
        const ViewRadiusZScale = GetVirtualShadowMapCvarFloat(
            Cvars,
            "r.Shadow.Virtual.Clipmap.ZRangeScale"
        );
        const ViewCenter = this.WorldToLightViewRotationMatrix.transformPosition(this.WorldOrigin);

        let PrevCullDistance = 0.0;
        for (let ClipmapIndex = 0; ClipmapIndex < LevelCount; ++ClipmapIndex) {
            const Level = this.LevelData[ClipmapIndex];
            const AbsoluteLevel = ClipmapIndex + this.FirstLevel; // Absolute (virtual) level index

            const RawLevelRadius = GetLevelRadius(AbsoluteLevel);

            const HalfLevelDim = 2.0 * RawLevelRadius;
            const SnapSize = RawLevelRadius;

            const SnappedViewCenter: Vector = { ...ViewCenter };
            const CenterSnapUnits: Vector2D = {
                X: fmathRoundToDouble(ViewCenter.X / SnapSize),
                Y: fmathRoundToDouble(ViewCenter.Y / SnapSize)
            };
            SnappedViewCenter.X = CenterSnapUnits.X * SnapSize;
            SnappedViewCenter.Y = CenterSnapUnits.Y * SnapSize;

            const CornerOffset: Int64Point = { X: 0, Y: 0 };
            CornerOffset.X = -Math.trunc(CenterSnapUnits.X) + RadiiPerLevel / 2;
            CornerOffset.Y = Math.trunc(CenterSnapUnits.Y) + RadiiPerLevel / 2;

            const SnappedWorldCenter =
                ViewToWorldRotationMatrix.transformPosition(SnappedViewCenter);

            Level.WorldCenter = {
                X: SnappedWorldCenter.X,
                Y: SnappedWorldCenter.Y,
                Z: SnappedWorldCenter.Z
            };
            Level.CornerOffset = CornerOffset;

            // A relative corner offset is used for LWC reasons.
            // The reference point is WorldOrigin snapped to a grid of GetLevelRadius(LastLevel),
            // because points on this grid are guaranteed to also be present on lower levels,
            // therefore allowing the offsets to represented as factors of level radii without
            // precision loss.
            const SnappedPageOriginLi: Int64Point = {
                X: -SnappedViewCenter.X,
                Y: SnappedViewCenter.Y
            };
            const SnappedPageOriginLn: Int64Point = {
                X: -SnappedOriginLn.X,
                Y: SnappedOriginLn.Y
            };
            const RelativeCornerOffset: Int64Point = {
                X:
                    SnappedPageOriginLi.X -
                    SnappedPageOriginLn.X +
                    (RadiiPerLevel / 2) * Math.trunc(SnapSize),
                Y:
                    SnappedPageOriginLi.Y -
                    SnappedPageOriginLn.Y +
                    (RadiiPerLevel / 2) * Math.trunc(SnapSize)
            };
            Level.RelativeCornerOffset = {
                X: Math.trunc(RelativeCornerOffset.X / SnapSize),
                Y: Math.trunc(RelativeCornerOffset.Y / SnapSize)
            };

            // Check if we have a cache entry for this level
            // If we do and it covers our required depth range, we can use cached pages. Otherwise
            // we need to invalidate.
            const ClipmapLevelEntry = this.PerLightCacheEntry.ShadowMapEntries[ClipmapIndex];

            let ViewRadiusZ = RawLevelRadius * ViewRadiusZScale;
            let ViewCenterDeltaZ = 0.0;

            // We snap to half the size of the VSM at each level
            // check((FVirtualShadowMap::Level0DimPagesXY & 1) == 0);
            const PageOffset: Int64Point = {
                X: CornerOffset.X * (VSM_LEVEL0_DIM_PAGES_XY >> 2),
                Y: CornerOffset.Y * (VSM_LEVEL0_DIM_PAGES_XY >> 2)
            };

            // This is the "WPO distance disable" threshold at which we allow WPO animation into
            // this clipmap
            // See VirtualShadowMapIsWPOAllowed in VirtualShadowMappageCacheCommon.ush
            if (
                GetVirtualShadowMapCvarInt(Cvars, "r.Shadow.Virtual.Clipmap.WPODisableDistance") > 0
            ) {
                const WPODisableDistanceLodBias = GetVirtualShadowMapCvarInt(
                    Cvars,
                    "r.Shadow.Virtual.Clipmap.WPODisableDistance.LodBias"
                );
                const WPOThresholdCombinedLevel = fmathCeilToDouble(
                    AbsoluteLevel - WPODisableDistanceLodBias - this.ResolutionLodBias
                );
                // NOTE: Squared
                Level.WPODistanceDisableThresholdSquared = fmathPow(
                    2.0,
                    2.0 * WPOThresholdCombinedLevel
                );
            } else {
                Level.WPODistanceDisableThresholdSquared = 0.0;
            }

            ClipmapLevelEntry.UpdateClipmapLevel(
                this.PerLightCacheEntry,
                PageOffset,
                RawLevelRadius,
                ViewCenter.Z,
                ViewRadiusZ,
                Level.WPODistanceDisableThresholdSquared,
                Cvars
            );

            // Update min/max Z based on the cached page (if present and valid)
            // We need to ensure we use a consistent depth range as the camera moves for each level
            ViewCenterDeltaZ = ViewCenter.Z - ClipmapLevelEntry.ViewCenterZ;
            ViewRadiusZ = ClipmapLevelEntry.ViewRadiusZ;

            Level.DynamicDepthCullRange.X = 0.0;
            Level.DynamicDepthCullRange.Y = FLT_MAX;

            // `GetLevelRadius(static_cast<float>(AbsoluteLevel) - ResolutionLodBias)`: both the
            // subtraction and the argument are float32.
            const CullingEndDistance = GetLevelRadius(
                Math.fround(Math.fround(AbsoluteLevel) - this.ResolutionLodBias)
            );
            // TODO: Maybe we remove this path if we end up swapping things to uncached dynamically
            // This path changes the depth range and could have visual effects in some edge cases
            if (this.Config.bForceInvalidate && this.Config.bCullDynamicTightly) {
                // Far plane in the clipmap should be just the end of the visible range
                const ViewRangeZ = CullingEndDistance + ViewRadiusZ;
                const ZScale = 1.0 / ViewRangeZ;
                const ZOffset = ViewRadiusZ;
                Level.ViewToClip = reversedZOrthoMatrix(
                    HalfLevelDim,
                    HalfLevelDim,
                    ZScale,
                    ZOffset
                );
            } else {
                // NOTE: These values are all in regular ranges after being offset
                const ZScale = 0.5 / ViewRadiusZ;
                const ZOffset = ViewRadiusZ + ViewCenterDeltaZ;
                Level.ViewToClip = reversedZOrthoMatrix(
                    HalfLevelDim,
                    HalfLevelDim,
                    ZScale,
                    ZOffset
                );

                // With receiver mask enabled, dynamic is uncached and thus can be culled tightly
                if (this.Config.bUseReceiverMask && this.Config.bCullDynamicTightly) {
                    // We subtract the LodBias here because we know that we'll only ever render
                    // objects to a fraction of the clipmap range based on the biasing.
                    Level.DynamicDepthCullRange.X = Math.fround(
                        Level.ViewToClip.transformPosition({
                            X: 0.0,
                            Y: 0.0,
                            Z: CullingEndDistance
                        }).Z
                    );
                }
            }

            if (this.Config.bHasPrefilteredDistant) {
                // ensureMsgf(Config.bForceInvalidate && Config.bCullDynamicTightly, ...)
                Level.DynamicDepthCullRange.X = Math.fround(
                    Level.ViewToClip.transformPosition({
                        X: 0.0,
                        Y: 0.0,
                        Z: -PrevCullDistance
                    }).Z
                );
                Level.DynamicDepthCullRange.Y = Math.fround(
                    Level.ViewToClip.transformPosition({
                        X: 0.0,
                        Y: 0.0,
                        Z: -CullingEndDistance
                    }).Z
                );
                PrevCullDistance = CullingEndDistance;
            }

            // Update the entry with the new projection data
            ClipmapLevelEntry.ProjectionData = this.ComputeProjectionShaderData(ClipmapIndex);
        }

        this.ComputeBoundingVolumes(this.WorldOrigin);
    }

    /** VirtualShadowMapClipmap.h:101 / .cpp:485-488 */
    public GetProjectionShaderData(
        ClipmapIndex: number
    ): VirtualShadowMapProjectionShaderData | null {
        return this.PerLightCacheEntry!.ShadowMapEntries[ClipmapIndex].ProjectionData;
    }

    /**
     * VirtualShadowMapClipmap.cpp:490-502.
     *
     * TODO(vsm-deferred): FVirtualShadowMapClipmap::ComputeBoundingVolumes — needs
     * Engine/Source/Runtime/Core/Public/ConvexVolume.h (not part of the local checkout).
     * The ported body is:
     *   ViewFrustumBounds = FConvexVolume();
     *   BoundingSphere = FSphere(ViewOrigin, GetMaxRadius());
     */
    private ComputeBoundingVolumes(ViewOrigin: Vector): void {
        void ViewOrigin;
    }

    /** VirtualShadowMapClipmap.cpp:504-507 */
    public GetMaxRadius(): number {
        return GetLevelRadius(this.GetClipmapLevel(this.GetLevelCount() - 1));
    }

    /** VirtualShadowMapClipmap.cpp:509-526 */
    public GetViewMatrices(ClipmapIndex: number): ViewMatrices {
        const Level = this.LevelData[ClipmapIndex];

        // NOTE: Be careful here! There's special logic in FViewMatrices around ViewOrigin for
        // ortho projections we need to bypass...
        const Initializer: MinimalViewMatricesInitializer = {
            ViewOrigin: Level.WorldCenter,
            ViewRotationMatrix: this.WorldToLightViewRotationMatrix,
            ProjectionMatrix: Level.ViewToClip,
            CameraToViewTarget: { X: 0, Y: 0, Z: 0 }
        };
        // TODO(vsm-deferred): Initializer.ConstrainedViewRect =
        // FIntRect(0, 0, FVirtualShadowMap::VirtualMaxResolutionXY,
        //          FVirtualShadowMap::VirtualMaxResolutionXY);
        return new ViewMatrices(Initializer);
    }

    /** VirtualShadowMapClipmap.h:70-73 */
    public GetLevelCount(): number {
        return this.LevelData.length;
    }

    /** Get absolute clipmap level from index (0..GetLevelCount()) (VirtualShadowMapClipmap.h:76-79) */
    public GetClipmapLevel(ClipmapIndex: number): number {
        return this.FirstLevel + ClipmapIndex;
    }

    /** VirtualShadowMapClipmap.h:81-84 */
    public GetPreViewTranslation(ClipmapIndex: number): Vector {
        const WorldCenter = this.LevelData[ClipmapIndex].WorldCenter;
        return { X: -WorldCenter.X, Y: -WorldCenter.Y, Z: -WorldCenter.Z };
    }

    /** VirtualShadowMapClipmap.h:86-89 */
    public GetViewToClipMatrix(ClipmapIndex: number): Matrix {
        return this.LevelData[ClipmapIndex].ViewToClip;
    }

    /** VirtualShadowMapClipmap.h:91-94 */
    public GetWorldToLightViewRotationMatrix(): Matrix {
        return this.WorldToLightViewRotationMatrix;
    }

    /** VirtualShadowMapClipmap.h:103-106 */
    public GetWorldOrigin(): Vector {
        return this.WorldOrigin;
    }

    /** VirtualShadowMapClipmap.h:57-61 */
    public GetDynamicDepthCullRange(ClipmapIndex: number): Vector2D {
        return this.LevelData[ClipmapIndex].DynamicDepthCullRange;
    }

    /** VirtualShadowMapClipmap.h:63 */
    public GetConfig(): VirtualShadowMapClipmapConfig {
        return this.Config;
    }

    /** VirtualShadowMapClipmap.h:133 */
    public IsFirstPersonShadow(): boolean {
        return this.Config.bIsFirstPersonShadow;
    }

    /** VirtualShadowMapClipmap.cpp:175-180 */
    public static GetLevelRadius(AbsoluteLevel: number): number {
        return GetLevelRadius(AbsoluteLevel);
    }

    /** VirtualShadowMapClipmap.cpp:540-608 */
    public ComputeProjectionShaderData(ClipmapIndex: number): VirtualShadowMapProjectionShaderData {
        const Level = this.LevelData[ClipmapIndex];

        const PreViewTranslation = this.GetPreViewTranslation(ClipmapIndex);
        const PreViewTranslationDF = new FDFVector3(PreViewTranslation);

        // WorldOrigin should be near the Level.WorldCenter, so we can make it relative
        // NOTE: We need to negate so that it's not opposite though
        const ClipmapWorldOriginOffset: Vector = {
            X: this.WorldOrigin.X + PreViewTranslation.X,
            Y: this.WorldOrigin.Y + PreViewTranslation.Y,
            Z: this.WorldOrigin.Z + PreViewTranslation.Z
        };

        // NOTE: Some shader logic (projection, etc) assumes some of these parameters are constant
        // across all levels in a clipmap
        const TranslatedWorldToShadowUVMatrix = CalcTranslatedWorldToShadowUVMatrix(
            this.WorldToLightViewRotationMatrix,
            Level.ViewToClip
        );

        const Data: VirtualShadowMapProjectionShaderData = {
            ShadowViewToClipMatrix: matrix44f(Level.ViewToClip),
            TranslatedWorldToShadowUVMatrix: matrix44f(TranslatedWorldToShadowUVMatrix),
            ShadowUVToTranslatedWorldMatrix: matrix44f(TranslatedWorldToShadowUVMatrix.inverse()),
            TranslatedWorldToShadowUVNormalMatrix: matrix44f(
                CalcTranslatedWorldToShadowUVNormalMatrix(
                    this.WorldToLightViewRotationMatrix,
                    Level.ViewToClip
                )
            ),
            // Negative to be consistent with FLightShaderParameters/GetDeferredLightParameters
            LightDirection: {
                X: Math.fround(-this.LightDirection.X),
                Y: Math.fround(-this.LightDirection.Y),
                Z: Math.fround(-this.LightDirection.Z)
            },
            LightType: LightType_Directional,
            PreViewTranslationHigh: PreViewTranslationDF.High,
            // NOTE: FVirtualShadowMapClipmap::ComputeProjectionShaderData never assigns LightRadius
            // (the C++ struct member is uninitialized for this path). 0.0f is used to keep the TS
            // struct deterministic; the value is only consumed by local lights.
            LightRadius: 0.0,
            PreViewTranslationLow: PreViewTranslationDF.Low,
            // Slightly different meaning for clipmaps (includes camera pixel size scaling stuff)
            // and local lights (raw bias)
            ResolutionLodBias: Math.fround(this.ResolutionLodBias),
            ClipmapWorldOriginOffset: {
                X: Math.fround(ClipmapWorldOriginOffset.X),
                Y: Math.fround(ClipmapWorldOriginOffset.Y),
                Z: Math.fround(ClipmapWorldOriginOffset.Z)
            },
            LightSourceRadius: Math.fround(this.LightSceneInfo.SourceRadius),
            ClipmapCornerRelativeOffset: {
                X: Level.RelativeCornerOffset.X,
                Y: Level.RelativeCornerOffset.Y
            },
            ClipmapLevel_ClipmapLevelCountRemaining: PackClipmapLevelAndCount(
                this.FirstLevel,
                ClipmapIndex,
                this.LevelData.length - ClipmapIndex
            ),
            PackedCullingViewId: PackCullingViewId(
                this.DependentView!.SceneRendererPrimaryViewId,
                this.DependentView!.PersistentViewIdIndex
            ),
            Flags: 0,
            ClipmapLevelWPODistanceDisableThresholdSquared: Math.fround(
                Level.WPODistanceDisableThresholdSquared
            ),
            TexelDitherScale: Math.fround(this.LightSceneInfo.VSMTexelDitherScale),
            MinMipLevel: 0,
            LightId: this.LightSceneInfo.LightId,
            DynamicDepthCullRange: { X: 0.0, Y: FLT_MAX }
        };

        const ClipmapLevel = this.FirstLevel + ClipmapIndex;
        const ClipmapLevelCountRemaining = this.LevelData.length - ClipmapIndex;

        if (this.Config.bHasPrefilteredDistant) {
            Data.DynamicDepthCullRange = {
                X: Math.fround(Level.DynamicDepthCullRange.X),
                Y: Math.fround(Level.DynamicDepthCullRange.Y)
            };
            Data.Flags |= VSM_PROJ_FLAG_HAS_PREFILTERED_DISTANT;
        }

        if (this.Config.FirstCoarseLevel >= 0) {
            if (
                (ClipmapLevel >= this.Config.FirstCoarseLevel &&
                    ClipmapLevel <= this.Config.LastCoarseLevel) ||
                // Always mark coarse pages in the last level for clouds/skyatmosphere
                ClipmapLevelCountRemaining === 1
            ) {
                Data.Flags |= VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL;
            }
        }
        if (this.Config.bIsFirstPersonShadow) {
            Data.Flags |= VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW;
        }
        if (this.Config.bUseReceiverMask) {
            Data.Flags |= VSM_PROJ_FLAG_USE_RECEIVER_MASK;
        }

        // If the coarse pages mode is 2, we suppress invalidaitons of pages not marked as "detail
        // geometry". Coarse pages are not marked with this flag so will not be invalidated.
        if (
            GetVirtualShadowMapCvarInt(
                this.Cvars,
                "r.Shadow.Virtual.MarkCoarsePagesDirectional"
            ) === 2
        ) {
            Data.Flags |= VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE;
        }

        if (this.PerLightCacheEntry!.IsUncached()) {
            Data.Flags |= VSM_PROJ_FLAG_UNCACHED;
        }

        return Data;
    }
}

/** FVirtualShadowMapClipmap::GetLevelRadius (VirtualShadowMapClipmap.cpp:175-180). */
export function GetLevelRadius(AbsoluteLevel: number): number {
    // NOTE: Virtual clipmap indices can be negative (although not commonly)
    // Clipmap level rounds *down*, so radius needs to cover out to 2^(Level+1), where it flips
    // (FMath::Pow(float, float): the argument is a float parameter, so it is coerced to float32
    // before the `AbsoluteLevel + 1.0f` addition, and the result is float32.)
    return Math.fround(fmathPow(2.0, Math.fround(Math.fround(AbsoluteLevel) + 1.0)));
}

/** VirtualShadowMapClipmap.cpp:528-538 */
export function PackClipmapLevelAndCount(
    FirstLevel: number,
    ClipmapIndex: number,
    ClipmapLevelCountRemaining: number
): number {
    const ClipmapLevel = FirstLevel + ClipmapIndex;
    // check(ClipmapLevel + VSM_PACKED_CLIP_LEVEL_BIAS >= 0);
    // check(ClipmapLevelCountRemaining >= 0 && ClipmapLevelCountRemaining <= 0xFF);
    // check(ClipmapIndex >= 0 && ClipmapIndex <= 0xFF);

    return (
        (((ClipmapLevel + VSM_PACKED_CLIP_LEVEL_BIAS) << 16) |
            (ClipmapIndex << 8) |
            ClipmapLevelCountRemaining) >>>
        0
    );
}
