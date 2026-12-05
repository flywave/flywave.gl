/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other
// effect/node files: fogLight, TemporalAntialiasNode, bloom.)

import {
    dot,
    float,
    Fn,
    fract,
    getViewPosition,
    If,
    int,
    Loop,
    reference,
    screenCoordinate,
    screenUV,
    select,
    uniform,
    vec2,
    vec4
} from "three/tsl";
import { convertToTexture } from "@flywave/flywave-atmosphere";
import { type Camera, Vector2, Vector3 } from "three/webgpu";

/**
 * Step count of the screen-space shadow ray. UnrealEngine passes `8` at both
 * call sites of `CastScreenSpaceShadowRay`: `ScreenSpaceShadowsCS`
 * (ScreenSpaceShadows.usf) and `ApplyContactShadowWithShadowTerms`
 * (DeferredLightingCommon.ush).
 */
export const CONTACT_SHADOW_NUM_STEPS = 8;

/**
 * UnrealEngine's `CompareToleranceScale`, `2.0f` at both call sites
 * (DeferredLightingCommon.ush: "*2 to get less moire pattern in extreme
 * cases, larger values make object appear not grounded in reflections").
 */
export const CONTACT_SHADOW_COMPARE_TOLERANCE_SCALE = 2.0;

/**
 * UnrealEngine's `DownsampleFactor` of `ScreenSpaceShadowsCS`: the shadow
 * factors are traced on a grid this many times coarser than the buffer and
 * brought back with the depth-aware upsample of `UpsampleShadowFactors`
 * (ShadowFactorsUpsampleCommon.ush). Its C++ default lives in the renderer's
 * screen-space shadow setup, which is not part of the local UnrealEngine
 * checkout — so it is a parameter here, defaulting to 2.
 */
export const CONTACT_SHADOW_DOWNSAMPLE_FACTOR = 2;

/**
 * UnrealEngine's `View.ScreenPositionScaleBias` for a full-buffer view
 * (`FSceneView::GetScreenPositionScaleBias`: "to bring NDC (-1..1, 1..-1)
 * into 0..1 UV"): NDC → buffer UV flips Y.
 */
const SCREEN_POSITION_SCALE_BIAS = vec4(0.5, -0.5, 0.5, 0.5);

/**
 * UnrealEngine passes `POSITIVE_INFINITY` as the upsample's depth-range max
 * (`ScreenSpaceShadows.usf`). WGSL has no infinity literal — three would emit
 * the invalid token `Infinity.0`, which kills the whole pipeline — so the
 * bound is the largest finite f32 instead: for every representable depth
 * `d < FLT_MAX` is equivalent to `d < +inf` (NaN and +inf fail both).
 */
const SHADOW_FACTORS_MAX_DEPTH = 3.4028234663852886e38;

/** Persistent uniform slots of the screen-space shadow stage. */
export interface IScreenSpaceShadowUniforms {
    /**
     * UE `ContactShadowLength`: the reach of the ray traced from every pixel
     * toward the light. A fraction of the screen height at the pixel's depth,
     * or meters when `lengthInWorldSpace` is set.
     */
    length;
    /** UE `bContactShadowLengthInWS`, 1 = `length` is in world units. */
    lengthInWorldSpace;
    /**
     * UE `ContactShadowCastingIntensity`: "0 = no shadow, 1 (default) =
     * fully shadowed". Every hit counts as a casting hit (this engine has no
     * per-primitive "cast contact shadow" flag), so UE's
     * `ContactShadowNonCastingIntensity` has nothing to weigh.
     */
    castingIntensity;
    /**
     * UE `View.ScreenRayLengthMultiplier.xy` = `TanAndInvTanHalfFOV.xy` =
     * (tan(fovX/2), tan(fovY/2)), written per frame by VRM.render.
     */
    screenRayLengthMultiplier;
    /** UE `View.StateFrameIndexMod8` (`FrameIndex % 8`), written per frame by VRM.render. */
    frameIndexMod8;
    /** Sun direction, scene frame (ECEF direction toward the sun). */
    sunDirection;
    /** Sun direction pre-transformed to view space (written per frame in VRM.render). */
    sunDirectionView;
    /** Debug visualization selector (0 off, see the Fn body). */
    debug;
}

export function createScreenSpaceShadowUniforms(): IScreenSpaceShadowUniforms {
    return {
        length: uniform(0.1),
        lengthInWorldSpace: uniform(0),
        castingIntensity: uniform(1),
        screenRayLengthMultiplier: uniform(new Vector2(1, 1)),
        frameIndexMod8: uniform(0),
        // Vector3 (not a plain array) so AtmosphereSystem's per-frame write
        // can go through .copy().
        sunDirection: uniform(new Vector3(0, 1, 0)),
        sunDirectionView: uniform(new Vector3(0, 1, 0)),
        debug: uniform(0)
    };
}

/**
 * Per-renderer update of the frame-dependent slots: the perspective half-FOV
 * tangents and the frame index the dither advances with. Called by
 * VRM.render for every rendered frame while the effect is enabled.
 */
export function updateScreenSpaceShadowFrame(
    uniforms: IScreenSpaceShadowUniforms,
    camera: Camera,
    frameIndex: number
): void {
    // UE SceneView.cpp: ScreenRayLengthMultiplier = FVector4f(TanAndInvTanFOV.X, TanAndInvTanFOV.Y, 0, 0);
    // (perspective projection — the orthographic case puts the tangents in zw).
    if (camera.isPerspectiveCamera === true && camera.fov !== undefined) {
        const tanY = Math.tan((camera.fov * Math.PI) / 360);
        uniforms.screenRayLengthMultiplier.value.set(tanY * (camera.aspect ?? 1), tanY);
    }
    // UE SceneRendering.cpp: StateFrameIndexMod8 = FrameIndex % 8.
    uniforms.frameIndexMod8.value = ((frameIndex % 8) + 8) % 8;
}

/**
 * UnrealEngine's `InterleavedGradientNoise` (RandomInterleavedGradientNoise.ush):
 *
 *     uv += FrameId * (float2(47, 17) * 0.695f);
 *     const float3 magic = float3(0.06711056f, 0.00583715f, 52.9829189f);
 *     return frac(magic.z * frac(dot(uv, magic.xy)));
 *
 * @param uv pixel position (UE passes the integer pixel position; the compute
 *   path adds `0.5f`, which is the fragment position of a texel centre).
 * @param frameId UE `View.StateFrameIndexMod8`.
 */
/**
 * A texture size node is a `uvec2`; `.toFloat()` would keep only `.x`. Convert
 * both components explicitly.
 */
const sizeToFloat = (sizeNode: any): any => vec2(float(sizeNode.x), float(sizeNode.y));

const interleavedGradientNoise = (uv: any, frameId: any): any => {
    const magic = vec2(0.06711056, 0.00583715);
    return fract(
        float(52.9829189).mul(fract(dot(uv.add(frameId.mul(vec2(47, 17)).mul(0.695)), magic)))
    );
};

/**
 * `CastScreenSpaceShadowRay` (ScreenSpaceShadowRayCast.ush, the non-Substrate
 * branch), called like both UnrealEngine call sites do: 8 steps and
 * `CompareToleranceScale = 2.0f`.
 *
 * Returns the distance along the ray at which the first hit occurred, or a
 * negative value on a miss.
 *
 * The UE code is written against these conventions, matched here:
 *  - depth is DEVICE depth with the near plane at 1 (reversed Z, this
 *    engine's `reversedDepthBuffer`): "behind the surface" is the smaller
 *    value, and UE's hit window
 *    `-2·T < SamplePos.z - SampleDepth < 0` is
 *    `abs(DepthDiff + CompareTolerance) < CompareTolerance`;
 *  - NDC → buffer UV is `View.ScreenPositionScaleBias`, a Y flip;
 *  - UE's view space is X right, Y up, Z FORWARD: ViewForward is
 *    `ViewRotationMatrix.GetColumn(2)` (SceneView.cpp), the perspective
 *    projection feeds w from Z, and the tolerance displacement
 *    `mul(float4(0, 0, RayLength, 0), View.ViewToClip)` therefore pushes
 *    `RayLength` INTO THE SCREEN along the line of sight. three's view space
 *    points Z at the viewer, so the same move is −Z here. (It is NOT world
 *    up — on a pitched view the two disagree by the tilt angle.)
 *
 * UE returns from inside the loop on the first hit. A `break` on a per-pixel
 * condition would turn the loop body into non-uniform control flow, where the
 * depth lookups are not legal (WGSL `derivative_uniformity`), so every step is
 * evaluated and the FIRST hit freezes the outcome — including UE's off-screen
 * case, where an invalid hit still ends the search with a miss.
 *
 * @param rayOriginView UE `RayOriginTranslatedWorld`, in view space.
 * @param rayDirection UE `RayDirection`, toward the light, in view space.
 */
const castScreenSpaceShadowRay = (
    depthNode: any,
    projMatrix: any,
    rayOriginView: any,
    rayDirection: any,
    rayLength: any,
    dither: any
): any => {
    const rayStartClip = projMatrix.mul(vec4(rayOriginView, 1)).toVar();
    // const float4 RayDirClip = mul(float4(RayDirection * RayLength, 0), View.TranslatedWorldToClip);
    const rayDirClip = projMatrix.mul(vec4(rayDirection.mul(rayLength), 0));
    // const float4 RayEndClip = RayStartClip + RayDirClip;
    const rayEndClip = rayStartClip.add(rayDirClip).toVar();

    // const float3 RayStart = RayStartClip.xyz / RayStartClip.w;
    const rayStart = rayStartClip.xyz.div(rayStartClip.w).toVar();
    // const float3 RayEnd = RayEndClip.xyz / RayEndClip.w;
    const rayEnd = rayEndClip.xyz.div(rayEndClip.w).toVar();

    // const float3 RayStep = RayEnd - RayStart;
    const rayStep = rayEnd.sub(rayStart).toVar();

    // const float4 RayDepthClip = RayStartClip + mul(float4(0, 0, RayLength, 0), View.ViewToClip);
    // UE view Z is forward (see above); three's view Z points at the viewer,
    // so RayLength along UE's +Z is -Z here.
    const rayDepthClip = rayStartClip
        .add(projMatrix.mul(vec4(0.0, 0.0, rayLength.negate(), 0)))
        .toVar();
    // const float3 RayDepth = RayDepthClip.xyz / RayDepthClip.w;
    const rayDepth = rayDepthClip.xyz.div(rayDepthClip.w).toVar();

    // const float StepOffset = Dither - 0.5f;
    const stepOffset = dither.sub(0.5).toVar();
    // const float Step = 1.0 / NumSteps;
    const step = float(1.0 / CONTACT_SHADOW_NUM_STEPS).toVar();

    // const float CompareTolerance = abs(RayDepth.z - RayStart.z) * Step * CompareToleranceScale;
    const compareTolerance = rayDepth.z
        .sub(rayStart.z)
        .abs()
        .mul(step)
        .mul(CONTACT_SHADOW_COMPARE_TOLERANCE_SCALE)
        .toVar();

    // SamplePos is in NDC space of the current view.
    const ndcToBufferUv = (ndc: any): any =>
        ndc.mul(SCREEN_POSITION_SCALE_BIAS.xy).add(SCREEN_POSITION_SCALE_BIAS.zw);
    // LookupDeviceZ: a point sample of the depth buffer.
    const lookupDeviceZ = (screenUv: any): any => depthNode.sample(screenUv).r;

    // const float StartDepth = LookupDeviceZ(RayStart.xy * View.ScreenPositionScaleBias.xy + View.ScreenPositionScaleBias.wz);
    const startDepth = lookupDeviceZ(ndcToBufferUv(rayStart.xy)).toVar();

    // float SampleTime = StepOffset * Step + Step;
    const sampleTime = stepOffset.mul(step).add(step).toVar();
    const hitDistance = float(-1.0).toVar();
    const searching = float(1.0).toVar();
    // Debug views 9 and 14–17: the first hit's index and terms.
    const dbgHitIndex = float(-1).toVar();
    const dbgHitDxPx = float(0).toVar();
    const dbgHitDyPx = float(0).toVar();
    const dbgHitDepthTerm = float(0).toVar();
    const dbgHitRayTerm = float(0).toVar();
    const centerUv = ndcToBufferUv(rayStart.xy).toVar();

    Loop(
        { start: int(0), end: int(CONTACT_SHADOW_NUM_STEPS), type: "int", condition: "<" },
        ({ i }) => {
            // const float3 SamplePos = RayStart + RayStep * SampleTime;
            const samplePos = rayStart.add(rayStep.mul(sampleTime)).toVar();
            // const float2 SampleUV = SamplePos.xy * View.ScreenPositionScaleBias.xy + View.ScreenPositionScaleBias.wz;
            const sampleUv = ndcToBufferUv(samplePos.xy).toVar();
            // const float SampleDepth = LookupDeviceZ(SampleUV);
            const sampleDepth = lookupDeviceZ(sampleUv).toVar();

            // Avoid self-intersection with the start pixel (exact comparison due to point sampling depth buffer)
            // if (SampleDepth != StartDepth || bHairNoShadowLight) — bHairNoShadowLight is false at both call sites.
            //     const float DepthDiff = SamplePos.z - SampleDepth;
            //     const bool bHit = abs(DepthDiff + CompareTolerance) < CompareTolerance;
            const depthDiff = samplePos.z.sub(sampleDepth).toVar();
            const isHit = sampleDepth
                .notEqual(startDepth)
                .and(depthDiff.add(compareTolerance).abs().lessThan(compareTolerance))
                .toVar();

            // Off screen masking, check NDC position against NDC boundary [-1,1]
            // bool bValidPos = all(and(-1.0 < SamplePos.xy, SamplePos.xy < 1.0));
            const isValidPos = samplePos.xy
                .greaterThan(vec2(-1.0))
                .all()
                .and(samplePos.xy.lessThan(vec2(1.0)).all())
                .toVar();

            // return bValidPos ? (RayLength * SampleTime) : -1.0;
            If(searching.greaterThan(0.5), () => {
                hitDistance.assign(
                    select(
                        isHit,
                        select(isValidPos, rayLength.mul(sampleTime), float(-1.0)),
                        hitDistance
                    )
                );
            });
            If(isHit.and(dbgHitIndex.lessThan(0)), () => {
                const halfSize = sizeToFloat(depthNode.size()).mul(0.5);
                dbgHitIndex.assign(float(i));
                dbgHitDxPx.assign(sampleUv.x.sub(centerUv.x).mul(halfSize.x));
                dbgHitDyPx.assign(sampleUv.y.sub(centerUv.y).mul(halfSize.y));
                dbgHitDepthTerm.assign(sampleDepth.sub(startDepth).div(compareTolerance.mul(2)));
                dbgHitRayTerm.assign(samplePos.z.sub(startDepth).div(compareTolerance.mul(2)));
            });
            searching.assign(select(isHit, float(0.0), searching));

            // SampleTime += Step;
            sampleTime.addAssign(step);
        }
    );

    return {
        hitDistance,
        dbgHitIndex,
        dbgHitDxPx,
        dbgHitDyPx,
        dbgHitDepthTerm,
        dbgHitRayTerm
    };
};

/**
 * UnrealEngine `ScreenSpaceShadowsCS` (ScreenSpaceShadows.usf): one shadow
 * factor per texel of the factor grid —
 *
 *     float2 ScreenUV = (DispatchThreadId.xy * DownsampleFactor + ScissorRectMinAndSize.xy + .5f) * View.BufferSizeAndInvSize.zw;
 *     float SceneDepth = CalcSceneDepth(ScreenUV);
 *     float3 OpaqueTranslatedWorldPosition = ...;
 *     const float ContactShadowLengthScreenScale = GetScreenRayLengthMultiplierForProjectionType(SceneDepth).y;
 *     const float ActualContactShadowLength = ContactShadowLength * (bContactShadowLengthInWS ? 1.0f : ContactShadowLengthScreenScale);
 *     const float Dither = InterleavedGradientNoise(DispatchThreadId.xy + 0.5f, View.StateFrameIndexMod8);
 *     float HitDistance = CastScreenSpaceShadowRay(OpaqueTranslatedWorldPosition, LightDirection, ActualContactShadowLength, 8, Dither, 2.0f, false, HitUV);
 *     float Result = HitDistance > 0.0 ? (1.0f - GetContactShadowOcclusion(HitUV)) : 1.0f;
 *     RWShadowFactors[DispatchThreadId.xy] = float2(Result, SceneDepth);
 *
 * `GetContactShadowOcclusion(HitUV)` is `ContactShadowCastingIntensity` for a
 * hit on a "cast contact shadow" primitive and `ContactShadowNonCastingIntensity`
 * otherwise; with no such per-primitive flag here every hit is a casting hit.
 * Rendered off-screen at `1 / downsampleFactor` of the buffer, so the texel
 * centre of the factor grid IS the `ScreenUV` above (a full-resolution
 * texel centre) and the fragment position is `DispatchThreadId.xy + 0.5f`.
 *
 * UE only traces under `if (ContactShadowLength > 0.0)`
 * (ApplyContactShadowWithShadowTerms).
 */
export const screenSpaceShadowFactors = (
    depthNode: any,
    camera: Camera,
    uniforms: IScreenSpaceShadowUniforms
): any =>
    Fn(() => {
        const screenUv = screenUV.toConst();
        // float SceneDepth = CalcSceneDepth(ScreenUV);
        const deviceDepth = depthNode.sample(screenUv).r.toConst();
        const projInv = reference("projectionMatrixInverse", "mat4", camera);
        const projMatrix = reference("projectionMatrix", "mat4", camera);
        const positionView = getViewPosition(screenUv, deviceDepth, projInv).toVar();
        const sceneDepth = positionView.z.negate().toVar();

        const dirView = uniforms.sunDirectionView.normalize().toVar();

        const rayLength = uniforms.length
            .mul(
                select(
                    uniforms.lengthInWorldSpace.greaterThan(0.5),
                    float(1.0),
                    uniforms.screenRayLengthMultiplier.y.mul(sceneDepth)
                )
            )
            .toVar();
        const dither = interleavedGradientNoise(screenCoordinate, uniforms.frameIndexMod8).toVar();

        const trace = castScreenSpaceShadowRay(
            depthNode,
            projMatrix,
            positionView,
            dirView,
            rayLength,
            dither
        );

        // float Result = HitDistance > 0.0 ? (1.0f - GetContactShadowOcclusion(HitUV)) : 1.0f;
        const result = select(
            uniforms.length.greaterThan(0.0).and(trace.hitDistance.greaterThan(0.0)),
            float(1.0).sub(uniforms.castingIntensity),
            float(1.0)
        ).toVar();

        // RWShadowFactors[DispatchThreadId.xy] = float2(Result, SceneDepth);
        return vec4(result, sceneDepth, 0, 1);
    })();

/**
 * Screen-space contact shadow — UnrealEngine's screen-space shadow path:
 * `ScreenSpaceShadowsCS` (factors on a coarser grid) and
 * `UpsampleShadowFactors` (ShadowFactorsUpsampleCommon.ush, bilateral
 * branch), built on `CastScreenSpaceShadowRay`.
 *
 * From every factor texel one ray of `length` is traced toward the light. The
 * ray is a straight line in clip space, so its end points are projected and
 * the depth buffer is read at 8 dithered points in between; a sample counts as
 * a hit when the ray point has slipped behind the stored surface by less than
 * two step tolerances.
 *
 * The dither advances with the frame index exactly as in UnrealEngine, which
 * relies on its temporal antialiasing to resolve it; under a purely spatial
 * antialiasing the factor keeps a fine dither grain.
 *
 * Composition. UE applies the factor in the deferred light pass:
 *
 *     float ContactShadow = 1.0f - ContactShadowOcclusion;
 *     OutShadow.SurfaceShadow *= ContactShadow;
 *
 * and `SurfaceShadow` only scales the light's DIRECT term, which the deferred
 * shading weights by `saturate(dot(N, L))`. A surface facing away from the
 * light — or grazing it — therefore receives no direct light and a hit
 * changes nothing there, although the ray cast reports one (the ray does enter
 * the surface). This engine renders forward: the scene depth only exists once
 * the scene pass is done, so the factor is applied in a post pass to the
 * whole frame color. To keep UE's outcome it is weighted by the same
 * `saturate(dot(N, L))`, with `N` rebuilt from the depth buffer; a back-facing
 * surface is left untouched, as in UE. What cannot be reproduced is the
 * separation of direct and ambient light: a hit darkens the pixel's ambient
 * light along with its direct light.
 *
 * Returns the 0-1 factor the composite multiplies the frame color by.
 */
export const screenSpaceShadowEffect = (
    depthNode,
    camera,
    uniforms: IScreenSpaceShadowUniforms
): any => {
    // RWShadowFactors: floor(BufferSize / DownsampleFactor) texels, one
    // (Result, SceneDepth) pair each.
    const factors = convertToTexture(screenSpaceShadowFactors(depthNode, camera, uniforms), {
        resolutionScale: 1 / CONTACT_SHADOW_DOWNSAMPLE_FACTOR
    });

    return Fn(() => {
        const uv0 = screenUV.toConst();
        const bufferSize = sizeToFloat(depthNode.size());
        const texel = vec2(1.0).div(bufferSize).toVar();
        // Depth read: texel-center sampling of the screen UV (the SSAONode/
        // fogLight cross-backend pattern; .load(screenCoordinate) pairs with
        // a different uv family and reads near-plane values here).
        const depthUv = uv0.mul(bufferSize).sub(0.5).floor().add(0.5).div(bufferSize);
        const depth = depthNode.sample(depthUv).r.toConst();
        // Live camera references (same pattern as SSAONode/depthAwareBlur) —
        // track every projection update without a graph rebuild.
        const projInv = reference("projectionMatrixInverse", "mat4", camera);
        const centerView = getViewPosition(uv0, depth, projInv).toVar();
        // float SceneDepth = CalcSceneDepth(BufferUV);
        const sceneDepth = centerView.z.negate().toVar();

        // Light and up directions in view space — pre-transformed on the CPU
        // each frame (VRM.render) because cameraViewMatrix inside the final
        // composite resolves against the output quad camera, not the scene
        // camera.
        const dirView = uniforms.sunDirectionView.normalize().toVar();

        // ---- UpsampleShadowFactors(SVPos, ScissorRectMinAndSize, OneOverDownsampleFactor,
        //      0 /*ShadowFactorsMinDepth*/, POSITIVE_INFINITY /*ShadowFactorsMaxDepth*/, ...) ----
        // "ShadowFactors is computed at 0,0 regardless of viewrect min"
        const shadowFactorsUv = uv0;
        const lowResBufferSize = sizeToFloat(factors.size()).toVar();
        const lowResTexelSize = vec2(1.0).div(lowResBufferSize).toVar();
        // "since DF shadow rays are traced from the position of the full-res texel at the top left of low-res tile
        //  we need to use different UVs for calculating bilinear weights and sampling the 4 texels"
        const corner00UvBase = shadowFactorsUv
            .mul(lowResBufferSize)
            .floor()
            .div(lowResBufferSize)
            .toVar();
        // Calculate bilinear weights using the same UVs that rays were traced from
        const corner00Uv = corner00UvBase.add(texel.mul(0.5)).toVar();
        const bilinearWeights = shadowFactorsUv
            .sub(corner00Uv)
            .mul(lowResBufferSize)
            .clamp(0.0, 1.0)
            .toVar();
        // Sample low res texture using UVs at center of low-res texels since we are interpolating manually
        // (ShadowFactorsUVBilinearMax, set to (viewportMax - 0.5) / extent by both UE
        // dispatchers: taps clamp to the last factor texel centre at the grid edge.)
        const uvBilinearMax = lowResBufferSize.sub(0.5).div(lowResBufferSize).toVar();
        const corner00SampleUv = corner00UvBase.add(lowResTexelSize.mul(0.5)).toVar();
        const tex00 = factors.sample(corner00SampleUv.min(uvBilinearMax)).toVar();
        const tex10 = factors
            .sample(corner00SampleUv.add(vec2(lowResTexelSize.x, 0)).min(uvBilinearMax))
            .toVar();
        const tex01 = factors
            .sample(corner00SampleUv.add(vec2(0, lowResTexelSize.y)).min(uvBilinearMax))
            .toVar();
        const tex11 = factors
            .sample(corner00SampleUv.add(lowResTexelSize).min(uvBilinearMax))
            .toVar();

        const cornerWeights = vec4(
            bilinearWeights.y.oneMinus().mul(bilinearWeights.x.oneMinus()),
            bilinearWeights.y.oneMinus().mul(bilinearWeights.x),
            bilinearWeights.y.mul(bilinearWeights.x.oneMinus()),
            bilinearWeights.y.mul(bilinearWeights.x)
        ).toVar();

        const epsilon = float(1e-4);
        const shadowFactors = vec4(tex00.x, tex10.x, tex01.x, tex11.x).toVar();
        const cornerDepths = vec4(tex00.y, tex10.y, tex01.y, tex11.y).abs().toVar();

        // Ignore pixels marked as non-shadowed if they lie outside the DF shadows range.
        // Shadowed pixels outside the range are marked as valid, these could be from heightfield traces.
        const cornerDepthsValid = cornerDepths
            .greaterThan(float(0))
            .and(cornerDepths.lessThan(float(SHADOW_FACTORS_MAX_DEPTH)))
            .or(shadowFactors.lessThan(float(1.0)));
        const depthWeights = float(1.0)
            .div(cornerDepths.sub(sceneDepth).abs().add(epsilon))
            .toVar();
        const finalWeights = cornerWeights
            .mul(select(cornerDepthsValid, vec4(1.0), vec4(0.0)))
            .mul(depthWeights)
            .toVar();
        const totalWeight = finalWeights.x
            .add(finalWeights.y)
            .add(finalWeights.z)
            .add(finalWeights.w)
            .toVar();
        // float InterpolatedResult = 1; if (TotalWeight != 0) InterpolatedResult = dot(ShadowFactors, FinalWeights) / TotalWeight;
        const shadowFactor = select(
            totalWeight.notEqual(0.0),
            shadowFactors.dot(finalWeights).div(totalWeight),
            float(1.0)
        ).toVar();
        // UE: float ContactShadow = 1.0f - ContactShadowOcclusion.
        const occlusion = shadowFactor.oneMinus().clamp(0.0, 1.0).toVar();

        // The direct-light weight of UE's deferred shading, saturate(dot(N, L)),
        // with N rebuilt from the depth buffer: view positions one texel to
        // either side, keeping the smaller difference per axis so a silhouette
        // does not smear into the normal. A sky neighbour (reversed depth 0)
        // counts for nothing.
        const viewAt = (uv: any): any => {
            const neighbourDepth = depthNode.sample(uv).r;
            return select(
                neighbourDepth.greaterThan(0),
                getViewPosition(uv, neighbourDepth, projInv),
                centerView
            );
        };
        const pLeft = viewAt(uv0.sub(vec2(texel.x, 0))).toVar();
        const pRight = viewAt(uv0.add(vec2(texel.x, 0))).toVar();
        const pUp = viewAt(uv0.sub(vec2(0, texel.y))).toVar();
        const pDown = viewAt(uv0.add(vec2(0, texel.y))).toVar();
        const dX = select(
            pRight.sub(centerView).length().lessThan(centerView.sub(pLeft).length()),
            pRight.sub(centerView),
            centerView.sub(pLeft)
        ).toVar();
        const dYDown = select(
            pDown.sub(centerView).length().lessThan(centerView.sub(pUp).length()),
            pDown.sub(centerView),
            centerView.sub(pUp)
        ).toVar();
        // cross(down, right) faces the viewer in three's view space.
        const normalView = dYDown.cross(dX).normalize().toVar();
        const nDotL = normalView.dot(dirView).saturate().toVar();

        // OutShadow.SurfaceShadow *= ContactShadow, with ContactShadow = 1 - occlusion:
        // only the direct light is scaled, and it is weighted by saturate(dot(N, L)).
        const visibility = float(1.0).sub(occlusion.mul(nDotL)).toVar();
        // Sky (reversed depth 0) has no receiver: leave it untouched.
        const grounded = select(depth.greaterThan(0), visibility, 1).toVar();
        // NaN guard: an upstream NaN (e.g. the atmosphere context mid-LUT
        // recompute after a sunTime change) poisons dirView/sample math into
        // NaN visibility, and a NaN composite blacks the whole frame. NaN
        // fails both IEEE comparisons, so those pixels fall back to neutral.
        const safeVisibility = select(
            grounded.greaterThan(-0.001).and(grounded.lessThan(1.001)),
            grounded,
            float(1)
        ).toVar();

        // Debug visualization — a greyscale readout that REPLACES the frame
        // (the ViewRenderManager wires it so; all branches must stay float — a
        // vec3 branch in a float select chain compiles to a constant and
        // poisons every mode):
        //   1 raw center depth (1 − z), 2 sun dir x (view), 3 center distance
        //     (km), 4 occlusion after the upsample, before the N·L weighting,
        //     5 the returned factor, 6 saturate(dot(N, L)),
        //     8 depth contours (one band per 5e-3 of device z).
        const dbg = uniforms.debug;
        const debugViews: Array<[number, any]> = [
            [1, depth.oneMinus()],
            [2, dirView.x.mul(0.5).add(0.5)],
            [3, centerView.length().mul(0.001).saturate()],
            [4, occlusion],
            [5, safeVisibility],
            [6, nDotL],
            [8, depth.mul(200).fract()]
        ];
        let out: any = safeVisibility;
        for (let view = debugViews.length - 1; view >= 0; --view) {
            const [mode, node] = debugViews[view];
            out = select(dbg.equal(mode), node, out);
        }
        out = out.toVar();
        return vec4(out, out, out, 1);
    })();
};
