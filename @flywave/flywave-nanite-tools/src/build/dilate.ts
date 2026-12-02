/* Copyright (C) 2025 flywave.gl contributors */

import type { NaniteTexture } from './types';

/**
 * 贴图集 padding 外扩（UV-space color dilation）。
 *
 * GLB 贴图集的 padding 区（多为黑）在 mipmap 高层会渗进有色区——远景采样高 mip 时
 * 颜色被 padding 淹没。构建期已知全部三角形的 UV：保守栅格化出"会被采样到的 texel"
 * mask（mask 内像素一律不动），其余像素用最近 mask 像素的颜色填充（多源 BFS，填满
 * 整张贴图、不设半径上限——最高几级 mip 同样受益）。
 *
 * 有效区判定与颜色无关（JPEG 贴图含合法黑色件），纯靠 UV 三角形栅格化。
 */

/** 参与栅格化的三角形 UV（使用该贴图的网格段） */
export interface DilateInput {
    /** uv 交错 */
    uvs: Float32Array;
    /** 三角形索引表 */
    indices: Uint32Array;
}

export function dilateTexture(texture: NaniteTexture, inputs: DilateInput[]): void {
    const { width, height, data, channels } = decodePixels(texture);
    const mask = new Uint8Array(width * height);

    // ---- 1. UV 三角形保守栅格化 → 会被采样到的 texel（原样保留） ----
    for (const { uvs, indices } of inputs) {
        for (let t = 0; t + 2 < indices.length; t += 3) {
            const a = indices[t] * 2;
            const b = indices[t + 1] * 2;
            const c = indices[t + 2] * 2;
            rasterizeTri(
                uvs[a],
                uvs[a + 1],
                uvs[b],
                uvs[b + 1],
                uvs[c],
                uvs[c + 1],
                width,
                height,
                mask
            );
        }
    }

    // ---- 2. 多源 BFS：其余像素取最近 mask 像素的颜色 ----
    // mask 兼作 visited；贴图按 REPEAT 采样（glTF 采样器缺省），越界邻元环绕
    const queue = new Int32Array(width * height);
    let tail = 0;
    for (let i = 0; i < mask.length; i++) {
        if (mask[i]) queue[tail++] = i;
    }
    for (let head = 0; head < tail; head++) {
        const i = queue[head];
        const x = i % width;
        const y = (i / width) | 0;
        for (let d = 0; d < 4; d++) {
            const nx = (x + (d === 0 ? 1 : d === 1 ? -1 : 0) + width) % width;
            const ny = (y + (d === 2 ? 1 : d === 3 ? -1 : 0) + height) % height;
            const ni = ny * width + nx;
            if (mask[ni]) continue;
            mask[ni] = 1;
            // 只膨胀 RGB，alpha 保持原值（padding 区通常 alpha=0）：
            // MASK 叶卡的 mip 覆盖度必须由真实 alpha 分布衰减——把源 alpha 一并
            // 复制会让高 mip 的 alpha 虚高，alphaCutoff 裁不掉填充区，中远景
            // 叶卡全变实心绿箔（UE 同款：颜色外扩、透明区保持透明）。
            data[ni * channels] = data[i * channels];
            data[ni * channels + 1] = data[i * channels + 1];
            data[ni * channels + 2] = data[i * channels + 2];
            queue[tail++] = ni;
        }
    }

    // ---- 3. 写回（有损格式重编码必然轻微变化——贴图用途可接受；PNG 保 alpha） ----
    encodePixels(texture, width, height, data, channels);
}

/**
 * 保守栅格化：标记与三角形 UV 覆盖区域有面积相交的全部 texel（不是中心采样——
 * 双线性采样在任一点最多触及该点周围的 4 个 texel，都不会超出这些 texel 的邻域）。
 *
 * 逐图像行带 [y/h, (y+1)/h] 求三角形的 u 范围：与行带相裁后的凸形，其 u 极值必在
 * "边与行带上下边界的交点"或"落在行带内的顶点"处。退化三角形（线段/点）同样成立。
 * UV 越出 [0,1]（平铺贴图）按整数平移逐瓦片栅格化（REPEAT 采样下落在同一 texel）。
 *
 * glTF UV 原点在左上（v 向下），与图像行序一致：像素行 = v × height，不做翻转。
 */
function rasterizeTri(
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    u2: number,
    v2: number,
    width: number,
    height: number,
    mask: Uint8Array
): void {
    const kx0 = Math.floor(Math.min(u0, u1, u2));
    const kx1 = Math.floor(Math.max(u0, u1, u2));
    const ky0 = Math.floor(Math.min(v0, v1, v2));
    const ky1 = Math.floor(Math.max(v0, v1, v2));
    for (let ky = ky0; ky <= ky1; ky++) {
        for (let kx = kx0; kx <= kx1; kx++) {
            markTile(
                u0 - kx,
                v0 - ky,
                u1 - kx,
                v1 - ky,
                u2 - kx,
                v2 - ky,
                width,
                height,
                mask
            );
        }
    }
}

function markTile(
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    u2: number,
    v2: number,
    width: number,
    height: number,
    mask: Uint8Array
): void {
    const us = [u0, u1, u2];
    const vs = [v0, v1, v2];
    const yStart = Math.max(0, Math.floor(Math.min(v0, v1, v2) * height));
    const yEnd = Math.min(height - 1, Math.floor(Math.max(v0, v1, v2) * height));
    for (let y = yStart; y <= yEnd; y++) {
        const bandLo = y / height;
        const bandHi = (y + 1) / height;
        let uMin = Infinity;
        let uMax = -Infinity;
        const extend = (u: number): void => {
            if (u < uMin) uMin = u;
            if (u > uMax) uMax = u;
        };
        for (let e = 0; e < 3; e++) {
            const p = e;
            const q = (e + 1) % 3;
            const vp = vs[p];
            const vq = vs[q];
            for (const vl of [bandLo, bandHi]) {
                if ((vl - vp) * (vl - vq) > 0) continue;
                const t = vq !== vp ? (vl - vp) / (vq - vp) : 0;
                extend(us[p] + t * (us[q] - us[p]));
            }
        }
        for (let p = 0; p < 3; p++) {
            if (vs[p] >= bandLo && vs[p] <= bandHi) extend(us[p]);
        }
        if (uMin > uMax) continue;
        const xStart = Math.max(0, Math.floor(uMin * width));
        const xEnd = Math.min(width - 1, Math.floor(uMax * width));
        const row = y * width;
        for (let x = xStart; x <= xEnd; x++) mask[row + x] = 1;
    }
}

/**
 * 贴图解码/编码走宿主——Node 侧用 cli 传入的编解码器（JPEG RGB / PNG RGBA），
 * 浏览器侧同样注入。channels=4 时 alpha 通道随颜色一起外扩（MASK 裁切贴图必须
 * 保 alpha，否则叶形边缘采样到 padding 的黑/零 alpha）。
 */
export interface PixelCodec {
    /** 解码为 RGB/RGBA（行序 = 图像行序，v 向下） */
    decode(texture: NaniteTexture): {
        width: number;
        height: number;
        data: Uint8Array;
        channels: 3 | 4;
    };
    /** 编码写回 texture.bytes（格式由 texture.mime 决定，保持与原贴图一致的格式） */
    encode(
        texture: NaniteTexture,
        width: number,
        height: number,
        data: Uint8Array,
        channels: 3 | 4
    ): void;
}

let m_codec: PixelCodec | null = null;

export function setPixelCodec(codec: PixelCodec): void {
    m_codec = codec;
}

function decodePixels(texture: NaniteTexture): {
    width: number;
    height: number;
    data: Uint8Array;
    channels: 3 | 4;
} {
    if (!m_codec) {
        throw new Error('dilateTexture 需要 setPixelCodec 注入 JPEG/PNG 编解码器');
    }
    return m_codec.decode(texture);
}

function encodePixels(
    texture: NaniteTexture,
    width: number,
    height: number,
    data: Uint8Array,
    channels: 3 | 4
): void {
    if (!m_codec) {
        throw new Error('dilateTexture 需要 setPixelCodec 注入 JPEG/PNG 编解码器');
    }
    m_codec.encode(texture, width, height, data, channels);
}
