/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import { Box3, Group, Vector3 } from "three/webgpu";

import { HlodLevel } from "../src/hlod/HlodLevel";
import { HlodManifestError, type HlodManifest, parseHlodManifest } from "../src/hlod/HlodManifest";
import type {
    HlodProxy,
    HlodProxyFactory,
    HlodProxyLoadRequest
} from "../src/hlod/HlodProxyFactory";
import { HlodSystem, type HlodFrameState } from "../src/hlod/HlodSystem";
import { distanceToBox, worldBoundsOf } from "../src/hlod/HlodTile";

/**
 * Unit tests for the rendering semantics the HLOD runtime inherited from UE.
 *
 * UE anchors (5.8.4 sparse checkout):
 * - `SceneVisibility.cpp:6288-6292` — every HLOD node tests its OWN bounds for
 *   near/far draw-range culling; the parent's bounds never decide a child's fade.
 * - `SceneVisibility.cpp:6351-6361` / `ApplyNodeFadingToChildren` — a fading node
 *   keeps its direct children force-visible so a hand-over has coverage.
 * - `SceneManagement.cpp:28-30,93-101` — dithered LOD transition is time-based
 *   (`lod.TemporalLag = 0.5s`), not a distance band.
 * - `LODActor.cpp:917-936` — an HLOD proxy ORs its sub-actors' shadow flags.
 * - `UnrealEngine.h:414-424` — FOV distance scale is a clamped lerp, squared
 *   before it scales the draw distances (`SceneVisibility.cpp:6240-6245`).
 *
 * Where flywave deliberately differs (distance-band fade instead of the 0.5s
 * temporal lag, no proxy shadow flags, no FOV scaling) the difference is
 * reported in the progress notes instead of being asserted as compliant.
 */
const FRAME = { type: "cartesian", unit: "meter" } as const;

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

/** Factory that resolves every load on the next microtask. */
class ImmediateFactory implements HlodProxyFactory {
    readonly type = "glb";
    readonly requestedIds: string[] = [];
    readonly proxies = new Map<string, TestProxy>();

    load(request: HlodProxyLoadRequest): Promise<HlodProxy> {
        this.requestedIds.push(request.tileId);
        const proxy = new TestProxy();
        this.proxies.set(request.tileId, proxy);
        return Promise.resolve(proxy);
    }
}

async function flush(): Promise<void> {
    for (let i = 0; i < 8; i++) {
        await Promise.resolve();
    }
}

function level(id: string, parent: string | null, min: number, fade: number) {
    const index = id === "veg-l0" ? 0 : id === "veg-l1" ? 1 : 2;
    return { id, parent, tileSize: 100 * 2 ** index, minVisibleDistance: min, fadeRange: fade };
}

function tile(
    id: string,
    levelId: string,
    parentId: string | null,
    children: string[],
    centerX: number,
    halfX: number
) {
    return {
        id,
        levelId,
        parentId,
        children,
        anchor: [centerX, 200, 0] as [number, number, number],
        bounds: {
            min: [-halfX, -200, 0] as [number, number, number],
            max: [halfX, 200, 20] as [number, number, number]
        },
        asset: `${id}.glb`,
        type: "glb" as const
    };
}

/**
 * Three-level chain with two mid-level tiles at very different distances from a
 * camera on the +X side. The coarse root box ends at x=800, the near mid tile at
 * x=800 and the far mid tile at x=400.
 */
function asymmetricManifest(): HlodManifest {
    return parseHlodManifest({
        version: 1,
        frame: FRAME,
        tileSize: 100,
        levels: [
            level("veg-l0", "veg-l1", 100, 50),
            level("veg-l1", "veg-l2", 300, 200),
            level("veg-l2", null, 1000, 200)
        ],
        tiles: [
            tile("root", "veg-l2", null, ["mid-near", "mid-far"], 400, 400),
            tile("mid-near", "veg-l1", "root", ["fine-near"], 600, 200),
            tile("fine-near", "veg-l0", "mid-near", [], 700, 100),
            tile("mid-far", "veg-l1", "root", ["fine-far"], 200, 200),
            tile("fine-far", "veg-l0", "mid-far", [], 300, 100)
        ]
    });
}

function validTwoLevelData(): Record<string, unknown> {
    return {
        version: 1,
        frame: FRAME,
        tileSize: 100,
        levels: [level("veg-l0", "veg-l1", 260, 60), level("veg-l1", null, 900, 120)],
        tiles: [
            tile("root", "veg-l1", null, ["leaf"], 200, 200),
            tile("leaf", "veg-l0", "root", [], 100, 100)
        ]
    };
}

describe("HLOD rendering semantics against UE 5.8.4", () => {
    describe("distanceToBox / worldBoundsOf", () => {
        const cases = [
            { name: "inside the box", point: [50, 50, 5], expected: 0 },
            { name: "on the +X face", point: [100, 50, 5], expected: 0 },
            { name: "10m past +X", point: [110, 50, 5], expected: 10 },
            { name: "10m past -Y", point: [50, -10, 5], expected: 10 },
            { name: "diagonal X/Z corner", point: [110, 50, 25], expected: Math.sqrt(125) },
            { name: "all three axes", point: [110, -10, 25], expected: 15 },
            { name: "large negative coordinates", point: [-110, 50, 5], expected: 110 }
        ] as const;
        const box = new Box3(new Vector3(0, 0, 0), new Vector3(100, 100, 20));

        for (const row of cases) {
            it(`distanceToBox: ${row.name}`, () => {
                const point = new Vector3(...row.point);
                assert.closeTo(distanceToBox(point, box), row.expected, 1e-9);
            });
        }

        it("worldBoundsOf adds the anchor to both bounds corners", () => {
            const bounds = worldBoundsOf(tile("t", "veg-l0", null, [], 100, 50));
            assert.deepEqual(bounds.min.toArray(), [50, 0, 0]);
            assert.deepEqual(bounds.max.toArray(), [150, 400, 20]);
        });
    });

    describe("HlodLevel fade weights", () => {
        const cases = [
            { name: "below threshold", distance: 99, expected: 0 },
            { name: "at threshold", distance: 100, expected: 0 },
            { name: "quarter through band", distance: 112.5, expected: 0.25 },
            { name: "half through band", distance: 125, expected: 0.5 },
            { name: "at band end", distance: 150, expected: 1 },
            { name: "past band end", distance: 1000, expected: 1 }
        ] as const;
        const levelObject = new HlodLevel(level("veg-l0", "veg-l1", 100, 50), 0);

        for (const row of cases) {
            it(`proxyWeightAt: ${row.name}`, () => {
                assert.closeTo(levelObject.proxyWeightAt(row.distance), row.expected, 1e-12);
            });
        }

        it("deactivation uses the switch-back band and never goes negative", () => {
            assert.closeTo(levelObject.deactivationDistance(), 50, 1e-12);
            assert.closeTo(levelObject.deactivationDistance(200), 0, 1e-12);
            assert.closeTo(levelObject.deactivationDistance(-10), 100, 1e-12);
        });

        it("a zero fade range is a hard threshold", () => {
            const hard = new HlodLevel(level("veg-l0", "veg-l1", 100, 0), 0);
            assert.strictEqual(hard.proxyWeightAt(99), 0);
            assert.strictEqual(hard.proxyWeightAt(100), 1);
        });
    });

    describe("per-node draw range (SceneVisibility.cpp:6288-6292)", () => {
        it("records each tile's own bounds distance, not the root distance", async () => {
            const sceneRoot = new Group();
            const factory = new ImmediateFactory();
            const system = new HlodSystem({ sceneRoot, proxyFactories: [factory] });
            system.setManifest(asymmetricManifest());
            const state: HlodFrameState = { cameraPosition: new Vector3(1150, 200, 0) };

            system.update(state);
            await flush();
            system.update(state);

            const tileById = new Map(system.tiles.map(entry => [entry.id, entry]));
            assert.closeTo(tileById.get("root")!.distance, 350, 1e-9);
            assert.closeTo(tileById.get("mid-near")!.distance, 350, 1e-9);
            assert.closeTo(tileById.get("mid-far")!.distance, 750, 1e-9);
        });

        it("fades a mid-level tile by its own distance, not its root's", async () => {
            const sceneRoot = new Group();
            const factory = new ImmediateFactory();
            const system = new HlodSystem({ sceneRoot, proxyFactories: [factory] });
            system.setManifest(asymmetricManifest());
            const state: HlodFrameState = { cameraPosition: new Vector3(1150, 200, 0) };

            system.update(state);
            await flush();
            system.update(state);

            const tileById = new Map(system.tiles.map(entry => [entry.id, entry]));
            const near = tileById.get("mid-near")!;
            const far = tileById.get("mid-far")!;
            // Root distance 350 puts L1 at (350-300)/200 = 0.25. The near mid
            // tile sees the same 350; the far one sees 750, past its fade band.
            assert.closeTo(near.opacity, 0.25, 1e-6);
            assert.closeTo(far.opacity, 1, 1e-6);
        });

        it("requests proxies of the fading level's children (ApplyNodeFadingToChildren)", async () => {
            const sceneRoot = new Group();
            const factory = new ImmediateFactory();
            const system = new HlodSystem({ sceneRoot, proxyFactories: [factory] });
            system.setManifest(asymmetricManifest());

            system.update({ cameraPosition: new Vector3(1150, 200, 0) });

            // Root distance 350 is inside the near mid tile's own fade band, so
            // its L0 child must be loaded for the hand-over. The far mid tile is
            // already past its band (750): it is fully opaque and needs no finer
            // coverage. This is the per-node rule from SceneVisibility.cpp.
            assert.include(factory.requestedIds, "fine-near");
            assert.notInclude(factory.requestedIds, "fine-far");
            assert.include(factory.requestedIds, "mid-near");
            assert.include(factory.requestedIds, "mid-far");
        });
    });

    describe("FOV-scaled draw distances (SceneVisibility.cpp:6240-6245)", () => {
        const config = {
            fieldOfViewAffectsHlod: true,
            minAngle: 40,
            maxAngle: 120,
            minAngleScale: 1,
            maxAngleScale: 0.5
        };

        it("scales the HLOD level threshold by the UE FOV scale", () => {
            const state: HlodFrameState = {
                cameraPosition: new Vector3(1050, 200, 0),
                fieldOfViewDegrees: 120
            };
            const scaled = new HlodSystem({
                sceneRoot: new Group(),
                proxyFactories: [new ImmediateFactory()],
                viewDistanceScale: config
            });
            scaled.setManifest(asymmetricManifest());
            scaled.update(state);

            const plain = new HlodSystem({
                sceneRoot: new Group(),
                proxyFactories: [new ImmediateFactory()]
            });
            plain.setManifest(asymmetricManifest());
            plain.update(state);

            // Root box ends at x=800: distance 250. L1's threshold is 300;
            // at 120 deg the scale is 0.5, so the threshold becomes 150.
            assert.strictEqual(scaled.getActiveLevelIndex("root"), 1);
            assert.strictEqual(plain.getActiveLevelIndex("root"), 0);
        });

        it("does not scale when FOV scaling is disabled", () => {
            const system = new HlodSystem({
                sceneRoot: new Group(),
                proxyFactories: [new ImmediateFactory()],
                viewDistanceScale: { ...config, fieldOfViewAffectsHlod: false }
            });
            system.setManifest(asymmetricManifest());
            system.update({
                cameraPosition: new Vector3(1050, 200, 0),
                fieldOfViewDegrees: 120
            });
            assert.strictEqual(system.getActiveLevelIndex("root"), 0);
        });
    });

    describe("manifest structural invariants", () => {
        it("rejects two levels with equal minVisibleDistance", () => {
            const data = validTwoLevelData();
            (data.levels as Array<Record<string, unknown>>)[0].minVisibleDistance = 900;
            assert.throws(() => parseHlodManifest(data), HlodManifestError, /strictly/);
        });

        const outsideCases = [
            { name: "+X", anchor: [1000, 200, 0] as [number, number, number] },
            { name: "-Y", anchor: [100, -500, 0] as [number, number, number] },
            { name: "+Z", anchor: [100, 200, 500] as [number, number, number] }
        ] as const;

        for (const row of outsideCases) {
            it(`rejects a child tile whose bounds fall outside its parent (${row.name})`, () => {
                const data = validTwoLevelData();
                (data.tiles as Array<Record<string, unknown>>)[1].anchor = [...row.anchor];
                assert.throws(
                    () => parseHlodManifest(data),
                    HlodManifestError,
                    /outside its parent tile/
                );
            });
        }

        it("accepts a child tile touching the parent bounds exactly", () => {
            const data = validTwoLevelData();
            (data.tiles as Array<Record<string, unknown>>)[1].anchor = [300, 200, 0];
            assert.doesNotThrow(() => parseHlodManifest(data));
        });
    });

    describe("temporal dithered hand-over (SceneManagement.cpp:93-127)", () => {
        async function setupTemporal() {
            const sceneRoot = new Group();
            const factory = new ImmediateFactory();
            const system = new HlodSystem({
                sceneRoot,
                proxyFactories: [factory],
                temporalLodTransition: true
            });
            system.setManifest(asymmetricManifest());
            const far: HlodFrameState = {
                cameraPosition: new Vector3(1150, 200, 0),
                timeSeconds: 0
            };
            const near: HlodFrameState = {
                cameraPosition: new Vector3(300, 200, 0),
                timeSeconds: 1
            };
            system.update(far);
            await flush();
            system.update(far);
            return { system, near };
        }

        it("fades by time, not by the distance band, when a level changes", async () => {
            const { system, near } = await setupTemporal();
            system.update(near);
            const tileById = new Map(system.tiles.map(entry => [entry.id, entry]));
            // At distance 0 the distance-band rule would give L0 weight 0.
            // UE's T after the first sample is 0.5, so both sides keep 0.5.
            assert.closeTo(tileById.get("mid-near")!.opacity, 0.5, 1e-6);
            assert.closeTo(tileById.get("fine-near")!.opacity, 0.5, 1e-6);
        });

        it("gives the two sides complementary shares at T != 0.5", async () => {
            const { system, near } = await setupTemporal();
            system.update(near);
            // Between samples T = (1.4 - 0.5 - 0) / 1 = 0.9; no new sample is
            // taken yet, so the old side keeps 0.1 and the new side takes 0.9.
            system.update({ ...near, timeSeconds: 1.4 });
            const tileById = new Map(system.tiles.map(entry => [entry.id, entry]));
            assert.closeTo(tileById.get("mid-near")!.opacity, 0.1, 1e-6);
            assert.closeTo(tileById.get("fine-near")!.opacity, 0.9, 1e-6);
        });

        it("finishes the hand-over and hides the old level", async () => {
            const { system, near } = await setupTemporal();
            system.update(near);
            await flush();
            system.update({ ...near, timeSeconds: 3.3 });
            const tileById = new Map(system.tiles.map(entry => [entry.id, entry]));
            assert.strictEqual(tileById.get("mid-near")!.opacity, 0);
            assert.strictEqual(tileById.get("mid-far")!.opacity, 0);
            assert.strictEqual(tileById.get("fine-near")!.opacity, 1);
            assert.strictEqual(tileById.get("fine-far")!.opacity, 1);
        });

        it("stays on the distance band when the option is off", async () => {
            const sceneRoot = new Group();
            const system = new HlodSystem({
                sceneRoot,
                proxyFactories: [new ImmediateFactory()]
            });
            system.setManifest(asymmetricManifest());
            const near: HlodFrameState = {
                cameraPosition: new Vector3(300, 200, 0),
                timeSeconds: 1
            };
            system.update(near);
            await flush();
            system.update(near);
            const tileById = new Map(system.tiles.map(entry => [entry.id, entry]));
            // Distance band: fine-near is 300 m from its box, past L0's band.
            // The temporal hand-over instead held it at 0.5 at the same camera.
            assert.strictEqual(tileById.get("fine-near")!.opacity, 1);
        });
    });
});
