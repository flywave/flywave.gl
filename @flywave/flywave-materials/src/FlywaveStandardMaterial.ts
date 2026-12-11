/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other
// effect/node files.)

import { color, float, fwidth, log2, max, smoothstep, uv } from "three/tsl";
import { MeshStandardNodeMaterial, type Texture } from "three/webgpu";
import { TwoSidedFoliageLightingModel } from "./TwoSidedFoliageLightingModel";

/**
 * Engine-owned standard material for glTF and host content.
 *
 * This is the material every engine-loaded surface should use. It carries the
 * engine's own shading features on top of `MeshStandardNodeMaterial`:
 *
 * - **Screen-space AO** (`aoLightFactorNode`): the SSAO factor multiplies the
 *   final lit output (see `setupOutput`); sky/background pixels never pass
 *   through a material, so they are exempt by construction.
 * - **Masked-alpha coverage** (`alphaCoverage`): masked (alpha-tested) foliage
 *   and cutouts keep their coverage at distance instead of vanishing once the
 *   sampled mip level averages per-texel alpha below the cutoff (see
 *   `createMipFadeAlphaTestNode`).
 *
 * The AO factor is an `isNode` material field, so it participates in the
 * render-object cache key (one graph rebuild when it first appears); the
 * CONTENT of the target it samples switches live (neutral white ↔ AO) via
 * ViewRenderManager's persistent factor target — no rebuild on toggle.
 */
export class FlywaveStandardMaterial extends MeshStandardNodeMaterial {
    /**
     * Engine-wide SSAO factor, set ONCE by the host (ViewRenderManager) at
     * view setup: `FlywaveStandardMaterial.globalAoNode = vrm.ssaoFactorTextureNode.r`.
     * Every instance created afterwards picks it up in its constructor.
     * Instances created BEFORE the host assigns this static (rare — the VRM
     * constructs before user content) can opt in manually:
     * `mat.aoLightFactorNode = FlywaveStandardMaterial.globalAoNode`.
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
     * Legacy per-material factor slot (early wiring path, superseded by
     * `aoLightFactorNode` + the engine-wide static). Kept for API
     * compatibility with hosts that assigned it directly.
     */
    aoFactorNode = null;

    /** Scales the AO strength on the indirect term (1 = full, 0 = off). */
    aoIntensity = null;

    /**
     * UE Two Sided Foliage (SpeedTree leaf) shading: adds the `TwoSidedBxDF`
     * transmission term to DefaultLit. Driven by glTF `material.extras.foliage`
     * (the SpeedTree conversion marks leaf materials); off by default so other
     * surfaces keep the plain standard graph.
     */
    foliage = false;

    /**
     * Optional `THREE.Color`-like tint for `SubsurfaceColor`; null = use the
     * material's diffuse color (UE's SpeedTree foliage default).
     */
    foliageSubsurfaceColor = null;

    constructor(parameters = {}) {
        const { alphaCoverage, foliage, foliageSubsurfaceColor, ...materialParameters } =
            parameters;
        super(materialParameters);
        this.foliage = foliage === true;
        this.foliageSubsurfaceColor = foliageSubsurfaceColor ?? null;
        if (FlywaveStandardMaterial.globalAoNode != null && this.aoLightFactorNode == null) {
            this.aoLightFactorNode = FlywaveStandardMaterial.globalAoNode;
        }
        if (alphaCoverage && this.alphaTest > 0) {
            this.alphaTestNode = createMipFadeAlphaTestNode(
                this.alphaTest,
                textureSizeOf(alphaCoverage.texture),
                alphaCoverage.uvChannel ?? 0
            );
        }
    }

    setupOutput(builder, outputNode) {
        const factor = this.aoLightFactorNode;
        const out = factor != null ? outputNode.mul(factor) : outputNode;
        return super.setupOutput(builder, out);
    }

    // three r187 declares the base hook as `setupLightingModel(): LightingModel`
    // (no builder parameter). An override with an extra required parameter is
    // not assignable to the base class type, which poisoned every declaration
    // consumer (`FlywaveStandardMaterial` could not be passed where a
    // `MeshStandardNodeMaterial` was expected).
    setupLightingModel() {
        if (this.foliage) {
            return new TwoSidedFoliageLightingModel(
                this.foliageSubsurfaceColor ? color(this.foliageSubsurfaceColor) : null
            );
        }
        return super.setupLightingModel();
    }

    copy(source) {
        super.copy(source);
        this.foliage = source.foliage === true;
        this.foliageSubsurfaceColor = source.foliageSubsurfaceColor ?? null;
        return this;
    }

    customProgramCacheKey() {
        // The lighting model is selected during node setup, outside the material's
        // node fields hashed by the base key; key the flag so a foliage clone never
        // reuses a non-foliage program (and vice versa).
        return `${super.customProgramCacheKey()}:foliage=${this.foliage ? 1 : 0}`;
    }
}

/** Texture size (longest side) used to convert UV derivatives into a mip level. */
function textureSizeOf(texture: Texture): number {
    const image = texture?.image as { width?: number; height?: number } | null | undefined;
    return Math.max(image?.width ?? 0, image?.height ?? 0, 1024);
}

/**
 * Mip-fade alpha test for masked materials (glTF `alphaMode: MASK`).
 *
 * GPU-generated mip chains average per-texel alpha into per-texel coverage, so
 * a hard `alphaTest` threshold discards entire foliage canopies once the mip
 * level is high enough: the averaged alpha drops below the cutoff and every
 * fragment is clipped, leaving distant trees bare (trunks survive — their
 * textures carry no alpha). Unreal solves this in the texture pipeline
 * (`bDoScaleMipsForAlphaCoverage`, scaling mip alpha so the covered-pixel
 * ratio of mip 0 is preserved); the runtime equivalent is to lower the
 * threshold as the sampled mip level rises, so covered texels survive the
 * cutoff at distance.
 *
 * Mip 0/1 keeps the glTF cutoff (crisp near-field edges); by mip 5 the
 * threshold is low enough for averaged coverage to pass. The numeric
 * `alphaTest` stays on the material for shadow/depth passes, which evaluate
 * only the value, not the node.
 */
function createMipFadeAlphaTestNode(alphaTest: number, textureSize: number, uvChannel: number) {
    const texelsPerPixel = fwidth(uv(uvChannel)).length().mul(float(textureSize));
    const mipLevel = log2(max(texelsPerPixel, float(1)));
    const fade = smoothstep(float(1), float(5), mipLevel);
    return float(alphaTest).mul(max(float(1).sub(fade), float(0.1)));
}
