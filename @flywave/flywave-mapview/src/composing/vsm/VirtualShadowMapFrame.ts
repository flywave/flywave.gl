/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Boundary adapter between the flywave main view (metric world, RTE camera) and the UE virtual
 * shadow map frame inputs (centimetre world, translated-world matrices).
 *
 * UE sources (5.8.4):
 *   - Engine/Source/Runtime/Engine/Private/SceneView.cpp:2638-2662
 *       `SVPositionToTranslatedWorld = FMatrix(SV scale/bias) * ClipToTranslatedWorld`
 *   - Engine/Source/Runtime/Engine/Private/SceneView.cpp:498-565
 *       `CreateInvDeviceZToWorldZTransform` (perspective branch, reversed-Z A == 0)
 *   - Engine/Source/Runtime/Engine/Private/SceneView.cpp:666-758
 *       `FViewMatrices::Init` (PreViewTranslation = -ViewOrigin)
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.cpp:3086-3087
 *       `FMath::Clamp(PageMarkingPixelStrideX/Y, 1, 128)`
 *   - Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.cpp:3051-3080
 *       the remaining `FBaseGeneratePageFlagsParameters` inputs
 *
 * DESIGN DECISION (boundary conversion, pinned by the numeric test in
 * `test/vsm-gpu/VirtualShadowMapGpuFrameTest.ts`):
 *   - flywave world units are metres; UE's VSM clipmap levels are absolute powers of two in
 *     centimetres (`GetLevelRadius(6) == 128` UE units == 1.28 m). The adapter therefore scales
 *     *positions* by {@link VSM_UE_UNITS_PER_METER} (= 100) when they enter UE view space
 *     (`ViewOrigin`, `PreViewTranslation`, `SVPositionToTranslatedWorld`). Projection matrices are
 *     dimensionless and are passed through unchanged.
 *   - `ConvertFromDeviceZ` returns view-space Z in the units its projection was built with. The
 *     flywave projection is metric, so the value is metres; `r.Shadow.Virtual.MaxDOFResolutionBias`
 *     is 0 in this phase, so the DOF bias path never consumes it. If DOF lands, the projection must
 *     be rebuilt with centimetre near/far.
 *   - The depth source's projection (including any TAA jitter) is the only projection used here;
 *     `SVPositionToTranslatedWorld` and `InvDeviceZToWorldZTransform` are both derived from it so
 *     the marking pass reconstructs the exact world position that produced the depth sample.
 */

import { type IVirtualShadowMapPageMarkingViewData } from "./gpu/VirtualShadowMapPageMarkingKernels";
import { FDFVector3 } from "./ue-math/DoubleFloat";
import { Matrix } from "./ue-math/Matrix";
import { type Vector } from "./ue-math/Vector";
import {
    type VirtualShadowMapCvarLookup,
    GetVirtualShadowMapCvarBool,
    GetVirtualShadowMapCvarFloat,
    GetVirtualShadowMapCvarInt
} from "./VirtualShadowMapSettings";

/** `r.SceneDepthFudgeFactor` default (SceneView.cpp:53-58). */
export const VSM_SCENE_DEPTH_FUDGE_FACTOR = Math.fround(1e-13);

/** flywave metres -> UE centimetres (design decision, see the file header). */
export const VSM_UE_UNITS_PER_METER = 100;

/**
 * The flywave main view the VSM frame is built from. Matrices are UE's row-vector convention
 * (`v * M`).
 */
export interface IVirtualShadowMapFrameViewInput {
    /** Camera world position in flywave metres (double precision). */
    viewOrigin: Vector;
    /** World -> view rotation without translation (`FViewMatrices.TranslatedViewMatrix`). */
    worldToViewRotation: Matrix;
    /** View -> clip projection that produced the depth (TAA jitter included). */
    viewToClip: Matrix;
    /** Viewport size in pixels (`View.ViewRect.Size()`). */
    viewRectSize: readonly [number, number];
    /** True when the depth texture uses the reversed-Z convention (flywave does). */
    reversedDepthBuffer: boolean;
}

/** Options filled from the CVar snapshot. */
export interface IVirtualShadowMapPageMarkingViewOptions {
    cvarValues: VirtualShadowMapCvarLookup;
    /** `VirtualShadowMap.GlobalResolutionLodBias` (0 without dynamic resolution). */
    globalResolutionLodBias?: number;
    /** `DOFBiasStrength` (0 when DiaphragmDOF is disabled, the flywave configuration). */
    dofBiasStrength?: number;
}

/** `FMath::Clamp(PageMarkingPixelStrideX/Y, 1, 128)` (VirtualShadowMapArray.cpp:3086-3087). */
export function clampVirtualShadowMapPixelStride(value: number): number {
    const integer = Math.trunc(value);
    return Math.min(Math.max(integer, 1), 128);
}

/**
 * `FViewMatrices` for the main view in UE units: `ViewOrigin` and `PreViewTranslation` are scaled
 * to centimetres, the matrices stay dimensionless (see the file header). The returned pair is
 * exactly what `VirtualShadowMapClipmap` consumes as `CameraViewMatrices`.
 */
export function createVirtualShadowMapFrameViewMatrices(view: IVirtualShadowMapFrameViewInput): {
    viewOrigin: Vector;
    preViewTranslation: Vector;
    worldToViewRotation: Matrix;
    viewToClip: Matrix;
} {
    const viewOrigin: Vector = {
        X: view.viewOrigin.X * VSM_UE_UNITS_PER_METER,
        Y: view.viewOrigin.Y * VSM_UE_UNITS_PER_METER,
        Z: view.viewOrigin.Z * VSM_UE_UNITS_PER_METER
    };
    return {
        viewOrigin,
        preViewTranslation: { X: -viewOrigin.X, Y: -viewOrigin.Y, Z: -viewOrigin.Z },
        worldToViewRotation: view.worldToViewRotation,
        viewToClip: view.viewToClip
    };
}

/**
 * `CreateInvDeviceZToWorldZTransform` (SceneView.cpp:498-565). Only the perspective branch is
 * reachable for a flywave main view; the ortho branch is included for completeness because it is
 * four lines and keeps the function total.
 */
export function createInvDeviceZToWorldZTransform(
    viewToClip: Matrix
): [number, number, number, number] {
    const depthMul = viewToClip.M[2][2];
    const rawDepthAdd = viewToClip.M[3][2];
    const depthAdd = rawDepthAdd === 0 ? 1e-8 : rawDepthAdd;
    if (viewToClip.M[3][3] < 1.0) {
        // perspective: Z = 1 / (DeviceZ * (1/B) - (A/B - fudge))
        let subtractValue = depthMul / depthAdd;
        subtractValue -= VSM_SCENE_DEPTH_FUDGE_FACTOR;
        return [0.0, 0.0, 1.0 / depthAdd, subtractValue];
    }
    return [1.0 / viewToClip.M[2][2], -viewToClip.M[3][2] / viewToClip.M[2][2] + 1.0, 0.0, 1.0];
}

/**
 * Builds the `IVirtualShadowMapPageMarkingViewData` record of one frame.
 *
 * `SVPositionToTranslatedWorld` follows SceneView.cpp:2650-2662 exactly:
 *   `M = FMatrix(FPlane(Mx,0,0,0), FPlane(0,My,0,0), FPlane(0,0,1,0), FPlane(Ax,Ay,0,1)) *
 *        ClipToTranslatedWorld`
 * with `ClipToTranslatedWorld = ClipToView * InvTranslatedViewMatrix = inverse(ViewRotation *
 * ViewToClip)` and the final centimetre scale of the boundary decision applied on the right
 * (row-vector order: `v_sv * M * S`).
 */
export function createVirtualShadowMapPageMarkingViewData(
    view: IVirtualShadowMapFrameViewInput,
    options: IVirtualShadowMapPageMarkingViewOptions
): IVirtualShadowMapPageMarkingViewData {
    const [width, height] = view.viewRectSize;
    if (width <= 0 || height <= 0) {
        throw new Error(`Invalid view rect size ${width}x${height}`);
    }

    const pixelStrideX = clampVirtualShadowMapPixelStride(
        GetVirtualShadowMapCvarInt(options.cvarValues, "r.Shadow.Virtual.PageMarkingPixelStrideX")
    );
    const pixelStrideY = clampVirtualShadowMapPixelStride(
        GetVirtualShadowMapCvarInt(options.cvarValues, "r.Shadow.Virtual.PageMarkingPixelStrideY")
    );

    // ClipToTranslatedWorld = inverse(TranslatedWorldToClip) = inverse(ViewRotation * ViewToClip).
    const translatedWorldToClip = view.worldToViewRotation.multiply(view.viewToClip);
    const clipToTranslatedWorld = translatedWorldToClip.inverse();

    // SceneView.cpp:2652-2658 with ViewRectMin == (0,0).
    const mx = 2.0 / width;
    const my = -2.0 / height;
    const ax = -1.0;
    const ay = 1.0;
    const svPositionToClip = new Matrix([
        [mx, 0.0, 0.0, 0.0],
        [0.0, my, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [ax, ay, 0.0, 1.0]
    ]);
    const unitsPerMeter = new Matrix([
        [VSM_UE_UNITS_PER_METER, 0.0, 0.0, 0.0],
        [0.0, VSM_UE_UNITS_PER_METER, 0.0, 0.0],
        [0.0, 0.0, VSM_UE_UNITS_PER_METER, 0.0],
        [0.0, 0.0, 0.0, 1.0]
    ]);
    const svPositionToTranslatedWorld = svPositionToClip
        .multiply(clipToTranslatedWorld)
        .multiply(unitsPerMeter);

    const frameView = createVirtualShadowMapFrameViewMatrices(view);
    const preViewTranslation = new FDFVector3(frameView.preViewTranslation);

    return {
        ViewRectMin: [0, 0],
        ViewSize: [width, height],
        SVPositionToTranslatedWorld: svPositionToTranslatedWorld.M.flat().map(value =>
            Math.fround(value)
        ),
        InvDeviceZToWorldZTransform: createInvDeviceZToWorldZTransform(view.viewToClip).map(value =>
            Math.fround(value)
        ) as [number, number, number, number],
        PageMarkingPixelStride: [pixelStrideX, pixelStrideY],
        PageDilationBorderSizeDirectional: GetVirtualShadowMapCvarFloat(
            options.cvarValues,
            "r.Shadow.Virtual.PageDilationBorderSizeDirectional"
        ),
        // The flywave depth pre-pass has no normal buffer, so the kernel's `hasNormals` branch is
        // never taken and this CVar is equivalent to 0 (VirtualShadowMapPageMarkingKernels.ts:876).
        bCullBackfacingPixels: GetVirtualShadowMapCvarBool(
            options.cvarValues,
            "r.Shadow.Virtual.CullBackfacingPixels"
        ),
        GlobalResolutionLodBias: Math.fround(options.globalResolutionLodBias ?? 0),
        PrimaryViewPreViewTranslationHigh: [
            Math.fround(preViewTranslation.High.X),
            Math.fround(preViewTranslation.High.Y),
            Math.fround(preViewTranslation.High.Z)
        ],
        PrimaryViewPreViewTranslationLow: [
            Math.fround(preViewTranslation.Low.X),
            Math.fround(preViewTranslation.Low.Y),
            Math.fround(preViewTranslation.Low.Z)
        ],
        FirstPersonPixelRequestBias: GetVirtualShadowMapCvarFloat(
            options.cvarValues,
            "r.FirstPerson.Shadow.Virtual.Clipmap.PixelRequestBias"
        ),
        FirstPersonPixelRequestLevelClamp: GetVirtualShadowMapCvarInt(
            options.cvarValues,
            "r.FirstPerson.Shadow.Virtual.Clipmap.RequestMinLevelClamp"
        ),
        DOFBiasStrength: Math.fround(options.dofBiasStrength ?? 0)
    };
}

/**
 * Independent scalar reconstruction of `SvPositionToTranslatedWorld` from the same record the twin
 * consumes (Common.ush:1507-1512). Used by the numeric boundary test; it is the twin's own
 * arithmetic applied to a single position, not a second implementation of the adapter.
 */
export function svPositionToTranslatedWorld(
    view: IVirtualShadowMapPageMarkingViewData,
    svX: number,
    svY: number,
    svZ: number
): Vector {
    const m = view.SVPositionToTranslatedWorld;
    const out: number[] = [];
    for (let column = 0; column < 4; ++column) {
        let value = Math.fround(svX * m[column]);
        value = Math.fround(value + Math.fround(svY * m[4 + column]));
        value = Math.fround(value + Math.fround(svZ * m[8 + column]));
        value = Math.fround(value + m[12 + column]);
        out.push(value);
    }
    const w = out[3];
    return {
        X: Math.fround(out[0] / w),
        Y: Math.fround(out[1] / w),
        Z: Math.fround(out[2] / w)
    };
}

/**
 * Independent scalar `ConvertFromDeviceZ` (Common.ush:1373-1377) over the twin's view record.
 * Returns `sceneDepth` in the units of the adapter's projection (metres for flywave).
 */
export function convertFromDeviceZ(
    view: IVirtualShadowMapPageMarkingViewData,
    deviceZ: number
): number {
    const transform = view.InvDeviceZToWorldZTransform;
    const mul0 = Math.fround(deviceZ * transform[0]);
    const add1 = Math.fround(mul0 + transform[1]);
    const mul2 = Math.fround(deviceZ * transform[2]);
    const sub3 = Math.fround(mul2 - transform[3]);
    return Math.fround(add1 + Math.fround(1.0 / sub3));
}
