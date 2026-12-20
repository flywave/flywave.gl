/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import { LOADED, UNLOADED } from "../../src/base/constants";
import {
    markUsedSetLeaves,
    markUsedTiles,
    markVisibleTiles,
    toggleTiles
} from "../../src/base/traverseFunctions";
import { TILE_REFINEMENT } from "../../src/loader/types";

interface MockTileOptions {
    children?: any[];
    geometricError?: number;
    refine?: TILE_REFINEMENT;
    hasContent?: boolean;
    hasRenderableContent?: boolean;
    hasUnrenderableContent?: boolean;
    loadingState?: number;
    error?: number;
    inView?: boolean;
    depth?: number;
}

function makeTile(options: MockTileOptions = {}): any {
    const children = options.children || [];
    const tile: any = {
        children,
        parent: undefined,
        geometricError: options.geometricError ?? 100,
        refine: options.refine ?? TILE_REFINEMENT.REPLACE,
        __childrenProcessed: children.length,
        __lastFrameVisited: 0,
        __used: false,
        __inFrustum: false,
        __isLeaf: false,
        __visible: false,
        __active: false,
        __error: Infinity,
        __distanceFromCamera: Infinity,
        __childrenWereVisible: false,
        __allChildrenLoaded: false,
        __unconditionallyRefine: false,
        __usedLastFrame: false,
        __hasContent: options.hasContent ?? true,
        __hasRenderableContent: options.hasRenderableContent ?? true,
        __hasUnrenderableContent: options.hasUnrenderableContent ?? false,
        __loadingState: options.loadingState ?? LOADED,
        __wasSetActive: false,
        __wasSetVisible: false,
        __depth: options.depth ?? 0,
        mockError: options.error ?? 0,
        mockInView: options.inView ?? true
    };

    children.forEach((child: any) => {
        child.parent = tile;
    });

    return tile;
}

function makeRenderer(overrides: any = {}): any {
    return {
        frameCount: 1,
        errorTarget: 16,
        errorThreshold: Infinity,
        maxDepth: Infinity,
        displayActiveTiles: false,
        stats: { inFrustum: 0, used: 0, active: 0, visible: 0 },
        lruCache: {
            isFull: () => false,
            isUsed: () => true,
            markUsed: () => {}
        },
        usedTiles: new Set<any>(),
        queued: [] as any[],
        calculateTileViewError(tile: any, target: any) {
            target.inView = tile.mockInView;
            target.error = tile.mockError;
            target.distanceFromCamera = 100;
        },
        ensureChildrenArePreprocessed() {},
        markTileUsed(tile: any) {
            this.usedTiles.add(tile);
        },
        queueTileForDownload(tile: any) {
            this.queued.push(tile);
        },
        setTileActive() {},
        setTileVisible() {},
        ...overrides
    };
}

describe("traverseFunctions（外部 tileset 细化）", function () {
    it("外部 tileset 根达到误差目标后仍然继续细化", function () {
        const contentTile = makeTile({ error: 0 });
        const root = makeTile({
            children: [contentTile],
            error: 0,
            hasRenderableContent: false,
            hasUnrenderableContent: true
        });
        const renderer = makeRenderer();

        markUsedTiles(root, renderer);

        expect(root.__unconditionallyRefine).to.equal(true);
        expect(contentTile.__used).to.equal(true);
    });

    it("可渲染瓦片达到误差目标后停止细化（对照组）", function () {
        const contentTile = makeTile({ error: 0 });
        const root = makeTile({ children: [contentTile], error: 0 });
        const renderer = makeRenderer();

        markUsedTiles(root, renderer);

        expect(root.__unconditionallyRefine).to.equal(false);
        expect(contentTile.__used).to.equal(false);
    });

    it("几何误差高于最近可条件细化祖先的子瓦片也继续细化", function () {
        const contentTile = makeTile({ error: 0, geometricError: 100 });
        const inheritedTile = makeTile({
            children: [contentTile],
            error: 0,
            geometricError: 100
        });
        const externalRoot = makeTile({
            children: [inheritedTile],
            error: 0,
            geometricError: 100,
            hasRenderableContent: false,
            hasUnrenderableContent: true
        });
        const root = makeTile({
            children: [externalRoot],
            error: 100,
            geometricError: 50
        });
        const renderer = makeRenderer();

        markUsedTiles(root, renderer);

        expect(externalRoot.__unconditionallyRefine).to.equal(true);
        expect(inheritedTile.__unconditionallyRefine).to.equal(true);
        expect(contentTile.__used).to.equal(true);
    });
});

describe("traverseFunctions（ADD 精细化）", function () {
    it("父级已满足误差目标时跳过 ADD 子瓦片", function () {
        const child = makeTile({
            error: 10,
            geometricError: 100,
            refine: TILE_REFINEMENT.ADD
        });
        const parent = makeTile({
            children: [child],
            error: 20,
            geometricError: 100,
            refine: TILE_REFINEMENT.ADD
        });
        const renderer = makeRenderer();

        markUsedTiles(parent, renderer);

        expect(child.__used).to.equal(false);
    });

    it("子瓦片误差超过父级误差折算后继续加载", function () {
        const child = makeTile({
            error: 18,
            geometricError: 100,
            refine: TILE_REFINEMENT.ADD
        });
        const parent = makeTile({
            children: [child],
            error: 20,
            geometricError: 100,
            refine: TILE_REFINEMENT.ADD
        });
        const renderer = makeRenderer();

        markUsedTiles(parent, renderer);

        expect(child.__used).to.equal(true);
    });
});

describe("traverseFunctions（REPLACE 缓存保留）", function () {
    it("子瓦片都不在视锥内时父级只保留缓存、不计入 used", function () {
        const child = makeTile({ error: 0, inView: false });
        const root = makeTile({ children: [child], error: 100, geometricError: 200 });
        const renderer = makeRenderer();

        markUsedTiles(root, renderer);

        expect(root.__inFrustum).to.equal(false);
        expect(root.__used).to.equal(false);
        expect(child.__used).to.equal(false);
        expect(renderer.usedTiles.has(root)).to.equal(true);
        expect(renderer.usedTiles.has(child)).to.equal(true);
    });
});

describe("traverseFunctions（帧状态更新）", function () {
    it("toggleTiles 不为仅更新帧状态的瓦片重算误差", function () {
        let calculateCount = 0;
        const renderer = makeRenderer({
            calculateTileViewError() {
                calculateCount++;
            }
        });
        const tile = makeTile({ loadingState: UNLOADED });
        tile.__usedLastFrame = true;

        toggleTiles(tile, renderer);

        expect(calculateCount).to.equal(0);
        expect(tile.__wasSetActive).to.equal(false);
        expect(tile.__wasSetVisible).to.equal(false);
    });

    it("外部 tileset 子节点在内容就绪前不算 allChildrenLoaded", function () {
        const contentTile = makeTile({ error: 0, geometricError: 50 });
        const externalRoot = makeTile({
            children: [contentTile],
            error: 0,
            geometricError: 100,
            hasRenderableContent: false,
            hasUnrenderableContent: true
        });
        const parent = makeTile({ children: [externalRoot], error: 100, geometricError: 200 });
        const renderer = makeRenderer();

        markUsedTiles(parent, renderer);
        markUsedSetLeaves(parent, renderer);

        expect(parent.__allChildrenLoaded).to.equal(true);

        const unloadedContent = makeTile({ error: 0, geometricError: 50, loadingState: UNLOADED });
        const pendingExternalRoot = makeTile({
            children: [unloadedContent],
            error: 0,
            geometricError: 100,
            hasRenderableContent: false,
            hasUnrenderableContent: true
        });
        const pendingParent = makeTile({
            children: [pendingExternalRoot],
            error: 100,
            geometricError: 200
        });
        const nextRenderer = makeRenderer({ frameCount: 2 });

        markUsedTiles(pendingParent, nextRenderer);
        markUsedSetLeaves(pendingParent, nextRenderer);

        expect(pendingParent.__allChildrenLoaded).to.equal(false);
    });
});

describe("traverseFunctions（空容器瓦片）", function () {
    it("无内容容器瓦片满足误差目标时停止细化（对齐 Cesium/上游）", function () {
        const contentTile = makeTile({ error: 0 });
        const root = makeTile({
            children: [contentTile],
            error: 0,
            geometricError: 60,
            refine: TILE_REFINEMENT.REPLACE,
            hasContent: false,
            hasRenderableContent: false
        });
        const renderer = makeRenderer();

        markUsedTiles(root, renderer);

        expect(root.__unconditionallyRefine).to.equal(false);
        expect(contentTile.__used).to.equal(false);
    });

    it("无内容容器瓦片误差未达标时继续细化", function () {
        const contentTile = makeTile({ error: 0 });
        const root = makeTile({
            children: [contentTile],
            error: 100,
            geometricError: 60,
            refine: TILE_REFINEMENT.REPLACE,
            hasContent: false,
            hasRenderableContent: false
        });
        const renderer = makeRenderer();

        markUsedTiles(root, renderer);

        expect(contentTile.__used).to.equal(true);
    });

    it("REPLACE 父级递归标记不会穿过已停止细化（SSE 达标）的无内容子节点", function () {
        // Mirrors the nested-tileset chain: REPLACE contentless parent at depth 2 -> contentless
        // child at depth 3 (SSE <= target, traversal stops) -> b3dm content leaf at depth 11.
        // The stopped container must not be walked back down to its content (matches 0.5.x
        // canUnconditionallyRefine gating of recursivelyMarkUsed).
        const b3dm = makeTile({
            error: 1,
            geometricError: 30,
            refine: TILE_REFINEMENT.ADD
        });
        const stoppedContainer = makeTile({
            children: [b3dm],
            error: 50,
            geometricError: 7680,
            refine: TILE_REFINEMENT.REPLACE,
            hasContent: false,
            hasRenderableContent: false
        });
        const parent = makeTile({
            children: [stoppedContainer],
            error: 200,
            geometricError: 15360,
            refine: TILE_REFINEMENT.REPLACE,
            hasContent: false,
            hasRenderableContent: false
        });
        const renderer = makeRenderer({ errorTarget: 100 });

        markUsedTiles(parent, renderer);

        expect(stoppedContainer.__used).to.equal(true);
        expect(b3dm.__used).to.equal(false);
    });
});

describe("traverseFunctions（近距视锥外无内容兄弟节点）", function () {
    it("REPLACE 父级的视锥外无内容兄弟节点不阻塞可见内容标记", function () {
        // Close-range case: an out-of-frustum contentless sibling is marked used by the
        // REPLACE parent's recursive marking; it has children but none are used. It must be
        // treated as ready so the visible branch can still mark loaded content leaves visible.
        const contentLeaf = makeTile({
            error: 50,
            geometricError: 30,
            refine: TILE_REFINEMENT.ADD
        });
        const visibleBranch = makeTile({
            children: [contentLeaf],
            error: 150,
            geometricError: 15360,
            refine: TILE_REFINEMENT.REPLACE,
            hasContent: false,
            hasRenderableContent: false
        });
        const offscreenChild = makeTile({
            children: [makeTile({ error: 0, geometricError: 60, inView: false })],
            error: 0,
            geometricError: 15360,
            refine: TILE_REFINEMENT.REPLACE,
            hasContent: false,
            hasRenderableContent: false,
            inView: false
        });
        const top = makeTile({
            children: [visibleBranch, offscreenChild],
            error: 200,
            geometricError: 30720,
            refine: TILE_REFINEMENT.REPLACE,
            hasContent: false,
            hasRenderableContent: false
        });
        const renderer = makeRenderer({ errorTarget: 100 });

        markUsedTiles(top, renderer);
        markUsedSetLeaves(top, renderer);
        markVisibleTiles(top, renderer);

        expect(top.__allChildrenLoaded).to.equal(true);
        expect(contentLeaf.__active).to.equal(true);
        expect(contentLeaf.__visible).to.equal(true);
    });
});
