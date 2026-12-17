/* Copyright (C) 2025 flywave.gl contributors */

/**
 * One storage buffer per raster group is bound in the software-dispatch kernel
 * (`NaniteCutPipeline.buildSwDispatchViewKernel`), plus the bin-meta buffer.
 * WebGPU allows at most 10 storage buffers in one compute stage, so a material
 * count above 9 has to be split into several kernels. UE dispatches raster bins
 * per group as well (`NaniteCullRaster.cpp` DispatchRasterBins); this only
 * partitions the dispatch into batches without changing the raster math.
 */

/** binMeta (1) + at most 8 dispatch buffers = 9 storage bindings per kernel. */
export const SW_DISPATCH_GROUPS_PER_KERNEL = 8;

export interface SwDispatchChunk {
    /** First material group handled by this kernel. */
    start: number;
    /** Number of groups handled by this kernel. */
    count: number;
}

/** Partitions `materialCount` groups into kernel-sized chunks. */
export function swDispatchChunks(
    materialCount: number,
    groupsPerKernel: number = SW_DISPATCH_GROUPS_PER_KERNEL
): SwDispatchChunk[] {
    if (!Number.isFinite(materialCount) || materialCount <= 0) {
        return [];
    }
    if (!Number.isFinite(groupsPerKernel) || groupsPerKernel <= 0) {
        return [{ start: 0, count: Math.ceil(materialCount) }];
    }
    const size = Math.floor(groupsPerKernel);
    const chunks: SwDispatchChunk[] = [];
    for (let start = 0; start < Math.ceil(materialCount); start += size) {
        chunks.push({ start, count: Math.min(size, Math.ceil(materialCount) - start) });
    }
    return chunks;
}
