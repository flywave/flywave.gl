/* Copyright (C) 2025 flywave.gl contributors */

// Source asset: /Engine/EngineMaterials/Good64x64TilingNoiseHighFreq
// (UE 5.9, srgb=False, TC_GRAYSCALE, TMGS_NO_MIPMAPS, 64x64).
// Lossless export: /private/var/tmp/tradbb-truth/noise/Good64x64TilingNoiseHighFreq.png
// and .json (R channel row-major, 8-bit 0..255) from the UE 5.9 truth capture.
// Used verbatim by `DitherTemporalAA` (UE-tradbb-engine-functions-decoded.md §1.2,
// BasePassPixelShader.usf:6590-6597); base64-embedded so the runtime has no
// external asset dependency.

import {
    DataTexture,
    LinearFilter,
    NoColorSpace,
    RedFormat,
    RepeatWrapping,
    UnsignedByteType
} from "three/webgpu";

const NOISE_BASE64 = [
    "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",
    "dKqdHA=="
].join("");

let m_cached: DataTexture | undefined;

/** Decodes the UE 64x64 tiling noise into a linear single-channel DataTexture. */
export function getTraditionalBillboardsNoiseTexture(): DataTexture {
    if (m_cached) return m_cached;
    const binary = atob(NOISE_BASE64);
    const data = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        data[i] = binary.charCodeAt(i);
    }
    const texture = new DataTexture(data, 64, 64, RedFormat, UnsignedByteType);
    // UE `ScreenAlignedPixelToPixelUVs` + TC_GRAYSCALE linear lookup;
    // no gamma conversion, no mips, TA_WRAP-equivalent RepeatWrapping.
    texture.colorSpace = NoColorSpace;
    texture.wrapS = RepeatWrapping;
    texture.wrapT = RepeatWrapping;
    texture.magFilter = LinearFilter;
    texture.minFilter = LinearFilter;
    texture.generateMipmaps = false;
    texture.flipY = false;
    texture.needsUpdate = true;
    m_cached = texture;
    return texture;
}

/** Decoded linear noise bytes (0..1), row-major, for CPU twins and tests. */
export function getTraditionalBillboardsNoiseValues(): Float32Array {
    const binary = atob(NOISE_BASE64);
    const values = new Float32Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        values[i] = binary.charCodeAt(i) / 255;
    }
    return values;
}
