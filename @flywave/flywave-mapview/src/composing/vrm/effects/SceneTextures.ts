/* Copyright (C) 2025 flywave.gl contributors */

import { scenePassLoad } from "@flywave/flywave-atmosphere";
import type { Node } from "three/webgpu";

/**
 * Post-process material scene-texture bindings (UE `FSceneTextureUniformParameters`).
 *
 * UE `SceneTexture:SceneDepth` / `SceneTexture:CustomDepth`
 * (`Engine/Shaders/Private/SceneTexturesCommon.ush:130-143`, UV mapping
 * `ViewportUVToSceneTextureUV` in `MaterialTemplate.ush:1325-1337`) look up the
 * value on each pass's own texel grid. `scenePassLoad` does the same texel-exact
 * `textureLoad` against `node.size()`: at equal grids (CustomDepth extent ===
 * SceneDepthZ extent, `SceneTextures.cpp:505-507,545`) this is texel-exact, and
 * it stays correct for any future host location at another resolution.
 */
export interface SceneTextures {
    /** SceneDepthZ of the scene pass. */
    sceneDepth: Node<"float">;
    /** CustomDepth; undefined when the CustomDepth pass was skipped (no bRenderCustomDepth primitives). */
    customDepth?: Node<"float">;
    /** flywave extension: flat-lit object colour from the CustomDepth pass (only when emitted). */
    customDepthColor?: Node<"vec4">;
    /** WebGL backend: scenePassLoad falls back to sampling. */
    webgl: boolean;
}

/** UE `CalcSceneDepth` — scene-pass depth texel covering the current fragment. */
export function sceneDepth(textures: SceneTextures): Node<"float"> {
    return scenePassLoad(textures.sceneDepth, textures.webgl);
}

/**
 * UE `CalcSceneCustomDepth` — CustomDepth texel covering the current fragment,
 * or undefined when no CustomDepth pass was created (`bHasCustomDepthPrimitives` false).
 */
export function sceneCustomDepth(textures: SceneTextures): Node<"float"> | undefined {
    return textures.customDepth != null
        ? scenePassLoad(textures.customDepth, textures.webgl)
        : undefined;
}
