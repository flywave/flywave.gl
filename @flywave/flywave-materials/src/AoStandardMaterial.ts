/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other
// effect/node files.)

import { MeshStandardNodeMaterial } from "three/webgpu";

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
     * Legacy per-material factor slot (early wiring path, superseded by
     * `aoLightFactorNode` + the engine-wide static). Kept for API
     * compatibility with hosts that assigned it directly.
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
}
