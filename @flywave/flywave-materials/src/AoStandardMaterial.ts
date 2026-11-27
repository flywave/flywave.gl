/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other
// effect/node files.)

import {
    bentNormalView,
    clearcoatNormalView,
    clearcoatRoughness,
    float,
    isolate,
    materialEnvIntensity,
    normalView,
    normalWorld,
    pmremTexture,
    pow4,
    positionViewDirection,
    retroreflectivity,
    roughness
} from "three/tsl";
import { cameraWorldMatrix } from "three/tsl";
import { EnvironmentNode, MeshStandardNodeMaterial, NodeUpdateType } from "three/webgpu";

/**
 * Vended from three r187 `EnvironmentNode.js` (createRadianceContext /
 * createIrradianceContext / createRetroRadianceContext are module-private
 * there and not exported through three/tsl). Keep in sync on upgrades.
 */
const vendoredCreateRadianceContext = (roughnessNode, normalViewNode) => {
    let reflectVec = null;
    return {
        getUV: () => {
            if (reflectVec === null) {
                reflectVec = positionViewDirection.negate().reflect(normalViewNode);
                // Mixing the reflection with the normal is more accurate and keeps rough objects from gathering light from behind their tangent plane.
                reflectVec = pow4(roughnessNode).mix(reflectVec, normalViewNode).normalize();
                reflectVec = reflectVec.transformDirection(cameraWorldMatrix);
            }
            return reflectVec;
        },
        getTextureLevel: () => roughnessNode
    };
};

const vendoredCreateIrradianceContext = normalWorldNode => {
    return {
        getUV: () => normalWorldNode,
        getTextureLevel: () => float(1.0)
    };
};

/**
 * Vended copy of three r187 `EnvironmentNode` with ONE inserted line (marked
 * below): the PMREM-converted environment is multiplied by an ambient-
 * occlusion factor BEFORE radiance/irradiance are written into
 * `context.radiance` / `context.iblIrradiance` — so the AO attenuates the
 * INDIRECT (IBL) contribution only and the direct sun stays untouched.
 * Physically, ambient occlusion applies to indirect sky/ambient light; the
 * post-processing route multiplies the whole frame color and wrongly darkens
 * sunlit faces too.
 *
 * Version-coupled to three r187 EnvironmentNode.setup — re-diff on upgrades
 * (same coupling class as our other vendored nodes).
 */
class AoEnvironmentNode extends EnvironmentNode {
    /** AO factor sampled per screen pixel (0-1); null = disabled (pure IBL). */
    aoFactorNode = null;

    setup(builder) {
        const { material } = builder;

        let envNode = this.envNode;

        if (envNode.isTextureNode || envNode.isMaterialReferenceNode) {
            const cache = this._getPMREMNodeCache(builder.renderer);
            let pmremNode = cache.get(envNode);
            if (pmremNode === undefined) {
                pmremNode = pmremTexture(this._getEnvTexture(builder));
                cache.set(envNode, pmremNode);
            }
            this._pmremNode = pmremNode;
            this.updateBeforeType = envNode.isMaterialReferenceNode
                ? NodeUpdateType.OBJECT
                : NodeUpdateType.RENDER;
            envNode = pmremNode;
        }

        // === THE inserted line: screen-space AO onto the IBL source, before
        // the radiance/irradiance contexts consume it. ===
        if (this.aoFactorNode != null) {
            envNode = envNode.mul(this.aoFactorNode);
        }

        const useAnisotropy = material.useAnisotropy === true || material.anisotropy > 0;
        const radianceNormalView = useAnisotropy ? bentNormalView : normalView;

        let radiance = isolate(
            envNode
                .context(vendoredCreateRadianceContext(roughness, radianceNormalView))
                .mul(materialEnvIntensity)
        );

        if (material.useRetroreflection === true || material.retroreflectivity > 0) {
            const retroRadiance = isolate(
                envNode
                    .context(vendoredCreateRadianceContext(roughness, radianceNormalView))
                    .mul(materialEnvIntensity)
            );
            radiance = retroreflectivity.clamp().mix(radiance, retroRadiance);
        }

        const irradiance = envNode
            .context(vendoredCreateIrradianceContext(normalWorld))
            .mul(Math.PI)
            .mul(materialEnvIntensity);

        const isolateIrradiance = isolate(irradiance);

        builder.context.radiance.addAssign(radiance);
        builder.context.iblIrradiance.addAssign(isolateIrradiance);

        const clearcoatRadiance = builder.context.lightingModel.clearcoatRadiance;
        if (clearcoatRadiance) {
            const clearcoatRadianceContext = envNode
                .context(vendoredCreateRadianceContext(clearcoatRoughness, clearcoatNormalView))
                .mul(materialEnvIntensity);
            const isolateClearcoatRadiance = isolate(clearcoatRadianceContext);
            builder.context.clearcoatRadiance.addAssign(isolateClearcoatRadiance);
        }

        // The base's @types signature declares a Node return; the runtime
        // implementation is void (writes into builder.context directly).
        return undefined as unknown as Node<unknown>;
    }
}

/**
 * `MeshStandardNodeMaterial` variant that applies the engine's screen-space
 * ambient-occlusion factor to the material's FINAL LIT OUTPUT (the
 * `setupOutput` hook, r187's documented "modify the native output" point).
 * Sky and background pixels never pass through a material, so they are
 * exempt by construction; the factor carries a distance fade, so the far
 * field stays neutral too.
 *
 * Why the whole lighting and not only the indirect term: in the flywave
 * atmosphere the direct sun dominates — measured on the white-box bench, the
 * indirect sky share of the lit output is only ~12%, so an indirect-only
 * multiply is physically correct but INVISIBLE (0.995-mean SSAO factor × 12%
 * ≈ 0.06% screen delta, versus the ~1% the post route shows). Multiplying
 * the lit output treats the SSAO factor as the industry-standard
 * contact-shadow signal (UE Contact Shadow family): contact bands read on
 * sunlit ground exactly as users expect, unoccluded areas stay at factor ≈ 1
 * and do NOT grey out — the original complaint against the post route.
 *
 * The factor node is an `isNode` material field, so it participates in the
 * render-object cache key (one graph rebuild when it first appears); the
 * CONTENT of the target it samples switches live (neutral white ↔ AO) via
 * ViewRenderManager's persistent factor target — no rebuild on toggle.
 */
export class AoStandardMaterial extends MeshStandardNodeMaterial {
    /**
     * Engine-wide SSAO factor, set ONCE by the host (ViewRenderManager) at
     * view setup: `AoStandardMaterial.globalAoNode = vrm.ssaoFactorTextureNode.r`.
     * Every instance created afterwards picks it up in its constructor.
     * Instances created BEFORE the host assigns this static (rare — the VRM
     * constructs before user content) can opt in manually:
     * `mat.aoLightFactorNode = AoStandardMaterial.globalAoNode`.
     */
    static globalAoNode: unknown = null;

    /**
     * Per-pixel AO factor (0-1, screen UV space), or null to disable. Being
     * an `isNode` material field it also keys the render-object cache, so
     * assigning it flips one graph rebuild. The sampled texture object never
     * changes — only its baked content (white ↔ AO), which is rebuild-free.
     */
    aoLightFactorNode: unknown = null;

    /**
     * Per-pixel AO factor (0-1, screen UV space), or null to disable. The
     * engine's VRM exposes `ssaoFactorTextureNode` (a stable TextureNode whose
     * value tracks the current SSAO render target across graph rebuilds).
     */
    aoFactorNode = null;

    /** Scales the AO strength on the indirect term (1 = full, 0 = off). */
    aoIntensity = null;

    constructor(parameters = {}) {
        super(parameters);
        if (AoStandardMaterial.globalAoNode != null && this.aoLightFactorNode == null) {
            this.aoLightFactorNode = AoStandardMaterial.globalAoNode;
        }
    }

    setupOutput(builder, outputNode) {
        const factor = this.aoLightFactorNode;
        const out = factor != null ? outputNode.mul(factor) : outputNode;
        return super.setupOutput(builder, out);
    }

    setupEnvironment(builder) {
        // DISABLED (was: wrap the scene IBL into the vendored AoEnvironmentNode
        // and multiply the AO factor into it). Measured on the white-box bench:
        // the scene.environmentNode IBL contributes ≈ 0 to the final lit
        // output — the flywave atmosphere lights materials through its own
        // AtmosphereLightNode path — so that route had no visible effect and
        // risks double-darkening once a real IBL chain arrives. The single
        // material-mode application point is setupOutput above (whole lit
        // output). Keep the raw-source selection in case the vendored node is
        // re-activated for a future true-IBL engine.
        let envNode = this.envNode;
        if (envNode === null && builder.environmentNode) {
            envNode = builder.environmentNode;
        }
        if (envNode == null) return null;
        return envNode;
    }
}
