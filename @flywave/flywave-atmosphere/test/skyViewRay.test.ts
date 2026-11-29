/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { texture, vec4 } from "three/tsl";
import {
    Mesh,
    NodeMaterial,
    PerspectiveCamera,
    PlaneGeometry,
    RenderTarget,
    Scene,
    SphereGeometry,
    Texture,
    WebGPURenderer
} from "three/webgpu";

import { AerialPerspectiveNode } from "../src/atmosphere/AerialPerspectiveNode";
import { AtmosphereContext } from "../src/atmosphere/AtmosphereContext";
import { SkyNode } from "../src/atmosphere/SkyNode";

/**
 * Two things draw the sky with the same node class:
 *
 * - the scene background, a sphere around the camera: its view position is the ray;
 * - the sky branch of the aerial perspective, on a full-screen quad: the quad has to be
 *   unprojected with the scene camera, so the aerial perspective lends that sky node
 *   its own ray.
 *
 * The lending used to happen inside the surface branch, so as soon as the sky branch
 * was built first (2026-11-29: the lens flare stopped forcing the chain through an
 * off-screen pass) the sky node fell back to the sphere's direction on the quad and
 * the lower sky turned black. The converse mistake, unprojecting the sphere, was made
 * the same day while fixing it and flattened the sky of the backdrop. Both shaders are
 * compiled here offline to pin each to its own direction.
 */

const QUAD_RAY =
    "varyings.rayDirectionECEF = ( render.matrixViewToECEF * vec4<f32>( ( render.inverseProjectionMatrix * vec4<f32>( position, 1.0 ) ).xyz, 0.0 ) ).xyz;";
const SPHERE_RAY =
    "varyings.rayDirectionECEF = ( render.matrixViewToECEF * vec4<f32>( v_positionView, 0.0 ) ).xyz;";

/** The statements assigning `varyings.rayDirectionECEF` in a vertex stage. */
function rayAssignments(vertexShader: string): string[] {
    return vertexShader
        .split("\n")
        .filter(line => /varyings\.rayDirectionECEF\s*=/.test(line))
        .map(line => line.trim());
}

function compile(fragmentNode: unknown, geometry: PlaneGeometry | SphereGeometry): string {
    const atmosphere = new AtmosphereContext();
    const camera = new PerspectiveCamera();
    atmosphere.camera = camera;

    const material = new NodeMaterial();
    material.fragmentNode = fragmentNode;

    // Offline build: see the cloud resolve test.
    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    };
    const renderer = new WebGPURenderer({ canvas });
    renderer.hasFeature = () => false;
    renderer.hasCompatibility = () => false;
    // The sky samples the precomputed LUTs, whose setup probes the device features.
    (renderer.backend as unknown as { hasFeature: unknown }).hasFeature = () => false;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };
    (renderer as unknown as { _renderTarget: RenderTarget })._renderTarget = new RenderTarget(8, 8);

    const mesh = new Mesh(geometry, material);
    const scene = new Scene();
    scene.add(mesh);
    mesh.updateMatrixWorld();
    camera.updateMatrixWorld();

    const builder = renderer.backend.createNodeBuilder(mesh, renderer) as {
        vertexShader: string;
        context: Record<string, unknown>;
    };
    Object.assign(builder, { scene, material, camera, object: mesh });
    builder.context.material = material;
    builder.context.camera = camera;
    builder.context.device = renderer.backend.device;
    builder.context.renderer = renderer;
    builder.context.getAtmosphere = () => atmosphere;
    builder.build();
    return builder.vertexShader;
}

describe("sky view ray", () => {
    it("aerial perspective lends its sky the ray as soon as it is set up, before any build", () => {
        const atmosphere = new AtmosphereContext();
        atmosphere.camera = new PerspectiveCamera();
        const node = new AerialPerspectiveNode("CAMERA", vec4(0), texture(new Texture()), null);
        node._skyNode = new SkyNode("CAMERA");
        // Only what setup() reads before a shader is built.
        const builder = {
            contextNode: { value: { getAtmosphere: () => atmosphere } },
            renderer: { backend: { isWebGPUBackend: true }, reversedDepthBuffer: true }
        };

        node.setup(builder as never);

        // Independent of the order the branches end up being built in, the sky node
        // already holds this node's ray and never falls back to the sphere's.
        expect(node._rayDirectionECEF).to.not.equal(null);
        expect(node._skyNode._rayDirectionECEF).to.equal(node._rayDirectionECEF);
        expect(node._skyNode._cameraPositionUnit).to.equal(node._cameraPositionUnit);
    });

    it("scene background sphere: the view position of the sphere is the ray", () => {
        expect(rayAssignments(compile(new SkyNode("CAMERA"), new SphereGeometry()))).to.deep.equal([
            SPHERE_RAY
        ]);
    });

    it("aerial perspective on its quad: unprojects with the scene camera, exactly one ray", () => {
        const node = new AerialPerspectiveNode("CAMERA", vec4(0), texture(new Texture()), null);
        node._skyNode = new SkyNode("CAMERA");

        const vertexShader = compile(vec4(node, 1), new PlaneGeometry());

        // One varying for both the sky and the surface branch, and it is the
        // unprojected one: the sky node must never fall back to the sphere's ray.
        expect(rayAssignments(vertexShader)).to.deep.equal([QUAD_RAY]);
    });
});
