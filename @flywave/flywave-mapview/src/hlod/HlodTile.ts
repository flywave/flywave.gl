/* Copyright (C) 2025 flywave.gl contributors */

import type { Vector3Like } from "@flywave/flywave-geoutils";
import { Box3, Group, type Object3D, Vector3 } from "three/webgpu";

import { type HlodLevel } from "./HlodLevel";
import type { HlodLevelType, HlodTileManifest, HlodTileBounds, HlodVec3 } from "./HlodManifest";
import type { HlodProxy } from "./HlodProxyFactory";

/** Visibility/fade request for the source data of one tile. */
export interface HlodSourceState {
    visible: boolean;
    opacity: number;
}

/** Lifecycle of one tile's content proxy. */
export type HlodTileStatus = "idle" | "loading" | "ready" | "failed";

/** Load request handed to the system (which resolves the asset URL and factory). */
export interface HlodTileLoadRequest {
    tileId: string;
    levelId: string;
    type: HlodLevelType;
    /** Manifest-relative asset path. */
    asset: string;
    signal: AbortSignal;
}

/**
 * Host hooks used by one tile: proxy loading and lifecycle reporting.
 * Implemented by {@link HlodSystem}; tests may implement it directly.
 */
export interface HlodTileHost {
    loadProxy(request: HlodTileLoadRequest): Promise<HlodProxy>;
    setSourceState(tileId: string, state: HlodSourceState): void;
    onProxyReady(tileId: string, levelId: string): void;
    onProxyError(
        tileId: string,
        levelId: string,
        type: HlodLevelType,
        asset: string,
        error: Error
    ): void;
    requestUpdate(): void;
}

export interface HlodTileOptions {
    host: HlodTileHost;
    /**
     * Per-frame scene root (`MapView.m_sceneRoot`). The host truncates
     * `children` at the start of every frame and re-populates it with the
     * visible content (see {@link HlodTile.syncFrame}).
     */
    sceneRoot: Object3D;
}

const OPACITY_EPSILON = 1e-4;

/**
 * One HLOD tile: owns the content proxy lifecycle, the per-frame RTE placement
 * and the source cross-fade of one manifest tile.
 *
 * Placement follows docs/hlod-pipeline-design.md §2/§4: the tile root is a
 * plain `Group` in the per-frame scene root, its rotation stays identity (tile
 * content is authored in world-axis local space) and every frame
 * `root.position = anchor - cameraPosition`, which is the engine's
 * relative-to-eye frame. No map anchor is involved.
 *
 * Selection (which tile level is drawn and how the coarse/fine levels
 * cross-fade) is decided by {@link HlodSystem}; a tile only applies the opacity
 * it is given and falls back to its source data while its proxy is missing.
 */
export class HlodTile {
    readonly id: string;
    /** Level definition of this tile. */
    readonly level: HlodLevel;
    /** World AABB of the tile (`anchor + bounds`, identity rotation). */
    readonly worldBounds: Box3;

    private readonly m_tile: HlodTileManifest;
    private readonly m_host: HlodTileHost;
    private readonly m_sceneRoot: Object3D;
    private readonly m_worldPosition: Vector3;
    private readonly m_root = new Group();
    private m_status: HlodTileStatus = "idle";
    private m_proxy?: HlodProxy;
    private m_error?: Error;
    private m_controller?: AbortController;
    private m_opacity = 0;
    private m_invertDither = false;
    private m_distance = Number.POSITIVE_INFINITY;
    private m_sourceState?: HlodSourceState;
    private m_disposed = false;

    constructor(tile: HlodTileManifest, level: HlodLevel, options: HlodTileOptions) {
        this.id = tile.id;
        this.m_tile = tile;
        this.level = level;
        this.m_host = options.host;
        this.m_sceneRoot = options.sceneRoot;
        this.m_worldPosition = new Vector3(tile.anchor[0], tile.anchor[1], tile.anchor[2]);
        this.worldBounds = worldBoundsOf(tile);

        this.m_root.name = `hlod-${tile.id}`;
        this.m_root.quaternion.identity();
    }

    /** Tile manifest (immutable input). */
    get tile(): HlodTileManifest {
        return this.m_tile;
    }

    /** Tile id of the coarse parent tile (diagnostics). */
    get parentId(): string | null {
        return this.m_tile.parentId;
    }

    /** Ids of the finer tiles owned by this tile (diagnostics). */
    get children(): readonly string[] {
        return this.m_tile.children;
    }

    /** Tile anchor as authored in the manifest (world coordinates, metres). */
    get anchor(): HlodVec3 {
        return this.m_tile.anchor;
    }

    /** Tile centre in world coordinates. */
    get worldPosition(): Vector3 {
        return this.m_worldPosition;
    }

    /** Local AABB relative to {@link anchor}. */
    get bounds(): HlodTileBounds {
        return this.m_tile.bounds;
    }

    /** Distance (metres) from the last camera position to the tile bounds. */
    get distance(): number {
        return this.m_distance;
    }

    /** Lifecycle of the content proxy. */
    get status(): HlodTileStatus {
        return this.m_status;
    }

    /** Frame opacity applied by the level selection (0 hides the tile). */
    get opacity(): number {
        return this.m_opacity;
    }

    /** Whether the tile root is currently mounted in the scene root. */
    get mounted(): boolean {
        return this.m_sceneRoot.children.includes(this.m_root);
    }

    /** The tile root. Content proxies are attached below it. */
    get object(): Group {
        return this.m_root;
    }

    /** Error of the failed proxy load, if any. */
    get error(): Error | undefined {
        return this.m_error;
    }

    /** Last source state pushed to the host. */
    get sourceState(): HlodSourceState | undefined {
        return this.m_sourceState;
    }

    /** Whether a proxy load is in flight. */
    get isLoading(): boolean {
        return this.m_status === "loading";
    }

    /**
     * Requests the content proxy. Idempotent; a failed proxy is not retried
     * (the tile keeps falling back to its children / source data).
     */
    requestProxy(): void {
        if (this.m_disposed || this.m_status !== "idle") {
            return;
        }
        this.m_status = "loading";
        const controller = new AbortController();
        this.m_controller = controller;
        let pending: Promise<HlodProxy>;
        try {
            pending = this.m_host.loadProxy({
                tileId: this.id,
                levelId: this.level.id,
                type: this.m_tile.type,
                asset: this.m_tile.asset,
                signal: controller.signal
            });
        } catch (error) {
            this.fail(controller, error);
            return;
        }
        pending.then(
            proxy => {
                if (this.m_disposed || controller.signal.aborted) {
                    proxy.dispose();
                    return;
                }
                this.m_controller = undefined;
                this.m_status = "ready";
                this.m_proxy = proxy;
                proxy.setOpacity(0);
                this.m_root.add(proxy.object);
                this.m_host.onProxyReady(this.id, this.level.id);
                this.m_host.requestUpdate();
            },
            error => {
                this.fail(controller, error);
            }
        );
    }

    /** Records the distance used by the level selection (diagnostics / tests). */
    setDistance(distance: number): void {
        this.m_distance = distance;
    }

    /**
     * Sets the opacity the selection assigned to this tile for the frame.
     *
     * `invertDither` marks the finer side of a cross-fade: its screen-door
     * pattern is the exact complement of the coarse tile's, so a coarse/fine
     * pair whose opacities sum to 1 covers every pixel exactly once (UE
     * dithered LOD transition).
     *
     * @returns `true` when the visible state changed.
     */
    setOpacity(opacity: number, invertDither: boolean = false): boolean {
        const clamped = clampOpacity(opacity);
        const changed =
            Math.abs(this.m_opacity - clamped) > OPACITY_EPSILON ||
            this.m_invertDither !== invertDither;
        this.m_opacity = clamped;
        this.m_invertDither = invertDither;
        return changed;
    }

    /**
     * Shows/hides the source data of this tile (leaf tiles only).
     *
     * @returns `true` when the pushed state changed.
     */
    setSourceOpacity(opacity: number): boolean {
        const clamped = clampOpacity(opacity);
        const visible = clamped > OPACITY_EPSILON;
        const state: HlodSourceState = { visible, opacity: visible ? clamped : 0 };
        const previous = this.m_sourceState;
        if (
            previous !== undefined &&
            previous.visible === state.visible &&
            Math.abs(previous.opacity - state.opacity) <= OPACITY_EPSILON
        ) {
            return false;
        }
        this.m_sourceState = state;
        this.m_host.setSourceState(this.id, state);
        return true;
    }

    /**
     * Applies the frame placement and the mount state.
     *
     * The scene root is truncated by the host at the start of every frame, so a
     * visible tile is added every frame; `root.position` is the tile anchor in
     * the camera-relative (RTE) frame.
     */
    syncFrame(cameraPosition: Vector3Like): void {
        if (this.m_disposed) {
            return;
        }
        const root = this.m_root;
        root.position.set(
            this.m_worldPosition.x - cameraPosition.x,
            this.m_worldPosition.y - cameraPosition.y,
            this.m_worldPosition.z - cameraPosition.z
        );
        root.quaternion.identity();

        const draw = this.m_status === "ready" && this.m_opacity > OPACITY_EPSILON;
        if (!draw) {
            this.m_proxy?.setOpacity(0, this.m_invertDither);
            root.visible = false;
            root.removeFromParent();
            return;
        }
        // `sceneRoot.children.length = 0` leaves `parent` pointing at the scene
        // root, so a freshness check on `parent` would skip the re-add; add()
        // detaches from the (now stale) parent before pushing.
        this.m_sceneRoot.add(root);
        root.visible = true;
        // Re-applied every frame: the Nanite proxy needs to retry until its
        // rendering system exists, and GLB proxies are early-returning.
        this.m_proxy?.setOpacity(this.m_opacity, this.m_invertDither);
    }

    /** Releases the proxy, unmounts the root and restores the source data. */
    dispose(): void {
        if (this.m_disposed) {
            return;
        }
        this.m_disposed = true;
        this.m_controller?.abort();
        this.m_controller = undefined;
        this.m_proxy?.dispose();
        this.m_proxy = undefined;
        this.m_status = "idle";
        this.m_opacity = 0;
        const root = this.m_root;
        root.removeFromParent();
        root.clear();
        const source = this.m_sourceState;
        if (!source || !source.visible || source.opacity < 1) {
            this.m_sourceState = { visible: true, opacity: 1 };
            this.m_host.setSourceState(this.id, this.m_sourceState);
        }
    }

    private fail(controller: AbortController, error: unknown): void {
        if (this.m_disposed || controller.signal.aborted) {
            return;
        }
        this.m_controller = undefined;
        this.m_status = "failed";
        this.m_error = toError(error);
        this.m_host.onProxyError(
            this.id,
            this.level.id,
            this.m_tile.type,
            this.m_tile.asset,
            this.m_error
        );
        this.m_host.requestUpdate();
    }
}

/** World AABB of a tile: `anchor + bounds` with identity rotation. */
export function worldBoundsOf(tile: HlodTileManifest): Box3 {
    const { anchor, bounds } = tile;
    return new Box3(
        new Vector3(
            anchor[0] + bounds.min[0],
            anchor[1] + bounds.min[1],
            anchor[2] + bounds.min[2]
        ),
        new Vector3(anchor[0] + bounds.max[0], anchor[1] + bounds.max[1], anchor[2] + bounds.max[2])
    );
}

/** Distance from a point to an axis-aligned box (0 when inside). */
export function distanceToBox(point: Vector3Like, box: Box3): number {
    const dx = Math.max(box.min.x - point.x, 0, point.x - box.max.x);
    const dy = Math.max(box.min.y - point.y, 0, point.y - box.max.y);
    const dz = Math.max(box.min.z - point.z, 0, point.z - box.max.z);
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function clampOpacity(opacity: number): number {
    if (!Number.isFinite(opacity)) {
        return 0;
    }
    return Math.min(1, Math.max(0, opacity));
}

function toError(value: unknown): Error {
    if (value instanceof Error) {
        return value;
    }
    return new Error(String(value));
}
