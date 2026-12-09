// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

/**
 * MeasureRejection chain A in UE's lane-vector execution model.
 *
 * UE's `RejectShadingCS` (TSRRejectShading.usf) evaluates `MeasureRejection`
 * for both history chains inside one pass: every 3x3 operator consumes the
 * previous stage out of registers/LDS (one `Write1x3CenterToLDS` + wave
 * shuffle per operator) and no intermediate reaches VRAM.
 *
 * Layout is UE's fp16 path (see `lane.ts`): 32x32 tile, 32x8 = 256 invocations,
 * LANE_STRIDE (1,4) — four consecutive rows per lane.  A field is three
 * `vec4` rows (r, g, b), one component per row; one exchange carries all three
 * channels.
 *
 * Workgroups advance by VALID_TILE (20) and only the inner 20x20 is written:
 * a stage's neighbours at the tile border come from the wrapped LDS/shuffle,
 * so the outer TILE_OVERSCAN rings are wrong and must be discarded (UE's
 * TileOverscan, derived from the chain radius: energy radius 4, +median,
 * +clamp = 6).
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
    select,
    texture,
    textureStore,
    uint,
    vec3,
    vec4,
    workgroupId
} from "three/tsl";

import {
    BACKBUFFER_LDR_QUANTIZATION_ERROR,
    MOIRE_LUMA_TO_CHANNEL,
    REJECT_FILTERING_WEIGHT,
    linearToSMCS3,
    safeRcp
} from "./common";
import {
    TILE_OVERSCAN,
    VALID_TILE,
    blurFrom,
    blurScalar,
    exchangeScalar,
    exchangeVertical,
    laneExchangeBuffer,
    laneHorizontalBuffer,
    laneIndex,
    blurFrom,
    minMaxFromLds,
    tvFrom,
    maxOfScalar,
    medianFrom,
    minMaxFrom,
    minMaxScalar,
    minOfScalar,
    threadIndex,
    tvFrom,
    tvScalar
} from "./lane";
import type { TSRCtx } from "./types";

// ---------------------------------------------------------------------------
// Loading helpers: one lane field = three vec4 rows (r, g, b)
// ---------------------------------------------------------------------------

const loadOne = (node: any, x: any, y: any): any => node.load(ivec2(x, y));

/** Four consecutive rows of a scalar texture as one vec4. */
const row1 = (node: any, x: any, y0: any): any =>
    vec4(
        loadOne(node, x, y0).r,
        loadOne(node, x, y0.add(1)).r,
        loadOne(node, x, y0.add(2)).r,
        loadOne(node, x, y0.add(3)).r
    ).toVar();

/** Four consecutive rows of an RGB texture as three vec4 rows.  Each row is
 *  loaded once (UE loads one vector per element); the channels are extracted
 *  from the same fetch. */
const row3 = (node: any, x: any, y0: any): Row3 => {
    // One textureLoad per row, materialised: without `.toVar()` every channel
    // re-emits the load (measured 32 loads/thread where 12 are needed).
    const l0 = loadOne(node, x, y0).toVar();
    const l1 = loadOne(node, x, y0.add(1)).toVar();
    const l2 = loadOne(node, x, y0.add(2)).toVar();
    const l3 = loadOne(node, x, y0.add(3)).toVar();
    return {
        r: vec4(l0.r, l1.r, l2.r, l3.r),
        g: vec4(l0.g, l1.g, l2.g, l3.g),
        b: vec4(l0.b, l1.b, l2.b, l3.b)
    };
};

type Row3 = { r: any; g: any; b: any };

const map3 = (fn: (...rows: any[]) => any, a: Row3, b?: Row3, c?: Row3): Row3 => ({
    r: fn(a.r, b ? b.r : undefined, c ? c.r : undefined),
    g: fn(a.g, b ? b.g : undefined, c ? c.g : undefined),
    b: fn(a.b, b ? b.b : undefined, c ? c.b : undefined)
});

const clamp3 = (v: Row3, lo: Row3, hi: Row3): Row3 =>
    map3((x: any, l: any, h: any) => min(max(x, l), h), v, lo, hi);

const comp = (v: any, e: number): any => [v.x, v.y, v.z, v.w][e];

// ---------------------------------------------------------------------------
// Kernel
// ---------------------------------------------------------------------------

export interface RejectLaneAInputs {
    exInput: any;
    exHistory: any;
    exResHistory: any;
    decimateMask: any;
    moireError: any;
    resurrection: boolean;
}

export interface RejectLaneStatOutputs {
    energyA: any;
    deltaA: any;
}

export function buildRejectLaneStat(
    ctx: TSRCtx,
    i: RejectLaneAInputs,
    o: RejectLaneStatOutputs
): any {
    const u = ctx.u;
    const W = u.uInputSize.x.toInt();
    const H = u.uInputSize.y.toInt();
    const bbqF = float(BACKBUFFER_LDR_QUANTIZATION_ERROR);
    return Fn(() => {
        const buf = laneExchangeBuffer();
        const bufH = laneHorizontalBuffer();
        const tid = threadIndex();
        const lane = laneIndex();
        const px = workgroupId.x.mul(24).add(localId.x);
        const py0 = workgroupId.y.mul(24).add(localId.y.mul(4));
        const ownX = localId.x.toInt();
        const ownY0 = localId.y.mul(4).toInt();

        const exInNode = texture(i.exInput);
        const exHistNode = texture(i.exHistory);
        const moireNode = texture(i.moireError);

        // ---- exposed inputs -------------------------------------------------
        const exIn = row3(exInNode, px, py0);
        const exHist = row3(exHistNode, px, py0);

        // ---- C2: input annihilation (TSRRejectShading.usf:700-712) ----------
        const inBox = minMaxFromLds(bufH, exchangeVertical(buf, exIn, tid), exIn, lane, tid);
        const histBox = minMaxFromLds(bufH, exchangeVertical(buf, exHist, tid), exHist, lane, tid);
        const innerIn = clamp3(exIn, histBox.min, histBox.max);
        const innerH = clamp3(exHist, inBox.min, inBox.max);
        const mmIn = minMaxFromLds(bufH, exchangeVertical(buf, innerIn, tid), innerIn, lane, tid);
        const mmH = minMaxFromLds(bufH, exchangeVertical(buf, innerH, tid), innerH, lane, tid);
        // mutual=false: the input is clamped by the history's inner box.
        const c2i = clamp3(exIn, mmH.min, mmH.max);
        const c2h = clamp3(exHist, mmIn.min, mmIn.max);

        // ---- Stat: blur, total variation, clamp error, energy, delta --------
        const tC2i = exchangeVertical(buf, c2i, tid);
        const fi = blurFrom(tC2i, c2i, lane);
        const tvC2 = map3((x: any) => abs(x), tvFrom(tC2i, c2i, lane));
        const c2iBox = minMaxFromLds(bufH, tC2i, c2i, lane, tid);
        const icbs = map3((hi: any, lo: any) => hi.sub(lo), c2iBox.max, c2iBox.min);

        const fh = blurFrom(exchangeVertical(buf, c2h, tid), c2h, lane);

        const diff = map3((x: any, y: any) => abs(x.sub(y)), exIn, c2i);
        const tvDiff = map3((x: any) => abs(x), tvFrom(exchangeVertical(buf, diff, tid), diff, lane));
        const tv = map3((x: any, y: any) => min(x, y), tvDiff, tvC2);

        const tvBlur = blurFrom(exchangeVertical(buf, tv, tid), tv, lane);
        const fiBox = minMaxFromLds(bufH, exchangeVertical(buf, fi, tid), fi, lane, tid);

        const clampErr = map3(
            (tvB: any, box: any) =>
                max(max(bbqF, tvB), box.mul(REJECT_FILTERING_WEIGHT * 0.25)).add(bbqF),
            tvBlur,
            icbs
        );
        const boxMin = map3((b: any, e: any) => b.sub(e), fiBox.min, clampErr);
        const boxMax = map3((b: any, e: any) => b.add(e), fiBox.max, clampErr);

        const moire = row1(moireNode, px, py0);

        const clampedH = map3((h: any, lo: any, hi: any) => min(max(h, lo), hi), fh, boxMin, boxMax);
        const plainClamped = { r: clampedH.r, g: clampedH.g, b: clampedH.b };
        const sizeR = float(MOIRE_LUMA_TO_CHANNEL).mul(moire.x);
        const sizeG = float(MOIRE_LUMA_TO_CHANNEL).mul(moire.y);
        const sizeB = float(MOIRE_LUMA_TO_CHANNEL).mul(moire.z);
        const flickClamped = {
            r: min(max(fh.r, min(boxMin.r, boxMax.r.sub(sizeR))), max(boxMax.r, boxMin.r.add(sizeR))),
            g: min(max(fh.g, min(boxMin.g, boxMax.g.sub(sizeG))), max(boxMax.g, boxMin.g.add(sizeG))),
            b: min(max(fh.b, min(boxMin.b, boxMax.b.sub(sizeB))), max(boxMax.b, boxMin.b.add(sizeB)))
        };
        // No `If` here: the flickering flag is a uniform, but values assigned
        // to vars inside a branch and consumed outside were re-materialised by
        // TSL with a different expression instance, which broke parity only
        // when the branch was enabled.  Selecting the two results keeps a
        // single materialisation point for every intermediate.
        const flick = u.uSupportsFlickering.greaterThan(0);
        const clampedHOut = {
            r: select(flick, flickClamped.r, plainClamped.r),
            g: select(flick, flickClamped.g, plainClamped.g),
            b: select(flick, flickClamped.b, plainClamped.b)
        };
        const boxSizeBase = map3(
            (box: any) => box.mul(REJECT_FILTERING_WEIGHT).add(bbqF.mul(2 * REJECT_FILTERING_WEIGHT)),
            icbs
        );
        const eR = abs(clampedHOut.r.sub(fh.r));
        const eG = abs(clampedHOut.g.sub(fh.g));
        const eB = abs(clampedHOut.b.sub(fh.b));
        const amtOf = (e: any): any => {
            const se = e.x.add(e.y).add(e.z);
            return select(se.greaterThan(0), e.div(max(se, float(1e-20))), vec4(0));
        };
        const flickBox = {
            r: max(boxSizeBase.r, amtOf(eR).mul(float(REJECT_FILTERING_WEIGHT * 3).mul(moire.x))),
            g: max(boxSizeBase.g, amtOf(eG).mul(float(REJECT_FILTERING_WEIGHT * 3).mul(moire.y))),
            b: max(boxSizeBase.b, amtOf(eB).mul(float(REJECT_FILTERING_WEIGHT * 3).mul(moire.z)))
        };
        const boxSizeFinal = {
            r: select(flick, flickBox.r, boxSizeBase.r),
            g: select(flick, flickBox.g, boxSizeBase.g),
            b: select(flick, flickBox.b, boxSizeBase.b)
        };
        const delta = map3((x: any, y: any, z: any) => max(abs(x.sub(y)), z), fi, fh, boxSizeFinal);
        const rawE = map3((x: any, y: any) => abs(x.sub(y)), clampedHOut, fh);

        const rejPerChannel = (e: any, d: any): any =>
            min(max(float(1).sub(e.div(d)), 0), 1);
        const rawRej = min(
            min(rejPerChannel(rawE.r, delta.r), rejPerChannel(rawE.g, delta.g)),
            rejPerChannel(rawE.b, delta.b)
        );

        // Chain A's Stat output: energy (rgb rawE, a rawRejection) and the
        // per-channel delta.  Radius 4 (tv -> tvBlur -> energy) lets the
        // workgroups advance by 24 instead of 20 (2.56x -> 1.78x recompute).
        // Materialise in unconditional flow: the stores sit inside
        // `If(valid)` (localId-dependent), and TSL would inline the whole
        // shuffle chain into that non-uniform branch.
        const rawEr = rawE.r.toVar();
        const rawEg = rawE.g.toVar();
        const rawEb = rawE.b.toVar();
        const rawRejV = rawRej.toVar();
        const deltaR = delta.r.toVar();
        const deltaG = delta.g.toVar();
        const deltaB = delta.b.toVar();
        for (let e = 0; e < 4; e++) {
            const lx = localId.x.toInt();
            const ly = localId.y.mul(4).add(e).toInt();
            const valid = lx
                .greaterThanEqual(4)
                .and(lx.lessThan(24 + 4))
                .and(ly.greaterThanEqual(4))
                .and(ly.lessThan(24 + 4));
            const coord = ivec2(px, py0.add(e));
            const eOut = vec4(comp(rawEr, e), comp(rawEg, e), comp(rawEb, e), comp(rawRejV, e));
            const dOut = vec4(comp(deltaR, e), comp(deltaG, e), comp(deltaB, e), 1);
            If(valid, () => {
                textureStore(o.energyA, coord, eOut);
                textureStore(o.deltaA, coord, dOut);
            });
        }
        void ownX;
        void ownY0;
        void i.resurrection;
    })().computeKernel([32, 8, 1]).setName("TSR.Lane.RejectStatA");
}
