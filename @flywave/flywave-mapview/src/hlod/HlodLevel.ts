/* Copyright (C) 2025 flywave.gl contributors */

import type { HlodLevelManifest } from "./HlodManifest";

/**
 * One HLOD level as seen by the runtime: the distance band at which its tiles
 * replace the finer level / the source data.
 *
 * `minVisibleDistance` is the activation threshold, `fadeRange` the band over
 * which the level's proxies fade in above it (and the band below it over which a
 * live level is retained, which prevents flapping around the threshold).
 * `index` is the position in the manifest's level chain: 0 is the finest level,
 * `levels.length - 1` the coarsest.
 */
export class HlodLevel {
    readonly id: string;
    readonly parent: string | null;
    readonly tileSize: number;
    readonly minVisibleDistance: number;
    readonly fadeRange: number;
    readonly index: number;

    constructor(manifest: HlodLevelManifest, index: number) {
        this.id = manifest.id;
        this.parent = manifest.parent;
        this.tileSize = manifest.tileSize;
        this.minVisibleDistance = manifest.minVisibleDistance;
        this.fadeRange = manifest.fadeRange;
        this.index = index;
    }

    /** Whether this is the coarsest level of the chain. */
    get isCoarsest(): boolean {
        return this.parent === null;
    }

    /**
     * Distance (metres) below which a proxy of this level that is already live is
     * released. Equals `minVisibleDistance - hysteresis` clamped at 0; with the
     * default hysteresis = `fadeRange` this is the switch-back band.
     */
    deactivationDistance(hysteresis: number = this.fadeRange): number {
        return Math.max(0, this.minVisibleDistance - Math.max(0, hysteresis));
    }

    /** Whether this level is eligible at `distance` (activation side). */
    isActiveAt(distance: number): boolean {
        return distance >= this.minVisibleDistance;
    }

    /**
     * Proxy weight in `[0, 1]`: 0 at `minVisibleDistance`, 1 at
     * `minVisibleDistance + fadeRange` (step when `fadeRange` is 0).
     */
    proxyWeightAt(distance: number): number {
        if (distance < this.minVisibleDistance) {
            return 0;
        }
        if (this.fadeRange <= 0) {
            return 1;
        }
        return Math.min(1, (distance - this.minVisibleDistance) / this.fadeRange);
    }
}
