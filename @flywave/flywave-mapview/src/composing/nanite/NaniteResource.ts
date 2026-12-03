/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Typed views over a Nanite resource: the structural binary (indices, material
 * table, cluster DAG metadata, page routing) plus decoded vertex pages.
 *
 * The on-disk format is produced by `flywave-nanite` (v3): a JSON manifest, a
 * structural `.bin`, quantized vertex pages `.p{i}.bin` and textures. This class
 * is format-only (no rendering); {@link NaniteRenderer} consumes it.
 */

/** Mesh conversion clamp shared with the CLI; 21 bits for positions, 15 for normals. */
const POSITION_QUANTA = 2 ** 21 - 1;
const NORMAL_QUANTA = 2 ** 15 - 1;
const NORMAL_FLAG_GLOBAL = 1 << 30;
const QUANT_HEADER_FLOATS = 10;
const VERTEX_RECORD_BYTES = 12;
const VERTEX_UV_BYTES = 4;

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

/** Manifest (`*.nanite.json`) subset required at runtime. */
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
    globalOrigin: [number, number, number]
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
    byte += QUANT_HEADER_FLOATS * 4;
    const stride = VERTEX_RECORD_BYTES + (hasUVs ? VERTEX_UV_BYTES : 0);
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
    }
    return byte + vertexCount * stride;
}

export class NaniteResource {
    readonly meta: NaniteResourceMeta;
    private readonly m_views: Record<string, ArrayBufferView>;
    private readonly m_positions: Float32Array;
    private readonly m_normals: Float32Array;
    private readonly m_uvs: Float32Array | null;
    private m_loadedPages = 0;
    /** 每簇在 clusterTriMat 紧凑流中的三角形起始序号（见构造器注释） */
    private m_triOrdStart!: Uint32Array;

    constructor(meta: NaniteResourceMeta, structure: Uint8Array) {
        this.meta = meta;
        this.m_views = {};
        for (const [name, section] of Object.entries(meta.sections)) {
            const start = structure.byteOffset + section.offset;
            switch (section.type) {
                case "Float32Array":
                    this.m_views[name] = new Float32Array(structure.buffer, start, section.bytes / 4);
                    break;
                case "Uint32Array":
                    this.m_views[name] = new Uint32Array(structure.buffer, start, section.bytes / 4);
                    break;
                case "Int32Array":
                    this.m_views[name] = new Int32Array(structure.buffer, start, section.bytes / 4);
                    break;
                case "Uint16Array":
                    this.m_views[name] = new Uint16Array(structure.buffer, start, section.bytes / 2);
                    break;
                default:
                    this.m_views[name] = new Uint8Array(structure.buffer, start, section.bytes);
                    break;
            }
        }
        this.m_positions = new Float32Array(meta.vertexCount * 3);
        this.m_normals = new Float32Array(meta.vertexCount * 3);
        this.m_uvs = meta.hasUVs ? new Float32Array(meta.vertexCount * 2) : null;
        this.m_pageBitmap = new Uint32Array((meta.pages.length + 31) >>> 5);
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
     */
    decodePage(pageIndex: number, bytes: Uint8Array): NaniteVertexRange[] {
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

        const ranges: NaniteVertexRange[] = [];
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let offset = 0;
        for (const cluster of list) {
            const range = this.clusterRange(cluster);
            const vertexCount = range[1];
            offset = decodeClusterVertices(
                view,
                offset,
                vertexCount,
                this.meta.hasUVs,
                this.m_positions,
                this.m_normals,
                this.m_uvs,
                range[0],
                range[0],
                this.meta.globalStep,
                this.meta.globalOrigin
            );
            const last = ranges[ranges.length - 1];
            if (last && last.start + last.count === range[0]) {
                last.count += vertexCount;
            } else {
                ranges.push({ start: range[0], count: vertexCount });
            }
        }
        this.m_loadedPages = pageIndex + 1;
        this.markPageLoaded(pageIndex);
        return ranges;
    }

    /**
     * Per-page availability bitmap — the streaming gate the GPU cut reads
     * (replaces the scalar `loadedPages` comparisons page by page). Pages may
     * be marked/unmarked in any order; eviction clears its bit.
     */
    private readonly m_pageBitmap: Uint32Array;

    markPageLoaded(pageIndex: number): void {
        this.m_pageBitmap[pageIndex >>> 5] |= 1 << (pageIndex & 31);
    }

    unmarkPageLoaded(pageIndex: number): void {
        this.m_pageBitmap[pageIndex >>> 5] &= ~(1 << (pageIndex & 31)) >>> 0;
    }

    isPageLoaded(pageIndex: number): boolean {
        return (this.m_pageBitmap[pageIndex >>> 5] & (1 << (pageIndex & 31))) !== 0;
    }

    /** Raw bitmap words for upload to the GPU cut's availability gate. */
    get pageBitmap(): Uint32Array {
        return this.m_pageBitmap;
    }

    clusterSphere(cluster: number): ArrayLike<number> {
        return this.f32("clusterSphere").subarray(cluster * 4, cluster * 4 + 4);
    }
    clusterLodBounds(cluster: number): ArrayLike<number> {
        return this.f32("clusterLodBounds").subarray(cluster * 4, cluster * 4 + 4);
    }
    clusterLodError(cluster: number): number {
        return this.f32("clusterLodError")[cluster];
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
