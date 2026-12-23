/* Copyright (C) 2025 flywave.gl contributors */

import type { Vector3Like } from "@flywave/flywave-geoutils";
import type { Frustum, Object3D } from "three/webgpu";

import type { NaniteSystem } from "../composing/nanite/NaniteSystem";
import { type DispatcherEvent, EventDispatcher } from "../EventDispatcher";
import type { BillboardAtlasLoader } from "./BillboardAtlasLoader";
import { HlodLevel } from "./HlodLevel";
import {
    type HlodLevelType,
    type HlodManifest,
    HlodManifestError,
    parseHlodManifest,
    resolveHlodAssetUrl
} from "./HlodManifest";
import {
    type HlodProxy,
    type HlodProxyFactory,
    createDefaultHlodProxyFactories,
    HlodProxyRegistry
} from "./HlodProxyFactory";
import { HlodTemporalLodState } from "./HlodTemporalLod";
import {
    type HlodSourceState,
    type HlodTileHost,
    type HlodTileLoadRequest,
    distanceToBox,
    HlodTile
} from "./HlodTile";
import {
    type HlodViewDistanceScaleConfig,
    calculateHlodFovDistanceScale
} from "./HlodViewDistanceScale";

/** Events emitted by {@link HlodSystem}. */
export enum HlodSystemEventNames {
    /** A manifest was parsed, validated and installed. */
    ManifestLoaded = "hlod-manifest-loaded",
    /** A tile proxy finished loading and is ready to be faded in. */
    ProxyReady = "hlod-proxy-ready",
    /** A proxy failed to load; the finer level / source data stays visible. */
    ProxyLoadFailed = "hlod-proxy-load-failed"
}

export interface HlodManifestLoadedEvent extends DispatcherEvent {
    type: HlodSystemEventNames.ManifestLoaded;
    manifest: HlodManifest;
    baseUrl?: string;
}

export interface HlodProxyReadyEvent extends DispatcherEvent {
    type: HlodSystemEventNames.ProxyReady;
    tileId: string;
    levelId: string;
}

/** Diagnostic payload for a failed proxy load (tile/level/asset context included). */
export interface HlodProxyLoadFailedEvent extends DispatcherEvent {
    type: HlodSystemEventNames.ProxyLoadFailed;
    tileId: string;
    levelId: string;
    /** Payload type of the tile (`glb` / `nanite`), not the event name. */
    tileType: HlodLevelType;
    assetUrl: string;
    error: Error;
}

/** Per-frame camera/world input. */
export interface HlodFrameState {
    /** Camera position in world coordinates, i.e. the frame of `tile.anchor`. */
    cameraPosition: Vector3Like;
    /**
     * Render time in seconds. Required for the UE temporal LOD transition;
     * without it the distance-band fade is used (see `temporalLodTransition`).
     */
    timeSeconds?: number;
    /** Vertical field of view in degrees, for FOV-scaled draw distances. */
    fieldOfViewDegrees?: number;
    /**
     * Optional world-space frustum (same frame as {@link cameraPosition}).
     * Tiles outside it keep their load state but are not drawn.
     */
    frustum?: Frustum | null;
}

/** Host hooks for the source data. All methods are optional. */
export interface HlodSceneAdapter {
    /** Show/hide and cross-fade the source data of one tile (leaf tiles only). */
    setSourceState?(tileId: string, state: HlodSourceState): void;
}

function makeAbortError(message: string): Error {
    const error = new Error(message);
    error.name = "AbortError";
    return error;
}

export interface HlodSystemOptions {
    /**
     * Scene node the tile roots are mounted into. `MapView.loadHlod` passes its
     * per-frame `m_sceneRoot`; the content is never routed through map anchors.
     */
    sceneRoot: Object3D;
    /** Source-visibility hooks (the host owns the source data). */
    sceneAdapter?: HlodSceneAdapter;
    /** Replaces the default proxy factories. */
    proxyFactories?: readonly HlodProxyFactory[];
    /** Depth output strategy for `impostor-instanced` (default `frag-depth`). */
    impostorDepthMode?: "frag-depth" | "no-pdo";
    /** UE impostor static switch overrides (attribution / diagnostics). */
    impostorBlendMultipleFrames?: boolean;
    impostorClampFrameUVs?: boolean;
    /** Injectable billboard atlas loader (default `new BillboardAtlasLoader()`). */
    billboardAtlasLoader?: BillboardAtlasLoader;
    /** Live Nanite system used for per-asset opacity (HLOD cross-fades). */
    naniteSystem?: () => NaniteSystem | undefined;
    /** Called when an async load changes something; the host should request a frame. */
    onNeedsUpdate?: () => void;
    /** Extra switch-back hysteresis in metres (default 0; `fadeRange` always applies). */
    hysteresisDistance?: number;
    /**
     * Use the UE `FTemporalLODState` dithered hand-over instead of the
     * distance-band fade: level selection is instantaneous, the two levels
     * cross-fade over `lod.TemporalLag` (0.5 s). Requires `timeSeconds` on every
     * frame. Mirrors UE's `lod.TemporalLag` / `bDisableDistanceBasedFadeTransitions`.
     */
    temporalLodTransition?: boolean;
    /**
     * UE scalability values for FOV-scaled HLOD draw distances. When omitted,
     * the scale is 1 (UE `r.ViewDistanceScale.FieldOfViewAffectsHLOD = 0`).
     */
    viewDistanceScale?: HlodViewDistanceScaleConfig;
    /**
     * Maximum number of proxy loads in flight (default unlimited). Loading a
     * level synchronously parses large GLB/Nanite structures; a finite value
     * yields between loads so a zoom does not produce one multi-second task.
     */
    proxyLoadConcurrency?: number;
}

/**
 * HLOD runtime: parses `hlod.manifest.json`, owns one {@link HlodTile} per tile
 * and drives distance-based level selection, cross-fades and fallbacks.
 *
 * Levels form one chain from the finest (index 0) to the coarsest level. For
 * every root tile (a tile of the coarsest level) the system selects one level
 * from the camera distance to that tile: below `L0.minVisibleDistance` the
 * source data is shown when the host wires `sceneAdapter.setSourceState`
 * (otherwise the finest level covers down to distance 0), then the L0 band, the
 * L1 band, and so on (docs/hlod-pipeline-design.md §4). The selected level's proxies are
 * requested. While the selected level is not ready, the nearest ready coarser
 * level covers the region (and the finer level, when already loaded, stays
 * visible); a failed proxy requests its direct children instead of leaving a
 * hole, and a leaf tile falls back to the source data.
 *
 * Placement is relative-to-eye: every tile root is mounted into
 * {@link HlodSystemOptions.sceneRoot} each frame with
 * `root.position = anchor - cameraPosition` and an identity rotation. The host
 * calls {@link update} once per frame, after truncating the scene root and
 * before rendering.
 */
export class HlodSystem extends EventDispatcher implements HlodTileHost {
    private readonly m_registry: HlodProxyRegistry;
    private readonly m_sceneAdapter: HlodSceneAdapter;
    /**
     * Whether the host owns source data. The source band below the finest
     * level's `minVisibleDistance` only exists when `setSourceState` is wired;
     * without it the finest proxy stays visible down to distance 0 instead of
     * blanking the near field.
     */
    private readonly m_hasSource: boolean;
    private readonly m_sceneRoot: Object3D;
    private readonly m_onNeedsUpdate?: () => void;
    private readonly m_hysteresisDistance: number;
    private readonly m_temporalLodTransition: boolean;
    private readonly m_viewDistanceScale?: HlodViewDistanceScaleConfig;
    private m_temporalActive = false;
    private readonly m_temporalLod = new HlodTemporalLodState();
    /** Active dithered hand-over per root (UE: nodes currently fading). */
    private readonly m_rootFades = new Map<string, { from: number; to: number }>();
    private readonly m_loadConcurrency: number;
    private m_activeLoads = 0;
    private readonly m_loadQueue: Array<{
        start: () => void;
        reject: (error: Error) => void;
        signal?: AbortSignal;
    }> = [];
    private m_levels: HlodLevel[] = [];
    private m_tiles: HlodTile[] = [];
    private m_roots: HlodTile[] = [];
    private m_children = new Map<string, HlodTile[]>();
    private m_rootLevelIndices = new Map<string, number>();
    private m_manifest?: HlodManifest;
    private m_baseUrl?: string;
    private m_disposed = false;

    constructor(options: HlodSystemOptions) {
        super();
        this.m_sceneRoot = options.sceneRoot;
        const factories =
            options.proxyFactories ??
            createDefaultHlodProxyFactories({
                naniteSystem: options.naniteSystem,
                impostorDepthMode: options.impostorDepthMode,
                impostorBlendMultipleFrames: options.impostorBlendMultipleFrames,
                impostorClampFrameUVs: options.impostorClampFrameUVs,
                billboardAtlasLoader: options.billboardAtlasLoader
            });
        this.m_registry = new HlodProxyRegistry(factories);
        this.m_sceneAdapter = options.sceneAdapter ?? {};
        this.m_hasSource = typeof options.sceneAdapter?.setSourceState === "function";
        this.m_onNeedsUpdate = options.onNeedsUpdate;
        this.m_hysteresisDistance = Math.max(0, options.hysteresisDistance ?? 0);
        this.m_temporalLodTransition = options.temporalLodTransition ?? false;
        this.m_viewDistanceScale = options.viewDistanceScale;
        const concurrency = options.proxyLoadConcurrency ?? Number.POSITIVE_INFINITY;
        if (!(concurrency > 0)) {
            throw new Error("[hlod] proxyLoadConcurrency must be > 0");
        }
        this.m_loadConcurrency = concurrency;
    }

    /** Currently installed manifest, if any. */
    get manifest(): HlodManifest | undefined {
        return this.m_manifest;
    }

    /** Coordinate frame of the installed manifest, if any. */
    get frame(): HlodManifest["frame"] | undefined {
        return this.m_manifest?.frame;
    }

    /** Installed levels, ordered from the finest to the coarsest level. */
    get levels(): readonly HlodLevel[] {
        return this.m_levels;
    }

    /** Installed tiles, for diagnostics / tests. */
    get tiles(): readonly HlodTile[] {
        return this.m_tiles;
    }

    /** Tiles of the coarsest level (the roots the level selection runs on). */
    get roots(): readonly HlodTile[] {
        return this.m_roots;
    }

    /** True while any proxy is being loaded. */
    get isLoading(): boolean {
        return this.m_tiles.some(tile => tile.isLoading);
    }

    /**
     * Level index currently selected for one root tile, as decided by the last
     * {@link update} (`-1` = source data). Diagnostic for the demo / tests.
     */
    getActiveLevelIndex(rootId: string): number {
        return this.m_rootLevelIndices.get(rootId) ?? -1;
    }

    get disposed(): boolean {
        return this.m_disposed;
    }

    /**
     * Fetches, strictly parses and installs a manifest.
     *
     * @throws {@link HlodManifestError} for network, JSON or validation failures.
     */
    async loadManifest(url: string, options: { signal?: AbortSignal } = {}): Promise<HlodManifest> {
        this.assertNotDisposed();
        const response = await fetch(url, { signal: options.signal });
        if (!response.ok) {
            throw new HlodManifestError(
                "",
                `manifest request failed with HTTP ${response.status} ${response.statusText}`,
                url
            );
        }
        let data: unknown;
        try {
            data = await response.json();
        } catch (error) {
            throw new HlodManifestError("", `invalid JSON (${errorMessage(error)})`, url);
        }
        this.assertNotDisposed();
        const manifest = parseHlodManifest(data, url);
        this.setManifest(manifest, response.url || url);
        return manifest;
    }

    /**
     * Installs an already parsed manifest. Validates that every tile type has a
     * proxy factory and that the level / tile references resolve before
     * replacing the current manifest (a failure leaves the installed manifest
     * untouched).
     */
    setManifest(manifest: HlodManifest, baseUrl?: string): void {
        this.assertNotDisposed();

        const levels = manifest.levels.map((level, index) => new HlodLevel(level, index));
        const levelsById = new Map(levels.map(level => [level.id, level] as const));
        if (levels.length === 0) {
            throw new Error("[hlod] manifest declares no levels");
        }

        for (const tile of manifest.tiles) {
            this.m_registry.require(tile.type, `tile "${tile.id}" level "${tile.levelId}"`);
        }

        const tilesById = new Map<string, HlodTile>();
        const tiles = manifest.tiles.map(tile => {
            const level = levelsById.get(tile.levelId);
            if (!level) {
                throw new Error(
                    `[hlod] tile "${tile.id}": level "${tile.levelId}" is not declared in ` +
                        "manifest.levels"
                );
            }
            const hlodTile = new HlodTile(tile, level, {
                host: this,
                sceneRoot: this.m_sceneRoot
            });
            if (tilesById.has(tile.id)) {
                throw new Error(`[hlod] duplicate tile id "${tile.id}"`);
            }
            tilesById.set(tile.id, hlodTile);
            return hlodTile;
        });

        const children = new Map<string, HlodTile[]>();
        for (const tile of manifest.tiles) {
            children.set(
                tile.id,
                tile.children.map(childId => {
                    const child = tilesById.get(childId);
                    if (!child) {
                        throw new Error(
                            `[hlod] tile "${tile.id}": unknown child tile "${childId}"`
                        );
                    }
                    return child;
                })
            );
        }
        const roots = tiles.filter(tile => tile.parentId === null);
        if (roots.length === 0) {
            throw new Error(
                "[hlod] manifest has no root tile: every tile must belong to the coarsest level " +
                    "through its parentId chain"
            );
        }
        for (const root of roots) {
            if (!root.level.isCoarsest) {
                throw new Error(
                    `[hlod] tile "${root.id}" has no parent tile but level "${root.level.id}" is ` +
                        "not the coarsest level"
                );
            }
        }
        const visited = new Set<string>();
        const stack = [...roots];
        while (stack.length > 0) {
            const tile = stack.pop()!;
            if (visited.has(tile.id)) {
                throw new Error(`[hlod] tile "${tile.id}" is reachable from two parent tiles`);
            }
            visited.add(tile.id);
            stack.push(...(children.get(tile.id) ?? []));
        }
        if (visited.size !== tiles.length) {
            const unreachable = tiles.find(tile => !visited.has(tile.id));
            throw new Error(
                `[hlod] tile "${unreachable?.id}" is not reachable from a root tile through its ` +
                    "parentId chain"
            );
        }

        this.disposeTiles();
        this.m_levels = levels;
        this.m_tiles = tiles;
        this.m_roots = roots;
        this.m_children = children;
        this.m_rootLevelIndices.clear();
        this.m_rootFades.clear();
        this.m_manifest = manifest;
        this.m_baseUrl = baseUrl;

        this.dispatchEvent({
            type: HlodSystemEventNames.ManifestLoaded,
            manifest,
            baseUrl
        });
    }

    /**
     * Advances level selection, load requests, fades and RTE placement.
     *
     * Call once per frame, after the scene root has been truncated and before
     * rendering.
     *
     * @returns `true` when a visible state changed (the host should redraw).
     */
    update(state: HlodFrameState): boolean {
        if (this.m_disposed || !this.m_manifest) {
            return false;
        }
        const time = state.timeSeconds;
        const temporal =
            this.m_temporalLodTransition && typeof time === "number" && Number.isFinite(time);
        this.m_temporalActive = temporal;
        const sampleBefore = temporal ? this.m_temporalLod.sampleTime : 0;
        if (temporal) {
            const camera = state.cameraPosition;
            this.m_temporalLod.update(time!, [camera.x, camera.y, camera.z]);
        }
        // UE's dither window ends when the next camera sample is taken: after
        // that, T belongs to the following pair of samples, not to this fade.
        const sampled = temporal && this.m_temporalLod.sampleTime !== sampleBefore;
        const blend = temporal ? this.m_temporalLod.transition(time!) : 0;
        const config = this.m_viewDistanceScale;
        const fovScale =
            config && config.fieldOfViewAffectsHlod && Number.isFinite(state.fieldOfViewDegrees)
                ? calculateHlodFovDistanceScale(state.fieldOfViewDegrees!, config)
                : 1;
        let changed = false;
        for (const root of this.m_roots) {
            const distance = distanceToBox(state.cameraPosition, root.worldBounds);
            const previous = this.m_rootLevelIndices.get(root.id) ?? -1;
            // The hysteresis state follows the distance-selected level; the
            // rendered level may fall back to a coarser ready proxy while the
            // selected one is still loading (no blank region during a teleport).
            const desiredIndex = this.selectLevel(distance, previous, fovScale);
            this.m_rootLevelIndices.set(root.id, desiredIndex);
            let fade: { from: number; to: number; weight: number } | undefined;
            if (temporal) {
                if (desiredIndex !== previous) {
                    if (previous >= 0) {
                        this.m_rootFades.set(root.id, { from: previous, to: desiredIndex });
                    } else {
                        this.m_rootFades.delete(root.id);
                    }
                } else if (sampled) {
                    this.m_rootFades.delete(root.id);
                }
                const active = this.m_rootFades.get(root.id);
                if (active) {
                    if (blend >= 1) {
                        this.m_rootFades.delete(root.id);
                    } else {
                        fade = { ...active, weight: blend };
                    }
                }
            }
            const effectiveIndex = this.effectiveLevelIndex(root, desiredIndex, state);
            changed = this.evaluate(root, 1, desiredIndex, effectiveIndex, state, fade) || changed;
        }
        for (const tile of this.m_tiles) {
            tile.syncFrame(state.cameraPosition);
        }
        return changed;
    }

    dispose(): void {
        if (this.m_disposed) {
            return;
        }
        this.m_disposed = true;
        this.pumpLoads();
        this.disposeTiles();
        this.m_rootFades.clear();
        this.m_levels = [];
        this.m_manifest = undefined;
        this.removeAllEventListeners();
    }

    // ---- HlodTileHost -----------------------------------------------------

    loadProxy(request: HlodTileLoadRequest): Promise<HlodProxy> {
        const context = `tile "${request.tileId}" level "${request.levelId}"`;
        const factory = this.m_registry.require(request.type, context);
        const assetUrl = resolveHlodAssetUrl(this.m_baseUrl, request.asset);
        return new Promise<HlodProxy>((resolve, reject) => {
            this.m_loadQueue.push({
                signal: request.signal,
                reject,
                start: () => {
                    if (this.m_disposed) {
                        reject(makeAbortError(context));
                        return;
                    }
                    this.m_activeLoads++;
                    let promise: Promise<HlodProxy>;
                    try {
                        promise = factory.load({
                            tileId: request.tileId,
                            levelId: request.levelId,
                            type: request.type,
                            assetUrl,
                            signal: request.signal
                        });
                    } catch (error) {
                        this.finishLoad();
                        reject(error instanceof Error ? error : new Error(String(error)));
                        return;
                    }
                    promise.then(resolve, reject).finally(() => this.finishLoad());
                }
            });
            this.pumpLoads();
        });
    }

    private finishLoad(): void {
        this.m_activeLoads--;
        // Yield to the render loop between parses; otherwise every queued load
        // would start in the same microtask chain and block one frame.
        setTimeout(() => this.pumpLoads(), 0);
    }

    private pumpLoads(): void {
        if (this.m_disposed) {
            const pending = this.m_loadQueue.splice(0);
            for (const task of pending) {
                task.reject(makeAbortError("[hlod] system disposed"));
            }
            return;
        }
        while (this.m_activeLoads < this.m_loadConcurrency && this.m_loadQueue.length > 0) {
            const task = this.m_loadQueue.shift();
            if (!task) {
                break;
            }
            if (task.signal?.aborted === true) {
                task.reject(makeAbortError("[hlod] proxy load aborted"));
                continue;
            }
            task.start();
        }
    }

    setSourceState(tileId: string, state: HlodSourceState): void {
        this.m_sceneAdapter.setSourceState?.(tileId, state);
    }

    onProxyReady(tileId: string, levelId: string): void {
        this.dispatchEvent({
            type: HlodSystemEventNames.ProxyReady,
            tileId,
            levelId
        });
    }

    onProxyError(
        tileId: string,
        levelId: string,
        type: HlodLevelType,
        asset: string,
        error: Error
    ): void {
        this.dispatchEvent({
            type: HlodSystemEventNames.ProxyLoadFailed,
            tileId,
            levelId,
            tileType: type,
            assetUrl: resolveHlodAssetUrl(this.m_baseUrl, asset),
            error
        });
    }

    requestUpdate(): void {
        if (!this.m_disposed) {
            this.m_onNeedsUpdate?.();
        }
    }

    // ---- internals --------------------------------------------------------

    /**
     * Selects the level index for one root tile (`-1` = source data).
     *
     * The coarsest eligible level wins; the level that was already selected is
     * retained down to `minVisibleDistance - max(fadeRange, hysteresis)` so the
     * selection cannot flap around a threshold.
     */
    private selectLevel(distance: number, currentIndex: number, fovScale: number = 1): number {
        for (let index = this.m_levels.length - 1; index >= 0; index--) {
            const level = this.m_levels[index];
            const threshold =
                index === currentIndex
                    ? level.deactivationDistance(
                          Math.max(level.fadeRange, this.m_hysteresisDistance)
                      )
                    : level.minVisibleDistance;
            // UE scales both draw-distance bounds by FOVDistanceScaleSq; the
            // squared CVar reduces to multiplying the scalar threshold by scale.
            if (distance >= threshold * fovScale) {
                return index;
            }
        }
        // No source band when the host cannot draw source data: the finest
        // level is the closest representation and must not disappear.
        if (!this.m_hasSource && this.m_levels.length > 0) {
            return 0;
        }
        return -1;
    }

    /**
     * Applies one root tile's coverage to its subtree.
     *
     * `remaining` is the share of the region no coarser ready tile covers.
     * `desiredIndex` is the distance-selected level (what should be streamed);
     * `activeIndex` is the level that actually renders this frame. They differ
     * while the desired level is not ready: a ready coarser level then covers
     * the region instead of leaving a hole.
     *
     * The level selection is rooted at the coarse cell, but every node's fade
     * weight uses its own bounds distance (UE `SceneVisibility.cpp:6288-6292`):
     * two children of the same root can be hundreds of metres apart and must
     * not inherit the root's dither coverage.
     *
     * The tile covers the selected level's fade weight (finer levels cover
     * whatever a coarser level leaves over, which cross-fades the levels); the
     * leftover is handed to the children and, on a leaf tile, to the source
     * data.
     *
     * A level only fades against a finer level that can actually cover the rest
     * (UE `ApplyNodeFadingToChildren`: the direct children are force-visible
     * during the fade). While that finer level is still loading the coarse tile
     * stays fully opaque, so a region never shows a half-transparent "ghost"
     * forest over empty space.
     */
    private evaluate(
        tile: HlodTile,
        remaining: number,
        desiredIndex: number,
        activeIndex: number,
        state: HlodFrameState,
        fade?: { from: number; to: number; weight: number }
    ): boolean {
        tile.setDistance(distanceToBox(state.cameraPosition, tile.worldBounds));
        const inFrustum = !state.frustum || state.frustum.intersectsBox(tile.worldBounds);
        let changed = false;

        const children = this.m_children.get(tile.id) ?? [];
        const isDesired = tile.level.index === desiredIndex;
        const isActive = tile.level.index === activeIndex;
        let cover = 0;
        // Coarse-side preload (mirror of the finer-side fade-band rule below):
        // while the camera is still on the finer side of a level switch, start
        // loading the next-coarser level within twice its fadeRange of the
        // switch distance. The switch frame then pays only what cannot move
        // earlier (GPU first-use compile), not container parse nor pipeline
        // construction. In-frustum only: off-screen coarse tiles must not
        // trigger loads.
        if (
            tile.status === "idle" &&
            tile.level.index === desiredIndex + 1 &&
            inFrustum &&
            tile.distance >= tile.level.minVisibleDistance - 2 * tile.level.fadeRange
        ) {
            tile.requestProxy();
        }
        if (inFrustum && (isDesired || isActive)) {
            if (isDesired) {
                // The direct finer level is part of the same transition: load it
                // as soon as this level enters its fade band, so the dithered
                // hand-over has something to hand over to.
                if (
                    tile.level.fadeRange > 0 &&
                    tile.distance < tile.level.minVisibleDistance + tile.level.fadeRange
                ) {
                    for (const child of children) {
                        child.requestProxy();
                    }
                }
                if (tile.status === "failed") {
                    // The proxy will never arrive: the finer level is the only
                    // remaining coverage for this region.
                    for (const child of children) {
                        child.requestProxy();
                    }
                }
            }
            if (tile.status === "idle") {
                tile.requestProxy();
            }
        }
        if (fade && tile.status === "ready" && inFrustum) {
            // UE dithered hand-over: the fading-out level keeps (1 - T) of the
            // pixels and the fading-in level takes T. Unequal levels stay dark
            // for this root; the leftover is passed to its finer children.
            let weight = 0;
            if (tile.level.index === fade.to) {
                const finerReady = children.every(child => child.status === "ready");
                weight = finerReady ? fade.weight : 0;
            } else if (tile.level.index === fade.from) {
                weight = 1 - fade.weight;
            }
            // The two sides are complementary shares of the root region, so
            // they are not multiplied by `remaining` again.
            cover = weight;
        } else if (tile.status === "ready" && inFrustum && tile.level.index <= activeIndex) {
            if (isActive) {
                if (desiredIndex !== activeIndex) {
                    // Coarser fallback while the desired level is not ready:
                    // cover the region fully instead of fading against a distance
                    // band that belongs to another level.
                    cover = remaining;
                } else {
                    // Fade only against a ready finer level; otherwise the coarse
                    // proxy is the only coverage and must stay opaque. Without a
                    // source band the finest level never fades against the host's
                    // source data, so it always covers its full share.
                    const finerReady = children.every(child => child.status === "ready");
                    // Without a temporal hand-over the distance band is the
                    // fade driver; with one, the active level is fully opaque
                    // except while a fade is in progress.
                    const weight =
                        this.m_temporalActive || (!this.m_hasSource && tile.level.index === 0)
                            ? 1
                            : tile.level.proxyWeightAt(tile.distance);
                    cover = (finerReady ? weight : 1) * remaining;
                }
            } else {
                cover = remaining;
            }
        }
        changed = tile.setOpacity(inFrustum ? cover : 0, tile.level.index < activeIndex) || changed;

        const leftover = Math.max(0, remaining - cover);
        if (children.length === 0) {
            if (inFrustum) {
                changed = tile.setSourceOpacity(leftover) || changed;
            }
            return changed;
        }
        for (const child of children) {
            changed =
                this.evaluate(child, leftover, desiredIndex, activeIndex, state, fade) || changed;
        }
        return changed;
    }

    /**
     * Renders `desiredIndex` when the desired level is ready for the visible
     * region; otherwise the nearest ready coarser level takes over. A level is
     * ready when every in-frustum tile at that level is ready (an out-of-view
     * tile must not hold the whole region on the coarse proxy).
     */
    private effectiveLevelIndex(
        root: HlodTile,
        desiredIndex: number,
        state: HlodFrameState
    ): number {
        if (desiredIndex < 0) {
            return -1;
        }
        if (this.levelReadyForView(root, desiredIndex, state)) {
            return desiredIndex;
        }
        for (let index = desiredIndex + 1; index < this.m_levels.length; index++) {
            if (this.levelReadyForView(root, index, state)) {
                return index;
            }
        }
        return desiredIndex;
    }

    private levelReadyForView(tile: HlodTile, levelIndex: number, state: HlodFrameState): boolean {
        if (tile.level.index === levelIndex) {
            return tile.status === "ready";
        }
        if (tile.level.index < levelIndex) {
            return true;
        }
        const visibleChildren = (this.m_children.get(tile.id) ?? []).filter(
            child => !state.frustum || state.frustum.intersectsBox(child.worldBounds)
        );
        if (visibleChildren.length === 0) {
            return true;
        }
        return visibleChildren.every(child => this.levelReadyForView(child, levelIndex, state));
    }

    private disposeTiles(): void {
        for (const tile of this.m_tiles) {
            tile.dispose();
        }
        this.m_tiles = [];
        this.m_roots = [];
        this.m_children.clear();
        this.m_rootLevelIndices.clear();
    }

    private assertNotDisposed(): void {
        if (this.m_disposed) {
            throw new Error("[hlod] HlodSystem has been disposed");
        }
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
