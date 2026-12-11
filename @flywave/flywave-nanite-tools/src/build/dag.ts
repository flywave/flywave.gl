/* Copyright (C) 2025 flywave.gl contributors */

import type { Cluster, VertexPool } from './cluster';
import type { DagGroup } from './dag-types';
import { resolveNativeBinary, runNativeProcess } from './native-runner';

/**
 * DAG 构建（编排层）：
 *
 * 几何算法全部在 C++（native/bin/nanite-dag，UE NaniteBuilder 原文移植：
 * 叶簇 GraphPartitioner 切分 + 层循环 ReduceGroup [按位置焊接合并 / 外边位置
 * 锁 / FMeshSimplifier 简化 / SplitCluster 重分簇] + METIS）。本文件只做：
 *   段数据 → CLI 二进制 → 全量簇/组 → DagResult 兼容结构（供 encode.ts）。
 *
 * Cluster 位置身份按**坐标**（UE 同款；encode 共享判定、crack 锚映射、CLI 内部
 * 焊接全部坐标化，见 native/nanite_build.h 头注释）。
 */

export type { DagGroup } from './dag-types';

export interface DagResult {
    /** 全部簇：先叶后父，父按层递增 */
    clusters: Cluster[];
    /** 组列表（构建序） */
    groups: DagGroup[];
    /** 统计 */
    stats: BuildStatsShape;
}

export interface BuildStatsShape {
    inputTriangles: number;
    inputVertices: number;
    levels: Array<{
        mipLevel: number;
        clusters: number;
        triangles: number;
        groups: number;
        trimmedGroups: number;
    }>;
    clusters: number;
    groups: number;
    depth: number;
    binaryBytes: number;
    timingsMs: Record<string, number>;
}

export interface MeshSectionData {
    positions: Float32Array;
    normals: Float32Array;
    uvs: Float32Array | null;
    indices: Uint32Array;
    /** 每三角形材质 id（段内） */
    materialIds: Uint16Array;
    /**
     * SpeedTree 风通道（每顶点 8 f32，SpeedTreeImportFactory.cpp:2728-2776 约定）：
     * [0]=枝权重 UV2.x、[1]=枝方向打包 UV2.y（UnpackNormalFromFloat 还原）、
     * [2..4]=锚点 xyz（叶几何的枝基点，UV4.y/UV5.xy；LeafRippleTrigOffset 由锚点导出）、
     * [5]=叶缩放 UV6.x、[6]=生长向打包 UV6.y、[7]=涟漪向打包 UV7.x（叶组号/leaf2 不入块——单叶组）。
     * null = 无风通道；有无必须在段间一致（dag/encode 按 hasWind 统一处理）。
     */
    wind?: Float32Array | null;
}

export interface BuildDagOptions {
    lerpUVs?: boolean;
    maxEdgeLengthFactor?: number;
}

/* ---------- CLI 输入序列化（协议见 native/nanite_dag_cli.cpp 头注释） ---------- */
/** 风通道全有全无（段间必须一致；与 serializeSections 的协议旗标、encode 的 hasWind 同源） */
function sectionsHaveWind(sections: MeshSectionData[]): boolean {
    return sections.every(
        sec => sec.wind != null && sec.wind.length === (sec.positions.length / 3) * 8
    );
}

function serializeSections(
    sections: MeshSectionData[],
    bLerpUVs: boolean,
    maxEdgeLengthFactor: number,
    hasWindAll: boolean
): Buffer {
    const parts: Buffer[] = [];
    const pushU32 = (v: number): void => {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(v);
        parts.push(b);
    };
    const pushF32 = (v: number): void => {
        const b = Buffer.alloc(4);
        b.writeFloatLE(v);
        parts.push(b);
    };
    pushU32(sections.length);
    pushU32(hasWindAll ? 1 : 0);
    for (const sec of sections) {
        const numVerts = sec.positions.length / 3;
        pushU32(numVerts);
        parts.push(Buffer.from(sec.positions.buffer, sec.positions.byteOffset, sec.positions.byteLength));
        parts.push(Buffer.from(sec.normals.buffer, sec.normals.byteOffset, sec.normals.byteLength));
        if (sec.uvs) {
            parts.push(Buffer.from(sec.uvs.buffer, sec.uvs.byteOffset, sec.uvs.byteLength));
        } else {
            parts.push(Buffer.alloc(numVerts * 8)); // 无 UV 源：填零
        }
        // 风通道块（hasWindAll 才有；C++ 侧按同一旗标解析）
        if (hasWindAll) {
            parts.push(Buffer.from(sec.wind!.buffer, sec.wind!.byteOffset, sec.wind!.byteLength));
        }
        pushU32(sec.indices.length);
        parts.push(Buffer.from(sec.indices.buffer, sec.indices.byteOffset, sec.indices.byteLength));
        const mats = Buffer.alloc(sec.materialIds.length * 4);
        for (let i = 0; i < sec.materialIds.length; i++) mats.writeInt32LE(sec.materialIds[i], i * 4);
        parts.push(mats);
    }
    pushU32(bLerpUVs ? 1 : 0);
    pushF32(maxEdgeLengthFactor);
    return Buffer.concat(parts);
}

/* ---------- CLI 输出解析 ---------- */
interface DagCliCluster {
    verts: Float32Array;
    indices: Uint32Array;
    materials: Int32Array;
    mipLevel: number;
    generatingGroup: number;
    group: number;
    sectionIndex: number;
    guid: number;
    boundsMin: [number, number, number];
    boundsMax: [number, number, number];
    sphere: [number, number, number, number];
    lodBounds: [number, number, number, number];
    lodError: number;
    edgeLength: number;
    surfaceArea: number;
}

interface DagCliGroup {
    children: number[];
    parents: number[];
    lodBounds: [number, number, number, number];
    parentLodError: number;
    mipLevel: number;
    /** UE FClusterGroup::bRoot：DAG 起点组（Children = 根簇）。 */
    bRoot: boolean;
}

function parseDagCliOutput(out: Buffer): {
    clusters: DagCliCluster[];
    groups: DagCliGroup[];
    totalBounds: number[];
    surfaceArea: number;
} {
    let off = 0;
    const u32 = (): number => {
        const v = out.readUInt32LE(off);
        off += 4;
        return v;
    };
    const i32 = (): number => {
        const v = out.readInt32LE(off);
        off += 4;
        return v;
    };
    const f32 = (): number => {
        const v = out.readFloatLE(off);
        off += 4;
        return v;
    };
    const u64 = (): number => {
        const v = Number(out.readBigUInt64LE(off));
        off += 8;
        return v;
    };

    const clusters: DagCliCluster[] = [];
    const numClusters = u32();
    for (let ci = 0; ci < numClusters; ci++) {
        const numVerts = u32();
        const verts = new Float32Array(numVerts * 16);
        for (let i = 0; i < verts.length; i++) verts[i] = f32();
        const numIndexes = u32();
        const indices = new Uint32Array(numIndexes);
        for (let i = 0; i < numIndexes; i++) indices[i] = u32();
        const materials = new Int32Array(numIndexes / 3);
        for (let i = 0; i < materials.length; i++) materials[i] = i32();
        const mipLevel = i32();
        const generatingGroupRaw = u32();
        const groupRaw = u32();
        const sectionIndex = u32();
        const guid = u64();
        const boundsMin: [number, number, number] = [f32(), f32(), f32()];
        const boundsMax: [number, number, number] = [f32(), f32(), f32()];
        const sphere: [number, number, number, number] = [f32(), f32(), f32(), f32()];
        const lodBounds: [number, number, number, number] = [f32(), f32(), f32(), f32()];
        const lodError = f32();
        const edgeLength = f32();
        const surfaceArea = f32();
        clusters.push({
            verts,
            indices,
            materials,
            mipLevel,
            generatingGroup: generatingGroupRaw === 0xffffffff ? -1 : generatingGroupRaw,
            group: groupRaw === 0xffffffff ? -1 : groupRaw,
            sectionIndex,
            guid,
            boundsMin,
            boundsMax,
            sphere,
            lodBounds,
            lodError,
            edgeLength,
            surfaceArea
        });
    }

    const groups: DagCliGroup[] = [];
    const numGroups = u32();
    for (let gi = 0; gi < numGroups; gi++) {
        const numChildren = u32();
        const children: number[] = [];
        for (let i = 0; i < numChildren; i++) children.push(u32());
        const numParents = u32();
        const parents: number[] = [];
        for (let i = 0; i < numParents; i++) parents.push(u32());
        const lodBounds: [number, number, number, number] = [f32(), f32(), f32(), f32()];
        const parentLodError = f32();
        const mipLevel = u32();
        const bRoot = u32() !== 0;
        groups.push({ children, parents, lodBounds, parentLodError, mipLevel, bRoot });
    }

    const totalBounds = [f32(), f32(), f32(), f32(), f32(), f32()];
    const surfaceArea = f32();

    if (off !== out.length) {
        throw new Error(`nanite-dag output trailing bytes: read ${off} / ${out.length}`);
    }
    return { clusters, groups, totalBounds, surfaceArea };
}

/* ---------- 组装 TS Cluster（对齐 encode.ts 消费面） ---------- */
function materializeClusters(cliClusters: DagCliCluster[], hasWind: boolean): Cluster[] {
    return cliClusters.map(c => {
        const vertexCount = c.verts.length / 16;
        const pool: VertexPool = {
            positions: new Float32Array(vertexCount * 3),
            normals: new Float32Array(vertexCount * 3),
            uvs: new Float32Array(vertexCount * 2),
            // 无风资产不分配：C++ DAG 输出恒带 8 个风槽（零），照抄会让 encode 的
            // `clusters.every(pool.wind !== null)` 把所有资产误标 hasWind（24B/顶点零数据 +
            // 运行时风图编译）。有无以输入段为准（同 serializeSections 的协议旗标）。
            wind: hasWind ? new Float32Array(vertexCount * 8) : null,
            vertexCount,
            // 位置身份全坐标化（UE 同款）：池内局部序号，不跨池使用
            positionIds: (() => {
                const ids = new Int32Array(vertexCount);
                for (let v = 0; v < vertexCount; v++) ids[v] = v;
                return ids;
            })()
        };
        for (let v = 0; v < vertexCount; v++) {
            pool.positions[v * 3] = c.verts[v * 16];
            pool.positions[v * 3 + 1] = c.verts[v * 16 + 1];
            pool.positions[v * 3 + 2] = c.verts[v * 16 + 2];
            pool.normals[v * 3] = c.verts[v * 16 + 3];
            pool.normals[v * 3 + 1] = c.verts[v * 16 + 4];
            pool.normals[v * 3 + 2] = c.verts[v * 16 + 5];
            pool.uvs[v * 2] = c.verts[v * 16 + 6];
            pool.uvs[v * 2 + 1] = c.verts[v * 16 + 7];
            // 风通道：块内偏移 [8..16) 原样穿透（C++ 已逐位对账）
            if (pool.wind) {
                for (let k = 0; k < 8; k++) pool.wind[v * 8 + k] = c.verts[v * 16 + 8 + k];
            }
        }

        const triMaterials = new Uint16Array(c.materials.length);
        for (let t = 0; t < c.materials.length; t++) triMaterials[t] = c.materials[t] & 0xffff;

        const cluster: Cluster = {
            pool,
            indices: c.indices,
            numTriangles: c.indices.length / 3,
            sectionIndex: c.sectionIndex,
            boundsMin: new Float64Array(c.boundsMin),
            boundsMax: new Float64Array(c.boundsMax),
            sphere: new Float64Array(c.sphere),
            lodBounds: new Float64Array(c.lodBounds),
            lodError: c.lodError,
            edgeLength: c.edgeLength,
            surfaceArea: c.surfaceArea,
            mipLevel: c.mipLevel,
            generatingGroup: c.generatingGroup,
            group: c.group,
            triMaterials
        };
        return cluster;
    });
}

/* ---------- 编排入口 ---------- */
export async function buildDag(
    input: { sections: MeshSectionData[] },
    options: BuildDagOptions = {}
): Promise<DagResult> {
    const t0 = performance.now();
    const bin = resolveNativeBinary('nanite-dag');
    const bLerpUVs = options.lerpUVs ?? true;
    const maxEdgeLengthFactor = options.maxEdgeLengthFactor ?? 0.0;
    const hasWind = sectionsHaveWind(input.sections);
    const inputBuf = serializeSections(input.sections, bLerpUVs, maxEdgeLengthFactor, hasWind);

    const outBuf = runNativeProcess(bin, inputBuf);
    const parsed = parseDagCliOutput(outBuf);
    const clusters = materializeClusters(parsed.clusters, hasWind);

    const groups: DagGroup[] = parsed.groups.map(g => ({
        lodBounds: new Float64Array(g.lodBounds),
        parentLodError: g.parentLodError,
        mipLevel: g.mipLevel,
        children: g.children,
        parents: g.parents,
        bRoot: g.bRoot
    }));

    // 统计（组数按层 = 该层父簇的 generatingGroup 去重）
    const byLevel = new Map<number, { clusters: number; triangles: number; groups: Set<number> }>();
    for (const c of clusters) {
        const lv = byLevel.get(c.mipLevel) ?? { clusters: 0, triangles: 0, groups: new Set<number>() };
        lv.clusters++;
        lv.triangles += c.numTriangles;
        if (c.generatingGroup >= 0) lv.groups.add(c.generatingGroup);
        byLevel.set(c.mipLevel, lv);
    }
    const inputTriangles = input.sections.reduce((sum, sec) => sum + sec.indices.length / 3, 0);
    const inputVertices = input.sections.reduce((sum, sec) => sum + sec.positions.length / 3, 0);
    const levels = [...byLevel.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([mipLevel, v]) => ({
            mipLevel,
            clusters: v.clusters,
            triangles: v.triangles,
            groups: v.groups.size,
            trimmedGroups: 0
        }));

    const stats: BuildStatsShape = {
        inputTriangles,
        inputVertices,
        levels,
        clusters: clusters.length,
        groups: groups.length,
        depth: byLevel.size - 1,
        binaryBytes: 0,
        timingsMs: { total: performance.now() - t0 }
    };

    return { clusters, groups, stats };
}
