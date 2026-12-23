/* Copyright (C) 2026 flywave.gl contributors */

import { assert } from "chai";
import { texture, vec4 } from "three/tsl";
import {
    DepthTexture,
    Mesh,
    NodeMaterial,
    PerspectiveCamera,
    PlaneGeometry,
    RenderTarget,
    Scene,
    WebGPURenderer
} from "three/webgpu";

import {
    FOG_VOLUME_MAX,
    FOG_VOLUME_MAX_VERTICES,
    volumetricFog,
    volumetricFogComposite
} from "../src/atmosphere/VolumetricFogTsl";

/**
 * Closed-form coverage for the froxel kernels.
 *
 * karma's ChromeHeadless launcher passes --disable-gpu, so there is no
 * WebGPU device and the bench page's L2-L6 readback probes cannot run here;
 * they are reported as pending at the bottom of this file instead of being
 * faked green. What CAN be checked without a device is the generated WGSL:
 * three's node builder compiles both the fragment composite graph and the
 * four compute kernels offline with a stub canvas and registry (the same
 * recipe as the cloud-resolve / VSM page-marking tests).
 */

type ComputeNode = Parameters<WebGPURenderer["compute"]>[0];

function makeRenderer(): WebGPURenderer {
    const renderer = new WebGPURenderer({ canvas: document.createElement("canvas") });
    renderer.hasFeature = () => false;
    renderer.hasCompatibility = () => false;
    Object.assign(renderer, {
        _bindings: { getSharedBindGroup: (group: object) => group },
        _renderTarget: new RenderTarget(8, 8)
    });
    return renderer;
}

/** Copy WGSL out of a builder without asserting on three's private field type. */
function builtShader(builder: ReturnType<WebGPURenderer["backend"]["createNodeBuilder"]>): string {
    const out = { computeShader: "", fragmentShader: "" };
    builder.build();
    Object.assign(out, builder);
    const shader = out.computeShader || out.fragmentShader;
    assert.isString(shader, "node builder must emit WGSL");
    return shader;
}

function compileComposite(filteringQuality: number): string {
    const fog = volumetricFog({ config: { filteringQuality } });
    const depth = new DepthTexture(8, 8);
    const material = new NodeMaterial();
    material.fragmentNode = volumetricFogComposite(
        fog,
        vec4(0.2, 0.3, 0.4, 1),
        texture(depth),
        false
    );

    const renderer = makeRenderer();
    renderer.backend.set(depth, { texture: { sampleCount: 1 } });
    renderer.backend.set(fog.integrated, { texture: { sampleCount: 1 } });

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
    return builtShader(builder);
}

/** Capture the four dispatch kernels without a GPU: stub compute + copies. */
function compileFogCompute(): string[] {
    const fog = volumetricFog({ config: { gridPixelSize: 16, gridSizeZ: 8 } });
    fog.prepare({
        viewRectSize: { x: 32, y: 32 },
        displaySize: { x: 32, y: 32 },
        nearPlane: 0.1,
        farPlane: 60,
        startDistance: 0,
        maxDistance: 60,
        frameNumber: 1,
        jitter: true,
        temporalReprojection: true,
        historyWeight: 0.9,
        conservativeDepth: true
    });

    const renderer = makeRenderer();
    const kernels: ComputeNode[] = [];
    Object.assign(renderer, {
        compute: (node: ComputeNode) => {
            kernels.push(node);
        },
        copyTextureToTexture: () => {}
    });
    for (const tex of [fog.vBufferA, fog.vBufferB, fog.lightScattering, fog.integrated]) {
        renderer.backend.set(tex, { texture: { sampleCount: 1 } });
    }
    renderer.backend.set(fog.conservativeDepth, { texture: { sampleCount: 1 } });
    fog.dispatch(renderer);
    assert.lengthOf(kernels, 4, "conservative depth + material + scattering + integration");

    return kernels.map(kernel => {
        const builder = renderer.backend.createNodeBuilder(null, renderer);
        Object.assign(builder, { compute: kernel });
        return builtShader(builder);
    });
}

describe("VolumetricFog composite + lookup offline WGSL (no GPU device)", function () {
    before(function () {
        if (typeof document === "undefined") this.skip();
    });

    it("REGRESSION: Final = Lookup.rgb + A.rgb * Lookup.a, not A.rgb * (1 - Lookup.a)", () => {
        const wgsl = compileComposite(0);
        const finalLine =
            wgsl.split("\n").find(line => line.includes("vfogCompositeFinal =")) ?? "";
        assert.isNotEmpty(finalLine, "composite assignment must exist in WGSL");
        assert.include(finalLine, "vfogCompositeLookup.xyz + (");
        assert.include(finalLine, "* vec3<f32>( vfogCompositeLookup.w )");
        // The M1 bug multiplied the analytic layer by (1 - transmittance);
        // that would leave this expression somewhere in the shader.
        assert.notInclude(wgsl, "1.0 - vfogCompositeLookup.w");
        // Final alpha is the incoming analytic layer's alpha, untouched.
        assert.include(finalLine, ").w );");
    });

    it("lookup() uses explicit LOD 0, UVMax clamp and the 1e8 start-distance cut", () => {
        const wgsl = compileComposite(0);
        assert.include(
            wgsl,
            "textureSampleLevel( nodeUniform8, nodeUniform8_sampler, vfogVolumeUV, 0.0 )"
        );
        assert.include(wgsl, "vfogVolumeUV = min( vec3<f32>(");
        assert.include(wgsl, "* 100000000.0 )");
        assert.include(wgsl, "vec4<f32>( 0.0, 0.0, 0.0, 1.0 )");
    });

    it("filteringQuality selects 1 / 4 / 8 lookup fetches (trilinear/bicubic/tricubic)", () => {
        const countSamples = (wgsl: string): number =>
            (wgsl.match(/textureSampleLevel\(/g) ?? []).length;
        assert.strictEqual(countSamples(compileComposite(0)), 1);
        assert.strictEqual(countSamples(compileComposite(1)), 4);
        assert.strictEqual(countSamples(compileComposite(2)), 8);
    });

    it("exposes the 16/64 platform capacities", () => {
        assert.strictEqual(FOG_VOLUME_MAX, 16);
        assert.strictEqual(FOG_VOLUME_MAX_VERTICES, 64);
    });
});

describe("VolumetricFog compute kernels offline WGSL (no GPU device)", function () {
    before(function () {
        if (typeof document === "undefined") this.skip();
    });

    it("emits four kernels with the UE material/scattering/integration gates", () => {
        const [conservative, material, scattering, integration] = compileFogCompute();
        assert.isNotEmpty(conservative);
        assert.isNotEmpty(material);
        assert.isNotEmpty(scattering);
        assert.isNotEmpty(integration);
        // UE VolumetricFog.usf:1174 / :1182-1189 — the integration pass
        // accumulates pre-exposed lighting and transmittance; the scattering
        // pass blends the reprojected history with HistoryAlpha.
        assert.include(integration, "vfogAccumTransmittance");
        assert.include(scattering, "vfogHistoryAlpha");
    });

    it("MaterialSetup keeps the LFV pow(SphereFade,0.82), -log(A-A*B+B) and 1/m clamp", () => {
        const [, material] = compileFogCompute();
        // VolumetricFog.usf:196,205,240-251: SphereFade^0.82, closed-form
        // optical depth, min(1.0) = 0.01 1/cm in this engine's 1/m units, and
        // the start-distance soft transition denominator floor.
        assert.match(material, /pow\([^)]*,\s*0\.82\s*\)/);
        assert.include(
            material,
            "- log( ( ( nodeConst6 - ( nodeConst6 * nodeConst7 ) ) + nodeConst7 ) )"
        );
        assert.include(material, "min( 1.0, nodeVar20 )");
        assert.include(material, "max( 0.0001,");
    });

    it("MaterialSetup keeps the declarative sphere/box/polygon masks and height band", () => {
        const [, material] = compileFogCompute();
        // VolumetricFogVoxelization.usf:275-306: OBB half-extents, even-odd
        // polygon edge crossing, invert, and the local altitude-band test.
        assert.include(material, "for ( var fvIndex : i32 = 0; fvIndex < 16; fvIndex ++ )");
        assert.include(material, "fvInside = ( 1.0 - fvInside );");
        assert.include(material, "for ( var fvEdge : i32 = 0;");
        assert.include(material, "nodeVar24.y > 0.5");
        assert.include(material, "nodeVar30.z >= nodeVar28.x");
    });

    it("MaterialSetup keeps the declarative SliceFadeAlpha^3 fade", () => {
        const [, material] = compileFogCompute();
        // VolumetricFogVoxelization.usf:68-75: Scale = SliceFadeAlpha^3 * mask.
        assert.include(material, "fvSliceFadeAlpha");
        assert.include(material, "( fvSliceFadeAlpha * fvSliceFadeAlpha ) * fvSliceFadeAlpha");
    });
});

describe("VolumetricFog bench L2-L6 GPU probes (PENDING: no WebGPU device)", function () {
    // karma.options.js launches ChromeHeadless with --disable-gpu; navigator.gpu
    // is absent, so renderer.init() and the storage-buffer readback the bench
    // page uses cannot run. These names stay pending, never green.
    before(function () {
        this.skip();
    });

    it("L2 froxel center -> view/ECEF roundtrip", () => {});
    it("L3 uniform medium transmittance T(k)=exp(-sigma*path)", () => {});
    it("L4 uniform medium energy conservation rgb=albedo*L*HG*(1-T)", () => {});
    it("L5 consumer trilinear lookup + start-distance hard cut", () => {});
    it("L6 per-frame uniform refresh across frames", () => {});
});
