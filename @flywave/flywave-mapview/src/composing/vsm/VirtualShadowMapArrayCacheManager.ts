/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Per-frame virtual shadow map page management orchestration, i.e. the orchestrator's counterpart
 * of `FVirtualShadowMapArrayCacheManager` plus the per-frame `FVirtualShadowMapArray` entry points
 * that drive it.
 *
 * UE sources (5.8.4) and the pass order this class implements:
 *
 *   ShadowSceneRenderer.cpp:802   UpdatePhysicalPageAddresses(VirtualShadowMapArray.cpp:2400-2488)
 *     -> `UpdatePhysicalPageAddresses` kernel
 *   ShadowSceneRenderer.cpp:866   BeginMarkVirtualShadowMapPages
 *     VirtualShadowMapArray.cpp:2516-3225 BeginMarkPages:
 *       :2738  clear PageRequestFlags            -> zero upload (see the design note below)
 *       :2786  clear DirtyPageFlags              -> Clear kernel (pending mark re-applied in submitHzb)
 *       :2796  InitPageRectBounds                -> `InitPageRectBounds` kernel
 *       :2943  clear PageTable / PageFlags       -> zero upload (see the design note below)
 *       :3023  MarkCoarsePages                   -> `MarkCoarsePages` kernel
 *       :3082  GeneratePageFlagsFromPixels       -> `GeneratePageFlagsFromPixels` kernel
 *   ShadowSceneRenderer.cpp:898   BuildPageAllocations(VirtualShadowMapArray.cpp:3227-3552):
 *       :3414  CreateAndClearIndirectDispatchArgs1D(init args)  -> explicit [0,1,1] upload
 *       :3244  UpdatePhysicalPages               -> `UpdatePhysicalPages` kernel
 *       :3330  PackAvailablePages                -> `PackAvailablePages` kernel
 *       :3348  AppendPhysicalPageList(EMPTY->AVAILABLE, copy + counts)
 *       :3352  AllocateNewPageMappings           -> per-page dispatcher bins
 *       :3386  GenerateHierarchicalPageFlags     -> `GenerateHierarchicalPageFlags` kernel
 *       :3466  PropagateMappedMips               -> per-page dispatcher bins
 *       :3434  SelectPagesToInitialize           -> `SelectPagesToInitializeCS` kernel
 *       :3455  InitializePhysicalPagesIndirectCS -> indirect dispatch from `initArgs`
 *       :3545  AppendPhysicalPageList(AVAILABLE->REQUESTED, copy + counts)
 *   ShadowSceneRenderer.cpp:780   RenderVirtualShadowMapsNanite:
 *       VirtualShadowMapArray.cpp:4385 UpdateHZB if `bUseHzbOcclusion`:
 *         :4839  AddClearIndirectDispatchArgs1DPass(hzb args, 2, 4) -> explicit upload
 *         :4855  SelectPagesForHZBAndUpdateDirtyFlagsCS             -> kernel
 *         (the two HZB build passes are phase 6; they are listed as deferred)
 *   ShadowSceneRenderer.cpp:794   PostRender(VirtualShadowMapArray.cpp:1934-1957):
 *       :1941  UpdateAndClearDirtyFlagsCS        -> `UpdateAndClearDirtyFlagsCS` kernel
 *
 * Design notes:
 *   - Every per-frame clear UE expresses as a separate RDG pass is a kernel here
 *     (`AddClearUAVPass` of the dirty flags and stats buffers, and the fresh
 *     `PhysicalPagesToInitialize` / `PhysicalPagesForHZB` allocations, which are modelled as zeroed
 *     persistent buffers). ClearPageTable / PageFlags / PageRequestFlags are cleared by kernels too.
 *   - DirtyPageFlags mark timing: UE clears at the start of the frame because its
 *     `VirtualShadowMapMarkPageDirty` runs later in that same frame, before UpdateHZB. In this
 *     port the page-depth render + CPU mark (`VirtualShadowMapView.markRenderedPagesDirty`) run
 *     AFTER updateFrame (in `view.renderFrame`), so the mark produced at the end of frame N is
 *     kept in the CPU mirror and consumed by `SelectPagesForHZB` at the start of frame N+1.
 *     Because frame-setup clears the GPU buffer (wiping any upload that happened before it), the
 *     orchestrator re-applies the pending mark with an explicit ranged `queue.writeBuffer` flush
 *     at the start of the hzb stage (see submitHzb); the clear therefore still resets the trailing
 *     deferred-invalidation budget counter (`maxPhysicalPages * 6`) at the UE position, and the
 *     mark survives to its consumer without relying on three's binding-refresh upload gate.
 *   - `r.Shadow.Virtual.UseReceiverMaskDirectional` is forced off by the array's CVar snapshot
 *     (see `VirtualShadowMapArray.ts`); `stats` slots 90/91 must stay 0 every frame.
 *   - Production configuration is stats-off: `UpdatePhysicalPages` then binds 8 storage buffers,
 *     the WebGPU baseline. `generateStats: true` (9 bindings) exists for the differential tests.
 *   - `serial: true` submits the single-threaded kernel variants for the order-sensitive passes
 *     (UpdatePhysicalPageAddresses, UpdatePhysicalPages, GenerateHierarchicalPageFlags,
 *     SelectPagesToInitialize, SelectPagesForHZB, UpdateAndClearDirtyFlags) and the per-id serial
 *     variants of the per-page passes. PackAvailablePages / AppendPhysicalPageLists /
 *     InitializePhysicalPages stay on their UE dispatch in both modes: their outputs are
 *     independent of thread order (disjoint writes and a deterministic prefix sum).
 */

import { Fn, globalId } from "three/tsl";
import type { Texture } from "three/webgpu";
import { StorageBufferAttribute } from "three/webgpu";

import { flushStorageAttribute, type VirtualShadowMapGpuBuffers } from "./gpu/VirtualShadowMapGpuBuffers";
import {
    type IVirtualShadowMapGpuIndirectKernel,
    type IVirtualShadowMapGpuKernel,
    createGenerateHierarchicalPageFlagsKernels,
    createInitializePhysicalPagesKernels,
    createPropagateMappedMipsKernels,
    createSelectPagesForHZBAndUpdateDirtyFlagsKernels,
    createSelectPagesToInitializeKernels,
    createUpdateAndClearDirtyFlagsKernels
} from "./gpu/VirtualShadowMapPageFlagKernels";
import {
    type IAllocateNewPageMappingsKernels,
    type IPackAvailablePagesKernels,
    type IUpdatePhysicalPageAddressesKernels,
    type IUpdatePhysicalPagesKernels,
    createAllocateNewPageMappingsKernels,
    createPackAvailablePagesKernels,
    createUpdatePhysicalPageAddressesKernels,
    createUpdatePhysicalPagesKernels,
    VSM_PACK_AVAILABLE_PAGES_NUM_THREADS
} from "./gpu/VirtualShadowMapPageListKernels";
import {
    type IAppendPhysicalPageListsKernels,
    type IInitPageRectBoundsKernels,
    createAppendPhysicalPageListsKernels,
    createInitPageRectBoundsKernels,
    getAppendPhysicalPageListsDispatch
} from "./gpu/VirtualShadowMapPageManagementKernels";
import {
    type IGeneratePageFlagsFromPixelsKernels,
    type IMarkCoarsePagesKernels,
    type IVirtualShadowMapPageMarkingKernelUniforms,
    type IVirtualShadowMapPageMarkingViewData,
    createGeneratePageFlagsFromPixelsKernels,
    createMarkCoarsePagesKernels,
    createVirtualShadowMapPageMarkingDepthTextureInput,
    createVirtualShadowMapPageMarkingKernelUniforms
} from "./gpu/VirtualShadowMapPageMarkingKernels";
import { type TslNode, If, storageOf, uint, uniform } from "./gpu/VirtualShadowMapTslInterop";
import {
    type IVirtualShadowMapArrayFrameData,
    type IVirtualShadowMapArrayFrameInput,
    type IVirtualShadowMapFrameLight,
    type VirtualShadowMapArray
} from "./VirtualShadowMapArray";
import { VSM_MAX_MIP_LEVELS } from "./VirtualShadowMapDefinitions";

/** The minimum WebGPU renderer surface the orchestrator uses (`renderer.compute`). */
export interface IVirtualShadowMapComputeRenderer {
    compute(computeNode: unknown, dispatch: unknown): void;
}

/**
 * Depth hand-off consumed by the page-marking pass. Structurally a subset of T2a's
 * `IVsmDepthSource`; the orchestrator only reads these members (no runtime dependency on the
 * T2a implementation).
 */
export interface IVirtualShadowMapFrameDepthSource {
    readonly texture: Texture | null;
    readonly width: number;
    readonly height: number;
    readonly frameId: number;
    readonly isCurrentFrame: boolean;
    readonly valid: boolean;
}

/**
 * Deliberate deviations used by the mutation suite (`test/vsm-gpu/VirtualShadowMapGpuFrameTest.ts`).
 * They exist only to prove the differential test catches them; production callers must not set
 * this option. Each value corresponds to one row of the report's mutation table.
 */
export type VirtualShadowMapFrameMutation =
    | "none"
    /** Runs PackAvailablePages before UpdatePhysicalPages. */
    | "swapUpdatePagesAndPack"
    /** Skips the InitPageRectBounds pass. */
    | "skipInitPageRectBounds"
    /** Skips the per-frame dirty-page-flags zero upload. */
    | "skipDirtyPageFlagsClear"
    /** Skips the per-frame init/hzb indirect-args uploads. */
    | "skipIndirectArgsClear"
    /** Skips MarkCoarsePages. */
    | "skipMarkCoarsePages"
    /** Skips PropagateMappedMips. */
    | "skipPropagateMappedMips"
    /** Skips GenerateHierarchicalPageFlags. */
    | "skipHierarchicalPageFlags"
    /** Reverses the per-page id order on the GPU side only (detectable in serial mode). */
    | "scrambleVirtualShadowMapIds";

/** Test-only hooks placed at the UE call sites that border deferred phases. */
export interface IVirtualShadowMapFrameHooks {
    /** Runs after the page-marking passes (the shadow render would follow). */
    afterPageMarking?: (frameIndex: number) => void;
    /** Runs immediately before UpdateHZB (the page depth render writes the dirty flags here). */
    beforeUpdateHZB?: (frameIndex: number) => void;
}

/** Options of {@link VirtualShadowMapArrayCacheManager}. */
export interface IVirtualShadowMapCacheManagerOptions {
    /** `VSM_GENERATE_STATS` for the kernels that support it (off = production). */
    generateStats?: boolean;
    /** Use the subgroup wave path where available (default true). */
    useSubgroups?: boolean;
    /** Submit the single-threaded variants (differential evidence; default false). */
    serial?: boolean;
    /** Mutation-suite deviation; production must leave it `"none"`. */
    mutation?: VirtualShadowMapFrameMutation;
    hooks?: IVirtualShadowMapFrameHooks;
    /**
     * Called after every submitted pass. The cost suite uses it to pair each submission with a
     * `queue.onSubmittedWorkDone()` promise (the only GPU completion clock WebGPU exposes here).
     */
    onPassSubmitted?: (record: IVirtualShadowMapFramePassRecord) => void;
    /**
     * Flywave-only: called after this frame's clipmap/projection data is built and uploaded, before
     * any allocation-chain compute pass is submitted. The band renderer uses it to advance its
     * CPU allocation mirror and upload the ready-page set that {@link beforePropagateMappedMips}
     * gates the physical page table with.
     */
    onFrameBuilt?: (frame: IVirtualShadowMapArrayFrameData) => void;
    /**
     * Flywave-only: runs after page allocation and before `PropagateMappedMips`, so a page-table
     * primary entry whose physical page was not rasterized by the CPU band renderer this frame
     * can be cleared and replaced by the engine's own coarser-level fallback propagation.
     */
    beforePropagateMappedMips?: (renderer: IVirtualShadowMapComputeRenderer) => void;
}

/** Cost-report stage of a pass. */
export type VirtualShadowMapFrameStage =
    | "frame-setup"
    | "page-marking"
    | "allocation-chain"
    | "hzb"
    | "post-render";

/** One submitted pass (timing is wall-clock on the submitting thread). */
export interface IVirtualShadowMapFramePassRecord {
    name: string;
    stage: VirtualShadowMapFrameStage;
    cpuMs: number;
    /** True for a `dispatchIndirect`-style submission. */
    indirect: boolean;
}

/** Everything one {@link VirtualShadowMapArrayCacheManager.updateFrame} did. */
export interface IVirtualShadowMapFrameSubmission {
    frameIndex: number;
    /** Null when the frame was skipped because the depth source is invalid (see updateFrame). */
    frame: IVirtualShadowMapArrayFrameData | null;
    passes: IVirtualShadowMapFramePassRecord[];
    deferred: string[];
    cacheDataAvailable: boolean;
    /** Non-null when the frame did nothing; the page management state is untouched. */
    skipped?: string;
}

/** A named kernel for WGSL / binding-count evidence. */
export interface IVirtualShadowMapNamedKernel {
    name: string;
    kernel: TslNode;
}

/**
 * The previous frame's GPU outputs that UE ping-pongs in `CacheManager->GetPrevBuffers()`
 * (`PrevPageRequestFlags`, `PrevPhysicalPageLists`). WebGPU has no synchronous buffer copy in the
 * three storage-buffer model, so the caller feeds back its previous readback (platform-forced
 * adaptation; the data is the GPU's own output, not a CPU re-simulation).
 */
export interface IVirtualShadowMapPreviousFrameBuffers {
    pageRequestFlags: Uint32Array;
    pageLists: Int32Array;
}

/** Thread group size of the whole-buffer clear / copy kernels (`VSM_DEFAULT_CS_GROUP_X`). */
const VSM_CLEAR_GROUP_SIZE = 256;

/**
 * Upper bound on retained frame submissions (`submissions` diagnostics history). Each submission
 * pins its frame payload — the per-slot packed projection buffers, NextData arrays and per-pass
 * records — so keeping every frame since startup leaked ~15 KB per frame (measured 2026-12-15:
 * ~0.4 MB/s retained JS heap growth, +95 MB in 4 minutes of static rendering and climbing GC
 * pressure). Only the recent window is useful to diagnostics; older entries are dropped here so
 * their payloads can be collected.
 */
const VSM_SUBMISSION_HISTORY_LIMIT = 16;

/** `FMath::DivideAndRoundUp` for the clear / copy dispatch sizes. */
function divideAndRoundUp64(value: number, divisor: number): number {
    return Math.ceil(value / divisor);
}

/** One stage of {@link VirtualShadowMapArrayCacheManager.beginStagedFrame}. */
export interface IVirtualShadowMapStagedFrame {
    /** Stages in submission order. */
    readonly stages: readonly VirtualShadowMapFrameStage[];
    /** Submits one stage (in order; each exactly once). */
    submit(stage: VirtualShadowMapFrameStage): void;
    /** The frame record; valid once every stage has been submitted. */
    submission(): IVirtualShadowMapFrameSubmission;
}

/** The extra `DirectionalLightIds` storage the marking kernel reads. */
interface IDirectionalLightIdBuffer {
    view: TslNode;
    attribute: StorageBufferAttribute;
}

/**
 * Page-management orchestrator for one virtual shadow map array. It owns no GPU resources beyond
 * the array's persistent buffers and the extra directional-light-id buffer the marking kernel reads.
 */
export class VirtualShadowMapArrayCacheManager {
    readonly array: VirtualShadowMapArray;
    readonly options: IVirtualShadowMapCacheManagerOptions;

    private readonly m_submissions: IVirtualShadowMapFrameSubmission[] = [];

    /** Per-frame staged context (`beginStagedFrame` .. last `submit`). */
    private m_run: {
        renderer: IVirtualShadowMapComputeRenderer;
        passes: IVirtualShadowMapFramePassRecord[];
        deferred: string[];
    } | null = null;

    /** Whole-buffer zero kernels, one per cleared buffer (UE `AddClearUAVPass` / ClearPageTable). */
    private readonly m_clearKernels = new Map<string, IVirtualShadowMapGpuKernel>();
    /** Whole-buffer copy kernels, one per ping-pong pair (UE's PrevBuffers extraction). */
    private readonly m_copyKernels = new Map<string, IVirtualShadowMapGpuKernel>();
    /** Small per-frame uploads kept as instance arrays (no per-frame allocation). */
    private readonly m_initArgsZero = new Uint32Array([0, 1, 1]);
    private readonly m_hzbArgsZero = new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0]);

    // Kernels that do not depend on the view size / light count are built once.
    private readonly m_initPageRectBounds: IInitPageRectBoundsKernels;
    private readonly m_updateAddressNoCache: IUpdatePhysicalPageAddressesKernels;
    private readonly m_updateAddressCache: IUpdatePhysicalPageAddressesKernels;
    private readonly m_updatePagesNoCache: IUpdatePhysicalPagesKernels;
    private readonly m_updatePagesCache: IUpdatePhysicalPagesKernels;
    private readonly m_pack: IPackAvailablePagesKernels;
    private readonly m_append: IAppendPhysicalPageListsKernels;
    private readonly m_allocate: IAllocateNewPageMappingsKernels;
    private readonly m_generateFlags: ReturnType<typeof createGenerateHierarchicalPageFlagsKernels>;
    private readonly m_propagate: ReturnType<typeof createPropagateMappedMipsKernels>;
    private readonly m_selectPagesToInitialize: ReturnType<
        typeof createSelectPagesToInitializeKernels
    >;

    private readonly m_initializePages: ReturnType<typeof createInitializePhysicalPagesKernels>;
    private readonly m_selectPagesForHZB: ReturnType<
        typeof createSelectPagesForHZBAndUpdateDirtyFlagsKernels
    >;
    /** `FVirtualShadowMapArrayCache::bHZBContentsValid`: false until the first HZB build ran. */
    private m_hzbContentsValid = false;

    /**
     * Marks the HZB content pyramid stale: the next SelectPagesForHZB runs with
     * `forceFullHZBUpdate` so every allocated page is rebuilt. Called when the view skips
     * the pyramid build while the orchestrator's dirty-flag selection still consumed its
     * inputs (e.g. single-caster frames where occlusion culling cannot pay off).
     */
    invalidateHZBContents(): void {
        this.m_hzbContentsValid = false;
    }

    private readonly m_updateAndClearDirtyFlags: ReturnType<
        typeof createUpdateAndClearDirtyFlagsKernels
    >;

    // Marking kernels depend on the view size and the directional-light count; cached by key.
    private m_markingUniforms: IVirtualShadowMapPageMarkingKernelUniforms | null = null;
    private m_markingKey = "";
    private m_markCoarsePages: IMarkCoarsePagesKernels | null = null;
    private m_generatePageFlags: IGeneratePageFlagsFromPixelsKernels | null = null;
    private m_directionalLightIds: IDirectionalLightIdBuffer | null = null;

    constructor(array: VirtualShadowMapArray, options: IVirtualShadowMapCacheManagerOptions = {}) {
        this.array = array;
        this.options = options;
        const uniforms = array.uniforms;
        const buffers = array.buffers;
        const generateStats = options.generateStats === true;
        const useSubgroups = options.useSubgroups !== false;

        this.m_initPageRectBounds = createInitPageRectBoundsKernels(
            buffers,
            uniforms,
            (array.numFullShadowMaps + array.numSinglePageShadowMaps) * VSM_MAX_MIP_LEVELS
        );
        this.m_updateAddressNoCache = createUpdatePhysicalPageAddressesKernels(buffers, uniforms, {
            hasCacheData: false
        });
        this.m_updateAddressCache = createUpdatePhysicalPageAddressesKernels(buffers, uniforms, {
            hasCacheData: true
        });
        this.m_updatePagesNoCache = createUpdatePhysicalPagesKernels(buffers, uniforms, {
            hasCacheData: false,
            generateStats,
            useSubgroups
        });
        this.m_updatePagesCache = createUpdatePhysicalPagesKernels(buffers, uniforms, {
            hasCacheData: true,
            generateStats,
            useSubgroups
        });
        this.m_pack = createPackAvailablePagesKernels(buffers, uniforms, {
            numThreadsPerGroup: VSM_PACK_AVAILABLE_PAGES_NUM_THREADS
        });
        this.m_append = createAppendPhysicalPageListsKernels(buffers, uniforms);
        this.m_allocate = createAllocateNewPageMappingsKernels(buffers, uniforms, {
            useThreadPerId: false,
            generateStats
        });
        this.m_generateFlags = createGenerateHierarchicalPageFlagsKernels(buffers, uniforms);
        this.m_propagate = createPropagateMappedMipsKernels(buffers, uniforms, {
            useThreadPerId: false
        });
        this.m_selectPagesToInitialize = createSelectPagesToInitializeKernels(buffers, uniforms, {
            generateStats,
            useSubgroups
        });
        this.m_initializePages = createInitializePhysicalPagesKernels(buffers, uniforms);
        this.m_selectPagesForHZB = createSelectPagesForHZBAndUpdateDirtyFlagsKernels(
            buffers,
            uniforms,
            { generateStats, useSubgroups }
        );
        this.m_updateAndClearDirtyFlags = createUpdateAndClearDirtyFlagsKernels(buffers, uniforms);
        this.m_selectPagesForHZB.staticHZBArrayIndex.value = array.config.staticHZBArrayIndex;
        this.m_selectPagesForHZB.forceFullHZBUpdate.value = array.config.forceFullHZBUpdate ? 1 : 0;
        this.m_selectPagesToInitialize.useClearedFlags.value = array.config.useClearedFlags ? 1 : 0;
    }

    /** Every kernel variant the orchestrator can submit (binding-count / WGSL evidence). */
    describeKernels(): IVirtualShadowMapNamedKernel[] {
        const kernels: IVirtualShadowMapNamedKernel[] = [
            { name: "InitPageRectBounds", kernel: this.m_initPageRectBounds.normal.kernel },
            {
                name: "UpdatePhysicalPageAddresses(no cache)",
                kernel: this.m_updateAddressNoCache.normal.kernel
            },
            {
                name: "UpdatePhysicalPageAddresses(cache)",
                kernel: this.m_updateAddressCache.normal.kernel
            },
            {
                name: "UpdatePhysicalPages(no cache)",
                kernel: this.m_updatePagesNoCache.normal.kernel
            },
            { name: "UpdatePhysicalPages(cache)", kernel: this.m_updatePagesCache.normal.kernel },
            { name: "PackAvailablePages", kernel: this.m_pack.normal.kernel },
            { name: "AppendPhysicalPageLists", kernel: this.m_append.normal.kernel },
            { name: "AllocateNewPageMappings", kernel: this.m_allocate.normal.kernel },
            { name: "GenerateHierarchicalPageFlags", kernel: this.m_generateFlags.normal.kernel },
            { name: "PropagateMappedMips", kernel: this.m_propagate.normal.kernel },
            {
                name: "SelectPagesToInitialize",
                kernel: this.m_selectPagesToInitialize.normal.kernel
            },
            {
                name: "InitializePhysicalPagesIndirect",
                kernel: this.m_initializePages.normal.kernel
            },
            { name: "SelectPagesForHZB", kernel: this.m_selectPagesForHZB.normal.kernel },
            {
                name: "UpdateAndClearDirtyFlags",
                kernel: this.m_updateAndClearDirtyFlags.normal.kernel
            }
        ];
        if (this.m_generatePageFlags !== null) {
            kernels.push({
                name: "GeneratePageFlagsFromPixels",
                kernel: this.m_generatePageFlags.normal.kernel
            });
        }
        if (this.m_markCoarsePages !== null) {
            kernels.push({ name: "MarkCoarsePages", kernel: this.m_markCoarsePages.normal.kernel });
        }
        return kernels;
    }

    /** Submissions of the frames this manager ran (bounded recent window; cost reporting). */
    get submissions(): readonly IVirtualShadowMapFrameSubmission[] {
        return this.m_submissions;
    }

    /** Appends a submission to the bounded diagnostics window (see history limit). */
    private retainSubmission(submission: IVirtualShadowMapFrameSubmission): void {
        this.m_submissions.push(submission);
        if (this.m_submissions.length > VSM_SUBMISSION_HISTORY_LIMIT) {
            this.m_submissions.splice(
                0,
                this.m_submissions.length - VSM_SUBMISSION_HISTORY_LIMIT
            );
        }
    }

    /**
     * The frame entry point required by the task:
     *   `updateFrame(renderer, depthSource, camera, lights, frameIndex)`.
     *
     * Submits every pass synchronously (WebGPU work runs asynchronously; the caller observes
     * completion with `device.queue.onSubmittedWorkDone()` and reads the buffers back).
     */
    updateFrame(
        renderer: IVirtualShadowMapComputeRenderer,
        depthSource: IVirtualShadowMapFrameDepthSource,
        camera: IVirtualShadowMapArrayFrameInput["view"],
        lights: readonly IVirtualShadowMapFrameLight[],
        frameIndex: number,
        previousFrame?: IVirtualShadowMapPreviousFrameBuffers
    ): IVirtualShadowMapFrameSubmission {
        const staged = this.beginStagedFrame(
            renderer,
            depthSource,
            camera,
            lights,
            frameIndex,
            previousFrame
        );
        for (const stage of staged.stages) staged.submit(stage);
        return staged.submission();
    }

    /**
     * Begins one frame without submitting: the per-stage `submit` closures let a caller drain the
     * queue between stages (the cost suite measures each stage as a paired
     * submit -> `queue.onSubmittedWorkDone` delta). {@link updateFrame} is begin + all stages.
     */
    beginStagedFrame(
        renderer: IVirtualShadowMapComputeRenderer,
        depthSource: IVirtualShadowMapFrameDepthSource,
        camera: IVirtualShadowMapArrayFrameInput["view"],
        lights: readonly IVirtualShadowMapFrameLight[],
        frameIndex: number,
        previousFrame?: IVirtualShadowMapPreviousFrameBuffers
    ): IVirtualShadowMapStagedFrame {
        const array = this.array;
        const buffers = array.buffers;
        const mutation = this.options.mutation ?? "none";
        const passes: IVirtualShadowMapFramePassRecord[] = [];
        const deferred: string[] = [];
        let stage: VirtualShadowMapFrameStage = "frame-setup";
        const run = (
            name: string,
            kernel: { kernel: TslNode; dispatch: [number, number, number]; serial?: boolean }
        ) => {
            const start = performance.now();
            if (!kernel.dispatch.some(value => value === 0)) {
                renderer.compute(kernel.kernel, kernel.dispatch);
            }
            passes.push({ name, stage, cpuMs: performance.now() - start, indirect: false });
            this.options.onPassSubmitted?.(passes[passes.length - 1]);
        };
        const runIndirect = (
            name: string,
            kernel: IVirtualShadowMapGpuIndirectKernel,
            argsAttribute: unknown
        ) => {
            const start = performance.now();
            renderer.compute(kernel.kernel, argsAttribute);
            passes.push({ name, stage, cpuMs: performance.now() - start, indirect: true });
            this.options.onPassSubmitted?.(passes[passes.length - 1]);
        };

        // flywave-only boundary case (UE always has scene depth in its deferred pipeline): when the
        // T2a depth hand-off is not usable (`valid == false`: first frame, pipeline rebuild,
        // dropped callback, failed pre-pass) or has no texture, the whole VSM frame is frozen:
        // no clears, no marking, no allocation, no cache-entry advance. A half-cleared state would
        // destroy the previous frame's page table, so skipping before any buffer write is the only
        // sound choice.
        //
        // CONTRACT (ruling): `isCurrentFrame == false` with `valid == true` is the T2a "previous"
        // debug tier, published together with the view snapshot that produced it
        // (VsmDepthSource.ts:52-82). It is usable for marking and is not skipped; production only
        // ever requests the "prepass" tier.
        if (!depthSource.valid || depthSource.texture === null) {
            const skipped: IVirtualShadowMapFrameSubmission = {
                frameIndex,
                frame: null,
                passes,
                deferred: [
                    "Depth source invalid or not current frame: page marking and allocation skipped"
                ],
                cacheDataAvailable: array.isCacheDataAvailable(),
                skipped: "depth-source-invalid"
            };
            this.retainSubmission(skipped);
            return {
                stages: [],
                submit: () => {},
                submission: () => skipped
            };
        }

        // ---- FVirtualShadowMapArray update (clipmaps, ProjectionData, ids, NextData) ----------
        const frame = array.buildFrame({
            sceneFrameNumber: frameIndex,
            view: camera,
            lights,
            dependentView: { SceneRendererPrimaryViewId: 0, PersistentViewIdIndex: 0, ViewKey: 0 }
        });
        array.uploadFrame(frame, renderer);
        this.options.onFrameBuilt?.(frame);

        const runContext = {
            renderer,
            depthSource,
            frame,
            frameIndex,
            mutation,
            passes,
            deferred,
            previousFrame
        };
        this.m_run = runContext;

        const submitFrameSetup = () => {
            stage = "frame-setup";
            if (runContext.previousFrame !== undefined) {
                // Test path: the caller feeds the previous frame's own GPU readback back in
                // (UE's CacheManager->GetPrevBuffers() ping-pong).
                buffers.seed(
                    "prevPageRequestFlags",
                    runContext.previousFrame.pageRequestFlags,
                    0,
                    renderer
                );
                buffers.seed("prevPageLists", runContext.previousFrame.pageLists, 0, renderer);
            } else {
                // Production path: GPU-side copy of the buffers that UE ping-pongs. At this point
                // they still hold the previous frame's outputs (same queue ordering), so no CPU
                // readback is needed.
                this.submitCopyKernel(renderer, "prevPageRequestFlags", "pageRequestFlags");
                this.submitCopyKernel(renderer, "prevPageLists", "pageLists");
            }

            // ShadowSceneRenderer.cpp:797-803 via ShadowSetup.cpp:6881 (before
            // BeginMarkVirtualShadowMapPages, DeferredShadingRenderer.cpp:3274):
            const cacheDataAvailable = runContext.frame.cacheDataAvailable;
            const updateAddress = cacheDataAvailable
                ? this.m_updateAddressCache
                : this.m_updateAddressNoCache;
            updateAddress.nextVirtualShadowMapDataCount.value = runContext.frame.nextData.length;
            run(
                "UpdatePhysicalPageAddresses",
                this.options.serial === true ? updateAddress.serial : updateAddress.normal
            );

            // ---- BeginMarkPages clears (see the class comment) --------------------------------
            this.submitClearKernel(renderer, "pageTable");
            this.submitClearKernel(renderer, "pageFlags");
            this.submitClearKernel(renderer, "pageRequestFlags");
            this.submitClearKernel(renderer, "stats");
            // UE clears DirtyPageFlags here (VirtualShadowMapArray.cpp:2786-2789) and its
            // MarkPageDirty runs later in the same frame. This port's mark is produced by the
            // view at the end of the previous frame and kept in the CPU mirror; the orchestrator
            // uploads it back right before SelectPagesForHZB (see submitHzb), so the clear still
            // wipes the trailing deferred-invalidation budget counter (and any stale junk) at
            // the UE position without losing the pending mark.
            if (mutation !== "skipDirtyPageFlagsClear") {
                this.submitClearKernel(renderer, "dirtyPageFlags");
            }
            if (mutation !== "skipIndirectArgsClear") {
                // CreateAndClearIndirectDispatchArgs1D (VirtualShadowMapArray.cpp:3414):
                // FIntVector3(0,1,1) in the leading dispatch args, stride sizeof(args)/4.
                // NOTE: UE's 1D args are a full FRHIDispatchIndirectParameters (4 words); this port
                // keeps 3 words because it has exactly one indirect dispatch and never reads the
                // trailing word (layout note, VirtualShadowMapGpuLayout.ts).
                buffers.seed("initArgs", this.m_initArgsZero, 0, renderer);
                // AddClearIndirectDispatchArgs1DPass(..., 2u, 4u) (VirtualShadowMapArray.cpp:4839):
                // two 1D args, each (0,1,1) with a zero fourth word.
                buffers.seed("hzbArgs", this.m_hzbArgsZero, 0, renderer);
            }
            // Fresh PhysicalPagesToInitialize / PhysicalPagesForHZB allocations each frame.
            this.submitClearKernel(renderer, "pagesToInit");
            this.submitClearKernel(renderer, "pagesForHZB");

            if (mutation !== "skipInitPageRectBounds") {
                run(
                    "InitPageRectBounds",
                    this.options.serial === true
                        ? this.m_initPageRectBounds.serial
                        : this.m_initPageRectBounds.normal
                );
            }
        };

        const submitPageMarking = () => {
            stage = "page-marking";
            const marking = this.ensureMarkingKernels(
                runContext.frame,
                runContext.depthSource,
                renderer
            );
            if (mutation !== "skipMarkCoarsePages") {
                run("MarkCoarsePages", marking.markCoarsePages.normal);
            }
            if (marking.generatePageFlags !== null) {
                run("GeneratePageFlagsFromPixels", marking.generatePageFlags.normal);
            } else {
                deferred.push("GeneratePageFlagsFromPixels skipped: depth source is not valid");
            }
            this.options.hooks?.afterPageMarking?.(runContext.frameIndex);
        };

        const submitAllocationChain = () => {
            stage = "allocation-chain";
            const serial = this.options.serial === true;
            const frame = runContext.frame;
            const cacheDataAvailable = frame.cacheDataAvailable;
            const updatePages = cacheDataAvailable
                ? this.m_updatePagesCache
                : this.m_updatePagesNoCache;
            updatePages.sceneFrameNumber.value = frame.sceneFrameNumber;
            updatePages.maxPageAgeSinceLastRequest.value = array.config.maxPageAgeSinceLastRequest;
            updatePages.bDynamicPageInvalidation.value = 1;
            updatePages.bAllocateViaLRU.value = array.config.cacheAllocateViaLRU ? 1 : 0;
            updatePages.deferredInvalidationBudget.value = array.config.deferredInvalidationBudget;

            if (mutation === "swapUpdatePagesAndPack") {
                run("PackAvailablePages(early)", this.m_pack.normal);
            }
            run("UpdatePhysicalPages", serial ? updatePages.serial : updatePages.normal);
            if (mutation !== "swapUpdatePagesAndPack") {
                run("PackAvailablePages", this.m_pack.normal);
            }

            this.appendLists(true, run);

            const perPageIds = this.orderedPerPageIds(frame, mutation);
            this.runPerPagePasses(
                perPageIds,
                frame,
                serial,
                "AllocateNewPageMappings",
                this.m_allocate,
                () => {
                    this.m_allocate.sceneFrameNumber.value = frame.sceneFrameNumber;
                },
                run
            );

            if (mutation !== "skipHierarchicalPageFlags") {
                run(
                    "GenerateHierarchicalPageFlags",
                    serial ? this.m_generateFlags.serial : this.m_generateFlags.normal
                );
            }

            if (array.numFullShadowMaps > 0 && mutation !== "skipPropagateMappedMips") {
                this.options.beforePropagateMappedMips?.(renderer);
                this.runPerPagePasses(
                    perPageIds,
                    frame,
                    serial,
                    "PropagateMappedMips",
                    this.m_propagate,
                    () => {},
                    run
                );
            }

            run(
                "SelectPagesToInitialize",
                serial
                    ? this.m_selectPagesToInitialize.serial
                    : this.m_selectPagesToInitialize.normal
            );
            // InitializePhysicalPagesIndirectCS is always dispatched indirectly from `initArgs`,
            // like UE (VirtualShadowMapArray.cpp:3455-3470). A zero group count is a no-op.
            runIndirect(
                "InitializePhysicalPagesIndirect",
                this.m_initializePages.normal,
                buffers.attribute("initArgs")
            );

            this.appendLists(false, run);
        };

        const submitHzb = () => {
            // Re-apply the view's pending dirty mark (VirtualShadowMapView.markRenderedPagesDirty):
            // frame-setup's Clear(dirtyPageFlags) zeroed the GPU buffer, so the CPU mirror ranges
            // are written right before the dirty-flag consumer. This runs even when
            // SelectPagesForHZB is skipped, so the post-render UpdateAndClearDirtyFlags still sees
            // the mark. queue.writeBuffer is ordered before the compute submissions that follow.
            if (array.pendingDirtyFlagsUpload !== null) {
                buffers.flush(renderer, "dirtyPageFlags", array.pendingDirtyFlagsUpload);
                array.pendingDirtyFlagsUpload = null;
            }
            if (!array.config.useHzbOcclusion) {
                deferred.push("UpdateHZB skipped: bUseHzbOcclusion == false");
                return;
            }
            stage = "hzb";
            this.options.hooks?.beforeUpdateHZB?.(runContext.frameIndex);
            // `bForceFullHZBUpdate = !Cache.bHZBContentsValid`
            // (VirtualShadowMapArray.cpp:4844-4861): the FIRST update after a cache comes into
            // existence must build the pyramid for every allocated page regardless of the dirty
            // flags (a fresh cache has none set; without this the selection stays empty forever
            // and the pyramid reads all-far — the occlusion cull then declares everything
            // occluded). Afterwards the dirty-flag chain drives incremental rebuilds.
            this.m_selectPagesForHZB.forceFullHZBUpdate.value =
                !this.m_hzbContentsValid || array.config.forceFullHZBUpdate ? 1 : 0;
            run(
                "SelectPagesForHZB",
                this.options.serial === true
                    ? this.m_selectPagesForHZB.serial
                    : this.m_selectPagesForHZB.normal
            );
            this.m_hzbContentsValid = true;
            deferred.push(
                "BuildHZBPerPage / BuildHZBPerPageTop (VirtualShadowMapArray.cpp:4871-4936): phase 6"
            );
        };

        const submitPostRender = () => {
            stage = "post-render";
            run(
                "UpdateAndClearDirtyFlags",
                this.options.serial === true
                    ? this.m_updateAndClearDirtyFlags.serial
                    : this.m_updateAndClearDirtyFlags.normal
            );
            array.markFrameRendered();
            const submission: IVirtualShadowMapFrameSubmission = {
                frameIndex,
                frame: runContext.frame,
                passes,
                deferred,
                cacheDataAvailable: runContext.frame.cacheDataAvailable
            };
            this.retainSubmission(submission);
            this.m_run = null;
            result.submissionValue = submission;
        };

        const result: { submissionValue: IVirtualShadowMapFrameSubmission | null } = {
            submissionValue: null
        };
        const staged: IVirtualShadowMapStagedFrame = {
            stages: ["frame-setup", "page-marking", "allocation-chain", "hzb", "post-render"],
            submit: (requested: VirtualShadowMapFrameStage) => {
                if (this.m_run !== runContext) {
                    throw new Error("VSM staged frame: beginStagedFrame called again mid-frame");
                }
                switch (requested) {
                    case "frame-setup":
                        submitFrameSetup();
                        break;
                    case "page-marking":
                        submitPageMarking();
                        break;
                    case "allocation-chain":
                        submitAllocationChain();
                        break;
                    case "hzb":
                        submitHzb();
                        break;
                    case "post-render":
                        submitPostRender();
                        break;
                }
            },
            submission: () => {
                if (result.submissionValue === null) {
                    throw new Error("VSM staged frame: stages not fully submitted");
                }
                return result.submissionValue;
            }
        };
        return staged;
    }

    /** Submits (once per buffer) a compute kernel that zeroes a whole storage buffer. */
    private submitClearKernel(
        renderer: IVirtualShadowMapComputeRenderer,
        name: Parameters<VirtualShadowMapGpuBuffers["seed"]>[0]
    ): void {
        let kernel = this.m_clearKernels.get(name);
        if (kernel === undefined) {
            const buffers = this.array.buffers;
            const elementCount = buffers.definitions.get(name)!.elementCount;
            const view = buffers.views(name).rw;
            const count = uniform(elementCount, "uint");
            const node = Fn(() => {
                const index: TslNode = globalId.x;
                If(index.lessThan(count), () => {
                    view.element(index).assign(uint(0));
                });
            })().computeKernel([VSM_CLEAR_GROUP_SIZE, 1, 1]);
            kernel = {
                kernel: node,
                dispatch: [divideAndRoundUp64(elementCount, VSM_CLEAR_GROUP_SIZE), 1, 1],
                serial: false
            };
            this.m_clearKernels.set(name, kernel);
        }
        const start = performance.now();
        renderer.compute(kernel.kernel, kernel.dispatch);
        this.m_run!.passes.push({
            name: `Clear(${name})`,
            stage: "frame-setup",
            cpuMs: performance.now() - start,
            indirect: false
        });
    }

    /** Submits (once per pair) a compute kernel that copies one storage buffer into another. */
    private submitCopyKernel(
        renderer: IVirtualShadowMapComputeRenderer,
        destination: Parameters<VirtualShadowMapGpuBuffers["seed"]>[0],
        source: Parameters<VirtualShadowMapGpuBuffers["seed"]>[0]
    ): void {
        const pair = `${destination}<-${source}`;
        let kernel = this.m_copyKernels.get(pair);
        if (kernel === undefined) {
            const buffers = this.array.buffers;
            const elementCount = buffers.definitions.get(destination)!.elementCount;
            const destinationView = buffers.views(destination).rw;
            const sourceView = buffers.views(source).ro;
            const count = uniform(elementCount, "uint");
            const node = Fn(() => {
                const index: TslNode = globalId.x;
                If(index.lessThan(count), () => {
                    destinationView.element(index).assign(sourceView.element(index));
                });
            })().computeKernel([VSM_CLEAR_GROUP_SIZE, 1, 1]);
            kernel = {
                kernel: node,
                dispatch: [divideAndRoundUp64(elementCount, VSM_CLEAR_GROUP_SIZE), 1, 1],
                serial: false
            };
            this.m_copyKernels.set(pair, kernel);
        }
        const start = performance.now();
        renderer.compute(kernel.kernel, kernel.dispatch);
        this.m_run!.passes.push({
            name: `Copy(${pair})`,
            stage: "frame-setup",
            cpuMs: performance.now() - start,
            indirect: false
        });
    }

    private appendLists(
        emptyToAvailable: boolean,
        run: (name: string, kernel: IVirtualShadowMapGpuKernel) => void
    ): void {
        const runPass = (counts: boolean) => {
            this.m_append.bAppendEmptyToAvailable.value = emptyToAvailable ? 1 : 0;
            this.m_append.bUpdateCounts.value = counts ? 1 : 0;
            run(
                `AppendPhysicalPageLists(${
                    emptyToAvailable ? "EMPTY->AVAILABLE" : "AVAILABLE->REQUESTED"
                }, ${counts ? "counts" : "copy"})`,
                {
                    kernel: this.m_append.normal.kernel,
                    dispatch: getAppendPhysicalPageListsDispatch(
                        counts ? "counts" : "copy",
                        this.array.maxPhysicalPages
                    ),
                    serial: false
                }
            );
        };
        runPass(false);
        runPass(true);
    }

    /** Ids in per-page visit order; the mutation may reverse the GPU-side order only. */
    private orderedPerPageIds(
        frame: IVirtualShadowMapArrayFrameData,
        mutation: VirtualShadowMapFrameMutation
    ): Uint32Array {
        const ids = frame.perPageIds.slice();
        if (mutation === "scrambleVirtualShadowMapIds") {
            ids.reverse();
        }
        return ids;
    }

    /**
     * Runs one per-page pass: the serial kernel per id, or the normal kernel with the frame's
     * per-page dispatch bins (VirtualShadowMapArray.cpp:1649-1665).
     */
    private runPerPagePasses(
        ids: Uint32Array,
        frame: IVirtualShadowMapArrayFrameData,
        serial: boolean,
        name: string,
        kernels: {
            normal: IVirtualShadowMapGpuKernel;
            serial: IVirtualShadowMapGpuKernel;
            serialVirtualShadowMapId: TslNode;
            setPerPagePass: (pass: {
                idsOffset: number;
                numIds: number;
                perPageDispatchDimXY: number;
                useThreadPerId: boolean;
            }) => void;
        },
        prepare: () => void,
        run: (name: string, kernel: IVirtualShadowMapGpuKernel) => void
    ): void {
        prepare();
        if (serial) {
            for (let index = 0; index < ids.length; ++index) {
                kernels.serialVirtualShadowMapId.value = ids[index];
                run(`${name}(serial, id=${ids[index]})`, kernels.serial);
            }
            return;
        }
        for (const pass of frame.perPagePasses) {
            kernels.setPerPagePass(pass);
            run(`${name}(bin ${pass.binIndex})`, {
                kernel: kernels.normal.kernel,
                dispatch: pass.dispatch,
                serial: false
            });
        }
    }

    /**
     * Builds (or refreshes) the marking kernels. The factory bakes the view size, the pixel stride
     * and the directional-light count into the dispatch and the loop bounds, so a change in any of
     * them requires new kernels (UE computes these dispatches per frame as well).
     */
    private ensureMarkingKernels(
        frame: IVirtualShadowMapArrayFrameData,
        depthSource: IVirtualShadowMapFrameDepthSource,
        renderer: IVirtualShadowMapComputeRenderer
    ): {
        markCoarsePages: IMarkCoarsePagesKernels;
        generatePageFlags: IGeneratePageFlagsFromPixelsKernels | null;
    } {
        const array = this.array;
        const view = frame.pageMarkingView;
        const key = `${view.ViewSize[0]}x${view.ViewSize[1]}:${view.PageMarkingPixelStride[0]}x${view.PageMarkingPixelStride[1]}:${frame.directionalLightIds.length}`;
        if (this.m_markingUniforms === null || this.m_markingKey !== key) {
            if (this.m_directionalLightIds === null) {
                const attribute = new StorageBufferAttribute(
                    new Uint32Array(array.layout.vsmIdsElementCount),
                    1
                );
                this.m_directionalLightIds = {
                    attribute,
                    view: storageOf(attribute, "uint", array.layout.vsmIdsElementCount).toReadOnly()
                };
            }
            const uniforms = createVirtualShadowMapPageMarkingKernelUniforms(array.layout, view);
            this.m_markingUniforms = uniforms;
            this.m_markCoarsePages = createMarkCoarsePagesKernels(
                array.buffers,
                uniforms,
                array.buffers.views("vsmIds").ro,
                frame.numFullShadowMaps,
                frame.numSinglePageShadowMaps
            );
            if (depthSource.valid && depthSource.texture !== null) {
                this.m_generatePageFlags = createGeneratePageFlagsFromPixelsKernels(
                    array.buffers,
                    uniforms,
                    this.m_directionalLightIds.view,
                    frame.directionalLightIds.length,
                    createVirtualShadowMapPageMarkingDepthTextureInput(
                        depthSource.texture as Parameters<
                            typeof createVirtualShadowMapPageMarkingDepthTextureInput
                        >[0]
                    )
                );
            } else {
                this.m_generatePageFlags = null;
            }
            this.m_markingKey = key;
        } else {
            applyPageMarkingViewData(this.m_markingUniforms, view);
        }
        if (this.m_markingUniforms === null || this.m_markCoarsePages === null) {
            throw new Error("VSM orchestrator: marking kernels failed to initialize");
        }
        const lightIds = this.m_directionalLightIds!;
        lightIds.attribute.array.set(frame.directionalLightIds);
        // Explicit ranged upload (see VirtualShadowMapGpuBuffers.flush): the marking kernels
        // read this list right away and must not depend on three's binding-refresh upload gate.
        flushStorageAttribute(renderer, lightIds.attribute, [
            { start: 0, count: frame.directionalLightIds.length }
        ]);
        return {
            markCoarsePages: this.m_markCoarsePages,
            generatePageFlags: this.m_generatePageFlags
        };
    }
}

/** Copies a view record into the existing marking uniforms (no kernel rebuild). */
export function applyPageMarkingViewData(
    uniforms: IVirtualShadowMapPageMarkingKernelUniforms,
    view: IVirtualShadowMapPageMarkingViewData
): void {
    uniforms.viewRectMinX.value = view.ViewRectMin[0];
    uniforms.viewRectMinY.value = view.ViewRectMin[1];
    uniforms.viewSizeX.value = view.ViewSize[0];
    uniforms.viewSizeY.value = view.ViewSize[1];
    for (let i = 0; i < 16; ++i) {
        uniforms.svPositionToTranslatedWorld[i].value = view.SVPositionToTranslatedWorld[i];
    }
    for (let i = 0; i < 4; ++i) {
        uniforms.invDeviceZToWorldZTransform[i].value = view.InvDeviceZToWorldZTransform[i];
    }
    uniforms.pixelStrideX.value = view.PageMarkingPixelStride[0];
    uniforms.pixelStrideY.value = view.PageMarkingPixelStride[1];
    uniforms.pageDilationBorderSizeDirectional.value = view.PageDilationBorderSizeDirectional;
    uniforms.bCullBackfacingPixels.value = view.bCullBackfacingPixels ? 1 : 0;
    uniforms.globalResolutionLodBias.value = view.GlobalResolutionLodBias;
    for (let i = 0; i < 3; ++i) {
        uniforms.primaryViewPreViewTranslationHigh[i].value =
            view.PrimaryViewPreViewTranslationHigh[i];
        uniforms.primaryViewPreViewTranslationLow[i].value =
            view.PrimaryViewPreViewTranslationLow[i];
    }
    uniforms.firstPersonPixelRequestBias.value = view.FirstPersonPixelRequestBias;
    uniforms.firstPersonPixelRequestLevelClamp.value = view.FirstPersonPixelRequestLevelClamp;
    // dofBiasStrength is a build-time constant (always 0 in this phase).
}
