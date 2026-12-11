/* Copyright (C) 2025 flywave.gl contributors */

import { NANITE_CONTAINER_VERSION } from '../build/container';
import { NANITE_FORMAT, NANITE_FORMAT_VERSION, NANITE_FORMAT_VERSION_V2 } from '../build/encode';
import type { NaniteResourceMeta } from '../build/encode';
import { decodeClusterVertices } from '../build/quantize';

/**
 * 运行时资源：结构元数据（立即加载）+ 顶点负载页（流式解码）的类型化视图。
 *
 * v3：`.nanite.bin` 只含结构（索引/材质表/元数据），顶点负载在 `.p{i}.bin` 页里
 * （量化）。构造时预分配全量属性数组，`decodePage` 逐页解码写入；`loadedPages`
 * 驱动割的可用性门控（粗层页先加载，父簇先于子簇可用）。
 * v2：f32 单 bin，构造即可用全部负载（单页全量），门控恒通过——行为与旧版一致。
 *
 * CPU 选割与 CLI（crack 测试）共用。
 */

/** 顶点属性的一段连续区间（供 attribute 局部上传） */
export interface VertexRange {
    start: number;
    count: number;
}

export class NaniteResource {
    readonly meta: NaniteResourceMeta;
    /** 资源是否为 v3 分页/量化格式（v2 = 单页全量） */
    readonly isPaged: boolean;
    private m_views: Record<string, ArrayBufferView>;
    private m_positions: Float32Array;
    private m_normals: Float32Array;
    private m_uvs: Float32Array | null;
    /**
     * SpeedTree 风通道镜像（8 f32/顶点）。即便验收不需要风值，也必须传非 null
     * 给解码器：页内每顶点多 24B 风记录，缺这个参数会让后续簇的解码偏移错位
     * （crack 报"悬空边"的典型症状）。
     */
    private m_wind: Float32Array | null;
    private m_loadedPages: number;

    constructor(meta: NaniteResourceMeta, bin: Uint8Array) {
        if (meta.format !== NANITE_FORMAT) {
            throw new Error(`资源格式不符：${meta.format}（期望 ${NANITE_FORMAT}）`);
        }
        if (
            meta.version !== NANITE_FORMAT_VERSION &&
            meta.version !== NANITE_FORMAT_VERSION_V2 &&
            meta.version !== NANITE_CONTAINER_VERSION
        ) {
            throw new Error(
                `资源版本不符：v${meta.version}（期望 v${NANITE_FORMAT_VERSION}/v${NANITE_CONTAINER_VERSION} 或 v${NANITE_FORMAT_VERSION_V2}，请用 flywave-nanite build 重新构建）`
            );
        }
        this.meta = meta;
        this.isPaged = meta.version >= NANITE_FORMAT_VERSION;
        this.m_views = {};
        for (const [name, s] of Object.entries(meta.sections)) {
            const start = bin.byteOffset + s.offset;
            switch (s.type) {
                case 'Float32Array':
                    this.m_views[name] = new Float32Array(bin.buffer, start, s.bytes / 4);
                    break;
                case 'Uint32Array':
                    this.m_views[name] = new Uint32Array(bin.buffer, start, s.bytes / 4);
                    break;
                case 'Int32Array':
                    this.m_views[name] = new Int32Array(bin.buffer, start, s.bytes / 4);
                    break;
                case 'Uint16Array':
                    this.m_views[name] = new Uint16Array(bin.buffer, start, s.bytes / 2);
                    break;
                case 'Uint8Array':
                    this.m_views[name] = new Uint8Array(bin.buffer, start, s.bytes);
                    break;
                default:
                    throw new Error(`未知 section 类型 ${s.type}`);
            }
        }

        if (this.isPaged) {
            // 预分配全量属性数组，页解码按 clusterRange.vertexOffset 填充
            this.m_positions = new Float32Array(meta.vertexCount * 3);
            this.m_normals = new Float32Array(meta.vertexCount * 3);
            this.m_uvs = meta.hasUVs ? new Float32Array(meta.vertexCount * 2) : null;
            this.m_wind = meta.hasWind ? new Float32Array(meta.vertexCount * 8) : null;
            this.m_loadedPages = 0;
        } else {
            // v2：顶点负载就在结构 bin 里，复制为可变数组（页解码同款所有权）
            this.m_positions = this.f32('clusterVertices').slice();
            this.m_normals = this.f32('clusterNormals').slice();
            this.m_uvs = meta.hasUVs ? this.f32('clusterUvs').slice() : null;
            this.m_wind = null;
            this.m_loadedPages = 1;
        }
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

    /** 已加载页数（页按序加载；割的可用性门控用它比较页号） */
    get loadedPages(): number {
        return this.m_loadedPages;
    }
    get totalPages(): number {
        return this.isPaged ? this.meta.pages.length : 1;
    }
    get isComplete(): boolean {
        return this.m_loadedPages >= this.totalPages;
    }

    clusterPageOf(c: number): number {
        return this.isPaged ? this.u16('clusterPage')[c] : 0;
    }
    /** 组 children 所在页的最大页号；< loadedPages 才允许下探 */
    groupMaxPage(g: number): number {
        return this.isPaged ? this.u16('groupMaxPage')[g] : 0;
    }

    /**
     * 解码一页顶点负载进预分配属性数组。页必须按序解码（粗→细）。
     * 返回本页写入的全局顶点区间（供 attribute 局部上传；页跨层时可能多段）。
     */
    decodePage(pageIndex: number, bytes: Uint8Array): VertexRange[] {
        if (!this.isPaged) throw new Error('v2 资源无分页负载');
        if (pageIndex !== this.m_loadedPages) {
            throw new Error(`页必须按序解码：期望 ${this.m_loadedPages}，收到 ${pageIndex}`);
        }
        const N = this.clusterCount;
        // 重放编码顺序：本页簇按 mipLevel 降序、id 升序
        const list: number[] = [];
        for (let c = 0; c < N; c++) {
            if (this.clusterPageOf(c) === pageIndex) list.push(c);
        }
        list.sort((a, b) => {
            const ma = this.clusterMisc(a)[0];
            const mb = this.clusterMisc(b)[0];
            return mb - ma || a - b;
        });

        // 本页可能跨层 → 全局顶点区间多段；合并相邻段供 attribute 局部上传
        const ranges: VertexRange[] = [];
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let offset = 0;
        for (const c of list) {
            const r = this.clusterRange(c);
            const vertexCount = r[1];
            offset = decodeClusterVertices(
                view,
                offset,
                vertexCount,
                this.meta.hasUVs,
                this.m_positions,
                this.m_normals,
                this.m_uvs,
                r[0],
                r[0],
                this.meta.globalStep,
                this.meta.globalOrigin,
                this.m_wind
            );
            const last = ranges[ranges.length - 1];
            if (last && last.start + last.count === r[0]) {
                last.count += vertexCount;
            } else {
                ranges.push({ start: r[0], count: vertexCount });
            }
        }
        this.m_loadedPages = pageIndex + 1;
        return ranges;
    }

    clusterSphere(c: number): ArrayLike<number> {
        return this.f32('clusterSphere').subarray(c * 4, c * 4 + 4);
    }
    clusterLodBounds(c: number): ArrayLike<number> {
        return this.f32('clusterLodBounds').subarray(c * 4, c * 4 + 4);
    }
    clusterLodError(c: number): number {
        return this.f32('clusterLodError')[c];
    }
    /** [vertexOffset, vertexCount, indexOffset, indexCount] */
    clusterRange(c: number): ArrayLike<number> {
        return this.u32('clusterRange').subarray(c * 4, c * 4 + 4);
    }
    /** [mipLevel, sectionIndex, generatingGroup, consumerGroup]（-1 = 0xffffffff） */
    clusterMisc(c: number): ArrayLike<number> {
        return this.u32('clusterMisc').subarray(c * 4, c * 4 + 4);
    }
    clusterGeneratingGroup(c: number): number {
        const g = this.u32('clusterMisc')[c * 4 + 2];
        return g === 0xffffffff ? -1 : g;
    }
    clusterConsumerGroup(c: number): number {
        const g = this.u32('clusterMisc')[c * 4 + 3];
        return g === 0xffffffff ? -1 : g;
    }
    /** 簇的三角形数 */
    clusterTriangles(c: number): number {
        return this.clusterRange(c)[3] / 3;
    }

    /** 簇 c 的三角形材质表（每三角一个段索引，长度 = 三角数） */
    clusterTriMaterials(c: number): Uint8Array {
        const r = this.clusterRange(c);
        return this.u8('clusterTriMat').subarray(r[2] / 3, r[2] / 3 + r[3] / 3);
    }

    /** 顶点属性数组（分页资源：只有已解码区间的数据有效） */
    positions(): Float32Array {
        return this.m_positions;
    }
    normals(): Float32Array {
        return this.m_normals;
    }
    uvs(): Float32Array | null {
        return this.meta.hasUVs ? this.m_uvs : null;
    }
    /** 簇 c 的局部槽位索引表 */
    /** 簇局部槽位索引表；位宽自适应（顶点 ≤256 → u8，否则 u16 LE） */
    clusterIndices(c: number): Uint8Array | Uint16Array {
        const r = this.clusterRange(c);
        const src = this.u8('clusterIndices');
        if (r[1] <= 256) {
            return src.subarray(r[2], r[2] + r[3]);
        }
        const count = r[3];
        const out = new Uint16Array(count);
        const base = r[2];
        for (let i = 0; i < count; i++) out[i] = src[base + i * 2] | (src[base + i * 2 + 1] << 8);
        return out;
    }
    /** 簇 c 的三角形顶点坐标（资源局部），3×三角形数 xyz */
    clusterTrianglesPositions(c: number): Float32Array {
        const r = this.clusterRange(c);
        const src = this.positions();
        const out = new Float32Array(r[3] * 3);
        for (let i = 0; i < r[3]; i++) {
            const idxBase = r[2];
            const idxBits = r[1] <= 256 ? 1 : 2;
            const v = r[0] + (idxBits === 1
                ? this.u8('clusterIndices')[idxBase + i]
                : this.u8('clusterIndices')[idxBase + i * 2] | (this.u8('clusterIndices')[idxBase + i * 2 + 1] << 8));
            out[i * 3] = src[v * 3];
            out[i * 3 + 1] = src[v * 3 + 1];
            out[i * 3 + 2] = src[v * 3 + 2];
        }
        return out;
    }

    groupChildren(g: number): ArrayLike<number> {
        const off = this.u32('groupChildOff');
        return this.u32('groupChildren').subarray(off[g], off[g + 1]);
    }
    groupParents(g: number): ArrayLike<number> {
        const off = this.u32('groupParentOff');
        return this.u32('groupParents').subarray(off[g], off[g + 1]);
    }
    /** 组 LOD 包围球 [cx, cy, cz, r]：组内全部父簇共享（父簇的 clusterLodBounds 即此值） */
    groupLodBounds(g: number): ArrayLike<number> {
        return this.f32('groupLodBounds').subarray(g * 4, g * 4 + 4);
    }
    groupLodError(g: number): number {
        return this.f32('groupLodError')[g];
    }

    get rootClusters(): number[] {
        return this.meta.rootClusters;
    }
}
