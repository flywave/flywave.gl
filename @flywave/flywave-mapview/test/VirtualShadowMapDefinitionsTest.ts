/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import {
    EVSMStatSection,
    GetMipLevelLocal,
    INDEX_NONE,
    PHYSICAL_PAGE_LIST_AVAILABLE,
    PHYSICAL_PAGE_LIST_COUNT,
    PHYSICAL_PAGE_LIST_EMPTY,
    PHYSICAL_PAGE_LIST_LRU,
    PHYSICAL_PAGE_LIST_REQUESTED,
    VSM_DIRTY_PAGE_FLAGS_NUM_SLICES,
    VSM_EXTENDED_FLAG_ANY_DIRTY,
    VSM_EXTENDED_FLAG_ANY_INITIALIZED,
    VSM_EXTENDED_FLAG_ANY_INVALIDATED,
    VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION,
    VSM_EXTENDED_FLAG_DYNAMIC_DIRTY,
    VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED,
    VSM_EXTENDED_FLAG_FORCE_CACHED,
    VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC,
    VSM_EXTENDED_FLAG_INVALIDATE_STATIC,
    VSM_EXTENDED_FLAG_STATIC_DIRTY,
    VSM_EXTENDED_FLAG_STATIC_INITIALIZED,
    VSM_EXTENDED_FLAG_UNREFERENCED,
    VSM_EXTENDED_FLAG_VIEW_UNCACHED,
    VSM_FLAG_ALLOCATED,
    VSM_FLAG_ANY_UNCACHED,
    VSM_FLAG_AUX_MASK,
    VSM_FLAG_DETAIL_GEOMETRY,
    VSM_FLAG_DYNAMIC_UNCACHED,
    VSM_FLAG_PRIMARY_REQUEST,
    VSM_FLAG_SECONDARY_REQUEST,
    VSM_FLAG_STATIC_UNCACHED,
    VSM_FLAG_TEST_ALL_MASK,
    VSM_FLAG_TEST_ANY_MASK,
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_LOG2_LEVEL0_DIM_PAGES_XY,
    VSM_LOG2_PAGE_SIZE,
    VSM_LOG2_RECEIVER_MASK_SIZE,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_NEXT_FLAG_ID_VALID,
    VSM_NEXT_FLAG_KEEP_PAGE,
    VSM_PACKED_CLIP_LEVEL_BIAS,
    VSM_PAGE_FLAGS_BITS_MASK,
    VSM_PAGE_FLAGS_BITS_PER_HMIP,
    VSM_PAGE_SIZE,
    VSM_PAGE_SIZE_MASK,
    VSM_PAGE_TABLE_TEX2D_SIZE_X,
    VSM_PAGE_TABLE_TEX2D_SIZE_Y,
    VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG,
    VSM_PHYSICAL_PAGE_INVALID,
    VSM_PHYSICAL_PAGE_SECONDARY_REQUEST_FLAG,
    VSM_PHYSICAL_PAGE_VALID_FOR_RENDERING_FLAG,
    VSM_PREFILTERED_DISTANT_BORDER_SIZE,
    VSM_PREFILTERED_DISTANT_PAGE_SIZE,
    VSM_PROJ_FLAG_CURRENT_DISTANT_LIGHT,
    VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE,
    VSM_PROJ_FLAG_HAS_PREFILTERED_DISTANT,
    VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL,
    VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW,
    VSM_PROJ_FLAG_UNCACHED,
    VSM_PROJ_FLAG_UNREFERENCED,
    VSM_PROJ_FLAG_USE_RECEIVER_MASK,
    VSM_PSD_STRIDE,
    VSM_RASTER_WINDOW_PAGES,
    VSM_RECEIVER_MASK_MASK,
    VSM_RECEIVER_MASK_SIZE,
    VSM_RECEIVER_MASK_SUBMASK,
    VSM_STAT_NUM,
    VSM_STAT_OVERFLOW_FLAG_NUM,
    VSM_STAT_OVERFLOW_FLAGS,
    VSM_STAT_REQUESTED_THIS_FRAME_PAGES,
    VSM_STATUS_MSG_PAGE_MANAGEMENT,
    VSM_VIRTUAL_MAX_RESOLUTION_XY
} from "../src/composing/vsm/VirtualShadowMapDefinitions";

/**
 * All expected values are written out from the UE 5.8.4 headers, not read back from the port:
 *   Engine/Shaders/Shared/VirtualShadowMapDefinitions.h
 *   Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPageAccessCommon.ush
 *   Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPhysicalPageManagement.usf
 */
describe("VirtualShadowMapDefinitions", function () {
    it("matches the page / clipmap geometry constants (VirtualShadowMapDefinitions.h:12-38)", function () {
        expect(VSM_LOG2_PAGE_SIZE).to.equal(7);
        expect(VSM_PAGE_SIZE).to.equal(128);
        expect(VSM_PAGE_SIZE_MASK).to.equal(127);

        expect(VSM_LOG2_LEVEL0_DIM_PAGES_XY).to.equal(7);
        expect(VSM_LEVEL0_DIM_PAGES_XY).to.equal(128);
        expect(VSM_MAX_MIP_LEVELS).to.equal(8);
        expect(VSM_VIRTUAL_MAX_RESOLUTION_XY).to.equal(16384);
        expect(VSM_RASTER_WINDOW_PAGES).to.equal(4);

        expect(VSM_DIRTY_PAGE_FLAGS_NUM_SLICES).to.equal(6);

        expect(VSM_PREFILTERED_DISTANT_BORDER_SIZE).to.equal(1);
        expect(VSM_PREFILTERED_DISTANT_PAGE_SIZE).to.equal(130);

        expect(VSM_LOG2_RECEIVER_MASK_SIZE).to.equal(3);
        expect(VSM_RECEIVER_MASK_SIZE).to.equal(8);
        expect(VSM_RECEIVER_MASK_MASK).to.equal(7);
        expect(VSM_RECEIVER_MASK_SUBMASK).to.equal(3);

        expect(VSM_PAGE_TABLE_TEX2D_SIZE_X).to.equal(128);
        expect(VSM_PAGE_TABLE_TEX2D_SIZE_Y).to.equal(192);

        expect(VSM_PACKED_CLIP_LEVEL_BIAS).to.equal(1024);
        expect(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS).to.equal(8192);
        expect(VSM_PSD_STRIDE).to.equal(368);
    });

    it("keeps the projection flag bits distinct (VirtualShadowMapDefinitions.h:57-64)", function () {
        const flags = [
            VSM_PROJ_FLAG_CURRENT_DISTANT_LIGHT,
            VSM_PROJ_FLAG_UNCACHED,
            VSM_PROJ_FLAG_UNREFERENCED,
            VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL,
            VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW,
            VSM_PROJ_FLAG_USE_RECEIVER_MASK,
            VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE,
            VSM_PROJ_FLAG_HAS_PREFILTERED_DISTANT
        ];
        expect(flags).to.deep.equal([1, 2, 4, 8, 16, 32, 64, 128]);

        let Or = 0;
        for (const Flag of flags) {
            expect(Or & Flag).to.equal(0);
            Or |= Flag;
        }
        expect(Or).to.equal(255);
    });

    it("keeps the page flag bits within VSM_PAGE_FLAGS_BITS_PER_HMIP (PageAccessCommon.ush:13-39)", function () {
        const flags = [
            VSM_FLAG_ALLOCATED,
            VSM_FLAG_DYNAMIC_UNCACHED,
            VSM_FLAG_STATIC_UNCACHED,
            VSM_FLAG_DETAIL_GEOMETRY,
            VSM_FLAG_PRIMARY_REQUEST,
            VSM_FLAG_SECONDARY_REQUEST
        ];
        expect(flags).to.deep.equal([1, 2, 4, 8, 16, 32]);

        expect(VSM_PAGE_FLAGS_BITS_PER_HMIP).to.equal(6);
        expect(VSM_PAGE_FLAGS_BITS_MASK).to.equal(63);

        let Or = 0;
        for (const Flag of flags) {
            expect(Or & Flag).to.equal(0);
            Or |= Flag;
        }
        expect(Or).to.equal(VSM_PAGE_FLAGS_BITS_MASK);

        expect(VSM_FLAG_ANY_UNCACHED).to.equal(6);
        expect(VSM_FLAG_AUX_MASK).to.equal(56);
        expect(VSM_FLAG_TEST_ANY_MASK).to.equal(7);
        expect(VSM_FLAG_TEST_ALL_MASK).to.equal(56);
    });

    it("keeps the extended page flags above the hierarchical flag range (PageAccessCommon.ush:41-70)", function () {
        expect(VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED).to.equal(1 << 6);
        expect(VSM_EXTENDED_FLAG_STATIC_INITIALIZED).to.equal(1 << 7);
        expect(VSM_EXTENDED_FLAG_DYNAMIC_DIRTY).to.equal(1 << 8);
        expect(VSM_EXTENDED_FLAG_STATIC_DIRTY).to.equal(1 << 9);
        expect(VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC).to.equal(1 << 10);
        expect(VSM_EXTENDED_FLAG_INVALIDATE_STATIC).to.equal(1 << 11);
        expect(VSM_EXTENDED_FLAG_VIEW_UNCACHED).to.equal(1 << 12);
        expect(VSM_EXTENDED_FLAG_UNREFERENCED).to.equal(1 << 13);
        expect(VSM_EXTENDED_FLAG_FORCE_CACHED).to.equal(1 << 14);
        expect(VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION).to.equal(1 << 15);

        expect(VSM_EXTENDED_FLAG_ANY_INITIALIZED).to.equal(192);
        expect(VSM_EXTENDED_FLAG_ANY_DIRTY).to.equal(768);
        expect(VSM_EXTENDED_FLAG_ANY_INVALIDATED).to.equal(3072);

        // None of the extended flags may overlap the 6 hierarchical bits.
        for (const Flag of [
            VSM_EXTENDED_FLAG_DYNAMIC_INITIALIZED,
            VSM_EXTENDED_FLAG_STATIC_INITIALIZED,
            VSM_EXTENDED_FLAG_DYNAMIC_DIRTY,
            VSM_EXTENDED_FLAG_STATIC_DIRTY,
            VSM_EXTENDED_FLAG_INVALIDATE_DYNAMIC,
            VSM_EXTENDED_FLAG_INVALIDATE_STATIC,
            VSM_EXTENDED_FLAG_VIEW_UNCACHED,
            VSM_EXTENDED_FLAG_UNREFERENCED,
            VSM_EXTENDED_FLAG_FORCE_CACHED,
            VSM_EXTENDED_FLAG_DEFERRED_INVALIDATION
        ]) {
            expect(Flag & VSM_PAGE_FLAGS_BITS_MASK).to.equal(0);
        }
    });

    it("matches the physical page table flag encoding (PageAccessCommon.ush:256-259)", function () {
        expect(VSM_PHYSICAL_PAGE_SECONDARY_REQUEST_FLAG).to.equal(0x20000000);
        expect(VSM_PHYSICAL_PAGE_VALID_FOR_RENDERING_FLAG).to.equal(0x40000000);
        expect(VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG).to.equal(0x80000000);
        expect(VSM_PHYSICAL_PAGE_INVALID).to.equal(0);

        // payload = [0:25] (x 10 bits, y 10 bits, LODOffset 6 bits); bits 26..31 are flags/padding
        const PayloadMask = 0x03ffffff;
        expect(VSM_PHYSICAL_PAGE_SECONDARY_REQUEST_FLAG & PayloadMask).to.equal(0);
        expect(VSM_PHYSICAL_PAGE_VALID_FOR_RENDERING_FLAG & PayloadMask).to.equal(0);
        expect(VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG & PayloadMask).to.equal(0);
        expect(
            (VSM_PHYSICAL_PAGE_SECONDARY_REQUEST_FLAG |
                VSM_PHYSICAL_PAGE_VALID_FOR_RENDERING_FLAG |
                VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG) >>>
                0
        ).to.equal(0xe0000000);
    });

    it("matches the physical page list ids (PhysicalPageManagement.usf:34-43)", function () {
        expect(PHYSICAL_PAGE_LIST_LRU).to.equal(0);
        expect(PHYSICAL_PAGE_LIST_AVAILABLE).to.equal(1);
        expect(PHYSICAL_PAGE_LIST_EMPTY).to.equal(2);
        expect(PHYSICAL_PAGE_LIST_REQUESTED).to.equal(3);
        expect(PHYSICAL_PAGE_LIST_COUNT).to.equal(4);
        expect(INDEX_NONE).to.equal(-1);
    });

    it("matches the misc data-layout constants", function () {
        expect(VSM_STAT_REQUESTED_THIS_FRAME_PAGES).to.equal(0);
        expect(VSM_STAT_OVERFLOW_FLAGS).to.equal(22);
        expect(VSM_STAT_NUM).to.equal(26);
        expect(VSM_STAT_OVERFLOW_FLAG_NUM).to.equal(4);
        expect(VSM_STATUS_MSG_PAGE_MANAGEMENT).to.equal(0);
        expect(VSM_NEXT_FLAG_KEEP_PAGE).to.equal(1);
        expect(VSM_NEXT_FLAG_ID_VALID).to.equal(2);
    });

    it("matches EVSMStatSection (VirtualShadowMapDefinitions.h:198-213)", function () {
        expect(EVSMStatSection.None).to.equal(0);
        expect(EVSMStatSection.Basic).to.equal(1);
        expect(EVSMStatSection.PhysicalPages).to.equal(2);
        expect(EVSMStatSection.NonNanite).to.equal(4);
        expect(EVSMStatSection.Clusters).to.equal(8);
        expect(EVSMStatSection.MAX).to.equal(16);
        expect(EVSMStatSection.All).to.equal(15);
    });

    it("computes GetMipLevelLocal like VirtualShadowMapDefinitions.h:178-196", function () {
        // log2(1) = 0
        expect(GetMipLevelLocal(1, 0, 0, 0)).to.equal(0);
        // log2(4) = 2
        expect(GetMipLevelLocal(4, 0, 0, 0)).to.equal(2);
        // MipLevel is clamped to VSM_MAX_MIP_LEVELS - 1 = 7 (log2(1024) = 10)
        expect(GetMipLevelLocal(1024, 0, 0, 0)).to.equal(7);
        // Even mips: 3 & ~1 = 2 (log2(8) = 3)
        expect(GetMipLevelLocal(8, 1, 0, 0)).to.equal(2);
        // Odd mips: 3 | 1 = 3
        expect(GetMipLevelLocal(8, 2, 0, 0)).to.equal(3);
        expect(GetMipLevelLocal(4, 2, 0, 0)).to.equal(3);
        // Bias is applied before the floor: log2(256) - 1 = 7
        expect(GetMipLevelLocal(256, 0, -1, 0)).to.equal(7);
        // Global bias is added as well: log2(256) - 1 - 1 = 6
        expect(GetMipLevelLocal(256, 0, -1, -1)).to.equal(6);
        // max(floor(...), 0): log2(0.25) = -2 -> 0
        expect(GetMipLevelLocal(0.25, 0, 0, 0)).to.equal(0);
        // ExtraBias participates in the floor: log2(4) + 0.5 = 2.5 -> 2
        expect(GetMipLevelLocal(4, 0, 0, 0, 0.5)).to.equal(2);
        // log2(4) + 0.5 (bias) + 0.6 (extra) = 3.1 -> 3
        expect(GetMipLevelLocal(4, 0, 0.5, 0, 0.6)).to.equal(3);

        // float32 arithmetic matters at the floor boundary:
        //   3.0f + (-1e-8f) rounds back to 3.0f, so the level is 3 (a double sum would floor to 2).
        expect(GetMipLevelLocal(8, 0, -1e-8, 0)).to.equal(3);
        // Independently computed (float32 log2 + f32 sum):
        //   log2f(744.3964441311043) = 9.54008...; + (-2.5399277494311883) = 7.0000... -> 7
        //   (the double sum is 6.99999... and would floor to 6)
        expect(GetMipLevelLocal(744.3964441311043, 0, -2.5399277494311883, 0)).to.equal(7);
    });
});
