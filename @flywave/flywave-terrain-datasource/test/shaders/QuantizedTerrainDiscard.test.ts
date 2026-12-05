/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { Discard, float, vec4 } from "three/tsl";
import {
    BufferAttribute,
    BufferGeometry,
    Mesh,
    type Node,
    NodeMaterial,
    PerspectiveCamera,
    Scene,
    WebGPURenderer
} from "three/webgpu";

import { QuantizedMeshMaterial } from "../../src/quantized-terrain/quantized-mesh/QuantizedMeshMaterial";
import { HeightMapShader } from "../../src/terrain-processor/shaders/HeightMapShader";

/**
 * Offline fragment-shader build for a node material, following the stub
 * renderer recipe from the atmosphere CloudResolveNodes test: three's node
 * builder only needs a stub canvas and generate-time context to emit WGSL —
 * no GPU device.
 *
 * `console.error` is captured during the build because three does not throw
 * on a broken node graph: an empty snippet is replaced by a constant
 * (`TSL: Invalid generated code, expected a "vec4"`) and the shader silently
 * loses the failed sub-graph. Both the absence of TSL errors and the presence
 * of the discard statement are asserted, so neither failure mode can return.
 *
 * Regression context: the quantized terrain materials used to place the void
 * `Discard()` expression inside a `select()` VALUE branch
 * (`cond.select(Discard(), color)`). Building that graph against the vec4
 * colour output emitted the TSL error above (observed on the WebGL backend,
 * terrain-quantized-mesh example) and dropped the discard entirely, so
 * fallback ancestor tiles stopped clipping to their window.
 */

const QUAD_POSITIONS = new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]);
const QUAD_UVS = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
const QUAD_NORMALS = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
const QUAD_INDEX = [0, 1, 2, 2, 1, 3];

/**
 * The offline recipe reaches through the public `Backend` type for
 * `createNodeBuilder` / `device`, which only the concrete backends declare.
 */
function offlineBackend(renderer: WebGPURenderer): any {
    return renderer.backend;
}

interface BuildResult {
    wgsl: string;
    errors: string[];
}

function buildFragmentShader(
    material: NodeMaterial,
    scalarAttributes: Record<string, number>
): BuildResult {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(QUAD_POSITIONS, 3));
    geometry.setAttribute("uv", new BufferAttribute(QUAD_UVS, 2));
    geometry.setAttribute("normal", new BufferAttribute(QUAD_NORMALS, 3));
    for (const [name, itemSize] of Object.entries(scalarAttributes)) {
        geometry.setAttribute(name, new BufferAttribute(new Float32Array(4 * itemSize), itemSize));
    }
    geometry.setIndex(QUAD_INDEX);

    // Offline build: see the atmosphere CloudResolveNodes test for the recipe.
    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    };
    const renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement });
    renderer.hasFeature = () => false;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };

    const scene = new Scene();
    const camera = new PerspectiveCamera();
    const mesh = new Mesh(geometry, material);
    scene.add(mesh);
    mesh.updateMatrixWorld();
    camera.updateMatrixWorld();

    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
        errors.push(args.map(arg => String(arg)).join(" | "));
    };
    let fragmentShader = "";
    try {
        const builder = offlineBackend(renderer).createNodeBuilder(mesh, renderer);
        Object.assign(builder, { scene, material, camera, object: mesh });
        builder.context.material = material;
        builder.context.device = offlineBackend(renderer).device;
        builder.context.renderer = renderer;
        builder.build();
        fragmentShader = builder.fragmentShader;
    } finally {
        console.error = originalError;
    }
    return { wgsl: fragmentShader, errors };
}

function tslErrors(errors: string[]): string[] {
    return errors.filter(error => error.includes("TSL"));
}

/** Same offline build, but code-generating for the WebGL backend. */
function buildFragmentShaderWebGL(material: NodeMaterial): BuildResult {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(QUAD_POSITIONS, 3));
    geometry.setAttribute("uv", new BufferAttribute(QUAD_UVS, 2));
    geometry.setAttribute("normal", new BufferAttribute(QUAD_NORMALS, 3));
    geometry.setAttribute("webMercatorY", new BufferAttribute(new Float32Array(4), 1));
    geometry.setIndex(QUAD_INDEX);

    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    };
    const renderer = new WebGPURenderer({
        canvas: canvas as unknown as HTMLCanvasElement,
        forceWebGL: true
    });
    renderer.hasFeature = () => false;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };

    const scene = new Scene();
    const camera = new PerspectiveCamera();
    const mesh = new Mesh(geometry, material);
    scene.add(mesh);
    mesh.updateMatrixWorld();
    camera.updateMatrixWorld();

    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
        errors.push(args.map(arg => String(arg)).join(" | "));
    };
    let fragmentShader = "";
    try {
        const builder = offlineBackend(renderer).createNodeBuilder(mesh, renderer);
        Object.assign(builder, { scene, material, camera, object: mesh });
        builder.context.material = material;
        builder.context.renderer = renderer;
        builder.build();
        fragmentShader = builder.fragmentShader;
    } finally {
        console.error = originalError;
    }
    return { wgsl: fragmentShader, errors };
}

describe("quantized terrain discard graphs", () => {
    it("QuantizedMeshMaterial builds clean and keeps the clip-window discard", function () {
        const material = new QuantizedMeshMaterial({
            wireframe: false,
            transparent: false
        });
        const { wgsl, errors } = buildFragmentShader(material, { webMercatorY: 1 });
        const failures = tslErrors(errors);
        expect(failures, failures.join("\n")).to.have.length(0);
        // The clip branch must survive as a real discard, not a const fallback.
        expect(wgsl).to.include("discard");
    });

    it("HeightMapShader (stratum) builds clean and keeps the face discard", function () {
        const material = new HeightMapShader("stratum");
        const { wgsl, errors } = buildFragmentShader(material, {
            altitude: 1,
            faceType: 1,
            webMercatorY: 1
        });
        const failures = tslErrors(errors);
        expect(failures, failures.join("\n")).to.have.length(0);
        expect(wgsl).to.include("discard");
    });

    it("HeightMapShader (quantized) builds clean without a discard", function () {
        const material = new HeightMapShader("quantized");
        const { wgsl, errors } = buildFragmentShader(material, {
            altitude: 1,
            webMercatorY: 1
        });
        const failures = tslErrors(errors);
        expect(failures, failures.join("\n")).to.have.length(0);
        // The quantized variant paints every fragment; no discard expected.
        expect(wgsl).to.not.include("discard");
    });

    it("QuantizedMeshMaterial emits a guarded discard in WebGL GLSL too", function () {
        // The bug surfaced on the WebGL backend, so guard its GLSL codegen
        // as well: the clip branch must compile to a real `discard` statement.
        const material = new QuantizedMeshMaterial({
            wireframe: false,
            transparent: false
        });
        const { wgsl, errors } = buildFragmentShaderWebGL(material);
        expect(tslErrors(errors), tslErrors(errors).join("\n")).to.have.length(0);
        expect(wgsl).to.include("discard");
    });

    it("sentinel: a void Discard inside a select() value branch trips the TSL guard", function () {
        // Documents the exact legacy pattern this suite exists to prevent:
        // `cond.select(Discard(), color)` emits
        // `TSL: Invalid generated code, expected a "vec4"` and silently drops
        // the discard. If a future three.js makes this pattern legal, this
        // sentinel fails and both the guard and this comment must be revisited.
        const material = new NodeMaterial();
        material.colorNode = float(1)
            .greaterThan(float(0))
            .select(Discard(), vec4(0.5)) as unknown as Node<"vec4">;
        const { errors } = buildFragmentShader(material, {});
        expect(
            errors.some(error => error.includes("Invalid generated code")),
            errors.join("\n")
        ).to.be.true;
    });
});
