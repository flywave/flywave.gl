/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import { TilesRendererBase } from "../../src/base/TilesRendererBase";

const TILESET_URL = "http://example.com/tileset.json";

interface PriorityTileFields {
    __used?: boolean;
    __error?: number;
    __distanceFromCamera?: number;
    __depthFromRenderedParent?: number;
    __lastFrameVisited?: number;
    __loadingState?: number;
    __hasUnrenderableContent?: boolean;
}

function makePriorityTile(overrides: PriorityTileFields = {}): any {
    return {
        __used: true,
        __error: 100,
        __distanceFromCamera: 100,
        __depthFromRenderedParent: 1,
        __lastFrameVisited: 1,
        __loadingState: 2,
        __hasUnrenderableContent: false,
        ...overrides
    };
}

describe("3D Tiles loading priority（error-first）", () => {
    // A positive return means "tile a is loaded first" (PriorityQueue pops from the end).
    function isLoadedFirst(a: any, b: any): boolean {
        const renderer = new TilesRendererBase(TILESET_URL);
        return renderer.downloadQueue.priorityCallback(a, b) > 0;
    }

    it("higher-error child tile outranks shallower parent tile", () => {
        // Mirrors the b3dm (depth 1, geometricError 30) -> i3dm (depth 2, geometricError 15)
        // hierarchy: a near i3dm has a higher SSE than a distant b3dm and must load first.
        const shallowB3dm = makePriorityTile({
            __depthFromRenderedParent: 1,
            __error: 20,
            __distanceFromCamera: 300
        });
        const deepI3dm = makePriorityTile({
            __depthFromRenderedParent: 2,
            __error: 60,
            __distanceFromCamera: 50
        });

        expect(isLoadedFirst(deepI3dm, shallowB3dm)).to.equal(true);
        expect(isLoadedFirst(shallowB3dm, deepI3dm)).to.equal(false);
    });

    it("equal error loads closer tile first", () => {
        const far = makePriorityTile({ __error: 50, __distanceFromCamera: 200 });
        const near = makePriorityTile({ __error: 50, __distanceFromCamera: 10 });

        expect(isLoadedFirst(near, far)).to.equal(true);
        expect(isLoadedFirst(far, near)).to.equal(false);
    });

    it("equal error and distance loads shallower tile first", () => {
        const shallow = makePriorityTile({
            __error: 50,
            __distanceFromCamera: 10,
            __depthFromRenderedParent: 1
        });
        const deep = makePriorityTile({
            __error: 50,
            __distanceFromCamera: 10,
            __depthFromRenderedParent: 2
        });

        expect(isLoadedFirst(shallow, deep)).to.equal(true);
        expect(isLoadedFirst(deep, shallow)).to.equal(false);
    });

    it("used tile outranks an unused tile with higher error", () => {
        const used = makePriorityTile({ __used: true, __error: 5 });
        const unused = makePriorityTile({ __used: false, __error: 500 });

        expect(isLoadedFirst(used, unused)).to.equal(true);
    });

    it("parseQueue and processNodeQueue share the same ordering", () => {
        const renderer = new TilesRendererBase(TILESET_URL);
        const near = makePriorityTile({ __depthFromRenderedParent: 2, __error: 80 });
        const far = makePriorityTile({ __depthFromRenderedParent: 1, __error: 10 });

        expect(renderer.parseQueue.priorityCallback(near, far)).to.be.greaterThan(0);
        expect(renderer.processNodeQueue.priorityCallback(near, far)).to.be.greaterThan(0);
    });
});

describe("3D Tiles LRU unload priority（least-recently-visited first）", () => {
    function unloadCallback(): (a: any, b: any) => number {
        const renderer = new TilesRendererBase(TILESET_URL);
        return renderer.lruCache.unloadPriorityCallback as (a: any, b: any) => number;
    }

    it("least recently visited tile is unloaded before a recently visited deep tile", () => {
        const callback = unloadCallback();
        const staleShallow = makePriorityTile({
            __lastFrameVisited: 1,
            __depthFromRenderedParent: 1
        });
        const freshDeep = makePriorityTile({
            __lastFrameVisited: 10,
            __depthFromRenderedParent: 3
        });

        // Returning a positive value means "tile a is unloaded first".
        expect(callback(staleShallow, freshDeep)).to.be.greaterThan(0);
        expect(callback(freshDeep, staleShallow)).to.be.lessThan(0);
    });

    it("equal last visit unloads deeper tile first", () => {
        const callback = unloadCallback();
        const shallow = makePriorityTile({
            __lastFrameVisited: 5,
            __depthFromRenderedParent: 1
        });
        const deep = makePriorityTile({
            __lastFrameVisited: 5,
            __depthFromRenderedParent: 2
        });

        expect(callback(deep, shallow)).to.be.greaterThan(0);
        expect(callback(shallow, deep)).to.be.lessThan(0);
    });
});

describe("TilesRendererBase basePath resolution", () => {
    const originalWindow = (globalThis as any).window;

    before(function () {
        (globalThis as any).window = {
            location: { href: "http://page.example/app/index.html" }
        };
    });

    after(function () {
        (globalThis as any).window = originalWindow;
    });

    async function rootBasePathFor(url: string): Promise<string | undefined> {
        const renderer = new TilesRendererBase(url) as any;
        renderer.fetchTileJson = () =>
            Promise.resolve({
                asset: { version: "1.0" },
                geometricError: 100,
                root: {
                    boundingVolume: { region: [0, 0, 0.001, 0.001, 0, 1] },
                    geometricError: 100,
                    refine: "REPLACE"
                }
            });
        const root = await renderer.loadRootTileSet();
        return root?.root?.__basePath;
    }

    it("strips the file name from an absolute root tileset URL", async () => {
        expect(await rootBasePathFor("http://cdn.example.com/tileset.json")).to.equal(
            "http://cdn.example.com"
        );
        expect(await rootBasePathFor("http://cdn.example.com/tiles/tileset.json")).to.equal(
            "http://cdn.example.com/tiles"
        );
    });

    it("resolves relative tileset URLs against the page before stripping", async () => {
        expect(await rootBasePathFor("tileset.json")).to.equal("http://page.example/app");
        expect(await rootBasePathFor("./tileset.json")).to.equal("http://page.example/app");
        expect(await rootBasePathFor("/tileset.json")).to.equal("http://page.example");
    });
});
