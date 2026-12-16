/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    classifyFsrResolutionChange,
    type IFsrResolutionSize
} from "../src/composing/vrm/effects/fsr/FsrTemporalUpscaleNode";

/**
 * Guards the FSR node's dynamic-resolution contract: a change of the SCENE
 * PASS size (what the UE heuristic in `DynamicResolution.ts` produces every
 * few frames) must only move the core's render size — never a reconfigure.
 *
 * The distinction is not cosmetic. `configure()` reallocates every internal
 * texture, resets the temporal history, rebuilds the jitter sequence and
 * changes its phase count; doing that on every resolution step was the
 * "breathing" pulse on thin geometry (fences, rails, ballast) whenever the
 * heuristic moved. Reconfiguring on a display-size change is required —
 * nothing transforms across an output resize.
 *
 * Mutation check: returning "display" for a render-only change (the old
 * behaviour) fails `render-only changes never reconfigure`; returning "none"
 * for a display change fails the display cases.
 */

const size = (overrides: Partial<IFsrResolutionSize> = {}): IFsrResolutionSize => ({
    displayWidth: 1600,
    displayHeight: 857,
    renderWidth: 1066,
    renderHeight: 571,
    ...overrides
});

describe("FsrResolutionChange", () => {
    it("classifies the first configuration as a display change", () => {
        assert.equal(classifyFsrResolutionChange(null, size()), "display");
    });

    it("classifies identical sizes as no change", () => {
        assert.equal(classifyFsrResolutionChange(size(), size()), "none");
    });

    it("render-only changes never reconfigure", () => {
        // Dynamic resolution step: display stays, the scene pass moves.
        for (const [w, h] of [
            [1600, 857],
            [1305, 815],
            [800, 428],
            [1200, 642]
        ]) {
            assert.equal(
                classifyFsrResolutionChange(size(), size({ renderWidth: w, renderHeight: h })),
                "render",
                `render ${w}x${h} must be a render-only change`
            );
        }
    });

    it("a render-only change that moves a single axis is still render-only", () => {
        assert.equal(
            classifyFsrResolutionChange(size(), size({ renderWidth: 1067 })),
            "render"
        );
        assert.equal(
            classifyFsrResolutionChange(size(), size({ renderHeight: 572 })),
            "render"
        );
    });

    it("display changes always reconfigure, whatever the render does", () => {
        // Same render size, new output: history does not transform across it.
        assert.equal(
            classifyFsrResolutionChange(size(), size({ displayWidth: 1920, displayHeight: 1029 })),
            "display"
        );
        // Both moved (a window resize rebuilds the whole pass graph anyway).
        assert.equal(
            classifyFsrResolutionChange(
                size(),
                size({ displayWidth: 800, displayHeight: 428, renderWidth: 800, renderHeight: 428 })
            ),
            "display"
        );
    });

    it("display changes are classified before render changes", () => {
        // A render-only move stays "render" ...
        assert.equal(
            classifyFsrResolutionChange(size(), size({ renderWidth: 1200, renderHeight: 642 })),
            "render"
        );
        // ... while a single-pixel output move alone is already "display".
        assert.equal(
            classifyFsrResolutionChange(size(), size({ displayWidth: 1600, displayHeight: 858 })),
            "display"
        );
    });
});
