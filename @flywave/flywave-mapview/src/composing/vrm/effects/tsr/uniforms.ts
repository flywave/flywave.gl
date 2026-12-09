// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Uniform container for the UE 5.8.4 TSR port.  Every field maps to a
 * parameter documented in `TemporalSuperResolution.cpp` / the TSR shaders;
 * the frame-to-frame values are written by `TemporalSuperResolutionNode`
 * (see `tsr.ts`).
 */

import { uniform, vec4, int } from "three/tsl";
import { Matrix4, Vector2, Vector3, Vector4 } from "three/webgpu";

/** Wraps a `(scale.xy, bias.zw)` uniform pair (FScreenTransform). */
export interface TransformUniform {
    /** vec4 uniform: xy = scale, zw = bias. */
    value: any;
    scale: any;
    bias: any;
}

const transform = (sx = 1, sy = 1, bx = 0, by = 0): TransformUniform => {
    const value = uniform(new Vector4(sx, sy, bx, by));
    return { value, scale: value.xy, bias: value.zw };
};

const vec2u = (x = 1, y = 1): any => uniform(new Vector2(x, y));
const vec3u = (x = 0, y = 0, z = 0): any => uniform(new Vector3(x, y, z));
const mat4u = (): any => uniform(new Matrix4());
const f = (v = 0): any => uniform(v);

export class TSRUniforms {
    // ---- viewport / sizes -------------------------------------------------
    uInputSize = vec2u(1, 1);
    uInputInvExtent = vec2u(1, 1);
    uInputViewportMin = vec2u(0, 0);
    uInputViewportMax = vec2u(1, 1);
    uHistorySize = vec2u(1, 1);
    uHistoryInvExtent = vec2u(1, 1);
    uOutputSize = vec2u(1, 1);
    uOutputInvSize = vec2u(1, 1);
    uInputJitter = vec2u(0, 0);
    uCameraCut = f(1);

    // ---- velocity / viewport helpers -------------------------------------
    /** (InputPixelPosToScreenPos).Scale and its reciprocal. */
    uInputPixelVelocityToScreenVelocity = vec2u(1, -1);
    uScreenVelocityToInputPixelVelocity = vec2u(1, -1);
    /** GetScreenPassTextureViewportParameters for the full input viewport. */
    uInputScreenPosToViewportScale = vec2u(0.5, -0.5);
    uInputScreenPosToViewportBias = vec2u(0.5, 0.5);
    uInputBilinearMin = vec2u(0, 0);
    uInputBilinearMax = vec2u(1, 1);
    /** Input UV bounds expanded by one texel (DilateVelocity prev-buffer). */
    uPrevOutputBufferUVMin = vec2u(0, 0);
    uPrevOutputBufferUVMax = vec2u(1, 1);
    uInvFlickeringMaxParallaxVelocity = f(0.1);
    /** r.TSR.ReprojectionField.AntiAliasPixelSpeed squared (already divided). */
    uReprojectionFieldAntiAliasVelocityThreshold = f(1);

    // ---- history slice layout (atlas) ------------------------------------
    uHistorySliceScaleV = f(1);
    uPrevSliceOffsetV = f(0);
    uResSliceOffsetV = f(0);
    uPrevHistoryBilinearMin = vec2u(0, 0);
    uPrevHistoryBilinearMax = vec2u(1, 1);
    uResHistoryBilinearMin = vec2u(0, 0);
    uResHistoryBilinearMax = vec2u(1, 1);
    uGuideSliceScaleV = f(1);
    uPrevGuideSliceOffsetV = f(0);
    uResGuideSliceOffsetV = f(0);
    /** Pixel row offsets of the guide atlas slices (storage stores). */
    uPrevGuideSlicePixelY = f(0);
    uResGuideSlicePixelY = f(0);
    uCurrentGuideSlicePixelY = f(0);
    uPrevHistorySliceOffsetV = f(0);
    /** Current-frame slice offset in the history atlas (Resolve reads it). */
    uCurrentHistorySliceOffsetV = f(0);
    /** Resurrection slice offset in the history atlas (V fraction). */
    uResHistorySliceOffsetV = f(0);
    uCurrentHistorySlicePixelY = f(0);
    /** Reprojected guide atlas (2 slices: 0 = prev, 1 = resurrection). */
    uReprojGuideSliceScaleV = f(0.5);
    uPrevReprojGuideOffsetV = f(0);
    uResReprojGuideOffsetV = f(0.5);
    uPrevReprojGuideBilinearMin = vec2u(0, 0);
    uPrevReprojGuideBilinearMax = vec2u(1, 1);
    uResReprojGuideBilinearMin = vec2u(0, 0);
    uResReprojGuideBilinearMax = vec2u(1, 1);
    uPrevGuideBilinearMin = vec2u(0, 0);
    uPrevGuideBilinearMax = vec2u(1, 1);
    uResGuideBilinearMin = vec2u(0, 0);
    uResGuideBilinearMax = vec2u(1, 1);

    // ---- history update constants ----------------------------------------
    uHistorySampleCount = f(16);
    uHistoryHisteresis = f(1 / 16);
    uWeightClampingRejection = f(0);
    uWeightClampingPixelSpeedAmplitude = f(0);
    uInvWeightClampingPixelSpeed = f(1);
    uInputToHistoryFactor = f(1);
    uHistoryArrayHighFrequency = f(0);
    uHistoryPreExposureCorrection = f(1);
    uResurrectionPreExposureCorrection = f(1);
    uHistoryQuantizationError = vec3u(1 / 1024, 1 / 1024, 1 / 1024);
    uHistoryGuideQuantizationError = vec3u(1 / 1024, 1 / 1024, 1 / 1024);
    uSceneColorOutputQuantizationError = vec3u(1 / 1024, 1 / 1024, 1 / 1024);

    // ---- frame / rejection ----------------------------------------------
    uFrameIndex = f(0);
    uFrameIndexMod8 = f(0);
    uExposureOffsetFactor = f(1);
    uTheoricBlendFactor = f(0.5);
    uFlickeringFramePeriod = f(0);
    uTotalVariationInvThreshold = vec2u(0, 0);
    uRejectShadingMode = int(1);
    uThinGeometryAffectMoireError = int(0);
    uMaxHistorySampleCount = f(16);

    // ---- matrices --------------------------------------------------------
    uClipToPrevClip = mat4u();
    uRotationalClipToPrevClip = mat4u();
    uClipToResurrectionClip = mat4u();
    uScreenToTranslatedWorld = mat4u();
    uPrevScreenToTranslatedWorld = mat4u();
    uPreViewTranslationOffset = vec3u(0, 0, 0);
    /** (A, B) with W = A / (deviceZ + B) — derived from the projection. */
    uDepthToW = vec2u(1, 0);
    /** 2*tan(FovY/2) / inputHeight. */
    uDepthPixelRadiusK = f(1 / 1080);

    // ---- resurrection jacobian ------------------------------------------
    uResurrectionJacobianXMul = vec2u(0, 0);
    uResurrectionJacobianXAdd = vec2u(0, 0);
    uResurrectionJacobianYMul = vec2u(0, 0);
    uResurrectionJacobianYAdd = vec2u(0, 0);

    // ---- transforms (FScreenTransform parameters) -----------------------
    uInputPixelPosToScreenPos = transform();
    uInputPixelPosToReprojectScreenPos = transform();
    uScreenPosToPrevHistoryBufferUV = transform();
    uScreenPosToResurrectionGuideBufferUV = transform();
    uHistoryPixelPosToViewportUV = transform();
    uHistoryPixelPosToScreenPos = transform();
    uViewportUVToInputPPCo = transform();
    uHistoryPixelPosToInputPPCo = transform();
    uDispatchThreadToHistoryPixelPos = transform();
    uInputPixelPosToTranslucencyTextureUV = transform();

    // ---- thin geometry ---------------------------------------------------
    uThinGeometryMinKeepLineContrast = f(0);
    uThinGeometryMaxRelaxationWeight = f(0.037);
    uThinGeometryHighContrastLineFadeRate = f(0.1);
    uThinGeometryHighContrastLineFadeRateInsideRegion = f(0.03);
    uThinGeometryHighContrastLineWeight = f(0.6);
    uThinGeometryTranslucencyRejectionThreshold = f(0.6);
    uThinGeometryErrorMultiplier = f(200);
    uThinGeometryIntensityLineDetection = int(1);

    // ---- per-frame booleans (as int uniforms) ----------------------------
    uSupportsReprojectionField = int(1);
    uSupportsResurrection = int(1);
    uSupportsFlickering = int(1);
    uSupportsThinGeometry = int(0);

    /** Set by the node each frame (not a UE cvar — engine-side switches). */
    uOutputToHistoryResolutionFractionSquare = f(1);
}

/** Texture resources used across the TSR passes (see `tsr.ts`). */
export interface TSRTextureSet {
    // input-sized
    luma: any;
    /** Packed Dilate outputs: r=dilateMask/255, g=depthError/255,
     *  b=movingMask/255, a=thinGeometryOffsetByte/255. */
    dilateAux: any;
    closestDepth: any;
    /** Dilated reprojection boundary (encoded, byte packed). */
    reprojBoundary: any;
    reprojHoleFilledVector: any;
    reprojJacobian: any;
    decimateMask: any;
    rejection: any;
    inputSceneColor: any;
    ldrLuma: any;
    aaOffset: any;
    // guide-sized (= input) atlases
    guide: any; // FrameStorageCount slices
    moire: any;
    reprojGuide: any; // 2 slices (prev, resurrection)
    reprojMoire: any;
    // history-sized atlases
    historyColor: any;
    historyMetadata: any;
    // output-sized
    output: any;
    // rejection staging pool
    staging: any[];
}

export interface ITSRPassConfig {
    /** sg.AntiAliasingQuality equivalent: 0..3 (see BaseScalability.ini). */
    quality: number;
    /** Screen percentage of the scene pass (r.ScreenPercentage). */
    screenPercentage: number;
    /** r.TSR.History.SampleCount (clamped 8..32 by the node). */
    historySampleCount: number;
    /** r.TSR.History.ScreenPercentage override (0 = quality preset). */
    historyScreenPercentage?: number;
    /** r.TSR.History.UpdateQuality override (-1 = quality preset). */
    historyUpdateQuality?: number;
    /** r.TSR.ShadingRejection.Mode. */
    shadingRejectionMode: number;
    /** r.TSR.ShadingRejection.SampleCount. */
    shadingRejectionSampleCount: number;
    /** r.TSR.Velocity.WeightClampingSampleCount / PixelSpeed. */
    velocityWeightClampingSampleCount: number;
    velocityWeightClampingPixelSpeed: number;
    /** r.TSR.ReprojectionField (bool) and r.TSR.ReprojectionField.AntiAliasPixelSpeed. */
    reprojectionField: boolean;
    reprojectionFieldAntiAliasPixelSpeed: number;
    /** r.TSR.RejectionAntiAliasingQuality (0..2). */
    rejectionAntiAliasingQuality: number;
    /** r.TSR.Resurrection + PersistentFrameCount/Interval. */
    resurrection: boolean;
    resurrectionPersistentFrameCount: number;
    resurrectionPersistentFrameInterval: number;
    /** r.TSR.ShadingRejection.Flickering series. */
    flickering: boolean;
    flickeringPeriod: number;
    flickeringFrameRateCap: number;
    flickeringAdjustToFrameRate: boolean;
    flickeringMaxParallaxVelocity: number;
    /** r.TSR.ShadingRejection.ExposureOffset (EV). */
    shadingRejectionExposureOffset: number;
}
