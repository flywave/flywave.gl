// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

import {
    type Renderer,
    type Texture,
    Data3DTexture,
    LinearFilter,
    LinearMipmapLinearFilter,
    NoColorSpace,
    RedFormat,
    RepeatWrapping,
    TextureLoader,
    UnsignedByteType
} from "three/webgpu";

import { resolveResourceUrl } from "../resourceResolver";

const _textureCache = new Map<string, Promise<CloudTextures>>();

/**
 * Loader failures reach us either as `Error`s or as DOM `Event`s (an `<img>`
 * load error has no message at all). Name the kind so a swallowed init failure
 * can at least be traced back to a texture.
 */
const describeLoadError = (error: unknown): string => {
    if (error instanceof Error) return error.message;
    if (typeof Event !== "undefined" && error instanceof Event) return `${error.type} event`;
    return String(error);
};

export class CloudTextures {
    private _shapeTexture: Data3DTexture | null = null;
    private _shapeDetailTexture: Data3DTexture | null = null;
    private _localWeatherTexture: Texture | null = null;
    private _turbulenceTexture: Texture | null = null;

    private constructor() {}

    static async load(assetsPath: string = "resources/clouds/"): Promise<CloudTextures> {
        const resolvedPath = resolveResourceUrl(assetsPath);
        const existing = _textureCache.get(resolvedPath);
        if (existing) return existing;

        const promise: Promise<CloudTextures> = (async () => {
            const instance = new CloudTextures();
            await instance._doLoad(resolvedPath);
            return instance;
        })().catch((error: unknown) => {
            // Never memoize a failure: the next load() retries instead of every
            // caller receiving the same rejected promise until the page reloads.
            _textureCache.delete(resolvedPath);
            throw error;
        });

        _textureCache.set(resolvedPath, promise);
        return promise;
    }

    private async _doLoad(assetsPath: string): Promise<void> {
        const loader = new TextureLoader();

        this._localWeatherTexture = await this.loadTexture(
            loader,
            `${assetsPath}local_weather.png`
        );
        this._localWeatherTexture.minFilter = LinearMipmapLinearFilter;
        this._localWeatherTexture.magFilter = LinearFilter;
        this._localWeatherTexture.wrapS = RepeatWrapping;
        this._localWeatherTexture.wrapT = RepeatWrapping;
        this._localWeatherTexture.colorSpace = NoColorSpace;
        this._localWeatherTexture.generateMipmaps = true;
        this._localWeatherTexture.needsUpdate = true;

        this._turbulenceTexture = await this.loadTexture(loader, `${assetsPath}turbulence.png`);
        this._turbulenceTexture.minFilter = LinearFilter;
        this._turbulenceTexture.magFilter = LinearFilter;
        this._turbulenceTexture.wrapS = RepeatWrapping;
        this._turbulenceTexture.wrapT = RepeatWrapping;
        this._turbulenceTexture.colorSpace = NoColorSpace;
        this._turbulenceTexture.needsUpdate = true;

        this._shapeTexture = await this.load3DTexture(`${assetsPath}shape.bin`, 128);
        this._shapeDetailTexture = await this.load3DTexture(`${assetsPath}shape_detail.bin`, 32);
    }

    private async loadTexture(loader: TextureLoader, url: string): Promise<Texture> {
        try {
            return await loader.loadAsync(url);
        } catch (error) {
            throw new Error(`CloudTextures: failed to load "${url}": ${describeLoadError(error)}`);
        }
    }

    private async load3DTexture(url: string, size: number): Promise<Data3DTexture> {
        try {
            const response = await fetch(url);
            const buffer = await response.arrayBuffer();
            const data = new Uint8Array(buffer);

            const texture = new Data3DTexture(data, size, size, size);
            texture.format = RedFormat;
            texture.type = UnsignedByteType;
            texture.minFilter = LinearFilter;
            texture.magFilter = LinearFilter;
            texture.wrapS = RepeatWrapping;
            texture.wrapT = RepeatWrapping;
            texture.wrapR = RepeatWrapping;
            texture.colorSpace = NoColorSpace;
            texture.needsUpdate = true;
            return texture;
        } catch (error) {
            throw new Error(`CloudTextures: failed to load "${url}": ${describeLoadError(error)}`);
        }
    }

    get shapeTexture(): Texture {
        return this._shapeTexture!;
    }

    get shapeDetailTexture(): Texture {
        return this._shapeDetailTexture!;
    }

    get localWeatherTexture(): Texture {
        return this._localWeatherTexture!;
    }

    get turbulenceTexture(): Texture {
        return this._turbulenceTexture!;
    }
}
