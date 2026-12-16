/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import {
    VSM_FLAG_ALLOCATED,
    VSM_FLAG_DETAIL_GEOMETRY,
    VSM_FLAG_PRIMARY_REQUEST,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG,
    VSM_PHYSICAL_PAGE_INVALID
} from "../src/composing/vsm/VirtualShadowMapDefinitions";
import {
    type UInt2,
    type VirtualShadowMapUniformParameters,
    CalcLevelDimsPages,
    CalcLevelDimsTexels,
    CalcLevelOffsets,
    CalcLog2LevelDimsPages,
    CalcPageOffset,
    CalcPageTableLevelOffset,
    GetVirtualShadowMapHZBArrayIndex,
    GetVirtualShadowMapStaticArrayIndex,
    IsVirtualShadowMapPageAddressValid,
    PackPageInfo,
    ShadowDecodePageTable,
    ShadowEncodePageTable,
    ShadowGetPhysicalPage,
    ShadowVirtualToPhysicalUV,
    TestPageFlagMask,
    UnpackPageInfo,
    VirtualShadowMapGetPageFlag,
    VirtualShadowMapHandle,
    VirtualSMLevelOffset,
    VirtualToPhysicalPage,
    VirtualToPhysicalTexel,
    VirtualToPhysicalTexelBase,
    VirtualToPhysicalTexelForRendering,
    VSMPageOffset,
    VSMPhysicalIndexToPageAddress,
    VSMPhysicalPageAddressToIndex
} from "../src/composing/vsm/VirtualShadowMapPageAccess";

/**
 * Expected values are hand-derived from
 *   Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPageAccessCommon.ush
 * with the page table layout of a 16-entry row (PageTableRowShift = 4, mask = 15) and a 32-page
 * wide physical pool row (PhysicalPageRowShift = 5, mask = 31), which are legal power-of-two
 * configurations of the uniform buffer.
 */
const Uniforms: VirtualShadowMapUniformParameters = {
    PhysicalPageRowMask: 31,
    PhysicalPageRowShift: 5,
    PageTableRowShift: 4,
    PageTableRowMask: 15,
    StaticCachedArrayIndex: 1,
    StaticHZBArrayIndex: 1
};

/** Page table backed by a Map keyed by `(x << 16) | y`, i.e. VSMPageOffset.GetPacked(). */
function makePageTable(Entries: Record<string, number>): (TexelAddress: UInt2) => number {
    return (TexelAddress: UInt2) => Entries[`${TexelAddress.x},${TexelAddress.y}`] ?? 0;
}

describe("VirtualShadowMapPageAccess", function () {
    describe("VirtualShadowMapHandle", function () {
        it("classifies single page shadow maps by id (VirtualShadowMapHandle.ush:15-45)", function () {
            expect(VirtualShadowMapHandle.MakeFromId(0).IsSinglePage()).to.equal(true);
            expect(VirtualShadowMapHandle.MakeFromId(8191).IsSinglePage()).to.equal(true);
            expect(VirtualShadowMapHandle.MakeFromId(8192).IsSinglePage()).to.equal(false);
            expect(VirtualShadowMapHandle.MakeFromIdDirectional(0).IsSinglePage()).to.equal(false);

            const FromFullIndex = VirtualShadowMapHandle.MakeFromFullIndex(0);
            expect(FromFullIndex.GetDataIndex()).to.equal(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS);
            expect(FromFullIndex.IsSinglePage()).to.equal(false);

            const Invalid = VirtualShadowMapHandle.MakeInvalid();
            expect(Invalid.GetDataIndex()).to.equal(0xffffffff);
            expect(Invalid.IsValid()).to.equal(false);
            expect(VirtualShadowMapHandle.MakeFromId(8192).IsValid()).to.equal(true);
        });

        it("offsets ids with a signed offset (VirtualShadowMapHandle.ush:50-59)", function () {
            const Handle = VirtualShadowMapHandle.MakeFromFullIndex(4); // id 8196
            expect(Handle.MakeOffset(-1).GetDataIndex()).to.equal(8195);
            expect(Handle.MakeOffset(1).GetDataIndex()).to.equal(8197);
            expect(Handle.MakeOffset(-1).IsSinglePage()).to.equal(false);

            const Single = VirtualShadowMapHandle.MakeFromId(10);
            expect(Single.MakeOffset(2).GetDataIndex()).to.equal(12);
            expect(Single.MakeOffset(2).IsSinglePage()).to.equal(true);
        });
    });

    describe("level dims and offsets (PageAccessCommon.ush:72-121)", function () {
        it("computes log2 dims / dims in pages and texels", function () {
            expect(CalcLog2LevelDimsPages(0)).to.equal(7);
            expect(CalcLog2LevelDimsPages(7)).to.equal(0);

            expect(CalcLevelDimsPages(0)).to.equal(128);
            expect(CalcLevelDimsPages(1)).to.equal(64);
            expect(CalcLevelDimsPages(7)).to.equal(1);

            expect(CalcLevelDimsTexels(0)).to.equal(16384);
            expect(CalcLevelDimsTexels(1)).to.equal(8192);
            expect(CalcLevelDimsTexels(7)).to.equal(128);
        });

        it("packs the mip tail (CalcLevelOffsets)", function () {
            // MaxMask = (1 << (VSM_MAX_MIP_LEVELS - 1)) - 1 = 127
            // StartBit = 8 - MipLevel; x = 127 & (127 << StartBit); y = 128 for MipLevel > 0.
            isEqualInt2(CalcLevelOffsets(0), 0, 0);
            isEqualInt2(CalcLevelOffsets(1), 0, 128);
            isEqualInt2(CalcLevelOffsets(2), 64, 128);
            isEqualInt2(CalcLevelOffsets(3), 96, 128);
            isEqualInt2(CalcLevelOffsets(4), 112, 128);
            isEqualInt2(CalcLevelOffsets(5), 120, 128);
            isEqualInt2(CalcLevelOffsets(6), 124, 128);
            isEqualInt2(CalcLevelOffsets(7), 126, 128);
        });

        it("packs / unpacks FVirtualSMLevelOffset (PageAccessCommon.ush:107-120)", function () {
            const Packed = new VirtualSMLevelOffset(false, { x: 2048, y: 192 }).GetPacked();
            expect(Packed).to.equal((2048 << 16) | 192);
            const Unpacked = VirtualSMLevelOffset.Unpack(Packed);
            expect(Unpacked.bIsSinglePageSM).to.equal(false);
            isEqualInt2(Unpacked.LevelTexelOffset, 2048, 192);

            const SinglePacked = new VirtualSMLevelOffset(true, { x: 52, y: 36 }).GetPacked();
            const SingleUnpacked = VirtualSMLevelOffset.Unpack(SinglePacked);
            expect(SingleUnpacked.bIsSinglePageSM).to.equal(true);
            isEqualInt2(SingleUnpacked.LevelTexelOffset, 52, 36);
        });
    });

    describe("page table addressing (PageAccessCommon.ush:127-234)", function () {
        it("maps single page shadow map ids into the first page", function () {
            // id 4660: y = 4660 >> 7 = 36, x = 4660 & 127 = 52
            const Handle = VirtualShadowMapHandle.MakeFromId(4660);
            const Offset = CalcPageTableLevelOffset(Handle, 0, Uniforms);
            expect(Offset.bIsSinglePageSM).to.equal(true);
            isEqualInt2(Offset.LevelTexelOffset, 52, 36);

            // id 8191 (last single page id): y = 63, x = 127
            const Last = CalcPageTableLevelOffset(
                VirtualShadowMapHandle.MakeFromId(8191),
                0,
                Uniforms
            );
            isEqualInt2(Last.LevelTexelOffset, 127, 63);

            // The single-page path ignores MipLevel.
            const Level3 = CalcPageTableLevelOffset(Handle, 3, Uniforms);
            isEqualInt2(Level3.LevelTexelOffset, 52, 36);
        });

        it("maps full shadow map ids after the reserved single page table entry", function () {
            // Id 8192 -> FullId = 1: x = (1 & 15) * 128 = 128, y = (1 >> 4) * 192 = 0
            const Handle = VirtualShadowMapHandle.MakeFromId(8192);
            isEqualInt2(CalcPageTableLevelOffset(Handle, 0, Uniforms).LevelTexelOffset, 128, 0);

            // Id 8208 -> FullId = 17: x = 128, y = 1 * 192 = 192
            isEqualInt2(
                CalcPageTableLevelOffset(VirtualShadowMapHandle.MakeFromId(8208), 0, Uniforms)
                    .LevelTexelOffset,
                128,
                192
            );

            // + CalcLevelOffsets(2) = (64, 128)
            isEqualInt2(CalcPageTableLevelOffset(Handle, 2, Uniforms).LevelTexelOffset, 192, 128);
            // + CalcLevelOffsets(7) = (126, 128)
            isEqualInt2(CalcPageTableLevelOffset(Handle, 7, Uniforms).LevelTexelOffset, 254, 128);

            // The int overload resolves through MakeFromId.
            isEqualInt2(CalcPageTableLevelOffset(8192, 2, Uniforms).LevelTexelOffset, 192, 128);
        });

        it("packs / unpacks FVSMPageOffset (PageAccessCommon.ush:175-186)", function () {
            const Packed = new VSMPageOffset({ x: 2000, y: 300 }).GetPacked();
            expect(Packed).to.equal((2000 << 16) | 300);
            const Unpacked = VSMPageOffset.Unpack(Packed);
            isEqualInt2(Unpacked.GetResourceAddress(), 2000, 300);
            isEqualInt2(Unpacked.TexelAddress, 2000, 300);
        });

        it("adds the page address inside a full level only (CalcPageOffset)", function () {
            // Full shadow map id 8192 at level 0: level offset (128, 0), page (3, 2) -> (131, 2)
            isEqualInt2(
                CalcPageOffset(VirtualShadowMapHandle.MakeFromId(8192), 0, { x: 3, y: 2 }, Uniforms)
                    .TexelAddress,
                131,
                2
            );
            // Level 2: level offset (192, 128) + (3, 2) -> (195, 130)
            isEqualInt2(
                CalcPageOffset(VirtualShadowMapHandle.MakeFromId(8192), 2, { x: 3, y: 2 }, Uniforms)
                    .TexelAddress,
                195,
                130
            );
            // Single page: the page address is ignored.
            isEqualInt2(
                CalcPageOffset(VirtualShadowMapHandle.MakeFromId(4660), 0, { x: 3, y: 2 }, Uniforms)
                    .TexelAddress,
                52,
                36
            );
            // The id overload matches the handle overload.
            isEqualInt2(CalcPageOffset(8192, 2, { x: 3, y: 2 }, Uniforms).TexelAddress, 195, 130);
        });

        it("validates virtual page addresses (PageAccessCommon.ush:217-220)", function () {
            expect(IsVirtualShadowMapPageAddressValid({ x: 0, y: 0 }, 0)).to.equal(true);
            expect(IsVirtualShadowMapPageAddressValid({ x: 127, y: 127 }, 0)).to.equal(true);
            expect(IsVirtualShadowMapPageAddressValid({ x: 128, y: 0 }, 0)).to.equal(false);
            expect(IsVirtualShadowMapPageAddressValid({ x: 0, y: -1 }, 0)).to.equal(false);
            expect(IsVirtualShadowMapPageAddressValid({ x: 63, y: 63 }, 1)).to.equal(true);
            expect(IsVirtualShadowMapPageAddressValid({ x: 64, y: 0 }, 1)).to.equal(false);
        });

        it("linearizes and delinearizes physical page addresses (PageAccessCommon.ush:222-234)", function () {
            // shift 5: index = y * 32 + x
            expect(VSMPhysicalPageAddressToIndex({ x: 5, y: 3 }, Uniforms)).to.equal(101);
            expect(VSMPhysicalPageAddressToIndex({ x: 31, y: 7 }, Uniforms)).to.equal(255);

            for (const Address of [
                { x: 0, y: 0 },
                { x: 5, y: 3 },
                { x: 31, y: 7 },
                { x: 17, y: 21 }
            ]) {
                const Index = VSMPhysicalPageAddressToIndex(Address, Uniforms);
                isEqualInt2(VSMPhysicalIndexToPageAddress(Index, Uniforms), Address.x, Address.y);
            }

            // shift 6 / mask 63: (40, 2) -> 2 * 64 + 40 = 168
            const Wide: VirtualShadowMapUniformParameters = {
                ...Uniforms,
                PhysicalPageRowMask: 63,
                PhysicalPageRowShift: 6
            };
            expect(VSMPhysicalPageAddressToIndex({ x: 40, y: 2 }, Wide)).to.equal(168);
            isEqualInt2(VSMPhysicalIndexToPageAddress(168, Wide), 40, 2);
        });
    });

    describe("page table entry encoding (PageAccessCommon.ush:237-287)", function () {
        it("lays out x[0:9], y[10:19], LODOffset[20:25] and the three flags", function () {
            // [29] secondary, [30] valid-for-rendering, [31] any-mip-valid
            expect(ShadowEncodePageTable({ x: 5, y: 3 }, true, false)).to.equal(0xc0000c05);
            expect(ShadowEncodePageTable({ x: 5, y: 3 }, false, false)).to.equal(0x80000c05);
            expect(ShadowEncodePageTable({ x: 5, y: 3 }, false, true)).to.equal(0xa0000c05);
            expect(ShadowEncodePageTable({ x: 5, y: 3 }, true, true)).to.equal(0xe0000c05);

            // LODOffset overload
            expect(ShadowEncodePageTable({ x: 5, y: 3 }, 2)).to.equal(0x80200c05);
            expect(ShadowEncodePageTable({ x: 1023, y: 1023 }, 63)).to.equal(0x83ffffff);

            const Encoded = ShadowEncodePageTable({ x: 1023, y: 1023 }, 63);
            expect(Encoded & 0x3ff).to.equal(1023);
            expect((Encoded >>> 10) & 0x3ff).to.equal(1023);
            expect((Encoded >>> 20) & 0x3f).to.equal(63);
            // bits [26:28] are unused and must stay clear
            expect(Encoded & 0x1c000000).to.equal(0);
            // bit 31 is the any-mip-valid flag
            expect(Encoded & VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG).to.not.equal(0);
        });

        it("decodes every field (ShadowDecodePageTable)", function () {
            const Decoded = ShadowDecodePageTable(0xc0000c05);
            isEqualInt2(Decoded.PhysicalAddress, 5, 3);
            expect(Decoded.LODOffset).to.equal(0);
            expect(Decoded.bAnyLODValid).to.equal(true);
            expect(Decoded.bThisLODValidForRendering).to.equal(true);
            expect(Decoded.bIsSecondaryRequest).to.equal(false);
            expect(Decoded.bThisLODValid).to.equal(true);

            const LodOffset = ShadowDecodePageTable(0x80200c05);
            expect(LodOffset.LODOffset).to.equal(2);
            expect(LodOffset.bAnyLODValid).to.equal(true);
            expect(LodOffset.bThisLODValidForRendering).to.equal(false);
            expect(LodOffset.bThisLODValid).to.equal(false);

            const Secondary = ShadowDecodePageTable(0xa0000c05);
            expect(Secondary.bIsSecondaryRequest).to.equal(true);
            expect(Secondary.bAnyLODValid).to.equal(true);

            const Invalid = ShadowDecodePageTable(VSM_PHYSICAL_PAGE_INVALID);
            isEqualInt2(Invalid.PhysicalAddress, 0, 0);
            expect(Invalid.LODOffset).to.equal(0);
            expect(Invalid.bAnyLODValid).to.equal(false);
            expect(Invalid.bThisLODValid).to.equal(false);
            expect(Invalid.bIsSecondaryRequest).to.equal(false);
            expect(Invalid.bThisLODValidForRendering).to.equal(false);
        });

        it("round-trips the encoding for many address / flag combinations", function () {
            for (const Address of [
                { x: 0, y: 0 },
                { x: 1, y: 0 },
                { x: 0, y: 1 },
                { x: 512, y: 256 },
                { x: 1023, y: 1023 }
            ]) {
                for (const Secondary of [false, true]) {
                    for (const ValidForRendering of [false, true]) {
                        const Encoded = ShadowEncodePageTable(
                            Address,
                            ValidForRendering,
                            Secondary
                        );
                        const Decoded = ShadowDecodePageTable(Encoded);
                        isEqualInt2(Decoded.PhysicalAddress, Address.x, Address.y);
                        expect(Decoded.LODOffset).to.equal(0);
                        expect(Decoded.bAnyLODValid).to.equal(true);
                        expect(Decoded.bIsSecondaryRequest).to.equal(Secondary);
                        expect(Decoded.bThisLODValidForRendering).to.equal(ValidForRendering);
                        expect(Decoded.bThisLODValid).to.equal(true);
                    }
                }

                for (let LODOffset = 0; LODOffset < 64; LODOffset++) {
                    const Decoded = ShadowDecodePageTable(
                        ShadowEncodePageTable(Address, LODOffset)
                    );
                    isEqualInt2(Decoded.PhysicalAddress, Address.x, Address.y);
                    expect(Decoded.LODOffset).to.equal(LODOffset);
                    expect(Decoded.bAnyLODValid).to.equal(true);
                    expect(Decoded.bThisLODValidForRendering).to.equal(false);
                    expect(Decoded.bThisLODValid).to.equal(LODOffset === 0);
                }
            }
        });
    });

    describe("virtual to physical translation (PageAccessCommon.ush:289-371)", function () {
        it("reads the page table through the lookup and rewrites the physical texel address", function () {
            const PageTable = makePageTable({
                "52,36": ShadowEncodePageTable({ x: 10, y: 20 }, true, false)
            });
            const Handle = VirtualShadowMapHandle.MakeFromId(4660); // level offset (52, 36)
            const PhysicalTexelAddress: UInt2 = { x: 0, y: 0 };

            // virtual texel (200, 100) -> virtual page (1, 0); single page shadow maps ignore the
            // page address, so the page table texel is the level offset (52, 36)
            const Entry = VirtualToPhysicalTexelBase(
                CalcPageTableLevelOffset(Handle, 0, Uniforms),
                0,
                { x: 200, y: 100 },
                PhysicalTexelAddress,
                Uniforms,
                PageTable
            );
            expect(Entry.bAnyLODValid).to.equal(true);
            // physical = 10 * 128 + (200 & 127) = 1352, 20 * 128 + 100 = 2660
            isEqualInt2(PhysicalTexelAddress, 1352, 2660);
            expect(
                VirtualToPhysicalTexelForRendering(
                    CalcPageTableLevelOffset(Handle, 0, Uniforms),
                    0,
                    { x: 200, y: 100 },
                    { x: 0, y: 0 },
                    Uniforms,
                    PageTable
                )
            ).to.equal(true);
        });

        it("returns false when the mapped page is a coarser-LOD pointer", function () {
            const PageTable = makePageTable({
                "52,36": ShadowEncodePageTable({ x: 10, y: 20 }, 3)
            });
            const Handle = VirtualShadowMapHandle.MakeFromId(4660);
            const PhysicalTexelAddress: UInt2 = { x: 0, y: 0 };
            expect(
                VirtualToPhysicalTexelForRendering(
                    CalcPageTableLevelOffset(Handle, 0, Uniforms),
                    0,
                    { x: 200, y: 100 },
                    PhysicalTexelAddress,
                    Uniforms,
                    PageTable
                )
            ).to.equal(false);
            // bThisLODValid is false as well, but bAnyLODValid is true.
            expect(
                VirtualToPhysicalTexel(
                    Handle,
                    0,
                    { x: 200, y: 100 },
                    PhysicalTexelAddress,
                    Uniforms,
                    PageTable
                )
            ).to.equal(false);
            expect(
                ShadowGetPhysicalPage(new VSMPageOffset({ x: 52, y: 36 }), PageTable).bAnyLODValid
            ).to.equal(true);
        });

        it("rejects out-of-range virtual page addresses (VirtualToPhysicalPage)", function () {
            const PageTable = makePageTable({
                "128,0": ShadowEncodePageTable({ x: 1, y: 1 }, true, false)
            });
            const LevelOffset = CalcPageTableLevelOffset(8192, 0, Uniforms);
            const PhysicalPageAddress: UInt2 = { x: 0, y: 0 };

            expect(
                VirtualToPhysicalPage(
                    LevelOffset,
                    0,
                    { x: 0, y: 0 },
                    PhysicalPageAddress,
                    Uniforms,
                    PageTable
                )
            ).to.equal(true);
            isEqualInt2(PhysicalPageAddress, 1, 1);

            const OutOfRange: UInt2 = { x: 0, y: 0 };
            expect(
                VirtualToPhysicalPage(
                    LevelOffset,
                    0,
                    { x: 128, y: 0 },
                    OutOfRange,
                    Uniforms,
                    PageTable
                )
            ).to.equal(false);
            // level 1 has 64 pages per side
            expect(
                VirtualToPhysicalPage(
                    LevelOffset,
                    1,
                    { x: 64, y: 0 },
                    OutOfRange,
                    Uniforms,
                    PageTable
                )
            ).to.equal(false);
        });

        it("gathers the page info (pack / unpack)", function () {
            expect(PackPageInfo({ ViewId: 5, bStaticPage: true })).to.equal((1 << 16) | 5);
            expect(PackPageInfo({ ViewId: 5, bStaticPage: false })).to.equal(5);
            expect(UnpackPageInfo((1 << 16) | 5)).to.deep.equal({ ViewId: 5, bStaticPage: true });
            expect(UnpackPageInfo(0xffff)).to.deep.equal({ ViewId: 0xffff, bStaticPage: false });
        });

        it("returns page flags through the lookup (PageAccessCommon.ush:299-302)", function () {
            const PageFlags = (Address: UInt2) =>
                Address.x === 53 && Address.y === 36
                    ? VSM_FLAG_ALLOCATED | VSM_FLAG_PRIMARY_REQUEST
                    : 0;
            expect(
                VirtualShadowMapGetPageFlag(new VSMPageOffset({ x: 53, y: 36 }), PageFlags)
            ).to.equal(VSM_FLAG_ALLOCATED | VSM_FLAG_PRIMARY_REQUEST);
            expect(
                VirtualShadowMapGetPageFlag(new VSMPageOffset({ x: 0, y: 0 }), PageFlags)
            ).to.equal(0);
        });
    });

    describe("FShadowPageTranslationResult (PageAccessCommon.ush:347-371)", function () {
        it("resolves the best mapped mip for a single page shadow map", function () {
            const PageTable = makePageTable({
                // single page map id 4660 -> level offset (52, 36); the page address is ignored
                // for single page shadow maps, so the lookup texel is (52, 36)
                "52,36": ShadowEncodePageTable({ x: 10, y: 20 }, true, false)
            });
            const Result = ShadowVirtualToPhysicalUV(
                VirtualShadowMapHandle.MakeFromId(4660),
                { X: 0.5, Y: 0.5 },
                0,
                Uniforms,
                PageTable
            );
            expect(Result.bValid).to.equal(true);
            // single page shadow maps are always resolved at the last mip
            expect(Result.LODOffset).to.equal(VSM_MAX_MIP_LEVELS - 1);
            // 0.5 * CalcLevelDimsTexels(7) = 0.5 * 128 = 64
            expect(Result.VirtualTexelAddressFloat).to.deep.equal({ X: 64, Y: 64 });
            isEqualInt2(Result.VirtualTexelAddress, 64, 64);
            // 10 * 128 + (64 & 127) = 1344, 20 * 128 + 64 = 2624
            isEqualInt2(Result.PhysicalTexelAddress, 1344, 2624);
        });

        it("adds the mapped LOD offset for full shadow maps", function () {
            const PageTable = makePageTable({
                // full map id 8192 -> level offset (128, 0); UV (0,0) -> page (0,0)
                "128,0": ShadowEncodePageTable({ x: 1, y: 2 }, 2)
            });
            const Result = ShadowVirtualToPhysicalUV(
                VirtualShadowMapHandle.MakeFromId(8192),
                { X: 0, Y: 0 },
                0,
                Uniforms,
                PageTable
            );
            expect(Result.bValid).to.equal(true);
            expect(Result.LODOffset).to.equal(2);
            // 0 * CalcLevelDimsTexels(2) = 0
            expect(Result.VirtualTexelAddressFloat).to.deep.equal({ X: 0, Y: 0 });
            // physical page (1, 2) * 128 + 0
            isEqualInt2(Result.PhysicalTexelAddress, 128, 256);
        });
    });

    describe("array indices and flag testing", function () {
        it("returns the static cache / HZB array indices (PageAccessCommon.ush:395-403)", function () {
            expect(GetVirtualShadowMapStaticArrayIndex(Uniforms)).to.equal(1);
            expect(GetVirtualShadowMapHZBArrayIndex(true, Uniforms)).to.equal(1);
            expect(GetVirtualShadowMapHZBArrayIndex(false, Uniforms)).to.equal(0);
        });

        it("implements TestPageFlagMask's any/all split (PageOverlap.ush:75-85)", function () {
            // AnyMask passes (allocated), no AllMask bits requested.
            expect(TestPageFlagMask(VSM_FLAG_ALLOCATED, VSM_FLAG_ALLOCATED)).to.equal(true);
            // AnyMask has no matching bit -> fail.
            expect(TestPageFlagMask(VSM_FLAG_DETAIL_GEOMETRY, VSM_FLAG_ALLOCATED)).to.equal(false);
            // AnyMask passes but the AllMask (detail|primary) is only partially set -> fail.
            expect(
                TestPageFlagMask(
                    VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY,
                    VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_PRIMARY_REQUEST
                )
            ).to.equal(false);
            // Both AllMask bits set -> pass.
            expect(
                TestPageFlagMask(
                    VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_PRIMARY_REQUEST,
                    VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_PRIMARY_REQUEST
                )
            ).to.equal(true);
        });
    });
});

function isEqualInt2(Actual: UInt2, ExpectedX: number, ExpectedY: number): void {
    expect(Actual.x).to.equal(ExpectedX);
    expect(Actual.y).to.equal(ExpectedY);
}
