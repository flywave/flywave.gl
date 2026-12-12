/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { float } from "three/tsl";
import {
    Mesh,
    MeshStandardNodeMaterial,
    PerspectiveCamera,
    PlaneGeometry,
    Scene,
    WebGPURenderer
} from "three/webgpu";

import { createScreenDoorFade } from "../src/hlod/screenDoorFade";

/**
 * The HLOD cross-fade is a screen-door mask, not alpha blending: the mask
 * multiplies the opaque material's alpha and an alpha test discards it, so the
 * material stays in the opaque queue (no transparent sorting, no ghosting).
 *
 * The fragment shader is compiled offline (three's node builder only needs a
 * stub canvas; no GPU device) so the regression is caught without a browser.
 */
function compileDitherShader(coverage: number, invert: boolean): string {
    const material = new MeshStandardNodeMaterial();
    const fade = createScreenDoorFade(1);
    fade.set(coverage, invert);
    material.opacityNode = fade.node;
    material.alphaTestNode = float(1e-4);

    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    } as unknown as HTMLCanvasElement;
    const renderer = new WebGPURenderer({ canvas });
    renderer.hasFeature = () => false;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };

    const scene = new Scene();
    const camera = new PerspectiveCamera();
    const mesh = new Mesh(new PlaneGeometry(), material);
    scene.add(mesh);
    mesh.updateMatrixWorld();
    camera.updateMatrixWorld();

    // three r187 keeps these on the WebGPU backend but no longer declares them
    // on the abstract Backend type; this test only needs the node builder.
    interface StubNodeBuilder {
        context: Record<string, unknown>;
        build(): void;
        fragmentShader: string;
    }
    const backend = renderer.backend as unknown as {
        createNodeBuilder(object: Mesh, renderer: WebGPURenderer): StubNodeBuilder;
        device: unknown;
    };
    const builder = backend.createNodeBuilder(mesh, renderer);
    Object.assign(builder, { scene, material, camera, object: mesh });
    builder.context.material = material;
    builder.context.device = backend.device;
    builder.context.renderer = renderer;
    builder.build();
    return builder.fragmentShader;
}

describe("HlodScreenDoorFade", () => {
    it("compiles to an alpha-test discard", () => {
        const shader = compileDitherShader(0.5, false);
        expect(shader).to.contain("discard");
    });

    it("uses the interleaved gradient noise pattern", () => {
        const shader = compileDitherShader(0.5, false);
        // interleavedGradientNoise: fract(52.9829189 * fract(dot(...)))
        expect(shader).to.contain("52.9829189");
    });

    it("bakes both complementary masks behind the invert uniform", () => {
        const shader = compileDitherShader(0.5, false);
        // coarse: step( noise, coverage ); fine: step( 1 - coverage, noise ).
        expect(shader).to.match(/step\( nodeConst0, [^)]+ \)/);
        expect(shader).to.match(/step\( \( 1\.0 - [^)]+ \), nodeConst0 \)/);
        expect(shader).to.contain("> 0.5");
    });

    it("keeps the material opaque after the coverage test", () => {
        const shader = compileDitherShader(0.5, false);
        expect(shader).to.contain("DiffuseColor.w = 1.0;");
    });
});
