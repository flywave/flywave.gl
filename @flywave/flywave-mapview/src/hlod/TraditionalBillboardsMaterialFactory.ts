/* Copyright (C) 2025 flywave.gl contributors */

// TSL node graphs have intentionally loose type declarations in three r187;
// the same convention is used by FlywaveStandardMaterial and the sibling HLOD
// material factories. No `any`/`unknown` is introduced here.
// @ts-nocheck

import type { FlywaveStandardMaterial } from "@flywave/flywave-materials";
import {
    Break,
    Fn,
    If,
    Loop,
    Var,
    abs,
    attribute,
    cameraPosition,
    cameraViewMatrix,
    ceil,
    clamp,
    cross,
    dot,
    float,
    floor,
    fract,
    int,
    inverse,
    length,
    mat3,
    max,
    min,
    mix,
    modelWorldMatrix,
    normalize,
    positionGeometry,
    pow,
    referenceAttribute,
    round,
    screenCoordinate,
    select,
    sqrt,
    texture,
    transpose,
    uint,
    uniform,
    uv,
    varying,
    vec2,
    vec3,
    vec4
} from "three/tsl";
import { type Node, type Texture, FrontSide, Vector3 } from "three/webgpu";

import {
    createHlodScreenDoorFadeMask,
    createHlodTwoSidedFoliageMaterial
} from "./HlodFoliageMaterial";
import type { ImpostorMeta } from "./ImpostorMeta";
import { getTraditionalBillboardsNoiseTexture } from "./TraditionalBillboardsNoise";

export interface TraditionalBillboardsShadowCamera {
    readonly isOrthographicCamera?: boolean;
    getWorldDirection: (target: Vector3) => Vector3;
}

export interface TraditionalBillboardsMaterialOptions {
    readonly meta: ImpostorMeta;
    readonly baseColor: Texture;
    readonly normalDepth: Texture;
    /** Injectable noise texture (defaults to the embedded UE 64x64 tiling noise). */
    readonly noiseTexture?: Texture;
}

export interface TraditionalBillboardsMaterialBundle {
    readonly material: FlywaveStandardMaterial;
    /** Call from `Object3D.onBeforeShadow` / `onAfterShadow` of the owning mesh. */
    readonly setShadowPass: (
        active: boolean,
        shadowCamera?: TraditionalBillboardsShadowCamera
    ) => void;
    /** `View.TemporalAAParams.x` = TemporalJitterIndex (0 for non-temporal AA). */
    readonly setTemporalJitterIndex: (index: number, sequenceLength?: number) => void;
    readonly setFade: (coverage: number, invert: boolean) => void;
    readonly dispose: () => void;
}

/** UE `Common.ush:529` `PositiveClampedPow` (BasePassPixelShader.usf:3588-3591). */
const POSITIVE_CLAMPED_POW_EPS = 2.980233e-8;
const DITHER_SCALE = 0.16665; // DitherTemporalAA / BasePassPixelShader.usf:6595
const TEMPORAL_MODULUS = 5; // CustomExpression1: Mod(...,5)
const LIGHT_ANCHOR_METRES = 1000; // UE SkyAtmosphereLightDirection * 100000 cm
const PARALLAX_EPS = 1e-5; // VirtualPlaneCoordinates_Imposter.If_1
const NORMALIZE_EPS = 1e-12; // guard for UE normalize(float2(0,0)) -> 0 after saturate

/**
 * UE HLSL `saturate` under NaN: `HLSLMaterialTranslator.cpp` min/max return
 * the other operand when one is NaN, hence `saturate(NaN)=0`. `select` with
 * `> 0` reproduces that without emitting a NaN into WGSL.
 */
export const ueTradbbSaturate = Fn(([v]) => select(v.greaterThan(0.0), min(v, float(1)), float(0)));

/**
 * UE `Normalize(float2)` for top-view card `normalize(float2(0,0))`
 * (`MIP_True/BasePassVertexShader.usf:5675,5683`). The HLSL result is NaN,
 * but every consumer passes it through `saturate` (Local137 / Local23),
 * where UE min/max turns NaN into 0; returning vec2(0) is bit-equivalent
 * for all downstream cosines and keeps WGSL NaN-free.
 */
export const ueTradbbNormalize2 = Fn(([v]) => {
    const len2 = dot(v, v);
    return select(len2.greaterThan(NORMALIZE_EPS), v.mul(inversesqrtNode(len2)), vec2(0, 0));
});

const inversesqrtNode = (x: Node) => float(1).div(sqrt(max(x, NORMALIZE_EPS)));

export const ueTradbbNormalize3 = Fn(([v]) => {
    const len2 = dot(v, v);
    return select(len2.greaterThan(NORMALIZE_EPS), v.mul(inversesqrtNode(len2)), vec3(0, 0, 0));
});

/** `AlphaOffset(Alpha,Offset)` — UE engine function dump :37-60. */
export const ueTradbbAlphaOffset = Fn(([alpha, offset]) =>
    ueTradbbSaturate(alpha.sub(offset).div(float(1).sub(offset)))
);

/** `PositiveClampedPow` — Common.ush:529 / BasePassPixelShader.usf:3588-3591. */
export const ueTradbbPositiveClampedPow = Fn(([base, exponent]) =>
    select(base.lessThanEqual(POSITIVE_CLAMPED_POW_EPS), float(0), pow(base, exponent))
);

/**
 * The single atlas UV conversion used by every sample: BaseColor, Normal,
 * ScalarMaps/height and POM's internal `SampleLevel`. UE's texture V points
 * down with PNG row 0 at V=0 (`top-left-v-down`), so raw UVs pass through
 * unchanged; RepeatWrapping wraps the top-view card's +2 offset into (1,1).
 */
export const ueTradbbAtlasUv = Fn(([ueUv]) => vec2(ueUv.x, ueUv.y));

/**
 * `DitherTemporalAA(AlphaThreshold, Random=1)` — engine function dump :29-103,
 * BasePassPixelShader.usf:6586-6597. `p = GetPixelPosition + float2(idx,idx)`,
 * custom `Mod((uint)p.x + 2*(uint)p.y, 5)`, noise sampled at `PixelPosition/64`.
 */
export function buildTraditionalBillboardsDitherPattern(
    pixelPosition: Node,
    temporalIndex: Node,
    noiseTexture: Texture
): Node<"float"> {
    const p = pixelPosition.add(vec2(temporalIndex, temporalIndex));
    const modValue = uint(p.x)
        .add(uint(2).mul(uint(p.y)))
        .mod(uint(TEMPORAL_MODULUS));
    const noise = texture(noiseTexture, pixelPosition.div(64.0)).r;
    return float(0.5).add(float(modValue).add(noise).mul(DITHER_SCALE)).sub(0.5);
}

/**
 * `CustomExpression0("Parallax Only Mapping")` ported verbatim from
 * `MIP_True/BasePassPixelShader.usf:6213-6262`. `Break` exits on the first
 * ray/height intersection, matching HLSL's early `return output`.
 */
export function createTraditionalBillboardsPomFn(normalDepth: Texture): Node {
    return Fn(([uv, maxSteps, stepsize, uvDist, minMax]) => {
        const rayheight = Var(float(1));
        const oldray = Var(float(1));
        const offset = Var(vec2(0, 0));
        const oldtex = Var(float(1));
        const output = Var(vec4(0, 0, 0, 0));
        const i = Var(int(0));

        Loop(i.lessThan(maxSteps.add(int(2))), () => {
            const curUV = uv.add(offset);
            const texatray = Var(
                select(
                    curUV.x
                        .lessThan(minMax.x)
                        .or(curUV.y.lessThan(minMax.y))
                        .or(curUV.x.greaterThan(minMax.z))
                        .or(curUV.y.greaterThan(minMax.w)),
                    float(-1000000),
                    texture(normalDepth, ueTradbbAtlasUv(curUV)).level(0.0).a
                )
            );
            If(rayheight.lessThan(texatray), () => {
                const xintersect = oldray.sub(oldtex).add(texatray.sub(rayheight));
                const ratio = texatray.sub(rayheight).div(xintersect);
                const yintersect = oldray.mul(ratio).add(rayheight.mul(float(1).sub(ratio)));
                offset.assign(offset.sub(ratio.mul(uvDist)));
                output.assign(vec4(offset.x, offset.y, yintersect, float(1)));
                Break();
            });
            oldray.assign(rayheight);
            rayheight.assign(rayheight.sub(stepsize));
            offset.assign(offset.add(uvDist));
            oldtex.assign(texatray);
            i.addAssign(int(1));
        });
        return output;
    });
}

export interface TraditionalBillboardsNodeGraph {
    readonly material: FlywaveStandardMaterial;
    readonly positionNode: Node<"vec3">;
    readonly castShadowPositionNode: Node<"vec3">;
    readonly opacityMask: Node<"float">;
    readonly viewAngleDithering: Node<"float">;
    readonly subsurfaceColor: Node<"vec3">;
    readonly uvFinal: Node<"vec2">;
    readonly setShadowPass: (
        active: boolean,
        shadowCamera?: TraditionalBillboardsShadowCamera
    ) => void;
    readonly setTemporalJitterIndex: (index: number, sequenceLength?: number) => void;
    readonly setFade: (coverage: number, invert: boolean) => void;
}

/**
 * Builds the complete UE 5.9 `M_Billboard` / `Impostor_Billboard` graph for
 * one species. `objectToWorld = modelWorldMatrix * instanceMatrix` places all
 * UE world-space quantities in the RTE world frame; WPO is computed there and
 * converted back to instance-local via `inverse(objectLinear)`, then composed
 * with `instanceMatrix` to produce the model-local `positionNode` /
 * `castShadowPositionNode` expected by three r187's `NodeMaterial.setupPosition`.
 */
export function createTraditionalBillboardsNodeGraph(
    options: TraditionalBillboardsMaterialOptions
): TraditionalBillboardsNodeGraph {
    const { meta, baseColor, normalDepth } = options;
    const cfg = meta.traditionalBillboards;
    if (!cfg) throw new Error("[hlod-tradbb] traditionalBillboards config is missing");
    const m = cfg.material;
    const iterativeParallax = m.parallaxMode === "iterative";
    const bumpOffsetParallax = m.parallaxMode === "single-sample";
    const noiseTexture = options.noiseTexture ?? getTraditionalBillboardsNoiseTexture();

    const shadowPass = uniform(0);
    const shadowToLight = uniform(new Vector3(0, 0, 1));
    const temporalIndex = uniform(0);
    const temporalSeqLength = uniform(1);
    const fadeCoverage = uniform(1);
    const fadeInvert = uniform(0);

    const instM = referenceAttribute("instanceMatrix", "mat4");
    // BillboardMaterialFactory.ts composition: modelWorldMatrix places the tile
    // in RTE world space, instanceMatrix places each instance within the tile.
    const objectToWorld = modelWorldMatrix.mul(instM);
    const objectLinear = mat3(objectToWorld[0].xyz, objectToWorld[1].xyz, objectToWorld[2].xyz);
    const invLinear = inverse(objectLinear);
    // VertexNormalWS = inverse transpose of LocalToWorld (keeps the top card
    // plane equal to the instance's local +Z plane under tilt/scale).
    const normalMat = transpose(invLinear);

    const positionLocal = positionGeometry;
    const vertexWorld = objectToWorld.mul(vec4(positionLocal, 1)).xyz;
    const normalLocal = normalize(attribute("normal", "vec3"));
    const tangentLocal = normalize(attribute("tangentX", "vec3"));
    const flipY = attribute("tangentYFlip", "float");
    const uv0 = uv();

    const N_world = normalize(normalMat.mul(normalLocal));
    const T_world = normalize(objectLinear.mul(tangentLocal));
    const B_world = normalize(cross(N_world, T_world)).mul(flipY);
    // Internal__ImpostorInfo: BillboardCenter = ObjectOriginWorld +
    // ObjectScale.X * RotateLocalToWorld(PivotOffset), i.e. the composed
    // LocalToWorld transform applied to PivotOffset.
    const ObjectScale = vec3(
        length(objectToWorld[0].xyz),
        length(objectToWorld[1].xyz),
        length(objectToWorld[2].xyz)
    );
    const centerLocal = vec3(...meta.pivot.offsetVector);
    const centerWorld = objectToWorld.mul(vec4(centerLocal, 1)).xyz;
    const lightPointWorld = centerWorld.add(shadowToLight.mul(LIGHT_ANCHOR_METRES));
    // ScaledSize = DefaultMeshSize * ObjectScale.X.
    const scaledSize = float(meta.pivot.scaledSize);
    const instanceXScale = ObjectScale.x;

    const buildVertex = (isShadow: Node<"float">) => {
        const isShadowBool = isShadow.greaterThan(0.5);
        const rayOriginVertexWorld = select(isShadowBool, lightPointWorld, cameraPosition);
        const rayDirVertex = ueTradbbNormalize3(
            select(isShadowBool, shadowToLight, cameraPosition.sub(centerWorld))
        );
        const rayLocalVertex = invLinear.mul(rayDirVertex);
        const nLocalRecovered = invLinear.mul(N_world);
        const nRG = ueTradbbNormalize2(nLocalRecovered.xy);
        const rRG = ueTradbbNormalize2(rayLocalVertex.xy);
        const rLocal = ueTradbbNormalize3(rayLocalVertex);
        const cosAZRaw = ueTradbbSaturate(dot(nRG, rRG));
        const cosAlongZRaw = ueTradbbSaturate(rLocal.z);
        const cosPerpRaw = sqrt(max(float(1).sub(cosAlongZRaw.mul(cosAlongZRaw)), float(0)));
        const cosAZ = ueTradbbAlphaOffset(cosAZRaw, float(m.backfaceSideThreshold));
        const cosPerp = ueTradbbAlphaOffset(cosPerpRaw, float(m.backfaceTopThreshold));
        const cosAlongZ = ueTradbbAlphaOffset(cosAlongZRaw, float(m.backfaceTopThreshold));

        const topMask = ueTradbbSaturate(floor(uv0.x.mul(0.99000001)));
        const referencePlane = mix(
            float(m.referencePlaneSides),
            float(m.referencePlaneTop),
            topMask
        );
        const sortBias = rayDirVertex.mul(
            float(1)
                .sub(ueTradbbSaturate(dot(N_world, rayDirVertex)))
                .mul(m.backfacingQuadBias)
        );

        let wpoWorld: Node<"vec3">;
        if (m.useSpriteVertexShader) {
            // SpriteVS/BasePassVertexShader.usf:5591-5632
            const spriteCenter = centerWorld.sub(sortBias);
            const V = ueTradbbNormalize3(rayOriginVertexWorld.sub(spriteCenter));
            const X = ueTradbbNormalize3(cross(V, vec3(0, 0, 1)));
            const Y = ueTradbbNormalize3(cross(V, X));
            const uv01 = fract(uv0.mul(3.0));
            const size = scaledSize.mul(instanceXScale).mul(1 + m.spriteExpansion);
            const quadWorld = spriteCenter
                .add(X.mul(uv01.x.sub(0.5)).mul(size))
                .add(Y.mul(uv01.y.sub(0.5)).mul(size));
            wpoWorld = quadWorld.sub(vertexWorld);
        } else {
            // MIP_True/BasePassVertexShader.usf:5672-5722 (Local154 = UE BackFaceMask)
            const backFaceMask = ueTradbbSaturate(
                ceil(
                    mix(
                        min(
                            cosAZRaw.sub(m.backfaceSideThreshold),
                            cosPerpRaw.sub(m.backfaceTopThreshold)
                        ),
                        cosAlongZRaw.sub(m.backfaceTopThreshold),
                        topMask
                    )
                )
            );
            const frontVisibility = float(1).sub(backFaceMask);
            const referencePlaneOffset = N_world.mul(
                referencePlane.sub(0.5).mul(scaledSize).mul(instanceXScale)
            );
            wpoWorld = vertexWorld
                .negate()
                .mul(frontVisibility)
                .add(referencePlaneOffset)
                .sub(sortBias);
        }
        const finalLocal = positionLocal.add(invLinear.mul(wpoWorld));
        return {
            finalLocal,
            finalWorld: objectToWorld.mul(vec4(finalLocal, 1)).xyz,
            cosAZ,
            cosPerp,
            cosAlongZ,
            topMask,
            referencePlane,
            rayDirVertex
        };
    };

    const mainVertex = buildVertex(shadowPass);
    const shadowVertex = buildVertex(float(1));
    // three r187 NodeMaterial.js:798-808 runs `instancedMesh(object)` BEFORE
    // `positionNode.assign(...)`; Instance.js:229-230 has already applied
    // `positionLocal = instanceMatrix * positionLocal` (instance-local ->
    // model-local), and setupPositionView (NodeMaterial.js:729) subsequently
    // applies modelViewMatrix. Hence positionNode must emit model-local
    // coordinates: instM * finalLocal (equivalently
    // modelWorldMatrixInverse * finalWorld), matching BillboardMaterialFactory.ts.
    const mainComposedPosition = instM.mul(vec4(mainVertex.finalLocal, 1)).xyz;
    const castShadowComposedPosition = instM.mul(vec4(shadowVertex.finalLocal, 1)).xyz;

    // UE uses only 3 VertexInterpolators (cosAlongZ, cosAZ, cosPerp). Pack the
    // custom vertex->fragment values into vec4 varyings to stay under WebGPU's
    // maxInterStageShaderVariables = 16; all math stays in RTE world space.
    const vInterp = varying(
        vec4(mainVertex.cosAZ, mainVertex.cosPerp, mainVertex.cosAlongZ, mainVertex.topMask)
    );
    const vCenterRef = varying(vec4(centerWorld, mainVertex.referencePlane));
    const vFinalWorld = varying(vec4(mainVertex.finalWorld, 0));
    const vT = varying(vec4(T_world, 0));
    const vB = varying(vec4(B_world, 0));
    const vN = varying(vec4(N_world, 0));
    const vObj0 = varying(objectToWorld[0]);
    const vObj1 = varying(objectToWorld[1]);
    const vObj2 = varying(objectToWorld[2]);

    const cosAZ = vInterp.x;
    const cosPerp = vInterp.y;
    const cosAlongZ = vInterp.z;
    const topMask = vInterp.w;
    const vCenterWorld = vCenterRef.xyz;
    const referencePlane = vCenterRef.w;
    const vLightPointWorld = vCenterWorld.add(shadowToLight.mul(LIGHT_ANCHOR_METRES));
    const fragmentFinalWorld = vFinalWorld.xyz;
    const fragmentT = vT.xyz;
    const fragmentB = vB.xyz;
    const fragmentN = vN.xyz;

    const fragmentRayOrigin = select(shadowPass.greaterThan(0.5), vLightPointWorld, cameraPosition);
    const rayDirection = ueTradbbNormalize3(fragmentRayOrigin.sub(fragmentFinalWorld));
    const rayTS = vec3(
        dot(fragmentT, rayDirection),
        dot(fragmentB, rayDirection),
        dot(fragmentN, rayDirection)
    );
    const rayUv = vec2(rayTS.x.negate(), rayTS.y.negate()).div(rayTS.z);
    const heightRatio = float(1 / (3 * m.enableParallax)); // Local61 factor
    const uvInitial = rayUv.mul(heightRatio); // Local61
    // Local68 = (1 - ReferencePlane) * -1 = ReferencePlane - 1;
    // Local70 = UV0 + Local61 * Local68.
    const uvPomStart = uv0.add(uvInitial.mul(referencePlane.sub(1)));
    const rayBoundsMin = floor(uv0.mul(3.0)).div(3.0); // Local45
    const rayBoundsMax = ceil(uv0.mul(3.0)).div(3.0); // Local47
    // MIP_True/BasePassPixelShader.usf:6519-6526 (Local72-Local77):
    // `Local75 = lerp(Material_PreshaderBuffer[3].x, 8.0, Local74)` where
    // Local74 = saturate(abs(dot(Local57, Parameters.TangentToWorld[2]))).
    // Impostor_Billboard.uasset.txt:127,136 passes ScalarParameter `MaxSteps`
    // to Internal__POM_Impostor's `Max Steps`; Internal__POM_Impostor.uasset.txt
    // :82-87 LinearInterpolate_4 takes A=MaxSteps, B=MinSteps (unconnected,
    // default 8.0 at :120-126), and :115 Floor_4 / :330-332 Divide_49 produce
    // maxSteps and stepsize. The literal 8.0 is a compiled HLSL constant, NOT
    // backfacingQuadBias (which is the metre-scale 0.08 m sort bias).
    const pomStepsFloat = mix(
        float(Math.floor(m.maxSteps)),
        float(8),
        ueTradbbSaturate(abs(dot(rayDirection, fragmentN)))
    ); // Local75
    const pomSteps = int(floor(pomStepsFloat)); // Local76
    const stepsize = float(1).div(pomStepsFloat); // Local77
    const uvDist = uvInitial.mul(stepsize); // Local78

    // UE evaluates POM once (MIP_True/BasePassPixelShader.usf:6529) and uses
    // both `.rg` (Parallax UVs) and `.a` (Intersection Mask). A single TSL
    // `Var` assignment keeps one WGSL loop for both consumers.
    let pom: Node<"vec4"> = vec4(0, 0, 0, 0);
    if (iterativeParallax && !m.useSpriteVertexShader) {
        const evaluatePom = Fn(() => {
            const result = vec4(0, 0, 0, 0).toVar();
            If(shadowPass.lessThanEqual(0.5), () => {
                result.assign(
                    createTraditionalBillboardsPomFn(normalDepth)(
                        uvPomStart,
                        pomSteps,
                        stepsize,
                        uvDist,
                        vec4(rayBoundsMin, rayBoundsMax)
                    )
                );
            });
            return result;
        });
        pom = evaluatePom().toVar();
    }
    const pomUvs = uvPomStart.add(pom.xy); // Local82

    let uvParallaxChoice: Node<"vec2">;
    if (m.useSpriteVertexShader) {
        // SpriteVS/BasePassPixelShader.usf:6376-6425 (virtual plane intersection).
        const invObjLinear = mat3(vObj0.xyz, vObj1.xyz, vObj2.xyz);
        const Xworld = normalize(vObj0.xyz);
        const planeXAxis = Xworld.negate(); // -TangentBasis.X
        const planeNormal = fragmentN;
        const refOffset = referencePlane.sub(0.5).mul(scaledSize).mul(length(vObj0.xyz));
        const refPlanePoint = vCenterWorld.add(planeNormal.mul(refOffset)); // Local64
        const vpRayOrigin = select(shadowPass.greaterThan(0.5), vLightPointWorld, cameraPosition);
        const o = vpRayOrigin.sub(refPlanePoint); // Local65
        const d = fragmentFinalWorld.sub(vpRayOrigin); // Local70
        const denom = dot(planeNormal, d);
        const validDir = abs(denom).greaterThan(PARALLAX_EPS);
        const t = dot(planeNormal, o)
            .negate()
            .div(select(validDir, denom, float(1)));
        const valid = validDir.and(t.greaterThan(PARALLAX_EPS));
        const pPlane = d.mul(t).add(o); // Local77
        const uvScale = scaledSize.mul(length(vObj0.xyz)); // Local61
        const uvPlane: Node<"vec2"> = vec2(
            dot(planeXAxis, pPlane).div(uvScale).add(0.5),
            dot(fragmentB, pPlane).div(uvScale).add(0.5)
        ); // Local85
        const cell = floor(uv0.mul(3.0)).div(3.0); // Local90
        uvParallaxChoice = select(
            valid,
            vec2(float(1).sub(uvPlane.x), uvPlane.y).div(3.0).add(cell),
            vec2(0, 0)
        );
    } else if (iterativeParallax) {
        uvParallaxChoice = select(shadowPass.greaterThan(0.5), uv0, pomUvs); // Local83
    } else if (bumpOffsetParallax) {
        // BumpOffset_advanced expanded in permutation_BumpOffset/BasePassPixelShader.usf:6165-6180:
        // Local48 = mul((float3x3)TTW, Parameters.CameraVector);
        // UVsFinal = clamp(UV0 + CameraVectorTS.xy * (NormalTex.A - RefPlane) * HeightRatioInput,
        //                  floor(UV0*3)/3, ceil(UV0*3)/3).
        const heightTexture = texture(normalDepth, ueTradbbAtlasUv(uv0)).a;
        const cameraVector = ueTradbbNormalize3(cameraPosition.sub(fragmentFinalWorld));
        const cameraVectorTS = vec2(dot(fragmentT, cameraVector), dot(fragmentB, cameraVector));
        const bumpUvs = uv0.add(
            cameraVectorTS.mul(heightTexture.sub(referencePlane)).mul(heightRatio)
        );
        uvParallaxChoice = select(shadowPass.greaterThan(0.5), uv0, bumpUvs);
    } else {
        uvParallaxChoice = uv0;
    }

    const clampToFrame = iterativeParallax || bumpOffsetParallax;
    const uvFinal = clampToFrame
        ? clamp(uvParallaxChoice, rayBoundsMin, rayBoundsMax) // Local84/85
        : uvParallaxChoice;

    const baseColorTex = texture(baseColor, ueTradbbAtlasUv(uvFinal));
    const normalTex = texture(normalDepth, ueTradbbAtlasUv(uvFinal));
    const normalObject = normalTex.rgb.sub(0.5).mul(2); // Local89/90
    // Reconstruct the inverse-transpose normal matrix from the composed
    // objectToWorld columns already carried by vObj0..2 (identical math).
    const nMat = transpose(inverse(mat3(vObj0.xyz, vObj1.xyz, vObj2.xyz)));
    const normalWorld = ueTradbbNormalize3(nMat.mul(normalObject));

    // ViewAngleDithering — MIP_True/BasePassPixelShader.usf:6585-6608.
    const ditherPattern = buildTraditionalBillboardsDitherPattern(
        screenCoordinate,
        temporalIndex,
        noiseTexture
    );
    const sideExponentLiteral = float(m.ditherSideExponent);
    const topExponentLiteral = float(m.ditherTopExponent);
    const ditherSideExp = mix(sideExponentLiteral, float(0), ditherPattern); // Local109
    const ditherTopExp = mix(topExponentLiteral, float(0), ditherPattern); // Local112
    const powSide = ueTradbbPositiveClampedPow(cosAZ, ditherSideExp); // Local110
    const powPerp = ueTradbbPositiveClampedPow(cosPerp, ditherTopExp); // Local113
    const powAlongZ = ueTradbbPositiveClampedPow(cosAlongZ, ditherTopExp); // Local116
    const angleTerm = mix(min(powSide, powPerp), powAlongZ, topMask); // Local114/117
    // Local118
    const shadowExponent = select(shadowPass.greaterThan(0.5), float(m.shadowDithering), float(1));
    const viewAngleDithering = ueTradbbPositiveClampedPow(angleTerm, shadowExponent); // Local119

    const parallaxMaskFinal = select(
        shadowPass.greaterThan(0.5),
        float(1),
        iterativeParallax ? pom.w : float(1)
    ); // Local121
    let virtualPlaneMask: Node<"float"> = float(1);
    if (m.useSpriteVertexShader) {
        // SpriteVS/BasePassPixelShader.usf:6502-6508.
        const vpDir = ueTradbbNormalize3(
            select(shadowPass.greaterThan(0.5), shadowToLight, cameraPosition.sub(vCenterWorld))
        );
        virtualPlaneMask = ueTradbbSaturate(ceil(dot(vpDir, fragmentN)));
    }
    const opacityMask = round(baseColorTex.a)
        .mul(viewAngleDithering)
        .mul(parallaxMaskFinal)
        .mul(virtualPlaneMask)
        .add(m.maskOffset); // Local120-123 / SpriteVS Local133-134

    // Subsurface = BaseColor.rgb * SubsurfaceColor.rgb * SubsurfaceColor.a *
    // saturate((1 - BaseColor.a - ScatterMaskMin) / ScatterMaskLength)
    // (M_Billboard.uasset.txt:283-322, BasePassPixelShader.usf:6613-6619).
    const scatterMask = float(1).sub(baseColorTex.a);
    const scatterSat = ueTradbbSaturate(scatterMask.sub(m.scatterMaskMin).div(m.scatterMaskLength));
    const subsurfaceColor = baseColorTex.rgb
        .mul(vec3(m.subsurfaceColor[0], m.subsurfaceColor[1], m.subsurfaceColor[2]))
        .mul(m.subsurfaceColor[3])
        .mul(scatterSat);

    // ---- Material (UE M_Billboard: BLEND_Masked, clip 0.5, TwoSided=False,
    // MSM_TwoSidedFoliage, bTangentSpaceNormal=False) ----
    const material = createHlodTwoSidedFoliageMaterial(
        {
            name: `hlod-traditional-billboards-${meta.species}`,
            roughness: m.constantRoughness,
            specular: m.constantSpecular,
            opacity: m.constantOpacity,
            side: FrontSide // M_Billboard.bTwoSided = False
        },
        subsurfaceColor
    );
    material.positionNode = mainComposedPosition;
    material.castShadowPositionNode = castShadowComposedPosition;
    material.normalNode = normalWorld.transformNormalByViewMatrix(cameraViewMatrix);
    material.colorNode = vec4(baseColorTex.rgb, float(1));
    const fadeMask = createHlodScreenDoorFadeMask(fadeCoverage, fadeInvert);
    const clipThreshold = m.opacityMaskClipValue;
    material.opacityNode = select(opacityMask.greaterThan(clipThreshold), fadeMask, float(0));
    material.alphaTestNode = float(1e-4);
    material.maskNode = opacityMask.greaterThan(clipThreshold);

    const tmpLightDir = new Vector3();
    return {
        material,
        positionNode: mainComposedPosition,
        castShadowPositionNode: castShadowComposedPosition,
        opacityMask,
        viewAngleDithering,
        subsurfaceColor,
        uvFinal,
        setShadowPass(active, shadowCamera) {
            shadowPass.value = active ? 1 : 0;
            if (active && shadowCamera) {
                shadowCamera.getWorldDirection(tmpLightDir);
                // Shadow camera forward points from light into the scene;
                // UE SkyAtmosphereLightDirection is object -> light.
                shadowToLight.value.copy(tmpLightDir).negate();
            }
        },
        setTemporalJitterIndex(index, sequenceLength = 1) {
            // UE View.TemporalAAParams.x = TemporalJitterIndex, 0..N-1.
            // Non-temporal AA => seq=1, idx=0 (static dither).
            const seq = Math.max(1, Math.floor(sequenceLength));
            temporalSeqLength.value = seq;
            temporalIndex.value = seq <= 1 ? 0 : ((Math.floor(index) % seq) + seq) % seq;
        },
        setFade(coverage, invert) {
            fadeCoverage.value = Math.min(1, Math.max(0, coverage));
            fadeInvert.value = invert ? 1 : 0;
        }
    };
}

export function createTraditionalBillboardsMaterial(
    options: TraditionalBillboardsMaterialOptions
): TraditionalBillboardsMaterialBundle {
    const graph = createTraditionalBillboardsNodeGraph(options);
    return {
        material: graph.material,
        setShadowPass: graph.setShadowPass,
        setTemporalJitterIndex: graph.setTemporalJitterIndex,
        setFade: graph.setFade,
        dispose: () => graph.material.dispose()
    };
}
