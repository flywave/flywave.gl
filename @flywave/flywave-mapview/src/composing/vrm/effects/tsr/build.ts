// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

/** Adapter layer that assembles the tile kernels dispatched by `tsr.ts`. */

import type { TSRCtx } from "./types";
import { buildGuideUpdate, buildPrepareScene, buildStageExposed } from "./reject";
import { buildMeasureFlickeringLuma } from "./moire";
import { buildRejectLaneStat } from "./rejectLane";
import {
    buildTileC2,
    buildTileFinalA,
    buildTileFinalB,
    buildTileMoireC2,
    buildTileMoireFinal,
    buildTileMoireMedianMax,
    buildTileMoireStat,
    buildTileStat
} from "./tile";

export const buildExposedChain = {
    prepare: (ctx: TSRCtx, colorNode: any, inputSceneColor: any, ldrLuma: any): any =>
        buildPrepareScene(ctx, colorNode, inputSceneColor, ldrLuma),

    exposed: (ctx: TSRCtx, inputs: any, outputs: any): any =>
        buildStageExposed(ctx, inputs, outputs)
};

export interface RejectChainArgs {
    exInput: any;
    exHistory: any;
    exResHistory: any;
    moireError: any;
    decimateMask: any;
    reprojGuide: any;
    inputSceneColor: any;
    closestDepth: any;
    rejection: any;
    guide: any;
    reprojVector: any;
    reprojJacobian: any;
    resurrectionFlag: any;
    staging: any;
    resurrection: boolean;
}

/**
 * The MeasureRejection network, rebuilt as UE's LDS stage exchange: one C2
 * kernel per chain, one energy kernel for both chains, and one kernel for
 * Median3x3 → MaxRGBMinA3x3 → rejection → guide → resurrection field.
 */
export const buildRejectChain = (
    ctx: TSRCtx,
    args: RejectChainArgs,
    tile: number,
    statTile: number
): { laneStat: any; finalA: any; c2B: any; statB: any; finalB: any } => {
    const s = args.staging;
    // Chain A is one lane-vector pass (UE's execution model): C2 -> Stat ->
    // Final never leaves registers/LDS, so no C2/energy/delta textures exist
    // for this chain any more.
    const laneStat = buildRejectLaneStat(
        ctx,
        {
            exInput: args.exInput,
            exHistory: args.exHistory,
            exResHistory: args.exResHistory,
            decimateMask: args.decimateMask,
            moireError: args.moireError,
            resurrection: args.resurrection
        },
        { energyA: s.energyA, deltaA: s.deltaA }
    );
    const finalA = buildTileFinalA(
        ctx,
        {
            energyA: s.energyA,
            deltaA: s.deltaA,
            exInput: args.exInput,
            exHistory: args.exHistory,
            exResHistory: args.exResHistory,
            decimateMask: args.decimateMask
        },
        { rejA: s.rejA, flag: args.resurrectionFlag },
        args.resurrection,
        tile
    );
    finalA.name = "TSR.Tile.FinalA";
    const c2B = args.resurrection
        ? buildTileC2(
              ctx,
              { exInput: args.exInput, exHistory: args.exResHistory },
              { c2i: s.c2iB, c2h: s.c2hB },
              true,
              tile,
              args.resurrectionFlag
          )
        : null;
    const statB = args.resurrection
        ? buildTileStat(
              ctx,
              { c2i: s.c2iB, c2h: s.c2hB, exInput: args.exInput, moireError: args.moireError },
              { energy: s.energyB, delta: s.deltaB },
              statTile,
              args.resurrectionFlag
          )
        : null;
    const finalB = buildTileFinalB(
        ctx,
        { energyB: s.energyB, deltaB: s.deltaB, rejA: s.rejA, flag: args.resurrectionFlag },
        { rejB: s.rejB },
        tile
    );
    if (c2B != null) c2B.name = "TSR.Tile.C2B";
    if (statB != null) statB.name = "TSR.Tile.StatB";
    finalB.name = "TSR.Tile.FinalB";
    return { laneStat, finalA, c2B, statB, finalB };

};

export const buildGuide = (ctx: TSRCtx, g: any): any => buildGuideUpdate(ctx, g);

export interface MoireChainArgs {
    luma: any;
    reprojMoire: any;
    inputSceneColor: any;
    decimateMask: any;
    /** Moving mask is packed in dilateAux.b (Dilate's R8 slice 2). */
    dilateAux: any;
    moireOut: any;
    staging: any;
}

export const buildMoireChain = {
    luma: (ctx: TSRCtx, colorNode: any, outLuma: any): any =>
        buildMeasureFlickeringLuma(ctx, colorNode, outLuma),

    /**
     * The flickering heuristic as four LDS stages (was ten staged global
     * passes): C2, blur/box/stat, median/max, gradient/dilate/final.
     */
    build: (
        ctx: TSRCtx,
        a: MoireChainArgs,
        tile: number
    ): { c2: any; stat: any; medianMax: any; final: any } => {
        const s = a.staging;
        const c2 = buildTileMoireC2(
            ctx,
            { luma: a.luma, reprojMoire: a.reprojMoire, inputSceneColor: a.inputSceneColor },
            s.mC2,
            tile
        );
        const stat = buildTileMoireStat(
            ctx,
            { mC2: s.mC2, luma: a.luma },
            { blur: s.mBlur, stat: s.mStat },
            tile
        );
        const medianMax = buildTileMoireMedianMax(ctx, { stat: s.mStat }, s.mMax, tile);
        const final = buildTileMoireFinal(
            ctx,
            {
                luma: a.luma,
                reprojMoire: a.reprojMoire,
                maxTex: s.mMax,
                blur: s.mBlur,
                c2: s.mC2,
                decimateMask: a.decimateMask,
                dilateAux: a.dilateAux
            },
            { moireHistory: a.moireOut, moireError: s.moireError },
            tile
        );
        medianMax.name = "TSR.Tile.MoireMedianMax";
        final.name = "TSR.Tile.MoireFinal";
        c2.name = "TSR.Tile.MoireC2";
        stat.name = "TSR.Tile.MoireStat";
        return { c2, stat, medianMax, final };
    }
};

