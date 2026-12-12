/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import type { NaniteAsset, NaniteLoader } from "../src/composing/nanite/NaniteLoader";
import { parseHlodManifest } from "../src/hlod/HlodManifest";
import { NaniteInstancedHlodProxyFactory } from "../src/hlod/HlodProxyFactory";

describe("HLOD nanite-instanced", () => {
    it("accepts the nanite-instanced tile type", () => {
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
                    bounds: { min: [-10, -10, 0], max: [10, 10, 20] },
                    asset: "veg-l0/veg-l0-0-0.instances.json",
                    type: "nanite-instanced",
                    triangles: 20000,
                    materials: 2,
                    bytes: 1234
                }
            ]
        };
        const parsed = parseHlodManifest(manifest, "test");
        assert.equal(parsed.tiles[0].type, "nanite-instanced");
    });

    it("mounts one NaniteMesh per instance and releases the shared asset once", async () => {
        const payload = {
            version: 1,
            assets: [
                {
                    species: "tree1",
                    asset: "veg-l0-0-0/species-0.nanite",
                    triangles: 10000,
                    materials: 2,
                    bounds: { min: [-1, -1, 0], max: [1, 1, 4] },
                    instances: [
                        {
                            translation: [1, 2, 3],
                            rotation: [0, 0, 0, 1],
                            scale: [1, 1, 1]
                        },
                        {
                            translation: [4, 5, 6],
                            rotation: [0, 0, 0, 1],
                            scale: [2, 2, 2]
                        },
                        {
                            translation: [7, 8, 9],
                            rotation: [0, 0, 0, 1],
                            scale: [1, 1, 1]
                        }
                    ]
                }
            ]
        };

        const released: NaniteAsset[] = [];
        const loaded: string[] = [];
        const asset = {
            url: "http://example.test/veg-l0-0-0/species-0.nanite",
            container: { dispose(): void {} }
        } as unknown as NaniteAsset;
        const loader = {
            async loadAsset(url: string): Promise<NaniteAsset> {
                loaded.push(url);
                return asset;
            },
            releaseAsset(target: NaniteAsset): void {
                released.push(target);
            }
        } as unknown as NaniteLoader;

        const factory = new NaniteInstancedHlodProxyFactory({ loader });

        const originalFetch = globalThis.fetch;
        globalThis.fetch = (async () =>
            new Response(JSON.stringify(payload), {
                status: 200,
                headers: { "Content-Type": "application/json" }
            })) as typeof fetch;
        try {
            const proxy = await factory.load({
                tileId: "veg-l0-0-0",
                levelId: "veg-l0",
                type: "nanite-instanced",
                assetUrl: "http://example.test/veg-l0/veg-l0-0-0.instances.json"
            });

            assert.equal(loaded.length, 1);
            assert.deepEqual(loaded[0], "http://example.test/veg-l0/veg-l0-0-0/species-0.nanite");
            assert.equal(proxy.object.children.length, 3);

            const [first, second] = proxy.object.children;
            assert.closeTo(first.position.x, 1, 1e-9);
            assert.closeTo(first.position.y, 2, 1e-9);
            assert.closeTo(first.position.z, 3, 1e-9);
            assert.closeTo(second.position.z, 6, 1e-9);
            assert.closeTo(second.scale.x, 2, 1e-9);

            // Shared species assets: opacity is visibility-only until
            // per-instance opacity is ported (UE fades per component).
            proxy.setOpacity(0);
            assert.isFalse(proxy.object.visible);
            proxy.setOpacity(1);
            assert.isTrue(proxy.object.visible);

            proxy.dispose();
            assert.equal(released.length, 1);
            assert.equal(proxy.object.children.length, 0);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});
