/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Additional GPU resources and helpers for the Virtual Shadow Map page marking kernels.
 *
 * The page-management buffers (`pageRequestFlags`, `projectionData`, `vsmIds`, ...) live in
 * `VirtualShadowMapGpuBuffers` and are reused unchanged. Page marking additionally needs:
 *   - `DirectionalLightIds` (`StructuredBuffer<int>`, VirtualShadowMapArray.h:153), the per-view
 *     list of clipmap base ids the pixel pass loops over;
 *   - an optional depth storage buffer (the test variant of the `depth32float` scene texture);
 *   - an optional world-normal storage buffer (the `GBufferData.WorldNormal` stand-in; the
 *     flywave depth prepass has no normal buffer).
 *
 * These belong in `VirtualShadowMapGpuBuffers` / `VirtualShadowMapGpuTestUtils.ts` long term;
 * they are kept here so step T1b does not have to modify files another agent is editing.
 */

import { StorageBufferAttribute } from "three/webgpu";

import { type IVirtualShadowMapGpuLayout } from "./VirtualShadowMapGpuLayout";
import { type TslNode, storageOf } from "./VirtualShadowMapTslInterop";

type AuxElementType = "uint" | "float";

interface IAuxBuffer {
    name: string;
    elementType: AuxElementType;
    count: number;
    attribute: StorageBufferAttribute;
    view: TslNode;
}

/** Kernel buffer names of the aux resources. */
export type VirtualShadowMapPageMarkingAuxBufferName =
    | "directionalLightIds"
    | "depthStorage"
    | "worldNormalStorage";

/** Counts of the optional aux buffers. Omitted buffers are not allocated. */
export interface IVirtualShadowMapPageMarkingAuxBufferCounts {
    /** Number of `DirectionalLightIds` entries (at least 1). */
    directionalLightIds: number;
    /** Number of depth texels (storage variant). */
    depthElements?: number;
    /** Number of world normals; 3 floats each (normal storage variant). */
    normalElements?: number;
}

/**
 * Owns the page-marking-only storage buffers and their TSL read-only views.
 *
 * `worldNormalStorage` is a flat `array<f32>` with three elements per pixel, so the kernel does
 * not need a vec3 storage layout (and its alignment rules).
 */
export class VirtualShadowMapPageMarkingGpuAuxBuffers {
    readonly layout: IVirtualShadowMapGpuLayout;
    private readonly m_buffers = new Map<VirtualShadowMapPageMarkingAuxBufferName, IAuxBuffer>();

    constructor(
        layout: IVirtualShadowMapGpuLayout,
        counts: IVirtualShadowMapPageMarkingAuxBufferCounts
    ) {
        this.layout = layout;
        this.create("directionalLightIds", "uint", Math.max(1, counts.directionalLightIds));
        if (counts.depthElements !== undefined) {
            this.create("depthStorage", "float", Math.max(1, counts.depthElements));
        }
        if (counts.normalElements !== undefined) {
            this.create("worldNormalStorage", "float", Math.max(1, counts.normalElements * 3));
        }
    }

    private create(
        name: VirtualShadowMapPageMarkingAuxBufferName,
        elementType: AuxElementType,
        count: number
    ): void {
        const array = elementType === "uint" ? new Uint32Array(count) : new Float32Array(count);
        const attribute = new StorageBufferAttribute(array, 1);
        // One node per access mode: toReadOnly() mutates the node, and the same buffer is never
        // used read-write here, but a dedicated node keeps the binding mode explicit.
        const view = storageOf(attribute, elementType, count).toReadOnly();
        this.m_buffers.set(name, { name, elementType, count, attribute, view });
    }

    has(name: VirtualShadowMapPageMarkingAuxBufferName): boolean {
        return this.m_buffers.has(name);
    }

    view(name: VirtualShadowMapPageMarkingAuxBufferName): TslNode {
        const buffer = this.m_buffers.get(name);
        if (buffer === undefined) {
            throw new Error(`VSM page marking aux buffer "${name}" is not allocated`);
        }
        return buffer.view;
    }

    /** Uploads `values` (uint arrays for `directionalLightIds`, float arrays otherwise). */
    seed(name: VirtualShadowMapPageMarkingAuxBufferName, values: ArrayLike<number>): void {
        const buffer = this.m_buffers.get(name);
        if (buffer === undefined) {
            throw new Error(`VSM page marking aux buffer "${name}" is not allocated`);
        }
        const target = buffer.attribute.array as Uint32Array | Float32Array;
        const count = Math.min(values.length, buffer.count);
        for (let i = 0; i < count; ++i) {
            target[i] = values[i];
        }
        buffer.attribute.needsUpdate = true;
    }

    /** Reads a float buffer back (verification only). */
    async readFloat(
        renderer: {
            getArrayBufferAsync(
                attribute: unknown,
                attributeType: unknown,
                offset: number,
                length: number
            ): Promise<ArrayBuffer>;
        },
        name: VirtualShadowMapPageMarkingAuxBufferName
    ): Promise<Float32Array> {
        const buffer = this.m_buffers.get(name);
        if (buffer === undefined) {
            throw new Error(`VSM page marking aux buffer "${name}" is not allocated`);
        }
        const bytes = await renderer.getArrayBufferAsync(
            buffer.attribute,
            null,
            0,
            buffer.count * 4
        );
        return new Float32Array(bytes);
    }

    dispose(): void {
        this.m_buffers.clear();
    }
}
