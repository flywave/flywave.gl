/* Copyright (C) 2025 flywave.gl contributors */

import { sphereProjection, TileKey } from "@flywave/flywave-geoutils";
import { assert } from "chai";

import {
    DEFAULT_TILE_MESH_DETAIL_LEVEL,
    MAX_TILE_MESH_DETAIL_LEVEL,
    MIN_TILE_MESH_DETAIL_LEVEL,
    normalizeTileMeshDetailLevel,
    WebMercatorTileGeometryBuilder
} from "../src/TileGeometryBuilder";

describe("TileGeometryBuilder tile mesh detail", () => {
    // Level 8 takes the simple-patch path, whose vertex count is exactly
    // (2^detail + 3)^2 once the skirt ring is included.
    const tileKey = TileKey.fromRowColumnLevel(0, 0, 8);

    function vertexCount(builder: WebMercatorTileGeometryBuilder): number {
        return builder.getTileGeometryWithTransform(tileKey).geometry.getAttribute("position")
            .count;
    }

    it("keeps the balanced default density", () => {
        const builder = new WebMercatorTileGeometryBuilder(sphereProjection);

        assert.strictEqual(builder.tileMeshDetailLevel, DEFAULT_TILE_MESH_DETAIL_LEVEL);
        assert.strictEqual(vertexCount(builder), (2 ** DEFAULT_TILE_MESH_DETAIL_LEVEL + 3) ** 2);
    });

    it("honors a custom density", () => {
        const sparse = new WebMercatorTileGeometryBuilder(
            sphereProjection,
            MIN_TILE_MESH_DETAIL_LEVEL
        );
        const dense = new WebMercatorTileGeometryBuilder(
            sphereProjection,
            MAX_TILE_MESH_DETAIL_LEVEL
        );

        assert.strictEqual(vertexCount(sparse), 121);
        assert.strictEqual(vertexCount(dense), 17161);
    });

    it("normalizes out-of-range values", () => {
        assert.strictEqual(normalizeTileMeshDetailLevel(undefined), DEFAULT_TILE_MESH_DETAIL_LEVEL);
        assert.strictEqual(
            normalizeTileMeshDetailLevel(Number.NaN),
            DEFAULT_TILE_MESH_DETAIL_LEVEL
        );
        assert.strictEqual(normalizeTileMeshDetailLevel(0), MIN_TILE_MESH_DETAIL_LEVEL);
        assert.strictEqual(normalizeTileMeshDetailLevel(99), MAX_TILE_MESH_DETAIL_LEVEL);
        assert.strictEqual(normalizeTileMeshDetailLevel(5.6), 6);

        const builder = new WebMercatorTileGeometryBuilder(sphereProjection, 99);
        assert.strictEqual(builder.tileMeshDetailLevel, MAX_TILE_MESH_DETAIL_LEVEL);
    });
});
