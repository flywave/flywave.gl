/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Shared scenarios for the Virtual Shadow Map page-marking twin and GPU differential tests.
 *
 * Both sides consume exactly the same inputs:
 *   - one `IVirtualShadowMapPageMarkingViewData` record;
 *   - one packed `ArrayBuffer` of 368-byte `FVirtualShadowMapProjectionShaderData` entries
 *     (produced by the phase-1 `VirtualShadowMapClipmap` for the integration cases, authored
 *     directly for the hand-computed cases);
 *   - the `DirectionalLightIds` and `VirtualShadowMapIds` lists;
 *   - one `Float32Array` of device-Z values (the GPU reads it through a depth32float texture or
 *     through a float storage buffer; the twin reads the same values).
 */

import { select } from "three/tsl";
import { type Node } from "three/webgpu";

import { type VirtualShadowMapGpuBuffers } from "../../src/composing/vsm/gpu/VirtualShadowMapGpuBuffers";
import { type IVirtualShadowMapGpuLayout } from "../../src/composing/vsm/gpu/VirtualShadowMapGpuLayout";
import { type IVirtualShadowMapPageMarkingViewData } from "../../src/composing/vsm/gpu/VirtualShadowMapPageMarkingKernels";
import { VirtualShadowMapPageManagementState } from "../../src/composing/vsm/reference/VirtualShadowMapPageManagementState";
import {
    type IVirtualShadowMapPageMarkingWrite,
    createVirtualShadowMapPageMarkingTwinContext,
    generatePageFlagsFromPixels,
    markCoarsePages,
    VSM_PAGE_FLAGS_COARSE,
    VSM_PAGE_FLAGS_PIXEL
} from "../../src/composing/vsm/reference/VirtualShadowMapPageMarkingReference";
import { type IVirtualShadowMapPageManagementLayoutOptions } from "../../src/composing/vsm/reference/VirtualShadowMapPageTableAccess";
import { Matrix } from "../../src/composing/vsm/ue-math/Matrix";
import { FLT_MAX } from "../../src/composing/vsm/ue-math/UnrealMathUtility";
import { type Vector } from "../../src/composing/vsm/ue-math/Vector";
import { PackClipmapLevelAndCount } from "../../src/composing/vsm/VirtualShadowMapClipmap";
import { VSM_PSD_STRIDE } from "../../src/composing/vsm/VirtualShadowMapDefinitions";
import {
    type VirtualShadowMapProjectionShaderData,
    LightType_Directional,
    packVirtualShadowMapProjectionShaderData
} from "../../src/composing/vsm/VirtualShadowMapProjectionData";

/** A `float32` copy of a number. */
function f32(value: number): number {
    return Math.fround(value);
}

/**
 * A depth field used by both sides; the arguments are fragment coordinates (pixel + 0.5), i.e.
 * the value of `screenCoordinate.xy` in the depth-rendering material.
 */
export interface IMarkingDepthField {
    /** Value at the fragment coordinate (pixel + 0.5). */
    evaluate(fx: number, fy: number): number;
    /** GPU expression with the same value (required by the depth-texture variant). */
    tsl?(fx: unknown, fy: unknown): unknown;
}

/** Constant depth field (all pixels see the same device Z). */
export function createFlatDepthField(deviceZ: number): IMarkingDepthField {
    const value = f32(deviceZ);
    return { evaluate: () => value, tsl: () => value };
}

/**
 * Step field: `select(fx < split, nearValue, farValue)`. Both branches are exact float32
 * constants, so the rendered `depth32float` texture and the CPU twin agree bit for bit without
 * relying on float matrix/level math.
 */
export function createStepDepthField(
    split: number,
    nearValue: number,
    farValue: number
): IMarkingDepthField {
    const splitValue = f32(split);
    const near = f32(nearValue);
    const far = f32(farValue);
    return {
        evaluate: (fx: number) => (fx < splitValue ? near : far),
        tsl: (fx: unknown) =>
            select(
                (fx as { lessThan(value: number): Node<"bool"> }).lessThan(splitValue),
                near,
                far
            )
    };
}

/** A `deviceZ = clamp(a + b*fx + c*fy, 0, 1)` field (storage variant; seeded as float32). */
export function createLinearDepthField(a: number, b: number, c: number): IMarkingDepthField {
    const af = f32(a);
    const bf = f32(b);
    const cf = f32(c);
    return {
        evaluate: (fx: number, fy: number) => {
            const value = f32(f32(f32(af + f32(bf * fx)) + f32(cf * fy)));
            return Math.min(Math.max(value, 0), 1);
        }
    };
}

/** The CPU twin's pixel inputs from a device-Z array. */
export function createTwinPixelInputs(
    depth: Float32Array,
    width: number,
    normals?: Float32Array | null
): {
    deviceZAt: (x: number, y: number) => number;
    worldNormalAt?: (x: number, y: number) => Vector;
    isFirstPersonAt?: (x: number, y: number) => boolean;
} {
    return {
        deviceZAt: (x: number, y: number) => depth[y * width + x],
        worldNormalAt:
            normals === undefined || normals === null
                ? undefined
                : (x: number, y: number) => {
                      const index = (y * width + x) * 3;
                      return {
                          X: normals[index],
                          Y: normals[index + 1],
                          Z: normals[index + 2]
                      };
                  }
    };
}

/** An orthographic shadow projection: `u = x * scaleU + originU; v = y * scaleV + originV`. */
export function makeShadowUVMatrix(
    scaleU: number,
    scaleV: number,
    originU: number,
    originV: number
): Matrix {
    return new Matrix([
        [f32(scaleU), 0, 0, 0],
        [0, f32(scaleV), 0, 0],
        [0, 0, 0, 0],
        [f32(originU), f32(originV), 0, 1]
    ]);
}

/** Options of {@link makeSyntheticProjectionData}. */
export interface ISyntheticProjectionOptions {
    /** Absolute clipmap level of *this* entry (can be negative). */
    clipmapLevel: number;
    /** Level index relative to the base entry. */
    clipmapIndex: number;
    /** `ClipmapLevelCountRemaining` of this entry. */
    clipmapLevelCountRemaining: number;
    uvMatrix: Matrix;
    originOffset?: Vector;
    preViewTranslation?: Vector;
    resolutionLodBias?: number;
    flags?: number;
    lightDirection?: Vector;
    lightSourceRadius?: number;
    lightType?: number;
    /** Override the packed ClipmapLevel field, e.g. `0xFFFFFFFF` for the "not a clipmap" path. */
    packedClipmapLevel?: number;
}

/**
 * Authors one `FVirtualShadowMapProjectionShaderData`. Fields the directional marking path does
 * not read are filled with the same values the clipmap would produce (identity matrices etc.) so
 * the packed entry stays a valid 368-byte record.
 */
export function makeSyntheticProjectionData(
    options: ISyntheticProjectionOptions
): VirtualShadowMapProjectionShaderData {
    const preViewTranslation = options.preViewTranslation ?? { X: 0, Y: 0, Z: 0 };
    const high = {
        X: f32(preViewTranslation.X),
        Y: f32(preViewTranslation.Y),
        Z: f32(preViewTranslation.Z)
    };
    const low = {
        X: f32(preViewTranslation.X - high.X),
        Y: f32(preViewTranslation.Y - high.Y),
        Z: f32(preViewTranslation.Z - high.Z)
    };
    const firstLevel = options.clipmapLevel - options.clipmapIndex;
    return {
        ShadowViewToClipMatrix: Matrix.identity(),
        TranslatedWorldToShadowUVMatrix: options.uvMatrix,
        ShadowUVToTranslatedWorldMatrix: Matrix.identity(),
        TranslatedWorldToShadowUVNormalMatrix: Matrix.identity(),
        LightDirection: options.lightDirection ?? { X: 0, Y: 0, Z: 1 },
        LightType: options.lightType ?? LightType_Directional,
        PreViewTranslationHigh: high,
        LightRadius: 0,
        PreViewTranslationLow: low,
        ResolutionLodBias: f32(options.resolutionLodBias ?? 0),
        ClipmapWorldOriginOffset: options.originOffset ?? { X: 0, Y: 0, Z: 0 },
        LightSourceRadius: f32(options.lightSourceRadius ?? 0),
        ClipmapCornerRelativeOffset: { X: 0, Y: 0 },
        ClipmapLevel_ClipmapLevelCountRemaining:
            options.packedClipmapLevel ??
            PackClipmapLevelAndCount(
                firstLevel,
                options.clipmapIndex,
                options.clipmapLevelCountRemaining
            ),
        PackedCullingViewId: 0,
        Flags: options.flags ?? 0,
        ClipmapLevelWPODistanceDisableThresholdSquared: 0,
        TexelDitherScale: 0,
        MinMipLevel: 0,
        LightId: 0,
        DynamicDepthCullRange: { X: 0, Y: FLT_MAX }
    };
}

/** Options of {@link makeMarkingView}. */
export interface IMarkingViewOptions {
    width: number;
    height: number;
    viewRectMin?: readonly [number, number];
    pixelStride?: readonly [number, number];
    /** Row-major `FMatrix44f`. */
    svPositionToTranslatedWorld: readonly number[];
    invDeviceZToWorldZTransform?: readonly [number, number, number, number];
    pageDilationBorderSizeDirectional?: number;
    bCullBackfacingPixels?: boolean;
    globalResolutionLodBias?: number;
    primaryViewPreViewTranslation?: Vector;
    firstPersonPixelRequestBias?: number;
    firstPersonPixelRequestLevelClamp?: number;
    dofBiasStrength?: number;
}

/** Builds the view record shared by the twin and the kernels. */
export function makeMarkingView(
    options: IMarkingViewOptions
): IVirtualShadowMapPageMarkingViewData {
    const translation = options.primaryViewPreViewTranslation ?? { X: 0, Y: 0, Z: 0 };
    return {
        ViewRectMin: [options.viewRectMin?.[0] ?? 0, options.viewRectMin?.[1] ?? 0],
        ViewSize: [options.width, options.height],
        SVPositionToTranslatedWorld: options.svPositionToTranslatedWorld.map(value => f32(value)),
        InvDeviceZToWorldZTransform: (options.invDeviceZToWorldZTransform ?? [1, 0, 0, 1]).map(
            value => f32(value)
        ) as [number, number, number, number],
        PageMarkingPixelStride: [options.pixelStride?.[0] ?? 1, options.pixelStride?.[1] ?? 1],
        PageDilationBorderSizeDirectional: f32(options.pageDilationBorderSizeDirectional ?? 0),
        bCullBackfacingPixels: options.bCullBackfacingPixels ?? false,
        GlobalResolutionLodBias: f32(options.globalResolutionLodBias ?? 0),
        PrimaryViewPreViewTranslationHigh: [
            f32(translation.X),
            f32(translation.Y),
            f32(translation.Z)
        ],
        PrimaryViewPreViewTranslationLow: [0, 0, 0],
        FirstPersonPixelRequestBias: f32(options.firstPersonPixelRequestBias ?? 2),
        FirstPersonPixelRequestLevelClamp: options.firstPersonPixelRequestLevelClamp ?? 8,
        DOFBiasStrength: f32(options.dofBiasStrength ?? 0)
    };
}

/** The page-management state used by the twin (no 128 MiB physical page pool). */
export function createMarkingTwinState(
    options: IVirtualShadowMapPageManagementLayoutOptions & {
        numFullShadowMaps?: number;
    }
): VirtualShadowMapPageManagementState {
    return new VirtualShadowMapPageManagementState({
        ...options,
        numFullShadowMaps: options.numFullShadowMaps ?? 1,
        allocatePhysicalPagePool: false
    });
}

/** Packs `entries` into the exact GPU/twin byte layout (368 bytes per slot). */
export function packMarkingProjectionData(
    entries: Map<number, VirtualShadowMapProjectionShaderData>
): ArrayBuffer {
    let maxId = 0;
    for (const id of entries.keys()) maxId = Math.max(maxId, id);
    const buffer = new ArrayBuffer((maxId + 1) * VSM_PSD_STRIDE);
    const bytes = new Uint8Array(buffer);
    for (const [id, data] of entries) {
        bytes.set(
            new Uint8Array(packVirtualShadowMapProjectionShaderData(data)),
            id * VSM_PSD_STRIDE
        );
    }
    return buffer;
}

/** One result of a twin run. */
export interface IMarkingTwinResult {
    pageRequestFlags: Uint32Array;
    writes: IVirtualShadowMapPageMarkingWrite[];
}

/**
 * Runs the twin on a fresh state. `coarseFirst` mirrors the UE pass order
 * (VirtualShadowMapArray.cpp:3023-3048: MarkCoarsePages must run before the pixel pass).
 */
export function runMarkingTwin(options: {
    state: VirtualShadowMapPageManagementState;
    projectionData: ArrayBuffer;
    view: IVirtualShadowMapPageMarkingViewData;
    depth: Float32Array;
    width: number;
    normals?: Float32Array | null;
    directionalLightIds: readonly number[];
    virtualShadowMapIds: readonly number[];
    numFullShadowMaps: number;
    numSinglePageShadowMaps?: number;
    coarseFirst?: boolean;
    firstPerson?: boolean;
}): IMarkingTwinResult {
    const writes: IVirtualShadowMapPageMarkingWrite[] = [];
    options.state.pageRequestFlags.fill(0);
    const context = createVirtualShadowMapPageMarkingTwinContext(
        options.state,
        options.projectionData,
        options.view,
        writes
    );
    const pixels = createTwinPixelInputs(options.depth, options.width, options.normals);
    if (options.firstPerson === true) {
        pixels.isFirstPersonAt = () => true;
    }
    const numSinglePageShadowMaps = options.numSinglePageShadowMaps ?? 0;
    const coarse = () => {
        markCoarsePages(
            context,
            options.numFullShadowMaps,
            numSinglePageShadowMaps,
            options.virtualShadowMapIds,
            0
        );
    };
    const pixelsAndLights = () => {
        generatePageFlagsFromPixels(context, pixels, options.directionalLightIds);
    };
    if (options.coarseFirst ?? true) {
        coarse();
        pixelsAndLights();
    } else {
        pixelsAndLights();
        coarse();
    }
    return { pageRequestFlags: options.state.pageRequestFlags, writes };
}

/**
 * Layout options shared by every page-marking scenario: one page table per atlas row keeps the
 * atlas small while still exercising the `FullId & RowMask` / `>> RowShift` addressing.
 */
export function markingLayoutOptions(
    numFullShadowMaps: number,
    pageTableEntriesPerRow = 1
): IVirtualShadowMapPageManagementLayoutOptions & { numFullShadowMaps: number } {
    return {
        maxPhysicalPages: 36,
        physicalPoolTextureWidth: 4 * 128,
        pageTableEntriesPerRow,
        numFullShadowMaps
    };
}

/** Seeds the page-management GPU buffers from a scenario. */
export function seedMarkingGpuBuffers(
    buffers: VirtualShadowMapGpuBuffers,
    scenario: {
        projectionEntries: Map<number, VirtualShadowMapProjectionShaderData>;
        virtualShadowMapIds: readonly number[];
    }
): void {
    for (const [id, data] of scenario.projectionEntries) {
        buffers.seedProjectionData(id, packVirtualShadowMapProjectionShaderData(data));
    }
    const ids = new Uint32Array(scenario.virtualShadowMapIds.length);
    for (let i = 0; i < ids.length; ++i) ids[i] = scenario.virtualShadowMapIds[i] >>> 0;
    buffers.seed("vsmIds", ids);
}

/** Coarse-page flags and pixel-page flags, re-exported for hand-computed expectations. */
export const VSM_MARKING_FLAGS_COARSE = VSM_PAGE_FLAGS_COARSE;
export const VSM_MARKING_FLAGS_PIXEL = VSM_PAGE_FLAGS_PIXEL;

/** Re-exported so the GPU tests can name the layout type without another import. */
export type IMarkingGpuLayout = IVirtualShadowMapGpuLayout;
