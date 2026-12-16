/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Streaming accounting for the Nanite HUD statistics and the page-budget
 * evictor. Pure functions over the instances' shared assets and a byte
 * callback, so the numbers can be unit-tested without a WebGPU device.
 */

/** Subset of `NaniteAsset` the accounting needs (structural, test-friendly). */
export interface NaniteStreamingAsset {
    readonly loadedPages: number;
    readonly totalPages: number;
}

/** Subset of `NaniteMesh` the accounting needs (an instance references its shared asset). */
export interface NaniteStreamingInstance<T extends NaniteStreamingAsset = NaniteStreamingAsset> {
    readonly asset: T;
}

export interface NaniteStreamingTotals {
    /** Decoded vertex bytes across every counted asset. */
    liveBytes: number;
    loadedPages: number;
    totalPages: number;
}

/**
 * Sums live bytes / page counters over the assets that keep vertex pages:
 * the current instance set (asset-de-duplicated, so an asset with several
 * instances is counted once) plus every asset still holding pages from an
 * earlier budgeted frame.
 *
 * Deliberately independent of `NaniteSystem.pageByteBudget`: the HUD must
 * report the same numbers with and without a budget configured.
 */
export function sumNaniteStreamingStats<T extends NaniteStreamingAsset>(
    instances: Iterable<NaniteStreamingInstance<T>>,
    seenAssets: Iterable<T>,
    liveBytesOf: (asset: T) => number
): NaniteStreamingTotals {
    let liveBytes = 0;
    let loadedPages = 0;
    let totalPages = 0;
    const counted = new Set<T>();
    for (const instance of instances) {
        const asset = instance.asset;
        if (counted.has(asset)) {
            continue;
        }
        counted.add(asset);
        liveBytes += liveBytesOf(asset);
        loadedPages += asset.loadedPages;
        totalPages += asset.totalPages;
    }
    for (const asset of seenAssets) {
        if (counted.has(asset)) {
            continue;
        }
        counted.add(asset);
        liveBytes += liveBytesOf(asset);
        loadedPages += asset.loadedPages;
        totalPages += asset.totalPages;
    }
    return { liveBytes, loadedPages, totalPages };
}
