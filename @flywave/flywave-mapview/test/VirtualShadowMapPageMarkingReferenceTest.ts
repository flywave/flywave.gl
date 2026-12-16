/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Hand-computed expectations for the Virtual Shadow Map page-marking CPU twin
 * (`src/composing/vsm/reference/VirtualShadowMapPageMarkingReference.ts`).
 *
 * Every expected page in this file is derived from the UE 5.8.4 source, not from the twin:
 *   - level selection: `GetBiasedClipmapLevel` (VirtualShadowMapPageMarking.ush:18-39) with
 *     `CalcAbsoluteClipmapLevel = log2(length2(WorldPos - ClipmapOrigin)) * 0.5`
 *     (VirtualShadowMapProjectionCommon.ush:41-87)
 *   - page selection: `MarkPage` (.ush:82-137), `VirtualShadowMapPageMarking.usf:320-615`
 *   - coarse pages: `MarkCoarsePages` (.usf:836-859)
 *   - page table texel address: `CalcPageTableLevelOffset` / `CalcPageOffset`
 *     (VirtualShadowMapPageAccessCommon.ush:127-215) and
 *     `FullId = Id - VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 1`
 *
 * Fixture geometry (hand values):
 *   ViewRectMin = (0, 0), ViewSize = (16, 16), PixelStride = (1, 1)
 *   SvPositionToTranslatedWorld maps pixel (x, y) to world (x + 0.5 - 8, y + 0.5 - 8, z)
 *   shadow UV = (x / 16384 + 0.5, -y / 16384 + 0.5), w = 1, z' = 0
 *   clipmap origin = (0, 0, 0), PreViewTranslation = 0, ResolutionLodBias = 0
 *   base clipmap level 6, four levels 6..9 (VSM ids 8192..8195, one atlas entry per row)
 */

import { expect } from "chai";

import { type IVirtualShadowMapPageMarkingViewData } from "../src/composing/vsm/gpu/VirtualShadowMapPageMarkingKernels";
import { type VirtualShadowMapPageManagementState } from "../src/composing/vsm/reference/VirtualShadowMapPageManagementState";
import {
    createVirtualShadowMapPageMarkingTwinContext,
    generatePageFlagsFromPixels,
    markCoarsePages,
    markPage,
    markPageAddress
} from "../src/composing/vsm/reference/VirtualShadowMapPageMarkingReference";
import { Matrix } from "../src/composing/vsm/ue-math/Matrix";
import { ViewMatrices } from "../src/composing/vsm/ue-math/ViewMatrices";
import {
    VirtualShadowMapClipmap,
    VirtualShadowMapClipmapConfig,
    VirtualShadowMapPerLightCacheEntry
} from "../src/composing/vsm/VirtualShadowMapClipmap";
import {
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_PAGE_TABLE_TEX2D_SIZE_X,
    VSM_PAGE_TABLE_TEX2D_SIZE_Y,
    VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL,
    VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW,
    VSM_PROJ_FLAG_UNREFERENCED
} from "../src/composing/vsm/VirtualShadowMapDefinitions";
import { VirtualShadowMapHandle } from "../src/composing/vsm/VirtualShadowMapPageAccess";
import {
    type VirtualShadowMapProjectionShaderData,
    decodeVirtualShadowMapProjectionShaderData
} from "../src/composing/vsm/VirtualShadowMapProjectionData";
import {
    type IMarkingDepthField,
    createFlatDepthField,
    createMarkingTwinState,
    makeMarkingView,
    makeShadowUVMatrix,
    makeSyntheticProjectionData,
    markingLayoutOptions,
    packMarkingProjectionData,
    runMarkingTwin
} from "./vsm-gpu/VirtualShadowMapMarkingScenario";

const BASE_ID = VSM_MAX_SINGLE_PAGE_SHADOW_MAPS; // 8192
const VIEW_SIZE = 16;
/** `PageTableWidth` for one page-table entry per atlas row. */
const PAGE_TABLE_WIDTH = 128;
/**
 * UE flag values used as *literals* on purpose: `VSM_FLAG_ALLOCATED | VSM_FLAG_DETAIL_GEOMETRY |
 * VSM_FLAG_PRIMARY_REQUEST = 1 | 8 | 16 = 25` (VirtualShadowMapPageMarking.ush:104) and
 * `VSM_FLAG_ALLOCATED | VSM_FLAG_PRIMARY_REQUEST = 1 | 16 = 17` (.usf:822). The tests must not
 * read these values from the implementation, otherwise a mutated export keeps the suite green.
 */
const UE_PIXEL_PAGE_FLAGS = 25;
const UE_COARSE_PAGE_FLAGS = 17;

/** Row-major `SvPositionToTranslatedWorld`: world = (px + 0.5 - 8, py + 0.5 - 8, z). */
function makeSvMatrix(worldZ: number): number[] {
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, -8, -8, worldZ, 1];
}

/** Page-flag texel index from UE's formulas, computed by hand for one entry per atlas row. */
function pageTexelIndex(virtualShadowMapId: number, pageX: number, pageY: number): number {
    const fullId = virtualShadowMapId - VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 1;
    const texelX = pageX;
    const texelY = fullId * VSM_PAGE_TABLE_TEX2D_SIZE_Y + pageY;
    return texelY * PAGE_TABLE_WIDTH + texelX;
}

/**
 * Page-flag texel index for `NumPageTablesEntriesPerRow` atlas rows (UE
 * VirtualShadowMapPageAccessCommon.ush:127-155):
 *   FullId = Id - 8192 + 1
 *   texelX = (FullId & RowMask) * 128 + PageAddress.x
 *   texelY = (FullId >> RowShift) * 192 + PageAddress.y
 */
function pageTexelIndexRows(
    virtualShadowMapId: number,
    pageX: number,
    pageY: number,
    entriesPerRow: number
): number {
    const rowShift = Math.log2(entriesPerRow);
    const rowMask = entriesPerRow - 1;
    const fullId = virtualShadowMapId - VSM_MAX_SINGLE_PAGE_SHADOW_MAPS + 1;
    const texelX = (fullId & rowMask) * VSM_PAGE_TABLE_TEX2D_SIZE_X + pageX;
    const texelY = (fullId >> rowShift) * VSM_PAGE_TABLE_TEX2D_SIZE_Y + pageY;
    return texelY * (entriesPerRow * PAGE_TABLE_WIDTH) + texelX;
}

/** Number of non-zero page-request flags. */
function countMarked(state: VirtualShadowMapPageManagementState): number {
    let count = 0;
    for (const value of state.pageRequestFlags) {
        if (value !== 0) count += 1;
    }
    return count;
}

interface IFixtureOptions {
    worldZ?: number;
    /** Shadow UV matrix; defaults to u = x/16384 + 0.5, v = -y/16384 + 0.5. */
    uvMatrix?: Matrix;
    clipmapLevelCountRemaining?: number;
    baseResolutionLodBias?: number;
    globalResolutionLodBias?: number;
    flags?: number;
    lightDirection?: { X: number; Y: number; Z: number };
    lightSourceRadius?: number;
    width?: number;
    height?: number;
    pixelStride?: [number, number];
    depth?: IMarkingDepthField;
    pageDilationBorderSizeDirectional?: number;
    bCullBackfacingPixels?: boolean;
    firstPersonPixelRequestBias?: number;
    /** `NumPageTablesEntriesPerRow` for the row mask/shift path (default 1). */
    pageTableEntriesPerRow?: number;
    /** Number of full-map entries to create (default = clipmapLevelCountRemaining). */
    entryCount?: number;
    /** `DOFBiasStrength` passed to the view (0 unless a CoC callback is injected). */
    dofBiasStrength?: number;
}

interface IFixture {
    state: VirtualShadowMapPageManagementState;
    projectionData: ArrayBuffer;
    view: IVirtualShadowMapPageMarkingViewData;
    depth: Float32Array;
    width: number;
    height: number;
    directionalLightIds: number[];
    virtualShadowMapIds: number[];
    numFullShadowMaps: number;
}

/**
 * Creates the four-level synthetic clipmap fixture. The UV matrix is shared by every level (the
 * level only affects the VSM id and the page-table block), which is what the hand computations
 * assume.
 */
function makeFixture(options: IFixtureOptions = {}): IFixture {
    const width = options.width ?? VIEW_SIZE;
    const height = options.height ?? VIEW_SIZE;
    const uvMatrix = options.uvMatrix ?? makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5);
    const levelCount = options.clipmapLevelCountRemaining ?? 4;
    const entryCount = options.entryCount ?? levelCount;
    const levels: VirtualShadowMapProjectionShaderData[] = [];
    for (let index = 0; index < entryCount; ++index) {
        levels.push(
            makeSyntheticProjectionData({
                clipmapLevel: 6 + index,
                clipmapIndex: index,
                clipmapLevelCountRemaining: Math.max(1, levelCount - index),
                uvMatrix,
                resolutionLodBias: options.baseResolutionLodBias ?? 0,
                flags: index === 0 ? options.flags ?? 0 : (options.flags ?? 0) & 0,
                lightDirection: options.lightDirection,
                lightSourceRadius: options.lightSourceRadius
            })
        );
    }
    const entries = new Map<number, VirtualShadowMapProjectionShaderData>();
    for (let index = 0; index < levels.length; ++index) {
        entries.set(BASE_ID + index, levels[index]);
    }
    const projectionData = packMarkingProjectionData(entries);
    // The atlas must contain a block for every entry (the `-1`/count tests need an id that
    // the pass may or may not reach); the pass count stays `entryCount`.
    const state = createMarkingTwinState(
        markingLayoutOptions(Math.max(levelCount, entryCount), options.pageTableEntriesPerRow ?? 1)
    );
    const view = makeMarkingView({
        width,
        height,
        svPositionToTranslatedWorld: makeSvMatrix(options.worldZ ?? -256),
        pixelStride: options.pixelStride,
        pageDilationBorderSizeDirectional: options.pageDilationBorderSizeDirectional ?? 0,
        bCullBackfacingPixels: options.bCullBackfacingPixels ?? false,
        globalResolutionLodBias: options.globalResolutionLodBias ?? 0,
        firstPersonPixelRequestBias: options.firstPersonPixelRequestBias,
        dofBiasStrength: options.dofBiasStrength
    });
    const depthField = options.depth ?? createFlatDepthField(0.75);
    const depth = new Float32Array(width * height);
    for (let y = 0; y < height; ++y) {
        for (let x = 0; x < width; ++x) {
            depth[y * width + x] = depthField.evaluate(x + 0.5, y + 0.5);
        }
    }
    return {
        state,
        projectionData,
        view,
        depth,
        width,
        height,
        directionalLightIds: [BASE_ID],
        virtualShadowMapIds: levels.map((_, index) => BASE_ID + index),
        numFullShadowMaps: entryCount
    };
}

function runFixture(fixture: IFixture, coarseFirst = true) {
    return runMarkingTwin({
        state: fixture.state,
        projectionData: fixture.projectionData,
        view: fixture.view,
        depth: fixture.depth,
        width: fixture.width,
        normals: null,
        directionalLightIds: fixture.directionalLightIds,
        virtualShadowMapIds: fixture.virtualShadowMapIds,
        numFullShadowMaps: fixture.numFullShadowMaps,
        coarseFirst
    });
}

describe("VSM page marking reference (UE 5.8.4, directional)", function () {
    it("maps a known world position to clipmap level 8 and page (64, 63)", function () {
        const fixture = makeFixture();
        const result = runFixture(fixture);

        // Pixel (8, 8): world = (0.5, 0.5, -256).
        //   distance^2 = 256^2 + 0.5 = 65536.5 -> log2 * 0.5 = 8.000011 -> floor 8
        //   clipmap index = max(0, 8 - 6) = 2 -> VSM id 8192 + 2 = 8194
        //   u * 16384 = 0.5 + 0.5 = 8192.5 -> page 64 (8192.5 / 128 = 64.0039)
        //   v * 16384 = 8192 - 0.5 = 8191.5 -> page 63 (63.996)
        expect(result.pageRequestFlags[pageTexelIndex(BASE_ID + 2, 64, 63)]).to.equal(
            UE_PIXEL_PAGE_FLAGS
        );
        // Only level 8 pages are marked for this fixture (all pixels see z=-256).
        for (let index = 0; index < 4; ++index) {
            if (index === 2) continue;
            expect(result.pageRequestFlags[pageTexelIndex(BASE_ID + index, 64, 63)]).to.equal(0);
        }
        expect(countMarked(fixture.state)).to.be.greaterThan(0);
    });

    it("uses the page-table row mask/shift with two entries per atlas row", function () {
        const fixture = makeFixture({ pageTableEntriesPerRow: 2 });
        const result = runFixture(fixture);
        // id 8194 (FullId 3): RowShift 1, RowMask 1 -> texelX (3 & 1) * 128 + 64 = 192,
        // texelY (3 >> 1) * 192 + 63 = 255; width = 2 * 128 = 256 -> index 255 * 256 + 192.
        expect(pageTexelIndexRows(BASE_ID + 2, 64, 63, 2)).to.equal(65472);
        expect(result.pageRequestFlags[65472]).to.equal(UE_PIXEL_PAGE_FLAGS);
        // FullId 2 (id 8193) would be texel (64, 255) = 65440 and must stay untouched.
        expect(pageTexelIndexRows(BASE_ID + 1, 64, 63, 2)).to.equal(65344);
        expect(result.pageRequestFlags[65344]).to.equal(0);
    });

    it("MarkPage at mip 1 and 6 uses CalcLevelDimsTexels", function () {
        const fixture = makeFixture();
        const context = createVirtualShadowMapPageMarkingTwinContext(
            fixture.state,
            fixture.projectionData,
            fixture.view
        );
        const handle = VirtualShadowMapHandle.MakeFromId(BASE_ID);
        const world = { X: 0.5, Y: 0.5, Z: -256 };
        // mip 1: dims 8192 -> virtual address (4096, 4095) -> page (32, 31);
        //        level offsets for id 8192, mip 1 = (0, 128) on top of the block at y=192.
        //        texel (32, 192 + 128 + 31 = 351) -> 351 * 128 + 32 = 44960.
        // mip 6: dims 256 -> virtual address (128, 127) -> page (1, 0);
        //        level offsets (124, 128) -> texel (125, 320) -> 41085.
        for (const [mipLevel, texelIndex] of [
            [1, 44960],
            [6, 41085]
        ] as const) {
            fixture.state.pageRequestFlags.fill(0);
            markPage(context, handle, mipLevel, world, false, [0, 0]);
            expect(
                fixture.state.pageRequestFlags[texelIndex],
                `mip ${mipLevel} texel ${texelIndex}`
            ).to.equal(UE_PIXEL_PAGE_FLAGS);
            expect(countMarked(fixture.state)).to.equal(1);
        }
    });

    it("clamps a biased level below the base level to clipmap index 0", function () {
        // world z = -2: distance 2.0001 -> level floor(log2(2.0001)) = 1
        // clipmap index = max(0, 1 - 6) = 0 -> VSM id 8192.
        const fixture = makeFixture({ worldZ: -2 });
        const result = runFixture(fixture);
        expect(result.pageRequestFlags[pageTexelIndex(BASE_ID, 64, 63)]).to.equal(
            UE_PIXEL_PAGE_FLAGS
        );
        expect(result.pageRequestFlags[pageTexelIndex(BASE_ID + 2, 64, 63)]).to.equal(0);
    });

    it("selects different clipmap levels across the level boundary (200 vs 300)", function () {
        // 200 -> log2(200.0001) = 7.6437 -> level 7 -> index 1 -> id 8193
        const near = makeFixture({ worldZ: -200 });
        const nearResult = runFixture(near);
        expect(nearResult.pageRequestFlags[pageTexelIndex(BASE_ID + 1, 64, 63)]).to.equal(
            UE_PIXEL_PAGE_FLAGS
        );
        // 300 -> log2(300.0001) = 8.2290 -> level 8 -> index 2 -> id 8194
        const far = makeFixture({ worldZ: -300 });
        const farResult = runFixture(far);
        expect(farResult.pageRequestFlags[pageTexelIndex(BASE_ID + 2, 64, 63)]).to.equal(
            UE_PIXEL_PAGE_FLAGS
        );
    });

    it("does not mark when ClipmapIndex >= ClipmapLevelCountRemaining", function () {
        // world z = -2000 -> level 10; base level 6 and only two levels remain -> index 4 >= 2.
        const fixture = makeFixture({ worldZ: -2000, clipmapLevelCountRemaining: 2 });
        const result = runFixture(fixture);
        expect(countMarked(fixture.state)).to.equal(0);
        expect(result.pageRequestFlags[pageTexelIndex(BASE_ID, 64, 63)]).to.equal(0);
    });

    it("does not mark when ClipmapIndex == ClipmapLevelCountRemaining", function () {
        // z = -256 -> absolute level 8 -> index 2; base count 2 -> 2 == 2, strict `<` fails.
        // The atlas still contains id 8194 so a `<=` mutation marks it instead of throwing.
        const fixture = makeFixture({ clipmapLevelCountRemaining: 2, entryCount: 3 });
        const result = runFixture(fixture);
        expect(countMarked(fixture.state)).to.equal(0);
        expect(result.pageRequestFlags[pageTexelIndex(BASE_ID + 2, 64, 63)]).to.equal(0);
    });

    it("applies ResolutionLodBias and GlobalResolutionLodBias in source order", function () {
        // z = -256 -> absolute level 8.
        //   ResolutionLodBias 0.5: 8 + 0.5 = 8.5 -> floor 8 (still index 2, id 8194)
        const localBias = makeFixture({ baseResolutionLodBias: 0.5 });
        const localResult = runFixture(localBias);
        expect(localResult.pageRequestFlags[pageTexelIndex(BASE_ID + 2, 64, 63)]).to.equal(
            UE_PIXEL_PAGE_FLAGS
        );

        //   + GlobalResolutionLodBias 0.6: 8 + 0.5 + 0.6 = 9.1 -> floor 9 -> index 3 (id 8195)
        const globalBias = makeFixture({
            baseResolutionLodBias: 0.5,
            globalResolutionLodBias: 0.6
        });
        const globalResult = runFixture(globalBias);
        expect(globalResult.pageRequestFlags[pageTexelIndex(BASE_ID + 3, 64, 63)]).to.equal(
            UE_PIXEL_PAGE_FLAGS
        );
        expect(globalResult.pageRequestFlags[pageTexelIndex(BASE_ID + 2, 64, 63)]).to.equal(0);
    });

    it("marks pages from the 2-pixel grid only", function () {
        // scaleU = 128: u * 16384 = 128 * worldX + 8192, so pageX = floor(worldX + 64).
        // ViewRectMin.x = 8, width 8: worldX = px - 7.5 -> pages 64, 65, ..., 71 for px 8..15.
        // With PixelStride.x = 2 only px 8, 10, 12, 14 run -> even pages 64, 66, 68, 70.
        // UV scale 128 / 16384 = 1 / 128: one world unit is one page.
        const uvMatrix = makeShadowUVMatrix(128 / 16384, -1 / 16384, 0.5, 0.5);
        const fixture = makeFixture({
            uvMatrix,
            width: 8,
            height: 16,
            pixelStride: [2, 1]
        });
        // The view rect starts at x = 8; rebuild the view and depth with that origin.
        const view = makeMarkingView({
            width: 8,
            height: 16,
            viewRectMin: [8, 0],
            svPositionToTranslatedWorld: makeSvMatrix(-256),
            pixelStride: [2, 1]
        });
        const depth = new Float32Array(8 * 16);
        depth.fill(0.75);
        const result = runMarkingTwin({
            state: fixture.state,
            projectionData: fixture.projectionData,
            view,
            depth,
            width: 8,
            directionalLightIds: fixture.directionalLightIds,
            virtualShadowMapIds: fixture.virtualShadowMapIds,
            numFullShadowMaps: fixture.numFullShadowMaps
        });
        // y pages: v * 16384 = 8199.5 - py -> page 64 (py <= 7) or 63 (py >= 8).
        for (const pageY of [63, 64]) {
            for (const pageX of [64, 66, 68, 70]) {
                expect(
                    result.pageRequestFlags[pageTexelIndex(BASE_ID + 2, pageX, pageY)],
                    `page (${pageX}, ${pageY})`
                ).to.equal(UE_PIXEL_PAGE_FLAGS);
            }
            // Odd pages are reachable only from the skipped odd pixels.
            for (const pageX of [65, 67, 69, 71]) {
                expect(
                    result.pageRequestFlags[pageTexelIndex(BASE_ID + 2, pageX, pageY)],
                    `odd page (${pageX}, ${pageY})`
                ).to.equal(0);
            }
        }
    });

    it("clamps a negative shadow UV to page 0 (no uint wrap to the last page)", function () {
        // u = x / 16384 - 0.9; pixel (8, 8) has world x = 0.5 -> u * 16384 = -14743.5.
        // UE clamps uint2(VirtualAddressFloat) to [0, MaxVirtualAddress]; the conversion
        // saturates to 0, so the page is 0, not 127.
        const uvMatrix = makeShadowUVMatrix(1 / 16384, -1 / 16384, -0.9, 0.5);
        const fixture = makeFixture({ uvMatrix });
        const result = runFixture(fixture);
        // v at pixel y=8: 8191.5 -> page 63.
        expect(result.pageRequestFlags[pageTexelIndex(BASE_ID + 2, 0, 63)]).to.equal(
            UE_PIXEL_PAGE_FLAGS
        );
        expect(result.pageRequestFlags[pageTexelIndex(BASE_ID + 2, 127, 63)]).to.equal(0);
    });

    it("clamps UV exactly 1 to page 127", function () {
        // u = 1 is allowed by bInClip (u <= w); uint2(1 * 16384) saturates/clamps to 16383.
        // Pixel (8, 8): world (0.5, 0.5), u = 0.9765625 + 0.5 * 3/64 = 1; v = 0.4765625.
        const uvMatrix = makeShadowUVMatrix(3 / 64, -3 / 64, 1 - 0.0234375, 0.5);
        const fixture = makeFixture({ uvMatrix });
        const depth = new Float32Array(VIEW_SIZE * VIEW_SIZE);
        depth[8 * VIEW_SIZE + 8] = 0.75;
        const result = runMarkingTwin({
            state: fixture.state,
            projectionData: fixture.projectionData,
            view: fixture.view,
            depth,
            width: VIEW_SIZE,
            directionalLightIds: fixture.directionalLightIds,
            virtualShadowMapIds: fixture.virtualShadowMapIds,
            numFullShadowMaps: fixture.numFullShadowMaps
        });
        // id 8194 (level 8); v * 16384 = 7808 -> page 61.
        expect(result.pageRequestFlags[pageTexelIndex(BASE_ID + 2, 127, 61)]).to.equal(
            UE_PIXEL_PAGE_FLAGS
        );
        expect(countMarked(fixture.state)).to.equal(1);
    });

    it("clamps UV exactly -1 to page 0", function () {
        // u = -1 is allowed (u >= -w); uint2(-1 * 16384) saturates to 0.
        const uvMatrix = makeShadowUVMatrix(3 / 64, -3 / 64, -1 - 0.0234375, 0.5);
        const fixture = makeFixture({ uvMatrix });
        const depth = new Float32Array(VIEW_SIZE * VIEW_SIZE);
        depth[8 * VIEW_SIZE + 8] = 0.75;
        const result = runMarkingTwin({
            state: fixture.state,
            projectionData: fixture.projectionData,
            view: fixture.view,
            depth,
            width: VIEW_SIZE,
            directionalLightIds: fixture.directionalLightIds,
            virtualShadowMapIds: fixture.virtualShadowMapIds,
            numFullShadowMaps: fixture.numFullShadowMaps
        });
        expect(result.pageRequestFlags[pageTexelIndex(BASE_ID + 2, 0, 61)]).to.equal(
            UE_PIXEL_PAGE_FLAGS
        );
        expect(countMarked(fixture.state)).to.equal(1);
    });

    it("rejects pixels outside the shadow UV clip volume", function () {
        // u = x / 16384 + 2 -> u > w = 1 for every pixel: bInClip is false, no write.
        const uvMatrix = makeShadowUVMatrix(1 / 16384, -1 / 16384, 2, 0.5);
        const fixture = makeFixture({ uvMatrix });
        runFixture(fixture);
        expect(countMarked(fixture.state)).to.equal(0);
    });

    it("drops out-of-bounds MarkPageAddress writes", function () {
        const fixture = makeFixture();
        const context = createVirtualShadowMapPageMarkingTwinContext(
            fixture.state,
            fixture.projectionData,
            fixture.view
        );
        fixture.state.pageRequestFlags.fill(0);
        markPageAddress(context, fixture.state.layout.pageTableWidth, 0, UE_PIXEL_PAGE_FLAGS);
        markPageAddress(context, 0, fixture.state.layout.pageTableHeight, UE_PIXEL_PAGE_FLAGS);
        expect(countMarked(fixture.state)).to.equal(0);
    });

    it("does not mark a non-clipmap projection entry (packed level -1)", function () {
        const uvMatrix = makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5);
        const entries = new Map<number, VirtualShadowMapProjectionShaderData>([
            [
                BASE_ID,
                makeSyntheticProjectionData({
                    clipmapLevel: 6,
                    clipmapIndex: 0,
                    clipmapLevelCountRemaining: 1,
                    uvMatrix,
                    packedClipmapLevel: 0xffffffff
                })
            ]
        ]);
        const state = createMarkingTwinState(markingLayoutOptions(1));
        const view = makeMarkingView({
            width: VIEW_SIZE,
            height: VIEW_SIZE,
            svPositionToTranslatedWorld: makeSvMatrix(-256)
        });
        runMarkingTwin({
            state,
            projectionData: packMarkingProjectionData(entries),
            view,
            depth: new Float32Array(VIEW_SIZE * VIEW_SIZE).fill(0.75),
            width: VIEW_SIZE,
            directionalLightIds: [BASE_ID],
            virtualShadowMapIds: [BASE_ID],
            numFullShadowMaps: 1
        });
        expect(countMarked(state)).to.equal(0);
    });

    it("skips first-person pixels when FirstPersonPixelRequestBias is negative", function () {
        const fixture = makeFixture({ firstPersonPixelRequestBias: -1 });
        const context = createVirtualShadowMapPageMarkingTwinContext(
            fixture.state,
            fixture.projectionData,
            fixture.view
        );
        fixture.state.pageRequestFlags.fill(0);
        generatePageFlagsFromPixels(
            context,
            { deviceZAt: () => 0.75, isFirstPersonAt: () => true },
            fixture.directionalLightIds
        );
        expect(countMarked(fixture.state)).to.equal(0);
    });

    it("honors an injected isPixelValidAt predicate", function () {
        const fixture = makeFixture();
        const context = createVirtualShadowMapPageMarkingTwinContext(
            fixture.state,
            fixture.projectionData,
            fixture.view
        );
        fixture.state.pageRequestFlags.fill(0);
        generatePageFlagsFromPixels(
            context,
            { deviceZAt: () => 0.75, isPixelValidAt: () => false },
            fixture.directionalLightIds
        );
        expect(countMarked(fixture.state)).to.equal(0);
    });

    it("applies the DOF resolution bias and requires a CoC model", function () {
        // DOFBiasStrength 1, CoC radius 8 -> min(1, lerp(0, 1, 8/8)) = 1 -> level 8 + 1 = 9.
        const fixture = makeFixture({ dofBiasStrength: 1 });
        const context = createVirtualShadowMapPageMarkingTwinContext(
            fixture.state,
            fixture.projectionData,
            fixture.view
        );
        fixture.state.pageRequestFlags.fill(0);
        generatePageFlagsFromPixels(
            context,
            { deviceZAt: () => 0.75, sceneDepthToCocRadius: () => 8 },
            fixture.directionalLightIds
        );
        expect(fixture.state.pageRequestFlags[pageTexelIndex(BASE_ID + 3, 64, 63)]).to.equal(
            UE_PIXEL_PAGE_FLAGS
        );

        const noModel = makeFixture({ dofBiasStrength: 1 });
        const noModelContext = createVirtualShadowMapPageMarkingTwinContext(
            noModel.state,
            noModel.projectionData,
            noModel.view
        );
        expect(() => {
            generatePageFlagsFromPixels(
                noModelContext,
                { deviceZAt: () => 0.75 },
                noModel.directionalLightIds
            );
        }).to.throw(/DOFBiasStrength/);
    });

    it("marks the four dilation pages around a page corner, never the same page twice", function () {
        // u * 16384 = worldX + 8315, v * 16384 = -worldY + 8318 (origin 8315/16384, 8318/16384).
        // Pixels (8..11, 8) have groupIndex 0..3 (group (1,1), local (0..3, 0)):
        //   world x = 0.5..3.5 -> page fraction 64.965..64.988 -> page 64
        //   world y = 0.5       -> page fraction 64.980 -> page 64
        // PageDilationBorderSize = 0.05 (UE default):
        //   idx 0 (-1,-1): +offset -> page (64,64) same, -offset -> (65,65)  => +1 write
        //   idx 1 (+1,-1): +offset -> (65,64), -offset -> (64,65)             => +2 writes
        //   idx 2 (-1,+1): +offset -> (64,65), -offset -> (65,64)             => +2 writes
        //   idx 3 (+1,+1): +offset -> (65,65), -offset -> (64,64) same        => +1 write
        // Total: 4 original + 6 adjacent = 10 writes; (64,64) exactly 4 times.
        const uvMatrix = makeShadowUVMatrix(1 / 16384, -1 / 16384, 8315 / 16384, 8318 / 16384);
        const fixture = makeFixture({
            uvMatrix,
            pageDilationBorderSizeDirectional: 0.05
        });
        // Only pixels (8..11, 8) are valid: depth is non-zero at fx in [0.5, 5) and fy >= 8.5.
        const depth = new Float32Array(VIEW_SIZE * VIEW_SIZE);
        for (const x of [8, 9, 10, 11]) depth[8 * VIEW_SIZE + x] = 0.75;
        const result = runMarkingTwin({
            state: fixture.state,
            projectionData: fixture.projectionData,
            view: fixture.view,
            depth,
            width: VIEW_SIZE,
            directionalLightIds: fixture.directionalLightIds,
            virtualShadowMapIds: fixture.virtualShadowMapIds,
            numFullShadowMaps: fixture.numFullShadowMaps
        });
        const counts = new Map<number, number>();
        for (const write of result.writes) {
            const key = write.texelY * PAGE_TABLE_WIDTH + write.texelX;
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        const blockY = 3 * VSM_PAGE_TABLE_TEX2D_SIZE_Y; // id 8194 -> FullId 3
        const expected = new Map<number, number>([
            [(blockY + 64) * PAGE_TABLE_WIDTH + 64, 4],
            [(blockY + 65) * PAGE_TABLE_WIDTH + 65, 2],
            [(blockY + 64) * PAGE_TABLE_WIDTH + 65, 2],
            [(blockY + 65) * PAGE_TABLE_WIDTH + 64, 2]
        ]);
        expect(result.writes.length).to.equal(10);
        expect([...counts.entries()].sort((a, b) => a[0] - b[0])).to.deep.equal(
            [...expected.entries()].sort((a, b) => a[0] - b[0])
        );
    });

    it("reads optional backface normals and keeps the branch off without them", function () {
        const frontNormal = () => ({ X: 0, Y: 0, Z: 1 });
        const backNormal = () => ({ X: 0, Y: 0, Z: -1 });

        // bCullBackfacingPixels = 1 with normals: front-facing -> mark.
        const front = makeFixture({
            bCullBackfacingPixels: true,
            lightDirection: { X: 0, Y: 0, Z: 1 }
        });
        const frontContext = createVirtualShadowMapPageMarkingTwinContext(
            front.state,
            front.projectionData,
            front.view
        );
        front.state.pageRequestFlags.fill(0);
        generatePageFlagsFromPixels(
            frontContext,
            {
                deviceZAt: () => 0.75,
                worldNormalAt: frontNormal
            },
            front.directionalLightIds
        );
        expect(countMarked(front.state)).to.be.greaterThan(0);

        // Same light, back-facing normal -> IsBackfaceToDirectionalLight's -0.1 threshold.
        const back = makeFixture({
            bCullBackfacingPixels: true,
            lightDirection: { X: 0, Y: 0, Z: 1 }
        });
        const backContext = createVirtualShadowMapPageMarkingTwinContext(
            back.state,
            back.projectionData,
            back.view
        );
        back.state.pageRequestFlags.fill(0);
        generatePageFlagsFromPixels(
            backContext,
            {
                deviceZAt: () => 0.75,
                worldNormalAt: backNormal
            },
            back.directionalLightIds
        );
        expect(countMarked(back.state)).to.equal(0);

        // bCullBackfacingPixels = 1 but no normals (depth-only production path): branch is off.
        const noNormals = makeFixture({
            bCullBackfacingPixels: true,
            lightDirection: { X: 0, Y: 0, Z: 1 }
        });
        runFixture(noNormals);
        expect(countMarked(noNormals.state)).to.be.greaterThan(0);
    });

    it("uses max(abs(LightSourceRadius), 0.1) as the backface threshold", function () {
        // dot(normal, light) = -0.3.
        // radius 0 -> threshold 0.1 -> back-facing (no mark).
        // radius 0.5 -> threshold 0.5 -> front-facing (mark).
        const normal = () => ({ X: 0, Y: 0, Z: 1 });
        const lightDirection = { X: 0, Y: 0, Z: -0.3 };
        for (const radius of [0, 0.5]) {
            const fixture = makeFixture({
                bCullBackfacingPixels: true,
                lightDirection,
                lightSourceRadius: radius
            });
            const context = createVirtualShadowMapPageMarkingTwinContext(
                fixture.state,
                fixture.projectionData,
                fixture.view
            );
            fixture.state.pageRequestFlags.fill(0);
            generatePageFlagsFromPixels(
                context,
                { deviceZAt: () => 0.75, worldNormalAt: normal },
                fixture.directionalLightIds
            );
            if (radius === 0) expect(countMarked(fixture.state)).to.equal(0);
            else expect(countMarked(fixture.state)).to.be.greaterThan(0);
        }
    });

    it("suppresses first-person pixels for first-person shadow maps", function () {
        const firstPerson = () => true;
        for (const flags of [VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW, 0]) {
            // Bias 0 keeps the +FirstPersonPixelRequestBias from pushing level 8 out of range.
            const fixture = makeFixture({ flags, firstPersonPixelRequestBias: 0 });
            const context = createVirtualShadowMapPageMarkingTwinContext(
                fixture.state,
                fixture.projectionData,
                fixture.view
            );
            fixture.state.pageRequestFlags.fill(0);
            generatePageFlagsFromPixels(
                context,
                { deviceZAt: () => 0.75, isFirstPersonAt: firstPerson },
                fixture.directionalLightIds
            );
            if ((flags & VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW) !== 0) {
                expect(countMarked(fixture.state)).to.equal(0);
            } else {
                expect(countMarked(fixture.state)).to.be.greaterThan(0);
            }
        }
    });

    it("marks the four level-0 pages around the clipmap origin (MarkCoarsePages)", function () {
        // ClipmapWorldOriginOffset = (0, 0, 0), u * 16384 = v * 16384 = 8192 -> page 64.0.
        // floor(64 - 0.5) = 63, ceil(64 - 0.5) = 64 -> pages 63/64 in x and y.
        const fixture = makeFixture({ flags: VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL });
        runFixture(fixture, true);
        for (const pageX of [63, 64]) {
            for (const pageY of [63, 64]) {
                expect(
                    fixture.state.pageRequestFlags[pageTexelIndex(BASE_ID, pageX, pageY)],
                    `coarse page (${pageX}, ${pageY})`
                ).to.equal(UE_COARSE_PAGE_FLAGS);
            }
        }
    });

    it("maps thread indices through virtualShadowMapIds (non-contiguous, out of order)", function () {
        // Active full maps: 8195, 8192, 8194 (not contiguous, not sorted). Thread 0 must process
        // 8195, thread 1 8192, thread 2 8194. UE's contiguous formula (8192 + threadId) would mark
        // the blocks of 8192/8193/8194 and miss 8195.
        const ids = [BASE_ID + 3, BASE_ID, BASE_ID + 2];
        const uvMatrix = makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5);
        const entries = new Map<number, VirtualShadowMapProjectionShaderData>();
        for (const id of ids) {
            entries.set(
                id,
                makeSyntheticProjectionData({
                    clipmapLevel: 6,
                    clipmapIndex: 0,
                    clipmapLevelCountRemaining: 1,
                    uvMatrix,
                    flags: VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL
                })
            );
        }
        const state = createMarkingTwinState(markingLayoutOptions(4));
        const view = makeMarkingView({
            width: VIEW_SIZE,
            height: VIEW_SIZE,
            svPositionToTranslatedWorld: makeSvMatrix(-256)
        });
        runMarkingTwin({
            state,
            projectionData: packMarkingProjectionData(entries),
            view,
            depth: new Float32Array(VIEW_SIZE * VIEW_SIZE),
            width: VIEW_SIZE,
            directionalLightIds: [],
            virtualShadowMapIds: ids,
            numFullShadowMaps: ids.length
        });
        for (const id of ids) {
            for (const pageX of [63, 64]) {
                for (const pageY of [63, 64]) {
                    expect(
                        state.pageRequestFlags[pageTexelIndex(id, pageX, pageY)],
                        `id ${id} page (${pageX}, ${pageY})`
                    ).to.equal(UE_COARSE_PAGE_FLAGS);
                }
            }
        }
    });

    it("does not mark coarse pages for unreferenced lights", function () {
        const fixture = makeFixture({
            flags: VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL | VSM_PROJ_FLAG_UNREFERENCED
        });
        const context = createVirtualShadowMapPageMarkingTwinContext(
            fixture.state,
            fixture.projectionData,
            fixture.view
        );
        markCoarsePages(context, fixture.numFullShadowMaps, 0, fixture.virtualShadowMapIds, 0);
        expect(countMarked(fixture.state)).to.equal(0);
    });

    it("shows why MarkCoarsePages must run before the pixel pass", function () {
        // Entry 8194 is coarse and its origin maps to page (64, 64); pixel (8, 7) also marks
        // (64, 64) with the pixel flags. The passes are plain stores, so the later pass wins.
        const makeCoarseFixture = () => {
            const uvMatrix = makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5);
            const entries = new Map<number, VirtualShadowMapProjectionShaderData>();
            for (let index = 0; index < 4; ++index) {
                entries.set(
                    BASE_ID + index,
                    makeSyntheticProjectionData({
                        clipmapLevel: 6 + index,
                        clipmapIndex: index,
                        clipmapLevelCountRemaining: 4 - index,
                        uvMatrix,
                        flags: index === 2 ? VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL : 0
                    })
                );
            }
            const state = createMarkingTwinState(markingLayoutOptions(4));
            const view = makeMarkingView({
                width: 16,
                height: 16,
                svPositionToTranslatedWorld: makeSvMatrix(-256)
            });
            const depth = new Float32Array(16 * 16);
            depth[7 * 16 + 8] = 0.75; // pixel (8, 7) -> page (64, 64)
            return {
                state,
                projectionData: packMarkingProjectionData(entries),
                view,
                depth,
                width: 16,
                directionalLightIds: [BASE_ID],
                virtualShadowMapIds: [BASE_ID, BASE_ID + 1, BASE_ID + 2, BASE_ID + 3],
                numFullShadowMaps: 4
            };
        };
        // UE order (VirtualShadowMapArray.cpp:3023-3048): coarse first, pixel second -> 25.
        const ueOrder = makeCoarseFixture();
        runMarkingTwin(ueOrder);
        expect(ueOrder.state.pageRequestFlags[pageTexelIndex(BASE_ID + 2, 64, 64)]).to.equal(
            UE_PIXEL_PAGE_FLAGS
        );
        // Reversed order -> the coarse store (17) wins at the same texel.
        const reversed = makeCoarseFixture();
        runMarkingTwin({ ...reversed, coarseFirst: false });
        expect(reversed.state.pageRequestFlags[pageTexelIndex(BASE_ID + 2, 64, 64)]).to.equal(
            UE_COARSE_PAGE_FLAGS
        );
    });

    it("matches the phase-1 clipmap output on a real directional clipmap", function () {
        // Camera at (0, 0, 1000), 8192 px wide, 90 degree FOV, 4 levels 6..9.
        // The pixel->world mapping is world = (px + 0.5 - 8, py + 0.5 - 8, -256), so the
        // distance from the clipmap origin (0, 0, 1000) is ~1000 -> absolute level 9.96 ->
        // floor 9 -> clipmap index 3 -> VSM id 8195. The page is computed independently from
        // the packed 368-byte matrix in double precision; the chosen pixel is far from a page
        // boundary (checked below).
        const cacheManager = {
            IsCacheEnabled: () => false,
            FindCreateLightCacheEntry: () => new VirtualShadowMapPerLightCacheEntry(4)
        };
        const camera = new ViewMatrices({
            ViewOrigin: { X: 0, Y: 0, Z: 1000 },
            ViewRotationMatrix: Matrix.identity(),
            ProjectionMatrix: new Matrix([
                [1, 0, 0, 0],
                [0, 1, 0, 0],
                [0, 0, 0, 1],
                [0, 0, 100, 0]
            ])
        });
        const config = new VirtualShadowMapClipmapConfig();
        config.FirstLevel = 6;
        config.LastLevel = 9;
        config.ResolutionLodBias = 0;
        config.ResolutionLodBiasMoving = 0;
        const clipmap = new VirtualShadowMapClipmap(
            cacheManager,
            {
                LightDirection: { X: 0, Y: 0, Z: -1 },
                VSMResolutionLodBias: 0,
                SourceRadius: 0,
                VSMTexelDitherScale: 0,
                LightId: 1
            },
            camera,
            { X: 8192, Y: 4320 },
            { SceneRendererPrimaryViewId: 0, PersistentViewIdIndex: 0 },
            0,
            config
        );
        expect(clipmap.GetLevelCount()).to.equal(4);

        const entries = new Map<number, VirtualShadowMapProjectionShaderData>();
        for (let index = 0; index < 4; ++index) {
            const data = clipmap.GetProjectionShaderData(index)!;
            entries.set(BASE_ID + index, data);
        }
        const projectionData = packMarkingProjectionData(entries);
        const state = createMarkingTwinState(markingLayoutOptions(4));
        const view = makeMarkingView({
            width: 16,
            height: 16,
            svPositionToTranslatedWorld: makeSvMatrix(0)
        });
        const depth = new Float32Array(16 * 16).fill(0.75);
        const result = runMarkingTwin({
            state,
            projectionData,
            view,
            depth,
            width: 16,
            directionalLightIds: [BASE_ID],
            virtualShadowMapIds: [BASE_ID, BASE_ID + 1, BASE_ID + 2, BASE_ID + 3],
            numFullShadowMaps: 4
        });

        // Independent expectation: decoded packed matrix in double precision, including the
        // shadow's PreViewTranslation (the view is the primary view, so its translation is 0).
        const handle = VirtualShadowMapHandle.MakeFromId(BASE_ID + 3);
        const decoded = decodeVirtualShadowMapProjectionShaderData(projectionData, handle);
        const m = decoded.TranslatedWorldToShadowUVMatrix.M;
        const translatedWorld = {
            X: 0.5 + decoded.PreViewTranslationHigh.X + decoded.PreViewTranslationLow.X,
            Y: 0.5 + decoded.PreViewTranslationHigh.Y + decoded.PreViewTranslationLow.Y,
            Z: 0 + decoded.PreViewTranslationHigh.Z + decoded.PreViewTranslationLow.Z
        };
        const u =
            translatedWorld.X * m[0][0] +
            translatedWorld.Y * m[1][0] +
            translatedWorld.Z * m[2][0] +
            m[3][0];
        const v =
            translatedWorld.X * m[0][1] +
            translatedWorld.Y * m[1][1] +
            translatedWorld.Z * m[2][1] +
            m[3][1];
        const w =
            translatedWorld.X * m[0][3] +
            translatedWorld.Y * m[1][3] +
            translatedWorld.Z * m[2][3] +
            m[3][3];
        const pageX = Math.floor(((u / w) * 16384) / 128);
        const pageY = Math.floor(((v / w) * 16384) / 128);
        // Guard: the expectation must not sit on a rounding boundary.
        const fractionX = ((u / w) * 16384) / 128 - pageX;
        const fractionY = ((v / w) * 16384) / 128 - pageY;
        expect(fractionX).to.be.greaterThan(0.01);
        expect(fractionX).to.be.lessThan(0.99);
        expect(fractionY).to.be.greaterThan(0.01);
        expect(fractionY).to.be.lessThan(0.99);
        expect(
            result.pageRequestFlags[pageTexelIndex(BASE_ID + 3, pageX, pageY)],
            `clipmap page (${pageX}, ${pageY})`
        ).to.equal(UE_PIXEL_PAGE_FLAGS);
    });
});
