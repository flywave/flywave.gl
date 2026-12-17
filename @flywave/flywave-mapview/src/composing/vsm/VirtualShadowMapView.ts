/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Per-view Virtual Shadow Map system: the frame-level entry point that connects the T2a
 * main-view depth pre-pass to the T2b-1 page-management orchestrator inside the live render
 * pipeline.
 *
 * UE equivalent: `FVirtualShadowMapArray` construction + `FVirtualShadowMapArrayCacheManager`
 * per-frame entry (`ShadowSceneRenderer.cpp:802-898`, see `VirtualShadowMapArrayCacheManager`).
 * This class owns the per-view lifetime (`VirtualShadowMapArray` + orchestrator), resolves the
 * flywave sun light into UE's light parameters and feeds the depth source's own view snapshot
 * (`IVsmDepthSource.view`, jitter included) into the marking pass.
 *
 * DIRECTIONAL LIGHT CONVENTION (design decision, pinned numerically by
 * `test/vsm-gpu/VirtualShadowMapGpuViewTest.ts`):
 *   - flywave represents the sun as a three `DirectionalLight` whose `position` points TOWARD
 *     the light and whose `target` sits at the origin:
 *       - atmosphere: `AtmosphereSystem` creates `AtmosphereLight` (`type === "AtmosphereLight"`,
 *         a `DirectionalLight`), `position = sunDirectionECEF * 1e5`, target at (0,0,0);
 *       - theme lights: `ThemeHelpers.createLight` sets `position = theme.direction`;
 *         `MapViewEnvironment.updateLights` keeps `target - position = theme.direction`.
 *     So the flywave "direction" (as authored in the theme and as used by the CSM) is the
 *     vector from the scene toward the light.
 *   - UE's `FLightSceneProxy::GetDirection()` (consumed by `VirtualShadowMapClipmap.cpp:214`
 *     as `LightSceneInfo.LightDirection`) is the direction the light travels, i.e. from the
 *     light into the scene.
 *   - Conversion: `ueDirection = normalize(light.position - light.target.position)` negated;
 *     the result is a unit vector in the render world's ROTATION frame. It carries no length,
 *     so the metre -> centimetre scale (`VSM_UE_UNITS_PER_METER`) never applies to it; it does
 *     apply to every position (view origin, clipmap origins) inside the adapters.
 *   - Handedness: both flywave and UE use left-handed, Z-up camera spaces after the port's
 *     row-vector conversion, so the light vector is passed through without a handedness flip.
 *     The camera matrices supplied to the
 *     clipmap come from the same render world, so light and view stay in one frame.
 *   - Sun source radius: the atmosphere light has no `SourceRadius` proxy value; 0 is passed
 *     (`r.Shadow.Virtual` soft-shadow consumes it in phase 3; page marking does not).
 *
 * FRAME CONTRACT:
 *   - `renderFrame` must be called after the depth pre-pass produced this frame's depth. The
 *     pre-pass completion listener installed by `MapRenderingManager` guarantees this on both
 *     execution paths (RenderPipeline before-callback and direct fallback).
 *   - The state is frozen (no clears, no dispatches) on any frame whose depth source is not
 *     `valid && isCurrentFrame`, exactly like the orchestrator's own guard.
 *   - Exceptions are swallowed: a VSM failure must never abort the main render (the VM is a
 *     consumer of the frame, not a producer of its pixels). The failure disables VSM updates
 *     until the next frame and logs one warning per instance.
 */

import {
    type Camera,
    type DepthTexture,
    type Matrix4,
    type Mesh,
    type Scene,
    Matrix4 as ThreeMatrix4,
    StorageBufferAttribute
} from "three/webgpu";

import {
    type IArrayBufferReadable,
    type VirtualShadowMapGpuBuffers,
    flushStorageAttribute
} from "./gpu/VirtualShadowMapGpuBuffers";
import { type IVirtualShadowMapGpuLayout } from "./gpu/VirtualShadowMapGpuLayout";
import {
    type IVirtualShadowMapAllocationSummaryKernels,
    VSM_ALLOCATION_SUMMARY_RECORD_WORDS,
    allocationSummaryCountWord,
    createVirtualShadowMapAllocationSummaryKernels
} from "./gpu/VirtualShadowMapAllocationSummaryKernel";
import {
    type IVirtualShadowMapPageTableReadinessKernel,
    VSM_READINESS_PAGES_PER_LEVEL,
    createVirtualShadowMapPageTableReadinessKernel
} from "./gpu/VirtualShadowMapPageTableReadinessKernel";
import {
    type IHZBBuildKernels,
    type IHZBCullTestKernels,
    createHZBBuildKernels,
    createHZBVisibleTestKernels,
    VSM_HZB_CULL_REQUEST_WORDS,
    VSM_HZB_MAX_CULL_REQUESTS
} from "./gpu/VirtualShadowMapHZBKernels";
import { createVirtualShadowMapDirectionalShadowNode } from "./sampling/VirtualShadowMapSamplingNode";
import { Matrix } from "./ue-math/Matrix";
import { type Vector } from "./ue-math/Vector";
import {
    type IVirtualShadowMapArrayFrameData,
    type IVirtualShadowMapArrayOptions,
    type IVirtualShadowMapFrameLight,
    VirtualShadowMapArray
} from "./VirtualShadowMapArray";
import {
    type IVirtualShadowMapCacheManagerOptions,
    type IVirtualShadowMapComputeRenderer,
    type IVirtualShadowMapFramePassRecord,
    type IVirtualShadowMapFrameSubmission,
    VirtualShadowMapArrayCacheManager
} from "./VirtualShadowMapArrayCacheManager";
import { type IVsmShadowCaster, collectShadowCasters } from "./VirtualShadowMapCasterCollect";
import {
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_NEXT_FLAG_KEEP_PAGE
} from "./VirtualShadowMapDefinitions";
import { type IVirtualShadowMapFrameViewInput } from "./VirtualShadowMapFrame";
import {
    type VirtualShadowMapUniformParameters,
    CalcPageTableLevelOffset,
    ShadowDecodePageTable,
    VirtualShadowMapHandle
} from "./VirtualShadowMapPageAccess";
import {
    type IVirtualShadowMapPageDepthCacheLevel,
    type IVirtualShadowMapPageDepthCacheState,
    type IVirtualShadowMapPageDepthDrawDecision,
    type IVsmCasterDirtyInput,
    type VsmAllocatedPage,
    VSM_WORLD_TRANSLATION_EPSILON,
    allocationCoveredByState,
    buildCasterSignature,
    canSkipPageDepthRender,
    decidePageDepthDrawing,
    mergeDecisionWithCasterDirty
} from "./VirtualShadowMapPageDepthCache";
import {
    type IVsmCasterCacheEntry,
    type IVsmCasterAttributionResult,
    type VsmCasterAttribution,
    type VsmCasterPageRect,
    buildCasterCacheEntries,
    computeCasterAttribution,
    diffCasterCacheEntries
} from "./VirtualShadowMapCasterCache";
import {
    GetVirtualShadowMapCvarBool,
    VirtualShadowMapDefaultCvarValues
} from "./VirtualShadowMapSettings";
import {
    type IVirtualShadowMapPageDepthLevel,
    VirtualShadowMapPageDepthPass
} from "./VirtualShadowMapPageDepthPass";
import { decodeVirtualShadowMapProjectionShaderData } from "./VirtualShadowMapProjectionData";
import { type IVsmDepthSource } from "./VsmDepthSource";

type Renderer = IVirtualShadowMapViewRenderer;

/**
 * Target bound for {@link VirtualShadowMapView.m_passRecords}; trimmed back to this size once
 * it exceeds twice the limit.
 */
const VSM_PASS_RECORD_HISTORY_LIMIT = 2048;
/** Bound for retained {frameIndex, nextData} panning transforms (history for stale readbacks). */
const VSM_NEXT_DATA_HISTORY_LIMIT = 128;

/** The renderer surface the system uses (`compute` + the readback helper). */
export interface IVirtualShadowMapViewRenderer extends IArrayBufferReadable {
    compute(computeNode: unknown, dispatch: unknown): void;
}

/**
 * Test-only deviations used by the mutation suite (`test/vsm-gpu/VirtualShadowMapGpuViewTest.ts`).
 * Production must leave it `"none"`; every value corresponds to one row of the report's mutation
 * table. They mutate only this file's inputs, never the ported kernels.
 */
export type VirtualShadowMapViewMutation =
    | "none"
    /** Passes the negated light direction (a wrong sun) to the clipmap. */
    | "reverse-light-direction"
    /** Feeds the view origin in metres to a centimetre adapter (drops the 100x scale). */
    | "metres-as-centimetres"
    /** Uses the caller's projection instead of the depth source's (jitter-free) snapshot. */
    | "unjittered-view"
    /** Skips the per-frame update on every second frame (stale page state). */
    | "skip-every-second-frame";

/** Options of {@link VirtualShadowMapView}. */
export interface IVirtualShadowMapViewOptions {
    renderer: IVirtualShadowMapViewRenderer;
    /** CVar overrides for the array snapshot (scalability preset key + explicit values). */
    scalability?: string;
    cvarOverrides?: Record<string, number | boolean>;
    /**
     * Static page cache override for the VIEW layer only (the CPU dirty decision). When
     * unset, the UE `r.Shadow.Virtual.Cache` CVar decides (default 1 = on). This does NOT
     * touch the array layer's `IsCacheEnabled`, whose `Cache=0` branch is a separate
     * configuration - overriding the CVar itself would flip both.
     */
    staticPageCache?: boolean;
    /** Extra array options (tests lower the pool / clipmap range). */
    arrayOptions?: Partial<Omit<IVirtualShadowMapArrayOptions, "cvarOverrides" | "scalability">>;
    /** Orchestrator options (stats / serial / hooks). */
    cacheManagerOptions?: IVirtualShadowMapCacheManagerOptions;
    /** Explicit UE travel direction (world frame); overrides the scene sun when set. */
    lightDirection?: Vector;
    /** `FLightSceneInfo.Id.GetIndex()` of the directional light. */
    lightId?: number;
    /** Unitless UE `SourceRadius` (centimetres) of the light. */
    sourceRadius?: number;
    /**
     * Runs when the page marking finished, before the allocation chain (test / diagnostics hook).
     * The live attach path uses it to keep the diagnostics out of the frame's critical section.
     */
    mutation?: VirtualShadowMapViewMutation;
    /**
     * The real WebGPURenderer. When present, the view owns the phase-3 page depth pass (the
     * physical page pool) and the phase-4 sampling node, renders the allocated pages every
     * frame and exposes the shadow node via {@link attachSunShadowNode}.
     */
    webgpuRenderer?: unknown;
    /** T2a depth-material derivation handed to the page depth pass. */
    depthMaterialDeriver?: (source: unknown) => unknown;
    /**
     * Called when an async allocation readback lands and moved the CPU mirror away from the
     * pages the physical pool was last rasterized with (the deferred-flag path). The camera
     * has usually stopped by then, so the on-demand render loop is idle and the correcting
     * full VSM update would otherwise never run — the broken "valid page table entry, empty
     * pool page" state would freeze until the next camera move. Wire this to a frame request
     * (MapView.update() through the VRM hook).
     */
    onDeferredAllocations?: () => void;
}

/** One buffer readback of the last updated frame (all async, no synchronous GPU reads). */
export interface IVirtualShadowMapViewReadback {
    frameIndex: number;
    /** Raw request-flag texels of the page-table atlas (`layout.pageTableWidth * height`). */
    pageRequestFlags: Uint32Array;
    pageTable: Uint32Array;
    pageMeta: Uint32Array;
    allocatedPageRectBounds: Uint32Array;
    /** The whole `stats` buffer; slots 90 / 91 are the port guards and must stay 0. */
    stats: Uint32Array;
    layout: IVirtualShadowMapGpuLayout;
    frame: IVirtualShadowMapArrayFrameData;
    submission: IVirtualShadowMapFrameSubmission;
}

/** Why a frame did not run the page management. */
export type VirtualShadowMapViewSkipReason =
    | "disabled"
    | "shadows-disabled"
    | "depth-source-invalid"
    | "depth-source-not-current"
    | "no-shadow-casting-light"
    | "failed"
    | "mutation-skip";

/** Result of one {@link VirtualShadowMapView.renderFrame}. */
export interface IVirtualShadowMapViewFrameResult {
    updated: boolean;
    frameIndex: number;
    skipReason?: VirtualShadowMapViewSkipReason;
    submission?: IVirtualShadowMapFrameSubmission;
}

/** Structural view of the scene light the system reads (`DirectionalLight` subset). */
interface IVirtualShadowMapViewLight {
    isDirectionalLight?: boolean;
    type?: string;
    castShadow?: boolean;
    position: { x: number; y: number; z: number };
    target?: { position: { x: number; y: number; z: number } };
}

/**
 * One VSM system per view. Owns the persistent array and the per-frame orchestrator; both are
 * created lazily on the first usable frame so a disabled (or never-valid) view allocates nothing.
 */
export class VirtualShadowMapView {
    readonly options: IVirtualShadowMapViewOptions;

    private readonly m_renderer: Renderer;
    private m_array: VirtualShadowMapArray | null = null;
    private m_cacheManager: VirtualShadowMapArrayCacheManager | null = null;

    private m_enabled = true;
    private m_shadowsEnabled = true;
    private m_disposed = false;
    /**
     * Set when allocating the persistent VSM resources failed. Retrying ensureFrameState on
     * every frame allocated hundreds of MB per attempt after a transient allocation failure
     * (observed live: JS heap 15.9 GB, 1.9 fps); a failed initialization stays off until
     * re-enabled explicitly.
     */
    private m_initializationFailed = false;
    /** Sun override (UE travel direction); null = read the scene's shadow-casting light. */
    private m_lightDirectionOverride: Vector | null = null;
    private m_mutation: VirtualShadowMapViewMutation;
    /** Test-only projection override (see `unjittered-view`). */
    private m_projectionOverride: Matrix4 | null = null;
    private m_cameraProjectionFallback: Matrix4 | null = null;

    private m_frameIndex = -1;
    /** Set when a frame failed; cleared at the start of the next frame. */
    private m_failedFrame = -1;
    private m_warned = false;

    private m_lastResult: IVirtualShadowMapViewFrameResult | null = null;
    private m_lastSubmission: IVirtualShadowMapFrameSubmission | null = null;
    private m_lastFrameData: IVirtualShadowMapArrayFrameData | null = null;
    /** The exact view input handed to `updateFrame` for the last updated frame. */
    private m_lastViewInput: IVirtualShadowMapFrameViewInput | null = null;
    /** UE travel direction actually fed to the clipmap for the last updated frame. */
    private m_lastLightDirection: Vector | null = null;
    private m_updateCount = 0;
    /**
     * Recent per-pass CPU records (bounded): pushing every pass of every frame since startup
     * grew ~26 records/frame forever (measured 2026-12-15: ~700 records/s retained alongside the
     * per-frame submission payloads). The cost diagnostics only read the recent window.
     */
    private readonly m_passRecords: IVirtualShadowMapFramePassRecord[] = [];
    /** Phase-3 page depth pass (pool owner); null unless `webgpuRenderer` was provided. */
    private m_pageDepthPass: VirtualShadowMapPageDepthPass | null = null;
    /** Phase-4 sampling node (null unless `webgpuRenderer` was provided). */
    private m_samplingNode: ReturnType<typeof createVirtualShadowMapDirectionalShadowNode> | null =
        null;

    /** Per-handle allocated pages decoded from the previous frame's page-table readback. */
    private readonly m_allocatedPagesByHandle = new Map<
        number,
        Array<[number, number, number, number]>
    >();

    /**
     * Phase-5 cache: the provenance of the physical pool content (what the page depth pass
     * drew last, with which matrices and casters). Null forces the next frame to run a full
     * drawing; set after every full drawing, kept across skipped frames.
     */
    private m_pageDepthCacheState: IVirtualShadowMapPageDepthCacheState | null = null;
    private m_pageDepthRenderCount = 0;
    private m_pageDepthSkipCount = 0;

    /**
     * UE static page cache (`r.Shadow.Virtual.Cache=1`, the UE default): the previous
     * frame's caster classification and per-caster page attribution. A caster that changed
     * (UE `OnPrimitiveUpdated`) invalidates only the pages its own bounds cover - old and
     * new - while every other page keeps its pooled content. Cleared with the cache state.
     */
    private m_casterCacheEntries: IVsmCasterCacheEntry[] = [];
    private m_casterPageAttribution: VsmCasterAttribution = new Map();
    /** Structural counters for verification (partial drawings driven by caster changes). */
    private m_casterPartialDrawCount = 0;
    private m_casterFullFallbackCount = 0;
    private m_lastCasterDirtyPageCount = 0;
    /**
     * Why the last frame's page-depth pass could not be skipped (null = skipped or the
     * pass ran with no prior state). See {@link explainSkipMiss}.
     */
    private m_pageDepthSkipMiss: string | null = null;
    /**
     * The latest allocation readback (for the still-current GPU page table) differs from the
     * allocation snapshot the physical pool was rasterized with. Static-frame reuse redraws the
     * page depths with the updated allocation list before the next main pass, without running a
     * full VSM update. Without this, a frame that updated the page table would leave the pool
     * permanently one allocation generation behind once the camera stops (static reuse never
     * runs the full page-depth pass again).
     */
    private m_deferredPageDepthAllocations = false;
    /**
     * VSM frame index whose NextData panning transform has been applied to
     * {@link m_allocatedPagesByHandle}. The band renderer's allocation mirror is advanced
     * synchronously every frame through the same clipmap page-address panning the GPU applies
     * in `UpdatePhysicalPageAddresses`, so cached pages are rasterized at this frame's canvas
     * coordinates without waiting for the async allocation summary readback.
     */
    private m_allocationPredictionFrame = -1;
    /**
     * VSM frame index whose NextData panning transform has been applied to
     * {@link m_pageDepthCacheState} (same hook as the mirror advance, so the two stay
     * synchronized frame by frame).
     */
    private m_pageDepthStateAdvancedFrame = -1;
    /** Recent per-frame NextData transforms (bounded) to forward a late readback to the current frame. */
    private readonly m_nextDataHistory: Array<{
        frameIndex: number;
        nextData: IVirtualShadowMapArrayFrameData["nextData"];
    }> = [];
    /** CPU ready-page key buffer uploaded before each VSM frame's page allocation chain. */
    private m_readyAttribute: StorageBufferAttribute | null = null;
    private m_pageTableReadinessKernel: IVirtualShadowMapPageTableReadinessKernel | null = null;
    private m_physicalPagesX = 0;
    private m_readyLevelCount = 0;
    /** Total allocated pages the last full drawing covered. */
    private m_lastPageDepthRenderedPages = 0;
    /**
     * Physical-index span of the marks currently held by the CPU mirror of `dirtyPageFlags`
     * (null before the first mark). Needed to zero the previous frame's entries and to widen
     * the ranged upload so cleared entries also reach the GPU.
     */
    private m_dirtyMarkRange: { min: number; max: number } | null = null;

    // --- phase-6 per-page HZB (build + occlusion test) -----------------------------------
    private m_hzbBuild: IHZBBuildKernels | null = null;
    private m_hzbCull: IHZBCullTestKernels | null = null;
    /** The last cull-test result readback (request index -> visible bit). */
    private m_hzbCullResults: Uint32Array | null = null;
    /** What each request of {@link m_hzbCullResults} was computed against. */
    private m_hzbCullRecords: Array<{
        requestIndex: number;
        handleId: number;
        mesh: Mesh;
        matrix: number[];
    }> | null = null;

    private m_hzbCullInFlight = false;
    /** (caster, level) pairs the pyramid culled in the last consumed frame. */
    private m_hzbOccludedCount = 0;
    private m_hzbBuildCount = 0;

    private m_allocationReadbackInFlight = false;
    /** GPU-compacted allocation summary read back for the band renderer (see kernel file). */
    private m_allocationSummary: {
        summaryAttribute: StorageBufferAttribute;
        kernels: IVirtualShadowMapAllocationSummaryKernels;
        capacity: number;
    } | null = null;
    private m_sunShadowAttached = false;
    private m_sceneCamera: Camera | null = null;
    private m_scene: Scene | null = null;
    /**
     * The caller's absolute (geo) camera world position in metres, supplied by
     * {@link setPrimaryViewOrigin} every frame before `renderFrame`. This is the UE
     * primary-view origin the whole translated-world chain anchors to: the flywave render
     * camera sits at the relative-to-eye origin, so without it the clipmaps would anchor
     * to (0,0,0) and every camera translation would repaint the whole pool. Null (tests,
     * hosts that never call the setter) falls back to the render camera's own position.
     */
    private m_primaryViewOrigin: Vector | null = null;
    /**
     * View/scene/light signature of the last successful VSM update (null forces a full
     * update). A frame whose signature is unchanged reuses the previous page table, page
     * pool and projection data: the depth pre-pass and the whole VSM frame update are skipped
     * (see {@link trySkipStaticFrame}).
     */
    private m_lastStaticFrameKey: { a: number; b: number } | null = null;

    constructor(options: IVirtualShadowMapViewOptions) {
        this.options = options;
        this.m_renderer = options.renderer;
        this.m_mutation = options.mutation ?? "none";
        if (options.lightDirection !== undefined) {
            this.m_lightDirectionOverride = options.lightDirection;
        }
    }

    /** `FVirtualShadowMapArray` of this view (null before the first usable frame). */
    get array(): VirtualShadowMapArray | null {
        return this.m_array;
    }

    /**
     * Supplies the frame's absolute camera world position (metres, geo frame) as the UE
     * primary-view origin. Must be called before `renderFrame` (the host's pre-pass
     * frame-complete listener does so, from the position `MapView` already forwards for
     * the velocity/fog uniforms). `null` reverts to the render camera's own position.
     */
    setPrimaryViewOrigin(origin: { X: number; Y: number; Z: number } | null): void {
        this.m_primaryViewOrigin = origin === null ? null : { ...origin };
    }

    /** The per-frame orchestrator (null before the first usable frame). */
    get cacheManager(): VirtualShadowMapArrayCacheManager | null {
        return this.m_cacheManager;
    }

    get enabled(): boolean {
        return this.m_enabled;
    }

    setEnabled(enabled: boolean): void {
        this.m_enabled = enabled;
        if (!enabled) {
            this.releaseGpuState();
        } else {
            this.m_initializationFailed = false;
        }
    }

    /** Theme `enableShadows` / `atmosphere.sunCastShadow` gate. */
    get shadowsEnabled(): boolean {
        return this.m_shadowsEnabled;
    }

    setShadowsEnabled(enabled: boolean): void {
        this.m_shadowsEnabled = enabled;
        if (!enabled) this.m_lastStaticFrameKey = null;
    }

    /**
     * Static-frame reuse gate, called by the host before the depth pre-pass renders: returns
     * true when this frame would reproduce the previous VSM update bit-for-bit (same view and
     * projection ignoring the sub-pixel render jitter, same scene geometry/materials, same
     * light direction). The host then skips the pre-pass and this view's update entirely; the
     * previous page table, physical page pool and sampling matrices stay valid. The SMRT
     * temporal dither frame index is advanced so the reused state does not freeze its
     * per-frame noise.
     *
     * The receiver's render resolution is deliberately NOT part of the key. The shadow-map
     * page depths and clipmap projections live in world/light space; dynamic resolution moves
     * the scene-pass size every few frames while the camera and scene are unchanged. Treating
     * that as a new VSM frame rebuilt the page tables/pool every resolution step, changed the
     * resolution LOD bias, produced missing/refreshed shadow pages from the CPU allocation
     * readback lag, and injected ~6 ms GPU spikes that pushed the dynamic-resolution heuristic
     * into a downscale panic loop. Keeping the last VSM state across render-resolution steps
     * is visually stable and self-consistent (the sampling matrices, page table and pool all
     * belong to the same shadow resolution until a camera/scene/light change forces an update).
     *
     * The scene world matrices are refreshed before hashing: the host updates tile object
     * transforms before calling render(), while three normally refreshes matrixWorld at the
     * start of renderer.render(); the hash must see this frame's transforms.
     */
    /**
     * Drops the static-frame key so the next frame runs a full VSM update. The host calls
     * this when the CANVAS (drawing buffer) size changed: the static key deliberately hashes
     * neither the depth-source size (FSR dynamic-resolution steps change it every few frames
     * and must not rebuild) nor the canvas size, so a real resize — including the in-app
     * browser's initial 300x150 layout settling to the real window — would otherwise keep
     * skipping forever against page marking built for the old pixel grid.
     */
    invalidateStaticFrame(): void {
        this.m_lastStaticFrameKey = null;
    }

    trySkipStaticFrame(scene: Scene, camera: Camera, _width: number, _height: number): boolean {
        if (
            this.m_disposed ||
            !this.m_enabled ||
            !this.m_shadowsEnabled ||
            this.m_lastFrameData === null ||
            this.m_lastStaticFrameKey === null ||
            this.m_samplingNode === null ||
            this.m_pageDepthCacheState === null
        ) {
            return false;
        }
        const light = this.resolveLightDirection(scene);
        if (light === null) return false;
        if (scene.matrixWorldAutoUpdate === true) {
            scene.updateMatrixWorld();
        }
        const key = computeStaticFrameKey(scene, camera, light);
        if (key === null) return false;
        if (key.a !== this.m_lastStaticFrameKey.a || key.b !== this.m_lastStaticFrameKey.b) {
            return false;
        }
        // The allocation summary for the last VSM frame can land after that frame's main
        // pass. If it changed the physical page mapping, the previous frame's readiness-gated
        // page table may still hold fallback entries for the newly ready pages; run one full
        // VSM frame so UpdatePhysicalPages/PropagateMappedMips rebuild the primary entries with
        // the updated ready set.
        if (this.m_deferredPageDepthAllocations) {
            this.m_deferredPageDepthAllocations = false;
            return false;
        }
        this.m_samplingNode.advanceStateFrame();
        return true;
    }

    /** Overrides the scene sun (UE travel direction, world rotation frame). */
    setLightDirection(direction: Vector | null): void {
        this.m_lightDirectionOverride = direction;
    }

    /** Test-only (see {@link VirtualShadowMapViewMutation}). */
    setMutation(mutation: VirtualShadowMapViewMutation): void {
        this.m_mutation = mutation;
    }

    /** Test-only: substitutes the projection used for marking. */
    setProjectionMatrixOverride(projection: Matrix4 | null): void {
        this.m_projectionOverride = projection;
    }

    /** Frames that ran the orchestrator / frames that skipped it. */
    get updateCount(): number {
        return this.m_updateCount;
    }

    get lastResult(): IVirtualShadowMapViewFrameResult | null {
        return this.m_lastResult;
    }

    get lastSubmission(): IVirtualShadowMapFrameSubmission | null {
        return this.m_lastSubmission;
    }

    get lastFrameData(): IVirtualShadowMapArrayFrameData | null {
        return this.m_lastFrameData;
    }

    /** UE travel direction (`Proxy->GetDirection()`) used by the last updated frame. */
    get lastLightDirection(): Vector | null {
        return this.m_lastLightDirection;
    }

    /** View input of the last updated frame (metres, UE row-vector matrices). */
    get lastViewInput(): IVirtualShadowMapFrameViewInput | null {
        return this.m_lastViewInput;
    }

    /** CPU submission records of every pass of every frame so far (cost suite). */
    get passRecords(): readonly IVirtualShadowMapFramePassRecord[] {
        return this.m_passRecords;
    }

    /** Full page-depth drawings so far (phase-5 cache diagnostics; skips excluded). */
    get pageDepthRenderCount(): number {
        return this.m_pageDepthRenderCount;
    }

    /** Frames that skipped the page depth pass because the pool content was still exact. */
    get pageDepthSkipCount(): number {
        return this.m_pageDepthSkipCount;
    }

    /**
     * Why the last frame's page-depth pass drew instead of skipping (diagnostics: "light",
     * "sigDiff:<slot>:...", "matrix:<handle>:e<element>:...", "alloc:<handle>", "no-state";
     * null when the frame skipped cleanly or had no prior state yet).
     */
    get pageDepthSkipMiss(): string | null {
        return this.m_pageDepthSkipMiss;
    }

    /** Total allocated pages the last full page-depth drawing covered. */
    get lastPageDepthRenderedPages(): number {
        return this.m_lastPageDepthRenderedPages;
    }

    /** Static cache: partial drawings driven by a caster change (UE Cache=1 diagnostics). */
    get pageDepthCasterPartialDrawCount(): number {
        return this.m_casterPartialDrawCount;
    }

    /** Static cache: full redraws forced by caster identity churn (diagnostics). */
    get pageDepthCasterFullFallbackCount(): number {
        return this.m_casterFullFallbackCount;
    }

    /** Static cache: pages the last caster-driven partial drawing rasterized (diagnostics). */
    get lastPageDepthCasterDirtyPageCount(): number {
        return this.m_lastCasterDirtyPageCount;
    }

    /** Phase-6 HZB build passes dispatched so far (diagnostics). */
    get hzbBuildCount(): number {
        return this.m_hzbBuildCount;
    }

    /** (caster, level) pairs the pyramid culled in the last consumed frame (diagnostics). */
    get hzbOccludedCount(): number {
        return this.m_hzbOccludedCount;
    }

    /** The physical page pool depth texture (diagnostics/tests; null before the first frame). */
    get pageDepthPoolTexture(): DepthTexture | null {
        return this.m_pageDepthPass?.poolTexture ?? null;
    }

    /**
     * Diagnostics: force one page-depth drawing NOW and read the pool content back.
     * Returns the caster count submitted and the non-zero depth texel statistics, so a
     * black-sampling live page can be bisected into "the pass drew nothing" vs "the
     * sampling does not match the content".
     */
    async debugPoolAfterRender(): Promise<{
        casters: number;
        pages: number;
        nonZeroTexels: number;
        sampled: number;
    }> {
        if (
            this.m_pageDepthPass === null ||
            this.m_lastFrameData === null ||
            this.m_scene === null ||
            this.m_sceneCamera === null
        ) {
            return { casters: -1, pages: -1, nonZeroTexels: -1, sampled: -1 };
        }
        // Actually run the drawing first (the counters may say "renders" from earlier frames;
        // the pool state at probe time is what this method must judge). The "full" mode
        // bypasses the skip/dirty decision: this probe exists to inspect a forced drawing.
        const casters = collectShadowCasters(this.m_scene, this.m_sceneCamera).length;
        this.renderPageDepthsForFrame(
            this.m_scene,
            this.m_lastFrameData,
            this.m_lastLightDirection ?? { X: 0, Y: 1, Z: 0 },
            "full"
        );
        // The pass reads the pool through its own render target; sample it through a float
        // blit, the same way the karma page-depth tests do.
        const { FloatType, RGBAFormat, RenderTarget, QuadMesh, NodeMaterial } = await import(
            "three/webgpu"
        );
        const { Fn, textureLoad, ivec2, screenCoordinate, vec4 } = await import("three/tsl");
        const texture = this.m_pageDepthPass.poolTexture;
        const width = texture.width;
        const height = texture.height;
        const target = new RenderTarget(width, height, {
            type: FloatType,
            format: RGBAFormat,
            depthBuffer: false
        });
        const material = new NodeMaterial();
        material.fragmentNode = Fn(() => {
            const value = textureLoad(texture as never, ivec2(screenCoordinate), 0);
            return vec4(value.r, 0, 0, 1);
        })();
        const quad = new QuadMesh(material);
        const renderer = this.options.webgpuRenderer as {
            setRenderTarget(t: unknown): void;
            render(q: unknown, c?: unknown): void;
            readRenderTargetPixelsAsync(
                t: unknown,
                x: number,
                y: number,
                w: number,
                h: number
            ): Promise<Float32Array>;
            getRenderTarget(): unknown;
        };
        const previous = renderer.getRenderTarget();
        renderer.setRenderTarget(target);
        quad.render(renderer as never);
        renderer.setRenderTarget(previous);
        const pixels = await renderer.readRenderTargetPixelsAsync(
            target as never,
            0,
            0,
            width,
            height
        );
        let nonZero = 0;
        const stride = width * height;
        for (let i = 0; i < stride; ++i) {
            if (pixels[i * 4] > 0) nonZero++;
        }
        material.dispose();
        target.dispose();
        return {
            casters,
            pages: this.m_lastPageDepthRenderedPages,
            nonZeroTexels: nonZero,
            sampled: stride
        };
    }

    /** Diagnostics: the sampling-side VSM id vs the page-table side, plus PVT uniforms. */
    get debugSamplingState(): {
        directionalVsmId: number;
        pageTableBaseId: number | null;
        preViewTranslationHigh: [number, number, number];
    } | null {
        if (this.m_lastFrameData === null) return null;
        const clipmap = this.m_lastFrameData.clipmaps[0];
        return {
            directionalVsmId: this.m_samplingNode?.directionalVsmId ?? -1,
            pageTableBaseId: clipmap !== undefined ? clipmap.baseVirtualShadowMapId : null,
            preViewTranslationHigh: [
                this.m_lastViewInput?.viewOrigin.X ?? 0,
                this.m_lastViewInput?.viewOrigin.Y ?? 0,
                this.m_lastViewInput?.viewOrigin.Z ?? 0
            ]
        };
    }

    /**
     * Runs one VSM frame. Must be called after the depth pre-pass produced this frame's depth
     * (`MapRenderingManager` registers it as the pre-pass completion listener).
     */
    renderFrame(
        scene: Scene,
        camera: Camera,
        depthSource: IVsmDepthSource
    ): IVirtualShadowMapViewFrameResult {
        const frameIndex = ++this.m_frameIndex;
        const skip = (reason: VirtualShadowMapViewSkipReason): IVirtualShadowMapViewFrameResult => {
            // A skipped frame publishes no new state: the next frame must run a full update
            // instead of matching the stale static key.
            this.m_lastStaticFrameKey = null;
            const result: IVirtualShadowMapViewFrameResult = {
                updated: false,
                frameIndex,
                skipReason: reason
            };
            this.m_lastResult = result;
            return result;
        };

        if (this.m_disposed || !this.m_enabled) return skip("disabled");
        if (this.m_initializationFailed) return skip("failed");
        if (!this.m_shadowsEnabled) return skip("shadows-disabled");
        // A failed frame stays disabled until the next frame (UE has no equivalent; a flywave
        // robustness rule: one bad frame must not retry inside the same render).
        if (this.m_failedFrame === frameIndex) return skip("failed");
        if (!depthSource.valid || depthSource.texture === null) return skip("depth-source-invalid");
        if (!depthSource.isCurrentFrame) return skip("depth-source-not-current");
        if (this.m_mutation === "skip-every-second-frame" && frameIndex % 2 === 1) {
            return skip("mutation-skip");
        }

        const light = this.resolveLightDirection(scene);
        if (light === null) return skip("no-shadow-casting-light");

        try {
            this.m_sceneCamera = camera;
            this.m_scene = scene;
            let frame: VirtualShadowMapArrayCacheManager;
            try {
                frame = this.ensureFrameState();
            } catch (initError) {
                this.abortInitializationAfterError();
                throw initError;
            }
            const view = this.buildViewInput(camera, depthSource);
            const lights: IVirtualShadowMapFrameLight[] = [
                {
                    lightId: this.options.lightId ?? 1,
                    direction: light,
                    sourceRadius: this.options.sourceRadius ?? 0,
                    vsmResolutionLodBias: 0,
                    vsmTexelDitherScale: 1
                }
            ];
            const submission = frame.updateFrame(
                this.m_renderer,
                depthSource,
                view,
                lights,
                frameIndex
            );
            this.m_lastLightDirection = light;
            this.m_lastViewInput = view;
            this.m_lastSubmission = submission;
            this.m_lastFrameData = submission.frame;
            if (submission.frame !== null) {
                this.m_updateCount++;
                for (const pass of submission.passes) this.m_passRecords.push(pass);
                if (this.m_passRecords.length > VSM_PASS_RECORD_HISTORY_LIMIT * 2) {
                    this.m_passRecords.splice(
                        0,
                        this.m_passRecords.length - VSM_PASS_RECORD_HISTORY_LIMIT
                    );
                }
                // The allocation mirror and ready-page set were advanced/uploaded in the
                // onFrameBuilt hook (inside updateFrame, before its allocation compute ran);
                // start the summary readback BEFORE the page-depth band renders so its GPU
                // copy lands ahead of this frame's other work.
                this.scheduleAllocationReadback(submission.frame, frameIndex);
                this.renderPageDepthsForFrame(scene, submission.frame, light);
                this.m_deferredPageDepthAllocations = false;
                this.updateSamplingUniforms(submission.frame, light, view, frameIndex, scene);
                this.m_lastStaticFrameKey = computeStaticFrameKey(scene, camera, light);
            }
            const result: IVirtualShadowMapViewFrameResult = {
                updated: submission.frame !== null,
                frameIndex,
                submission
            };
            this.m_lastResult = result;
            return result;
        } catch (error) {
            this.m_failedFrame = frameIndex;
            // The pool may have been left half-cleared/half-drawn: forget the provenance so
            // the next frame runs a full drawing instead of skipping against garbage.
            this.m_pageDepthCacheState = null;
            this.m_casterCacheEntries = [];
            this.m_casterPageAttribution = new Map();
            if (!this.m_warned) {
                this.m_warned = true;
                const message = error instanceof Error ? error.message : String(error);
                // eslint-disable-next-line no-console
                console.warn(
                    `VirtualShadowMapView: frame ${frameIndex} skipped after an error (${message}); ` +
                        "virtual shadow maps stay disabled for this frame."
                );
            }
            return skip("failed");
        }
    }

    /**
     * Reads the last updated frame's page-request flags, page table, physical page metadata,
     * allocated rect bounds and the whole 92-slot stats buffer. Waits for the GPU work the
     * orchestrator submitted (the caller sequences it with `queue.onSubmittedWorkDone`).
     */
    async readBack(): Promise<IVirtualShadowMapViewReadback | null> {
        const array = this.m_array;
        const submission = this.m_lastSubmission;
        if (array === null || submission === null || submission.frame === null) return null;
        const buffers = array.buffers;
        const read = async (name: Parameters<VirtualShadowMapGpuBuffers["read"]>[1]) =>
            (await buffers.read(this.m_renderer, name)) as Uint32Array;
        return {
            frameIndex: submission.frameIndex,
            pageRequestFlags: await read("pageRequestFlags"),
            pageTable: await read("pageTable"),
            pageMeta: await read("pageMeta"),
            allocatedPageRectBounds: await read("allocatedPageRectBounds"),
            stats: await read("stats"),
            layout: array.layout,
            frame: submission.frame,
            submission
        };
    }

    /** Releases every GPU resource of this view (safe to call repeatedly). */
    dispose(): void {
        this.m_disposed = true;
        if (this.m_pageDepthPass !== null) {
            this.m_pageDepthPass.dispose();
            this.m_pageDepthPass = null;
        }
        this.m_samplingNode = null;
        this.m_hzbBuild = null;
        this.m_hzbCull = null;
        this.m_hzbCullResults = null;
        this.m_hzbCullRecords = null;
        this.m_allocatedPagesByHandle.clear();
        this.releaseGpuState();
    }

    /**
     * Releases anything a failed `ensureFrameState` partially created and marks the view as
     * initialization-failed so subsequent frames do not retry the multi-hundred-MB allocation.
     */
    private abortInitializationAfterError(): void {
        this.m_initializationFailed = true;
        if (this.m_pageDepthPass !== null) {
            this.m_pageDepthPass.dispose();
            this.m_pageDepthPass = null;
        }
        this.m_samplingNode = null;
        this.m_hzbBuild = null;
        this.m_hzbCull = null;
        this.m_hzbCullResults = null;
        this.m_hzbCullRecords = null;
        this.m_allocationSummary = null;
        this.m_readyAttribute = null;
        this.m_pageTableReadinessKernel = null;
        this.m_physicalPagesX = 0;
        this.m_readyLevelCount = 0;
        this.releaseGpuState();
    }

    private releaseGpuState(): void {
        if (this.m_array !== null) {
            this.m_array.buffers.dispose();
            this.m_array = null;
        }
        this.m_cacheManager = null;
        this.m_lastSubmission = null;
        this.m_lastFrameData = null;
        this.m_lastStaticFrameKey = null;
        this.m_pageDepthCacheState = null;
        this.m_casterCacheEntries = [];
        this.m_casterPageAttribution = new Map();
        this.m_deferredPageDepthAllocations = false;
        this.m_allocatedPagesByHandle.clear();
        this.m_allocationPredictionFrame = -1;
        this.m_pageDepthStateAdvancedFrame = -1;
        this.m_nextDataHistory.length = 0;
        this.m_readyAttribute = null;
        this.m_pageTableReadinessKernel = null;
        this.m_physicalPagesX = 0;
        this.m_readyLevelCount = 0;
        this.m_allocationSummary = null;
    }

    private ensureFrameState(): VirtualShadowMapArrayCacheManager {
        if (this.m_cacheManager !== null) return this.m_cacheManager;
        // UE derives the physical pool row width from GetPhysicalMaxWidth() = the device max
        // texture dimension (VirtualShadowMapArray.cpp:1008-1011). three does not raise the
        // default WebGPU limits (karma adapters report 8192), so the orchestrator's row width
        // and the page-depth pass's pool texture must BOTH use the clamped width - the page
        // pool layout has to stay a single source of truth.
        const backend = this.options.webgpuRenderer as
            | {
                  backend?: { device?: { limits?: { maxTextureDimension2D?: number } } };
              }
            | undefined;
        const maxTextureDimension = backend?.backend?.device?.limits?.maxTextureDimension2D ?? 8192;
        const poolTextureWidth =
            this.options.arrayOptions?.physicalPoolTextureWidth ??
            Math.min(16384, maxTextureDimension);
        const array = new VirtualShadowMapArray({
            ...this.options.arrayOptions,
            physicalPoolTextureWidth: poolTextureWidth,
            scalability: this.options.scalability,
            cvarOverrides: this.options.cvarOverrides
        });
        const manager = new VirtualShadowMapArrayCacheManager(array, {
            ...(this.options.cacheManagerOptions ?? {}),
            onFrameBuilt: frame => this.onAllocationFrameBuilt(frame),
            beforePropagateMappedMips: renderer => this.filterPageTableToReadyPages(renderer)
        });
        this.m_array = array;
        this.m_cacheManager = manager;
        if (this.options.webgpuRenderer !== undefined) {
            // The pass's pool geometry must mirror the orchestrator's physical layout exactly
            // (see the construction note above): row width from PhysicalPageRowMask, depth
            // rows from the same maxPhysicalPages.
            const physicalPagesX = Math.max(
                1,
                array.layout.pageManagement.uniforms.PhysicalPageRowMask + 1
            );
            this.m_physicalPagesX = physicalPagesX;
            this.m_readyLevelCount = array.levelsPerLight;
            const readyAttribute = new StorageBufferAttribute(
                new Uint32Array(Math.max(1, array.layout.maxPhysicalPages)),
                1
            );
            this.m_readyAttribute = readyAttribute;
            this.m_pageTableReadinessKernel = createVirtualShadowMapPageTableReadinessKernel(
                array.buffers,
                readyAttribute,
                {
                    baseHandle: VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
                    levelCount: array.levelsPerLight,
                    physicalPagesX
                }
            );
            this.m_pageDepthPass = new VirtualShadowMapPageDepthPass(
                this.options.webgpuRenderer as never,
                {
                    physicalPagesX,
                    maxPhysicalPages: array.layout.maxPhysicalPages,
                    deriveDepthMaterial: (source: never) =>
                        this.options.depthMaterialDeriver!(source) as never
                }
            );
            this.m_samplingNode = createVirtualShadowMapDirectionalShadowNode(
                {
                    projectionDataAttribute: array.buffers.attribute("projectionData"),
                    pageTableAttribute: array.buffers.attribute("pageTable"),
                    pageTableWidth: array.layout.pageTableWidth,
                    poolTexture: this.m_pageDepthPass.poolTexture,
                    pageTableRowShift: array.layout.pageManagement.uniforms.PageTableRowShift,
                    pageTableRowMask: array.layout.pageManagement.uniforms.PageTableRowMask,
                    supportsSubgroups: false
                },
                // The sampling node's SMRT settings must come from the same resolved CVar
                // snapshot as the allocator/clipmap: passing raw cvarOverrides skipped the
                // scalability preset, so SMRT kept the base 7 rays x 8 samples even when the
                // view selected a preset tier (its 15.9 ms/frame at 2560x1234 dominated VSM).
                array.config.cvarValues
            );
            // Primary allocated pages are at most one per physical page; keep the record
            // capacity at maxPhysicalPages and reserve one trailing word for the atomic count
            // so the whole summary comes back in a single mapAsync round trip.
            const summaryCapacity = Math.max(1, array.layout.maxPhysicalPages);
            const summaryAttribute = new StorageBufferAttribute(
                new Uint32Array(allocationSummaryCountWord(summaryCapacity) + 1),
                1
            );
            this.m_allocationSummary = {
                summaryAttribute,
                kernels: createVirtualShadowMapAllocationSummaryKernels(
                    array.buffers,
                    summaryAttribute,
                    summaryCapacity
                ),
                capacity: summaryCapacity
            };
            this.m_hzbBuild = createHZBBuildKernels(
                array.buffers,
                array.uniforms,
                this.m_pageDepthPass.poolTexture
            );
            const pageFlagsView: { element(index: number): number } =
                array.buffers.views("pageFlags").rw;
            const pageTableView: { element(index: number): number } =
                array.buffers.views("pageTable").rw;
            this.m_hzbCull = createHZBVisibleTestKernels(
                array.buffers,
                array.uniforms,
                pageFlagsView,
                pageTableView
            );
        }
        return manager;
    }

    /**
     * Installs the sampling node as the sun light's `shadow.shadowNode` (three multiplies it
     * into the light color). Idempotent; called on the first updated frame.
     */
    private attachSunShadowNode(scene: Scene): void {
        const node = this.m_samplingNode;
        if (node === null || this.m_sunShadowAttached) return;
        const light = this.findSunLightObject(scene);
        if (light === null) return;
        const shadowHost = light as { shadow?: { shadowNode?: unknown } };
        if (shadowHost.shadow === undefined) return;
        shadowHost.shadow.shadowNode = node.node;
        this.m_sunShadowAttached = true;
    }

    /** Same resolution rules as `resolveLightDirection`, returning the light object. */
    private findSunLightObject(scene: Scene): unknown {
        let atmosphere: unknown = null;
        let firstShadowCaster: unknown = null;
        scene.traverse(object => {
            const light = object as unknown as {
                isDirectionalLight?: boolean;
                type?: string;
                castShadow?: boolean;
            };
            if (light.isDirectionalLight !== true) return;
            if (light.type === "AtmosphereLight" && atmosphere === null) {
                atmosphere = object;
                return;
            }
            if (light.castShadow === true && firstShadowCaster === null) {
                firstShadowCaster = object;
            }
        });
        return atmosphere ?? firstShadowCaster;
    }

    /**
     * Renders the allocated pages of every clipmap level (UE `RenderVirtualShadowMaps`),
     * gated by the phase-5 page-depth cache:
     *  - when every input of the drawing is bit-identical to the provenance of the pool
     *    content, the pass is skipped entirely and the pool stays as is;
     *  - a snap pan whose page-address offsets compensate the window move (verified
     *    numerically) re-anchors the kept pages without touching their content: only the
     *    newly allocated pages are drawn, and a pan with no new allocations skips;
     *  - a changed light direction or caster set invalidates the whole pool (full redraw).
     */
    private renderPageDepthsForFrame(
        scene: Scene,
        frame: NonNullable<typeof this.m_lastFrameData>,
        light: Vector,
        mode: "auto" | "full" = "auto"
    ): void {
        const pass = this.m_pageDepthPass;
        const camera = this.m_sceneCamera;
        if (pass === null || this.options.webgpuRenderer === undefined || camera === null) return;
        // The primary-view origin in cm cancels the level's `PreViewTranslation`
        // (= `-SnappedWorldCenter`, the UE per-level semantics) in the band transform:
        // the scene's vertices are already relative-to-eye (`world - viewOrigin`, the UE
        // translated world), so the band consumes `world - WorldCenter` exactly like the
        // marking/sampling kernels (`DFFastLocalSubtractDemote` chain). The world-anchored
        // variant keeps only the level translation: applied to absolute world positions it
        // moves only when the level's snapped centre moves (a page pan), which is what the
        // skip predicate and the caster signature compare.
        const viewInput = this.m_lastViewInput;
        const primaryCm = {
            X: (viewInput?.viewOrigin.X ?? 0) * 100,
            Y: (viewInput?.viewOrigin.Y ?? 0) * 100,
            Z: (viewInput?.viewOrigin.Z ?? 0) * 100
        };
        const levels: IVirtualShadowMapPageDepthLevel[] = [];
        const cacheLevels: IVirtualShadowMapPageDepthCacheLevel[] = [];
        for (const clip of frame.clipmaps) {
            for (let level = 0; level < clip.levelCount; ++level) {
                const handleId = clip.baseVirtualShadowMapId + level;
                const decoded = decodeVirtualShadowMapProjectionShaderData(
                    frame.projectionData,
                    VirtualShadowMapHandle.MakeFromIdDirectional(handleId)
                );
                const preViewTranslation = decoded.PreViewTranslationHigh;
                const preViewTranslationLow = decoded.PreViewTranslationLow;
                // flywave scene positions are metres; UE clipmap space is centimetres, so the
                // world->view matrix carries the x100 scale plus the level translation
                // (`PreViewTranslation` already includes the primary-view cancellation).
                const worldToView = new ThreeMatrix4().makeScale(100, 100, 100);
                worldToView.setPosition(
                    Math.fround(primaryCm.X + preViewTranslation.X + preViewTranslationLow.X),
                    Math.fround(primaryCm.Y + preViewTranslation.Y + preViewTranslationLow.Y),
                    Math.fround(primaryCm.Z + preViewTranslation.Z + preViewTranslationLow.Z)
                );
                // The world-anchored variant for the skip predicate: no primary-view term,
                // and NO fround — `Math.fround` of the raw `-SnappedWorldCenter` sum would
                // quantize it to the f32 ulp of a ~1e8 cm ECEF magnitude (32 cm!), while
                // the f64 sum reconstructs it to ~1e-6 cm. The world-anchored composed
                // matrices are only compared (never uploaded), so they stay in f64. Their
                // per-frame drift is then bounded by the f32 rounding of the packed
                // projection inputs (~1e-5 clip units, see the predicate tolerance below),
                // while a page pan (snapped centre) moves them by whole pages.
                const worldToViewAnchored = new ThreeMatrix4().makeScale(100, 100, 100);
                worldToViewAnchored.setPosition(
                    preViewTranslation.X + preViewTranslationLow.X,
                    preViewTranslation.Y + preViewTranslationLow.Y,
                    preViewTranslation.Z + preViewTranslationLow.Z
                );
                const viewToClip = clipMatrixRowsFromShadowUv(
                    decoded.TranslatedWorldToShadowUVMatrix
                );
                // The full drawing transform world -> shadow-UV-clip; bit-identical across
                // frames means every page would rasterize identical depth.
                const composed = new ThreeMatrix4().multiplyMatrices(viewToClip, worldToView);
                const worldComposed = new ThreeMatrix4().multiplyMatrices(
                    viewToClip,
                    worldToViewAnchored
                );
                const allocatedPages = this.m_allocatedPagesByHandle.get(handleId) ?? [];
                levels.push({
                    worldToView,
                    viewToClip,
                    allocatedPages,
                    // `GetLevelRadius(AbsoluteLevel) = 2^(Level + 1)` cm
                    // (VirtualShadowMapClipmap.h).
                    levelRadiusCm: Math.pow(
                        2,
                        decoded.ClipmapLevel_ClipmapLevelCountRemaining === -1
                            ? 16
                            : (decoded.ClipmapLevel_ClipmapLevelCountRemaining >>> 16) - 1024 + 1
                    )
                });
                cacheLevels.push({
                    handleId,
                    mipLevel: level,
                    composedMatrix: Array.from(composed.elements),
                    worldComposedMatrix: Array.from(worldComposed.elements),
                    allocatedPages
                });
            }
        }
        if (levels.length === 0) return;
        // The caster signature is camera-independent (identity + world matrix with the
        // relative-to-eye camera translation added back); a camera translation that changes
        // the drawn set is caught by the world-anchored composed matrix compare.
        const casters = collectShadowCasters(scene, camera);
        const cameraTranslation = {
            x: viewInput?.viewOrigin.X ?? 0,
            y: viewInput?.viewOrigin.Y ?? 0,
            z: viewInput?.viewOrigin.Z ?? 0
        };
        const casterSignature = buildCasterSignature(casters, cameraTranslation);
        // UE static page cache (`r.Shadow.Virtual.Cache`, default 1): classification and
        // per-caster page attribution for this frame. `Cache=0` leaves the flat-signature
        // behaviour below bit-identical to the pre-cache implementation. The explicit
        // `staticPageCache` option overrides the CVar for the view layer alone.
        const cacheActive =
            this.options.staticPageCache ??
            GetVirtualShadowMapCvarBool(
                this.m_array?.config.cvarValues ?? VirtualShadowMapDefaultCvarValues,
                "r.Shadow.Virtual.Cache"
            );
        let casterEntries: IVsmCasterCacheEntry[] | null = null;
        let attribution: IVsmCasterAttributionResult | null = null;
        if (cacheActive) {
            casterEntries = buildCasterCacheEntries(casters, cameraTranslation);
            attribution = computeCasterAttribution(cacheLevels, casters, cameraTranslation);
        }
        const state = this.m_pageDepthCacheState;
        let submittedLevels = levels;
        let drawnPageCount = 0;
        for (const level of levels) drawnPageCount += level.allocatedPages.length;
        if (state !== null && mode === "auto") {
            if (canSkipPageDepthRender(cacheLevels, light, casterSignature, state)) {
                this.m_pageDepthSkipMiss = null;
                this.m_pageDepthSkipCount++;
                return;
            }
            // Diagnostics: name the first input that moved (light / caster signature /
            // world-anchored matrix / allocation coverage).
            this.m_pageDepthSkipMiss = explainSkipMiss(cacheLevels, light, casterSignature, state);
            const lightChanged =
                light.X !== state.lightDirection.X ||
                light.Y !== state.lightDirection.Y ||
                light.Z !== state.lightDirection.Z;
            const signatureChanged =
                state.casterSignature.length !== casterSignature.length ||
                state.casterSignature.some((value, index) => value !== casterSignature[index]);
            if (!lightChanged && !signatureChanged) {
                // The state's allocations were advanced through this frame's NextData in the
                // frame-built hook, so kept pages compare equal after a snap pan and the
                // decision isolates the genuinely dirty (new/moved) pages.
                const decision = decidePageDepthDrawing(cacheLevels, state, frame.nextData);
                if (decision.nothingToDraw) {
                    // Pure snap pan (or allocation-only churn fully covered): the pool content
                    // already covers every allocated page at its current virtual address.
                    // Re-anchor the provenance matrices to this frame's window so the
                    // following settled frames take the exact-skip fast path again.
                    this.m_pageDepthSkipMiss = null;
                    this.m_pageDepthSkipCount++;
                    this.reanchorPageDepthCacheState(cacheLevels);
                    return;
                }
                submittedLevels = this.buildSubmittedLevels(levels, cacheLevels, decision);
                drawnPageCount = decision.dirtyPageCount;
            } else if (casterEntries !== null && attribution !== null && !lightChanged) {
                // Static page cache: the caster set changed. UE invalidates only the pages
                // the changed primitive overlaps (OnPrimitiveUpdated,
                // VirtualShadowMapCacheManager.cpp:548-593); the same pages here are the
                // union of the changed casters' previous and current attribution rectangles,
                // merged into the structural dirty decision. The sub-epsilon matrix jitter
                // the flat signature trips on diffuses to "unchanged" here, so camera-driven
                // RTE noise stops forcing redraws (it used to invalidate the whole pool).
                const diff = diffCasterCacheEntries(this.m_casterCacheEntries, casterEntries);
                if (diff.churn > 0.5) {
                    // Conservative identity-churn guard (scene rebuild remounting casters):
                    // a full drawing re-derives every page exactly like the pre-cache
                    // behaviour; the next frame rebuilds the attribution from scratch.
                    this.m_casterFullFallbackCount++;
                } else {
                    const decision = decidePageDepthDrawing(cacheLevels, state, frame.nextData);
                    const extra = this.buildCasterDirtyInput(cacheLevels, diff, attribution);
                    const merged = mergeDecisionWithCasterDirty(cacheLevels, decision, extra);
                    if (merged.nothingToDraw) {
                        // The changed casters cover no allocated page (their new position
                        // has no receivers yet): nothing to rasterize, but the next frame's
                        // diff baseline must be this frame's entries/attribution.
                        this.m_pageDepthSkipMiss = null;
                        this.m_pageDepthSkipCount++;
                        this.reanchorPageDepthCacheState(cacheLevels);
                        this.m_casterCacheEntries = casterEntries;
                        this.m_casterPageAttribution = attribution.attribution;
                        return;
                    }
                    submittedLevels = this.buildSubmittedLevels(levels, cacheLevels, merged);
                    drawnPageCount = merged.dirtyPageCount;
                    // Only a real caster change counts as caster-driven: a frame whose flat
                    // signature flapped on RTE noise but whose epsilon diff is unchanged is
                    // a pure structural drawing (allocation coverage), same as the branch
                    // above.
                    if (!diff.unchanged) {
                        this.m_lastCasterDirtyPageCount = merged.dirtyPageCount;
                        this.m_casterPartialDrawCount++;
                    }
                }
            }
        } else if (state === null) {
            this.m_pageDepthSkipMiss = "no-state";
        }
        const culledObjectsPerLevel = this.applyHzbCull(cacheLevels, casters);
        pass.renderPageDepths({ scene, camera, levels: submittedLevels, culledObjectsPerLevel });
        this.m_pageDepthRenderCount++;
        // Actual redrawn page count: the full set on a full drawing, the dirty set on a
        // snap-pan frame (kept pages were not rasterized again).
        this.m_lastPageDepthRenderedPages = drawnPageCount;
        // HZB occlusion culling only pays off with at least two casters: with a single
        // caster there is nothing it could occlude, while the per-page pyramid build and
        // cull test cost ~1-2 ms/frame (measured 2026-12-15: moving-camera cube scene).
        // On skipped frames the orchestrator's SelectPagesForHZB still consumed the dirty
        // flags, so invalidate the pyramid to force a full rebuild when culling resumes.
        const hzbBuild = this.m_hzbBuild;
        if (hzbBuild !== null && casters.length > 1) {
            // `MarkPageDirty` (VirtualShadowMapBuildPerPageDrawCommands.usf:330-372 ->
            // VirtualShadowMapPageOverlap.ush:424-464): every page that just received depth is
            // marked dirty so the NEXT SelectPagesForHZBAndUpdateDirtyFlags rebuilds its
            // pyramid ("Mark the page dirty so we regenerate HZB"). UE marks from the per-page
            // draw-command build; the band renderer's equivalent set is exactly the pages this
            // pass drew (the dirty subset on a snap-pan frame - kept pages' pyramids stay
            // valid because their content did not change). A skipped frame (phase-5 cache)
            // marks nothing, matching the UE behaviour where skipped pages do not invalidate
            // the pyramid.
            this.markRenderedPagesDirty(pass, submittedLevels);
            // UE order: UpdateHZB runs at the END of the page-depth rendering
            // (VirtualShadowMapArray.cpp:4383-4385), from the GPU-produced hzbArgs.
            this.m_renderer.compute(hzbBuild.buildPerPage.kernel, hzbBuild.buildPerPage.dispatch);
            this.m_renderer.compute(
                hzbBuild.buildPerPageTop.kernel,
                hzbBuild.buildPerPageTop.dispatch
            );
            this.m_hzbBuildCount++;
            this.scheduleHzbCullTest(cacheLevels, casters);
        } else if (hzbBuild !== null) {
            this.m_hzbCullResults = null;
            this.m_hzbCullRecords = null;
            this.m_cacheManager?.invalidateHZBContents();
        }
        // Static cache baselines advance on every non-skipped outcome (full or partial):
        // the next frame's caster diff compares against what this frame actually drew.
        if (casterEntries !== null && attribution !== null) {
            this.m_casterCacheEntries = casterEntries;
            this.m_casterPageAttribution = attribution.attribution;
        }
        this.m_pageDepthCacheState = {
            composedMatrices: new Map(
                cacheLevels.map((level): [number, number[]] => [
                    level.handleId,
                    level.worldComposedMatrix
                ])
            ),
            // The readback replaces the arrays wholesale, so a shallow copy snapshots it.
            allocations: new Map<number, VsmAllocatedPage[]>(this.m_allocatedPagesByHandle),
            // Copy: the override light vector is caller-owned and mutable.
            lightDirection: { X: light.X, Y: light.Y, Z: light.Z },
            casterSignature
        };
    }

    /**
     * Builds the per-level caster dirty input from the entry diff: a changed caster
     * invalidates the union of its previous and current attribution rectangles (UE
     * invalidates both the pages it leaves and the ones it enters); a removed caster
     * invalidates its previous rectangle; a degenerate level invalidation marks the level
     * for a full redraw.
     */
    private buildCasterDirtyInput(
        cacheLevels: IVirtualShadowMapPageDepthCacheLevel[],
        diff: {
            changed: ReadonlySet<number>;
            removed: ReadonlySet<number>;
            unchanged: boolean;
        },
        attribution: IVsmCasterAttributionResult
    ): Map<number, IVsmCasterDirtyInput> {
        const input = new Map<number, IVsmCasterDirtyInput>();
        if (diff.unchanged) return input;
        const keys = new Set<number>();
        for (const key of diff.changed) keys.add(key);
        for (const key of diff.removed) keys.add(key);
        for (const level of cacheLevels) {
            if (attribution.degenerateLevels.has(level.handleId)) {
                input.set(level.handleId, { rects: [], full: true });
                continue;
            }
            const rects: VsmCasterPageRect[] = [];
            for (const key of keys) {
                const currentRect = attribution.attribution.get(key)?.get(level.handleId);
                if (currentRect !== undefined && currentRect !== null) rects.push(currentRect);
                const previousRect = this.m_casterPageAttribution.get(key)?.get(level.handleId);
                if (previousRect !== undefined && previousRect !== null) rects.push(previousRect);
            }
            if (rects.length > 0) input.set(level.handleId, { rects, full: false });
        }
        return input;
    }

    /**
     * Re-anchors the provenance matrices to the current frame's window after a pure snap-pan
     * skip: the pool content now covers every kept page's CURRENT virtual address (the
     * address offsets compensated the window move), so recording this frame's matrices makes
     * the next settled frame's exact-skip predicate compare equal instead of re-deriving the
     * compensated-pan analysis every frame.
     */
    private reanchorPageDepthCacheState(cacheLevels: IVirtualShadowMapPageDepthCacheLevel[]): void {
        const state = this.m_pageDepthCacheState;
        if (state === null) return;
        state.composedMatrices = new Map(
            cacheLevels.map((level): [number, number[]] => [
                level.handleId,
                level.worldComposedMatrix.slice()
            ])
        );
    }

    /**
     * Builds the levels the page depth pass rasterizes from the dirty decision: full pages
     * for a "full redraw" level, exactly the dirty pages for a partial one, and an empty
     * page list for a level with nothing to draw (the pass skips empty levels). The index
     * alignment with `levels` / `culledObjectsPerLevel` is preserved.
     */
    private buildSubmittedLevels(
        levels: IVirtualShadowMapPageDepthLevel[],
        cacheLevels: IVirtualShadowMapPageDepthCacheLevel[],
        decision: IVirtualShadowMapPageDepthDrawDecision
    ): IVirtualShadowMapPageDepthLevel[] {
        return levels.map((level, index) => {
            const pages = decision.pagesToDraw.get(cacheLevels[index].handleId);
            if (pages === undefined) return { ...level, allocatedPages: [] };
            if (pages === null || pages.length === level.allocatedPages.length) return level;
            return { ...level, allocatedPages: pages.slice() };
        });
    }

    /**
     * `VirtualShadowMapMarkPageDirty` (VirtualShadowMapPageOverlap.ush:424-464): writes the
     * dynamic+static dirty slices for every physical page this pass just drew, so the next
     * frame's `SelectPagesForHZBAndUpdateDirtyFlagsCS` selects them for a pyramid rebuild.
     * Indices are physical page indices (`VSMPhysicalPageAddressToIndex`).
     *
     * The mark lands at the end of the view frame while `SelectPagesForHZB` consumes it at the
     * start of the NEXT frame's updateFrame, so the CPU mirror is overwritten with exactly this
     * frame's drawn pages and the affected ranges are handed to the orchestrator
     * (`VirtualShadowMapArray.pendingDirtyFlagsUpload`): frame-setup's Clear(dirtyPageFlags)
     * runs first, then `submitHzb` flushes these ranges with an explicit ranged `queue.writeBuffer`
     * right before the consumer. The range spans the union of the previous and the new mark so
     * entries that dropped out of the drawn set are zeroed on the GPU too.
     */
    private markRenderedPagesDirty(
        pass: VirtualShadowMapPageDepthPass,
        levels: IVirtualShadowMapPageDepthLevel[]
    ): void {
        const array = this.m_array;
        if (array === null || this.options.webgpuRenderer === undefined) return;
        const attribute = array.buffers.attribute("dirtyPageFlags");
        const values = attribute.array as Uint32Array;
        const maxPhysicalPages = array.layout.maxPhysicalPages;
        // Physical index = row * pagesPerRow + column, over the pool's page row width — the
        // same width the page depth pass lays the pool texture out with.
        const rowPages = pass.poolTexture.width / 128;
        const previous = this.m_dirtyMarkRange;
        if (previous !== null) {
            // Clear the previous mark's CPU entries; the GPU slices were zeroed by the consumer.
            values.fill(0, previous.min, previous.max + 1);
            values.fill(0, maxPhysicalPages + previous.min, maxPhysicalPages + previous.max + 1);
        }
        let min = Infinity;
        let max = -1;
        for (const level of levels) {
            for (const [, , physicalX, physicalY] of level.allocatedPages) {
                const physicalIndex = physicalY * rowPages + physicalX;
                if (physicalIndex >= maxPhysicalPages) continue;
                values[physicalIndex] = 1; // slice 0: dynamic dirty
                values[maxPhysicalPages + physicalIndex] = 1; // slice 1: static dirty
                if (physicalIndex < min) min = physicalIndex;
                if (physicalIndex > max) max = physicalIndex;
            }
        }
        if (max < 0) {
            this.m_dirtyMarkRange = null;
            return;
        }
        const low = previous !== null ? Math.min(previous.min, min) : min;
        const high = previous !== null ? Math.max(previous.max, max) : max;
        this.m_dirtyMarkRange = { min, max };
        // Hand both dirty slices' [low, high] ranges to the orchestrator's hzb stage; it uploads
        // them after the frame-setup clear (see VirtualShadowMapArrayCacheManager.submitHzb).
        array.pendingDirtyFlagsUpload = [
            { start: low, count: high - low + 1 },
            { start: maxPhysicalPages + low, count: high - low + 1 }
        ];
    }

    /**
     * Diagnostics: for a world-space point (metres, render frame), reports where each
     * clipmap level's page-depth projection would place it (canvas page) and whether the
     * page table has that level's pages allocated NEAR it. A mismatch between the projected
     * page and the allocations means the marking pass and the page depth drawing disagree
     * on the projection — exactly the "pool stays empty" live symptom.
     */
    debugPageAlignment(worldX: number, worldY: number, worldZ: number): unknown {
        if (this.m_lastFrameData === null) return "no frame";
        // Same frame convention as `renderPageDepthsForFrame`: the composed matrix is the
        // band frame (applied to relative-to-eye vertices), so the probe point must be
        // expressed in the render (relative-to-eye) frame in metres.
        const viewInput = this.m_lastViewInput;
        const primaryCm = {
            X: (viewInput?.viewOrigin.X ?? 0) * 100,
            Y: (viewInput?.viewOrigin.Y ?? 0) * 100,
            Z: (viewInput?.viewOrigin.Z ?? 0) * 100
        };
        const levels: Array<{
            handleId: number;
            mipLevel: number;
            composedMatrix: number[];
            allocatedPages: Array<[number, number, number, number]>;
            wRow: number[];
        }> = [];
        for (const clip of this.m_lastFrameData.clipmaps) {
            for (let level = 0; level < clip.levelCount; ++level) {
                const handleId = clip.baseVirtualShadowMapId + level;
                const decoded = decodeVirtualShadowMapProjectionShaderData(
                    this.m_lastFrameData.projectionData,
                    VirtualShadowMapHandle.MakeFromIdDirectional(handleId)
                );
                const preViewTranslation = decoded.PreViewTranslationHigh;
                const preViewTranslationLow = decoded.PreViewTranslationLow;
                const worldToView = new ThreeMatrix4().makeScale(100, 100, 100);
                worldToView.setPosition(
                    Math.fround(primaryCm.X + preViewTranslation.X + preViewTranslationLow.X),
                    Math.fround(primaryCm.Y + preViewTranslation.Y + preViewTranslationLow.Y),
                    Math.fround(primaryCm.Z + preViewTranslation.Z + preViewTranslationLow.Z)
                );
                const viewToClip = clipMatrixRowsFromShadowUv(
                    decoded.TranslatedWorldToShadowUVMatrix
                );
                const composed = new ThreeMatrix4().multiplyMatrices(viewToClip, worldToView);
                levels.push({
                    handleId,
                    mipLevel: level,
                    composedMatrix: Array.from(composed.elements),
                    allocatedPages: this.m_allocatedPagesByHandle.get(handleId) ?? [],
                    // Diagnostics: the packed UV matrix's raw w row (must be [0,0,0,1] for a
                    // plain ortho shadow projection).
                    wRow: (decoded.TranslatedWorldToShadowUVMatrix as Matrix).M[3].slice()
                });
            }
        }
        return levels.map(level => {
            const e = level.composedMatrix;
            const clipX = e[0] * worldX + e[4] * worldY + e[8] * worldZ + e[12];
            const clipY = e[1] * worldX + e[5] * worldY + e[9] * worldZ + e[13];
            const clipW = e[3] * worldX + e[7] * worldY + e[11] * worldZ + e[15];
            const u = clipW !== 0 ? (clipX / clipW) * 0.5 + 0.5 : -1;
            const v = clipW !== 0 ? 0.5 - (clipY / clipW) * 0.5 : -1;
            const pageX = Math.floor(u * 128);
            const pageY = Math.floor(v * 128);
            const pages = level.allocatedPages;
            const near = pages.filter(
                ([px, py]) => Math.abs(px - pageX) <= 1 && Math.abs(py - pageY) <= 1
            ).length;
            return {
                handleId: level.handleId,
                mipLevel: level.mipLevel,
                wRow: level.wRow,
                clipW: Math.round(clipW * 100) / 100,
                uv: [Math.round(u * 1000) / 1000, Math.round(v * 1000) / 1000],
                page: [pageX, pageY],
                allocatedNear: near,
                allocatedTotal: pages.length
            };
        });
    }

    /**
     * Phase-6 consumer: filters the casters the previous frame's pyramid proved fully
     * occluded. A request is only trusted when its caster still exists this frame AND its
     * world matrix is bit-identical to the request frame's (design decision: stricter than
     * UE, which lets every instance be tested against the one-frame-old pyramid).
     */
    private applyHzbCull(
        cacheLevels: Array<{ handleId: number }>,
        casters: IVsmShadowCaster[]
    ): Array<Set<Mesh> | null> | null {
        const results = this.m_hzbCullResults;
        const records = this.m_hzbCullRecords;
        if (results === null || records === null || records.length === 0) return null;
        const perLevel: Array<Set<Mesh> | null> = new Array(cacheLevels.length).fill(null);
        let occluded = 0;
        for (const record of records) {
            const levelIndex = cacheLevels.findIndex(level => level.handleId === record.handleId);
            if (levelIndex < 0) continue; // the level vanished since the request frame
            const caster = casters.find(entry => entry.object === record.mesh);
            if (caster === undefined) continue;
            if (!matrixElementsEqual(caster.object.matrixWorld.elements, record.matrix)) continue;
            if (results[record.requestIndex] === 0) {
                (perLevel[levelIndex] ??= new Set()).add(record.mesh);
                occluded++;
            }
        }
        this.m_hzbOccludedCount = occluded;
        return perLevel.some(set => set !== null && set.size > 0) ? perLevel : null;
    }

    /**
     * Dispatches the occlusion test over this frame's (caster, level) pairs after the HZB
     * build, and reads the results back for the NEXT frame's page depth pass (the pyramid
     * is one frame old at consumption time, exactly UE's bPrevHZB semantics).
     */
    private scheduleHzbCullTest(
        cacheLevels: IVirtualShadowMapPageDepthCacheLevel[],
        casters: IVsmShadowCaster[]
    ): void {
        const cull = this.m_hzbCull;
        if (cull === null || this.m_hzbCullInFlight) return;
        const requests = new Uint32Array(VSM_HZB_MAX_CULL_REQUESTS * VSM_HZB_CULL_REQUEST_WORDS);
        const records: NonNullable<typeof this.m_hzbCullRecords> = [];
        let index = 0;
        // One request per (caster, level) pair: UE tests every instance against every mip view
        // (BuildPerPageDrawCommands.usf:288-341 loops MipLevel inside the instance loop). A
        // single `seen` set hoisted across levels used to drop the caster for every level except
        // the first.
        for (const level of cacheLevels) {
            const composed = level.composedMatrix;
            for (const caster of casters) {
                if (index >= VSM_HZB_MAX_CULL_REQUESTS) break;
                // An InstancedMesh's caster sphere is the union of every instance, and the page
                // depth pass draws the whole mesh as one unit. A wrong HZB verdict on that
                // sphere would cull ALL of its shadows from the level, and the verdict is one
                // frame stale over a pyramid that only covers allocated pages: cull → pages
                // undrawn → emptier pyramid → still occluded, a self-locking loop (measured on
                // fx: the whole instanced city vanished from levels 15-19 in alternating
                // frames). UE culls per instance, so one bad verdict costs one building; until
                // per-instance draw culling exists, instanced casters stay unculled.
                if (
                    (caster.object as unknown as { isInstancedMesh?: boolean }).isInstancedMesh ===
                    true
                ) {
                    continue;
                }
                const rect = projectSphereToVirtualPixels(composed, caster.worldSphere);
                if (rect === null) continue;
                const base = index * VSM_HZB_CULL_REQUEST_WORDS;
                requests[base] = level.handleId;
                // Every directional clipmap level is its own single-mip VSM: the request's
                // mip level is always 0 (the clipmap level index is encoded in the handle).
                requests[base + 1] = 0;
                requests[base + 2] = rect[0];
                requests[base + 3] = rect[1];
                requests[base + 4] = rect[2];
                requests[base + 5] = rect[3];
                requests[base + 6] = rect[4];
                records.push({
                    requestIndex: index,
                    handleId: level.handleId,
                    mesh: caster.object,
                    matrix: Array.from(caster.object.matrixWorld.elements)
                });
                index++;
            }
        }
        if (index === 0) {
            this.m_hzbCullResults = null;
            this.m_hzbCullRecords = null;
            return;
        }
        const attribute = this.m_array!.buffers.attribute("hzbCullRequests");
        (attribute.array as Uint32Array).set(
            requests.subarray(0, index * VSM_HZB_CULL_REQUEST_WORDS)
        );
        // Explicit upload before the dispatch: the cull kernel reads the requests immediately
        // (queue.writeBuffer is ordered before the compute submission).
        this.m_array!.buffers.flush(this.m_renderer, "hzbCullRequests", [
            { start: 0, count: index * VSM_HZB_CULL_REQUEST_WORDS }
        ]);
        cull.requestCount.value = index;
        this.m_hzbCullInFlight = true;
        this.m_renderer.compute(cull.kernel, cull.dispatch);
        this.m_array!.buffers.read(this.m_renderer, "hzbCullResults")
            .then((buffer: unknown) => {
                const results = buffer as Uint32Array;
                this.m_hzbCullResults = results.slice(0, index);
                this.m_hzbCullRecords = records;
            })
            .catch(() => {
                // A failed readback drops the stale provenance; next frame runs unculled.
                this.m_hzbCullResults = null;
                this.m_hzbCullRecords = null;
            })
            .finally(() => {
                this.m_hzbCullInFlight = false;
            });
    }

    /** Updates the sampling node uniforms from the frame the orchestrator just built. */
    private updateSamplingUniforms(
        frame: NonNullable<typeof this.m_lastFrameData>,
        light: Vector,
        view: IVirtualShadowMapFrameViewInput,
        frameIndex: number,
        scene: Scene
    ): void {
        const node = this.m_samplingNode;
        if (node === null) return;
        const viewOriginCm = {
            X: view.viewOrigin.X * 100,
            Y: view.viewOrigin.Y * 100,
            Z: view.viewOrigin.Z * 100
        };
        const high = [
            Math.fround(-viewOriginCm.X),
            Math.fround(-viewOriginCm.Y),
            Math.fround(-viewOriginCm.Z)
        ];
        const low = [
            -viewOriginCm.X - high[0],
            -viewOriginCm.Y - high[1],
            -viewOriginCm.Z - high[2]
        ];
        const baseId =
            frame.clipmaps.length > 0
                ? frame.clipmaps[0].baseVirtualShadowMapId
                : frame.directionalLightIds[0] ?? 0;
        const directionLength = Math.sqrt(
            light.X * light.X + light.Y * light.Y + light.Z * light.Z
        );
        node.updateFrameUniforms({
            preViewTranslationHigh: [high[0], high[1], high[2]],
            preViewTranslationLow: [Math.fround(low[0]), Math.fround(low[1]), Math.fround(low[2])],
            stateFrameIndex: frameIndex >>> 0,
            directionalVsmId: baseId,
            // UE `Light.Direction` is the direction TOWARD the light
            // (DeferredLightingCommon.ush: `float3 L = LightData.Direction; float3 ToLight = L;`),
            // and both VSM consumers expect that convention: the backface gate
            // `IsBackfaceToDirectionalLight(Normal, Light.Direction, SourceRadius)`
            // (VirtualShadowMapProjection.usf:308) and the SMRT ray start direction
            // `RayDir = Light.Direction` (VirtualShadowMapProjectionDirectional.ush:155, rays
            // march from the receiver toward the light). `light` here is the resolved light
            // TRAVEL vector (from the light toward the target), so flip it. Passing the travel
            // vector made `dot(WorldNormal, L)` negative for every sun-facing receiver and the
            // gate culled the entire terrain (shadowFactor stayed 1 → no shadows anywhere).
            lightDirection: [
                -light.X / directionLength,
                -light.Y / directionLength,
                -light.Z / directionLength
            ],
            lightSourceRadius: this.options.sourceRadius ?? 0,
            cotanHalfFieldOfViewX: view.viewToClip.M[0][0]
        });
        // UE: an uninitialized clipmap (no pages allocated yet) casts no shadow — attaching the
        // sampling node while every lookup misses would paint the whole scene shadowed, since
        // the SMRT factor for an unmapped page is 0 until the allocation readback lands.
        if (this.m_lastPageDepthRenderedPages > 0 || this.m_pageDepthSkipCount > 0) {
            this.attachSunShadowNode(scene);
        }
    }

    /**
     * One allocation-summary pass + readback in flight. The GPU compacts the page table into a
     * small record buffer (see `VirtualShadowMapAllocationSummaryKernel`): the readback is only
     * the atomic count word plus the used records (<= 2 * maxPhysicalPages * 16 bytes = 64 KiB)
     * instead of the whole 6 MiB page table, which was re-read every frame (measured ~210 MB/s
     * JS heap growth and fps 60 → 5 within a minute, plus a multi-frame band-list lag while the
     * camera moved).
     *
     * The band renderer must not wait for this async summary to draw the current frame: cached
     * pages are already advanced synchronously through NextData panning
     * ({@link advanceAllocationPrediction}), and a late readback for an older frame is forwarded
     * through the same recorded transforms before replacing the mirror.
     */
    private scheduleAllocationReadback(
        frame: NonNullable<typeof this.m_lastFrameData>,
        explicitTargetFrameIndex?: number
    ): void {
        const array = this.m_array;
        const summary = this.m_allocationSummary;
        if (array === null || summary === null || this.m_allocationReadbackInFlight) return;
        const clipmap = frame.clipmaps[0];
        if (clipmap === undefined) return;
        this.m_allocationReadbackInFlight = true;
        // The summary kernels read the pageTable currently on the GPU. Remember which VSM
        // frame produced it so the result can be forwarded to the current frame's panning.
        const targetFrameIndex =
            explicitTargetFrameIndex ?? this.m_lastSubmission?.frameIndex ?? frame.sceneFrameNumber;
        const levelCount = clipmap.levelCount;
        summary.kernels.baseHandleUniform.value = clipmap.baseVirtualShadowMapId;
        summary.kernels.levelCountUniform.value = levelCount;
        this.m_renderer.compute(summary.kernels.clear.kernel, summary.kernels.clear.dispatch);
        this.m_renderer.compute(summary.kernels.scan.kernel, summary.kernels.scan.dispatch);
        const renderer = this.m_renderer;
        const readSummary = async (): Promise<boolean> => {
            // One fixed-size readback (records + trailing count word): a single GPU copy and
            // mapAsync instead of the two sequential round trips (count, then used records)
            // that cost ~2 frames of latency while the camera moved.
            const wordCount = allocationSummaryCountWord(summary.capacity) + 1;
            const summaryBuffer = await renderer.getArrayBufferAsync(
                summary.summaryAttribute,
                null,
                0,
                wordCount * 4
            );
            const words = new Uint32Array(summaryBuffer);
            const total = words[wordCount - 1] >>> 0;
            const used = Math.min(total, summary.capacity);
            const allocations = new Map<number, Array<[number, number, number, number]>>();
            for (let i = 0; i < used; ++i) {
                const base = i * VSM_ALLOCATION_SUMMARY_RECORD_WORDS;
                const handleId = words[base];
                const packedPage = words[base + 1];
                let list = allocations.get(handleId);
                if (list === undefined) {
                    list = [];
                    allocations.set(handleId, list);
                }
                list.push([
                    packedPage & 0xffff,
                    packedPage >>> 16,
                    words[base + 2],
                    words[base + 3]
                ]);
            }
            const latestFrame = this.m_lastSubmission?.frameIndex ?? targetFrameIndex;
            const forwarded = this.forwardReadbackAllocations(
                allocations,
                targetFrameIndex,
                latestFrame
            );
            if (forwarded === null) return false;
            this.m_allocatedPagesByHandle.clear();
            for (const [key, value] of forwarded) {
                this.m_allocatedPagesByHandle.set(key, value);
            }
            this.m_allocationPredictionFrame = latestFrame;
            const state = this.m_pageDepthCacheState;
            if (state !== null && !allocationsCoveredBySnapshot(forwarded, state.allocations)) {
                this.m_deferredPageDepthAllocations = true;
                // The readback is async: the camera usually stopped while it was in flight and
                // the render loop is idle. Ask for one more frame so the deferred full VSM
                // update actually runs (see the option contract).
                this.options.onDeferredAllocations?.();
            }
            return true;
        };
        readSummary()
            .then(() => {
                const latest = this.m_lastSubmission?.frameIndex ?? -1;
                this.m_allocationReadbackInFlight = false;
                if (
                    latest > targetFrameIndex &&
                    this.m_lastFrameData !== null &&
                    !this.m_disposed
                ) {
                    // This frame's own scheduleAllocationReadback call was dropped while the
                    // readback was in flight; converge the mirror to the latest page table.
                    this.scheduleAllocationReadback(this.m_lastFrameData, latest);
                }
            })
            .catch(() => {
                // A failed readback keeps the previous allocations; never abort the frame.
                this.m_allocationReadbackInFlight = false;
            });
    }

    /**
     * CacheManager hook fired as soon as updateFrame built/uploaded the frame's clipmap data,
     * before any GPU page-allocation compute is submitted: advance the CPU allocation mirror
     * and the page-depth cache state through this frame's NextData panning (the same
     * transform, applied to both, keeps them comparable) and upload the ready-page set for
     * the readiness filter that runs before PropagateMappedMips.
     */
    private onAllocationFrameBuilt(frame: IVirtualShadowMapArrayFrameData): void {
        this.recordAllocationNextData(frame.sceneFrameNumber, frame.nextData);
        this.advanceAllocationPrediction(frame.sceneFrameNumber, frame.nextData);
        this.advancePageDepthCacheState(frame.sceneFrameNumber, frame.nextData);
        this.uploadReadyPages();
    }

    /**
     * Advances the page-depth cache state through the same NextData address transform the
     * allocation mirror just applied (same frame, same nextData, same
     * {@link advanceAllocationMapByNextData} path): the KEEP_PAGE pages of the last full
     * drawing are re-anchored to this frame's canvas addresses while their physical pool
     * slots - and therefore their rasterized content - stay put. Without this advance the
     * skip predicate compared the frame's (already advanced) mirror against the stale
     * pre-snap snapshot, saw every kept page as "moved" and forced a full pool clear plus a
     * full redraw on every snap frame.
     */
    private advancePageDepthCacheState(
        frameIndex: number,
        nextData: IVirtualShadowMapArrayFrameData["nextData"]
    ): void {
        if (this.m_pageDepthStateAdvancedFrame === frameIndex) return;
        this.m_pageDepthStateAdvancedFrame = frameIndex;
        const state = this.m_pageDepthCacheState;
        if (state === null) return;
        state.allocations = advanceAllocationMapByNextData(state.allocations, nextData);
        // Follow the KEEP_PAGE handle remaps for the matrix provenance keys; a level whose
        // cache entry was not kept has lost its pool content - drop its matrix entry so the
        // next predicate/decision sees an unknown matrix and redraws the level in full.
        const remapped = new Map<number, number[]>();
        for (const [handle, matrix] of state.composedMatrices) {
            const entry = nextData[handle] as
                | {
                      flags: number;
                      nextVirtualShadowMapId: number;
                      pageAddressOffset: readonly [number, number] | number[];
                  }
                | undefined;
            if (entry === undefined || (entry.flags & VSM_NEXT_FLAG_KEEP_PAGE) === 0) continue;
            remapped.set(entry.nextVirtualShadowMapId >>> 0, matrix);
        }
        state.composedMatrices = remapped;
    }

    /**
     * Uploads the ready-page keys from the CPU allocation mirror: for each virtual page the band
     * renderer is about to rasterize this frame, `ready[physicalIndex]` = cell key (+1). The
     * readiness kernel lets a page-table primary entry survive only when its physical cell holds
     * the matching key, so an allocation the readback has not delivered yet falls back to the
     * coarser propagated page instead of sampling an empty physical page.
     */
    private uploadReadyPages(): void {
        const attribute = this.m_readyAttribute;
        if (attribute === null) return;
        const values = attribute.array as Uint32Array;
        values.fill(0);
        const physicalPagesX = this.m_physicalPagesX;
        const levelCount = this.m_readyLevelCount;
        if (physicalPagesX > 0 && levelCount > 0) {
            for (const [handle, pages] of this.m_allocatedPagesByHandle) {
                const level = handle - VSM_MAX_SINGLE_PAGE_SHADOW_MAPS;
                if (level < 0 || level >= levelCount) continue;
                const levelBase = level * VSM_READINESS_PAGES_PER_LEVEL;
                for (const page of pages) {
                    const physicalIndex = page[3] * physicalPagesX + page[2];
                    if (physicalIndex < 0 || physicalIndex >= values.length) continue;
                    values[physicalIndex] =
                        levelBase + page[1] * VSM_LEVEL0_DIM_PAGES_XY + page[0] + 1;
                }
            }
        }
        flushStorageAttribute(this.m_renderer, attribute, [{ start: 0, count: values.length }]);
    }

    /** Runs the readiness gate on the page table, right before PropagateMappedMips. */
    private filterPageTableToReadyPages(renderer: IVirtualShadowMapComputeRenderer): void {
        const kernel = this.m_pageTableReadinessKernel;
        if (kernel === null) return;
        renderer.compute(kernel.kernel, kernel.dispatch);
    }

    /** Records one full frame's NextData panning transforms for forwarding stale readbacks. */
    private recordAllocationNextData(
        frameIndex: number,
        nextData: IVirtualShadowMapArrayFrameData["nextData"]
    ): void {
        this.m_nextDataHistory.push({ frameIndex, nextData });
        if (this.m_nextDataHistory.length > VSM_NEXT_DATA_HISTORY_LIMIT * 2) {
            this.m_nextDataHistory.splice(
                0,
                this.m_nextDataHistory.length - VSM_NEXT_DATA_HISTORY_LIMIT
            );
        }
    }

    /**
     * Advances the CPU allocation mirror from the previous VSM frame to `frameIndex` with the
     * same clipmap page-address panning transform the GPU applied in
     * `UpdatePhysicalPageAddresses` (NextData KEEP_PAGE + pageAddressOffset + canvas bounds).
     */
    private advanceAllocationPrediction(
        frameIndex: number,
        nextData: IVirtualShadowMapArrayFrameData["nextData"]
    ): void {
        if (this.m_allocationPredictionFrame === frameIndex) return;
        const advanced = advanceAllocationMapByNextData(this.m_allocatedPagesByHandle, nextData);
        this.m_allocatedPagesByHandle.clear();
        for (const [handle, pages] of advanced) {
            this.m_allocatedPagesByHandle.set(handle, pages);
        }
        this.m_allocationPredictionFrame = frameIndex;
    }

    /**
     * Forwards an allocation summary of `fromFrame` to `toFrame` using the recorded NextData
     * panning transforms; returns null when the history no longer covers every step.
     */
    private forwardReadbackAllocations(
        allocations: Map<number, Array<[number, number, number, number]>>,
        fromFrame: number,
        toFrame: number
    ): Map<number, Array<[number, number, number, number]>> | null {
        if (toFrame <= fromFrame) return allocations;
        const history = this.m_nextDataHistory;
        if (history.length === 0 || history[0].frameIndex > fromFrame) return null;
        let current = allocations;
        let foundFrom = false;
        for (const entry of history) {
            if (entry.frameIndex <= fromFrame) {
                if (entry.frameIndex === fromFrame) foundFrom = true;
                continue;
            }
            if (entry.frameIndex > toFrame) break;
            if (!foundFrom) return null;
            current = advanceAllocationMapByNextData(current, entry.nextData);
        }
        return current;
    }

    /**
     * Resolves the UE travel direction from the explicit override or the scene's shadow-casting
     * directional light (atmosphere sun first, then any `DirectionalLight` with `castShadow`).
     */
    private resolveLightDirection(scene: Scene): Vector | null {
        if (this.m_lightDirectionOverride !== null) {
            return this.m_mutation === "reverse-light-direction"
                ? negateVector(this.m_lightDirectionOverride)
                : this.m_lightDirectionOverride;
        }

        let atmosphere: IVirtualShadowMapViewLight | null = null;
        let firstShadowCaster: IVirtualShadowMapViewLight | null = null;
        scene.traverse(object => {
            const light = object as unknown as IVirtualShadowMapViewLight;
            if (light.isDirectionalLight !== true) return;
            if (light.type === "AtmosphereLight") {
                atmosphere = light;
                return;
            }
            if (light.castShadow === true && firstShadowCaster === null) {
                firstShadowCaster = light;
            }
        });

        const light = atmosphere ?? firstShadowCaster;
        if (light === null) return null;
        const target = light.target?.position ?? { x: 0, y: 0, z: 0 };
        // flywave: position - target points toward the light; UE wants the travel direction.
        const toward: Vector = {
            X: light.position.x - target.x,
            Y: light.position.y - target.y,
            Z: light.position.z - target.z
        };
        const travel = negateVector(toward);
        return this.m_mutation === "reverse-light-direction" ? negateVector(travel) : travel;
    }

    /**
     * Builds the marking-view input from the depth source's own view snapshot (the projection
     * that produced the depth, TAA/FSR jitter included) and the caller's camera position.
     */
    private buildViewInput(
        camera: Camera,
        depthSource: IVsmDepthSource
    ): IVirtualShadowMapFrameViewInput {
        const sourceView = depthSource.view;
        let projection = sourceView.projectionMatrix;
        if (this.m_projectionOverride !== null) {
            projection = this.m_projectionOverride;
        } else if (this.m_mutation === "unjittered-view") {
            projection = this.m_cameraProjectionFallback ?? camera.projectionMatrix;
        } else if (!projection.equals(camera.projectionMatrix)) {
            // The pre-pass captures its view snapshot before rendering the depth. Three's
            // nested `renderer.render` may still switch the camera to the WebGPU/reversed
            // projection there (first frame of a fresh camera/renderer), so the snapshot can
            // be one matrix behind while the depth itself used the camera's current matrix.
            // Prefer the matrix the camera holds after the depth render; jittered frames have
            // both matrices identical.
            projection = camera.projectionMatrix;
        }
        // three's Matrix4 is column-major; the UE side consumes row-vector matrices, i.e. the
        // transpose of the three matrix (`ueRowsFromThree`).
        const worldToViewRotation = ueRowsFromThree(
            sourceView.cameraWorldMatrixInverse
        ).removeTranslation();
        // UE's primary-view origin: the absolute camera world position. The flywave render
        // camera is relative-to-eye (position 0), so the host hands in the geo camera's
        // world position (`setPrimaryViewOrigin`); falling back to `camera.position` keeps
        // test hosts (which render absolute-frame cameras at the scene origin) unchanged.
        const primary = this.m_primaryViewOrigin;
        let viewOrigin: Vector = {
            X: primary?.X ?? camera.position.x,
            Y: primary?.Y ?? camera.position.y,
            Z: primary?.Z ?? camera.position.z
        };
        if (this.m_mutation === "metres-as-centimetres") {
            // The adapter multiplies by 100; pre-dividing cancels it, i.e. UE sees metres.
            viewOrigin = { X: viewOrigin.X * 0.01, Y: viewOrigin.Y * 0.01, Z: viewOrigin.Z * 0.01 };
        }
        return {
            viewOrigin,
            worldToViewRotation,
            viewToClip: ueRowsFromThree(projection),
            viewRectSize: [depthSource.width, depthSource.height],
            reversedDepthBuffer: sourceView.reversedDepthBuffer
        };
    }

    /**
     * Captures the caller's projection before the pipeline applies TAA jitter. The mutation suite
     * uses it to substitute a jitter-free view; production never calls this.
     */
    captureUnjitteredProjection(camera: Camera): void {
        this.m_cameraProjectionFallback = camera.projectionMatrix.clone();
    }
}

function negateVector(value: Vector): Vector {
    return { X: -value.X, Y: -value.Y, Z: -value.Z };
}

/**
 * Diagnostics: why {@link canSkipPageDepthRender} rejected this frame, or null when it
 * accepted. `matrix:<handle>` names the first level whose world-anchored composed matrix
 * moved; `sigDiff:<index>` names the first differing caster-signature slot (pairs are
 * (object id, geometry id, 16 matrix elements), so slot 2 is the first matrix element).
 */
function explainSkipMiss(
    levels: readonly IVirtualShadowMapPageDepthCacheLevel[],
    lightDirection: Vector,
    casterSignature: number[],
    state: IVirtualShadowMapPageDepthCacheState
): string | null {
    if (
        lightDirection.X !== state.lightDirection.X ||
        lightDirection.Y !== state.lightDirection.Y ||
        lightDirection.Z !== state.lightDirection.Z
    ) {
        return "light";
    }
    const previous = state.casterSignature;
    if (previous.length !== casterSignature.length) return `sigLen:${previous.length}`;
    for (let i = 0; i < casterSignature.length; ++i) {
        if (previous[i] !== casterSignature[i]) {
            return `sigDiff:${i}:prev=${previous[i]}:now=${casterSignature[i]}`;
        }
    }
    for (const level of levels) {
        const matrix = state.composedMatrices.get(level.handleId);
        const current = level.worldComposedMatrix;
        if (matrix === undefined) return `matrixUnknown:${level.handleId}`;
        if (matrix.length !== current.length) return `matrixLen:${level.handleId}`;
        for (let i = 0; i < current.length; ++i) {
            const difference = matrix[i] - current[i];
            if (i >= 12 ? Math.abs(difference) > VSM_WORLD_TRANSLATION_EPSILON : difference !== 0) {
                return `matrix:${level.handleId}:e${i}:prev=${matrix[i]}:now=${current[i]}`;
            }
        }
        if (
            !allocationCoveredByState(level.allocatedPages, state.allocations.get(level.handleId))
        ) {
            return `alloc:${level.handleId}`;
        }
    }
    return null;
}

/** Exact 16-element world-matrix compare (request-frame trust gate). */
function matrixElementsEqual(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
    for (let i = 0; i < 16; ++i) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/** The virtual canvas is 16384x16384 texels (UE VirtualMaxResolutionXY). */
const VSM_VIRTUAL_CANVAS_TEXELS = 16384;

/**
 * Projects one shadow caster sphere through the level's composed world->shadow-UV-clip matrix
 * into the level's virtual-canvas pixel rect + nearest device depth.
 *
 * Mechanism substitution (UE builds the rect from the OBB corners in the GPU culling kernel):
 * the flywave requests are generated on the CPU from the collected bounding sphere, sampled at
 * 14 points (6 axis extremes + 8 cube corners, all outside the sphere) for a conservative AABB,
 * expanded by one pixel.
 */
function projectSphereToVirtualPixels(
    composed: number[],
    sphere: { center: { x: number; y: number; z: number }; radius: number }
): [number, number, number, number, number] | null {
    const directions: Array<[number, number, number]> = [
        [1, 0, 0],
        [-1, 0, 0],
        [0, 1, 0],
        [0, -1, 0],
        [0, 0, 1],
        [0, 0, -1]
    ];
    const s = 1 / Math.sqrt(3);
    directions.push([s, s, s], [s, s, -s], [s, -s, s], [s, -s, -s]);
    directions.push([-s, s, s], [-s, s, -s], [-s, -s, s], [-s, -s, -s]);

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let nearest = -Infinity;
    for (const [dx, dy, dz] of directions) {
        const x = sphere.center.x + dx * sphere.radius;
        const y = sphere.center.y + dy * sphere.radius;
        const z = sphere.center.z + dz * sphere.radius;
        const clipX = composed[0] * x + composed[4] * y + composed[8] * z + composed[12];
        const clipY = composed[1] * x + composed[5] * y + composed[9] * z + composed[13];
        const clipZ = composed[2] * x + composed[6] * y + composed[10] * z + composed[14];
        const clipW = composed[3] * x + composed[7] * y + composed[11] * z + composed[15];
        if (!(clipW > 0)) return null; // behind the light origin: never cull
        const u = (clipX / clipW) * 0.5 + 0.5;
        const v = 0.5 - (clipY / clipW) * 0.5;
        const pixelX = u * VSM_VIRTUAL_CANVAS_TEXELS;
        const pixelY = v * VSM_VIRTUAL_CANVAS_TEXELS;
        const depth = clipZ / clipW;
        if (pixelX < minX) minX = pixelX;
        if (pixelY < minY) minY = pixelY;
        if (pixelX > maxX) maxX = pixelX;
        if (pixelY > maxY) maxY = pixelY;
        // Reversed-Z: larger depth = closer to the light. `nearestDepth` is the caster's
        // closest point to the light (`Rect.Depth = CullRectMax.z` in UE's GetScreenRect), so it
        // is the MAXIMUM over the samples; taking the minimum picked the farthest point and made
        // the occlusion test falsely report visible casters as occluded.
        if (depth > nearest) nearest = depth;
    }
    // Entirely outside the level's canvas: this level never draws the caster, no request.
    if (
        maxX < 0 ||
        maxY < 0 ||
        minX > VSM_VIRTUAL_CANVAS_TEXELS ||
        minY > VSM_VIRTUAL_CANVAS_TEXELS
    ) {
        return null;
    }
    // A caster whose bounds dwarf the level's canvas (an InstancedMesh union projected into a
    // fine clipmap level) puts every sample outside the light frustum, so the device depths
    // degenerate to <= 0. `nearest <= 0` would falsely occlude the caster against every page
    // whose pyramid holds a real depth (fx-shadow-stress: the whole instanced city reported
    // occluded on its finest nine levels); the request is meaningless at this level, so skip it
    // (the caster simply stays unculled there, which the projection already guarantees).
    if (!(nearest > 0)) return null;
    const clampIndex = (value: number): number =>
        Math.max(0, Math.min(VSM_VIRTUAL_CANVAS_TEXELS - 1, value));
    return [
        clampIndex(Math.floor(minX) - 1),
        clampIndex(Math.floor(minY) - 1),
        clampIndex(Math.ceil(maxX) + 1),
        clampIndex(Math.ceil(maxY) + 1),
        Math.fround(nearest)
    ];
}

/**
 * Builds the page depth pass's three column-vector `viewToClip` from the packed UE row-vector
 * `TranslatedWorldToShadowUVMatrix`: canvas UV `u,v` correspond to clip `x = 2u - 1`,
 * `y = 1 - 2v`, and `z`/`w` pass through (the canvas scale/bias z row is the identity).
 */
export function clipMatrixRowsFromShadowUv(uvMatrix: Matrix): ThreeMatrix4 {
    // UE's consumer: uv = mul(UVMatrix, float4(TranslatedWorld, 1)).xy — row-vector order, so
    // `uv_i = Σ_j v_j · M[j][i]`: the coefficients of one output component live in the UE
    // matrix's COLUMN i, and the translation is the ROW 3 (ScaleAndBias's +0.5/+0.5). The
    // three column-vector fold must therefore transpose — reading `rows[0][...]` (the UE x ROW)
    // as the x coefficient row silently dropped the +0.5 translation and mixed the y/z
    // coefficients into x/y: the clipmap centre projected to the canvas CORNER (uv (0,0)
    // instead of (0.5,0.5)), every geometry landed outside the allocated page bands and the
    // pool stayed empty (live black-shadow symptom; hand-built matrices without a translation
    // hid this by accident).
    const m = uvMatrix.M;
    const columnX = [
        Math.fround(2 * m[0][0]),
        Math.fround(2 * m[1][0]),
        Math.fround(2 * m[2][0]),
        Math.fround(2 * m[3][0] - 1)
    ]; // clip.x = 2*uv.x - 1
    const columnY = [
        Math.fround(-2 * m[0][1]),
        Math.fround(-2 * m[1][1]),
        Math.fround(-2 * m[2][1]),
        Math.fround(1 - 2 * m[3][1])
    ]; // clip.y = 1 - 2*uv.y
    const columnZ = [m[0][2], m[1][2], m[2][2], m[3][2]]; // depth channel verbatim
    const rowW = [0, 0, 0, 1]; // clip.w = 1: orthographic, no clipping perturbation
    const elements = new Array<number>(16).fill(0);
    for (let column = 0; column < 4; ++column) {
        elements[column * 4 + 0] = columnX[column];
        elements[column * 4 + 1] = columnY[column];
        elements[column * 4 + 2] = columnZ[column];
        elements[column * 4 + 3] = rowW[column];
    }
    return new ThreeMatrix4().fromArray(elements);
}

/**
 * three column-major `Matrix4` -> UE row-vector `Matrix`: `M[r][c] = A[c][r]`, which is
 * `elements[r * 4 + c]` in three's storage (index = column * 4 + row).
 */
function ueRowsFromThree(matrix: { readonly elements: ArrayLike<number> }): Matrix {
    const rows: number[][] = [];
    for (let row = 0; row < 4; ++row) {
        const values: number[] = [];
        for (let column = 0; column < 4; ++column) {
            values.push(matrix.elements[row * 4 + column]);
        }
        rows.push(values);
    }
    return new Matrix(rows);
}

/** Scratch for exact float64-bit hashing of the static-frame signature (no allocation). */
const STATIC_FRAME_HASH_BUFFER = new ArrayBuffer(8);
const STATIC_FRAME_HASH_FLOAT64 = new Float64Array(STATIC_FRAME_HASH_BUFFER);
const STATIC_FRAME_HASH_UINT32 = new Uint32Array(STATIC_FRAME_HASH_BUFFER);

function foldStaticHash(hash: number, word: number): number {
    return Math.imul(hash ^ word, 0x01000193) | 0;
}

function foldStaticNumber(hash: number, value: number): number {
    STATIC_FRAME_HASH_FLOAT64[0] = value;
    return foldStaticHash(
        foldStaticHash(hash, STATIC_FRAME_HASH_UINT32[0]),
        STATIC_FRAME_HASH_UINT32[1]
    );
}

function foldStaticInt(hash: number, value: number): number {
    return foldStaticHash(hash, value | 0);
}

interface IStaticFrameKey {
    a: number;
    b: number;
}

interface IMaterialStaticFields {
    id?: number;
    version?: number;
    visible?: boolean;
    depthWrite?: boolean;
    side?: number;
    alphaTest?: number;
    map?: { id: number } | null;
    alphaMap?: { id: number } | null;
    alphaTestNode?: unknown;
    positionNode?: unknown;
    vertexNode?: unknown;
}

/**
 * Applies one frame's clipmap panning transform to the CPU allocation mirror: the exact
 * cached-page branch of `UpdatePhysicalPageAddresses` (KEEP_PAGE flag, next id, signed
 * pageAddressOffset, page-address bounds test at mip 0). Pages whose cache entry is not kept
 * are dropped; physical pool indices stay unchanged because the pages keep their content.
 */
function advanceAllocationMapByNextData(
    source: ReadonlyMap<number, readonly VsmAllocatedPage[]>,
    nextData: IVirtualShadowMapArrayFrameData["nextData"]
): Map<number, VsmAllocatedPage[]> {
    const result = new Map<number, VsmAllocatedPage[]>();
    if (source.size === 0) return result;
    const pageDim = VSM_LEVEL0_DIM_PAGES_XY;
    for (const [handle, pages] of source) {
        const entry = nextData[handle] as
            | {
                  flags: number;
                  nextVirtualShadowMapId: number;
                  pageAddressOffset: readonly [number, number] | number[];
              }
            | undefined;
        if (entry === undefined || (entry.flags & VSM_NEXT_FLAG_KEEP_PAGE) === 0) continue;
        const nextHandle = entry.nextVirtualShadowMapId >>> 0;
        const offsetX = entry.pageAddressOffset[0] | 0;
        const offsetY = entry.pageAddressOffset[1] | 0;
        let list = result.get(nextHandle);
        if (list === undefined) {
            list = [];
            result.set(nextHandle, list);
        }
        for (const page of pages) {
            const x = page[0] + offsetX;
            const y = page[1] + offsetY;
            if (x < 0 || y < 0 || x >= pageDim || y >= pageDim) continue;
            list.push([x, y, page[2], page[3]]);
        }
        if (list.length === 0) result.delete(nextHandle);
    }
    return result;
}

/**
 * True when every allocated page in `current` was part of the `snapshot` the physical pool was
 * last rasterized with. Extra snapshot pages are harmless (the page table does not reference
 * them); only a new/moved allocation needs a fresh page-depth drawing.
 */
function allocationsCoveredBySnapshot(
    current: ReadonlyMap<number, readonly VsmAllocatedPage[]>,
    snapshot: ReadonlyMap<number, readonly VsmAllocatedPage[]>
): boolean {
    const keys = new Set<number>();
    const pack = (handle: number, page: VsmAllocatedPage): number =>
        (((handle * 128 + page[0]) * 128 + page[1]) * 1024 + page[2]) * 1024 + page[3];
    for (const [handle, pages] of snapshot) {
        for (const page of pages) keys.add(pack(handle, page));
    }
    for (const [handle, pages] of current) {
        for (const page of pages) {
            if (!keys.has(pack(handle, page))) return false;
        }
    }
    return true;
}

/**
 * Signature of every world-space input of one VSM frame update except the sub-pixel render
 * jitter and the receiver's dynamic-resolution scale: camera view + projection (projection
 * indices 8/9 are the view-offset jitter terms and are skipped), the fixed light direction,
 * and every visible mesh's world matrix, geometry and depth-relevant material state. Returns
 * null when the scene contains geometry whose vertex positions can animate (skinned meshes):
 * those frames must never reuse the previous depth/pool state.
 */
function computeStaticFrameKey(
    scene: Scene,
    camera: Camera,
    light: Vector
): IStaticFrameKey | null {
    let a = 0x811c9dc5 | 0;
    let b = 0x9e3779b9 | 0;
    const cameraInverse = camera.matrixWorldInverse.elements;
    for (let i = 0; i < 16; ++i) {
        a = foldStaticNumber(a, cameraInverse[i]);
        b = foldStaticNumber(b, cameraInverse[15 - i]);
    }
    const projection = camera.projectionMatrix.elements;
    // Sub-pixel FSR/TAA jitter writes a view offset onto the camera and calls
    // `updateProjectionMatrix()`. That moves projection[8]/[9] (the view-offset
    // translation) AND re-derives the frustum width/height with offsets added, which
    // perturbs the low mantissa bits of projection[0]/[5] even though the frustum is
    // unchanged. Hash those four slots out and fold the camera's un-jittered intrinsics
    // instead: fov/aspect/zoom/near/far (+ ortho frustum bounds) fully determine them and
    // stay exact across jitter phases.
    const projectionCamera = camera as Camera & {
        isPerspectiveCamera?: boolean;
        isOrthographicCamera?: boolean;
        fov?: number;
        aspect?: number;
        zoom?: number;
        near?: number;
        far?: number;
        filmGauge?: number;
        filmOffset?: number;
        left?: number;
        right?: number;
        top?: number;
        bottom?: number;
    };
    a = foldStaticInt(a, projectionCamera.isPerspectiveCamera === true ? 1 : 0);
    a = foldStaticInt(a, projectionCamera.isOrthographicCamera === true ? 1 : 0);
    a = foldStaticNumber(a, projectionCamera.fov ?? 0);
    a = foldStaticNumber(a, projectionCamera.aspect ?? 0);
    a = foldStaticNumber(a, projectionCamera.zoom ?? 1);
    a = foldStaticNumber(a, projectionCamera.near ?? 0);
    a = foldStaticNumber(a, projectionCamera.far ?? 0);
    a = foldStaticNumber(a, projectionCamera.filmGauge ?? 0);
    a = foldStaticNumber(a, projectionCamera.filmOffset ?? 0);
    if (projectionCamera.isOrthographicCamera === true) {
        a = foldStaticNumber(a, projectionCamera.left ?? 0);
        a = foldStaticNumber(a, projectionCamera.right ?? 0);
        a = foldStaticNumber(a, projectionCamera.top ?? 0);
        a = foldStaticNumber(a, projectionCamera.bottom ?? 0);
    }
    for (let i = 0; i < 16; ++i) {
        // 0/5 are the jitter-noisy frustum slots (covered by the intrinsics above);
        // 8/9 are the sub-pixel view-offset translation itself.
        if (i === 0 || i === 5 || i === 8 || i === 9) continue;
        a = foldStaticNumber(a, projection[i]);
    }
    for (let i = 15; i >= 0; --i) {
        if (i === 0 || i === 5 || i === 8 || i === 9) continue;
        b = foldStaticNumber(b, projection[i]);
    }
    a = foldStaticNumber(a, light.X);
    a = foldStaticNumber(a, light.Y);
    a = foldStaticNumber(a, light.Z);
    let meshCount = 0;
    let dynamic = false;
    scene.traverseVisible(object => {
        if (dynamic) return;
        const mesh = object as Mesh & {
            isSkinnedMesh?: boolean;
            isInstancedMesh?: boolean;
            count?: number;
            instanceMatrix?: { version?: number };
        };
        if (mesh.isMesh !== true) return;
        meshCount++;
        if (mesh.isSkinnedMesh === true) {
            dynamic = true;
            return;
        }
        const world = mesh.matrixWorld.elements;
        for (let i = 0; i < 16; ++i) {
            a = foldStaticNumber(a, world[i]);
            b = foldStaticNumber(b, world[15 - i]);
        }
        a = foldStaticInt(a, mesh.geometry ? mesh.geometry.id : -1);
        const material = mesh.material as
            | IMaterialStaticFields
            | IMaterialStaticFields[]
            | undefined;
        const foldMaterial = (entry: IMaterialStaticFields | undefined): void => {
            if (entry === undefined || entry === null) {
                a = foldStaticInt(a, -1);
                return;
            }
            a = foldStaticInt(a, entry.id ?? -1);
            a = foldStaticInt(a, entry.version ?? -1);
            a = foldStaticInt(a, entry.visible === false ? 1 : 0);
            a = foldStaticInt(a, entry.depthWrite === false ? 1 : 0);
            a = foldStaticInt(a, entry.side ?? 0);
            a = foldStaticInt(a, Math.round((entry.alphaTest ?? 0) * 1e6) | 0);
            a = foldStaticInt(a, entry.map ? entry.map.id : -1);
            a = foldStaticInt(a, entry.alphaMap ? entry.alphaMap.id : -1);
            // Node material hooks that change the derived depth material's vertex output.
            a = foldStaticInt(a, entry.alphaTestNode != null ? 1 : 0);
            a = foldStaticInt(a, entry.positionNode != null ? 1 : 0);
            a = foldStaticInt(a, entry.vertexNode != null ? 1 : 0);
        };
        if (Array.isArray(material)) {
            a = foldStaticInt(a, material.length);
            for (const entry of material) foldMaterial(entry);
        } else {
            foldMaterial(material);
        }
        if (mesh.isInstancedMesh === true) {
            a = foldStaticInt(a, mesh.count ?? -1);
            a = foldStaticInt(a, mesh.instanceMatrix?.version ?? -1);
        }
    });
    if (dynamic) return null;
    a = foldStaticInt(a, meshCount);
    return { a, b };
}
