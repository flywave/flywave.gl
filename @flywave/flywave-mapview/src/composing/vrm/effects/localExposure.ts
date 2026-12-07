// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */
// (TSL node types are intentionally loose — same convention as ssr.ts.)

import { TempNode } from "@flywave/flywave-atmosphere";
import {
    abs,
    atomicAdd,
    atomicLoad,
    atomicStore,
    clamp,
    dot,
    exp2,
    float,
    floor,
    Fn,
    fract,
    If,
    localId,
    log2,
    Loop,
    max,
    min,
    mix,
    screenUV,
    select,
    smoothstep,
    texture,
    texture3D,
    textureStore,
    uint,
    uniform,
    uniformArray,
    uv,
    uvec3,
    varying,
    vec2,
    vec3,
    vec4,
    workgroupArray,
    workgroupBarrier,
    workgroupId
} from "three/tsl";
import type { TextureNode, Node, Camera } from "three/webgpu";
import {
    HalfFloatType,
    LinearFilter,
    MirroredRepeatWrapping,
    NoColorSpace,
    NodeMaterial,
    NodeUpdateType,
    QuadMesh,
    RedFormat,
    RendererUtils,
    RenderTarget,
    Storage3DTexture,
    Vector2,
    Vector3
} from "three/webgpu";

/**
 * Local Exposure — a port of UE 5.8.4's bilateral-grid local exposure
 * (Lens → Local Exposure, `ELocalExposureMethod::Bilateral`, the default).
 *
 * Reference (Engine/… unless noted):
 *   - `Shaders/Private/PostProcessHistogram.usf` — `MainCS` with
 *     `BILATERAL_GRID=1`: builds the log-luminance histogram grid.
 *   - `Source/Runtime/Renderer/Private/PostProcess/PostProcessHistogram.cpp`
 *     — `AddLocalExposurePass` (grid dispatch / UV scale) and
 *     `FHistogramCS` (8×8 threads, 8×8 loop, per-thread 32-bucket histograms).
 *   - `Source/Runtime/Renderer/Private/PostProcess/PostProcessLocalExposure.cpp`
 *     — `AddLocalExposureBlurredLogLuminancePass` (R16F log luminance +
 *     `AddGaussianBlurPass`), `GetLocalExposureParameters`.
 *   - `Shaders/Private/PostProcessHistogramCommon.ush` — luminance, histogram
 *     position, `CalculateBaseLogLuminance`, `CalculateLogLocalExposure`.
 *   - `Shaders/Private/PostProcessLocalExposure.usf` — `SetupLogLuminanceCS`
 *     and `ApplyLocalExposureCS`.
 *   - `Shaders/Private/PostProcessTonemap.usf:411-423` — the default path:
 *     local exposure is evaluated inline in the tonemapper from the same
 *     grid + blurred luminance and multiplies `SceneColor` inside the final
 *     `OneOverPreExposure * GlobalExposure * VignetteMask * LocalExposure`.
 *   - `Shaders/Private/PostProcessWeightedSampleSum.cpp:189-205` —
 *     `GetBlurRadius` and `Compute1DGaussianFilterKernel` (the exact kernel).
 *
 * Pipeline per frame (all at half resolution like UE's local-exposure scene
 * color, then applied inline at full resolution):
 *   1. Grid — a compute pass mirroring `PostProcessHistogram.usf`
 *      `BILATERAL_GRID`: 8×8 threads, each thread accumulates its own
 *      32-bucket histogram from a 2×2 gather block over a 64×64 texel tile
 *      (InterlockedAdd on a packed (weight, logLum·weight) uint), then the
 *      workgroup reduces the 64 per-thread histograms into one
 *      (ΣlogLuminance, Σweight) cell. The grid is 32 slices deep
 *      (`BILATERAL_GRID_DEPTH`).
 *   2. Log luminance — `SetupLogLuminanceCS`: `log2(max(dot(color, weights),
 *      LuminanceMin))` into an R16F target.
 *   3. Gaussian blur — the two-pass `AddGaussianBlurPass` with UE's own
 *      kernel (`exp(-16.7·(dx/σ)²)`, bilinear-pair packing, normalized), the
 *      fast path that halves the horizontal output when the radius ≥ 7.
 *   4. Apply — `CalculateBaseLogLuminance` (trilinear grid tap, blended with
 *      the blurred luminance) + `CalculateLogLocalExposure` (base/detail
 *      split, highlight/shadow contrast and threshold curves), multiplied
 *      into the scene color.
 *
 * Engine adaptations (the algorithm and every constant are UE's):
 *   - The chain color at this point is an expression, not a texture, so it is
 *     first materialized into a full-res RGBA16F target — one copy pass.
 *   - UE builds the grid from its half-resolution scene color. Here the same
 *     half-res geometry samples the full-res target at the half-res texel
 *     centers, which a bilinear tap turns into a 2×2 box downsample.
 *   - The grid is stored as an RGBA16F 3D storage texture (WebGPU has no
 *     RG32F storage sampler guarantee): the compute reads float32 sums, the
 *     texture holds them at half precision (~0.1% of a full cell).
 *   - `OneOverPreExposure` is 1: this engine's scene color is already
 *     pre-exposure (the tone mapper multiplies the exposure).
 *   - UE applies the factor to SceneColor only, bloom bypasses it in the
 *     tonemap. The engine chain is a single color stream, so the factor
 *     applies to whatever color the chain holds at the insertion point.
 *   - WebGL has no compute; the effect is WebGPU-only (guarded by the caller).
 */

/** `BILATERAL_GRID_DEPTH` (PostProcessHistogramCommon.ush:251). */
const BILATERAL_GRID_DEPTH = 32;
/** FHistogramCS ThreadGroupSize when bBilateralGrid (PostProcessHistogram.cpp:95-98). */
const THREADGROUP_SIZE = 8;
/** FHistogramCS LoopCountX/Y (PostProcessHistogram.cpp:27-28). */
const LOOP_COUNT = 8;
/** One workgroup consumes a 64×64 texel tile of the (half-res) scene color. */
const TILE_SIZE = THREADGROUP_SIZE * LOOP_COUNT;
/**
 * The per-thread walk steps by `THREADGROUP_SIZE * NumPixelsPerIter` (16)
 * across the 64-texel tile — 4 blocks per axis, not 8 (PostProcessHistogram.usf
 * `for (y = 0; y < THREADGROUP_SIZEY * LOOP_SIZEY; y += THREADGROUP_SIZEY * 2)`).
 */
const BLOCK_STEP = THREADGROUP_SIZE * 2;
const BLOCKS_PER_TILE = TILE_SIZE / BLOCK_STEP;
/** MAX_FILTER_COMPILE_TIME_SAMPLES on SM5 (PostProcessWeightedSampleSum.cpp:13). */
const MAX_FILTER_SAMPLES = 32;
/** r.FastBlurThreshold default (PostProcessWeightedSampleSum.cpp:49-57). */
const FAST_BLUR_THRESHOLD = 7;
/** PackTwoFloatToUINT32 scale (PostProcessHistogram.usf:37). */
const PACK_SCALE = 512;
/** DELTA, the kernel-radius floor in Compute1DGaussianFilterKernel. */
const KERNEL_EPSILON = 1e-5;

const sizeScratch = new Vector2();

/** Top-left-origin [0,1]² coordinate of the fullscreen quad (see ssr.ts). */
const quadUV = /*@__PURE__*/ varying(uv());

/**
 * `Compute1DGaussianFilterKernel` (PostProcessWeightedSampleSum.cpp:149-188)
 * with `CrossCenterWeight = 0`, `r.Filter.SizeScale = 1` and
 * `r.Filter.LoopMode = 0`: a bilinear-pair packed 1-D Gaussian kernel of at
 * most 32 samples, normalized to unit weight.
 */
function compute1DGaussianFilterKernel(
    viewWidth: number,
    kernelSizePercent: number
): { count: number; offsets: number[]; weights: number[]; fastBlur: boolean } {
    // GetBlurRadius (:189-196)
    const blurRadius = viewWidth * kernelSizePercent * 0.01 * 0.5;
    const sampleCountMax = MAX_FILTER_SAMPLES;
    const clampedKernelRadius = Math.min(
        Math.max(blurRadius, KERNEL_EPSILON),
        sampleCountMax - 1
    );
    const integerKernelRadius = Math.min(
        Math.ceil(Math.min(Math.max(blurRadius, KERNEL_EPSILON), sampleCountMax - 1)),
        sampleCountMax - 1
    );

    // NormalDistributionUnscaled (:85-113): exp(-16.7·(dx/σ)²).
    const weightAt = (x: number): number =>
        Math.exp(-16.7 * Math.pow(Math.abs(x) / clampedKernelRadius, 2));

    const offsets: number[] = [];
    const weights: number[] = [];
    let weightSum = 0;
    for (let i = -integerKernelRadius; i <= integerKernelRadius; i += 2) {
        const w0 = weightAt(i);
        // The very last tap sits on the pixel center (no bilinear pairing).
        const w1 = i !== integerKernelRadius ? weightAt(i + 1) : 0;
        const total = w0 + w1;
        offsets.push(i + w1 / total);
        weights.push(total);
        weightSum += total;
    }
    for (let i = 0; i < weights.length; i++) weights[i] /= weightSum;

    return {
        count: weights.length,
        offsets,
        weights,
        fastBlur: blurRadius >= FAST_BLUR_THRESHOLD
    };
}

export class LocalExposureNode extends TempNode {
    static override get type(): string {
        return "LocalExposureNode";
    }

    /** Pre-tonemap color at the insertion point (expression until copied). */
    colorNode: TextureNode;
    camera?: Camera;

    // ---- FLocalExposureParameters (PostProcessLocalExposure.h:9-20) ----
    readonly uHighlightContrastScale = uniform(1);
    readonly uShadowContrastScale = uniform(1);
    readonly uDetailStrength = uniform(1);
    readonly uBlurredLuminanceBlend = uniform(0.6);
    readonly uMiddleGreyExposureCompensation = uniform(1);
    readonly uHighlightThreshold = uniform(0);
    readonly uShadowThreshold = uniform(0);
    readonly uHighlightThresholdStrength = uniform(1);
    readonly uShadowThresholdStrength = uniform(1);

    // ---- FEyeAdaptationParameters (the histogram domain and luminance) ----
    readonly uHistogramScale = uniform(1 / 12);
    readonly uHistogramBias = uniform(8 / 12);
    readonly uLuminanceMin = uniform(Math.pow(2, -8));
    /** EyeAdaptation_LuminanceWeights: default uniform (1/3, 1/3, 1/3). */
    readonly uLuminanceWeights = uniform(new Vector3(1 / 3, 1 / 3, 1 / 3));

    /** GlobalExposure (EyeAdaptationData.x) — the tone mapper's exposure. */
    readonly uGlobalExposure = uniform(1);
    /** EyeAdaptationData.y — the middle-grey exposure compensation. */
    readonly uEyeAdaptationDataY = uniform(1);

    /** BilateralGridUVScale (PostProcessHistogram.cpp:475-482). */
    readonly uGridUVScale = uniform(new Vector2(1, 1));
    /** 1 / half-resolution viewport extent (Gaussian UV offsets). */
    readonly uInvFilterExtent = uniform(new Vector2(1, 1));
    /** The half-resolution viewport extent (grid kernel bounds). */
    readonly uHalfViewSize = uniform(new Vector2(1, 1));

    /** Normalized 1-D Gaussian kernel, at most 32 bilinear-pair taps. */
    readonly uKernelOffset = uniformArray(new Array(MAX_FILTER_SAMPLES).fill(0), "float");
    readonly uKernelWeight = uniformArray(new Array(MAX_FILTER_SAMPLES).fill(0), "float");

    /** Full-res copy of the chain color (the passes' one texture input). */
    private readonly inputRT = new RenderTarget(1, 1, {
        depthBuffer: false,
        type: HalfFloatType
    });
    /** Half-res log2 luminance, R16F, mirror-sampled like UE's blur. */
    private readonly lumRT = this.createFilterTarget("LogLuminance");
    /** Horizontal blur output; halved in x on the fast path. */
    private readonly blurHRT = this.createFilterTarget("BlurH");
    /** Vertical blur output, the final blurred luminance. */
    private readonly blurVRT = this.createFilterTarget("BlurV");

    private readonly gridTexture = new Storage3DTexture(1, 1, 1);

    private readonly inputMaterial = new NodeMaterial();
    private readonly lumMaterial = new NodeMaterial();
    private readonly blurHMaterial = new NodeMaterial();
    private readonly blurVMaterial = new NodeMaterial();

    private readonly mesh = new QuadMesh();
    private rendererState?: RendererUtils.RendererState;
    private gridKernel?: any;
    private gridGroups = new Vector2(1, 1);
    private kernelSizePercent = 50;
    private fastBlur = false;

    constructor(colorNode: TextureNode, camera?: Camera) {
        super("vec4");
        this.updateBeforeType = NodeUpdateType.FRAME;
        this.colorNode = colorNode;
        this.camera = camera;
        this.inputRT.texture.name = "LocalExposure [Input]";
        this.gridTexture.name = "LocalExposure [Grid]";
        this.gridTexture.type = HalfFloatType;
        this.gridTexture.colorSpace = NoColorSpace;
        this.gridTexture.generateMipmaps = false;
        this.inputMaterial.name = "LocalExposure [Copy]";
        this.lumMaterial.name = "LocalExposure [LogLuminance]";
        this.blurHMaterial.name = "LocalExposure [BlurH]";
        this.blurVMaterial.name = "LocalExposure [BlurV]";
        this.mesh.name = "LocalExposure";
    }

    /** A blurred-luminance intermediary: R16F, bilinear, mirrored edges. */
    private createFilterTarget(name: string): RenderTarget {
        const rt = new RenderTarget(1, 1, {
            depthBuffer: false,
            type: HalfFloatType,
            format: RedFormat,
            magFilter: LinearFilter,
            minFilter: LinearFilter,
            wrapS: MirroredRepeatWrapping,
            wrapT: MirroredRepeatWrapping
        });
        rt.texture.name = `LocalExposure [${name}]`;
        return rt;
    }

    /**
     * Post-process settings → uniforms. All live: a config edit never rebuilds
     * the graph (only `enabled` does, in the caller).
     */
    setConfig(config: {
        highlightContrastScale: number;
        shadowContrastScale: number;
        detailStrength: number;
        blurredLuminanceBlend: number;
        blurredLuminanceKernelSizePercent: number;
        middleGreyBias: number;
        highlightThreshold: number;
        shadowThreshold: number;
        highlightThresholdStrength: number;
        shadowThresholdStrength: number;
    }): void {
        this.uHighlightContrastScale.value = Number(config.highlightContrastScale);
        this.uShadowContrastScale.value = Number(config.shadowContrastScale);
        this.uDetailStrength.value = Number(config.detailStrength);
        this.uBlurredLuminanceBlend.value = Number(config.blurredLuminanceBlend);
        this.uMiddleGreyExposureCompensation.value = Math.pow(
            2,
            Number(config.middleGreyBias)
        );
        this.uHighlightThreshold.value = Number(config.highlightThreshold);
        this.uShadowThreshold.value = Number(config.shadowThreshold);
        this.uHighlightThresholdStrength.value = Number(config.highlightThresholdStrength);
        this.uShadowThresholdStrength.value = Number(config.shadowThresholdStrength);

        const kernelSize = Number(config.blurredLuminanceKernelSizePercent);
        if (kernelSize !== this.kernelSizePercent) {
            this.kernelSizePercent = kernelSize;
            this.updateKernel();
        }
    }

    /**
     * Eye adaptation inputs (FEyeAdaptationParameters): the histogram
     * log-luminance range and the current global exposure / middle grey
     * compensation. Called every frame by the ViewRenderManager.
     */
    setHistogram(logMin: number, logMax: number): void {
        const scale = 1 / (logMax - logMin);
        this.uHistogramScale.value = scale;
        this.uHistogramBias.value = -logMin * scale;
        // LuminanceMin = exp2(HistogramLogMin) for the histogram method
        // (PostProcessEyeAdaptation.cpp GetEyeAdaptationScalarParameters).
        this.uLuminanceMin.value = Math.pow(2, logMin);
    }

    setExposure(globalExposure: number, middleGreyExposure: number): void {
        this.uGlobalExposure.value = globalExposure;
        this.uEyeAdaptationDataY.value = middleGreyExposure;
    }

    private updateKernel(): void {
        const halfWidth = this.lumRT.width;
        const kernel = compute1DGaussianFilterKernel(halfWidth, this.kernelSizePercent);
        this.fastBlur = kernel.fastBlur;
        for (let i = 0; i < MAX_FILTER_SAMPLES; i++) {
            const inside = i < kernel.count;
            this.uKernelOffset.array[i] = inside ? kernel.offsets[i] : 0;
            this.uKernelWeight.array[i] = inside ? kernel.weights[i] : 0;
        }
    }

    private setSize(width: number, height: number): void {
        if (this.inputRT.width !== width || this.inputRT.height !== height) {
            this.inputRT.setSize(width, height);
        }

        // UE's local-exposure scene color is half the view resolution.
        const halfWidth = Math.max(1, Math.floor(width / 2));
        const halfHeight = Math.max(1, Math.floor(height / 2));
        if (this.lumRT.width !== halfWidth || this.lumRT.height !== halfHeight) {
            this.lumRT.setSize(halfWidth, halfHeight);
            this.blurVRT.setSize(halfWidth, halfHeight);
            // The fast blur downsamples the horizontal pass by two.
            this.blurHRT.setSize(
                this.fastBlur ? Math.max(1, Math.ceil(halfWidth / 2)) : halfWidth,
                halfHeight
            );
            this.uHalfViewSize.value.set(halfWidth, halfHeight);
            this.uInvFilterExtent.value.set(1 / halfWidth, 1 / halfHeight);
            this.updateKernel();
        }
        if (this.fastBlur) {
            const fastWidth = Math.max(1, Math.ceil(halfWidth / 2));
            if (this.blurHRT.width !== fastWidth || this.blurHRT.height !== halfHeight) {
                this.blurHRT.setSize(fastWidth, halfHeight);
            }
        }

        // Grid cell counts (FHistogramCS::GetThreadGroupCount) and the
        // viewport→grid UV scale (GetLocalExposureBilateralGridUVScale).
        const gridX = Math.max(1, Math.ceil(halfWidth / TILE_SIZE));
        const gridY = Math.max(1, Math.ceil(halfHeight / TILE_SIZE));
        if (this.gridGroups.x !== gridX || this.gridGroups.y !== gridY) {
            this.gridGroups.set(gridX, gridY);
            this.gridTexture.dispose();
            this.gridTexture.image.width = gridX;
            this.gridTexture.image.height = gridY;
            this.gridTexture.image.depth = BILATERAL_GRID_DEPTH;
        }
        this.uGridUVScale.value.set(
            (halfWidth / TILE_SIZE) / gridX,
            (halfHeight / TILE_SIZE) / gridY
        );
    }

    /**
     * The grid pass — `MainCS` with `BILATERAL_GRID=1`
     * (PostProcessHistogram.usf:65-...): per-thread 32-bucket histograms in
     * workgroup memory, packed `(weight, logLuminanceHistogram·weight)` pairs
     * accumulated with integer adds, then the 64 histograms of the group
     * reduced and written as `(ΣlogLuminance, Σweight)`.
     */
    private buildGridKernel(): any {
        const histogramScale = this.uHistogramScale;
        const histogramBias = this.uHistogramBias;
        const luminanceMin = this.uLuminanceMin;
        const halfViewSize = this.uHalfViewSize;
        const invFilterExtent = this.uInvFilterExtent;
        const inputTexture = this.inputRT.texture;
        const gridTexture = this.gridTexture;
        const luminanceWeights = vec3(this.uLuminanceWeights);

        const FLAT_THREADS = THREADGROUP_SIZE * THREADGROUP_SIZE;
        const hist = workgroupArray("uint", BILATERAL_GRID_DEPTH * FLAT_THREADS).toAtomic();

        const packTwo = (a: Node<"float">, b: Node<"float">): Node<"uint"> => {
            const ua = uint(a.mul(PACK_SCALE)).bitAnd(uint(0xffff));
            const ub = uint(b.mul(PACK_SCALE)).bitAnd(uint(0xffff));
            return ua.shiftLeft(uint(16)).bitOr(ub);
        };

        return Fn(() => {
            const group = workgroupId.xy.toVar();
            const tid = localId.xy.toVar();
            // SV_GroupIndex layout: y-major 8×8.
            const threadIndex = tid.y.mul(THREADGROUP_SIZE).add(tid.x).toVar();

            Loop(BILATERAL_GRID_DEPTH, ({ i }) => {
                atomicStore(
                    hist.element(uint(i).mul(FLAT_THREADS).add(uint(threadIndex))),
                    uint(0)
                );
            });
            workgroupBarrier();

            // LeftTop = Input_ViewportMin + GroupId * TileSize (viewport min 0).
            const leftTop = vec2(float(group.x), float(group.y)).mul(TILE_SIZE).toVar();
            const viewportMax = halfViewSize.toVar();
            const maxTexel = viewportMax.sub(1).toVar();

            const accumulate = (texelPos: Node<"vec2">): void => {
                // 4 texels of the gather block: TexelPos + (0|1, 0|1), sampled
                // at their centers (a half-res center maps to a 2×2 box in the
                // full-res target through the bilinear tap).
                for (let sy = 0; sy < 2; sy++) {
                    for (let sx = 0; sx < 2; sx++) {
                        const uvAt = texelPos
                            .add(vec2(sx + 0.5, sy + 0.5))
                            .mul(invFilterExtent);
                        const color = texture(inputTexture, uvAt).rgb;
                        const luminance = max(
                            dot(color, luminanceWeights),
                            luminanceMin
                        ).toVar();
                        const logLuminance = log2(luminance).toVar();
                        const logLuminanceHist = logLuminance
                            .mul(histogramScale)
                            .add(histogramBias)
                            .toVar();

                        // Bucket blend (PostProcessHistogram.usf:146-171).
                        const fBucket = clamp(logLuminanceHist, 0, 1).mul(
                            BILATERAL_GRID_DEPTH - 1
                        );
                        const bucket0 = min(uint(floor(fBucket)), uint(BILATERAL_GRID_DEPTH - 1));
                        const bucket1 = min(bucket0.add(uint(1)), uint(BILATERAL_GRID_DEPTH - 1));
                        const weight1 = fract(fBucket);
                        const weight0 = float(1).sub(weight1);

                        atomicAdd(
                            hist.element(bucket0.mul(FLAT_THREADS).add(uint(threadIndex))),
                            packTwo(weight0, logLuminanceHist.mul(weight0))
                        );
                        atomicAdd(
                            hist.element(bucket1.mul(FLAT_THREADS).add(uint(threadIndex))),
                            packTwo(weight1, logLuminanceHist.mul(weight1))
                        );
                    }
                }
            };

            // for (y … step 16) for (x … step 16): 16 blocks of 2×2 per thread.
            // One two-parameter Loop: three names nested single loops both
            // `i`, so the inner would shadow the outer row index.
            Loop(BLOCKS_PER_TILE, BLOCKS_PER_TILE, ({ i, j }) => {
                const texelPos = leftTop
                    .add(
                        vec2(
                            float(j.mul(BLOCK_STEP)),
                            float(i.mul(BLOCK_STEP))
                        )
                    )
                    .add(vec2(float(tid.x.mul(2)), float(tid.y.mul(2))))
                    .toVar();
                If(texelPos.lessThan(maxTexel).all(), () => {
                    accumulate(texelPos);
                });
            });

            workgroupBarrier();

            // Reduce the 64 per-thread histograms of this workgroup (:194-221).
            // GroupIndex < HISTOGRAM_SIZE takes the bucket role.
            If(uint(threadIndex).lessThan(uint(BILATERAL_GRID_DEPTH)), () => {
                const sumWeight = float(0).toVar();
                const sumLuminance = float(0).toVar();
                const bucketBase = uint(threadIndex).mul(FLAT_THREADS).toVar();
                Loop(THREADGROUP_SIZE, THREADGROUP_SIZE, ({ i, j }) => {
                    const packed = atomicLoad(
                        hist.element(
                            bucketBase.add(
                                uint(i).mul(THREADGROUP_SIZE).add(uint(j))
                            )
                        )
                    );
                    const weight = float(packed.shiftRight(uint(16))).mul(1 / PACK_SCALE);
                    const logLuminanceHist = float(
                        packed.bitAnd(uint(0xffff))
                    ).mul(1 / PACK_SCALE);
                    // ComputeLogLuminanceFromHistogramPosition
                    const sumLum = logLuminanceHist
                        .sub(weight.mul(histogramBias))
                        .div(histogramScale);
                    sumWeight.addAssign(weight);
                    sumLuminance.addAssign(sumLum);
                });
                textureStore(
                    gridTexture,
                    uvec3(group.x, group.y, uint(threadIndex)),
                    vec4(sumLuminance, sumWeight, float(0), float(1))
                );
            });
        })()
            .computeKernel([THREADGROUP_SIZE, THREADGROUP_SIZE, 1]);
    }

    /** The chain color, materialized once per frame (see the header). */
    private setupCopy(): Node {
        return Fn(() => vec4(this.colorNode.rgb, this.colorNode.a))();
    }

    /** `SetupLogLuminanceCS` (PostProcessLocalExposure.usf:19-33). */
    private setupLogLuminance(): Node {
        const luminanceWeights = vec3(this.uLuminanceWeights);
        return Fn(() => {
            const color = texture(this.inputRT.texture, quadUV).rgb;
            // CalculateEyeAdaptationLuminance
            const luminance = max(dot(color, luminanceWeights), this.uLuminanceMin);
            return log2(luminance);
        })();
    }

    /**
     * One direction of `AddGaussianBlurPass`
     * (PostProcessWeightedSampleSum.cpp:467-565): plain bilinear taps at the
     * packed kernel offsets, in texture-UV units of the *filter* extent.
     */
    private setupBlur(horizontal: boolean): Node {
        const source = horizontal ? this.lumRT.texture : this.blurHRT.texture;
        const invExtent = this.uInvFilterExtent;
        return Fn(() => {
            const accumulated = float(0).toVar();
            Loop(MAX_FILTER_SAMPLES, ({ i }) => {
                const offset = this.uKernelOffset.element(i).toVar();
                const weight = this.uKernelWeight.element(i).toVar();
                const uvOffset = horizontal
                    ? vec2(offset.mul(invExtent.x), float(0))
                    : vec2(float(0), offset.mul(invExtent.y));
                accumulated.addAssign(texture(source, quadUV.add(uvOffset)).r.mul(weight));
            });
            return accumulated;
        })();
    }

    /**
     * `CalculateLogLocalExposure` (PostProcessHistogramCommon.ush:279-310):
     * base/detail split, highlight/shadow contrast around middle grey, and the
     * optional threshold soft-knee. Returns the log2 ratio to apply.
     */
    private calculateLogLocalExposure(
        logLum: Node<"float">,
        baseLogLum: Node<"float">,
        logMiddleGrey: Node<"float">
    ): Node<"float"> {
        const detailLogLum = logLum.sub(baseLogLum).toVar();
        let baseCentered = baseLogLum.sub(logMiddleGrey).toVar();
        const contrastScale = select(
            baseCentered.greaterThan(0),
            this.uHighlightContrastScale,
            this.uShadowContrastScale
        ).toVar();

        // Apply threshold (:286-305).
        const highlightM = max(
            float(0),
            baseCentered.sub(this.uHighlightThreshold)
        );
        const shadowM = min(float(0), baseCentered.add(this.uShadowThreshold));
        const M = select(baseCentered.greaterThan(0), highlightM, shadowM).toVar();

        // smoothstep(threshold, threshold + 1 / (1 - strength), |baseCentered|)
        const highlightEdge1 = this.uHighlightThreshold.add(
            float(1).div(float(1).sub(this.uHighlightThresholdStrength))
        );
        const shadowEdge1 = this.uShadowThreshold.add(
            float(1).div(float(1).sub(this.uShadowThresholdStrength))
        );
        const T = select(
            baseCentered.greaterThan(0),
            smoothstep(
                this.uHighlightThreshold,
                highlightEdge1,
                abs(baseCentered)
            ),
            smoothstep(this.uShadowThreshold, shadowEdge1, abs(baseCentered))
        ).toVar();

        const thresholdOffset = baseCentered.sub(M).mul(float(1).sub(T)).toVar();
        baseCentered = baseCentered.sub(thresholdOffset);

        const logLocalLum = logMiddleGrey
            .add(thresholdOffset)
            .add(baseCentered.mul(contrastScale))
            .add(detailLogLum.mul(this.uDetailStrength));
        return logLocalLum.sub(logLum);
    }

    /**
     * `ApplyLocalExposureCS` / the tonemapper's inline path
     * (PostProcessLocalExposure.usf:35-61, PostProcessTonemap.usf:411-423).
     */
    private applyLocalExposure(): Node {
        const luminanceWeights = vec3(this.uLuminanceWeights);
        return Fn(() => {
            const color = texture(this.inputRT.texture, screenUV).toVar();
            const luminance = max(dot(color.rgb, luminanceWeights), this.uLuminanceMin).toVar();
            const logLuminance = log2(luminance).toVar();

            // CalculateBaseLogLuminance (:258-277)
            const gridUvw = vec3(
                screenUV.mul(this.uGridUVScale),
                logLuminance
                    .mul(this.uHistogramScale)
                    .add(this.uHistogramBias)
                    .mul(BILATERAL_GRID_DEPTH - 1)
                    .add(0.5)
                    .div(BILATERAL_GRID_DEPTH)
            );
            const gridSample = texture3D(this.gridTexture, gridUvw).rg.toVar();
            const gridLum = gridSample.x
                .div(gridSample.y.max(1e-8))
                .toVar();
            const blurredLum = texture(this.blurVRT.texture, screenUV).r.toVar();
            const bilateralLum = select(
                gridSample.y.lessThan(0.001),
                blurredLum,
                gridLum
            ).toVar();

            const exposureLog = log2(this.uGlobalExposure);
            const baseLogLum = mix(
                bilateralLum,
                blurredLum,
                this.uBlurredLuminanceBlend
            )
                .add(exposureLog)
                .toVar();

            const logMiddleGrey = log2(
                float(0.18)
                    .mul(this.uEyeAdaptationDataY)
                    .mul(this.uMiddleGreyExposureCompensation)
            );

            const localExposure = exp2(
                this.calculateLogLocalExposure(
                    logLuminance.add(exposureLog),
                    baseLogLum,
                    logMiddleGrey
                )
            );
            return vec4(color.rgb.mul(localExposure), color.a);
        })();
    }

    override setup(): Node {
        this.inputMaterial.fragmentNode = this.setupCopy();
        this.lumMaterial.fragmentNode = this.setupLogLuminance();
        this.blurHMaterial.fragmentNode = this.setupBlur(true);
        this.blurVMaterial.fragmentNode = this.setupBlur(false);
        return this.applyLocalExposure();
    }

    override updateBefore({ renderer }: any): void {
        if (renderer == null) return;
        const size = renderer.getDrawingBufferSize(sizeScratch);
        this.setSize(size.x, size.y);

        this.rendererState = RendererUtils.resetRendererState(renderer, this.rendererState);

        // 0. Materialize the chain color (one full-res copy).
        renderer.setRenderTarget(this.inputRT);
        this.mesh.material = this.inputMaterial;
        this.mesh.render(renderer);

        // 1. Bilateral grid.
        if (this.gridKernel == null) this.gridKernel = this.buildGridKernel();
        void renderer.compute(this.gridKernel, [
            this.gridGroups.x,
            this.gridGroups.y,
            1
        ]);

        // 2. Log luminance (half res).
        renderer.setRenderTarget(this.lumRT);
        this.mesh.material = this.lumMaterial;
        this.mesh.render(renderer);

        // 3. Gaussian blur, horizontal then vertical.
        renderer.setRenderTarget(this.blurHRT);
        this.mesh.material = this.blurHMaterial;
        this.mesh.render(renderer);

        renderer.setRenderTarget(this.blurVRT);
        this.mesh.material = this.blurVMaterial;
        this.mesh.render(renderer);

        RendererUtils.restoreRendererState(renderer, this.rendererState);
    }

    override dispose(): void {
        this.inputRT.dispose();
        this.lumRT.dispose();
        this.blurHRT.dispose();
        this.blurVRT.dispose();
        this.gridTexture.dispose();
        if (this.gridKernel != null) this.gridKernel.dispose();
        this.inputMaterial.dispose();
        this.lumMaterial.dispose();
        this.blurHMaterial.dispose();
        this.blurVMaterial.dispose();
        this.mesh.geometry.dispose();
        super.dispose();
    }
}

/**
 * VRM chain entry: applied to the pre-tonemap color immediately before the
 * tone mapper (UE evaluates the same formula inline there).
 */
export function localExposure(colorNode: TextureNode, camera?: Camera): LocalExposureNode {
    return new LocalExposureNode(colorNode, camera);
}
