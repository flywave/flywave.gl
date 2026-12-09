// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

/** Shared types between the TSR pass builders and the orchestrating node. */

import type { TSRUniforms, TSRTextureSet } from "./uniforms";

/**
 * Stage outputs that later passes consume.  Everything in between stays in
 * workgroup memory inside the tile kernels (`tile.ts`); these are the only
 * intermediates written to VRAM.
 */
export interface TSRStaging {
    // rejection: MeasureRejection input annihilation (both history chains)
    c2iA: any;
    c2hA: any;
    c2iB: any;
    c2hB: any;
    // rejection: clamped history energy / delta, per chain
    energyA: any;
    deltaA: any;
    energyB: any;
    deltaB: any;
    // rejection: OutRejectionBlendFinal + clamp blend, per chain
    rejA: any;
    rejB: any;
    // flickering: moire statistics and final error
    mC2: any;
    mBlur: any;
    mStat: any;
    mMax: any;
    moireError: any;
}

/** Everything a pass builder needs. */
export interface TSRCtx {
    u: TSRUniforms;
    t: TSRTextureSet;
    s: TSRStaging;
    /** Engine switches resolved from the config (not UE cvars). */
    opts: {
        reprojectionField: boolean;
        resurrection: boolean;
        flickering: boolean;
        rejectionAA: number;
        historyUpdateQuality: number;
        historyScreenPercentage: number;
        /** Frame storage ring size (1 when resurrection is off). */
        frameStorageCount: number;
        frameStoragePeriod: number;
        /** Pre-exposure is 1 in this engine. */
        exposureOffsetFactor: number;
        /** RGBA16F history colour error (per channel). */
        historyQuantizationErrorX: number;
        historyQuantizationErrorY: number;
        historyQuantizationErrorZ: number;
        guideQuantizationErrorX: number;
        guideQuantizationErrorY: number;
        guideQuantizationErrorZ: number;
        sceneColorQuantizationErrorX: number;
        sceneColorQuantizationErrorY: number;
        sceneColorQuantizationErrorZ: number;
    };
    /** Input/history/output sizes in pixels (JS side, dispatch-time). */
    sizes: {
        inW: number;
        inH: number;
        histW: number;
        histH: number;
        outW: number;
        outH: number;
    };
}

/** Group dispatch helper: [ceil(w/8), ceil(h/8), 1]. */
export const dispatch8 = (w: number, h: number): [number, number, number] => [
    Math.max(1, Math.ceil(w / 8)),
    Math.max(1, Math.ceil(h / 8)),
    1
];
