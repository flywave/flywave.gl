/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Phase-6 per-page HZB kernels, ported line by line from Unreal Engine 5.8.4:
 *
 *   - BuildHZBPerPageCS + BuildHZBPerPage
 *       VirtualShadowMapPhysicalPageManagement.usf:1809-1827, 1707-1801
 *       (numthreads TILE_THREAD_GROUP_SIZE_XY = 16x16, TILES_PER_PAGE_1D = 16 groups per page)
 *   - BuildHZBPerPageTopCS + BuildHZBPerPageTop
 *       VirtualShadowMapPhysicalPageManagement.usf:1896-1913, 1850-1893
 *       (TOP_MIP_TILE_SIZE_XY = 4, TOP_MIP_TILE_THREAD_GROUP_SIZE_XY = 2x2, one group per page)
 *   - InitialTilePixelPositionForReduction2x2: ReductionCommon.ush:25-41
 *   - SelectPagesForHZBAndUpdateDirtyFlagsCS (phase 2, VirtualShadowMapPageFlagKernels.ts)
 *     produces the build input (hzbArgs + pagesForHZB).
 *   - The pyramid consumer is ported in {@link createHZBVisibleTestKernels}: the non-Nanite
 *     instance-occlusion call of VirtualShadowMapBuildPerPageDrawCommands.usf:320
 *     (`IsVisibleMaskedHZB(handle, MipLevel, Rect, true, true, 0U, 0xFFFFFFFF, ...)`) with
 *     IsVisibleMaskedHZB / IsPageVisibleHZB (VirtualShadowMapPageOverlap.ush:275-332), the
 *     page-level clamp branch of SetupPageHZBRect (.ush:228-234) and IsVisibleHZBArray
 *     (NaniteHZBCull.ush:265-270; inverted Z: visible iff `Rect.Depth >= MinDepth`).
 *
 * Mechanism substitutions (each with an equivalence argument):
 *   - UE's seven `RWTexture2DArray<float>` mips (64..1 texels per physical page) become one u32
 *     storage buffer with a page-major segment layout (f32 stored bitcast, like UE's uint pool).
 *     WGSL cannot write texture arrays; the flywave Nanite HZB storage-buffer pyramid is the
 *     precedent. Segment layout: [64^2 | 32^2 | 16^2 | 8^2 | 4^2 | 2^2 | 1^2] = 5461 words.
 *   - UE reads the pool through Gather4 on `Texture2DArray<uint>` + asfloat; the flywave pool is
 *     the phase-3 depth attachment read with `textureLoad` (the phase-4 sampling chain binds the
 *     same texture in fragments). A 2x2 gather is four loads; min is order independent.
 *   - UE dispatches both build passes indirectly from hzbArgs; three has no indirect dispatch, so
 *     the kernels dispatch at the fixed maximum and every group guards against the GPU-produced
 *     group counts (args[0] base / args[4] top). The no-op groups are exactly UE's out-of-range
 *     `SV_DispatchThreadID` early return.
 *   - UE's `GroupMemoryBarrierWithGroupSync` inside the reduction loop is conditional on
 *     `(ReduceBankSize << 2) > LaneCount` (a wave-local LDS coherence optimisation). WGSL gives no
 *     wave-local coherence guarantee, so the port takes the barrier unconditionally - a superset
 *     of the synchronisation points that cannot change the reduced values.
 *   - Single HZB slice: the flywave port has no static-cache slice (StaticHZBArrayIndex = 0, the
 *     phase-2 decision), so UE's static/dynamic merge `max(StaticDeviceZ, Gather4)` degenerates to
 *     the dynamic gather alone (max with 0.0, and 0.0 is reversed-far).
 *   - UE addresses page flags through the page-flag texture tower; the flywave page flags are the
 *     flat u32 arena of `VirtualShadowMapGpuLayout.pageFlagsMips`. The cull test accumulates the
 *     same offsets at runtime (sum of level dims below mipLevel), identical to the constant table.
 *   - The serial kernel variants exist for CPU-twin parity runs only. The reduction is a chain of
 *     exact `min` operations (no rounding), so the serial kernels' read-back-from-lower-mip order
 *     yields bit-identical segments without LDS; the normal kernels keep UE's LDS tree exactly.
 */

import { Fn, globalId, workgroupId } from "three/tsl";

import { VSM_MAX_MIP_LEVELS, VSM_PAGE_SIZE } from "../VirtualShadowMapDefinitions";
import { type VirtualShadowMapGpuBuffers } from "./VirtualShadowMapGpuBuffers";
import {
    calcPageTableLevelOffset,
    decodePageTable,
    physicalIndexToPageAddress,
    VSM_GPU_LOG2_TILES_PER_PAGE_1D,
    VSM_GPU_TILES_PER_PAGE_1D
} from "./VirtualShadowMapPageFlagKernels";
import { type IVirtualShadowMapGpuLayoutUniforms } from "./VirtualShadowMapPageManagementKernels";
import {
    type TslNode,
    type WorkgroupArrayNode,
    atomicLoad,
    bitcast,
    clamp,
    float,
    If,
    int,
    ivec2,
    localId,
    max,
    min,
    select,
    uint,
    uintBitsToFloat,
    uniform,
    vsmLoop as Loop,
    workgroupArray,
    workgroupBarrier
} from "./VirtualShadowMapTslInterop";
import { textureLoad } from "./VirtualShadowMapTslInterop";

/** HZB mip dimensions per physical page (64, 32, 16, 8, 4, 2, 1). */
export const VSM_HZB_MIP_DIMS = [64, 32, 16, 8, 4, 2, 1] as const;

/** Total u32 words of one physical page's HZB segment (sum of the seven mip dims squared). */
export const VSM_HZB_WORDS_PER_PAGE = VSM_HZB_MIP_DIMS.reduce((sum, dim) => sum + dim * dim, 0);

/** Segment start offset of each mip inside one page's HZB block. */
export const VSM_HZB_MIP_OFFSETS: readonly number[] = (() => {
    const offsets: number[] = [];
    let cursor = 0;
    for (const dim of VSM_HZB_MIP_DIMS) {
        offsets.push(cursor);
        cursor += dim * dim;
    }
    return offsets;
})();

/** Words per cull-test request (see {@link VSM_HZB_CULL_REQUEST_LAYOUT}). */
export const VSM_HZB_CULL_REQUEST_WORDS = 8;

/** Fixed upper bound on the cull-test requests uploaded per frame. */
export const VSM_HZB_MAX_CULL_REQUESTS = 4096;

/**
 * Cull-test request word layout (CPU uploads, GPU reads):
 * [0] virtual shadow map id (0xffffffff = invalid, always visible), [1] mip level,
 * [2..5] inclusive pixel rect x0/y0/x1/y1 in the level's virtual canvas,
 * [6] nearest device depth as uint bits, [7] reserved.
 */
export const VSM_HZB_CULL_REQUEST_LAYOUT = {
    vsmId: 0,
    mipLevel: 1,
    rect: 2,
    nearestDepthBits: 6
} as const;

/**
 * `InitialTilePixelPositionForReduction2x2` (ReductionCommon.ush:25-41), CPU reference and test
 * twin. `SignedRightShift` with a negative amount is a left shift; UE UNROLLs the loop.
 */
export function initialTilePixelPositionForReduction2x2(
    tileSizeLog2: number,
    sharedArrayId: number
): { x: number; y: number } {
    let x = 0;
    let y = 0;
    for (let i = 0; i < tileSizeLog2; ++i) {
        const destBitId = tileSizeLog2 - 1 - i;
        const destBitMask = 1 << destBitId;
        // UE SignedRightShift (ReductionCommon.ush:8-17): a POSITIVE amount shifts LEFT, a
        // negative one shifts RIGHT.
        const apply = (mask: number, shift: number): number =>
            shift > 0 ? mask & ((sharedArrayId << shift) >>> 0) : mask & (sharedArrayId >>> -shift);
        x |= apply(destBitMask, destBitId - (i * 2 + 0));
        y |= apply(destBitMask, destBitId - (i * 2 + 1));
    }
    return { x, y };
}

/**
 * CPU twin of the UNROLLED GPU form below: the exact four static terms with hard-coded
 * shifts, evaluated on a JS number. Lets a table test prove the unrolled arithmetic is the
 * same bijection as {@link initialTilePixelPositionForReduction2x2} (the GPU form cannot be
 * evaluated CPU-side). Keep in lockstep with {@link initialTilePosition4Gpu}.
 */
export function initialTilePositionUnrolledCpu(
    sharedArrayId: number
): { x: number; y: number } {
    const id = sharedArrayId >>> 0;
    const x =
        (((id << 3) & 8) | (id & 4) | ((id >>> 3) & 2) | ((id >>> 6) & 1)) >>> 0;
    const y =
        (((id << 2) & 8) | ((id >>> 1) & 4) | ((id >>> 4) & 2) | ((id >>> 7) & 1)) >>> 0;
    return { x, y };
}

/**
 * Kernel form of the same helper with TileSizeLog2 = LOG2_TILE_SIZE_XY - 1 = 4 (the build
 * kernel's only call site), UNROLLed into four static terms. UE SignedRightShift semantics
 * (ReductionCommon.ush:8-17): positive amount = LEFT shift, negative = RIGHT shift. The even
 * id bits end up in x reversed, the odd ones in y reversed.
 */
function initialTilePosition4Gpu(sharedArrayId: TslNode): { x: TslNode; y: TslNode } {
    // i = 0..3, DestBitId = 3..0; SignedRightShift(id, DestBitId - 2i [+1 for y]).
    const x = sharedArrayId
        .shiftLeft(uint(3))
        .bitAnd(uint(8))
        .bitOr(sharedArrayId.bitAnd(uint(4)))
        .bitOr(sharedArrayId.shiftRight(uint(3)).bitAnd(uint(2)))
        .bitOr(sharedArrayId.shiftRight(uint(6)).bitAnd(uint(1)));
    const y = sharedArrayId
        .shiftLeft(uint(2))
        .bitAnd(uint(8))
        .bitOr(sharedArrayId.shiftRight(uint(1)).bitAnd(uint(4)))
        // i = 2: destBitId(1) - (2*2 + 1) = -4, i.e. (id >> 4) & 2. This term used to be
        // shiftRight(5), which collapsed the mapping to 128 distinct positions (half of the
        // threads overwrote each other and half of the mip-0 words were never written).
        .bitOr(sharedArrayId.shiftRight(uint(4)).bitAnd(uint(2)))
        .bitOr(sharedArrayId.shiftRight(uint(7)).bitAnd(uint(1)));
    return { x, y };
}

export interface IHZBBuildKernels {
    /** UE BuildHZBPerPageCS (mips 64..4, 16x16 groups of 16x16 threads). */
    buildPerPage: { kernel: TslNode; dispatch: [number, number, number] };
    /** UE BuildHZBPerPageTopCS (mips 2 and 1, groups of 2x2 threads). */
    buildPerPageTop: { kernel: TslNode; dispatch: [number, number, number] };
    /** Serial twin of both passes in one kernel (CPU-parity runs; writes all seven mips). */
    serial: { kernel: TslNode; dispatch: [number, number, number] };
}

/**
 * The HZB build kernels. Dispatch: MaxPhysicalPages * 16 groups (base) / MaxPhysicalPages groups
 * (top), each guarded by the GPU-produced group counts in `hzbArgs` [0] / [4].
 */
export function createHZBBuildKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    poolTexture: unknown
): IHZBBuildKernels {
    const hzbArgs = buffers.views("hzbArgs").atomic;
    const pagesForHZB = buffers.views("pagesForHZB").rw;
    const hzb = buffers.views("hzb").rw;

    const maxPages = buffers.layout.maxPhysicalPages;

    /** Flat word index of one texel inside the page-major pyramid. */
    const wordIndex = (page: TslNode, mip: number, x: TslNode, y: TslNode): TslNode =>
        page
            .mul(uint(VSM_HZB_WORDS_PER_PAGE))
            .add(uint(VSM_HZB_MIP_OFFSETS[mip]))
            .add(y.mul(uint(VSM_HZB_MIP_DIMS[mip])))
            .add(x);

    // ---------------------------------------------------------------- base build (64..4) ----
    const lds = workgroupArray("float", 256) as WorkgroupArrayNode;

    const buildPerPageKernel = Fn(() => {
        // UE: SV_GroupID (one group per 32x32 tile) — TSL's `globalId` is the GLOBAL thread
        // index (dispatch * workgroup size), so only the first groups would ever be active.
        const group: TslNode = workgroupId.x;
        const groupCount = atomicLoad(hzbArgs.element(uint(0))).toVar();
        const active = group.lessThan(groupCount).toVar();
        // pagesForHZB[group >> LOG2_TILES_PER_PAGE_1D] (the list slot SelectPagesForHZB wrote).
        const pageSlot = select(
            active,
            group.shiftRight(uint(VSM_GPU_LOG2_TILES_PER_PAGE_1D)),
            uint(0)
        ).toVar();
        const pageIndex = pagesForHZB.element(pageSlot).toVar();
        const tileIndex = group.bitAnd(uint(VSM_GPU_TILES_PER_PAGE_1D - 1));
        const tileX = tileIndex.bitAnd(uint(3));
        const tileY = tileIndex.shiftRight(uint(2));
        const pageAddress = physicalIndexToPageAddress(uniforms, pageIndex);

        const threadIndex: TslNode = localId.y.mul(uint(16)).add(localId.x);
        const remap = initialTilePosition4Gpu(threadIndex);
        // Page-local 128x128 source position of this thread's 2x2 footprint.
        const localX = tileX
            .mul(uint(32))
            .add(remap.x.shiftLeft(uint(1)))
            .toVar();
        const localY = tileY
            .mul(uint(32))
            .add(remap.y.shiftLeft(uint(1)))
            .toVar();
        const srcX = pageAddress.x.mul(uint(VSM_PAGE_SIZE)).add(localX).toInt().toVar();
        const srcY = pageAddress.y.mul(uint(VSM_PAGE_SIZE)).add(localY).toInt().toVar();

        // Gather4VisZ -> four depth loads; min is order independent (.usf:1754-1766).
        const d00 = float(textureLoad(poolTexture, ivec2(srcX, srcY), 0));
        const d10 = float(textureLoad(poolTexture, ivec2(srcX.add(int(1)), srcY), 0));
        const d01 = float(textureLoad(poolTexture, ivec2(srcX, srcY.add(int(1))), 0));
        const d11 = float(textureLoad(poolTexture, ivec2(srcX.add(int(1)), srcY.add(int(1))), 0));
        const minZ0 = min(min(d00, d10), min(d01, d11)).toVar();

        // SharedMinDeviceZ[GroupThreadIndex] = MinDeviceZ (.usf:1772)
        lds.element(threadIndex).assign(minZ0);

        // Base level 64^2: OutPixelPos = SrcPos >> 1 (.usf:1775-1777).
        const outX = localX.shiftRight(uint(1)).toVar();
        const outY = localY.shiftRight(uint(1)).toVar();
        If(active, () => {
            hzb.element(wordIndex(pageIndex, 0, outX, outY)).assign(bitcast(minZ0, "uint"));
        });

        // Build the next 4 levels: 32, 16, 8, 4 (.usf:1786-1812); MipLevel is a compile-time UNROLL.
        for (let mip = 1; mip <= 4; ++mip) {
            const outDim = 16 >> mip; // OutTileDim = TILE_THREAD_GROUP_SIZE_XY >> MipLevel
            const bank = outDim * outDim; // ReduceBankSize
            workgroupBarrier();
            If(threadIndex.lessThan(uint(bank)), () => {
                const p0 = float(lds.element(threadIndex)).toVar();
                const p1 = float(lds.element(threadIndex.add(uint(bank))));
                const p2 = float(lds.element(threadIndex.add(uint(bank * 2))));
                const p3 = float(lds.element(threadIndex.add(uint(bank * 3))));
                const minZ = min(min(p0, p1), min(p2, p3)).toVar();
                outX.assign(outX.shiftRight(uint(1)));
                outY.assign(outY.shiftRight(uint(1)));
                If(active, () => {
                    hzb.element(wordIndex(pageIndex, mip, outX, outY)).assign(
                        bitcast(minZ, "uint")
                    );
                });
                // SharedMinDeviceZ[GroupThreadIndex] = MinDeviceZ (.usf:1809)
                lds.element(threadIndex).assign(minZ);
            });
        }
    })().computeKernel([16, 16, 1]);

    // ------------------------------------------------------------- top build (2, 1) ---------
    const topLds = workgroupArray("float", 4) as WorkgroupArrayNode;

    const buildPerPageTopKernel = Fn(() => {
        const group: TslNode = workgroupId.x; // SV_GroupID (see BuildHZBPerPage)
        const groupCount = atomicLoad(hzbArgs.element(uint(4))).toVar();
        const active = group.lessThan(groupCount).toVar();
        // UE: PageIndex = PhysicalPagesForHzb[PageInputIndex], PageInputIndex = SV_GroupID.
        const pageIndex = pagesForHZB.element(select(active, group, uint(0))).toVar();

        const tx: TslNode = localId.x;
        const ty: TslNode = localId.y;
        // 2x2 gather over this page's 4^2 mip (stride 2; ParentTextureArrayMip = mip 4).
        const lx = tx.shiftLeft(uint(1));
        const ly = ty.shiftLeft(uint(1));
        const q0 = uintBitsToFloat(hzb.element(wordIndex(pageIndex, 4, lx, ly)));
        const q1 = uintBitsToFloat(hzb.element(wordIndex(pageIndex, 4, lx.add(uint(1)), ly)));
        const q2 = uintBitsToFloat(hzb.element(wordIndex(pageIndex, 4, lx, ly.add(uint(1)))));
        const q3 = uintBitsToFloat(
            hzb.element(wordIndex(pageIndex, 4, lx.add(uint(1)), ly.add(uint(1))))
        );
        const minZ = min(min(q0, q1), min(q2, q3)).toVar();

        // SharedMinDeviceZ[GroupThreadId.y * TOP_MIP_TILE_THREAD_GROUP_SIZE_XY + GroupThreadId.x]
        topLds.element(ty.mul(uint(2)).add(tx)).assign(minZ);
        // Write the 2^2 level: OutPixelPos = SrcPos >> 1 (.usf:1869-1870).
        If(active, () => {
            hzb.element(wordIndex(pageIndex, 5, tx, ty)).assign(bitcast(minZ, "uint"));
        });

        workgroupBarrier();
        If(tx.equal(uint(0)).and(ty.equal(uint(0))), () => {
            const p0 = float(topLds.element(uint(0)));
            const p1 = float(topLds.element(uint(1)));
            const p2 = float(topLds.element(uint(2)));
            const p3 = float(topLds.element(uint(3)));
            const finalZ = min(min(p0, p1), min(p2, p3)).toVar();
            If(active, () => {
                hzb.element(wordIndex(pageIndex, 6, uint(0), uint(0))).assign(
                    bitcast(finalZ, "uint")
                );
            });
        });
    })().computeKernel([2, 2, 1]);

    // ----------------------------------------------------------- serial twin ----------------
    const serialKernel = Fn(() => {
        Loop({ start: uint(0), end: uint(maxPages), type: "uint" }, ({ i: pageIndex }) => {
            const pageAddress = physicalIndexToPageAddress(uniforms, pageIndex);
            // 128^2 source min into the 64^2 base level, then straight per-level reduction.
            Loop({ start: uint(0), end: uint(64 * 64), type: "uint" }, ({ i: t }) => {
                const x64 = t.bitAnd(uint(63));
                const y64 = t.shiftRight(uint(6));
                const sx = x64.shiftLeft(uint(1));
                const sy = y64.shiftLeft(uint(1));
                const gx = pageAddress.x.mul(uint(VSM_PAGE_SIZE)).add(sx).toInt().toVar();
                const gy = pageAddress.y.mul(uint(VSM_PAGE_SIZE)).add(sy).toInt().toVar();
                const d00 = float(textureLoad(poolTexture, ivec2(gx, gy), 0));
                const d10 = float(textureLoad(poolTexture, ivec2(gx.add(int(1)), gy), 0));
                const d01 = float(textureLoad(poolTexture, ivec2(gx, gy.add(int(1))), 0));
                const d11 = float(
                    textureLoad(poolTexture, ivec2(gx.add(int(1)), gy.add(int(1))), 0)
                );
                const minZ = min(min(d00, d10), min(d01, d11)).toVar();
                hzb.element(wordIndex(pageIndex, 0, x64, y64)).assign(bitcast(minZ, "uint"));
            });
            // Levels 32..1 read back from the lower mip (exact min: any order is bit-identical).
            for (let mip = 1; mip <= 6; ++mip) {
                const dim = VSM_HZB_MIP_DIMS[mip];
                const half = VSM_HZB_MIP_DIMS[mip - 1];
                Loop({ start: uint(0), end: uint(dim * dim), type: "uint" }, ({ i: t }) => {
                    const x = t.bitAnd(uint(dim - 1));
                    const y = t.shiftRight(uint(Math.log2(dim)));
                    const a = uintBitsToFloat(
                        hzb.element(
                            wordIndex(
                                pageIndex,
                                mip - 1,
                                x.shiftLeft(uint(1)),
                                y.shiftLeft(uint(1))
                            )
                        )
                    );
                    const b = uintBitsToFloat(
                        hzb.element(
                            wordIndex(
                                pageIndex,
                                mip - 1,
                                x.shiftLeft(uint(1)).add(uint(1)),
                                y.shiftLeft(uint(1))
                            )
                        )
                    );
                    const c = uintBitsToFloat(
                        hzb.element(
                            wordIndex(
                                pageIndex,
                                mip - 1,
                                x.shiftLeft(uint(1)),
                                y.shiftLeft(uint(1)).add(uint(1))
                            )
                        )
                    );
                    const d = uintBitsToFloat(
                        hzb.element(
                            wordIndex(
                                pageIndex,
                                mip - 1,
                                x.shiftLeft(uint(1)).add(uint(1)),
                                y.shiftLeft(uint(1)).add(uint(1))
                            )
                        )
                    );
                    hzb.element(wordIndex(pageIndex, mip, x, y)).assign(
                        bitcast(min(min(a, b), min(c, d)), "uint")
                    );
                });
                void half;
            }
        });
    })().computeKernel([1, 1, 1]);

    return {
        buildPerPage: { kernel: buildPerPageKernel, dispatch: [maxPages * 16, 1, 1] },
        buildPerPageTop: { kernel: buildPerPageTopKernel, dispatch: [maxPages, 1, 1] },
        serial: { kernel: serialKernel, dispatch: [1, 1, 1] }
    };
}

export interface IHZBCullTestKernels {
    /** The visible-test kernel (one thread per request). */
    kernel: TslNode;
    dispatch: [number, number, number];
    /** Number of uploaded requests this frame (CPU uniform). */
    requestCount: TslNode;
    /** Serial twin: one thread walks all requests ascending. */
    serial: { kernel: TslNode; dispatch: [number, number, number] };
}

/**
 * The non-Nanite HZB occlusion predicate as a standalone compute pass: each thread evaluates one
 * request and writes 1 (visible) / 0 (occluded). It consumes the previous frame's HZB with the
 * CURRENT frame's page table, page flags and allocated rect bounds (UE: the pyramid is one frame
 * old, `bPrevHZBValid`, VirtualShadowMapArray.cpp:4338-4339, while `HZBShaderParameters.HZBPageTable
 * = PageTableRDG` binds the current tables, .cpp:4539-4541).
 */
export function createHZBVisibleTestKernels(
    buffers: VirtualShadowMapGpuBuffers,
    uniforms: IVirtualShadowMapGpuLayoutUniforms,
    pageFlagsView: { element(index: TslNode): TslNode },
    pageTableView: { element(index: TslNode): TslNode }
): IHZBCullTestKernels {
    const requests = buffers.views("hzbCullRequests").rw;
    const results = buffers.views("hzbCullResults").rw;
    const allocatedBounds = buffers.views("allocatedPageRectBounds").rw;
    const hzb = buffers.views("hzb").rw;
    const requestCount = uniform(0, "uint");

    const requestWord = (requestIndex: TslNode, word: number): TslNode =>
        requests.element(requestIndex.mul(uint(VSM_HZB_CULL_REQUEST_WORDS)).add(uint(word)));

    /** Inclusive-window min over one physical page's mip-4 segment (page-local texels). */
    const hzbMinWindow = (
        pageId: TslNode,
        x0: TslNode,
        y0: TslNode,
        x1: TslNode,
        y1: TslNode
    ): TslNode => {
        const minZ = float(1).toVar();
        Loop({ start: y0, end: y1.add(uint(1)), type: "uint" }, ({ i: y }) => {
            Loop({ start: x0, end: x1.add(uint(1)), type: "uint" }, ({ i: x }) => {
                const value = uintBitsToFloat(
                    hzb.element(
                        pageId
                            .mul(uint(VSM_HZB_WORDS_PER_PAGE))
                            .add(uint(VSM_HZB_MIP_OFFSETS[4]))
                            .add(y.mul(uint(4)))
                            .add(x)
                    )
                );
                minZ.assign(min(minZ, value));
            });
        });
        return minZ;
    };

    /** One request's statement body, shared by the normal and serial kernels. */
    const emitRequest = (requestIndex: TslNode): void => {
        const vsmId = requestWord(requestIndex, VSM_HZB_CULL_REQUEST_LAYOUT.vsmId).toVar();
        const mipLevel = requestWord(requestIndex, VSM_HZB_CULL_REQUEST_LAYOUT.mipLevel).toVar();
        const x0 = requestWord(requestIndex, VSM_HZB_CULL_REQUEST_LAYOUT.rect).toVar();
        const y0 = requestWord(requestIndex, VSM_HZB_CULL_REQUEST_LAYOUT.rect + 1).toVar();
        const x1 = requestWord(requestIndex, VSM_HZB_CULL_REQUEST_LAYOUT.rect + 2).toVar();
        const y1 = requestWord(requestIndex, VSM_HZB_CULL_REQUEST_LAYOUT.rect + 3).toVar();
        const nearestDepth = uintBitsToFloat(
            requestWord(requestIndex, VSM_HZB_CULL_REQUEST_LAYOUT.nearestDepthBits)
        ).toVar();

        const visible = float(0).toVar();

        // An invalid handle is always visible (.ush:278-281); 0xffffffff mirrors UE's IsValid.
        If(vsmId.notEqual(uint(0xffffffff)), () => {
            // SetupPageHZBRect page-level clamp branch (.ush:228-234): HZBTexels =
            // int4(Pixels.xy, max(Pixels.xy, Pixels.zw)) >> (VSM_LOG2_PAGE_SIZE - 2 = 5),
            // HZBLevel = VSM_LOG2_PAGE_SIZE - 3 = 4, HZBLevelPageSizeShift = 7 - 1 - 4 = 2.
            const hx0 = max(uint(0), x0).shiftRight(uint(5)).toVar();
            const hy0 = max(uint(0), y0).shiftRight(uint(5)).toVar();
            const hx1 = max(x0, x1).shiftRight(uint(5)).toVar();
            const hy1 = max(y0, y1).shiftRight(uint(5)).toVar();
            const pageShift = uint(2);

            // VirtualShadowMapGetPageRect: uint4(Pixels) >> VSM_LOG2_PAGE_SIZE (.ush:16-18).
            const ux0 = max(uint(0), x0).shiftRight(uint(7)).toVar();
            const uy0 = max(uint(0), y0).shiftRight(uint(7)).toVar();
            const ux1 = max(x0, x1).shiftRight(uint(7)).toVar();
            const uy1 = max(y0, y1).shiftRight(uint(7)).toVar();

            // VirtualShadowMapClipPageRect (.ush:21-27) against the allocated rect bounds
            // (bounds = allocatedPageRectBounds[dataIndex * VSM_MAX_MIP_LEVELS + MipLevel], uint4).
            const boundsBase = vsmId.mul(uint(VSM_MAX_MIP_LEVELS)).add(mipLevel);
            const bx0 = allocatedBounds.element(boundsBase.mul(uint(4))).toVar();
            const by0 = allocatedBounds.element(boundsBase.mul(uint(4)).add(uint(1))).toVar();
            const bx1 = allocatedBounds.element(boundsBase.mul(uint(4)).add(uint(2))).toVar();
            const by1 = allocatedBounds.element(boundsBase.mul(uint(4)).add(uint(3))).toVar();
            const rx0 = max(ux0, bx0).toVar();
            const ry0 = max(uy0, by0).toVar();
            const rx1 = min(ux1, bx1).toVar();
            const ry1 = min(uy1, by1).toVar();

            // The per-page loop (.ush:307-327). bTreatUnmappedAsOccluded = true: a page whose
            // flag word is 0 is skipped (= occluded); VisiblePageMask = 0, so no page short-
            // circuits to visible - every mapped page runs the depth test.
            Loop({ start: ry0, end: ry1.add(uint(1)), type: "uint" }, ({ i: py }) => {
                Loop({ start: rx0, end: rx1.add(uint(1)), type: "uint" }, ({ i: px }) => {
                    // `PageFlagOffset = CalcPageOffset(PageTableLevelOffset, MipLevel, x, y)` —
                    // the page flags live in the same texel addressing as the page table (the
                    // base mip of the flag arena is the page-table atlas, see
                    // PageFlagKernels' `globalPageTableEntryIndex.index`): the flag index IS the
                    // page table texel index. The old `flagsOffset + py*flagsWidth + px`
                    // accumulation used a per-VSM 128-dim pyramid and read unrelated memory.
                    const levelOffset = calcPageTableLevelOffset(uniforms, vsmId, mipLevel);
                    const addressX = levelOffset.x.add(px).toVar();
                    const addressY = levelOffset.y.add(py).toVar();
                    const pageTableIndex = addressY
                        .mul(uniforms.pageTableWidth)
                        .add(addressX)
                        .toVar();
                    const pageFlag = pageFlagsView.element(pageTableIndex).toVar();
                    If(pageFlag.notEqual(uint(0)), () => {
                        const entry = pageTableView.element(pageTableIndex).toVar();
                        const decoded = decodePageTable(entry);
                        // IsPageVisibleHZB (.ush:243-267): mapped pages run the pyramid test,
                        // unmapped pages behind the flag test never reach here.
                        If(decoded.thisLODValid, () => {
                            // Page-local HZB texels clamped to [0, 3] (.ush:257-259). The UE
                            // "+= PhysicalAddress << shift" translation selects the pyramid
                            // slice; the buffer layout selects the segment by the page id below.
                            const lx0 = clampLocal(hx0, px, pageShift);
                            const ly0 = clampLocal(hy0, py, pageShift);
                            const lx1 = clampLocal(hx1, px, pageShift);
                            const ly1 = clampLocal(hy1, py, pageShift);
                            const pageId = decoded.physicalAddressY
                                .mul(uniforms.physicalPageRowMask.add(uint(1)))
                                .add(decoded.physicalAddressX);
                            const minZ = hzbMinWindow(pageId, lx0, ly0, lx1, ly1);
                            // IsVisibleHZBArray: visible iff Rect.Depth >= MinDepth.
                            If(nearestDepth.greaterThanEqual(minZ), () => {
                                visible.assign(float(1));
                            });
                        });
                    });
                });
            });
        });

        results
            .element(requestIndex)
            .assign(select(visible.greaterThan(float(0)), uint(1), uint(0)));
    };

    const kernel = Fn(() => {
        const requestIndex: TslNode = globalId.x;
        If(requestIndex.greaterThanEqual(requestCount), () => {
            return;
        });
        emitRequest(requestIndex);
    })().computeKernel([1, 1, 1]);

    const serialKernel = Fn(() => {
        Loop({ start: uint(0), end: requestCount, type: "uint" }, ({ i }) => {
            emitRequest(i);
        });
    })().computeKernel([1, 1, 1]);

    return {
        kernel,
        dispatch: [VSM_HZB_MAX_CULL_REQUESTS, 1, 1],
        requestCount,
        serial: { kernel: serialKernel, dispatch: [1, 1, 1] }
    };
}

/** Page-local clamp of one HZB texel coordinate into the page at (px, py) (.ush:257-259). */
function clampLocal(value: TslNode, page: TslNode, pageShift: TslNode): TslNode {
    return clamp(value.sub(page.shiftLeft(pageShift)), uint(0), uint(3));
}
