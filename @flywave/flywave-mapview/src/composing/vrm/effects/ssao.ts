/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other
// effect/node files: fogLight, TemporalAntialiasNode, bloom.)

import SSAONode, { ssao } from "three/examples/jsm/tsl/display/SSAONode.js";

// three ships no .d.ts for its addons; declare the minimal surface we use
// (same convention as CSMShadowNode's augmentation in the atmosphere package).
declare module "three/examples/jsm/tsl/display/SSAONode.js" {
    export class SSAONode {
        constructor(depthNode: Node<float>, normalNode: Node<vec3>, camera: Camera);
        getTextureNode(): PassTextureNode;
        radius: { value: number };
        intensity: { value: number };
        bias: { value: number };
        samples: { value: number };
        blurSharpness: { value: number };
        resolutionScale: number;
        blurEnabled: boolean;
        resolution: { width: number; height: number };
        dispose(): void;
    }
    export function ssao(depthNode: Node<float>, normalNode: Node<vec3>, camera: Camera): SSAONode;
    export default SSAONode;
}

export { SSAONode, ssao };
