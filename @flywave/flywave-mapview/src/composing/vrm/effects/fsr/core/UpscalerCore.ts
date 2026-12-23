/* Copyright (C) 2025 flywave.gl contributors */
/* Based on @pmndrs/upscaler and @pmndrs/motion-vectors v0.6.0 (MIT, (c) Dennis Smolek / Poimandres), itself including AMD FidelityFX Super Resolution code (MIT, (c) Advanced Micro Devices). Vendored source: https://github.com/pmndrs/upscaler */
import { historyWeightClampUniforms } from "./historyWeightClamp";
import { ComputePass } from "./internal/ComputePass";
import { notReadyError } from "./initializationError";
import { ConstantsBuffer } from "./internal/ConstantsBuffer";
// this port always meters via the taps form (see _everyTexelWanted). The
// every-texel machinery below stays structurally intact but is inert: the
// constructor forces the 'taps' metering, so the construction path here can
// never run. The local type keeps the dead code type-checking.
type EveryTexelExposure = {
    ready: boolean;
    dispose(): void;
    resize(width: number, height: number): Promise<void> | void;
    encodePass(encoder: unknown, params: unknown): void;
};
import { GpuTimer } from "./internal/GpuTimer";
import { JitterSequence } from "./math/jitter";
import { getQualityModeRatio, getRenderResolution } from "./math/resolution";
import { ACCUMULATE_SHADER } from "./shaders/accumulate";
import { BLIT_SHADER } from "./shaders/blit";
import {
    FLAG_AUTO_EXPOSURE,
    FLAG_EXTERNAL_EXPOSURE,
    FLAG_INPUT_REINHARD,
    FLAG_LOCKS,
    FLAG_PERSPECTIVE,
    FLAG_RCAS_DENOISE,
    FLAG_REACTIVE,
    FLAG_RESET,
    FLAG_REVERSED_DEPTH,
    FLAG_SHADING_CHANGE,
    FLAG_SHADING_PRIME
} from "./shaders/common";
import { DEBUG_SHADER } from "./shaders/debug";
import { EASU_SHADER } from "./shaders/easu";
import { GENERATE_REACTIVE_SHADER } from "./shaders/generateReactive";
import { LUMINANCE_PYRAMID_SHADER } from "./shaders/luminancePyramid";
import { RCAS_SHADER } from "./shaders/rcas";
import {
    DEPTH_CLIP_SHADER,
    RECONSTRUCT_LINEAR_SHADER,
    RECONSTRUCT_SHADER
} from "./shaders/reconstruct";
import { DEFAULT_RUNTIME_SETTINGS } from "./settings";
import { SHADING_CHANGE_SHADER } from "./shaders/shadingChange";
import {
    DebugView,
    QualityMode,
    type UpscalerConfig,
    type DepthMode,
    type DispatchInputs,
    type FrameCamera,
    type GuideDispatchInputs,
    type JitterOffset,
    type RuntimeSettings,
    type TemporalGuides,
    type UpscalePath,
    type UpscalerDeviceLike
} from "./types";
import {
    createDeviceTextureAllocator,
    type CoreTexture,
    type CoreTextureFormat,
    type TextureAllocator
} from "./textures";

const EMPTY_TIMINGS: ReadonlyMap<string, number> = new Map();

// A projection matrix's w row is (0, 0, -1, 0) for perspective and
// (0, 0, 0, 1) for orthographic, so element 15 tells them apart.
function isPerspective(camera: FrameCamera): boolean {
    if (camera.perspective !== undefined) return camera.perspective;
    if (camera.projection) return camera.projection[15] === 0;
    throw new Error("@pmndrs/upscaler: FrameCamera needs `perspective` or a `projection` matrix.");
}

// Formats a linear-depth input may have: float formats bind to the variant's
// `texture_2d<f32>` (read with textureLoad only, so unfilterable r32float is
// fine). Normalized formats would bind too but can't hold a view distance.
const LINEAR_DEPTH_FORMATS: ReadonlySet<string> = new Set([
    "r16float",
    "r32float",
    "rg16float",
    "rg32float",
    "rgba16float",
    "rgba32float"
]);

/**
 * Why a depth input can't bind under a depth mode, or null when it can. A
 * mismatch would otherwise surface as a WebGPU bind-group validation error
 * that invalidates the whole upscale command buffer (black output).
 * @param format - The depth input's texture format
 * @param mode - The configured {@link DepthMode}
 * @returns An error message, or null
 * @internal
 */
export function depthInputError(format: GPUTextureFormat, mode: DepthMode): string | null {
    const hardware = format.startsWith("depth");
    if (mode === "linear") {
        if (LINEAR_DEPTH_FORMATS.has(format)) return null;
        return (
            `@pmndrs/upscaler: depthMode 'linear' expects a float color texture holding view distance ` +
            `in .r (r32float recommended), got '${format}'` +
            (hardware ? " — a hardware depth texture needs depthMode 'hardware'." : ".")
        );
    }
    // Hardware mode only names the likely mistake — a single-channel float
    // (linear depth with the mode left at its default); anything else keeps
    // the pre-depthMode behaviour exactly.
    if (format !== "r32float" && format !== "r16float") return null;
    return (
        `@pmndrs/upscaler: the depth input is '${format}', not a depth texture — ` +
        "linear view depth needs depthMode: 'linear' (device depth in a float texture is not supported)."
    );
}

/** Construction options for {@link UpscalerCore}. */
export interface UpscalerCoreOptions<THandle = GPUTexture> {
    /**
     * The device the passes run on — the engine's own, so the passes share
     * its queue. The core never creates or destroys it.
     */
    device: GPUDevice;
    /**
     * Allocates the published textures (output and guides) so the engine can
     * sample them. Defaults to plain `device.createTexture()` with the
     * `GPUTexture` as the handle; an engine adapter passes its own (see
     * {@link TextureAllocator}).
     */
    allocateTexture?: TextureAllocator<THandle>;
    /**
     * Collect per-pass GPU times into {@link UpscalerCore.gpuTimings}. Defaults to
     * `false` — a debugging aid with a per-frame cost. See {@link UpscalerCore.gpuTiming}.
     */
    gpuTiming?: boolean;
    /**
     * The settings object to read every frame, held by reference (not
     * copied). Defaults to a fresh object with the standard defaults.
     */
    settings?: RuntimeSettings;
    /**
     * Converts the engine's motion vectors to a UV delta (`prevUV = uv −
     * motion · scale`). Defaults to `[0.5, -0.5]`: an NDC delta, current −
     * previous, y up (three's `velocity` node). See docs/engine-contract.md.
     */
    motionScale?: readonly [number, number];
}

/** Bench-only exposure metering forms (EveryTexelExposure, NEXT-STEPS §17). */
type ExposureMetering =
    | "taps"
    | "every-texel"
    | "every-texel-no-deadband"
    | "every-quad"
    | "every-quad-no-deadband";

// Auto-exposure meters every render texel up to this many (2^19 = 524,288,
// ≈960×540), and the 1024 bilinear taps above (NEXT-STEPS §17). The taps' jitter
// wobble grows as the render shrinks and crossed the adaptation dead-band at
// 640×360, re-conditioning still scenes; every texel stays far inside it, at a
// cost that grows with the render (+3–4 µs at ≤ 960×540, +15–39 µs at
// 1280×720–1920×1080 in a worktree), where the taps are already steady.
const EVERY_TEXEL_MAX_TEXELS = 1 << 19;

/**
 * Whether a render size meters every texel (the size gate).
 * @param width - Render width
 * @param height - Render height
 * @returns True up to 2^19 texels
 * @internal
 */
export function everyTexelGate(width: number, height: number): boolean {
    return width * height <= EVERY_TEXEL_MAX_TEXELS;
}

/**
 * Whether a device can run the every-texel metering: the scalar reduction's
 * 256-invocation, 256-wide workgroups (the WebGPU default; compatibility mode
 * defaults to 128) and a second bind group.
 * @param device - The upscaler's device
 * @returns False keeps the taps at every size
 * @internal
 */
export function everyTexelSupported(device: UpscalerDeviceLike): boolean {
    const limits = device.limits;
    return (
        limits.maxComputeInvocationsPerWorkgroup >= 256 &&
        limits.maxComputeWorkgroupSizeX >= 256 &&
        limits.maxBindGroups >= 2
    );
}

/**
 * Bench-only construction knobs. Not part of the published surface; reached
 * through the private workspace package.
 * @internal
 */
export type UpscalerCoreInternalOptions<THandle = GPUTexture> = UpscalerCoreOptions<THandle> & {
    _rcasShader?: string;
    // Bench-only: an RCAS for the spatial path that differs from `_rcasShader`
    // (a frozen temporal identity that still runs FSR1 on production RCAS).
    _spatialRcasShader?: string;
    // Bench-only: a shading-change shader with production's bindings (block
    // memory at 9 / 10 included) — the NEXT-STEPS §14 candidates and the
    // frozen pre-memory identity in bench/src/candidates/shaders/shadingChangeRange.ts.
    _shadingChangeShader?: string;
    // Bench-only: a depth-clip shader with production's bindings — the
    // issue #79 variants in shaders/reconstructVariants.ts.
    _depthClipShader?: string;
    // Bench-only: an exposure shader with production's bindings — the frozen
    // serial form (LUMINANCE_PYRAMID_SERIAL_SHADER, NEXT-STEPS §16).
    _exposureShader?: string;
    // Bench-only: one metering form at every render size instead of
    // production's size gate (EVERY_TEXEL_MAX_TEXELS): 'taps' (the 1024 taps,
    // `_exposureShader` if given), or every render texel on @pmndrs/downsampler
    // (EveryTexelExposure, NEXT-STEPS §17) — each texel, or ('every-quad') each
    // 2×2 quad's box average; '-no-deadband' also drops the 1/16-stop dead-band.
    _exposureMetering?: ExposureMetering;
    // Bench-only: an accumulate shader with production's bindings — the
    // motion-gap candidates in bench/src/candidates/shaders/accumulateVariants.ts.
    _accumulateShader?: string;
    // Bench-only: a single-pass cross-frame reconstruct (the frozen pre-#67
    // form, or its camera-compensated variant — shaders/reconstructVariants.ts)
    // in place of the production scatter + depth clip pair.
    _crossFrameReconstruct?: { shader: string; cameraCompensated: boolean };
    // Bench-only: the camera-compensated cross-frame variant's side uniform
    // (8 floats, see the three adapter's reprojection writer). Called once per
    // frame, from the guides stage.
    _reprojectData?: () => Float32Array<ArrayBuffer>;
    // Bench/test-only: true keeps a ready optional pass inactive this frame,
    // standing in for a slow compile (scripts/measure-late-ready.mjs).
    _holdOptionalPass?: (pass: OptionalPass) => boolean;
};

/**
 * An optional temporal stage that can turn on after dispatching started.
 * @internal
 */
export type OptionalPass = "shadingChange" | "everyTexel" | "debug";

/** Which optional stages ran on a frame. @internal */
export interface OptionalPassState {
    shading: boolean;
    debug: boolean;
    everyTexel: boolean;
}

/**
 * What a frame does when its optional stages differ from the previous
 * frame's. None restarts history (NEXT-STEPS §18): a late compile or a
 * runtime toggle would otherwise pop the whole frame. The shading detector
 * primes on its first frame (FLAG_SHADING_PRIME): its luma history and block
 * memory are stale or empty, so it seeds them and reports no change. The
 * metering form needs nothing — the exposure eases from its stored value
 * toward the new form's target, inside the adaptation dead-band when they
 * agree; the debug view only replaces the output pass.
 * @param previous - The stages the last encoded frame ran (a staged frame
 * that threw before encoding doesn't count, or the next frame would skip its prime)
 * @param next - The stages this frame runs
 * @returns `primeShading`: this frame is the detector's first
 * @internal
 */
export function optionalPassTransition(
    previous: OptionalPassState,
    next: OptionalPassState
): { primeShading: boolean } {
    return { primeShading: next.shading && !previous.shading };
}

/**
 * The engine-agnostic FSR3-style upscaler: raw WGSL compute passes on a
 * caller-supplied `GPUDevice`, with GPU-texture inputs and plain camera data.
 * Engine adapters (the three `Upscaler`, …) wrap it; a raw WebGPU app can
 * drive it directly. The engine contract (input formats, motion and depth
 * conventions, submit ordering): docs/engine-contract.md.
 *
 * Pipelines:
 * - `bilinear` — blit (comparison baseline / native passthrough)
 * - `spatial`  — EASU → RCAS (FSR1)
 * - `temporal` — reconstruct (dilate + depth scatter) → depth clip → exposure →
 *   shading change → accumulate → RCAS (FSR2/3-style)
 * - `guides`   — reconstruct + depth clip only (see {@link dispatchGuides})
 *
 * Usage per frame (temporal path):
 * ```ts
 * const jitter = core.beginFrame();   // advance; offset your projection by it
 * // render color + depth + motion at core.renderWidth × core.renderHeight
 * core.dispatch({ color, depth, velocity, deltaTime }, { near, far, perspective: true });
 * // core.output is linear/HDR — present or post-process it
 * ```
 */
export class UpscalerCore<THandle = GPUTexture> {
    //* Public State

    /** Runtime tuning knobs — mutate freely between frames. */
    readonly settings: RuntimeSettings;

    //* Internals

    private readonly _device: GPUDevice;
    private readonly _allocate: TextureAllocator<THandle>;
    private readonly _motionScale: readonly [number, number];
    private readonly _rcasShader: string;
    private readonly _spatialRcasShader: string | null;
    private readonly _shadingChangeShader: string | null;
    private readonly _depthClipShader: string | null;
    private readonly _exposureShader: string | null;
    private readonly _exposureMetering: ExposureMetering | null;
    private readonly _accumulateShader: string | null;
    private readonly _crossFrameReconstruct: { shader: string; cameraCompensated: boolean } | null;
    // One constants buffer per frame stage. `queue.writeBuffer` lands before
    // anything encoded this frame executes, so a single shared buffer would
    // hand the guides stage the upscale stage's constants whenever both sit
    // in one command encoder (docs/engine-contract.md → Submission).
    private _constantsEarly!: ConstantsBuffer;
    private _constantsLate!: ConstantsBuffer;
    // Null while GPU timing is off: nothing is allocated, nothing attached.
    private _timer: GpuTimer | null = null;
    private _gpuTiming: boolean;
    private _linearSampler!: GPUSampler;

    private _blitPass!: ComputePass;
    private _easuPass!: ComputePass;
    private _rcasPass!: ComputePass;
    private _spatialRcasPass!: ComputePass;
    private _reconstructPass!: ComputePass;
    private _reconstructLinearPass!: ComputePass;
    private _depthClipPass!: ComputePass;
    // Bench-only `camera` identity state (unused in production).
    private _reprojectBuffer: GPUBuffer | null = null;
    private readonly _reprojectData: (() => Float32Array<ArrayBuffer>) | null;
    private _accumulatePass!: ComputePass;
    private _exposurePass!: ComputePass;
    // Every-texel metering (renders ≤ EVERY_TEXEL_MAX_TEXELS, NEXT-STEPS §17).
    // Optional like the shading detector: compiled async only once the size
    // gate wants it, never part of isReady, and frames meter with the taps
    // until it is ready. Any failure falls back to the taps for good.
    private _everyTexelExposure: EveryTexelExposure | null = null;
    private _everyTexelRequest: Promise<EveryTexelExposure | null> | null = null;
    private _everyTexelPreparation: { key: string; promise: Promise<void> } | null = null;
    private _everyTexelFailed = false;
    // This frame's metering, frozen at dispatch start (split frames agree).
    private _everyTexelActive = false;
    private _generateReactivePass!: ComputePass;
    private _shadingChangePass!: ComputePass;
    private _debugPass!: ComputePass;

    private _path: UpscalePath = "temporal";
    private _depthMode: DepthMode = "hardware";
    private _displayWidth = 0;
    private _displayHeight = 0;
    private _renderWidth = 0;
    private _renderHeight = 0;
    private _ratio = 1;
    /**
     * Largest render size the render-sized internal textures are allocated
     * for. Dynamic resolution changes the render size between frames; the
     * textures stay allocated at this capacity, so a scale change never
     * reallocates anything and the temporal state (history, locks, previous
     * depth/guides, shading memory) survives it — see `setRenderSize`.
     */
    private _capacityWidth = 0;
    private _capacityHeight = 0;

    private _jitter!: JitterSequence;
    private _jitterEnabled = true;
    // Stable objects behind the public jitter getters (no per-read allocation).
    private readonly _jitterOut = { x: 0, y: 0 };
    private readonly _jitterPreviousOut = { x: 0, y: 0 };
    // True from a beginFrame() that advanced the sequence until that frame's
    // first dispatch. A frame that begins and never dispatches (an on-demand
    // app redrawing only overlays composited after the upscaler, issue #92)
    // is un-advanced by the next beginFrame(), so `jitterPrevious` stays the
    // phase the history was rendered with and the cycle has no gaps.
    private _frameUndispatched = false;
    private _frameIndex = 0;
    private _pendingReset = true;
    private _warnedMsaa = false;
    private _historyIndex = 0;
    private _depthIndex = 0;
    private _initialized = false;
    private _generation = 0;
    private _deviceLost = false;
    private readonly _passes = new Map<string, ComputePass>();
    private readonly _requests = new Map<string, Promise<void>>();
    private readonly _failures = new Map<string, unknown>();
    private _effectiveSettings: RuntimeSettings;
    // The detector's luma history and block memory are current: the last
    // encoded late stage ran it. Set at encode time, not when a frame is staged,
    // so a call that throws before encoding can't skip the next frame's prime.
    private _shadingEncoded = false;
    private _debugActive = false;

    // GPU-side working set (owned raw textures + the engine-visible output)
    private _output: CoreTexture<THandle> | null = null;
    private _outputGPU: GPUTexture | null = null;
    private _history: [GPUTexture, GPUTexture] | null = null;
    // Luminance-stability lock state (r = lock lifetime, g = locked luma,
    // b = shading-change age, a = resolved alpha), ping-ponged with history.
    private _locks: [GPUTexture, GPUTexture] | null = null;
    private _dilatedDepth: [GPUTexture, GPUTexture] | null = null;
    // Reconstructed previous depth (u32 = f32 bits), ping-ponged: one is
    // scattered into while the depth clip empties the other for next frame.
    private _reconstructedDepth: [GPUBuffer, GPUBuffer] | null = null;
    private _scatterIndex = 0;
    // This frame's GPU reset signal (DispatchInputs.resetTexture), set by the
    // guides stage so a split frame's late stage sees it too.
    private _frameResetSignal: GPUTexture | null = null;
    private _dilatedMotion: GPUTexture | null = null;
    private _masks: GPUTexture | null = null;
    private _easuOutput: GPUTexture | null = null;
    // Auto-exposure state: 1×1 exposure value (r = exposure, g = avg luma,
    // b = host pre-exposure), ping-ponged so eye-adaptation can ease from last
    // frame's value.
    private _exposure: [GPUTexture, GPUTexture] | null = null;
    // 1×1 zero texture bound in place of a reactive mask when the caller
    // doesn't supply one (WebGPU zero-inits it, so reactivity reads 0).
    private _reactiveDummy: GPUTexture | null = null;
    // 1×1 zero dummies for the absent see-through layer (same GPU types as the
    // CustomDepth depth attachment and own-material rgba16float colour pass).
    private _seeThroughDummy: GPUTexture | null = null;
    private _ghostColorDummy: GPUTexture | null = null;
    // Render-res target the auto-generated reactive mask is written into when
    // the caller passes an opaque-only color to diff against the final color.
    private _reactiveGenerated: GPUTexture | null = null;
    // Production shading-change detector state.
    private _shadingLumaHistory: [GPUTexture, GPUTexture] | null = null;
    private _shadingSignal: GPUTexture | null = null;
    // Per-block memory of past means (shadingChange.ts), ping-ponged with
    // history. Stale once a temporal frame ran without the detector: it is
    // zeroed before the detector next runs. The shader reads an all-zero
    // memory as empty: it suppresses nothing and restarts from the current mean.
    private _shadingBlockMemory: [GPUTexture, GPUTexture] | null = null;
    private _shadingMemoryStale = false;
    // This frame is the detector's first after turning on: it seeds its luma
    // history + block memory and publishes no response (FLAG_SHADING_PRIME).
    private _shadingPrime = false;
    private readonly _holdOptionalPass: ((pass: OptionalPass) => boolean) | null;

    //* Published Guides (contract: docs/temporal-guides.md)
    // The production working set is allocated through the texture allocator
    // so the guides bundle is consumable by the engine (TSL texture() nodes,
    // raw bind groups); the raw fields above keep holding the GPU handles the
    // encode paths bind.
    private _guideTex: {
        dilatedMotion: CoreTexture<THandle> | null;
        dilatedDepth: [CoreTexture<THandle>, CoreTexture<THandle>] | null;
        masks: CoreTexture<THandle> | null;
        reactiveGenerated: CoreTexture<THandle> | null;
        shadingSignal: CoreTexture<THandle> | null;
        exposure: [CoreTexture<THandle>, CoreTexture<THandle>] | null;
        locks: [CoreTexture<THandle>, CoreTexture<THandle>] | null;
        history: [CoreTexture<THandle>, CoreTexture<THandle>] | null;
    } = {
        dilatedMotion: null,
        dilatedDepth: null,
        masks: null,
        reactiveGenerated: null,
        shadingSignal: null,
        exposure: null,
        locks: null,
        history: null
    };
    private _guides: TemporalGuides<THandle> | null = null;
    // Ping-pong halves most recently written, so the guides getters resolve
    // "current" vs "previous" correctly both mid-frame (between the split
    // dispatches) and after the frame-end index flips.
    private _latestDepthWrite = 0;
    private _latestHistoryWrite = 0;
    // A split frame is in flight: dispatchGuides() ran, dispatchUpscale()
    // hasn't. Guards against double-encoding the guides stage.
    private _guidesPending = false;

    constructor(options: UpscalerCoreOptions<THandle>);
    constructor(options: UpscalerCoreInternalOptions<THandle>) {
        this._device = options.device;
        // Without an allocator the handles are the GPUTextures themselves.
        this._allocate =
            options.allocateTexture ??
            (createDeviceTextureAllocator(options.device) as unknown as TextureAllocator<THandle>);
        this._motionScale = options.motionScale ?? [0.5, -0.5];
        // A per-instance copy: callers mutate `settings` in place (the node's
        // configureCore sets maxAccumulation), which must not leak into the
        // shared module default other instances start from.
        this.settings = options.settings ?? { ...DEFAULT_RUNTIME_SETTINGS };
        this._effectiveSettings = { ...this.settings };
        this._gpuTiming = options.gpuTiming ?? false;
        // Any override must declare RCAS's alpha-source binding (4) — every
        // shader in rcas.ts does — because _encodeRcas always binds it.
        this._rcasShader = options._rcasShader ?? RCAS_SHADER;
        this._spatialRcasShader = options._spatialRcasShader ?? null;
        this._shadingChangeShader = options._shadingChangeShader ?? null;
        this._depthClipShader = options._depthClipShader ?? null;
        this._exposureShader = options._exposureShader ?? null;
        // Vendored adaptation: forced to the 1024-tap metering (no @pmndrs/downsampler dependency).
        this._exposureMetering = "taps";
        this._accumulateShader = options._accumulateShader ?? null;
        this._crossFrameReconstruct = options._crossFrameReconstruct ?? null;
        this._reprojectData = options._reprojectData ?? null;
        this._holdOptionalPass = options._holdOptionalPass ?? null;
    }

    /** Baseline device capability only; does not compile or allocate anything. */
    static isSupported(device: UpscalerDeviceLike): boolean {
        const limits = device.limits;
        return (
            limits.maxBindGroups >= 1 &&
            limits.maxBindingsPerBindGroup >= 13 &&
            limits.maxSampledTexturesPerShaderStage >= 9 &&
            limits.maxStorageTexturesPerShaderStage >= 3 &&
            limits.maxStorageBuffersPerShaderStage >= 2 &&
            limits.maxUniformBuffersPerShaderStage >= 1 &&
            limits.maxSamplersPerShaderStage >= 1 &&
            limits.maxUniformBufferBindingSize >= ConstantsBuffer.SIZE &&
            limits.maxComputeWorkgroupSizeX >= 8 &&
            limits.maxComputeWorkgroupSizeY >= 8 &&
            limits.maxComputeInvocationsPerWorkgroup >= 64 &&
            limits.maxComputeWorkgroupStorageSize >= 1280
        );
    }

    /**
     * Compiles the configured path's pipelines (and the enabled optional
     * ones); also retries failed requests. Await before the first dispatch.
     * Configuring queues this too, but only an explicit call retries.
     */
    prepare(): Promise<void> {
        this._ensureResources();
        const preparation = this._deviceLost
            ? Promise.reject(new Error("@pmndrs/upscaler: GPU device lost."))
            : this._queuePreparation(true);
        // Pass failures already report their cause. Ignored promises must not add
        // an unhandled rejection; returning the original still rejects for awaiters.
        void preparation.catch(() => {});
        return preparation;
    }

    /** Mandatory passes are ready; newly requested optional passes may still be preparing. */
    get isReady(): boolean {
        return (
            this._initialized &&
            !this._deviceLost &&
            this._mandatoryPasses().every(name => this._passes.has(name))
        );
    }

    /** The debug view actually used by the most recent frame (None while preparing). */
    get activeDebugView(): DebugView {
        return this._effectiveSettings.debugView;
    }

    private _ensureResources(): void {
        if (this._initialized) return;
        const device = this._device;
        this._deviceLost = false;
        const generation = this._generation;
        void device.lost.then(() => {
            if (generation === this._generation) this._deviceLost = true;
        });
        this._constantsEarly = new ConstantsBuffer(device, "upscale-constants-early");
        this._constantsLate = new ConstantsBuffer(device, "upscale-constants-late");
        if (this._gpuTiming) this._timer = new GpuTimer(device);
        this._linearSampler = device.createSampler({
            label: "upscale-linear-clamp",
            magFilter: "linear",
            minFilter: "linear",
            addressModeU: "clamp-to-edge",
            addressModeV: "clamp-to-edge"
        });
        if (this._crossFrameReconstruct?.cameraCompensated) {
            this._reprojectBuffer = device.createBuffer({
                label: "upscale-reproject",
                size: 32,
                usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
            });
        }
        this._jitter = new JitterSequence(this._ratio);
        this._initialized = true;
    }

    private _mandatoryPasses(): string[] {
        if (this._path === "bilinear") return ["blit"];
        if (this._path === "spatial") return ["easu", "spatialRcas", "blit"];
        const reconstruct = this._depthMode === "linear" ? "reconstructLinear" : "reconstruct";
        const geometry = this._crossFrameReconstruct ? [reconstruct] : [reconstruct, "depthClip"];
        return this._path === "guides"
            ? geometry
            : [...geometry, "accumulate", "exposure", "generateReactive", "rcas", "blit"];
    }

    // Whether this configuration meters every texel: the temporal path on a
    // device with 256-invocation workgroups, not failed before, and the render
    // within the size gate (or a bench `_exposureMetering` forcing it).
    private _everyTexelWanted(): boolean {
        if (
            this._path !== "temporal" ||
            this._everyTexelFailed ||
            this._exposureMetering === "taps"
        )
            return false;
        if (!everyTexelSupported(this._device)) return false;
        return (
            this._exposureMetering !== null || everyTexelGate(this._renderWidth, this._renderHeight)
        );
    }

    // Compiles (once) and sizes the every-texel metering when wanted. Never
    // rejects: a failure warns once and leaves the taps for this instance.
    private _prepareEveryTexel(): Promise<void> {
        const forced = this._exposureMetering !== null && this._exposureMetering !== "taps";
        if (forced && !everyTexelSupported(this._device)) {
            this._everyTexelFail(new Error("the device lacks 256-invocation workgroups"));
        }
        if (!this._everyTexelWanted()) return Promise.resolve();
        const generation = this._generation;
        if (!this._everyTexelRequest) {
            // Vendored adaptation: upstream constructed @pmndrs/downsampler's
            // EveryTexelExposure here. This port forces the 'taps' metering
            // (see _everyTexelWanted), so the request resolves to null and the
            // 1024-tap exposure pass always runs instead.
            this._everyTexelRequest = Promise.resolve(null);
        }
        // Called every frame: one promise per render size, not per frame.
        const width = this._renderWidth,
            height = this._renderHeight;
        const key = `${width}x${height}`;
        if (this._everyTexelPreparation?.key === key) return this._everyTexelPreparation.promise;
        const promise = this._everyTexelRequest
            .then(metering => metering?.resize(width, height))
            .catch(error => {
                if (generation === this._generation) this._everyTexelFail(error);
            });
        this._everyTexelPreparation = { key, promise };
        return promise;
    }

    private _everyTexelFail(error: unknown): void {
        if (this._everyTexelFailed) return;
        this._everyTexelFailed = true;
        this._everyTexelExposure?.dispose();
        this._everyTexelExposure = null;
        console.warn(
            "@pmndrs/upscaler: every-texel exposure metering is unavailable; " +
                "metering with the 1024 taps for this instance.",
            error
        );
    }

    private _requestPass(name: string, retry: boolean): Promise<void> {
        if (this._passes.has(name)) return Promise.resolve();
        if (this._failures.has(name)) {
            if (!retry) return Promise.reject(this._failures.get(name));
            this._failures.delete(name);
            this._requests.delete(name);
        }
        const existing = this._requests.get(name);
        if (existing) return existing;
        const shaders: Record<string, [string, string]> = {
            blit: ["blit", BLIT_SHADER],
            easu: ["easu", EASU_SHADER],
            rcas: ["rcas", this._rcasShader],
            spatialRcas: ["rcas", this._spatialRcasShader ?? this._rcasShader],
            reconstruct: ["reconstruct", this._crossFrameReconstruct?.shader ?? RECONSTRUCT_SHADER],
            reconstructLinear: ["reconstruct-linear", RECONSTRUCT_LINEAR_SHADER],
            depthClip: ["depth-clip", this._depthClipShader ?? DEPTH_CLIP_SHADER],
            accumulate: ["accumulate", this._accumulateShader ?? ACCUMULATE_SHADER],
            exposure: ["exposure", this._exposureShader ?? LUMINANCE_PYRAMID_SHADER],
            generateReactive: ["gen-reactive", GENERATE_REACTIVE_SHADER],
            shadingChange: ["shading-change", this._shadingChangeShader ?? SHADING_CHANGE_SHADER],
            debug: ["debug", DEBUG_SHADER]
        };
        const [label, code] = shaders[name];
        const generation = this._generation;
        const request = ComputePass.create(this._device, label, code)
            .then(pass => {
                if (generation !== this._generation || this._deviceLost) {
                    throw new Error(
                        "@pmndrs/upscaler: preparation cancelled by disposal or device loss."
                    );
                }
                this._passes.set(name, pass);
                switch (name) {
                    case "blit":
                        this._blitPass = pass;
                        break;
                    case "easu":
                        this._easuPass = pass;
                        break;
                    case "rcas":
                        this._rcasPass = pass;
                        break;
                    case "spatialRcas":
                        this._spatialRcasPass = pass;
                        break;
                    case "reconstruct":
                        this._reconstructPass = pass;
                        break;
                    case "reconstructLinear":
                        this._reconstructLinearPass = pass;
                        break;
                    case "depthClip":
                        this._depthClipPass = pass;
                        break;
                    case "accumulate":
                        this._accumulatePass = pass;
                        break;
                    case "exposure":
                        this._exposurePass = pass;
                        break;
                    case "generateReactive":
                        this._generateReactivePass = pass;
                        break;
                    case "shadingChange":
                        this._shadingChangePass = pass;
                        break;
                    case "debug":
                        this._debugPass = pass;
                        break;
                }
            })
            .catch(error => {
                if (generation === this._generation && !this._failures.has(name)) {
                    this._failures.set(name, error);
                    console.error("@pmndrs/upscaler: failed to prepare " + label, error);
                }
                throw error;
            });
        this._requests.set(name, request);
        return request;
    }

    private _queuePreparation(retry: boolean): Promise<void> {
        const names = this._mandatoryPasses();
        if (this._path === "temporal") {
            if (this.settings.detectShadingChanges) names.push("shadingChange");
            if (this.settings.debugView !== DebugView.None) names.push("debug");
        }
        // The every-texel metering rides along (prepare() waits for it, so a
        // prepared frame 0 already uses it) but never rejects or gates isReady.
        return Promise.all([
            ...names
                .filter(name => !this._passes.has(name))
                .map(name => this._requestPass(name, retry)),
            this._prepareEveryTexel()
        ]).then(() => {});
    }

    private _startDispatch(): void {
        if (!this.isReady) {
            throw notReadyError(this, "Upscaler", this._deviceLost ? "device-lost" : "preparing");
        }
        // Automatic preparation handles rejection here; explicit prepare() still rejects.
        void this._queuePreparation(false).catch(() => {});
        const held = (pass: OptionalPass) => this._holdOptionalPass?.(pass) === true;
        const shading =
            this._path === "temporal" &&
            this.settings.detectShadingChanges &&
            this._passes.has("shadingChange") &&
            !held("shadingChange");
        const debug =
            this._path === "temporal" &&
            this.settings.debugView !== DebugView.None &&
            this._passes.has("debug") &&
            !held("debug");
        const everyTexel =
            this._everyTexelWanted() &&
            this._everyTexelExposure?.ready === true &&
            !held("everyTexel");
        // An optional pass that turns on mid-history (a late compile — seconds
        // on Windows/DXC — or a runtime toggle) never restarts history: a
        // restart there is a full-frame pop at an unpredictable frame
        // (NEXT-STEPS §18). The detector primes instead; the debug view and the
        // metering form need nothing.
        const transition = optionalPassTransition(
            {
                shading: this._shadingEncoded,
                debug: this._debugActive,
                everyTexel: this._everyTexelActive
            },
            { shading, debug, everyTexel }
        );
        this._shadingPrime = transition.primeShading;
        this._debugActive = debug;
        this._everyTexelActive = everyTexel;
        this._effectiveSettings = {
            ...this.settings,
            detectShadingChanges: shading,
            debugView: debug ? this.settings.debugView : DebugView.None
        };
    }

    /**
     * (Re)configures resolutions and the active pipeline. Allocates the
     * working texture set — call on startup, resize, or mode change.
     * @param config - Display size, quality mode/ratio, and pipeline path
     */
    configure(config: UpscalerConfig): void {
        this._ensureResources();

        // A new pass graph: samples still in flight from the old one must not
        // land in gpuTimings after it.
        this._timer?.reset();
        this._path = config.path ?? "temporal";
        const depthMode = config.depthMode ?? "hardware";
        if (depthMode !== "hardware" && depthMode !== "linear") {
            throw new Error(
                `@pmndrs/upscaler: unknown depthMode '${String(
                    depthMode
                )}' (expected 'hardware' or 'linear').`
            );
        }
        if (depthMode === "linear" && this._crossFrameReconstruct) {
            throw new Error(
                "@pmndrs/upscaler: the bench cross-frame reconstruct identities read hardware depth only."
            );
        }
        this._depthMode = depthMode;
        this._jitterEnabled = config.jitter ?? true;
        this._displayWidth = Math.max(1, Math.floor(config.displayWidth));
        this._displayHeight = Math.max(1, Math.floor(config.displayHeight));

        if (config.renderWidth && config.renderHeight) {
            // Explicit render size — the input is produced by an external pass
            // whose resolution we don't control (e.g. the TSL node feeding a
            // reduced-res effect graph). Match it exactly and derive the ratio.
            this._renderWidth = Math.max(1, Math.floor(config.renderWidth));
            this._renderHeight = Math.max(1, Math.floor(config.renderHeight));
            this._ratio = this._displayWidth / this._renderWidth;
        } else {
            this._ratio =
                config.customUpscaleRatio ??
                getQualityModeRatio(config.qualityMode ?? QualityMode.Quality);
            const render = getRenderResolution(
                this._displayWidth,
                this._displayHeight,
                this._ratio
            );
            this._renderWidth = render.width;
            this._renderHeight = render.height;
        }

        this._jitter.setRatio(config.jitterPhaseRatio ?? this._ratio);
        // Render-sized textures are allocated for the larger of the configured
        // render size and the caller's declared capacity: dynamic resolution
        // only ever moves the input inside this capacity — see `setRenderSize`.
        // Callers that never move the render size leave the capacity unset and
        // keep the exact-size allocation (no memory penalty).
        this._capacityWidth = Math.max(
            this._renderWidth,
            Math.floor(config.capacityRenderWidth ?? this._renderWidth)
        );
        this._capacityHeight = Math.max(
            this._renderHeight,
            Math.floor(config.capacityRenderHeight ?? this._renderHeight)
        );
        this._allocateTextures();
        this.resetHistory();
        void this._queuePreparation(false).catch(() => {});
    }

    /**
     * Sets the render (input) size for the next dispatch — the dynamic
     * resolution path. Nothing is reallocated and nothing is reset: the
     * render-sized textures were allocated for the capacity captured at
     * `configure()`, so a new size inside it only moves the per-frame
     * quantities the shaders already read (`C.renderSize`, its inverse, the
     * dispatch extents and the jitter unit in render pixels). The temporal
     * state — display-sized history and locks, and the render-sized guide
     * buffers (dilated depth, reconstructed depth, shading memory) — is kept.
     *
     * The first frames after a change reproject against guide data written at
     * the previous size; the depth clip rejects those samples (they read as
     * disocclusions) and the history re-converges. That transient is the
     * accepted cost of a dynamic resolution step — unlike `resetHistory()`,
     * which throws the accumulated image away.
     *
     * @param width - New render width in pixels
     * @param height - New render height in pixels
     * @returns false when the size exceeds the capacity; the caller must
     * `configure()` again (that call does reallocate and resets the history)
     */
    setRenderSize(width: number, height: number): boolean {
        const w = Math.max(1, Math.floor(width));
        const h = Math.max(1, Math.floor(height));
        if (w > this._capacityWidth || h > this._capacityHeight) {
            return false;
        }
        if (w === this._renderWidth && h === this._renderHeight) {
            return true;
        }
        this._renderWidth = w;
        this._renderHeight = h;
        // `_ratio` keeps the configure-time value on purpose: it only drives
        // the jitter phase count, which must not move with the resolution.
        return true;
    }

    //* Accessors

    /** Render (input) resolution in pixels. */
    get renderWidth(): number {
        return this._renderWidth;
    }

    get renderHeight(): number {
        return this._renderHeight;
    }

    /** Display (output) resolution in pixels. */
    get displayWidth(): number {
        return this._displayWidth;
    }

    get displayHeight(): number {
        return this._displayHeight;
    }

    /**
     * Current upscale ratio (display / render). Live under dynamic resolution:
     * it follows `setRenderSize`, while the jitter sequence keeps the
     * configure-time phase count ({@link jitterPhaseCount}).
     */
    get upscaleRatio(): number {
        return this._displayWidth / Math.max(1, this._renderWidth);
    }

    /**
     * Number of jitter phases before the sequence repeats. Fixed for the
     * session at `8 * jitterPhaseRatio²` (configure-time), so a dynamic
     * resolution step does not change the jitter pattern.
     */
    get jitterPhaseCount(): number {
        return this._jitter.phaseCount;
    }

    /**
     * This frame's sub-pixel jitter, in render pixels (`[-0.5, 0.5]` per axis).
     * x right, y down: the sample for render texel `(i, j)` sits at
     * `(i + 0.5 + x, j + 0.5 + y)` in the unjittered image's pixels, so a UV
     * offset is `(x / renderWidth, y / renderHeight)` and an NDC offset is
     * `(2x / renderWidth, −2y / renderHeight)`. It is the offset the input
     * must be rendered with and the value the shaders reconcile history
     * against. `(0, 0)` when jitter is disabled or the path isn't `temporal`.
     * Valid from `beginFrame()` until the next one. The object is reused across
     * reads; copy it to keep a value.
     */
    get jitter(): JitterOffset {
        return this._readJitter(this._jitterOut, false);
    }

    /**
     * The previous frame's jitter, same convention as {@link jitter}: the
     * offset reprojection compensates against. On the first frame after a
     * reset history is discarded, so nothing uses it there. A frame that
     * began but never dispatched doesn't count: the next `beginFrame()`
     * reuses its phase.
     */
    get jitterPrevious(): JitterOffset {
        return this._readJitter(this._jitterPreviousOut, true);
    }

    /**
     * Index of this frame's {@link jitter} in
     * `generateJitterSequence(jitterPhaseCount)`, `0 … jitterPhaseCount − 1`.
     * `beginFrame()` advances before applying, so the first frame after
     * `configure()` or `resetHistory()` is phase 1, and phase 0 ends the cycle.
     * `0` when jitter is disabled or the path isn't `temporal`.
     */
    get jitterPhase(): number {
        return this._jittering ? this._jitter.phaseIndex : 0;
    }

    private get _jittering(): boolean {
        return this._initialized && this._path === "temporal" && this._jitterEnabled;
    }

    private _readJitter(out: { x: number; y: number }, previous: boolean): JitterOffset {
        if (!this._jittering) {
            out.x = 0;
            out.y = 0;
            return out;
        }
        const [x, y] = previous ? this._jitter.previous : this._jitter.current;
        out.x = x;
        out.y = y;
        return out;
    }

    /**
     * The upscaled result as the allocator's handle — sample it on a
     * fullscreen quad or feed it into later post-processing. Values remain in
     * the caller's linear/HDR domain; presentation is the caller's
     * responsibility. Re-read after `configure()`: it reallocates.
     */
    get output(): THandle {
        if (!this._output) {
            if (this._path === "guides") {
                throw new Error(
                    "@pmndrs/upscaler: the 'guides' path produces no upscaled output — " +
                        "consume the guides bundle instead (upscaler.guides)."
                );
            }
            throw new Error("@pmndrs/upscaler: configure() must run before outputTexture is used.");
        }
        return this._output.handle;
    }

    /**
     * The published temporal-guides bundle (dilated motion/depth,
     * disocclusion, and the late data products) as allocator handles.
     * Available on the `temporal` and `guides` paths after `configure()`.
     * See {@link TemporalGuides} for each product's contract, and
     * docs/temporal-guides.md for the frame stages and consumer rules.
     */
    get guides(): TemporalGuides<THandle> {
        if (!this._guides) {
            throw new Error(
                "@pmndrs/upscaler: guides are only available on the temporal or guides " +
                    "paths, after configure()."
            );
        }
        return this._guides;
    }

    /**
     * True while a split frame is in flight — {@link dispatchGuides} has run
     * this frame and {@link dispatchUpscale} hasn't yet. Lets a driver decide
     * between finishing the split frame and the monolithic {@link dispatch}.
     */
    get guidesPending(): boolean {
        return this._guidesPending;
    }

    /**
     * Per-pass GPU times (ms) of the latest timed frame, keyed by pass label.
     * Holds only the passes that frame ran, so summing it gives the frame's
     * upscale cost. Empty while {@link gpuTiming} is off, without
     * `timestamp-query` support, and for the first frame or so after timing
     * starts.
     */
    get gpuTimings(): ReadonlyMap<string, number> {
        return this._timer?.timings ?? EMPTY_TIMINGS;
    }

    /**
     * Whether per-pass GPU timing is collected. Off by default: nothing in the
     * pipeline reads the timings, they exist for profiling. Each timed frame
     * attaches timestamp writes to every pass, resolves the queries and maps a
     * readback buffer; a timer holds 8 query sets and 16 buffers. Turning it
     * off frees all of that and empties {@link gpuTimings}; turning it on
     * allocates on the spot (or at `prepare()`), and timings start a frame or so
     * later.
     */
    get gpuTiming(): boolean {
        return this._gpuTiming;
    }

    set gpuTiming(enabled: boolean) {
        if (enabled === this._gpuTiming) return;
        this._gpuTiming = enabled;
        if (!this._initialized) return;
        if (enabled) this._timer = new GpuTimer(this._device);
        else {
            this._timer?.dispose();
            this._timer = null;
        }
    }

    /** Drops all temporal history on the next dispatch (camera cut etc.). */
    resetHistory(): void {
        this._pendingReset = true;
        this._jitter.reset();
        // The reset defines the sequence position; nothing left to roll back.
        this._frameUndispatched = false;
    }

    //* Frame Lifecycle

    /**
     * Starts a frame: advances the jitter sequence. Offset this frame's
     * projection by the returned jitter (see {@link jitter} for the
     * convention), and keep motion vectors jitter-free. No-op on non-temporal
     * paths, or when jitter is disabled (see the `jitter` config flag — the
     * temporal path still reprojects and accumulates, it just doesn't add the
     * sub-pixel offset).
     *
     * A frame counts once it dispatches ({@link dispatch}, {@link encode},
     * {@link dispatchGuides} or {@link encodeGuides}). If the previous
     * `beginFrame()` never reached one — a held frame that redraws only what
     * is composited after the upscaler — this call reuses that frame's phase
     * instead of advancing past it, so held frames leave {@link jitterPhase},
     * {@link jitterPrevious} and the frame-end bookkeeping as if they had
     * never begun (docs/engine-contract.md#held-frames).
     * @returns This frame's jitter (the {@link jitter} object), or `null` when
     * there is nothing to apply
     */
    beginFrame(): JitterOffset | null {
        if (!this._jittering) return null;
        if (this._frameUndispatched) this._jitter.retreat();
        this._jitter.advance();
        this._frameUndispatched = true;
        return this.jitter;
    }

    /**
     * Encodes and submits the upscaling passes for this frame. Call after
     * the scene has been rendered into the input textures.
     * @param inputs - Scene color (+ depth/velocity for the temporal path) and frame info
     * @param camera - This frame's camera facts (near/far, projection type, depth convention)
     */
    dispatch(inputs: DispatchInputs<GPUTexture>, camera: FrameCamera): void {
        this._stageFrame(inputs, camera);
        const encoder = this._device.createCommandEncoder({ label: "upscale" });
        this._timer?.beginFrame(this._frameIndex);
        this._encodeFrame(encoder, inputs);
        this._timer?.resolve(encoder);
        this._device.queue.submit([encoder.finish()]);
        this._timer?.readback();
        this._endFrame();
    }

    /**
     * {@link dispatch} into the caller's encoder, for hosts that batch their
     * own work into one submit. Never submits. Submit before the next
     * frame's `encode*()`/`dispatch*()` call: the constants are written on
     * the queue at encode time. Not GPU-timed.
     * @param encoder - The host's command encoder, outside any pass
     * @param inputs - As {@link dispatch}
     * @param camera - As {@link dispatch}
     */
    encode(
        encoder: GPUCommandEncoder,
        inputs: DispatchInputs<GPUTexture>,
        camera: FrameCamera
    ): void {
        this._stageFrame(inputs, camera);
        this._encodeFrame(encoder, inputs);
        this._endFrame();
    }

    private _stageFrame(inputs: DispatchInputs<GPUTexture>, camera: FrameCamera): void {
        this._startDispatch();
        if (this._path === "guides") {
            throw new Error(
                "@pmndrs/upscaler: the 'guides' path has no upscale — drive it with dispatchGuides()."
            );
        }
        if (this._guidesPending) {
            throw new Error(
                "@pmndrs/upscaler: a split frame is in flight — finish it with dispatchUpscale() " +
                    "instead of dispatch()."
            );
        }
        if (!this._output || !this._outputGPU) {
            throw new Error("@pmndrs/upscaler: configure() must run before dispatch().");
        }
        this._frameUndispatched = false;

        // Only the temporal path encodes the guides stage.
        if (this._path === "temporal") this._writeConstants(this._constantsEarly, inputs, camera);
        this._writeConstants(this._constantsLate, inputs, camera);
    }

    private _encodeFrame(encoder: GPUCommandEncoder, inputs: DispatchInputs<GPUTexture>): void {
        const colorGPU = inputs.color;
        this._checkMsaa(colorGPU, "color");
        switch (this._path) {
            case "bilinear":
                this._encodeBlit(
                    encoder,
                    colorGPU.createView(),
                    this._exposure![0].createView(),
                    colorGPU.createView()
                );
                break;
            case "spatial":
                this._encodeSpatial(encoder, colorGPU);
                break;
            case "temporal":
                this._encodeTemporal(encoder, colorGPU, inputs);
                break;
        }
    }

    private _endFrame(): void {
        this._frameIndex++;
        this._pendingReset = false;
        this._frameResetSignal = null;
        if (this._path === "temporal") {
            this._historyIndex = 1 - this._historyIndex;
            this._depthIndex = 1 - this._depthIndex;
        }
    }

    /**
     * Encodes and submits only the early geometry stage — the reconstruct
     * pass producing the {@link TemporalGuides} products `dilatedMotion`,
     * `dilatedDepth`, and `disocclusion` — so effects that run before the
     * final beauty color exists can consume them.
     *
     * On the `temporal` path this starts a split frame: render/composite the
     * final color afterwards, then finish with {@link dispatchUpscale}. On
     * the `guides` path this is the whole frame. Queue ordering makes the
     * outputs visible to any work submitted afterwards — no explicit sync.
     * @param inputs - Depth + velocity (+ optional reset/deltaTime)
     * @param camera - This frame's camera facts
     */
    dispatchGuides(inputs: GuideDispatchInputs<GPUTexture>, camera: FrameCamera): void {
        this._stageGuides(inputs, camera);
        const encoder = this._device.createCommandEncoder({ label: "upscale-guides" });
        this._timer?.beginFrame(this._frameIndex);
        this._encodeGuides(encoder, inputs);
        this._timer?.resolve(encoder);
        this._device.queue.submit([encoder.finish()]);
        // On the temporal path dispatchUpscale's submit finishes this frame.
        this._timer?.readback(this._path === "guides");
        this._endGuides();
    }

    /**
     * {@link dispatchGuides} into the caller's encoder. Never submits. The
     * same encoder may take {@link encodeUpscale} before its one submit: each
     * stage reads its own constants buffer. Not GPU-timed.
     * @param encoder - The host's command encoder, outside any pass
     * @param inputs - As {@link dispatchGuides}
     * @param camera - As {@link dispatchGuides}
     */
    encodeGuides(
        encoder: GPUCommandEncoder,
        inputs: GuideDispatchInputs<GPUTexture>,
        camera: FrameCamera
    ): void {
        this._stageGuides(inputs, camera);
        this._encodeGuides(encoder, inputs);
        this._endGuides();
    }

    private _stageGuides(inputs: GuideDispatchInputs<GPUTexture>, camera: FrameCamera): void {
        this._startDispatch();
        if (this._path !== "temporal" && this._path !== "guides") {
            throw new Error(
                `@pmndrs/upscaler: dispatchGuides() requires the temporal or guides path (got '${this._path}').`
            );
        }
        if (!this._dilatedMotion) {
            throw new Error("@pmndrs/upscaler: configure() must run before dispatchGuides().");
        }
        if (this._guidesPending) {
            throw new Error(
                "@pmndrs/upscaler: dispatchGuides() already ran this frame — finish with dispatchUpscale()."
            );
        }
        this._frameUndispatched = false;
        this._writeConstants(this._constantsEarly, inputs, camera);
    }

    private _endGuides(): void {
        if (this._path === "guides") {
            // The frame ends here — there is no late stage.
            this._frameIndex++;
            this._pendingReset = false;
            this._frameResetSignal = null;
            this._depthIndex = 1 - this._depthIndex;
        } else {
            this._guidesPending = true;
        }
    }

    /**
     * Finishes a split frame: encodes and submits everything after the
     * geometry stage (reactive, exposure, shading change, accumulate, and
     * the RCAS/output pass). Requires {@link dispatchGuides} earlier in the
     * same frame; equivalent to {@link dispatch} apart from the split.
     * @param inputs - Scene color (+ optional reactive/exposure inputs)
     * @param camera - The camera facts passed to {@link dispatchGuides}
     */
    dispatchUpscale(inputs: DispatchInputs<GPUTexture>, camera: FrameCamera): void {
        this._stageUpscale(inputs, camera);
        const encoder = this._device.createCommandEncoder({ label: "upscale-late" });
        this._timer?.beginFrame(this._frameIndex);
        this._checkMsaa(inputs.color, "color");
        this._encodeLate(encoder, inputs.color, inputs);
        this._timer?.resolve(encoder);
        this._device.queue.submit([encoder.finish()]);
        this._timer?.readback();
        this._endUpscale();
    }

    /**
     * {@link dispatchUpscale} into the caller's encoder. Never submits.
     * Not GPU-timed.
     * @param encoder - The host's command encoder, outside any pass
     * @param inputs - As {@link dispatchUpscale}
     * @param camera - As {@link dispatchUpscale}
     */
    encodeUpscale(
        encoder: GPUCommandEncoder,
        inputs: DispatchInputs<GPUTexture>,
        camera: FrameCamera
    ): void {
        this._stageUpscale(inputs, camera);
        this._checkMsaa(inputs.color, "color");
        this._encodeLate(encoder, inputs.color, inputs);
        this._endUpscale();
    }

    private _stageUpscale(inputs: DispatchInputs<GPUTexture>, camera: FrameCamera): void {
        if (!this.isReady)
            throw new Error(
                "@pmndrs/upscaler: await init() (or prepare()) before dispatchUpscale()."
            );
        if (this._path !== "temporal") {
            throw new Error(
                `@pmndrs/upscaler: dispatchUpscale() requires the temporal path (got '${this._path}').`
            );
        }
        if (!this._guidesPending) {
            throw new Error(
                "@pmndrs/upscaler: call dispatchGuides() first (or use the all-in-one dispatch())."
            );
        }
        if (!this._output || !this._outputGPU) {
            throw new Error("@pmndrs/upscaler: configure() must run before dispatchUpscale().");
        }

        // Staged from this call's inputs so color-dependent flags — reactive,
        // external exposure — are right. Jitter and reset state are unchanged
        // since the guides stage, so the two stage buffers stay coherent.
        this._writeConstants(this._constantsLate, inputs, camera);
    }

    private _endUpscale(): void {
        this._guidesPending = false;
        this._frameIndex++;
        this._pendingReset = false;
        this._frameResetSignal = null;
        this._historyIndex = 1 - this._historyIndex;
        this._depthIndex = 1 - this._depthIndex;
    }

    /** Releases every GPU resource the core allocated (never the device). */
    dispose(): void {
        this._generation++;
        this._passes.clear();
        this._requests.clear();
        this._failures.clear();
        this._shadingEncoded = false;
        this._debugActive = false;
        this._destroyTextures();
        this._constantsEarly?.dispose();
        this._constantsLate?.dispose();
        this._reprojectBuffer?.destroy();
        this._everyTexelExposure?.dispose();
        this._everyTexelExposure = null;
        this._everyTexelRequest = null;
        this._everyTexelPreparation = null;
        this._everyTexelActive = false;
        this._timer?.dispose();
        this._timer = null;
        this._initialized = false;
    }

    //* Pass Encoding

    // `alpha` names the texture whose .a carries the caller's alpha. It is the
    // color input itself everywhere except the temporal path, where the input's
    // .a is the accumulation age and the resolved alpha lives in the locks
    // buffer (see accumulate.ts).
    private _encodeBlit(
        encoder: GPUCommandEncoder,
        input: GPUTextureView,
        exposure: GPUTextureView,
        alpha: GPUTextureView
    ): void {
        const bindGroup = this._blitPass.createBindGroup([
            { buffer: this._constantsLate.buffer },
            input,
            this._linearSampler,
            exposure,
            this._outputView(),
            alpha
        ]);
        const pass = encoder.beginComputePass({
            label: "upscale-blit",
            timestampWrites: this._timer?.passDescriptor("blit")
        });
        this._blitPass.dispatch(pass, bindGroup, this._displayWidth, this._displayHeight);
        pass.end();
    }

    private _encodeSpatial(encoder: GPUCommandEncoder, colorGPU: GPUTexture): void {
        //* EASU — edge-adaptive upscale into the display-res intermediate
        const easuBindGroup = this._easuPass.createBindGroup([
            { buffer: this._constantsLate.buffer },
            colorGPU.createView(),
            this._easuOutput!.createView()
        ]);
        const easuPass = encoder.beginComputePass({
            label: "upscale-easu",
            timestampWrites: this._timer?.passDescriptor("easu")
        });
        this._easuPass.dispatch(easuPass, easuBindGroup, this._displayWidth, this._displayHeight);
        easuPass.end();

        //* RCAS — sharpen in the caller's color domain
        const exposureView = this._exposure![0].createView();
        if (this._effectiveSettings.sharpness > 0) {
            this._encodeRcas(
                encoder,
                this._easuOutput!.createView(),
                exposureView,
                this._easuOutput!.createView()
            );
        } else {
            this._encodeBlit(
                encoder,
                this._easuOutput!.createView(),
                exposureView,
                this._easuOutput!.createView()
            );
        }
    }

    private _encodeTemporal(
        encoder: GPUCommandEncoder,
        colorGPU: GPUTexture,
        inputs: DispatchInputs<GPUTexture>
    ): void {
        if (!inputs.depth || !inputs.velocity) {
            throw new Error(
                "@pmndrs/upscaler: the temporal path requires depth and velocity inputs."
            );
        }
        // The frame's two stages (docs/temporal-guides.md): geometry guides
        // need only depth + velocity; everything after needs the beauty color.
        // Composed on one encoder here so the monolithic dispatch keeps its
        // single submit — the seam exists for the split-dispatch guides API.
        this._encodeGuides(encoder, {
            depth: inputs.depth,
            seeThroughDepth: inputs.seeThroughDepth,
            velocity: inputs.velocity,
            resetTexture: inputs.resetTexture
        });
        this._encodeLate(encoder, colorGPU, inputs);
    }

    // Early stage — reconstruct (dilate + previous-depth scatter) then depth
    // clip. Produces the signal-agnostic geometry guides: dilated depth/motion,
    // disocclusion.
    private _encodeGuides(
        encoder: GPUCommandEncoder,
        inputs: GuideDispatchInputs<GPUTexture>
    ): void {
        const depthGPU = inputs.depth;
        const velocityGPU = inputs.velocity;
        this._checkMsaa(depthGPU, "depth");
        this._checkMsaa(velocityGPU, "velocity");
        const depthError = depthInputError(depthGPU.format, this._depthMode);
        if (depthError) throw new Error(depthError);
        // Stencil-less depth formats bind directly; combined formats need a
        // depth-only view for texture_depth_2d. (A linear-depth input is a
        // float color format, never a stencil one.)
        const depthView = depthGPU.createView(
            depthGPU.format.includes("stencil") ? { aspect: "depth-only" } : undefined
        );
        const depthCur = this._dilatedDepth![this._depthIndex];
        const depthPrev = this._dilatedDepth![1 - this._depthIndex];
        this._latestDepthWrite = this._depthIndex;
        // The frame's GPU reset signal, kept for the late stage: a split frame
        // passes it to dispatchGuides(), and the late stage's exposure pass
        // folds it into the exposure texel's .a for every pass after it.
        this._frameResetSignal = inputs.resetTexture ?? null;
        const w = this._renderWidth;
        const h = this._renderHeight;

        if (this._crossFrameReconstruct) {
            this._encodeCrossFrameReconstruct(encoder, depthView, velocityGPU, depthPrev, depthCur);
            return;
        }

        // The guides stage is encoded exactly once per frame (monolithic or
        // split), so the scatter buffers flip here: this frame scatters into
        // the one last frame's depth clip emptied.
        this._scatterIndex = 1 - this._scatterIndex;
        const scatterBuffer = this._reconstructedDepth![this._scatterIndex];
        const nextScatterBuffer = this._reconstructedDepth![1 - this._scatterIndex];

        //* Reconstruct — dilate (nearest-depth motion/depth over 3×3) and
        //* scatter this frame's depth to each pixel's previous position.
        // Same bindings in both depth modes; only binding 1's type differs.
        const reconstruct =
            this._depthMode === "linear" ? this._reconstructLinearPass : this._reconstructPass;
        const reconstructBindGroup = reconstruct.createBindGroup([
            { buffer: this._constantsEarly.buffer },
            depthView,
            velocityGPU.createView(),
            depthCur.createView(),
            this._dilatedMotion!.createView(),
            { buffer: scatterBuffer }
        ]);
        const reconstructPass = encoder.beginComputePass({
            label: "upscale-reconstruct",
            timestampWrites: this._timer?.passDescriptor("reconstruct")
        });
        reconstruct.dispatch(reconstructPass, reconstructBindGroup, w, h);
        reconstructPass.end();

        //* Depth Clip — disocclusion against the reconstructed previous depth.
        // A separate pass: every pixel's scatter must land before any reads.
        const seeThroughView = this._seeThroughView(inputs.seeThroughDepth);
        const depthClipBindGroup = this._depthClipPass.createBindGroup([
            { buffer: this._constantsEarly.buffer },
            depthCur.createView(),
            this._dilatedMotion!.createView(),
            { buffer: scatterBuffer },
            this._masks!.createView(),
            { buffer: nextScatterBuffer },
            (this._frameResetSignal ?? this._reactiveDummy!).createView(),
            depthView,
            seeThroughView
        ]);
        const depthClipPass = encoder.beginComputePass({
            label: "upscale-depth-clip",
            timestampWrites: this._timer?.passDescriptor("depthClip")
        });
        this._depthClipPass.dispatch(depthClipPass, depthClipBindGroup, w, h);
        depthClipPass.end();
    }

    // Bench-only single-pass reconstruct identities (`cross-frame`, `camera`):
    // dilate + depth clip fused, against last frame's dilated depth.
    private _encodeCrossFrameReconstruct(
        encoder: GPUCommandEncoder,
        depthView: GPUTextureView,
        velocityGPU: GPUTexture,
        depthPrev: GPUTexture,
        depthCur: GPUTexture
    ): void {
        const entries: GPUBindingResource[] = [
            { buffer: this._constantsEarly.buffer },
            depthView,
            velocityGPU.createView(),
            depthPrev.createView(),
            depthCur.createView(),
            this._dilatedMotion!.createView(),
            this._masks!.createView()
        ];
        if (this._reprojectBuffer) {
            this._writeReproject();
            entries.push({ buffer: this._reprojectBuffer! });
        }
        const bindGroup = this._reconstructPass.createBindGroup(entries);
        const pass = encoder.beginComputePass({
            label: "upscale-reconstruct",
            timestampWrites: this._timer?.passDescriptor("reconstruct")
        });
        this._reconstructPass.dispatch(pass, bindGroup, this._renderWidth, this._renderHeight);
        pass.end();
    }

    // Stages the `camera` variant's side uniform (computed by the adapter,
    // which owns the camera matrices). Runs once per frame: the guides stage
    // is encoded exactly once.
    private _writeReproject(): void {
        this._device.queue.writeBuffer(this._reprojectBuffer!, 0, this._reprojectData!());
    }

    // Late stage — everything that needs the final beauty color: reactive,
    // exposure, shading change, accumulate, and the output pass.
    private _encodeLate(
        encoder: GPUCommandEncoder,
        colorGPU: GPUTexture,
        inputs: DispatchInputs<GPUTexture>
    ): void {
        const depthCur = this._dilatedDepth![this._depthIndex];
        const historyIn = this._history![this._historyIndex];
        this._latestHistoryWrite = 1 - this._historyIndex;
        const historyOut = this._history![1 - this._historyIndex];
        const locksIn = this._locks![this._historyIndex];
        const locksOut = this._locks![1 - this._historyIndex];
        const exposurePrev = this._exposure![this._historyIndex];
        const exposureCur = this._exposure![1 - this._historyIndex];
        //* Reactive mask — merge-not-overwrite (docs/temporal-guides.md).
        //* With an opaque-only color, the generator runs and max-merges any
        //* incoming mask (explicit, or effect-written into guides.reactive
        //* and passed back as `reactive`); an explicit mask alone binds
        //* directly; else the zero dummy.
        let reactiveView: GPUTextureView;
        if (inputs.reactiveOpaqueColor) {
            let incomingView = this._reactiveDummy!.createView();
            if (inputs.reactive) {
                const incoming = inputs.reactive;
                if (incoming === this._reactiveGenerated) {
                    throw new Error(
                        "@pmndrs/upscaler: `reactive` must not be the generated mask itself " +
                            "(guides.reactive) while `reactiveOpaqueColor` is set — the generator " +
                            "writes that texture. Pass one of the two, not both."
                    );
                }
                incomingView = incoming.createView();
            }
            const opaqueGPU = inputs.reactiveOpaqueColor;
            const genBindGroup = this._generateReactivePass.createBindGroup([
                { buffer: this._constantsLate.buffer },
                opaqueGPU.createView(),
                colorGPU.createView(),
                this._reactiveGenerated!.createView(),
                incomingView
            ]);
            const genPass = encoder.beginComputePass({
                label: "upscale-gen-reactive",
                timestampWrites: this._timer?.passDescriptor("genReactive")
            });
            this._generateReactivePass.dispatch(
                genPass,
                genBindGroup,
                this._renderWidth,
                this._renderHeight
            );
            genPass.end();
            reactiveView = this._reactiveGenerated!.createView();
        } else if (inputs.reactive) {
            reactiveView = inputs.reactive.createView();
        } else {
            reactiveView = this._reactiveDummy!.createView();
        }

        //* Exposure — reduce scene luminance to a pre-exposure (auto-exposure).
        // Runs first; every later pass reads this frame's value from exposureCur.
        // App-supplied exposure when given, else the 1×1 dummy (ignored unless
        // FLAG_EXTERNAL_EXPOSURE is set — reuse the reactive dummy as a valid
        // texture_2d<f32> placeholder rather than allocate a second one).
        const externalExposureView = inputs.exposureTexture
            ? inputs.exposureTexture.createView()
            : this._reactiveDummy!.createView();
        // Host pre-exposure input — the zero dummy publishes as 1.0 (inert).
        const hostPreExposureView = inputs.preExposureTexture
            ? inputs.preExposureTexture.createView()
            : this._reactiveDummy!.createView();
        // GPU reset signal — this call's, else the guides stage's; the zero
        // dummy reads as "no reset". Every metering form binds it: the shared
        // epilogue folds it into the exposure texel's .a.
        const resetSignalView = (
            inputs.resetTexture ??
            this._frameResetSignal ??
            this._reactiveDummy!
        ).createView();
        const exposurePass = encoder.beginComputePass({
            label: "upscale-exposure",
            timestampWrites: this._timer?.passDescriptor("exposure")
        });
        // Metering is unused when a fixed or app-supplied exposure overrides
        // it; the taps form then publishes without metering (issue #98).
        const metered = this._effectiveSettings.autoExposure && !inputs.exposureTexture;
        if (metered && this._everyTexelActive && this._everyTexelExposure?.ready) {
            // Every render texel: workgroup partials, then a one-workgroup
            // combine that runs the same epilogue (EveryTexelExposure).
            this._everyTexelExposure.encodePass(exposurePass, {
                constants: this._constantsLate.buffer,
                color: colorGPU.createView(),
                sampler: this._linearSampler,
                previous: exposurePrev.createView(),
                next: exposureCur.createView(),
                external: externalExposureView,
                host: hostPreExposureView,
                reset: resetSignalView
            });
        } else {
            const exposureBindGroup = this._exposurePass.createBindGroup([
                { buffer: this._constantsLate.buffer },
                colorGPU.createView(),
                this._linearSampler,
                exposurePrev.createView(),
                exposureCur.createView(),
                externalExposureView,
                hostPreExposureView,
                resetSignalView
            ]);
            // One workgroup performs the whole reduction (see luminancePyramid.ts).
            this._exposurePass.dispatch(exposurePass, exposureBindGroup, 8, 8);
        }
        exposurePass.end();

        //* Shading Change — fused multi-scale block-mean detector (skipped
        //* entirely when the detector is off; accumulate then reads a zero dummy).
        let shadingSignalView = this._reactiveDummy!.createView();
        if (!this._effectiveSettings.detectShadingChanges) {
            this._shadingMemoryStale = true;
            this._shadingEncoded = false;
        } else {
            const shadingMemoryIn = this._shadingBlockMemory![this._historyIndex];
            if (this._shadingMemoryStale) {
                this._shadingMemoryStale = false;
                this._device.queue.writeTexture(
                    { texture: shadingMemoryIn },
                    new Uint8Array(shadingMemoryIn.width * shadingMemoryIn.height * 16),
                    { bytesPerRow: shadingMemoryIn.width * 16 },
                    { width: shadingMemoryIn.width, height: shadingMemoryIn.height }
                );
            }
            const shadingLumaIn = this._shadingLumaHistory![this._historyIndex];
            const shadingLumaOut = this._shadingLumaHistory![1 - this._historyIndex];
            const shadingBindGroup = this._shadingChangePass.createBindGroup([
                { buffer: this._constantsLate.buffer },
                colorGPU.createView(),
                shadingLumaIn.createView(),
                this._dilatedMotion!.createView(),
                exposureCur.createView(),
                exposurePrev.createView(),
                shadingLumaOut.createView(),
                this._shadingSignal!.createView(),
                this._masks!.createView(),
                shadingMemoryIn.createView(),
                this._shadingBlockMemory![1 - this._historyIndex].createView(),
                this._ghostColorView(inputs.ghostColor),
                this._seeThroughView(inputs.seeThroughDepth),
                this._sceneDepthView(inputs.depth)
            ]);
            const shadingPass = encoder.beginComputePass({
                label: "upscale-shading-change",
                timestampWrites: this._timer?.passDescriptor("shadingChange")
            });
            // Half-resolution grid: one thread per 2×2 render block (the pass
            // covers a 16×16 render tile per workgroup — see shadingChange.ts).
            this._shadingChangePass.dispatch(
                shadingPass,
                shadingBindGroup,
                Math.max(1, Math.ceil(this._renderWidth / 2)),
                Math.max(1, Math.ceil(this._renderHeight / 2))
            );
            shadingPass.end();
            shadingSignalView = this._shadingSignal!.createView();
            this._shadingEncoded = true;
        }

        //* Accumulate — jittered upsample + history reprojection/rectification
        const accumulateBindGroup = this._accumulatePass.createBindGroup([
            { buffer: this._constantsLate.buffer },
            colorGPU.createView(),
            this._dilatedMotion!.createView(),
            this._masks!.createView(),
            historyIn.createView(),
            this._linearSampler,
            historyOut.createView(),
            locksIn.createView(),
            locksOut.createView(),
            exposureCur.createView(),
            reactiveView,
            exposurePrev.createView(),
            shadingSignalView,
            this._ghostColorView(inputs.ghostColor),
            this._seeThroughView(inputs.seeThroughDepth),
            this._sceneDepthView(inputs.depth)
        ]);
        const accumulatePass = encoder.beginComputePass({
            label: "upscale-accumulate",
            timestampWrites: this._timer?.passDescriptor("accumulate")
        });
        this._accumulatePass.dispatch(
            accumulatePass,
            accumulateBindGroup,
            this._displayWidth,
            this._displayHeight
        );
        accumulatePass.end();

        //* Output — debug view, RCAS sharpen, or plain resolve
        if (this._effectiveSettings.debugView !== DebugView.None) {
            const debugBindGroup = this._debugPass.createBindGroup([
                { buffer: this._constantsLate.buffer },
                this._dilatedMotion!.createView(),
                this._masks!.createView(),
                depthCur.createView(),
                historyOut.createView(),
                locksOut.createView(),
                exposureCur.createView(),
                colorGPU.createView(),
                reactiveView,
                this._outputView()
            ]);
            const debugPass = encoder.beginComputePass({
                label: "upscale-debug",
                timestampWrites: this._timer?.passDescriptor("output")
            });
            this._debugPass.dispatch(
                debugPass,
                debugBindGroup,
                this._displayWidth,
                this._displayHeight
            );
            debugPass.end();
        } else if (this._effectiveSettings.sharpness > 0) {
            this._encodeRcas(
                encoder,
                historyOut.createView(),
                exposureCur.createView(),
                locksOut.createView()
            );
        } else {
            this._encodeBlit(
                encoder,
                historyOut.createView(),
                exposureCur.createView(),
                locksOut.createView()
            );
        }
    }

    // See _encodeBlit for what `alpha` is bound to on each path.
    private _encodeRcas(
        encoder: GPUCommandEncoder,
        input: GPUTextureView,
        exposure: GPUTextureView,
        alpha: GPUTextureView
    ): void {
        const rcasPass = this._path === "spatial" ? this._spatialRcasPass : this._rcasPass;
        const bindGroup = rcasPass.createBindGroup([
            { buffer: this._constantsLate.buffer },
            input,
            exposure,
            this._outputView(),
            alpha
        ]);
        const pass = encoder.beginComputePass({
            label: "upscale-rcas",
            timestampWrites: this._timer?.passDescriptor("rcas")
        });
        rcasPass.dispatch(pass, bindGroup, this._displayWidth, this._displayHeight);
        pass.end();
    }

    // FSR is itself the anti-aliaser (the temporal path is a TAA-class
    // resolver — that's what Native AA mode is), so it wants an aliased,
    // single-sample, jittered render. A multisampled input can't even bind to
    // the compute passes as a texture_2d, and would waste the MSAA cost. Warn
    // once (cheap: one property read) rather than let bind-group creation fail
    // with an opaque validation error.
    private _checkMsaa(tex: GPUTexture, label: string): void {
        if (this._warnedMsaa || tex.sampleCount <= 1) return;
        this._warnedMsaa = true;
        console.warn(
            `@pmndrs/upscaler: the ${label} input is multisampled (sampleCount=${tex.sampleCount}). ` +
                `FSR does its own anti-aliasing — feed it an aliased, single-sample, jittered ` +
                `render with MSAA disabled. Multisampled inputs are not supported.`
        );
    }

    // Storage bindings must view exactly one mip level — pin it explicitly
    // rather than trusting the texture to be single-mip.
    private _outputView(): GPUTextureView {
        return this._outputGPU!.createView({ baseMipLevel: 0, mipLevelCount: 1 });
    }

    //* Constants Staging

    private _baseFlags(camera: FrameCamera): number {
        let flags = 0;
        if (this._pendingReset) flags |= FLAG_RESET;
        if (camera.reversedDepth) flags |= FLAG_REVERSED_DEPTH;
        return flags;
    }

    // Stages and uploads one stage's constants. Accepts either dispatch shape —
    // the guides stage has no color, and every field this reads is shared
    // between the two input types.
    private _sceneDepthView(texture: GPUTexture): GPUTextureView {
        return texture.createView(
            texture.format.includes("stencil") ? { aspect: "depth-only" } : undefined
        );
    }

    private _seeThroughView(texture: GPUTexture | undefined): GPUTextureView {
        const gpu = texture ?? this._seeThroughDummy!;
        return gpu.createView(
            gpu.format.includes("stencil") ? { aspect: "depth-only" } : undefined
        );
    }

    private _ghostColorView(texture: GPUTexture | undefined): GPUTextureView {
        return (texture ?? this._ghostColorDummy!).createView();
    }

    private _writeConstants(
        c: ConstantsBuffer,
        inputs: Omit<DispatchInputs<GPUTexture>, "color">,
        camera: FrameCamera
    ): void {
        c.setRenderSize(this._renderWidth, this._renderHeight);
        c.setDisplaySize(this._displayWidth, this._displayHeight);

        // The public getters are the single source, so what an app reads and
        // what the shaders reconcile against cannot disagree.
        const jitter = this.jitter;
        const previous = this.jitterPrevious;
        c.setJitter(jitter.x, jitter.y, previous.x, previous.y);

        // NDC delta -> UV delta: u = 0.5 + ndc.x/2, v = 0.5 - ndc.y/2.
        c.setMotionScale(this._motionScale[0], this._motionScale[1]);
        c.setDepthNearFar(camera.near, camera.far);
        c.setSharpness(Math.min(1, Math.max(0, this._effectiveSettings.sharpness)));
        c.setMaxAccumulation(Math.max(1, this._effectiveSettings.maxAccumulation));
        // Motion validity clamp (UE TSR WeightClampingPixelSpeed); the
        // [0, 1] amplitude clamp and the finite inverse live in the shared
        // CPU reference the tests exercise.
        const clampUniforms = historyWeightClampUniforms(
            this._effectiveSettings.historyWeightAmplitude,
            this._effectiveSettings.historyWeightPixelSpeed
        );
        c.setHistoryWeightClamp(clampUniforms.amplitude, clampUniforms.invPixelSpeed);
        c.setGhostParams(inputs.ghostMix ?? 0, inputs.ghostFadeDistance ?? 5);
        c.setExposure(this._effectiveSettings.exposure);
        c.setDeltaTime(inputs.deltaTime ?? 1 / 60);
        c.setFrameIndex(this._frameIndex);
        c.setDebugMode(this._effectiveSettings.debugView);

        // The input-space flag only matters to the final output pass (blit
        // or RCAS) — earlier passes ignore it, so it is staged once here.
        let flags = this._baseFlags(camera);
        if (inputs.reset) {
            this._pendingReset = true;
            flags |= FLAG_RESET;
        }
        if (isPerspective(camera)) flags |= FLAG_PERSPECTIVE;
        if (this._path === "temporal") flags |= FLAG_INPUT_REINHARD;
        if (this._effectiveSettings.lockThinFeatures) flags |= FLAG_LOCKS;
        if (this._effectiveSettings.autoExposure) flags |= FLAG_AUTO_EXPOSURE;
        // A priming frame runs the detector to seed it, and accumulate does
        // not consult it (a frozen bench detector without the prime bit would
        // otherwise age history off its stale luma history).
        if (this._shadingPrime) flags |= FLAG_SHADING_PRIME;
        else if (this._effectiveSettings.detectShadingChanges) flags |= FLAG_SHADING_CHANGE;
        if (inputs.reactive || inputs.reactiveOpaqueColor) flags |= FLAG_REACTIVE;
        if (inputs.exposureTexture) flags |= FLAG_EXTERNAL_EXPOSURE;
        if (this._effectiveSettings.rcasDenoise) flags |= FLAG_RCAS_DENOISE;
        c.setFlags(flags);
        c.upload();
    }

    //* Texture Allocation

    private _createTexture(
        label: string,
        w: number,
        h: number,
        format: GPUTextureFormat,
        extraUsage = 0
    ): GPUTexture {
        return this._device.createTexture({
            label: `upscale-${label}`,
            size: { width: w, height: h },
            format,
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | extraUsage
        });
    }

    // Allocates a published texture through the engine's allocator: the
    // handle is what consumers sample, the raw GPUTexture is what our passes
    // bind — one allocation.
    private _createSharedTexture(
        label: string,
        w: number,
        h: number,
        format: CoreTextureFormat
    ): CoreTexture<THandle> {
        return this._allocate({ label: `upscale-${label}`, width: w, height: h, format });
    }

    private _allocateTextures(): void {
        this._destroyTextures();
        // Allocation capacity, not the current render size: dynamic resolution
        // moves the input between frames and must not reallocate (see
        // `setRenderSize`). Every render-sized texture below is written/read
        // within `C.renderSize`, so the unused margin is inert.
        const rw = this._capacityWidth;
        const rh = this._capacityHeight;
        const dw = this._displayWidth;
        const dh = this._displayHeight;
        const guidesOnly = this._path === "guides";

        if (!guidesOnly) {
            // Allocated like the guides so the caller samples it as an
            // ordinary engine texture.
            this._output = this._createSharedTexture("output", dw, dh, "rgba16float");
            this._outputGPU = this._output.gpu;

            // Exposure is a 1×1 value read by every output path (blit/rcas), so
            // it is allocated for all upscaling paths even though only the
            // temporal path computes it — the others bind [0] unused.
            const exposure0 = this._createSharedTexture("exposure-0", 1, 1, "rgba16float");
            const exposure1 = this._createSharedTexture("exposure-1", 1, 1, "rgba16float");
            this._guideTex.exposure = [exposure0, exposure1];
            this._exposure = [exposure0.gpu, exposure1.gpu];
        }
        // Sampled-only (no storage) so a non-storage format is fine; zero-init
        // gives a "nothing reactive" / "no reset" default when the caller
        // passes no mask or reset signal. Every path allocates it: the guides
        // path's depth clip binds it for an absent reset signal.
        this._reactiveDummy = this._device.createTexture({
            label: "upscale-reactive-dummy",
            size: { width: 1, height: 1 },
            format: "r8unorm",
            usage: GPUTextureUsage.TEXTURE_BINDING
        });
        this._seeThroughDummy = this._device.createTexture({
            label: "upscale-see-through-dummy",
            size: { width: 1, height: 1 },
            format: "depth32float",
            usage: GPUTextureUsage.TEXTURE_BINDING
        });
        this._ghostColorDummy = this._device.createTexture({
            label: "upscale-ghost-color-dummy",
            size: { width: 1, height: 1 },
            format: "rgba16float",
            usage: GPUTextureUsage.TEXTURE_BINDING
        });

        if (this._path === "spatial") {
            this._easuOutput = this._createTexture("easu-output", dw, dh, "rgba16float");
        }

        //* Geometry guide set — the temporal front-end, also the whole of the
        //* guides path.
        if (this._path === "temporal" || guidesOnly) {
            const depth0 = this._createSharedTexture("dilated-depth-0", rw, rh, "r32float");
            const depth1 = this._createSharedTexture("dilated-depth-1", rw, rh, "r32float");
            this._guideTex.dilatedDepth = [depth0, depth1];
            this._dilatedDepth = [depth0.gpu, depth1.gpu];
            const motion = this._createSharedTexture("dilated-motion", rw, rh, "rgba16float");
            this._guideTex.dilatedMotion = motion;
            this._dilatedMotion = motion.gpu;
            const masks = this._createSharedTexture("masks", rw, rh, "rgba8unorm");
            this._guideTex.masks = masks;
            this._masks = masks.gpu;
            // Both start empty (+inf bits); afterwards each frame's depth
            // clip empties the buffer the next frame scatters into.
            if (!this._crossFrameReconstruct) {
                const createEmpty = (index: number): GPUBuffer => {
                    const buffer = this._device.createBuffer({
                        label: `upscale-reconstructed-depth-${index}`,
                        size: rw * rh * 4,
                        usage: GPUBufferUsage.STORAGE,
                        mappedAtCreation: true
                    });
                    new Uint32Array(buffer.getMappedRange()).fill(0x7f800000);
                    buffer.unmap();
                    return buffer;
                };
                this._reconstructedDepth = [createEmpty(0), createEmpty(1)];
            }
            this._latestDepthWrite = this._depthIndex;
        }

        if (this._path === "temporal") {
            const history0 = this._createSharedTexture("history-0", dw, dh, "rgba16float");
            const history1 = this._createSharedTexture("history-1", dw, dh, "rgba16float");
            this._guideTex.history = [history0, history1];
            this._history = [history0.gpu, history1.gpu];
            const locks0 = this._createSharedTexture("locks-0", dw, dh, "rgba16float");
            const locks1 = this._createSharedTexture("locks-1", dw, dh, "rgba16float");
            this._guideTex.locks = [locks0, locks1];
            this._locks = [locks0.gpu, locks1.gpu];
            const reactiveGen = this._createSharedTexture("reactive-gen", rw, rh, "rgba8unorm");
            this._guideTex.reactiveGenerated = reactiveGen;
            this._reactiveGenerated = reactiveGen.gpu;
            this._latestHistoryWrite = this._historyIndex;
            //* Shading-change detector state (shadingChange.ts)
            this._shadingLumaHistory = [
                this._createTexture("shading-luma-0", rw, rh, "r32float"),
                this._createTexture("shading-luma-1", rw, rh, "r32float")
            ];
            const shadingSignal = this._createSharedTexture(
                "shading-signal",
                Math.max(1, Math.ceil(rw / 2)),
                Math.max(1, Math.ceil(rh / 2)),
                "r32float"
            );
            this._guideTex.shadingSignal = shadingSignal;
            this._shadingSignal = shadingSignal.gpu;
            // Block memory: the 4×4 blocks' rows, then the 8×8 blocks' rows;
            // 8 f16 means per rgba32uint texel. Allocated zeroed, which the
            // shader treats as empty (configure() also resets history, which
            // restarts every block on the first frame anyway).
            const memoryWidth = Math.max(1, Math.ceil(rw / 4));
            const memoryHeight = Math.max(1, Math.ceil(rh / 4) + Math.ceil(rh / 8));
            this._shadingBlockMemory = [
                // COPY_DST: zeroed by queue.writeTexture when it goes stale.
                this._createTexture(
                    "shading-memory-0",
                    memoryWidth,
                    memoryHeight,
                    "rgba32uint",
                    GPUTextureUsage.COPY_DST
                ),
                this._createTexture(
                    "shading-memory-1",
                    memoryWidth,
                    memoryHeight,
                    "rgba32uint",
                    GPUTextureUsage.COPY_DST
                )
            ];
            this._shadingMemoryStale = false;
        }

        this._guides = this._path === "temporal" || guidesOnly ? this._buildGuides() : null;
    }

    // The bundle resolves through getters so ping-ponged products always point
    // at the most recently written half — consumers re-read per frame.
    private _buildGuides(): TemporalGuides<THandle> {
        // Object-literal getters rebind `this` to the bundle — the alias is the
        // idiomatic way to reach the upscaler's live state from them.
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const upscaler = this;
        return {
            get dilatedMotion() {
                return upscaler._guideTex.dilatedMotion!.handle;
            },
            get dilatedDepth() {
                return upscaler._guideTex.dilatedDepth![upscaler._latestDepthWrite].handle;
            },
            get previousDepth() {
                return upscaler._guideTex.dilatedDepth![1 - upscaler._latestDepthWrite].handle;
            },
            get disocclusion() {
                return upscaler._guideTex.masks!.handle;
            },
            get reactive() {
                return upscaler._guideTex.reactiveGenerated?.handle ?? null;
            },
            get shadingChange() {
                return upscaler._guideTex.shadingSignal?.handle ?? null;
            },
            get exposure() {
                return upscaler._guideTex.exposure?.[upscaler._latestHistoryWrite].handle ?? null;
            },
            get lockStatus() {
                return upscaler._guideTex.locks?.[upscaler._latestHistoryWrite].handle ?? null;
            },
            get history() {
                return upscaler._guideTex.history?.[upscaler._latestHistoryWrite].handle ?? null;
            }
        };
    }

    private _destroyTextures(): void {
        this._output?.destroy();
        this._output = null;
        this._outputGPU = null;
        this._easuOutput?.destroy();
        this._easuOutput = null;
        // Published (allocator-owned) textures: their destroy() releases the
        // backing GPUTexture — never also .destroy() the raw handles.
        const guideTex = this._guideTex;
        guideTex.dilatedMotion?.destroy();
        guideTex.masks?.destroy();
        guideTex.reactiveGenerated?.destroy();
        guideTex.shadingSignal?.destroy();
        guideTex.dilatedDepth?.forEach(t => t.destroy());
        guideTex.exposure?.forEach(t => t.destroy());
        guideTex.locks?.forEach(t => t.destroy());
        guideTex.history?.forEach(t => t.destroy());
        this._guideTex = {
            dilatedMotion: null,
            dilatedDepth: null,
            masks: null,
            reactiveGenerated: null,
            shadingSignal: null,
            exposure: null,
            locks: null,
            history: null
        };
        this._guides = null;
        this._guidesPending = false;
        this._history = null;
        this._locks = null;
        this._dilatedDepth = null;
        this._reconstructedDepth?.forEach(buffer => buffer.destroy());
        this._reconstructedDepth = null;
        this._dilatedMotion = null;
        this._masks = null;
        this._exposure = null;
        this._reactiveGenerated = null;
        this._shadingSignal = null;
        this._reactiveDummy?.destroy();
        this._reactiveDummy = null;
        this._seeThroughDummy?.destroy();
        this._seeThroughDummy = null;
        this._ghostColorDummy?.destroy();
        this._ghostColorDummy = null;
        if (this._shadingLumaHistory) {
            this._shadingLumaHistory.forEach(texture => texture.destroy());
            this._shadingLumaHistory = null;
        }
        if (this._shadingBlockMemory) {
            this._shadingBlockMemory.forEach(texture => texture.destroy());
            this._shadingBlockMemory = null;
        }
    }
}
