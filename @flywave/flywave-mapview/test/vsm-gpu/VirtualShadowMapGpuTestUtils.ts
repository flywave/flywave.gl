/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Shared harness for the Virtual Shadow Map GPU compute tests.
 *
 * Responsibilities:
 *   - create the WebGPU renderer inside an async hook (never at module scope: a top-level throw
 *     kills the whole karma browser session);
 *   - collect every GPU validation error (`uncapturederror`), because any validation error is a
 *     hard failure for the kernel that produced it;
 *   - submit kernels and read storage buffers back;
 *   - compare typed arrays bit-exactly and report the first mismatches.
 *
 * The suite skips cleanly when `navigator.gpu` or the adapter is missing, so the default karma
 * configuration (ChromeHeadless with --disable-gpu) stays green.
 */

import { assert } from "chai";
import { WebGPURenderer } from "three/webgpu";

import {
    type IArrayBufferReadable,
    type VirtualShadowMapGpuBufferName,
    type VirtualShadowMapGpuBuffers
} from "../../src/composing/vsm/gpu/VirtualShadowMapGpuBuffers";
import { type TslNode } from "../../src/composing/vsm/gpu/VirtualShadowMapTslInterop";

/**
 * Minimal structural views of the WebGPU objects this harness touches.
 *
 * The repository deliberately does not depend on `@webgpu/types` (no public signature may require
 * it), so only the members used here are declared.
 */
export interface IWebGpuQueue {
    onSubmittedWorkDone(): Promise<void>;
    writeBuffer(buffer: unknown, bufferOffset: number, data: ArrayBufferView): void;
}

export interface IWebGpuDevice extends EventTarget {
    readonly queue: IWebGpuQueue;
    readonly features: { has(name: string): boolean };
    readonly limits: Record<string, number>;
    createBuffer(descriptor: Record<string, unknown>): { destroy(): void };
}

export interface IWebGpuAdapter {
    readonly limits: Record<string, number>;
    readonly features: { has(name: string): boolean };
}

export interface IWebGpu {
    requestAdapter(): Promise<IWebGpuAdapter | null>;
}

/** `navigator.gpu` typed view (lib.dom does not declare it). */
export function getNavigatorGpu(): IWebGpu | undefined {
    return (navigator as unknown as { gpu?: IWebGpu }).gpu;
}

/**
 * Collected GPU validation errors, in arrival order.
 *
 * Every event is recorded (no de-duplication): `since(mark)` has to reflect the errors produced by
 * one submission even when the driver repeats the same message, otherwise a windowed assertion would
 * silently pass. `assertNone` still compares the whole list.
 */
export class GpuErrorTracker {
    readonly errors: string[] = [];

    attach(device: IWebGpuDevice): void {
        if (typeof device?.addEventListener === "function") {
            device.addEventListener("uncapturederror", (event: Event) => {
                const error = (event as unknown as { error?: { message?: string } }).error;
                this.errors.push(error?.message ?? "unknown GPU error");
            });
        }
    }

    mark(): number {
        return this.errors.length;
    }

    since(mark: number): string[] {
        return this.errors.slice(mark);
    }

    assertNone(label: string): void {
        assert.deepEqual(this.errors, [], `${label}: GPU validation errors`);
    }
}

/** Everything a GPU test needs. */
export interface IVirtualShadowMapGpuTestContext {
    renderer: WebGPURenderer;
    device: IWebGpuDevice;
    adapter: IWebGpuAdapter;
    errors: GpuErrorTracker;
    canvas: HTMLCanvasElement;
    /** Reads `byteLength` bytes of a storage attribute back (offset 0). */
    read: (attribute: unknown, byteLength: number) => Promise<ArrayBuffer>;
}

/** `null` means the environment has no WebGPU and the caller has to skip. */
export type GpuTestContextOrNull = IVirtualShadowMapGpuTestContext | null;

/**
 * Creates the renderer and waits for `init()`. Returns `null` when the environment has no WebGPU,
 * which the callers translate into `this.skip()`.
 */
export async function createVirtualShadowMapGpuTestContext(): Promise<GpuTestContextOrNull> {
    const gpu = getNavigatorGpu();
    if (gpu === undefined) return null;
    let adapter: IWebGpuAdapter | null = null;
    try {
        adapter = await gpu.requestAdapter();
    } catch {
        return null;
    }
    if (adapter === null) return null;

    // Clamp the requested limits to what the adapter reports: 1024-thread workgroups are used by
    // the prefix sum (UE's NUM_THREADS_PER_GROUP), while the device defaults to 256.
    //
    // `__VSM_STORAGE_LIMIT__` is a karma-only escape hatch (set by a client script in /tmp, never
    // in the repository) used to verify that the stats-on suites really skip on an 8-binding
    // device. UpdatePhysicalPages needs 9 storage bindings with stats enabled (8 without).
    const adapterLimits = adapter.limits;
    const forcedStorageLimit = (globalThis as unknown as { __VSM_STORAGE_LIMIT__?: number })
        .__VSM_STORAGE_LIMIT__;
    const requiredLimits: Record<string, number> = {
        maxStorageBuffersPerShaderStage: Math.min(
            adapterLimits.maxStorageBuffersPerShaderStage,
            forcedStorageLimit ?? 10
        ),
        maxComputeInvocationsPerWorkgroup: Math.min(
            adapterLimits.maxComputeInvocationsPerWorkgroup,
            1024
        ),
        maxComputeWorkgroupSizeX: Math.min(adapterLimits.maxComputeWorkgroupSizeX, 1024)
    };

    const canvas = document.createElement("canvas");
    canvas.width = 8;
    canvas.height = 8;
    document.body.appendChild(canvas);

    // WebGPURenderer is WebGPU-only; there is no `forceWebGPU` option to pass.
    const renderer = new WebGPURenderer({ canvas, requiredLimits });
    const errors = new GpuErrorTracker();
    try {
        await renderer.init();
    } catch {
        renderer.dispose();
        canvas.remove();
        return null;
    }
    const device = (renderer.backend as unknown as { device: IWebGpuDevice }).device;
    if (device === undefined) {
        renderer.dispose();
        canvas.remove();
        return null;
    }
    errors.attach(device);
    const readable = renderer as unknown as IArrayBufferReadable;
    const read = (attribute: unknown, byteLength: number) =>
        readable.getArrayBufferAsync(attribute, null, 0, byteLength);
    return { renderer, device, adapter, errors, canvas, read };
}

/** Releases the renderer created by {@link createVirtualShadowMapGpuTestContext}. */
export function disposeVirtualShadowMapGpuTestContext(
    context: IVirtualShadowMapGpuTestContext | null
): void {
    if (context === null) return;
    context.renderer.dispose();
    context.canvas.remove();
}

/** Waits until every submitted command has completed. */
export async function settleGpu(context: IVirtualShadowMapGpuTestContext): Promise<void> {
    await context.device.queue.onSubmittedWorkDone();
}

/**
 * Submits one kernel (dispatch with a zero dimension is a no-op in WebGPU, so it is skipped
 * explicitly to keep the harness deterministic) and drains the queue.
 */
export async function runKernel(
    context: IVirtualShadowMapGpuTestContext,
    kernel: { kernel: TslNode; dispatch: [number, number, number] },
    label: string
): Promise<void> {
    const mark = context.errors.mark();
    if (kernel.dispatch.some(value => value === 0)) return;
    const compute = context.renderer as unknown as {
        compute(computeNode: TslNode, dispatch: number[]): void;
    };
    compute.compute(kernel.kernel, kernel.dispatch);
    await settleGpu(context);
    const errors = context.errors.since(mark);
    assert.deepEqual(errors, [], `${label}: GPU validation errors`);
}

/** Reads back one buffer with the element type the layout gave it. */
export async function readVirtualShadowMapGpuBuffer(
    context: IVirtualShadowMapGpuTestContext,
    buffers: VirtualShadowMapGpuBuffers,
    name: VirtualShadowMapGpuBufferName
): Promise<Uint32Array | Int32Array> {
    return await buffers.read(context.renderer, name);
}

/** One bit-exact mismatch. */
export interface IGpuBufferMismatch {
    index: number;
    actual: number;
    expected: number;
}

/** Collects up to `limit` mismatches between two typed arrays (bit patterns, not magnitudes). */
export function findGpuBufferMismatches(
    actual: ArrayLike<number>,
    expected: ArrayLike<number>,
    limit = 8
): IGpuBufferMismatch[] {
    const mismatches: IGpuBufferMismatch[] = [];
    const length = Math.min(actual.length, expected.length);
    if (actual.length !== expected.length) {
        mismatches.push({ index: -1, actual: actual.length, expected: expected.length });
    }
    for (let i = 0; i < length && mismatches.length < limit; ++i) {
        if (actual[i] >>> 0 !== expected[i] >>> 0) {
            mismatches.push({ index: i, actual: actual[i], expected: expected[i] });
        }
    }
    return mismatches;
}

/** Asserts bit-exact equality of two typed arrays. */
export function assertGpuBufferExact(
    actual: ArrayLike<number>,
    expected: ArrayLike<number>,
    label: string
): void {
    const mismatches = findGpuBufferMismatches(actual, expected);
    assert.deepEqual(
        mismatches,
        [],
        `${label}: ${mismatches.length} mismatch(es); first: ${JSON.stringify(
            mismatches[0] ?? null
        )}`
    );
}

/** True when `values` is a permutation of `[base, base + count)`. */
export function isPermutationOfRange(
    values: ArrayLike<number>,
    base: number,
    count: number
): boolean {
    if (values.length !== count) return false;
    const seen = new Uint8Array(count);
    for (let i = 0; i < count; ++i) {
        const offset = values[i] - base;
        if (offset < 0 || offset >= count || seen[offset] === 1) return false;
        seen[offset] = 1;
    }
    return true;
}

/** Multiset equality for u32 arrays (used for order-independent comparisons). */
export function isSameMultiset(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
    if (a.length !== b.length) return false;
    const sortedA = Uint32Array.from(a as ArrayLike<number>).sort();
    const sortedB = Uint32Array.from(b as ArrayLike<number>).sort();
    for (let i = 0; i < sortedA.length; ++i) {
        if (sortedA[i] !== sortedB[i]) return false;
    }
    return true;
}
