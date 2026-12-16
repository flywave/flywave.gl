/* Copyright (C) 2025 flywave.gl contributors */

/**
 * TS mirror of `FVirtualShadowMapProjectionShaderData` plus its 368-byte GPU packing.
 *
 * Ported from Unreal Engine 5.8.4:
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.h:100-144
 *     (the C++ struct and its `sizeof == VSM_PSD_STRIDE` static_assert)
 *   - Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapProjectionStructs.ush
 *     (`DecodeVirtualShadowMapProjectionData`, offsets, `VSM_PSD_STRIDE`)
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.cpp:869-885
 *     (`CalcTranslatedWorldToShadowUVMatrix` / `...NormalMatrix`)
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.cpp:891-899
 *     (`FVirtualShadowMapProjectionShaderData::PackCullingViewId`)
 *   - Engine/Shaders/Shared/LightDefinitions.h:5 (`LIGHT_TYPE_DIRECTIONAL == 0`)
 *
 * Byte layout: the packing follows the *decode order* of
 * `DecodeVirtualShadowMapProjectionData` (VirtualShadowMapProjectionStructs.ush:58-131), which also
 * matches the natural C++ struct layout and its 368-byte size. See the note on
 * VSM_PSD_OFFSET_LIGHT_TYPE / VSM_PSD_OFFSET_RESOLUTION_LOD_BIAS below: the two numeric macros in
 * the .ush are 48 bytes smaller than the actual 5.8.4 layout (they are stale; the `checkSlow`s
 * that compare them are compiled out). The decode order is what the shader really executes, so it
 * is the authority for the packing.
 */

import { FDFVector3 } from "./ue-math/DoubleFloat";
import { Matrix } from "./ue-math/Matrix";
import { type IntPoint, type Vector, type Vector2D } from "./ue-math/Vector";
import {
    VSM_PACKED_CLIP_LEVEL_BIAS,
    VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE,
    VSM_PROJ_FLAG_HAS_PREFILTERED_DISTANT,
    VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL,
    VSM_PROJ_FLAG_UNCACHED,
    VSM_PROJ_FLAG_UNREFERENCED,
    VSM_PROJ_FLAG_USE_RECEIVER_MASK,
    VSM_PSD_STRIDE
} from "./VirtualShadowMapDefinitions";
import { type VirtualShadowMapHandle } from "./VirtualShadowMapPageAccess";

/**
 * VirtualShadowMapProjectionStructs.ush:10-11 — declared values.
 *
 * NOTE: for the 5.8.4 struct these offsets are stale by 48 bytes (see the file header). They are
 * exported verbatim because the task is a line-by-line port; the packing uses the offsets derived
 * from the decode order (`VSM_PSD_DECODE_OFFSET_*`).
 */
export const VSM_PSD_OFFSET_RESOLUTION_LOD_BIAS = 252;
export const VSM_PSD_OFFSET_LIGHT_TYPE = 220;

/**
 * Byte offsets produced by walking `DecodeVirtualShadowMapProjectionData` (and by the C++ struct's
 * natural layout). Kept private to this module's packing functions but exported for the tests that
 * pin the layout.
 */
export const VSM_PSD_DECODE_OFFSET_SHADOW_VIEW_TO_CLIP = 0;
export const VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV = 64;
export const VSM_PSD_DECODE_OFFSET_SHADOW_UV_TO_TRANSLATED_WORLD = 128;
export const VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV_NORMAL = 192;
export const VSM_PSD_DECODE_OFFSET_LIGHT_DIRECTION = 256;
export const VSM_PSD_DECODE_OFFSET_LIGHT_TYPE = 268;
export const VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_HIGH = 272;
export const VSM_PSD_DECODE_OFFSET_LIGHT_RADIUS = 284;
export const VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_LOW = 288;
export const VSM_PSD_DECODE_OFFSET_RESOLUTION_LOD_BIAS = 300;
export const VSM_PSD_DECODE_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET = 304;
export const VSM_PSD_DECODE_OFFSET_LIGHT_SOURCE_RADIUS = 316;
export const VSM_PSD_DECODE_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET = 320;
export const VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL = 328;
export const VSM_PSD_DECODE_OFFSET_PACKED_CULLING_VIEW_ID = 332;
export const VSM_PSD_DECODE_OFFSET_FLAGS = 336;
export const VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL_WPO_DISTANCE = 340;
export const VSM_PSD_DECODE_OFFSET_TEXEL_DITHER_SCALE = 344;
export const VSM_PSD_DECODE_OFFSET_MIN_MIP_LEVEL = 348;
export const VSM_PSD_DECODE_OFFSET_LIGHT_ID = 352;
export const VSM_PSD_DECODE_OFFSET_DYNAMIC_DEPTH_CULL_RANGE = 356;
/** Trailing padding before the 368-byte stride (`sizeof` alignment of the last FVector2f). */
export const VSM_PSD_DECODE_OFFSET_END = 364;

/** ELightComponentType::LightType_Directional (SceneTypes.h:97 via LightDefinitions.h:5) */
export const LightType_Directional = 0;

/**
 * Roughly the same structure as in VirtualShadowMapArray.h, with some logic around LWC values
 * (VirtualShadowMapProjectionStructs.ush:14-56).
 *
 * The float-typed members hold float32 values (they are float in UE); the matrices are float32
 * upconverted to double, matching the `FMatrix44f` fields.
 */
export interface VirtualShadowMapProjectionShaderData {
    ShadowViewToClipMatrix: Matrix;
    TranslatedWorldToShadowUVMatrix: Matrix;
    ShadowUVToTranslatedWorldMatrix: Matrix;
    TranslatedWorldToShadowUVNormalMatrix: Matrix;

    LightDirection: Vector; // float3
    LightType: number; // uint

    PreViewTranslationHigh: Vector; // float3
    LightRadius: number;

    PreViewTranslationLow: Vector; // float3
    /** Slightly different meaning for clipmaps (includes camera pixel size scaling stuff) and local lights (raw bias). */
    ResolutionLodBias: number;

    ClipmapWorldOriginOffset: Vector; // float3
    LightSourceRadius: number;

    ClipmapCornerRelativeOffset: IntPoint;

    /**
     * Packed ClipmapLevel, ClipmapLevelCountRemaining and ClipmapLevelIndex, -1 if not a clipmap
     * See PackClipmapLevelAndCount for packing.
     */
    ClipmapLevel_ClipmapLevelCountRemaining: number;

    /** See PackCullingViewId for details */
    PackedCullingViewId: number;

    Flags: number;
    /** This clipmap level should allow WPO if this value is less than InstanceWPODisableDistanceSquared */
    ClipmapLevelWPODistanceDisableThresholdSquared: number;
    TexelDitherScale: number;

    MinMipLevel: number;

    LightId: number;

    DynamicDepthCullRange: Vector2D;
}

/** Converts every element to float32, i.e. `FMatrix44f(FMatrix)`. */
export function matrix44f(M: Matrix): Matrix {
    return new Matrix(M.M.map(row => row.map(value => Math.fround(value))));
}

function vector3f(V: Vector): Vector {
    return { X: Math.fround(V.X), Y: Math.fround(V.Y), Z: Math.fround(V.Z) };
}

/**
 * FVirtualShadowMapProjectionShaderData::PackCullingViewId
 * (VirtualShadowMapArray.cpp:891-899 / .h:142).
 *
 * `check(SceneRendererPrimaryViewId >= -1 && < ((1 << 16) - 1))` and `check(PersistentViewId.Index
 * >= -1)` are active `check`s in C++; they are kept as comments because TS call sites pass plain
 * numbers.
 */
export function PackCullingViewId(
    SceneRendererPrimaryViewId: number,
    PersistentViewIdIndex: number
): number {
    // TODO: define constants
    // check(SceneRendererPrimaryViewId >= -1 && SceneRendererPrimaryViewId < ((1 << 16u) - 1));
    // check(PersistentViewId.Index >= -1);
    // Pack such that invalid == 0
    return (((SceneRendererPrimaryViewId + 1) << 16) | (PersistentViewIdIndex + 1)) >>> 0;
}

/**
 * CalcTranslatedWorldToShadowUVMatrix (VirtualShadowMapArray.cpp:869-877).
 *
 * Row-vector convention, as everywhere else in UE.
 */
export function CalcTranslatedWorldToShadowUVMatrix(
    TranslatedWorldToShadowView: Matrix,
    ViewToClip: Matrix
): Matrix {
    const TranslatedWorldToShadowClip = TranslatedWorldToShadowView.multiply(ViewToClip);
    const ScaleAndBiasToSmUV = scaleMatrixXYZ(0.5, -0.5, 1.0).multiply(
        translationMatrixXYZ(0.5, 0.5, 0.0)
    );
    const TranslatedWorldToShadowUv = TranslatedWorldToShadowClip.multiply(ScaleAndBiasToSmUV);
    return TranslatedWorldToShadowUv;
}

/** CalcTranslatedWorldToShadowUVNormalMatrix (VirtualShadowMapArray.cpp:879-885). */
export function CalcTranslatedWorldToShadowUVNormalMatrix(
    TranslatedWorldToShadowView: Matrix,
    ViewToClip: Matrix
): Matrix {
    return CalcTranslatedWorldToShadowUVMatrix(TranslatedWorldToShadowView, ViewToClip)
        .getTransposed()
        .inverse();
}

/** FScaleMatrix (ScaleMatrix.h:70-81) built from three literals. */
function scaleMatrixXYZ(X: number, Y: number, Z: number): Matrix {
    return new Matrix([
        [X, 0.0, 0.0, 0.0],
        [0.0, Y, 0.0, 0.0],
        [0.0, 0.0, Z, 0.0],
        [0.0, 0.0, 0.0, 1.0]
    ]);
}

/** FTranslationMatrix (TranslationMatrix.h:37-45) built from three literals. */
function translationMatrixXYZ(X: number, Y: number, Z: number): Matrix {
    return new Matrix([
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [X, Y, Z, 1.0]
    ]);
}

/**
 * Packs one `FVirtualShadowMapProjectionShaderData` in the layout read by
 * `DecodeVirtualShadowMapProjectionData` (VirtualShadowMapProjectionStructs.ush:58-131).
 *
 * Little-endian, like the native structs on supported platforms.
 */
export function packVirtualShadowMapProjectionShaderData(
    Data: VirtualShadowMapProjectionShaderData
): ArrayBuffer {
    const Buffer = new ArrayBuffer(VSM_PSD_STRIDE);
    const View = new DataView(Buffer);

    writeMatrix(View, VSM_PSD_DECODE_OFFSET_SHADOW_VIEW_TO_CLIP, Data.ShadowViewToClipMatrix);
    writeMatrix(
        View,
        VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV,
        Data.TranslatedWorldToShadowUVMatrix
    );
    writeMatrix(
        View,
        VSM_PSD_DECODE_OFFSET_SHADOW_UV_TO_TRANSLATED_WORLD,
        Data.ShadowUVToTranslatedWorldMatrix
    );
    writeMatrix(
        View,
        VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV_NORMAL,
        Data.TranslatedWorldToShadowUVNormalMatrix
    );

    // NOTE: Stick with struct-element-sized loads for the moment since we may only be using subsets
    // of the data in the calling code and we want to ensure the compiler has simple DCE options.
    writeVector3(View, VSM_PSD_DECODE_OFFSET_LIGHT_DIRECTION, Data.LightDirection);
    View.setUint32(VSM_PSD_DECODE_OFFSET_LIGHT_TYPE, Data.LightType >>> 0, true);

    writeVector3(
        View,
        VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_HIGH,
        Data.PreViewTranslationHigh
    );
    View.setFloat32(VSM_PSD_DECODE_OFFSET_LIGHT_RADIUS, Data.LightRadius, true);

    writeVector3(View, VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_LOW, Data.PreViewTranslationLow);
    View.setFloat32(VSM_PSD_DECODE_OFFSET_RESOLUTION_LOD_BIAS, Data.ResolutionLodBias, true);

    writeVector3(
        View,
        VSM_PSD_DECODE_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET,
        Data.ClipmapWorldOriginOffset
    );
    View.setFloat32(VSM_PSD_DECODE_OFFSET_LIGHT_SOURCE_RADIUS, Data.LightSourceRadius, true);

    View.setInt32(
        VSM_PSD_DECODE_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET,
        Data.ClipmapCornerRelativeOffset.X,
        true
    );
    View.setInt32(
        VSM_PSD_DECODE_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET + 4,
        Data.ClipmapCornerRelativeOffset.Y,
        true
    );

    View.setUint32(
        VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL,
        Data.ClipmapLevel_ClipmapLevelCountRemaining >>> 0,
        true
    );
    View.setUint32(
        VSM_PSD_DECODE_OFFSET_PACKED_CULLING_VIEW_ID,
        Data.PackedCullingViewId >>> 0,
        true
    );

    View.setUint32(VSM_PSD_DECODE_OFFSET_FLAGS, Data.Flags >>> 0, true);
    View.setFloat32(
        VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL_WPO_DISTANCE,
        Data.ClipmapLevelWPODistanceDisableThresholdSquared,
        true
    );

    View.setFloat32(VSM_PSD_DECODE_OFFSET_TEXEL_DITHER_SCALE, Data.TexelDitherScale, true);
    View.setUint32(VSM_PSD_DECODE_OFFSET_MIN_MIP_LEVEL, Data.MinMipLevel >>> 0, true);

    View.setInt32(VSM_PSD_DECODE_OFFSET_LIGHT_ID, Data.LightId, true);

    View.setFloat32(
        VSM_PSD_DECODE_OFFSET_DYNAMIC_DEPTH_CULL_RANGE,
        Data.DynamicDepthCullRange.X,
        true
    );
    View.setFloat32(
        VSM_PSD_DECODE_OFFSET_DYNAMIC_DEPTH_CULL_RANGE + 4,
        Data.DynamicDepthCullRange.Y,
        true
    );

    return Buffer;
}

/**
 * Decodes one `FVirtualShadowMapProjectionShaderData` exactly like
 * `DecodeVirtualShadowMapProjectionData` (VirtualShadowMapProjectionStructs.ush:58-131).
 *
 * Used by the tests to prove that the packing and the shader decode agree; the values produced are
 * the float32 values that the shader would see.
 */
export function decodeVirtualShadowMapProjectionShaderData(
    Buffer: ArrayBuffer,
    VirtualShadowMapHandle: VirtualShadowMapHandle
): VirtualShadowMapProjectionShaderData {
    const View = new DataView(Buffer);
    const VSMOffset = VirtualShadowMapHandle.GetDataIndex() * VSM_PSD_STRIDE;

    const Result: VirtualShadowMapProjectionShaderData = {
        ShadowViewToClipMatrix: readMatrix(
            View,
            VSMOffset + VSM_PSD_DECODE_OFFSET_SHADOW_VIEW_TO_CLIP
        ),
        TranslatedWorldToShadowUVMatrix: readMatrix(
            View,
            VSMOffset + VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV
        ),
        ShadowUVToTranslatedWorldMatrix: readMatrix(
            View,
            VSMOffset + VSM_PSD_DECODE_OFFSET_SHADOW_UV_TO_TRANSLATED_WORLD
        ),
        TranslatedWorldToShadowUVNormalMatrix: readMatrix(
            View,
            VSMOffset + VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV_NORMAL
        ),
        LightDirection: readVector3(View, VSMOffset + VSM_PSD_DECODE_OFFSET_LIGHT_DIRECTION),
        LightType: View.getUint32(VSMOffset + VSM_PSD_DECODE_OFFSET_LIGHT_TYPE, true),
        PreViewTranslationHigh: readVector3(
            View,
            VSMOffset + VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_HIGH
        ),
        LightRadius: View.getFloat32(VSMOffset + VSM_PSD_DECODE_OFFSET_LIGHT_RADIUS, true),
        PreViewTranslationLow: readVector3(
            View,
            VSMOffset + VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_LOW
        ),
        ResolutionLodBias: View.getFloat32(
            VSMOffset + VSM_PSD_DECODE_OFFSET_RESOLUTION_LOD_BIAS,
            true
        ),
        ClipmapWorldOriginOffset: readVector3(
            View,
            VSMOffset + VSM_PSD_DECODE_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET
        ),
        LightSourceRadius: View.getFloat32(
            VSMOffset + VSM_PSD_DECODE_OFFSET_LIGHT_SOURCE_RADIUS,
            true
        ),
        ClipmapCornerRelativeOffset: {
            X: View.getInt32(
                VSMOffset + VSM_PSD_DECODE_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET,
                true
            ),
            Y: View.getInt32(
                VSMOffset + VSM_PSD_DECODE_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET + 4,
                true
            )
        },
        ClipmapLevel_ClipmapLevelCountRemaining: View.getUint32(
            VSMOffset + VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL,
            true
        ),
        PackedCullingViewId: View.getUint32(
            VSMOffset + VSM_PSD_DECODE_OFFSET_PACKED_CULLING_VIEW_ID,
            true
        ),
        Flags: View.getUint32(VSMOffset + VSM_PSD_DECODE_OFFSET_FLAGS, true),
        ClipmapLevelWPODistanceDisableThresholdSquared: View.getFloat32(
            VSMOffset + VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL_WPO_DISTANCE,
            true
        ),
        TexelDitherScale: View.getFloat32(
            VSMOffset + VSM_PSD_DECODE_OFFSET_TEXEL_DITHER_SCALE,
            true
        ),
        MinMipLevel: View.getUint32(VSMOffset + VSM_PSD_DECODE_OFFSET_MIN_MIP_LEVEL, true),
        LightId: View.getInt32(VSMOffset + VSM_PSD_DECODE_OFFSET_LIGHT_ID, true),
        DynamicDepthCullRange: {
            X: View.getFloat32(VSMOffset + VSM_PSD_DECODE_OFFSET_DYNAMIC_DEPTH_CULL_RANGE, true),
            Y: View.getFloat32(VSMOffset + VSM_PSD_DECODE_OFFSET_DYNAMIC_DEPTH_CULL_RANGE + 4, true)
        }
    };

    return Result;
}

/**
 * The packed clipmap fields decoded with the shader's own arithmetic
 * (VirtualShadowMapProjectionStructs.ush:90-103).
 */
export function decodePackedClipmapLevel(ClipmapLevel_ClipmapLevelCountRemaining: number): {
    ClipmapLevel: number;
    ClipmapLevelCountRemaining: number;
    ClipmapLevelIndex: number;
} {
    if ((ClipmapLevel_ClipmapLevelCountRemaining | 0) !== -1) {
        return {
            ClipmapLevel:
                (ClipmapLevel_ClipmapLevelCountRemaining >>> 16) - VSM_PACKED_CLIP_LEVEL_BIAS,
            ClipmapLevelCountRemaining: ClipmapLevel_ClipmapLevelCountRemaining & 0xff,
            ClipmapLevelIndex: (ClipmapLevel_ClipmapLevelCountRemaining >>> 8) & 0xff
        };
    }

    return {
        ClipmapLevel: VSM_PACKED_CLIP_LEVEL_BIAS,
        ClipmapLevelCountRemaining: -1,
        ClipmapLevelIndex: 0
    };
}

/** Decodes the derived booleans from `Flags` (VirtualShadowMapProjectionStructs.ush:123-128). */
export function decodeProjectionFlags(Flags: number): {
    bUnCached: boolean;
    bUnreferenced: boolean;
    bIsCoarseClipLevel: boolean;
    bHasPrefilteredDistant: boolean;
    bUseReceiverMask: boolean;
    bForceCacheDynamicCoarse: boolean;
} {
    return {
        bUnCached: (Flags & VSM_PROJ_FLAG_UNCACHED) !== 0,
        bUnreferenced: (Flags & VSM_PROJ_FLAG_UNREFERENCED) !== 0,
        bIsCoarseClipLevel: (Flags & VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL) !== 0,
        bHasPrefilteredDistant: (Flags & VSM_PROJ_FLAG_HAS_PREFILTERED_DISTANT) !== 0,
        bUseReceiverMask: (Flags & VSM_PROJ_FLAG_USE_RECEIVER_MASK) !== 0,
        bForceCacheDynamicCoarse: (Flags & VSM_PROJ_FLAG_FORCE_CACHE_DYNAMIC_COARSE) !== 0
    };
}

/** Mirrors the `MakeDFVector3(PreViewTranslationHigh, PreViewTranslationLow)` step. */
export function makeDFVector3FromHighLow(High: Vector, Low: Vector): FDFVector3 {
    return new FDFVector3(High, Low);
}

function writeMatrix(View: DataView, Offset: number, M: Matrix): void {
    for (let Row = 0; Row < 4; Row++) {
        for (let Col = 0; Col < 4; Col++) {
            View.setFloat32(Offset + (Row * 4 + Col) * 4, M.M[Row][Col], true);
        }
    }
}

function readMatrix(View: DataView, Offset: number): Matrix {
    const Rows: number[][] = [];
    for (let Row = 0; Row < 4; Row++) {
        const RowValues: number[] = [];
        for (let Col = 0; Col < 4; Col++) {
            RowValues.push(View.getFloat32(Offset + (Row * 4 + Col) * 4, true));
        }
        Rows.push(RowValues);
    }
    return new Matrix(Rows);
}

function writeVector3(View: DataView, Offset: number, V: Vector): void {
    View.setFloat32(Offset, V.X, true);
    View.setFloat32(Offset + 4, V.Y, true);
    View.setFloat32(Offset + 8, V.Z, true);
}

function readVector3(View: DataView, Offset: number): Vector {
    return {
        X: View.getFloat32(Offset, true),
        Y: View.getFloat32(Offset + 4, true),
        Z: View.getFloat32(Offset + 8, true)
    };
}

/** Re-exported for callers that build a struct field by field. */
export { vector3f };
