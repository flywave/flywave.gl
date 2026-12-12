/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    HlodManifestError,
    parseHlodManifest,
    resolveHlodAssetUrl
} from "../src/hlod/HlodManifest";

function validManifest(): Record<string, unknown> {
    return {
        version: 1,
        generatedAt: "2026-12-11T00:00:00Z",
        toolVersion: "0.1.0",
        frame: { type: "cartesian", unit: "meter" },
        tileSize: 200,
        levels: [
            {
                id: "veg-l0",
                parent: "veg-l1",
                tileSize: 200,
                minVisibleDistance: 260,
                fadeRange: 60
            },
            {
                id: "veg-l1",
                parent: null,
                tileSize: 400,
                minVisibleDistance: 900,
                fadeRange: 120
            }
        ],
        tiles: [
            {
                id: "veg-l1-0-0",
                levelId: "veg-l1",
                parentId: null,
                children: ["veg-l0-0-0", "veg-l0-0-1"],
                anchor: [100, 100, 0],
                bounds: { min: [-200, -200, 0], max: [200, 200, 14] },
                asset: "veg-l1/veg-l1-0-0.nanite",
                type: "nanite",
                triangles: 180000,
                materials: 2,
                bytes: 900000
            },
            {
                id: "veg-l0-0-0",
                levelId: "veg-l0",
                parentId: "veg-l1-0-0",
                children: [],
                anchor: [0, 0, 0],
                bounds: { min: [-100, -100, 0], max: [100, 100, 14] },
                asset: "veg-l0/veg-l0-0-0.glb",
                type: "glb",
                triangles: 120000,
                materials: 3,
                bytes: 12345678
            },
            {
                id: "veg-l0-0-1",
                levelId: "veg-l0",
                parentId: "veg-l1-0-0",
                children: [],
                anchor: [200, 0, 0],
                bounds: { min: [-100, -100, 0], max: [100, 100, 14] },
                asset: "veg-l0/veg-l0-0-1.glb",
                type: "glb",
                triangles: 100000,
                materials: 3,
                bytes: 10000000
            }
        ]
    };
}

function tilesOf(data: Record<string, unknown>): Array<Record<string, unknown>> {
    return data.tiles as Array<Record<string, unknown>>;
}

function tileOf(data: Record<string, unknown>, index: number): Record<string, unknown> {
    return tilesOf(data)[index];
}

function levelsOf(data: Record<string, unknown>): Array<Record<string, unknown>> {
    return data.levels as Array<Record<string, unknown>>;
}

function expectManifestError(
    run: () => void,
    expectedPath: string,
    expectedMessage: string
): HlodManifestError {
    let thrown: unknown;
    try {
        run();
    } catch (error) {
        thrown = error;
    }
    assert.instanceOf(thrown, HlodManifestError);
    const manifestError = thrown as HlodManifestError;
    assert.equal(manifestError.path, expectedPath);
    assert.include(manifestError.message, expectedMessage);
    return manifestError;
}

describe("HlodManifest", () => {
    describe("parseHlodManifest", () => {
        it("parses the flat contract fixture into typed levels and tiles", () => {
            const manifest = parseHlodManifest(validManifest(), "hlod.manifest.json");

            assert.equal(manifest.version, 1);
            assert.deepEqual(manifest.frame, { type: "cartesian", unit: "meter" });
            assert.equal(manifest.tileSize, 200);
            assert.equal(manifest.generatedAt, "2026-12-11T00:00:00Z");
            assert.equal(manifest.toolVersion, "0.1.0");

            assert.deepEqual(
                manifest.levels.map(level => level.id),
                ["veg-l0", "veg-l1"]
            );
            assert.equal(manifest.levels[0].parent, "veg-l1");
            assert.equal(manifest.levels[1].parent, null);
            assert.equal(manifest.levels[1].tileSize, 400);

            assert.lengthOf(manifest.tiles, 3);
            const root = manifest.tiles[0];
            assert.equal(root.levelId, "veg-l1");
            assert.isNull(root.parentId);
            assert.deepEqual(root.children, ["veg-l0-0-0", "veg-l0-0-1"]);
            assert.deepEqual(root.anchor, [100, 100, 0]);
            assert.deepEqual(root.bounds.min, [-200, -200, 0]);
            assert.deepEqual(root.bounds.max, [200, 200, 14]);
            assert.equal(root.type, "nanite");
            assert.equal(root.asset, "veg-l1/veg-l1-0-0.nanite");
            assert.equal(root.triangles, 180000);
            assert.equal(root.materials, 2);
            assert.equal(root.bytes, 900000);

            const leaf = manifest.tiles[1];
            assert.equal(leaf.levelId, "veg-l0");
            assert.equal(leaf.parentId, "veg-l1-0-0");
            assert.deepEqual(leaf.children, []);
        });

        it("canonicalises the level order to finest-first", () => {
            const data = validManifest();
            data.levels = [levelsOf(data)[1], levelsOf(data)[0]];

            const manifest = parseHlodManifest(data);

            assert.deepEqual(
                manifest.levels.map(level => level.id),
                ["veg-l0", "veg-l1"]
            );
        });

        it("rejects an unsupported manifest version", () => {
            const data = validManifest();
            data.version = 2;
            expectManifestError(
                () => parseHlodManifest(data, "m.json"),
                "version",
                "unsupported manifest version 2"
            );
        });

        it("rejects a non-integer manifest version", () => {
            const data = validManifest();
            data.version = "1";
            expectManifestError(() => parseHlodManifest(data), "version", "expected integer 1");
        });

        it("rejects a geodetic frame", () => {
            const data = validManifest();
            data.frame = { type: "geodetic", unit: "meter" };
            expectManifestError(
                () => parseHlodManifest(data),
                "frame.type",
                'expected "cartesian"'
            );
        });

        it("rejects a non-metre frame", () => {
            const data = validManifest();
            data.frame = { type: "cartesian", unit: "degree" };
            expectManifestError(() => parseHlodManifest(data), "frame.unit", 'expected "meter"');
        });

        it("rejects unknown frame fields (the old upAxis/datum fields)", () => {
            const data = validManifest();
            data.frame = { type: "cartesian", unit: "meter", upAxis: "z" };
            expectManifestError(
                () => parseHlodManifest(data),
                'frame["upAxis"]',
                'unsupported field "upAxis"'
            );
        });

        it("rejects unknown root fields", () => {
            const data = validManifest();
            data.origin = [0, 0, 0];
            expectManifestError(
                () => parseHlodManifest(data),
                "origin",
                'unsupported field "origin"'
            );
        });

        it("rejects the legacy layered schema", () => {
            const data = validManifest();
            data.layers = data.levels;
            delete data.levels;
            expectManifestError(
                () => parseHlodManifest(data),
                "layers",
                'unsupported field "layers"'
            );
        });

        it("rejects unknown level fields", () => {
            const data = validManifest();
            levelsOf(data)[0].cellSize = 200;
            expectManifestError(
                () => parseHlodManifest(data),
                'levels[0]["cellSize"]',
                'unsupported field "cellSize"'
            );
        });

        it("rejects unknown tile fields", () => {
            const data = validManifest();
            tileOf(data, 0).sourceHash = "sha256:abc";
            expectManifestError(
                () => parseHlodManifest(data),
                'tiles[0]["sourceHash"]',
                'unsupported field "sourceHash"'
            );
        });

        it("rejects unknown bounds fields", () => {
            const data = validManifest();
            tileOf(data, 0).bounds = { min: [-1, -1, -1], max: [1, 1, 1], center: [0, 0, 0] };
            expectManifestError(
                () => parseHlodManifest(data),
                'tiles[0].bounds["center"]',
                'unsupported field "center"'
            );
        });

        it("rejects an unsupported tile type with the tile path", () => {
            const data = validManifest();
            tileOf(data, 1).type = "coverage-card";
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[1].type",
                'unsupported tile type "coverage-card"'
            );
        });

        it("rejects a tile that references an undeclared level", () => {
            const data = validManifest();
            tileOf(data, 1).levelId = "veg-l9";
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[1].levelId",
                'unknown level reference "veg-l9"'
            );
        });

        it("rejects an unknown parent level", () => {
            const data = validManifest();
            levelsOf(data)[0].parent = "veg-missing";
            expectManifestError(
                () => parseHlodManifest(data),
                "levels[0].parent",
                'unknown parent level "veg-missing"'
            );
        });

        it("rejects a level without a parent field", () => {
            const data = validManifest();
            delete levelsOf(data)[0].parent;
            expectManifestError(
                () => parseHlodManifest(data),
                "levels[0].parent",
                "missing required field"
            );
        });

        it("rejects a parent cycle", () => {
            const data = validManifest();
            levelsOf(data)[1].parent = "veg-l0";
            expectManifestError(() => parseHlodManifest(data), "levels[0].parent", "parent cycle");
        });

        it("rejects duplicate level ids", () => {
            const data = validManifest();
            levelsOf(data)[1].id = "veg-l0";
            expectManifestError(
                () => parseHlodManifest(data),
                "levels[1].id",
                'duplicate level id "veg-l0"'
            );
        });

        it("rejects more than one coarsest level", () => {
            const data = validManifest();
            levelsOf(data)[0].parent = null;
            expectManifestError(
                () => parseHlodManifest(data),
                "levels",
                "expected exactly one coarsest level"
            );
        });

        it("rejects branching level chains", () => {
            const data = validManifest();
            levelsOf(data).push({
                id: "veg-l0b",
                parent: "veg-l1",
                tileSize: 200,
                minVisibleDistance: 260,
                fadeRange: 60
            });
            expectManifestError(
                () => parseHlodManifest(data),
                "levels[2].parent",
                "HLOD level chain must be linear"
            );
        });

        it("rejects distance bands that shrink towards the coarse level", () => {
            const data = validManifest();
            levelsOf(data)[1].minVisibleDistance = 200;
            expectManifestError(
                () => parseHlodManifest(data),
                "levels[1].minVisibleDistance",
                "distance bands must grow"
            );
        });

        it("rejects an empty level list", () => {
            const data = validManifest();
            data.levels = [];
            expectManifestError(
                () => parseHlodManifest(data),
                "levels",
                "expected at least one level"
            );
        });

        it("rejects a non-positive level tile size", () => {
            const data = validManifest();
            levelsOf(data)[0].tileSize = 0;
            expectManifestError(
                () => parseHlodManifest(data),
                "levels[0].tileSize",
                "expected a positive number"
            );
        });

        it("rejects a level tileSize that does not follow tileSize * 2^index", () => {
            const data = validManifest();
            levelsOf(data)[1].tileSize = 500;
            expectManifestError(
                () => parseHlodManifest(data),
                "levels[1].tileSize",
                "expected tileSize * 2^1 (400)"
            );
        });

        it("rejects a negative fade range", () => {
            const data = validManifest();
            levelsOf(data)[0].fadeRange = -1;
            expectManifestError(
                () => parseHlodManifest(data),
                "levels[0].fadeRange",
                "expected a non-negative number"
            );
        });

        it("rejects a non-positive manifest tile size", () => {
            const data = validManifest();
            data.tileSize = -200;
            expectManifestError(
                () => parseHlodManifest(data),
                "tileSize",
                "expected a positive number"
            );
        });

        it("rejects duplicate tile ids", () => {
            const data = validManifest();
            tileOf(data, 2).id = "veg-l0-0-0";
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[2].id",
                'duplicate tile id "veg-l0-0-0"'
            );
        });

        it("rejects a malformed anchor", () => {
            const data = validManifest();
            tileOf(data, 0).anchor = [0, 0];
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[0].anchor",
                "expected [x, y, z]"
            );
        });

        it("rejects a non-finite anchor component", () => {
            const data = validManifest();
            tileOf(data, 0).anchor = [0, Number.NaN, 0];
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[0].anchor[1]",
                "expected a finite number"
            );
        });

        it("rejects an inverted bounds box", () => {
            const data = validManifest();
            tileOf(data, 0).bounds = { min: [10, 0, 0], max: [0, 10, 10] };
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[0].bounds",
                "min[0] (10) exceeds max[0] (0)"
            );
        });

        it("rejects a missing asset", () => {
            const data = validManifest();
            delete tileOf(data, 0).asset;
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[0].asset",
                "expected a non-empty string"
            );
        });

        it("rejects a negative triangle count", () => {
            const data = validManifest();
            tileOf(data, 0).triangles = -1;
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[0].triangles",
                "expected a non-negative number"
            );
        });

        it("rejects a fractional byte count", () => {
            const data = validManifest();
            tileOf(data, 0).bytes = 1.5;
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[0].bytes",
                "expected a non-negative integer"
            );
        });

        it("rejects a missing children field", () => {
            const data = validManifest();
            delete tileOf(data, 0).children;
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[0].children",
                "expected an array"
            );
        });

        it("rejects a missing parentId field", () => {
            const data = validManifest();
            delete tileOf(data, 0).parentId;
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[0].parentId",
                "missing required field"
            );
        });

        it("rejects an unknown parent tile", () => {
            const data = validManifest();
            tileOf(data, 1).parentId = "veg-l1-9-9";
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[1].parentId",
                'unknown parent tile "veg-l1-9-9"'
            );
        });

        it("rejects a fine tile without a parent tile", () => {
            const data = validManifest();
            tileOf(data, 1).parentId = null;
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[1].parentId",
                "has no parent tile but level"
            );
        });

        it("rejects a parent tile of the wrong level", () => {
            const data = validManifest();
            tileOf(data, 1).parentId = "veg-l0-0-1";
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[1].parentId",
                'must have a parent tile of level "veg-l1"'
            );
        });

        it("rejects an unknown child tile", () => {
            const data = validManifest();
            tileOf(data, 0).children = ["veg-l0-0-0", "veg-l0-9-9"];
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[0].children",
                'unknown child tile "veg-l0-9-9"'
            );
        });

        it("rejects a child that points at another parent", () => {
            const data = validManifest();
            tileOf(data, 0).children = ["veg-l0-0-0"];
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[0].children",
                'lists "veg-l1-0-0" as its parent but is missing from children'
            );
        });

        it("rejects a child entry whose parentId points at another tile", () => {
            const data = validManifest();
            tilesOf(data).push({
                id: "veg-l1-1-0",
                levelId: "veg-l1",
                parentId: null,
                children: [],
                anchor: [500, 100, 0],
                bounds: { min: [-200, -200, 0], max: [200, 200, 14] },
                asset: "veg-l1/veg-l1-1-0.nanite",
                type: "nanite"
            });
            tileOf(data, 2).parentId = "veg-l1-1-0";
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[0].children",
                'children lists "veg-l0-0-1" but its parentId is "veg-l1-1-0"'
            );
        });

        it("rejects a duplicated child entry", () => {
            const data = validManifest();
            tileOf(data, 0).children = ["veg-l0-0-0", "veg-l0-0-0"];
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[0].children[1]",
                'duplicate child tile id "veg-l0-0-0"'
            );
        });

        it("rejects a tile listed as its own child", () => {
            const data = validManifest();
            tileOf(data, 0).children = ["veg-l1-0-0"];
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles[0].children",
                "cannot be its own child"
            );
        });

        it("rejects a manifest without tiles", () => {
            const data = validManifest();
            data.tiles = [];
            expectManifestError(
                () => parseHlodManifest(data),
                "tiles",
                "expected at least one tile"
            );
        });

        it("accepts a single-level manifest without optional statistics", () => {
            const data: Record<string, unknown> = {
                version: 1,
                frame: { type: "cartesian", unit: "meter" },
                tileSize: 200,
                levels: [
                    {
                        id: "veg-l0",
                        parent: null,
                        tileSize: 200,
                        minVisibleDistance: 260,
                        fadeRange: 60
                    }
                ],
                tiles: [
                    {
                        id: "veg-l0-0-0",
                        levelId: "veg-l0",
                        parentId: null,
                        children: [],
                        anchor: [0, 0, 0],
                        bounds: { min: [-100, -100, 0], max: [100, 100, 14] },
                        asset: "veg-l0/veg-l0-0-0.glb",
                        type: "glb"
                    }
                ]
            };

            const manifest = parseHlodManifest(data);

            assert.lengthOf(manifest.levels, 1);
            assert.lengthOf(manifest.tiles, 1);
            assert.isUndefined(manifest.tiles[0].triangles);
            assert.isUndefined(manifest.tiles[0].bytes);
        });
    });

    describe("resolveHlodAssetUrl", () => {
        it("resolves relative assets against the manifest URL", () => {
            assert.equal(
                resolveHlodAssetUrl(
                    "https://example.com/hlod/hlod.manifest.json",
                    "veg-l0/tile-0.glb"
                ),
                "https://example.com/hlod/veg-l0/tile-0.glb"
            );
        });

        it("resolves root-relative assets against the manifest origin", () => {
            assert.equal(
                resolveHlodAssetUrl("https://example.com/hlod/hlod.manifest.json", "/assets/a.glb"),
                "https://example.com/assets/a.glb"
            );
        });

        it("keeps absolute assets untouched", () => {
            assert.equal(
                resolveHlodAssetUrl("https://example.com/m.json", "https://cdn.example.com/a.glb"),
                "https://cdn.example.com/a.glb"
            );
        });

        it("joins the directory of a relative manifest URL", () => {
            assert.equal(
                resolveHlodAssetUrl("assets/hlod.manifest.json", "veg/a.glb"),
                "assets/veg/a.glb"
            );
        });

        it("returns the asset when there is no manifest URL", () => {
            assert.equal(resolveHlodAssetUrl(undefined, "veg/a.glb"), "veg/a.glb");
        });
    });
});
