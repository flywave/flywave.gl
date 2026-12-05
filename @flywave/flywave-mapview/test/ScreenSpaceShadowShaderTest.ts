/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import { texture } from "three/tsl";
import {
    DepthTexture,
    Mesh,
    NodeMaterial,
    OrthographicCamera,
    PerspectiveCamera,
    PlaneGeometry,
    RenderTarget,
    Scene,
    WebGPURenderer
} from "three/webgpu";

import {
    CONTACT_SHADOW_COMPARE_TOLERANCE_SCALE,
    CONTACT_SHADOW_DOWNSAMPLE_FACTOR,
    CONTACT_SHADOW_NUM_STEPS,
    createScreenSpaceShadowUniforms,
    screenSpaceShadowEffect,
    screenSpaceShadowFactors,
    updateScreenSpaceShadowFrame
} from "../src/composing/vrm/effects/screenSpaceShadow";
import { ViewRenderManager } from "../src/composing/vrm/ViewRenderManager";

/**
 * Guards the screen-space contact shadow — the port of UnrealEngine's
 * `ScreenSpaceShadowsCS` + `UpsampleShadowFactors` on top of
 * `CastScreenSpaceShadowRay` — on three levels:
 *
 *  - the factor shader (one texel of the coarse grid) carries every line of
 *    the UE ray cast: the frame-phased spatiotemporal blue noise dither, the
 *    clip-space start/end/step, the per-step compare tolerance measured along
 *    the view direction (UE view space is X right, Y up, Z FORWARD —
 *    `ViewRotationMatrix.GetColumn(2)` is ViewForward), the start-pixel
 *    self-intersection guard, the 8 samples, the off-screen mask, and the
 *    `float2(Result, SceneDepth)` output;
 *  - the composite shader carries UE's depth-aware bilinear upsample and the
 *    `saturate(dot(N, L))` weighting that mirrors UE's
 *    `SurfaceShadow *= ContactShadow` (direct light only);
 *  - the frame-dependent view state UE reads (half-FOV tangents, frame index
 *    mod 8) and the theme section reach the uniforms without a rebuild.
 */

const count = (pattern: RegExp, text: string): number => (text.match(pattern) ?? []).length;

/**
 * The backend surface the offline compile reaches into. three types `Backend`
 * without these; the concrete WebGPUBackend has them.
 */
interface OfflineBackend {
    set(target: unknown, data: unknown): void;
    createNodeBuilder(
        object: object,
        renderer: unknown
    ): { context: Record<string, unknown>; build(): void; fragmentShader: string };
    device: unknown;
}

/**
 * Compile one fragment graph to WGSL without a GPU device. The TSL node and
 * camera parameter types are intentionally loose — the same convention as the
 * effect under test (`// @ts-nocheck` on its node graph).
 */
function compileFragment(node: (depth: any, camera: any) => any): string {
    const canvas = document.createElement("canvas");
    const renderer = new WebGPURenderer({ canvas });
    renderer.hasFeature = () => false;
    // The engine's MapView runs reversed depth; the sky gate and the depth
    // reconstruction branch on it.
    (renderer as unknown as { reversedDepthBuffer: boolean }).reversedDepthBuffer = true;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };
    (renderer as unknown as { _renderTarget: RenderTarget })._renderTarget = new RenderTarget(8, 8);
    const backend = (renderer as unknown as { backend: OfflineBackend }).backend;

    // Without a device, hand the backend the sample count it would read from
    // the GPU texture when the builder asks for the texture's dimension.
    const depth = new DepthTexture(8, 8);
    backend.set(depth, { texture: { sampleCount: 1 } });

    const camera = new PerspectiveCamera(40, 16 / 9, 1, 1000);
    const material = new NodeMaterial();
    material.fragmentNode = node(texture(depth), camera);

    const mesh = new Mesh(new PlaneGeometry(), material);
    const scene = new Scene();
    scene.add(mesh);
    mesh.updateMatrixWorld();
    camera.updateMatrixWorld();

    const builder = backend.createNodeBuilder(mesh, renderer);
    Object.assign(builder, { scene, material, camera, object: mesh });
    builder.context.material = material;
    builder.context.device = backend.device;
    builder.context.renderer = renderer;
    builder.build();
    return builder.fragmentShader;
}

describe("Screen-space contact shadow (UE CastScreenSpaceShadowRay)", () => {
    let factorWgsl: string;
    let compositeWgsl: string;

    before(() => {
        // The factor stage: UE ScreenSpaceShadowsCS at one coarse-grid texel.
        factorWgsl = compileFragment((depth, camera) =>
            screenSpaceShadowFactors(depth, camera, createScreenSpaceShadowUniforms())
        );
        // The composite stage: UE UpsampleShadowFactors + the frame-color factor.
        compositeWgsl = compileFragment((depth, camera) =>
            screenSpaceShadowEffect(depth, camera, createScreenSpaceShadowUniforms())
        );
    });

    it("compiles both stages", () => {
        assert.isAbove(factorWgsl.length, 0);
        assert.isAbove(compositeWgsl.length, 0);
    });

    it("dithers with UE's spatiotemporal blue noise, phased by the frame index", () => {
        // UE's CastScreenSpaceShadowRay caller passes InterleavedGradientNoise;
        // this engine swaps in UE's 128x128x64 spatiotemporal blue noise
        // texture (the same STBN the clouds use): no low-frequency structure
        // in screen space or time, so TAA resolves the ray without the IGN
        // screen pattern. The z slice advances with StateFrameIndexMod8.
        assert.include(factorWgsl, "128.0", "STBN screen dimension");
        assert.include(factorWgsl, "64.0", "STBN frame dimension");
        assert.include(factorWgsl, "tsl_mod_float(", "frame phase mod 64");
        // The STBN texture node fetches texels explicitly (no implicit
        // derivatives inside the factor pass): the 3D fetch compiles to a
        // textureLoad with a u32 texel coordinate.
        assert.match(
            factorWgsl,
            /textureLoad\( nodeUniform\d+, vec3<u32>/,
            "explicit-level STBN texel fetch"
        );
        // DispatchThreadId.xy + 0.5f: the coarse texel's fragment position.
        assert.include(factorWgsl, "fragCoord.xy", "fragment position");
    });

    it("traces exactly UE's 8 steps with the 2x compare tolerance along the view direction", () => {
        // NumSteps = 8 at both call sites; Step = 1.0 / NumSteps.
        assert.equal(CONTACT_SHADOW_NUM_STEPS, 8);
        assert.include(
            factorWgsl,
            `for ( var i : i32 = 0; i < ${CONTACT_SHADOW_NUM_STEPS}; i ++ )`,
            "8-step loop"
        );
        assert.include(factorWgsl, "0.125", "Step = 1/8");
        // CompareTolerance = abs(RayDepth.z - RayStart.z) * Step * CompareToleranceScale
        assert.equal(CONTACT_SHADOW_COMPARE_TOLERANCE_SCALE, 2.0);
        // (`Step` may be inlined as a literal or kept in a shader variable.)
        assert.match(factorWgsl, /abs\( \( \w+\.z - \w+\.z \) \) \* (?:0\.125|\w+) \) \* 2\.0 \)/);
        // The tolerance measures the device-depth change of moving RayLength
        // INTO THE SCREEN: UE `mul(float4(0, 0, RayLength, 0), View.ViewToClip)`
        // with UE's view space X right, Y up, Z FORWARD (ViewForward =
        // ViewRotationMatrix.GetColumn(2), and the perspective projection feeds
        // w from Z). three's view space points Z at the viewer, so the port
        // displaces by -Z. The clip-space displacements of RayLength are
        // therefore exactly two: the ray direction (a rotated uniform vector)
        // and the bare view-forward axis — never a world-up vector, never the
        // camera's screen-up axis.
        assert.equal(
            count(
                /vec4<f32>\( \( (?:normalize\( object\.nodeUniform\d+ \)|\w+) \* vec3<f32>\( \w+ \) \), 0\.0 \)/g,
                factorWgsl
            ),
            1,
            "RayLength displaced along the ray direction only"
        );
        assert.include(
            factorWgsl,
            "vec4<f32>( 0.0, 0.0, ( - ",
            "RayLength displaced along the view-forward axis"
        );
        assert.notMatch(
            factorWgsl,
            /vec4<f32>\( 0\.0, \w+, 0\.0, 0\.0 \)/,
            "camera screen-up displacement"
        );
    });

    it("reads the depth buffer like LookupDeviceZ and emits float2(Result, SceneDepth)", () => {
        const loadSample = factorWgsl
            .split("\n")
            .filter(l => l.includes("textureLoad"))
            .slice(0, 3)
            .map(l => l.trim().slice(0, 130));
        // One lookup for the coarse texel's own depth (CalcSceneDepth), one for
        // the ray start (StartDepth) and one per step: point-sampled fetches
        // (textureLoad), as UE's "exact comparison due to point sampling depth
        // buffer".
        // (Textual occurrences: the 8-step lookups share one loop body.)
        // 3 depth texel fetches (own depth, ray start, per-step). The STBN
        // blue-noise fetch compiles to a textureLoad as well — with a
        // vec3<u32> coordinate, so it is excluded by the vec2<i32> shape.
        // Depth texel fetches use the clamp-coordinate helper; the STBN
        // blue-noise 3D fetch uses the repeat-3D helper instead.
        assert.equal(
            count(
                /textureLoad\( \w+, vec2<u32>\( clamp\( floor\( tsl_coord_clampS_clampT_2d/g,
                factorWgsl
            ),
            3,
            "own-depth, start and per-step lookups"
        );
        // RWShadowFactors[...] = float2(Result, SceneDepth)
        assert.match(factorWgsl, /vec4<f32>\( \w+, \w+, 0\.0, 1\.0 \)/, "(Result, SceneDepth)");
    });

    it("keeps the start-pixel self-intersection guard and the off-screen mask", () => {
        // if (SampleDepth != StartDepth) { ... bHit = abs(DepthDiff + CompareTolerance) < CompareTolerance; }
        assert.match(factorWgsl, /\( \w+ != \w+ \) && \( abs\( \( \w+ \+ \w+ \) \) < \w+ \)/);
        // bool bValidPos = all(and(-1.0 < SamplePos.xy, SamplePos.xy < 1.0));
        assert.match(
            factorWgsl,
            /all\( \( \w+\.xy > vec2<f32>\( -1\.0, -1\.0 \) \) \) && all\( \( \w+\.xy < vec2<f32>\( 1\.0, 1\.0 \) \)/
        );
        // UE's NDC → buffer UV: View.ScreenPositionScaleBias = float4(0.5, -0.5, 0.5, 0.5).
        assert.include(factorWgsl, "vec4<f32>( 0.5, -0.5, 0.5, 0.5 )");
        // UE's miss sentinel.
        assert.include(factorWgsl, "-1.0");
    });

    it("only traces for a positive ContactShadowLength, like UE's branch", () => {
        // BRANCH if (ContactShadowLength > 0.0)
        assert.match(factorWgsl, /if \( \( \( object\.nodeUniform\d+ > 0\.0 \) &&/);
    });

    it("upsamples the coarse factors with UE's depth-aware bilinear weights", () => {
        // UpsampleShadowFactors (ShadowFactorsUpsampleCommon.ush):
        //   LowResBufferSize = floor(BufferSize * OneOverDownsampleFactor)
        //   Corner00UVBase = floor(ShadowFactorsUV * LowResBufferSize) / LowResBufferSize
        //   BilinearWeights = saturate((ShadowFactorsUV - Corner00UV) * LowResBufferSize)
        //   Corner00SampleUV = Corner00UVBase + 0.5 * LowResTexelSize
        //   every tap min(uv, ShadowFactorsUVBilinearMax) — (max - 0.5)/max at
        //   the full-viewport grid, the last factor texel centre
        //   DepthWeights = 1 / (abs(CornerDepths - SceneDepth) + epsilon)
        //   FinalWeights = CornerWeights * Valid * DepthWeights
        //   InterpolatedResult = dot(ShadowFactors, FinalWeights) / TotalWeight
        assert.include(compositeWgsl, "0.0001", "UE's upsample epsilon");
        assert.isAtLeast(
            count(/textureDimensions\( nodeUniform\d+, 0 \)/g, compositeWgsl),
            1,
            "low-res factor grid size"
        );
        // Four coarse-grid samples with the manual bilinear weights (linear
        // filtering of the half-float factor texture), each clamped to the
        // grid edge.
        assert.equal(count(/textureSample\(/g, compositeWgsl), 4, "four coarse-grid texels");
        assert.isAtLeast(
            count(/min\(/g, compositeWgsl),
            4,
            "ShadowFactorsUVBilinearMax clamps on the four taps"
        );
        // UE passes POSITIVE_INFINITY as the depth-range max; WGSL has no
        // infinity literal (three would emit `Infinity.0`, an invalid token
        // that fails the whole pipeline), so the bound must be the finite
        // FLT_MAX literal (three's emitter strips the exponent sign).
        assert.notInclude(compositeWgsl, "Infinity", "no invalid WGSL infinity literal");
        assert.match(compositeWgsl, /3\.4028234663852886e\+?38/, "FLT_MAX depth-range max");
        // No ray cast in the composite stage: the 8-step loop lives in the
        // factor pass only.
        assert.notInclude(compositeWgsl, "i < 8", "no ray cast in the composite stage");
        // FinalWeights · ShadowFactors / TotalWeight.
        assert.match(compositeWgsl, /dot\( \w+, \w+ \) \/ \w+/);
    });

    it("scales only the direct light: the hit is weighted by saturate(dot(N, L))", () => {
        // UE: OutShadow.SurfaceShadow *= ContactShadow — SurfaceShadow scales
        // the direct term, which the deferred shading weights by
        // saturate(dot(N, L)). N comes from the depth buffer (cross of the
        // screen-space position differences).
        assert.match(compositeWgsl, /normalize\( cross\( \w+, \w+ \) \)/, "normal from depth");
        assert.match(
            compositeWgsl,
            /clamp\( dot\( \w+, \w+ \), 0\.0, 1\.0 \)/,
            "saturate(dot(N, L))"
        );
        assert.match(
            compositeWgsl,
            /\( 1\.0 - \( \w+ \* \w+ \) \)/,
            "1 − occlusion · saturate(dot(N, L))"
        );
    });

    it("uses UE's coarse factor grid (DownsampleFactor), not the full buffer", () => {
        assert.equal(CONTACT_SHADOW_DOWNSAMPLE_FACTOR, 2);
    });

    describe("uniform defaults (UE light defaults)", () => {
        it("matches ContactShadowCastingIntensity = 1 and a screen-space length", () => {
            const uniforms = createScreenSpaceShadowUniforms();
            assert.equal(uniforms.length.value, 0.1);
            assert.equal(uniforms.lengthInWorldSpace.value, 0);
            assert.equal(uniforms.castingIntensity.value, 1);
            assert.equal(uniforms.debug.value, 0);
            // The ray cast needs no "up" input: the compare tolerance moves
            // along the view direction, which the projection matrix already
            // encodes.
            assert.equal("upECEF" in uniforms, false);
            assert.equal("upView" in uniforms, false);
        });
    });

    describe("per-frame view state", () => {
        it("writes the perspective half-FOV tangents (ScreenRayLengthMultiplier)", () => {
            const uniforms = createScreenSpaceShadowUniforms();
            const camera = new PerspectiveCamera(40, 16 / 9, 1, 1000);
            updateScreenSpaceShadowFrame(uniforms, camera, 0);
            const tanY = Math.tan((40 * Math.PI) / 360);
            assert.closeTo(uniforms.screenRayLengthMultiplier.value.x, tanY * (16 / 9), 1e-12);
            assert.closeTo(uniforms.screenRayLengthMultiplier.value.y, tanY, 1e-12);
        });

        it("advances StateFrameIndexMod8 = FrameIndex % 8", () => {
            const uniforms = createScreenSpaceShadowUniforms();
            const camera = new PerspectiveCamera();
            const seen: number[] = [];
            for (let frame = 0; frame < 10; ++frame) {
                updateScreenSpaceShadowFrame(uniforms, camera, frame);
                seen.push(uniforms.frameIndexMod8.value);
            }
            assert.deepEqual(seen, [0, 1, 2, 3, 4, 5, 6, 7, 0, 1]);
        });

        it("leaves the tangents alone for a non-perspective camera", () => {
            const uniforms = createScreenSpaceShadowUniforms();
            uniforms.screenRayLengthMultiplier.value.set(0.25, 0.5);
            updateScreenSpaceShadowFrame(uniforms, new OrthographicCamera(), 3);
            assert.deepEqual(
                [
                    uniforms.screenRayLengthMultiplier.value.x,
                    uniforms.screenRayLengthMultiplier.value.y
                ],
                [0.25, 0.5]
            );
        });
    });

    describe("theme → uniforms", () => {
        it("writes the section into the uniform slots without a rebuild", () => {
            const vrm = new ViewRenderManager({} as never);
            vrm.setLutUrl = () => {};
            vrm.needsUpdate = false;
            Object.assign(vrm.config.screenSpaceShadow, {
                length: 0.37,
                lengthInWorldSpace: true,
                castingIntensity: 0.6,
                debug: 4
            });
            vrm.applyUniformParams();
            const uniforms = vrm.screenSpaceShadowUniforms;
            assert.equal(uniforms.length.value, 0.37);
            assert.equal(uniforms.lengthInWorldSpace.value, 1);
            assert.equal(uniforms.castingIntensity.value, 0.6);
            assert.equal(uniforms.debug.value, 4);
            assert.equal(vrm.needsUpdate, false, "parameters stay uniform-only");
        });
    });
});
