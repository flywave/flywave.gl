/* Copyright (C) 2025 flywave.gl contributors */

import {
    type EnvironmentMapDefinition,
    type EquirectangularEnvironmentMapDefinition,
    type FlatTheme,
    type ImageDefinitions,
    type ImageTexture,
    type LensFlareThemeConfig,
    type PoiTableRef,
    type Theme,
    PostEffects
} from "@flywave/flywave-datasource-protocol";
import { type UriResolver, LoggerManager, resolveReferenceUri } from "@flywave/flywave-utils";
import isEqual from "lodash.isequal";
import * as THREE from "three/webgpu";

import { MapViewImageCache } from "./image/MapViewImageCache";
import { type MapView } from "./MapView";
import { ThemeLoader } from "./ThemeLoader";

const logger = LoggerManager.instance.create("MapViewThemeManager");

/**
 * Class handling theme updates for MapView
 */
export class MapViewThemeManager {
    private readonly m_imageCache: MapViewImageCache;
    private m_updatePromise: Promise<void> | undefined;
    private m_abortControllers: AbortController[] = [];
    private readonly m_theme: Theme = {};
    private m_themeLoaded: boolean = false;
    private readonly m_themeReadyPromise: Promise<void>;
    private m_themeReadyResolve: () => void = () => {};

    constructor(private readonly m_mapView: MapView, private readonly m_uriResolver?: UriResolver) {
        this.m_imageCache = new MapViewImageCache();
        this.m_themeReadyPromise = new Promise(resolve => {
            this.m_themeReadyResolve = resolve;
        });
    }

    async setTheme(theme: Theme | FlatTheme | string): Promise<Theme> {
        if (this.isUpdating()) {
            logger.warn("Formerly set Theme is still updating, update will be canceled");
            this.cancelThemeUpdate();
        }

        this.m_updatePromise = this.loadTheme(theme).then(async theme => {
            await this.updateTheme(theme);
        });
        await this.m_updatePromise;
        this.m_updatePromise = undefined;
        this.m_themeLoaded = true;
        this.m_themeReadyResolve();
        return this.m_theme;
    }

    async getTheme(): Promise<Theme> {
        await this.m_themeReadyPromise;
        return this.m_theme;
    }

    getThemeSync(): Theme {
        if (this.isUpdating() || !this.m_themeLoaded) {
            throw new Error("Style is not done loading");
        }
        return this.m_theme;
    }

    isUpdating(): boolean {
        return this.m_updatePromise !== undefined;
    }

    get themeLoaded(): boolean {
        return this.m_themeLoaded;
    }

    patchTheme(delta: Theme): void {
        if (this.isUpdating() || !this.m_themeLoaded) {
            throw new Error("Style is not done loading");
        }

        const asyncSections: ReadonlySet<string> = new Set([
            "images",
            "imageTextures",
            "environment",
            "poiTables",
            "textStyles",
            "fontCatalogs",
            "defaultTextStyle",
            "styles",
            "definitions",
            "extends",
            "$schema",
            "url"
        ]);

        for (const key of Object.keys(delta)) {
            if (asyncSections.has(key)) {
                logger.warn(`patchTheme cannot modify "${key}" — use setTheme() for this property`);
            }
        }

        const changedKeys = MapViewThemeManager.deepMergePatch(
            this.m_theme as unknown as Record<string, unknown>,
            delta as unknown as Record<string, unknown>
        );

        if (changedKeys.size === 0) return;

        const environment = this.m_mapView.sceneEnvironment;

        if (changedKeys.has("atmosphere")) {
            environment.updateAtmosphere(this.m_theme.atmosphere);
        }
        if (changedKeys.has("fog")) {
            environment.fog.reset(this.m_theme.fog);
        }
        if (changedKeys.has("sky")) {
            environment.updateSkyBackground(this.m_theme.sky, this.m_theme.clearColor);
        }
        if (changedKeys.has("lights")) {
            environment.updateLighting(this.m_theme.lights);
        }
        if (changedKeys.has("clearColor") || changedKeys.has("clearAlpha")) {
            environment.updateClearColor(this.m_theme.clearColor, this.m_theme.clearAlpha);
        }
        if (changedKeys.has("postEffects")) {
            this.m_mapView.postEffects = this.m_theme.postEffects;
        }
        if (changedKeys.has("toneMappingExposure") || changedKeys.has("toneMappingMode")) {
            environment.updateToneMapping(
                this.m_theme.toneMappingExposure,
                this.m_theme.toneMappingMode
            );
        }
        if (changedKeys.has("enableShadows")) {
            this.m_mapView.shadowsEnabled = this.m_theme.enableShadows === true;
        }
        if (changedKeys.has("lensFlare")) {
            environment.updateLensFlare(this.m_theme.lensFlare);
        }
        if (changedKeys.has("nanite")) {
            this.m_mapView.applyNaniteTheme(this.m_theme.nanite);
        }

        this.m_mapView.update();
    }

    /**
     * @deprecated
     * A helper for the deprecated MapView.theme getter, remove when
     * after deprecation
     */
    get theme() {
        return this.isUpdating() ? {} : this.m_theme;
    }

    private async loadTheme(theme: Theme | string | FlatTheme): Promise<Theme> {
        let loadedTheme: Theme = {};
        if (typeof theme === "string" || !ThemeLoader.isThemeLoaded(theme)) {
            try {
                loadedTheme = await ThemeLoader.load(theme, {
                    uriResolver: this.m_uriResolver,
                    signal: this.createAbortController().signal
                });
            } catch (error) {
                if (error.name === "AbortError") {
                    logger.warn(`theme loading was aborted due to: ${error}`);
                } else {
                    logger.error(`failed to load theme: ${error}`);
                }
            }
        } else {
            loadedTheme = theme as Theme;
        }
        return loadedTheme;
    }

    async updateTheme(theme: Theme): Promise<void> {
        const environment = this.m_mapView.sceneEnvironment;
        // Fog and sky.
        this.m_theme.fog = theme.fog;
        this.m_theme.sky = theme.sky;
        environment.updateSkyBackground(theme.sky);
        environment.fog.reset(theme.fog);

        this.m_theme.lights = theme.lights;
        environment.updateLighting(theme.lights);

        this.m_theme.atmosphere = theme.atmosphere;
        environment.updateAtmosphere(theme.atmosphere);

        if (theme.enableShadows || theme.atmosphere?.sunCastShadow) {
            this.m_mapView.shadowsEnabled = true;
        } else {
            this.m_mapView.shadowsEnabled = false;
        }

        // Clear color.
        this.m_theme.clearColor = theme.clearColor;
        this.m_theme.clearAlpha = theme.clearAlpha;
        environment.updateClearColor(theme.clearColor, theme.clearAlpha);

        // Post processing effects and tone mapping exposure
        if (theme.postEffects !== undefined) {
            this.m_theme.postEffects = theme.postEffects;
            this.m_mapView.postEffects = theme.postEffects;
        }

        if (theme.toneMappingExposure !== undefined) {
            this.m_theme.toneMappingExposure = theme.toneMappingExposure;
        }
        if (theme.toneMappingMode !== undefined || theme.toneMappingExposure !== undefined) {
            environment.updateToneMapping(theme.toneMappingExposure, theme.toneMappingMode);
        }

        if (theme.lensFlare !== undefined) {
            this.m_theme.lensFlare = theme.lensFlare;
            environment.updateLensFlare(theme.lensFlare);
        }

        // Nanite runtime configuration（省略字段保持引擎默认；未提供整段时不触碰）。
        if (theme.nanite !== undefined) {
            this.m_theme.nanite = theme.nanite;
            this.m_mapView.applyNaniteTheme(theme.nanite);
        }

        // Images and environment map.
        if (
            !isEqual(this.m_theme.images, theme.images) ||
            !isEqual(this.m_theme.imageTextures, theme.imageTextures) ||
            !isEqual(this.m_theme.environment, theme.environment)
        ) {
            this.m_theme.images = theme.images;
            this.m_theme.imageTextures = theme.imageTextures;
            this.m_theme.environment = theme.environment;
            await this.updateImages(theme.images, theme.imageTextures, theme.environment);
        }

        // POI tables.
        if (!isEqual(this.m_theme.poiTables, theme.poiTables)) {
            this.m_theme.poiTables = theme.poiTables;
            await this.loadPoiTables(theme.poiTables);
        }
        // Text.

        if (
            !isEqual(this.m_theme.textStyles, theme.textStyles) ||
            !isEqual(this.m_theme.defaultTextStyle, theme.defaultTextStyle) ||
            !isEqual(this.m_theme.fontCatalogs, theme.fontCatalogs)
        ) {
            this.m_theme.textStyles = theme.textStyles;
            this.m_theme.defaultTextStyle = theme.defaultTextStyle;
            this.m_theme.fontCatalogs = theme.fontCatalogs;

            await this.m_mapView.resetTextRenderer(
                theme.fontCatalogs,
                theme.textStyles,
                theme.defaultTextStyle
            );
        }

        if (Array.isArray(theme.priorities)) {
            this.m_theme.priorities = theme.priorities;
        }
        this.m_mapView.mapAnchors.setPriorities(theme.priorities ?? []);

        if (Array.isArray(theme.labelPriorities)) {
            this.m_theme.labelPriorities = theme.labelPriorities;
        }

        if (this.m_theme.styles === undefined) {
            this.m_theme.styles = {};
        }

        this.m_theme.styles = theme.styles ?? {};
        this.m_theme.definitions = theme.definitions;

        environment.clearBackgroundDataSource();
        for (const dataSource of this.m_mapView.dataSources) {
            await dataSource.setThemeFromBase(this.m_theme);
        }
    }

    updateCache() {
        this.updateImages(
            this.m_theme.images,
            this.m_theme.imageTextures,
            this.m_theme.environment
        );
        this.m_mapView.sceneEnvironment.updateLighting(this.m_theme.lights);
        this.m_mapView.sceneEnvironment.updateSkyBackground(
            this.m_theme.sky,
            this.m_theme.clearColor
        );
    }

    get imageCache(): MapViewImageCache {
        return this.m_imageCache;
    }

    dispose() {
        this.m_imageCache.clear();
    }

    private static isPlainObject(v: unknown): v is Record<string, unknown> {
        return (
            typeof v === "object" &&
            v !== null &&
            !Array.isArray(v) &&
            !(v instanceof Date) &&
            !(v instanceof RegExp)
        );
    }

    private static deepEqualValue(a: unknown, b: unknown): boolean {
        if (a === b) return true;
        if (a === null || b === null) return false;
        if (typeof a !== typeof b) return false;
        if (typeof a !== "object") return a === b;
        if (Array.isArray(a) || Array.isArray(b)) {
            return isEqual(a, b);
        }
        return isEqual(a, b);
    }

    private static deepMergePatch(
        target: Record<string, unknown>,
        patch: Record<string, unknown>
    ): Set<string> {
        const changed = new Set<string>();

        for (const key of Object.keys(patch)) {
            const patchVal = patch[key];

            if (patchVal === undefined) {
                continue;
            }

            const targetVal = target[key];

            if (this.isPlainObject(patchVal) && this.isPlainObject(targetVal)) {
                const subChanged = this.deepMergePatch(targetVal, patchVal);
                if (subChanged.size > 0) {
                    changed.add(key);
                }
            } else {
                if (!this.deepEqualValue(targetVal, patchVal)) {
                    target[key] = Array.isArray(patchVal)
                        ? (patchVal as unknown[]).map(item =>
                              this.isPlainObject(item) ? { ...item } : item
                          )
                        : patchVal;
                    changed.add(key);
                }
            }
        }

        return changed;
    }

    private async loadPoiTables(poiTables?: PoiTableRef[]) {
        this.m_mapView.poiTableManager.clear();

        // Add the POI tables defined in the theme.
        await this.m_mapView.poiTableManager.loadPoiTables(poiTables);
    }

    private cancelThemeUpdate() {
        for (let i = 0; i < this.m_abortControllers.length; i++) {
            try {
                this.m_abortControllers[i].abort();
            } catch (e) {}
        }

        this.m_abortControllers = [];
        this.m_imageCache.clear();
        this.m_mapView.poiManager.clear();
        this.m_mapView.poiTableManager.clear();
    }

    private createAbortController(): AbortController {
        this.m_abortControllers.push(new AbortController());
        return this.m_abortControllers[this.m_abortControllers.length - 1];
    }

    private async updateImages(
        images?: ImageDefinitions,
        imageTextures?: ImageTexture[],
        environmentMap?: EnvironmentMapDefinition | EquirectangularEnvironmentMapDefinition
    ) {
        this.m_imageCache.clear();
        this.m_mapView.poiManager.clear();

        if (images !== undefined) {
            for (const name of Object.keys(images)) {
                const image = images[name];
                this.m_imageCache.addImage(name, image.url, image.preload === true);
                if (typeof image.atlas === "string") {
                    await this.m_mapView.poiManager.addTextureAtlas(
                        name,
                        image.atlas,
                        this.createAbortController().signal
                    );
                }
            }
        }

        if (imageTextures !== undefined) {
            imageTextures.forEach((imageTexture: ImageTexture) => {
                this.m_mapView.poiManager.addImageTexture(imageTexture);
            });
        }

        // Handle environment map
        if (environmentMap !== undefined) {
            this.updateEnvironmentMap(environmentMap);
        }
    }

    private updateEnvironmentMap(
        environmentMap: EnvironmentMapDefinition | EquirectangularEnvironmentMapDefinition
    ) {
        // Check if it's a cube map (has urls array)
        if (Array.isArray((environmentMap as EnvironmentMapDefinition).urls)) {
            const cubeMap = environmentMap as EnvironmentMapDefinition;

            // Resolve the URLs for the environment map faces
            const resolvedUrls = cubeMap.urls.map(url => {
                if (this.m_uriResolver) {
                    return this.m_uriResolver.resolveUri(url);
                }
                return url;
            });

            // Load the cube texture and set it as the scene environment
            const cubeTextureLoader = new THREE.CubeTextureLoader();
            cubeTextureLoader.load(
                resolvedUrls,
                texture => {
                    // Theme environment maps are LDR images (CubeTextureLoader),
                    // so the source is sRGB-encoded; without the tag three
                    // treats it as linear and the IBL/reflections render bright.
                    texture.colorSpace = THREE.SRGBColorSpace;
                    // Success callback - set the cube texture as the environment map for the scene
                    this.m_mapView.scene.environment = texture;
                    this.m_mapView.update();
                },
                undefined,
                error => {
                    // Error callback - log the error but don't break the application
                    console.error("Failed to load environment map:", error);
                }
            );

            // Preload the texture if requested
            if (cubeMap.preload) {
                // The texture will be loaded immediately by the CubeTextureLoader
            }
        }
        // Check if it's an equirectangular map (has url property)
        else if ((environmentMap as EquirectangularEnvironmentMapDefinition).url) {
            const equirectMap = environmentMap as EquirectangularEnvironmentMapDefinition;

            // Resolve the URL for the equirectangular environment map
            const resolvedUrl = this.m_uriResolver
                ? this.m_uriResolver.resolveUri(equirectMap.url)
                : equirectMap.url;

            // Load the equirectangular texture
            const textureLoader = new THREE.TextureLoader();
            textureLoader.load(
                resolvedUrl,
                loadedTexture => {
                    // For equirectangular textures, we need to convert them properly
                    // Set the texture directly as environment map for now
                    loadedTexture.mapping = THREE.EquirectangularReflectionMapping;
                    // LDR equirectangular image: sRGB-encoded source.
                    loadedTexture.colorSpace = THREE.SRGBColorSpace;
                    this.m_mapView.scene.environment = loadedTexture;
                    this.m_mapView.update();
                },
                undefined,
                error => {
                    // Error callback - log the error but don't break the application
                    console.error("Failed to load equirectangular environment map:", error);
                }
            );

            // Preload the texture if requested
            if (equirectMap.preload) {
                // The texture will be loaded immediately by the TextureLoader
            }
        }

        // Optionally, also set it as the background if desired
        // this.m_mapView.scene.background = cubeTexture;
    }
}
