/* Copyright (C) 2025 flywave.gl contributors */

import { type GeoCoordinates, type TileKey, type TilingScheme } from "@flywave/flywave-geoutils";
import type * as THREE from "three/webgpu";

import { type TileDisplacementMap } from "./DisplacementMap";

export interface ElevationProvider {
    /**
     * Get elevation for a given geo point.
     *
     * @param geoPoint - geo position to query height for.
     * @param level - Optional data level that should be used for getting the elevation.
     *              If undefined, the view's visible tile containing the point will be used.
     * @returns The height at geoPoint or undefined if no tile was found that covers the geoPoint.
     */
    getHeight(geoPoint: GeoCoordinates, level?: number): number | undefined;

    /**
     * Samples elevation for a given geo point from the specified displacement map.
     *
     * @param geoPoint - geo position to query height for.
     * @param tileDisplacementMap - Displacement map where the height will be sampled.
     * @returns The height at geoPoint.
     */
    sampleHeight(geoPoint: GeoCoordinates, tileDisplacementMap: TileDisplacementMap): number;

    /**
     * Cast a ray through the given screen position x, y.
     *
     * @param x - The X position in css/client coordinates (without applied display ratio).
     * @param y - The Y position in css/client coordinates (without applied display ratio).
     * @returns World coordinate of the intersection or undefined if no intersection detected.
     */
    rayCast(x: number, y: number): THREE.Vector3 | undefined;

    /**
     * Get the displacement map for a given tile key. If the displacement map for the given tileKey
     * is not in the cache a lower level tile will be returned.
     *
     * @param tileKey - The tile to get the displacement map for.
     * @returns Returns the DisplacementMap for the given tileKey or a lower level tile. Undefined
     *          if the tile or no parent is in the cache.
     */
    getDisplacementMap(tileKey: TileKey): TileDisplacementMap | undefined;

    /**
     * @returns the TilingScheme used for the DisplacementMaps returned by [[getDisplacementMap]]
     * or undefined if there is no elevation {@link DataSource} attached to the {@link MapView}.
     */
    getTilingScheme(): TilingScheme | undefined;

    /**
     * Ground elevation at a geo point sampled only from the source's maximum
     * detail tiles (no coarse ancestor fallback), or `undefined` when that
     * detail has not loaded yet.
     *
     * Camera clearance checks use this instead of {@link getHeight}: while
     * terrain loads progressively the provider falls back to coarse ancestor
     * tiles whose bilinear heights can be hundreds of meters off, which would
     * make a legitimate low-altitude camera look buried and push it up.
     */
    getDetailedHeight?(geoPoint: GeoCoordinates): number | undefined;

    /**
     * Clears the internal cache.
     */
    clearCache(): void;
}
