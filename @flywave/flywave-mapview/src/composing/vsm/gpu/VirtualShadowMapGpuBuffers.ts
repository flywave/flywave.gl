/* Copyright (C) 2025 flywave.gl contributors */

/**
 * GPU storage buffers for the Virtual Shadow Map page management passes.
 *
 * UE binds these resources as textures / structured buffers; WebGPU cannot atomically access
 * textures, so every page table, page flag and page list lives in a flat u32 / i32 storage buffer
 * (see `VirtualShadowMapGpuLayout.ts` for the sizes and the UE line references).
 *
 * three r187 access pattern: `StorageBufferAttribute` owns the typed array, `storage()` creates the
 * TSL binding, `.toReadOnly()` / `.toAtomic()` select the WGSL access mode. Verified on this
 * machine (karma headless Chrome 158 / Metal) that i32 storage buffers accept atomics, so the
 * `int` page lists stay `Int32Array` exactly like UE's `RWStructuredBuffer<int>`.
 *
 * The buffers are created once per layout and shared by every kernel of a pass so that a kernel
 * never binds the same resource twice. Measured storage-buffer counts per kernel (generated WGSL):
 * UpdatePhysicalPageAddresses 1 (no cache) / 3 (cache), UpdatePhysicalPages 8 (stats off) /
 * 9 (stats on), PackAvailablePages 1, AllocateNewPageMappings 7 (stats off) / 8 (stats on). The
 * production default is stats off, which keeps every kernel at or below the WebGPU baseline of 8.
 */

import { IndirectStorageBufferAttribute, StorageBufferAttribute } from "three/webgpu";

import {
    type IVirtualShadowMapGpuLayout,
    projectionDataElementIndex
} from "./VirtualShadowMapGpuLayout";
import { type TslNode, storageOf } from "./VirtualShadowMapTslInterop";

/** Every buffer the phase 2 page management passes use. */
export type VirtualShadowMapGpuBufferName =
    | "pageTable"
    | "pageFlags"
    | "pageRequestFlags"
    | "prevPageRequestFlags"
    | "pageMeta"
    | "pageLists"
    | "prevPageLists"
    | "dirtyPageFlags"
    | "uncachedPageRectBounds"
    | "allocatedPageRectBounds"
    | "projectionData"
    | "nextMap"
    | "vsmIds"
    | "stats"
    | "initArgs"
    | "hzbArgs"
    | "pagesToInit"
    | "pagesForHZB"
    | "hzb"
    | "hzbCullRequests"
    | "hzbCullResults"
    | "pagePool";

/** Element type of a buffer: u32 storage (`array<u32>`) or i32 storage (`array<i32>`). */
export type VirtualShadowMapGpuBufferElementType = "uint" | "int";

/** Static description of one buffer. */
export interface IVirtualShadowMapGpuBufferDefinition {
    name: VirtualShadowMapGpuBufferName;
    elementType: VirtualShadowMapGpuBufferElementType;
    elementCount: number;
    /** UE declaration this buffer replaces (for the port report). */
    ueResource: string;
}

/**
 * `renderer.getArrayBufferAsync(attribute, type, offset, length)`: three's typings only declare the
 * two-argument form, the implementation (WebGPUAttributeUtils) accepts offset/length. This is the
 * minimal interface {@link VirtualShadowMapGpuBuffers.read} and the test harness need, so no
 * public signature has to mention `any`.
 */
export interface IArrayBufferReadable {
    getArrayBufferAsync(
        attribute: unknown,
        attributeType: unknown,
        offset: number,
        length: number
    ): Promise<ArrayBuffer>;
}

/** TSL storage node views of one buffer. */
export interface IVirtualShadowMapGpuStorageViews {
    /** Read-write, non-atomic (`var<storage, read_write>`). */
    rw: TslNode;
    /** Read-only (`var<storage, read>`). */
    ro: TslNode;
    /** Atomic (`atomic<u32>` / `atomic<i32>`). */
    atomic: TslNode;
}

/** Element range pushed to the GPU by {@link VirtualShadowMapGpuBuffers.flush}. */
export interface IVirtualShadowMapGpuBufferRange {
    /** First element (not byte) offset. */
    start: number;
    /** Number of elements. */
    count: number;
}

/**
 * Minimal renderer surface {@link VirtualShadowMapGpuBuffers.flush} needs: three's WebGPU backend
 * owns the GPUBuffer behind each storage attribute (`backend.get(attribute).buffer`) and exposes
 * `updateAttribute(attribute)`, which writes the attribute's update ranges straight to the queue
 * and clears them without touching `attribute.version`.
 */
interface IVirtualShadowMapGpuAttributeBackend {
    get?(attribute: unknown): { buffer?: unknown } | undefined;
    updateAttribute?(attribute: unknown): void;
}

/**
 * Explicit ranged upload of one storage attribute (see {@link VirtualShadowMapGpuBuffers.flush}).
 * Shared with the marking pass's standalone `directionalLightIds` buffer, which does not live in
 * the named buffer table.
 */
export function flushStorageAttribute(
    renderer: unknown,
    attribute: StorageBufferAttribute,
    ranges?: IVirtualShadowMapGpuBufferRange[]
): boolean {
    const backend = (renderer as { backend?: IVirtualShadowMapGpuAttributeBackend } | undefined)
        ?.backend;
    if (backend?.updateAttribute !== undefined && backend.get?.(attribute)?.buffer !== undefined) {
        if (ranges !== undefined) {
            for (const range of ranges) {
                if (range.count > 0) attribute.addUpdateRange(range.start, range.count);
            }
        }
        backend.updateAttribute(attribute);
        return true;
    }
    attribute.needsUpdate = true;
    return false;
}

/** Options for {@link VirtualShadowMapGpuBuffers}. */
export interface IVirtualShadowMapGpuBufferOptions {
    /**
     * Allocate the physical page pool backing store. The production path replaces the pool with
     * depth attachments in phase 3, so the verification harness leaves it out by default; a full
     * 2048-page u32 pool would be 128 MiB.
     */
    allocatePagePool?: boolean;
}

/**
 * Creates, seeds, uploads and reads back the page management storage buffers.
 *
 * All element counts come from `IVirtualShadowMapGpuLayout`; nothing here recomputes addressing.
 */
export class VirtualShadowMapGpuBuffers {
    readonly layout: IVirtualShadowMapGpuLayout;
    readonly definitions: Map<VirtualShadowMapGpuBufferName, IVirtualShadowMapGpuBufferDefinition>;

    private readonly m_attributes = new Map<
        VirtualShadowMapGpuBufferName,
        StorageBufferAttribute
    >();

    private readonly m_views = new Map<
        VirtualShadowMapGpuBufferName,
        IVirtualShadowMapGpuStorageViews
    >();

    /** Zero-filled copies of the seeded content, restored by {@link reset}. */
    private readonly m_seeds = new Map<VirtualShadowMapGpuBufferName, Uint32Array | Int32Array>();

    constructor(
        layout: IVirtualShadowMapGpuLayout,
        options: IVirtualShadowMapGpuBufferOptions = {}
    ) {
        this.layout = layout;
        this.definitions = createVirtualShadowMapGpuBufferDefinitions(layout);
        for (const definition of this.definitions.values()) {
            if (definition.name === "pagePool" && options.allocatePagePool !== true) {
                continue;
            }
            const Ctor = definition.elementType === "int" ? Int32Array : Uint32Array;
            const array = new Ctor(definition.elementCount);
            // `initArgs` is UE's OutInitializePagesIndirectArgsBuffer (.cpp:3414-3421): the
            // selection kernel writes it and the initialize kernel is dispatched *indirectly* from
            // it. IndirectStorageBufferAttribute makes three create the GPU buffer with
            // GPUBufferUsage.INDIRECT; three routes an indirect attribute through
            // `createIndirectStorageAttribute` even when it is bound as a storage buffer
            // (Bindings.js:342), so the same attribute can be both written and used as the
            // dispatch size. Passing the typed array (instead of count + element type) matches the
            // declared StorageBufferAttribute signature.
            const AttributeCtor =
                definition.name === "initArgs"
                    ? IndirectStorageBufferAttribute
                    : StorageBufferAttribute;
            const attribute = new AttributeCtor(array, 1);
            // NOTE: do NOT use `DynamicDrawUsage` here. When set, three's Attributes.update()
            // re-uploads the WHOLE CPU array every time the binding is updated (every frame per
            // binding group): measured 8.6 GB of queue.writeBuffer traffic in 3 s on the live
            // fx page (projectionData alone is 3 MB), which stalled the page to single-digit
            // fps.
            //
            // CPU-side writers (seed / seedProjectionData / markRenderedPagesDirty / cull
            // requests) therefore upload explicitly through {@link flush}: like
            // NaniteCutPipeline.writeLevelTable, the data goes
            // straight to the GPU buffer with `queue.writeBuffer` (ranged), bypassing three's
            // attribute-version gating. Relying on `needsUpdate` alone broke ordering: any
            // compute that binds this buffer between the write and its consumer uploads the
            // array at binding time, so a later GPU kernel (e.g. a clear pass) can wipe it
            // before the consumer reads it.
            this.m_attributes.set(definition.name, attribute);
            // Seeds are allocated lazily on the first `seed()` call: a full shadow copy of every
            // buffer doubled the CPU backing store (~180 MB for pagePool + HZB alone), which
            // made first-frame initialization fail under memory pressure. Unseeded buffers
            // restore to zero in `reset()` (their initial typed-array content).
        }
    }

    /** True when the buffer was allocated (the page pool is optional). */
    has(name: VirtualShadowMapGpuBufferName): boolean {
        return this.m_attributes.has(name);
    }

    /** Underlying typed array (writable before the first dispatch). */
    array(name: VirtualShadowMapGpuBufferName): Uint32Array | Int32Array {
        const attribute = this.m_attributes.get(name);
        if (attribute === undefined) {
            throw new Error(`VSM GPU buffer "${name}" is not allocated`);
        }
        return attribute.array as Uint32Array | Int32Array;
    }

    /**
     * Underlying storage attribute. Needed by the indirect dispatch of
     * InitializePhysicalPagesIndirectCS, which has to hand three the very attribute the selection
     * kernel wrote (`renderer.compute(kernel, attribute)`).
     */
    attribute(name: VirtualShadowMapGpuBufferName): StorageBufferAttribute {
        const attribute = this.m_attributes.get(name);
        if (attribute === undefined) {
            throw new Error(`VSM GPU buffer "${name}" is not allocated`);
        }
        return attribute;
    }

    /**
     * Pushes `ranges` (or the whole CPU array when omitted) to the GPU immediately, bypassing
     * three's attribute-version upload gate.
     *
     * Implementation notes (both paths end in `device.queue.writeBuffer`, so the write is ordered
     * before every command buffer submitted afterwards):
     *   - Preferred: `addUpdateRange` + `backend.updateAttribute(attribute)`. The WebGPU backend
     *     writes each range at its element offset and clears the update ranges; it does not
     *     advance `attribute.version`, so no duplicate full upload follows on the next binding
     *     refresh.
     *   - Fallback when the GPU buffer does not exist yet (nothing has bound the attribute) or the
     *     renderer has no WebGPU backend (CPU twins / WebGL): `needsUpdate = true`, which uploads
     *     from the CPU array when the attribute is first bound / next refreshed.
     *
     * Returns `true` when the explicit ranged upload ran, `false` for the `needsUpdate` fallback.
     */
    flush(
        renderer: unknown,
        name: VirtualShadowMapGpuBufferName,
        ranges?: IVirtualShadowMapGpuBufferRange[]
    ): boolean {
        const attribute = this.m_attributes.get(name);
        if (attribute === undefined) {
            throw new Error(`VSM GPU buffer "${name}" is not allocated`);
        }
        return flushStorageAttribute(renderer, attribute, ranges);
    }

    /** Lazily allocates the shadow copy for one buffer (see the constructor note). */
    private getSeed(name: VirtualShadowMapGpuBufferName): Uint32Array | Int32Array {
        let seed = this.m_seeds.get(name);
        if (seed === undefined) {
            const definition = this.definitions.get(name)!;
            const Ctor = definition.elementType === "int" ? Int32Array : Uint32Array;
            seed = new Ctor(definition.elementCount);
            this.m_seeds.set(name, seed);
        }
        return seed;
    }

    /**
     * Copies `values` into the buffer at `elementOffset` and records it as the seed.
     *
     * With a `renderer` the changed range is flushed right away (see {@link flush}); without one
     * (CPU-only twins, deferred uploads) `needsUpdate` marks the attribute for three's next
     * binding refresh.
     */
    seed(
        name: VirtualShadowMapGpuBufferName,
        values: ArrayLike<number>,
        elementOffset = 0,
        renderer?: unknown
    ): void {
        const target = this.array(name);
        const seed = this.getSeed(name);
        for (let i = 0; i < values.length; ++i) {
            target[elementOffset + i] = values[i];
            seed[elementOffset + i] = values[i];
        }
        if (renderer !== undefined) {
            this.flush(renderer, name, [{ start: elementOffset, count: values.length }]);
        } else {
            this.m_attributes.get(name)!.needsUpdate = true;
        }
    }

    /**
     * Copies a packed projection-data entry for one VSM id. With a `renderer` only that slot's
     * 368 bytes are written (`projectionData` is ~3 MB at full slot count; a full upload every
     * frame was the bulk of the DynamicDrawUsage regression).
     */
    seedProjectionData(virtualShadowMapId: number, packed: ArrayBuffer, renderer?: unknown): void {
        const words = new Uint32Array(packed);
        const target = this.array("projectionData");
        const seed = this.getSeed("projectionData");
        const base = projectionDataElementIndex(this.layout, virtualShadowMapId, 0);
        for (let i = 0; i < words.length; ++i) {
            const index = base + i;
            target[index] = words[i];
            seed[index] = words[i];
        }
        if (renderer !== undefined) {
            // Direct `queue.writeBuffer` with a small scratch copy: the ranged path
            // (`addUpdateRange` + `updateAttribute`) passes the element offset as the
            // data-side offset for a multi-megabyte array and the write silently fails
            // for high slots (clipmap slots 8192+ land as zeros on the GPU, observed
            // 2026-12-15 via `getArrayBufferAsync` direct reads). The 368-byte scratch
            // copy keeps every offset tiny and unambiguous. Ordered before all
            // subsequent command buffer submissions, like the ranged write it replaces.
            const backend = (
                renderer as unknown as {
                    backend?: {
                        device?: {
                            queue?: {
                                writeBuffer(
                                    b: unknown,
                                    o: number,
                                    d: unknown,
                                    do2: number,
                                    s: number
                                ): void;
                            };
                        };
                        get?(a: unknown): { buffer?: unknown } | undefined;
                    };
                }
            ).backend;
            const buffer = backend?.get?.(this.m_attributes.get("projectionData"))?.buffer;
            const queue = backend?.device?.queue;
            if (queue !== undefined && buffer !== undefined) {
                const scratch = words.slice();
                queue.writeBuffer(buffer, base * 4, scratch, 0, scratch.length);
            } else {
                this.m_attributes.get("projectionData")!.needsUpdate = true;
            }
        } else {
            this.m_attributes.get("projectionData")!.needsUpdate = true;
        }
    }

    /** Restores every seeded value (used between the serial and the parallel run). */
    reset(): void {
        for (const [name, attribute] of this.m_attributes) {
            const array = attribute.array as Uint32Array | Int32Array;
            const seed = this.m_seeds.get(name);
            if (seed !== undefined) {
                array.set(seed);
            } else {
                array.fill(0);
            }
            attribute.needsUpdate = true;
        }
    }

    /** Zeroes every buffer, including the seeds. */
    clearSeeds(): void {
        for (const seed of this.m_seeds.values()) seed.fill(0);
        for (const attribute of this.m_attributes.values()) {
            (attribute.array as Uint32Array | Int32Array).fill(0);
            attribute.needsUpdate = true;
        }
    }

    /** TSL storage views of one buffer (created on demand and cached). */
    views(name: VirtualShadowMapGpuBufferName): IVirtualShadowMapGpuStorageViews {
        const cached = this.m_views.get(name);
        if (cached !== undefined) return cached;

        const definition = this.definitions.get(name)!;
        const attribute = this.m_attributes.get(name);
        if (attribute === undefined) {
            throw new Error(`VSM GPU buffer "${name}" is not allocated`);
        }
        // One node per access mode: `.toReadOnly()` / `.toAtomic()` mutate the node they are
        // called on, so sharing a base node would leak the last access mode into every use.
        const views: IVirtualShadowMapGpuStorageViews = {
            rw: storageOf(attribute, definition.elementType, definition.elementCount),
            ro: storageOf(attribute, definition.elementType, definition.elementCount).toReadOnly(),
            atomic: storageOf(attribute, definition.elementType, definition.elementCount).toAtomic()
        };
        this.m_views.set(name, views);
        return views;
    }

    /** Reads back `elementCount` elements (u32 or i32 view of the same bytes). */
    async read(
        renderer: IArrayBufferReadable,
        name: VirtualShadowMapGpuBufferName,
        elementCount?: number
    ): Promise<Uint32Array | Int32Array> {
        const attribute = this.m_attributes.get(name);
        if (attribute === undefined) {
            throw new Error(`VSM GPU buffer "${name}" is not allocated`);
        }
        const definition = this.definitions.get(name)!;
        const count = elementCount ?? definition.elementCount;
        const bytes = await renderer.getArrayBufferAsync(attribute, null, 0, count * 4);
        return definition.elementType === "int" ? new Int32Array(bytes) : new Uint32Array(bytes);
    }

    /**
     * Drops every reference so the typed arrays (and, once three's binding caches release them,
     * the GPU buffers) can be reclaimed before the next scenario. The attribute arrays are left
     * intact: three may still hold a pending upload for them.
     */
    dispose(): void {
        this.m_attributes.clear();
        this.m_views.clear();
        this.m_seeds.clear();
    }
}

/**
 * Static buffer table. Sizes and UE equivalents are documented in `VirtualShadowMapGpuLayout.ts`;
 * this is only the mapping from the layout numbers to the buffer names the kernels use.
 */
export function createVirtualShadowMapGpuBufferDefinitions(
    layout: IVirtualShadowMapGpuLayout
): Map<VirtualShadowMapGpuBufferName, IVirtualShadowMapGpuBufferDefinition> {
    const definitions: IVirtualShadowMapGpuBufferDefinition[] = [
        {
            name: "pageTable",
            elementType: "uint",
            elementCount: layout.pageTableElementCount,
            ueResource: "RWTexture2D<uint> OutPageTable / Texture2D<uint> PageTable"
        },
        {
            name: "pageFlags",
            elementType: "uint",
            elementCount: layout.pageFlagsArenaElementCount,
            ueResource:
                "RWTexture2D<uint> OutPageFlags + OutPageFlagsMips_0..5 (base + 6 mips, one arena)"
        },
        {
            name: "pageRequestFlags",
            elementType: "uint",
            elementCount: layout.pageRequestFlagsElementCount,
            ueResource: "Texture2D<uint> PageRequestFlags"
        },
        {
            // CacheManager->GetPrevBuffers().PageRequestFlags is a second texture in UE; the port
            // needs the previous frame's copy as its own buffer because UpdatePhysicalPageAddresses
            // reads PageRequestFlags through it while the marking passes rewrite the current one.
            name: "prevPageRequestFlags",
            elementType: "uint",
            elementCount: layout.pageRequestFlagsElementCount,
            ueResource: "Texture2D<uint> PrevPageRequestFlags"
        },
        {
            name: "pageMeta",
            elementType: "uint",
            elementCount: layout.pageMetaElementCount,
            ueResource:
                "RWStructuredBuffer<FPhysicalPageMetaData> OutPhysicalPageMetaData / " +
                "PhysicalPageMetaData"
        },
        {
            name: "pageLists",
            elementType: "int",
            elementCount: layout.pageListsElementCount,
            ueResource: "RWStructuredBuffer<int> OutPhysicalPageLists"
        },
        {
            name: "prevPageLists",
            elementType: "int",
            elementCount: layout.pageListsElementCount,
            ueResource: "StructuredBuffer<int> PrevPhysicalPageLists"
        },
        {
            name: "dirtyPageFlags",
            elementType: "uint",
            elementCount: layout.dirtyPageFlagsElementCount,
            ueResource:
                "RWStructuredBuffer<uint> DirtyPageFlagsInOut (6 slices + deferred budget counter)"
        },
        {
            name: "uncachedPageRectBounds",
            elementType: "uint",
            elementCount: layout.pageRectElementCount,
            ueResource: "RWStructuredBuffer<uint4> OutUncachedPageRectBounds"
        },
        {
            name: "allocatedPageRectBounds",
            elementType: "uint",
            elementCount: layout.pageRectElementCount,
            ueResource: "RWStructuredBuffer<uint4> OutAllocatedPageRectBounds"
        },
        {
            name: "projectionData",
            elementType: "uint",
            elementCount: layout.projectionDataElementCount,
            ueResource:
                "ByteAddressBuffer ProjectionData (sizeof(FVirtualShadowMapProjectionShaderData) " +
                "per slot)"
        },
        {
            name: "nextMap",
            elementType: "uint",
            elementCount: layout.nextMapElementCount,
            ueResource: "StructuredBuffer<FNextVirtualShadowMapData> NextVirtualShadowMapData"
        },
        {
            name: "vsmIds",
            elementType: "uint",
            elementCount: layout.vsmIdsElementCount,
            ueResource: "StructuredBuffer<uint> VirtualShadowMapIds (per-page dispatcher)"
        },
        {
            name: "stats",
            elementType: "uint",
            elementCount: layout.statsElementCount,
            ueResource: "RWStructuredBuffer<uint> OutStatsBuffer"
        },
        {
            name: "initArgs",
            elementType: "uint",
            elementCount: layout.initArgsElementCount,
            ueResource: "RWBuffer<uint> OutInitializePagesIndirectArgsBuffer"
        },
        {
            name: "hzbArgs",
            elementType: "uint",
            elementCount: layout.hzbArgsElementCount,
            ueResource: "RWBuffer<uint> OutPagesForHZBIndirectArgsBuffer (2 * 4 args)"
        },
        {
            name: "pagesToInit",
            elementType: "uint",
            elementCount: layout.pagesToInitElementCount,
            ueResource: "RWStructuredBuffer<uint> OutPhysicalPagesToInitialize"
        },
        {
            name: "pagesForHZB",
            elementType: "uint",
            elementCount: layout.pagesForHZBElementCount,
            ueResource: "RWStructuredBuffer<uint> OutPhysicalPagesForHZB"
        },
        {
            name: "pagePool",
            elementType: "uint",
            elementCount: layout.pagePoolElementCount,
            ueResource:
                "RWTexture2DArray<uint> OutPhysicalPagePool (placeholder: production uses depth " +
                "attachments)"
        },
        {
            name: "hzb",
            elementType: "uint",
            elementCount: layout.hzbElementCount,
            ueResource:
                "RWTexture2DArray<float> FurthestHZBArrayOutput_{0..6} (phase-6 storage-buffer " +
                "pyramid, 7 mips x 5461 words per physical page)"
        },
        {
            name: "hzbCullRequests",
            elementType: "uint",
            elementCount: layout.hzbCullRequestsElementCount,
            ueResource:
                "CPU-uploaded occlusion-test requests (the IsVisibleMaskedHZB call arguments " +
                "of VirtualShadowMapBuildPerPageDrawCommands.usf:320)"
        },
        {
            name: "hzbCullResults",
            elementType: "uint",
            elementCount: layout.hzbCullResultsElementCount,
            ueResource: "RWStructuredBuffer<uint> per-request visible bits (phase 6)"
        }
    ];
    return new Map(definitions.map(definition => [definition.name, definition]));
}
