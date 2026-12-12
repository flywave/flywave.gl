/* Copyright (C) 2025 flywave.gl contributors */

import type { Node } from "three/webgpu";
import {
    float,
    interleavedGradientNoise,
    screenCoordinate,
    select,
    step,
    uniform
} from "three/tsl";

/**
 * Screen-door (dithered) cross-fade shared by the HLOD GLB and Nanite proxies.
 *
 * UE's dithered LOD transition partitions the pixels between two adjacent
 * levels: the coarse side keeps the pixels whose pattern value is below its
 * coverage, the fine side keeps the exact complement. Opacities that sum to 1
 * therefore cover every pixel exactly once. Unlike alpha blending this keeps
 * the materials opaque (depth write on, no transparent sorting), which is what
 * alpha-tested foliage needs during a level hand-over.
 */
export interface ScreenDoorFade {
    /** Opacity node to assign to `material.opacityNode`. */
    readonly node: Node<"float">;
    /** Updates the per-frame coverage (`0..1`) and the complement flag. */
    set(coverage: number, invert: boolean): void;
}

export function createScreenDoorFade(baseOpacity: number = 1): ScreenDoorFade {
    const coverage = uniform(1);
    const invert = uniform(0);
    // Static per-pixel pattern shared by both sides of a transition.
    const noise = interleavedGradientNoise(screenCoordinate);
    // coarse: keep when noise <= coverage, fine: keep when noise >= 1 - coverage.
    const mask = select(
        invert.greaterThan(0.5),
        step(coverage.oneMinus(), noise),
        step(noise, coverage)
    );
    return {
        node: mask.mul(float(baseOpacity)),
        set(nextCoverage: number, nextInvert: boolean): void {
            coverage.value = Math.min(1, Math.max(0, nextCoverage));
            invert.value = nextInvert ? 1 : 0;
        }
    };
}
