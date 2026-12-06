/* Copyright (C) 2025 flywave.gl contributors */

/**
 * v3 负载量化编解码（磁盘格式量化，运行时解码回 f32 属性缓冲）：
 *
 *   位置   跨簇共享位置用全局格点（step = 模型总尺度/2²¹），簇私有位置用簇局部包围盒
 *          （3×21bit 打包 2×u32 = 8B，原 f32×3 = 12B）
 *   法线   八面体映射 2×15bit 打包（1×u32 = 4B，原 12B；bit30 = 全局格点标志）
 *   UV     簇局部包围盒 + 2×u16（4B，原 8B）
 *
 * 每顶点 32B → 16B。位置/UV 的量化基准是**簇自身**的包围盒（UE 同款，簇内局部
 * 精度不随模型整体尺寸变大而变粗）；**跨簇共享的位置（≥2 簇引用同一顶点值，即
 * 锁边界传播的全部副本）必须用全局格点**——同一位置在任何簇解码都逐位相等，
 * 跨簇身份逐位精确，裂缝验收回归精确匹配（全局步长 = 总尺度/2²¹ ≈ µm 级，精度
 * 与簇局部步长同量级）。
 */

/** 位置量化每分量位数（UE Nanite 同为 21bit） */
const POSITION_BITS = 21;
export const POSITION_QUANTA = 2 ** POSITION_BITS - 1; // 2097151
/** 法线八面体每分量位数 */
const NORMAL_BITS = 15;
export const NORMAL_QUANTA = 2 ** NORMAL_BITS - 1; // 32767
/** 法线 u32 的 bit30 = 该顶点位置用全局格点（跨簇共享） */
export const NORMAL_FLAG_GLOBAL = 1 << 30;

/** 每簇的量化参数头（页负载里紧跟簇的顶点记录之前） */
export interface ClusterQuantHeader {
    /** 位置包围盒 min（世界/资源局部坐标） */
    posMin: [number, number, number];
    /** 位置步长 = extent / POSITION_QUANTA（extent 为 0 的轴步长 1，量化值恒 0） */
    posScale: [number, number, number];
    /**
     * 量化步长指标 = 非零 extent 轴的步长最大值（零 extent 轴的哨兵步长 1 不计入——
     * 那些轴的量化值恒 0，不产生误差）。裂缝验收的位置焊接容差用这个。
     */
    stepMax: number;
    /** UV 包围盒 min */
    uvMin: [number, number];
    /** UV 步长 = extent / 65535 */
    uvScale: [number, number];
    /** 风锚点包围盒 min（池 wind [2..4]；无风通道时未定义） */
    anchorMin: [number, number, number];
    /** 风锚点步长 = extent / 65535（零 extent 轴步长 1） */
    anchorScale: [number, number, number];
}

/** header 的 f32 字数：posMin3 + posScale3 + uvMin2 + uvScale2 */
export const QUANT_HEADER_FLOATS = 10;
/** 风通道簇头追加 f32 字数：anchorMin3 + anchorScale3 */
export const QUANT_HEADER_WIND_FLOATS = 6;
/** 每顶点量化记录字节数（8 pos + 4 normal） */
export const VERTEX_RECORD_BYTES = 12;
/** 有 UV 时每顶点追加 4B */
export const VERTEX_UV_BYTES = 4;
/**
 * 有风通道时每顶点追加 24B（hasWind 页才有）：
 *   u8  枝权重（q=w×255）        u8  叶缩放（q=s×255）     u16 pad
 *   u16 锚点 xyz（簇局部 min+scale，65535 格点）            u16 pad
 *   f32 枝方向打包值（UV2.y 原样）f32 生长向打包（UV6.y）    f32 涟漪向打包（UV7.x）
 * 打包方向值照抄 UE 的 f32 存储（SpeedTreeImportFactory 写 UV 即 f32），shader 端
 * UnpackNormalFromFloat 逐字保留——量化只压权重/缩放/锚点，方向零偏差。
 * 解码回的运行时布局 = 池 wind 同款 8 f32：[权重,枝打包,锚xyz,叶缩放,生长打包,涟漪打包]。
 */
export const VERTEX_WIND_BYTES = 24;

/** 计算簇顶点的量化参数头（输入 = 簇局部去重顶点数组；winds 有则附带风锚点头） */
export function quantHeaderOf(
    positions: ArrayLike<number>,
    uvs: ArrayLike<number> | null,
    vertexCount: number,
    winds?: ArrayLike<number> | null
): ClusterQuantHeader {
    let minX = Infinity,
        minY = Infinity,
        minZ = Infinity;
    let maxX = -Infinity,
        maxY = -Infinity,
        maxZ = -Infinity;
    let minU = Infinity,
        minV = Infinity;
    let maxU = -Infinity,
        maxV = -Infinity;
    const minA: [number, number, number] = [Infinity, Infinity, Infinity];
    const maxA: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (let v = 0; v < vertexCount; v++) {
        const x = positions[v * 3];
        const y = positions[v * 3 + 1];
        const z = positions[v * 3 + 2];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (z < minZ) minZ = z;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (z > maxZ) maxZ = z;
        if (uvs) {
            const u = uvs[v * 2];
            const w = uvs[v * 2 + 1];
            if (u < minU) minU = u;
            if (w < minV) minV = w;
            if (u > maxU) maxU = u;
            if (w > maxV) maxV = w;
        }
        if (winds) {
            for (let a = 0; a < 3; a++) {
                const val = winds[v * 8 + 2 + a];
                if (val < minA[a]) minA[a] = val;
                if (val > maxA[a]) maxA[a] = val;
            }
        }
    }
    const scaleOf = (max: number, min: number, quanta: number): number => {
        const extent = max - min;
        return extent > 0 ? extent / quanta : 1;
    };
    const posScale: [number, number, number] = [
        scaleOf(maxX, minX, POSITION_QUANTA),
        scaleOf(maxY, minY, POSITION_QUANTA),
        scaleOf(maxZ, minZ, POSITION_QUANTA)
    ];
    let stepMax = 0;
    for (const [scale, extent] of [
        [posScale[0], maxX - minX],
        [posScale[1], maxY - minY],
        [posScale[2], maxZ - minZ]
    ] as const) {
        if (extent > 0 && scale > stepMax) stepMax = scale;
    }
    return {
        posMin: [minX, minY, minZ],
        posScale,
        stepMax,
        uvMin: uvs ? [minU, minV] : [0, 0],
        uvScale: uvs ? [scaleOf(maxU, minU, 65535), scaleOf(maxV, minV, 65535)] : [1, 1],
        anchorMin: winds ? [minA[0], minA[1], minA[2]] : [0, 0, 0],
        anchorScale: winds
            ? [
                  scaleOf(maxA[0], minA[0], 65535),
                  scaleOf(maxA[1], minA[1], 65535),
                  scaleOf(maxA[2], minA[2], 65535)
              ]
            : [1, 1, 1]
    };
}

/**
 * 八面体映射：单位向量 → (u,v) ∈ [0,1]²（面内折叠）。
 * 输入先归一化（源 GLB 的法线不保证单位长度，不归一化会让投影方向整体偏斜、
 * 光照塌掉）；零向量回退 +Z。
 */
function octEncode(rawX: number, rawY: number, rawZ: number): [number, number] {
    const len = Math.hypot(rawX, rawY, rawZ);
    const nx = len > 0 ? rawX / len : 0;
    const ny = len > 0 ? rawY / len : 0;
    const nz = len > 0 ? rawZ / len : 1;
    const d = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
    let fx = nx / d;
    let fy = ny / d;
    if (nz < 0) {
        const sx = fx >= 0 ? 1 : -1;
        const sy = fy >= 0 ? 1 : -1;
        const tx = (1 - Math.abs(fy)) * sx;
        const ty = (1 - Math.abs(fx)) * sy;
        fx = tx;
        fy = ty;
    }
    const u = Math.min(NORMAL_QUANTA, Math.max(0, Math.round((fx * 0.5 + 0.5) * NORMAL_QUANTA)));
    const v = Math.min(NORMAL_QUANTA, Math.max(0, Math.round((fy * 0.5 + 0.5) * NORMAL_QUANTA)));
    return [u, v];
}

/** 八面体逆映射（量化格点 → 单位向量，误差 ~1e-4 rad @15bit）。
 *  折叠时只重映 fx/fy，**fz 保持原负值**（置 0 会把下半球角点解码成零向量）。 */
export function octDecode(u: number, v: number, out: [number, number, number]): void {
    let fx = (u / NORMAL_QUANTA) * 2 - 1;
    let fy = (v / NORMAL_QUANTA) * 2 - 1;
    let fz = 1 - Math.abs(fx) - Math.abs(fy);
    if (fz < 0) {
        const sx = fx >= 0 ? 1 : -1;
        const sy = fy >= 0 ? 1 : -1;
        const tx = (1 - Math.abs(fy)) * sx;
        const ty = (1 - Math.abs(fx)) * sy;
        fx = tx;
        fy = ty;
    }
    const len = Math.hypot(fx, fy, fz) || 1;
    out[0] = fx / len;
    out[1] = fy / len;
    out[2] = fz / len;
}

function quantizeCoord(value: number, min: number, scale: number, label: string): number {
    const raw = (value - min) / scale;
    const q = Math.round(raw);
    // 量化框架越界 = 编码错误（负坐标没平移、包围盒没算对等），必须抛错——静默钳制
    // 会把顶点塌到边界上，几何撕碎且割一致性检查无法察觉
    if (q < -1 || q > POSITION_QUANTA + 1) {
        throw new Error(`量化越界（${label}）：值 ${value} 相对基准 ${min} 超出 21bit 格点（raw=${raw}）`);
    }
    return Math.min(POSITION_QUANTA, Math.max(0, q));
}

/**
 * 编码一个簇的顶点记录，写入 data[dataOffset..]。
 * globalStep > 0 时，flags[v] 非零的顶点位置按全局格点量化（跨簇共享位置，解码
 * 值跨簇逐位相等）——全局格点带 globalOrigin 偏移（21bit 无符号，负坐标必须平移
 * 到非负区，否则静默钳制会把共享顶点塌向原点、几何撕碎）。
 * 返回写入的字节数（header + 顶点记录）。dataOffset 必须按 4 字节对齐（header 是 f32）。
 */
export function encodeClusterVertices(
    data: DataView,
    dataOffset: number,
    header: ClusterQuantHeader,
    positions: ArrayLike<number>,
    normals: ArrayLike<number>,
    uvs: ArrayLike<number> | null,
    vertexCount: number,
    globalStep = 0,
    flags: Uint8Array | null = null,
    globalOrigin: [number, number, number] = [0, 0, 0],
    debugLabel = '',
    winds: ArrayLike<number> | null = null
): number {
    const q = header;
    let byte = dataOffset;
    for (let a = 0; a < 3; a++) data.setFloat32(byte + a * 4, q.posMin[a], true);
    byte += 12;
    for (let a = 0; a < 3; a++) data.setFloat32(byte + a * 4, q.posScale[a], true);
    byte += 12;
    for (let a = 0; a < 2; a++) data.setFloat32(byte + a * 4, q.uvMin[a], true);
    byte += 8;
    for (let a = 0; a < 2; a++) data.setFloat32(byte + a * 4, q.uvScale[a], true);
    byte += 8;
    if (winds) {
        for (let a = 0; a < 3; a++) data.setFloat32(byte + a * 4, q.anchorMin[a], true);
        byte += 12;
        for (let a = 0; a < 3; a++) data.setFloat32(byte + a * 4, q.anchorScale[a], true);
        byte += 12;
    }

    for (let v = 0; v < vertexCount; v++) {
        // 位置：3×21bit → v0/v1；共享位置走全局格点（min=globalOrigin，scale=globalStep）
        const isGlobal = flags !== null && flags[v] !== 0 && globalStep > 0;
        const qx = quantizeCoord(
            positions[v * 3],
            isGlobal ? globalOrigin[0] : q.posMin[0],
            isGlobal ? globalStep : q.posScale[0],
            `簇${debugLabel}顶点${v}x`
        );
        const qy = quantizeCoord(
            positions[v * 3 + 1],
            isGlobal ? globalOrigin[1] : q.posMin[1],
            isGlobal ? globalStep : q.posScale[1],
            `簇${debugLabel}顶点${v}y`
        );
        const qz = quantizeCoord(
            positions[v * 3 + 2],
            isGlobal ? globalOrigin[2] : q.posMin[2],
            isGlobal ? globalStep : q.posScale[2],
            `簇${debugLabel}顶点${v}z`
        );
        const v0 = (qx | ((qy & 0x7ff) << 21)) >>> 0;
        const v1 = ((qy >>> 11) + (qz << 10)) >>> 0;
        data.setUint32(byte, v0, true);
        data.setUint32(byte + 4, v1, true);
        // 法线：八面体 2×15bit + bit30 全局格点标志 → 1×u32
        const [nu, nv] = octEncode(normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]);
        data.setUint32(byte + 8, ((nu | (nv << 15)) | (isGlobal ? NORMAL_FLAG_GLOBAL : 0)) >>> 0, true);
        byte += 12;
        if (uvs) {
            const qu = Math.min(65535, Math.max(0, Math.round((uvs[v * 2] - q.uvMin[0]) / q.uvScale[0])));
            const qv = Math.min(65535, Math.max(0, Math.round((uvs[v * 2 + 1] - q.uvMin[1]) / q.uvScale[1])));
            data.setUint32(byte, (qu | (qv << 16)) >>> 0, true);
            byte += 4;
        }
        if (winds) {
            // u8 权重 / u8 叶缩放 / u16 锚点 xyz（簇局部格点）/ f32 打包方向 ×3（UE 原值）
            const wOff = v * 8;
            data.setUint8(byte, Math.min(255, Math.max(0, Math.round(winds[wOff] * 255))));
            data.setUint8(byte + 1, Math.min(255, Math.max(0, Math.round(winds[wOff + 5] * 255))));
            data.setUint16(byte + 2, 0, true);
            for (let a = 0; a < 3; a++) {
                const qa = Math.min(
                    65535,
                    Math.max(0, Math.round((winds[wOff + 2 + a] - q.anchorMin[a]) / q.anchorScale[a]))
                );
                data.setUint16(byte + 4 + a * 2, qa, true);
            }
            data.setUint16(byte + 10, 0, true);
            data.setFloat32(byte + 12, winds[wOff + 1], true);
            data.setFloat32(byte + 16, winds[wOff + 6], true);
            data.setFloat32(byte + 20, winds[wOff + 7], true);
            byte += VERTEX_WIND_BYTES;
        }
    }
    return byte - dataOffset;
}

/** 页负载字节数（不含对齐垫）：Σ簇 (header + 顶点记录) */
export function pagePayloadBytes(
    clusterVertexCounts: number[],
    hasUVs: boolean,
    hasWind = false
): number {
    const headFloats = QUANT_HEADER_FLOATS + (hasWind ? QUANT_HEADER_WIND_FLOATS : 0);
    const recBytes =
        VERTEX_RECORD_BYTES + (hasUVs ? VERTEX_UV_BYTES : 0) + (hasWind ? VERTEX_WIND_BYTES : 0);
    let bytes = 0;
    for (const count of clusterVertexCounts) {
        bytes += headFloats * 4 + count * recBytes;
    }
    return bytes;
}

export function decodeClusterVertices(
    data: DataView,
    dataOffset: number,
    vertexCount: number,
    hasUVs: boolean,
    positions: Float32Array,
    normals: Float32Array,
    uvs: Float32Array | null,
    globalStart: number,
    globalUvStart: number,
    globalStep = 0,
    globalOrigin: [number, number, number] = [0, 0, 0],
    winds: Float32Array | null = null
): number {
    let byte = dataOffset;
    const posMin = [data.getFloat32(byte, true), data.getFloat32(byte + 4, true), data.getFloat32(byte + 8, true)];
    const posScale = [data.getFloat32(byte + 12, true), data.getFloat32(byte + 16, true), data.getFloat32(byte + 20, true)];
    const uvMin = [data.getFloat32(byte + 24, true), data.getFloat32(byte + 28, true)];
    const uvScale = [data.getFloat32(byte + 32, true), data.getFloat32(byte + 36, true)];
    let anchorMin: [number, number, number] = [0, 0, 0];
    let anchorScale: [number, number, number] = [1, 1, 1];
    byte += QUANT_HEADER_FLOATS * 4;
    if (winds) {
        anchorMin = [data.getFloat32(byte, true), data.getFloat32(byte + 4, true), data.getFloat32(byte + 8, true)];
        anchorScale = [data.getFloat32(byte + 12, true), data.getFloat32(byte + 16, true), data.getFloat32(byte + 20, true)];
        byte += QUANT_HEADER_WIND_FLOATS * 4;
    }
    const stride =
        VERTEX_RECORD_BYTES + (hasUVs ? VERTEX_UV_BYTES : 0) + (winds ? VERTEX_WIND_BYTES : 0);
    const oct: [number, number, number] = [0, 0, 0];
    for (let v = 0; v < vertexCount; v++) {
        const rec = byte + v * stride;
        const v0 = data.getUint32(rec, true);
        const v1 = data.getUint32(rec + 4, true);
        const qx = v0 & 0x1fffff;
        const qy = (v0 >>> 21) | ((v1 & 0x3ff) << 11);
        const qz = v1 >>> 10;
        const g = globalStart + v;
        const packedN = data.getUint32(rec + 8, true);
        if (globalStep > 0 && packedN & NORMAL_FLAG_GLOBAL) {
            // 跨簇共享位置：全局格点（解码值跨簇逐位相等）
            positions[g * 3] = globalOrigin[0] + qx * globalStep;
            positions[g * 3 + 1] = globalOrigin[1] + qy * globalStep;
            positions[g * 3 + 2] = globalOrigin[2] + qz * globalStep;
        } else {
            positions[g * 3] = posMin[0] + qx * posScale[0];
            positions[g * 3 + 1] = posMin[1] + qy * posScale[1];
            positions[g * 3 + 2] = posMin[2] + qz * posScale[2];
        }
        octDecode(packedN & 0x7fff, (packedN >>> 15) & 0x7fff, oct);
        normals[g * 3] = oct[0];
        normals[g * 3 + 1] = oct[1];
        normals[g * 3 + 2] = oct[2];
        if (uvs) {
            const packedUv = data.getUint32(rec + 12, true);
            uvs[(globalUvStart + v) * 2] = uvMin[0] + (packedUv & 0xffff) * uvScale[0];
            uvs[(globalUvStart + v) * 2 + 1] = uvMin[1] + (packedUv >>> 16) * uvScale[1];
        }
        if (winds) {
            // 解码回池 wind 同款 8 f32：[权重, 枝打包, 锚 xyz, 叶缩放, 生长打包, 涟漪打包]
            // 风记录紧跟基础记录（+UV）之后——偏移按游标，不能写死
            const wRec = rec + (hasUVs ? VERTEX_UV_BYTES : 0);
            const wOff = g * 8;
            winds[wOff] = data.getUint8(wRec) / 255;
            winds[wOff + 1] = data.getFloat32(wRec + 12, true);
            for (let a = 0; a < 3; a++) {
                winds[wOff + 2 + a] = anchorMin[a] + data.getUint16(wRec + 4 + a * 2, true) * anchorScale[a];
            }
            winds[wOff + 5] = data.getUint8(wRec + 1) / 255;
            winds[wOff + 6] = data.getFloat32(wRec + 16, true);
            winds[wOff + 7] = data.getFloat32(wRec + 20, true);
        }
    }
    return byte + vertexCount * stride;
}
