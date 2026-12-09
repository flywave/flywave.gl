// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */
// (TSL node types are intentionally loose — same convention as ssr.ts.)

/**
 * UE 5.8.4 Temporal Super Resolution (TSR), full pipeline port.
 *
 * Source of truth: `Engine/Shaders/Private/TemporalSuperResolution/*.usf|ush`
 * and `TemporalSuperResolution.cpp`.  The per-pass builders live in
 * `./tsr/`: common (math), dilate (Clear/Dilate/Decimate), reject (staged
 * MeasureRejection network + guide), moire (flickering heuristic),
 * history (UpdateHistory + ResolveHistory), spatialAA, and build (sequence
 * adapter).  This file owns the resource set, the ring sequence, uniforms,
 * frame matrices/jitter and the dispatch schedule.
 *
 * Platform mapping (each item is UE-equivalent for this WebGPU backend):
 *  - MeasureRejection and the flickering analysis run as UE's LDS stage
 *    exchange, not as staged global passes: a 16×16 workgroup evaluates the
 *    convolution network with `workgroupArray` shared memory, one barrier per
 *    3×3 operator, exactly like `Write1x3CenterToLDS` /
 *    `AccessNeighborTexels3x1` in `TSRConvolutionNetwork.ush`.  Only stage
 *    outputs that later passes consume are written to VRAM (C2, energy,
 *    delta, rejection, moire statistics).  The widest kernel needs 32 KiB of
 *    workgroup storage; MapView requests the adapter's limit and the node
 *    falls back to a 10×10 tile on devices capped at the WebGPU default.
 *  - History lives in rgba16f atlases with FrameStorageCount slices stacked
 *    vertically, double-buffered (a WebGPU pass cannot sample and write the
 *    same texture).  A writable 2D array texture does not exist here: Dawn's
 *    textureStore overloads cover texture_storage_1d/2d/3d only, and 3D
 *    storage is capped by maxTextureDimension3D.  The atlas therefore obeys
 *    `histH * F <= maxTextureDimension2D`; MapView requests the adapter's
 *    limit (16384 on desktop Metal) so Epic history survives up to a 2048 px
 *    tall output, and ensureSizes falls back to 100 % beyond that.  UE's
 *    default R11G11B10 history is non-filterable in WebGPU, so RGBA16F is
 *    used and the quantization-error uniforms are the PF_FloatRGBA ones
 *    (1/1024).
 *  - 32-bit encoded payloads are byte-packed into rgba8 and decoded with pure
 *    float math.  Bitwise constants must be typed with uint(): a negative JS
 *    literal becomes a float constant whose u32() conversion is
 *    implementation-defined (0 on Metal), and `>>` on an i32 node is
 *    arithmetic.
 *  - ResolveHistory uses UE's `DIM_NYQUIST_WAVE_SIZE=0` reference path
 *    (4×4 Mitchell-Netravali).  It only runs when the history resolution
 *    differs from the output resolution, exactly like UE (at 100% history
 *    UpdateHistory writes the output texture directly).
 *  - No lens-distortion LUT, no separate translucency texture (the engine's
 *    scene colour is already composed), no alpha channel, no output Mip1.
 *  - Thin geometry detection is compiled out: UE's `r.TSR.ThinGeometryDetection`
 *    defaults to 0 (auto-enabled only by `r.Nanite.Foliage`) and its coverage
 *    producer needs GBuffer material IDs; `uSupportsThinGeometry` is pinned 0,
 *    which is UE's black-dummy path with DIM_THIN_GEOMETRY_DETECTION=0.
 */

import { TempNode, outputTexture } from "@flywave/flywave-atmosphere";
import {
    float,
    storage,
    texture,
    uniform,
    vec4
} from "three/tsl";
import type { Camera, TextureNode } from "three/webgpu";
import {
    HalfFloatType,
    LinearFilter,
    Matrix4,
    NearestFilter,
    NoColorSpace,
    NodeMaterial,
    NodeUpdateType,
    QuadMesh,
    RGBAFormat,
    RendererUtils,
    StorageBufferAttribute,
    StorageTexture,
    UnsignedByteType,
    FloatType,
    Vector2,
    Vector3
} from "three/webgpu";

import { TSRUniforms, type ITSRPassConfig, type TSRTextureSet } from "./tsr/uniforms";
import type { TSRStaging, TSRCtx } from "./tsr/types";
import {
    buildClearPrevTextures,
    buildDilateVelocity,
    buildDecimateHistory,
    buildZeroTextures
} from "./tsr/dilate";
import { buildExposedChain, buildGuide, buildMoireChain, buildRejectChain } from "./tsr/build";
import { buildSpatialAntiAliasing } from "./tsr/spatialAA";
import { buildUpdateHistory, buildResolveHistory } from "./tsr/history";
import {
    addTransform,
    composeTransform,
    dispatchThreadIdToViewportUV,
    getViewportParams as viewportParams,
    identityTransform,
    subTransform,
    texelPosToScreenPos,
    viewportUVToTexelPos,
    SCREEN_POS_TO_VIEWPORT_UV,
    VIEWPORT_UV_TO_SCREEN_POS
} from "./tsr/common";


const { resetRendererState, restoreRendererState } = RendererUtils;
const sizeScratch = new Vector2();

// ---------------------------------------------------------------------------
// UE jitter sequence (r.TemporalAASamples=8, r.TemporalAAFilterSize=1)
// ---------------------------------------------------------------------------

const halton = (index: number, base: number): number => {
    let f = 1;
    let r = 0;
    let i = index;
    while (i > 0) {
        f /= base;
        r += f * (i % base);
        i = Math.floor(i / base);
    }
    return r;
};

const JITTER_COUNT = 8;
const JITTER_SEQUENCE: Vector2[] = (() => {
    const filterSize = 1;
    const sigma = 0.47 * filterSize;
    const outWindow = 0.5;
    const inWindow = Math.exp(-0.5 * Math.pow(outWindow / sigma, 2));
    const out: Vector2[] = [];
    for (let i = 0; i < JITTER_COUNT; i++) {
        const u1 = halton(i + 1, 2);
        const u2 = halton(i + 1, 3);
        const theta = 2 * Math.PI * u2;
        const r = sigma * Math.sqrt(-2 * Math.log((1 - u1) * inWindow + u1));
        out.push(new Vector2(r * Math.cos(theta), r * Math.sin(theta)));
    }
    return out;
})();

/** UE BaseScalability.ini TSR profiles (AntiAliasingQuality@0..3). */
const QUALITY_PROFILES = [
    {
        historyScreenPercentage: 100,
        historyUpdateQuality: 0,
        flickering: false,
        rejectionAntiAliasingQuality: 0,
        reprojectionField: false,
        resurrection: false
    },
    {
        historyScreenPercentage: 100,
        historyUpdateQuality: 1,
        flickering: false,
        rejectionAntiAliasingQuality: 1,
        reprojectionField: false,
        resurrection: true
    },
    {
        historyScreenPercentage: 100,
        historyUpdateQuality: 2,
        flickering: true,
        rejectionAntiAliasingQuality: 1,
        reprojectionField: true,
        resurrection: true
    },
    {
        historyScreenPercentage: 200,
        historyUpdateQuality: 3,
        flickering: true,
        rejectionAntiAliasingQuality: 2,
        reprojectionField: true,
        resurrection: true
    }
];

const DEFAULT_CONFIG: ITSRPassConfig = {
    quality: 3,
    screenPercentage: 100,
    historySampleCount: 16,
    historyScreenPercentage: 200,
    historyUpdateQuality: 3,
    shadingRejectionMode: 1,
    shadingRejectionSampleCount: 2,
    velocityWeightClampingSampleCount: 4,
    velocityWeightClampingPixelSpeed: 1,
    reprojectionField: true,
    reprojectionFieldAntiAliasPixelSpeed: 0.125,
    rejectionAntiAliasingQuality: 2,
    resurrection: true,
    resurrectionPersistentFrameCount: 2,
    resurrectionPersistentFrameInterval: 31,
    flickering: true,
    flickeringPeriod: 2,
    flickeringFrameRateCap: 60,
    flickeringAdjustToFrameRate: true,
    flickeringMaxParallaxVelocity: 10,
    shadingRejectionExposureOffset: 0
};

// ---------------------------------------------------------------------------
// FTSRHistorySliceSequence (TemporalSuperResolution.cpp:1557-1665)
// ---------------------------------------------------------------------------

class HistorySliceSequence {
    frameStorageCount = 1;
    frameStoragePeriod = 1;

    rollingCount(): number {
        if (this.frameStorageCount === 1) return 1;
        if (this.frameStoragePeriod === 1) return this.frameStorageCount;
        return (this.frameStorageCount - 2) * this.frameStoragePeriod;
    }
    increment(r: number): number {
        return (r + 1) % this.rollingCount();
    }
    decrement(r: number): number {
        return (r + this.rollingCount() - 1) % this.rollingCount();
    }
    rollingToSlice(index: number): number {
        const count = this.frameStorageCount;
        if (count === 1) return 0;
        if (this.frameStoragePeriod === 1) {
            return (index % 2) * (count / 2) + ((index / 2) % (count / 2) | 0);
        }
        const persistent = (index % this.frameStoragePeriod) === 0;
        if (persistent) {
            const p = Math.floor(index / this.frameStoragePeriod);
            return p % 2 ? count / 2 + Math.floor(p / 2) : count / 2 - Math.floor(p / 2) - 1;
        }
        return index % 2 ? count - 1 : 0;
    }
    resurrectionRollingIndex(accumulated: number, lastRolling: number): number {
        const count = this.rollingCount();
        if (this.frameStorageCount === 1) return 0;
        if (this.frameStoragePeriod === 1) {
            return (
                (count +
                    lastRolling -
                    Math.ceil(Math.max(accumulated - 2, 0) / 2) * 2) %
                count
            );
        }
        if (accumulated < count) return 0;
        return (Math.ceil((lastRolling + this.frameStoragePeriod) / this.frameStoragePeriod) *
            this.frameStoragePeriod) % count;
    }
}

// ---------------------------------------------------------------------------
// Node
// ---------------------------------------------------------------------------

export class TemporalSuperResolutionNode extends TempNode {
    static override get type(): string {
        return "TemporalSuperResolutionNode";
    }

    colorNode: any;
    depthNode: any;
    velocityNode: any;
    camera: Camera;

    readonly u = new TSRUniforms();
    private config: ITSRPassConfig = { ...DEFAULT_CONFIG };

    /** Render-target sizes (cleared when they change). */
    private outW = 1;
    private outH = 1;
    private inW = 1;
    private inH = 1;
    private histW = 1;
    private histH = 1;
    private frameStorageCount = 1;
    private frameStoragePeriod = 1;
    /** Tile sizes for the LDS kernels (see `resolveTileSizes`). */
    private tileMain = 16;
    private tileStat = 14;
    /** Moire chain tile: larger tile amortises the halo fills (LDS 27.8 KiB). */
    private tileMoire = 20;
    /** Frame index whose TSR evaluation is already done (see updateBefore). */
    private lastEvaluatedFrame = -1;

    // ---- textures ------------------------------------------------------
    private tex: TSRTextureSet;
    private staging: TSRStaging;
    private atomicBuffer: any;
    private atomicBufferPlain: any;
    /** Grown to inputWidth × inputHeight by {@link ensureAtomicCapacity}; the
     *  constructor's kernels are never dispatched before that happens. */
    private atomicCapacity = 1;

    // ---- kernels -------------------------------------------------------
    private kernels: any = {};

    // ---- camera / jitter state ----------------------------------------
    private readonly originalProjection = new Matrix4();
    private readonly previousProjection = new Matrix4();
    private readonly previousView = new Matrix4();
    private readonly previousVP = new Matrix4();
    private readonly currentVP = new Matrix4();
    private previousCameraPosition = new Vector3();
    private readonly sliceProjections: Matrix4[] = [];
    private readonly sliceViews: Matrix4[] = [];
    private jitterIndex = 0;
    private historyValid = false;
    private historyParity = 0;
    private stageSizeDirty = true;
    private frameStorageCapped = false;

    // ---- history ring --------------------------------------------------
    private sequence = new HistorySliceSequence();
    private accumulatedFrameCount = 0;
    private lastFrameRollingIndex = 0;
    private prevSliceIndex = 0;
    private resSliceIndex = 0;
    private currentSliceIndex = 0;
    private currentRollingIndex = 0;

    // ---- timing --------------------------------------------------------
    private lastFrameTime = 0;
    private deltaSeconds = 1 / 60;
    private frameIndex = 0;

    private readonly outputNode: TextureNode;
    private readonly material = new NodeMaterial();
    private readonly mesh = new QuadMesh();
    private rendererState: any;

    constructor(colorNode: any, depthNode: any, velocityNode: any, camera: Camera) {
        super("vec4");
        this.updateBeforeType = NodeUpdateType.RENDER;
        this.colorNode = colorNode;
        this.depthNode = depthNode;
        this.velocityNode = velocityNode;
        this.camera = camera;

        this.tex = this.createTextureSet();
        this.staging = this.createStagingSet();
        this.atomicBuffer = this.createAtomicBuffer();
        // OutputTextureNode triggers this node's build() when a material
        // samples it — that is what registers updateBefore() (see the TAA
        // node).
        this.outputNode = outputTexture(this, this.tex.output);
        this.buildKernels();
    }

    getTextureNode(): TextureNode {
        return this.outputNode;
    }

    // -----------------------------------------------------------------
    // Resource creation
    // -----------------------------------------------------------------

    private makeTexture(
        w: number,
        h: number,
        format: any,
        type: any,
        linear: boolean,
        name: string
    ): StorageTexture {
        const t = new StorageTexture(Math.max(1, w), Math.max(1, h));
        t.format = format;
        t.type = type;
        t.minFilter = linear ? LinearFilter : NearestFilter;
        t.magFilter = linear ? LinearFilter : NearestFilter;
        t.wrapS = t.wrapT = 1001; // ClampToEdgeWrapping
        t.colorSpace = NoColorSpace;
        t.generateMipmaps = false;
        t.name = name;
        return t;
    }

    private createTextureSet(): TSRTextureSet {
        const f16 = () => this.makeTexture(1, 1, RGBAFormat, HalfFloatType, true, "");
        const u8 = () => this.makeTexture(1, 1, RGBAFormat, UnsignedByteType, true, "");
        // Point-filtered: the flickering history is reprojected with UE's
        // GlobalPointClampedSampler (TSRDecimateHistory.usf:106).
        const u8n = () => this.makeTexture(1, 1, RGBAFormat, UnsignedByteType, false, "");
        // Packed 32-bit payloads are stored in rgba32float with their uint bits
        // reinterpreted (bitcast): WGSL textureLoad always returns vec4, and
        // three's integer-texture nodes type the load as a scalar, which
        // produces invalid WGSL (vec4 >> u32).  A vec4 float texture keeps the
        // node type and the WGSL type aligned; the bit payload round-trips
        // exactly.
        const f32x4 = () => this.makeTexture(1, 1, RGBAFormat, FloatType, false, "");

        const named = <T extends StorageTexture>(tex: T, name: string): T => {
            tex.name = name;
            return tex;
        };

        return {
            luma: named(f16(), "TSR.Luma"),
            dilateAux: named(f16(), "TSR.DilateAux"),
            closestDepth: named(f32x4(), "TSR.ClosestDepth"),
            reprojBoundary: named(u8(), "TSR.ReprojBoundary"),
            reprojHoleFilledVector: named(u8(), "TSR.ReprojHoleFilledVector"),
            reprojJacobian: named(u8(), "TSR.ReprojJacobian"),
            decimateMask: named(f16(), "TSR.DecimateMask"),
            rejection: named(u8(), "TSR.Rejection"),
            inputSceneColor: named(f16(), "TSR.InputSceneColor"),
            ldrLuma: named(u8(), "TSR.LdrLuma"),
            aaOffset: named(u8(), "TSR.AaOffset"),
            guide: named(f16(), "TSR.Guide"),
            resurrectionFlag: named(u8(), "TSR.ResurrectionFlag"),
            moire: named(u8n(), "TSR.Moire"),
            reprojGuide: named(f16(), "TSR.ReprojGuide"),
            reprojMoire: named(u8(), "TSR.ReprojMoire"),
            historyColor: named(f16(), "TSR.HistoryColor"),
            historyMetadata: named(f16(), "TSR.HistoryMetadata"),
            historyColorB: named(f16(), "TSR.HistoryColorB"),
            historyMetadataB: named(f16(), "TSR.HistoryMetadataB"),
            output: named(f16(), "TSR.Output"),
            staging: []
        };
    }

    private createStagingSet(): TSRStaging {
        const tex = () => this.makeTexture(1, 1, RGBAFormat, HalfFloatType, true, "TSR.Staging");
        const s: any = {};
        for (const key of [
            // ExposedInput / ExposedHistory / ExposedResurrectedHistory (SMCS)
            "exInput", "exHistory", "exResHistory",
            // Chain A writes energy/delta between its lane C2+Stat pass and the
            // tile Final pass; chain B still uses its staged tile passes.
            "energyA", "deltaA",
            "c2iB", "c2hB", "energyB", "deltaB",
            "rejA", "rejB",
            // flickering temporal analysis
            "mC2", "mBlur", "mStat", "mMax", "moireError"
        ]) {
            s[key] = tex();
            s[key].name = `TSR.Staging.${key}`;
        }
        return s as TSRStaging;
    }

    private createAtomicBuffer(): any {
        const attr = new StorageBufferAttribute(new Uint32Array(this.atomicCapacity), 1);
        // Two views of the same buffer: the atomic one for the scatter/count
        // passes, a plain (non-atomic) one for ClearPrevTextures, which UE
        // writes with a plain UAV store (TSRClearPrevTextures.usf:39).  WebGPU
        // forbids mixing atomic and non-atomic accesses in one shader, not
        // across shaders.
        this.atomicBufferPlain = storage(attr, "uint", this.atomicCapacity);
        return storage(attr, "uint", this.atomicCapacity).toAtomic();
    }

    /** The atomic closest-occluder counters are indexed by input pixel, so the
     *  buffer must cover inputWidth × inputHeight (UE allocates it per view). */
    private ensureAtomicCapacity(): void {
        const needed = Math.max(1, this.inW * this.inH);
        if (needed <= this.atomicCapacity) {
            return;
        }
        this.atomicCapacity = Math.ceil(needed * 1.25);
        this.atomicBuffer = this.createAtomicBuffer();
        this.historyValid = false;
        this.buildKernels();
    }

    // -----------------------------------------------------------------
    // Config
    // -----------------------------------------------------------------

    setConfig(config: Partial<ITSRPassConfig>): void {
        const q = Math.max(0, Math.min(3, Math.floor(config.quality ?? this.config.quality)));
        const profile = QUALITY_PROFILES[q];
        const prev = this.config;
        this.config = {
            ...this.config,
            ...config,
            quality: q,
            historyScreenPercentage:
                Math.min(200, Math.max(100, config.historyScreenPercentage ?? profile.historyScreenPercentage)),
            historyUpdateQuality:
                Math.min(3, Math.max(0, config.historyUpdateQuality ?? profile.historyUpdateQuality)),
            reprojectionField: config.reprojectionField ?? profile.reprojectionField,
            resurrection: config.resurrection ?? profile.resurrection,
            flickering: config.flickering ?? profile.flickering,
            rejectionAntiAliasingQuality:
                Math.min(2, Math.max(0, config.rejectionAntiAliasingQuality ?? profile.rejectionAntiAliasingQuality))
        };
        // Rebuild the kernels when a compile-time permutation changed.
        if (
            prev.historyUpdateQuality !== this.config.historyUpdateQuality ||
            prev.rejectionAntiAliasingQuality !== this.config.rejectionAntiAliasingQuality ||
            prev.flickering !== this.config.flickering ||
            prev.resurrection !== this.config.resurrection ||
            prev.historyScreenPercentage !== this.config.historyScreenPercentage
        ) {
            this.historyValid = false;
            this.buildKernels();
        }
        if (
            prev.historyScreenPercentage !== this.config.historyScreenPercentage ||
            prev.resurrectionPersistentFrameCount !== this.config.resurrectionPersistentFrameCount ||
            prev.resurrectionPersistentFrameInterval !== this.config.resurrectionPersistentFrameInterval
        ) {
            this.historyValid = false;
        }
    }

    // -----------------------------------------------------------------
    // Sizes
    // -----------------------------------------------------------------

    private resize(tex: any, w: number, h: number): void {
        if (tex.image.width !== w || tex.image.height !== h) {
            tex.dispose();
            tex.image.width = w;
            tex.image.height = h;
            // A StorageTexture has no CPU-side upload, so without a version bump
            // the sampled/storage binding of the old allocation stays cached:
            // the bind group keeps reading the previous GPUTexture while writes
            // already target the new one (verified by reading back the fused
            // reject pass after a resize).  `needsUpdate` marks the node dirty,
            // which forces `updateTexture` to recreate the GPU texture and bump
            // the binding generation.
            tex.needsUpdate = true;
        }
    }

    private ensureSizes(outW: number, outH: number, scale: number, maxTextureSize = 8192): void {
        const inW = Math.max(1, Math.floor(outW * scale));
        const inH = Math.max(1, Math.floor(outH * scale));

        // Resurrection ring (FTSRHistorySliceSequence, C++:1907-1916).
        if (this.config.resurrection) {
            this.frameStorageCount = Math.min(
                16,
                Math.max(4, 2 + Math.ceil(this.config.resurrectionPersistentFrameCount / 2) * 2)
            );
            this.frameStoragePeriod = Math.min(
                1024,
                Math.max(1, this.config.resurrectionPersistentFrameInterval | 1)
            );
        } else {
            this.frameStorageCount = 1;
            this.frameStoragePeriod = 1;
        }

        // History upscale factor (C++:2059-2082).  UE also forces it back to 1
        // when the history texture would exceed the device limits; because the
        // slices are stacked vertically in one atlas here, the limit applies to
        // `height * FrameStorageCount` too.
        let historyFactor = Math.min(2, Math.max(1, this.config.historyScreenPercentage / 100));
        if (
            Math.ceil(outW * historyFactor) > maxTextureSize ||
            Math.ceil(outH * historyFactor) * this.frameStorageCount > maxTextureSize
        ) {
            historyFactor = 1;
        }
        if (Math.ceil(outH * historyFactor) * this.frameStorageCount > maxTextureSize) {
            // The atlas itself cannot hold FrameStorageCount slices at this
            // output size: drop resurrection (UE's Texture2DArray does not have
            // this stacked-height limit; this is the atlas platform cap).
            this.frameStorageCount = 1;
            this.frameStoragePeriod = 1;
            if (!this.frameStorageCapped) {
                this.frameStorageCapped = true;
                console.warn(
                    "[TSR] output height × history slices exceeds maxTextureDimension2D; " +
                        "history resurrection disabled at this resolution."
                );
            }
        }
        const histW = Math.ceil(outW * historyFactor);
        const histH = Math.ceil(outH * historyFactor);

        const changed =
            inW !== this.inW || inH !== this.inH || histW !== this.histW || histH !== this.histH ||
            outW !== this.outW || outH !== this.outH;
        if (changed) {
            this.historyValid = false;
        }
        this.outW = outW;
        this.outH = outH;
        this.inW = inW;
        this.inH = inH;
        this.histW = histW;
        this.histH = histH;
        this.sequence.frameStorageCount = this.frameStorageCount;
        this.sequence.frameStoragePeriod = this.frameStoragePeriod;

        const t = this.tex;
        const inputSized = [
            "luma", "dilateAux",
            "closestDepth", "reprojBoundary", "reprojHoleFilledVector", "reprojJacobian",
            "decimateMask", "rejection", "inputSceneColor", "ldrLuma",
            "aaOffset", "reprojMoire", "resurrectionFlag",
            // Flickering history (R8G8B8A8 in UE): written by the moire chain,
            // reprojected by DecimateHistory.  Must be input sized like every
            // other per-pixel resource — a 1x1 texture silently turns the
            // whole moire accumulation into one shared texel.
            "moire"
        ];
        for (const key of inputSized) this.resize((t as any)[key], inW, inH);
        this.resize(t.guide, inW, inH * this.frameStorageCount);
        this.resize(t.reprojGuide, inW, inH * (this.frameStorageCount > 1 ? 2 : 1));
        this.resize(t.historyColor, histW, histH * this.frameStorageCount);
        this.resize(t.historyMetadata, histW, histH * this.frameStorageCount);
        this.resize(t.historyColorB, histW, histH * this.frameStorageCount);
        this.resize(t.historyMetadataB, histW, histH * this.frameStorageCount);
        this.resize(t.output, outW, outH);

        for (const key of Object.keys(this.staging)) {
            this.resize((this.staging as any)[key], inW, inH);
        }
    }

    // -----------------------------------------------------------------
    // Kernel construction
    // -----------------------------------------------------------------

    private nameKernels(): void {
        const names: Record<string, string> = {
            clear: "TSR.Clear", luma: "TSR.Luma", dilate: "TSR.Dilate",
            decimate: "TSR.Decimate", prepare: "TSR.Prepare", exposed: "TSR.Exposed",
            guide: "TSR.Guide",
            resetA: "TSR.ResetTemporalA", resetB: "TSR.ResetTemporalB", resetC: "TSR.ResetTemporalC",
            spatialAA: "TSR.SpatialAA", updateAToB: "TSR.UpdateA", updateBToA: "TSR.UpdateB",
            resolveA: "TSR.ResolveA", resolveB: "TSR.ResolveB"
        };
        for (const [key, name] of Object.entries(names)) {
            if (this.kernels[key] != null) this.kernels[key].name = name;
        }
    }

    private buildKernels(): void {
        const ctx = this.makeCtx();
        const t = this.tex;
        const s = this.staging;
        const tile = this.tileMain;
        const statTile = this.tileStat;
        const resurrection = this.config.resurrection;

        this.kernels.clear = buildClearPrevTextures(ctx, this.atomicBufferPlain);
        // Temporal resources start undefined on WebGPU (see buildZeroTextures).
        const u = this.u;
        const inputW = u.uInputSize.x;
        const inputH = u.uInputSize.y;
        const guideRows = inputH.div(u.uGuideSliceScaleV);
        const reprojGuideRows = inputH.div(u.uReprojGuideSliceScaleV);
        const historyRows = u.uHistorySize.y.div(u.uHistorySliceScaleV);
        this.kernels.resetA = buildZeroTextures([
            { tex: t.guide, width: inputW, height: guideRows },
            { tex: t.reprojGuide, width: inputW, height: reprojGuideRows },
            { tex: t.moire, width: inputW, height: inputH },
            { tex: t.reprojMoire, width: inputW, height: inputH }
        ]);
        this.kernels.resetB = buildZeroTextures([
            { tex: t.historyColor, width: u.uHistorySize.x, height: historyRows },
            { tex: t.historyMetadata, width: u.uHistorySize.x, height: historyRows },
            { tex: t.historyColorB, width: u.uHistorySize.x, height: historyRows },
            { tex: t.historyMetadataB, width: u.uHistorySize.x, height: historyRows }
        ]);
        this.kernels.resetC = buildZeroTextures([
            { tex: t.aaOffset, width: inputW, height: inputH },
            { tex: t.rejection, width: inputW, height: inputH },
            { tex: t.decimateMask, width: inputW, height: inputH }
        ]);
        this.kernels.luma = buildMoireChain.luma?.(ctx, this.colorNode, t.luma);
        this.kernels.dilate = buildDilateVelocity(ctx, this.depthNode, this.velocityNode, {
            dilateAux: t.dilateAux,
            closestDepth: t.closestDepth,
            reprojBoundary: t.reprojBoundary,
            reprojJacobian: t.reprojJacobian,
            atomicBuffer: this.atomicBuffer
        });
        this.kernels.decimate = buildDecimateHistory(ctx, {
            dilateAux: t.dilateAux,
            closestDepth: t.closestDepth,
            atomicBuffer: this.atomicBuffer,
            prevGuide: t.guide,
            reprojGuide: t.reprojGuide,
            reprojMoire: t.reprojMoire,
            moireHistory: t.moire,
            reprojHoleFilledVector: t.reprojHoleFilledVector,
            reprojJacobian: t.reprojJacobian,
            decimateMask: t.decimateMask
        });
        this.kernels.prepare = buildExposedChain.prepare(ctx, this.colorNode, t.inputSceneColor, t.ldrLuma);
        this.kernels.exposed = buildExposedChain.exposed(
            ctx,
            {
                inputSceneColor: t.inputSceneColor,
                reprojGuide: t.reprojGuide,
                decimateMask: t.decimateMask
            },
            { exInput: s.exInput, exHistory: s.exHistory, exResHistory: s.exResHistory }
        );

        // MeasureRejection: UE's in-tile convolution network rebuilt as LDS
        // stage exchange (tsr/tile.ts).
        const reject = buildRejectChain(
            ctx,
            {
                exInput: s.exInput,
                exHistory: s.exHistory,
                exResHistory: s.exResHistory,
                moireError: s.moireError,
                decimateMask: t.decimateMask,
                reprojGuide: t.reprojGuide,
                inputSceneColor: t.inputSceneColor,
                closestDepth: t.closestDepth,
                rejection: t.rejection,
                guide: t.guide,
                reprojVector: t.reprojHoleFilledVector,
                reprojJacobian: t.reprojJacobian,
                resurrectionFlag: t.resurrectionFlag,
                staging: s,
                resurrection
            },
            tile,
            statTile
        );
        // Both chains: one lane-vector pass per chain (C2 -> Stat -> Final in
        // registers/LDS).  Chain B is gated by chain A's tile vote.
        this.kernels.rejLaneStat = reject.laneStat;
        this.kernels.rejFinalA = reject.finalA;
        this.kernels.rejC2B = reject.c2B;
        this.kernels.rejStatB = reject.statB;
        this.kernels.rejFinalB = reject.finalB;

        this.kernels.guide = buildGuide(ctx, {
            inputSceneColor: t.inputSceneColor,
            guide: t.guide,
            reprojGuide: t.reprojGuide,
            rejA: s.rejA,
            rejB: s.rejB,
            exInput: s.exInput,
            exHistory: s.exHistory,
            exResHistory: s.exResHistory,
            reprojVector: t.reprojHoleFilledVector,
            reprojJacobian: t.reprojJacobian,
            rejection: t.rejection,
            closestDepth: t.closestDepth,
            decimateMask: t.decimateMask,
            resurrectionFlag: t.resurrectionFlag
        });

        if (this.config.flickering) {
            const moire = buildMoireChain.build(
                ctx,
                {
                    luma: t.luma,
                    reprojMoire: t.reprojMoire,
                    inputSceneColor: t.inputSceneColor,
                    decimateMask: t.decimateMask,
                    dilateAux: t.dilateAux,
                    moireOut: t.moire,
                    staging: s
                },
                this.tileMoire
            );
            this.kernels.moireC2 = moire.c2;
            this.kernels.moireStat = moire.stat;
            this.kernels.moireMedianMax = moire.medianMax;
            this.kernels.moireFinal = moire.final;
        } else {
            this.kernels.moireC2 = null;
            this.kernels.moireStat = null;
            this.kernels.moireMedianMax = null;
            this.kernels.moireFinal = null;
        }

        this.kernels.spatialAA = buildSpatialAntiAliasing(
            ctx,
            t.ldrLuma,
            t.rejection,
            t.aaOffset,
            this.config.rejectionAntiAliasingQuality >= 2 ? 8 : 3
        );
        // History is ping-ponged between two atlases: UpdateHistory samples
        // the previous atlas while writing the current one.  UE aliases this
        // with an SRV range on one Texture2DArray; WebGPU forbids sampling
        // and writing the same texture in one pass, so the platform
        // equivalent is a double buffer (identical data layout per slice).
        const updateFor = (srcColor: any, srcMeta: any, dstColor: any, dstMeta: any): any =>
            buildUpdateHistory(ctx, {
                inputSceneColor: t.inputSceneColor,
                rejection: t.rejection,
                reprojVector: t.reprojHoleFilledVector,
                reprojJacobian: t.reprojJacobian,
                reprojBoundary: t.reprojBoundary,
                decimateMask: t.decimateMask,
                aaOffset: t.aaOffset,
                historyColor: srcColor,
                historyMetadata: srcMeta,
                historyColorOut: dstColor,
                historyMetadataOut: dstMeta,
                output: t.output
            });
        this.kernels.updateAToB = updateFor(t.historyColor, t.historyMetadata, t.historyColorB, t.historyMetadataB);
        this.kernels.updateBToA = updateFor(t.historyColorB, t.historyMetadataB, t.historyColor, t.historyMetadata);
        this.kernels.resolveA = buildResolveHistory(ctx, t.historyColor, t.output);
        this.kernels.resolveB = buildResolveHistory(ctx, t.historyColorB, t.output);
        this.nameKernels();
    }

    private makeCtx(): TSRCtx {
        return {
            u: this.u,
            t: this.tex,
            s: this.staging,
            opts: {
                reprojectionField: this.config.reprojectionField,
                resurrection: this.config.resurrection,
                flickering: this.config.flickering,
                rejectionAA: this.config.rejectionAntiAliasingQuality,
                historyUpdateQuality: this.config.historyUpdateQuality,
                historyScreenPercentage: this.config.historyScreenPercentage,
                frameStorageCount: this.frameStorageCount,
                frameStoragePeriod: this.frameStoragePeriod,
                exposureOffsetFactor: Math.pow(2, Math.max(-20, Math.min(20, this.config.shadingRejectionExposureOffset))),
                historyQuantizationErrorX: 1 / 1024,
                historyQuantizationErrorY: 1 / 1024,
                historyQuantizationErrorZ: 1 / 1024,
                guideQuantizationErrorX: 1 / 1024,
                guideQuantizationErrorY: 1 / 1024,
                guideQuantizationErrorZ: 1 / 1024,
                sceneColorQuantizationErrorX: 1 / 1024,
                sceneColorQuantizationErrorY: 1 / 1024,
                sceneColorQuantizationErrorZ: 1 / 1024
            },
            sizes: { inW: this.inW, inH: this.inH, histW: this.histW, histH: this.histH, outW: this.outW, outH: this.outH }
        };
    }

    // -----------------------------------------------------------------
    // Per-frame uniform update
    // -----------------------------------------------------------------

    private updateFrameUniforms(): void {
        const u = this.u;
        const cfg = this.config;
        const inW = this.inW;
        const inH = this.inH;
        const outW = this.outW;
        const outH = this.outH;
        const histW = this.histW;
        const histH = this.histH;
        const F = this.frameStorageCount;

        // Viewport parameters (GetScreenPassTextureViewportParameters).
        const inputVP = viewportParams(inW, inH, 0, 0, inW, inH);
        const outputVP = viewportParams(outW, outH, 0, 0, outW, outH);
        const historyVP = viewportParams(histW, histH, 0, 0, histW, histH);

        u.uInputSize.value.set(inW, inH);
        u.uInputInvExtent.value.set(1 / inW, 1 / inH);
        u.uInputViewportMin.value.set(0, 0);
        u.uInputViewportMax.value.set(inW, inH);
        u.uHistorySize.value.set(histW, histH);
        u.uHistoryInvExtent.value.set(1 / histW, 1 / histH);
        u.uOutputSize.value.set(outW, outH);
        u.uOutputInvSize.value.set(1 / outW, 1 / outH);
        u.uInputScreenPosToViewportScale.value.set(inputVP.screenPosToViewportScaleX, inputVP.screenPosToViewportScaleY);
        u.uInputScreenPosToViewportBias.value.set(inputVP.screenPosToViewportBiasX, inputVP.screenPosToViewportBiasY);
        u.uInputBilinearMin.value.set(inputVP.uvBilinearMinX, inputVP.uvBilinearMinY);
        u.uInputBilinearMax.value.set(inputVP.uvBilinearMaxX, inputVP.uvBilinearMaxY);
        u.uPrevOutputBufferUVMin.value.set(
            inputVP.uvBilinearMinX - inputVP.invExtentX,
            inputVP.uvBilinearMinY - inputVP.invExtentY
        );
        u.uPrevOutputBufferUVMax.value.set(
            inputVP.uvBilinearMaxX + inputVP.invExtentX,
            inputVP.uvBilinearMaxY + inputVP.invExtentY
        );

        // Transforms.
        setTransform(
            u.uInputPixelPosToScreenPos,
            composeTransform(addTransform(identityTransform(), 0.5), texelPosToScreenPos(0, 0, inW, inH))
        );
        setTransform(
            u.uInputPixelPosToReprojectScreenPos,
            composeTransform(
                addTransform(subTransform(identityTransform(), 0), 0.5),
                composeTransform(
                    { sx: 1 / inW, sy: 1 / inH, bx: 0, by: 0 },
                    VIEWPORT_UV_TO_SCREEN_POS
                )
            )
        );
        // Both guide viewports have the same extent, so UE derives the same
        // ScreenPosition->TextureUV transform for the previous and the
        // resurrection guide (TemporalSuperResolution.cpp:2666-2673).
        const screenPosToGuideBufferUV = composeTransform(SCREEN_POS_TO_VIEWPORT_UV, {
            sx: 1, sy: 1, bx: 0, by: 0
        });
        setTransform(u.uScreenPosToPrevHistoryBufferUV, screenPosToGuideBufferUV);
        // Must be a raw {sx, sy, bx, by}: the uniform wrapper has no `sx`, so
        // passing it wrote NaN and the whole resurrection reprojection sampled
        // garbage.
        setTransform(u.uScreenPosToResurrectionGuideBufferUV, screenPosToGuideBufferUV);
        // Compose raw ScreenTransform values (not the uniform wrappers).
        const historyPixelToViewportUV = {
            sx: 1 / histW,
            sy: 1 / histH,
            bx: 0.5 / histW,
            by: 0.5 / histH
        };
        const viewportUVToInputPPCo = {
            sx: inW,
            sy: inH,
            bx: this.u.uInputJitter.value.x,
            by: this.u.uInputJitter.value.y
        };
        setTransform(u.uHistoryPixelPosToViewportUV, historyPixelToViewportUV);
        setTransform(
            u.uHistoryPixelPosToScreenPos,
            composeTransform(historyPixelToViewportUV, VIEWPORT_UV_TO_SCREEN_POS)
        );
        setTransform(u.uViewportUVToInputPPCo, viewportUVToInputPPCo);
        setTransform(
            u.uHistoryPixelPosToInputPPCo,
            composeTransform(historyPixelToViewportUV, viewportUVToInputPPCo)
        );
        setTransform(
            u.uDispatchThreadToHistoryPixelPos,
            composeTransform(
                dispatchThreadIdToViewportUV(0, 0, outW, outH),
                viewportUVToTexelPos(0, 0, histW, histH)
            )
        );

        u.uInputPixelVelocityToScreenVelocity.value.set(
            u.uInputPixelPosToScreenPos.value.value.x,
            u.uInputPixelPosToScreenPos.value.value.y
        );
        u.uScreenVelocityToInputPixelVelocity.value.set(
            1 / u.uInputPixelPosToScreenPos.value.value.x,
            1 / u.uInputPixelPosToScreenPos.value.value.y
        );

        // History slice layout.
        const sliceScaleV = 1 / F;
        u.uHistorySliceScaleV.value = sliceScaleV;
        u.uPrevHistorySliceOffsetV.value = this.prevSliceIndex * sliceScaleV;
        u.uCurrentHistorySliceOffsetV.value = this.currentSliceIndex * sliceScaleV;
        u.uResHistorySliceOffsetV.value = this.resSliceIndex * sliceScaleV;
        u.uCurrentHistorySlicePixelY.value = this.currentSliceIndex * histH;
        u.uPrevHistoryBilinearMin.value.set(0.5 / histW, (this.prevSliceIndex * histH + 0.5) / (histH * F));
        u.uPrevHistoryBilinearMax.value.set((histW - 0.5) / histW, ((this.prevSliceIndex + 1) * histH - 0.5) / (histH * F));

        u.uGuideSliceScaleV.value = sliceScaleV;
        u.uPrevGuideSliceOffsetV.value = this.prevSliceIndex * sliceScaleV;
        u.uResGuideSliceOffsetV.value = this.resSliceIndex * sliceScaleV;
        u.uPrevGuideSlicePixelY.value = this.prevSliceIndex * inH;
        u.uResGuideSlicePixelY.value = this.resSliceIndex * inH;
        u.uCurrentGuideSlicePixelY.value = this.currentSliceIndex * inH;
        u.uPrevGuideBilinearMin.value.set(0.5 / inW, (this.prevSliceIndex * inH + 0.5) / (inH * F));
        u.uPrevGuideBilinearMax.value.set((inW - 0.5) / inW, ((this.prevSliceIndex + 1) * inH - 0.5) / (inH * F));
        u.uResGuideBilinearMin.value.set(0.5 / inW, (this.resSliceIndex * inH + 0.5) / (inH * F));
        u.uResGuideBilinearMax.value.set((inW - 0.5) / inW, ((this.resSliceIndex + 1) * inH - 0.5) / (inH * F));

        const reprojSlices = this.frameStorageCount > 1 ? 2 : 1;
        u.uReprojGuideSliceScaleV.value = 1 / reprojSlices;
        u.uPrevReprojGuideOffsetV.value = 0;
        u.uResReprojGuideOffsetV.value = 1 / reprojSlices;
        u.uPrevReprojGuideBilinearMin.value.set(0.5 / inW, 0.5 / (inH * reprojSlices));
        u.uPrevReprojGuideBilinearMax.value.set((inW - 0.5) / inW, (inH - 0.5) / (inH * reprojSlices));
        u.uResReprojGuideBilinearMin.value.set(0.5 / inW, (inH + 0.5) / (inH * reprojSlices));
        u.uResReprojGuideBilinearMax.value.set((inW - 0.5) / inW, (2 * inH - 0.5) / (inH * reprojSlices));

        // History update constants (C++:3200-3227).
        const outToHist = histW / outW;
        const outToHistSq = outToHist * outToHist;
        const outToInput = inW / outW;
        const outToInputSq = outToInput * outToInput;
        const maxHistorySampleCount = Math.min(32, Math.max(8, cfg.historySampleCount));
        u.uMaxHistorySampleCount.value = maxHistorySampleCount;
        u.uHistorySampleCount.value = maxHistorySampleCount / outToHistSq;
        u.uHistoryHisteresis.value = 1 / (maxHistorySampleCount / outToHistSq);
        u.uWeightClampingRejection.value =
            1 - (cfg.shadingRejectionSampleCount / outToHistSq) * u.uHistoryHisteresis.value;
        u.uWeightClampingPixelSpeedAmplitude.value = Math.min(
            1,
            Math.max(0, 1 - cfg.velocityWeightClampingSampleCount * u.uHistoryHisteresis.value)
        );
        u.uInvWeightClampingPixelSpeed.value = 1 / (cfg.velocityWeightClampingPixelSpeed * outToHist);
        u.uInputToHistoryFactor.value = histW / inW;
        u.uTheoricBlendFactor.value = 1 / (1 + maxHistorySampleCount / outToInputSq);
        u.uOutputToHistoryResolutionFractionSquare.value = outToHistSq;

        // Rejection constants.
        const refreshCap =
            this.deltaSeconds > 0 && cfg.flickeringAdjustToFrameRate
                ? this.deltaSeconds * cfg.flickeringFrameRateCap
                : 1;
        const flickeringPeriod = cfg.flickering ? cfg.flickeringPeriod / Math.max(refreshCap, 1) : 0;
        u.uFlickeringFramePeriod.value = flickeringPeriod;
        u.uInvFlickeringMaxParallaxVelocity.value =
            1 / (refreshCap * cfg.flickeringMaxParallaxVelocity * (inW / 1920));
        u.uTotalVariationInvThreshold.value.set(
            1 - Math.pow(1 - 0.05, flickeringPeriod),
            1 - Math.pow(1 - 0.05, 3 * flickeringPeriod)
        );
        u.uExposureOffsetFactor.value = Math.pow(2, Math.max(-20, Math.min(20, cfg.shadingRejectionExposureOffset)));
        u.uRejectShadingMode.value = cfg.shadingRejectionMode;
        // Thin geometry detection is compiled out: UE's default
        // `r.TSR.ThinGeometryDetection` is 0 (it is only auto-enabled by
        // `r.Nanite.Foliage`), and the GBuffer-driven coverage producer has no
        // equivalent here.  The shader therefore takes the same path as UE with
        // DIM_THIN_GEOMETRY_DETECTION=0 (black dummy thin-geometry texture).
        u.uThinGeometryAffectMoireError.value = 0;
        u.uReprojectionFieldAntiAliasVelocityThreshold.value = Math.pow(
            Math.max(cfg.reprojectionFieldAntiAliasPixelSpeed / outToInput, 1 / 64),
            2
        );
        u.uSupportsReprojectionField.value = cfg.reprojectionField ? 1 : 0;
        u.uSupportsResurrection.value =
            cfg.resurrection && this.frameStorageCount > 1 && this.historyValid &&
            this.resSliceIndex !== this.prevSliceIndex ? 1 : 0;
        u.uSupportsFlickering.value = cfg.flickering ? 1 : 0;
        u.uSupportsThinGeometry.value = 0;
        u.uCameraCut.value = this.historyValid ? 0 : 1;
        u.uFrameIndex.value = this.frameIndex;
        u.uFrameIndexMod8.value = this.frameIndex % 8;
    }

    // -----------------------------------------------------------------
    // Matrices / jitter (called from the pipeline before-callback)
    // -----------------------------------------------------------------

    private advanceRing(): void {
        if (!this.historyValid) {
            this.accumulatedFrameCount = 0;
            this.lastFrameRollingIndex = 0;
            this.prevSliceIndex = 0;
            this.resSliceIndex = 0;
            this.currentSliceIndex = 0;
            this.currentRollingIndex = 0;
        } else {
            this.currentRollingIndex = this.sequence.increment(this.lastFrameRollingIndex);
            this.prevSliceIndex = this.sequence.rollingToSlice(this.lastFrameRollingIndex);
            this.resSliceIndex = this.sequence.rollingToSlice(
                this.sequence.resurrectionRollingIndex(
                    this.accumulatedFrameCount,
                    this.lastFrameRollingIndex
                )
            );
            this.currentSliceIndex = this.sequence.rollingToSlice(this.currentRollingIndex);
        }
    }

    /** Called by the ViewRenderManager right before RenderPipeline.render(). */
    beginFrame(renderer: any): void {
        const size = renderer.getDrawingBufferSize(sizeScratch);
        const scale = Math.max(0.1, Math.min(1, this.config.screenPercentage / 100));
        this.prepareFrameMatrices(Math.floor(size.x), Math.floor(size.y), scale);
    }

    private prepareFrameMatrices(width: number, height: number, scale: number): void {
        this.advanceRing();
        const camera = this.camera as any;
        camera.updateProjectionMatrix();
        const cleanProjection = camera.projectionMatrix.clone() as Matrix4;
        this.originalProjection.copy(cleanProjection);
        const view = camera.matrixWorldInverse.clone() as Matrix4;
        const camPos = new Vector3().setFromMatrixPosition(camera.matrixWorld);

        const curVP = new Matrix4().multiplyMatrices(cleanProjection, view);
        this.currentVP.copy(curVP);

        if (!this.historyValid) {
            this.u.uClipToPrevClip.value.identity();
            this.u.uRotationalClipToPrevClip.value.identity();
            this.u.uScreenToTranslatedWorld.value.identity();
            this.u.uPrevScreenToTranslatedWorld.value.identity();
            this.u.uPreViewTranslationOffset.value.set(0, 0, 0);
        } else {
            const clipToPrev = new Matrix4()
                .multiplyMatrices(this.previousVP, new Matrix4().copy(curVP).invert());
            this.u.uClipToPrevClip.value.copy(clipToPrev);

            const rotView = view.clone();
            rotView.elements[12] = 0;
            rotView.elements[13] = 0;
            rotView.elements[14] = 0;
            const prevRotView = this.previousView.clone();
            prevRotView.elements[12] = 0;
            prevRotView.elements[13] = 0;
            prevRotView.elements[14] = 0;
            const rotVP = new Matrix4()
                .multiplyMatrices(this.previousProjection, prevRotView)
                .multiply(new Matrix4().copy(rotView).invert())
                .multiply(new Matrix4().copy(cleanProjection).invert());
            this.u.uRotationalClipToPrevClip.value.copy(rotVP);

            // ScreenToTranslatedWorld = inverse(rotView * projection).
            const screenToWorld = new Matrix4()
                .multiplyMatrices(rotView, cleanProjection)
                .invert();
            const prevScreenToWorld = new Matrix4()
                .multiplyMatrices(prevRotView, this.previousProjection)
                .invert();
            this.u.uScreenToTranslatedWorld.value.copy(screenToWorld);
            this.u.uPrevScreenToTranslatedWorld.value.copy(prevScreenToWorld);
            this.u.uPreViewTranslationOffset.value
                .copy(this.previousCameraPosition)
                .sub(camPos);

            // Resurrection clip (C++:2367-2379), when the ring has another frame.
            if (
                this.config.resurrection &&
                this.resSliceIndex !== this.prevSliceIndex &&
                this.sliceViews[this.resSliceIndex] != null
            ) {
                const resView = this.sliceViews[this.resSliceIndex];
                const resProj = this.sliceProjections[this.resSliceIndex];
                const clipToRes = new Matrix4()
                    .multiplyMatrices(resProj, resView)
                    .multiply(new Matrix4().copy(view).invert())
                    .multiply(new Matrix4().copy(cleanProjection).invert());
                this.u.uClipToResurrectionClip.value.copy(clipToRes);

                // ResurrectionJacobian* (C++:2994-3001): row-vector M row 0/1.
                const m = clipToRes.elements;
                const s2p = new Vector2(this.inW / 2, this.inH / 2);
                const p2s = new Vector2(2 / this.inW, 2 / this.inH);
                const mulX = new Vector2(-s2p.x * m[0] * p2s.x, -s2p.y * m[4] * p2s.x);
                const addX = new Vector2(s2p.x * p2s.x, s2p.y * p2s.x);
                const mulY = new Vector2(-s2p.x * m[1] * p2s.y, -s2p.y * m[5] * p2s.y);
                const addY = new Vector2(s2p.x * p2s.y, s2p.y * p2s.y);
                this.u.uResurrectionJacobianXMul.value.copy(mulX);
                this.u.uResurrectionJacobianXAdd.value.copy(addX);
                this.u.uResurrectionJacobianYMul.value.copy(mulY);
                this.u.uResurrectionJacobianYAdd.value.copy(addY);
            }
        }

        // Store this frame's matrices into the ring slot.
        if (this.sliceViews[this.currentSliceIndex] == null) {
            this.sliceViews[this.currentSliceIndex] = new Matrix4();
            this.sliceProjections[this.currentSliceIndex] = new Matrix4();
        }
        this.sliceViews[this.currentSliceIndex].copy(view);
        this.sliceProjections[this.currentSliceIndex].copy(cleanProjection);

        // Jitter (r.TemporalAASamples=8 box-muller halton): input pixels.
        // Sign convention (SceneVisibility.cpp:5447-5450): UE keeps
        // View.TemporalJitterPixels = (Jx, Jy) and jitters the projection by
        // (Jx*2/W, -Jy*2/H), i.e. the rendered content moves RIGHT by Jx and
        // DOWN by Jy pixels, so the unjittered sample for pixel X is found at
        // X + J — which is what ViewportUVToInputPPCo's "+ InputJitter" and
        // uInputJitter below assume.  three's setViewOffset(+offset) moves the
        // content LEFT/UP instead, so the offset must be negated to reproduce
        // UE's direction (with a positive offset the history reprojection was
        // misaligned by 2x the jitter every frame).
        const jitter = JITTER_SEQUENCE[this.jitterIndex % JITTER_SEQUENCE.length];
        this.u.uInputJitter.value.set(jitter.x, jitter.y);
        const inverseScale = scale > 0 ? 1 / scale : 1;
        camera.setViewOffset(width, height, -jitter.x * inverseScale, -jitter.y * inverseScale, width, height);
    }

    /** Called by the ViewRenderManager right after RenderPipeline.render(). */
    endFrame(): void {
        const camera = this.camera as any;
        camera.clearViewOffset();
        this.jitterIndex = (this.jitterIndex + 1) % JITTER_SEQUENCE.length;
        this.previousProjection.copy(this.originalProjection);
        this.previousView.copy((this.camera as any).matrixWorldInverse);
        this.previousVP.multiplyMatrices(this.previousProjection, this.previousView);
        this.previousCameraPosition.setFromMatrixPosition((this.camera as any).matrixWorld);
        this.frameIndex++;
    }

    // -----------------------------------------------------------------
    // Frame update (all compute passes)
    // -----------------------------------------------------------------

    override updateBefore({ renderer }: any): void {
        if (renderer == null) {
            return;
        }
        // UE evaluates TSR once per view frame.  The node's updateBefore is
        // reached once per *rendered graph that samples the TSR output*: when
        // several downstream taps re-render a graph containing our texture
        // node (output composite, lens flare, local exposure, bloom intensity
        // ...), each RTT re-runs its inner material's updateBefore list, so
        // the whole 17-kernel chain ran twice per frame (34 computes measured
        // in the live loop).  frameIndex advances exactly once per VRM frame
        // (endFrame), so it is the identity of the frame being evaluated.
        if (this.lastEvaluatedFrame === this.frameIndex) {
            return;
        }
        this.lastEvaluatedFrame = this.frameIndex;

        const now = typeof performance !== "undefined" ? performance.now() : 0;
        if (this.lastFrameTime > 0) {
            this.deltaSeconds = Math.max(0, (now - this.lastFrameTime) / 1000);
        }
        this.lastFrameTime = now;

        const size = renderer.getDrawingBufferSize(sizeScratch);
        const scale = Math.max(0.1, Math.min(1, this.config.screenPercentage / 100));

        // Tile kernels exchange 3×3 stages through workgroup memory.  With the
        // adapter's 32 KiB limit a 16×16 tile fits every kernel (the energy
        // kernel tops out at 27.8 KiB with a 14×14 tile); on devices capped at
        // the WebGPU default of 16 KiB, 10×10 keeps every kernel under it.
        const storageLimit =
            (renderer.backend?.device?.limits?.maxComputeWorkgroupStorageSize as number | undefined) ??
            16384;
        const main = storageLimit >= 32768 ? 16 : 10;
        const stat = storageLimit >= 32768 ? 14 : 10;
        const moire = storageLimit >= 32768 ? 20 : 10;
        if (main !== this.tileMain || stat !== this.tileStat || moire !== this.tileMoire) {
            this.tileMain = main;
            this.tileStat = stat;
            this.tileMoire = moire;
            this.historyValid = false;
            this.buildKernels();
        }

        const maxTextureSize =
            (renderer.backend?.device?.limits?.maxTextureDimension2D as number | undefined) ?? 8192;
        this.ensureSizes(Math.floor(size.x), Math.floor(size.y), scale, maxTextureSize);
        this.ensureAtomicCapacity();

        // Captured before updateFrameUniforms: ensureSizes/ensureAtomicCapacity
        // invalidate the history when the resource set changed.
        const historyInvalid = this.historyValid === false;
        this.updateFrameUniforms();

        this.rendererState = resetRendererState(renderer, this.rendererState);
        const dispatch = (kernel: any): void => {
            if (kernel == null) return;
            try {
                renderer.compute(kernel, [Math.ceil(this.inW / 8), Math.ceil(this.inH / 8), 1]);
            } catch (e) {
                console.error("[TSR] kernel build/dispatch failed:", kernel.name || kernel.names || "(chain)", e, e && e.stackTrace ? JSON.stringify(e.stackTrace).slice(0, 4000) : "");
                throw e;
            }
        };
        const dispatchTile = (kernel: any, t: number): void => {
            if (kernel == null) return;
            try {
                renderer.compute(kernel, [
                    Math.max(1, Math.ceil(this.inW / t)),
                    Math.max(1, Math.ceil(this.inH / t)),
                    1
                ]);
            } catch (e) {
                console.error("[TSR] tile kernel failed:", kernel.name || "(tile)", e);
                throw e;
            }
        };
        const dispatchOut = (kernel: any): void => {
            if (kernel == null) return;
            try {
                renderer.compute(kernel, [Math.ceil(this.outW / 8), Math.ceil(this.outH / 8), 1]);
            } catch (e) {
                console.error("[TSR] kernel failed:", kernel.name || "(out)", e);
                throw e;
            }
        };
        const dispatchHist = (kernel: any): void => {
            if (kernel == null) return;
            try {
                renderer.compute(kernel, [Math.ceil(this.histW / 8), Math.ceil(this.histH / 8), 1]);
            } catch (e) {
                console.error("[TSR] kernel failed:", kernel.name || "(hist)", e);
                throw e;
            }
        };

        const k = this.kernels;
        const cfg = this.config;

        // First frame after (re)allocation: zero the temporal set before any
        // history sample (see buildZeroTextures).
        if (historyInvalid) {
            const F = this.frameStorageCount;
            const grid = (kernel: any, w: number, h: number): void => {
                if (kernel == null) return;
                renderer.compute(kernel, [
                    Math.max(1, Math.ceil(w / 8)),
                    Math.max(1, Math.ceil(h / 8)),
                    1
                ]);
            };
            grid(k.resetA, this.inW, this.inH * Math.max(F, 2));
            grid(k.resetB, this.histW, this.histH * F);
            grid(k.resetC, Math.ceil(this.inW / 2), Math.ceil(this.inH / 2));
        }

        if (cfg.flickering) dispatch(k.luma);
        dispatch(k.clear);
        dispatch(k.dilate);
        dispatch(k.decimate);
        dispatch(k.prepare);
        dispatch(k.exposed);
        // Chain A: C2+Stat in one lane pass over a radius-4 dependency (valid
        // 24x24), then the median/clamp tail as a tile pass (radius 2) that
        // also produces the per-pixel resurrection-worthiness flag.
        if (cfg.flickering) {
            dispatchTile(k.moireC2, this.tileMoire);
            dispatchTile(k.moireStat, this.tileMoire);
            dispatchTile(k.moireMedianMax, this.tileMoire);
            dispatchTile(k.moireFinal, this.tileMoire);
        }
        dispatchTile(k.rejLaneStat, 24);
        dispatchTile(k.rejFinalA, this.tileMain);
        if (cfg.resurrection && this.u.uSupportsResurrection.value > 0) {
            dispatchTile(k.rejC2B, this.tileMain);
            dispatchTile(k.rejStatB, this.tileStat);
            dispatchTile(k.rejFinalB, this.tileMain);
        }
        dispatch(k.guide);
        if (cfg.rejectionAntiAliasingQuality > 0) dispatch(k.spatialAA);
        // The update writes the *other* atlas (parity 0: A -> B), and Resolve
        // must read what this frame just wrote — UE binds the UpdateHistory UAV
        // as UpdateHistoryOutputTexture in the same frame.  Pairing the resolve
        // with the source atlas would output the previous frame's history.
        const updateAtoB = this.historyParity === 0;
        dispatchHist(updateAtoB ? k.updateAToB : k.updateBToA);
        if (this.histW !== this.outW || this.histH !== this.outH) {
            dispatchOut(updateAtoB ? k.resolveB : k.resolveA);
        }
        this.historyParity ^= 1;

        restoreRendererState(renderer, this.rendererState);

        // Bookkeeping for the next frame.
        this.accumulatedFrameCount = this.historyValid
            ? Math.min(this.accumulatedFrameCount + 1, this.sequence.rollingCount())
            : 1;
        this.lastFrameRollingIndex = this.currentRollingIndex;
        this.historyValid = true;
    }

    override setup(builder: any): any {
        const context = builder.context;
        // The TSR passes read the scene pass colour/depth/velocity inside
        // compute kernels, which are dispatched manually and therefore are not
        // graph dependencies.  Reference the pass colour with a zero weight so
        // three registers the PassNode as a sequential node and renders the
        // scene before this node's updateBefore runs (otherwise the pass would
        // never render when no other effect samples it).
        return vec4(
            this.outputNode.rgb.add(this.colorNode.rgb.mul(0)),
            1
        );
    }

    override dispose(): void {
        for (const key of Object.keys(this.tex)) {
            if (key === "staging") continue;
            (this.tex as any)[key]?.dispose?.();
        }
        for (const key of Object.keys(this.staging)) {
            (this.staging as any)[key]?.dispose?.();
        }
        super.dispose();
    }
}

// ---------------------------------------------------------------------------
// Local helpers
// ---------------------------------------------------------------------------

const u2 = (v: any): Vector2 => v;

const setTransform = (uniformTransform: any, t: any): void => {
    uniformTransform.value.value.set(t.sx, t.sy, t.bx, t.by);
};

/** Factory matching the atmosphere package's TAA factory signature. */
export function temporalSuperResolution(
    colorNode: any,
    depthNode: any,
    velocityNode: any,
    camera: Camera
): TemporalSuperResolutionNode {
    return new TemporalSuperResolutionNode(colorNode, depthNode, velocityNode, camera);
}
