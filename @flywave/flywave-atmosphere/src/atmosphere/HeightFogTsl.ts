/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other
// effect/node files: AerialPerspectiveNode, CloudRenderNode, fogLight.)

import {
    exp,
    exp2,
    float,
    Fn,
    If,
    log,
    min,
    mix,
    positionGeometry,
    pow,
    screenCoordinate,
    select,
    texture,
    uniformArray,
    vec2,
    vec3,
    vec4,
    viewportUV
} from "three/tsl";
import {
    Matrix4,
    type Node,
    NodeUpdateType,
    type NodeBuilder,
    type TextureNode,
    Vector2,
    Vector3
} from "three/webgpu";

import { getAtmosphereContext } from "./AtmosphereContext";
import { getTransmittanceToSun } from "./common";
import { getIndirectLuminance } from "./runtime";
import { inverseProjectionMatrix, projectionMatrix } from "../tsl/accessors";
import { FnVar } from "../tsl/FnVar";
import { TempNode } from "../tsl/node";
import { depthToViewZ, scenePassLoad, screenToPositionView } from "../tsl/transformations";
import { isWebGPU } from "../tsl/utils";
import { FLT_EPSILON } from "./VolumetricFogGrid";

/** ln(2) — Taylor expansion constant of the fog line integral around Falloff≈0. */
const LN2 = 0.6931471805599453;

/** UE `FLT_EPSILON2` (HeightFogCommon.ush): below this |Falloff| the Taylor line is used. */
const FALLOFF_EPSILON2 = 0.01;

/**
 * Shadow taps per fog ray (each tap costs one compare sample per cascade).
 * Exported for the shader test, which asserts the sample count.
 */
export const HEIGHT_FOG_SHADOW_TAPS = 8;

/**
 * UE `MaxObserverHeightDifference` (FogRendering.cpp, 65536 cm = 655.36 m for
 * perspective views): the observer height used by the height-fog equation is
 * clamped to `FogHeight + this`. UE's comment: "clamping the observer height
 * to avoid numerical precision issues in the height fog equation".
 */
const HEIGHT_FOG_MAX_OBSERVER_HEIGHT = 655.36;

/**
 * UE `FLT_MAX` (`FMath::FLT_MAX`, 3.402823466e+38): the value
 * `MaxObserverHeight` starts from in `InitFogConstants`, so a fog that has no
 * density never clamps the observer ("Only limit the observer height to fog if
 * it has any density").
 */
const FLT_MAX = 3.4028234663852886e38;

/**
 * Jitter each tap inside its stratum with interleaved gradient noise: turns
 * the N-level banding of shaft edges into per-pixel grain.
 */
const HEIGHT_FOG_SHADOW_TAP_JITTER = false;

/** Minimal shape of the CSM node the fog shadow sampling consumes. */
interface CsmShadowSource {
    lights: Array<{
        shadow: {
            camera: unknown;
            matrix: Matrix4;
            mapSize: { x: number; y: number };
            normalBias?: number;
            map?: { depthTexture: unknown } | null;
        };
    }>;
    cascades: number;
    maxFar: number;
    camera: { far: number } | null;
    _cascades: Array<{ x: number; y: number }>;
    hasCastersNode?: Node<"float">;
}

/**
 * Analytic exponential height fog, ported from UnrealEngine's
 * `HeightFogCommon.ush` (`GetExponentialHeightFog` / `CalculateLineIntegralShared`)
 * with three volumetric-presence upgrades:
 *
 * 1. **Sky blending** — sky pixels integrate the fog along their ray up to
 *    `heightFogParams3.x` meters, so the horizon fades into the fog instead of
 *    showing a silhouette seam against unfogged sky.
 * 2. **HenyeyGreenstein phase lobe** (peak-normalized, `phaseG` knob) instead
 *    of the blunt cosine-power — the sun-facing forward-scatter glow (UE's
 *    `PROJECT_EXPFOG_MATCHES_VFOG` form, full lobe including backscatter).
 * 3. **Shadow-mapped fog** — the directional integral is carved by
 *    {@link HEIGHT_FOG_SHADOW_TAPS} CSM compare samples along the fog ray
 *    (cascade matrices mirrored from the epipolar shadow-length chain, RTE
 *    translation included). The taps are stratified by fog density (equal mass
 *    per stratum), so the lit fraction approximates ∫ρ·vis / ∫ρ; with nothing
 *    in shadow the result is bit-identical to the closed form. Building and
 *    tree shadows turn into light shafts through the fog.
 * 4. **Sky-lit colours** (`skyLightInfluence`, default 1) — the theme colours
 *    act as scattering albedos over the sky radiance behind the receiver and
 *    the sun illuminance, so the fog takes the sky's hue and level instead of
 *    a flat tint (a grey wall at the horizon otherwise).
 *
 * The density field is the sum of TWO exponential height fogs (UE
 * `FExponentialHeightFogSceneInfo::FogData[2]`, `PERMUTATION_SUPPORT_FOG_SECOND_TERM`):
 * `heightFogParams` is the first, `heightFogSecondParams` the second, and the
 * line integrals of both are added before they multiply the ray length — the
 * observer-height clamp takes the lower of the two caps. A second fog without
 * density leaves every result bit-identical to the single-fog form.
 *
 * Screen-space, zero render targets: reconstructs the surface position from
 * the scene depth exactly like AerialPerspectiveNode / fogLight (backend-aware
 * depth read + `depthToViewZ` + `screenToPositionView`). All math runs in the
 * ECEF meter frame (radial "up" from the camera sub-point — exact enough for
 * the ≤ tens-of-km ranges fog lives over).
 *
 * Parameters and colors live on the shared {@link AtmosphereContext} uniforms
 * (`heightFogParams`, `heightFogParams2`, `heightFogParams3`,
 * `heightFogSecondParams`, `heightFogInscattering`, `heightFogDirectional`) —
 * see the field docs there.
 * `enabled` is a structural chain decision made by the ViewRenderManager (the
 * node is simply absent from the graph when off), so nothing in this file
 * forces shader rebuilds.
 */
/**
 * Structural view of the volumetric-fog node consumed here. Declared locally
 * to avoid an import cycle: VolumetricFogTsl imports the shadow sampler from
 * this file, so this side must not import it back.
 */
export interface VolumetricFogConsumer {
    readonly maxDistanceUniform: Node<"float">;
    lookup(screenUV: Node<"vec2">, linearViewDepth: Node<"float">): Node<"vec4">;
}

export class HeightFogNode extends TempNode {
    static override get type(): string {
        return "HeightFogNode";
    }

    private _colorNode: Node<"vec4">;
    private _depthNode: TextureNode;
    private _webglDepthRead: boolean;
    private _csmShadowNode: CsmShadowSource | null;
    private _volumetricFog: VolumetricFogConsumer | null;

    constructor(
        colorNode: Node<"vec4">,
        depthNode: TextureNode,
        webglDepthRead = false,
        csmShadowNode: CsmShadowSource | null = null,
        volumetricFog: VolumetricFogConsumer | null = null
    ) {
        super("vec4");
        this._colorNode = colorNode;
        this._depthNode = depthNode;
        this._webglDepthRead = webglDepthRead;
        this._csmShadowNode = csmShadowNode;
        this._volumetricFog = volumetricFog;
    }

    override setup(builder: NodeBuilder): unknown {
        const atmosphereContext = getAtmosphereContext(builder);
        const {
            camera,
            matrixViewToECEF,
            cameraPositionECEF,
            cameraPositionUnit,
            altitudeCorrectionUnit,
            cameraHeight,
            sunDirectionECEF,
            lutNode,
            parametersNode,
            heightFogParams,
            heightFogParams2,
            heightFogParams3,
            heightFogSecondParams,
            heightFogInscattering,
            heightFogDirectional
        } = atmosphereContext;
        const { worldToUnit } = atmosphereContext.parameters;
        const { _colorNode: colorNode, _depthNode: depthNode, _csmShadowNode: csm } = this;

        // Mirror AerialPerspectiveNode's reconstruction exactly: same pass
        // depth texture, read through the same scenePassLoad helper (backend
        // read + the pass's own texel when this node out-renders the pass).
        const depth = scenePassLoad(depthNode, this._webglDepthRead).r.toConst();

        // ---- CSM shadow sampling machinery (mirrors the epipolar shadow-length
        // chain: same RTE translation, same unit-space cascade bands). The
        // refresh callbacks ride on the uniform arrays themselves, so they run
        // whenever the shader that samples them is rendered. ----
        let shadowDepthNodes: TextureNode[] | null = null;
        let shadowCascadeArray: unknown = null;
        let shadowMatrixArray: unknown = null;
        const cascades = csm?.lights?.length ?? 0;
        if (
            csm != null &&
            cascades > 0 &&
            csm.camera != null &&
            csm.lights[0].shadow?.map != null
        ) {
            const cascadeArrayNode = uniformArray(
                Array.from({ length: cascades }, () => new Vector2()),
                "vec2"
            ).onUpdate(
                () =>
                    refreshHeightFogCascadeBands(
                        cascadeArrayNode.array as Vector2[],
                        csm._cascades,
                        Math.min(csm.camera?.far ?? 0, csm.maxFar),
                        worldToUnit
                    ),
                NodeUpdateType.RENDER
            );
            const matrixArrayNode = uniformArray(
                Array.from({ length: cascades }, () => new Matrix4()),
                "mat4"
            ).onUpdate(
                () =>
                    refreshHeightFogShadowMatrices(
                        matrixArrayNode.array as Matrix4[],
                        csm.lights.map(light => light?.shadow),
                        {
                            cameraPositionECEF: atmosphereContext.camera?.position,
                            sunDirectionECEF: atmosphereContext.sunDirectionECEF?.value,
                            worldToUnit
                        }
                    ),
                NodeUpdateType.RENDER
            );
            shadowDepthNodes = csm.lights.map(light => texture(light.shadow.map.depthTexture));
            shadowCascadeArray = cascadeArrayNode;
            shadowMatrixArray = matrixArrayNode;
        }

        // Sun visibility at one point of the fog: 1 outside every cascade
        // (beyond the shadow range nothing is carved), otherwise the compare
        // result of the cascade whose view-depth band contains the point.
        const sampleFogShadow = createFogShadowSampler({
            cascades,
            bands: shadowCascadeArray,
            matrices: shadowMatrixArray,
            depthTextures: shadowDepthNodes ?? []
        });

        return Fn(() => {
            // Sky pixels carry no surface: reversed depth clears to 0 (depth ≤ 0
            // = sky), the WebGL non-reversed convention is ≥ 1.
            const isSky = select(
                builder.renderer.reversedDepthBuffer,
                depth.lessThanEqual(0.0),
                depth.greaterThanEqual(1.0)
            );

            const viewZ = depthToViewZ(depth, camera);
            const positionView = screenToPositionView(
                viewportUV,
                depth,
                viewZ,
                projectionMatrix(camera),
                inverseProjectionMatrix(camera)
            ).toVar();

            // Camera→receiver vector, meters. Surface pixels read it off the
            // depth; sky pixels use a virtual receiver at `skyDistance` along
            // the pixel ray so the horizon fades into the fog (the exponential
            // falloff keeps the integral bounded for ascending rays and lets
            // the horizontal horizon saturate, as real fog does).
            const pixelViewDir = inverseProjectionMatrix(camera)
                .mul(vec4(positionGeometry, 1))
                .xyz.normalize();
            const pixelEcefDir = matrixViewToECEF.mul(vec4(pixelViewDir, 0)).xyz.normalize();
            const rel = select(
                isSky,
                pixelEcefDir.mul(heightFogParams3.x),
                matrixViewToECEF.mul(vec4(positionView, 1)).xyz.sub(cameraPositionECEF)
            ).toVar();

            // Guard rsqrt against sky-adjacent garbage depth (infinite viewZ).
            const rayLen = rel.length().max(1e-3).toVar();
            const dir = rel.div(rayLen).toVar();
            const up = cameraPositionECEF.normalize().toVar();

            // End distance: clamp the receiver into the horizontal (⊥ up)
            // sphere of radius endDistance around the camera (UE clamps on the
            // world-XY plane; 0 disables).
            const horizLen = rel
                .sub(up.mul(rel.dot(up)))
                .length()
                .toVar();
            const end = heightFogParams2.x;
            const endScale = select(
                end.greaterThan(0.0).and(horizLen.greaterThan(end)),
                end.div(horizLen.max(1.0)),
                float(1.0)
            ).toVar();
            const relClamped = rel.mul(endScale).toVar();
            const clampedLen = relClamped.length().max(1e-3).toVar();
            const clampedDir = relClamped.div(clampedLen).toVar();

            // Heights above the fog surface, evaluated on the radial "up" of
            // the camera sub-point (exact enough for the ≤ tens-of-km ranges
            // fog lives over). dot(rel, up) is the receiver's radial delta, so
            // its height above the fog plane is that plus the camera's.
            //
            // UE `GetExponentialHeightFog` (HeightFogCommon.ush):
            //   WorldObserverOrigin.z = min(cameraZ, MaxWorldObserverHeight)
            //   CameraToReceiver.z += cameraZ - WorldObserverOrigin.z
            // The observer height is clamped before the density is evaluated
            // (FogRendering.cpp): "clamping the observer height to avoid
            // numerical precision issues in the height fog equation".
            const fogHeight = heightFogParams.z;
            // Second fog (UE `FogData[1]`, theme `secondFog`): its own density
            // and falloff, at the height AtmosphereSystem resolved as
            // `FogData[0].Height + SecondFogData.FogHeightOffset` (SceneCore.cpp).
            const secondDensity = heightFogSecondParams.x.toVar();
            const secondFalloff = heightFogSecondParams.y.toVar();
            const firstHasDensity = heightFogParams.x.greaterThan(0.0).toVar();
            const secondHasDensity = secondDensity.greaterThan(0.0).toVar();
            const camHFog = cameraHeight.sub(fogHeight).toVar();
            const camHSecond = cameraHeight.sub(heightFogSecondParams.z).toVar();
            // UE `FSceneRenderer::InitFogConstants` (FogRendering.cpp):
            //   MaxObserverHeight = FLT_MAX;
            //   for each fog: if (Density > 0) MaxObserverHeight = min(MaxObserverHeight, Height + MaxObserverHeightDifference);
            //   ObserverHeight = min(ViewOrigin.Z, MaxObserverHeight);
            // — "Only limit the observer height to fog if it has any density",
            // so the observer sits at the LOWEST cap among the fogs that have
            // density. Each layer reads that height above its own fog plane;
            // a fog without density leaves the cap it does not own at FLT_MAX.
            const observerHFog = camHFog
                .min(select(firstHasDensity, float(HEIGHT_FOG_MAX_OBSERVER_HEIGHT), float(FLT_MAX)))
                .min(
                    select(
                        secondHasDensity,
                        float(HEIGHT_FOG_MAX_OBSERVER_HEIGHT)
                            .add(heightFogSecondParams.z)
                            .sub(fogHeight),
                        float(FLT_MAX)
                    )
                )
                .toVar();
            const observerHSecond = camHSecond
                .min(
                    select(secondHasDensity, float(HEIGHT_FOG_MAX_OBSERVER_HEIGHT), float(FLT_MAX))
                )
                .min(
                    select(
                        firstHasDensity,
                        float(HEIGHT_FOG_MAX_OBSERVER_HEIGHT)
                            .add(fogHeight)
                            .sub(heightFogSecondParams.z),
                        float(FLT_MAX)
                    )
                )
                .toVar();
            const receiverHFog = clampedDir.dot(up).mul(clampedLen).add(camHFog).toVar();
            const rayDirZTrue = receiverHFog.sub(camHFog).toVar();
            const rayDirZEff = receiverHFog.sub(observerHFog).toVar();
            const horizontalLen = clampedLen.pow2().sub(rayDirZTrue.pow2()).max(0.0).sqrt().toVar();
            const rayLenEff = horizontalLen.pow2().add(rayDirZEff.pow2()).sqrt().max(1e-3).toVar();

            // Start distance exclusion (UE): the integral runs from the
            // exclusion point instead of the observer. t = start / rayLen
            // splits the ray; the height profile stays linear in t, so the
            // closed form carries over with the segment's own height delta.
            // UE `CalculateHeightFog` (HeightFogCommon.ush:434-451): when the
            // volumetric froxel coverage is active, exclude the analytic fog
            // over `VolumetricFogMaxDistance` along the view ray. The
            // `FLT_EPSILON` guard on 1/cos(theta) is copied literally; with no
            // volumetric node this is exactly 0 and the old path is untouched.
            let excludeDistance = float(0.0);
            if (this._volumetricFog != null) {
                const viewForwardECEF = matrixViewToECEF
                    .mul(vec4(0, 0, -1, 0))
                    .xyz.normalize();
                const cosAngle = dir.dot(viewForwardECEF);
                const invCosAngle = select(
                    cosAngle.greaterThan(FLT_EPSILON),
                    float(1.0).div(cosAngle),
                    float(0.0)
                );
                excludeDistance = this._volumetricFog.maxDistanceUniform.mul(invCosAngle);
            }
            const start = heightFogParams.w.max(excludeDistance);
            const useStart = start.greaterThan(0.0);
            const t0 = select(useStart, start.div(rayLenEff), float(0.0)).clamp(0.0, 1.0).toVar();
            const effLen = rayLenEff.mul(float(1.0).sub(t0)).toVar();
            const zAtStart = observerHFog.add(t0.mul(rayDirZEff)).toVar();
            const rayDirZ = receiverHFog.sub(zAtStart).toVar();

            // UE `PreComputeFogOriginFactor`: the exponent is clamped to the
            // IEEE fp32 normal range [-126+1, 127-1] before exp2.
            const rayOriginTerms = heightFogParams.x
                .mul(exp2(heightFogParams.y.mul(zAtStart).negate().clamp(-125.0, 126.0)))
                .toVar("fogRayOriginTerms");
            // UE `CalculateLineIntegralShared`: Falloff floored at -127 ("if
            // it's lower than -127.0, then exp2() goes crazy"), the
            // (1 − exp2(−Falloff)) / Falloff form, Taylor line near zero.
            const falloff = heightFogParams.y.mul(rayDirZ).max(-127.0);
            const falloffAbs = falloff.abs().toVar();
            const lineIntegralShared = select(
                falloffAbs.greaterThan(FALLOFF_EPSILON2),
                float(1.0).sub(exp2(falloff.negate())).div(falloff),
                float(LN2).sub(float(0.5 * LN2 * LN2).mul(falloff))
            ).toVar();

            // Second fog term (UE `PERMUTATION_SUPPORT_FOG_SECOND_TERM`,
            // HeightFogCommon.ush):
            //   float RayOriginTermsSecond = FogData.ExponentialFogParameters2.x;
            //   if (ExcludeDistance > 0) {
            //       float ExponentSecond = max(-127.0f, FogData.ExponentialFogParameters2.y * (ExclusionIntersectionZ - FogData.ExponentialFogParameters2.w));
            //       RayOriginTermsSecond = FogData.ExponentialFogParameters2.z * exp2(-ExponentSecond);
            //   }
            // The exclusion point is one world height shared by both fogs, read
            // here above the second fog's plane; its density at the observer is
            // collapsed the same way as the first fog's (UE does it on the CPU
            // with the same observer clamp).
            const zAtStartSecond = observerHSecond.add(t0.mul(rayDirZEff)).toVar();
            const rayOriginTermsSecond = secondDensity
                .mul(exp2(secondFalloff.mul(zAtStartSecond).negate().clamp(-125.0, 126.0)))
                .toVar("fogRayOriginTermsSecond");
            const falloffSecond = secondFalloff.mul(rayDirZ).max(-127.0);
            const falloffAbsSecond = falloffSecond.abs().toVar();
            const lineIntegralSecond = select(
                falloffAbsSecond.greaterThan(FALLOFF_EPSILON2),
                float(1.0).sub(exp2(falloffSecond.negate())).div(falloffSecond),
                float(LN2).sub(float(0.5 * LN2 * LN2).mul(falloffSecond))
            ).toVar();

            // float ExponentialHeightLineIntegralShared = CalculateLineIntegralShared(FogData.ExponentialFogParameters.y, RayDirectionZ, RayOriginTerms);
            // ExponentialHeightLineIntegralShared += CalculateLineIntegralShared(FogData.ExponentialFogParameters2.y, RayDirectionZ, RayOriginTermsSecond);
            // float ExponentialHeightLineIntegral = ExponentialHeightLineIntegralShared * RayLength;
            // — the two line integrals are added before the ray length.
            const lineIntegralSharedTotal = lineIntegralShared
                .mul(rayOriginTerms)
                .add(lineIntegralSecond.mul(rayOriginTermsSecond))
                .toVar();
            const integral = lineIntegralSharedTotal.mul(effLen).toVar();

            // Transmittance clamped from below by (1 − maxOpacity) — maxOpacity
            // bounds how opaque the fog may get (1 = unbounded).
            const maxOpacity = heightFogParams2.y.clamp(0.0, 1.0);
            const transmittance = exp2(integral.negate())
                .clamp(float(1.0).sub(maxOpacity), float(1.0))
                .toVar();

            // Directional inscattering: UE's `HenyeyGreensteinPhase` exactly as
            // written in HeightFogCommon.ush (PROJECT_EXPFOG_MATCHES_VFOG
            // path): the raw lobe including the 1/4π normalization, with the
            // same view-light cosine convention dot(-CameraToReceiver, Light).
            const g = heightFogParams2.z.clamp(0.0, 0.99).toVar();
            const cosSun = clampedDir.dot(sunDirectionECEF.normalize()).toVar();
            const hg = float(1.0)
                .sub(g.mul(g))
                .div(
                    float(4.0 * Math.PI).mul(
                        pow(float(1.0).add(g.mul(g)).sub(float(2.0).mul(g).mul(cosSun)), 1.5)
                    )
                )
                .toVar();

            // UE DirExponentialHeightLineIntegral: with
            // PROJECT_EXPFOG_MATCHES_VFOG the directional start distance is
            // forced to 0 (`DirectionalInscatteringStartDistance = 0.0`), so
            // the accumulation runs from the camera to the receiver with the
            // same per-unit average density as the fog integral.
            const dirStart = float(0.0);
            const dirLen = effLen.sub(dirStart).max(0.0).toVar();
            // float DirExponentialHeightLineIntegral = ExponentialHeightLineIntegralShared * max(RayLength - DirectionalInscatteringStartDistance, 0.0f);
            // — the directional term runs on the SHARED integral, both fogs summed.
            let dirIntegral = lineIntegralSharedTotal.mul(dirLen);
            if (shadowDepthNodes != null) {
                // Shadow carve over [dirStart, min(effLen, cascade range)]; the
                // stretch beyond the shadow maps stays lit. The carve range is
                // split into equal-density strata (the height profile is linear
                // along the ray, so its CDF inverts in closed form) and each
                // stratum contributes one tap: the mean visibility is then the
                // density-weighted ∫ρ·vis / ∫ρ, and 1 whenever nothing is in
                // shadow — the closed form above, untouched.
                const shadowRange = shadowCascadeArray
                    .element(cascades - 1)
                    .y.div(worldToUnit)
                    .toVar();
                const carveLen = min(effLen, shadowRange).sub(dirStart).max(0.0).toVar();
                const heightDelta = receiverHFog.sub(zAtStart).toVar();

                // Lit fraction of one fog's integral, its taps stratified on
                // ITS OWN density profile (the profile is linear along the
                // ray, so its CDF inverts in closed form).
                const carveLitFraction = (falloffParam: any): any => {
                    // F = ln2 · falloff · Δz over the carve range (clamped like
                    // UE's exponent guards: beyond ±80 the profile is entirely
                    // one end); x(q) below is the fraction of the range holding
                    // a fraction q of its fog.
                    const carveFalloff = falloffParam
                        .mul(heightDelta.mul(carveLen.div(effLen)))
                        .mul(LN2)
                        .clamp(-80.0, 80.0)
                        .toVar();
                    const densify = float(1.0).sub(exp(carveFalloff.negate())).toVar();

                    const litSum = float(0).toVar();
                    for (let j = 0; j < HEIGHT_FOG_SHADOW_TAPS; ++j) {
                        // Tap offset inside stratum j: midpoint, or jittered.
                        const stratum = HEIGHT_FOG_SHADOW_TAP_JITTER
                            ? screenCoordinate.xy
                                  .dot(vec2(0.06711056, 0.00583715))
                                  .fract()
                                  .mul(52.9829189)
                                  .fract()
                                  .toVar()
                            : float(0.5);
                        const q = float(j).add(stratum).div(HEIGHT_FOG_SHADOW_TAPS);
                        // x = −ln(1 − q·(1 − e^(−F))) / F, with the first-order
                        // Taylor line for F ≈ 0 (horizontal rays).
                        const quantile = select(
                            carveFalloff.abs().greaterThan(1e-4),
                            log(float(1.0).sub(q.mul(densify)))
                                .negate()
                                .div(carveFalloff),
                            q.mul(float(1.0).sub(q.oneMinus().mul(carveFalloff).mul(0.5)))
                        ).toVar();
                        // Fraction of the (clamped) ray the tap sits at, measured
                        // from the camera; the ray is straight, so the view depth
                        // and the height are linear in it — sky pixels included.
                        const tapFrac = t0.add(dirStart.add(quantile.mul(carveLen)).div(rayLenEff));
                        const tapUnit = cameraPositionECEF
                            .add(relClamped.mul(tapFrac))
                            .mul(worldToUnit);
                        const tapViewDepthUnit = tapFrac
                            .mul(clampedLen)
                            .mul(pixelViewDir.z.negate())
                            .mul(worldToUnit);
                        litSum.addAssign(sampleFogShadow(tapUnit, tapViewDepthUnit));
                    }
                    // No casters in the scene: every cascade is empty and each
                    // tap would read shadowed — nothing to carve.
                    return select(
                        csm.hasCastersNode != null ? csm.hasCastersNode.greaterThan(0) : float(1),
                        litSum.div(HEIGHT_FOG_SHADOW_TAPS),
                        float(1.0)
                    ).toVar();
                };

                // Each fog's line integral is carved by the visibility of its
                // own taps; the second fog only traces when it has density.
                // The gate reads the uniform DIRECTLY in the condition (not a
                // shader variable): compare sampling is only legal in control
                // flow the uniformity analysis can prove uniform, and a
                // uniform-buffer comparison is, while a private variable is not.
                const litFraction = carveLitFraction(heightFogParams.y);
                const litFractionSecond = float(1.0).toVar();
                If(heightFogSecondParams.x.greaterThan(0.0), () => {
                    litFractionSecond.assign(carveLitFraction(secondFalloff));
                });
                const litLen = carveLen.mul(litFraction).add(dirLen.sub(carveLen)).toVar();
                const litLenSecond = carveLen
                    .mul(litFractionSecond)
                    .add(dirLen.sub(carveLen))
                    .toVar();
                dirIntegral = lineIntegralShared
                    .mul(rayOriginTerms)
                    .mul(litLen)
                    .add(lineIntegralSecond.mul(rayOriginTermsSecond).mul(litLenSecond));
            }
            // Sky-lit colours (UE `SkyLightCaptureAffectsHeightFogStrength` /
            // `SkyAtmosphereAffectsHeightFogStrength`): `skyLightInfluence`
            // turns the theme colours from raw radiance into scattering
            // albedos —
            //   ambient     = albedo × sky radiance behind the receiver
            //   directional = albedo × HenyeyGreenstein(θ) × sun illuminance
            // (UE adds `SkyAtmosphereHeightFogContribution *
            // LightIlluminanceOnGroundPostTransmittance` to the directional
            // colour; the illuminance product here plays that role.)
            // so the fog follows the sky's hue and level (warm toward a setting
            // sun, dark at night) and the sun shafts take the sun's transmitted
            // colour. 0 keeps the raw theme colours.
            const skyLight = heightFogParams3.y.clamp(0.0, 1.0).toVar();

            // Sky "behind" the receiver: rays that hit the ground take the
            // horizon colour of their azimuth (the direction mirrored above
            // the horizon), so distant ground fades into the sky it sits under.
            const skyRay = clampedDir
                .sub(up.mul(clampedDir.dot(up).min(0.0).mul(2.0)))
                .normalize()
                .toVar();
            const skyRadiance = getIndirectLuminance(
                cameraPositionUnit.add(altitudeCorrectionUnit),
                skyRay,
                vec2(0.0),
                sunDirectionECEF
            )
                .get("luminance")
                .toVar();
            const ambient = heightFogInscattering
                .mul(mix(vec3(1.0), skyRadiance, skyLight))
                .toVar();

            // Sun illuminance in scene units — the same product
            // AtmosphereLightNode feeds the direct light (transmittance to the
            // sun reddens it and zeroes it below the horizon).
            const cameraUnit = cameraPositionUnit.add(altitudeCorrectionUnit).toVar();
            const cameraRadius = cameraUnit.length().toVar();
            const sunIlluminance = parametersNode.solarIrradiance
                .mul(
                    getTransmittanceToSun(
                        lutNode.getTextureNode("transmittance"),
                        cameraRadius,
                        cameraUnit.dot(sunDirectionECEF).div(cameraRadius)
                    )
                )
                .mul(parametersNode.sunRadianceToLuminance)
                .mul(parametersNode.luminanceScale)
                .mul(atmosphereContext.sunDirectIntensity ?? float(1.0))
                .toVar();
            // UE's VFOG-matched path multiplies the raw HenyeyGreenstein phase
            // by the directional colour; `hg` above already carries the full
            // physical normalization, so the sky-lit mode only substitutes the
            // sun illuminance for the flat colour.
            const sunLight = mix(vec3(1.0), sunIlluminance, skyLight).toVar();

            const directional = heightFogDirectional
                .mul(hg)
                .mul(sunLight)
                .mul(float(1.0).sub(exp2(dirIntegral.negate())))
                .toVar();

            const fogged = colorNode.rgb
                .mul(transmittance)
                .add(ambient.mul(float(1.0).sub(transmittance)))
                .add(directional)
                .toVar();

            // No volumetric node: keep the exact existing expression (bit-exact
            // regression baseline — the branch is resolved at graph build time).
            if (this._volumetricFog == null) {
                return vec4(fogged, colorNode.a).toVar();
            }

            // UE `CombineVolumetricFog` (HeightFogCommon.ush:581):
            //   FogRGB = Lookup.rgb + GlobalFog.rgb * Lookup.a
            //   FogT   = Lookup.a * GlobalFog.a
            // UE's `GlobalFog.a` is ExpFogFactor = TRANSMITTANCE (ush:414), not
            // opacity. The pixel shader (HeightFogPixelShader.usf:190,211)
            // composites premultiplied: `OutColor = FogRGB + Scene * FogT`.
            // Froxel `Lookup.a` is also accumulated transmittance
            // (VolumetricFog.usf:1272). The old code treated both as opacity,
            // which kept the scene fully visible under dense fog ("add light
            // but never occlude"). GlobalFog.rgb = analytic in-scattering
            // `fogged - Scene * transmittance`.
            const globalFogT = transmittance.toVar();
            const globalFogRgb = ambient
                .mul(float(1.0).sub(globalFogT))
                .add(directional)
                .toVar();
            // Lookup consumes linear view depth (positive meters); `viewZ` is
            // three's negative view-space Z. PreExposure = 1.
            const lookup = this._volumetricFog.lookup(viewportUV, viewZ.negate()).toVar();
            const fogRgb = lookup.rgb.add(globalFogRgb.mul(lookup.a)).toVar();
            const fogT = lookup.a.mul(globalFogT).toVar();
            const finalRgb = colorNode.rgb.mul(fogT).add(fogRgb).toVar();

            return vec4(finalRgb, colorNode.a).toVar();
        })();
    }
}

const matrixScratch = new Matrix4();
const translationScratch = new Matrix4();
const offsetScratch = new Vector3();

/**
 * Refresh the per-cascade view-depth bands, in unit space — the same
 * `cascade × min(far, maxFar) × worldToUnit` scaling the epipolar
 * shadow-length chain feeds its march.
 */
export function refreshHeightFogCascadeBands(
    bands: Vector2[],
    cascades: ReadonlyArray<{ x: number; y: number } | null | undefined>,
    far: number,
    worldToUnit: number
): void {
    for (let i = 0; i < bands.length; ++i) {
        const cascade = cascades[i];
        if (cascade != null) {
            bands[i].set(cascade.x, cascade.y).multiplyScalar(far * worldToUnit);
        }
    }
}

/**
 * Refresh the fog shadow lookup matrices. Shadow maps render with the RTE
 * camera (position 0) while the fog taps are absolute ECEF unit positions, so
 * each lookup is `M_shadow × S(unitToWorld) × T(offset)` with
 * `offset = −cameraPositionECEF + sunDirectionECEF × normalBias` (meters):
 *
 *  - `-cameraPositionECEF` moves into the camera-centric frame the cascades
 *    were built in (the RTE fix of the epipolar chain);
 *  - the lift is a receiver-side depth bias in world units: the casters were
 *    pushed toward the light by `normalBias` when the map was rendered, so air
 *    samples right in front of a sunlit surface would compare "behind" it and
 *    read as shadow (fog acne on the ground). Shifting the lookup position
 *    toward the sun by the same distance clears it — the counterpart of UE's
 *    volumetric fog `DepthBiasIntensity`.
 */
export function refreshHeightFogShadowMatrices(
    matrices: Matrix4[],
    cascadeShadows: ReadonlyArray<
        { matrix?: Matrix4 | null; normalBias?: number } | null | undefined
    >,
    frame: {
        cameraPositionECEF?: { x: number; y: number; z: number } | null;
        sunDirectionECEF?: Vector3 | null;
        worldToUnit: number;
    }
): void {
    const { cameraPositionECEF, sunDirectionECEF, worldToUnit } = frame;
    const unitToWorld = 1 / worldToUnit;
    matrixScratch.makeScale(unitToWorld, unitToWorld, unitToWorld);
    for (let i = 0; i < matrices.length; ++i) {
        const cascadeShadow = cascadeShadows[i];
        const matrix = cascadeShadow?.matrix;
        if (matrix == null) {
            continue;
        }
        const normalBias = cascadeShadow?.normalBias;
        offsetScratch.set(0, 0, 0);
        if (cameraPositionECEF != null) {
            offsetScratch.set(-cameraPositionECEF.x, -cameraPositionECEF.y, -cameraPositionECEF.z);
        }
        if (sunDirectionECEF != null && Number.isFinite(normalBias)) {
            offsetScratch.addScaledVector(sunDirectionECEF, normalBias);
        }
        translationScratch.makeTranslation(
            offsetScratch.x * worldToUnit,
            offsetScratch.y * worldToUnit,
            offsetScratch.z * worldToUnit
        );
        matrices[i].copy(matrix).multiply(matrixScratch).multiply(translationScratch);
    }
}

/** Callable shape of the shared CSM fog-shadow sampler. */
export interface FogShadowSampler {
    (tapUnit: any, tapViewDepthUnit: any): any;
}

/**
 * Shared CSM compare sampler for BOTH the analytic fog (this file) and the
 * volumetric-fog compute kernels (`VolumetricFogTsl.ts`). Behaviour is
 * identical to the old in-`setup` closure: 1 outside every cascade, otherwise
 * the compare result of the cascade whose view-depth band contains the tap.
 * `FnVar` keeps the `.toVar()` legal outside a shader body.
 */
export function createFogShadowSampler(options: {
    cascades: number;
    bands: any;
    matrices: any;
    depthTextures: TextureNode[];
}): FogShadowSampler {
    return FnVar((tapUnit: any, tapViewDepthUnit: any): any => {
        const lit = float(1).toVar();
        for (let i = 0; i < options.cascades; ++i) {
            const bounds = options.bands.element(i);
            const inCascade = tapViewDepthUnit
                .greaterThanEqual(bounds.x)
                .and(tapViewDepthUnit.lessThan(bounds.y));
            const uvDepth = transformUnitToShadowUV(tapUnit, options.matrices.element(i));
            // Compare sampling must sit in uniform flow (WGSL), so every
            // cascade is sampled and the band test only selects the result.
            const sample = options.depthTextures[i].sample(uvDepth.xy).compare(uvDepth.z);
            If(inCascade, () => {
                lit.assign(sample);
            });
        }
        return lit;
    });
}

/** UE `transformUnitToShadowUV` (ShadowLengthNode/common.ts): ortho projection, Y flip. */
export const transformUnitToShadowUV = (positionUnit: any, shadowMatrix: any): any => {
    const uvDepth = shadowMatrix.mul(vec4(positionUnit, 1)).xyz;
    return vec4(uvDepth.x, uvDepth.y.oneMinus(), uvDepth.z, 1);
};

/**
 * Build the height-fog compositing node for the current node graph. Inserted
 * AFTER aerial perspective and BEFORE lens flare / bloom, so the camera
 * artifacts see the fogged scene. Pass the CSM node (only once its cascades
 * have rendered — the VRM gates that) to get shadow-carved light shafts.
 */
export const heightFog = (
    colorNode: Node<"vec4">,
    depthNode: TextureNode,
    webglDepthRead = false,
    csmShadowNode: CsmShadowSource | null = null,
    volumetricFog: VolumetricFogConsumer | null = null
): HeightFogNode =>
    new HeightFogNode(colorNode, depthNode, webglDepthRead, csmShadowNode, volumetricFog);
