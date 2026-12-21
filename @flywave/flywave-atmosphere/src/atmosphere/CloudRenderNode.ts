// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

import {
    dot,
    float,
    floor,
    Fn,
    If,
    int,
    ivec2,
    Loop,
    max,
    min,
    mix,
    mrt,
    not,
    positionGeometry,
    screenCoordinate,
    screenUV,
    sqrt,
    struct,
    texture,
    uniform,
    uniformTexture,
    vec2,
    vec3,
    vec4
} from "three/tsl";
import {
    type NodeBuilder,
    type NodeFrame,
    type Renderer,
    type Texture,
    type TextureNode,
    HalfFloatType,
    LinearFilter,
    Matrix4,
    NodeMaterial,
    NodeUpdateType,
    QuadMesh,
    RendererUtils,
    RenderTarget,
    Vector2,
    Vector3
} from "three/webgpu";

import { CascadedShadowMaps } from "../clouds/CascadedShadowMaps";
import { type CloudLayerLike, CloudLayers } from "../clouds/CloudLayer";
import {
    acquireCloudShadowAtlas,
    type CloudShadowSource,
    linkCloudShadow,
    unlinkCloudShadow
} from "../clouds/cloudShadowBinding";
import { cloudShadowWindowFar } from "../clouds/cloudShadowWindow";
import { CloudTextures } from "../clouds/CloudTextures";
import { createCloudRenderer } from "../clouds/cloudTsl";
import { CloudUniforms } from "../clouds/CloudUniforms";
import {
    clampShadowCascadeCount,
    DEFAULT_SHADOW_MAP_SIZE,
    lightShaftIterations,
    type QualityPreset,
    qualityPresets,
    snapShadowMapSize
} from "../clouds/QualityPresets";
import { ShapeDetailOverride } from "../clouds/ShapeDetailOverride";
import { isGroundBounceActive } from "../clouds/sunPenumbra";
import { cloudUpscaleJitter, snapUpscaleBlock, upscalePhaseCount } from "../clouds/temporalUpscale";
import {
    computeCloudReprojectionMatrices,
    jitterReprojectionMatrix
} from "../clouds/viewReprojection";
import { resolveResourceUrl } from "../resourceResolver";
import { inverseProjectionMatrix } from "../tsl/accessors";
import { finiteOr, finiteScalarOr } from "../tsl/math";
import { TempNode, type Node } from "../tsl/node";
import { outputTexture } from "../tsl/OutputTextureNode";
import { convertToTexture } from "../tsl/RenderTargetNode";
import { stbn, stbnFrameUniform, stbnTexture } from "../tsl/STBNTextureNode";
import { depthToViewZ } from "../tsl/transformations";
import { isWebGPU } from "../tsl/utils";
import { getAtmosphereContext } from "./AtmosphereContext";
import { FLOAT_MAX, HALF_FLOAT_MAX } from "./ShadowLengthNode/common";

const SHADOW_CASCADE_COUNT = 3;
const SHADOW_MAX_FAR = 100000;
// Upper bound of the dynamic shadow window. Beyond it the far ground keeps no
// cloud shadow instead of one smeared by kilometre-scale texels.
const SHADOW_WINDOW_MAX_FAR = 500000;
// Cloud shell thickness the window shear margin must also cover.
const SHADOW_CLOUD_THICKNESS = 2000;

const _varianceGamma = uniform(2.0);
const _shadowVarianceGamma = uniform(1.0);

const _neighborOffsets9 = [
    [-1, -1],
    [-1, 0],
    [-1, 1],
    [0, -1],
    [0, 0],
    [0, 1],
    [1, -1],
    [1, 0],
    [1, 1]
];

const _getClosestFragment = Fn(([velocityTex, coord]: any) => {
    // 9-tap neighborhood, nearest fragment: r holds the ray distance to the
    // fragment (larger = farther), so the MINIMUM is the closest one. Its
    // velocity drives the history lookup, as in the reference
    // cloudsResolve.frag getClosestFragment (neighbor.r < result.r).
    const result = velocityTex.load(coord).toVar();
    for (const [x, y] of _neighborOffsets9) {
        if (x === 0 && y === 0) continue;
        const neighbor = velocityTex.load(coord.add(ivec2(x, y))).toConst();
        result.assign(neighbor.r.lessThan(result.r).select(neighbor, result));
    }
    return result;
});

const _varianceOffsets8 = [
    [-1, -1],
    [-1, 1],
    [1, -1],
    [1, 1],
    [1, 0],
    [0, -1],
    [0, 1],
    [-1, 0]
];

const _clipAABBResolve = Fn(([cur, hist, minC, maxC]: any) => {
    const pClip = maxC.rgb.add(minC.rgb).mul(0.5).toConst();
    const eClip = maxC.rgb.sub(minC.rgb).mul(0.5).add(1e-7);
    const vClip = hist.sub(vec4(pClip, cur.a)).toConst();
    const vUnit = vClip.xyz.div(eClip);
    const absUnit = vUnit.abs().toConst();
    const maxUnit = max(absUnit.x, absUnit.y, absUnit.z).toConst();
    return maxUnit.greaterThan(1).select(vec4(pClip, cur.a).add(vClip.div(maxUnit)), hist);
});

const _varianceClippingResolve = Fn(([inputNode, coord, current, history, gamma]: any) => {
    const moment1 = current.toVar();
    const moment2 = current.pow2().toVar();
    for (const [x, y] of _varianceOffsets8) {
        const neighbor = inputNode.load(coord.add(ivec2(x, y))).toConst();
        moment1.addAssign(neighbor);
        moment2.addAssign(neighbor.pow2());
    }
    const N = _varianceOffsets8.length + 1;
    const mean = moment1.div(N).toConst();
    const g = gamma ?? _varianceGamma;
    const variance = sqrt(moment2.div(N).sub(mean.pow2()).max(0)).mul(g).toConst();
    const minColor = mean.sub(variance).toConst();
    const maxColor = mean.add(variance).toConst();
    return _clipAABBResolve(mean.clamp(minColor, maxColor), history, minColor, maxColor);
});

/**
 * Fragment graph of the temporal resolve pass: its two MRT attachments, `color`
 * and `shadowLength`.
 *
 * Both attachments reproject the low-res buffers with the same closest-fragment
 * velocity, so ONE closure resolves both and the 9-read neighbourhood search
 * runs once. (Two separate closures used to run it twice, and the colour one
 * also carried a shadow-length resolve it never returned: 48 texture reads per
 * pixel where 29 suffice — 0.4 ms of a 19.6 ms frame at 2560×1440.)
 *
 * `block` is the low-res block size (BLOCK in _buildFragmentNodes). Above 1 only
 * the block's current pixel takes the new sample and the others keep their
 * history; with 1 every pixel is current and the history is blended in.
 */
export const createCloudResolveNodes = (
    nodes: {
        lowResNode: any;
        velocityLowResNode: any;
        shadowLengthLowResNode: any;
        historyNode: any;
        historyShadowLengthNode: any;
    },
    isCurrentPixel: () => any,
    block: number
): { color: any; shadowLength: any } => {
    const resolveResult = struct({ color: "vec4", shadowLength: "float" }, "CloudResolveResult");
    const resolved = Fn(() => {
        const lowCoord = ivec2(
            screenCoordinate.x.floor().div(block).floor(),
            screenCoordinate.y.floor().div(block).floor()
        );

        const currentColor = nodes.lowResNode.load(lowCoord);
        const currentShadowLen = nodes.shadowLengthLowResNode.load(lowCoord).r.toVar();

        const result = currentColor.toVar();
        const resultShadowLen = currentShadowLen.toVar();

        const resolveFromHistory = () => {
            // 9-tap neighbourhood, nearest fragment: its velocity drives the
            // history lookup of BOTH attachments.
            const velocityData = _getClosestFragment(nodes.velocityLowResNode, lowCoord);
            const velocity = velocityData.yz;
            const prevUv = screenUV.sub(velocity);

            const inBounds = prevUv.x
                .greaterThanEqual(0)
                .and(prevUv.x.lessThanEqual(1))
                .and(prevUv.y.greaterThanEqual(0))
                .and(prevUv.y.lessThanEqual(1));

            If(inBounds, () => {
                const historyColor = texture(nodes.historyNode, prevUv);
                const historyShadowLen = texture(nodes.historyShadowLengthNode, prevUv).r;

                const clipped = _varianceClippingResolve(
                    nodes.lowResNode,
                    lowCoord,
                    currentColor,
                    historyColor
                );
                const shadowClipped = _varianceClippingResolve(
                    nodes.shadowLengthLowResNode,
                    lowCoord,
                    vec4(currentShadowLen, float(0), float(0), float(1)),
                    vec4(historyShadowLen, float(0), float(0), float(1))
                );

                // The history is a persistent buffer read bilinearly: one
                // non-finite texel in it turns into NaN here (an Inf history
                // gives vClip / maxUnit = Inf / Inf) and is handed on to the
                // neighbours frame by frame; the overlay composite would then
                // write non-finite colour over sky and ground alike. Fall back
                // to the current sample, which rewrites the texel with a finite
                // value. Finite history resolves exactly as before.
                const colorResolved = finiteOr(clipped, vec4(HALF_FLOAT_MAX), currentColor);
                const shadowLenResolved = finiteScalarOr(
                    shadowClipped.r,
                    float(HALF_FLOAT_MAX),
                    currentShadowLen
                );

                if (block > 1) {
                    // Reference cloudsResolve.frag `temporalUpscale`: the
                    // clipped history as it is. A blend toward `currentColor`
                    // here folds part of the block's ONE current texel —
                    // sampled up to a block diagonal away from the pixel it
                    // lands on — into the other pixels every frame.
                    result.assign(colorResolved);
                    resultShadowLen.assign(shadowLenResolved);
                } else {
                    // Full-resolution render: every pixel is current, light
                    // temporal accumulation (reference `temporalAntialiasing`).
                    const temporalAlpha = float(0.1);
                    result.assign(mix(colorResolved, currentColor, temporalAlpha));
                    resultShadowLen.assign(mix(shadowLenResolved, currentShadowLen, temporalAlpha));
                }
            });
        };

        if (block > 1) {
            If(isCurrentPixel().not(), resolveFromHistory);
        } else {
            resolveFromHistory();
        }

        return resolveResult(result, resultShadowLen);
    })();

    return {
        color: resolved.get("color"),
        shadowLength: vec4(resolved.get("shadowLength"), float(0), float(0), float(0))
    };
};

const { resetRendererState, restoreRendererState } = RendererUtils;
const sizeScratch = /*#__PURE__*/ new Vector2();

/**
 * Bayer index of the n×n ordered-dither matrix for integer pixel coordinates
 * inside an n×n block: the phase at which that pixel displays the frame's
 * jittered sample. Node-side counterpart of bayerMatrix() in
 * clouds/temporalUpscale.ts, written with integer arithmetic only:
 * per bit level M₂(y, x) = 2·(x ⊕ y) + y with x ⊕ y = x + y − 2xy.
 */
const bayerIndexNode = (x: any, y: any, n: number): any => {
    const levels = Math.log2(n);
    const result = int(0).toVar();
    for (let level = 0; level < levels; level++) {
        const scale = int(2 ** level);
        const xb = x.div(scale).sub(x.div(scale.mul(2)).mul(2));
        const yb = y.div(scale).sub(y.div(scale.mul(2)).mul(2));
        const xor = xb.add(yb).sub(xb.mul(yb).mul(2));
        result.addAssign(
            xor
                .mul(2)
                .add(yb)
                .mul(int(4 ** (levels - 1 - level)))
        );
    }
    return result;
};

export class CloudRenderNode extends TempNode {
    static override get type(): string {
        return "CloudRenderNode";
    }

    _colorNode: Node<"vec4">;
    _depthNode: Node | null = null;
    private readonly _depthTexUniform = uniformTexture();
    _renderer: Renderer | null = null;

    onReady: (() => void) | null = null;

    private cloudTextures: CloudTextures | null = null;
    private readonly cloudUniforms = new CloudUniforms(new CloudLayers(CloudLayers.DEFAULT));
    // Runtime-tunable rendering switches (JS-side; drive RT sizing, jitter,
    // shadow TAA and shadow-length via CloudRenderNode logic, not uniforms).
    private m_temporalUpscale = true;
    private m_resolutionScale = 4;
    private m_shadowTemporalPass = true;
    private m_lightShafts = true;
    private m_quality: QualityPreset = "high";
    // Edge length in texels of every shadow map and of the ground-shadow atlas
    // tiles; owned by the quality preset (see setShadowMapSize).
    private m_shadowMapSize = DEFAULT_SHADOW_MAP_SIZE;
    private m_groundBounce = false;
    // Direct sun light a full ground cloud shadow retains (0..1). The lit
    // material's ambient term is far weaker than the skylight that really
    // fills a cloud shadow; without a floor the shadow reads black, most
    // visibly from the air where every shadow sits on sunlit ground.
    private m_groundShadowFloor = 0.35;
    // Receiver distance range (metres) over which ground cloud shadows fade
    // back to unshadowed ground: past it the cascade texels stop resolving
    // individual clouds and the harsh remnants read as blotches.
    private m_groundShadowFadeStart = 40000;
    private m_groundShadowFadeEnd = 150000;
    private cloudInitialized = false;
    private cloudRenderReady = false;
    // Config passed to setConfig() before textures finished loading
    // (cloudRenderReady == false). Applied at the end of ensureCloudInit so
    // user-supplied quality/parameters take effect over the "high" default.
    private pendingConfig: Record<string, unknown> | null = null;
    private readonly m_shapeDetailOverride = new ShapeDetailOverride();
    private renderCloudsFn: ((a: any, b: any, c: any) => any) | null = null;
    private shadowMarchFn: ((cascadeIndex?: number) => any) | null = null;
    // Virtual camera for the cloud-shadow cascade — used when the RTE camera's
    // near is pathologically large (orbital views) or when the dynamic window
    // far exceeds the default. See the guard in updateBefore's shadow section.
    private m_shadowVirtualCamera: any = null;

    private readonly cascadedShadowMaps = new CascadedShadowMaps({
        cascadeCount: SHADOW_CASCADE_COUNT,
        mapSize: new Vector2(DEFAULT_SHADOW_MAP_SIZE, DEFAULT_SHADOW_MAP_SIZE),
        maxFar: SHADOW_MAX_FAR,
        splitLambda: 0.6,
        fade: false
    });

    private readonly cloudResolveCountNode = uniform(0);
    private readonly cloudFrameNode = uniform(0);
    private readonly resolveTexelSize = uniform(new Vector2(1, 1));
    private readonly lowResTexelSize = uniform(new Vector2(1, 1));
    private readonly historyTexSize = uniform(new Vector2(1, 1));
    private readonly jitteredInverseProjection = uniform(new Matrix4());
    private readonly temporalJitter = uniform(new Vector2());
    private readonly viewReprojectionMatrix = uniform(new Matrix4());

    private frameIndex = 0;
    private prevFrameTime = 0;
    private readonly prevProjectionMatrix: Matrix4 = new Matrix4();
    private readonly prevViewMatrix: Matrix4 = new Matrix4();
    private hasPrevCamTransform = false;

    private readonly _tmpJitteredProj = new Matrix4();
    private readonly _tmpCurVP = new Matrix4();
    private readonly _tmpReprojection = new Matrix4();
    private readonly _tmpE2wRot = new Matrix4();
    private readonly _tmpSurfaceNormal = new Vector3();
    private readonly _tmpSunWorld = new Vector3();
    private readonly _tmpForwardECEF = new Vector3();
    private readonly _tmpPos = new Vector3();

    private prevCamX = 0;
    private prevCamY = 0;
    private prevCamZ = 0;
    private hasPrevCam = false;

    private readonly lowResRT: RenderTarget;
    private historyRT: RenderTarget;
    private resolveRT: RenderTarget;

    // Single MRT RT for all shadow cascades: count = CASCADES
    private readonly shadowMRT!: RenderTarget;
    private shadowResolvedMRT!: RenderTarget;
    private shadowHistoryMRT!: RenderTarget;

    // Ground-shadow atlas: all cascade shadows stacked in a single binding
    // (for AtmosphereLightNode). Shared with the atmosphere context, see
    // claimGroundShadowAtlas().
    private shadowArrayTexture!: RenderTarget;
    private shadowArrayNode!: TextureNode;

    private readonly lowResMaterial = new NodeMaterial();
    private readonly resolveMaterial = new NodeMaterial();
    private readonly shadowMaterial = new NodeMaterial();
    private readonly shadowResolveMaterial = new NodeMaterial();

    private _shadowResolveFrameCount = 0;
    private _cloudResolveFrameCount = 0;
    private _fragmentNodesBuilt = false;
    onTexturesSwapped?: () => void;

    private readonly mesh = new QuadMesh();
    private _rendererState?: RendererUtils.RendererState;

    private readonly lowResNode: TextureNode;
    private readonly velocityLowResNode: TextureNode;
    private readonly shadowLengthLowResNode: TextureNode;
    private readonly historyNode: TextureNode;
    private readonly historyShadowLengthNode: TextureNode;
    private readonly resolveNodeTex: TextureNode;
    private readonly compositeNode: TextureNode;
    private readonly compositeShadowLengthNode: TextureNode;
    private readonly shadowNodes: TextureNode[] = [];
    private readonly shadowHistoryNodes: TextureNode[] = [];

    private readonly _tmpAtlasOffset = new Vector3();
    private readonly prevShadowMatrices: Matrix4[] = [
        new Matrix4(),
        new Matrix4(),
        new Matrix4(),
        new Matrix4()
    ];

    /**
     * The cloud overlay of the most recently rendered frame (color + alpha).
     *
     * The resolve pass ping-pongs two buffers: after a pass, `historyRT` is
     * the buffer it has just written (the next pass reads it as history) and
     * `resolveRT` the one it will write next. Consumers re-bind the texture on
     * every swap (see `onTexturesSwapped`) and must get the frame just
     * rendered, so this is `historyRT`. (It used to return `resolveRT` — the
     * buffer of the NEXT frame — which only suits a consumer that re-binds one
     * frame late; none does.)
     */
    get overlayTexture(): Texture {
        return this.historyRT.texture;
    }

    get shadowTextures(): Texture[] {
        return Array.from(
            { length: SHADOW_CASCADE_COUNT },
            (_, i) => this.shadowResolvedMRT.textures[i]
        );
    }

    get shadowMatricesOut(): readonly Matrix4[] {
        return this.prevShadowMatrices;
    }

    get shadowIntervalsOut(): readonly Vector2[] {
        return this.cloudUniforms.shadowIntervals.map(u => u.value as Vector2);
    }

    /** Shadow length of the most recently rendered frame — see `overlayTexture`. */
    get shadowLengthTexture(): Texture {
        return this.historyRT.textures[1];
    }

    constructor(colorNode: Node<"vec4">, depthNode?: Node | null, renderer?: Renderer) {
        super("vec4");
        this.updateBeforeType = NodeUpdateType.FRAME;
        this._colorNode = colorNode;
        this._depthNode = depthNode ?? null;
        this._renderer = renderer ?? null;

        this.lowResMaterial.name = "Clouds [LowRes]";
        this.resolveMaterial.name = "Clouds [Resolve]";
        this.mesh.name = "Clouds";

        this.lowResRT = new RenderTarget(1, 1, {
            depthBuffer: false,
            type: HalfFloatType,
            count: 3
        });
        this.lowResRT.textures[0].name = "color";
        this.lowResRT.textures[0].minFilter = LinearFilter;
        this.lowResRT.textures[0].magFilter = LinearFilter;
        this.lowResRT.textures[1].name = "velocity";
        this.lowResRT.textures[1].minFilter = LinearFilter;
        this.lowResRT.textures[1].magFilter = LinearFilter;
        this.lowResRT.textures[2].name = "shadowLength";
        this.lowResRT.textures[2].minFilter = LinearFilter;
        this.lowResRT.textures[2].magFilter = LinearFilter;

        // 2-attachment MRT: color + shadowLength. Texture names MUST match mrt()
        // keys (MRTNode.setup matches by texture.name).
        this.resolveRT = new RenderTarget(1, 1, {
            depthBuffer: false,
            type: HalfFloatType,
            count: 2
        });
        this.resolveRT.textures[0].name = "color";
        this.resolveRT.textures[0].minFilter = LinearFilter;
        this.resolveRT.textures[0].magFilter = LinearFilter;
        this.resolveRT.textures[1].name = "shadowLength";
        this.resolveRT.textures[1].minFilter = LinearFilter;
        this.resolveRT.textures[1].magFilter = LinearFilter;

        this.historyRT = new RenderTarget(1, 1, {
            depthBuffer: false,
            type: HalfFloatType,
            count: 2
        });
        this.historyRT.textures[0].name = "color";
        this.historyRT.textures[0].minFilter = LinearFilter;
        this.historyRT.textures[0].magFilter = LinearFilter;
        this.historyRT.textures[1].name = "shadowLength";
        this.historyRT.textures[1].minFilter = LinearFilter;
        this.historyRT.textures[1].magFilter = LinearFilter;
        // Single MRT RT for all shadow cascades
        {
            const sz = this.m_shadowMapSize;
            this.shadowMRT = new RenderTarget(sz, sz, {
                depthBuffer: false,
                type: HalfFloatType,
                count: SHADOW_CASCADE_COUNT
            });
            this.shadowResolvedMRT = new RenderTarget(sz, sz, {
                depthBuffer: false,
                type: HalfFloatType,
                count: SHADOW_CASCADE_COUNT
            });
            this.shadowHistoryMRT = new RenderTarget(sz, sz, {
                depthBuffer: false,
                type: HalfFloatType,
                count: SHADOW_CASCADE_COUNT
            });
            for (let i = 0; i < SHADOW_CASCADE_COUNT; i++) {
                for (const rt of [this.shadowMRT, this.shadowResolvedMRT, this.shadowHistoryMRT]) {
                    rt.textures[i].name = `c${i}`;
                    rt.textures[i].minFilter = LinearFilter;
                    rt.textures[i].magFilter = LinearFilter;
                }
                this.shadowNodes.push(texture(this.shadowResolvedMRT.textures[i]));
                this.shadowHistoryNodes.push(texture(this.shadowHistoryMRT.textures[i]));
            }
        }

        // Combined shadow atlas: cascades stacked vertically (for AtmosphereLightNode).
        this.claimGroundShadowAtlas();

        this.shadowMaterial.name = "Clouds [Shadow]";

        this.lowResNode = outputTexture(this, this.lowResRT.textures[0]);
        this.velocityLowResNode = outputTexture(this, this.lowResRT.textures[1]);
        this.shadowLengthLowResNode = outputTexture(this, this.lowResRT.textures[2]);
        this.historyNode = texture(this.historyRT.texture);
        this.historyShadowLengthNode = texture(this.historyRT.textures[1]);
        this.resolveNodeTex = texture(this.resolveRT.texture);
        this.compositeNode = texture(this.resolveRT.texture);
        this.compositeShadowLengthNode = texture(this.resolveRT.textures[1]);

        if (renderer != null) {
            this.ensureCloudInit(renderer).catch((error: unknown) => {
                // eslint-disable-next-line no-console
                console.error("[CloudRenderNode] cloud init failed:", error);
            });
        }
    }

    // OPTIMIZATION: Include cloudRenderReady state in cache key.
    // Before: customCacheKey() returned this._colorNode.customCacheKey?.() ?? 0.
    //   When cloudRenderReady transitions from false→true (after async texture loading),
    //   setup() needs to rebuild fragment nodes, but the cache key didn't change,
    //   so the cached (pre-ready) shader was reused and clouds never rendered.
    // After: key = colorKey * 31 + (cloudRenderReady ? 1 : 0), forcing cache miss
    //   on the false→true transition.
    override customCacheKey(): number {
        const key = this._colorNode.customCacheKey?.() ?? 0;
        return key * 31 + (this.cloudRenderReady ? 1 : 0);
    }

    get uniforms(): CloudUniforms | null {
        return this.cloudInitialized ? this.cloudUniforms : null;
    }

    setConfig(
        config: Partial<{
            quality: QualityPreset;
            coverage: number;
            layers: CloudLayerLike[];
            scatteringCoefficient: number;
            absorptionCoefficient: number;
            scatterAnisotropy1: number;
            scatterAnisotropy2: number;
            scatterAnisotropyMix: number;
            accuratePhaseFunction: boolean;
            skyLightScale: number;
            groundBounceScale: number;
            groundBounce: boolean;
            powderScale: number;
            powderExponent: number;
            maxIterationCount: number;
            minStepSize: number;
            maxStepSize: number;
            maxRayDistance: number;
            perspectiveStepScale: number;
            minDensity: number;
            minExtinction: number;
            minTransmittance: number;
            maxIterationCountToSun: number;
            maxIterationCountToGround: number;
            minSecondaryStepSize: number;
            secondaryStepScale: number;
            shadowCascadeCount: number;
            maxShadowFilterRadius: number;
            hazeEnabled: boolean;
            hazeDensityScale: number;
            hazeExponent: number;
            hazeScatteringCoefficient: number;
            hazeAbsorptionCoefficient: number;
            localWeatherRepeat: number;
            localWeatherVelocity: [number, number];
            shapeRepeat: number;
            shapeVelocity: [number, number, number];
            shapeDetailRepeat: number;
            shapeDetailVelocity: [number, number, number];
            turbulenceRepeat: number;
            turbulenceDisplacement: number;
            sunAngularRadius: number;
            // ── Added for reference-implementation parity ──
            temporalUpscale: boolean;
            resolutionScale: number;
            accurateSunSkyLight: boolean;
            multiScatteringOctaves: number;
            turbulence: boolean;
            shapeDetail: boolean;
            lightShafts: boolean;
            shadowTemporalPass: boolean;
            shadowSplitMode: "uniform" | "logarithmic" | "practical";
            shadowSplitLambda: number;
            opticalDepthTailScale: number;
            groundShadowFloor?: number;
            groundShadowFade?: [number, number];
            inScatterSunMarch?: boolean;
        }>
    ): void {
        if (!this.cloudRenderReady) {
            // Cloud textures are still loading. Stash the config and apply it
            // once ensureCloudInit finishes, otherwise the user's quality
            // preset is silently lost (the "high" default would win).
            this.pendingConfig = config as Record<string, unknown>;
            return;
        }
        const u = this.cloudUniforms;

        if (config.quality != null) {
            this.m_quality = config.quality;
            u.applyQualityPreset(config.quality);
            this.setShadowMapSize(qualityPresets[config.quality].shadowMapSize);
            // The preset re-seeds the shadow-length march; the lightShafts
            // switch still decides whether that march runs at all.
            if (!this.m_lightShafts) u.maxShadowLengthIterationCount.value = 0;
        }
        if (config.coverage != null) u.coverage.value = config.coverage;
        if (config.scatteringCoefficient != null)
            u.scatteringCoefficient.value = config.scatteringCoefficient;
        if (config.absorptionCoefficient != null)
            u.absorptionCoefficient.value = config.absorptionCoefficient;
        if (config.scatterAnisotropy1 != null)
            u.scatterAnisotropy1.value = config.scatterAnisotropy1;
        if (config.scatterAnisotropy2 != null)
            u.scatterAnisotropy2.value = config.scatterAnisotropy2;
        if (config.scatterAnisotropyMix != null)
            u.scatterAnisotropyMix.value = config.scatterAnisotropyMix;
        if (config.accuratePhaseFunction != null)
            u.accuratePhaseFunction.value = config.accuratePhaseFunction ? 1 : 0;
        if (config.skyLightScale != null) u.skyLightScale.value = config.skyLightScale;
        if (config.groundBounceScale != null) u.groundBounceScale.value = config.groundBounceScale;
        if (config.powderScale != null) u.powderScale.value = config.powderScale;
        if (config.powderExponent != null) u.powderExponent.value = config.powderExponent;

        if (config.maxIterationCount != null) u.maxIterationCount.value = config.maxIterationCount;
        if (config.minStepSize != null) u.minStepSize.value = config.minStepSize;
        if (config.maxStepSize != null) u.maxStepSize.value = config.maxStepSize;
        if (config.maxRayDistance != null) u.maxRayDistance.value = config.maxRayDistance;
        if (config.perspectiveStepScale != null)
            u.perspectiveStepScale.value = config.perspectiveStepScale;
        if (config.minDensity != null) u.minDensity.value = config.minDensity;
        if (config.minExtinction != null) u.minExtinction.value = config.minExtinction;
        if (config.minTransmittance != null) u.minTransmittance.value = config.minTransmittance;

        if (config.maxIterationCountToSun != null)
            u.maxIterationCountToSun.value = config.maxIterationCountToSun;
        if (config.maxIterationCountToGround != null)
            u.maxIterationCountToGround.value = config.maxIterationCountToGround;
        if (config.minSecondaryStepSize != null)
            u.minSecondaryStepSize.value = config.minSecondaryStepSize;
        if (config.secondaryStepScale != null)
            u.secondaryStepScale.value = config.secondaryStepScale;

        if (config.shadowCascadeCount != null)
            u.shadowCascadeCount.value = clampShadowCascadeCount(config.shadowCascadeCount);
        if (config.maxShadowFilterRadius != null)
            u.maxShadowFilterRadius.value = config.maxShadowFilterRadius;

        if (config.hazeEnabled != null) u.hazeEnabled.value = config.hazeEnabled ? 1 : 0;
        if (config.hazeDensityScale != null) u.hazeDensityScale.value = config.hazeDensityScale;
        if (config.hazeExponent != null) u.hazeExponent.value = config.hazeExponent;
        if (config.hazeScatteringCoefficient != null)
            u.hazeScatteringCoefficient.value = config.hazeScatteringCoefficient;
        if (config.hazeAbsorptionCoefficient != null)
            u.hazeAbsorptionCoefficient.value = config.hazeAbsorptionCoefficient;

        if (config.localWeatherRepeat != null)
            u.localWeatherRepeat.value.setScalar(config.localWeatherRepeat);
        if (config.localWeatherVelocity != null)
            u.localWeatherVelocity.value.fromArray(config.localWeatherVelocity);
        if (config.shapeRepeat != null) u.shapeRepeat.value.setScalar(config.shapeRepeat);
        if (config.shapeVelocity != null) u.shapeVelocity.value.fromArray(config.shapeVelocity);
        if (config.shapeDetailRepeat != null)
            u.shapeDetailRepeat.value.setScalar(config.shapeDetailRepeat);
        if (config.shapeDetailVelocity != null)
            u.shapeDetailVelocity.value.fromArray(config.shapeDetailVelocity);
        if (config.turbulenceRepeat != null) u.turbulenceRepeat.value = config.turbulenceRepeat;
        if (config.turbulenceDisplacement != null)
            u.turbulenceDisplacement.value = config.turbulenceDisplacement;

        if (config.sunAngularRadius != null) u.sunAngularRadius.value = config.sunAngularRadius;

        // ── Reference-parity fields ───────────────────────────────────────
        // JS-side switches persisted on the node; consumed in updateBefore.
        if (config.temporalUpscale != null) {
            // The resolve Fn bakes BLOCK (= m_resolutionScale or 1) as a build-
            // time constant, so switching temporalUpscale needs a rebuild.
            this._fragmentNodesBuilt = false;
            if (config.temporalUpscale !== this.m_temporalUpscale) {
                this.m_temporalUpscale = config.temporalUpscale;
                // A different block layout invalidates the Bayer phase; the
                // history buffers were laid out for the previous one.
                this._cloudResolveFrameCount = 0;
            }
        }
        if (config.resolutionScale != null) {
            this._fragmentNodesBuilt = false;
            const block = snapUpscaleBlock(config.resolutionScale);
            if (block !== this.m_resolutionScale) {
                this.m_resolutionScale = block;
                // Restart the display/jitter cycle so every pixel takes the
                // new block's sample in its first cycle.
                this._cloudResolveFrameCount = 0;
            }
        }
        if (config.lightShafts != null) {
            // lightShafts is implemented as maxShadowLengthIterationCount > 0:
            // 0 while disabled, the current preset's count while enabled.
            this.m_lightShafts = config.lightShafts;
            u.maxShadowLengthIterationCount.value = lightShaftIterations(
                this.m_quality,
                config.lightShafts
            );
        }
        if (config.shadowTemporalPass != null) {
            this.m_shadowTemporalPass = config.shadowTemporalPass;
            // Reset bootstrap so the new mode takes effect immediately.
            this._shadowResolveFrameCount = 0;
        }
        if (config.shadowSplitLambda != null) {
            this.cascadedShadowMaps.splitLambda = config.shadowSplitLambda;
        }
        if (config.shadowSplitMode != null) {
            this.cascadedShadowMaps.splitMode = config.shadowSplitMode;
        }
        if (config.groundBounce != null) {
            this.m_groundBounce = config.groundBounce;
        }
        // Shader-side uniforms.
        if (config.accurateSunSkyLight != null)
            u.accurateSunSkyLight.value = config.accurateSunSkyLight ? 1 : 0;
        if (config.multiScatteringOctaves != null)
            u.multiScatteringOctaves.value = Math.max(
                1,
                Math.min(8, Math.floor(config.multiScatteringOctaves))
            );
        if (config.turbulence != null) u.turbulenceEnabled.value = config.turbulence ? 1 : 0;
        if (config.inScatterSunMarch != null)
            u.inScatterSunMarch.value = config.inScatterSunMarch ? 1 : 0;
        if (config.opticalDepthTailScale != null)
            u.opticalDepthTailScale.value = config.opticalDepthTailScale;
        if (config.groundShadowFloor != null) {
            this.m_groundShadowFloor = Math.min(Math.max(config.groundShadowFloor, 0), 1);
        }
        if (config.groundShadowFade != null) {
            this.m_groundShadowFadeStart = Math.max(0, config.groundShadowFade[0]);
            this.m_groundShadowFadeEnd = Math.max(
                this.m_groundShadowFadeStart,
                config.groundShadowFade[1]
            );
        }

        // Layers first, then the shapeDetail switch on top of them: the switch
        // is documented to override every layer when it is `false`.
        if (config.layers != null) {
            // A theme `layers` array replaces the stack. Slots it leaves out
            // become inert instead of keeping a previous layer.
            u.layers.replace(config.layers);
            this.m_shapeDetailOverride.reset();
            u.updateLayers();
        }
        if (config.shapeDetail != null) {
            this.m_shapeDetailOverride.apply(u.layers, config.shapeDetail);
            u.updateLayers();
        }
        this.syncGroundBounce();
    }

    /**
     * The ground-bounce term runs only when its switch is on and both of its
     * parameters are non-zero (the quality preset owns the iteration count).
     */
    private syncGroundBounce(): void {
        const u = this.cloudUniforms;
        u.groundBounceEnabled.value = isGroundBounceActive(
            this.m_groundBounce,
            u.groundBounceScale.value,
            u.maxIterationCountToGround.value
        )
            ? 1
            : 0;
    }

    setLayer(index: number, config: CloudLayerLike): void {
        this.cloudUniforms.layers[index].set(config);
        this.cloudUniforms.updateLayers();
    }

    setQuality(preset: QualityPreset): void {
        this.setConfig({ quality: preset });
    }

    async ensureCloudInit(renderer: Renderer): Promise<void> {
        if (this.cloudInitialized) return;
        this.cloudInitialized = true;

        try {
            stbnTexture.url = resolveResourceUrl("resources/clouds/stbn.bin");
            // CloudTextures.load resolves its assets path against
            // FLYWAVE_BASE_URL itself: handing it a pre-resolved path applies the
            // base twice ("/vendor/" -> "/vendor/vendor/..."), and every texture
            // then 404s. Pass the relative path so the base is applied once.
            this.cloudTextures = await CloudTextures.load("resources/clouds/");

            this.cloudUniforms.localWeatherTexture = this.cloudTextures.localWeatherTexture;
            this.cloudUniforms.shapeTexture = this.cloudTextures.shapeTexture;
            this.cloudUniforms.shapeDetailTexture = this.cloudTextures.shapeDetailTexture;
            this.cloudUniforms.turbulenceTexture = this.cloudTextures.turbulenceTexture;

            this.cloudUniforms.coverage.value = 0.3;
            this.cloudUniforms.hazeEnabled.value = 1;
            this.cloudUniforms.bottomRadius.value = 6360000.0;
            this.cloudUniforms.scatteringCoefficient.value = 1;
            this.cloudUniforms.absorptionCoefficient.value = 0;
            this.cloudUniforms.localWeatherRepeat.value.setScalar(100);
            this.cloudUniforms.shapeRepeat.value.setScalar(0.0003);
            this.cloudUniforms.shapeDetailRepeat.value.setScalar(0.006);
            this.cloudUniforms.turbulenceRepeat.value = 20;
            this.cloudUniforms.turbulenceDisplacement.value = 350;
            // Default wind so enabled clouds drift visibly without an explicit
            // velocity config. User-supplied values (including [0,0] to freeze)
            // override these via pendingConfig -> setConfig below.
            this.cloudUniforms.localWeatherVelocity.value.set(0.001, 0);
            this.cloudUniforms.shapeVelocity.value.set(0.001, 0, 0);
            // Detail texture repeats ~20x more often than shape, so scale its
            // velocity down to keep the visual drift proportionate.
            this.cloudUniforms.shapeDetailVelocity.value.set(0.0003, 0, 0);
            this.cloudUniforms.applyQualityPreset("high");
            this.setShadowMapSize(qualityPresets.high.shadowMapSize);
            this.cloudUniforms.skyLightScale.value = 1;
            this.cloudUniforms.powderScale.value = 0.8;
            this.cloudUniforms.powderExponent.value = 150;
            this.cloudUniforms.sunIrradianceMin.value.set(2.0, 2.0, 2.0);
            this.cloudUniforms.sunIrradianceMax.value.set(2.5, 2.5, 2.5);
            this.cloudUniforms.skyIrradianceMin.value.set(0.2, 0.4, 0.8);
            this.cloudUniforms.skyIrradianceMax.value.set(0.4, 0.6, 1.0);

            const renderer2 = createCloudRenderer(this.cloudUniforms);
            this.cloudRenderReady = true;

            if (typeof renderer2 === "object" && renderer2 !== null && "render" in renderer2) {
                const cr = renderer2 as any;
                this.renderCloudsFn = cr.render;
                this.shadowMarchFn = cr.shadowMarch;
                this.cloudUniforms.shadowCascadeCount.value = SHADOW_CASCADE_COUNT;
            }

            // Apply any config that arrived while textures were still loading,
            // so user-supplied quality/parameters override the "high" default.
            if (this.pendingConfig != null) {
                this.setConfig(this.pendingConfig as any);
                this.pendingConfig = null;
            }

            if (this.onReady) {
                this.onReady();
            }
        } catch (error) {
            // eslint-disable-next-line no-console
            console.error("[CloudRenderNode] cloud init failed:", error);
            this.cloudInitialized = false;
        }
    }

    private _updateAtmosphereUniforms(renderer: Renderer): void {
        const ctx = getAtmosphereContext(renderer);
        const cam = ctx.camera;
        if (!cam) return;

        this.cloudUniforms.sunDirection.value.copy(ctx.sunDirectionECEF.value);
        this.cloudUniforms.sunIntensity.value = ctx.sunIntensity;
        this.cloudUniforms.bottomRadius.value = ctx.parameters.bottomRadius;

        if (!this.hasPrevCamTransform) {
            this.prevProjectionMatrix.copy(cam.projectionMatrix);
            this.prevViewMatrix.copy(cam.matrixWorldInverse);
        }

        const w2e = ctx.matrixWorldToECEF.value;
        const pos = this._tmpPos.setFromMatrixPosition(cam.matrixWorld);
        if (w2e) pos.applyMatrix4(w2e);

        const a = 6378137.0;
        const b = 6356752.314245;
        const a2 = a * a;
        const b2 = b * b;
        const rx = 1 / a2;
        const ry = 1 / a2;
        const rz = 1 / b2;
        const x2 = pos.x * pos.x * rx;
        const y2 = pos.y * pos.y * ry;
        const z2 = pos.z * pos.z * rz;
        const normSq = x2 + y2 + z2;
        let corrX = 0;
        let corrY = 0;
        let corrZ = 0;
        if (Number.isFinite(normSq) && normSq >= 0.1) {
            const ratio = Math.sqrt(1 / normSq);
            const ix = pos.x * ratio;
            const iy = pos.y * ratio;
            const iz = pos.z * ratio;
            const gx = ix * rx * 2;
            const gy = iy * ry * 2;
            const gz = iz * rz * 2;
            const gLen = Math.sqrt(gx * gx + gy * gy + gz * gz);
            let lambda = ((1 - ratio) * pos.length()) / (gLen / 2);
            let correction = 0;
            let sx: number, sy: number, sz: number, error: number;
            do {
                lambda -= correction;
                sx = 1 / (1 + lambda * rx);
                sy = 1 / (1 + lambda * ry);
                sz = 1 / (1 + lambda * rz);
                const sx2 = sx * sx;
                const sy2 = sy * sy;
                const sz2 = sz * sz;
                const sx3 = sx2 * sx;
                const sy3 = sy2 * sy;
                const sz3 = sz2 * sz;
                error = x2 * sx2 + y2 * sy2 + z2 * sz2 - 1;
                correction = error / ((x2 * sx3 * rx + y2 * sy3 * ry + z2 * sz3 * rz) * -2);
            } while (Math.abs(error) > 1e-12);

            const surfX = pos.x * sx;
            const surfY = pos.y * sy;
            const surfZ = pos.z * sz;
            const nx = surfX / a2;
            const ny = surfY / a2;
            const nz = surfZ / b2;
            const nLen = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
            const br = ctx.parameters.bottomRadius;
            corrX = nx * nLen * br - surfX;
            corrY = ny * nLen * br - surfY;
            corrZ = nz * nLen * br - surfZ;
        }

        this.cloudUniforms.altitudeCorrection.value.set(corrX, corrY, corrZ);
        const cx = pos.x + corrX;
        const cy = pos.y + corrY;
        const cz = pos.z + corrZ;
        this.cloudUniforms.cameraPosition.value.set(cx, cy, cz);
        this.cloudUniforms.cameraHeight.value =
            Math.sqrt(cx * cx + cy * cy + cz * cz) - ctx.parameters.bottomRadius;

        if (ctx.cameraPositionECEF) ctx.cameraPositionECEF.value.copy(pos);
        if (ctx.altitudeCorrectionECEF) ctx.altitudeCorrectionECEF.value.set(corrX, corrY, corrZ);

        // Prevent onRenderUpdate from overwriting with RTE camera position (0,0,0).
        // RTE cameras have matrixWorld.position = origin, so the automatic onRenderUpdate
        // would compute wrong ECEF values. Store copies that onRenderUpdate can safely read.
        if (!ctx._overrideCameraPositionECEF) ctx._overrideCameraPositionECEF = new Vector3();
        if (!ctx._overrideAltitudeCorrectionECEF)
            ctx._overrideAltitudeCorrectionECEF = new Vector3();
        ctx._overrideCameraPositionECEF.copy(pos);
        ctx._overrideAltitudeCorrectionECEF.set(corrX, corrY, corrZ);

        if (this.hasPrevCam) {
            const dx = cx - this.prevCamX;
            const dy = cy - this.prevCamY;
            const dz = cz - this.prevCamZ;
            this.cloudUniforms.cameraVelocity.value = Math.sqrt(dx * dx + dy * dy + dz * dz);
        }
        this.prevCamX = cx;
        this.prevCamY = cy;
        this.prevCamZ = cz;
        this.hasPrevCam = true;
    }

    /**
     * Clamp the configured cascade count and make the cascade layout follow it.
     * Returns the effective count for this frame.
     */
    private syncShadowCascadeCount(): number {
        const count = clampShadowCascadeCount(this.cloudUniforms.shadowCascadeCount.value);
        this.cloudUniforms.shadowCascadeCount.value = count;
        if (count !== this.cascadedShadowMaps.cascadeCount) {
            this.cascadedShadowMaps.cascadeCount = count;
            // Fresh splits: restart the shadow temporal bootstrap so no cascade
            // blends against a history laid out for the previous count.
            this._shadowResolveFrameCount = 0;
        }
        return count;
    }

    /**
     * Distance at which the view-centre ray hits the WGS84 ellipsoid, metres
     * from the camera; `Infinity` when it misses (looking at space). The
     * cascade window must reach the ground the camera looks at, whatever the
     * altitude.
     */
    private computeCentreGroundHit(
        cam: { matrixWorld: Matrix4 },
        worldToECEF: Matrix4,
        cameraPositionECEF: Vector3
    ): number {
        // Camera forward (view -Z) in ECEF.
        const te = cam.matrixWorld.elements;
        const forward = this._tmpForwardECEF
            .set(-te[8], -te[9], -te[10])
            .transformDirection(worldToECEF);
        // Ray vs ellipsoid, scaled to the unit sphere along each axis.
        const equatorial = 6378137;
        const polar = 6356752.3142;
        const ox = cameraPositionECEF.x / equatorial;
        const oy = cameraPositionECEF.y / equatorial;
        const oz = cameraPositionECEF.z / polar;
        const dx = forward.x / equatorial;
        const dy = forward.y / equatorial;
        const dz = forward.z / polar;
        const qa = dx * dx + dy * dy + dz * dz;
        const qb = 2 * (ox * dx + oy * dy + oz * dz);
        const qc = ox * ox + oy * oy + oz * oz - 1;
        const disc = qb * qb - 4 * qa * qc;
        if (disc < 0) {
            return Infinity;
        }
        const root = Math.sqrt(disc);
        const near = (-qb - root) / (2 * qa);
        if (near > 0) {
            return near;
        }
        const far = (-qb + root) / (2 * qa);
        return far > 0 ? far : Infinity;
    }

    /**
     * Take the ground-shadow atlas the atmosphere context shares between its
     * cloud nodes (see acquireCloudShadowAtlas) and lay it out for the current
     * map size. Called again from setup(): the context may not be reachable
     * while the node is constructed.
     */
    private claimGroundShadowAtlas(renderer: Renderer | null = this._renderer): void {
        let context: CloudShadowSource | null = null;
        if (renderer != null) {
            try {
                context = getAtmosphereContext(renderer);
            } catch {
                // Not registered yet; setup() claims again.
            }
        }
        if (context == null && this.shadowArrayTexture != null) {
            // Already holding an atlas and there is no context to share it with.
            return;
        }
        const { atlas, node } = acquireCloudShadowAtlas(context, SHADOW_CASCADE_COUNT);
        if (this.shadowArrayTexture != null && this.shadowArrayTexture !== atlas) {
            // A private atlas from before the context was reachable; no cloud
            // frame has been rendered into it.
            this.shadowArrayTexture.dispose();
        }
        this.shadowArrayTexture = atlas;
        this.shadowArrayNode = node;
        atlas.setSize(this.m_shadowMapSize, this.m_shadowMapSize * SHADOW_CASCADE_COUNT);
    }

    /**
     * Allocate the shadow maps, and the ground-shadow atlas that stacks them,
     * at a power-of-two size. The shadow history is laid out for the previous
     * size, so the temporal resolve restarts from its bootstrap copies.
     */
    private setShadowMapSize(size: number): void {
        const mapSize = snapShadowMapSize(size);
        if (mapSize === this.m_shadowMapSize) return;
        this.m_shadowMapSize = mapSize;
        this.shadowMRT.setSize(mapSize, mapSize);
        this.shadowResolvedMRT.setSize(mapSize, mapSize);
        this.shadowHistoryMRT.setSize(mapSize, mapSize);
        this.shadowArrayTexture.setSize(mapSize, mapSize * SHADOW_CASCADE_COUNT);
        this.cascadedShadowMaps.mapSize.set(mapSize, mapSize);
        this.cloudUniforms.shadowTexelSize.value.set(1 / mapSize, 1 / mapSize);
        this._shadowResolveFrameCount = 0;
    }

    override updateBefore({ renderer }: NodeFrame): void {
        if (renderer == null || !this.cloudRenderReady || this.renderCloudsFn == null) {
            return;
        }

        this._updateAtmosphereUniforms(renderer);

        if (!this._fragmentNodesBuilt) {
            this._buildFragmentNodes(renderer);
            this._fragmentNodesBuilt = true;
        }

        const fullSize = renderer.getDrawingBufferSize(sizeScratch);
        const fullWidth = fullSize.x;
        const fullHeight = fullSize.y;
        // temporalUpscale=false → full-resolution render every frame (UPSCALE=1).
        // temporalUpscale=true  → render at 1/m_resolutionScale and upscale.
        const UPSCALE = this.m_temporalUpscale ? this.m_resolutionScale : 1;
        const lowWidth = Math.max(Math.ceil(fullWidth / UPSCALE), 1);
        const lowHeight = Math.max(Math.ceil(fullHeight / UPSCALE), 1);
        const virtualWidth = lowWidth * UPSCALE;
        const virtualHeight = lowHeight * UPSCALE;

        this.lowResRT.setSize(lowWidth, lowHeight);
        this.historyRT.setSize(fullWidth, fullHeight);
        this.resolveRT.setSize(fullWidth, fullHeight);
        this.resolveTexelSize.value.set(1 / fullWidth, 1 / fullHeight);
        this.lowResTexelSize.value.set(1 / lowWidth, 1 / lowHeight);
        this.historyTexSize.value.set(fullWidth, fullHeight);

        this.cloudUniforms.resolution.value.set(virtualWidth, virtualHeight);
        // mipLevelScale scales weather-texture LOD to match the reduced pixel
        // density. 0.25 matches a 4× downsample; 1.0 at full resolution.
        this.cloudUniforms.mipLevelScale.value = this.m_temporalUpscale ? 1 / UPSCALE : 1.0;

        const atmoCtx = getAtmosphereContext(renderer);
        const w2eVal = atmoCtx.matrixWorldToECEF.value;
        if (w2eVal) {
            this.cloudUniforms.ecefToWorld.value.copy(w2eVal).invert();
            this.cloudUniforms.worldToECEF.value.copy(w2eVal);
        }

        this._rendererState = resetRendererState(renderer, this._rendererState);
        try {
            this.renderCloudTargets(renderer, virtualWidth, virtualHeight);
        } finally {
            // An exception inside a pass must not leave the renderer bound to one
            // of the cloud targets with a half-recorded frame in flight.
            restoreRendererState(renderer, this._rendererState);
        }

        const now = (typeof performance !== "undefined" ? performance.now() : Date.now()) * 0.001;
        const dt = this.prevFrameTime > 0 ? Math.min(now - this.prevFrameTime, 0.1) : 0;
        this.prevFrameTime = now;
        if (dt > 0) {
            this.cloudUniforms.localWeatherOffset.value.x +=
                this.cloudUniforms.localWeatherVelocity.value.x * dt;
            this.cloudUniforms.localWeatherOffset.value.y +=
                this.cloudUniforms.localWeatherVelocity.value.y * dt;
            this.cloudUniforms.shapeOffset.value.x += this.cloudUniforms.shapeVelocity.value.x * dt;
            this.cloudUniforms.shapeOffset.value.y += this.cloudUniforms.shapeVelocity.value.y * dt;
            this.cloudUniforms.shapeOffset.value.z += this.cloudUniforms.shapeVelocity.value.z * dt;
            this.cloudUniforms.shapeDetailOffset.value.x +=
                this.cloudUniforms.shapeDetailVelocity.value.x * dt;
            this.cloudUniforms.shapeDetailOffset.value.y +=
                this.cloudUniforms.shapeDetailVelocity.value.y * dt;
            this.cloudUniforms.shapeDetailOffset.value.z +=
                this.cloudUniforms.shapeDetailVelocity.value.z * dt;
        }

        this.frameIndex++;
    }

    /**
     * Records the cloud passes of one frame: shadow maps, the low-resolution
     * march and the temporal resolve. Runs between resetRendererState and
     * restoreRendererState in updateBefore, which own the renderer state.
     */
    private renderCloudTargets(
        renderer: Renderer,
        virtualWidth: number,
        virtualHeight: number
    ): void {
        const atmoCtx = getAtmosphereContext(renderer);

        if (this._depthNode != null) {
            const dt = (this._depthNode as any).value ?? (this._depthNode as any).texture;
            if (dt) this._depthTexUniform.value = dt;
        }

        this.cloudUniforms.frame.value = this._cloudResolveFrameCount % 64;
        stbnFrameUniform.value = this._cloudResolveFrameCount % 64;

        if (this.shadowMarchFn != null && this.shadowMaterial.fragmentNode != null) {
            const cam = atmoCtx.camera as any;
            const w2e = atmoCtx.matrixWorldToECEF.value;
            if (cam && w2e) {
                const origFar = cam.far;
                cam.far = Math.max(cam.far, 100000);
                cam.updateProjectionMatrix();

                this.cloudUniforms.worldToECEF.value.copy(w2e);
                this.cloudUniforms.ecefToWorld.value.copy(w2e).invert();

                const e2wRot = this._tmpE2wRot.copy(w2e).invert();
                const sunWorld = this._tmpSunWorld
                    .copy(this.cloudUniforms.sunDirection.value)
                    .transformDirection(e2wRot)
                    .normalize();

                const camPosECEF = atmoCtx.cameraPositionECEF.value;
                const surfaceNormal = this._tmpSurfaceNormal.copy(camPosECEF).normalize();
                const zenithAngle = this.cloudUniforms.sunDirection.value.dot(surfaceNormal);
                const shadowDistance = 1e6 * (1 - zenithAngle) + 1e3 * zenithAngle;

                // Dynamic window far: reach the ground the view centre hits,
                // widened by the view diagonal and the cloud-shell shear along
                // the sun. The fixed default only covers ground near the
                // camera; from the air the visible ground lies entirely beyond
                // it and the sheared cascade boxes then touch it patchily
                // (shadows appear as scattered patches detached from the
                // clouds). Street-level views estimate far below the default
                // and keep it unchanged.
                const groundHit = this.computeCentreGroundHit(cam, w2e, camPosECEF);
                const fovRadians = (cam.fov * Math.PI) / 180;
                const aspect = cam.aspect || 1;
                const halfDiagonalFov = Math.atan(
                    Math.tan(fovRadians / 2) * Math.sqrt(1 + aspect * aspect)
                );
                const sinZenith = Math.sqrt(Math.max(0, 1 - zenithAngle * zenithAngle));
                const sunTanElevation = Math.max(
                    zenithAngle > 0 ? zenithAngle / Math.max(sinZenith, 1e-3) : 0.15,
                    0.15
                );
                const windowFar = cloudShadowWindowFar({
                    centreRayHitMetres: groundHit,
                    halfDiagonalFovRadians: halfDiagonalFov,
                    cloudTopMetres: this.cloudUniforms.shadowTopHeight.value,
                    cloudThicknessMetres: SHADOW_CLOUD_THICKNESS,
                    sunTanElevation,
                    defaultFarMetres: SHADOW_MAX_FAR,
                    maxFarMetres: SHADOW_WINDOW_MAX_FAR
                });
                this.cascadedShadowMaps.maxFar = windowFar;

                // Near pathology guard: above low-altitude views the RTE
                // camera's dynamic near is pulled toward viewing distance
                // (depth precision), relocating the cascade window
                // [near, min(maxFar, far)] onto the globe surface — every BSM
                // texel then performs a real shell-crossing march (the
                // mid/high-altitude lag, ~16ms at orbital). Above the
                // threshold, feed the cascade a near=1 clone so the window is
                // measured FROM the camera like the reference rig. The window
                // far is the dynamic estimate above, which stays bounded so
                // the cascade boxes never cover hemisphere-scale ground. At
                // street level the estimate stays at the default, so the
                // verified-correct behavior there is untouched; only the far
                // plane grows when the visible ground reaches past it.
                const nearPathological = cam.near > 5000;
                let cascadeCam = cam;
                if (nearPathological || windowFar > SHADOW_MAX_FAR) {
                    if (this.m_shadowVirtualCamera == null) {
                        this.m_shadowVirtualCamera = cam.clone();
                    }
                    const vcam = this.m_shadowVirtualCamera;
                    vcam.copy(cam);
                    if (nearPathological) {
                        vcam.near = 1;
                    }
                    vcam.far = windowFar;
                    vcam.updateProjectionMatrix();
                    cascadeCam = vcam;
                }

                // The sampled cascade count drives the frustum splits, so the
                // cascades always tile the whole shadow range. A quality preset
                // lowering the count used to keep three-way splits: everything
                // past the second split then fell outside every sampled
                // cascade and lost its cloud shadow.
                const cascadeCount = this.syncShadowCascadeCount();
                this.cascadedShadowMaps.update(cascadeCam, sunWorld, undefined, shadowDistance);

                this.cloudUniforms.shadowViewMatrix.value.copy(cascadeCam.matrixWorldInverse);
                this.cloudUniforms.shadowCameraNear.value = cascadeCam.near;
                this.cloudUniforms.shadowCameraFar.value = this.cascadedShadowMaps.far;
                this.cloudUniforms.shadowFar.value = this.cascadedShadowMaps.far;
                const mapSize = this.m_shadowMapSize;
                this.cloudUniforms.shadowTexelSize.value.set(1 / mapSize, 1 / mapSize);

                cam.far = origFar;
                cam.updateProjectionMatrix();

                // Wire previous frame cascade matrices for velocity reprojection.
                for (let i = 0; i < SHADOW_CASCADE_COUNT; i++) {
                    this.cloudUniforms.reprojectionMatrices[i].value.copy(
                        this.prevShadowMatrices[i]
                    );
                }

                for (let i = 0; i < cascadeCount; i++) {
                    const cascade = this.cascadedShadowMaps.cascades[i];
                    this.cloudUniforms.shadowMatrices[i].value.copy(cascade.matrix);
                    this.cloudUniforms.inverseShadowMatrices[i].value.copy(cascade.inverseMatrix);
                    this.cloudUniforms.shadowIntervals[i].value.copy(cascade.interval);
                    // The orthographic half-width is 1/elements[0]; a texel
                    // spans twice that divided by the map size.
                    const texelWorldSize = 2 / (cascade.projectionMatrix.elements[0] * mapSize);
                    this.cloudUniforms.shadowTexelWorldSizes[i].value = texelWorldSize;
                    atmoCtx.cloudShadowTexelWorldSizes[i] = texelWorldSize;
                }

                // Single MRT pass: all cascades at once
                this.shadowMRT.setSize(mapSize, mapSize);
                renderer.setRenderTarget(this.shadowMRT);
                this.mesh.material = this.shadowMaterial;
                this.mesh.render(renderer);

                if (!this.m_shadowTemporalPass || this._shadowResolveFrameCount < 3) {
                    // Bootstrap (or shadow TAA disabled): copy raw directly to
                    // resolved. When shadowTemporalPass is off, this raw copy
                    // runs every frame — faster, but noisier shadows.
                    for (let i = 0; i < SHADOW_CASCADE_COUNT; i++) {
                        renderer.copyTextureToTexture(
                            this.shadowMRT.textures[i],
                            this.shadowResolvedMRT.textures[i]
                        );
                    }
                } else {
                    // Temporal resolve: 1 MRT pass, all cascades
                    renderer.setRenderTarget(this.shadowResolvedMRT);
                    this.mesh.material = this.shadowResolveMaterial;
                    this.mesh.render(renderer);
                }
                // Only advance the TAA frame counter while the pass is enabled;
                // when disabled we stay in the bootstrap branch indefinitely.
                if (this.m_shadowTemporalPass) {
                    this._shadowResolveFrameCount++;
                }

                // Copy resolved to atlas for AtmosphereLightNode. The light
                // reads slice i at v in [i / count, (i + 1) / count] counted from
                // the top: three samples render targets top-down on every
                // backend. copyTextureToTexture takes the destination from the
                // top-left corner on WebGPU, but its WebGL path is
                // gl.copyTexSubImage2D, whose origin is the bottom-left corner
                // (three WebGLTextureUtils.copyTextureToTexture), so there the
                // slices have to be written in reverse order. Uncompensated,
                // WebGL swaps the first and the last cascade and every receiver
                // in them reads another cascade's map: the shadows land in the
                // wrong place and, the cascades being re-centred on the camera
                // every frame, travel with it.
                const webgl = !isWebGPU(renderer);
                for (let i = 0; i < SHADOW_CASCADE_COUNT; i++) {
                    const sliceRow = webgl ? SHADOW_CASCADE_COUNT - 1 - i : i;
                    this._tmpAtlasOffset.set(0, sliceRow * mapSize, 0);
                    renderer.copyTextureToTexture(
                        this.shadowResolvedMRT.textures[i],
                        this.shadowArrayTexture.texture,
                        null,
                        this._tmpAtlasOffset
                    );
                }

                for (let i = 0; i < SHADOW_CASCADE_COUNT; i++) {
                    this.prevShadowMatrices[i].copy(this.cloudUniforms.shadowMatrices[i].value);
                }

                // Push shadow data to AtmosphereContext for ground shadow projection.
                linkCloudShadow(atmoCtx, this);
                atmoCtx.cloudShadowCascadeCount = cascadeCount;
                atmoCtx.cloudShadowFar = this.cascadedShadowMaps.far;
                atmoCtx.cloudShadowTopHeight = this.cloudUniforms.shadowTopHeight.value;
                atmoCtx.cloudShadowMapSize = mapSize;
                atmoCtx.cloudShadowSunAngularRadius = this.cloudUniforms.sunAngularRadius.value;
                atmoCtx.cloudShadowMaxFilterRadius = this.cloudUniforms.maxShadowFilterRadius.value;
                atmoCtx.cloudShadowGroundFloor = this.m_groundShadowFloor;
                atmoCtx.cloudShadowGroundFadeStart = this.m_groundShadowFadeStart;
                atmoCtx.cloudShadowGroundFadeEnd = this.m_groundShadowFadeEnd;
                for (let i = 0; i < cascadeCount; i++) {
                    atmoCtx.cloudShadowMatrices[i].copy(this.cloudUniforms.shadowMatrices[i].value);
                    atmoCtx.cloudShadowIntervals[i].copy(
                        this.cloudUniforms.shadowIntervals[i].value as Vector2
                    );
                }
            }
        }

        {
            const atmoCtx2 = getAtmosphereContext(renderer);
            const cam = atmoCtx2.camera;
            const w2e = atmoCtx2.matrixWorldToECEF.value;
            if (cam && w2e) {
                atmoCtx2.matrixViewToECEF.value.multiplyMatrices(w2e, cam.matrixWorld);
                atmoCtx2.matrixECEFToWorld.value.copy(w2e).invert();
                this.cloudUniforms.ecefToWorld.value.copy(w2e).invert();
                this.cloudUniforms.worldToECEF.value.copy(w2e);
            }
        }

        const jitterCamera = atmoCtx.camera;

        if (jitterCamera && jitterCamera.isPerspectiveCamera) {
            jitterCamera.far = Math.max(jitterCamera.far, 4e5);
            const drawingBufferSize = renderer.getDrawingBufferSize(sizeScratch);
            jitterCamera.aspect = drawingBufferSize.x / drawingBufferSize.y;
            jitterCamera.updateProjectionMatrix();
        }

        let jitterDx = 0;
        let jitterDy = 0;
        if (this.m_temporalUpscale) {
            // Put the frame's low-res sample at the centre of the pixel that
            // displays it. A 2×2 block uses a 2×2 table (4-frame cycle); full
            // resolution keeps the classic 4×4 sub-pixel TAA jitter. (A shared
            // 4×4 table with a block-sized scale used to break the 2×2 block:
            // its displayed samples sat 0..1 px off their own centre.)
            const jitter = cloudUpscaleJitter(
                this.m_resolutionScale,
                this._cloudResolveFrameCount,
                virtualWidth,
                virtualHeight
            );
            jitterDx = jitter[0];
            jitterDy = jitter[1];
        }
        this.temporalJitter.value.set(jitterDx, jitterDy);
        this.cloudUniforms.temporalJitter.value.set(jitterDx, jitterDy);
        this.jitteredInverseProjection.value.copy(jitterCamera.projectionMatrix);
        if (this.m_temporalUpscale) {
            this.jitteredInverseProjection.value.elements[8] += jitterDx * 2;
            this.jitteredInverseProjection.value.elements[9] += jitterDy * 2;
        }
        this.jitteredInverseProjection.value.invert();

        const jitteredProj = this._tmpJitteredProj.copy(jitterCamera.projectionMatrix);
        if (this.m_temporalUpscale) {
            jitteredProj.elements[8] += jitterDx * 2;
            jitteredProj.elements[9] += jitterDy * 2;
        }
        const curVP = this._tmpCurVP.multiplyMatrices(
            jitteredProj,
            jitterCamera.matrixWorldInverse
        );
        this.cloudUniforms.viewProjection.value.copy(curVP);

        if (this.hasPrevCamTransform) {
            // Reference `CloudsMaterial.copyCameraSettings`: "Jitter the previous
            // projection matrix with the current jitter" (see
            // `jitterReprojectionMatrix` for why it is the CURRENT one).
            const reprojection = jitterReprojectionMatrix(
                this._tmpReprojection,
                this.prevProjectionMatrix,
                this.m_temporalUpscale ? jitterDx : 0,
                this.m_temporalUpscale ? jitterDy : 0
            );
            computeCloudReprojectionMatrices(
                reprojection,
                this.prevViewMatrix,
                jitterCamera.matrixWorld,
                this.cloudUniforms.prevViewProjection.value,
                this.viewReprojectionMatrix.value
            );
        }

        renderer.setRenderTarget(this.lowResRT);
        this.mesh.material = this.lowResMaterial;
        this.mesh.render(renderer);

        // Shadow ping-pong: swap AFTER cloud lowRes (which samples shadowNodes),
        // BEFORE cloud resolve (which samples historyNode). Skipped when shadow
        // TAA is disabled — history is unused, so no need to rotate the buffers.
        if (
            this.shadowMarchFn != null &&
            this.shadowMaterial.fragmentNode != null &&
            this.m_shadowTemporalPass
        ) {
            const tmpShadow = this.shadowResolvedMRT;
            this.shadowResolvedMRT = this.shadowHistoryMRT;
            this.shadowHistoryMRT = tmpShadow;
            for (let i = 0; i < SHADOW_CASCADE_COUNT; i++) {
                this.shadowNodes[i].value = this.shadowResolvedMRT.textures[i];
                this.shadowHistoryNodes[i].value = this.shadowHistoryMRT.textures[i];
            }
        }

        // Store this frame's camera projection WITHOUT the upscale jitter for
        // the next frame's reprojection (reference `copyReprojectionMatrix`,
        // which copies `camera.projectionMatrix`): the next frame adds its own
        // jitter. `jitteredProj` stays the projection of the current frame's
        // low-res samples (`viewProjection`).
        this.prevProjectionMatrix.copy(jitterCamera.projectionMatrix);
        this.prevViewMatrix.copy(jitterCamera.matrixWorldInverse);
        this.hasPrevCamTransform = true;

        this.cloudResolveCountNode.value = this._cloudResolveFrameCount;
        this.cloudFrameNode.value = this._cloudResolveFrameCount % 16;
        this._cloudResolveFrameCount++;

        renderer.setRenderTarget(this.resolveRT);
        this.mesh.material = this.resolveMaterial;
        this.mesh.render(renderer);

        // Ping-pong: swap resolve ↔ history for next frame (no blit pass needed)
        this.compositeNode.value = this.resolveRT.texture;
        this.compositeShadowLengthNode.value = this.resolveRT.textures[1];
        const tmp = this.resolveRT;
        this.resolveRT = this.historyRT;
        this.historyRT = tmp;
        this.resolveNodeTex.value = this.resolveRT.texture;
        this.historyNode.value = this.historyRT.texture;
        this.historyShadowLengthNode.value = this.historyRT.textures[1];

        // Notify external consumers (AerialPerspectiveNode) that RT textures
        // changed due to ping-pong swap, so they update their texture references.
        this.onTexturesSwapped?.();
    }

    override setup(builder: NodeBuilder): unknown {
        // The atmosphere context may not have been reachable in the constructor.
        if (this._renderer == null && builder.renderer != null) {
            this._renderer = builder.renderer;
        }
        this.claimGroundShadowAtlas();
        if (!this.cloudRenderReady) {
            if (!this.cloudInitialized && builder.renderer != null) {
                this.ensureCloudInit(builder.renderer);
            }
            return this._colorNode;
        }

        if (this.renderCloudsFn == null) {
            return this._colorNode;
        }

        // Match reference: CloudRenderNode does NOT composite clouds into the
        // scene (skipRendering). It only produces the cloud color texture; the
        // actual compositing happens in AerialPerspectiveNode (overlay mechanism).
        // CloudRenderNode passes the scene color through unchanged.
        return this._colorNode;
    }

    private _buildFragmentNodes(host: NodeBuilder | Renderer): void {
        const atmosphereContext = getAtmosphereContext(host);
        const { camera, matrixViewToECEF, cameraPositionECEF, altitudeCorrectionECEF, parameters } =
            atmosphereContext;

        this.cloudUniforms.bottomRadius.value = parameters.bottomRadius;

        for (let i = 0; i < SHADOW_CASCADE_COUNT; i++) {
            this.cloudUniforms.shadowTextureNodes[i] = this.shadowNodes[i];
        }

        const u = this.cloudUniforms;

        // BLOCK = low-res pixel block size. When temporalUpscale is on, this
        // equals m_resolutionScale (e.g. 4 → each low-res texel maps a 4×4
        // full-res block). When off, BLOCK = 1: low-res == full-res, the Bayer
        // pattern degenerates (every pixel is "current"), and history
        // reprojection is skipped — yielding a full-res direct path.
        // Read once at Fn build time; changes require _fragmentNodesBuilt
        // reset (see setConfig).
        const BLOCK = this.m_temporalUpscale ? this.m_resolutionScale : 1;

        // Whether this full-res pixel is the one displaying the current
        // frame's sample. Each of the BLOCK² frames jitters the low-res sample
        // onto one pixel center of the block, and that pixel takes the sample
        // while the rest keep their history.
        const PHASE_COUNT = upscalePhaseCount(BLOCK);
        const isCurrentPixel = (): any => {
            const iPixX = screenCoordinate.x.floor().toInt();
            const iPixY = screenCoordinate.y.floor().toInt();
            const mx = iPixX.mod(BLOCK).toFloat();
            const my = iPixY.mod(BLOCK).toFloat();
            let bayerVal;
            if (BLOCK === 4) {
                // The 4×4 matrix as its columns, picked by mx then my.
                const b0 = vec4(0, 12, 3, 15);
                const b1 = vec4(8, 4, 11, 7);
                const b2 = vec4(2, 14, 1, 13);
                const b3 = vec4(10, 6, 9, 5);
                const row = mx
                    .lessThan(1)
                    .select(b0, mx.lessThan(2).select(b1, mx.lessThan(3).select(b2, b3)));
                bayerVal = my
                    .lessThan(1)
                    .select(
                        row.x,
                        my.lessThan(2).select(row.y, my.lessThan(3).select(row.z, row.w))
                    );
            } else {
                bayerVal = bayerIndexNode(iPixX.mod(BLOCK), iPixY.mod(BLOCK), BLOCK);
            }
            return bayerVal.sub(this.cloudResolveCountNode.mod(PHASE_COUNT)).abs().lessThan(0.5);
        };

        {
            const lowResResult = struct(
                { color: "vec4", velocity: "vec4", shadowLength: "float" },
                "LowResResult"
            );
            const lowResData = Fn(() => {
                const geo = positionGeometry;
                const positionView = this.jitteredInverseProjection.mul(vec4(geo, 1)).xyz;
                const rayDirection = matrixViewToECEF
                    .mul(vec4(positionView, float(0)))
                    .xyz.normalize();
                const camPosCorrected = u.cameraPosition; // u.cameraPosition already has altitudeCorrection applied

                let sceneDistance;
                const depthViewZ = float(4e5).toVar();
                if (this._depthNode != null) {
                    const depthTex = convertToTexture(this._depthNode);
                    // Sample 4 corners of the BLOCK×BLOCK full-res area instead
                    // of a single jittered sample. Pick the max depth value,
                    // which in reversed-Z corresponds to the NEAREST geometry.
                    // This ensures foreground objects (buildings, terrain) are
                    // always detected at edges, preventing cloud alpha from
                    // flickering when the jittered sample lands on background.
                    const halfBlock = float(BLOCK).mul(0.5);
                    const offset = this.resolveTexelSize.mul(halfBlock);
                    const d00 = depthTex.sample(screenUV.add(offset.mul(vec2(-1, -1)))).r;
                    const d10 = depthTex.sample(screenUV.add(offset.mul(vec2(1, -1)))).r;
                    const d01 = depthTex.sample(screenUV.add(offset.mul(vec2(-1, 1)))).r;
                    const d11 = depthTex.sample(screenUV.add(offset.mul(vec2(1, 1)))).r;
                    const depthVal = max(max(d00, d10), max(d01, d11));
                    // reversed-Z: depth ≈ 0 means sky (far), depth ≈ 1 means near
                    const isSky = depthVal.lessThanEqual(float(1e-6));
                    const viewZ = depthToViewZ(depthVal, camera);
                    depthViewZ.assign(isSky.select(float(4e5), viewZ.negate()));
                    const camForwardView = vec3(float(0), float(0), float(-1));
                    const camForwardECEF = matrixViewToECEF.mul(vec4(camForwardView, float(0))).xyz;
                    const sceneDist = viewZ
                        .negate()
                        .div(dot(rayDirection, camForwardECEF.normalize()));
                    sceneDistance = mix(sceneDist, float(1e10), isSky.toFloat());
                } else {
                    sceneDistance = float(1e10);
                }

                u.worldToUnit.value = parameters.worldToUnit;

                const clouds = this.renderCloudsFn(camPosCorrected, rayDirection, sceneDistance);
                const frontView = positionView.mul(depthViewZ);
                const prevClip = this.viewReprojectionMatrix.mul(vec4(frontView, 1));
                const prevUv = vec2(
                    prevClip.x.div(prevClip.w).mul(0.5).add(0.5),
                    float(1).sub(prevClip.y.div(prevClip.w).mul(0.5).add(0.5))
                );
                const sceneVelocity = screenUV.sub(prevUv);
                const cloudVelocity = clouds.get("velocity");
                const cloudFrontDepth = clouds.get("frontDepth");
                const useCloudVelocity = clouds.get("color").a.greaterThan(0);
                const finalVelocity = useCloudVelocity.select(cloudVelocity, sceneVelocity);
                const finalDepth = useCloudVelocity.select(cloudFrontDepth, depthViewZ);

                return lowResResult(
                    clouds.get("color"),
                    vec4(finalDepth, finalVelocity.x, finalVelocity.y, 0),
                    clouds.get("shadowLength")
                );
            })();

            // The shadow length feeds a temporal history of its own: a
            // non-finite value would spread through it (see finiteOr) and is
            // stored as "no light shaft"; one beyond 65504 saturates at the
            // largest value the target can keep instead of turning into Inf.
            const shadowLength = finiteScalarOr(
                lowResData.get("shadowLength").mul(u.worldToUnit),
                float(FLOAT_MAX),
                float(0)
            )
                .clamp(0, HALF_FLOAT_MAX)
                .toConst();
            this.lowResMaterial.fragmentNode = mrt({
                color: lowResData.get("color"),
                velocity: lowResData.get("velocity"),
                shadowLength: vec4(shadowLength, 0, 0, 0)
            });
            this.lowResMaterial.needsUpdate = true;
        }

        // One closure resolves both attachments (shared velocity search):
        // see createCloudResolveNodes.
        this.resolveMaterial.fragmentNode = mrt(
            createCloudResolveNodes(
                {
                    lowResNode: this.lowResNode,
                    velocityLowResNode: this.velocityLowResNode,
                    shadowLengthLowResNode: this.shadowLengthLowResNode,
                    historyNode: this.historyNode,
                    historyShadowLengthNode: this.historyShadowLengthNode
                },
                isCurrentPixel,
                BLOCK
            )
        );
        this.resolveMaterial.needsUpdate = true;

        // Combined shadow MRT: all cascades in 1 pass
        if (this.shadowMarchFn != null) {
            // Cascades past the configured count are never sampled, and their
            // matrices are not even updated: skip their march rather than
            // integrate a stale cascade. The first always exists.
            const marchCascade = (cascadeIndex: number): any => {
                const march = this.shadowMarchFn!(cascadeIndex);
                if (cascadeIndex === 0) return march();
                return Fn(() => {
                    const result = vec4(0).toVar();
                    If(u.shadowCascadeCount.greaterThan(float(cascadeIndex)), () => {
                        result.assign(march() as Node);
                    });
                    return result;
                })();
            };

            // Shadow render: 1 MRT pass, all cascades
            {
                const mrtEntries: Record<string, any> = {};
                for (let i = 0; i < SHADOW_CASCADE_COUNT; i++) {
                    mrtEntries[`c${i}`] = marchCascade(i);
                }
                this.shadowMaterial.fragmentNode = mrt(mrtEntries);
                this.shadowMaterial.needsUpdate = true;
            }

            // Shadow temporal resolve: 1 MRT pass, all cascades
            // Velocity computed analytically from frontDepth + current/prev matrices
            this.shadowResolveMaterial.name = "Clouds [Shadow Resolve]";
            {
                const resolveEntries: Record<string, any> = {};
                for (let i = 0; i < SHADOW_CASCADE_COUNT; i++) {
                    const shadowColorTex = texture(this.shadowMRT.textures[i]);
                    const shadowHistoryTex = this.shadowHistoryNodes[i];

                    const perCascade = Fn(() => {
                        const coord = ivec2(screenCoordinate);
                        const currentColor = shadowColorTex.load(coord).toVar();

                        // 9-tap closest fragment: find minimum frontDepth in 3x3 neighborhood
                        const closestDepth = float(1e7).toVar();
                        const ox = int(-1).toVar();
                        Loop({ start: -1, end: 2, type: "int" }, () => {
                            const oy = int(-1).toVar();
                            Loop({ start: -1, end: 2, type: "int" }, () => {
                                const neighbor = shadowColorTex.load(coord.add(ivec2(ox, oy)));
                                closestDepth.assign(min(closestDepth, neighbor.x));
                                oy.addAssign(int(1));
                            });
                            ox.addAssign(int(1));
                        });

                        // Use closest-fragment frontDepth for velocity
                        const frontDepth = closestDepth;
                        const invMat = this.cloudUniforms.inverseShadowMatrices[i];
                        const clip = vec3(screenUV.mul(2).sub(1), float(-1));
                        const point = invMat.mul(vec4(clip, float(1)));
                        const pDiv = point.xyz.div(point.w);
                        const sunPos = this.cloudUniforms.worldToECEF
                            .mul(vec4(pDiv, float(1)))
                            .xyz.add(this.cloudUniforms.altitudeCorrection);
                        const rayDir = this.cloudUniforms.sunDirection.negate().normalize();

                        const a = sunPos;
                        const b = dot(rayDir, a).mul(2);
                        const shadowR = this.cloudUniforms.bottomRadius.add(
                            this.cloudUniforms.shadowTopHeight
                        );
                        const c = dot(a, a).sub(shadowR.mul(shadowR));
                        const disc = b.mul(b).sub(c.mul(4));
                        const rayNear = max(
                            float(0),
                            disc.lessThan(0).select(float(0), b.negate().sub(sqrt(disc)).mul(0.5))
                        );
                        const rayOrigin = rayNear.mul(rayDir).add(sunPos);

                        const frontPosition = frontDepth.mul(rayDir).add(rayOrigin);
                        const frontWorld = this.cloudUniforms.ecefToWorld.mul(
                            vec4(frontPosition.sub(this.cloudUniforms.altitudeCorrection), 1)
                        ).xyz;
                        const prevClip = this.cloudUniforms.reprojectionMatrices[i].mul(
                            vec4(frontWorld, 1)
                        );
                        const prevUv = prevClip.xy.div(prevClip.w).mul(0.5).add(0.5);

                        const result = currentColor.toVar();

                        {
                            const inBounds = prevUv.x
                                .greaterThanEqual(0)
                                .and(prevUv.x.lessThanEqual(1))
                                .and(prevUv.y.greaterThanEqual(0))
                                .and(prevUv.y.lessThanEqual(1));

                            If(inBounds, () => {
                                const historyColor = texture(shadowHistoryTex, prevUv).toConst();
                                // A non-finite history texel must not enter the clip box:
                                // vClip / maxUnit evaluates Inf / Inf to NaN, and with 99%
                                // history weight the NaN never leaves the buffer. The
                                // bilinear history fetch then hands it to neighbouring texels
                                // frame by frame, and receivers sampling it go pitch black.
                                // Fall back to the current sample, which clears the texel.
                                const historyFinite = historyColor
                                    .abs()
                                    .lessThan(vec4(HALF_FLOAT_MAX))
                                    .all();
                                const historySafe = historyFinite.select(
                                    historyColor,
                                    currentColor
                                );
                                const clipped = _varianceClippingResolve(
                                    shadowColorTex,
                                    coord,
                                    currentColor,
                                    historySafe,
                                    _shadowVarianceGamma
                                );
                                result.assign(mix(clipped, currentColor, float(0.01)));
                            });
                        }

                        return result;
                    })();

                    resolveEntries[`c${i}`] = perCascade;
                }
                this.shadowResolveMaterial.fragmentNode = mrt(resolveEntries);
                this.shadowResolveMaterial.needsUpdate = true;
            }
        }
    }

    override dispose(): void {
        this.releaseGroundShadow();
        this.lowResRT.dispose();
        this.historyRT.dispose();
        this.resolveRT.dispose();
        this.shadowMRT.dispose();
        this.shadowResolvedMRT.dispose();
        this.shadowHistoryMRT.dispose();
        this.lowResMaterial.dispose();
        this.resolveMaterial.dispose();
        this.shadowMaterial.dispose();
        this.shadowResolveMaterial.dispose();
        this.mesh.geometry.dispose();
        super.dispose();
    }

    /**
     * Stop lighting the ground from this node's shadow frames. The atlas itself
     * is the atmosphere context's and outlives the node: lit materials keep
     * their binding to it, gated off, and the next cloud node fills the same
     * one. Only an atlas nobody shares is released here.
     */
    private releaseGroundShadow(): void {
        if (this._renderer == null) {
            this.shadowArrayTexture.dispose();
            return;
        }
        let context: CloudShadowSource;
        try {
            context = getAtmosphereContext(this._renderer);
        } catch {
            this.shadowArrayTexture.dispose(); // The context is already gone (teardown).
            return;
        }
        unlinkCloudShadow(context, this);
    }
}

export const cloudRender = (
    colorNode: Node<"vec4">,
    depthNode?: Node | null,
    renderer?: Renderer
): CloudRenderNode => new CloudRenderNode(colorNode, depthNode, renderer);
