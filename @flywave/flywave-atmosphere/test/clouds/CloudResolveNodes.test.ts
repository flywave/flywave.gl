/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { float, mrt, texture } from "three/tsl";
import {
    Mesh,
    NodeMaterial,
    PerspectiveCamera,
    PlaneGeometry,
    RenderTarget,
    Scene,
    WebGPURenderer
} from "three/webgpu";

import { createCloudResolveNodes } from "../../src/atmosphere/CloudRenderNode";

/**
 * The temporal resolve fills two attachments (colour, shadow length) from the
 * same reprojected history. Its fragment shader is compiled here offline — no
 * GPU device: three's node builder only needs a stub canvas and two registry
 * stubs — and the texture reads are counted per texture.
 *
 * Regression guard: the pass used to be two closures, so the 9-read
 * closest-fragment search ran twice and the colour closure also resolved the
 * shadow length into a variable it never returned (48 reads per pixel where 29
 * suffice).
 *
 * three names texture uniforms `nodeUniformN`, so the reads are attributed by
 * texture, not by name, and compared as a multiset:
 *
 *   fetched (textureLoad)   9 + 9 + 9  velocity (centre + 8 neighbours),
 *                                      low-res colour (current + 8 variance),
 *                                      low-res shadow length (current + 8 variance)
 *   sampled (textureSample) 1 + 1      history colour, history shadow length
 */

/** The `isCurrentPixel` predicate is made recognisable: `( 7.0 > 1.0 )`. */
const CURRENT_PIXEL_MARKER = /7\.0 > 1\.0/g;

function compileResolveShader(block: number): string {
    const lowRes = new RenderTarget(8, 8, { count: 3 });
    const history = new RenderTarget(8, 8, { count: 2 });
    // The pass renders into an MRT whose attachment names select the outputs.
    const target = new RenderTarget(8, 8, { count: 2 });
    target.textures[0].name = "color";
    target.textures[1].name = "shadowLength";

    const outputs = createCloudResolveNodes(
        {
            lowResNode: texture(lowRes.textures[0]),
            velocityLowResNode: texture(lowRes.textures[1]),
            shadowLengthLowResNode: texture(lowRes.textures[2]),
            historyNode: texture(history.textures[0]),
            historyShadowLengthNode: texture(history.textures[1])
        },
        () => float(7).greaterThan(1),
        block
    );

    const material = new NodeMaterial();
    material.fragmentNode = mrt(outputs);

    // Offline build: see the test description.
    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    };
    const renderer = new WebGPURenderer({ canvas });
    renderer.hasFeature = () => false;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };
    (renderer as unknown as { _renderTarget: RenderTarget })._renderTarget = target;

    const scene = new Scene();
    const camera = new PerspectiveCamera();
    const mesh = new Mesh(new PlaneGeometry(), material);
    scene.add(mesh);
    mesh.updateMatrixWorld();
    camera.updateMatrixWorld();

    const builder = renderer.backend.createNodeBuilder(mesh, renderer);
    Object.assign(builder, { scene, material, camera, object: mesh });
    builder.context.material = material;
    builder.context.device = renderer.backend.device;
    builder.context.renderer = renderer;
    builder.build();
    return builder.fragmentShader;
}

/** Read counts per texture uniform, ascending: `{ loads: [9, 9, 9], samples: [1, 1] }`. */
function readsPerTexture(wgsl: string): { loads: number[]; samples: number[] } {
    const tally = (pattern: RegExp): number[] => {
        const counts = new Map<string, number>();
        for (const match of wgsl.matchAll(pattern)) {
            counts.set(match[1], (counts.get(match[1]) || 0) + 1);
        }
        return [...counts.values()].sort((a, b) => a - b);
    };
    return {
        loads: tally(/textureLoad\( *(nodeUniform\d+),/g),
        samples: tally(/textureSample\( *(nodeUniform\d+),/g)
    };
}

describe("cloud temporal resolve shader", () => {
    // Every block size the upscale supports (1 = no temporal upscale), so that a
    // gate written against the wrong threshold is caught for some size.
    for (const block of [8, 4, 2, 1]) {
        describe(`block ${block}`, () => {
            let wgsl: string;
            let reads: { loads: number[]; samples: number[] };

            before(function () {
                wgsl = compileResolveShader(block);
                reads = readsPerTexture(wgsl);
            });

            it("fetches exactly three textures, 9 reads each", function () {
                // A second closest-fragment search would make one of them 18;
                // a shadow-length resolve inside the colour path would too.
                expect(reads.loads).to.deep.equal([9, 9, 9]);
            });

            it("samples each history buffer once", function () {
                expect(reads.samples).to.deep.equal([1, 1]);
            });

            it("does 29 texture reads per pixel in total (was 48)", function () {
                const total = [...reads.loads, ...reads.samples].reduce((sum, n) => sum + n, 0);
                expect(total).to.equal(29);
            });

            it("writes both attachments", function () {
                expect(wgsl).to.include("@location( 0 )");
                expect(wgsl).to.include("@location( 1 )");
            });

            it(
                block > 1
                    ? "takes the history only on the block's non-current pixels"
                    : "blends the history on every pixel (no current-pixel gate)",
                function () {
                    const gates = (wgsl.match(CURRENT_PIXEL_MARKER) || []).length;
                    expect(gates).to.equal(block > 1 ? 1 : 0);
                }
            );

            it(
                block > 1
                    ? "keeps the clipped history as it is (no temporal blend)"
                    : "blends both attachments toward the current sample with the temporal weight",
                function () {
                    // Reference cloudsResolve.frag: `temporalUpscale` outputs the
                    // clipped history unchanged on the block's non-current pixels
                    // (0 blends); only the full-resolution `temporalAntialiasing`
                    // path mixes with `temporalAlpha` (once per attachment). A
                    // blend on the block path folds part of the block's ONE
                    // current texel — sampled up to a block diagonal away from
                    // the pixel it lands in — into the other pixels every frame.
                    const blends = (wgsl.match(/, 0\.1 \)/g) || []).length;
                    expect(blends).to.equal(block > 1 ? 0 : 2);
                }
            );
        });
    }
});
