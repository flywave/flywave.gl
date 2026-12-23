/* Copyright (C) 2025 flywave.gl contributors */

// TSL node graphs have intentionally loose type declarations in three r187;
// the same convention is used by FlywaveStandardMaterial and
// TwoSidedFoliageLightingModel. No `any`/`unknown` is introduced here.
// @ts-nocheck

import { FlywaveStandardMaterial } from "@flywave/flywave-materials";
import { interleavedGradientNoise, screenCoordinate, select, step } from "three/tsl";
import { type Node, type Side, Color, DoubleSide } from "three/webgpu";

export interface HlodFoliageMaterialOptions {
    readonly name: string;
    readonly roughness: number;
    readonly specular: number;
    readonly opacity: number;
    readonly side?: Side;
}

/**
 * Shared UE `MSM_TwoSidedFoliage` relighting setup for HLOD card proxies.
 * Extracted from `ImpostorMaterialFactory` so billboard and impostor share the
 * same `FlywaveStandardMaterial` / `TwoSidedFoliageLightingModel` wiring with
 * identical generated WGSL.
 *
 * `foliageSubsurfaceColor` defaults to `Color(1,1,1)` (UE's SpeedTree foliage
 * default); billboard passes the sampled `Subsurface.rgb` node when available.
 */
export function createHlodTwoSidedFoliageMaterial(
    options: HlodFoliageMaterialOptions,
    subsurfaceColor: Color | Node<"vec3"> = new Color(1, 1, 1)
): FlywaveStandardMaterial {
    const material = new FlywaveStandardMaterial({
        foliage: true,
        // TSL `color()` needs a THREE.Color: a plain number array produces
        // `vec3(undefined)` in the two-sided foliage direct() branch under
        // directional lighting, which fails WebGPU pipeline validation and
        // silently skips the main pass draw.
        foliageSubsurfaceColor: new Color(1, 1, 1),
        side: options.side ?? DoubleSide,
        transparent: false,
        roughness: options.roughness,
        metalness: 0
    });
    material.name = options.name;
    material.specular = options.specular;
    material.opacity = options.opacity;
    // A node (Subsurface.rgb texture sample) is accepted by `color()` in TSL;
    // keep the constructor's Color for impostor bit-for-bit parity.
    if (subsurfaceColor !== null) {
        material.foliageSubsurfaceColor = subsurfaceColor;
    }
    return material;
}

/**
 * Shared HLOD screen-door cross-fade (same pattern as `screenDoorFade.ts`).
 *
 * UE `DitheredLODTransition` (`MaterialTemplate.ush:4445-4499`) only dithers
 * when a non-zero `PrimitiveDither.LODFactor` is supplied by a primitive LOD
 * transition; this engine has no such per-primitive factor, so that branch is
 * a no-op here. The level hand-over is driven by this separate screen door.
 */
export function createHlodScreenDoorFadeMask(
    fadeCoverage: Node<"float">,
    fadeInvert: Node<"float">
): Node<"float"> {
    const noise = interleavedGradientNoise(screenCoordinate);
    return select(
        fadeInvert.greaterThan(0.5),
        step(fadeCoverage.oneMinus(), noise),
        step(noise, fadeCoverage)
    );
}
