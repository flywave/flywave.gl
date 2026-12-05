/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other
// effect/node files: screenSpaceShadow, fogLight, TemporalAntialiasNode.)

import {
    bitAnd,
    bitXor,
    cross,
    dFdx,
    dFdy,
    float,
    Fn,
    If,
    int,
    ivec2,
    length,
    max,
    min,
    mix,
    reference,
    screenCoordinate,
    select,
    shiftRight,
    sqrt,
    textureLoad,
    uint,
    uvec2,
    uniform,
    uniformArray,
    vec2,
    vec4
} from "three/tsl";
import { Vector2 } from "three/webgpu";

/**
 * Percentage-closer soft shadows for the cascaded sun shadow — the port of
 * UnrealEngine's `DirectionalPCSS` (ShadowPercentageCloserFiltering.ush), the
 * filter behind `r.Shadow.CSM` PCSS. Installed per cascade light as
 * `light.shadow.filterNode` (three's official override point: ShadowNode
 * `filterFn = shadow.filterNode || getShadowFilterFn(type)`), so the cascade
 * selection and fade logic of `CSMShadowNode` keep running untouched.
 *
 * From every shadow-map texel a 16-sample Sobol blocker search estimates the
 * average occluder depth; the distance between the average occluder and the
 * receiver sets the penumbra width (`tan(source angle) × distance`); a
 * 32-sample Sobol PCF whose kernel is stretched into an ellipse along the
 * occluder-UV covariance's longest eigen vector produces the visibility; and a
 * post-PCF sharpening filter re-sharpens edges that fall below the shadow map
 * resolution.
 *
 * Deliberate deviations from the UnrealEngine source, both documented here:
 *  - `PCSS_SHARE_PER_PIXEL_QUAD` is compiled out (UnrealEngine default 2): the
 *    quad-wide sharing of the blocker-search and PCF accumulators relies on
 *    quad-wide message passing whose WebGPU guarantees do not hold at
 *    primitive edges. The engine's temporal antialiasing absorbs the extra
 *    noise.
 *  - UnrealEngine derives the search and penumbra radii from the cascade's
 *    device depth directly (`SearchRadius = SceneDepth * TanLightSourceAngle`),
 *    which assumes the cascade's near plane sits at the light. Our cascade
 *    cameras keep a non-zero near plane, so the same quantities are computed
 *    in light-space meters (orthographic: device z is linear in meters) and
 *    normalized to shadow UV with the cascade's ortho width — identical shape,
 *    exact units.
 *
 * Depth conventions (this engine renders a reversed depth buffer, near = 1):
 * `shadowCoord.z` is the receiver's biased device depth and raw depth samples
 * use the same encoding, so every UnrealEngine compare flips sign: an occluder
 * between the light and the receiver has a LARGER device depth than the
 * receiver (`ShadowDepth - SceneDepth > slope bias`), and the lit term is
 * `saturate((SceneDepth - SampleDepth + bias) * transitionScale + 1)`.
 */

/** UE default sun source angle: 0.5° full diameter (`PCSSParameters.x`). */
const UE_DEFAULT_SUN_SOURCE_ANGLE_DEG = 0.5;

/** `r.Shadow.CSMDepthBias` (10.0) — scales the CSM soft transition. */
const UE_CSM_DEPTH_BIAS = 10.0;

/** Search-radius dilation of anti-aliasing methods 1/2 (`MinFilterSize *= 3`). */
const PCSS_SEARCH_DILATION = 3;

/** `PCSS_SEARCH_BITS` (4) — 16 blocker-search samples. */
const PCSS_SEARCH_BITS = 4;
const PCSS_SEARCH_SAMPLES = 1 << PCSS_SEARCH_BITS;

/** `PCSS_SAMPLE_BITS` (5) — 32 shadow-filtering samples. */
const PCSS_SAMPLE_BITS = 5;
const PCSS_FILTER_SAMPLES = 1 << PCSS_SAMPLE_BITS;

/** `RandomFilterScale` (0.75) applied to the raw penumbra radius. */
const PCSS_RANDOM_FILTER_SCALE = 0.75;

/** `PCSS_MAX_DEPTH_BIAS`'s slope floor: tan(5°) = 0.0872665. */
const PCSS_SLOPE_BIAS_FLOOR = 0.0872665;

/**
 * The 10 Sobol direction numbers of `SobolIndex` (SobolRandom.ush), as vec2
 * bit patterns (≤ 0xffff: exact in f32).
 */
const SOBOL_NUMBERS: Array<[number, number]> = [
    [0x8680, 0x4c80],
    [0xf240, 0x9240],
    [0x8220, 0x0e20],
    [0x4110, 0x1610],
    [0xa608, 0x7608],
    [0x8a02, 0x280a],
    [0xe204, 0x9e04],
    [0xa400, 0x4682],
    [0xe300, 0xa74d],
    [0xb700, 0x9817]
];

/**
 * `View.SobolSamplingTexture`: a 32-entry random uint-pair table looked up by
 * the pixel's 16×16 grid position (`SobolPixel`). UnrealEngine fills it with
 * CPU randomness per session; a seeded table keeps the port deterministic —
 * the values only matter through their xor pattern, and the final `& 0xff00`
 * mask distributes over the xor, so pre-masked entries are equivalent.
 */
function generateSobolSamplingTable(seed: number): Array<[number, number]> {
    // xorshift32: deterministic, uniform bit distribution.
    let s = seed >>> 0;
    const next = (): number => {
        s ^= s << 13;
        s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5;
        s >>>= 0;
        return s;
    };
    const table: Array<[number, number]> = [];
    for (let i = 0; i < 32; ++i) {
        // Match `uint2(Packed, Packed << 8) & 0xff00`: high-byte payloads.
        const packed = next();
        table.push([(packed & 0xff00) >>> 0, ((packed << 8) & 0xff00) >>> 0]);
    }
    return table;
}

const sobolTableNodes = uniformArray(
    generateSobolSamplingTable(0x66e27).map(([x, y]) => new Vector2(x, y)),
    "vec2"
);

const sobolNumberNodes = uniformArray(
    SOBOL_NUMBERS.map(([x, y]) => new Vector2(x, y)),
    "vec2"
);

/**
 * `SobolPixel` (SobolRandom.ush): look up the 32-entry random table by the
 * pixel's 4-bit half tiles. Returns a uvec2 bit pattern.
 */
const sobolPixel = (table: any, pixel: any) => {
    const pixX = uint(pixel.x);
    const low = int(bitAnd(pixX, uint(0xf)));
    const high = int(bitAnd(shiftRight(pixX, uint(4)), uint(0xf))).add(int(16));
    const packedX = bitXor(uvec2(table.element(low)).x, uvec2(table.element(high)).x);
    const packedY = bitXor(uvec2(table.element(low)).y, uvec2(table.element(high)).y);
    return uvec2(bitAnd(packedX, uint(0xff00)), bitAnd(packedY, uint(0xff00)));
};

/**
 * `SobolIndex` (SobolRandom.ush) with a RUNTIME uint index node: xor the
 * direction numbers whose index bit is set (per-bit selects, uniform control
 * flow — call this outside any loop). Returns a uvec2 bit pattern.
 */
const sobolIndexNode = (base: any, index: any, bits: number) => {
    const indexNode = uint(index);
    let result = base;
    for (let b = 0; b < 10 && b < bits; ++b) {
        const number = uvec2(uint(SOBOL_NUMBERS[b][0]), uint(SOBOL_NUMBERS[b][1]));
        const bitSet = bitAnd(indexNode, uint(1 << b)).notEqual(uint(0));
        result = bitXor(result, select(bitSet, number, uvec2(uint(0))));
    }
    return result;
};

/**
 * `SobolIndex` with a COMPILE-TIME JS index (the sample loops are unrolled in
 * JS, mirroring UnrealEngine's UNROLL): the direction-number mask is computed
 * on the CPU, leaving a single bitXor in the shader. Returns a uvec2 node.
 */
const sobolIndexConst = (base: any, index: number, bits: number) => {
    let maskX = 0;
    let maskY = 0;
    for (let b = 0; b < 10 && b < bits; ++b) {
        if ((index & (1 << b)) !== 0) {
            maskX ^= SOBOL_NUMBERS[b][0];
            maskY ^= SOBOL_NUMBERS[b][1];
        }
    }
    return bitXor(base, uvec2(uint(maskX >>> 0), uint(maskY >>> 0)));
};

/** Sobol bit pattern → [0,1)² point (`/ float(0x10000)`, as DirectionalPCSS). */
const sobolToUniform = (sobol: any) => vec2(sobol).mul(1.0 / 0x10000);

/**
 * `UniformSampleDiskConcentricApprox` (MonteCarlo.ush): the equal-area square-
 * to-disk transform from marc-b-reynolds.github.io/math/2017/01/08/SquareDisc.
 */
const uniformSampleDiskConcentricApprox = (e: any) => {
    const sf = e.mul(sqrt(2.0)).sub(sqrt(0.5)).toVar();
    const sq = sf.mul(sf).toVar();
    const root = sqrt(float(2.0).mul(max(sq.x, sq.y)).sub(min(sq.x, sq.y))).toVar();
    const signX = select(sf.x.greaterThan(0), root, root.negate()).toVar();
    const signY = select(sf.y.greaterThan(0), root, root.negate()).toVar();
    return vec2(
        select(sq.x.greaterThan(sq.y), signX, sf.x),
        select(sq.x.greaterThan(sq.y), sf.y, signY)
    );
};

/**
 * Raw depth read of the shadow map at a UV — the texture stores the cascade
 * camera's reversed device depth, the same encoding as `shadowCoord.z`.
 *
 * UE reads it with `Texture2DSampleLevel` on a point sampler, which is the
 * texel fetch `textureLoad` (WGSL's depth-texture level overload wants an
 * i32 level that three does not emit for `.level()`, and an implicit-
 * derivative `textureSample` does not exist for depth textures at all).
 * `mapSize` clamps the texel coordinate into the map.
 */
const shadowDepthSample = (depthTexture: any, uv: any, depthLayer: any, mapSize: any) => {
    const clampedUV = min(max(uv, vec2(0.0)), vec2(0.9999)).toVar();
    const texel = ivec2(uvec2(clampedUV.mul(mapSize)));
    let sample = textureLoad(depthTexture, texel);
    if (depthTexture.isArrayTexture) {
        sample = sample.depth(depthLayer);
    }
    return sample;
};

/** Uniform slots of the PCSS filter, live across all cascades. */
export interface IPcssShadowUniforms {
    /** `tan(half the sun's source angle)` — `PCSSParameters.x`. */
    tanLightSourceAngle;
    /** Filter radius bounds in shadow-map UV — `PCSSParameters.y`. */
    maxKernelSize;
    /** `View.StateFrameIndexMod8` — advances the Sobol temporal index. */
    frameIndexMod8;
}

export function createPcssShadowUniforms(): IPcssShadowUniforms {
    return {
        tanLightSourceAngle: uniform(
            Math.tan(((UE_DEFAULT_SUN_SOURCE_ANGLE_DEG / 2) * Math.PI) / 180)
        ),
        maxKernelSize: uniform(0.1),
        frameIndexMod8: uniform(0)
    };
}

/**
 * The PCSS shadow filter for `LightShadow.filterNode`. Install it on every
 * cascade light's shadow (`CascadedShadowMapsNode.lights[i].shadow`); set the
 * slot back to `null` to restore three's built-in filter.
 *
 * @param uniforms the live slots from {@link createPcssShadowUniforms}.
 * @returns the filter Fn; receives `{ depthTexture, shadowCoord, shadow,
 * depthLayer }` (three's `setupShadowFilter` inputs).
 */
export const pcssShadowFilter = (uniforms: IPcssShadowUniforms) =>
    Fn(({ depthTexture, shadowCoord, shadow, depthLayer }) => {
        // Shadow map UV + biased reversed device depth of the receiver.
        const shadowPosition = shadowCoord.toVar();

        // const float3 DepthBiasPlaneNormal = cross(ShadowPositionDDX, ShadowPositionDDY);
        // (The derivatives are of the FULL shadow coord — uv and biased reversed
        // device depth — so the plane reflects the actual depth encoding.)
        const depthBiasPlaneNormal = cross(shadowCoord.dFdx(), shadowCoord.dFdy()).toVar();
        // #if PCSS_MAX_DEPTH_BIAS: factor = 1 / max(abs(z), length * tan(5°))
        const depthBiasFactor = float(1)
            .div(
                max(
                    depthBiasPlaneNormal.z.abs(),
                    depthBiasPlaneNormal.length().mul(PCSS_SLOPE_BIAS_FLOOR)
                )
            )
            .toVar();
        const depthBiasDotFactors = depthBiasPlaneNormal.xy.mul(depthBiasFactor).toVar();

        // float2 ShadowTexelSizeX = ShadowBufferSize.zw / ShadowTileOffsetAndSize.zw
        // (One cascade light per shadow map: the tile spans the whole buffer.)
        const mapSize = reference("mapSize", "vec2", shadow).toVar();
        const texelSize = vec2(1.0).div(mapSize).toVar();
        const minFilterSize = max(texelSize.x, texelSize.y).toVar();
        const pcfMinFilterSize = minFilterSize.toVar();

        // Cascade camera extents (orthographic): device-z ↔ light-space meters.
        const cameraNear = reference("near", "float", shadow.camera).toVar();
        const cameraFar = reference("far", "float", shadow.camera).toVar();
        const depthRange = cameraFar.sub(cameraNear).toVar();
        const orthoWidth = reference("right", "float", shadow.camera)
            .sub(reference("left", "float", shadow.camera))
            .toVar();
        const uvPerMeter = float(1).div(orthoWidth).toVar();
        // Light-space meters of the receiver (reversed device z is linear):
        // dist = far - z * (far - near).
        const receiverDistance = cameraFar.sub(shadowPosition.z.mul(depthRange)).toVar();

        // uint2 SobolRandom = SobolIndex(SobolPixel(SvPosition), StateFrameIndexMod8);
        const sobolRandom = sobolIndexNode(
            sobolPixel(sobolTableNodes, screenCoordinate),
            uniforms.frameIndexMod8,
            10
        ).toVar();

        // Dilate the blocker-search minimum (anti-aliasing methods 1/2).
        const pcssMinFilterSize = minFilterSize.mul(PCSS_SEARCH_DILATION).toVar();

        // #else (directional): SearchRadius = SceneDepth * TanLightSourceAngle —
        // the receiver's light-space meters, normalized to shadow UV, clamped
        // exactly as UE clamps: clamp(PCSSMinFilterSize, MaxKernelSize, SearchRadius).
        const searchRadius = min(
            max(pcssMinFilterSize, uniforms.maxKernelSize),
            uniforms.tanLightSourceAngle.mul(receiverDistance).mul(uvPerMeter)
        ).toVar();

        // Search for an average occluder depth. (The loop is unrolled in JS —
        // UnrealEngine's UNROLL — with the Sobol index folded on the CPU.)
        const depthSum = float(0).toVar();
        const depthSquaredSum = float(0).toVar();
        const sumWeight = float(0).toVar();
        const uvOffsetSum = vec2(0, 0).toVar();
        const uvOffsetSquareSum = vec2(0, 0).toVar();
        const uvCrossSum = float(0).toVar();

        for (let i = 0; i < PCSS_SEARCH_SAMPLES; ++i) {
            // float2 E = SobolIndex(SobolRandom ^ uint2(0x4B05, 0xB0CD), i << 3, 7) / 0x10000;
            const e = sobolToUniform(
                sobolIndexConst(
                    bitXor(sobolRandom, uvec2(uint(0x4b05), uint(0xb0cd))),
                    i << 3,
                    PCSS_SEARCH_BITS + 3
                )
            ).toVar();
            // float2 PCSSSample = UniformSampleDiskConcentricApprox(E);
            const pcssSample = uniformSampleDiskConcentricApprox(e).toVar();
            const sampleUVOffset = pcssSample.mul(searchRadius).toVar();
            const sampleUV = shadowPosition.xy.add(sampleUVOffset).toVar();

            // float ShadowDepth = Texture2DSampleLevel(..., SampleUV, 0).r;
            const shadowDepth = shadowDepthSample(
                depthTexture,
                sampleUV,
                depthLayer,
                mapSize
            ).toVar();

            // float ShadowDepthCompare = SceneDepth - ShadowDepth — flipped for
            // reversed depth: an occluder between the light and the receiver
            // has a LARGER device depth than the receiver.
            const shadowDepthCompare = shadowDepth.sub(shadowPosition.z).toVar();

            // float SampleDepthBias = max(dot(DepthBiasDotFactors, SampleUVOffset), 0);
            const sampleDepthBias = max(depthBiasDotFactors.dot(sampleUVOffset), 0).toVar();

            // if (ShadowDepthCompare > SampleDepthBias) → occluder
            If(shadowDepthCompare.greaterThan(sampleDepthBias), () => {
                depthSum.addAssign(shadowDepth);
                depthSquaredSum.addAssign(shadowDepth.mul(shadowDepth));
                sumWeight.addAssign(1);
                uvOffsetSum.addAssign(pcssSample);
                uvOffsetSquareSum.addAssign(pcssSample.mul(pcssSample));
                uvCrossSum.addAssign(pcssSample.x.mul(pcssSample.y));
            });
        }

        // (PCSS_SHARE_PER_PIXEL_QUAD compiled out — see the file header.)

        // if (SumWeight == 0): no occluder found → unshadowed.
        // else if (SumWeight >= PCSS_SEARCH_SAMPLES): fully shadowed.
        // (UE returns early; selecting the same outcomes keeps the WGSL legal.)
        const fullyUnshadowed = sumWeight.equal(0).toVar();
        const fullyShadowed = sumWeight.greaterThanEqual(float(PCSS_SEARCH_SAMPLES)).toVar();

        const normalizeFactor = float(1).div(max(sumWeight, 1)).toVar();
        const occluderUVGradient = uvOffsetSum.mul(normalizeFactor).toVar();

        const depthAvg = depthSum.mul(normalizeFactor).toVar();
        const depthVariance = normalizeFactor
            .mul(depthSquaredSum)
            .sub(depthAvg.mul(depthAvg))
            .toVar();
        // float AverageOccluderDistance = SceneDepth - DepthAvg — in light-space
        // meters (occluders between the light and the receiver: closer to the
        // light = larger device depth = fewer meters).
        const averageOccluderDistance = receiverDistance
            .sub(cameraFar.sub(depthAvg.mul(depthRange)))
            .toVar();
        // float Penumbra = TanLightSourceAngle * AverageOccluderDistance;
        // Penumbra = min(Penumbra, MaxKernelSize);
        const penumbra = min(
            uniforms.tanLightSourceAngle.mul(averageOccluderDistance).max(0).mul(uvPerMeter),
            uniforms.maxKernelSize
        ).toVar();

        // float RawFilterRadius = RandomFilterScale * Penumbra;
        // float FilterRadius = max(PCFMinFilterSize, RawFilterRadius);
        const rawFilterRadius = float(PCSS_RANDOM_FILTER_SCALE).mul(penumbra).toVar();
        const filterRadius = max(pcfMinFilterSize, rawFilterRadius).toVar();

        // Covariance-elliptical PCF kernel (anti-aliasing method 2). UE builds a
        // 2x2 projection matrix; its rows are tracked as two vec2 nodes here.
        const pcfMatrixRow0 = vec2(1, 0).toVar();
        const pcfMatrixRow1 = vec2(0, 1).toVar();
        {
            const eigenThreshold = float(1.3);
            const minimumCovarianceOccluders = float(2);

            // Covariance matrix: a b / b c (a = diag.x, b = nonDiagonal, c = diag.y).
            const covarianceNonDiagonal = sumWeight
                .mul(uvCrossSum)
                .sub(occluderUVGradient.x.mul(occluderUVGradient.y))
                .toVar();
            const covarianceDiagonal = vec2(
                sumWeight
                    .mul(uvOffsetSquareSum.x)
                    .sub(occluderUVGradient.x.mul(occluderUVGradient.x)),
                sumWeight
                    .mul(uvOffsetSquareSum.y)
                    .sub(occluderUVGradient.y.mul(occluderUVGradient.y))
            ).toVar();

            // Eigen values of the 2x2 covariance matrix.
            const covarianceTrace = covarianceDiagonal.x.add(covarianceDiagonal.y).toVar();
            const t = sqrt(
                covarianceTrace
                    .mul(covarianceTrace)
                    .sub(
                        float(4).mul(
                            covarianceDiagonal.x
                                .mul(covarianceDiagonal.y)
                                .sub(covarianceNonDiagonal.mul(covarianceNonDiagonal))
                        )
                    )
            ).toVar();
            const eigenValues = vec2(
                covarianceTrace.add(t).mul(0.5),
                covarianceTrace.sub(t).mul(0.5)
            ).toVar();

            const maxEigenValue = max(eigenValues.x, eigenValues.y).toVar();
            const minEigenValue = min(eigenValues.x, eigenValues.y).toVar();
            const longestEigenVector = select(
                maxEigenValue.lessThan(1e-8),
                vec2(1.0, 0.0),
                vec2(maxEigenValue.sub(covarianceDiagonal.y), covarianceNonDiagonal).normalize()
            ).toVar();
            const longestEigenVectorFactor = sqrt(maxEigenValue.div(max(minEigenValue, 1e-8)))
                .sub(eigenThreshold)
                .toVar();
            const covarianceBasedEllipticalFactor = float(8).mul(longestEigenVectorFactor).toVar();

            // Linear interpolator between the average occluder UV offset method
            // (0) and the covariance method (1).
            const covarianceFade = select(
                sumWeight.greaterThanEqual(minimumCovarianceOccluders),
                float(1),
                float(0)
            )
                .mul(longestEigenVectorFactor)
                .clamp(0, 1)
                .toVar();
            // Heuristic: force the average-offset method if its length is high.
            covarianceFade.mulAssign(
                float(1)
                    .sub(float(5).mul(occluderUVGradient.length().sub(0.5)))
                    .clamp(0, 1)
            );

            // Ellipse major axis from the average occluder UV offset. A zero
            // gradient (all occluders under one point) makes normalize() NaN —
            // and NaN poisons the whole kernel through mix() even at t=0
            // (IEEE 0·NaN = NaN) — so fall back to a fixed axis.
            const gradientLength = occluderUVGradient.length().toVar();
            const gradientDegenerate = gradientLength.lessThan(1e-6).toVar();
            const averageBasedMajorAxis = select(
                gradientDegenerate,
                vec2(1.0, 0.0),
                vec2(occluderUVGradient.y, occluderUVGradient.x.negate()).normalize()
            ).toVar();
            const averageBasedEllipticalFactor = occluderUVGradient.length().mul(sumWeight).toVar();
            // Elliptical fade based on how many times the filter size.
            const ellipticalFade = pcfMinFilterSize.div(max(filterRadius, 1e-8)).toVar();

            // Final ellipse major axis and scale.
            const ellipseMajorAxis = mix(averageBasedMajorAxis, longestEigenVector, covarianceFade)
                .normalize()
                .toVar();
            const maxEllipticalFactor = float(6).sub(float(3).mul(covarianceFade)).toVar();
            const ellipticalFactor = min(
                mix(averageBasedEllipticalFactor, covarianceBasedEllipticalFactor, covarianceFade),
                maxEllipticalFactor
            )
                .mul(ellipticalFade)
                .toVar();

            // float2x2 ElepticalProjectionMatrix = GenerateDirectionalScale2x2Matrix(
            //     EllipseMajorAxis, EllipticalFactor):
            //   [1 + s*dx*dx, s*dy*dx; s*dx*dy, 1 + s*dy*dy]
            const s = ellipticalFactor.toVar();
            const dx = ellipseMajorAxis.x.toVar();
            const dy = ellipseMajorAxis.y.toVar();
            pcfMatrixRow0.assign(vec2(float(1).add(s.mul(dx).mul(dx)), s.mul(dy).mul(dx)));
            pcfMatrixRow1.assign(vec2(s.mul(dx).mul(dy), float(1).add(s.mul(dy).mul(dy))));
        }
        // PCF loop.
        const visibleLightAccumulation = float(0).toVar();
        // ComputeTransitionSize for a whole-scene directional cascade: the
        // visibility transition spans ~CSMDepthBias texels of world depth
        // (three's constant receiver bias already rides in shadowCoord.z).
        // float TransitionScale = 1 / TransitionSize — in device-z delta units:
        // deviceΔ = worldΔ / depthRange, and the transition completes at
        // worldΔ = CSMDepthBias · texelWorldMeters.
        const transitionScale = depthRange
            .div(float(UE_CSM_DEPTH_BIAS).mul(orthoWidth.div(max(mapSize.x, 1))))
            .toVar();
        for (let j = 0; j < PCSS_FILTER_SAMPLES; ++j) {
            const sobolE = sobolToUniform(
                sobolIndexConst(sobolRandom, j << 3, PCSS_FILTER_SAMPLES + 3)
            ).toVar();
            const pcfSample = uniformSampleDiskConcentricApprox(sobolE).toVar();
            const sampleUVOffset = vec2(pcfMatrixRow0.dot(pcfSample), pcfMatrixRow1.dot(pcfSample))
                .mul(filterRadius)
                .toVar();
            const sampleUV = shadowPosition.xy.add(sampleUVOffset).toVar();

            // float SampleDepth = Texture2DSampleLevel(..., SampleUV, 0).r;
            const sampleDepth = shadowDepthSample(
                depthTexture,
                sampleUV,
                depthLayer,
                mapSize
            ).toVar();

            const sampleDepthBias = max(depthBiasDotFactors.dot(sampleUVOffset), 0).toVar();

            // Reversed depth lit term:
            // saturate((SceneDepth - SampleDepth + SampleDepthBias) * TransitionScale + 1)
            visibleLightAccumulation.addAssign(
                shadowPosition.z
                    .sub(sampleDepth)
                    .add(sampleDepthBias)
                    .mul(transitionScale)
                    .add(1)
                    .clamp(0, 1)
            );
        }

        const visibility = visibleLightAccumulation.div(float(PCSS_FILTER_SAMPLES)).toVar();

        // Post-PCF sharpening: re-sharpen edges that land below the shadow map
        // resolution (faded out on high-frequency shadows).
        {
            // Average distance between samples in UV space.
            const averageSampleDistance = sqrt(float(1).div(float(PCSS_FILTER_SAMPLES * 3.14159)));
            // Filter to avoid applying the sharpening on high-frequency shadows.
            const sharpnessFading = float(1)
                .sub(float(1.5).mul(occluderUVGradient.length().sub(averageSampleDistance)))
                .clamp(0, 1)
                .toVar();
            // Maximum factor of sharpness to introduce: 4.
            const finalSharpenessFactor = mix(
                float(1),
                pcfMinFilterSize.div(max(rawFilterRadius, 1e-8)).clamp(1, 4),
                sharpnessFading
            ).toVar();
            visibility.assign(finalSharpenessFactor.mul(visibility.sub(0.5)).add(0.5).clamp(0, 1));
        }

        // UE's early returns (no occluder → 1; all occluders → 0), as outcome
        // selects so the WGSL control flow stays uniform.
        const finalVisibility = select(
            fullyShadowed,
            float(0),
            select(fullyUnshadowed, float(1), visibility)
        ).toVar();

        return vec4(finalVisibility, finalVisibility, finalVisibility, 1);
    });
