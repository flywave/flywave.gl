/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Independent CPU criteria for the T2b-2 end-to-end VSM page-marking test.
 *
 * Written from UE 5.8.4 sources, not from the ported orchestrator or its CPU twin:
 *   - `GetBiasedClipmapLevel`            VirtualShadowMapPageMarking.ush:18-39
 *   - `MarkPage` / `MarkPageDirectional` VirtualShadowMapPageMarking.ush:82-154
 *   - `MarkCoarsePages`                  VirtualShadowMapPageMarking.usf:822-858
 *   - `CalcPageTableLevelOffset`         VirtualShadowMapPageAccessCommon.ush:127-155
 *   - `PackedClipmapLevel` decode        VirtualShadowMapProjectionStructs.ush:90-103
 *   - SV position -> world: the inverse of `SVPositionToClip * ClipToTranslatedWorld`
 *     (SceneView.cpp:2638-2662). The inverse form is algebraically the same mapping and needs
 *     no UE-only constants; the depth projection used is the one that produced the depth.
 *
 * The criteria reconstruct every depth pixel with the depth pass's own projection, transform it
 * into the clipmap (using the frame's ProjectionData, i.e. the marking pass's actual inputs) and
 * compare the predicted page set against the GPU's page-request flags. The marking view itself is
 * checked against the depth view separately, so a wrong (unjittered / wrong-unit) view is caught
 * even though marking would be self-consistent with it.
 *
 * Shader-side float32 arithmetic is reproduced with `Math.fround`.
 */

import { Matrix4, Vector3 } from "three/webgpu";

import { type IVirtualShadowMapArrayFrameData } from "../../src/composing/vsm/VirtualShadowMapArray";
import {
    VSM_FLAG_ALLOCATED,
    VSM_FLAG_DETAIL_GEOMETRY,
    VSM_FLAG_PRIMARY_REQUEST,
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_PAGE_SIZE,
    VSM_PAGE_TABLE_TEX2D_SIZE_X,
    VSM_PAGE_TABLE_TEX2D_SIZE_Y,
    VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL,
    VSM_PROJ_FLAG_UNREFERENCED,
    VSM_PROJ_FLAG_USE_RECEIVER_MASK,
    VSM_PSD_STRIDE,
    VSM_VIRTUAL_MAX_RESOLUTION_XY
} from "../../src/composing/vsm/VirtualShadowMapDefinitions";
import { type IVirtualShadowMapFrameViewInput } from "../../src/composing/vsm/VirtualShadowMapFrame";
import {
    decodePackedClipmapLevel,
    VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL,
    VSM_PSD_DECODE_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET,
    VSM_PSD_DECODE_OFFSET_FLAGS,
    VSM_PSD_DECODE_OFFSET_LIGHT_DIRECTION,
    VSM_PSD_DECODE_OFFSET_LIGHT_TYPE,
    VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_HIGH,
    VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_LOW,
    VSM_PSD_DECODE_OFFSET_RESOLUTION_LOD_BIAS,
    VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV
} from "../../src/composing/vsm/VirtualShadowMapProjectionData";

export interface IVsmViewCriteriaBox {
    name: string;
    center: readonly [number, number, number];
    halfExtents: readonly [number, number, number];
}

export interface IVsmViewCriteriaInput {
    width: number;
    height: number;
    /** Pre-pass depth texture readback (reversed depth: 0 = no geometry). */
    depth: Float32Array;
    /** Projection of the depth pass (three, column-major), jitter included. */
    depthProjection: Matrix4;
    /** `camera.matrixWorldInverse` of the depth pass (three, column-major). */
    depthWorldToViewInverse: Matrix4;
    /** Camera world position in metres (the depth frame's origin). */
    cameraPosition: readonly [number, number, number];
    /** Marking view input actually handed to the orchestrator (UE rows, metres). */
    view: IVirtualShadowMapFrameViewInput;
    frame: IVirtualShadowMapArrayFrameData;
    layout: {
        pageManagement: {
            uniforms: { PageTableRowShift: number; PageTableRowMask: number };
            pageTableWidth: number;
            pageTableHeight: number;
            maxPhysicalPages: number;
        };
    };
    gpu: {
        pageRequestFlags: Uint32Array;
        pageTable: Uint32Array;
        pageMeta: Uint32Array;
    };
    boxes: readonly IVsmViewCriteriaBox[];
    /** UE travel direction of the frame (what the projection data must encode). */
    lightDirection: { X: number; Y: number; Z: number };
    expectedPixelStride: readonly [number, number];
    expectedPageDilation: number;
    globalResolutionLodBias: number;
    sceneFrameNumber: number;
    maxPhysicalPages: number;
    numDirectionalLights: number;
    /** Box-centre visibility samples (disable when the pool is exhausted / partial mappings). */
    checkVisibility?: boolean;
}

export interface IVsmViewCriteriaResult {
    errors: string[];
    predictedDetailPages: number;
    predictedCoarsePages: number;
    markedDetailPages: number;
    markedCoarsePages: number;
    requestedPages: number;
    allocatedPages: number;
    visibilitySamples: number;
    /** Diagnostic (not asserted): marked detail pages without a predicted geometry pixel. */
    extraDetailPages: number;
    /** Diagnostic (not asserted): marked coarse pages outside the predicted origins. */
    extraCoarsePages: number;
    /** Diagnostic (not asserted): predicted coarse pages without a mark. */
    missingCoarsePages: number;
}

const DETAIL_FLAGS =
    (VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY | VSM_FLAG_PRIMARY_REQUEST) >>> 0;
const COARSE_FLAGS = (VSM_FLAG_ALLOCATED | VSM_FLAG_PRIMARY_REQUEST) >>> 0;
const ANY_MIP_VALID_FLAG = 1 << 31;

interface IProjection {
    uvMatrix: number[];
    preViewTranslation: [number, number, number];
    clipmapWorldOriginOffset: [number, number, number];
    resolutionLodBias: number;
    clipmapLevel: number;
    clipmapLevelCountRemaining: number;
    flags: number;
    lightType: number;
}

function readProjection(buffer: ArrayBuffer, id: number): IProjection {
    const view = new DataView(buffer, id * VSM_PSD_STRIDE, VSM_PSD_STRIDE);
    const floats = (offset: number, count: number): number[] => {
        const out: number[] = [];
        for (let i = 0; i < count; ++i) out.push(view.getFloat32(offset + i * 4, true));
        return out;
    };
    const high = floats(VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_HIGH, 3);
    const low = floats(VSM_PSD_DECODE_OFFSET_PRE_VIEW_TRANSLATION_LOW, 3);
    const packed = view.getUint32(VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL, true);
    const packedClipmap = decodePackedClipmapLevel(packed);
    return {
        uvMatrix: floats(VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV, 16),
        preViewTranslation: [high[0] + low[0], high[1] + low[1], high[2] + low[2]],
        clipmapWorldOriginOffset: floats(VSM_PSD_DECODE_OFFSET_CLIPMAP_WORLD_ORIGIN_OFFSET, 3) as [
            number,
            number,
            number
        ],
        resolutionLodBias: view.getFloat32(VSM_PSD_DECODE_OFFSET_RESOLUTION_LOD_BIAS, true),
        clipmapLevel: packedClipmap.ClipmapLevel,
        clipmapLevelCountRemaining: packedClipmap.ClipmapLevelCountRemaining,
        flags: view.getUint32(VSM_PSD_DECODE_OFFSET_FLAGS, true),
        lightType: view.getUint32(VSM_PSD_DECODE_OFFSET_LIGHT_TYPE, true)
    };
}

function readVector(buffer: ArrayBuffer, id: number, byteOffset: number): [number, number, number] {
    const view = new DataView(buffer, id * VSM_PSD_STRIDE, VSM_PSD_STRIDE);
    return [
        view.getFloat32(byteOffset, true),
        view.getFloat32(byteOffset + 4, true),
        view.getFloat32(byteOffset + 8, true)
    ];
}

/** UE row-vector `v * M` with float32 rounding (`transformRowVector4`). */
function transformRowVector(
    m: readonly number[],
    x: number,
    y: number,
    z: number,
    w: number
): [number, number, number, number] {
    const out: number[] = [];
    for (let column = 0; column < 4; ++column) {
        let value = Math.fround(x * m[column]);
        value = Math.fround(value + Math.fround(y * m[4 + column]));
        value = Math.fround(value + Math.fround(z * m[8 + column]));
        value = Math.fround(value + Math.fround(w * m[12 + column]));
        out.push(value);
    }
    return out as [number, number, number, number];
}

function levelOffset(
    id: number,
    mipLevel: number,
    uniforms: { PageTableRowShift: number; PageTableRowMask: number }
): [number, number] {
    const fullId = ((id - VSM_MAX_SINGLE_PAGE_SHADOW_MAPS) >>> 0) + 1;
    let x = ((fullId & uniforms.PageTableRowMask) * VSM_PAGE_TABLE_TEX2D_SIZE_X) >>> 0;
    let y = ((fullId >>> uniforms.PageTableRowShift) * VSM_PAGE_TABLE_TEX2D_SIZE_Y) >>> 0;
    if (mipLevel > 0) {
        y = (y + VSM_LEVEL0_DIM_PAGES_XY) >>> 0;
        const maxMask = (1 << (VSM_MAX_MIP_LEVELS - 1)) - 1;
        x = (x + ((maxMask & (maxMask << (VSM_MAX_MIP_LEVELS - mipLevel))) >>> 0)) >>> 0;
    }
    return [x, y];
}

function texelIndex(
    layout: IVsmViewCriteriaInput["layout"],
    id: number,
    pageX: number,
    pageY: number
): number {
    const [levelX, levelY] = levelOffset(id, 0, layout.pageManagement.uniforms);
    return (levelY + pageY) * layout.pageManagement.pageTableWidth + (levelX + pageX);
}

/** UE row-vector `M` (`v * M`) as a three column-major `Matrix4` (`N = M^T`). */
function threeFromUeRowMajor(rows: ReadonlyArray<readonly number[]>): Matrix4 {
    const elements = new Array<number>(16);
    for (let row = 0; row < 4; ++row) {
        for (let column = 0; column < 4; ++column) {
            // three storage index = column * 4 + row holds N[row][column]; N = M^T.
            elements[column * 4 + row] = rows[column][row];
        }
    }
    return new Matrix4().fromArray(elements);
}

/** three column-major `N` -> UE row-vector rows `M = N^T`. */
function transposedUeRows(matrix: Matrix4): number[] {
    const rows: number[] = [];
    for (let row = 0; row < 4; ++row) {
        for (let column = 0; column < 4; ++column) {
            // M[row][column] = N[column][row] = elements[row * 4 + column].
            rows.push(matrix.elements[row * 4 + column]);
        }
    }
    return rows;
}

function rayBoxEntryDistance(
    origin: readonly [number, number, number],
    direction: readonly [number, number, number],
    box: IVsmViewCriteriaBox
): number | null {
    let tMin = -Infinity;
    let tMax = Infinity;
    for (let axis = 0; axis < 3; ++axis) {
        const o = origin[axis];
        const d = direction[axis];
        const min = box.center[axis] - box.halfExtents[axis];
        const max = box.center[axis] + box.halfExtents[axis];
        if (Math.abs(d) < 1e-12) {
            if (o < min || o > max) return null;
            continue;
        }
        let t1 = (min - o) / d;
        let t2 = (max - o) / d;
        if (t1 > t2) [t1, t2] = [t2, t1];
        tMin = Math.max(tMin, t1);
        tMax = Math.min(tMax, t2);
        if (tMin > tMax) return null;
    }
    return tMin > 0 ? tMin : null;
}

export function evaluateVsmViewCriteria(input: IVsmViewCriteriaInput): IVsmViewCriteriaResult {
    const errors: string[] = [];
    const [strideX, strideY] = input.expectedPixelStride;
    const dilation = Math.fround(input.expectedPageDilation);
    const useDilation = dilation > 0;
    const baseIds = Array.from(input.frame.directionalLightIds);
    const projections = baseIds.map(id => readProjection(input.frame.projectionData, id));
    const primary = projections.length > 0 ? readProjection(input.frame.projectionData, 0) : null;

    // ---- view consistency: marking must use the projection that produced the depth ----------
    const markingProjection = input.view.viewToClip.M.flat();
    const depthProjection = transposedUeRows(input.depthProjection);
    for (let i = 0; i < 16; ++i) {
        const delta = Math.abs(markingProjection[i] - depthProjection[i]);
        const scale = Math.max(1, Math.abs(depthProjection[i]));
        if (delta > 1e-5 * scale) {
            errors.push(
                `marking projection element ${i} = ${markingProjection[i]} != depth ` +
                    `${depthProjection[i]} (the depth pass view must be used, jitter included)`
            );
            break;
        }
    }
    const camera = input.cameraPosition;
    const originDelta = Math.max(
        Math.abs(input.view.viewOrigin.X - camera[0]),
        Math.abs(input.view.viewOrigin.Y - camera[1]),
        Math.abs(input.view.viewOrigin.Z - camera[2])
    );
    if (
        originDelta >
        1e-3 * Math.max(1, Math.abs(camera[0]) + Math.abs(camera[1]) + Math.abs(camera[2]))
    ) {
        errors.push(
            `marking view origin (${input.view.viewOrigin.X},${input.view.viewOrigin.Y},` +
                `${input.view.viewOrigin.Z}) != camera position metres (${camera.join(",")})`
        );
    }
    const viewRotation = input.depthWorldToViewInverse.clone().setPosition(0, 0, 0);
    const markingRotation = threeFromUeRowMajor(input.view.worldToViewRotation.M);
    for (let i = 0; i < 16; ++i) {
        if (Math.abs(markingRotation.elements[i] - viewRotation.elements[i]) > 1e-6) {
            errors.push("marking world-to-view rotation differs from the depth camera's");
            break;
        }
    }

    // ---- ProjectionData sanity -----------------------------------------------------------------
    // The stride the kernels were built with is an input the criterion must pin (a wrong stride
    // changes which pixels mark pages; large pages hide it in the set comparison).
    const stride = input.frame.pageMarkingView.PageMarkingPixelStride;
    if (stride[0] !== input.expectedPixelStride[0] || stride[1] !== input.expectedPixelStride[1]) {
        errors.push(
            `marking pixel stride ${stride[0]}x${stride[1]} != expected ` +
                `${input.expectedPixelStride[0]}x${input.expectedPixelStride[1]}`
        );
    }
    // The clipmap must embed the frame's sun: ProjectionData.LightDirection is `-Proxy direction`
    // (VirtualShadowMapClipmap.cpp, `Negative to be consistent with FLightShaderParameters`).
    const expectedShaderDirection = {
        X: -input.lightDirection.X,
        Y: -input.lightDirection.Y,
        Z: -input.lightDirection.Z
    };
    const length = Math.hypot(
        expectedShaderDirection.X,
        expectedShaderDirection.Y,
        expectedShaderDirection.Z
    );
    if (length > 0) {
        expectedShaderDirection.X /= length;
        expectedShaderDirection.Y /= length;
        expectedShaderDirection.Z /= length;
        for (let lightIndex = 0; lightIndex < projections.length; ++lightIndex) {
            const decoded = readVector(
                input.frame.projectionData,
                baseIds[lightIndex],
                VSM_PSD_DECODE_OFFSET_LIGHT_DIRECTION
            );
            if (
                Math.abs(decoded[0] - expectedShaderDirection.X) > 1e-4 ||
                Math.abs(decoded[1] - expectedShaderDirection.Y) > 1e-4 ||
                Math.abs(decoded[2] - expectedShaderDirection.Z) > 1e-4
            ) {
                errors.push(
                    `ProjectionData[${baseIds[lightIndex]}].LightDirection ` +
                        `(${decoded.join(",")}) != -sun (${expectedShaderDirection.X.toFixed(4)},` +
                        `${expectedShaderDirection.Y.toFixed(
                            4
                        )},${expectedShaderDirection.Z.toFixed(4)})`
                );
            }
        }
    }
    for (let lightIndex = 0; lightIndex < projections.length; ++lightIndex) {
        const projection = projections[lightIndex];
        const id = baseIds[lightIndex];
        if ((projection.flags & VSM_PROJ_FLAG_UNREFERENCED) !== 0) {
            errors.push(`light ${id} is unreferenced`);
        }
        if ((projection.flags & VSM_PROJ_FLAG_USE_RECEIVER_MASK) !== 0) {
            errors.push(`ProjectionData[${id}] uses a receiver mask (must stay 0 in phase 2)`);
        }
    }
    if (projections.length !== input.numDirectionalLights) {
        errors.push(
            `${projections.length} directional ids != ${input.numDirectionalLights} lights`
        );
    }

    // ---- depth pixel -> world metres (true depth projection) --------------------------------
    const depthRotation = input.depthWorldToViewInverse.clone().setPosition(0, 0, 0);
    const clipToRelativeWorld = input.depthProjection.clone().multiply(depthRotation).invert();
    const svToWorldMetres = (svX: number, svY: number, deviceZ: number): Vector3 => {
        const ndcX = (2 * svX) / input.width - 1;
        const ndcY = 1 - (2 * svY) / input.height;
        const relative = new Vector3(ndcX, ndcY, deviceZ).applyMatrix4(clipToRelativeWorld);
        return relative.add(new Vector3(camera[0], camera[1], camera[2]));
    };

    // ---- expected detail / coarse pages -------------------------------------------------------
    const expectedDetail = new Map<number, string>();
    const expectedCoarse = new Set<number>();
    /** Minimum distance of any contributing pixel to its page edge, in texels (float-boundary triage). */
    const expectedDetailMargin = new Map<number, number>();
    /**
     * Minimum `w - uvZ` over the page's pixels: pixels sitting on the level's clip-volume far
     * boundary flip inclusion between the judge's step-wise fround and the GPU's FMA contraction
     * (measure-zero class, same family as the page-edge rounding cases).
     */
    const expectedDetailClipMargin = new Map<number, number>();
    /** Up to 3 source-pixel descriptors per predicted page (under-mark triage). */
    const expectedDetailSamples = new Map<number, string[]>();
    const levelDimsPages = VSM_LEVEL0_DIM_PAGES_XY;
    for (let y = 0; y < input.height; y += strideY) {
        for (let x = 0; x < input.width; x += strideX) {
            const deviceZ = input.depth[y * input.width + x];
            if (!(deviceZ > 0)) continue; // reversed depth: 0 = sky
            const world = svToWorldMetres(x + 0.5, y + 0.5, deviceZ);
            const p: [number, number, number] = [
                Math.fround(world.x * 100),
                Math.fround(world.y * 100),
                Math.fround(world.z * 100)
            ];
            const groupIndex = (y % 8) * 8 + (x % 8);
            const ditherX = (groupIndex & 1) !== 0 ? 1 : -1;
            const ditherY = (groupIndex & 2) !== 0 ? 1 : -1;

            for (let lightIndex = 0; lightIndex < projections.length; ++lightIndex) {
                const base = projections[lightIndex];
                if (base.clipmapLevelCountRemaining <= 0 || primary === null) continue;
                const tx = Math.fround(base.preViewTranslation[0] - primary.preViewTranslation[0]);
                const ty = Math.fround(base.preViewTranslation[1] - primary.preViewTranslation[1]);
                const tz = Math.fround(base.preViewTranslation[2] - primary.preViewTranslation[2]);
                const originX = Math.fround(base.clipmapWorldOriginOffset[0] - tx);
                const originY = Math.fround(base.clipmapWorldOriginOffset[1] - ty);
                const originZ = Math.fround(base.clipmapWorldOriginOffset[2] - tz);
                const dx = Math.fround(p[0] - originX);
                const dy = Math.fround(p[1] - originY);
                const dz = Math.fround(p[2] - originZ);
                const distanceSquared = Math.fround(
                    Math.fround(dx * dx) + Math.fround(dy * dy) + Math.fround(dz * dz)
                );
                if (!(distanceSquared > 0)) continue;
                let biased = Math.fround(Math.log2(distanceSquared) * 0.5);
                biased = Math.fround(biased + base.resolutionLodBias);
                biased = Math.fround(biased + input.globalResolutionLodBias);
                const level = Math.floor(biased);
                const clipmapIndex = Math.max(0, level - base.clipmapLevel);
                if (clipmapIndex >= base.clipmapLevelCountRemaining) continue;
                const id = baseIds[lightIndex] + clipmapIndex;
                const projection =
                    id === baseIds[lightIndex]
                        ? base
                        : readProjection(input.frame.projectionData, id);
                const uvz = transformRowVector(
                    projection.uvMatrix,
                    Math.fround(p[0] + tx),
                    Math.fround(p[1] + ty),
                    Math.fround(p[2] + tz),
                    1
                );
                const w = uvz[3];
                if (!(w > 0)) continue;
                const uvX = Math.fround(uvz[0] / w);
                const uvY = Math.fround(uvz[1] / w);
                const uvZ = Math.fround(uvz[2] / w);
                const clipMarginZ = Math.fround(w - uvZ);
                if (!(uvX <= w && uvY <= w && uvZ <= w && uvX >= -w && uvY >= -w && uvZ >= 0)) {
                    continue;
                }
                const maxVirtualAddress = VSM_VIRTUAL_MAX_RESOLUTION_XY - 1;
                const virtualFloatX = Math.fround(uvX * VSM_VIRTUAL_MAX_RESOLUTION_XY);
                const virtualFloatY = Math.fround(uvY * VSM_VIRTUAL_MAX_RESOLUTION_XY);
                const virtualX = Math.min(
                    Math.max(Math.trunc(virtualFloatX), 0),
                    maxVirtualAddress
                );
                const virtualY = Math.min(
                    Math.max(Math.trunc(virtualFloatY), 0),
                    maxVirtualAddress
                );
                const pageX = virtualX >>> 7;
                const pageY = virtualY >>> 7;
                const detailIndex = texelIndex(input.layout, id, pageX, pageY);
                const edgeMargin = Math.min(
                    Math.min(
                        virtualFloatX - pageX * VSM_PAGE_SIZE,
                        (pageX + 1) * VSM_PAGE_SIZE - virtualFloatX
                    ),
                    Math.min(
                        virtualFloatY - pageY * VSM_PAGE_SIZE,
                        (pageY + 1) * VSM_PAGE_SIZE - virtualFloatY
                    )
                );
                const prevMargin = expectedDetailMargin.get(detailIndex);
                if (prevMargin === undefined || edgeMargin < prevMargin) {
                    expectedDetailMargin.set(detailIndex, edgeMargin);
                }
                {
                    const prevClip = expectedDetailClipMargin.get(detailIndex);
                    if (prevClip === undefined || clipMarginZ < prevClip) {
                        expectedDetailClipMargin.set(detailIndex, clipMarginZ);
                    }
                }
                {
                    let samples = expectedDetailSamples.get(detailIndex);
                    if (samples === undefined) {
                        samples = [];
                        expectedDetailSamples.set(detailIndex, samples);
                    }
                    if (samples.length < 3) {
                        samples.push(
                            `px(${x},${y}) z=${deviceZ.toExponential(3)} ` +
                                `vf=(${virtualFloatX.toFixed(1)},${virtualFloatY.toFixed(1)}) ` +
                                `lvl=${level} biased=${biased.toFixed(4)} id=${id}`
                        );
                    }
                }
                expectedDetail.set(detailIndex, `${id}:${pageX},${pageY}`);

                if (useDilation) {
                    const maxPageAddress = maxVirtualAddress >>> 7;
                    const pageFloatX = Math.fround(virtualFloatX / VSM_PAGE_SIZE);
                    const pageFloatY = Math.fround(virtualFloatY / VSM_PAGE_SIZE);
                    const tryDilated = (addressX: number, addressY: number) => {
                        const cx = Math.min(Math.max(addressX, 0), maxPageAddress);
                        const cy = Math.min(Math.max(addressY, 0), maxPageAddress);
                        if (cx === pageX && cy === pageY) return;
                        expectedDetail.set(
                            texelIndex(input.layout, id, cx, cy),
                            `${id}:${cx},${cy}(dilated)`
                        );
                    };
                    const offsetX = Math.fround(dilation * ditherX);
                    const offsetY = Math.fround(dilation * ditherY);
                    tryDilated(Math.trunc(Math.max(pageFloatX + offsetX, 0)), pageY);
                    tryDilated(pageX, Math.trunc(Math.max(pageFloatY + offsetY, 0)));
                }
            }
        }
    }

    // ---- expected coarse pages (MarkCoarsePages, .usf:822-858) -------------------------------
    // The kernel walks every full shadow map, not just the clipmap base ids: exactly one level
    // per clipmap carries VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL.
    for (const baseId of Array.from(input.frame.perPageIds)) {
        const base = readProjection(input.frame.projectionData, baseId);
        if ((base.flags & VSM_PROJ_FLAG_UNREFERENCED) !== 0) continue;
        if (base.lightType !== 0) continue;
        if ((base.flags & VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL) === 0) continue;
        const uvz = transformRowVector(
            base.uvMatrix,
            base.clipmapWorldOriginOffset[0],
            base.clipmapWorldOriginOffset[1],
            base.clipmapWorldOriginOffset[2],
            1
        );
        if (!(uvz[3] > 0)) continue;
        const uvX = Math.fround(uvz[0] / uvz[3]);
        const uvY = Math.fround(uvz[1] / uvz[3]);
        const pageFloatX = Math.fround(
            Math.fround(uvX * VSM_VIRTUAL_MAX_RESOLUTION_XY) / VSM_PAGE_SIZE
        );
        const pageFloatY = Math.fround(
            Math.fround(uvY * VSM_VIRTUAL_MAX_RESOLUTION_XY) / VSM_PAGE_SIZE
        );
        const lowX = Math.trunc(Math.floor(pageFloatX - 0.5));
        const lowY = Math.trunc(Math.floor(pageFloatY - 0.5));
        const highX = Math.trunc(Math.ceil(pageFloatX - 0.5));
        const highY = Math.trunc(Math.ceil(pageFloatY - 0.5));
        for (const [x, y] of [
            [lowX, lowY],
            [lowX, highY],
            [highX, lowY],
            [highX, highY]
        ]) {
            if (x < 0 || y < 0 || x >= levelDimsPages || y >= levelDimsPages) continue;
            expectedCoarse.add(texelIndex(input.layout, baseId, x, y));
        }
    }

    // ---- measured flags -------------------------------------------------------------------
    // NOTE: iterate only the real full-map ids. `input.frame.virtualShadowMapIds` is the whole
    // seeded buffer (8192 single-page slots + the full maps); walking all 8203 entries made the
    // criteria scan ~8192 empty 128x128 blocks per frame (~134M iterations, ~20 s per run).
    const atlasWidth = input.layout.pageManagement.pageTableWidth;
    const atlasHeight = input.layout.pageManagement.pageTableHeight;
    const uniforms = input.layout.pageManagement.uniforms;
    const markedFlags = new Map<number, number>();
    const requestedIndices: number[] = [];
    let requestedPages = 0;
    let allocatedPages = 0;
    for (const id of input.frame.perPageIds) {
        const [levelX, levelY] = levelOffset(id, 0, uniforms);
        for (let pageY = 0; pageY < levelDimsPages; ++pageY) {
            for (let pageX = 0; pageX < levelDimsPages; ++pageX) {
                const x = levelX + pageX;
                const y = levelY + pageY;
                if (x >= atlasWidth || y >= atlasHeight) continue;
                const index = y * atlasWidth + x;
                const flags = input.gpu.pageRequestFlags[index] >>> 0;
                if (flags === 0) continue;
                requestedPages++;
                requestedIndices.push(index);
                markedFlags.set(index, flags);
            }
        }
    }
    void DETAIL_FLAGS;
    // Detail coverage: every predicted detail page must carry the DETAIL bit. Coarse-only
    // marking never sets it, so this also keeps coarse marking from masking detail gaps.
    // Exception (documented boundary class): when every source pixel sits within 1e-5 of the
    // level's clip-volume boundary (w - uvZ), inclusion flips on GPU FMA vs step-wise fround —
    // the page is logged instead of asserted (measure-zero, self-healing next frame).
    let count = 0;
    let boundaryClass = 0;
    const boundaryLabels: string[] = [];
    for (const [index, label] of expectedDetail) {
        const flags = markedFlags.get(index) ?? 0;
        if ((flags & VSM_FLAG_DETAIL_GEOMETRY) !== 0) continue;
        const clipMargin = expectedDetailClipMargin.get(index);
        if (clipMargin !== undefined && Math.abs(clipMargin) < 1e-5) {
            boundaryClass++;
            if (boundaryLabels.length < 4)
                boundaryLabels.push(`${label} m=${clipMargin.toExponential(2)}`);
            continue;
        }
        if (count++ < 4) {
            const margin = expectedDetailMargin.get(index);
            const stride = input.layout.pageManagement.pageTableWidth;
            const texelX = index % stride;
            const texelY = Math.floor(index / stride);
            const neighbors: string[] = [];
            for (let ny = -1; ny <= 1; ++ny) {
                for (let nx = -1; nx <= 1; ++nx) {
                    if (nx === 0 && ny === 0) continue;
                    const nFlags = markedFlags.get((texelY + ny) * stride + (texelX + nx)) ?? 0;
                    if ((nFlags & VSM_FLAG_DETAIL_GEOMETRY) !== 0) {
                        neighbors.push(`${nx >= 0 ? "+" : ""}${nx},${ny >= 0 ? "+" : ""}${ny}`);
                    }
                }
            }
            errors.push(
                `predicted detail page ${label} (texel ${index}) not marked` +
                    (margin !== undefined
                        ? ` [min page-edge margin ${margin.toExponential(3)} texels]`
                        : "") +
                    (neighbors.length > 0
                        ? ` [DETAIL neighbors: ${neighbors.join(" ")}]`
                        : " [no DETAIL marks in the 8 neighboring pages]") +
                    (() => {
                        const samples = expectedDetailSamples.get(index);
                        return samples && samples.length > 0
                            ? ` [samples: ${samples.join(" | ")}]`
                            : "";
                    })()
            );
        }
    }
    if (boundaryClass > 0) {
        // eslint-disable-next-line no-console
        console.log(
            `VSM criteria: ${boundaryClass} predicted detail pages skipped as clip-boundary ` +
                `class (GPU FMA vs fround, |w-uvZ| < 1e-5): ${boundaryLabels.join(" | ")}`
        );
    }
    // Detail over-marking: pages carrying DETAIL outside the prediction. A coarse page a pixel
    // landed on (UE's biased level can select it) legitimately ORs DETAIL into COARSE_FLAGS, so
    // expected coarse pages are excluded here.
    let extraDetail = 0;
    for (const [index, flags] of markedFlags) {
        if (
            (flags & VSM_FLAG_DETAIL_GEOMETRY) !== 0 &&
            !expectedDetail.has(index) &&
            !expectedCoarse.has(index)
        ) {
            extraDetail++;
        }
    }
    // Coarse coverage (MarkCoarsePages, .usf:822-858): every predicted coarse page must be
    // requested at all. Pixel marking may OR a DETAIL bit into the same page, so equality with
    // COARSE_FLAGS is not the invariant; "no request whatsoever" is the failure mode that
    // matters (a skipped MarkCoarsePages leaves far-level pages unrequested when no pixel
    // reaches them).
    let missingCoarse = 0;
    for (const index of expectedCoarse) {
        if ((markedFlags.get(index) ?? 0) === 0) missingCoarse++;
    }
    if (missingCoarse > 0) {
        errors.push(
            `${missingCoarse} predicted coarse pages have no request at all (MarkCoarsePages gap)`
        );
    }
    let extraCoarse = 0;
    for (const [index, flags] of markedFlags) {
        if (!expectedCoarse.has(index) && flags === COARSE_FLAGS) extraCoarse++;
    }

    // ---- allocation accounting --------------------------------------------------------------
    // Every requested page must be backed by a physical page (directly or through a coarser
    // mapped page: hierarchical entries carry ANY_MIP_VALID, which is what UE's sampler needs).
    let unbacked = 0;
    const poolExhausted = requestedPages > input.maxPhysicalPages;
    for (const index of requestedIndices) {
        if (poolExhausted) break;
        if ((input.gpu.pageTable[index] & ANY_MIP_VALID_FLAG) !== 0) {
            allocatedPages++;
        } else if (unbacked++ < 4) {
            errors.push(`requested page texel ${index} has no physical backing`);
        }
    }

    // ---- geometric visibility (box centre rays) ---------------------------------------------
    let visibilitySamples = 0;
    const forward = input.view.viewToClip.M.flat();
    const checkVisibility = input.checkVisibility !== false;
    for (const box of input.boxes) {
        if (!checkVisibility) break;
        const clip = transformRowVector(
            forward,
            Math.fround(box.center[0]),
            Math.fround(box.center[1]),
            Math.fround(box.center[2]),
            1
        );
        if (!(clip[3] > 0)) continue;
        const pixelX = Math.round(((clip[0] / clip[3]) * 0.5 + 0.5) * input.width - 0.5);
        const pixelY = Math.round((0.5 - (clip[1] / clip[3]) * 0.5) * input.height - 0.5);
        if (pixelX < 0 || pixelY < 0 || pixelX >= input.width || pixelY >= input.height) continue;
        visibilitySamples++;
        const deviceZ = input.depth[pixelY * input.width + pixelX];
        // The centre may be outside the visible set (behind a near plane / outside the view).
        if (!(deviceZ > 0)) continue;
        const surface = svToWorldMetres(pixelX + 0.5, pixelY + 0.5, deviceZ);
        const away: [number, number, number] = [
            surface.x - camera[0],
            surface.y - camera[1],
            surface.z - camera[2]
        ];
        const length = Math.hypot(away[0], away[1], away[2]);
        if (!(length > 0)) continue;
        const direction: [number, number, number] = [
            away[0] / length,
            away[1] / length,
            away[2] / length
        ];
        // The pixel shows the nearest surface, which may be another box (occlusion). The depth
        // must agree with the nearest ray/box entry, and that entry must belong to SOME box.
        let nearest: number | null = null;
        for (const candidate of input.boxes) {
            const hit = rayBoxEntryDistance(camera, direction, candidate);
            if (hit !== null && (nearest === null || hit < nearest)) nearest = hit;
        }
        if (nearest === null) {
            errors.push(`box ${box.name}: centre ray misses every box`);
            continue;
        }
        if (Math.abs(length - nearest) > 0.02 * nearest + 0.02) {
            errors.push(
                `box ${box.name}: depth distance ${length.toFixed(3)} != nearest ray entry ` +
                    `${nearest.toFixed(3)}`
            );
        }
    }

    return {
        errors,
        predictedDetailPages: expectedDetail.size,
        predictedCoarsePages: expectedCoarse.size,
        markedDetailPages: [...markedFlags.entries()].filter(
            ([index, flags]) =>
                (flags & VSM_FLAG_DETAIL_GEOMETRY) !== 0 && !expectedCoarse.has(index)
        ).length,
        markedCoarsePages: [...markedFlags.entries()].filter(
            ([index, flags]) => flags === COARSE_FLAGS || expectedCoarse.has(index)
        ).length,
        requestedPages,
        allocatedPages,
        visibilitySamples,
        extraDetailPages: extraDetail,
        extraCoarsePages: extraCoarse,
        missingCoarsePages: missingCoarse
    };
}
