/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import { resolveNaniteViewSize } from "../src/composing/nanite/NaniteViewSize";

/**
 * The Nanite view is the scene pass render target (UE `FPackedView.ViewSizeAndInvSize`):
 * the cut derives its LOD scale from it and the software rasterizer and the resolve address
 * its pixel grid. These tests pin the size resolution to hand-derived values, in particular
 * the FSR case that produced magnified, displaced software-rasterized geometry: a display-sized
 * view over a half-resolution scene pass makes the resolve read only the top-left corner of
 * the visibility buffer.
 */

describe("NaniteViewSize (UE FPackedView.ViewSizeAndInvSize / ViewRect in RasterContextSize)", () => {
    describe("without a scene pass size the view is the drawing buffer", () => {
        it("returns the drawing buffer when the size is omitted", () => {
            assert.deepEqual(resolveNaniteViewSize(2560, 1440), { width: 2560, height: 1440 });
        });

        it("returns the drawing buffer when the size is null", () => {
            assert.deepEqual(resolveNaniteViewSize(1920, 1080, null), {
                width: 1920,
                height: 1080
            });
        });

        it("floors fractional drawing buffers and never returns an empty view", () => {
            assert.deepEqual(resolveNaniteViewSize(1600.5, 900.25), { width: 1600, height: 900 });
            assert.deepEqual(resolveNaniteViewSize(0, 0), { width: 1, height: 1 });
            assert.deepEqual(resolveNaniteViewSize(Number.NaN, Number.POSITIVE_INFINITY), {
                width: 1,
                height: 1
            });
        });
    });

    describe("the view follows the scene pass", () => {
        it("is the scene pass size when FSR halves the scene pass", () => {
            // 2560x1440 display, scene pass at floor(2560 * 0.5) x floor(1440 * 0.5)
            assert.deepEqual(resolveNaniteViewSize(2560, 1440, { width: 1280, height: 720 }), {
                width: 1280,
                height: 720
            });
        });

        it("is the scene pass size at the default 1.5x FSR ratio", () => {
            // floor(2560 / 1.5) = 1706, floor(1440 / 1.5) = 960
            assert.deepEqual(resolveNaniteViewSize(2560, 1440, { width: 1706, height: 960 }), {
                width: 1706,
                height: 960
            });
        });

        it("rounds a scene pass size down like three PassNode.setSize", () => {
            assert.deepEqual(resolveNaniteViewSize(2560, 1440, { width: 1574.4, height: 885.6 }), {
                width: 1574,
                height: 885
            });
        });

        it("is the drawing buffer at scale 1 (no FSR / fsrr=1 is a no-op)", () => {
            assert.deepEqual(resolveNaniteViewSize(2560, 1440, { width: 2560, height: 1440 }), {
                width: 2560,
                height: 1440
            });
        });
    });

    describe("the view never leaves the visibility buffer", () => {
        it("clamps a scene pass larger than the drawing buffer", () => {
            // A stale size after the window shrank must not address past the buffer.
            assert.deepEqual(resolveNaniteViewSize(2560, 1440, { width: 3000, height: 2000 }), {
                width: 2560,
                height: 1440
            });
        });

        it("keeps a sub-pixel scene pass at one pixel", () => {
            assert.deepEqual(resolveNaniteViewSize(2560, 1440, { width: 0.4, height: 0.9 }), {
                width: 1,
                height: 1
            });
        });
    });

    describe("an unusable scene pass size falls back to the drawing buffer", () => {
        for (const [label, size] of [
            ["zero", { width: 0, height: 0 }],
            ["zero width only", { width: 0, height: 720 }],
            ["negative", { width: -1280, height: 720 }],
            ["NaN", { width: Number.NaN, height: 720 }],
            ["infinite", { width: 1280, height: Number.POSITIVE_INFINITY }]
        ] as Array<[string, { width: number; height: number }]>) {
            it(`falls back for a ${label} size`, () => {
                assert.deepEqual(resolveNaniteViewSize(2560, 1440, size), {
                    width: 2560,
                    height: 1440
                });
            });
        }
    });
});
