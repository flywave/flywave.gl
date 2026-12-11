/* Copyright (C) 2025 flywave.gl contributors */

import { TileKey, webMercatorTerrainTilingScheme } from "@flywave/flywave-geoutils";
import { type WebTileDataProvider } from "@flywave/flywave-webtile-datasource";
import * as chai from "chai";
import * as THREE from "three/webgpu";

import { type ITerrainSource } from "../src/TerrainSource";
import { WebImageryTileProvider } from "../src/WebImageryTileProvider";

const { expect } = chai;

/**
 * The provider wraps raster web tiles as terrain imagery. Those tiles are
 * sRGB-encoded color images; three must decode them or the draped ground
 * renders ~2.4x too bright (linear sampling of sRGB bytes). The flag has to
 * be applied here, not on the shared TextureLoader, because the same loader
 * also serves linear data textures (cloud noise, water normals).
 */
describe("WebImageryTileProvider color management", function () {
    function createProvider(texture: THREE.Texture) {
        const dataProvider = {
            getTexture: async () => [texture, []],
            minDataLevel: 0,
            maxDataLevel: 18
        } as unknown as WebTileDataProvider;

        const provider = new WebImageryTileProvider(dataProvider, {
            tilingScheme: webMercatorTerrainTilingScheme
        });

        // Only the members the non-mosaic `getTile` path touches.
        const terrainSource = {
            getTilingScheme: () => webMercatorTerrainTilingScheme
        };

        return { provider, terrainSource };
    }

    it("tags imagery tiles as sRGB", async function () {
        const texture = new THREE.Texture();
        const { provider, terrainSource } = createProvider(texture);
        await provider.register(terrainSource as unknown as ITerrainSource);

        const resource = await provider.getTile(TileKey.fromRowColumnLevel(0, 0, 0));

        expect(resource.value).to.have.lengthOf(1);
        expect(resource.value[0].texture.colorSpace).to.equal(THREE.SRGBColorSpace);
    });

    it("leaves render-target textures in the renderer's working space", async function () {
        const texture = new THREE.Texture();
        (texture as THREE.Texture & { isRenderTargetTexture?: boolean }).isRenderTargetTexture =
            true;
        const { provider, terrainSource } = createProvider(texture);
        await provider.register(terrainSource as unknown as ITerrainSource);

        const resource = await provider.getTile(TileKey.fromRowColumnLevel(0, 0, 0));

        expect(resource.value[0].texture.colorSpace).to.equal(THREE.NoColorSpace);
    });
});
