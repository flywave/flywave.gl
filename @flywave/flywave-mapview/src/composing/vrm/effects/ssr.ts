// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */
// (TSL node types are intentionally loose — same convention as the other
// effect/node files: fogLight, TemporalAntialiasNode, bloom.)

import {
    TempNode,
    depthToViewZ,
    inverseProjectionMatrix,
    projectionMatrix,
    screenToPositionView
} from "@flywave/flywave-atmosphere";
import {
    Break,
    clamp,
    cos,
    dot,
    exp2,
    float,
    Fn,
    floor,
    fract,
    If,
    Loop,
    max,
    min,
    mix,
    normalize,
    reflect,
    screenUV,
    select,
    sin,
    sqrt,
    texture,
    uint,
    uniform,
    uv,
    uvec3,
    varying,
    vec2,
    vec3,
    vec4
} from "three/tsl";
import type { TextureNode, Camera, Node } from "three/webgpu";
import {
    FloatType,
    HalfFloatType,
    LinearFilter,
    NearestFilter,
    NodeMaterial,
    NodeUpdateType,
    QuadMesh,
    RedFormat,
    RendererUtils,
    RenderTarget,
    Vector2
} from "three/webgpu";

/**
 * Screen-space reflections — a port of UE 5.8.4 SSRT.
 *
 * Reference (Engine/… unless noted):
 *   - `Shaders/Private/SSRT/SSRTRayCast.ush` — ray setup and the hierarchical march
 *   - `Shaders/Private/SSRT/SSRTReflections.usf` — the per-pixel reflection shader
 *   - `Source/Runtime/Renderer/Private/ScreenSpaceRayTracing.cpp` — quality / params
 *   - `Shaders/Private/ReflectionEnvironmentPixelShader.usf` — how the result is applied
 *
 * UE's default path is the full-screen pixel shader (r.SSR.TiledComposite and
 * r.SSR.Compute both default to 0):
 *
 *   1. Furthest HZB — a point-sampled depth pyramid whose base level is half
 *      the view resolution (SceneTextureReductions.cpp:129-140, HZB.cpp:45).
 *   2. Trace — `ScreenSpaceReflections()` walks the HZB in batches of four
 *      samples, climbing mip levels with roughness, and refines a hit by a
 *      line-segment intersection with the depth difference (the binary search
 *      next to it is `#if 0` in UE).
 *   3. Apply — `SceneColor += Reflection × EnvBRDF(Specular, Roughness, NoV)`
 *      (ReflectionEnvironmentPixelShader.usf:121-142, :287).
 *
 * Three passes per frame, all rendered in `updateBefore` like the TAA node:
 * the HZB (one quad per level), the trace (at `resolutionScale`), and the
 * apply pass at full resolution. The chain only reads the apply target.
 *
 * Adaptations forced by the engine:
 *   - GBuffer: the `ssrData` MRT stands in for the GBuffer — xy = octahedral
 *     view-space normal, z = reflectivity (used as F0), w = roughness. Only
 *     pixels with reflectivity > 0.01 are a "valid material".
 *   - View space: the render camera is pinned at the origin (relative-to-eye),
 *     so view space stands in for UE's translated world space.
 *   - Radiance source: UE reads the previous frame's TAA history. This node is
 *     the head of the chain, ahead of any AA, so there is none to read — that
 *     is UE's own "TemporalAAHistory invalid" branch
 *     (ScreenSpaceRayTracing.cpp:1050-1056), where the current scene color is
 *     sampled at the hit position.
 *   - Sky/IBL specular is computed inside the materials here, so the
 *     `(1 - hit)` attenuation UE applies to it in the same pass is not done.
 *   - No denoiser and no separate temporal pass: the main AA accumulates.
 *
 * Not ported because UE does not run them by default: the tiled composite
 * (`DefaultSSRTiles.usf`), the velocity-texture reprojection, the SSGI
 * previous-frame mip reduction, and clear coat / anisotropy.
 *
 * Depth conventions (flywave-dev skill, iron rule 1): REVERSED depth — cleared
 * 0 is the far plane (= UE's FarDepthValue), so "there is geometry" is
 * `depth > 0`. Scene textures are read with texel-center UV sampling; the
 * internal passes use a quad-relative UV because `screenUV` (fragment position
 * / base-level size) only covers a sub-rectangle when rendering into a mip
 * level.
 */

/** SSRT_SAMPLE_BATCH_SIZE (SSRTRayCast.ush:6). */
const SAMPLE_BATCH_SIZE = 4;
/** The mirror fast path marches NumSteps * NumRays capped at 24 (SSRTReflections.usf:236). */
const MAX_MARCH_STEPS = 24;
const MAX_MARCH_BATCHES = MAX_MARCH_STEPS / SAMPLE_BATCH_SIZE;
/** SSR_QUALITY 4 shoots 12 rays (SSRTReflections.usf:217). */
const MAX_RAYS = 12;
/** RayCast() starts one level above the HZB base (SSRTRayCast.ush:660). */
const START_MIP_LEVEL = 1;
/** WorldTMaxClamp default (SSRTRayCast.ush:77). */
const DEFAULT_MAX_RAY_DISTANCE = 1000000;
/** SlopeCompareToleranceScale for SSR (SSRTRayCast.ush:643). */
const SLOPE_COMPARE_TOLERANCE_SCALE = 4;

const sizeScratch = new Vector2();

/**
 * Top-left-origin [0,1]² coordinate of the fullscreen triangle, independent of
 * the bound target's size and mip level. `uv()` of three's QuadMesh is the
 * quad position with y already counting down from the top.
 */
const quadUV = /*@__PURE__*/ varying(uv());

/**
 * Octahedral normal packing — vec3 unit normal → vec2 in [0,1]. Used by the
 * material-side `ssrData` MRT entry (see MapRenderingManager) and decoded by
 * the trace pass.
 */
export const packOctahedralNormal = (n: Node<"vec3">): Node<"vec2"> => {
    const p = n.xy.div(n.x.abs().add(n.y.abs()).add(n.z.abs())).toVar();
    const wrap = vec2(1, 1).sub(p.yx.abs()).mul(sign2(p.xy)).toVar();
    return select(n.z.lessThan(0), wrap, p).mul(0.5).add(0.5);
};

/** Inverse of {@link packOctahedralNormal}. */
export const unpackOctahedralNormal = (f: Node<"vec2">): Node<"vec3"> => {
    const e = f.mul(2).sub(1).toVar();
    const n = vec3(e.x, e.y, float(1).sub(e.x.abs()).sub(e.y.abs())).toVar();
    const t = n.z.negate().max(0).toVar();
    n.x.addAssign(select(n.x.greaterThanEqual(0), t.negate(), t));
    n.y.addAssign(select(n.y.greaterThanEqual(0), t.negate(), t));
    return normalize(n);
};

const sign2 = (v: Node<"vec2">): Node<"vec2"> => vec2(v.x.sign(), v.y.sign());

/**
 * InterleavedGradientNoise (RandomInterleavedGradientNoise.ush:11-21), on
 * integer pixel coordinates; Epic's frame shift is `(47, 17) * 0.695`.
 */
const interleavedGradientNoise = (
    pixelPos: Node<"vec2">,
    frameMod8: Node<"float">
): Node<"float"> => {
    const shifted = pixelPos.add(frameMod8.mul(vec2(47, 17).mul(0.695)));
    return fract(dot(shifted, vec2(0.06711056, 0.00583715)).mul(52.9829189));
};

/**
 * Rand3DPCG16 (RandomPCG.ush:12-45): one LCG step, six MAD Feistel rounds,
 * keeping the top 16 bits.
 */
const rand3DPCG16 = (seed: Node<"uvec3">): Node<"uvec3"> => {
    const v = seed.toVar();
    v.mulAssign(uvec3(uint(1664525)));
    v.addAssign(uvec3(uint(1013904223)));
    v.x.addAssign(v.y.mul(v.z));
    v.y.addAssign(v.z.mul(v.x));
    v.z.addAssign(v.x.mul(v.y));
    v.x.addAssign(v.y.mul(v.z));
    v.y.addAssign(v.z.mul(v.x));
    v.z.addAssign(v.x.mul(v.y));
    return uvec3(v.x, v.y, v.z).shiftRight(uvec3(uint(16)));
};

/** Rand16ToFloat (RandomPCG.ush:107-110). */
const rand16ToFloat = (bits: Node<"uint">): Node<"float"> => float(bits).mul(1 / 65536);

/** `reversebits(Index) >> 16` of Hammersley16: the low 16 bits, bit-reversed. */
const reverseBits16 = (index: Node<"uint">): Node<"uint"> => {
    const r = index.toVar();
    r.assign(
        r
            .bitAnd(uint(0xaaaa))
            .shiftRight(uint(1))
            .bitOr(r.bitAnd(uint(0x5555)).shiftLeft(uint(1)))
    );
    r.assign(
        r
            .bitAnd(uint(0xcccc))
            .shiftRight(uint(2))
            .bitOr(r.bitAnd(uint(0x3333)).shiftLeft(uint(2)))
    );
    r.assign(
        r
            .bitAnd(uint(0xf0f0))
            .shiftRight(uint(4))
            .bitOr(r.bitAnd(uint(0x0f0f)).shiftLeft(uint(4)))
    );
    r.assign(r.shiftRight(uint(8)).bitOr(r.shiftLeft(uint(8)).bitAnd(uint(0xff00))));
    return r;
};

/** Hammersley16 (MonteCarlo.ush:65-69). */
const hammersley16 = (
    index: Node<"uint">,
    numSamples: Node<"uint">,
    randomX: Node<"uint">,
    randomY: Node<"uint">
): Node<"vec2"> => {
    const e1 = fract(float(index).div(float(numSamples)).add(rand16ToFloat(randomX)));
    const e2 = rand16ToFloat(reverseBits16(index).bitXor(randomY));
    return vec2(e1, e2);
};

/** GetTangentBasis (MonteCarlo.ush:13-21); the third column is `n` itself. */
const tangentBasis = (n: Node<"vec3">) => {
    const s = select(n.z.greaterThanEqual(0), float(1), float(-1)).toVar();
    const a = float(-1).div(s.add(n.z)).toVar();
    const b = n.x.mul(n.y).mul(a).toVar();
    const tangentX = vec3(
        float(1).add(s.mul(a).mul(n.x.mul(n.x))),
        s.mul(b),
        s.negate().mul(n.x)
    ).toVar();
    const tangentY = vec3(s.mul(b), s.add(a.mul(n.y.mul(n.y))), s.negate().mul(n.y)).toVar();
    return { tangentX, tangentY };
};

/**
 * ImportanceSampleVisibleGGX (MonteCarlo.ush:442-471) with
 * GGX_BOUNDED_VNDF_SAMPLING, in tangent space. Only the normal is returned;
 * SSR never consumes the PDF.
 */
const importanceSampleVisibleGGX = (
    e: Node<"vec2">,
    alpha: Node<"float">,
    tangentV: Node<"vec3">
): Node<"vec3"> => {
    // stretch
    const vh = normalize(vec3(tangentV.x.mul(alpha), tangentV.y.mul(alpha), tangentV.z)).toVar();
    const phi = e.x.mul(2 * Math.PI).toVar();
    // "Sampling Visible GGX Normals with Spherical Caps" (Dupuy & Benyoub, HPG 2023)
    const boundedAlpha = clamp(alpha, 0, 1).toVar();
    const s = float(1)
        .add(sqrt(tangentV.x.mul(tangentV.x).add(tangentV.y.mul(tangentV.y))))
        .toVar();
    const alpha2 = boundedAlpha.mul(boundedAlpha).toVar();
    const s2 = s.mul(s).toVar();
    const k = s2
        .sub(alpha2.mul(s2))
        .div(s2.add(alpha2.mul(tangentV.z.mul(tangentV.z))))
        .toVar();
    const z = mix(float(1), k.negate().mul(vh.z), e.y).toVar();
    const sinTheta = sqrt(clamp(float(1).sub(z.mul(z)), 0, 1)).toVar();
    const x = sinTheta.mul(cos(phi)).toVar();
    const y = sinTheta.mul(sin(phi)).toVar();
    const h = vec3(x, y, z).add(vh).toVar();
    // unstretch
    return normalize(vec3(alpha.mul(h.x), alpha.mul(h.y), max(h.z, 0)));
};

/** Luminance (Common.ush:730-746). */
const luminance = (rgb: Node<"vec3">): Node<"float"> =>
    dot(rgb, vec3(0.2126390059, 0.7151686788, 0.0721923154));

/** ComputeHitVignetteFromScreenPos (SSRTRayCast.ush:674-681), on NDC xy. */
const computeHitVignette = (screenPos: Node<"vec2">): Node<"float"> => {
    const vignette = clamp(screenPos.abs().mul(5).sub(4), 0, 1);
    return clamp(float(1).sub(dot(vignette, vignette)), 0, 1);
};

/**
 * GetStepScreenFactorToClipAtScreenEdge (SSRTRayCast.ush:46-56). The divisors
 * are floored so an axis-aligned step does not divide by zero.
 */
const stepScreenFactorToClipAtScreenEdge = (
    rayStartScreen: Node<"vec2">,
    rayStepScreen: Node<"vec2">
): Node<"float"> => {
    const invFactor = rayStepScreen.length().mul(0.5).max(1e-12);
    const overshoot = rayStepScreen.add(rayStartScreen.mul(invFactor)).abs().sub(invFactor).max(0);
    const s = float(1).sub(overshoot.div(rayStepScreen.abs().max(1e-8)));
    return min(s.x, s.y).div(invFactor);
};

/** EnvBRDFApproxLazarov (BRDF.ush:610-620). */
const envBRDFApproxLazarov = (roughness: Node<"float">, noV: Node<"float">): Node<"vec2"> => {
    const r = vec4(-1, -0.0275, -0.572, 0.022)
        .mul(roughness)
        .add(vec4(1, 0.0425, 1.04, -0.04))
        .toVar();
    const a004 = min(r.x.mul(r.x), exp2(noV.mul(-9.28)))
        .mul(r.x)
        .add(r.y)
        .toVar();
    return vec2(-1.04, 1.04).mul(a004).add(r.zw);
};

/** EnvBRDFApprox for a grayscale specular color (BRDF.ush:622-631). */
const envBRDFApprox = (
    specular: Node<"float">,
    roughness: Node<"float">,
    noV: Node<"float">
): Node<"float"> => {
    const ab = envBRDFApproxLazarov(roughness, noV);
    // Anything less than 2% is physically impossible and is instead considered to be shadowing
    const f90 = clamp(specular.mul(50), 0, 1);
    return specular.mul(ab.x).add(f90.mul(ab.y));
};

export class SSRNode extends TempNode {
    static override get type(): string {
        return "SSRNode";
    }

    colorNode: TextureNode;
    depthNode: TextureNode;
    ssrDataNode: TextureNode;
    camera: Camera;

    /**
     * SSRParams (ScreenSpaceRayTracing.cpp:348-352): x = intensity, y = roughness
     * mask scale. Live-tunable parameters are uniforms — config changes never rebuild.
     */
    readonly uSSRParams = uniform(new Vector2(1, -2 / 0.6));
    /** r.SSR.Quality → ESSRQuality 1..4 (ScreenSpaceRayTracing.cpp:748-777). */
    readonly uQuality = uniform(3);
    /** View.StateFrameIndexMod8. */
    readonly uFrameIndexMod8 = uniform(0);
    /** WorldTMaxClamp of InitScreenSpaceRayFromWorldSpace. */
    readonly uMaxRayDistance = uniform(DEFAULT_MAX_RAY_DISTANCE);
    /** Trace target size — the march seeds its noise from trace pixel coordinates. */
    readonly uTraceSize = uniform(new Vector2(1, 1));
    /** Highest HZB level (NumMips - 1). */
    readonly uHzbMaxLevel = uniform(0);
    /** Debug visualization mode. */
    readonly uDebug = uniform(0);

    /** 0.25–1; consumed by setSize, not by the shaders. */
    resolutionScale = 0.5;

    private readonly traceRT = this.createRenderTarget("Trace", HalfFloatType);
    private readonly compositeRT = this.createRenderTarget("Composite", HalfFloatType);
    /**
     * HZB ping-pong. A level is reduced from the previous level, and WebGPU
     * rejects a texture that is both sampled and written within one pass —
     * even at different mip levels. So even levels live in one texture and odd
     * levels in the other; the trace picks the texture by level parity.
     */
    private readonly hzbEvenRT = this.createHzbRenderTarget("HZB Even");
    private readonly hzbOddRT = this.createHzbRenderTarget("HZB Odd");
    private readonly traceMaterial = new NodeMaterial();
    private readonly compositeMaterial = new NodeMaterial();
    private readonly hzbMaterials: NodeMaterial[] = [];
    private hzbLevelCount = 0;
    private readonly mesh = new QuadMesh();
    private rendererState?: RendererUtils.RendererState;
    private m_frameIndex = 0;

    constructor(
        colorNode: TextureNode,
        depthNode: TextureNode,
        ssrDataNode: TextureNode,
        camera: Camera
    ) {
        super("vec4");
        // Same phase as the scene pass node: the pass is FRAME-scoped and
        // runs first in build order, so the depth and color read below are
        // always this frame's.
        this.updateBeforeType = NodeUpdateType.FRAME;
        this.colorNode = colorNode;
        this.depthNode = depthNode;
        this.ssrDataNode = ssrDataNode;
        this.camera = camera;
        this.traceMaterial.name = "SSR [Trace]";
        this.compositeMaterial.name = "SSR [Composite]";
        this.mesh.name = "SSR";
    }

    private createRenderTarget(name: string, type: typeof HalfFloatType): RenderTarget {
        const rt = new RenderTarget(1, 1, { depthBuffer: false, type });
        rt.texture.minFilter = LinearFilter;
        rt.texture.magFilter = LinearFilter;
        rt.texture.name = `SSR [${name}]`;
        return rt;
    }

    /**
     * One R32F level chain, point-sampled like UE's HZB. Full float is
     * required: a reversed-Z scene depth is ~1e-4 at map range and the march
     * compares differences far below half precision.
     */
    private createHzbRenderTarget(name: string): RenderTarget {
        const rt = new RenderTarget(1, 1, {
            depthBuffer: false,
            type: FloatType,
            format: RedFormat
        });
        rt.texture.minFilter = NearestFilter;
        rt.texture.magFilter = NearestFilter;
        rt.texture.name = `SSR [${name}]`;
        return rt;
    }

    setConfig(config: {
        maxRayDistance: number;
        thickness: number;
        edgeFade: number;
        maxRoughness: number;
        intensity: number;
        binarySearchIterations: number;
        resolutionScale: number;
        debug?: number;
        quality?: number;
    }): void {
        // Control panels may hand over strings (select inputs) — coerce.
        const quality = Number(config.quality ?? this.uQuality.value);
        // ComputeRoughnessMaskScale (ScreenSpaceRayTracing.cpp:314-324):
        // f(MaxRoughness) = 0 and f(MaxRoughness / 2) = 1.
        const maxRoughness = Math.min(Math.max(Number(config.maxRoughness), 0.01), 1);
        const maskScale = (-2 / maxRoughness) * (quality < 3 ? 2 : 1);
        // SSRParams.r = ScreenSpaceReflectionIntensity * 0.01; the engine's
        // intensity is already the 0..2 multiplier (1 = UE's default 100).
        this.uSSRParams.value.set(Number(config.intensity), maskScale);
        this.uQuality.value = quality;
        this.uMaxRayDistance.value = Number(config.maxRayDistance);
        this.uDebug.value = Number(config.debug ?? 0);
        this.resolutionScale = Number(config.resolutionScale);
        // thickness / edgeFade / binarySearchIterations belong to the previous
        // raymarcher; SSRT has no counterpart (its binary refinement is dead
        // code and the edge fade is a fixed formula). Kept for the config shape.
    }

    private setSize(width: number, height: number): void {
        const traceWidth = Math.max(1, Math.floor(width * this.resolutionScale));
        const traceHeight = Math.max(1, Math.floor(height * this.resolutionScale));
        if (this.traceRT.width !== traceWidth || this.traceRT.height !== traceHeight) {
            this.traceRT.setSize(traceWidth, traceHeight);
            this.uTraceSize.value.set(traceWidth, traceHeight);
        }
        if (this.compositeRT.width !== width || this.compositeRT.height !== height) {
            this.compositeRT.setSize(width, height);
        }

        // HZB base = half the view resolution, one level per halving down to a
        // 2-texel edge (SceneTextureReductions.cpp:129-140).
        const hzbWidth = Math.max(width >> 1, 1);
        const hzbHeight = Math.max(height >> 1, 1);
        if (this.hzbEvenRT.width !== hzbWidth || this.hzbEvenRT.height !== hzbHeight) {
            this.hzbLevelCount = Math.max(Math.floor(Math.log2(Math.max(hzbWidth, hzbHeight))), 1);
            this.uHzbMaxLevel.value = this.hzbLevelCount - 1;
            for (const rt of [this.hzbEvenRT, this.hzbOddRT]) {
                rt.setSize(hzbWidth, hzbHeight);
                // The levels are rendered by hand: the placeholder chain makes
                // the backend allocate every level, and automatic generation
                // stays off so it never overwrites them.
                rt.texture.mipmaps = Array.from({ length: this.hzbLevelCount }, () => ({
                    data: null,
                    width: 1,
                    height: 1
                }));
                rt.texture.generateMipmaps = false;
            }
        }
    }

    override updateBefore({ renderer }: any): void {
        if (renderer == null) return;
        const size = renderer.getDrawingBufferSize(sizeScratch);
        this.setSize(size.x, size.y);
        this.uFrameIndexMod8.value = this.m_frameIndex % 8;
        this.m_frameIndex++;

        this.rendererState = RendererUtils.resetRendererState(renderer, this.rendererState);

        // 1. Furthest HZB (BuildHZBFurthest): the smallest device Z per 2×2 block
        //    — reversed depth, so the minimum is the farthest.
        for (let level = 0; level < this.hzbLevelCount; level++) {
            if (this.hzbMaterials[level] === undefined) {
                this.hzbMaterials[level] = this.buildHzbMaterial(level);
            }
            renderer.setRenderTarget(level % 2 === 0 ? this.hzbEvenRT : this.hzbOddRT, 0, level);
            this.mesh.material = this.hzbMaterials[level];
            this.mesh.render(renderer);
        }

        // 2. Trace.
        renderer.setRenderTarget(this.traceRT);
        this.mesh.material = this.traceMaterial;
        this.mesh.render(renderer);

        // 3. Apply.
        renderer.setRenderTarget(this.compositeRT);
        this.mesh.material = this.compositeMaterial;
        this.mesh.render(renderer);

        RendererUtils.restoreRendererState(renderer, this.rendererState);
    }

    /** Mip level size of a texture with the given base size (floor halving). */
    private static mipSize(size: number, level: number): number {
        return Math.max(size >> level, 1);
    }

    /**
     * One HZB level: the min of the 2×2 block underneath, read at texel centers
     * from the scene depth (level 0) or the previous level's texture.
     */
    private buildHzbMaterial(level: number): NodeMaterial {
        const material = new NodeMaterial();
        material.name = `SSR [HZB ${level}]`;
        const sourceSize = vec2(
            SSRNode.mipSize(this.hzbEvenRT.width * 2, level),
            SSRNode.mipSize(this.hzbEvenRT.height * 2, level)
        );
        const levelSize = vec2(
            SSRNode.mipSize(this.hzbEvenRT.width, level),
            SSRNode.mipSize(this.hzbEvenRT.height, level)
        );
        const source =
            level === 0
                ? this.depthNode
                : level % 2 === 1
                ? this.hzbEvenRT.texture
                : this.hzbOddRT.texture;
        const sourceLevel = level - 1;

        material.fragmentNode = Fn(() => {
            const texel = floor(quadUV.mul(levelSize)).mul(2);
            const last = sourceSize.sub(1);
            const read = (ox: number, oy: number): Node<"float"> => {
                const uvAt = texel.add(vec2(ox, oy)).min(last).add(0.5).div(sourceSize);
                return level === 0
                    ? this.depthNode.sample(uvAt).r
                    : texture(source, uvAt).level(sourceLevel).r;
            };
            return min(min(read(0, 0), read(1, 0)), min(read(0, 1), read(1, 1)));
        })();
        return material;
    }

    /**
     * HZB read with an explicit level, point-filtered like UE's SF_Point
     * sampler: nearest mip, no filtering.
     */
    private sampleHzb(hzbUv: Node<"vec2">, level: Node<"float">): Node<"float"> {
        const nearest = clamp(level, 0, this.uHzbMaxLevel).round().toVar();
        const fromEven = nearest.sub(nearest.div(2).floor().mul(2)).lessThan(0.5);
        return select(
            fromEven,
            texture(this.hzbEvenRT.texture, hzbUv).level(nearest).r,
            texture(this.hzbOddRT.texture, hzbUv).level(nearest).r
        );
    }

    /**
     * RayCast() (SSRTRayCast.ush:630-672): InitScreenSpaceRayFromWorldSpace
     * followed by CastScreenSpaceRay with the default casting settings (no tile
     * info, no early stop on uncertain samples). Emitted into the calling Fn
     * scope; returns whether the ray hit and leaves the hit in `hitUvz` —
     * viewport UV and device Z.
     *
     * UE's view space has +Z forward with a positive SceneDepth, three's has
     * -Z forward. Clip Z needs no mapping: WebGPU shares UE's [0, 1] clip
     * range, so clip Z / W is the device Z stored in the depth buffer. Both
     * are reversed depth, so the far plane is 0.
     */
    private emitRayCast(
        rayOrigin: Node<"vec3">,
        rayDir: Node<"vec3">,
        roughness: Node<"float">,
        sceneDepth: Node<"float">,
        numSteps: Node<"uint">,
        stepOffset: Node<"float">,
        hitUvz: Node<"vec3">
    ): Node<"bool"> {
        const proj = projectionMatrix(this.camera);
        const isPerspective = this.camera.isPerspectiveCamera === true;

        // ---- InitScreenSpaceRayFromWorldSpace (:69-121) ----
        const worldTMax = min(sceneDepth, this.uMaxRayDistance).toVar();
        // (:83) A ray closing on the camera stops at 5% of its start depth.
        const rayEndDistance = select(
            rayDir.z.greaterThan(0),
            min(sceneDepth.mul(0.95).div(rayDir.z), worldTMax),
            worldTMax
        ).toVar();
        const startClip = proj.mul(vec4(rayOrigin, 1)).toVar();
        const endClip = proj.mul(vec4(rayOrigin.add(rayDir.mul(rayEndDistance)), 1)).toVar();
        // (:93-94) The start position moved to the ray's end depth.
        const depthClip = startClip.add(proj.mul(vec4(0, 0, rayEndDistance.negate(), 0))).toVar();

        const startNdc = startClip.xyz.div(startClip.w).toVar();
        const endNdc = endClip.xyz.div(endClip.w).toVar();
        const depthScreenZ = depthClip.z.div(depthClip.w).toVar();
        const startScreen = vec3(startNdc.xy, startNdc.z).toVar();
        const stepScreen = vec3(endNdc.xy.sub(startNdc.xy), endNdc.z.sub(startNdc.z)).toVar();
        // (:100-111) bExtendRayToScreenBorder: scaled, never clamped, so the
        // ray reaches the screen border whatever its world length was.
        stepScreen.mulAssign(stepScreenFactorToClipAtScreenEdge(startScreen.xy, stepScreen.xy));
        // (:112-119) CompareTolerance.
        const slope = startScreen.z.sub(depthScreenZ).mul(SLOPE_COMPARE_TOLERANCE_SCALE);
        const compareTolerance = (
            isPerspective ? max(stepScreen.z.abs(), slope) : max(float(0), slope)
        )
            .mul(float(1).div(float(numSteps)))
            .toVar();

        // ---- CastScreenSpaceRay (:255-627) ----
        // (:275-287) Screen space → HZB UV space (HZBUvFactor is 1 here: the
        // pyramid covers exactly the view), then the per-step vectors.
        const ndcToUv = vec2(0.5, -0.5);
        const invSteps = float(1).div(float(numSteps));
        const rayStartUvz = vec3(startScreen.xy.mul(ndcToUv).add(0.5), startScreen.z).toVar();
        const rayStepUvz = vec3(stepScreen.xy.mul(ndcToUv), stepScreen.z).mul(invSteps).toVar();
        const rayUvz = rayStartUvz.add(rayStepUvz.mul(stepOffset)).toVar();
        const level = float(START_MIP_LEVEL).toVar();
        const levelStep = float(8).mul(invSteps).mul(roughness).toVar();
        const lastDiff = float(0).toVar();
        const batchIndex = float(0).toVar();
        const sampleDiff = vec4(0).toVar();
        const sampleHit = vec4(0).toVar();

        Loop(MAX_MARCH_BATCHES, ({ i }) => {
            If(float(i).mul(SAMPLE_BATCH_SIZE).greaterThanEqual(float(numSteps)), () => {
                Break();
            });
            batchIndex.assign(float(i));

            const samples: { uvz: Node<"vec3">; sceneZ: Node<"float"> }[] = [];
            for (let j = 0; j < SAMPLE_BATCH_SIZE; j++) {
                // (:420-421) Sample j sits at i + j + 1 steps.
                const uvz = rayUvz
                    .add(
                        rayStepUvz.mul(
                            float(i)
                                .mul(SAMPLE_BATCH_SIZE)
                                .add(j + 1)
                        )
                    )
                    .toVar();
                // (:424-428) Two samples per mip level, climbing with roughness.
                const sceneZ = this.sampleHzb(uvz.xy, level).toVar();
                samples.push({ uvz, sceneZ });
                if (j % 2 === 1) level.addAssign(levelStep);
            }
            const diffs: Node<"float">[] = [];
            const hits: Node<"float">[] = [];
            for (const { uvz, sceneZ } of samples) {
                // (:451) MultipleSampleDepthDiff = SamplesZ - SampleDepth
                const diff = uvz.z.sub(sceneZ).toVar();
                // (:453) hit = |diff + tolerance| < tolerance and not the far plane
                const hit = select(
                    diff
                        .add(compareTolerance)
                        .abs()
                        .lessThan(compareTolerance)
                        .and(sceneZ.greaterThan(0)),
                    float(1),
                    float(0)
                ).toVar();
                diffs.push(diff);
                hits.push(hit);
            }
            sampleDiff.assign(vec4(diffs[0], diffs[1], diffs[2], diffs[3]));
            sampleHit.assign(vec4(hits[0], hits[1], hits[2], hits[3]));
            // (:462, :469-472) Stop once a sample of the batch hit.
            If(hits[0].add(hits[1]).add(hits[2]).add(hits[3]).greaterThan(0), () => {
                Break();
            });
            // (:474) LastDiff = MultipleSampleDepthDiff.w
            lastDiff.assign(sampleDiff.w);
        });

        const batchHit = sampleHit.x
            .add(sampleHit.y)
            .add(sampleHit.z)
            .add(sampleHit.w)
            .greaterThan(0);
        If(batchHit, () => {
            // (:544-607) The first hit of the batch against the sample before it.
            const depthDiff0 = sampleDiff.z.toVar();
            const depthDiff1 = sampleDiff.w.toVar();
            const time0 = float(3).toVar();
            If(sampleHit.z.greaterThan(0), () => {
                depthDiff0.assign(sampleDiff.y);
                depthDiff1.assign(sampleDiff.z);
                time0.assign(2);
            });
            If(sampleHit.y.greaterThan(0), () => {
                depthDiff0.assign(sampleDiff.x);
                depthDiff1.assign(sampleDiff.y);
                time0.assign(1);
            });
            If(sampleHit.x.greaterThan(0), () => {
                depthDiff0.assign(lastDiff);
                depthDiff1.assign(sampleDiff.x);
                time0.assign(0);
            });
            time0.addAssign(batchIndex.mul(SAMPLE_BATCH_SIZE));

            // Find more accurate hit using line segment intersection
            const span = depthDiff0.sub(depthDiff1).toVar();
            const timeLerp = clamp(
                select(span.abs().lessThan(1e-30), float(0), depthDiff0.div(span)),
                0,
                1
            );
            hitUvz.assign(rayUvz.add(rayStepUvz.mul(time0.add(timeLerp))));
        });
        return batchHit;
    }

    /**
     * Trace pass — `ScreenSpaceReflections()` (SSRTReflections.usf:105-416).
     * Output: reflection radiance (rgb) and the hit fraction (a).
     */
    private setupTrace(): Node {
        const { depthNode, ssrDataNode, colorNode, camera } = this;

        return Fn(() => {
            const result = vec4(0).toVar();
            // Every scene-texture read is a texel-center read of the trace target.
            const pixelPos = floor(quadUV.mul(this.uTraceSize)).toVar();
            const uv = pixelPos.add(0.5).div(this.uTraceSize).toVar();

            const data = ssrDataNode.sample(uv).toVar();
            const reflectivity = data.z;
            const roughness = data.w;
            const depth = depthNode.sample(uv).r.toVar();
            // GetRoughnessFade (:45-49)
            const roughnessFade = min(roughness.mul(this.uSSRParams.y).add(2), 1).toVar();
            const N = unpackOctahedralNormal(data.xy).toVar();
            // Early out (:176): no valid material on sky pixels, and nothing to trace without depth.
            const traced = roughnessFade
                .greaterThan(0)
                .and(reflectivity.greaterThan(0.01))
                .and(depth.greaterThan(0))
                .toVar();
            const debugUv = vec2(0).toVar();

            If(traced, () => {
                const viewZ = depthToViewZ(depth, camera).toVar();
                const positionView = screenToPositionView(
                    uv,
                    depth,
                    viewZ,
                    projectionMatrix(camera),
                    inverseProjectionMatrix(camera)
                ).toVar();
                const V = normalize(positionView.negate()).toVar();
                const sceneDepth = viewZ.negate().toVar();
                const a = roughness.mul(roughness).toVar();

                // SSR_QUALITY table (:198-218); the shader permutation becomes a
                // uniform switch. No denoiser output: quality 2 is not glossy.
                const numSteps = uint(8).toVar();
                const numRays = uint(4).toVar();
                const bGlossy = float(1).toVar();
                If(this.uQuality.lessThan(1.5), () => {
                    numSteps.assign(uint(8));
                    numRays.assign(uint(1));
                    bGlossy.assign(0);
                })
                    .ElseIf(this.uQuality.lessThan(2.5), () => {
                        numSteps.assign(uint(16));
                        numRays.assign(uint(1));
                        bGlossy.assign(0);
                    })
                    .ElseIf(this.uQuality.lessThan(3.5), () => {
                        numSteps.assign(uint(8));
                        numRays.assign(uint(4));
                        bGlossy.assign(1);
                    })
                    .Else(() => {
                        numSteps.assign(uint(12));
                        numRays.assign(uint(12));
                        bGlossy.assign(1);
                    });

                const outColor = vec4(0).toVar();
                const hitUvz = vec3(0).toVar();
                const { tangentX, tangentY } = tangentBasis(N);
                const tangentV = vec3(dot(tangentX, V), dot(tangentY, V), dot(N, V)).toVar();
                const reflectDir = (h: Node<"vec3">): Node<"vec3"> => {
                    // Tangent space → view space, then L = 2 * dot(V, H) * H - V (:253-254)
                    const H = tangentX.mul(h.x).add(tangentY.mul(h.y)).add(N.mul(h.z)).toVar();
                    return H.mul(dot(V, H).mul(2)).sub(V).toVar();
                };
                const sampleHit = (): Node<"vec4"> => {
                    // ReprojectHit without a velocity texture (:683-694), in the
                    // no-history variant: the hit stays where it is, only the
                    // screen vignette applies.
                    const hitScreen = vec2(
                        hitUvz.x.mul(2).sub(1),
                        float(1).sub(hitUvz.y.mul(2))
                    ).toVar();
                    // SampleScreenColor (:727-737): negatives and NaN become black, a = 1.
                    const sceneColor = colorNode.sample(hitUvz.xy);
                    return vec4(max(sceneColor.rgb, vec3(0)), float(1)).mul(
                        computeHitVignette(hitScreen)
                    );
                };

                If(numRays.greaterThan(1), () => {
                    // (:223-227) IGN step offset and PCG16 seeds, keyed by StateFrameIndexMod8.
                    const stepOffset = interleavedGradientNoise(pixelPos, this.uFrameIndexMod8)
                        .sub(0.5)
                        .toVar();
                    const random = rand3DPCG16(
                        uvec3(uint(pixelPos.x), uint(pixelPos.y), uint(this.uFrameIndexMod8))
                    ).toVar();
                    // (:234-238) Smooth surfaces take one long march instead of many short ones.
                    If(roughness.lessThan(0.1), () => {
                        numSteps.assign(min(numSteps.mul(numRays), uint(MAX_MARCH_STEPS)));
                        numRays.assign(uint(1));
                    });

                    Loop(MAX_RAYS, ({ i }) => {
                        If(uint(i).greaterThanEqual(numRays), () => {
                            Break();
                        });
                        const rayDir = reflectDir(
                            importanceSampleVisibleGGX(
                                hammersley16(uint(i), numRays, random.x, random.y),
                                a,
                                tangentV
                            )
                        ).toVar();
                        // (:286-289)
                        If(roughness.lessThan(0.1), () => {
                            rayDir.assign(reflect(V.negate(), N));
                        });

                        If(
                            this.emitRayCast(
                                positionView,
                                rayDir,
                                roughness,
                                sceneDepth,
                                numSteps,
                                stepOffset,
                                hitUvz
                            ),
                            () => {
                                debugUv.assign(hitUvz.xy);
                                const sampleColor = sampleHit().toVar();
                                // (:320) Compress the luminance before averaging.
                                sampleColor.rgb.assign(
                                    sampleColor.rgb.mul(
                                        float(1).add(luminance(sampleColor.rgb)).reciprocal()
                                    )
                                );
                                outColor.addAssign(sampleColor);
                            }
                        );
                    });

                    // (:342-344) Average, then undo the compression.
                    outColor.mulAssign(float(numRays).max(0.0001).reciprocal());
                    outColor.rgb.assign(
                        outColor.rgb.mul(float(1).sub(luminance(outColor.rgb)).reciprocal())
                    );
                }).Else(() => {
                    const stepOffset = interleavedGradientNoise(pixelPos, this.uFrameIndexMod8)
                        .sub(0.5)
                        .toVar();
                    const rayDir = vec3(0).toVar();
                    If(bGlossy.greaterThan(0.5), () => {
                        // (:358-370) Rand1SPPDenoiserInput (SSDPublic.ush:25-33).
                        const random = rand3DPCG16(
                            uvec3(uint(pixelPos.x), uint(pixelPos.y), uint(this.uFrameIndexMod8))
                        ).toVar();
                        const e = vec2(rand16ToFloat(random.x), rand16ToFloat(random.y));
                        rayDir.assign(reflectDir(importanceSampleVisibleGGX(e, a, tangentV)));
                    }).Else(() => {
                        rayDir.assign(reflect(V.negate(), N));
                    });

                    If(
                        this.emitRayCast(
                            positionView,
                            rayDir,
                            roughness,
                            sceneDepth,
                            numSteps,
                            stepOffset,
                            hitUvz
                        ),
                        () => {
                            debugUv.assign(hitUvz.xy);
                            outColor.assign(sampleHit());
                        }
                    );
                });

                // (:401-402) Masked by roughness, scaled by intensity.
                outColor.mulAssign(roughnessFade);
                outColor.mulAssign(this.uSSRParams.x);
                result.assign(outColor);
            });

            // Debug views (the control panel's modes):
            //   1 — R/G = UV of the sampled hit, B = coverage × 4;
            //       dim green = traced without a hit; black = not traced.
            //   2 — unpacked view-space normal.
            If(this.uDebug.greaterThan(0.5).and(traced), () => {
                If(this.uDebug.greaterThan(1.5), () => {
                    result.assign(vec4(N.mul(0.5).add(0.5), 1));
                }).Else(() => {
                    result.assign(
                        select(
                            result.a.greaterThan(0),
                            vec4(debugUv, clamp(result.a.mul(4), 0, 1), 1),
                            vec4(0, 0.25, 0, 1)
                        )
                    );
                });
            });

            return result;
        })();
    }

    /**
     * Apply pass — the legacy `ReflectionEnvironment()` path
     * (ReflectionEnvironmentPixelShader.usf:121-142, :282-293):
     * `Lighting.rgb = Reflection.rgb` … `Color.rgb *= EnvBRDF(SpecularColor,
     * Roughness, NoV)`, added to the scene color.
     */
    private setupComposite(): Node {
        const { depthNode, ssrDataNode, colorNode, camera } = this;

        return Fn(() => {
            const base = colorNode.sample(screenUV).toVar();
            const reflection = texture(this.traceRT.texture, screenUV).toVar();
            const data = ssrDataNode.sample(screenUV).toVar();
            const depth = depthNode.sample(screenUV).r.toVar();

            const specularWeight = float(0).toVar();
            If(depth.greaterThan(0).and(data.z.greaterThan(0.01)), () => {
                const viewZ = depthToViewZ(depth, camera).toVar();
                const positionView = screenToPositionView(
                    screenUV,
                    depth,
                    viewZ,
                    projectionMatrix(camera),
                    inverseProjectionMatrix(camera)
                );
                const V = normalize(positionView.negate());
                const noV = clamp(dot(unpackOctahedralNormal(data.xy), V), 0, 1).toVar();
                specularWeight.assign(envBRDFApprox(data.z, data.w, noV));
            });

            const composed = vec4(base.rgb.add(reflection.rgb.mul(specularWeight)), base.a).toVar();
            // Debug views are stored in the trace target and shown as they are.
            return select(this.uDebug.greaterThan(0.5), reflection, composed);
        })();
    }

    override setup(): Node {
        this.traceMaterial.fragmentNode = this.setupTrace();
        this.compositeMaterial.fragmentNode = this.setupComposite();
        return texture(this.compositeRT.texture, screenUV);
    }

    override dispose(): void {
        this.traceRT.dispose();
        this.compositeRT.dispose();
        this.hzbEvenRT.dispose();
        this.hzbOddRT.dispose();
        this.traceMaterial.dispose();
        this.compositeMaterial.dispose();
        for (const material of this.hzbMaterials) material.dispose();
        this.hzbMaterials.length = 0;
        this.mesh.geometry.dispose();
        super.dispose();
    }
}

/**
 * VRM chain entry: insert at the head of the effect chain (linear domain,
 * before clouds/aerial/tone mapping) — the earliest point where the full
 * lit+depth scene exists.
 */
export function ssr(
    colorNode: TextureNode,
    depthNode: TextureNode,
    ssrDataNode: TextureNode,
    camera: Camera
): SSRNode {
    return new SSRNode(colorNode, depthNode, ssrDataNode, camera);
}
