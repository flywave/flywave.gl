/* Copyright (C) 2025 flywave.gl contributors */

/**
 * 簇（cluster）数据形状（对齐 UE FCluster 的磁盘无关面）。
 *
 * 几何算法已全部下沉 C++（native/nanite_build.*，UE NaniteBuilder 原文移植），
 * 本文件只保留 encode.ts 消费的类型与构造器。
 */

export interface VertexPool {
    positions: Float32Array;
    normals: Float32Array;
    /** 无 UV 时为 null */
    uvs: Float32Array | null;
    /**
     * SpeedTree 风通道（每顶点 8 f32：枝权重/枝方向打包/锚点 xyz/叶缩放/生长向打包/涟漪向打包，
     * 布局见 dag.ts MeshSectionData.wind）。null = 资产无风通道。
     */
    wind: Float32Array | null;
    vertexCount: number;
    /**
     * 池内顶点的位置身份序号。位置身份全坐标化（UE 同款：焊接/锁/共享判定
     * 都按坐标；跨池身份由坐标相等保证），此处为池内局部序号。
     */
    positionIds: Int32Array;
}

export interface Cluster {
    pool: VertexPool;
    /** 池内索引，3 × 三角数 */
    indices: Uint32Array;
    numTriangles: number;
    /** 叶簇来源段（父簇取生成组首子簇的段） */
    sectionIndex: number;

    // ---- 自身几何包围（世界=资源局部坐标） ----
    boundsMin: Float64Array; // 3
    boundsMax: Float64Array; // 3
    sphere: Float64Array; // [cx,cy,cz,r]
    /** 组一致性 LOD 球（父簇共享组值；叶簇 = 自身球） */
    lodBounds: Float64Array; // [cx,cy,cz,r]
    lodError: number;
    /** 最大边长（叶簇为负值标记，UE 约定） */
    edgeLength: number;
    surfaceArea: number;

    mipLevel: number;
    /** 生成组（叶 = -1） */
    generatingGroup: number;
    /** 消费组（根 = -1） */
    group: number;
    /** 每三角形材质段 id（跨材质父簇；单材质叶为 null → sectionIndex） */
    triMaterials: Uint16Array | null;
}

/** 空簇骨架（CLI 输出组装用） */
export function createCluster(): Cluster {
    return {
        pool: {
            positions: new Float32Array(0),
            normals: new Float32Array(0),
            uvs: null,
            vertexCount: 0,
            positionIds: new Int32Array(0)
        },
        indices: new Uint32Array(0),
        numTriangles: 0,
        sectionIndex: 0,
        boundsMin: new Float64Array(3),
        boundsMax: new Float64Array(3),
        sphere: new Float64Array(4),
        lodBounds: new Float64Array(4),
        lodError: 0,
        edgeLength: 0,
        surfaceArea: 0,
        mipLevel: 0,
        generatingGroup: -1,
        group: -1,
        triMaterials: null
    };
}
