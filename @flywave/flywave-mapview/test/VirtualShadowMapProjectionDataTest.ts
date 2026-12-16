/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import { Matrix } from "../src/composing/vsm/ue-math/Matrix";
import { FLT_MAX } from "../src/composing/vsm/ue-math/UnrealMathUtility";
import {
    VSM_PACKED_CLIP_LEVEL_BIAS,
    VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE,
    VSM_PROJ_FLAG_HAS_PREFILTERED_DISTANT,
    VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL,
    VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW,
    VSM_PROJ_FLAG_UNCACHED,
    VSM_PROJ_FLAG_UNREFERENCED,
    VSM_PROJ_FLAG_USE_RECEIVER_MASK,
    VSM_PSD_STRIDE
} from "../src/composing/vsm/VirtualShadowMapDefinitions";
import { VirtualShadowMapHandle } from "../src/composing/vsm/VirtualShadowMapPageAccess";
import {
    type VirtualShadowMapProjectionShaderData,
    CalcTranslatedWorldToShadowUVMatrix,
    CalcTranslatedWorldToShadowUVNormalMatrix,
    decodePackedClipmapLevel,
    decodeProjectionFlags,
    decodeVirtualShadowMapProjectionShaderData,
    PackCullingViewId,
    packVirtualShadowMapProjectionShaderData,
    VSM_PSD_DECODE_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET,
    VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL,
    VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL_WPO_DISTANCE,
    VSM_PSD_DECODE_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET,
    VSM_PSD_DECODE_OFFSET_DYNAMIC_DEPTH_CULL_RANGE,
    VSM_PSD_DECODE_OFFSET_END,
    VSM_PSD_DECODE_OFFSET_FLAGS,
    VSM_PSD_DECODE_OFFSET_LIGHT_DIRECTION,
    VSM_PSD_DECODE_OFFSET_LIGHT_ID,
    VSM_PSD_DECODE_OFFSET_LIGHT_RADIUS,
    VSM_PSD_DECODE_OFFSET_LIGHT_SOURCE_RADIUS,
    VSM_PSD_DECODE_OFFSET_LIGHT_TYPE,
    VSM_PSD_DECODE_OFFSET_MIN_MIP_LEVEL,
    VSM_PSD_DECODE_OFFSET_PACKED_CULLING_VIEW_ID,
    VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_HIGH,
    VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_LOW,
    VSM_PSD_DECODE_OFFSET_RESOLUTION_LOD_BIAS,
    VSM_PSD_DECODE_OFFSET_SHADOW_UV_TO_TRANSLATED_WORLD,
    VSM_PSD_DECODE_OFFSET_SHADOW_VIEW_TO_CLIP,
    VSM_PSD_DECODE_OFFSET_TEXEL_DITHER_SCALE,
    VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV,
    VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV_NORMAL,
    VSM_PSD_OFFSET_LIGHT_TYPE,
    VSM_PSD_OFFSET_RESOLUTION_LOD_BIAS
} from "../src/composing/vsm/VirtualShadowMapProjectionData";

/**
 * Byte offsets come from walking DecodeVirtualShadowMapProjectionData
 * (VirtualShadowMapProjectionStructs.ush:58-131) and from the natural layout of the C++ struct,
 * whose size is asserted to be VSM_PSD_STRIDE (VirtualShadowMapArray.h:144). The two named macros
 * in the .ush (VSM_PSD_OFFSET_LIGHT_TYPE == 220, VSM_PSD_OFFSET_RESOLUTION_LOD_BIAS == 252) are 48
 * bytes smaller than the actual 5.8.4 layout; the decode order is what the shader executes and is
 * therefore what is pinned here.
 */
describe("VirtualShadowMapProjectionData", function () {
    it("keeps the stride and the declared offset macros (ProjectionStructs.ush:10-11)", function () {
        expect(VSM_PSD_STRIDE).to.equal(368);
        expect(VSM_PSD_OFFSET_LIGHT_TYPE).to.equal(220);
        expect(VSM_PSD_OFFSET_RESOLUTION_LOD_BIAS).to.equal(252);
    });

    it("lays out the fields in decode order with a 368 byte stride", function () {
        expect(VSM_PSD_DECODE_OFFSET_SHADOW_VIEW_TO_CLIP).to.equal(0);
        expect(VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV).to.equal(64);
        expect(VSM_PSD_DECODE_OFFSET_SHADOW_UV_TO_TRANSLATED_WORLD).to.equal(128);
        expect(VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV_NORMAL).to.equal(192);
        expect(VSM_PSD_DECODE_OFFSET_LIGHT_DIRECTION).to.equal(256);
        expect(VSM_PSD_DECODE_OFFSET_LIGHT_TYPE).to.equal(268);
        expect(VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_HIGH).to.equal(272);
        expect(VSM_PSD_DECODE_OFFSET_LIGHT_RADIUS).to.equal(284);
        expect(VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_LOW).to.equal(288);
        expect(VSM_PSD_DECODE_OFFSET_RESOLUTION_LOD_BIAS).to.equal(300);
        expect(VSM_PSD_DECODE_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET).to.equal(304);
        expect(VSM_PSD_DECODE_OFFSET_LIGHT_SOURCE_RADIUS).to.equal(316);
        expect(VSM_PSD_DECODE_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET).to.equal(320);
        expect(VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL).to.equal(328);
        expect(VSM_PSD_DECODE_OFFSET_PACKED_CULLING_VIEW_ID).to.equal(332);
        expect(VSM_PSD_DECODE_OFFSET_FLAGS).to.equal(336);
        expect(VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL_WPO_DISTANCE).to.equal(340);
        expect(VSM_PSD_DECODE_OFFSET_TEXEL_DITHER_SCALE).to.equal(344);
        expect(VSM_PSD_DECODE_OFFSET_MIN_MIP_LEVEL).to.equal(348);
        expect(VSM_PSD_DECODE_OFFSET_LIGHT_ID).to.equal(352);
        expect(VSM_PSD_DECODE_OFFSET_DYNAMIC_DEPTH_CULL_RANGE).to.equal(356);
        expect(VSM_PSD_DECODE_OFFSET_END).to.equal(364);
    });

    it("packs row-major matrices and reads them back", function () {
        const Data = makeProjectionShaderData();
        const Buffer = packVirtualShadowMapProjectionShaderData(Data);
        // VSM_PSD_STRIDE is 16 * 23; pinned as a literal here on purpose.
        expect(Buffer.byteLength).to.equal(368);

        const View = new DataView(Buffer);
        // First matrix occupies bytes [0, 64), row-major: 1,2,3,4 / 5,6,7,8 / ...
        for (let Index = 0; Index < 16; Index++) {
            expect(View.getFloat32(Index * 4, true)).to.equal(Index + 1);
        }
        // Field offsets used by the shader decode.
        expect(View.getUint32(VSM_PSD_DECODE_OFFSET_LIGHT_TYPE, true)).to.equal(2);
        expect(View.getFloat32(VSM_PSD_DECODE_OFFSET_RESOLUTION_LOD_BIAS, true)).to.equal(1.5);
        expect(View.getFloat32(VSM_PSD_DECODE_OFFSET_LIGHT_RADIUS, true)).to.equal(12.5);
        expect(View.getFloat32(VSM_PSD_DECODE_OFFSET_LIGHT_SOURCE_RADIUS, true)).to.equal(8.25);
        expect(View.getInt32(VSM_PSD_DECODE_OFFSET_LIGHT_ID, true)).to.equal(7);
        // The trailing 4 bytes are padding and must stay zero.
        expect(View.getUint32(VSM_PSD_DECODE_OFFSET_END, true)).to.equal(0);
    });

    it("decodes back to the packed values through the shader decode order", function () {
        const Data = makeProjectionShaderData();
        const Buffer = packVirtualShadowMapProjectionShaderData(Data);
        // Use handle id 0 so the VSMOffset is 0.
        const Decoded = decodeVirtualShadowMapProjectionShaderData(
            Buffer,
            VirtualShadowMapHandle.MakeFromId(0)
        );

        expect(Decoded.ShadowViewToClipMatrix.M).to.deep.equal(Data.ShadowViewToClipMatrix.M);
        expect(Decoded.TranslatedWorldToShadowUVMatrix.M).to.deep.equal(
            Data.TranslatedWorldToShadowUVMatrix.M
        );
        expect(Decoded.ShadowUVToTranslatedWorldMatrix.M).to.deep.equal(
            Data.ShadowUVToTranslatedWorldMatrix.M
        );
        expect(Decoded.TranslatedWorldToShadowUVNormalMatrix.M).to.deep.equal(
            Data.TranslatedWorldToShadowUVNormalMatrix.M
        );

        expect(Decoded.LightDirection).to.deep.equal({ X: 0.25, Y: -0.5, Z: 0.75 });
        expect(Decoded.LightType).to.equal(2);
        expect(Decoded.PreViewTranslationHigh).to.deep.equal({ X: 1024, Y: -2048, Z: 3072 });
        expect(Decoded.LightRadius).to.equal(12.5);
        expect(Decoded.PreViewTranslationLow).to.deep.equal({ X: 0.5, Y: -0.25, Z: 0.125 });
        expect(Decoded.ResolutionLodBias).to.equal(1.5);
        expect(Decoded.ClipmapWorldOriginOffset).to.deep.equal({ X: 16, Y: 32, Z: 64 });
        expect(Decoded.LightSourceRadius).to.equal(8.25);
        expect(Decoded.ClipmapCornerRelativeOffset).to.deep.equal(Data.ClipmapCornerRelativeOffset);
        expect(Decoded.ClipmapLevel_ClipmapLevelCountRemaining).to.equal(67502597);
        expect(Decoded.PackedCullingViewId).to.equal(262152);
        expect(Decoded.Flags).to.equal(32);
        expect(Decoded.ClipmapLevelWPODistanceDisableThresholdSquared).to.equal(64);
        expect(Decoded.TexelDitherScale).to.equal(2);
        expect(Decoded.MinMipLevel).to.equal(3);
        expect(Decoded.LightId).to.equal(7);
        expect(Decoded.DynamicDepthCullRange.Y).to.equal(FLT_MAX);
        expect(Decoded.DynamicDepthCullRange.X).to.equal(0.125);
    });

    it("addresses struct N at N * VSM_PSD_STRIDE", function () {
        const First = new Uint8Array(
            packVirtualShadowMapProjectionShaderData(makeProjectionShaderData())
        );
        const SecondData = makeProjectionShaderData();
        SecondData.LightId = 1234;
        SecondData.LightType = 1;
        const Second = new Uint8Array(packVirtualShadowMapProjectionShaderData(SecondData));

        const Combined = new Uint8Array(First.length + Second.length);
        Combined.set(First, 0);
        Combined.set(Second, First.length);

        const Decoded = decodeVirtualShadowMapProjectionShaderData(
            Combined.buffer,
            VirtualShadowMapHandle.MakeFromId(1)
        );
        expect(Decoded.LightId).to.equal(1234);
        expect(Decoded.LightType).to.equal(1);
    });

    it("packs the culling view id (VirtualShadowMapArray.cpp:891-899)", function () {
        // ((3 + 1) << 16) | (7 + 1)
        expect(PackCullingViewId(3, 7)).to.equal((4 << 16) | 8);
        // Invalid ids pack to zero.
        expect(PackCullingViewId(-1, -1)).to.equal(0);
    });

    it("decodes the packed clipmap level exactly like the shader (ProjectionStructs.ush:90-103)", function () {
        const Packed = ((6 + VSM_PACKED_CLIP_LEVEL_BIAS) << 16) | (2 << 8) | 5;
        expect(decodePackedClipmapLevel(Packed)).to.deep.equal({
            ClipmapLevel: 6,
            ClipmapLevelCountRemaining: 5,
            ClipmapLevelIndex: 2
        });
        // Negative absolute levels are biased by VSM_PACKED_CLIP_LEVEL_BIAS.
        const Negative = ((-2 + VSM_PACKED_CLIP_LEVEL_BIAS) << 16) | 1;
        expect(decodePackedClipmapLevel(Negative).ClipmapLevel).to.equal(-2);
        // -1 is the "not a clipmap" sentinel.
        expect(decodePackedClipmapLevel(0xffffffff)).to.deep.equal({
            ClipmapLevel: VSM_PACKED_CLIP_LEVEL_BIAS,
            ClipmapLevelCountRemaining: -1,
            ClipmapLevelIndex: 0
        });
    });

    it("decodes the derived projection flags (ProjectionStructs.ush:123-128)", function () {
        const Flags =
            VSM_PROJ_FLAG_UNCACHED |
            VSM_PROJ_FLAG_UNREFERENCED |
            VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL |
            VSM_PROJ_FLAG_HAS_PREFILTERED_DISTANT |
            VSM_PROJ_FLAG_USE_RECEIVER_MASK |
            VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE;
        expect(decodeProjectionFlags(Flags)).to.deep.equal({
            bUnCached: true,
            bUnreferenced: true,
            bIsCoarseClipLevel: true,
            bHasPrefilteredDistant: true,
            bUseReceiverMask: true,
            bForceCacheDynamicCoarse: true
        });
        expect(decodeProjectionFlags(VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW)).to.deep.equal({
            bUnCached: false,
            bUnreferenced: false,
            bIsCoarseClipLevel: false,
            bHasPrefilteredDistant: false,
            bUseReceiverMask: false,
            bForceCacheDynamicCoarse: false
        });
    });

    it("computes the scale/bias UV matrix (VirtualShadowMapArray.cpp:869-877)", function () {
        const Identity = Matrix.identity();
        const Uv = CalcTranslatedWorldToShadowUVMatrix(Identity, Identity);

        // FScaleMatrix(0.5, -0.5, 1) * FTranslationMatrix(0.5, 0.5, 0)
        expect(Uv.M).to.deep.equal([
            [0.5, 0, 0, 0],
            [0, -0.5, 0, 0],
            [0, 0, 1, 0],
            [0.5, 0.5, 0, 1]
        ]);

        // x: [0, 1] -> [0.5, 1]; y is flipped: [0, 1] -> [0.5, 0] (w = 1 adds the bias row)
        expect(Uv.transformPosition({ X: 1, Y: 0, Z: 0 })).to.deep.equal({
            X: 1,
            Y: 0.5,
            Z: 0,
            W: 1
        });
        expect(Uv.transformPosition({ X: -1, Y: 0, Z: 0 })).to.deep.equal({
            X: 0,
            Y: 0.5,
            Z: 0,
            W: 1
        });
        expect(Uv.transformPosition({ X: 0, Y: 1, Z: 0 })).to.deep.equal({
            X: 0.5,
            Y: 0,
            Z: 0,
            W: 1
        });
    });

    it("computes the normal matrix as transpose(inverse(UV)) (VirtualShadowMapArray.cpp:879-885)", function () {
        const Identity = Matrix.identity();
        const Normal = CalcTranslatedWorldToShadowUVNormalMatrix(Identity, Identity);

        // inverse([[0.5,0,0,0],[0,-0.5,0,0],[0,0,1,0],[0.5,0.5,0,1]])
        //   = [[2,0,0,0],[0,-2,0,0],[0,0,1,0],[-1,1,0,1]]
        // transposed = [[2,0,0,-1],[0,-2,0,1],[0,0,1,0],[0,0,0,1]]
        expectMatrixClose(
            Normal,
            [
                [2, 0, 0, -1],
                [0, -2, 0, 1],
                [0, 0, 1, 0],
                [0, 0, 0, 1]
            ],
            1e-9
        );
    });
});

function makeProjectionShaderData(): VirtualShadowMapProjectionShaderData {
    return {
        ShadowViewToClipMatrix: new Matrix([
            [1, 2, 3, 4],
            [5, 6, 7, 8],
            [9, 10, 11, 12],
            [13, 14, 15, 16]
        ]),
        TranslatedWorldToShadowUVMatrix: new Matrix([
            [0.5, 0, 0, 0],
            [0, -0.5, 0, 0],
            [0, 0, 1, 0],
            [0.5, 0.5, 0, 1]
        ]),
        ShadowUVToTranslatedWorldMatrix: new Matrix([
            [2, 0, 0, 0],
            [0, -2, 0, 0],
            [0, 0, 1, 0],
            [-1, 1, 0, 1]
        ]),
        TranslatedWorldToShadowUVNormalMatrix: new Matrix([
            [2, 0, 0, -1],
            [0, -2, 0, 1],
            [0, 0, 1, 0],
            [0, 0, 0, 1]
        ]),
        LightDirection: { X: 0.25, Y: -0.5, Z: 0.75 },
        LightType: 2,
        PreViewTranslationHigh: { X: 1024, Y: -2048, Z: 3072 },
        LightRadius: 12.5,
        PreViewTranslationLow: { X: 0.5, Y: -0.25, Z: 0.125 },
        ResolutionLodBias: 1.5,
        ClipmapWorldOriginOffset: { X: 16, Y: 32, Z: 64 },
        LightSourceRadius: 8.25,
        ClipmapCornerRelativeOffset: { X: 2, Y: -6 },
        ClipmapLevel_ClipmapLevelCountRemaining:
            ((6 + VSM_PACKED_CLIP_LEVEL_BIAS) << 16) | (2 << 8) | 5,
        PackedCullingViewId: (4 << 16) | 8,
        Flags: VSM_PROJ_FLAG_USE_RECEIVER_MASK,
        ClipmapLevelWPODistanceDisableThresholdSquared: 64,
        TexelDitherScale: 2,
        MinMipLevel: 3,
        LightId: 7,
        DynamicDepthCullRange: { X: 0.125, Y: FLT_MAX }
    };
}

function expectMatrixClose(Actual: Matrix, Expected: number[][], Tolerance: number): void {
    for (let Row = 0; Row < 4; Row++) {
        for (let Col = 0; Col < 4; Col++) {
            expect(Actual.M[Row][Col]).to.be.closeTo(Expected[Row][Col], Tolerance);
        }
    }
}
