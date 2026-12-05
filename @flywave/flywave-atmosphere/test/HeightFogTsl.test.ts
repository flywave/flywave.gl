/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import {
    Compatibility,
    DepthTexture,
    GreaterEqualCompare,
    Matrix4,
    Mesh,
    NodeMaterial,
    PerspectiveCamera,
    PlaneGeometry,
    RenderTarget,
    Scene,
    Vector2,
    Vector3,
    Vector4,
    WebGPURenderer
} from "three/webgpu";
import { texture, uniform, vec4 } from "three/tsl";

import { AtmosphereContext } from "../src/atmosphere/AtmosphereContext";
import {
    HEIGHT_FOG_SHADOW_TAPS,
    heightFog,
    refreshHeightFogCascadeBands,
    refreshHeightFogShadowMatrices
} from "../src/atmosphere/HeightFogTsl";

/**
 * Offline compile of the height-fog node (no GPU device; same recipe as the
 * cloud resolve / epipolar caster tests): the node graph must build into WGSL
 * with every stage of the UE-port math present — the exp2 line integral (ray
 * density, transmittance, directional attenuation), the HenyeyGreenstein phase
 * lobe, the named context uniforms, the sky blending path, and (with a CSM
 * node wired) the cascade compare sampling for shadow-carved fog.
 */

const count = (pattern: RegExp, text: string): number => (text.match(pattern) ?? []).length;

/** Fake CSM source: 4 cascades with seeded depth textures, gate open. */
function makeFakeCsm(): any {
    // ShadowNode sets a comparison function on its depth maps (reversed depth
    // → greater-equal), which is what turns `.compare()` into a hardware
    // comparison sample.
    const depthTextures = [0, 1, 2, 3].map(() => {
        const depthTexture = new DepthTexture(8, 8);
        depthTexture.compareFunction = GreaterEqualCompare;
        return depthTexture;
    });
    return {
        lights: depthTextures.map(depthTexture => ({
            shadow: {
                camera: { far: 3e5 },
                matrix: new Matrix4(),
                mapSize: { x: 8, y: 8 },
                normalBias: 2.5,
                map: { depthTexture }
            }
        })),
        cascades: 4,
        maxFar: 1e5,
        camera: { far: 3e5 },
        _cascades: [
            new Vector2(0, 0.25),
            new Vector2(0.25, 0.5),
            new Vector2(0.5, 0.75),
            new Vector2(0.75, 1)
        ],
        hasCastersNode: uniform(1, "float").setName("fogCasterGate")
    };
}

function compileFogShader(webglDepthRead: boolean, csm: any): string {
    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    };
    const renderer = new WebGPURenderer({ canvas });
    renderer.hasFeature = () => false;
    // WebGPU reports depth-compare support: `.compare()` becomes a hardware
    // comparison sample. Without it three falls back to texel loads.
    renderer.hasCompatibility = (feature: unknown) => feature === Compatibility.TEXTURE_COMPARE;
    // The engine's MapView runs reversed-depth; the sky gate branches on it.
    (renderer as unknown as { reversedDepthBuffer: boolean }).reversedDepthBuffer = true;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };
    (renderer as unknown as { _renderTarget: RenderTarget })._renderTarget = new RenderTarget(8, 8);

    const depth = new DepthTexture(8, 8);
    // Without a device, hand the backend the sample count it would read from
    // the GPU texture when the builder asks for the texture's dimension.
    renderer.backend.set(depth, { texture: { sampleCount: 1 } });
    for (const light of csm?.lights ?? []) {
        renderer.backend.set(light.shadow.map.depthTexture, { texture: { sampleCount: 1 } });
    }

    const camera = new PerspectiveCamera();
    const atmosphere = new AtmosphereContext();
    atmosphere.camera = camera;
    // The sky-lit colour path samples the atmosphere LUTs; offline there is no
    // device to (re)create them with, so keep the stub textures and register
    // them the same way.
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
    material.fragmentNode = heightFog(vec4(1, 1, 1, 1), texture(depth), webglDepthRead, csm);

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

describe("Height fog shader", () => {
    for (const webglDepthRead of [false, true]) {
        it(`compiles without a CSM input (webglDepthRead=${webglDepthRead})`, () => {
            const wgsl = compileFogShader(webglDepthRead, null);
            assert.isAbove(wgsl.length, 0);

            // The UE line integral appears in the ray-density term, the
            // transmittance and the directional attenuation.
            assert.isAtLeast(count(/\bexp2\(/g, wgsl), 3, "exp2 integral stages");
            // UE's raw HenyeyGreensteinPhase: one pow for the lobe denominator
            // (the 1/4π factor is part of the phase, not a normalization step).
            // UE's raw HenyeyGreensteinPhase: the 4π normalization is part of
            // the phase (`(1 - g²) / (4π (1 + g² - 2g·cosθ)^1.5)`), not a
            // separate peak-normalization step.
            assert.include(wgsl, "12.566370614359172 * pow(");
            assert.include(wgsl, "12.566", "HG 4π normalization");
            // UE FLT_EPSILON2 (0.01) switches the line integral to the Taylor
            // line. Both the threshold literal and its comparison are checked
            // so a revert to another epsilon cannot hide behind other 0.01s.
            // The Taylor switch compares |Falloff| against UE's FLT_EPSILON2
            // (the only `> 0.01` comparison in the shader).
            assert.include(wgsl, "> 0.01", "UE FLT_EPSILON2 comparison");
            // UE's exact guards (HeightFogCommon.ush / FogRendering.cpp): the
            // line-integral exponent floor `max(-127)`, the observer-height
            // clamp `FogHeight + 65536 cm`, and the ray-origin exponent clamp
            // [-125, +126]. They are the numerical-precision contract of the
            // ported code and must not be "improved" away.
            assert.include(wgsl, "127.0");
            assert.include(wgsl, "655.36");
            assert.include(wgsl, "125.0");
            assert.include(wgsl, "fogRayOriginTerms");
            // Second fog term (UE PERMUTATION_SUPPORT_FOG_SECOND_TERM): the
            // same UE guards once more for `FogData[1]` — the ray-origin
            // exponent clamp, the line-integral floor — under its own name.
            assert.include(wgsl, "fogRayOriginTermsSecond");
            // UE InitFogConstants: "Only limit the observer height to fog if
            // it has any density" — MaxObserverHeight starts at FLT_MAX, the
            // sentinel a fog without density leaves behind (first fog's own
            // cap, the second fog's cap seen from the first fog's plane, and
            // the mirrored pair for the second fog).
            assert.isAtLeast(
                count(/3\.4028234663852886e38/g, wgsl),
                4,
                "FLT_MAX observer-cap sentinels"
            );
            // exp2 uses: ray-origin density and the line-integral factor
            // `exp2(-Falloff)` of EACH fog (4), the fog transmittance and the
            // directional attenuation — UE's split form.
            assert.equal(count(/\bexp2\(/g, wgsl), 6, "UE split-form exp2 stages, both fogs");
            // Named context uniforms reached the shader.
            for (const name of [
                "heightFogParams",
                "heightFogParams2",
                "heightFogParams3",
                "heightFogSecondParams",
                "heightFogInscattering",
                "heightFogDirectional",
                "cameraHeight",
                "cameraPositionECEF",
                "matrixViewToECEF",
                "sunDirectionECEF",
                // Sky-lit colour path: sun illuminance product + the sky
                // radiance lookup (each uniform only enters through one of
                // the two).
                "solarIrradiance",
                "luminanceScale",
                "altitudeCorrectionECEF"
            ]) {
                assert.include(wgsl, name, `uniform ${name} sampled`);
            }
            // rsqrt/length guards against sky-adjacent garbage depth.
            assert.include(wgsl, "0.001");
            // No CSM wired: no cascade compare sampling.
            assert.equal(count(/textureSampleCompare/g, wgsl), 0);
        });
    }

    it("compiles with a CSM input: cascade compare sampling appears", () => {
        const csm = makeFakeCsm();
        const wgsl = compileFogShader(false, csm);
        // One compare sample per (tap, cascade): every cascade is sampled in
        // uniform flow and the depth band selects the result — once for the
        // first fog's taps and once for the second fog's (its taps sit behind
        // a uniform gate, but they are compiled in either way).
        assert.equal(
            count(/textureSampleCompare/g, wgsl),
            HEIGHT_FOG_SHADOW_TAPS * csm.cascades * 2,
            "tap × cascade compare samples, both fogs"
        );
        // The caster gate (a uniform in production) reaches the shader: without
        // it every tap of a no-caster frame would read shadowed.
        assert.include(wgsl, "fogCasterGate");
    });

    it("keeps the full HenyeyGreenstein lobe (cos sun is not saturated)", () => {
        const wgsl = compileFogShader(false, null);
        // `saturate()` lowers to clamp(·, 0, 1): the sun cosine feeding the
        // phase lobe must not be wrapped in it (UE's HG variant keeps the weak
        // backscatter).
        assert.notMatch(wgsl, /clamp\(\s*dot\(/);
        // The sun illuminance product is the only reader of `solarIrradiance`
        // in this shader (the uniform struct declaration always contains the
        // name; the READ must exist too).
        // The sun illuminance product is the only reader of `solarIrradiance`
        // in this shader; the uniform struct declaration alone contributes one
        // occurrence, so a real read makes it two.
        assert.isAtLeast(
            count(/\bsolarIrradiance\b/g, wgsl),
            2,
            "solarIrradiance read (declaration + use)"
        );
    });

    it("accepts live uniform objects as the color input", () => {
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
        (renderer as unknown as { _renderTarget: RenderTarget })._renderTarget = new RenderTarget(
            8,
            8
        );

        const depth = new DepthTexture(8, 8);
        renderer.backend.set(depth, { texture: { sampleCount: 1 } });
        const camera = new PerspectiveCamera();
        const atmosphere = new AtmosphereContext();
        atmosphere.camera = camera;
        // Offline LUT stub, same as compileFogShader().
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
        // The VRM chain hands the previous node's output — a uniform-backed
        // node here stands in for any Node<"vec4">.
        material.fragmentNode = heightFog(uniform(new Vector4(1, 1, 1, 1)), texture(depth), true);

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
        assert.isAbove(builder.fragmentShader.length, 0);
    });
});

describe("Height fog shadow refresh", () => {
    const WORLD_TO_UNIT = 1 / 6.4e6;
    const EPSILON = 1e-9;

    const assertClose = (actual: number, expected: number): void => {
        assert.closeTo(actual, expected, EPSILON * Math.max(1, Math.abs(expected)));
    };

    it("scales the cascade bands by far × worldToUnit and keeps missing cascades", () => {
        const bands = [new Vector2(), new Vector2(), new Vector2(9, 9)];
        refreshHeightFogCascadeBands(
            bands,
            [{ x: 0, y: 0.25 }, { x: 0.25, y: 0.5 }, null],
            8000,
            WORLD_TO_UNIT
        );
        assertClose(bands[0].x, 0);
        assertClose(bands[0].y, 0.25 * 8000 * WORLD_TO_UNIT);
        assertClose(bands[1].x, 0.25 * 8000 * WORLD_TO_UNIT);
        assertClose(bands[1].y, 0.5 * 8000 * WORLD_TO_UNIT);
        assert.deepEqual([bands[2].x, bands[2].y], [9, 9], "missing cascade untouched");
    });

    it("composes M_shadow × S(unitToWorld) × T(−cameraPosition + sun × normalBias)", () => {
        const shadowMatrix = new Matrix4().makeRotationY(0.3).setPosition(10, 20, 30);
        const matrices = [new Matrix4()];
        const cameraPositionECEF = new Vector3(1000, -2000, 3000);
        const sunDirectionECEF = new Vector3(1, 0, 0);
        const normalBias = 4;

        refreshHeightFogShadowMatrices(matrices, [{ matrix: shadowMatrix, normalBias }], {
            cameraPositionECEF,
            sunDirectionECEF,
            worldToUnit: WORLD_TO_UNIT
        });

        // A world (unit-space) point p maps exactly like: shift by the offset
        // in unit space (camera-centric + lift), back to metres, then through
        // the shadow matrix.
        const offsetUnit = cameraPositionECEF
            .clone()
            .negate()
            .addScaledVector(sunDirectionECEF, normalBias)
            .multiplyScalar(WORLD_TO_UNIT);
        for (const p of [new Vector3(0, 0, 0), new Vector3(3, -5, 7)]) {
            const expected = p
                .clone()
                .add(offsetUnit)
                .multiplyScalar(1 / WORLD_TO_UNIT)
                .applyMatrix4(shadowMatrix);
            const actual = p.clone().applyMatrix4(matrices[0]);
            assertClose(actual.x, expected.x);
            assertClose(actual.y, expected.y);
            assertClose(actual.z, expected.z);
        }
    });

    it("skips cascades whose shadow matrix is not ready yet", () => {
        const matrices = [new Matrix4().set(2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2)];
        refreshHeightFogShadowMatrices(matrices, [{ matrix: null, normalBias: 1 }], {
            cameraPositionECEF: null,
            sunDirectionECEF: null,
            worldToUnit: WORLD_TO_UNIT
        });
        assert.deepEqual(matrices[0].elements.slice(0, 4), [2, 0, 0, 0], "matrix left as is");
    });

    it("applies no lift when normalBias is not finite", () => {
        const shadowMatrix = new Matrix4();
        const matrices = [new Matrix4()];
        refreshHeightFogShadowMatrices(
            matrices,
            [{ matrix: shadowMatrix, normalBias: Number.NaN }],
            {
                cameraPositionECEF: new Vector3(0, 0, 0),
                sunDirectionECEF: new Vector3(0, 1, 0),
                worldToUnit: WORLD_TO_UNIT
            }
        );
        const p = new Vector3(1, 0, 0);
        assertClose(p.clone().applyMatrix4(matrices[0]).y, 0);
    });
});
