/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Nanite software-raster depth export tests (VSM pre-pass T2a).
 *
 * The real Nanite pipeline is not instantiated; the discovery/grouping/material
 * swap contract is tested with fake `nanite-resolve-*` meshes that carry a
 * `depthNode`, exactly the fields the export material copies. A render-level case
 * proves the exported depth reaches the pre-pass target and triggers the mesh's
 * `onBeforeRender` (the real hook that dispatches the Nanite raster compute).
 *
 * Visual acceptance against a real Nanite asset is deferred to integration.
 */

import { assert } from "chai";
import { float, vec4 } from "three/tsl";
import {
    DoubleSide,
    Mesh,
    NodeMaterial,
    OrthographicCamera,
    PlaneGeometry,
    Scene
} from "three/webgpu";

import type { IVsmScenePass } from "../src/composing/vsm/VsmDepthPrepass";
import { VsmDepthPrepass } from "../src/composing/vsm/VsmDepthPrepass";
import { VsmNaniteDepthExport } from "../src/composing/vsm/VsmNaniteDepthExport";
import {
    type IVsmTestContext,
    createVsmDepthTestContext,
    disposeVsmDepthTestContext,
    readTextureChannelR,
    waitForGpu
} from "./VsmDepthPrepassTestUtils";

function resolveMaterial(index: number): NodeMaterial {
    const material = new NodeMaterial();
    material.name = `test-resolve-${index}`;
    material.vertexNode = vec4(0, 0, 0, 1);
    material.depthNode = float(0.5);
    material.side = DoubleSide;
    return material;
}

function fakeScenePass(): IVsmScenePass {
    return {
        options: { samples: 0 },
        renderTarget: { samples: 0 },
        getResolutionScale: () => 1,
        getTextureNode: () => ({ value: null })
    };
}

describe("VsmNaniteDepthExport", function () {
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

    it("groups resolve meshes by geometry, swaps one representative, and restores", () => {
        const exporter = new VsmNaniteDepthExport();
        const scene = new Scene();
        const geometryA = new PlaneGeometry(1, 1);
        const geometryB = new PlaneGeometry(2, 2);
        const materials = [0, 1, 2].map(index => resolveMaterial(index));

        const meshA0 = new Mesh(geometryA, materials[0]);
        meshA0.name = "nanite-resolve-0";
        const meshA1 = new Mesh(geometryA, materials[1]);
        meshA1.name = "nanite-resolve-1";
        const meshB = new Mesh(geometryB, materials[2]);
        meshB.name = "nanite-resolve-2";
        scene.add(meshA0, meshA1, meshB);

        const state = exporter.begin(scene);
        try {
            assert.strictEqual(state.meshCount, 3);
            assert.strictEqual(state.groupCount, 2);
            assert.strictEqual(state.visibleMeshCount, 2);

            const representativeMaterial = meshA0.material as NodeMaterial;
            assert.notStrictEqual(representativeMaterial, materials[0]);
            assert.isTrue(exporter.isExportMaterial(representativeMaterial));
            assert.isFalse(exporter.isExportMaterial(materials[0]));
            assert.strictEqual(representativeMaterial.colorWrite, false);
            assert.strictEqual(representativeMaterial.depthWrite, true);
            assert.strictEqual(representativeMaterial.allowOverride, false);
            assert.strictEqual(representativeMaterial.side, DoubleSide);
            assert.strictEqual(representativeMaterial.vertexNode, materials[0].vertexNode);
            assert.strictEqual(representativeMaterial.depthNode, materials[0].depthNode);

            assert.isFalse(
                meshA1.visible,
                "non-representative mesh of the same geometry must hide"
            );
            assert.strictEqual(meshA1.material, materials[1]);
            assert.isTrue(meshB.visible, "the single mesh of another geometry stays visible");
            assert.isTrue(exporter.isExportMaterial(meshB.material));
            assert.isTrue(exporter.active);
        } finally {
            state.restore();
        }

        assert.isFalse(exporter.active);
        assert.strictEqual(meshA0.material, materials[0]);
        assert.isTrue(meshA1.visible);
        assert.strictEqual(meshA1.material, materials[1]);
        assert.strictEqual(meshB.material, materials[2]);
        assert.isTrue(meshB.visible);
        exporter.dispose();
    });

    it("writes the resolve depthNode into the pre-pass and restores after render", async () => {
        const ctx = context!;
        const scene = new Scene();
        const material = new NodeMaterial();
        material.depthNode = float(0.25);
        const mesh = new Mesh(new PlaneGeometry(4, 4), material);
        mesh.name = "nanite-resolve-0";
        let beforeRenderCalls = 0;
        mesh.onBeforeRender = () => {
            beforeRenderCalls++;
        };
        scene.add(mesh);

        const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
        camera.position.set(0, 0, 5);
        camera.updateProjectionMatrix();
        camera.updateMatrixWorld(true);

        const prepass = new VsmDepthPrepass(ctx.renderer);
        try {
            prepass.renderFrame(scene, camera, undefined, fakeScenePass());
            await waitForGpu(ctx.device);

            assert.strictEqual(beforeRenderCalls, 1, "resolve mesh onBeforeRender must fire");
            assert.strictEqual(mesh.material, material, "material restored");
            assert.isTrue(mesh.visible);
            assert.isTrue(prepass.depthSource.valid);

            const size = 96;
            const rgba = await readTextureChannelR(
                ctx.renderer,
                prepass.depthSource.texture!,
                size,
                size
            );
            let mismatches = 0;
            for (let i = 0; i < rgba.length; i += 4) {
                if (Math.abs(rgba[i] - 0.25) > 1e-6) mismatches++;
            }
            assert.strictEqual(mismatches, 0, `${mismatches} texels did not receive depth 0.25`);
            await new Promise(resolve => setTimeout(resolve, 20));
            ctx.errors.assertNone("Nanite depth export");
        } finally {
            prepass.dispose();
        }
    });
});
