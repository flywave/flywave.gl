/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import { float, vec3 } from "three/tsl";
import { EqualDepth, MeshStandardNodeMaterial, type Renderer } from "three/webgpu";

import { createDepthPrePassMaterial } from "../src/DepthPrePass";
import { VsmDepthPrepass } from "../src/composing/vsm/VsmDepthPrepass";
import { parseHlodManifest } from "../src/hlod/HlodManifest";
import { createDefaultHlodProxyFactories } from "../src/hlod/HlodProxyFactory";

describe("HLOD impostor-instanced integration", () => {
    it("accepts the impostor-instanced tile type in the manifest", () => {
        const manifest = {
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
                    type: "impostor-instanced"
                }
            ]
        };
        const parsed = parseHlodManifest(manifest, "test");
        assert.equal(parsed.tiles[0].type, "impostor-instanced");
    });

    it("registers the impostor factory by default with frag-depth", () => {
        const factories = createDefaultHlodProxyFactories();
        const types = factories.map(f => f.type);
        assert.include(types, "impostor-instanced");
        assert.equal(types.length, 4);
        const factory = factories.find(f => f.type === "impostor-instanced");
        assert.isDefined(factory);
    });

    it("VSM depth material copies and prefers castShadowPositionNode", () => {
        const source = new MeshStandardNodeMaterial();
        source.positionNode = vec3(1, 2, 3);
        source.castShadowPositionNode = vec3(4, 5, 6);
        source.opacityNode = float(1);
        source.alphaTestNode = float(0.5);
        const vsm = new VsmDepthPrepass({} as Renderer);
        const depth = vsm.getDepthMaterialFor(source);
        assert.strictEqual(depth.positionNode, source.castShadowPositionNode);
        assert.strictEqual(depth.castShadowPositionNode, source.castShadowPositionNode);
        assert.equal(depth.depthNode, null);
        assert.strictEqual(depth.opacityNode, source.opacityNode);
        assert.strictEqual(depth.alphaTestNode, source.alphaTestNode);
        // Repeated query must reuse the cached material with the same signature.
        assert.strictEqual(vsm.getDepthMaterialFor(source), depth);
    });

    it("DepthPrePass clone preserves depthNode for bit-identical EqualDepth", () => {
        const source = new MeshStandardNodeMaterial();
        const depthNode = vec3(0).x.add(0.5);
        source.depthNode = depthNode;
        const prepass = createDepthPrePassMaterial(source);
        // Both passes evaluate the same node graph; EqualDepth in the color
        // pass therefore matches the LessDepth prepass bit-for-bit.
        assert.strictEqual((prepass as MeshStandardNodeMaterial).depthNode, source.depthNode);
        assert.isTrue((prepass as MeshStandardNodeMaterial).depthWrite);
        assert.isFalse(source.depthWrite);
        assert.equal(source.depthFunc, EqualDepth);
    });
});
