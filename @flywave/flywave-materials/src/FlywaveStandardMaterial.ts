/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other
// effect/node files.)

import { color } from "three/tsl";
import { MeshStandardNodeMaterial } from "three/webgpu";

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
 * - **Masked-alpha coverage** is a texture-side property: `AlphaCutoutTexture`
 *   dilates RGB into transparent texels and builds a coverage-preserving mip
 *   chain (UE `bDoScaleMipsForAlphaCoverage` / `AlphaCoverageThresholds`).
 *   The material keeps a fixed opacity-mask clip value, matching UE's masked
 *   shading path (no per-mip cutoff fade).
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
        // Legacy option kept for API compatibility: masked coverage is now
        // preserved by the texture mip chain (see AlphaCutoutTexture).
        void alphaCoverage;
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
