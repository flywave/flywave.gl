/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import {
    DepthTexture,
    Matrix4,
    Mesh,
    NodeMaterial,
    PerspectiveCamera,
    PlaneGeometry,
    RenderTarget,
    Scene,
    Vector3,
    Vector4,
    WebGPURenderer
} from "three/webgpu";
import { texture, vec4 } from "three/tsl";

import { AtmosphereContext } from "../src/atmosphere/AtmosphereContext";
import {
    LOCAL_FOG_VOLUME_MAX,
    localFogVolumes,
    orderLocalFogVolumes,
    refreshLocalFogVolumeUniforms
} from "../src/atmosphere/LocalFogVolumesTsl";

/**
 * Offline compile of the local fog volume node (no GPU device; same recipe as
 * the height fog / cloud resolve tests): the node graph must build into WGSL
 * with the UE `LocalFogVolumeCommon.ush` stages present — the unit-sphere ray
 * clamp, the radial and height closed-form integrals with their guards, the
 * combined transmittance, and the in-scattering product.
 */

const count = (pattern: RegExp, text: string): number => (text.match(pattern) ?? []).length;

function compileLocalFogShader(webglDepthRead: boolean): string {
    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    };
    const renderer = new WebGPURenderer({ canvas });
    renderer.hasFeature = () => false;
    (renderer as unknown as { reversedDepthBuffer: boolean }).reversedDepthBuffer = true;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };
    (renderer as unknown as { _renderTarget: RenderTarget })._renderTarget = new RenderTarget(8, 8);

    const depth = new DepthTexture(8, 8);
    renderer.backend.set(depth, { texture: { sampleCount: 1 } });

    const camera = new PerspectiveCamera();
    const atmosphere = new AtmosphereContext();
    atmosphere.camera = camera;
    // The sky term samples the atmosphere LUTs; offline there is no device to
    // (re)create them with, so keep the stub textures and register them.
    atmosphere.lutNode.initialize = () => {};
    for (const name of [
        "transmittance",
        "multipleScattering",
        "scattering",
        "singleMieScattering",
        "higherOrderScattering",
        "irradiance"
    ] as const) {
        renderer.backend.set(atmosphere.lutNode.getTextureNode(name).value, {
            texture: { sampleCount: 1 }
        });
    }

    const material = new NodeMaterial();
    material.fragmentNode = localFogVolumes(vec4(1, 1, 1, 1), texture(depth), webglDepthRead);

    const mesh = new Mesh(new PlaneGeometry(), material);
    const scene = new Scene();
    scene.add(mesh);
    mesh.updateMatrixWorld();
    camera.updateMatrixWorld();

    const builder = renderer.backend.createNodeBuilder(mesh, renderer);
    Object.assign(builder, { scene, material, camera, object: mesh });
    builder.context.material = material;
    builder.context.device = renderer.backend.device;
    builder.context.renderer = renderer;
    builder.context.getAtmosphere = () => atmosphere;
    builder.build();
    return builder.fragmentShader;
}

describe("Local fog volumes shader", () => {
    for (const webglDepthRead of [false, true]) {
        it(`compiles with the UE integral stages (webglDepthRead=${webglDepthRead})`, () => {
            const wgsl = compileLocalFogShader(webglDepthRead);
            assert.isAbove(wgsl.length, 0);

            // Named uniform slots reached the shader.
            for (const name of [
                "localFogVolumeCenters",
                "localFogVolumeInvTransforms",
                "localFogVolumeParams",
                "localFogVolumeParams2",
                "localFogVolumeAlbedos",
                "localFogVolumeEmissives",
                "localFogVolumeCount"
            ]) {
                assert.include(wgsl, name, `uniform ${name} sampled`);
            }

            // UE guards from LocalFogVolumeCommon.ush: the safe ray-dir
            // threshold before the height division, the `max(-80, …)` clamp
            // before exp, and the 3/4 sphere-integral factor.
            assert.include(wgsl, "0.0001", "SafeDirThreshold");
            assert.include(wgsl, "-80.0", "F0 clamp");
            assert.include(wgsl, "0.75", "3/4 radial integral factor");

            // Both optical depths combine through `T = 1 - (1-TR)(1-TH)` and
            // the final transmittance is exp(-(-log T) × radius).
            assert.include(wgsl, "log(", "OD = -log(T)");
            assert.isAtLeast(count(/\bexp\(/g, wgsl), 5, "exp stages of the port");

            // The HG phase keeps UE's full normalization (4π in the
            // denominator), called with the forward-lobe sign.
            assert.include(wgsl, "12.566370614359172 * pow(");

            // The instance loop is gated by the count uniform with a break.
            assert.include(wgsl, "break", "count-gated loop");

            // Sun illuminance product + sky radiance substitution context.
            for (const name of [
                "solarIrradiance",
                "luminanceScale",
                "altitudeCorrectionECEF",
                "sunDirectionECEF",
                "cameraPositionECEF",
                "matrixViewToECEF"
            ]) {
                assert.include(wgsl, name, `uniform ${name} sampled`);
            }
            // The sun product must READ solarIrradiance, not only declare it.
            assert.isAtLeast(count(/\bsolarIrradiance\b/g, wgsl), 2);
        });
    }

    it("keeps the raw HG lobe (no saturate on the sun cosine)", () => {
        const wgsl = compileLocalFogShader(false);
        assert.notMatch(wgsl, /clamp\(\s*dot\(/);
    });
});

describe("Local fog volume ordering", () => {
    const make = (x: number, sortPriority = 0) => ({
        centerECEF: { x, y: 0, z: 0 },
        sortPriority
    });

    it("sorts lower sortPriority first (farther), then farther distance first", () => {
        const near = make(10, 0);
        const far = make(100, 0);
        const highPriority = make(50, 5);
        const ordered = orderLocalFogVolumes([near, highPriority, far], { x: 0, y: 0, z: 0 }, 8);
        // Priority field is UE's proxy (127 - priority): the volume with the
        // lowest theme priority comes first; within equal priority the
        // farthest comes first (back-to-front compositing order).
        assert.deepEqual(ordered, [far, near, highPriority]);
    });

    it("keeps the nearest instances when the capacity is exceeded", () => {
        const near = make(1);
        const mid = make(2);
        const far = make(3);
        const ordered = orderLocalFogVolumes([near, mid, far], { x: 0, y: 0, z: 0 }, 2);
        // Descending key puts far first; UE discards the head, keeping the
        // last `capacity` entries.
        assert.deepEqual(ordered, [mid, near]);
    });

    it("breaks exact ties by descending instance index (UE's packed key)", () => {
        const first = make(5);
        const second = make(5);
        assert.deepEqual(orderLocalFogVolumes([first, second], null, 8), [second, first]);
    });

    it("clamps priorities into the int8 range before packing", () => {
        // -1000 behaves like -127; 1000 like 127.
        const low = make(1, -1000);
        const high = make(2, 1000);
        // low priority sorts first regardless of the farther distance.
        assert.deepEqual(orderLocalFogVolumes([high, low], null, 8), [low, high]);
    });
});

describe("Local fog volume uniform refresh", () => {
    it("packs the ordered instances into the slots and writes the count", () => {
        const makeUniforms = (capacity: number): any => ({
            centers: { array: Array.from({ length: capacity }, () => new Vector3()) },
            invTransforms: { array: Array.from({ length: capacity }, () => new Matrix4()) },
            params: { array: Array.from({ length: capacity }, () => new Vector4()) },
            params2: { array: Array.from({ length: capacity }, () => new Vector4()) },
            albedos: { array: Array.from({ length: capacity }, () => new Vector3()) },
            emissives: { array: Array.from({ length: capacity }, () => new Vector3()) },
            count: { value: -1 }
        });
        const instance = (x: number, priority: number) => ({
            centerECEF: new Vector3(x, 0, 0),
            invTransform: new Matrix4().makeScale(1 / 100, 1 / 100, 1 / 100),
            radialFogDensity: 0.002,
            heightFogDensity: 0.001,
            safeFalloff: 10,
            heightFogOffset: 0,
            startDistance: 0,
            radius: 100,
            phaseG: 0.2,
            sortPriority: priority,
            albedo: new Vector3(1, 1, 1),
            emissive: new Vector3(0, 0, 0)
        });

        const uniforms = makeUniforms(LOCAL_FOG_VOLUME_MAX);
        refreshLocalFogVolumeUniforms(
            [instance(10, 0), instance(100, 0)],
            { x: 0, y: 0, z: 0 },
            uniforms
        );

        assert.equal(uniforms.count.value, 2);
        // The farther volume was packed first.
        assert.equal(uniforms.centers.array[0].x, 100);
        assert.equal(uniforms.centers.array[1].x, 10);
        assert.deepEqual(
            [uniforms.params.array[0].x, uniforms.params.array[0].y, uniforms.params.array[0].z],
            [0.002, 0.001, 10]
        );
        assert.deepEqual(
            [uniforms.params2.array[0].x, uniforms.params2.array[0].y, uniforms.params2.array[0].z],
            [0, 100, 0.2]
        );
    });
});
