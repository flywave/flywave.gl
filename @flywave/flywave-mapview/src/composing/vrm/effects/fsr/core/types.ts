/* Copyright (C) 2025 flywave.gl contributors */
/* Based on @pmndrs/upscaler and @pmndrs/motion-vectors v0.6.0 (MIT, (c) Dennis Smolek / Poimandres), itself including AMD FidelityFX Super Resolution code (MIT, (c) Advanced Micro Devices). Vendored source: https://github.com/pmndrs/upscaler */
/**
 * Public option/enum types for the FSR3 upscaler.
 *
 * Terminology follows the FidelityFX SDK where possible:
 * - "render resolution" — the (lower) resolution the scene is rasterized at
 * - "display resolution" — the (higher) resolution presented to the user
 * - "upscale ratio" — displaySize / renderSize per axis (uniform in practice)
 */

/**
 * The slice of a WebGPU device's `limits` that the upscaler's capability
 * probes read.
 *
 * This repo does not depend on `@webgpu/types`; a public signature naming
 * `GPUDevice` would make api-extractor fail with
 * `Unable to follow symbol for "GPUDevice"` while rolling up the typings.
 * Any real `GPUDevice` satisfies this shape.
 */
export interface UpscalerDeviceLike {
    limits: {
        maxBindGroups: number;
        maxBindingsPerBindGroup: number;
        maxSampledTexturesPerShaderStage: number;
        maxStorageTexturesPerShaderStage: number;
        maxStorageBuffersPerShaderStage: number;
        maxUniformBuffersPerShaderStage: number;
        maxSamplersPerShaderStage: number;
        maxUniformBufferBindingSize: number;
        maxComputeWorkgroupSizeX: number;
        maxComputeWorkgroupSizeY: number;
        maxComputeInvocationsPerWorkgroup: number;
        maxComputeWorkgroupStorageSize: number;
    };
}

/**
 * Quality presets matching the official FSR3 scaling ratios.
 *
 * `NativeAA` renders at display resolution and uses the temporal pipeline
 * purely as an anti-aliasing solution (equivalent to AMD's "Native AA" mode).
 */
export enum QualityMode {
    NativeAA = "native-aa",
    Quality = "quality",
    Balanced = "balanced",
    Performance = "performance",
    UltraPerformance = "ultra-performance"
}

/**
 * Which upscaling path the pipeline runs.
 *
 * - `bilinear` — plain bilinear sample + display transform. The naive
 *   baseline every other mode is compared against (and, at ratio 1, the
 *   "native" passthrough mode).
 * - `spatial` — single-frame FSR1 (EASU + RCAS). No history, no motion
 *   vectors required.
 * - `temporal` — FSR2/3-style jittered temporal accumulation. Requires depth
 *   and motion vectors.
 * - `guides` — the temporal path's geometry front-end only (dilated
 *   depth/motion + disocclusion via {@link Upscaler.dispatchGuides}), for
 *   apps that consume the {@link TemporalGuides} bundle without upscaling.
 *   No color input, no history, no output texture.
 */
export type UpscalePath = "bilinear" | "spatial" | "temporal" | "guides";

/**
 * What the temporal path's `depth` input holds (docs/engine-contract.md →
 * Depth convention).
 *
 * - `hardware` (default) — a WebGPU depth texture (`depth32float`,
 *   `depth24plus`, `…-stencil8`), linearized with the {@link FrameCamera}'s
 *   `near` / `far` / `perspective` / `reversedDepth`.
 * - `linear` — a float color texture whose `.r` is the **view-space
 *   distance**, in either sign convention: positive distance, or the negative
 *   view Z three's `viewZ` / @pmndrs/denoiser carry (the sign is dropped).
 *   `r32float` recommended (`r16float` loses depth precision fast); any
 *   `float` format binds. Zero, inf and NaN read as the camera's `far`, so
 *   write the background as `far` or leave it 0. `perspective` and
 *   `reversedDepth` are ignored; `near` / `far` must still be finite.
 */
export type DepthMode = "hardware" | "linear";

/**
 * A sub-pixel jitter offset in render pixels, each axis in `[-0.5, 0.5]`.
 * x points right and y points down (texel coordinates, top-left origin): the
 * sample for render texel `(i, j)` sits at `(i + 0.5 + x, j + 0.5 + y)` in the
 * unjittered image's pixel coordinates. See {@link Upscaler.jitter}.
 */
export interface JitterOffset {
    readonly x: number;
    readonly y: number;
}

/**
 * Debug visualization modes rendered by the debug pass instead of the final
 * image. Useful for validating pipeline inputs while integrating.
 */
export enum DebugView {
    /** Normal output — no debug visualization. */
    None = 0,
    /** Dilated motion vectors, magnitude/direction encoded as color. */
    MotionVectors = 1,
    /** Depth-clip disocclusion mask (white = history rejected). */
    Disocclusion = 2,
    /** Linearized dilated depth. */
    Depth = 3,
    /** History accumulation age (white = fully converged history). */
    AccumulationAge = 4,
    /** Luminance-stability locks (white = a locked thin feature). */
    Locks = 5,
    /** Auto-exposed scene luminance (should sit near mid-grey everywhere). */
    Exposure = 6,
    /** Shading-change factor (white = history aged because shading changed). */
    ShadingChange = 7,
    /** Reactive mask (white = pixel flagged reactive, favouring the current frame). */
    Reactivity = 8
}

/**
 * Static configuration for {@link Upscaler.configure}.
 */
export interface UpscalerConfig {
    /** Output (display) resolution in physical pixels. */
    displayWidth: number;
    /** Output (display) resolution in physical pixels. */
    displayHeight: number;
    /**
     * Quality preset controlling the render resolution. Ignored when
     * `customUpscaleRatio` is provided.
     */
    qualityMode?: QualityMode;
    /** Explicit upscale ratio (e.g. `1.5` renders at 1/1.5 of display size). */
    customUpscaleRatio?: number;
    /**
     * Explicit render (input) resolution. Overrides {@link customUpscaleRatio} /
     * {@link qualityMode} — use when the input is produced by an external pass
     * whose size you don't control (the TSL node feeding a reduced-res effect
     * graph). Must be set together with {@link renderHeight}.
     */
    renderWidth?: number;
    /** Explicit render (input) height — see {@link renderWidth}. */
    renderHeight?: number;
    /**
     * Allocation size for the render-sized internal textures. Defaults to the
     * render size. Callers that will move the render size with
     * {@link UpscalerCore.setRenderSize} (dynamic resolution) pass the largest
     * render size they can reach here, once — the working set is then big
     * enough for every step and a step never reallocates. Costs memory
     * proportional to the capacity, so only pass it when sizes actually move.
     */
    capacityRenderWidth?: number;
    /** Allocation height for the render-sized internal textures — see {@link capacityRenderWidth}. */
    capacityRenderHeight?: number;
    /**
     * Ratio whose jitter phase count (`8 * ratio²`) the sequence uses.
     * Defaults to the configured upscale ratio (display / render).
     *
     * Callers that change the render size between frames (dynamic resolution)
     * pass the WORST case ratio here, so one sequence covers the largest
     * upscale the session can reach and a render-size change never rebuilds
     * the sequence. `UpscalerCore.setRenderSize` is the per-frame entry point
     * for those callers.
     */
    jitterPhaseRatio?: number;
    /** Which upscaling pipeline to run. Defaults to `'temporal'`. */
    path?: UpscalePath;
    /**
     * What the `depth` input holds — hardware depth (default) or linear view
     * depth. See {@link DepthMode}. Selects the reconstruct pipeline, so it is
     * configure-time: changing it means calling `configure()` again. Only the
     * `temporal` and `guides` paths read depth.
     */
    depthMode?: DepthMode;
    /**
     * Apply the sub-pixel camera jitter each frame (temporal path only).
     * Defaults to `true`.
     *
     * Jitter is what lets the temporal path *reconstruct* detail beyond the
     * render resolution: each frame samples a slightly different sub-pixel grid,
     * and accumulation resolves them into a higher-res image. **But it only works
     * if the input is re-rendered under the jittered projection every frame.** If
     * you feed the upscaler a buffer whose rendering you don't control under the
     * jitter (an effect texture from an external pipeline, a pre-rendered target,
     * anything composited outside the jitter window), the color won't reflect the
     * offset while reprojection assumes it does — so history lands on the wrong
     * texels and the image smears.
     *
     * Set `false` for those inputs: the temporal path still reprojects, clips,
     * and accumulates (so it denoises noisy GI and holds temporal stability, and
     * upscales), it just skips the sub-pixel offset — no reconstruction gain, no
     * smear risk. Every temporal surface defaults it on — `UpscalePass`,
     * `upscaleScene`, and the composable `upscale` node too, whose inputs render
     * in-graph under its jitter — so opting out is the caller's call for
     * externally-rendered inputs.
     */
    jitter?: boolean;
}

/**
 * Runtime tuning knobs that can change every frame without a pipeline rebuild.
 */
export interface RuntimeSettings {
    /**
     * RCAS sharpening amount in `[0, 1]`. `1` is maximum sharpness (0 stops
     * of attenuation in FidelityFX terms), `0` disables sharpening.
     */
    sharpness: number;
    /**
     * Enable RCAS's denoise variant (FSR1 `FSR_RCAS_DENOISE`): attenuate
     * sharpening on lone luma outliers so grain from noisy inputs (reduced-res
     * SSR/GI, raw path tracing) isn't amplified. Off by default — turn it on
     * only for noisy sources; it slightly softens fine detail. Pairs with a
     * spatial denoiser upstream.
     */
    rcasDenoise: boolean;
    /**
     * Maximum number of accumulated frames in the temporal history. Higher
     * values are more stable but ghost longer. FSR3 uses ~32 internally.
     */
    maxAccumulation: number;
    /**
     * Pre-exposure applied before the invertible tonemap. Used directly when
     * {@link autoExposure} is off; ignored when it is on (the value is computed
     * from scene luminance each frame). Divided back out before display either
     * way, so it conditions accumulation without changing final brightness.
     */
    exposure: number;
    /**
     * Compute the pre-exposure from the scene's average luminance each frame
     * (with eye-adaptation), instead of using the fixed {@link exposure}. Keeps
     * the invertible-tonemap accumulation well-conditioned across HDR scenes of
     * very different brightness. On by default.
     */
    autoExposure: boolean;
    /**
     * Protect stable thin sub-pixel features (wires, fence pickets, foliage)
     * from history rectification via luminance-stability locks. Reduces the
     * dimming/shimmer such features otherwise show under motion. On by default.
     */
    lockThinFeatures: boolean;
    /**
     * Detect genuine shading changes (a light turning on, an animated material)
     * versus mere motion, and age the history there so the changed surface
     * re-converges quickly instead of ghosting its old shading. Measured on
     * averaged luminance so sub-pixel aliasing doesn't trip it. On by default.
     */
    detectShadingChanges: boolean;
    /**
     * Motion validity clamp, ported from UE TSR's `r.TSR.Velocity.WeightClamping*`
     * (`TemporalSuperResolution/TSRUpdateHistory.usf:1259-1282`): under motion
     * the history's blend weight is capped at
     * `1 - amplitude * clamp(pixelVelocity / pixelSpeed, 0, 1)` so a
     * reprojected history cannot be averaged into a low-pass — the measured
     * "image goes soft while moving, takes seconds to sharpen after stopping".
     * `0` disables the term entirely (bit-identical output). The default 0.75
     * is UE 5.9's derived value (`1 - 4 / r.TSR.History.SampleCount(16)`, i.e.
     * at most 25% history while moving); the 5.8-era C++ default is not in the
     * local sparse checkout (`History.SampleCount` may have been 8 → 0.5).
     */
    historyWeightAmplitude: number;
    /**
     * Output-pixel velocity at which the clamp saturates, in UE's unit: a
     * reprojection vector is an NDC delta and the viewport spans 2 NDC units,
     * so `1.0` (UE's `r.TSR.Velocity.WeightClampingPixelSpeed`) = 0.5 display
     * pixels of content motion per frame. The ramp below that crawls up to the
     * full cap; any faster motion is fully clamped.
     */
    historyWeightPixelSpeed: number;
    /** Debug visualization mode. */
    debugView: DebugView;
}

/**
 * Per-frame inputs consumed by {@link UpscalerCore.dispatch}. `TTexture` is
 * the engine's texture type: raw `GPUTexture`s on the core, three textures in
 * the three adapter (which resolves the GPU handles internally).
 */
export interface DispatchInputs<TTexture> {
    /** Scene color at render resolution (linear HDR, rgba16float). */
    color: TTexture;
    /** Scene depth at render resolution. Required for the temporal path. */
    depth?: TTexture;
    /**
     * Optional CustomDepth / translucent depth at render resolution (raw
     * reversed depth). 1×1 zero dummy when the see-through layer is off.
     */
    seeThroughDepth?: TTexture;
    /** Optional own-material translucent colour at render resolution (rgba16float). */
    ghostColor?: TTexture;
    /** Translucent layer mixFactor (0 disables the translucent composition). */
    ghostMix?: number;
    /** Translucent DepthFade Distance in metres per km of view depth. */
    ghostFadeDistance?: number;
    /**
     * Screen-space motion vectors at render resolution (NDC delta,
     * current − previous, as produced by three's `velocity` node).
     * Required for the temporal path.
     */
    velocity?: TTexture;
    /**
     * Optional reactive mask at render resolution — the red channel in `[0, 1]`
     * flags pixels whose current-frame color should dominate over history
     * (additive particles, transparent/animated surfaces that have no reliable
     * depth or motion and would otherwise ghost). Higher = more reactive.
     * Author it yourself (render your transparents' coverage), or let an
     * effect write into `guides.reactive` between the split dispatches and
     * pass that texture here. When {@link reactiveOpaqueColor} is also set,
     * this mask **merges** (per-pixel `max`) with the auto-generated diff —
     * it is never overwritten — but it must then be a different texture than
     * the generated target (`guides.reactive`).
     */
    reactive?: TTexture;
    /**
     * Opaque-only scene color at render resolution. When provided, the
     * upscaler auto-generates a reactive mask from the difference between
     * this and the final `color` — FSR2's `GenerateReactiveMask` — and
     * max-merges any {@link reactive} input into it. Render your scene once
     * with transparents hidden into this buffer; `color` stays the full
     * composited render.
     */
    reactiveOpaqueColor?: TTexture;
    /**
     * Optional app-supplied **exposure** texture (value in the red texel, any
     * float format — a 1×1 is typical). When provided it overrides both
     * auto-exposure and the fixed {@link RuntimeSettings.exposure}: a pipeline
     * that already meters exposure (its own luminance/adaptation pass) feeds
     * the result here and the upscaler conditions accumulation on it instead of
     * computing its own. Divided back out before display, so — like the other
     * exposure modes — it steadies accumulation without changing final
     * brightness. Mirrors FSR3's `exposure` dispatch resource.
     */
    exposureTexture?: TTexture;
    /**
     * Optional host pre-exposure texture (red texel, typically 1×1): the
     * exposure factor the app has already baked into this frame's input color.
     * Unlike {@link exposureTexture}, this factor is part of the caller's
     * color domain and is therefore preserved at output. The temporal path
     * tracks its previous/current ratio and corrects reprojected history
     * across a change (FSR3's `DeltaPreExposure`), so stepping or ramping the
     * host exposure does not read as a full-screen shading change. Omission is
     * equivalent to `1`.
     */
    preExposureTexture?: TTexture;
    /** Drop all history this frame (camera cut, teleport, resize). */
    reset?: boolean;
    /**
     * Optional **GPU reset signal**: drop all history this frame when the red
     * channel of texel (0, 0) is above 0.5 (any float format — a 1×1 is
     * typical). Equivalent to {@link reset} but decided on the GPU, so a
     * GPU-side cut detector's verdict lands in the same frame with no readback
     * stall. `@pmndrs/motion-vectors`' `CutDetector.flag` (1×1 rgba16float,
     * `.r` = 1 on a cut) can be passed as is. Read by every stage that honours
     * {@link reset}: disocclusion (all 1), exposure (snaps, no adaptation),
     * shading change, accumulation age and locks. Unlike `resetHistory()` it
     * cannot restart the jitter sequence (CPU state), which only changes the
     * phase the fresh history starts at. When omitted a zero placeholder is
     * bound, and output is byte-identical to not having the input. Adapters
     * resolve it like every input: an engine texture with no GPU allocation
     * yet throws at dispatch.
     */
    resetTexture?: TTexture;
    /** Seconds since the previous frame. */
    deltaTime?: number;
}

/**
 * Per-frame inputs for {@link UpscalerCore.dispatchGuides} — the early, geometry
 * stage of a split frame. Needs no color: the guides are signal-agnostic.
 */
export interface GuideDispatchInputs<TTexture> {
    /** Scene depth at render resolution. */
    depth: TTexture;
    /** Optional CustomDepth / translucent depth at render resolution. */
    seeThroughDepth?: TTexture;
    /**
     * Screen-space motion vectors at render resolution (NDC delta, as
     * produced by three's `velocity` node).
     */
    velocity: TTexture;
    /** Drop all history this frame (camera cut, teleport, resize). */
    reset?: boolean;
    /**
     * Optional GPU reset signal, as {@link DispatchInputs.resetTexture}. On a
     * split frame pass it here: the disocclusion guide is written in this
     * stage, and the late stage reuses it unless `dispatchUpscale()` is given
     * its own.
     */
    resetTexture?: TTexture;
    /** Seconds since the previous frame. */
    deltaTime?: number;
}

/**
 * The published per-frame data products ("temporal guides") other temporal
 * consumers — SSGI/SSR temporal passes, denoisers, any TAA-class effect —
 * can sample instead of re-deriving privately. `TTexture` is the allocator's
 * handle type (see `TextureAllocator`): raw `GPUTexture`s on the core, ordinary
 * three textures in the three adapter (TSL `texture()` nodes or raw bind groups).
 *
 * Contract notes (maintained guide: docs/temporal-guides.md):
 * - Ping-ponged products resolve to the **most recently written** half, so
 *   re-read the getter each frame (or re-point a texture node's `value`).
 * - Early products (`dilatedMotion`, `dilatedDepth`, `previousDepth`,
 *   `disocclusion`) are valid after {@link UpscalerCore.dispatchGuides}; the
 *   rest are late products, valid after {@link UpscalerCore.dispatch} /
 *   {@link UpscalerCore.dispatchUpscale} — for consumers that run before the
 *   late stage they are the *previous frame's* state (the correct prior).
 * - Channels not documented here are reserved and may be repurposed.
 */
export interface TemporalGuides<TTexture> {
    /**
     * Closest-depth-dilated motion at render res (rgba16float). `.xy` is a
     * **UV delta** with the y-flip already applied: `prevUV = uv - motion`.
     */
    readonly dilatedMotion: TTexture;
    /** Dilated linear view depth (eye-Z) at render res (r32float, nearest-sample only). */
    readonly dilatedDepth: TTexture;
    /** Previous frame's dilated linear view depth (r32float, nearest-sample only). */
    readonly previousDepth: TTexture;
    /**
     * Graded disocclusion at render res (rgba8unorm, `.r`): 0 stable → 1 fresh;
     * 1 everywhere on a reset frame. The grade is a tolerance ratio
     * (`1 − tolerance / separation` of the best tap), so thresholds between
     * ~0.25 and ~0.75 behave alike; use 0.5 for a yes/no mask. It is computed
     * from the dilated depth and motion, so the flagged band is the revealed
     * strip shifted about one texel away from the occluder: thin (1–2 texel)
     * reveal strips are mostly missed. The tolerance scales with the render
     * viewport diagonal.
     * See docs/temporal-guides.md → Reading `disocclusion`.
     */
    readonly disocclusion: TTexture;
    /**
     * The merged reactive mask target at render res (rgba8unorm, `.r`).
     * Written by the generator on a dispatch with `reactiveOpaqueColor`
     * (max-merged with any incoming mask). Storage-writable: an effect may
     * also write reactivity into it between `dispatchGuides` and
     * `dispatchUpscale` and pass it back as `DispatchInputs.reactive`
     * (without `reactiveOpaqueColor`). `null` on the `guides` path.
     */
    readonly reactive: TTexture | null;
    /**
     * Shading-change response at ceil(render/2) (r32float, nearest-sample
     * only): 0..1 per block. `null` on the `guides` path.
     */
    readonly shadingChange: TTexture | null;
    /**
     * The 1×1 exposure state (rgba16float): r = conditioning pre-exposure,
     * g = metered log-average luma of the beauty input, with host
     * pre-exposure divided out (the wrong space for GI statistics),
     * b = host pre-exposure. `null` on the `guides` path.
     */
    readonly exposure: TTexture | null;
    /**
     * Luminance-stability lock state at **display** res (rgba16float):
     * r = lock lifetime, g = locked luma (conditioned tonemap space),
     * b = shading-change age, a = the resolved (accumulated) caller alpha,
     * 0..1 — the value RCAS/blit write to the output's `.a`, kept here because
     * the history's own `.a` is the accumulation age. A previous-frame prior
     * for render-stage consumers. `null` on the `guides` path.
     */
    readonly lockStatus: TTexture | null;
    /**
     * The accumulated history at **display** res (rgba16float): rgb in
     * conditioned tonemap space (not display-ready), `.a` = accumulation
     * age in frames (0..maxAccumulation). A previous-frame prior for
     * render-stage consumers. `null` on the `guides` path.
     */
    readonly history: TTexture | null;
}

/**
 * The camera facts the passes need each frame, in plain data so any engine
 * can supply them (conventions: docs/engine-contract.md). A superset of
 * @pmndrs/denoiser's `FrameCamera` fields the passes read, so one camera
 * object can feed denoise and upscale.
 */
export interface FrameCamera {
    /** Near clip distance (positive, view units). */
    near: number;
    /** Far clip distance (positive, view units). */
    far: number;
    /**
     * Perspective projection; `false` for orthographic. When omitted it is
     * read from {@link projection}; one of the two is required.
     */
    perspective?: boolean;
    /**
     * The (unjittered) projection matrix, column-major. Only consulted for
     * the projection type when {@link perspective} is omitted — the shape
     * @pmndrs/denoiser's `FrameCamera` already carries.
     */
    projection?: ArrayLike<number>;
    /** The depth input is reversed-Z (1 = near). Defaults to `false`. */
    reversedDepth?: boolean;
}
