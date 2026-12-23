/* Copyright (C) 2025 flywave.gl contributors */
/* Based on @pmndrs/upscaler and @pmndrs/motion-vectors v0.6.0 (MIT, (c) Dennis Smolek / Poimandres), itself including AMD FidelityFX Super Resolution code (MIT, (c) Advanced Micro Devices). Vendored source: https://github.com/pmndrs/upscaler */
/**
 * Shared WGSL chunks: the per-frame constants UBO (binding 0 of every pass)
 * and color/depth helpers used across passes.
 *
 * The `FsrConstants` layout must stay in sync with the TS-side writer in
 * `internal/ConstantsBuffer.ts` — offsets are documented on both sides.
 */

//* Flag Bits (must match ConstantsBuffer.ts)
export const FLAG_RESET = 1;
export const FLAG_REVERSED_DEPTH = 2;
export const FLAG_PERSPECTIVE = 4;
export const FLAG_INPUT_REINHARD = 8;
export const FLAG_INPUT_DISPLAY = 16;
export const FLAG_LOCKS = 32;
export const FLAG_AUTO_EXPOSURE = 64;
export const FLAG_SHADING_CHANGE = 128;
export const FLAG_REACTIVE = 256;
export const FLAG_RCAS_DENOISE = 512;
export const FLAG_EXTERNAL_EXPOSURE = 1024;
// Consumed only by the standalone moments pass (its own constants buffer).
export const FLAG_MOMENTS_YCOCG = 2048;
// Consumed only by the shading-change pass (declared in shadingChange.ts, not
// in WGSL_CONSTANTS, so the shared chunk and every other shader stay as they
// are): the detector's first frame after turning on seeds its luma history and
// block memory and reports no change (UpscalerCore's optionalPassTransition).
export const FLAG_SHADING_PRIME = 4096;

/** Per-frame constants uniform block. Binding 0 in every FSR pass. */
export const WGSL_CONSTANTS = /* wgsl */ `
struct FsrConstants {
    renderSize      : vec2f,  // offset  0 — jittered render resolution (px)
    displaySize     : vec2f,  // offset  8 — output resolution (px)
    renderSizeInv   : vec2f,  // offset 16
    displaySizeInv  : vec2f,  // offset 24
    jitter          : vec2f,  // offset 32 — current sub-pixel offset (render px, top-left origin)
    jitterPrev      : vec2f,  // offset 40
    motionScale     : vec2f,  // offset 48 — NDC velocity delta -> UV delta (0.5, -0.5)
    depthNearFar    : vec2f,  // offset 56 — camera near/far for linearization
    sharpness       : f32,    // offset 64 — RCAS attenuation 0..1 (1 = sharpest)
    maxAccumulation : f32,    // offset 68 — max history sample count
    exposure        : f32,    // offset 72 — pre-exposure before invertible tonemap
    deltaTime       : f32,    // offset 76 — seconds
    flags           : u32,    // offset 80 — FLAG_* bits
    frameIndex      : u32,    // offset 84
    debugMode       : u32,    // offset 88 — DebugView
    _pad            : u32,    // offset 92 — luminance pyramid's metering dim (32×32)
    historyWeightAmplitude : f32, // offset 96 — UE TSR WeightClampingPixelSpeedAmplitude (0 disables)
    invHistoryPixelSpeed   : f32, // offset 100 — UE TSR InvWeightClampingPixelSpeed (1 / pixelSpeed)
    ghostMix               : f32, // offset 104 — translucent layer mixFactor (0 disables translucency)
    ghostFadeDistance      : f32, // offset 108 — DepthFade Distance, metres per km of view depth
    _ghostPad0             : f32, // offset 112 — struct padded to 128 bytes
    _ghostPad1             : f32, // offset 116
    _ghostPad2             : f32, // offset 120
    _ghostPad3             : f32, // offset 124
}
@group(0) @binding(0) var<uniform> C : FsrConstants;

const FLAG_RESET : u32 = 1u;
const FLAG_REVERSED_DEPTH : u32 = 2u;
const FLAG_PERSPECTIVE : u32 = 4u;
const FLAG_INPUT_REINHARD : u32 = 8u;
const FLAG_INPUT_DISPLAY : u32 = 16u;
const FLAG_LOCKS : u32 = 32u;
const FLAG_AUTO_EXPOSURE : u32 = 64u;
const FLAG_SHADING_CHANGE : u32 = 128u;
const FLAG_REACTIVE : u32 = 256u;
const FLAG_RCAS_DENOISE : u32 = 512u;
const FLAG_EXTERNAL_EXPOSURE : u32 = 1024u;

fn hasFlag(bit : u32) -> bool { return (C.flags & bit) != 0u; }
`;

/** Luma + YCoCg color space helpers (YCoCg gives tighter AABBs for history clamping). */
export const WGSL_COLOR = /* wgsl */ `
fn luma(c : vec3f) -> f32 {
    return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

fn rgbToYCoCg(c : vec3f) -> vec3f {
    return vec3f(
         0.25 * c.r + 0.5 * c.g + 0.25 * c.b,
         0.5  * c.r             - 0.5  * c.b,
        -0.25 * c.r + 0.5 * c.g - 0.25 * c.b,
    );
}

fn yCoCgToRgb(c : vec3f) -> vec3f {
    return vec3f(
        c.x + c.y - c.z,
        c.x       + c.z,
        c.x - c.y - c.z,
    );
}

// UE TSR's Luma4 (TemporalSuperResolution/TSRColorSpace.ush:167-190): a cheap
// luma with the green channel dominant and no tonemap, scaled by 4. The *4
// cancels in the relative terms the history-weight clamp compares.
fn luma4(c : vec3f) -> f32 {
    return c.r + 2.0 * c.g + c.b;
}
`;

/**
 * Invertible tonemap pair (FSR2's `Tonemap`/`InverseTonemap`).
 *
 * Temporal accumulation happens in this compressed space so HDR fireflies
 * cannot dominate the running average; the final pass inverts it before the
 * display transform.
 */
export const WGSL_TONEMAP = /* wgsl */ `
fn tonemapInvertible(c : vec3f) -> vec3f {
    return c / (1.0 + max(max(c.r, c.g), max(c.b, 0.0)));
}

fn tonemapInvert(c : vec3f) -> vec3f {
    let m = min(max(max(c.r, c.g), max(c.b, 0.0)), 0.999);
    return c / (1.0 - m);
}
`;

/**
 * Depth linearization for three's WebGPU projection conventions
 * (see Matrix4.makePerspective — both standard and reversed [0,1] depth).
 * Returns positive view-space distance; orthographic depth interpolates
 * linearly between near/far already.
 */
export const WGSL_DEPTH = /* wgsl */ `
fn linearizeDepth(d : f32) -> f32 {
    let near = C.depthNearFar.x;
    let far = C.depthNearFar.y;
    if (!hasFlag(FLAG_PERSPECTIVE)) {
        let t = select(d, 1.0 - d, hasFlag(FLAG_REVERSED_DEPTH));
        return near + t * (far - near);
    }
    if (hasFlag(FLAG_REVERSED_DEPTH)) {
        return (far * near) / (near + d * (far - near));
    }
    return (far * near) / (far - d * (far - near));
}
`;

/**
 * Shared translucent-input composer, interpolated AFTER the pass's texture
 * bindings (WGSL requires declarations before use). Port of UE's
 * `ComposeTranslucency` (`TSRShadingAnalysis.ush:42-55`):
 * `Color * (1 - alpha) + Translucency.rgb`, with alpha = soft see-through
 * coverage derived from the same DepthFade math as XRayPostProcessMaterial
 * (UE `PixelDepth` / `SceneDepth` in view metres via `linearizeDepth`).
 * Both depth and colour attachments share the scene-pass texel grid.
 */
export const WGSL_TRANSLUCENCY_BODY = /* wgsl */ `
fn composeTranslucencyTap(coord : vec2i, linearOpaque : vec3f, seeThroughFlag : f32) -> vec3f {
    if (seeThroughFlag <= 0.5 || C.ghostMix <= 0.0) { return linearOpaque; }
    let gDepth = textureLoad(seeThroughDepth, coord, 0);
    if (gDepth <= 1.0e-5) { return linearOpaque; }
    let sDepth = textureLoad(sceneDepth, coord, 0);
    let ghostViewZ = linearizeDepth(gDepth);
    let sceneViewZ = linearizeDepth(sDepth);
    let fadeWidth = max(C.ghostFadeDistance * sceneViewZ / 1000.0, 1.0e-5);
    let a = clamp((ghostViewZ - sceneViewZ) / fadeWidth, 0.0, 1.0) * C.ghostMix;
    let ghostLinear = textureLoad(ghostColor, coord, 0).rgb;
    return linearOpaque * (1.0 - a) + ghostLinear * a;
}
`;
