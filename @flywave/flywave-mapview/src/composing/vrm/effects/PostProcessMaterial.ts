/* Copyright (C) 2025 flywave.gl contributors */

import type { Node } from "three/webgpu";
import type { SceneTextures } from "./SceneTextures";

/**
 * Post-process chain location matching UE's translucent-pass position: after
 * the opaque scene colour and opaque-only screen-space effects, before aerial
 * perspective / fog / bloom (`UE Engine/Shaders/Private/BasePassPixelShader.usf:1556-1637`
 * applies fog in-shader to translucent materials, drawn after SSAO
 * `DeferredShadingRenderer.cpp:3357,3409` → `:3582`). UE post-process
 * blendable locations (`Engine/Source/Runtime/Engine/Classes/Engine/BlendableInterface.h:14-84`)
 * have no such slot.
 */
export const PostProcessMaterialLocation = {
    SceneColorBeforeFog: 1
} as const;

export type PostProcessMaterialLocationValue =
    (typeof PostProcessMaterialLocation)[keyof typeof PostProcessMaterialLocation];

export interface PostProcessMaterialInput {
    sceneColor: Node<"vec4">;
    sceneTextures: SceneTextures;
}

/**
 * UE post-process material (`AddPostProcessMaterialPass`,
 * `Engine/Source/Runtime/Renderer/Private/PostProcess/PostProcessing.cpp:3027-3066`).
 * Materials are ordered by location then `BlendablePriority` with a stable sort
 * (`BlendableInterface.h:140-149`, `PostProcessMaterial.cpp:1054-1057`).
 */
export interface PostProcessMaterial {
    readonly location: PostProcessMaterialLocationValue;
    /** UE UMaterial::BlendablePriority; equal priorities keep registration order. */
    readonly priority: number;
    /** Returns the new scene colour; return `input.sceneColor` itself (identity) when inactive. */
    colorNode(input: PostProcessMaterialInput): Node<"vec4">;
    /**
     * UE Material Parameter Collection analog (`MaterialExpressionCollectionParameter`):
     * push live parameter values into the uniforms captured at graph-build time.
     * `ViewRenderManager.render()` calls this once per frame on every registered
     * material, so value changes take effect without rebuilding the post-process
     * graph. Optional for materials with no runtime-tunable parameters.
     */
    updateUniforms?(): void;
}

/** Materials at `location`, sorted by priority with registration order preserved on ties. */
export function getPostProcessMaterialChain(
    materials: readonly PostProcessMaterial[],
    location: PostProcessMaterialLocationValue
): PostProcessMaterial[] {
    const chain: { index: number; material: PostProcessMaterial }[] = [];
    for (let index = 0; index < materials.length; index++) {
        const material = materials[index];
        if (material.location === location) chain.push({ index, material });
    }
    chain.sort((a, b) => a.material.priority - b.material.priority || a.index - b.index);
    return chain.map(entry => entry.material);
}

/**
 * Fold the chain left-to-right into one expression (UE `AddPostProcessMaterialChain`,
 * no extra render target). Each material receives the previous result as its
 * `sceneColor`; `changed` is `node !== sceneColor` by identity.
 */
export function applyPostProcessMaterialChain(
    chain: readonly PostProcessMaterial[],
    sceneColor: Node<"vec4">,
    sceneTextures: SceneTextures
): { node: Node<"vec4">; changed: boolean } {
    const start = sceneColor;
    let node = sceneColor;
    for (const material of chain) {
        node = material.colorNode({ sceneColor: node, sceneTextures });
    }
    return { node, changed: node !== start };
}
