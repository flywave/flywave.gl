/* Copyright (C) 2025 flywave.gl contributors */

/**
 * 可见簇记录（UE FVisibleCluster）的位布局与 CPU 参考实现。
 *
 * UE 5.8.4 出处：
 *   - 结构体：Engine/Shaders/Private/Nanite/NaniteDataDecode.ush:44-56
 *       struct FVisibleCluster { uint Flags; uint ViewId; uint InstanceId; uint PageIndex;
 *                                uint ClusterIndex; uint AssemblyTransformIndex;
 *                                uint DepthBucket; uint2 vPage; uint2 vPageEnd; };
 *   - 打包/解包：NaniteDataDecode.ush:369-425（PackVisibleCluster / UnpackVisibleCluster）
 *   - 位写入/读出：Engine/Shaders/Private/BitPacking.ush:267-296（ReadBits / WriteBits）
 *   - 标志位与位宽：Engine/Shaders/Shared/NaniteDefinitions.h:76-83, 185-190
 *   - 记录大小：NaniteCulling.ush:25-32（非 Assembly / 非 Voxel：NANITE_CANDIDATE_CLUSTER_SIZE_DWORDS = 2）
 *
 * 本文件是纯 TS（不依赖 three），用途：
 *   1. CPU 参考割（测试/对账）产出与 GPU 内核同布局的记录；
 *   2. 单元测试的基准：GPU 内核里的 TSL 展开式必须与这里按 UE WriteBits 逐位写入的
 *      通用实现完全一致（见 mapview/test/NaniteVisibleClusterTest.ts）。
 *      两个实现并存是刻意的——通用实现照抄 UE，展开式是 GPU 内核实际使用的形式，
 *      测试锁定二者相等。
 */

/**
 * NANITE_NUM_CULLING_FLAG_BITS（NaniteDefinitions.h:185）。
 */
export const NANITE_NUM_CULLING_FLAG_BITS = 5;

/**
 * 剔除标志（NaniteDefinitions.h:186-190）。
 */
export const NANITE_CULLING_FLAG = {
    /** 簇需要做 LOD 判定（候选簇恒带，NaniteClusterCulling.usf:627） */
    TEST_LOD: 1 << 0,
    /** 簇走硬件光栅（SmallEnoughToDraw 置位，NaniteClusterCulling.usf:308） */
    USE_HW: 1 << 1,
    CACHE_AS_STATIC: 1 << 2,
    ENABLE_WPO: 1 << 3,
    /** 像素可编程光栅在该距离上被关闭，退回常规光栅（ProgrammableRasterDistanceInternal） */
    FALLBACK_RASTER: 1 << 4
} as const;

/** NANITE_MAX_VIEWS_PER_CULL_RASTERIZE_PASS_BITS（NaniteDefinitions.h:76） */
export const NANITE_MAX_VIEWS_PER_CULL_RASTERIZE_PASS_BITS = 12;
/** NANITE_MAX_INSTANCES_BITS（NaniteDefinitions.h:82） */
export const NANITE_MAX_INSTANCES_BITS = 24;
/**
 * NANITE_POOL_CLUSTER_REF_BITS = 32 − NANITE_CLUSTER_MIN_EXPECTED_GPU_SIZE_BITS(9)
 * （NaniteDefinitions.h:46, 72）= 23。UE 里是页池内的簇引用（PackPoolClusterRef）；
 * 本仓资产格式没有页池簇引用，簇在资源内全局编号，这 23 位直接存簇号。
 */
export const NANITE_POOL_CLUSTER_REF_BITS = 23;

/** 非扩展可见簇记录的 dword 数（NaniteCulling.ush:27-29, NaniteDataDecode.ush:26-29） */
export const VISIBLE_CLUSTER_DWORDS = 2;

/** 可见簇缓冲里软件/硬件计数器的槽位（UE VisibleClustersArgsSWHW 的下标语义） */
export const VISIBLE_CLUSTER_COUNTER = {
    /** 软件光栅簇计数：VisibleClustersArgsSWHW[0]（NaniteClusterCulling.usf:708） */
    SW: 0,
    /** 顶点着色器硬件路径的计数器：GetHWClusterCounterIndex 非 mesh/primitive shader = 5
     *  （NaniteDataDecode.ush:41-53） */
    HW: 5,
    /** 计数器总数（UE 缓冲按 NANITE_RASTERIZER_ARG_COUNT = 6 个 u32 分配） */
    COUNT: 6
} as const;

/** 解包后的可见簇记录 */
export interface VisibleClusterRecord {
    flags: number;
    viewId: number;
    instanceId: number;
    clusterIndex: number;
}

/** UE BitPacking.ush:284-296 WriteBits（Data 为 4 个 u32；本记录只用前 2 个） */
export function writeBits(
    data: Uint32Array,
    position: number,
    value: number,
    numBits: number
): number {
    const dwordIndex = position >>> 5;
    const bitIndex = position & 31;
    data[dwordIndex] |= value << bitIndex;
    if (bitIndex + numBits > 32) {
        data[dwordIndex + 1] |= value >>> (32 - bitIndex);
    }
    return position + numBits;
}

/** UE BitPacking.ush:267-282 ReadBits */
export function readBits(
    data: Uint32Array,
    position: number,
    numBits: number
): { value: number; position: number } {
    const dwordIndex = position >>> 5;
    const bitIndex = position & 31;
    let value = data[dwordIndex] >>> bitIndex;
    if (bitIndex + numBits > 32) {
        value |= data[dwordIndex + 1] << (32 - bitIndex);
    }
    const mask = numBits < 32 ? (1 << numBits) - 1 : 0xffffffff;
    return { value: (value & mask) >>> 0, position: position + numBits };
}

function checkRange(value: number, bits: number, name: string): void {
    if (!Number.isInteger(value) || value < 0 || value >= 2 ** bits) {
        throw new RangeError(`${name} 超出 ${bits} 位：${value}`);
    }
}

/**
 * UE PackVisibleCluster（NaniteDataDecode.ush:369-394，非扩展分支、bHasPageData = false）：
 * 依次写入 Flags / ViewId / InstanceId / PackedClusterRef。照抄 UE 的通用位写入。
 */
export function packVisibleCluster(record: VisibleClusterRecord): [number, number] {
    checkRange(record.flags, NANITE_NUM_CULLING_FLAG_BITS, "flags");
    checkRange(record.viewId, NANITE_MAX_VIEWS_PER_CULL_RASTERIZE_PASS_BITS, "viewId");
    checkRange(record.instanceId, NANITE_MAX_INSTANCES_BITS, "instanceId");
    checkRange(record.clusterIndex, NANITE_POOL_CLUSTER_REF_BITS, "clusterIndex");
    const data = new Uint32Array(4);
    let position = 0;
    position = writeBits(data, position, record.flags, NANITE_NUM_CULLING_FLAG_BITS);
    position = writeBits(
        data,
        position,
        record.viewId,
        NANITE_MAX_VIEWS_PER_CULL_RASTERIZE_PASS_BITS
    );
    position = writeBits(data, position, record.instanceId, NANITE_MAX_INSTANCES_BITS);
    position = writeBits(data, position, record.clusterIndex, NANITE_POOL_CLUSTER_REF_BITS);
    return [data[0], data[1]];
}

/** UE UnpackVisibleCluster（NaniteDataDecode.ush:396-425，非扩展分支、bHasPageData = false） */
export function unpackVisibleCluster(dword0: number, dword1: number): VisibleClusterRecord {
    const data = new Uint32Array([dword0 >>> 0, dword1 >>> 0, 0, 0]);
    let position = 0;
    let r = readBits(data, position, NANITE_NUM_CULLING_FLAG_BITS);
    const flags = r.value;
    position = r.position;
    r = readBits(data, position, NANITE_MAX_VIEWS_PER_CULL_RASTERIZE_PASS_BITS);
    const viewId = r.value;
    position = r.position;
    r = readBits(data, position, NANITE_MAX_INSTANCES_BITS);
    const instanceId = r.value;
    position = r.position;
    r = readBits(data, position, NANITE_POOL_CLUSTER_REF_BITS);
    const clusterIndex = r.value;
    return { flags, viewId, instanceId, clusterIndex };
}

/**
 * 上面的打包/解包按固定位宽展开后的闭式——GPU 内核（TSL）里写的正是这一组表达式：
 *   dword0 = Flags | ViewId << 5 | (InstanceId & 0x7FFF) << 17
 *   dword1 = InstanceId >> 15 | ClusterIndex << 9
 * 单元测试锁定它与 packVisibleCluster / unpackVisibleCluster 逐位相等。
 */
export function packVisibleClusterWords(record: VisibleClusterRecord): [number, number] {
    checkRange(record.flags, NANITE_NUM_CULLING_FLAG_BITS, "flags");
    checkRange(record.viewId, NANITE_MAX_VIEWS_PER_CULL_RASTERIZE_PASS_BITS, "viewId");
    checkRange(record.instanceId, NANITE_MAX_INSTANCES_BITS, "instanceId");
    checkRange(record.clusterIndex, NANITE_POOL_CLUSTER_REF_BITS, "clusterIndex");
    const dword0 =
        (record.flags |
            (record.viewId << NANITE_NUM_CULLING_FLAG_BITS) |
            ((record.instanceId & 0x7fff) << 17)) >>>
        0;
    const dword1 = ((record.instanceId >>> 15) | (record.clusterIndex << 9)) >>> 0;
    return [dword0, dword1];
}

/** packVisibleClusterWords 的逆（GPU 光栅/材质 pass 读记录时用的形式） */
export function unpackVisibleClusterWords(dword0: number, dword1: number): VisibleClusterRecord {
    const d0 = dword0 >>> 0;
    const d1 = dword1 >>> 0;
    return {
        flags: d0 & ((1 << NANITE_NUM_CULLING_FLAG_BITS) - 1),
        viewId:
            (d0 >>> NANITE_NUM_CULLING_FLAG_BITS) &
            ((1 << NANITE_MAX_VIEWS_PER_CULL_RASTERIZE_PASS_BITS) - 1),
        instanceId: ((d0 >>> 17) | ((d1 & 0x1ff) << 15)) >>> 0,
        clusterIndex: d1 >>> 9
    };
}

/** UE PackVisPixelX（NaniteDataDecode.ush:890-893）：像素值 = ((可见簇下标 + 1) << 8) | 三角形号 */
export function packVisPixelX(visibleClusterIndex: number, triIndex: number): number {
    return (((visibleClusterIndex + 1) << 8) | triIndex) >>> 0;
}

/** UE UnpackVisPixelX（NaniteDataDecode.ush:895-899） */
export function unpackVisPixelX(packed: number): { visibleClusterIndex: number; triIndex: number } {
    return { visibleClusterIndex: (packed >>> 8) - 1, triIndex: packed & 0xff };
}
