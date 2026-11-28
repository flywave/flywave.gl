/* Copyright (C) 2025 flywave.gl contributors */

import { float, Fn, max, tan } from "three/tsl";

/** Angular radius of the real Sun in radians (0.2666°). */
export const SUN_ANGULAR_RADIUS_EARTH = 0.00465;

/** Ground albedo the cloud ground-bounce term assumes, as in the reference. */
export const GROUND_ALBEDO = 0.3;

/**
 * Whether the cloud ground-bounce term runs: the switch is on and both of its
 * parameters are non-zero. Zero ground iterations means there is no march to
 * the ground to attenuate with.
 */
export function isGroundBounceActive(enabled: boolean, scale: number, iterations: number): boolean {
    return enabled && scale > 0 && iterations > 0;
}

/**
 * Width that the sun's angular size adds to a cloud-shadow penumbra, in
 * shadow-map texels, for a point `distanceToFront` metres below the cloud
 * along the sun direction (the penumbra spans the sun's image, hence 2·tan).
 *
 * The shadow map already blurs by about a texel, which is coarser than the
 * penumbra of the real Sun at every cascade size. Only the angular size in
 * excess of the real Sun therefore widens the filter: the default value leaves
 * shadows untouched, larger values soften them in proportion. Callers cap the
 * result to keep the filter kernel bounded.
 */
export function sunPenumbraTexels(
    sunAngularRadius: number,
    distanceToFront: number,
    texelWorldSize: number
): number {
    const excessTan = Math.max(0, Math.tan(sunAngularRadius) - Math.tan(SUN_ANGULAR_RADIUS_EARTH));
    return (2 * excessTan * Math.max(0, distanceToFront)) / texelWorldSize;
}

/** Node-side counterpart of {@link sunPenumbraTexels}. */
export const sunPenumbraRadius = Fn(
    ([sunAngularRadius, distanceToFront, texelWorldSize]: [any, any, any]) => {
        const excessTan = max(
            float(0),
            tan(sunAngularRadius).sub(float(Math.tan(SUN_ANGULAR_RADIUS_EARTH)))
        );
        return excessTan
            .mul(2)
            .mul(max(float(0), distanceToFront))
            .div(texelWorldSize);
    }
);
