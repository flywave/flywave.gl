/* Copyright (C) 2026 flywave.gl contributors */

import { assert } from "chai";

import { MASK_ALPHA_MIP_BIAS, resolveMaskAlphaMip } from "../src/composing/nanite/NaniteSoftwareRaster";

/**
 * The resolve material's masked alpha test samples its mip BELOW the per-pixel
 * color mip (`MASK_ALPHA_MIP_BIAS` levels deeper, clamped to the chain top).
 *
 * Why: the analytic per-pixel mip lands mid-chain (4–8) on distant leaf cards,
 * where the coverage-scaled chain's threshold-crossing texels are half-mixed
 * with the dilated anti-alias edge color — they pass the cutoff and paint the
 * canopy grey-green (measured 33% washed pixels at 950 m on the hlod-volume
 * forest; the pure GLB hardware path shows 5%). Sampling the alpha deeper
 * matches the hardware's effective masked test (7% washed, GLB 5%) without
 * changing the color mip (near-view leaf detail is untouched).
 *
 * Regression guard: the bias is load-bearing — removing it (sampling the alpha
 * at the color mip) reproduces the washed lace; a bias larger than the chain
 * must clamp to `mipMax`, never overflow the mip chain.
 */

interface MipCase {
    /** analytic per-pixel mip of the pixel (its color sample) */
    mip: number;
    /** log2(texelSize) of the base color texture */
    mipMax: number;
    /** expected alpha-test sample mip */
    expected: number;
    /** what the pre-fix code sampled (the color mip itself) */
    beforeFix: number;
}

const CASES: MipCase[] = [
    // near view: a 60 px leaf triangle on a 1024² texture — mip stays shallow,
    // the bias shifts the alpha test only mildly and never past the chain top
    { mip: 0, mipMax: 10, expected: 2, beforeFix: 0 },
    { mip: 2, mipMax: 10, expected: 4, beforeFix: 2 },
    // mid range: the wash zone — the alpha test must sample deeper than the
    // mixed texels the color mip lands on
    { mip: 4, mipMax: 10, expected: 6, beforeFix: 4 },
    { mip: 8, mipMax: 10, expected: 10, beforeFix: 8 },
    // far view: sub-pixel triangles saturate the analytic mip; the clamp keeps
    // the sample inside the chain (no undefined `.level()` beyond the top)
    { mip: 9, mipMax: 10, expected: 10, beforeFix: 9 },
    { mip: 12, mipMax: 10, expected: 10, beforeFix: 12 },
    // small textures: a 64² chain tops out at 6
    { mip: 5, mipMax: 6, expected: 6, beforeFix: 5 },
    { mip: 0, mipMax: 6, expected: 2, beforeFix: 0 },
    // degenerate 1×1 chain: everything clamps to 0
    { mip: 0, mipMax: 0, expected: 0, beforeFix: 0 }
];

describe("resolveMaskAlphaMip (resolve masked alpha test samples deeper than the color mip)", () => {
    it("bias constant stays at the calibrated value", () => {
        // The value was calibrated against the pure-GLB hardware path at the
        // hlod-volume default camera (washed pixels 0.33 → 0.07, GLB 0.05).
        assert.equal(MASK_ALPHA_MIP_BIAS, 2);
    });

    for (const c of CASES) {
        it(`mip ${c.mip}/${c.mipMax} → ${c.expected}`, () => {
            const mip = resolveMaskAlphaMip(c.mip, c.mipMax);
            assert.equal(mip, c.expected);
            // always inside the mip chain
            assert.isAtMost(mip, c.mipMax);
            assert.isAtLeast(mip, 0);
            // the fix's whole point: the alpha sample is never shallower than
            // the color sample the pre-fix code used
            assert.isAtLeast(mip, c.beforeFix);
        });
    }

    it("the bias actually moves the sample away from the color mip", () => {
        // mutation guard: with the bias removed this would equal the color mip
        for (const c of CASES) {
            if (c.mip + MASK_ALPHA_MIP_BIAS <= c.mipMax) {
                assert.notEqual(resolveMaskAlphaMip(c.mip, c.mipMax), c.mip);
            }
        }
    });
});
