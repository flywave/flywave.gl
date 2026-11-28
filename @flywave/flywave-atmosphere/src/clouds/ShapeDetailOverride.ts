/* Copyright (C) 2025 flywave.gl contributors */

import { type CloudLayers } from "./CloudLayer";

/**
 * Runtime switch behind `CloudConfig.shapeDetail`.
 *
 * `apply(layers, false)` zeroes every layer's `shapeDetailAmount` and keeps the
 * previous values; `apply(layers, true)` hands them back. While nothing is
 * suppressed, `true` is a no-op — the layers keep the amounts they were
 * configured with. A freshly applied layer stack always wins over a stale
 * cache, so {@link reset} whenever the layers are replaced.
 */
export class ShapeDetailOverride {
    private m_cached: number[] = [];
    private m_active = false;

    /** True while the override holds the layers' amounts at zero. */
    get active(): boolean {
        return this.m_active;
    }

    /** A new layer stack was applied: its configured amounts stand as they are. */
    reset(): void {
        this.m_cached = [];
        this.m_active = false;
    }

    apply(layers: CloudLayers, enabled: boolean): void {
        if (enabled) {
            if (!this.m_active) return;
            for (let i = 0; i < layers.length; ++i) {
                layers[i].shapeDetailAmount = this.m_cached[i] ?? layers[i].shapeDetailAmount;
            }
            this.reset();
            return;
        }
        if (this.m_active) return;
        for (let i = 0; i < layers.length; ++i) {
            this.m_cached[i] = layers[i].shapeDetailAmount;
            layers[i].shapeDetailAmount = 0;
        }
        this.m_active = true;
    }
}
