/* Copyright (C) 2026 flywave contributors */

/**
 * Phase-5 GPU acceptance for the page-depth cache, driven through the live pipeline
 * (`MapRenderingManager` -> depth pre-pass -> VSM view -> page depth pass):
 *   - a static scene + static camera skips the pass on every settled frame (counters),
 *   - the pool content is bit-identical across skip frames (allocated-page readback A/B),
 *   - camera translate (both ways), caster motion and sun motion each invalidate (the next
 *     frame performs a full drawing again),
 *   - the device reports no errors anywhere.
 *
 * The decision logic itself is table-tested without a GPU in
 * `test/VirtualShadowMapPageDepthCacheTest.ts`.
 */

import { assert } from "chai";
import { color } from "three/tsl";
import {
    type WebGPURenderer,
    BoxGeometry,
    DirectionalLight,
    Mesh,
    MeshBasicNodeMaterial,
    PerspectiveCamera,
    Scene,
    Vector3
} from "three/webgpu";

import { MapRenderingManager } from "../../src/composing/MapRenderingManager";
import { ViewRenderManager } from "../../src/composing/vrm/ViewRenderManager";
import {
    type VirtualShadowMapUniformParameters,
    CalcPageTableLevelOffset,
    ShadowDecodePageTable,
    VirtualShadowMapHandle
} from "../../src/composing/vsm/VirtualShadowMapPageAccess";
import {
    type IVirtualShadowMapViewReadback,
    VirtualShadowMapView
} from "../../src/composing/vsm/VirtualShadowMapView";
import {
    type IVsmTestGpuDevice,
    readTextureChannelR,
    waitForGpu
} from "../VsmDepthPrepassTestUtils";
import { createVsmViewTestContext } from "../VsmVirtualShadowMapTestUtils";

const WIDTH = 96;
const HEIGHT = 96;
const PAGE_TEXELS = 128;

const POSE_STATIC = { position: [0, 0.5, 0], target: [0, 0, -10] } as const;
const POSE_MOVED = { position: [2, 1, 1], target: [0, 0, -12] } as const;

const BOXES: Array<{ center: [number, number, number]; half: [number, number, number] }> = [
    { center: [0, -3, -20], half: [80, 0.2, 80] },
    { center: [-4, 0, -8], half: [1.5, 1.5, 1.5] },
    { center: [5, -0.5, -16], half: [2, 2, 2] },
    { center: [0, 1.5, -28], half: [3, 3, 3] }
];

interface ITestContext {
    renderer: WebGPURenderer;
    device: IVsmTestGpuDevice;
    errors: { assertNone(label: string): void };
    canvas: HTMLCanvasElement;
}

function configureCamera(
    camera: PerspectiveCamera,
    pose: { position: readonly number[]; target: readonly number[] }
): void {
    camera.position.set(pose.position[0], pose.position[1], pose.position[2]);
    camera.up.set(0, 1, 0);
    camera.lookAt(new Vector3(pose.target[0], pose.target[1], pose.target[2]));
    camera.updateMatrixWorld(true);
}

function createScene(): { scene: Scene; boxes: Mesh[]; sun: DirectionalLight } {
    const scene = new Scene();
    const material = new MeshBasicNodeMaterial();
    material.colorNode = color(0x88aa88);
    const boxes: Mesh[] = [];
    for (const box of BOXES) {
        const mesh = new Mesh(
            new BoxGeometry(box.half[0] * 2, box.half[1] * 2, box.half[2] * 2),
            material
        );
        mesh.castShadow = true; // the page depth pass draws exactly these casters
        mesh.position.set(box.center[0], box.center[1], box.center[2]);
        scene.add(mesh);
        boxes.push(mesh);
    }
    const sun = new DirectionalLight(0xffffff, 1);
    (sun as unknown as { type: string }).type = "AtmosphereLight";
    sun.position.set(0.3, 0.5, -0.8).normalize().multiplyScalar(1e5);
    sun.castShadow = false;
    scene.add(sun);
    scene.add(sun.target);
    return { scene, boxes, sun };
}

/** Reads one physical pool page's depth (R channel) through the float export helper. */
async function readPoolPage(
    renderer: WebGPURenderer,
    texture: { width: number; height: number },
    pageX: number,
    pageY: number
): Promise<Float32Array> {
    const full = await readTextureChannelR(
        renderer,
        texture as never,
        texture.width,
        texture.height
    );
    const width = texture.width;
    const out = new Float32Array(PAGE_TEXELS * PAGE_TEXELS);
    for (let y = 0; y < PAGE_TEXELS; ++y) {
        const sourceRow = (pageY * PAGE_TEXELS + y) * width + pageX * PAGE_TEXELS;
        for (let x = 0; x < PAGE_TEXELS; ++x) out[y * PAGE_TEXELS + x] = full[(sourceRow + x) * 4];
    }
    return out;
}

/** First allocated physical page of the first clipmap level, from the frame readback. */
function firstAllocatedPoolPage(
    readBack: IVirtualShadowMapViewReadback,
    pageTable: Uint32Array
): [number, number] {
    const layout = readBack.layout;
    const uniforms: VirtualShadowMapUniformParameters = {
        PhysicalPageRowMask: 0,
        PhysicalPageRowShift: 0,
        PageTableRowShift: layout.pageManagement.uniforms.PageTableRowShift,
        PageTableRowMask: layout.pageManagement.uniforms.PageTableRowMask,
        StaticCachedArrayIndex: 0,
        StaticHZBArrayIndex: 0
    };
    for (const clip of readBack.frame.clipmaps) {
        for (let level = 0; level < clip.levelCount; ++level) {
            const handle = VirtualShadowMapHandle.MakeFromIdDirectional(
                clip.baseVirtualShadowMapId + level
            );
            const offset = CalcPageTableLevelOffset(handle, 0, uniforms);
            for (let py = 0; py < 128; ++py) {
                for (let px = 0; px < 128; ++px) {
                    const addressX = offset.LevelTexelOffset.x + px;
                    const addressY = offset.LevelTexelOffset.y + py;
                    const word = pageTable[addressY * layout.pageTableWidth + addressX];
                    const page = ShadowDecodePageTable(word);
                    if (page.bThisLODValid) {
                        return [page.PhysicalAddress.x, page.PhysicalAddress.y];
                    }
                }
            }
        }
    }
    assert.fail("no allocated page found in the page table");
}

describe("VSM page depth cache (phase 5, GPU)", function () {
    this.timeout(600000);

    let context: ITestContext | null = null;

    before(async function () {
        this.timeout(180000);
        context = await createVsmViewTestContext(WIDTH, HEIGHT);
        if (context === null) this.skip();
    });

    after(() => {
        if (context !== null) {
            context.renderer.dispose();
            context.canvas.remove();
            context = null;
        }
    });

    it("static scene skips the pass, every change invalidates, pool stays intact", async () => {
        const ctx = context!;
        const vrm = new ViewRenderManager(ctx.renderer);
        vrm.config.antialiasing = "none";
        vrm.config.toneMappingMode = "none";
        vrm.config.lensFlare.enabled = false;
        vrm.config.autoExposure.enabled = false;
        const mrm = new MapRenderingManager(WIDTH, HEIGHT, undefined);
        mrm.viewRenderManager = vrm;
        mrm.antialiasing = "none";
        mrm.virtualShadowMapOptions = {
            cvarOverrides: {
                "r.Shadow.Virtual.MaxPhysicalPages": 64,
                "r.Shadow.Virtual.Clipmap.FirstLevel": 6,
                "r.Shadow.Virtual.Clipmap.LastLevel": 16
            },
            arrayOptions: {
                // Real pool width in texels (karma device limit): the row width the
                // orchestrator and the page depth pass must share.
                physicalPoolTextureWidth: 8192,
                pageTableEntriesPerRow: 1,
                maxPhysicalPages: 64
            }
        };
        const { scene, boxes, sun } = createScene();
        const camera = new PerspectiveCamera(60, 1, 0.1, 400);
        camera.updateProjectionMatrix();
        configureCamera(camera, POSE_STATIC);
        const render = async (): Promise<void> => {
            mrm.render(ctx.renderer, scene, camera, true);
            await waitForGpu(ctx.device);
        };
        /** Renders until `wanted` consecutive skip frames happened (bounded). */
        const drainToSkips = async (v: VirtualShadowMapView, wanted: number): Promise<boolean> => {
            let consecutive = 0;
            let guard = 0;
            while (consecutive < wanted && guard < 8) {
                const skips = v.pageDepthSkipCount;
                await render();
                consecutive = v.pageDepthSkipCount > skips ? consecutive + 1 : 0;
                guard++;
            }
            return consecutive >= wanted;
        };

        try {
            mrm.setVirtualShadowMaps(true);
            // Warm-up: graph build + camera projection stabilization + allocation settle.
            for (let i = 0; i < 3; i++) await render();
            for (let i = 0; i < 3; i++) await render(); // unmeasured settle frames
            const view = mrm.getVirtualShadowMapSystem();
            assert.instanceOf(view, VirtualShadowMapView);
            let rendersBefore = view.pageDepthRenderCount;
            const skipsBefore = view.pageDepthSkipCount;

            // --- static frames: the pool must be left untouched -----------------------
            for (let i = 0; i < 3; i++) await render();
            assert.strictEqual(
                view.pageDepthRenderCount,
                rendersBefore,
                "static frames must not re-run the page depth pass"
            );
            assert.strictEqual(
                view.pageDepthSkipCount - skipsBefore,
                3,
                "static frames must be counted as skips"
            );
            assert.isAbove(view.lastPageDepthRenderedPages, 0, "the drawing covered pages");

            // --- pool content stability across a skip frame (A/B) ---------------------
            const readBack = await view.readBack();
            assert.isNotNull(readBack);
            const poolTexture = view.pageDepthPoolTexture;
            assert.isNotNull(poolTexture);
            const [poolX, poolY] = firstAllocatedPoolPage(readBack!, readBack!.pageTable);
            const beforeSkip = await readPoolPage(ctx.renderer, poolTexture!, poolX, poolY);
            await render(); // skip frame
            const afterSkip = await readPoolPage(ctx.renderer, poolTexture!, poolX, poolY);
            assert.deepEqual(
                afterSkip,
                beforeSkip,
                "a skip frame must leave the allocated pool page untouched"
            );
            ctx.errors.assertNone("static + skip frames");

            // --- camera translate invalidates (and moving back invalidates again) -----
            rendersBefore = view.pageDepthRenderCount;
            configureCamera(camera, POSE_MOVED);
            await render();
            assert.strictEqual(view.pageDepthRenderCount, rendersBefore + 1, "camera move");
            configureCamera(camera, POSE_STATIC);
            await render();
            assert.strictEqual(
                view.pageDepthRenderCount,
                rendersBefore + 2,
                "camera move back (provenance was overwritten)"
            );
            // The allocation readback pipeline converges at one readback per frame with a
            // racing phase; skip frames must resume after it (bounded drain).
            assert.isTrue(await drainToSkips(view, 2), "camera-settled skips resume");

            // --- caster motion invalidates --------------------------------------------
            rendersBefore = view.pageDepthRenderCount;
            boxes[1].position.x += 2;
            await render();
            assert.strictEqual(view.pageDepthRenderCount, rendersBefore + 1, "caster moved");
            boxes[1].position.x -= 2;
            await render();
            assert.strictEqual(view.pageDepthRenderCount, rendersBefore + 2, "caster moved back");
            assert.isTrue(await drainToSkips(view, 2), "caster-settled skips resume");
            ctx.errors.assertNone("camera + caster invalidations");

            // --- sun motion invalidates -----------------------------------------------
            rendersBefore = view.pageDepthRenderCount;
            sun.position.set(0.6, 0.4, -0.7).normalize().multiplyScalar(1e5);
            await render();
            assert.strictEqual(view.pageDepthRenderCount, rendersBefore + 1, "sun moved");
            // The re-oriented clipmap rebuilds the allocation; the readback pipeline
            // converges at one readback per frame with a racing phase. Bounded drain:
            // if skips never resume, something really oscillates.
            assert.isTrue(await drainToSkips(view, 3), "sun-settled skips resume");
            ctx.errors.assertNone("sun invalidation");
        } finally {
            mrm.setVirtualShadowMaps(false);
            mrm.viewRenderManager = undefined;
            vrm.dispose();
        }
    });
});
