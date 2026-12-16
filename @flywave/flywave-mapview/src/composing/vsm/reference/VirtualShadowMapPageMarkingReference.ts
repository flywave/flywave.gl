/* Copyright (C) 2025 flywave.gl contributors */

/**
 * CPU twin for verification only; not used at runtime.
 *
 * Line-by-line transcription of the Unreal Engine 5.8.4 Virtual Shadow Map page marking
 * (directional-light scope, phase 2 step T1b):
 *
 *   Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPageMarking.ush
 *     GetBiasedClipmapLevel          :18-39
 *     MarkPageAddress                :56-60
 *     MarkPage                       :82-137
 *     MarkPageDirectional            :139-154
 *   Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPageMarking.usf
 *     InitPositionData               :301-312
 *     GeneratePageFlagsFromPixels    :320-615 (GBuffer input, directional branch)
 *     MarkCoarsePages                :800-873 (directional branch)
 *   Engine/Shaders/Private/VirtualShadowMapProjectionDir Ectional.ush
 *     IsBackfaceToDirectionalLight   :167-173
 *   Engine/Shaders/Private/Common.ush
 *     ConvertFromDeviceZ             :1373-1377
 *     SvPositionToTranslatedWorld    :1507-1512
 *   Engine/Source/Runtime/Engine/Private/SceneView.cpp
 *     CreateInvDeviceZToWorldZTransform :498-565
 *
 * Out of scope and marked `TODO(vsm-deferred)` at the point where UE executes them: local
 * lights, froxels, hair strands, single-layer-water depth, translucency depth, receiver masks,
 * Nanite throttling (`PERMUTATION_THROTTLING`) and the DiaphragmDOF CoC model.
 *
 * Numeric model
 * -------------
 * Every HLSL `float` operation is simulated one operation at a time with `Math.fround`, in the
 * order the source writes it (`a + b + c` is `(a + b) + c`). This matters at page/clipmap-level
 * boundaries: doing the same math in double flips `floor` at exact .5 values. `log2` is the HLSL
 * intrinsic; the CPU value is `Math.fround(Math.log2(x))`, so the GPU's hardware `log2` may
 * differ by an ulp. GPU differential tests therefore use scenes whose level fractions and page
 * fractions stay away from the rounding boundary; the exact-boundary behaviour is pinned by
 * hand-computed CPU cases.
 *
 * Float -> uint/int conversions: HLSL leaves out-of-range conversions undefined, while D3D
 * hardware and WGSL saturate (negative -> 0 for uint, signed saturation for int). The twin uses
 * the saturating result because that is what the GPU kernel does (`u32(f32)`/`i32(f32)`); this
 * only affects values UE would already clamp (`clamp(uint2(...), 0, MaxVirtualAddress)`) or
 * negative page addresses that UE would write out of the texture bounds. The GPU kernel makes
 * the lower bound explicit (`max(v, 0)`) so both sides are deterministic.
 */

import type { IVirtualShadowMapPageMarkingViewData } from "../gpu/VirtualShadowMapPageMarkingKernels";
import { type Vector } from "../ue-math/Vector";
import {
    VSM_FLAG_ALLOCATED,
    VSM_FLAG_DETAIL_GEOMETRY,
    VSM_FLAG_PRIMARY_REQUEST,
    VSM_LOG2_PAGE_SIZE,
    VSM_PAGE_SIZE,
    VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW
} from "../VirtualShadowMapDefinitions";
import { CalcLevelDimsTexels, VirtualShadowMapHandle } from "../VirtualShadowMapPageAccess";
import {
    type VirtualShadowMapProjectionShaderData,
    decodePackedClipmapLevel,
    decodeProjectionFlags,
    decodeVirtualShadowMapProjectionShaderData,
    LightType_Directional
} from "../VirtualShadowMapProjectionData";
import { type VirtualShadowMapPageManagementState } from "./VirtualShadowMapPageManagementState";
import {
    type Int2,
    calcPageOffset,
    getPageTableTexelIndex
} from "./VirtualShadowMapPageTableAccess";

/** Page marking thread group (`SLW_TILE_SIZE_XY`, SingleLayerWaterDefinitions.h:10). */
export const VSM_PAGE_MARKING_THREAD_GROUP_SIZE_XY = 8;
/** Page marking group size of MarkCoarsePages (`VSM_DEFAULT_CS_GROUP_X`, .usf:799). */
export const VSM_PAGE_MARKING_DEFAULT_CS_GROUP_X = 256;

/**
 * `VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_PRIMARY_REQUEST`
 * (VirtualShadowMapPageMarking.ush:104): normal pixel pages are detailed geometry.
 */
export const VSM_PAGE_FLAGS_PIXEL =
    VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_PRIMARY_REQUEST;

/**
 * `VSM_FLAG_ALLOCATED | VSM_FLAG_PRIMARY_REQUEST` (VirtualShadowMapPageMarking.usf:822). Coarse
 * pages do not include detail geometry.
 */
export const VSM_PAGE_FLAGS_COARSE = VSM_FLAG_ALLOCATED | VSM_FLAG_PRIMARY_REQUEST;

/** One `OutPageRequestFlags[texel] = Flags` store (verification hook). */
export interface IVirtualShadowMapPageMarkingWrite {
    texelX: number;
    texelY: number;
    flags: number;
}

/** Per-pixel scene inputs; only the depth is produced by the flywave depth prepass. */
export interface IVirtualShadowMapPageMarkingPixelInputs {
    /** `LookupDeviceZ(PixelPos)` (SceneTexturesCommon.ush:87-93). */
    deviceZAt: (x: number, y: number) => number;
    /**
     * `GBufferData.WorldNormal` (VirtualShadowMapPageMarking.usf:376-377). When omitted the
     * backface branch is equivalent to `r.Shadow.Virtual.CullBackfacingPixels = 0` (the flywave
     * depth prepass does not have a normal buffer; see the report's design decisions).
     */
    worldNormalAt?: (x: number, y: number) => Vector;
    /**
     * `GBufferData.ShadingModelID != SHADINGMODELID_UNLIT` (.usf:379). Defaults to `deviceZ > 0`,
     * the depth-prepass equivalent of "there is visible geometry at this pixel".
     */
    isPixelValidAt?: (x: number, y: number, deviceZ: number) => boolean;
    /** `IsSubsurfaceModel(GBufferData.ShadingModelID)` (.usf:380); default false. */
    isSubsurfaceModelAt?: (x: number, y: number) => boolean;
    /** `IsFirstPerson(GBufferData)` (.usf:381); default false. */
    isFirstPersonAt?: (x: number, y: number) => boolean;
    /**
     * `SceneDepthToCocRadius(SceneDepth)` (VirtualShadowMapProjectionCommon.ush:23-38).
     * Only called when
     * `DOFBiasStrength != 0`; the real DiaphragmDOF CoC model is `TODO(vsm-deferred)`.
     */
    sceneDepthToCocRadius?: (sceneDepth: number) => number;
}

/** Decoded members of FVirtualShadowMapProjectionShaderData this pass consumes. */
export interface IVirtualShadowMapPageMarkingProjectionData {
    shaderData: VirtualShadowMapProjectionShaderData;
    /** `TranslatedWorldToShadowUVMatrix` in row-major order (16 values). */
    translatedWorldToShadowUV: readonly number[];
    preViewTranslationHigh: Vector;
    preViewTranslationLow: Vector;
    clipmapLevel: number;
    clipmapLevelCountRemaining: number;
    bUnreferenced: boolean;
    bIsCoarseClipLevel: boolean;
    bUseReceiverMask: boolean;
    bIsFirstPersonShadow: boolean;
}

/** Shared state of one page-marking frame (decodes the packed ProjectionData buffer). */
export interface IVirtualShadowMapPageMarkingTwinContext {
    state: VirtualShadowMapPageManagementState;
    view: IVirtualShadowMapPageMarkingViewData;
    /** `GetVirtualShadowMapProjectionData(handle)` (ProjectionStructs.ush:133-141). */
    getProjectionData(handle: VirtualShadowMapHandle): IVirtualShadowMapPageMarkingProjectionData;
    /** When non-null, every actual store is appended (verification hook, not UE behaviour). */
    writes: IVirtualShadowMapPageMarkingWrite[] | null;
}

/**
 * Creates the twin context. `projectionData` is the same 368-byte-per-VSM packing the GPU
 * kernel reads (`packVirtualShadowMapProjectionShaderData`), decoded with the phase-1 shader
 * decode function.
 */
export function createVirtualShadowMapPageMarkingTwinContext(
    state: VirtualShadowMapPageManagementState,
    projectionData: ArrayBuffer,
    view: IVirtualShadowMapPageMarkingViewData,
    writes: IVirtualShadowMapPageMarkingWrite[] | null = null
): IVirtualShadowMapPageMarkingTwinContext {
    const cache = new Map<number, IVirtualShadowMapPageMarkingProjectionData>();
    return {
        state,
        view,
        writes,
        getProjectionData(
            handle: VirtualShadowMapHandle
        ): IVirtualShadowMapPageMarkingProjectionData {
            const id = handle.GetDataIndex();
            const cached = cache.get(id);
            if (cached !== undefined) return cached;

            const shaderData = decodeVirtualShadowMapProjectionShaderData(projectionData, handle);
            const clipmap = decodePackedClipmapLevel(
                shaderData.ClipmapLevel_ClipmapLevelCountRemaining
            );
            const flags = decodeProjectionFlags(shaderData.Flags);
            const decoded: IVirtualShadowMapPageMarkingProjectionData = {
                shaderData,
                translatedWorldToShadowUV: shaderData.TranslatedWorldToShadowUVMatrix.M.flat(),
                preViewTranslationHigh: shaderData.PreViewTranslationHigh,
                preViewTranslationLow: shaderData.PreViewTranslationLow,
                clipmapLevel: clipmap.ClipmapLevel,
                clipmapLevelCountRemaining: clipmap.ClipmapLevelCountRemaining,
                bUnreferenced: flags.bUnreferenced,
                bIsCoarseClipLevel: flags.bIsCoarseClipLevel,
                bUseReceiverMask: flags.bUseReceiverMask,
                bIsFirstPersonShadow:
                    (shaderData.Flags & VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW) !== 0
            };
            cache.set(id, decoded);
            return decoded;
        }
    };
}

// ---------------------------------------------------------------------------------------------
// float32 helpers (one Math.fround per HLSL operation)
// ---------------------------------------------------------------------------------------------

function f32(value: number): number {
    return Math.fround(value);
}

function f32Add(a: number, b: number): number {
    return Math.fround(a + b);
}

function f32Sub(a: number, b: number): number {
    return Math.fround(a - b);
}

function f32Mul(a: number, b: number): number {
    return Math.fround(a * b);
}

function f32Div(a: number, b: number): number {
    return Math.fround(a / b);
}

/** HLSL `log2(float)`: the intrinsic's float32 result. */
function f32Log2(value: number): number {
    return Math.fround(Math.log2(value));
}

/** `min(max(floor(MipLevelFloat), 0.0f), 7.0f)`-style float clamp with float32 results. */
function f32Min(a: number, b: number): number {
    return Math.fround(Math.min(a, b));
}

/**
 * HLSL float -> int conversion. Out-of-range values saturate like WGSL `i32(f32)` and like the
 * D3D conversion; the value is truncated toward zero.
 */
function floatToIntSaturating(value: number): number {
    if (Number.isNaN(value)) return 0;
    if (value <= -2147483648) return -2147483648;
    if (value >= 2147483647) return 2147483647;
    return Math.trunc(value);
}

/**
 * HLSL float -> uint conversion followed by `clamp(..., 0, max)` (VirtualShadowMapPageMarking
 * .ush:108). Negative values become 0 (saturating conversion), values above `max` clamp.
 */
function floatToClampedUint(value: number, max: number): number {
    if (Number.isNaN(value)) return 0;
    if (value <= 0) return 0;
    if (value >= max) return max >>> 0;
    return Math.trunc(value) >>> 0;
}

/** `Dot3` in source order: `(x*x + y*y) + z*z`, one rounding per operation. */
function dot3f32(a: Vector, b: Vector): number {
    return f32Add(f32Add(f32Mul(a.X, b.X), f32Mul(a.Y, b.Y)), f32Mul(a.Z, b.Z));
}

/**
 * Row-vector `mul(float4(v, w), M)` (UE's `TMatrix::TransformFVector4` order):
 * `((v.x*M[0][j] + v.y*M[1][j]) + v.z*M[2][j]) + v.w*M[3][j]`.
 */
function transformRowVector4(
    m: readonly number[],
    x: number,
    y: number,
    z: number,
    w: number
): [number, number, number, number] {
    const result: [number, number, number, number] = [0, 0, 0, 0];
    for (let column = 0; column < 4; ++column) {
        let value = f32Mul(x, m[column]);
        value = f32Add(value, f32Mul(y, m[4 + column]));
        value = f32Add(value, f32Mul(z, m[8 + column]));
        value = f32Add(value, f32Mul(w, m[12 + column]));
        result[column] = value;
    }
    return result;
}

/**
 * `DFFastLocalSubtractDemote(FDFVector3 Lhs, FDFVector3 Rhs)`
 * (DoubleFloatOperations.ush:214-226):
 *   `High = Lhs.High - Rhs.High; Low = Lhs.Low - Rhs.Low; return High + Low;`
 * The `INVARIANT_ADD/SUB` macros (Platform.ush:833-850) only forbid reassociation/fusion; a
 * separate subtract and add round exactly like the CPU model.
 */
function dfFastLocalSubtractDemote(
    lhsHigh: Vector,
    lhsLow: Vector,
    rhsHigh: Vector,
    rhsLow: Vector
): Vector {
    return {
        X: f32Add(f32Sub(lhsHigh.X, rhsHigh.X), f32Sub(lhsLow.X, rhsLow.X)),
        Y: f32Add(f32Sub(lhsHigh.Y, rhsHigh.Y), f32Sub(lhsLow.Y, rhsLow.Y)),
        Z: f32Add(f32Sub(lhsHigh.Z, rhsHigh.Z), f32Sub(lhsLow.Z, rhsLow.Z))
    };
}

/** `ConvertFromDeviceZ` (Common.ush:1373-1377). */
function convertFromDeviceZ(deviceZ: number, view: IVirtualShadowMapPageMarkingViewData): number {
    const transform = view.InvDeviceZToWorldZTransform;
    const mul0 = f32Mul(deviceZ, transform[0]);
    const add1 = f32Add(mul0, transform[1]);
    const mul2 = f32Mul(deviceZ, transform[2]);
    const sub3 = f32Sub(mul2, transform[3]);
    return f32Add(add1, f32Div(1.0, sub3));
}

/** `SvPositionToTranslatedWorld` (Common.ush:1507-1512). */
function svPositionToTranslatedWorld(
    svX: number,
    svY: number,
    svZ: number,
    view: IVirtualShadowMapPageMarkingViewData
): Vector {
    const m = view.SVPositionToTranslatedWorld;
    const hom = transformRowVector4(m, svX, svY, svZ, 1.0);
    return { X: f32Div(hom[0], hom[3]), Y: f32Div(hom[1], hom[3]), Z: f32Div(hom[2], hom[3]) };
}

// ---------------------------------------------------------------------------------------------
// VirtualShadowMapPageMarking.ush
// ---------------------------------------------------------------------------------------------

/** `length2` of `CalcDistanceToClipmapOriginSquared` (ProjectionCommon.ush:77-87). */
function calcDistanceToClipmapOriginSquared(
    context: IVirtualShadowMapPageMarkingTwinContext,
    baseProjectionData: IVirtualShadowMapPageMarkingProjectionData,
    translatedWorldPosition: Vector
): number {
    const viewToShadowTranslation = dfFastLocalSubtractDemote(
        baseProjectionData.preViewTranslationHigh,
        baseProjectionData.preViewTranslationLow,
        {
            X: context.view.PrimaryViewPreViewTranslationHigh[0],
            Y: context.view.PrimaryViewPreViewTranslationHigh[1],
            Z: context.view.PrimaryViewPreViewTranslationHigh[2]
        },
        {
            X: context.view.PrimaryViewPreViewTranslationLow[0],
            Y: context.view.PrimaryViewPreViewTranslationLow[1],
            Z: context.view.PrimaryViewPreViewTranslationLow[2]
        }
    );
    const originOffset = baseProjectionData.shaderData.ClipmapWorldOriginOffset;
    const translatedWorldOrigin: Vector = {
        X: f32Add(-originOffset.X, viewToShadowTranslation.X),
        Y: f32Add(-originOffset.Y, viewToShadowTranslation.Y),
        Z: f32Add(-originOffset.Z, viewToShadowTranslation.Z)
    };
    const distanceVector: Vector = {
        X: f32Add(translatedWorldPosition.X, translatedWorldOrigin.X),
        Y: f32Add(translatedWorldPosition.Y, translatedWorldOrigin.Y),
        Z: f32Add(translatedWorldPosition.Z, translatedWorldOrigin.Z)
    };
    return dot3f32(distanceVector, distanceVector);
}

/** `CalcAbsoluteClipmapLevel` (ProjectionCommon.ush:41-45 / :84-87). */
function calcAbsoluteClipmapLevel(
    context: IVirtualShadowMapPageMarkingTwinContext,
    baseProjectionData: IVirtualShadowMapPageMarkingProjectionData,
    translatedWorldPosition: Vector
): number {
    return f32Mul(
        f32Log2(
            calcDistanceToClipmapOriginSquared(context, baseProjectionData, translatedWorldPosition)
        ),
        0.5
    );
}

/**
 * `GetBiasedClipmapLevel` (VirtualShadowMapPageMarking.ush:18-39), non-throttling permutation.
 *
 * TODO(vsm-deferred): `PERMUTATION_THROTTLING` (:20-33) applies a per-VSM ResolutionLodBias from
 * the throttle buffer; dynamic resolution is a later phase. The default UE permutation (both
 * `r.Shadow.Virtual.DynamicRes.TimeBudgetMs` and `.LoadBudget` are 0) is the else branch :35-36
 * ported here.
 */
export function getBiasedClipmapLevel(
    context: IVirtualShadowMapPageMarkingTwinContext,
    baseProjectionData: IVirtualShadowMapPageMarkingProjectionData,
    translatedWorldPosition: Vector,
    extraBias: number
): number {
    let biasedLevel = calcAbsoluteClipmapLevel(
        context,
        baseProjectionData,
        translatedWorldPosition
    );
    biasedLevel = f32Add(biasedLevel, baseProjectionData.shaderData.ResolutionLodBias);
    biasedLevel = f32Add(biasedLevel, context.view.GlobalResolutionLodBias);
    biasedLevel = f32Add(biasedLevel, extraBias);
    return floatToIntSaturating(Math.floor(biasedLevel));
}

/**
 * `MarkPageAddress` (VirtualShadowMapPageMarking.ush:56-60).
 *
 * UE writes `OutPageRequestFlags[PageOffset.GetResourceAddress()]`; an out-of-range texel is
 * dropped by the texture resource. The twin's flat array reproduces that with an explicit
 * texture-bounds check (an unchecked typed-array store or a storage-buffer store would either be
 * a silent JS no-op with different index math or, on Dawn, be clamped to the last element).
 */
export function markPageAddress(
    context: IVirtualShadowMapPageMarkingTwinContext,
    texelX: number,
    texelY: number,
    flags: number
): void {
    const layout = context.state.layout;
    const x = texelX >>> 0;
    const y = texelY >>> 0;
    if (x >= layout.pageTableWidth || y >= layout.pageTableHeight) return;
    context.state.pageRequestFlags[getPageTableTexelIndex(layout, [x, y])] = flags >>> 0;
    context.writes?.push({ texelX: x, texelY: y, flags: flags >>> 0 });
}

/** `CalcPageOffset(handle, MipLevel, PageAddress)` with HLSL uint wrap on the result. */
function calcMarkPageOffset(
    context: IVirtualShadowMapPageMarkingTwinContext,
    handle: VirtualShadowMapHandle,
    mipLevel: number,
    pageAddress: Int2
): Int2 {
    const offset = calcPageOffset(context.state.layout, handle, mipLevel, pageAddress);
    return [offset[0] >>> 0, offset[1] >>> 0];
}

/** `FVSMPageOffset::GetPacked` (PageAccessCommon.ush:175-178). */
function getPackedPageOffset(offset: Int2): number {
    return ((offset[0] << 16) | offset[1]) >>> 0;
}

/**
 * `MarkPage` (VirtualShadowMapPageMarking.ush:82-137).
 *
 * TODO(vsm-deferred): `MarkPageReceiverMask` (:114-117) needs the receiver-mask resources; the
 * minimal scope runs `r.Shadow.Virtual.UseReceiverMaskDirectional = 0`.
 */
export function markPage(
    context: IVirtualShadowMapPageMarkingTwinContext,
    handle: VirtualShadowMapHandle,
    mipLevel: number,
    translatedWorldPosition: Vector,
    usePageDilation: boolean,
    pageDilationOffset: readonly [number, number]
): void {
    const projectionData = context.getProjectionData(handle);

    // checkSlow(!VirtualShadowMapHandle.IsSinglePage()); (kept as a comment, like the shader)
    const viewToShadowTranslation = dfFastLocalSubtractDemote(
        projectionData.preViewTranslationHigh,
        projectionData.preViewTranslationLow,
        {
            X: context.view.PrimaryViewPreViewTranslationHigh[0],
            Y: context.view.PrimaryViewPreViewTranslationHigh[1],
            Z: context.view.PrimaryViewPreViewTranslationHigh[2]
        },
        {
            X: context.view.PrimaryViewPreViewTranslationLow[0],
            Y: context.view.PrimaryViewPreViewTranslationLow[1],
            Z: context.view.PrimaryViewPreViewTranslationLow[2]
        }
    );
    const shadowTranslatedWorldPosition: Vector = {
        X: f32Add(translatedWorldPosition.X, viewToShadowTranslation.X),
        Y: f32Add(translatedWorldPosition.Y, viewToShadowTranslation.Y),
        Z: f32Add(translatedWorldPosition.Z, viewToShadowTranslation.Z)
    };

    const uvz = transformRowVector4(
        projectionData.translatedWorldToShadowUV,
        shadowTranslatedWorldPosition.X,
        shadowTranslatedWorldPosition.Y,
        shadowTranslatedWorldPosition.Z,
        1.0
    );
    // ShadowUVz.xyz /= ShadowUVz.w;
    const uvX = f32Div(uvz[0], uvz[3]);
    const uvY = f32Div(uvz[1], uvz[3]);
    const uvZ = f32Div(uvz[2], uvz[3]);
    const w = uvz[3];

    // bInClip (VirtualShadowMapPageMarking.ush:96-98).
    const bInClip =
        w > 0.0 && uvX <= w && uvY <= w && uvZ <= w && uvX >= -w && uvY >= -w && uvZ >= 0.0;
    if (!bInClip) return;

    // Normal pages marked through pixel processing are not "coarse" and should include "detail
    // geometry" - i.e., all geometry (.ush:103-104).
    const flags = VSM_PAGE_FLAGS_PIXEL;

    const levelDimTexels = CalcLevelDimsTexels(mipLevel);
    const maxVirtualAddress = (levelDimTexels - 1) >>> 0;
    const virtualAddressFloatX = f32Mul(uvX, levelDimTexels);
    const virtualAddressFloatY = f32Mul(uvY, levelDimTexels);
    // uint2(VirtualAddressFloat), clamp to [0, MaxVirtualAddress] (.ush:107-108).
    const virtualAddressX = floatToClampedUint(virtualAddressFloatX, maxVirtualAddress);
    const virtualAddressY = floatToClampedUint(virtualAddressFloatY, maxVirtualAddress);
    const pageAddress: Int2 = [
        virtualAddressX >>> VSM_LOG2_PAGE_SIZE,
        virtualAddressY >>> VSM_LOG2_PAGE_SIZE
    ];
    const pageOffset = calcMarkPageOffset(context, handle, mipLevel, pageAddress);
    markPageAddress(context, pageOffset[0], pageOffset[1], flags);

    // BRANCH
    if (projectionData.bUseReceiverMask) {
        // TODO(vsm-deferred): MarkPageReceiverMask(PageOffset, VirtualAddress); receiver masks are
        // outside the minimal scope (r.Shadow.Virtual.UseReceiverMaskDirectional = 0).
    }

    // PageDilationBorderSize == 0 implies PageDilationOffset.xy == 0 (.ush:119-136).
    if (usePageDilation) {
        const maxPageAddress = maxVirtualAddress >>> VSM_LOG2_PAGE_SIZE;
        const pageAddressFloatX = f32Div(virtualAddressFloatX, VSM_PAGE_SIZE);
        const pageAddressFloatY = f32Div(virtualAddressFloatY, VSM_PAGE_SIZE);

        const pageAddress2X = floatToClampedUint(
            f32Add(pageAddressFloatX, pageDilationOffset[0]),
            maxPageAddress
        );
        const pageAddress2Y = floatToClampedUint(
            f32Add(pageAddressFloatY, pageDilationOffset[1]),
            maxPageAddress
        );
        const pageOffset2 = calcMarkPageOffset(context, handle, mipLevel, [
            pageAddress2X,
            pageAddress2Y
        ]);
        if (getPackedPageOffset(pageOffset2) !== getPackedPageOffset(pageOffset)) {
            markPageAddress(context, pageOffset2[0], pageOffset2[1], flags);
        }

        const pageAddress3X = floatToClampedUint(
            f32Sub(pageAddressFloatX, pageDilationOffset[0]),
            maxPageAddress
        );
        const pageAddress3Y = floatToClampedUint(
            f32Sub(pageAddressFloatY, pageDilationOffset[1]),
            maxPageAddress
        );
        const pageOffset3 = calcMarkPageOffset(context, handle, mipLevel, [
            pageAddress3X,
            pageAddress3Y
        ]);
        if (getPackedPageOffset(pageOffset3) !== getPackedPageOffset(pageOffset)) {
            markPageAddress(context, pageOffset3[0], pageOffset3[1], flags);
        }
    }
}

/**
 * `MarkPageDirectional` (VirtualShadowMapPageMarking.ush:139-154).
 */
export function markPageDirectional(
    context: IVirtualShadowMapPageMarkingTwinContext,
    handle: VirtualShadowMapHandle,
    translatedWorldPosition: Vector,
    usePageDilation = false,
    pageDilationOffset: readonly [number, number] = [0, 0],
    extraBias = 0,
    minLevelClamp = -10000
): void {
    const projectionData = context.getProjectionData(handle);
    const clipmapLevel = Math.max(
        minLevelClamp,
        getBiasedClipmapLevel(context, projectionData, translatedWorldPosition, extraBias)
    );
    const clipmapIndex = Math.max(0, clipmapLevel - projectionData.clipmapLevel);
    if (clipmapIndex < projectionData.clipmapLevelCountRemaining) {
        markPage(
            context,
            handle.MakeOffset(clipmapIndex),
            0,
            translatedWorldPosition,
            usePageDilation,
            pageDilationOffset
        );
    }
}

// ---------------------------------------------------------------------------------------------
// VirtualShadowMapProjectionDirectional.ush / VirtualShadowMapPageMarking.usf
// ---------------------------------------------------------------------------------------------

/**
 * `IsBackfaceToDirectionalLight` (ProjectionDirectional.ush:167-173). Normal and LightDirection
 * are expected to be normalized, like the shader's callers.
 */
export function isBackfaceToDirectionalLight(
    normal: Vector,
    lightDirection: Vector,
    lightSourceRadius: number
): boolean {
    // Allow a minimum of ~5 degrees of wiggle room to account for normal issues (:169-171).
    const minSinAlpha = 0.1;
    const radiusAbs = Math.abs(lightSourceRadius);
    const sinAlpha = radiusAbs > minSinAlpha ? radiusAbs : minSinAlpha;
    return dot3f32(normal, lightDirection) < -sinAlpha;
}

/**
 * `CalculateResolutionBiasFromDepthOfField` (VirtualShadowMapProjectionCommon.ush:23-38).
 *
 * The CoC model itself (`SceneDepthToCocRadius`) is `TODO(vsm-deferred)`; when
 * `DOFBiasStrength == 0` (the flywave production value: no DOF pass) the CoC callback is never
 * called, exactly like UE.
 */
export function calculateResolutionBiasFromDepthOfField(
    dofBiasStrength: number,
    sceneDepth: number,
    sceneDepthToCocRadius: ((sceneDepth: number) => number) | undefined
): number {
    const bApplyBiasFromDOFCoCRadius = dofBiasStrength !== 0.0;
    if (!bApplyBiasFromDOFCoCRadius) return 0.0;
    if (sceneDepthToCocRadius === undefined) {
        throw new Error(
            "VSM page marking: DOFBiasStrength != 0 requires a SceneDepthToCocRadius model " +
                "(TODO(vsm-deferred): the DiaphragmDOF CoC model is not ported)"
        );
    }
    const absCocRadius = Math.abs(f32(sceneDepthToCocRadius(sceneDepth)));
    const biasRampUpDistance = 8.0;
    // min(DOFBiasStrength, lerp(0.0f, DOFBiasStrength, AbsCocRadius / BiasRampUpDistance))
    // FMath::Lerp(A, B, Alpha) = A + Alpha * (B - A) with T = float (UnrealMathUtility.h).
    const alpha = f32Div(f32(absCocRadius), biasRampUpDistance);
    const lerp = f32Add(0.0, f32Mul(alpha, f32Sub(dofBiasStrength, 0.0)));
    return f32Min(dofBiasStrength, lerp);
}

/** `InitPositionData` (VirtualShadowMapPageMarking.usf:301-312). */
interface IVsmPositionData {
    SceneDepth: number;
    SvPosition: [number, number, number, number];
    TranslatedWorldPosition: Vector;
    DeviceZ: number;
}

function initPositionData(
    pixelX: number,
    pixelY: number,
    deviceZ: number,
    isValid: boolean,
    view: IVirtualShadowMapPageMarkingViewData
): IVsmPositionData {
    const result: IVsmPositionData = {
        SceneDepth: 0,
        SvPosition: [0, 0, 0, 0],
        TranslatedWorldPosition: { X: 0, Y: 0, Z: 0 },
        DeviceZ: 0
    };
    if (isValid) {
        result.DeviceZ = f32(deviceZ);
        result.SceneDepth = convertFromDeviceZ(result.DeviceZ, view);
        const svX = f32Add(pixelX, 0.5);
        const svY = f32Add(pixelY, 0.5);
        result.SvPosition = [svX, svY, result.DeviceZ, 1.0];
        result.TranslatedWorldPosition = svPositionToTranslatedWorld(
            svX,
            svY,
            result.DeviceZ,
            view
        );
    }
    return result;
}

/**
 * `GeneratePageFlagsFromPixels` (VirtualShadowMapPageMarking.usf:320-615), GBuffer input type,
 * directional-light branch. The pixel walk follows the dispatch order the serial GPU kernel
 * uses: `linearThread = groupLinear * 64 + groupIndex`, `groupLinear = groupY * GridSize.x +
 * groupX`. Writes are same-value stores, so the order is not observable.
 *
 * TODO(vsm-deferred), kept at their UE lines so nothing is silently dropped:
 *   - `PERMUTATION_INPUT_TYPE == INPUT_TYPE_HAIRSTRANDS` (:326-337, :358-363, :510-516, :603-609)
 *   - `PERMUTATION_WATER_DEPTH` (:384-421, :530-535)
 *   - `PERMUTATION_TRANSLUCENCY_DEPTH` (:423-460, :538-543)
 *   - local lights (:547-614) and `GetMipLevelLocal` / `MarkPageLocal`
 */
export function generatePageFlagsFromPixels(
    context: IVirtualShadowMapPageMarkingTwinContext,
    pixels: IVirtualShadowMapPageMarkingPixelInputs,
    directionalLightIds: readonly number[]
): void {
    const view = context.view;
    const viewRectMinX = view.ViewRectMin[0];
    const viewRectMinY = view.ViewRectMin[1];
    const viewRectMaxX = viewRectMinX + view.ViewSize[0];
    const viewRectMaxY = viewRectMinY + view.ViewSize[1];
    const strideX = view.PageMarkingPixelStride[0];
    const strideY = view.PageMarkingPixelStride[1];
    const stridedSizeX = Math.ceil(view.ViewSize[0] / strideX);
    const stridedSizeY = Math.ceil(view.ViewSize[1] / strideY);
    const gridSizeX = Math.ceil(stridedSizeX / VSM_PAGE_MARKING_THREAD_GROUP_SIZE_XY);
    const gridSizeY = Math.ceil(stridedSizeY / VSM_PAGE_MARKING_THREAD_GROUP_SIZE_XY);
    const totalThreads = gridSizeX * gridSizeY * 64;

    const bUsePageDilation = view.PageDilationBorderSizeDirectional > 0.0;
    const primaryMinLevelClampBase = -10000;

    for (let linearThread = 0; linearThread < totalThreads; ++linearThread) {
        const groupLinear = Math.floor(linearThread / 64);
        const groupIndex = linearThread % 64;
        const groupX = groupLinear % gridSizeX;
        const groupY = Math.floor(groupLinear / gridSizeX);

        // `SV_DispatchThreadID` (8 x 8 groups).
        const dispatchThreadX = groupX * VSM_PAGE_MARKING_THREAD_GROUP_SIZE_XY + (groupIndex & 7);
        const dispatchThreadY = groupY * VSM_PAGE_MARKING_THREAD_GROUP_SIZE_XY + (groupIndex >> 3);

        // PixelLocalPos / PixelPos (:341-342).
        const pixelPosX = viewRectMinX + dispatchThreadX * strideX;
        const pixelPosY = viewRectMinY + dispatchThreadY * strideY;

        // any(PixelPos >= uint2(View.ViewRectMin.xy + View.ViewSizeAndInvSize.xy)) (:344-347).
        if (pixelPosX >= viewRectMaxX || pixelPosY >= viewRectMaxY) continue;

        const deviceZ = f32(pixels.deviceZAt(pixelPosX, pixelPosY));
        const worldNormal: Vector =
            pixels.worldNormalAt !== undefined
                ? pixels.worldNormalAt(pixelPosX, pixelPosY)
                : { X: 0, Y: 0, Z: 0 };
        // The depth-only production path has no GBuffer: no normals means the backface CVar is
        // equivalent to 0 (see the file header / report).
        let bBackfaceCull = view.bCullBackfacingPixels && pixels.worldNormalAt !== undefined;
        const bIsValid =
            pixels.isPixelValidAt !== undefined
                ? pixels.isPixelValidAt(pixelPosX, pixelPosY, deviceZ)
                : deviceZ > 0;
        const bIsFirstPersonPixel =
            pixels.isFirstPersonAt !== undefined
                ? pixels.isFirstPersonAt(pixelPosX, pixelPosY)
                : false;
        // GBufferData.ShadingModelID (SUBSTRATE_GBUFFER_FORMAT == 0 path, :376-381).
        const bIsSubsurfaceModel =
            pixels.isSubsurfaceModelAt !== undefined
                ? pixels.isSubsurfaceModelAt(pixelPosX, pixelPosY)
                : false;
        bBackfaceCull = bBackfaceCull && !bIsSubsurfaceModel;
        // TODO(vsm-deferred): PERMUTATION_WATER_DEPTH / PERMUTATION_TRANSLUCENCY_DEPTH.
        const bIsWaterDepthValid = false;
        const bIsTranslucencyDepthValid = false;

        // if (!bIsValid && !bIsWaterDepthValid && !bIsTranslucencyDepthValid) return; (:465-468).
        if (!bIsValid && !bIsWaterDepthValid && !bIsTranslucencyDepthValid) continue;

        const primary = initPositionData(pixelPosX, pixelPosY, deviceZ, true, view);

        // Dither pattern for page dilation (:480-486).
        const dilationDitherX = (groupIndex & 1) !== 0 ? 1.0 : -1.0;
        const dilationDitherY = (groupIndex & 2) !== 0 ? 1.0 : -1.0;

        // First-person / DOF biases (:488-498).
        let primaryExtraBias = f32(bIsFirstPersonPixel ? view.FirstPersonPixelRequestBias : 0.0);
        const primaryMinLevelClamp = bIsFirstPersonPixel
            ? view.FirstPersonPixelRequestLevelClamp
            : primaryMinLevelClampBase;

        const dofResolutionBias = calculateResolutionBiasFromDepthOfField(
            view.DOFBiasStrength,
            primary.SceneDepth,
            pixels.sceneDepthToCocRadius
        );
        primaryExtraBias = f32Add(primaryExtraBias, dofResolutionBias);

        const bMarkFirstPersonPixels = view.FirstPersonPixelRequestBias >= 0.0;

        // Directional lights (:499-545).
        {
            const pageDilationOffset: [number, number] = [
                f32Mul(view.PageDilationBorderSizeDirectional, f32(dilationDitherX)),
                f32Mul(view.PageDilationBorderSizeDirectional, f32(dilationDitherY))
            ];

            for (let index = 0; index < directionalLightIds.length; ++index) {
                const handle = VirtualShadowMapHandle.MakeFromId(directionalLightIds[index]);
                const projectionData = context.getProjectionData(handle);

                let bMarkPrimary = true;
                // Backface test if requested (:510-516).
                if (
                    bBackfaceCull &&
                    isBackfaceToDirectionalLight(
                        worldNormal,
                        projectionData.shaderData.LightDirection,
                        projectionData.shaderData.LightSourceRadius
                    )
                ) {
                    bMarkPrimary = false;
                }

                // Don't mark first person pixels in a first person (world space) shadow map ...
                // (:518-523).
                if (
                    bIsFirstPersonPixel &&
                    (projectionData.bIsFirstPersonShadow || !bMarkFirstPersonPixels)
                ) {
                    bMarkPrimary = false;
                }

                if (bMarkPrimary) {
                    markPageDirectional(
                        context,
                        handle,
                        primary.TranslatedWorldPosition,
                        bUsePageDilation,
                        pageDilationOffset,
                        primaryExtraBias,
                        primaryMinLevelClamp
                    );
                }

                // TODO(vsm-deferred): PERMUTATION_WATER_DEPTH / PERMUTATION_TRANSLUCENCY_DEPTH
                // MarkPageDirectional calls (:530-543).
            }
        }

        // TODO(vsm-deferred): local lights (:547-614).
    }
}

/**
 * `MarkCoarsePages` (VirtualShadowMapPageMarking.usf:800-873), directional branch.
 *
 * Contract: `virtualShadowMapIds` is the complete, ordered thread -> full-map VSM id mapping.
 * Entry `threadId` in `[0, numFullShadowMaps)` is processed with `virtualShadowMapIds[threadId]`.
 * When the array is the full enumeration of the active full maps (in any order), this is
 * bit-equivalent to UE's contiguous `VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + [0, NumFullShadowMaps)`
 * range, because UE's only observable is which id each thread processes. flywave hands out ids
 * from a pool, so a non-contiguous order is legal. The single-page (distant light) range keeps
 * UE's arithmetic.
 *
 * `bMarkCoarsePagesLocal` / single-page maps are `TODO(vsm-deferred)` (local lights).
 */
export function markCoarsePages(
    context: IVirtualShadowMapPageMarkingTwinContext,
    numFullShadowMaps: number,
    numSinglePageShadowMaps: number,
    virtualShadowMapIds: readonly number[],
    bMarkCoarsePagesLocal: number
): void {
    const numShadowMaps = numFullShadowMaps + numSinglePageShadowMaps;

    for (let threadId = 0; threadId < numShadowMaps; ++threadId) {
        // Remap thread ID [0..NumShadowMaps) to full / single page ranges (:802-815).
        let virtualShadowMapId = threadId;
        if (virtualShadowMapId < numFullShadowMaps) {
            virtualShadowMapId = virtualShadowMapIds[virtualShadowMapId] >>> 0;
        } else {
            virtualShadowMapId -= numFullShadowMaps;
            if (virtualShadowMapId >= numSinglePageShadowMaps) continue;
        }
        const handle = VirtualShadowMapHandle.MakeFromId(virtualShadowMapId);
        const projectionData = context.getProjectionData(handle);

        const flags = VSM_PAGE_FLAGS_COARSE;

        if (projectionData.bUnreferenced) {
            // Don't mark any pages for lights not referenced this render (:824-827).
        } else if (projectionData.shaderData.LightType === LightType_Directional) {
            if (projectionData.bIsCoarseClipLevel) {
                // (:836-849)
                const originTranslatedWorld = projectionData.shaderData.ClipmapWorldOriginOffset;
                const shadowUVz = transformRowVector4(
                    projectionData.translatedWorldToShadowUV,
                    originTranslatedWorld.X,
                    originTranslatedWorld.Y,
                    originTranslatedWorld.Z,
                    1.0
                );
                const virtualTexelAddressFloatX = f32Mul(shadowUVz[0], CalcLevelDimsTexels(0));
                const virtualTexelAddressFloatY = f32Mul(shadowUVz[1], CalcLevelDimsTexels(0));
                const pageAddressFloatX = f32Mul(
                    virtualTexelAddressFloatX,
                    f32(1.0 / VSM_PAGE_SIZE)
                );
                const pageAddressFloatY = f32Mul(
                    virtualTexelAddressFloatY,
                    f32(1.0 / VSM_PAGE_SIZE)
                );
                const pageAddressLowX = floatToIntPageAddress(
                    Math.floor(f32Sub(pageAddressFloatX, 0.5))
                );
                const pageAddressLowY = floatToIntPageAddress(
                    Math.floor(f32Sub(pageAddressFloatY, 0.5))
                );
                const pageAddressHighX = floatToIntPageAddress(
                    Math.ceil(f32Sub(pageAddressFloatX, 0.5))
                );
                const pageAddressHighY = floatToIntPageAddress(
                    Math.ceil(f32Sub(pageAddressFloatY, 0.5))
                );

                markCoarsePageAt(context, handle, pageAddressLowX, pageAddressLowY, flags);
                markCoarsePageAt(context, handle, pageAddressLowX, pageAddressHighY, flags);
                markCoarsePageAt(context, handle, pageAddressHighX, pageAddressLowY, flags);
                markCoarsePageAt(context, handle, pageAddressHighX, pageAddressHighY, flags);

                // BRANCH
                if (projectionData.bUseReceiverMask) {
                    // TODO(vsm-deferred): MarkFullPageReceiverMask for the same four pages
                    // (:851-858).
                }
            }
        } else if (bMarkCoarsePagesLocal !== 0 || handle.IsSinglePage()) {
            // TODO(vsm-deferred): local / distant light coarse page (:861-872): mark the last mip
            // at page (0, 0). Local lights are a later phase.
        }
    }
}

/**
 * `int4(floor(PageAddressFloat - 0.5f), ceil(...))` followed by the implicit int -> uint
 * conversion of `CalcPageOffset(..., uint2 PageAddress)` (HLSL reinterprets the bit pattern).
 */
function floatToIntPageAddress(value: number): number {
    return floatToIntSaturating(value) >>> 0;
}

/** One `CalcPageOffset(VirtualShadowMapHandle, 0, uint2)/MarkPageAddress` pair. */
function markCoarsePageAt(
    context: IVirtualShadowMapPageMarkingTwinContext,
    handle: VirtualShadowMapHandle,
    pageX: number,
    pageY: number,
    flags: number
): void {
    const pageOffset = calcMarkPageOffset(context, handle, 0, [pageX >>> 0, pageY >>> 0]);
    markPageAddress(context, pageOffset[0], pageOffset[1], flags);
}

/** `VSM_VIRTUAL_MAX_RESOLUTION_XY`-scale texel addresses are hand-checked by the tests. */
