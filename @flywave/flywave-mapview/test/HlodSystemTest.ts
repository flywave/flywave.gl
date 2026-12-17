/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import * as sinon from "sinon";
import { Group, type Frustum, Vector3 } from "three/webgpu";

import { HlodManifestError, parseHlodManifest, type HlodManifest } from "../src/hlod/HlodManifest";
import type {
    HlodProxy,
    HlodProxyFactory,
    HlodProxyLoadRequest
} from "../src/hlod/HlodProxyFactory";
import {
    HlodSystem,
    HlodSystemEventNames,
    type HlodFrameState,
    type HlodProxyLoadFailedEvent,
    type HlodSceneAdapter,
    type HlodSystemOptions
} from "../src/hlod/HlodSystem";
import type { HlodSourceState } from "../src/hlod/HlodTile";

const MANIFEST_URL = "https://example.com/hlod/hlod.manifest.json";
const FRAME = { type: "cartesian", unit: "meter" };

/**
 * Tile world boxes for {@link twoLevelManifest} (anchor + bounds):
 * - root `veg-l1-0-0`: [0, 0, 0] .. [400, 400, 14]
 * - leaf `veg-l0-0-0`: [0, 0, 0] .. [200, 200, 14]
 * - leaf `veg-l0-0-1`: [200, 0, 0] .. [400, 200, 14]
 *
 * A camera on the +X axis at `cameraX` therefore sits `cameraX - 400` metres
 * away from the root tile box.
 */
function cameraAt(cameraX: number): Vector3 {
    return new Vector3(cameraX, 0, 0);
}

/**
 * Edge of the single-level fixture's tile box on +X (anchor 100 + bounds 100).
 * The tile is its own root there, so its box distance drives the selection.
 */
const SINGLE_LEVEL_EDGE = 200;
/** Edge of the two-level fixture's root tile box on +X (anchor 200 + bounds 200). */
const TWO_LEVEL_ROOT_EDGE = 400;

/** Camera `distance` metres past the single-level tile box. */
function cameraAtTileDistance(distance: number): Vector3 {
    return cameraAt(SINGLE_LEVEL_EDGE + distance);
}

/** Camera `distance` metres past the two-level root tile box. */
function cameraAtRootDistance(distance: number): Vector3 {
    return cameraAt(TWO_LEVEL_ROOT_EDGE + distance);
}

function twoLevelManifest(): HlodManifest {
    return parseHlodManifest({
        version: 1,
        frame: FRAME,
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
                anchor: [200, 200, 0],
                bounds: { min: [-200, -200, 0], max: [200, 200, 14] },
                asset: "veg-l1/veg-l1-0-0.nanite",
                type: "nanite"
            },
            {
                id: "veg-l0-0-0",
                levelId: "veg-l0",
                parentId: "veg-l1-0-0",
                children: [],
                anchor: [100, 100, 0],
                bounds: { min: [-100, -100, 0], max: [100, 100, 14] },
                asset: "veg-l0/veg-l0-0-0.glb",
                type: "glb"
            },
            {
                id: "veg-l0-0-1",
                levelId: "veg-l0",
                parentId: "veg-l1-0-0",
                children: [],
                anchor: [300, 100, 0],
                bounds: { min: [-100, -100, 0], max: [100, 100, 14] },
                asset: "veg-l0/veg-l0-0-1.glb",
                type: "glb"
            }
        ]
    });
}

function singleLevelManifest(): HlodManifest {
    return parseHlodManifest({
        version: 1,
        frame: FRAME,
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
                anchor: [100, 100, 0],
                bounds: { min: [-100, -100, 0], max: [100, 100, 14] },
                asset: "veg-l0/veg-l0-0-0.glb",
                type: "glb"
            }
        ]
    });
}

function threeLevelManifest(): HlodManifest {
    return parseHlodManifest({
        version: 1,
        frame: FRAME,
        tileSize: 100,
        levels: [
            {
                id: "veg-l0",
                parent: "veg-l1",
                tileSize: 100,
                minVisibleDistance: 100,
                fadeRange: 20
            },
            {
                id: "veg-l1",
                parent: "veg-l2",
                tileSize: 200,
                minVisibleDistance: 300,
                fadeRange: 50
            },
            {
                id: "veg-l2",
                parent: null,
                tileSize: 400,
                minVisibleDistance: 900,
                fadeRange: 100
            }
        ],
        tiles: [
            {
                id: "veg-l2-0-0",
                levelId: "veg-l2",
                parentId: null,
                children: ["veg-l1-0-0"],
                anchor: [0, 0, 0],
                bounds: { min: [-200, -200, 0], max: [200, 200, 20] },
                asset: "veg-l2/veg-l2-0-0.nanite",
                type: "nanite"
            },
            {
                id: "veg-l1-0-0",
                levelId: "veg-l1",
                parentId: "veg-l2-0-0",
                children: ["veg-l0-0-0"],
                anchor: [0, 0, 0],
                bounds: { min: [-100, -100, 0], max: [100, 100, 20] },
                asset: "veg-l1/veg-l1-0-0.glb",
                type: "glb"
            },
            {
                id: "veg-l0-0-0",
                levelId: "veg-l0",
                parentId: "veg-l1-0-0",
                children: [],
                anchor: [0, 0, 0],
                bounds: { min: [-50, -50, 0], max: [50, 50, 20] },
                asset: "veg-l0/veg-l0-0-0.glb",
                type: "glb"
            }
        ]
    });
}

function largeThreeLevelManifest(): HlodManifest {
    const tileSize = 100;
    const rootCells = 4;
    const tiles: Array<Record<string, unknown>> = [];
    const levelId = (index: number) => ["veg-l0", "veg-l1", "veg-l2"][index];
    const levelSize = (index: number) => tileSize * 2 ** index;
    for (let rootX = 0; rootX < rootCells; rootX++) {
        for (let rootY = 0; rootY < rootCells; rootY++) {
            const addTile = (
                levelIndex: number,
                cellX: number,
                cellY: number,
                parent: string | null
            ) => {
                const id = `${levelId(levelIndex)}-${cellX}-${cellY}`;
                const size = levelSize(levelIndex);
                tiles.push({
                    id,
                    levelId: levelId(levelIndex),
                    parentId: parent,
                    children: [] as string[],
                    anchor: [(cellX + 0.5) * size, (cellY + 0.5) * size, 0],
                    bounds: {
                        min: [-size / 2, -size / 2, 0],
                        max: [size / 2, size / 2, 20]
                    },
                    asset: `veg-l${levelIndex}/veg-l${levelIndex}-${cellX}-${cellY}.${
                        levelIndex === 2 ? "nanite" : "glb"
                    }`,
                    type: levelIndex === 2 ? "nanite" : "glb"
                });
                return id;
            };
            const rootBaseX = rootX * 2;
            const rootBaseY = rootY * 2;
            const rootId = addTile(2, rootX, rootY, null);
            const root = tiles[tiles.length - 1];
            for (let midX = 0; midX < 2; midX++) {
                for (let midY = 0; midY < 2; midY++) {
                    const midCellX = rootBaseX + midX;
                    const midCellY = rootBaseY + midY;
                    const midId = addTile(1, midCellX, midCellY, rootId);
                    (root.children as string[]).push(midId);
                    const mid = tiles[tiles.length - 1];
                    for (let fineX = 0; fineX < 2; fineX++) {
                        for (let fineY = 0; fineY < 2; fineY++) {
                            const fineCellX = midCellX * 2 + fineX;
                            const fineCellY = midCellY * 2 + fineY;
                            const fineId = addTile(0, fineCellX, fineCellY, midId);
                            (mid.children as string[]).push(fineId);
                        }
                    }
                }
            }
        }
    }
    return parseHlodManifest({
        version: 1,
        frame: FRAME,
        tileSize,
        levels: [
            {
                id: "veg-l0",
                parent: "veg-l1",
                tileSize: 100,
                minVisibleDistance: 200,
                fadeRange: 40
            },
            {
                id: "veg-l1",
                parent: "veg-l2",
                tileSize: 200,
                minVisibleDistance: 600,
                fadeRange: 80
            },
            {
                id: "veg-l2",
                parent: null,
                tileSize: 400,
                minVisibleDistance: 1500,
                fadeRange: 200
            }
        ],
        tiles
    });
}

class TestProxy implements HlodProxy {
    readonly object = new Group();
    opacity = 1;
    invertDither = false;
    disposed = false;

    setOpacity(opacity: number, invertDither: boolean = false): void {
        this.opacity = opacity;
        this.invertDither = invertDither;
    }

    dispose(): void {
        this.disposed = true;
        this.object.removeFromParent();
    }
}

class ControllableFactory implements HlodProxyFactory {
    readonly requests: HlodProxyLoadRequest[] = [];
    private readonly m_pending: Array<{
        resolve: (proxy: HlodProxy) => void;
        reject: (error: Error) => void;
    }> = [];

    constructor(readonly type: string) {}

    load(request: HlodProxyLoadRequest): Promise<HlodProxy> {
        this.requests.push(request);
        return new Promise<HlodProxy>((resolve, reject) => {
            this.m_pending.push({ resolve, reject });
        });
    }

    resolve(index: number, proxy: TestProxy = new TestProxy()): TestProxy {
        this.m_pending[index].resolve(proxy);
        return proxy;
    }

    reject(index: number, error: Error): void {
        this.m_pending[index].reject(error);
    }
}

class RecordingAdapter implements HlodSceneAdapter {
    readonly sourceStates: Array<{ tileId: string; state: HlodSourceState }> = [];

    setSourceState(tileId: string, state: HlodSourceState): void {
        this.sourceStates.push({ tileId, state: { ...state } });
    }

    lastSource(tileId: string): HlodSourceState | undefined {
        for (let i = this.sourceStates.length - 1; i >= 0; i--) {
            if (this.sourceStates[i].tileId === tileId) {
                return this.sourceStates[i].state;
            }
        }
        return undefined;
    }
}

interface Setup {
    system: HlodSystem;
    adapter: RecordingAdapter;
    sceneRoot: Group;
    state: { updates: number };
}

function setup(
    manifest: HlodManifest,
    factories: ControllableFactory[],
    adapter: RecordingAdapter | null = new RecordingAdapter(),
    extra: Partial<HlodSystemOptions> = {}
): Setup {
    const recording = adapter ?? new RecordingAdapter();
    const sceneRoot = new Group();
    const state = { updates: 0 };
    const system = new HlodSystem({
        sceneRoot,
        // `null` leaves `setSourceState` unwired: the host has no source data.
        ...(adapter ? { sceneAdapter: adapter } : {}),
        proxyFactories: factories,
        onNeedsUpdate: () => {
            state.updates++;
        },
        ...extra
    });
    system.setManifest(manifest, MANIFEST_URL);
    return { system, adapter: recording, sceneRoot, state };
}

function setupGlb(manifest: HlodManifest): Setup & { factory: ControllableFactory } {
    const factory = new ControllableFactory("glb");
    return { ...setup(manifest, [factory]), factory };
}

function setupTwoLevels(
    manifest: HlodManifest = twoLevelManifest()
): Setup & { glb: ControllableFactory; nanite: ControllableFactory } {
    const glb = new ControllableFactory("glb");
    const nanite = new ControllableFactory("nanite");
    return { ...setup(manifest, [glb, nanite]), glb, nanite };
}

async function flush(): Promise<void> {
    for (let i = 0; i < 6; i++) {
        await Promise.resolve();
    }
}

function update(system: HlodSystem, cameraPosition: Vector3, frustum?: Frustum | null): boolean {
    const state: HlodFrameState = { cameraPosition, frustum };
    return system.update(state);
}

describe("HlodSystem", () => {
    it("keeps the source visible and loads nothing below the finest level threshold", () => {
        const { system, adapter, sceneRoot, factory } = setupGlb(singleLevelManifest());

        const changed = update(system, cameraAtTileDistance(259));

        assert.isTrue(changed);
        assert.lengthOf(factory.requests, 0);
        assert.deepEqual(adapter.lastSource("veg-l0-0-0"), { visible: true, opacity: 1 });
        assert.lengthOf(sceneRoot.children, 0);
        assert.equal(system.tiles[0].status, "idle");
    });

    it("keeps the finest proxy below its threshold when the host has no source data", async () => {
        const factory = new ControllableFactory("glb");
        const { system, adapter } = setup(singleLevelManifest(), [factory], null);

        // 100m from the tile box is below minVisibleDistance (260): without a
        // source hook the finest level must keep covering the region.
        update(system, cameraAtTileDistance(100));
        assert.equal(system.getActiveLevelIndex("veg-l0-0-0"), 0);
        assert.lengthOf(factory.requests, 1);

        factory.resolve(0);
        await flush();
        update(system, cameraAtTileDistance(100));
        assert.equal(system.tiles[0].status, "ready");
        assert.equal(system.tiles[0].opacity, 1);
        assert.isUndefined(adapter.lastSource("veg-l0-0-0"));
    });

    it("keeps the finer level fully covered below its threshold without source data", async () => {
        const glb = new ControllableFactory("glb");
        const nanite = new ControllableFactory("nanite");
        const { system } = setup(twoLevelManifest(), [glb, nanite], null);

        // 300m from the root box is inside the L0 fade band; with a source hook
        // this used to cross-fade to the (missing) source. Without one the L0
        // proxy covers the full share.
        update(system, cameraAtRootDistance(300));
        glb.resolve(0);
        glb.resolve(1);
        await flush();
        update(system, cameraAtRootDistance(300));
        assert.equal(system.getActiveLevelIndex("veg-l1-0-0"), 0);
        assert.equal(system.tiles[0].opacity, 0);
        assert.equal(system.tiles[1].opacity, 1);
        assert.equal(system.tiles[2].opacity, 1);
    });

    it("requests the selected level without blanking the source", () => {
        const { system, adapter, sceneRoot, factory } = setupGlb(singleLevelManifest());

        update(system, cameraAtTileDistance(300));

        assert.lengthOf(factory.requests, 1);
        assert.equal(factory.requests[0].tileId, "veg-l0-0-0");
        assert.equal(factory.requests[0].levelId, "veg-l0");
        assert.equal(factory.requests[0].type, "glb");
        assert.equal(
            factory.requests[0].assetUrl,
            "https://example.com/hlod/veg-l0/veg-l0-0-0.glb"
        );
        assert.equal(system.tiles[0].status, "loading");
        assert.deepEqual(adapter.lastSource("veg-l0-0-0"), { visible: true, opacity: 1 });
        assert.lengthOf(sceneRoot.children, 0);
    });

    it("mounts the ready tile into the scene root with an RTE position", async () => {
        const { system, adapter, sceneRoot, factory } = setupGlb(singleLevelManifest());
        const camera = cameraAtTileDistance(300);
        update(system, camera);

        const proxy = factory.resolve(0);
        await flush();
        update(system, camera);

        const tile = system.tiles[0];
        assert.equal(tile.status, "ready");
        assert.isTrue(tile.mounted);
        assert.lengthOf(sceneRoot.children, 1);
        assert.strictEqual(sceneRoot.children[0], tile.object);
        assert.strictEqual(proxy.object.parent, tile.object);
        // Tile anchor [100, 100, 0] - camera [700, 0, 0].
        assert.deepEqual(tile.object.position.toArray(), [-400, 100, 0]);
        assert.deepEqual(tile.object.quaternion.toArray(), [0, 0, 0, 1]);

        // distance 300 in the [260, 320] fade band: (300 - 260) / 60.
        assert.closeTo(tile.opacity, 2 / 3, 1e-6);
        assert.closeTo(proxy.opacity, 2 / 3, 1e-6);
        assert.closeTo(adapter.lastSource("veg-l0-0-0")!.opacity, 1 / 3, 1e-6);
        assert.isTrue(adapter.lastSource("veg-l0-0-0")!.visible);
    });

    it("re-mounts tile roots after the scene root is truncated every frame", async () => {
        const { system, sceneRoot, factory } = setupGlb(singleLevelManifest());
        const camera = cameraAtTileDistance(300);
        update(system, camera);
        factory.resolve(0);
        await flush();
        update(system, camera);
        assert.lengthOf(sceneRoot.children, 1);

        // `MapView.render()` truncates the child list, which leaves `parent`
        // pointing at the scene root: the next frame must re-add the tile.
        sceneRoot.children.length = 0;
        update(system, camera);

        assert.lengthOf(sceneRoot.children, 1);
        assert.strictEqual(sceneRoot.children[0], system.tiles[0].object);
        assert.deepEqual(system.tiles[0].object.position.toArray(), [-400, 100, 0]);
    });

    it("cross-fades the proxy in over fadeRange", async () => {
        const { system, adapter, factory } = setupGlb(singleLevelManifest());
        update(system, cameraAtTileDistance(300));
        const proxy = factory.resolve(0);
        await flush();

        update(system, cameraAtTileDistance(300));
        assert.closeTo(proxy.opacity, 2 / 3, 1e-6);
        assert.closeTo(adapter.lastSource("veg-l0-0-0")!.opacity, 1 / 3, 1e-6);

        update(system, cameraAtTileDistance(330));
        assert.equal(proxy.opacity, 1);
        assert.deepEqual(adapter.lastSource("veg-l0-0-0"), { visible: false, opacity: 0 });
    });

    it("keeps a live proxy through the hysteresis band and does not reload", async () => {
        const { system, adapter, factory } = setupGlb(singleLevelManifest());
        update(system, cameraAtTileDistance(300));
        const proxy = factory.resolve(0);
        await flush();
        update(system, cameraAtTileDistance(320));
        assert.equal(proxy.opacity, 1);

        // deactivationDistance = 260 - fadeRange(60) = 200.
        update(system, cameraAtTileDistance(250));
        assert.equal(system.tiles[0].status, "ready");
        assert.equal(system.tiles[0].opacity, 0);
        assert.deepEqual(adapter.lastSource("veg-l0-0-0"), { visible: true, opacity: 1 });
        assert.lengthOf(factory.requests, 1);

        update(system, cameraAtTileDistance(199));
        assert.equal(system.tiles[0].opacity, 0);
        assert.lengthOf(factory.requests, 1);
        assert.deepEqual(adapter.lastSource("veg-l0-0-0"), { visible: true, opacity: 1 });
    });

    it("selects the coarser level by distance", async () => {
        const { system, glb, nanite } = setupTwoLevels();

        update(system, cameraAtRootDistance(300));
        assert.lengthOf(glb.requests, 2);
        assert.lengthOf(nanite.requests, 0);

        update(system, cameraAtRootDistance(950));
        assert.lengthOf(nanite.requests, 1);
        assert.equal(nanite.requests[0].tileId, "veg-l1-0-0");
        assert.equal(nanite.requests[0].levelId, "veg-l1");
        assert.equal(
            nanite.requests[0].assetUrl,
            "https://example.com/hlod/veg-l1/veg-l1-0-0.nanite"
        );
    });

    it("keeps the finer tiles visible until the coarser proxy is ready", async () => {
        const { system, adapter, glb, nanite } = setupTwoLevels();

        // Fine band: load and show both L0 tiles.
        update(system, cameraAtRootDistance(300));
        glb.resolve(0);
        glb.resolve(1);
        await flush();
        update(system, cameraAtRootDistance(300));
        // Each leaf fades by its OWN box distance: tiles[1]'s box ends at x=200
        // (500m away, past the band) and tiles[2]'s at x=400 (300m, 2/3).
        assert.equal(system.tiles[1].opacity, 1);
        // tiles[1] is past its own fade band at this distance, so its proxy
        // covers the leaf completely and the source stays hidden.
        assert.equal(adapter.lastSource("veg-l0-0-0")!.visible, false);

        // Coarse band: the L1 proxy loads, the L0 tiles stay visible.
        update(system, cameraAtRootDistance(1000));
        assert.equal(system.tiles[0].status, "loading");
        assert.equal(system.tiles[1].opacity, 1);
        assert.equal(system.tiles[2].opacity, 1);
        assert.deepEqual(adapter.lastSource("veg-l0-0-0"), { visible: false, opacity: 0 });

        // Coarse proxy ready: the child tiles are hidden once the fade completes.
        nanite.resolve(0);
        await flush();
        update(system, cameraAtRootDistance(1100));
        assert.equal(system.tiles[0].opacity, 1);
        assert.equal(system.tiles[1].opacity, 0);
        assert.equal(system.tiles[2].opacity, 0);
        assert.isFalse(system.tiles[1].mounted);
        assert.isTrue(system.tiles[0].mounted);
    });

    it("cross-fades the coarser level against its children", async () => {
        const { system, glb, nanite } = setupTwoLevels();
        update(system, cameraAtRootDistance(300));
        glb.resolve(0);
        glb.resolve(1);
        await flush();
        update(system, cameraAtRootDistance(1000));
        nanite.resolve(0);
        await flush();

        // 960 is halfway through the [900, 1020] fade band.
        update(system, cameraAtRootDistance(960));

        assert.closeTo(system.tiles[0].opacity, 0.5, 1e-6);
        assert.closeTo(system.tiles[1].opacity, 0.5, 1e-6);
        assert.closeTo(system.tiles[2].opacity, 0.5, 1e-6);
    });

    it("loads the finer level when the camera starts in the coarse fade band", async () => {
        const { system, glb, nanite } = setupTwoLevels();

        // Deep in the coarse band without a previous fine visit: the coarse
        // proxy loads and the direct children are requested for the hand-over.
        update(system, cameraAtRootDistance(960));
        assert.lengthOf(nanite.requests, 1);
        assert.lengthOf(glb.requests, 2);

        // Coarse ready, children still loading: the coarse tile stays opaque so
        // the region never shows a half-transparent forest over empty space.
        const coarse = nanite.resolve(0);
        await flush();
        update(system, cameraAtRootDistance(960));
        assert.closeTo(system.tiles[0].opacity, 1, 1e-6);
        assert.equal(system.tiles[1].opacity, 0);
        assert.equal(system.tiles[2].opacity, 0);

        // Children ready: dithered cross-fade at half coverage; the fine side
        // receives the complementary screen-door mask.
        const fine0 = glb.resolve(0);
        const fine1 = glb.resolve(1);
        await flush();
        update(system, cameraAtRootDistance(960));
        assert.closeTo(system.tiles[0].opacity, 0.5, 1e-6);
        assert.closeTo(system.tiles[1].opacity, 0.5, 1e-6);
        assert.closeTo(system.tiles[2].opacity, 0.5, 1e-6);
        assert.isFalse(coarse.invertDither);
        assert.isTrue(fine0.invertDither);
        assert.isTrue(fine1.invertDither);
    });

    it("does not load the finer level outside the coarse fade band", async () => {
        const { system, glb, nanite } = setupTwoLevels();

        update(system, cameraAtRootDistance(1100));

        assert.lengthOf(nanite.requests, 1);
        assert.lengthOf(glb.requests, 0);
    });

    it("keeps the coarse proxy while the finer level streams in after a teleport", async () => {
        const { system, glb, nanite } = setupTwoLevels();

        // Coarse level loaded at a far distance.
        update(system, cameraAtRootDistance(1100));
        nanite.resolve(0);
        await flush();
        update(system, cameraAtRootDistance(1100));
        assert.equal(system.tiles[0].opacity, 1);

        // Teleport into the fine band: the fine tiles are still idle, so the
        // ready coarse proxy keeps covering the region instead of blanking it.
        update(system, cameraAtRootDistance(300));
        assert.equal(system.tiles[0].opacity, 1);
        assert.equal(system.tiles[1].opacity, 0);
        assert.equal(system.tiles[2].opacity, 0);
        assert.lengthOf(glb.requests, 2);

        // Fine tiles ready: they take over; the coarse proxy is hidden.
        glb.resolve(0);
        glb.resolve(1);
        await flush();
        update(system, cameraAtRootDistance(300));
        assert.equal(system.tiles[0].opacity, 0);
        // Per-node bounds: the far leaf is past its fade band, the near one is
        // still at 2/3 of L0's band (UE SceneVisibility.cpp:6288-6292).
        assert.closeTo(system.tiles[1].opacity, 1, 1e-6);
        assert.closeTo(system.tiles[2].opacity, 2 / 3, 1e-6);
        assert.isTrue(system.tiles[1].mounted);
    });

    it("requests the finer level when the coarse proxy fails before it ever loaded", async () => {
        const { system, glb, nanite } = setupTwoLevels();

        update(system, cameraAtRootDistance(1100));
        assert.lengthOf(glb.requests, 0);

        nanite.reject(0, new Error("missing nanite asset"));
        await flush();
        update(system, cameraAtRootDistance(1100));

        // The coarse proxy will never arrive: the direct children are requested
        // and cover the region once they are ready.
        assert.lengthOf(glb.requests, 2);
        glb.resolve(0);
        glb.resolve(1);
        await flush();
        update(system, cameraAtRootDistance(1100));
        assert.equal(system.tiles[0].opacity, 0);
        assert.closeTo(system.tiles[1].opacity, 1, 1e-6);
        assert.closeTo(system.tiles[2].opacity, 1, 1e-6);
    });

    it("limits concurrent proxy loads and yields between them", async () => {
        const manifest = largeThreeLevelManifest();
        const nanite = new ControllableFactory("nanite");
        const glb = new ControllableFactory("glb");
        const { system } = setup(manifest, [glb, nanite], null, {
            proxyLoadConcurrency: 1
        });
        update(system, cameraAt(10000));
        assert.lengthOf(nanite.requests, 1);
        nanite.resolve(0);
        // finishLoad yields with setTimeout before starting the next parse.
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.lengthOf(nanite.requests, 2);
        system.dispose();
    });

    it("parses and streams a large three-level manifest (336 tiles)", () => {
        const manifest = largeThreeLevelManifest();
        assert.lengthOf(manifest.levels, 3);
        assert.lengthOf(manifest.tiles, 336);
        const roots = manifest.tiles.filter(tile => tile.parentId === null);
        assert.lengthOf(roots, 16);

        const glb = new ControllableFactory("glb");
        const nanite = new ControllableFactory("nanite");
        const { system } = setup(manifest, [glb, nanite]);

        // 10km away: every root selects the coarsest level and requests one
        // nanite proxy; nothing finer is loaded outside the fade band.
        update(system, cameraAt(10000));
        for (const root of system.roots) {
            assert.equal(system.getActiveLevelIndex(root.id), 2);
        }
        assert.lengthOf(nanite.requests, 16);
        assert.lengthOf(glb.requests, 0);

        // A second update is idempotent: no duplicate requests for the same tile.
        update(system, cameraAt(10000));
        assert.lengthOf(nanite.requests, 16);
    });

    it("selects levels across a three-level chain", () => {
        const glb = new ControllableFactory("glb");
        const nanite = new ControllableFactory("nanite");
        const { system } = setup(threeLevelManifest(), [glb, nanite]);

        // 950 is inside the coarsest fade band, so the next finer level is
        // preloaded together with the nanite root.
        update(system, cameraAt(200 + 950));
        assert.equal(system.getActiveLevelIndex("veg-l2-0-0"), 2);
        assert.lengthOf(nanite.requests, 1);
        assert.lengthOf(glb.requests, 1);

        // The preload from the fade band is still in flight: no duplicate request.
        update(system, cameraAt(200 + 400));
        assert.equal(system.getActiveLevelIndex("veg-l2-0-0"), 1);
        assert.lengthOf(glb.requests, 1);
        assert.equal(system.tiles[1].status, "loading");

        update(system, cameraAt(200 + 150));
        assert.equal(system.getActiveLevelIndex("veg-l2-0-0"), 0);
        assert.lengthOf(glb.requests, 2);
    });

    it("falls back to the source while the coarse proxy loads", async () => {
        const { system, adapter } = setupTwoLevels();

        update(system, cameraAtRootDistance(1000));

        assert.deepEqual(adapter.lastSource("veg-l0-0-0"), { visible: true, opacity: 1 });
        assert.deepEqual(adapter.lastSource("veg-l0-0-1"), { visible: true, opacity: 1 });
    });

    it("keeps the children on load failure and emits a diagnostic event", async () => {
        const { system, glb, nanite } = setupTwoLevels();
        const failures: HlodProxyLoadFailedEvent[] = [];
        system.addEventListener(HlodSystemEventNames.ProxyLoadFailed, event => {
            failures.push(event as HlodProxyLoadFailedEvent);
        });

        update(system, cameraAtRootDistance(300));
        glb.resolve(0);
        glb.resolve(1);
        await flush();
        update(system, cameraAtRootDistance(300));

        update(system, cameraAtRootDistance(1000));
        nanite.reject(0, new Error("404 not found"));
        await flush();
        update(system, cameraAtRootDistance(1000));

        assert.lengthOf(failures, 1);
        assert.equal(failures[0].tileId, "veg-l1-0-0");
        assert.equal(failures[0].levelId, "veg-l1");
        assert.equal(failures[0].type, HlodSystemEventNames.ProxyLoadFailed);
        assert.equal(failures[0].tileType, "nanite");
        assert.equal(failures[0].assetUrl, "https://example.com/hlod/veg-l1/veg-l1-0-0.nanite");
        assert.include(failures[0].error.message, "404");

        assert.equal(system.tiles[0].status, "failed");
        assert.equal(system.tiles[0].opacity, 0);
        assert.equal(system.tiles[1].opacity, 1);
        assert.equal(system.tiles[2].opacity, 1);
        assert.lengthOf(nanite.requests, 1);
    });

    it("keeps per-tile state independent", async () => {
        const { system, adapter, glb } = setupTwoLevels();

        // Leaf `veg-l0-0-0` ([0, 200] on X) is in view, `veg-l0-0-1` is not.
        const frustum = {
            intersectsBox: (box: { min: Vector3 }) => box.min.x < 200
        } as unknown as Frustum;
        update(system, cameraAtRootDistance(350), frustum);

        assert.lengthOf(glb.requests, 1);
        assert.equal(glb.requests[0].tileId, "veg-l0-0-0");
        glb.resolve(0);
        await flush();

        update(system, cameraAtRootDistance(350), frustum);

        assert.equal(system.tiles[1].status, "ready");
        assert.equal(system.tiles[2].status, "idle");
        assert.isTrue(system.tiles[1].mounted);
        assert.isFalse(system.tiles[2].mounted);
        assert.deepEqual(adapter.lastSource("veg-l0-0-0"), { visible: false, opacity: 0 });
        assert.isUndefined(adapter.lastSource("veg-l0-0-1"));
    });

    it("does not request or draw tiles outside the frustum", () => {
        const { system, adapter, glb } = setupTwoLevels();
        const frustum = { intersectsBox: () => false } as unknown as Frustum;

        const changed = update(system, cameraAtRootDistance(300), frustum);

        assert.lengthOf(glb.requests, 0);
        assert.lengthOf(adapter.sourceStates, 0);
        assert.isFalse(changed);
    });

    it("mounts tile roots in the scene root, never through a map anchor container", async () => {
        const { system, sceneRoot, factory } = setupGlb(singleLevelManifest());
        // A MapAnchors-shaped container that the runtime must not know about.
        const mapAnchors = {
            added: [] as unknown[],
            add(entry: unknown) {
                mapAnchors.added.push(entry);
            }
        };

        update(system, cameraAtTileDistance(300));
        factory.resolve(0);
        await flush();
        update(system, cameraAtTileDistance(300));

        assert.lengthOf(mapAnchors.added, 0);
        assert.lengthOf(sceneRoot.children, 1);
        assert.strictEqual(system.tiles[0].object.parent, sceneRoot);
    });

    it("disposes proxies, unmounts roots and restores the source", async () => {
        const { system, adapter, sceneRoot, factory } = setupGlb(singleLevelManifest());
        update(system, cameraAtTileDistance(300));
        const proxy = factory.resolve(0);
        await flush();
        update(system, cameraAtTileDistance(330));
        assert.deepEqual(adapter.lastSource("veg-l0-0-0"), { visible: false, opacity: 0 });
        assert.lengthOf(sceneRoot.children, 1);

        system.dispose();

        assert.isTrue(proxy.disposed);
        assert.lengthOf(sceneRoot.children, 0);
        assert.deepEqual(adapter.lastSource("veg-l0-0-0"), { visible: true, opacity: 1 });
        assert.isTrue(system.disposed);
        assert.isFalse(update(system, cameraAtTileDistance(330)));
    });

    it("disposes a proxy that resolves after the system was disposed", async () => {
        const { system, factory } = setupGlb(singleLevelManifest());
        update(system, cameraAtTileDistance(300));
        system.dispose();

        const proxy = factory.resolve(0);
        await flush();

        assert.isTrue(proxy.disposed);
        assert.isFalse(system.isLoading);
    });

    it("rejects a manifest whose tile type has no registered factory", () => {
        const glb = new ControllableFactory("glb");
        const system = new HlodSystem({ sceneRoot: new Group(), proxyFactories: [glb] });

        let thrown: unknown;
        try {
            system.setManifest(twoLevelManifest(), MANIFEST_URL);
        } catch (error) {
            thrown = error;
        }
        assert.instanceOf(thrown, Error);
        const message = (thrown as Error).message;
        assert.include(message, 'tile "veg-l1-0-0" level "veg-l1"');
        assert.include(message, 'no proxy factory registered for level type "nanite"');
        assert.include(message, 'registered: "glb"');
        assert.isUndefined(system.manifest);
        system.dispose();
    });

    it("loads and installs a manifest fetched from a URL", async () => {
        const fetchStub = sinon.stub(window, "fetch");
        fetchStub.resolves(
            new Response(JSON.stringify(validFetchedManifest()), {
                status: 200,
                headers: { "Content-Type": "application/json" }
            })
        );
        const factory = new ControllableFactory("glb");
        const system = new HlodSystem({ sceneRoot: new Group(), proxyFactories: [factory] });
        try {
            const manifest = await system.loadManifest(MANIFEST_URL);
            assert.lengthOf(manifest.tiles, 1);
            assert.equal(system.manifest, manifest);
            assert.isTrue(fetchStub.calledOnce);
            assert.equal(fetchStub.firstCall.args[0], MANIFEST_URL);
        } finally {
            system.dispose();
            fetchStub.restore();
        }
    });

    it("rejects a manifest URL that returns an HTTP error", async () => {
        const fetchStub = sinon.stub(window, "fetch");
        fetchStub.resolves(new Response("missing", { status: 404, statusText: "Not Found" }));
        const system = new HlodSystem({
            sceneRoot: new Group(),
            proxyFactories: [new ControllableFactory("glb")]
        });
        try {
            let thrown: unknown;
            try {
                await system.loadManifest(MANIFEST_URL);
            } catch (error) {
                thrown = error;
            }
            assert.instanceOf(thrown, HlodManifestError);
            assert.equal((thrown as HlodManifestError).source, MANIFEST_URL);
            assert.include((thrown as HlodManifestError).message, "HTTP 404");
        } finally {
            system.dispose();
            fetchStub.restore();
        }
    });
});

function validFetchedManifest(): Record<string, unknown> {
    return {
        version: 1,
        frame: FRAME,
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
                anchor: [100, 100, 0],
                bounds: { min: [-100, -100, 0], max: [100, 100, 14] },
                asset: "veg-l0/veg-l0-0-0.glb",
                type: "glb"
            }
        ]
    };
}
