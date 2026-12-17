/* Copyright (C) 2026 flywave contributors */

/**
 * UE 5.8.4 static page cache (`r.Shadow.Virtual.Cache=1`), CPU driver: caster
 * classification (`EShadowCacheInvalidationBehavior` / `IsMeshShapeOftenMoving` stand-ins),
 * camera-cancelled entry diff, per-level page-rect attribution, and the merge of the
 * caster-driven dirty rectangles into the structural page-depth decision.
 *
 * Expectations are hand-computed (see the per-case comments); the mutation sensitivity of
 * the merge (union vs. intersection) and of the invalidation tolerances was verified by
 * flipping them in a scratch copy (flip union->intersection: the merge cases go red; flip
 * the translation epsilon to exact compare: the jitter cases go red).
 */

import { expect } from "chai";
import { BufferGeometry, Matrix4, Mesh, MeshBasicMaterial, SkinnedMesh } from "three/webgpu";
import {
    type IVsmCasterCacheEntry,
    type VsmCasterPageRect,
    buildCasterCacheEntries,
    casterEntryChanged,
    casterPageRect,
    computeCasterAttribution,
    diffCasterCacheEntries,
    isCasterOftenMoving,
    pageRectCoversPage,
    readShadowCacheInvalidationBehavior
} from "../src/composing/vsm/VirtualShadowMapCasterCache";
import {
    type IVirtualShadowMapPageDepthCacheLevel,
    type IVirtualShadowMapPageDepthDrawDecision,
    type IVsmCasterDirtyInput,
    type VsmAllocatedPage,
    mergeDecisionWithCasterDirty
} from "../src/composing/vsm/VirtualShadowMapPageDepthCache";
import type { IVsmShadowCaster } from "../src/composing/vsm/VirtualShadowMapCasterCollect";

function makeCaster(absolutePosition: [number, number, number]): IVsmShadowCaster {
    const mesh = new Mesh(new BufferGeometry(), new MeshBasicMaterial());
    mesh.matrixWorld.makeTranslation(absolutePosition[0], absolutePosition[1], absolutePosition[2]);
    return {
        object: mesh,
        geometry: mesh.geometry,
        materials: [mesh.material as MeshBasicMaterial],
        worldSphere: { center: { x: 0, y: 0, z: 0 }, radius: 1 } as IVsmShadowCaster["worldSphere"]
    };
}

describe("VirtualShadowMapCasterCache", () => {
    describe("readShadowCacheInvalidationBehavior", () => {
        it("defaults to auto (UE SceneTypes.h:224-225)", () => {
            const mesh = new Mesh(new BufferGeometry(), new MeshBasicMaterial());
            expect(readShadowCacheInvalidationBehavior(mesh)).to.equal("auto");
        });

        const overrides: Array<[string, string]> = [
            ["always", "always"],
            ["rigid", "rigid"],
            ["static", "static"],
            ["auto", "auto"]
        ];
        for (const [value, expected] of overrides) {
            it(`reads the override "${value}"`, () => {
                const mesh = new Mesh(new BufferGeometry(), new MeshBasicMaterial());
                mesh.userData["vsmShadowCacheBehavior"] = value;
                expect(readShadowCacheInvalidationBehavior(mesh)).to.equal(expected);
            });
        }

        it("falls back to auto on unknown strings", () => {
            const mesh = new Mesh(new BufferGeometry(), new MeshBasicMaterial());
            mesh.userData["vsmShadowCacheBehavior"] = "wat";
            expect(readShadowCacheInvalidationBehavior(mesh)).to.equal("auto");
        });
    });

    describe("isCasterOftenMoving", () => {
        it("a plain mesh is not often moving", () => {
            const mesh = new Mesh(new BufferGeometry(), new MeshBasicMaterial());
            expect(isCasterOftenMoving(mesh)).to.equal(false);
        });

        it("a skinned mesh is often moving (UE IsMeshShapeOftenMoving analog)", () => {
            const mesh = new SkinnedMesh(new BufferGeometry(), new MeshBasicMaterial());
            expect(isCasterOftenMoving(mesh)).to.equal(true);
        });

        it("a morph-target mesh is often moving", () => {
            const mesh = new Mesh(new BufferGeometry(), new MeshBasicMaterial());
            mesh.morphTargetInfluences = [0];
            expect(isCasterOftenMoving(mesh)).to.equal(true);
        });
    });

    describe("buildCasterCacheEntries / diffCasterCacheEntries", () => {
        it("cancels camera translation: a world-static caster survives camera motion", () => {
            // Absolute position (1000, 0, 0); the RTE scene graph stores matrixWorld
            // translations as absolute - camera. Re-adding the camera must reconstruct the
            // same absolute elements bit-exactly (the SAME object across frames, as in
            // production - different object ids would legitimately read as remove+add).
            const caster = makeCaster([1000, 0, 0]); // matrixWorld translation (1000,0,0)
            const frame1 = buildCasterCacheEntries([caster], { x: 0, y: 0, z: 0 });
            caster.object.matrixWorld.makeTranslation(997, 0, 0); // camera moved by (3,0,0)
            const frame2 = buildCasterCacheEntries([caster], { x: 3, y: 0, z: 0 });
            // Finite-value assertions first: a NaN cancellation bug would otherwise make
            // the deep-equality below vacuously green (NaN deepEquals NaN).
            expect(frame1[0].elements[12]).to.equal(1000);
            expect(frame2[0].elements[12]).to.equal(1000);
            expect(frame2[0].elements).to.deep.equal(frame1[0].elements);
            expect(diffCasterCacheEntries(frame1, frame2).unchanged).to.equal(true);
        });

        it("classifies behavior and often-moving onto entries", () => {
            const caster = makeCaster([0, 0, 0]);
            caster.object.userData["vsmShadowCacheBehavior"] = "always";
            const entries = buildCasterCacheEntries([caster], undefined);
            expect(entries[0].behavior).to.equal("always");
            expect(entries[0].oftenMoving).to.equal(false); // behavior override wins
        });

        it("sub-epsilon translation jitter does not invalidate (0.05 mm)", () => {
            const a = new Array<number>(16).fill(0);
            a[0] = 1;
            a[5] = 1;
            a[10] = 1;
            a[15] = 1;
            a[12] = 1000;
            a[13] = 2;
            a[14] = 3;
            const b = a.slice();
            b[12] += 5e-5; // below VSM_CASTER_TRANSLATION_EPSILON (1e-4 m)
            expect(casterEntryChanged(a, b)).to.equal(false);
            const c = a.slice();
            c[12] += 0.01; // 1 cm: a real move
            expect(casterEntryChanged(a, c)).to.equal(true);
        });

        it("sub-epsilon rotation jitter does not invalidate", () => {
            const a = new Array<number>(16).fill(0);
            a[0] = 1;
            a[5] = 1;
            a[10] = 1;
            a[15] = 1;
            const b = a.slice();
            b[0] += 5e-8; // below VSM_CASTER_TRANSFORM_EPSILON (1e-7)
            expect(casterEntryChanged(a, b)).to.equal(false);
            const c = a.slice();
            c[0] += 2e-7; // above the epsilon
            expect(casterEntryChanged(a, c)).to.equal(true);
        });

        it("a moved auto caster changes; a static-behavior caster does not", () => {
            const movedA = makeCaster([0, 0, 0]);
            const movedB = makeCaster([5, 0, 0]); // 5 m: real move
            const staticA = makeCaster([0, 0, 0]);
            const staticB = makeCaster([5, 0, 0]);
            staticA.object.userData["vsmShadowCacheBehavior"] = "static";
            staticB.object.userData["vsmShadowCacheBehavior"] = "static";
            const previous = buildCasterCacheEntries([movedA, staticA], undefined);
            const current = buildCasterCacheEntries([movedB, staticB], undefined);
            const diff = diffCasterCacheEntries(previous, current);
            expect(diff.changed.size).to.equal(1);
            expect(diff.changed.has(current[0].key)).to.equal(true); // moved auto only
            expect(diff.unchanged).to.equal(false);
        });

        it("an always-behavior caster invalidates every frame", () => {
            const a = makeCaster([0, 0, 0]);
            const b = makeCaster([0, 0, 0]); // bit-identical matrix
            a.object.userData["vsmShadowCacheBehavior"] = "always";
            b.object.userData["vsmShadowCacheBehavior"] = "always";
            const diff = diffCasterCacheEntries(
                buildCasterCacheEntries([a], undefined),
                buildCasterCacheEntries([b], undefined)
            );
            expect(diff.changed.size).to.equal(1);
        });

        it("an often-moving caster invalidates every frame", () => {
            const skinned = new SkinnedMesh(new BufferGeometry(), new MeshBasicMaterial());
            skinned.matrixWorld.identity();
            const casterA: IVsmShadowCaster = {
                object: skinned,
                geometry: skinned.geometry,
                materials: [skinned.material as MeshBasicMaterial],
                worldSphere: {
                    center: { x: 0, y: 0, z: 0 },
                    radius: 1
                } as IVsmShadowCaster["worldSphere"]
            };
            const casterB: IVsmShadowCaster = {
                object: skinned,
                geometry: skinned.geometry,
                materials: [skinned.material as MeshBasicMaterial],
                worldSphere: casterA.worldSphere
            };
            const diff = diffCasterCacheEntries(
                buildCasterCacheEntries([casterA], undefined),
                buildCasterCacheEntries([casterB], undefined)
            );
            expect(diff.changed.size).to.equal(1);
        });

        it("a removed caster lands in removed with churn; an added one in changed", () => {
            const a = makeCaster([0, 0, 0]);
            const b = makeCaster([10, 0, 0]);
            const c = makeCaster([20, 0, 0]);
            const previous = buildCasterCacheEntries([a, b], undefined);
            // Frame 2: `a` disappeared, `c` appeared, `b` unchanged.
            const current = buildCasterCacheEntries([b, c], undefined);
            const diff = diffCasterCacheEntries(previous, current);
            expect(diff.removed.size).to.equal(1);
            expect(diff.removed.has(previous[0].key)).to.equal(true);
            expect(diff.changed.has(current[1].key)).to.equal(true); // added
            expect(diff.churn).to.equal(0.5);
        });

        it("an empty previous frame counts as full churn", () => {
            const caster = makeCaster([0, 0, 0]);
            const diff = diffCasterCacheEntries([], buildCasterCacheEntries([caster], undefined));
            expect(diff.churn).to.equal(1);
        });
    });

    describe("casterPageRect", () => {
        // Affine clip mapping: clipX = 0.005 * x_cm, clipY = 0.005 * y_cm, w = 1.
        // u = clipX * 0.5 + 0.5, v = 0.5 - clipY * 0.5; one page = 1/128 of the canvas.
        const scaleMatrix = new Matrix4().set(
            0.005,
            0,
            0,
            0,
            0,
            0.005,
            0,
            0,
            0,
            0,
            1,
            0,
            0,
            0,
            0,
            1
        );
        const elements = Array.from(scaleMatrix.elements);

        it("hand-computed rectangle for a centred sphere r = 100 cm", () => {
            // clipX/clipY = +-0.5 -> u/v in [0.25, 0.75] -> page span 32..96 (64-wide at
            // 128 pages), dilated by one page on each side: [31, 31, 96, 96].
            expect(casterPageRect(elements, { x: 0, y: 0, z: 0 }, 100)).to.deep.equal([
                31, 31, 96, 96
            ]);
        });

        it("clamps to the canvas for a huge sphere", () => {
            // r = 10000 cm -> clip radius 50 -> u/v far outside; the clamped full canvas.
            expect(casterPageRect(elements, { x: 0, y: 0, z: 0 }, 10000)).to.deep.equal([
                0, 0, 127, 127
            ]);
        });

        it("returns null when the sphere projects entirely outside the canvas", () => {
            // center clipX = 6.5 -> u = 3.75: far beyond page 127.
            expect(casterPageRect(elements, { x: 1300, y: 0, z: 0 }, 100)).to.equal(null);
        });

        it("returns undefined on a degenerate w row", () => {
            const degenerate = elements.slice();
            degenerate[15] = 2; // w row [0,0,0,2]: not the plain ortho row
            expect(casterPageRect(degenerate, { x: 0, y: 0, z: 0 }, 100)).to.equal(undefined);
        });
    });

    describe("computeCasterAttribution", () => {
        const scaleMatrix = new Matrix4().set(
            0.005,
            0,
            0,
            0,
            0,
            0.005,
            0,
            0,
            0,
            0,
            1,
            0,
            0,
            0,
            0,
            1
        );
        const levels = [{ handleId: 7, worldComposedMatrix: Array.from(scaleMatrix.elements) }];

        it("adds the view origin (metres; the matrix carries the x100 scale itself)", () => {
            // Caster at relative (10, 0, 0) m with view origin (1000, 0, 0) m: absolute
            // centre (1010, 0, 0) m -> the synthetic matrix maps it far outside the canvas.
            const caster = makeCaster([10, 0, 0]);
            caster.worldSphere = {
                center: { x: 10, y: 0, z: 0 },
                radius: 1
            } as IVsmShadowCaster["worldSphere"];
            const result = computeCasterAttribution(levels, [caster], { x: 1000, y: 0, z: 0 });
            const rect = result.attribution
                .get(caster.object.id * 4294967296 + caster.geometry.id)
                ?.get(7);
            // The direct call with the same absolute inputs must agree exactly.
            expect(rect).to.equal(
                casterPageRect(levels[0].worldComposedMatrix, { x: 1010, y: 0, z: 0 }, 1)
            );
            expect(rect).to.equal(null); // outside the canvas per the hand computation above
            expect(result.degenerateLevels.size).to.equal(0);
        });

        it("collects degenerate levels", () => {
            const degenerate = Array.from(scaleMatrix.elements);
            degenerate[15] = 2;
            const caster = makeCaster([0, 0, 0]);
            const result = computeCasterAttribution(
                [{ handleId: 3, worldComposedMatrix: degenerate }],
                [caster],
                undefined
            );
            expect(result.degenerateLevels.has(3)).to.equal(true);
        });
    });

    describe("pageRectCoversPage", () => {
        const rect: VsmCasterPageRect = [5, 6, 8, 9];
        it("covers interior and edges", () => {
            expect(pageRectCoversPage(rect, 5, 6)).to.equal(true);
            expect(pageRectCoversPage(rect, 8, 9)).to.equal(true);
            expect(pageRectCoversPage(rect, 7, 7)).to.equal(true);
        });
        it("rejects outside pages", () => {
            expect(pageRectCoversPage(rect, 4, 6)).to.equal(false);
            expect(pageRectCoversPage(rect, 8, 10)).to.equal(false);
        });
    });

    describe("mergeDecisionWithCasterDirty", () => {
        function level(
            handleId: number,
            allocated: VsmAllocatedPage[]
        ): IVirtualShadowMapPageDepthCacheLevel {
            return {
                handleId,
                mipLevel: 0,
                composedMatrix: [0],
                worldComposedMatrix: [0],
                allocatedPages: allocated
            };
        }
        function page(cx: number, cy: number): VsmAllocatedPage {
            return [cx, cy, 0, 0];
        }
        function decision(
            pagesToDraw: Map<number, readonly VsmAllocatedPage[] | null>,
            dirtyPageCount: number
        ): IVirtualShadowMapPageDepthDrawDecision {
            return { nothingToDraw: dirtyPageCount === 0, dirtyPageCount, pagesToDraw };
        }

        it("passes the decision through when no extra input exists", () => {
            const levels = [level(1, [page(3, 3)])];
            const structural = decision(new Map([[1, [page(3, 3)]]]), 1);
            const merged = mergeDecisionWithCasterDirty(levels, structural, new Map());
            expect(merged).to.equal(structural);
        });

        it("unions structural dirty pages with the changed caster's rectangle", () => {
            // Static page survival: A moved away (structural dirty), the mover's rectangle
            // covers B; C belongs to untouched static casters and must NOT be redrawn.
            const allocated = [page(5, 5), page(6, 5), page(7, 5)];
            const levels = [level(1, allocated)];
            const structural = decision(new Map([[1, [page(5, 5)]]]), 1);
            const extra = new Map<number, IVsmCasterDirtyInput>([
                [1, { rects: [[6, 5, 6, 5]], full: false }]
            ]);
            const merged = mergeDecisionWithCasterDirty(levels, structural, extra);
            expect(merged.pagesToDraw.get(1)).to.deep.equal([page(5, 5), page(6, 5)]);
            expect(merged.dirtyPageCount).to.equal(2);
            expect(merged.nothingToDraw).to.equal(false);
        });

        it("deduplicates pages the rectangle shares with the structural set", () => {
            const levels = [level(1, [page(5, 5), page(6, 5)])];
            const structural = decision(new Map([[1, [page(5, 5)]]]), 1);
            const extra = new Map<number, IVsmCasterDirtyInput>([
                [1, { rects: [[5, 5, 6, 5]], full: false }]
            ]);
            const merged = mergeDecisionWithCasterDirty(levels, structural, extra);
            expect(merged.pagesToDraw.get(1)).to.deep.equal([page(5, 5), page(6, 5)]);
            expect(merged.dirtyPageCount).to.equal(2);
        });

        it("a degenerate attribution invalidates the level in full", () => {
            const allocated = [page(5, 5), page(6, 5)];
            const levels = [level(1, allocated)];
            const structural = decision(new Map(), 0);
            const extra = new Map<number, IVsmCasterDirtyInput>([[1, { rects: [], full: true }]]);
            const merged = mergeDecisionWithCasterDirty(levels, structural, extra);
            expect(merged.pagesToDraw.get(1)).to.equal(null);
            expect(merged.dirtyPageCount).to.equal(2);
            expect(merged.nothingToDraw).to.equal(false);
        });

        it("a structural full redraw stays full (no double accounting)", () => {
            const allocated = [page(5, 5), page(6, 5)];
            const levels = [level(1, allocated)];
            const structural = decision(
                new Map<number, readonly VsmAllocatedPage[] | null>([[1, null]]),
                2
            );
            const extra = new Map<number, IVsmCasterDirtyInput>([
                [1, { rects: [[5, 5, 5, 5]], full: false }]
            ]);
            const merged = mergeDecisionWithCasterDirty(levels, structural, extra);
            expect(merged.pagesToDraw.get(1)).to.equal(null);
            expect(merged.dirtyPageCount).to.equal(2);
        });

        it("a structural-undefined level with only rectangle coverage draws the rect pages", () => {
            // decidePageDepthDrawing omits handles with no structural dirty pages; the
            // changed caster's rectangle alone must still select its pages.
            const allocated = [page(5, 5), page(6, 5)];
            const levels = [level(1, allocated)];
            const structural = decision(new Map(), 0);
            const extra = new Map<number, IVsmCasterDirtyInput>([
                [1, { rects: [[6, 5, 6, 5]], full: false }]
            ]);
            const merged = mergeDecisionWithCasterDirty(levels, structural, extra);
            expect(merged.pagesToDraw.get(1)).to.deep.equal([page(6, 5)]);
            expect(merged.dirtyPageCount).to.equal(1);
        });

        it("a rectangle covering nothing stays nothingToDraw", () => {
            const allocated = [page(5, 5)];
            const levels = [level(1, allocated)];
            const structural = decision(new Map(), 0);
            const extra = new Map<number, IVsmCasterDirtyInput>([
                [1, { rects: [[100, 100, 101, 101]], full: false }]
            ]);
            const merged = mergeDecisionWithCasterDirty(levels, structural, extra);
            expect(merged.nothingToDraw).to.equal(true);
            expect(merged.dirtyPageCount).to.equal(0);
            expect(merged.pagesToDraw.size).to.equal(0);
        });
    });
});
