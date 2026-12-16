/* Copyright (C) 2025 flywave.gl contributors */

/**
 * TSL port of the sampling half of UE's directional-light virtual shadow map projection:
 * `Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapProjectionCommon.ush` (5.8.4),
 * plus the page-table reads it needs from
 * `VirtualShadowMapPageAccessCommon.ush` (sample-side only).
 *
 * Scope: the directional (clipmap) path only. The local-light path
 * (`SampleVirtualShadowMapLocal`, cube faces), the receiver-mask mip selection, and the
 * `FVirtualShadowMapFilterableContext` (prefiltered distant pool) are first-phase exclusions
 * ([[vsm-port-plan]]: 局部光与 receiver mask 后置).
 *
 * Resource substitutions (design decisions, all listed here because they are forced by WebGPU):
 * - `VirtualShadowMap.PhysicalPagePool` is `Texture2DArray<uint>` in UE; the flywave pool is the
 *   phase-3 `depth32float` attachment and the texel is read with `textureLoad` (phase-3 probes
 *   PC1/PC2: fragment storage writes do not execute on this stack).
 * - `DFFastLocalSubtractDemote` computes `(A - B)` in double and demotes; WGSL has no f64, so the
 *   subtraction runs componentwise in f32 over the (High, Low) pairs — the same two-term form the
 *   page marking kernels use for `PrimaryView.PreViewTranslation`.
 * - The packed projection data block (368 bytes / 92 u32 words per VSM id,
 *   `VirtualShadowMapProjectionStructs.ush`) is uploaded by the frame system as a u32 storage
 *   buffer and read here through word loads + bitcasts, exactly like the marking kernels.
 * - `CalcPageTableLevelOffset` is duplicated from the compute kernels (which each hold a private
 *   copy) with the same "move to a shared page access module" TODO.
 */

import {
    type TslNode,
    bitcast,
    clamp,
    dot,
    float,
    If,
    int,
    ivec2,
    max,
    min,
    select,
    textureLoad,
    uint,
    uintBitsToFloat,
    uvec2,
    vec2,
    vec3,
    vec4
} from "../gpu/VirtualShadowMapTslInterop";
import {
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_PACKED_CLIP_LEVEL_BIAS,
    VSM_PAGE_SIZE,
    VSM_PAGE_SIZE_MASK,
    VSM_PAGE_TABLE_TEX2D_SIZE_X,
    VSM_PAGE_TABLE_TEX2D_SIZE_Y,
    VSM_PHYSICAL_PAGE_ANY_MIP_VALID_FLAG,
    VSM_PHYSICAL_PAGE_SECONDARY_REQUEST_FLAG,
    VSM_PHYSICAL_PAGE_VALID_FOR_RENDERING_FLAG,
    VSM_VIRTUAL_MAX_RESOLUTION_XY
} from "../VirtualShadowMapDefinitions";

/** `VIRTUAL_SHADOW_MAP_MIN_OCCLUDER_DISTANCE` (ProjectionCommon.ush:13). */
export const VIRTUAL_SHADOW_MAP_MIN_OCCLUDER_DISTANCE = 1e-6;

/** Packed projection data block: 368 bytes = 92 u32 words per VSM id. */
export const VSM_PROJECTION_DATA_WORDS_PER_VSM = 92;

/** u32 word indices of the packed block (`VSM_PSD_DECODE_OFFSET_*`, in bytes). */
export const VSM_PSD_OFFSET_SHADOW_VIEW_TO_CLIP = 0;
export const VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV = 64;
export const VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV_NORMAL = 192;
export const VSM_PSD_OFFSET_PRE_VIEW_TRANSLATION_HIGH = 272;
export const VSM_PSD_OFFSET_RESOLUTION_LOD_BIAS = 300;
export const VSM_PSD_OFFSET_PRE_VIEW_TRANSLATION_LOW = 288;
export const VSM_PSD_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET = 304;
export const VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET = 320;
export const VSM_PSD_OFFSET_CLIPMAP_LEVEL_PACKED = 328;
export const VSM_PSD_OFFSET_TEXEL_DITHER_SCALE = 344;

/** The GPU resources and view uniforms the sampling chain reads. */
export interface IVirtualShadowMapSamplingContext {
    /** u32 storage node of the packed projection data (`.element(index)` readable). */
    projectionData: TslNode;
    /** u32 storage node of the page table (linear, `pageTableWidth` words per row). */
    pageTable: TslNode;
    pageTableWidth: TslNode | number;
    /** The `depth32float` physical page pool texture (`textureLoad` readable). */
    physicalPagePool: TslNode;
    /** `PrimaryView.PreViewTranslation` high part (vec3 uniform, cm). */
    primaryPreViewTranslationHigh: TslNode;
    /** `PrimaryView.PreViewTranslation` low part (vec3 uniform, cm). */
    primaryPreViewTranslationLow: TslNode;
    pageTableRowShift: TslNode | number;
    pageTableRowMask: TslNode | number;
}

/** FShadowPhysicalPage fields used by the sampling path (all u32/bool nodes). */
export interface IShadowPhysicalPageTsl {
    PhysicalAddressX: TslNode;
    PhysicalAddressY: TslNode;
    LODOffset: TslNode;
    bAnyLODValid: TslNode;
    bIsSecondaryRequest: TslNode;
    bThisLODValidForRendering: TslNode;
    bThisLODValid: TslNode;
}

/** FVirtualShadowMapSample (ProjectionCommon.ush:137-146), node form. */
export interface IVirtualShadowMapSampleTsl {
    Depth: TslNode;
    MipLevel: TslNode;
    VirtualShadowMapHandleId: TslNode;
    bValid: TslNode;
    VirtualTexelAddressX: TslNode;
    VirtualTexelAddressY: TslNode;
    VirtualTexelAddressFloatX: TslNode;
    VirtualTexelAddressFloatY: TslNode;
    PhysicalTexelAddressX: TslNode;
    PhysicalTexelAddressY: TslNode;
}

/** FVirtualShadowMapSampleResult (ProjectionCommon.ush:398-410), node form. */
export interface IVirtualShadowMapSampleResultTsl {
    bValid: TslNode;
    ShadowFactor: TslNode;
    OccluderDistance: TslNode;
    ClipmapOrMipLevel: TslNode;
    RayCount: TslNode;
    VirtualTexelAddressX: TslNode;
    VirtualTexelAddressY: TslNode;
    PhysicalTexelAddressX: TslNode;
    PhysicalTexelAddressY: TslNode;
}

/** One packed-block u32 word (`GetVirtualShadowMapProjectionData(...).Field`). */
export function vsmProjectionWord(
    ctx: IVirtualShadowMapSamplingContext,
    vsmId: TslNode,
    byteOffset: number
): TslNode {
    return ctx.projectionData.element(
        vsmId.mul(VSM_PROJECTION_DATA_WORDS_PER_VSM).add(byteOffset / 4)
    );
}

/** One packed-block float. */
export function vsmProjectionFloat(
    ctx: IVirtualShadowMapSamplingContext,
    vsmId: TslNode,
    byteOffset: number
): TslNode {
    return uintBitsToFloat(vsmProjectionWord(ctx, vsmId, byteOffset));
}

/** Row-vector `mul(float4(v, w), M)` over the packed row-major matrix at `byteOffset`.
 * Result component c = dot(v, COLUMN c) — assembling dot(v, ROW r) would compute the
 * column-vector product M·v instead of UE's row-vector v·M. */
export function vsmProjectionMulRowVector(
    ctx: IVirtualShadowMapSamplingContext,
    vsmId: TslNode,
    byteOffset: number,
    v: TslNode
): TslNode {
    const word = (r: number, c: number): TslNode =>
        vsmProjectionFloat(ctx, vsmId, byteOffset + (r * 4 + c) * 4);
    const column = (c: number): TslNode => vec4(word(0, c), word(1, c), word(2, c), word(3, c));
    return vec4(dot(v, column(0)), dot(v, column(1)), dot(v, column(2)), dot(v, column(3)));
}

/**
 * `DFFastLocalSubtractDemote(ProjectionData.PreViewTranslation, PrimaryView.PreViewTranslation)`
 * (ProjectionCommon.ush:79/233/466): `(High - High') + (Low - Low')` componentwise in f32 (the
 * f64 demote substitution; see the file header).
 */
export function getViewToShadowTranslation(
    ctx: IVirtualShadowMapSamplingContext,
    vsmId: TslNode
): TslNode {
    const high = vec3(
        vsmProjectionFloat(ctx, vsmId, VSM_PSD_OFFSET_PRE_VIEW_TRANSLATION_HIGH),
        vsmProjectionFloat(ctx, vsmId, VSM_PSD_OFFSET_PRE_VIEW_TRANSLATION_HIGH + 4),
        vsmProjectionFloat(ctx, vsmId, VSM_PSD_OFFSET_PRE_VIEW_TRANSLATION_HIGH + 8)
    );
    const low = vec3(
        vsmProjectionFloat(ctx, vsmId, VSM_PSD_OFFSET_PRE_VIEW_TRANSLATION_LOW),
        vsmProjectionFloat(ctx, vsmId, VSM_PSD_OFFSET_PRE_VIEW_TRANSLATION_LOW + 4),
        vsmProjectionFloat(ctx, vsmId, VSM_PSD_OFFSET_PRE_VIEW_TRANSLATION_LOW + 8)
    );
    return high
        .sub(ctx.primaryPreViewTranslationHigh)
        .add(low.sub(ctx.primaryPreViewTranslationLow));
}

/** `CalcAbsoluteClipmapLevel` (ProjectionCommon.ush:41-45). */
export function calcAbsoluteClipmapLevel(distanceToClipmapOriginSquared: TslNode): TslNode {
    return distanceToClipmapOriginSquared.log2().mul(0.5);
}

/** `CalcDistanceToClipmapOriginSquared` (ProjectionCommon.ush:77-82). */
export function calcDistanceToClipmapOriginSquared(
    ctx: IVirtualShadowMapSamplingContext,
    baseHandleId: TslNode,
    translatedWorldPosition: TslNode
): TslNode {
    const viewToShadowTranslation = getViewToShadowTranslation(ctx, baseHandleId);
    const clipmapWorldOriginOffset = vec3(
        vsmProjectionFloat(ctx, baseHandleId, VSM_PSD_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET),
        vsmProjectionFloat(ctx, baseHandleId, VSM_PSD_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET + 4),
        vsmProjectionFloat(ctx, baseHandleId, VSM_PSD_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET + 8)
    );
    const translatedWorldOrigin = clipmapWorldOriginOffset.negate().add(viewToShadowTranslation);
    const delta = translatedWorldPosition.add(translatedWorldOrigin);
    return delta.x.mul(delta.x).add(delta.y.mul(delta.y)).add(delta.z.mul(delta.z));
}

/**
 * `CalcBiasedAbsoluteClipmapLevelForSampling` (ProjectionCommon.ush:48-75). The DOF block is
 * compiled out (`VSM_WITH_DOF_BIAS = 0`: flywave has no DiaphragmDOF).
 */
export function calcBiasedAbsoluteClipmapLevelForSampling(
    ctx: IVirtualShadowMapSamplingContext,
    baseHandleId: TslNode,
    translatedWorldPosition: TslNode
): TslNode {
    const absoluteLevel = calcAbsoluteClipmapLevel(
        calcDistanceToClipmapOriginSquared(ctx, baseHandleId, translatedWorldPosition)
    );
    const biasedLevel = float(absoluteLevel).toVar();

    const clipmapLevel = vsmProjectionInt(ctx, baseHandleId, VSM_PSD_OFFSET_CLIPMAP_LEVEL_PACKED);
    const clipmapLevelValue = select(
        clipmapLevel.equal(-1),
        int(VSM_PACKED_CLIP_LEVEL_BIAS),
        clipmapLevel.shiftRight(16).sub(VSM_PACKED_CLIP_LEVEL_BIAS)
    ).toVar();
    const clipmapLevelCountRemaining = select(
        clipmapLevel.equal(-1),
        int(-1),
        clipmapLevel.bitAnd(0xff)
    ).toVar();

    // UE: `int ClipmapIndex = max(0, BiasedLevel - ClipmapLevelValue)` — the float difference
    // is truncated by the int declaration before it indexes the per-VSM bias table
    // (ProjectionCommon.ush:62-72). Keeping the index float makes `baseHandleId.add(clipmapIndex)`
    // a fractional handle whose element() read is undefined: each pixel would read garbage bias
    // and select a garbage clipmap level (striped shadows / broken fallback). Floor-truncate
    // exactly like the HLSL int assignment.
    const clipmapIndex = max(int(0), biasedLevel.sub(clipmapLevelValue))
        .floor()
        .toInt()
        .toVar();
    // Per-VSM ResolutionLodBias lookup (ProjectionCommon.ush:62-72). Branch instead of select:
    // the offset handle is only in range on the true side, and a select would still build the
    // out-of-range word load.
    const offsetBias = float(0).toVar();
    If(clipmapIndex.lessThan(clipmapLevelCountRemaining), () => {
        offsetBias.assign(
            vsmProjectionFloat(
                ctx,
                baseHandleId.add(clipmapIndex),
                VSM_PSD_OFFSET_RESOLUTION_LOD_BIAS
            )
        );
    }).Else(() => {
        offsetBias.assign(
            vsmProjectionFloat(ctx, baseHandleId, VSM_PSD_OFFSET_RESOLUTION_LOD_BIAS)
        );
    });
    biasedLevel.addAssign(offsetBias);
    return biasedLevel;
}

/** Local helper: packed-block signed int. */
export function vsmProjectionInt(
    ctx: IVirtualShadowMapSamplingContext,
    vsmId: TslNode,
    byteOffset: number
): TslNode {
    return bitcast(vsmProjectionWord(ctx, vsmId, byteOffset), "int");
}

/** `SampleVirtualShadowMapPhysicalDepth` (ProjectionCommon.ush:160-163). */
export function sampleVirtualShadowMapPhysicalDepth(
    ctx: IVirtualShadowMapSamplingContext,
    physicalTexelAddressX: TslNode,
    physicalTexelAddressY: TslNode
): TslNode {
    return textureLoad(
        ctx.physicalPagePool,
        ivec2(physicalTexelAddressX.toInt(), physicalTexelAddressY.toInt()),
        0
    );
}

/**
 * `ShadowGetPhysicalPage(CalcPageOffset(Handle, 0, PageAddress))` for clipmap handles
 * (`CalcPageTableLevelOffset` PageAccessCommon.ush:127-147 + `ShadowDecodePageTable` :277-287).
 * Mip level is always 0 in the clipmap sampling path, so the mip-tail offsets are zero.
 */
export function shadowGetPhysicalPage(
    ctx: IVirtualShadowMapSamplingContext,
    handleId: TslNode,
    pageAddressX: TslNode,
    pageAddressY: TslNode
): IShadowPhysicalPageTsl {
    const fullId = handleId.sub(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS).add(1);
    const isSinglePage = handleId.lessThan(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS);
    const texelOffsetX = select(
        isSinglePage,
        handleId.bitAnd(VSM_PAGE_SIZE_MASK),
        fullId.bitAnd(ctx.pageTableRowMask).mul(VSM_PAGE_TABLE_TEX2D_SIZE_X)
    ).toVar();
    const texelOffsetY = select(
        isSinglePage,
        handleId.shiftRight(7),
        fullId.shiftRight(ctx.pageTableRowShift).mul(VSM_PAGE_TABLE_TEX2D_SIZE_Y)
    ).toVar();
    const addressX = texelOffsetX.add(pageAddressX).toVar();
    const addressY = texelOffsetY.add(pageAddressY).toVar();

    const value = ctx.pageTable.element(addressY.mul(ctx.pageTableWidth).add(addressX)).toVar();
    const anyLODValid = value.shiftRight(31).equal(1).toVar();
    const lodOffset = value.shiftRight(20).bitAnd(0x3f).toVar();
    const result: IShadowPhysicalPageTsl = {
        PhysicalAddressX: value.bitAnd(0x3ff).toVar(),
        PhysicalAddressY: value.shiftRight(10).bitAnd(0x3ff).toVar(),
        LODOffset: lodOffset,
        bAnyLODValid: anyLODValid,
        // The flag bits are tested via shifts (small constants only): a 0x80000000-class
        // literal through the TSL constant path degenerated the bitAnd and made the gate
        // always true (observed on Metal/Dawn).
        bIsSecondaryRequest: value.shiftRight(29).bitAnd(1).equal(1).toVar(),
        bThisLODValidForRendering: value.shiftRight(30).bitAnd(1).equal(1).toVar(),
        // `bAnyMipValid && LODOffset == 0`
        bThisLODValid: anyLODValid.and(lodOffset.equal(0)).toVar()
    };
    return result;
}

/**
 * `CalcClipmapRelativeTransform` (ProjectionCommon.ush:220-238): UV/depth conversion from
 * clipmap level `handleId` to `handleId + levelOffset`.
 */
export function calcClipmapRelativeTransform(
    ctx: IVirtualShadowMapSamplingContext,
    handleId: TslNode,
    levelOffset: TslNode
): { Scale: TslNode; BiasX: TslNode; BiasY: TslNode; BiasZ: TslNode } {
    const offsetAX = vsmProjectionInt(ctx, handleId, VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET);
    const offsetAY = vsmProjectionInt(
        ctx,
        handleId,
        VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET + 4
    );
    const offsetBX = vsmProjectionInt(
        ctx,
        handleId.add(levelOffset),
        VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET
    );
    const offsetBY = vsmProjectionInt(
        ctx,
        handleId.add(levelOffset),
        VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET + 4
    );

    const offsetIsNegative = levelOffset.lessThan(0);
    // `LevelOffset >= 0 ? rcp(float(1U << LevelOffset)) : float(1U << (-LevelOffset))`.
    // The LODOffset word is u32; the negative branch goes through i32 (WGSL has no unary
    // minus on u32 and a select still compiles both sides).
    const offsetAsInt = levelOffset.toInt();
    const scale = select(
        offsetIsNegative,
        float(uint(1).shiftLeft(uint(offsetAsInt.negate()))),
        float(1.0).div(float(uint(1).shiftLeft(levelOffset)))
    );
    const offsetZA = vsmProjectionFloat(
        ctx,
        handleId,
        VSM_PSD_OFFSET_SHADOW_VIEW_TO_CLIP + (3 * 4 + 2) * 4
    );
    const offsetZB = vsmProjectionFloat(
        ctx,
        handleId.add(levelOffset),
        VSM_PSD_OFFSET_SHADOW_VIEW_TO_CLIP + (3 * 4 + 2) * 4
    );
    return {
        Scale: scale,
        BiasX: float(0.25).mul(float(offsetBX.sub(float(scale).mul(float(offsetAX))))),
        BiasY: float(0.25).mul(float(offsetBY.sub(float(scale).mul(float(offsetAY))))),
        BiasZ: offsetZB.sub(float(scale).mul(offsetZA))
    };
}

/**
 * `CalcClipmapOffsetLevelPage` (ProjectionCommon.ush:243-252): entirely integer math so the
 * coarser fallback page lookup stays exact. `VSM_LEVEL0_DIM_PAGES_XY >> 2` = 32.
 */
export function calcClipmapOffsetLevelPage(
    ctx: IVirtualShadowMapSamplingContext,
    basePageX: TslNode,
    basePageY: TslNode,
    handleId: TslNode,
    levelOffset: TslNode
): { X: TslNode; Y: TslNode } {
    const offsetScale = int(32);
    const basePageOffsetX = offsetScale.mul(
        vsmProjectionInt(ctx, handleId, VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET)
    );
    const basePageOffsetY = offsetScale.mul(
        vsmProjectionInt(ctx, handleId, VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET + 4)
    );
    const levelPageOffsetX = offsetScale.mul(
        vsmProjectionInt(
            ctx,
            handleId.add(levelOffset),
            VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET
        )
    );
    const levelPageOffsetY = offsetScale.mul(
        vsmProjectionInt(
            ctx,
            handleId.add(levelOffset),
            VSM_PSD_OFFSET_CLIPMAP_CORNER_RELATIVE_OFFSET + 4
        )
    );
    // UE does the whole expression in signed integer math (the corner offsets are IntPoint and
    // can be negative), then the result is consumed as uint2.
    const x = basePageX
        .toInt()
        .sub(basePageOffsetX)
        .add(levelPageOffsetX.shiftLeft(levelOffset))
        .shiftRight(levelOffset);
    const y = basePageY
        .toInt()
        .sub(basePageOffsetY)
        .add(levelPageOffsetY.shiftLeft(levelOffset))
        .shiftRight(levelOffset);
    return { X: x, Y: y };
}

/** `InitVirtualShadowMapSample` (ProjectionCommon.ush:148-158). */
export function initVirtualShadowMapSample(): IVirtualShadowMapSampleTsl {
    return {
        Depth: float(0).toVar(),
        MipLevel: float(0).toVar(),
        VirtualShadowMapHandleId: uint(0).toVar(),
        bValid: float(0).toVar(),
        VirtualTexelAddressX: float(0).toVar(),
        VirtualTexelAddressY: float(0).toVar(),
        VirtualTexelAddressFloatX: float(0).toVar(),
        VirtualTexelAddressFloatY: float(0).toVar(),
        PhysicalTexelAddressX: float(0).toVar(),
        PhysicalTexelAddressY: float(0).toVar()
    };
}

/** `InitVirtualShadowMapSampleResult` (ProjectionCommon.ush:413-425). */
export function initVirtualShadowMapSampleResult(): IVirtualShadowMapSampleResultTsl {
    return {
        bValid: float(0).toVar(),
        ShadowFactor: float(1.0).toVar(),
        OccluderDistance: float(-1.0).toVar(),
        ClipmapOrMipLevel: float(0).toVar(),
        RayCount: float(0).toVar(),
        VirtualTexelAddressX: float(0).toVar(),
        VirtualTexelAddressY: float(0).toVar(),
        PhysicalTexelAddressX: float(0).toVar(),
        PhysicalTexelAddressY: float(0).toVar()
    };
}

/**
 * `SampleVirtualShadowMapClipmap` (ProjectionCommon.ush:256-327), the non-debug path: sample
 * from the given clipmap level onwards to coarser levels if no valid data is present.
 */
export function sampleVirtualShadowMapClipmap(
    ctx: IVirtualShadowMapSamplingContext,
    handleId: TslNode,
    shadowMapUV: TslNode,
    outTransform?: { DepthScale: TslNode; DepthBias: TslNode }
): IVirtualShadowMapSampleTsl {
    const result = initVirtualShadowMapSample();

    const basePageX = uint(shadowMapUV.x.mul(128));
    const basePageY = uint(shadowMapUV.y.mul(128));
    const physicalPageEntry = shadowGetPhysicalPage(ctx, handleId, basePageX, basePageY);

    If(physicalPageEntry.bAnyLODValid, () => {
        const clipmapLevelOffset = physicalPageEntry.LODOffset.toVar();
        const clipmapLevelHandleId = handleId.add(clipmapLevelOffset).toVar();

        const virtualTexelAddressFloat = shadowMapUV
            .mul(float(VSM_VIRTUAL_MAX_RESOLUTION_XY))
            .toVar();
        // NOTE: uvec2(), not uint(): three's uint() on a vec2 narrows to a SCALAR u32
        // (ConvertNode to 'uint'), after which `.x` and `.y` both read the x component —
        // the sampled texel Y was the texel X and every lookup missed (observed live:
        // VirtualTexelAddressY == VirtualTexelAddressX). Component-wise cast is uvec2.
        const virtualTexelAddress = uvec2(virtualTexelAddressFloat).toVar();
        const depthLevelScale = float(1.0).toVar();
        const depthLevelBias = float(0.0).toVar();

        If(clipmapLevelOffset.greaterThan(0), () => {
            // Compute the virtual page in the offset level by integer math and clamp to the
            // edges to avoid any precision issues at borders.
            const vPage = calcClipmapOffsetLevelPage(
                ctx,
                basePageX,
                basePageY,
                handleId,
                clipmapLevelOffset
            );
            const virtualTexelAddressMinX = vPage.X.mul(VSM_PAGE_SIZE);
            const virtualTexelAddressMinY = vPage.Y.mul(VSM_PAGE_SIZE);

            const transform = calcClipmapRelativeTransform(ctx, handleId, clipmapLevelOffset);
            const clipmapUV = vec2(
                shadowMapUV.x.mul(transform.Scale).add(transform.BiasX),
                shadowMapUV.y.mul(transform.Scale).add(transform.BiasY)
            );
            depthLevelScale.assign(transform.Scale);
            depthLevelBias.assign(transform.BiasZ);
            if (outTransform !== undefined) {
                outTransform.DepthScale.assign(transform.Scale);
                outTransform.DepthBias.assign(transform.BiasZ);
            }

            // NOTE: Do not clamp the float address as it messes with optimal slope bias.
            virtualTexelAddressFloat.assign(clipmapUV.mul(float(VSM_VIRTUAL_MAX_RESOLUTION_XY)));
            virtualTexelAddress.assign(
                clamp(
                    uvec2(virtualTexelAddressFloat),
                    uvec2(virtualTexelAddressMinX, virtualTexelAddressMinY),
                    uvec2(
                        virtualTexelAddressMinX.add(VSM_PAGE_SIZE - 1),
                        virtualTexelAddressMinY.add(VSM_PAGE_SIZE - 1)
                    )
                )
            );

            const coarser = shadowGetPhysicalPage(ctx, clipmapLevelHandleId, vPage.X, vPage.Y);
            physicalPageEntry.PhysicalAddressX.assign(coarser.PhysicalAddressX);
            physicalPageEntry.PhysicalAddressY.assign(coarser.PhysicalAddressY);
            physicalPageEntry.bThisLODValid.assign(coarser.bThisLODValid);
        });

        // NOTE: This really should be valid if we got here.
        If(physicalPageEntry.bThisLODValid, () => {
            result.PhysicalTexelAddressX.assign(
                physicalPageEntry.PhysicalAddressX.mul(VSM_PAGE_SIZE).add(
                    virtualTexelAddress.x.bitAnd(VSM_PAGE_SIZE_MASK)
                )
            );
            result.PhysicalTexelAddressY.assign(
                physicalPageEntry.PhysicalAddressY.mul(VSM_PAGE_SIZE).add(
                    virtualTexelAddress.y.bitAnd(VSM_PAGE_SIZE_MASK)
                )
            );
            // Convert depth back into the original reference clipmap level range.
            result.Depth.assign(
                sampleVirtualShadowMapPhysicalDepth(
                    ctx,
                    result.PhysicalTexelAddressX,
                    result.PhysicalTexelAddressY
                )
                    .sub(depthLevelBias)
                    .div(depthLevelScale)
            );
            result.MipLevel.assign(0);
            result.VirtualShadowMapHandleId.assign(clipmapLevelHandleId);
            result.bValid.assign(1);
            result.VirtualTexelAddressX.assign(virtualTexelAddress.x);
            result.VirtualTexelAddressY.assign(virtualTexelAddress.y);
            result.VirtualTexelAddressFloatX.assign(virtualTexelAddressFloat.x);
            result.VirtualTexelAddressFloatY.assign(virtualTexelAddressFloat.y);
        });
    });

    return result;
}

/**
 * `ComputeVirtualShadowMapOptimalSlopeBias` (ProjectionCommon.ush:329-360); `bClamp` is always
 * true at the directional call sites.
 */
export function computeVirtualShadowMapOptimalSlopeBias(
    ctx: IVirtualShadowMapSamplingContext,
    requestedHandleId: TslNode,
    smSample: IVirtualShadowMapSampleTsl,
    shadowTranslatedWorldPosition: TslNode,
    estimatedGeoWorldNormal: TslNode
): TslNode {
    const sampledHandleId = smSample.VirtualShadowMapHandleId;
    const normalPlaneTranslatedWorld = vec4(
        estimatedGeoWorldNormal,
        dot(estimatedGeoWorldNormal, shadowTranslatedWorldPosition).negate()
    );
    const normalPlaneUV = vsmProjectionMulRowVector(
        ctx,
        sampledHandleId,
        VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV_NORMAL,
        normalPlaneTranslatedWorld
    );

    const depthSlopeUV = vec2(
        normalPlaneUV.x.negate().div(normalPlaneUV.z),
        normalPlaneUV.y.negate().div(normalPlaneUV.z)
    );
    const mipLevel = smSample.MipLevel.toInt();
    const mipLevelDim = float(uint(VSM_VIRTUAL_MAX_RESOLUTION_XY).shiftRight(mipLevel));
    const texelCenter = vec2(smSample.VirtualTexelAddressX, smSample.VirtualTexelAddressY).add(0.5);
    const texelCenterOffsetUV = texelCenter
        .sub(vec2(smSample.VirtualTexelAddressFloatX, smSample.VirtualTexelAddressFloatY))
        .div(mipLevelDim);
    // 2x factor due to lack of precision (probably).
    const optimalSlopeBias = float(2.0)
        .mul(max(0.0, dot(depthSlopeUV, texelCenterOffsetUV)))
        .toVar();

    // Clamp to avoid excessive degenerate slope biases causing flickering lit pixels.
    const viewToClip33 = vsmProjectionFloat(
        ctx,
        sampledHandleId,
        VSM_PSD_OFFSET_SHADOW_VIEW_TO_CLIP + (2 * 4 + 2) * 4
    );
    optimalSlopeBias.assign(min(optimalSlopeBias, float(100.0).mul(viewToClip33).abs()));

    // Adjust depth scale if we sampled a different clipmap level (always coarser).
    optimalSlopeBias.assign(
        optimalSlopeBias.mul(float(uint(1).shiftLeft(sampledHandleId.sub(requestedHandleId))))
    );
    return optimalSlopeBias;
}

/** `ComputeOccluderDistanceOrtho` (ProjectionCommon.ush:364-372). */
export function computeOccluderDistanceOrtho(
    ctx: IVirtualShadowMapSamplingContext,
    handleId: TslNode,
    occluderDepth: TslNode,
    receiverDepth: TslNode
): TslNode {
    const viewToClip43 = vsmProjectionFloat(
        ctx,
        handleId,
        VSM_PSD_OFFSET_SHADOW_VIEW_TO_CLIP + (3 * 4 + 2) * 4
    );
    const viewToClip33 = vsmProjectionFloat(
        ctx,
        handleId,
        VSM_PSD_OFFSET_SHADOW_VIEW_TO_CLIP + (2 * 4 + 2) * 4
    );
    const occluderViewZ = occluderDepth.sub(viewToClip43).div(viewToClip33);
    const receiverViewZ = receiverDepth.sub(viewToClip43).div(viewToClip33);
    // No perspective projection, so simple difference gets us the distance.
    return max(VIRTUAL_SHADOW_MAP_MIN_OCCLUDER_DISTANCE, receiverViewZ.sub(occluderViewZ));
}

/**
 * `SampleVirtualShadowMapDirectional` (ProjectionCommon.ush:442-507), handle form.
 * `translatedWorldPosition` is in primary-view translated world (cm, rotation frame);
 * `sceneDepth` is unused while `VSM_WITH_DOF_BIAS` is 0 but kept for the signature parity.
 */
export function sampleVirtualShadowMapDirectional(
    ctx: IVirtualShadowMapSamplingContext,
    handleId: TslNode,
    translatedWorldPosition: TslNode,
    rayStartDistance: TslNode,
    estimatedGeoWorldNormal: TslNode,
    useOptimalBias: boolean,
    sceneDepth: TslNode
): IVirtualShadowMapSampleResultTsl {
    const rayStart = max(rayStartDistance, 0.0);

    const baseHandleId = handleId.toVar();
    const clipmapLevelFloat = calcBiasedAbsoluteClipmapLevelForSampling(
        ctx,
        baseHandleId,
        translatedWorldPosition
    ).toVar();
    const clipmapLevel = clipmapLevelFloat.floor().toInt();
    const packedClipmapLevel = vsmProjectionInt(
        ctx,
        baseHandleId,
        VSM_PSD_OFFSET_CLIPMAP_LEVEL_PACKED
    ).toVar();
    const baseClipmapLevel = select(
        packedClipmapLevel.equal(-1),
        int(VSM_PACKED_CLIP_LEVEL_BIAS),
        packedClipmapLevel.shiftRight(16).sub(VSM_PACKED_CLIP_LEVEL_BIAS)
    ).toVar();
    const baseClipmapLevelCountRemaining = select(
        packedClipmapLevel.equal(-1),
        int(-1),
        packedClipmapLevel.bitAnd(0xff)
    ).toVar();
    const clipmapIndex = max(int(0), clipmapLevel.sub(baseClipmapLevel)).toVar();

    const result = initVirtualShadowMapSampleResult();
    If(clipmapIndex.lessThan(baseClipmapLevelCountRemaining), () => {
        const clipmapLevelHandleId = baseHandleId.add(clipmapIndex).toVar();

        // No perspective divide needed for ortho projection.
        const viewToShadowTranslation = getViewToShadowTranslation(ctx, clipmapLevelHandleId);
        const shadowTranslatedWorldPosition = translatedWorldPosition.add(viewToShadowTranslation);
        const shadowUVz = vsmProjectionMulRowVector(
            ctx,
            clipmapLevelHandleId,
            VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV,
            vec4(shadowTranslatedWorldPosition, 1.0)
        );

        const smSample = sampleVirtualShadowMapClipmap(ctx, clipmapLevelHandleId, shadowUVz.xy);

        If(smSample.bValid.notEqual(0), () => {
            result.bValid.assign(1);
            result.ShadowFactor.assign(1.0);
            result.OccluderDistance.assign(-1.0);
            result.ClipmapOrMipLevel.assign(
                vsmProjectionInt(
                    ctx,
                    smSample.VirtualShadowMapHandleId,
                    VSM_PSD_OFFSET_CLIPMAP_LEVEL_PACKED
                )
                    .shiftRight(16)
                    .sub(VSM_PACKED_CLIP_LEVEL_BIAS)
            );
            result.VirtualTexelAddressX.assign(smSample.VirtualTexelAddressX);
            result.VirtualTexelAddressY.assign(smSample.VirtualTexelAddressY);
            result.PhysicalTexelAddressX.assign(smSample.PhysicalTexelAddressX);
            result.PhysicalTexelAddressY.assign(smSample.PhysicalTexelAddressY);
            result.RayCount.assign(1);

            let optimalSlopeBias = float(0.0);
            if (useOptimalBias) {
                optimalSlopeBias = computeVirtualShadowMapOptimalSlopeBias(
                    ctx,
                    clipmapLevelHandleId,
                    smSample,
                    shadowTranslatedWorldPosition,
                    estimatedGeoWorldNormal
                );
            }

            const rayStartBias = rayStart
                .negate()
                .mul(
                    vsmProjectionFloat(
                        ctx,
                        clipmapLevelHandleId,
                        VSM_PSD_OFFSET_SHADOW_VIEW_TO_CLIP + (2 * 4 + 2) * 4
                    )
                );
            const biasedDepth = smSample.Depth.sub(optimalSlopeBias).sub(rayStartBias);

            If(biasedDepth.greaterThan(shadowUVz.z), () => {
                result.ShadowFactor.assign(0.0);
                result.OccluderDistance.assign(
                    computeOccluderDistanceOrtho(
                        ctx,
                        clipmapLevelHandleId,
                        smSample.Depth,
                        shadowUVz.z
                    )
                );
            });
        });
    });

    return result;
}
