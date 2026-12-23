/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import { float, vec3 } from "three/tsl";
import { type Renderer, MeshStandardNodeMaterial, Texture } from "three/webgpu";

import { VsmDepthPrepass } from "../src/composing/vsm/VsmDepthPrepass";
import { createBillboardMaterial } from "../src/hlod/BillboardMaterialFactory";
import { createBillboardCardGeometry } from "../src/hlod/BillboardMath";
import { parseBillboardMeta } from "../src/hlod/BillboardMeta";
import { parseHlodManifest } from "../src/hlod/HlodManifest";
import { createDefaultHlodProxyFactories } from "../src/hlod/HlodProxyFactory";
import { billboardMetaJson } from "./HlodBillboardFixture";

function manifestJson(): Record<string, unknown> {
    return {
        version: 1,
        frame: { type: "cartesian", unit: "meter" },
        tileSize: 250,
        levels: [
            {
                id: "veg-l0",
                parent: null,
                tileSize: 250,
                minVisibleDistance: 0,
                fadeRange: 0
            }
        ],
        tiles: [
            {
                id: "veg-l0-0-0",
                levelId: "veg-l0",
                parentId: null,
                children: [],
                anchor: [0, 0, 0],
                bounds: { min: [-30, -30, 0], max: [30, 30, 30] },
                asset: "veg-l0/veg-l0-0-0.instances.json",
                type: "billboard-instanced"
            }
        ]
    };
}

describe("HLOD billboard-instanced integration", () => {
    it("accepts billboard-instanced in the manifest with an isomorphic tile shape", () => {
        const parsed = parseHlodManifest(manifestJson(), "test");
        assert.equal(parsed.tiles[0].type, "billboard-instanced");
        assert.equal(parsed.tiles[0].asset, "veg-l0/veg-l0-0-0.instances.json");
    });

    it("registers the billboard factory by default alongside impostor", () => {
        const factories = createDefaultHlodProxyFactories();
        const types = factories.map(f => f.type);
        assert.include(types, "billboard-instanced");
        assert.include(types, "impostor-instanced");
        assert.equal(types.length, 5);
        const factory = factories.find(f => f.type === "billboard-instanced");
        assert.isDefined(factory);
    });

    it("builds one InstancedMesh geometry with N(+1) cards and fadeable material", () => {
        const meta = parseBillboardMeta(billboardMetaJson(), "oak.billboard.json");
        const geo = createBillboardCardGeometry(meta);
        assert.equal(geo.positions.length / 3, 9 * 4);
        assert.equal(geo.indices.length, 9 * 6);
        const bundle = createBillboardMaterial({
            meta,
            colorOpacity: new Texture(),
            normalRoughness: new Texture(),
            subsurface: null
        });
        assert.strictEqual(bundle.material.castShadowPositionNode, bundle.material.positionNode);
        bundle.setFade(0.5, true);
        assert.equal(bundle.material.side, 0); // FrontSide (twoSided=false)
        bundle.dispose();
    });

    it("VSM depth material copies castShadowPositionNode for billboard WPO", () => {
        const source = new MeshStandardNodeMaterial();
        source.positionNode = vec3(1, 2, 3);
        source.castShadowPositionNode = vec3(4, 5, 6);
        source.opacityNode = float(1);
        source.alphaTestNode = float(0.5);
        const vsm = new VsmDepthPrepass({} as Renderer);
        const depth = vsm.getDepthMaterialFor(source);
        assert.strictEqual(depth.positionNode, source.castShadowPositionNode);
        assert.strictEqual(depth.castShadowPositionNode, source.castShadowPositionNode);
        assert.strictEqual(depth.opacityNode, source.opacityNode);
        assert.strictEqual(depth.alphaTestNode, source.alphaTestNode);
    });
});
