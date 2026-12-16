/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Phase-3 page depth pass tests: geometry lands in exactly the mapped pool pages with
 * reversed-Z depth, unmapped pages stay at 0, and the band mapping is page-aligned.
 *
 * The allocated canvas pages are computed programmatically by projecting the box corners
 * through the level matrices (no hand arithmetic), and each canvas page maps to a
 * sequential pool page. The box footprint is asymmetric on purpose, which makes the
 * y-flip mutation decisive.
 */

import { assert } from "chai";
import {
    BoxGeometry,
    Camera,
    InstancedMesh,
    Matrix4,
    Mesh,
    MeshBasicNodeMaterial,
    MeshLambertNodeMaterial,
    Scene,
    Vector3
} from "three/webgpu";

import {
    type IVirtualShadowMapPageDepthLevel,
    buildPageBands,
    VirtualShadowMapPageDepthPass
} from "../src/composing/vsm/VirtualShadowMapPageDepthPass";
import { VsmDepthPrepass } from "../src/composing/vsm/VsmDepthPrepass";
import {
    type IVsmTestContext,
    createVsmDepthTestContext,
    disposeVsmDepthTestContext,
    readTextureChannelR,
    waitForGpu
} from "./VsmDepthPrepassTestUtils";

const POOL_PAGES_X = 8;
const MAX_PHYSICAL_PAGES = 128;
const POOL_TEXELS = POOL_PAGES_X * 128; // 1024
const LEVEL_RADIUS_CM = 1024;
const CANVAS_TEXELS = 16384;

/** Straight-on light view: eye at the origin looking down -z (world cm, camera-relative). */
function buildLevelMatrices(): { worldToView: Matrix4; viewToClip: Matrix4 } {
    const worldToView = new Matrix4().lookAt(
        new Vector3(0, 0, 0),
        new Vector3(0, 0, -1),
        new Vector3(0, 1, 0)
    );
    // Reversed-Z orthographic over the level's full canvas: view distance t = -z_view,
    // t in [near=1, far=4096] -> clip.z = (far - t) / (far - near); x / y scaled by 1/radius.
    const far = 4096;
    const near = 1;
    const proj = new Matrix4();
    proj.set(
        1 / LEVEL_RADIUS_CM,
        0,
        0,
        0,
        0,
        1 / LEVEL_RADIUS_CM,
        0,
        0,
        0,
        0,
        1 / (far - near),
        far / (far - near),
        0,
        0,
        0,
        1
    );
    return { worldToView, viewToClip: proj.multiply(worldToView) };
}

/** Projects world cm (camera-relative) to canvas UV (0..1 over the virtual canvas). */
function worldToCanvasUv(
    worldToClip: Matrix4,
    x: number,
    y: number,
    z: number
): { u: number; v: number } {
    const v = new Vector3(x, y, z);
    const e = worldToClip.elements;
    const cx = e[0] * v.x + e[4] * v.y + e[8] * v.z + e[12];
    const cy = e[1] * v.x + e[5] * v.y + e[9] * v.z + e[13];
    const cw = e[3] * v.x + e[7] * v.y + e[11] * v.z + e[15];
    return {
        u: (cx / cw) * 0.5 + 0.5,
        v: 0.5 - (cy / cw) * 0.5
    };
}

function pageBlock(page: [number, number]): { x0: number; x1: number; y0: number; y1: number } {
    return {
        x0: page[0] * 128,
        x1: (page[0] + 1) * 128,
        y0: page[1] * 128,
        y1: (page[1] + 1) * 128
    };
}

function countNonZero(
    depths: Float32Array,
    block: { x0: number; x1: number; y0: number; y1: number }
): number {
    let count = 0;
    for (let y = block.y0; y < block.y1; ++y) {
        for (let x = block.x0; x < block.x1; ++x) {
            if (depths[y * POOL_TEXELS + x] > 0) count++;
        }
    }
    return count;
}

describe("VSM page depth pass (phase 3)", function () {
    this.timeout(600000);

    let context: IVsmTestContext | null = null;

    before(async function () {
        this.timeout(120000);
        context = await createVsmDepthTestContext(POOL_TEXELS, POOL_TEXELS);
        if (context === null) this.skip();
    });

    after(() => {
        disposeVsmDepthTestContext(context);
        context = null;
    });

    it("box depth lands in exactly the mapped pool pages; unmapped pages stay 0", async () => {
        const ctx = context!;
        const pass = new VirtualShadowMapPageDepthPass(ctx.renderer, {
            physicalPagesX: POOL_PAGES_X,
            maxPhysicalPages: MAX_PHYSICAL_PAGES,
            deriveDepthMaterial: source => source
        });
        const scene = new Scene();
        const box = new Mesh(new BoxGeometry(60, 60, 60), new MeshBasicNodeMaterial());
        box.castShadow = true;
        box.position.set(100, 100, -400);
        box.updateMatrixWorld(true);
        scene.add(box);
        const camera = new Camera();
        const { worldToView, viewToClip } = buildLevelMatrices();

        // Project the box corners to canvas page coordinates; pool pages are assigned
        // sequentially in the same order (row-major over the touched canvas rows).
        const { worldToClip } = { worldToClip: viewToClip.multiply(worldToView) };
        const corners: Array<[number, number, number]> = [];
        for (const sx of [-1, 1]) {
            for (const sy of [-1, 1]) {
                for (const sz of [-1, 1]) {
                    corners.push([100 + sx * 30, 100 + sy * 30, -400 + sz * 30]);
                }
            }
        }
        let minPageX = 128;
        let maxPageX = 0;
        let minPageY = 128;
        let maxPageY = 0;
        for (const [x, y, z] of corners) {
            const { u, v } = worldToCanvasUv(worldToClip, x, y, z);
            const px = Math.floor((u * CANVAS_TEXELS) / 128);
            const py = Math.floor((v * CANVAS_TEXELS) / 128);
            minPageX = Math.min(minPageX, px);
            maxPageX = Math.max(maxPageX, px);
            minPageY = Math.min(minPageY, py);
            maxPageY = Math.max(maxPageY, py);
        }
        // The full bounding rectangle of the footprint; pool pages assigned sequentially
        // row-major (consecutive in both coordinates, as the band contract requires).
        const allocatedPages: Array<[number, number, number, number]> = [];
        for (let py = minPageY; py <= maxPageY; ++py) {
            for (let px = minPageX; px <= maxPageX; ++px) {
                allocatedPages.push([px, py, px - minPageX, py - minPageY]);
            }
        }
        assert.isAbove(allocatedPages.length, 0, "box footprint must touch some pages");
        assert.isBelow(allocatedPages.length, 128, "footprint must fit the pool");

        const levels: IVirtualShadowMapPageDepthLevel[] = [
            { worldToView, viewToClip, allocatedPages, levelRadiusCm: LEVEL_RADIUS_CM }
        ];
        try {
            pass.renderPageDepths({ scene, camera, levels });
            await waitForGpu(ctx.device);
            const flat = await readTextureChannelR(
                ctx.renderer,
                pass.poolTexture,
                POOL_TEXELS,
                POOL_TEXELS
            );
            const depths = new Float32Array(POOL_TEXELS * POOL_TEXELS);
            for (let i = 0; i < depths.length; ++i) depths[i] = flat[i * 4];

            const corner70 = countNonZero(depths, pageBlock([7, 0]));
            const corner77 = countNonZero(depths, pageBlock([7, 7]));
            const total = countNonZero(depths, {
                x0: 0,
                x1: POOL_TEXELS,
                y0: 0,
                y1: POOL_TEXELS
            });
            let emptyMapped = 0;
            let filledTotal = 0;
            for (const [_px, _py, ppx, ppy] of allocatedPages) {
                const nonzero = countNonZero(depths, pageBlock([ppx, ppy]));
                filledTotal += nonzero;
                if (nonzero < 64) emptyMapped++;
            }
            // eslint-disable-next-line no-console
            console.log(
                `P3 PAGE DEPTH: mapped=${allocatedPages.length} emptyMapped=${emptyMapped} ` +
                    `filledTexels=${filledTotal} corner(7,0)=${corner70} ` +
                    `corner(7,7)=${corner77} totalNonZero=${total}`
            );
            for (const [cx, cy, ppx, ppy] of allocatedPages) {
                const nonzero = countNonZero(depths, pageBlock([ppx, ppy]));
                assert.isAbove(
                    nonzero,
                    64,
                    `mapped pool page (${ppx},${ppy}) for canvas page (${cx},${cy}) must contain depth`
                );
            }
            assert.equal(corner70, 0, "unmapped pool page (7,0) must stay at 0");
            assert.equal(corner77, 0, "unmapped pool page (7,7) must stay at 0");
            assert.equal(total - filledTotal, 0, "depth must stay inside the mapped pool pages");
            ctx.errors.assertNone("page depth pass");
        } finally {
            pass.dispose();
        }
    });

    it("instanced mesh casters land in the mapped pool pages (fx city shape)", async () => {
        // The stress-test city is ONE InstancedMesh with hundreds of instances. If the page
        // depth pass loses the instance matrices, the whole city vanishes from the pool and
        // every VSM sample reads "no occluder" (the live black-frame bug).
        const ctx = context!;
        // Derivation shape of VsmDepthPrepass.getDepthMaterial (a fresh NodeMaterial with
        // the source's depth policy), instead of the pass-through the first case uses.
        const pass = new VirtualShadowMapPageDepthPass(ctx.renderer, {
            physicalPagesX: POOL_PAGES_X,
            maxPhysicalPages: MAX_PHYSICAL_PAGES,
            deriveDepthMaterial: source => {
                const prepass = new VsmDepthPrepass(ctx.renderer);
                // The REAL derivation the production page depth pass consumes
                // (MapRenderingManager hands prepass.getDepthMaterialFor over).
                const derived = prepass.getDepthMaterialFor(source);
                derived.colorWrite = false;
                return derived;
            }
        });
        const scene = new Scene();
        // fx-shadow-stress uses a MeshLambertNodeMaterial on the city: bisect whether the
        // real derivation loses instancing/lights-node specifics for that material class.
        const instanced = new InstancedMesh(
            new BoxGeometry(40, 40, 40),
            new MeshLambertNodeMaterial(),
            9
        );
        instanced.castShadow = true;
        const instanceMatrix = new Matrix4();
        const centres: Array<[number, number, number]> = [];
        let placed = 0;
        for (const gx of [-1, 0, 1]) {
            for (const gz of [-1, 0, 1]) {
                const centre: [number, number, number] = [gx * 110, 0, -400 + gz * 55];
                instanceMatrix.makeTranslation(centre[0], centre[1], centre[2]);
                instanced.setMatrixAt(placed, instanceMatrix);
                centres.push(centre);
                placed++;
            }
        }
        instanced.instanceMatrix.needsUpdate = true;
        instanced.updateMatrixWorld(true);
        scene.add(instanced);
        const camera = new Camera();
        const { worldToView, viewToClip } = buildLevelMatrices();
        const worldToClip = viewToClip.clone().multiply(worldToView);

        const corners: Array<[number, number, number]> = [];
        for (const [cx, cy, cz] of centres) {
            for (const sx of [-1, 1]) {
                for (const sy of [-1, 1]) {
                    for (const sz of [-1, 1]) {
                        corners.push([cx + sx * 20, cy + sy * 20, cz + sz * 20]);
                    }
                }
            }
        }
        let minPageX = 128;
        let maxPageX = 0;
        let minPageY = 128;
        let maxPageY = 0;
        for (const [x, y, z] of corners) {
            const { u, v } = worldToCanvasUv(worldToClip, x, y, z);
            const px = Math.floor((u * CANVAS_TEXELS) / 128);
            const py = Math.floor((v * CANVAS_TEXELS) / 128);
            minPageX = Math.min(minPageX, px);
            maxPageX = Math.max(maxPageX, px);
            minPageY = Math.min(minPageY, py);
            maxPageY = Math.max(maxPageY, py);
        }
        const allocatedPages: Array<[number, number, number, number]> = [];
        for (let py = minPageY; py <= maxPageY; ++py) {
            for (let px = minPageX; px <= maxPageX; ++px) {
                allocatedPages.push([px, py, px - minPageX, py - minPageY]);
            }
        }
        assert.isAbove(allocatedPages.length, 0);
        assert.isBelow(allocatedPages.length, 128, "the 3x3 cluster must fit the pool");

        const levels: IVirtualShadowMapPageDepthLevel[] = [
            { worldToView, viewToClip, allocatedPages, levelRadiusCm: LEVEL_RADIUS_CM }
        ];
        try {
            pass.renderPageDepths({ scene, camera, levels });
            await waitForGpu(ctx.device);
            const flat = await readTextureChannelR(
                ctx.renderer,
                pass.poolTexture,
                POOL_TEXELS,
                POOL_TEXELS
            );
            const depths = new Float32Array(POOL_TEXELS * POOL_TEXELS);
            for (let i = 0; i < depths.length; ++i) depths[i] = flat[i * 4];
            // Only pages that an instance's centre actually touches must hold depth: the
            // bounding rectangle's corners legitimately hold no geometry.
            let touchedEmpty = 0;
            let touched = 0;
            for (const [centreX, , centreZ] of centres) {
                const { u, v } = worldToCanvasUv(worldToClip, centreX, 0, centreZ);
                const px = Math.floor((u * CANVAS_TEXELS) / 128);
                const py = Math.floor((v * CANVAS_TEXELS) / 128);
                const poolPage = allocatedPages.find(
                    ([pageX, pageY]) => pageX === px && pageY === py
                );
                if (poolPage === undefined) continue;
                touched++;
                if (countNonZero(depths, pageBlock([poolPage[2], poolPage[3]])) < 64) {
                    touchedEmpty++;
                }
            }
            // eslint-disable-next-line no-console
            console.log(
                `P3 INSTANCED: mapped=${allocatedPages.length} touched=${touched} ` +
                    `touchedEmpty=${touchedEmpty}`
            );
            assert.isAbove(touched, 0, "instance centres must land on mapped pages");
            assert.equal(
                touchedEmpty,
                0,
                "pool pages under instance centres must contain instanced-mesh depth"
            );
            ctx.errors.assertNone("instanced page depth");
        } finally {
            pass.dispose();
        }
    });

    it("buildPageBands merges consecutive runs per row", () => {
        const bands = buildPageBands([
            [0, 2, 0, 2],
            [1, 2, 1, 2],
            [2, 2, 2, 2],
            [0, 5, 4, 5],
            [3, 5, 5, 5]
        ]);
        assert.equal(bands.length, 3);
        assert.deepEqual(
            bands.find(band => band.canvasY === 2),
            { canvasX0: 0, canvasX1: 2, canvasY: 2, poolX0: 0, poolY0: 2 }
        );
        const row5a = bands.find(band => band.canvasY === 5 && band.canvasX0 === 0);
        const row5b = bands.find(band => band.canvasY === 5 && band.canvasX0 === 3);
        assert.isDefined(row5a);
        assert.isDefined(row5b);
        assert.equal(row5a!.poolX0, 4);
        assert.equal(row5b!.poolX0, 5);
    });

    it("known open: Nanite geometry submission and real-scene validation (phase-3 ticket)", async function () {
        // Nanite casters (compute-rasterized depth) are not submitted by this pass yet;
        // real-scene validation with terrain / 3D Tiles follows the nanite integration.
        this.skip();
    });
});
