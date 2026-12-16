/* Copyright (C) 2025 flywave.gl contributors */

/**
 * CPU-side per-page dispatch scheduling, aligned with UE's `FPerPageShaderDispatcher`
 * (Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.cpp:1524-1667)
 * and with `FPerPageDispatchSetup` (VirtualShadowMapPerPageDispatch.ush:11-121).
 *
 * UE launches one pass per bin under a 3D dispatch so that a shadow map only visits the mip levels
 * that can actually be reached:
 *
 *   bin 0: 8 x 8 groups of 8 x 8 threads per VSM   (4096 threads, MinMipLevel 0..1)
 *   bin 1: 4 x 4 groups                           (1024 threads, MinMipLevel 2..3)
 *   bin 2: 1 x 1 group                            (64 threads,   MinMipLevel 4..5)
 *   bin 3: one thread per VSM id                  (single-page maps and MinMipLevel >= 6)
 *
 * This step only drives bin 0 (the three kernels implemented here use either a flat dispatch or,
 * for ClearPageTable, bin 0), but the whole bin structure is implemented so later kernel steps do
 * not have to change it.
 */

import {
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_MAX_MIP_LEVELS,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS
} from "../VirtualShadowMapDefinitions";
import { CalcLevelDimsPages } from "../VirtualShadowMapPageAccess";

/** FVirtualShadowMapPerPageShader::ThreadGroupSizeXY (.cpp:1503-1516). */
export const VSM_PER_PAGE_THREAD_GROUP_SIZE_XY = 8;
/** FPerPageShaderDispatcher::BinCount (.cpp:1538). */
export const VSM_PER_PAGE_BIN_COUNT = 4;
/** FPerPageShaderDispatcher::BinDispatchGroupDimXY (.cpp:1539-1548). */
export const VSM_PER_PAGE_BIN_DISPATCH_GROUP_DIM_XY = [8, 4, 1, 0] as const;
/** LightType_Directional (LightDefinitions.h:5). */
const LIGHT_TYPE_DIRECTIONAL = 0;

/** VirtualShadowMapArray.h:58-61 */
export function isSinglePageVirtualShadowMap(virtualShadowMapId: number): boolean {
    return virtualShadowMapId < VSM_MAX_SINGLE_PAGE_SHADOW_MAPS;
}

/**
 * FPerPageShaderDispatcher::CalcBin (.cpp:1550-1565).
 *
 * `MinMipLevel` is the projection data field of the same name; single-page shadow maps and mips
 * that start at 6 or above fall into the thread-per-id bin.
 */
export function calcVirtualShadowMapPerPageBin(
    virtualShadowMapId: number,
    minMipLevel: number
): number {
    if (isSinglePageVirtualShadowMap(virtualShadowMapId)) {
        return VSM_PER_PAGE_BIN_COUNT - 1;
    }
    if (minMipLevel < 6) {
        return Math.floor(minMipLevel / 2);
    }
    return VSM_PER_PAGE_BIN_COUNT - 1;
}

/** One bin after the counting sort (.cpp:1600-1634). */
export interface IVirtualShadowMapPerPageBin {
    /** First element of this bin inside the VirtualShadowMapIds buffer. */
    idsOffset: number;
    numIds: number;
}

/** One dispatch the harness has to issue (the UE `AddPass` lambda, .cpp:1649-1665). */
export interface IVirtualShadowMapPerPagePass {
    binIndex: number;
    idsOffset: number;
    numIds: number;
    /** `VirtualShadowMapPerPageShader.PerPageDispatchDimXY`. */
    perPageDispatchDimXY: number;
    /** `VirtualShadowMapPerPageShader.bUseThreadPerId`. */
    useThreadPerId: boolean;
    /** `FComputeShaderUtils::Dispatch` group count. */
    dispatch: [number, number, number];
}

/** Result of {@link VirtualShadowMapPerPageBinBuilder.build}. */
export interface IVirtualShadowMapPerPageDispatch {
    /** Counting-sorted ids (VirtualShadowMapIds SRV). */
    ids: Uint32Array;
    /** Per-bin offsets/counts in `ids` order. */
    bins: IVirtualShadowMapPerPageBin[];
    /** Non-empty bins in dispatch order. */
    passes: IVirtualShadowMapPerPagePass[];
}

/**
 * `FPerPageShaderDispatcher::FBuilder` (.cpp:1572-1599) plus
 * `FPerPageShaderDispatcher::Init` (.cpp:1600-1634).
 */
export class VirtualShadowMapPerPageBinBuilder {
    private readonly m_entryIds: number[] = [];
    private readonly m_entryBins: number[] = [];

    /** `FBuilder::Add` (.cpp:1578-1588); INDEX_NONE (-1) ids are skipped. */
    add(virtualShadowMapId: number, minMipLevel: number): void {
        if (virtualShadowMapId === -1) return;
        this.m_entryIds.push(virtualShadowMapId >>> 0);
        this.m_entryBins.push(calcVirtualShadowMapPerPageBin(virtualShadowMapId, minMipLevel));
    }

    /** `FBuilder::Reserve` (.cpp:1591-1594) is a capacity hint in UE; arrays grow here. */
    reserve(num: number): void {
        void num;
    }

    /** Counting sort into a flat id buffer, then the per-bin dispatch descriptors. */
    build(): IVirtualShadowMapPerPageDispatch {
        const bins: IVirtualShadowMapPerPageBin[] = [];
        let offset = 0;
        for (let binIndex = 0; binIndex < VSM_PER_PAGE_BIN_COUNT; ++binIndex) {
            let numIds = 0;
            for (const entryBin of this.m_entryBins) {
                if (entryBin === binIndex) numIds += 1;
            }
            bins.push({ idsOffset: offset, numIds });
            offset += numIds;
        }

        const ids = new Uint32Array(this.m_entryIds.length);
        const writeCursor = bins.map(bin => bin.idsOffset);
        for (let i = 0; i < this.m_entryIds.length; ++i) {
            const binIndex = this.m_entryBins[i];
            ids[writeCursor[binIndex]++] = this.m_entryIds[i];
        }

        const passes: IVirtualShadowMapPerPagePass[] = [];
        for (let binIndex = 0; binIndex < VSM_PER_PAGE_BIN_COUNT; ++binIndex) {
            const bin = bins[binIndex];
            if (bin.numIds === 0) continue;
            const groupDim = VSM_PER_PAGE_BIN_DISPATCH_GROUP_DIM_XY[binIndex];
            if (groupDim === 0) {
                // bUseThreadPerId: "here it is just a row pitch" (.cpp:1655-1659).
                const numThreadGroups = Math.ceil(
                    bin.numIds /
                        (VSM_PER_PAGE_THREAD_GROUP_SIZE_XY * VSM_PER_PAGE_THREAD_GROUP_SIZE_XY)
                );
                passes.push({
                    binIndex,
                    idsOffset: bin.idsOffset,
                    numIds: bin.numIds,
                    perPageDispatchDimXY: numThreadGroups * VSM_PER_PAGE_THREAD_GROUP_SIZE_XY,
                    useThreadPerId: true,
                    dispatch: [numThreadGroups, 1, 1]
                });
            } else {
                passes.push({
                    binIndex,
                    idsOffset: bin.idsOffset,
                    numIds: bin.numIds,
                    perPageDispatchDimXY: groupDim * VSM_PER_PAGE_THREAD_GROUP_SIZE_XY,
                    useThreadPerId: false,
                    dispatch: [groupDim, groupDim, bin.numIds]
                });
            }
        }

        return { ids, bins, passes };
    }
}

/** One page visited by the serial (and by the per-page parallel) traversal. */
export interface IVirtualShadowMapPageVisit {
    mipLevel: number;
    pageAddress: [number, number];
}

/**
 * `FPerPageDispatchSetup::GetLoopEnd` (VirtualShadowMapPerPageDispatch.ush:74-77):
 * `VSM_LEVEL0_DIM_PAGES_XY >> MipLevel`.
 */
export function getPerPageLoopEnd(mipLevel: number): number {
    return VSM_LEVEL0_DIM_PAGES_XY >>> mipLevel;
}

/** Mip range a per-page pass visits (VirtualShadowMapPerPageDispatch.ush:79-99). */
export interface IVirtualShadowMapPerPageMipRange {
    mipLevelStart: number;
    mipLevelEnd: number;
}

/**
 * `FPerPageDispatchSetup::ExecuteInternal` mip range (VirtualShadowMapPerPageDispatch.ush:79-99):
 * single-page maps visit the last mip only, directional lights stop after level 0, and
 * `ProjectionData.MinMipLevel` raises the start.
 */
export function calcVirtualShadowMapPerPageMipRange(
    isSinglePage: boolean,
    minMipLevel: number,
    lightType: number
): IVirtualShadowMapPerPageMipRange {
    if (isSinglePage) {
        return {
            mipLevelStart: VSM_MAX_MIP_LEVELS - 1,
            mipLevelEnd: VSM_MAX_MIP_LEVELS
        };
    }
    let mipLevelEnd = VSM_MAX_MIP_LEVELS;
    if (lightType === LIGHT_TYPE_DIRECTIONAL) {
        mipLevelEnd = 1;
    }
    return { mipLevelStart: minMipLevel, mipLevelEnd };
}

/**
 * Ascending `(mipLevel, pageY, pageX)` traversal of one virtual shadow map — the serialization
 * order of the CPU twin (`reference/VirtualShadowMapPhysicalPageManagement.ts`
 * `forEachPageOfVirtualShadowMap`).
 */
export function forEachVirtualShadowMapPage(
    isSinglePage: boolean,
    minMipLevel: number,
    lightType: number,
    callback: (visit: IVirtualShadowMapPageVisit) => void
): void {
    const range = calcVirtualShadowMapPerPageMipRange(isSinglePage, minMipLevel, lightType);
    for (let mipLevel = range.mipLevelStart; mipLevel < range.mipLevelEnd; ++mipLevel) {
        const loopEndXY = getPerPageLoopEnd(mipLevel);
        for (let pageY = 0; pageY < loopEndXY; ++pageY) {
            for (let pageX = 0; pageX < loopEndXY; ++pageX) {
                callback({ mipLevel, pageAddress: [pageX, pageY] });
            }
        }
    }
}

/**
 * Pages per virtual shadow map for one mip level, i.e. `CalcLevelDimsPages(MipLevel)` from
 * VirtualShadowMapPageAccessCommon.ush:77-80. Re-exported so the kernels and the twin agree on the
 * page table dimensions without importing the page access module twice.
 */
export function getPageTableDimPages(mipLevel: number): number {
    return CalcLevelDimsPages(mipLevel);
}
