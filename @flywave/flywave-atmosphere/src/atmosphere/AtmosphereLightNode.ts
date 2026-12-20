// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

import type { DirectLightData, LightingContext } from "three/src/nodes/TSL.js";
import {
    clamp,
    cos,
    dFdx,
    dFdy,
    dot,
    float,
    fract,
    If,
    int,
    max,
    min,
    mix,
    normalView,
    positionView,
    renderGroup,
    screenCoordinate,
    sin,
    smoothstep,
    sqrt,
    step,
    texture,
    uniform,
    vec2,
    vec4
} from "three/tsl";
import {
    type Node,
    type NodeBuilder,
    type NodeFrame,
    type Renderer,
    AnalyticLightNode,
    Matrix3,
    Matrix4,
    NodeUpdateType,
    Vector2,
    Vector4
} from "three/webgpu";

import { DEFAULT_SHADOW_MAP_SIZE } from "../clouds/QualityPresets";
import { SUN_ANGULAR_RADIUS_EARTH, sunPenumbraRadius } from "../clouds/sunPenumbra";
import { type AtmosphereContext, getAtmosphereContext } from "./AtmosphereContext";
import type { AtmosphereLight } from "./AtmosphereLight";
import { getTransmittanceToSun } from "./common";
import { getIndirectIlluminance } from "./runtime";

const rotationScratch = /*#__PURE__*/ new Matrix3();

const MAX_CASCADES = 4;

// The moon's luminance relative to the sun's, applied once to its direct light
// and once to its indirect term.
const MOON_RELATIVE_INTENSITY = 2.5e-6; // TODO: Consider moon phase

/**
 * Fraction of the sun's light that reaches a receiver seeing `sunVisible` of
 * the sun (1: unshadowed, 0: under a full cloud shadow).
 *
 * A shadow keeps a floor of the sun's *physical* light: it stands in for the
 * skylight that really fills a cloud shadow (the lit material's ambient term
 * is far weaker), and skylight does not change with the sun's strength. The
 * floor is therefore not scaled by `sunIntensity`, while the part of the sun
 * the receiver does see takes the strength in full. A stronger sun deepens its
 * shadows; with the floor scaled along, a ×5.3 sun kept 1.86× the physical
 * light in its shadows and they washed out.
 */
export const sunThroughCloudShadow = (
    sunVisible: Node<"float">,
    floor: Node<"float">,
    sunIntensity: Node<"float">
): Node<"float"> => floor.mul(sunVisible.oneMinus()).add(sunIntensity.mul(sunVisible));

export class AtmosphereLightNode extends AnalyticLightNode<AtmosphereLight> {
    static override get type(): string {
        return "AtmosphereLightNode";
    }

    private atmosphereContext?: AtmosphereContext;

    private readonly intensity = uniform(1).setGroup(renderGroup);
    private readonly directionECEF = uniform("vec3").setGroup(renderGroup);

    // Cloud shadow uniforms (updated each frame from AtmosphereContext)
    private readonly cloudShadowEnabled = uniform(0).setGroup(renderGroup);
    private readonly cloudShadowCascadeCount = uniform(0).setGroup(renderGroup);
    private readonly cloudShadowFar = uniform(50000).setGroup(renderGroup);
    private readonly cloudShadowTopHeight = uniform(8000).setGroup(renderGroup);
    private readonly cloudShadowMatrices = Array.from({ length: MAX_CASCADES }, () =>
        uniform(new Matrix4()).setGroup(renderGroup)
    );

    private readonly cloudShadowIntervals = Array.from({ length: MAX_CASCADES }, () =>
        uniform(new Vector2(0, 1)).setGroup(renderGroup)
    );

    // Edge length in texels of the shadow maps the atlas tiles hold; set from
    // the context, which the cloud node resizes them through.
    private readonly cloudShadowMapSize = uniform(DEFAULT_SHADOW_MAP_SIZE).setGroup(renderGroup);
    private readonly cloudShadowTexelSize = uniform(
        new Vector2(1 / DEFAULT_SHADOW_MAP_SIZE, 1 / DEFAULT_SHADOW_MAP_SIZE)
    ).setGroup(renderGroup);
    // Sun-size penumbra inputs: the sun's angular radius, the world size of one
    // shadow texel per cascade and the filter bound (texels).
    private readonly cloudShadowSunAngularRadius =
        uniform(SUN_ANGULAR_RADIUS_EARTH).setGroup(renderGroup);
    private readonly cloudShadowTexelWorldSizes = uniform(new Vector4(1, 1, 1, 1)).setGroup(
        renderGroup
    );
    private readonly cloudShadowMaxFilterRadius = uniform(6).setGroup(renderGroup);
    // Ground shadow look: the direct light a full shadow retains and the
    // receiver distance range over which shadows fade back to unshadowed
    // ground (the cascade texels stop resolving individual clouds there).
    private readonly cloudShadowGroundFloor = uniform(0.35).setGroup(renderGroup);
    private readonly cloudShadowGroundFadeStart = uniform(40000).setGroup(renderGroup);
    private readonly cloudShadowGroundFadeEnd = uniform(150000).setGroup(renderGroup);

    private readonly cloudShadowTextureNodes: any[] = [null, null, null, null];
    private readonly cloudShadowRawTextureNodes: any[] = [null, null, null, null];
    // The shared ground-shadow atlas (see clouds/cloudShadowBinding.ts), bound
    // for as long as the light lives once the context holds one.
    private cloudShadowArrayNode: any = null;
    // What the lit programs built so far sample: none until the first build,
    // then whether the atlas was bound at build time.
    private m_cloudShadowProgram: "unbuilt" | "without" | "with" = "unbuilt";

    private readonly _setupDone = false;

    constructor(light?: AtmosphereLight | null) {
        super(light);
        this.updateBeforeType = NodeUpdateType.FRAME;
    }

    override updateBefore(frame: NodeFrame): void {
        const { light, atmosphereContext } = this;
        if (light == null || atmosphereContext == null) {
            return;
        }
        const { matrixWorldToECEF } = atmosphereContext;
        light.position
            .copy(this.directionECEF.value)
            .applyMatrix3(
                // WORKAROUND: We cannot use matrixECEFToWorld here because nothing uses
                // it in the node graph, therefore it is not updated.
                rotationScratch.setFromMatrix4(matrixWorldToECEF.value).transpose()
            )
            .multiplyScalar(light.distance)
            .add(light.target.position);

        // Sync cloud shadow uniforms from AtmosphereContext
        const ctx = this.atmosphereContext;
        if (ctx == null) {
            return;
        }
        // Bind the context's atlas by identity: every cloud node of the context
        // shares it and it is never withdrawn, so this happens once.
        const atlasNode = ctx.cloudShadowArrayNode;
        if (atlasNode != null && atlasNode !== this.cloudShadowArrayNode) {
            this.cloudShadowArrayNode = atlasNode;
            // Programs built before the atlas existed sample nothing; have
            // them rebuilt against it.
            if (this.m_cloudShadowProgram === "without") {
                this.invalidateLitPrograms(frame.renderer);
            }
        }
        // Whether the atlas holds the current cloud frame is a per-frame fact
        // (it does not before the first cloud render, nor with the clouds
        // switched off); the programs decide with this uniform.
        this.cloudShadowEnabled.value = ctx.cloudShadowEnabled ? 1 : 0;
        if (ctx.cloudShadowEnabled) {
            this.cloudShadowCascadeCount.value = ctx.cloudShadowCascadeCount;
            this.cloudShadowFar.value = ctx.cloudShadowFar;
            this.cloudShadowTopHeight.value = ctx.cloudShadowTopHeight;
            const mapSize = ctx.cloudShadowMapSize ?? DEFAULT_SHADOW_MAP_SIZE;
            this.cloudShadowMapSize.value = mapSize;
            this.cloudShadowTexelSize.value.set(1 / mapSize, 1 / mapSize);
            this.cloudShadowSunAngularRadius.value =
                ctx.cloudShadowSunAngularRadius ?? SUN_ANGULAR_RADIUS_EARTH;
            this.cloudShadowTexelWorldSizes.value.fromArray(
                ctx.cloudShadowTexelWorldSizes ?? [1, 1, 1, 1]
            );
            this.cloudShadowMaxFilterRadius.value = ctx.cloudShadowMaxFilterRadius ?? 6;
            this.cloudShadowGroundFloor.value = ctx.cloudShadowGroundFloor ?? 0.35;
            this.cloudShadowGroundFadeStart.value = ctx.cloudShadowGroundFadeStart ?? 40000;
            this.cloudShadowGroundFadeEnd.value = ctx.cloudShadowGroundFadeEnd ?? 150000;
            for (let i = 0; i < MAX_CASCADES; i++) {
                if (i < ctx.cloudShadowCascadeCount) {
                    this.cloudShadowMatrices[i].value.copy(ctx.cloudShadowMatrices[i]);
                    this.cloudShadowIntervals[i].value.copy(ctx.cloudShadowIntervals[i]);
                }
            }
        }
    }

    /**
     * Have the programs that sample this light rebuilt: they decide once, at
     * build time, whether the cloud shadow atlas is sampled.
     *
     * three folds a light node's version into the cache key of the materials it
     * lights, but only while the light casts shadows (LightsNode.customCacheKey).
     * Otherwise the renderer's context version is the one input every render
     * object's key shares.
     */
    private invalidateLitPrograms(renderer: Renderer | undefined): void {
        if (this.light?.castShadow === true) {
            this.needsUpdate = true;
        } else if (renderer != null) {
            renderer.contextNode.version++;
        }
    }

    /**
     * Whether a program built now samples the cloud shadow atlas; records what
     * the programs built so far sample.
     */
    private usesCloudShadow(): boolean {
        const uses = this.cloudShadowArrayNode != null;
        this.m_cloudShadowProgram = uses ? "with" : "without";
        return uses;
    }

    override update(frame: NodeFrame): void {
        super.update(frame);

        const { light, atmosphereContext } = this;
        if (light == null || atmosphereContext == null) {
            return;
        }
        switch (light.body) {
            case "sun":
                this.intensity.value = light.intensity;
                this.directionECEF.value.copy(atmosphereContext.sunDirectionECEF.value);
                break;
            case "moon":
                this.intensity.value = light.intensity * MOON_RELATIVE_INTENSITY;
                this.directionECEF.value.copy(atmosphereContext.moonDirectionECEF.value);
                break;
        }
    }

    override setup(builder: NodeBuilder): unknown {
        this.atmosphereContext ??= getAtmosphereContext(builder);
        return super.setup(builder);
    }

    override setupDirect(builder: NodeBuilder): DirectLightData | undefined {
        const { light, atmosphereContext } = this;
        if (light == null || atmosphereContext == null) {
            return;
        }

        const { intensity, directionECEF } = this;
        const { direct, indirect } = light;
        const { worldToUnit, solarIrradiance, sunRadianceToLuminance, luminanceScale } =
            atmosphereContext.parametersNode;
        const { matrixViewToECEF, matrixECEFToView, altitudeCorrectionECEF } = atmosphereContext;

        // Derive the ECEF normal vector and the unit-space position of the vertex.
        const normalECEF = matrixViewToECEF.mul(vec4(normalView, 0)).xyz;
        let positionECEF = matrixViewToECEF.mul(vec4(positionView, 1)).xyz;
        if (atmosphereContext.correctAltitude) {
            positionECEF = positionECEF.add(altitudeCorrectionECEF);
        }
        const positionUnit = positionECEF.mul(worldToUnit).toConst();

        // Compute the indirect illuminance to store it in the context.
        const indirectIlluminance = getIndirectIlluminance(
            positionUnit,
            normalECEF,
            directionECEF
        ).mul(indirect.select(1, 0).uniformFlow());

        // Yes, it's an indirect but should be fine to update it here.
        const lightingContext = builder.context as unknown as LightingContext;
        lightingContext.irradiance.addAssign(indirectIlluminance.mul(intensity));

        // Derive the view-space light direction.
        const directionView = matrixECEFToView.mul(vec4(directionECEF, 0)).xyz;

        // Compute the direct luminance of the light.
        // Fortunately, the apparent sizes of the sun and moon are close, we use
        // the result of getTransmittanceToSun for the moon as well.
        const radius = positionUnit.length().toConst();
        const cosLight = positionUnit.dot(directionECEF).div(radius);
        const transmittance = getTransmittanceToSun(
            atmosphereContext.lutNode.getTextureNode("transmittance"),
            radius,
            cosLight
        );

        // `light.intensity` reaches the direct light through three's colour node
        // (AnalyticLightNode.update folds it into the colour, setupShadow adds
        // the shadow map), which the light colour is multiplied by below. It
        // must not be multiplied in here as well: that made the intensity
        // quadratic. Only the body's relative luminance belongs in this term;
        // the `intensity` uniform carries the light's intensity for the
        // indirect term, which bypasses the colour node.
        const luminance = solarIrradiance
            .mul(transmittance)
            .mul(sunRadianceToLuminance.mul(luminanceScale));
        const bodyLuminance =
            light.body === "moon" ? luminance.mul(MOON_RELATIVE_INTENSITY) : luminance;
        const directGate = direct.select(1, 0).uniformFlow();
        let directLuminance = bodyLuminance.mul(light.directIntensity).mul(directGate);

        // Cloud shadow: sample BSM to attenuate direct sun light. A program
        // built while the context holds the shared atlas samples it for good;
        // the enabled uniform skips the sampling in the frames the atlas holds
        // no cloud frame.
        if (this.usesCloudShadow()) {
            // Fraction of the sun the receiver sees: 1 unshadowed, 0 under a
            // full cloud shadow.
            const sunVisible = float(1).toVar();
            If(this.cloudShadowEnabled.greaterThan(0) as Node, () => {
                // Only apply when sun is above local horizon (cosLight > 0).
                // When sun is below horizon, directLuminance ≈ 0 anyway, but distanceToTop
                // would compute an enormous value (ray through Earth), causing artifacts.
                sunVisible.assign(
                    cosLight
                        .greaterThan(0)
                        .select(
                            this._sampleCloudShadow(positionECEF, directionECEF),
                            float(1)
                        ) as Node
                );
                // Receivers far from the camera fade back to unshadowed
                // ground: the cascade texels stop resolving individual clouds
                // long before the view ends and the harsh remnants read as
                // blotches on the ground.
                const receiverDistance = positionView.length();
                const fade = smoothstep(
                    this.cloudShadowGroundFadeStart,
                    this.cloudShadowGroundFadeEnd,
                    receiverDistance
                );
                sunVisible.assign(mix(sunVisible, float(1), fade));
            });
            directLuminance = bodyLuminance
                .mul(
                    sunThroughCloudShadow(
                        sunVisible,
                        this.cloudShadowGroundFloor,
                        light.directIntensity
                    )
                )
                .mul(directGate);
        }

        return {
            lightDirection: directionView,
            lightColor: directLuminance.mul(this.colorNode)
        };
    }

    /**
     * Sample the cloud Beer Shadow Map to compute sun transmittance.
     * Returns exp(-opticalDepth) in [0, 1].
     *
     * Mirrors reference aerialPerspectiveEffect.frag + clouds.frag projectCascade:
     *   distanceToTop = raySphereSecondIntersection(pos, sunDir, bottomRadius + shadowTopHeight)
     *   cascadeIndex = select by view depth
     *   shadow = texture(shadowBuffer, vec3(uv, cascadeIndex))
     *   opticalDepth = min(shadow.b, shadow.g * max(0, distanceToTop - shadow.r))
     */
    private _sampleCloudShadow(positionECEF: any, sunDirection: any): any {
        const ctx = this.atmosphereContext!;
        const bottomRadiusMeters = float(ctx.parameters.bottomRadius);
        const shadowTopHeight = this.cloudShadowTopHeight;
        const altitudeCorrection = ctx.altitudeCorrectionECEF;
        const ecefToWorld = ctx.matrixECEFToWorld;

        // Distance to shadow layer top along sun direction (ECEF meters).
        // Matches reference raySphereSecondIntersection.
        const a = positionECEF;
        const b = dot(sunDirection, a).mul(2);
        const shadowTopR = bottomRadiusMeters.add(shadowTopHeight);
        const c = dot(a, a).sub(shadowTopR.mul(shadowTopR));
        const disc = b.mul(b).sub(c.mul(4));
        const distanceToTop = b
            .negate()
            .add(sqrt(disc.max(0)))
            .mul(0.5);

        // worldPos for cascade projection. Cascade matrices are built with the
        // main camera (ECEF world), but positionECEF is RTE world + altitudeCorrection.
        // Subtract altitudeCorrection to get RTE world, then add cameraPositionECEF
        // to get corrected ECEF world matching cascade matrix space.
        const worldPos = ecefToWorld.mul(vec4(positionECEF.sub(altitudeCorrection), 1)).xyz;

        // Compute screen-space shadow texel size via cascade-0 UV derivatives.
        // This MUST be outside cascade If() branches because dFdx/dFdy are undefined
        // in divergent control flow on GPU. Cascade-0 texel size is representative
        // for all cascades (same shadow map size).
        const c0Clip = this.cloudShadowMatrices[0].mul(vec4(worldPos, 1));
        const c0UV = c0Clip.xy.div(c0Clip.w).mul(0.5).add(0.5);
        const shadowSize = this.cloudShadowMapSize;
        const texelsPerPixel = max(
            dFdx(c0UV).length().mul(shadowSize),
            dFdy(c0UV).length().mul(shadowSize)
        ).max(float(1e-7));
        const screenPixelsPerTexel = float(1).div(texelsPerPixel);
        // remapClamped(screenPixelsPerTexel, 10, 50, 0, maxShadowFilterRadius)
        // = clamp((screenPixelsPerTexel - 10) / 40, 0, 1) * maxShadowFilterRadius(=4.0)
        const adaptiveRadius = screenPixelsPerTexel.sub(10).div(40).clamp(0, 1).mul(4);

        // Interleaved Gradient Noise for per-pixel PCF rotation (deterministic, stable)
        const ign = fract(
            float(52.9829189).mul(fract(dot(screenCoordinate, vec2(0.06711056, 0.00583715))))
        );
        const pcfAngle = ign.mul(float(6.283185307179586));

        const od = float(0).toVar();

        const N = 8;
        const goldenAngle = float(2.39996322972865332);

        const projectAndSample = (idx: number) => {
            const mat = this.cloudShadowMatrices[idx];
            const clip = mat.mul(vec4(worldPos, 1));
            const clipDiv = clip.xy.div(clip.w);
            const shadowUV = clipDiv.mul(0.5).add(0.5);

            // 8-tap Vogel disk PCF with IGN rotation and adaptive radius
            const odSum = float(0).toVar();
            const sliceY = float(idx).div(float(3)); // each cascade occupies 1/3 of atlas height
            const sliceH = float(1).div(float(3));
            // A sun larger than the real one widens the penumbra by the cloud
            // distance of the centre tap, in texels and capped like the adaptive
            // radius.
            const sunRadiusTexels = float(0).toVar();
            If(
                this.cloudShadowSunAngularRadius.greaterThan(float(SUN_ANGULAR_RADIUS_EARTH)),
                () => {
                    const centre = texture(
                        this.cloudShadowArrayNode,
                        vec2(shadowUV.x, shadowUV.y.mul(sliceH).add(sliceY))
                    );
                    const centreDistFront = max(float(0), distanceToTop.sub(centre.r));
                    sunRadiusTexels.assign(
                        sunPenumbraRadius(
                            this.cloudShadowSunAngularRadius,
                            centreDistFront,
                            this.cloudShadowTexelWorldSizes.element(int(idx))
                        ).min(this.cloudShadowMaxFilterRadius)
                    );
                }
            );
            const filterRadius = max(adaptiveRadius, sunRadiusTexels).mul(
                this.cloudShadowTexelSize
            );
            for (let i = 0; i < N; i++) {
                const fi = float(i);
                const r = sqrt(fi.add(float(0.5)).div(float(N)));
                const theta = fi.mul(goldenAngle).add(pcfAngle);
                const ox = cos(theta).mul(r);
                const oy = sin(theta).mul(r);
                const uv = shadowUV.add(vec2(ox, oy).mul(filterRadius));
                // Sample from shadow atlas: remap UV into this cascade's vertical slice
                const atlasUv = vec2(uv.x, uv.y.mul(sliceH).add(sliceY));
                const shadow = texture(this.cloudShadowArrayNode, atlasUv);
                const distFront = max(float(0), distanceToTop.sub(shadow.r));
                odSum.addAssign(min(shadow.b, shadow.g.mul(distFront)));
            }
            const sampleOd = odSum.div(float(N));

            const inBounds = shadowUV.x
                .greaterThanEqual(0)
                .and(shadowUV.x.lessThanEqual(1))
                .and(shadowUV.y.greaterThanEqual(0))
                .and(shadowUV.y.lessThanEqual(1));
            return inBounds.select(sampleOd, float(0));
        };

        // Cascade selection: use view depth directly (positionView.z).
        const viewDist = positionView.z.negate();

        const c0End = this.cloudShadowIntervals[0].y.mul(this.cloudShadowFar);
        const c1End = this.cloudShadowIntervals[1].y.mul(this.cloudShadowFar);
        const c1Valid = this.cloudShadowCascadeCount.greaterThan(1);
        const c2Valid = this.cloudShadowCascadeCount.greaterThan(2);

        // Fade margins matching cloudTsl.ts pattern (10% of cascade range, smooth mix)
        const c0FadeRange = c0End
            .sub(this.cloudShadowIntervals[0].x.mul(this.cloudShadowFar))
            .mul(float(0.1));
        const c1FadeRange = c1End
            .sub(this.cloudShadowIntervals[1].x.mul(this.cloudShadowFar))
            .mul(float(0.1));

        If(distanceToTop.greaterThan(0), () => {
            If(viewDist.greaterThan(c1End).and(c2Valid), () => {
                od.assign(projectAndSample(2));
            })
                .ElseIf(viewDist.greaterThan(c0End).and(c1Valid), () => {
                    const c1UpperFade = clamp(
                        viewDist.sub(c1End.sub(c1FadeRange)).div(c1FadeRange.max(float(1e-7))),
                        float(0),
                        float(1)
                    );
                    const od1 = projectAndSample(1);
                    If(c2Valid.and(c1UpperFade.greaterThan(0)), () => {
                        od.assign(mix(od1, projectAndSample(2), c1UpperFade));
                    }).Else(() => {
                        od.assign(od1);
                    });
                })
                .Else(() => {
                    const c0UpperFade = clamp(
                        viewDist.sub(c0End.sub(c0FadeRange)).div(c0FadeRange.max(float(1e-7))),
                        float(0),
                        float(1)
                    );
                    const od0 = projectAndSample(0);
                    If(c1Valid.and(c0UpperFade.greaterThan(0)), () => {
                        od.assign(mix(od0, projectAndSample(1), c0UpperFade));
                    }).Else(() => {
                        od.assign(od0);
                    });
                });
        });

        // Contract above: exp(-opticalDepth) in [0, 1]. A non-finite optical
        // depth would make the direct light non-finite and the receiver pitch
        // black, so clamp the transmittance and treat NaN as unshadowed.
        const transmittance = od.negate().exp().toConst();
        return transmittance.notEqual(transmittance).select(float(1), transmittance.clamp(0, 1));
    }
}
