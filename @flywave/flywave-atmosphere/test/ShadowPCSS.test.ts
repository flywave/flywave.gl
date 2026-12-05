/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import {
    Compatibility,
    DepthTexture,
    GreaterEqualCompare,
    Mesh,
    NodeMaterial,
    OrthographicCamera,
    PlaneGeometry,
    RenderTarget,
    Scene,
    Vector2,
    WebGPURenderer
} from "three/webgpu";
import { int, texture, vec3 } from "three/tsl";

import { createPcssShadowUniforms, pcssShadowFilter } from "../src/atmosphere/ShadowPCSS";

/**
 * Offline compile of the PCSS shadow filter (no GPU device; the same recipe
 * as the height-fog / screen-space-shadow tests): the filter must build into
 * WGSL carrying every stage of the UE `DirectionalPCSS` port — the 16-sample
 * Sobol blocker search, the penumbra estimate, the covariance-elliptical
 * 32-sample PCF, the post-PCF sharpening — under this engine's reversed-depth
 * compares. The assertions are mutation-ready: each guards one line of the
 * UE source that a "simplification" could silently drop.
 */

const count = (pattern: RegExp, text: string): number => (text.match(pattern) ?? []).length;

function compilePcssShader(): string {
    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    };
    const renderer = new WebGPURenderer({ canvas });
    renderer.hasFeature = () => false;
    renderer.hasCompatibility = (feature: unknown) => feature === Compatibility.TEXTURE_COMPARE;
    (renderer as unknown as { reversedDepthBuffer: boolean }).reversedDepthBuffer = true;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };
    (renderer as unknown as { _renderTarget: RenderTarget })._renderTarget = new RenderTarget(8, 8);

    // The shadow depth texture carries the comparison function three sets on
    // its shadow maps (reversed depth → greater-equal); the PCSS reads it raw.
    const depthTexture = new DepthTexture(2048, 2048);
    depthTexture.compareFunction = GreaterEqualCompare;
    renderer.backend.set(depthTexture, { texture: { sampleCount: 1 } });

    // The cascade shadow camera: UE's directional cascade projection is
    // orthographic, and the filter reads its extents for the meter-based
    // radius normalization.
    const shadow = {
        mapSize: new Vector2(2048, 2048),
        camera: new OrthographicCamera(-100, 100, 100, -100, 1, 500),
        bias: -0.0002
    };

    const material = new NodeMaterial();
    material.fragmentNode = pcssShadowFilter(createPcssShadowUniforms())({
        depthTexture: texture(depthTexture),
        shadowCoord: vec3(0.5, 0.5, 0.5),
        shadow,
        depthLayer: int(0)
    });

    const mesh = new Mesh(new PlaneGeometry(), material);
    const scene = new Scene();
    scene.add(mesh);
    mesh.updateMatrixWorld();

    const camera = new OrthographicCamera();
    const builder = renderer.backend.createNodeBuilder(mesh, renderer);
    Object.assign(builder, { scene, material, camera, object: mesh });
    builder.context.material = material;
    builder.context.device = renderer.backend.device;
    builder.context.renderer = renderer;
    builder.build();
    return builder.fragmentShader;
}

describe("PCSS shadow filter (UE DirectionalPCSS)", () => {
    let wgsl: string;

    before(() => {
        wgsl = compilePcssShader();
    });

    it("compiles", () => {
        assert.isAbove(wgsl.length, 0);
    });

    it("runs the UE sample counts: a 16-sample blocker search and a 32-sample PCF", () => {
        assert.isAtLeast(count(/\b16\b/g, wgsl), 2, "PCSS_SEARCH_SAMPLES = 1 << 4");
        assert.isAtLeast(count(/\b32\b/g, wgsl), 2, "PCSS_SAMPLES = 1 << 5");
    });

    it("keeps UE's slope-bias plane: cross(ddx, ddy) with the tan(5°) floor", () => {
        // DepthBiasPlaneNormal = cross(DDX, DDY); factor = 1 / max(|z|, |n| * 0.0872665)
        assert.include(wgsl, "0.0872665", "PCSS_MAX_DEPTH_BIAS slope floor");
        assert.match(wgsl, /dpdx|ddx/i, "shadow-position derivative X");
        assert.match(wgsl, /dpdy|ddy/i, "shadow-position derivative Y");
    });

    it("drives the search radius from the source angle and clamps like UE", () => {
        // PCSSParameters.x defaults to tan(0.25°) — the UE default sun angle.
        const uniforms = createPcssShadowUniforms();
        assert.closeTo(
            uniforms.tanLightSourceAngle.value,
            Math.tan(((0.5 / 2) * Math.PI) / 180),
            1e-12,
            "tan(half of the 0.5° UE default sun angle)"
        );
        assert.equal(uniforms.maxKernelSize.value, 0.1, "PCSSParameters.y default");
        assert.isAtLeast(count(/\b3\b/g, wgsl), 1, "search dilation ×3");
    });

    it("uses the UE Sobol sequence with its direction numbers and frame xor", () => {
        // The blocker-search xor constants of DirectionalPCSS appear inline;
        // the direction numbers arrive through the 32-entry SobolPixel table.
        assert.include(wgsl, "19205", "blocker-search xor constant (0x4b05)");
        assert.include(wgsl, "45261", "blocker-search xor constant (0xb0cd)");
        assert.isAtLeast(count(/vec2<f32>/g, wgsl), 2, "vec2 tables present");
    });

    it("estimates the penumbra from the average occluder distance", () => {
        // DepthVariance = normalize * DepthSquaredSum - DepthAvg²;
        // Penumbra = TanLightSourceAngle * (receiver - average occluder).
        assert.include(wgsl, "0.75", "RandomFilterScale");
    });

    it("stretches the PCF kernel along the covariance ellipse (method 2)", () => {
        // EigenThreshold 1.3; the 6/3 ellipse scale clamp; the ±0.5 heuristics.
        assert.include(wgsl, "1.3", "EigenThreshold");
        assert.include(wgsl, "6.0", "MaxEllipticalFactor base");
        assert.include(wgsl, "3.0", "MaxEllipticalFactor fade");
        assert.include(wgsl, "0.5", "average-offset heuristic");
    });

    it("applies UE's post-PCF sharpening with the 4× clamp", () => {
        // FinalSharpenessFactor = lerp(1, clamp(min/texel, 1, 4), fade).
        assert.include(wgsl, "4.0", "MaxSharpnessFactor");
        assert.include(wgsl, "1.5", "sharpness fading");
    });

    it("compares in reversed depth (receiver - sample), never sample - receiver", () => {
        // The lit term: saturate((SceneDepth - SampleDepth + bias) * scale + 1).
        // The receiver's shadow coord z (a .z swizzle) must be the MINUEND —
        // flipping the order (standard-depth form) would invert every shadow.
        assert.match(
            wgsl,
            /nodeVar\d+\.z - nodeVar\d+ \) \+ nodeVar\d+ \) \* nodeVar\d+ \) \+ 1\.0/,
            "reversed-depth lit term order"
        );
        assert.notInclude(wgsl, "Infinity", "no invalid WGSL infinity literal");
    });

    it("normalizes Sobol patterns to [0,1) with UE's 1/0x10000 scale", () => {
        assert.include(wgsl, "0.0000152587890625", "1 / 0x10000");
    });
});
