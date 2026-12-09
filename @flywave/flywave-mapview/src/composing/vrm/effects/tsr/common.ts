// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */
// (TSL node types are intentionally loose — same convention as ssr.ts / localExposure.ts.)

/**
 * Shared math for the UE 5.8.4 Temporal Super Resolution port.
 *
 * Every helper here is a line-by-line transcription of the UE shader library;
 * the comment above each one names the source file and function.  See
 * `tsr.ts` for the pass schedule and the platform mapping notes.
 *
 *   - `Shaders/Private/TemporalSuperResolution/TSRCommon.ush`
 *   - `Shaders/Private/TemporalSuperResolution/TSRKernels.ush`
 *   - `Shaders/Private/TemporalSuperResolution/TSRColorSpace.ush`
 *   - `Shaders/Private/TemporalSuperResolution/TSRClosestOccluder.ush`
 *   - `Shaders/Private/TemporalSuperResolution/TSRReprojectionField.ush`
 *   - `Shaders/Private/TemporalSuperResolution/TSRDepthVelocityAnalysis.ush`
 *   - `Shaders/Private/TextureSampling.ush` (bilinear sample infos,
 *     Catmull-Rom sample set)
 *   - `Shaders/Private/FastMathThirdParty.ush` (`atan2Fast`)
 *   - `Shaders/Private/RandomPCG.ush` (`Rand3DPCG16`, `Rand16ToFloat`)
 *   - `Shaders/Private/RandomInterleavedGradientNoise.ush`
 *
 * Coordinate conventions kept identical to UE:
 *   - Positions use `ViewportUV` (0..1, top-left origin) and `ScreenPos`
 *     (`ViewportUVToScreenPos`: x = 2u-1, y = 1-2v).  Every FScreenTransform
 *     is a component-wise affine map `p * Scale + Bias` (ApplyScreenTransform
 *     in TSRCommon.ush).
 *   - Device Z is clip.z / clip.w in [0, 1]; the engine renders with a
 *     REVERSED depth buffer (near = 1, far = 0).  `convertFromDeviceZ` is
 *     derived from the actual projection matrix
 *     (`W = e14 / (deviceZ + e10)`, see the header of `tsr.ts`).
 */

import {
    abs,
    and,
    bitcast,
    ceil,
    cos,
    div,
    dot,
    float,
    floor,
    ivec2,
    fract,
    length,
    max,
    min,
    or,
    pow,
    round,
    select,
    sign,
    sin,
    sqrt,
    texture,
    textureSize,
    uint,
    vec2,
    vec3,
    vec4
} from "three/tsl";

// ---------------------------------------------------------------------------
// Constants (TSRCommon.ush, TSRKernels.ush, TSRColorSpace.ush)
// ---------------------------------------------------------------------------

/** BICUBIC_CATMULL_ROM_SAMPLES (TextureSampling.ush:100). */
export const CATMULL_ROM_SAMPLES = 5;
/** SPATIAL_ANTI_ALIASER_MIN_LUMIMANCE (TSRSpatialAntiAliasing.ush:10). */
export const SPATIAL_AA_MIN_LUMINANCE = 0.05;
/** VELOCITY_HOLE_FILLING_* (TSRClosestOccluder.ush:12-15). */
export const HOLE_FILLING_BITS = 18;
export const HOLE_FILLING_LENGTH_BITS = 13;
export const HOLE_FILLING_ANGLE_BITS = HOLE_FILLING_BITS - HOLE_FILLING_LENGTH_BITS;
export const HOLE_FILLING_LENGTH_PRECISION = Math.pow(2, 5); // pow(2.0, 5)
/** MAX_DEVICE_Z_ERROR (TSRDepthVelocityAnalysis.ush:20). */
export const MAX_DEVICE_Z_ERROR = 64.0;
/** kMoireLumaToChannel / kHistoryAccumulationPreceptionAdd / kGCSPreceptionAdd
 *  (TSRColorSpace.ush:46-50). */
export const MOIRE_LUMA_TO_CHANNEL = 3.0;
export const HISTORY_ACCUMULATION_PERCEPTION_ADD = 1.0;
export const GCS_PERCEPTION_ADD = 0.17;
/** HDR_WEIGHT_SAFE_MIN_VALUE (TSRColorSpace.ush:53). */
export const HDR_WEIGHT_SAFE_MIN_VALUE = 0.0001;
/** LargestNormalNumber * 0.25 (TSRColorSpace.ush:42-43). */
export const LARGEST_SCENE_COLOR = 65504.0 * 0.25;

/** MaxHalfFloat (Common.ush) — largest half. */
export const MAX_HALF_FLOAT = 65504.0;
/** Max10BitsFloat (Common.ush). */
export const MAX_10BITS_FLOAT = 65024.0;

/** kVelocityJacobianRange / kVelocityJacobianBits (TSRReprojectionField.ush:107-109). */
export const VELOCITY_JACOBIAN_RANGE = 2.0;
export const VELOCITY_JACOBIAN_BITS = 8;

/** SPATIAL_ANTI_ALIASING_OFFSET_RANGE / BITDEPTH (TSRSpatialAntiAliasing.ush:637-638). */
export const AA_OFFSET_RANGE = 0.5;
export const AA_OFFSET_BITS = 4;

/** kFullDilateBoundary (TSRReprojectionField.ush:17). */
export const FULL_DILATE_BOUNDARY_X = 0.0;
export const FULL_DILATE_BOUNDARY_Y = 1.0;

/** RejectShading mode constants (TSRShadingAnalysis.ush:18-19). */
export const REJECT_SHADING_RESPONSIVE = 0;
export const REJECT_SHADING_STABILITY = 1;

/** FilteringWeight (TSRShadingAnalysis.ush:25). */
export const REJECT_FILTERING_WEIGHT = 1.0 / (1.0 + 4 * 0.5 + 4 * 0.25);

/** Measurement of the back buffer LDR quantization error (TSRColorSpace.ush:244-248). */
export const BACKBUFFER_LDR_QUANTIZATION_ERROR = 0.5 / 1024.0;

/** Smallest half normal (LargestNormalNumber rounding helpers in shaders use 0.000061). */
export const HALF_MIN_NORMAL = 0.000061;

// ---------------------------------------------------------------------------
// FScreenTransform (component-wise affine: p' = p * scale + bias)
// ---------------------------------------------------------------------------

export interface ScreenTransform {
    /** Per-component scale. */
    sx: number;
    sy: number;
    /** Per-component bias. */
    bx: number;
    by: number;
}

export const identityTransform = (): ScreenTransform => ({ sx: 1, sy: 1, bx: 0, by: 0 });

/** Compose `a` then `b`: (a∘b)(p) = b(a(p)) — matches UE's `A * B` convention. */
export function composeTransform(a: ScreenTransform, b: ScreenTransform): ScreenTransform {
    return {
        sx: a.sx * b.sx,
        sy: a.sy * b.sy,
        bx: a.bx * b.sx + b.bx,
        by: a.by * b.sy + b.by
    };
}

export function addTransform(a: ScreenTransform, v: number): ScreenTransform {
    return { sx: a.sx, sy: a.sy, bx: a.bx + v, by: a.by + v };
}

export function subTransform(a: ScreenTransform, v: number): ScreenTransform {
    return { sx: a.sx, sy: a.sy, bx: a.bx - v, by: a.by - v };
}

export function scaleTransform(a: ScreenTransform, s: number): ScreenTransform {
    return { sx: a.sx / s, sy: a.sy / s, bx: a.bx / s, by: a.by / s };
}

/** ViewportUV -> ScreenPos (FScreenTransform::ViewportUVToScreenPos). */
export const VIEWPORT_UV_TO_SCREEN_POS: ScreenTransform = { sx: 2, sy: -2, bx: -1, by: 1 };
/** ScreenPos -> ViewportUV (FScreenTransform::ScreenPosToViewportUV). */
export const SCREEN_POS_TO_VIEWPORT_UV: ScreenTransform = { sx: 0.5, sy: -0.5, bx: 0.5, by: 0.5 };

/** `FScreenTransform::DispatchThreadIdToViewportUV(rect)`. */
export function dispatchThreadIdToViewportUV(
    minX: number,
    minY: number,
    sizeX: number,
    sizeY: number
): ScreenTransform {
    return {
        sx: 1 / sizeX,
        sy: 1 / sizeY,
        bx: (0.5 - minX) / sizeX,
        by: (0.5 - minY) / sizeY
    };
}

/**
 * `FScreenTransform::ChangeTextureBasisFromTo` equivalent:
 *   TexelPosition -> ScreenPosition over a viewport.
 * texel position is in extent pixels; the viewport rect is [min,max).
 */
export function texelPosToScreenPos(
    minX: number,
    minY: number,
    sizeX: number,
    sizeY: number
): ScreenTransform {
    return {
        sx: (2 * 1) / sizeX,
        sy: (-2 * 1) / sizeY,
        bx: (-2 * minX) / sizeX - 1,
        by: (2 * minY) / sizeY + 1
    };
}

/** ViewportUV -> TexelPosition over a viewport. */
export function viewportUVToTexelPos(
    minX: number,
    minY: number,
    sizeX: number,
    sizeY: number
): ScreenTransform {
    return { sx: sizeX, sy: sizeY, bx: minX, by: minY };
}

/** ScreenPosition -> TextureUV over a viewport of a texture of given extent. */
export function screenPosToTextureUV(
    minX: number,
    minY: number,
    sizeX: number,
    sizeY: number,
    extentX: number,
    extentY: number
): ScreenTransform {
    const t = composeTransform(SCREEN_POS_TO_VIEWPORT_UV, {
        sx: sizeX / extentX,
        sy: sizeY / extentY,
        bx: minX / extentX,
        by: minY / extentY
    });
    return t;
}

/** TextureUV -> ViewportUV over a viewport of a texture of given extent. */
export function textureUVToViewportUV(
    minX: number,
    minY: number,
    sizeX: number,
    sizeY: number,
    extentX: number,
    extentY: number
): ScreenTransform {
    return {
        sx: extentX / sizeX,
        sy: extentY / sizeY,
        bx: -minX / sizeX,
        by: -minY / sizeY
    };
}

export interface ViewportParams {
    extentX: number;
    extentY: number;
    invExtentX: number;
    invExtentY: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    sizeX: number;
    sizeY: number;
    invSizeX: number;
    invSizeY: number;
    /** ScreenPosToViewportScale (GetScreenPassTextureViewportParameters). */
    screenPosToViewportScaleX: number;
    screenPosToViewportScaleY: number;
    screenPosToViewportBiasX: number;
    screenPosToViewportBiasY: number;
    uvMinX: number;
    uvMinY: number;
    uvMaxX: number;
    uvMaxY: number;
    uvBilinearMinX: number;
    uvBilinearMinY: number;
    uvBilinearMaxX: number;
    uvBilinearMaxY: number;
}

/** `GetScreenPassTextureViewportParameters` (ScreenPass.cpp). */
export function getViewportParams(
    extentX: number,
    extentY: number,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number
): ViewportParams {
    const sizeX = maxX - minX;
    const sizeY = maxY - minY;
    const invExtentX = 1 / extentX;
    const invExtentY = 1 / extentY;
    const uvMinX = minX * invExtentX;
    const uvMinY = minY * invExtentY;
    const uvMaxX = maxX * invExtentX;
    const uvMaxY = maxY * invExtentY;
    return {
        extentX,
        extentY,
        invExtentX,
        invExtentY,
        minX,
        minY,
        maxX,
        maxY,
        sizeX,
        sizeY,
        invSizeX: 1 / sizeX,
        invSizeY: 1 / sizeY,
        screenPosToViewportScaleX: 0.5 * sizeX,
        screenPosToViewportScaleY: -0.5 * sizeY,
        screenPosToViewportBiasX: 0.5 * sizeX + minX,
        screenPosToViewportBiasY: 0.5 * sizeY + minY,
        uvMinX,
        uvMinY,
        uvMaxX,
        uvMaxY,
        uvBilinearMinX: uvMinX + 0.5 * invExtentX,
        uvBilinearMinY: uvMinY + 0.5 * invExtentY,
        uvBilinearMaxX: uvMaxX - 0.5 * invExtentX,
        uvBilinearMaxY: uvMaxY - 0.5 * invExtentY
    };
}

// ---------------------------------------------------------------------------
// TSL helpers: screen transforms
// ---------------------------------------------------------------------------

/**
 * ApplyScreenTransform (TSRCommon.ush:250-264): component-wise affine.
 * `t` is a node built from the four components (see `uniformTransform`).
 */
export const applyTransform = (p: any, t: { scale: any; bias: any }): any =>
    p.mul(t.scale).add(t.bias);

/** ViewportUV -> ScreenPos. */
export const viewportUVToScreenPos = (uv: any): any =>
    vec2(uv.x.mul(2).sub(1), float(1).sub(uv.y.mul(2)));

/** ScreenPos -> ViewportUV. */
export const screenPosToViewportUV = (p: any): any =>
    vec2(p.x.mul(0.5).add(0.5), float(0.5).sub(p.y.mul(0.5)));

// ---------------------------------------------------------------------------
// TSL helpers: texture access
// ---------------------------------------------------------------------------

/**
 * Pack a 32-bit payload into four normalized bytes.
 * WGSL `textureLoad` always returns a vec4 and three's integer-texture nodes
 * type the load as a scalar, which produces invalid WGSL for bit ops; storing
 * the bytes in a plain rgba8unorm texture keeps every texture load a float
 * vec4 and the payload round-trips exactly.
 */
export const encodeBytes = (value: any): any =>
    vec4(
        float(value.bitAnd(0xff)).mul(1 / 255),
        float(value.shiftRight(8).bitAnd(0xff)).mul(1 / 255),
        float(value.shiftRight(16).bitAnd(0xff)).mul(1 / 255),
        float(value.shiftRight(24).bitAnd(0xff)).mul(1 / 255)
    );

/** Inverse of {@link encodeBytes}: four normalized bytes to the 32-bit payload. */
export const decodeBytes = (c: any): any => {
    const byte = (v: any): any => uint(min(max(floor(v.mul(255).add(0.5)), 0), 255));
    return byte(c.x)
        .bitOr(byte(c.y).shiftLeft(8))
        .bitOr(byte(c.z).shiftLeft(16))
        .bitOr(byte(c.w).shiftLeft(24));
};

/**
 * Point-sample a raw Texture/StorageTexture at an integer texel.
 *
 * Implemented as a texture() sample at the texel centre instead of
 * `TextureNode.load()`: WGSL `textureLoad` always returns a vec4 while
 * three's load node is typed from the format (a scalar for single-channel
 * formats), so any swizzle/bit operation on a load silently degrades to
 * vec4 operations and produces invalid WGSL. Sampling keeps the node type and
 * the generated expression aligned (the sample sits exactly on the texel
 * centre, so the filtered result is the texel value).
 */
export const loadTex = (tex: any, coord: any): any => {
    // TSR's own textures are RGBA storage textures, whose `TextureNode.load`
    // is typed `vec4` exactly like the sampler result — for those use the
    // texel load (UE's `Texture[PixelPos]`), which avoids the per-sample
    // `textureSize` + uv division and the implicit-LOD path that `texture()`
    // lowers to in a compute shader.  Other formats keep the sample path (the
    // load node's type is derived from the format and would break swizzles).
    const isRgbaStorage =
        tex != null &&
        (tex.format === 1023 || tex.format === 1022) && // RGBAFormat (three r187)
        tex.isStorageTexture === true;
    if (isRgbaStorage) {
        return texture(tex).load(ivec2(coord));
    }
    const size = textureSize(texture(tex), 0);
    return texture(
        tex,
        vec2(coord)
            .add(0.5)
            .div(vec2(size))
    );
};

/** Filtered sample on a raw texture (same reason). */
export const sampleTex = (tex: any, uv: any): any => texture(tex, uv);

// ---------------------------------------------------------------------------
// TSL helpers: math primitives
// ---------------------------------------------------------------------------

/** SafeRcp (TSRCommon.ush:377-398). */
export const safeRcp = (x: any): any => select(x.greaterThan(0), float(1).div(x), float(0));

/** sign_bit (TSRCommon.ush:223).
 *  Returns 0 or 1 for the sign of x (as uint). */
export const signBit = (x: any): any => x.lessThan(0).toFloat();

/** `med3` fallback chain: median of three (TSRKernels.ush / LMHOperator). */
export const med3 = (a: any, b: any, c: any): any => {
    const x = min(b, c);
    const y = max(b, c);
    const lo = min(a, x);
    const z = max(a, x);
    return min(z, y);
};

/** atan2Fast (FastMathThirdParty.ush:192-210). */
export const atan2Fast = (y: any, x: any): any => {
    const t0 = max(abs(x), abs(y)).toVar();
    const t1 = min(abs(x), abs(y)).toVar();
    const t3 = t1.div(t0).toVar();
    const t4 = t3.mul(t3).toVar();
    let poly = float(0.0872929);
    poly = poly.mul(t4).sub(0.301895);
    poly = poly.mul(t4).add(1.0);
    const r = poly.mul(t3).toVar();
    const byY = select(abs(y).greaterThan(abs(x)), float(0.5 * Math.PI).sub(r), r);
    const byX = select(x.lessThan(0), float(Math.PI).sub(byY), byY);
    return select(y.lessThan(0), byX.negate(), byX);
};

/** Rand3DPCG16 (RandomPCG.ush:12-42): returns the top 16 bits of x. */
export const rand3DPCG16X = (px: any, py: any, pz: any): any => {
    // uint() at entry, see rand3DPCG16.
    const vx = px.toUint().toVar();
    const vy = py.toUint().toVar();
    const vz = pz.toUint().toVar();
    vx.assign(vx.mul(1664525).add(1013904223));
    vy.assign(vy.mul(1664525).add(1013904223));
    vz.assign(vz.mul(1664525).add(1013904223));
    // two MAD Feistel rounds on all three components
    for (let i = 0; i < 2; i++) {
        vx.assign(vx.add(vy.mul(vz)));
        vy.assign(vy.add(vz.mul(vx)));
        vz.assign(vz.add(vx.mul(vy)));
    }
    return vx.shiftRight(16);
};

/** `Rand3DPCG16` (RandomPCG.ush:12-42) with all three 16-bit results. */
export const rand3DPCG16 = (px: any, py: any, pz: any): any => {
    // uint() at entry: callers pass int-typed pixel coordinates, and >> on an
    // i32 node is arithmetic — the sign extension turned ~half of the 16-bit
    // randoms into negative values (E outside [0, 1]).
    const vx = px.toUint().toVar();
    const vy = py.toUint().toVar();
    const vz = pz.toUint().toVar();
    vx.assign(vx.mul(1664525).add(1013904223));
    vy.assign(vy.mul(1664525).add(1013904223));
    vz.assign(vz.mul(1664525).add(1013904223));
    for (let i = 0; i < 2; i++) {
        vx.assign(vx.add(vy.mul(vz)));
        vy.assign(vy.add(vz.mul(vx)));
        vz.assign(vz.add(vx.mul(vy)));
    }
    return vec3(vx.shiftRight(16), vy.shiftRight(16), vz.shiftRight(16));
};

/** Rand16ToFloat (RandomPCG.ush:107-110). */
export const rand16ToFloat = (bits: any): any => float(bits).mul(1 / 65536);

/** InterleavedGradientNoise (RandomInterleavedGradientNoise.ush:11-18). */
export const interleavedGradientNoise = (uv: any, frameId: any): any => {
    // uv += FrameId * (float2(47, 17) * 0.695)
    const shifted = uv.add(vec2(frameId.mul(47 * 0.695), frameId.mul(17 * 0.695))).toVar();
    const magic = vec3(0.06711056, 0.00583715, 52.9829189);
    return fract(magic.z.mul(fract(dot(shifted, magic.xy))));
};

// ---------------------------------------------------------------------------
// TSL helpers: device depth
// ---------------------------------------------------------------------------

/**
 * `ConvertFromDeviceZ` (Common.ush:1373-1377) specialised for a perspective
 * projection (the engine's VRM camera is always perspective).  `uDepthToW`
 * holds (A, B) from the projection matrix: W = A / (deviceZ + B).
 */
export const convertFromDeviceZ = (deviceZ: any, depthToW: any): any =>
    depthToW.x.div(deviceZ.add(depthToW.y));

/** `ConvertToDeviceZ` (Common.ush:1354-1368) inverse of the above. */
export const convertToDeviceZ = (sceneDepth: any, depthToW: any): any =>
    depthToW.x.div(sceneDepth).sub(depthToW.y);

/** `GetDepthPixelRadiusForProjectionType` (Common.ush:1489-1492) for perspective:
 *  View.WorldDepthToPixelWorldRadius = (2*tanHalfFovY/ViewSizeY, 0). */
export const depthPixelRadius = (sceneDepth: any, k: any): any => k.mul(sceneDepth);

/** `ComputePixelDeviceZError` (TSRDepthVelocityAnalysis.ush:41-47). */
export const computePixelDeviceZError = (deviceZ: any, depthToW: any, k: any): any => {
    // `.toVar()`: `depth` feeds two expressions and TSL would otherwise emit
    // the (expensive) division in `convertFromDeviceZ` once per use.
    const depth = convertFromDeviceZ(deviceZ, depthToW).toVar();
    const corrected = convertToDeviceZ(depthPixelRadius(depth, k).mul(2).add(depth), depthToW);
    return abs(corrected.sub(deviceZ));
};

/** `GetScreenPositionForProjectionType` (Common.ush:1477-1482) perspective. */
export const screenPositionForProjection = (screenPos: any, sceneDepth: any): any =>
    screenPos.mul(sceneDepth);

// ---------------------------------------------------------------------------
// TSL helpers: closest-occluder encode/decode (TSRClosestOccluder.ush)
// ---------------------------------------------------------------------------

/** `QuantizeHoleFillingVelocity` (TSRClosestOccluder.ush:42-53). */
export const quantizeHoleFillingVelocity = (vel: any): { angle: any; length: any } => {
    const angleBitDepth = Math.pow(2, HOLE_FILLING_ANGLE_BITS);
    return {
        angle: atan2Fast(vel.y, vel.x)
            .mul((0.5 * angleBitDepth) / Math.PI)
            .add(0.5 * angleBitDepth),
        length: length(vel).mul(HOLE_FILLING_LENGTH_PRECISION)
    };
};

/** `EncodeHoleFillingVelocity` (TSRClosestOccluder.ush:56-70). */
export const encodeHoleFillingVelocity = (vel: any): any => {
    const angleBitDepth = Math.pow(2, HOLE_FILLING_ANGLE_BITS);
    const lengthBitDepth = Math.pow(2, HOLE_FILLING_LENGTH_BITS);
    const { angle, length: len } = quantizeHoleFillingVelocity(vel);
    const iAngle = round(angle).toUint().bitAnd(angleBitDepth - 1);
    const iLen = min(max(ceil(len), float(0)), float(lengthBitDepth - 1)).toUint();
    return iAngle.mul(lengthBitDepth).add(iLen);
};

/** `DecodeHoleFillingVelocity` (TSRClosestOccluder.ush:73-87). */
export const decodeHoleFillingVelocity = (encoded: any): { angle: any; length: any } => {
    const angleBitDepth = Math.pow(2, HOLE_FILLING_ANGLE_BITS);
    const lengthBitDepth = Math.pow(2, HOLE_FILLING_LENGTH_BITS);
    const iLen = encoded.mod(lengthBitDepth);
    const iAngle = encoded.shiftRight(HOLE_FILLING_LENGTH_BITS).mod(angleBitDepth);
    return {
        length: float(iLen).mul(1 / HOLE_FILLING_LENGTH_PRECISION),
        angle: float(iAngle).mul((Math.PI * 2) / angleBitDepth).sub(Math.PI)
    };
};

/** `GetMaxEncodableHoleFillingPixelLength` (TSRClosestOccluder.ush:90-96). */
export const maxEncodableHoleFillingLength = (): number =>
    (Math.pow(2, HOLE_FILLING_LENGTH_BITS) - 1.5) / HOLE_FILLING_LENGTH_PRECISION;

/** `CartesianHoleFillingVelocity` (TSRClosestOccluder.ush:34-39). */
export const cartesianHoleFillingVelocity = (angle: any, len: any): any => {
    const dir = vec2(cos(angle), sin(angle));
    return dir.mul(len);
};

// ---------------------------------------------------------------------------
// TSL helpers: reprojection field encodings (TSRReprojectionField.ush)
// ---------------------------------------------------------------------------

/** `EncodeReprojectionOffset` (TSRReprojectionField.ush:19-22). */
export const encodeReprojectionOffset = (offset: any): any =>
    offset.x.add(1).toUint().add(offset.y.add(1).toUint().shiftLeft(2));

/** `EncodeReprojectionBoundary` (TSRReprojectionField.ush:25-34). */
export const encodeReprojectionBoundary = (offset: any, boundary: any): any => {
    const encodedOffset = encodeReprojectionOffset(offset);
    let bits = round(boundary.mul(1023)).add(1024).toInt();
    bits = min(max(bits, float(1)), float(2047)).toInt();
    return encodedOffset
        .bitOr(bits.x.toUint().shiftLeft(4))
        .bitOr(bits.y.toUint().shiftLeft(15));
};

/** `DecodeReprojectionOffset` (TSRReprojectionField.ush:37-41). */
export const decodeReprojectionOffset = (encoded: any): any => {
    const ux = encoded.bitAnd(0x3);
    const uy = encoded.shiftRight(2).bitAnd(0x3);
    return vec2(float(ux).sub(1), float(uy).sub(1));
};

/** `HasEncodedReprojectionOffset` (TSRReprojectionField.ush:44-49). */
export const hasEncodedReprojectionOffset = (encoded: any): any =>
    encoded.bitAnd(0xf).notEqual(5);

/**
 * `EncodeReprojectionBoundary(0, kFullDilateBoundary)` — the value that
 * FetchVelocityDilateBoundary compares against to detect "no boundary"
 * (TSRUpdateHistory.usf:607).  5 = EncodeReprojectionOffset(0, 0); the
 * boundary bits are round(b * 1023) + 1024 for kFullDilateBoundary = (0, 1).
 */
export const ENCODED_REPROJECTION_NO_BOUNDARY = (5 | (1024 << 4) | (2047 << 15)) >>> 0;

/** `DecodeReprojectionBoundary` (TSRReprojectionField.ush:52-57). */
export const decodeReprojectionBoundary = (encoded: any): any => {
    const bx = encoded.shiftRight(4).bitAnd(0x7ff);
    const by = encoded.shiftRight(15).bitAnd(0x7ff);
    return vec2(float(bx).sub(1024), float(by).sub(1024))
        .mul(1 / 1023)
        .clamp(-1, 1);
};

/** `ComputeReprojectionBoundaryCoverage` (TSRReprojectionField.ush:60-64). */
export const reprojectionBoundaryCoverage = (boundary: any): any => length(boundary);

/** `IsHistoryPixelWithinOffsetBoundary` (TSRReprojectionField.ush:67-77). */
export const isHistoryPixelWithinOffsetBoundary = (
    dInputKO: any,
    boundary: any,
    historyToInputFactor: any
): any => {
    // dInputKC = 0.5 - float2(sign_bit(ReprojectionBoundary))
    const dInputKC = vec2(float(0.5).sub(boundary.x.lessThan(0).toFloat()),
                          float(0.5).sub(boundary.y.lessThan(0).toFloat()));
    const dInputOR = dInputKC.mul(historyToInputFactor);
    const dInputBC = boundary;
    const dInputBR = dInputBC.sub(dInputKC).add(dInputKO).add(dInputOR);
    return dot(dInputBR, dInputBC).greaterThan(0);
};

/** `EncodeReprojectionVector` (TSRReprojectionField.ush:83-93).
 *  Encodes NDC screen velocity into 2 × 16 bit with UE's ±2 range mapping. */
export const encodeReprojectionVector = (v: any): any => {
    const enc = v.mul(0.499 * 0.5).add(32767 / 65535);
    const unorm = enc.mul(65535).add(0.5).clamp(0, 65535).toUint();
    return unorm.x.bitOr(unorm.y.shiftLeft(16));
};

/** `DecodeReprojectionVector` (TSRReprojectionField.ush:96-102). */
export const decodeReprojectionVector = (encoded: any): any => {
    const ux = encoded.bitAnd(0xffff);
    const uy = encoded.shiftRight(16).bitAnd(0xffff);
    const invDiv = 1.0 / (0.499 * 0.5);
    const x = float(ux).mul(1 / 65535).mul(invDiv).sub((32767 / 65535) * invDiv);
    const y = float(uy).mul(1 / 65535).mul(invDiv).sub((32767 / 65535) * invDiv);
    return vec2(x, y);
};

/** `EncodeReprojectionJacobian` (TSRReprojectionField.ush:112-133). */
export const encodeReprojectionJacobian = (jacobian: any): any => {
    const range = float(2.0);
    const bits = VELOCITY_JACOBIAN_BITS;
    const encodingRange = Math.pow(2, bits - 1) - 1;
    const encodingOffset = encodingRange + 0.5;
    const encodingMultiply = encodingRange / 2.0;
    // jacobian: mat2-like {col0: vec2, col1: vec2}
    let c0 = jacobian.c0.clamp(range.negate(), range).toVar();
    let c1 = jacobian.c1.clamp(range.negate(), range).toVar();
    // sign() * sqrt(abs()) * sqrt(range) — square-root encoding
    c0 = sign(c0).mul(sqrt(abs(c0))).mul(Math.sqrt(2.0));
    c1 = sign(c1).mul(sqrt(abs(c1))).mul(Math.sqrt(2.0));
    const d00 = c0.x.mul(encodingMultiply).add(encodingOffset).toUint();
    const d01 = c0.y.mul(encodingMultiply).add(encodingOffset).toUint();
    const d10 = c1.x.mul(encodingMultiply).add(encodingOffset).toUint();
    const d11 = c1.y.mul(encodingMultiply).add(encodingOffset).toUint();
    return d00
        .bitOr(d01.shiftLeft(bits * 1))
        .bitOr(d10.shiftLeft(bits * 2))
        .bitOr(d11.shiftLeft(bits * 3));
};

/** `DecodeReprojectionJacobian` (TSRReprojectionField.ush:136-156). */
export const decodeReprojectionJacobian = (encoded: any): any => {
    const bits = VELOCITY_JACOBIAN_BITS;
    const mask = Math.pow(2, bits) - 1;
    const range = 2.0;
    const encodingRange = Math.pow(2, bits - 1) - 1;
    const decodingMultiply = range / encodingRange;
    const d00 = float(encoded.bitAnd(mask));
    const d01 = float(encoded.shiftRight(bits).bitAnd(mask));
    const d10 = float(encoded.shiftRight(bits * 2).bitAnd(mask));
    const d11 = float(encoded.shiftRight(bits * 3).bitAnd(mask));
    const unbend = (v: any): any => v.mul(decodingMultiply).sub(range).toVar();
    const v00 = unbend(d00).mul(abs(unbend(d00))).mul(1 / range);
    const v01 = unbend(d01).mul(abs(unbend(d01))).mul(1 / range);
    const v10 = unbend(d10).mul(abs(unbend(d10))).mul(1 / range);
    const v11 = unbend(d11).mul(abs(unbend(d11))).mul(1 / range);
    return { c0: vec2(v00, v01), c1: vec2(v10, v11) };
};

/** `ComputeReprojectionUpscaleFactorFromJacobian` (TSRReprojectionField.ush:159-166). */
export const reprojectionUpscaleFactorFromJacobian = (jacobian: any): any => {
    const e = vec2(1, 0).add(jacobian.c0);
    const s = vec2(0, 1).add(jacobian.c1);
    return sqrt(
        max(dot(e, e), 1).mul(max(dot(s, s), 1))
    );
};

/** `EncodeSpatialAntiAliasingOffset` (TSRSpatialAntiAliasing.ush:641-658). */
export const encodeSpatialAAOffset = (offsetX: any, offsetY: any): any => {
    const mask = (1 << AA_OFFSET_BITS) - 1;
    const zero = Math.floor(mask / 2);
    const multiply = zero / AA_OFFSET_RANGE;
    const ex = min(max(round(offsetX.mul(multiply)).toInt().add(1 + zero), 1), mask).toUint();
    const ey = min(max(round(offsetY.mul(multiply)).toInt().add(1 + zero), 1), mask).toUint();
    return ex.bitOr(ey.shiftLeft(AA_OFFSET_BITS));
};

/** `DecodeSpatialAntiAliasingOffset` (TSRSpatialAntiAliasing.ush:661-673). */
export const decodeSpatialAAOffset = (encoded: any): any => {
    const mask = (1 << AA_OFFSET_BITS) - 1;
    const zero = Math.floor(mask / 2);
    const multiply = AA_OFFSET_RANGE / zero;
    const ex = encoded.bitAnd(mask);
    const ey = encoded.shiftRight(AA_OFFSET_BITS).bitAnd(mask);
    return vec2(float(ex).mul(multiply), float(ey).mul(multiply)).sub(
        float(1 + zero).mul(multiply)
    );
};

// ---------------------------------------------------------------------------
// TSL helpers: colour spaces (TSRColorSpace.ush)
// ---------------------------------------------------------------------------

/** `LinearToGCS` (TSRColorSpace.ush:59-69). */
export const linearToGCS3 = (linear: any): any =>
    linear.mul(safeRcp(linear.add(GCS_PERCEPTION_ADD)));

/** `GCSToLinear` (TSRColorSpace.ush:72-85). */
export const gcsToLinear3 = (gcs: any): any => {
    const minus = float(1).sub(gcs);
    const ldrToLinear = min(float(GCS_PERCEPTION_ADD).div(minus), MAX_HALF_FLOAT);
    return gcs.mul(ldrToLinear);
};

/** `PreExposureCorrectGCS` (TSRColorSpace.ush:87-96). */
export const preExposureCorrectGCS3 = (gcs: any, correction: any): any =>
    linearToGCS3(gcsToLinear3(gcs).mul(correction));

/** `GCSToSMCS` / `SMCSToGCS` (TSRColorSpace.ush:102-132). */
export const gcsToSMCS3 = (gcs: any): any => gcs.mul(gcs);
export const smcsToGCS3 = (smcs: any): any => sqrt(smcs);

/** `LinearToSMCS` / `SMCSToLinear`. */
export const linearToSMCS3 = (linear: any): any => gcsToSMCS3(linearToGCS3(linear));
export const smcsToLinear3 = (smcs: any): any => gcsToLinear3(smcsToGCS3(smcs));

/** `Luma4` (TSRColorSpace.ush:167-188): (2G + R + B). */
export const luma4 = (color: any): any =>
    color.y.mul(2).add(color.x.add(color.z));

/** `HdrWeightY` (TSRColorSpace.ush:191-202). */
export const hdrWeightY = (luma: any): any =>
    max(float(HDR_WEIGHT_SAFE_MIN_VALUE), float(1).div(luma.add(4)));

/** `HdrWeightInvY` (TSRColorSpace.ush:205-214). */
export const hdrWeightInvY = (ldrLuma: any): any =>
    float(4).div(float(1).sub(ldrLuma));

/** `HdrWeight4` (TSRColorSpace.ush:217-238). */
export const hdrWeight4 = (color: any): any => hdrWeightY(luma4(color));

/** `MeasureBackbufferLDRQuantizationError` (TSRColorSpace.ush:243-248). */
export const measureBackbufferLDRQuantizationError = (): number =>
    BACKBUFFER_LDR_QUANTIZATION_ERROR;

/** `QuantizeForUNormRenderTarget` (TSRColorSpace.ush:253-263). */
export const quantizeForUNorm = (color: any, e: any, error: any): any =>
    color.add(error.mul(e.sub(0.5)));

/** `QuantizeForFloatRenderTarget` (TSRColorSpace.ush:265-293).
 *  32-bit branch: clears the low 23 mantissa bits of Color*QuantizationError. */
export const quantizeForFloat = (color: any, e: any, error: any): any => {
    const err = color.mul(error).toVar();
    // asfloat(asuint(x) & ~0x007FFFFF), per component (WGSL bitcast is
    // scalar-or-same-width-vector only).
    const maskComponent = (v: any): any =>
        // uint()-typed constant: a negative JS literal (~0x007fffff) becomes a
        // float constant whose u32() conversion is implementation-defined (0
        // on Metal), which silently disabled the dither.
        bitcast(bitcast(v, "uint").bitAnd(uint(0xff800000)), "float");
    const masked = vec3(maskComponent(err.x), maskComponent(err.y), maskComponent(err.z));
    return color.add(masked.mul(e));
};

// ---------------------------------------------------------------------------
// TSL helpers: sampling (TextureSampling.ush)
// ---------------------------------------------------------------------------

/** `GetBilinearSampleLevelInfos` — returns top-left pixel coord and frac. */
export const bilinearSampleInfos = (uv: any, extent: any): any => {
    const pixelCoord = uv.mul(extent);
    const shifted = pixelCoord.sub(0.5).toVar();
    const topLeft = floor(shifted).toVar();
    const interp = fract(shifted).toVar();
    return { topLeft, interp, pixelCoord };
};

/** `GetSampleWeight` for SampleId 0..3 (order: (0,0),(1,0),(0,1),(1,1)). */
export const bilinearSampleWeight = (interp: any, id: number): any => {
    const wx = [interp.x.oneMinus(), interp.x, interp.x.oneMinus(), interp.x][id];
    const wy = [interp.y.oneMinus(), interp.y.oneMinus(), interp.y, interp.y][id];
    return wx.mul(wy);
};

/** `GetSamplePixelCoord` for SampleId 0..3. */
export const bilinearSampleCoord = (topLeft: any, id: number): any => {
    const offs = [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1]
    ][id];
    return topLeft.add(vec2(offs[0], offs[1]));
};

/**
 * `GetBicubic2DCatmullRomSamples_Stubbe` (TSRKernels.ush:355-395).
 * Returns five (uv, weight) pairs in viewport UV space and the final
 * multiplier (always 1 for the Stubbe form used here).
 */
export const catmullRomSamples = (uv: any, size: any, invSize: any): any => {
    const pixelCoord = uv.mul(size);
    const iuv = floor(pixelCoord.sub(0.5)).add(1).toVar();
    const f = pixelCoord.sub(iuv).toVar();
    const f2 = f.mul(f).toVar();
    const f2x = f.add(f).toVar();
    const yx = f2.yx; // swizzle
    const uvOut = float(1.25).sub(f2).mul(f).add(0.5).toVar();
    const t0 = float(0.25).mul(f2).sub(0.0625).mul(float(1.125).sub(f2.yx.mul(0.5))).toVar();
    const w0 = t0.sub(f2x.mul(t0)).toVar();
    const w3 = t0.add(f2x.mul(t0)).toVar();
    const cuv = iuv.sub(0.5).mul(invSize).toVar();
    const uvScaled = uvOut.mul(invSize).toVar();
    const samples = [
        cuv.add(vec2(invSize.x.negate(), uvScaled.y)),
        cuv.add(vec2(invSize.x.mul(2), uvScaled.y)),
        cuv.add(uvScaled),
        cuv.add(vec2(uvScaled.x, invSize.y.negate())),
        cuv.add(vec2(uvScaled.x, invSize.y.mul(2)))
    ];
    const weights = [
        w0.x,
        w3.x,
        float(1).sub(w0.x).sub(w3.x).sub(w0.y).sub(w3.y),
        w0.y,
        w3.y
    ];
    return { uv: samples, weight: weights };
};

// ---------------------------------------------------------------------------
// TSL helpers: 3x3 convolution operators (TSRConvolutionNetwork.ush)
// ---------------------------------------------------------------------------

/**
 * The convolution operators below take **nine already-gathered samples**
 * (row-major: NW, N, NE, W, C, E, SW, S, SE) and reproduce UE's
 * Convolve1x3Then3x1 result.  In the port each sample comes from a staged
 * intermediate texture (see `reject.ts`), which is the semantic equivalent of
 * UE's LDS tile: the 3x3 neighbourhood is materialised instead of shared in
 * workgroup memory.
 */

/** WeightedSum3x3 with (1, 1, 1) vertical and (wx, wy, wz) horizontal —
 *  Blur3x3 / TotalVariation3x3 composed vertically then horizontally. */
const separable3x3 = (n: any[], wx: any, wy: any, wz: any, vertical: any): any => {
    // Samples are row-major (NW, N, NE, W, C, E, SW, S, SE): n[c] is the
    // NORTH row, n[c + 3] the center row, n[c + 6] the SOUTH row.  Vertical
    // pass per column: N*v.x + C*v.y + S*v.z (a previous version fed v.y to
    // the north row and v.z to the center, which made Blur3x3 asymmetric).
    const col = (c: number): any =>
        n[c]
            .mul(vertical.x)
            .add(n[c + 3].mul(vertical.y))
            .add(n[c + 6].mul(vertical.z));
    const c0 = col(0);
    const c1 = col(1);
    const c2 = col(2);
    return c1.mul(wy).add(c2.mul(wz)).add(c0.mul(wx));
};

/** `Blur3x3` (TSRConvolutionNetwork.ush:630-633): separable (0.25,0.5,0.25)². */
export const blur3x3 = (n: any[]): any =>
    separable3x3(n, 0.25, 0.5, 0.25, vec3(0.25, 0.5, 0.25));

/** Scalar variant of Blur3x3 (single-channel luma chains). */
export const blur3x3Scalar = (n: any[]): any => {
    // (0.25,0.5,0.25) vertical then horizontal, on plain floats.
    const col = (c: number): any =>
        n[c].mul(0.25).add(n[c + 3].mul(0.5)).add(n[c + 6].mul(0.25));
    return col(1).mul(0.5).add(col(2).mul(0.25)).add(col(0).mul(0.25));
};

/** Scalar variant of TotalVariation3x3. */
export const totalVariation3x3Scalar = (n: any[]): any => {
    const col = (c: number): any => n[c].mul(0.125).add(n[c + 3].mul(0.125)).add(n[c + 6].mul(0.125));
    return n[4].mul(1.125).sub(col(1).add(col(2)).add(col(0)));
};

/** `TotalVariation3x3` (TSRConvolutionNetwork.ush:654-667): 1.125*C - Sum. */
export const totalVariation3x3 = (n: any[]): any =>
    n[4]
        .mul(1.125)
        .sub(separable3x3(n, 1, 1, 1, vec3(0.125, 0.125, 0.125)));

/** `Min3x3` / `Max3x3`. */
export const min3x3 = (n: any[]): any =>
    min(min(min(n[0], n[1]), min(n[2], n[3])), min(min(n[4], n[5]), min(n[6], min(n[7], n[8]))));
export const max3x3 = (n: any[]): any =>
    max(max(max(n[0], n[1]), max(n[2], n[3])), max(max(n[4], n[5]), max(n[6], max(n[7], n[8]))));

/** `MinMax3x3` (TSRConvolutionNetwork.ush:820-860). */
export const minMax3x3 = (n: any[]): { min: any; max: any } => ({
    min: min3x3(n),
    max: max3x3(n)
});

/** `MaxMinusMin3x3` (TSRConvolutionNetwork.ush:862-871). */
export const maxMinusMin3x3 = (n: any[]): any => {
    const mm = minMax3x3(n);
    return mm.max.sub(mm.min);
};

/** `Clamp3x3` (TSRConvolutionNetwork.ush:876-887). */
export const clamp3x3 = (toClamp: any, boundary: any[]): any => {
    const mm = minMax3x3(boundary);
    return toClamp.clamp(mm.min, mm.max);
};

/** `LMHOperator` (TSRConvolutionNetwork.ush:997-1018). */
const lmh = (a: any, b: any, c: any): { l: any; m: any; h: any } => {
    const x = min(b, c);
    const y = max(b, c);
    const l = min(a, x);
    const z = max(a, x);
    return { l, m: min(z, y), h: max(z, y) };
};

/** `Median3x3` (TSRConvolutionNetwork.ush:1036-1071) — exact 3x3 median. */
export const median3x3 = (n: any[]): any => {
    // column groupings as in UE: (0,3,6), (1,4,7), (2,5,8)
    const c0 = lmh(n[0], n[3], n[6]);
    const c1 = lmh(n[1], n[4], n[7]);
    const c2 = lmh(n[2], n[5], n[8]);
    const m0 = max(c0.l, c1.l, c2.l);
    const m1 = med3(c0.m, c1.m, c2.m);
    const m2 = min(c0.h, c1.h, c2.h);
    return med3(m0, m1, m2);
};

/** `MaxRGBMinA3x3` (TSRConvolutionNetwork.ush:776-796): max RGB wall, min alpha. */
export const maxRGBMinA3x3 = (n: any[]): any => {
    const maxed = max(n[0].rgb, n[1].rgb)
        .max(n[2].rgb)
        .max(n[3].rgb)
        .max(n[4].rgb)
        .max(n[5].rgb)
        .max(n[6].rgb)
        .max(n[7].rgb)
        .max(n[8].rgb);
    const mined = min(n[0].a, n[1].a)
        .min(n[2].a)
        .min(n[3].a)
        .min(n[4].a)
        .min(n[5].a)
        .min(n[6].a)
        .min(n[7].a)
        .min(n[8].a);
    return vec4(maxed, mined);
};

/** `MaxRMinG3x3` (TSRConvolutionNetwork.ush:798-818): max R, min G. */
export const maxRMinG3x3 = (n: any[]): any => {
    const maxed = max(n[0].x, n[1].x)
        .max(n[2].x)
        .max(n[3].x)
        .max(n[4].x)
        .max(n[5].x)
        .max(n[6].x)
        .max(n[7].x)
        .max(n[8].x);
    const mined = min(n[0].y, n[1].y)
        .min(n[2].y)
        .min(n[3].y)
        .min(n[4].y)
        .min(n[5].y)
        .min(n[6].y)
        .min(n[7].y)
        .min(n[8].y);
    return vec2(maxed, mined);
};

/** `MinMaxPlus3x3` (TSRConvolutionNetwork.ush:963-979): plus-shaped 5 samples. */
export const minMaxPlus3x3 = (n: any[]): { min: any; max: any } => ({
    min: min(min(min(n[1], n[3]), n[4]), min(n[5], n[7])),
    max: max(max(max(n[1], n[3]), n[4]), max(n[5], n[7]))
});

/** `ClampPlus3x3` (TSRConvolutionNetwork.ush:981-992). */
export const clampPlus3x3 = (toClamp: any, n: any[]): any => {
    const mm = minMaxPlus3x3(n);
    return toClamp.clamp(mm.min, mm.max);
};

/** `ComputeSampleWeigth` (TSRKernels.ush:436-455). */
export const computeSampleWeight = (upscaleFactor: any, pixelDelta: any, minimalContribution: number): any => {
    const u2 = upscaleFactor.mul(upscaleFactor).toVar();
    const x2 = min(u2.mul(dot(pixelDelta, pixelDelta)), 1).toVar();
    return min(max(float(0.9).mul(x2).sub(1.9).mul(x2).add(1 + minimalContribution), 0), 1);
};

/** `IsOffScreenOrDisoccluded` (TSRCommon.ush:487-495). */
export const isOffScreenOrDisoccluded = (
    cameraCut: any,
    screenPos: any,
    parallaxRejected: any
): { offScreen: any; disoccluded: any } => {
    const isOutOfBounds = max(abs(screenPos.x), abs(screenPos.y)).greaterThanEqual(1);
    const offScreen = or(cameraCut.notEqual(0), isOutOfBounds);
    const disoccluded = and(offScreen.not(), parallaxRejected);
    return { offScreen, disoccluded };
};

/** `RejectionFactorToBlendFactor` (TSRCommon.ush:502-505). */
export const rejectionToBlend = (rejection: any): any => float(1).sub(rejection);

/** `ComputePrevWeightMultiplier` (TSRCommon.ush:497-500). */
export const prevWeightMultiplier = (blendFactor: any): any => float(1).sub(blendFactor).div(blendFactor);

/** `ComputePredictionCompleteness` (TSRCommon.ush:482-485). */
export const predictionCompleteness = (validity: any): any =>
    min(validity.mul(8).sub(0.2), 1).clamp(0, 1);

// ---------------------------------------------------------------------------
// TSL helpers: depth/velocity analysis (TSRDepthVelocityAnalysis.ush)
// ---------------------------------------------------------------------------

/**
 * `ComputeStaticVelocity` (TSRDepthVelocityAnalysis.ush:28-37).
 * `clipToPrevClip` maps current clip (ndc xyz + w=1) to previous clip.
 */
export const computeStaticVelocity = (screenPos: any, deviceZ: any, clipToPrevClip: any): any => {
    const posN = vec3(screenPos, deviceZ).toVar();
    const prevClip = clipToPrevClip.mul(vec4(posN, 1)).toVar();
    return posN.sub(prevClip.xyz.div(prevClip.w));
};

/** `EncodeDeviceZError` (TSRDepthVelocityAnalysis.ush:50-58). */
export const encodeDeviceZError = (prevClosestDeviceZ: any, parallaxDepthError: any, depthToW: any, k: any): any => {
    const pixelError = float(MAX_DEVICE_Z_ERROR).mul(
        computePixelDeviceZError(prevClosestDeviceZ, depthToW, k)
    );
    const relative = parallaxDepthError.div(pixelError);
    return min(max(ceil(min(max(relative, 0), 1).mul(255)), 0), 255).toUint();
};

/** `DecodeDeviceZError` (TSRDepthVelocityAnalysis.ush:61-68). */
export const decodeDeviceZError = (prevClosestDeviceZ: any, encoded: any, depthToW: any, k: any): any => {
    const pixelError = computePixelDeviceZError(prevClosestDeviceZ, depthToW, k);
    const relative = float(encoded).mul(MAX_DEVICE_Z_ERROR / 255);
    return pixelError.mul(relative);
};

/** `PackDepthAndOffset` / `UnpackDepthAndOffset` (TSRDepthVelocityAnalysis.ush:263-275). */
export const packDepthAndOffset = (offsetX: any, offsetY: any, deviceZ: any): any =>
    bitcast(deviceZ, "uint").shiftLeft(2).bitAnd(uint(0xfffffff0)).bitOr(
        offsetX.add(1).toUint().bitOr(offsetY.add(1).toUint().shiftLeft(2))
    );

export const unpackDepthAndOffset = (packed: any): { offsetX: any; offsetY: any; deviceZ: any } => ({
    deviceZ: bitcast(packed.bitAnd(uint(0xfffffff0)).shiftRight(2), "float"),
    offsetX: float(packed.bitAnd(0x3)).sub(1),
    offsetY: float(packed.shiftRight(2).bitAnd(0x3)).sub(1)
});

/** `ComputeReprojectionEdge` from two screen velocities (TSRDepthVelocityAnalysis.ush:549-557). */
export const computeReprojectionEdgeFromVelocity = (
    screenVelocity: any,
    dilatedScreenVelocity: any,
    screenVelToInputPixelVel: any
): any => {
    const delta = dilatedScreenVelocity.sub(screenVelocity).mul(screenVelToInputPixelVel);
    return min(max(float(1.1).sub(abs(delta).x.add(abs(delta).y)), 0), 1);
};
