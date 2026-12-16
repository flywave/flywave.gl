/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Shared infrastructure for the page-pool representation probes (PC1-PC5).
 *
 * The files in this directory are measurements only. They create their own renderer,
 * their own scenes and never touch the engine. Everything that needs a GPU reports the
 * raw numbers it measured; nothing here decides a design.
 */

import { WebGPURenderer } from "three/webgpu";

/** Minimal structural view of the WebGPU device three creates (no @webgpu/types in repo). */
export interface IProbeDevice {
    readonly limits: Record<string, number>;
    readonly queue: {
        onSubmittedWorkDone(): Promise<void>;
        submit(commandBuffers: unknown[]): void;
    };
    readonly lost: Promise<{ reason: string; message: string }>;
    pushErrorScope(kind: string): void;
    popErrorScope(): Promise<{ message?: string } | null>;
    addEventListener(type: string, listener: (event: unknown) => void): void;
    destroyed?: boolean;
}

/** Structural view of three's WebGPUBackend (device is not part of the public type). */
interface IBackendLike {
    device?: IProbeDevice;
}

export interface IProbeEnv {
    readonly renderer: WebGPURenderer;
    readonly canvas: HTMLCanvasElement;
    readonly device: IProbeDevice;
    /** Adapter limits as JSON (raw values, no filtering). */
    readonly adapterLimits: string;
    /** Device limits as JSON (what the device actually granted). */
    readonly deviceLimits: string;
    readonly errors: string[];
    log(line: string): void;
}

/** The navigator.gpu surface used by the probes. */
interface IGpuLike {
    requestAdapter(options?: { powerPreference?: string }): Promise<IAdapterLike | null>;
}

interface IAdapterLike {
    readonly limits: Record<string, number>;
    readonly info?: Record<string, unknown>;
}

/** Reads navigator.gpu without a WebGPU type dependency. */
export function getGpu(): IGpuLike | null {
    const nav = navigator as unknown as { gpu?: IGpuLike };
    return nav.gpu ?? null;
}

/** `renderer.backend` is public; its `device` field is not in the TS surface. */
export function getDevice(renderer: WebGPURenderer): IProbeDevice {
    const backend = renderer.backend as unknown as IBackendLike;
    if (backend.device === undefined) {
        throw new Error("probe: renderer backend has no WebGPU device");
    }
    return backend.device;
}

function collectLimits(limits: Record<string, number>): Record<string, number> {
    const keys = [
        "maxStorageBufferBindingSize",
        "maxBufferSize",
        "maxStorageBuffersPerShaderStage",
        "maxStorageBuffersInFragmentStage",
        "maxStorageBuffersInVertexStage",
        "maxTextureDimension2D",
        "maxComputeWorkgroupsPerDimension",
        "maxComputeInvocationsPerWorkgroup",
        "maxColorAttachments",
        "maxBindGroups",
        "maxUniformBufferBindingSize"
    ];
    const out: Record<string, number> = {};
    for (const key of keys) {
        const value = limits[key];
        if (typeof value === "number") {
            out[key] = value;
        }
    }
    return out;
}

/**
 * Creates the probe renderer. `requiredLimits` is only passed when the caller explicitly
 * asks for raised limits (PC2 must run on three's default device).
 */
export async function createProbeEnv(options: {
    width: number;
    height: number;
    requiredLimits?: Record<string, number>;
    reversedDepthBuffer?: boolean;
    errors: string[];
    log: (line: string) => void;
}): Promise<IProbeEnv> {
    const gpu = getGpu();
    if (gpu === null) {
        throw new Error("probe: navigator.gpu is unavailable");
    }
    const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
    if (adapter === null) {
        throw new Error("probe: no WebGPU adapter");
    }
    const canvas = document.createElement("canvas");
    canvas.width = options.width;
    canvas.height = options.height;
    document.body.appendChild(canvas);

    const renderer = new WebGPURenderer({
        canvas,
        antialias: false,
        reversedDepthBuffer: options.reversedDepthBuffer === true,
        powerPreference: "high-performance",
        requiredLimits: options.requiredLimits ?? {}
    } as ConstructorParameters<typeof WebGPURenderer>[0]);
    renderer.setPixelRatio(1);
    renderer.setSize(options.width, options.height, false);
    await renderer.init();
    renderer.autoClear = false;
    const device = getDevice(renderer);
    device.addEventListener("uncapturederror", (event: unknown) => {
        const typed = event as { error?: { message?: string } };
        options.errors.push(`uncaptured: ${String(typed.error?.message ?? typed.error)}`);
    });
    void device.lost.then(info => options.errors.push(`device lost: ${info.reason}`));

    return {
        renderer,
        canvas,
        device,
        adapterLimits: JSON.stringify(collectLimits(adapter.limits)),
        deviceLimits: JSON.stringify(collectLimits(device.limits)),
        errors: options.errors,
        log: options.log
    };
}

/** Runs a section under a WebGPU validation error scope, returning every error it produced. */
export async function captureValidation(
    device: IProbeDevice,
    work: () => Promise<void> | void
): Promise<string[]> {
    device.pushErrorScope("validation");
    let thrown = "";
    try {
        await work();
    } catch (error) {
        thrown = `threw: ${error instanceof Error ? error.message : String(error)}`;
    }
    const scoped = await device.popErrorScope();
    const out: string[] = [];
    if (scoped !== null) {
        out.push(`validation: ${String(scoped.message ?? scoped)}`);
    }
    if (thrown !== "") {
        out.push(thrown);
    }
    return out;
}

/** Awaits the queue drain (all previously submitted work). */
export async function waitGpu(env: IProbeEnv): Promise<void> {
    await env.device.queue.onSubmittedWorkDone();
}

export interface IPairTiming {
    /** Median of the enabled variant, ms (submit + drain). */
    onMs: number;
    /** Median of the disabled variant, ms (submit + drain). */
    offMs: number;
    /** Median of the per-pair differences, ms. */
    deltaMs: number;
    pairs: number;
}

/** Median of a numeric sample. */
export function median(values: readonly number[]): number {
    if (values.length === 0) {
        return Number.NaN;
    }
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

/** Nearest-rank percentile (p in [0, 1]). */
export function percentile(values: readonly number[], p: number): number {
    if (values.length === 0) {
        return Number.NaN;
    }
    const sorted = [...values].sort((a, b) => a - b);
    const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
    return sorted[rank];
}

/**
 * Paired measurement: alternates enabled/disabled, each variant measured from the
 * JS submit start to `queue.onSubmittedWorkDone()`. The reported delta is
 * median(on - off) over the pairs, which cancels the machine's drifting baseline.
 */
export async function measurePair(
    env: IProbeEnv,
    onWork: () => void,
    offWork: () => void,
    pairs: number
): Promise<IPairTiming> {
    const on: number[] = [];
    const off: number[] = [];
    const delta: number[] = [];
    for (let i = 0; i < pairs; i++) {
        const first = i % 2 === 0;
        let onMs = 0;
        let offMs = 0;
        if (first) {
            onMs = await timeSubmit(env, onWork);
            offMs = await timeSubmit(env, offWork);
        } else {
            offMs = await timeSubmit(env, offWork);
            onMs = await timeSubmit(env, onWork);
        }
        on.push(onMs);
        off.push(offMs);
        delta.push(onMs - offMs);
    }
    return { onMs: median(on), offMs: median(off), deltaMs: median(delta), pairs };
}

/** Times one submit section plus a full queue drain. */
export async function timeSubmit(env: IProbeEnv, submit: () => void): Promise<number> {
    const start = performance.now();
    submit();
    await env.device.queue.onSubmittedWorkDone();
    return performance.now() - start;
}

/** Floats to their IEEE-754 bit patterns. */
export function floatBits(value: number): number {
    const buffer = new Float32Array([value]);
    return new Uint32Array(buffer.buffer)[0] >>> 0;
}

/** Bit pattern back to float. */
export function bitsFloat(bits: number): number {
    const buffer = new Uint32Array([bits >>> 0]);
    return new Float32Array(buffer.buffer)[0];
}

/**
 * Reads `count` 32-bit words at `offset` words from a storage buffer attribute.
 * three's `getArrayBufferAsync` takes byte offsets/counts, so both are scaled here.
 */
export async function readWords(
    renderer: WebGPURenderer,
    attribute: object,
    count: number,
    offset = 0
): Promise<Uint32Array> {
    const buffer = await renderer.getArrayBufferAsync(
        attribute as Parameters<WebGPURenderer["getArrayBufferAsync"]>[0],
        undefined,
        offset * 4,
        count * 4
    );
    return new Uint32Array(buffer);
}
