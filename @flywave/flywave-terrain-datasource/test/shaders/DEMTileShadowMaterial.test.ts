/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { BufferAttribute, BufferGeometry, NodeMaterial, WebGPURenderer } from "three/webgpu";

import {
    acquireDEMTileBaseMaterial,
    DEMTileBaseMaterial,
    defaultDEMTileBaseMaterial
} from "../../src/dem-terrain/DEMTileLayerMaterial";
import { HeightMapTileLoader } from "../../src/dem-terrain/TerrainTileLoader";

/**
 * Regression guard for the per-tile shadow-pass TSL rebuilds.
 *
 * three's shadow pass substitutes one shared `ShadowMaterial` (a plain
 * NodeMaterial) as `scene.overrideMaterial`, and per draw it derives the
 * object material's shadow nodes in `Renderer._getShadowNodes`, cached per
 * material + version. `NodeMaterial.customProgramCacheKey()` hashes node
 * identities, so a DEM base material *per tile* gives every tile a unique
 * shadow-material cache key: `NodeManager.nodeBuilderCache` misses and each
 * newly streamed terrain tile pays a full TSL graph build (~5 ms) inside the
 * shadow pass. This was the dominant main-thread cost while moving the
 * camera (trace: `NodeBuilder.build` under
 * `_getShadowRenderObjectFunction`).
 *
 * Sharing one base material instance fixes it — these tests pin both the
 * mechanism and the wiring (`HeightMapTileLoader` must hand out the shared
 * instance).
 */

/**
 * Minimal renderer stand-in: `_getShadowNodes` only needs its per-material
 * cache. One deriver = one renderer = one `_cacheShadowNodes`, mirroring a
 * single live renderer (same material + version → same derived graph).
 */
function createShadowDeriver(): (material: any) => { colorNode: any } {
    const renderer = Object.create(WebGPURenderer.prototype) as any;
    renderer._cacheShadowNodes = new WeakMap();
    return material => renderer._getShadowNodes(material);
}

/** The cache key three would use for the shadow override material. */
function shadowProgramKey(shadowColorNode: any): string {
    const override = new NodeMaterial();
    override.colorNode = shadowColorNode;
    return override.customProgramCacheKey();
}

describe("DEM tile base material / shadow pass", () => {
    it("per-tile instances derive distinct shadow graphs (the rebuild trigger)", () => {
        const tileA = new DEMTileBaseMaterial();
        const tileB = new DEMTileBaseMaterial();
        const derive = createShadowDeriver();

        // The TSL graphs themselves are module singletons…
        expect(tileA.colorNode).to.equal(tileB.colorNode);

        // …but three derives the shadow color node per material instance.
        const shadowA = derive(tileA).colorNode;
        const shadowB = derive(tileB).colorNode;
        expect(shadowA).not.to.equal(shadowB);

        // Distinct node identities → distinct material cache keys → one
        // NodeBuilder build per tile in the shadow pass.
        expect(shadowProgramKey(shadowA)).not.to.equal(shadowProgramKey(shadowB));
    });

    it("the shared base material derives one shadow graph for every tile", () => {
        expect(acquireDEMTileBaseMaterial()).to.equal(defaultDEMTileBaseMaterial);
        expect(acquireDEMTileBaseMaterial()).to.equal(acquireDEMTileBaseMaterial());

        const derive = createShadowDeriver();
        const first = derive(defaultDEMTileBaseMaterial).colorNode;
        const second = derive(defaultDEMTileBaseMaterial).colorNode;
        expect(first).to.equal(second);
        expect(shadowProgramKey(first)).to.equal(shadowProgramKey(second));
    });

    it("HeightMapTileLoader hands every base tile the shared material", () => {
        // createLayerMesh only needs the data source's castShadow flag.
        const loader = Object.create(HeightMapTileLoader.prototype) as HeightMapTileLoader;
        (loader as unknown as { dataSource: unknown }).dataSource = { castShadow: true };

        const geometry = new BufferGeometry();
        geometry.setAttribute("position", new BufferAttribute(new Float32Array(12), 3));
        const state = {
            geometryRef: geometry,
            tileKey: { level: 0, row: 0, column: 0 },
            isHeightFading: false,
            currentTile: null,
            updateFrame() {},
            writeTo() {},
            pinFadeResource() {},
            unpinFadeResource() {}
        };

        const mesh = (
            loader as unknown as {
                createLayerMesh: (state: unknown, target: unknown) => { material: unknown };
            }
        ).createLayerMesh(state, { key: "base", kind: "base" });

        expect(mesh.material).to.equal(defaultDEMTileBaseMaterial);
    });

    it("unloading a tile cannot dispose the shared material", () => {
        let disposed = 0;
        defaultDEMTileBaseMaterial.addEventListener("dispose", () => disposed++);
        defaultDEMTileBaseMaterial.dispose();
        expect(disposed).to.equal(0);

        // A standalone instance still disposes normally.
        const standalone = new DEMTileBaseMaterial();
        let standaloneDisposed = 0;
        standalone.addEventListener("dispose", () => standaloneDisposed++);
        standalone.dispose();
        expect(standaloneDisposed).to.equal(1);
    });
});
