/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck — TSL-typed node graph (same convention as ViewRenderManager)
/**
 * 软件光栅（UE Nanite 光栅器移植）。数据流 = UE NaniteClusterCulling → NaniteRasterBinning →
 * NaniteRasterizer：
 *
 *   NaniteClusterCulling.usf —— 剔除阶段逐簇路由：SmallEnoughToDraw 里
 *                               ProjectedEdgeScale < |EdgeLength| · LODScaleHW 的簇、碰近/远裁剪面的簇
 *                               带 NANITE_CULLING_FLAG_USE_HW 发射到可见簇缓冲的硬件段；其余进软件段。
 *                               （实现在 GpuCutPipeline）
 *   NaniteRasterBinning.usf  —— 可见簇按材质区间分箱：COUNT → RESERVE → FINALIZE → SCATTER，
 *                               每个光栅组（材质）一段连续条目 (VisibleIndex, RangeStart, RangeNum)，
 *                               软件段在前（逆序）、硬件段在后。（实现在 GpuCutPipeline）
 *   NaniteRasterizer.ush     —— FRasterTri / SetupTriangle（1/256 像素定点的边函数、包围矩形
 *                               钳位 MaxPixel = MinPixel + 63、背面剔除 / 换绕序、左上填充约定、
 *                               深度平面与重心导数）/ RasterizeTri_Rect / RasterizeTri_Scanline /
 *                               RasterizeTri_Adaptive（WaveActiveAnyTrue 宽 > 4 走扫描线）。
 *   NaniteRasterizer.usf     —— MicropolyRasterize → ClusterRasterize：一个 workgroup 一个分箱条目 =
 *                               一个簇的一个材质区间；一线程一三角形；逐光栅组间接派发
 *                               （DispatchRasterBins）。簇内顶点缓存两条置换（按材质是否像素可编程）：
 *                               不透明 = 64 线程 + groupshared 全簇缓存；
 *                               masked = 32 线程（一个 wave）+ wave 寄存器滚动窗口
 *                               （依赖构建链 ConstrainClusterFIFO 的 32 尾随窗口约束）。
 *   NaniteRasterizationCommon.ush —— CalculateSubpixelCoordinates / CalculateBarycentrics /
 *                               TNaniteWritePixel（EarlyDepthTest → EvaluatePixel 材质 mask → Write）。
 *   NaniteWritePixel.ush     —— 可见性缓冲写入：fallback32 两遍（先 depth atomicMax，再重放写
 *                               payload）；atomic-vec2u-min-max 设备上 vec2u 打包单遍
 *                               （= UE ImageInterlockedMaxUInt64(PixelValue, DepthInt)）。
 *   HWRasterizeVS            —— 硬件段：实例化绘制、顶点拉取（批处理材质，见 NaniteRenderer）。
 *                               UE 的硬件路径只写可见性缓冲（片元 64 位图像原子）；WebGPU 片元
 *                               阶段不能写 storage buffer，本仓让硬件簇直接带材质画进主 pass，
 *                               靠深度缓冲与 resolve 裁决每像素胜者（已裁定的平台适配）。
 *   NaniteDepthExport.usf    —— resolve 材质 depthNode 直接写回场景深度。
 *   NaniteShadeBinning.usf   —— 每材质一张全屏三角形读可见性缓冲重建三角形并着色
 *                               （UnpackVisPixelX → 可见簇记录 → 三顶点；材质 = 工厂材质克隆）。
 *
 * 可见性缓冲载荷 = UE PackVisPixelX(可见簇下标, 簇内三角形号)（高 6 位 = pipelineId）。
 *
 * 三角形光栅的纯函数部分（FRasterTri / SetupTriangle / RasterizeTri_Rect / RasterizeTri_Scanline /
 * CalculateSubpixelCoordinates / wave 滚动顶点缓存）在同目录 NaniteRasterizerTriangle.ts，
 * CPU 孪生（单元测试基准）在 NaniteRasterRules.ts。
 */

import {
    BufferGeometry,
    DoubleSide,
    Float32BufferAttribute,
    FrontSide,
    Matrix4,
    Mesh,
    MeshBasicNodeMaterial,
    Object3D,
    IndirectStorageBufferAttribute,
    StorageBufferAttribute,
    Vector2,
    Vector3,
    Vector4,
    type BufferAttribute,
    type Node,
    type Texture,
    type WebGPURenderer
} from "three/webgpu";
import {
    Discard,
    Fn,
    If,
    Loop,
    bitAnd,
    cameraProjectionMatrix,
    cameraProjectionMatrixInverse,
    cameraWorldMatrix,
    computeKernel,
    cross,
    log2,
    materialReference,
    shiftRight,
    atomicAdd,
    atomicLoad,
    atomicMax,
    atomicStore,
    bitcast,
    ceil,
    clamp,
    dot,
    float,
    floor,
    globalId,
    instanceIndex,
    int,
    ivec2,
    mat4,
    max,
    min,
    mrt,
    nodeObject,
    normalize,
    positionGeometry,
    cameraViewMatrix,
    screenCoordinate,
    select,
    smoothstep,
    storage,
    localId,
    subgroupAny,
    texture,
    uint,
    uniform,
    uvec2,
    vec2,
    vec3,
    vec4,
    workgroupArray,
    workgroupBarrier,
    workgroupId
} from "three/tsl";
import type { Camera, ComputeNode, Material } from "three/webgpu";
import {
    BIN_DATA_STRIDE,
    BIN_META_STRIDE,
    getResolveViz,
    INSTANCE_PREV_UVP,
    INSTANCE_STRIDE,
    INSTANCE_UVP,
    type GpuCutPipeline
} from "./NaniteCutPipeline";
import type { NaniteVelocityProvider } from "./NaniteSystem";
import { resolvePlaneNdcZ } from "./NaniteVelocityMath";
import { NANITE_CULLING_FLAG, VISIBLE_CLUSTER_DWORDS } from "./NaniteVisibleCluster";
import type { NaniteWpoBinding } from "./NaniteWorldPositionOffset";
import { tangentSpaceNormalMap, wireStandardTextureSlots } from "./NaniteMaterialSlots";
import { createScreenDoorFade, type ScreenDoorFade } from "../../hlod/screenDoorFade";
import { atomicStoreMaxVec2u } from "./NaniteAtomicVec2";
import { runNaniteComputeBatch, type NaniteComputeDispatch } from "./NaniteComputeBatch";
import {
    SubgroupUniformityDiagnostic,
    VERTEX_CACHE_SIZE,
    createRollingVertexCache,
    pullRollingVertex,
    rasterizeTriRect,
    rasterizeTriScanline,
    setupTriangle,
    subpixelCoordinates,
    type PixelWriter,
    type RasterTri
} from "./NaniteRasterizerTriangle";
import type { VisibilityWriteMode } from "./NaniteCapabilities";

type StorageNode = ReturnType<typeof storage>;

/**
 * three 的 `mrtNode` 只在 `NodeMaterial` 上声明（Material 基类没有）。resolve 材质恒为
 * 节点材质（克隆自工厂材质，`clone()` 保留 mrtNode 槽位），这里只借用该槽位。
 */
type MrtMaterial = Material & { mrtNode: unknown };

/**
 * 由可见簇记录 + 簇内三角形号解码出的一个三角形（UE ClusterRasterize 的
 * FetchClusterRef → GetVisibleCluster → DecodeTriangleIndices）：
 * p0/p1/p2 = 打包索引（高 8 位实例号，低 24 位 = 簇 arena 基址 + 簇内顶点槽位，
 * 与硬件批处理材质的 vertex_index 约定一致），mat = 材质段号。
 */
interface DecodedTriangle {
    p0: Node;
    p1: Node;
    p2: Node;
    inst: Node;
}

/** UE NaniteDefinitions.h:21-22 NANITE_MAX_CLUSTER_TRIANGLES = 128：簇内三角形循环上界 */
const MAX_CLUSTER_TRIANGLES = 128;

/** 光栅 pass：depth / payload = 32 位原子两遍回退；fused = 64 位原子单遍 */
type RasterPass = "depth" | "payload" | "fused";
/** 1×1 白贴图（无 baseColor 贴图的材质用） */
// three r187 的 bitcast 代理只收 (value, targetType) 两参；输入类型由值节点推断
const floatBitsToUint = (value: Node): Node => bitcast(value, "uint");
const uintBitsToFloat = (value: Node): Node => bitcast(value, "float");

/** 边函数（UE SetupTriangle；定点是精度/性能优化，这里用浮点等价） */
function edgeFunction(a: Node, b: Node, p: Node): Node {
    return b.x
        .sub(a.x)
        .mul(p.y.sub(a.y))
        .sub(b.y.sub(a.y).mul(p.x.sub(a.x)));
}

/**
 * 透视校正重心权重（UE Barycentrics.ush：w_i = E_i·invArea·invW_i）在三个位置的值：
 * 像素中心 c、沿 +x 一像素 x、沿 +y 一像素 y。UE 的 compute 材质 pass 同样没有硬件
 * 导数——NaniteRasterizationCommon.ush 的 CalculateBarycentrics（bPerspectiveCorrectDerivatives）
 * 就是把重心系数沿 x、y 各前进 1 像素做有限差分得到属性导数。
 *
 * 边函数 E(a,b,p) = (b.x−a.x)(p.y−a.y) − (b.y−a.y)(p.x−a.x) 对 p 线性：
 * ∂E/∂x = −(b.y−a.y)，∂E/∂y = (b.x−a.x)，所以 E(p+δ) = E(p) + δ·∇E。
 * s = 三顶点屏幕坐标，e = 三条边函数在 p 的值（与 s 同序：e[i] = E(s[i], s[i+1], p)），
 * invArea = 1/max(|area|,1e-6)、invW[i] = 1/max(顶点 w,1e-6)（调用方按三角形算一次，
 * 像素内只做乘法）。重心系数 i 用对边 (i+1, i+2) 的边函数。
 */
function shiftedBarycentricWeights(
    s: readonly [Node, Node, Node],
    e: readonly [Node, Node, Node],
    invArea: Node,
    invW: readonly [Node, Node, Node]
): {
    c: [Node, Node, Node];
    x: [Node, Node, Node];
    y: [Node, Node, Node];
} {
    const weights = (e01: Node, e12: Node, e20: Node): [Node, Node, Node] => [
        e12.mul(invArea).mul(invW[0]),
        e20.mul(invArea).mul(invW[1]),
        e01.mul(invArea).mul(invW[2])
    ];
    return {
        c: weights(e[0], e[1], e[2]),
        x: weights(
            e[0].sub(s[1].y.sub(s[0].y)),
            e[1].sub(s[2].y.sub(s[1].y)),
            e[2].sub(s[0].y.sub(s[2].y))
        ),
        y: weights(
            e[0].add(s[1].x.sub(s[0].x)),
            e[1].add(s[2].x.sub(s[1].x)),
            e[2].add(s[0].x.sub(s[2].x))
        )
    };
}

/** 透视校正属性插值：Σ w_i·a_i / Σ w_i */
function perspSample(w: readonly [Node, Node, Node], a0: Node, a1: Node, a2: Node): Node {
    return w[0].mul(a0).add(w[1].mul(a1)).add(w[2].mul(a2)).div(w[0].add(w[1]).add(w[2]).max(1e-6));
}

/**
 * 硬件隐式导数采样的各向同性 mip 级：WebGPU 的 ρ = max(|DDX|, |DDY|)、
 * level = log2(ρ)，即 MaterialTemplate.ush ComputeDecalMipmapLevel 的
 * 0.5·log2(max(|DDX|², |DDY|²))。放大区钳 0。
 */
function isotropicMipLevel(ddx: Node, ddy: Node): Node {
    return log2(max(dot(ddx, ddx), dot(ddy, ddy)).max(1.0)).mul(0.5);
}

/**
 * resolve 材质 masked alpha 判定的采样 mip：像素 mip 加 {@link MASK_ALPHA_MIP_BIAS} 级、
 * 钳到贴图 mip 链顶。纯函数供表驱动单测锁定偏置语义（NaniteMaskAlphaMipTest）。
 */
export const MASK_ALPHA_MIP_BIAS = 2;

export function resolveMaskAlphaMip(mip: number, mipMax: number): number {
    return Math.min(mip + MASK_ALPHA_MIP_BIAS, mipMax);
}

/** 裁剪坐标 → 屏幕像素（WebGPU NDC y 向上、帧缓冲原点左上） */
function clipToScreen(clip: Node, viewport: Node): Node {
    const invW = float(1.0).div(clip.w);
    return vec2(
        clip.x.mul(invW).mul(0.5).add(0.5).mul(viewport.x),
        float(1.0).sub(clip.y.mul(invW).mul(0.5).add(0.5)).mul(viewport.y)
    );
}

/** storage（列主序 16 floats）→ mat4 */
export function mat4FromStorage(buffer: StorageNode, base: Node): Node {
    const col = (c: number): Node =>
        vec4(
            buffer.element(base.add(uint(c * 4))),
            buffer.element(base.add(uint(c * 4 + 1))),
            buffer.element(base.add(uint(c * 4 + 2))),
            buffer.element(base.add(uint(c * 4 + 3)))
        );
    return mat4(col(0), col(1), col(2), col(3));
}

function vertexPosition(positions: StorageNode, index: Node): Node {
    return vec3(
        positions.element(index.mul(uint(3))),
        positions.element(index.mul(uint(3)).add(uint(1))),
        positions.element(index.mul(uint(3)).add(uint(2)))
    );
}

function vertexNormal(normals: StorageNode | null, index: Node): Node {
    if (!normals) return vec3(0.0, 0.0, 1.0);
    return vec3(
        normals.element(index.mul(uint(3))),
        normals.element(index.mul(uint(3)).add(uint(1))),
        normals.element(index.mul(uint(3)).add(uint(2)))
    );
}

/** SpeedTree 风通道 8 f32 读取：a=(枝权重,枝打包,锚x,锚y)、b=(锚z,叶缩放,生长打包,涟漪打包) */
function vertexWind(wind: StorageNode | null, index: Node): { a: Node; b: Node } | null {
    if (!wind) return null;
    const base = index.mul(uint(8));
    return {
        a: vec4(
            wind.element(base),
            wind.element(base.add(uint(1))),
            wind.element(base.add(uint(2))),
            wind.element(base.add(uint(3)))
        ),
        b: vec4(
            wind.element(base.add(uint(4))),
            wind.element(base.add(uint(5))),
            wind.element(base.add(uint(6))),
            wind.element(base.add(uint(7)))
        )
    };
}

function vertexUv(uvs: StorageNode | null, index: Node): Node {
    if (!uvs) return vec2(0.0);
    return vec2(uvs.element(index.mul(uint(2))), uvs.element(index.mul(uint(2)).add(uint(1))));
}

/** 诊断计数器句柄（buildRasterKernel 按是否记账构造） */
interface RasterDiag {
    add: (slot: number, value?: Node) => void;
    max: (slot: number, value: Node) => void;
}

/**
 * 光栅写入目标 = UE FRasterContext 的输出缓冲（EOutputBufferMode，NaniteCullRaster.h）：
 *   VisBuffer  = {@link NaniteVisibilityBuffer}（主 pass：depth + payload 两遍 / 64 位打包单遍）；
 *   DepthOnly  = {@link NaniteDepthBuffer}（阴影 pass：只有 OutDepthBuffer）。
 * 两者对 TNaniteWritePixel 暴露同一组接口：深度缓冲（atomic<u32>，InterlockedMax）、当前写入
 * 半区基址、写前清屏（UE AddClearVisBufferPass 的 bClearTarget 分支）。
 */
export interface NaniteRasterTarget {
    /** UE EOutputBufferMode::DepthOnly（NaniteRasterizer.usf:4 #define SHADOW_DEPTH_SHADER DEPTH_ONLY） */
    readonly depthOnly: boolean;
    /** 64 位原子融合写入（仅可见性缓冲） */
    readonly fused: boolean;
    readonly pixelCount: number;
    /** compute 阶段 atomic 写入的深度缓冲：UE OutDepthBuffer（DEPTH_ONLY）/ 两遍回退的深度遍 */
    readonly depth: StorageNode;
    /** 当前写入半区的基址（像素下标偏移）：可见性缓冲 = parity × N；深度专用 = 0 */
    curBase(): Node;
    /**
     * 行主序像素下标 → 本帧光栅写出的设备深度字（reversed-Z，0 = 空）。UE 两遍遮挡的帧中 HZB
     * （BuildHZBFurthest 的 RasterizedDepth）从这里起算。
     */
    depthWordAt(pixel: Node): Node;
    /** 写入前清屏（UE FRasterClearCS，NaniteRasterClear.usf） */
    clearForRaster(renderer: WebGPURenderer): void;
}

/**
 * UE FRasterClearCS（NaniteRasterClear.usf:33-43 默认置换 / :23-31 RASTER_CLEAR_TILED）：
 *
 *   [numthreads(8, 8, 1)]
 *   void RasterClear( uint3 PixelPos : SV_DispatchThreadID )
 *   {
 *       if (any(PixelPos.xy >= ClearRect.zw)) return;      // 默认
 *       ClearPixelPos(PixelPos.xy);
 *   }
 *   // TILED：TilePixelStart = TilePos.xy * 4; TilePixelEnd = min(TilePixelStart + 4, ClearRect.zw);
 *   //        for PixelX in [Start.x, End.x) for PixelY in [Start.y, End.y) ClearPixelPos
 *
 * ClearPixelPos 是置换点：RASTER_CLEAR_DEPTH → OutDepthBuffer[PixelPos.xy] = 0u；
 * 否则 OutVisBuffer64[PixelPos.xy] = PackUlongType(uint2(0u, 0u))。
 */
function buildRasterClearKernel(
    clearMaxX: ReturnType<typeof uniform>,
    clearMaxY: ReturnType<typeof uniform>,
    tiled: boolean,
    clearPixelPos: (pixelPos: Node) => void
): ComputeNode {
    return Fn(() => {
        // uint3 PixelPos : SV_DispatchThreadID
        const pixelPos = globalId.xy.toVar();
        if (!tiled) {
            // if (any(PixelPos.xy >= ClearRect.zw)) return;
            If(pixelPos.x.lessThan(clearMaxX).and(pixelPos.y.lessThan(clearMaxY)), () => {
                clearPixelPos(pixelPos);
            });
        } else {
            const start = pixelPos.mul(uint(4)).toVar();
            const end = min(start.add(uvec2(uint(4))), uvec2(clearMaxX, clearMaxY)).toVar();
            // for (uint PixelX = TilePixelStart.x; PixelX < TilePixelEnd.x; ++PixelX)
            Loop(
                { name: "px", start: start.x, end: end.x, type: "uint", condition: "<" },
                ({ px }) => {
                    // for (uint PixelY = TilePixelStart.y; PixelY < TilePixelEnd.y; ++PixelY)
                    Loop(
                        { name: "py", start: start.y, end: end.y, type: "uint", condition: "<" },
                        ({ py }) => {
                            clearPixelPos(uvec2(px, py));
                        }
                    );
                }
            );
        }
    })().computeKernel([8, 8, 1]);
}

/** FComputeShaderUtils::GetGroupCount(ClearSize, bTiled ? 32 : 8)：清屏派发的工作组数 */
function rasterClearDispatch(width: number, height: number, tiled: boolean): number[] {
    const groupPixels = tiled ? 32 : 8;
    return [Math.ceil(width / groupPixels), Math.ceil(height / groupPixels), 1];
}

/** 深度快照整块拷贝的派发组数（8×8 工作组逐像素搬，与清屏内核同款——1D 组数会超 65535 上限） */
export function depthSnapshotCopyDispatch(width: number, height: number): number[] {
    return [Math.ceil(width / 8), Math.ceil(height / 8), 1];
}

/**
 * 可见性缓冲（8B/像素：depth u32 + payload u32）。写入路径三态，布局不变。
 *
 * `fused = true` 时启用 64 位原子单遍写入（WebGPU 特性
 * `atomic-vec2u-min-max`，W3C 规范 GPUFeatureName）：每像素打包为
 * `vec2u(payload, depthBits)`（x=低 32 位，y=高 32 位；比较按 64 位整数值，
 * 深度位序单调 ⇒ 深度优先裁决），单次 `atomicStoreMax`（WGSL 扩展
 * atomic_vec2u_min_max 的内置，见 NaniteAtomicVec2）替代 depth+payload 两遍。
 * 非融合布局不变（无该特性的浏览器回退两遍路径）。
 */
export class NaniteVisibilityBuffer implements NaniteRasterTarget {
    readonly mode: VisibilityWriteMode;
    readonly fused: boolean;
    readonly depthOnly = false;
    readonly width: number;
    readonly height: number;
    readonly pixelCount: number;
    /** compute 阶段 atomic 写入（融合模式下不用——见 packedAtomic） */
    readonly depth: StorageNode;
    readonly payload: StorageNode;
    /** resolve 阶段只读 */
    readonly depthRead: StorageNode;
    readonly payloadRead: StorageNode;
    /** 原始属性（单元测试回读用） */
    readonly depthAttribute: StorageBufferAttribute;
    readonly payloadAttribute: StorageBufferAttribute;
    /**
     * 逐像素 resolve 材质标签（单缓冲，无乒乓半区）：编码 = ((pipelineId + 1) << 12) | (材质号 + 1)，
     * 0 = 未覆盖。光栅载荷遍的深度胜出者写入（emitRasterTriangle）；resolve 片元入口用它做
     * 1 次 load + 比较的丢弃判定——旧版每个材质全屏 pass 的每个像素都要重跑可见簇记录 /
     * 三角形 / 材质 run 查表链（≈15-20 次 storage 读），28 个材质 = 28× 全屏查表。
     * 每帧 flipAndClear 清屏时整张清 0；缓存命中帧不清，与可见性缓冲半区一致地沿用上一填充帧。
     * 融合（atomic-vec2u）路径原子写没有逐像素胜负判定点，不启用（null → resolve 回退旧查表链）。
     */
    readonly tagAttribute: StorageBufferAttribute;
    readonly tagWrite: StorageNode | null = null;
    readonly tagRead: StorageNode | null = null;
    /**
     * 融合模式：每像素 [payload, depthBits] 交错的 u32 缓冲（4N 长度 = 前/后半区各
     * N 像素 × 2 槽，半区由 parity 选择，布局规则与非融合的 depth/payload 相同）
     */
    readonly packedAttribute: StorageBufferAttribute;
    /** 融合模式：`array<atomic<vec2u>>` 原子视图（2N 元素，x=payload y=depth） */
    readonly packedAtomic: StorageNode;
    /** 融合模式：plain u32 视图（resolve 读） */
    readonly packedPlain: StorageNode;
    /** 清屏用的非原子可写视图：融合 = packed 的 uvec2 视图；两遍回退 = depth / payload */
    private readonly m_clearVec: StorageNode | null = null;
    private readonly m_clearDepth: StorageNode | null = null;
    private readonly m_clearPayload: StorageNode | null = null;
    private readonly m_clearTag: StorageNode | null = null;
    /**
     * UE r.Nanite.FastVisBufferClear（NaniteCullRaster.cpp:192-195，默认 1）：1 = FRasterClearCS
     * 默认置换（8×8 线程组，一线程一像素）；2 = RASTER_CLEAR_TILED（一线程 4×4 像素）。
     * UE 的 0 = RHI UAV 清零；WebGPU 的 buffer 清零命令不在 three 的 compute 序列里，本仓不提供。
     */
    fastVisBufferClear: 1 | 2 = 1;
    /** UE FRasterClearCS::FParameters::ClearRect = (Min.X, Min.Y, Max.X, Max.Y)；Min 恒 0（UE 也不支持偏移视图） */
    private readonly m_uClearMaxX = uniform(0, "uint");
    private readonly m_uClearMaxY = uniform(0, "uint");
    private readonly m_clearKernel: ComputeNode;
    private readonly m_clearTiledKernel: ComputeNode;
    /**
     * 帧间乒乓：深度缓冲双倍长（cur 半区 + prev 半区），parity 翻转选择，
     * 无需 GPU→CPU→GPU 拷贝。0 = 前半是 cur；1 = 后半是 cur。
     */
    readonly parity = uniform(0, "uint");

    constructor(mode: VisibilityWriteMode, width: number, height: number, fused = false) {
        this.mode = mode;
        this.fused = fused;
        this.width = width;
        this.height = height;
        this.pixelCount = width * height;
        const depthAttr = new StorageBufferAttribute(this.pixelCount * 2, 1, Uint32Array);
        const payloadAttr = new StorageBufferAttribute(this.pixelCount * 2, 1, Uint32Array);
        this.depthAttribute = depthAttr;
        this.payloadAttribute = payloadAttr;
        this.depth = storage(depthAttr, "uint", this.pixelCount * 2).toAtomic();
        this.payload = storage(payloadAttr, "uint", this.pixelCount * 2).toAtomic();
        // resolve 只读视图：非融合 = 各自缓冲；融合 = packed 的 plain u32 视图
        // （depth 在 2i+1，payload 在 2i，消费方按 fused 调索引）
        this.depthRead = storage(depthAttr, "uint", this.pixelCount * 2).toReadOnly();
        this.payloadRead = storage(payloadAttr, "uint", this.pixelCount * 2).toReadOnly();
        this.m_clearDepth = storage(depthAttr, "uint", this.pixelCount * 2);
        this.m_clearPayload = storage(payloadAttr, "uint", this.pixelCount * 2);
        if (fused) {
            // 【与非融合同样的前/后半区布局】：光栅写入 / resolve 读取 / flipAndClear 全部按
            // parity × N 取半区基址（见 curBase 与 resolve 的 ×2 索引），所以缓冲必须
            // 容纳 2N 个像素槽（cur + prev 各 N），每像素 [payload, depthBits] 2 个 u32
            // = 4N。此前只开 2N（单缓冲）：parity=1 时 flipAndClear 的更新区间
            // [2N, 2N] 越出数组 → Chromium writeBuffer 抛 OperationError
            // "Number of bytes to write is too large"（请求写入量超过源数组剩余长度），
            // 光栅写入与 resolve 读取同样越界。本机 Metal 不暴露该特性，融合分支只在
            // 支持 atomic-vec2u-min-max 的浏览器上首帧即触发。
            this.packedAttribute = new StorageBufferAttribute(this.pixelCount * 4, 1, Uint32Array);
            // array<atomic<vec2u>>：x = payload（低 32 位），y = depthBits（高 32 位）
            this.packedAtomic = storage(
                this.packedAttribute,
                "uvec2",
                this.pixelCount * 2
            ).toAtomic();
            this.packedPlain = storage(this.packedAttribute, "uint", this.pixelCount * 4);
            this.m_clearVec = storage(this.packedAttribute, "uvec2", this.pixelCount * 2);
            this.tagAttribute = depthAttr; // 占位（融合路径不启用材质标签）
        } else {
            this.packedAttribute = depthAttr; // 占位（融合路径不使用）
            this.packedAtomic = this.depth;
            this.packedPlain = this.depthRead;
            const tagAttr = new StorageBufferAttribute(this.pixelCount, 1, Uint32Array);
            this.tagAttribute = tagAttr;
            this.tagWrite = storage(tagAttr, "uint", this.pixelCount).toAtomic();
            this.tagRead = storage(tagAttr, "uint", this.pixelCount).toReadOnly();
            this.m_clearTag = storage(tagAttr, "uint", this.pixelCount);
        }
        this.m_uClearMaxX.value = width;
        this.m_uClearMaxY.value = height;
        this.m_clearKernel = this.buildClearKernel(false);
        this.m_clearTiledKernel = this.buildClearKernel(true);
    }

    /** cur 半区基址（本帧写入/resolve 读取） */
    curBase(): Node {
        return this.parity.mul(uint(this.pixelCount));
    }

    /**
     * UE FRasterClearCS 的清屏置换（见 buildRasterClearKernel）：本缓冲的 ClearPixelPos——
     * 融合 = 每像素 [payload, depth] 整体清 0（PackUlongType(uint2(0,0))）；两遍回退 = depth / payload
     * 各清 0。
     * 本仓的可见性缓冲是一维数组：像素下标 = 行号 × 行宽 + 列号，再加当前半区基址（parity × N）。
     */
    private clearPixelPos(pixelPos: Node): void {
        const index = this.parity
            .mul(uint(this.pixelCount))
            .add(pixelPos.y.mul(uint(this.width)))
            .add(pixelPos.x);
        if (this.fused) {
            this.m_clearVec?.element(index).assign(uvec2(uint(0), uint(0)));
        } else {
            // 两遍 32 位回退：深度遍与载荷遍各一个缓冲，都清 0
            this.m_clearDepth?.element(index).assign(uint(0));
            this.m_clearPayload?.element(index).assign(uint(0));
            // 材质标签为单缓冲（无半区）：整张清 0（见 tagAttribute 注释）
            const raw = pixelPos.y.mul(uint(this.width)).add(pixelPos.x);
            this.m_clearTag?.element(raw).assign(uint(0));
        }
    }

    private buildClearKernel(tiled: boolean): ComputeNode {
        return buildRasterClearKernel(this.m_uClearMaxX, this.m_uClearMaxY, tiled, pixelPos =>
            this.clearPixelPos(pixelPos)
        );
    }

    /** 清【当前】半区（不翻转 parity）：单元测试用 */
    clearCurrent(renderer: WebGPURenderer): void {
        const tiled = this.fastVisBufferClear === 2;
        renderer.compute(
            tiled ? this.m_clearTiledKernel : this.m_clearKernel,
            rasterClearDispatch(this.width, this.height, tiled)
        );
    }

    /** Compute kernels owned by this buffer (pipeline prewarm). */
    get computeNodes(): ComputeNode[] {
        return [this.m_clearKernel, this.m_clearTiledKernel];
    }

    /** 写入前清屏 = 翻转配对 + 清新半区（见 flipAndClear） */
    clearForRaster(renderer: WebGPURenderer): void {
        this.flipAndClear(renderer);
    }

    /** 当前半区、当前写入布局下的深度字：融合 = 交错 [payload, depth] 的奇数槽；两遍回退 = 深度缓冲 */
    depthWordAt(pixel: Node): Node {
        const base = pixel.add(this.curBase());
        return this.fused
            ? this.packedPlain.element(base.mul(uint(2)).add(uint(1)))
            : this.depthRead.element(base);
    }

    /**
     * 翻转配对 + 清屏（仅在本帧确有光栅写入时调用——缓存命中帧不 flip 不清，
     * resolve 继续读上一填充的半区，杜绝"翻到未填充半区"的幽灵交替）。
     *
     * 清屏 = UE AddClearVisBufferPass 的 bClearTarget 分支（NaniteCullRaster.cpp:6491-6533）：
     * r.Nanite.FastVisBufferClear ≠ 0 时派发 FRasterClearCS 把当前可见性缓冲清 0。
     * 此前走 StorageBufferAttribute 的 CPU→GPU 零上传（每帧 2N~4N 个 u32 的 writeBuffer）。
     */
    flipAndClear(renderer: WebGPURenderer): void {
        this.parity.value = 1 - this.parity.value;
        this.clearCurrent(renderer);
    }

    /**
     * 单元测试用：回读第 half 个半区里 [offsetPixels, offsetPixels + countPixels) 这些像素的
     * 原始 u32 槽。融合：words = 交错原样（每像素 [payload, depth]），depth / payload = 按奇偶拆开；
     * 两遍回退：depth、payload = 两个缓冲各自的原样，words 为空。
     */
    async readbackHalfForTest(
        renderer: WebGPURenderer,
        half: number,
        offsetPixels: number,
        countPixels: number
    ): Promise<{ words: Uint32Array; depth: Uint32Array; payload: Uint32Array }> {
        const base = half * this.pixelCount + offsetPixels;
        if (this.fused) {
            const buffer = await renderer.getArrayBufferAsync(
                this.packedAttribute,
                null,
                base * 8,
                countPixels * 8
            );
            const words = new Uint32Array(buffer).slice();
            return {
                words,
                depth: words.filter((_, i) => i % 2 === 1),
                payload: words.filter((_, i) => i % 2 === 0)
            };
        }
        const [depthBuffer, payloadBuffer] = await Promise.all([
            renderer.getArrayBufferAsync(this.depthAttribute, null, base * 4, countPixels * 4),
            renderer.getArrayBufferAsync(this.payloadAttribute, null, base * 4, countPixels * 4)
        ]);
        return {
            words: new Uint32Array(0),
            depth: new Uint32Array(depthBuffer).slice(),
            payload: new Uint32Array(payloadBuffer).slice()
        };
    }

    /** 单元测试用：回读【当前】半区（见 readbackHalfForTest） */
    readbackForTest(
        renderer: WebGPURenderer,
        offsetPixels: number,
        countPixels: number
    ): Promise<{ words: Uint32Array; depth: Uint32Array; payload: Uint32Array }> {
        return this.readbackHalfForTest(renderer, this.parity.value, offsetPixels, countPixels);
    }
}

/**
 * 深度专用光栅缓冲（UE EOutputBufferMode::DepthOnly，阴影 pass）。UE InitRasterContext
 * （NaniteCullRaster.cpp:6616-6633）在 DepthOnly 下只建 `Nanite.DepthBuffer32`（PF_R32_UINT，
 * TexCreate_AtomicCompatible）并绑到 RasterParameters.OutDepthBuffer；光栅写入 =
 * FVisBufferPixel::Write 的 DEPTH_ONLY 分支 `InterlockedMax( OutDepthBuffer[PixelPos], DepthInt )`
 * （NaniteWritePixel.ush:27-28）；EarlyDepthTest = `OutDepthBuffer[Position] < DepthInt`（:57-58）。
 *
 * 每个阴影视图一张（UE RenderShadowDepthAtlasNanite 的 RasterContextSize = AtlasSize）：一个
 * 渲染上下文服务该图集里的全部阴影视图——本仓每次阴影 pass 前清屏后复用同一张缓冲，
 * UE InitRasterContext 默认 bClearTarget = true（FRasterContextInitParams），由 FRasterClearCS 的
 * RASTER_CLEAR_DEPTH 置换执行（NaniteRasterClear.usf:5-6、:19-20：OutDepthBuffer[PixelPos] = 0u）。
 * 没有帧间乒乓（乒乓是主 pass PrevVisBuffer 的需要）。
 */
export class NaniteDepthBuffer implements NaniteRasterTarget {
    readonly depthOnly = true;
    readonly fused = false;
    readonly width: number;
    readonly height: number;
    readonly pixelCount: number;
    /** compute 阶段 atomic 写入（光栅内核） */
    readonly depth: StorageNode;
    /** 片元阶段只读（UE NaniteEmitShadow.usf 的 Texture2D<uint> DepthBuffer） */
    readonly depthRead: StorageNode;
    /** 原始属性（单元测试回读用） */
    readonly depthAttribute: StorageBufferAttribute;
    /** 清屏用的非原子可写视图 */
    private readonly m_clearDepth: StorageNode;
    /** 同 NaniteVisibilityBuffer.fastVisBufferClear（r.Nanite.FastVisBufferClear，默认 1） */
    fastVisBufferClear: 1 | 2 = 1;
    private readonly m_uClearMaxX = uniform(0, "uint");
    private readonly m_uClearMaxY = uniform(0, "uint");
    private readonly m_clearKernel: ComputeNode;
    private readonly m_clearTiledKernel: ComputeNode;

    constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        this.pixelCount = width * height;
        const depthAttr = new StorageBufferAttribute(this.pixelCount, 1, Uint32Array);
        this.depthAttribute = depthAttr;
        this.depth = storage(depthAttr, "uint", this.pixelCount).toAtomic();
        this.depthRead = storage(depthAttr, "uint", this.pixelCount).toReadOnly();
        this.m_clearDepth = storage(depthAttr, "uint", this.pixelCount);
        this.m_uClearMaxX.value = width;
        this.m_uClearMaxY.value = height;
        // FRasterClearCS::FClearDepthDim（NaniteRasterClear.usf:19-20）：OutDepthBuffer[PixelPos.xy] = 0u
        const clearDepth = (pixelPos: Node): void => {
            const index = pixelPos.y.mul(uint(width)).add(pixelPos.x);
            this.m_clearDepth.element(index).assign(uint(0));
        };
        this.m_clearKernel = buildRasterClearKernel(
            this.m_uClearMaxX,
            this.m_uClearMaxY,
            false,
            clearDepth
        );
        this.m_clearTiledKernel = buildRasterClearKernel(
            this.m_uClearMaxX,
            this.m_uClearMaxY,
            true,
            clearDepth
        );
    }

    /** 单缓冲，无半区：基址恒 0 */
    curBase(): Node {
        return uint(0);
    }

    depthWordAt(pixel: Node): Node {
        return this.depthRead.element(pixel);
    }

    /** Compute kernels owned by this buffer (pipeline prewarm). */
    get computeNodes(): ComputeNode[] {
        return [this.m_clearKernel, this.m_clearTiledKernel];
    }

    /** 写入前清屏（UE AddClearVisBufferPass 的 bClearTarget 分支，每次阴影视图渲染前） */
    clearForRaster(renderer: WebGPURenderer): void {
        const tiled = this.fastVisBufferClear === 2;
        renderer.compute(
            tiled ? this.m_clearTiledKernel : this.m_clearKernel,
            rasterClearDispatch(this.width, this.height, tiled)
        );
    }

    /** 每个来源缓冲一枚拷贝内核（静态帧跳过：完整帧末尾整块快照，跳过帧直接读快照） */
    private readonly m_copyKernels = new Map<StorageNode, ComputeNode>();

    /**
     * 把 source（另一深度缓冲的只读视图）整块拷进本缓冲的 compute 内核（按 source 缓存）。
     * 阴影静态帧跳过用：完整帧末尾把共享光栅深度快照到每视图缓冲，跳过帧的深度写出三角
     * 直接读快照，省掉整条软光栅流水线（UE 无对应内核——缓存整帧阴影深度的等价物）。
     * 2×2 派发与清屏内核同款：2048² 的像素量按 1D 组数派发会超 maxComputeWorkgroupsPerDimension。
     */
    snapshotCopyKernelFrom(source: StorageNode): ComputeNode {
        const existing = this.m_copyKernels.get(source);
        if (existing !== undefined) {
            return existing;
        }
        const target = this.m_clearDepth;
        const width = this.width;
        const height = this.height;
        const kernel = Fn(() => {
            const pos = globalId.xy.toVar();
            const index = pos.y.mul(uint(width)).add(pos.x);
            If(
                pos.x.lessThan(uint(width)).and(pos.y.lessThan(uint(height))),
                () => {
                    target.element(index).assign(source.element(index));
                }
            );
        })().computeKernel([8, 8, 1]);
        this.m_copyKernels.set(source, kernel);
        return kernel;
    }

    /** 单元测试用：回读 [offsetPixels, offsetPixels + countPixels) 的深度字 */
    async readbackForTest(
        renderer: WebGPURenderer,
        offsetPixels: number,
        countPixels: number
    ): Promise<Uint32Array> {
        const buffer = await renderer.getArrayBufferAsync(
            this.depthAttribute,
            null,
            offsetPixels * 4,
            countPixels * 4
        );
        return new Uint32Array(buffer).slice();
    }
}

/** 每 asset 共享的顶点 storage 镜像（页解码时同步 addUpdateRange） */
export interface NaniteVertexStorage {
    positions: StorageNode;
    normals: StorageNode | null;
    uvs: StorageNode | null;
    /** SpeedTree 风通道（8 f32/顶点）；无风资产 null */
    wind: StorageNode | null;
}

/**
 * resolve 材质描述（UE NaniteShadeCommon 的属性解码输入）：与硬件材质同源
 * （NaniteMaterialFactory 的 meta.materials），包含 baseColor/normal/MR 贴图、
 * PBR 因子、alpha 模式（MASK → 贴图侧 alpha coverage mip 链 + 固定 cutoff）。
 */
export interface NaniteResolveMaterial {
    map: Texture | null;
    normalMap: Texture | null;
    metallicRoughnessMap: Texture | null;
    color: Vector4;
    metalness: number;
    roughness: number;
    /** glTF alphaMode；MASK 的覆盖率由贴图侧 mip 链保持（AlphaCutoutTexture） */
    alphaMode: "OPAQUE" | "MASK" | "BLEND";
    alphaCutoff: number;
    doubleSided: boolean;
}

/** 一帧的渲染参数（raster() 登记；内核在场景 pass 开始时由 onScenePass 派发） */
export interface NaniteRasterFrame {
    renderer: WebGPURenderer;
    instanceCount: number;
    viewportWidth: number;
    viewportHeight: number;
    /** 相机近裁剪距离（保留字段，光栅器不读）。UE 光栅器没有近面判定：碰近/远裁剪面的簇
     *  在剔除阶段 bUseHWRaster |= Cull.bNeedsClipping 路由到硬件段（GpuCutPipeline.emit），
     *  软件路径收到的簇三顶点都在近裁剪面之外——不裁剪直接投影会让顶点坐标爆炸成覆盖全屏的楔形。 */
    nearPlane?: number;
    /** 每实例 RTE 世界矩阵（CPU 源数组，float × 16/实例，列主序）——
     * MVP 在 CPU f64 里预算：viewProj × RTE 模型。不得用 ECEF 的
     * matrixWorld 混乘重基视图（坐标系混乘 = 严禁项）。 */
    models: Float32Array;
    /** 本帧行表的 UVP / 上一帧 UVP（pipeline.lastUvpRows / lastPrevUvpRows；行号与
     *  models 对齐）。onScenePass 把它们搬进逐实例矩阵块的 [48,64) / [32,48) 区间，
     *  供 resolve 的逐实例速度（UVP 对重建）。阴影帧省略——阴影 pass 没有 velocity
     *  MRT，占位写成模型矩阵即可（无人读）。 */
    uvpRows?: Float32Array;
    prevUvpRows?: Float32Array;
    /** 本请求的视图号（多视图合批：分箱组 / 行块按视图切片；单视图省略 = 0） */
    viewIndex?: number;
    /** 本请求首行的行号（多视图合批：view-major 行布局里该视图段的起点；单视图省略 = 0） */
    rowBase?: number;
}

/**
 * 单个 pipeline（割缓冲分块）的软光栅：消费本帧割结果（counter/compact），
 * 产出可见性缓冲并驱动该 pipeline 的 resolve（每材质一张全屏三角形）。
 */
export class NaniteSoftwareRaster {
    /**
     * 硬件路由阈值 = r.Nanite.MinPixelsPerEdgeHW，UE 默认 32.0（NaniteCullRaster.cpp:140-145
     * "The triangle edge length in pixels at which Nanite starts using the hardware rasterizer"）：
     * UE SmallEnoughToDraw 里 ProjectedEdgeScale < |EdgeLength| · LODScaleHW 的簇走硬件光栅
     * （判定在剔除阶段，见 GpuCutPipeline）。此前主仓的 8 是按帧耗时扫档调出来的自有取值
     * （非 UE 常量），2026-12-05 起回到 UE 默认。
     */
    static readonly DEFAULT_HW_EDGE_PX = 32;

    readonly pipelineId: number;
    /** pipelineId 的 uniform 孪生：内核 / resolve 读它而不是字面量（字面量随资产变 → WGSL 文本不同 → 重编译）。 */
    private readonly m_uPipelineId = uniform(0, "uint");

    private readonly m_pipeline: GpuCutPipeline;
    /** 光栅写入目标：可见性缓冲（主 pass）/ 深度专用缓冲（阴影 pass，UE DepthOnly） */
    private readonly m_vis: NaniteVisibilityBuffer | NaniteDepthBuffer;
    private readonly m_vertex: NaniteVertexStorage;
    private readonly m_materials: NaniteResolveMaterial[];
    /** 单面材质索引（光栅背面剔除 = UE SetupTriangle<!NANITE_TWO_SIDED>）；空 = 全部双面 */
    private readonly m_singleSidedMaterials: number[];
    /** 工厂材质（FlywaveStandard 等，含完整贴图/着色链）——resolve 材质的本体来源 */
    private readonly m_factoryMaterials: Material[];

    /**
     * 每材质 texel 密度基准 uniform：map 最长边（光栅 alpha 测试与 resolve 解析
     * mip 共用）。贴图异步加载，构建期读不到尺寸——必须每帧从 image 刷新；
     * 此前烘焙成构建期常量，图未载入时永远停在回退值 1024（2048² 贴图 mip
     * 低估一级 → 欠过滤闪烁；更小的贴图则 mip 越界 = 未定义行为）。
     */
    private readonly m_uTexelSize: ReturnType<typeof uniform>[];
    /**
     * resolve 其余贴图槽位（金属度/粗糙度/AO/自发光/法线）的 texel 密度 uniform。
     * 与基础色分辨率不同的贴图，mip 级差 log2(S_slot/S_base)，必须按各自尺寸算；
     * 贴图异步加载，尺寸每帧随 raster() 刷新（同 m_uTexelSize）
     */
    private readonly m_uSlotSizes: Array<{
        texture: Texture;
        size: ReturnType<typeof uniform>;
    }> = [];
    private readonly m_uViewport = uniform(new Vector2(1, 1));
    /** resolve 顶点所在的 NDC 深度（reversed：近 = 1）：取实例中心的深度 */
    private readonly m_uResolveDepth = uniform(0.5, "float");
    /** resolve 网格模型矩阵的逆（顶点位置从视空间变回局部） */
    private readonly m_uInvModel = uniform(new Matrix4());

    /**
     * 光栅内核：每个光栅组（材质）× 每个写入 pass 一个（UE 每个光栅 bin 一个着色器置换，
     * 组号在构建期固定，内核从该组的分箱区间取条目）。
     *   fused = 64 位原子单遍；否则 depth → payload 两遍（两遍覆盖同一批像素）。
     */
    private readonly m_clusterKernel: Array<Partial<Record<RasterPass, ComputeNode>>> = [];
    /**
     * 后遍光栅内核（UE PostPass 的 "SW Rasterize (Triangles)"，消费 PostPassBinning 的条子）。按需惰性
     * 构建：只有两遍遮挡的后遍真的找回簇时才编译，不拖慢首帧。
     */
    private readonly m_postClusterKernel: Array<Partial<Record<RasterPass, ComputeNode>>> = [];
    /**
     * 合并光栅内核（普通组 = OPAQUE 双面非 MASK、非 BLEND）：
     * 这些材质的逐组内核代码完全同构（同一套 64 线程全簇缓存置换、无 mask、无背面剔除），
     * 唯一差别是分箱组号（binMeta 偏移 / resolve tag）。逐组各派发一个内核时，30 组 × 2 遍
     * + 后遍 60 个 0-workgroup 间接派发仍要切管线/绑组（实测 ~1.8ms GPU，且在相机运动、
     * CPU 掩码失效时全量恢复）。改为一次合并派发：前缀表（普通组 SWCount 排他前缀和）在工作
     * 帧开头由 1 线程前缀内核写入，合并内核按 workgroup id 二分查表得到组号与组内条目号，
     * 其余光栅逻辑与原逐组内核逐字相同。非普通组（MASK / 单面）仍走逐组内核。
     */
    private readonly m_plainGroups: number[] = [];
    private m_plainFlagsAttr: StorageBufferAttribute | null = null;
    private m_plainFlagsNode: StorageNode | null = null;
    private m_plainKernelEnabled = false;
    private m_mergedMainPrefixAttr: StorageBufferAttribute | null = null;
    private m_mergedMainPrefixNode: StorageNode | null = null;
    private m_mergedPostPrefixAttr: StorageBufferAttribute | null = null;
    private m_mergedPostPrefixNode: StorageNode | null = null;
    private m_mergedMainDispatchAttr: IndirectStorageBufferAttribute | null = null;
    private m_mergedMainDispatchNode: StorageNode | null = null;
    private m_mergedPostDispatchAttr: IndirectStorageBufferAttribute | null = null;
    private m_mergedPostDispatchNode: StorageNode | null = null;
    private readonly m_mergedMainKernels: Partial<Record<RasterPass, ComputeNode>> = {};
    private readonly m_mergedPostKernels: Partial<Record<RasterPass, ComputeNode>> = {};
    private m_mergedPrefixMainKernel: ComputeNode | null = null;
    private m_mergedPrefixPostKernel: ComputeNode | null = null;
    private m_mergedBuffersDeclared = false;
    private readonly m_groupCount: number;
    /** 构建内核时的组号 / 背面剔除开关（emitRasterTriangle 读取） */
    private m_groupIndex = 0;
    /** 分箱组基址（多视图 = viewIndex × 组数；单视图 0）。onScenePass / dispatchPost 每次派发前设置 */
    private readonly m_uGroupBase = uniform(0, "uint");
    /** 最近一次 onScenePass 的视图号（dispatchPost 同视图切片） */
    private m_activeView = 0;
    private m_debugKernel: ComputeNode;
    /** raster() 登记的本帧请求；场景 pass 里 onScenePass 取走后派发（每帧一次） */
    private m_pendingFrame: NaniteRasterFrame | null = null;
    /**
     * 本帧主遍光栅派发完毕后的回调（每次 onScenePass 派发后调一次）。UE 两遍遮挡在主遍光栅之后才建
     * 帧中 HZB（BuildHZBFurthest）并跑后遍——宿主（NaniteRenderer）用它判断"全部光栅器的主遍都已派发"。
     */
    onMainDispatched: ((renderer: WebGPURenderer, camera: Camera) => void) | null = null;
    /** 内核是否至少派发过一次（全部材质都是 BLEND 时本光栅器永远不派发——没有 resolve 网格触发） */
    private m_dispatched = false;
    /** onScenePass 的临时量：当帧 viewProj（场景 pass 内投影 × 视矩阵） */
    private readonly m_viewProjection = new Matrix4();
    /** 本帧要跑的光栅 pass 序列（融合 = 单遍；否则 depth → payload） */
    private readonly m_passes: RasterPass[];
    /**
     * 逐组软件光栅派发掩码（异步回读 binMeta 的 SWCount）：1 = 有软件段，0 = 空组。
     * 与 pipeline.binGeneration 匹配时才可用于过滤派发——空组内核（0 workgroup 的间接派发）
     * 每遍仍要切管线/绑组，complex 30 组 × 2 遍的批量里实测占 ~1.8ms GPU。
     */
    private m_mainGroupMask: Uint8Array | null = null;
    private m_postGroupMask: Uint8Array | null = null;
    private m_groupMaskGen = -1;
    private m_lastSeenBinGen = -1;
    private m_groupMaskReading = false;
    private readonly m_resolveMeshes: Mesh[] = [];
    /** 与 m_resolveMeshes 平行：每个 resolve 网格对应的材质号（按组掩码隐藏空材质 pass 用） */
    private readonly m_resolveMaterialIndex: number[] = [];
    /** HLOD 跨淡：resolve 材质的 screen-door 覆盖率（1 = 原始；创建时与逐帧更新共用） */
    private m_opacityFactor = 1;
    /** 跨淡细层一侧标记（图案取粗层补集） */
    private m_invertDither = false;
    /** resolve 材质的源不透明度（克隆自工厂材质时的值） */
    private readonly m_resolveBaseOpacity = new WeakMap<Material, number>();
    /** resolve 材质的 screen-door 节点（每个材质一份，逐帧改覆盖率） */
    private readonly m_resolveDithers = new WeakMap<Material, ScreenDoorFade>();
    /**
     * 速度 MRT 提供者（`ViewRenderManager`，见 `NaniteVelocityProvider`）。resolve 材质是
     * 全屏三角形，`positionNode` 是相机射线上常数 z0 平面上的点——只能用于着色；速度必须
     * 用 resolve 已经算出的**逐像素真实世界点**（阴影查找同款）。null = 不注入覆盖。
     */
    private m_velocityProvider: NaniteVelocityProvider | null = null;
    /** provider.velocityMrtActive 的绑定快照（true = 场景 pass 现在带 velocity MRT） */
    private m_velocityActive = false;
    /** resolve 材质 → 速度节点构造闭包（构建期建一次；provider 晚到/更换时重建 mrtNode 用） */
    private readonly m_resolveVelocityBuilders = new WeakMap<Material, () => any>();
    /**
     * 资产的 WPO 材质图（UE MaterialShader.EvaluateWorldPositionOffset 的本仓对应）；null = 资产没有
     * WPO，内核与 resolve 不生成任何 WPO 代码。
     */
    private readonly m_wpo: NaniteWpoBinding | null;
    /**
     * 当帧 TranslatedWorldToClip（视 × 投影，不含实例模型）：WPO 路径的顶点变换是
     * clip = TranslatedWorldToClip × (LocalToTranslatedWorld × pos + WPO)（UE NaniteRasterizer.usf:795-820），
     * 与非 WPO 路径的 CPU 预乘 MVP 分开。每次 onScenePass 刷新。
     */
    private readonly m_uViewProj = uniform(new Matrix4());
    /** 本光栅器构建时绑定的 WPO（渲染器据此判断钩子更换后是否需要重建） */
    get wpo(): NaniteWpoBinding | null {
        return this.m_wpo;
    }
    /** 行块容量 = 管线行上限（实例 × 视图；记录 InstanceId = 行号索引此表）。构造器首行赋值 */
    private readonly m_maxRasterInstances: number;
    private static readonly SCRATCH_DEBUG_SLOTS = 12;
    /**
     * 诊断暂存缓冲（单绑定 atomic u32）：
     *   [0]=进入光栅的三角形（bTriValid）  [1]=通过绕序判定  [2]=包围矩形非空  [3]=Tri.bIsValid（真正光栅）
     *   [4]=写入像素数  [5]=≥1 像素的线程数  [6]=包围盒像素总数  [7]=单线程包围盒像素上限  [10]=保留
     */
    readonly scratchAttr: StorageBufferAttribute;
    private readonly m_debug: StorageNode;
    /**
     * 逐实例矩阵块的 stride（float）：[MVP 16 | 模型 16 | PrevUVP 16 | CurrUVP 16]。
     * 光栅内核与 resolve 读【同一份】——两侧的顶点屏幕位置必须同源同算式（UE：割/光栅
     * 与材质 pass 都用 View.TranslatedWorldToClip × 同一实例变换）。此前 resolve 用独立
     * uniform m_uViewProj × 模型矩阵重算，而该 uniform 从未赋值（恒单位矩阵，
     * 移植首版起 9 个提交皆是）：三顶点"屏幕位置"落在视口外两万像素处，像素
     * 中心的重心永远算不出，每个像素退化成整三角形共用质心 UV 的一个纹素
     * （竖直边三角形的解析 mip 还会饱和到贴图平均色）。树叶小三角形质心恰在
     * 叶片上，树"看起来是绿的"把它盖住了；卡车大三角形直接黑底白噪。
     *
     * UVP 对（[32,64)）是逐实例速度的原料：resolve 的 velocity MRT 用
     * PrevUVP×局部顶点 与 CurrUVP×局部顶点 的 NDC 差重建自身运动——相机-only
     * 的速度（世界点 + ΔC）对移动模型是瞎的，移动的车在 FSR 下拖鬼影
     * （UE NaniteDepthExport.usf:185 的 Current/Prev UVP 对形状）。
     */
    private static readonly INSTANCE_MATRIX_STRIDE = 64;
    readonly m_mvpAttr: StorageBufferAttribute;
    private readonly m_mvp: ReturnType<typeof storage>;

    constructor(
        pipeline: GpuCutPipeline,
        vis: NaniteVisibilityBuffer | NaniteDepthBuffer,
        vertex: NaniteVertexStorage,
        materials: NaniteResolveMaterial[],
        factoryMaterials: Material[],
        pipelineId: number,
        wpo: NaniteWpoBinding | null = null
    ) {
        // 行块容量先于一切依赖它的字段（mvpAttr/storage）
        this.m_maxRasterInstances = pipeline.maxInstances * pipeline.viewCount;
        this.m_mvpAttr = new StorageBufferAttribute(
            this.m_maxRasterInstances * NaniteSoftwareRaster.INSTANCE_MATRIX_STRIDE,
            1,
            Float32Array
        );
        this.m_wpo = wpo;
        this.m_pipeline = pipeline;
        this.m_vis = vis;
        this.m_vertex = vertex;
        this.m_materials = materials;
        this.m_singleSidedMaterials = materials
            .map((definition, index) => (definition && !definition.doubleSided ? index : -1))
            .filter(index => index >= 0);
        this.m_factoryMaterials = factoryMaterials;
        this.m_uTexelSize = materials.map(() => uniform(1024, "float"));
        this.pipelineId = pipelineId;
        this.m_uPipelineId.value = pipelineId;
        this.m_groupCount = Math.max(materials.length, pipeline.materialCountValue);
        // 普通组分类（与 buildRasterKernel 的置换选择同口径）：BLEND 只走硬件段（无内核）；
        // MASK = 像素可编程置换（32 线程 + 材质 mask 贴图，逐组内核）；单面材质需背面剔除
        // （逐组内核）。其余 OPAQUE 双面材质同构 → 合并内核。
        {
            const plain: number[] = [];
            for (let g = 0; g < this.m_groupCount; g++) {
                const def = this.m_materials[g];
                if (def?.alphaMode === "BLEND") continue;
                const pixelProgrammable = def?.alphaMode === "MASK";
                const backFaceCull = this.m_singleSidedMaterials.includes(g);
                if (!pixelProgrammable && !backFaceCull) {
                    plain.push(g);
                }
            }
            const canMerge = !this.m_vis.depthOnly && pipeline.viewCount === 1 && plain.length > 0;
            this.m_plainKernelEnabled = canMerge;
            if (canMerge) {
                this.m_plainGroups = plain;
                const plainSet = new Set(plain);
                this.m_plainFlagsAttr = new StorageBufferAttribute(
                    this.m_groupCount,
                    1,
                    Uint32Array
                );
                const flagArr = this.m_plainFlagsAttr.array as Uint32Array;
                for (let g = 0; g < this.m_groupCount; g++) {
                    flagArr[g] = plainSet.has(g) ? 1 : 0;
                }
                this.m_plainFlagsNode = storage(
                    this.m_plainFlagsAttr,
                    "uint",
                    this.m_groupCount
                ).toReadOnly();
                this.m_mergedMainPrefixAttr = new StorageBufferAttribute(
                    this.m_groupCount + 1,
                    1,
                    Uint32Array
                );
                this.m_mergedMainPrefixNode = storage(
                    this.m_mergedMainPrefixAttr,
                    "uint",
                    this.m_groupCount + 1
                );
                this.m_mergedPostPrefixAttr = new StorageBufferAttribute(
                    this.m_groupCount + 1,
                    1,
                    Uint32Array
                );
                this.m_mergedPostPrefixNode = storage(
                    this.m_mergedPostPrefixAttr,
                    "uint",
                    this.m_groupCount + 1
                );
                this.m_mergedMainDispatchAttr = new IndirectStorageBufferAttribute(
                    3,
                    1,
                    Uint32Array
                );
                this.m_mergedMainDispatchNode = storage(this.m_mergedMainDispatchAttr, "uint", 3);
                this.m_mergedPostDispatchAttr = new IndirectStorageBufferAttribute(
                    3,
                    1,
                    Uint32Array
                );
                this.m_mergedPostDispatchNode = storage(this.m_mergedPostDispatchAttr, "uint", 3);
            }
        }
        this.scratchAttr = new StorageBufferAttribute(
            NaniteSoftwareRaster.SCRATCH_DEBUG_SLOTS,
            1,
            Uint32Array
        );
        this.m_debug = storage(this.scratchAttr, "uint", this.scratchAttr.array.length).toAtomic();
        this.m_mvp = storage(
            this.m_mvpAttr,
            "float",
            NaniteSoftwareRaster.INSTANCE_MATRIX_STRIDE * this.m_maxRasterInstances
        );
        // 写入 pass 序列（UE EOutputBufferMode）：DepthOnly = 只有 depth 遍（FVisBufferPixel::Write 的
        // DEPTH_ONLY 分支 InterlockedMax(OutDepthBuffer)）；融合 = 单遍 packed 原子；否则 depth → payload 两遍
        this.m_passes = this.m_vis.depthOnly
            ? ["depth"]
            : this.m_vis.fused
            ? ["fused"]
            : ["depth", "payload"];
        // 逐组内核只给非普通组构建（MASK / 单面）；BLEND 永不进软件段（无内核）；
        // 普通组由合并内核处理（见 buildRasterKernel(merged=true)）
        const plainSet = new Set(this.m_plainGroups);
        for (let g = 0; g < this.m_groupCount; g++) {
            const kernels: Partial<Record<RasterPass, ComputeNode>> = {};
            const def = this.m_materials[g];
            if (def?.alphaMode === "BLEND" || (this.m_plainKernelEnabled && plainSet.has(g))) {
                this.m_clusterKernel.push(kernels);
                continue;
            }
            this.m_groupIndex = g;
            for (const pass of this.m_passes) {
                kernels[pass] = this.buildRasterKernel(pass);
            }
            this.m_clusterKernel.push(kernels);
        }
        if (this.m_plainKernelEnabled) {
            for (const pass of this.m_passes) {
                this.m_mergedMainKernels[pass] = this.buildRasterKernel(pass, false, true);
            }
            this.m_mergedPrefixMainKernel = this.buildMergedPrefixKernel(false);
            this.m_mergedPrefixPostKernel = this.buildMergedPrefixKernel(true);
        }
        // 每帧清零（必须先于一切光栅内核）：诊断计数器
        const debug = this.m_debug;
        const S = NaniteSoftwareRaster;
        this.m_debugKernel = Fn(() => {
            const i = instanceIndex;
            If(i.lessThan(uint(S.SCRATCH_DEBUG_SLOTS)), () => {
                atomicStore(debug.element(i), uint(0));
            });
        })().compute(S.SCRATCH_DEBUG_SLOTS);
        // DepthOnly 没有着色 pass：像素由 NaniteEmitShadow.usf 整图搬进阴影图（NaniteRenderer 的深度写出三角）
        if (!this.m_vis.depthOnly) {
            this.buildResolveMeshes();
        }
    }

    /**
     * 登记本帧光栅请求（NaniteRenderer.update 调用）：刷新与投影无关的 uniform。
     * 内核【不】在这里派发——等场景 pass 开始时由 onScenePass 派发。
     */
    raster(frame: NaniteRasterFrame): void {
        this.m_uViewport.value.set(frame.viewportWidth, frame.viewportHeight);
        // 贴图尺寸每帧刷新（贴图异步加载完成前 image 为空，保持回退值）
        for (let m = 0; m < this.m_materials.length; m++) {
            const image = this.m_materials[m]?.map?.image as
                | { width?: number; height?: number }
                | null
                | undefined;
            if (image?.width && image?.height) {
                this.m_uTexelSize[m].value = Math.max(image.width, image.height);
            }
        }
        for (const slot of this.m_uSlotSizes) {
            const image = slot.texture.image as
                | { width?: number; height?: number }
                | null
                | undefined;
            if (image?.width && image?.height) {
                slot.size.value = Math.max(image.width, image.height);
            }
        }
        this.m_pendingFrame = frame;
    }

    /** 贴图槽位的 texel 密度 uniform（同一贴图复用；贴图未加载时保持回退值） */
    private trackTexelSize(tex: Texture): ReturnType<typeof uniform> {
        let entry = this.m_uSlotSizes.find(candidate => candidate.texture === tex);
        if (!entry) {
            entry = { texture: tex, size: uniform(1024, "float") };
            this.m_uSlotSizes.push(entry);
        }
        const image = tex.image as { width?: number; height?: number } | null | undefined;
        if (image?.width && image?.height) {
            entry.size.value = Math.max(image.width, image.height);
        }
        return entry.size;
    }

    /**
     * 场景 pass 开始时派发本帧光栅内核（每帧一次；由 resolve 网格的 onBeforeRender 触发）：
     * uniforms + CPU f64 逐实例 MVP + 逐光栅组间接派发。
     *
     * 为什么不在 raster() 登记时就派发：MVP 必须用【场景 pass 内】相机当帧的投影
     * 矩阵。TAA 的 Halton 抖动是渲染管线在 onBeforePipeline 回调里经 setViewOffset
     * 写进 camera.projectionMatrix 的；update() 早于管线渲染，拿到的还是未抖动矩阵。
     * UE 的软件光栅与硬件光栅共用同一份带抖动的 TranslatedWorldToClip（光栅视口
     * 变换里没有单独的抖动项）；软件路径若用未抖动矩阵派发，它整条不参与抖动：
     * TAA 累积不出抗锯齿（同屏硬件路由段边缘平滑、软件像素锯齿）。
     */
    /**
     * 异步回读主/后遍分箱的组 SWCount（binMeta），生成跳过空组派发的掩码。
     * 只在分箱代数稳定（本帧与上帧相同 = 割/分箱缓存命中）时发起一次；代数变化立即视为掩码
     * 失效（保守全量派发）。回读在途期间代数又变则丢弃结果，等下一次稳定帧重试。
     */
    private updateGroupMasks(renderer: WebGPURenderer): void {
        const pipeline = this.m_pipeline;
        const gen = pipeline.binGeneration;
        if (gen !== this.m_lastSeenBinGen) {
            // 本帧割/分箱刚重写：掩码不可信，等下一稳定帧再回读
            this.m_lastSeenBinGen = gen;
            return;
        }
        if (this.m_groupMaskReading || this.m_groupMaskGen === gen) {
            return;
        }
        if (typeof renderer.getArrayBufferAsync !== "function") {
            return;
        }
        const mainAttr = pipeline.binMetaAttr;
        const postAttr = pipeline.binMetaPostAttr;
        this.m_groupMaskReading = true;
        Promise.all([
            renderer.getArrayBufferAsync(mainAttr, null, 0, mainAttr.array.length * 4),
            renderer.getArrayBufferAsync(postAttr, null, 0, postAttr.array.length * 4)
        ]).then(
            ([mainBuf, postBuf]) => {
                this.m_groupMaskReading = false;
                if (this.m_pipeline.binGeneration !== gen) {
                    return; // 回读期间分箱又更新：结果过期
                }
                const main = new Uint32Array(mainBuf);
                const post = new Uint32Array(postBuf);
                const mainMask = new Uint8Array(Math.floor(main.length / BIN_META_STRIDE));
                const postMask = new Uint8Array(Math.floor(post.length / BIN_META_STRIDE));
                for (let g = 0; g < mainMask.length; g++) {
                    mainMask[g] = main[g * BIN_META_STRIDE + 1] > 0 ? 1 : 0;
                }
                for (let g = 0; g < postMask.length; g++) {
                    postMask[g] = post[g * BIN_META_STRIDE + 1] > 0 ? 1 : 0;
                }
                this.m_mainGroupMask = mainMask;
                this.m_postGroupMask = postMask;
                this.m_groupMaskGen = gen;
            },
            () => {
                this.m_groupMaskReading = false;
            }
        );
    }

    /**
     * 按当前组派发掩码隐藏没有软件光栅像素的材质的 resolve 网格。
     * resolve 网格只着色可见性缓冲里本材质 tag 的像素；分箱主/后遍 SWCount 全为 0 的材质
     * 不可能被写入任何像素（硬件路由段直接绘制，不经可见性缓冲/resolve），整条全屏 pass 可跳过。
     * 掩码未就绪或与分箱代数不一致时保持 NaniteRenderer.update 设的全可见（保守路径）。
     */
    applyResolveMask(): void {
        const gen = this.m_pipeline.binGeneration;
        if (
            this.m_groupMaskGen !== gen ||
            this.m_mainGroupMask === null ||
            this.m_postGroupMask === null
        ) {
            return;
        }
        const groups = this.m_groupCount;
        const views = Math.max(1, Math.floor(this.m_mainGroupMask.length / groups));
        for (let i = 0; i < this.m_resolveMeshes.length; i++) {
            const m = this.m_resolveMaterialIndex[i];
            let active = false;
            for (let v = 0; v < views; v++) {
                const gi = v * groups + m;
                if (
                    this.m_mainGroupMask[gi] !== 0 ||
                    (gi < this.m_postGroupMask.length && this.m_postGroupMask[gi] !== 0)
                ) {
                    active = true;
                    break;
                }
            }
            if (!active) {
                this.m_resolveMeshes[i].visible = false;
            }
        }
    }

    onScenePass(renderer: WebGPURenderer, camera: Camera): void {
        const frame = this.m_pendingFrame;
        if (!frame) {
            return;
        }
        this.m_pendingFrame = null;
        this.m_dispatched = true;
        // 多视图切片：本请求的视图号 → 分箱组基址与行基址（单视图恒 0）
        const viewIndex = frame.viewIndex ?? 0;
        const vBase = viewIndex * this.m_groupCount;
        const rowBase = frame.rowBase ?? 0;
        this.m_activeView = viewIndex;
        this.m_uGroupBase.value = vBase;
        // 与硬件绘制逐位同一份裁剪矩阵：投影 = 相机当帧 projectionMatrix，视 =
        // 相机 matrixWorldInverse。视矩阵不能自己用 compose(position, quaternion,
        // scale) 拼：three 的 Camera.updateMatrixWorld 会把缩放从视矩阵里剔除
        // （"exclude scale from view matrix to be glTF conform"），相机带缩放时
        // 两者不等——实测 scale=(0.9855, 0.9933, 0.9916) 的相机让软件图比硬件图
        // 围绕画面中心放大 0.5%~1.4%（同一顶点投影差 3px）。
        const vp = this.m_viewProjection.multiplyMatrices(
            camera.projectionMatrix,
            camera.matrixWorldInverse
        ).elements;
        // 逐实例矩阵块 [MVP 16 | 模型 16]。MVP = viewProj × RTE 模型矩阵，在 CPU
        // （JS f64）里完成乘法——与内核原式等价，但 ECEF/RTE 混乘的抵消在 f64 里
        // 消化。两个输入必须同坐标系（重基视图 × RTE 模型），混乘 ECEF matrixWorld
        // 是严禁项。模型矩阵原样存入后半段：resolve 只用它变换法线（顶点屏幕位置
        // 用前半段 MVP，与光栅内核同一份）。
        const stride = NaniteSoftwareRaster.INSTANCE_MATRIX_STRIDE;
        const blocks = this.m_mvpAttr.array as Float32Array;
        const models = frame.models;
        // UVP 对（可选；阴影帧无 → 模型矩阵占位，无人读）
        const uvpRows = frame.uvpRows;
        const prevUvpRows = frame.prevUvpRows;
        const cap = this.m_maxRasterInstances - rowBase;
        const n = Math.min(frame.instanceCount, cap);
        for (let i = 0; i < n; i++) {
            const ob = i * 16;
            const m0 = models[ob],
                m1 = models[ob + 1],
                m2 = models[ob + 2],
                m3 = models[ob + 3];
            const m4 = models[ob + 4],
                m5 = models[ob + 5],
                m6 = models[ob + 6],
                m7 = models[ob + 7];
            const m8 = models[ob + 8],
                m9 = models[ob + 9],
                m10 = models[ob + 10],
                m11 = models[ob + 11];
            const m12 = models[ob + 12],
                m13 = models[ob + 13],
                m14 = models[ob + 14],
                m15 = models[ob + 15];
            const dst = (rowBase + i) * stride;
            // 列主序 × 列主序（MVP = VP × M）
            for (let col = 0; col < 4; col++) {
                const a0 = vp[col],
                    a1 = vp[col + 4],
                    a2 = vp[col + 8],
                    a3 = vp[col + 12];
                blocks[dst + col] = a0 * m0 + a1 * m1 + a2 * m2 + a3 * m3;
                blocks[dst + col + 4] = a0 * m4 + a1 * m5 + a2 * m6 + a3 * m7;
                blocks[dst + col + 8] = a0 * m8 + a1 * m9 + a2 * m10 + a3 * m11;
                blocks[dst + col + 12] = a0 * m12 + a1 * m13 + a2 * m14 + a3 * m15;
            }
            blocks.set(models.subarray(ob, ob + 16), dst + 16);
            // [32,48)=PrevUVP / [48,64)=CurrUVP：resolve 逐实例速度的 UVP 对。
            // 无 uvpRows 的帧（阴影）用模型矩阵占位——阴影 pass 没有 velocity MRT。
            if (uvpRows != null) {
                blocks.set(uvpRows.subarray(ob, ob + 16), dst + 48);
                blocks.set((prevUvpRows ?? uvpRows).subarray(ob, ob + 16), dst + 32);
            } else {
                blocks.set(models.subarray(ob, ob + 16), dst + 32);
                blocks.set(models.subarray(ob, ob + 16), dst + 48);
            }
        }
        this.m_mvpAttr.needsUpdate = true;
        // WPO 路径的 TranslatedWorldToClip（与上面的 CPU 预算 MVP 同一份相机矩阵）
        this.m_uViewProj.value.copy(this.m_viewProjection);
        // resolve 顶点深度 = 实例原点经 VP 投影的 NDC z 均值，钳进裁剪体
        // （reversed：近 = 1）；resolve 网格挂在帧场景根，模型矩阵的逆随帧刷新
        let depthSum = 0;
        let depthCount = 0;
        for (let i = 0; i < n; i++) {
            const ob = i * 16;
            const ox = models[ob + 12],
                oy = models[ob + 13],
                oz = models[ob + 14];
            const cw = vp[3] * ox + vp[7] * oy + vp[11] * oz + vp[15];
            const cz = vp[2] * ox + vp[6] * oy + vp[10] * oz + vp[14];
            if (cw > 1e-6 && Number.isFinite(cz)) {
                depthSum += cz / cw;
                depthCount++;
            }
        }
        this.m_uResolveDepth.value = depthCount > 0 ? resolvePlaneNdcZ(depthSum / depthCount) : 0.5;
        const host = this.m_resolveMeshes[0];
        if (host) {
            this.m_uInvModel.value.copy(host.matrixWorld).invert();
        }
        // UE DispatchRasterBins（NaniteCullRaster.cpp：逐 raster group 间接派发）：一个 workgroup
        // 处理一个分箱条目（一簇的一个材质区间），派发数 = 该组软件段条目数（分箱 finalize 写进
        // swDispatchAttrs[组]）。组基址 = 视图切片（多视图合批；单视图 = 0）。
        // 硬件段的簇由硬件绘制路径消费，不进软件光栅。
        // 诊断计数清零（先于一切光栅内核）与全部组内核合成一次提交：一次 compute 调用在
        // three r187 里就是一次独立命令缓冲 submit，逐内核提交在本机是 30-60µs 级固定开销。
        this.updateGroupMasks(renderer);
        const mainMask =
            this.m_groupMaskGen === this.m_pipeline.binGeneration ? this.m_mainGroupMask : null;
        const dispatches: NaniteComputeDispatch[] = [{ node: this.m_debugKernel }];
        if (this.m_plainKernelEnabled && this.m_mergedPrefixMainKernel !== null) {
            this.declareMergedBuffers(renderer);
            // 1 线程前缀内核先写合并派发参数（跨 dispatch 依赖：独立 compute 提交保证可见）
            renderer.compute(this.m_mergedPrefixMainKernel);
            for (const pass of this.m_passes) {
                const kernel = this.m_mergedMainKernels[pass];
                if (kernel) {
                    dispatches.push({
                        node: kernel,
                        dispatchSize: this
                            .m_mergedMainDispatchAttr as IndirectStorageBufferAttribute
                    });
                }
            }
        }
        for (const pass of this.m_passes) {
            for (let g = 0; g < this.m_groupCount; g++) {
                if (mainMask !== null && mainMask[vBase + g] === 0) {
                    continue;
                }
                const kernel = this.m_clusterKernel[g]?.[pass];
                if (kernel) {
                    dispatches.push({
                        node: kernel,
                        dispatchSize: this.m_pipeline.swDispatchAttrs[vBase + g]
                    });
                }
            }
        }
        runNaniteComputeBatch(renderer, dispatches);
        // 主遍光栅全部派发完毕：通知宿主（两遍遮挡的后遍阶段从这里起步）
        this.onMainDispatched?.(renderer, camera);
    }

    /**
     * 后遍光栅（UE PostPass 的 "SW Rasterize (Triangles)"，NaniteCullRaster.cpp:6216-6237）：与主遍同一套
     * 光栅内核置换，只是消费后遍分箱（PostPassBinning）的条目与派发参数；写同一个光栅目标
     * （可见性缓冲的深度裁决把两轮合并）。深度专用缓冲（阴影视图）同理。
     */
    dispatchPost(renderer: WebGPURenderer): void {
        // 与主遍同一视图切片（m_activeView = 最近一次 onScenePass 的视图）
        const vBase = this.m_activeView * this.m_groupCount;
        this.m_uGroupBase.value = vBase;
        const postMask =
            this.m_groupMaskGen === this.m_pipeline.binGeneration ? this.m_postGroupMask : null;
        if (postMask !== null) {
            let active = false;
            for (let g = 0; g < this.m_groupCount; g++) {
                if (postMask[vBase + g] !== 0) {
                    active = true;
                    break;
                }
            }
            if (!active) {
                return; // 后遍分箱全空：整批跳过（常见：后遍无找回簇）
            }
        }
        const dispatches: NaniteComputeDispatch[] = [];
        if (this.m_plainKernelEnabled && this.m_mergedPrefixPostKernel !== null) {
            this.declareMergedBuffers(renderer);
            renderer.compute(this.m_mergedPrefixPostKernel);
            this.m_groupIndex = 0;
            for (const pass of this.m_passes) {
                let kernel = this.m_mergedPostKernels[pass];
                if (!kernel) {
                    kernel = this.m_mergedPostKernels[pass] = this.buildRasterKernel(
                        pass,
                        true,
                        true
                    );
                }
                dispatches.push({
                    node: kernel,
                    dispatchSize: this.m_mergedPostDispatchAttr as IndirectStorageBufferAttribute
                });
            }
        }
        for (const pass of this.m_passes) {
            for (let g = 0; g < this.m_groupCount; g++) {
                if (postMask !== null && postMask[vBase + g] === 0) {
                    continue;
                }
                const def = this.m_materials[g];
                if (def?.alphaMode === "BLEND" || this.isPlainGroup(g)) {
                    continue;
                }
                let kernels = this.m_postClusterKernel[g];
                if (!kernels) {
                    kernels = {};
                    this.m_postClusterKernel[g] = kernels;
                }
                // 组号是 buildRasterKernel 的构建期输入（构造函数里逐组设置）；惰性构建必须先设它，
                // 否则全部后遍内核都按最后一个组构建（实机：读到空组、零输出）
                this.m_groupIndex = g;
                const kernel =
                    kernels[pass] ?? (kernels[pass] = this.buildRasterKernel(pass, true));
                dispatches.push({
                    node: kernel,
                    dispatchSize: this.m_pipeline.swDispatchPostAttrs[vBase + g]
                });
            }
        }
        runNaniteComputeBatch(renderer, dispatches);
    }

    /** 本光栅器消费的割管线（阴影视图的光栅器与阴影视图割管线配对用） */
    get pipeline(): GpuCutPipeline {
        return this.m_pipeline;
    }

    /** All compute kernels built for this raster (clear, per-group raster, post, debug). */
    get computeNodes(): ComputeNode[] {
        const nodes: Array<ComputeNode | undefined> = [this.m_debugKernel];
        for (const group of this.m_clusterKernel) {
            nodes.push(...Object.values(group));
        }
        for (const group of this.m_postClusterKernel) {
            nodes.push(...Object.values(group));
        }
        nodes.push(...Object.values(this.m_mergedMainKernels));
        nodes.push(...Object.values(this.m_mergedPostKernels));
        if (this.m_mergedPrefixMainKernel) nodes.push(this.m_mergedPrefixMainKernel);
        if (this.m_mergedPrefixPostKernel) nodes.push(this.m_mergedPrefixPostKernel);
        nodes.push(...this.m_vis.computeNodes);
        return nodes.filter((node): node is ComputeNode => node != null);
    }

    /** 该组是否属于合并内核处理的普通组（OPAQUE 双面非 MASK） */
    private isPlainGroup(g: number): boolean {
        return (
            this.m_plainFlagsAttr !== null && (this.m_plainFlagsAttr.array as Uint32Array)[g] === 1
        );
    }

    /** 内核至少派发过一次（未派发时 scratch 缓冲在 GPU 上还不存在，不能回读） */
    get hasDispatched(): boolean {
        return this.m_dispatched;
    }

    /** resolve 全屏三角形加入场景（可见性由 renderer 每帧切换） */
    addToScene(scene: Object3D): void {
        for (const mesh of this.m_resolveMeshes) {
            if (mesh.parent !== scene) scene.add(mesh);
        }
    }

    get resolveMeshes(): Mesh[] {
        return this.m_resolveMeshes;
    }

    /**
     * 速度 MRT 提供者（`ViewRenderManager`）。resolve/硬件段的 velocity 不再走「世界点 +
     * 相机项」公式——那对移动模型是瞎的：相机-only 速度把上一帧位置按 `p + ΔC` 重建
     * （map 几何静止的合同），物体自身位移 ΔO 完全不在里面，移动的车在 FSR 下沿运动
     * 方向拖一条鬼影。现在的逐实例速度 = 本帧 UVP 行 × 局部顶点 与 INSTANCE_PREV_UVP
     * 行 × 局部顶点的 NDC 差（UE NaniteDepthExport.usf:185 的 Current/Prev UVP 对形状），
     * provider 只作为「场景 pass 现在是否带 velocity MRT」的门（velocityMrtActive）。
     *
     * provider 晚到/更换时对已建材质原地重建（`needsUpdate`）；正常时序下
     * `MapView.updateNaniteInstances` 在第一次 Nanite 帧之前注入，构建期即可生效。
     */
    setVelocityProvider(provider: NaniteVelocityProvider | null): void {
        this.m_velocityProvider = provider;
        this.m_velocityActive = provider?.velocityMrtActive === true;
        this.applyResolveVelocityMrt();
    }

    /** 给已建的 resolve 材质重设（或清除）velocity 的材质级 MRT 覆盖。 */
    private applyResolveVelocityMrt(): void {
        for (const mesh of this.m_resolveMeshes) {
            const material = mesh.material as Material | null;
            if (material == null) continue;
            const build = this.m_resolveVelocityBuilders.get(material);
            const velocity = build != null && this.m_velocityActive ? build() : null;
            (material as MrtMaterial).mrtNode = velocity != null ? mrt({ velocity }) : null;
            material.needsUpdate = true;
        }
    }

    /**
     * resolve 的逐实例速度节点：`UVP × 局部顶点` 与 `PrevUVP × 局部顶点` 的 NDC 差
     * （UE NaniteDepthExport.usf:185 用 SvPosition + depth 走同一对 UVP 重建；本仓
     * resolve 手里就是局部顶点，直接正算，不需要从深度反解）。矩阵从逐实例矩阵块的
     * [32,48) / [48,64) 区间读（onScenePass 从 pipeline 行表搬运；两支都是 unjittered
     * ——MVP 行带场景 pass 抖动，不能进速度）。
     *
     * @param instanceBlock - 本像素可见簇的实例矩阵块基址（inst × INSTANCE_MATRIX_STRIDE）
     * @param local0-2 - 三顶点未位移局部位置（风摆位移不进速度，与旧世界点公式同口径）
     * @param rawBary - 原始屏幕重心系数（e/area）：NDC 沿屏幕线性，用它们插值精确；
     *                  透视校正权重（w0..w2）是世界点专用，对 NDC 再做一次 = 二次除 w
     */
    private buildResolveVelocityNode(
        instanceBlock: Node,
        local0: Node,
        local1: Node,
        local2: Node,
        rawBary: readonly [Node, Node, Node]
    ): any {
        const prevUvp = mat4FromStorage(this.m_mvp, instanceBlock.add(uint(32)));
        const currUvp = mat4FromStorage(this.m_mvp, instanceBlock.add(uint(48)));
        const ndcAt = (mat: Node, local: Node): Node => {
            const c = mat.mul(vec4(local, 1.0));
            return c.xyz.div(c.w);
        };
        return rawBary[0]
            .mul(ndcAt(currUvp, local0))
            .add(rawBary[1].mul(ndcAt(currUvp, local1)))
            .add(rawBary[2].mul(ndcAt(currUvp, local2)))
            .sub(
                rawBary[0]
                    .mul(ndcAt(prevUvp, local0))
                    .add(rawBary[1].mul(ndcAt(prevUvp, local1)))
                    .add(rawBary[2].mul(ndcAt(prevUvp, local2)))
            );
    }

    /**
     * HLOD 跨淡：设置本光栅器 resolve 材质的 screen-door 覆盖率（0..1，1 = 原始）。
     * 已建材质立即更新，尚未创建的 resolve 材质在创建时继承当前覆盖率。
     */
    setOpacity(factor: number, invertDither: boolean = false): void {
        this.m_opacityFactor = Math.min(1, Math.max(0, Number.isFinite(factor) ? factor : 1));
        this.m_invertDither = invertDither;
        for (const mesh of this.m_resolveMeshes) {
            const material = mesh.material as Material | null;
            if (material) {
                this.applyResolveOpacity(material);
            }
        }
    }

    private applyResolveOpacity(material: Material): void {
        let base = this.m_resolveBaseOpacity.get(material);
        if (base === undefined) {
            base = material.opacity;
            this.m_resolveBaseOpacity.set(material, base);
        }
        material.opacity = base;
        if (material.transparent) {
            material.transparent = false;
            material.needsUpdate = true;
        }
        let dither = this.m_resolveDithers.get(material);
        if (!dither) {
            if (this.m_opacityFactor >= 1) {
                // Never faded: leave the material untouched (no noise cost).
                return;
            }
            // Resolve materials are opaque (BLEND segments are not built): use a
            // screen-door mask so the fade never leaves an alpha-blended forest.
            dither = createScreenDoorFade(base);
            this.m_resolveDithers.set(material, dither);
            const target = material as Material & {
                opacityNode?: unknown;
                alphaTestNode?: unknown;
                alphaTest: number;
                needsUpdate: boolean;
            };
            target.opacityNode = dither.node;
            if (!target.alphaTestNode && !(target.alphaTest > 0)) {
                target.alphaTestNode = float(1e-4);
            }
            target.needsUpdate = true;
        }
        dither.set(this.m_opacityFactor, this.m_invertDither);
    }

    /** 本光栅器的写入目标（单元测试回读用）：可见性缓冲 / 深度专用缓冲 */
    get visibilityBuffer(): NaniteVisibilityBuffer | NaniteDepthBuffer {
        return this.m_vis;
    }

    /** 诊断槽位表（readbackDiagForTest 的返回值下标；与类头 scratch 布局一致） */
    static readonly DIAG = {
        /** 进入光栅的三角形（UE bTriValid：线程号 < 区间三角形数） */
        ENTERING: 0,
        /** 通过绕序判定（SetupTriangle 的背面剔除 / 换绕序之后 bIsValid 仍为真） */
        GATED: 1,
        /** 包围矩形非空（SetupTriangle 裁剪钳位 + MinPixel + 63 上限之后仍有像素） */
        BBOX_IN_VIEW: 2,
        /** Tri.bIsValid && bTriValid——真正光栅的三角形数（与 BBOX_IN_VIEW 是同一判定点） */
        SOFT: 3,
        /** 写入像素数 */
        PIXEL_WRITES: 4,
        /** 至少写了一个像素的线程数 */
        THREADS_WROTE: 5,
        /** 实际光栅的包围盒像素总数 */
        BBOX_PIXELS_SUM: 6,
        /** 单线程包围盒像素上限 */
        BBOX_PIXELS_MAX: 7
    } as const;

    /**
     * 单元测试用：回读诊断槽位。相机静止、分箱完成后调用。
     */
    async readbackDiagForTest(renderer: WebGPURenderer): Promise<Uint32Array> {
        const buffer = await renderer.getArrayBufferAsync(
            this.scratchAttr,
            null,
            0,
            NaniteSoftwareRaster.SCRATCH_DEBUG_SLOTS * 4
        );
        return new Uint32Array(buffer).slice();
    }

    // ---------------- 光栅 kernel ----------------

    /**
     * 读一条可见簇记录（UE GetVisibleCluster / UnpackVisibleCluster，NaniteDataDecode.ush:396-425，
     * 非扩展 2 dword；展开式见 NaniteVisibleCluster.unpackVisibleClusterWords）。
     * 单视图：只取 InstanceId 与簇号（UE 的 PackedClusterRef，本仓 = 资源内全局簇号）。
     */
    private readVisibleCluster(recordIndex: Node): { inst: Node; cluster: Node; flags: Node } {
        const visible = this.m_pipeline.visibleClustersNode;
        const vb = recordIndex.mul(uint(VISIBLE_CLUSTER_DWORDS));
        const d0 = visible.element(vb);
        const d1 = visible.element(vb.add(uint(1)));
        return {
            inst: d0.shiftRight(uint(17)).bitOr(d1.bitAnd(uint(0x1ff)).shiftLeft(uint(15))),
            cluster: d1.shiftRight(uint(9)),
            // Flags 占低 5 位（PackVisibleCluster：Flags(5) / ViewId(12) / InstanceId(24) / ClusterRef(23)）
            flags: d0.bitAnd(uint(0x1f))
        };
    }

    /**
     * 簇内第 triIndex 个三角形所属的材质（UE：像素值 → (可见簇, 三角形号) → 该三角形所在的光栅
     * bin；NaniteShadeBinning.usf 据此把像素分进各材质的着色 bin）。本仓簇的三角形按材质段连续，
     * 材质段边界在 run 表：取第一个覆盖【簇内三角形号】的 run。
     */
    private triangleMaterial(record: { cluster: Node }, triIndex: Node): Node {
        const uints = this.m_pipeline.uintsNode;
        const c = record.cluster;
        // 必须包在 Fn 里：If 只能在 TSL 构建栈内创建（JS 侧直接展开会让
        // three.tsl.js 的 If 拿到 null builder）。Fn 同时把展开体延迟到着色器构建。
        return Fn(() => {
            const runOffset = uints.element(uint(this.m_pipeline.layout.uRunOffset).add(c)).toVar();
            const runCount = uints.element(uint(this.m_pipeline.layout.uRunCount).add(c)).toVar();
            const mat = uint(0).toVar();
            const acc = uint(0).toVar();
            const found = uint(0).toVar();
            // 【JS 侧展开，禁止动态 end 的 TSL Loop】：`Loop({ end: runCount })` 里
            // runCount 是 storage 读节点，这条动态循环在本机 WebGPU 下**一次都不执行**
            // （found 恒 0 → 所有像素回落到材质 0 的灰白 Cap 贴图，Linden 远景"白叶"
            // 的根因，2026-12-10）。每簇材质 run 数受构建链约束（≤4），固定展开即可；
            // 展开次数用 UE 上限 NANITE_MAX_CLUSTER_MATERIALS 的保守值 8。
            const MAX_RUNS = 8;
            for (let k = 0; k < MAX_RUNS; k++) {
                const at = runOffset
                    .add(uint(k))
                    .mul(uint(3))
                    .add(uint(this.m_pipeline.layout.uRuns));
                const count = uints.element(at.add(uint(2))).div(uint(3));
                // run 的三角形数相对簇起点，必须拿簇内三角形号比
                If(uint(k).lessThan(runCount), () => {
                    If(found.equal(uint(0)), () => {
                        If(triIndex.lessThan(acc.add(count)), () => {
                            mat.assign(uints.element(at));
                            found.assign(uint(1));
                        });
                    });
                    If(found.equal(uint(0)), () => {
                        acc.assign(acc.add(count));
                    });
                });
            }
            return mat;
        })();
    }

    /**
     * 解码簇内第 triIndex 个三角形（UE DecodeTriangleIndices，NaniteRasterizer.usf:829）。
     * 输出打包索引（inst<<24 + 簇 arena 基址 + 簇内顶点槽位），与硬件批处理材质的
     * vertex_index 约定同一种值。材质由光栅组决定（内核按组派发），这里不再查材质段。
     * （resolve 的像素解码用；光栅内核走 decodeTriangleSlots 的簇内顶点缓存。）
     */
    private decodeTriangle(record: { inst: Node; cluster: Node }, triIndex: Node): DecodedTriangle {
        const uints = this.m_pipeline.uintsNode;
        const c = record.cluster;
        // srcIndex 里的全局三角形号（簇区间起点 + 簇内三角形号）
        const globalTri = uints
            .element(uint(this.m_pipeline.layout.uTriStart).add(c))
            .add(triIndex)
            .toVar();
        // 打包值 = inst<<24 + 簇 arena 基址 + 簇内顶点槽位（加法：arena 基址不保证按槽位
        // 位宽对齐，位或会把两者叠在一起）
        const base = record.inst.shiftLeft(uint(24)).toVar();
        const arenaBase = uints.element(uint(this.m_pipeline.layout.uArenaBase).add(c)).toVar();
        const src = uint(this.m_pipeline.layout.uSrcIndexOff).add(globalTri.mul(uint(3)));
        return {
            p0: base.add(arenaBase).add(uints.element(src)).toVar(),
            p1: base
                .add(arenaBase)
                .add(uints.element(src.add(uint(1))))
                .toVar(),
            p2: base
                .add(arenaBase)
                .add(uints.element(src.add(uint(2))))
                .toVar(),
            inst: record.inst
        };
    }

    /**
     * 簇内第 triIndex 个三角形的三个顶点在【簇内】的槽位号（UE DecodeTriangleIndices，
     * NaniteRasterizer.usf:829）：uints[srcIndexOffset + (triStart + triIndex)·3 + k]。
     * 光栅器的簇内顶点缓存按簇内槽位号索引。
     */
    private decodeTriangleSlots(triStart: Node, triIndex: Node): [Node, Node, Node] {
        const uints = this.m_pipeline.uintsNode;
        const src = uint(this.m_pipeline.layout.uSrcIndexOff)
            .add(triStart.add(triIndex).mul(uint(3)))
            .toVar();
        return [
            uints.element(src).toVar(),
            uints.element(src.add(uint(1))).toVar(),
            uints.element(src.add(uint(2))).toVar()
        ];
    }

    /**
     * UE TNaniteWritePixel::operator()（NaniteRasterizationCommon.ush:322-370）+
     * RasterizeTri_Adaptive（NaniteRasterizer.ush:291-299）：
     *   FRasterTri Tri = SetupTriangle( ScissorRect, Verts );
     *   if (Tri.bIsValid && bTriValid) RasterizeTri_Adaptive( Tri, NaniteWritePixel );
     * verts = 三顶点子像素裁剪坐标（簇内顶点缓存来的）；uvs = 三顶点 UV，仅像素可编程
     * （masked）路径非 null——UE 的 FNaniteTransformedVert.CustomizedUVs；
     * forceScanline = NANITE_PIXEL_PROGRAMMABLE（编译期常量：像素可编程置换恒走扫描线）。
     */
    private emitRasterTriangle(
        pass: RasterPass,
        diag: RasterDiag,
        verts: readonly [Node, Node, Node],
        uvs: readonly [Node, Node, Node] | null,
        triIndex: Node,
        visibleIndex: Node,
        backFaceCull: boolean,
        forceScanline: boolean,
        laneActive: Node,
        resolveTag: Node | null
    ): void {
        const vis = this.m_vis;
        const viewport = this.m_uViewport;
        // 当前写入半区基址（可见性缓冲 = parity 乒乓；深度专用 = 0）
        const curBase = vis.curBase().toVar();
        // 行跨距 = 可见性缓冲（光栅上下文）的宽度：视图是缓冲的子矩形（UE ViewRect /
        // RasterContextSize），FSR 缩放下 m_uViewport 小于缓冲，像素位置仍按视图换算
        const stride = uint(this.m_vis.width).toVar();
        // UE PackVisPixelX（NaniteDataDecode.ush:890-893）：((可见簇下标 + 1) << 8) | 三角形号；
        // 高 6 位 = 本光栅器的 pipelineId（可见簇下标 < 2^17，+1 后再移 8 位不越 26 位）
        const payload = this.m_uPipelineId
            .shiftLeft(uint(26))
            .bitOr(visibleIndex.add(uint(1)).shiftLeft(uint(8)))
            .bitOr(triIndex)
            .toVar();
        const tri = setupTriangle(verts[0], verts[1], verts[2], backFaceCull, viewport);
        // UE 像素可编程路径的材质 mask（FMaterialShader::EvaluatePixel → GetDitheredMaterialMask，
        // NaniteRasterizationCommon.ush:607-632）：本仓 = MASK 材质的 baseColor alpha；
        // 无贴图的 MASK 材质 alpha 是常量，不逐像素求值
        const def = this.m_materials[this.m_groupIndex];
        const mask =
            uvs && def?.map && def.alphaMode === "MASK"
                ? {
                      map: def.map,
                      // 与 resolve 同一个 texel 密度 uniform（每帧随贴图加载刷新）
                      ts: this.m_uTexelSize[this.m_groupIndex],
                      mipMax: log2(this.m_uTexelSize[this.m_groupIndex]),
                      cutoff: uniform(def.alphaCutoff ?? 0.5)
                  }
                : null;

        // UE：if (Tri.bIsValid && bTriValid) —— 执行到 RasterizeTri_Adaptive 调用点的 lane
        const reached = laneActive.and(tri.valid.equal(uint(1))).toVar();
        // 诊断：ENTERING = bTriValid；GATED = 通过绕序（背面剔除 / 换绕序）判定
        If(laneActive, () => {
            diag.add(0);
            If(tri.windingOk.equal(uint(1)), () => {
                diag.add(1);
            });
        });
        // 调用点之后的部分：RasterizeTri_Adaptive( Tri, NaniteWritePixel )
        const rasterize = (raster: (t: RasterTri, w: PixelWriter) => void): void => {
            // 诊断：实际光栅的包围盒像素数（求和 / 单线程上限）
            const bboxPx = uint(
                tri.maxPx.x.sub(tri.minPx.x).add(1.0).mul(tri.maxPx.y.sub(tri.minPx.y).add(1.0))
            ).toVar();
            // BBOX_IN_VIEW 与 SOFT：SetupTriangle 的"无像素覆盖"判定与 bIsValid 是同一个结果
            diag.add(2);
            diag.add(3);
            diag.add(6, bboxPx);
            diag.max(7, bboxPx);
            const wrote = uint(0).toVar();
            const write: PixelWriter = (x, y, cx0, cx1, cx2) => {
                // float DeviceZ = Tri.DepthPlane.x + Tri.DepthPlane.y * C.y + Tri.DepthPlane.z * C.z;
                const deviceZ = tri.depthPlane.x
                    .add(tri.depthPlane.y.mul(cx1))
                    .add(tri.depthPlane.z.mul(cx2));
                // FVisBufferPixel::EarlyDepthTest / Write（NaniteWritePixel.ush:48-95）：
                // Depth = saturate( Depth ); DepthInt = asuint( Depth );
                const depthInt = floatBitsToUint(clamp(deviceZ, 0.0, 1.0)).toVar();
                const pixelIndex = curBase.add(y.mul(stride)).add(x).toVar();
                const passed = uint(1).toVar();
                if (pass === "payload") {
                    // 本仓两遍回退的载荷遍（UE 无此遍：64 位图像原子单遍写 value+depth）：
                    // 只重放深度遍里胜出的像素——深度缓冲里已是本像素的深度
                    If(atomicLoad(vis.depth.element(pixelIndex)).notEqual(depthInt), () => {
                        passed.assign(uint(0));
                    });
                }
                if (uvs) {
                    // NANITE_PIXEL_PROGRAMMABLE && !NANITE_TESSELLATION
                    // #if ENABLE_EARLY_Z_TEST（= NANITE_PIXEL_PROGRAMMABLE）
                    //     BRANCH if( !Pixel.EarlyDepthTest() ) return;
                    // 两遍回退的 depth 遍 = UE 的 OutDepthBuffer[ Position ] < DepthInt（DEPTH_ONLY 分支）。
                    // 融合遍省略 EarlyDepthTest（平台限制）：可见性缓冲是 atomic<vec2u>，该扩展没有
                    // load 内建，同一块缓冲又不能再按 atomic<u32> 绑第二次（WebGPU 禁止同一 usage
                    // scope 内可写 storage 绑定别名）。EarlyDepthTest 只省掉必然落选像素的材质求值，
                    // 不改变裁决（Pixel.Write 仍按深度取最大）；差别仅在深度位完全相同的平局取值。
                    if (pass === "depth") {
                        If(
                            atomicLoad(vis.depth.element(pixelIndex)).greaterThanEqual(depthInt),
                            () => {
                                passed.assign(uint(0));
                            }
                        );
                    }
                    if (mask) {
                        // UE 在 EarlyDepthTest 失败后直接 return，CalculateBarycentrics / EvaluatePixel
                        // （alpha 贴图采样）不会执行。这里必须把整段 mask 求值放进闸门内：只门控写入
                        // 等于让每个覆盖像素都付一次 texture fetch，Early-Z 就没省到最贵的部分
                        // （叶簇 = 小三角形 + MASK，这是软光栅的主要成本之一）。两遍回退的 payload
                        // 遍用"深度等于胜者"作同一道闸门。
                        If(passed.equal(uint(1)), () => {
                            // FBarycentrics Barycentrics = CalculateBarycentrics( Tri, C, false );
                            // （NaniteRasterizationCommon.ush:81-104："Perspective correct derivatives are not
                            // worth the effort for masked/PDO" → Value_dx = Tri.Barycentrics_dx）
                            const cInvW = vec3(cx0, cx1, cx2).mul(tri.invW);
                            const bary = cInvW.div(cInvW.x.add(cInvW.y).add(cInvW.z)).toVar();
                            // Lerp( UV0, UV1, UV2, Barycentrics )（Barycentrics.ush:14-21）
                            const uv = uvs[0]
                                .mul(bary.x)
                                .add(uvs[1].mul(bary.y))
                                .add(uvs[2].mul(bary.z))
                                .toVar();
                            // TexCoords_DDX / DDY = Lerp(…, Value_dx / Value_dy)，texel 单位
                            const ddx = uvs[0]
                                .mul(tri.baryDx.x)
                                .add(uvs[1].mul(tri.baryDx.y))
                                .add(uvs[2].mul(tri.baryDx.z))
                                .mul(mask.ts)
                                .toVar();
                            const ddy = uvs[0]
                                .mul(tri.baryDy.x)
                                .add(uvs[1].mul(tri.baryDy.y))
                                .add(uvs[2].mul(tri.baryDy.z))
                                .mul(mask.ts)
                                .toVar();
                            const mip = min(isotropicMipLevel(ddx, ddy), mask.mipMax);
                            const alpha = texture(mask.map as never, uv as never).level(
                                mip as never
                            ).a;
                            // bValid = GetDitheredMaterialMask( ... ) >= 0.0：本仓 mask = alpha 过阈值
                            // （UE 固定 OpacityMaskClipValue；覆盖率由 AlphaCutoutTexture 的
                            // mip 链 alpha coverage 缩放保持，不再随 mip 降阈值；a <= 阈值丢弃）
                            If(alpha.lessThanEqual(mask.cutoff), () => {
                                passed.assign(uint(0));
                            });
                        });
                    }
                }
                // Pixel.Write()
                If(passed.equal(uint(1)), () => {
                    if (pass === "fused") {
                        // ImageInterlockedMaxUInt64( OutVisBuffer, PixelPos, Pack(PixelValue, DepthInt) )
                        // 的 64 位原子等价（WGSL 扩展 atomic_vec2u_min_max，见 NaniteAtomicVec2）：
                        // x = payload（低 32 位），y = depthBits（高 32 位），深度优先裁决
                        atomicStoreMaxVec2u(
                            vis.packedAtomic.element(pixelIndex),
                            uvec2(payload, depthInt)
                        );
                    } else if (pass === "depth") {
                        atomicMax(vis.depth.element(pixelIndex), depthInt);
                    } else {
                        atomicStore(vis.payload.element(pixelIndex), payload);
                        // 材质标签跟随载荷一起写（仅深度胜出者到这里）：resolve 入口单次 load 判定丢弃
                        if (resolveTag !== null && vis.depthOnly === false) {
                            const tagWrite = vis.tagWrite;
                            if (tagWrite !== null) {
                                atomicStore(tagWrite.element(pixelIndex.sub(curBase)), resolveTag);
                            }
                        }
                    }
                    wrote.addAssign(uint(1));
                });
            };
            raster(tri, write);
            // 写入像素数按线程聚合后只做一次原子累加：逐像素原子是全局同地址串行热点
            If(wrote.greaterThan(uint(0)), () => {
                diag.add(4, wrote);
                diag.add(5);
            });
        };
        // bool bScanline = NANITE_PIXEL_PROGRAMMABLE || WaveActiveAnyTrue( Tri.MaxPixel.x - Tri.MinPixel.x > 4 );
        if (forceScanline) {
            If(reached, () => {
                rasterize(rasterizeTriScanline);
            });
        } else {
            // HLSL 的 WaveActiveAnyTrue 只统计执行到调用点的 lane；WGSL 的 subgroupAny 必须在
            // 一致控制流里调用——把"到达调用点 且 宽 > 4"并成每 lane 的谓词，在这里（三角形循环体
            // 顶层，一致控制流）求任意值，再进各自的分支
            const bScanline = subgroupAny(
                reached.and(tri.maxPx.x.sub(tri.minPx.x).greaterThan(4.0))
            );
            If(bScanline, () => {
                If(reached, () => {
                    rasterize(rasterizeTriScanline);
                });
            }).Else(() => {
                If(reached, () => {
                    rasterize(rasterizeTriRect);
                });
            });
        }
    }

    /**
     * 一个光栅组的软件光栅内核 = UE MicropolyRasterize → ClusterRasterize
     * （NaniteRasterizer.usf:2420-2439、:429-883）：一个 workgroup 处理分箱里的一个条目 =
     * 一个簇的一个材质区间（FetchClusterRef<false>(GroupIndex) :155-181：Offset = 组的
     * ClusterOffset + GroupIndex，条目 = (VisibleIndex, (RasterBin<<16)|(RangeStart<<8)|RangeNum)），
     * 逐光栅组间接派发（本仓 = swDispatchAttrs[g]，见 onScenePass）。
     *
     * UE 按材质是否像素可编程（FSceneProxyBase::IsPixelProgrammableRaster，NaniteSceneProxy.h:273-278
     * = bUsesPixelDepthOffset || bMasked）选置换，本仓 = 材质是否 MASK：
     *
     * (A) 像素可编程（masked）—— :600-749。C++ 置换设 NANITE_VERT_REUSE_BATCH（NaniteCullRaster.cpp:1683-1685）
     *     → THREADGROUP_SIZE = 32（NaniteRasterizer.usf:80-84）并强制 32 宽 wave（CFLAG_Wave32，
     *     :1689-1691）。FirstTriIndex 每轮 +32，一线程一三角形；顶点滚动缓存 = 每线程持有的
     *     最近两批顶点（CachedTransformedVerts[0/1]）+ VertexCache_PointSubpixelClip[Index & 63]，
     *     用 WaveReadLaneAt(…, Index & 31) 读取，(Index − NumCachedVerts) & 32 选批；
     *     while (WaveActiveAnyTrue(MaxVertIndex >= NumCachedVerts)) 整批（每线程一个顶点）补进缓存。
     *     顶点序号满足 UE ConstrainClusterFIFO 的 32 尾随窗口约束（构建链 nanite_encode.cpp）。
     *     本仓映射：32 线程工作组 = 一个子组（WGSL：工作组小于子组上限时子组 = 整个工作组），
     *     WaveReadLaneAt ↔ subgroupBroadcast（逐分量），WaveActiveAnyTrue ↔ subgroupAny。
     *     UE 的 groupshared VertexCache_PointSubpixelClip[Index & 63] 存的就是最近两批的
     *     PointSubpixelClip，与 CachedTransformedVerts 是同一批数据；这里 PointSubpixelClip
     *     （+ 材质求值要用的 UV）直接留在滚动窗口的子-group 寄存器里，单波工作组不需要组屏障。
     *
     * (B) 非像素可编程（不透明）—— :751-883，THREADGROUP_SIZE = 64。先把整簇顶点
     *     （≤ VERTEX_CACHE_SIZE = 256 个）变换成子像素裁剪坐标写进 groupshared 缓存
     *     （GroupVertsX/Y/Z，SetGroupVert），GroupMemoryBarrierWithGroupSync；再每 64 个三角形
     *     一轮（UNROLL，j < NANITE_MAX_CLUSTER_TRIANGLES），一线程一三角形，从缓存取三个顶点。
     *     本仓：workgroupArray('vec4', 256) + workgroupBarrier（three r187 的 var<workgroup>）。
     */
    /**
     * 合并内核的前缀表内核（单线程）：对普通组按 SWCount 做排他前缀和写入 prefix[0..M]，
     * 并把总条目数写进合并间接派发参数 [total, 1, 1]（主/后遍各一套）。
     */
    private buildMergedPrefixKernel(post: boolean): ComputeNode {
        const M = this.m_groupCount;
        const binMeta = post ? this.m_pipeline.binMetaPostNode : this.m_pipeline.binMetaNode;
        const flags = this.m_plainFlagsNode as StorageNode;
        const prefix = (
            post ? this.m_mergedPostPrefixNode : this.m_mergedMainPrefixNode
        ) as StorageNode;
        const dispatch = (
            post ? this.m_mergedPostDispatchNode : this.m_mergedMainDispatchNode
        ) as StorageNode;
        return Fn(() => {
            If(instanceIndex.equal(uint(0)), () => {
                const acc = uint(0).toVar();
                for (let g = 0; g < M; g++) {
                    prefix.element(uint(g)).assign(acc);
                    If(flags.element(uint(g)).notEqual(uint(0)), () => {
                        acc.addAssign(binMeta.element(uint(g * BIN_META_STRIDE + 1)));
                    });
                }
                prefix.element(uint(M)).assign(acc);
                dispatch.element(uint(0)).assign(acc);
                dispatch.element(uint(1)).assign(uint(1));
                dispatch.element(uint(2)).assign(uint(1));
            });
        })().compute(1);
    }

    /** 合并内核的间接缓冲须在首次 compute 绑定前按最终用途创建（同 GpuCutPipeline.declareBuffers） */
    private declareMergedBuffers(renderer: WebGPURenderer): void {
        if (this.m_mergedBuffersDeclared || this.m_mergedMainDispatchAttr === null) {
            return;
        }
        this.m_mergedBuffersDeclared = true;
        const backend = (
            renderer as unknown as {
                backend?: {
                    createIndirectStorageAttribute?: (attr: unknown) => void;
                };
            }
        ).backend;
        const declare = backend?.createIndirectStorageAttribute?.bind(backend);
        if (!declare) {
            return;
        }
        declare(this.m_mergedMainDispatchAttr);
        if (this.m_mergedPostDispatchAttr !== null) {
            declare(this.m_mergedPostDispatchAttr);
        }
    }

    private buildRasterKernel(pass: RasterPass, post = false, merged = false): ComputeNode {
        // post = 后遍：消费后遍分箱（UE PostPassBinning 的 BinningData），主遍读主遍分箱
        const binMeta = post ? this.m_pipeline.binMetaPostNode : this.m_pipeline.binMetaNode;
        const binData = post ? this.m_pipeline.binDataPostNode : this.m_pipeline.binDataNode;
        const uints = this.m_pipeline.uintsNode;
        const positions = this.m_vertex.positions;
        const uvsNode = this.m_vertex.uvs;
        const group = this.m_groupIndex;
        // 材质标签值（与 resolve 材质的期望值同一编码）：只在非融合可见性缓冲的载荷遍写入
        const visTagWrite = this.m_vis.depthOnly ? null : this.m_vis.tagWrite;
        const resolveTagConst =
            visTagWrite === null || merged ? null : uint(this.resolveTagOf(group));
        const prefixNode = merged
            ? post
                ? this.m_mergedPostPrefixNode
                : this.m_mergedMainPrefixNode
            : null;
        const viewport = this.m_uViewport;
        // UE IsPixelProgrammableRaster = bUsesPixelDepthOffset || bMasked
        const pixelProgrammable = !merged && this.m_materials[group]?.alphaMode === "MASK";
        const threadGroupSize = pixelProgrammable ? 32 : 64;
        // UE SetupTriangle< NANITE_SUBPIXEL_SAMPLES, !NANITE_TWO_SIDED >：单面材质剔除背面
        const backFaceCull = !merged && this.m_singleSidedMaterials.includes(group);
        // 诊断计数（payload 遍不记账，避免两遍重复累计）
        const dbg = pass === "payload" ? null : this.m_debug;
        const diag: RasterDiag = {
            add: (slot: number, value?: Node): void => {
                if (dbg) {
                    atomicAdd(dbg.element(uint(slot)), value === undefined ? uint(1) : value);
                }
            },
            max: (slot: number, value: Node): void => {
                if (dbg) atomicMax(dbg.element(uint(slot)), value);
            }
        };

        return Fn(() => {
            // FetchClusterRef<false>(GroupIndex)：本组的 ClusterOffset + 组内条目号。
            // 组基址 = uGroupBase（多视图合批按视图切片，onScenePass/dispatchPost 设置）；
            // 单视图恒 0 → 组号 = 材质号，与旧布局一致。
            // 合并内核：workgroup id = 扁平条目号，在前缀表上二分得到普通组号 g 与组内条目号
            let groupNode: Node = uint(group);
            let localEntry: Node = workgroupId.x;
            if (merged) {
                const w = workgroupId.x;
                const M = this.m_groupCount;
                const pfx = prefixNode as StorageNode;
                const lo = uint(0).toVar();
                const hi = uint(M).toVar();
                const steps = Math.ceil(Math.log2(Math.max(2, M)));
                for (let s = 0; s < steps; s++) {
                    const mid = lo.add(hi).shiftRight(uint(1)).toVar();
                    If(pfx.element(mid).lessThanEqual(w), () => {
                        lo.assign(mid);
                    }).Else(() => {
                        hi.assign(mid);
                    });
                }
                groupNode = lo.toVar();
                localEntry = w.sub(pfx.element(groupNode)).toVar();
            }
            const resolveTag = merged
                ? visTagWrite === null
                    ? null
                    : uint((this.pipelineId + 1) * 4096)
                          .add(groupNode)
                          .add(uint(1))
                : resolveTagConst;
            const entryBase = merged
                ? binMeta
                      .element(groupNode.mul(uint(BIN_META_STRIDE)))
                      .add(localEntry)
                      .mul(uint(BIN_DATA_STRIDE))
                      .toVar()
                : binMeta
                      .element(this.m_uGroupBase.add(uint(group)).mul(uint(BIN_META_STRIDE)))
                      .add(localEntry)
                      .mul(uint(BIN_DATA_STRIDE))
                      .toVar();
            const visibleIndex = binData.element(entryBase).toVar();
            const packed = binData.element(entryBase.add(uint(1))).toVar();
            // TriRange.Start / Num
            const rangeStart = packed.shiftRight(uint(8)).bitAnd(uint(0xff)).toVar();
            const rangeNum = packed.bitAnd(uint(0xff)).toVar();
            const record = this.readVisibleCluster(visibleIndex);
            const c = record.cluster;
            const triStart = uints.element(uint(this.m_pipeline.layout.uTriStart).add(c)).toVar();
            const arenaBase = uints.element(uint(this.m_pipeline.layout.uArenaBase).add(c)).toVar();
            const numVerts = uints.element(uint(this.m_pipeline.layout.uNumVerts).add(c)).toVar();
            // FNaniteView.TranslatedWorldToClip × InstanceData.LocalToTranslatedWorld：逐实例矩阵块
            // 前半段 = MVP（CPU f64 预算，见 onScenePass）
            const mvp = mat4FromStorage(
                this.m_mvp,
                record.inst.mul(uint(NaniteSoftwareRaster.INSTANCE_MATRIX_STRIDE))
            ).toVar();
            // DecodeTriangleIndices(Cluster, TriIndex) → 簇内顶点槽位
            const slotOf = (triIndex: Node, k: number): Node =>
                uints
                    .element(
                        uint(this.m_pipeline.layout.uSrcIndexOff)
                            .add(triStart.add(triIndex).mul(uint(3)))
                            .add(uint(k))
                    )
                    .toVar();
            // FetchTransformedNaniteVertex → PointClip = mul( float4( Position, 1 ), TranslatedWorldToClip )
            // → CalculateSubpixelCoordinates（NaniteRasterizationCommon.ush:60-66）
            const subpixelAt = (slot: Node): Node => {
                if (!this.m_wpo) {
                    return subpixelCoordinates(
                        mvp.mul(vec4(vertexPosition(positions, arenaBase.add(slot)), 1.0)),
                        viewport
                    );
                }
                // const bool bEvaluateWPO = (VisibleCluster.Flags & NANITE_CULLING_FLAG_ENABLE_WPO) != 0;
                // （NaniteRasterizer.usf:446-450）
                const wpoOn = record.flags
                    .bitAnd(uint(NANITE_CULLING_FLAG.ENABLE_WPO))
                    .notEqual(uint(0))
                    .toVar();
                // 实例矩阵块后半段 = 模型矩阵（InstanceData.LocalToTranslatedWorld，本仓 RTE 世界）
                const model = mat4FromStorage(
                    this.m_mvp,
                    record.inst.mul(uint(NaniteSoftwareRaster.INSTANCE_MATRIX_STRIDE)).add(uint(16))
                ).toVar();
                const positionLocal = vertexPosition(positions, arenaBase.add(slot)).toVar();
                const vertexWindCh = vertexWind(this.m_vertex.wind, arenaBase.add(slot));
                // float3 PointTranslatedWorld = mul( float4( InputVert.Position, 1 ), LOCAL_TO_TRANSLATED_WORLD ).xyz;
                // BRANCH if (bEvaluateWPO) PointTranslatedWorld += MaterialShader.EvaluateWorldPositionOffset();
                // const float4 PointClip = mul( float4( PointTranslatedWorld, 1 ), TRANSLATED_WORLD_TO_CLIP );
                // （NaniteRasterizer.usf:795-820）
                const clip = vec4(0.0).toVar();
                If(wpoOn, () => {
                    const positionWorld = model.mul(vec4(positionLocal, 1.0)).xyz;
                    const offset = this.m_wpo.definition.offset({
                        positionLocal,
                        positionWorld,
                        instanceTranslation: model.mul(vec4(0.0, 0.0, 0.0, 1.0)).xyz,
                        instanceIndex: record.inst,
                        time: this.m_wpo.time,
                        windA: vertexWindCh?.a,
                        windB: vertexWindCh?.b,
                        instanceLinear: model
                    });
                    clip.assign(this.m_uViewProj.mul(vec4(positionWorld.add(offset), 1.0)));
                }).Else(() => {
                    clip.assign(mvp.mul(vec4(positionLocal, 1.0)));
                });
                return subpixelCoordinates(clip, viewport);
            };
            const uvAt = (slot: Node): Node => vertexUv(uvsNode, arenaBase.add(slot));

            if (!pixelProgrammable) {
                // ---- (B) 非像素可编程：全簇顶点缓存（NaniteRasterizer.usf:782-873）----
                // groupshared float GroupVertsX/Y/Z[VERTEX_CACHE_SIZE]
                // 固定变量名：three 缺省用 `<scope>Array_<节点 id>`，全局递增的 id 会进 WGSL 文本
                const groupVerts = workgroupArray("vec4", VERTEX_CACHE_SIZE).setName(
                    "naniteGroupVerts"
                );
                // UNROLL for( uint i = 0; i < VERTEX_CACHE_SIZE; i += THREADGROUP_SIZE )
                Loop(
                    {
                        name: "i",
                        start: uint(0),
                        end: VERTEX_CACHE_SIZE / threadGroupSize,
                        type: "uint"
                    },
                    ({ i }) => {
                        const vertIndex = localId.x.add(i.mul(uint(threadGroupSize))).toVar();
                        // BRANCH if (VertIndex >= Cluster.NumVerts) break;
                        // SetGroupVert( VertIndex, CalculateSubpixelCoordinates( VIEWPORT_SCALE, VIEWPORT_BIAS, PointClip ).xyz );
                        If(vertIndex.lessThan(numVerts), () => {
                            groupVerts.element(vertIndex).assign(subpixelAt(vertIndex));
                        });
                    }
                );
                // GroupMemoryBarrierWithGroupSync();
                workgroupBarrier();
                // UNROLL for( uint j = 0; j < NANITE_MAX_CLUSTER_TRIANGLES; j += THREADGROUP_SIZE )
                // （TSL 的 Loop(count, fn) 只按【下标】给循环变量命名 i/j/k——与解构名无关，这里显式命名）
                Loop(
                    {
                        name: "j",
                        start: uint(0),
                        end: MAX_CLUSTER_TRIANGLES / threadGroupSize,
                        type: "uint"
                    },
                    ({ j }) => {
                        // ThreadIndex = GroupThreadIndex + j; TriIndex = ThreadIndex + TriRange.Start;
                        const threadIndex = localId.x.add(j.mul(uint(threadGroupSize))).toVar();
                        const triIndex = rangeStart.add(threadIndex).toVar();
                        // BRANCH if (ThreadIndex >= TriRange.Num) break;（越界 lane 的索引取 0）
                        const active = threadIndex.lessThan(rangeNum).toVar();
                        const raw = this.decodeTriangleSlots(triStart, triIndex);
                        const s: [Node, Node, Node] = [0, 0, 0].map(() => uint(0).toVar()) as [
                            Node,
                            Node,
                            Node
                        ];
                        for (let k = 0; k < 3; k++) {
                            If(active, () => {
                                s[k].assign(raw[k]);
                            });
                        }
                        // Verts[k] = float4( GetGroupVert( VertIndexes[k] ), 1 ); … SetupTriangle …
                        // RasterizeTri_Adaptive（bScanline 的一致控制流求值在 emitRasterTriangle 里）
                        this.emitRasterTriangle(
                            pass,
                            diag,
                            [
                                groupVerts.element(s[0]),
                                groupVerts.element(s[1]),
                                groupVerts.element(s[2])
                            ],
                            null,
                            triIndex,
                            visibleIndex,
                            backFaceCull,
                            false,
                            active,
                            resolveTag
                        );
                    }
                );
            } else {
                // ---- (A) 像素可编程：32 宽滚动 wave 缓存（NaniteRasterizer.usf:600-749）----
                // WGSL 全局指令 diagnostic( off, subgroup_uniformity )（见 SubgroupUniformityDiagnostic）
                nodeObject(new SubgroupUniformityDiagnostic()).toStack();
                // uint NumCachedVerts = 0; FNaniteTransformedVert CachedTransformedVerts[2];
                const cache = createRollingVertexCache();
                // for( uint FirstTriIndex = 0; FirstTriIndex < TriRange.Num; FirstTriIndex += 32 )
                Loop(
                    { name: "first", start: uint(0), end: rangeNum, type: "uint", update: "+= 32" },
                    ({ first }) => {
                        // LocalTriIndex = FirstTriIndex + GroupThreadIndex; TriIndex = TriRange.Start + LocalTriIndex;
                        // bTriValid = LocalTriIndex < TriRange.Num;
                        const localTriIndex = first.add(localId.x).toVar();
                        const triValid = localTriIndex.lessThan(rangeNum);
                        const triIndex = rangeStart.add(localTriIndex).toVar();
                        // uint3 VertIndexes = 0; if( bTriValid ) VertIndexes = DecodeTriangleIndices( Cluster, TriIndex );
                        const s: [Node, Node, Node] = [0, 0, 0].map(() => uint(0).toVar()) as [
                            Node,
                            Node,
                            Node
                        ];
                        for (let k = 0; k < 3; k++) {
                            If(triValid, () => {
                                s[k].assign(slotOf(triIndex, k));
                            });
                        }
                        // TriangleVerts[k] = WaveReadLaneAt( CachedTransformedVerts[...], Index & 31 )（:626-651）
                        // while( WaveActiveAnyTrue( MaxVertIndex >= NumCachedVerts ) ) 整批补顶点（:655-708）
                        const pulled = pullRollingVertex(cache, s, numVerts, subpixelAt, uvAt);
                        // float4 Verts[3]; Verts[k] = TriangleVerts[k].PointSubpixelClip;
                        // if( Tri.bIsValid && bTriValid ) RasterizeTri_Adaptive( Tri, NaniteWritePixel );
                        If(triValid, () => {
                            this.emitRasterTriangle(
                                pass,
                                diag,
                                pulled.subpixel,
                                pulled.uv,
                                triIndex,
                                visibleIndex,
                                backFaceCull,
                                true,
                                triValid,
                                resolveTag
                            );
                        });
                    }
                );
            }
        })().computeKernel([threadGroupSize, 1, 1]);
    }

    // ---------------- resolve ----------------

    /**
     * 像素下标（depthNode / colorNode 共用表达式）。片元坐标是场景 pass 渲染目标的
     * 像素（three `screenCoordinate`）= Nanite 视图的像素；行跨距取可见性缓冲的宽度
     * （视图是缓冲的子矩形），与光栅内核的写入下标同一式。
     */
    private pixelIndex(): Node {
        const x = int(floor(screenCoordinate.x));
        const y = int(floor(screenCoordinate.y));
        return uint(y).mul(uint(this.m_vis.width)).add(uint(x));
    }

    /**
     * 逐像素 resolve 材质标签编码：((pipelineId + 1) << 12) | (材质号 + 1)（0 保留给"未覆盖"）。
     * 光栅载荷遍写（buildRasterKernel 的 resolveTagOf(group)）与 resolve 材质期望值
     * （resolveTagOf(m)）共用同一式；pipelineId ≤ 63、材质号 < 4095，不越 32 位。
     */
    private resolveTagOf(materialIndex: number): number {
        return (((this.pipelineId + 1) << 12) | (materialIndex + 1)) >>> 0;
    }

    private buildResolveMeshes(): void {
        if (this.m_resolveMeshes.length > 0) return;
        const M = this.m_pipeline.materialCountValue;
        const positions = this.m_vertex.positions;
        const normals = this.m_vertex.normals;
        const uvs = this.m_vertex.uvs;
        const vis = this.m_vis;
        const visDepth = vis.fused ? vis.packedPlain : vis.depthRead;
        const visPayload = vis.fused ? vis.packedPlain : vis.payloadRead;
        const tagRead = vis.tagRead;
        // 原始像素下标（不带 parity 半区）：材质标签为单缓冲，按它索引
        const rawPixel = this.pixelIndex().toVar();
        // cur 半区基址节点（引用共享 parity uniform，运行时取值）
        const visCurBase = vis.parity.mul(uint(vis.pixelCount));
        // fused：每像素对占 2 槽（payload 在 2i、depth 在 2i+1），resolve 索引 ×2
        const resolveIdxBase = vis.fused
            ? rawPixel.add(visCurBase).mul(uint(2))
            : rawPixel.add(visCurBase);
        const uViewport = this.m_uViewport;
        // 逐实例矩阵块（与光栅内核同一份 storage）：前 16 = MVP，后 16 = 模型
        const instanceStride = uint(NaniteSoftwareRaster.INSTANCE_MATRIX_STRIDE);
        const geometry = new BufferGeometry();
        geometry.setAttribute(
            "position",
            new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3)
        );
        // 哑 uv/normal 属性：three 的材质节点（MaterialNode 槽位、法线链）直接引用几何
        // uv()/normal attribute（警告 "Vertex attribute uv not found" 实锤）——哑属性只
        // 为让这些 attribute 节点可解析。r187 不消费 material.uvNode，所以凡是采样的
        // 槽位（基础色/金属度/粗糙度/AO/自发光/法线贴图）都必须由下面的显式节点接管，
        // 否则读到的是这里的常量 (0,0)
        geometry.setAttribute("uv", new Float32BufferAttribute([0, 0, 0, 0, 0, 0], 2));
        geometry.setAttribute("normal", new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
        for (let m = 0; m < M; m++) {
            const definition = this.m_materials[m];
            // 解析 mip 的 texel 密度基准 = m_uTexelSize[m]（每帧随贴图加载刷新）
            // BLEND 不建 resolve 段：raster 已跳过其三角形，可见性缓冲不会有该段
            // 像素（透明由硬件回退段绘制，UE 语义）
            if (definition?.alphaMode === "BLEND") continue;
            // resolve 材质 = 工厂材质本体（FlywaveStandard = UE 双面植被着色移植）：
            // vis-buffer 只提供逐像素 position/uv/normal 获取节点，着色/alphaTest/
            // 雾全部走材质自身（与硬件路径同一套场景灯光与后处理）→ 软/硬观感
            // 天然一致。此前的手写简化 PBR（Lambert+GGX+手调环境光）为自创偏离，
            // 其全部标定（环境光系数/MASK 阈值/太阳接线）随之作废。
            const factorySource = this.m_factoryMaterials[m];
            if (!factorySource) continue;
            const material = factorySource.clone();
            material.name = `nanite-resolve-${m}`;
            // 面向跟随材质定义：双面材质的背面法线由下方 twoSidedSign 翻转；
            // 单面材质的背面已在光栅剔除，不会进入可见性缓冲
            material.side = definition.doubleSided ? DoubleSide : FrontSide;
            material.transparent = false;
            material.depthTest = true;
            material.depthWrite = true;
            // HLOD 跨淡：创建时继承当前因子（已建材质的更新走 setOpacity）
            this.m_resolveBaseOpacity.set(material, material.opacity);
            this.applyResolveOpacity(material);
            // 全屏三角形的顶点 = 像素射线上 NDC 深度 z0 处的视空间点（z0 见
            // m_uResolveDepth）：
            //  - 裁剪输出 (x, y, z0, 1) 仍铺满全屏；
            //  - three 由 positionNode 得到 v_positionView = 该视空间点。射线方向对
            //    屏幕坐标仿射 ⇒ varying 逐像素精确：视线方向（镜面/IBL/Fresnel）、
            //    速度、线性深度全部跟着正确；距离取 z0 平面（天空辐照度等随位置
            //    缓变的量按对象近似）。
            //    此前顶点是全屏三角形的假局部坐标：视线方向是假顶点插值（镜面
            //    方向错），positionView 落在远平面（环境光取到大气层外）。
            const ndc = vec3(positionGeometry.xy, this.m_uResolveDepth);
            const viewPoint = cameraProjectionMatrixInverse.mul(vec4(ndc, 1.0));
            const viewPosition = viewPoint.xyz.div(viewPoint.w);
            // 空材质 GPU 早退：该材质在主遍/后遍分箱里的 SWCount 全 0 时，放大——把全屏三角形
            // 塌缩成零面积退化三角形（三个顶点同一裁剪坐标），光栅阶段直接丢弃，不产生任何
            // fragment。分箱计数在本帧 binning 时已写进 binMeta（GPU 常驻），所以无 CPU 回读
            // 延迟——相机运动、CPU 掩码失效的帧也照样跳过空材质的全屏片元开销。
            if (this.m_pipeline.viewCount === 1) {
                const mainSw = this.m_pipeline.binMetaNode.element(uint(m * BIN_META_STRIDE + 1));
                const postSw = this.m_pipeline.binMetaPostNode.element(
                    uint(m * BIN_META_STRIDE + 1)
                );
                const materialActive = mainSw.add(postSw).greaterThan(uint(0));
                material.vertexNode = select(
                    materialActive,
                    vec4(ndc, 1.0),
                    vec4(0.0, 0.0, 0.0, 1.0)
                );
            } else {
                material.vertexNode = vec4(ndc, 1.0);
            }
            material.positionNode = this.m_uInvModel.mul(
                cameraWorldMatrix.mul(vec4(viewPosition, 1.0))
            ).xyz;
            // 材质标签（非融合路径）：片元入口首句丢弃 —— 非本材质像素只做 1 次标签 load + 比较，
            // 不读深度/载荷、不跑可见簇解码（旧版每个材质全屏 pass 的每个像素都要重跑查表链）
            const tagExpected = uint(this.resolveTagOf(m));
            const tagVar = tagRead !== null ? tagRead.element(rawPixel).toVar() : null;
            // 深度直出可见性缓冲的 NDC z：reversed 深度缓冲（reversedDepthBuffer）
            // 下硬件比较 GreaterEqual（大=近），与割投影同一 convention，直出即可。
            // depthNode 是 WGSL 片元函数的第一个输出，丢弃检查放在它里面最先执行。
            material.depthNode =
                tagVar !== null
                    ? Fn(() => {
                          Discard(tagVar.notEqual(tagExpected));
                          return uintBitsToFloat(
                              visDepth.element(resolveIdxBase.add(vis.fused ? uint(1) : uint(0)))
                          );
                      })()
                    : uintBitsToFloat(
                          visDepth.element(resolveIdxBase.add(vis.fused ? uint(1) : uint(0)))
                      );

            // vis-buffer 逐像素属性获取链（每 mesh 只建一次，全部中间量 toVar
            // 共享）：payload → 段校验（Discard）→ 打包索引剥实例位 → 顶点池 →
            // MVP → 屏幕 → 透视校正重心。uv/normal/color/alphaTest 四个槽位引用
            // 同一批 var 节点（builder 按节点实例去重）——每像素一次载荷校验、
            // 一次顶点池/矩阵拉取、一次重心。此前 fetchPart 每个槽位重跑整链
            // （4 次展开 × 每链 ~50 次 storage 随机读）＝软光栅 resolve 的主要
            // GPU 成本（实测 ~35ms/全屏 mesh，6 mesh ≈ 300ms/帧）。
            // UE UnpackVisPixelX（NaniteDataDecode.ush:895-899）：(像素值 >> 8) − 1 = 可见簇
            // 下标，低 8 位 = 簇内三角形号；高 6 位是本光栅器的 pipelineId。
            const payloadVar = visPayload.element(resolveIdxBase).toVar();
            const idVar = payloadVar.shiftRight(uint(26)).toVar();
            const packedVar = payloadVar.bitAnd(uint(0x3ffffff)).toVar();
            const visibleVar = packedVar.shiftRight(uint(8)).sub(uint(1)).toVar();
            const triVar = packedVar.bitAnd(uint(0xff)).toVar();
            // 可见簇记录 → 实例、簇 → srcIndex 取三顶点（与光栅内核同一套解码 decodeTriangle；
            // 硬件批处理材质的 vertex_index 是同一种打包值）。材质 m 的 resolve 网格只会读到
            // 材质 m 的光栅组写下的像素（内核按组派发），不需要再逐像素比对材质。
            const record = this.readVisibleCluster(visibleVar);
            const decoded = this.decodeTriangle(record, triVar);
            // 只画本材质的像素：非融合路径由片元入口的材质标签判定（tagVar 已在上方 depthNode
            // 处先行 Discard；这里复用同一 tagVar 再兜一道，不额外读存储），旧的每像素
            // 可见簇→三角形→材质 run 查表链只在融合路径保留（融合原子写无逐像素胜负点）。
            const discardCheck =
                tagVar !== null
                    ? () => Discard(tagVar.notEqual(tagExpected))
                    : (() => {
                          // 融合路径旧链：toVar 共享，固定展开的 run 查表只算一次
                          const matVar = this.triangleMaterial(record, triVar).toVar();
                          return () =>
                              Discard(
                                  payloadVar
                                      .equal(uint(0))
                                      .or(idVar.notEqual(this.m_uPipelineId))
                                      .or(matVar.notEqual(uint(m)))
                              );
                      })();
            // 打包索引必须先剥实例位（低 24 位 = arena 全局槽位）——直接
            // 用打包值读属性存储，inst≥1 的树全部越界（WebGPU OOB 返回 0）
            // → UV/法线垃圾 → 颜色噪点团（近景树叶平坦噪点的根因；光栅
            // 内核有 mask24 而此处漏了）
            const mask24 = uint(0xffffff);
            const v0Var = decoded.p0.bitAnd(mask24).toVar();
            const v1Var = decoded.p1.bitAnd(mask24).toVar();
            const v2Var = decoded.p2.bitAnd(mask24).toVar();
            const instVar = decoded.inst.toVar();
            const instanceBlock = instVar.mul(instanceStride).toVar();
            // 模型矩阵（块后半段）：只用于法线 局部 → RTE 世界
            const modelVar = mat4FromStorage(this.m_mvp, instanceBlock.add(uint(16))).toVar();
            // 顶点裁剪坐标 = MVP（块前半段，与光栅内核逐位同一份）× 局部位置
            const mvpVar = mat4FromStorage(this.m_mvp, instanceBlock).toVar();
            const local0 = vertexPosition(positions, v0Var).toVar();
            const local1 = vertexPosition(positions, v1Var).toVar();
            const local2 = vertexPosition(positions, v2Var).toVar();
            // WPO（UE MaterialShader.EvaluateWorldPositionOffset，按记录的 ENABLE_WPO 旗标逐簇开关）：
            // 三顶点世界位置 = LocalToTranslatedWorld × 局部位置，启用时再加材质图位移——裁剪坐标、
            // 阴影查找位置、切线架的视空间位置全部用位移后的位置，与光栅内核 / 硬件段同一式
            const wpoOn = this.m_wpo
                ? record.flags.bitAnd(uint(NANITE_CULLING_FLAG.ENABLE_WPO)).notEqual(uint(0))
                : null;
            const wind0 = vertexWind(this.m_vertex.wind, v0Var);
            const wind1 = vertexWind(this.m_vertex.wind, v1Var);
            const wind2 = vertexWind(this.m_vertex.wind, v2Var);
            const worldPosAt = (local: Node, windCh: { a: Node; b: Node } | null): Node => {
                const world = modelVar.mul(vec4(local, 1.0)).xyz;
                if (!this.m_wpo) {
                    return world;
                }
                const offset = this.m_wpo.definition.offset({
                    positionLocal: local,
                    positionWorld: world,
                    instanceTranslation: modelVar.mul(vec4(0.0, 0.0, 0.0, 1.0)).xyz,
                    instanceIndex: record.inst,
                    time: this.m_wpo.time,
                    windA: windCh?.a,
                    windB: windCh?.b,
                    instanceLinear: modelVar
                });
                return select(wpoOn, world.add(offset), world).toVar();
            };
            const worldPos0 = worldPosAt(local0, wind0);
            const worldPos1 = worldPosAt(local1, wind1);
            const worldPos2 = worldPosAt(local2, wind2);
            // 裁剪坐标：非 WPO 资产保持 MVP × 局部位置；WPO 资产 = TranslatedWorldToClip × 位移后位置
            const clipAt = (local: Node, world: Node): Node =>
                this.m_wpo
                    ? cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(world, 1.0))
                    : mvpVar.mul(vec4(local, 1.0));
            const c0Var = clipAt(local0, worldPos0).toVar();
            const c1Var = clipAt(local1, worldPos1).toVar();
            const c2Var = clipAt(local2, worldPos2).toVar();
            const s0Var = clipToScreen(c0Var, uViewport).toVar();
            const s1Var = clipToScreen(c1Var, uViewport).toVar();
            const s2Var = clipToScreen(c2Var, uViewport).toVar();
            const areaVar = edgeFunction(s0Var, s1Var, s2Var).toVar();
            const pPix = screenCoordinate.xy;
            // 边函数 e_c：边 (s_i → s_{i+1}) 的值 = 顶点 i+2 的屏幕重心系数 ×area
            const e0c = edgeFunction(s0Var, s1Var, pPix);
            const e1c = edgeFunction(s1Var, s2Var, pPix);
            const e2c = edgeFunction(s2Var, s0Var, pPix);
            // 【TSL select 是 (cond, ifTrue, ifFalse)——JS 语义序。】
            const safeAreaVar = select(areaVar.abs().lessThan(1e-6), float(1e-6), areaVar).toVar();
            // 透视校正权重（UE Barycentrics.ush：UVW = (C·RcpW) / dot(C·RcpW)，
            // 分量 i 用对边 (i+1, i+2) 的边函数）。不 clamp：光栅是中心采样，像素
            // 中心恒在胜出三角形内，三系数天然 ∈ [0,1]。
            const w0Var = e1c.div(safeAreaVar).div(c0Var.w.max(1e-6)).toVar();
            const w1Var = e2c.div(safeAreaVar).div(c1Var.w.max(1e-6)).toVar();
            const w2Var = e0c.div(safeAreaVar).div(c2Var.w.max(1e-6)).toVar();
            const invWVar = w0Var.add(w1Var).add(w2Var).max(1e-6).toVar();
            const uv0Var = vertexUv(uvs, v0Var).toVar();
            const uv1Var = vertexUv(uvs, v1Var).toVar();
            const uv2Var = vertexUv(uvs, v2Var).toVar();
            const uvFinalVar = w0Var
                .mul(uv0Var)
                .add(w1Var.mul(uv1Var))
                .add(w2Var.mul(uv2Var))
                .div(invWVar)
                .toVar();
            // 双面符号（UE NaniteVertexFactory.ush GetNaniteTwoSidedSign）：双面材质
            // 按三角形的屏幕朝向翻转法线——全屏三角形没有 gl_FrontFacing，这是
            // 它的等价物。正面 = NDC 逆时针 = 本文件 y 向下屏幕坐标的 area < 0，
            // 与光栅的背面剔除同一判据；单面材质的背面已被光栅剔除，不翻。
            const twoSidedSign = definition.doubleSided
                ? select(areaVar.lessThan(0.0), float(1.0), float(-1.0))
                : float(1.0);
            const normalLocalVar = normalize(
                w0Var
                    .mul(vertexNormal(normals, v0Var))
                    .add(w1Var.mul(vertexNormal(normals, v1Var)))
                    .add(w2Var.mul(vertexNormal(normals, v2Var)))
            )
                .mul(twoSidedSign)
                .toVar();
            const normalViewVar = normalize(
                cameraViewMatrix.mul(vec4(modelVar.mul(vec4(normalLocalVar, 0.0)).xyz, 0.0)).xyz
            ).toVar();
            // 解析导数：全屏三角形上硬件导数不可用——quad 内两像素常取 unrelated
            // 三角形，差分是垃圾值（fwidth/材质内部导数同理）。按 UE compute 材质
            // pass 的做法：透视校正重心系数沿 x/y 各前进 1 像素做有限差分
            // （shiftedBarycentricWeights），UV、位置、法线贴图切线架共用这一组平移权重。
            const shifted = shiftedBarycentricWeights(
                [s0Var, s1Var, s2Var],
                [e0c, e1c, e2c],
                float(1.0).div(safeAreaVar),
                [
                    float(1.0).div(c0Var.w.max(1e-6)),
                    float(1.0).div(c1Var.w.max(1e-6)),
                    float(1.0).div(c2Var.w.max(1e-6))
                ]
            );
            // 阴影查找用的【真实表面世界位置】：透视校正插值三顶点的世界坐标（与法线同一组
            // 平移权重）。positionNode 交给 three 的是像素射线上 NDC 深度 z0 处的点（视线方向
            // 正确、距离按 z0 平面近似）——拿它去查阴影图位置不对：软件路径因此既收不到真实
            // 阴影、也不出现斜面自遮挡，与硬件段（真实位置）的受影不一致（实机：同一张阴影图，
            // 变暗像素 7.7% vs 46%）。UE 的 compute 材质 pass 用 VisBuffer 重建的 PixelPosition。
            const worldPosPx = perspSample(shifted.c, worldPos0, worldPos1, worldPos2).toVar();
            material.receivedShadowPositionNode = worldPosPx;
            // 逐实例速度（UVP 对重建）：上一帧位置 = PrevUVP × 局部顶点、本帧位置 =
            // CurrUVP × 局部顶点（两支 unjittered；MVP 行带场景 pass 抖动，不能进速度）。
            // NDC 沿屏幕线性 ⇒ 原始屏幕重心系数插值精确（透视校正权重是世界点专用，
            // 对 NDC 再做一次 = 二次除 w）。UE 同位：NaniteVertexDeformation.ush:348、
            // NaniteDepthExport.usf:185（SvPosition + depth 的 UVP 对重建）。
            //
            // 与 UE 的有意偏离（WPO）保持既有口径：NaniteExportGBuffer.usf:125 "Don't
            // output velocity here for WPO clusters, as their velocity must be calculated
            // in the base pass." ——UE 在 depth-export 给 WPO 簇写 0、由 base pass 的逐顶点
            // LocalToWorld/PrevLocalToWorld 覆盖；flywave 的 resolve 就是最终着色，没有
            // 后续 base pass，写 0 会让风摆像素在相机运动时完全不重投影（比现状更差）。
            // 这里用未位移局部顶点过 UVP 对 ⇒ 相机项保留、风摆位移本身不进速度。
            const rawBary = [
                e1c.div(safeAreaVar),
                e2c.div(safeAreaVar),
                e0c.div(safeAreaVar)
            ] as const;
            const velocityBuilder = (): any =>
                this.buildResolveVelocityNode(instanceBlock, local0, local1, local2, rawBary);
            this.m_resolveVelocityBuilders.set(material, velocityBuilder);
            if (this.m_velocityActive) {
                const velocity = velocityBuilder();
                if (velocity != null) {
                    (material as MrtMaterial).mrtNode = mrt({ velocity });
                }
            }

            // UV 导数（UV 单位）
            const ddxUv = perspSample(shifted.x, uv0Var, uv1Var, uv2Var).sub(uvFinalVar).toVar();
            const ddyUv = perspSample(shifted.y, uv0Var, uv1Var, uv2Var).sub(uvFinalVar).toVar();
            // 基础色贴图的导数（texel 单位）与解析 mip。
            // 【mip 必须钳到贴图 mip 链上限】：亚像素三角形密度可达数万 texel/px
            // → log2 超过贴图最大 mip 级 → textureSampleLevel 越界 = 未定义行为
            // （部分驱动返回 0 = 黑色透明 → 远景模型黑底白噪碎片，truck 实测）。
            // 上限 = log2(texSize)（2048² → 10）。
            const texSize = this.m_uTexelSize[m];
            const mipMax = log2(texSize);
            const ddxVar = ddxUv.mul(texSize).toVar();
            const ddyVar = ddyUv.mul(texSize).toVar();
            const mipVar = min(isotropicMipLevel(ddxVar, ddyVar), mipMax).toVar();
            // 其余贴图槽位的解析 mip：密度基准 = 该槽位贴图自己的尺寸（与基础色不同
            // 分辨率时 mip 级差 log2(S_slot/S_base)）
            const slotMip = (tex: Texture): Node => {
                const size = this.trackTexelSize(tex);
                return min(isotropicMipLevel(ddxUv.mul(size), ddyUv.mul(size)), log2(size)).toVar();
            };

            // normalNode：共享链的视空间法线（变换已并入链）；有法线贴图时接解析切线架
            let normalNode: Node = normalViewVar;
            const normalMap = material.normalMap as Texture | null | undefined;
            if (normalMap?.isTexture === true && uvs !== null) {
                // 视空间位置沿屏幕 x/y 的解析导数 = 三顶点视空间位置的透视校正前向差分
                const viewModel = cameraViewMatrix.mul(modelVar);
                const pv0 = viewModel.mul(vec4(worldPos0, 1.0)).xyz;
                const pv1 = viewModel.mul(vec4(worldPos1, 1.0)).xyz;
                const pv2 = viewModel.mul(vec4(worldPos2, 1.0)).xyz;
                const pvCenter = perspSample(shifted.c, pv0, pv1, pv2).toVar();
                normalNode = tangentSpaceNormalMap({
                    normal: normalViewVar,
                    q0: perspSample(shifted.x, pv0, pv1, pv2).sub(pvCenter).toVar(),
                    q1: perspSample(shifted.y, pv0, pv1, pv2).sub(pvCenter).toVar(),
                    st0: ddxUv,
                    st1: ddyUv,
                    sample: texture(normalMap as never, uvFinalVar).level(
                        slotMip(normalMap) as never
                    ),
                    format: normalMap.format,
                    scale: materialReference("normalScale", "vec2"),
                    // 全屏三角形没有 gl_FrontFacing：twoSidedSign 是 negateOnBackSide 的等价物
                    flip: node => node.mul(twoSidedSign)
                });
            }
            material.normalNode = normalNode;

            // 金属度/粗糙度/AO/自发光：显式 UV + 解析 mip。three 的槽位节点读几何 uv()
            // 属性（不消费 material.uvNode——r187 已无该机制），全屏三角形的 uv 恒 (0,0)
            // → 不接管则全部退化成 (0,0) 单纹素常数（见 NaniteMaterialSlots）
            wireStandardTextureSlots(material as never, tex =>
                texture(tex as never, uvFinalVar).level(slotMip(tex) as never)
            );

            // 【resolve 逐纹素 alpha 裁切——与光栅同条件】（中心采样：像素中心
            // 恒在三角形内，透视校正 UV 单样本 = 硬件语义）
            const fly = material as unknown as {
                alphaTestNode?: unknown;
                alphaTest: number;
            };
            fly.alphaTestNode = null;
            fly.alphaTest = 0;
            if (definition.map && uvs !== null && definition.alphaMode === "MASK") {
                // UE 固定 OpacityMaskClipValue（mip 覆盖率由贴图 mip 链保持，不做 shader 阈值衰减）；
                // 阈值是材质参数，走 uniform——不进着色器文本
                const cutThr = uniform(definition.alphaCutoff ?? 0.5);
                // alpha 判定的采样 mip 比颜色深 {@link MASK_ALPHA_MIP_BIAS} 级（钳到链顶）：
                // 硬件隐式导数在亚像素三角形上饱和到顶层 mip（覆盖率缩放后的顶层纹素
                // alpha ≥ 阈值 → 叶卡实心）。解析逐像素 mip 在中层（4–8）会采到"刚好过阈值"
                // 的半混纹素——其 RGB 是叶绿+抗锯齿青边的混合 → 远景树冠灰绿发白（网眼观感，
                // 同机位实测洗白像素 33%；纯 GLB 路径参照 5%）。深层纹素 = 覆盖率缩放后的
                // 实心叶纹素，alpha 判定与硬件一致，颜色仍按像素 mip 取（近景细节不变）。
                const aMip = min(mipVar.add(MASK_ALPHA_MIP_BIAS), mipMax).toVar();
                material.alphaTestNode = Fn(() => {
                    const aFinal = texture(definition.map as never, uvFinalVar).level(
                        aMip as never
                    ).a;
                    // 硬件语义：a <= 阈值丢弃（严格大于才通过）
                    return select(aFinal.lessThanEqual(cutThr), float(1), float(0));
                })();
            }

            // map 采样改解析 mip 显式 level（storage 拉取链的隐式导数是垃圾）。
            // colorNode 是每片元必然求值的槽位：payload 校验（Discard）
            // + 显式 level 采样都放这里。
            // 颜色 = 材质基础色因子 × 贴图（glTF baseColor = baseColorFactor ×
            // baseColorTexture；线性空间）。因子必须用 materialReference("color")
            // 取纯色——TSL 的 materialColor 是 MaterialNode(COLOR)，材质挂着 map
            // 时展开成 color × map(默认 uv 属性)：全屏三角形的默认 uv 是哑属性
            // (0,0)，等于把颜色再乘一遍 (0,0) 角纹素（贴图角为黑的材质整段发黑）。
            // 无贴图材质此前恒返回 0.8 灰——baseColorFactor 被整个丢弃
            // （卡车的近黑橡胶/饰条段、树的树皮色因子全部画错）。
            const baseColor = materialReference("color", "color");
            if (definition.map) {
                material.colorNode = Fn(() => {
                    discardCheck();
                    return texture(definition.map as never, uvFinalVar)
                        .level(mipVar as never)
                        .mul(baseColor);
                })();
            } else {
                material.colorNode = Fn(() => {
                    discardCheck();
                    return baseColor;
                })();
            }

            // 【resolve 颜色探针】（?viz=，诊断专用）：只替换 colorNode，拉取链/
            // alphaTest/深度路径全部不动——逐通道定位是纹理采样、UV、mip 还是
            // 光照法线的锅。
            // 所有探针都必须保留 discardCheck：可见性缓冲是全材质共用的，丢掉它
            // 会让每个全屏网格都写别的材质的像素（后画的覆盖先画的），探针结果
            // 完全失真（2026-12-10 Linden 白叶排查踩坑）。
            const viz = getResolveViz();
            const vizNode = (node: Node): Node =>
                Fn(() => {
                    discardCheck();
                    return node;
                })();
            if (viz === "flat") {
                const c = [
                    [1.0, 0.15, 0.1],
                    [0.15, 1.0, 0.1],
                    [0.15, 0.15, 1.0]
                ][m % 3];
                material.colorNode = vizNode(vec3(float(c[0]), float(c[1]), float(c[2])));
            } else if (viz === "uv") {
                material.colorNode = vizNode(vec4(uvFinalVar.mul(8.0).fract(), 0.0, 1.0));
            } else if (viz === "mip") {
                // mip 0 → 1/7（暗灰），mip 6 → 1（白）
                material.colorNode = vizNode(vec3(mipVar.add(1.0).div(7.0)));
            } else if (viz === "tex" && definition.map) {
                material.colorNode = vizNode(
                    texture(definition.map as never, uvFinalVar).level(0.0)
                );
            } else if (viz === "norm") {
                material.colorNode = vizNode(normalViewVar.mul(0.5).add(0.5));
            }

            const mesh = new Mesh(geometry, material);
            mesh.name = `nanite-resolve-${m}`;
            mesh.frustumCulled = false;
            // resolve 出的就是场景表面，与硬件绘制段一样接收阴影：three 的阴影查找按
            // object.receiveShadow 门控（AnalyticLightNode.setup），不置位则软光栅像素永远不接收
            // 阴影（实机：软件模式的阴影量只有硬件模式的 1/4，阴影图本身两者一致）
            mesh.receiveShadow = true;
            // opaque 队列末尾绘制：resolve 的 depthTest 要对的是硬件场景先写好的
            // 深度（地形/地物遮挡），先画既测不到场景深度，先写出去的深度与硬件
            // 管线的 convention 也没有一致性保证（实机：先画时地形整片盖过 resolve）
            mesh.renderOrder = 1000;
            mesh.visible = false;
            // 场景 pass 开始时派发本帧光栅内核（先到的 resolve 网格触发，每帧一次；
            // 硬件路由段也挂同一触发作兜底）——此时相机的投影矩阵已含 TAA 抖动，
            // 见 onScenePass
            mesh.onBeforeRender = (r, _s, cam) => this.onScenePass(r, cam);
            this.m_resolveMeshes.push(mesh);
            this.m_resolveMaterialIndex.push(m);
        }
    }
}
