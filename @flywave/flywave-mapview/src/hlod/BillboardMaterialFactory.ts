/* Copyright (C) 2025 flywave.gl contributors */

// TSL node graphs have intentionally loose type declarations in three r187;
// the same convention is used by FlywaveStandardMaterial and
// TwoSidedFoliageLightingModel. No `any`/`unknown` is introduced here.
// @ts-nocheck

import {
    attribute,
    cameraPosition,
    cameraViewMatrix,
    cameraWorldMatrix,
    dot,
    faceDirection,
    float,
    Fn,
    inverse,
    inversesqrt,
    mat3,
    max,
    mix,
    modelWorldMatrix,
    modelWorldMatrixInverse,
    positionGeometry,
    positionWorld,
    referenceAttribute,
    saturate,
    select,
    texture,
    transpose,
    uniform,
    uv,
    varying,
    vec2,
    vec3,
    vec4
} from "three/tsl";
import { type Node, type Texture, DoubleSide, FrontSide } from "three/webgpu";

import {
    BILLBOARD_COLLAPSE_THRESHOLD,
    BILLBOARD_K_NUMERATOR,
    BILLBOARD_NORMALIZE_EPS,
    BILLBOARD_OPACITY_BIAS
} from "./BillboardMath";
import type { BillboardMeta } from "./BillboardMeta";
import {
    createHlodScreenDoorFadeMask,
    createHlodTwoSidedFoliageMaterial
} from "./HlodFoliageMaterial";

export interface BillboardMaterialOptions {
    readonly meta: BillboardMeta;
    readonly colorOpacity: Texture;
    readonly normalRoughness: Texture;
    readonly subsurface: Texture | null;
}

export interface BillboardMaterialBundle {
    readonly material: ReturnType<typeof createHlodTwoSidedFoliageMaterial>;
    /** Screen-door cross-fade from `HlodSystem.selectLevel` / `evaluate`. */
    readonly setFade: (coverage: number, invert: boolean) => void;
    readonly dispose: () => void;
}

/**
 * UE material `Normalize` node: `x * rsqrt(dot(x, x))`
 * (`HLSLMaterialTranslator.cpp:10105`, `MaterialExpressionsToMIR.cpp:1373`).
 * TSL's `normalize()` emits WGSL's built-in `normalize`, which may differ near
 * zero; the explicit `max(..., 1e-12)` guard keeps degenerate vectors (e.g.
 * `V_perp` at exact top-down view) free of NaN while matching UE elsewhere.
 */
export const ueNormalizeNode = Fn(([v]) =>
    v.mul(inversesqrt(max(dot(v, v), BILLBOARD_NORMALIZE_EPS)))
);

export interface BillboardVertexNodes {
    /** Column-major instance -> RTE world matrix. */
    readonly objectToWorld: Node<"mat4">;
    readonly V: Node<"vec3">;
    readonly A: Node<"vec3">;
    readonly c: Node<"float">;
    readonly Vperp: Node<"vec3">;
    readonly Nworld: Node<"vec3">;
    readonly nz: Node<"float">;
    readonly Tworld: Node<"vec3">;
    readonly Bworld: Node<"vec3">;
    readonly d: Node<"float">;
    readonly opacityScale: Node<"float">;
    readonly finalWorld: Node<"vec3">;
    readonly finalLocal: Node<"vec3">;
}

/**
 * `SpeedTreeBillboard` vertex-stage TSL graph (exported so karma can compile
 * and numerically evaluate the emitted WGSL against the CPU twin).
 *
 * Every formula carries its dump anchor:
 * - `SpeedTreeBillboard.uasset.txt` (45-expression material function)
 * - `PrimitiveUniformShaderParametersBuilder.h:379` / `MaterialTemplate.ush:1465-1471`
 *   for `ObjectOrientation` = world unit +Z axis
 */
export function buildBillboardVertexNodes(meta: BillboardMeta): BillboardVertexNodes {
    const instM = referenceAttribute("instanceMatrix", "mat4");
    const objectToWorld = modelWorldMatrix.mul(instM);
    const objectLinear = mat3(objectToWorld[0].xyz, objectToWorld[1].xyz, objectToWorld[2].xyz);
    const invLinear = inverse(objectLinear);
    const normalMat = transpose(invLinear);

    // WGSL/TSL mat4x4 is column-major: `objectToWorld[i]` is column i (the
    // instance's local axis i, scaled). Column 3 is the transformed local
    // origin O (`TransformPosition_0`); column 2 is the local +Z axis
    // (`ObjectOrientation`, PrimitiveUniformShaderParametersBuilder.h:379:
    // `Parameters.LocalToRelativeWorld.GetUnitAxis(EAxis::Z)`).
    const O = objectToWorld[3].xyz;
    const A = ueNormalizeNode(objectToWorld[2].xyz);
    // Subtract_0 -> Normalize_1: V = Normalize(O - CameraPositionWS).
    const V = ueNormalizeNode(O.sub(cameraPosition));
    // DotProduct_1 -> Multiply_3 -> Subtract_2 -> Normalize_0: V_perp.
    const c = dot(A, V);
    const Vperp = ueNormalizeNode(V.sub(A.mul(c)));

    // VertexNormalWS_6 + Transform_0 (World->Local).ComponentMask_0.B.
    // UE HLSLMaterialTranslator.cpp:11344 uses WSMultiplyVector(A,
    // GetWorldToLocal(Parameters)); GetWorldToLocal is
    // LocalToRelativeWorld.Inverse() (PrimitiveUniformShaderParametersBuilder.h:327,330),
    // i.e. the full inverse linear matrix INCLUDING non-uniform scale.
    const normalLocal = attribute("normal", "vec3");
    const tangentXLocal = attribute("tangentX", "vec3");
    const tangentYLocal = attribute("tangentY", "vec3");
    const Nworld = ueNormalizeNode(
        normalLocal.x
            .mul(normalMat[0].xyz)
            .add(normalLocal.y.mul(normalMat[1].xyz))
            .add(normalLocal.z.mul(normalMat[2].xyz))
    );
    const nz = invLinear.mul(Nworld).z;
    const Tworld = ueNormalizeNode(
        tangentXLocal.x
            .mul(objectLinear[0])
            .add(tangentXLocal.y.mul(objectLinear[1]))
            .add(tangentXLocal.z.mul(objectLinear[2]))
    );
    const Bworld = ueNormalizeNode(
        tangentYLocal.x
            .mul(objectLinear[0])
            .add(tangentYLocal.y.mul(objectLinear[1]))
            .add(tangentYLocal.z.mul(objectLinear[2]))
    );

    // Multiply_1 (d*d), Divide_1 (1.75 / BillboardCount) -> Multiply_7,
    // Multiply_4/5/6 (c^8), LinearInterpolate_1, Add_1 (+0.02), Saturate_1.
    const d = dot(Vperp, Nworld);
    const k = float(BILLBOARD_K_NUMERATOR / meta.sideViewCount);
    const c2 = c.mul(c);
    const c4 = c2.mul(c2);
    const c8 = c4.mul(c4);
    const opacityScale = saturate(mix(d.mul(d).mul(k), nz, c8).add(BILLBOARD_OPACITY_BIAS));

    // `If_0`: ConstB=0.1, AGreaterThanB=FunctionInput_2 (SpeedTreeWind WPO,
    // not ported -> zero), ALessThanB = Multiply_9 (ConstB=-1) * WorldPosition_1
    // = -AbsoluteWorldPosition. Collapsing a card places all its vertices at
    // world origin (RTE origin), giving zero rasterised area.
    const worldP = objectToWorld.mul(vec4(positionGeometry, 1)).xyz;
    const windWpo = vec3(0, 0, 0);
    const collapseWpo = worldP.negate();
    const wpoWorld = select(
        opacityScale.greaterThan(BILLBOARD_COLLAPSE_THRESHOLD),
        windWpo,
        collapseWpo
    );
    const finalWorld = worldP.add(wpoWorld);
    const finalLocal = modelWorldMatrixInverse.mul(vec4(finalWorld, 1)).xyz;
    return {
        objectToWorld,
        V,
        A,
        c,
        Vperp,
        Nworld,
        nz,
        Tworld,
        Bworld,
        d,
        opacityScale,
        finalWorld,
        finalLocal
    };
}

export interface BillboardNormalNodes {
    /** Tangent-space `Normal` output (`Normalize_3` / `FunctionOutput_2`). */
    readonly normalTS: Node<"vec3">;
    /** The same normal transformed from card tangent space into world space. */
    readonly normalWorld: Node<"vec3">;
}

export interface BillboardNormalNodeInputs {
    readonly vV: Node<"vec3">;
    readonly vN: Node<"vec3">;
    readonly vT: Node<"vec3">;
    readonly vB: Node<"vec3">;
    /** `N_ts = NormalRoughness.rgb * 2 - 1` (`ConstantBiasScale_1`). */
    readonly nTs: Node<"vec3">;
}

/**
 * `SpeedTreeBillboard` Normal output (`SpeedTreeBillboard.uasset.txt:77-94,
 * 161-168, 189-202`): `Transform_3` (View->Tangent of `(1,1,0)`),
 * `Transform_1` (World->Tangent of `V`), `Multiply_8` (* -1),
 * `Multiply_11`/`Multiply_13`/`Add_2`/`Normalize_3`.
 */
export function buildBillboardNormalNodes(inputs: BillboardNormalNodeInputs): BillboardNormalNodes {
    const { vV, vN, vT, vB, nTs } = inputs;
    // UE `Transform_3`: `TRANSFORMSOURCE_View` -> `TRANSFORM_Tangent` of
    // `Constant3Vector_2 = (1,1,0)`. UE's view frame is X=forward, Y=right,
    // Z=up (`View.ViewMatrices`, TranslatedWorldToView), so the constant is
    // ViewForward + ViewRight. three's camera frame is X=right, Y=up, -Z=forward,
    // so the same physical vector is (1,0,-1) in camera coordinates.
    const viewPlusWorld = cameraWorldMatrix.mul(vec4(1, 0, -1, 0)).xyz;
    const viewPlusTangentXY = vec2(dot(viewPlusWorld, vT), dot(viewPlusWorld, vB));
    // UE Transform_1 (World->Tangent): HLSLMaterialTranslator.cpp:11328
    // MultiplyTransposeMatrix("Parameters.TangentToWorld", A, 0) =
    // mul((float3x3)TangentToWorld, A); TangentToWorld columns are orthonormal
    // T, B, N (MaterialTemplate.ush:4744-4753), no scale term.
    const vTangent = vec3(dot(vV, vT), dot(vV, vB), dot(vV, vN));
    const normalTS = ueNormalizeNode(
        vec3(nTs.x.mul(viewPlusTangentXY.x), nTs.y.mul(viewPlusTangentXY.y), 0).sub(
            vTangent.mul(nTs.z)
        )
    );
    const normalWorld = ueNormalizeNode(
        vT.mul(normalTS.x).add(vB.mul(normalTS.y)).add(vN.mul(normalTS.z))
    );
    return { normalTS, normalWorld };
}

export interface BillboardV78NormalNodeInputs {
    readonly vT: Node<"vec3">;
    readonly vB: Node<"vec3">;
    readonly vN: Node<"vec3">;
    /** `N_ts = NormalRoughness.rgb * 2 - 1` (v8 importer `BiasScale`, :1199-1203). */
    readonly nTs: Node<"vec3">;
}

/**
 * UE 5.9 `SpeedTreeBillboardNormals` world-space NormalWS output, node for node
 * (`SpeedTreeBillboardNormals.uasset.txt:36-79, 127-128`):
 * - `FunctionInput_0(Normal)` (`Normal` = `nTs`), `ComponentMask_12` (.rg),
 *   `Constant_3` (R=0), `AppendVector_3` -> `(nTs.r, nTs.g, 0)`;
 * - `Transform_15` (Tangent -> World; `MaterialTemplate.ush:4744-4753`
 *   TangentToWorld columns T, B, N);
 * - `ComponentMask_13` (.b) * `Multiply_9.ConstB` (-1);
 * - `WorldPosition_1` (`WPT_CameraRelative`, `HLSLMaterialTranslator.cpp:6291-6296`)
 *   -> `Normalize_1` -> `Multiply_6`;
 * - `Add_3` -> `FunctionOutput_0(NormalWS)`; material-level normalize per
 *   `MaterialTemplate.ush:4335` (`bTangentSpaceNormal=false`,
 *   `SpeedTreeImportFactory.cpp:1223`).
 */
export function buildBillboardV78NormalNodes(inputs: BillboardV78NormalNodeInputs): Node<"vec3"> {
    const { vT, vB, vN, nTs } = inputs;
    // ComponentMask_12 + Constant_3 + AppendVector_3.
    const tangentXY0 = vec3(nTs.x, nTs.y, float(0));
    // Transform_15: Tangent -> World, TangentToWorld columns T, B, N.
    const transformed = vT.mul(tangentXY0.x)
        .add(vB.mul(tangentXY0.y))
        .add(vN.mul(tangentXY0.z));
    // WorldPosition_1 (WPT_CameraRelative) - cameraPosition in the RTE frame
    // yields TranslatedWorldPosition = pixel world - camera position.
    const toPixel = ueNormalizeNode(positionWorld.sub(cameraPosition));
    // ComponentMask_13 * Multiply_9.ConstB (-1) * Normalize_1.
    const negZ = nTs.z.mul(-1);
    // Multiply_6 + Add_3 -> FunctionOutput_0(NormalWS), then world-space normalize.
    return ueNormalizeNode(transformed.add(negZ.mul(toPixel)));
}

/**
 * TSL port of UE 5.9 `SpeedTreeBillboard` + `SpeedTreeBillboardMaster`
 * (`SpeedTreeBillboardMaster.uasset.txt:158-175`).
 *
 * RTE / `instanceMatrix` note: WPO is expressed in world space
 * (`-AbsoluteWorldPosition`) and converted back to mesh-local space via
 * `modelWorldMatrixInverse`, so a collapsed card has all four vertices at the
 * RTE origin (zero area, no fragments, no NaN in the varyings).
 *
 * Not ported: `SpeedTreeWind` (`FunctionCall_3` input `WorldPositionOffset`),
 * treated as zero per design; UE's per-primitive `DitheredLODTransition` factor
 * (`MaterialTemplate.ush:4445-4499` — a no-op without a primitive LOD factor).
 */
export function createBillboardMaterial(
    options: BillboardMaterialOptions
): BillboardMaterialBundle {
    const { meta, colorOpacity, normalRoughness, subsurface } = options;
    const vertex = buildBillboardVertexNodes(meta);

    // Varyings computed once in the vertex stage.
    const vOpacityScale = varying(vertex.opacityScale, "vOpacityScale");
    const vV = varying(vertex.V, "vV");
    const vN = varying(vertex.Nworld, "vN");
    const vT = varying(vertex.Tworld, "vT");
    const vB = varying(vertex.Bworld, "vB");

    const atlasUv = uv();
    const colorOpacitySample = texture(colorOpacity, atlasUv);
    const normalRoughSample = texture(normalRoughness, atlasUv);
    const nTs = normalRoughSample.rgb.mul(2).sub(1);
    let shadingNormalWorld: Node<"vec3">;
    if (meta.material.normalMode === "v7-v8") {
        // UE v8 billboard sets bTangentSpaceNormal = false
        // (SpeedTreeImportFactory.cpp:1223), so MaterialTemplate.ush:4340-4343
        // does not multiply the world-space Normal by TwoSidedSign.
        shadingNormalWorld = buildBillboardV78NormalNodes({ vT, vB, vN, nTs });
    } else {
        const { normalWorld } = buildBillboardNormalNodes({ vV, vN, vT, vB, nTs });
        shadingNormalWorld = normalWorld;
        if (meta.material.twoSided) {
            // UE `WorldNormal *= TwoSidedSign` (MaterialTemplate.ush:4340-4343).
            shadingNormalWorld = shadingNormalWorld.mul(faceDirection);
        }
    }

    const subsurfaceColor = subsurface ? texture(subsurface, atlasUv).rgb : vec3(0, 0, 0);
    const material = createHlodTwoSidedFoliageMaterial(
        {
            name: `hlod-billboard-${meta.species}`,
            roughness: 0.5,
            specular: 0.5,
            opacity: 1,
            side: meta.material.twoSided ? DoubleSide : FrontSide
        },
        subsurfaceColor
    );
    material.positionNode = vertex.finalLocal;
    // VSM / DepthPrePass copy `castShadowPositionNode` so the shadow pass uses
    // the shadow pass's own camera position for billboard selection/collapse.
    material.castShadowPositionNode = vertex.finalLocal;
    material.normalNode = shadingNormalWorld.transformNormalByViewMatrix(cameraViewMatrix);
    material.colorNode = vec4(colorOpacitySample.rgb, float(1));
    material.roughnessNode = normalRoughSample.a;

    // `Master:167,175,225-228`: OpacityMask = ColorOpacity.a *
    // CustomizedUVs[1].x (OpacityScale), clipped at OpacityMaskClipValue.
    const opacityMask = colorOpacitySample.a.mul(vOpacityScale);
    const clip = opacityMask.greaterThan(meta.material.opacityMaskClipValue);
    const fadeCoverage = uniform(1);
    const fadeInvert = uniform(0);
    const fadeMask = createHlodScreenDoorFadeMask(fadeCoverage, fadeInvert);
    material.opacityNode = select(clip, fadeMask, float(0));
    material.alphaTestNode = float(1e-4);
    material.maskNode = clip;

    return {
        material,
        setFade(coverage, invert) {
            fadeCoverage.value = Math.min(1, Math.max(0, coverage));
            fadeInvert.value = invert ? 1 : 0;
        },
        dispose() {
            material.dispose();
        }
    };
}
