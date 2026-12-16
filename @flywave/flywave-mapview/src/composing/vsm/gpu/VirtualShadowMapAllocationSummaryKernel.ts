/* Copyright (C) 2026 flywave.gl contributors */

/**
 * GPU compaction of the physical page allocations for the CPU band renderer.
 *
 * The flywave page-depth pass draws the allocated pages through CPU-driven band submissions
 * (`VirtualShadowMapPageDepthPass`), which need the per-handle list of allocated pages
 * `(canvasPageX, canvasPageY, physPageX, physPageY)` on the CPU
 * (`VirtualShadowMapView.scheduleAllocationReadback`).
 *
 * Reading the whole `pageTable` back every frame (1572864 u32 words = 6 MiB with the default
 * 64-entries-per-row layout) allocated a fresh 6 MiB JS ArrayBuffer + GPU staging buffer per
 * readback: measured ~210 MB/s JS heap growth, `performance.memory` 18 MB → 8 GB in 40 s, V8 GC
 * thrash and fps collapse 60 → 5 within a minute (live 2026-12-15).
 *
 * This kernel scans the physical page metadata instead: one thread per physical page reads its
 * virtual shadow map id / mip / page address and appends a 4-word record to a compact summary
 * buffer. Using `pageMeta` (not `pageTable`, which is later gated by the readiness filter and
 * filled with coarse fallback entries by `PropagateMappedMips`) guarantees the CPU mirror learns
 * every page the GPU allocated this frame, including pages whose primary page-table entry is
 * temporarily gated to the coarser fallback.
 *
 * Output record layout (u32 words): `[handleId, px | py << 16, physX, physY]`, stored in one
 * buffer after the record array followed by the u32 atomic record count (the count is the last
 * word). The CPU reads the whole fixed-size summary in a single `mapAsync` round trip.
 */

import { Fn, globalId } from "three/tsl";
import { type StorageBufferAttribute } from "three/webgpu";

import {
    VSM_EXTENDED_FLAG_UNREFERENCED,
    VSM_FLAG_ALLOCATED
} from "../VirtualShadowMapDefinitions";
import {
    VSM_PPM_FLAGS,
    VSM_PPM_MIP_LEVEL,
    VSM_PPM_PAGE_ADDRESS_X,
    VSM_PPM_PAGE_ADDRESS_Y,
    VSM_PPM_STRIDE,
    VSM_PPM_VIRTUAL_SHADOW_MAP_ID
} from "../reference/VirtualShadowMapPageTableAccess";
import { type VirtualShadowMapGpuBuffers } from "./VirtualShadowMapGpuBuffers";
import {
    type TslNode,
    If,
    atomicAdd,
    atomicStore,
    storageOf,
    uint,
    uniform
} from "./VirtualShadowMapTslInterop";

/** Words per allocated-page record: handleId, packed page, physX, physY. */
export const VSM_ALLOCATION_SUMMARY_RECORD_WORDS = 4;
/** Scan kernel workgroup size; the dispatch is `ceil(capacity / size)`. */
export const VSM_ALLOCATION_SUMMARY_GROUP_SIZE = 64;

/** Index of the atomic record count inside the single summary buffer. */
export function allocationSummaryCountWord(capacity: number): number {
    return capacity * VSM_ALLOCATION_SUMMARY_RECORD_WORDS;
}

/** The kernels + uniforms driving one allocation-summary pass. */
export interface IVirtualShadowMapAllocationSummaryKernels {
    /** Zeroes the atomic record count. */
    clear: { kernel: TslNode; dispatch: [number, number, number] };
    /** Scans the physical page metadata for the clipmap's levels and appends valid pages. */
    scan: { kernel: TslNode; dispatch: [number, number, number] };
    /** Base handle id of the clipmap (first level). */
    readonly baseHandleUniform: TslNode;
    /** Number of clipmap levels to scan. */
    readonly levelCountUniform: TslNode;
}

/**
 * Builds the allocation-summary kernels.
 *
 * Layout of `summaryAttribute`: `capacity * 4` record words followed by the u32 record count.
 * Every access goes through the atomic view (record writes are atomic stores), so one buffer
 * binding serves both the atomic counter and the records.
 *
 * @param buffers VSM storage buffers (`pageMeta` read-only view + layout uniforms).
 * @param summaryAttribute `[handleId, packedPage, physX, physY] x capacity` + 1 count word.
 * @param capacity Maximum number of records (must be >= maxPhysicalPages).
 */
export function createVirtualShadowMapAllocationSummaryKernels(
    buffers: VirtualShadowMapGpuBuffers,
    summaryAttribute: StorageBufferAttribute,
    capacity: number
): IVirtualShadowMapAllocationSummaryKernels {
    const pageMeta = buffers.views("pageMeta").ro;
    const layout = buffers.layout;
    const summary = storageOf(summaryAttribute, "uint", summaryAttribute.count).toAtomic();
    const countIndex = allocationSummaryCountWord(capacity);
    const baseHandle = uniform(0, "uint");
    const levelCount = uniform(0, "uint");
    const capacityUniform = uniform(capacity, "uint");
    const physicalPageRowMask = uniform(
        layout.pageManagement.uniforms.PhysicalPageRowMask,
        "uint"
    );
    const physicalPageRowShift = uniform(
        layout.pageManagement.uniforms.PhysicalPageRowShift,
        "uint"
    );

    const clearKernel = Fn(() => {
        atomicStore(summary.element(uint(countIndex)), uint(0));
    })().computeKernel([1, 1, 1]);

    const scanKernel = Fn(() => {
        // globalId.x: one global thread per physical page, bounded by capacity.
        const physicalPageIndex: TslNode = globalId.x;
        If(physicalPageIndex.lessThan(capacityUniform), () => {
            const metaBase = physicalPageIndex.mul(uint(VSM_PPM_STRIDE));
            const flags = pageMeta.element(metaBase.add(uint(VSM_PPM_FLAGS))).toVar();
            const virtualShadowMapId = pageMeta
                .element(metaBase.add(uint(VSM_PPM_VIRTUAL_SHADOW_MAP_ID)))
                .toVar();
            const mipLevel = pageMeta.element(metaBase.add(uint(VSM_PPM_MIP_LEVEL))).toVar();
            const pageAddressX = pageMeta
                .element(metaBase.add(uint(VSM_PPM_PAGE_ADDRESS_X)))
                .toVar();
            const pageAddressY = pageMeta
                .element(metaBase.add(uint(VSM_PPM_PAGE_ADDRESS_Y)))
                .toVar();
            const allocated = flags.bitAnd(uint(VSM_FLAG_ALLOCATED)).notEqual(uint(0));
            const unreferenced = flags
                .bitAnd(uint(VSM_EXTENDED_FLAG_UNREFERENCED))
                .notEqual(uint(0));
            const inClipmap = virtualShadowMapId
                .greaterThanEqual(baseHandle)
                .and(virtualShadowMapId.lessThan(baseHandle.add(levelCount)));
            If(
                allocated
                    .and(unreferenced.not())
                    .and(inClipmap)
                    .and(mipLevel.equal(uint(0))),
                () => {
                    const slot = atomicAdd(summary.element(uint(countIndex)), uint(1)).toVar();
                    If(slot.lessThan(capacityUniform), () => {
                        const base = slot.mul(uint(VSM_ALLOCATION_SUMMARY_RECORD_WORDS));
                        atomicStore(summary.element(base), virtualShadowMapId);
                        atomicStore(
                            summary.element(base.add(uint(1))),
                            pageAddressX.bitOr(pageAddressY.shiftLeft(uint(16)))
                        );
                        atomicStore(
                            summary.element(base.add(uint(2))),
                            physicalPageIndex.bitAnd(physicalPageRowMask)
                        );
                        atomicStore(
                            summary.element(base.add(uint(3))),
                            physicalPageIndex.shiftRight(physicalPageRowShift)
                        );
                    });
                }
            );
        });
    })().computeKernel([VSM_ALLOCATION_SUMMARY_GROUP_SIZE, 1, 1]);

    return {
        clear: { kernel: clearKernel, dispatch: [1, 1, 1] },
        scan: {
            kernel: scanKernel,
            dispatch: [
                Math.ceil(capacity / VSM_ALLOCATION_SUMMARY_GROUP_SIZE),
                1,
                1
            ]
        },
        baseHandleUniform: baseHandle,
        levelCountUniform: levelCount
    };
}
