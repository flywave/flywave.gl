// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

// TSL transformations use operator chaining and FnLayout patterns
// not fully supported by @types/three@0.184.

import {
    cameraFar as cameraFarTSL,
    cameraNear as cameraNearTSL,
    cos,
    int,
    logarithmicDepthToViewZ,
    orthographicDepthToViewZ,
    perspectiveDepthToViewZ,
    PI,
    PI2,
    ivec2,
    sin,
    sub,
    vec2,
    vec3,
    vec4,
    viewportUV,
    viewZToLogarithmicDepth,
    viewZToPerspectiveDepth
} from "three/tsl";
import type { Camera } from "three/webgpu";

import { cameraFar, cameraNear } from "./accessors";
import { FnLayout } from "./FnLayout";
import { FnVar } from "./FnVar";

/**
 * Reads a scene-pass texture at the texel that covers the current fragment —
 * for consumers that may render at a DIFFERENT resolution than the pass (a
 * temporal upscaler resolves a reduced-resolution scene pass into a
 * full-resolution frame).
 *
 * `node.load(screenCoordinate)` is right only while the consumer's render
 * target has the pass's own size: it hands the consumer's PIXEL coordinate to
 * the pass texture. With a smaller pass that reads the wrong texel wherever
 * the sizes differ, and reads out of bounds — WebGPU yields 0 there, the
 * reversed-depth "sky" value — past the pass's last column/row, which swaps
 * that whole part of the frame to the sky branch (a hard-edged rectangle of
 * bare atmosphere over the terrain, seen as soon as the scene pass renders
 * below display resolution).
 *
 * Both backends resolve the same nearest texel,
 * `floor(pixel * passSize / consumerSize)`. At equal sizes that is exactly
 * the pixel's own texel, so 1:1 behaviour is unchanged.
 *
 * The texel is derived from `viewportUV * passSize`, NOT from
 * `screenCoordinate * passSize / screenSize`: measured 2026-12-13, the
 * `screenSize` form produced garbage texels inside the aerial node's
 * fullscreen pass (an out-of-range `textureLoad` coordinate reads garbage
 * depth; the surface branch then shaded a phantom surface — a deformed
 * "second atmosphere" at globe view) while being mathematically identical to
 * `node.load(screenCoordinate)` at 1:1, which did not.
 *
 * @param node - The scene-pass texture node (e.g. the pass depth)
 * @param webgl - true on the WebGL backend, where `.load()` reads all zeros
 * @returns The texel covering the current fragment
 */
export const scenePassLoad = (node, webgl = false) => {
    // `node.size()` is a GPU-side textureSize() query: a vec2<u32>. Do the
    // arithmetic in f32 and cast the texel explicitly for textureLoad.
    const passSize = vec2(node.size());
    const texel = viewportUV.mul(passSize).floor().clamp(vec2(0), passSize.sub(1));
    return webgl
        ? node.sample(texel.add(0.5).div(passSize))
        : node.load(ivec2(texel));
};

export const depthToViewZ = FnVar((depth, camera, near?, far?) => builder => {
    near ??= cameraNear(camera);
    far ??= cameraFar(camera);
    const perspective = camera?.isPerspectiveCamera === true;
    const logarithmic = builder.renderer.logarithmicDepthBuffer;
    return logarithmic
        ? logarithmicDepthToViewZ(depth, near, far)
        : perspective
        ? perspectiveDepthToViewZ(depth, near, far)
        : orthographicDepthToViewZ(depth, near, far);
});

export const logarithmicToPerspectiveDepth = (depth, near = cameraNearTSL, far = cameraFarTSL) => {
    const viewZ = logarithmicDepthToViewZ(depth, near, far);
    return viewZToPerspectiveDepth(viewZ, near, far);
};

export const perspectiveToLogarithmicDepth = (depth, near = cameraNearTSL, far = cameraFarTSL) => {
    const viewZ = perspectiveDepthToViewZ(depth, near, far);
    return viewZToLogarithmicDepth(viewZ, near, far);
};

export const screenToPositionView = (
    uv,
    depth,
    viewZ,
    projectionMatrix,
    inverseProjectionMatrix
) => {
    const scale = projectionMatrix.element(int(2)).element(int(3));
    const offset = projectionMatrix.element(int(3)).element(int(3));
    const clip = vec4(vec3(uv.flipY(), depth).mul(2).sub(1), 1);
    const ndc = clip.mul(viewZ.mul(scale).add(offset));
    return inverseProjectionMatrix.mul(ndc).xyz;
};

export const equirectToDirectionWorld = FnLayout({
    name: "equirectToDirectionWorld",
    type: "vec3",
    inputs: [{ name: "uv", type: "vec2" }]
})(([uv]) => {
    const lambda = sub(0.5, uv.x).mul(PI2);
    const phi = sub(uv.y, 0.5).mul(PI);
    const cosPhi = cos(phi);
    return vec3(cosPhi.mul(cos(lambda)), sin(phi), cosPhi.mul(sin(lambda)));
});
