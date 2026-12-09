// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

/**
 * TSR Prepare / Expose / GuideUpdate — UE 5.8.4 port of
 * `TSRRejectShading.usf` + `TSRShadingAnalysis.ush`.
 *
 * MeasureRejection itself lives in `tile.ts`: it is the LDS stage-exchange
 * reconstruction of UE's in-tile convolution network.  What remains here are
 * the passes that are per-pixel by nature:
 *
 *  - `buildPrepareScene`   — composed scene colour + LDR luma (RejectShading
 *                            :598-628, `MeasureFlickeringLuma` input).
 *  - `buildStageExposed`   — ExposedInput / ExposedHistory /
 *                            ExposedResurrectedHistory in SMCS, consumed by
 *                            the C2 tile kernel and by the guide.
 *  - `buildGuideUpdate`    — UpdateGuide + the rejection encoding + the
 *                            resurrection reprojection-field overwrite
 *                            (RejectShading :791-914, :332-377).  The field
 *                            overwrite shares the resurrection decision with
 *                            the guide, so it runs in the same pass.
 */

import {
    abs,
    dot,
    float,
    Fn,
    If,
    ivec2,
    localId,
    max,
    min,
    or,
    select,
    texture,
    textureStore,
    uint,
    vec2,
    vec3,
    vec4,
    workgroupId
} from "three/tsl";

import {
    loadTex,
    encodeBytes,
    encodeReprojectionJacobian,
    encodeReprojectionVector,
    gcsToLinear3,
    gcsToSMCS3,
    linearToGCS3,
    linearToSMCS3,
    min3x3,
    quantizeForFloat,
    rand16ToFloat,
    rand3DPCG16X,
    safeRcp,
    HISTORY_ACCUMULATION_PERCEPTION_ADD
} from "./common";
import type { TSRCtx } from "./types";

// ---------------------------------------------------------------------------
// Prepare: composed scene colour + LDR luma (RejectShading.usf:598-628)
// ---------------------------------------------------------------------------

export function buildPrepareScene(
    ctx: TSRCtx,
    colorNode: any,
    inputSceneColor: any,
    ldrLuma: any
): any {
    const u = ctx.u;
    return Fn(() => {
        const gx = workgroupId.x.mul(8).add(localId.x).toVar();
        const gy = workgroupId.y.mul(8).add(localId.y).toVar();
        If(or(gx.greaterThanEqual(u.uInputSize.x), gy.greaterThanEqual(u.uInputSize.y)), () => {
            return;
        });
        const coord = ivec2(gx, gy);
        const color = colorNode.load(coord).toVar();
        const clamped = min(color, vec4(65024, 65024, 65024, 1)).toVar();

        // ComputeSpatialAntiAliaserLumaLDR (TSRShadingAnalysis.ush:173-187)
        const pixelLuma = dot(clamped.rgb, vec3(0.299, 0.587, 0.114));
        const lumaLdr = pixelLuma.div(pixelLuma.add(0.5));

        // Stochastic quantization (TSRRejectShading.usf:612-620)
        const rand = rand3DPCG16X(
            gx.sub(u.uInputViewportMin.x).toInt(),
            gy.sub(u.uInputViewportMin.y).toInt(),
            u.uFrameIndexMod8.toInt()
        );
        const e = rand16ToFloat(rand);
        const dithered = vec4(
            quantizeForFloat(clamped.rgb, e, u.uSceneColorOutputQuantizationError),
            1
        );
        textureStore(inputSceneColor, coord, dithered);
        textureStore(ldrLuma, coord, vec4(lumaLdr, 0, 0, 1));
    })().computeKernel([8, 8, 1]);
}

// ---------------------------------------------------------------------------
// ExposedInput / ExposedHistory / ExposedResurrectedHistory
// ---------------------------------------------------------------------------

export interface ExposedInputs {
    inputSceneColor: any;
    reprojGuide: any;
    decimateMask: any;
    resurrectionFlag: any;
}

export interface ExposedOutputs {
    exInput: any;
    exHistory: any;
    exResHistory: any;
}

export function buildStageExposed(
    ctx: TSRCtx,
    s: ExposedInputs,
    o: ExposedOutputs
): any {
    const u = ctx.u;
    const W = u.uInputSize.x;
    const H = u.uInputSize.y;
    return Fn(() => {
        const gx = workgroupId.x.mul(8).add(localId.x).toVar();
        const gy = workgroupId.y.mul(8).add(localId.y).toVar();
        If(or(gx.greaterThanEqual(W), gy.greaterThanEqual(H)), () => {
            return;
        });
        const coord = ivec2(gx, gy);
        // Identity translucency: the engine's scene colour already is the
        // composed colour (UE's BlackAlphaOneDummy).
        const composed = loadTex(s.inputSceneColor, coord).rgb;
        const exposed = linearToSMCS3(composed.mul(u.uExposureOffsetFactor));

        // RejectShading fetches the *reprojected* guide (DecimateHistory
        // output), not the raw history atlas (FetchReprojectedHistoryGuide,
        // TSRRejectShading.usf:210-222).  The 2-slice atlas carries the
        // previous frame and the resurrection frame.
        const uCoord = float(gx).add(0.5).div(W);
        const vBase = float(gy).add(0.5).div(H).mul(u.uReprojGuideSliceScaleV);
        const prevGuide = texture(
            s.reprojGuide,
            min(
                max(vec2(uCoord, vBase.add(u.uPrevReprojGuideOffsetV)), u.uPrevReprojGuideBilinearMin),
                u.uPrevReprojGuideBilinearMax
            )
        ).toVar();
        const resGuide = texture(
            s.reprojGuide,
            min(
                max(vec2(uCoord, vBase.add(u.uResReprojGuideOffsetV)), u.uResReprojGuideBilinearMin),
                u.uResReprojGuideBilinearMax
            )
        ).toVar();
        const exposedHistory = gcsToSMCS3(prevGuide.rgb);
        const exposedResHistory = gcsToSMCS3(resGuide.rgb);

        textureStore(o.exInput, coord, vec4(exposed, 1));
        textureStore(o.exHistory, coord, vec4(exposedHistory, 1));
        textureStore(o.exResHistory, coord, vec4(exposedResHistory, 1));
    })().computeKernel([8, 8, 1]);
}

// ---------------------------------------------------------------------------
// Guide update + rejection encoding + resurrection field
// ---------------------------------------------------------------------------

export interface GuideInputs {
    inputSceneColor: any;
    guide: any;
    reprojGuide: any;
    rejA: any;
    rejB: any;
    exInput: any;
    exHistory: any;
    exResHistory: any;
    reprojVector: any;
    reprojJacobian: any;
    rejection: any;
    /** Closest-depth output from Dilate (.g = ClosestDeviceZ). */
    closestDepth: any;
    decimateMask: any;
}

export function buildGuideUpdate(ctx: TSRCtx, g: GuideInputs): any {
    const u = ctx.u;
    const W = u.uInputSize.x;
    const H = u.uInputSize.y;
    return Fn(() => {
        const gx = workgroupId.x.mul(8).add(localId.x).toVar();
        const gy = workgroupId.y.mul(8).add(localId.y).toVar();
        If(or(gx.greaterThanEqual(W), gy.greaterThanEqual(H)), () => {
            return;
        });
        const coord = ivec2(gx, gy);

        // DecimateHistory bit mask (FetchDecimateMask, RejectShading :142-163).
        const decimate = loadTex(g.decimateMask, coord);
        const bitMask = uint(decimate.r.mul(255).add(0.5)).toVar();
        const isDisoccluded = bitMask.bitAnd(0x23).notEqual(0);
        const isResurrectionOffScreen = bitMask.bitAnd(0x30).notEqual(0);
        const inputUncertainty = decimate.g;

        // History uncertainty of a neighbour: the previous history guide's
        // alpha (FetchHistoryGuide / aux.g in the staged pass).
        const prevGuideAlphaAt = (x: any, y: any): any => {
            const uCoord = float(x).add(0.5).div(W);
            const vBase = float(y).add(0.5).div(H).mul(u.uReprojGuideSliceScaleV);
            return texture(
                g.reprojGuide,
                min(
                    max(vec2(uCoord, vBase.add(u.uPrevReprojGuideOffsetV)), u.uPrevReprojGuideBilinearMin),
                    u.uPrevReprojGuideBilinearMax
                )
            ).a;
        };

        const rejA = loadTex(g.rejA, coord).r;
        const rejB = loadTex(g.rejB, coord).r;
        const clampA = loadTex(g.rejA, coord).g;
        const clampB = loadTex(g.rejB, coord).g;

        // IsResurrectedFrameCloserThanPreviousFrame is computed once in the
        // reject pass (flag.g); the 3x3 exposed-input box for
        // IsAliasingVisible still needs its own taps (exInput only, as in
        // UE where both come from the same loads).
        const exBoxMin = vec3(1e30, 1e30, 1e30).toVar();
        const exBoxMax = vec3(0, 0, 0).toVar();
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                const p = ivec2(
                    min(max(gx.add(dx), 0), W.sub(1)),
                    min(max(gy.add(dy), 0), H.sub(1))
                );
                const inp = loadTex(g.exInput, p).rgb;
                exBoxMin.assign(min(exBoxMin, inp));
                exBoxMax.assign(max(exBoxMax, inp));
            }
        }
        const closerFlag = loadTex(g.resurrectionFlag, coord).g;
        const bResurrectionIsCloser = closerFlag.greaterThan(0.5).and(
            isResurrectionOffScreen.not()
        );
        const bResurrectHistory = bResurrectionIsCloser.and(rejB.sub(rejA).greaterThan(0.1));

        const rejectionBlendFinal = select(bResurrectHistory, rejB, rejA).toVar();
        const rejectionClampBlend = select(bResurrectHistory, clampB, clampA).toVar();

        // ShouldSpatialAntiAlias (TSRShadingAnalysis.ush:191-211) — computed
        // here like UE's RejectShading, published as bit 2 of the rejection
        // output mask for the SpatialAntiAliasing pass.
        const aliasingVisible = dot(
            exBoxMax.sub(exBoxMin),
            vec3(0.299, 0.587, 0.114)
        ).greaterThan(0.05);
        const bSpatialAntiAlias = aliasingVisible.and(
            or(
                rejectionBlendFinal.lessThan(0.25),
                isDisoccluded.and(bResurrectHistory.not())
            )
        );

        // Guide colour of the frame the rejection was measured against.
        const uCoord = float(gx).add(0.5).div(W);
        const vBase = float(gy).add(0.5).div(H).mul(u.uReprojGuideSliceScaleV);
        const prevG = texture(
            g.reprojGuide,
            min(
                max(vec2(uCoord, vBase.add(u.uPrevReprojGuideOffsetV)), u.uPrevReprojGuideBilinearMin),
                u.uPrevReprojGuideBilinearMax
            )
        ).toVar();
        const resG = texture(
            g.reprojGuide,
            min(
                max(vec2(uCoord, vBase.add(u.uResReprojGuideOffsetV)), u.uResReprojGuideBilinearMin),
                u.uResReprojGuideBilinearMax
            )
        ).toVar();
        const histGCS = select(bResurrectHistory, resG.rgb, prevG.rgb);

        // UpdateGuide (TSRShadingAnalysis.ush:386-397)
        const inputLinear = loadTex(g.inputSceneColor, coord).rgb;
        const srcInput = inputLinear.mul(u.uExposureOffsetFactor).toVar();
        const exposedInput = srcInput.mul(safeRcp(srcInput.add(HISTORY_ACCUMULATION_PERCEPTION_ADD)));
        const histLinear = gcsToLinear3(histGCS).toVar();
        const exposedHistory = histLinear.mul(
            safeRcp(histLinear.add(HISTORY_ACCUMULATION_PERCEPTION_ADD))
        );
        const totalBlend = select(
            isDisoccluded,
            float(1),
            min(max(float(1).sub(rejectionBlendFinal.mul(4)), 0), 1)
        );
        const rejectedBlendFactor = max(
            u.uTheoricBlendFactor,
            float(1).sub(rejectionBlendFinal)
        );
        const blendFinal = max(rejectedBlendFactor, totalBlend);
        const finalGuidePerception = exposedInput
            .mul(blendFinal)
            .sub(exposedHistory.mul(blendFinal.sub(1)));
        // RemovePerceptionAdd(1.0): Src * min(1 * rcp(1 - Src), MaxHalfFloat)
        const finalGuideLinear = finalGuidePerception.mul(
            min(float(1).div(float(1).sub(finalGuidePerception)), 65504)
        );
        const finalGuideGCS = linearToGCS3(finalGuideLinear);

        // DisableHistoryClamp / IncreaseValidityMultiplier (:858-865)
        const historyUncertaintyNbh: any[] = [];
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                const nx = min(max(gx.add(dx), 0), W.sub(1));
                const ny = min(max(gy.add(dy), 0), H.sub(1));
                historyUncertaintyNbh.push(prevGuideAlphaAt(nx, ny));
            }
        }
        const minHistoryUncertainty = min3x3(historyUncertaintyNbh);
        const disableHistoryClamp = select(
            isDisoccluded.and(bResurrectHistory.not()),
            float(0),
            min(rejectionClampBlend, min(inputUncertainty, minHistoryUncertainty))
        );
        const increaseValidity = select(
            isDisoccluded.and(bResurrectHistory.not()),
            float(0),
            rejectionClampBlend
        );

        // Resurrection reprojection-field overwrite (:332-377).
        If(bResurrectHistory, () => {
            const screenPos = vec2(gx, gy)
                .mul(u.uInputPixelPosToScreenPos.scale)
                .add(u.uInputPixelPosToScreenPos.bias);
            const deviceZ = loadTex(g.closestDepth, coord).g;
            const thisClip = vec4(screenPos, deviceZ, 1);
            const resClip = u.uClipToResurrectionClip.mul(thisClip);
            const resProjection = float(1).div(resClip.w);
            const resVector = screenPos.sub(resClip.xy.mul(resProjection));
            textureStore(g.reprojVector, coord, encodeBytes(encodeReprojectionVector(resVector)));
            const jacobian = {
                c0: u.uResurrectionJacobianXMul.mul(resProjection).add(u.uResurrectionJacobianXAdd),
                c1: u.uResurrectionJacobianYMul.mul(resProjection).add(u.uResurrectionJacobianYAdd)
            };
            textureStore(g.reprojJacobian, coord, encodeBytes(encodeReprojectionJacobian(jacobian)));
        });

        // Outputs.
        textureStore(
            g.guide,
            ivec2(gx, gy.add(u.uCurrentGuideSlicePixelY).toInt()),
            vec4(finalGuideGCS, inputUncertainty)
        );

        // History rejection encoding (TSRRejectShading.usf:884-911); the
        // shader's R8G8B8A8 UNORM target is rgba8unorm here (same 8-bit
        // quantization).  The alpha byte is NOT the decimate mask: UE writes a
        // fresh 2-bit mask — bit0 = 1 when the pixel is NOT disoccluded,
        // bit1 = bResurrectHistory — which UpdateHistory decodes as
        // bIsParallaxRejected = (BitMask & 1) == 0 and bIsHistoryResurrection.
        const kHalfOver256 = 0.5 / 256;
        const k255HalfOver256 = 255.5 / 256;
        const outputBitMask = select(isDisoccluded, uint(0), uint(1))
            .bitOr(select(bResurrectHistory, uint(2), uint(0)))
            .bitOr(select(bSpatialAntiAlias, uint(4), uint(0)))
            .toVar();
        textureStore(
            g.rejection,
            coord,
            vec4(
                rejectionBlendFinal.sub(kHalfOver256),
                disableHistoryClamp.sub(kHalfOver256),
                float(k255HalfOver256).sub(increaseValidity),
                float(outputBitMask).mul(1 / 255)
            )
        );
    })().computeKernel([8, 8, 1]);
}
