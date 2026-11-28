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

        this._localWeatherTexture = await loader.loadAsync(`${assetsPath}local_weather.png`);
        this._localWeatherTexture.minFilter = LinearMipmapLinearFilter;
        this._localWeatherTexture.magFilter = LinearFilter;
        this._localWeatherTexture.wrapS = RepeatWrapping;
        this._localWeatherTexture.wrapT = RepeatWrapping;
        this._localWeatherTexture.colorSpace = NoColorSpace;
        this._localWeatherTexture.generateMipmaps = true;
        this._localWeatherTexture.needsUpdate = true;

        this._turbulenceTexture = await loader.loadAsync(`${assetsPath}turbulence.png`);
        this._turbulenceTexture.minFilter = LinearFilter;
        this._turbulenceTexture.magFilter = LinearFilter;
        this._turbulenceTexture.wrapS = RepeatWrapping;
        this._turbulenceTexture.wrapT = RepeatWrapping;
        this._turbulenceTexture.colorSpace = NoColorSpace;
        this._turbulenceTexture.needsUpdate = true;

        this._shapeTexture = await this.load3DTexture(`${assetsPath}shape.bin`, 128);
        this._shapeDetailTexture = await this.load3DTexture(`${assetsPath}shape_detail.bin`, 32);
    }

    private async load3DTexture(url: string, size: number): Promise<Data3DTexture> {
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
