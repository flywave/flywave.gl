/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck — TSL-typed node graph (same convention as ViewRenderManager)

import { Matrix4, Sphere, Vector2, Vector3 } from "three/webgpu";
import type { BufferAttribute, Camera, ComputeNode, Node, Texture } from "three/webgpu";
import { IndirectStorageBufferAttribute, StorageBufferAttribute } from "three/webgpu";
import {
    Fn,
    If,
    Loop,
    atomicAdd,
    atomicLoad,
    atomicMax,
    atomicMin,
    atomicStore,
    bitcast,
    clamp,
    countLeadingZeros,
    dot,
    exp2,
    instanceIndex,
    int,
    ivec2,
    ivec4,
    length,
    mat4,
    max,
    min,
    float,
    select,
    sqrt,
    storage,
    textureLoad,
    uniform,
    uint,
    vec2,
    vec3,
    vec4
} from "three/tsl";
import { CULL_BOX_FLOATS, writeClusterCullBox, writeNodeCullBox } from "./NaniteCullBounds";
import { effectiveMinPixelsPerEdgeHW } from "./NaniteCullingRules";
import {
    HZB_BASE_TILE,
    hzbActiveEnd,
    hzbFloatCount,
    hzbLevelCount,
    hzbLevels,
    type HzbLevel
} from "./NaniteHzbLayout";
import {
    computeNanitePipelineTableLayout,
    createNanitePipelineRuntimeUniforms,
    type NanitePipelineRuntimeUniforms
} from "./NanitePipelineLayout";
import type { NaniteInstanceWpo } from "./NaniteWorldPositionOffset";
import type { NaniteResource } from "./NaniteResource";
import type { NaniteViewSize } from "./NaniteViewSize";
import {
    NANITE_CULLING_FLAG,
    VISIBLE_CLUSTER_COUNTER,
    VISIBLE_CLUSTER_DWORDS
} from "./NaniteVisibleCluster";
import { swDispatchChunks } from "./NaniteSwDispatchChunks";
import {
    buildQueueCullSteps,
    resolvePostBinningView,
    runNaniteComputeBatch,
    type NaniteComputeDispatch
} from "./NaniteComputeBatch";

/**
 * GPU 选割 + 视锥剔除 + 可见簇发射（Phase C）。
 *
 * 每帧三段 compute（各自独立 submit，段间才有屏障）：
 *   reset     —— 清零计数与簇状态表
 *   main      —— UE HierarchyTraversal（层1种子并行）：每实例 64 线程，线程 0 判根、
 *                其余各领一个根子簇并行下探，子树剪枝，命中叶簇 → 把该簇按材质段
 *                连续排好的索引原子追加进"压实索引缓冲"
 *   finalize  —— 每材质段写一条间接绘制命令（indexCount = 本帧压实计数）
 *
 * 割成员资格谓词：簇 c 在割里 ⟺ c 够细 ∧ c 的消费者组 g 的父簇太粗。
 * 遍历靠单调性剪枝：任一祖先若够细，其后代（含 g 的父簇）必然够细，于是 g
 * 根本不会被展开；反之 g 的父簇太粗时，每条链上的祖先都太粗，g 必然可达。
 * 判定谓词与旧逐簇平铺版逐项一致（构建期 verify：两个模型各 2520 机位 /
 * 60 万次簇判定与遍历式参考割零差异），遍历只改访问顺序 + 增加剪枝。
 *
 * 渲染侧每个材质段一个 Mesh：共享顶点属性与同一个压实索引缓冲（该缓冲同时是
 * storage 与 index，three 原生支持），`geometry.setIndirect()` 指向本材质段的
 * 命令。CPU 不参与每帧选割、不依赖回读、不重建索引。
 *
 * 索引布局：每个簇的三角形先按材质段重排成连续 run（加载期一次），run 表
 * (material, srcStart, indexCount)。压实时按 run 整段拷贝，同一材质段的 run 在
 * 压实缓冲里首尾相接，一条 drawIndexed 就能画完。
 *
 * 遮挡剔除（HZB，UE FBoxCull::FrustumHZB）：每个视图一座金字塔（每格存该覆盖区内**最远**表面的视轴距离，
 * UE BuildHZBFurthest；最细一级 = 半分辨率 2×2 像素，之上逐级 ×2 到顶）。判定按 UE 原式：包围盒的裁剪空间
 * 矩形 → GetScreenRect（像素中心矩形）→ MipLevelForRect → 4×4 足迹里最远的表面仍比盒最近点近才判被遮挡。
 * 主遍（CULLING_PASS_OCCLUSION_MAIN）用上一帧视图投影、读上一帧深度的金字塔；被遮挡的记入候选，
 * 后遍（CULLING_PASS_OCCLUSION_POST）用当前帧矩形对帧中金字塔重测（NaniteCullingCommon.ush:594-661）。
 * 主视图的深度来源由宿主提供（OcclusionSource），阴影视图是各图集自己的 Nanite 深度缓冲（PrevAtlasHZB）；
 * 没有来源时跳过遮挡剔除。
 * 必然擦到含天空的粗格子而永远判不了遮挡。深度来源由宿主提供（OcclusionSource），没有来源时跳过遮挡剔除。
 *
 * 缓冲布局：WebGPU 限制每个着色器阶段最多 8 个 storage buffer，所以只读数据打成
 * 两个大缓冲（float 一个、uint 一个；-1 用 0xffffffff 哨兵），main 内核共绑 7 个。
 *
 * 与 UE 对齐：UE 是持久线程的层级遍历（父节点被剔除即整棵子树不再访问）；这里
 * 同为层级遍历 + 子树剪枝，线程粒度做静态分食（每实例 64 线程各领一个根子簇；
 * WebGPU 无持久线程，一线程一实例的朴素版是串行延迟链，实测慢 5 倍）。跨线程
 * 经 DAG 共享生成组到达同一簇时用 atomicExchange 抢 visited 去重。页单调（子簇页
 * ≥ 父簇页，DAG 拓扑序构建保证）使"页未加载"也能整枝跳过。
 *
 * 剔除输出 = 可见簇记录（UE 数据流，2026-12-04 起）：
 *   UE NaniteClusterCulling.usf ProcessCluster(:722-965) → EmitVisibleCluster(:688-720)
 *   把通过剔除的簇以 FVisibleCluster（NaniteDataDecode.ush:44-56，非扩展 2 dword）
 *   写进 OutVisibleClustersSWHW：软件光栅的簇自底向上、硬件光栅的簇自顶向下共用
 *   同一缓冲，计数在 VisibleClustersArgsSWHW[0]（软件）/ [5]（硬件）。本仓对应
 *   `visibleClustersAttr`（每条 VISIBLE_CLUSTER_DWORDS 个 u32）与 counter 缓冲的
 *   [M+1]/[M+2] 两槽；打包位布局见 NaniteVisibleCluster.ts（与 UE PackVisibleCluster
 *   逐位一致，单测锁定）。
 *   逐簇的软件/硬件路由（UE SmallEnoughToDraw → NANITE_CULLING_FLAG_USE_HW）与按材质
 *   分箱（NaniteRasterBinning.usf）是后续步骤；在此之前记录全部落在软件段。
 *   下文描述的"压实索引流 + run 队列 + 间接命令"是过渡结构：硬件模式的批处理段和
 *   光栅阶段的逐三角形硬件路由仍在消费它，待硬件路径改为读可见簇列表后移除。
 */

/** 可驱动 compute 的最小渲染器接口（three WebGPURenderer 的子集） */
export interface ComputeRenderer {
    compute(node: ComputeNode): void;
    getArrayBufferAsync?(
        attribute: BufferAttribute,
        target?: unknown,
        offset?: number,
        count?: number
    ): Promise<ArrayBuffer>;
}

export function supportsCompute(renderer: unknown): renderer is ComputeRenderer {
    return (
        typeof renderer === "object" &&
        renderer !== null &&
        typeof (renderer as { compute?: unknown }).compute === "function"
    );
}

/**
 * 遮挡剔除的深度来源：上一帧场景深度纹理 + 实际渲染相机的投影矩阵。
 * 深度纹理行 0 = 屏幕顶部（NDC y=+1）；透视投影下 clip.w = 视轴距离，
 * 深度缓冲值 = −e[10] + e[14]/W（reversed 与否都成立），故 W = e[14]/(depth + e[10])。
 */
export interface OcclusionSource {
    depthTexture: Texture;
    /** 实际渲染相机的投影矩阵（不是"地理相机"的：引擎场景 pass 用的是 RTE 相机） */
    projection: Matrix4;
    /**
     * 正交投影（阴影视图的级联相机）：设备深度随视轴距离线性（clip.w = 1），
     * 视轴距离 W = (e[14] − depth) / e[10]；缺省按透视（W = e[14] / (depth + e[10])）。
     */
    ortho?: boolean;
}

/** 金字塔读取器：下标 → 该视图 HZB 缓冲里的 float（主视图 / 阴影视图各槽、帧中金字塔各一个） */
export type HzbReader = (index: Node) => Node;

/**
 * prepareInstances 的 occlusion 实参：遮挡来源 = 宿主事先为该视图激活的槽（阴影视图按级联选槽，UE 每个
 * 阴影视图各一座 PrevAtlasHZB），本方法不动共享状态。不能用 undefined 表达——缺省参数会把显式 undefined
 * 换成默认值 null（实机：阴影视图每帧被重置到槽 0，级联的金字塔永远建不起来）。
 */
export const OCCLUSION_FROM_ACTIVE_SLOT: unique symbol = Symbol(
    "nanite: occlusion source = host-activated view slot"
);

/**
 * prepareViews 的单视图输入（≙ UE FPackedView + 该视图的实例集）：
 * 多视图合批（UE FMultiViewDim）一次 prepare 提交全部阴影视图（级联），
 * 行 = (实例 × 视图)，记录与分箱携带 ViewId。
 */
export interface ICullViewInput {
    camera: Camera;
    /** 该视图的实例世界矩阵（RTE；行按此列表顺序，行上限 = maxInstances） */
    models: Matrix4[];
    instanceWpo: readonly (NaniteInstanceWpo | null)[];
    /** 该视图的 HZB 槽号（prevUvp 历史键；主视图 0，阴影 = 级联槽） */
    slot: number;
    /** 指纹附加项（主视图 = 遮挡深度纹理 id；阴影视图 = 槽号） */
    fingerprintTag: number;
    /** 该视图 HZB 槽的状态（共享资源 slotState(slot)；关闭遮挡时也照写，内核按共享开关门控） */
    hzbOffset: number;
    hzbDepthA: number;
    hzbDepthB: number;
    hzbOrtho: boolean;
}

/**
 * 帧中 HZB 的深度来源（UE 两遍遮挡：`BuildHZBFurthest(SceneDepth = BlackDummy, RasterizedDepth =
 * RasterContext.VisBuffer64 / DepthBuffer, "Nanite.PreviousOccluderHZB")`，NaniteCullRaster.cpp:7037-7068）：
 * 本帧主遍光栅写出的深度。与 OcclusionSource（上一帧的场景深度纹理）不同，它来自可见性缓冲 /
 * 深度专用缓冲的 storage 字。
 */
export interface PostHzbSource {
    /** 深度来源的身份（缓冲对象编号）：来源换对象即使尺寸相同也重建内核 */
    id: number;
    width: number;
    height: number;
    /** 行主序线性像素下标 → 设备深度字（reversed-Z，0 = 空 = 远平面） */
    depthWord: (pixel: Node) => Node;
    /** 裁剪空间深度约定 clip.z = A·w + B 的 (A, B) = (e[10], e[14])，e = 视图投影矩阵 */
    depthA: number;
    depthB: number;
    /** 正交投影（深度随视轴距离线性；阴影视图的级联相机） */
    ortho: boolean;
    /**
     * 场景深度输入（UE `BuildHZBFurthest(SceneDepth, RasterizedDepth)` 的前一项，非 DepthOnly 光栅
     * 分支才有，NaniteCullRaster.cpp:7040-7055）：本引擎主遍 fed 的同一张"上一帧场景深度纹理"。
     * 逐像素与光栅深度取较近者（= 任一方有近表面即算遮挡物），再按 furthest 金字塔取格内最远。
     * 缺省 = 只用光栅深度（UE DepthOnly 分支的 BlackDummy 行为）。
     *
     * 与 UE 的差异仅来自帧序：UE 的 SceneDepth 是本帧已画完的不透明几何，本引擎割在场景 pass 之前，
     * 只能拿到上一帧的深度。静态机位逐位一致；运动时上一帧的表面在屏幕上错位——但错位只会让格子更近
     * （抑制后遍"找回"），不会凭空多剔，所以不会比单遍遮挡更差。
     */
    sceneDepth?: {
        texture: Texture;
        /** 场景深度的视距换算系数（渲染相机投影 e[10] / e[14]） */
        depthA: number;
        depthB: number;
        ortho: boolean;
    };
}

/**
 * 帧中 HZB 的场景深度输入（UE `BuildHZBFurthest(SceneDepth, RasterizedDepth)` 的前一项）：
 * 纹理对象 + 视距系数 + 有效范围（像素；0 = 不参与 = 全部像素按视图外 = 远）。
 * 范围走 uniform（uPostSceneW/H），只有纹理对象进重建键。
 */
interface PostHzbScene {
    texture: Texture;
    depthA: number;
    depthB: number;
    ortho: boolean;
    width: number;
    height: number;
}

/**
 * HZB 最细一级的格子边长（像素）= UE 的 HZB mip 0 = 半分辨率："(x,y) in HZB mip 0 covers (2x+0, 2y+0),
 * (2x+1, 2y+0), (2x+0, 2y+1), (2x+1, 2y+1) in full resolution target"（NaniteHZBCull.ush:98-100，
 * GetScreenRect 的 `Rect.HZBTexels >> 1`）。之后每级 ×2，直到整幅视图归到 1×1。
 * 格子越粗，一格里越容易混进一个更远的像素（树冠缝隙里的地面 / 天空），furthest 金字塔就几乎判不了遮挡——
 * 实测 16px 格在正射林地上净剔除为 0。
 * 级链 / 格子 / base 的几何在纯模块 NaniteHzbLayout（单元测试按闭式锁定），这里只留剔除足迹与派发粒度。
 */
export { HZB_BASE_TILE } from "./NaniteHzbLayout";
/** HZB 足迹采样窗口的边长：GetScreenRect(…, DesiredFootprintPixels = 4)（NaniteCullingCommon.ush:596/:601/:638/:641） */
export const HZB_FOOTPRINT = 4;

/** 渲染器后端里"原地按区间上传 storage 属性"的那一面（显式 ranged 上传用）。 */
interface RangeUploadBackend {
    get?(attribute: StorageBufferAttribute): { buffer?: object } | undefined;
    updateAttribute?(attribute: StorageBufferAttribute): void;
}
/** 空像素（清屏值 0）的视轴距离：任何簇都在它前面 = 不遮挡 */
const HZB_EMPTY_FAR = 1e9;
/**
 * 建塔内核一个线程负责的最细一级方块边长（格子数；格子 = 2×2 像素）：一线程 side² × 4 次独立读 + 寄存器内
 * log2(side)+1 级归约。实测（2560×1440、12 级）：每级一次派发 / 一线程 4 次循环读 = 2.16 ms；8×8 方块
 * （256 次读、14,400 线程）寄存器压力大、线程太少 = 3.6 ms。
 */
const HZB_GROUP_SIDE = 4;

/** 像素尺寸取整（容量 / 活动尺寸的比较口径；视图与容量都是整数像素，非有限值退化为 1） */
function wholeExtent(value: number): number {
    return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 1;
}

/** 簇状态表取值（回读 / 验收用） */
export const CLUSTER_STATE = {
    /** 从未被访问 */
    outside: 0,
    /** 已访问过（遍历去重：DAG 里多个父簇共享同一生成组，不去重会指数重访） */
    visited: 1,
    /** 在割里（LOD 判定通过，尚未过剔除） */
    inCut: 2,
    /** 在割里且通过视锥剔除 */
    frustumVisible: 3,
    /** 真正发射（遮挡剔除也通过） */
    drawn: 4
} as const;

/** 回读得到的 GPU 侧状态（滞后若干帧，仅用于显示 / 验收） */
export interface GpuCutStats {
    /** LOD 割的簇数（剔除前）——应与 CPU 参考割逐簇一致 */
    cutClusters: number;
    /** 通过视锥剔除的簇数 */
    frustumClusters: number;
    /** 真正发射索引的簇数 */
    drawnClusters: number;
    /** 每材质段压实后的索引数 */
    indexCounts: number[];
    /** 压实索引总数 / 3 */
    triangles: number;
    /** 可见簇记录数（UE VisibleClustersArgsSWHW：软件段 / 硬件段） */
    visibleClusters: { software: number; hardware: number };
}

/** 回读得到的可见簇记录（验收 / 单元测试用；解码见 NaniteVisibleCluster.unpackVisibleClusterWords） */
export interface GpuVisibleClusterReadback {
    /** 软件段（缓冲自下标 0 向上写）：[2k, 2k+1] = 第 k 条 */
    software: Uint32Array;
    /**
     * 硬件段（缓冲自顶向下写）：按缓冲顺序给出 = 发射序的逆序（最后发射的在最前），
     * [2k, 2k+1] = 硬件计数从满到 0 方向的第 k 条
     */
    hardware: Uint32Array;
}

/** 单元测试用：一个光栅组（材质）的分箱结果 */
export interface GpuBinGroup {
    /** 该组在分箱缓冲里的起始下标（UE ClusterOffset） */
    offset: number;
    /** 软件段条目数（UE SWCount） */
    software: number;
    /** 硬件段条目数（UE HWCount） */
    hardware: number;
    /** 该组区间内的条目，按缓冲顺序：[VisibleClusterIndex, (RasterBin<<16)|(RangeStart<<8)|RangeNum] */
    entries: Array<[number, number]>;
}

/** 单元测试用：全部分箱结果（GpuCutPipeline.readbackBinsForTest） */
export interface GpuBinReadback {
    groups: GpuBinGroup[];
    /** 全部组用掉的条目数 */
    used: number;
}

/** 剔除所用的视图参数（UE FPackedView 的对应字段） */
export interface GpuCullViewParams {
    /** NaniteView.ViewForward（RTE 相机视前方向） */
    viewForward: readonly [number, number, number];
    /** NaniteView.NearPlane */
    near: number;
    /** 1 = 正交投影（GetProjectedEdgeScales 恒返回 1） */
    ortho: number;
    /** clip.z = A·w + B 的 (A, B) */
    clipZ: readonly [number, number];
    /** NaniteView.ViewRect 的尺寸 [宽, 高]（像素） */
    viewSize: readonly [number, number];
    /** r.Nanite.MinPixelsPerEdgeHW */
    hardwareEdgePx: number;
    /**
     * NaniteView.Flags & NANITE_VIEW_FLAG_NEAR_CLIP：false = 关闭近裁剪（深度钳制）。
     * UE 阴影视图：Initializer.Flags = ShouldClampToNearPlane() ? 0 : NEAR_CLIP
     * （ShadowDepthRendering.cpp:1561）——整场景平行光阴影（级联）钳制；关闭后包围盒走 BoxCullFrustumOrtho
     */
    nearClip: boolean;
}

/** 单元测试用：逐实例的剔除输入 */
export interface GpuCullInputs {
    count: number;
    /** ViewToPixels（像素/世界单位 @ 距离 1） */
    k: Float32Array;
    /** 目标屏幕误差（像素）= r.Nanite.MaxPixelsPerEdge */
    target: Float32Array;
    /** 实例缩放最大分量（NonUniformScale.w） */
    maxScale: Float32Array;
    /** 实例缩放最小分量（min3(NonUniformScale.xyz)） */
    minScale: Float32Array;
    /** 每行所属视图号（多视图合批：行 = 实例 × 视图；单视图恒 0） */
    viewId: Uint32Array;
    /** 每实例 LocalToTranslatedWorld（RTE 世界矩阵，列主序 16 个） */
    model: Float32Array;
    /** 每实例 LocalToWorld × ViewToClip 的 4 个列向量（列主序，16 个） */
    uvpRows: Float32Array;
    /** 每实例【上一帧视图】的 LocalToWorld × ViewToClip 的 4 个列向量（主遍遮挡判定的投影） */
    prevUvpRows: Float32Array;
    view: GpuCullViewParams;
}

/**
 * 本帧割内核实际消费的输入里，CPU 侧"与 GPU 割同构"的判定需要的那部分（零拷贝）。
 * 相机在原点（RTE），镜像割只需：视前方向/近面、每实例的 LODScale = k / target 与 UniformScale。
 */
export interface GpuCullInputView {
    count: number;
    view: GpuCullViewParams;
    /** 实例 i 的 NaniteView.LODScale = ViewToPixels / MaxPixelsPerEdge */
    kOverTarget: (instance: number) => number;
    /** 实例 i 的 UniformScale = min3(NonUniformScale.xyz) */
    minScale: (instance: number) => number;
    /** 实例 i 的 NonUniformScale.w（实例缩放最大分量：包围球半径的缩放） */
    maxScale: (instance: number) => number;
    /** 实例 i 的 LocalToTranslatedWorld（RTE 世界矩阵，列主序 16 个；零拷贝子视图） */
    model: (instance: number) => ArrayLike<number>;
}

/** 单元测试用的一次性回读（GpuCutPipeline.readbackForTest） */
export interface GpuCutReadback extends GpuVisibleClusterReadback {
    /** 本帧割集的活动实例数 */
    instances: number;
    clusterCount: number;
    materialCount: number;
    /** counter[M]：发射的割叶簇数（UE QueueState.TotalClusters） */
    drawnClusters: number;
    /** 软件 / 硬件段记录数（UE VisibleClustersArgsSWHW[0] / [5]） */
    softwareCount: number;
    hardwareCount: number;
    /** 每簇状态表（CLUSTER_STATE），下标 = inst × clusterCount + c */
    mask: Uint32Array;
}

/** GPU 侧需要的展开数据（CPU 加载期构建一次） */
export interface GpuCutData {
    clusterCount: number;
    materialCount: number;
    /** run 表：3R = (material, srcStart, indexCount) */
    runs: Uint32Array;
    runOffset: Uint32Array;
    runCount: Uint32Array;
    /** 簇内顶点槽位（0..NumVerts−1），按簇 × 材质段连续；三角形号 = 段内序号 + 段起点 */
    srcIndex: Uint32Array;
}

/** uint 缓冲里的"无"哨兵（int 的 -1） */
const NONE = 0xffffffff;

/** UE FNaniteRasterGroupMeta 的 u32 数：[ClusterOffset, SWCount, HWCount] */
export const BIN_META_STRIDE = 3;
/** UE RasterBinData 每条目的 u32 数：(VisibleClusterIndex, (RasterBin<<16)|(RangeStart<<8)|RangeNum) */
export const BIN_DATA_STRIDE = 2;
/** UE NANITE_RASTERIZER_ARG_COUNT（NaniteDefinitions.h:292） */
export const RASTERIZER_ARG_COUNT = 8;
/** UE RasterizerArgsSWHW 里硬件计数器的下标（GetHWClusterCounterIndex 非 mesh/primitive shader = 5） */
const ARGS_HW_COUNTER = 5;
/** UE HWRasterizeVS：每实例顶点数 = NANITE_MAX_CLUSTER_TRIANGLES × 3 */
export const HW_VERTS_PER_CLUSTER = 128 * 3;

/**
 * counter 缓冲里材质计数之后的槽位（相对 M 的偏移）。
 * [M+1]/[M+2] = UE VisibleClustersArgsSWHW[0]/[5]；[M+3] = UE OutRangeAllocator[0]
 * （RasterGroupReserve 为每个光栅组分配分箱数据缓冲里的连续区间，NaniteRasterBinning.usf:153-157）。
 */
const COUNTER_VISIBLE_SW = 1;
const COUNTER_VISIBLE_HW = 2;
const COUNTER_RANGE_ALLOCATOR = 3;
/**
 * [M+4] = 被遮挡候选数（UE OccludedNodes 的 NodeCount，NaniteClusterCulling.usf:590-591）：
 * 主遍（CULLING_PASS_OCCLUSION_MAIN）里被上一帧 HZB 判遮挡的节点，后遍只重测它们。
 */
const COUNTER_OCCLUDED = 4;
/** [M+5] = 后遍分箱的区间分配器（UE PostPassBinning 的 OutRangeAllocator，独立于主遍的那一套缓冲） */
const COUNTER_POST_RANGE_ALLOCATOR = 5;

/** 诊断开关（消元测试用；默认全开）：跳过 HZB 重建 / 跳过索引压实拷贝 */
let g_skipHzb = false;
/** 诊断：整体关闭遮挡判定（A/B 对拍的参照：?nooccl=1）——任何槽都不激活 */
let g_disableOcclusion = false;
/**
 * 诊断：同址槽（阴影视图）建塔时改写成常量——单元测试伪造阴影视图的 PrevAtlasHZB（prev = 主遍读的那座）
 * 与帧中金字塔（post）。null = 正常建塔。
 */
let g_forgeInPlace: { prev: number; post: number } | null = null;
/** 诊断：跳过"矩形不压像素中心即不可见"（A/B 对拍用：?nopc=1）。uniform：运行时可切换，不用重建内核 */
const g_uSkipPixelCenter = uniform(0);
/** 软光栅 resolve 颜色探针通道（?viz=）：flat=按材质段纯色 / uv=UV 网格 /
 * mip=解析 mip 灰度 / tex=无光照原始 albedo / norm=世界法线色。off=正常着色 */
let g_resolveViz: "off" | "flat" | "uv" | "mip" | "tex" | "norm" = "off";
export function getResolveViz(): string {
    return g_resolveViz;
}
export function setNaniteDebugFlags(flags: {
    skipHzb?: boolean;
    disableOcclusion?: boolean;
    skipPixelCenter?: boolean;
    /** 单元测试伪造同址槽的金字塔（阴影视图两遍遮挡的用例） */
    forgeInPlace?: { prev: number; post: number } | null;
    resolveViz?: "off" | "flat" | "uv" | "mip" | "tex" | "norm";
}): void {
    if (flags.skipHzb !== undefined) g_skipHzb = flags.skipHzb;
    if (flags.disableOcclusion !== undefined) g_disableOcclusion = flags.disableOcclusion;
    if (flags.skipPixelCenter !== undefined)
        g_uSkipPixelCenter.value = flags.skipPixelCenter ? 1 : 0;
    g_forgeInPlace = flags.forgeInPlace ?? null;
    if (flags.resolveViz !== undefined) g_resolveViz = flags.resolveViz;
}

/**
 * UE 硬件路由阈值：r.Nanite.MinPixelsPerEdgeHW 默认 32.0（NaniteCullRaster.cpp:140-145
 * "The triangle edge length in pixels at which Nanite starts using the hardware rasterizer"）。
 * LODScaleHW = ViewToPixels / 该值。
 */
export const NANITE_MIN_PIXELS_PER_EDGE_HW = 32;

/**
 * 实例表每个实例的 float 数（UE FInstanceSceneData 在本仓的等价物）：
 *   k(1)           ViewToPixels：距离 1 处每世界单位的像素数（不乘实例缩放——UE 公式用世界空间量）
 *   target(1)      r.Nanite.MaxPixelsPerEdge（目标屏幕误差像素）
 *   loadedPages(1) 流式页数（诊断/兼容）
 *   maxScale(1)    NonUniformScale.w = 实例缩放最大分量（Radius / EdgeLength 的缩放）
 *   minScale(1)    min3(NonUniformScale.xyz)（LOD 误差的缩放，UE UniformScale 取最小分量，保守）
 *   model(16)      LocalToTranslatedWorld（本仓 = RTE 世界矩阵，列主序）
 *   uvp(16)        LocalToWorld × ViewToClip 的 4 个列向量（列主序原样）：col r = (e[4r], e[4r+1],
 *                  e[4r+2], e[4r+3])，e 为 viewProj × model 的列主序元素；clip = col0·x + col1·y + col2·z + col3。
 *                  UE 是行向量约定，它的 LocalToWorld[0]（局部 X 轴的世界像）乘 WorldToClip 得到的 float4
 *                  正是这里的 col0 —— UE 说的『第 r 行』= three 的『第 r 列』
 */
export const INSTANCE_STRIDE = 62;
const INSTANCE_K = 0;
const INSTANCE_TARGET = 1;
const INSTANCE_LOADED_PAGES = 2;
const INSTANCE_MAXSCALE = 3;
const INSTANCE_MINSCALE = 4;
const INSTANCE_MODEL = 5;
export const INSTANCE_UVP = 21;
/**
 * WPO（NaniteWorldPositionOffset.ts）：局部空间逐轴外扩量 |MaxWPOExtent / 各轴缩放|、实例包围盒中心到
 * 剔除视图原点的距离²、距离关闭上限²（−1 = 图元不求值；+∞ = 不按距离关闭）。
 */
const INSTANCE_WPO_EXTENT = 37;
const INSTANCE_WPO_DISTANCE_SQ = 40;
const INSTANCE_WPO_LIMIT_SQ = 41;
/**
 * 上一帧视图的 LocalToClip（UE PrevLocalToTranslatedWorld × PrevTranslatedWorldToClip，4 个列向量）：主遍遮挡
 * 判定把包围盒投到上一帧的屏幕上（"HZB occlusion test against previous frame"，NaniteCullingCommon.ush:625-644）。
 * 割管线按槽记住每个实例上一次运行时的 uvp；没有历史的实例取本帧的。
 */
export const INSTANCE_PREV_UVP = 45;
/**
 * 行所属视图在 views 表（GetNaniteView）里的下标（float 存整数值）。UE 多视图剔除里 ViewId
 * 贯穿候选队列与可见簇记录（NaniteInstanceCulling.usf:322-327 视图循环、FVisibleCluster.ViewId）；
 * 主视图所有行指到 views 行 0，阴影多视图（合批）每行指到自己的级联。
 */
const INSTANCE_VIEWID = 61;

/**
 * views 表（管线内小 storage）：每视图一份剔除参数，≙ UE GetNaniteView(ViewId) 读的 FNaniteView
 * 剔除字段。此前这些值在割内核里是共享 uniform（每管线同一视图）；多视图合批时同一次派发里
 * 每行视图不同，参数必须逐行可读。
 */
const VIEW_STRIDE = 16;
const VIEW_CLIP_A = 0;
const VIEW_CLIP_B = 1;
const VIEW_NEAR = 2;
const VIEW_ORTHO = 3;
const VIEW_NEAR_CLIP = 4;
/** 视前方向（相机 -Z），3 连 float（VIEW_FWD..VIEW_FWD+2） */
const VIEW_FWD = 5;
/** 该视图 HZB 槽在合并金字塔缓冲里的起始 float 下标（主视图 = 激活槽；阴影视图 = 级联槽） */
const VIEW_HZB_OFFSET = 8;
/** 该视图 HZB 金字塔建成时的深度约定（clip.z = A·w + B；主遍上一帧遮挡判定用） */
const VIEW_HZB_DEPTH_A = 9;
const VIEW_HZB_DEPTH_B = 10;
/** 该视图 HZB 深度来源是否正交投影 */
const VIEW_HZB_ORTHO = 11;
/**
 * 每管线视图上限。本引擎的阴影视图 = CSM 级联（≤4）；UE 上限是
 * NANITE_MAX_VIEWS_PER_CULL_RASTERIZE_PASS = 1<<12（NaniteDefinitions.h:76），远超本仓场景。
 */
const MAX_CULL_VIEWS = 8;

/**
 * 层1种子并行遍历（UE HierarchyTraversal 的工作分食粒度）：每实例 SEED_CAP 个线程，
 * 线程 0 判根，根太粗时其余线程各领根的一个子簇并行下探自己的子树。一线程一实例的
 * 朴素遍历是串行延迟链（500 线程喂不满 GPU、每次访存延迟无法被隐藏），实测 5 倍慢。
 * 子簇数超线程数时线程 0 兜底串行整棵（罕见路径，不丢覆盖）。
 */
const SEED_CAP = 64;
/** 每线程子树遍历栈容量：深树 + 钻石形共享组的重复入栈会抬高前沿（实测 32 不够，
 *  丢最深层的叶簇）；64 后零丢失。满则停推（宁可少画一层不写穿邻段） */
const SUBSTACK = 128;

/** 把资源展开成 GPU 侧布局（CPU 拾取也用同一份索引来源） */
export function buildGpuCutData(resource: NaniteResource): GpuCutData {
    const clusterCount = resource.clusterCount;
    const materialCount = Math.max(1, resource.meta.materials.length);
    const runOffset = new Uint32Array(clusterCount);
    const runCount = new Uint32Array(clusterCount);
    const runs: number[] = [];
    const srcIndex: number[] = [];
    const byMaterial = new Map<number, number[]>();

    for (let c = 0; c < clusterCount; c++) {
        const r = resource.clusterRange(c);
        const slots = resource.clusterIndices(c);
        const mats = resource.clusterTriMaterials(c);
        byMaterial.clear();
        const triCount = r[3] / 3;
        for (let t = 0; t < triCount; t++) {
            const mat = mats[t];
            let list = byMaterial.get(mat);
            if (!list) {
                list = [];
                byMaterial.set(mat, list);
            }
            for (let k = 0; k < 3; k++) list.push(slots[t * 3 + k]);
        }
        runOffset[c] = runs.length / 3;
        // UE FCluster::BuildMaterialRanges（Cluster.cpp:2245-2340）在【构建期】排好簇的材质区间
        // （区间三角形数降序、材质号升序——最大区间在前），运行时按资产里的区间顺序消费
        // （GetCluster 的 MaterialRangeCount / MaterialStart，NaniteDataDecode.ush）。这里保持资产
        // 三角形顺序：Map 的插入序 = 各材质在簇内首次出现的顺序 = 构建链产出的区间顺序。
        // 此前按材质号升序重排是对 UE 顺序的偏离（最大区间被排到后面）。材质不连续的资产
        // （未经 BuildMaterialRanges 的旧构建）按首次出现归组，仍是连续区间。
        for (const [mat, list] of byMaterial) {
            runs.push(mat, srcIndex.length, list.length);
            for (const v of list) srcIndex.push(v);
        }
        runCount[c] = runs.length / 3 - runOffset[c];
    }

    return {
        clusterCount,
        materialCount,
        runs: new Uint32Array(runs),
        runOffset,
        runCount,
        srcIndex: new Uint32Array(srcIndex)
    };
}

type StorageNode = ReturnType<typeof storage>;

/** 金字塔单元的读写器：下标 → 该金字塔里一个 float 单元（下标 = 槽内下标，含开头的 (w, h, base) 表） */
type HzbCell = (index: Node) => Node;

/** 某一级格子的读取器：(x, y) = 该级格子坐标，任意值；越界返回 0 */
type HzbCellLoader = (x: Node, y: Node) => Node;

/** 共享资源里的一个视图槽：一座"主遍读的金字塔"+ 它的深度来源（UE 每个视图各一座：主视图 = View.HZB，阴影视图 = PrevAtlasHZBs[AtlasIndex]） */
interface HzbSlot {
    /** 来源键（'none' = 无来源） */
    key: string;
    /** 纹理来源（主视图：上一帧场景深度纹理，每帧由它重建金字塔） */
    source: (OcclusionSource & { ortho?: boolean }) | null;
    /** 光栅深度来源（阴影视图：UE PrevAtlasHZB = BuildHZBFurthest(RasterContext.DepthBuffer)） */
    raster: PostHzbSource | null;
    samples: number;
    /** 活动视图的像素尺寸：级表 (w, h, base) 与深度来源取样边界都按它算 */
    width: number;
    height: number;
    /**
     * 分配容量（UE FPackedViewParams::RasterContextSize）：该槽金字塔的存储按它分配、只增不减。
     * 视图（width/height）是容量的子矩形；缺省（未传 rasterContext）= 活动尺寸，与旧行为一致。
     */
    capWidth: number;
    capHeight: number;
    ortho: boolean;
    /**
     * 光栅来源的槽最近一次建成金字塔时的深度约定（e[10]、e[14]、是否正交）。主遍读的就是那一座
     * （上一帧终态），包围盒必须用建成时的视图投影（UE 主遍的 PrevViewToClip / PrevTranslatedWorldToClip）。
     * 缓冲重建后为 null = UE 的 PrevAtlasHZB == nullptr（首帧不做遮挡判定）。
     */
    built: { depthA: number; depthB: number; ortho: boolean } | null;
    /** 该槽金字塔在合并缓冲里的起始 float 下标 */
    offset: number;
    /** 纹理来源的建塔内核（最细一级 + 各级归约；每帧派发） */
    kernels: ComputeNode[];
    /** 光栅来源的建塔内核（同址：主遍光栅后一次 = PreviousOccluderHZB，后遍光栅后一次 = 下一帧的 PrevAtlasHZB） */
    postKernels: ComputeNode[];
}

function emptyHzbSlot(): HzbSlot {
    return {
        key: "none",
        source: null,
        raster: null,
        samples: 1,
        width: 1,
        height: 1,
        capWidth: 1,
        capHeight: 1,
        ortho: false,
        built: null,
        offset: 0,
        kernels: [],
        postKernels: []
    };
}

/**
 * 跨 asset 共享的视口级割资源（每渲染器一份）：HZB 金字塔（深度来源、各级归约
 * 内核、诊断计数）。它与"哪个 asset"无关，只与视图相关——逐 pipeline 自带时，
 * N 资产场景每帧重复 N×金字塔级数次全屏归约。
 *
 * 压实任务队列/拷贝内核不共享：拷贝内核要写各 pipeline 自己的 compact 缓冲，
 * 共享队列无法用单内核按 pipeline 分账（那需要全局 compact = 阶段二全局管线）。
 *
 * 没有 pipeline 注入时退化：每个 GpuCutPipeline 自建一份，行为与旧版逐
 * pipeline 资源完全一致。
 */
export class NaniteSharedCutResources {
    /**
     * 合并金字塔缓冲：[槽 (w,h,base)×级数 + 各级格子][下一槽 …]；激活槽由 uHzbOffset 选。各资产的割管线
     * 共用同一份共享资源，内核经 uniform 偏移读"当前激活槽"——切换视图只改 uniform，不重编内核。
     */
    hzb: StorageNode;
    /** 金字塔缓冲的原始属性（单元测试 / 诊断回读与改写用：每槽开头是 (w, h, base) 表，长度 = 级数 × 3） */
    hzbAttr: StorageBufferAttribute = new StorageBufferAttribute(new Float32Array(3), 1);
    /**
     * hzbAttr.array 的保留镜像：活动级表写在这里（再 addUpdateRange + needsUpdate），
     * 尺寸变化只上传 `3 × 活动级数` 个 float（≤ 144 B），不再重建缓冲。
     */
    private m_hzbData = new Float32Array(0);
    /** HZB 诊断计数（跨 pipeline 聚合；单资产时与旧逐 pipeline 口径一致） */
    readonly hzbDebugAttr = new StorageBufferAttribute(
        new Uint32Array([0, 0, 0, 0x7f7fffff, 0, 0, 0, 0]) as unknown as number,
        1
    );
    readonly hzbDebug: StorageNode;
    /** 激活槽的深度约定 = 主遍读的那座金字塔建成时的投影 e[10] / e[14]（主遍遮挡判定的上一帧视图） */
    readonly uDepthA = uniform(0);
    readonly uDepthB = uniform(1);
    readonly uOcclusion = uniform(0);
    /** 当前激活槽在 hzb 缓冲里的起始 float 下标（内核经 hzAccessor 读金字塔：槽切换不用重编内核） */
    readonly uHzbOffset = uniform(0, "uint");
    /** 激活槽的深度来源是否正交投影（设备深度 → 视轴距离的换算分支） */
    readonly uOrthoDepth = uniform(0);
    /**
     * 激活槽的活动视图级数（UE HZBSize 的级数类比）：建塔内核按容量派发，每级 body / 每格
     * store 以 `first < uHzbLevels` / `first + j < uHzbLevels` 门控，表由 writeLevelTable 写成
     * 活动尺寸。activateSlot 落值——dispatchHzb / dispatchPostHzb 之前必先激活所属槽。
     */
    readonly uHzbLevels = uniform(1, "uint");
    /** 激活槽活动视图的全分辨率像素尺寸（深度来源的取样边界；容量可以大于它） */
    readonly uHzbViewW = uniform(1, "uint");
    readonly uHzbViewH = uniform(1, "uint");

    /**
     * 帧中 HZB（两遍遮挡的后遍用，UE "Nanite.PreviousOccluderHZB"）：主遍光栅后由本帧深度起算的第二座
     * 金字塔。非同址模式（主视图）是独立缓冲，深度来源由宿主提供（setPostHzbSource）；同址模式
     * （阴影视图）落在激活槽自己的金字塔上（见 postInPlace）。
     */
    hzbPost: StorageNode;
    hzbPostKernels: ComputeNode[] = [];
    /** 帧中金字塔建成时的深度约定（本帧视图） */
    readonly uPostDepthA = uniform(0, "float");
    readonly uPostDepthB = uniform(1, "float");
    readonly uPostOrtho = uniform(0, "float");
    /**
     * 帧中 HZB 的场景深度输入（UE `BuildHZBFurthest(SceneDepth, RasterizedDepth)` 的 SceneDepth，
     * NaniteCullRaster.cpp:7040-7055）的视距换算系数。本引擎割在场景 pass 之前跑，唯一可得的
     * 场景深度是上一帧那张（与主遍 HZB 同源），系数取它的投影。
     */
    readonly uPostSceneA = uniform(0, "float");
    readonly uPostSceneB = uniform(1, "float");
    readonly uPostSceneOrtho = uniform(0, "float");
    /**
     * 场景深度输入的有效范围（像素；0 = 不参与）。UE 的 `BuildHZBFurthest(SceneDepth,
     * RasterizedDepth)` 两项都按同一个 ViewRect 建塔，范围外的像素没有场景深度 —— 它们按"远"
     * 处理（不并入光栅深度），与旧实现"尺寸不一致就整张丢弃"逐像素一致。范围是 uniform，
     * 所以 FSR 跨过 1.0 时不再重编帧中 HZB（旧键里带 sceneDepth 的 id/尺寸，跨界一次重建一次）。
     */
    readonly uPostSceneW = uniform(0, "uint");
    readonly uPostSceneH = uniform(0, "uint");
    private m_postHzbKey = "";
    private readonly m_postHzbRebuildListeners: Array<() => void> = [];

    /**
     * 多视图槽（UE 每个阴影视图各有一座 PrevAtlasHZB：RenderShadowDepthAtlasNanite 里每个图集
     * 的 HZBTexture = 该阴影图集上一帧 Nanite 深度的金字塔）。槽 0 = 主视图；每个级联一槽。
     */
    private m_slots: HzbSlot[] = [];
    private m_activeSlot = 0;
    /** HZB 缓冲随深度纹理重建时通知（各 pipeline 重建 main 内核以重绑共享缓冲） */
    private readonly m_hzbRebuildListeners: Array<() => void> = [];
    private m_lastOcclusion = false;
    private m_msaaWarned = false;

    /**
     * @param postInPlace 帧中金字塔与激活槽的主金字塔是否同址：
     *   false（主视图）——主遍读上一帧【场景深度纹理】的金字塔，后遍读本帧【光栅深度】的另一座：两个来源、
     *   两块缓冲（UE 主视图的 HZB = View.HZB 场景深度，PreviousOccluderHZB = 场景深度与光栅深度的 furthest）；
     *   true（阴影视图）——UE 阴影图集的 PreviousOccluderHZB 与 AtlasHZB 同出 RasterContext.DepthBuffer
     *   （ShadowDepthRendering.cpp:1640-1653、NaniteCullRaster.cpp:7043-7061）：主遍光栅后在槽的金字塔上
     *   原地建帧中 HZB，后遍光栅后原地重建，下一帧主遍读到的就是上一帧终态。
     */
    constructor(readonly postInPlace: boolean = false) {
        // main 内核绑定 HZB 缓冲，而 HZB 的尺寸随深度纹理而定：先建槽 0 的 1×1 占位，
        // 深度来源就绪/变化时重建（setOcclusionSource → rebuildAll）
        this.m_slots.push(emptyHzbSlot());
        this.rebuildAll();
        this.rebuildHzbPost(null, 1, 1, null);
        this.hzbDebug = storage(this.hzbDebugAttr, "uint", 8).toAtomic();
    }

    /** 当前激活槽的内核（只读；派发用 dispatchHzb） */
    get hzbKernels(): ComputeNode[] {
        return this.m_slots[this.m_activeSlot].kernels;
    }

    /** 当前激活的槽号（主视图恒 0；阴影视图 = 级联号 + 1） */
    get activeSlot(): number {
        return this.m_activeSlot;
    }

    /** 当前激活槽金字塔在合并缓冲里的起始 float 下标（单元测试按槽读回金字塔用） */
    get slotOffset(): number {
        return this.m_slots[this.m_activeSlot]?.offset ?? 0;
    }

    /**
     * 当前激活槽金字塔的级数（每槽开头级数 × 3 个 float 是 (w, h, base) 表；单元测试改写格子用）。
     * 存储按容量分配，所以表长 = 容量级数；活动视图的级数见 activeLevelCount（未传 rasterContext
     * 时两者相同 = 旧行为）。
     */
    get levelCount(): number {
        const slot = this.m_slots[this.m_activeSlot] ?? emptyHzbSlot();
        return hzbLevelCount(slot.capWidth, slot.capHeight);
    }

    /** 当前激活槽活动视图的级数（级表里真正有效的行数 = uHzbLevels） */
    get activeLevelCount(): number {
        const slot = this.m_slots[this.m_activeSlot] ?? emptyHzbSlot();
        return hzbLevelCount(slot.width, slot.height);
    }

    /** 当前激活槽活动布局结束位置（浮点下标；[容量表长, 此值) 是它用到的格子） */
    get activeFloatCount(): number {
        const slot = this.m_slots[this.m_activeSlot] ?? emptyHzbSlot();
        return hzbActiveEnd(hzbLevels(slot.width, slot.height));
    }

    /** 当前激活槽的分配容量（浮点数 = 级表 + 全部格子） */
    get capacityFloatCount(): number {
        const slot = this.m_slots[this.m_activeSlot] ?? emptyHzbSlot();
        return hzbFloatCount(slot.capWidth, slot.capHeight);
    }

    /** 当前激活槽的分配容量（像素；只增不减） */
    get capacityExtent(): { width: number; height: number } {
        const slot = this.m_slots[this.m_activeSlot] ?? emptyHzbSlot();
        return { width: slot.capWidth, height: slot.capHeight };
    }

    /**
     * 读取某个槽的当前系数与缓冲偏移（不改变激活槽）：阴影多视图合批的 views 表行来源——
     * 同一次合并剔除里每个级联读各自的槽，无法逐槽 activate。语义与 activateSlot 的系数
     * 分支一致（纹理槽取来源投影、光栅槽取建成时的 built；没有可用的金字塔 = 关闭遮挡）。
     */
    slotState(slot: number): {
        offset: number;
        depthA: number;
        depthB: number;
        ortho: boolean;
    } | null {
        const current = this.m_slots[slot] ?? emptyHzbSlot();
        const e = current.source?.projection.elements;
        const coefficients =
            current.source && current.kernels.length > 0
                ? { depthA: e?.[10] ?? 0, depthB: e?.[14] ?? 1, ortho: current.ortho }
                : current.built;
        if (g_disableOcclusion || !coefficients) {
            return null;
        }
        return {
            offset: current.offset,
            depthA: coefficients.depthA,
            depthB: coefficients.depthB,
            ortho: coefficients.ortho
        };
    }

    /** 读激活槽金字塔的访问器（主遍内核用；槽切换靠 uniform，不换节点） */
    hzAccessor(): HzbReader {
        return index => this.hzb.element(this.uHzbOffset.add(uint(index)));
    }

    /** 读帧中金字塔的访问器（后遍内核用） */
    hzPostAccessor(): HzbReader {
        return this.postInPlace ? this.hzAccessor() : index => this.hzbPost.element(uint(index));
    }

    private hzAt(index: Node): Node {
        return this.hzb.element(this.uHzbOffset.add(uint(index)));
    }

    /** HZB 重建后需要重建 main 内核的 pipeline 注册回调（重绑共享 HZB 缓冲） */
    onHzbRebuild(listener: () => void): void {
        this.m_hzbRebuildListeners.push(listener);
    }

    /** 帧中 HZB 重建后需要重建后遍内核的 pipeline 注册回调（重绑共享缓冲） */
    onPostHzbRebuild(listener: () => void): void {
        this.m_postHzbRebuildListeners.push(listener);
    }

    /** 最近一帧是否启用了遮挡剔除 */
    get occlusionActive(): boolean {
        return this.m_lastOcclusion;
    }

    /**
     * 设置 / 清除【主视图】（槽 0）遮挡剔除的深度来源并激活它：纹理、采样数或尺寸变化时重建金字塔与
     * 内核并广播 main 内核重建。返回是否启用遮挡剔除。
     * `rasterContext` = UE FPackedViewParams::RasterContextSize（省略 = 容量就是活动尺寸 = 旧行为）。
     */
    setOcclusionSource(
        renderer: ComputeRenderer,
        source: OcclusionSource | null,
        rasterContext?: Readonly<NaniteViewSize> | null
    ): boolean {
        this.setSlotSource(renderer, 0, source, rasterContext);
        return this.activateSlot(0);
    }

    /**
     * 登记 / 清除某个视图槽的【纹理】深度来源（UE 主视图 HZB = 上一帧场景深度的金字塔）：
     *   - 纹理对象 / 采样数变化：只重建该槽的建塔内核（合并缓冲与别槽的内核都不动）；
     *   - 活动尺寸在容量内变化（FSR 比例、窗口内缩放）：只把活动 (w, h, base) 表写进缓冲
     *     （≤ 144 B 上传），容量、缓冲对象、内核全部保留；
     *   - 容量或槽集合变化（窗口变大 / 首帧）：重建合并缓冲与全部槽的内核并广播。
     * 不改变激活槽——由 activateSlot 选槽。
     *
     * `rasterContext` = UE `FPackedViewParams::RasterContextSize`（NaniteShared.cpp:291-297）：视图是
     * 它里面的一个矩形，HZB 存储按它分配（只增不减），活动尺寸走 uniform / 级表。
     */
    setSlotSource(
        renderer: ComputeRenderer,
        slot: number,
        source: (OcclusionSource & { ortho?: boolean }) | null,
        rasterContext?: Readonly<NaniteViewSize> | null
    ): void {
        while (this.m_slots.length <= slot) {
            this.m_slots.push(emptyHzbSlot());
        }
        const current = this.m_slots[slot];
        const tex = source?.depthTexture ?? null;
        const image = tex?.image as { width?: number; height?: number } | undefined;
        const rawWidth = image?.width ?? 0;
        const rawHeight = image?.height ?? 0;
        if (!source || !tex || !(rawWidth > 0) || !(rawHeight > 0)) {
            if (current.key !== "none") {
                this.m_slots[slot] = emptyHzbSlot();
                this.rebuildAll();
            }
            return;
        }
        const width = wholeExtent(rawWidth);
        const height = wholeExtent(rawHeight);
        // 容量 = max(活动尺寸, raster 上下文提示)：视图是 raster 上下文的子矩形
        const capWidth = Math.max(width, rasterContext ? wholeExtent(rasterContext.width) : width);
        const capHeight = Math.max(
            height,
            rasterContext ? wholeExtent(rasterContext.height) : height
        );
        const backend = (
            renderer as unknown as {
                backend?: {
                    utils?: { getTextureSampleData?(t: Texture): { primarySamples: number } };
                };
            }
        ).backend;
        let samples = 1;
        try {
            samples =
                backend?.utils?.getTextureSampleData?.(tex)?.primarySamples ?? tex.samples ?? 1;
        } catch {
            samples = tex.samples ?? 1;
        }
        samples = Math.max(1, samples);
        if (samples > 1 && !this.m_msaaWarned) {
            // WebGPU 多采样深度附件不能采样：HZB 全 0（天空）→ 遮挡剔除静默失效
            this.m_msaaWarned = true;
            console.warn(
                "[nanite] 深度纹理为多采样（samples=%d），无法被 compute 采样，遮挡剔除禁用——把场景 AA 配成 taa/smaa 单采样 pass",
                samples
            );
        }
        // 键 = 来源对象身份 + 采样数。尺寸不进键：UE 的 HZB 布局只依赖 HZBSize 这个 uniform
        // （NaniteCullRaster.cpp:6788），而 FSR 每改一次比例就换一次场景 pass 尺寸——键里带尺寸
        // 就是每步一次缓冲重建 + 全管线内核重建。
        const key = `${samples}#${(tex as { id?: number }).id ?? ""}`;
        if (key === current.key) {
            // 同一张纹理：投影系数来源（相机每帧可变）与容量 / 活动尺寸
            current.source = source;
            if (capWidth > current.capWidth || capHeight > current.capHeight) {
                // 窗口变大：容量增长，布局与全部槽的内核都要重建（只增不减，缩小保留旧容量）
                current.capWidth = capWidth;
                current.capHeight = capHeight;
                current.width = width;
                current.height = height;
                this.rebuildAll();
                return;
            }
            if (width !== current.width || height !== current.height) {
                // 活动尺寸在容量内变化：级表是数据，内核按 uHzbLevels / 表读，缓冲不动
                current.width = width;
                current.height = height;
                current.built = null;
                this.writeLevelTable(renderer, current);
            }
            return;
        }
        // 来源对象 / 采样数变化：槽的容量只增不减（存储不进重建），只重建该槽的建塔内核
        const replacement: HzbSlot = {
            key,
            source,
            raster: null,
            samples,
            width,
            height,
            capWidth: Math.max(current.capWidth, capWidth),
            capHeight: Math.max(current.capHeight, capHeight),
            ortho: source.ortho === true,
            built: null,
            offset: current.offset,
            kernels: [],
            postKernels: []
        };
        const grewCapacity =
            replacement.capWidth > current.capWidth || replacement.capHeight > current.capHeight;
        this.m_slots[slot] = replacement;
        if (grewCapacity) {
            this.rebuildAll();
        } else {
            this.writeLevelTable(renderer, replacement);
            this.rebuildSlotKernels(slot);
        }
    }

    /**
     * 登记 / 清除某个视图槽的【光栅深度】来源（UE 阴影图集的 PrevAtlasHZB ← RasterContext.DepthBuffer）：
     * 来源对象或尺寸变化时重建该槽的金字塔内核与合并缓冲。不改变激活槽，也不立即建塔——
     * 派发见 dispatchPostHzb（帧中）/ dispatchHzb（终态）。
     */
    setRasterSource(slot: number, source: PostHzbSource | null): void {
        while (this.m_slots.length <= slot) {
            this.m_slots.push(emptyHzbSlot());
        }
        const current = this.m_slots[slot];
        const key = source ? `raster:${source.id}:${source.width}x${source.height}` : "none";
        if (key === current.key) {
            return;
        }
        this.m_slots[slot] = source
            ? {
                  key,
                  source: null,
                  raster: source,
                  samples: 1,
                  width: wholeExtent(source.width),
                  height: wholeExtent(source.height),
                  // 阴影视图的尺寸就是 raster 上下文（阴影图集没有动态分辨率）：容量 = 精确尺寸，
                  // 与旧的逐槽布局逐字节一致
                  capWidth: wholeExtent(source.width),
                  capHeight: wholeExtent(source.height),
                  ortho: source.ortho,
                  built: null,
                  offset: current.offset,
                  kernels: [],
                  postKernels: []
              }
            : emptyHzbSlot();
        this.rebuildAll();
    }

    /**
     * 激活一个槽：uniform 偏移、深度换算系数（= 主遍读的那座金字塔建成时的投影）、遮挡矩形换算用的
     * 深度纹理尺寸、遮挡开关全部切到该槽，随后的 dispatchHzb / 割 main 都作用于它。
     * 纹理槽的金字塔每帧由当前来源重建，系数取来源的投影；光栅槽读的是上一帧建好的金字塔，系数取建成时
     * 的（没有建过 = UE 的 PrevAtlasHZB == nullptr，关闭遮挡判定）。
     */
    activateSlot(slot: number): boolean {
        this.m_activeSlot = slot;
        const current = this.m_slots[slot] ?? emptyHzbSlot();
        const e = current.source?.projection.elements;
        const coefficients =
            current.source && current.kernels.length > 0
                ? { depthA: e?.[10] ?? 0, depthB: e?.[14] ?? 1, ortho: current.ortho }
                : current.built;
        if (g_disableOcclusion || !coefficients) {
            this.m_lastOcclusion = false;
            this.uOcclusion.value = 0;
            return false;
        }
        this.uHzbOffset.value = current.offset;
        // 建塔内核按容量派发，级表按活动尺寸写：级数 / 取样边界在这里切到该槽（UE HZBSize
        // 是逐帧 uniform，NaniteCullRaster.cpp:6788）
        this.uHzbLevels.value = hzbLevelCount(current.width, current.height);
        this.uHzbViewW.value = current.width;
        this.uHzbViewH.value = current.height;
        this.uDepthA.value = coefficients.depthA;
        this.uDepthB.value = coefficients.depthB;
        this.uOrthoDepth.value = coefficients.ortho ? 1 : 0;
        this.m_lastOcclusion = true;
        this.uOcclusion.value = 1;
        return true;
    }

    /**
     * 重建合并金字塔缓冲 + 全部槽的建塔内核并广播 main（同址模式连同后遍）内核重建。
     * 只在"槽集合 / 容量变化"时跑（窗口缩放），深度尺寸变化走 writeLevelTable。
     *
     * 缓冲按每槽**容量**分配（hzbFloatCount(cap)），活动视图只是它的子矩形；每槽开头
     * "容量级数 × 3"个 float 是容量布局的 (w, h, base) 表位，实际写入的是**活动**尺寸的行
     * （writeLevelTable），更粗的容量行保持 0、内核按 uHzbLevels 不碰。
     * 金字塔的 mip 链到顶（UE HZB：最细一级之上逐级 ×2 直到 1×1）——UE MipLevelForRect 对任意大小的
     * 矩形都能选到能用 4×4 足迹盖住的一级。
     */
    private rebuildAll(): void {
        this.rebuildBuffer();
        this.m_slots.forEach((slot, i) => {
            this.rebuildSlotKernels(i);
        });
        for (const listener of this.m_hzbRebuildListeners) {
            listener();
        }
        // 同址模式的后遍内核读的是同一块合并缓冲
        if (this.postInPlace) {
            for (const listener of this.m_postHzbRebuildListeners) {
                listener();
            }
        }
    }

    /**
     * 按各槽容量重建合并缓冲的布局与存储对象（新属性 + 新节点），并把每槽的活动级表写进去；
     * 不建内核、不广播。调用方负责随后的内核重建 / 广播（rebuildAll 或容量增长路径）。
     */
    private rebuildBuffer(): void {
        const starts: number[] = [];
        let total = 0;
        this.m_slots.forEach(slot => {
            starts.push(total);
            // 容量布局：级链 + 各级格子（hzbActiveEnd 与 hzbFloatCount 同值，取已有级链）
            total += hzbFloatCount(slot.capWidth, slot.capHeight);
        });
        const data = new Float32Array(total);
        this.m_slots.forEach((slot, i) => {
            slot.offset = starts[i];
            slot.built = null;
            this.writeLevelTableInto(data, slot);
        });
        this.m_hzbData = data;
        this.hzbAttr = new StorageBufferAttribute(data, 1);
        this.hzb = storage(this.hzbAttr, "float", total);
    }

    /** 把某槽的活动 (w, h, base) 表写进 data（缓冲重建路径：新数组首帧整块上传） */
    private writeLevelTableInto(data: Float32Array, slot: HzbSlot): void {
        const levels = hzbLevels(slot.width, slot.height);
        for (let l = 0; l < levels.length; l++) {
            data[slot.offset + l * 3] = levels[l].w;
            data[slot.offset + l * 3 + 1] = levels[l].h;
            data[slot.offset + l * 3 + 2] = levels[l].base;
        }
    }

    /**
     * 把某槽的活动级表写进已上传的缓冲：≤ 3 × 12 个 float 的 update range，并立即 ranged 上传
     * （≤ 144 B）。
     *
     * 为什么要显式上传：three r187 只在**绑定组刷新**时才轮询 StorageBufferAttribute 的
     * updateRanges（`Bindings.updateForCompute` 的 `nodes.updateGroup(binding)` 门控），静态机位下
     * 绑定组不刷新 → `needsUpdate` 永远不上传（实测：尺寸变化后 2.4 s GPU 上仍是旧表）。WebGPU 的
     * 队列顺序保证这次 writeBuffer 先于随后的 compute submit，所以下一段割读到的就是新表。
     * 没有 backend（WebGL / 测试替身）时退回 needsUpdate，由下一次绑定刷新整块上传。
     */
    private writeLevelTable(renderer: ComputeRenderer, slot: HzbSlot): void {
        const data = this.m_hzbData;
        if (data.length === 0) {
            return;
        }
        this.writeLevelTableInto(data, slot);
        const count = hzbLevelCount(slot.width, slot.height) * 3;
        const backend = (
            renderer as unknown as {
                backend?: {
                    get?(attribute: unknown): { buffer?: unknown } | undefined;
                    updateAttribute?(attribute: unknown): void;
                };
            }
        ).backend;
        this.hzbAttr.addUpdateRange(slot.offset, count);
        if (backend?.updateAttribute && backend.get?.(this.hzbAttr)?.buffer) {
            // updateAttribute 自己清 ranges、不动 version：不会再触发"绑定刷新时整块重传"
            backend.updateAttribute(this.hzbAttr);
        } else {
            // 没有可用 backend（WebGL / 测试替身）：退回 needsUpdate，等下一次绑定刷新整块上传
            this.hzbAttr.needsUpdate = true;
        }
    }

    /**
     * 重建单个槽的建塔内核（级链按该槽**容量**推出：派发尺寸随容量固定，不随活动尺寸变化）。
     * 合并缓冲 / 偏移 / 别槽内核都不动，也不广播——调用方按需广播。
     */
    private rebuildSlotKernels(index: number): void {
        const slot = this.m_slots[index];
        if (!slot) {
            return;
        }
        slot.kernels = [];
        slot.postKernels = [];
        if (!slot.source && !slot.raster) {
            return;
        }
        const levels = hzbLevels(slot.capWidth, slot.capHeight);
        const cell: HzbCell = i => this.hzAt(i);
        if (slot.source) {
            slot.kernels = this.buildHzbChain(
                levels,
                cell,
                () =>
                    this.textureCellLoader(
                        slot.source!.depthTexture,
                        slot.samples,
                        this.uDepthA,
                        this.uDepthB,
                        this.uOrthoDepth
                    ),
                true,
                this.uHzbLevels
            );
        } else if (slot.raster && this.postInPlace) {
            slot.postKernels = this.buildHzbChain(
                levels,
                cell,
                () =>
                    this.rasterCellLoader(
                        slot.raster!.depthWord,
                        slot.width,
                        slot.height,
                        this.uPostDepthA,
                        this.uPostDepthB,
                        this.uPostOrtho
                    ),
                false,
                this.uHzbLevels
            );
        }
    }

    /**
     * 设置 / 清除帧中 HZB 的深度来源并刷新本帧的深度约定（depthA / depthB / ortho）：
     * 非同址模式按来源身份 + 尺寸重建独立缓冲与内核并广播后遍内核重建；同址模式只登记到激活槽。
     * 每帧调用。返回是否就绪。
     */
    setPostHzbSource(source: PostHzbSource | null): boolean {
        if (this.postInPlace) {
            if (!source) return false;
            this.uPostDepthA.value = source.depthA;
            this.uPostDepthB.value = source.depthB;
            this.uPostOrtho.value = source.ortho ? 1 : 0;
            this.setRasterSource(this.m_activeSlot, source);
            return true;
        }
        if (!source) {
            if (this.m_postHzbKey !== "none") {
                this.m_postHzbKey = "none";
                this.rebuildHzbPost(null, 1, 1, null);
            }
            return false;
        }
        this.uPostDepthA.value = source.depthA;
        this.uPostDepthB.value = source.depthB;
        this.uPostOrtho.value = source.ortho ? 1 : 0;
        const scene = this.postSceneInput(source);
        this.uPostSceneA.value = scene?.depthA ?? 0;
        this.uPostSceneB.value = scene?.depthB ?? 1;
        this.uPostSceneOrtho.value = scene?.ortho ? 1 : 0;
        this.uPostSceneW.value = scene?.width ?? 0;
        this.uPostSceneH.value = scene?.height ?? 0;
        // 键 = 光栅缓冲身份 + **它的**尺寸（`source.width × source.height` = 可见性缓冲 = 绘制缓冲，
        // FSR 改比例时不变）+ 场景深度的纹理编号。不在键里的只有**场景深度纹理的尺寸**：它走
        // uPostSceneW/H —— FSR 跨 1.0 时场景深度从"有效范围 0（整张按视图外 = 远）"变成"参与合并"
        // 只是这两个 uniform 换值，内核不重编；旧键里有场景深度尺寸，每逢跨界重建一次帧中 HZB。
        const key = `${source.id}:${source.width}x${source.height}:s${
            scene ? (scene.texture as { id?: number }).id ?? "t" : "none"
        }`;
        if (key === this.m_postHzbKey) {
            return true;
        }
        this.m_postHzbKey = key;
        this.rebuildHzbPost(source, source.width, source.height, scene);
        return true;
    }

    /**
     * 本帧帧中 HZB 的场景深度输入：调用方给的（场景 pass 与光栅缓冲同尺寸时才有）优先；
     * 否则取主视图槽（槽 0）的上一帧场景深度纹理——内核与键保持稳定。只有**覆盖整个光栅
     * 上下文**的场景深度才参与（有效范围 = 0 = 全部像素按视图外 = 远，与旧实现"整张丢弃"
     * 逐像素一致；FSR 0.5 时场景 pass 是半尺寸，正落在这一档）。
     */
    private postSceneInput(source: PostHzbSource): PostHzbScene | null {
        if (source.sceneDepth) {
            const image = source.sceneDepth.texture.image as
                | { width?: number; height?: number }
                | undefined;
            return {
                texture: source.sceneDepth.texture,
                depthA: source.sceneDepth.depthA,
                depthB: source.sceneDepth.depthB,
                ortho: source.sceneDepth.ortho,
                width: wholeExtent(image?.width ?? 0),
                height: wholeExtent(image?.height ?? 0)
            };
        }
        const main = this.m_slots[0];
        const tex = main?.source?.depthTexture;
        if (!main?.source || !tex) {
            return null;
        }
        const image = tex.image as { width?: number; height?: number } | undefined;
        const width = wholeExtent(image?.width ?? 0);
        const height = wholeExtent(image?.height ?? 0);
        const e = main.source.projection.elements;
        const covers = width >= wholeExtent(source.width) && height >= wholeExtent(source.height);
        return {
            texture: tex,
            depthA: e?.[10] ?? 0,
            depthB: e?.[14] ?? 1,
            ortho: main.ortho,
            width: covers ? width : 0,
            height: covers ? height : 0
        };
    }

    /** 按深度来源尺寸重建帧中金字塔缓冲与各级内核（非同址模式）；广播后遍内核重建 */
    private rebuildHzbPost(
        source: PostHzbSource | null,
        width: number,
        height: number,
        scene: PostHzbScene | null
    ): void {
        const levels = hzbLevels(width, height);
        const top = levels[levels.length - 1];
        const floats = new Float32Array(top.base + top.w * top.h);
        levels.forEach((level, l) => {
            floats[l * 3] = level.w;
            floats[l * 3 + 1] = level.h;
            floats[l * 3 + 2] = level.base;
        });
        this.hzbPost = bufferOf(floats, "float");
        const cell: HzbCell = index => this.hzbPost.element(uint(index));
        this.hzbPostKernels = source
            ? this.buildHzbChain(
                  levels,
                  cell,
                  () =>
                      this.rasterCellLoader(
                          source.depthWord,
                          width,
                          height,
                          this.uPostDepthA,
                          this.uPostDepthB,
                          this.uPostOrtho,
                          scene
                              ? {
                                    texture: scene.texture,
                                    uA: this.uPostSceneA,
                                    uB: this.uPostSceneB,
                                    uOrtho: this.uPostSceneOrtho,
                                    uW: this.uPostSceneW,
                                    uH: this.uPostSceneH
                                }
                              : undefined
                      ),
                  false,
                  // 帧中 HZB 的缓冲随自身尺寸重建，没有"活动 < 容量"的状态：门控静态
                  null
              )
            : [];
        for (const listener of this.m_postHzbRebuildListeners) {
            listener();
        }
    }

    /**
     * 派发帧中 HZB 归约（UE BuildPreviousOccluderHZB：主遍光栅之后、后遍剔除之前）。
     * 非同址模式 = 独立缓冲；同址模式 = 在激活槽的金字塔上原地建（深度约定取 uPost*）。
     */
    dispatchPostHzb(renderer: ComputeRenderer): void {
        if (this.postInPlace && g_forgeInPlace) {
            this.fillActive(renderer, g_forgeInPlace.post);
            return;
        }
        const kernels = this.postInPlace
            ? this.m_slots[this.m_activeSlot]?.postKernels ?? []
            : this.hzbPostKernels;
        if (kernels.length > 0) {
            renderer.compute(kernels);
        }
    }

    /** 诊断：把激活槽金字塔的**活动**格子区（容量级表之后、活动布局结束之前）整体写成常量 */
    private fillActive(renderer: ComputeRenderer, value: number): void {
        const slot = this.m_slots[this.m_activeSlot];
        if (!slot) return;
        // 表长 = 容量级数 × 3（缓冲按容量分配）；活动格子从容量表之后开始
        const tableFloats = hzbLevelCount(slot.capWidth, slot.capHeight) * 3;
        const cells = hzbActiveEnd(hzbLevels(slot.width, slot.height)) - tableFloats;
        if (cells <= 0) return;
        const fill = Fn(() => {
            this.hzAt(uint(tableFloats).add(instanceIndex)).assign(float(value));
        })().compute(cells);
        renderer.compute(fill);
    }

    /**
     * 派发主遍读的那座金字塔（UE IRenderer::Create 的 PrevHZB）：纹理槽每帧一次、跨 pipeline 共享
     * （无深度来源时空操作）；同址模式的光栅槽 = 后遍光栅之后用本帧深度原地重建（UE "Shadow.AtlasHZB"），
     * 并记下建成时的深度约定给下一帧的主遍。
     */
    dispatchHzb(renderer: ComputeRenderer): void {
        if (g_skipHzb) {
            return;
        }
        const slot = this.m_slots[this.m_activeSlot];
        if (!slot) {
            return;
        }
        if (slot.kernels.length > 0) {
            renderer.compute(slot.kernels);
        }
        if (slot.kernels.length > 0 || !slot.raster || !this.postInPlace) {
            return;
        }
        if (g_forgeInPlace) {
            this.fillActive(renderer, g_forgeInPlace.prev);
        } else {
            this.dispatchPostHzb(renderer);
        }
        slot.built = {
            depthA: this.uPostDepthA.value,
            depthB: this.uPostDepthB.value,
            ortho: this.uPostOrtho.value > 0.5
        };
    }

    /**
     * 设备深度 → 视轴距离 W（BuildHZBFurthest 的 furthest 存的就是它）：
     *   透视 clip.z = e10·z_view + e14（w = W，z_view = −W）⟹ depth = clip.z / w = −e10 + e14 / W ⟹ W = e14 / (depth + e10)
     *   正交 clip.z = −e10·W + e14（w = 1）⟹ W = (e14 − depth) / e10
     * （three r187 的 reversed 与非 reversed 投影矩阵都成立）。空像素 = 清屏值 0（UE EmitShadowMap 的
     * DepthInt != 0）⟹ 最远：任何簇都在它前面。
     */
    private viewDistanceOf(depth: Node, uA: Node, uB: Node, uOrtho: Node): Node {
        return select(
            depth.equal(0.0),
            float(HZB_EMPTY_FAR),
            select(uOrtho.greaterThan(0.5), uB.sub(depth).div(uA), uB.div(depth.add(uA)))
        );
    }

    /**
     * 最细一级一个格子的读取器（UE BuildHZBFurthest 的 base pass：每格 = 2×2 像素 × 全部采样点里最远表面的
     * 视轴距离）。x / y = 该级格子坐标，任意值：越界像素不参与 max（textureLoad 越界读回 0，用 select 屏蔽）。
     * 取样边界 = 活动视图的全分辨率尺寸（uHzbViewW/H = UE HZBSize，逐帧 uniform）：容量大于视图时，
     * 容量网格多出来的格子读到 0（furthest 取 max 时无害）。
     */
    private textureCellLoader(
        depthTexture: Texture,
        samples: number,
        uA: Node,
        uB: Node,
        uOrtho: Node
    ): HzbCellLoader {
        return (x, y) => {
            let far = float(0.0);
            for (let dy = 0; dy < HZB_BASE_TILE; dy++) {
                for (let dx = 0; dx < HZB_BASE_TILE; dx++) {
                    const px = x.mul(uint(HZB_BASE_TILE)).add(uint(dx));
                    const py = y.mul(uint(HZB_BASE_TILE)).add(uint(dy));
                    let farthestSample = float(0.0);
                    // three r187 的 textureLoad 直接吃整数纹素坐标；多重采样深度纹理第 3 参数 = 采样点
                    for (let s = 0; s < samples; s++) {
                        const d = textureLoad(depthTexture, ivec2(int(px), int(py)), s);
                        farthestSample = max(
                            farthestSample,
                            this.viewDistanceOf(d, uA, uB, uOrtho)
                        );
                    }
                    far = max(
                        far,
                        select(
                            px.lessThan(this.uHzbViewW).and(py.lessThan(this.uHzbViewH)),
                            farthestSample,
                            float(0.0)
                        )
                    );
                }
            }
            return far;
        };
    }

    /**
     * 最细一级一个格子的读取器——光栅深度来源（UE RasterMode == DepthOnly：RasterizedDepth =
     * RasterContext.DepthBuffer；主视图的帧中 HZB 同理取可见性缓冲里的深度字）。深度字 = 行主序线性下标。
     * 给了 scene 时按 UE 非 DepthOnly 分支的 `BuildHZBFurthest(SceneDepth, RasterizedDepth)` 语义并入
     * 场景深度：逐像素取较近者（任一方有近表面即算该像素的遮挡物），再按 furthest 金字塔取格内最远。
     */
    private rasterCellLoader(
        depthWord: (pixel: Node) => Node,
        width: number,
        height: number,
        uA: Node,
        uB: Node,
        uOrtho: Node,
        scene?: { texture: Texture; uA: Node; uB: Node; uOrtho: Node; uW: Node; uH: Node }
    ): HzbCellLoader {
        return (x, y) => {
            let far = float(0.0);
            for (let dy = 0; dy < HZB_BASE_TILE; dy++) {
                for (let dx = 0; dx < HZB_BASE_TILE; dx++) {
                    const px = x.mul(uint(HZB_BASE_TILE)).add(uint(dx));
                    const py = y.mul(uint(HZB_BASE_TILE)).add(uint(dy));
                    const index = min(py, uint(height - 1))
                        .mul(uint(width))
                        .add(min(px, uint(width - 1)));
                    let distance = this.viewDistanceOf(
                        bitcast(depthWord(index), "float"),
                        uA,
                        uB,
                        uOrtho
                    );
                    if (scene) {
                        // 场景深度只在有效范围内参与（范围外 = 视图外 = 远 = 该像素不并入，与
                        // 旧实现"整张丢弃"逐像素一致）。两张纹理同址（都从场景 pass 左上角起算），
                        // 越界取样收敛到范围内最后一行 / 列，再由 select 丢弃。
                        const sceneW = max(scene.uW, uint(1));
                        const sceneH = max(scene.uH, uint(1));
                        const inside = px.lessThan(scene.uW).and(py.lessThan(scene.uH));
                        const sceneDepth = textureLoad(
                            scene.texture,
                            ivec2(
                                int(min(px, sceneW.sub(uint(1)))),
                                int(min(py, sceneH.sub(uint(1))))
                            ),
                            0
                        );
                        distance = select(
                            inside,
                            min(
                                distance,
                                this.viewDistanceOf(sceneDepth, scene.uA, scene.uB, scene.uOrtho)
                            ),
                            distance
                        );
                    }
                    far = max(
                        far,
                        select(
                            px.lessThan(uint(width)).and(py.lessThan(uint(height))),
                            distance,
                            float(0.0)
                        )
                    );
                }
            }
            return far;
        };
    }

    /**
     * 某一级一个格子的读取器——来自金字塔缓冲（更粗的一组从上一组写好的格子起算）；越界 = 0。
     * 级几何从**活动级表**读（readLevel 是编译期下标）：w / h / base 各读一次，块读共用；
     * 活动表之外的容量行不写、这里也不会读到它们（外层 uHzbLevels 门控）。
     */
    private bufferCellLoader(read: HzbCell, readLevel: number): HzbCellLoader {
        const entry = uint(readLevel * 3);
        const w = int(read(entry)).toVar();
        const h = int(read(entry.add(uint(1)))).toVar();
        const base = int(read(entry.add(uint(2)))).toVar();
        return (x, y) => {
            const index = uint(base)
                .add(min(y, uint(h.sub(int(1)))).mul(uint(w)))
                .add(min(x, uint(w.sub(int(1)))));
            return select(x.lessThan(uint(w)).and(y.lessThan(uint(h))), read(index), float(0.0));
        };
    }

    /**
     * 一组 ≤ 4 级的建塔内核（一线程一个方块，整块读进寄存器后在块内逐级取 max——UE AddHZBMipmapPass 的
     * 逐级归约，max 可结合，与"每级一次归约派发"逐格等价，只是把 4 级并进一次派发、把一线程 4 次串行读换成
     * 256 次独立读）：
     *   first = 0：方块 = 最细一级 side×side 个格子（直接来自深度来源），写出第 0..log2(side) 级；
     *   first > 0：方块 = 上一组最后一级（first − 1）上 2·side × 2·side 个格子，先取 2×2 的 max 得到第 first 级
     *              side×side 个格子，再写出 first..first+log2(side) 级。
     * 派发尺寸与级链按**容量**推出（一次分配后不变）；活动视图的级数 / 每级几何是数据：
     *   - body 以 `uHzbLevels > first` 门控（整组不在活动范围时连块读都不做——读取的行来自活动表，
     *     不在范围内时它的 w/h 没有意义）；
     *   - 每级 store 以 `uHzbLevels > level` 与表里的 (w, h) 门控，格子下标用表里的 base。
     * gateLevels = null 表示这条链没有活动/容量之分（帧中 HZB：尺寸变化整座重建），此时门控是
     * 静态真、内核与旧版逐格一致。容量 = 活动尺寸时主视图链亦与旧版逐格等价。
     * 一座塔 = ceil(容量级数 / (log2(side)+1)) 次派发（HZB_GROUP_SIDE）。
     * debug = 主视图纹理来源的第 0 组：诊断出口 [0]=tile0 far [1]=中心 tile far [2]=含表面 tile 计数 [3]=全屏最小 far。
     */
    private buildHzbGroupKernel(
        levels: HzbLevel[],
        first: number,
        cell: HzbCell,
        loadBlock: () => HzbCellLoader,
        debug: boolean,
        gateLevels: Node | null
    ): ComputeNode {
        const perGroup = Math.log2(HZB_GROUP_SIDE) + 1;
        const count = Math.min(perGroup, levels.length - first);
        const fromSource = first === 0;
        // 方块在"读取的那一级"（first = 0 时 = 最细一级，否则 = 上一组的最后一级）上的边长（格子数）
        const side = fromSource ? HZB_GROUP_SIDE : HZB_GROUP_SIDE * 2;
        const read = levels[fromSource ? 0 : first - 1];
        const blocksX = Math.max(1, Math.ceil(read.w / side));
        const blocksY = Math.max(1, Math.ceil(read.h / side));
        const t = instanceIndex;
        const bx = t.mod(uint(blocksX));
        const by = t.div(uint(blocksX));
        const debugStore = this.hzbDebug;
        const body = (): void => {
            // 诊断中心 = 活动第 0 级的中心格（读活动表；容量 = 活动时与旧值相同）
            const centerX = debug
                ? int(this.hzAt(uint(0)))
                      .div(int(2))
                      .toVar()
                : null;
            const centerY = debug
                ? int(this.hzAt(uint(1)))
                      .div(int(2))
                      .toVar()
                : null;
            const load = loadBlock();
            const loaded: Node[][] = [];
            for (let cy = 0; cy < side; cy++) {
                const row: Node[] = [];
                for (let cx = 0; cx < side; cx++) {
                    row.push(
                        load(
                            bx.mul(uint(side)).add(uint(cx)),
                            by.mul(uint(side)).add(uint(cy))
                        ).toVar()
                    );
                }
                loaded.push(row);
            }
            let grid = loaded;
            for (let j = 0; j < count; j++) {
                if (j > 0 || !fromSource) {
                    // 每级 = 上一级 2×2 个格子的最大值
                    const next: Node[][] = [];
                    const span = grid.length / 2;
                    for (let gy = 0; gy < span; gy++) {
                        const row: Node[] = [];
                        for (let gx = 0; gx < span; gx++) {
                            row.push(
                                max(
                                    max(grid[gy * 2][gx * 2], grid[gy * 2][gx * 2 + 1]),
                                    max(grid[gy * 2 + 1][gx * 2], grid[gy * 2 + 1][gx * 2 + 1])
                                ).toVar()
                            );
                        }
                        next.push(row);
                    }
                    grid = next;
                }
                const level = first + j;
                const entry = uint(level * 3);
                // 活动级表：本级格子数与起点（容量表里更粗的行保持 0；本级不在活动范围时这里
                // 读到的值不会被用到——store 全在门控里）
                const levelW = int(cell(entry)).toVar();
                const levelH = int(cell(entry.add(uint(1)))).toVar();
                const levelBase = int(cell(entry.add(uint(2)))).toVar();
                const size = grid.length;
                // `If(cond, store)` 的闭包在**建树时**才执行（门控值是 uniform）：把本级的 grid
                // 钉成常量，否则闭包读到的会是循环结束后的最小 grid（实机：grid[3][0] undefined）。
                const levelGrid = grid;
                const originX = bx.mul(uint(size));
                const originY = by.mul(uint(size));
                const store = (): void => {
                    for (let gy = 0; gy < size; gy++) {
                        for (let gx = 0; gx < size; gx++) {
                            const value = levelGrid[gy][gx];
                            const x = originX.add(uint(gx));
                            const y = originY.add(uint(gy));
                            const index = uint(levelBase)
                                .add(y.mul(uint(levelW)))
                                .add(x);
                            If(x.lessThan(uint(levelW)).and(y.lessThan(uint(levelH))), () => {
                                cell(index).assign(value);
                                if (debug && j === 0) {
                                    If(x.equal(uint(0)).and(y.equal(uint(0))), () => {
                                        atomicStore(
                                            debugStore.element(uint(0)),
                                            bitcast(value, "uint")
                                        );
                                    });
                                    If(x.equal(uint(centerX!)).and(y.equal(uint(centerY!))), () => {
                                        atomicStore(
                                            debugStore.element(uint(1)),
                                            bitcast(value, "uint")
                                        );
                                    });
                                    If(value.lessThan(float(1e6)), () => {
                                        atomicAdd(debugStore.element(uint(2)), uint(1));
                                    });
                                    atomicMin(debugStore.element(uint(3)), bitcast(value, "uint"));
                                }
                            });
                        }
                    }
                };
                if (gateLevels) {
                    If(gateLevels.greaterThan(uint(level)), store);
                } else {
                    store();
                }
            }
        };
        return Fn(() => {
            if (gateLevels) {
                If(gateLevels.greaterThan(uint(first)), body);
            } else {
                body();
            }
        })().compute(blocksX * blocksY);
    }

    /**
     * 一座金字塔的建塔内核序列：第 0 组从深度来源起算，之后每 4 级一组从上一组写好的格子起算
     * （UE：BuildHZB 的 base pass + 每个 mip 一次 AddHZBMipmapPass，这里是同样的归约、每 4 级一次派发）。
     * levels = 分配容量（主视图 / 阴影视图槽）或该缓冲自己的级链（帧中 HZB，gateLevels = null）。
     */
    private buildHzbChain(
        levels: HzbLevel[],
        cell: HzbCell,
        loadFirst: () => HzbCellLoader,
        debug: boolean,
        gateLevels: Node | null
    ): ComputeNode[] {
        const kernels = [this.buildHzbGroupKernel(levels, 0, cell, loadFirst, debug, gateLevels)];
        const perGroup = Math.log2(HZB_GROUP_SIDE) + 1;
        for (let first = perGroup; first < levels.length; first += perGroup) {
            kernels.push(
                this.buildHzbGroupKernel(
                    levels,
                    first,
                    cell,
                    () => this.bufferCellLoader(cell, first - 1),
                    false,
                    gateLevels
                )
            );
        }
        return kernels;
    }
}

/** UE FScreenRect（NaniteHZBCull.ush:27-36）里 HZB 用得到的字段 */
interface ScreenRect {
    /** Rect.bOverlapsPixelCenter：矩形至少压到一个像素中心 */
    overlapsPixelCenter: Node;
    /** Rect.HZBTexels：所选级上（含端点）的纹素矩形 [x0, y0, x1, y1] */
    texels: Node;
    /** Rect.HZBLevel */
    level: Node;
}

/** UE FFrustumCullData（NaniteHZBCull.ush:15-24）里 HZB 用得到的字段 */
interface BoxCullRect {
    /** bIsVisible */
    visible: Node;
    /** bCrossesNearPlane */
    crossesNear: Node;
    /** bCrossesFarPlane */
    crossesFar: Node;
    /** RectMin / RectMax：包围盒在裁剪空间的包围盒（xy = NDC，z = 设备深度；透视的 z 已除 w） */
    rectMin: Node;
    rectMax: Node;
    /** 透视：8 角点里最小的裁剪 w（= 盒最近点的视轴距离，UE Rect.Depth = MaxZ / MinW 对应的点）；正交 = 1 */
    minW: Node;
}

/** 一维标量存储缓冲；array 直接成为属性的底层数组（零拷贝） */
function bufferOf(array: Float32Array | Uint32Array, type: "float" | "uint"): StorageNode {
    const attr = new StorageBufferAttribute(array as unknown as number, 1);
    return storage(attr, type, array.length);
}

/**
 * 一套分箱目标（UE FBinningData + 该 pass 的组参数 / 间接派发参数，NaniteCullRaster.cpp:3951-3975）：
 * 主遍与后遍（PostPassBinning）各一套——后遍的簇只进后遍的缓冲，光栅按 Main → Post 两轮派发。
 */
/**
 * 可见簇记录的范围偏移（UE FRasterBinBuild_CS 的 FIsPostPass 置换 + ADD_CLUSTER_OFFSET）：主遍从 0 起、
 * 基数 0；后遍从主遍记录数起，软件 / 硬件段各自接在主遍对应段的计数之后。可见簇缓冲的布局是
 * 软件段自底向上、硬件段自顶向下，所以记录下标 = 各自的基数 + 段内局部下标。
 */
interface RecordOffsets {
    /** 本套处理的记录线性下标起点（主遍 0；后遍 = 主遍 SW + HW） */
    start: () => Node;
    /** 软件段基数（主遍 0；后遍 = 主遍 SW 计数） */
    baseSW: () => Node;
    /** 硬件段基数（主遍 0；后遍 = 主遍 HW 计数） */
    baseHW: () => Node;
}

interface BinningTargets {
    /** 光栅组元数据（UE RasterGroupMeta）：每材质组 [ClusterOffset, SWCount, HWCount] */
    binMeta: StorageNode;
    /** 分箱条目（UE RasterBinData） */
    binData: StorageNode;
    /** 各组参数（UE RasterGroupArgsSWHW） */
    rasterArgs: StorageNode;
    /** 每组一条软件光栅间接派发参数 */
    swDispatch: StorageNode[];
    /** 硬件绘制参数（drawIndirect） */
    hwDrawArgs: StorageNode;
    /** COUNT / SCATTER 的间接派发参数（three 的 compute 间接派发） */
    classifyAttr: IndirectStorageBufferAttribute;
    /** counter 头部里本套的区间分配器槽（相对 M） */
    rangeAllocatorSlot: number;
}

export class GpuCutPipeline {
    /** 剔除视矩阵的复合缩放（恒 1）：与 three Camera 视矩阵约定一致，见 prepareViews 内注释 */
    private static readonly UNIT_SCALE = new Vector3(1, 1, 1);

    readonly data: GpuCutData;

    /**
     * UE FNaniteRasterGroupMeta：每个光栅组（本仓 = 一个材质）3 个 u32
     * [ClusterOffset, SWCount, HWCount]（NaniteRasterBinning.usf:65-91）。
     */
    readonly binMetaAttr: StorageBufferAttribute;
    /**
     * UE RasterBinData（NaniteRasterBinning.usf:278）：每个条目 2 个 u32 =
     * (VisibleClusterIndex, (RasterBin << 16) | (RangeStart << 8) | RangeNum)。
     * 容量 = UE MaxClusterIndirections：每个可见簇至多按其材质区间数（run 数）导出条目，
     * 上界 = 实例上限 × 全部 run 数，不会溢出。
     */
    readonly binDataAttr: StorageBufferAttribute;
    /**
     * 分箱结果代数：dispatchBinning / dispatchPostBinning 每次重写分箱缓冲时 +1。
     * 软光栅器据此判断异步回读的主/后遍组派发掩码是否仍对应当前分箱结果（代数一致才可跳过空组）。
     */
    private m_binGeneration = 0;
    readonly maxClusterIndirections: number;

    /** 分箱结果代数（只增不减，见 m_binGeneration） */
    get binGeneration(): number {
        return this.m_binGeneration;
    }
    /** UE RasterGroupArgsSWHW：每组 NANITE_RASTERIZER_ARG_COUNT(8) 个 u32（SCATTER 期间作各组的分配计数器） */
    private readonly m_rasterArgsAttr: StorageBufferAttribute;
    /** UE ClusterClassifyArgs：COUNT / SCATTER 的间接派发参数 ((SW+HW) + 63) / 64 */
    readonly classifyArgsAttr = new IndirectStorageBufferAttribute(3, 1, Uint32Array);
    /** 每组一条软件光栅间接派发参数 [SWCount, 1, 1]（UE 逐组 DispatchRasterBins） */
    readonly swDispatchAttrs: IndirectStorageBufferAttribute[] = [];
    /**
     * 每组一条硬件绘制参数（drawIndirect：vertexCount, instanceCount, firstVertex, firstInstance；
     * 组 g 在字节偏移 g × 32 处）。UE HWRasterizeVS 是实例化绘制：每实例 384 个顶点
     * （NANITE_MAX_CLUSTER_TRIANGLES × 3），instanceCount = 组的 HW 簇数。
     */
    readonly hwDrawArgsAttr: IndirectStorageBufferAttribute;
    /**
     * 可见簇记录（UE OutVisibleClustersSWHW，NaniteClusterCulling.usf:97）：每条
     * VISIBLE_CLUSTER_DWORDS 个 u32，软件段自下标 0 向上、硬件段自 maxVisibleClusters−1
     * 向下写。容量 = 实例上限 × 簇数：每个 (实例, 簇) 至多发射一次（visited 去重），
     * 所以不会溢出，UE CalculateSafeRasterizerArgs 的裁剪逻辑在此无需执行。
     */
    readonly visibleClustersAttr: StorageBufferAttribute;
    readonly maxVisibleClusters: number;
    /**
     * 内核可见的资产布局（表内字段偏移 + 各容量），全部是 uniform；数值孪生留在原字段给 CPU 用。
     * 内核里写字面量会让每个资产生成一套独立 WGSL（three 按 WGSL 文本缓存程序）→ 新资产
     * 首帧 GPU 全量重编译。见 NanitePipelineLayout。
     */
    layout!: NanitePipelineRuntimeUniforms;
    /** 模型包围球（资源局部；每个材质段 Mesh 的 geometry 共用） */
    readonly bounds: Sphere;

    private readonly m_clusterCount: number;
    private readonly m_materialCount: number;
    private m_errorTargetPx = 1;

    /** 实例上限：可写缓冲与实例表一次分配，避免运行时扩容重绑 */
    readonly maxInstances: number;
    /** 本管线的视图数（主管线 1；阴影合批管线 = 级联数，≤MAX_CULL_VIEWS）。行 = 实例 × 视图。 */
    readonly viewCount: number;
    /** 分箱组数 = 材质数 × viewCount（组键 = 视图 × 材质） */
    readonly binGroupCount: number;
    /** 实例表（CPU 侧镜像，上传为 storage buffer） */
    private readonly m_instanceData: Float32Array;
    private readonly m_instanceTableAttr: StorageBufferAttribute;
    private readonly m_instanceTable: StorageNode;
    /** views 表（GetNaniteView）：每视图剔除参数（VIEW_STRIDE floats/视图），prepareInstances 全量重写 */
    private readonly m_viewsData: Float32Array;
    private readonly m_viewsAttr: StorageBufferAttribute;
    private readonly m_views: StorageNode;
    /** 最近一次 prepare 逐视图的 ViewToPixels（诊断锚点；单元测试对照行表用，避免与快照时刻的相机投影对比） */
    private readonly m_preparedViewKs = new Float32Array(MAX_CULL_VIEWS);
    private readonly m_roundPreparedKs = new Float32Array(MAX_CULL_VIEWS);

    /** 最近一次 prepare 的逐视图 ViewToPixels（preparedViewKs[视图号]；未准备的视图 = 0） */
    get preparedViewKs(): Float32Array {
        return this.m_preparedViewKs;
    }
    /** 最近一次 prepareViews 收到的 raster 上下文（省略 = null；HZB 容量在登记来源时按它分配） */
    get lastRasterContext(): { width: number; height: number } | null {
        return this.m_lastRasterContext;
    }
    /** 每实例 RTE 世界矩阵（列主序 16 floats）：软光栅在 compute 里变换簇顶点 */
    private readonly m_modelsData: Float32Array;
    private readonly m_modelsAttr: StorageBufferAttribute;
    private readonly m_models: StorageNode;
    private readonly m_uInstances = uniform(0, "uint");

    // ---- 候选队列（UE NodeAndClusterCull / PersistentNodeAndClusterCull 的候选驱动模型） ----
    /**
     * 候选节点队列，每项 (instanceId, clusterIndex) 2×u32，双半区 ping-pong：
     * 层 L 读半区 L&1、子节点写半区 (L+1)&1。半区容量 = 行数 × 簇数——
     * 每个 (实例, 簇) 经 atomicMax 认领后至多入队一次，必然够用。
     */
    private readonly m_queueEntries: number;
    private readonly m_candidateAttr: StorageBufferAttribute;
    private readonly m_candidates: StorageNode;
    /** 层计数放在候选缓冲尾部（+0 = 半区 0 写计数、+1 = 半区 1），省一个 storage binding */
    private readonly m_countsBase: number;
    /** 逐层间接派发参数（[ceil(count/64), 1, 1]），与半区 ping-pong */
    private readonly m_nodeArgs: IndirectStorageBufferAttribute[] = [];
    /** 资源的最大 mip 级 + 1：从根下探到叶的层数（多派发几层空派发无成本） */
    private readonly m_maxTraversalLevels: number;

    // ---- 只读数据（两个打包缓冲 + 源索引） ----
    /** [lodBounds 4N][sphereBounds 4N][lodError N][groupLodBounds 4G][groupLodError G][edgeLen N] */
    private readonly m_floats: StorageNode;
    /**
     * 每簇 LOD 球（UE `FCluster.LODBounds`）：叶簇 = 自身球；父簇 = 生成组的 LOD 球
     * （ClusterDAG.cpp:1592 `Clusters[Parent].LODBounds = Group.LODBounds`）。
     * **只用于 LOD 误差/下探判据**（ShouldVisitChildInternal 的 ProjectedEdgeScale），不得用于剔除：
     * 父簇的组球可以覆盖整棵树，拿它做剔除包围体会让局部遮挡与视锥剔除完全失效（实测 HZB 净剔除恒 0）。
     */
    private readonly m_fLodBounds = 0;
    /**
     * 每簇剔除包围盒（UE `Cluster.BoxBoundsCenter / BoxBoundsExtent`，六个 float：中心 xyz + 半长 xyz）。
     * UE 的 `FCluster::Bound()` 用簇顶点位置长出这个精确盒，剔除只认它（NaniteCullingCommon.ush
     * `InitNodeCullingBounds`）；容器里的 `clusterSphere` 是 UE 的 Ritter 球（`Sphere.cpp`
     * `ConstructFromPoints`，拟合判据沿用初始半径，不保证包住顶点），UE 从不拿它剔除。
     * 容器没有逐簇盒，所以页解码后按同一定义从顶点重建（见 `refreshAvailability` 与
     * {@link writeClusterCullBox}）；页未就绪的簇填存储球的立方体占位——它们被页可用性门控，
     * 走不到剔除判定。LOD 判据仍走 {@link m_fLodBounds}。
     */
    private readonly m_fBounds = 0;
    /**
     * 每簇的节点剔除盒（UE `HierarchyNodeSlice.BoxBoundsCenter / BoxBoundsExtent` 的保守超集，六个
     * float）。UE 用生成组各子簇自身盒的并集（`Bounds += Cluster.Bounds`，NaniteEncodePageAssignment.cpp；
     * `HNode.Bounds = Part.Bounds`，NaniteEncodeHierarchy.cpp），并依赖建树器让簇的几何包住自己的子树。
     * 本仓取整棵子树的并集（子簇自身盒 ∪ 子簇节点盒）：C++ 工具产出的 DAG 不满足那个嵌套假设，
     * 只并直接子簇会把下面还有可见后代的子树整棵剪掉。遍历判"是否下探"时只认它——父簇自身
     * 简化后的几何可能远小于子树，拿它做门会误剪可见子簇。见 {@link NaniteCullBounds}。
     */
    private readonly m_fNode = 0;
    /** 剔除包围盒表的 CPU 镜像（float 缓冲同一块内存，[中心 xyz, 半长 xyz] × 簇） */
    private readonly m_cullBox: Float32Array;
    /** 节点剔除盒表的 CPU 镜像（同上） */
    private readonly m_nodeBox: Float32Array;
    /** 节点盒已写出的簇（子树里还没有任何已派生部分的节点保持占位） */
    private readonly m_nodeBoxWritten: Uint8Array;
    /** 已从顶点重建包围盒的簇（页被淘汰后复位） */
    private readonly m_boxDerived: Uint8Array;
    private readonly m_fLodError = 0;
    private readonly m_fGroupLodBounds = 0;
    private readonly m_fGroupLodError = 0;
    /** 每簇最大边长（UE FCluster.EdgeLength 的绝对值）[N] */
    private readonly m_fEdgeLen = 0;
    /** [genGroup N][consumerGroup N][runOffset N][runCount N][runs 3R] */
    private readonly m_uints: StorageNode;
    private readonly m_uConsumer = 0;
    private readonly m_uRunOffset = 0;
    private readonly m_uRunCount = 0;
    private readonly m_uRuns = 0;
    private readonly m_uPageOf = 0;
    private readonly m_uGroupMaxPage = 0;
    private readonly m_uAvail = 0;
    private readonly m_uGroupResident = 0;
    private readonly m_uGroupSpan = 0;
    private readonly m_uArenaBase = 0;
    /**
     * 每簇三角形区间起点（三角形号）。簇的三角形在 srcIndex 里按材质段连续排好，
     * 区间 = [triStart, triStart + triCount)，即 UE 分箱条目里的 TriRange
     * （NaniteRasterizer.usf:174-176；分箱是后续步骤，这里先取整簇）。
     */
    private readonly m_uTriStart = 0;
    /** 每簇三角形数（UE FCluster.NumTris） */
    private readonly m_uTriCount = 0;
    /** 每簇顶点数（UE FCluster.NumVerts；光栅器簇内顶点缓存的加载范围） */
    private readonly m_uNumVerts = 0;
    private readonly m_uintsAttr: StorageBufferAttribute;
    private readonly m_resource: NaniteResource;
    /** 层级遍历（UE HierarchyTraversal）：[groupChildOff G+1][groupChildren C][roots R] */
    private readonly m_uGroupChildOff = 0;
    private readonly m_uGroupChildren = 0;
    private readonly m_uRoots = 0;
    private readonly m_rootCount = 0;
    /** srcIndex 并入只读 uints 大缓冲（storage ≤8：主内核腾槽给 compactInst） */
    private readonly m_uSrcIndexOff = 0;
    // ---- 每帧写入 ----
    /** [0, M) = 各材质段压实索引数，[M] = 发射簇数；atomic */
    private readonly m_counter: StorageNode;
    private readonly m_counterAttr: StorageBufferAttribute;
    /** counter 缓冲每实例 stride：[0, M] 计数 + SEED_CAP×SUBSTACK 遍历栈区（栈不占独立绑定，storage ≤8） */
    private readonly m_counterStride = 0;
    /** 每簇状态（CLUSTER_STATE） */
    private readonly m_mask: StorageNode;
    private readonly m_maskAttr: StorageBufferAttribute;
    /** 可见簇记录的可写视图（main 内核） */
    private readonly m_visible: StorageNode;
    /**
     * 被遮挡候选（UE OccludedNodes 队列）：主遍里被上一帧 HZB 判遮挡的节点，打包 = 实例号 << 24 | 节点号。
     * 两遍遮挡的后遍（CULLING_PASS_OCCLUSION_POST）只重测它们。容量 = 可见簇缓冲容量（每个 (实例, 节点)
     * 至多入队一次）。
     */
    readonly occludedCandidatesAttr: StorageBufferAttribute;
    private readonly m_occluded: StorageNode;
    private readonly m_occludedRead: StorageNode;
    /**
     * 后遍分箱目标（UE PostPassBinning：主遍与后遍各一套 BinningData，NaniteCullRaster.cpp:6156-6161 /
     * :6277）。布局与主遍的完全相同；后遍只给主遍计数之后的可见簇记录分箱。
     */
    readonly binMetaPostAttr: StorageBufferAttribute;
    readonly binDataPostAttr: StorageBufferAttribute;
    readonly rasterArgsPostAttr: StorageBufferAttribute;
    readonly swDispatchPostAttrs: IndirectStorageBufferAttribute[] = [];
    readonly classifyPostArgsAttr = new IndirectStorageBufferAttribute(3, 1, Uint32Array);
    readonly hwDrawArgsPostAttr: IndirectStorageBufferAttribute;
    /** 主遍的可见簇计数快照 [SW, HW]（UE MainRasterizeArgsSWHW 留作后遍的 ClusterOffset 偏移） */
    readonly mainCountsAttr = new StorageBufferAttribute(2, 1, Uint32Array);
    /**
     * 多视图后遍的逐视图记录起点 [SW, HW]×视图：后遍按视图分钩处理（钩 v 只重测视图 v 的候选），
     * 记录接续追加——钩 v 的分箱区间 = 计数在钩 v 前的快照。uPostView 选择当前视图行。
     */
    readonly postStartsAttr = new StorageBufferAttribute(MAX_CULL_VIEWS * 2, 1, Uint32Array);
    /** 后遍当前处理的视图号（renderer 在钩 v 前设置） */
    readonly uPostView = uniform(0, "uint");
    private m_binMetaPost: StorageNode;
    private m_binMetaPostRead: StorageNode;
    private m_binDataPost: StorageNode;
    private m_binDataPostRead: StorageNode;
    private m_rasterArgsPost: StorageNode;
    private readonly m_swDispatchPost: StorageNode[] = [];
    private m_hwDrawArgsPost: StorageNode;
    private m_mainCounts: StorageNode;
    private m_mainCountsRead: StorageNode;
    private m_postStarts: StorageNode;
    private m_postStartsRead: StorageNode;
    private m_targetsMain: BinningTargets;
    private m_targetsPost: BinningTargets;
    /** 可见簇记录的只读视图（光栅 / 材质 pass） */
    private readonly m_visibleRead: StorageNode;
    /** 光栅组元数据（atomic：COUNT 阶段累加）与只读视图 */
    private readonly m_binMeta: StorageNode;
    private readonly m_binMetaRead: StorageNode;
    /** 分箱条目（SCATTER 阶段写）与只读视图 */
    private readonly m_binData: StorageNode;
    private readonly m_binDataRead: StorageNode;
    /** 各组参数（atomic：SCATTER 期间的分配计数器） */
    private readonly m_rasterArgs: StorageNode;
    /** 各组软件光栅间接派发参数的可写视图 */
    private readonly m_swDispatch: StorageNode[] = [];
    /** 硬件绘制参数的可写视图 */
    private readonly m_hwDrawArgs: StorageNode;

    // ---- uniforms ----
    /** NaniteView.ViewForward：RTE 相机的视前方向（相机 matrixWorld 第 3 列取反） */
    private readonly m_uViewForward = uniform(new Vector3(0, 0, -1));
    /** NaniteView.NearPlane */
    private readonly m_uNear = uniform(1);
    /** 正交投影标记（NaniteView.ViewToClip[3][3] >= 1）：GetProjectedEdgeScales 在正交下恒返回 (1, 1) */
    private readonly m_uOrtho = uniform(0);
    /**
     * NaniteView.ViewRect 的尺寸（像素）：GetScreenRect 的像素矩形按它算（NaniteHZBCull.ush:71-76）。
     * 取自视图本身而不是 HZB 深度来源——没有 HZB 的视图（遮挡关闭 / 纯硬件阴影视图）同样要按像素中心剔除。
     */
    private readonly m_uViewSize = uniform(new Vector2(1, 1));
    /** NaniteView.Flags & NANITE_VIEW_FLAG_NEAR_CLIP：1 = 近裁剪生效；0 = 深度钳制（阴影视图） */
    private readonly m_uNearClip = uniform(1);
    private m_nearClip = true;
    /** 本仓裁剪空间深度约定 clip.z = A·w + B 的 (A, B) = (−e[10], e[14])，e = 剔除相机投影矩阵 */
    private readonly m_uClipA = uniform(1);
    private readonly m_uClipB = uniform(0);
    /** r.Nanite.MinPixelsPerEdgeHW（可调） */
    private readonly m_uHwPx = uniform(NANITE_MIN_PIXELS_PER_EDGE_HW);
    /** bit m = 材质 m 是 BLEND（UE bTranslucent：半透明只走硬件光栅，NaniteRasterBinning.usf:427-431） */
    private readonly m_uBlendMask = uniform(0, "uint");
    /** RenderFlags & NANITE_RENDER_FLAG_FORCE_HW_RASTER：SmallEnoughToDraw 里 bUseHWRaster 直接置 true */
    private readonly m_uForceHW = uniform(0);
    private m_forceHardwareRaster = false;
    /** 最近一帧的视图参数（单元测试复算 UE 判定用） */
    private m_lastViewParams: GpuCullViewParams | null = null;
    private m_lastUvpRows: Float32Array | null = null;
    /**
     * 各视图槽里每个实例上一次运行割时的 LocalToClip（UE PrevLocalToTranslatedWorld ×
     * PrevTranslatedWorldToClip）：槽号 → （实例 matrixWorld 对象 → 16 个 float）。阴影视图割管线被各
     * 级联轮流使用，上一帧视图必须按槽分开记。
     */
    private readonly m_prevUvpBySlot = new Map<number, WeakMap<Matrix4, Float32Array>>();
    private m_lastPrevUvpRows: Float32Array | null = null;
    /** 最近一帧 prepareViews 收到的 raster 上下文（UE FPackedViewParams::RasterContextSize；诊断 / 单测读取，生产路径无消费方） */
    private m_lastRasterContext: { width: number; height: number } | null = null;
    private m_hardwareRasterEdgePx = NANITE_MIN_PIXELS_PER_EDGE_HW;

    /**
     * 实际喂给内核的 MinPixelsPerEdgeHW：钳到软件光栅的 64px 有效域（规则见
     * `NaniteCullingRules.effectiveMinPixelsPerEdgeHW`）。≤0 的台架配置（"不按阈值路由"）
     * 先映射为 +∞，再被钳到 63——大于 63px 的簇仍然交硬件，软件光栅永远只接收它完整
     * 覆盖得了的三角形。
     */
    private get effectiveHardwareRasterEdgePx(): number {
        return effectiveMinPixelsPerEdgeHW(this.m_hardwareRasterEdgePx);
    }

    // ---- 遮挡剔除：HZB 金字塔为视口级资源，跨 pipeline 共享（见
    //      NaniteSharedCutResources）；本类仅保留诊断队列与 compact 等 per-asset 项 ----
    private readonly m_shared: NaniteSharedCutResources;
    /**
     * counter 缓冲头部：[0, M) 各材质计数，其后 COUNTER_HEAD 个槽 =
     * [M] 发射簇数（UE QueueState.TotalClusters）、[M+1] 软件可见簇计数、[M+2] 硬件
     * 可见簇计数（UE VisibleClustersArgsSWHW[0]/[5]）、[M+3] 分箱区间分配器（UE OutRangeAllocator[0]）、
     * [M+4] 被遮挡候选数（两遍遮挡的主遍产出）、[M+5] 后遍分箱区间分配器；遍历栈区从 M + COUNTER_HEAD 起。
     */
    static readonly COUNTER_HEAD = 6;

    /** 视图指纹（见 updateInstances 缓存注释）：一致时跳过整条割管线 */
    private m_viewKey = "";
    /**
     * 最近一次派生可用性缓冲时的 `resource.pageBitmapGeneration`（-1 = 还没派生过）。
     * 相同 = 页集合没变：avail / groupResident / arenaBase 逐位不变，refreshAvailability 直接返回。
     */
    private m_availGeneration = -1;
    /**
     * 每帧强制重割（UE 原式：Nanite 阴影深度每帧对每个阴影视图无条件重跑剔除，无跨帧缓存）。
     * 阴影视图必须开启：其覆盖由 RTE 相机（平移钉死原点）推导，zoom/pan 下指纹在相对系里
     * 逐位不变，缓存命中会把树深度内容冻住数帧再整体跳变——用户实测"影子跟相机滞后"的根因。
     * 主视图保持缓存（透视相机每帧都动，指纹天然失效，缓存只节省静止帧）。
     */
    private m_forceRecut = false;

    setForceRecut(v: boolean): void {
        this.m_forceRecut = v;
    }

    private readonly m_resetKernel: ComputeNode;
    /** 节点内核两半区置换：[0] 读半区 0 / 写半区 1，[1] 读半区 1 / 写半区 0（常量参数，可同批派发） */
    private readonly m_mainKernels: ComputeNode[] = [];
    /**
     * 候选驱动的主遍割集（UE NodeAndClusterCull）：
     * 种子内核（一线程一实例把根节点入队）→ 逐层间接派发的节点内核（一线程一候选节点）。
     * 计数器/参数两套 ping-pong（层 L 读半区 L&1）。
     */
    private m_seedKernel!: ComputeNode;
    private m_queueClearKernel!: ComputeNode;
    /** [0] = 由 count[0] 生成 args[0] 并清 count[1]；[1] = 由 count[1] 生成 args[1] 并清 count[0] */
    private readonly m_queueArgsKernels: ComputeNode[] = [];
    /** 两遍遮挡的后遍剔除（UE CULLING_PASS_OCCLUSION_POST）：绑定帧中 HZB，随其重建 */
    private m_postKernel: ComputeNode;
    /**
     * 后遍剔除至少跑过一次（本管线存在后遍分箱，后遍光栅须逐帧派发：可见性缓冲逐帧翻转清屏，
     * 后遍分箱结果随割集缓存）。软件光栅器的后遍内核按它惰性构建。
     */
    hasPostCut = false;
    /**
     * 实例表里出现过 WPO 字段（资产的材质图带 WPO 且至少一个实例求值）：此前内核不生成 WPO 代码
     * （wpoSwitch 返回 null）。首次出现时割内核重建以读到开关。
     */
    private m_hasWpo = false;
    /** 后遍每次派发的线程数 = 主遍的种子线程总数（每个线程一条私有栈） */
    private readonly m_postWave: number;
    /** UE CalculateSafeRasterizerArgs + ClusterClassifyArgs（1 线程） */
    private readonly m_safeArgsKernel: ComputeNode;
    /** 后遍：主遍计数快照 + 分箱间接参数（1 线程） */
    private readonly m_captureMainCountsKernel: ComputeNode;
    private readonly m_resetPostAllocatorKernel: ComputeNode;
    private readonly m_safeArgsPostKernel: ComputeNode;
    /** 软光栅派发参数（[SW,1,1]）按视图的小内核：每内核只绑 1+M 个缓冲（finalize 拆分，见其注释） */
    private readonly m_swDispatchViewKernels: ComputeNode[] = [];
    private readonly m_swDispatchPostViewKernels: ComputeNode[] = [];
    /** 后遍按视图拆表：多视图钩只派发本视图的 [SW,1,1] 参数内核 */
    private readonly m_swDispatchPostViewKernelsByView: ComputeNode[][] = [];
    private readonly m_binCountPostKernel: ComputeNode;
    private readonly m_reservePostKernel: ComputeNode;
    private m_finalizePostKernel: ComputeNode;
    private readonly m_binScatterPostKernel: ComputeNode;
    /** UE RasterBinBuild（COUNT / SCATTER 两个置换） */
    private readonly m_binCountKernel: ComputeNode;
    private readonly m_binScatterKernel: ComputeNode;
    /** UE RasterGroupReserve；UE RasterGroupFinalize（每个光栅组一个内核：该组的派发缓冲是独立缓冲，下标须在构建期固定） */
    private readonly m_reserveKernel: ComputeNode;
    private m_finalizeKernel: ComputeNode;

    /**
     * All compute kernels owned by this pipeline, including the shared HZB
     * kernels. Deduplicated because the active HZB slot may share arrays.
     */
    get computeNodes(): ComputeNode[] {
        const nodes: Array<ComputeNode | undefined> = [
            this.m_resetKernel,
            ...this.m_mainKernels,
            this.m_seedKernel,
            this.m_queueClearKernel,
            ...this.m_queueArgsKernels,
            this.m_postKernel,
            ...this.m_shared.hzbKernels,
            this.m_safeArgsKernel,
            this.m_captureMainCountsKernel,
            this.m_resetPostAllocatorKernel,
            this.m_safeArgsPostKernel,
            ...this.m_swDispatchViewKernels,
            ...this.m_swDispatchPostViewKernels,
            this.m_binCountPostKernel,
            this.m_reservePostKernel,
            this.m_finalizePostKernel,
            this.m_binScatterPostKernel,
            this.m_binCountKernel,
            this.m_binScatterKernel,
            this.m_reserveKernel,
            this.m_finalizeKernel
        ];
        const out: ComputeNode[] = [];
        for (const node of nodes) {
            if (node != null && !out.includes(node)) {
                out.push(node);
            }
        }
        return out;
    }

    /** prepareInstances 成功帧的实例数（dispatchMain 按此精确派发） */
    private m_activeInstanceCount = 0;
    private readonly m_stats: GpuCutStats = {
        cutClusters: 0,
        frustumClusters: 0,
        drawnClusters: 0,
        indexCounts: [],
        triangles: 0,
        visibleClusters: { software: 0, hardware: 0 }
    };
    private m_lastMask: Uint32Array | null = null;
    /** 最近一次回读的可见簇记录（验收用；[2k, 2k+1] = 第 k 条） */
    private m_lastVisible: Uint32Array | null = null;
    private m_readbackPending = false;

    constructor(
        resource: NaniteResource,
        maxInstances = 64,
        shared?: NaniteSharedCutResources,
        options?: { views?: number }
    ) {
        // 共享视口资源先于一切内核构建（main 内核要绑共享 HZB 缓冲）；不注入时
        // 自建一份 = 与旧版逐 pipeline 资源完全一致
        this.m_shared = shared ?? new NaniteSharedCutResources();
        // 多视图（UE FMultiViewDim）：主管线恒 1 视图；阴影合批管线 = 级联数（≤MAX_CULL_VIEWS）。
        // 行 = (实例 × 视图)，行数上限 = maxInstances × viewCount，可写缓冲全部按行扩容。
        this.viewCount = Math.min(MAX_CULL_VIEWS, Math.max(1, Math.floor(options?.views ?? 1)));
        const maxInst = Math.max(1, Math.floor(maxInstances));
        const n = resource.clusterCount;
        const groups = resource.groupCount;
        const data = buildGpuCutData(resource);
        this.data = data;
        this.m_clusterCount = n;
        this.m_materialCount = data.materialCount;
        this.m_resource = resource;
        {
            // 候选队列的层数 = 资源最大簇 mip 级 + 1（根所在级 → 叶簇级，每层一次间接派发）
            let maxMipLevel = 0;
            for (let c = 0; c < n; c++) {
                maxMipLevel = Math.max(maxMipLevel, resource.clusterMisc(c)[0]);
            }
            this.m_maxTraversalLevels = maxMipLevel + 1;
        }

        // ---- uint 打包缓冲 ----
        // 表内字段偏移随资产（簇数 / 组数 / run 数）变化：CPU 按布局填表，内核经 layout 的
        // uniform 读同一组数——写进着色器的字面量会让每个资产生成一套独立 WGSL
        // （见 NanitePipelineLayout）
        let childTotal = 0;
        for (let g = 0; g < groups; g++) childTotal += resource.groupChildren(g).length;
        this.m_rootCount = resource.rootClusters.length;
        const tables = computeNanitePipelineTableLayout({
            clusterCount: n,
            groupCount: groups,
            runCount: data.runs.length,
            groupChildTotal: childTotal,
            rootCount: this.m_rootCount,
            srcIndexCount: data.srcIndex.length
        });
        this.m_uConsumer = tables.uConsumer;
        this.m_uRunOffset = tables.uRunOffset;
        this.m_uRunCount = tables.uRunCount;
        this.m_uRuns = tables.uRuns;
        this.m_uPageOf = tables.uPageOf;
        this.m_uGroupMaxPage = tables.uGroupMaxPage;
        // 层级遍历（UE HierarchyTraversal）：组的子簇表 + 根簇表
        this.m_uGroupChildOff = tables.uGroupChildOff;
        this.m_uGroupChildren = tables.uGroupChildren;
        this.m_uRoots = tables.uRoots;
        this.m_uSrcIndexOff = tables.uSrcIndexOff;
        // 每簇可用位（1=页已加载）+ 每组已加载簇计数：流式闸门逐页化。
        // 由 pageBitmap 派生（见 refreshAvailability，按 pageBitmapGeneration 门控），淘汰清位即生效。
        this.m_uAvail = tables.uAvail;
        this.m_uGroupResident = tables.uGroupResident;
        this.m_uGroupSpan = tables.uGroupSpan;
        this.m_uArenaBase = tables.uArenaBase;
        this.m_uTriStart = tables.uTriStart;
        this.m_uTriCount = tables.uTriCount;
        this.m_uNumVerts = tables.uNumVerts;
        const uints = new Uint32Array(tables.uintCount);
        for (let c = 0; c < n; c++) {
            const gen = resource.clusterGeneratingGroup(c);
            const consumer = resource.clusterConsumerGroup(c);
            uints[c] = gen < 0 ? NONE : gen;
            uints[this.m_uConsumer + c] = consumer < 0 ? NONE : consumer;
        }
        uints.set(data.runOffset, this.m_uRunOffset);
        uints.set(data.runCount, this.m_uRunCount);
        uints.set(data.runs, this.m_uRuns);
        for (let c = 0; c < n; c++) {
            const first = data.runOffset[c];
            uints[this.m_uTriStart + c] = data.runCount[c] > 0 ? data.runs[first * 3 + 1] / 3 : 0;
            uints[this.m_uTriCount + c] = resource.clusterRange(c)[3] / 3;
            uints[this.m_uNumVerts + c] = resource.clusterRange(c)[1];
        }
        for (let c = 0; c < n; c++) {
            uints[this.m_uPageOf + c] = resource.clusterPageOf(c);
        }
        for (let g = 0; g < groups; g++) {
            uints[this.m_uGroupMaxPage + g] = resource.groupMaxPage(g);
        }
        for (let g = 0; g < groups; g++) {
            uints[this.m_uGroupSpan + g] = resource.groupChildren(g).length;
        }
        let childCursor = 0;
        for (let g = 0; g < groups; g++) {
            const children = resource.groupChildren(g);
            uints[this.m_uGroupChildOff + g] = childCursor;
            for (let i = 0; i < children.length; i++) {
                uints[this.m_uGroupChildren + childCursor + i] = children[i];
            }
            childCursor += children.length;
        }
        uints[this.m_uGroupChildOff + groups] = childCursor;
        for (let r = 0; r < this.m_rootCount; r++) {
            uints[this.m_uRoots + r] = resource.rootClusters[r];
        }
        uints.set(data.srcIndex, this.m_uSrcIndexOff);
        this.m_uintsAttr = new StorageBufferAttribute(uints as unknown as number, 1);
        this.m_uints = storage(this.m_uintsAttr, "uint", uints.length).toReadOnly();

        // ---- float 打包缓冲 ----
        this.m_fBounds = tables.fBounds;
        this.m_fNode = tables.fNode;
        this.m_fLodError = tables.fLodError;
        this.m_fGroupLodBounds = tables.fGroupLodBounds;
        this.m_fGroupLodError = tables.fGroupLodError;
        this.m_fEdgeLen = tables.fEdgeLen;
        const floats = new Float32Array(tables.floatCount);
        for (let c = 0; c < n; c++) {
            const b = resource.clusterLodBounds(c);
            floats[c * 4] = b[0];
            floats[c * 4 + 1] = b[1];
            floats[c * 4 + 2] = b[2];
            floats[c * 4 + 3] = b[3];
            // 剔除盒占位 = 容器存储球的立方体；页就绪的簇在首次 refreshAvailability 时换成顶点精确盒
            const s = resource.clusterSphere(c);
            const box = this.m_fBounds + c * CULL_BOX_FLOATS;
            floats[box] = s[0];
            floats[box + 1] = s[1];
            floats[box + 2] = s[2];
            floats[box + 3] = s[3];
            floats[box + 4] = s[3];
            floats[box + 5] = s[3];
            // 节点盒占位同理：子页全部就绪前走不到节点级判定
            floats.set(
                floats.subarray(box, box + CULL_BOX_FLOATS),
                this.m_fNode + c * CULL_BOX_FLOATS
            );
            floats[this.m_fLodError + c] = resource.clusterLodError(c);
            // 叶簇的 EdgeLength 带负号标记（ClusterDAG.cpp:169-205），UE SmallEnoughToDraw 取 abs
            floats[this.m_fEdgeLen + c] = Math.abs(resource.clusterEdgeLength(c));
        }
        for (let g = 0; g < groups; g++) {
            const b = resource.groupLodBounds(g);
            floats[this.m_fGroupLodBounds + g * 4] = b[0];
            floats[this.m_fGroupLodBounds + g * 4 + 1] = b[1];
            floats[this.m_fGroupLodBounds + g * 4 + 2] = b[2];
            floats[this.m_fGroupLodBounds + g * 4 + 3] = b[3];
            floats[this.m_fGroupLodError + g] = resource.groupLodError(g);
        }
        this.m_floats = bufferOf(floats, "float").toReadOnly();
        this.m_cullBox = floats.subarray(this.m_fBounds, this.m_fBounds + n * CULL_BOX_FLOATS);
        this.m_nodeBox = floats.subarray(this.m_fNode, this.m_fNode + n * CULL_BOX_FLOATS);
        this.m_nodeBoxWritten = new Uint8Array(n);
        this.m_boxDerived = new Uint8Array(n);

        // ---- 可写缓冲（按行分段：行 = (实例 × 视图)，instance-major，一个 compute 处理所有行）----
        this.maxInstances = maxInst;
        // counter：[M] 发射簇数、[M+1]/[M+2] 可见簇软件/硬件计数（UE VisibleClustersArgsSWHW）、
        // [M+3] 分箱区间分配器（UE OutRangeAllocator）；栈区按行紧跟其后
        this.m_counterStride = SEED_CAP * SUBSTACK;
        const rows = maxInst * this.viewCount;
        const counterCapacity =
            GpuCutPipeline.COUNTER_HEAD + data.materialCount + this.m_counterStride * rows;
        this.m_counterAttr = new StorageBufferAttribute(counterCapacity, 1, Uint32Array);
        this.m_counter = storage(this.m_counterAttr, "uint", counterCapacity).toAtomic();
        const maskCapacity = n * rows;
        this.m_maskAttr = new StorageBufferAttribute(maskCapacity, 1, Uint32Array);
        // atomic：层1种子并行遍历里多个线程会争同一共享簇，visited 去重用 atomicMax 返回旧值语义
        this.m_mask = storage(this.m_maskAttr, "uint", maskCapacity).toAtomic();
        // 可见簇记录缓冲（UE OutVisibleClustersSWHW）：容量 = 行上限 × 簇数（UE 是跨视图全局池
        // + 全局上限；本仓按行预留，容量语义等价——每 (行, 簇) 至多发射一次）
        this.maxVisibleClusters = rows * n;
        this.visibleClustersAttr = new StorageBufferAttribute(
            this.maxVisibleClusters * VISIBLE_CLUSTER_DWORDS,
            1,
            Uint32Array
        );
        this.m_visible = storage(
            this.visibleClustersAttr,
            "uint",
            this.maxVisibleClusters * VISIBLE_CLUSTER_DWORDS
        );
        this.m_visibleRead = storage(
            this.visibleClustersAttr,
            "uint",
            this.maxVisibleClusters * VISIBLE_CLUSTER_DWORDS
        ).toReadOnly();
        this.occludedCandidatesAttr = new StorageBufferAttribute(
            this.maxVisibleClusters,
            1,
            Uint32Array
        );
        this.m_occluded = storage(
            this.occludedCandidatesAttr,
            "uint",
            this.maxVisibleClusters
        ).toAtomic();
        this.m_occludedRead = storage(
            this.occludedCandidatesAttr,
            "uint",
            this.maxVisibleClusters
        ).toReadOnly();
        // ---- 候选队列（UE NodeAndClusterCull）：双半区 (实例, 簇) 队列 + 层计数 + 逐层间接参数 ----
        this.m_queueEntries = rows * n;
        this.m_countsBase = this.m_queueEntries * 4;
        this.m_candidateAttr = new StorageBufferAttribute(
            this.m_queueEntries * 4 + 4,
            1,
            Uint32Array
        );
        this.m_candidates = storage(
            this.m_candidateAttr,
            "uint",
            this.m_queueEntries * 4 + 4
        ).toAtomic();
        for (let i = 0; i < 2; i++) {
            this.m_nodeArgs.push(new IndirectStorageBufferAttribute(3, 1, Uint32Array));
        }
        // 光栅组元数据（UE RasterGroupMeta）：每组 [ClusterOffset, SWCount, HWCount]。
        // 组键 = 视图 × 材质（UE 组键按视图重映射，GetRemappedRasterBinFromIndex(NaniteView, …)）；
        // 单视图 viewCount=1 时组号 = 材质号，与旧布局一致
        const binGroups = data.materialCount * this.viewCount;
        this.binGroupCount = binGroups;
        this.binMetaAttr = new StorageBufferAttribute(binGroups * BIN_META_STRIDE, 1, Uint32Array);
        this.m_binMeta = storage(this.binMetaAttr, "uint", binGroups * BIN_META_STRIDE).toAtomic();
        this.m_binMetaRead = storage(
            this.binMetaAttr,
            "uint",
            binGroups * BIN_META_STRIDE
        ).toReadOnly();
        // 分箱条目（UE RasterBinData）：容量 = UE MaxClusterIndirections = 实例上限 × 全部 run 数
        this.maxClusterIndirections = maxInst * (data.runs.length / 3) * this.viewCount;
        this.binDataAttr = new StorageBufferAttribute(
            this.maxClusterIndirections * BIN_DATA_STRIDE,
            1,
            Uint32Array
        );
        this.m_binData = storage(
            this.binDataAttr,
            "uint",
            this.maxClusterIndirections * BIN_DATA_STRIDE
        );
        this.m_binDataRead = storage(
            this.binDataAttr,
            "uint",
            this.maxClusterIndirections * BIN_DATA_STRIDE
        ).toReadOnly();
        // 各组参数（UE RasterGroupArgsSWHW，8 u32/组）
        this.m_rasterArgsAttr = new StorageBufferAttribute(
            binGroups * RASTERIZER_ARG_COUNT,
            1,
            Uint32Array
        );
        this.m_rasterArgs = storage(
            this.m_rasterArgsAttr,
            "uint",
            binGroups * RASTERIZER_ARG_COUNT
        ).toAtomic();
        // 每组一条软件光栅间接派发参数（three 的 compute 间接派发偏移固定为 0，只能一组一个缓冲）
        for (let g = 0; g < binGroups; g++) {
            const attr = new IndirectStorageBufferAttribute(3, 1, Uint32Array);
            this.swDispatchAttrs.push(attr);
            this.m_swDispatch.push(storage(attr, "uint", 3));
        }
        // 硬件绘制参数（drawIndirect）：每组 [vertexCount=384, instanceCount=HWCount, 0, 0, 0, 0, 0, 0]
        this.hwDrawArgsAttr = new IndirectStorageBufferAttribute(
            binGroups * RASTERIZER_ARG_COUNT,
            1,
            Uint32Array
        );
        this.m_hwDrawArgs = storage(this.hwDrawArgsAttr, "uint", binGroups * RASTERIZER_ARG_COUNT);
        this.m_targetsMain = {
            binMeta: this.m_binMeta,
            binData: this.m_binData,
            rasterArgs: this.m_rasterArgs,
            swDispatch: this.m_swDispatch,
            hwDrawArgs: this.m_hwDrawArgs,
            classifyAttr: this.classifyArgsAttr,
            rangeAllocatorSlot: COUNTER_RANGE_ALLOCATOR
        };
        // ---- 后遍分箱目标（UE PostPassBinning）：与主遍同布局的第二套缓冲 ----
        this.binMetaPostAttr = new StorageBufferAttribute(
            binGroups * BIN_META_STRIDE,
            1,
            Uint32Array
        );
        this.m_binMetaPost = storage(
            this.binMetaPostAttr,
            "uint",
            binGroups * BIN_META_STRIDE
        ).toAtomic();
        this.m_binMetaPostRead = storage(
            this.binMetaPostAttr,
            "uint",
            binGroups * BIN_META_STRIDE
        ).toReadOnly();
        this.binDataPostAttr = new StorageBufferAttribute(
            this.maxClusterIndirections * BIN_DATA_STRIDE,
            1,
            Uint32Array
        );
        this.m_binDataPost = storage(
            this.binDataPostAttr,
            "uint",
            this.maxClusterIndirections * BIN_DATA_STRIDE
        );
        this.m_binDataPostRead = storage(
            this.binDataPostAttr,
            "uint",
            this.maxClusterIndirections * BIN_DATA_STRIDE
        ).toReadOnly();
        this.rasterArgsPostAttr = new StorageBufferAttribute(
            binGroups * RASTERIZER_ARG_COUNT,
            1,
            Uint32Array
        );
        this.m_rasterArgsPost = storage(
            this.rasterArgsPostAttr,
            "uint",
            binGroups * RASTERIZER_ARG_COUNT
        ).toAtomic();
        for (let g = 0; g < binGroups; g++) {
            const attr = new IndirectStorageBufferAttribute(3, 1, Uint32Array);
            this.swDispatchPostAttrs.push(attr);
            this.m_swDispatchPost.push(storage(attr, "uint", 3));
        }
        this.hwDrawArgsPostAttr = new IndirectStorageBufferAttribute(
            binGroups * RASTERIZER_ARG_COUNT,
            1,
            Uint32Array
        );
        this.m_hwDrawArgsPost = storage(
            this.hwDrawArgsPostAttr,
            "uint",
            binGroups * RASTERIZER_ARG_COUNT
        );
        this.m_mainCounts = storage(this.mainCountsAttr, "uint", 2);
        this.m_mainCountsRead = storage(this.mainCountsAttr, "uint", 2).toReadOnly();
        this.m_postStarts = storage(this.postStartsAttr, "uint", MAX_CULL_VIEWS * 2).toAtomic();
        this.m_postStartsRead = storage(
            this.postStartsAttr,
            "uint",
            MAX_CULL_VIEWS * 2
        ).toReadOnly();
        this.m_targetsPost = {
            binMeta: this.m_binMetaPost,
            binData: this.m_binDataPost,
            rasterArgs: this.m_rasterArgsPost,
            swDispatch: this.m_swDispatchPost,
            hwDrawArgs: this.m_hwDrawArgsPost,
            classifyAttr: this.classifyPostArgsAttr,
            rangeAllocatorSlot: COUNTER_POST_RANGE_ALLOCATOR
        };

        // 实例表：每行 k/target/loadedPages/maxScale/minScale/model/uvp/wpo/prevUvp/viewId，kernel 按行读取
        this.m_instanceData = new Float32Array(INSTANCE_STRIDE * maxInst * this.viewCount);
        this.m_instanceTableAttr = new StorageBufferAttribute(
            this.m_instanceData as unknown as number,
            1
        );
        this.m_instanceTable = storage(
            this.m_instanceTableAttr,
            "float",
            INSTANCE_STRIDE * maxInst * this.viewCount
        );
        // views 表（GetNaniteView）：每视图剔除参数；主视图恒 1 行（所有行 VIEWID=0），
        // 阴影多视图合批时 prepareViews 按视图填多行
        this.m_viewsData = new Float32Array(VIEW_STRIDE * MAX_CULL_VIEWS);
        this.m_viewsAttr = new StorageBufferAttribute(this.m_viewsData as unknown as number, 1);
        this.m_views = storage(this.m_viewsAttr, "float", VIEW_STRIDE * MAX_CULL_VIEWS);
        // 每行世界矩阵：软光栅在 compute 里把簇顶点变换到 RTE 世界（记录 InstanceId = 行号）
        this.m_modelsData = new Float32Array(16 * maxInst * this.viewCount);
        this.m_modelsAttr = new StorageBufferAttribute(this.m_modelsData as unknown as number, 1);
        this.m_models = storage(this.m_modelsAttr, "float", 16 * maxInst * this.viewCount);

        const min = resource.meta.boundsMin;
        const max = resource.meta.boundsMax;
        const center = new Vector3(
            (min[0] + max[0]) / 2,
            (min[1] + max[1]) / 2,
            (min[2] + max[2]) / 2
        );
        this.bounds = new Sphere(center, center.distanceTo(new Vector3(max[0], max[1], max[2])));

        // 内核可见的资产布局（uniform）：必须先于任何内核构建——内核构建时捕获这些节点
        this.layout = createNanitePipelineRuntimeUniforms(tables, {
            clusterCount: n,
            maxVisibleClusters: this.maxVisibleClusters,
            queueEntries: this.m_queueEntries,
            countsBase: this.m_countsBase,
            maxClusterIndirections: this.maxClusterIndirections
        });
        this.m_resetKernel = this.buildResetKernel();
        this.m_safeArgsKernel = this.buildSafeArgsKernel();
        this.m_binCountKernel = this.buildBinBuildKernel("count", this.m_targetsMain, null);
        this.m_reserveKernel = this.buildReserveKernel(this.m_targetsMain);
        this.m_finalizeKernel = this.buildFinalizeKernel(this.m_targetsMain);
        this.m_binScatterKernel = this.buildBinBuildKernel("scatter", this.m_targetsMain, null);
        // 后遍分箱（UE PostPassBinning）：只处理主遍计数之后的记录——偏移取自主遍 SW / HW 计数快照
        // 后遍记录的起点偏移：单视图 = 主遍计数快照（mainCounts）；多视图 = 当前视图的
        // 逐视图快照（postStarts[uPostView]，钩 v 前由 capture 写入）——后遍按视图分钩处理，
        // 记录接续追加，钩 v 的分箱只吃 [start_v, 当时计数) 这一段
        const postOffsets: RecordOffsets =
            this.viewCount > 1
                ? {
                      start: () =>
                          this.m_postStartsRead
                              .element(this.uPostView.mul(uint(2)))
                              .add(
                                  this.m_postStartsRead.element(
                                      this.uPostView.mul(uint(2)).add(uint(1))
                                  )
                              ),
                      baseSW: () => this.m_postStartsRead.element(this.uPostView.mul(uint(2))),
                      baseHW: () =>
                          this.m_postStartsRead.element(this.uPostView.mul(uint(2)).add(uint(1)))
                  }
                : {
                      start: () =>
                          this.m_mainCountsRead
                              .element(uint(0))
                              .add(this.m_mainCountsRead.element(uint(1))),
                      baseSW: () => this.m_mainCountsRead.element(uint(0)),
                      baseHW: () => this.m_mainCountsRead.element(uint(1))
                  };
        this.m_captureMainCountsKernel = this.buildCaptureMainCountsKernel();
        this.m_resetPostAllocatorKernel = this.buildResetPostAllocatorKernel();
        this.m_safeArgsPostKernel = this.buildSafeArgsPostKernel();
        this.m_binCountPostKernel = this.buildBinBuildKernel(
            "count",
            this.m_targetsPost,
            postOffsets
        );
        this.m_reservePostKernel = this.buildReserveKernel(this.m_targetsPost);
        this.m_finalizePostKernel = this.buildFinalizeKernel(this.m_targetsPost);
        this.m_binScatterPostKernel = this.buildBinBuildKernel(
            "scatter",
            this.m_targetsPost,
            postOffsets
        );
        // 软光栅派发参数按视图拆内核（finalize 只写元数据/硬件参数；见 buildSwDispatchViewKernel）
        for (let v = 0; v < this.viewCount; v++) {
            const postKernelsForView: ComputeNode[] = [];
            for (const chunk of swDispatchChunks(this.m_materialCount)) {
                this.m_swDispatchViewKernels.push(
                    this.buildSwDispatchViewKernel(v, this.m_targetsMain, chunk.start, chunk.count)
                );
                const postKernel = this.buildSwDispatchViewKernel(
                    v,
                    this.m_targetsPost,
                    chunk.start,
                    chunk.count
                );
                this.m_swDispatchPostViewKernels.push(postKernel);
                postKernelsForView.push(postKernel);
            }
            this.m_swDispatchPostViewKernelsByView.push(postKernelsForView);
        }
        // main 内核绑定【共享】HZB 缓冲，而 HZB 的尺寸随深度纹理而定：深度来源
        // 就绪/变化时共享资源重建缓冲，此处注册重建回调重绑（NaniteSharedCutResources）
        this.m_shared.onHzbRebuild(() => {
            this.buildQueueKernels();
        });
        this.buildQueueKernels();
        // 后遍内核绑定帧中 HZB（共享资源在宿主设置深度来源时重建）
        this.m_shared.onPostHzbRebuild(() => {
            this.m_postKernel = this.buildPostKernel();
        });
        this.m_postWave = SEED_CAP * maxInst * this.viewCount;
        this.m_postKernel = this.buildPostKernel();
    }

    // -------------------------------------------------------------------------
    // 内核
    // -------------------------------------------------------------------------

    /**
     * 目标屏幕误差（像素）= r.Nanite.MaxPixelsPerEdge；hardwareRasterEdgePx =
     * r.Nanite.MinPixelsPerEdgeHW（UE 默认 32）。
     */
    setParams(errorTargetPx: number, hardwareRasterEdgePx?: number): void {
        this.m_errorTargetPx = errorTargetPx;
        // hardwareRasterEdgePx ≤ 0 = 台架配置"不按 MinPixelsPerEdgeHW 路由"：映射为 +∞（UE 的
        // LODScaleHW = ViewToPixels / MinPixelsPerEdgeHW 在 +∞ 时为 0，阈值判据恒假）。但软件
        // 光栅的 64px 有效域仍然强制（effectiveHardwareRasterEdgePx 钳到 63）——UE 默认
        // MinPixelsPerEdgeHW=32 时软件簇天然 <33px，永远落在 SetupTriangle 的 MinPixel+63 钳位内；
        // 把阈值调到 +∞ 是 UE 的超域用法，原版在那里同样会裁 >64px 的三角形，不是可渲染状态。
        // 碰近/远裁剪面的簇仍按 bNeedsClipping 走硬件段。
        if (hardwareRasterEdgePx !== undefined && Number.isFinite(hardwareRasterEdgePx)) {
            this.m_hardwareRasterEdgePx = hardwareRasterEdgePx;
        }
        // 材质的 alphaMode 可能在首帧前被宿主改写（测试台架），每次 setParams 重新取
        let blendMask = 0;
        const materials = this.m_resource.meta.materials as
            | Array<{ alphaMode?: string } | undefined>
            | undefined;
        for (let m = 0; m < 32 && m < (materials?.length ?? 0); m++) {
            if (materials?.[m]?.alphaMode === "BLEND") blendMask |= 1 << m;
        }
        this.m_uBlendMask.value = blendMask;
    }

    /**
     * UE RenderFlags 的 NANITE_RENDER_FLAG_FORCE_HW_RASTER（NaniteClusterCulling.usf:301-304）：
     * 置位时 SmallEnoughToDraw 直接 bUseHWRaster = true，全部可见簇进硬件段（本仓的"硬件模式"）。
     */
    /**
     * NANITE_VIEW_FLAG_NEAR_CLIP（默认开）。关闭 = UE 的深度钳制视图：
     * BoxCullFrustum 在 bIsOrtho || !bNearClip 时走 BoxCullFrustumOrtho（NaniteHZBCull.ush:543-552），
     * 且不再因 RectMin.z >= 1 剔除（碰近面的簇仍按 bNeedsClipping 路由到硬件段）。
     * UE 阴影视图：Initializer.Flags = ShouldClampToNearPlane() ? 0u : NANITE_VIEW_FLAG_NEAR_CLIP
     * （ShadowDepthRendering.cpp:1560-1561 "Orthographic shadow projections want depth clamping rather than clipping"）。
     */
    setNearClip(enabled: boolean): void {
        this.m_nearClip = enabled;
        this.m_uNearClip.value = enabled ? 1 : 0;
    }

    setForceHardwareRaster(force: boolean): void {
        this.m_forceHardwareRaster = force;
        this.m_uForceHW.value = force ? 1 : 0;
    }
    /** 当前是否 NANITE_RENDER_FLAG_FORCE_HW_RASTER */
    get forceHardwareRaster(): boolean {
        return this.m_forceHardwareRaster;
    }

    /**
     * 已加载的顶点页数（分页流式）。由宿主每帧从 resource.loadedPages 同步：
     * 页号 ≥ 此值的簇不可画；组 children 页号最大值 ≥ 此值时该组不可下探，
     * 太粗的父簇暂当叶簇画（与 CPU 参考割 computeCut 同口径）。v2 资源恒为 1。
     */
    loadedPages = 1;

    /**
     * three 的缓冲用途"谁先用谁定"：compute 先绑定会按纯 storage 创建，之后当索引 /
     * 间接缓冲用会缺用途而整帧失败——首次 compute 前让后端按最终用途创建这两个缓冲。
     * 守卫随管线走（管线重建即换新缓冲对象，须重新声明）。
     */
    declareBuffers(renderer: ComputeRenderer): void {
        if (this.m_buffersDeclared) return;
        this.m_buffersDeclared = true;
        const backend = (
            renderer as unknown as {
                backend?: {
                    createIndirectStorageAttribute?: (attr: BufferAttribute) => void;
                };
            }
        ).backend;
        const declare = backend?.createIndirectStorageAttribute?.bind(backend);
        if (!declare) return;
        declare(this.classifyArgsAttr);
        declare(this.hwDrawArgsAttr);
        for (const attr of this.swDispatchAttrs) declare(attr);
        declare(this.classifyPostArgsAttr);
        declare(this.hwDrawArgsPostAttr);
        for (const attr of this.swDispatchPostAttrs) declare(attr);
        for (const attr of this.m_nodeArgs) declare(attr);
    }

    /** 实例表读取：instBase 为该实例在表中的首下标节点，offset 为字段偏移（float 下标） */
    private instField(instBase: Node, offset: number): Node {
        return this.m_instanceTable.element(instBase.add(uint(offset)));
    }

    /** 实例的 LocalToTranslatedWorld（UE FInstanceDynamicData.LocalToTranslatedWorld；本仓 = RTE 世界矩阵） */
    private modelFromInstance(instBase: Node): Node {
        const b = instBase.add(uint(INSTANCE_MODEL));
        const t = this.m_instanceTable;
        const col = (c: number): Node =>
            vec4(
                t.element(b.add(uint(c * 4))),
                t.element(b.add(uint(c * 4 + 1))),
                t.element(b.add(uint(c * 4 + 2))),
                t.element(b.add(uint(c * 4 + 3)))
            );
        return mat4(col(0), col(1), col(2), col(3));
    }

    /**
     * UE GetProjectedEdgeScales(...).x（NaniteCullingCommon.ush:112-159）：包围球在视锥里的最小
     * "投影边长比例"（最近点的视轴深度 × 最小余弦）。球心变换到相机在原点的世界空间（RTE），
     * 半径乘实例缩放最大分量。整球在近平面之后返回 0；正交投影恒为 1。
     * CPU 转写见 NaniteCullingRules.getProjectedEdgeScaleMin（单测逐值锁定）。
     */
    private projectedEdgeScaleMin(centerLocal: Node, radiusLocal: Node, instBase: Node): Node {
        const center = this.modelFromInstance(instBase).mul(vec4(centerLocal, 1.0)).xyz.toVar();
        const radius = radiusLocal.mul(this.instField(instBase, INSTANCE_MAXSCALE)).toVar();
        // 本行视图的近裁剪距离与视前方向（views 表；多视图合批时逐行不同）
        const vid = uint(this.instField(instBase, INSTANCE_VIEWID)).toVar();
        const near = this.viewField(vid, VIEW_NEAR).toVar();
        const forward = vec3(
            this.viewField(vid, VIEW_FWD),
            this.viewField(vid, VIEW_FWD + 1),
            this.viewField(vid, VIEW_FWD + 2)
        ).toVar();
        const distToClusterSq = dot(center, center).toVar(); // 相机在原点
        const z = dot(forward, center).toVar();
        const x = sqrt(max(distToClusterSq.sub(z.mul(z)), 0.0)).toVar();
        const distToTSq = distToClusterSq.sub(radius.mul(radius)).toVar();
        const distToT = sqrt(max(distToTSq, 0.0)).toVar();
        const scaleToUnit = float(1.0).div(distToClusterSq).toVar();
        const by = radius.mul(x).add(distToT.mul(z)).mul(scaleToUnit).toVar();
        const ty = radius.mul(x).negate().add(distToT.mul(z)).mul(scaleToUnit).toVar();
        const h = near.sub(z).toVar();
        const sinH = sqrt(radius.mul(radius).sub(h.mul(h))).toVar();
        If(distToTSq.lessThan(0.0).or(by.mul(distToT).lessThan(near)), () => {
            const bx = max(x.sub(sinH), 0.0);
            by.assign(near.mul(float(1.0).div(sqrt(bx.mul(bx).add(near.mul(near))))));
        });
        If(distToTSq.lessThan(0.0).or(ty.mul(distToT).lessThan(near)), () => {
            const tx = x.add(sinH);
            ty.assign(near.mul(float(1.0).div(sqrt(tx.mul(tx).add(near.mul(near))))));
        });
        const minZ = max(z.sub(radius), near).toVar();
        const perspective = select(z.add(radius).greaterThan(near), minZ.mul(ty), 0.0);
        // 正交（NaniteView.ViewToClip[3][3] >= 1）：float2(1, 1)
        return select(this.viewField(vid, VIEW_ORTHO).greaterThan(0.5), 1.0, perspective);
    }

    /**
     * 屏幕误差（像素）= LODError × UniformScale × ViewToPixels / ProjectedEdgeScale.x。
     * UE 判式（ShouldVisitChildInternal :269-270 / SmallEnoughToDraw :299）：
     *   ProjectedEdgeScale > UniformScale · LODError · LODScale，LODScale = ViewToPixels / MaxPixelsPerEdge
     * ⟺ LODError · UniformScale · k / ProjectedEdgeScale > target。"够细" ⟺ 本值 ≤ target。
     */
    private screenError(error: Node, center: Node, radius: Node, instBase: Node, k: Node): Node {
        const minScale = this.instField(instBase, INSTANCE_MINSCALE);
        return error.mul(minScale).mul(k).div(this.projectedEdgeScaleMin(center, radius, instBase));
    }

    /**
     * UE BoxCullFrustumPerspective（NaniteHZBCull.ush:470-537）：局部包围盒 → 裁剪空间 8 角点测试。
     * 矩阵 = LocalToWorld × ViewToClip。UE 行向量约定：mul(LocalToWorld[k], WorldToClip) 是第 k 个局部轴
     * 的裁剪空间导数 = three 的第 k 列（uvpRows[k]）；clip = Σ 局部分量[k] · uvpRows[k]。
     *   MinZ = MaxW·[2][2] + [3][2]，MaxZ = MinW·[2][2] + [3][2]（本仓 clip.z = clipA·w + clipB）
     *   bCrossesNearPlane = bInFrontNearPlane = MinW <= MaxZ        （近平面 z = 1）
     *   bCrossesFarPlane  = bBehindFarPlane  = 0 >= MinZ             （远平面 z = 0）
     *   RectMin.xy / RectMax.xy = 各角点 PS = PC.xy / PC.w 的最小 / 最大；
     *   RectMin.z = MinZ / MaxW、RectMax.z = MaxZ / MinW（MinW <= 0 < MaxW 时整个矩形取 [-1, 1]）
     *   bIsVisible = bBehindNearPlane && bInFrontFarPlane && !any(PlanesMin > 0)
     * skipFrustumCull = UE 的 bSkipFrustumCull（主遍遮挡判定传 bSkipPrevCullFrustum = true）：不做侧面剔除，
     * bIsVisible 只含深度范围。
     * CPU 转写见 NaniteCullingRules.boxCullFrustumPerspective（单测逐值锁定）。
     */
    private boxCullFrustum(
        center: Node,
        extent: Node,
        uvpRows: Node[],
        clipA: Node,
        clipB: Node,
        skipFrustumCull: boolean
    ): BoxCullRect {
        const r0 = uvpRows[0];
        const r1 = uvpRows[1];
        const r2 = uvpRows[2];
        const r3 = uvpRows[3];
        const e2 = extent.mul(2.0).toVar();
        const dx = r0.mul(e2.x).toVar();
        const dy = r1.mul(e2.y).toVar();
        const dz = r2.mul(e2.z).toVar();
        const lo = vec4(center.sub(extent), 1.0);
        // PC000 = mul(mul(float4(Center - Extent, 1), LocalToWorld), WorldToClip) = col0·x + col1·y + col2·z + col3
        const pc000 = r3.add(r0.mul(lo.x)).add(r1.mul(lo.y)).add(r2.mul(lo.z)).toVar();
        const pc100 = pc000.add(dz).toVar();
        const pc001 = pc000.add(dx).toVar();
        const pc101 = pc100.add(dx).toVar();
        const pc011 = pc001.add(dy).toVar();
        const pc111 = pc101.add(dy).toVar();
        const pc010 = pc011.sub(dx).toVar();
        const pc110 = pc111.sub(dx).toVar();
        const minW = float(3.4e38).toVar();
        const maxW = float(-3.4e38).toVar();
        const planesMin = vec4(1.0).toVar();
        // Cull.RectMin = float3(+1, +1, +1); Cull.RectMax = float3(-1, -1, -1);
        const rectMinXY = vec2(1.0).toVar();
        const rectMaxXY = vec2(-1.0).toVar();
        // EVAL_POINTS(PC0, PC1)：MinW / MaxW / PlanesMin = min(…, float4(PC.xy, -PC.xy) - PC.w) /
        // RectMin.xy = min3(…, PS0, PS1) / RectMax.xy = max3(…, PS0, PS1)，PS = PC.xy / PC.w
        const evalPoint = (pc: Node): void => {
            minW.assign(min(minW, pc.w));
            maxW.assign(max(maxW, pc.w));
            planesMin.assign(min(planesMin, vec4(pc.xy, pc.xy.negate()).sub(pc.w)));
            const ps = pc.xy.div(pc.w);
            rectMinXY.assign(min(rectMinXY, ps));
            rectMaxXY.assign(max(rectMaxXY, ps));
        };
        evalPoint(pc000);
        evalPoint(pc100);
        evalPoint(pc001);
        evalPoint(pc101);
        evalPoint(pc011);
        evalPoint(pc111);
        evalPoint(pc010);
        evalPoint(pc110);
        const minZ = clipA.mul(maxW).add(clipB).toVar();
        const maxZ = clipA.mul(minW).add(clipB).toVar();
        const inFrontNearPlane = minW.lessThanEqual(maxZ);
        const behindNearPlane = maxW.greaterThan(minZ);
        const inFrontFarPlane = maxZ.greaterThan(0.0);
        const behindFarPlane = minZ.lessThanEqual(0.0);
        const rectMin = vec3(0.0).toVar();
        const rectMax = vec3(0.0).toVar();
        If(minW.lessThanEqual(0.0).and(maxW.greaterThan(0.0)), () => {
            rectMin.assign(vec3(-1.0));
            rectMax.assign(vec3(1.0));
        }).Else(() => {
            rectMin.assign(vec3(rectMinXY, minZ.div(maxW)));
            rectMax.assign(vec3(rectMaxXY, maxZ.div(minW)));
        });
        let visible = behindNearPlane.and(inFrontFarPlane);
        if (!skipFrustumCull) {
            const frustumCull = planesMin.x
                .greaterThan(0.0)
                .or(planesMin.y.greaterThan(0.0))
                .or(planesMin.z.greaterThan(0.0))
                .or(planesMin.w.greaterThan(0.0));
            visible = visible.and(frustumCull.not());
        }
        return {
            visible,
            crossesNear: inFrontNearPlane,
            crossesFar: behindFarPlane,
            rectMin,
            rectMax,
            minW
        };
    }

    /**
     * UE BoxCullFrustumOrtho（NaniteHZBCull.ush:414-440）：包围盒在裁剪空间的 AABB。
     * UE BoxCullFrustum（:543-552）：if (bIsOrtho || !bNearClip) return BoxCullFrustumOrtho(…, bNearClip, …)
     * —— 正交视图，或关闭了近裁剪的视图（阴影视图的深度钳制）走本函数。
     * clip.z 是 reversed-Z [0,1]（近 = 1，远 = 0）；正交下 w = 1，xyz 即 NDC。
     *   float3 CenterClip = mul( mul( float4( Center, 1 ), LocalToWorld ), WorldToClip ).xyz;
     *   float3 ClipDelta  = abs( Extent.x * mul(LocalToWorld[0], WorldToClip).xyz )
     *                      + abs( Extent.y * mul(LocalToWorld[1], WorldToClip).xyz )
     *                      + abs( Extent.z * mul(LocalToWorld[2], WorldToClip).xyz );
     *   Cull.RectMin = CenterClip - ClipDelta;  Cull.RectMax = CenterClip + ClipDelta;
     *   Cull.bCrossesFarPlane  = Cull.RectMin.z < 0.0f;
     *   Cull.bCrossesNearPlane = Cull.RectMax.z > 1.0f;
     *   Cull.bIsVisible = Cull.RectMax.z > 0.0f; // Far clip
     *   if (bNearClip) Cull.bIsVisible = Cull.bIsVisible && Cull.RectMin.z < 1.0f;
     *   const bool bFrustumCull = any(or(Cull.RectMax.xy < -1.0f, Cull.RectMin.xy > 1.0f));
     *   Cull.bIsVisible = Cull.bIsVisible && !bFrustumCull;
     * skipFrustumCull 同 boxCullFrustum。CPU 转写见 NaniteCullingRules.boxCullFrustumOrtho。
     */
    private boxCullFrustumOrtho(
        center: Node,
        extent: Node,
        uvpRows: Node[],
        nearClip: Node,
        skipFrustumCull: boolean
    ): BoxCullRect {
        const r0 = uvpRows[0];
        const r1 = uvpRows[1];
        const r2 = uvpRows[2];
        const r3 = uvpRows[3];
        // uvpRows[k] = three 的第 k 列 = UE 的 mul(LocalToWorld[k], WorldToClip)
        const centerClip = r3
            .add(r0.mul(center.x))
            .add(r1.mul(center.y))
            .add(r2.mul(center.z))
            .toVar();
        const clipDelta = r0.xyz
            .mul(extent.x)
            .abs()
            .add(r1.xyz.mul(extent.y).abs())
            .add(r2.xyz.mul(extent.z).abs())
            .toVar();
        const rectMin = centerClip.sub(clipDelta).toVar();
        const rectMax = centerClip.add(clipDelta).toVar();
        const crossesFar = rectMin.z.lessThan(0.0);
        const crossesNear = rectMax.z.greaterThan(1.0);
        const visible = rectMax.z.greaterThan(0.0).toVar();
        If(nearClip.greaterThan(0.5), () => {
            visible.assign(visible.and(rectMin.z.lessThan(1.0)));
        });
        if (!skipFrustumCull) {
            const frustumCull = rectMax.x
                .lessThan(-1.0)
                .or(rectMax.y.lessThan(-1.0))
                .or(rectMin.x.greaterThan(1.0))
                .or(rectMin.y.greaterThan(1.0));
            visible.assign(visible.and(frustumCull.not()));
        }
        // 正交下 w = 1
        return {
            visible,
            crossesNear,
            crossesFar,
            rectMin,
            rectMax,
            minW: float(1.0)
        };
    }

    /**
     * 从 resource.pageBitmap 派生每簇可用位与每组已加载簇计数（页集合变化时），并只把会变的
     * 三个区间显式 ranged 上传：`[m_uAvail,+n)`、`[m_uGroupResident,+groups)`、`[m_uArenaBase,+n)`。
     * consumer / pageOf / runOffset 等是静态布局，一次建好永不改；其余列（triStart 等）同理。
     *
     * 门控 = `resource.pageBitmapGeneration`：页加载 / 淘汰（以及同一帧内的淘汰再解码）都会递增，
     * 位图内容不变时（静止机位、没有流式变化）本函数零 CPU 工作、零上传。旧实现每帧重传整份
     * uints 缓冲（696,900 B/帧/pipeline），这条是 P2 的主要收益。
     */
    private refreshAvailability(renderer: ComputeRenderer): void {
        const generation = this.m_resource.pageBitmapGeneration;
        if (generation === this.m_availGeneration) {
            return;
        }
        this.m_availGeneration = generation;
        const uints = this.m_uintsAttr.array as unknown as Uint32Array;
        const n = this.m_clusterCount;
        const groups = this.m_resource.groupCount;
        const bitmap = this.m_resource.pageBitmap;
        const uPageOf = this.m_uPageOf;
        const uConsumer = this.m_uConsumer;
        const uAvail = this.m_uAvail;
        const uResident = this.m_uGroupResident;
        uints.fill(0, uAvail, uAvail + n);
        uints.fill(0, uResident, uResident + groups);
        // 剔除盒：页刚就绪的簇从解码顶点重建 UE FCluster::Bound 的精确盒（与可用位同一时刻刷新，
        // 割内核永远只看到已就绪簇的顶点盒）
        let boxesChanged = false;
        for (let c = 0; c < n; c++) {
            const page = uints[uPageOf + c];
            if ((bitmap[page >>> 5] & (1 << (page & 31))) === 0) {
                if (this.m_boxDerived[c] !== 0) {
                    // 页被淘汰：持有它的节点的子树盒随之失效
                    this.m_boxDerived[c] = 0;
                    boxesChanged = true;
                }
                continue;
            }
            uints[uAvail + c] = 1;
            const consumer = uints[uConsumer + c];
            if (consumer !== NONE) {
                uints[uResident + consumer] += 1;
            }
            const arenaBase = this.m_resource.clusterArenaBase(c);
            uints[this.m_uArenaBase + c] = arenaBase;
            if (this.m_boxDerived[c] === 0) {
                const vertexCount = this.m_resource.clusterRange(c)[1];
                if (
                    writeClusterCullBox(
                        this.m_resource.positions(),
                        arenaBase,
                        vertexCount,
                        this.m_cullBox,
                        c * CULL_BOX_FLOATS
                    )
                ) {
                    this.m_boxDerived[c] = 1;
                    boxesChanged = true;
                }
            }
        }
        this.uploadUintsRanges(renderer, [
            [uAvail, n],
            [uResident, groups],
            [this.m_uArenaBase, n]
        ]);
        if (boxesChanged) {
            // 节点盒 = 子树的并集：子簇的盒变了（或被淘汰复位），整张节点表随之重算、一起上传
            this.rebuildNodeBoxes();
            this.uploadRanges(renderer, this.m_floats.value, [
                [this.m_fBounds, n * CULL_BOX_FLOATS],
                [this.m_fNode, n * CULL_BOX_FLOATS]
            ]);
        }
    }

    /**
     * 自底向上重算全部节点盒：每个节点 = 直接子簇的自身盒 ∪ 各子簇的节点盒（整棵子树的并集）。
     * 页未就绪的部分跳过——它不会被画，页到了会重建。子树里没有任何已派生部分的节点保持占位，
     * 而这种节点的直接子页必未全就绪，遍历把它当叶簇发射，走不到节点级判定。
     */
    private rebuildNodeBoxes(): void {
        const resource = this.m_resource;
        const seen = new Uint8Array(this.m_clusterCount);
        this.m_nodeBoxWritten.fill(0);
        // 子簇先于父簇：先下探再写本节点
        const visit = (cluster: number): void => {
            if (seen[cluster] !== 0) {
                return;
            }
            seen[cluster] = 1;
            const group = resource.clusterGeneratingGroup(cluster);
            if (group < 0) {
                return;
            }
            const children = resource.groupChildren(group);
            for (let i = 0; i < children.length; i++) {
                visit(children[i] as number);
            }
            const offset = cluster * CULL_BOX_FLOATS;
            if (
                writeNodeCullBox(
                    this.m_cullBox,
                    this.m_nodeBox,
                    children,
                    this.m_boxDerived,
                    this.m_nodeBoxWritten,
                    this.m_nodeBox,
                    offset
                )
            ) {
                this.m_nodeBoxWritten[cluster] = 1;
            }
        };
        for (const root of resource.rootClusters) {
            visit(root);
        }
    }

    /**
     * 把 uints 缓冲的若干区间显式上传（每个区间一次 `queue.writeBuffer`）。
     *
     * 为什么必须显式：three r187 的 storage 属性只在**绑定组刷新**时才被轮询
     * （`Bindings.updateForCompute` → `WebGPUAttributeUtils.updateAttribute`），`addUpdateRange +
     * needsUpdate` 在"绑定组恰好没刷新"的帧不会上传。可用性缓冲与割内核同组，平时靠逐帧实例表
     * 写入顺带刷新；显式上传让它不再依赖这层耦合（割不跑而页集合变化的帧也立即生效）。
     * `updateAttribute` 会按 `updateRanges` 逐段写并自行清空（WebGPUAttributeUtils.updateAttribute：
     * `for (i < updateRanges.length) … clearUpdateRanges()`）。没有 backend（WebGL / 测试替身）
     * 时退回 needsUpdate，等下一次绑定刷新按同一组区间上传。
     */
    private uploadUintsRanges(
        renderer: ComputeRenderer,
        ranges: ReadonlyArray<readonly [number, number]>
    ): void {
        this.uploadRanges(renderer, this.m_uintsAttr, ranges);
    }

    /** 同一上传规则，作用在任意 storage 属性上（uints 可用性表 / floats 剔除盒表）。 */
    private uploadRanges(
        renderer: ComputeRenderer,
        attribute: StorageBufferAttribute,
        ranges: ReadonlyArray<readonly [number, number]>
    ): void {
        for (const [start, count] of ranges) {
            if (count > 0) {
                attribute.addUpdateRange(start, count);
            }
        }
        const backend = (renderer as ComputeRenderer & { backend?: RangeUploadBackend }).backend;
        if (backend?.updateAttribute && backend.get?.(attribute)?.buffer) {
            backend.updateAttribute(attribute);
        } else {
            attribute.needsUpdate = true;
        }
    }

    /**
     * UE FBoxCull 的 Frustum + HZB（NaniteCullingCommon.ush:528-555 `Frustum()`、:594-661 `HZB()`、
     * :664-674 `FrustumHZB()`）对一个包围盒的判定，簇级（ProcessCluster）与节点级（ShouldVisitChild）共用：
     *   Frustum（:528-541）：当前帧 BoxCullFrustum（bIsOrtho || !bNearClip → BoxCullFrustumOrtho，NaniteHZBCull.ush:543-552）；
     *     bNeedsClipping = bCrossesNearPlane || bCrossesFarPlane
     *   HZB（:596-601）：当前帧矩形 GetScreenRect(ViewRect, FrustumCull, 4)；不压任何像素中心 → 不可见
     *   主遍 CULLING_PASS_OCCLUSION_MAIN（:625-644）："HZB occlusion test against previous frame"——
     *     包围盒用上一帧的 PrevLocalToTranslatedWorld × PrevTranslatedWorldToClip 投影（bSkipPrevCullFrustum = true），
     *     上一帧可见且不碰近平面时 bWasOccluded = !IsVisibleHZB(PrevRect, true)
     *   后遍 CULLING_PASS_OCCLUSION_POST（:645-659）：当前帧矩形对帧中 HZB，不碰近平面时 bWasOccluded = !IsVisibleHZB(Rect, true)
     * 包围盒 = 剔除包围体（UE `Cluster.BoxBoundsCenter / BoxBoundsExtent`，NaniteCullingCommon.ush:54-61
     * `InitNodeCullingBounds`；本仓 = {@link m_fBounds} 表里由簇顶点重建的精确盒，见 {@link boxAt}——
     * **不得用 LODBounds**，父簇的组球可覆盖整棵树），WPO 启用时 BoxExtent += LocalWPOExtent
     * （NaniteClusterCulling.usf:168-169、:459-465）。
     */
    private cullBounds(
        center: Node,
        extent: Node,
        uvpRows: Node[],
        prevUvpRows: Node[] | null,
        hz: HzbReader,
        expand: Node | null = null,
        viewId: Node | null = null
    ): { visible: Node; crossesNear: Node; crossesFar: Node; occluded: Node } {
        // UE Bounds.BoxExtent += LocalWPOExtent，只在 WPO 启用时（NaniteClusterCulling.usf:459-465）：
        // 各轴加同一个最大分量（保守包含逐轴外扩的盒）
        const half: Node = (expand ? extent.add(expand) : extent).toVar();
        const flag = (b: Node): Node => select(b, uint(1), uint(0));
        // 本行视图的剔除参数（views 表，GetNaniteView）：多视图合批时同一次派发里逐行视图不同
        const vid = (viewId ?? uint(0)).toVar();
        const vClipA = this.viewField(vid, VIEW_CLIP_A).toVar();
        const vClipB = this.viewField(vid, VIEW_CLIP_B).toVar();
        const vNearClip = this.viewField(vid, VIEW_NEAR_CLIP).toVar();
        const vOrtho = this.viewField(vid, VIEW_ORTHO).toVar();
        const vPrevA = this.viewField(vid, VIEW_HZB_DEPTH_A).toVar();
        const vPrevB = this.viewField(vid, VIEW_HZB_DEPTH_B).toVar();
        const vPrevOrtho = this.viewField(vid, VIEW_HZB_ORTHO).toVar();
        // ---- Frustum()：当前帧 ----
        const rectMin = vec3(0.0).toVar();
        const rectMax = vec3(0.0).toVar();
        const nearDistance = float(0.0).toVar();
        const visible = uint(0).toVar();
        const crossesNear = uint(0).toVar();
        const crossesFar = uint(0).toVar();
        If(vOrtho.greaterThan(0.5).or(vNearClip.lessThan(0.5)), () => {
            const cull = this.boxCullFrustumOrtho(center, half, uvpRows, vNearClip, false);
            // 盒最近点的视轴距离：clip.z = clipA·W + clipB ⟹ W = (clip.z − clipB) / clipA，取 z 两端点里 W 小的
            const w0 = cull.rectMin.z.sub(vClipB).div(vClipA);
            const w1 = cull.rectMax.z.sub(vClipB).div(vClipA);
            nearDistance.assign(min(w0, w1));
            rectMin.assign(cull.rectMin);
            rectMax.assign(cull.rectMax);
            visible.assign(flag(cull.visible));
            crossesNear.assign(flag(cull.crossesNear));
            crossesFar.assign(flag(cull.crossesFar));
        }).Else(() => {
            const cull = this.boxCullFrustum(center, half, uvpRows, vClipA, vClipB, false);
            nearDistance.assign(cull.minW);
            rectMin.assign(cull.rectMin);
            rectMax.assign(cull.rectMax);
            visible.assign(flag(cull.visible));
            crossesNear.assign(flag(cull.crossesNear));
            crossesFar.assign(flag(cull.crossesFar));
        });
        // ---- HZB()：当前帧矩形；bIsVisible = bIsVisible && Rect.bOverlapsPixelCenter ----
        const rect = this.getScreenRect(rectMin, rectMax);
        visible.assign(
            flag(
                visible
                    .equal(uint(1))
                    .and(g_uSkipPixelCenter.greaterThan(0.5).or(rect.overlapsPixelCenter))
            )
        );
        // ---- 遮挡判定（bViewHZB = 主遍读的那座金字塔存在）----
        const occluded = uint(0).toVar();
        If(visible.equal(uint(1)).and(this.m_shared.uOcclusion.greaterThan(0.5)), () => {
            if (prevUvpRows) {
                // 主遍：上一帧视图。bPrevIsOrtho = IsOrthoProjection(NaniteView.PrevViewToClip)；
                // 分派同 BoxCullFrustum：bIsOrtho || !bNearClip。深度约定取本行视图 HZB 槽建成时的值
                // （views 表；旧实现读激活槽的共享 uniform——多视图下激活槽只对应一个级联）
                const prevClipA = vPrevA.negate();
                const prevClipB = vPrevB;
                const pMin = vec3(0.0).toVar();
                const pMax = vec3(0.0).toVar();
                const pNear = float(0.0).toVar();
                const pVisible = uint(0).toVar();
                const pCrossesNear = uint(0).toVar();
                If(vPrevOrtho.greaterThan(0.5).or(vNearClip.lessThan(0.5)), () => {
                    const cull = this.boxCullFrustumOrtho(
                        center,
                        half,
                        prevUvpRows,
                        vNearClip,
                        true
                    );
                    pNear.assign(
                        min(
                            cull.rectMin.z.sub(prevClipB).div(prevClipA),
                            cull.rectMax.z.sub(prevClipB).div(prevClipA)
                        )
                    );
                    pMin.assign(cull.rectMin);
                    pMax.assign(cull.rectMax);
                    pVisible.assign(flag(cull.visible));
                    pCrossesNear.assign(flag(cull.crossesNear));
                }).Else(() => {
                    const cull = this.boxCullFrustum(
                        center,
                        half,
                        prevUvpRows,
                        prevClipA,
                        prevClipB,
                        true
                    );
                    pNear.assign(cull.minW);
                    pMin.assign(cull.rectMin);
                    pMax.assign(cull.rectMax);
                    pVisible.assign(flag(cull.visible));
                    pCrossesNear.assign(flag(cull.crossesNear));
                });
                If(pVisible.equal(uint(1)).and(pCrossesNear.equal(uint(0))), () => {
                    const prevRect = this.getScreenRect(pMin, pMax);
                    occluded.assign(flag(this.hzbVisible(prevRect, pNear, hz).not()));
                });
            } else {
                // 后遍：当前帧矩形对帧中 HZB（Rect = GetScreenRect(HZBRect, FrustumCull, 4)）
                If(crossesNear.equal(uint(0)), () => {
                    occluded.assign(flag(this.hzbVisible(rect, nearDistance, hz).not()));
                });
            }
        });
        return {
            visible: visible.equal(uint(1)),
            crossesNear: crossesNear.equal(uint(1)),
            crossesFar: crossesFar.equal(uint(1)),
            occluded: occluded.equal(uint(1))
        };
    }

    /** 实例表读取：instBase 为该实例在表中的首下标节点，offset 为字段偏移（float 下标） */
    private instanceField(instBase: Node, offset: number): Node {
        return this.m_instanceTable.element(instBase.add(uint(offset)));
    }

    /** views 表读取（GetNaniteView）：viewId 为该行的视图号节点，offset 为字段偏移 */
    private viewField(viewId: Node, offset: number): Node {
        return this.m_views.element(viewId.mul(uint(VIEW_STRIDE)).add(uint(offset)));
    }

    /**
     * UE ProgrammableRasterDistanceInternal 的 WPO 开关（NaniteCullingCommon.ush:486-505）：
     *   bEnableWPO = bEvaluateWPO && bIsVisible;
     *   if (bEnableWPO && bWPODisableDist) bEnableWPO = InstanceDrawDistSq < InstanceWPODisableDistanceSquared;
     * 实例级视锥剔除在上游（CPU）已完成，bIsVisible 恒真；距离² 与上限²（−1 = 不求值 / +∞ = 不按
     * 距离关闭）由 prepareInstances 在 CPU 侧算好写进实例表。外扩量不按开关门控，由调用方按 on 选用。
     */
    private wpoSwitch(instBase: Node): { on: Node; extent: Node } | null {
        if (!this.m_hasWpo) {
            return null;
        }
        const limit = this.instanceField(instBase, INSTANCE_WPO_LIMIT_SQ).toVar();
        const on = limit
            .greaterThanEqual(float(0))
            .and(this.instanceField(instBase, INSTANCE_WPO_DISTANCE_SQ).lessThan(limit));
        const extent = vec3(
            this.instanceField(instBase, INSTANCE_WPO_EXTENT),
            this.instanceField(instBase, INSTANCE_WPO_EXTENT + 1),
            this.instanceField(instBase, INSTANCE_WPO_EXTENT + 2)
        ).toVar();
        return { on: select(on, uint(1), uint(0)).toVar(), extent };
    }

    /**
     * 节点访问门（UE ShouldVisitChild → ProcessCluster 的分派）的构建器：主遍（CULLING_PASS_OCCLUSION_MAIN）
     * 与后遍（CULLING_PASS_OCCLUSION_POST）共用同一套门，差别只在 HZB 金字塔（上一帧场景深度 / 帧中由主遍
     * 光栅深度建成的 PreviousOccluderHZB）与被遮挡节点的处置（主遍记入候选、后遍丢弃）。
     * 返回 visitNode(c)：页可用性 → 组级/簇级 LOD 门（ShouldVisitChildInternal）→ 叶簇走 emit
     * （ProcessCluster：Frustum + HZB + 硬件路由 + EmitVisibleCluster）；内部节点先过节点级 Frustum + HZB
     * 再把生成组的全部子簇下推到调用方的栈（stackBase / sp）。
     */
    private buildVisitor(v: {
        instBase: Node;
        k: Node;
        target: Node;
        uvpRows: Node[];
        /** 上一帧视图的 LocalToClip 列向量（主遍遮挡判定用；后遍 = null：只测当前帧） */
        prevUvpRows: Node[] | null;
        maskBase: Node;
        /** 深度优先模式：线程私有栈（队列模式不传，改由 pushChild 入队） */
        stackBase?: Node;
        sp?: Node;
        /**
         * 候选队列模式（UE NodeAndClusterCull）：子节点经 atomicMax 认领后交给本回调入队。
         * 不传 = 旧深度优先：认领后压进线程私有栈。
         */
        pushChild?: (child: Node) => void;
        /** 该遍读取的金字塔（主遍 = 激活槽的上一帧深度；后遍 = 帧中金字塔） */
        hz: HzbReader;
        onOccluded: ((c: Node) => void) | null;
        /** WPO 开关与外扩量（UE 候选节点的 NANITE_CULLING_FLAG_ENABLE_WPO + LocalWPOExtent）；null = 资产无 WPO */
        wpo: { on: Node; extent: Node } | null;
    }): (c: Node) => void {
        // Bounds.BoxExtent += LocalWPOExtent，只在 bEnableWPO 时（NaniteClusterCulling.usf:459-469）
        const wpoExpand = v.wpo
            ? select(
                  v.wpo.on.greaterThan(uint(0)),
                  max(max(v.wpo.extent.x, v.wpo.extent.y), v.wpo.extent.z),
                  float(0)
              ).toVar()
            : null;
        // 根候选节点带 ENABLE_WPO 时子簇继承（NaniteInstanceCulling.usf:429-432、NaniteClusterCulling.usf:612/:627）
        const wpoFlag = v.wpo
            ? select(
                  v.wpo.on.greaterThan(uint(0)),
                  uint(NANITE_CULLING_FLAG.ENABLE_WPO),
                  uint(0)
              ).toVar()
            : uint(0);
        const counter = this.m_counter;
        const mask = this.m_mask;
        const visible = this.m_visible;
        const u = this.m_uints;
        const f = this.m_floats;
        const M = this.m_materialCount;
        const layout = this.layout;
        const n = layout.clusterCount;
        const maxVisibleClusters = layout.maxVisibleClusters;
        const uConsumer = layout.uConsumer;
        const uAvail = layout.uAvail;
        const uGroupResident = layout.uGroupResident;
        const uGroupSpan = layout.uGroupSpan;
        const uGroupChildOff = layout.uGroupChildOff;
        const uGroupChildren = layout.uGroupChildren;
        const fLodError = layout.fLodError;
        const fBounds = layout.fBounds;
        const fNode = layout.fNode;
        const fGroupLodBounds = layout.fGroupLodBounds;
        const fGroupLodError = layout.fGroupLodError;
        const fEdgeLen = layout.fEdgeLen;
        const instBase = v.instBase;
        const k = v.k;
        const target = v.target;
        const uvpRows = v.uvpRows;
        const maskBase = v.maskBase;
        const sp = v.sp;
        const stackBase = v.stackBase;
        // 实例号 = 实例表下标 / 步长（可见簇记录打包用）
        const inst = instBase.div(uint(INSTANCE_STRIDE));
        // 本行所属视图（GetNaniteView）：views 表行号，cullBounds / 发射记录共用
        const viewId = uint(this.instField(instBase, INSTANCE_VIEWID)).toVar();
        /**
         * 发射一个割叶簇 —— UE ProcessCluster（NaniteClusterCulling.usf:722-965）：
         *   Frustum + HZB（cullBounds；bNeedsClipping = 碰近/远平面）
         *   → 主遍被遮挡：记入被遮挡候选，本遍不发射（两遍遮挡）
         *   → 硬件路由 bUseHWRaster（SmallEnoughToDraw :308；LOD 判定本身已由遍历按同一
         *     判式完成——走到这里的簇 = bSmallEnoughToDraw 或流式叶簇）
         *   → bUseHWRaster |= bNeedsClipping（:860）→ EmitVisibleCluster。
         * 仅属主线程会走到（visited 抢占保证），状态写入无竞争。
         */
        const emit = (c: Node) => {
            // ClusterBounds = InitNodeCullingBounds(InstanceData, Cluster)：UE 取
            // Cluster.BoxBoundsCenter/Extent（自身几何盒）。本仓 = 顶点重建的同一精确盒
            // （{@link boxAt}）——**不能用 LODBounds**：父簇的 LODBounds 是生成组的组球
            // （可覆盖整棵树），会让局部遮挡剔除恒不生效。
            const boxIndex: Node = c.mul(uint(CULL_BOX_FLOATS)).add(uint(fBounds));
            const own = this.boxAt(boxIndex);
            const cull = this.cullBounds(
                own.center,
                own.extent,
                uvpRows,
                v.prevUvpRows,
                v.hz,
                wpoExpand,
                viewId
            );
            atomicStore(mask.element(maskBase.add(c)), uint(CLUSTER_STATE.inCut));
            If(cull.visible, () => {
                atomicStore(mask.element(maskBase.add(c)), uint(CLUSTER_STATE.frustumVisible));
                // 主遍（CULLING_PASS_OCCLUSION_MAIN）：被遮挡的簇记入被遮挡候选（后遍重测），本遍不发射；
                // 后遍（OCCLUSION_POST）被遮挡 = 直接丢弃
                If(cull.occluded, () => {
                    if (v.onOccluded) v.onOccluded(c);
                }).Else(() => {
                    atomicStore(mask.element(maskBase.add(c)), uint(CLUSTER_STATE.drawn));
                    atomicAdd(counter.element(uint(M)), uint(1));
                    // bUseHWRaster：SmallEnoughToDraw（NaniteClusterCulling.usf:297-308）
                    //   HWEdgeScale = NonUniformScale.w · NodeMaxDeformScale(=1)
                    //   bUseHWRaster |= ProjectedEdgeScale < HWEdgeScale · |EdgeLength| · LODScaleHW
                    //   （UE 传入的是 Bounds.Sphere = Cluster.LODBounds，不是剔除盒）
                    const lod = this.sphereAt(c.mul(uint(4)));
                    const useHW = this.projectedEdgeScaleMin(
                        lod.center,
                        lod.radius,
                        instBase
                    ).lessThan(
                        this.instField(instBase, INSTANCE_MAXSCALE)
                            .mul(f.element(c.add(uint(fEdgeLen))))
                            .mul(k.div(this.m_uHwPx))
                    );
                    // bUseHWRaster |= Cull.bNeedsClipping；bNeedsClipping = bCrossesNearPlane || bCrossesFarPlane；
                    // FORCE_HW_RASTER 时 bUseHWRaster 恒 true
                    const useHWRaster = this.m_uForceHW
                        .greaterThan(0.5)
                        .or(useHW)
                        .or(cull.crossesNear)
                        .or(cull.crossesFar);
                    // EmitVisibleCluster（NaniteClusterCulling.usf:688-720）：软件簇自底向上
                    // （VisibleClustersArgsSWHW[0] 计数），硬件簇自顶向下（[HWClusterCounterIndex] 计数），
                    // 同一缓冲；越界检查后 StoreVisibleCluster。
                    const isHardware = useHWRaster.toVar();
                    const visibleOffset = atomicAdd(
                        counter.element(
                            uint(M).add(
                                select(
                                    isHardware,
                                    uint(COUNTER_VISIBLE_HW),
                                    uint(COUNTER_VISIBLE_SW)
                                )
                            )
                        ),
                        uint(1)
                    );
                    If(visibleOffset.lessThan(uint(maxVisibleClusters)), () => {
                        // HW clusters written from the top
                        const slot = select(
                            isHardware,
                            maxVisibleClusters.sub(uint(1)).sub(visibleOffset),
                            visibleOffset
                        );
                        const vb = slot.mul(uint(VISIBLE_CLUSTER_DWORDS));
                        // PackVisibleCluster（NaniteDataDecode.ush:369-382；非扩展 2 dword，
                        // 位序 Flags(5) / ViewId(12) / InstanceId(24) / ClusterRef(23)，
                        // 展开 = NaniteVisibleCluster.ts packVisibleClusterWords）。候选簇恒带
                        // TEST_LOD（StoreCluster，NaniteClusterCulling.usf:627）；单视图 ViewId = 0。
                        // TSL 的 or/and 是逻辑运算符，位或必须是 bitOr
                        const flags = uint(NANITE_CULLING_FLAG.TEST_LOD)
                            .bitOr(select(isHardware, uint(NANITE_CULLING_FLAG.USE_HW), uint(0)))
                            .bitOr(wpoFlag);
                        visible.element(vb).assign(
                            flags
                                // ViewId(12 位)：记录自带视图（UE FVisibleCluster.ViewId；
                                // 多视图合批的分箱/光栅按它取各自视图）
                                .bitOr(viewId.bitAnd(uint(0xfff)).shiftLeft(uint(5)))
                                .bitOr(inst.bitAnd(uint(0x7fff)).shiftLeft(uint(17)))
                        );
                        visible
                            .element(vb.add(uint(1)))
                            .assign(inst.shiftRight(uint(15)).bitOr(c.shiftLeft(uint(9))));
                    });
                });
            });
        };

        // ---- 从给定簇深度优先下探到割叶（UE ShouldVisitChildInternal）----
        /**
         * 一个节点的访问门（UE ShouldVisitChild → ProcessCluster 的分派）：页可用性 → 组级/簇级
         * LOD 门（ShouldVisitChildInternal）→ 叶簇走 emit（ProcessCluster：Frustum + HZB + 发射）；
         * 内部节点先过节点级 Frustum + HZB 再下推生成组的全部子簇。主遍与后遍（两遍遮挡）共用，
         * 差异只在 emit / 节点级剔除所用的是哪座 HZB 金字塔与被遮挡时的处置（ctx）。
         */
        const visitNode = (c: Node) => {
            // 页可用位门控
            If(u.element(c.add(uint(uAvail))).equal(uint(1)), () => {
                If(true, () => {
                    const gen = u.element(c);
                    const noGen = gen.equal(uint(NONE));
                    const genIdx = select(noGen, uint(0), gen);
                    const unresolved = noGen
                        .not()
                        .and(
                            u
                                .element(genIdx.add(uint(uGroupResident)))
                                .lessThan(u.element(genIdx.add(uint(uGroupSpan))))
                        );
                    // 消费者组够细时父簇在割里：整棵子树剪枝
                    const noGroup = u.element(c.add(uint(uConsumer))).equal(uint(NONE));
                    const g = select(noGroup, uint(0), u.element(c.add(uint(uConsumer))));
                    const group = this.sphereAt(g.mul(uint(4)).add(uint(fGroupLodBounds)));
                    // 阈值 = LODScale · UniformScale · MaxParentLODError（ShouldVisitChildInternal :269）：
                    // ProjectedEdgeScales.x <= 阈值 ⟺ 下探
                    const coarse = noGroup.or(
                        this.screenError(
                            f.element(g.add(uint(fGroupLodError))),
                            group.center,
                            group.radius,
                            instBase,
                            k
                        ).greaterThan(target)
                    );
                    If(coarse, () => {
                        const { center, radius } = this.sphereAt(c.mul(uint(4)));
                        const fine = this.screenError(
                            f.element(c.add(uint(fLodError))),
                            center,
                            radius,
                            instBase,
                            k
                        )
                            .lessThanEqual(target)
                            .or(noGen)
                            .or(unresolved);
                        If(fine, () => {
                            emit(c);
                        }).Else(() => {
                            // 太粗：内部节点。UE ShouldVisitChild 的节点级 Frustum + HZB
                            // （NaniteClusterCulling.usf:478-517）：可见才下探；主遍被遮挡
                            // （bWasOccluded && bLoaded，:501-505）→ 主遍记入被遮挡候选、本遍不下推
                            // （子页未全加载时 fine 已兜底为叶簇，走到这里 noGen / unresolved 均为假）。
                            // 节点的剔除盒同样在 WPO 启用时外扩（:459-465 bExpandWPOBounds）。
                            // 剔除体取节点盒 = 该簇生成组全部子簇盒的并集（UE：
                            // HierarchyNodeSlice.BoxBoundsCenter/Extent，InitNodeCullingBounds），
                            // 上面 fine 的 LOD 判据仍用 LODBounds。
                            const nodeBoxIndex: Node = c
                                .mul(uint(CULL_BOX_FLOATS))
                                .add(uint(fNode));
                            const ownNode = this.boxAt(nodeBoxIndex);
                            const node = this.cullBounds(
                                ownNode.center,
                                ownNode.extent,
                                uvpRows,
                                v.prevUvpRows,
                                v.hz,
                                wpoExpand,
                                viewId
                            );
                            If(node.visible, () => {
                                If(node.occluded, () => {
                                    if (v.onOccluded) v.onOccluded(c);
                                }).Else(() => {
                                    const off = u.element(genIdx.add(uint(uGroupChildOff)));
                                    const end = u.element(
                                        genIdx.add(uint(uGroupChildOff)).add(uint(1))
                                    );
                                    Loop({ name: "push", end: end.sub(off) }, ({ push }) => {
                                        const child = u.element(
                                            uint(uGroupChildren).add(off).add(push)
                                        );
                                        // 入栈/入队即认领：atomicMax 返回旧值，恰一线程拿到 0，
                                        // 重复入栈从源头消失。队列模式无栈深上限，直接认领后入队
                                        // （容量 = 行数 × 簇数，每个 (实例, 簇) 至多一次，不会溢出）；
                                        // 深度优先模式栈满先检查、不认领（宁可少画一层不写穿邻段）。
                                        if (v.pushChild) {
                                            const prevC = atomicMax(
                                                mask.element(maskBase.add(child)),
                                                uint(CLUSTER_STATE.visited)
                                            );
                                            If(prevC.equal(uint(0)), () => {
                                                v.pushChild!(child);
                                            });
                                        } else {
                                            const sp = v.sp!;
                                            const stackBase = v.stackBase!;
                                            If(sp.lessThan(uint(SUBSTACK)), () => {
                                                const prevC = atomicMax(
                                                    mask.element(maskBase.add(child)),
                                                    uint(CLUSTER_STATE.visited)
                                                );
                                                If(prevC.equal(uint(0)), () => {
                                                    atomicStore(
                                                        counter.element(stackBase.add(sp)),
                                                        child
                                                    );
                                                    sp.addAssign(uint(1));
                                                });
                                            });
                                        }
                                    });
                                });
                            });
                        });
                    });
                });
            });
        };
        return visitNode;
    }

    /**
     * UE GetScreenRect（NaniteHZBCull.ush:69-105；非多视图：HZBRect = int4(0, 0, ViewRect.z − ViewRect.x,
     * ViewRect.w − ViewRect.y)，NaniteCullingCommon.ush:596-599）：
     *   RectUV = saturate( float4( CullRectMin.xy, CullRectMax.xy ) * float2(0.5, -0.5).xyxy + 0.5 ).xwzy;
     *   Rect.Pixels = int4( RectUV * ViewSize.xyxy + ViewRect.xyxy + float4(0.5f, 0.5f, -0.5f, -0.5f) );
     *   Rect.Pixels.xy = max( Rect.Pixels.xy, ViewRect.xy );
     *   Rect.Pixels.zw = min( Rect.Pixels.zw, ViewRect.zw - 1 );
     *   Rect.bOverlapsPixelCenter = all( Rect.Pixels.zw >= Rect.Pixels.xy );
     *   Rect.HZBTexels = int4( Rect.Pixels.xy, max( Rect.Pixels.xy, Rect.Pixels.zw ) ) >> 1;   // HZB mip 0 = 半分辨率
     *   Rect.HZBLevel = MipLevelForRect( Rect.HZBTexels, DesiredFootprintPixels );
     *   Rect.HZBTexels >>= Rect.HZBLevel;
     * 只把像素中心被矩形盖住的像素算进覆盖（中心采样光栅）。.xwzy 把 (min.x′, min.y′, max.x′, max.y′) 重排成
     * (min.x′, max.y′, max.x′, min.y′)，所以 Rect.Pixels = (左, 上, 右, 下)（含端点）。本仓 ViewRect =
     * (0, 0, 视图宽, 视图高)；HZB 最细一级的格子 = HZB_BASE_TILE 像素（UE 是 2），右移位数随之。
     */
    private getScreenRect(rectMin: Node, rectMax: Node): ScreenRect {
        const size = this.m_uViewSize;
        const uv = clamp(
            vec4(rectMin.x, rectMin.y, rectMax.x, rectMax.y)
                .mul(vec4(0.5, -0.5, 0.5, -0.5))
                .add(vec4(0.5)),
            0.0,
            1.0
        );
        // .xwzy = (min.x', max.y', max.x', min.y')：y 已翻成行方向（行 0 = 顶部，max.y 是最上一行）
        // Rect.Pixels = (左, 上, 右, 下)
        const pixels = ivec4(
            uv.x.mul(size.x).add(0.5),
            uv.w.mul(size.y).add(0.5),
            uv.z.mul(size.x).sub(0.5),
            uv.y.mul(size.y).sub(0.5)
        ).toVar();
        const x0 = max(pixels.x, int(0)).toVar();
        const y0 = max(pixels.y, int(0)).toVar();
        const x1 = min(pixels.z, int(size.x).sub(int(1))).toVar();
        const y1 = min(pixels.w, int(size.y).sub(int(1))).toVar();
        const overlapsPixelCenter = x1.greaterThanEqual(x0).and(y1.greaterThanEqual(y0)).toVar();
        const shift = Math.round(Math.log2(HZB_BASE_TILE));
        const texels = ivec4(
            x0.shiftRight(uint(shift)),
            y0.shiftRight(uint(shift)),
            max(x0, x1).shiftRight(uint(shift)),
            max(y0, y1).shiftRight(uint(shift))
        ).toVar();
        const level = this.mipLevelForRect(texels);
        texels.assign(
            ivec4(
                texels.x.shiftRight(uint(level)),
                texels.y.shiftRight(uint(level)),
                texels.z.shiftRight(uint(level)),
                texels.w.shiftRight(uint(level))
            )
        );
        return { overlapsPixelCenter, texels, level };
    }

    /**
     * UE MipLevelForRect（NaniteHZBCull.ush:42-66）：选出能用 DesiredFootprintPixels = 4 个纹素盖住整条矩形的
     * 最低一级。
     *   int2 MipLevelXY = firstbithigh( RectPixels.zw - RectPixels.xy );
     *   int MipLevel = max( max( MipLevelXY.x, MipLevelXY.y ) - MipOffset, 0 );      // MipOffset = log2(4) − 1 = 1
     *   MipLevel += any( ( RectPixels.zw >> MipLevel ) - ( RectPixels.xy >> MipLevel ) > MaxPixelOffset ) ? 1 : 0;
     *                                                                                   // MaxPixelOffset = 4 − 1 = 3
     * firstbithigh(x) = 31 − countLeadingZeros(x)（x = 0 时 = −1：n = 1 的情形）。
     */
    private mipLevelForRect(texels: Node): Node {
        const firstBitHigh = (v: Node): Node => int(uint(31).sub(countLeadingZeros(uint(v))));
        // int2 MipLevelXY
        const mipLevelXY = max(
            firstBitHigh(texels.z.sub(texels.x)),
            firstBitHigh(texels.w.sub(texels.y))
        ).toVar();
        const level = max(mipLevelXY.sub(int(1)), int(0)).toVar();
        const spanX = texels.z.shiftRight(uint(level)).sub(texels.x.shiftRight(uint(level)));
        const spanY = texels.w.shiftRight(uint(level)).sub(texels.y.shiftRight(uint(level)));
        level.addAssign(
            select(
                spanX
                    .greaterThan(int(HZB_FOOTPRINT - 1))
                    .or(spanY.greaterThan(int(HZB_FOOTPRINT - 1))),
                int(1),
                int(0)
            )
        );
        return level;
    }

    /**
     * UE GetMinDepthFromHZB(Rect, bSample4x4 = true) + IsVisibleHZB（NaniteHZBCull.ush:112-201；COMPILER_SUPPORTS_
     * GATHER_LOD_RED = 0 的逐采样分支 :167-183、:195-201）：
     *   所选级上的足迹 = 纹素 x ∈ [x0, min(x0 + 3, x1)]、y ∈ [y0, min(y0 + 3, y1)]，取全部纹素的最小设备深度
     *   （reversed-Z = 最远表面）；visible ⟺ Rect.Depth >= MinDepth（盒最近点不比足迹里最远的表面更远）。
     * 本仓金字塔存的是视轴距离 W（BuildHZBFurthest 的 furthest），同一投影下与设备深度单调对应：
     * 足迹取最大 W，visible ⟺ W_near <= W_farthest。
     */
    private hzbVisible(rect: ScreenRect, nearDistance: Node, hz: HzbReader): Node {
        // 级几何查表：槽开头 (w, h, base) × 级数
        const entry = rect.level.mul(int(3));
        const gridW = int(hz(entry)).toVar();
        const base = int(hz(entry.add(int(2)))).toVar();
        const x0 = rect.texels.x.toVar();
        const y0 = rect.texels.y.toVar();
        const x1 = min(rect.texels.z, x0.add(int(HZB_FOOTPRINT - 1))).toVar();
        const y1 = min(rect.texels.w, y0.add(int(HZB_FOOTPRINT - 1))).toVar();
        const farthest = float(0.0).toVar();
        Loop({ name: "y", start: int(0), end: y1.sub(y0).add(int(1)), type: "int" }, ({ y }) => {
            Loop(
                { name: "x", start: int(0), end: x1.sub(x0).add(int(1)), type: "int" },
                ({ x }) => {
                    farthest.assign(
                        max(farthest, hz(base.add(y0.add(y).mul(gridW)).add(x0.add(x))))
                    );
                }
            );
        });
        return nearDistance.lessThanEqual(farthest);
    }

    /** 打包 float 缓冲里 index 起连续 6 个 float = 剔除盒中心 xyz + 半长 xyz（UE BoxBoundsCenter / BoxBoundsExtent） */
    private boxAt(index: Node): { center: Node; extent: Node } {
        const f = this.m_floats;
        const component = (k: number): Node => {
            const offset: Node = index.add(uint(k));
            return f.element(offset);
        };
        return {
            center: vec3(component(0), component(1), component(2)),
            extent: vec3(component(3), component(4), component(5))
        };
    }

    /**
     * 割内核实际使用的簇剔除盒（单元测试 / CPU 复算的输入）：`[中心 xyz, 半长 xyz]`。
     * 页已就绪的簇 = 顶点重建的精确盒；其余 = 容器存储球的立方体占位（不会被判定）。
     */
    cullBoxFor(cluster: number): ArrayLike<number> {
        return this.m_cullBox.subarray(
            cluster * CULL_BOX_FLOATS,
            cluster * CULL_BOX_FLOATS + CULL_BOX_FLOATS
        );
    }

    /**
     * 割内核在"是否下探"时使用的节点盒（`[中心 xyz, 半长 xyz]`）：该簇整棵子树里已派生部分的
     * 并集；子树里还没有已派生部分时仍是占位。
     */
    nodeCullBoxFor(cluster: number): ArrayLike<number> {
        return this.m_nodeBox.subarray(
            cluster * CULL_BOX_FLOATS,
            cluster * CULL_BOX_FLOATS + CULL_BOX_FLOATS
        );
    }

    /** 该簇的节点盒是否已写出（子树里有已派生部分即真） */
    nodeCullBoxWrittenFor(cluster: number): boolean {
        return this.m_nodeBoxWritten[cluster] === 1;
    }

    /** 该簇的剔除盒是否已从解码顶点重建（页就绪即真；页被淘汰后复位） */
    cullBoxDerivedFor(cluster: number): boolean {
        return this.m_boxDerived[cluster] === 1;
    }

    /** 打包 float 缓冲里 index 起连续 4 个 float = 球心 xyz + 半径 */
    private sphereAt(index: Node): { center: Node; radius: Node } {
        const f = this.m_floats;
        return {
            center: vec3(
                f.element(index),
                f.element(index.add(uint(1))),
                f.element(index.add(uint(2)))
            ),
            radius: f.element(index.add(uint(3)))
        };
    }

    /** Per-instance reset thread floor; must stay in sync with the reset kernel's perNode basis. */
    private resetNodeFloor(materialCount: number): number {
        return Math.max(
            materialCount + GpuCutPipeline.COUNTER_HEAD,
            this.binGroupCount * Math.max(BIN_META_STRIDE, RASTERIZER_ARG_COUNT)
        );
    }

    /**
     * 视图变化帧清零：计数头部、每簇状态、光栅组元数据（UE RasterGroupInit：ClusterOffset / SWCount /
     * HWCount = 0，NaniteRasterBinning.usf:65-70, 137-146）、各组参数、共享诊断。
     */
    private buildResetKernel(): ComputeNode {
        const M = this.m_materialCount;
        const head = M + GpuCutPipeline.COUNTER_HEAD;
        // 每实例清零槽数 = max(簇数, 与资产无关的下限)；簇数随资产，内核从 uniform 读（perNode）
        const perFloor = this.resetNodeFloor(M);
        const layout = this.layout;
        const perNode = max(layout.clusterCount, uint(perFloor));
        const counter = this.m_counter;
        const mask = this.m_mask;
        const binMeta = this.m_binMeta;
        const rasterArgs = this.m_rasterArgs;
        const binMetaPost = this.m_binMetaPost;
        const rasterArgsPost = this.m_rasterArgsPost;
        const instances = this.m_uInstances;
        const n = layout.clusterCount;
        const sharedDebug = this.m_shared.hzbDebug;
        return Fn(() => {
            const idx = instanceIndex;
            const inst = idx.div(perNode);
            const j = idx.mod(perNode);
            If(inst.lessThan(instances), () => {
                // 发射簇数 / 软件硬件可见簇计数 / 分箱区间分配器全部清零
                If(j.lessThan(uint(head)), () => {
                    atomicStore(counter.element(j), uint(0));
                });
                If(j.lessThan(uint(n)), () => {
                    atomicStore(mask.element(inst.mul(uint(n)).add(j)), uint(0));
                });
                If(j.lessThan(uint(this.binGroupCount * BIN_META_STRIDE)), () => {
                    atomicStore(binMeta.element(j), uint(0));
                });
                If(j.lessThan(uint(this.binGroupCount * RASTERIZER_ARG_COUNT)), () => {
                    atomicStore(rasterArgs.element(j), uint(0));
                    atomicStore(rasterArgsPost.element(j), uint(0));
                });
                If(j.lessThan(uint(this.binGroupCount * BIN_META_STRIDE)), () => {
                    atomicStore(binMetaPost.element(j), uint(0));
                });
            });
            // 共享诊断 [6][7] 在此清零（幂等：多 pipeline 的 reset 都清一次无害，但必须全部
            // 先于任何 main 派发——分阶段派发保证）
            If(inst.equal(uint(0)).and(j.equal(uint(0))), () => {
                atomicStore(sharedDebug.element(uint(6)), uint(0));
                atomicStore(sharedDebug.element(uint(7)), uint(0));
            });
        })().computeKernel([64, 1, 1]);
    }

    /**
     * UE CalculateSafeRasterizerArgs（NaniteClusterCulling.usf:988-1035）+ ClusterClassifyArgs：
     * 软件段 / 硬件段计数 → 分箱 COUNT / SCATTER 的间接派发参数 ((SW + HW) + 63) / 64。
     * 本仓可见簇缓冲容量 = 实例上限 × 簇数，每个 (实例, 簇) 至多发射一次，不会溢出，
     * UE 里"总量超过 MaxVisibleClusters 时裁掉重叠区间"的分支不会触发。
     */
    private buildSafeArgsKernel(): ComputeNode {
        const counter = this.m_counter;
        const M = this.m_materialCount;
        const classify = storage(this.classifyArgsAttr, "uint", 3);
        return Fn(() => {
            const sw = atomicLoad(counter.element(uint(M + COUNTER_VISIBLE_SW)));
            const hw = atomicLoad(counter.element(uint(M + COUNTER_VISIBLE_HW)));
            const total = min(sw.add(hw), uint(this.layout.maxVisibleClusters));
            classify.element(uint(0)).assign(total.add(uint(63)).div(uint(64)));
            classify.element(uint(1)).assign(uint(1));
            classify.element(uint(2)).assign(uint(1));
        })().compute(1);
    }

    /**
     * 后遍分箱的 ClusterOffset 偏移来源：快照当前可见簇计数 [SW, HW]。单视图写 mainCounts
     * （UE：主遍的 MainRasterizeArgsSWHW 留给后遍当 InClusterOffsetSWHW）；多视图写
     * postStarts[uPostView]（钩 v 前调用，钩 v 的分箱只吃此后新发射的记录）。必须在后遍
     * 剔除发射之前调用（1 线程）。
     */
    private buildCaptureMainCountsKernel(): ComputeNode {
        const counter = this.m_counter;
        const M = this.m_materialCount;
        const mainCounts = this.m_mainCounts;
        const postStarts = this.m_postStarts;
        const uPostView = this.uPostView;
        if (this.viewCount > 1) {
            return Fn(() => {
                const base = uPostView.mul(uint(2));
                atomicStore(
                    postStarts.element(base),
                    atomicLoad(counter.element(uint(M + COUNTER_VISIBLE_SW)))
                );
                atomicStore(
                    postStarts.element(base.add(uint(1))),
                    atomicLoad(counter.element(uint(M + COUNTER_VISIBLE_HW)))
                );
            })().compute(1);
        }
        return Fn(() => {
            mainCounts
                .element(uint(0))
                .assign(atomicLoad(counter.element(uint(M + COUNTER_VISIBLE_SW))));
            mainCounts
                .element(uint(1))
                .assign(atomicLoad(counter.element(uint(M + COUNTER_VISIBLE_HW))));
        })().compute(1);
    }

    /** 后遍分箱的每钩分配器清零：多视图钩 v 的 reserve 从 0 重新分配（各视图组区间独立；单视图幂等） */
    private buildResetPostAllocatorKernel(): ComputeNode {
        const counter = this.m_counter;
        const M = this.m_materialCount;
        return Fn(() => {
            atomicStore(counter.element(uint(M + COUNTER_POST_RANGE_ALLOCATOR)), uint(0));
        })().compute(1);
    }

    /** 后遍分箱的 COUNT / SCATTER 间接派发参数：线程组数 = (后遍新发射的记录数 + 63) / 64 */
    private buildSafeArgsPostKernel(): ComputeNode {
        const counter = this.m_counter;
        const M = this.m_materialCount;
        const classify = storage(this.classifyPostArgsAttr, "uint", 3);
        const mainCounts = this.m_mainCountsRead;
        const postStarts = this.m_postStartsRead;
        const uPostView = this.uPostView;
        const multi = this.viewCount > 1;
        return Fn(() => {
            const sw = atomicLoad(counter.element(uint(M + COUNTER_VISIBLE_SW)));
            const hw = atomicLoad(counter.element(uint(M + COUNTER_VISIBLE_HW)));
            const base = uPostView.mul(uint(2));
            const postRecords = multi
                ? sw
                      .add(hw)
                      .sub(postStarts.element(base))
                      .sub(postStarts.element(base.add(uint(1))))
                      .max(uint(0))
                : sw
                      .add(hw)
                      .sub(mainCounts.element(uint(0)))
                      .sub(mainCounts.element(uint(1)))
                      .max(uint(0));
            classify.element(uint(0)).assign(postRecords.add(uint(63)).div(uint(64)));
            classify.element(uint(1)).assign(uint(1));
            classify.element(uint(2)).assign(uint(1));
        })().compute(1);
    }

    /**
     * UE RasterBinBuild（NaniteRasterBinning.usf:519-804，非补丁路径）的 COUNT / SCATTER 两个置换：
     * 一线程一个可见簇——软件段在前（idx < SWCount），硬件段自顶向下
     * （VisibleClusterIndex = MaxVisibleClusters − 1 − idx，:624-627）。逐簇的材质区间 = 本仓
     * 簇的 run 表（簇的三角形按材质段连续）= UE 簇的材质区间表。
     *   COUNT   IncrementRasterGroupCount（:312-352）：每个材质区间给所在组的 SWCount / HWCount 加 1
     *   SCATTER AllocateRasterGroupCluster（:354-403）+ 写条目
     *           uint2(VisibleClusterIndex, (RasterBin << 16) | (RangeStart << 8) | RangeNum)（:489-490）
     * ExportRasterGroup（:406-494）把簇改判硬件的条件里，本仓适用的是"半透明只走硬件光栅"
     * （bTranslucent，:427-431）；光栅组 = 材质（单视图、每材质一个光栅程序）。
     * UE 用 wave 标量化把原子操作合成每 wave 一次；这里是逐线程 atomicAdd，分配结果等价。
     */
    private buildBinBuildKernel(
        mode: "count" | "scatter",
        t: BinningTargets,
        offsets: RecordOffsets | null
    ): ComputeNode {
        const counter = this.m_counter;
        const M = this.m_materialCount;
        const visible = this.m_visibleRead;
        const u = this.m_uints;
        const binMeta = t.binMeta;
        const rasterArgs = t.rasterArgs;
        const binData = t.binData;
        const uRunOffset = this.layout.uRunOffset;
        const uRunCount = this.layout.uRunCount;
        const uRuns = this.layout.uRuns;
        const uTriStart = this.layout.uTriStart;
        const blendMask = this.m_uBlendMask;
        const maxVisible = this.layout.maxVisibleClusters;
        const isCount = mode === "count";

        return Fn(() => {
            // 记录下标：主遍 = 线程号；后遍 = 起始偏移 + 线程号（按后遍记录数间接派发）
            const idx = offsets ? offsets.start().add(instanceIndex) : instanceIndex;
            const swCount = atomicLoad(counter.element(uint(M + COUNTER_VISIBLE_SW))).toVar();
            const hwCount = atomicLoad(counter.element(uint(M + COUNTER_VISIBLE_HW))).toVar();
            // 本套的段基数：主遍 0；后遍 = 主遍的 SW / HW 计数（记录各段接在主遍之后）
            const baseSW = offsets ? offsets.baseSW() : uint(0);
            const baseHW = offsets ? offsets.baseHW() : uint(0);
            const local = idx.sub(offsets ? offsets.start() : uint(0)).toVar();
            const localSW = swCount.sub(baseSW).toVar();
            // bSoftware = RelativeClusterIndex < SWClusterCount（段内局部下标 < 本套的软件段记录数）
            const bSoftware = local.lessThan(localSW).toVar();
            const relative = select(bSoftware, local, local.sub(localSW)).toVar();
            // 软件段自底向上：下标 = 软件基数 + 段内下标；硬件段自顶向下：下标 = (容量 − 1) − 硬件基数 − 段内下标
            const visibleIndex = select(
                bSoftware,
                baseSW.add(relative),
                maxVisible.sub(uint(1)).sub(baseHW).sub(relative)
            ).toVar();
            // 记录范围：主遍 = 全部可见簇；后遍 = 主遍计数之后追加的记录（UE ADD_CLUSTER_OFFSET，
            // InClusterOffsetSWHW = MainRasterizeArgsSWHW）。映射公式用【总】计数（swCount / hwCount 是后遍
            // 发射之后的总量），所以起始偏移之后的就是后遍新发射的记录
            const total = swCount.add(hwCount);
            If(idx.lessThan(total), () => {
                // GetVisibleCluster（UnpackVisibleCluster）
                const vb = visibleIndex.mul(uint(VISIBLE_CLUSTER_DWORDS));
                const d0 = visible.element(vb);
                const d1 = visible.element(vb.add(uint(1)));
                const c = d1.shiftRight(uint(9)).toVar();
                // 记录自带的视图号（d0 bits 5..16）：多视图合批按它把记录分进各自视图的组
                const recView = d0.shiftRight(uint(5)).bitAnd(uint(0xfff)).toVar();
                const runOffset = u.element(c.add(uint(uRunOffset))).toVar();
                const runCount = u.element(c.add(uint(uRunCount))).toVar();
                Loop(
                    { name: "range", start: uint(0), end: runCount, type: "uint" },
                    ({ range }) => {
                        const at = runOffset.add(range).mul(uint(3)).add(uint(uRuns));
                        // 组键 = 视图 × 材质（UE 组键按视图重映射，GetRemappedRasterBinFromIndex(NaniteView, …)）；
                        // 单视图 recView = 0 → 组号 = 材质号，与旧布局一致
                        const rasterBin = recView.mul(uint(M)).add(u.element(at)).toVar();
                        // TriRange（相对簇起点的三角形号）：run 的 srcStart / 3 − 簇区间起点
                        const rangeStart = u
                            .element(at.add(uint(1)))
                            .div(uint(3))
                            .sub(u.element(c.add(uint(uTriStart))))
                            .toVar();
                        const rangeNum = u
                            .element(at.add(uint(2)))
                            .div(uint(3))
                            .toVar();
                        // bTranslucent → bSoftware = false（该区间进所在组的硬件段）
                        const sw = bSoftware
                            .and(blendMask.shiftRight(rasterBin).bitAnd(uint(1)).equal(uint(0)))
                            .toVar();
                        if (isCount) {
                            // IncrementRasterGroupCount：组的 SWCount / HWCount += BatchCount(1)
                            atomicAdd(
                                binMeta.element(
                                    rasterBin
                                        .mul(uint(BIN_META_STRIDE))
                                        .add(select(sw, uint(1), uint(2)))
                                ),
                                uint(1)
                            );
                        } else {
                            // AllocateRasterGroupCluster
                            const groupBase = rasterBin.mul(uint(BIN_META_STRIDE));
                            // GetRasterGroupCount（NaniteRasterBinning.usf:72-75）读的是 atomic 计数
                            const groupCount = atomicLoad(
                                binMeta.element(groupBase.add(uint(1)))
                            ).toVar(); // GroupCount.x = SWCount
                            const alloc = atomicAdd(
                                rasterArgs.element(
                                    rasterBin
                                        .mul(uint(RASTERIZER_ARG_COUNT))
                                        .add(select(sw, uint(0), uint(ARGS_HW_COUNTER)))
                                ),
                                uint(1)
                            ).toVar();
                            // 软件段逆序写（"better z-test rejection for voxels and masked materials"），
                            // 硬件段接在软件段之后
                            const clusterOffset = select(
                                sw,
                                groupCount.sub(alloc).sub(uint(1)),
                                groupCount.add(alloc)
                            ).toVar();
                            // GetRasterGroupOffset（:83-91）
                            const dst = atomicLoad(binMeta.element(groupBase))
                                .add(clusterOffset)
                                .mul(uint(BIN_DATA_STRIDE))
                                .toVar();
                            binData.element(dst).assign(visibleIndex);
                            binData.element(dst.add(uint(1))).assign(
                                rasterBin
                                    .shiftLeft(uint(16))
                                    .bitOr(rangeStart.shiftLeft(uint(8)))
                                    .bitOr(rangeNum)
                            );
                        }
                    }
                );
            });
        })().computeKernel([64, 1, 1]);
    }

    /**
     * UE RasterGroupReserve（NaniteRasterBinning.usf:160-174）：每组的分箱区间
     * ClusterOffset = AllocateRasterGroupRange(SWCount + HWCount)（区间分配器原子累加），
     * 并把该组的参数清零（WriteRasterizerArgsSWHW(…, 0, 0)）。
     */
    private buildReserveKernel(t: BinningTargets): ComputeNode {
        const M = this.m_materialCount;
        const binGroups = this.binGroupCount;
        const counter = this.m_counter;
        const binMeta = t.binMeta;
        const rasterArgs = t.rasterArgs;
        return Fn(() => {
            const g = instanceIndex;
            If(g.lessThan(uint(binGroups)), () => {
                const base = g.mul(uint(BIN_META_STRIDE));
                const capacity = atomicLoad(binMeta.element(base.add(uint(1))))
                    .add(atomicLoad(binMeta.element(base.add(uint(2)))))
                    .toVar();
                const offset = atomicAdd(counter.element(uint(M + t.rangeAllocatorSlot)), capacity);
                atomicStore(binMeta.element(base), offset);
                Loop(
                    { name: "arg", start: uint(0), end: uint(RASTERIZER_ARG_COUNT), type: "uint" },
                    ({ arg }) => {
                        atomicStore(
                            rasterArgs.element(g.mul(uint(RASTERIZER_ARG_COUNT)).add(arg)),
                            uint(0)
                        );
                    }
                );
            });
        })().compute(binGroups);
    }

    /**
     * UE RasterGroupFinalize（NaniteRasterBinning.usf:181-239）：把组的计数裁剪到分箱缓冲容量
     * （ClampedSW / ClampedHW），写光栅派发参数（WriteRasterizerArgsSWHW：SW ThreadGroupCountX =
     * NumClustersSW，一组一个簇）与硬件绘制参数（HWRasterizeVS 的实例化绘制：每实例
     * NANITE_MAX_CLUSTER_TRIANGLES × 3 个顶点，instanceCount = NumClustersHW）。
     */
    /**
     * UE RasterGroupFinalize（NaniteRasterBinning.usf:181-220）：[numthreads(64, 1, 1)]，一线程一个光栅组、
     * 一次派发（RasterGroupIndex < RasterGroupCount）——此前按材质各派发一次单线程内核，与 UE 的单 pass
     * 结构不一致（阴影视图每个级联每个管线每遍多 2 次派发）。
     *   ClampedSW = min(Offset + SW, Max) − min(Offset, Max)；ClampedHW = min(Offset + SW + HW, Max) − min(Offset + SW, Max)
     *   OutRasterGroupMeta[g].SWCount / HWCount = 钳制后的计数；OutRasterGroupArgsSWHW[g].x = ClampedSW
     * 本仓软件光栅的间接派发参数每组一条独立缓冲：按组号分支写入。
     */
    private buildFinalizeKernel(t: BinningTargets): ComputeNode {
        const binMeta = t.binMeta;
        const hwDrawArgs = t.hwDrawArgs;
        const maxIndirections = this.layout.maxClusterIndirections;
        const binGroups = this.binGroupCount;
        return Fn(() => {
            const g = instanceIndex.toVar();
            If(g.lessThan(uint(binGroups)), () => {
                const base = g.mul(uint(BIN_META_STRIDE));
                const groupOffset = atomicLoad(binMeta.element(base));
                const sw = atomicLoad(binMeta.element(base.add(uint(1))));
                const hw = atomicLoad(binMeta.element(base.add(uint(2))));
                const swEnd = groupOffset.add(sw);
                const clampedSW = min(swEnd, uint(maxIndirections)).sub(
                    min(groupOffset, uint(maxIndirections))
                );
                const clampedHW = min(swEnd.add(hw), uint(maxIndirections)).sub(
                    min(swEnd, uint(maxIndirections))
                );
                atomicStore(binMeta.element(base.add(uint(1))), clampedSW);
                atomicStore(binMeta.element(base.add(uint(2))), clampedHW);
                // 硬件绘制参数（drawIndirect）：vertexCount, instanceCount, firstVertex, firstInstance
                const arg = g.mul(uint(RASTERIZER_ARG_COUNT));
                hwDrawArgs.element(arg).assign(uint(HW_VERTS_PER_CLUSTER));
                hwDrawArgs.element(arg.add(uint(1))).assign(clampedHW);
                hwDrawArgs.element(arg.add(uint(2))).assign(uint(0));
                hwDrawArgs.element(arg.add(uint(3))).assign(uint(0));
            });
        })().compute(binGroups);
    }

    /**
     * 软件光栅派发参数（[ClampedSW, 1, 1]）按视图拆内核：finalize 原来把全部组的 swDispatch
     * 间接缓冲逐一绑定（组 = 视图 × 材质，4 视图 × 3 材质 + 2 = 14 个 storage binding），
     * 超 WebGPU 每阶段 10 个的上限（实机 CreateBindGroupLayout 失败）。现在按视图再按
     * 8 组一块拆内核，只绑 1（binMeta）+ 本块派发缓冲；clampedSW 读 finalize 写回的 binMeta。
     */
    private buildSwDispatchViewKernel(
        view: number,
        t: BinningTargets,
        groupStart: number,
        groupCount: number
    ): ComputeNode {
        const binMeta = t.binMeta;
        const M = this.m_materialCount;
        const vBase = view * M;
        const dispatchNodes = t.swDispatch.slice(
            vBase + groupStart,
            vBase + groupStart + groupCount
        );
        return Fn(() => {
            const g = instanceIndex.toVar();
            If(g.lessThan(uint(groupCount)), () => {
                const group = uint(groupStart).add(g);
                const clamped = atomicLoad(
                    binMeta.element(uint(vBase).add(group).mul(uint(BIN_META_STRIDE)).add(uint(1)))
                );
                // 只绑定本块的派发缓冲：binMeta + 块 ≤ 9 个 storage binding
                for (let k = 0; k < groupCount; k++) {
                    If(g.equal(uint(k)), () => {
                        const dispatch = dispatchNodes[k];
                        dispatch.element(uint(0)).assign(clamped);
                        dispatch.element(uint(1)).assign(uint(1));
                        dispatch.element(uint(2)).assign(uint(1));
                    });
                }
            });
        })().compute(groupCount);
    }

    /**
     * UE NodeAndClusterCull 的节点内核（NaniteCullRaster.cpp:4500-4625；本仓走
     * "逐层间接派发"分支，等价于 UE 的 NodeCull_<level> + ClusterCull）：
     * 一线程一候选节点——从候选队列读出 (实例, 簇)，跑与旧 DFS 完全相同的访问门
     * （页可用性 → LOD 粗/细 → 叶簇 ProcessCluster 发射 / 内部节点 Frustum+HZB 后下推）。
     * 子簇经 atomicMax 认领后写入下一层队列（UE ShouldVisitChild 把子节点压入候选表）。
     * 判定公式（UE 原式）：
     *   ShouldVisitChildInternal（NaniteClusterCulling.usf:258-285）：
     *     下探 ⟺ ProjectedEdgeScales.x <= LODScale · UniformScale · MaxParentLODError
     *   叶簇发射 = SmallEnoughToDraw 的 bVisible（:299）或流式叶簇（无生成组 / 子页未全加载）。
     */
    private buildQueueNodeKernel(half: number): ComputeNode {
        const counter = this.m_counter;
        const occluded = this.m_occluded;
        const layout = this.layout;
        const maxVisibleClusters = layout.maxVisibleClusters;
        const n = layout.clusterCount;
        const M = this.m_materialCount;
        // 半区选择常量（层 L 读半区 L&1、写半区 (L+1)&1）：不依赖逐层改 uniform，
        // 所以两半区各编一个内核置换、全部层合进同一次 compute 提交
        const readSlot = uint(half);
        const writeSlot = uint(1 - half);
        const readBase = layout.queueEntries.mul(uint(half * 2));
        const writeBase = layout.queueEntries.mul(uint((1 - half) * 2));
        return Fn(() => {
            const idx = instanceIndex;
            const readCount = atomicLoad(
                this.m_candidates.element(uint(this.layout.countsBase).add(readSlot))
            );
            If(idx.lessThan(readCount), () => {
                const pairBase = readBase.add(idx.mul(uint(2))).toVar();
                const inst = atomicLoad(this.m_candidates.element(pairBase)).toVar();
                const cluster = atomicLoad(
                    this.m_candidates.element(pairBase.add(uint(1)))
                ).toVar();
                const instBase = inst.mul(uint(INSTANCE_STRIDE));
                const k = this.instField(instBase, INSTANCE_K);
                const target = this.instField(instBase, INSTANCE_TARGET);
                const uvpRows: Node[] = [];
                // 上一帧视图的 LocalToClip（PrevLocalToTranslatedWorld × PrevTranslatedWorldToClip）
                const prevUvpRows: Node[] = [];
                for (let r = 0; r < 4; r++) {
                    const o = INSTANCE_UVP + r * 4;
                    const p = INSTANCE_PREV_UVP + r * 4;
                    uvpRows.push(
                        vec4(
                            this.instField(instBase, o),
                            this.instField(instBase, o + 1),
                            this.instField(instBase, o + 2),
                            this.instField(instBase, o + 3)
                        )
                    );
                    prevUvpRows.push(
                        vec4(
                            this.instField(instBase, p),
                            this.instField(instBase, p + 1),
                            this.instField(instBase, p + 2),
                            this.instField(instBase, p + 3)
                        )
                    );
                }

                const maskBase = inst.mul(uint(n));

                const recordOccluded = (c: Node): void => {
                    const offset = atomicAdd(counter.element(uint(M + COUNTER_OCCLUDED)), uint(1));
                    If(offset.lessThan(uint(maxVisibleClusters)), () => {
                        atomicStore(occluded.element(offset), inst.shiftLeft(uint(24)).bitOr(c));
                    });
                };
                const rowViewId = uint(this.instField(instBase, INSTANCE_VIEWID)).toVar();
                const hzBase = this.viewField(rowViewId, VIEW_HZB_OFFSET).toVar();
                const visitNode = this.buildVisitor({
                    instBase,
                    k,
                    target,
                    uvpRows,
                    prevUvpRows,
                    maskBase,
                    pushChild: (child: Node) => {
                        const off = atomicAdd(
                            this.m_candidates.element(uint(this.layout.countsBase).add(writeSlot)),
                            uint(1)
                        ).toVar();
                        If(off.lessThan(uint(this.layout.queueEntries)), () => {
                            const base = writeBase.add(off.mul(uint(2))).toVar();
                            atomicStore(this.m_candidates.element(base), inst);
                            atomicStore(this.m_candidates.element(base.add(uint(1))), child);
                        });
                    },
                    hz: index => this.m_shared.hzb.element(hzBase.add(uint(index))),
                    onOccluded: recordOccluded,
                    wpo: this.wpoSwitch(instBase)
                });
                visitNode(cluster);
            });
        })().computeKernel([64, 1, 1]);
    }

    /** 1 线程：清候选队列两侧计数（每帧割集开头） */
    private buildQueueClearKernel(): ComputeNode {
        return Fn(() => {
            atomicStore(this.m_candidates.element(uint(this.layout.countsBase)), uint(0));
            atomicStore(
                this.m_candidates.element(uint(this.layout.countsBase).add(uint(1))),
                uint(0)
            );
        })().compute(1);
    }

    /**
     * 一线程一实例：根节点认领后写入候选队列半区 0（UE InstanceCulling 只产生候选根，
     * 页可用性/可见性判定留给节点内核——与 UE 一致）。
     */
    private buildQueueSeedKernel(): ComputeNode {
        const u = this.m_uints;
        const uInstances = this.m_uInstances;
        const uRoots = this.layout.uRoots;
        const rootCount = this.m_rootCount;
        const mask = this.m_mask;
        const layout = this.layout;
        const n = layout.clusterCount;
        const entries = layout.queueEntries;
        const push = (inst: Node, c: Node): void => {
            const prev = atomicMax(
                mask.element(inst.mul(uint(n)).add(c)),
                uint(CLUSTER_STATE.visited)
            );
            If(prev.equal(uint(0)), () => {
                const off = atomicAdd(
                    this.m_candidates.element(uint(this.layout.countsBase)),
                    uint(1)
                ).toVar();
                If(off.lessThan(uint(entries)), () => {
                    const base = off.mul(uint(2)).toVar();
                    atomicStore(this.m_candidates.element(base), inst);
                    atomicStore(this.m_candidates.element(base.add(uint(1))), c);
                });
            });
        };
        return Fn(() => {
            const inst = instanceIndex;
            If(inst.lessThan(uInstances), () => {
                if (rootCount === 1) {
                    push(inst, u.element(uint(uRoots)));
                } else {
                    for (let r = 0; r < rootCount; r++) {
                        push(inst, u.element(uint(uRoots).add(uint(r))));
                    }
                }
            });
        })().computeKernel([64, 1, 1]);
    }

    /**
     * 1 线程：把读侧计数换成下一层的间接派发参数 [ceil(count/64), 1, 1]，并清空另一侧计数。
     * 对应 UE InitNodeCullArgs 的 args ping-pong（NaniteCullRaster.cpp:4595-4605）。
     */
    private buildQueueArgsKernel(
        readSlot: number,
        writeSlot: number,
        args: IndirectStorageBufferAttribute
    ): ComputeNode {
        const counts = this.m_candidates;
        const base = this.layout.countsBase;
        const a = storage(args, "uint", 3);
        return Fn(() => {
            const c = atomicLoad(counts.element(uint(base).add(uint(readSlot))));
            a.element(uint(0)).assign(c.add(uint(63)).div(uint(64)));
            a.element(uint(1)).assign(uint(1));
            a.element(uint(2)).assign(uint(1));
            atomicStore(counts.element(uint(base).add(uint(writeSlot))), uint(0));
        })().compute(1);
    }

    /** 重建候选驱动割集的全部内核（HZB 共享缓冲重建时也要重绑） */
    private buildQueueKernels(): void {
        this.m_mainKernels.length = 0;
        this.m_mainKernels.push(this.buildQueueNodeKernel(0));
        this.m_mainKernels.push(this.buildQueueNodeKernel(1));
        this.m_seedKernel = this.buildQueueSeedKernel();
        this.m_queueClearKernel = this.buildQueueClearKernel();
        this.m_queueArgsKernels.length = 0;
        this.m_queueArgsKernels.push(this.buildQueueArgsKernel(0, 1, this.m_nodeArgs[0]));
        this.m_queueArgsKernels.push(this.buildQueueArgsKernel(1, 0, this.m_nodeArgs[1]));
    }

    // -------------------------------------------------------------------------
    // 每帧
    // -------------------------------------------------------------------------

    /**
     * 阶段一（单视图包装）：主管线与旧版阴影视图路径的入口。组装一个视图输入后走
     * {@link prepareViews}。遮挡开关由共享资源在 setOcclusionSource 内自维护（主视图），
     * OCCLUSION_FROM_ACTIVE_SLOT = 宿主已为该视图激活槽（阴影视图按级联选槽）。
     */
    prepareInstances(
        renderer: ComputeRenderer,
        camera: Camera,
        models: Matrix4[],
        viewportHeight: number,
        viewportWidth: number,
        occlusion: OcclusionSource | null | typeof OCCLUSION_FROM_ACTIVE_SLOT = null,
        instanceWpo: readonly (NaniteInstanceWpo | null)[] = [],
        rasterContext?: Readonly<NaniteViewSize> | null
    ): boolean {
        const hostSlot = occlusion === OCCLUSION_FROM_ACTIVE_SLOT;
        const count = Math.min(models.length, this.maxInstances);
        // 主视图：遮挡来源先设置（激活槽 0），再取槽状态写 views 行
        if (!hostSlot) {
            this.m_shared.setOcclusionSource(renderer, occlusion, rasterContext);
        }
        return this.prepareViews(
            renderer,
            [
                {
                    camera,
                    models: models.slice(0, count),
                    instanceWpo: instanceWpo.slice(0, count),
                    slot: hostSlot ? this.m_shared.activeSlot : 0,
                    // 指纹带遮挡来源（深度纹理 id）——来源变化 = 上一帧金字塔内容变化
                    fingerprintTag: hostSlot
                        ? this.m_shared.activeSlot
                        : occlusion
                        ? (occlusion.depthTexture as { id?: number }).id ?? -1
                        : -1,
                    hzbOffset: this.m_shared.uHzbOffset.value,
                    hzbDepthA: this.m_shared.uDepthA.value,
                    hzbDepthB: this.m_shared.uDepthB.value,
                    hzbOrtho: this.m_shared.uOrthoDepth.value > 0.5
                }
            ],
            viewportWidth,
            viewportHeight,
            rasterContext
        );
    }

    /**
     * 阶段一：CPU 行表更新 + reset 派发（行 = 实例 × 视图；单视图 = 旧行为）。
     * 返回视图指纹是否变化——false 时后续阶段（HZB/main/copy/finalize）整段跳过。
     * 分阶段的原因：共享 HZB 归约必须先于所有 pipeline 的 main（main 读 HZB），
     * 而各 pipeline 的 reset 清共享计数必须先于所有 main（main 原子累加）——
     * 单方法"reset→hzb→main"的旧顺序在多 pipeline 下会互相清掉对方的产出。
     *
     * 多视图（UE FMultiViewDim 同构）：全部视图一次 prepare，任一视图变 → 一次重跑
     * （旧结构里每个级联各 prepare 一次，槽号进指纹，每帧必重跑 V 次）。
     */
    prepareViews(
        renderer: ComputeRenderer,
        inputs: readonly ICullViewInput[],
        viewportWidth: number,
        viewportHeight: number,
        rasterContext?: Readonly<NaniteViewSize> | null
    ): boolean {
        // UE FPackedViewParams::RasterContextSize：视图（viewportWidth/Height）是它的子矩形。
        // 这里只记录本帧的值——容量是在 setSlotSource / setRasterSource 登记深度来源时按那次
        // 传入的上下文分配的（容量只增不减）。本字段供诊断 / 单元测试断言"活动视图落在容量内"，
        // 生产路径没有消费方。
        this.m_lastRasterContext = rasterContext
            ? { width: wholeExtent(rasterContext.width), height: wholeExtent(rasterContext.height) }
            : null;
        // 页可用性派生必须在视图指纹早退之前：页加载只改 pageBitmap、不改视图指纹，
        // 缓存命中跳过时若不同步派生，avail/arenaBase 冻结在旧页快照 → 新页簇被割集
        // 全关（实机：7/7 页后 drawn=0）。派生本身按 pageBitmapGeneration 门控（P2），
        // 页集合不变时这里零工作。
        this.refreshAvailability(renderer);
        const views = Math.min(inputs.length, MAX_CULL_VIEWS, this.viewCount);
        this.m_uViewSize.value.set(viewportWidth, viewportHeight);
        // ---- 视图指纹（1/4096 精度；量化误差只会让缓存更早失效，不会漏更新）----
        let h = 2166136261 >>> 0;
        const mix = (v: number): void => {
            h ^= Math.round(v * 4096) >>> 0;
            h = Math.imul(h, 16777619) >>> 0;
        };
        let rowCount = 0;
        for (let v = 0; v < views; v++) {
            const input = inputs[v];
            const count = Math.min(input.models.length, this.maxInstances);
            rowCount += count;
            for (const e of input.camera.matrixWorld.elements) mix(e);
            for (const e of input.camera.projectionMatrix.elements) mix(e);
            mix(input.slot);
            mix(input.fingerprintTag);
            mix(count);
            for (let i = 0; i < count; i++) {
                for (const e of input.models[i].elements) mix(e);
                // WPO 开关 / 外扩量变化（实例标志、距离关闭随相机变化）必须让割重跑
                const wpo = input.instanceWpo[i];
                if (wpo) {
                    mix(wpo.extent[0]);
                    mix(wpo.extent[1]);
                    mix(wpo.extent[2]);
                    mix(wpo.distanceSq);
                    mix(wpo.limitDistanceSq === Infinity ? 1e30 : wpo.limitDistanceSq);
                }
            }
        }
        mix(viewportHeight);
        mix(viewportWidth);
        mix(this.m_errorTargetPx);
        mix(this.effectiveHardwareRasterEdgePx);
        mix(this.m_forceHardwareRaster ? 1 : 0);
        mix(this.m_nearClip ? 1 : 0);
        mix(this.loadedPages);
        const viewKey = `${h.toString(16)}:${rowCount}`;
        if (viewKey === this.m_viewKey && !this.m_forceRecut) {
            return false;
        }
        this.m_viewKey = viewKey;
        this.m_activeInstanceCount = rowCount;
        if (
            !this.m_hasWpo &&
            inputs.some(inp => inp.instanceWpo.some(entry => entry && entry.limitDistanceSq >= 0))
        ) {
            this.m_hasWpo = true;
            this.buildQueueKernels();
            this.m_postKernel = this.buildPostKernel();
        }
        const n = this.m_clusterCount;
        const M = this.m_materialCount;
        // NaniteView（FPackedView::UpdateLODScales，NaniteShared.cpp:195-202）：LODScale = ViewToPixels /
        // MaxPixelsPerEdge，LODScaleHW = ViewToPixels / MinPixelsPerEdgeHW。内核里用 k / target、
        // k / uHwPx 现算，这里只需给出两个像素阈值（各视图共享：同一管线的像素阈值一致）。
        // uHwPx 是"有效阈值"：永远 ≤ 63（effectiveMinPixelsPerEdgeHW），软件光栅只接收它覆盖得了的簇
        this.m_uHwPx.value = this.effectiveHardwareRasterEdgePx;
        const data = this.m_instanceData;
        const viewsData = this.m_viewsData;
        const viewModel = new Matrix4();
        const uvp = new Matrix4();
        const uvpRows = new Float32Array(16 * rowCount);
        const prevUvpRows = new Float32Array(16 * rowCount);
        const preparedKs = this.m_roundPreparedKs;
        preparedKs.fill(0);
        let row = 0;
        for (let v = 0; v < views; v++) {
            const input = inputs[v];
            const count = Math.min(input.models.length, this.maxInstances);
            const camera = input.camera;
            // 视矩阵 = position/quaternion 复合（缩放强制 1）——与 three Camera.updateMatrixWorld
            // 的视矩阵约定逐位一致（"exclude scale from view matrix to be glTF conform"：相机带
            // 缩放时 matrixWorldInverse 剔除缩放）。软光栅/硬件段的顶点投影用的是同一约定
            // （onScenePass 的 proj × matrixWorldInverse），割剔除必须与它们同矩阵——带缩放的相机
            // 会让剔除与光栅分叉（簇被错剔/错留）。
            const view = new Matrix4()
                .compose(camera.position, camera.quaternion, GpuCutPipeline.UNIT_SCALE)
                .invert();
            // UE FPackedView::UpdateLODScales（NaniteShared.cpp:195-202）：
            //   ViewToPixels = 0.5 · ViewToClip[1][1] · ViewSize.Y
            // 透视、正交同式（透视 [1][1] = 1/tan(fov/2)；正交 [1][1] = 2/(top − bottom) = 每世界单位的像素数）。
            const k = 0.5 * camera.projectionMatrix.elements[5] * viewportHeight;
            preparedKs[v] = k;
            // NaniteView.ViewForward / NearPlane：相机 matrixWorld 第 3 列是相机 +Z，视前方向是其反向
            const cw = camera.matrixWorld.elements;
            const fwdX = -cw[8];
            const fwdY = -cw[9];
            const fwdZ = -cw[10];
            const near = camera.near > 0 ? camera.near : 1;
            const ortho = (camera as { isOrthographicCamera?: boolean }).isOrthographicCamera
                ? 1
                : 0;
            // 本仓裁剪空间深度约定 clip.z = A·w + B（透视投影 w = 视轴距离，z_view = −w）：
            // A = −e[10]，B = e[14]，e = 剔除相机投影矩阵
            const clipA = -camera.projectionMatrix.elements[10];
            const clipB = camera.projectionMatrix.elements[14];
            // views 表行 v = GetNaniteView(ViewId)：多视图合批的同一次派发里逐行读各自的视图
            const vr = v * VIEW_STRIDE;
            viewsData[vr + VIEW_CLIP_A] = clipA;
            viewsData[vr + VIEW_CLIP_B] = clipB;
            viewsData[vr + VIEW_NEAR] = near;
            viewsData[vr + VIEW_ORTHO] = ortho;
            viewsData[vr + VIEW_NEAR_CLIP] = this.m_nearClip ? 1 : 0;
            viewsData[vr + VIEW_FWD] = fwdX;
            viewsData[vr + VIEW_FWD + 1] = fwdY;
            viewsData[vr + VIEW_FWD + 2] = fwdZ;
            viewsData[vr + VIEW_HZB_OFFSET] = input.hzbOffset;
            viewsData[vr + VIEW_HZB_DEPTH_A] = input.hzbDepthA;
            viewsData[vr + VIEW_HZB_DEPTH_B] = input.hzbDepthB;
            viewsData[vr + VIEW_HZB_ORTHO] = input.hzbOrtho ? 1 : 0;
            if (v === 0) {
                // 诊断/旧字段镜像 = 视图 0（主视图路径与单视图消费方语义不变）
                this.m_uViewForward.value.set(fwdX, fwdY, fwdZ);
                this.m_uNear.value = near;
                this.m_uOrtho.value = ortho;
                this.m_uNearClip.value = this.m_nearClip ? 1 : 0;
                this.m_uClipA.value = clipA;
                this.m_uClipB.value = clipB;
                this.m_lastViewParams = {
                    viewForward: [fwdX, fwdY, fwdZ],
                    near,
                    ortho,
                    clipZ: [clipA, clipB],
                    viewSize: [viewportWidth, viewportHeight],
                    hardwareEdgePx: this.m_uHwPx.value,
                    nearClip: this.m_nearClip
                };
            }
            // 上一帧视图（UE PrevLocalToTranslatedWorld × PrevTranslatedWorldToClip，NaniteCullingCommon.ush:631）：
            // 按视图槽记住每个实例上一次运行时的 LocalToClip；没有历史的实例取本帧的。
            let history = this.m_prevUvpBySlot.get(input.slot);
            if (!history) {
                history = new WeakMap<Matrix4, Float32Array>();
                this.m_prevUvpBySlot.set(input.slot, history);
            }
            for (let i = 0; i < count; i++, row++) {
                const model = input.models[i];
                viewModel.multiplyMatrices(view, model);
                const mEl = model.elements;
                const sx = Math.hypot(mEl[0], mEl[1], mEl[2]);
                const sy = Math.hypot(mEl[4], mEl[5], mEl[6]);
                const sz = Math.hypot(mEl[8], mEl[9], mEl[10]);
                const base = row * INSTANCE_STRIDE;
                // ViewToPixels：不乘实例缩放——UE 公式里的半径 / 误差 / 边长各自乘缩放分量
                data[base + INSTANCE_K] = k;
                data[base + INSTANCE_VIEWID] = v;
                data[base + INSTANCE_TARGET] = this.m_errorTargetPx;
                data[base + INSTANCE_LOADED_PAGES] = this.loadedPages;
                data[base + INSTANCE_MAXSCALE] = Math.max(sx, sy, sz); // NonUniformScale.w
                data[base + INSTANCE_MINSCALE] = Math.min(sx, sy, sz); // min3(NonUniformScale.xyz)
                const wpo = input.instanceWpo[i];
                if (wpo) {
                    data[base + INSTANCE_WPO_EXTENT] = wpo.extent[0];
                    data[base + INSTANCE_WPO_EXTENT + 1] = wpo.extent[1];
                    data[base + INSTANCE_WPO_EXTENT + 2] = wpo.extent[2];
                    data[base + INSTANCE_WPO_DISTANCE_SQ] = wpo.distanceSq;
                    data[base + INSTANCE_WPO_LIMIT_SQ] =
                        wpo.limitDistanceSq === Infinity ? 1e30 : wpo.limitDistanceSq;
                } else {
                    data[base + INSTANCE_WPO_LIMIT_SQ] = -1;
                }
                data.set(mEl, base + INSTANCE_MODEL); // LocalToTranslatedWorld（本仓 = RTE 世界矩阵）
                // LocalToWorld × ViewToClip 的 4 个列向量（列主序原样）：clip = Σ 局部分量[k] · col[k]
                uvp.multiplyMatrices(camera.projectionMatrix, viewModel);
                const e = uvp.elements;
                for (let c = 0; c < 16; c++) {
                    data[base + INSTANCE_UVP + c] = e[c];
                    uvpRows[row * 16 + c] = e[c];
                }
                const current = uvpRows.slice(row * 16, row * 16 + 16);
                const prev = history.get(model) ?? current;
                data.set(prev, base + INSTANCE_PREV_UVP);
                prevUvpRows.set(prev, row * 16);
                history.set(model, current);
                // 软光栅用：每行 RTE 世界矩阵（列主序）
                this.m_modelsData.set(mEl, row * 16);
            }
        }
        this.m_lastUvpRows = uvpRows;
        this.m_lastPrevUvpRows = prevUvpRows;
        this.m_viewsAttr.needsUpdate = true;
        this.m_uInstances.value = rowCount;
        this.m_instanceTableAttr.needsUpdate = true;
        this.m_modelsAttr.needsUpdate = true;
        // 诊断锚点：本次 prepare 逐视图的 ViewToPixels（测试用它对照行表，避免与"快照时刻的
        // 相机投影"对比——CSM 级联范围随 closestObjectSize 逐帧重推导，两个时刻的投影可能不同）
        this.m_preparedViewKs.set(this.m_roundPreparedKs);

        // dispatch 按实际行数精确派发（computeKernel 节点允许 dispatchSize；
        // 单维 ≤65535，超出折 y 维，instanceIndex 线性展开等价平铺）
        // 本阶段只派发 reset（清计数/mask/共享队列计数）；main 留给 dispatchMain
        // ——共享 HZB 归约必须插在两者之间（main 读 HZB）
        // Must match the reset kernel's perFloor basis, else only the first instance is cleared.
        const per = Math.max(n, this.resetNodeFloor(M));
        const wg = Math.ceil((rowCount * per) / 64);
        const gx = Math.min(wg, 65535);
        const gy = Math.ceil(wg / 65535);
        renderer.compute(this.m_resetKernel, [gx, gy, 1]);
        return true;
    }

    /** 阶段三：main 派发（层1种子并行遍历，每实例 SEED_CAP 线程）。prepare=true 后调用。 */
    dispatchMain(renderer: ComputeRenderer): void {
        // 新一轮主遍从头改写可见簇缓冲：上一轮的后遍结果随之作废（后遍记录已不存在），
        // 后遍光栅 / 后遍硬件段要等本轮的 dispatchPost 重新点亮
        this.hasPostCut = false;
        const count = Math.min(this.m_activeInstanceCount, this.maxInstances * this.viewCount);
        // UE NodeAndClusterCull（NaniteCullRaster.cpp:4500-4625）：候选用 "实例种子 → 逐层节点内核"
        // 的间接派发，不再用每实例固定种子线程的深度优先遍历。
        //   ① 清两侧计数；
        //   ② 种子：一线程一实例，根节点认领后入队半区 0；
        //   ③ 参数内核：本层计数 → 间接派发参数（并清另一侧）；
        //   ④ 节点内核：一线程一候选节点，子簇认领后入队下一层。
        // 层数 = 资源最大 mip 级 + 1（多余层是 0 派发，成本约一次空派发）。
        // 全部层一次性提交（同一次 renderer.compute 数组调用）：内核之间只有 storage 依赖，
        // uniform 不再逐层改写（两半区置换各自带常量），避免每层一个独立命令缓冲。
        const seedArgs = [Math.max(1, Math.ceil(count / 64)), 1, 1];
        const dispatches: NaniteComputeDispatch[] = buildQueueCullSteps(
            this.m_maxTraversalLevels
        ).map(step => {
            switch (step) {
                case "clear":
                    return { node: this.m_queueClearKernel };
                case "seed":
                    return { node: this.m_seedKernel, dispatchSize: seedArgs };
                case "args0":
                    return { node: this.m_queueArgsKernels[0] };
                case "args1":
                    return { node: this.m_queueArgsKernels[1] };
                case "main0":
                    return { node: this.m_mainKernels[0], dispatchSize: this.m_nodeArgs[0] };
                case "main1":
                    return { node: this.m_mainKernels[1], dispatchSize: this.m_nodeArgs[1] };
            }
        });
        runNaniteComputeBatch(renderer, dispatches);
    }

    /**
     * 阶段三后半（两遍遮挡）：后遍剔除。调用顺序 = UE NaniteCullRaster.cpp:7003-7071：
     * main → 主遍光栅 → BuildHZBFurthest（帧中 HZB）→ OCCLUSION_POST。
     */
    dispatchPost(renderer: ComputeRenderer): void {
        // 先快照主遍计数（后遍分箱的起始偏移），再跑后遍剔除
        runNaniteComputeBatch(renderer, [
            { node: this.m_captureMainCountsKernel },
            { node: this.m_postKernel, dispatchSize: [Math.ceil(this.m_postWave / 64), 1, 1] }
        ]);
        this.hasPostCut = true;
    }

    /**
     * 阶段四后半（两遍遮挡）：后遍分箱（UE PostPassBinning = AddPass_Binning(bMainPass=false) + 该 pass
     * 的光栅派发参数）。后遍剔除之后调用。只给后遍新发射的记录分箱，写进第二套分箱缓冲。
     */
    dispatchPostBinning(renderer: ComputeRenderer): void {
        this.m_binGeneration = (this.m_binGeneration + 1) >>> 0;
        // 多视图：钩 v 的 reserve 从 0 重新分配（各视图的组区间独立；单视图幂等）。
        // 软光栅派发参数只写本视图（uPostView 选定）：此前后遍分箱把全部视图的内核各跑一遍，
        // 4 级联时每次钩多提交 3 个无用 kernel（且用别的视图还没 finalize 的旧 binMeta）。
        const view = resolvePostBinningView(this.viewCount, this.uPostView.value);
        const swDispatchKernels = this.m_swDispatchPostViewKernelsByView[view] ?? [];
        const dispatches: NaniteComputeDispatch[] = [
            { node: this.m_resetPostAllocatorKernel },
            { node: this.m_safeArgsPostKernel },
            { node: this.m_binCountPostKernel, dispatchSize: this.classifyPostArgsAttr },
            { node: this.m_reservePostKernel },
            { node: this.m_finalizePostKernel },
            ...swDispatchKernels.map(node => ({ node })),
            { node: this.m_binScatterPostKernel, dispatchSize: this.classifyPostArgsAttr }
        ];
        runNaniteComputeBatch(renderer, dispatches);
    }

    /**
     * UE CULLING_PASS_OCCLUSION_POST（NaniteClusterCulling.usf:69、:394-403、:483-517；实例 / 节点
     * 被遮挡队列的间接派发，NaniteInstanceCulling.usf:188-230）：一线程一个被遮挡候选（主遍写入的
     * 实例号 << 24 | 节点号），用帧中 HZB 重测。
     *   候选节点在主遍已被认领（visited），这里不再认领、直接进访问门（UE：候选节点带被遮挡子节点
     *   位掩码，只重测这些子节点）；其下探的子节点照常 atomicMax 认领，进本线程私有栈。
     *   后遍被遮挡 = 丢弃（不再记录）。发射的簇追加在主遍记录之后（软件段自底 / 硬件段自顶的计数继续
     *   累加 = UE 的 ADD_CLUSTER_OFFSET）。
     * UE 按被遮挡计数间接派发；本仓按主遍种子线程数定长派发，线程按步长轮询候选（count 由内核读），
     * 超出 count 的线程立即退出。每个候选处理前清栈（sp = 0）：一个线程的栈在不同候选间复用。
     */
    private buildPostKernel(): ComputeNode {
        const counter = this.m_counter;
        const occluded = this.m_occludedRead;
        const table = this.m_instanceTable;
        const M = this.m_materialCount;
        const n = this.layout.clusterCount;
        const head = M + GpuCutPipeline.COUNTER_HEAD;
        const wave = this.m_postWave;

        const instField = (instBase: Node, offset: number): Node =>
            table.element(instBase.add(uint(offset)));

        return Fn(() => {
            const t = instanceIndex;
            // 必须物化成变量：循环上界直接用原子读节点会被当语句丢弃、上界回落成常量 0（实机 WGSL：cand < 0u）
            const count = atomicLoad(counter.element(uint(M + COUNTER_OCCLUDED))).toVar();
            // 线程私有栈：主遍的栈区在后遍时已闲置，按线程号重新划分（主遍种子线程总数 × SUBSTACK 槽）
            const stackBase = uint(head).add(t.mul(uint(SUBSTACK)));
            const sp = uint(0).toVar();
            Loop(
                { name: "cand", start: t, end: count, type: "uint", update: `+= ${wave}` },
                ({ cand }) => {
                    sp.assign(uint(0));
                    // 候选表只读视图（非原子）：后遍只读不写
                    const packed = occluded.element(cand).toVar();
                    const inst = packed.shiftRight(uint(24)).toVar();
                    const c0 = packed.bitAnd(uint(0xffffff)).toVar();
                    const instBase = inst.mul(uint(INSTANCE_STRIDE));
                    // 多视图：候选按行的视图过滤——每钩只重测本视图（uPostView）的候选，其余候选等
                    // 自己的钩子（各槽的帧中金字塔在该钩才伪造/重建；不过滤会重复发射同一候选并读到
                    // 别的级联的旧金字塔）
                    If(uint(instField(instBase, INSTANCE_VIEWID)).equal(this.uPostView), () => {
                        const k = instField(instBase, INSTANCE_K);
                        const target = instField(instBase, INSTANCE_TARGET);
                        const uvpRows: Node[] = [];
                        for (let r = 0; r < 4; r++) {
                            const o = INSTANCE_UVP + r * 4;
                            uvpRows.push(
                                vec4(
                                    instField(instBase, o),
                                    instField(instBase, o + 1),
                                    instField(instBase, o + 2),
                                    instField(instBase, o + 3)
                                )
                            );
                        }
                        const maskBase = inst.mul(uint(n));
                        // 帧中金字塔：阴影视图（postInPlace）与主遍同址——按行取各自级联槽；主视图是独立
                        // 缓冲（hzPostAccessor，深度约定为共享 uniform——主视图单视图）
                        const postRowViewId = uint(
                            this.instField(instBase, INSTANCE_VIEWID)
                        ).toVar();
                        const postHzBase = this.viewField(postRowViewId, VIEW_HZB_OFFSET).toVar();
                        const postHz: HzbReader = this.m_shared.postInPlace
                            ? index => this.m_shared.hzb.element(postHzBase.add(uint(index)))
                            : this.m_shared.hzPostAccessor();
                        const visitNode = this.buildVisitor({
                            instBase,
                            k,
                            target,
                            uvpRows,
                            prevUvpRows: null,
                            maskBase,
                            stackBase,
                            sp,
                            hz: postHz,
                            onOccluded: null,
                            wpo: this.wpoSwitch(instBase)
                        });
                        visitNode(c0);
                        Loop({ name: "visit", end: uint(n) }, () => {
                            If(sp.greaterThan(uint(0)), () => {
                                sp.subAssign(uint(1));
                                const c = atomicLoad(counter.element(stackBase.add(sp))).toVar();
                                visitNode(c);
                            });
                        });
                    });
                }
            );
        })().computeKernel([64, 1, 1]);
    }

    /**
     * 阶段四：分箱（UE NaniteCullRaster.cpp AddPass_Binning：RasterBinBuild COUNT → RasterGroupReserve
     * → RasterGroupFinalize → RasterBinBuild SCATTER）。prepare=true 且 dispatchMain 之后调用。
     */
    dispatchBinning(renderer: ComputeRenderer): void {
        this.m_binGeneration = (this.m_binGeneration + 1) >>> 0;
        const dispatches: NaniteComputeDispatch[] = [
            { node: this.m_safeArgsKernel },
            { node: this.m_binCountKernel, dispatchSize: this.classifyArgsAttr },
            { node: this.m_reserveKernel },
            { node: this.m_finalizeKernel },
            ...this.m_swDispatchViewKernels.map(node => ({ node })),
            { node: this.m_binScatterKernel, dispatchSize: this.classifyArgsAttr }
        ];
        runNaniteComputeBatch(renderer, dispatches);
    }

    /**
     * 单 pipeline 兼容入口：三阶段顺序执行（reset → 共享 HZB → main → copy →
     * finalize，与旧逐 pipeline 顺序一致）。
     */
    updateInstances(
        renderer: ComputeRenderer,
        camera: Camera,
        models: Matrix4[],
        viewportHeight: number,
        viewportWidth: number,
        occlusion: OcclusionSource | null = null
    ): void {
        if (
            this.prepareInstances(
                renderer,
                camera,
                models,
                viewportHeight,
                viewportWidth,
                occlusion
            )
        ) {
            this.m_shared.dispatchHzb(renderer);
            this.dispatchMain(renderer);
            this.dispatchCopyAndFinalize(renderer);
        }
    }

    /** 单实例兼容入口（旧调用方/本仓图元） */
    update(
        renderer: ComputeRenderer,
        camera: Camera,
        model: Matrix4,
        viewportHeight: number,
        viewportWidth: number,
        occlusion: OcclusionSource | null = null
    ): void {
        this.updateInstances(renderer, camera, [model], viewportHeight, viewportWidth, occlusion);
    }

    /** 最近一帧是否启用了遮挡剔除（委托共享资源，跨 pipeline 一致） */
    get occlusionActive(): boolean {
        return this.m_shared.occlusionActive;
    }

    /** 最近一次回读的状态（可能滞后若干帧） */
    get stats(): Readonly<GpuCutStats> {
        return this.m_stats;
    }

    /** 最近一次回读的簇状态表（验收用） */
    get clusterStates(): Uint32Array | null {
        return this.m_lastMask;
    }

    /** 最近一次回读的可见簇记录（验收用）：软件段 / 硬件段，[2k, 2k+1] = 第 k 条 */
    get visibleClusters(): GpuVisibleClusterReadback | null {
        return this.m_lastVisible;
    }

    /**
     * 异步回读状态表与计数（显示 / 验收用；渲染路径不依赖它）。同一时刻只允许一个
     * 挂起的回读，返回是否发起了新的回读。
     */
    requestStats(renderer: ComputeRenderer): boolean {
        const read = renderer.getArrayBufferAsync?.bind(renderer);
        if (this.m_readbackPending || !read) return false;
        this.m_readbackPending = true;
        void (async () => {
            try {
                const [counterBuf, maskBuf] = await Promise.all([
                    read(this.m_counterAttr),
                    read(this.m_maskAttr)
                ]);
                const counter = new Uint32Array(counterBuf);
                const mask = new Uint32Array(maskBuf);
                let cut = 0;
                let frustum = 0;
                let drawn = 0;
                for (let i = 0; i < mask.length; i++) {
                    const s = mask[i];
                    if (s >= CLUSTER_STATE.inCut) cut++;
                    if (s >= CLUSTER_STATE.frustumVisible) frustum++;
                    if (s >= CLUSTER_STATE.drawn) drawn++;
                }
                const indexCounts: number[] = [];
                let indices = 0;
                for (let m = 0; m < this.m_materialCount; m++) {
                    indexCounts.push(counter[m]);
                    indices += counter[m];
                }
                this.m_lastMask = mask;
                this.m_stats.cutClusters = cut;
                this.m_stats.frustumClusters = frustum;
                this.m_stats.drawnClusters = drawn;
                this.m_stats.indexCounts = indexCounts;
                this.m_stats.triangles = indices / 3;
                // 可见簇记录：软件段自底、硬件段自顶（UE OutVisibleClustersSWHW 的两段）
                const head = this.m_materialCount;
                const capacity = this.maxVisibleClusters;
                const sw = Math.min(counter[head + COUNTER_VISIBLE_SW] ?? 0, capacity);
                const hw = Math.min(counter[head + COUNTER_VISIBLE_HW] ?? 0, capacity);
                this.m_stats.visibleClusters.software = sw;
                this.m_stats.visibleClusters.hardware = hw;
                const dwords = VISIBLE_CLUSTER_DWORDS;
                // getArrayBufferAsync 的 offset / count 单位是字节
                const [swBuf, hwBuf] = await Promise.all([
                    sw > 0
                        ? read(this.visibleClustersAttr, null, 0, sw * dwords * 4)
                        : Promise.resolve(new ArrayBuffer(0)),
                    hw > 0
                        ? read(
                              this.visibleClustersAttr,
                              null,
                              (capacity - hw) * dwords * 4,
                              hw * dwords * 4
                          )
                        : Promise.resolve(new ArrayBuffer(0))
                ]);
                this.m_lastVisible = {
                    software: new Uint32Array(swBuf),
                    hardware: new Uint32Array(hwBuf)
                };
            } catch (err) {
                console.error("Nanite GPU 割状态回读失败", err);
            } finally {
                this.m_readbackPending = false;
            }
        })();
        return true;
    }

    // ---- 软光栅（NaniteSoftwareRaster）消费的只读视图 ----
    /** 可见簇记录（UE OutVisibleClustersSWHW）的只读视图：每条 VISIBLE_CLUSTER_DWORDS 个 u32 */
    get visibleClustersNode(): StorageNode {
        return this.m_visibleRead;
    }
    /** 资产共享的视口级割资源（HZB 金字塔等；只读访问供宿主设置帧中 HZB 来源） */
    get sharedCut(): NaniteSharedCutResources {
        return this.m_shared;
    }

    /**
     * 让下一帧的割重跑（视图指纹缓存失效）。页加载、外部状态变化不经相机体现时由宿主调用；
     * 单元测试在改动 HZB 内容后也用它强制主遍重测。
     */
    invalidateCut(): void {
        this.m_viewKey = "";
    }

    /** 被遮挡候选数与候选表（单元测试回读用；帧末状态 = 最近一次割之后） */
    get occludedCandidatesAttrReadOnly(): StorageBufferAttribute {
        return this.occludedCandidatesAttr;
    }

    /** 资源（只读；单元测试取簇包围球 / 误差 / 边长用） */
    get resource(): NaniteResource {
        return this.m_resource;
    }

    /**
     * 单元测试用：最近一帧剔除所用的视图参数与逐实例矩阵（UE 判定的 CPU 复算输入）。
     * 返回 null = 本管线还没有跑过剔除。
     */
    /**
     * 本帧（最近一次 prepareInstances）割内核实际消费的实例表视图——零拷贝，相机在原点
     * （RTE：模型矩阵相对相机、视前方向、近面、k、目标误差、实例缩放都是内核读的那一份）。
     * CPU 侧任何要"与 GPU 割同构"的判定（流式需求的镜像割）都从这里取输入，不得自己
     * 从 mesh.matrixWorld / camera.matrixWorld 重算：那两个是 ECEF / 重基两套原点，
     * 混乘会把相机放到几千公里外。
     */
    cullInputs(): GpuCullInputView | null {
        if (!this.m_lastViewParams) return null;
        const data = this.m_instanceData;
        return {
            count: this.m_activeInstanceCount,
            view: this.m_lastViewParams,
            kOverTarget: (instance: number): number =>
                data[instance * INSTANCE_STRIDE + INSTANCE_K] /
                data[instance * INSTANCE_STRIDE + INSTANCE_TARGET],
            minScale: (instance: number): number =>
                data[instance * INSTANCE_STRIDE + INSTANCE_MINSCALE],
            maxScale: (instance: number): number =>
                data[instance * INSTANCE_STRIDE + INSTANCE_MAXSCALE],
            model: (instance: number): ArrayLike<number> =>
                data.subarray(
                    instance * INSTANCE_STRIDE + INSTANCE_MODEL,
                    instance * INSTANCE_STRIDE + INSTANCE_MODEL + 16
                )
        };
    }

    /**
     * 单元测试用：最近一次 prepareInstances 写进实例表的 WPO 输入（逐实例；null = 该实例不求值 WPO）。
     * 上限² 还原为 −1 / +∞ / 禁用距离²（表里 +∞ 存成 1e30）。
     */
    instanceWpoForTest(): Array<NaniteInstanceWpo | null> {
        const data = this.m_instanceData;
        const out: Array<NaniteInstanceWpo | null> = [];
        for (let i = 0; i < this.m_activeInstanceCount; i++) {
            const base = i * INSTANCE_STRIDE;
            const limit = data[base + INSTANCE_WPO_LIMIT_SQ];
            if (!(limit >= 0)) {
                out.push(null);
                continue;
            }
            out.push({
                extent: [
                    data[base + INSTANCE_WPO_EXTENT],
                    data[base + INSTANCE_WPO_EXTENT + 1],
                    data[base + INSTANCE_WPO_EXTENT + 2]
                ],
                distanceSq: data[base + INSTANCE_WPO_DISTANCE_SQ],
                limitDistanceSq: limit >= 1e30 ? Infinity : limit
            });
        }
        return out;
    }

    cullInputsForTest(): GpuCullInputs | null {
        if (!this.m_lastViewParams || !this.m_lastUvpRows || !this.m_lastPrevUvpRows) return null;
        const data = this.m_instanceData;
        const count = this.m_activeInstanceCount;
        const k = new Float32Array(count);
        const target = new Float32Array(count);
        const maxScale = new Float32Array(count);
        const minScale = new Float32Array(count);
        const viewId = new Uint32Array(count);
        const model = new Float32Array(16 * count);
        for (let i = 0; i < count; i++) {
            const base = i * INSTANCE_STRIDE;
            k[i] = data[base + INSTANCE_K];
            target[i] = data[base + INSTANCE_TARGET];
            maxScale[i] = data[base + INSTANCE_MAXSCALE];
            minScale[i] = data[base + INSTANCE_MINSCALE];
            viewId[i] = data[base + INSTANCE_VIEWID];
            model.set(data.subarray(base + INSTANCE_MODEL, base + INSTANCE_MODEL + 16), i * 16);
        }
        return {
            count,
            k,
            target,
            maxScale,
            minScale,
            viewId,
            model,
            uvpRows: this.m_lastUvpRows.slice(0, 16 * count),
            prevUvpRows: this.m_lastPrevUvpRows.slice(0, 16 * count),
            view: this.m_lastViewParams
        };
    }

    /**
     * 单元测试用：回读分箱结果——每组 [ClusterOffset, SWCount, HWCount] 与各组区间内的全部条目。
     * 相机静止、分箱完成后调用。
     */
    async readbackBinsForTest(renderer: ComputeRenderer, post = false): Promise<GpuBinReadback> {
        const read = renderer.getArrayBufferAsync?.bind(renderer);
        if (!read) {
            throw new Error("渲染器不支持 getArrayBufferAsync，无法回读");
        }
        // post = 后遍分箱（UE PostPassBinning）
        const metaBuf = await read(post ? this.binMetaPostAttr : this.binMetaAttr);
        const dataBuf = await read(post ? this.binDataPostAttr : this.binDataAttr);
        const meta = new Uint32Array(metaBuf);
        const data = new Uint32Array(dataBuf);
        const groups: GpuBinGroup[] = [];
        let used = 0;
        for (let g = 0; g < this.m_materialCount; g++) {
            const offset = meta[g * BIN_META_STRIDE] ?? 0;
            const sw = meta[g * BIN_META_STRIDE + 1] ?? 0;
            const hw = meta[g * BIN_META_STRIDE + 2] ?? 0;
            const entries: Array<[number, number]> = [];
            for (let k = 0; k < sw + hw; k++) {
                const at = (offset + k) * BIN_DATA_STRIDE;
                entries.push([data[at] ?? 0, data[at + 1] ?? 0]);
            }
            groups.push({ offset, software: sw, hardware: hw, entries });
            used += sw + hw;
        }
        return { groups, used };
    }

    /** 资源的顶点页是否全部加载（单元测试等加载完成用） */
    get resourceFullyLoaded(): boolean {
        return this.m_resource.loadedPages >= this.m_resource.totalPages;
    }
    /** 光栅组元数据（UE RasterGroupMeta，只读）：每材质 [ClusterOffset, SWCount, HWCount] */
    get binMetaNode(): StorageNode {
        return this.m_binMetaRead;
    }
    /** 分箱条目（UE RasterBinData，只读）：每条目 (VisibleClusterIndex, (RasterBin<<16)|(RangeStart<<8)|RangeNum) */
    get binDataNode(): StorageNode {
        return this.m_binDataRead;
    }
    /** 后遍分箱的光栅组元数据（只读；UE PostPassBinning） */
    get binMetaPostNode(): StorageNode {
        return this.m_binMetaPostRead;
    }
    /** 后遍分箱的分箱条目（只读） */
    get binDataPostNode(): StorageNode {
        return this.m_binDataPostRead;
    }
    /** 每实例 RTE 世界矩阵（float × 16/实例，列主序） */
    get modelsNode(): StorageNode {
        return this.m_models;
    }
    /** 每实例 RTE 世界矩阵的 CPU 源数组（float × 16/实例，列主序）——软光栅 CPU 预算 MVP 用 */
    get modelsData(): Float32Array {
        return this.m_modelsData;
    }
    /** 本帧行表的 UVP（float × 16/行，行号与 modelsData 对齐）；软光栅帧带给 resolve 重建逐实例速度用 */
    get lastUvpRows(): Float32Array | null {
        return this.m_lastUvpRows;
    }
    /** 本帧行表的上一帧 UVP（同上；无历史的行 = 本帧 UVP ⇒ 速度退化为相机项） */
    get lastPrevUvpRows(): Float32Array | null {
        return this.m_lastPrevUvpRows;
    }
    /** 实例表 storage 节点（每行 {@link INSTANCE_STRIDE} floats）：硬件段速度读 UVP 对用 */
    get instanceTableNode(): StorageNode {
        return this.m_instanceTable;
    }
    get materialCountValue(): number {
        return this.m_materialCount;
    }
    /** uints 内每簇三角形区间起点表偏移（三角形号） */
    get triStartOffset(): number {
        return this.m_uTriStart;
    }
    /** uints 内每簇三角形数表偏移 */
    get triCountOffset(): number {
        return this.m_uTriCount;
    }
    /** uints 内每簇顶点数表偏移 */
    get numVertsOffset(): number {
        return this.m_uNumVerts;
    }
    /** uint 打包缓冲（材质段基址表在其内，软光栅分段定位用） */
    get uintsNode(): StorageNode {
        return this.m_uints;
    }
    /** uints 内 run 表 / 源索引 / 簇 arena 基址表 / 消费者组表的偏移（光栅与 resolve 解码可见簇三角形用） */
    get runOffsetOffset(): number {
        return this.m_uRunOffset;
    }
    get runCountOffset(): number {
        return this.m_uRunCount;
    }
    get runsOffset(): number {
        return this.m_uRuns;
    }
    get srcIndexOffset(): number {
        return this.m_uSrcIndexOff;
    }
    get arenaBaseOffset(): number {
        return this.m_uArenaBase;
    }
    /** 计数缓冲原始属性（诊断读回用） */
    get counterAttribute(): StorageBufferAttribute {
        return this.m_counterAttr;
    }

    /**
     * 单元测试用回读：可见簇记录（软件段 / 硬件段）、计数、簇状态表一次性读回。
     * 调用方须保证相机静止若干帧（割集按视图指纹缓存，静止时 GPU 侧状态稳定）。
     */
    async readbackForTest(renderer: ComputeRenderer): Promise<GpuCutReadback> {
        const read = renderer.getArrayBufferAsync?.bind(renderer);
        if (!read) {
            throw new Error("渲染器不支持 getArrayBufferAsync，无法回读");
        }
        const n = this.m_clusterCount;
        const head = this.m_materialCount;
        const capacity = this.maxVisibleClusters;
        const dwords = VISIBLE_CLUSTER_DWORDS;
        const [counterBuf, maskBuf, visibleBuf] = await Promise.all([
            read(this.m_counterAttr),
            read(this.m_maskAttr),
            read(this.visibleClustersAttr)
        ]);
        const counter = new Uint32Array(counterBuf);
        const mask = new Uint32Array(maskBuf);
        const visible = new Uint32Array(visibleBuf);
        const sw = Math.min(counter[head + COUNTER_VISIBLE_SW], capacity);
        const hw = Math.min(counter[head + COUNTER_VISIBLE_HW], capacity);
        return {
            instances: this.m_activeInstanceCount,
            clusterCount: n,
            materialCount: head,
            drawnClusters: counter[head],
            softwareCount: sw,
            hardwareCount: hw,
            software: visible.slice(0, sw * dwords),
            hardware: visible.slice((capacity - hw) * dwords, capacity * dwords),
            mask
        };
    }
}
