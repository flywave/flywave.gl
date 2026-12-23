/* Copyright (C) 2025 flywave.gl contributors */

// TSL node graphs have intentionally loose type declarations in three r187;
// the same convention is used by FlywaveStandardMaterial and
// TwoSidedFoliageLightingModel. No `any`/`unknown` is introduced here.
// @ts-nocheck

import type { FlywaveStandardMaterial } from "@flywave/flywave-materials";
import {
    abs,
    cameraPosition,
    cameraViewMatrix,
    cameraWorldMatrix,
    ceil,
    clamp,
    cross,
    dFdx,
    dFdy,
    distance,
    dot,
    faceDirection,
    float,
    floor,
    Fn,
    fract,
    inverse,
    mat3,
    max,
    min,
    modelWorldMatrix,
    modelWorldMatrixInverse,
    normalize,
    positionView,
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
    vec4,
    viewZToReversedOrthographicDepth,
    viewZToReversedPerspectiveDepth
} from "three/tsl";
import { type Texture, Vector3 } from "three/webgpu";

import {
    createHlodScreenDoorFadeMask,
    createHlodTwoSidedFoliageMaterial
} from "./HlodFoliageMaterial";
import type { ImpostorMeta } from "./ImpostorMeta";

/**
 * Depth output mechanism. `frag-depth` is the shipping default: `material.depthNode`
 * compiles to WGSL `@builtin(frag_depth)` on three r187 and reproduces UE's
 * `PixelDepthOffset` in the reversed depth buffer. `no-pdo` is the UE `NoPDO`
 * shader-key fallback (`Shader.cpp:2155-2158`) for debug/compatibility.
 */
export type ImpostorDepthMode = "frag-depth" | "no-pdo";

export interface ImpostorMaterialOptions {
    readonly meta: ImpostorMeta;
    readonly baseColor: Texture;
    readonly normalDepth: Texture;
    readonly depthMode?: ImpostorDepthMode;
    /** UE `Camera Push` scalar (`Impostor_UVs_and_WPO.ScalarParameter_6`, default 1). */
    readonly cameraPush?: number;
    /** UE `Blend Multiple Frames` static switch (default true). */
    readonly blendMultipleFrames?: boolean;
    /** UE `Clamp Frame UVs` static switch (`ClampImpostorFrameUVs`, default False). */
    readonly clampFrameUVs?: boolean;
}

export interface ImpostorShadowCamera {
    readonly isOrthographicCamera?: boolean;
    getWorldDirection: (target: Vector3) => Vector3;
}

export interface ImpostorMaterialBundle {
    readonly material: FlywaveStandardMaterial;
    /** Call from `Object3D.onBeforeShadow` / `onAfterShadow` of the owning mesh. */
    readonly setShadowPass: (active: boolean, shadowCamera?: ImpostorShadowCamera) => void;
    readonly setMainCameraPass: (isOrthographic: boolean, near?: number, far?: number) => void;
    readonly setFade: (coverage: number, invert: boolean) => void;
    readonly dispose: () => void;
}

const MIP_UV_SCALE = 0.6; // Impostor.ScalarParameter_90 ("Mip UV Scale", DefaultValue=0.6)
const PARALLAX_EPS = 1e-5; // VirtualPlaneCoordinates_Imposter.If_1
const POLE_EPS = 1e-6; // C++ §5.3 frameBasis.poleFallback
// `Impostor_UVs_and_WPO.ScalarParameter_47` "Depth Modulation Bias" (raw uasset DefaultValue=0)
const DEPTH_MODULATION_BIAS = 0;
// `Impostor_UVs_and_WPO.If_0/1/2` EqualsThreshold (AEqualsB unconnected -> zero)
const DEPTH_EQUALS_THRESHOLD = 1e-5;

/** `Internal/UnitVectorToHemiOctahedra.Custom_0` + `ImpostorGridToVector.Max_5`. */
const unitVectorToHemiOctahedra = Fn(([direction]) => {
    const n = normalize(vec3(direction.x, direction.y, max(direction.z, 0.001)));
    const denom = dot(vec3(1, 1, 1), abs(n));
    const nx = n.x.div(denom);
    const ny = n.y.div(denom);
    return vec2(nx.add(ny), nx.sub(ny));
});

/** `Internal/HemiOctahedronToUnitVector.Custom_0` verbatim. */
const hemiOctahedronToUnitVector = Fn(([oct]) => {
    const o = vec2(oct.x.add(oct.y), oct.x.sub(oct.y)).mul(0.5);
    return normalize(vec3(o, float(1).sub(dot(vec2(1, 1), abs(o)))));
});

/** `BPVectorFunctions.OctahedronToVector` (UE full-sphere layout, `BPIPE` A2). */
const octahedronToVector = Fn(([oct]) => {
    const z = float(1).sub(abs(oct.x).add(abs(oct.y)));
    const neg = z.lessThan(0);
    const sx = select(oct.x.greaterThanEqual(0), float(1), float(-1));
    const sy = select(oct.y.greaterThanEqual(0), float(1), float(-1));
    const folded = vec3(sx.mul(float(1).sub(abs(oct.y))), sy.mul(float(1).sub(abs(oct.x))), z);
    const upper = vec3(oct.x, oct.y, z);
    return normalize(select(neg, folded, upper));
});

/** Engine `UnitVectorToOctahedron` used by `ImpostorGridToVector` for full sphere. */
const unitVectorToOctahedron = Fn(([direction]) => {
    const n = normalize(direction);
    const l1 = max(abs(n.x).add(abs(n.y)).add(abs(n.z)), 1e-6);
    const p = n.xy.div(l1);
    const neg = n.z.lessThan(0);
    const sx = select(p.x.greaterThanEqual(0), float(1), float(-1));
    const sy = select(p.y.greaterThanEqual(0), float(1), float(-1));
    const folded = vec2(sx.mul(float(1).sub(abs(p.y))), sy.mul(float(1).sub(abs(p.x))));
    return select(neg, folded, p);
});

/**
 * `Internal/ImposterFrameTransform_Setup` + `ImposterFrameTransform`:
 * `Z = frameDirection(object -> camera)`, `X = normalize(Z.y,-Z.x,0)`,
 * `Y = normalize(cross(Z, X))`. C++ §5.3 poleFallback for Z = +/-Z.
 */
const imposterFrameTransformSetup = (frameIdx: Node, framesXY: Node, hemisphere: boolean) => {
    const denom = max(framesXY.sub(1), float(1));
    const oct2 = frameIdx.div(denom).sub(0.5).mul(2);
    const Z = hemisphere ? hemiOctahedronToUnitVector(oct2) : octahedronToVector(oct2);
    const rawX = vec3(Z.y, Z.x.negate(), float(0));
    const pole = abs(Z.x).add(abs(Z.y)).lessThan(POLE_EPS);
    const X = normalize(select(pole, vec3(0, 1, 0), rawX));
    const Y = normalize(cross(Z, X));
    return { X, Y, Z };
};

/** `Internal/VirtualPlaneCoordinates_Imposter` verbatim, object-space variant. */
const virtualPlaneCoordinates = Fn(
    ([basisX, basisY, basisZ, rayOriginLocal, rayDirLocal, uvScale]) => {
        const denom = dot(basisZ, rayDirLocal);
        const validDir = abs(denom).greaterThan(PARALLAX_EPS);
        const t = dot(basisZ, rayOriginLocal)
            .negate()
            .div(select(validDir, denom, float(1)));
        const valid = validDir.and(t.greaterThan(PARALLAX_EPS));
        const pPlane = t.mul(rayDirLocal).add(rayOriginLocal);
        const panel = vec2(dot(basisX, pPlane), dot(basisY, pPlane)).div(uvScale).add(0.5);
        return select(valid, panel, vec2(0, 0));
    }
);

/**
 * Builds the TSL material graph for one species atlas.
 *
 * Key closures with the C++ CPU bake (`cxx-bake-design.md` §5):
 * - WPO is computed in **instance-local object space** before applying
 *   `instanceMatrix`, so instance rotation/scale compose naturally.
 * - Atlas normal RGB is **object Z-up space** (`normalSpace="object-z-up"`);
 *   it is transformed by the instance's object->world normal matrix and then
 *   multiplied by `faceDirection` (UE `WorldNormal *= TwoSidedSign`,
 *   `MaterialTemplate.ush:4340-4343`).
 * - `d` = `NormalTex.a`, `0 = nearest to camera, 1 = farthest` (C++ §5.2).
 * - `dist_i` in Accurate PDO is `distance(worldP_i, positionWorld)`, where
 *   `positionWorld` is the pixel's own post-WPO world position
 *   (`Internal__Impostor_UVs_and_WPO.Distance_4`: A=Add_8, B=WorldPosition_2
 *   with `WPT_Default`; `MaterialExpressionWorldPosition.h:17`).
 */
export function createImpostorMaterial(options: ImpostorMaterialOptions): ImpostorMaterialBundle {
    const { meta, baseColor, normalDepth } = options;
    const depthMode = options.depthMode ?? "frag-depth";
    const cameraPush = options.cameraPush ?? 1;
    const blendMultipleFrames = options.blendMultipleFrames ?? true;
    const clampFrameUVs = options.clampFrameUVs ?? false;
    const hemisphere = meta.impostorType === "upper-hemisphere";
    const framesXY = float(meta.framesXY);
    const scaledSize = float(meta.pivot.scaledSize);
    const offsetVector = vec3(...meta.pivot.offsetVector);

    const quadUv = uv();
    // Aligned with UE 5.9, verified on UE hardware (`mip-truth/`):
    // `Impostor_MeshCutout.uasset.txt:1051-1054,1492,1502,950-954,937-943`
    // builds impostor quad UV0 = (saturate(p)+0.001)*0.995/(FramesXY*10),
    // NOT 0..1; `CoordinateIndex=0`. `Impostor.TextureCoordinate_10` (10x) *
    // `ScalarParameter_90` ("Mip UV Scale", 0.6) is the `Derivative UVs` input
    // of `FrameBlendWeights_TextureObject.TextureSample_0/1/2`
    // (`TMVM_Derivative`, `Impostor.uasset.txt:65-76`,
    // `FrameBlendWeights_TextureObject.uasset.txt:64-97`): compiled HLSL
    // (`mip-truth/hlsl/BasePassPixelShader.usf:6588-6589,6619-6623,6676-6708`)
    // uses `Texture2DSampleGrad(..., DDX/DDY(TexCoords[0]*10*0.6))` for the
    // three-frame blend, and `Texture2DSampleBias(..., View_MaterialTextureMipBias)`
    // (implicit derivatives) for the pre-parallax depth sample. Therefore
    // mipUv = quadUv.add(0.001)*0.995*0.6/FramesXY = 0.6 * (atlas UV gradient),
    // about 0.74 mip finer than implicit; UE hardware at 256/800 px quad with
    // scale 0.6 samples mip 0 (`mip-truth/renders/tree_256px_scale0_6_rgb.png`).
    const mipUv = quadUv.add(0.001).mul(0.995).mul(MIP_UV_SCALE).div(framesXY);
    const mipDx = dFdx(mipUv);
    const mipDy = dFdy(mipUv);
    const sampleAtlas = (tex: Texture, atlasUv: Node) => texture(tex, atlasUv).grad(mipDx, mipDy);

    const shadowPass = uniform(0);
    const isOrthoPass = uniform(0);
    const shadowToLight = uniform(new Vector3(0, 0, 1));
    const shadowBias = uniform(0);
    const shadowNear = uniform(0);
    const shadowFar = uniform(300000);
    // Object-group main-camera planes: three r187's shared `cameraNear`/
    // `cameraFar` renderGroup uniforms are overwritten by the nested shadow
    // render (measured -52.199 / 140.965 vs main 14.034 / 190.506), so keep
    // the main camera planes in the object group for reversed depth math.
    const mainNear = uniform(0.1);
    const mainFar = uniform(4000000);

    // ---- Vertex stage: instance-local WPO composed with instanceMatrix ----
    const instM = referenceAttribute("instanceMatrix", "mat4");
    const instLinear = mat3(instM[0].xyz, instM[1].xyz, instM[2].xyz);
    const invLinear = inverse(instLinear);
    const normalMat = transpose(invLinear);

    // Camera position in object-local space, exact for affine instance matrices.
    const camLocal = inverse(instM).mul(modelWorldMatrixInverse).mul(vec4(cameraPosition, 1)).xyz;

    // `Internal/Sprite_PositionBased`: X = normalize(cross(V_toCam,(0,0,1))),
    // Y = normalize(cross(V_toCam, X)). Computed in instance-local object space.
    const spriteBasis = (viewDir: Node) => {
        const X = normalize(cross(viewDir, vec3(0, 0, 1)));
        const Y = normalize(cross(viewDir, X));
        return { X, Y };
    };

    const mainViewDir = normalize(camLocal.sub(offsetVector));
    const mainBasis = spriteBasis(mainViewDir);
    const mainP0 = offsetVector
        .add(mainBasis.X.mul(quadUv.x.sub(0.5)).mul(scaledSize))
        .add(mainBasis.Y.mul(quadUv.y.sub(0.5)).mul(scaledSize));
    // `Impostor_UVs_and_WPO.Add_26`: Camera Push = (cam-P_sprite)/dist * S*0.5*CameraPush
    const mainPush = normalize(camLocal.sub(mainP0)).mul(scaledSize.mul(0.5)).mul(cameraPush);
    const mainPositionLocal = mainP0.add(mainPush);

    // Shadow pass: quad faces the light; `Impostor.ShadowReplace_0/Subtract_0`
    // subtracts SkyAtmosphereLightDirection * ShadowBias.
    const shadowDirLocal = normalize(invLinear.mul(shadowToLight));
    const shadowBasis = spriteBasis(shadowDirLocal);
    const shadowP0 = offsetVector
        .add(shadowBasis.X.mul(quadUv.x.sub(0.5)).mul(scaledSize))
        .add(shadowBasis.Y.mul(quadUv.y.sub(0.5)).mul(scaledSize));
    const shadowPush = shadowDirLocal.mul(scaledSize.mul(0.5)).mul(cameraPush);
    const shadowPositionLocal = shadowP0
        .add(shadowPush)
        .sub(invLinear.mul(shadowToLight.mul(shadowBias)));

    // `instanceMatrix` composes rotation/scale/translation AFTER local WPO.
    const mainComposedPosition = instM.mul(vec4(mainPositionLocal, 1)).xyz;
    const shadowComposedPosition = instM.mul(vec4(shadowPositionLocal, 1)).xyz;

    // Varyings computed once in the vertex stage (constant per instance).
    const vCamLocal = varying(camLocal);
    // Per-fragment quad position in object space: the ray must pass through
    // this pixel, not through the pivot, otherwise the virtual-plane intersection
    // collapses to a single point and every fragment samples one texel.
    const vQuadLocal = varying(mainPositionLocal);
    const vNMat0 = varying(normalMat[0].xyz);
    const vNMat1 = varying(normalMat[1].xyz);
    const vNMat2 = varying(normalMat[2].xyz);
    // Full object -> RTE world matrix for Accurate PDO point reconstruction.
    const objectToWorld = modelWorldMatrix.mul(instM);
    // WGSL mat4x4 is column-major: objectToWorld[i] is COLUMN i, not row i.
    // Column 3 carries the translation. Therefore M * vec4(p, 1) must be
    // assembled as p.x * col0 + p.y * col1 + p.z * col2 + col3. The earlier
    // dot(col_i, vec4(p, 1)) computed M^T * p and dropped the translation.
    // All four columns are evaluated in the vertex stage and passed as
    // varyings because `instM` is a referenceAttribute unavailable in fragment.
    const vWorldM0 = varying(objectToWorld[0]);
    const vWorldM1 = varying(objectToWorld[1]);
    const vWorldM2 = varying(objectToWorld[2]);
    const vWorldM3 = varying(objectToWorld[3]);
    const transformObjectPoint = (p: Node) =>
        vWorldM0.mul(p.x).add(vWorldM1.mul(p.y)).add(vWorldM2.mul(p.z)).add(vWorldM3).xyz;
    // Same column-major rule for the 3x3 normal matrix (cols 0..2), so
    // n.x * col0 + n.y * col1 + n.z * col2 is transpose(inverse(linear)) * n.
    const worldNormalFromObject = (n: Node) =>
        normalize(n.x.mul(vNMat0).add(n.y.mul(vNMat1)).add(n.z.mul(vNMat2)));

    // ---- Fragment stage: frame selection, blend, parallax, PDO ----
    const vSelLocal = normalize(vCamLocal.sub(offsetVector));
    const h = select(
        hemisphere,
        unitVectorToHemiOctahedra(vSelLocal),
        unitVectorToOctahedron(vSelLocal)
    );
    const octUV = saturate(h.add(1).mul(0.5));
    const octScaled = octUV.mul(framesXY.sub(1));
    // UE `Impostor_SingleFrameVersion.Add_32` selects the nearest frame with
    // `floor(octUV * (FramesXY-1) + 0.5)` when `Blend Multiple Frames=False`.
    const frameIdxR = blendMultipleFrames ? floor(octScaled) : floor(octScaled.add(0.5));
    const f = fract(octScaled);
    // TriangleInterpolator: (min(1-fx,1-fy), abs(fx-fy), min(fx,fy))
    const weights = blendMultipleFrames
        ? vec3(min(float(1).sub(f.x), float(1).sub(f.y)), abs(f.x.sub(f.y)), min(f.x, f.y))
        : vec3(1, 0, 0);
    // TriangleInterpolator.Saturate_0: saturate(ceil(dot(frac(UV), (1,-1))))
    const triMask = saturate(ceil(dot(f, vec2(1, -1))));
    const frameIdxG = frameIdxR.add(select(triMask.greaterThan(0), vec2(1, 0), vec2(0, 1)));
    const frameIdxB = frameIdxR.add(vec2(1, 1));

    // `VirtualPlaneCoordinates_Imposter`: ray origin relative to the pivot and
    // `To Plane Local = -RayDir_Perspective = normalize(P_sprite - Camera)`,
    // evaluated per fragment in object space.
    const oLocal = vCamLocal.sub(offsetVector);
    const dLocal = normalize(vQuadLocal.sub(vCamLocal));

    const frameUvs = [frameIdxR, frameIdxG, frameIdxB].map(frameIdx => {
        const basis = imposterFrameTransformSetup(frameIdx, framesXY, hemisphere);
        const panel = virtualPlaneCoordinates(
            basis.X,
            basis.Y,
            basis.Z,
            oLocal,
            dLocal,
            scaledSize
        );
        // C++ §5.3 atlasCellUV: origin top-left, v down; flipY=false keeps
        // WebGPU texture v aligned with Y_bake.
        const uv0 = frameIdx.add(panel).div(framesXY);
        // `Impostor_Find_Intersection.TextureSample_0` (UseDepthTexture branch)
        // has `MipValueMode=TMVM_None`: implicit hardware derivatives on uv0.
        const d0 = texture(normalDepth, uv0).a;
        // `Impostor_UVs_and_WPO` NamedRerouteDeclaration_18/22/26 ("Ray Dir Plane R/G/B")
        // <- `ImposterFrameTransform` Call_37 InverseTransformMatrix(-RayDir, X_i, Y_i, Z_i):
        // RayDir_i = (dot(dLocal, X_i), dot(dLocal, Y_i), dot(dLocal, Z_i)), where
        // dLocal = camera -> pixel in object space.
        const rayDirPlane = vec2(dot(dLocal, basis.X), dot(dLocal, basis.Y));
        // `Impostor_Find_Intersection.Subtract_0`: (0.5 - d_ue) * RayDir_i.xy / FramesXY.
        // Our atlas stores d_ours = 1 - d_ue, so (0.5 - d_ue) = (d_ours - 0.5).
        const parallax =
            meta.depth.parallaxMode === "single-sample"
                ? vec2(d0.sub(0.5)).mul(rayDirPlane).div(framesXY)
                : vec2(0, 0);
        // `Internal/ClampImpostorFrameUVs` default False (`StaticSwitchParameter_0`);
        // the example debug switches `impostorClampFrameUVs=1` enable the clamp path
        // (`impostorNoUvClamp=1` forces it back off).
        const rawUvFinal = uv0.add(parallax);
        const uvFinal = clampFrameUVs
            ? clamp(rawUvFinal, frameIdx.div(framesXY), frameIdx.add(1).div(framesXY))
            : rawUvFinal;
        return { basis, uvFinal, frameIdx };
    });

    // Accurate PDO reconstruction (`Internal/Impostor_UVs_and_WPO` Distance_4..6,
    // Add_8, Multiply_39, `Impostor.Multiply_2`).
    // `Distance_4` (dump :1352-1356): A = Add_8 (reconstructed world point),
    // B = WorldPosition_2 with `WorldPositionShaderOffset = WPT_Default`.
    // UE `MaterialExpressionWorldPosition.h:17`: "Absolute world position with
    // all material shader offsets applied" — i.e. the pixel's own post-WPO
    // world position, NOT the camera. Camera Push puts every reconstructed
    // surface behind the card, so this relative distance is >= 0.
    const worldP = frameUvs.map(item => {
        // `Internal/Impostor_UVs_and_WPO.Frac_7`: frac(FinalUV * FramesXY) for
        // the frame-local coordinate; when `Clamp Frame UVs` is on, the clamped
        // UV minus its frame index is identical for in-cell coordinates.
        const frameLocalUv = clampFrameUVs
            ? item.uvFinal.mul(framesXY).sub(item.frameIdx)
            : fract(item.uvFinal.mul(framesXY));
        // `Transform3x3Matrix(localP; X_i, Y_i, -Z_i) * ScaledSize + Position`
        const d = sampleAtlas(normalDepth, item.uvFinal).a;
        const localP = offsetVector
            .add(item.basis.X.mul(frameLocalUv.x.sub(0.5)).mul(scaledSize))
            .add(item.basis.Y.mul(frameLocalUv.y.sub(0.5)).mul(scaledSize))
            .sub(item.basis.Z.mul(d.sub(0.5)).mul(scaledSize));
        return transformObjectPoint(localP);
    });

    // UE `Impostor_UVs_and_WPO` `Depth Derived Weights` static switch
    // (default True, dump :1157-1239): `Distance To Surface` =
    // MakeFloat3(Distance_7..9) = distance(reconstructed point, CameraPositionWS).
    // Wired nesting is If_2 (B) -> If_1 (G) -> If_0 (R) -> `Triangle Weights VS`;
    // each If has B=0, EqualsThreshold=1e-5 and AEqualsB unconnected (zero).
    // A_i = (d_i - max(d_j, d_k)) - `Depth Modulation Bias` (default 0).
    const camDist = worldP.map(p => distance(p, cameraPosition));
    const depthIf = (a: Node, onGreater: Node, onLess: Node) =>
        select(
            a.greaterThan(DEPTH_EQUALS_THRESHOLD),
            onGreater,
            select(a.lessThan(-DEPTH_EQUALS_THRESHOLD), onLess, vec3(0, 0, 0))
        );
    const depthDerivedWeights = depthIf(
        camDist[2].sub(max(camDist[0], camDist[1])).sub(DEPTH_MODULATION_BIAS),
        vec3(0, 0, 1),
        depthIf(
            camDist[1].sub(max(camDist[0], camDist[2])).sub(DEPTH_MODULATION_BIAS),
            vec3(0, 1, 0),
            depthIf(
                camDist[0].sub(max(camDist[1], camDist[2])).sub(DEPTH_MODULATION_BIAS),
                vec3(1, 0, 0),
                weights
            )
        )
    );

    // `Internal/FrameBlendWeights_TextureObject`: Result = w.x*R + w.y*G + w.z*B
    // (literal linear blend, no coverage normalisation); opacity mask is the
    // same weighted alpha plus `MaskOffset` (`Impostor.Add_0`).
    const blendFour = (tex: Texture) =>
        frameUvs.reduce((acc, item, i) => {
            const s = sampleAtlas(tex, item.uvFinal);
            const w = depthDerivedWeights[i];
            return acc.add(s.mul(w));
        }, vec4(0, 0, 0, 0));

    const blendedBaseColor = blendFour(baseColor);
    const blendedNormalDepth = blendFour(normalDepth);

    // UE `FrameBlendWeights` (dump :1590-1605) blends `CorrectedDepths` =
    // MakeFloat3(Distance_4..6) with `Triangle Weights VS` (not depth-derived
    // weights); `Multiply_39` then multiplies by abs(dot(CameraVectorWS,
    // CameraDirectionVector)).
    const relDistance = worldP.reduce(
        (acc, p, i) => acc.add(distance(p, positionWorld).mul(weights[i])),
        float(0)
    );
    // `abs(dot(normalize(CameraVectorWS), CameraDirectionVector()))`, where
    // CameraVectorWS is surface->camera (MT.ush:4660) and
    // CameraDirectionVector is view forward (-cameraWorldMatrix Z).
    const cameraVectorWS = normalize(cameraPosition.sub(positionWorld));
    const cameraDirectionVector = normalize(cameraWorldMatrix.mul(vec4(0, 0, -1, 0)).xyz);
    // UE `Impostor.Multiply_39` / `Multiply_2` (1 - IsOrthographic):
    // no upper bound on PDO; only `max(0, PDO)` and `min(targetD, ownD)`
    // from `ApplyPixelDepthOffsetToMaterialParameters` apply.
    const relativePdo = relDistance
        .mul(abs(dot(cameraVectorWS, cameraDirectionVector)))
        .mul(float(1).sub(isOrthoPass));

    // `ApplyPixelDepthOffsetToMaterialParameters` (`MT.ush:4835-4863`,
    // `PODM_LEGACY`): `max(0, PDO)`; `DeviceDepth = min(ClipZ/(W+PDO),
    // SvPosition.z)`, with `W = -positionView.z`; reversed depth therefore
    // writes `viewZToReversedPerspectiveDepth(positionView.z - PDO, near, far)`.
    const ownPerspectiveDepth = viewZToReversedPerspectiveDepth(positionView.z, mainNear, mainFar);
    // Shadow passes use an orthographic light camera whose near/far differ
    // from the main camera's. `onBeforeShadow` supplies that camera's exact
    // near/far so shadow-pass depth equals the fragment's own rasterised depth
    // (no PDO, `MT.ush:4795` SvPosition.z equivalent). Note: three r187's
    // `screenCoordinate` is only `fragCoord.xy`, so `.z` is unavailable.
    const ownShadowDepth = viewZToReversedOrthographicDepth(positionView.z, shadowNear, shadowFar);
    const ownDepth = select(
        shadowPass.greaterThan(0.5),
        ownShadowDepth,
        select(
            isOrthoPass.greaterThan(0.5),
            viewZToReversedOrthographicDepth(positionView.z, mainNear, mainFar),
            ownPerspectiveDepth
        )
    );
    const targetDepth = viewZToReversedPerspectiveDepth(
        positionView.z.sub(max(relativePdo, 0)),
        mainNear,
        mainFar
    );
    // Explicit float select: WGSL forbids multiplying two boolean nodes
    // (`bool * bool`), which would silently fail pipeline creation.
    const pdoActive =
        depthMode === "frag-depth"
            ? select(
                  shadowPass.greaterThan(0.5).or(isOrthoPass.greaterThan(0.5)),
                  float(0),
                  float(1)
              )
            : float(0);

    // ---- Material ----
    const material = createHlodTwoSidedFoliageMaterial({
        name: `hlod-impostor-${meta.species}`,
        roughness: meta.material.constantRoughness,
        specular: meta.material.constantSpecular,
        opacity: meta.material.constantOpacity
    });
    material.positionNode = mainComposedPosition;
    material.castShadowPositionNode = shadowComposedPosition;

    // Opaque mask clip 0.5 (`M_Impostor.OpacityMaskClipValue`) combined with
    // the HLOD screen-door cross-fade (same pattern as screenDoorFade.ts).
    const fadeCoverage = uniform(1);
    const fadeInvert = uniform(0);
    const fadeMask = createHlodScreenDoorFadeMask(fadeCoverage, fadeInvert);
    const opacityMask = blendedBaseColor.a.add(meta.material.maskOffset);
    material.opacityNode = select(
        opacityMask.greaterThan(meta.material.opacityMaskClipValue),
        fadeMask,
        float(0)
    );
    material.alphaTestNode = float(1e-4);
    // `Renderer._getShadowNodes` does not copy `opacityNode`/`alphaTestNode`;
    // it discards on `maskNode` (three's equivalent of UE
    // `GetMaterialClippingShadowDepth` in `MaterialTemplate.ush:4504-4514`).
    material.maskNode = opacityMask.greaterThan(meta.material.opacityMaskClipValue);

    // C++ §5.3 normalSpace="object-z-up": (rgb-0.5)*2 is an object-space
    // normal, transformed by the instance object->world normal matrix, then
    // `WorldNormal *= TwoSidedSign` (`faceDirection`) and into view space.
    const normalObject = blendedNormalDepth.rgb.sub(0.5).mul(2);
    const normalWorld = worldNormalFromObject(normalObject).mul(faceDirection);
    material.normalNode = normalWorld.transformNormalByViewMatrix(cameraViewMatrix);
    material.colorNode = vec4(blendedBaseColor.rgb, float(1));

    if (depthMode === "frag-depth") {
        // `NodeMaterial.setupDepth` emits `depth.assign(...)` -> WGSL
        // `@builtin(frag_depth)`. Shadow pass and orthographic pass write own
        // plane depth (no PDO), preventing light-space PDO corruption in
        // `Renderer._getShadowNodes` (`Renderer.js:3750-3754`).
        material.depthNode = select(
            pdoActive.greaterThan(0.5),
            min(targetDepth, ownDepth),
            ownDepth
        );
    }

    const tmpLightDir = new Vector3();
    return {
        material,
        setShadowPass(active, shadowCamera) {
            shadowPass.value = active ? 1 : 0;
            if (active && shadowCamera) {
                shadowCamera.getWorldDirection(tmpLightDir);
                // Shadow camera forward points from light into the scene;
                // UE `SkyAtmosphereLightDirection` is object -> light.
                shadowToLight.value.copy(tmpLightDir).negate();
                isOrthoPass.value = shadowCamera.isOrthographicCamera === true ? 1 : 0;
                const camWithPlanes = shadowCamera as ImpostorShadowCamera & {
                    near?: number;
                    far?: number;
                };
                shadowNear.value = camWithPlanes.near ?? 0;
                shadowFar.value = camWithPlanes.far ?? 300000;
            } else if (!active) {
                isOrthoPass.value = 0;
            }
        },
        setMainCameraPass(isOrthographic, near, far) {
            shadowPass.value = 0;
            isOrthoPass.value = isOrthographic ? 1 : 0;
            if (near !== undefined) mainNear.value = near;
            if (far !== undefined) mainFar.value = far;
        },
        setFade(coverage, invert) {
            fadeCoverage.value = Math.min(1, Math.max(0, coverage));
            fadeInvert.value = invert ? 1 : 0;
        },
        dispose() {
            material.dispose();
        }
    };
}
