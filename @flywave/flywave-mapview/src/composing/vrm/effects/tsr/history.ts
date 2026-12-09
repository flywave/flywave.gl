// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

/**
 * TSR UpdateHistory / ResolveHistory — UE 5.8.4 port.
 *
 *   - `TSRUpdateHistory.usf`  (UpdateHistoryCS, 1426 lines)
 *   - `TSRResolveHistory.usf` (ResolveHistoryCS)
 *
 * Platform mapping:
 *   - one thread per history pixel (WebGPU workgroup limit; no fp16 VALU).
 *     The update-quality permutations (PLUS / PLUS_MOVE_FAR sampling) are
 *     selected at runtime from the quality uniform.
 *   - history storage uses an atlas of FrameStorageCount stacked slices in
 *     rgba16f (colour) / rgba16f (validity) instead of a Texture2DArray;
 *     every UV clamp is re-expressed in atlas space (see `tsr.ts`).
 *   - ResolveHistory uses UE's `DIM_NYQUIST_WAVE_SIZE=0` reference path
 *     (4×4 Mitchell-Netravali taps): that is exactly the permutation UE
 *     selects on platforms without wave-16/32 operations, which is this
 *     platform (WGSL has no wave intrinsics).
 */

import {
    abs,
    and,
    ceil,
    dot,
    float,
    floor,
    Fn,
    If,
    ivec2,
    localId,
    max,
    min,
    mix,
    or,
    select,
    sqrt,
    texture,
    textureStore,
    uint,
    vec2,
    vec3,
    vec4,
    workgroupId
} from "three/tsl";

import { loadTex,
    CATMULL_ROM_SAMPLES,
    ENCODED_REPROJECTION_NO_BOUNDARY,
    LARGEST_SCENE_COLOR,
    MAX_10BITS_FLOAT,
    catmullRomSamples,
    computeSampleWeight,
    decodeBytes,
    decodeReprojectionBoundary,
    decodeReprojectionOffset,
    hdrWeight4,
    hdrWeightY,
    luma4,
    prevWeightMultiplier,
    quantizeForFloat,
    rand16ToFloat,
    rand3DPCG16X,
    rejectionToBlend,
    safeRcp
} from "./common";
import type { TSRCtx } from "./types";

// ---------------------------------------------------------------------------
// UpdateHistoryCS (TSRUpdateHistory.usf:638-1426)
// ---------------------------------------------------------------------------

export interface UpdateHistoryTextures {
    inputSceneColor: any;
    rejection: any;
    reprojVector: any;
    reprojJacobian: any;
    /** rg32uint: .g = reprojection boundary. */
    reprojBoundary: any;
    decimateMask: any;
    aaOffset: any;
    historyColor: any;
    historyMetadata: any;
    historyColorOut: any;
    historyMetadataOut: any;
    output: any;
}

export function buildUpdateHistory(
    ctx: TSRCtx,
    t: UpdateHistoryTextures
): any {
    const u = ctx.u;
    const W = u.uHistorySize.x;
    const HH = u.uHistorySize.y;
    const quality = ctx.opts.historyUpdateQuality;
    const useMoveFar = quality >= 2;
    const useRejectionAA = quality >= 1;
    const useReprojField = ctx.opts.reprojectionField;
    const writeOutput = ctx.sizes.histW === ctx.sizes.outW && ctx.sizes.histH === ctx.sizes.outH;

    // Image-space bilinear bounds derived from the atlas-space uniforms:
    // atlasV = imageV * sliceScale + sliceOffset.
    const histMinU = u.uPrevHistoryBilinearMin.x;
    const histMinV = u.uPrevHistoryBilinearMin.y
        .sub(u.uPrevHistorySliceOffsetV)
        .div(u.uHistorySliceScaleV);
    const histMaxU = u.uPrevHistoryBilinearMax.x;
    const histMaxV = u.uPrevHistoryBilinearMax.y
        .sub(u.uPrevHistorySliceOffsetV)
        .div(u.uHistorySliceScaleV);

    const clampUV = (uv: any, loX: any, loY: any, hiX: any, hiY: any): any =>
        vec2(min(max(uv.x, loX), hiX), min(max(uv.y, loY), hiY));

    return Fn(() => {
        // UE CONFIG_ENABLE_DUAL_PIXEL_VECTORIZATION: 32 threads, each owning
        // pixels (x, y) and (x, y + TILE_SIZE/2) — Map8x8Tile2x2Lane
        // (TSRCommon.ush:357) + dpv interleave (TSRUpdateHistory.usf:245).
        // The per-pixel body is the same code, evaluated twice.
        const pixel = (gx: any, gy: any): void => {
        If(or(gx.greaterThanEqual(W), gy.greaterThanEqual(HH)), () => {
            return;
        });
        const historyPixelPos = vec2(gx, gy);

        const screenPos = historyPixelPos
            .mul(u.uHistoryPixelPosToScreenPos.scale)
            .add(u.uHistoryPixelPosToScreenPos.bias);
        const inputPPCo = historyPixelPos
            .mul(u.uHistoryPixelPosToInputPPCo.scale)
            .add(u.uHistoryPixelPosToInputPPCo.bias).toVar();
        let inputPPCk = floor(inputPPCo).add(0.5).toVar();
        let inputPixelPos = clampInputPos(inputPPCo, u).toVar();

        // ---- FetchVelocityDilateBoundary (:592-628) ----------------------
        // The packed reprojection boundary is stored as four normalized bytes
        // (rgba8unorm).  Everything below decodes it with float arithmetic:
        // integer-typed TSL nodes over texture loads generate invalid WGSL
        // (textureLoad is always a vec4 in WGSL), see common.ts loadTex.
        const boundaryBytes = loadTex(
            t.reprojBoundary,
            ivec2(inputPixelPos.x.toInt(), inputPixelPos.y.toInt())
        ).toVar();
        const toByte = (v: any): any => floor(v.mul(255).add(0.5));
        // Reassemble the 32-bit EncodeReprojectionBoundary() payload and use
        // the shared UE decoders — a hand-rolled per-byte bit extraction here
        // was wrong (bx took b1 % 8 instead of % 128, by dropped byte 3), which
        // made the "no boundary" sentinel unrecognisable.
        const encodedBoundary = decodeBytes(boundaryBytes).toVar();
        // FetchVelocityDilateBoundary: the boundary is only applied when the
        // reprojection field is enabled — otherwise UE binds no boundary
        // (bApplyReprojectionBoundary = false, TSRUpdateHistory.usf:594-628).
        const bApplyBoundary = and(
            u.uSupportsReprojectionField.greaterThan(0),
            encodedBoundary.notEqual(uint(ENCODED_REPROJECTION_NO_BOUNDARY))
        ).toVar();

        const prevScreenPos = screenPos.toVar();
        const lowFrequencyRejection = float(1).toVar();
        const disableHistoryClamp = float(1).toVar();
        const decreaseValidityMultiplier = float(0).toVar();
        const outputPixelVelocity = float(0).toVar();
        const noiseFiltering = float(0).toVar();
        const reprojectionUpscaleCorrection = float(1).toVar();
        const isParallaxRejected = float(0).toVar();
        const isHistoryResurrection = float(0).toVar();
        const spatialAAOffset = vec2(0, 0).toVar();
        const reprojectionVector = vec2(0, 0).toVar();
        const dInputKO0 = inputPPCo.sub(inputPPCk).toVar();
        const dilateOffset = vec2(0, 0).toVar();
        If(bApplyBoundary, () => {
            // DecodeReprojectionOffset / DecodeReprojectionBoundary
            // (TSRReprojectionField.ush:37-57).
            const offset = decodeReprojectionOffset(encodedBoundary);
            const boundary = decodeReprojectionBoundary(encodedBoundary);
            const dInputKC = vec2(
                float(0.5).sub(boundary.x.lessThan(0).toFloat()),
                float(0.5).sub(boundary.y.lessThan(0).toFloat())
            );
            const dInputOR = dInputKC.div(u.uInputToHistoryFactor);
            const within = dot(boundary.sub(dInputKC).add(dInputKO0).add(dInputOR), boundary)
                .greaterThan(0);
            dilateOffset.assign(select(within, offset, offset.negate()));
        });
        const withAA = ivec2(
            inputPixelPos.x.add(dilateOffset.x).toInt(),
            inputPixelPos.y.add(dilateOffset.y).toInt()
        ).toVar();

        const vectorBytes = loadTex(t.reprojVector, withAA).toVar();
        const jacobianBytes = loadTex(t.reprojJacobian, withAA).toVar();
        const rawDilatedRejection = loadTex(t.rejection, withAA).toVar();
        const rawHistoryRejection = loadTex(t.rejection,
            ivec2(inputPixelPos.x.toInt(), inputPixelPos.y.toInt())
        ).toVar();
        const aaBytes = loadTex(
            t.aaOffset,
            ivec2(inputPixelPos.x.toInt(), inputPixelPos.y.toInt())
        ).toVar();
        // UE zeroes the reprojection jacobian for hole-filled pixels *in
        // DecimateHistory's output cell* (TSRDecimateHistory.usf:527-533) and
        // UpdateHistory reads it at the dilated input pixel; fetch the mask at
        // the same `withAA` position (history pixel coordinates would read out
        // of the input-sized texture when history resolution is > 100 %).
        const decimateBytes = loadTex(t.decimateMask, withAA).toVar();
        // DecodeVelocityFromTexture: xy in a ±2 NDC range, 16 bits each.
        const vectorX = toByte(vectorBytes.x).add(toByte(vectorBytes.y).mul(256));
        const vectorY = toByte(vectorBytes.z).add(toByte(vectorBytes.w).mul(256));
        const decodeVector = (v: any): any =>
            v.mul(1 / 65535).mul(1 / (0.499 * 0.5)).sub((32767 / 65535) / (0.499 * 0.5));
        const rawVector = vec2(decodeVector(vectorX), decodeVector(vectorY)).toVar();

        // ---- reprojection field decode (:806-834) ------------------------

        // UE zeroes the jacobian for hole-filled pixels in DecimateHistory;
        // the staged port applies the same zeroing here.
        const decimateMaskByte = toByte(decimateBytes.x);
        const holeFillBit = floor(decimateMaskByte.div(8))
            .sub(floor(floor(decimateMaskByte.div(8)).div(2)).mul(2))
            .greaterThan(0.5);
        If(u.uSupportsReprojectionField.greaterThan(0), () => {
            const decodeComp = (byteValue: any): any => {
                const d = byteValue.mul(2 / 127).sub(2);
                return d.mul(abs(d)).mul(0.5);
            };
            const j0 = toByte(jacobianBytes.x);
            const j1 = toByte(jacobianBytes.y);
            const j2 = toByte(jacobianBytes.z);
            const j3 = toByte(jacobianBytes.w);
            const d0 = vec2(decodeComp(j0), decodeComp(j1));
            const d1 = vec2(decodeComp(j2), decodeComp(j3));
            const jacobianCoordinate = dInputKO0.sub(dilateOffset);
            const corrPixels = vec2(
                jacobianCoordinate.x.mul(d0.x).add(jacobianCoordinate.y.mul(d1.x)),
                jacobianCoordinate.x.mul(d0.y).add(jacobianCoordinate.y.mul(d1.y))
            );
            const corrScreen = select(
                holeFillBit,
                vec2(0, 0),
                corrPixels.mul(u.uInputPixelPosToScreenPos.scale)
            ).toVar();
            const upscale = sqrt(
                max(dot(vec2(1, 0).add(d0), vec2(1, 0).add(d0)), 1).mul(
                    max(dot(vec2(0, 1).add(d1), vec2(0, 1).add(d1)), 1)
                )
            );
            reprojectionUpscaleCorrection.assign(safeRcp(max(upscale, 1)));
            reprojectionVector.assign(rawVector.add(corrScreen));
        }).Else(() => {
            reprojectionVector.assign(rawVector);
        });
        prevScreenPos.assign(screenPos.sub(reprojectionVector));
        outputPixelVelocity.assign(lengthVec2(reprojectionVector.mul(u.uHistorySize)));

        // Decimate mask bits: bit0 = parallax rejected, bit1 = resurrection
        // (UpdateHistory reads `(BitMask & 0x1) == 0` / `(BitMask & 0x2)`).
        const bitMaskByte = toByte(rawDilatedRejection.a);
        const bitMask = bitMaskByte.toVar();
        const bit0 = bitMask.sub(floor(bitMask.div(2)).mul(2));
        const bit1 = floor(bitMask.div(2)).sub(floor(floor(bitMask.div(2)).div(2)).mul(2));
        isParallaxRejected.assign(select(bit0.greaterThan(0.5), float(0), float(1)));
        isHistoryResurrection.assign(select(bit1.greaterThan(0.5), float(1), float(0)));
        lowFrequencyRejection.assign(rawHistoryRejection.r);
        disableHistoryClamp.assign(rawHistoryRejection.g);
        decreaseValidityMultiplier.assign(rawHistoryRejection.b);
        If(u.uSupportsReprojectionField.greaterThan(0), () => {
            lowFrequencyRejection.assign(min(lowFrequencyRejection, rawDilatedRejection.r));
            disableHistoryClamp.assign(min(disableHistoryClamp, rawDilatedRejection.g));
            decreaseValidityMultiplier.assign(max(decreaseValidityMultiplier, rawDilatedRejection.b));
        });
        // Anti-aliasing texel offset + noise (two packed bytes).
        const aaOffsetCode = toByte(aaBytes.x);
        const aaNoiseByte = toByte(aaBytes.z);
        noiseFiltering.assign(aaNoiseByte.mul(1 / 255));
        if (useRejectionAA) {
            const aaX = aaOffsetCode.sub(floor(aaOffsetCode.div(16)).mul(16));
            const aaY = floor(aaOffsetCode.div(16));
            const multiply = 0.5 / 7; // AA_OFFSET_RANGE / Zero
            spatialAAOffset.assign(
                vec2(
                    aaX.mul(multiply).sub(8 * multiply),
                    aaY.mul(multiply).sub(8 * multiply)
                )
            );
        }

        // ---- off screen / disoccluded -----------------------------------

        const isOutOfBounds = max(abs(prevScreenPos.x), abs(prevScreenPos.y))
            .greaterThanEqual(1);
        const offScreen = or(u.uCameraCut.greaterThan(0), isOutOfBounds);
        const disoccluded = and(offScreen.not(), isParallaxRejected.greaterThan(0));

        // ---- selective history reprojection (:939-1066) ------------------
        const prevHighFrequency = vec3(0, 0, 0).toVar();
        const prevValidity = float(0).toVar();
        If(and(lowFrequencyRejection.greaterThan(0), offScreen.not()), () => {
            const historyUV = clampUV(
                prevScreenPos
                    .mul(u.uScreenPosToPrevHistoryBufferUV.scale)
                    .add(u.uScreenPosToPrevHistoryBufferUV.bias),
                histMinU, histMinV, histMaxU, histMaxV
            );
            const cat = catmullRomSamples(historyUV, u.uHistorySize, u.uHistoryInvExtent);
            // FrameIndex = select(bIsHistoryResurrection, ResurrectionFrameIndex,
            // PrevFrameIndex) (TSRUpdateHistory.usf:978-985): resurrected
            // pixels accumulate the older, still-valid slice, not the rejected
            // previous frame.  Pre-exposure correction is 1 for both.
            const historySliceOffsetV = select(
                isHistoryResurrection.greaterThan(0.5),
                u.uResHistorySliceOffsetV,
                u.uPrevHistorySliceOffsetV
            ).toVar();
            const accColor = vec3(0, 0, 0).toVar();
            const accValidity = float(0).toVar();
            for (let i = 0; i < CATMULL_ROM_SAMPLES; i++) {
                const tapUV = clampUV(cat.uv[i], histMinU, histMinV, histMaxU, histMaxV);
                const atlasUV = vec2(
                    tapUV.x,
                    tapUV.y.mul(u.uHistorySliceScaleV).add(historySliceOffsetV)
                );
                const sampleColor = texture(t.historyColor, atlasUV).rgb;
                const sampleValidity = texture(t.historyMetadata, atlasUV).r;
                const w = cat.weight[i];
                accColor.assign(accColor.add(sampleColor.mul(w.mul(u.uHistoryPreExposureCorrection))));
                accValidity.assign(accValidity.add(sampleValidity.mul(w)));
            }
            prevHighFrequency.assign(
                min(max(accColor, vec3(0, 0, 0)), vec3(LARGEST_SCENE_COLOR))
            );
            prevValidity.assign(max(accValidity, 0));
        });

        // ---- input filtering (:1070-1247) --------------------------------

        const spatialAA = select(
            or(offScreen, and(disoccluded, isHistoryResurrection.lessThan(0.5))),
            float(1),
            min(max(float(1).sub(lowFrequencyRejection.mul(4)), 0), 1)
        );
        if (useRejectionAA) {
            inputPPCo.assign(inputPPCo.add(spatialAAOffset.mul(spatialAA)));
            inputPPCk.assign(floor(inputPPCo).add(0.5));
            inputPixelPos.assign(clampInputPos(inputPPCo, u));
        }
        const dKO = inputPPCo.sub(inputPPCk).toVar();

        const actualHistorySampleCount = u.uHistorySampleCount;
        const actualHistoryHisteresis = u.uHistoryHisteresis;
        let minRejectionBlend = rejectionToBlend(
            min(lowFrequencyRejection, reprojectionUpscaleCorrection)
        );
        minRejectionBlend = select(offScreen, float(1), minRejectionBlend);
        const coarseAlign = computeSampleWeight(float(1), dKO, 0);
        const idealAlign = computeSampleWeight(u.uInputToHistoryFactor, dKO, 0);
        const coarseCurrent = coarseAlign.mul(actualHistoryHisteresis);
        const idealCurrent = idealAlign.mul(actualHistoryHisteresis);
        const maxValidityClamp = float(1).sub(
            u.uWeightClampingRejection.mul(decreaseValidityMultiplier)
        );
        const clampedPrevValidity = min(prevValidity, maxValidityClamp);
        const refiningHisteresis = select(
            clampedPrevValidity.add(idealCurrent).greaterThan(0),
            idealCurrent.div(clampedPrevValidity.add(idealCurrent)),
            float(1)
        );
        const coarseRejectedPrev = min(
            coarseCurrent.mul(prevWeightMultiplier(minRejectionBlend)),
            float(1)
        );
        const coarseRefiningPrev = min(
            coarseCurrent.mul(prevWeightMultiplier(refiningHisteresis)),
            float(1)
        );
        let isRefining = select(
            coarseRejectedPrev.lessThan(coarseRefiningPrev),
            float(0),
            float(1)
        );
        isRefining = min(
            isRefining,
            min(max(clampedPrevValidity.mul(actualHistorySampleCount), 0), 1)
        );
        const offScreenInputToHistory = float(1).sub(noiseFiltering.mul(0.5));
        const kernelLerp = select(
            or(offScreen, and(disoccluded, isHistoryResurrection.lessThan(0.5))),
            float(0),
            min(max(lowFrequencyRejection.mul(16).sub(13), 0), 1).mul(isRefining)
        );
        const kernelInputToHistory = mix(
            offScreenInputToHistory,
            u.uInputToHistoryFactor,
            kernelLerp
        );
        const kernelAlignment = mix(float(1), u.uInputToHistoryFactor, kernelLerp);
        const inputPixelAlignment = computeSampleWeight(kernelAlignment, dKO, 0);
        const currentWeight = inputPixelAlignment.mul(actualHistoryHisteresis);
        let prevWeight = min(
            select(currentWeight.greaterThan(0), currentWeight, coarseCurrent)
                .mul(prevWeightMultiplier(minRejectionBlend)),
            clampedPrevValidity
        );
        prevWeight = min(prevWeight, float(1).sub(currentWeight));

        const sampleCount = 5;
        const filteredInput = vec3(0, 0, 0).toVar();
        const filteredWeight = float(0).toVar();
        const sample0 = computeInputKernelSamplePos(
            inputPixelPos, dKO, 0, useMoveFar, u.uInputViewportMin, u.uInputViewportMax
        );
        const centerColor = loadTex(
            t.inputSceneColor,
            ivec2(sample0.pos.x.toInt(), sample0.pos.y.toInt())
        ).rgb.toVar();
        const minColor = centerColor.toVar();
        const maxColor = centerColor.toVar();
        for (let sid = 0; sid < sampleCount; sid++) {
            const sample = computeInputKernelSamplePos(
                inputPixelPos, dKO, sid, useMoveFar, u.uInputViewportMin, u.uInputViewportMax
            );
            const color = loadTex(
                t.inputSceneColor,
                ivec2(sample.pos.x.toInt(), sample.pos.y.toInt())
            ).rgb.toVar();
            const dPP = sample.pixelOffset.sub(dKO);
            let spatialWeight = computeSampleWeight(kernelInputToHistory, dPP, 0.005);
            spatialWeight = select(sample.duplicated.greaterThan(0), float(0), spatialWeight);
            const toneWeight = hdrWeight4(color);
            filteredInput.assign(filteredInput.add(color.mul(spatialWeight.mul(toneWeight))));
            filteredWeight.assign(filteredWeight.add(spatialWeight.mul(toneWeight)));
            If(sid > 0, () => {
                const clampSample = select(sample.disabled.greaterThan(0), centerColor, color);
                minColor.assign(min(minColor, clampSample));
                maxColor.assign(max(maxColor, clampSample));
            });
        }
        filteredInput.assign(filteredInput.div(filteredWeight));
        filteredInput.assign(min(filteredInput, vec3(LARGEST_SCENE_COLOR)));

        // ---- final blend (:1249-1301) ------------------------------------

        const clampedPrev = min(max(prevHighFrequency, minColor), maxColor);
        const weightPrev = hdrWeight4(clampedPrev);
        const weightPrevRaw = hdrWeight4(prevHighFrequency);
        const blendA = float(1).sub(disableHistoryClamp).mul(weightPrev);
        const blendB = disableHistoryClamp.mul(weightPrevRaw);
        const rcpBlend = safeRcp(blendA.add(blendB));
        const blendedPrev = clampedPrev.mul(blendA.mul(rcpBlend))
            .add(prevHighFrequency.mul(blendB.mul(rcpBlend)));

        let maxValidityFinal = float(1).sub(
            u.uWeightClampingPixelSpeedAmplitude.mul(
                min(max(outputPixelVelocity.mul(u.uInvWeightClampingPixelSpeed), 0), 1)
            )
        );
        {
            const prevLuma = luma4(blendedPrev);
            const filteredLuma = luma4(filteredInput);
            const minValidityForStability = abs(filteredLuma.sub(prevLuma))
                .div(max(filteredLuma, prevLuma));
            maxValidityFinal = max(maxValidityFinal, minValidityForStability);
        }
        prevWeight = min(prevWeight, maxValidityFinal);

        const outputValidity = currentWeight.add(prevWeight);
        const prevToneWeight = hdrWeightY(luma4(blendedPrev));
        const filteredToneWeight = hdrWeight4(filteredInput);
        const blendPrev = prevWeight.mul(prevToneWeight);
        const blendFiltered = currentWeight.mul(filteredToneWeight);
        const commonWeight = safeRcp(blendPrev.add(blendFiltered));
        const finalColor = blendedPrev.mul(commonWeight.mul(blendPrev))
            .add(filteredInput.mul(commonWeight.mul(blendFiltered)));
        const finalValidity = ceil(float(255).mul(outputValidity)).mul(1 / 255);

        // ---- write --------------------------------------------------------

        const rand = rand3DPCG16X(gx.toInt(), gy.toInt(), u.uFrameIndexMod8.toInt());
        const e = rand16ToFloat(rand);
        let outColor = quantizeForFloat(finalColor, e, u.uHistoryQuantizationError);
        outColor = max(outColor, vec3(0, 0, 0));
        outColor = min(outColor, vec3(MAX_10BITS_FLOAT));
        const outPos = ivec2(gx, gy.add(u.uCurrentHistorySlicePixelY).toInt());
        textureStore(t.historyColorOut, outPos, vec4(outColor, 1));
        textureStore(t.historyMetadataOut, outPos, vec4(finalValidity, 0, 0, 1));
        if (writeOutput) {
            textureStore(t.output, ivec2(gx, gy), vec4(outColor, 1));
        }
        };
        const threadLinear = localId.y.mul(8).add(localId.x);
        const laneX = threadLinear.bitAnd(1).bitOr(threadLinear.shiftRight(1).bitAnd(6));
        const laneY = threadLinear.shiftRight(1).bitAnd(1).bitOr(threadLinear.shiftRight(3).bitAnd(6));
        const gx = workgroupId.x.mul(8).add(laneX).toVar();
        const gy = workgroupId.y.mul(8).add(laneY).toVar();
        pixel(gx, gy);
        pixel(gx, gy.add(4));
    })().computeKernel([8, 4, 1]);
}

/** `ClampPixelOffset(short2(InputPPCo), InputPixelPosMin, InputPixelPosMax)`. */
const clampInputPos = (ppCo: any, u: any): any =>
    vec2(
        min(max(floor(ppCo.x), u.uInputViewportMin.x), u.uInputViewportMax.x.sub(1)),
        min(max(floor(ppCo.y), u.uInputViewportMin.y), u.uInputViewportMax.y.sub(1))
    );

// ---------------------------------------------------------------------------
// ResolveHistoryCS reference path (TSRResolveHistory.usf:297-428)
// ---------------------------------------------------------------------------

export function buildResolveHistory(
    ctx: TSRCtx,
    historyColor: any,
    output: any
): any {
    const u = ctx.u;
    const OW = u.uOutputSize.x;
    const OH = u.uOutputSize.y;
    // Mitchell-Netravali B = C = 1/3 (TSRResolveHistory.usf:82-83)
    const B = 1 / 3;
    const C = 1 / 3;
    const Q0 = [
        (6 - 2 * B) / 6,
        0,
        (-18 + 12 * B + 6 * C) / 6,
        (12 - 9 * B - 6 * C) / 6
    ];
    const Q1 = [
        (8 * B + 24 * C) / 6,
        (-12 * B - 48 * C) / 6,
        (6 * B + 30 * C) / 6,
        (-B - 6 * C) / 6
    ];
    // MitchellNetravali(d, B, C) over a node: the `d < 1` / `d < 2` branches of
    // the reference shader (TSRResolveHistory.usf:113-126) become nested
    // selects because the tap distance is a per-pixel value.
    const mitchellPoly = (d: any, q: number[]): any =>
        float(q[0]).add(d.mul(float(q[1]).add(d.mul(float(q[2]).add(d.mul(q[3]))))));
    const mitchell = (d: any): any =>
        select(
            d.lessThan(1),
            mitchellPoly(d, Q0),
            select(d.lessThan(2), mitchellPoly(d, Q1), float(0))
        );
    return Fn(() => {
        const gx = workgroupId.x.mul(8).add(localId.x).toVar();
        const gy = workgroupId.y.mul(8).add(localId.y).toVar();
        If(or(gx.greaterThanEqual(OW), gy.greaterThanEqual(OH)), () => {
            return;
        });
        const dispatchPixel = vec2(gx, gy);
        const outputPixelPos = dispatchPixel
            .mul(u.uDispatchThreadToHistoryPixelPos.scale)
            .add(u.uDispatchThreadToHistoryPixelPos.bias);
        const topLeft = floor(outputPixelPos.add(0.5 - 0.5 * 4)).add(0.5).toVar();
        let minColor = vec3(1e30, 1e30, 1e30).toVar();
        let maxColor = vec3(0, 0, 0).toVar();
        let color = vec3(0, 0, 0).toVar();
        let colorWeight = float(0).toVar();
        // Image-space bilinear bounds derived from the atlas uniforms
        // (atlasV = imageV * sliceScale + sliceOffset).
        const imgMinU = u.uPrevHistoryBilinearMin.x;
        const imgMinV = u.uPrevHistoryBilinearMin.y
            .sub(u.uPrevHistorySliceOffsetV)
            .div(u.uHistorySliceScaleV);
        const imgMaxU = u.uPrevHistoryBilinearMax.x;
        const imgMaxV = u.uPrevHistoryBilinearMax.y
            .sub(u.uPrevHistorySliceOffsetV)
            .div(u.uHistorySliceScaleV);
        for (let x = 0; x < 4; x++) {
            for (let y = 0; y < 4; y++) {
                const samplePixelPos = topLeft.add(vec2(x, y));
                const sampleUV = clampUV2(
                    samplePixelPos.mul(u.uHistoryInvExtent),
                    vec2(imgMinU, imgMinV),
                    vec2(imgMaxU, imgMaxV)
                );
                // UE resolves UpdateHistoryOutputTexture bound to the slice
                // this frame just wrote (CurrentFrameSliceIndex).
                const atlasUV = vec2(
                    sampleUV.x,
                    sampleUV.y.mul(u.uHistorySliceScaleV).add(u.uCurrentHistorySliceOffsetV)
                );
                const sampleColor = texture(historyColor, atlasUV).rgb;
                const pixelOffset = abs(samplePixelPos.sub(outputPixelPos));
                const kernelWeight = mitchell(pixelOffset.x).mul(mitchell(pixelOffset.y));
                const hdrWeight = hdrWeight4(sampleColor);
                minColor.assign(min(minColor, sampleColor));
                maxColor.assign(max(maxColor, sampleColor));
                color.assign(color.add(sampleColor.mul(kernelWeight).mul(hdrWeight)));
                colorWeight.assign(colorWeight.add(kernelWeight.mul(hdrWeight)));
            }
        }
        // Color *= SafeRcp(ColorWeight) (TSRResolveHistory.usf:364)
        color.assign(color.mul(safeRcp(colorWeight)));
        color = clampVec3(color, minColor, maxColor);
        color = clampVec3(color, vec3(0, 0, 0), vec3(MAX_10BITS_FLOAT));
        textureStore(output, ivec2(gx, gy), vec4(color, 1));
    })().computeKernel([8, 8, 1]);
}

// ---------------------------------------------------------------------------
// Local helpers
// ---------------------------------------------------------------------------

const lengthVec2 = (v: any): any => sqrt(v.x.mul(v.x).add(v.y.mul(v.y)));

const clampVec3 = (v: any, lo: any, hi: any): any =>
    vec3(min(max(v.x, lo.x), hi.x), min(max(v.y, lo.y), hi.y), min(max(v.z, lo.z), hi.z));

const clampUV2 = (uv: any, lo: any, hi: any): any =>
    vec2(min(max(uv.x, lo.x), hi.x), min(max(uv.y, lo.y), hi.y));

/** `EncodeReprojectionBoundary(0, kFullDilateBoundary)` — the "no boundary"
 *  sentinel used by FetchVelocityDilateBoundary. */
const encBoundaryNoOffset = (): any => {
    // EncodeReprojectionOffset(0,0) = 5; boundary (0,1) → bits (1024, 2047)
    const offset = 5;
    const bx = 1024;
    const by = 2047;
    return uint(offset).bitOr(uint(bx).shiftLeft(4)).bitOr(uint(by).shiftLeft(15));
};

/** `DecodeReprojectionVector` (TSRReprojectionField.ush:96-102). */
const decodeReprojVector2 = (encoded: any): any => {
    const invDiv = 1 / (0.499 * 0.5);
    return vec2(
        float(encoded.bitAnd(0xffff)).mul(1 / 65535).mul(invDiv).sub((32767 / 65535) * invDiv),
        float(encoded.shiftRight(16).bitAnd(0xffff)).mul(1 / 65535).mul(invDiv).sub((32767 / 65535) * invDiv)
    );
};

/** `DecodeSpatialAntiAliasingOffset` (TSRSpatialAntiAliasing.ush:661-673). */
const decodeAAOffset = (encoded: any): any => {
    const mask = 15;
    const zero = 7;
    const multiply = 0.5 / zero;
    return vec2(
        float(encoded.bitAnd(mask)).mul(multiply).sub((1 + zero) * multiply),
        float(encoded.shiftRight(4).bitAnd(mask)).mul(multiply).sub((1 + zero) * multiply)
    );
};

/**
 * `ComputeInputKernelSamplePosition` (TSRUpdateHistory.usf:263-401) for the
 * PLUS and PLUS_MOVE_FAR permutations.
 */
const computeInputKernelSamplePos = (
    pixelPos: any,
    dKO: any,
    sampleId: number,
    useMoveFar: boolean,
    minPos: any,
    maxPos: any
): any => {
    const kosign = vec2(
        select(dKO.x.lessThan(0), float(-1), float(1)),
        select(dKO.y.lessThan(0), float(-1), float(1))
    );
    const squareShape = vec2(
        select(abs(dKO.x).sub(0.25).lessThan(0), float(-1), float(1)),
        select(abs(dKO.y).sub(0.25).lessThan(0), float(-1), float(1))
    );
    const clampPos = (p: any): any =>
        vec2(
            min(max(p.x, minPos.x), maxPos.x.sub(1)),
            min(max(p.y, minPos.y), maxPos.y.sub(1))
        );
    let samplePos = pixelPos;
    let pixelOffset = vec2(0, 0);
    let duplicated = float(0);
    // CONFIG_SAMPLES_PLUS* never disables a sample (that is the
    // PLUS_DISABLE_FAR permutation); keep the flag for the caller.
    const disabled = float(0);
    if (!useMoveFar) {
        // CONFIG_SAMPLES_PLUS: kPlusIndexes3x3 = { 4, 1, 3, 7, 5 }
        const plusOffs = [
            [0, 0],
            [0, -1],
            [-1, 0],
            [0, 1],
            [1, 0]
        ];
        const off = plusOffs[sampleId];
        pixelOffset = vec2(off[0], off[1]);
        samplePos = clampPos(pixelPos.add(pixelOffset));
    } else if (sampleId === 0) {
        // NOP
    } else if (sampleId === 1) {
        // UE: PixelOffset[0] = KOSign[0]; SamplePixelPos[0] += PixelOffset[0]
        // — X only (a bare scalar added to the vec2 would shift Y as well).
        pixelOffset = vec2(kosign.x, 0);
        samplePos = clampPos(pixelPos.add(vec2(kosign.x, 0)));
    } else if (sampleId === 2) {
        pixelOffset = vec2(0, kosign.y);
        samplePos = clampPos(pixelPos.add(vec2(0, kosign.y)));
    } else if (sampleId === 3) {
        pixelOffset = vec2(squareShape.x.mul(kosign.x), min(max(squareShape.x, 0), 1).mul(kosign.y));
        samplePos = clampPos(pixelPos.add(pixelOffset));
    } else {
        pixelOffset = vec2(min(max(squareShape.y, 0), 1).mul(kosign.x), squareShape.y.mul(kosign.y));
        duplicated = select(squareShape.x.add(squareShape.y).equal(2), float(1), float(0));
        samplePos = clampPos(pixelPos.add(pixelOffset));
    }
    return { pos: samplePos, pixelOffset, duplicated, disabled };
};
