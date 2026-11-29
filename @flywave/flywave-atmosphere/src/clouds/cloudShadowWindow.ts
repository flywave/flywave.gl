/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Depth extent of the cloud-shadow cascade window along the view ray.
 *
 * The cascade windows are cut from the main camera frustum, so the fixed
 * default only reaches ground near the camera. From the air the visible ground
 * lies entirely beyond the window and only the sun-sheared cascade boxes ever
 * touch it - the shadows then appear as scattered patches detached from the
 * clouds. The window instead reaches the ground the view centre hits, widened
 * by the view diagonal and by how far the cloud shell shears shadows along the
 * sun, while staying bounded so the far ground keeps no shadow rather than one
 * smeared by kilometre-scale texels.
 */
export interface CloudShadowWindowParams {
    /** Distance at which the view-centre ray hits the ground ellipsoid; `Infinity` when it misses. */
    centreRayHitMetres: number;
    /** Half the diagonal field of view, radians. */
    halfDiagonalFovRadians: number;
    /** Height of the shadow-casting cloud shell above the ground. */
    cloudTopMetres: number;
    /** Extra shell thickness the shear margin must also cover. */
    cloudThicknessMetres: number;
    /** Tangent of the sun elevation over the local horizon, floored by the caller. */
    sunTanElevation: number;
    /** Window far used whenever the dynamic estimate stays below it. */
    defaultFarMetres: number;
    /** Upper bound of the dynamic extension. */
    maxFarMetres: number;
}

export function cloudShadowWindowFar(params: CloudShadowWindowParams): number {
    const angular = params.centreRayHitMetres / Math.cos(params.halfDiagonalFovRadians);
    const shear = (params.cloudTopMetres + params.cloudThicknessMetres) / params.sunTanElevation;
    return Math.max(params.defaultFarMetres, Math.min(angular + shear, params.maxFarMetres));
}
