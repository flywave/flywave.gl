/* Copyright (C) 2025 flywave.gl contributors */

import {
    ClampToEdgeWrapping,
    LinearFilter,
    LinearMipmapLinearFilter,
    NoColorSpace,
    SRGBColorSpace,
    Texture
} from "three/webgpu";

import { type BillboardMeta, parseBillboardMeta } from "./BillboardMeta";
import { resolveRelativeAssetUrl } from "./ImpostorAtlasLoader";

export interface BillboardAtlasAsset {
    readonly url: string;
    readonly meta: BillboardMeta;
    readonly colorOpacity: Texture;
    readonly normalRoughness: Texture;
    readonly subsurface: Texture | null;
}

export interface BillboardAtlasLoaderOptions {
    /** Injectable decoder for unit tests; defaults to `createImageBitmap`. */
    decodeImage?: (blob: Blob, signal?: AbortSignal) => Promise<ImageBitmap>;
}

interface LoadedEntry {
    asset: BillboardAtlasAsset;
    refs: number;
}

/**
 * Reference-counted loader for `<species>.billboard.json` and its atlas PNGs,
 * following `ImpostorAtlasLoader` (same `flipY=false`, sRGB RGB/linear alpha
 * for `colorOpacity`, linear `normalRoughness`, sRGB `subsurface`).
 */
export class BillboardAtlasLoader {
    private readonly m_loaded = new Map<string, LoadedEntry>();
    private readonly m_pending = new Map<string, Promise<BillboardAtlasAsset>>();
    private readonly m_decodeImage: (blob: Blob, signal?: AbortSignal) => Promise<ImageBitmap>;

    constructor(options: BillboardAtlasLoaderOptions = {}) {
        this.m_decodeImage =
            options.decodeImage ??
            ((blob, signal) =>
                createImageBitmap(blob, {
                    imageOrientation: "none",
                    premultiplyAlpha: "none",
                    colorSpaceConversion: "none"
                }).then(bitmap => {
                    if (signal?.aborted === true) {
                        bitmap.close();
                        const error = new Error("Aborted");
                        error.name = "AbortError";
                        throw error;
                    }
                    return bitmap;
                }));
    }

    async loadAsset(
        url: string,
        options: { signal?: AbortSignal } = {}
    ): Promise<BillboardAtlasAsset> {
        this.throwIfAborted(options.signal, url);
        const cached = this.m_loaded.get(url);
        if (cached) {
            cached.refs++;
            return cached.asset;
        }
        const pending = this.m_pending.get(url);
        if (pending) {
            const asset = await pending;
            const entry = this.m_loaded.get(url);
            if (entry) {
                entry.refs++;
            }
            return asset;
        }
        const promise = this.openAsset(url, options.signal);
        this.m_pending.set(url, promise);
        try {
            const asset = await promise;
            this.m_loaded.set(url, { asset, refs: 1 });
            return asset;
        } finally {
            this.m_pending.delete(url);
        }
    }

    /** Releases one reference; disposes textures at refcount zero. */
    releaseAsset(asset: BillboardAtlasAsset): void {
        const entry = this.m_loaded.get(asset.url);
        if (!entry || entry.asset !== asset) {
            asset.colorOpacity.dispose();
            asset.normalRoughness.dispose();
            asset.subsurface?.dispose();
            return;
        }
        entry.refs--;
        if (entry.refs <= 0) {
            this.m_loaded.delete(asset.url);
            asset.colorOpacity.dispose();
            asset.normalRoughness.dispose();
            asset.subsurface?.dispose();
        }
    }

    get loadedCount(): number {
        return this.m_loaded.size;
    }

    private async openAsset(url: string, signal?: AbortSignal): Promise<BillboardAtlasAsset> {
        const metaResponse = await fetch(url, { signal });
        if (!metaResponse.ok) {
            throw new Error(
                `[hlod-billboard] ${url}: metadata request failed (${metaResponse.status})`
            );
        }
        const meta = parseBillboardMeta(await metaResponse.json(), url);
        const baseUrl = metaResponse.url || url;
        let colorOpacity: Texture | undefined;
        let normalRoughness: Texture | undefined;
        let subsurface: Texture | undefined;
        try {
            const colorUrl = resolveRelativeAssetUrl(baseUrl, meta.textures.colorOpacity);
            const normalUrl = resolveRelativeAssetUrl(baseUrl, meta.textures.normalRoughness);
            const subUrl = meta.textures.subsurface
                ? resolveRelativeAssetUrl(baseUrl, meta.textures.subsurface)
                : null;
            const [colorTex, normalTex, subTex] = await Promise.all([
                this.loadTexture(colorUrl, true, signal),
                this.loadTexture(normalUrl, false, signal),
                subUrl ? this.loadTexture(subUrl, true, signal) : Promise.resolve(null)
            ]);
            colorOpacity = colorTex;
            normalRoughness = normalTex;
            subsurface = subTex ?? undefined;
            return {
                url,
                meta,
                colorOpacity,
                normalRoughness,
                subsurface: subTex
            };
        } catch (error) {
            colorOpacity?.dispose();
            normalRoughness?.dispose();
            subsurface?.dispose();
            throw error;
        }
    }

    private async loadTexture(
        url: string,
        srgbRgb: boolean,
        signal?: AbortSignal
    ): Promise<Texture> {
        const response = await fetch(url, { signal });
        if (!response.ok) {
            throw new Error(`[hlod-billboard] ${url}: texture request failed (${response.status})`);
        }
        const blob = await response.blob();
        const bitmap = await this.m_decodeImage(blob, signal);
        const texture = new Texture(bitmap);
        // Same loading convention as ImpostorAtlasLoader: `flipY=false` keeps
        // WebGPU texture v aligned with the baker's image-bottom UV origin.
        texture.flipY = false;
        texture.colorSpace = srgbRgb ? SRGBColorSpace : NoColorSpace;
        texture.wrapS = ClampToEdgeWrapping;
        texture.wrapT = ClampToEdgeWrapping;
        texture.magFilter = LinearFilter;
        texture.minFilter = LinearMipmapLinearFilter;
        texture.generateMipmaps = true;
        texture.needsUpdate = true;
        return texture;
    }

    private throwIfAborted(signal: AbortSignal | undefined, url: string): void {
        if (signal?.aborted === true) {
            const error = new Error(`[hlod-billboard] ${url}: load aborted`);
            error.name = "AbortError";
            throw error;
        }
    }
}
