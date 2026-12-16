/* Copyright (C) 2025 flywave.gl contributors */

/**
 * VSM page depth pass: renders scene geometry into the allocated pages of the physical
 * page pool, the phase-3 counterpart of UE's `RenderVirtualShadowMaps`
 * (`ShadowDepthRendering.cpp` / `ShadowDepthVertexShader.usf`).
 *
 * Mechanism substitutions relative to UE (design decisions, all verified by probes):
 * - WebGPU cannot write storage buffers from fragment shaders through three r187
 *   (phase-3 probe PC1: fragment atomicMax statements never execute), so the page pool
 *   is a `depth32float` attachment and geometry writes depth through the rasterizer,
 *   not `InterlockedMax(asuint(DeviceZ))` (`ShadowDepthPixelShader.usf:88-105`).
 *   Reversed depth + `greater` gives the same keep-the-nearest result as the atomic max.
 * - UE clips geometry to the uncached-page rectangle with `SV_ClipDistance`
 *   (`ShadowDepthVertexShader.usf:54-63`). There is no user clip distance in WebGPU;
 *   instead every allocated-page run gets its own viewport + scissor rectangle. Probe
 *   PC6 proved that for the depth plane (depth depends only on x/y) scissor rectangles
 *   keep the exact same pixel set and depth values as clipping, up to measure-zero
 *   edge rounding.
 * - Submission granularity: UE draws once per (mesh draw command, mip view) with a full
 *   virtual canvas and per-pixel page-table scattering. That scatter cannot be expressed
 *   on an attachment, so this pass draws once per (allocated-page run, level) with the
 *   run's virtual rectangle folded into the projection matrix ("band submission"). The
 *   virtual texel -> pool pixel mapping is page-aligned by construction; draw count is
 *   runs x casters instead of pages x casters.
 * - Allocation knowledge arrives from the caller (CPU mirror of the allocator, 1 frame
 *   of latency). UE reads it on the GPU with zero latency.
 *   TODO(vsm-phase3): GPU readback of the allocated-page rects to close the latency.
 * - Nanite geometry is not submitted yet. TODO(vsm-phase3-nanite).
 *
 * Per UE, the pass does NOT flip culling (`ShadowDepthRendering.cpp:2148-2162`:
 * `bShadowReversesCulling` is only true for one-pass point lights) and uses the source
 * material's own side, matching the depth-material derivation shared with T2a.
 */

import type { Camera, DepthTexture, Material, Scene, WebGPURenderer } from "three/webgpu";
import {
    AlwaysDepth,
    ArrayCamera,
    BufferAttribute,
    BufferGeometry,
    DoubleSide,
    Matrix4,
    Mesh,
    MeshBasicNodeMaterial,
    OrthographicCamera
} from "three/webgpu";

import { type IVsmShadowCaster, collectShadowCasters } from "./VirtualShadowMapCasterCollect";
import { VsmDepthTarget } from "./VsmDepthTarget";

/** UE `VSM_PAGE_SIZE` (`VirtualShadowMapDefinitions.h`). */
const PAGE_SIZE = 128;

/** Canvas pages per row: the virtual canvas is 16384 texels across. */
const CANVAS_PAGES_PER_ROW = 128;

    /** A caster whose sphere is farther than this factor times the level radius is skipped. */
    const LEVEL_CULL_FACTOR = 1.5;

    /**
     * Fixed sub-camera count for the single-caster ArrayCamera batch path. The count must stay
     * constant across frames/levels: three's camera accessors cache their uniform arrays and the
     * WebGPU backend rebuilds its per-camera index bind groups whenever `cameras.length` changes
     * (measured: varying counts caused recurring 50 ms hitches). Unused slots disable their
     * layer mask so the backend skips their draw.
     */
    const BAND_CAMERA_SLOTS = 64;

export interface IVirtualShadowMapPageDepthLevel {
    /** World (cm, camera-relative) -> light view space, three column-major. */
    worldToView: Matrix4;
    /** Light view space -> clip (reversed Z) over the whole 16384x16384 virtual canvas. */
    viewToClip: Matrix4;
    /**
     * Allocated pages as [canvasPageX, canvasPageY, poolPageX, poolPageY]: the canvas page
     * of this level's virtual grid and the pool page its depth lands in. Runs must be
     * consecutive in BOTH coordinates (they are merged into rectangle bands).
     */
    allocatedPages: Array<[number, number, number, number]>;
    /** World radius (cm) the level covers, for conservative caster culling. */
    levelRadiusCm: number;
}

export interface IVirtualShadowMapPageDepthFrameInput {
    /** The live scene; casters are collected from it (same rule as the T2a pre-pass). */
    scene: Scene;
    /** Main (RTE) camera for caster collection. */
    camera: Camera;
    levels: IVirtualShadowMapPageDepthLevel[];
    /**
     * Phase-6 HZB occlusion culling: per level, the casters the previous frame's pyramid
     * proved fully occluded (they must NOT be submitted for that level). Index-aligned with
     * `levels`; null / missing entries submit everything (the pre-phase-6 behavior).
     */
    culledObjectsPerLevel?: Array<Set<Mesh> | null>;
}

export interface IVirtualShadowMapPageDepthPassOptions {
    physicalPagesX: number;
    maxPhysicalPages: number;
    /** Derives the depth-only material for a source material (the T2a derivation). */
    deriveDepthMaterial: (source: Material) => Material;
}

export interface IPageBand {
    /** Canvas page rectangle of the run. */
    canvasX0: number;
    canvasX1: number;
    canvasY: number;
    /** Pool page rectangle the run maps to. */
    poolX0: number;
    poolY0: number;
}

/**
 * Merges a level's allocated pages into horizontal runs (band rectangles). The caller's
 * contract: runs must be consecutive in canvas X AND their pool mappings must move in
 * lockstep (pool X increments with canvas X, pool Y equal within the run).
 */
export function buildPageBands(pages: Array<[number, number, number, number]>): IPageBand[] {
    const byRow = new Map<number, Array<[number, number, number]>>();
    for (const [canvasX, canvasY, poolX, poolY] of pages) {
        const row = byRow.get(canvasY);
        if (row === undefined) {
            byRow.set(canvasY, [[canvasX, poolX, poolY]]);
        } else {
            row.push([canvasX, poolX, poolY]);
        }
    }
    const bands: IPageBand[] = [];
    for (const [canvasY, entries] of byRow) {
        entries.sort((a, b) => a[0] - b[0]);
        let runStart = entries[0];
        let previous = entries[0];
        for (let i = 1; i <= entries.length; ++i) {
            const entry = entries[i];
            const runEnds =
                entry === undefined ||
                entry[0] !== previous[0] + 1 ||
                entry[1] !== previous[1] + 1 ||
                entry[0] - previous[0] !== entry[1] - previous[1];
            if (runEnds) {
                bands.push({
                    canvasX0: runStart[0],
                    canvasX1: previous[0],
                    canvasY,
                    poolX0: runStart[1],
                    poolY0: runStart[2]
                });
                if (entry === undefined) break;
                runStart = entry;
            }
            previous = entry === undefined ? previous : entry;
        }
    }
    return bands;
}

type RenderObjectFunction = NonNullable<Parameters<WebGPURenderer["setRenderObjectFunction"]>[0]>;

export class VirtualShadowMapPageDepthPass {
    private readonly m_renderer: WebGPURenderer;
    private readonly m_options: IVirtualShadowMapPageDepthPassOptions;
    private readonly m_target: VsmDepthTarget;
    private readonly m_bandMatrix = new Matrix4();
    private readonly m_viewMatrix = new Matrix4();
    private readonly m_saved = {
        autoClear: false,
        clearDepth: 1,
        scissorTest: false,
        renderObjectFunction: null as RenderObjectFunction | null
    };

    private m_casterObjects: Set<Mesh> | null = null;
    private readonly m_depthMaterials = new Map<Material, Material>();
    /**
     * Single-caster band batching: all active bands of one level become sub-cameras of one
     * `ArrayCamera`, so the level's depth is submitted in ONE `renderer.render` call (one
     * command buffer / scene traversal) instead of one per band run. three's WebGPU backend
     * sets each sub-camera's viewport before its draw; the folded band projection already
     * clips geometry to the band rectangle, so no per-band scissor is required.
     */
    private readonly m_arrayCamera = new ArrayCamera([]);
    private readonly m_bandCameras: OrthographicCamera[] = [];
    private readonly m_activeBands: IPageBand[] = [];
    /**
     * Per-band clear submission: a full-coverage triangle rasterized at device depth 0
     * (reversed depth: far / no geometry) through identity-projection sub-cameras whose
     * viewport is the band's pool rectangle. This replaces the whole-pool clear that used to
     * precede the drawing - with per-page dirty redraws, pages that were not drawn this frame
     * must keep their previous content, so only the bands about to be (re)rasterized are
     * cleared. The clear runs before the geometry of every drawn band, because a newly
     * assigned slot still holds its previous tenant's depth.
     */
    private readonly m_clearArrayCamera = new ArrayCamera([]);
    private readonly m_clearBandCameras: OrthographicCamera[] = [];
    private readonly m_clearMesh: Mesh;

    constructor(renderer: WebGPURenderer, options: IVirtualShadowMapPageDepthPassOptions) {
        this.m_renderer = renderer;
        this.m_options = options;
        this.m_arrayCamera.matrixAutoUpdate = false;
        this.m_arrayCamera.matrixWorldAutoUpdate = false;
        (this.m_arrayCamera as unknown as { _reversedDepth: boolean })._reversedDepth = true;
        for (let i = 0; i < BAND_CAMERA_SLOTS; ++i) {
            const camera = this.createBandSubCamera();
            camera.layers.mask = 0;
            this.m_bandCameras.push(camera);
        }
        this.m_arrayCamera.cameras = this.m_bandCameras as unknown as ArrayCamera["cameras"];
        for (let i = 0; i < BAND_CAMERA_SLOTS; ++i) {
            const camera = this.createClearSubCamera();
            camera.layers.mask = 0;
            this.m_clearBandCameras.push(camera);
        }
        this.m_clearArrayCamera.matrixAutoUpdate = false;
        this.m_clearArrayCamera.matrixWorldAutoUpdate = false;
        (this.m_clearArrayCamera as unknown as { _reversedDepth: boolean })._reversedDepth = true;
        this.m_clearArrayCamera.cameras =
            this.m_clearBandCameras as unknown as ArrayCamera["cameras"];
        this.m_clearMesh = this.createClearMesh();
        const rows = Math.ceil(options.maxPhysicalPages / options.physicalPagesX);
        this.m_target = new VsmDepthTarget(
            renderer,
            options.physicalPagesX * PAGE_SIZE,
            rows * PAGE_SIZE
        );
    }

    /** The pool depth texture (consumers: phase-4 sampling, tests). */
    get poolTexture(): DepthTexture {
        return this.m_target.texture;
    }

    get poolWidthTexels(): number {
        return this.m_target.width;
    }

    get poolHeightTexels(): number {
        return this.m_target.height;
    }

    /**
     * Renders the submitted pages of every level for this frame (the whole allocation on a
     * full drawing, the dirty subset on a snap-pan frame). Every drawn band is first cleared
     * to 0 (reversed depth: no geometry) by the per-band clear submission - exactly like UE's
     * page initialisation writes 0U (`VirtualShadowMapPhysicalPageManagement.usf:993-1017`) -
     * because a newly assigned slot still holds its previous tenant's depth. Pages outside
     * the submitted set are NOT touched: their content is still the exact provenance of
     * their current virtual address (world-anchored page panning).
     */
    renderPageDepths(input: IVirtualShadowMapPageDepthFrameInput): void {
        const renderer = this.m_renderer;
        const casters = collectShadowCasters(input.scene, input.camera);
        // The band cameras are hand-built (folded sub-rectangle projections); three's
        // project-stage frustum test against them can wrongly cull the submitted casters,
        // and this pass performs its own conservative level cull below. Disable the
        // project-stage cull for the duration of the pass and restore afterwards.
        const savedCulling: Array<{ object: Mesh; frustumCulled: boolean }> = [];
        for (const caster of casters) {
            savedCulling.push({
                object: caster.object,
                frustumCulled: caster.object.frustumCulled
            });
            caster.object.frustumCulled = false;
        }
        this.m_casterObjects = new Set([this.m_clearMesh]);

        this.m_saved.autoClear = renderer.autoClear;
        // `getClearDepth()` returns the effective (reversed-swapped) value while
        // `setClearDepth()` takes the raw one: save the effective value and convert back on
        // restore, otherwise the swap is applied twice and everything after this pass fails
        // its depth test (cleared to near instead of far).
        this.m_saved.clearDepth = renderer.getClearDepth();
        this.m_saved.scissorTest = renderer.getScissorTest();

        renderer.setRenderTarget(this.m_target.renderTarget);
        // Reversed depth: `setClearDepth(1)` clears the attachment to 0 (= far / no
        // geometry), the same convention as the T2a pre-pass target. No whole-pool clear
        // happens here anymore: the per-band clear submissions below reset exactly the
        // bands about to be drawn.
        renderer.setClearDepth(1);
        renderer.autoClear = false;
        // All world matrices current before the band loop; the band renders below skip
        // three's per-render scene.updateMatrixWorld() traversal (one per band x page).
        if (input.scene.matrixWorldAutoUpdate === true) input.scene.updateMatrixWorld();
        const sceneAutoUpdate = input.scene.matrixWorldAutoUpdate;
        input.scene.matrixWorldAutoUpdate = false;
        // karma-chai installs an Object.prototype.should getter that explodes inside
        // three's material cache-key walk; hide it for the duration of the pass.
        const shouldDescriptor = Reflect.getOwnPropertyDescriptor(Object.prototype, "should");
        const hadShould = shouldDescriptor !== undefined;
        if (hadShould) Reflect.deleteProperty(Object.prototype, "should");
        try {
            // Gate submission to the collected casters: no other scene object may write
            // the pool (UE submits castShadow-only depth draw commands). The custom
            // function forwards casters to the default `renderObject` (three's contract).
            this.m_saved.renderObjectFunction = renderer.getRenderObjectFunction();
            renderer.setRenderObjectFunction(
                (
                    object,
                    scene,
                    camera,
                    geometry,
                    material,
                    group,
                    lightsNode,
                    clippingContext,
                    passId
                ) => {
                    if (!this.m_casterObjects.has(object as Mesh)) return;
                    renderer.renderObject(
                        object as Mesh,
                        scene,
                        camera,
                        geometry,
                        material,
                        group,
                        lightsNode,
                        clippingContext,
                        passId
                    );
                }
            );
            // 1. Per-band clear: every band about to receive geometry is reset to the far
            //    depth first (one batched identity-projection submission per <=64 bands).
            const bandsPerLevel: IPageBand[][] = [];
            const allBands: IPageBand[] = [];
            for (const level of input.levels) {
                const bands = buildPageBands(level.allocatedPages);
                bandsPerLevel.push(bands);
                for (const band of bands) allBands.push(band);
            }
            this.clearBands(allBands);
            // 2. Geometry per level, into the freshly cleared bands.
            renderer.setScissorTest(true);
            // The caster spheres are camera-relative (see collectShadowCasters) while the
            // level worldToView maps the scene's world coordinates; recover the world centre
            // by adding the camera world position back (zero in the live RTE render where the
            // render camera sits at the origin).
            const cameraPos = input.camera.matrixWorld.elements;
            const cameraX = cameraPos[12];
            const cameraY = cameraPos[13];
            const cameraZ = cameraPos[14];
            for (let levelIndex = 0; levelIndex < input.levels.length; ++levelIndex) {
                const level = input.levels[levelIndex];
                if (level.allocatedPages.length === 0) continue;
                const culled = input.culledObjectsPerLevel?.[levelIndex];
                const submitted =
                    culled === undefined || culled === null
                        ? casters
                        : casters.filter(caster => !culled.has(caster.object));
                this.renderLevel(
                    level,
                    bandsPerLevel[levelIndex],
                    submitted,
                    input.scene,
                    cameraX,
                    cameraY,
                    cameraZ
                );
            }
        } finally {
            input.scene.matrixWorldAutoUpdate = sceneAutoUpdate;
            renderer.setRenderObjectFunction(this.m_saved.renderObjectFunction);
            renderer.setScissorTest(this.m_saved.scissorTest);
            renderer.setClearDepth(this.restoreClearDepth());
            renderer.autoClear = this.m_saved.autoClear;
            renderer.setRenderTarget(null);
            for (const saved of savedCulling) saved.object.frustumCulled = saved.frustumCulled;
            if (hadShould && shouldDescriptor) {
                Reflect.defineProperty(Object.prototype, "should", shouldDescriptor);
            }
            this.m_casterObjects = null;
        }
    }

    /** Restores the saved effective clear depth in the domain `setClearDepth` expects. */
    private restoreClearDepth(): number {
        const backend = this.m_renderer.backend as unknown as { isWebGLBackend?: boolean };
        return backend.isWebGLBackend === true
            ? this.m_saved.clearDepth
            : 1 - this.m_saved.clearDepth;
    }

    dispose(): void {
        for (const material of this.m_depthMaterials.values()) material.dispose();
        this.m_depthMaterials.clear();
        const clearMaterial = this.m_clearMesh.material as Material;
        clearMaterial.dispose();
        this.m_clearMesh.geometry.dispose();
        this.m_target.dispose();
    }

    private renderLevel(
        level: IVirtualShadowMapPageDepthLevel,
        bands: IPageBand[],
        casters: IVsmShadowCaster[],
        scene: Scene,
        cameraX: number,
        cameraY: number,
        cameraZ: number
    ): void {
        // Conservative per-level culling (UE culls per (instance, mip view); the band split
        // below refines this to page runs via the scissor).
        const kept = casters.filter(caster => {
            // UE's fit test runs per instance; our draw unit for an InstancedMesh is the whole
            // mesh and its caster sphere is the union of every instance, which does not fit a
            // fine clipmap level even though the individual instances do. Culling it here would
            // drop ALL of its shadows from that level, so instanced meshes bypass the radius
            // cull (page marking still bounds which pages they occupy; the HZB occlusion cull
            // stays active with the same union sphere and only fires when the whole mesh is
            // occluded).
            const instanced = (caster.object as unknown as { isInstancedMesh?: boolean })
                .isInstancedMesh === true;
            if (instanced) return true;
            const center = caster.worldSphere.center;
            const distance = Math.sqrt(
                center.x * center.x + center.y * center.y + center.z * center.z
            );
            return distance - caster.worldSphere.radius <= level.levelRadiusCm * LEVEL_CULL_FACTOR;
        });
        // The bands were already cleared to the far depth; a level whose casters are all
        // culled leaves its (dirty) pages empty, which is the correct content.
        if (kept.length === 0) return;
        // The render-object filter below draws exactly these casters (scissor clips the
        // geometry to the band rectangle).
        this.m_casterObjects = new Set(kept.map(caster => caster.object));

        // Per-band caster culling (UE builds per-page draw commands with an OBB overlap
        // test — BuildPageDrawCommands.usf: the page only receives the instances whose
        // bounds cover it). Without it every band runs a full scene render pass even when
        // the caster projects nowhere into the page (the scissor only clips fragments);
        // moving-camera redraws allocate pages of visible receivers that no caster overlaps.
        // Conservative exact sphere projection through the composed world->clip matrix
        // (ortho w == 1; any non-unit w falls back to "include").
        const composed = new Matrix4().multiplyMatrices(level.viewToClip, level.worldToView);
        const ce = composed.elements;
        const casterRects = kept.map(caster => {
            const c = caster.worldSphere.center;
            const cx = c.x + cameraX;
            const cy = c.y + cameraY;
            const cz = c.z + cameraZ;
            const r = caster.worldSphere.radius;
            const w = ce[3] * cx + ce[7] * cy + ce[11] * cz + ce[15];
            if (Math.abs(w - 1) > 1e-3) return null;
            const x = ce[0] * cx + ce[4] * cy + ce[8] * cz + ce[12];
            const y = ce[1] * cx + ce[5] * cy + ce[9] * cz + ce[13];
            const rx = Math.hypot(ce[0], ce[4], ce[8]) * r;
            const ry = Math.hypot(ce[1], ce[5], ce[9]) * r;
            const uMin = 0.5 * (x - rx) + 0.5;
            const uMax = 0.5 * (x + rx) + 0.5;
            const vMin = 0.5 - 0.5 * (y + ry);
            const vMax = 0.5 - 0.5 * (y - ry);
            // One page margin absorbs float rounding at page boundaries.
            return [
                Math.floor(uMin * CANVAS_PAGES_PER_ROW) - 1,
                Math.floor(vMin * CANVAS_PAGES_PER_ROW) - 1,
                Math.floor(uMax * CANVAS_PAGES_PER_ROW) + 1,
                Math.floor(vMax * CANVAS_PAGES_PER_ROW) + 1
            ] as [number, number, number, number];
        });
        const bandCasterObjects = new Set<Mesh>();
        const camera = new OrthographicCamera(-1, 1, 1, -1, 1, 4096);
        camera.matrixAutoUpdate = false;
        camera.matrixWorldAutoUpdate = false;
        // The renderer swaps depth funcs only for cameras flagged reversed; without this
        // the material's Less test rejects every fragment against the 0-cleared pool.
        (camera as unknown as { _reversedDepth: boolean })._reversedDepth = true;
        // The base Camera has no updateProjectionMatrix; three's _updateCamera calls it on
        // every render. Keep the hand-built band matrix and refresh only the inverse.
        (camera as unknown as { updateProjectionMatrix: () => void }).updateProjectionMatrix =
            () => {
                camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
            };

        // Temporarily swap every submitted caster's material for its depth-only derivation,
        // render the band, restore. Bounded by the level cull; save/restore is per level.
        const swapped: Array<{ mesh: Mesh; material: Material | Material[] }> = [];
        for (const caster of kept) {
            const mesh = caster.object;
            const previous = mesh.material;
            swapped.push({ mesh, material: previous });
            mesh.material = Array.isArray(previous)
                ? previous.map(m => this.m_options.deriveDepthMaterial(m))
                : this.m_options.deriveDepthMaterial(previous);
        }
        try {
            if (kept.length === 1) {
                // Single-caster fast path: batch this level's active bands into a fixed-size
                // ArrayCamera and submit ONE render call per <=BAND_CAMERA_SLOTS bands (usually
                // one for the whole level). The slot count never changes, so three's
                // per-camera uniform arrays / bind groups are built once; inactive slots have
                // layers.mask=0 so the backend skips their draw. The folded band projection
                // clips geometry to the band rectangle in clip space; the backend sets each
                // active sub-camera's viewport before its draw.
                const rect = casterRects[0];
                const activeBands = this.m_activeBands;
                activeBands.length = 0;
                for (const band of bands) {
                    const overlaps =
                        rect === null ||
                        (rect[0] <= band.canvasX1 &&
                            rect[2] >= band.canvasX0 &&
                            rect[1] <= band.canvasY &&
                            rect[3] >= band.canvasY);
                    if (overlaps) activeBands.push(band);
                }
                if (activeBands.length > 0) {
                    this.m_casterObjects = new Set(kept.map(caster => caster.object));
                    const target = this.m_target.renderTarget;
                    target.viewport.set(0, 0, this.m_target.width, this.m_target.height);
                    target.scissor.set(0, 0, this.m_target.width, this.m_target.height);
                    this.m_renderer.setScissorTest(false);
                    const canvas = CANVAS_PAGES_PER_ROW * PAGE_SIZE;
                    for (
                        let start = 0;
                        start < activeBands.length;
                        start += BAND_CAMERA_SLOTS
                    ) {
                        const count = Math.min(BAND_CAMERA_SLOTS, activeBands.length - start);
                        for (let slot = 0; slot < BAND_CAMERA_SLOTS; ++slot) {
                            const sub = this.m_bandCameras[slot];
                            if (slot >= count) {
                                sub.layers.mask = 0;
                                continue;
                            }
                            sub.layers.mask = 1;
                            const band = activeBands[start + slot];
                            const x0 = band.poolX0 * PAGE_SIZE;
                            const y0 = band.poolY0 * PAGE_SIZE;
                            const width = (band.canvasX1 - band.canvasX0 + 1) * PAGE_SIZE;
                            const viewport = (
                                sub as unknown as {
                                    viewport: {
                                        x: number;
                                        y: number;
                                        width: number;
                                        height: number;
                                    };
                                }
                            ).viewport;
                            viewport.x = x0;
                            viewport.y = y0;
                            viewport.width = width;
                            viewport.height = PAGE_SIZE;
                            const u0 = (band.canvasX0 * PAGE_SIZE) / canvas;
                            const u1 = ((band.canvasX1 + 1) * PAGE_SIZE) / canvas;
                            const v0 = (band.canvasY * PAGE_SIZE) / canvas;
                            const v1 = ((band.canvasY + 1) * PAGE_SIZE) / canvas;
                            this.buildBandCamera(level, u0, u1, v0, v1, sub);
                        }
                        this.m_renderer.render(scene, this.m_arrayCamera);
                    }
                    this.m_renderer.setScissorTest(true);
                }
            } else {
                for (const band of bands) {
                    bandCasterObjects.clear();
                    for (let i = 0; i < kept.length; ++i) {
                        const rect = casterRects[i];
                        if (
                            rect === null ||
                            (rect[0] <= band.canvasX1 &&
                                rect[2] >= band.canvasX0 &&
                                rect[1] <= band.canvasY &&
                                rect[3] >= band.canvasY)
                        ) {
                            bandCasterObjects.add(kept[i].object);
                        }
                    }
                    if (bandCasterObjects.size === 0) {
                        // The band was cleared by the per-band clear submission; nothing
                        // writes it this frame, so it stays empty (far depth).
                        continue;
                    }
                    this.m_casterObjects = bandCasterObjects;
                    const x0 = band.poolX0 * PAGE_SIZE;
                    // The WebGPU backend applies render-target viewport/scissor y in the
                    // texture's native top-down space (unlike the WebGL backend), so pool
                    // page rows pass through unconverted.
                    const y0 = band.poolY0 * PAGE_SIZE;
                    const width = (band.canvasX1 - band.canvasX0 + 1) * PAGE_SIZE;
                    const target = this.m_target.renderTarget;
                    target.viewport.set(x0, y0, width, PAGE_SIZE);
                    target.scissor.set(x0, y0, width, PAGE_SIZE);

                    // Canvas UV sub-rectangle of the run (0..1 over the level's virtual canvas).
                    const canvas = CANVAS_PAGES_PER_ROW * PAGE_SIZE;
                    const u0 = (band.canvasX0 * PAGE_SIZE) / canvas;
                    const u1 = ((band.canvasX1 + 1) * PAGE_SIZE) / canvas;
                    const v0 = (band.canvasY * PAGE_SIZE) / canvas;
                    const v1 = ((band.canvasY + 1) * PAGE_SIZE) / canvas;
                    this.buildBandCamera(level, u0, u1, v0, v1, camera);

                    this.m_renderer.render(scene, camera);
                }
            }
        } finally {
            for (const entry of swapped) entry.mesh.material = entry.material;
        }
    }

    /** Creates one folded-projection sub-camera for the fixed ArrayCamera band batch. */
    private createBandSubCamera(): OrthographicCamera {
        const camera = new OrthographicCamera(-1, 1, 1, -1, 1, 4096);
        camera.matrixAutoUpdate = false;
        camera.matrixWorldAutoUpdate = false;
        (camera as unknown as { _reversedDepth: boolean })._reversedDepth = true;
        (camera as unknown as { updateProjectionMatrix: () => void }).updateProjectionMatrix = () => {
            camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
        };
        (
            camera as unknown as {
                viewport: { x: number; y: number; width: number; height: number };
            }
        ).viewport = { x: 0, y: 0, width: 1, height: 1 };
        return camera;
    }

    /**
     * Creates one identity-projection sub-camera for the clear batch: the clear triangle's
     * vertices are already in clip space (an oversized NDC square at z = 0), so view and
     * projection are the identity and the rasterized device depth is exactly 0 (reversed
     * depth: far / no geometry) everywhere in the band viewport.
     */
    private createClearSubCamera(): OrthographicCamera {
        const camera = new OrthographicCamera(-1, 1, 1, -1, 1, 4096);
        camera.matrixAutoUpdate = false;
        camera.matrixWorldAutoUpdate = false;
        (camera as unknown as { _reversedDepth: boolean })._reversedDepth = true;
        camera.projectionMatrix.identity();
        camera.projectionMatrixInverse.identity();
        (camera as unknown as { updateProjectionMatrix: () => void }).updateProjectionMatrix = () => {
            camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
        };
        (
            camera as unknown as {
                viewport: { x: number; y: number; width: number; height: number };
            }
        ).viewport = { x: 0, y: 0, width: 1, height: 1 };
        return camera;
    }

    /**
     * The clear submitter: one oversized NDC triangle rasterized through the identity-
     * projection sub-cameras. Depth test stays enabled with an Always compare so the depth
     * write also works on the WebGL fallback (GL discards depth writes while the test is
     * disabled); the compare is Always on both backends. Color write is off (the pool is a
     * depth attachment; the WebGL fallback's dummy color attachment stays untouched).
     */
    private createClearMesh(): Mesh {
        const material = new MeshBasicNodeMaterial();
        material.depthTest = true;
        material.depthFunc = AlwaysDepth;
        material.depthWrite = true;
        material.colorWrite = false;
        material.side = DoubleSide;
        const geometry = new BufferGeometry();
        // A triangle covering the NDC square several times over (clip space; z = 0 exactly).
        geometry.setAttribute(
            "position",
            new BufferAttribute(new Float32Array([-4, -4, 0, 12, -4, 0, -4, 12, 0]), 3)
        );
        const mesh = new Mesh(geometry, material);
        // The triangle spans the NDC square several times over; never let the frustum test
        // drop it (the clear sub-cameras' frustums are the identity NDC box).
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        mesh.matrixWorldAutoUpdate = false;
        return mesh;
    }

    /**
     * Clears the given bands to the far depth: one batched render per <=BAND_CAMERA_SLOTS
     * bands, each sub-camera a viewport over the band's pool rectangle and an identity
     * projection writing depth 0. Runs with the scissor test off (the viewport alone bounds
     * the clear, same convention as the geometry ArrayCamera path).
     */
    private clearBands(bands: IPageBand[]): void {
        if (bands.length === 0) return;
        const target = this.m_target.renderTarget;
        target.viewport.set(0, 0, this.m_target.width, this.m_target.height);
        target.scissor.set(0, 0, this.m_target.width, this.m_target.height);
        this.m_renderer.setScissorTest(false);
        for (let start = 0; start < bands.length; start += BAND_CAMERA_SLOTS) {
            const count = Math.min(BAND_CAMERA_SLOTS, bands.length - start);
            for (let slot = 0; slot < BAND_CAMERA_SLOTS; ++slot) {
                const sub = this.m_clearBandCameras[slot];
                if (slot >= count) {
                    sub.layers.mask = 0;
                    continue;
                }
                sub.layers.mask = 1;
                const band = bands[start + slot];
                const viewport = (
                    sub as unknown as {
                        viewport: { x: number; y: number; width: number; height: number };
                    }
                ).viewport;
                viewport.x = band.poolX0 * PAGE_SIZE;
                viewport.y = band.poolY0 * PAGE_SIZE;
                viewport.width = (band.canvasX1 - band.canvasX0 + 1) * PAGE_SIZE;
                viewport.height = PAGE_SIZE;
            }
            this.m_renderer.render(this.m_clearMesh, this.m_clearArrayCamera);
        }
    }

    /**
     * Folds the band's canvas sub-rectangle into the level projection. Canvas UV is
     * (clip.x/w * 0.5 + 0.5, 0.5 - clip.y/w * 0.5), so the band window maps to the NDC
     * window [2u0-1, 2u1-1] x [1-2v1, 1-2v0]; the fold remaps that window onto [-1,1]^2
     * with the orientation preserved: clip'.x = clip.x * Sx + clip.w * Ox, clip'.y =
     * clip.y * Sy + clip.w * Oy, with Sx = 1/(u1-u0), Sy = 1/(v1-v0),
     * Ox = (1-2u0)/(u1-u0) - 1, Oy = (2v1-1)/(v1-v0) - 1. z and w pass through
     * (reversed Z kept).
     */
    private buildBandCamera(
        level: IVirtualShadowMapPageDepthLevel,
        u0: number,
        u1: number,
        v0: number,
        v1: number,
        camera: Camera
    ): void {
        const sx = 1 / (u1 - u0);
        const sy = 1 / (v1 - v0);
        const ox = (1 - 2 * u0) / (u1 - u0) - 1;
        const oy = (2 * v1 - 1) / (v1 - v0) - 1;
        const e = level.viewToClip.elements;
        const out = this.m_bandMatrix.elements;
        // Output = fold * viewToClip; three stores column-major (out[col * 4 + row]).
        // Fold rows 0/1 mix their scale with the w row; rows 2/3 pass through.
        out[0] = sx * e[0] + ox * e[3];
        out[4] = sx * e[4] + ox * e[7];
        out[8] = sx * e[8] + ox * e[11];
        out[12] = sx * e[12] + ox * e[15];
        out[1] = sy * e[1] + oy * e[3];
        out[5] = sy * e[5] + oy * e[7];
        out[9] = sy * e[9] + oy * e[11];
        out[13] = sy * e[13] + oy * e[15];
        out[2] = e[2];
        out[3] = e[3];
        out[6] = e[6];
        out[7] = e[7];
        out[10] = e[10];
        out[11] = e[11];
        out[14] = e[14];
        out[15] = e[15];
        camera.projectionMatrix.copy(this.m_bandMatrix);
        camera.projectionMatrixInverse.copy(this.m_bandMatrix).invert();

        this.m_viewMatrix.copy(level.worldToView);
        camera.matrixWorldInverse.copy(this.m_viewMatrix);
        camera.matrixWorld.copy(this.m_viewMatrix).invert();
    }
}
