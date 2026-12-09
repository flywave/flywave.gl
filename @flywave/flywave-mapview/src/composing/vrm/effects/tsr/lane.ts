// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

/**
 * UE 5.8.4 lane-vector primitives — direct port of `LaneVectorization.ush` and
 * the 3x3 operators of `TSRConvolutionNetwork.ush` onto WebGPU subgroups.
 *
 * Layout is UE's fp16 path (`TSRConvolutionNetworkPass.ush`, DIM_WAVE_SIZE 32,
 * CONFIG_COMPILE_FP16):
 *
 *   LANE_STRIDE_X = 1, LANE_STRIDE_Y = 4, LANE_COUNT_X = 32,
 *   WAVE_COUNT_Y = GROUP_TILE_SIZE / LANE_STRIDE_Y = 8
 *
 * so a workgroup is 32 x 8 = 256 invocations over a 32 x 32 pixel tile, each
 * lane owning a 1 x 4 column.  `LDS_SIZE = 2 * LANE_STRIDE_X * LANE_COUNT_X *
 * WAVE_COUNT_Y` = 512 slots, and `Write1x3CenterToLDS` writes only the first
 * and last element of every lane; elements 1 and 2 take their vertical
 * neighbours from registers:
 *
 *   slot [tid]           = element 0
 *   slot [tid + THREADS] = element 3
 *   north of element 0   = previous band's element 3 (slot +THREADS)
 *   south of element 3   = next band's element 0     (slot 0)
 *
 * A lane field is three `vec4` rows (r, g, b), one component per element —
 * UE's `TLaneVector2D<tsr_half, 3, 1, 4>` register row.  One exchange packs the
 * RGB of elements 0 and 3 into the two LDS slots, so a single barrier pair
 * serves all three channels.
 *
 * Platform differences (documented, not structural):
 *  - three r187 exposes no `half` scalar, so register rows are f32; the layout,
 *    thread count and LDS slot count are UE's.
 *  - UE's optional `LDS_DESPILL` (fp16 VGPR-spill workaround) is not ported:
 *    it is a register-pressure workaround, not part of the math.
 */

import {
    bitcast,
    float,
    localId,
    max,
    ivec2,
    min,
    subgroupShuffle,
    uint,
    vec4,
    workgroupArray,
    workgroupBarrier
} from "three/tsl";

// ---------------------------------------------------------------------------
// Layout constants (TSRConvolutionNetworkPass.ush, fp16 branch)
// ---------------------------------------------------------------------------

export const GROUP_TILE = 32;
export const LANE_STRIDE_X = 1;
export const LANE_STRIDE_Y = 4;
export const LANE_COUNT_X = 32;
export const WAVE_COUNT_Y = GROUP_TILE / LANE_STRIDE_Y; // 8
export const THREADS = LANE_COUNT_X * WAVE_COUNT_Y; // 256
export const SIMD_SIZE = LANE_STRIDE_X * LANE_STRIDE_Y; // 4
export const LDS_SLOTS = 2 * THREADS; // 512
/** Dependency radius of the fused chain (energy radius 4 + median + clamp). */
export const TILE_OVERSCAN = 6;
export const VALID_TILE = GROUP_TILE - 2 * TILE_OVERSCAN; // 20
export const LANE_GROUP: [number, number, number] = [LANE_COUNT_X, WAVE_COUNT_Y, 1];

export const laneExchangeBuffer = (): any => workgroupArray("vec4", LDS_SLOTS);

/** Horizontal (lane) exchange buffer: 6 rows (lo/hi x rgb) of 256 slots. */
export const laneHorizontalBuffer = (): any => workgroupArray("vec4", 6 * THREADS);

/**
 * MinMax3x3 with the horizontal pass through LDS instead of 4 scalar
 * subgroup shuffles per expanded row.  TSL has no vector subgroupShuffle, so
 * one `expandRow` costs 8 scalar shuffles; the same neighbour rows cost one
 * LDS store + two loads.  Layout: slot = channel * 2 * THREADS + sel *
 * THREADS + tid, sel 0 = vertical min, 1 = vertical max.
 */
export const minMaxFromLds = (bufH: any, t: Tri3, v: Row3, lane: any, tid: any): { min: Row3; max: Row3 } => {
    const lo = mapRow((n, c, s) => min3(n, c, s))(t, v, lane);
    const hi = mapRow((n, c, s) => max3(n, c, s))(t, v, lane);
    const lanePrev = lane.sub(uint(1)).bitAnd(uint(31));
    const laneNext = lane.add(uint(1)).bitAnd(uint(31));
    const base = tid.sub(lane);
    const prevTid = base.add(lanePrev);
    const nextTid = base.add(laneNext);
    workgroupBarrier();
    bufH.element(tid).assign(lo.r);
    bufH.element(tid.add(THREADS)).assign(hi.r);
    bufH.element(tid.add(2 * THREADS)).assign(lo.g);
    bufH.element(tid.add(3 * THREADS)).assign(hi.g);
    bufH.element(tid.add(4 * THREADS)).assign(lo.b);
    bufH.element(tid.add(5 * THREADS)).assign(hi.b);
    workgroupBarrier();
    const rd = (n: number, idx: any): any => bufH.element(idx.add(n * THREADS)).toVar();
    return {
        min: {
            r: min3(rd(0, prevTid), rd(0, tid), rd(0, nextTid)),
            g: min3(rd(2, prevTid), rd(2, tid), rd(2, nextTid)),
            b: min3(rd(4, prevTid), rd(4, tid), rd(4, nextTid))
        },
        max: {
            r: max3(rd(1, prevTid), rd(1, tid), rd(1, nextTid)),
            g: max3(rd(3, prevTid), rd(3, tid), rd(3, nextTid)),
            b: max3(rd(5, prevTid), rd(5, tid), rd(5, nextTid))
        }
    };
};

export const threadIndex = (): any => localId.y.mul(LANE_COUNT_X).add(localId.x).toInt();
export const laneIndex = (): any => localId.x;

/** RGB row of a lane: one `vec4` per channel, one component per element. */
export interface Row3 {
    r: any;
    g: any;
    b: any;
}

/** Scalar field of a lane (4 elements). */
export type Row1 = any;

/** Pixel coordinate of element `e` (0..3) of the own lane block. */
export const elementPixel = (e: number): { x: any; y: any } => ({
    x: workgroupId.x.mul(VALID_TILE).add(localId.x).toInt(),
    y: workgroupId.y
        .mul(VALID_TILE)
        .add(localId.y.mul(LANE_STRIDE_Y))
        .add(e)
        .toInt()
});

// ---------------------------------------------------------------------------
// Wave shuffle (TSL types subgroupShuffle by the shorter of (value, id), so
// float payloads are shuffled as raw bits)
// ---------------------------------------------------------------------------

const shfl = (v: any, lane: any): any =>
    bitcast(subgroupShuffle(bitcast(v, "uint"), lane), "float");

const shuffleVec4 = (v: any, lane: any): any =>
    vec4(shfl(v.x, lane), shfl(v.y, lane), shfl(v.z, lane), shfl(v.w, lane));

const laneW = (lane: any): any => lane.sub(uint(1)).bitAnd(uint(31));
const laneE = (lane: any): any => lane.add(uint(1)).bitAnd(uint(31));

/** West / centre / east of a 4-element row (wave shuffle by one lane). */
export const expandRow = (v: any, lane: any): any[] => [
    // Materialised: TSL re-emits an expression at every use site, so without
    // `.toVar()` the same row is re-shuffled once per consumer (measured:
    // 672 subgroupShuffle per thread instead of ~120 in the StatA kernel).
    shuffleVec4(v, laneW(lane)).toVar(),
    v,
    shuffleVec4(v, laneE(lane)).toVar()
];

// ---------------------------------------------------------------------------
// 1x3 vertical exchange (AccessNeighborTexels1x3)
// ---------------------------------------------------------------------------

export interface Tri3 {
    /** North row per channel: element 0 from LDS, elements 1..3 in registers. */
    n: Row3;
    /** South row per channel: element 3 from LDS, elements 0..2 in registers. */
    s: Row3;
}

/**
 * Writes elements 0 and 3 of the lane to LDS (`Write1x3CenterToLDS`) and reads
 * the previous/next band's edge elements.  One barrier pair covers all three
 * channels because the slots carry RGB together; the LDS reads are
 * materialised with `.toVar()` because `element()` nodes are lazy and the next
 * exchange reuses the same buffer (aliasing otherwise).
 */
export const exchangeVertical = (buf: any, v: Row3, tid: any): Tri3 => {
    workgroupBarrier();
    buf.element(tid).assign(vec4(v.r.x, v.g.x, v.b.x, 0));
    buf.element(tid.add(THREADS)).assign(vec4(v.r.w, v.g.w, v.b.w, 0));
    workgroupBarrier();
    const prev = tid.sub(LANE_COUNT_X).add(THREADS).mod(THREADS);
    const next = tid.add(LANE_COUNT_X).mod(THREADS);
    const northEdge = buf.element(prev.add(THREADS)).toVar();
    const southEdge = buf.element(next).toVar();
    return {
        n: {
            r: vec4(northEdge.x, v.r.x, v.r.y, v.r.z).toVar(),
            g: vec4(northEdge.y, v.g.x, v.g.y, v.g.z).toVar(),
            b: vec4(northEdge.z, v.b.x, v.b.y, v.b.z).toVar()
        },
        s: {
            r: vec4(v.r.y, v.r.z, v.r.w, southEdge.x).toVar(),
            g: vec4(v.g.y, v.g.z, v.g.w, southEdge.y).toVar(),
            b: vec4(v.b.y, v.b.z, v.b.w, southEdge.z).toVar()
        }
    };
};

// ---------------------------------------------------------------------------
// 3x3 operators (TSRConvolutionNetwork.ush), per channel
// ---------------------------------------------------------------------------

const min3 = (a: any, b: any, c: any): any => min(min(a, b), c);
const max3 = (a: any, b: any, c: any): any => max(max(a, b), c);
const med3 = (a: any, b: any, c: any): any => min(max(min(a, b), c), max(a, b));

const horz = (v: any, lane: any, wl: number, wc: number, wr: number): any => {
    const h = expandRow(v, lane);
    return h[0].mul(wl).add(h[1].mul(wc)).add(h[2].mul(wr));
};

/** Scalar (single-channel) 4-element row exchange; the other channels are 0. */
export const exchangeScalar = (buf: any, v: any, tid: any): Tri3 => {
    workgroupBarrier();
    buf.element(tid).assign(vec4(v.x, 0, 0, 0));
    buf.element(tid.add(THREADS)).assign(vec4(v.w, 0, 0, 0));
    workgroupBarrier();
    const prev = tid.sub(LANE_COUNT_X).add(THREADS).mod(THREADS);
    const next = tid.add(LANE_COUNT_X).mod(THREADS);
    const northEdge = buf.element(prev.add(THREADS)).toVar();
    const southEdge = buf.element(next).toVar();
    const zero = vec4(0, 0, 0, 0);
    return {
        n: { r: vec4(northEdge.x, v.x, v.y, v.z).toVar(), g: zero, b: zero },
        s: { r: vec4(v.y, v.z, v.w, southEdge.x).toVar(), g: zero, b: zero }
    };
};

const mapRow =
    (fn: (n: any, c: any, s: any, lane: any) => any) =>
    (t: Tri3, v: Row3, lane: any): Row3 => ({
        r: fn(t.n.r, v.r, t.s.r, lane),
        g: fn(t.n.g, v.g, t.s.g, lane),
        b: fn(t.n.b, v.b, t.s.b, lane)
    });

/** Blur3x3 = WeightedAvg3x3((0.25, 0.5, 0.25)^2), UE's separable form. */
export const blurFrom = mapRow((n, c, s, lane) =>
    horz(n.mul(0.25).add(c.mul(0.5)).add(s.mul(0.25)), lane, 0.25, 0.5, 0.25)
);

/** TotalVariation3x3 = 1.125*C - 0.125*sum9 through the vertical sum. */
export const tvFrom = mapRow((n, c, s, lane) =>
    c.mul(1.125).sub(horz(n.add(c).add(s), lane, 1, 1, 1).mul(0.125))
);

/** MinMax3x3 (Min / Max sinks), separable. */
export const minMaxFrom = (t: Tri3, v: Row3, lane: any): { min: Row3; max: Row3 } => {
    const lo = mapRow((n, c, s) => min3(n, c, s))(t, v, lane);
    const hi = mapRow((n, c, s) => max3(n, c, s))(t, v, lane);
    return {
        min: {
            r: min3(...expandRow(lo.r, lane)),
            g: min3(...expandRow(lo.g, lane)),
            b: min3(...expandRow(lo.b, lane))
        },
        max: {
            r: max3(...expandRow(hi.r, lane)),
            g: max3(...expandRow(hi.g, lane)),
            b: max3(...expandRow(hi.b, lane))
        }
    };
};

/**
 * Median3x3 — exact port of `TSRConvolutionNetwork.ush:1036-1071`: vertical
 * LMH per column, then max-of-lows / median-of-medians / min-of-highs across
 * the columns, then the median of the three.  The horizontal pass is a wave
 * shuffle of the three vertical layers.
 */
export const medianFrom = mapRow((n, c, s, lane) => {
    const l = expandRow(min3(n, c, s), lane);
    const m = expandRow(med3(n, c, s), lane);
    const h = expandRow(max3(n, c, s), lane);
    return med3(max3(l[0], l[1], l[2]), med3(m[0], m[1], m[2]), min3(h[0], h[1], h[2]));
});

/** MaxRGBMinA3x3 sink for a scalar alpha row (the RGB side is cross-channel). */
export const maxOf = (t: Tri3, v: Row3, lane: any): Row3 => {
    const hi = mapRow((n, c, s) => max3(n, c, s))(t, v, lane);
    return {
        r: max3(...expandRow(hi.r, lane)),
        g: max3(...expandRow(hi.g, lane)),
        b: max3(...expandRow(hi.b, lane))
    };
};

export const minOf = (t: Tri3, v: Row3, lane: any): Row3 => {
    const lo = mapRow((n, c, s) => min3(n, c, s))(t, v, lane);
    return {
        r: min3(...expandRow(lo.r, lane)),
        g: min3(...expandRow(lo.g, lane)),
        b: min3(...expandRow(lo.b, lane))
    };
};

/** Min3x3 / Max3x3 of a scalar row. */
export const minOfScalar = (t: Tri3, v: any, lane: any): any => {
    const lo = expandRow(min3(t.n.r, v, t.s.r), lane);
    return min3(lo[0], lo[1], lo[2]);
};

export const maxOfScalar = (t: Tri3, v: any, lane: any): any => {
    const hi = expandRow(max3(t.n.r, v, t.s.r), lane);
    return max3(hi[0], hi[1], hi[2]);
};

/** Scalar (single-channel) variants of the same sinks, used by the moire path
 *  and by the energy alpha channel. */
export const blurScalar = (t: Tri3, v: any, lane: any): any =>
    horz(t.n.r.mul(0.25).add(v.mul(0.5)).add(t.s.r.mul(0.25)), lane, 0.25, 0.5, 0.25);

export const tvScalar = (t: Tri3, v: any, lane: any): any =>
    v.mul(1.125).sub(horz(t.n.r.add(v).add(t.s.r), lane, 1, 1, 1).mul(0.125));

export const minMaxScalar = (t: Tri3, v: any, lane: any): { min: any; max: any } => {
    const lo = expandRow(min3(t.n.r, v, t.s.r), lane);
    const hi = expandRow(max3(t.n.r, v, t.s.r), lane);
    return { min: min3(lo[0], lo[1], lo[2]), max: max3(hi[0], hi[1], hi[2]) };
};

export const medianScalar = (t: Tri3, v: any, lane: any): any => {
    const l = expandRow(min3(t.n.r, v, t.s.r), lane);
    const m = expandRow(med3(t.n.r, v, t.s.r), lane);
    const h = expandRow(max3(t.n.r, v, t.s.r), lane);
    return med3(max3(l[0], l[1], l[2]), med3(m[0], m[1], m[2]), min3(h[0], h[1], h[2]));
};

/** Loads 4 consecutive rows of a scalar texture into one `vec4`. */
export const loadScalarRow = (tex: any, x: any, y0: any): any =>
    vec4(
        tex.load(ivec2(x, y0)),
        tex.load(ivec2(x, y0.add(1))),
        tex.load(ivec2(x, y0.add(2))),
        tex.load(ivec2(x, y0.add(3)))
    );
