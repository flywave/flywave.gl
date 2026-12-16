/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Flywave-only compute kernel: gate the physical page table to the pages the CPU band renderer
 * actually rasterized into the physical pool this frame.
 *
 * The UE page-table update (`UpdatePhysicalPages`) runs on the GPU before the band renderer has
 * learned the new allocations (its summary readback is async and lands a frame later). A page
 * newly allocated by the GPU therefore has a valid page-table entry but an empty pool region, so
 * receivers sampling it see "no occluder" and their shadows vanish until the readback lands.
 *
 * `PropagateMappedMips` (ported in `VirtualShadowMapPageFlagKernels.ts`) fills every invalid
 * page-table cell with a fallback entry pointing at the nearest mapped coarser clipmap page.
 * This kernel runs immediately before it and clears the primary entries whose (virtual cell,
 * physical page) pair is not in the CPU's ready set, reusing that engine fallback for newly
 * allocated pages: they are covered by coarser already-drawn pages for one frame instead of
 * dropping their shadows, and the next frame's ready set (after the readback) restores the crisp
 * primary entries.
 *
 * Ready set layout: `ready[physicalIndex]` holds `level * 16384 + canvasY * 128 + canvasX + 1`
 * for the virtual page the CPU drew into that physical pool page this frame, or 0. A page-table
 * entry passes only when its physical cell's ready key matches its own virtual cell, so a
 * physical page reused by the allocator for a different virtual page is gated too.
 */

import { Fn, globalId } from "three/tsl";
import { type StorageBufferAttribute } from "three/webgpu";

import {
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_LOG2_LEVEL0_DIM_PAGES_XY,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_PAGE_TABLE_TEX2D_SIZE_X,
    VSM_PAGE_TABLE_TEX2D_SIZE_Y
} from "../VirtualShadowMapDefinitions";
import { type VirtualShadowMapGpuBuffers } from "./VirtualShadowMapGpuBuffers";
import { type TslNode, If, select, storageOf, uint, uniform } from "./VirtualShadowMapTslInterop";

/** Pages per clipmap level (128 x 128). */
export const VSM_READINESS_PAGES_PER_LEVEL =
    VSM_LEVEL0_DIM_PAGES_XY * VSM_LEVEL0_DIM_PAGES_XY;
const VSM_READINESS_LOG2_PAGES_PER_LEVEL = VSM_LOG2_LEVEL0_DIM_PAGES_XY * 2;
const VSM_READINESS_GROUP_SIZE = 64;

/** One compute dispatch gating the clipmap levels' page tables to the ready physical pages. */
export interface IVirtualShadowMapPageTableReadinessKernel {
    kernel: TslNode;
    dispatch: [number, number, number];
}

/**
 * Builds the readiness-filter kernel.
 *
 * @param buffers VSM storage buffers (`pageTable` read/write view + layout uniforms).
 * @param readyAttribute u32 storage buffer indexed by physical page index holding the ready key.
 * @param options Clipmap base handle, level count and physical pool pages per row.
 */
export function createVirtualShadowMapPageTableReadinessKernel(
    buffers: VirtualShadowMapGpuBuffers,
    readyAttribute: StorageBufferAttribute,
    options: {
        baseHandle: number;
        levelCount: number;
        physicalPagesX: number;
    }
): IVirtualShadowMapPageTableReadinessKernel {
    const pageTable = buffers.views("pageTable").rw;
    const layout = buffers.layout;
    const ready = storageOf(readyAttribute, "uint", readyAttribute.count);
    const readyCount = uniform(readyAttribute.count, "uint");
    const pageTableWidth = uniform(layout.pageTableWidth, "uint");
    const pageTableRowShift = uniform(
        layout.pageManagement.uniforms.PageTableRowShift,
        "uint"
    );
    const pageTableRowMask = uniform(layout.pageManagement.uniforms.PageTableRowMask, "uint");
    const baseHandle = uniform(options.baseHandle, "uint");
    const levelCount = uniform(options.levelCount, "uint");
    const physicalPagesX = uniform(options.physicalPagesX, "uint");

    const kernel = Fn(() => {
        const thread: TslNode = globalId.x;
        const level = thread.shiftRight(uint(VSM_READINESS_LOG2_PAGES_PER_LEVEL)).toVar();
        const pageIndex = thread.bitAnd(uint(VSM_READINESS_PAGES_PER_LEVEL - 1)).toVar();
        If(level.lessThan(levelCount), () => {
            const px = pageIndex.bitAnd(uint(VSM_LEVEL0_DIM_PAGES_XY - 1)).toVar();
            const py = pageIndex.shiftRight(uint(VSM_LOG2_LEVEL0_DIM_PAGES_XY)).toVar();
            // CalcPageTableLevelOffset (PageAccessCommon.ush:127-155) for full (clipmap) VSM
            // handles, mip 0; same addressing as the allocation summary kernel.
            const handleId = baseHandle.add(level).toVar();
            const fullId = handleId
                .sub(uint(VSM_MAX_SINGLE_PAGE_SHADOW_MAPS))
                .add(uint(1))
                .toVar();
            const offsetX = fullId
                .bitAnd(pageTableRowMask)
                .mul(uint(VSM_PAGE_TABLE_TEX2D_SIZE_X))
                .toVar();
            const offsetY = fullId
                .shiftRight(pageTableRowShift)
                .mul(uint(VSM_PAGE_TABLE_TEX2D_SIZE_Y))
                .toVar();
            const tableIndex = offsetY.add(py).mul(pageTableWidth).add(offsetX.add(px)).toVar();
            const word = pageTable.element(tableIndex).toVar();
            // ShadowDecodePageTable (PageAccessCommon.ush:277-287): only primary entries
            // (anyLODValid && LODOffset == 0) are candidates; fallback entries are built later by
            // PropagateMappedMips from the surviving primaries.
            const anyLodValid = word.shiftRight(uint(31)).notEqual(uint(0));
            const lodOffset = word.shiftRight(uint(20)).bitAnd(uint(0x3f));
            If(anyLodValid.and(lodOffset.equal(uint(0))), () => {
                const physX = word.bitAnd(uint(0x3ff));
                const physY = word.shiftRight(uint(10)).bitAnd(uint(0x3ff));
                const physicalIndex = physY.mul(physicalPagesX).add(physX).toVar();
                const inRange = physicalIndex.lessThan(readyCount);
                const safeIndex = select(inRange, physicalIndex, uint(0)).toVar();
                const readyKey = ready.element(safeIndex).toVar();
                const cellKey = level
                    .mul(uint(VSM_READINESS_PAGES_PER_LEVEL))
                    .add(py.shiftLeft(uint(VSM_LOG2_LEVEL0_DIM_PAGES_XY)))
                    .add(px)
                    .add(uint(1))
                    .toVar();
                If(inRange.not().or(readyKey.notEqual(cellKey)), () => {
                    pageTable.element(tableIndex).assign(uint(0));
                });
            });
        });
    })().computeKernel([VSM_READINESS_GROUP_SIZE, 1, 1]);

    return {
        kernel,
        dispatch: [
            Math.ceil(
                (options.levelCount * VSM_READINESS_PAGES_PER_LEVEL) / VSM_READINESS_GROUP_SIZE
            ),
            1,
            1
        ]
    };
}
