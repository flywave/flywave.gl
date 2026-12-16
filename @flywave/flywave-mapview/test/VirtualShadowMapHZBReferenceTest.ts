/* Copyright (C) 2026 flywave contributors */

/**
 * Table-driven CPU tests for the phase-6 per-page HZB reference
 * (`VirtualShadowMapHZBReference`): the build reduction and the non-Nanite occlusion predicate,
 * both ported line by line from UE 5.8.4. No GPU involved; the GPU kernels are pinned against
 * this reference by `test/vsm-gpu/VirtualShadowMapHZBGpuTest.ts`.
 */

import { assert } from "chai";

import {
    initialTilePixelPositionForReduction2x2,
    initialTilePositionUnrolledCpu,
    VSM_HZB_WORDS_PER_PAGE
} from "../src/composing/vsm/gpu/VirtualShadowMapHZBKernels";
import { VSM_PAGE_SIZE } from "../src/composing/vsm/VirtualShadowMapDefinitions";
import {
    type IHzbTestAccessors,
    type IHzbTestRequest,
    assertHzbInvariants,
    buildHzbPage,
    hzbMipCount,
    hzbWord,
    isCasterVisibleMaskedHzb,
    pageFlagArenaIndexForTest
} from "../src/composing/vsm/VirtualShadowMapHZBReference";

/** Synthetic page: a near block of depth `depth` over [from, to]^2, 0 (= reversed far) elsewhere. */
function syntheticPageDepths(from: number, to: number, depth: number): Float32Array {
    const depths = new Float32Array(VSM_PAGE_SIZE * VSM_PAGE_SIZE);
    for (let y = from; y <= to; ++y) {
        for (let x = from; x <= to; ++x) depths[y * VSM_PAGE_SIZE + x] = depth;
    }
    return depths;
}

describe("VSM HZB reference (phase 6)", () => {
    it("invariants: word count and mip count match the UE pyramid", () => {
        assertHzbInvariants();
        assert.equal(hzbMipCount(), 7);
        assert.equal(VSM_HZB_WORDS_PER_PAGE, 5461);
    });

    it("tile position helper: bit-interleaved LDS layout", () => {
        // Hand-derived from ReductionCommon.ush:25-41 (TileSizeLog2 = 4).
        assert.deepEqual(initialTilePixelPositionForReduction2x2(4, 0), { x: 0, y: 0 });
        assert.deepEqual(initialTilePixelPositionForReduction2x2(4, 11), { x: 8, y: 12 });
        const seen = new Set<string>();
        for (let id = 0; id < 256; ++id) {
            const position = initialTilePixelPositionForReduction2x2(4, id);
            assert.isAtMost(position.x, 15);
            assert.isAtMost(position.y, 15);
            seen.add(`${position.x},${position.y}`);
        }
        assert.equal(seen.size, 256, "the mapping is a bijection onto the 16x16 tile");
    });

    it("unrolled GPU form stays bit-identical to the reference for all 256 ids", () => {
        // The kernel uses the four static terms of initialTilePositionUnrolledCpu. A single
        // wrong shift (e.g. id>>5 instead of id>>4 for the second y bit) collapses the
        // mapping to 128 positions: half of the mip-0 HZB words are never written.
        const seen = new Set<string>();
        for (let id = 0; id < 256; ++id) {
            const unrolled = initialTilePositionUnrolledCpu(id);
            assert.deepEqual(
                unrolled,
                initialTilePixelPositionForReduction2x2(4, id),
                `id ${id}`
            );
            seen.add(`${unrolled.x},${unrolled.y}`);
        }
        assert.equal(seen.size, 256, "the unrolled form must remain a bijection");
    });

    it("build reduction: a near block propagates down all seven mips", () => {
        const depths = syntheticPageDepths(40, 87, 0.5);
        const pyramid = buildHzbPage(depths);
        // Mip 0 (64x64): texel (x,y) covers pixels (2x..2x+1)^2; fully inside the block => 0.5.
        assert.closeTo(hzbWord(pyramid, 0, 20, 20), 0.5, 1e-7);
        assert.closeTo(hzbWord(pyramid, 0, 43, 43), 0.5, 1e-7);
        assert.equal(hzbWord(pyramid, 0, 19, 19), 0); // pixels 38..39 are outside
        assert.equal(hzbWord(pyramid, 0, 44, 44), 0);
        // Mip 4 (4x4): one texel covers a 32x32 pixel block ([32k, 32k+31]). The block
        // [40,87] crosses every texel boundary in its rows, so all of mip 4 dilutes to 0.
        assert.equal(hzbWord(pyramid, 4, 0, 0), 0);
        assert.equal(hzbWord(pyramid, 4, 2, 2), 0);
        assert.equal(hzbWord(pyramid, 4, 3, 3), 0);
        // An aligned block [64,95] is exactly mip-4 texel (2,*)'s pixel span [64,95] => 0.5.
        const aligned = buildHzbPage(syntheticPageDepths(64, 95, 0.5));
        assert.closeTo(hzbWord(aligned, 4, 2, 2), 0.5, 1e-7);
        assert.equal(hzbWord(aligned, 4, 0, 0), 0);
        assert.equal(hzbWord(aligned, 4, 3, 3), 0);
        // Mip 6 (1x1): both pages contain far field => 0.
        assert.equal(hzbWord(pyramid, 6, 0, 0), 0);
        assert.equal(hzbWord(aligned, 6, 0, 0), 0);
        // A page whose block covers everything down to the top mip.
        const near = syntheticPageDepths(40, 87, 0.5);
        for (let i = 0; i < near.length; ++i) near[i] = 0.25;
        assert.closeTo(hzbWord(buildHzbPage(near), 6, 0, 0), 0.25, 1e-7);
    });

    it("occlusion predicate: depth compare, page masks and clamps", () => {
        // Scene: physical page id 17 (page (1,2) with 8 pages per row) holds a pyramid whose
        // mip-4 top-left texel is a near wall (0.2) and everything else is far field (0.9).
        const pyramid = new Float32Array(VSM_HZB_WORDS_PER_PAGE);
        for (let i = 4096; i < 4096 + 16; ++i) pyramid[i] = 0.9; // mip-4 segment
        pyramid[4096] = 0.2; // wall at the page's top-left 4x4 cell... top-left texel
        const accessors: IHzbTestAccessors = {
            physicalPagesX: 8,
            pageTable: (vsmId, mipLevel, px, py) => {
                void vsmId;
                void mipLevel;
                // Level-local pages: (0,0) and (1,0) map to physical page 17 / page 18.
                if (py === 0 && px === 0) return encodePage(1, 2);
                if (py === 0 && px === 1) return encodePage(2, 2);
                return 0;
            },
            pageFlags: (mipLevel, px, py) => {
                void pageFlagArenaIndexForTest; // the arena mapping is exercised in the GPU twin
                void mipLevel;
                if (py === 0 && (px === 0 || px === 1 || px === 3)) return 1;
                return 0; // page (2,0) is unmapped
            },
            allocatedBounds: () => [0, 0, 127, 127],
            hzbMip4: (pageId, x, y) => {
                void x;
                void y;
                return pageId === 17 ? 0.2 : 0.9; // page 18 is a uniform far field
            }
        };
        const request = (overrides: Partial<IHzbTestRequest>): IHzbTestRequest => ({
            vsmId: 8200,
            mipLevel: 3,
            rect: [0, 0, 511, 511], // pages (0..3, 0..3)
            nearestDepth: 0.95,
            ...overrides
        });

        // Whole rect: the wall texel (0.2) and far field are both under 0.95 -> visible.
        assert.isTrue(isCasterVisibleMaskedHzb(accessors, request({})));
        // Far field only: rect starts at pixel 32 so the wall texel (page-local 0,0) is
        // clamped out of the window; nearest 0.95 >= 0.9 -> visible.
        assert.isTrue(isCasterVisibleMaskedHzb(accessors, request({ rect: [32, 32, 127, 127] })));
        // Behind the wall (page 17 top-left 0.2) but page 18 (0.9) is in the rect -> visible.
        assert.isTrue(isCasterVisibleMaskedHzb(accessors, request({ rect: [0, 0, 127, 127] })));
        // Only page (2,0) in the rect: unmapped -> skipped (= occluded) -> not visible.
        assert.isFalse(isCasterVisibleMaskedHzb(accessors, request({ rect: [256, 0, 383, 127] })));
        // Rect entirely outside the allocated bounds -> clipped empty -> not visible.
        accessors.allocatedBounds = () => [0, 0, 0, 0];
        assert.isFalse(isCasterVisibleMaskedHzb(accessors, request({ rect: [128, 0, 255, 127] })));
        // Invalid handle: always visible (.ush:278-281).
        assert.isTrue(isCasterVisibleMaskedHzb(accessors, request({ vsmId: 0xffffffff })));
    });
});

/** Encodes one page-table word (ShadowDecodePageTable layout) for the synthetic fixtures. */
function encodePage(physicalX: number, physicalY: number): number {
    // VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG = bit 31; physical address x (bits 0..9) / y (10..19).
    // LODOffset stays 0 so bThisLODValid holds.
    return (0x80000000 | (physicalY << 10) | physicalX) >>> 0;
}
