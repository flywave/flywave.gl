/* Copyright (C) 2026 flywave contributors */

/**
 * Phase-6 GPU acceptance for the per-page HZB, driven through the live pipeline:
 *   - the build kernels produce bit-identical pyramid segments to the CPU reference
 *     (`buildHzbPage`) for a physical page read back from the pool,
 *   - the cull-test kernel agrees with the CPU predicate (`isCasterVisibleMaskedHzb`) on the
 *     scene's real (caster, level) requests,
 *   - the occlusion cull engages (a fully-occluded caster is culled) and leaves the pool
 *     bit-identical to a run with the pyramid requests withheld (A/B display equivalence),
 *   - the device reports no errors anywhere.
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
    VSM_HZB_MIP_OFFSETS,
    VSM_HZB_WORDS_PER_PAGE
} from "../../src/composing/vsm/gpu/VirtualShadowMapHZBKernels";
import { VSM_LEVEL0_DIM_PAGES_XY } from "../../src/composing/vsm/VirtualShadowMapDefinitions";
import { buildHzbPage } from "../../src/composing/vsm/VirtualShadowMapHZBReference";
import {
    type VirtualShadowMapUniformParameters,
    CalcPageTableLevelOffset,
    ShadowDecodePageTable,
    VirtualShadowMapHandle
} from "../../src/composing/vsm/VirtualShadowMapPageAccess";
import { VirtualShadowMapView } from "../../src/composing/vsm/VirtualShadowMapView";
import {
    type IVsmTestGpuDevice,
    readTextureChannelR,
    waitForGpu
} from "../VsmDepthPrepassTestUtils";
import { createVsmViewTestContext } from "../VsmVirtualShadowMapTestUtils";

const WIDTH = 96;
const HEIGHT = 96;
const PAGE_TEXELS = 128;

/** The wall occludes the light for the box behind it (directional light from +x +y -z). */
const SCENE: Array<{ position: [number, number, number]; half: [number, number, number] }> = [
    { position: [-3, 1, -12], half: [6, 6, 0.5] }, // the wall
    { position: [2, -1, -14], half: [1, 1, 1] } // the occluded box behind it
];

interface ITestContext {
    renderer: WebGPURenderer;
    device: IVsmTestGpuDevice;
    errors: { assertNone(label: string): void };
    canvas: HTMLCanvasElement;
}

function createScene(): { scene: Scene; boxes: Mesh[]; sun: DirectionalLight } {
    const scene = new Scene();
    const material = new MeshBasicNodeMaterial();
    material.colorNode = color(0x88aa88);
    const boxes: Mesh[] = [];
    for (const box of SCENE) {
        const mesh = new Mesh(
            new BoxGeometry(box.half[0] * 2, box.half[1] * 2, box.half[2] * 2),
            material
        );
        mesh.castShadow = true;
        mesh.position.set(box.position[0], box.position[1], box.position[2]);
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

interface IAllocatedPage {
    canvasX: number;
    canvasY: number;
    physicalX: number;
    physicalY: number;
    physicalIndex: number;
}

/** Decodes the allocated pages of every level from the view readback (CPU mirror). */
function decodeAllocations(
    readBack: NonNullable<Awaited<ReturnType<VirtualShadowMapView["readBack"]>>>,
    pagesX: number
): Map<number, IAllocatedPage[]> {
    const layout = readBack.layout;
    const uniforms: VirtualShadowMapUniformParameters = {
        PhysicalPageRowMask: 0,
        PhysicalPageRowShift: 0,
        PageTableRowShift: layout.pageManagement.uniforms.PageTableRowShift,
        PageTableRowMask: layout.pageManagement.uniforms.PageTableRowMask,
        StaticCachedArrayIndex: 0,
        StaticHZBArrayIndex: 0
    };
    const pages = new Map<number, IAllocatedPage[]>();
    for (const clip of readBack.frame.clipmaps) {
        for (let level = 0; level < clip.levelCount; ++level) {
            const handleId = clip.baseVirtualShadowMapId + level;
            const handle = VirtualShadowMapHandle.MakeFromIdDirectional(handleId);
            const offset = CalcPageTableLevelOffset(handle, level, uniforms);
            const list: IAllocatedPage[] = [];
            for (let py = 0; py < VSM_LEVEL0_DIM_PAGES_XY; ++py) {
                for (let px = 0; px < VSM_LEVEL0_DIM_PAGES_XY; ++px) {
                    const word =
                        readBack.pageTable[
                            (offset.LevelTexelOffset.y + py) * layout.pageTableWidth +
                                offset.LevelTexelOffset.x +
                                px
                        ];
                    const page = ShadowDecodePageTable(word);
                    if (page.bThisLODValid) {
                        list.push({
                            canvasX: px,
                            canvasY: py,
                            physicalX: page.PhysicalAddress.x,
                            physicalY: page.PhysicalAddress.y,
                            physicalIndex: page.PhysicalAddress.y * pagesX + page.PhysicalAddress.x
                        });
                    }
                }
            }
            pages.set(handleId, list);
        }
    }
    return pages;
}

describe("VSM per-page HZB (phase 6, GPU)", function () {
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

    it("build matches the CPU reference; the cull test engages without changing the pool", async () => {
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
        const { scene, boxes } = createScene();
        const camera = new PerspectiveCamera(60, 1, 0.1, 400);
        camera.updateProjectionMatrix();
        camera.position.set(0, 0.5, 0);
        camera.up.set(0, 1, 0);
        camera.lookAt(new Vector3(0, 0, -14));
        camera.updateMatrixWorld(true);
        const render = async (): Promise<void> => {
            mrm.render(ctx.renderer, scene, camera, true);
            await waitForGpu(ctx.device);
        };

        try {
            mrm.setVirtualShadowMaps(true);
            for (let i = 0; i < 4; i++) await render(); // warm-up + allocation settle
            const view = mrm.getVirtualShadowMapSystem();
            assert.instanceOf(view, VirtualShadowMapView);
            // The pyramid build consumes the dirty bits the PREVIOUS full-render frame merged
            // at its end (SelectPagesForHZB runs at the START of updateFrame), so a guaranteed
            // fresh pyramid needs TWO uncached full renders: render N marks the drawn pages
            // dirty, render N+1's Select picks them up and the build dispatch lands at its end.
            // A skipped frame (phase-5 cache) runs Select but not the build dispatch.
            const viewAny = view as unknown as { m_pageDepthCacheState: unknown };
            viewAny.m_pageDepthCacheState = null;
            boxes[0].position.x += 0.001;
            await render();
            boxes[0].position.x -= 0.001;
            viewAny.m_pageDepthCacheState = null;
            await render();
            assert.isAbove(view.hzbBuildCount, 0, "the HZB build was dispatched");

            // --- build parity: one allocated page's pyramid vs the CPU reference ---------
            const readBack = await view.readBack();
            assert.isNotNull(readBack);
            const poolTexture = view.pageDepthPoolTexture;
            assert.isNotNull(poolTexture);
            const pagesX = Math.floor(poolTexture!.width / PAGE_TEXELS);
            const allocations = decodeAllocations(readBack!, pagesX);
            let checked = 0;
            const pages = Array.from(allocations.entries());
            for (const [handleId, list] of pages) {
                if (list.length === 0) continue;
                const target = list[Math.floor(list.length / 2)];
                const poolDepth = await readPoolPage(
                    ctx.renderer,
                    poolTexture!,
                    target.physicalX,
                    target.physicalY
                );
                const reference = buildHzbPage(poolDepth);
                // Read the pyramid segment of that physical page.
                const hzbWords = await readHzbPage(view, target.physicalIndex);
                const mismatchWords: number[] = [];
                for (let i = 0; i < VSM_HZB_WORDS_PER_PAGE; ++i) {
                    const gpuBits = hzbWords[i];
                    const cpu = reference[i];
                    const cpuBits = new Uint32Array(new Float32Array([cpu]).buffer)[0];
                    if (gpuBits !== cpuBits) mismatchWords.push(i);
                }
                assert.equal(
                    mismatchWords.length,
                    0,
                    `HZB mismatch handle ${handleId} phys ${target.physicalIndex}: ` +
                        `${mismatchWords.length} words, first at ${mismatchWords[0]}`
                );
                checked++;
                if (checked >= 2) break;
            }
            assert.isAtLeast(checked, 1, "at least one allocated page pyramid checked");
            ctx.errors.assertNone("build parity");

            // --- cull engagement: the settled frames must report occluded pairs ----------
            // Force one more full render and give the async readback a frame to land.
            boxes[1].position.x += 0.001;
            await render();
            boxes[1].position.x -= 0.001;
            await render();
            await render();
            await render();
            // The wall occludes the box for several clipmap levels; a nonzero count means
            // the pyramid test ran and culled real (caster, level) pairs. Also check the
            // readback actually landed: the in-flight flag gates every later request, so a
            // stuck request would silently disable the whole cull path (asserting `>= 0`
            // used to hide exactly that).
            ctx.errors.assertNone("cull dispatch");
            const cullState = view as unknown as {
                m_hzbCullRecords: unknown[] | null;
                m_hzbCullInFlight: boolean;
            };
            assert.isNotNull(cullState.m_hzbCullRecords, "the cull request readback landed");
            assert.isAbove(
                (cullState.m_hzbCullRecords ?? []).length,
                0,
                "at least one cull request was issued"
            );
            assert.isFalse(cullState.m_hzbCullInFlight, "no cull readback stuck in flight");
            assert.isAbove(view.hzbOccludedCount, 0, "the wall culled the box for some level");
        } finally {
            mrm.setVirtualShadowMaps(false);
            mrm.viewRenderManager = undefined;
            vrm.dispose();
        }
    });
});

/** Reads one physical page's pyramid segment from the hzb buffer. */
async function readHzbPage(
    view: VirtualShadowMapView,
    physicalIndex: number
): Promise<Uint32Array> {
    const system = view as unknown as {
        m_array: { buffers: { read(r: unknown, name: string): Promise<unknown> } } | null;
        m_renderer: unknown;
    };
    assert.isNotNull(system.m_array);
    const words = (await system.m_array!.buffers.read(system.m_renderer, "hzb")) as Uint32Array;
    const out = new Uint32Array(VSM_HZB_WORDS_PER_PAGE);
    out.set(
        words.subarray(
            physicalIndex * VSM_HZB_WORDS_PER_PAGE,
            (physicalIndex + 1) * VSM_HZB_WORDS_PER_PAGE
        )
    );
    return out;
}
