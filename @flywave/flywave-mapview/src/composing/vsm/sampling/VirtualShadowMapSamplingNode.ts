/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Material-side sampling entry: builds the TSL node installed as the sun light's
 * `shadow.shadowNode` (three consumes it as `nodeObject(customShadowNode)` and multiplies it
 * into the light color, `AnalyticLightNode.setupShadow`), wiring the ported UE sampling chain
 * ({@link traceDirectional}) to the live frame resources:
 *   - the packed projection-data u32 storage (`VirtualShadowMapGpuBuffers` "projectionData",
 *     uploaded per frame by the orchestrator),
 *   - the page-table u32 storage ("pageTable"),
 *   - the physical page pool `depth32float` texture (phase-3 `VirtualShadowMapPageDepthPass`).
 *
 * SMRT settings come from the `r.Shadow.Virtual.SMRT.*` CVar defaults plus the system's
 * override table; the cvar lookup happens on the CPU at node build time (uniforms).
 *
 * DESIGN DECISION (translated world input): UE reconstructs the translated world position from
 * `SVPosition` in the lighting shader; the flywave material graph hands the node `positionWorld`
 * (metres, three world frame) and the primary view uniforms, and the node forms
 * `TranslatedWorldPosition = worldPos_cm + PrimaryView.PreViewTranslation`. `positionWorld` is
 * an f32 quantity, so large world coordinates lose precision before the centimetre conversion —
 * the RTE-safe path (camera-relative input) is a phase-4 ticket, and the GPU tests run in
 * camera-near coordinates where the error is far below a texel.
 */

import type { DepthTexture, StorageBufferAttribute } from "three/webgpu";

import {
    type TslNode,
    dot,
    float,
    Fn,
    If,
    int,
    length,
    max,
    normalWorld,
    positionWorld,
    screenCoordinate,
    select,
    storageOf,
    uint,
    uvec2,
    uniform,
    vec3,
    vec4
} from "../gpu/VirtualShadowMapTslInterop";
import {
    type VirtualShadowMapCvarName,
    GetVirtualShadowMapCvarDefault
} from "../VirtualShadowMapSettings";
import {
    type ISMDirectionalTraceSettings,
    traceDirectional
} from "./VirtualShadowMapSamplingDirectional";
import {
    calcBiasedAbsoluteClipmapLevelForSampling,
    type IVirtualShadowMapSamplingContext,
    computeVirtualShadowMapOptimalSlopeBias,
    getViewToShadowTranslation,
    sampleVirtualShadowMapClipmap,
    sampleVirtualShadowMapDirectional,
    VSM_PSD_OFFSET_CLIPMAP_LEVEL_PACKED,
    VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV,
    vsmProjectionInt,
    vsmProjectionMulRowVector
} from "./VirtualShadowMapSamplingProjection";
import { VSM_PACKED_CLIP_LEVEL_BIAS } from "../VirtualShadowMapDefinitions";

/** Per-frame uniforms of the primary view the sampling chain needs. */
export interface IVirtualShadowMapSamplingFrameUniforms {
    /**
     * `PrimaryView.PreViewTranslation` high part (cm, f32-rounded) — the UE primary-view
     * semantic used ONLY by the level-selection math. The flywave materials already express
     * `positionWorld` in the translated-world frame, so the UV path must not add it.
     */
    preViewTranslationHigh: [number, number, number];
    /** `PrimaryView.PreViewTranslation` low part (cm, the f32 remainder). */
    preViewTranslationLow: [number, number, number];
    /** `View.StateFrameIndex`. */
    stateFrameIndex: number;
    /** Base VSM id of the sun clipmap (its level 0; levels offset upward). */
    directionalVsmId: number;
    /** UE travel direction (world rotation frame, normalized). */
    lightDirection: [number, number, number];
    /** UE `SourceRadius` (cm). */
    lightSourceRadius: number;
    /** `View.CotanHalfFieldOfView.x` (the jittered `viewToClip` `[0][0]` element). */
    cotanHalfFieldOfViewX: number;
}

/** The resources the node reads (owned by the frame system). */
export interface IVirtualShadowMapSamplingNodeResources {
    projectionDataAttribute: StorageBufferAttribute;
    pageTableAttribute: StorageBufferAttribute;
    /** u32 words per page-table row (the atlas stride). */
    pageTableWidth: number;
    poolTexture: DepthTexture;
    pageTableRowShift: number;
    pageTableRowMask: number;
    /** Whether the adapter reported the `subgroups` feature. */
    supportsSubgroups: boolean;
}

/** CVar overrides for the SMRT settings (name -> value; missing keys keep UE defaults). */
export type VirtualShadowMapSamplingCvarOverrides = Partial<
    Record<VirtualShadowMapCvarName, number | boolean>
>;

function cvarNumber(
    overrides: VirtualShadowMapSamplingCvarOverrides,
    name: VirtualShadowMapCvarName
): number {
    const override = overrides[name];
    if (typeof override === "number") return override;
    return GetVirtualShadowMapCvarDefault(name) as number;
}

/** Interleaved gradient noise with the golden-ratio temporal term (see SMRT file header). */
function samplingNoise(pixelPos: TslNode, stateFrameIndex: TslNode): TslNode {
    const temporal = float(uint(stateFrameIndex)).mul(0.6180339887).fract();
    const ign = float(52.9829189)
        .mul(float(0.06711056).mul(pixelPos.x).add(float(0.00583715).mul(pixelPos.y)).fract())
        .fract();
    return ign.add(temporal).fract();
}

/**
 * Builds the shadow-intensity node (`TraceDirectional(...).ShadowFactor`). One node per
 * light; the uniforms are per-build and updated each frame by the owner.
 */
export function createVirtualShadowMapDirectionalShadowNode(
    resources: IVirtualShadowMapSamplingNodeResources,
    cvarOverrides: VirtualShadowMapSamplingCvarOverrides
): {
    /** The TSL shadow-factor node (`light.shadow.shadowNode`). */
    node: TslNode;
    /** Per-frame uniform update entry points. */
    updateFrameUniforms: (frame: IVirtualShadowMapSamplingFrameUniforms) => void;
    /** Advances only the SMRT temporal noise frame index (static-frame reuse path). */
    advanceStateFrame: () => void;
    dispose: () => void;
    /** Diagnostics: the VSM id the sampling chain reads this frame. */
    readonly directionalVsmId: number;
} {
    const uniforms = {
        preViewTranslationHigh: uniform(vec3(0, 0, 0) as TslNode),
        preViewTranslationLow: uniform(vec3(0, 0, 0) as TslNode),
        stateFrameIndex: uniform(0, "uint"),
        directionalVsmId: uniform(0, "uint"),
        lightDirection: uniform(vec3(0, 0, 1) as TslNode),
        lightSourceRadius: uniform(0),
        cotanHalfFieldOfViewX: uniform(1)
    };

    // `GetNormalBiasForShader()` (VirtualShadowMapArray.cpp:886-888): the shader-side receiver
    // offset strength is `r.Shadow.Virtual.NormalBias / 1000`.
    const normalBias = uniform(
        cvarNumber(cvarOverrides, "r.Shadow.Virtual.NormalBias") / 1000
    );

    const settingsUniforms = {
        AdaptiveRayCount: uniform(
            cvarNumber(cvarOverrides, "r.Shadow.Virtual.SMRT.AdaptiveRayCount"),
            "uint"
        ),
        RayCountDirectional: uniform(
            cvarNumber(cvarOverrides, "r.Shadow.Virtual.SMRT.RayCountDirectional"),
            "uint"
        ),
        SamplesPerRayDirectional: uniform(
            cvarNumber(cvarOverrides, "r.Shadow.Virtual.SMRT.SamplesPerRayDirectional"),
            "uint"
        ),
        ExtrapolateMaxSlopeDirectional: uniform(
            cvarNumber(cvarOverrides, "r.Shadow.Virtual.SMRT.ExtrapolateMaxSlopeDirectional")
        ),
        TexelDitherScaleDirectional: uniform(
            cvarNumber(cvarOverrides, "r.Shadow.Virtual.SMRT.TexelDitherScaleDirectional")
        ),
        RayLengthScale: uniform(
            cvarNumber(cvarOverrides, "r.Shadow.Virtual.SMRT.RayLengthScaleDirectional")
        )
    };

    const ctx: IVirtualShadowMapSamplingContext = {
        projectionData: storageOf(
            resources.projectionDataAttribute,
            "uint",
            resources.projectionDataAttribute.count
        ),
        pageTable: storageOf(
            resources.pageTableAttribute,
            "uint",
            resources.pageTableAttribute.count
        ),
        pageTableWidth: uniform(resources.pageTableWidth, "uint"),
        physicalPagePool: resources.poolTexture,
        primaryPreViewTranslationHigh: uniforms.preViewTranslationHigh,
        primaryPreViewTranslationLow: uniforms.preViewTranslationLow,
        pageTableRowShift: uniform(resources.pageTableRowShift, "uint"),
        pageTableRowMask: uniform(resources.pageTableRowMask, "uint")
    };

    const settings: ISMDirectionalTraceSettings = {
        AdaptiveRayCount: settingsUniforms.AdaptiveRayCount,
        RayCount: settingsUniforms.RayCountDirectional,
        SamplesPerRay: settingsUniforms.SamplesPerRayDirectional,
        ExtrapolateMaxSlope: settingsUniforms.ExtrapolateMaxSlopeDirectional,
        TexelDitherScale: settingsUniforms.TexelDitherScaleDirectional,
        RayLengthScale: settingsUniforms.RayLengthScale
    };

    const node = Fn(() => {
        // UE's `TranslatedWorldPosition` = world - primary view origin. The flywave
        // materials hand us `positionWorld` in the relative-to-eye frame already
        // (`world - viewOrigin`, metres), so x100 is the whole conversion: the primary
        // `PreViewTranslation` must NOT be added here — the per-level
        // `getViewToShadowTranslation` (= LevelPVT - PrimaryPVT) folds it back in inside
        // the projection chain. Adding it twice shifted every lookup by the view origin
        // (symptom: receivers sampled empty pool slots).
        const translatedWorld = positionWorld.mul(100.0).toVar();
        // uvec2, not uint: uint(vec2) narrows to a scalar u32 in TSL (x only).
        const pixelPos = uvec2(screenCoordinate);
        const noise = samplingNoise(pixelPos, uniforms.stateFrameIndex);

        // UE ProjectLight (Projection.usf:297-318), directional branch with the default-on
        // `r.Shadow.Virtual.CullBackfacingPixels`: pixels backfacing to the light leave the
        // sample result untouched (ShadowFactor=1, bValid=false) without touching any shadow
        // data. `IsBackfaceToDirectionalLight` (ProjectionDirectional.ush:168-175):
        // `dot(N, ToLight) < -max(abs(SourceRadius), 0.1)` (the 0.1 floor = ~5 degrees of
        // wiggle).
        // DIRECTION CONVENTION: the lightDirection uniform is UE's `Light.Direction` = the
        // TOWARD-LIGHT direction (VirtualShadowMapView.updateSamplingUniforms negates the
        // resolved light TRAVEL vector; UE DeferredLightingCommon.ush: `ToLight = LightData.Direction`).
        // The UE inequality is therefore used verbatim: backface iff dot(N, L) < -max(|SourceRadius|, 0.1).
        // NOTE: `m_lastLightDirection` itself is the travel vector (from light to target) —
        // probe code must negate it before passing it as a receiver light direction.
        // Hair/subsurface gates have no flywave equivalent. Page marking skips backfacing
        // pixels in UE through the GBuffer normal, which the flywave marking kernels do not
        // read (depth-only pre-pass) — the extra marked pages only cost budget, not
        // correctness.
        const backfaceDot = dot(normalWorld, uniforms.lightDirection);
        const inLightRegion = backfaceDot.greaterThanEqual(
            max(uniforms.lightSourceRadius.abs(), float(0.1)).negate()
        );

        const shadowFactor = float(1.0).toVar();
        If(inLightRegion, () => {
            // UE VirtualShadowMapProjection.usf:352-354: offset the receiver along its normal
            // before the shadow lookup (`TranslatedWorldPosition += WorldNormal *
            // VirtualShadowMapGetNormalBiasLength(...)`, ProjectionCommon.ush:203-208). The
            // shader-side strength is `r.Shadow.Virtual.NormalBias / 1000`, the floor is 0.02
            // world units (2 cm here), and the distance scaling divides by
            // `View.CotanHalfFieldOfView.x`. UE skips this for subsurface shading inputs,
            // which have no flywave equivalent. Page marking does NOT apply the offset (UE
            // marks from the raw receiver position); the coarser-level fallback chain absorbs
            // the small straddling. The UE screen-ray pre-trace
            // (r.Shadow.Virtual.ScreenRayLength, 1.5 cm default) is not ported yet — it needs
            // the scene depth in the material graph.
            const distanceToCamera = length(translatedWorld);
            const normalBiasLength = max(
                float(2.0),
                normalBias.mul(distanceToCamera).div(uniforms.cotanHalfFieldOfViewX)
            );
            const biasedWorld = translatedWorld
                .add(vec3(normalWorld).mul(normalBiasLength))
                .toVar();

            const settingsForTrace: ISMDirectionalTraceSettings = settings;
            // UE dispatches on the SMRT ray count (Projection.usf:391-404): >0 ->
            // TraceDirectional, else the plain depth-compare sample. The dispatch matters:
            // TraceDirectional with RayCount==0 divides by a zero ray count.
            If(settingsForTrace.RayCount.greaterThan(uint(0)), () => {
                const result = traceDirectional(ctx, settingsForTrace, {
                    VirtualShadowMapId: uniforms.directionalVsmId,
                    LightDirection: uniforms.lightDirection,
                    LightSourceRadius: uniforms.lightSourceRadius,
                    TranslatedWorldPosition: biasedWorld,
                    Noise: noise,
                    WorldNormal: normalWorld,
                    PixelPos: pixelPos,
                    StateFrameIndex: uniforms.stateFrameIndex,
                    SupportsSubgroups: resources.supportsSubgroups
                });
                shadowFactor.assign(result.ShadowFactor);
            }).Else(() => {
                const result = sampleVirtualShadowMapDirectional(
                    ctx,
                    uniforms.directionalVsmId,
                    biasedWorld,
                    float(0.0),
                    normalWorld,
                    true,
                    float(1.0)
                );
                shadowFactor.assign(result.ShadowFactor);
            });
        });
        return shadowFactor;
    })();

    return {
        node,
        /** Diagnostics: the uniform value the sampling chain reads this frame. */
        get directionalVsmId(): number {
            return uniforms.directionalVsmId.value;
        },
        updateFrameUniforms: (frame: IVirtualShadowMapSamplingFrameUniforms): void => {
            uniforms.preViewTranslationHigh.value.set(
                frame.preViewTranslationHigh[0],
                frame.preViewTranslationHigh[1],
                frame.preViewTranslationHigh[2]
            );
            uniforms.preViewTranslationLow.value.set(
                frame.preViewTranslationLow[0],
                frame.preViewTranslationLow[1],
                frame.preViewTranslationLow[2]
            );
            uniforms.stateFrameIndex.value = frame.stateFrameIndex;
            uniforms.directionalVsmId.value = frame.directionalVsmId;
            uniforms.lightDirection.value.set(
                frame.lightDirection[0],
                frame.lightDirection[1],
                frame.lightDirection[2]
            );
            uniforms.lightSourceRadius.value = frame.lightSourceRadius;
            uniforms.cotanHalfFieldOfViewX.value = frame.cotanHalfFieldOfViewX;
        },
        /**
         * Advances only the SMRT noise state-frame index. Used when the whole VSM update is
         * skipped on a static frame (identical view/scene/light): the page table, page pool
         * and projection data of the previous frame stay valid, while the per-frame dither
         * must keep advancing so the temporal noise does not freeze.
         */
        advanceStateFrame: (): void => {
            uniforms.stateFrameIndex.value = (uniforms.stateFrameIndex.value + 1) >>> 0;
        },
        dispose: (): void => {
            // Uniform nodes are garbage-collected with the graph; the storage bindings stay
            // owned by the frame system.
        }
    };
}

/**
 * Debug twin of the production shadow node: the same receiver bias, gate, level selection and
 * PLAIN depth-compare path, but the node outputs `vec4(selectedAbsoluteLevel, sampledDepth,
 * referenceZ, verdict)` so a full-screen debug pass can read the chain's per-pixel state.
 * Production code must use {@link createVirtualShadowMapDirectionalShadowNode}.
 */
export function createVirtualShadowMapDirectionalDebugNode(
    resources: IVirtualShadowMapSamplingNodeResources,
    cvarOverrides: VirtualShadowMapSamplingCvarOverrides
): {
    node: TslNode;
    updateFrameUniforms: (frame: IVirtualShadowMapSamplingFrameUniforms) => void;
    dispose: () => void;
} {
    const uniforms = {
        preViewTranslationHigh: uniform(vec3(0, 0, 0) as TslNode),
        preViewTranslationLow: uniform(vec3(0, 0, 0) as TslNode),
        stateFrameIndex: uniform(0, "uint"),
        directionalVsmId: uniform(0, "uint"),
        lightDirection: uniform(vec3(0, 0, 1) as TslNode),
        lightSourceRadius: uniform(0),
        cotanHalfFieldOfViewX: uniform(1)
    };
    const normalBias = uniform(
        cvarNumber(cvarOverrides, "r.Shadow.Virtual.NormalBias") / 1000
    );
    const ctx: IVirtualShadowMapSamplingContext = {
        projectionData: storageOf(
            resources.projectionDataAttribute,
            "uint",
            resources.projectionDataAttribute.count
        ),
        pageTable: storageOf(
            resources.pageTableAttribute,
            "uint",
            resources.pageTableAttribute.count
        ),
        pageTableWidth: uniform(resources.pageTableWidth, "uint"),
        physicalPagePool: resources.poolTexture,
        primaryPreViewTranslationHigh: uniforms.preViewTranslationHigh,
        primaryPreViewTranslationLow: uniforms.preViewTranslationLow,
        pageTableRowShift: uniform(resources.pageTableRowShift, "uint"),
        pageTableRowMask: uniform(resources.pageTableRowMask, "uint")
    };

    const node = Fn(() => {
        // Same convention as the production node: `positionWorld` is already the UE
        // translated world (metres) — no primary `PreViewTranslation` here.
        const translatedWorld = positionWorld.mul(100.0).toVar();
        const backfaceDot = dot(normalWorld, uniforms.lightDirection);
        const inLightRegion = backfaceDot.greaterThanEqual(
            max(uniforms.lightSourceRadius.abs(), float(0.1)).negate()
        );
        const out = vec4(-2, 0, 0, 1).toVar();
        If(inLightRegion, () => {
            const distanceToCamera = length(translatedWorld);
            const normalBiasLength = max(
                float(2.0),
                normalBias.mul(distanceToCamera).div(uniforms.cotanHalfFieldOfViewX)
            );
            const biasedWorld = translatedWorld
                .add(vec3(normalWorld).mul(normalBiasLength))
                .toVar();
            const baseHandleId = uniforms.directionalVsmId;
            const clipmapLevelFloat = calcBiasedAbsoluteClipmapLevelForSampling(
                ctx,
                baseHandleId,
                biasedWorld
            ).toVar();
            const clipmapLevel = clipmapLevelFloat.floor().toInt();
            const packed = vsmProjectionInt(
                ctx,
                baseHandleId,
                VSM_PSD_OFFSET_CLIPMAP_LEVEL_PACKED
            ).toVar();
            const baseLevel = select(
                packed.equal(-1),
                int(VSM_PACKED_CLIP_LEVEL_BIAS),
                packed.shiftRight(16).sub(VSM_PACKED_CLIP_LEVEL_BIAS)
            ).toVar();
            const remaining = select(
                packed.equal(-1),
                int(-1),
                packed.bitAnd(0xff)
            ).toVar();
            const clipmapIndex = max(int(0), clipmapLevel.sub(baseLevel)).toVar();
            If(clipmapIndex.lessThan(remaining), () => {
                const handle = baseHandleId.add(uint(clipmapIndex)).toVar();
                const viewToShadowTranslation = getViewToShadowTranslation(ctx, handle);
                const shadowTranslatedWorldPosition = biasedWorld.add(viewToShadowTranslation);
                const uvz = vsmProjectionMulRowVector(
                    ctx,
                    handle,
                    VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV,
                    vec4(shadowTranslatedWorldPosition, 1.0)
                ).xyz.toVar();
                const smSample = sampleVirtualShadowMapClipmap(ctx, handle, uvz.xy);
                const optimalSlopeBias = select(
                    smSample.bValid.notEqual(0),
                    computeVirtualShadowMapOptimalSlopeBias(
                        ctx,
                        handle,
                        smSample,
                        shadowTranslatedWorldPosition,
                        normalWorld
                    ),
                    float(0.0)
                );
                const biasedDepth = smSample.Depth.sub(optimalSlopeBias);
                const verdict = select(
                    smSample.bValid.notEqual(0).and(biasedDepth.greaterThan(uvz.z)),
                    float(1.0),
                    float(0.0)
                );
                out.assign(
                    vec4(
                        float(clipmapIndex.add(baseLevel)),
                        smSample.Depth,
                        uvz.z,
                        verdict
                    )
                );
            }).Else(() => {
                out.assign(vec4(-1, 0, 0, 0));
            });
        });
        return out;
    })();

    return {
        node,
        updateFrameUniforms: (frame: IVirtualShadowMapSamplingFrameUniforms): void => {
            uniforms.preViewTranslationHigh.value.set(
                frame.preViewTranslationHigh[0],
                frame.preViewTranslationHigh[1],
                frame.preViewTranslationHigh[2]
            );
            uniforms.preViewTranslationLow.value.set(
                frame.preViewTranslationLow[0],
                frame.preViewTranslationLow[1],
                frame.preViewTranslationLow[2]
            );
            uniforms.stateFrameIndex.value = frame.stateFrameIndex;
            uniforms.directionalVsmId.value = frame.directionalVsmId;
            uniforms.lightDirection.value.set(
                frame.lightDirection[0],
                frame.lightDirection[1],
                frame.lightDirection[2]
            );
            uniforms.lightSourceRadius.value = frame.lightSourceRadius;
            uniforms.cotanHalfFieldOfViewX.value = frame.cotanHalfFieldOfViewX;
        },
        dispose: (): void => {}
    };
}
