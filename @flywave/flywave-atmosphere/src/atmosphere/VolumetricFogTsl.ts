/* Copyright (C) 2026 flywave.gl contributors */
// @ts-nocheck
// TSL node types are intentionally loose — same convention as HeightFogTsl.ts
// and the other atmosphere/compute node files.

/**
 * UE 5.8.4 froxel volumetric fog, M2a/M2b kernel set (temporal reprojection,
 * Halton jitter, conservative depth and the CSM single-tap shadow). Four
 * compute kernels ported line-by-line from `Engine/Shaders/Private/VolumetricFog.usf`
 * and `GenerateConservativeDepth.usf`:
 *
 *   GenerateConservativeDepthBufferCS (usf:21-31) -> this.conservativeDepthKernel
 *   MaterialSetupCS   :153-299   -> this.materialSetupKernel
 *   LightScatteringCS :844-1201  -> this.lightScatteringKernel
 *   FinalIntegrationCS:1203-1250 -> this.finalIntegrationKernel
 *
 * TEMPORAL (spec card 04). UE inlines the reprojection into LightScatteringCS;
 * there is no separate temporal CS. A persistent 3D `lightScatteringHistory`
 * (rw-light-scattering from the previous frame) is sampled at the reprojected
 * froxel UV; `HistoryAlpha` gates the lerp. HistoryMissSuperSampleCount (4)
 * supersamples only froxels that miss history. At frame end the current
 * light-scattering and conservative-depth volumes are copied into their
 * history slots with `renderer.copyTextureToTexture` (3D Box3 extent; three
 * r187 supports it — see Renderer.js / WebGPUBackend.js).
 *
 * CONSERVATIVE DEPTH (spec card 02). UE uses FurthestHZB + GetMinDepthFromHZB,
 * i.e. it stores the MINIMUM device Z (the FARTHEST geometry) over the froxel
 * footprint in reversed-Z. Card 02 :19's "take max(deviceZ)" sentence has no
 * verbatim formula and contradicts both :6/:15 and the consumer cull
 * (`SceneDepth > CellNDC.z`) — it is a documentation error. This port stores
 * min(deviceZ); a froxel is culled only when even the farthest geometry in its
 * footprint is in front of it. The texture is cleared to 0 (no geometry).
 *
 * SHADOW (M2b, spec card 00 D / 04 :21). The directional term uses UE's single
 * CSM tap. A comparison sampler cannot be bound in a compute shader, so every
 * cascade's depth is copied into a non-compare `DepthTexture` before dispatch
 * and compared by hand with the engine's reversed-depth GreaterEqual rule. The
 * matrices/bands/bias are the same ones the analytic fog's fragment path uses.
 *
 * Consumer: `lookup()` ports HeightFogCommon.ush:592-607 + :463-530 + :565-571.
 *
 * COORDINATES. UE's translated world (camera-relative) frame corresponds to
 * this engine's RTE view space: `ComputeCellTranslatedWorldPosition` (usf:69-79)
 * returns a camera-relative point, so `view` is the analog of
 * `TranslatedWorldPosition - TranslatedWorldCameraOrigin` (usf:927-930) and
 * `rel = matrixViewToECEF × vec4(view, 0)` is its ECEF-direction equivalent
 * (pure rotation, no 6.4e6 m translation). Camera distance, camera vector,
 * height and layer step length all come from `view`/`rel` (usf:929-930,
 * :1226-1228); absolute `ecef = matrixViewToECEF × view + cameraPositionECEF`
 * is kept ONLY for the CSM shadow tap. Radial `up = normalize(cameraPositionECEF)`
 * with height `dot(rel, up) + cameraHeight` (HeightFogTsl.ts:296,370-374).
 *
 * UNITS. All distances are meters; UE's cm are converted once at the uniform
 * boundary. `PreExposure = 1` (localExposure.ts:113-114).
 *
 * UNIFORMS. Every input is an independent `uniform()` node, explicitly FRAME-
 * updated: renderGroup uniforms are NOT refreshed by compute dispatch
 * (see flywave-dev/references/postprocessing-vrm.md, atmosphere LUT lesson).
 * The wiring side copies context state into `uniforms.*.value` each frame.
 */

import {
    bitcast,
    clamp,
    dot,
    exp,
    exp2,
    float,
    floor,
    fract,
    Fn,
    globalId,
    If,
    int,
    ivec2,
    ivec4,
    log,
    log2,
    Loop,
    max,
    min,
    mix,
    pow,
    Return,
    select,
    shiftRight,
    texture,
    texture3D,
    textureLoad,
    textureStore,
    uint,
    uniform,
    uniformArray,
    uvec3,
    viewportUV,
    uvec4,
    vec2,
    vec3,
    vec4
} from "three/tsl";
import {
    Box3,
    type Camera,
    DepthTexture,
    HalfFloatType,
    LinearFilter,
    Matrix4,
    NearestFilter,
    NoColorSpace,
    RedFormat,
    type RenderTarget,
    Storage3DTexture,
    StorageTexture,
    type Node,
    NodeUpdateType,
    type Renderer,
    type TextureNode,
    type UniformNode,
    Vector2,
    Vector3,
    Vector4
} from "three/webgpu";

import {
    refreshHeightFogCascadeBands,
    refreshHeightFogShadowMatrices,
    transformUnitToShadowUV
} from "./HeightFogTsl";
import { LOCAL_FOG_VOLUME_MAX } from "./LocalFogVolumesTsl";
import { getFogSunIlluminance } from "./runtime";
import {
    buildGridMapping,
    getFroxelGridPrevUVMaxForTemporalBlend,
    getFroxelGridSize,
    getFroxelGridUVMaxForSampling,
    getHistoryUVScale,
    getViewGridUVToViewRectUV,
    getVolumetricFogGridZParams,
    quantizeHistoryMissSuperSampleCount,
    volumetricFogFrameJitterOffsets,
    type GridMapping,
    type IntSize2,
    type InvDeviceZTransform
} from "./VolumetricFogGrid";
import { TempNode } from "../tsl/node";
import { scenePassLoad } from "../tsl/transformations";

/** UE `FVolumetricFogIntegrationParameters::FrameJitterOffsets[16]` (:362). */
export const VF_FRAME_JITTER_SLOTS = 16;
/** UE `FVolumetricFogIntegrationParameters` sky SH has 9 float4 rows. */
export const VF_SKY_SH_ROWS = 9;
/** UE `VolumetricFogGridInjectionGroupSize` (VolumetricFog.cpp:335). */
export const VF_INJECTION_GROUP_SIZE = 4;
/** UE FinalIntegration threadgroup XY (VolumetricFog.cpp:1331-1342, usf:1209). */
export const VF_INTEGRATION_GROUP_SIZE = 8;
/**
 * Platform-adaptation capacity for declarative fog volumes. UE has no count
 * limit (they are ordinary MD_Volume primitives); this port uploads a fixed
 * uniform array, so the theme validator drops entries beyond these counts
 * with one console error.
 */
export const FOG_VOLUME_MAX = 16;
/** Polygon vertices per volume; the last slot repeats vertex 0 (closing edge). */
export const FOG_VOLUME_MAX_VERTICES = 64;
/**
 * vec4 slots per volume in `fvPacked`. WebGPU allows at most 12 uniform
 * buffers per shader stage, so all per-volume data shares ONE array instead of
 * one buffer per field: (0) centre.xyz + shapeCode.w, (1..3) the three used
 * columns of the ECEF->local rotation, (4) boundsRadius/minAlt/maxAlt,
 * (5) extinction/invert/vertexStart/vertexCount, (6) halfSize.xyz,
 * (7) albedo.xyz, (8) emissive.xyz, (9) fogMinLocal/fogMaxLocal (declared
 * altitude band in the volume's local frame). Column 3 is translation-free
 * (w = 0 input).
 */
export const FOG_VOLUME_STRIDE_VEC4 = 10;
/** Shape codes packed into `fvPacked[0].w` (UE `PRIMITIVE_SPHERE_MODE` etc.). */
export const FOG_VOLUME_SHAPE_SPHERE = 0;
export const FOG_VOLUME_SHAPE_BOX = 1;
export const FOG_VOLUME_SHAPE_POLYGON = 2;

/** `USE_EMISSIVE` permutation (VolumetricFog.usf:38-40). */
export interface VolumetricFogConfig {
    /** r.VolumetricFog.GridPixelSize, default 16 (VolumetricFog.cpp:118-124). */
    gridPixelSize: number;
    /** r.VolumetricFog.GridSizeZ, default 64 (:126-132). */
    gridSizeZ: number;
    /** r.VolumetricFog.DepthDistributionScale, default 32 (:110-116). */
    depthDistributionScale: number;
    /** r.VolumetricFog.Emissive, default 1 (:175-181). */
    emissive: boolean;
    /** WebGPU maxTextureDimension3D override (FroxelGridUtils.cpp:23). */
    maxVolumeDimension?: number;
    /** r.VolumetricFog.TemporalReprojection, default 1 (:134-140). */
    temporalReprojection?: boolean;
    /** r.VolumetricFog.Jitter, default 1 (:142-148). */
    jitter?: boolean;
    /** r.VolumetricFog.HistoryWeight, default .9 (:150-156, :327). */
    historyWeight?: number;
    /** r.VolumetricFog.ConservativeDepth, default 1 (:191-197). */
    conservativeDepth?: boolean;
    /** r.VolumetricFog.Filtering.Quality, default 0 (FogRendering.cpp:77-83):
     *  0 trilinear, 1 bicubic, 2 tricubic (HeightFogCommon.ush:468-533). */
    filteringQuality?: number;
    /** UE r.LocalFogVolume.RenderIntoVolumetricFog, default 1. Structural. */
    localFogVolumes?: boolean;
    /** Declarative MD_Volume-equivalent fog volumes, default 1. Structural. */
    fogVolumes?: boolean;
}

/** UE `r.LocalFogVolume.MaxDensityIntoVolumetricFog` default, 0.01 in 1/cm.
 *  This engine's froxel extinction is 1/m, so 0.01 1/cm × 100 = 1 1/m. */
export const VF_LFV_MAX_DENSITY = 1.0;
/** UE `r.LocalFogVolume.GlobalStartDistance` default, 1000 cm = 10 m
 *  (LocalFogVolumeRendering.cpp:66-69, :159-162). */
export const VF_LFV_GLOBAL_START_DISTANCE = 10;

export const DEFAULT_VOLUMETRIC_FOG_CONFIG: VolumetricFogConfig = {
    gridPixelSize: 16,
    gridSizeZ: 64,
    depthDistributionScale: 32,
    emissive: true,
    temporalReprojection: true,
    jitter: true,
    historyWeight: 0.9,
    conservativeDepth: true,
    filteringQuality: 0,
    localFogVolumes: true,
    fogVolumes: true
};

/** Optional scene depth source for `ApplyDepthConstraintsToOffset` (usf:87-114). */
export interface FogDepthSource {
    /** Depth texture (reversed: `depth > 0` means geometry). */
    texture: TextureNode;
    /** Device-Z -> linear meters: `a / (depth - b)` (engine's depth convention). */
    a: Node<"float">;
    b: Node<"float">;
}

/** Minimal CSM source; mirrors HeightFogTsl's `CsmShadowSource` shape. */
export interface FogCsmSource {
    lights: Array<{
        shadow: {
            camera: Camera;
            matrix: Matrix4;
            mapSize: { x: number; y: number };
            normalBias?: number;
            map?: RenderTarget | null;
        };
    }>;
    cascades: number;
    maxFar: number;
    camera: { far: number } | null;
    _cascades: Array<{ x: number; y: number }>;
    hasCastersNode?: Node<"float">;
}

/** Inline (non-compare) CSM fog-shadow tap, emitted inside the compute kernel. */
type ManualFogShadowSampler = (tapUnit: Node, tapViewDepthUnit: Node) => Node;

/**
 * M2b: the single directional-light cascade tap of UE `VolumetricFog.usf:950-952`
 * (`ForwardShadowingCommon.ush ComputeDirectionalLightDynamicShadowing`). Compute
 * cannot bind a comparison-sampler depth texture (TSL's `generateTextureCompare`
 * is fragment-only, WGSLNodeBuilder.js:949-990), so the shadow depth is copied
 * into a non-compare `DepthTexture` each frame and compared here by hand:
 * `textureLoad` the stored depth, then apply the engine's comparison function
 * (reversed depth -> GreaterEqualCompare: `ref >= stored` means lit).
 *
 * The UV is `transformUnitToShadowUV`'s orthographic, Y-flipped, un-divided
 * projection (HeightFogTsl.ts:794-798) — the exact same matrix and reference
 * depth the analytic fog's `createFogShadowSampler` compares in the fragment
 * pass. No extra bias: `refreshHeightFogShadowMatrices` already folds normalBias
 * into the matrix. Every cascade is loaded in uniform control flow; the band
 * test only selects afterwards, as WGSL requires.
 */
export function createManualFogShadowSampler(options: {
    cascades: number;
    bands: Node;
    matrices: Node;
    depthTextures: TextureNode[];
    mapSizes: Array<{ x: number; y: number }>;
}): ManualFogShadowSampler {
    return (tapUnit, tapViewDepthUnit) => {
        const lit = float(1).toVar("vfogCsmShadowFactor");
        for (let i = 0; i < options.cascades; ++i) {
            const bounds = options.bands.element(i);
            const inCascade = tapViewDepthUnit
                .greaterThanEqual(bounds.x)
                .and(tapViewDepthUnit.lessThan(bounds.y));
            const uvDepth = transformUnitToShadowUV(tapUnit, options.matrices.element(i));
            // UE `ShadowmapMinMax` guard (ForwardShadowingCommon.ush:73-76): this
            // engine has no shadow atlas, so the valid area is [0,1]^2 on the
            // final (Y-flipped) sample UV. Outside -> unshadowed.
            const inMap = uvDepth.x
                .greaterThanEqual(0)
                .and(uvDepth.x.lessThanEqual(1))
                .and(uvDepth.y.greaterThanEqual(0))
                .and(uvDepth.y.lessThanEqual(1));
            // Sample ALL cascades uniformly; clamp to [0,0.9999] before scaling
            // so the last texel centre is reached and no out-of-range load occurs.
            // The band select below is the only non-uniform part.
            const mapSize = options.mapSizes[i];
            const texel = ivec2(
                int(clamp(uvDepth.x, 0, 0.9999).mul(mapSize.x)),
                int(clamp(uvDepth.y, 0, 0.9999).mul(mapSize.y))
            );
            const stored = textureLoad(options.depthTextures[i], texel, 0).r;
            // GreaterEqualCompare: 1 (lit) when reference depth >= caster depth.
            const sample = select(uvDepth.z.greaterThanEqual(stored), float(1), float(0));
            If(inCascade, () => {
                lit.assign(select(inMap, sample, float(1)));
            });
        }
        return lit;
    };
}

/**
 * The injectable uniform bundle. Every field is an independent `uniform()`,
 * never a renderGroup uniform — see the header note. Written each frame by the
 * wiring side (AtmosphereSystem/VRM); `prepare()` only owns the grid-derived
 * subset.
 */
export class VolumetricFogUniforms {
    // Camera frame / matrices.
    readonly matrixViewToECEF = frameUniform(new Matrix4(), "mat4");
    readonly matrixECEFToView = frameUniform(new Matrix4(), "mat4");
    readonly projectionMatrix = frameUniform(new Matrix4(), "mat4");
    readonly inverseProjectionMatrix = frameUniform(new Matrix4(), "mat4");
    /** (c0,c1,c2,c3) of UE `InvDeviceZToWorldZTransform` (SceneView.cpp:498). */
    readonly invDeviceZToWorldZTransform = frameUniform(new Vector4(), "vec4");

    // Camera.
    readonly cameraPositionECEF = frameUniform(new Vector3(), "vec3");
    readonly cameraHeight = frameUniform(0, "float");
    readonly nearPlane = frameUniform(0.1, "float");
    readonly farPlane = frameUniform(4000000, "float");
    readonly viewRectSize = frameUniform(new Vector2(1, 1), "vec2");
    readonly bufferSize = frameUniform(new Vector2(1, 1), "vec2");
    /**
     * Previous frame's scene-pass rect. UE card 01:52 builds
     * `ViewGridUVToPrevViewRectUV × PrevViewGridRectUVToResourceUV` from the
     * PREVIOUS view's extent when sampling history; with FSR dynamic resolution
     * the current rect differs every frame, so the history UV must use this
     * instead of the current `screenToResourceUV`.
     */
    readonly prevViewRectSize = frameUniform(new Vector2(1, 1), "vec2");
    /** `PrevViewRectSize / (ResourceGridSize × PS)` — the collapsed product of
     *  `ViewGridUVToPrevViewRectUV × PrevViewGridRectUVToResourceUV` (the view
     *  grid size cancels), evaluated on the PREVIOUS view rect. */
    readonly prevScreenToResourceUV = frameUniform(new Vector2(1, 1), "vec2");

    // Grid (FVolumetricFogGlobalData, SceneRendering.h:823-835).
    readonly gridZParams = frameUniform(new Vector3(), "vec3");
    readonly viewGridSize = frameUniform(new Vector3(1, 1, 1), "uvec3");
    readonly resourceGridSize = frameUniform(new Vector3(1, 1, 1), "uvec3");
    readonly svPosToVolumeUV = frameUniform(new Vector2(), "vec2");
    readonly screenToResourceUV = frameUniform(new Vector2(), "vec2");
    readonly uvMax = frameUniform(new Vector2(), "vec2");
    readonly fogGridToPixelXY = frameUniform(new Vector2(16, 16), "vec2");

    // Two analytic height-fog layers (FogStruct / FFogUniformParameters).
    readonly fogDensity0 = frameUniform(0, "float");
    readonly fogFalloff0 = frameUniform(0, "float");
    readonly fogHeight0 = frameUniform(0, "float");
    readonly fogDensity1 = frameUniform(0, "float");
    readonly fogFalloff1 = frameUniform(0, "float");
    readonly fogHeight1 = frameUniform(0, "float");

    // Volumetric fog component parameters (ExponentialHeightFogComponent.h:135-184).
    readonly globalAlbedo = frameUniform(new Vector3(1, 1, 1), "vec3");
    readonly globalEmissive = frameUniform(new Vector3(), "vec3");
    readonly extinctionScale = frameUniform(1, "float");
    readonly phaseG = frameUniform(0.2, "float");
    /** UE FogRendering.cpp:441 — 1/NearFadeInDistance when > 0, else 1e8 (1/cm)
     *  which is 1e10 (1/m) here. Wiring side supplies 1/x with x in meters. */
    readonly nearFadeInDistanceInv = frameUniform(1e10, "float");
    readonly maxDistance = frameUniform(60, "float");
    readonly startDistance = frameUniform(0, "float");

    // Sun / sky / shadow.
    readonly sunDirection = frameUniform(new Vector3(0, 0, -1), "vec3");
    readonly sunIlluminance = frameUniform(new Vector3(), "vec3");
    readonly skyLight = frameUniform(new Vector3(), "vec3");
    readonly skyVolumetricIntensity = frameUniform(1, "float");
    readonly skyVisibility = frameUniform(1, "float");
    /** Local ENU basis (east / north / up in ECEF) the sky SH rows are fitted
     *  in; the kernel rotates `CV × -g` into this frame before the SH dot. */
    readonly skyShEast = frameUniform(new Vector3(1, 0, 0), "vec3");
    readonly skyShNorth = frameUniform(new Vector3(0, 1, 0), "vec3");
    readonly skyShUp = frameUniform(new Vector3(0, 0, 1), "vec3");
    /** UE `SkyIrradianceEnvironmentMap[0..2]` rows (ReflectionEnvironmentShared.ush:110-121). */
    readonly skySh = uniformArray(
        Array.from({ length: VF_SKY_SH_ROWS }, () => new Vector4()),
        "vec4"
    ).onFrameUpdate(function () {
        return this.value;
    });
    readonly shadowFactor = frameUniform(1, "float");
    /** World -> unit-sphere scale used by the CSM shadow matrices. */
    readonly worldToUnit = frameUniform(1 / 6378137, "float");
    /** CSM view-depth bands / matrices (HeightFogTsl's shared closure). */
    readonly cascadeBands = uniformArray(
        Array.from({ length: 8 }, () => new Vector2()),
        "vec2"
    ).onFrameUpdate(function () {
        return this.value;
    });
    readonly cascadeMatrices = uniformArray(
        Array.from({ length: 8 }, () => new Matrix4()),
        "mat4"
    ).onFrameUpdate(function () {
        return this.value;
    });

    // Depth-constraint bias (usf:87-114); cvar defaults .5 / 1.0 (:221-233).
    readonly gridCenterOffsetFromDepthBuffer = frameUniform(0.5, "float");
    readonly gridCenterOffsetThreshold = frameUniform(1, "float");

    // M2a temporal slots, kept with UE names where a cvar maps 1:1.
    readonly historyWeight = frameUniform(0, "float");
    readonly historyMissSuperSampleCount = frameUniform(4, "float");
    readonly frameJitterOffsets = uniformArray(
        Array.from({ length: VF_FRAME_JITTER_SLOTS }, () => new Vector4(0.5, 0.5, 0.5, 0)),
        "vec4"
    ).onFrameUpdate(function () {
        return this.value;
    });
    readonly lightScatteringSampleJitterMultiplier = frameUniform(0, "float");
    readonly stateFrameIndexMod8 = frameUniform(0, "float");
    readonly useConservativeDepthTexture = frameUniform(0, "float");
    /** r.VolumetricFog.TemporalReprojection (0/1). */
    readonly temporalReprojection = frameUniform(0, "float");
    /**
     * CPU history-validity gate: prior frame drawn, no camera cut, same grid.
     * Observability only — the kernel reads HistoryWeight, which the CPU sets
     * to 0 whenever this flag is false (UE VolumetricFog.cpp:328).
     */
    readonly historyValid = frameUniform(0, "float");
    /**
     * Engine adaptation of UE `UnjitteredPrevTranslatedWorldToClip`: folds the
     * previous frame's unjittered viewProjection, the inverse previous view
     * rotation and the current view rotation into one mat4. The ECEF camera
     * translation is folded into the companion offset so the kernel never
     * subtracts two 6.4e6 m ECEF positions (f32 ulp ≈ 0.5 m).
     */
    readonly prevReprojectionMatrix = frameUniform(new Matrix4(), "mat4");
    /** `P_prev × R_prev⁻¹ × (C_current − C_previous)`, w = 0 (clip-space). */
    readonly prevReprojectionOffset = frameUniform(new Vector4(), "vec4");
    /** FroxelGridUtils.cpp:13-18 `GetFroxelGridPrevUVMaxForTemporalBlend`. */
    readonly prevUVMaxForTemporalBlend = frameUniform(new Vector2(1, 1), "vec2");
    /**
     * UE `View.VolumetricFogPrevUVMax` (VolumetricFog.cpp:2173): sampling clamp
     * with the (GridPixelSize/2 + 1) safety band
     * (FroxelGridUtils.cpp:6-11). Both from the frame that WROTE the history.
     * Used by the conservative-depth gather (usf:816) and the history lerp
     * (usf:1202); the blend-max above is only the NDC clamp (ush:639, usf:927).
     */
    readonly prevUVMaxForHistorySampling = frameUniform(new Vector2(1, 1), "vec2");
    /** Previous frame's resource grid XY (`VolumetricFogPrevResourceGridSize`). */
    readonly prevResourceGridSize = frameUniform(new Vector2(1, 1), "vec2");
    /** `ViewRectSize / (ViewGridSize * GridPixelSize)` (card 01 :52). */
    readonly historyUVToPrevViewRectUV = frameUniform(new Vector2(1, 1), "vec2");

    // ---- P2: Local Fog Volume injection (MaterialSetupCS usf:184-285) ----
    /** Number of live instances in the shared sorted set (0 = loop runs zero times). */
    readonly lfvCount = frameUniform(0, "float");
    /** Camera-relative centre (double-precision ECEF subtraction on the CPU). */
    readonly lfvCenterRel = frameUniformArray(
        Array.from({ length: LOCAL_FOG_VOLUME_MAX }, () => new Vector3()),
        "vec3"
    );
    /** Same ECEF → unit-sphere transform the analytic LFV node uses. */
    readonly lfvInvTransform = frameUniformArray(
        Array.from({ length: LOCAL_FOG_VOLUME_MAX }, () => new Matrix4()),
        "mat4"
    );
    /** (radialFogDensity, heightFogDensity, safeFalloff, heightFogOffset). */
    readonly lfvParams = frameUniformArray(
        Array.from({ length: LOCAL_FOG_VOLUME_MAX }, () => new Vector4()),
        "vec4"
    );
    /** (startDistance m, radius m, phaseG, reserved). phaseG is unused in froxel. */
    readonly lfvParams2 = frameUniformArray(
        Array.from({ length: LOCAL_FOG_VOLUME_MAX }, () => new Vector4()),
        "vec4"
    );
    readonly lfvAlbedo = frameUniformArray(
        Array.from({ length: LOCAL_FOG_VOLUME_MAX }, () => new Vector3(1, 1, 1)),
        "vec3"
    );
    readonly lfvEmissive = frameUniformArray(
        Array.from({ length: LOCAL_FOG_VOLUME_MAX }, () => new Vector3()),
        "vec3"
    );

    // ---- P3: declarative fog volumes (MD_Volume mesh voxelization equivalent) ----
    /** Number of live volumes in the sorted set (0 = loop runs zero times). */
    readonly fvCount = frameUniform(0, "float");
    /**
     * All per-volume fields in one vec4 array (see {@link FOG_VOLUME_STRIDE_VEC4}).
     * Coalescing matters: WebGPU caps uniform buffers at 12 per shader stage,
     * and one `uniformArray` per field would exceed it.
     */
    readonly fvPacked = frameUniformArray(
        Array.from({ length: FOG_VOLUME_MAX * FOG_VOLUME_STRIDE_VEC4 }, () => new Vector4()),
        "vec4"
    );
    /** Flat camera-relative ENU polygon vertices (x=east, y=north, meters). */
    readonly fvVertices = frameUniformArray(
        Array.from({ length: FOG_VOLUME_MAX * FOG_VOLUME_MAX_VERTICES }, () => new Vector2()),
        "vec2"
    );
}

/** Node-type literals accepted by three's `uniform(value, type)` overloads. */
type FrameUniformNodeType =
    | "float"
    | "int"
    | "uint"
    | "bool"
    | "vec2"
    | "ivec2"
    | "uvec2"
    | "vec3"
    | "ivec3"
    | "uvec3"
    | "vec4"
    | "ivec4"
    | "uvec4"
    | "mat2"
    | "mat3"
    | "mat4"
    | "color";

/**
 * Create a uniform node that is re-uploaded on every frame (compute-safe).
 * Mirrors the return type of three's `uniform(value, type)` so swizzles and
 * arithmetic on the returned node keep their precise TSL node types. `TValue`
 * is left unconstrained on purpose: numeric literals widen to `number`, exactly
 * as they do through `uniform()`'s overloads, so `.value` stays writable.
 */
function frameUniform<TNodeType extends FrameUniformNodeType, TValue>(
    value: TValue,
    type: TNodeType
): UniformNode<TNodeType, TValue> {
    const node = uniform(value, type);
    node.onUpdate(function () {
        return this.value;
    }, NodeUpdateType.FRAME);
    return node;
}

/** Array counterpart of {@link frameUniform}: `UniformArrayNode` defaults to a
 *  RENDER update, which compute dispatch does not perform, so force FRAME. */
function frameUniformArray<TValue>(values: TValue[], type: string) {
    const node = uniformArray(values, type);
    node.onUpdate(function () {
        return this.value;
    }, NodeUpdateType.FRAME);
    return node;
}

/** Inputs needed by {@link VolumetricFogNode.prepare} to rebuild grid uniforms. */
export interface VolumetricFogGridState {
    viewRectSize: IntSize2;
    displaySize: IntSize2;
    /**
     * Previous frame's scene-pass rect. The history lookup is expressed in the
     * PREVIOUS view's extent (UE VolumetricFog.cpp:2034-2045, card 01:52), which
     * differs from the current one under FSR dynamic resolution. Omit on the
     * first frame to fall back to the current rect.
     */
    prevViewRectSize?: IntSize2;
    /**
     * Previous frame's resource-grid XY. UE writes `VolumetricFogPrevUVMax`
     * and `VolumetricFogPrevUVMaxForTemporalBlend` at the END of the frame that
     * produced the history, from THAT frame's rect and resource grid
     * (VolumetricFog.cpp:2173-2174). Omit on the first frame to fall back to the
     * current grid.
     */
    prevResourceGridSize?: IntSize2;
    nearPlane: number;
    farPlane: number;
    startDistance: number;
    /** UE `VolumetricFogDistance = max(Start + Distance, 0)` (SceneCore.cpp:430). */
    maxDistance: number;
    frameNumber?: number;
    jitter?: boolean;
    temporalReprojection?: boolean;
    /** r.VolumetricFog.HistoryWeight (card 07 :150-156). */
    historyWeight?: number;
    /** r.VolumetricFog.ConservativeDepth (card 07 :191-197). */
    conservativeDepth?: boolean;
}

/**
 * Sky-lit fog ambient callback: consumes an ECEF unit direction and returns
 * scene-linear sky luminance. The wiring side passes the atmosphere package's
 * shared `getFogSkyLuminance` so the froxel and analytic fog paths are one code
 * path; `null` selects the M3 SH fallback.
 */
export type FogSkyLuminanceCallback = (directionECEF: Node<"vec3">) => Node<"vec3">;

export interface VolumetricFogNodeOptions {
    uniforms?: VolumetricFogUniforms;
    config?: Partial<VolumetricFogConfig>;
    /** Optional CSM: when null the single directional-light shadow tap is 1. */
    csm?: FogCsmSource | null;
    /** Optional scene depth for `ApplyDepthConstraintsToOffset`. Null = sky. */
    sceneDepthSource?: FogDepthSource | null;
    /**
     * The analytic fog's sky term (atmosphere package's `getFogSkyLuminance`),
     * supplied by the wiring side so both paths call the SAME function. `null`
     * keeps the M3 SH fit fallback for standalone construction (bench page).
     * The callback receives an ECEF unit direction and returns sky luminance.
     */
    skyLuminance?: FogSkyLuminanceCallback | null;
}

/** Structural interface consumed by HeightFogTsl (avoids an import cycle). */
export interface VolumetricFogConsumer {
    readonly maxDistanceUniform: Node<"float">;
    lookup(screenUV: Node<"vec2">, linearViewDepth: Node<"float">): Node<"vec4">;
}

interface CellPosition {
    view: Node<"vec3">;
    depth: Node<"float">;
    deviceZ: Node<"float">;
    ecef: Node<"vec3">;
}

/**
 * The froxel node is a real TSL `TempNode`, not a plain class: the wiring
 * side inserts it into a consumer's colour chain (`passThrough`) so three
 * runs its `updateBefore` before that pass draws. As a non-Node it had no
 * `.rgb`/swizzle accessors and the consumer's graph build failed.
 */
export class VolumetricFogNode extends TempNode implements VolumetricFogConsumer {
    static override get type(): string {
        return "VolumetricFogNode";
    }

    readonly uniforms: VolumetricFogUniforms;
    readonly config: VolumetricFogConfig;
    readonly vBufferA: Storage3DTexture;
    readonly vBufferB: Storage3DTexture;
    /** Current frame's rw light scattering (kept as M1's dispatch target). */
    readonly lightScattering: Storage3DTexture;
    /** Read-only previous-frame light scattering, written by the frame-end copy. */
    readonly lightScatteringHistory: Storage3DTexture;
    readonly integrated: Storage3DTexture;
    /** Current-frame conservative depth (r16float, resource grid XY). */
    readonly conservativeDepth: StorageTexture;
    /** Previous-frame conservative depth (FixupHistoryUV, card 04 :14). */
    readonly prevConservativeDepth: StorageTexture;

    private readonly csm: FogCsmSource | null;
    private readonly depthSource: FogDepthSource | null;
    /** Null = M3 SH fallback (bench); non-null = the shared analytic sky function. */
    private readonly skyLuminance: FogSkyLuminanceCallback | null;
    /** Non-compare copies of each cascade's shadow depth (M2b compute tap). */
    readonly shadowDepthTextures: DepthTexture[] = [];
    private readonly shadowTexNodes: TextureNode[] = [];
    private readonly shadowMapSizes: Array<{ x: number; y: number }> = [];
    private shadowSampler: ManualFogShadowSampler | null = null;
    private _colorNode: Node<"vec4"> | null = null;
    private mapping: GridMapping | null = null;
    private conservativeDepthKernel: Node | null = null;
    private materialKernel: Node | null = null;
    private scatteringKernel: Node | null = null;
    private integrationKernel: Node | null = null;
    /** Scratch Box3 / Vector3 for the frame-end 3D copy (no per-frame alloc). */
    private readonly copyRegion = new Box3(new Vector3(), new Vector3());
    private readonly copyOrigin = new Vector3();
    /**
     * Frames elapsed since the last history invalidation (first frame, camera
     * cut, resolution change, structural rebuild). The wiring side reads this
     * to request "healing" frames through VRM.onNeedsRender: with the default
     * HistoryWeight .9, 12 frames leave (1-.9)^12 ~ 28% of the first noisy
     * 4-supersample frame, which is where static-scene convergence bottoms out.
     */
    framesSinceHistoryInvalid = 0;
    /** Debug readout: relative held-out error (luminance) of the last sky SH
     *  fit written by the wiring side; NaN until the first fit. */
    skyShFitError = NaN;
    /** Mean relative held-out error of the same fit. */
    skyShFitErrorMean = NaN;

    constructor(options: VolumetricFogNodeOptions = {}) {
        super("vec4");
        this.updateBeforeType = NodeUpdateType.FRAME;
        this.uniforms = options.uniforms ?? new VolumetricFogUniforms();
        this.config = { ...DEFAULT_VOLUMETRIC_FOG_CONFIG, ...options.config };
        this.csm = options.csm ?? null;
        this.depthSource = options.sceneDepthSource ?? null;
        this.skyLuminance = options.skyLuminance ?? null;
        if (this.csm != null && this.csm.camera != null) {
            const u = this.uniforms;
            const bands = u.cascadeBands;
            const matrices = u.cascadeMatrices;
            // Same refresh path as HeightFogTsl.setup (:205-236) — the shared
            // matrices/bands are what the analytic fog's compare sampler uses.
            bands.onUpdate(() => {
                refreshHeightFogCascadeBands(
                    bands.array as Vector2[],
                    this.csm!._cascades,
                    Math.min(this.csm!.camera != null ? this.csm!.camera.far : 0, this.csm!.maxFar),
                    u.worldToUnit.value
                );
                return bands.value;
            }, NodeUpdateType.FRAME);
            matrices.onUpdate(() => {
                refreshHeightFogShadowMatrices(
                    matrices.array as Matrix4[],
                    this.csm!.lights.map(light => light.shadow),
                    {
                        cameraPositionECEF: u.cameraPositionECEF.value,
                        sunDirectionECEF: u.sunDirection.value,
                        worldToUnit: u.worldToUnit.value
                    }
                );
                return matrices.value;
            }, NodeUpdateType.FRAME);
        }
        // CSM cascades are populated by the first shadow pass, after this node
        // is built. The non-compare depth copies are therefore created lazily
        // in ensureShadowSetup() (called from dispatch()).
        this.ensureShadowSetup();

        this.vBufferA = createStorage3D("VBufferA");
        this.vBufferB = createStorage3D("VBufferB");
        this.lightScattering = createStorage3D("LightScattering");
        this.lightScatteringHistory = createStorage3D("LightScatteringHistory");
        this.integrated = createStorage3D("IntegratedLightScattering");
        this.conservativeDepth = createStorage2D("ConservativeDepth");
        this.prevConservativeDepth = createStorage2D("PrevConservativeDepth");
    }

    /**
     * Allocate one non-compare `DepthTexture` per cascade, matching the source
     * shadow depth's GPU format exactly (WebGPU only allows depth→depth copies
     * of the same format). `compareFunction = null` keeps the compute binding a
     * plain `texture_depth_2d` that `textureLoad` can read; a compare sampler
     * would be illegal in a compute shader. Called every dispatch: three fills
     * `csm.lights` during the first shadow pass, so this is necessarily lazy.
     */
    private ensureShadowSetup(): void {
        const csm = this.csm;
        if (csm == null || csm.camera == null || csm.lights.length === 0) return;
        if (this.shadowTexNodes.length === csm.lights.length) return;
        const sources = csm.lights.map(light => {
            const map = light.shadow.map;
            return map != null ? map.depthTexture : null;
        });
        if (sources.some(source => source == null || source == undefined)) return;

        this.shadowDepthTextures.length = 0;
        this.shadowTexNodes.length = 0;
        this.shadowMapSizes.length = 0;
        for (let i = 0; i < csm.lights.length; ++i) {
            const source = sources[i]!;
            const width = source.image?.width ?? csm.lights[i].shadow.mapSize.x;
            const height = source.image?.height ?? csm.lights[i].shadow.mapSize.y;
            const copy = new DepthTexture(width, height, source.type);
            copy.format = source.format;
            copy.type = source.type;
            copy.compareFunction = null;
            copy.minFilter = NearestFilter;
            copy.magFilter = NearestFilter;
            copy.name = `VfogShadowDepth${i}`;
            this.shadowDepthTextures.push(copy);
            this.shadowTexNodes.push(texture(copy));
            this.shadowMapSizes.push({ x: width, y: height });
        }
        const u = this.uniforms;
        this.shadowSampler = createManualFogShadowSampler({
            cascades: csm.lights.length,
            bands: u.cascadeBands,
            matrices: u.cascadeMatrices,
            depthTextures: this.shadowTexNodes,
            mapSizes: this.shadowMapSizes
        });
        // The kernel captured the previous (null) sampler, so rebuild it once.
        this.scatteringKernel = null;
    }

    /** HeightFogTsl reads this to compute `ExcludeDistance` (HeightFogCommon.ush:435-451). */
    get maxDistanceUniform(): Node<"float"> {
        return this.uniforms.maxDistance;
    }

    /** Latest CPU grid mapping (debug/statistics hook). */
    get gridMapping(): GridMapping | null {
        return this.mapping;
    }

    /** Statistics hook: dispatch counts and allocated capacity. */
    get stats(): Record<string, number> {
        const m = this.mapping;
        if (m == null) return { viewX: 0, viewY: 0, viewZ: 0 };
        return {
            viewX: m.viewGrid.x,
            viewY: m.viewGrid.y,
            viewZ: m.viewGrid.z,
            resourceX: m.resourceGrid.x,
            resourceY: m.resourceGrid.y,
            resourceZ: m.resourceGrid.z,
            groupsX: m.groups.x,
            groupsY: m.groups.y,
            groupsZ: m.groups.z
        };
    }

    /**
     * Insert into a consumer's input chain. The node's `setup()` passes the
     * colour through while `updateBefore` runs the three kernels before the
     * consumer pass is drawn (same pattern as CloudRenderNode / localExposure).
     */
    passThrough(colorNode: Node<"vec4">): this {
        this._colorNode = colorNode;
        return this;
    }

    override setup(): Node<"vec4"> {
        return this._colorNode ?? vec4(0, 0, 0, 1);
    }

    /**
     * Per-frame entry, part 1: compute CPU grid parameters and write the
     * grid-related uniforms. Non-grid uniforms (camera, fog, sun, sky) are
     * written by the wiring side directly through {@link uniforms}.
     */
    prepare(state: VolumetricFogGridState): void {
        const u = this.uniforms;
        const cfg = this.config;

        // UE VolumetricFog.cpp:1364-1369 / RenderUtils.h:721-739.
        const zParams = getVolumetricFogGridZParams(
            state.startDistance,
            state.nearPlane,
            state.farPlane,
            cfg.gridSizeZ,
            cfg.depthDistributionScale
        );
        u.gridZParams.value.set(zParams.b, zParams.o, zParams.s);
        u.nearPlane.value = state.nearPlane;
        u.farPlane.value = state.farPlane;
        u.maxDistance.value = state.maxDistance;
        u.startDistance.value = state.startDistance;

        const mapping = buildGridMapping(
            state.viewRectSize,
            state.displaySize,
            cfg.gridPixelSize,
            cfg.gridSizeZ,
            cfg.maxVolumeDimension
        );
        this.mapping = mapping;
        const g = mapping.resourceGrid;
        const effPS = mapping.resourceGrid.pixelSize;
        u.viewGridSize.value.set(mapping.viewGrid.x, mapping.viewGrid.y, mapping.viewGrid.z);
        u.resourceGridSize.value.set(g.x, g.y, g.z);
        u.svPosToVolumeUV.value.set(mapping.svPosToVolumeUV.x, mapping.svPosToVolumeUV.y);
        u.screenToResourceUV.value.set(mapping.screenToResourceUV.x, mapping.screenToResourceUV.y);
        u.uvMax.value.set(mapping.uvMaxForSampling.x, mapping.uvMaxForSampling.y);
        // UE VolumetricFog.cpp:2034-2045 (card 01:52) — every history-space
        // quantity is expressed in the PREVIOUS view's extent. With FSR dynamic
        // resolution the scene-pass rect changes between frames, so the current
        // mapping would misplace the history on exactly those frames.
        const prevRect = state.prevViewRectSize ?? state.viewRectSize;
        const prevGrid = getFroxelGridSize(
            prevRect,
            cfg.gridPixelSize,
            cfg.gridSizeZ,
            cfg.maxVolumeDimension
        );
        // UE VolumetricFog.cpp:2173-2174 — both prev UV maxima are latched when
        // the history is WRITTEN, using that frame's view rect and resource grid
        // (read back as "prev" on the following frame). The current grid is only
        // a first-frame fallback; the wiring side passes the latched prev grid.
        const prevResGrid = state.prevResourceGridSize ?? g;
        const historyGrid = { x: prevResGrid.x, y: prevResGrid.y, z: g.z };
        const prevBlendMax = getFroxelGridPrevUVMaxForTemporalBlend(prevRect, historyGrid, effPS);
        const prevSamplingMax = getFroxelGridUVMaxForSampling(prevRect, historyGrid, effPS);
        // UE SceneRendering.cpp:1800-1812 + HeightFogCommon.ush:639 — the
        // history lookup scale is the PREVIOUS grid-to-view-rect scale over the
        // CURRENT one, times PrevViewGrid/PrevResourceGrid. Using the raw
        // previous view rect over the resource footprint instead (the old code)
        // squeezes the lookup by the froxel-grid overhang: ~half a resource
        // texel on Y, mixing neighbouring froxels into the history lerp while
        // extinction (.w) stays current.
        const prevScreenToResourceUV = getHistoryUVScale(
            prevRect,
            state.viewRectSize,
            mapping.viewGrid,
            g
        );
        u.prevViewRectSize.value.set(prevRect.x, prevRect.y);
        u.prevScreenToResourceUV.value.set(prevScreenToResourceUV.x, prevScreenToResourceUV.y);
        u.prevUVMaxForTemporalBlend.value.set(prevBlendMax.x, prevBlendMax.y);
        u.prevUVMaxForHistorySampling.value.set(prevSamplingMax.x, prevSamplingMax.y);
        // Wiring overwrites prevResourceGridSize with the previous frame's
        // grid; the current one is a safe first-frame fallback.
        u.prevResourceGridSize.value.set(g.x, g.y);
        // UE SceneRendering.cpp:1805 — FixupHistoryUV divides by
        // `ViewGridUVToPrevViewRectUV = PrevScale / CurScale` (usf:816), where
        // each scale is `ViewRect / (ViewGrid × GridPixelSize)` (:1801/:2170).
        // The old code used PrevScale alone; with FSR dynamic resolution the
        // current scale differs and the gather landed off by that ratio.
        const prevGridUVToViewRect = getViewGridUVToViewRectUV(prevRect, prevGrid, effPS);
        const gridUVToViewRect = getViewGridUVToViewRectUV(
            state.viewRectSize,
            mapping.viewGrid,
            effPS
        );
        u.historyUVToPrevViewRectUV.value.set(
            prevGridUVToViewRect.x / gridUVToViewRect.x,
            prevGridUVToViewRect.y / gridUVToViewRect.y
        );
        u.fogGridToPixelXY.value.set(effPS, effPS);
        u.viewRectSize.value.set(state.viewRectSize.x, state.viewRectSize.y);
        u.bufferSize.value.set(state.viewRectSize.x, state.viewRectSize.y);

        // UE VolumetricFog.cpp:1605-1613 / :270-281. The bench page omits the
        // flags and keeps M1's (0.5)^3 offsets; the wiring side passes true.
        const frame = state.frameNumber ?? 0;
        const jitter = state.jitter ?? false;
        const temporal = state.temporalReprojection ?? false;
        const offsets = volumetricFogFrameJitterOffsets(frame, jitter, temporal, 4);
        for (let i = 0; i < VF_FRAME_JITTER_SLOTS; ++i) {
            const v = u.frameJitterOffsets.array[i] as Vector4;
            v.set(offsets[i][0], offsets[i][1], offsets[i][2], 0);
        }
        u.stateFrameIndexMod8.value = frame % 8;
        u.historyMissSuperSampleCount.value = quantizeHistoryMissSuperSampleCount(4);
        u.historyWeight.value = state.historyWeight ?? 0; // UE cpp:327 (valid gate in kernel).
        u.temporalReprojection.value = temporal ? 1 : 0;
        u.useConservativeDepthTexture.value = state.conservativeDepth ? 1 : 0;

        this.allocateCapacity(g.x, g.y, g.z);
    }

    private allocateCapacity(width: number, height: number, depth: number): void {
        const volumes = [
            this.vBufferA,
            this.vBufferB,
            this.lightScattering,
            this.lightScatteringHistory,
            this.integrated
        ];
        for (const tex of volumes) {
            if (
                tex.image.width !== width ||
                tex.image.height !== height ||
                tex.image.depth !== depth
            ) {
                tex.dispose();
                tex.image.width = width;
                tex.image.height = height;
                tex.image.depth = depth;
                // StorageTexture resize needs a version bump or old bind groups
                // keep sampling the previous GPUTexture (postprocessing-vrm.md).
                tex.needsUpdate = true;
            }
        }
        // Conservative depth is r16float at resource grid XY (card 02 :20).
        for (const tex of [this.conservativeDepth, this.prevConservativeDepth]) {
            if (tex.image.width !== width || tex.image.height !== height) {
                tex.dispose();
                tex.image.width = width;
                tex.image.height = height;
                tex.needsUpdate = true;
            }
        }
    }

    // -----------------------------------------------------------------
    // Shared geometry helpers (VolumetricFog.usf:56-85, 1350-1377 Common.ush)
    // -----------------------------------------------------------------

    /** UE `ComputeZSliceFromDepth` (Common.ush:2427-2430). */
    private zSliceFromDepth(depth: Node): Node {
        const p = this.uniforms.gridZParams;
        return log2(depth.mul(p.x).add(p.y)).mul(p.z);
    }

    /** UE `ComputeDepthFromZSlice` (Common.ush:2437-2441). */
    private depthFromZSlice(zSlice: Node): Node {
        const p = this.uniforms.gridZParams;
        return exp2(zSlice.div(p.z)).sub(p.y).div(p.x);
    }

    /**
     * UE `ConvertToDeviceZ` (Common.ush:1354-1367), perspective branch. The
     * ortho branch is not used by the map camera; a comment marks the M2 spot.
     */
    private convertToDeviceZ(depth: Node): Node {
        const inv = this.uniforms.invDeviceZToWorldZTransform;
        return float(1).div(depth.add(inv.w).mul(inv.z)); // UE Common.ush:1365
    }

    /** UE `ConvertFromDeviceZ` (Common.ush:1373-1377). */
    private convertFromDeviceZ(deviceZ: Node): Node {
        const inv = this.uniforms.invDeviceZToWorldZTransform;
        return deviceZ
            .mul(inv.x)
            .add(inv.y)
            .add(float(1).div(deviceZ.mul(inv.z).sub(inv.w)));
    }

    /**
     * UE `ComputeCellTranslatedWorldPosition` (VolumetricFog.usf:69-79), in
     * this engine's RTE frame: NDC -> device Z -> inverse projection -> view.
     * `view` is the camera-relative (translated-world) point; the absolute
     * `ecef` is used only for CSM taps (see header).
     */
    private cellPosition(gridCoord: Node, cellOffset: Node): CellPosition {
        const u = this.uniforms;
        // UE usf:71-72 — y flip is the `float2(1,-1)` term.
        const volumeUV = vec2(gridCoord.xy).add(cellOffset.xy).div(u.viewGridSize.xy);
        const volumeNDC = volumeUV.mul(2).sub(1).mul(vec2(1, -1));
        // UE usf:74 — clamp the slice at 0 (first slice center stays >= near).
        const slice = max(vec3(gridCoord).add(cellOffset).z, float(0));
        const depth = this.depthFromZSlice(slice);
        const deviceZ = this.convertToDeviceZ(depth); // UE usf:76
        // UE usf:77 — UnjitteredClipToTranslatedWorld -> inverse projection.
        const viewH = u.inverseProjectionMatrix.mul(vec4(volumeNDC.x, volumeNDC.y, deviceZ, 1));
        const view = viewH.xyz.div(viewH.w).toVar();
        // UE translated-world frame ≙ camera-relative ECEF frame; see header.
        const ecef = u.matrixViewToECEF
            .mul(vec4(view.x, view.y, view.z, 0))
            .xyz.add(u.cameraPositionECEF)
            .toVar();
        return { view, depth, deviceZ, ecef };
    }

    /** Radial up used by the height-fog density (HeightFogTsl.ts:296). */
    private up(): Node {
        return this.uniforms.cameraPositionECEF.normalize().toVar("vfogUp");
    }

    /** Height above the fog plane at camera-relative ECEF vector `rel`
     *  (UE usf:167 translated-world point; HeightFogTsl.ts:370-374). */
    private heightAt(rel: Node, up: Node): Node {
        return dot(rel, up).add(this.uniforms.cameraHeight);
    }

    /** UE `ApplyDepthConstraintsToOffset` (VolumetricFog.usf:87-114). */
    private applyDepthConstraintsToOffset(gridCoord: Node, offset: Node): void {
        const u = this.uniforms;
        if (this.depthSource == null) return; // cvar -1 / no depth = no constraint.
        If(u.gridCenterOffsetFromDepthBuffer.greaterThanEqual(0.0), () => {
            // UE usf:96-99 — project the (jittered) cell to screen and load depth.
            const sample = this.cellPosition(gridCoord, offset);
            const clip = u.projectionMatrix.mul(vec4(sample.view, 1));
            const screen = clip.xyz.div(clip.w);
            const uv = screen.xy.mul(vec2(0.5, -0.5)).add(0.5);
            const texel = ivec2(
                int(uv.x.mul(u.bufferSize.x).floor()),
                int(uv.y.mul(u.bufferSize.y).floor())
            );
            const deviceZ = textureLoad(this.depthSource.texture, texel, 0).r;
            // Reversed depth: depth > 0 means geometry (flywave-dev iron rule 1).
            If(deviceZ.greaterThan(0.0), () => {
                const linearDepth = this.depthSource!.a.div(deviceZ.sub(this.depthSource!.b));
                const depthSlice = this.zSliceFromDepth(linearDepth).sub(
                    u.gridCenterOffsetFromDepthBuffer
                ); // UE usf:101
                const cellZ = vec3(gridCoord).add(offset).z; // UE usf:103
                const delta = depthSlice.sub(cellZ).toVar("vfogDepthToSampleGridOffset");
                If(
                    delta.lessThan(0.0).and(delta.negate().lessThan(u.gridCenterOffsetThreshold)),
                    () => {
                        offset.z.addAssign(delta); // UE usf:106-111
                    }
                );
            });
        });
    }

    /** UE `HenyeyGreensteinPhase` (ParticipatingMediaCommon.ush:91-98). */
    private phaseFunction(g: Node, cosTheta: Node): Node {
        const numer = float(1).sub(g.mul(g));
        const denom = float(1).add(g.mul(g)).add(float(2).mul(g).mul(cosTheta));
        return numer.div(
            float(4 * Math.PI)
                .mul(denom)
                .mul(pow(denom, 0.5))
        );
    }

    /**
     * UE `Rand4DPCG32` (Shaders/Private/RandomPCG.ush:80-104), verbatim. Used
     * by the sample jitter even though M1's jitter multiplier is 0.
     */
    private rand4DPCG32(p: Node): Node {
        const v = uvec4(int(p.x), int(p.y), int(p.z), int(p.w)).toVar("vfogRandV");
        v.mulAssign(uint(1664525)).addAssign(uint(1013904223)); // :86
        v.x.addAssign(v.y.mul(v.w)); // :89
        v.y.addAssign(v.z.mul(v.x)); // :90
        v.z.addAssign(v.x.mul(v.y)); // :91
        v.w.addAssign(v.y.mul(v.z)); // :92
        // UE RandomPCG.ush:95 is `Result ^= Result >> 16;` on a uint4 — HLSL
        // broadcasts the scalar shift. WGSL has no `vec4<u32> >> u32` overload,
        // so the shift operand must be a matching uvec4 (same pattern as
        // ssr.ts:183 `uvec3(...).shiftRight(uvec3(uint(16)))`).
        v.bitXorAssign(shiftRight(v, uvec4(uint(16)))); // :95
        v.x.addAssign(v.y.mul(v.w)); // :98
        v.y.addAssign(v.z.mul(v.x)); // :99
        v.z.addAssign(v.x.mul(v.y)); // :100
        v.w.addAssign(v.y.mul(v.z)); // :101
        return v;
    }

    /** UE `MakePositiveFinite` (Common.ush:2273-2276). */
    private makePositiveFinite(value: Node): Node {
        const positiveFinite = bitcast(value, "uvec4").lessThan(uint(0x7f800000)).all();
        return select(positiveFinite, value, vec4(0, 0, 0, 0));
    }

    // -----------------------------------------------------------------
    // Kernel 0 — GenerateConservativeDepthBufferCS
    //   (GenerateConservativeDepth.usf:14-55, GenerateConservativeDepthBuffer.cpp:37-61)
    // -----------------------------------------------------------------

    /**
     * One thread per resource-grid XY cell (numthreads(8,8,1)). For cells in
     * the VIEW-grid sub-rect, store the MINIMUM scene device Z over the froxel's
     * screen footprint (margin 0.5, step 1). Reversed depth: smaller device Z
     * = farther, so this is the FARTHEST geometry — the conservative choice
     * (UE `GetMinDepthFromHZB` on a FurthestHZB; card 02 :6/:15/:19-erratum).
     * Threads outside the sub-rect (and the no-depth/HZB fallback) write 0 =
     * "no geometry", matching UE's `AddClearRenderTargetPass(..., Black)`.
     *
     * UE's HZB/ScreenRect is engine-internal; this port reads the scene depth
     * texture directly with `textureLoad` over the whole froxel footprint
     * (4×4 HZB footprint semantics reduce to the same conservative min once
     * every covered pixel is sampled). Platform adaptation, step 1.
     */
    private buildConservativeDepthKernel(): Node {
        const u = this.uniforms;
        const depthSource = this.depthSource;
        return Fn(() => {
            const coord = ivec2(globalId.x, globalId.y).toVar("vfogConservativeCoord");
            const minDepth = float(1).toVar("vfogConservativeMinDepth");
            const inView = coord
                .lessThan(ivec2(int(u.viewGridSize.x), int(u.viewGridSize.y)))
                .all()
                .toVar("vfogConservativeInView");
            If(inView, () => {
                if (depthSource != null) {
                    // UE GenerateConservativeDepth.usf:34-40 — froxel clip
                    // bounds with a 0.5-froxel margin (2·PS pixels wide).
                    const ps = u.fogGridToPixelXY;
                    const pxMin = float(coord.x).sub(0.5).mul(ps.x).floor();
                    const pxMax = float(coord.x).add(1.5).mul(ps.x).ceil();
                    const pyMin = float(coord.y).sub(0.5).mul(ps.y).floor();
                    const pyMax = float(coord.y).add(1.5).mul(ps.y).ceil();
                    const maxX = u.bufferSize.x.sub(1);
                    const maxY = u.bufferSize.y.sub(1);
                    // A single linear loop avoids the nested-Loop pitfall:
                    // each Loop callback names its counter `i`, so a nested
                    // callback destructuring `j` receives undefined (TSL
                    // silently emits uint(0) / float(NaN) — see
                    // flywave-dev/references/postprocessing-vrm.md).
                    const width = max(int(pxMax.sub(pxMin)), int(1)).toVar("vfogConsWidth");
                    const height = max(int(pyMax.sub(pyMin)), int(1)).toVar("vfogConsHeight");
                    Loop(width.mul(height), ({ i }) => {
                        const row = i.div(width).toVar("vfogConsRow");
                        const col = i.sub(row.mul(width)).toVar("vfogConsCol");
                        const sx = int(clamp(float(pxMin).add(float(col)), float(0), maxX));
                        const sy = int(clamp(float(pyMin).add(float(row)), float(0), maxY));
                        const d = textureLoad(depthSource.texture, ivec2(sx, sy), 0).r;
                        minDepth.assign(min(minDepth, d));
                    });
                }
            });
            If(
                coord.lessThan(ivec2(int(u.resourceGridSize.x), int(u.resourceGridSize.y))).all(),
                () => {
                    textureStore(this.conservativeDepth, coord, select(inView, minDepth, float(0)));
                }
            );
        })().computeKernel([8, 8, 1]);
    }

    // -----------------------------------------------------------------
    // Kernel 1 — MaterialSetupCS (VolumetricFog.usf:153-299)
    // -----------------------------------------------------------------

    private buildMaterialKernel(): Node {
        const u = this.uniforms;
        return Fn(() => {
            // UE usf:157-160 — SV_DispatchThreadID.
            const gridCoord = uvec3(globalId.x, globalId.y, globalId.z).toVar("vfogGridCoord");
            // UE usf:163-165 — center of the voxel + depth-balance bias.
            const voxelOffset = vec3(0.5).toVar("vfogVoxelOffset");
            this.applyDepthConstraintsToOffset(gridCoord, voxelOffset);

            // UE usf:167 — height from the camera-relative point (see header):
            // rel = matrixViewToECEF × view (rotation only, no 6.4e6 m offset).
            const pos = this.cellPosition(gridCoord, voxelOffset);
            const rel = u.matrixViewToECEF.mul(vec4(pos.view, 0)).xyz.toVar("vfogCellRel");
            const up = this.up();
            const height = this.heightAt(rel, up).toVar("vfogHeight");

            // UE usf:169-171 — two exponential height-fog layers.
            const first = u.fogDensity0.mul(
                exp2(u.fogFalloff0.mul(height.sub(u.fogHeight0)).negate())
            );
            const second = u.fogDensity1.mul(
                exp2(u.fogFalloff1.mul(height.sub(u.fogHeight1)).negate())
            );
            const globalDensity = first.add(second).toVar("vfogGlobalDensity");

            // UE usf:173-180 — MatchHeightFogFactor and extinction/scattering.
            const albedo = u.globalAlbedo;
            const matchHeightFogFactor = float(0.5);
            globalDensity.mulAssign(matchHeightFogFactor);
            const extinction = max(globalDensity.mul(u.extinctionScale), 0).toVar();
            const scattering = albedo.mul(extinction).toVar();

            // UE usf:153-284 adds `AdditionalEmissive` from the LFV loop before
            // the VBufferB write (usf:292-294), so accumulate it here.
            const additionalEmissive = vec3(0).toVar();
            // UE usf:165-167 — `TranslatedWorldPosition` is the same camera-
            // relative cell centre the global-fog height lookup used above.
            const lfvRel = rel;

            // ---- P2: Local Fog Volume injection (UE usf:160-284) ----
            // Compile-time `USE_LOCAL_FOG_VOLUMES` permutation. The instance
            // set is the same sorted list the analytic LFV node uses. UE's
            // per-tile instance table is replaced by one full set with a
            // `count` gate: instances outside the table contribute 0, and the
            // sphere test below is UE's own "skip out of influence" test.
            if (this.config.localFogVolumes !== false) {
                // UE usf:162-167 — distances to the back/front of this froxel
                // along the view vector (camera-relative translated world).
                const backView = this.cellPosition(gridCoord, vec3(0.5, 0.5, 1.0)).view;
                const frontView = this.cellPosition(gridCoord, vec3(0.5, 0.5, 0.0)).view;
                const distBack = u.matrixViewToECEF
                    .mul(vec4(backView, 0))
                    .xyz.length()
                    .toVar();
                const distFront = u.matrixViewToECEF
                    .mul(vec4(frontView, 0))
                    .xyz.length()
                    .toVar();

                // UE usf:163 — the whole LFV block is gated by the global start
                // distance (max(10 m, per-instance) is applied per instance).
                If(distBack.greaterThan(VF_LFV_GLOBAL_START_DISTANCE), () => {
                    Loop({ start: 0, end: LOCAL_FOG_VOLUME_MAX, type: "int" }, ({ i }) => {
                        If(float(i).lessThan(u.lfvCount), () => {
                            const centerRel = u.lfvCenterRel.element(i).toVar();
                            const invTransform = u.lfvInvTransform.element(i);
                            const params = u.lfvParams.element(i).toVar();
                            const params2 = u.lfvParams2.element(i).toVar();
                            const albedoLfv = u.lfvAlbedo.element(i).toVar();
                            const emissiveLfv = u.lfvEmissive.element(i).toVar();

                            const startDist = params2.x.max(VF_LFV_GLOBAL_START_DISTANCE).toVar();
                            // UE usf:184-185 — skip froxels entirely before the
                            // instance's start distance.
                            If(distBack.greaterThanEqual(startDist), () => {
                                const soft = float(1).toVar();
                                // UE usf:189-193 — smooth the start-distance
                                // clip plane across the froxel to avoid a
                                // staircase/aliasing seam.
                                If(
                                    distFront.lessThan(startDist).and(startDist.lessThan(distBack)),
                                    () => {
                                        soft.assign(
                                            distBack
                                                .sub(startDist)
                                                .div(max(0.0001, distBack.sub(distFront)))
                                        );
                                    }
                                );

                                // UE usf:200 — unit-sphere position; the
                                // camera-relative cell position is the
                                // translated world (usf:167) and centreRel is
                                // the double-precision ECEF difference on CPU.
                                const unit = invTransform
                                    .mul(vec4(lfvRel.sub(centerRel), 0))
                                    .xyz.toVar();
                                const sphereFade = float(1)
                                    .sub(unit.length())
                                    .clamp(0, 1)
                                    .toVar();

                                // UE usf:203-205 — zero outside the unit sphere.
                                If(sphereFade.greaterThan(0), () => {
                                    // Both densities are 1/m here (the same
                                    // values the analytic LFV node uses).
                                    const heightExt = params.y.mul(
                                        exp(params.z.negate().mul(unit.z.sub(params.w)))
                                    );
                                    // usf:205 — 0.82 is UE's unexplained
                                    // correction factor; kept verbatim.
                                    const radialExt = params.x.mul(pow(sphereFade, 0.82));
                                    // UE usf:234-236 — combine the two optical
                                    // depths as opacity multiplication:
                                    // T = 1-(1-Tr)(1-Th), A=exp(-tau_h),
                                    // B=exp(-tau_r), tau=-log(A-A*B+B).
                                    const factorA = exp(heightExt.negate());
                                    const factorB = exp(radialExt.negate());
                                    const lfvExtinction = max(
                                        0,
                                        log(
                                            factorA.sub(factorA.mul(factorB)).add(factorB)
                                        ).negate()
                                    ).toVar();
                                    // UE usf:240 converts 1/m -> 1/cm with
                                    // `1/METER_TO_CENTIMETER`; this engine's
                                    // froxel extinction is already 1/m, so that
                                    // conversion is intentionally skipped. The
                                    // cvar clamp 0.01 1/cm maps to 1.0 1/m.
                                    lfvExtinction.assign(
                                        min(VF_LFV_MAX_DENSITY, lfvExtinction).mul(soft)
                                    );
                                    scattering.addAssign(lfvExtinction.mul(albedoLfv));
                                    extinction.addAssign(lfvExtinction);
                                    if (this.config.emissive) {
                                        // usf:250 — emissive follows density.
                                        additionalEmissive.addAssign(
                                            lfvExtinction.mul(emissiveLfv)
                                        );
                                    }
                                });
                            });
                        });
                    });
                });
            }

            // ---- P3: declarative fog volumes (MD_Volume mesh voxelization) ----
            // UE applies MD_Volume AFTER MaterialSetupCS with additive blending
            // (VolumetricFog.cpp:1900; VolumetricFogVoxelization.cpp:442-445,
            // BO_Add/BF_One/BF_One), i.e. it is equivalent to these += writes
            // before the VBuffer store. UE has no compute fallback on WebGPU
            // (it draws one Z slice per pass); evaluating the declared density
            // per froxel here is the documented platform adaptation.
            if (this.config.fogVolumes !== false) {
                // VolumetricFogVoxelization.usf:68-72 — FadeStart = .6 and
                // UnitScale = 1/100 (1/m -> 1/cm). This froxel is already 1/m,
                // so UnitScale is omitted (same treatment as usf:240 in P2).
                // usf:306: SvPosition.w = ComputeDepthFromZSlice(SliceIndex +
                // FrameJitterOffset0.z) — the slice START plus jitter, NOT the
                // voxel centre (pos.depth = gridCoord.z + .5 + depth-bias).
                const fadeSliceDepth = this.depthFromZSlice(
                    float(gridCoord.z).add(u.frameJitterOffsets.element(0).z)
                ).toVar("fvFadeSliceDepth");
                const sliceFadeAlpha = float(1)
                    .sub(fadeSliceDepth.div(u.maxDistance).sub(0.6).div(0.4).clamp(0, 1))
                    .toVar("fvSliceFadeAlpha");
                // UE: Scale = UnitScale * SliceFadeAlpha^3 * ShapeMask.
                const scale = sliceFadeAlpha
                    .mul(sliceFadeAlpha)
                    .mul(sliceFadeAlpha)
                    .toVar("fvScale");
                Loop({ start: 0, end: FOG_VOLUME_MAX, type: "int", name: "fvIndex" }, ({ fvIndex }) => {
                    If(float(fvIndex).lessThan(u.fvCount), () => {
                        const base = fvIndex.mul(FOG_VOLUME_STRIDE_VEC4).toVar();
                        const slot0 = u.fvPacked.element(base).toVar();
                        // (boundsRadius, minAltitude, maxAltitude, unused).
                        const params = u.fvPacked.element(base.add(4)).toVar();
                        // (extinction, invert, vertexStart, vertexCount).
                        const params2 = u.fvPacked.element(base.add(5)).toVar();
                        const half = u.fvPacked.element(base.add(6)).toVar();
                        const albedoFv = u.fvPacked.element(base.add(7)).toVar();
                        const emissiveFv = u.fvPacked.element(base.add(8)).toVar();
                        // Declared fog altitude band, already converted by the
                        // CPU to LOCAL metres around this volume's origin.
                        const band = u.fvPacked.element(base.add(9)).toVar();
                        // UE GetVolumePrimitiveSliceRange / ShouldVoxelize...:
                        // the bounding sphere is the geometry bound (a froxel
                        // outside it cannot receive density). `toCenter` is the
                        // camera-relative ECEF-direction difference in meters;
                        // never subtract absolute ECEF in f32 on the GPU.
                        const toCenter = rel.sub(slot0.xyz).toVar();
                        // One local point for every shape: the ECEF->local
                        // rotation has no translation, so local.z is the height
                        // offset from the volume origin (the polygon prism stores
                        // its altitude band in the same frame on the CPU).
                        const c0 = u.fvPacked.element(base.add(1)).xyz;
                        const c1 = u.fvPacked.element(base.add(2)).xyz;
                        const c2 = u.fvPacked.element(base.add(3)).xyz;
                        const local = c0
                            .mul(toCenter.x)
                            .add(c1.mul(toCenter.y))
                            .add(c2.mul(toCenter.z))
                            .toVar();
                        If(dot(toCenter, toCenter).lessThanEqual(params.x.mul(params.x)), () => {
                            const inside = float(0).toVar("fvInside");
                            If(slot0.w.lessThan(0.5), () => {
                                // PRIMITIVE_SPHERE_MODE (usf:149-158): the
                                // bounding sphere is the shape; passing the test
                                // above means the froxel is inside it.
                                inside.assign(1);
                            })
                                .ElseIf(slot0.w.lessThan(1.5), () => {
                                    // OBJECT_BOX_MODE (usf:162-170): WorldToLocal
                                    // then LocalObjectBoundsMin/Max rejection.
                                    const negHalf = half.xyz.negate().toVar();
                                    If(
                                        local.x
                                            .greaterThanEqual(negHalf.x)
                                            .and(local.x.lessThanEqual(half.x))
                                            .and(local.y.greaterThanEqual(negHalf.y))
                                            .and(local.y.lessThanEqual(half.y))
                                            .and(local.z.greaterThanEqual(negHalf.z))
                                            .and(local.z.lessThanEqual(half.z)),
                                        () => inside.assign(1)
                                    );
                                })
                                .Else(() => {
                                    // Polygon prism: CPU-uploaded even-odd mask,
                                    // the declarative stand-in for UE's Volume
                                    // material graph (`Extinction = density *
                                    // (1 - insideMask)`). The last vertex is a
                                    // duplicate of the first, so every edge is
                                    // `v[j] -> v[j+1]` with no wrap branch.
                                    If(
                                        local.z
                                            .greaterThanEqual(params.y)
                                            .and(local.z.lessThanEqual(params.z)),
                                        () => {
                                            const point = vec2(local.x, local.y).toVar();
                                            const start = int(params2.z);
                                            const count = int(params2.w);
                                            Loop(
                                                {
                                                    start: 0,
                                                    end: count,
                                                    type: "int",
                                                    name: "fvEdge"
                                                },
                                                ({ fvEdge }) => {
                                                    const a = u.fvVertices
                                                        .element(start.add(fvEdge))
                                                        .toVar();
                                                    const b = u.fvVertices
                                                        .element(start.add(fvEdge).add(1))
                                                        .toVar();
                                                    // Even-odd crossing. The
                                                    // y-straddle test guarantees
                                                    // b.y != a.y when it is true,
                                                    // so the divide cannot be 0.
                                                    If(
                                                        a.y
                                                            .greaterThan(point.y)
                                                            .notEqual(b.y.greaterThan(point.y))
                                                            .and(
                                                                point.x.lessThan(
                                                                    b.x.sub(a.x)
                                                                        .mul(point.y.sub(a.y))
                                                                        .div(b.y.sub(a.y))
                                                                        .add(a.x)
                                                                )
                                                            ),
                                                        () => inside.assign(float(1).sub(inside))
                                                    );
                                                }
                                            );
                                        }
                                    );
                                });
                            // "Park outside is fog": invert the material mask,
                            // still clipped by the bounding sphere above. The
                            // optional altitude band is the declarative stand-in
                            // for a height mask in UE's Volume material graph;
                            // it is intersected with the shape mask.
                            const shapeMask = select(
                                params2.y.greaterThan(0.5),
                                float(1).sub(inside),
                                inside
                            );
                            const inBand = local.z
                                .greaterThanEqual(band.x)
                                .and(local.z.lessThanEqual(band.y));
                            const mask = shapeMask
                                .mul(select(inBand, float(1), float(0)))
                                .toVar("fvMask");
                            // usf:29-32,338-358: clamp material outputs to
                            // [0,65000]; Scattering = Albedo * Extinction; all
                            // channels are scaled by SliceFadeAlpha^3 * mask.
                            // Emissive is written as Emissive * Scale, NOT
                            // multiplied by extinction (unlike the LFV path).
                            const increment = clamp(params2.x, 0, 65000)
                                .mul(mask)
                                .mul(scale)
                                .toVar("fvIncrement");
                            scattering.addAssign(increment.mul(albedoFv.xyz));
                            extinction.addAssign(increment);
                            if (this.config.emissive) {
                                additionalEmissive.addAssign(
                                    clamp(emissiveFv.xyz, 0, 65000)
                                        .mul(mask)
                                        .mul(scale)
                                );
                            }
                        });
                    });
                });
            }

            // UE usf:287-296 — resource-grid bounds guard and UAV writes.
            If(gridCoord.lessThan(u.resourceGridSize).all(), () => {
                textureStore(this.vBufferA, gridCoord, vec4(scattering, extinction));
                if (this.config.emissive) {
                    // PROJECT_EXPFOG_MATCHES_VFOG = 1 (usf:292-294).
                    const emissive = u.globalEmissive.mul(globalDensity);
                    textureStore(
                        this.vBufferB,
                        gridCoord,
                        vec4(emissive.add(additionalEmissive), 0)
                    );
                }
            });
        })().computeKernel([
            VF_INJECTION_GROUP_SIZE,
            VF_INJECTION_GROUP_SIZE,
            VF_INJECTION_GROUP_SIZE
        ]);
    }

    // -----------------------------------------------------------------
    // Temporal helpers (VolumetricFog.usf:777-842, HeightFogCommon.ush:638-648)
    // -----------------------------------------------------------------

    /**
     * UE `ComputeHistoryVolumeUVFromNDC` (HeightFogCommon.ush:638-648) applied
     * to an RTE view point. The CPU folds the previous unjittered VP, the
     * inverse previous view rotation and the current view rotation into
     * `prevReprojectionMatrix`; the ECEF camera delta lives in the offset so
     * no 6.4e6 m subtraction happens in f32 on the GPU (plan adaptation ②).
     * `clip.w` is the previous frame's view depth, which feeds the same
     * normalized Z-slice formula as UE (`NDCPosition.w`).
     */
    private historyUVFromView(view: Node): Node {
        const u = this.uniforms;
        const clip = u.prevReprojectionMatrix
            .mul(vec4(view, 1))
            .add(u.prevReprojectionOffset)
            .toVar("vfogPrevClip");
        const ndcXY = clip.xy.div(clip.w);
        const zSlice = log2(clip.w.mul(u.gridZParams.x).add(u.gridZParams.y))
            .mul(u.gridZParams.z)
            .div(u.viewGridSize.z);
        // UE HeightFogCommon.ush:639 — ViewGridUVToPrevViewRectUV ×
        // PrevViewGridRectUVToResourceUV, evaluated on the PREVIOUS view rect
        // (prevScreenToResourceUV; UE cpp:2034-2045). This is the NDC clamp,
        // so it uses PrevUVMaxForTemporalBlend (NOT the sampling clamp); the
        // actual history fetch clamps again with VolumetricFogPrevUVMax below.
        const uv = vec3(
            ndcXY.mul(vec2(0.5, -0.5)).add(0.5).mul(u.prevScreenToResourceUV),
            zSlice
        );
        return min(uv, vec3(u.prevUVMaxForTemporalBlend, float(1))).toVar();
    }

    /**
     * UE `FixupHistoryUV` (VolumetricFog.usf:805-855), verbatim branch order.
     * WGSL has no 2D `Gather` on a storage texture, so the 2×2 quad is four
     * `textureLoad`s (platform adaptation). UE's gather pattern is `wz / xy`
     * (w=top-left, z=top-right, x=bottom-left, y=bottom-right, usf:827-829);
     * the ordering only selects WHICH valid tap to use, so validity semantics
     * are unchanged.
     *
     * Gather origin (usf:807-811): ScreenCoord = floor(UV*Size - 0.5),
     * GatherUV = (ScreenCoord + 1)/Size. A Gather at that UV returns the 2×2
     * quad with TOP-LEFT texel floor(GatherUV*Size - 0.5) = ScreenCoord, so
     * the four loads must start at floor(PrevGatherUV*Size - 0.5); using
     * floor(PrevGatherUV*Size) starts one texel too far right/down.
     *
     * `valid` is a float var: 1 = history usable, 0 = no valid sample.
     */
    private fixupHistoryUV(historyUV: Node, prevCellNDCZ: Node, valid: Node): Node {
        const u = this.uniforms;
        const size = u.prevResourceGridSize;
        const fullResUV = historyUV.xy.mul(size).toVar("vfogFixupFullResUV");
        const screenCoord = fullResUV.sub(0.5).floor().toVar("vfogFixupScreenCoord");
        const fullResOffset = fullResUV.sub(screenCoord).toVar("vfogFixupFullResOffset");
        const gatherUV = screenCoord.add(1).div(size).toVar("vfogFixupGatherUV");
        // UE usf:816 — the conservative-depth gather clamps with
        // VolumetricFogPrevUVMax (safety-banded), not the temporal-blend max.
        const prevGatherUV = min(
            gatherUV.div(u.historyUVToPrevViewRectUV),
            u.prevUVMaxForHistorySampling
        ).toVar("vfogFixupPrevGatherUV");

        // UE usf:811/817 — GatherUV = (ScreenCoord+1)/Size and Gather returns
        // the 2×2 quad starting at floor(GatherUV*Size - 0.5) = ScreenCoord.
        const texel = prevGatherUV.mul(size).sub(0.5).floor().toVar("vfogFixupTexel");
        const tx = int(texel.x);
        const ty = int(texel.y);
        const dw = textureLoad(this.prevConservativeDepth, ivec2(tx, ty), 0).r;
        const dz = textureLoad(this.prevConservativeDepth, ivec2(tx.add(1), ty), 0).r;
        const dx = textureLoad(this.prevConservativeDepth, ivec2(tx, ty.add(1)), 0).r;
        const dy = textureLoad(this.prevConservativeDepth, ivec2(tx.add(1), ty.add(1)), 0).r;
        // Reversed depth: smaller device Z = farther. Valid when the previous
        // frame's farthest geometry was BEHIND this cell (card 02 :28).
        const validSamples = vec4(dx, dy, dz, dw).lessThan(prevCellNDCZ).toVar("vfogFixupValid");
        const xy = historyUV.xy.toVar("vfogFixupXY");

        valid.assign(1);
        If(validSamples.all(), () => {})
            .ElseIf(validSamples.wz.all(), () => {
                xy.assign(screenCoord.add(vec2(fullResOffset.x, 0.5)).div(size));
            })
            .ElseIf(validSamples.xy.all(), () => {
                xy.assign(screenCoord.add(vec2(fullResOffset.x, 1.5)).div(size));
            })
            .ElseIf(validSamples.wx.all(), () => {
                xy.assign(screenCoord.add(vec2(0.5, fullResOffset.y)).div(size));
            })
            .ElseIf(validSamples.zy.all(), () => {
                xy.assign(screenCoord.add(vec2(1.5, fullResOffset.y)).div(size));
            })
            .ElseIf(validSamples.x, () => {
                xy.assign(screenCoord.add(vec2(0.5, 1.5)).div(size));
            })
            .ElseIf(validSamples.y, () => {
                xy.assign(screenCoord.add(vec2(1.5, 1.5)).div(size));
            })
            .ElseIf(validSamples.w, () => {
                xy.assign(screenCoord.add(vec2(0.5, 0.5)).div(size));
            })
            .ElseIf(validSamples.z, () => {
                xy.assign(screenCoord.add(vec2(1.5, 0.5)).div(size));
            })
            .Else(() => {
                valid.assign(0);
            });
        return vec3(xy, historyUV.z);
    }

    // -----------------------------------------------------------------
    // Kernel 2 — LightScatteringCS (VolumetricFog.usf:844-1201), M2a path
    // -----------------------------------------------------------------

    private buildLightScatteringKernel(): Node {
        const u = this.uniforms;
        const shadowSampler = this.shadowSampler;
        return Fn(() => {
            const gridCoord = uvec3(globalId.x, globalId.y, globalId.z).toVar("vfogGridCoord");
            // UE usf:852-853 / 917 — zero init, NumSuperSamples starts at 1.
            const lightScattering = vec3(0).toVar("vfogLightScattering");
            const numSuperSamples = float(1).toVar("vfogNumSuperSamples");
            // UE usf:856 — history UV of the unbiased cell centre.
            const historyUV = vec3(0).toVar();
            // UE usf:857 — bHasValidHistory, 1 = true.
            const hasValidHistory = float(1).toVar("vfogHasValidHistory");
            If(u.temporalReprojection.greaterThan(0.5), () => {
                historyUV.assign(
                    this.historyUVFromView(this.cellPosition(gridCoord, vec3(0.5)).view)
                );
            });

            // UE usf:861-892 — conservative-depth cull and history-UV fixup.
            If(u.useConservativeDepthTexture.greaterThan(0.5), () => {
                // Half voxel towards the camera (bilinear footprint support).
                const farPos = this.cellPosition(gridCoord, vec3(0.5, 0.5, -0.5));
                // Conservative depth is stored at RESOURCE grid XY but only the
                // VIEW grid sub-rect is written (card 02 :27).
                const depthCoord = ivec2(
                    int(min(gridCoord.x, u.viewGridSize.x.sub(1))),
                    int(min(gridCoord.y, u.viewGridSize.y.sub(1)))
                );
                const sceneDepth = textureLoad(this.conservativeDepth, depthCoord, 0).r;
                // Reversed depth: strictly greater = even the farthest geometry
                // in the footprint is in front of this cell (card 02 :27/:30).
                If(sceneDepth.greaterThan(farPos.deviceZ), () => {
                    If(gridCoord.lessThan(u.resourceGridSize).all(), () => {
                        textureStore(this.lightScattering, gridCoord, vec4(0));
                    });
                    Return();
                });
                If(u.temporalReprojection.greaterThan(0.5), () => {
                    // UE usf:884-891 — prev cell NDC Z from the same biased pos.
                    const prevClip = u.prevReprojectionMatrix
                        .mul(vec4(farPos.view, 1))
                        .add(u.prevReprojectionOffset)
                        .toVar("vfogPrevCellClip");
                    const prevCellNDCZ = prevClip.z.div(prevClip.w);
                    historyUV.assign(this.fixupHistoryUV(historyUV, prevCellNDCZ, hasValidHistory));
                });
            });

            // UE usf:894-921 — bounds, history alpha, super-sample decision.
            const historyAlpha = float(0).toVar("vfogHistoryAlpha");
            If(u.temporalReprojection.greaterThan(0.5), () => {
                historyAlpha.assign(u.historyWeight);
                If(
                    historyUV
                        .lessThan(0)
                        .any()
                        .or(
                            historyUV
                                .greaterThanEqual(vec3(u.prevUVMaxForTemporalBlend, float(1)))
                                .any()
                        )
                        .or(hasValidHistory.lessThan(0.5)),
                    () => {
                        historyAlpha.assign(0);
                    }
                );
                // UE usf:920-921 — supersample off-frustum / history-miss cells
                // only; extra dispatch threads (outside the view grid) never do.
                numSuperSamples.assign(
                    int(
                        select(
                            historyAlpha
                                .lessThan(0.001)
                                .and(gridCoord.lessThan(u.viewGridSize).all()),
                            u.historyMissSuperSampleCount,
                            float(1)
                        )
                    )
                );
            });

            // UE usf:917-930 — super-sample loop (position + lighting).
            Loop(int(numSuperSamples), ({ i }) => {
                const randBits = this.rand4DPCG32(
                    ivec4(
                        int(gridCoord.x),
                        int(gridCoord.y),
                        int(gridCoord.z),
                        int(u.stateFrameIndexMod8.add(float(i).mul(8)))
                    )
                );
                const rand3D = vec3(float(randBits.x), float(randBits.y), float(randBits.z))
                    .div(float(0xffffffff))
                    .mul(2)
                    .sub(1);
                const jitter = u.frameJitterOffsets.element(i).xyz;
                const cellOffset = jitter
                    .add(u.lightScatteringSampleJitterMultiplier.mul(rand3D))
                    .toVar("vfogCellOffset");
                // UE usf:924 / :165 — depth constraint.
                this.applyDepthConstraintsToOffset(gridCoord, cellOffset);

                // UE usf:926-930 — camera-relative position and camera vector.
                // Translated world ≙ RTE view space: rel = rotation × view,
                // never the difference of two 6.4e6 m ECEF positions.
                const pos = this.cellPosition(gridCoord, cellOffset);
                const rel = u.matrixViewToECEF.mul(vec4(pos.view, 0)).xyz.toVar("vfogCellRel");
                const cameraVector = rel.normalize().toVar("vfogCameraVector");
                const cameraVectorLength = pos.view.length().toVar("vfogCameraVectorLength");

                // UE usf:938-941 — directional light (no mobile path in this engine).
                // UE treats this as a per-view constant; in production the shared
                // analytic sun function evaluates it at the camera (with the
                // altitude correction), once per froxel outside the supersample
                // loop. The standalone bench has no atmosphere context, so it
                // keeps the uniform fallback it feeds itself.
                const sunColor = (
                    this.skyLuminance != null ? getFogSunIlluminance() : u.sunIlluminance
                ).toVar();
                // UE usf:946-976 / M2b — shadow factor. VSM / raytraced /
                // cloud-shadow branches stay skipped (00 card E). A single
                // CSM tap is the only shadow; no CSM => 1 (UE usf:946).
                const shadowFactor = float(1).toVar("vfogShadowFactor");
                if (shadowSampler != null) {
                    // Unit-space tap, identical to HeightFogTsl's analytic
                    // shadow path: same matrices/bands, RTE translation and
                    // folded normalBias. The comparison is manual here because
                    // a comparison sampler cannot be bound in compute.
                    const tapUnit = pos.ecef.mul(u.worldToUnit);
                    const tapViewDepthUnit = cameraVectorLength.mul(u.worldToUnit);
                    shadowFactor.assign(shadowSampler(tapUnit, tapViewDepthUnit));
                    // No casters => every cascade empty => do not carve.
                    if (this.csm != null && this.csm.hasCastersNode != null) {
                        shadowFactor.assign(
                            select(this.csm.hasCastersNode.greaterThan(0), shadowFactor, float(1))
                        );
                    }
                }
                // UE usf:982-986 — UseHeightFogColors.x == 0 in this engine.
                const phase = this.phaseFunction(
                    u.phaseG,
                    dot(u.sunDirection, cameraVector.negate())
                );
                lightScattering.addAssign(sunColor.mul(shadowFactor).mul(phase)); // UE usf:988

                // UE usf:991-1051 — sky light, no Lumen/VLM/volumetric lightmap.
                // Both UE paths carry the `dir * -g` legacy quirk
                // (VolumetricFog.usf:1059, LocalFogVolumeCommon.ush:312), but this
                // port has no SH: the analytic fog deliberately samples the LUT
                // along the (horizon-mirrored) view ray instead — see the note at
                // LocalFogVolumesTsl.ts:210-215. The froxel passes the SAME
                // camera->voxel direction so both sides look at one hemisphere
                // and the 60 m hand-off is seamless. Null keeps the M3 SH fallback.
                if (this.skyLuminance != null) {
                    const skyDiffuse = this.skyLuminance(cameraVector).toVar("vfogSkyLuminance");
                    // UE usf:1039 — ComputeSkyVisibility == 1 (no DFAO / VLM).
                    lightScattering.addAssign(
                        u.skyLight
                            .mul(skyDiffuse)
                            .mul(u.skyVolumetricIntensity)
                            .mul(u.skyVisibility)
                    );
                } else {
                    const shView = cameraVector.mul(u.phaseG.negate());
                    // Real spherical harmonics up to band 2 in the local ENU
                    // frame (the M3 fallback: 9 rows x RGB).
                    const d = vec3(
                        u.skyShEast.dot(shView),
                        u.skyShNorth.dot(shView),
                        u.skyShUp.dot(shView)
                    ).toVar("vfogSkyShDir");
                    const basis = [
                        float(1.0),
                        d.x,
                        d.y,
                        d.z,
                        d.x.mul(d.y),
                        d.y.mul(d.z),
                        d.z.mul(d.x),
                        d.x.mul(d.x).sub(d.y.mul(d.y)),
                        d.z.mul(d.z).mul(3.0).sub(1.0)
                    ];
                    const skySum = vec3(0).toVar("vfogSkyShSum");
                    for (let r = 0; r < VF_SKY_SH_ROWS; ++r) {
                        skySum.addAssign(u.skySh.element(r).xyz.mul(basis[r]));
                    }
                    const skyDiffuse = max(skySum, vec3(0)); // UE :110-121 max(0,·)
                    lightScattering.addAssign(
                        u.skyLight
                            .mul(skyDiffuse)
                            .mul(u.skyVolumetricIntensity)
                            .mul(u.skyVisibility)
                    );
                }

                // UE usf:1054-1145 — local lights: SKIPPED (no light grid).
            });
            // UE usf:1174 — fold all super samples outside the loop.
            lightScattering.divAssign(numSuperSamples);

            // UE usf:1161-1169 — material merge. PreExposure = 1.
            const gridUV = vec3(gridCoord).add(0.5).div(u.resourceGridSize);
            const material = texture3D(this.vBufferA, gridUV).level(0).toVar();
            let emissive = vec3(0);
            if (this.config.emissive) {
                emissive = texture3D(this.vBufferB, gridUV).level(0).xyz;
            }
            const preExposed = vec4(
                lightScattering.mul(material.xyz).add(emissive),
                material.w
            ).toVar("vfogPreExposed");

            // UE usf:1202-1204 — history blend. PreExposure=1 makes the history
            // rgb rescale (InvPreExposure × PreExposure) the identity. UE lerps
            // the WHOLE float4, including extinction (.w); the old rgb-only mix
            // (card 04 :29) froze .w to the current frame and only happened to
            // match UE on the spatially-uniform-fog bench.
            If(u.temporalReprojection.greaterThan(0.5).and(historyAlpha.greaterThan(0.001)), () => {
                // UE usf:1202 — sample clamp is VolumetricFogPrevUVMax, i.e. the
                // sampling max with the (PS/2 + 1) safety band, not blend max.
                const clampedHistoryUV = min(historyUV, vec3(u.prevUVMaxForHistorySampling, 1));
                const history = texture3D(this.lightScatteringHistory, clampedHistoryUV)
                    .level(0)
                    .toVar("vfogHistory");
                preExposed.assign(mix(preExposed, history, historyAlpha));
            });

            // UE usf:1195-1199 — resource-bounds guard + MakePositiveFinite.
            If(gridCoord.lessThan(u.resourceGridSize).all(), () => {
                textureStore(this.lightScattering, gridCoord, this.makePositiveFinite(preExposed));
            });
        })().computeKernel([
            VF_INJECTION_GROUP_SIZE,
            VF_INJECTION_GROUP_SIZE,
            VF_INJECTION_GROUP_SIZE
        ]);
    }

    // -----------------------------------------------------------------
    // Kernel 3 — FinalIntegrationCS (VolumetricFog.usf:1203-1250)
    // -----------------------------------------------------------------

    private buildIntegrationKernel(): Node {
        const u = this.uniforms;
        const gridSizeZ = this.config.gridSizeZ;
        return Fn(() => {
            // UE usf:1215 — one thread per column (xy only).
            const gridCoord = uvec3(globalId.x, globalId.y, uint(0)).toVar("vfogGridCoord");
            const accumulatedLighting = vec3(0).toVar("vfogAccumLighting");
            const accumulatedTransmittance = float(1).toVar("vfogAccumTransmittance");
            // UE usf:1219 — translated-world slice positions live in RTE view
            // space (see header); ECEF translation would quantize mm steps.
            let previous = this.cellPosition(gridCoord, vec3(0.5, 0.5, 0)).view;
            const accumulatedDepth = float(0).toVar("vfogAccumDepth");

            // UE usf:1221 — LayerIndex < ViewGridSizeInt.z (structural size).
            for (let layerIndex = 0; layerIndex < gridSizeZ; ++layerIndex) {
                const layerCoord = uvec3(gridCoord.x, gridCoord.y, uint(layerIndex)).toVar();
                const layerUV = vec3(layerCoord).add(0.5).div(u.resourceGridSize);
                const preExposed = texture3D(this.lightScattering, layerUV).level(0);

                // UE usf:1226-1228 — step = |layer view - previous| in meters
                // (UE uses cm), in RTE view space, not absolute ECEF.
                const layerPos = this.cellPosition(layerCoord, vec3(0.5)).view;
                const stepLength = layerPos.sub(previous).length().toVar();
                previous = layerPos;

                // UE usf:1230 — Beer-Lambert.
                const transmittance = exp(preExposed.w.mul(stepLength).negate()).toVar();
                // UE usf:1232-1235 — near fade-in.
                accumulatedDepth.addAssign(stepLength);
                const fadeIn = clamp(
                    accumulatedDepth.mul(u.nearFadeInDistanceInv),
                    0.0,
                    1.0
                ).toVar();

                // UE usf:1238-1244 — ENERGY_CONSERVING_INTEGRATION = 1:
                //   rgb - rgb * T over max(extinction, .00001).
                const scatteringOverSlice = fadeIn
                    .mul(
                        preExposed.rgb
                            .sub(preExposed.rgb.mul(transmittance))
                            .div(max(preExposed.w, float(0.00001)))
                    )
                    .toVar();
                accumulatedLighting.addAssign(scatteringOverSlice.mul(accumulatedTransmittance));

                // UE usf:1246-1248 — transmittance fold and UAV write.
                accumulatedTransmittance.mulAssign(mix(float(1), transmittance, fadeIn));
                textureStore(
                    this.integrated,
                    layerCoord,
                    vec4(accumulatedLighting, accumulatedTransmittance)
                );
            }
        })().computeKernel([VF_INTEGRATION_GROUP_SIZE, VF_INTEGRATION_GROUP_SIZE, 1]);
    }

    // -----------------------------------------------------------------
    // Per-frame dispatch
    // -----------------------------------------------------------------

    /**
     * Per-frame entry, part 2: four independent compute encoders in UE order
     * (conservative depth → MaterialSetup → LightScattering → Integration),
     * then the frame-end copies into the history slots. `renderer.compute`
     * submits immediately on its own encoder; the WebGPU queue preserves the
     * submission order of the copies that follow.
     */
    dispatch(renderer: Renderer): void {
        if (this.mapping == null) {
            throw new Error("VolumetricFogNode.prepare() must run before dispatch()");
        }
        // The shadow pass has already run before this node's updateBefore, so
        // the source depth texels are this frame's. Cascade lights appear after
        // the first shadow pass, hence the lazy setup here.
        this.ensureShadowSetup();
        if (this.conservativeDepthKernel == null) {
            this.conservativeDepthKernel = this.buildConservativeDepthKernel();
        }
        if (this.materialKernel == null) this.materialKernel = this.buildMaterialKernel();
        if (this.scatteringKernel == null) {
            this.scatteringKernel = this.buildLightScatteringKernel();
        }
        if (this.integrationKernel == null) {
            this.integrationKernel = this.buildIntegrationKernel();
        }
        const groups = this.mapping.groups;
        const g = this.mapping.resourceGrid;
        void renderer.compute(this.conservativeDepthKernel, [
            Math.ceil(g.x / 8),
            Math.ceil(g.y / 8),
            1
        ]);
        void renderer.compute(this.materialKernel, [groups.x, groups.y, groups.z]);

        // M2b: copy each cascade's shadow depth into its non-compare twin. The
        // WebGPU backend's copyTextureToTexture issues a raw
        // copyTextureToTexture; depth32float->depth32float (or whatever format
        // the source uses) is legal because GPU format is matched in
        // ensureShadowSetup(). No region argument: a full 2D subresource copy.
        if (this.csm != null && this.shadowDepthTextures.length === this.csm.lights.length) {
            for (let i = 0; i < this.csm.lights.length; ++i) {
                const map = this.csm.lights[i].shadow.map;
                if (map != null) {
                    renderer.copyTextureToTexture(map.depthTexture, this.shadowDepthTextures[i]);
                }
            }
        }

        void renderer.compute(this.scatteringKernel, [groups.x, groups.y, groups.z]);
        void renderer.compute(this.integrationKernel, [groups.x, groups.y, 1]);

        // Frame-end history copies. Box3 is REQUIRED for a 3D copy: with a null
        // region three's WebGPUBackend defaults srcDepth to 1 (Renderer.js
        // :3542-3560 / WebGPUBackend.js :3027-3102).
        this.copyRegion.min.set(0, 0, 0);
        this.copyRegion.max.set(g.x, g.y, g.z);
        this.copyOrigin.set(0, 0, 0);
        renderer.copyTextureToTexture(
            this.lightScattering,
            this.lightScatteringHistory,
            this.copyRegion,
            this.copyOrigin,
            0,
            0
        );
        renderer.copyTextureToTexture(this.conservativeDepth, this.prevConservativeDepth);
    }

    /** three's graph hook — runs the kernels before the consumer pass draws. */
    updateBefore({ renderer }: { renderer: Renderer }): void {
        if (renderer == null) return;
        this.dispatch(renderer);
    }

    // -----------------------------------------------------------------
    // Consumer — HeightFogCommon.ush:592-607, 463-530, 544-584
    // -----------------------------------------------------------------

    /**
     * `ComputeVolumeUVFromNDC` + `SampleVolumetricFogFiltered` (quality 0
     * trilinear) + pre-exposure and start-distance hard cut. Explicit LOD 0
     * UV sampling (never textureLoad) for the 3D texture in the fragment chain.
     */
    lookup(screenUV: Node<"vec2">, linearViewDepth: Node<"float">): Node<"vec4"> {
        const u = this.uniforms;
        // UE HeightFogCommon.ush:592-595 / :605 — normalized slice from depth.
        const zSlice = log2(linearViewDepth.mul(u.gridZParams.x).add(u.gridZParams.y))
            .mul(u.gridZParams.z)
            .div(u.viewGridSize.z);
        // UE :602-606 — NDC->VolumeUV with the y flip, then resource scale and
        // UVMax clamp. `screenUV` is top-left in this engine (QuadMesh.uv()),
        // which already equals NDC*float2(.5,-.5)+.5.
        const volumeUV = vec3(screenUV.mul(u.screenToResourceUV), zSlice);
        const clampedUV = min(volumeUV, vec3(u.uvMax, float(1))).toVar("vfogVolumeUV");

        // UE :463-466 — SampleVolumetricFog: hardware filtering at explicit
        // LOD 0 (never textureLoad in the fragment chain). PreExposure = 1.
        const sampleVolume = (uv: Node<"vec3">): Node<"vec4"> =>
            texture3D(this.integrated, uv).level(0);
        let lookup: Node<"vec4"> = sampleVolume(clampedUV).toVar("vfogLookup");
        if (this.config.filteringQuality >= 1) {
            // UE :473-488 (5.9 HeightFogCommon.ush cross-checked verbatim) —
            // cubic weights and the two weighted sample positions. GridSize is
            // the RESOURCE grid (VolumetricFog.cpp:1584-1585), so PixelPos is
            // the resource texel coordinate of the clamped lookup.
            const invGrid = vec3(1.0).div(u.resourceGridSize.toFloat());
            const pixelPos = clampedUV.mul(u.resourceGridSize.toFloat()).add(0.5);
            const pixelPosFloor = floor(pixelPos).toVar("vfogCubicFloor");
            const g = fract(pixelPos).toVar("vfogCubicG");
            const omg = float(1.0).sub(g);
            const w0 = omg.mul(omg).mul(omg).mul(1.0 / 6.0);
            const w1 = g.mul(g).mul(float(2.0).sub(g)).mul(0.5).negate().add(2.0 / 3.0);
            const w2 = omg.mul(omg).mul(float(2.0).sub(omg)).mul(0.5).negate().add(2.0 / 3.0);
            const w3 = g.mul(g).mul(g).mul(1.0 / 6.0);
            const g0 = w0.add(w1).toVar("vfogCubicG0");
            const g1 = w2.add(w3).toVar("vfogCubicG1");
            const h0 = vec3(
                invGrid.xy.mul(w1.xy.div(g0.xy).sub(1.5).add(pixelPosFloor.xy)),
                clampedUV.z // UE :488 — h0.z = VolumeUV.z
            ).toVar("vfogCubicH0");
            const h1 = vec3(
                min(
                    invGrid.xy.mul(w3.xy.div(g1.xy).add(0.5).add(pixelPosFloor.xy)),
                    u.uvMax // UE :487 — h1.xy = min(h1.xy, VolumetricFogUVMax)
                ),
                invGrid.z.mul(w3.z.div(g1.z).add(0.5).add(pixelPosFloor.z))
            ).toVar("vfogCubicH1");

            // UE :497-505 — Bicubic: x-weighted pairs, then y.
            const row0 = mix(
                sampleVolume(vec3(h1.x, h0.y, h0.z)),
                sampleVolume(h0),
                g0.x
            );
            const row1 = mix(
                sampleVolume(vec3(h1.x, h1.y, h0.z)),
                sampleVolume(vec3(h0.x, h1.y, h0.z)),
                g0.x
            );
            lookup = mix(row1, row0, g0.y).toVar("vfogLookupBicubic");
            if (this.config.filteringQuality >= 2) {
                // UE :491-495 — Tricubic: the same pairs on the h1.z slab,
                // then the z lerp (tex000 / tex001 in the source).
                const far0 = mix(
                    sampleVolume(vec3(h1.x, h0.y, h1.z)),
                    sampleVolume(vec3(h0.x, h0.y, h1.z)),
                    g0.x
                );
                const far1 = mix(sampleVolume(vec3(h1.x, h1.y, h1.z)), sampleVolume(h1), g0.x);
                lookup = mix(mix(far1, far0, g0.y), lookup, g0.z).toVar("vfogLookupTricubic");
            }
        }

        // UE :564-565 — IntegratedLightScattering is pre-exposed; remove it
        // here (OneOverPreExposure = 1 in this engine).
        lookup = vec4(lookup.rgb, lookup.a).toVar("vfogLookupPreExposed");

        // UE :568-570 — hard cut before the fog start distance. The literal
        // 1e8 slope is kept; FinalIntegration already has the soft fade.
        const cut = clamp(linearViewDepth.sub(u.startDistance).mul(100000000.0), 0.0, 1.0);
        return mix(vec4(0, 0, 0, 1), lookup, cut).toVar("vfogCombinedLookup");
    }


    dispose(): void {
        this.vBufferA.dispose();
        this.vBufferB.dispose();
        this.lightScattering.dispose();
        this.lightScatteringHistory.dispose();
        this.integrated.dispose();
        this.conservativeDepth.dispose();
        this.prevConservativeDepth.dispose();
        if (this.conservativeDepthKernel != null) this.conservativeDepthKernel.dispose();
        if (this.materialKernel != null) this.materialKernel.dispose();
        if (this.scatteringKernel != null) this.scatteringKernel.dispose();
        if (this.integrationKernel != null) this.integrationKernel.dispose();
    }
}

/**
 * UE `HeightFogCommon.ush:581` + `HeightFogPixelShader.usf:190/211`, with the
 * volumetric lookup in FRONT of the analytic layer A (`LocalFogVolumeCommon.ush`
 * LFV + height fog already composited into A by the two preceding passes):
 *
 *   Final.rgb = Lookup.rgb + A.rgb * Lookup.a   (Lookup.a = accumulated
 *   transmittance), Final.a = A.a.
 *
 * This node also owns the froxel `updateBefore` dispatch after the chain was
 * reordered to put the volumetric layer last (UE `RenderFog` placement).
 */
export class VolumetricFogCompositeNode extends TempNode {
    static override get type(): string {
        return "VolumetricFogCompositeNode";
    }

    private readonly fog: VolumetricFogNode;
    private readonly colorNode: Node<"vec4">;
    private readonly depthNode: TextureNode;
    private readonly webglDepthRead: boolean;

    constructor(
        fog: VolumetricFogNode,
        colorNode: Node<"vec4">,
        depthNode: TextureNode,
        webglDepthRead: boolean
    ) {
        super("vec4");
        this.updateBeforeType = NodeUpdateType.FRAME;
        this.fog = fog;
        this.colorNode = colorNode;
        this.depthNode = depthNode;
        this.webglDepthRead = webglDepthRead;
    }

    override setup(): Node<"vec4"> {
        return Fn(() => {
            const depth = scenePassLoad(this.depthNode, this.webglDepthRead).r.toConst();
            // Froxel's own inverse device-Z transform (the same one prepare()
            // fed from the camera projection) avoids re-declaring cameraNear /
            // cameraFar in this Fn, which three warns about when height fog's
            // depthToViewZ already declared them in the same shader.
            const inv = this.fog.uniforms.invDeviceZToWorldZTransform;
            const linearViewDepth = depth
                .mul(inv.x)
                .add(inv.y)
                .add(float(1).div(depth.mul(inv.z).sub(inv.w)))
                .toVar("vfogCompositeDepth");
            const lookup = this.fog
                .lookup(viewportUV, linearViewDepth)
                .toVar("vfogCompositeLookup");
            return vec4(
                lookup.rgb.add(this.colorNode.rgb.mul(lookup.a)),
                this.colorNode.a
            ).toVar("vfogCompositeFinal");
        })();
    }

    override updateBefore({ renderer }: { renderer: Renderer }): void {
        if (renderer == null) return;
        this.fog.dispatch(renderer);
    }
}

export function volumetricFogComposite(
    fog: VolumetricFogNode,
    colorNode: Node<"vec4">,
    depthNode: TextureNode,
    webglDepthRead = false
): VolumetricFogCompositeNode {
    return new VolumetricFogCompositeNode(fog, colorNode, depthNode, webglDepthRead);
}

/** Create a 3D rgba16float storage texture at CAPACITY (UE PF_FloatRGBA, :1401-1407). */
function createStorage3D(name: string): Storage3DTexture {
    const tex = new Storage3DTexture(1, 1, 1);
    tex.name = name;
    tex.type = HalfFloatType;
    tex.colorSpace = NoColorSpace;
    tex.generateMipmaps = false;
    tex.magFilter = LinearFilter;
    tex.minFilter = LinearFilter;
    return tex;
}

/** Create an r16float 2D storage texture (UE PF_R16F, GenerateConservativeDepthBuffer.cpp:1641). */
function createStorage2D(name: string): StorageTexture {
    const tex = new StorageTexture(1, 1);
    tex.name = name;
    tex.format = RedFormat;
    tex.type = HalfFloatType;
    tex.colorSpace = NoColorSpace;
    tex.generateMipmaps = false;
    tex.magFilter = LinearFilter;
    tex.minFilter = LinearFilter;
    return tex;
}

/** Factory used by the wiring side. */
export function volumetricFog(options: VolumetricFogNodeOptions = {}): VolumetricFogNode {
    return new VolumetricFogNode(options);
}
