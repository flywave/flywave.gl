/* Copyright (C) 2025 flywave.gl contributors */

import { type GeoBox, type Projection } from "@flywave/flywave-geoutils";
import { type MapView, MapViewEventNames } from "@flywave/flywave-mapview";
import { type ITilesRenderer } from "@flywave/flywave-mapview/ITilesRenderer";
import {
    type Camera,
    type Intersection,
    type Raycaster,
    Matrix4,
    Object3D,
    Vector2,
    Vector3
} from "three/webgpu";

import { type ITile, type Tile, type TileInternal } from "./base/Tile";
import { type Tiles3DTileContent } from "./loader";
import { type Observe3DTileChange } from "./ObserveTileChange";
import { TilesRenderer as ThreeTilesRenderer } from "./renderer/TilesRenderer";

// Scratch vector for saving/restoring the caller's ray origin.
const _savedRayOrigin = new Vector3();

// Scratch vector for reading the render target size without allocating.
const _signatureSize = new Vector2();

/**
 * Runtime-readable counters for the per-frame update-skip decision. The same
 * object instance is returned on every read (no per-frame allocation).
 */
export interface TilesRendererUpdateSkipStats {
    /** Frames in which the full tileset update ran. */
    ran: number;
    /** Frames in which the update was skipped because no input had changed. */
    skipped: number;
    /** Signature component (or "first-frame"/"no-root") behind the last miss. */
    lastMissReason: string;
}

/**
 * Snapshot of every non-matrix value `TilesRenderer.update()` consumes. Camera
 * matrices are packed into a typed array separately so a static camera yields
 * an identical snapshot without allocating objects each frame.
 */
interface UpdateSignatureState {
    cameraCount: number;
    canvasWidth: number;
    canvasHeight: number;
    pixelRatio: number;
    errorTarget: number;
    errorThreshold: number;
    maxDepth: number;
    displayActiveTiles: boolean;
    autoDisableRendererCulling: boolean;
    shadowCastErrorThreshold: number;
    castShadow: boolean;
    receiveShadow: boolean;
    wireframe: boolean;
    debugBoundingVolume: boolean;
    pointSize: number;
    matrixTransformCallback: unknown;
    preprocessURL: unknown;
    lruMinSize: number;
    lruMaxSize: number;
    lruMinBytesSize: number;
    lruMaxBytesSize: number;
    lruUnloadPercent: number;
    lruAutoMarkUnused: boolean;
    lruCachedBytes: number;
    lruComputeMemoryUsage: unknown;
    lruUnloadPriority: unknown;
    downloadMaxJobs: number;
    parseMaxJobs: number;
    processNodeMaxJobs: number;
    downloadPriority: unknown;
    parsePriority: unknown;
    processNodePriority: unknown;
    downloadScheduled: boolean;
    parseScheduled: boolean;
    processNodeScheduled: boolean;
    queuesRunning: boolean;
    statsQueued: number;
    statsDownloading: number;
    statsParsing: number;
    statsFailed: number;
    statsInCache: number;
    activeTileCount: number;
    visibleTileCount: number;
    usedTileCount: number;
    contentVersion: number;
}

function createUpdateSignature(): UpdateSignatureState {
    return {
        cameraCount: 0,
        canvasWidth: 0,
        canvasHeight: 0,
        pixelRatio: 0,
        errorTarget: 0,
        errorThreshold: 0,
        maxDepth: 0,
        displayActiveTiles: false,
        autoDisableRendererCulling: false,
        shadowCastErrorThreshold: 0,
        castShadow: false,
        receiveShadow: false,
        wireframe: false,
        debugBoundingVolume: false,
        pointSize: 0,
        matrixTransformCallback: null,
        preprocessURL: null,
        lruMinSize: 0,
        lruMaxSize: 0,
        lruMinBytesSize: 0,
        lruMaxBytesSize: 0,
        lruUnloadPercent: 0,
        lruAutoMarkUnused: false,
        lruCachedBytes: 0,
        lruComputeMemoryUsage: null,
        lruUnloadPriority: null,
        downloadMaxJobs: 0,
        parseMaxJobs: 0,
        processNodeMaxJobs: 0,
        downloadPriority: null,
        parsePriority: null,
        processNodePriority: null,
        downloadScheduled: false,
        parseScheduled: false,
        processNodeScheduled: false,
        queuesRunning: false,
        statsQueued: 0,
        statsDownloading: 0,
        statsParsing: 0,
        statsFailed: 0,
        statsInCache: 0,
        activeTileCount: 0,
        visibleTileCount: 0,
        usedTileCount: 0,
        contentVersion: -1
    };
}

const UPDATE_SIGNATURE_KEYS: ReadonlyArray<keyof UpdateSignatureState> = [
    "cameraCount",
    "canvasWidth",
    "canvasHeight",
    "pixelRatio",
    "errorTarget",
    "errorThreshold",
    "maxDepth",
    "displayActiveTiles",
    "autoDisableRendererCulling",
    "shadowCastErrorThreshold",
    "castShadow",
    "receiveShadow",
    "wireframe",
    "debugBoundingVolume",
    "pointSize",
    "matrixTransformCallback",
    "preprocessURL",
    "lruMinSize",
    "lruMaxSize",
    "lruMinBytesSize",
    "lruMaxBytesSize",
    "lruUnloadPercent",
    "lruAutoMarkUnused",
    "lruCachedBytes",
    "lruComputeMemoryUsage",
    "lruUnloadPriority",
    "downloadMaxJobs",
    "parseMaxJobs",
    "processNodeMaxJobs",
    "downloadPriority",
    "parsePriority",
    "processNodePriority",
    "downloadScheduled",
    "parseScheduled",
    "processNodeScheduled",
    "queuesRunning",
    "statsQueued",
    "statsDownloading",
    "statsParsing",
    "statsFailed",
    "statsInCache",
    "activeTileCount",
    "visibleTileCount",
    "usedTileCount",
    "contentVersion"
];

// Events dispatched by the base/renderer whenever state `update()` consumes
// changes. Listening to them keeps the skip decision in sync without wrapping
// every internal mutation.
const CONTENT_CHANGE_EVENTS: readonly string[] = [
    "needs-update",
    "load-content",
    "load-model",
    "load-tile-set",
    "load-error",
    "tiles-load-start",
    "tiles-load-end",
    "tile-download-start",
    "dispose-model",
    "tile-visibility-change",
    "add-camera",
    "delete-camera",
    "camera-resolution-change"
];

/**
 * Event name for TilesRenderer update events
 */
export const TilesRendererUpdateEvent = "update";

/**
 * Event name for root node loaded events
 */
export const TilesRendererRootOnLoadedEvent = "onRootNodeLoaded";

/**
 * Configuration options for the TilesRenderer
 */
export interface TilesRendererOptions {
    /**
     * The URL to the 3D Tiles tileset.json file
     */
    url: string;

    /**
     * Optional HTTP headers for tile requests
     */
    headers?: HeadersInit;

    /**
     * Transform matrix for the tileset
     */
    transform?: Matrix4;

    /**
     * Whether to enable debug visualization of bounding volumes
     */
    debugBoundingVolume?: boolean;

    /**
     * Size of points in the point cloud
     */
    pointSize?: number;

    /**
     * Whether to cast shadows for loaded tile meshes.
     *
     * @default false
     */
    castShadow?: boolean;

    /**
     * Whether to receive shadows for loaded tile meshes.
     *
     * @default false
     */
    receiveShadow?: boolean;

    /**
     * Whether loaded tile meshes render as wireframe — for inspecting the
     * model's mesh structure.
     *
     * @default false
     */
    wireframe?: boolean;

    /**
     * Maximum number of concurrent tile content downloads. Aligned with
     * Cesium's RequestScheduler.maximumRequestsPerServer. Values that are not
     * finite or not positive are ignored.
     *
     * @default 18
     */
    maxConcurrentRequests?: number;
}

/**
 * 3D Tiles renderer that integrates with flywave.gl's MapView system
 *
 * This class extends the base Three.js TilesRenderer to provide integration
 * with flywave.gl's MapView, including:
 * - MapView camera integration
 * - Scene management
 * - Raycasting for picking
 * - Tile lifecycle management
 * - Geographic extent calculation
 * - Debug visualization support
 */
export class TilesRenderer extends ThreeTilesRenderer implements ITilesRenderer {
    private observeTileChange?: Observe3DTileChange[] = [];
    private rootTile?: ITile;
    public object: Object3D;
    private geoExtent?: GeoBox;
    private mapView?: MapView;

    // Per-frame update-skip state. Snapshots and matrix buffers are reused so
    // taking a signature never allocates after the first frame.
    private readonly m_prevSignature = createUpdateSignature();
    private readonly m_currSignature = createUpdateSignature();
    private m_hasSignature = false;
    private m_prevMatrices = new Float64Array(0);
    private m_currMatrices = new Float64Array(0);
    private m_contentVersion = 0;
    private readonly m_updateStats: TilesRendererUpdateSkipStats = {
        ran: 0,
        skipped: 0,
        lastMissReason: "none"
    };
    private readonly m_onContentChanged = (): void => {
        this.m_contentVersion++;
    };

    /**
     * Creates a new TilesRenderer instance
     * @param options - Configuration options for the renderer
     */
    constructor(private readonly options: TilesRendererOptions) {
        super(options.url);

        this.fetchOptions.headers = options.headers;

        // Concurrent download cap override; the base default (18) matches
        // Cesium's per-server limit. There is one download queue per tileset,
        // so this behaves like Cesium's maximumRequestsPerServer.
        const maxConcurrentRequests = options.maxConcurrentRequests;
        if (
            maxConcurrentRequests !== undefined &&
            Number.isFinite(maxConcurrentRequests) &&
            maxConcurrentRequests > 0
        ) {
            this.downloadQueue.maxJobs = maxConcurrentRequests;
        }

        this.object = new Object3D();

        this.object.add(this.group);
        this.errorTarget = 100;

        // Set debug visualization option
        this.debugBoundingVolume = options.debugBoundingVolume || false;

        // Set point size option
        this.pointSize = options.pointSize || 0.5;

        // Set cast shadow option
        this.castShadow = options.castShadow ?? false;
        this.receiveShadow = options.receiveShadow ?? false;
        this.wireframe = options.wireframe ?? false;
    }

    protected get dracoPath() {
        return this.mapView?.uriResolver.resolveUri("resources/libs/draco");
    }

    /**
     * Performs the actual update of the 3D tiles
     * This method is called internally by the update() method
     */
    protected doUpdate() {
        const cameras = this.cameras;

        if (cameras.length === 0) {
            // console.warn("TilesRenderer: no cameras defined. Cannot update 3d tiles.");
            return;
        }

        super.update();

        this.activeTiles.forEach(tile => {
            if (tile.cached.boundingVolume.region) {
                if (!this.geoExtent) {
                    this.geoExtent = tile.cached.boundingVolume.region.clone();
                }
                this.geoExtent = this.geoExtent.merge(tile.cached.boundingVolume.region);
            }
        });
    }

    /**
     * Reads every non-matrix input that `update()` consumes into `target`.
     * Values are either signature components here or watched by the content
     * version (see CONTENT_CHANGE_EVENTS and the mutator overrides below).
     */
    private readUpdateSignature(target: UpdateSignatureState): void {
        const renderer = this.mapView?.renderer;
        const size = renderer ? renderer.getSize(_signatureSize) : _signatureSize.set(0, 0);

        target.cameraCount = this.cameras.length;
        target.canvasWidth = size.x;
        target.canvasHeight = size.y;
        target.pixelRatio = renderer ? renderer.getPixelRatio() : 0;

        target.errorTarget = this.errorTarget;
        target.errorThreshold = this.errorThreshold;
        target.maxDepth = this.maxDepth;
        target.displayActiveTiles = this.displayActiveTiles;
        target.autoDisableRendererCulling = this.autoDisableRendererCulling;
        target.shadowCastErrorThreshold = this.shadowCastErrorThreshold;
        target.castShadow = this.castShadow;
        target.receiveShadow = this.receiveShadow;
        target.wireframe = this.wireframe;
        target.debugBoundingVolume = this.debugBoundingVolume;
        target.pointSize = this.pointSize;
        target.matrixTransformCallback = this.matrixTransformCallback;
        target.preprocessURL = this.preprocessURL;

        const lru = this.lruCache;
        target.lruMinSize = lru.minSize;
        target.lruMaxSize = lru.maxSize;
        target.lruMinBytesSize = lru.minBytesSize;
        target.lruMaxBytesSize = lru.maxBytesSize;
        target.lruUnloadPercent = lru.unloadPercent;
        target.lruAutoMarkUnused = lru.autoMarkUnused;
        target.lruCachedBytes = lru.cachedBytes;
        target.lruComputeMemoryUsage = lru.computeMemoryUsageCallback;
        target.lruUnloadPriority = lru.unloadPriorityCallback;

        const download = this.downloadQueue;
        const parse = this.parseQueue;
        const processNode = this.processNodeQueue;
        target.downloadMaxJobs = download.maxJobs;
        target.parseMaxJobs = parse.maxJobs;
        target.processNodeMaxJobs = processNode.maxJobs;
        target.downloadPriority = download.priorityCallback;
        target.parsePriority = parse.priorityCallback;
        target.processNodePriority = processNode.priorityCallback;
        target.downloadScheduled = download.scheduled;
        target.parseScheduled = parse.scheduled;
        target.processNodeScheduled = processNode.scheduled;
        target.queuesRunning = download.running || parse.running || processNode.running;

        const stats = this.stats;
        target.statsQueued = stats.queued;
        target.statsDownloading = stats.downloading;
        target.statsParsing = stats.parsing;
        target.statsFailed = stats.failed;
        target.statsInCache = stats.inCache;

        target.activeTileCount = this.activeTiles.size;
        target.visibleTileCount = this.visibleTiles.size;
        target.usedTileCount = this.usedSet.size;

        target.contentVersion = this.m_contentVersion;
    }

    /**
     * Packs each tracked camera's matrixWorld and projectionMatrix elements
     * into `m_currMatrices`. At WillRender these are un-jittered — TAA applies
     * its jitter later, inside the render pipeline — so they are exactly the
     * matrices `update()` reads.
     */
    private readCameraMatrices(): void {
        const cameras = this.cameras;
        for (let i = 0, l = cameras.length; i < l; i++) {
            const camera = cameras[i];
            const world = camera.matrixWorld.elements;
            const projection = camera.projectionMatrix.elements;
            const offset = i * 32;
            for (let j = 0; j < 16; j++) {
                this.m_currMatrices[offset + j] = world[j];
                this.m_currMatrices[offset + 16 + j] = projection[j];
            }
        }
    }

    /**
     * Conservative skip decision: run `update()` unless nothing it reads has
     * changed and nothing is in flight. On any doubt the caller runs the update
     * (today's behaviour).
     */
    private shouldSkipUpdate(): boolean {
        const stats = this.m_updateStats;
        if (!this.m_hasSignature) {
            stats.lastMissReason = "first-frame";
            return false;
        }

        // A missing root means the base update still has to load or retry it.
        if (this.root === null) {
            stats.lastMissReason = "no-root";
            return false;
        }

        const matrixCount = this.cameras.length * 32;
        if (this.m_prevMatrices.length !== matrixCount) {
            stats.lastMissReason = "camera-count";
            return false;
        }

        const curr = this.m_currSignature;
        this.readUpdateSignature(curr);
        this.readCameraMatrices();

        if (
            curr.queuesRunning ||
            curr.downloadScheduled ||
            curr.parseScheduled ||
            curr.processNodeScheduled ||
            curr.statsQueued > 0 ||
            curr.statsDownloading > 0 ||
            curr.statsParsing > 0
        ) {
            stats.lastMissReason = "in-flight";
            return false;
        }

        const prev = this.m_prevSignature;
        for (const key of UPDATE_SIGNATURE_KEYS) {
            if (prev[key] !== curr[key]) {
                stats.lastMissReason = key;
                return false;
            }
        }

        for (let i = 0; i < matrixCount; i++) {
            if (this.m_prevMatrices[i] !== this.m_currMatrices[i]) {
                stats.lastMissReason = "camera-matrix";
                return false;
            }
        }

        stats.skipped++;
        return true;
    }

    /** Refreshes the stored snapshot right after a real `update()` run. */
    private storeUpdateSignature(): void {
        this.readUpdateSignature(this.m_prevSignature);
        const matrixCount = this.cameras.length * 32;
        if (this.m_prevMatrices.length !== matrixCount) {
            this.m_prevMatrices = new Float64Array(matrixCount);
            this.m_currMatrices = new Float64Array(matrixCount);
        }
        this.readCameraMatrices();
        this.m_prevMatrices.set(this.m_currMatrices);
        this.m_hasSignature = true;
    }

    /**
     * Forces the next WillRender to run the full tileset update even when the
     * captured signature is unchanged. Call this after mutating tile state via
     * a reference the engine cannot observe (for example editing a tile's
     * cached transform, or changing a queue priority callback in place). It
     * only influences the skip decision — it never changes what `update()`
     * does, and the public `update()` semantics stay untouched.
     */
    invalidate(): void {
        this.m_contentVersion++;
    }

    /**
     * Runtime-readable skip counters for verification. The same mutable object
     * is returned on every call so reading it never allocates.
     */
    getUpdateSkipStats(): TilesRendererUpdateSkipStats {
        return this.m_updateStats;
    }

    /**
     * Sets the visibility of the 3D tiles
     * @param visible - Whether the tiles should be visible
     */
    setVisible(visible: boolean) {
        this.object.visible = visible;
        this.m_contentVersion++;
    }

    /**
     * Updates the 3D tiles renderer
     * This method should be called every frame to update the tiles
     */
    update(): void {
        if (this.object.visible && !this.mapView?.lockVisibleTileSet) this.doUpdate();
    }

    override setCamera(camera: Camera): boolean {
        const added = super.setCamera(camera);
        if (added) this.m_contentVersion++;
        return added;
    }

    override deleteCamera(camera: Camera): boolean {
        const removed = super.deleteCamera(camera);
        if (removed) this.m_contentVersion++;
        return removed;
    }

    override setResolution(camera: Camera, xOrVec: number | Vector2, y?: number): boolean {
        const result = super.setResolution(camera, xOrVec, y);
        this.m_contentVersion++;
        return result;
    }

    override setPointSize(size: number): void {
        super.setPointSize(size);
        this.m_contentVersion++;
    }

    override resetFailedTiles(): void {
        super.resetFailedTiles();
        this.m_contentVersion++;
    }

    override setTileVisible(tile: Tile, visible: boolean): void {
        super.setTileVisible(tile, visible);
        this.m_contentVersion++;
    }

    /**
     * Gets the maximum geometry height of the tileset
     * @returns The maximum geometry height in meters
     */
    getMaxGeometryHeight(): number {
        if (this.geoExtent) {
            return this.geoExtent.maxAltitude;
        }
        return 0;
    }

    /**
     * Gets the minimum geometry height of the tileset
     * @returns The minimum geometry height in meters
     */
    getMinGeometryHeight(): number {
        if (this.geoExtent) {
            return this.geoExtent.minAltitude;
        }
        return 0;
    }

    /**
     * Connects the renderer to a MapView
     * @param mapView - The MapView instance to connect to
     */
    connectMapView(mapView: MapView) {
        this.mapView = mapView;
        this.setCamera(mapView.camera);
        this.setResolutionFromRenderer(mapView.camera, mapView.renderer);
        mapView.addEventListener(MapViewEventNames.WillRender, this.update3DTileSource);
        CONTENT_CHANGE_EVENTS.forEach(eventName => {
            this.addEventListener(eventName, this.m_onContentChanged);
        });

        mapView.scene.add(this.object);
    }

    /**
     * Disconnects the renderer from the MapView
     */
    disconnectMapView() {
        if (this.mapView) {
            this.mapView.scene.remove(this.object);
            this.mapView.removeEventListener(MapViewEventNames.WillRender, this.update3DTileSource);
        }
        CONTENT_CHANGE_EVENTS.forEach(eventName => {
            this.removeEventListener(eventName, this.m_onContentChanged);
        });
    }

    /**
     * Gets the projection used by the connected MapView
     * @returns The projection or undefined if not connected
     */
    protected getProjection(): Projection {
        return this.mapView?.projection;
    }

    /**
     * Adds an observer for tile change events
     * @param observeTileChange - The observer to add
     */
    addObserveTileChange = (observeTileChange: Observe3DTileChange) => {
        this.observeTileChange.push(observeTileChange);
        this.activeTiles.forEach(tile => {
            observeTileChange.watchTileChange(tile, this.activeTiles, true);
        });
    };

    /**
     * Removes an observer for tile change events
     * @param observeTileChange - The observer to remove
     */
    removeObserveTileChange = (observeTileChange: Observe3DTileChange) => {
        this.observeTileChange = this.observeTileChange.filter(item => item !== observeTileChange);
        observeTileChange.dispose();
    };

    /**
     * Sets the active state of a tile
     * @param tile - The tile to update
     * @param active - Whether the tile should be active
     */
    setTileActive(tile: Tile, active: boolean): void {
        super.setTileActive(tile, active);
        this.m_contentVersion++;
        if (this.observeTileChange) {
            this.observeTileChange.forEach(item => {
                item.watchTileChange(tile, this.activeTiles, active);
            });
        }
    }

    /**
     * Performs raycasting for picking and camera collision.
     *
     * Contract: the caller's ray only needs a correct DIRECTION (cast from
     * the camera through the target pixel) — the origin's coordinate frame
     * is not trusted. PickHandler passes an RTE ray (origin at the world
     * origin), MapControls/MapViewUtils pass geo rays (origin at the geo
     * camera, large ECEF coordinates); direction is frame-invariant, so the
     * origin is simply rebuilt at the render-space origin (= the eye, where
     * the camera-relative scene content expects it). Output points are in
     * render space; consumers translate with `.add(camera.position)` when
     * they need geo coordinates.
     */
    raycast = (raycaster: Raycaster, intersects: Intersection[]): void => {
        if (this.mapView == null) return;
        const savedOrigin = _savedRayOrigin.copy(raycaster.ray.origin);
        raycaster.ray.origin.set(0, 0, 0);
        try {
            super.raycast(raycaster, intersects);
        } catch {
            // Swallow raycast errors (matches previous behaviour).
        } finally {
            raycaster.ray.origin.copy(savedOrigin);
        }
    };

    /**
     * Update callback for the 3D tile source
     * This method is called every frame to update the tile positions
     */
    private readonly update3DTileSource = (): void => {
        // RTE iron rule: re-anchor at -camera.position every frame. copy() then
        // negate() is bit-identical to clone().negate() without the allocation.
        this.object.position.copy(this.mapView.camera.position).negate();

        // Keep the event chain unconditional; only the tileset update is
        // skippable, and only when no input it reads has changed.
        if (!this.shouldSkipUpdate()) {
            this.update();
            this.storeUpdateSignature();
            this.m_updateStats.ran++;
        }
        this.dispatchEvent({ type: TilesRendererUpdateEvent });
    };

    /**
     * Gets the bounding volume region of the root tile
     * @returns Promise that resolves to the GeoBox of the root tile's bounding volume
     */
    async getRootTileBoundingVolumeRegion(): Promise<GeoBox> {
        const tile = await this.getRootTile();
        if (!tile || !tile.cached.boundingVolume.region) return;

        return tile.cached.boundingVolume.region;
    }

    private readyPromise: Promise<ITile> | null = null;
    private readyPromiseResolve: ((value: ITile) => void) | null = null;

    /**
     * Gets the root tile of the tileset
     * @returns Promise that resolves to the root tile
     */
    getRootTile(): Promise<ITile> {
        if (this.rootTile) {
            return Promise.resolve(this.rootTile);
        } else {
            if (!this.readyPromise) {
                this.readyPromise = new Promise<ITile>(resolve => {
                    this.readyPromiseResolve = resolve;
                });
            }
            return this.readyPromise;
        }
    }

    /**
     * Pre-processes a tile node during loading
     * @param tile - The tile to preprocess
     * @param tileSetDir - The directory of the tileset
     * @param parentTile - The parent tile or null if this is the root
     */
    preprocessNode(tile: TileInternal, tileSetDir: string, parentTile: TileInternal | null): void {
        this.m_contentVersion++;
        if (!parentTile) {
            this.dispatchEvent({ type: TilesRendererRootOnLoadedEvent });
            this.rootTile = tile;

            if (this.options.transform)
                new Matrix4()
                    .fromArray(this.rootTile.transform || new Matrix4().toArray())
                    .multiply(this.options.transform)
                    .toArray(this.rootTile.transform);
            if (this.readyPromiseResolve) this.readyPromiseResolve(tile);
        }

        super.preprocessNode(tile, tileSetDir, parentTile);

        this.mapView.update();
    }

    /**
     * Parses a tile during loading
     * @param metadata - The tile metadata
     * @param tile - The tile to parse
     * @param extension - The file extension
     * @param uri - The URI of the tile
     * @param abortSignal - Signal to abort the parsing
     * @returns Promise that resolves when parsing is complete
     */
    async parseTile(
        metadata: Tiles3DTileContent,
        tile: Tile,
        extension: string,
        uri: string,
        abortSignal: AbortSignal
    ): Promise<void> {
        await super.parseTile(metadata, tile, extension, uri, abortSignal);
        this.m_contentVersion++;
        this.mapView.update();
    }

    /**
     * Forget on eviction: notify observers to clean up their registrations for
     * this tile (dedup uri / batch material / features). The first activation
     * after the tile is re-parsed re-applies batch materials — for a brand-new
     * mesh this is the first mount and never touches already-mounted materials
     * (the "zero-op render path" iron rule, see references/3dtile-styling.md),
     * while also keeping m_appliedMaterials from growing unboundedly as tiles
     * are evicted.
     * @param tile - The tile being disposed from the cache
     */
    disposeTile(tile: any): void {
        super.disposeTile(tile);
        this.m_contentVersion++;
        this.observeTileChange.forEach(item => {
            item.onTileDisposed(tile);
        });
    }

    /**
     * Disposes of the renderer and cleans up resources
     */
    dispose(): void {
        this.mapView.removeEventListener(MapViewEventNames.WillRender, this.update3DTileSource);
        CONTENT_CHANGE_EVENTS.forEach(eventName => {
            this.removeEventListener(eventName, this.m_onContentChanged);
        });
        super.dispose();
    }
}
