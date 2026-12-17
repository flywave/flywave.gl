/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Typed views over a Nanite resource: the structural binary (indices, material
 * table, cluster DAG metadata, page routing) plus decoded vertex pages.
 *
 * The on-disk format is produced by `flywave-nanite` (v3): a JSON manifest, a
 * structural `.bin`, quantized vertex pages `.p{i}.bin` and textures. This class
 * is format-only (no rendering); {@link NaniteRenderer} consumes it.
 */

import { VertexArena } from "./NaniteVertexArena";

/** Mesh conversion clamp shared with the CLI; 21 bits for positions, 15 for normals. */
const POSITION_QUANTA = 2 ** 21 - 1;
const NORMAL_QUANTA = 2 ** 15 - 1;
const NORMAL_FLAG_GLOBAL = 1 << 30;
const QUANT_HEADER_FLOATS = 10;
const QUANT_HEADER_WIND_FLOATS = 6;
const VERTEX_RECORD_BYTES = 12;
const VERTEX_UV_BYTES = 4;
/** 有风通道时每顶点追加 24B（布局见 nanite-tools quantize.ts VERTEX_WIND_BYTES） */
const VERTEX_WIND_BYTES = 24;

/** Cumulative decode timings (diagnostics / HUD). */
export const nanitePerf = {
    /** Total time spent in `decodePage` (main thread). */
    decodeMs: 0,
    /** Number of decoded pages. */
    decodePages: 0,
    /** Time spent reading the structure section. */
    structureMs: 0,
    /** Bytes read for the structure section. */
    structureBytes: 0,
    /** Time spent constructing `NaniteResource` (table views + arena allocation). */
    resourceMs: 0
};

/** One contiguous range of decoded vertices (for partial attribute uploads). */
export interface NaniteVertexRange {
    start: number;
    count: number;
}

interface NaniteSectionView {
    type: "Float32Array" | "Uint32Array" | "Int32Array" | "Uint16Array" | "Uint8Array";
    offset: number;
    bytes: number;
}

/** Container manifest subset required at runtime. */
export interface NaniteResourceMeta {
    format: string;
    version: number;
    upAxis: string;
    vertexCount: number;
    indexCount: number;
    clusters: number;
    groups: number;
    rootClusters: number[];
    boundsMin: [number, number, number];
    boundsMax: [number, number, number];
    hasUVs: boolean;
    /** SpeedTree wind channel: pages carry a 24 B/vertex wind record (decoded to 8 f32). */
    hasWind: boolean;
    materials: Array<{
        index: number;
        name: string;
        doubleSided: boolean;
        baseColorTexture?: number;
        baseColorFactor?: [number, number, number, number];
        metallicFactor?: number;
        roughnessFactor?: number;
        normalTexture?: number;
        metallicRoughnessTexture?: number;
        alphaMode?: "MASK" | "BLEND";
        alphaCutoff?: number;
        /** 叶子材质（glTF extras.foliage）：启用 UE Two Sided Foliage 透光项 */
        foliage?: boolean;
    }>;
    textures: Array<{ file: string; mime: string }>;
    sections: Record<string, NaniteSectionView>;
    pages: Array<{ file: string; bytes: number }>;
    globalStep: number;
    globalOrigin: [number, number, number];
    quantStepMax: number;
}

/**
 * Decodes one cluster's quantized vertex records into the pre-allocated
 * attribute arrays. Positions shared by several clusters use the global lattice
 * (bit 30 of the packed normal), so their decoded values are bit-identical
 * across clusters (crack-free assembly).
 */
function decodeClusterVertices(
    data: DataView,
    offset: number,
    vertexCount: number,
    hasUVs: boolean,
    positions: Float32Array,
    normals: Float32Array,
    uvs: Float32Array | null,
    positionStart: number,
    uvStart: number,
    globalStep: number,
    globalOrigin: [number, number, number],
    winds: Float32Array | null = null
): number {
    let byte = offset;
    const posMin = [
        data.getFloat32(byte, true),
        data.getFloat32(byte + 4, true),
        data.getFloat32(byte + 8, true)
    ];
    const posScale = [
        data.getFloat32(byte + 12, true),
        data.getFloat32(byte + 16, true),
        data.getFloat32(byte + 20, true)
    ];
    const uvMin = [data.getFloat32(byte + 24, true), data.getFloat32(byte + 28, true)];
    const uvScale = [data.getFloat32(byte + 32, true), data.getFloat32(byte + 36, true)];
    let anchorMin: [number, number, number] = [0, 0, 0];
    let anchorScale: [number, number, number] = [1, 1, 1];
    byte += QUANT_HEADER_FLOATS * 4;
    if (winds) {
        anchorMin = [
            data.getFloat32(byte, true),
            data.getFloat32(byte + 4, true),
            data.getFloat32(byte + 8, true)
        ];
        anchorScale = [
            data.getFloat32(byte + 12, true),
            data.getFloat32(byte + 16, true),
            data.getFloat32(byte + 20, true)
        ];
        byte += QUANT_HEADER_WIND_FLOATS * 4;
    }
    const stride =
        VERTEX_RECORD_BYTES + (hasUVs ? VERTEX_UV_BYTES : 0) + (winds ? VERTEX_WIND_BYTES : 0);
    for (let v = 0; v < vertexCount; v++) {
        const record = byte + v * stride;
        const v0 = data.getUint32(record, true);
        const v1 = data.getUint32(record + 4, true);
        const qx = v0 & 0x1fffff;
        const qy = (v0 >>> 21) | ((v1 & 0x3ff) << 11);
        const qz = v1 >>> 10;
        const g = positionStart + v;
        const packedNormal = data.getUint32(record + 8, true);
        if (globalStep > 0 && (packedNormal & NORMAL_FLAG_GLOBAL) !== 0) {
            positions[g * 3] = globalOrigin[0] + qx * globalStep;
            positions[g * 3 + 1] = globalOrigin[1] + qy * globalStep;
            positions[g * 3 + 2] = globalOrigin[2] + qz * globalStep;
        } else {
            positions[g * 3] = posMin[0] + qx * posScale[0];
            positions[g * 3 + 1] = posMin[1] + qy * posScale[1];
            positions[g * 3 + 2] = posMin[2] + qz * posScale[2];
        }
        // Octahedral normal: u in bits 0-14, v in bits 15-29.
        let fx = ((packedNormal & 0x7fff) / NORMAL_QUANTA) * 2 - 1;
        let fy = (((packedNormal >>> 15) & 0x7fff) / NORMAL_QUANTA) * 2 - 1;
        const fz = 1 - Math.abs(fx) - Math.abs(fy);
        if (fz < 0) {
            // Fold back onto the lower hemisphere, keeping the negative z.
            const sx = fx >= 0 ? 1 : -1;
            const sy = fy >= 0 ? 1 : -1;
            const tx = (1 - Math.abs(fy)) * sx;
            const ty = (1 - Math.abs(fx)) * sy;
            fx = tx;
            fy = ty;
        }
        const length = Math.hypot(fx, fy, fz) || 1;
        normals[g * 3] = fx / length;
        normals[g * 3 + 1] = fy / length;
        normals[g * 3 + 2] = fz / length;
        if (uvs) {
            const packedUv = data.getUint32(record + 12, true);
            uvs[(uvStart + v) * 2] = uvMin[0] + (packedUv & 0xffff) * uvScale[0];
            uvs[(uvStart + v) * 2 + 1] = uvMin[1] + (packedUv >>> 16) * uvScale[1];
        }
        if (winds) {
            // Wind record follows the whole base record (+UV), not just the UV
            // pair: the generator writes position codes + packed normal (12 B),
            // then UV (4 B when present), then the 24 B wind record
            // (quantize.cpp EncodeClusterVertices: `byte += kVertexRecordBytes`,
            // then `byte += kVertexUvBytes`, then the wind fields).
            // Layout mirrors the build-side pool: [weight, branchPacked, anchor xyz,
            // leafScale, growPacked, ripplePacked].
            const windRecord = record + VERTEX_RECORD_BYTES + (hasUVs ? VERTEX_UV_BYTES : 0);
            const windOffset = g * 8;
            winds[windOffset] = data.getUint8(windRecord) / 255;
            winds[windOffset + 1] = data.getFloat32(windRecord + 12, true);
            for (let a = 0; a < 3; a++) {
                winds[windOffset + 2 + a] =
                    anchorMin[a] + data.getUint16(windRecord + 4 + a * 2, true) * anchorScale[a];
            }
            winds[windOffset + 5] = data.getUint8(windRecord + 1) / 255;
            winds[windOffset + 6] = data.getFloat32(windRecord + 16, true);
            winds[windOffset + 7] = data.getFloat32(windRecord + 20, true);
        }
    }
    return byte + vertexCount * stride;
}

export class NaniteResource {
    readonly meta: NaniteResourceMeta;
    private readonly m_views: Record<string, ArrayBufferView>;
    /** arena 镜像：扩容时整体替换（growMirrorsIfNeeded），故不是 readonly */
    private m_positions: Float32Array;
    private m_normals: Float32Array;
    private m_uvs: Float32Array | null;
    /** SpeedTree wind mirror, stride 8 f32 (same layout as the build-side pool). null = 无风通道 */
    private m_wind: Float32Array | null;
    private m_loadedPages = 0;
    /**
     * 顶点 arena（UE StreamingManager 语义的地基）：每页从共享槽位空间分配连续
     * 区间，淘汰时归还。槽位容量 = 全资产顶点数（与旧全量预分配等大，后续格式
     * 演进可缩为活跃页容量），CPU 侧 positions/normals/uvs 即 arena 镜像——
     * 身份恒定，消费方（renderer/软光栅）零改动。
     */
    private readonly m_arena: VertexArena;
    /** 每簇在 arena 中的起始槽位（decodePage 时落账；0 = 未加载占位） */
    private readonly m_clusterArenaBase: Uint32Array;
    /** 每页的 arena 区间（freePage 归还用） */
    private readonly m_pageArena = new Map<number, { base: number; count: number }>();
    /**
     * arena 镜像的代数：粗细页共享顶点跨页重复（crack-free 语义），页槽位总和
     * 可以超过 meta.vertexCount → arena 扩容时镜像与 GPU 侧缓冲必须整体重建
     * （消费方经 vertexRevision 感知）。
     */
    private m_vertexRevision = 0;
    private m_mirrorCapacity = 0;
    /** 每簇在 clusterTriMat 紧凑流中的三角形起始序号（见构造器注释） */
    private m_triOrdStart!: Uint32Array;

    constructor(meta: NaniteResourceMeta, structure: Uint8Array) {
        this.meta = meta;
        this.m_views = {};
        for (const [name, section] of Object.entries(meta.sections)) {
            const start = structure.byteOffset + section.offset;
            switch (section.type) {
                case "Float32Array":
                    this.m_views[name] = new Float32Array(
                        structure.buffer,
                        start,
                        section.bytes / 4
                    );
                    break;
                case "Uint32Array":
                    this.m_views[name] = new Uint32Array(
                        structure.buffer,
                        start,
                        section.bytes / 4
                    );
                    break;
                case "Int32Array":
                    this.m_views[name] = new Int32Array(structure.buffer, start, section.bytes / 4);
                    break;
                case "Uint16Array":
                    this.m_views[name] = new Uint16Array(
                        structure.buffer,
                        start,
                        section.bytes / 2
                    );
                    break;
                default:
                    this.m_views[name] = new Uint8Array(structure.buffer, start, section.bytes);
                    break;
            }
        }
        // Arena 容量 = 各页槽位跨度之和（精确上界）：crack-free 语义下共享顶点
        // 跨页重复，总和 > meta.vertexCount（去重顶点数）——按 vertexCount 预留
        // 会在细页解码时溢出（镜像越界写被 JS 静默忽略 + updateRange 越界
        // → writeBuffer "Data offset is too large"）。
        let totalSlots = 0;
        for (let p = 0; p < meta.pages.length; p++) {
            let lo = Infinity;
            let hi = 0;
            for (let c = 0; c < meta.clusters; c++) {
                if (this.u16("clusterPage")[c] !== p) {
                    continue;
                }
                const r = this.u32("clusterRange").subarray(c * 4, c * 4 + 4);
                lo = Math.min(lo, r[0]);
                hi = Math.max(hi, r[0] + r[1]);
            }
            if (lo !== Infinity) {
                totalSlots += hi - lo;
            }
        }
        this.m_positions = new Float32Array(totalSlots * 3);
        this.m_normals = new Float32Array(totalSlots * 3);
        this.m_uvs = meta.hasUVs ? new Float32Array(totalSlots * 2) : null;
        this.m_wind = meta.hasWind ? new Float32Array(totalSlots * 8) : null;
        this.m_pageBitmap = new Uint32Array((meta.pages.length + 31) >>> 5);
        this.m_arena = new VertexArena(totalSlots);
        this.m_mirrorCapacity = totalSlots;
        this.m_clusterArenaBase = new Uint32Array(meta.clusters);
        // clusterTriMat 是"每三角一个材质"的紧凑流，按下标 = 累计三角形序寻址；
        // clusterRange[2] 是混合位宽索引流的字节偏移（u16 簇一字节顶两索引），
        // 直接 /3 会在首个 u16 簇之后整体错位（树皮被路由进叶子段 → 树干发绿）。
        // 预计算每簇的三角形起始序号。
        const ranges = this.u32("clusterRange");
        const N = meta.clusters;
        this.m_triOrdStart = new Uint32Array(N + 1);
        let triOrdinal = 0;
        for (let c = 0; c < N; c++) {
            this.m_triOrdStart[c] = triOrdinal;
            triOrdinal += ranges[c * 4 + 3] / 3;
        }
        this.m_triOrdStart[N] = triOrdinal;
    }

    private f32(name: string): Float32Array {
        return this.m_views[name] as Float32Array;
    }
    private u32(name: string): Uint32Array {
        return this.m_views[name] as Uint32Array;
    }
    private u16(name: string): Uint16Array {
        return this.m_views[name] as Uint16Array;
    }
    private u8(name: string): Uint8Array {
        return this.m_views[name] as Uint8Array;
    }

    get clusterCount(): number {
        return this.meta.clusters;
    }
    get groupCount(): number {
        return this.meta.groups;
    }
    get loadedPages(): number {
        return this.m_loadedPages;
    }
    get vertexCount(): number {
        return this.meta.vertexCount;
    }
    get totalPages(): number {
        return this.meta.pages.length;
    }
    get isComplete(): boolean {
        // Bitmap is the source of truth (decode order is now free); the
        // counter is only a progress display.
        for (let i = 0; i < this.totalPages; i++) {
            if (!this.isPageLoaded(i)) {
                return false;
            }
        }
        return this.totalPages > 0;
    }

    clusterPageOf(cluster: number): number {
        return this.u16("clusterPage")[cluster];
    }

    /** Highest page among a group's children; descend only when it is loaded. */
    groupMaxPage(group: number): number {
        return this.u16("groupMaxPage")[group];
    }

    /**
     * Decodes one page into the pre-allocated attribute arrays. Pages used to
     * be forced to decode in order; the availability bitmap (pageBitmap) is
     * the streaming gate now, so the loader may decode in any order (see
     * NaniteCutPipeline availability-bitfield migration).
     *
     * The page's vertices land in a contiguous arena range (UE page-owned
     * semantics): cluster slots become `arenaBase + (range[0] - pageStart)`,
     * returned ranges are arena-relative, and per-cluster bases are recorded
     * for the cut kernel's index emission and eviction.
     */
    decodePage(pageIndex: number, bytes: Uint8Array): NaniteVertexRange[] {
        const startedAt = typeof performance !== "undefined" ? performance.now() : 0;
        try {
            return this.decodePageImpl(pageIndex, bytes);
        } finally {
            if (startedAt !== 0) {
                nanitePerf.decodeMs += performance.now() - startedAt;
                nanitePerf.decodePages += 1;
            }
        }
    }

    private decodePageImpl(pageIndex: number, bytes: Uint8Array): NaniteVertexRange[] {
        if (pageIndex < 0 || pageIndex >= this.totalPages || this.isPageLoaded(pageIndex)) {
            throw new Error(`Nanite page ${pageIndex} is out of range or already decoded`);
        }
        const list: number[] = [];
        for (let c = 0; c < this.clusterCount; c++) {
            if (this.clusterPageOf(c) === pageIndex) {
                list.push(c);
            }
        }
        list.sort((a, b) => {
            const ma = this.clusterMisc(a)[0];
            const mb = this.clusterMisc(b)[0];
            return mb - ma || a - b;
        });

        let pageStart = Infinity;
        let pageEnd = 0;
        for (const cluster of list) {
            const range = this.clusterRange(cluster);
            pageStart = Math.min(pageStart, range[0]);
            pageEnd = Math.max(pageEnd, range[0] + range[1]);
        }
        const pageVertexCount = pageEnd - pageStart;
        const arenaBase = this.m_arena.alloc(pageVertexCount);
        this.growMirrorsIfNeeded();
        this.m_pageArena.set(pageIndex, { base: arenaBase, count: pageVertexCount });

        const ranges: NaniteVertexRange[] = [];
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let offset = 0;
        for (const cluster of list) {
            const range = this.clusterRange(cluster);
            const vertexCount = range[1];
            const slot = arenaBase + (range[0] - pageStart);
            offset = decodeClusterVertices(
                view,
                offset,
                vertexCount,
                this.meta.hasUVs,
                this.m_positions,
                this.m_normals,
                this.m_uvs,
                slot,
                slot,
                this.meta.globalStep,
                this.meta.globalOrigin,
                this.m_wind
            );
            this.m_clusterArenaBase[cluster] = slot;
            const last = ranges[ranges.length - 1];
            if (last && last.start + last.count === slot) {
                last.count += vertexCount;
            } else {
                ranges.push({ start: slot, count: vertexCount });
            }
        }
        this.m_loadedPages = pageIndex + 1;
        this.markPageLoaded(pageIndex);
        return ranges;
    }

    /**
     * Arena 扩容后重建镜像数组（拷贝旧数据）并递增 vertexRevision——消费方
     * （renderer 的 BufferAttribute/StorageNode、软光栅）据此重建 GPU 侧缓冲。
     */
    private growMirrorsIfNeeded(): void {
        const capacity = this.m_arena.capacity;
        if (capacity <= this.m_mirrorCapacity) {
            return;
        }
        const grow = (arr: Float32Array | null, stride: number): Float32Array | null => {
            if (!arr) return null;
            const next = new Float32Array(capacity * stride);
            next.set(arr);
            return next;
        };
        this.m_positions = grow(this.m_positions, 3) as Float32Array;
        this.m_normals = grow(this.m_normals, 3) as Float32Array;
        this.m_uvs = grow(this.m_uvs, 2);
        this.m_wind = grow(this.m_wind, 8);
        this.m_mirrorCapacity = capacity;
        this.m_vertexRevision++;
    }

    /** arena 镜像代数：变化 = positions/normals/uvs 引用已更换，消费方须重建。 */
    get vertexRevision(): number {
        return this.m_vertexRevision;
    }

    /**
     * Returns a page's arena range (UE eviction): clears the availability bit
     * (the cut gates its clusters off on the next frame's derive) and frees
     * the arena slots for future page loads. Stale mirror data is harmless —
     * those slots are unreferenced until a later page reuses them.
     */
    freePage(pageIndex: number): void {
        const range = this.m_pageArena.get(pageIndex);
        if (!range) {
            return;
        }
        this.m_arena.free(range.base, range.count);
        this.m_pageArena.delete(pageIndex);
        for (let c = 0; c < this.clusterCount; c++) {
            if (this.clusterPageOf(c) === pageIndex) {
                this.m_clusterArenaBase[c] = 0;
            }
        }
        this.unmarkPageLoaded(pageIndex);
        if (this.m_loadedPages >= this.totalPages) {
            // Counter is progress display only, but keep it honest after
            // eviction: no high-water mark beyond total makes isComplete lie.
            this.m_loadedPages = this.countLoadedPages();
        }
    }

    private countLoadedPages(): number {
        let count = 0;
        for (let p = 0; p < this.totalPages; p++) {
            if (this.isPageLoaded(p)) {
                count++;
            }
        }
        return count;
    }

    /** Arena base slot of a decoded cluster (0 before its page decodes). */
    clusterArenaBase(cluster: number): number {
        return this.m_clusterArenaBase[cluster];
    }

    /** 该页占用的 arena 顶点槽数（未加载 = 0）。 */
    pageVertexSpan(pageIndex: number): number {
        return this.m_pageArena.get(pageIndex)?.count ?? 0;
    }

    /** Arena occupancy stats (bytes across the three attribute streams). */
    arenaStats(): { capacityVertices: number; usedVertices: number } {
        return { capacityVertices: this.m_arena.capacity, usedVertices: this.m_arena.usedVertices };
    }

    /**
     * Per-page availability bitmap — the streaming gate the GPU cut reads
     * (replaces the scalar `loadedPages` comparisons page by page). Pages may
     * be marked/unmarked in any order; eviction clears its bit.
     */
    private readonly m_pageBitmap: Uint32Array;
    /**
     * Monotonic number of availability changes. Consumers that upload the
     * bitmap to the GPU gate their upload on it: comparing bitmap snapshots
     * misses an evict + re-decode inside one frame (the words are identical
     * again while `clusterArenaBase` changed).
     */
    private m_pageGeneration = 0;

    markPageLoaded(pageIndex: number): void {
        this.m_pageBitmap[pageIndex >>> 5] |= 1 << (pageIndex & 31);
        this.m_pageGeneration++;
    }

    unmarkPageLoaded(pageIndex: number): void {
        this.m_pageBitmap[pageIndex >>> 5] &= ~(1 << (pageIndex & 31)) >>> 0;
        this.m_pageGeneration++;
    }

    isPageLoaded(pageIndex: number): boolean {
        return (this.m_pageBitmap[pageIndex >>> 5] & (1 << (pageIndex & 31))) !== 0;
    }

    /** Raw bitmap words for upload to the GPU cut's availability gate. */
    get pageBitmap(): Uint32Array {
        return this.m_pageBitmap;
    }

    /** Bumped on every {@link markPageLoaded} / {@link unmarkPageLoaded} (see above). */
    get pageBitmapGeneration(): number {
        return this.m_pageGeneration;
    }

    /**
     * UE `FCluster.SphereBounds`（`Sphere.cpp` `ConstructFromPoints` 的 Ritter 球）。拟合判据沿用
     * 初始半径，不保证包住本簇顶点——**不是剔除包围体**（UE 与本仓都用顶点精确盒，见
     * `NaniteCullBounds`）；仅供诊断 / 校验读取。
     */
    clusterSphere(cluster: number): ArrayLike<number> {
        return this.f32("clusterSphere").subarray(cluster * 4, cluster * 4 + 4);
    }
    clusterLodBounds(cluster: number): ArrayLike<number> {
        return this.f32("clusterLodBounds").subarray(cluster * 4, cluster * 4 + 4);
    }
    clusterLodError(cluster: number): number {
        return this.f32("clusterLodError")[cluster];
    }
    /**
     * 每簇最大边长（UE FCluster::EdgeLength，Cluster.cpp:1416-1461：簇内全部三角形边的
     * 最大长度，资源局部单位）。叶簇带负号作标记（ClusterDAG.cpp:169-205），使用处取
     * 绝对值——UE SmallEnoughToDraw 同样写的是 abs(EdgeLength)。
     */
    clusterEdgeLength(cluster: number): number {
        return this.f32("clusterEdgeLen")[cluster];
    }
    /** `[vertexOffset, vertexCount, indexOffset, indexCount]` */
    clusterRange(cluster: number): ArrayLike<number> {
        return this.u32("clusterRange").subarray(cluster * 4, cluster * 4 + 4);
    }
    /** `[mipLevel, sectionIndex, generatingGroup, consumerGroup]` (`-1` = none) */
    clusterMisc(cluster: number): ArrayLike<number> {
        return this.u32("clusterMisc").subarray(cluster * 4, cluster * 4 + 4);
    }
    clusterTriangles(cluster: number): number {
        return this.clusterRange(cluster)[3] / 3;
    }
    /** DAG group that generated this cluster; -1 for leaf clusters. */
    clusterGeneratingGroup(cluster: number): number {
        const group = this.u32("clusterMisc")[cluster * 4 + 2];
        return group === 0xffffffff ? -1 : group;
    }
    /** Group whose parent replacement consumes this cluster; -1 for roots. */
    clusterConsumerGroup(cluster: number): number {
        const group = this.u32("clusterMisc")[cluster * 4 + 3];
        return group === 0xffffffff ? -1 : group;
    }
    clusterTriMaterials(cluster: number): Uint8Array {
        const range = this.clusterRange(cluster);
        const start = this.m_triOrdStart[cluster];
        return this.u8("clusterTriMat").subarray(start, start + range[3] / 3);
    }
    /**
     * 簇 c 的顶点槽位，已按 IndexBits 位宽解码（UE 同款语义：簇顶点 ≤256 →
     * u8，否则 u16 LE，按 clusterRange.vertexCount 推断）。返回解码副本——
     * 原始字节流按位宽打包，消费方不能按单字节直接读值。
     */
    clusterIndices(cluster: number): Uint32Array {
        const range = this.clusterRange(cluster);
        const vertexCount = range[1];
        const indexOffset = range[2];
        const indexCount = range[3];
        const bytes = this.u8("clusterIndices");
        const out = new Uint32Array(indexCount);
        if (vertexCount <= 256) {
            for (let i = 0; i < indexCount; i++) {
                out[i] = bytes[indexOffset + i];
            }
        } else {
            for (let i = 0; i < indexCount; i++) {
                out[i] = bytes[indexOffset + i * 2] | (bytes[indexOffset + i * 2 + 1] << 8);
            }
        }
        return out;
    }

    positions(): Float32Array {
        return this.m_positions;
    }
    normals(): Float32Array {
        return this.m_normals;
    }
    uvs(): Float32Array | null {
        return this.m_uvs;
    }
    /** SpeedTree 风通道镜像（8 f32/顶点，布局 = 构建侧池）；无风资产为 null */
    wind(): Float32Array | null {
        return this.m_wind;
    }

    groupChildren(group: number): ArrayLike<number> {
        const offsets = this.u32("groupChildOff");
        return this.u32("groupChildren").subarray(offsets[group], offsets[group + 1]);
    }
    groupParents(group: number): ArrayLike<number> {
        const offsets = this.u32("groupParentOff");
        return this.u32("groupParents").subarray(offsets[group], offsets[group + 1]);
    }
    groupLodBounds(group: number): ArrayLike<number> {
        return this.f32("groupLodBounds").subarray(group * 4, group * 4 + 4);
    }
    groupLodError(group: number): number {
        return this.f32("groupLodError")[group];
    }

    get rootClusters(): number[] {
        return this.meta.rootClusters;
    }
}
