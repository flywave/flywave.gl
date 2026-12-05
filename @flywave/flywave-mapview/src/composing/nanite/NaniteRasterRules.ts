/* Copyright (C) 2025 flywave.gl contributors */

/**
 * UE 5.8.4 Nanite 光栅器三角形部分的 CPU 转写（纯 TS，不依赖 three）。
 *
 * 用途：
 *   1. 单元测试基准——GPU 内核（NaniteRasterizerTriangle.ts，TSL）里的同名函数必须与这里
 *      的输出逐值一致（页内 GPU 测试跑真内核对账）；
 *   2. 构建链资产的约束核对——simulateRollingCache 离线复现光栅器 wave 滚动缓存的读数。
 *
 * UE 出处（Engine/Shaders/Private/Nanite/）：
 *   - CalculateSubpixelCoordinates   NaniteRasterizationCommon.ush:60-66
 *   - CreateRaster 的视口变换         NaniteRasterizer.usf:245-299（非 VIRTUAL_TEXTURE_TARGET）
 *   - FRasterTri / SetupTriangle      NaniteRasterizer.ush:5-130
 *   - RasterizeTri_Rect              NaniteRasterizer.ush:132-180
 *   - RasterizeTri_Scanline          NaniteRasterizer.ush:229-289
 *   - RasterizeTri_Adaptive          NaniteRasterizer.ush:291-299
 *   - 像素可编程路径的滚动顶点缓存    NaniteRasterizer.usf:604-749（THREADGROUP_SIZE = 32）
 *
 * 运算顺序与 TSL 版逐条相同（GPU 是 f32；这里用 JS double——两边对"整数子像素坐标、乘积
 * 不超过 2^24"的三角形逐位一致，GPU 对账用例只取这种三角形）。
 */

export type Vec2 = readonly [number, number];
export type Vec3 = readonly [number, number, number];

/** UE NaniteDefinitions.h:5-6：NANITE_SUBPIXEL_SAMPLES = 1 << NANITE_SUBPIXEL_BITS（8） */
export const SUBPIXEL_SAMPLES = 256;
/** UE NaniteRasterizer.ush:73：Tri.MaxPixel = min( Tri.MaxPixel, Tri.MinPixel + 63 ) */
export const MAX_RASTER_EXTENT = 63;

/** subpixelCoordinates 的输出：(x, y) = 1/256 像素单位的整数码，z = NDC 深度，w = 1 / 裁剪 w */
export interface SubpixelVertex {
    x: number;
    y: number;
    z: number;
    w: number;
}

/** UE FRasterTri（NaniteRasterizer.ush:5-26） */
export interface RasterTriRules {
    /** int2，inclusive 像素包围矩形（已钳到裁剪矩形与 MinPixel + 63 上限） */
    minPx: Vec2;
    maxPx: Vec2;
    /** float2，顶点子像素坐标之差（1/256 像素单位；背面已换绕序） */
    edge01: Vec2;
    edge12: Vec2;
    edge20: Vec2;
    /** float，半平面常数（已减填充约定偏移、已除以 SubpixelSamples） */
    c0: number;
    c1: number;
    c2: number;
    /** float3：DepthPlane.x = Verts[0].z，yz = (z1 − z0, z2 − z0)·ScaleToUnit */
    depthPlane: Vec3;
    /** float3 InvW = (Verts[0].w, Verts[1].w, Verts[2].w) */
    invW: Vec3;
    /** float3 Barycentrics_dx / dy（每像素一步的屏幕重心系数增量） */
    baryDx: Vec3;
    baryDy: Vec3;
    /** bool bBackFace（换绕序之前的判定） */
    backFace: boolean;
    /** bool bIsValid（通过绕序判定且包围矩形非空） */
    valid: boolean;
    /** 绕序判定后（背面剔除 / 换绕序）、包围矩形判定前的 bIsValid */
    windingOk: boolean;
}

/**
 * UE CalculateSubpixelCoordinates（NaniteRasterizationCommon.ush:60-66）配 CreateRaster 的
 * 视口变换（NaniteRasterizer.usf:245-299，非 VSM）：
 *   Subpixel = float4( PointClip.xyz, 1 ) / PointClip.w;
 *   Subpixel.xy = floor( Subpixel.xy * (ViewSize * SubpixelSamples * float2(0.5, -0.5))
 *                       + ViewSize * SubpixelSamples * 0.5 + 0.5 );
 * (x, y) 是 1/256 像素单位的整数码，帧缓冲原点在左上、y 向下（DX11 视口约定，WebGPU 相同）。
 */
export function subpixelCoordinates(
    clip: readonly [number, number, number, number],
    viewport: Vec2
): SubpixelVertex {
    const viewX = viewport[0] * SUBPIXEL_SAMPLES;
    const viewY = viewport[1] * SUBPIXEL_SAMPLES;
    const sx = clip[0] / clip[3];
    const sy = clip[1] / clip[3];
    return {
        x: Math.floor(sx * (viewX * 0.5) + (viewX * 0.5 + 0.5)),
        y: Math.floor(sy * (viewY * -0.5) + (viewY * 0.5 + 0.5)),
        z: clip[2] / clip[3],
        w: 1 / clip[3]
    };
}

/**
 * UE SetupTriangle< NANITE_SUBPIXEL_SAMPLES, bBackFaceCull >（NaniteRasterizer.ush:28-130）。
 * 裁剪矩形 = 整个视口（0, 0, ViewSize.x, ViewSize.y）；viewport 的单位是像素。
 */
export function setupTriangle(
    v0In: SubpixelVertex,
    v1In: SubpixelVertex,
    v2In: SubpixelVertex,
    backFaceCull: boolean,
    viewport: Vec2
): RasterTriRules {
    // 16.8 fixed point
    const vert0: [number, number] = [v0In.x, v0In.y];
    const vert1: [number, number] = [v1In.x, v1In.y];
    const vert2: [number, number] = [v2In.x, v2In.y];

    // 4.8 fixed point
    const edge01: [number, number] = [vert0[0] - vert1[0], vert0[1] - vert1[1]];
    const edge12: [number, number] = [vert1[0] - vert2[0], vert1[1] - vert2[1]];
    const edge20: [number, number] = [vert2[0] - vert0[0], vert2[1] - vert0[1]];

    const detXY = edge01[1] * edge20[0] - edge01[0] * edge20[1];
    // Tri.bBackFace = (DetXY >= 0.0f);
    const backFace = detXY >= 0;
    // Tri.bIsValid = true;
    let valid = true;
    if (backFaceCull) {
        // if( bBackFaceCull ) Tri.bIsValid = !Tri.bBackFace;
        if (backFace) valid = false;
    } else if (backFace) {
        // BRANCH if( !bBackFaceCull && Tri.bBackFace ) —— Swap winding order
        edge01[0] = -edge01[0];
        edge01[1] = -edge01[1];
        edge12[0] = -edge12[0];
        edge12[1] = -edge12[1];
        edge20[0] = -edge20[0];
        edge20[1] = -edge20[1];
    }
    const windingOk = valid;

    // Bounding rect
    const minSubpixel: Vec2 = [
        Math.min(vert0[0], vert1[0], vert2[0]),
        Math.min(vert0[1], vert1[1], vert2[1])
    ];
    const maxSubpixel: Vec2 = [
        Math.max(vert0[0], vert1[0], vert2[0]),
        Math.max(vert0[1], vert1[1], vert2[1])
    ];

    // Round to nearest pixel
    const minPx: [number, number] = [
        Math.floor((minSubpixel[0] + (SUBPIXEL_SAMPLES / 2 - 1)) * (1.0 / SUBPIXEL_SAMPLES)),
        Math.floor((minSubpixel[1] + (SUBPIXEL_SAMPLES / 2 - 1)) * (1.0 / SUBPIXEL_SAMPLES))
    ];
    const maxPx: [number, number] = [
        Math.floor((maxSubpixel[0] - (SUBPIXEL_SAMPLES / 2 + 1)) * (1.0 / SUBPIXEL_SAMPLES)),
        Math.floor((maxSubpixel[1] - (SUBPIXEL_SAMPLES / 2 + 1)) * (1.0 / SUBPIXEL_SAMPLES))
    ];

    // Scissor: Tri.MinPixel = max( Tri.MinPixel, ScissorRect.xy ); Tri.MaxPixel = min( Tri.MaxPixel, ScissorRect.zw - 1 );
    minPx[0] = Math.max(minPx[0], 0);
    minPx[1] = Math.max(minPx[1], 0);
    maxPx[0] = Math.min(maxPx[0], viewport[0] - 1);
    maxPx[1] = Math.min(maxPx[1], viewport[1] - 1);

    // Limit the rasterizer bounds to a sensible max.
    maxPx[0] = Math.min(maxPx[0], minPx[0] + MAX_RASTER_EXTENT);
    maxPx[1] = Math.min(maxPx[1], minPx[1] + MAX_RASTER_EXTENT);

    // Cull when no pixels covered: if( any( Tri.MinPixel > Tri.MaxPixel ) ) Tri.bIsValid = false;
    if (minPx[0] > maxPx[0] || minPx[1] > maxPx[1]) valid = false;

    // Rebase off MinPixel with half pixel offset
    const baseX = minPx[0] * SUBPIXEL_SAMPLES + SUBPIXEL_SAMPLES / 2;
    const baseY = minPx[1] * SUBPIXEL_SAMPLES + SUBPIXEL_SAMPLES / 2;
    vert0[0] -= baseX;
    vert0[1] -= baseY;
    vert1[0] -= baseX;
    vert1[1] -= baseY;
    vert2[0] -= baseX;
    vert2[1] -= baseY;

    // Half-edge constants
    let c0 = edge12[1] * vert1[0] - edge12[0] * vert1[1];
    let c1 = edge20[1] * vert2[0] - edge20[0] * vert2[1];
    let c2 = edge01[1] * vert0[0] - edge01[0] * vert0[1];

    // Sum C before nudging for fill convention. Afterwards it could be zero.
    const scaleToUnit = SUBPIXEL_SAMPLES / (c0 + c1 + c2);

    // Correct for fill convention
    // Top left rule for CCW
    const saturate = (x: number): number => Math.min(Math.max(x, 0), 1);
    c0 -= saturate(edge12[1] + saturate(1.0 - edge12[0]));
    c1 -= saturate(edge20[1] + saturate(1.0 - edge20[0]));
    c2 -= saturate(edge01[1] + saturate(1.0 - edge01[0]));

    // Scale C0/C1/C2 down by SubpixelSamples instead of scaling Edge01/Edge12/Edge20 up.
    const cScale = 1.0 / SUBPIXEL_SAMPLES;
    c0 *= cScale;
    c1 *= cScale;
    c2 *= cScale;

    return {
        minPx,
        maxPx,
        edge01,
        edge12,
        edge20,
        c0,
        c1,
        c2,
        depthPlane: [v0In.z, (v1In.z - v0In.z) * scaleToUnit, (v2In.z - v0In.z) * scaleToUnit],
        invW: [v0In.w, v1In.w, v2In.w],
        baryDx: [-edge12[1] * scaleToUnit, -edge20[1] * scaleToUnit, -edge01[1] * scaleToUnit],
        baryDy: [edge12[0] * scaleToUnit, edge20[0] * scaleToUnit, edge01[0] * scaleToUnit],
        backFace,
        valid,
        windingOk
    };
}

/** UE FWritePixel：WritePixel( uint2 PixelPos, float3 C, FRasterTri Tri ) */
export type PixelWriterRules = (x: number, y: number, c: Vec3) => void;

/**
 * UE RasterizeTri_Rect（NaniteRasterizer.ush:132-180）。UE 是 while(true) + break，
 * 这里按 [MinPixel, MaxPixel]（inclusive）计数——每个像素上的浮点运算序列与 UE 逐条相同：
 * 每行第一个像素用行首常数判定，其后每像素 C −= Edge.y，每行 C += Edge.x。
 */
export function rasterizeTriRect(tri: RasterTriRules, write: PixelWriterRules): void {
    let cy0 = tri.c0;
    let cy1 = tri.c1;
    let cy2 = tri.c2;
    for (let y = tri.minPx[1]; y <= tri.maxPx[1]; y++) {
        // int x = Tri.MinPixel.x; if( min3(CY0, CY1, CY2) >= 0 ) WritePixel( uint2(x,y), float3(CY0, CY1, CY2), Tri );
        if (Math.min(cy0, cy1, cy2) >= 0) write(tri.minPx[0], y, [cy0, cy1, cy2]);
        // if (x < Tri.MaxPixel.x) { CX = CY - Edge.y; x++; while (true) { … } }
        if (tri.minPx[0] < tri.maxPx[0]) {
            let cx0 = cy0 - tri.edge12[1];
            let cx1 = cy1 - tri.edge20[1];
            let cx2 = cy2 - tri.edge01[1];
            for (let x = tri.minPx[0] + 1; x <= tri.maxPx[0]; x++) {
                if (Math.min(cx0, cx1, cx2) >= 0) write(x, y, [cx0, cx1, cx2]);
                cx0 -= tri.edge12[1];
                cx1 -= tri.edge20[1];
                cx2 -= tri.edge01[1];
            }
        }
        // CY0 += Tri.Edge12.x; CY1 += Tri.Edge20.x; CY2 += Tri.Edge01.x; y++;
        cy0 += tri.edge12[0];
        cy1 += tri.edge20[0];
        cy2 += tri.edge01[0];
    }
}

/**
 * UE RasterizeTri_Scanline（NaniteRasterizer.ush:229-289）：行中心与三条边的交点夹出
 * [x0, x1]，只走这一段。UE 的 for( float x = x0; x <= x1; x++ ) 等价于
 * floor(x1) − x0 + 1 个像素（x0 = ceil(…) 为整数），x0 > x1 时为 0 个。
 * 起点钳到 0（与 TSL 版同口径：三角形跨过裁剪矩形左缘时 UE 的越界写入被丢弃）。
 */
export function rasterizeTriScanline(tri: RasterTriRules, write: PixelWriterRules): void {
    let cy0 = tri.c0;
    let cy1 = tri.c1;
    let cy2 = tri.c2;
    // float3 Edge012 = { Tri.Edge12.y, Tri.Edge20.y, Tri.Edge01.y }; bool3 bOpenEdge = Edge012 < 0;
    const edge012: Vec3 = [tri.edge12[1], tri.edge20[1], tri.edge01[1]];
    // float3 InvEdge012 = select( Edge012 == 0, 1e8, rcp( Edge012 ) );
    const invEdge012: Vec3 = [
        edge012[0] === 0 ? 1e8 : 1 / edge012[0],
        edge012[1] === 0 ? 1e8 : 1 / edge012[1],
        edge012[2] === 0 ? 1e8 : 1 / edge012[2]
    ];
    const maxRelX = tri.maxPx[0] - tri.minPx[0];
    for (let y = tri.minPx[1]; y <= tri.maxPx[1]; y++) {
        // No longer fixed point
        const crossX: Vec3 = [cy0 * invEdge012[0], cy1 * invEdge012[1], cy2 * invEdge012[2]];
        const minX: Vec3 = [
            edge012[0] < 0 ? crossX[0] : 0,
            edge012[1] < 0 ? crossX[1] : 0,
            edge012[2] < 0 ? crossX[2] : 0
        ];
        const maxX: Vec3 = [
            edge012[0] < 0 ? maxRelX : crossX[0],
            edge012[1] < 0 ? maxRelX : crossX[1],
            edge012[2] < 0 ? maxRelX : crossX[2]
        ];

        // float x0 = ceil( max3( MinX.x, MinX.y, MinX.z ) ); float x1 = min3( MaxX.x, MaxX.y, MaxX.z );
        const x0 = Math.max(Math.ceil(Math.max(minX[0], minX[1], minX[2])), 0);
        const x1 = Math.min(maxX[0], maxX[1], maxX[2]);

        let cx0 = cy0 - x0 * tri.edge12[1];
        let cx1 = cy1 - x0 * tri.edge20[1];
        let cx2 = cy2 - x0 * tri.edge01[1];

        // x0 += Tri.MinPixel.x; x1 += Tri.MinPixel.x;
        // NOTE: In some cases x0 > x1 and we need to avoid writing pixels in those situations
        const xFirst = tri.minPx[0] + x0;
        const count = Math.min(Math.max(Math.floor(x1) - x0 + 1, 0), MAX_RASTER_EXTENT + 2);
        for (let i = 0; i < count; i++) {
            if (Math.min(cx0, cx1, cx2) >= 0) write(xFirst + i, y, [cx0, cx1, cx2]);
            cx0 -= tri.edge12[1];
            cx1 -= tri.edge20[1];
            cx2 -= tri.edge01[1];
        }
        // CY0 += Tri.Edge12.x; CY1 += Tri.Edge20.x; CY2 += Tri.Edge01.x; y++;
        cy0 += tri.edge12[0];
        cy1 += tri.edge20[0];
        cy2 += tri.edge01[0];
    }
}

/**
 * UE RasterizeTri_Adaptive（NaniteRasterizer.ush:291-299）：
 *   bool bScanline = NANITE_PIXEL_PROGRAMMABLE || WaveActiveAnyTrue( Tri.MaxPixel.x - Tri.MinPixel.x > 4 );
 * 返回 "scanline" / "rect"。pixelProgrammable = 材质是否像素可编程（编译期常量）。
 * 这里按单个三角形求值：WaveActiveAnyTrue 在单 lane 上就是谓词本身——GPU 内核里是
 * 一个 workgroup 内到达调用点的 lane 的或（光栅器一线程一三角形，逐三角形的结果不依赖
 * 别的 lane 的判定，只依赖走哪条光栅循环；两条循环对同一三角形给出逐像素相同的结果，
 * 见单元测试 rect == scanline）。
 */
export function rasterizeTriAdaptive(
    tri: RasterTriRules,
    write: PixelWriterRules,
    pixelProgrammable: boolean,
    anyLaneWiderThan4 = true
): "scanline" | "rect" {
    const scanline = pixelProgrammable || anyLaneWiderThan4;
    if (scanline) {
        rasterizeTriScanline(tri, write);
        return "scanline";
    }
    rasterizeTriRect(tri, write);
    return "rect";
}

/** simulateRollingCache 的逐三角形读数；−1 = 该 lane 没有三角形（bTriValid 为假） */
export const ROLLING_CACHE_NO_TRIANGLE = -1;

/**
 * UE 像素可编程路径的 wave 寄存器滚动顶点缓存（NaniteRasterizer.usf:612-749，
 * THREADGROUP_SIZE = 32、wave = 32，NANITE_VERT_REUSE_BATCH 置换）的离线复现：
 *
 *   for( FirstTriIndex = 0; FirstTriIndex < TriRange.Num; FirstTriIndex += 32 ):
 *     lane = GroupThreadIndex，bTriValid = FirstTriIndex + lane < TriRange.Num
 *     VertIndexes = bTriValid ? 三角形三个簇内顶点槽位 : 0
 *     TriangleVerts[k] = ((VertIndexes[k] − NumCachedVerts) & 32) ? Cached[0] : Cached[1]  [lane = Index & 31]
 *     while (any lane: max(VertIndexes.y, VertIndexes.z) >= NumCachedVerts):
 *       Cached[1] = Cached[0]; Cached[0][lane] = NumCachedVerts + lane < Cluster.NumVerts ? 该顶点 : 空
 *       if (VertIndexes[k] >= NumCachedVerts) TriangleVerts[k] = Cached[0][Index & 31]
 *       NumCachedVerts += 32
 *
 * 输入 slots = 一个材质区间的三角形 × 3 个簇内顶点槽位（资产 srcIndex 里的值）。返回每个
 * 三角形三个顶点实际读到的槽位号（长度 = slots.length）。顶点序号满足 UE
 * ConstrainClusterFIFO 的 32 尾随窗口约束时读数 == 槽位号；越界读（窗口外 / x 是最大且恰在
 * 批边界）是 UE 算法自身的行为，这里原样复现。
 */
export function simulateRollingCache(slots: ArrayLike<number>, vertexCount: number): Int32Array {
    const triCount = Math.floor(slots.length / 3);
    const out = new Int32Array(triCount * 3).fill(ROLLING_CACHE_NO_TRIANGLE);
    // cached[0] = 最近一批（CachedTransformedVerts[0]），cached[1] = 上一批；−1 = 未初始化 / 越过簇顶点数
    let cached0 = new Int32Array(32).fill(-1);
    let cached1 = new Int32Array(32).fill(-1);
    let numCachedVerts = 0;
    for (let first = 0; first < triCount; first += 32) {
        const resolved: Array<{ tri: number; s: Int32Array; tv: Int32Array }> = [];
        for (let lane = 0; lane < 32; lane++) {
            const tri = first + lane;
            const valid = tri < triCount;
            const s = valid
                ? Int32Array.from([slots[tri * 3], slots[tri * 3 + 1], slots[tri * 3 + 2]])
                : new Int32Array(3);
            const tv = new Int32Array(3);
            for (let k = 0; k < 3; k++) {
                tv[k] = ((s[k] - numCachedVerts) >>> 0) & 32 ? cached0[s[k] & 31] : cached1[s[k] & 31];
            }
            resolved.push({ tri, s, tv });
        }
        // while( WaveActiveAnyTrue( MaxVertIndex >= NumCachedVerts ) )——MaxVertIndex = max( VertIndexes.y, VertIndexes.z )
        const anyLaneNeeds = (): boolean =>
            resolved.some(r => Math.max(r.s[1], r.s[2]) >= numCachedVerts);
        while (anyLaneNeeds()) {
            const prev = cached0;
            const next = new Int32Array(32);
            for (let lane = 0; lane < 32; lane++) {
                const laneVertIndex = numCachedVerts + lane;
                next[lane] = laneVertIndex < vertexCount ? laneVertIndex : -1;
            }
            cached1 = prev;
            cached0 = next;
            for (const r of resolved) {
                for (let k = 0; k < 3; k++) {
                    if (r.s[k] >= numCachedVerts) r.tv[k] = cached0[r.s[k] & 31];
                }
            }
            numCachedVerts += 32;
        }
        for (const r of resolved) {
            if (r.tri < triCount) {
                out[r.tri * 3] = r.tv[0];
                out[r.tri * 3 + 1] = r.tv[1];
                out[r.tri * 3 + 2] = r.tv[2];
            }
        }
    }
    return out;
}

/**
 * UE VerifyClusterConstraints（NaniteEncodeConstrain.cpp:305-345）的逐三角形检查：
 * 截至当前三角形的最大顶点槽位号与该三角形每个槽位号的差都 < NANITE_CONSTRAINED_CLUSTER_CACHE_SIZE（32）。
 * 返回第一个违反的三角形号，全部满足 = −1。
 */
export function findConstraintViolation(slots: ArrayLike<number>, cacheSize = 32): number {
    const triCount = Math.floor(slots.length / 3);
    let maxVertexIndex = 0;
    for (let i = 0; i < triCount; i++) {
        // MaxVertexIndex = Max(MaxVertexIndex, Max3(Index0, Index1, Index2));
        maxVertexIndex = Math.max(
            maxVertexIndex,
            slots[i * 3],
            slots[i * 3 + 1],
            slots[i * 3 + 2]
        );
        // check(MaxVertexIndex - IndexN < NANITE_CONSTRAINED_CLUSTER_CACHE_SIZE)
        for (let k = 0; k < 3; k++) {
            if (maxVertexIndex - slots[i * 3 + k] >= cacheSize) return i;
        }
    }
    return -1;
}
