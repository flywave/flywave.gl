/* Copyright (C) 2026 flywave contributors */

/**
 * Table-driven CPU tests for the phase-5 page-depth cache predicate
 * (`VirtualShadowMapPageDepthCache`): the skip decision that lets a frame leave the
 * physical pool untouched when every drawing input is bit-identical to the provenance of
 * its content. No GPU involved; the GPU-level behaviour is pinned by
 * `test/vsm-gpu/VirtualShadowMapPageDepthCacheGpuTest.ts`.
 */

import { assert } from "chai";
import { BoxGeometry, Mesh, PerspectiveCamera, Scene } from "three/webgpu";

import { collectShadowCasters } from "../src/composing/vsm/VirtualShadowMapCasterCollect";
import {
    type IVirtualShadowMapPageDepthCacheLevel,
    type IVirtualShadowMapPageDepthCacheState,
    type VsmAllocatedPage,
    allocationCoveredByState,
    buildCasterSignature,
    canSkipPageDepthRender
} from "../src/composing/vsm/VirtualShadowMapPageDepthCache";

const LEVEL_A = 8200;
const LEVEL_B = 8201;

const MATRIX_A: number[] = Array.from({ length: 16 }, (_, i) => i + 1);
const MATRIX_B: number[] = Array.from({ length: 16 }, (_, i) => i + 17);
const PAGES_A: VsmAllocatedPage[] = [
    [68, 55, 0, 0],
    [69, 55, 1, 0]
];
const PAGES_B: VsmAllocatedPage[] = [[5, 5, 3, 0]];
const LIGHT = { X: 0.3, Y: 0.5, Z: -0.8 };
const SIGNATURE = [101, 1, ...MATRIX_A];

function makeState(): IVirtualShadowMapPageDepthCacheState {
    return {
        composedMatrices: new Map([
            [LEVEL_A, [...MATRIX_A]],
            [LEVEL_B, [...MATRIX_B]]
        ]),
        allocations: new Map([
            [LEVEL_A, PAGES_A.map(page => [...page] as VsmAllocatedPage)],
            [LEVEL_B, PAGES_B.map(page => [...page] as VsmAllocatedPage)]
        ]),
        lightDirection: { ...LIGHT },
        casterSignature: [...SIGNATURE]
    };
}

function makeLevels(
    overrides: Partial<Record<number, { matrix?: number[]; pages?: VsmAllocatedPage[] }>> = {}
): IVirtualShadowMapPageDepthCacheLevel[] {
    return [
        {
            handleId: LEVEL_A,
            mipLevel: 0,
            composedMatrix: overrides[LEVEL_A]?.matrix ?? MATRIX_A,
            worldComposedMatrix: overrides[LEVEL_A]?.matrix ?? MATRIX_A,
            allocatedPages: overrides[LEVEL_A]?.pages ?? PAGES_A
        },
        {
            handleId: LEVEL_B,
            mipLevel: 1,
            composedMatrix: overrides[LEVEL_B]?.matrix ?? MATRIX_B,
            worldComposedMatrix: overrides[LEVEL_B]?.matrix ?? MATRIX_B,
            allocatedPages: overrides[LEVEL_B]?.pages ?? PAGES_B
        }
    ];
}

describe("VSM page depth cache predicate", () => {
    it("skips when every input is identical", () => {
        assert.isTrue(canSkipPageDepthRender(makeLevels(), LIGHT, SIGNATURE, makeState()));
    });

    it("invalidates when the light direction changed", () => {
        const light = { X: 0.3 + 1e-6, Y: LIGHT.Y, Z: LIGHT.Z };
        assert.isFalse(canSkipPageDepthRender(makeLevels(), light, SIGNATURE, makeState()));
    });

    it("invalidates when a caster appeared or its matrix changed", () => {
        const grown = [...SIGNATURE, 102, 1, ...MATRIX_A];
        assert.isFalse(canSkipPageDepthRender(makeLevels(), LIGHT, grown, makeState()));
        const moved = [...SIGNATURE];
        moved[2] = moved[2] + 0.5; // one world-matrix element differs
        assert.isFalse(canSkipPageDepthRender(makeLevels(), LIGHT, moved, makeState()));
        assert.isFalse(canSkipPageDepthRender(makeLevels(), LIGHT, [], makeState()));
    });

    it("invalidates when a level's composed matrix changed or is unknown", () => {
        const changed = [...MATRIX_A];
        changed[5] += 1e-9;
        const overridden = makeLevels();
        overridden[0] = { ...overridden[0], worldComposedMatrix: changed };
        assert.isFalse(canSkipPageDepthRender(overridden, LIGHT, SIGNATURE, makeState()));
        const unknown: IVirtualShadowMapPageDepthCacheLevel[] = [
            {
                handleId: 9999,
                mipLevel: 0,
                composedMatrix: MATRIX_A,
                worldComposedMatrix: MATRIX_A,
                allocatedPages: []
            }
        ];
        assert.isFalse(canSkipPageDepthRender(unknown, LIGHT, SIGNATURE, makeState()));
    });

    it("invalidates on new or moved pages, not on freed pages", () => {
        const withNew: VsmAllocatedPage[] = [...PAGES_A, [70, 55, 2, 0]];
        assert.isFalse(
            canSkipPageDepthRender(
                makeLevels({ [LEVEL_A]: { pages: withNew } }),
                LIGHT,
                SIGNATURE,
                makeState()
            )
        );
        const movedPhysical: VsmAllocatedPage[] = [[68, 55, 4, 1], PAGES_A[1]];
        assert.isFalse(
            canSkipPageDepthRender(
                makeLevels({ [LEVEL_A]: { pages: movedPhysical } }),
                LIGHT,
                SIGNATURE,
                makeState()
            )
        );
        const freed: VsmAllocatedPage[] = [PAGES_A[0]];
        assert.isTrue(
            canSkipPageDepthRender(
                makeLevels({ [LEVEL_A]: { pages: freed } }),
                LIGHT,
                SIGNATURE,
                makeState()
            )
        );
        assert.isTrue(
            canSkipPageDepthRender(
                makeLevels({ [LEVEL_A]: { pages: [] } }),
                LIGHT,
                SIGNATURE,
                makeState()
            )
        );
    });

    it("invalidates when a handle disappeared from the frame", () => {
        const levels = makeLevels();
        const withoutB = levels.filter(level => level.handleId !== LEVEL_B);
        assert.isTrue(canSkipPageDepthRender(withoutB, LIGHT, SIGNATURE, makeState()));
    });

    it("allocation coverage: empty pages need no snapshot, real pages do", () => {
        assert.isTrue(allocationCoveredByState([], undefined));
        assert.isFalse(allocationCoveredByState(PAGES_A, undefined));
        assert.isTrue(allocationCoveredByState(PAGES_A, [...PAGES_A]));
        const reordered: VsmAllocatedPage[] = [[...PAGES_A[1]], [...PAGES_A[0]]];
        assert.isTrue(allocationCoveredByState(reordered, [...PAGES_A]));
        const changed = [...PAGES_A];
        changed[0] = [68, 55, 0, 1];
        assert.isFalse(allocationCoveredByState(changed, [...PAGES_A]));
    });

    it("caster signature: identity, transform and geometry are all covered", () => {
        const scene = new Scene();
        const meshA = new Mesh(new BoxGeometry(1, 1, 1));
        meshA.castShadow = true;
        meshA.position.set(1, 2, 3);
        meshA.updateMatrixWorld(true);
        scene.add(meshA);
        const meshB = new Mesh(new BoxGeometry(1, 1, 1));
        meshB.castShadow = true;
        meshB.position.set(-1, 0, 2);
        meshB.updateMatrixWorld(true);
        scene.add(meshB);
        // The collector only reads the camera position (the world sphere is camera-relative);
        // the signature itself is camera-independent.
        const camera = new PerspectiveCamera();

        const casters = collectShadowCasters(scene, camera);
        assert.lengthOf(casters, 2, "both shadow-casting meshes collected");
        const signature = buildCasterSignature(casters);
        assert.lengthOf(signature, 36); // two entries: (object id, geometry id) + 16 each

        const again = buildCasterSignature(collectShadowCasters(scene, camera));
        assert.deepEqual(again, signature);

        meshA.position.set(2, 2, 3);
        meshA.updateMatrixWorld(true);
        const moved = buildCasterSignature(collectShadowCasters(scene, camera));
        assert.notDeepEqual(moved, signature);

        meshA.geometry = new BoxGeometry(2, 1, 1);
        const swappedGeometry = buildCasterSignature(collectShadowCasters(scene, camera));
        assert.notDeepEqual(swappedGeometry, moved);
    });

    it("caster signature: a relative-to-eye camera translation cancels out", () => {
        const scene = new Scene();
        const meshA = new Mesh(new BoxGeometry(1, 1, 1));
        meshA.castShadow = true;
        meshA.position.set(1, 2, 3);
        meshA.updateMatrixWorld(true);
        scene.add(meshA);
        const camera = new PerspectiveCamera();
        const baseline = buildCasterSignature(collectShadowCasters(scene, camera));
        // The flywave RTE shift bakes `anchor - camera` into matrixWorld; adding the camera
        // translation back must reproduce the world-anchored signature bit-for-bit.
        const t = { x: 4800.5, y: -1200.25, z: 800.125 };
        meshA.position.set(1 - t.x, 2 - t.y, 3 - t.z);
        meshA.updateMatrixWorld(true);
        const shifted = buildCasterSignature(collectShadowCasters(scene, camera), t);
        assert.deepEqual(shifted, baseline);
        // Without the compensation the raw RTE translation is visible (old behaviour).
        const uncompensated = buildCasterSignature(collectShadowCasters(scene, camera));
        assert.notDeepEqual(uncompensated, baseline);
    });
});
