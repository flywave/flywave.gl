/* Copyright (C) 2025 flywave contributors */

/**
 * PipelineWatch — a runtime sentinel for TSL/pipeine recompilation.
 *
 * The engine's shader pipeline caches aggressively; when it works, a warmed-up
 * scene produces **zero** new shaders while the camera moves. Every incident
 * of mass recompilation so far (per-instance cache keys, MSAA sample-count
 * key mismatch, tile-material revival, per-tile shadow materials) showed up
 * as new WGSL strings and new GPU pipelines appearing long after warmup —
 * and was diagnosed with ad-hoc probes that were torn down afterwards. This
 * module keeps those probes alive permanently:
 *
 * - `renderer.debug.onNodeBuilderCreated` — the official, zero-invasion
 *   callback fired by `NodeManager._createNodeBuilder` right before a TSL
 *   `NodeBuilder.build()`; it fires exactly once per true TSL→WGSL generation
 *   (the expensive `build/analyze/generate` work) and carries the source
 *   material.
 * - `backend.createProgram` — called exactly once per *new unique* shader
 *   string (three dedupes by string upstream), giving the full WGSL/GLSL
 *   text; a repeated code hash means the string was evicted and rebuilt
 *   (cache churn).
 * - `backend.pipelineUtils.createRenderPipeline/createComputePipeline` —
 *   called on GPU pipeline cache misses, carrying the renderObject (hence
 *   the material) and the pipeline cache key.
 *
 * Events are aggregated per frame (WillRender snapshots the view-render
 * manager's structural `needsUpdate`, AfterRender classifies) and every
 * compilation after the baseline is labelled *expected* (a known structural
 * change) or *unexpected* (a cache miss — the thing this watch exists to
 * catch). Installation is fully reversible and a watch that is not installed
 * adds zero hooks and zero cost.
 *
 * Usage:
 * ```ts
 * const watch = installPipelineWatch(mapView, { autoBaselineFrames: 240 });
 * // ... warm up (tiles loaded, camera settled), then either rely on the
 * // automatic baseline or call:
 * watch.markBaseline("warmup done");
 * watch.enableAlarm(true); // unexpected compiles → throttled logger.warn
 * watch.markExpectedRebuild("ssao enabled flip"); // before a known rebuild
 * console.log(watch.report());
 * watch.dispose(); // restores every wrapped method
 * ```
 */

import { LoggerManager } from "@flywave/flywave-utils";

import { type MapView, MapViewEventNames } from "../MapView";
import type { IViewRenderManager } from "./vrm/ViewRenderTypes";

/** Minimal structural view of three's `ProgrammableStage` at `createProgram`. */
interface IWatchProgram {
    code: string;
    stage?: string;
    name?: string;
}

/** Minimal structural view of a render object reaching the pipeline utils. */
interface IWatchRenderObject {
    material?: { name?: string; type?: string };
    pipeline?: { cacheKey?: string } | null;
}

/** Minimal structural view of the renderer backend we wrap. */
interface IWatchBackend {
    createProgram?: (program: IWatchProgram) => void;
    pipelineUtils?: {
        createRenderPipeline?: (renderObject: IWatchRenderObject, promises?: unknown) => void;
        createComputePipeline?: (...args: unknown[]) => void;
    };
}

/** Minimal structural view of `renderer.debug` (r187). */
interface IWatchDebug {
    onNodeBuilderCreated?: ((nodeBuilder: unknown, target: unknown) => void) | null;
}

/** Minimal structural view of the renderer internals the watch reads. */
interface IWatchRendererInternals {
    backend?: IWatchBackend;
    debug?: IWatchDebug;
    info?: { frame?: number; memory?: { programs?: number; programsSize?: number } };
    _pipelines?: {
        caches?: Map<unknown, unknown>;
        programs?: {
            vertex?: Map<unknown, unknown>;
            fragment?: Map<unknown, unknown>;
            compute?: Map<unknown, unknown>;
        };
    };
}

export type PipelineWatchEventKind = "tsl-build" | "new-wgsl" | "wgsl-rebuild" | "new-pipeline";

/** One observed compilation event, classified against the baseline. */
export interface IPipelineWatchEvent {
    /** three's `info.frame` at event time. */
    frame: number;
    kind: PipelineWatchEventKind;
    materialName?: string;
    materialType?: string;
    /** vertex/fragment/compute — only for shader events. */
    stage?: string;
    /** WGSL/GLSL byte length — only for shader events. */
    codeBytes?: number;
    /** GPU pipeline cache key — only for pipeline events. */
    cacheKey?: string;
    /** true when a structural rebuild was pending for this frame. */
    expected: boolean;
}

export interface IPipelineWatchBaseline {
    shaders: number;
    pipelines: number;
    reason?: string;
}

export interface IPipelineWatchReport {
    /** false when the backend lacked the expected hook surfaces. */
    installed: boolean;
    frame: number;
    /** Unique shader strings known to three (vertex+fragment+compute). */
    uniqueShaders: number;
    /** GPU pipeline cache entries. */
    uniquePipelines: number;
    /** Cumulative shader source bytes (`info.memory.programsSize`). */
    codeBytes: number;
    baseline: IPipelineWatchBaseline | null;
    /** Deltas since the baseline — the health readout. All zeros = healthy. */
    sinceBaseline: {
        tslBuilds: number;
        newShaders: number;
        rebuiltShaders: number;
        pipelinesCreated: number;
        unexpected: number;
    } | null;
    alarmEnabled: boolean;
    recentEvents: IPipelineWatchEvent[];
}

export interface IPipelineWatchOptions {
    /** Automatically `markBaseline()` after this many rendered frames (default 240). */
    autoBaselineFrames?: number;
    /**
     * Frames the expected window stays open after a structural flip — the
     * rebuild tail (deferred material builds) spans several frames
     * (default 10).
     */
    expectedHoldFrames?: number;
    /** Ring buffer size for `report().recentEvents` (default 64). */
    recentEventLimit?: number;
    /** Minimum milliseconds between alarm warnings (default 1000). */
    alarmThrottleMs?: number;
}

const logger = LoggerManager.instance.create("flywave-mapview/PipelineWatch");

/** FNV-1a 32-bit — cheap, stable enough for eviction/churn bookkeeping. */
function hashStringFnv1a(code: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < code.length; ++i) {
        hash ^= code.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
}

export class PipelineWatch {
    private readonly m_mapView: MapView;
    private readonly m_autoBaselineFrames: number;
    private readonly m_recentEventLimit: number;
    private readonly m_alarmThrottleMs: number;
    private readonly m_expectedHoldFrames: number;

    private m_installed = false;
    private m_alarmEnabled = false;
    private m_framesRendered = 0;

    private m_baseline: IPipelineWatchBaseline | null = null;
    private m_baselineShaders = 0;
    private m_sinceBaseline = {
        tslBuilds: 0,
        newShaders: 0,
        rebuiltShaders: 0,
        pipelinesCreated: 0,
        unexpected: 0
    };

    private m_expectedOneShot = false;
    /** Remaining frames of the expected window after a structural flip. */
    private m_expectedHold = 0;
    private m_frameExpected = false;
    private m_frameEvents: IPipelineWatchEvent[] = [];
    private m_recentEvents: IPipelineWatchEvent[] = [];

    private m_wgslHashes = new Set<number>();
    private m_pipelineKeys = new Set<string>();
    private m_lastWarnAt = 0;

    private m_frameSnapshot = { frame: 0 };

    private m_origCreateProgram: ((program: IWatchProgram) => void) | null = null;
    /** The unbound original, for restoring an own-property surface verbatim. */
    private m_origCreateProgramRaw: ((program: IWatchProgram) => void) | undefined = undefined;
    private m_origCreateProgramWasOwn = false;
    private m_origCreateRenderPipeline: ((...args: unknown[]) => void) | null = null;
    private m_origCreateRenderPipelineWasOwn = false;
    private m_origCreateComputePipeline: ((...args: unknown[]) => void) | null = null;
    private m_origCreateComputePipelineWasOwn = false;
    private m_origOnNodeBuilderCreated: IWatchDebug["onNodeBuilderCreated"] = null;
    private m_pipelineUtils: IWatchBackend["pipelineUtils"] | null = null;

    private readonly m_onWillRender = () => {
        const renderer = this.m_mapView.renderer as unknown as IWatchRendererInternals;
        this.m_frameSnapshot.frame = renderer.info?.frame ?? this.m_frameSnapshot.frame;
        const vrm: IViewRenderManager | undefined =
            this.m_mapView.mapRenderingManager?.viewRenderManager;
        // `needsUpdate` is consumed (reset) inside buildNodeGraph during the
        // frame, so it must be read *before* the render — a pending structural
        // rebuild labels every compilation this frame produces as expected.
        // The rebuild TAIL (three's deferred build queue compiling scene
        // materials over the following frames) lands after `needsUpdate` was
        // already reset, so the expected window is held open for
        // `expectedHoldFrames` frames after the structural signal.
        if (vrm?.needsUpdate === true) {
            this.m_expectedHold = this.m_expectedHoldFrames;
        }
        this.m_frameExpected =
            this.m_expectedOneShot || this.m_expectedHold > 0 || vrm?.needsUpdate === true;
        this.m_expectedOneShot = false;
        if (this.m_expectedHold > 0) {
            --this.m_expectedHold;
        }
    };

    private readonly m_onAfterRender = () => {
        ++this.m_framesRendered;
        this.m_frameSnapshot.frame =
            (this.m_mapView.renderer as unknown as IWatchRendererInternals).info?.frame ??
            this.m_framesRendered;

        if (!this.m_baseline && this.m_framesRendered >= this.m_autoBaselineFrames) {
            this.markBaseline("auto");
        }

        if (this.m_frameEvents.length > 0) {
            const unexpectedNow = this.m_frameEvents.filter(event => !event.expected).length;
            if (this.m_baseline !== null && unexpectedNow > 0) {
                this.m_sinceBaseline.unexpected += unexpectedNow;
            }
            this.m_recentEvents.push(...this.m_frameEvents);
            if (this.m_recentEvents.length > this.m_recentEventLimit) {
                this.m_recentEvents.splice(0, this.m_recentEvents.length - this.m_recentEventLimit);
            }
            this.m_maybeWarn(unexpectedNow);
        }
        this.m_frameEvents = [];
    };

    constructor(mapView: MapView, options: IPipelineWatchOptions = {}) {
        this.m_mapView = mapView;
        this.m_autoBaselineFrames = options.autoBaselineFrames ?? 240;
        this.m_recentEventLimit = options.recentEventLimit ?? 64;
        this.m_expectedHoldFrames = options.expectedHoldFrames ?? 10;
        this.m_alarmThrottleMs = options.alarmThrottleMs ?? 1000;
    }

    /** Installs the hooks. Safe to call once; further calls are no-ops. */
    install(): void {
        if (this.m_installed) return;
        const renderer = this.m_mapView.renderer as unknown as IWatchRendererInternals;
        const backend = renderer.backend;
        if (backend === undefined) {
            logger.warn("renderer.backend unavailable — watch not installed");
            return;
        }

        // Official callback: one fire per true TSL→WGSL generation. Chain
        // politely if someone ever registers their own.
        this.m_origOnNodeBuilderCreated = renderer.debug?.onNodeBuilderCreated ?? null;
        if (renderer.debug !== undefined) {
            renderer.debug.onNodeBuilderCreated = (nodeBuilder, target) => {
                this.m_onTslBuild(target);
                this.m_origOnNodeBuilderCreated?.(nodeBuilder, target);
            };
        }

        // New unique shader strings (three dedupes by code upstream; a
        // repeated code hash here means eviction + rebuild). Real backends
        // carry `createProgram` on the prototype — record whether we shadowed
        // an own property or a prototype method so dispose can restore it.
        if (typeof backend.createProgram === "function") {
            this.m_origCreateProgramWasOwn = Object.prototype.hasOwnProperty.call(
                backend,
                "createProgram"
            );
            this.m_origCreateProgramRaw = backend.createProgram;
            this.m_origCreateProgram = backend.createProgram.bind(backend) as (
                program: IWatchProgram
            ) => void;
            backend.createProgram = (program: IWatchProgram): void => {
                this.m_onCreateProgram(program);
                this.m_origCreateProgram?.(program);
            };
        }

        // GPU pipeline cache misses.
        this.m_pipelineUtils = backend.pipelineUtils;
        if (
            this.m_pipelineUtils !== undefined &&
            typeof this.m_pipelineUtils.createRenderPipeline === "function"
        ) {
            const utils = this.m_pipelineUtils as Record<string, unknown>;
            this.m_origCreateRenderPipelineWasOwn = Object.prototype.hasOwnProperty.call(
                utils,
                "createRenderPipeline"
            );
            this.m_origCreateRenderPipeline = utils.createRenderPipeline as (
                ...args: unknown[]
            ) => void;
            utils.createRenderPipeline = (...args: unknown[]): void => {
                this.m_onPipelineCreated(args[0] as IWatchRenderObject);
                (this.m_origCreateRenderPipeline as (...args: unknown[]) => void).apply(
                    utils,
                    args
                );
            };
        }
        if (
            this.m_pipelineUtils !== undefined &&
            typeof this.m_pipelineUtils.createComputePipeline === "function"
        ) {
            const utils = this.m_pipelineUtils as Record<string, unknown>;
            this.m_origCreateComputePipelineWasOwn = Object.prototype.hasOwnProperty.call(
                utils,
                "createComputePipeline"
            );
            this.m_origCreateComputePipeline = utils.createComputePipeline as (
                ...args: unknown[]
            ) => void;
            utils.createComputePipeline = (...args: unknown[]): void => {
                this.m_onComputePipelineCreated();
                (this.m_origCreateComputePipeline as (...args: unknown[]) => void).apply(
                    utils,
                    args
                );
            };
        }

        this.m_mapView.addEventListener(MapViewEventNames.WillRender, this.m_onWillRender);
        this.m_mapView.addEventListener(MapViewEventNames.AfterRender, this.m_onAfterRender);
        this.m_installed = true;
    }

    /** Removes every hook and restores the wrapped methods. Fully reversible. */
    dispose(): void {
        if (!this.m_installed) return;
        const renderer = this.m_mapView.renderer as unknown as IWatchRendererInternals;
        const backend = renderer.backend;
        if (backend !== undefined) {
            // Restoring: `delete` removes the instance shadow so three's
            // prototype method shines through again; if the hooked surface was
            // already an own property (not the case for real three backends),
            // put the saved original back instead.
            const backendRecord = backend as Record<string, unknown>;
            if (this.m_origCreateProgramWasOwn) {
                // Restore the *raw* original — the bound copy would leave an
                // own property that isn't reference-equal to what was there.
                backendRecord.createProgram = this.m_origCreateProgramRaw;
            } else {
                delete backendRecord.createProgram;
            }
            if (this.m_pipelineUtils !== undefined) {
                const utils = this.m_pipelineUtils as Record<string, unknown>;
                if (
                    this.m_origCreateRenderPipelineWasOwn &&
                    this.m_origCreateRenderPipeline !== null
                ) {
                    utils.createRenderPipeline = this.m_origCreateRenderPipeline;
                } else {
                    delete utils.createRenderPipeline;
                }
                if (
                    this.m_origCreateComputePipelineWasOwn &&
                    this.m_origCreateComputePipeline !== null
                ) {
                    utils.createComputePipeline = this.m_origCreateComputePipeline;
                } else {
                    delete utils.createComputePipeline;
                }
            }
        }
        if (renderer.debug !== undefined) {
            renderer.debug.onNodeBuilderCreated = this.m_origOnNodeBuilderCreated;
        }
        this.m_mapView.removeEventListener(MapViewEventNames.WillRender, this.m_onWillRender);
        this.m_mapView.removeEventListener(MapViewEventNames.AfterRender, this.m_onAfterRender);
        this.m_installed = false;
    }

    /** Freezes the health baseline: later compiles count against it. */
    markBaseline(reason?: string): void {
        const totals = this.m_readTotals();
        this.m_baseline = {
            shaders: totals.uniqueShaders,
            pipelines: totals.uniquePipelines,
            reason
        };
        this.m_baselineShaders = totals.uniqueShaders;
        this.m_sinceBaseline = {
            tslBuilds: 0,
            newShaders: 0,
            rebuiltShaders: 0,
            pipelinesCreated: 0,
            unexpected: 0
        };
        // NOTE: the code-hash/pipeline-key ledgers are NOT cleared here —
        // churn detection needs the all-time ledger; clearing it would
        // misclassify a pre-baseline shader's eviction+rebuild as brand new.
        logger.info(
            `baseline marked (${totals.uniqueShaders} shaders / ${
                totals.uniquePipelines
            } pipelines)${reason !== undefined ? `: ${reason}` : ""}`
        );
    }

    /** Labels the next frame's compilations as expected (one-shot). */
    markExpectedRebuild(reason?: string): void {
        this.m_expectedOneShot = true;
        logger.info(`expected rebuild armed${reason !== undefined ? `: ${reason}` : ""}`);
    }

    enableAlarm(enabled: boolean): void {
        this.m_alarmEnabled = enabled;
    }

    report(): IPipelineWatchReport {
        const totals = this.m_readTotals();
        return {
            installed: this.m_installed,
            frame: this.m_frameSnapshot.frame,
            uniqueShaders: totals.uniqueShaders,
            uniquePipelines: totals.uniquePipelines,
            codeBytes: totals.codeBytes,
            baseline: this.m_baseline,
            sinceBaseline:
                this.m_baseline === null
                    ? null
                    : {
                          tslBuilds: this.m_sinceBaseline.tslBuilds,
                          newShaders: this.m_sinceBaseline.newShaders,
                          rebuiltShaders: this.m_sinceBaseline.rebuiltShaders,
                          pipelinesCreated: this.m_sinceBaseline.pipelinesCreated,
                          unexpected: this.m_sinceBaseline.unexpected
                      },
            alarmEnabled: this.m_alarmEnabled,
            recentEvents: [...this.m_recentEvents]
        };
    }

    private m_onTslBuild(target: unknown): void {
        const renderObject = target as IWatchRenderObject;
        this.m_pushEvent({
            frame: this.m_frameSnapshot.frame,
            kind: "tsl-build",
            materialName: renderObject?.material?.name,
            materialType: renderObject?.material?.type
        });
        this.m_sinceBaseline.tslBuilds++;
    }

    private m_onCreateProgram(program: IWatchProgram): void {
        const hash = hashStringFnv1a(program.code ?? "");
        const rebuild = this.m_wgslHashes.has(hash);
        this.m_wgslHashes.add(hash);
        this.m_pushEvent({
            frame: this.m_frameSnapshot.frame,
            kind: rebuild ? "wgsl-rebuild" : "new-wgsl",
            materialName: program.name,
            stage: program.stage,
            codeBytes: program.code?.length ?? 0
        });
        if (rebuild) {
            this.m_sinceBaseline.rebuiltShaders++;
        } else {
            this.m_sinceBaseline.newShaders++;
        }
    }

    private m_onPipelineCreated(renderObject: IWatchRenderObject): void {
        const cacheKey = renderObject?.pipeline?.cacheKey;
        if (cacheKey !== undefined) this.m_pipelineKeys.add(cacheKey);
        this.m_pushEvent({
            frame: this.m_frameSnapshot.frame,
            kind: "new-pipeline",
            materialName: renderObject?.material?.name,
            materialType: renderObject?.material?.type,
            cacheKey
        });
        this.m_sinceBaseline.pipelinesCreated++;
    }

    private m_onComputePipelineCreated(): void {
        this.m_pushEvent({ frame: this.m_frameSnapshot.frame, kind: "new-pipeline" });
        this.m_sinceBaseline.pipelinesCreated++;
    }

    private m_pushEvent(event: Omit<IPipelineWatchEvent, "expected">): void {
        this.m_frameEvents.push({ ...event, expected: this.m_frameExpected });
    }

    private m_maybeWarn(unexpectedNow: number): void {
        if (!this.m_alarmEnabled || this.m_baseline === null || unexpectedNow === 0) return;
        const now = Date.now();
        if (now - this.m_lastWarnAt < this.m_alarmThrottleMs) return;
        this.m_lastWarnAt = now;
        const materials = [
            ...new Set(
                this.m_frameEvents
                    .filter(event => !event.expected)
                    .map(event => event.materialName ?? event.materialType ?? "?")
            )
        ];
        logger.warn(
            `frame ${
                this.m_frameSnapshot.frame
            }: ${unexpectedNow} unexpected compile event(s) (${materials.join(", ")}) — ` +
                "cache miss after warmup; call markExpectedRebuild() if intentional"
        );
    }

    private m_readTotals(): { uniqueShaders: number; uniquePipelines: number; codeBytes: number } {
        const renderer = this.m_mapView.renderer as unknown as IWatchRendererInternals;
        const programs = renderer._pipelines?.programs;
        const uniqueShaders = programs
            ? (programs.vertex?.size ?? 0) +
              (programs.fragment?.size ?? 0) +
              (programs.compute?.size ?? 0)
            : this.m_wgslHashes.size;
        const uniquePipelines = renderer._pipelines?.caches?.size ?? this.m_pipelineKeys.size;
        const codeBytes = renderer.info?.memory?.programsSize ?? 0;
        return { uniqueShaders, uniquePipelines, codeBytes };
    }
}

/**
 * Installs a pipeline watch on the given map view. The view's renderer must
 * be initialized (`await mapView.rendererReady` in host code; example pages
 * construct the watch after their first rendered frame anyway). Disposal is
 * optional but recommended when tearing the view down.
 */
export function installPipelineWatch(
    mapView: MapView,
    options: IPipelineWatchOptions = {}
): PipelineWatch {
    const watch = new PipelineWatch(mapView, options);
    watch.install();
    return watch;
}
