/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Shared helpers for the VSM mechanism probe page.
 *
 * The page validates the WebGPU / TSL building blocks that a Virtual Shadow
 * Map port would need (u32 depth pool, atomics, workgroup scan, indirect
 * dispatch, integer builtins, storage textures). Everything here is
 * diagnostic scaffolding: there is no engine integration in this example.
 */

import { float, uint, vec4 } from "three/tsl";

/** One row of the probe fact table. */
export interface ProbeResult {
    name: string;
    pass: boolean;
    detail: string;
}

/** Deterministic 32-bit mix used by both the CPU reference and the kernels. */
export function hash32Cpu(x: number): number {
    let h = Math.imul(x >>> 0, 0x9e3779b1) >>> 0;
    h = (h ^ (h >>> 15)) >>> 0;
    h = Math.imul(h, 0x85ebca6b) >>> 0;
    h = (h ^ (h >>> 13)) >>> 0;
    h = Math.imul(h, 0xc2b2ae35) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    return h >>> 0;
}

/**
 * Synthetic reversed-Z device depth bits for texel `a` and writer `salt`.
 *
 * Positive floats only: exponent 126 with a hashed mantissa, i.e. [0.5, 1).
 * Every 8th texel is exactly +0.0 so the ray-march early exit has something
 * to hit. u32 ordering equals float ordering for these values, which is what
 * UE relies on when it stores reversed-Z DeviceZ bits and calls
 * InterlockedMax(asuint(DeviceZ)).
 */
export function depthBitsAt(a: number, salt: number): number {
    const h = hash32Cpu((a + Math.imul(salt, 0x9e3779b9)) >>> 0);
    return (h & 7) === 0 ? 0 : (0x3f000000 | (h & 0x007fffff)) >>> 0;
}

/** TSL twin of `hash32Cpu`. */
export function hash32Node(x: any): any {
    let h = x.mul(uint(0x9e3779b1));
    h = h.bitXor(h.shiftRight(uint(15)));
    h = h.mul(uint(0x85ebca6b));
    h = h.bitXor(h.shiftRight(uint(13)));
    h = h.mul(uint(0xc2b2ae35));
    h = h.bitXor(h.shiftRight(uint(16)));
    return h;
}

/** Pack a u32 bit pattern into an RGBA8 render-target value, byte-exact. */
export function packBitsToBytes(bits: any): any {
    const b0 = bits.bitAnd(uint(0xff));
    const b1 = bits.shiftRight(uint(8)).bitAnd(uint(0xff));
    const b2 = bits.shiftRight(uint(16)).bitAnd(uint(0xff));
    const b3 = bits.shiftRight(uint(24)).bitAnd(uint(0xff));
    return vec4(float(b0), float(b1), float(b2), float(b3)).div(255.0);
}

const bitsBuffer = new ArrayBuffer(4);
const bitsF32 = new Float32Array(bitsBuffer);
const bitsU32 = new Uint32Array(bitsBuffer);

export function bitsToFloat(bits: number): number {
    bitsU32[0] = bits >>> 0;
    return bitsF32[0];
}

export function floatToBits(value: number): number {
    bitsF32[0] = value;
    return bitsU32[0] >>> 0;
}

/** Rebuild one u32 from four RGBA8 bytes (little-endian byte order). */
export function unpackBits(data: Uint8Array, index: number): number {
    const o = index * 4;
    return (data[o] | (data[o + 1] << 8) | (data[o + 2] << 16) | (data[o + 3] << 24)) >>> 0;
}

/** Median of a numeric sample (NaN when empty). */
export function median(values: number[]): number {
    if (values.length === 0) return NaN;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

/** Percentile of a numeric sample (nearest rank). */
export function percentile(values: number[], fraction: number): number {
    if (values.length === 0) return NaN;
    const sorted = [...values].sort((a, b) => a - b);
    const index = Math.min(
        sorted.length - 1,
        Math.max(0, Math.round((sorted.length - 1) * fraction))
    );
    return sorted[index];
}

/** Sleep helper for the probe pipeline. */
export function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Collects WebGPU validation errors. Any error is a hard failure for the
 * probe that was running when it appeared.
 */
export class GpuErrorTracker {
    readonly errors: string[] = [];

    attach(renderer: any): void {
        const device = renderer?.backend?.device;
        if (device && typeof device.addEventListener === "function") {
            device.addEventListener("uncapturederror", (event: any) => {
                const error = event?.error;
                this.push(
                    `${error?.constructor?.name ?? "GPUError"}: ${error?.message ?? "unknown"}`
                );
            });
        }
        const original = renderer?.onError;
        if (typeof original === "function") {
            renderer.onError = (info: any) => {
                this.push(`${info?.type ?? "GPUError"}: ${info?.message ?? "unknown"}`);
                original.call(renderer, info);
            };
        }
    }

    push(message: string): void {
        if (!this.errors.includes(message)) {
            this.errors.push(message);
        }
    }

    mark(): number {
        return this.errors.length;
    }

    since(mark: number): string[] {
        return this.errors.slice(mark);
    }
}

/**
 * Captures every WGSL module handed to the device so the probe can quote the
 * actual generated code instead of guessing what TSL produced.
 */
export class ShaderCapture {
    readonly modules: string[] = [];
    private m_attached = false;

    attach(renderer: any): void {
        const device = renderer?.backend?.device;
        if (!device || typeof device.createShaderModule !== "function") return;
        try {
            const original = device.createShaderModule.bind(device);
            device.createShaderModule = (descriptor: any) => {
                try {
                    this.modules.push(String(descriptor?.code ?? ""));
                } catch {
                    /* ignore capture failures */
                }
                return original(descriptor);
            };
            this.m_attached = true;
        } catch {
            this.m_attached = false;
        }
    }

    available(): boolean {
        return this.m_attached;
    }

    mark(): number {
        return this.modules.length;
    }

    since(mark: number): string[] {
        return this.modules.slice(mark);
    }
}

/** Quote the lines of the newest module that mention any of `needles`. */
export function findSnippet(
    modules: string[],
    needles: string[],
    maxChars = 900
): { moduleIndex: number; snippet: string } {
    for (let m = modules.length - 1; m >= 0; m--) {
        const lines = modules[m].split("\n");
        const hits = lines
            .map(line => line.trim())
            .filter(line => needles.some(needle => line.includes(needle)));
        if (hits.length > 0) {
            let text = hits.join("\n");
            if (text.length > maxChars) text = text.slice(0, maxChars) + " …";
            return { moduleIndex: m, snippet: text };
        }
    }
    return { moduleIndex: -1, snippet: "(no matching WGSL)" };
}

/** Wait until the device has drained the queue and pending events had a turn. */
export async function settleDevice(renderer: any, waitMs = 40): Promise<void> {
    const device = renderer?.backend?.device;
    if (device?.queue?.onSubmittedWorkDone) {
        try {
            await device.queue.onSubmittedWorkDone();
        } catch {
            /* recorded through the tracker */
        }
    }
    await sleep(waitMs);
}
