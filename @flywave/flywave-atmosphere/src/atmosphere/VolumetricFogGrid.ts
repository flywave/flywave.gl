/* Copyright (C) 2026 flywave.gl contributors */

/**
 * CPU-side volumetric-fog froxel grid math. Pure TypeScript, no TSL, no three
 * imports — every routine is a line-by-line port of an Unreal Engine 5.8.4
 * function. All distances are in METERS (UE's scene units are cm; the 1/100
 * conversion is applied once at the boundary and noted at each port site).
 *
 * UE anchors are written next to every ported expression as
 * `UE <file>:<line>`. The corresponding shader-side helpers live in
 * `VolumetricFogTsl.ts`.
 */

/** `(B, O, S)` of `slice = log2(z * B + O) * S` (UE RenderUtils.h:721). */
export interface GridZParams {
    readonly b: number;
    readonly o: number;
    readonly s: number;
}

export interface IntSize2 {
    x: number;
    y: number;
}

export interface GridSize3 extends IntSize2 {
    z: number;
}

/** The actual froxel grid for a view, after the pixel-size clamp. */
export interface FroxelGrid extends GridSize3 {
    /** Effective pixel size; may be larger than the requested one (FroxelGridUtils.cpp:27). */
    pixelSize: number;
}

/**
 * WebGPU's guaranteed default `maxTextureDimension3D` (the 3D texture limit).
 * three/webgpu does not surface this as a capability constant; the caller may
 * override it with the live device limit
 * (`renderer.backend.device.limits.maxTextureDimension3D`) through
 * {@link getFroxelGridSize}'s `maxVolumeDimension` argument.
 * UE equivalent: `GMaxVolumeTextureDimensions` (FroxelGridUtils.cpp:23).
 */
export const WEBGPU_MAX_3D_TEXTURE_DIMENSION = 2048;

/** UE `FLT_EPSILON` (HeightFogCommon.ush:448): cos-angle divide guard. */
export const FLT_EPSILON = 1.1920928955078125e-7;

/**
 * UE `CalculateGridZParams` (RenderCore/Public/RenderUtils.h:721-739), verbatim
 * except for units: UE's `NearOffset = .095 * 100` is 9.5 cm = 0.095 m, so the
 * constant is 0.095 here and `NearPlane`/`FarPlane` are meters. `S` is the
 * `DepthDistributionScale` cvar (default 32, VolumetricFog.cpp:110-116).
 *
 * UE: double NearOffset = .095 * 100;
 *     double S = DepthDistributionScale;
 *     double N = NearPlane + NearOffset;
 *     double F = FarPlane;
 *     double O = (F - N * FMath::Exp2(GridSizeZ / S)) / (F - N);
 *     double B = (1 - O) / N;
 *     return FVector(B, O, S);
 */
export function calculateGridZParams(
    nearPlane: number,
    farPlane: number,
    depthDistributionScale: number,
    gridSizeZ: number
): GridZParams {
    // UE RenderUtils.h:729 — .095 * 100 cm expressed in meters.
    const nearOffset = 0.095;
    // UE RenderUtils.h:731
    const s = depthDistributionScale;
    // UE RenderUtils.h:733-734
    const n = nearPlane + nearOffset;
    const f = farPlane;
    // UE RenderUtils.h:736-737 (FMath::Exp2 -> Math.pow(2, ·))
    const o = (f - n * Math.pow(2, gridSizeZ / s)) / (f - n);
    const b = (1 - o) / n;
    return { b, o, s }; // UE RenderUtils.h:739
}

/** UE `ComputeZSliceFromDepth` (Shaders/Private/Common.ush:2427-2430). */
export function computeZSliceFromDepth(params: GridZParams, sceneDepth: number): number {
    return Math.log2(sceneDepth * params.b + params.o) * params.s;
}

/** UE `ComputeDepthFromZSlice` (Shaders/Private/Common.ush:2437-2441). */
export function computeDepthFromZSlice(params: GridZParams, zSlice: number): number {
    return (Math.pow(2, zSlice / params.s) - params.o) / params.b;
}

/**
 * UE `ComputeNormalizedZSliceFromDepth` (HeightFogCommon.ush:592-595):
 * `log2(depth * B + O) * S / GridSizeZ`.
 */
export function computeNormalizedZSliceFromDepth(
    params: GridZParams,
    sceneDepth: number,
    gridSizeZ: number
): number {
    return computeZSliceFromDepth(params, sceneDepth) / gridSizeZ;
}

/**
 * UE `GetVolumetricFogGridZParams` (Renderer/Private/VolumetricFog.cpp:1364-1369),
 * verbatim: the fog start distance wins over the camera near plane.
 *
 * UE: NearPlane = FMath::Max(NearPlane, double(VolumetricFogStartDistance));
 *     return CalculateGridZParams(NearPlane, FarPlane, GVolumetricFogDepthDistributionScale, GridSizeZ);
 */
export function getVolumetricFogGridZParams(
    startDistance: number,
    nearPlane: number,
    farPlane: number,
    gridSizeZ: number,
    depthDistributionScale = 32
): GridZParams {
    const clampedNear = Math.max(nearPlane, startDistance); // UE VolumetricFog.cpp:1367
    return calculateGridZParams(clampedNear, farPlane, depthDistributionScale, gridSizeZ);
}

/**
 * UE `GetFroxelGridSize` (Renderer/Private/Froxel/FroxelGridUtils.cpp:20-31),
 * verbatim. `GMaxVolumeTextureDimensions` is replaced by the WebGPU 3D texture
 * limit (see {@link WEBGPU_MAX_3D_TEXTURE_DIMENSION}).
 */
export function getFroxelGridSize(
    targetResolution: IntSize2,
    requestedPixelSize: number,
    gridSizeZ: number,
    maxVolumeDimension = WEBGPU_MAX_3D_TEXTURE_DIMENSION
): FroxelGrid {
    // UE VolumetricFog.cpp:237,339-340 / FroxelGridUtils.cpp:22 — Max(1, ·).
    let pixelSize = Math.max(1, Math.floor(requestedPixelSize));
    // UE FroxelGridUtils.cpp:22 — DivideAndRoundUp.
    let gridX = Math.ceil(targetResolution.x / pixelSize);
    let gridY = Math.ceil(targetResolution.y / pixelSize);
    if (gridX > maxVolumeDimension || gridY > maxVolumeDimension) {
        // UE FroxelGridUtils.cpp:25-27
        const pixelSizeX = targetResolution.x / maxVolumeDimension;
        const pixelSizeY = targetResolution.y / maxVolumeDimension;
        pixelSize = Math.max(Math.ceil(pixelSizeX), Math.ceil(pixelSizeY));
        // UE FroxelGridUtils.cpp:28
        gridX = Math.ceil(targetResolution.x / pixelSize);
        gridY = Math.ceil(targetResolution.y / pixelSize);
    }
    // UE FroxelGridUtils.cpp:30
    return { x: gridX, y: gridY, z: Math.max(1, Math.floor(gridSizeZ)), pixelSize };
}

/**
 * UE `GetFroxelGridUVMaxForSampling` (FroxelGridUtils.cpp:6-11). Note the
 * `(PixelSize / 2 + 1)` term: it protects bilinear history fetches at the
 * right/bottom edge of the overhanging grid.
 */
export function getFroxelGridUVMaxForSampling(
    viewRectSize: IntSize2,
    resourceGridSize: GridSize3,
    resourceGridPixelSize: number
): IntSize2 {
    // UE FroxelGridUtils.cpp:8-9 — DivideAndRoundUp then subtract (PS/2 + 1).
    const safeX =
        Math.ceil(viewRectSize.x / resourceGridPixelSize) * resourceGridPixelSize -
        (resourceGridPixelSize / 2 + 1);
    const safeY =
        Math.ceil(viewRectSize.y / resourceGridPixelSize) * resourceGridPixelSize -
        (resourceGridPixelSize / 2 + 1);
    // UE FroxelGridUtils.cpp:10
    return {
        x: safeX / (resourceGridSize.x * resourceGridPixelSize),
        y: safeY / (resourceGridSize.y * resourceGridPixelSize)
    };
}

/**
 * UE `GetFroxelGridPrevUVMaxForTemporalBlend` (FroxelGridUtils.cpp:13-18):
 * identical to the sampling clamp minus the `(PS/2 + 1)` term. Keep both
 * formulas distinct — conflating them causes history bleed or edge jitter.
 */
export function getFroxelGridPrevUVMaxForTemporalBlend(
    viewRectSize: IntSize2,
    resourceGridSize: GridSize3,
    resourceGridPixelSize: number
): IntSize2 {
    const safeX = Math.ceil(viewRectSize.x / resourceGridPixelSize) * resourceGridPixelSize;
    const safeY = Math.ceil(viewRectSize.y / resourceGridPixelSize) * resourceGridPixelSize;
    return {
        x: safeX / (resourceGridSize.x * resourceGridPixelSize),
        y: safeY / (resourceGridSize.y * resourceGridPixelSize)
    };
}

/**
 * `SVPosToVolumeUV = 1 / (ResourceGridSize.xy * GridPixelSize)`
 * (FVolumetricFogGlobalData::SVPosToVolumeUV, VolumetricFog.cpp:1427).
 */
export function getSVPosToVolumeUV(resourceGridSize: GridSize3, pixelSize: number): IntSize2 {
    return {
        x: 1 / (resourceGridSize.x * pixelSize),
        y: 1 / (resourceGridSize.y * pixelSize)
    };
}

/**
 * `FogPhysicalSize / ViewRectSize` overhang ratio (VolumetricFog.cpp:1388-1399).
 * The froxel grid is rounded up to whole grid pixels, so it overhangs the view
 * frustum to the right/bottom; screen→grid UV scaling must account for it.
 */
export function getFroxelToScreenSVPosRatio(
    viewRectSize: IntSize2,
    viewGridSize: GridSize3,
    pixelSize: number
): IntSize2 {
    const fogPhysicalX = viewGridSize.x * pixelSize; // UE VolumetricFog.cpp:1396
    const fogPhysicalY = viewGridSize.y * pixelSize;
    return { x: fogPhysicalX / viewRectSize.x, y: fogPhysicalY / viewRectSize.y }; // :1397-1398
}

/**
 * UE `FViewUniformShaderParameters::VolumetricFogScreenToResourceUV`
 * (SceneRendering.cpp:1812) = `ViewGridSize / ResourceGridSize`, used by
 * `ComputeVolumeUVFromNDC` (HeightFogCommon.ush:602-607). The view grid is
 * rounded UP to whole grid pixels, so it overhangs the view rect by up to one
 * pixel per axis; scaling by `viewRect / (resourceGrid × pixelSize)` instead
 * shifts the consumer lookup near the bottom/right edge.
 */
export function getScreenToResourceUV(
    viewRectSize: IntSize2,
    resourceGridSize: GridSize3,
    pixelSize: number,
    maxVolumeDimension = WEBGPU_MAX_3D_TEXTURE_DIMENSION
): IntSize2 {
    const viewGrid = getFroxelGridSize(
        viewRectSize,
        pixelSize,
        resourceGridSize.z,
        maxVolumeDimension
    );
    return {
        x: viewGrid.x / resourceGridSize.x,
        y: viewGrid.y / resourceGridSize.y
    };
}

/**
 * UE `LightScatteringViewGridUVToViewRectVolumeUV` (VolumetricFog.cpp:2170,
 * SceneRendering.cpp:1801): froxel-grid UV to view-rect UV. Used as the ratio
 * `PrevScale / CurScale` by `VolumetricFogViewGridUVToPrevViewRectUV`
 * (SceneRendering.cpp:1805) and FixupHistoryUV (VolumetricFog.usf:816).
 */
export function getViewGridUVToViewRectUV(
    viewRectSize: IntSize2,
    viewGridSize: IntSize2,
    pixelSize: number
): IntSize2 {
    return {
        x: viewRectSize.x / (viewGridSize.x * pixelSize),
        y: viewRectSize.y / (viewGridSize.y * pixelSize)
    };
}

/**
 * UE `VolumetricFogViewGridUVToPrevViewRectUV × VolumetricFogPrevViewGridRectUVToResourceUV`
 * (SceneRendering.cpp:1800-1812 + HeightFogCommon.ush:639), the scale applied
 * to a reprojected NDC to obtain the history volume UV. Written as a ratio of
 * per-frame froxel-grid-to-view-rect scales so FSR dynamic-resolution changes
 * cancel; the previous/current resource grids share capacity (a capacity change
 * invalidates history). Note UE's `ScreenToResourceUV` is
 * `ViewGridSize / ResourceGridSize` (SceneRendering.cpp:1812), NOT
 * `viewRect / (resourceGrid × pixelSize)`: the froxel grid overhangs the view
 * rect by up to one pixel on each axis, so the latter squeezes the history
 * lookup by ~half a resource texel and averages in a neighbouring froxel.
 */
export function getHistoryUVScale(
    prevViewRectSize: IntSize2,
    viewRectSize: IntSize2,
    viewGridSize: IntSize2,
    resourceGridSize: IntSize2
): IntSize2 {
    return {
        x: (prevViewRectSize.x * viewGridSize.x) / (viewRectSize.x * resourceGridSize.x),
        y: (prevViewRectSize.y * viewGridSize.y) / (viewRectSize.y * resourceGridSize.y)
    };
}

/**
 * UE `VolumetricFogTemporalRandom` (VolumetricFog.cpp:270-281), used to build
 * `FrameJitterOffsets`. M1 disables jitter and temporal reprojection, so this
 * returns (.5,.5,.5); M2 passes both flags true.
 */
export function volumetricFogTemporalRandom(
    frameNumber: number,
    jitter: boolean,
    temporalReprojection: boolean
): [number, number, number] {
    // UE VolumetricFog.cpp:271 — default random offset (voxel center).
    if (!jitter || !temporalReprojection) return [0.5, 0.5, 0.5];
    const index = frameNumber & 1023; // UE VolumetricFog.cpp:273-275
    return [
        halton(index, 2), // UE VolumetricFog.cpp:276
        halton(index, 3),
        halton(index, 5)
    ];
}

/** Halton low-discrepancy sequence, radical inverse in `base`. */
function halton(index: number, base: number): number {
    let result = 0;
    let fraction = 1 / base;
    let i = index;
    while (i > 0) {
        result += (i % base) * fraction;
        i = Math.floor(i / base);
        fraction /= base;
    }
    return result;
}

/**
 * UE `HistoryMissSuperSampleCount` quantization (VolumetricFog.cpp:289-305):
 * `<=1 -> 1, <=4 -> 4, <=8 -> 8, else 16`. The cvar default is 4 (:158-165).
 */
export function quantizeHistoryMissSuperSampleCount(count: number): number {
    if (count <= 1) return 1; // UE VolumetricFog.cpp:300-301
    if (count <= 4) return 4; // :302-303
    if (count <= 8) return 8; // :304-305
    return 16;
}

/**
 * UE `FrameJitterOffsetValues` (VolumetricFog.cpp:1605-1613). 16 entries,
 * `[0]` = current frame, `[i]` = `frameNumber - i` for
 * `i < HistoryMissSupersampleCount`, rest zero. The shader indexes only the
 * first `NumSuperSamples` entries.
 */
export function volumetricFogFrameJitterOffsets(
    frameNumber: number,
    jitter: boolean,
    temporalReprojection: boolean,
    historyMissSuperSampleCount: number
): Array<[number, number, number]> {
    const offsets: Array<[number, number, number]> = []; // UE :1605 (16 zeros)
    const count = quantizeHistoryMissSuperSampleCount(historyMissSuperSampleCount);
    for (let i = 0; i < 16; ++i) {
        offsets.push(
            i < count
                ? volumetricFogTemporalRandom(frameNumber - i, jitter, temporalReprojection)
                : [0, 0, 0]
        ); // UE VolumetricFog.cpp:1608-1612
    }
    return offsets;
}

/** `(C0, C1, C2, C3)` of `CreateInvDeviceZToWorldZTransform` (SceneView.cpp:498-575). */
export interface InvDeviceZTransform {
    c0: number;
    c1: number;
    c2: number;
    c3: number;
}

/**
 * UE `CreateInvDeviceZToWorldZTransform` (Engine/Private/SceneView.cpp:498-575),
 * verbatim including the `r.SceneDepthFudgeFactor` (default 1e-13, :53-57)
 * that keeps far-plane device-Z divisions finite.
 *
 * The two matrix entries are UE's `ProjMatrix.M[2][2]` (`DepthMul`) and
 * `ProjMatrix.M[3][2]` (`DepthAdd`). With three's `Matrix4` (WebGPU reversed
 * depth) the caller must pass `DepthMul = -elements[10]` — three stores view
 * space with a negative Z (`M[2][3] = -1`, Matrix4.js:1180), UE with a positive
 * Z — and `DepthAdd = elements[14]`. See {@link invDeviceZFromThreeProjection}.
 */
export function createInvDeviceZToWorldZTransform(
    depthMul: number,
    depthAdd: number,
    fudgeFactor = 1e-13
): InvDeviceZTransform {
    // UE SceneView.cpp:519-520 — the perspective branch uses DepthAdd; M[2][2]
    // only appears through DepthMul / DepthAdd (SceneView.cpp:529-541).
    let add = depthAdd;
    if (add === 0) add = 0.00000001; // UE SceneView.cpp:522-526
    // UE's ortho branch (SceneView.cpp:566-574) is exposed separately below.
    const subtract = depthMul / add - fudgeFactor; // UE SceneView.cpp:553-557
    return {
        c0: 0, // UE SceneView.cpp:559-560
        c1: 0, // UE SceneView.cpp:561
        c2: 1 / add, // UE SceneView.cpp:562
        c3: subtract // UE SceneView.cpp:563
    };
}

/** Ortho branch of UE `CreateInvDeviceZToWorldZTransform` (SceneView.cpp:568-573). */
export function createInvDeviceZToWorldZTransformOrtho(
    depthMul: number,
    depthAdd: number
): InvDeviceZTransform {
    return {
        c0: 1 / depthMul,
        c1: -depthAdd / depthMul + 1,
        c2: 0,
        c3: 1
    };
}

/**
 * Engine adaptation: pull UE's `DepthMul`/`DepthAdd` out of a three.js
 * projection matrix. three's column-major `elements[c * 4 + r]` gives
 * `M[2][2] = elements[10]`, `M[3][2] = elements[14]`; the sign flip on M[2][2]
 * converts three's negative view Z to UE's positive view depth (three Matrix4.js:1152-1156,
 * 1179-1180). The returned pair feeds {@link createInvDeviceZToWorldZTransform}.
 */
export function invDeviceZFromThreeProjection(proj: { elements: ArrayLike<number> }): {
    depthMul: number;
    depthAdd: number;
    perspective: boolean;
} {
    return {
        depthMul: -proj.elements[10],
        depthAdd: proj.elements[14],
        perspective: proj.elements[15] < 1 // UE SceneView.cpp:549
    };
}

/** UE `ConvertToDeviceZ` (Shaders/Private/Common.ush:1354-1367). */
export function convertToDeviceZ(
    sceneDepth: number,
    inv: InvDeviceZTransform,
    ortho = false,
    viewToClip22 = 0,
    viewToClip32 = 0
): number {
    if (ortho) return sceneDepth * viewToClip22 + viewToClip32; // UE Common.ush:1360
    return 1 / ((sceneDepth + inv.c3) * inv.c2); // UE Common.ush:1365
}

/** UE `ConvertFromDeviceZ` (Shaders/Private/Common.ush:1373-1377). */
export function convertFromDeviceZ(deviceZ: number, inv: InvDeviceZTransform): number {
    return deviceZ * inv.c0 + inv.c1 + 1 / (deviceZ * inv.c2 - inv.c3);
}

/**
 * `ViewRectSize -> grid` convenience mapping used by both the compute dispatch
 * and the consumer. `viewGrid` is the active grid; `resourceGrid` is the
 * allocated capacity (three's Storage3DTexture depth/width/height).
 */
export interface GridMapping {
    viewGrid: FroxelGrid;
    resourceGrid: GridSize3;
    /** ceil(ViewGrid / 4) — UE VolumetricFog.cpp:335,1761-1766. */
    groups: GridSize3;
    /** 1 / (ResourceGridSize.xy * GridPixelSize). */
    svPosToVolumeUV: IntSize2;
    /** Screen UV -> resource grid UV (HeightFogCommon.ush:606). */
    screenToResourceUV: IntSize2;
    uvMaxForSampling: IntSize2;
    uvMaxForTemporalBlend: IntSize2;
    /** Froxel physical size / view rect size (VolumetricFog.cpp:1396-1398). */
    overhang: IntSize2;
}

/**
 * Build the full CPU-side mapping for one view. The resource grid is allocated
 * at CAPACITY (display size ÷ GridPixelSize × GridSizeZ); the active view grid
 * may be smaller when dynamic resolution lowers the scene-pass size.
 */
export function buildGridMapping(
    viewRectSize: IntSize2,
    displaySize: IntSize2,
    pixelSize: number,
    gridSizeZ: number,
    maxVolumeDimension = WEBGPU_MAX_3D_TEXTURE_DIMENSION
): GridMapping {
    const viewGrid = getFroxelGridSize(viewRectSize, pixelSize, gridSizeZ, maxVolumeDimension);
    const resourceGrid = getFroxelGridSize(displaySize, pixelSize, gridSizeZ, maxVolumeDimension);
    const effectivePixelSize = Math.max(viewGrid.pixelSize, resourceGrid.pixelSize);
    return {
        viewGrid,
        resourceGrid,
        // UE VolumetricFog.cpp:335 (4), :1761-1766 (GetGroupCount).
        groups: {
            x: Math.ceil(viewGrid.x / 4),
            y: Math.ceil(viewGrid.y / 4),
            z: Math.ceil(viewGrid.z / 4)
        },
        svPosToVolumeUV: getSVPosToVolumeUV(resourceGrid, effectivePixelSize),
        screenToResourceUV: getScreenToResourceUV(
            viewRectSize,
            resourceGrid,
            effectivePixelSize,
            maxVolumeDimension
        ),
        uvMaxForSampling: getFroxelGridUVMaxForSampling(
            viewRectSize,
            resourceGrid,
            effectivePixelSize
        ),
        uvMaxForTemporalBlend: getFroxelGridPrevUVMaxForTemporalBlend(
            viewRectSize,
            resourceGrid,
            effectivePixelSize
        ),
        overhang: getFroxelToScreenSVPosRatio(viewRectSize, viewGrid, effectivePixelSize)
    };
}
