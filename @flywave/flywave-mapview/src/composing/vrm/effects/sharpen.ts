/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other
// effect/node files: fogLight, TemporalAntialiasNode, bloom.)

import { float, Fn, screenUV, uniform, vec2 } from "three/tsl";
import type { TextureNode, UniformNode } from "three/webgpu";

/** Persistent uniform slots of the sharpen stage (see applyUniformParams). */
export interface ISharpenUniforms {
    amount: UniformNode<"float">;
}

export function createSharpenUniforms(): ISharpenUniforms {
    return { amount: uniform(float(0.3)) };
}

/**
 * Unsharp-mask sharpening: add `amount` × (center − 4-tap cross average) back
 * onto the image. Runs at screen resolution after the AA stage; sampling
 * neighbours requires the input as a TEXTURE (pass `convertToTexture(...)`
 * output when the chain does not already end in one).
 */
export const sharpenEffect = (textureNode: TextureNode, uniforms: ISharpenUniforms) =>
    Fn(() => {
        const size = textureNode.size();
        const texel = vec2(1).div(size);
        const uv = screenUV.toConst();
        const center = textureNode.sample(uv);
        const blurred = textureNode
            .sample(uv.add(vec2(texel.x, 0)))
            .add(textureNode.sample(uv.sub(vec2(texel.x, 0))))
            .add(textureNode.sample(uv.add(vec2(0, texel.y))))
            .add(textureNode.sample(uv.sub(vec2(0, texel.y))))
            .mul(0.25);
        return center.add(center.sub(blurred).mul(uniforms.amount));
    })();
