/* Copyright (C) 2025 flywave.gl contributors */

/**
 * TSL port of UE's directional-light virtual shadow map trace:
 * `Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapProjectionDirectional.ush` (5.8.4)
 * with its SMRT instantiation of `VirtualShadowMapSMRTTemplate.ush`.
 *
 * Scope notes (phase 4, see the projection file header for resource substitutions):
 * - `DistanceFromViewOrigin` uses `length(TranslatedWorldPosition)` directly: UE computes
 *   `ViewPosition = mul(TranslatedWorldPosition, View.TranslatedWorldToView)` and takes its
 *   length; `TranslatedWorldToView` is rotation-only and translated world already originates at
 *   the camera, so the rotation cancels inside the length.
 * - The per-ray early exits (`COMPUTESHADER` + `WaveActiveAllTrue`,
 *   ProjectionDirectional.ush:280-305) run only when the caller confirms the `subgroups`
 *   feature; `WaveActiveAllTrue(x)` is expressed as `subgroupOr(mask(x)) == 0` (three r187 has
 *   no `subgroupAll`). Without subgroups the trace always runs the full `RayCount` (the plan's
 *   wave fallback decision).
 * - `Light.Direction` / `SourceRadius` arrive as explicit uniforms (flywave has no
 *   `FLightShaderParameters` struct in the material graph).
 */

import {
    type TslNode,
    Break,
    clamp,
    cos,
    cross,
    dot,
    exp2,
    float,
    If,
    int,
    length,
    max,
    min,
    normalize,
    select,
    sin,
    subgroupOr,
    uint,
    uvec2,
    vec2,
    vec3,
    vec4,
    vsmLoop as Loop
} from "../gpu/VirtualShadowMapTslInterop";
import {
    VSM_PACKED_CLIP_LEVEL_BIAS,
    VSM_VIRTUAL_MAX_RESOLUTION_XY
} from "../VirtualShadowMapDefinitions";
import {
    type IVirtualShadowMapSampleResultTsl,
    type IVirtualShadowMapSamplingContext,
    calcBiasedAbsoluteClipmapLevelForSampling,
    computeOccluderDistanceOrtho,
    getViewToShadowTranslation,
    initVirtualShadowMapSampleResult,
    sampleVirtualShadowMapClipmap,
    sampleVirtualShadowMapPhysicalDepth,
    VSM_PSD_OFFSET_CLIPMAP_LEVEL_PACKED,
    VSM_PSD_OFFSET_RESOLUTION_LOD_BIAS,
    VSM_PSD_OFFSET_SHADOW_VIEW_TO_CLIP,
    VSM_PSD_OFFSET_TEXEL_DITHER_SCALE,
    VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV,
    VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV_NORMAL,
    vsmProjectionFloat,
    vsmProjectionInt,
    vsmProjectionMulRowVector
} from "./VirtualShadowMapSamplingProjection";
import { smrtRayCast, virtualShadowMapGetRandomSample } from "./VirtualShadowMapSMRT";

/** FVirtualShadowMapHandle invalid sentinel (`INDEX_NONE`). */
export const VSM_HANDLE_INVALID = 0xffffffff;

/** `ComputeDepthSlopeDirectionalUV` (ProjectionDirectional.ush:16-29). */
export function computeDepthSlopeDirectionalUV(
    ctx: IVirtualShadowMapSamplingContext,
    handleId: TslNode,
    estimatedGeoWorldNormal: TslNode
): TslNode {
    const normalPlaneUV = vsmProjectionMulRowVector(
        ctx,
        handleId,
        VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV_NORMAL,
        vec4(estimatedGeoWorldNormal, 0.0)
    );
    // Clamp to avoid excessive degenerate slope biases causing flickering lit pixels.
    return clamp(
        vec2(
            normalPlaneUV.x.negate().div(normalPlaneUV.z),
            normalPlaneUV.y.negate().div(normalPlaneUV.z)
        ),
        -0.05,
        0.05
    );
}

/** `ComputeOptimalSlopeBiasDirectional` (ProjectionDirectional.ush:31-36). */
export function computeOptimalSlopeBiasDirectional(
    depthSlopeUV: TslNode,
    offsetUV: TslNode
): TslNode {
    return float(2.0).mul(max(0.0, dot(depthSlopeUV, offsetUV)));
}

/** Row-vector `mul(float4(v, w), TranslatedWorldToShadowUVMatrix)` (xyz of the result). */
function mulWorldToShadowUVZ(
    ctx: IVirtualShadowMapSamplingContext,
    handleId: TslNode,
    v: TslNode
): TslNode {
    return vsmProjectionMulRowVector(ctx, handleId, VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV, v)
        .xyz;
}

/**
 * `GetMappedClipmap` (ProjectionDirectional.ush:38-71): the (unbiased) most detailed clipmap
 * level guaranteed to have a page table entry at the ray origin. Returns the handle id plus a
 * validity flag (UE returns `MakeInvalid()`).
 */
export function getMappedClipmap(
    ctx: IVirtualShadowMapSamplingContext,
    handleId: TslNode,
    rayOriginTranslatedWorld: TslNode
): { ClipmapHandleId: TslNode; bValid: TslNode } {
    const clipmapHandleId = uint(0).toVar();
    const bValid = float(0).toVar();

    const packedLevel = vsmProjectionInt(
        ctx,
        handleId,
        VSM_PSD_OFFSET_CLIPMAP_LEVEL_PACKED
    ).toVar();
    const baseClipmapLevel = select(
        packedLevel.equal(-1),
        int(VSM_PACKED_CLIP_LEVEL_BIAS),
        packedLevel.shiftRight(16).sub(VSM_PACKED_CLIP_LEVEL_BIAS)
    ).toVar();
    const baseClipmapLevelCountRemaining = select(
        packedLevel.equal(-1),
        int(-1),
        packedLevel.bitAnd(0xff)
    ).toVar();

    const clipmapLevelFloat = calcBiasedAbsoluteClipmapLevelForSampling(
        ctx,
        handleId,
        rayOriginTranslatedWorld
    );
    const clipmapIndex = max(
        int(0),
        clipmapLevelFloat.floor().toInt().sub(baseClipmapLevel)
    ).toVar();

    If(clipmapIndex.lessThan(baseClipmapLevelCountRemaining), () => {
        const mappedHandleId = handleId.add(uint(clipmapIndex)).toVar();

        // `RayStartUVZ`: clipmap origin should be near shaded samples, so shadow translated
        // world should be regular range.
        const viewToShadowTranslation = getViewToShadowTranslation(ctx, mappedHandleId);
        const rayOriginShadowTranslatedWorld =
            rayOriginTranslatedWorld.add(viewToShadowTranslation);
        const rayStartUVZ = mulWorldToShadowUVZ(
            ctx,
            mappedHandleId,
            vec4(rayOriginShadowTranslatedWorld, 1.0)
        );

        // We don't need the actual sample here, we're just looking for the best mapped page at
        // the ray origin (the unused sample fields are dead through DCE).
        const shadowSample = sampleVirtualShadowMapClipmap(ctx, mappedHandleId, rayStartUVZ.xy);

        const finalIndex = clipmapIndex.toVar();
        If(
            shadowSample.bValid
                .notEqual(0)
                .and(shadowSample.VirtualShadowMapHandleId.greaterThan(mappedHandleId)),
            () => {
                finalIndex.addAssign(
                    shadowSample.VirtualShadowMapHandleId.toInt().sub(mappedHandleId.toInt())
                );
            }
        );

        clipmapHandleId.assign(handleId.add(uint(finalIndex)));
        bValid.assign(1);
    }).Else(() => {
        clipmapHandleId.assign(VSM_HANDLE_INVALID);
        bValid.assign(0);
    });

    return { ClipmapHandleId: clipmapHandleId, bValid };
}

/** FSMRTClipmapRayState (ProjectionDirectional.ush:73-82), node form.
 * The page cache is the approved mechanism optimization ([[vsm-port-plan]]): a ray's samples
 * nearly always land in one page, so the resolved page-table entry (and its depth transform)
 * is keyed by (handle, base page) and the table read is skipped on a hit. */
interface ISMRTClipmapRayState {
    ClipmapHandleId: TslNode;
    RayStartUVZ: TslNode;
    RayStepUVZ: TslNode;
    ExtrapolateSlope: TslNode;
    PhysicalTexelAddressX: TslNode;
    PhysicalTexelAddressY: TslNode;
    VirtualTexelAddressX: TslNode;
    VirtualTexelAddressY: TslNode;
    SampledClipmapHandleId: TslNode;
    CacheKeyHandle: TslNode;
    CacheKeyPageX: TslNode;
    CacheKeyPageY: TslNode;
    CachePhysPageX: TslNode;
    CachePhysPageY: TslNode;
    CacheDepthScale: TslNode;
    CacheDepthBias: TslNode;
    CacheValid: TslNode;
}

/** `SMRTClipmapRayInitialize` (ProjectionDirectional.ush:84-122). */
export function smrtClipmapRayInitialize(
    ctx: IVirtualShadowMapSamplingContext,
    clipmapHandleId: TslNode,
    rayOriginShadowTranslatedWorld: TslNode,
    rayDir: TslNode,
    rayLength: TslNode,
    rayStartOffset: TslNode,
    depthSlopeUV: TslNode,
    texelOffset: TslNode,
    extrapolateSlope: TslNode
): ISMRTClipmapRayState {
    const rayStart = rayOriginShadowTranslatedWorld.add(rayDir.mul(rayStartOffset));
    const rayVector = rayDir.mul(rayLength);

    const rayStartUVZ = mulWorldToShadowUVZ(ctx, clipmapHandleId, vec4(rayStart, 1.0)).toVar();
    const rayStepUVZ = mulWorldToShadowUVZ(ctx, clipmapHandleId, vec4(rayVector, 0.0));

    // Texel dither to hide aliasing.
    const viewToClip33 = vsmProjectionFloat(
        ctx,
        clipmapHandleId,
        VSM_PSD_OFFSET_SHADOW_VIEW_TO_CLIP + (2 * 4 + 2) * 4
    );
    const optimalBias = computeOptimalSlopeBiasDirectional(depthSlopeUV, texelOffset).toVar();
    // Subtract off any portion of the bias already covered by the ray start offset.
    optimalBias.assign(max(0.0, optimalBias.sub(rayStartOffset.mul(viewToClip33).abs())));
    rayStartUVZ.x.addAssign(texelOffset.x);
    rayStartUVZ.y.addAssign(texelOffset.y);
    rayStartUVZ.z.addAssign(optimalBias);

    // Max depth slope for slope-based extrapolation; scaled so it doesn't change with ZRange.
    const extrapolated = extrapolateSlope.mul(viewToClip33).abs();

    return {
        ClipmapHandleId: clipmapHandleId,
        RayStartUVZ: rayStartUVZ,
        RayStepUVZ: rayStepUVZ,
        ExtrapolateSlope: extrapolated,
        PhysicalTexelAddressX: float(0).toVar(),
        PhysicalTexelAddressY: float(0).toVar(),
        VirtualTexelAddressX: float(0).toVar(),
        VirtualTexelAddressY: float(0).toVar(),
        SampledClipmapHandleId: uint(0).toVar(),
        CacheKeyHandle: uint(0xffffffff).toVar(),
        CacheKeyPageX: uint(0xffffffff).toVar(),
        CacheKeyPageY: uint(0xffffffff).toVar(),
        CachePhysPageX: uint(0).toVar(),
        CachePhysPageY: uint(0).toVar(),
        CacheDepthScale: float(1).toVar(),
        CacheDepthBias: float(0).toVar(),
        CacheValid: float(0).toVar()
    };
}

/** `SMRTFindSample` (ProjectionDirectional.ush:124-145). */
export function smrtFindSample(
    ctx: IVirtualShadowMapSamplingContext,
    rayState: ISMRTClipmapRayState,
    sampleTime: TslNode
): {
    bValid: TslNode;
    SampleDepth: TslNode;
    ReferenceDepth: TslNode;
    ExtrapolateSlope: TslNode;
    bResetExtrapolation: TslNode;
} {
    const sampleUVZ = rayState.RayStartUVZ.add(rayState.RayStepUVZ.mul(sampleTime)).toVar();
    const shadowSample = sampleVirtualShadowMapClipmap(ctx, rayState.ClipmapHandleId, sampleUVZ.xy);

    If(shadowSample.bValid.notEqual(0), () => {
        rayState.VirtualTexelAddressX.assign(shadowSample.VirtualTexelAddressX);
        rayState.VirtualTexelAddressY.assign(shadowSample.VirtualTexelAddressY);
        rayState.PhysicalTexelAddressX.assign(shadowSample.PhysicalTexelAddressX);
        rayState.PhysicalTexelAddressY.assign(shadowSample.PhysicalTexelAddressY);
        rayState.SampledClipmapHandleId.assign(shadowSample.VirtualShadowMapHandleId);
    });

    return {
        bValid: shadowSample.bValid,
        SampleDepth: shadowSample.Depth,
        // ReferenceDepth must always be set, even if the sample is invalid (template contract).
        ReferenceDepth: sampleUVZ.z,
        ExtrapolateSlope: rayState.ExtrapolateSlope,
        bResetExtrapolation: float(0)
    };
}

/**
 * `SMRTFindSample` with the per-ray page cache (the approved mechanism optimization): a
 * ray's samples nearly always land in one page, so the resolved page-table entry and its
 * depth transform are keyed by (handle, base page) and the table walk is skipped on a hit.
 *
 * Cache invariant (the hit path recomputes the in-page texel from the *requested* level's
 * virtual texel and applies the stored depth transform): an entry may only be served when
 * the resolution stayed at the requested clipmap level (`LODOffset == 0`, identity
 * transform). A coarser-fallback or unmapped resolution must not be cached — the hit path
 * would read a fallback physical page with the requested level's texel offset and no page
 * clamp, yielding arbitrary depths (visible as alternating light/dark bands along SMRT ray
 * steps). UE walks the page table for every sample (`SMRTFindSample`,
 * ProjectionDirectional.ush:124-145); fallback levels in the SMRT loop are an expected,
 * supported case there.
 */
export function smrtFindSampleCached(
    ctx: IVirtualShadowMapSamplingContext,
    rayState: ISMRTClipmapRayState,
    sampleTime: TslNode
): {
    bValid: TslNode;
    SampleDepth: TslNode;
    ReferenceDepth: TslNode;
    ExtrapolateSlope: TslNode;
    bResetExtrapolation: TslNode;
} {
    const sampleUVZ = rayState.RayStartUVZ.add(rayState.RayStepUVZ.mul(sampleTime)).toVar();
    const basePageX = uint(sampleUVZ.x.mul(128));
    const basePageY = uint(sampleUVZ.y.mul(128));

    const hit = rayState.CacheKeyHandle.equal(rayState.ClipmapHandleId)
        .and(rayState.CacheKeyPageX.equal(basePageX))
        .and(rayState.CacheKeyPageY.equal(basePageY))
        .toVar();

    const bValid = float(0).toVar();
    const sampleDepth = float(0).toVar();
    const virtualTexel = uvec2(sampleUVZ.xy.mul(VSM_VIRTUAL_MAX_RESOLUTION_XY));

    If(hit, () => {
        // Within-page texel is per-sample; the resolved page is not.
        const physX = rayState.CachePhysPageX.mul(128).add(virtualTexel.x.bitAnd(127));
        const physY = rayState.CachePhysPageY.mul(128).add(virtualTexel.y.bitAnd(127));
        const depth = sampleVirtualShadowMapPhysicalDepth(ctx, physX, physY)
            .sub(rayState.CacheDepthBias)
            .div(rayState.CacheDepthScale);
        bValid.assign(rayState.CacheValid);
        sampleDepth.assign(depth);
        rayState.VirtualTexelAddressX.assign(virtualTexel.x);
        rayState.VirtualTexelAddressY.assign(virtualTexel.y);
        rayState.PhysicalTexelAddressX.assign(physX);
        rayState.PhysicalTexelAddressY.assign(physY);
        rayState.SampledClipmapHandleId.assign(rayState.ClipmapHandleId);
    }).Else(() => {
        const outTransform = { DepthScale: float(1).toVar(), DepthBias: float(0).toVar() };
        const shadowSample = sampleVirtualShadowMapClipmap(
            ctx,
            rayState.ClipmapHandleId,
            sampleUVZ.xy,
            outTransform
        );
        bValid.assign(shadowSample.bValid);
        sampleDepth.assign(shadowSample.Depth);
        rayState.VirtualTexelAddressX.assign(shadowSample.VirtualTexelAddressX);
        rayState.VirtualTexelAddressY.assign(shadowSample.VirtualTexelAddressY);
        rayState.PhysicalTexelAddressX.assign(shadowSample.PhysicalTexelAddressX);
        rayState.PhysicalTexelAddressY.assign(shadowSample.PhysicalTexelAddressY);
        rayState.SampledClipmapHandleId.assign(shadowSample.VirtualShadowMapHandleId);
        // Only a resolution that stayed at the requested level may be cached (see the
        // function doc): for a coarser fallback or an unmapped page the requested-level
        // handle never matches, and the entry is invalidated so every later sample of this
        // page keeps taking the exact full-resolution path.
        If(shadowSample.VirtualShadowMapHandleId.equal(rayState.ClipmapHandleId), () => {
            rayState.CacheKeyHandle.assign(rayState.ClipmapHandleId);
            rayState.CacheKeyPageX.assign(basePageX);
            rayState.CacheKeyPageY.assign(basePageY);
            rayState.CacheValid.assign(shadowSample.bValid);
            rayState.CachePhysPageX.assign(uint(shadowSample.PhysicalTexelAddressX.div(128)));
            rayState.CachePhysPageY.assign(uint(shadowSample.PhysicalTexelAddressY.div(128)));
            rayState.CacheDepthScale.assign(outTransform.DepthScale);
            rayState.CacheDepthBias.assign(outTransform.DepthBias);
        }).Else(() => {
            rayState.CacheKeyHandle.assign(uint(0xffffffff));
            rayState.CacheKeyPageX.assign(uint(0xffffffff));
            rayState.CacheKeyPageY.assign(uint(0xffffffff));
            rayState.CacheValid.assign(float(0));
        });
    });

    return {
        bValid,
        SampleDepth: sampleDepth,
        // ReferenceDepth must always be set, even if the sample is invalid (template contract).
        ReferenceDepth: sampleUVZ.z,
        ExtrapolateSlope: rayState.ExtrapolateSlope,
        bResetExtrapolation: float(0)
    };
}

/** `UniformSampleDiskConcentric` (PathTracing/Utilities/Util.ush, Shirley concentric mapping). */
export function uniformSampleDiskConcentric(e: TslNode): TslNode {
    const dir = vec2(e.x.mul(2.0).sub(1.0), e.y.mul(2.0).sub(1.0));
    const radius = float(0).toVar();
    const theta = float(0).toVar();
    If(dir.x.abs().greaterThan(dir.y.abs()), () => {
        radius.assign(dir.x);
        theta.assign(float(0.7853981634).mul(dir.y.div(dir.x)));
    }).Else(() => {
        radius.assign(dir.y);
        theta.assign(float(1.5707963268).sub(float(0.7853981634).mul(dir.x.div(dir.y))));
    });
    return vec2(radius.mul(cos(theta)), radius.mul(sin(theta)));
}

/** `GetRandomDirectionalLightRayDir` (ProjectionDirectional.ush:153-164). */
export function getRandomDirectionalLightRayDir(
    lightDirection: TslNode,
    lightSourceRadius: TslNode,
    e: TslNode
): TslNode {
    const rayDir = vec3(lightDirection).toVar();
    const diskUV = uniformSampleDiskConcentric(e).mul(lightSourceRadius);
    const n = vec3(rayDir);
    const dPdu = cross(
        n,
        select(n.x.abs().greaterThan(1e-6), vec3(1.0, 0.0, 0.0), vec3(0.0, 1.0, 0.0))
    );
    const dPdv = cross(dPdu, n);
    rayDir.addAssign(dPdu.mul(diskUV.x).add(dPdv.mul(diskUV.y)));
    return normalize(rayDir);
}

/** TraceDirectional inputs (node handles unless noted). */
export interface ITraceDirectionalInputs {
    /** Base VSM id of the directional light's clipmap (`MakeFromIdDirectional`). */
    VirtualShadowMapId: TslNode;
    /** UE travel direction, world rotation frame, normalized. */
    LightDirection: TslNode;
    /** UE `SourceRadius` (cm). */
    LightSourceRadius: TslNode;
    /** Primary translated world position (cm, rotation frame). */
    TranslatedWorldPosition: TslNode;
    /** Per-pixel SMRT step offset noise in [0, 1). */
    Noise: TslNode;
    /** World (shading) normal, rotation frame, normalized. */
    WorldNormal: TslNode;
    /** Pixel coordinates for the random sample (`uint2 PixelPos`). */
    PixelPos: TslNode;
    /** `View.StateFrameIndex`. */
    StateFrameIndex: TslNode;
    /** Whether the device reports the `subgroups` feature (adaptive early exits). */
    SupportsSubgroups: boolean;
}

/** Directional settings (`FSMRTTraceSettings` + the ray-length cvar). */
export interface ISMDirectionalTraceSettings {
    AdaptiveRayCount: TslNode | number;
    RayCount: TslNode | number;
    SamplesPerRay: TslNode | number;
    ExtrapolateMaxSlope: TslNode | number;
    TexelDitherScale: TslNode | number;
    RayLengthScale: TslNode | number;
}

/** WaveActiveAllTrue(x) over a 0/1 mask: no lane has the bit set. */
function waveAllTrue(mask: TslNode): TslNode {
    return subgroupOr(select(mask.notEqual(0), uint(1), uint(0))).equal(0);
}

/**
 * `TraceDirectional` (ProjectionDirectional.ush:175-320). Returns the
 * `FVirtualShadowMapSampleResult` fields the material path consumes.
 */
export function traceDirectional(
    ctx: IVirtualShadowMapSamplingContext,
    settings: ISMDirectionalTraceSettings,
    inputs: ITraceDirectionalInputs
): IVirtualShadowMapSampleResultTsl {
    const result = initVirtualShadowMapSampleResult();
    result.bValid.assign(1);
    result.ShadowFactor.assign(1.0);

    const distanceFromViewOrigin = length(inputs.TranslatedWorldPosition);

    // Find the best resolution mapped clipmap at the ray origin location.
    const mapped = getMappedClipmap(ctx, inputs.VirtualShadowMapId, inputs.TranslatedWorldPosition);

    If(mapped.bValid.notEqual(0), () => {
        const clipmapHandleId = mapped.ClipmapHandleId.toVar();

        // Per-light texel dither (ProjectionDirectional.ush:203-221); 0.5 arbitrary but keeps
        // parity with the previous dither scale cvar.
        const perLightTexelDitherScale = float(settings.TexelDitherScale).mul(
            vsmProjectionFloat(ctx, clipmapHandleId, VSM_PSD_OFFSET_TEXEL_DITHER_SCALE)
        );
        const ditherScale = float(0.0).toVar();
        If(perLightTexelDitherScale.greaterThan(0.0), () => {
            const packedLevel = vsmProjectionInt(
                ctx,
                clipmapHandleId,
                VSM_PSD_OFFSET_CLIPMAP_LEVEL_PACKED
            );
            const clipmapLevel = select(
                packedLevel.equal(-1),
                int(VSM_PACKED_CLIP_LEVEL_BIAS),
                packedLevel.shiftRight(16).sub(VSM_PACKED_CLIP_LEVEL_BIAS)
            );
            const resolutionLodBias = vsmProjectionFloat(
                ctx,
                clipmapHandleId,
                VSM_PSD_OFFSET_RESOLUTION_LOD_BIAS
            );
            ditherScale.assign(
                float(0.5)
                    .div(float(VSM_VIRTUAL_MAX_RESOLUTION_XY))
                    .mul(perLightTexelDitherScale)
                    .mul(distanceFromViewOrigin)
                    .div(exp2(float(clipmapLevel).sub(resolutionLodBias)))
            );
        });

        const depthSlopeUV = computeDepthSlopeDirectionalUV(
            ctx,
            clipmapHandleId,
            inputs.WorldNormal
        );

        // Max ray length based on view depth (ProjectionDirectional.ush:222-230).
        const rayLength = float(settings.RayLengthScale).mul(distanceFromViewOrigin);

        // Clipmap origin should be near shaded samples, so shadow translated world should be
        // regular range.
        const viewToShadowTranslation = getViewToShadowTranslation(ctx, clipmapHandleId);
        const rayOriginShadowTranslatedWorld =
            inputs.TranslatedWorldPosition.add(viewToShadowTranslation).toVar();

        const rayMissCount = uint(0).toVar();
        const occluderDistanceSum = float(0.0).toVar();
        // Iteration counter: after a break during the (i+1)-th ray it equals UE's `i + 1`.
        const iteration = uint(0).toVar();

        Loop({ start: int(0), end: int(settings.RayCount), type: "int", name: "smrtRay" }, () => {
            iteration.addAssign(1);

            // One sample for ray, one for texel dither.
            const randSample = virtualShadowMapGetRandomSample(
                inputs.PixelPos,
                inputs.StateFrameIndex,
                iteration.sub(1),
                settings.RayCount
            );
            const rayDir = getRandomDirectionalLightRayDir(
                inputs.LightDirection,
                inputs.LightSourceRadius,
                randSample.xy
            );
            const texelOffset = randSample.zw.sub(0.5).mul(ditherScale);

            const rayState = smrtClipmapRayInitialize(
                ctx,
                clipmapHandleId,
                rayOriginShadowTranslatedWorld,
                rayDir,
                rayLength,
                float(0.0),
                depthSlopeUV,
                texelOffset,
                float(settings.ExtrapolateMaxSlope)
            );
            const smrtResult = smrtRayCast(
                rayState,
                settings.SamplesPerRay,
                inputs.Noise,
                (state: unknown, sampleTime: TslNode) =>
                    smrtFindSampleCached(ctx, state as ISMRTClipmapRayState, sampleTime)
            );

            If(smrtResult.bValidHit.notEqual(0), () => {
                const occluderDistance = computeOccluderDistanceOrtho(
                    ctx,
                    rayState.ClipmapHandleId,
                    smrtResult.HitDepth,
                    rayState.RayStartUVZ.z
                );
                occluderDistanceSum.addAssign(occluderDistance);
            }).Else(() => {
                rayMissCount.addAssign(1);
            });

            // Adaptive ray count early exits (wave query; see the file header).
            if (inputs.SupportsSubgroups) {
                If(float(settings.AdaptiveRayCount).greaterThan(0.0), () => {
                    If(iteration.equal(1), () => {
                        // All lanes missed.
                        If(waveAllTrue(smrtResult.bValidHit), () => {
                            Break();
                        });
                    }).Else(() => {
                        If(iteration.greaterThan(uint(settings.AdaptiveRayCount)), () => {
                            // After N iterations and all have hit, assume umbra.
                            If(waveAllTrue(rayMissCount), () => {
                                Break();
                            });
                        });
                    });
                });
            }
        });

        const rayCount = min(iteration, uint(settings.RayCount)).toVar();
        const hitCount = rayCount.sub(rayMissCount);

        result.OccluderDistance.assign(occluderDistanceSum.div(max(1.0, float(hitCount))));
        result.ShadowFactor.assign(float(rayMissCount).div(float(rayCount)));
        result.RayCount.assign(float(rayCount));
    });

    return result;
}
