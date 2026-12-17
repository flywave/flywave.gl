/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Masked-alpha cutout texture preprocessing aligned with UE:
 * - RGB of fully transparent texels is dilated from the nearest visible texel
 *   before filtering, so black RGB in transparent texels does not bleed into
 *   leaf edges through bilinear filtering or mip reduction;
 * - a CPU mip chain is built with sRGB-correct (linear light) color averaging
 *   and per-channel alpha-coverage scaling, matching UE `UTexture`'s
 *   `bDoScaleMipsForAlphaCoverage` + `AlphaCoverageThresholds` (default
 *   `(0, 0, 0, 0.75)`, only the alpha channel enabled). The material keeps a
 *   fixed opacity-mask cutoff instead of lowering the threshold with mip level.
 *
 * The pure pixel routines run without DOM and are unit-tested directly; the
 * `applyAlphaCutoutMipsToTexture` helper creates the canvas-backed mip levels
 * consumed by three's WebGPU/WebGL texture uploaders.
 */

import type { Texture } from "three/webgpu";

export type AlphaCoverageThresholds = readonly [number, number, number, number];

export const DEFAULT_ALPHA_COVERAGE_THRESHOLDS: AlphaCoverageThresholds = [0, 0, 0, 0.75];

export interface AlphaCutoutMipOptions {
    /** Average RGB in linear light (sRGB decode/encode) while building mips. */
    srgb?: boolean;
    /** Per-channel coverage thresholds (R, G, B, A); 0 disables scaling that channel. */
    thresholds?: AlphaCoverageThresholds;
    /** Dilate RGB into fully transparent texels before filtering (default true). */
    dilate?: boolean;
    /** Maximum dilation distance in texels; 0 (default) fills every transparent texel. */
    maxDilationDistance?: number;
    /**
     * Minimum alpha (0..1) considered a visible color source for dilation.
     * Texels below this threshold have their RGB replaced by the nearest visible
     * color (alpha untouched), so semi-transparent border/garbage colors cannot
     * dominate the mip chain. 0 (default) treats every alpha>0 texel as visible.
     */
    dilateMinAlpha?: number;
}

export interface AlphaCutoutMipLevel {
    width: number;
    height: number;
    data: Uint8ClampedArray;
}

const SRGB_DECODE = new Float32Array(256);
for (let i = 0; i < 256; i++) {
    const c = i / 255;
    SRGB_DECODE[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

const SRGB_ENCODE_LUT = new Uint8Array(4097);
for (let i = 0; i <= 4096; i++) {
    const c = i / 4096;
    const e = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    SRGB_ENCODE_LUT[i] = Math.min(255, Math.max(0, Math.round(e * 255)));
}

function encodeSrgb(value: number): number {
    if (value <= 0) return 0;
    if (value >= 1) return 255;
    return SRGB_ENCODE_LUT[Math.round(value * 4096)];
}

/**
 * Fills RGB of texels below `minAlpha` (default: alpha===0) with the RGB of
 * the nearest visible texel (alpha >= minAlpha; 8-neighbour BFS wavefront,
 * each texel visited once). Alpha is untouched. Returns the number of texels
 * filled.
 */
export function dilateRgbIntoTransparent(
    data: Uint8ClampedArray | Uint8Array,
    width: number,
    height: number,
    maxDistance = 0,
    minAlpha = 0
): number {
    const count = width * height;
    if (count <= 0 || width <= 0 || height <= 0) return 0;
    const visited = new Uint8Array(count);
    let current = new Int32Array(count);
    let next = new Int32Array(count);
    let currentLength = 0;
    const minByte = minAlpha > 0 ? minAlpha * 255 : 1;
    for (let i = 0; i < count; i++) {
        const alpha = data[i * 4 + 3];
        const visible = minAlpha > 0 ? alpha >= minByte : alpha > 0;
        if (visible) {
            visited[i] = 1;
            current[currentLength++] = i;
        }
    }
    if (currentLength === 0) return 0;
    let filled = 0;
    let distance = 0;
    const distanceLimit = maxDistance > 0 ? maxDistance : Infinity;
    while (currentLength > 0 && distance < distanceLimit) {
        let nextLength = 0;
        for (let q = 0; q < currentLength; q++) {
            const index = current[q];
            const x = index % width;
            const y = (index - x) / width;
            const r = data[index * 4];
            const g = data[index * 4 + 1];
            const b = data[index * 4 + 2];
            for (let dy = -1; dy <= 1; dy++) {
                const ny = y + dy;
                if (ny < 0 || ny >= height) continue;
                for (let dx = -1; dx <= 1; dx++) {
                    if (dx === 0 && dy === 0) continue;
                    const nx = x + dx;
                    if (nx < 0 || nx >= width) continue;
                    const ni = ny * width + nx;
                    if (visited[ni] !== 0) continue;
                    visited[ni] = 1;
                    data[ni * 4] = r;
                    data[ni * 4 + 1] = g;
                    data[ni * 4 + 2] = b;
                    next[nextLength++] = ni;
                    filled++;
                }
            }
        }
        const swap = current;
        current = next;
        next = swap;
        currentLength = nextLength;
        distance++;
    }
    return filled;
}

function downsampleLinear(
    current: Float32Array,
    sourceWidth: number,
    sourceHeight: number,
    targetWidth: number,
    targetHeight: number
): Float32Array {
    const out = new Float32Array(targetWidth * targetHeight * 4);
    for (let y = 0; y < targetHeight; y++) {
        const y0 = Math.floor((y * sourceHeight) / targetHeight);
        const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * sourceHeight) / targetHeight));
        for (let x = 0; x < targetWidth; x++) {
            const x0 = Math.floor((x * sourceWidth) / targetWidth);
            const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * sourceWidth) / targetWidth));
            let r = 0;
            let g = 0;
            let b = 0;
            let a = 0;
            let samples = 0;
            for (let sy = y0; sy < y1; sy++) {
                for (let sx = x0; sx < x1; sx++) {
                    const si = (sy * sourceWidth + sx) * 4;
                    r += current[si];
                    g += current[si + 1];
                    b += current[si + 2];
                    a += current[si + 3];
                    samples++;
                }
            }
            const di = (y * targetWidth + x) * 4;
            out[di] = r / samples;
            out[di + 1] = g / samples;
            out[di + 2] = b / samples;
            out[di + 3] = a / samples;
        }
    }
    return out;
}

/**
 * Scales one channel of `level` by a positive factor so that the fraction of
 * texels at or above `threshold` matches `targetCoverage` as closely as the
 * quantized level allows.
 */
export function scaleChannelForAlphaCoverage(
    level: Float32Array,
    channel: number,
    threshold: number,
    targetCoverage: number
): void {
    if (!(threshold > 0 && threshold < 1)) return;
    const cells = level.length / 4;
    if (cells <= 0 || !(targetCoverage > 0)) return;
    if (targetCoverage >= 1) {
        let minPositive = Infinity;
        for (let i = channel; i < level.length; i += 4) {
            const v = level[i];
            if (v > 0 && v < minPositive) minPositive = v;
        }
        if (!Number.isFinite(minPositive)) return;
        const scale = Math.min(1e6, threshold / minPositive);
        if (scale > 1) {
            for (let i = channel; i < level.length; i += 4) {
                level[i] = Math.min(1, level[i] * scale);
            }
        }
        return;
    }
    let lo = 1e-4;
    let hi = 1e6;
    for (let iteration = 0; iteration < 44; iteration++) {
        const mid = (lo + hi) * 0.5;
        const limit = threshold / mid;
        let passed = 0;
        for (let i = channel; i < level.length; i += 4) {
            if (level[i] >= limit) passed++;
        }
        if (passed / cells >= targetCoverage) {
            hi = mid;
        } else {
            lo = mid;
        }
    }
    const scale = (lo + hi) * 0.5;
    if (Math.abs(scale - 1) <= 1e-4) return;
    for (let i = channel; i < level.length; i += 4) {
        level[i] = Math.min(1, Math.max(0, level[i] * scale));
    }
}

function quantizeLevel(
    level: Float32Array,
    width: number,
    height: number,
    srgb: boolean
): Uint8ClampedArray {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height * 4; i += 4) {
        const r = Math.min(1, Math.max(0, level[i]));
        const g = Math.min(1, Math.max(0, level[i + 1]));
        const b = Math.min(1, Math.max(0, level[i + 2]));
        const a = Math.min(1, Math.max(0, level[i + 3]));
        if (srgb) {
            data[i] = encodeSrgb(r);
            data[i + 1] = encodeSrgb(g);
            data[i + 2] = encodeSrgb(b);
        } else {
            data[i] = Math.round(r * 255);
            data[i + 1] = Math.round(g * 255);
            data[i + 2] = Math.round(b * 255);
        }
        data[i + 3] = Math.round(a * 255);
    }
    return data;
}

/**
 * Builds the full CPU mip chain for an alpha-cutout (masked) RGBA texture.
 * Level 0 keeps the source alpha and only receives RGB dilation in alpha==0
 * texels; levels > 0 are box-filtered in linear light and then have every
 * enabled threshold channel scaled to preserve the mip-0 coverage.
 */
export function buildAlphaCutoutMips(
    input: Uint8ClampedArray | Uint8Array,
    width: number,
    height: number,
    options: AlphaCutoutMipOptions = {}
): AlphaCutoutMipLevel[] {
    if (width <= 0 || height <= 0) return [];
    if (input.length !== width * height * 4) {
        throw new Error(
            `buildAlphaCutoutMips: expected ${width * height * 4} bytes, got ${input.length}`
        );
    }
    const srgb = options.srgb === true;
    const thresholds = options.thresholds ?? DEFAULT_ALPHA_COVERAGE_THRESHOLDS;
    const base = new Uint8ClampedArray(input);
    if (options.dilate !== false) {
        dilateRgbIntoTransparent(
            base,
            width,
            height,
            options.maxDilationDistance ?? 0,
            options.dilateMinAlpha ?? 0
        );
    }

    const total = width * height;
    const targetCoverage: number[] = [0, 0, 0, 0];
    for (let channel = 0; channel < 4; channel++) {
        const threshold = thresholds[channel] ?? 0;
        if (!(threshold > 0)) continue;
        let passed = 0;
        for (let i = channel; i < base.length; i += 4) {
            if (base[i] / 255 >= threshold) passed++;
        }
        targetCoverage[channel] = passed / total;
    }

    const levels: AlphaCutoutMipLevel[] = [{ width, height, data: base }];
    let current = new Float32Array(total * 4);
    for (let i = 0; i < total * 4; i += 4) {
        current[i] = srgb ? SRGB_DECODE[base[i]] : base[i] / 255;
        current[i + 1] = srgb ? SRGB_DECODE[base[i + 1]] : base[i + 1] / 255;
        current[i + 2] = srgb ? SRGB_DECODE[base[i + 2]] : base[i + 2] / 255;
        current[i + 3] = base[i + 3] / 255;
    }

    let sourceWidth = width;
    let sourceHeight = height;
    while (sourceWidth > 1 || sourceHeight > 1) {
        const targetWidth = Math.max(1, sourceWidth >> 1);
        const targetHeight = Math.max(1, sourceHeight >> 1);
        const next = downsampleLinear(
            current,
            sourceWidth,
            sourceHeight,
            targetWidth,
            targetHeight
        );
        const scaled = next.slice();
        for (let channel = 0; channel < 4; channel++) {
            const threshold = thresholds[channel] ?? 0;
            if (!(threshold > 0)) continue;
            scaleChannelForAlphaCoverage(scaled, channel, threshold, targetCoverage[channel]);
        }
        levels.push({
            width: targetWidth,
            height: targetHeight,
            data: quantizeLevel(scaled, targetWidth, targetHeight, srgb)
        });
        current = next;
        sourceWidth = targetWidth;
        sourceHeight = targetHeight;
    }
    return levels;
}

const mipCanvasCache = new WeakMap<object, Map<string, HTMLCanvasElement[]>>();

function cutoutOptionsKey(options: AlphaCutoutMipOptions): string {
    const thresholds = options.thresholds ?? DEFAULT_ALPHA_COVERAGE_THRESHOLDS;
    return [
        options.srgb === true ? "srgb" : "lin",
        thresholds.join(","),
        options.dilate === false ? "nodilate" : "dilate",
        options.maxDilationDistance ?? 0,
        options.dilateMinAlpha ?? 0
    ].join(":");
}

function createCanvas(width: number, height: number): HTMLCanvasElement | null {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
}

/**
 * Preprocesses a loaded mask texture in place: builds the dilated + coverage
 * scaled mip chain and assigns it to `texture.mipmaps` (canvas-backed, usable
 * by both the WebGPU and WebGL uploaders), disables GPU mip generation, and
 * marks the texture for upload. Returns false when the source image is not
 * pixel-readable (no DOM, compressed texture, zero-sized image, or tainted
 * canvas) so the caller can keep the default GPU mip path.
 */
export function applyAlphaCutoutMipsToTexture(
    texture: Texture,
    options: AlphaCutoutMipOptions = {}
): boolean {
    if (typeof document === "undefined" || !texture) return false;
    const image = texture.image as
        | (CanvasImageSource & {
              width?: number;
              height?: number;
              naturalWidth?: number;
              naturalHeight?: number;
          })
        | null
        | undefined;
    if (!image) return false;
    const width = image.width ?? image.naturalWidth ?? 0;
    const height = image.height ?? image.naturalHeight ?? 0;
    if (!(width > 0 && height > 0)) return false;
    if (width <= 1 && height <= 1) return false;
    const cacheKey = `${width}x${height}:${cutoutOptionsKey(options)}`;
    let byKey = mipCanvasCache.get(image as object);
    if (!byKey) {
        byKey = new Map();
        mipCanvasCache.set(image as object, byKey);
    }
    let canvases = byKey.get(cacheKey);
    if (!canvases) {
        try {
            const source = createCanvas(width, height);
            if (!source) return false;
            const ctx = source.getContext("2d", { willReadFrequently: true });
            if (!ctx) return false;
            ctx.drawImage(image, 0, 0);
            const imageData = ctx.getImageData(0, 0, width, height);
            const levels = buildAlphaCutoutMips(imageData.data, width, height, options);
            canvases = levels.map(level => {
                const canvas = createCanvas(level.width, level.height);
                if (!canvas) throw new Error("canvas creation failed");
                const levelCtx = canvas.getContext("2d");
                if (!levelCtx) throw new Error("2d context unavailable");
                levelCtx.putImageData(new ImageData(level.data, level.width, level.height), 0, 0);
                return canvas;
            });
            byKey.set(cacheKey, canvases);
        } catch {
            // Tainted canvas / unsupported image: fall back to GPU mipmaps.
            return false;
        }
    }
    texture.mipmaps = canvases as never;
    texture.image = canvases[0];
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    return true;
}
