/* Copyright (C) 2025 flywave.gl contributors */

import {
    type FlatTheme,
    type ITranslucentLayerConfig,
    type Style,
    type Theme
} from "@flywave/flywave-datasource-protocol";
import {
    type GeoBox,
    type TileKey,
    quadTreeSubdivisionScheme,
    TilingScheme,
    webMercatorProjection
} from "@flywave/flywave-geoutils";
import {
    type DataSourceOptions,
    type ICameraCollidable,
    type MapView,
    DataSource,
    Tile
} from "@flywave/flywave-mapview";
import { type IntersectParams } from "@flywave/flywave-mapview/IntersectParams";
import { ThemeLoader } from "@flywave/flywave-mapview/ThemeLoader";
import {
    type Intersection,
    type Material,
    type MaterialParameters,
    type Matrix4,
    type Raycaster,
    Object3D
} from "three/webgpu";

import type { Tile as InternalTile } from "./base/Tile";
import {
    acquireGaussianSplatRenderer,
    releaseGaussianSplatRenderer,
    sceneHasGaussianSplat
} from "./GaussianSplatRendererManager";
import { type ITile } from "./ObserveTileChange";
import { type MatrixTransformCallback } from "./renderer/TilesRenderer";
import { type CustomAttributeConfig, Tiles3DStyleWatcher } from "./theme/Tiles3DStyleWatcher";
import { type TilesRendererOptions, TilesRenderer } from "./TilesRenderer";

interface TileExtraTheme {
    /**
     * Custom material parameters to be applied to 3D Tiles meshes.
     *
     * @remarks
     * These parameters are used when creating materials for 3D Tiles batched meshes.
     * They allow customization of visual properties like color, roughness, metalness, etc.
     *
     * @see {@link @flywave/flywave-3dtile-datasource#B3DMBatchMaterial}
     */
    materialParameters?: MaterialParameters;

    /**
     * Callback function invoked before rendering 3D Tiles meshes.
     *
     * @remarks
     * This function is called on each render frame for 3D Tiles meshes, allowing for
     * dynamic updates to material properties based on render context such as camera position,
     * lighting conditions, or animation progress.
     *
     * @see {@link https://threejs.org/docs/#api/en/core/Object3D.onBeforeRender|THREE.Object3D.onBeforeRender}
     */
    onMatrialRender?: Material["onBeforeRender"];

    /**
     * Post-processing effects configuration for 3D Tiles.
     *
     * @remarks
     * This property allows customization of post-processing effects applied to 3D Tiles.
     * It provides options to enable and configure effects like translucent depth.
     */
    postEffects?: {
        /**
         * Bloom effect configuration.
         *
         * @remarks
         * This effect enhances the visual quality of 3D Tiles by
         * reducing noise and improving the visibility of details.
         */
        bloom?: {
            enabled: boolean;
        };
        /**
         * Translucent depth effect configuration.
         *
         * @remarks
         * This effect enhances the visual quality of translucent 3D objects by
         * properly handling their depth rendering.
         */
        translucentDepth?: {
            /**
             * Enable or disable the translucent depth effect.
             */
            enabled: boolean;
        } & ITranslucentLayerConfig;
    };
}

// Optional: define separate types for the internal tile3DRender structures so they can be reused
export type FlatThemeExtra = TileExtraTheme & FlatTheme;
export type ThemeExtra = TileExtraTheme & Theme;

/**
 * Configuration options for batch animation effects
 */
export interface BatchAnimation {
    /**
     * Animation easing function
     * @default "linear"
     */
    easing?: "linear" | "ease-in" | "ease-out" | "ease-in-out";

    /**
     * Animation duration in milliseconds
     */
    duration: number;
}

/**
 * Configuration options for the TileRenderDataSource
 */
export interface TileRenderDataSourceOptions extends DataSourceOptions {
    /**
     * The URL to the 3D Tiles tileset.json file
     */
    url: string;

    /**
     * Transform matrix for server data
     */
    transform?: Matrix4;

    /**
     * Optional HTTP headers for tile requests
     */
    headers?: HeadersInit;

    /**
     * Whether to enable debug visualization
     */
    enableDebug?: boolean;

    /**
     * Custom tiling scheme. Defaults to Web Mercator.
     */
    tilingScheme?: TilingScheme;

    /**
     * Maximum number of concurrent tile content downloads for this data
     * source's download queue. Aligned with Cesium's per-server semantics.
     *
     * @default 18
     */
    maxConcurrentRequests?: number;

    /**
     * Error threshold for level-of-detail calculations
     */
    errorTarget?: number;

    /**
     * Custom attribute configuration for batch tables
     */
    customAttributeConfig?: CustomAttributeConfig;

    /**
     * 3D Tiles batch animation configuration
     */
    animation?: BatchAnimation;

    /**
     * Whether to enable debug visualization of bounding volumes
     */
    debugBoundingVolume?: boolean;

    /**
     * Matrix transformation callback that can be applied to transformMatrix
     */
    matrixTransformCallback?: MatrixTransformCallback;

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
     * Adaptive shadow LOD by VISIBLE SIZE in screen pixels: a tile casts
     * shadows only when its bounding sphere (diameter as the objective
     * geometricError, independent of dataset-declared values) subtends at
     * least this many pixels. Big visible objects cast, small/far ones are
     * skipped to save shadow-map draw calls.
     * Only effective when `castShadow: true`.
     *
     * @default 0 (disabled — all tiles cast)
     */
    shadowCastErrorThreshold?: number;

    /**
     * Per-datasource post-processing effects configuration.
     *
     * @remarks
     * Allows enabling bloom for tiles in this specific data source.
     * Unlike the global theme postEffects, this only affects tiles
     * loaded by this data source. If not set, falls back to the theme's postEffects.
     */
    postEffects?: {
        bloom?: {
            enabled: boolean;
        };
    };

    /**
     * Whether this data source participates in camera collision detection.
     * When enabled, the camera controller and map center calculation will
     * raycast against this data source for ground clamping and zoom hit-point.
     *
     * @default false
     */
    enableCameraCollision?: boolean;
}

const tempObject = new Object3D();
class RootTile extends Tile {
    constructor(tileKey: TileKey, dataSource: TileRenderDataSource) {
        super(dataSource, tileKey);
        this.objects.push(tempObject);

        this["m_maxGeometryHeight"] = 1;
        this["m_minGeometryHeight"] = -1;
    }

    raycast(rayCaster: Raycaster, intersects: Intersection[], recursive?: boolean): void {
        (this.dataSource as TileRenderDataSource).raycast(rayCaster, intersects);
    }
}

/**
 * A DataSource implementation for rendering 3D Tiles datasets in flywave.gl
 *
 * This class integrates the 3D Tiles renderer with flywave.gl's MapView system,
 * providing seamless loading and rendering of 3D Tiles content with support for
 * styling, animation, and interaction.
 *
 * The data source handles:
 * - Loading and parsing of 3D Tiles tilesets
 * - Integration with flywave.gl's theme system for styling
 * - Batch rendering for efficient visualization of large datasets
 * - Raycasting and picking for user interaction
 * - Animation effects for batched features
 */
export class TileRenderDataSource extends DataSource implements ICameraCollidable {
    private readonly m_tilingScheme: TilingScheme;
    private readonly m_tilesRenderer: TilesRenderer;
    private readonly m_options: TileRenderDataSourceOptions;
    private m_isConnected: boolean = false;
    private m_attachedMapView?: MapView;
    private m_gaussianSplatAcquired = false;

    private readonly m_onSplatModelLoaded = (event: { scene?: Object3D }): void => {
        const mapView = this.m_attachedMapView;
        if (this.m_gaussianSplatAcquired || !mapView || !event.scene) {
            return;
        }
        if (!sceneHasGaussianSplat(event.scene)) {
            return;
        }

        this.m_gaussianSplatAcquired = true;
        acquireGaussianSplatRenderer(mapView)
            .then(() => {
                // The data source may have detached while the lite chunk was loading.
                if (!this.m_gaussianSplatAcquired || this.m_attachedMapView !== mapView) {
                    releaseGaussianSplatRenderer(mapView);
                }
            })
            .catch(error => {
                console.error("Failed to initialize Gaussian splat renderer", error);
                this.m_gaussianSplatAcquired = false;
            });
    };

    // Theme system related properties
    private m_currentTheme?: Theme;

    private readonly m_animation?: BatchAnimation;

    private m_styleWatcher?: Tiles3DStyleWatcher;

    /**
     * Creates a new TileRenderDataSource instance
     *
     * @param options - Configuration options for the data source
     */
    constructor(options: TileRenderDataSourceOptions) {
        super({
            name: "TileRenderDataSource",
            ...options,
            maxDataLevel: 0,
            minDataLevel: 0
        });

        this.m_options = options;
        this.m_tilingScheme = new TilingScheme(quadTreeSubdivisionScheme, webMercatorProjection);

        // Create the 3D Tiles renderer
        const rendererOptions: TilesRendererOptions = {
            url: options.url,
            headers: options.headers,
            transform: options.transform,
            debugBoundingVolume: options.debugBoundingVolume,
            castShadow: options.castShadow,
            receiveShadow: options.receiveShadow,
            wireframe: options.wireframe,
            maxConcurrentRequests: options.maxConcurrentRequests
        };

        this.m_tilesRenderer = new TilesRenderer(rendererOptions);

        if (options.shadowCastErrorThreshold !== undefined) {
            this.m_tilesRenderer.shadowCastErrorThreshold = options.shadowCastErrorThreshold;
        }

        // Set matrix transform callback if provided
        if (options.matrixTransformCallback) {
            this.m_tilesRenderer.matrixTransformCallback = options.matrixTransformCallback;
        }

        // Configure renderer settings
        if (options.errorTarget !== undefined) {
            this.m_tilesRenderer.errorTarget = options.errorTarget;
        }

        // Set up event listeners
        this.setupEventListeners();

        // Configure DataSource properties
        this.cacheable = false; // 3D Tiles handles its own caching
        this.enablePicking = true;
        this.allowOverlappingTiles = true;
        this.enableCameraCollision = options.enableCameraCollision ?? false;

        this.m_animation = options.animation;
    }

    /**
     * Gets the batch animation configuration
     */
    get animation() {
        return this.m_animation;
    }

    /**
     * Sets the visibility of the 3D Tiles content
     * @param visible - Whether the content should be visible
     */
    setVisible(visible: boolean) {
        this.m_tilesRenderer.setVisible(visible);
    }

    /**
     * Returns the tiling scheme used by this data source
     * @returns The tiling scheme
     */
    getTilingScheme(): TilingScheme {
        return this.m_tilingScheme;
    }

    /**
     * Gets a tile for the given tile key
     *
     * Note: 3D Tiles uses its own tile management system, so this method
     * returns undefined as tiles are managed internally by the TilesRenderer.
     *
     * @param tileKey - The tile key identifying the requested tile
     * @param delayLoad - Whether to delay loading the tile
     * @returns undefined as 3D Tiles manages its own tiles
     */
    getTile(tileKey: TileKey, delayLoad?: boolean): Tile | undefined {
        // 3D Tiles uses its own tile management system
        // The actual tile rendering is handled by the TilesRenderer
        return new RootTile(tileKey, this);
    }

    /**
     * Called when the data source is attached to a MapView
     * @returns Promise that resolves when connection is complete
     */
    async connect(): Promise<void> {
        if (this.m_isConnected) {
            return;
        }

        // Wait for the MapView to be available
        await this.waitForMapView();

        if (this.m_attachedMapView) {
            // Connect the tiles renderer to the map view
            this.m_tilesRenderer.connectMapView(this.m_attachedMapView);

            // Wait for the root tile to load to get geometry bounds
            await this.updateGeometryBounds();

            this.m_isConnected = true;

            // Request initial update
            this.requestUpdate();
        }
    }

    /**
     * Called when the data source is attached to a MapView
     * @param mapView - The MapView instance
     */
    attach(mapView: MapView): void {
        super.attach(mapView);
        this.m_attachedMapView = mapView;
    }

    /**
     * Called when the data source is detached from a MapView
     * @param mapView - The MapView instance
     */
    detach(mapView: MapView): void {
        if (this.m_isConnected) {
            this.m_tilesRenderer.disconnectMapView();
            this.m_isConnected = false;
        }

        this.releaseGaussianSplatRenderer();
        this.m_attachedMapView = undefined;
        super.detach(mapView);
    }

    /**
     * Disposes of the data source and cleans up resources
     */
    dispose(): void {
        if (this.m_isConnected) {
            this.m_tilesRenderer.disconnectMapView();
        }

        this.m_tilesRenderer.removeEventListener("load-model", this.m_onSplatModelLoaded);
        this.releaseGaussianSplatRenderer();

        // Clean up the tiles renderer
        this.m_tilesRenderer.dispose();

        super.dispose();
    }

    private releaseGaussianSplatRenderer(): void {
        if (this.m_gaussianSplatAcquired && this.m_attachedMapView) {
            releaseGaussianSplatRenderer(this.m_attachedMapView);
        }
        this.m_gaussianSplatAcquired = false;
    }

    /**
     * Returns whether the data source is ready to provide tiles
     * @returns True if the data source is ready
     */
    ready(): boolean {
        // Check if connected and tiles renderer is ready
        return this.m_isConnected && this.m_tilesRenderer.getRootTile() !== null;
    }

    /**
     * Apply the theme to this data source.
     *
     * This method integrates with flywave.gl's theme system to support
     * declarative styling of 3D Tiles content.
     *
     * @param theme - The Theme to be applied
     * @param languages - Optional languages for localization
     * @returns Promise that resolves when theme is applied
     */
    async setTheme(theme: ThemeExtra | FlatThemeExtra, languages?: string[]): Promise<void> {
        // Load and resolve theme using ThemeLoader
        let loadedTheme: ThemeExtra;

        if (typeof theme === "string" || !this.isThemeLoaded(theme)) {
            loadedTheme = await ThemeLoader.load(theme);
        } else {
            loadedTheme = theme as ThemeExtra;
        }
        // Store current theme
        this.m_currentTheme = loadedTheme;

        // Apply theme to existing tiles
        await this.applyThemeToExistingTiles();

        // Update languages if provided
        if (languages !== undefined) {
            this.setLanguages(languages);
        }

        // Clear tile cache to force re-rendering with new styles
        if (this.m_attachedMapView) {
            this.m_attachedMapView.clearTileCache(this.name);
        }

        // Request update
        this.requestUpdate();
    }

    /**
     * Layer id under which this source's meshes are registered in the
     * translucentDepth post effect (`Tiles3DStyleWatcher` uses its `observeId`).
     * Pass it to `mapRenderingManager.updateTranslucentLayer` to retune
     * `mixFactor` live without the `setTheme` tile-cache clear.
     */
    get translucentLayerId(): string | undefined {
        return this.m_styleWatcher?.observeId;
    }

    /**
     * Add a new style to the style set.
     *
     * @param style - The style to add.
     * @returns The added style with generated identifier if needed.
     */
    addStyle(style: Style): Style {
        return this.m_styleWatcher.addStyle(style);
    }

    /**
     * Remove style by its identifier.
     *
     * @param id - The style identifier.
     * @returns `true` if style was found and removed, `false` otherwise.
     */
    removeStyleById(id: string): boolean {
        return this.m_styleWatcher.removeStyleById(id);
    }

    /**
     * Update style properties by its identifier.
     *
     * @param id - The style identifier.
     * @param updates - The style properties to update.
     * @returns `true` if style was found and updated, `false` otherwise.
     */
    updateStyleById(id: string, updates: Partial<Style>): boolean {
        if (!this.m_styleWatcher) return false;
        return this.m_styleWatcher.updateStyleById(id, updates);
    }

    /**
     * Sets the theme from the base theme.
     *
     * This method is used to set the theme from the base theme.
     *
     * @param theme - The base theme to be applied
     * @param languages - Optional languages for localization
     * @returns Promise that resolves when theme is applied
     */
    async setThemeFromBase(theme: Theme, languages?: string[]): Promise<void> {
        await this.setTheme(
            this.m_currentTheme ? ThemeLoader["mergeThemes"](theme, this.m_currentTheme) : theme,
            languages
        );
    }

    /**
     * Gets the 3D Tiles renderer instance
     * @returns The TilesRenderer instance
     */
    get tilesRenderer(): TilesRenderer {
        return this.m_tilesRenderer;
    }

    /**
     * Gets the geographic extent of the tileset
     * @returns Promise that resolves to the GeoBox extent or undefined
     */
    async getGeoExtent(): Promise<GeoBox | undefined> {
        try {
            return await this.m_tilesRenderer.getRootTileBoundingVolumeRegion();
        } catch (error) {
            // console.warn("Failed to get geo extent:", error);
            return undefined;
        }
    }

    /**
     * Sets up event listeners for the tiles renderer
     */
    private setupEventListeners(): void {
        // Listen for tile updates
        this.m_tilesRenderer.addEventListener("update", () => {
            this.requestUpdate();
            this.updateGeometryBounds();
        });

        // Listen for root tile loaded
        this.m_tilesRenderer.addEventListener("onRootNodeLoaded", () => {
            this.requestUpdate();
        });

        // Create the shared gaussian-splat-lite renderer on first Gaussian splat content.
        this.m_tilesRenderer.addEventListener("load-model", this.m_onSplatModelLoaded);
    }

    /**
     * Waits for the MapView to be available
     * @returns Promise that resolves when MapView is available
     */
    private async waitForMapView(): Promise<void> {
        await new Promise<void>(resolve => {
            const checkMapView = () => {
                if (this.m_attachedMapView) {
                    resolve();
                } else {
                    setTimeout(checkMapView, 10);
                }
            };
            checkMapView();
        });
    }

    /**
     * Updates the geometry bounds based on the loaded tileset
     * @returns Promise that resolves when bounds are updated
     */
    private updateGeometryBounds(): void {
        try {
            const maxHeight = this.m_tilesRenderer.getMaxGeometryHeight();
            const minHeight = this.m_tilesRenderer.getMinGeometryHeight();

            if (maxHeight > 0) {
                this.maxGeometryHeight = maxHeight;
            }

            if (minHeight < 0) {
                this.minGeometryHeight = minHeight;
            }
        } catch (error) {
            // console.warn("Failed to update geometry bounds:", error);
        }
    }

    /**
     * Requests an update of the MapView
     */
    requestUpdate(): void {
        this.dispatchEvent({
            type: "update"
        });
    }

    /**
     * Check if theme is fully loaded
     * @param theme - The theme to check
     * @returns True if the theme is fully loaded
     */
    private isThemeLoaded(theme: any): boolean {
        return theme.extends === undefined && !Array.isArray(theme.styles);
    }

    /**
     * Apply theme to existing loaded tiles
     * @returns Promise that resolves when theme is applied
     */
    private async applyThemeToExistingTiles(): Promise<void> {
        if (!this.m_isConnected) {
            return;
        }

        if (!this.m_styleWatcher) {
            // Set up the style watcher to handle future tile loads
            this.setupStyleWatcher();
        } else {
            this.m_styleWatcher.updateTheme(this.m_currentTheme as Theme);
        }
    }

    /**
     * Set up style watcher for newly loaded tiles
     */
    private setupStyleWatcher(): void {
        if (!this.m_styleWatcher) {
            // Create a style watcher that applies styles to tiles as they load
            // Select style set and 3D Tiles configuration through styleSetName
            const styleWatcher = new Tiles3DStyleWatcher(
                this.m_currentTheme,
                this.styleSetName,
                this.mapView.mapRenderingManager,
                this.m_options.customAttributeConfig,
                this.m_animation,
                this.m_options.postEffects
            );
            // Add the watcher to the tiles renderer
            // Note: This requires ObserveTileChange interface
            if (this.m_tilesRenderer.addObserveTileChange) {
                this.m_tilesRenderer.addObserveTileChange(styleWatcher);
            }

            this.m_styleWatcher = styleWatcher;
        }
    }

    /**
     * Performs raycasting for picking operations
     * @param raycaster - The raycaster to use
     * @param intersections - Array to store intersection results
     */
    raycast(raycaster: Raycaster, intersections: Intersection[]): void {
        this.m_tilesRenderer.raycast(raycaster, intersections);
    }

    /**
     * Returns the batch-table properties for the picked face.
     *
     * Accepts the standard three.js intersection from any picking path —
     * `MapView.intersectMapObjects` results (`PickResult.intersection`,
     * GPU or CPU alike) or a raw raycaster intersection. The owning tile is
     * derived from the intersection's object (parent walk to the
     `userData.tile` stamped on the tile scene).
     *
     * @param intersection - Standard three.js intersection
     * @param batchName - Geometry attribute holding batch IDs (default "_BATCHID")
     * @returns Batch properties or undefined if not found
     */
    getBatchProperties(
        intersection: Intersection,
        batchName: string = "_BATCHID"
    ): Record<string, any> | undefined {
        let obj: Object3D | null = intersection.object;
        while (
            obj !== null &&
            (obj.userData as { tile?: InternalTile } | undefined)?.tile === undefined
        ) {
            obj = obj.parent;
        }
        const tile = (obj?.userData as { tile?: InternalTile } | undefined)?.tile;
        if (tile === undefined) return undefined;
        return tile.getBatchPropertiesByIntersection(intersection, batchName);
    }

    /**
     * Intersects map objects at the given screen coordinates
     * @param x - Screen x coordinate
     * @param y - Screen y coordinate
     * @param parameters - Optional intersection parameters
     * @returns Array of intersections
     */
    intersectMapObjects(x: number, y: number, parameters?: IntersectParams): Intersection[] {
        const rayCaster = this.mapView.pickHandler.setupRaycaster(x, y);
        const intersects: Intersection[] = [];
        this.m_tilesRenderer.raycast(rayCaster, intersects);

        return intersects;
    }

    /**
     * Get the root tile of the tileset
     * @returns The root tile
     */
    async getRootTile(): Promise<ITile> {
        return this.m_tilesRenderer.getRootTile();
    }
}
