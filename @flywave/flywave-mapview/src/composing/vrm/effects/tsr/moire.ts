// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

/**
 * TSR flickering temporal analysis — UE 5.8.4 `TSRMeasureFlickeringLuma.usf`
 * plus the `ComputeMoireError` network.
 *
 * The luma measurement is a per-pixel pass and stays here.  The network
 * itself is the LDS stage exchange in `tile.ts` (`buildTileMoireC2` …
 * `buildTileMoireFinal`) — `TSRShadingAnalysis.ush:215-491` is evaluated
 * inside the rejection pass in UE, and the tile kernels restore that data
 * flow (ComputeMoireError runs in the same compute shader as MeasureRejection
 * there).
 */

import { dot, Fn, If, ivec2, localId, or, textureStore, vec3, vec4, workgroupId } from "three/tsl";

import { linearToSMCS3, smcsToGCS3 } from "./common";
import type { TSRCtx } from "./types";

/** `MeasureFlickeringLumaCS` (TSRMeasureFlickeringLuma.usf:22-69). */
export function buildMeasureFlickeringLuma(
    ctx: TSRCtx,
    colorNode: any,
    outLuma: any
): any {
    const u = ctx.u;
    return Fn(() => {
        const gx = workgroupId.x.mul(8).add(localId.x).toVar();
        const gy = workgroupId.y.mul(8).add(localId.y).toVar();
        If(or(gx.greaterThanEqual(u.uInputSize.x), gy.greaterThanEqual(u.uInputSize.y)), () => {
            return;
        });
        const color = colorNode.load(ivec2(gx, gy)).rgb;
        const linear = color.mul(u.uExposureOffsetFactor);
        const smColor = linearToSMCS3(linear);
        const smLuma = dot(smColor, vec3(1 / 3, 1 / 3, 1 / 3));
        const gLuma = smcsToGCS3(vec3(smLuma, smLuma, smLuma)).r;
        textureStore(outLuma, ivec2(gx, gy), vec4(gLuma, 0, 0, 1));
    })().computeKernel([8, 8, 1]);
}
