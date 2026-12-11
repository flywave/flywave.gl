/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
// (TSL node types are intentionally loose — same convention as FlywaveStandardMaterial.)

import { D_GGX, diffuseColor, float, normalView, positionViewDirection } from "three/tsl";
import { PhysicalLightingModel } from "three/webgpu";

/**
 * UE 5.8.4 Two Sided Foliage lighting model (`SHADINGMODELID_TWOSIDED_FOLIAGE = 6`,
 * `ShadingCommon.ush:26`).
 *
 * Faithful port of the active branch of `TwoSidedBxDF` (`ShadingModels.ush:846-955`):
 *
 *   WrapNoL  = saturate((-dot(N, L) + 0.5) / (1 + 0.5)^2)
 *   Scatter  = D_GGX(0.6 * 0.6, saturate(-dot(V, L)))
 *   Lighting.Transmission = AreaLight.FalloffColor * (Falloff * WrapNoL * Scatter) * SubsurfaceColor
 *
 * The standard `PhysicalLightingModel.direct()` already evaluates DefaultLit (the
 * `DefaultLitBxDF(...)` call in UE's version), so this model only appends the
 * transmission term to the diffuse accumulator. `SubsurfaceColor` defaults to the
 * material's diffuse color (the color a SpeedTree foliage material feeds it) and can
 * be overridden per material via `FlywaveStandardMaterial.foliageSubsurfaceColor`.
 *
 * Only enabled for materials marked `foliage` (glTF `material.extras.foliage`, set by
 * the SpeedTree conversion); no other surface pays for the extra terms.
 */
export class TwoSidedFoliageLightingModel extends PhysicalLightingModel {
    /** vec3 node; `null` = use the material's diffuse color. */
    subsurfaceColor;

    constructor(subsurfaceColor = null) {
        super();
        this.subsurfaceColor = subsurfaceColor;
    }

    direct({ lightDirection, lightColor, reflectedLight }, builder) {
        super.direct({ lightDirection, lightColor, reflectedLight }, builder);

        // N/L/V are all view-space: normalView is the material's shading normal (already
        // back-face flipped by the material chain), positionViewDirection is V (surface → camera).
        const wrapNoL = normalView
            .dot(lightDirection)
            .negate()
            .add(0.5)
            .div(2.25)
            .clamp(0.0, 1.0);
        const scatter = D_GGX({
            // UE passes a2 = 0.6 * 0.6; three's D_GGX takes the roughness and squares it.
            alpha: float(0.6),
            dotNH: positionViewDirection.dot(lightDirection).negate().clamp(0.0, 1.0)
        });
        const subsurface = this.subsurfaceColor ?? diffuseColor.rgb;

        // UE adds Transmission on top of Diffuse + Specular (not energy conserving); the
        // diffuse accumulator is the same additive slot in three's outgoing-light sum.
        reflectedLight.directDiffuse.addAssign(
            lightColor.mul(wrapNoL).mul(scatter).mul(subsurface)
        );
    }
}
