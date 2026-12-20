/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import { DEMTerrainSource } from "../../src/dem-terrain/DEMTerrainSource";
import { type DemSourceDescription } from "../../src/dem-terrain/dem/DemSourceDescription";

const sourceDescription: DemSourceDescription = {
    tiles: ["https://example.invalid/{z}/{x}/{y}.png"],
    scheme: "xyz",
    bounds: [-180, -85, 180, 85],
    minzoom: 0,
    maxzoom: 8,
    tileSize: 256,
    type: "raster-dem"
};

describe("DEMTerrainSource tile mesh detail", () => {
    it("defaults to the balanced grid", () => {
        const source = new DEMTerrainSource({ source: sourceDescription });
        try {
            assert.strictEqual(source.tileMeshDetailLevel, 6);
        } finally {
            source.dispose();
        }
    });

    it("normalizes an explicit density", () => {
        const source = new DEMTerrainSource({
            source: sourceDescription,
            tileMeshDetailLevel: 7
        });
        try {
            assert.strictEqual(source.tileMeshDetailLevel, 7);
        } finally {
            source.dispose();
        }
    });

    it("clamps out-of-range densities", () => {
        const sparse = new DEMTerrainSource({
            source: sourceDescription,
            tileMeshDetailLevel: 0
        });
        const dense = new DEMTerrainSource({
            source: sourceDescription,
            tileMeshDetailLevel: 99
        });
        try {
            assert.strictEqual(sparse.tileMeshDetailLevel, 3);
            assert.strictEqual(dense.tileMeshDetailLevel, 7);
        } finally {
            sparse.dispose();
            dense.dispose();
        }
    });
});
