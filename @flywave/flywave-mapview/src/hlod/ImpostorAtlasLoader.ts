/* Copyright (C) 2025 flywave.gl contributors */

import {
    ClampToEdgeWrapping,
    LinearFilter,
    LinearMipmapLinearFilter,
    NoColorSpace,
    RepeatWrapping,
    SRGBColorSpace,
    Texture
} from "three/webgpu";

import { parseImpostorMeta, type ImpostorMeta, type ImpostorTextureRef } from "./ImpostorMeta";

export interface ImpostorAtlasAsset {
    readonly url: string;
    readonly meta: ImpostorMeta;
    readonly baseColor: Texture;
    readonly normalDepth: Texture;
}

export interface ImpostorAtlasLoaderOptions {
    /** Injectable decoder for unit tests; defaults to `createImageBitmap`. */
    decodeImage?: (blob: Blob, signal?: AbortSignal) => Promise<ImageBitmap>;
}

interface LoadedEntry {
    asset: ImpostorAtlasAsset;
    refs: number;
}

/**
 * Shared reference-counted loader for `impostor.json` + its two atlas PNGs.
 *
 * Mirrors `NaniteLoader.loadAsset`/`releaseAsset` (`NaniteLoader.ts:213-298`):
 * concurrent requests for the same URL share one pending promise, every
 * successful load holds one reference, and GPU textures are disposed only
 * when the last reference is released. Aborted or failed loads clean up any
 * already-decoded bitmaps/textures without leaking references.
 */
export class ImpostorAtlasLoader {
    private readonly m_loaded = new Map<string, LoadedEntry>();
    private readonly m_pending = new Map<string, Promise<ImpostorAtlasAsset>>();
    private readonly m_decodeImage: (blob: Blob, signal?: AbortSignal) => Promise<ImageBitmap>;

    constructor(options: ImpostorAtlasLoaderOptions = {}) {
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
    ): Promise<ImpostorAtlasAsset> {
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
    releaseAsset(asset: ImpostorAtlasAsset): void {
        const entry = this.m_loaded.get(asset.url);
        if (!entry || entry.asset !== asset) {
            asset.baseColor.dispose();
            asset.normalDepth.dispose();
            return;
        }
        entry.refs--;
        if (entry.refs <= 0) {
            this.m_loaded.delete(asset.url);
            asset.baseColor.dispose();
            asset.normalDepth.dispose();
        }
    }

    /** Diagnostics: number of live cached atlases. */
    get loadedCount(): number {
        return this.m_loaded.size;
    }

    private async openAsset(url: string, signal?: AbortSignal): Promise<ImpostorAtlasAsset> {
        const metaResponse = await fetch(url, { signal });
        if (!metaResponse.ok) {
            throw new Error(
                `[hlod-impostor] ${url}: metadata request failed (${metaResponse.status})`
            );
        }
        const meta = parseImpostorMeta(await metaResponse.json(), url);
        const baseUrl = metaResponse.url || url;
        let baseColor: Texture | undefined;
        let normalDepth: Texture | undefined;
        try {
            const baseColorUrl = resolveRelativeAssetUrl(baseUrl, meta.textures.baseColor.url);
            const normalUrl = resolveRelativeAssetUrl(baseUrl, meta.textures.normal.url);
            // UE 5.9 T_Impostor_* textures use TA_WRAP (T5-progress.md §1);
            // traditional-billboards relies on wrap for the top-view card +2 UV
            // offset to alias back into frame cell (1,1). Octahedral impostor
            // atlases stay clamp-to-edge (unchanged behaviour).
            const wrap =
                meta.impostorType === "traditional-billboards" ? RepeatWrapping : undefined;
            const [baseColorTex, normalTex] = await Promise.all([
                this.loadTexture(baseColorUrl, true, signal, wrap),
                this.loadTexture(normalUrl, false, signal, wrap)
            ]);
            baseColor = baseColorTex;
            normalDepth = normalTex;
            return { url, meta, baseColor, normalDepth };
        } catch (error) {
            baseColor?.dispose();
            normalDepth?.dispose();
            throw error;
        }
    }

    private async loadTexture(
        url: string,
        srgbRgb: boolean,
        signal?: AbortSignal,
        wrap?: typeof RepeatWrapping
    ): Promise<Texture> {
        const response = await fetch(url, { signal });
        if (!response.ok) {
            throw new Error(`[hlod-impostor] ${url}: texture request failed (${response.status})`);
        }
        const blob = await response.blob();
        const bitmap = await this.m_decodeImage(blob, signal);
        const texture = new Texture(bitmap);
        // C++ §5.2: PNG row 0 = frame y=0, column 0 = frame x=0, origin
        // top-left with v down. flipY=false keeps WebGPU/GL texture v aligned
        // with Y_bake (cxx-bake-design.md §5.1/§5.3).
        texture.flipY = false;
        // C++ §5.2: BaseColor RGB is sRGB, A is linear coverage. WebGPU's
        // `rgba8unorm-srgb` (selected by three's WebGPUTextureUtils.getFormat
        // from SRGBColorSpace) decodes RGB only and keeps A linear.
        // Normal-Depth is fully linear (NoColorSpace).
        texture.colorSpace = srgbRgb ? SRGBColorSpace : NoColorSpace;
        texture.wrapS = wrap ?? ClampToEdgeWrapping;
        texture.wrapT = wrap ?? ClampToEdgeWrapping;
        texture.magFilter = LinearFilter;
        texture.minFilter = LinearMipmapLinearFilter;
        texture.generateMipmaps = true;
        texture.needsUpdate = true;
        return texture;
    }

    private throwIfAborted(signal: AbortSignal | undefined, url: string): void {
        if (signal?.aborted === true) {
            const error = new Error(`[hlod-impostor] ${url}: load aborted`);
            error.name = "AbortError";
            throw error;
        }
    }
}

/** Resolves a JSON-relative asset URL, tolerating non-absolute base URLs in tests. */
export function resolveRelativeAssetUrl(baseUrl: string, asset: string): string {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(asset) || asset.startsWith("//")) {
        return asset;
    }
    try {
        return new URL(asset, baseUrl).href;
    } catch {
        const queryIndex = baseUrl.search(/[?#]/);
        const pathOnly = queryIndex >= 0 ? baseUrl.slice(0, queryIndex) : baseUrl;
        const slashIndex = pathOnly.lastIndexOf("/");
        return slashIndex >= 0 ? `${pathOnly.slice(0, slashIndex + 1)}${asset}` : asset;
    }
}
