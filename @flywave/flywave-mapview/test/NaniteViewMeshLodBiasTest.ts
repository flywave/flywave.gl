/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import { NaniteRenderer } from "../src/composing/nanite/NaniteRenderer";
import {
    NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS,
    resolveMaxPixelsPerEdgeMultiplier
} from "../src/composing/nanite/NaniteViewMeshLodBias";

/**
 * The Nanite cut's error target is in scene-pass pixels (UE
 * `r.Nanite.MaxPixelsPerEdge`), so a temporally upsampled primary view must
 * narrow it by `1 / LODScaleFactor` (UE `r.Nanite.ViewMeshLODBias`,
 * DeferredShadingRenderer.cpp:1636-1647): TUF = output width / scene-pass width
 * (width, never height), `LODScaleFactor = min(TUF · 2^-Offset, 2^-Min)`.
 * These tests pin the hand-derived values, the exact-1 identities (non-temporal
 * methods, ratio 1, disabled) and the shadow separation (the bias is primary
 * view only; shadows keep their own `2^-r.Shadow.NaniteLODBias`).
 *
 * Sizes other than 2560x1440 / 1280x720 / 1706x960 are arithmetic fixtures for
 * the pure function, not runtime resolutions.
 */

interface Row {
    name: string;
    temporalUpscale: boolean;
    out: [number, number];
    scene: [number, number];
    bias?: Partial<typeof NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS>;
    expected: number;
    /** "exact" uses strictEqual (the identity cases must be bit-exact 1) */
    mode?: "exact";
}

const ROWS: Row[] = [
    // --- identities: exactly 1 ---
    {
        name: "R1 spatial method (no temporal upscale) is 1",
        temporalUpscale: false,
        out: [2560, 1440],
        scene: [1280, 720],
        expected: 1,
        mode: "exact"
    },
    {
        name: "R2 non-temporal at 1.5x is 1",
        temporalUpscale: false,
        out: [2560, 1440],
        scene: [1706, 960],
        expected: 1,
        mode: "exact"
    },
    {
        name: "R3 temporal at ratio 1 is 1",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [2560, 1440],
        expected: 1,
        mode: "exact"
    },
    // --- the compensation itself ---
    {
        name: "R4 temporal at ratio 2 halves the target",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [1280, 720],
        expected: 0.5,
        mode: "exact"
    },
    {
        name: "R5 temporal at the default 1.5x FSR ratio",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [1706, 960],
        expected: 1706 / 2560
    },
    // --- width, never height (UE uses SecondaryViewRectSize().X / ViewRect.Width()) ---
    {
        name: "R6 width ratio, not height ratio (height would give 0.4)",
        temporalUpscale: true,
        out: [2000, 1000],
        scene: [1000, 400],
        expected: 0.5,
        mode: "exact"
    },
    {
        name: "R15 half width, full height still uses width",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [1280, 1440],
        expected: 0.5,
        mode: "exact"
    },
    // --- offset: LODScaleFactor = TUF · 2^-Offset ---
    {
        name: "R7 offset 1 cancels a 2x upscale",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [1280, 720],
        bias: { offset: 1 },
        expected: 1,
        mode: "exact"
    },
    {
        name: "R8 offset 0.5 gives 2^-0.5",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [1280, 720],
        bias: { offset: 0.5 },
        expected: Math.SQRT1_2
    },
    {
        name: "R9 offset 3 makes the target coarser than base (factor 0.25)",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [1280, 720],
        bias: { offset: 3 },
        expected: 4,
        mode: "exact"
    },
    {
        name: "R10 offset -3 clamps at the Min bound (factor 16 -> 4)",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [1280, 720],
        bias: { offset: -3 },
        expected: 0.25,
        mode: "exact"
    },
    {
        name: "R18 offset -1 lands exactly on the Min bound (factor 4)",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [1280, 720],
        bias: { offset: -1 },
        expected: 0.25,
        mode: "exact"
    },
    // --- min: upper bound on the factor, applied AFTER the offset ---
    {
        name: "R11 ratio 8 clamps at factor 4 (Min -2)",
        temporalUpscale: true,
        out: [4096, 2304],
        scene: [512, 288],
        expected: 0.25,
        mode: "exact"
    },
    {
        name: "R13 min 0 disables the compensation entirely (factor <= 1)",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [1280, 720],
        bias: { min: 0 },
        expected: 1,
        mode: "exact"
    },
    // --- enable ---
    // enable=false must be exactly 1 — with the DEFAULT offset (an offset:1 row here
    // would multiply out to exactly 1 at ratio 2 and hide an ignored `enable`).
    {
        name: "R12 disabled is exactly 1 (default offset)",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [1280, 720],
        bias: { enable: false },
        expected: 1,
        mode: "exact"
    },
    // --- rendering above the output grid (UE: coarser target, factor < 1) ---
    {
        name: "R14 output smaller than scene pass widens the target",
        temporalUpscale: true,
        out: [1280, 720],
        scene: [1600, 900],
        expected: 1.25
    },
    // --- degenerate grids stay total (UE would divide by zero) ---
    {
        name: "R16a zero-width output is 1",
        temporalUpscale: true,
        out: [0, 0],
        scene: [1280, 720],
        expected: 1,
        mode: "exact"
    },
    {
        name: "R16b NaN output is 1",
        temporalUpscale: true,
        out: [Number.NaN, 1440],
        scene: [1280, 720],
        expected: 1,
        mode: "exact"
    },
    {
        name: "R16c zero-width scene pass is 1 (UE: TUF = 1)",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [0, 0],
        expected: 1,
        mode: "exact"
    },
    {
        name: "R16d NaN scene pass is 1",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [Number.NaN, Number.NaN],
        expected: 1,
        mode: "exact"
    },
    // --- non-finite bias values keep the UE defaults ---
    {
        name: "R17a NaN offset behaves as 0",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [1280, 720],
        bias: { offset: Number.NaN },
        expected: 0.5,
        mode: "exact"
    },
    {
        name: "R17b NaN min behaves as -2",
        temporalUpscale: true,
        out: [2560, 1440],
        scene: [1280, 720],
        bias: { min: Number.NaN },
        expected: 0.5,
        mode: "exact"
    }
];

describe("NaniteViewMeshLodBias (UE r.Nanite.ViewMeshLODBias, DeferredShadingRenderer.cpp:1636-1647)", () => {
    describe("table", () => {
        for (const row of ROWS) {
            it(row.name, () => {
                const bias = { ...NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS, ...row.bias };
                const got = resolveMaxPixelsPerEdgeMultiplier(
                    row.temporalUpscale,
                    { width: row.out[0], height: row.out[1] },
                    { width: row.scene[0], height: row.scene[1] },
                    bias
                );
                if (row.mode === "exact") {
                    assert.strictEqual(got, row.expected);
                } else {
                    assert.closeTo(got, row.expected, 1e-12);
                }
            });
        }

        it("defaults are the UE console variable defaults", () => {
            assert.deepEqual(NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS, {
                enable: true,
                offset: 0,
                min: -2
            });
        });
    });

    describe("primary/shadow separation (the bias never reaches shadow views)", () => {
        it("main view target is narrowed; shadow target keeps the base", () => {
            const renderer = new NaniteRenderer();
            renderer.errorTargetPx = 2.5;
            renderer.shadowLodBias = 1;
            const internals = renderer as unknown as {
                m_mainViewMppe: number;
                mainViewErrorTargetPx(): number;
                shadowErrorTargetPx(): number;
            };
            internals.m_mainViewMppe = 0.5;
            assert.strictEqual(internals.mainViewErrorTargetPx(), 1.25);
            // Shadows have no secondary rect in UE either: their LOD scale is
            // 2^-r.Shadow.NaniteLODBias only (ShadowSceneRenderer.cpp:142-145).
            assert.strictEqual(internals.shadowErrorTargetPx(), 5);
        });
    });
});
