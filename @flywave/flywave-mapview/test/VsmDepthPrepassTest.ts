/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Tests for the VSM main-view depth pre-pass (T2a).
 *
 * Coverage:
 *   1. pre-pass on/off leaves the main scene-pass output bit-identical, and all
 *      renderer/scene state the pass mutates is restored;
 *   2. pre-pass depth equals the main pass depth for opaque/displaced/alpha-tested
 *      geometry;
 *   3. the two under-marked-page counterexamples: a single-sided wall seen from
 *      inside (backface must stay culled) and alpha-tested card holes (ground depth
 *      must pass through);
 *   4. exception safety: a throwing object render callback still restores state;
 *   5. tier "previous": valid at rest, invalid after resize / graph rebuild / MSAA;
 *   6. no deferred/extra frame is scheduled by the pre-pass, and GPU validation
 *      stays clean (with a self-check that the error channel works).
 *
 * The suite skips without a WebGPU adapter (default `--disable-gpu` karma stays green).
 */

import { assert } from "chai";
import { color, pass, positionLocal, sin, vec3 } from "three/tsl";
import {
    type PerspectiveCamera,
    type Renderer,
    type Texture,
    ACESFilmicToneMapping,
    BoxGeometry,
    Color,
    DataTexture,
    DoubleSide,
    FrontSide,
    Mesh,
    MeshBasicNodeMaterial,
    MeshStandardNodeMaterial,
    NearestFilter,
    PlaneGeometry,
    RenderPipeline,
    Scene
} from "three/webgpu";

import type { IVsmScenePass } from "../src/composing/vsm/VsmDepthPrepass";
import { VsmDepthPrepass } from "../src/composing/vsm/VsmDepthPrepass";
import { createDepthPrePassMesh } from "../src/DepthPrePass";
import {
    type IVsmTestContext,
    createPerspectiveCamera,
    createVsmDepthTestContext,
    disposeVsmDepthTestContext,
    readTextureChannelR,
    waitForGpu
} from "./VsmDepthPrepassTestUtils";

interface IFrameHost {
    scene: Scene;
    camera: PerspectiveCamera;
    passNode: ReturnType<typeof pass>;
    pipeline: RenderPipeline;
    prepass: VsmDepthPrepass;
}

function makeHost(renderer: Renderer): IFrameHost {
    const scene = new Scene();
    const camera = createPerspectiveCamera();
    const passNode = pass(scene, camera, { samples: 0 });
    const pipeline = new RenderPipeline(renderer);
    pipeline.outputNode = passNode;
    const prepass = new VsmDepthPrepass(renderer);
    return { scene, camera, passNode, pipeline, prepass };
}

function disposeHost(host: IFrameHost): void {
    host.prepass.dispose();
    host.pipeline.dispose();
    host.passNode.renderTarget.dispose();
}

function basicMaterial(hex: number): MeshBasicNodeMaterial {
    const material = new MeshBasicNodeMaterial();
    material.colorNode = color(hex);
    return material;
}

function addBox(scene: Scene, size = 2): Mesh {
    const mesh = new Mesh(new BoxGeometry(size, size, size), basicMaterial(0x8899aa));
    scene.add(mesh);
    return mesh;
}

function mainPassDepthTexture(host: IFrameHost): Texture {
    const texture = host.passNode.getTextureNode("depth").value;
    assert.isNotNull(texture);
    return texture as Texture;
}

function hostSize(host: IFrameHost): { width: number; height: number } {
    return { width: host.passNode.renderTarget.width, height: host.passNode.renderTarget.height };
}

function renderFrame(host: IFrameHost): void {
    host.prepass.renderFrame(host.scene, host.camera, host.pipeline, host.passNode);
    host.pipeline.render();
}

async function readDepth(
    ctx: IVsmTestContext,
    texture: Texture,
    width: number,
    height: number
): Promise<Float32Array> {
    const pixels = await readTextureChannelR(ctx.renderer, texture, width, height);
    await waitForGpu(ctx.device);
    // The exporter writes RGBA; depth is in R. Stripping the other channels keeps
    // min/max assertions from picking up the constant alpha = 1.
    const depth = new Float32Array(pixels.length / 4);
    for (let i = 0; i < depth.length; i++) depth[i] = pixels[i * 4];
    return depth;
}

async function readColor(
    ctx: IVsmTestContext,
    texture: Texture,
    width: number,
    height: number
): Promise<Float32Array> {
    const pixels = await readTextureChannelR(ctx.renderer, texture, width, height);
    await waitForGpu(ctx.device);
    return pixels;
}

function countNonZero(values: Float32Array): number {
    let count = 0;
    for (const value of values) {
        if (value !== 0) count++;
    }
    return count;
}

function assertSameDepth(
    actual: Float32Array,
    expected: Float32Array,
    label: string,
    tolerance = 1e-6
): void {
    assert.strictEqual(actual.length, expected.length, `${label}: length`);
    let mismatches = 0;
    let maxDelta = 0;
    for (let i = 0; i < actual.length; i++) {
        const delta = Math.abs(actual[i] - expected[i]);
        maxDelta = Math.max(maxDelta, delta);
        if (delta > tolerance) mismatches++;
    }
    assert.strictEqual(mismatches, 0, `${label}: ${mismatches} mismatches (max ${maxDelta})`);
}

interface IInvalidTextureDevice {
    createTexture(descriptor: Record<string, unknown>): { destroy(): void };
}

describe("VsmDepthPrepass", function () {
    this.timeout(300000);

    let context: IVsmTestContext | null = null;

    before(async function () {
        this.timeout(180000);
        context = await createVsmDepthTestContext(96, 96);
        if (context === null) this.skip();
    });

    after(() => {
        disposeVsmDepthTestContext(context);
        context = null;
    });

    it("self-checks the GPU error channel", async () => {
        const ctx = context!;
        ctx.errors.clear();
        const device = ctx.device as unknown as IInvalidTextureDevice;
        // A texture with no usage flags is invalid: the device must surface it.
        device.createTexture({
            size: { width: 1, height: 1, depthOrArrayLayers: 1 },
            format: "rgba8unorm",
            usage: 0
        });
        // Force the device to process the pending validation: uncaptured-error events
        // are delivered on the device timeline, not synchronously with the call.
        ctx.renderer.setRenderTarget(null);
        ctx.renderer.clear(true, true, false);
        await waitForGpu(ctx.device);
        for (let attempt = 0; attempt < 40 && ctx.errors.errors.length === 0; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.isAbove(ctx.errors.errors.length, 0, "uncapturederror channel is dead");
        // Let any duplicate/late events for the same error drain before clearing.
        await new Promise(resolve => setTimeout(resolve, 150));
        ctx.errors.clear();
    });

    it("keeps the main pass output identical and restores all state", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            addBox(host.scene);

            // Baseline frame (no pre-pass).
            host.pipeline.render();
            await waitForGpu(ctx.device);
            const size = hostSize(host);
            const before = await readColor(
                ctx,
                host.passNode.renderTarget.texture,
                size.width,
                size.height
            );

            const background = new Color(0.1, 0.2, 0.3);
            host.scene.background = background;
            const backgroundNode = color(0x000000);
            const sceneWithBackground = host.scene as Scene & { backgroundNode?: unknown };
            sceneWithBackground.backgroundNode = backgroundNode;

            const renderer = ctx.renderer;
            const previousTarget = renderer.getRenderTarget();
            const previousClearDepth = renderer.getClearDepth();
            const previousAutoClear = renderer.autoClear;
            const previousAutoClearColor = renderer.autoClearColor;
            const previousAutoClearDepth = renderer.autoClearDepth;
            const previousAutoClearStencil = renderer.autoClearStencil;
            const previousRenderObjectFunction = renderer.getRenderObjectFunction();
            const previousMrt = renderer.getMRT();
            const previousOverrideMaterial = host.scene.overrideMaterial;

            renderFrame(host);
            await waitForGpu(ctx.device);

            assert.strictEqual(renderer.getRenderTarget(), previousTarget);
            assert.strictEqual(renderer.getClearDepth(), previousClearDepth);
            assert.strictEqual(renderer.autoClear, previousAutoClear);
            assert.strictEqual(renderer.autoClearColor, previousAutoClearColor);
            assert.strictEqual(renderer.autoClearDepth, previousAutoClearDepth);
            assert.strictEqual(renderer.autoClearStencil, previousAutoClearStencil);
            assert.strictEqual(renderer.getRenderObjectFunction(), previousRenderObjectFunction);
            assert.strictEqual(renderer.getMRT(), previousMrt);
            assert.strictEqual(host.scene.overrideMaterial, previousOverrideMaterial);
            assert.strictEqual(host.scene.background, background);
            assert.strictEqual(sceneWithBackground.backgroundNode, backgroundNode);

            const after = await readColor(
                ctx,
                host.passNode.renderTarget.texture,
                size.width,
                size.height
            );
            assert.strictEqual(after.length, before.length);
            for (let i = 0; i < after.length; i++) {
                if (after[i] !== before[i]) {
                    assert.fail(
                        `main pass output changed at pixel ${i}: ${before[i]} -> ${after[i]}`
                    );
                }
            }

            const source = host.prepass.depthSource;
            assert.isTrue(source.valid);
            assert.isTrue(source.isCurrentFrame);
            assert.strictEqual(source.tier, "prepass");
            assert.strictEqual(source.width, size.width);
            assert.strictEqual(source.height, size.height);

            await new Promise(resolve => setTimeout(resolve, 30));
            ctx.errors.assertNone("pre-pass parity");
        } finally {
            disposeHost(host);
        }
    });

    it("produces the same depth as the main pass for opaque geometry", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            addBox(host.scene);
            const ground = new Mesh(new PlaneGeometry(30, 30), basicMaterial(0x335533));
            ground.position.z = -1;
            host.scene.add(ground);

            renderFrame(host);
            renderFrame(host);
            await waitForGpu(ctx.device);

            const size = hostSize(host);
            const prepassDepth = await readDepth(
                ctx,
                host.prepass.depthSource.texture!,
                size.width,
                size.height
            );
            const mainDepth = await readDepth(
                ctx,
                mainPassDepthTexture(host),
                size.width,
                size.height
            );
            assertSameDepth(prepassDepth, mainDepth, "opaque depth");

            const max = Math.max(...prepassDepth);
            assert.isAbove(max, 0, "scene should have written geometry depth");
            await new Promise(resolve => setTimeout(resolve, 20));
            ctx.errors.assertNone("opaque depth");
        } finally {
            disposeHost(host);
        }
    });

    it("copies positionNode vertex displacement into the depth material", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            const material = basicMaterial(0x99aa66);
            material.positionNode = positionLocal.add(
                vec3(0, sin(positionLocal.x.mul(2.5)).mul(0.4), 0)
            );
            const plane = new Mesh(new PlaneGeometry(8, 8, 16, 16), material);
            host.scene.add(plane);

            renderFrame(host);
            renderFrame(host);
            await waitForGpu(ctx.device);

            const size = hostSize(host);
            const prepassDepth = await readDepth(
                ctx,
                host.prepass.depthSource.texture!,
                size.width,
                size.height
            );
            const mainDepth = await readDepth(
                ctx,
                mainPassDepthTexture(host),
                size.width,
                size.height
            );
            assertSameDepth(prepassDepth, mainDepth, "displaced depth");
            await new Promise(resolve => setTimeout(resolve, 20));
            ctx.errors.assertNone("displaced depth");
        } finally {
            disposeHost(host);
        }
    });

    it("runs after earlier pipeline callbacks (TAA jitter alignment)", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            addBox(host.scene);
            renderFrame(host);
            await waitForGpu(ctx.device);

            const internals = host.pipeline as unknown as {
                _contextData?: { onBeforePipelineCallbacks?: Array<() => void> };
            };
            const callbacks = internals._contextData!.onBeforePipelineCallbacks!;
            let jitterApplied = false;
            const jitterCallback = (): void => {
                jitterApplied = true;
                host.camera.setViewOffset(96, 96, 1.5, 0.5, 96, 96);
            };
            callbacks.push(jitterCallback);

            try {
                const unjittered = host.camera.projectionMatrix.clone();
                // Let the renderer's frame counter advance so PassNode.updateBefore is
                // not gated by the same frameId as the previous render.
                await new Promise<void>(resolve =>
                    requestAnimationFrame(() => {
                        resolve();
                    })
                );
                renderFrame(host);
                await waitForGpu(ctx.device);

                assert.isTrue(jitterApplied, "fake TAA-style callback did not run");
                const source = host.prepass.depthSource;
                assert.isTrue(source.valid);
                assert.notStrictEqual(
                    source.view.projectionMatrix.elements[8],
                    unjittered.elements[8],
                    "pre-pass must observe the earlier callback's view offset"
                );

                const size = hostSize(host);
                const prepassDepth = await readDepth(ctx, source.texture!, size.width, size.height);
                const mainDepth = await readDepth(
                    ctx,
                    mainPassDepthTexture(host),
                    size.width,
                    size.height
                );
                assertSameDepth(prepassDepth, mainDepth, "jittered depth");
            } finally {
                const index = callbacks.indexOf(jitterCallback);
                if (index !== -1) callbacks.splice(index, 1);
                host.camera.clearViewOffset();
                host.camera.updateProjectionMatrix();
            }
            await new Promise(resolve => setTimeout(resolve, 20));
            ctx.errors.assertNone("TAA jitter alignment");
        } finally {
            disposeHost(host);
        }
    });

    it("keeps backface culling for a single-sided wall seen from inside", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            const wallMaterial = basicMaterial(0xaa4444);
            wallMaterial.side = FrontSide;
            const wall = new Mesh(new PlaneGeometry(20, 20), wallMaterial);
            wall.rotation.y = Math.PI; // front face points away from the camera
            host.scene.add(wall);

            renderFrame(host);
            renderFrame(host);
            await waitForGpu(ctx.device);

            const size = hostSize(host);
            const culledDepth = await readDepth(
                ctx,
                host.prepass.depthSource.texture!,
                size.width,
                size.height
            );
            const mainDepth = await readDepth(
                ctx,
                mainPassDepthTexture(host),
                size.width,
                size.height
            );
            assert.strictEqual(Math.max(...culledDepth), 0, "backface leaked into the pre-pass");
            assert.strictEqual(Math.max(...mainDepth), 0, "main pass should cull the backface");

            // Discrimination check: a DoubleSide material WOULD write the wall.
            wallMaterial.side = DoubleSide;
            renderFrame(host);
            await waitForGpu(ctx.device);
            const doubleSidedDepth = await readDepth(
                ctx,
                host.prepass.depthSource.texture!,
                size.width,
                size.height
            );
            assert.isAbove(
                Math.max(...doubleSidedDepth),
                0,
                "DoubleSide control should write wall depth"
            );
            await new Promise(resolve => setTimeout(resolve, 20));
            ctx.errors.assertNone("single-sided wall");
        } finally {
            disposeHost(host);
        }
    });

    it("lets ground depth through alpha-tested card holes", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            const ground = new Mesh(new PlaneGeometry(30, 30), basicMaterial(0x335533));
            host.scene.add(ground);

            const texels = new Uint8Array(4 * 4 * 4);
            for (let y = 0; y < 4; y++) {
                for (let x = 0; x < 4; x++) {
                    const offset = (y * 4 + x) * 4;
                    const opaque = (x + y) % 2 === 0;
                    texels[offset] = 255;
                    texels[offset + 1] = 255;
                    texels[offset + 2] = 255;
                    texels[offset + 3] = opaque ? 255 : 0;
                }
            }
            const alphaTexture = new DataTexture(texels, 4, 4);
            alphaTexture.magFilter = NearestFilter;
            alphaTexture.minFilter = NearestFilter;
            alphaTexture.needsUpdate = true;

            const cardMaterial = new MeshBasicNodeMaterial();
            (cardMaterial as MeshBasicNodeMaterial & { map?: Texture | null }).map = alphaTexture;
            cardMaterial.alphaTest = 0.5;
            cardMaterial.side = DoubleSide;
            const card = new Mesh(new PlaneGeometry(8, 8), cardMaterial);
            card.position.z = 2;
            host.scene.add(card);

            renderFrame(host);
            renderFrame(host);
            await waitForGpu(ctx.device);

            const size = hostSize(host);
            const prepassDepth = await readDepth(
                ctx,
                host.prepass.depthSource.texture!,
                size.width,
                size.height
            );
            const mainDepth = await readDepth(
                ctx,
                mainPassDepthTexture(host),
                size.width,
                size.height
            );
            assertSameDepth(prepassDepth, mainDepth, "alpha-tested depth");

            let min = Number.POSITIVE_INFINITY;
            let max = Number.NEGATIVE_INFINITY;
            for (const value of prepassDepth) {
                min = Math.min(min, value);
                max = Math.max(max, value);
            }
            assert.isAbove(min, 0, "ground must cover the view behind the holes");
            assert.isAbove(max - min, 0.001, "card and ground depths must differ");
            await new Promise(resolve => setTimeout(resolve, 20));
            ctx.errors.assertNone("alpha-tested card");
        } finally {
            disposeHost(host);
        }
    });

    it("includes the real translucent-building depth-proxy mesh", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            // The engine's depth proxy is created by the real helper from a
            // translucent extruded-building material: the original color mesh gets
            // depthWrite=false, the proxy is `transparent = true, depthWrite = true`
            // (DepthPrePass.createDepthPrePassMaterial).
            const colorMaterial = new MeshStandardNodeMaterial();
            colorMaterial.colorNode = color(0xcc9966);
            colorMaterial.transparent = true;
            colorMaterial.opacity = 0.5;
            const colorMesh = new Mesh(new BoxGeometry(3, 3, 3), colorMaterial);
            host.scene.add(colorMesh);
            const depthMesh = createDepthPrePassMesh(colorMesh);
            host.scene.add(depthMesh);

            assert.strictEqual(colorMaterial.depthWrite, false);
            assert.strictEqual((depthMesh.material as MeshStandardNodeMaterial).transparent, true);
            assert.strictEqual((depthMesh.material as MeshStandardNodeMaterial).depthWrite, true);

            renderFrame(host);
            renderFrame(host);
            await waitForGpu(ctx.device);

            const size = hostSize(host);
            const prepassDepth = await readDepth(
                ctx,
                host.prepass.depthSource.texture!,
                size.width,
                size.height
            );
            const mainDepth = await readDepth(
                ctx,
                mainPassDepthTexture(host),
                size.width,
                size.height
            );
            assertSameDepth(prepassDepth, mainDepth, "depth-proxy mesh depth");
            assert.isAbove(
                countNonZero(prepassDepth),
                0,
                "depth-proxy mesh must contribute non-zero pre-pass depth"
            );
            await new Promise(resolve => setTimeout(resolve, 20));
            ctx.errors.assertNone("translucent depth proxy");
        } finally {
            disposeHost(host);
        }
    });

    it("includes ordinary transparent materials that write depth", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            const ground = new Mesh(new PlaneGeometry(20, 20), basicMaterial(0x335533));
            ground.position.z = -2;
            host.scene.add(ground);

            const glassMaterial = new MeshBasicNodeMaterial();
            glassMaterial.colorNode = color(0x8899ff);
            glassMaterial.transparent = true;
            glassMaterial.opacity = 0.5;
            glassMaterial.depthWrite = true;
            const glass = new Mesh(new PlaneGeometry(8, 8), glassMaterial);
            glass.position.z = 2;
            host.scene.add(glass);

            renderFrame(host);
            renderFrame(host);
            await waitForGpu(ctx.device);

            const size = hostSize(host);
            const prepassDepth = await readDepth(
                ctx,
                host.prepass.depthSource.texture!,
                size.width,
                size.height
            );
            const mainDepth = await readDepth(
                ctx,
                mainPassDepthTexture(host),
                size.width,
                size.height
            );
            assertSameDepth(prepassDepth, mainDepth, "transparent depth writer");
            assert.isAbove(countNonZero(prepassDepth), 0);
            await new Promise(resolve => setTimeout(resolve, 20));
            ctx.errors.assertNone("transparent depth writer");
        } finally {
            disposeHost(host);
        }
    });

    it("honors depthTest = false on a depth-writing material", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            const nearMaterial = basicMaterial(0xaa3333);
            nearMaterial.depthTest = false;
            nearMaterial.depthWrite = true;
            const near = new Mesh(new PlaneGeometry(4, 4), nearMaterial);
            near.position.z = 2;
            near.renderOrder = 0;
            host.scene.add(near);

            const farMaterial = basicMaterial(0x3333aa);
            farMaterial.depthTest = false;
            farMaterial.depthWrite = true;
            const far = new Mesh(new PlaneGeometry(10, 10), farMaterial);
            far.position.z = -2;
            far.renderOrder = 1;
            host.scene.add(far);

            renderFrame(host);
            renderFrame(host);
            await waitForGpu(ctx.device);

            const size = hostSize(host);
            const prepassDepth = await readDepth(
                ctx,
                host.prepass.depthSource.texture!,
                size.width,
                size.height
            );
            const mainDepth = await readDepth(
                ctx,
                mainPassDepthTexture(host),
                size.width,
                size.height
            );
            assertSameDepth(prepassDepth, mainDepth, "depthTest=false depth");
            assert.isAbove(countNonZero(prepassDepth), 0);
            await new Promise(resolve => setTimeout(resolve, 20));
            ctx.errors.assertNone("depthTest=false");
        } finally {
            disposeHost(host);
        }
    });

    it("keeps skipping materials that do not write depth", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            const ground = new Mesh(new PlaneGeometry(20, 20), basicMaterial(0x335533));
            host.scene.add(ground);

            const noDepthMaterial = basicMaterial(0xaa33aa);
            noDepthMaterial.depthWrite = false;
            const noDepth = new Mesh(new PlaneGeometry(8, 8), noDepthMaterial);
            noDepth.position.z = 2;
            host.scene.add(noDepth);

            renderFrame(host);
            renderFrame(host);
            await waitForGpu(ctx.device);

            const size = hostSize(host);
            const prepassDepth = await readDepth(
                ctx,
                host.prepass.depthSource.texture!,
                size.width,
                size.height
            );
            const mainDepth = await readDepth(
                ctx,
                mainPassDepthTexture(host),
                size.width,
                size.height
            );
            assertSameDepth(prepassDepth, mainDepth, "depthWrite=false skip");
            assert.isAbove(countNonZero(prepassDepth), 0, "ground depth must remain");
            await new Promise(resolve => setTimeout(resolve, 20));
            ctx.errors.assertNone("depthWrite=false skip");
        } finally {
            disposeHost(host);
        }
    });

    it("leaves the source invalid when the pipeline context is rebuilt mid-render", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        const renderer = ctx.renderer;
        const previousToneMapping = renderer.toneMapping;
        try {
            addBox(host.scene);
            renderFrame(host);
            await waitForGpu(ctx.device);
            const source = host.prepass.depthSource;
            assert.isTrue(source.valid);

            // Changing the renderer's tone mapping makes RenderPipeline._update()
            // replace `_contextData` at the start of render(), dropping the callback
            // we attached to the old context. No publish happens → valid stays false.
            renderer.toneMapping = ACESFilmicToneMapping;
            host.prepass.renderFrame(host.scene, host.camera, host.pipeline, host.passNode);
            host.pipeline.render();
            await waitForGpu(ctx.device);
            assert.isFalse(source.valid, "lost callback must not publish stale depth");
            assert.isFalse(source.isCurrentFrame);

            // Rebuild once with the restored tone mapping, then the next frame recovers.
            renderer.toneMapping = previousToneMapping;
            host.pipeline.render();
            await new Promise<void>(resolve =>
                requestAnimationFrame(() => {
                    resolve();
                })
            );
            renderFrame(host);
            await waitForGpu(ctx.device);
            assert.isTrue(source.valid, "pre-pass must recover after the context rebuild");
            await new Promise(resolve => setTimeout(resolve, 20));
            ctx.errors.assertNone("mid-render context rebuild");
        } finally {
            renderer.toneMapping = previousToneMapping;
            disposeHost(host);
        }
    });

    it("leaves the source invalid when there is no scene pass node", () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            addBox(host.scene);
            const source = host.prepass.depthSource;
            host.prepass.renderFrame(host.scene, host.camera, undefined, undefined);
            assert.isFalse(source.valid);
            assert.isFalse(source.isCurrentFrame);
        } finally {
            disposeHost(host);
        }
    });

    it("exposes the previous main-pass depth at rest", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            addBox(host.scene);
            renderFrame(host);
            await waitForGpu(ctx.device);

            const source = host.prepass.depthSource;
            const firstFrameId = source.frameId;
            assert.isTrue(source.valid);
            assert.strictEqual(source.tier, "prepass");
            assert.isTrue(source.isCurrentFrame);

            source.setTier("previous");
            renderFrame(host);
            await waitForGpu(ctx.device);

            assert.strictEqual(source.tier, "previous");
            assert.isFalse(source.isCurrentFrame);
            assert.isTrue(source.valid);
            assert.strictEqual(source.frameId, firstFrameId);
            assert.strictEqual(source.texture, mainPassDepthTexture(host));
            await new Promise(resolve => setTimeout(resolve, 20));
            ctx.errors.assertNone("tier previous");
        } finally {
            disposeHost(host);
        }
    });

    it("falls back to the pre-pass when the previous depth is invalid", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            addBox(host.scene);
            renderFrame(host);
            renderFrame(host);
            await waitForGpu(ctx.device);

            const source = host.prepass.depthSource;
            source.setTier("previous");

            // Dynamic-resolution / resize style change: the scene pass gets smaller.
            host.passNode.setResolutionScale(0.5);
            renderFrame(host);
            await waitForGpu(ctx.device);
            assert.strictEqual(source.tier, "prepass", "size change must fall back");
            assert.strictEqual(source.width, 48, "pre-pass must use the scaled scene-pass size");

            // Restore scale; the next frame is again invalid because the size moved.
            host.passNode.setResolutionScale(1);
            source.setTier("previous");
            renderFrame(host);
            await waitForGpu(ctx.device);
            assert.strictEqual(source.tier, "prepass", "size restore must fall back");

            // Graph rebuild: a fresh PassNode has a fresh depth texture.
            const rebuiltPass = pass(host.scene, host.camera, { samples: 0 });
            const rebuiltPipeline = new RenderPipeline(ctx.renderer);
            rebuiltPipeline.outputNode = rebuiltPass;
            source.setTier("previous");
            host.prepass.renderFrame(host.scene, host.camera, rebuiltPipeline, rebuiltPass);
            rebuiltPipeline.render();
            await waitForGpu(ctx.device);
            assert.strictEqual(source.tier, "prepass", "graph rebuild must fall back");
            rebuiltPipeline.dispose();
            rebuiltPass.renderTarget.dispose();

            // MSAA scene pass: previous depth is not samplable.
            source.setTier("previous");
            const depthTexture = mainPassDepthTexture(host);
            const msaaPass: IVsmScenePass = {
                options: { samples: 4 },
                renderTarget: { samples: 4 },
                getResolutionScale: () => 1,
                getTextureNode: () => ({ value: depthTexture })
            };
            host.prepass.renderFrame(host.scene, host.camera, undefined, msaaPass);
            await waitForGpu(ctx.device);
            assert.strictEqual(source.tier, "prepass", "MSAA must fall back");
            await new Promise(resolve => setTimeout(resolve, 20));
            ctx.errors.assertNone("tier fallbacks");
        } finally {
            disposeHost(host);
        }
    });

    it("does not schedule an extra frame", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        const renderer = ctx.renderer;
        const originalRender = renderer.render.bind(renderer);
        try {
            renderFrame(host);
            await waitForGpu(ctx.device);

            let calls = 0;
            renderer.render = ((...args: Parameters<typeof originalRender>) => {
                calls++;
                return originalRender(...args);
            }) as typeof renderer.render;

            // Direct path: exactly one depth render, immediately.
            host.prepass.renderFrame(host.scene, host.camera, undefined, host.passNode);
            assert.strictEqual(calls, 1, "expected exactly one pre-pass render call");

            await new Promise(resolve => setTimeout(resolve, 120));
            assert.strictEqual(calls, 1, "pre-pass scheduled an extra frame");
        } finally {
            renderer.render = originalRender;
            disposeHost(host);
        }
    });

    // Keep this last: a thrown object hook aborts three's render call and can leave
    // three's private `_callDepth` unbalanced. The pre-pass guard swallows the
    // exception, but the shared renderer is still not reused afterwards.
    it("restores state when an object render callback throws", async () => {
        const ctx = context!;
        const host = makeHost(ctx.renderer);
        try {
            const box = addBox(host.scene);
            const boom = (): void => {
                throw new Error("vsm-test-boom");
            };
            (box as Mesh & { onBeforeRender: () => void }).onBeforeRender = boom;

            // A fake Nanite resolve mesh exercises the export restore path too.
            const ninjaMaterial = new MeshBasicNodeMaterial();
            const ninja = new Mesh(new PlaneGeometry(1, 1), ninjaMaterial);
            ninja.name = "nanite-resolve-0";
            host.scene.add(ninja);

            const background = new Color(0.2, 0.3, 0.4);
            host.scene.background = background;
            const sceneWithBackground = host.scene as Scene & { backgroundNode?: unknown };
            sceneWithBackground.backgroundNode = color(0x000000);
            const previousBackgroundNode = sceneWithBackground.backgroundNode;

            const renderer = ctx.renderer;
            const previousTarget = renderer.getRenderTarget();
            const previousClearDepth = renderer.getClearDepth();
            const previousAutoClear = renderer.autoClear;
            const previousAutoClearDepth = renderer.autoClearDepth;
            const previousRenderObjectFunction = renderer.getRenderObjectFunction();
            const previousMrt = renderer.getMRT();
            const previousOverrideMaterial = host.scene.overrideMaterial;

            // The pre-pass guard must swallow the exception so the frame's main
            // render is never aborted by a depth-prepass failure.
            host.prepass.renderFrame(host.scene, host.camera, undefined, host.passNode);

            assert.strictEqual(renderer.getRenderTarget(), previousTarget);
            assert.strictEqual(renderer.getClearDepth(), previousClearDepth);
            assert.strictEqual(renderer.autoClear, previousAutoClear);
            assert.strictEqual(renderer.autoClearDepth, previousAutoClearDepth);
            assert.strictEqual(renderer.getRenderObjectFunction(), previousRenderObjectFunction);
            assert.strictEqual(renderer.getMRT(), previousMrt);
            assert.strictEqual(host.scene.overrideMaterial, previousOverrideMaterial);
            assert.strictEqual(host.scene.background, background);
            assert.strictEqual(sceneWithBackground.backgroundNode, previousBackgroundNode);
            assert.strictEqual(ninja.material, ninjaMaterial);
            assert.isTrue(ninja.visible);
            assert.isFalse(host.prepass.depthSource.valid);
        } finally {
            (host.scene.children[0] as Mesh & { onBeforeRender: () => void }).onBeforeRender =
                () => {
                    return;
                };
            disposeHost(host);
        }
    });
});

describe("VsmDepthPrepass environment", function () {
    it("exposes a WebGPU adapter request when the browser supports it", function () {
        const gpu = (navigator as unknown as { gpu?: { requestAdapter?: unknown } }).gpu;
        assert.isTrue(
            gpu === undefined || typeof gpu.requestAdapter === "function",
            "navigator.gpu must be either absent or expose requestAdapter()"
        );
    });
});
