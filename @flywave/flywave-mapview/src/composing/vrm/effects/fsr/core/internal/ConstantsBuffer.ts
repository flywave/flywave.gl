/* Copyright (C) 2025 flywave.gl contributors */
/* Based on @pmndrs/upscaler and @pmndrs/motion-vectors v0.6.0 (MIT, (c) Dennis Smolek / Poimandres), itself including AMD FidelityFX Super Resolution code (MIT, (c) Advanced Micro Devices). Vendored source: https://github.com/pmndrs/upscaler */
/**
 * CPU-side writer for the `FsrConstants` uniform block.
 *
 * The layout here must match `WGSL_CONSTANTS` in `shaders/common.ts` —
 * offsets are documented there. Every pass binds one 256-byte buffer at
 * `@group(0) @binding(0)`. The core keeps one instance per frame stage (early
 * guides, late upscale), each written once per frame, so both stages of a
 * split frame can sit in one command encoder.
 */
export class ConstantsBuffer {
    /** Uniform block size. 96 bytes of payload, padded to a round 256. */
    static readonly SIZE = 256;

    readonly buffer: GPUBuffer;

    private readonly _data = new ArrayBuffer(ConstantsBuffer.SIZE);
    private readonly _f32 = new Float32Array(this._data);
    private readonly _u32 = new Uint32Array(this._data);
    private readonly _device: GPUDevice;

    /**
     * @param device - The device the buffer lives on
     * @param label - GPU debug label (also what tells the stage buffers apart)
     */
    constructor(device: GPUDevice, label = "upscale-constants") {
        this._device = device;
        // Fixed 32×32 metering. A uniform loop bound keeps Windows shader compiles small.
        this._u32[23] = 32;
        this.buffer = device.createBuffer({
            label,
            size: ConstantsBuffer.SIZE,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        });
    }

    //* Field Setters (f32 indices match WGSL byte offsets / 4)

    setRenderSize(w: number, h: number): void {
        this._f32[0] = w;
        this._f32[1] = h;
        this._f32[4] = 1 / w;
        this._f32[5] = 1 / h;
    }

    setDisplaySize(w: number, h: number): void {
        this._f32[2] = w;
        this._f32[3] = h;
        this._f32[6] = 1 / w;
        this._f32[7] = 1 / h;
    }

    setJitter(x: number, y: number, prevX: number, prevY: number): void {
        this._f32[8] = x;
        this._f32[9] = y;
        this._f32[10] = prevX;
        this._f32[11] = prevY;
    }

    setMotionScale(x: number, y: number): void {
        this._f32[12] = x;
        this._f32[13] = y;
    }

    setDepthNearFar(near: number, far: number): void {
        this._f32[14] = near;
        this._f32[15] = far;
    }

    setSharpness(value: number): void {
        this._f32[16] = value;
    }

    setMaxAccumulation(value: number): void {
        this._f32[17] = value;
    }

    setExposure(value: number): void {
        this._f32[18] = value;
    }

    setDeltaTime(value: number): void {
        this._f32[19] = value;
    }

    setFlags(flags: number): void {
        this._u32[20] = flags;
    }

    setFrameIndex(value: number): void {
        this._u32[21] = value;
    }

    setDebugMode(value: number): void {
        this._u32[22] = value;
    }

    /**
     * Motion validity clamp (UE TSR's `r.TSR.Velocity.WeightClamping*`): the
     * history's blend weight is capped at
     * `1 - amplitude * clamp(pixelVelocity * invPixelSpeed, 0, 1)` under
     * motion, so a reprojected history cannot be averaged into a low-pass.
     * `amplitude = 0` disables the term entirely; `invPixelSpeed` is the CPU
     * side's `1 / pixelSpeed` (a large finite value when pixelSpeed ~ 0, so
     * `velocity * inv` stays finite).
     */
    setHistoryWeightClamp(amplitude: number, invPixelSpeed: number): void {
        this._f32[24] = amplitude;
        this._f32[25] = invPixelSpeed;
    }

    /** Translucent-input layer parameters (UE TSR separate translucency). */
    setGhostParams(mix: number, fadeDistance: number): void {
        this._f32[26] = mix;
        this._f32[27] = fadeDistance;
    }

    /** Uploads the staged values to the GPU. Call once per frame before dispatch. */
    upload(): void {
        this._device.queue.writeBuffer(this.buffer, 0, this._data);
    }

    dispose(): void {
        this.buffer.destroy();
    }
}
