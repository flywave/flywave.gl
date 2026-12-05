/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck — TSL-typed node graph (same convention as ViewRenderManager)
/**
 * UE 5.8.4 Nanite 光栅器的三角形部分（Engine/Shaders/Private/Nanite/）的 TSL 转写：
 *   NaniteRasterizer.ush           FRasterTri / SetupTriangle（:5-130）/ RasterizeTri_Rect（:132-180）/
 *                                  RasterizeTri_Scanline（:229-289）/ RasterizeTri_Adaptive（:291-299）
 *   NaniteRasterizationCommon.ush  CalculateSubpixelCoordinates（:60-66）
 *   NaniteRasterizer.usf           CreateRaster 的视口变换（:245-299，非 VIRTUAL_TEXTURE_TARGET）；
 *                                  像素可编程路径的 wave 寄存器滚动顶点缓存（ClusterRasterize :604-749）
 * CPU 孪生（纯 TS，单元测试基准）在 NaniteRasterRules.ts，两边逐行对应。
 *
 * 数值口径：UE 的 "16.8 / 4.8 / 8.16 fixed point" 都是对 1/256 像素单位整数的定点编码，
 * 值域 ≤ 视口 × 256 < 2^24，f32 精确表示；像素坐标用 uint（钳裁剪后非负），边函数与常数用 f32。
 */

import { ExpressionNode } from "three/webgpu";
import type { Node, NodeBuilder } from "three/webgpu";
import {
    If,
    Loop,
    ceil,
    clamp,
    float,
    floor,
    localId,
    max,
    min,
    select,
    subgroupAny,
    subgroupShuffle,
    uint,
    vec2,
    vec3,
    vec4
} from "three/tsl";

/** UE NaniteDefinitions.h:5-6：NANITE_SUBPIXEL_SAMPLES = 1 << NANITE_SUBPIXEL_BITS（8） */
export const SUBPIXEL_SAMPLES = 256;
/** UE NaniteRasterizer.usf:301-305：非 PATCHES 置换的 VERTEX_CACHE_SIZE（= NANITE_MAX_CLUSTER_VERTICES） */
export const VERTEX_CACHE_SIZE = 256;
/** UE NaniteRasterizer.ush:73：Tri.MaxPixel = min( Tri.MaxPixel, Tri.MinPixel + 63 ) */
export const MAX_RASTER_EXTENT = 63;

/** UE FRasterTri（NaniteRasterizer.ush:5-26） */
export interface RasterTri {
    /** int2，inclusive 像素包围矩形（已钳到裁剪矩形与 MinPixel + 63 上限；f32 整数值） */
    minPx: Node;
    maxPx: Node;
    /** float2，顶点子像素坐标之差（1/256 像素单位） */
    edge01: Node;
    edge12: Node;
    edge20: Node;
    /** float，半平面常数（已减填充约定偏移、已除以 SubpixelSamples） */
    c0: Node;
    c1: Node;
    c2: Node;
    /** float3：DepthPlane.x = Verts[0].z，yz = (z1 − z0, z2 − z0)·ScaleToUnit */
    depthPlane: Node;
    /** float3 InvW = (Verts[0].w, Verts[1].w, Verts[2].w) */
    invW: Node;
    /** float3 Barycentrics_dx / dy（每像素一步的屏幕重心系数增量） */
    baryDx: Node;
    baryDy: Node;
    /** bool bIsValid（1 = 有效：通过绕序判定且包围矩形非空） */
    valid: Node;
    /** 诊断用：绕序判定后（背面剔除 / 换绕序）、包围矩形判定前的 bIsValid */
    windingOk: Node;
}

/** UE FWritePixel：WritePixel( uint2 PixelPos, float3 C, FRasterTri Tri ) */
export type PixelWriter = (x: Node, y: Node, cx0: Node, cx1: Node, cx2: Node) => void;

/**
 * UE CalculateSubpixelCoordinates（NaniteRasterizationCommon.ush:60-66）配 CreateRaster 的
 * 视口变换（NaniteRasterizer.usf:245-299，非 VSM）：
 *   ViewportScale = float2(0.5, -0.5) * ViewSize * NANITE_SUBPIXEL_SAMPLES
 *   ViewportBias  = 0.5 * ViewSize * NANITE_SUBPIXEL_SAMPLES + 0.5
 *   Subpixel = float4( PointClip.xyz, 1 ) / PointClip.w;
 *   Subpixel.xy = floor( Subpixel.xy * ViewportScale + ViewportBias );
 * 返回 (x, y) = 1/256 像素单位的整数码（帧缓冲原点在左上、y 向下——DX11 视口约定，WebGPU 相同），
 * z = NDC 深度，w = 1 / 裁剪 w。
 */
export function subpixelCoordinates(clip: Node, viewport: Node): Node {
    const viewSize = viewport.mul(SUBPIXEL_SAMPLES).toVar();
    const sp = vec4(clip.xyz, 1.0).div(clip.w).toVar();
    const xy = floor(
        sp.xy.mul(viewSize.mul(vec2(0.5, -0.5))).add(viewSize.mul(0.5).add(0.5))
    ).toVar();
    return vec4(xy, sp.z, sp.w);
}

/**
 * UE SetupTriangle< NANITE_SUBPIXEL_SAMPLES, bBackFaceCull >（NaniteRasterizer.ush:28-130）。
 * verts = 三个顶点的子像素裁剪坐标（subpixelCoordinates 的输出）。裁剪矩形 = 整个视口
 * （Raster.ScissorRect = NaniteView.ViewRect = (0, 0, ViewSize.x, ViewSize.y)）。
 */
export function setupTriangle(
    v0: Node,
    v1: Node,
    v2: Node,
    backFaceCull: boolean,
    viewport: Node
): RasterTri {
    // 16.8 fixed point
    const vert0 = v0.xy.toVar();
    const vert1 = v1.xy.toVar();
    const vert2 = v2.xy.toVar();

    // 4.8 fixed point
    const edge01 = vert0.sub(vert1).toVar();
    const edge12 = vert1.sub(vert2).toVar();
    const edge20 = vert2.sub(vert0).toVar();

    const detXY = edge01.y.mul(edge20.x).sub(edge01.x.mul(edge20.y));
    // Tri.bBackFace = (DetXY >= 0.0f);
    const backFace = detXY.greaterThanEqual(0.0);
    // Tri.bIsValid = true;
    const valid = uint(1).toVar();
    if (backFaceCull) {
        // if( bBackFaceCull ) Tri.bIsValid = !Tri.bBackFace;
        If(backFace, () => {
            valid.assign(uint(0));
        });
    } else {
        // BRANCH if( !bBackFaceCull && Tri.bBackFace ) —— Swap winding order
        If(backFace, () => {
            edge01.assign(edge01.negate());
            edge12.assign(edge12.negate());
            edge20.assign(edge20.negate());
        });
    }

    // 诊断快照：绕序判定后的 bIsValid
    const windingOk = valid.toVar();

    // Bounding rect
    const minSubpixel = min(min(vert0, vert1), vert2).toVar();
    const maxSubpixel = max(max(vert0, vert1), vert2).toVar();

    // Round to nearest pixel
    const minPx = floor(minSubpixel.add(SUBPIXEL_SAMPLES / 2 - 1).mul(1.0 / SUBPIXEL_SAMPLES)).toVar();
    const maxPx = floor(maxSubpixel.sub(SUBPIXEL_SAMPLES / 2 + 1).mul(1.0 / SUBPIXEL_SAMPLES)).toVar();

    // Scissor: Tri.MinPixel = max( Tri.MinPixel, ScissorRect.xy ); Tri.MaxPixel = min( Tri.MaxPixel, ScissorRect.zw - 1 );
    minPx.assign(max(minPx, vec2(0.0)));
    maxPx.assign(min(maxPx, viewport.sub(1.0)));

    // Limit the rasterizer bounds to a sensible max.
    maxPx.assign(min(maxPx, minPx.add(MAX_RASTER_EXTENT)));

    // Cull when no pixels covered: if( any( Tri.MinPixel > Tri.MaxPixel ) ) Tri.bIsValid = false;
    If(
        minPx.x.greaterThan(maxPx.x).or(minPx.y.greaterThan(maxPx.y)),
        () => {
            valid.assign(uint(0));
        }
    );

    // Rebase off MinPixel with half pixel offset
    const baseSubpixel = minPx.mul(SUBPIXEL_SAMPLES).add(SUBPIXEL_SAMPLES / 2);
    vert0.subAssign(baseSubpixel);
    vert1.subAssign(baseSubpixel);
    vert2.subAssign(baseSubpixel);

    // Half-edge constants
    const c0 = edge12.y.mul(vert1.x).sub(edge12.x.mul(vert1.y)).toVar();
    const c1 = edge20.y.mul(vert2.x).sub(edge20.x.mul(vert2.y)).toVar();
    const c2 = edge01.y.mul(vert0.x).sub(edge01.x.mul(vert0.y)).toVar();

    // Sum C before nudging for fill convention. Afterwards it could be zero.
    const scaleToUnit = float(SUBPIXEL_SAMPLES).div(c0.add(c1).add(c2)).toVar();

    // Correct for fill convention
    // Top left rule for CCW
    c0.subAssign(clamp(edge12.y.add(clamp(float(1.0).sub(edge12.x), 0.0, 1.0)), 0.0, 1.0));
    c1.subAssign(clamp(edge20.y.add(clamp(float(1.0).sub(edge20.x), 0.0, 1.0)), 0.0, 1.0));
    c2.subAssign(clamp(edge01.y.add(clamp(float(1.0).sub(edge01.x), 0.0, 1.0)), 0.0, 1.0));

    // Scale C0/C1/C2 down by SubpixelSamples instead of scaling Edge01/Edge12/Edge20 up.
    const cScale = 1.0 / SUBPIXEL_SAMPLES;
    c0.mulAssign(cScale);
    c1.mulAssign(cScale);
    c2.mulAssign(cScale);

    const baryDx = vec3(edge12.y.negate(), edge20.y.negate(), edge01.y.negate())
        .mul(scaleToUnit)
        .toVar();
    const baryDy = vec3(edge12.x, edge20.x, edge01.x).mul(scaleToUnit).toVar();
    // Tri.DepthPlane.yz *= ScaleToUnit;
    const depthPlane = vec3(
        v0.z,
        v1.z.sub(v0.z).mul(scaleToUnit),
        v2.z.sub(v0.z).mul(scaleToUnit)
    ).toVar();

    return {
        minPx,
        maxPx,
        edge01,
        edge12,
        edge20,
        c0,
        c1,
        c2,
        depthPlane,
        invW: vec3(v0.w, v1.w, v2.w).toVar(),
        baryDx,
        baryDy,
        valid,
        windingOk
    };
}

/**
 * UE RasterizeTri_Rect（NaniteRasterizer.ush:132-180）。UE 是 while(true) + break，
 * 这里按 [MinPixel, MaxPixel]（inclusive）计数——每个像素上的浮点运算序列与 UE 逐条相同：
 * 每行第一个像素用行首常数判定，其后每像素 C −= Edge.y，每行 C += Edge.x。
 */
export function rasterizeTriRect(tri: RasterTri, write: PixelWriter): void {
    const cy0 = tri.c0.toVar();
    const cy1 = tri.c1.toVar();
    const cy2 = tri.c2.toVar();
    const minX = uint(tri.minPx.x).toVar();
    const maxX = uint(tri.maxPx.x).toVar();

    Loop(
        { name: "y", start: uint(tri.minPx.y), end: uint(tri.maxPx.y).add(uint(1)), type: "uint" },
        ({ y }) => {
            // int x = Tri.MinPixel.x; if( min3(CY0, CY1, CY2) >= 0 ) WritePixel( uint2(x,y), float3(CY0, CY1, CY2), Tri );
            If(min(min(cy0, cy1), cy2).greaterThanEqual(0.0), () => {
                write(minX, y, cy0, cy1, cy2);
            });
            // if (x < Tri.MaxPixel.x) { CX = CY - Edge.y; x++; while (true) { … } }
            If(minX.lessThan(maxX), () => {
                const cx0 = cy0.sub(tri.edge12.y).toVar();
                const cx1 = cy1.sub(tri.edge20.y).toVar();
                const cx2 = cy2.sub(tri.edge01.y).toVar();
                Loop(
                    { name: "x", start: minX.add(uint(1)), end: maxX.add(uint(1)), type: "uint" },
                    ({ x }) => {
                        If(min(min(cx0, cx1), cx2).greaterThanEqual(0.0), () => {
                            write(x, y, cx0, cx1, cx2);
                        });
                        cx0.subAssign(tri.edge12.y);
                        cx1.subAssign(tri.edge20.y);
                        cx2.subAssign(tri.edge01.y);
                    }
                );
            });
            // CY0 += Tri.Edge12.x; CY1 += Tri.Edge20.x; CY2 += Tri.Edge01.x; y++;
            cy0.addAssign(tri.edge12.x);
            cy1.addAssign(tri.edge20.x);
            cy2.addAssign(tri.edge01.x);
        }
    );
}

/**
 * UE RasterizeTri_Scanline（NaniteRasterizer.ush:229-289）：行中心与三条边的交点夹出
 * [x0, x1]，只走这一段。UE 的 for( float x = x0; x <= x1; x++ ) 等价于
 * floor(x1) − x0 + 1 个像素（x0 = ceil(…) 为整数），x0 > x1 时为 0 个。
 *
 * 起点钳到 0：三角形跨过视口左缘时开边的交点在 MinPixel 左侧（负值），UE 在那里会以
 * 负 x 调 WritePixel——越界写入被丢弃；WGSL 负浮点转 uint 是不确定值，不能照搬这个越界。
 */
export function rasterizeTriScanline(tri: RasterTri, write: PixelWriter): void {
    const cy0 = tri.c0.toVar();
    const cy1 = tri.c1.toVar();
    const cy2 = tri.c2.toVar();
    // float3 Edge012 = { Tri.Edge12.y, Tri.Edge20.y, Tri.Edge01.y };
    const edge012 = vec3(tri.edge12.y, tri.edge20.y, tri.edge01.y).toVar();
    // bool3 bOpenEdge = Edge012 < 0;
    const bOpenEdge = edge012.lessThan(0.0);
    // float3 InvEdge012 = select( Edge012 == 0, 1e8, rcp( Edge012 ) );
    const invEdge012 = select(edge012.equal(0.0), vec3(1e8), vec3(1.0).div(edge012)).toVar();
    const maxRelX = tri.maxPx.x.sub(tri.minPx.x).toVar();

    Loop(
        { name: "y", start: uint(tri.minPx.y), end: uint(tri.maxPx.y).add(uint(1)), type: "uint" },
        ({ y }) => {
            // No longer fixed point
            const crossX = vec3(cy0, cy1, cy2).mul(invEdge012).toVar();
            const minX = select(bOpenEdge, crossX, vec3(0.0)).toVar();
            const maxX = select(bOpenEdge, vec3(maxRelX), crossX).toVar();

            // float x0 = ceil( max3( MinX.x, MinX.y, MinX.z ) );
            const x0 = max(ceil(max(max(minX.x, minX.y), minX.z)), 0.0).toVar();
            // float x1 = min3( MaxX.x, MaxX.y, MaxX.z );
            const x1 = min(min(maxX.x, maxX.y), maxX.z).toVar();

            const cx0 = cy0.sub(x0.mul(tri.edge12.y)).toVar();
            const cx1 = cy1.sub(x0.mul(tri.edge20.y)).toVar();
            const cx2 = cy2.sub(x0.mul(tri.edge01.y)).toVar();

            // x0 += Tri.MinPixel.x; x1 += Tri.MinPixel.x;
            // NOTE: In some cases x0 > x1 and we need to avoid writing pixels in those situations
            const count = uint(
                clamp(floor(x1).sub(x0).add(1.0), 0.0, MAX_RASTER_EXTENT + 2)
            ).toVar();
            const xFirst = uint(tri.minPx.x).add(uint(x0)).toVar();

            Loop(count, ({ i }) => {
                const x = xFirst.add(uint(i));
                // if (min3(CX0, CX1, CX2) >= 0) WritePixel(uint2(x, y), float3(CX0, CX1, CX2), Tri);
                If(min(min(cx0, cx1), cx2).greaterThanEqual(0.0), () => {
                    write(x, y, cx0, cx1, cx2);
                });
                cx0.subAssign(tri.edge12.y);
                cx1.subAssign(tri.edge20.y);
                cx2.subAssign(tri.edge01.y);
            });

            cy0.addAssign(tri.edge12.x);
            cy1.addAssign(tri.edge20.x);
            cy2.addAssign(tri.edge01.x);
        }
    );
}

/**
 * UE WaveReadLaneAt( Value, Id )（HLSL wave 内建）在 32 线程工作组上的等价 = WGSL
 * subgroupShuffle( Value, Id )（按 invocation 号读任意 lane 的值；subgroupBroadcast 的 lane 号
 * 在 Metal 上必须是常量表达式——Tint 报 "the 'sourceLaneIndex' argument of 'subgroupBroadcast'
 * must be a const-expression"——而这里的 lane 号 = 三角形顶点槽位 & 31，逐 lane 不同）。
 * 逐分量读，且分量与 lane 号都转成 f32 再读回来：three r187 的 SubgroupFunctionNode 对向量值会把
 * lane 号也按向量类型输出（WGSL 没有这个重载），两个标量参数等长时又把【第二个参数的类型】
 * 当成返回类型——f32 分量配 u32 lane 号会生成 u32(分量) → subgroupShuffle → f32(…)，顶点的
 * NDC 深度与 1/w 被截成 0；lane 号是整数，转 f32 不丢精度，生成的是 i32(lane)。
 * （HLSL 对结构体的 WaveReadLaneAt 同样被编译器拆成逐成员的。）
 */
export function waveReadLaneAt4(value: Node, id: Node): Node {
    return vec4(
        subgroupShuffle(float(value.x), float(id)),
        subgroupShuffle(float(value.y), float(id)),
        subgroupShuffle(float(value.z), float(id)),
        subgroupShuffle(float(value.w), float(id))
    );
}

export function waveReadLaneAt2(value: Node, id: Node): Node {
    return vec2(
        subgroupShuffle(float(value.x), float(id)),
        subgroupShuffle(float(value.y), float(id))
    );
}

/** UE 像素可编程路径的滚动缓存状态（NaniteRasterizer.usf:604-611） */
export interface RollingVertexCache {
    /** uint NumCachedVerts = 0（已补进缓存的顶点数，32 的倍数） */
    numCachedVerts: Node;
    /** FNaniteTransformedVert CachedTransformedVerts[0]：最近一批顶点的 PointSubpixelClip */
    cached0: Node;
    /** CachedTransformedVerts[1]：上一批 */
    cached1: Node;
    /** 同两批的 CustomizedUVs（材质逐像素求值用） */
    cachedUv0: Node;
    cachedUv1: Node;
}

export function createRollingVertexCache(): RollingVertexCache {
    return {
        numCachedVerts: uint(0).toVar(),
        cached0: vec4(0.0).toVar(),
        cached1: vec4(0.0).toVar(),
        cachedUv0: vec2(0.0).toVar(),
        cachedUv1: vec2(0.0).toVar()
    };
}

/**
 * UE 像素可编程路径三角形循环体的缓存部分（NaniteRasterizer.usf:626-708）：从 VertIndexes 查到
 * 本轮三角形的三个顶点（:626-651），while( WaveActiveAnyTrue( MaxVertIndex >= NumCachedVerts ) )
 * 每轮让每个 lane 变换一个顶点（NumCachedVerts + GroupThreadIndex）滚进窗口（:655-708）。
 * 顶点序号满足 UE ConstrainClusterFIFO 的 32 尾随窗口约束，所以每个三角形的顶点要么在上一批、
 * 要么在本轮补进的批里。
 *
 * 调用点必须是一致控制流（整个 workgroup = 一个 32 宽子组一起执行）：UE 的这个循环也在
 * for( FirstTriIndex ) 顶层。s = 本 lane 三角形的三个簇内顶点槽位（无效 lane 传 0）。
 */
export function pullRollingVertex(
    cache: RollingVertexCache,
    s: readonly [Node, Node, Node],
    numVerts: Node,
    fetchSubpixel: (slot: Node) => Node,
    fetchUv: (slot: Node) => Node
): { subpixel: [Node, Node, Node]; uv: [Node, Node, Node] } {
    const numCachedVerts = cache.numCachedVerts;
    const cached0 = cache.cached0;
    const cached1 = cache.cached1;
    const cachedUv0 = cache.cachedUv0;
    const cachedUv1 = cache.cachedUv1;
    // FCachedVertex TriangleVerts[3];
    const tv: Node[] = [];
    const tu: Node[] = [];
    for (let k = 0; k < 3; k++) {
        // const uint Index = VertIndexes[k];
        // const A = WaveReadLaneAt( CachedTransformedVerts[0], Index & 31 );
        // const B = WaveReadLaneAt( CachedTransformedVerts[1], Index & 31 );
        const lane = s[k].bitAnd(uint(31)).toVar();
        const a = waveReadLaneAt4(cached0, lane).toVar();
        const aUv = waveReadLaneAt2(cachedUv0, lane).toVar();
        const b = waveReadLaneAt4(cached1, lane).toVar();
        const bUv = waveReadLaneAt2(cachedUv1, lane).toVar();
        // if( ( Index - NumCachedVerts ) & 32 ) Vert = A; else Vert = B;
        const v = vec4(0.0).toVar();
        const u = vec2(0.0).toVar();
        If(
            s[k].sub(numCachedVerts).bitAnd(uint(32)).notEqual(uint(0)),
            () => {
                v.assign(a);
                u.assign(aUv);
            }
        ).Else(() => {
            v.assign(b);
            u.assign(bUv);
        });
        tv.push(v);
        tu.push(u);
    }
    // const uint MaxVertIndex = max( VertIndexes.y, VertIndexes.z );
    const maxVertIndex = max(s[1], s[2]).toVar();
    // while( WaveActiveAnyTrue( MaxVertIndex >= NumCachedVerts ) )
    Loop(subgroupAny(maxVertIndex.greaterThanEqual(numCachedVerts)), () => {
        // const uint LaneVertIndex = NumCachedVerts + GroupThreadIndex;
        const laneVertIndex = numCachedVerts.add(localId.x).toVar();
        const vertClip = vec4(0.0).toVar();
        const vertUv = vec2(0.0).toVar();
        // BRANCH if( LaneVertIndex < Cluster.NumVerts ) { Vert.TransformedVert = Fetch…;
        //   Vert.PointSubpixelClip = CalculateSubpixelCoordinates( Raster, Vert.TransformedVert.PointClip ); }
        If(laneVertIndex.lessThan(numVerts), () => {
            vertClip.assign(fetchSubpixel(laneVertIndex));
            vertUv.assign(fetchUv(laneVertIndex));
        });
        // GroupMemoryBarrierWithGroupSync()（单波工作组：滚动窗口在各线程的寄存器里，
        // 无 groupshared 写入需要同步）
        // CachedTransformedVerts[1] = CachedTransformedVerts[0];
        // CachedTransformedVerts[0] = Vert.TransformedVert;
        // VertexCache_PointSubpixelClip[LaneVertIndex & 63] = Vert.PointSubpixelClip;
        cached1.assign(cached0);
        cached0.assign(vertClip);
        cachedUv1.assign(cachedUv0);
        cachedUv0.assign(vertUv);
        // UNROLL for k: Vert.TransformedVert = WaveReadLaneAt( CachedTransformedVerts[0], Index & 31 );
        //   if( Index >= NumCachedVerts ) TriangleVerts[k] = Vert;
        for (let k = 0; k < 3; k++) {
            const lane = s[k].bitAnd(uint(31)).toVar();
            const fresh = waveReadLaneAt4(cached0, lane).toVar();
            const freshUv = waveReadLaneAt2(cachedUv0, lane).toVar();
            If(s[k].greaterThanEqual(numCachedVerts), () => {
                tv[k].assign(fresh);
                tu[k].assign(freshUv);
            });
        }
        // NumCachedVerts += 32;
        numCachedVerts.addAssign(uint(32));
    });
    return { subpixel: [tv[0], tv[1], tv[2]], uv: [tu[0], tu[1], tu[2]] };
}

/**
 * 像素可编程路径内核的 WGSL 全局指令：`diagnostic( off, subgroup_uniformity );`
 *
 * 为什么需要：UE 像素可编程路径的顶点滚动缓存（NaniteRasterizer.usf:600-749）靠
 *   while( WaveActiveAnyTrue( MaxVertIndex >= NumCachedVerts ) )
 * 逐批补顶点，循环体里用 WaveReadLaneAt 读 wave 寄存器（= WGSL subgroupShuffle）。
 * WGSL 的静态一致性分析只在启用 subgroup_uniformity 语言扩展时才把 subgroup 内建的返回值
 * 当作一致值；本机 Dawn（Chrome 158 / Metal）不提供该扩展，分析把 subgroupAny 的结果判为
 * "可能非一致"→ 以它为条件的循环体是非一致控制流 → 其中的 subgroupShuffle 报
 * "'subgroupShuffle' must only be called from subgroup uniform control flow"。循环次数由 32 个
 * lane 的数据决定，换成"一致值"的写法都绕不开：groupshared 标志 + 屏障同样被拒（屏障自身
 * 要求一致控制流），而把整个簇的顶点一次装完在语义上是错的（窗口只留最近两批，后面的批会
 * 冲掉前面批的三角形还要用的顶点）。WGSL 规范给这类情况的标准出口是诊断过滤——该诊断
 * "severity defaults to an error, but can be controlled by a diagnostic filter"。
 * 运行时语义本机实测：32 线程工作组 = 一个子组，循环条件对全组一致，subgroupShuffle 读数正确。
 * three r187 自己也在着色器头部发 `diagnostic( off, derivative_uniformity );`（同一类诊断）。
 *
 * 怎么发出去：WGSL 要求 diagnostic 指令在模块作用域、所有声明之前；three r187 的
 * WGSLNodeBuilder 唯一的全局指令出口是 enableDirective(name)（固定拼成 `enable ${name};`），
 * 这里借它把 diagnostic 指令一并带上。
 *
 * 用法：Fn 回调的第一条语句 `nodeObject(new SubgroupUniformityDiagnostic()).toStack()`。
 */
export class SubgroupUniformityDiagnostic extends ExpressionNode {
    constructor() {
        super("", "void");
    }

    setup(builder: NodeBuilder) {
        (builder as unknown as { enableDirective(name: string): void }).enableDirective(
            "subgroups;\ndiagnostic( off, subgroup_uniformity );\nenable subgroups"
        );
        return super.setup(builder);
    }
}
