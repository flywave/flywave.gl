/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Test-only helpers for the Virtual Shadow Map page-marking GPU differential tests:
 *   - render a synthetic `depth32float` attachment from a TSL depth field (the production input
 *     is the main-view depth prepass);
 *   - evaluate the same field on the CPU for the twin.
 *
 * The screen-space depth material writes `output.depth` from `screenCoordinate` (pixel + 0.5)
 * with depth testing disabled; a full-screen quad is the only primitive, so every texel of the
 * depth attachment receives the field value. The depth-only render target (`count: 0`) was
 * verified on the local Metal device in the phase-0 probe.
 */

import { screenCoordinate } from "three/tsl";
import {
    type Node,
    DepthTexture,
    FloatType,
    Mesh,
    NodeMaterial,
    OrthographicCamera,
    PlaneGeometry,
    RenderTarget,
    Scene
} from "three/webgpu";

import { type IVirtualShadowMapGpuTestContext, settleGpu } from "./VirtualShadowMapGpuTestUtils";
import { type IMarkingDepthField } from "./VirtualShadowMapMarkingScenario";

/** A rendered depth texture plus its render target (kept alive until `dispose`). */
export interface IRenderedDepthTexture {
    texture: DepthTexture;
    renderTarget: RenderTarget;
    dispose(): void;
}

/**
 * `karma-chai` installs a `should` getter on `Object.prototype`. three's
 * `RenderObject.getMaterialCacheKey` walks the material's prototype chain (including
 * `Object.prototype`) and probes every object-valued property with `.isTexture`; reading
 * `material.should` returns a chai assertion, whose proxy throws `Invalid Chai property:
 * isTexture`. Hide the getter for the duration of the render and restore the exact descriptor
 * afterwards (`Reflect` is used so this is a restore, not an extension of a native prototype).
 */
function withChaiShouldHidden<T>(body: () => T): T {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "should");
    if (descriptor !== undefined) {
        Reflect.deleteProperty(Object.prototype, "should");
    }
    try {
        return body();
    } finally {
        if (descriptor !== undefined) {
            Reflect.defineProperty(Object.prototype, "should", descriptor);
        }
    }
}

/** Renders `field` into a depth32float attachment of `width` x `height`. */
export async function renderDepthTextureFromField(
    context: IVirtualShadowMapGpuTestContext,
    width: number,
    height: number,
    field: IMarkingDepthField
): Promise<IRenderedDepthTexture> {
    if (field.tsl === undefined) {
        throw new Error("The depth-texture test variant needs a TSL depth field");
    }
    const texture = new DepthTexture(width, height, FloatType);
    const renderTarget = new RenderTarget(width, height, {
        count: 0,
        depthBuffer: true,
        depthTexture: texture
    });
    const material = new NodeMaterial();
    material.depthTest = false;
    material.depthWrite = true;
    const coordinate = screenCoordinate as unknown as { x: unknown; y: unknown };
    material.depthNode = field.tsl(coordinate.x, coordinate.y) as Node;
    const geometry = new PlaneGeometry(2, 2);
    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    const camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
    camera.position.set(0, 0, 1);

    const previousTarget = context.renderer.getRenderTarget();
    try {
        withChaiShouldHidden(() => {
            context.renderer.setRenderTarget(renderTarget);
            context.renderer.render(scene, camera);
        });
    } finally {
        context.renderer.setRenderTarget(previousTarget);
    }
    await settleGpu(context);

    return {
        texture,
        renderTarget,
        dispose: () => {
            texture.dispose();
            renderTarget.dispose();
            geometry.dispose();
            material.dispose();
        }
    };
}

/** Device-Z values produced by a depth field for every pixel (the twin's input). */
export function evaluateDepthField(
    field: IMarkingDepthField,
    width: number,
    height: number
): Float32Array {
    const depth = new Float32Array(width * height);
    for (let y = 0; y < height; ++y) {
        for (let x = 0; x < width; ++x) {
            depth[y * width + x] = field.evaluate(x + 0.5, y + 0.5);
        }
    }
    return depth;
}
