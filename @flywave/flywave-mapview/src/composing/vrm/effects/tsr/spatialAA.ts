// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

/**
 * TSR SpatialAntiAliasing — UE 5.8.4 port of `TSRSpatialAntiAliasing.usf` +
 * `TSRSpatialAntiAliasing.ush` (rejection anti-aliasing quality 1/2).
 *
 * `CONFIG_ITERATIONS` = 3 for quality 1 and 8 for quality 2
 * (TSRSpatialAntiAliasing.usf:10-18); the engine builds the kernel once with
 * the configured iteration count.  One thread per pixel (no dual-pixel
 * vectorisation on this platform).
 */

import {
    abs,
    bitcast,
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
    workgroupId
} from "three/tsl";

import { encodeBytes, encodeSpatialAAOffset, loadTex } from "./common";
import type { TSRCtx } from "./types";

export function buildSpatialAntiAliasing(
    ctx: TSRCtx,
    ldrLuma: any,
    rejection: any,
    aaOffset: any,
    iterations: number
): any {
    const u = ctx.u;
    const W = u.uInputSize.x;
    const H = u.uInputSize.y;
    const minLum = 0.05;

    return Fn(() => {
        const gx = workgroupId.x.mul(8).add(localId.x).toVar();
        const gy = workgroupId.y.mul(8).add(localId.y).toVar();
        If(or(gx.greaterThanEqual(W), gy.greaterThanEqual(H)), () => {
            return;
        });
        const coord = ivec2(gx, gy);
        // UE's SpatialAntiAliasing consumes the AntiAliasMask written by
        // RejectShading (ShouldSpatialAntiAlias); we publish the same bit in
        // the rejection output mask (bit 2), so the pass only reads the mask.
        const outputBitMask = uint(loadTex(rejection, coord).a.mul(255).add(0.5));
        const masked = outputBitMask.bitAnd(0x4).notEqual(uint(0));

        const texelOffset = vec2(0, 0).toVar();
        const noiseFiltering = float(0).toVar();
        If(masked, () => {
            const clampPos = (dx: number, dy: number): any => {
                const x = min(max(gx.add(dx), u.uInputViewportMin.x), u.uInputViewportMax.x.sub(1));
                const y = min(max(gy.add(dy), u.uInputViewportMin.y), u.uInputViewportMax.y.sub(1));
                return vec2(x, y);
            };
            const loadLuma = (dx: number, dy: number): any => {
                const p = clampPos(dx, dy);
                return loadTex(ldrLuma, ivec2(p.x.toInt(), p.y.toInt())).r;
            };
            const inputC = loadLuma(0, 0);
            const inputN = loadLuma(0, -1);
            const inputS = loadLuma(0, 1);
            const inputE = loadLuma(1, 0);
            const inputW = loadLuma(-1, 0);
            const inputNE = loadLuma(1, -1);
            const inputNW = loadLuma(-1, -1);
            const inputSE = loadLuma(1, 1);
            const inputSW = loadLuma(-1, 1);

            // FindBrowsingDirection (ush:60-110)
            const varHN = abs(inputNE.add(inputNW).mul(0.5).sub(inputN));
            const varH = abs(inputE.add(inputW).mul(0.5).sub(inputC));
            const varHS = abs(inputSE.add(inputSW).mul(0.5).sub(inputS));
            const varVE = abs(inputNE.add(inputSE).mul(0.5).sub(inputE));
            const varV = abs(inputN.add(inputS).mul(0.5).sub(inputC));
            const varVW = abs(inputNW.add(inputSW).mul(0.5).sub(inputW));
            const diffN = abs(inputN.sub(inputC));
            const diffS = abs(inputS.sub(inputC));
            const diffE = abs(inputE.sub(inputC));
            const diffW = abs(inputW.sub(inputC));
            const browseVertical = varHN.add(varH).add(varHS)
                .greaterThan(varVE.add(varV).add(varVW));
            const browseDirection = select(browseVertical, vec2(0, 1), vec2(1, 0)).toVar();
            noiseFiltering.assign(
                max(
                    min(max(float(2).mul(varH).sub(max(diffE, diffW)), 0), 1),
                    min(max(float(2).mul(varV).sub(max(diffN, diffS)), 0), 1)
                )
            );
            const edgeSide = vec2(0, 0).toVar();
            const edgeLuma = float(0).toVar();
            If(browseVertical, () => {
                edgeSide.assign(vec2(select(diffW.greaterThan(diffE), float(-1), float(1)), float(0)));
                edgeLuma.assign(select(diffW.greaterThan(diffE), inputW, inputE));
            }).Else(() => {
                edgeSide.assign(vec2(float(0), select(diffN.greaterThan(diffS), float(-1), float(1))));
                edgeLuma.assign(select(diffN.greaterThan(diffS), inputN, inputS));
            });

            const lumaDelta = abs(edgeLuma.sub(inputC)).mul(0.5);
            const worthBrowsing = lumaDelta.greaterThan(minLum);
            const browseDelta = min(max(lumaDelta.div(minLum), 0), 1);

            // BrowseNeighborhoodBilinearOptimized (ush:360-446) on luma.
            const bilinearInterp = 0.5;
            const fBrowse = browseDirection.mul(u.uInputInvExtent);
            const kernelUV = vec2(gx, gy).add(0.5).add(edgeSide.mul(bilinearInterp))
                .mul(u.uInputInvExtent);
            const mergedEdge = edgeLuma.add(inputC).mul(bilinearInterp);
            const minLuma = mergedEdge.sub(abs(edgeLuma.sub(inputC)).mul(bilinearInterp * 0.5));
            const maxLuma = mergedEdge.add(abs(edgeLuma.sub(inputC)).mul(bilinearInterp * 0.5));
            const edgeMoreLuminous = edgeLuma.greaterThan(inputC);
            const sampleBilinear = (offset: any, negative: any): any => {
                const raw = kernelUV.add(offset);
                const uv = select(
                    negative,
                    max(raw, u.uInputBilinearMin),
                    min(raw, u.uInputBilinearMax)
                );
                return texture(ldrLuma, uv).r;
            };
            let lenP = float(iterations).toVar();
            let lenN = float(iterations).toVar();
            let stoppedMinP = uint(0).toVar();
            let stoppedMaxP = uint(0).toVar();
            let stoppedMinN = uint(0).toVar();
            let stoppedMaxN = uint(0).toVar();
            for (let i = 0; i < iterations; i++) {
                const neighborOffset = fBrowse.mul(i + 1);
                const sampleP = sampleBilinear(neighborOffset, float(0));
                const sampleN = sampleBilinear(neighborOffset.negate(), float(1));
                const stopMinP = bitcastU(sampleP.sub(minLuma)).bitAnd(stoppedMaxP.bitNot());
                const stopMaxP = bitcastU(maxLuma.sub(sampleP)).bitAnd(stoppedMinP.bitNot());
                const stopMinN = bitcastU(sampleN.sub(minLuma)).bitAnd(stoppedMaxN.bitNot());
                const stopMaxN = bitcastU(maxLuma.sub(sampleN)).bitAnd(stoppedMinN.bitNot());
                stoppedMinP.assign(stoppedMinP.bitOr(stopMinP));
                stoppedMaxP.assign(stoppedMaxP.bitOr(stopMaxP));
                stoppedMinN.assign(stoppedMinN.bitOr(stopMinN));
                stoppedMaxN.assign(stoppedMaxN.bitOr(stopMaxN));
                lenP.assign(lenP.sub(float(stoppedMaxP.bitOr(stoppedMinP).shiftRight(31))));
                lenN.assign(lenN.sub(float(stoppedMaxN.bitOr(stoppedMinN).shiftRight(31))));
            }
            const minP = stoppedMinP.bitAnd(0x80000000).notEqual(0);
            const maxP = stoppedMaxP.bitAnd(0x80000000).notEqual(0);
            const minN = stoppedMinN.bitAnd(0x80000000).notEqual(0);
            const maxN = stoppedMaxN.bitAnd(0x80000000).notEqual(0);
            const stopIncP = or(edgeMoreLuminous.and(maxP), edgeMoreLuminous.not().and(minP));
            const stopIncN = or(edgeMoreLuminous.and(maxN), edgeMoreLuminous.not().and(minN));
            const stopDecP = or(edgeMoreLuminous.and(minP), edgeMoreLuminous.not().and(maxP));
            const stopDecN = or(edgeMoreLuminous.and(minN), edgeMoreLuminous.not().and(maxN));

            // ComputeDistanceToEdge (ush:448-494)
            const fEdgeLen = float(1).add(lenN).add(lenP);
            const fEdgeInv = float(1).div(fEdgeLen);
            let distance = float(0).toVar();
            If(stopIncN.and(stopIncP), () => {
                distance.assign(0.5);
            }).ElseIf(stopIncN, () => {
                distance.assign(float(0.5).sub(lenN.add(0.5).mul(fEdgeInv)));
            }).ElseIf(stopIncP, () => {
                distance.assign(float(0.5).sub(lenP.add(0.5).mul(fEdgeInv)));
            }).Else(() => {
                distance.assign(float(0));
            });
            const offset = edgeSide.mul(browseDelta.mul(distance));
            texelOffset.assign(select(worthBrowsing, offset, vec2(0, 0)));
        });

        textureStore(
            aaOffset,
            coord,
            encodeBytes(
                encodeSpatialAAOffset(texelOffset.x, texelOffset.y).bitOr(
                    uint(roundToInt(min(max(noiseFiltering, 0), 1).mul(255))).shiftLeft(16)
                )
            )
        );
    })().computeKernel([8, 8, 1]);
}

const bitcastU = (x: any): any => {
    // asuint via reinterpreting the float: WGSL bitcast<u32>
    return bitcastNode(x);
};

const bitcastNode = (x: any): any => bitcast(x, "uint");

const roundToInt = (x: any): any => {
    return x.add(0.5).toUint();
};
