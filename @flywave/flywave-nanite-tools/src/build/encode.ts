/* Copyright (C) 2025 flywave.gl contributors */

import type { DagResult } from './dag';
import {
    POSITION_QUANTA,
    QUANT_HEADER_FLOATS,
    QUANT_HEADER_WIND_FLOATS,
    VERTEX_RECORD_BYTES,
    VERTEX_UV_BYTES,
    VERTEX_WIND_BYTES,
    encodeClusterVertices,
    pagePayloadBytes,
    quantHeaderOf
} from './quantize';
import type { ClusterQuantHeader } from './quantize';
import { DEFAULT_BUILD_OPTIONS } from './types';
import type { BuildStats, MaterialInfo, NaniteBuildOptions, NaniteTexture } from './types';

/**
 * 运行时资源编码 v3（结构 / 顶点负载分离 + 量化顶点页）：
 *
 * `.nanite.bin` —— 结构元数据（小，立即加载，GPU 管线构造即需）：
 *   clusterIndices   Uint8/Uint16 × I  每簇局部顶点槽位；位宽自适应（UE NaniteFormat
 *                                    IndexBits 同款语义）：顶点 ≤256 → 8 位，否则 16 位；
 *                                    运行时按 clusterRange.vertexCount 推断位宽
 *   clusterTriMat    Uint8  × T     每三角一个材质段索引
 *   clusterSphere    Float32 × 4N
 *   clusterLodBounds Float32 × 4N   叶簇 = 自身球；父簇 = 生成组的 LOD 球
 *   clusterLodError  Float32 × N
 *   clusterEdgeLen   Float32 × N
 *   clusterRange     Uint32 × 4N    [vertexOffset, vertexCount, indexOffset, indexCount]
 *   clusterMisc      Uint32 × 4N    [mipLevel, sectionIndex, generatingGroup(as uint32), group(as uint32)]
 *   clusterPage      Uint16 × N     簇所在顶点页（加载顺序 = 页号升序 = 粗→细）
 *   groupLodBounds   Float32 × 4G
 *   groupLodError    Float32 × G
 *   groupChildren / groupChildOff / groupParents / groupParentOff
 *   groupMaxPage     Uint16 × G     组 children 所在页的最大页号（可用性门控：
 *                                   < loadedPages 才允许下探，否则父簇顶替）
 *
 * `<name>.p{i}.bin` —— 顶点负载页（量化后按 256KB 预算装箱，顺序粗→细）：
 *   按簇依次：量化 header（10×f32）+ 每顶点 [位置 3×21bit(8B) | 法线八面体 2×15bit(4B) | UV 2×u16(4B)]
 *   解码目标 = clusterRange.vertexOffset 指定的全局属性数组槽位（簇顶点互不共享）。
 *
 * 页的加载顺序保证父簇（粗层）先于子簇（细层）可用——可用性门控不破坏
 * 组级全有全无的裂缝不变量（见 cut.ts）。
 *
 * json meta 携带计数、包围盒、根簇 id、材质表、sections 表、页表与量化统计。
 *
 * 坐标系：资源恒为引擎坐标系（Z-up，Z 为高度）——由构建期（parseGlb）转正，
 * 运行时与剔除直接使用世界坐标。
 * v2 资源（f32 单 bin）仍可被运行时加载：按"单页全量"处理，无量化无门控。
 */

export const NANITE_FORMAT = 'flywave-nanite';
/** 上一代格式（f32 单 bin）；运行时兼容读取 */
export const NANITE_FORMAT_VERSION_V2 = 2;
export const NANITE_FORMAT_VERSION = 3;

export interface NaniteResourceMeta {
    format: typeof NANITE_FORMAT;
    version: number;
    /** 资源坐标系的上方向，恒为 'z'（引擎坐标系） */
    upAxis: 'z';
    vertexCount: number;
    indexCount: number;
    clusters: number;
    groups: number;
    /** 根簇 id（cluster.group === -1）：割的起点 */
    rootClusters: number[];
    boundsMin: [number, number, number];
    boundsMax: [number, number, number];
    hasUVs: boolean;
    /** SpeedTree 风通道（页负载含 24B/顶点风记录；运行时解码为 8 f32/顶点） */
    hasWind: boolean;
    materials: MaterialInfo[];
    /** 资源贴图文件表（相对资源 json 同目录；下标对应 materials.baseColorTexture） */
    textures: Array<{ file: string; mime: string }>;
    stats: BuildStats;
    /** 结构 bin 的 section 表（顶点负载已移出，见 pages） */
    sections: Record<string, { offset: number; bytes: number; type: string }>;
    /** 顶点负载页表：页号 = 下标，加载顺序 = 数组顺序（粗→细） */
    pages: Array<{ file: string; bytes: number }>;
    /**
     * 全局格点步长（m）与原点：跨簇共享位置（≥2 簇引用同一顶点值，即锁边界传播的
     * 副本）用它量化，解码值跨簇逐位相等——裂缝验收的位置身份因此精确。
     * 21bit 无符号格点必须带原点平移（负坐标），越界在编码期抛错。
     */
    globalStep: number;
    globalOrigin: [number, number, number];
    /**
     * 全资源最大位置量化步长（m）——共享边界顶点跨簇量化后最大位移 ≤ 半步，
     * 裂缝验收的位置焊接容差应 ≥ 此值（见 crack.ts）。
     */
    quantStepMax: number;
    /** 顶点负载体积对比（f32 直存 vs 量化页），统计口径 = 全部簇 */
    payloadBytes: { raw: number; quantized: number };
}

export interface EncodedResource {
    meta: NaniteResourceMeta;
    /** 结构元数据 bin（顶点负载在 pages.data 里） */
    bin: Uint8Array;
    /** 待落盘的顶点负载页（下标 = 页号，file 相对资源 json 同目录） */
    pages: Array<{ file: string; bytes: Uint8Array }>;
    /** 待落盘的贴图字节（file 相对资源 json 同目录） */
    textures: NaniteTexture[];
}

interface SectionWriter {
    name: string;
    type: string;
    bytes: Uint8Array;
}

/** 把任意类型化视图按字节视图记账（length 必须是字节数，错记会全局错位） */
function sectionOf(name: string, type: string, view: ArrayBufferView): SectionWriter {
    return {
        name,
        type,
        bytes: new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
    };
}

/** 页装箱预算（量化后字节）；单簇超预算时独占一页 */
const PAGE_TARGET_BYTES = 262144;

export function encodeResource(
    dag: DagResult,
    materialsIn: MaterialInfo[],
    texturesIn: NaniteTexture[],
    options: NaniteBuildOptions = {}
): EncodedResource {
    const opts = { ...DEFAULT_BUILD_OPTIONS, ...options };
    const { clusters, groups } = dag;
    const N = clusters.length;
    const G = groups.length;
    const hasUVs = clusters.some(c => c.pool.uvs !== null);
    // 风通道全有全无（dag 已保证段间一致）；空簇表不视为风资产
    const hasWind = N > 0 && clusters.every(c => c.pool.wind !== null);

    // ---- 结构表（索引/元数据）----
    // 索引位宽自适应（UE NaniteFormat IndexBits 同款语义）：簇内顶点槽位 ≤256 →
    // 8 位，否则 16 位；运行时按 clusterRange.vertexCount（簇内槽位数）推断位宽
    //（自描述，无新增字段）。
    const totalIndices = clusters.reduce((s, c) => s + c.indices.length, 0);
    const clusterIndexBits = new Uint8Array(N); // 8 | 16
    const indexByteOffsets = new Uint32Array(N);
    let indexBytes = 0;
    {
        let byteCursor = 0;
        for (let ci = 0; ci < N; ci++) {
            // 簇内实际引用的槽位数（首现序去重）
            const seen = new Set<number>();
            for (let i = 0; i < clusters[ci].indices.length; i++) seen.add(clusters[ci].indices[i]);
            clusterIndexBits[ci] = seen.size <= 256 ? 8 : 16;
            indexByteOffsets[ci] = byteCursor;
            byteCursor += (clusters[ci].indices.length * clusterIndexBits[ci]) / 8;
        }
        indexBytes = byteCursor;
    }
    const indicesOut = new Uint8Array(indexBytes);
    const triMats = new Uint8Array(totalIndices / 3);
    const ranges = new Uint32Array(N * 4);
    const misc = new Uint32Array(N * 4);
    const spheres = new Float32Array(N * 4);
    const lodBounds = new Float32Array(N * 4);
    const lodErrors = new Float32Array(N);
    const edgeLengths = new Float32Array(N);

    // 顶点布局沿用 v2：按簇序（id 升序）拼接，clusterRange 记全局槽位
    const clusterVertexCounts = new Uint32Array(N);
    {
        let indexCursor = 0;
        let triCursor = 0;
        let vertexCursor = 0;
        for (let ci = 0; ci < N; ci++) {
            const c = clusters[ci];
            // 池顶点 id → 簇内槽位（首次出现序；页负载的顶点块必须用同一顺序）
            const slotOf = new Map<number, number>();
            for (let i = 0; i < c.indices.length; i++) {
                const v = c.indices[i];
                let slot = slotOf.get(v);
                if (slot === undefined) {
                    slot = slotOf.size;
                    slotOf.set(v, slot);
                }
                if (clusterIndexBits[ci] === 8) {
                    indicesOut[indexByteOffsets[ci] + i] = slot;
                } else {
                    const o = indexByteOffsets[ci] + i * 2;
                    indicesOut[o] = slot & 0xff;
                    indicesOut[o + 1] = (slot >> 8) & 0xff;
                }
            }
            clusterVertexCounts[ci] = slotOf.size;
            // triCursor 已是三角形计数（每簇 += numTriangles）——直接作 triMats 下标；
            // 不得再除以 3（会压缩写入位置，后簇覆盖前簇、尾部留零=叶子材质，全局错标）
            if (c.triMaterials) {
                for (let t = 0; t < c.numTriangles; t++) triMats[triCursor + t] = c.triMaterials[t];
            } else {
                for (let t = 0; t < c.numTriangles; t++) triMats[triCursor + t] = c.sectionIndex;
            }
            ranges[ci * 4] = vertexCursor;
            ranges[ci * 4 + 1] = slotOf.size;
            ranges[ci * 4 + 2] = indexByteOffsets[ci];
            ranges[ci * 4 + 3] = c.indices.length;
            vertexCursor += slotOf.size;
            indexCursor += c.indices.length;
            triCursor += c.numTriangles;

            spheres.set(c.sphere, ci * 4);
            lodBounds.set(c.lodBounds, ci * 4);
            lodErrors[ci] = c.lodError;
            edgeLengths[ci] = c.edgeLength;
            misc[ci * 4] = c.mipLevel;
            misc[ci * 4 + 1] = c.sectionIndex;
            misc[ci * 4 + 2] = c.generatingGroup < 0 ? 0xffffffff : c.generatingGroup;
            misc[ci * 4 + 3] = c.group < 0 ? 0xffffffff : c.group;
        }
    }

    // ---- 分页：粗→细（mipLevel 降序，同级 id 升序），量化字节预算装箱 ----
    const order: number[] = [];
    {
        const byLevelDesc = clusters
            .map((c, id) => ({ id, mip: c.mipLevel }))
            .sort((a, b) => b.mip - a.mip || a.id - b.id);
        for (const entry of byLevelDesc) order.push(entry.id);
    }
    const pageOf = new Uint16Array(N);
    const pageClusterLists: number[][] = [];
    {
        let pageId = 0;
        let budget = 0;
        for (const ci of order) {
            const bytes =
                (QUANT_HEADER_FLOATS + (hasWind ? QUANT_HEADER_WIND_FLOATS : 0)) * 4 +
                clusterVertexCounts[ci] *
                    (VERTEX_RECORD_BYTES +
                        (hasUVs ? VERTEX_UV_BYTES : 0) +
                        (hasWind ? VERTEX_WIND_BYTES : 0));
            if (budget > 0 && budget + bytes > PAGE_TARGET_BYTES) {
                pageId++;
                budget = 0;
            }
            pageOf[ci] = pageId;
            budget += bytes;
            const list = pageClusterLists[pageId] ?? (pageClusterLists[pageId] = []);
            list.push(ci);
        }
        if (pageClusterLists[pageId] === undefined) pageClusterLists[pageId] = [];
    }

    // ---- 全局格点：跨簇共享位置（≥2 簇引用同一顶点值）用它量化 ----
    // 同一位置在任何簇解码都逐位相等 → 跨簇身份精确（裂缝验收的前提）
    const boundsExtent = Math.max(
        boundsOf(clusters, false)[0] - boundsOf(clusters, true)[0],
        boundsOf(clusters, false)[1] - boundsOf(clusters, true)[1],
        boundsOf(clusters, false)[2] - boundsOf(clusters, true)[2]
    );
    const globalStep = boundsExtent > 0 ? boundsExtent / POSITION_QUANTA : 1;
    const boundsMinV = boundsOf(clusters, true);
    const globalOrigin: [number, number, number] = [boundsMinV[0], boundsMinV[1], boundsMinV[2]];
    const sharedRefs = new Map<string, Set<number>>();
    for (let ci = 0; ci < N; ci++) {
        const c = clusters[ci];
        const seen = new Map<number, number>(); // pool id → slot（首次出现序，与索引表一致）
        for (let i = 0; i < c.indices.length; i++) {
            const v = c.indices[i];
            if (!seen.has(v)) seen.set(v, seen.size);
        }
        for (const [v] of seen) {
            const key = `${c.pool.positions[v * 3]},${c.pool.positions[v * 3 + 1]},${c.pool.positions[v * 3 + 2]}`;
            const set = sharedRefs.get(key) ?? (sharedRefs.set(key, new Set()), sharedRefs.get(key)!);
            set.add(ci);
        }
    }
    const pageCount = pageClusterLists.length;

    // 组的 children 页号最大值（可用性门控）
    const groupMaxPage = new Uint16Array(G);
    for (let gi = 0; gi < G; gi++) {
        let maxPage = 0;
        for (const child of groups[gi].children) {
            if (pageOf[child] > maxPage) maxPage = pageOf[child];
        }
        groupMaxPage[gi] = maxPage;
    }

    // ---- 量化页负载 ----
    // 量化统计与边界（原始 f32 字节数 vs 量化页字节数）
    let rawPayloadBytes = 0;
    let quantPayloadBytes = 0;
    let quantStepMax = 0;
    const pages: Array<{ file: string; bytes: Uint8Array }> = [];
    {
        // 预先按簇序重放顶点（与 v2 相同的"池内顶点 → 簇内槽位"顺序）
        const namePrefix = opts.name ? `${opts.name}.` : '';
        for (let pi = 0; pi < pageCount; pi++) {
            const list = pageClusterLists[pi];
            const byteLen = pagePayloadBytes(
                list.map(ci => clusterVertexCounts[ci]),
                hasUVs,
                hasWind
            );
            const buffer = new ArrayBuffer(byteLen);
            const view = new DataView(buffer);
            let offset = 0;
            for (const ci of list) {
                const c = clusters[ci];
                // 簇内去重顶点（与 clusterRange 一致的顺序）
                const slotOf = new Map<number, number>();
                const ordered: number[] = [];
                for (let i = 0; i < c.indices.length; i++) {
                    const v = c.indices[i];
                    if (!slotOf.has(v)) {
                        slotOf.set(v, slotOf.size);
                        ordered.push(v);
                    }
                }
                const vertexCount = ordered.length;
                const px = new Float32Array(vertexCount * 3);
                const nx = new Float32Array(vertexCount * 3);
                const ux = hasUVs && c.pool.uvs ? new Float32Array(vertexCount * 2) : null;
                const wx = hasWind && c.pool.wind ? new Float32Array(vertexCount * 8) : null;
                const flags = new Uint8Array(vertexCount);
                let sharedCount = 0;
                for (let s = 0; s < vertexCount; s++) {
                    const v = ordered[s];
                    px[s * 3] = c.pool.positions[v * 3];
                    px[s * 3 + 1] = c.pool.positions[v * 3 + 1];
                    px[s * 3 + 2] = c.pool.positions[v * 3 + 2];
                    nx[s * 3] = c.pool.normals[v * 3];
                    nx[s * 3 + 1] = c.pool.normals[v * 3 + 1];
                    nx[s * 3 + 2] = c.pool.normals[v * 3 + 2];
                    if (ux && c.pool.uvs) {
                        ux[s * 2] = c.pool.uvs[v * 2];
                        ux[s * 2 + 1] = c.pool.uvs[v * 2 + 1];
                    }
                    if (wx && c.pool.wind) {
                        for (let k = 0; k < 8; k++) wx[s * 8 + k] = c.pool.wind[v * 8 + k];
                    }
                    const key = `${px[s * 3]},${px[s * 3 + 1]},${px[s * 3 + 2]}`;
                    flags[s] = (sharedRefs.get(key)?.size ?? 1) >= 2 ? 1 : 0;
                    if (flags[s]) sharedCount++;
                }
                const header2: ClusterQuantHeader = quantHeaderOf(px, ux, vertexCount, wx);
                offset += encodeClusterVertices(
                    view, offset, header2, px, nx, ux, vertexCount,
                    globalStep, flags, globalOrigin, `${ci}@p${pi}`, wx
                );
                if (header2.stepMax > quantStepMax) quantStepMax = header2.stepMax;
                rawPayloadBytes += vertexCount * 32 + (wx ? vertexCount * 32 : 0);
                void sharedCount;
            }
            quantPayloadBytes += byteLen;
            pages.push({ file: `${namePrefix}p${pi}.bin`, bytes: new Uint8Array(buffer) });
        }
    }

    // ---- 组表 ----
    const groupLodBounds = new Float32Array(G * 4);
    const groupLodError = new Float32Array(G);
    const childIds: number[] = [];
    const childOffsets = new Uint32Array(G + 1);
    const parentIds: number[] = [];
    const parentOffsets = new Uint32Array(G + 1);
    for (let gi = 0; gi < G; gi++) {
        const g = groups[gi];
        groupLodBounds.set(g.lodBounds, gi * 4);
        groupLodError[gi] = g.parentLodError;
        childOffsets[gi] = childIds.length;
        for (const id of g.children) childIds.push(id);
        parentOffsets[gi] = parentIds.length;
        for (const id of g.parents) parentIds.push(id);
    }
    childOffsets[G] = childIds.length;
    parentOffsets[G] = parentIds.length;

    // ---- 组装结构 .bin ----
    const writers: SectionWriter[] = [
        //（混合位宽原始字节；运行时按 clusterRange.vertexCount 推断 8/16 位）
        sectionOf('clusterIndices', 'Uint8Array', indicesOut),
        sectionOf('clusterTriMat', 'Uint8Array', triMats),
        sectionOf('clusterSphere', 'Float32Array', spheres),
        sectionOf('clusterLodBounds', 'Float32Array', lodBounds),
        sectionOf('clusterLodError', 'Float32Array', lodErrors),
        sectionOf('clusterEdgeLen', 'Float32Array', edgeLengths),
        sectionOf('clusterRange', 'Uint32Array', ranges),
        sectionOf('clusterMisc', 'Uint32Array', misc),
        sectionOf('clusterPage', 'Uint16Array', pageOf),
        sectionOf('groupLodBounds', 'Float32Array', groupLodBounds),
        sectionOf('groupLodError', 'Float32Array', groupLodError),
        sectionOf('groupChildren', 'Uint32Array', new Uint32Array(childIds)),
        sectionOf('groupChildOff', 'Uint32Array', childOffsets),
        sectionOf('groupParents', 'Uint32Array', new Uint32Array(parentIds)),
        sectionOf('groupParentOff', 'Uint32Array', parentOffsets),
        sectionOf('groupMaxPage', 'Uint16Array', groupMaxPage)
    ];

    const chunks: Uint8Array[] = [];
    let offset = 0;
    const sectionTable: NaniteResourceMeta['sections'] = {};
    for (const w of writers) {
        const pad = (4 - (offset % 4)) % 4;
        if (pad) {
            chunks.push(new Uint8Array(pad));
            offset += pad;
        }
        sectionTable[w.name] = { offset, bytes: w.bytes.length, type: w.type };
        chunks.push(w.bytes);
        offset += w.bytes.length;
    }
    const bin = new Uint8Array(offset);
    let cursor = 0;
    for (const chunk of chunks) {
        bin.set(chunk, cursor);
        cursor += chunk.length;
    }

    // 根簇 = 根组的 children（UE FClusterGroup::bRoot；根簇 GroupIndex 指向根组，
    // 不能再按 group < 0 判根，否则 ConstrainClusters 拆根簇时会失去归属）。
    const rootGroup = groups.find(g => g.bRoot);
    if (!rootGroup) {
        throw new Error('DAG output has no root group (nanite-dag 输出与 encode 版本不匹配)');
    }
    const rootClusters: number[] = [...rootGroup.children];

    const stats = dag.stats;
    stats.binaryBytes = bin.byteLength;

    // 贴图落盘文件名（相对资源 json 同目录）；带资源名前缀，同目录多资源不互相覆盖
    const namePrefix = opts.name ? `${opts.name}.` : '';
    const textures: NaniteTexture[] = texturesIn.map((t, i) => {
        const ext = t.mime === 'image/jpeg' ? 'jpg' : t.mime === 'image/webp' ? 'webp' : 'png';
        return { ...t, file: `${namePrefix}tex${i}.${ext}` };
    });

    const meta: NaniteResourceMeta = {
        format: NANITE_FORMAT,
        version: NANITE_FORMAT_VERSION,
        upAxis: 'z',
        vertexCount: clusterVertexCounts.reduce((s, n) => s + n, 0),
        indexCount: totalIndices,
        clusters: N,
        groups: G,
        rootClusters,
        boundsMin: boundsOf(clusters, true),
        boundsMax: boundsOf(clusters, false),
        hasUVs,
        hasWind,
        materials: materialsIn,
        textures: textures.map(t => ({ file: t.file, mime: t.mime })),
        stats,
        sections: sectionTable,
        pages: pages.map(p => ({ file: p.file, bytes: p.bytes.length })),
        globalStep,
        globalOrigin,
        quantStepMax,
        payloadBytes: { raw: rawPayloadBytes, quantized: quantPayloadBytes }
    };
    void opts;
    return { meta, bin, pages, textures };
}

function boundsOf(clusters: DagResult['clusters'], min: boolean): [number, number, number] {
    const acc = min
        ? [Infinity, Infinity, Infinity]
        : [-Infinity, -Infinity, -Infinity];
    for (const c of clusters) {
        const src = min ? c.boundsMin : c.boundsMax;
        for (let a = 0; a < 3; a++) {
            if (min ? src[a] < acc[a] : src[a] > acc[a]) acc[a] = src[a];
        }
    }
    return [acc[0], acc[1], acc[2]];
}
