/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Nanite's screen-percentage LOD bias for the primary view.
 *
 * UE `r.Nanite.ViewMeshLODBias` (DeferredShadingRenderer.cpp:1636-1647): only a
 * temporally upsampled primary view compensates. The cut picks clusters by an
 * error target in scene-pass pixels; when the scene pass renders below the
 * output grid, a 1 px error there is more than 1 px on screen, so the target
 * must be multiplied by `MaxPixelsPerEdgeMultipler = 1 / LODScaleFactor`.
 *
 * `LODScaleFactor = SecondaryWidth / PrimaryWidth` (X, i.e. width) times
 * `exp2(-Offset)`, clamped ABOVE by `exp2(-Min)`. With the UE defaults
 * (Enable=1, Offset=0, Min=-2) a 2x render scale narrows the target to 0.5x
 * and the coarsest allowed factor is 4 (multiplier 0.25).
 *
 * Spatial upscalers do not compensate (UE keeps `TemporalUpscale` only for
 * temporal-accumulation methods, SceneRendering.cpp:3658-3668) and shadow
 * views have their own `2^-r.Shadow.NaniteLODBias` (ShadowSceneRenderer.cpp:142),
 * which is why the bias never applies to them here either.
 */

import type { NaniteViewSize } from "./NaniteViewSize";

/** UE `r.Nanite.ViewMeshLODBias.{Enable,Offset,Min}` for the primary view. */
export interface NaniteViewMeshLodBias {
    /** r.Nanite.ViewMeshLODBias.Enable (1 = compensate a temporal-upsampled primary view) */
    enable: boolean;
    /** r.Nanite.ViewMeshLODBias.Offset (0 = follow the upscale ratio; >0 = coarser) */
    offset: number;
    /** r.Nanite.ViewMeshLODBias.Min (-2 = LODScaleFactor at most 4, i.e. multiplier at least 0.25) */
    min: number;
}

/** UE defaults of the three console variables (DeferredShadingRenderer.cpp:381-394). */
export const NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS: Readonly<NaniteViewMeshLodBias> = Object.freeze({
    enable: true,
    offset: 0,
    min: -2
});

function wholeWidth(value: number): number {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * `MaxPixelsPerEdgeMultipler` for the primary view this frame: multiply the
 * error target in scene-pass pixels by this (exactly 1 = no compensation).
 *
 * @param temporalUpscale - UE `PrimaryScreenPercentageMethod == TemporalUpscale`:
 *     the primary view is reconstructed from a lower-resolution scene pass by a
 *     temporal upscaler.
 * @param outputSize - the final output pixel grid (UE `GetSecondaryViewRectSize()`),
 *     the drawing buffer in this engine.
 * @param scenePassSize - the view's own pixel size, i.e. the size the cut runs
 *     in (`resolveNaniteViewSize`), not the raw render-target extent.
 * @param bias - the `r.Nanite.ViewMeshLODBias` triple; omitted = UE defaults.
 * @returns the multiplier for the cut's error target; a non-temporal or
 *     disabled/degenerate frame yields exactly 1.
 */
export function resolveMaxPixelsPerEdgeMultiplier(
    temporalUpscale: boolean,
    outputSize: Readonly<NaniteViewSize>,
    scenePassSize: Readonly<NaniteViewSize>,
    bias: Readonly<NaniteViewMeshLodBias> = NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS
): number {
    if (!bias.enable || !temporalUpscale) {
        return 1;
    }
    const outputWidth = wholeWidth(outputSize.width);
    const primaryWidth = wholeWidth(scenePassSize.width);
    // Non-finite settings keep the UE defaults rather than poisoning the cut.
    const offset = Number.isFinite(bias.offset)
        ? bias.offset
        : NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS.offset;
    const min = Number.isFinite(bias.min) ? bias.min : NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS.min;
    // UE: TemporalUpscaleFactor = SecondaryViewRectSize.X / ViewRect.Width()
    const temporalUpscaleFactor = primaryWidth > 0 ? outputWidth / primaryWidth : 1;
    let lodScaleFactor = temporalUpscaleFactor * 2 ** -offset;
    // UE: LODScaleFactor = Min(LODScaleFactor, exp2(-Min)) — an upper bound on the factor.
    lodScaleFactor = Math.min(lodScaleFactor, 2 ** -min);
    // A zero-width grid is not a renderable frame; UE would divide by zero here.
    if (!Number.isFinite(lodScaleFactor) || lodScaleFactor <= 0) {
        return 1;
    }
    return 1 / lodScaleFactor;
}
