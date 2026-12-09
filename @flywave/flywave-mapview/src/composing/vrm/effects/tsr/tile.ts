// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

/**
 * TSR tile kernels — the UE execution model for the convolution networks.
 *
 * UE's `RejectShadingCS` does not materialise any intermediate of the 3×3
 * chain: each stage keeps its value in the lane's registers and the next 3×3
 * operator exchanges the *current* stage through LDS
 * (`Write1x3CenterToLDS` → `GroupMemoryBarrierWithGroupSync` →
 * `Read1x3CenterFromLDS`, and `AccessNeighborTexels3x1`; see
 * `TSRConvolutionNetwork.ush:392-534`).  The neighbour radius is therefore
 * always one, independent of the chain depth, and every texture is read a
 * bounded number of times.  `ComputeMoireError` runs in the same pass.
 *
 * This file rebuilds that structure on WebGPU with `workgroupArray`:
 *
 *  - A workgroup is `tileSize × tileSize` invocations, one pixel each.
 *  - A stage writes its per-pixel value to a workgroup array covering the
 *    tile plus the halo its gathers need; a barrier follows; the next stage
 *    reads neighbours from shared memory instead of global memory.
 *  - Only stage outputs that later passes consume stay in VRAM (C2, energy,
 *    delta, moire statistics); everything in between never leaves LDS.
 *
 * The per-pixel arithmetic is the staged implementation's
 * (`reject.ts` / `moire.ts`), which in turn is a transcription of
 * `TSRShadingAnalysis.ush` / `TSRConvolutionNetwork.ush`; only the data flow
 * changed.
 */

import {
    abs,
    atomicAnd,
    atomicLoad,
    atomicOr,
    dot,
    float,
    Fn,
    If,
    int,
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
    workgroupId,
    workgroupArray,
    workgroupBarrier
} from "three/tsl";

import {
    blur3x3,
    blur3x3Scalar,
    clampPlus3x3,
    encodeBytes,
    encodeReprojectionJacobian,
    encodeReprojectionVector,
    gcsToLinear3,
    gcsToSMCS3,
    linearToGCS3,
    linearToSMCS3,
    loadTex,
    max3x3,
    maxMinusMin3x3,
    maxRGBMinA3x3,
    maxRMinG3x3,
    median3x3,
    min3x3,
    minMax3x3,
    safeRcp,
    smcsToGCS3,
    totalVariation3x3,
    totalVariation3x3Scalar,
    BACKBUFFER_LDR_QUANTIZATION_ERROR,
    HISTORY_ACCUMULATION_PERCEPTION_ADD,
    MOIRE_LUMA_TO_CHANNEL,
    REJECT_FILTERING_WEIGHT
} from "./common";
import type { TSRCtx } from "./types";

// ---------------------------------------------------------------------------
// Workgroup-array helpers
// ---------------------------------------------------------------------------

const threadSlot = (tile: number): any =>
    localId.y.toUint().mul(tile).add(localId.x.toUint());

/**
 * Workgroup-wide OR of a per-pixel predicate, UE's `AnyThread` (the tile-level
 * branch that decides whether the resurrection chain is worth measuring).
 * The predicate must be uniform after the barrier; every thread reads its own
 * pixel's flag texture and ORs it into a shared word.
 */
const workgroupAnyFlag = (flagTex: any, gx: any, gy: any): any => {
    const flag = workgroupArray("uint", 1).toAtomic();
    const isFirst = localId.x.equal(0).and(localId.y.equal(0));
    // WGSL `atomicStore` has no return value and TSL materialises every atomic
    // call used as an `If` body as an expression (`let x = atomicStore(...)`),
    // which does not compile.  `atomicAnd(ptr, 0)` zeroes the slot and returns
    // the old value, so it is a valid expression with identical semantics.
    If(isFirst, () => atomicAnd(flag.element(uint(0)), uint(0)));
    workgroupBarrier();
    If(loadTex(flagTex, ivec2(gx, gy)).r.greaterThan(0.5), () =>
        atomicOr(flag.element(uint(0)), uint(1))
    );
    workgroupBarrier();
    return atomicLoad(flag.element(uint(0))).greaterThan(0);
};

/**
 * Fills a `side × side` workgroup array.  Every invocation strides over the
 * slots (`localIndex + k · tile²`), so a thread fills more than one slot when
 * the array includes the gather halo.  `valueOf` receives the *clamped*
 * world pixel position of the slot.
 *
 * No early return may be placed before a barrier in these kernels: the `If`
 * below only guards the store.
 */
const fillTile = (
    arr: any,
    tile: number,
    side: number,
    halo: number,
    dimX: any,
    dimY: any,
    valueOf: (cx: any, cy: any) => any
): void => {
    const slot0 = threadSlot(tile);
    const count = side * side;
    const steps = Math.max(1, Math.ceil(count / (tile * tile)));
    const originX = workgroupId.x.mul(tile).toInt();
    const originY = workgroupId.y.mul(tile).toInt();
    for (let k = 0; k < steps; k++) {
        const slot = slot0.add(k * tile * tile);
        If(slot.lessThan(uint(count)), () => {
            const sx = slot.mod(side).toInt();
            const sy = slot.div(side).toInt();
            const wx = min(max(originX.add(sx).sub(halo), int(0)), dimX.sub(1));
            const wy = min(max(originY.add(sy).sub(halo), int(0)), dimY.sub(1));
            arr.element(slot).assign(valueOf(wx.toUint(), wy.toUint()));
        });
    }
};

/** LDS index of the invocation's own pixel inside a `side × side` array. */
const ownIndex = (tile: number, side: number, halo: number): any =>
    localId.y
        .add(halo)
        .mul(side)
        .add(localId.x.add(halo))
        .toInt();

const ldsAt = (arr: any, own: any, side: number, dx: number, dy: number): any =>
    // `.toVar()`: `arr.element()` is a lazy expression.  Every stage reuses
    // the same workgroup arrays, so a neighbour read that is only *used* by a
    // later expression would alias whatever the array holds at that point
    // (i.e. the next stage's write).  Materialising pins the value at the
    // exchange, matching UE's register semantics.
    arr.element(own.add(dy * side + dx).toUint()).toVar();

const ldsNbh3 = (arr: any, own: any, side: number): any[] => {
    const out: any[] = [];
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) out.push(ldsAt(arr, own, side, dx, dy));
    }
    return out;
};

/** Stage window accessors over LDS, matching the staged code's `at()/nbh3()`. */
const ldsWindow = (
    arr: any,
    own: any,
    side: number
): { at: (dx: number, dy: number) => any; nbh3: (dx: number, dy: number) => any[] } => {
    const at = (dx: number, dy: number): any => ldsAt(arr, own, side, dx, dy);
    const nbh3 = (dx: number, dy: number): any[] => {
        const out: any[] = [];
        for (let y = -1; y <= 1; y++) {
            for (let x = -1; x <= 1; x++) out.push(at(dx + x, dy + y));
        }
        return out;
    };
    return { at, nbh3 };
};

// ---------------------------------------------------------------------------
// Shared per-stage math (identical to the staged builders)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Kernel 1: InputC2 / HistoryC2 for both history chains
// ---------------------------------------------------------------------------

export interface TileC2Inputs {
    exInput: any;
    exHistory: any;
}

export interface TileC2Outputs {
    c2i: any;
    c2h: any;
}

/**
 * MeasureRejection input annihilation as UE's per-stage exchange.
 *
 * UE evaluates `Clamp3x3(Input, fastClamp(History, MinMax3x3(Input)))` and
 * `AnnihilateToGuide3x3(History, Guide = Input)` with one LDS/lane exchange
 * per 3×3 operator: every box is computed once per pixel and the next
 * operator reads the neighbour's *box*.  The previous revision kept the math
 * but recomputed each inner MinMax3x3 for all nine neighbours (radius-2/3
 * windows, ~500 LDS reads/pixel), which made this the frame's dominant
 * kernel.  Staged form, both chains from the same arrays:
 *
 *   InBox   = MinMax3x3(Input)        HistBox = MinMax3x3(History)
 *   InnerIn = clamp(Input,   HistBox)  InnerH = clamp(History, InBox)
 *
 *   mutual=false (previous frame, TSRRejectShading.usf:700-712):
 *       ClampedInput   = clamp(Input,   MinMax3x3(InnerH))
 *       ClampedHistory = clamp(History, MinMax3x3(InnerIn))
 *   mutual=true (resurrected history, :766-768):
 *       ClampedInput   = clamp(Input,   MinMax3x3(InnerIn))
 *       ClampedHistory = clamp(History, MinMax3x3(InnerH))
 *
 * Two radius-1 exchanges; 4 workgroup arrays, ~36 LDS reads/pixel.
 */
export function buildTileC2(
    ctx: TSRCtx,
    i: TileC2Inputs,
    o: TileC2Outputs,
    mutual: boolean,
    tile: number,
    flagTex: any = null
): any {
    const u = ctx.u;
    const dimX = u.uInputSize.x.toInt();
    const dimY = u.uInputSize.y.toInt();
    // Inner field covers tile+1 (stage 2 gathers radius 1 from the own
    // pixel); its own boxes need input radius 1 → input arrays tile+4.
    const IN_HALO = 2;
    const IN_SIDE = tile + 2 * IN_HALO;
    const INNER_HALO = 1;
    const INNER_SIDE = tile + 2 * INNER_HALO;
    return Fn(() => {
        const gx = workgroupId.x.mul(tile).add(localId.x).toInt();
        const gy = workgroupId.y.mul(tile).add(localId.y).toInt();
        // UE skips the resurrected-history chain per tile
        // (IsWorthMeasuringRejectionOfResurrectedFrame, TSRRejectShading.usf:293).
        // There is no shader-level `return` in TSL (`If(cond, () => return)`
        // emits an empty block), so every stage is wrapped in the uniform
        // tile vote instead; the barriers stay outside the branch.
        const gate = flagTex != null ? workgroupAnyFlag(flagTex, gx, gy) : null;
        const stage = (fn: () => void): void => {
            if (gate != null) {
                If(gate, fn);
            } else {
                fn();
            }
        };

        const eIn = workgroupArray("vec4", IN_SIDE * IN_SIDE);
        const eHist = workgroupArray("vec4", IN_SIDE * IN_SIDE);
        const innerIn = workgroupArray("vec4", INNER_SIDE * INNER_SIDE);
        const innerH = workgroupArray("vec4", INNER_SIDE * INNER_SIDE);

        const load = (tex: any) => (cx: any, cy: any) => loadTex(tex, ivec2(cx, cy));
        stage(() => {
            fillTile(eIn, tile, IN_SIDE, IN_HALO, dimX, dimY, load(i.exInput));
            fillTile(eHist, tile, IN_SIDE, IN_HALO, dimX, dimY, load(i.exHistory));
        });
        workgroupBarrier();

        stage(() => {
            const slot0 = threadSlot(tile);
            const count = INNER_SIDE * INNER_SIDE;
            const steps = Math.max(1, Math.ceil(count / (tile * tile)));
            for (let k = 0; k < steps; k++) {
                const slot = slot0.add(k * tile * tile);
                If(slot.lessThan(uint(count)), () => {
                    const sx = slot.mod(INNER_SIDE).toInt();
                    const sy = slot.div(INNER_SIDE).toInt();
                    const base = sy.add(1).mul(IN_SIDE).add(sx.add(1)).toInt();
                    const inN: any[] = [];
                    const histN: any[] = [];
                    for (let dy = -1; dy <= 1; dy++) {
                        for (let dx = -1; dx <= 1; dx++) {
                            const off = dy * IN_SIDE + dx;
                            inN.push(eIn.element(base.add(off).toUint()).rgb);
                            histN.push(eHist.element(base.add(off).toUint()).rgb);
                        }
                    }
                    const inBox = minMax3x3(inN);
                    const histBox = minMax3x3(histN);
                    const ownIn = eIn.element(base.toUint()).rgb;
                    const ownHist = eHist.element(base.toUint()).rgb;
                    innerIn.element(slot).assign(vec4(min(max(ownIn, histBox.min), histBox.max), 1));
                    innerH.element(slot).assign(vec4(min(max(ownHist, inBox.min), inBox.max), 1));
                });
            }
        });
        workgroupBarrier();

        stage(() => {
            const own = ownIndex(tile, INNER_SIDE, INNER_HALO);
            const mmIn = minMax3x3(ldsNbh3(innerIn, own, INNER_SIDE).map((v: any) => v.rgb));
            const mmH = minMax3x3(ldsNbh3(innerH, own, INNER_SIDE).map((v: any) => v.rgb));
            const ownInIdx = localId.y.add(2).mul(IN_SIDE).add(localId.x.add(2)).toInt();
            const ownIn = eIn.element(ownInIdx.toUint()).rgb;
            const ownHist = eHist.element(ownInIdx.toUint()).rgb;
            const inputBox = mutual ? mmIn : mmH;
            const historyBox = mutual ? mmH : mmIn;
            const clampedInput = min(max(ownIn, inputBox.min), inputBox.max);
            const clampedHistory = min(max(ownHist, historyBox.min), historyBox.max);
            If(gx.lessThan(dimX).and(gy.lessThan(dimY)), () => {
                const coord = ivec2(gx, gy);
                textureStore(o.c2i, coord, vec4(clampedInput, 1));
                textureStore(o.c2h, coord, vec4(clampedHistory, 1));
            });
        });
    })().computeKernel([tile, tile, 1]);
}

// ---------------------------------------------------------------------------
// Kernel 2: Blur3x3 + clamping box + clamp error + energy / delta (per chain)
// ---------------------------------------------------------------------------

export interface TileStatInputs {
    c2i: any;
    c2h: any;
    exInput: any;
    moireError: any;
}

export interface TileStatOutputs {
    energy: any;
    delta: any;
}

/**
 * Fuses the staged `buildStageBlur` + `buildStageBox` + `buildStageEnergy`
 * (MeasureRejection :509-620).  Stage values are exchanged through LDS:
 *
 *   phase 1  c2i / c2h / exposed input over tile+2 (the TV gather radius)
 *   phase 2  FilteredInput/FilteredHistory (Blur3x3), TV min field
 *   phase 3  box, clamp error, clamped history, energy, delta
 */
export function buildTileStat(
    ctx: TSRCtx,
    i: TileStatInputs,
    o: TileStatOutputs,
    tile: number,
    flagTex: any = null
): any {
    const u = ctx.u;
    const dimX = u.uInputSize.x.toInt();
    const dimY = u.uInputSize.y.toInt();
    const C2_HALO = 2;
    const C2_SIDE = tile + 4;
    const B_HALO = 1;
    const B_SIDE = tile + 2;
    const bbq = vec3(
        BACKBUFFER_LDR_QUANTIZATION_ERROR,
        BACKBUFFER_LDR_QUANTIZATION_ERROR,
        BACKBUFFER_LDR_QUANTIZATION_ERROR
    );
    return Fn(() => {
        const gx = workgroupId.x.mul(tile).add(localId.x).toInt();
        const gy = workgroupId.y.mul(tile).add(localId.y).toInt();
        const gate = flagTex != null ? workgroupAnyFlag(flagTex, gx, gy) : null;
        const stage = (fn: () => void): void => {
            if (gate != null) {
                If(gate, fn);
            } else {
                fn();
            }
        };
        const c2i = workgroupArray("vec4", C2_SIDE * C2_SIDE);
        const c2h = workgroupArray("vec4", C2_SIDE * C2_SIDE);
        const ex = workgroupArray("vec4", C2_SIDE * C2_SIDE);
        const fi = workgroupArray("vec4", B_SIDE * B_SIDE);
        const fh = workgroupArray("vec4", B_SIDE * B_SIDE);
        const tv = workgroupArray("vec4", B_SIDE * B_SIDE);

        const load = (tex: any) => (cx: any, cy: any) => loadTex(tex, ivec2(cx, cy));
        stage(() => {
            fillTile(c2i, tile, C2_SIDE, C2_HALO, dimX, dimY, load(i.c2i));
            fillTile(c2h, tile, C2_SIDE, C2_HALO, dimX, dimY, load(i.c2h));
            fillTile(ex, tile, C2_SIDE, C2_HALO, dimX, dimY, load(i.exInput));
        });
        workgroupBarrier();

        stage(() => {
            const slot0 = threadSlot(tile);
            const count = B_SIDE * B_SIDE;
            const steps = Math.max(1, Math.ceil(count / (tile * tile)));
            for (let k = 0; k < steps; k++) {
                const slot = slot0.add(k * tile * tile);
                If(slot.lessThan(uint(count)), () => {
                    const sx = slot.mod(B_SIDE).toInt();
                    const sy = slot.div(B_SIDE).toInt();
                    const base = sy.add(B_HALO).mul(C2_SIDE).add(sx.add(B_HALO)).toInt();
                    const exN: any[] = [];
                    const c2iN: any[] = [];
                    const c2hN: any[] = [];
                    for (let dy = -1; dy <= 1; dy++) {
                        for (let dx = -1; dx <= 1; dx++) {
                            const off = dy * C2_SIDE + dx;
                            exN.push(ex.element(base.add(off).toUint()).rgb);
                            c2iN.push(c2i.element(base.add(off).toUint()).rgb);
                            c2hN.push(c2h.element(base.add(off).toUint()).rgb);
                        }
                    }
                    fi.element(slot).assign(vec4(blur3x3(c2iN), 1));
                    fh.element(slot).assign(vec4(blur3x3(c2hN), 1));
                    const diff = exN.map((v: any, n: number) => abs(v.sub(c2iN[n])));
                    const tvDiff = abs(totalVariation3x3(diff));
                    const tvC2 = abs(totalVariation3x3(c2iN));
                    tv.element(slot).assign(vec4(min(tvDiff, tvC2), 1));
                });
            }
        });
        workgroupBarrier();

        stage(() => {
            const ownB = ownIndex(tile, B_SIDE, B_HALO);
            const ownC2 = ownIndex(tile, C2_SIDE, C2_HALO);
            const fiNbh = ldsNbh3(fi, ownB, B_SIDE).map((v: any) => v.rgb);
            const tvNbh = ldsNbh3(tv, ownB, B_SIDE);
            const c2iNbh = ldsNbh3(c2i, ownC2, C2_SIDE).map((v: any) => v.rgb);
            const filteredInput = ldsAt(fi, ownB, B_SIDE, 0, 0).rgb;
            const filteredHistory = ldsAt(fh, ownB, B_SIDE, 0, 0).rgb;
            let clampError = max(bbq, blur3x3(tvNbh.map((v: any) => v.rgb))).toVar();
            const inputC2BoxSize = maxMinusMin3x3(c2iNbh);
            clampError = max(clampError, inputC2BoxSize.mul(REJECT_FILTERING_WEIGHT * 0.25));
            clampError = clampError.add(bbq);
            const box = minMax3x3(fiNbh);
            const boxMin = box.min.sub(clampError);
            const boxMax = box.max.add(clampError);
            const moire = loadTex(i.moireError, ivec2(gx, gy)).r;
            let clampedHistory = min(max(filteredHistory, boxMin), boxMax).toVar();
            If(u.uSupportsFlickering.greaterThan(0), () => {
                const moireSize = vec3(
                    MOIRE_LUMA_TO_CHANNEL,
                    MOIRE_LUMA_TO_CHANNEL,
                    MOIRE_LUMA_TO_CHANNEL
                ).mul(moire);
                clampedHistory.assign(
                    min(
                        max(filteredHistory, min(boxMin, boxMax.sub(moireSize))),
                        max(boxMax, boxMin.add(moireSize))
                    )
                );
            });
            let boxSizeFinal = inputC2BoxSize
                .mul(REJECT_FILTERING_WEIGHT)
                .add(bbq.mul(2 * REJECT_FILTERING_WEIGHT)).toVar();
            If(u.uSupportsFlickering.greaterThan(0), () => {
                const clampedEnergy = abs(clampedHistory.sub(filteredHistory));
                const amount = clampedEnergy.mul(
                    safeRcp(clampedEnergy.x.add(clampedEnergy.y).add(clampedEnergy.z))
                );
                const moireSize = amount.mul(float(REJECT_FILTERING_WEIGHT * 3).mul(moire));
                boxSizeFinal.assign(max(boxSizeFinal, moireSize));
            });
            const delta = max(abs(filteredInput.sub(filteredHistory)), boxSizeFinal);
            const rawEnergy = abs(clampedHistory.sub(filteredHistory));
            const rawFactor = min(max(float(1).sub(rawEnergy.div(delta)), 0), 1);
            const rawRejection = min(min(rawFactor.x, rawFactor.y), rawFactor.z);
            If(gx.lessThan(dimX).and(gy.lessThan(dimY)), () => {
                const coord = ivec2(gx, gy);
                textureStore(o.energy, coord, vec4(rawEnergy, rawRejection));
                textureStore(o.delta, coord, vec4(delta, 1));
            });
        });
    })().computeKernel([tile, tile, 1]);
}

// ---------------------------------------------------------------------------
// Kernel 3: Median3x3 → MaxRGBMinA3x3 → OutRejectionBlendFinal (both chains)
// ---------------------------------------------------------------------------

export interface TileFinalInputs {
    energyA: any;
    deltaA: any;
    energyB: any;
    deltaB: any;
}

export interface TileFinalOutputs {
    rejA: any;
    rejB: any;
}

/**
 * Fuses `buildStageMedian` + `buildStageClamp` + `buildStageFinal`
 * (MeasureRejection :631-643) for both chains.  Median3x3 exchanges the
 * energy through LDS; MaxRGBMinA3x3 exchanges the median.
 */
export function buildTileFinal(
    ctx: TSRCtx,
    i: TileFinalInputs,
    o: TileFinalOutputs,
    resurrection: boolean,
    tile: number
): any {
    const u = ctx.u;
    const dimX = u.uInputSize.x.toInt();
    const dimY = u.uInputSize.y.toInt();
    const E_HALO = 2;
    const E_SIDE = tile + 2 * E_HALO;
    const M_HALO = 1;
    const M_SIDE = tile + 2 * M_HALO;
    return Fn(() => {
        const energyA = workgroupArray("vec4", E_SIDE * E_SIDE);
        const energyB = resurrection ? workgroupArray("vec4", E_SIDE * E_SIDE) : null;
        const medianA = workgroupArray("vec4", M_SIDE * M_SIDE);
        const medianB = resurrection ? workgroupArray("vec4", M_SIDE * M_SIDE) : null;

        const load = (tex: any) => (cx: any, cy: any) => loadTex(tex, ivec2(cx, cy));
        fillTile(energyA, tile, E_SIDE, E_HALO, dimX, dimY, load(i.energyA));
        if (energyB != null) {
            fillTile(energyB, tile, E_SIDE, E_HALO, dimX, dimY, load(i.energyB));
        }
        workgroupBarrier();

        // Median3x3 of the raw energy/rejection field over tile+1.
        {
            const slot0 = threadSlot(tile);
            const count = M_SIDE * M_SIDE;
            const steps = Math.max(1, Math.ceil(count / (tile * tile)));
            for (let k = 0; k < steps; k++) {
                const slot = slot0.add(k * tile * tile);
                If(slot.lessThan(uint(count)), () => {
                    const sx = slot.mod(M_SIDE).toInt();
                    const sy = slot.div(M_SIDE).toInt();
                    const base = sy.add(M_HALO).mul(E_SIDE).add(sx.add(M_HALO)).toInt();
                    const nbhA: any[] = [];
                    const nbhB: any[] = [];
                    for (let dy = -1; dy <= 1; dy++) {
                        for (let dx = -1; dx <= 1; dx++) {
                            const off = dy * E_SIDE + dx;
                            nbhA.push(energyA.element(base.add(off).toUint()));
                            if (energyB != null) {
                                nbhB.push(energyB.element(base.add(off).toUint()));
                            }
                        }
                    }
                    medianA.element(slot).assign(median3x3(nbhA));
                    if (medianB != null) {
                        medianB.element(slot).assign(median3x3(nbhB));
                    }
                });
            }
        }
        workgroupBarrier();

        const gx = workgroupId.x.mul(tile).add(localId.x).toInt();
        const gy = workgroupId.y.mul(tile).add(localId.y).toInt();
        const ownM = ownIndex(tile, M_SIDE, M_HALO);
        const clampA = maxRGBMinA3x3(ldsNbh3(medianA, ownM, M_SIDE));
        const dA = loadTex(i.deltaA, ivec2(gx, gy)).rgb;
        const factorA = min(max(float(1).sub(clampA.rgb.div(dA)), 0), 1);
        const rejA = min(min(factorA.x, factorA.y), factorA.z);

        If(gx.lessThan(dimX).and(gy.lessThan(dimY)), () => {
            textureStore(o.rejA, ivec2(gx, gy), vec4(rejA, clampA.a, 0, 1));
        });

        if (medianB != null) {
            const clampB = maxRGBMinA3x3(ldsNbh3(medianB, ownM, M_SIDE));
            const dB = loadTex(i.deltaB, ivec2(gx, gy)).rgb;
            const factorB = min(max(float(1).sub(clampB.rgb.div(dB)), 0), 1);
            const rejB = min(min(factorB.x, factorB.y), factorB.z);
            If(gx.lessThan(dimX).and(gy.lessThan(dimY)), () => {
                textureStore(o.rejB, ivec2(gx, gy), vec4(rejB, clampB.a, 0, 1));
            });
        }
    })().computeKernel([tile, tile, 1]);
}

// ---------------------------------------------------------------------------
// Moire chain
// ---------------------------------------------------------------------------

export interface TileMoireC2Inputs {
    luma: any;
    reprojMoire: any;
    inputSceneColor: any;
}

/**
 * M1: AnnihilateMutuallySingleChannel3x3 + InputLumaModification.
 * Stores (InputC2, InputLumaModification, HistoryC2) — UE's channel order
 * (`Concatenate(InputC2, InputLumaModification, HistoryC2)`,
 * TSRShadingAnalysis.ush:291).
 */
export function buildTileMoireC2(ctx: TSRCtx, i: TileMoireC2Inputs, out: any, tile: number): any {
    const u = ctx.u;
    const dimX = u.uInputSize.x.toInt();
    const dimY = u.uInputSize.y.toInt();
    const HALO = 2;
    const SIDE = tile + 2 * HALO;
    const W = u.uInputSize.x;
    const H = u.uInputSize.y;
    return Fn(() => {
        const luma = workgroupArray("vec4", SIDE * SIDE);
        const hist = workgroupArray("vec4", SIDE * SIDE);
        fillTile(luma, tile, SIDE, HALO, dimX, dimY, (cx: any, cy: any) => {
            const l = texture(i.luma, vec2(cx, cy).add(0.5).div(vec2(W, H))).r;
            return vec4(l.mul(l), 0, 0, 1);
        });
        fillTile(hist, tile, SIDE, HALO, dimX, dimY, (cx: any, cy: any) => {
            const h = loadTex(i.reprojMoire, ivec2(cx, cy)).r;
            return vec4(h.mul(h), 0, 0, 1);
        });
        workgroupBarrier();

        const own = ownIndex(tile, SIDE, HALO);
        const lumaWin = ldsWindow(luma, own, SIDE);
        const histWin = ldsWindow(hist, own, SIDE);
        const lumaTile: any[] = [];
        const histTile: any[] = [];
        for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
                lumaTile.push(lumaWin.at(dx, dy).r);
                histTile.push(histWin.at(dx, dy).r);
            }
        }
        const at = (list: any[], dx: number, dy: number): any =>
            list[(dy + 2) * 5 + (dx + 2)];
        const nbh3 = (list: any[], dx: number, dy: number): any[] => {
            const outN: any[] = [];
            for (let y = -1; y <= 1; y++) {
                for (let x = -1; x <= 1; x++) outN.push(at(list, dx + x, dy + y));
            }
            return outN;
        };
        const innerI: any[] = [];
        const innerH: any[] = [];
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                const mmH = minMax3x3(nbh3(histTile, dx, dy));
                innerI.push(min(max(at(lumaTile, dx, dy), mmH.min), mmH.max));
                const mmI = minMax3x3(nbh3(lumaTile, dx, dy));
                innerH.push(min(max(at(histTile, dx, dy), mmI.min), mmI.max));
            }
        }
        const mmI = minMax3x3(innerI);
        const mmH = minMax3x3(innerH);
        const inputC2 = min(max(at(lumaTile, 0, 0), mmI.min), mmI.max);
        const historyC2 = min(max(at(histTile, 0, 0), mmH.min), mmH.max);

        const gx = workgroupId.x.mul(tile).add(localId.x).toInt();
        const gy = workgroupId.y.mul(tile).add(localId.y).toInt();
        const inputLuma = at(lumaTile, 0, 0);
        const opaque = loadTex(i.inputSceneColor, ivec2(gx, gy)).rgb;
        const originalOpaque = linearToSMCS3(opaque.mul(u.uExposureOffsetFactor)).rgb;
        const sceneColorLuma = dot(originalOpaque, vec3(1 / 3, 1 / 3, 1 / 3));
        const inputLumaModification = max(abs(inputLuma.sub(sceneColorLuma)).sub(0.5 / 255), 0);

        If(gx.lessThan(dimX).and(gy.lessThan(dimY)), () => {
            textureStore(out, ivec2(gx, gy), vec4(inputC2, inputLumaModification, historyC2, 1));
        });
    })().computeKernel([tile, tile, 1]);
}

export interface TileMoireStatInputs {
    mC2: any;
    luma: any;
}

export interface TileMoireStatOutputs {
    blur: any;
    stat: any;
}

/** M2 + M3 + M4: Blur3x3, box/clamp error, clamped energy/delta. */
export function buildTileMoireStat(
    ctx: TSRCtx,
    i: TileMoireStatInputs,
    o: TileMoireStatOutputs,
    tile: number
): any {
    const u = ctx.u;
    const dimX = u.uInputSize.x.toInt();
    const dimY = u.uInputSize.y.toInt();
    const C2_HALO = 2;
    const C2_SIDE = tile + 2 * C2_HALO;
    const B_HALO = 1;
    const B_SIDE = tile + 2 * B_HALO;
    const W = u.uInputSize.x;
    const H = u.uInputSize.y;
    const bbq = BACKBUFFER_LDR_QUANTIZATION_ERROR;
    return Fn(() => {
        const c2 = workgroupArray("vec4", C2_SIDE * C2_SIDE);
        const luma = workgroupArray("vec4", C2_SIDE * C2_SIDE);
        const blur = workgroupArray("vec4", B_SIDE * B_SIDE);

        const load = (tex: any) => (cx: any, cy: any) => loadTex(tex, ivec2(cx, cy));
        fillTile(c2, tile, C2_SIDE, C2_HALO, dimX, dimY, load(i.mC2));
        fillTile(luma, tile, C2_SIDE, C2_HALO, dimX, dimY, (cx: any, cy: any) => {
            const l = texture(i.luma, vec2(cx, cy).add(0.5).div(vec2(W, H))).r;
            return vec4(l.mul(l), 0, 0, 1);
        });
        workgroupBarrier();

        // Blur3x3 of (inputC2, inputLumaModification, historyC2) over tile+1.
        {
            const slot0 = threadSlot(tile);
            const count = B_SIDE * B_SIDE;
            const steps = Math.max(1, Math.ceil(count / (tile * tile)));
            for (let k = 0; k < steps; k++) {
                const slot = slot0.add(k * tile * tile);
                If(slot.lessThan(uint(count)), () => {
                    const sx = slot.mod(B_SIDE).toInt();
                    const sy = slot.div(B_SIDE).toInt();
                    const base = sy.add(B_HALO).mul(C2_SIDE).add(sx.add(B_HALO)).toInt();
                    const nbh: any[] = [];
                    for (let dy = -1; dy <= 1; dy++) {
                        for (let dx = -1; dx <= 1; dx++) {
                            nbh.push(c2.element(base.add(dy * C2_SIDE + dx).toUint()).rgb);
                        }
                    }
                    blur.element(slot).assign(vec4(blur3x3(nbh), 1));
                });
            }
        }
        workgroupBarrier();

        const gx = workgroupId.x.mul(tile).add(localId.x).toInt();
        const gy = workgroupId.y.mul(tile).add(localId.y).toInt();
        const ownB = ownIndex(tile, B_SIDE, B_HALO);
        const ownC2 = ownIndex(tile, C2_SIDE, C2_HALO);
        const filtered = ldsAt(blur, ownB, B_SIDE, 0, 0);
        const filteredInput = filtered.r;
        const filteredHistory = filtered.b;
        const filteredLumaMod = filtered.g;
        const blurNbh = ldsNbh3(blur, ownB, B_SIDE);
        const c2Nbh = ldsNbh3(c2, ownC2, C2_SIDE);

        // Box (:293-364).  DIM_THIN_GEOMETRY_DETECTION == 0.
        const mm0 = minMax3x3(blurNbh.map((v: any) => v.r));
        const mm1 = minMax3x3(c2Nbh.map((v: any) => v.r));
        const boxMin = mm0.min;
        const boxMax = mm0.max;
        const inputC2BoxSize = mm1.max.sub(mm1.min);

        // ClampError (RejectShadingMode == Responsive): Blur3x3(min(TV(|C0-C2|), TV(C2)))
        let clampError = float(bbq).toVar();
        {
            const minTvNbh: any[] = [];
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const lN: any[] = [];
                    const cN: any[] = [];
                    for (let y = -1; y <= 1; y++) {
                        for (let x = -1; x <= 1; x++) {
                            lN.push(ldsAt(luma, ownC2, C2_SIDE, dx + x, dy + y).r);
                            cN.push(ldsAt(c2, ownC2, C2_SIDE, dx + x, dy + y).r);
                        }
                    }
                    const diff = lN.map((v: any, n: number) => abs(v.sub(cN[n])));
                    minTvNbh.push(
                        min(abs(totalVariation3x3Scalar(diff)), abs(totalVariation3x3Scalar(cN)))
                    );
                }
            }
            clampError.assign(max(clampError, blur3x3Scalar(minTvNbh)));
        }
        clampError = max(clampError, inputC2BoxSize.mul(REJECT_FILTERING_WEIGHT * 0.25));
        clampError = clampError.add(bbq);

        const boxSize = inputC2BoxSize
            .mul(REJECT_FILTERING_WEIGHT)
            .add(bbq * 2 * REJECT_FILTERING_WEIGHT);
        const clampedHistory = min(
            max(filteredHistory, boxMin.sub(clampError)),
            boxMax.add(clampError)
        );
        const delta = max(abs(filteredInput.sub(filteredHistory)), boxSize);
        const rawClampedEnergy = abs(clampedHistory.sub(filteredHistory));
        const rawRejection = min(
            max(float(1).sub(max(rawClampedEnergy, 0).div(delta)), 0),
            1
        );

        If(gx.lessThan(dimX).and(gy.lessThan(dimY)), () => {
            const coord = ivec2(gx, gy);
            textureStore(o.blur, coord, vec4(filteredInput, filteredLumaMod, filteredHistory, 1));
            textureStore(o.stat, coord, vec4(rawClampedEnergy, rawRejection, delta, 1));
        });
    })().computeKernel([tile, tile, 1]);
}

export interface TileMoireMedianMaxInputs {
    stat: any;
}

/** M5 + M6: Median3x3 → MaxRMinG3x3. */
export function buildTileMoireMedianMax(
    ctx: TSRCtx,
    i: TileMoireMedianMaxInputs,
    out: any,
    tile: number
): any {
    const u = ctx.u;
    const dimX = u.uInputSize.x.toInt();
    const dimY = u.uInputSize.y.toInt();
    const S_HALO = 2;
    const S_SIDE = tile + 2 * S_HALO;
    const M_HALO = 1;
    const M_SIDE = tile + 2 * M_HALO;
    return Fn(() => {
        const stat = workgroupArray("vec4", S_SIDE * S_SIDE);
        const median = workgroupArray("vec4", M_SIDE * M_SIDE);
        const load = (tex: any) => (cx: any, cy: any) => loadTex(tex, ivec2(cx, cy));
        fillTile(stat, tile, S_SIDE, S_HALO, dimX, dimY, load(i.stat));
        workgroupBarrier();

        {
            const slot0 = threadSlot(tile);
            const count = M_SIDE * M_SIDE;
            const steps = Math.max(1, Math.ceil(count / (tile * tile)));
            for (let k = 0; k < steps; k++) {
                const slot = slot0.add(k * tile * tile);
                If(slot.lessThan(uint(count)), () => {
                    const sx = slot.mod(M_SIDE).toInt();
                    const sy = slot.div(M_SIDE).toInt();
                    const base = sy.add(M_HALO).mul(S_SIDE).add(sx.add(M_HALO)).toInt();
                    const nbh: any[] = [];
                    for (let dy = -1; dy <= 1; dy++) {
                        for (let dx = -1; dx <= 1; dx++) {
                            const v = stat.element(base.add(dy * S_SIDE + dx).toUint());
                            nbh.push(vec2(v.r, v.g));
                        }
                    }
                    const m = median3x3(nbh);
                    median.element(slot).assign(vec4(m.r, m.g, 0, 1));
                });
            }
        }
        workgroupBarrier();

        const gx = workgroupId.x.mul(tile).add(localId.x).toInt();
        const gy = workgroupId.y.mul(tile).add(localId.y).toInt();
        const ownM = ownIndex(tile, M_SIDE, M_HALO);
        const res = maxRMinG3x3(ldsNbh3(median, ownM, M_SIDE).map((v: any) => vec2(v.r, v.g)));
        const delta = loadTex(i.stat, ivec2(gx, gy)).b;
        const rejection = min(max(float(1).sub(max(res.x, 0).div(delta)), 0), 1);
        If(gx.lessThan(dimX).and(gy.lessThan(dimY)), () => {
            textureStore(out, ivec2(gx, gy), vec4(res.x, res.y, rejection, 1));
        });
    })().computeKernel([tile, tile, 1]);
}

export interface TileMoireFinalInputs {
    luma: any;
    reprojMoire: any;
    maxTex: any;
    blur: any;
    c2: any;
    decimateMask: any;
    dilateAux: any;
}

export interface TileMoireFinalOutputs {
    moireHistory: any;
    moireError: any;
}

/** M7 + M8 + M9 + M10: gradient, dilated TV, final accumulation. */
export function buildTileMoireFinal(
    ctx: TSRCtx,
    i: TileMoireFinalInputs,
    o: TileMoireFinalOutputs,
    tile: number
): any {
    const u = ctx.u;
    const dimX = u.uInputSize.x.toInt();
    const dimY = u.uInputSize.y.toInt();
    const L_HALO = 3;
    const L_SIDE = tile + 2 * L_HALO;
    const G_HALO = 2;
    const G_SIDE = tile + 2 * G_HALO;
    const D_HALO = 1;
    const D_SIDE = tile + 2 * D_HALO;
    const W = u.uInputSize.x;
    const H = u.uInputSize.y;
    const minBlendFinal = 0.05;
    const moireEncodingError = 1 / 127;
    const maxPrevTotalVariationCount = 20;
    const invThreshold = u.uTotalVariationInvThreshold.x;
    return Fn(() => {
        const luma = workgroupArray("vec4", L_SIDE * L_SIDE);
        const grad = workgroupArray("vec4", G_SIDE * G_SIDE);
        const disp = workgroupArray("vec4", D_SIDE * D_SIDE);

        fillTile(luma, tile, L_SIDE, L_HALO, dimX, dimY, (cx: any, cy: any) => {
            const l = texture(i.luma, vec2(cx, cy).add(0.5).div(vec2(W, H))).r;
            return vec4(l.mul(l), 0, 0, 1);
        });
        workgroupBarrier();

        // Gradient over tile+2 (dilate2 needs grad at ±2).
        {
            const slot0 = threadSlot(tile);
            const count = G_SIDE * G_SIDE;
            const steps = Math.max(1, Math.ceil(count / (tile * tile)));
            const originX = workgroupId.x.mul(tile).toInt();
            const originY = workgroupId.y.mul(tile).toInt();
            for (let k = 0; k < steps; k++) {
                const slot = slot0.add(k * tile * tile);
                If(slot.lessThan(uint(count)), () => {
                    const sx = slot.mod(G_SIDE).toInt();
                    const sy = slot.div(G_SIDE).toInt();
                    const cx = min(max(originX.add(sx).sub(G_HALO), int(0)), dimX.sub(1));
                    const cy = min(max(originY.add(sy).sub(G_HALO), int(0)), dimY.sub(1));
                    const lBase = sy.add(1).mul(L_SIDE).add(sx.add(1)).toInt();
                    const lAt = (dx: number, dy: number): any =>
                        luma.element(lBase.add(dy * L_SIDE + dx).toUint()).r;
                    const coord = ivec2(cx, cy);
                    const moire = loadTex(i.reprojMoire, coord).toVar();
                    const inputLuma = lAt(0, 0);
                    const prevFlickeringHistory = gcsToSMCS3(moire.r).r;
                    const maxValue = loadTex(i.maxTex, coord).toVar();
                    const outRejectionClampBlend = maxValue.g;
                    const outRejectionBlendFinal = maxValue.b;

                    const plus: any[] = new Array(9).fill(inputLuma);
                    const plusOffsets: Array<[number, number, number]> = [
                        [1, 0, -1],
                        [3, -1, 0],
                        [5, 1, 0],
                        [7, 0, 1]
                    ];
                    for (const [slotIdx, dx, dy] of plusOffsets) {
                        plus[slotIdx] = lAt(dx, dy);
                    }
                    const clampedPrev = clampPlus3x3(prevFlickeringHistory, plus);
                    const finalPrevFlickering = clampedPrev.add(
                        prevFlickeringHistory.sub(clampedPrev).mul(outRejectionClampBlend)
                    );
                    const finalBlend = max(float(1).sub(outRejectionBlendFinal), minBlendFinal);
                    const finalFlickering = inputLuma
                        .mul(finalBlend)
                        .sub(finalPrevFlickering.mul(finalBlend.sub(1)));
                    const ghosting = inputLuma
                        .mul(minBlendFinal)
                        .sub(prevFlickeringHistory.mul(minBlendFinal - 1));
                    let currentGradient = finalFlickering.sub(ghosting).toVar();

                    const filteredLumaMod = loadTex(i.blur, coord).g.toVar();
                    currentGradient.assign(
                        min(max(currentGradient.mul(1e30), float(-1)), float(1)).mul(
                            max(abs(currentGradient).sub(filteredLumaMod), 0)
                        )
                    );

                    const prevGradient = moire.g.mul(255 / 127).sub(1);
                    const gradientsSameSign = currentGradient.mul(prevGradient).greaterThan(0);
                    const gradientsWithinError = or(
                        abs(currentGradient).lessThan(1 / 127),
                        abs(prevGradient).lessThan(1 / 127)
                    );
                    const isFlicker = select(
                        or(or(gradientsSameSign, gradientsWithinError), u.uCameraCut.greaterThan(0)),
                        float(0),
                        float(1)
                    );
                    const gradientVariation = min(abs(prevGradient), abs(currentGradient)).mul(
                        isFlicker
                    );
                    grad.element(slot).assign(
                        vec4(
                            gradientVariation,
                            isFlicker,
                            currentGradient,
                            smcsToGCS3(finalFlickering)
                        )
                    );
                });
            }
        }
        workgroupBarrier();

        // Max3x3 dilation over tile+1.
        {
            const slot0 = threadSlot(tile);
            const count = D_SIDE * D_SIDE;
            const steps = Math.max(1, Math.ceil(count / (tile * tile)));
            for (let k = 0; k < steps; k++) {
                const slot = slot0.add(k * tile * tile);
                If(slot.lessThan(uint(count)), () => {
                    const sx = slot.mod(D_SIDE).toInt();
                    const sy = slot.div(D_SIDE).toInt();
                    const base = sy.add(D_HALO).mul(G_SIDE).add(sx.add(D_HALO)).toInt();
                    const nbh: any[] = [];
                    for (let dy = -1; dy <= 1; dy++) {
                        for (let dx = -1; dx <= 1; dx++) {
                            const v = grad.element(base.add(dy * G_SIDE + dx).toUint());
                            nbh.push(vec2(v.r, v.g));
                        }
                    }
                    disp.element(slot).assign(
                        vec4(
                            max3x3(nbh.map((v: any) => v.x)),
                            max3x3(nbh.map((v: any) => v.y)),
                            0,
                            1
                        )
                    );
                });
            }
        }
        workgroupBarrier();

        const gx = workgroupId.x.mul(tile).add(localId.x).toInt();
        const gy = workgroupId.y.mul(tile).add(localId.y).toInt();
        const ownD = ownIndex(tile, D_SIDE, D_HALO);
        const ownG = ownIndex(tile, G_SIDE, G_HALO);
        const moire = loadTex(i.reprojMoire, ivec2(gx, gy));
        const prevGradient = moire.g.mul(255 / 127).sub(1);
        let prevTotalVariation = moire.b.mul(float(1).sub(minBlendFinal)).toVar();
        let prevCount = moire.a
            .mul(maxPrevTotalVariationCount)
            .mul(float(1).sub(minBlendFinal)).toVar();

        const bitMask = uint(loadTex(i.decimateMask, ivec2(gx, gy)).r.mul(255).add(0.5));
        const isDisoccluded = bitMask.bitAnd(0x23).notEqual(0);
        const isStatic = float(1).sub(loadTex(i.dilateAux, ivec2(gx, gy)).b);
        prevTotalVariation.assign(prevTotalVariation.mul(isStatic));
        prevCount.assign(prevCount.mul(isStatic));

        const g = ldsAt(grad, ownG, G_SIDE, 0, 0);
        const isFlicker = g.g;
        const currentGradient = g.b;
        const dispNbh = ldsNbh3(disp, ownD, D_SIDE);
        const dil = max3x3(dispNbh.map((v: any) => v.r));
        const dilCount = max3x3(dispNbh.map((v: any) => v.g));

        const prevBlendedGradient = prevGradient.mul(minBlendFinal - 1).mul(isFlicker.sub(1));
        let newGradient = prevBlendedGradient.add(currentGradient).toVar();
        let newTotalVariation = prevTotalVariation.add(dil).toVar();
        let newCount = prevCount.add(dilCount).toVar();
        newGradient.assign(select(isDisoccluded, float(0), newGradient));
        newTotalVariation.assign(select(isDisoccluded, float(0), newTotalVariation));
        newCount.assign(select(isDisoccluded, float(0), newCount));

        const quantizedCount = newCount
            .mul(255 / maxPrevTotalVariationCount)
            .floor()
            .mul(maxPrevTotalVariationCount / 255);
        newTotalVariation = newTotalVariation.mul(quantizedCount).mul(safeRcp(newCount));

        const countFadeIn = min(max(newCount.mul(invThreshold).sub(0.5), 0), 1);
        let moireError = abs(newTotalVariation.mul(safeRcp(newCount)))
            .add(newCount.mul(moireEncodingError))
            .mul(countFadeIn);

        const finalFlickeringGCS = g.a;
        const inputLumaMod = loadTex(i.c2, ivec2(gx, gy)).g.toVar();
        moireError = min(max(moireError.mul(isStatic).sub(inputLumaMod), 0), 1);

        If(gx.lessThan(dimX).and(gy.lessThan(dimY)), () => {
            const coord = ivec2(gx, gy);
            textureStore(o.moireError, coord, vec4(moireError, 0, 0, 1));
            textureStore(
                o.moireHistory,
                coord,
                vec4(
                    finalFlickeringGCS,
                    newGradient.mul(127 / 255).add(127 / 255),
                    newTotalVariation,
                    quantizedCount.div(maxPrevTotalVariationCount)
                )
            );
        });
    })().computeKernel([tile, tile, 1]);
}



// ---------------------------------------------------------------------------
// Chain A tail: rejection + per-pixel resurrection-worth flag (UE's tile vote)
// ---------------------------------------------------------------------------

export interface TileFinalAInputs {
    energyA: any;
    deltaA: any;
    exInput: any;
    exHistory: any;
    exResHistory: any;
    decimateMask: any;
}

export interface TileFinalAOutputs {
    rejA: any;
    flag: any;
}

/**
 * Chain A's Median3x3 → MaxRGBMinA → rejection, plus the per-pixel part of
 * UE's `IsWorthMeasuringRejectionOfResurrectedFrame`:
 *
 *   bIsResurrectionCloser = IsResurrectedFrameCloserThanPreviousFrame(...)
 *   bWorth = bIsResurrectionCloser && RejectionBlendFinal < 0.5
 *
 * The tile-level AnyThread is done by the chain-B kernels (workgroupAnyFlag),
 * exactly like UE decides once per tile and then computes the whole tile.
 */
export function buildTileFinalA(
    ctx: TSRCtx,
    i: TileFinalAInputs,
    o: TileFinalAOutputs,
    resurrection: boolean,
    tile: number
): any {
    const u = ctx.u;
    const dimX = u.uInputSize.x.toInt();
    const dimY = u.uInputSize.y.toInt();
    const W = u.uInputSize.x;
    const H = u.uInputSize.y;
    const E_HALO = 2;
    const E_SIDE = tile + 4;
    const M_HALO = 1;
    const M_SIDE = tile + 2;
    return Fn(() => {
        const wg = (n: number): any => workgroupArray("vec4", n);
        const energyA = wg(E_SIDE * E_SIDE);
        const medianA = wg(M_SIDE * M_SIDE);
        const load = (tex: any) => (cx: any, cy: any) => loadTex(tex, ivec2(cx, cy));
        fillTile(energyA, tile, E_SIDE, E_HALO, dimX, dimY, load(i.energyA));
        workgroupBarrier();
        {
            const slot0 = threadSlot(tile);
            const count = M_SIDE * M_SIDE;
            const steps = Math.max(1, Math.ceil(count / (tile * tile)));
            for (let k = 0; k < steps; k++) {
                const slot = slot0.add(k * tile * tile);
                If(slot.lessThan(uint(count)), () => {
                    const sx = slot.mod(M_SIDE).toInt();
                    const sy = slot.div(M_SIDE).toInt();
                    const base = sy.add(M_HALO).mul(E_SIDE).add(sx.add(M_HALO)).toInt();
                    const nbh: any[] = [];
                    for (let dy = -1; dy <= 1; dy++) {
                        for (let dx = -1; dx <= 1; dx++) {
                            nbh.push(energyA.element(base.add(dy * E_SIDE + dx).toUint()));
                        }
                    }
                    medianA.element(slot).assign(median3x3(nbh));
                });
            }
        }
        workgroupBarrier();

        const gx = workgroupId.x.mul(tile).add(localId.x).toInt();
        const gy = workgroupId.y.mul(tile).add(localId.y).toInt();
        const coord = ivec2(gx, gy);
        const ownM = ownIndex(tile, M_SIDE, M_HALO);
        const clampA = maxRGBMinA3x3(ldsNbh3(medianA, ownM, M_SIDE));
        const dA = loadTex(i.deltaA, coord).rgb;
        const factorA = min(max(float(1).sub(clampA.rgb.div(dA)), 0), 1);
        const rejA = min(min(factorA.x, factorA.y), factorA.z);

        // IsResurrectedFrameCloserThanPreviousFrame (RejectShading.usf:263-282)
        const decimate = loadTex(i.decimateMask, coord);
        const bitMask = uint(decimate.r.mul(255).add(0.5));
        const isResurrectionOffScreen = bitMask.bitAnd(0x30).notEqual(0);
        const closerSum = float(0).toVar();
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                const p = ivec2(
                    min(max(gx.add(dx), 0), W.sub(1)),
                    min(max(gy.add(dy), 0), H.sub(1))
                );
                const inp = loadTex(i.exInput, p).rgb.toVar();
                const hist = loadTex(i.exHistory, p).rgb.toVar();
                const resH = loadTex(i.exResHistory, p).rgb.toVar();
                const diff = abs(inp.sub(hist)).sub(abs(inp.sub(resH)));
                const total = diff.x.add(diff.y).add(diff.z);
                closerSum.assign(closerSum.add(min(max(total.sub(0.05 * 3 * 9).mul(1e30), 0), 1)));
            }
        }
        const bResurrectionIsCloser = closerSum
            .greaterThan(4)
            .and(isResurrectionOffScreen.not())
            .and(u.uSupportsResurrection.greaterThan(0))
            .and(u.uCameraCut.lessThan(0.5));
        // UE: bPrevIsNotGoodEnough = RejectionBlendFinal < 0.5
        const bWorth = bResurrectionIsCloser.and(rejA.lessThan(0.5));
        const inBounds = gx.lessThan(dimX).and(gy.lessThan(dimY));

        // flag.g carries IsResurrectedFrameCloserThanPreviousFrame for the
        // Guide pass (UE computes it once inside RejectShading; our split would
        // otherwise repeat the same 27 texture taps there).
        const bCloser = closerSum
            .greaterThan(4)
            .and(isResurrectionOffScreen.not())
            .and(u.uSupportsResurrection.greaterThan(0))
            .and(u.uCameraCut.lessThan(0.5));
        If(inBounds, () => {
            textureStore(o.rejA, coord, vec4(rejA, clampA.a, 0, 1));
            textureStore(
                o.flag,
                coord,
                vec4(select(bWorth, float(1), float(0)), select(bCloser, float(1), float(0)), 0, 1)
            );
        });
        void resurrection;
    })().computeKernel([tile, tile, 1]);
}

// ---------------------------------------------------------------------------
// Chain B tail: measured only when the tile voted for it (UE semantics)
// ---------------------------------------------------------------------------

export interface TileFinalBInputs {
    energyB: any;
    deltaB: any;
    rejA: any;
    flag: any;
}

export interface TileFinalBOutputs {
    rejB: any;
}

/**
 * Chain B's rejection.  The whole tile is skipped unless any pixel voted for
 * it (`workgroupAnyFlag` = UE's `AnyThread`), and skipped pixels copy chain
 * A's rejection, which is exactly what UE leaves in place when
 * `bComputeResurrection` is false.
 */
export function buildTileFinalB(
    ctx: TSRCtx,
    i: TileFinalBInputs,
    o: TileFinalBOutputs,
    tile: number
): any {
    const u = ctx.u;
    const dimX = u.uInputSize.x.toInt();
    const dimY = u.uInputSize.y.toInt();
    const E_HALO = 2;
    const E_SIDE = tile + 4;
    const M_HALO = 1;
    const M_SIDE = tile + 2;
    return Fn(() => {
        const gx = workgroupId.x.mul(tile).add(localId.x).toInt();
        const gy = workgroupId.y.mul(tile).add(localId.y).toInt();
        const anyNeed = workgroupAnyFlag(i.flag, gx, gy);

        const wg = (n: number): any => workgroupArray("vec4", n);
        const energyB = wg(E_SIDE * E_SIDE);
        const medianB = wg(M_SIDE * M_SIDE);
        const load = (tex: any) => (cx: any, cy: any) => loadTex(tex, ivec2(cx, cy));
        // The whole tile skips chain B when no pixel voted for it; the fill is
        // part of the skipped work (UE does not measure the resurrected frame
        // at all in that case).
        If(anyNeed, () => {
            fillTile(energyB, tile, E_SIDE, E_HALO, dimX, dimY, load(i.energyB));
        });
        workgroupBarrier();
        If(anyNeed, () => {
            const slot0 = threadSlot(tile);
            const count = M_SIDE * M_SIDE;
            const steps = Math.max(1, Math.ceil(count / (tile * tile)));
            for (let k = 0; k < steps; k++) {
                const slot = slot0.add(k * tile * tile);
                If(slot.lessThan(uint(count)), () => {
                    const sx = slot.mod(M_SIDE).toInt();
                    const sy = slot.div(M_SIDE).toInt();
                    const base = sy.add(M_HALO).mul(E_SIDE).add(sx.add(M_HALO)).toInt();
                    const nbh: any[] = [];
                    for (let dy = -1; dy <= 1; dy++) {
                        for (let dx = -1; dx <= 1; dx++) {
                            nbh.push(energyB.element(base.add(dy * E_SIDE + dx).toUint()));
                        }
                    }
                    medianB.element(slot).assign(median3x3(nbh));
                });
            }
        });
        workgroupBarrier();

        const coord = ivec2(gx, gy);
        const ownM = ownIndex(tile, M_SIDE, M_HALO);
        const rejASample = loadTex(i.rejA, coord);
        const rejOut = rejASample.r.toVar();
        const clampOut = rejASample.g.toVar();
        If(anyNeed, () => {
            const clampB = maxRGBMinA3x3(ldsNbh3(medianB, ownM, M_SIDE));
            const dB = loadTex(i.deltaB, coord).rgb;
            const factorB = min(max(float(1).sub(clampB.rgb.div(dB)), 0), 1);
            rejOut.assign(min(min(factorB.x, factorB.y), factorB.z));
            clampOut.assign(clampB.a);
        });
        If(gx.lessThan(dimX).and(gy.lessThan(dimY)), () => {
            textureStore(o.rejB, coord, vec4(rejOut, clampOut, 0, 1));
        });
    })().computeKernel([tile, tile, 1]);
}
