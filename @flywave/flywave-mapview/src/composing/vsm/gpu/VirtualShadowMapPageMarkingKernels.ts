/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Virtual Shadow Map page marking compute kernels (phase 2, step T1b), ported line by line from
 * Unreal Engine 5.8.4:
 *
 *   GeneratePageFlagsFromPixels
 *     Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPageMarking.usf:320-615
 *     (GBuffer input type, directional-light branch only)
 *   MarkCoarsePages
 *     Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPageMarking.usf:800-873
 *     (directional branch; local / distant lights are TODO(vsm-deferred))
 *   Helpers
 *     VirtualShadowMapPageMarking.ush:18-154 (GetBiasedClipmapLevel, MarkPageAddress, MarkPage,
 *       MarkPageDirectional)
 *     VirtualShadowMapProjectionCommon.ush:41-87 (CalcAbsoluteClipmapLevel)
 *     VirtualShadowMapPageAccessCommon.ush:127-215 (CalcPageTableLevelOffset, CalcPageOffset)
 *     VirtualShadowMapProjectionDirectional.ush:167-173 (IsBackfaceToDirectionalLight)
 *     Common.ush:1373-1377 (ConvertFromDeviceZ), :1507-1512 (SvPositionToTranslatedWorld)
 *
 * Every kernel exists in two forms sharing the same statement emitter:
 *   - `normal`: the UE dispatch (`SLW_TILE_SIZE_XY` x `SLW_TILE_SIZE_XY` = 8x8 threads for the
 *     pixel pass, 256x1 for MarkCoarsePages);
 *   - `serial`: dispatch (1,1,1), one thread walks the same thread space in the CPU twin's order.
 * Both must match `reference/VirtualShadowMapPageMarkingReference.ts` bit for bit.
 *
 * Representation notes (the full list is in the phase report):
 *   - `OutPageRequestFlags` (RWTexture2D<uint>) is the flat u32 `pageRequestFlags` storage buffer
 *     of the page-management layout. `MarkPageAddress` checks the texel against the atlas
 *     dimensions because a storage buffer does not have the texture resource's out-of-bounds
 *     drop (Dawn clamps out-of-range storage reads/writes to the last element).
 *   - `OutPageReceiverMasks`, the throttle buffer, GBuffer reads other than depth/normal,
 *     hair/water/translucency inputs and froxels are `TODO(vsm-deferred)`.
 *   - The projection data is read from the same 368-byte-per-VSM `projectionData` buffer the CPU
 *     twin decodes, at the phase-1 offsets (`VSM_PSD_DECODE_OFFSET_*`), with uint -> float
 *     bitcasts exactly like a ByteAddressBuffer load.
 *   - The pixel depth source is injectable (`deviceZ(x, y)`); the texture variant
 *     (`depth32float` + `textureLoad`) and the storage variant share the entire emitter and
 *     differ only in that one expression.
 *   - HLSL float -> uint conversion is undefined out of range; D3D hardware and WGSL saturate.
 *     The port makes the lower bound explicit (`max(v, 0)`) so the CPU twin and the GPU agree on
 *     negative shadow UVs (UE's `clamp(uint2(...), 0, MaxVirtualAddress)`).
 */

import { bitcast, Fn, globalId, ivec2, localId, textureLoad, uintBitsToFloat } from "three/tsl";
import { type Node } from "three/webgpu";

import {
    VSM_FLAG_ALLOCATED,
    VSM_FLAG_DETAIL_GEOMETRY,
    VSM_FLAG_PRIMARY_REQUEST,
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_LOG2_PAGE_SIZE,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_PACKED_CLIP_LEVEL_BIAS,
    VSM_PAGE_SIZE,
    VSM_PAGE_TABLE_TEX2D_SIZE_X,
    VSM_PAGE_TABLE_TEX2D_SIZE_Y,
    VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL,
    VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW,
    VSM_PROJ_FLAG_UNREFERENCED,
    VSM_PSD_STRIDE,
    VSM_VIRTUAL_MAX_RESOLUTION_XY
} from "../VirtualShadowMapDefinitions";
import {
    LightType_Directional,
    VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL,
    VSM_PSD_DECODE_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET,
    VSM_PSD_DECODE_OFFSET_FLAGS,
    VSM_PSD_DECODE_OFFSET_LIGHT_DIRECTION,
    VSM_PSD_DECODE_OFFSET_LIGHT_SOURCE_RADIUS,
    VSM_PSD_DECODE_OFFSET_LIGHT_TYPE,
    VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_HIGH,
    VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_LOW,
    VSM_PSD_DECODE_OFFSET_RESOLUTION_LOD_BIAS,
    VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV
} from "../VirtualShadowMapProjectionData";
import { type VirtualShadowMapGpuBuffers } from "./VirtualShadowMapGpuBuffers";
import { type IVirtualShadowMapGpuLayout, divideAndRoundUp } from "./VirtualShadowMapGpuLayout";
import {
    type TslNode,
    If,
    float,
    int,
    max,
    min,
    select,
    uint,
    uniform,
    vsmLoop
} from "./VirtualShadowMapTslInterop";

/** `SLW_TILE_SIZE_XY` (SingleLayerWaterDefinitions.h:10), the pixel pass group size. */
export const VSM_PAGE_MARKING_GROUP_SIZE_XY = 8;
/** `VSM_DEFAULT_CS_GROUP_X` (VirtualShadowMapArray.cpp:1503-1516), MarkCoarsePages group size. */
export const VSM_MARK_COARSE_PAGES_GROUP_X = 256;
/** `SLW_TILE_SIZE_XY * SLW_TILE_SIZE_XY` (the `SV_GroupIndex` range). */
const VSM_PAGE_MARKING_THREADS_PER_GROUP =
    VSM_PAGE_MARKING_GROUP_SIZE_XY * VSM_PAGE_MARKING_GROUP_SIZE_XY;
/** 368 / 4: one `FVirtualShadowMapProjectionShaderData` in u32 words. */
const VSM_PSD_STRIDE_WORDS = VSM_PSD_STRIDE / 4;
/** 1.0f / VSM_PAGE_SIZE, exact (VirtualShadowMapPageMarking.usf:842). */
const VSM_INV_PAGE_SIZE = 1.0 / VSM_PAGE_SIZE;
/** `VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_PRIMARY_REQUEST`. */
const VSM_PAGE_FLAGS_PIXEL =
    (VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_PRIMARY_REQUEST) >>> 0;
/** `VSM_FLAG_ALLOCATED | VSM_FLAG_PRIMARY_REQUEST` (.usf:822). */
const VSM_PAGE_FLAGS_COARSE = (VSM_FLAG_ALLOCATED | VSM_FLAG_PRIMARY_REQUEST) >>> 0;

/** A dynamically built TSL vec3 used internally (component access without swizzle nodes). */
interface INodeVec3 {
    x: TslNode;
    y: TslNode;
    z: TslNode;
}

/**
 * `CalcLevelDimsTexels` (VirtualShadowMapPageAccessCommon.ush:82-85):
 * `uint(VSM_VIRTUAL_MAX_RESOLUTION_XY) >> Level`.
 *
 * This is the TSL form of the phase-1 CPU function `CalcLevelDimsTexels`; the shared module has
 * no GPU variant and the kernels must not invent a different formula. `MipLevel` is a runtime
 * uniform in the test-only mip entry and a constant 0 in the directional path.
 */
function calcLevelDimsTexelsGpu(level: TslNode): TslNode {
    return uint(VSM_VIRTUAL_MAX_RESOLUTION_XY).shiftRight(level);
}

/** `ConvertFromDeviceZ` (Common.ush:1373-1377). */
function convertFromDeviceZ(
    uniforms: IVirtualShadowMapPageMarkingKernelUniforms,
    deviceZ: TslNode
): TslNode {
    const transform = uniforms.invDeviceZToWorldZTransform;
    return deviceZ
        .mul(transform[0])
        .add(transform[1])
        .add(deviceZ.mul(transform[2]).sub(transform[3]).reciprocal());
}

/** `SvPositionToTranslatedWorld` (Common.ush:1507-1512). */
function svPositionToTranslatedWorld(
    uniforms: IVirtualShadowMapPageMarkingKernelUniforms,
    svX: TslNode,
    svY: TslNode,
    svZ: TslNode
): INodeVec3 {
    const hom = transformRowVector4(
        uniforms.svPositionToTranslatedWorld,
        { x: svX, y: svY, z: svZ },
        1.0
    );
    return {
        x: hom[0].div(hom[3]),
        y: hom[1].div(hom[3]),
        z: hom[2].div(hom[3])
    };
}

/** `FMath::Clamp` contract of `PageMarkingPixelStride` (VirtualShadowMapArray.cpp:3086-3087). */
function validatePixelStride(stride: number, axis: string): void {
    if (!Number.isInteger(stride) || stride < 1 || stride > 128) {
        throw new Error(
            `VSM page marking: PageMarkingPixelStride${axis} must be an integer in [1, 128] ` +
                `(VirtualShadowMapArray.cpp:3086-3087); got ${stride}`
        );
    }
}

/** A compiled kernel plus the dispatch the harness has to issue. */
export interface IVirtualShadowMapPageMarkingKernel {
    kernel: TslNode;
    dispatch: [number, number, number];
    serial: boolean;
}

/**
 * CPU-side view inputs of the page marking pass (`FViewInfo` subset). Everything the UE kernel
 * reads from `View` / `VirtualShadowMap` uniforms that is not the projection data.
 *
 * All numbers are float32 values (they are `FVector4f` / `FMatrix44f` members in UE).
 * `SVPositionToTranslatedWorld` is the 16-element row-major `FMatrix44f` built by
 * `FSceneView::CreateUniformBufferParameters` (SceneView.cpp:2638-2662).
 */
export interface IVirtualShadowMapPageMarkingViewData {
    /** `View.ViewRectMin.xy` (SceneView.cpp:2603). */
    ViewRectMin: readonly [number, number];
    /** `View.ViewSizeAndInvSize.xy` (SceneView.cpp:2604). */
    ViewSize: readonly [number, number];
    /** `View.SVPositionToTranslatedWorld` (row-major, 16 floats). */
    SVPositionToTranslatedWorld: readonly number[];
    /** `View.InvDeviceZToWorldZTransform` (SceneView.cpp:498-565). */
    InvDeviceZToWorldZTransform: readonly [number, number, number, number];
    /** `PixelStride` (`r.Shadow.Virtual.PageMarkingPixelStrideX/Y`, clamped 1..128). */
    PageMarkingPixelStride: readonly [number, number];
    /** `PageDilationBorderSizeDirectional` (`r.Shadow.Virtual.PageDilationBorderSizeDirectional`). */
    PageDilationBorderSizeDirectional: number;
    /** `bCullBackfacingPixels` (`r.Shadow.Virtual.CullBackfacingPixels`). */
    bCullBackfacingPixels: boolean;
    /** `VirtualShadowMap.GlobalResolutionLodBias`. */
    GlobalResolutionLodBias: number;
    /** `PrimaryView.PreViewTranslation` (FDFVector3 high part). */
    PrimaryViewPreViewTranslationHigh: readonly [number, number, number];
    /** `PrimaryView.PreViewTranslation` (FDFVector3 low part). */
    PrimaryViewPreViewTranslationLow: readonly [number, number, number];
    /** `FirstPersonPixelRequestBias` (`r.FirstPerson.Shadow.Virtual.Clipmap.PixelRequestBias`). */
    FirstPersonPixelRequestBias: number;
    /** `FirstPersonPixelRequestLevelClamp` (`r.FirstPerson...RequestMinLevelClamp`). */
    FirstPersonPixelRequestLevelClamp: number;
    /** `DOFBiasStrength` (`r.Shadow.Virtual.MaxDOFResolutionBias`, 0 when DOF is disabled). */
    DOFBiasStrength: number;
}

/**
 * TSL uniform nodes mirroring the view / pass uniforms. Scalar uniforms (not storage buffers),
 * so they do not consume any of the 8 storage bindings.
 */
export interface IVirtualShadowMapPageMarkingKernelUniforms {
    viewRectMinX: TslNode;
    viewRectMinY: TslNode;
    viewSizeX: TslNode;
    viewSizeY: TslNode;
    /** `SVPositionToTranslatedWorld`, row-major. */
    svPositionToTranslatedWorld: TslNode[];
    invDeviceZToWorldZTransform: TslNode[];
    primaryViewPreViewTranslationHigh: TslNode[];
    primaryViewPreViewTranslationLow: TslNode[];
    pixelStrideX: TslNode;
    pixelStrideY: TslNode;
    pageDilationBorderSizeDirectional: TslNode;
    bCullBackfacingPixels: TslNode;
    globalResolutionLodBias: TslNode;
    firstPersonPixelRequestBias: TslNode;
    firstPersonPixelRequestLevelClamp: TslNode;
    /**
     * `DOFBiasStrength` (`r.Shadow.Virtual.MaxDOFResolutionBias`, 0 when DOF is disabled).
     *
     * Build-time constant: when no CoC model is injected the kernel graph specializes on 0, so
     * changing this uniform after `createGeneratePageFlagsFromPixelsKernels` is unsupported.
     */
    readonly dofBiasStrength: TslNode;
    numFullShadowMaps: TslNode;
    numSinglePageShadowMaps: TslNode;
    directionalLightIdCount: TslNode;
    gridSizeX: TslNode;
    gridSizeY: TslNode;
    totalSerialThreads: TslNode;
    pageTableWidth: TslNode;
    pageTableHeight: TslNode;
    pageTableRowMask: TslNode;
    pageTableRowShift: TslNode;
}

/**
 * Injectible scene inputs of the pixel pass.
 *
 * The returned nodes are evaluated at the emitted position; `worldNormal` returns a vec3 node.
 * `isPixelValid` models `bIsValid` (GBuffer ShadingModelID != UNLIT); when it is omitted the
 * depth-only equivalent `deviceZ > 0` is used.
 */
export interface IVirtualShadowMapPageMarkingGpuPixelInputs {
    deviceZ(x: TslNode, y: TslNode): TslNode;
    worldNormal?(x: TslNode, y: TslNode): TslNode;
    isPixelValid?(x: TslNode, y: TslNode, deviceZ: TslNode): TslNode;
    isSubsurfaceModel?(x: TslNode, y: TslNode): TslNode;
    isFirstPerson?(x: TslNode, y: TslNode): TslNode;
    sceneDepthToCocRadius?(sceneDepth: TslNode): TslNode;
}

/** Result of {@link createGeneratePageFlagsFromPixelsKernels}. */
export interface IGeneratePageFlagsFromPixelsKernels {
    normal: IVirtualShadowMapPageMarkingKernel;
    serial: IVirtualShadowMapPageMarkingKernel;
}

/** Result of {@link createMarkCoarsePagesKernels}. */
export interface IMarkCoarsePagesKernels {
    normal: IVirtualShadowMapPageMarkingKernel;
    serial: IVirtualShadowMapPageMarkingKernel;
}

/** Creates the uniform nodes from one view record. */
export function createVirtualShadowMapPageMarkingKernelUniforms(
    layout: IVirtualShadowMapGpuLayout,
    view: IVirtualShadowMapPageMarkingViewData
): IVirtualShadowMapPageMarkingKernelUniforms {
    const floats = (values: readonly number[]) => values.map(value => uniform(value, "float"));
    return {
        viewRectMinX: uniform(view.ViewRectMin[0], "uint"),
        viewRectMinY: uniform(view.ViewRectMin[1], "uint"),
        viewSizeX: uniform(view.ViewSize[0], "uint"),
        viewSizeY: uniform(view.ViewSize[1], "uint"),
        svPositionToTranslatedWorld: floats(view.SVPositionToTranslatedWorld),
        invDeviceZToWorldZTransform: floats(view.InvDeviceZToWorldZTransform),
        primaryViewPreViewTranslationHigh: floats(view.PrimaryViewPreViewTranslationHigh),
        primaryViewPreViewTranslationLow: floats(view.PrimaryViewPreViewTranslationLow),
        pixelStrideX: uniform(view.PageMarkingPixelStride[0], "uint"),
        pixelStrideY: uniform(view.PageMarkingPixelStride[1], "uint"),
        pageDilationBorderSizeDirectional: uniform(view.PageDilationBorderSizeDirectional, "float"),
        bCullBackfacingPixels: uniform(view.bCullBackfacingPixels ? 1 : 0, "uint"),
        globalResolutionLodBias: uniform(view.GlobalResolutionLodBias, "float"),
        firstPersonPixelRequestBias: uniform(view.FirstPersonPixelRequestBias, "float"),
        firstPersonPixelRequestLevelClamp: uniform(view.FirstPersonPixelRequestLevelClamp, "int"),
        dofBiasStrength: uniform(view.DOFBiasStrength, "float"),
        numFullShadowMaps: uniform(0, "uint"),
        numSinglePageShadowMaps: uniform(0, "uint"),
        directionalLightIdCount: uniform(0, "uint"),
        gridSizeX: uniform(0, "uint"),
        gridSizeY: uniform(0, "uint"),
        totalSerialThreads: uniform(0, "uint"),
        pageTableWidth: uniform(layout.pageTableWidth, "uint"),
        pageTableHeight: uniform(layout.pageTableHeight, "uint"),
        pageTableRowMask: uniform(layout.pageManagement.uniforms.PageTableRowMask, "uint"),
        pageTableRowShift: uniform(layout.pageManagement.uniforms.PageTableRowShift, "uint")
    };
}

/**
 * `GeneratePageFlagsFromPixels` dispatch (VirtualShadowMapArray.cpp:3106-3110):
 *   StridedPixelSize = DivideAndRoundUp(ViewRect.Size(), PixelStride)
 *   GridSize         = DivideAndRoundUp(StridedPixelSize, SLW_TILE_SIZE_XY)
 */
export function getGeneratePageFlagsFromPixelsDispatch(
    viewSize: readonly [number, number],
    pixelStride: readonly [number, number]
): [number, number, number] {
    const stridedX = divideAndRoundUp(viewSize[0], pixelStride[0]);
    const stridedY = divideAndRoundUp(viewSize[1], pixelStride[1]);
    return [
        divideAndRoundUp(stridedX, VSM_PAGE_MARKING_GROUP_SIZE_XY),
        divideAndRoundUp(stridedY, VSM_PAGE_MARKING_GROUP_SIZE_XY),
        1
    ];
}

/**
 * `MarkCoarsePages` dispatch (VirtualShadowMapArray.cpp:3042-3047):
 * `DivideAndRoundUp(GetNumShadowMaps(), VSM_DEFAULT_CS_GROUP_X)`.
 */
export function getMarkCoarsePagesDispatch(
    numFullShadowMaps: number,
    numSinglePageShadowMaps: number
): [number, number, number] {
    return [
        divideAndRoundUp(
            numFullShadowMaps + numSinglePageShadowMaps,
            VSM_MARK_COARSE_PAGES_GROUP_X
        ),
        1,
        1
    ];
}

/**
 * Depth storage-buffer input variant: `deviceZ = depth[y * width + x]`.
 *
 * `depthStorage` must be a read-only `array<f32>` storage view; the emitter only differs from the
 * texture variant in this expression.
 */
export function createVirtualShadowMapPageMarkingDepthStorageInput(
    depthStorage: TslNode,
    depthWidth: TslNode
): Pick<IVirtualShadowMapPageMarkingGpuPixelInputs, "deviceZ"> {
    return {
        deviceZ: (x: TslNode, y: TslNode) => depthStorage.element(y.mul(depthWidth).add(x))
    };
}

/**
 * Depth texture input variant: `deviceZ = Texture2D<float>.Load(int3(PixelPos, 0)).x`
 * (SceneTexturesCommon.ush:87-93). The texture must be the `depth32float` attachment produced by
 * the main-view depth prepass.
 */
export function createVirtualShadowMapPageMarkingDepthTextureInput(
    depthTexture: Parameters<typeof textureLoad>[0]
): Pick<IVirtualShadowMapPageMarkingGpuPixelInputs, "deviceZ"> {
    return {
        // Texture2D<float>.Load(int3(PixelPos, 0)).x
        deviceZ: (x: TslNode, y: TslNode) =>
            textureLoad(depthTexture, ivec2(x.toInt() as Node<"int">, y.toInt() as Node<"int">), 0)
    };
}

// ---------------------------------------------------------------------------------------------
// Shared statement emitters
// ---------------------------------------------------------------------------------------------

/** Projection-data reader state shared by the emitters. */
interface IProjectionReader {
    /** One u32 word of `ProjectionData[id]` at `byteOffset`. */
    word(id: TslNode, byteOffset: number): TslNode;
    /** `float` field at `byteOffset`. */
    float(id: TslNode, byteOffset: number): TslNode;
    /** `int` field at `byteOffset`. */
    int(id: TslNode, byteOffset: number): TslNode;
    /** `float3` field at `byteOffset`. */
    vec3(id: TslNode, byteOffset: number): INodeVec3;
    /** `float4x4` field at `byteOffset` (row-major, 16 nodes). */
    matrix(id: TslNode, byteOffset: number): TslNode[];
}

function createProjectionReader(
    projectionData: TslNode,
    projectionDataStrideWords: TslNode
): IProjectionReader {
    const word = (id: TslNode, byteOffset: number) =>
        projectionData.element(id.mul(projectionDataStrideWords).add(uint(byteOffset >>> 2)));
    const float = (id: TslNode, byteOffset: number) =>
        uintBitsToFloat(word(id, byteOffset) as Node) as TslNode;
    const int = (id: TslNode, byteOffset: number) =>
        bitcast(word(id, byteOffset) as Node, "int") as TslNode;
    return {
        word,
        float,
        int,
        vec3: (id: TslNode, byteOffset: number) => ({
            x: float(id, byteOffset),
            y: float(id, byteOffset + 4),
            z: float(id, byteOffset + 8)
        }),
        matrix: (id: TslNode, byteOffset: number) => {
            const result: TslNode[] = [];
            for (let element = 0; element < 16; ++element) {
                result.push(float(id, byteOffset + element * 4));
            }
            return result;
        }
    };
}

/** Row-vector `mul(float4(v, w), M)` in source order. */
function transformRowVector4(matrix: readonly TslNode[], vector: INodeVec3, w: TslNode): TslNode[] {
    const result: TslNode[] = [];
    for (let column = 0; column < 4; ++column) {
        let value = vector.x.mul(matrix[column]);
        value = value.add(vector.y.mul(matrix[4 + column]));
        value = value.add(vector.z.mul(matrix[8 + column]));
        value = value.add(matrix[12 + column].mul(w));
        result.push(value);
    }
    return result;
}

/** `dot(float3, float3)` in source order. */
function dot3(a: INodeVec3, b: INodeVec3): TslNode {
    return a.x.mul(b.x).add(a.y.mul(b.y)).add(a.z.mul(b.z));
}

/**
 * Frame emitter shared by both kernels. Owns the uniforms, the projection reader and the
 * `pageRequestFlags` buffer.
 */
class VirtualShadowMapPageMarkingEmitter {
    private readonly m_projection: IProjectionReader;
    private readonly m_pageRequestFlags: TslNode;
    private readonly m_uniforms: IVirtualShadowMapPageMarkingKernelUniforms;

    constructor(
        buffers: VirtualShadowMapGpuBuffers,
        uniforms: IVirtualShadowMapPageMarkingKernelUniforms
    ) {
        this.m_uniforms = uniforms;
        this.m_projection = createProjectionReader(
            buffers.views("projectionData").ro,
            uniform(VSM_PSD_STRIDE_WORDS, "uint")
        );
        this.m_pageRequestFlags = buffers.views("pageRequestFlags").rw;
    }

    private get projection(): IProjectionReader {
        return this.m_projection;
    }

    private get uniforms(): IVirtualShadowMapPageMarkingKernelUniforms {
        return this.m_uniforms;
    }

    /** `DFFastLocalSubtractDemote(ProjectionData[id].PreViewTranslation, PrimaryView...)`. */
    dfFastLocalSubtract(id: TslNode): INodeVec3 {
        const high = this.projection.vec3(id, VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_HIGH);
        const low = this.projection.vec3(id, VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_LOW);
        const primaryHigh = this.uniforms.primaryViewPreViewTranslationHigh;
        const primaryLow = this.uniforms.primaryViewPreViewTranslationLow;
        return {
            x: high.x.sub(primaryHigh[0]).add(low.x.sub(primaryLow[0])),
            y: high.y.sub(primaryHigh[1]).add(low.y.sub(primaryLow[1])),
            z: high.z.sub(primaryHigh[2]).add(low.z.sub(primaryLow[2]))
        };
    }

    /**
     * `CalcDistanceToClipmapOriginSquared` (ProjectionCommon.ush:77-87) +
     * `CalcAbsoluteClipmapLevel` (:41-45, :84-87).
     */
    calcAbsoluteClipmapLevel(baseId: TslNode, translatedWorldPosition: INodeVec3): TslNode {
        const translation = this.dfFastLocalSubtract(baseId);
        const origin = this.projection.vec3(
            baseId,
            VSM_PSD_DECODE_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET
        );
        const dx = translatedWorldPosition.x.add(origin.x.negate().add(translation.x));
        const dy = translatedWorldPosition.y.add(origin.y.negate().add(translation.y));
        const dz = translatedWorldPosition.z.add(origin.z.negate().add(translation.z));
        const distanceSquared = dx.mul(dx).add(dy.mul(dy)).add(dz.mul(dz));
        return distanceSquared.log2().mul(0.5);
    }

    /**
     * `GetBiasedClipmapLevel` (VirtualShadowMapPageMarking.ush:18-39), non-throttled path.
     * TODO(vsm-deferred): PERMUTATION_THROTTLING.
     */
    getBiasedClipmapLevel(
        baseId: TslNode,
        translatedWorldPosition: INodeVec3,
        extraBias: TslNode
    ): TslNode {
        let biasedLevel = this.calcAbsoluteClipmapLevel(baseId, translatedWorldPosition);
        biasedLevel = biasedLevel.add(
            this.projection.float(baseId, VSM_PSD_DECODE_OFFSET_RESOLUTION_LOD_BIAS)
        );
        biasedLevel = biasedLevel.add(this.uniforms.globalResolutionLodBias);
        biasedLevel = biasedLevel.add(extraBias);
        return biasedLevel.floor().toInt();
    }

    /**
     * `CalcPageTableLevelOffset` (VirtualShadowMapPageAccessCommon.ush:127-147). Copied from
     * `VirtualShadowMapPageManagementKernels.ts`; both should move to a shared page access module.
     */
    private calcPageTableLevelOffset(
        virtualShadowMapId: TslNode,
        mipLevel: TslNode
    ): { x: TslNode; y: TslNode; isSinglePage: TslNode } {
        const isSinglePage = virtualShadowMapId.lessThan(uint(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS));
        const offsetX = uint(0).toVar();
        const offsetY = uint(0).toVar();

        If(isSinglePage, () => {
            offsetY.assign(virtualShadowMapId.shiftRight(uint(VSM_LOG2_PAGE_SIZE)));
            offsetX.assign(virtualShadowMapId.bitAnd(uint(VSM_PAGE_SIZE - 1)));
        }).Else(() => {
            // Skip the first entry as it is reserved for the single-page maps (.ush:236-241).
            const fullId = virtualShadowMapId
                .sub(uint(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS))
                .add(uint(1))
                .toVar();
            offsetY.assign(
                fullId
                    .shiftRight(this.uniforms.pageTableRowShift)
                    .mul(uint(VSM_PAGE_TABLE_TEX2D_SIZE_Y))
            );
            offsetX.assign(
                fullId.bitAnd(this.uniforms.pageTableRowMask).mul(uint(VSM_PAGE_TABLE_TEX2D_SIZE_X))
            );

            // CalcLevelOffsets (.ush:87-100).
            If(mipLevel.greaterThan(uint(0)), () => {
                offsetY.addAssign(uint(VSM_LEVEL0_DIM_PAGES_XY));
                const maxMask = uint((1 << 7) - 1);
                const startBit = uint(8).sub(mipLevel);
                offsetX.addAssign(maxMask.bitAnd(maxMask.shiftLeft(startBit)));
            });
        });

        return { x: offsetX, y: offsetY, isSinglePage };
    }

    /** `CalcPageOffset` (VirtualShadowMapPageAccessCommon.ush:192-215). */
    calcPageOffset(
        virtualShadowMapId: TslNode,
        mipLevel: TslNode,
        pageX: TslNode,
        pageY: TslNode
    ): { x: TslNode; y: TslNode } {
        const levelOffset = this.calcPageTableLevelOffset(virtualShadowMapId, mipLevel);
        const x = levelOffset.x.toVar();
        const y = levelOffset.y.toVar();
        If(levelOffset.isSinglePage.not(), () => {
            x.addAssign(pageX);
            y.addAssign(pageY);
        });
        return { x, y };
    }

    /** `MarkPageAddress` (VirtualShadowMapPageMarking.ush:56-60) with texture bounds. */
    markPageAddress(texelX: TslNode, texelY: TslNode, flags: number): void {
        If(
            texelX
                .lessThan(this.uniforms.pageTableWidth)
                .and(texelY.lessThan(this.uniforms.pageTableHeight)),
            () => {
                this.m_pageRequestFlags
                    .element(texelY.mul(this.uniforms.pageTableWidth).add(texelX))
                    .assign(uint(flags));
            }
        );
    }

    /** `MarkPage` (VirtualShadowMapPageMarking.ush:82-137). */
    markPage(
        virtualShadowMapHandleId: TslNode,
        mipLevel: TslNode,
        translatedWorldPosition: INodeVec3,
        bUsePageDilation: TslNode,
        pageDilationOffsetX: TslNode,
        pageDilationOffsetY: TslNode
    ): void {
        const translation = this.dfFastLocalSubtract(virtualShadowMapHandleId);
        const shadowTranslatedWorldPosition: INodeVec3 = {
            x: translatedWorldPosition.x.add(translation.x),
            y: translatedWorldPosition.y.add(translation.y),
            z: translatedWorldPosition.z.add(translation.z)
        };

        const uvz = transformRowVector4(
            this.projection.matrix(
                virtualShadowMapHandleId,
                VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV
            ),
            shadowTranslatedWorldPosition,
            1.0
        );
        const w = uvz[3].toVar();
        const uvX = uvz[0].div(w).toVar();
        const uvY = uvz[1].div(w).toVar();
        const uvZ = uvz[2].div(w).toVar();

        // bInClip (VirtualShadowMapPageMarking.ush:96-98).
        const bInClip = w
            .greaterThan(0.0)
            .and(uvX.lessThanEqual(w))
            .and(uvY.lessThanEqual(w))
            .and(uvZ.lessThanEqual(w))
            .and(uvX.greaterThanEqual(w.negate()))
            .and(uvY.greaterThanEqual(w.negate()))
            .and(uvZ.greaterThanEqual(0.0));

        If(bInClip, () => {
            // Normal pages marked through pixel processing are not "coarse" (.ush:103-104).
            const flags = VSM_PAGE_FLAGS_PIXEL;

            // uint MaxVirtualAddress = CalcLevelDimsTexels(MipLevel) - 1U;
            // float2 VirtualAddressFloat = ShadowUVz.xy * CalcLevelDimsTexels(MipLevel);
            // (VirtualShadowMapPageMarking.ush:106-108)
            const levelDimTexels = calcLevelDimsTexelsGpu(mipLevel).toVar();
            const maxVirtualAddress = levelDimTexels.sub(uint(1)).toVar();
            const virtualAddressFloatX = uvX.mul(levelDimTexels.toFloat()).toVar();
            const virtualAddressFloatY = uvY.mul(levelDimTexels.toFloat()).toVar();
            const virtualAddressX = min(uint(max(virtualAddressFloatX, 0.0)), maxVirtualAddress);
            const virtualAddressY = min(uint(max(virtualAddressFloatY, 0.0)), maxVirtualAddress);
            const pageAddressX = virtualAddressX.shiftRight(uint(VSM_LOG2_PAGE_SIZE));
            const pageAddressY = virtualAddressY.shiftRight(uint(VSM_LOG2_PAGE_SIZE));
            const pageOffset = this.calcPageOffset(
                virtualShadowMapHandleId,
                mipLevel,
                pageAddressX,
                pageAddressY
            );
            this.markPageAddress(pageOffset.x, pageOffset.y, flags);

            // BRANCH
            // TODO(vsm-deferred): MarkPageReceiverMask(PageOffset, VirtualAddress) (.ush:114-117).

            // PageDilationBorderSize == 0 implies PageDilationOffset.xy == 0 (.ush:119-136).
            If(bUsePageDilation, () => {
                const maxPageAddress = maxVirtualAddress.shiftRight(uint(VSM_LOG2_PAGE_SIZE));
                const pageAddressFloatX = virtualAddressFloatX.div(VSM_PAGE_SIZE);
                const pageAddressFloatY = virtualAddressFloatY.div(VSM_PAGE_SIZE);
                const pageAddress2X = min(
                    uint(max(pageAddressFloatX.add(pageDilationOffsetX), 0.0)),
                    maxPageAddress
                );
                const pageAddress2Y = min(
                    uint(max(pageAddressFloatY.add(pageDilationOffsetY), 0.0)),
                    maxPageAddress
                );
                const pageOffset2 = this.calcPageOffset(
                    virtualShadowMapHandleId,
                    mipLevel,
                    pageAddress2X,
                    pageAddress2Y
                );
                const packed = pageOffset.x.shiftLeft(uint(16)).bitOr(pageOffset.y);
                const packed2 = pageOffset2.x.shiftLeft(uint(16)).bitOr(pageOffset2.y);
                If(packed2.notEqual(packed), () => {
                    this.markPageAddress(pageOffset2.x, pageOffset2.y, flags);
                });

                const pageAddress3X = min(
                    uint(max(pageAddressFloatX.sub(pageDilationOffsetX), 0.0)),
                    maxPageAddress
                );
                const pageAddress3Y = min(
                    uint(max(pageAddressFloatY.sub(pageDilationOffsetY), 0.0)),
                    maxPageAddress
                );
                const pageOffset3 = this.calcPageOffset(
                    virtualShadowMapHandleId,
                    mipLevel,
                    pageAddress3X,
                    pageAddress3Y
                );
                const packed3 = pageOffset3.x.shiftLeft(uint(16)).bitOr(pageOffset3.y);
                If(packed3.notEqual(packed), () => {
                    this.markPageAddress(pageOffset3.x, pageOffset3.y, flags);
                });
            });
        });
    }

    /** `MarkPageDirectional` (VirtualShadowMapPageMarking.ush:139-154). */
    markPageDirectional(
        baseVirtualShadowMapId: TslNode,
        translatedWorldPosition: INodeVec3,
        bUsePageDilation: TslNode,
        pageDilationOffsetX: TslNode,
        pageDilationOffsetY: TslNode,
        extraBias: TslNode,
        minLevelClamp: TslNode
    ): void {
        const biasedLevel = this.getBiasedClipmapLevel(
            baseVirtualShadowMapId,
            translatedWorldPosition,
            extraBias
        );
        const clipmapLevel = max(minLevelClamp, biasedLevel);

        // DecodeVirtualShadowMapProjectionData's packed clipmap level
        // (VirtualShadowMapProjectionStructs.ush:90-103).
        const packed = this.projection
            .word(baseVirtualShadowMapId, VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL)
            .toVar();
        const isNotClipmap = packed.toInt().equal(int(-1));
        const baseClipmapLevel = select(
            isNotClipmap,
            int(VSM_PACKED_CLIP_LEVEL_BIAS),
            packed.shiftRight(uint(16)).toInt().sub(int(VSM_PACKED_CLIP_LEVEL_BIAS))
        ).toVar();
        const clipmapLevelCountRemaining = select(
            isNotClipmap,
            int(-1),
            packed.bitAnd(uint(0xff)).toInt()
        ).toVar();
        const clipmapIndex = max(clipmapLevel.sub(baseClipmapLevel), int(0));

        If(clipmapIndex.lessThan(clipmapLevelCountRemaining), () => {
            // FVirtualShadowMapHandle::MakeOffset(ClipmapIndex).
            const levelHandleId = baseVirtualShadowMapId.add(clipmapIndex.toUint());
            this.markPage(
                levelHandleId,
                uint(0),
                translatedWorldPosition,
                bUsePageDilation,
                pageDilationOffsetX,
                pageDilationOffsetY
            );
        });
    }

    /** `IsBackfaceToDirectionalLight` (ProjectionDirectional.ush:167-173). */
    static isBackfaceToDirectionalLight(
        normal: INodeVec3,
        lightDirection: INodeVec3,
        lightSourceRadius: TslNode
    ): TslNode {
        const sinAlpha = max(lightSourceRadius.abs(), 0.1);
        return dot3(normal, lightDirection).lessThan(sinAlpha.negate());
    }
}

// ---------------------------------------------------------------------------------------------
// GeneratePageFlagsFromPixels
// ---------------------------------------------------------------------------------------------

/**
 * `GeneratePageFlagsFromPixels` (VirtualShadowMapPageMarking.usf:320-615), GBuffer input,
 * directional lights. `directionalLightIds` is the per-view `StructuredBuffer<int>` of clipmap
 * base ids (`DirectionalLightIds`, VirtualShadowMapArray.h:153).
 *
 * TODO(vsm-deferred): hair strands, water depth, translucency depth, local lights and froxels.
 */
export function createGeneratePageFlagsFromPixelsKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapPageMarkingKernelUniforms,
    directionalLightIds: TslNode,
    directionalLightIdCount: number,
    pixelInputs: IVirtualShadowMapPageMarkingGpuPixelInputs
): IGeneratePageFlagsFromPixelsKernels {
    const emitter = new VirtualShadowMapPageMarkingEmitter(buffers, uniforms);
    const projection = createProjectionReader(
        buffers.views("projectionData").ro,
        uniform(VSM_PSD_STRIDE_WORDS, "uint")
    );

    uniforms.directionalLightIdCount.value = directionalLightIdCount;
    const viewSizeX = uniforms.viewSizeX.value as number;
    const viewSizeY = uniforms.viewSizeY.value as number;
    const strideX = uniforms.pixelStrideX.value as number;
    const strideY = uniforms.pixelStrideY.value as number;
    validatePixelStride(strideX, "X");
    validatePixelStride(strideY, "Y");
    const gridSizeX = Math.ceil(Math.ceil(viewSizeX / strideX) / VSM_PAGE_MARKING_GROUP_SIZE_XY);
    const gridSizeY = Math.ceil(Math.ceil(viewSizeY / strideY) / VSM_PAGE_MARKING_GROUP_SIZE_XY);
    uniforms.gridSizeX.value = gridSizeX;
    uniforms.gridSizeY.value = gridSizeY;
    uniforms.totalSerialThreads.value = gridSizeX * gridSizeY * VSM_PAGE_MARKING_THREADS_PER_GROUP;

    const hasNormals = pixelInputs.worldNormal !== undefined;
    const falseBool = uint(0).notEqual(uint(0));

    const bMarkFirstPersonPixels = uniforms.firstPersonPixelRequestBias.greaterThanEqual(0.0);

    /**
     * `CalculateResolutionBiasFromDepthOfField` (VirtualShadowMapProjectionCommon.ush:23-38).
     * When no CoC model is injected the only supported value is `DOFBiasStrength == 0` (no DOF
     * pass in flywave). TODO(vsm-deferred): the DiaphragmDOF CoC model.
     */
    const calculateResolutionBiasFromDepthOfField = (sceneDepth: TslNode): TslNode => {
        const strength = uniforms.dofBiasStrength;
        if (pixelInputs.sceneDepthToCocRadius === undefined) {
            if ((uniforms.dofBiasStrength.value as number) !== 0) {
                throw new Error(
                    "VSM page marking GPU kernel: DOFBiasStrength != 0 requires a " +
                        "sceneDepthToCocRadius model (TODO(vsm-deferred): DiaphragmDOF CoC)"
                );
            }
            return 0.0;
        }
        const absCocRadius = pixelInputs.sceneDepthToCocRadius(sceneDepth).abs();
        const alpha = absCocRadius.div(8.0);
        const lerp = alpha.mul(strength.sub(0.0)).add(0.0);
        return select(strength.notEqual(0.0), min(strength, lerp), 0.0);
    };

    const emitPixelThread = (
        dispatchThreadX: TslNode,
        dispatchThreadY: TslNode,
        groupIndex: TslNode
    ): void => {
        // PixelLocalPos / PixelPos (.usf:341-342).
        const pixelPosX = dispatchThreadX
            .mul(uniforms.pixelStrideX)
            .add(uniforms.viewRectMinX)
            .toVar();
        const pixelPosY = dispatchThreadY
            .mul(uniforms.pixelStrideY)
            .add(uniforms.viewRectMinY)
            .toVar();

        // any(PixelPos >= uint2(View.ViewRectMin.xy + View.ViewSizeAndInvSize.xy)) (.usf:344-347).
        const inViewRect = pixelPosX
            .lessThan(uniforms.viewRectMinX.add(uniforms.viewSizeX))
            .and(pixelPosY.lessThan(uniforms.viewRectMinY.add(uniforms.viewSizeY)));

        If(inViewRect, () => {
            const deviceZ = pixelInputs.deviceZ(pixelPosX, pixelPosY).toVar();
            const isValid =
                pixelInputs.isPixelValid !== undefined
                    ? pixelInputs.isPixelValid(pixelPosX, pixelPosY, deviceZ)
                    : deviceZ.greaterThan(0.0);

            If(isValid, () => {
                const worldNormal: INodeVec3 = hasNormals
                    ? (() => {
                          const normal: TslNode = pixelInputs.worldNormal!(
                              pixelPosX,
                              pixelPosY
                          ) as TslNode;
                          return { x: normal.x, y: normal.y, z: normal.z };
                      })()
                    : {
                          x: uint(0).toFloat(),
                          y: uint(0).toFloat(),
                          z: uint(0).toFloat()
                      };

                // bCullBackfacingPixels: no normal buffer => the CVar is equivalent to 0.
                const cullEnabled = hasNormals
                    ? uniforms.bCullBackfacingPixels.notEqual(uint(0))
                    : falseBool;
                const isSubsurfaceModel =
                    pixelInputs.isSubsurfaceModel !== undefined
                        ? pixelInputs.isSubsurfaceModel(pixelPosX, pixelPosY)
                        : falseBool;
                const bBackfaceCull = cullEnabled.and(isSubsurfaceModel.not());
                const bIsFirstPersonPixel =
                    pixelInputs.isFirstPerson !== undefined
                        ? pixelInputs.isFirstPerson(pixelPosX, pixelPosY)
                        : falseBool;

                // InitPositionData + SvPositionToTranslatedWorld (.usf:301-312, :470).
                const sceneDepth = convertFromDeviceZ(uniforms, deviceZ);
                const svX = pixelPosX.toFloat().add(0.5);
                const svY = pixelPosY.toFloat().add(0.5);
                const translatedWorldPosition = svPositionToTranslatedWorld(
                    uniforms,
                    svX,
                    svY,
                    deviceZ
                );

                // Dither pattern for page dilation (.usf:480-486).
                const dilationDitherX = select(
                    groupIndex.bitAnd(uint(1)).notEqual(uint(0)),
                    1.0,
                    -1.0
                ).toVar();
                const dilationDitherY = select(
                    groupIndex.bitAnd(uint(2)).notEqual(uint(0)),
                    1.0,
                    -1.0
                ).toVar();

                // First-person / DOF biases (.usf:488-498).
                const primaryExtraBias = select(
                    bIsFirstPersonPixel,
                    uniforms.firstPersonPixelRequestBias,
                    0.0
                )
                    .add(calculateResolutionBiasFromDepthOfField(sceneDepth))
                    .toVar();
                const primaryMinLevelClamp = select(
                    bIsFirstPersonPixel,
                    uniforms.firstPersonPixelRequestLevelClamp,
                    int(-10000)
                ).toVar();

                const bUsePageDilation =
                    uniforms.pageDilationBorderSizeDirectional.greaterThan(0.0);
                const pageDilationOffsetX =
                    uniforms.pageDilationBorderSizeDirectional.mul(dilationDitherX);
                const pageDilationOffsetY =
                    uniforms.pageDilationBorderSizeDirectional.mul(dilationDitherY);

                // for (uint Index = 0; Index < VirtualShadowMap.DirectionalLightIdCount; ++Index)
                // (.usf:504-544).
                vsmLoop(
                    {
                        start: uint(0),
                        end: uniforms.directionalLightIdCount,
                        type: "uint",
                        name: "lightIndex"
                    },
                    ({ lightIndex }) => {
                        const virtualShadowMapId = directionalLightIds.element(lightIndex).toVar();
                        const flags = projection
                            .word(virtualShadowMapId, VSM_PSD_DECODE_OFFSET_FLAGS)
                            .toVar();
                        const lightDirection = projection.vec3(
                            virtualShadowMapId,
                            VSM_PSD_DECODE_OFFSET_LIGHT_DIRECTION
                        );
                        const lightSourceRadius = projection.float(
                            virtualShadowMapId,
                            VSM_PSD_DECODE_OFFSET_LIGHT_SOURCE_RADIUS
                        );
                        const bIsFirstPersonShadowMap = flags
                            .bitAnd(uint(VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW))
                            .notEqual(uint(0));

                        const backface = hasNormals
                            ? bBackfaceCull.and(
                                  VirtualShadowMapPageMarkingEmitter.isBackfaceToDirectionalLight(
                                      worldNormal,
                                      lightDirection,
                                      lightSourceRadius
                                  )
                              )
                            : falseBool;
                        const firstPersonBlocked = bIsFirstPersonPixel.and(
                            bIsFirstPersonShadowMap.or(bMarkFirstPersonPixels.not())
                        );
                        const bMarkPrimary = backface.not().and(firstPersonBlocked.not());

                        If(bMarkPrimary, () => {
                            emitter.markPageDirectional(
                                virtualShadowMapId,
                                translatedWorldPosition,
                                bUsePageDilation,
                                pageDilationOffsetX,
                                pageDilationOffsetY,
                                primaryExtraBias,
                                primaryMinLevelClamp
                            );
                        });

                        // TODO(vsm-deferred): water / translucency depth marks (.usf:530-543).
                    }
                );

                // TODO(vsm-deferred): local lights (.usf:547-614).
            });
        });
    };

    const normalKernel = Fn(() => {
        const global: TslNode = globalId;
        const local: TslNode = localId;
        const dispatchThreadX: TslNode = global.x;
        const dispatchThreadY: TslNode = global.y;
        // SV_GroupIndex = GroupThreadId.x + GroupThreadId.y * SLW_TILE_SIZE_XY.
        const groupIndex: TslNode = local.y.shiftLeft(uint(3)).bitOr(local.x);
        emitPixelThread(dispatchThreadX, dispatchThreadY, groupIndex);
    })().computeKernel([VSM_PAGE_MARKING_GROUP_SIZE_XY, VSM_PAGE_MARKING_GROUP_SIZE_XY, 1]);

    const serialKernel = Fn(() => {
        vsmLoop(
            {
                start: uint(0),
                end: uniforms.totalSerialThreads,
                type: "uint",
                name: "linearThread"
            },
            ({ linearThread }) => {
                const groupLinear = linearThread.shiftRight(uint(6)).toVar();
                const groupIndex = linearThread.bitAnd(uint(63)).toVar();
                const groupX = groupLinear.mod(uniforms.gridSizeX).toVar();
                const groupY = groupLinear.div(uniforms.gridSizeX).toVar();
                const dispatchThreadX = groupX
                    .mul(uint(VSM_PAGE_MARKING_GROUP_SIZE_XY))
                    .add(groupIndex.bitAnd(uint(7)))
                    .toVar();
                const dispatchThreadY = groupY
                    .mul(uint(VSM_PAGE_MARKING_GROUP_SIZE_XY))
                    .add(groupIndex.shiftRight(uint(3)))
                    .toVar();
                emitPixelThread(dispatchThreadX, dispatchThreadY, groupIndex);
            }
        );
    })().computeKernel([1, 1, 1]);

    return {
        normal: {
            kernel: normalKernel,
            dispatch: [gridSizeX, gridSizeY, 1],
            serial: false
        },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true }
    };
}

/**
 * Test-only entry point (not a UE kernel): calls `MarkPage` with an injected mip level through a
 * uniform, so the mip-dependent `CalcLevelDimsTexels` math is exercised on the GPU.
 *
 * Directional lights always pass mip 0 (VirtualShadowMapPageMarking.ush:152); local lights pass a
 * computed mip (`.ush:172`, deferred in this phase). This entry reuses the same `markPage`
 * statement emitter, the same view matrix and the same depth input as the UE kernels; it only
 * replaces `MarkPageDirectional`'s clipmap level selection with a direct handle + mip.
 */
export function createMarkPageAtMipKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapPageMarkingKernelUniforms,
    virtualShadowMapId: number,
    mipLevel: number,
    pixelInputs: IVirtualShadowMapPageMarkingGpuPixelInputs
): IGeneratePageFlagsFromPixelsKernels {
    const emitter = new VirtualShadowMapPageMarkingEmitter(buffers, uniforms);
    const viewSizeX = uniforms.viewSizeX.value as number;
    const viewSizeY = uniforms.viewSizeY.value as number;
    const strideX = uniforms.pixelStrideX.value as number;
    const strideY = uniforms.pixelStrideY.value as number;
    validatePixelStride(strideX, "X");
    validatePixelStride(strideY, "Y");
    const gridSizeX = Math.ceil(Math.ceil(viewSizeX / strideX) / VSM_PAGE_MARKING_GROUP_SIZE_XY);
    const gridSizeY = Math.ceil(Math.ceil(viewSizeY / strideY) / VSM_PAGE_MARKING_GROUP_SIZE_XY);
    uniforms.gridSizeX.value = gridSizeX;
    uniforms.gridSizeY.value = gridSizeY;
    uniforms.totalSerialThreads.value = gridSizeX * gridSizeY * VSM_PAGE_MARKING_THREADS_PER_GROUP;

    const mipLevelNode = uniform(mipLevel, "uint");
    const handleId = uint(virtualShadowMapId);
    const falseBool = uint(0).notEqual(uint(0));

    const emitPixelThread = (dispatchThreadX: TslNode, dispatchThreadY: TslNode): void => {
        const pixelPosX = dispatchThreadX
            .mul(uniforms.pixelStrideX)
            .add(uniforms.viewRectMinX)
            .toVar();
        const pixelPosY = dispatchThreadY
            .mul(uniforms.pixelStrideY)
            .add(uniforms.viewRectMinY)
            .toVar();
        const inViewRect = pixelPosX
            .lessThan(uniforms.viewRectMinX.add(uniforms.viewSizeX))
            .and(pixelPosY.lessThan(uniforms.viewRectMinY.add(uniforms.viewSizeY)));
        If(inViewRect, () => {
            const deviceZ = pixelInputs.deviceZ(pixelPosX, pixelPosY).toVar();
            const isValid =
                pixelInputs.isPixelValid !== undefined
                    ? pixelInputs.isPixelValid(pixelPosX, pixelPosY, deviceZ)
                    : deviceZ.greaterThan(0.0);
            If(isValid, () => {
                const translatedWorldPosition = svPositionToTranslatedWorld(
                    uniforms,
                    pixelPosX.toFloat().add(0.5),
                    pixelPosY.toFloat().add(0.5),
                    deviceZ
                );
                emitter.markPage(
                    handleId,
                    mipLevelNode,
                    translatedWorldPosition,
                    falseBool,
                    0.0,
                    0.0
                );
            });
        });
    };

    const normalKernel = Fn(() => {
        const global: TslNode = globalId;
        emitPixelThread(global.x, global.y);
    })().computeKernel([VSM_PAGE_MARKING_GROUP_SIZE_XY, VSM_PAGE_MARKING_GROUP_SIZE_XY, 1]);

    const serialKernel = Fn(() => {
        vsmLoop(
            {
                start: uint(0),
                end: uniforms.totalSerialThreads,
                type: "uint",
                name: "linearThread"
            },
            ({ linearThread }) => {
                const groupLinear = linearThread.shiftRight(uint(6)).toVar();
                const groupX = groupLinear.mod(uniforms.gridSizeX).toVar();
                const groupY = groupLinear.div(uniforms.gridSizeX).toVar();
                const groupIndex = linearThread.bitAnd(uint(63));
                const dispatchThreadX = groupX
                    .mul(uint(VSM_PAGE_MARKING_GROUP_SIZE_XY))
                    .add(groupIndex.bitAnd(uint(7)))
                    .toVar();
                const dispatchThreadY = groupY
                    .mul(uint(VSM_PAGE_MARKING_GROUP_SIZE_XY))
                    .add(groupIndex.shiftRight(uint(3)))
                    .toVar();
                emitPixelThread(dispatchThreadX, dispatchThreadY);
            }
        );
    })().computeKernel([1, 1, 1]);

    return {
        normal: {
            kernel: normalKernel,
            dispatch: [gridSizeX, gridSizeY, 1],
            serial: false
        },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true }
    };
}

// ---------------------------------------------------------------------------------------------
// MarkCoarsePages
// ---------------------------------------------------------------------------------------------

/**
 * `MarkCoarsePages` (VirtualShadowMapPageMarking.usf:800-873), directional branch.
 *
 * Contract: `vsmIds` is the complete, ordered thread -> full-map VSM id mapping. Thread
 * `threadId` in `[0, NumFullShadowMaps)` processes `vsmIds[threadId]`. When the buffer is the
 * full enumeration of the active full maps (in any order), this is bit-equivalent to UE's
 * contiguous `VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + [0, NumFullShadowMaps)` range (design decision;
 * flywave's id pool is not contiguous). Single-page / distant lights are `TODO(vsm-deferred)`.
 */
export function createMarkCoarsePagesKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapPageMarkingKernelUniforms,
    virtualShadowMapIds: TslNode,
    numFullShadowMaps: number,
    numSinglePageShadowMaps: number
): IMarkCoarsePagesKernels {
    const emitter = new VirtualShadowMapPageMarkingEmitter(buffers, uniforms);
    const projection = createProjectionReader(
        buffers.views("projectionData").ro,
        uniform(VSM_PSD_STRIDE_WORDS, "uint")
    );
    uniforms.numFullShadowMaps.value = numFullShadowMaps;
    uniforms.numSinglePageShadowMaps.value = numSinglePageShadowMaps;

    const emitThread = (dispatchThreadId: TslNode): void => {
        const numShadowMaps = uniforms.numFullShadowMaps.add(uniforms.numSinglePageShadowMaps);
        If(dispatchThreadId.lessThan(numShadowMaps), () => {
            const isFullShadowMap = dispatchThreadId.lessThan(uniforms.numFullShadowMaps);
            const singlePageId = dispatchThreadId.sub(uniforms.numFullShadowMaps).toVar();
            const isSinglePageInRange = singlePageId.lessThan(uniforms.numSinglePageShadowMaps);
            If(isFullShadowMap.or(isSinglePageInRange), () => {
                const virtualShadowMapId = select(
                    isFullShadowMap,
                    virtualShadowMapIds.element(dispatchThreadId),
                    singlePageId
                ).toVar();
                const flags = projection
                    .word(virtualShadowMapId, VSM_PSD_DECODE_OFFSET_FLAGS)
                    .toVar();
                const bUnreferenced = flags
                    .bitAnd(uint(VSM_PROJ_FLAG_UNREFERENCED))
                    .notEqual(uint(0));
                const isDirectional = projection
                    .word(virtualShadowMapId, VSM_PSD_DECODE_OFFSET_LIGHT_TYPE)
                    .equal(uint(LightType_Directional));
                const bIsCoarseClipLevel = flags
                    .bitAnd(uint(VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL))
                    .notEqual(uint(0));

                If(bUnreferenced, () => {
                    // Don't mark any pages for lights not referenced this render (.usf:824-827).
                }).Else(() => {
                    If(isDirectional, () => {
                        If(bIsCoarseClipLevel, () => {
                            // (.usf:838-849)
                            const origin = projection.vec3(
                                virtualShadowMapId,
                                VSM_PSD_DECODE_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET
                            );
                            const uvz = transformRowVector4(
                                projection.matrix(
                                    virtualShadowMapId,
                                    VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV
                                ),
                                origin,
                                1.0
                            );
                            const virtualTexelAddressFloatX = uvz[0]
                                .mul(VSM_VIRTUAL_MAX_RESOLUTION_XY)
                                .toVar();
                            const virtualTexelAddressFloatY = uvz[1]
                                .mul(VSM_VIRTUAL_MAX_RESOLUTION_XY)
                                .toVar();
                            const pageAddressFloatX = virtualTexelAddressFloatX
                                .mul(VSM_INV_PAGE_SIZE)
                                .toVar();
                            const pageAddressFloatY = virtualTexelAddressFloatY
                                .mul(VSM_INV_PAGE_SIZE)
                                .toVar();
                            const pageAddressLowX = pageAddressFloatX
                                .sub(0.5)
                                .floor()
                                .toInt()
                                .toUint()
                                .toVar();
                            const pageAddressLowY = pageAddressFloatY
                                .sub(0.5)
                                .floor()
                                .toInt()
                                .toUint()
                                .toVar();
                            const pageAddressHighX = pageAddressFloatX
                                .sub(0.5)
                                .ceil()
                                .toInt()
                                .toUint()
                                .toVar();
                            const pageAddressHighY = pageAddressFloatY
                                .sub(0.5)
                                .ceil()
                                .toInt()
                                .toUint()
                                .toVar();

                            const markCoarsePage = (
                                pageAddressX: TslNode,
                                pageAddressY: TslNode
                            ) => {
                                const pageOffset = emitter.calcPageOffset(
                                    virtualShadowMapId,
                                    uint(0),
                                    pageAddressX,
                                    pageAddressY
                                );
                                emitter.markPageAddress(
                                    pageOffset.x,
                                    pageOffset.y,
                                    VSM_PAGE_FLAGS_COARSE
                                );
                            };
                            markCoarsePage(pageAddressLowX, pageAddressLowY);
                            markCoarsePage(pageAddressLowX, pageAddressHighY);
                            markCoarsePage(pageAddressHighX, pageAddressLowY);
                            markCoarsePage(pageAddressHighX, pageAddressHighY);

                            // TODO(vsm-deferred): MarkFullPageReceiverMask (.usf:851-858).
                        });
                    }).Else(() => {
                        // TODO(vsm-deferred): local / distant light coarse page (.usf:861-872).
                    });
                });
            });
        });
    };

    const normalKernel = Fn(() => {
        const global: TslNode = globalId;
        const dispatchThreadId: TslNode = global.x;
        emitThread(dispatchThreadId);
    })().computeKernel([VSM_MARK_COARSE_PAGES_GROUP_X, 1, 1]);

    const serialKernel = Fn(() => {
        vsmLoop(
            {
                start: uint(0),
                end: uniforms.numFullShadowMaps.add(uniforms.numSinglePageShadowMaps),
                type: "uint",
                name: "threadId"
            },
            ({ threadId }) => {
                emitThread(threadId);
            }
        );
    })().computeKernel([1, 1, 1]);

    return {
        normal: {
            kernel: normalKernel,
            dispatch: getMarkCoarsePagesDispatch(numFullShadowMaps, numSinglePageShadowMaps),
            serial: false
        },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1], serial: true }
    };
}
