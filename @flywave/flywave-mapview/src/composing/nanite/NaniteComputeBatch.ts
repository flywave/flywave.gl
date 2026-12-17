/* Copyright (C) 2025 flywave.gl contributors */

import type { ComputeNode, IndirectStorageBufferAttribute } from "three/webgpu";

/** Explicit dispatch size for one batched compute node (workgroup counts or indirect attribute). */
export type NaniteComputeDispatchSize = number | number[] | IndirectStorageBufferAttribute;

export interface NaniteComputeDispatch {
    node: ComputeNode;
    /** Explicit dispatch size; omitted nodes use their own `count` / `dispatchSize`. */
    dispatchSize?: NaniteComputeDispatchSize;
}

/** Minimal renderer shape needed to submit a batch. */
export interface NaniteComputeBatchRenderer {
    compute(nodes: ComputeNode | ComputeNode[], dispatchSize?: unknown): void;
}

/**
 * Submits a sequence of Nanite compute dispatches as one `renderer.compute()` call.
 *
 * three r187's WebGPU backend creates a command encoder, begins a compute pass,
 * ends it and submits it for every `renderer.compute()` call. Nanite issues many
 * small kernels per view (cut queue layers, binning stages, raster groups, HZB
 * reductions); with shadows running four cascades that is hundreds of separate
 * submits per frame even for a single model. UE records all of these passes in
 * one command list, so batching restores the UE property without changing the
 * kernels or their order.
 *
 * All nodes in a batch must read the same uniform values: three updates node
 * bindings while walking the array, but the whole batch is encoded into one
 * command buffer submitted after the walk, so `queue.writeBuffer` updates
 * cannot vary between nodes of the same batch.
 */
export function runNaniteComputeBatch(
    renderer: NaniteComputeBatchRenderer,
    dispatches: readonly NaniteComputeDispatch[]
): void {
    if (dispatches.length === 0) {
        return;
    }
    const nodes: ComputeNode[] = [];
    for (const dispatch of dispatches) {
        if (dispatch.dispatchSize !== undefined) {
            (dispatch.node as unknown as { dispatchSize?: unknown }).dispatchSize =
                dispatch.dispatchSize;
        }
        nodes.push(dispatch.node);
    }
    renderer.compute(nodes);
}

/** One step of the UE per-level indirect node-culling queue schedule (NaniteCullRaster.cpp:4500-4625). */
export type NaniteQueueCullStep = "clear" | "seed" | "args0" | "main0" | "args1" | "main1";

/**
 * Queue-cull dispatch order for `levels` cluster hierarchy levels.
 *
 * The candidate queue ping-pongs between two halves: the seed writes half 0,
 * `args0` turns half-0 count into indirect dispatch args for level 0; a `mainN`
 * step reads half N and pushes children into half 1−N; the following `argsM`
 * converts the new count before the next level. The last level needs no args
 * conversion because nothing consumes its output.
 */
export function resolvePostBinningView(viewCount: number, activePostView: number): number {
    if (!Number.isFinite(viewCount) || viewCount <= 1) {
        return 0;
    }
    const count = Math.floor(viewCount);
    const raw = Number.isFinite(activePostView) ? Math.floor(activePostView) : 0;
    return Math.min(count - 1, Math.max(0, raw));
}

export function buildQueueCullSteps(levels: number): NaniteQueueCullStep[] {
    const steps: NaniteQueueCullStep[] = ["clear", "seed", "args0"];
    const count = Math.max(0, Math.floor(levels));
    for (let level = 0; level < count; level++) {
        const half = level & 1;
        steps.push(half === 0 ? "main0" : "main1");
        if (level + 1 < count) {
            steps.push(half === 0 ? "args1" : "args0");
        }
    }
    return steps;
}
