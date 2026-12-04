/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck — TSL-typed node graph (same convention as ViewRenderManager)
/**
 * 软件光栅（UE Nanite Rasterizer 移植）。与 UE 的对应关系：
 *
 *   NaniteClusterCulling.usf  —— SmallEnoughToDraw：投影边长超过阈值的簇送硬件
 *                               光栅（bUseHWRaster），碰近裁剪面的簇也送
 *                               （bUseHWRaster |= Cull.bNeedsClipping）；软件路径
 *                               只收小三角形。
 *   NaniteRasterizer.usf      —— HWRasterizeVS/PS：UE 的硬件路径同样只写可见性
 *                               缓冲（片元着色器 64 位图像原子 ImageInterlockedMax，
 *                               着色统一在材质 pass）。WebGPU 片元阶段不能写
 *                               storage buffer，这条原子搬不过来——本仓把路由到
 *                               硬件的三角形写进一张硬件索引表，由硬件路由段
 *                               （批处理材质）直接画进主 pass，靠深度缓冲与
 *                               resolve 裁决每像素胜者：每像素最近者胜出，语义
 *                               等价。
 *   NaniteRasterizer.ush      —— SetupTriangle：边函数、面积符号、包围盒、透视
 *                               校正深度；像素中心覆盖；MaxPixel = MinPixel + 63
 *                               （64×64 上限）。路由阈值保证进软件路径的三角形
 *                               包围盒 ≤ 64×64，钳位永不截断。
 *                               RasterizeTri_Scanline：每行只走扫描线与三角形的
 *                               交集。
 *   NaniteWritePixel.ush      —— 可见性缓冲写入：fallback32 两遍（先 depth
 *                               atomicMax，再重放写 payload）；atomic-vec2u-min-max
 *                               设备上 vec2u 打包单遍。
 *   NaniteDepthExport.usf     —— resolve 材质 depthNode 直接写回场景深度。
 *   NaniteShadeBinning.usf    —— 每材质一张全屏三角形读可见性缓冲重建三角形并
 *                               着色（材质 = 工厂材质克隆，与硬件路径同一套灯光）。
 *
 * 路由在光栅阶段【逐三角形】判定（UE 在簇剔除里逐簇判定；本仓不碰割管线）：
 * 三角形内核已经把每个三角形投影到屏幕——最长投影边超过 hardwareRasterEdgePx、
 * 或任一顶点的 w ≤ 近裁剪面，就写进该材质的硬件索引表（每三角形 3 个打包索引），
 * 硬件路由段按材质一条间接命令画这张表（NaniteRenderer.ensureBatchedChunk）。
 * hardwareRasterEdgePx ≤ 0 = 纯软件（测试用）：大三角形按 64×64 块拆成任务交给
 * 任务内核，碰近裁剪面的三角形无法光栅只能丢弃。
 *
 * 曾经"一线程一三角形扫整个包围盒"：近距单三角形包围盒 28 万像素，一个线程串行
 * 28 万次迭代 × 深度/载荷两遍 ≈ 120ms/帧（GPU 总量没变，卡在关键路径上）。
 *
 * payload 32 位：高 6 位 pipelineId，低 26 位 = 压实三角形偏移 + 1。
 * resolve：偏移反查压实索引 → 三顶点（低 24 位 = 共享顶点池绝对下标）；实例号 =
 * 索引高 8 位；材质段 = 偏移落在哪个 globalMaterialBase 区间。顶点屏幕位置用与
 * 光栅内核同一份逐实例 MVP 重算（材质 pass 的重心/属性插值据此还原）。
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
    instanceIndex,
    int,
    ivec2,
    mat4,
    max,
    min,
    normalize,
    positionGeometry,
    cameraViewMatrix,
    screenCoordinate,
    select,
    smoothstep,
    storage,
    texture,
    uint,
    uniform,
    uvec2,
    vec2,
    vec3,
    vec4
} from "three/tsl";
import type { ComputeNode, Material } from "three/webgpu";
import { getResolveViz, type GpuCutPipeline } from "./NaniteCutPipeline";
import type { VisibilityWriteMode } from "./NaniteCapabilities";

type StorageNode = ReturnType<typeof storage>;

/** 光栅 pass：depth / payload = 32 位原子两遍回退；fused = 64 位原子单遍 */
type RasterPass = "depth" | "payload" | "fused";
/** 任务表哨兵：认领失败的槽位（见 NaniteSoftwareRaster.fillInvalidTasks） */
const TASK_INVALID = 0xffffffff;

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

function vertexUv(uvs: StorageNode | null, index: Node): Node {
    if (!uvs) return vec2(0.0);
    return vec2(
        uvs.element(index.mul(uint(2))),
        uvs.element(index.mul(uint(2)).add(uint(1)))
    );
}

/**
 * 可见性缓冲（8B/像素：depth u32 + payload u32）。写入路径三态，布局不变。
 *
 * `fused = true` 时启用 64 位原子单遍写入（WebGPU 特性
 * `atomic-vec2u-min-max`，W3C 规范 GPUFeatureName）：每像素打包为
 * `vec2u(payload, depthBits)`（x=低 32 位，y=高 32 位；比较按 64 位整数值，
 * 深度位序单调 ⇒ 深度优先裁决），单次 `atomicMax` 替代 depth+payload 两遍。
 * 非融合布局不变（无该特性的浏览器回退两遍路径）。
 */
export class NaniteVisibilityBuffer {
    readonly mode: VisibilityWriteMode;
    readonly fused: boolean;
    readonly width: number;
    readonly height: number;
    readonly pixelCount: number;
    /** compute 阶段 atomic 写入（融合模式下不用——见 packedAtomic） */
    readonly depth: StorageNode;
    readonly payload: StorageNode;
    /** resolve 阶段只读 */
    readonly depthRead: StorageNode;
    readonly payloadRead: StorageNode;
    /** 原始属性（清屏上传通道用） */
    readonly depthAttribute: StorageBufferAttribute;
    readonly payloadAttribute: StorageBufferAttribute;
    /** 融合模式：每像素 [payload, depthBits] 交错的 u32 缓冲（2N 长度） */
    readonly packedAttribute: StorageBufferAttribute;
    /** 融合模式：`array<atomic<vec2u>>` 原子视图（N 元素，x=payload y=depth） */
    readonly packedAtomic: StorageNode;
    /** 融合模式：plain u32 视图（清屏上传 / resolve 读） */
    readonly packedPlain: StorageNode;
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
        if (fused) {
            this.packedAttribute = new StorageBufferAttribute(this.pixelCount * 2, 1, Uint32Array);
            // array<atomic<vec2u>>：x = payload（低 32 位），y = depthBits（高 32 位）
            this.packedAtomic = storage(this.packedAttribute, "uvec2", this.pixelCount).toAtomic();
            this.packedPlain = storage(this.packedAttribute, "uint", this.pixelCount * 2);
        } else {
            this.packedAttribute = depthAttr; // 占位（融合路径不使用）
            this.packedAtomic = this.depth;
            this.packedPlain = this.depthRead;
        }
    }

    /** cur 半区基址（本帧写入/resolve 读取） */
    curBase(): Node {
        return this.parity.mul(uint(this.pixelCount));
    }

    /**
     * 翻转配对 + 清屏（仅在本帧确有光栅写入时调用——缓存命中帧不 flip 不清，
     * resolve 继续读上一填充的半区，杜绝"翻到未填充半区"的幽灵交替）。
     *
     * 清屏走 StorageBufferAttribute 的 CPU→GPU 上传通道（addUpdateRange 上传
     * 恒零 CPU 数组；与顶点页解码同一机制）。
     */
    flipAndClear(): void {
        this.parity.value = 1 - this.parity.value;
        const start = this.parity.value * this.pixelCount;
        if (this.fused) {
            // packed：每像素 2 槽（payload@2i, depth@2i+1）
            this.packedAttribute.addUpdateRange(start * 2, this.pixelCount * 2);
            this.packedAttribute.needsUpdate = true;
        } else {
            this.depthAttribute.addUpdateRange(start, this.pixelCount);
            this.depthAttribute.needsUpdate = true;
            this.payloadAttribute.addUpdateRange(start, this.pixelCount);
            this.payloadAttribute.needsUpdate = true;
        }
    }
}

/** 每 asset 共享的顶点 storage 镜像（页解码时同步 addUpdateRange） */
export interface NaniteVertexStorage {
    positions: StorageNode;
    normals: StorageNode | null;
    uvs: StorageNode | null;
}

/**
 * resolve 材质描述（UE NaniteShadeCommon 的属性解码输入）：与硬件材质同源
 * （NaniteMaterialFactory 的 meta.materials），包含 baseColor/normal/MR 贴图、
 * PBR 因子、alpha 模式（MASK → alphaCoverage mip fade）。
 */
export interface NaniteResolveMaterial {
    map: Texture | null;
    normalMap: Texture | null;
    metallicRoughnessMap: Texture | null;
    color: Vector4;
    metalness: number;
    roughness: number;
    /** glTF alphaMode；MASK 走 alphaCoverage（远处 mip 不消失） */
    alphaMode: "OPAQUE" | "MASK" | "BLEND";
    alphaCutoff: number;
    doubleSided: boolean;
}

/** 一帧的渲染参数 */
export interface NaniteRasterFrame {
    renderer: WebGPURenderer;
    instanceCount: number;
    viewProj: Matrix4;
    viewportWidth: number;
    viewportHeight: number;
    /** 相机近裁剪距离：任一顶点 w（视轴距离）≤ 近平面的三角形交给硬件光栅
     *  （UE：Cull.bNeedsClipping → bUseHWRaster）——不裁剪直接投影会让顶点坐标
     *  爆炸成覆盖全屏的巨型楔形。纯软件模式（hardwareRasterEdgePx ≤ 0）下这类
     *  三角形只能丢弃。 */
    nearPlane?: number;
    /** 每实例 RTE 世界矩阵（CPU 源数组，float × 16/实例，列主序）——
     * MVP 在 CPU f64 里预算：viewProj × RTE 模型。不得用 ECEF 的
     * matrixWorld 混乘重基视图（坐标系混乘 = 严禁项）。 */
    models: Float32Array;
}

/**
 * 单个 pipeline（割缓冲分块）的软光栅：消费本帧割结果（counter/compact），
 * 产出可见性缓冲并驱动该 pipeline 的 resolve（每材质一张全屏三角形）。
 */
export class NaniteSoftwareRaster {
    readonly pipelineId: number;

    private readonly m_pipeline: GpuCutPipeline;
    private readonly m_vis: NaniteVisibilityBuffer;
    private readonly m_vertex: NaniteVertexStorage;
    private readonly m_materials: NaniteResolveMaterial[];
    /** 单面材质索引（光栅背面剔除）；空 = 全部双面 */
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
    private readonly m_uViewport = uniform(new Vector2(1, 1));
    /** 相机近裁剪距离（近平面相交三角形拒绝用；默认 WebGPU 常规 0.1） */
    private readonly m_uNear = uniform(0.1, "float");
    /** resolve 顶点所在的 NDC 深度（reversed：近 = 1）：取实例中心的深度 */
    private readonly m_uResolveDepth = uniform(0.5, "float");
    /** resolve 网格模型矩阵的逆（顶点位置从视空间变回局部） */
    private readonly m_uInvModel = uniform(new Matrix4());
    private readonly m_uInstances = uniform(0, "uint");
    private readonly m_uCompactCapacity = uniform(1, "uint");
    /** 材质段基址/容量（构建期常量，kernel 内按材质展开；M 很小） */
    private readonly m_materialBase: Uint32Array;
    private readonly m_materialCapacity: Uint32Array;
    /** BLEND 材质段位掩码（bit m = 材质 m 是 BLEND；内核运行时按段测，透明段不进可见性缓冲） */
    private readonly m_uBlendMask = uniform(0, "uint");
    /**
     * 光栅内核，按 pass 配对（见 buildRasterKernel）：
     *   tri  = 一线程一压实三角形：先做硬件路由判定（最长投影边超过阈值 / 碰近
     *          裁剪面 → 该材质的硬件索引表，UE SmallEnoughToDraw → bUseHWRaster）；
     *          留在软件路径的三角形包围盒 ≤ 64×64，就地光栅；
     *   task = 一线程一分块任务：只扫该块内的覆盖像素。任务只来自硬件表溢出时
     *          退回软件的大三角形，或纯软件模式（hardwareRasterEdgePx ≤ 0）。
     * depth 与 payload 两遍必须覆盖同一批像素——任务表与硬件索引表只在第一遍
     * 生成，第二遍复用。
     */
    private readonly m_triKernel: Partial<Record<RasterPass, ComputeNode>> = {};
    private readonly m_taskKernel: Partial<Record<RasterPass, ComputeNode>> = {};
    /** 间接 dispatch 参数（割管线 finalize 内核写入 [wg,1,1]）：按实际三角形数派发 */
    private readonly m_dispatchAttr: IndirectStorageBufferAttribute;
    /**
     * 分块任务内核的间接派发参数（CPU 写一次，恒 [TASK_CAPACITY/64, 1, 1]：线程号
     * ≥ 本帧任务数的立即退出）。
     */
    private readonly m_taskDispatchAttr = new IndirectStorageBufferAttribute(3, 1, Uint32Array);
    /**
     * 光栅暂存缓冲（单绑定 atomic u32）：
     *   [0,8)           诊断计数器 [0]=跑到的线程 [1]=进入软件路径 [2]=bbox 有效
     *                   [3]=area 有效 [4]=写入像素数 [5]=≥1像素的三角形
     *                   [6]=实际光栅的包围盒像素总数 [7]=单个线程包围盒像素上限
     *   [8]             本帧分块任务数        [9] 任务表溢出标志
     *   [10]            本帧路由到硬件的三角形数（诊断）
     *   [12 + 2m]       材质 m 的硬件索引表：三角形数 / 溢出标志
     *   [m_taskBase, …) 分块任务表：每任务 2 槽 [压实首下标 o | 哨兵 TASK_INVALID, 块号 | mat<<16]
     */
    readonly scratchAttr: StorageBufferAttribute;
    /**
     * 硬件路由索引表：每材质一段连续区（HW_CAPACITY 个三角形 × 3 槽），值 = compact
     * 里对应的打包索引（inst<<24 | 顶点号）。三角形内核原子追加；同时就是硬件
     * 路由段的索引缓冲（批处理材质按 vertex_index 取打包值，与索引来源无关）。
     */
    readonly hwIndexAttr: StorageBufferAttribute;
    /**
     * 硬件路由段的间接绘制参数：每材质一条
     * [indexCount, instanceCount, firstIndex, baseVertex, firstInstance]（参数内核每帧写）。
     */
    readonly hwIndirectAttr: IndirectStorageBufferAttribute;
    private readonly m_debug: ReturnType<typeof storage>;
    /** 硬件索引表的 atomic 视图（三角形内核 atomicStore） */
    private readonly m_hwIndex: ReturnType<typeof storage>;
    /** 间接绘制参数的 plain 视图（参数内核写） */
    private readonly m_hwArgs: ReturnType<typeof storage>;
    /** 第一遍三角形内核之后跑：把各材质的硬件三角形数写成间接绘制参数 */
    private readonly m_hwArgsKernel: ComputeNode;
    private readonly m_debugKernel: ComputeNode;
    private m_buffersDeclared = false;
    /** 本帧要跑的光栅 pass 序列（融合 = 单遍；否则 depth → payload） */
    private readonly m_passes: RasterPass[];
    private readonly m_resolveMeshes: Mesh[] = [];
    /** 软光栅单 pipeline 实例上限（与割池分块 256 对齐） */
    private readonly m_maxRasterInstances = 256;
    /** 分块边长（像素）：UE SetupTriangle 的 MaxPixel = MinPixel + 63 */
    private static readonly TILE_PX = 64;
    /**
     * 分块任务表容量（任务数）。本帧任务数超出时置溢出标志，之后全体大三角形
     * 退回整三角形扫描（慢但完整；扫描线本身已把单个大三角形的访问量压到覆盖
     * 像素数）——见 emitRasterTriangle。
     */
    private static readonly TASK_CAPACITY = 1 << 18;
    /** 每材质硬件索引表容量（三角形数）。写满后该材质置溢出标志，之后的大三角形退回软件分块任务 */
    private static readonly HW_CAPACITY = 1 << 16;
    /**
     * 硬件路由阈值缺省值（像素，三角形最长投影边）。UE 的判据是
     * ProjectedEdgeScale < HWEdgeScale × |EdgeLength| × LODScaleHW（ProjectedEdgeScale
     * 是簇的保守距离，即簇近到投影边长超过常数就送硬件；常数在 C++ 侧，本机源码
     * 查不到），所以缺省值按实测取：串行化帧耗时（CPU 提交 + GPU 完成）p50，
     * 用户近景机位——
     *   hornbeam：纯软件 22~27ms · 128px 12.4 · 64px 10~17 · 32px 8.7 · 16px 9.7
     *   truck2：  纯软件 8.7~9.1ms · 64px 7.0~7.2 · 32px 6.3 · 16px 6.8~7.5
     * 阈值只要 ≤ 分块边长 64，进软件路径的三角形包围盒就必然 ≤ 64×64（包围盒
     * 宽高都不超过最长边），UE SetupTriangle 的钳位在这里永不截断。
     */
    static readonly DEFAULT_HW_EDGE_PX = NaniteSoftwareRaster.TILE_PX / 2;
    private static readonly SCRATCH_DEBUG_SLOTS = 8;
    private static readonly SCRATCH_TASK_COUNT_SLOT = 8;
    private static readonly SCRATCH_TASK_OVERFLOW_SLOT = 9;
    private static readonly SCRATCH_HW_COUNT_SLOT = 10;
    /** 材质级硬件表槽位起点：每材质 [count, overflow] 两槽 */
    private static readonly SCRATCH_HW_BASE_SLOT = 12;
    /** 任务表在暂存缓冲里的起点（材质级硬件表槽位之后） */
    private readonly m_taskBase: number;
    /**
     * 硬件路由阈值（像素）：三角形最长投影边超过它就交给硬件光栅；≤ 0 = 纯软件
     * （测试用：大三角形走分块任务，碰近裁剪面的丢弃）。uniform，运行时可改。
     */
    private readonly m_uHwEdgePx = uniform(NaniteSoftwareRaster.DEFAULT_HW_EDGE_PX, "float");
    /**
     * 逐实例矩阵块的 stride（float）：[MVP 16 | 模型 16]。光栅内核与 resolve
     * 读【同一份】——两侧的顶点屏幕位置必须同源同算式（UE：割/光栅与材质 pass
     * 都用 View.TranslatedWorldToClip × 同一实例变换）。此前 resolve 用独立
     * uniform m_uViewProj × 模型矩阵重算，而该 uniform 从未赋值（恒单位矩阵，
     * 移植首版起 9 个提交皆是）：三顶点"屏幕位置"落在视口外两万像素处，像素
     * 中心的重心永远算不出，每个像素退化成整三角形共用质心 UV 的一个纹素
     * （竖直边三角形的解析 mip 还会饱和到贴图平均色）。树叶小三角形质心恰在
     * 叶片上，树"看起来是绿的"把它盖住了；卡车大三角形直接黑底白噪。
     */
    private static readonly INSTANCE_MATRIX_STRIDE = 32;
    readonly m_mvpAttr = new StorageBufferAttribute(
        this.m_maxRasterInstances * NaniteSoftwareRaster.INSTANCE_MATRIX_STRIDE,
        1,
        Float32Array
    );
    private readonly m_mvp: ReturnType<typeof storage>;

    constructor(
        pipeline: GpuCutPipeline,
        vis: NaniteVisibilityBuffer,
        vertex: NaniteVertexStorage,
        materials: NaniteResolveMaterial[],
        factoryMaterials: Material[],
        pipelineId: number,
        dispatchAttr: IndirectStorageBufferAttribute
    ) {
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
        // 段表必须用全局压实区间（与割内核写入同源）：单实例表在多实例下全部
        // 错位，materialHit 全灭（软件路径不可见树根因，见 GpuCutPipeline 构造器）
        this.m_materialBase = pipeline.data.globalMaterialBase;
        this.m_materialCapacity = pipeline.data.globalMaterialCapacity;
        let blendMask = 0;
        for (let m = 0; m < materials.length && m < 32; m++) {
            if (materials[m]?.alphaMode === "BLEND") {
                blendMask |= 1 << m;
            }
        }
        this.m_uBlendMask.value = blendMask;
        // 暂存缓冲布局与硬件索引表都按材质数展开（段号取自割管线的材质数）
        const S = NaniteSoftwareRaster;
        const materialSlots = Math.max(materials.length, pipeline.materialCountValue);
        this.m_taskBase = S.SCRATCH_HW_BASE_SLOT + 2 * materialSlots;
        this.scratchAttr = new StorageBufferAttribute(
            this.m_taskBase + 2 * S.TASK_CAPACITY,
            1,
            Uint32Array
        );
        this.hwIndexAttr = new StorageBufferAttribute(
            3 * S.HW_CAPACITY * materialSlots,
            1,
            Uint32Array
        );
        this.hwIndirectAttr = new IndirectStorageBufferAttribute(5 * materialSlots, 1, Uint32Array);
        // m_debug 必须先于 kernel 构建赋值（buildRasterKernel 闭包引用它）
        this.m_debug = storage(this.scratchAttr, "uint", this.scratchAttr.array.length).toAtomic();
        this.m_hwIndex = storage(this.hwIndexAttr, "uint", this.hwIndexAttr.array.length).toAtomic();
        this.m_hwArgs = storage(this.hwIndirectAttr, "uint", this.hwIndirectAttr.array.length);
        this.m_mvp = storage(
            this.m_mvpAttr,
            "float",
            S.INSTANCE_MATRIX_STRIDE * this.m_maxRasterInstances
        );
        const taskArgs = this.m_taskDispatchAttr.array;
        taskArgs[0] = Math.ceil(S.TASK_CAPACITY / 64);
        taskArgs[1] = 1;
        taskArgs[2] = 1;
        // 融合模式：单遍 packed 原子内核替代 depth+payload 两遍
        this.m_passes = this.m_vis.fused ? ["fused"] : ["depth", "payload"];
        for (const pass of this.m_passes) {
            this.m_triKernel[pass] = this.buildRasterKernel(pass, "tri");
            this.m_taskKernel[pass] = this.buildRasterKernel(pass, "task");
        }
        // 派发数由割管线 finalize 内核直写（每帧必跑）
        this.m_dispatchAttr = dispatchAttr;
        // 段表就绪性诊断：resolve 的 materialHit 范围在 mesh 构建时烘焙成 WGSL
        // 常量，表为空/全零时 baked 范围放行一切（实测症状：仅剩最小段的
        // resolve 网格全屏垃圾叠画，盖掉正确叶层）。构建期表异常必须出声。
        if (this.m_materialBase.length === 0) {
            console.error(
                "Nanite 软光栅：resolve 构建时段表为空（pipeline.data.globalMaterialBase 未初始化）"
            );
        }
        // 每帧清零（必须先于一切光栅内核）：诊断计数器 + 任务数/任务溢出 +
        // 硬件路由计数 + 各材质硬件表的 [count, overflow]
        const debug = this.m_debug;
        const hwBase = uint(S.SCRATCH_HW_BASE_SLOT);
        this.m_debugKernel = Fn(() => {
            const i = instanceIndex;
            If(i.lessThan(uint(S.SCRATCH_DEBUG_SLOTS)), () => {
                atomicStore(debug.element(i), uint(0));
            });
            If(i.lessThan(uint(materialSlots)), () => {
                const slot = hwBase.add(i.mul(uint(2)));
                atomicStore(debug.element(slot), uint(0));
                atomicStore(debug.element(slot.add(uint(1))), uint(0));
            });
            If(i.equal(uint(0)), () => {
                atomicStore(debug.element(uint(S.SCRATCH_TASK_COUNT_SLOT)), uint(0));
                atomicStore(debug.element(uint(S.SCRATCH_TASK_OVERFLOW_SLOT)), uint(0));
                atomicStore(debug.element(uint(S.SCRATCH_HW_COUNT_SLOT)), uint(0));
            });
        })().compute(Math.max(S.SCRATCH_DEBUG_SLOTS, materialSlots));
        // 第一遍之后：各材质的硬件三角形数 → 硬件路由段的间接绘制参数。认领失败的
        // 三角形没有写表，实际写入的槽位恒在 [0, HW_CAPACITY) 内，画到 min 即可。
        const hwArgs = this.m_hwArgs;
        this.m_hwArgsKernel = Fn(() => {
            const m = instanceIndex;
            If(m.lessThan(uint(materialSlots)), () => {
                const n = min(
                    atomicLoad(debug.element(hwBase.add(m.mul(uint(2))))),
                    uint(S.HW_CAPACITY)
                );
                const cmd = m.mul(uint(5));
                hwArgs.element(cmd).assign(n.mul(uint(3)));
                hwArgs.element(cmd.add(uint(1))).assign(uint(1));
                hwArgs.element(cmd.add(uint(2))).assign(m.mul(uint(3 * S.HW_CAPACITY)));
                hwArgs.element(cmd.add(uint(3))).assign(uint(0));
                hwArgs.element(cmd.add(uint(4))).assign(uint(0));
            });
        })().compute(materialSlots);
        this.buildResolveMeshes();
    }

    /** 本帧：uniforms + CPU f64 逐实例 MVP + 提交光栅 kernel（depth → payload 两遍） */
    raster(frame: NaniteRasterFrame): void {
        this.declareBuffers(frame.renderer);
        this.m_uInstances.value = frame.instanceCount;
        this.m_uCompactCapacity.value = this.m_pipeline.data.globalCompactCapacity;
        this.m_uViewport.value.set(frame.viewportWidth, frame.viewportHeight);
        if (frame.nearPlane !== undefined && frame.nearPlane > 0) {
            this.m_uNear.value = frame.nearPlane;
        }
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
        // 逐实例矩阵块 [MVP 16 | 模型 16]。MVP = viewProj × RTE 模型矩阵，在 CPU
        // （JS f64）里完成乘法——与内核原式等价，但 ECEF/RTE 混乘的抵消在 f64 里
        // 消化。两个输入必须同坐标系（重基视图 × RTE 模型），混乘 ECEF matrixWorld
        // 是严禁项。模型矩阵原样存入后半段：resolve 只用它变换法线（顶点屏幕位置
        // 用前半段 MVP，与光栅内核同一份）。
        const stride = NaniteSoftwareRaster.INSTANCE_MATRIX_STRIDE;
        const blocks = this.m_mvpAttr.array as Float32Array;
        const vp = frame.viewProj.elements;
        const models = frame.models;
        const cap = this.m_maxRasterInstances;
        const n = Math.min(frame.instanceCount, cap);
        for (let i = 0; i < n; i++) {
            const ob = i * 16;
            const m0 = models[ob], m1 = models[ob + 1], m2 = models[ob + 2], m3 = models[ob + 3];
            const m4 = models[ob + 4], m5 = models[ob + 5], m6 = models[ob + 6], m7 = models[ob + 7];
            const m8 = models[ob + 8], m9 = models[ob + 9], m10 = models[ob + 10], m11 = models[ob + 11];
            const m12 = models[ob + 12], m13 = models[ob + 13], m14 = models[ob + 14], m15 = models[ob + 15];
            const dst = i * stride;
            // 列主序 × 列主序（MVP = VP × M）
            for (let col = 0; col < 4; col++) {
                const a0 = vp[col], a1 = vp[col + 4], a2 = vp[col + 8], a3 = vp[col + 12];
                blocks[dst + col] = a0 * m0 + a1 * m1 + a2 * m2 + a3 * m3;
                blocks[dst + col + 4] = a0 * m4 + a1 * m5 + a2 * m6 + a3 * m7;
                blocks[dst + col + 8] = a0 * m8 + a1 * m9 + a2 * m10 + a3 * m11;
                blocks[dst + col + 12] = a0 * m12 + a1 * m13 + a2 * m14 + a3 * m15;
            }
            blocks.set(models.subarray(ob, ob + 16), dst + 16);
        }
        this.m_mvpAttr.needsUpdate = true;
        // resolve 顶点深度 = 实例原点经 VP 投影的 NDC z 均值，钳进裁剪体
        // （reversed：近 = 1）；resolve 网格挂在帧场景根，模型矩阵的逆随帧刷新
        let depthSum = 0;
        let depthCount = 0;
        for (let i = 0; i < n; i++) {
            const ob = i * 16;
            const ox = models[ob + 12], oy = models[ob + 13], oz = models[ob + 14];
            const cw = vp[3] * ox + vp[7] * oy + vp[11] * oz + vp[15];
            const cz = vp[2] * ox + vp[6] * oy + vp[10] * oz + vp[14];
            if (cw > 1e-6 && Number.isFinite(cz)) {
                depthSum += cz / cw;
                depthCount++;
            }
        }
        this.m_uResolveDepth.value =
            depthCount > 0 ? Math.min(0.98, Math.max(0.02, depthSum / depthCount)) : 0.5;
        const host = this.m_resolveMeshes[0];
        if (host) {
            this.m_uInvModel.value.copy(host.matrixWorld).invert();
        }
        // args kernel 先在 GPU 侧累计本帧可见三角形总数；三角形内核的线程 = 压实区
        // 平铺三角形下标，超出 total 的线程立即退出（分块任务内核见 buildRasterKernel）。
        // WebGPU 单维 workgroup 上限 65535：超出部分折到 y 维（instanceIndex 线性展开）。
        const r = frame.renderer as unknown as {
            compute(
                node: ComputeNode,
                dispatchSize?:
                    | number
                    | number[]
                    | IndirectStorageBufferAttribute
            ): void;
        };
        r.compute(this.m_pipeline.rasterArgsKernel);
        // 派发数已由 finalize 内核写入 m_dispatchAttr（wg = ceil(total/64)+1）
        r.compute(this.m_debugKernel);
        // 每个 pass：三角形内核（任务表与硬件索引表只在第一遍生成）→ 分块任务
        // 内核。depth 与 payload 两遍的三角形内核对"大三角形让给任务内核 / 路由到
        // 硬件"的判定逐三角形一致（溢出是逐帧标志，两遍读到同一个值），两遍覆盖
        // 同一批像素。
        let emits = true;
        for (const pass of this.m_passes) {
            r.compute(this.m_triKernel[pass]!, this.m_dispatchAttr);
            r.compute(this.m_taskKernel[pass]!, this.m_taskDispatchAttr);
            if (emits) {
                // 硬件索引表只在第一遍生成：第一遍之后把各材质的三角形数写成
                // 硬件路由段的间接绘制参数（第二遍重放，不改表）
                r.compute(this.m_hwArgsKernel);
                emits = false;
            }
        }
    }

    /**
     * 硬件路由阈值（像素，三角形最长投影边）：超过它的 / 碰近裁剪面的三角形交给
     * 硬件光栅；≤ 0 = 纯软件（测试用）。
     */
    get hardwareRasterEdgePx(): number {
        return this.m_uHwEdgePx.value;
    }

    set hardwareRasterEdgePx(value: number) {
        this.m_uHwEdgePx.value = value;
    }

    /**
     * 首次 compute 前声明缓冲的最终用途（与 GpuCutPipeline.declareBuffers 同理）：
     * 硬件索引表兼作索引缓冲、间接参数兼作间接绘制缓冲。three 的缓冲用途"谁先用
     * 谁定"——先按纯 storage 绑定，之后当索引/间接缓冲用会缺用途而整帧失败。
     */
    private declareBuffers(renderer: WebGPURenderer): void {
        if (this.m_buffersDeclared) {
            return;
        }
        this.m_buffersDeclared = true;
        const backend = (renderer as unknown as {
            backend?: {
                createIndexAttribute?: (attr: BufferAttribute) => void;
                createIndirectStorageAttribute?: (attr: BufferAttribute) => void;
            };
        }).backend;
        backend?.createIndexAttribute?.(this.hwIndexAttr);
        backend?.createIndirectStorageAttribute?.(this.hwIndirectAttr);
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

    // ---------------- 光栅 kernel ----------------

    /**
     * 一线程一压实三角形（mode="tri"）或一线程一分块任务（mode="task"），64 线程/
     * workgroup。三角形线程号 = 各材质段三角形拼接序号：压实区按材质分段（硬件走
     * 每材质间接绘制），线程必须先按段定位 (material, offset)——不能把 compact 当
     * 连续三角形数组读（段间有未写零槽，读出 (0,0,0) 退化三角）。dispatch =
     * Σ counter[m]/3（rasterArgs[3]），线程按本帧 total 早退。任务线程号 = 任务表
     * 下标，≥ 本帧任务数（或超出表容量）的线程早退。
     */
    private buildRasterKernel(pass: RasterPass, mode: "tri" | "task"): ComputeNode {
        const rasterArgs = this.m_pipeline.rasterArgsNode;
        const counter = this.m_pipeline.counterNode;
        const uints = this.m_pipeline.uintsNode;
        const uMaterialBase = this.m_pipeline.materialBaseOffset;
        const materialCount = this.m_pipeline.materialCountValue;
        const scratch = this.m_debug;
        const S = NaniteSoftwareRaster;
        // 诊断计数（payload 遍不记账，避免两遍重复累计）
        const dbg = pass === "payload" ? null : this.m_debug;
        const diag = {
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
            if (mode === "tri") {
                const tri = instanceIndex;
                const total = atomicLoad(rasterArgs.element(uint(3))).toVar();
                If(tri.lessThan(total), () => {
                    diag.add(0);
                    // 段定位：rem 逐段减去 counter[m]/3，命中段取 materialBase[m] + rem*3。
                    // BLEND 段不进可见性缓冲（UE 语义：透明不在软光栅里）——命中 BLEND 的
                    // 线程记 segFound=2 退出，由硬件透明回退段绘制（NaniteRenderer）。
                    // 位掩码随 Loop 每迭代右移一位（bit0 = 材质 ms），避开 shiftLeft。
                    const rem = tri.toVar();
                    const segFound = uint(0).toVar();
                    const segOff = uint(0).toVar();
                    const segMat = uint(0).toVar();
                    const blendMask = this.m_uBlendMask.toVar();
                    Loop({ name: "ms", end: uint(materialCount) }, ({ ms }) => {
                        const segTris = atomicLoad(counter.element(ms)).div(uint(3));
                        If(
                            rem.lessThan(segTris).and(segFound.equal(uint(0))),
                            () => {
                                If(blendMask.bitAnd(uint(1)).notEqual(uint(0)), () => {
                                    segFound.assign(uint(2));
                                }).Else(() => {
                                    segFound.assign(uint(1));
                                    segMat.assign(ms);
                                    segOff.assign(
                                        uints
                                            .element(uint(uMaterialBase).add(ms))
                                            .add(rem.mul(uint(3)))
                                    );
                                });
                            }
                        );
                        If(segFound.equal(uint(0)), () => {
                            rem.assign(rem.sub(segTris));
                        });
                        blendMask.assign(blendMask.shiftRight(uint(1)));
                    });
                    // BLEND 段（segFound=2）与未定位到段的线程不进可见性缓冲。
                    // 任务表只在不会重放的那一遍生成（payload 遍复用 depth 遍的表）
                    If(segFound.equal(uint(1)), () => {
                        this.emitRasterTriangle(
                            pass,
                            diag,
                            segOff,
                            segMat,
                            null,
                            pass !== "payload"
                        );
                    });
                });
            } else {
                const task = instanceIndex;
                const count = atomicLoad(scratch.element(uint(S.SCRATCH_TASK_COUNT_SLOT))).toVar();
                If(
                    task.lessThan(count).and(task.lessThan(uint(S.TASK_CAPACITY))),
                    () => {
                        const slot = task.mul(uint(2)).add(uint(this.m_taskBase));
                        const o = atomicLoad(scratch.element(slot)).toVar();
                        // 哨兵（认领失败的槽位）跳过；低 16 位 = 块号，其余 = 材质段号
                        If(o.notEqual(uint(TASK_INVALID)), () => {
                            const word = atomicLoad(
                                scratch.element(slot.add(uint(1)))
                            ).toVar();
                            this.emitRasterTriangle(
                                pass,
                                diag,
                                o,
                                word.shiftRight(uint(16)),
                                word.bitAnd(uint(0xffff)),
                                false
                            );
                        });
                    }
                );
            }
        })().computeKernel([64, 1, 1]);
    }

    /**
     * 任务表溢出时，把认领失败的区间 [start, min(start + n, CAP)) 填成哨兵
     * （o = TASK_INVALID）。每个 < CAP 的槽位每帧恰好被一次认领覆盖——认领成功写
     * 任务，认领失败写哨兵——任务内核处理 [0, CAP) 时不会读到上一帧的残留。
     */
    private fillInvalidTasks(start: Node, n: Node): void {
        const scratch = this.m_debug;
        const S = NaniteSoftwareRaster;
        const count = min(n, uint(S.TASK_CAPACITY).sub(start)).toVar();
        Loop({ name: "k", start: uint(0), end: count, type: "uint" }, ({ k }) => {
            const slot = start.add(k).mul(uint(2)).add(uint(this.m_taskBase));
            atomicStore(scratch.element(slot), uint(TASK_INVALID));
        });
    }

    /**
     * 把一个大三角形的分块写进任务表：[start, start + nx·ny) 每块两槽
     * [压实首下标, 块号 ty·nx + tx | mat<<16]。块相对【三角形自己的包围盒】划分
     * （UE SetupTriangle 的 MaxPixel = MinPixel + 63），不按屏幕网格对齐——网格
     * 对齐会把刚好跨线的小三角形拆成 2~4 个任务。调用方已确认区间在表容量内。
     */
    private emitTileTasks(
        o: Node,
        segMat: Node,
        tileNx: Node,
        tileNy: Node,
        start: Node
    ): void {
        const scratch = this.m_debug;
        const S = NaniteSoftwareRaster;
        Loop({ name: "ty", start: uint(0), end: tileNy, type: "uint" }, ({ ty }) => {
            Loop({ name: "tx", start: uint(0), end: tileNx, type: "uint" }, ({ tx }) => {
                const slot = start.add(ty.mul(tileNx))
                    .add(tx)
                    .mul(uint(2))
                    .add(uint(this.m_taskBase));
                atomicStore(scratch.element(slot), o);
                atomicStore(
                    scratch.element(slot.add(uint(1))),
                    ty.mul(tileNx).add(tx).add(segMat.mul(uint(1 << 16)))
                );
            });
        });
    }

    /**
     * 一个三角形的路由 + 扫描线光栅（三角形内核就地光栅 / 任务内核分块共用）。
     * o = 压实区首下标，segMat = 材质段号。piece = null 时是三角形内核：先做硬件
     * 路由判定（路由到硬件的不进软件光栅），留下的光栅整个（视口内的）包围盒；
     * 否则是任务内核，只光栅包围盒内第 piece 块（块相对包围盒划分，见
     * emitTileTasks）。
     *
     * 覆盖判定与重心权重保持逐像素直算（像素中心 + 对边配对，UE Barycentrics.ush；
     * 面积倒数每三角形算一次，像素内只做乘法）；行内只访问扫描线与三角形的交集
     * （UE RasterizeTri_Scanline 的行范围），包围盒的空隙不再浪费迭代。
     *
     * emitTasks：本内核是否生成任务表与硬件索引表。只在一个 pass 序列的第一遍
     * 为 true——payload 遍复用第一遍写好的表，两遍才能覆盖同一批像素。任务表溢出是【逐帧】状态
     * （标志位），两遍读到同一个值：溢出后全体大三角形退回整三角形扫描，已写进
     * 任务表的那部分由任务内核重复覆盖——同深度位、同像素，结果不变。认领失败的
     * 槽位填哨兵（fillInvalidTasks），不留上一帧的残留任务。
     */
    private emitRasterTriangle(
        pass: RasterPass,
        diag: { add: (slot: number, value?: Node) => void; max: (slot: number, value: Node) => void },
        o: Node,
        segMat: Node,
        piece: Node | null,
        emitTasks: boolean
    ): void {
        const compact = this.m_pipeline.compactNode;
        const hwIndex = this.m_hwIndex;
        const positions = this.m_vertex.positions;
        const uvsNode = this.m_vertex.uvs;
        // fused：visDepth 绑定 = packed vec2u 原子视图（x=payload y=depth）
        const visDepth = pass === "fused" ? this.m_vis.packedAtomic : this.m_vis.depth;
        const visPayload = this.m_vis.payload;
        const uViewport = this.m_uViewport;
        const vis = this.m_vis;
        const scratch = this.m_debug;
        const S = NaniteSoftwareRaster;
        const pipelineId = this.pipelineId;
        const pixelCount = uint(vis.pixelCount);

        // 全局压实 + 打包索引（高 8 位实例号 / 低 24 位顶点号）
        const packed0 = compact.element(o).toVar();
        const inst = packed0.shiftRight(uint(24)).toVar();
        // cur 半区基址（parity 乒乓）
        const curBase = vis.parity.mul(pixelCount).toVar();
        // 逐实例矩阵块前半段 = MVP（CPU f64 预算，见 raster()）——避免 ECEF
        // 量级 f32 相乘抵消
        const mvp = mat4FromStorage(
            this.m_mvp,
            inst.mul(uint(NaniteSoftwareRaster.INSTANCE_MATRIX_STRIDE))
        );
        const mask24 = uint(0xffffff);
        const i0 = packed0.bitAnd(mask24);
        const i1 = compact.element(o.add(uint(1))).bitAnd(mask24);
        const i2 = compact.element(o.add(uint(2))).bitAnd(mask24);
        const c0 = mvp.mul(vec4(vertexPosition(positions, i0), 1.0)).toVar();
        const c1 = mvp.mul(vec4(vertexPosition(positions, i1), 1.0)).toVar();
        const c2 = mvp.mul(vec4(vertexPosition(positions, i2), 1.0)).toVar();
        // 【硬件路由判据】w = 视轴距离。三顶点都在近裁剪面之外的三角形才能直接
        // 投影；与近平面相交的三角形若不做多边形裁剪就投影，近顶点坐标爆炸 →
        // 覆盖全屏的巨型楔形。UE 把这类簇送去硬件光栅（NaniteClusterCulling.usf:
        // bUseHWRaster |= Cull.bNeedsClipping），硬件把它精确裁剪在 z=near。
        const inFrontOfNear = c0.w
            .greaterThan(this.m_uNear)
            .and(c1.w.greaterThan(this.m_uNear))
            .and(c2.w.greaterThan(this.m_uNear));
        // w ≤ 0 的顶点投影出 ±inf/NaN——下面的屏幕坐标只在 inFrontOfNear 时被读到
        const s0 = clipToScreen(c0, uViewport).toVar();
        const s1 = clipToScreen(c1, uViewport).toVar();
        const s2 = clipToScreen(c2, uViewport).toVar();
        const z0 = c0.z.div(c0.w).toVar();
        const z1 = c1.z.div(c1.w).toVar();
        const z2 = c2.z.div(c2.w).toVar();
        // 硬件路由（只在三角形内核里判定：任务内核拿到的是已判定过的软件三角形）。
        // UE SmallEnoughToDraw：ProjectedEdgeScale < HWEdgeScale × |EdgeLength| ×
        // LODScaleHW ⇒ 最长投影边超过阈值。溢出是【材质级逐帧标志】：硬件表写满后
        // 置位，之后（含重放遍）该材质的大三角形全部留在软件路径，两遍读到同一个
        // 值。重放遍不再认领——第一遍已路由的三角形这里直接跳过，不进软件光栅。
        let gate: Node = inFrontOfNear;
        if (piece === null) {
            const hwCountSlot = uint(S.SCRATCH_HW_BASE_SLOT).add(segMat.mul(uint(2)));
            const hwOverflowSlot = hwCountSlot.add(uint(1));
            const maxEdgePx = max(
                max(s1.sub(s0).length(), s2.sub(s1).length()),
                s0.sub(s2).length()
            ).toVar();
            const toHardware = uint(0).toVar();
            If(
                this.m_uHwEdgePx
                    .greaterThan(0.0)
                    .and(inFrontOfNear.not().or(maxEdgePx.greaterThan(this.m_uHwEdgePx))),
                () => {
                    If(
                        atomicLoad(scratch.element(hwOverflowSlot)).equal(uint(0)),
                        () => {
                            if (emitTasks) {
                                const slot = atomicAdd(
                                    scratch.element(hwCountSlot),
                                    uint(1)
                                ).toVar();
                                If(slot.lessThan(uint(S.HW_CAPACITY)), () => {
                                    const dst = segMat
                                        .mul(uint(3 * S.HW_CAPACITY))
                                        .add(slot.mul(uint(3)))
                                        .toVar();
                                    Loop(
                                        { name: "hv", start: uint(0), end: uint(3), type: "uint" },
                                        ({ hv }) => {
                                            atomicStore(
                                                hwIndex.element(dst.add(hv)),
                                                compact.element(o.add(hv))
                                            );
                                        }
                                    );
                                    toHardware.assign(uint(1));
                                }).Else(() => {
                                    atomicStore(
                                        scratch.element(hwOverflowSlot),
                                        uint(1)
                                    );
                                });
                            } else {
                                toHardware.assign(uint(1));
                            }
                        }
                    );
                }
            );
            If(toHardware.equal(uint(1)), () => {
                diag.add(S.SCRATCH_HW_COUNT_SLOT);
            });
            gate = inFrontOfNear.and(toHardware.equal(uint(0)));
        }
        If(gate, () => {
            diag.add(1);
                // 包围盒钳到视口。大三角形不截断——超出一个 64×64 块的交给任务内核
                // 按块覆盖（UE SetupTriangle 的 MaxPixel = MinPixel + 63）。开启硬件
                // 路由后只有硬件表溢出的大三角形会走到这里；纯软件模式
                // （hardwareRasterEdgePx ≤ 0）下全部大三角形都走这里
                const minX = max(floor(min(min(s0.x, s1.x), s2.x)), 0.0).toVar();
                const maxX = min(
                    floor(max(max(s0.x, s1.x), s2.x)),
                    uViewport.x.sub(1.0)
                ).toVar();
                const minY = max(floor(min(min(s0.y, s1.y), s2.y)), 0.0).toVar();
                const maxY = min(
                    floor(max(max(s0.y, s1.y), s2.y)),
                    uViewport.y.sub(1.0)
                ).toVar();
                If(minX.lessThanEqual(maxX).and(minY.lessThanEqual(maxY)), () => {
                    diag.add(2);
                    const area = edgeFunction(s0, s1, s2).toVar();
                    const invArea = float(1.0).div(area).toVar();
                    // 背面剔除（UE SetupTriangle<…, !NANITE_TWO_SIDED>）：单面材质
                    // 只光栅正面。正面 = NDC（y 向上）逆时针 = 本文件 y 向下屏幕
                    // 坐标里的顺时针 ⇔ area < 0（与 three 的 gl_FrontFacing 同判据，
                    // resolve 的双面法线翻转用同一符号）。
                    let cullBackFace: Node | null = null;
                    for (const m of this.m_singleSidedMaterials) {
                        const isMat = segMat.equal(uint(m));
                        cullBackFace = cullBackFace ? cullBackFace.or(isMat) : isMat;
                    }
                    const frontFacing = area.lessThan(0.0);
                    const notDegenerate = area.abs().greaterThan(1e-9);
                    If(
                        cullBackFace
                            ? notDegenerate.and(cullBackFace.not().or(frontFacing))
                            : notDegenerate,
                        () => {
                            diag.add(3);
                            // 分块数 = ceil(宽/64) × ceil(高/64)：块相对三角形自己的包围盒
                            // 划分（UE SetupTriangle：MaxPixel = MinPixel + 63）。超出一个块
                            // 的三角形让给任务内核逐块光栅
                            const tileNx = uint(ceil(maxX.sub(minX).add(1.0).div(float(S.TILE_PX))))
                                .max(uint(1))
                                .toVar();
                            const tileNy = uint(ceil(maxY.sub(minY).add(1.0).div(float(S.TILE_PX))))
                                .max(uint(1))
                                .toVar();
                            const nTiles = tileNx.mul(tileNy).toVar();
                            // 本线程光栅的像素闭区间：整个包围盒，或其中第 piece 块
                            let clipMinX = minX;
                            let clipMinY = minY;
                            let clipMaxX = maxX;
                            let clipMaxY = maxY;
                            if (piece !== null) {
                                const px0 = minX.add(
                                    float(
                                        piece.sub(piece.div(tileNx).mul(tileNx))
                                    ).mul(float(S.TILE_PX))
                                ).toVar();
                                const py0 = minY.add(
                                    float(piece.div(tileNx)).mul(float(S.TILE_PX))
                                ).toVar();
                                clipMinX = px0;
                                clipMinY = py0;
                                clipMaxX = min(maxX, px0.add(float(S.TILE_PX - 1))).toVar();
                                clipMaxY = min(maxY, py0.add(float(S.TILE_PX - 1))).toVar();
                            }
                            const rasterInline = uint(1).toVar();
                            if (piece === null) {
                                If(nTiles.greaterThan(uint(1)), () => {
                                    // 任务表溢出是逐帧状态：标志一旦置位，之后（含 payload
                                    // 遍）全体大三角形退回整三角形扫描，见函数注释
                                    If(
                                        atomicLoad(
                                            scratch.element(uint(S.SCRATCH_TASK_OVERFLOW_SLOT))
                                        ).equal(uint(0)),
                                        () => {
                                            if (emitTasks) {
                                                const start = atomicAdd(
                                                    scratch.element(uint(S.SCRATCH_TASK_COUNT_SLOT)),
                                                    nTiles
                                                ).toVar();
                                                If(
                                                    start.add(nTiles).lessThanEqual(
                                                        uint(S.TASK_CAPACITY)
                                                    ),
                                                    () => {
                                                        this.emitTileTasks(
                                                            o,
                                                            segMat,
                                                            tileNx,
                                                            tileNy,
                                                            start
                                                        );
                                                        rasterInline.assign(uint(0));
                                                    }
                                                ).Else(() => {
                                                    // 溢出：置逐帧标志，本三角形退回整
                                                    // 三角形扫描；认领失败的槽位填哨兵——
                                                    // 否则 [start, CAP) 残留上一帧的任务
                                                    // 会被任务内核执行
                                                    atomicStore(
                                                        scratch.element(
                                                            uint(S.SCRATCH_TASK_OVERFLOW_SLOT)
                                                        ),
                                                        uint(1)
                                                    );
                                                    this.fillInvalidTasks(start, nTiles);
                                                });
                                            } else {
                                                rasterInline.assign(uint(0));
                                            }
                                        }
                                    );
                                });
                            }
                            If(rasterInline.equal(uint(1)), () => {
                                // 诊断：实际光栅的包围盒像素数（求和 / 单线程上限）
                                const bboxPx = uint(
                                    clipMaxX
                                        .sub(clipMinX)
                                        .add(1.0)
                                        .mul(clipMaxY.sub(clipMinY).add(1.0))
                                ).toVar();
                                diag.add(6, bboxPx);
                                diag.max(7, bboxPx);
                                const wrote = uint(0).toVar();
                                // 【光栅级 alpha 测试上下文】(UE Nanite 语义)：vis-buffer
                                // 只存"最近三角形"，resolve 阶段再做 alphaTest 会把胜出
                                // 卡透明角落丢掉而无法退回后面的卡（近处叶卡互相遮挡时
                                // 只剩零星碎点的架构根因——UE 在光栅阶段就逐像素剪枝，
                                // 只让 alpha 通过的片元参与深度竞争）。三角形常量：UV
                                // 跨度/屏幕跨度 → 解析 mip（与 resolve 同公式）。
                                let alphaCtx: {
                                    uv0: unknown;
                                    uv1: unknown;
                                    uv2: unknown;
                                    mat: Array<{ m: number; map: unknown; thr: unknown; mip: unknown }>;
                                } | null = null;
                                if (uvsNode) {
                                    const auv0 = vertexUv(uvsNode, i0);
                                    const auv1 = vertexUv(uvsNode, i1);
                                    const auv2 = vertexUv(uvsNode, i2);
                                    const span01 = s1.sub(s0).length().max(1e-3);
                                    const span12 = s2.sub(s1).length().max(1e-3);
                                    const span20 = s0.sub(s2).length().max(1e-3);
                                    const d01 = auv1.sub(auv0).length();
                                    const d12 = auv2.sub(auv1).length();
                                    const d20 = auv0.sub(auv2).length();
                                    const mat: Array<{
                                        m: number;
                                        map: unknown;
                                        thr: unknown;
                                        mip: unknown;
                                    }> = [];
                                    for (let mi = 0; mi < this.m_materials.length; mi++) {
                                        const def = this.m_materials[mi];
                                        if (!def?.map || def.alphaMode !== "MASK") continue;
                                        // 与 resolve 同一个 texel 密度 uniform（每帧随贴图加载刷新）
                                        const ts = this.m_uTexelSize[mi];
                                        const mip = log2(
                                            max(
                                                max(
                                                    d01.mul(ts).div(span01),
                                                    max(d12.mul(ts).div(span12), d20.mul(ts).div(span20))
                                                ),
                                                float(1)
                                            )
                                        );
                                        // mip-fade 只对【亚像素小三角】生效（最长屏幕边 <2px）：
                                        // edge-on 大条（长轴上屏数百 px、mip 也高）不享受阈值
                                        // 衰减——否则 padding 均值 alpha≈覆盖率会整条通过，
                                        // 平涂橄榄条块（冠内实锤）。远端亚像素叶卡照常衰减保覆盖。
                                        const maxEdge = max(max(span01, span12), span20);
                                        const fade = smoothstep(float(1), float(5), mip);
                                        const thr = float(def.alphaCutoff ?? 0.5).mul(
                                            select(
                                                maxEdge.lessThan(float(2)),
                                                max(float(1).sub(fade), float(0.1)),
                                                float(1)
                                            )
                                        );
                                        mat.push({ m: mi, map: def.map, thr, mip });
                                    }
                                    if (mat.length > 0) {
                                        alphaCtx = { uv0: auv0, uv1: auv1, uv2: auv2, mat };
                                    }
                                }
                                Loop(
                                    {
                                        name: "py",
                                        // 行范围 = 本线程的分块区间（整包围盒时即 minY..maxY）
                                        start: uint(clipMinY),
                                        end: uint(clipMaxY).add(uint(1)),
                                        type: "uint"
                                    },
                                    ({ py }) => {
                                        // 行中心与三条边的交（UE RasterizeTri_Scanline 的
                                        // CrossX = C × rcp(Edge)）：行内只走 [最左交点, 最右交点]，
                                        // 不扫包围盒的空隙
                                        const yc = float(py).add(0.5).toVar();
                                        const spanX = (
                                            a: Node,
                                            b: Node
                                        ): { x: Node; hit: Node } => {
                                            const dy = b.y.sub(a.y);
                                            return {
                                                hit: a.y
                                                    .lessThanEqual(yc)
                                                    .and(yc.lessThanEqual(b.y))
                                                    .or(
                                                        b.y
                                                            .lessThanEqual(yc)
                                                            .and(yc.lessThanEqual(a.y))
                                                    ),
                                                // 水平边没有交点：x 取边端点，钳在边的 x 范围内
                                                x: clamp(
                                                    a.x.add(
                                                        b.x.sub(a.x).mul(
                                                            yc.sub(a.y).div(
                                                                select(
                                                                    dy.abs().lessThan(1e-6),
                                                                    float(1.0),
                                                                    dy
                                                                )
                                                            )
                                                        )
                                                    ),
                                                    min(a.x, b.x),
                                                    max(a.x, b.x)
                                                )
                                            };
                                        };
                                        const k01 = spanX(s0, s1);
                                        const k12 = spanX(s1, s2);
                                        const k20 = spanX(s2, s0);
                                        const none = float(65536.0);
                                        const lo = min(
                                            min(select(k01.hit, k01.x, none), select(k12.hit, k12.x, none)),
                                            select(k20.hit, k20.x, none)
                                        ).toVar();
                                        const hi = max(
                                            max(
                                                select(k01.hit, k01.x, none.negate()),
                                                select(k12.hit, k12.x, none.negate())
                                            ),
                                            select(k20.hit, k20.x, none.negate())
                                        ).toVar();
                                        // 保守包络（两端各留 1px）：像素是否覆盖仍由下面的
                                        // 逐像素判定裁决，行范围只负责"不漏"
                                        const x0 = max(clipMinX, floor(lo).sub(1.0)).toVar();
                                        const x1 = min(clipMaxX, ceil(hi).add(1.0)).toVar();
                                        If(x0.lessThanEqual(x1), () => {
                                            Loop(
                                                {
                                                    name: "px",
                                                    start: uint(x0),
                                                    end: uint(x1).add(uint(1)),
                                                    type: "uint"
                                                },
                                                ({ px }) => {
                                                    const p = vec2(
                                                        float(px).add(0.5),
                                                        float(py).add(0.5)
                                                    );
                                                    // 【UE RasterizeTri：min3(C0, C1, C2) >= 0】像素中心
                                                    // 落在三条半平面内侧即覆盖（中心采样）。
                                                    // 边函数 e_i 是边 (s_i → s_{i+1}) 的值 = 【顶点 i+2】
                                                    // 的重心系数 ×area（UE Barycentrics.ush：分量 i 用对边
                                                    // (i+1, i+2)）——权重按对边配顶点，不 clamp、不切质心：
                                                    // 中心在三角形内时三系数天然 ∈ [0,1] 且和为 1。
                                                    const e0 = edgeFunction(s0, s1, p);
                                                    const e1 = edgeFunction(s1, s2, p);
                                                    const e2 = edgeFunction(s2, s0, p);
                                                    const b0 = e1.mul(invArea).toVar();
                                                    const b1 = e2.mul(invArea).toVar();
                                                    const b2 = e0.mul(invArea).toVar();
                                                    const inside = min(min(b0, b1), b2).greaterThanEqual(
                                                        0.0
                                                    );
                                                    If(inside, () => {
                                                        // 深度 = 屏幕重心系数对 NDC z（z/w，屏幕线性量）
                                                        // 的线性插值——此前再做透视校正除以 invW 等于把
                                                        // w 除两遍，全屏深度恒 ≈0.5 与距离无关（reversed
                                                        // 投影下树永远输给地形 z，整片被吞的根因）
                                                        const z = b0
                                                            .mul(z0)
                                                            .add(b1.mul(z1))
                                                            .add(b2.mul(z2));
                                                        const pixelIndex = curBase.add(
                                                            py.mul(uint(uViewport.x)).add(px)
                                                        );
                                                        const depthBits = floatBitsToUint(z);
                                                        // 逐像素 alpha 剪枝：MASK 材质按
                                                        // segMat 分支采贴图 alpha（显式
                                                        // 解析 mip），不过阈值则不参与深度
                                                        // 竞争（与 UE 光栅语义一致）
                                                        const alphaFlag = uint(1).toVar();
                                                        if (alphaCtx) {
                                                            const A = alphaCtx;
                                                            const w0a = b0.div(c0.w.max(1e-6));
                                                            const w1a = b1.div(c1.w.max(1e-6));
                                                            const w2a = b2.div(c2.w.max(1e-6));
                                                            const invA = w0a
                                                                .add(w1a)
                                                                .add(w2a)
                                                                .max(1e-6);
                                                            const uvx = (
                                                                w0a.mul((A.uv0 as { x: unknown }).x as never)
                                                                    .add(w1a.mul((A.uv1 as { x: unknown }).x as never))
                                                                    .add(w2a.mul((A.uv2 as { x: unknown }).x as never))
                                                            ).div(invA);
                                                            const uvy = (
                                                                w0a.mul((A.uv0 as { y: unknown }).y as never)
                                                                    .add(w1a.mul((A.uv1 as { y: unknown }).y as never))
                                                                    .add(w2a.mul((A.uv2 as { y: unknown }).y as never))
                                                            ).div(invA);
                                                            const buildChain = (idx: number): void => {
                                                                if (idx >= A.mat.length) return;
                                                                const e = A.mat[idx];
                                                                If(segMat.equal(uint(e.m)), () => {
                                                                    // 中心采样下像素中心恒在三角形内：透视校正 UV 单
                                                                    // 样本 = 硬件语义。TSL select 是 (cond, ifTrue,
                                                                    // ifFalse)——JS 序
                                                                    const alpha = texture(
                                                                        e.map as never,
                                                                        vec2(uvx, uvy) as never
                                                                    )
                                                                        .level(e.mip as never)
                                                                        .a;
                                                                    alphaFlag.assign(
                                                                        select(
                                                                            alpha.greaterThanEqual(
                                                                                e.thr as never
                                                                            ),
                                                                            uint(1),
                                                                            uint(0)
                                                                        )
                                                                    );
                                                                }).Else(() => {
                                                                    buildChain(idx + 1);
                                                                });
                                                            };
                                                            buildChain(0);
                                                        }
                                                        If(alphaFlag.equal(uint(1)), () => {
                                                            if (pass === "depth") {
                                                                atomicMax(
                                                                    visDepth.element(pixelIndex),
                                                                    depthBits
                                                                );
                                                                wrote.assign(wrote.add(1));
                                                            } else if (pass === "fused") {
                                                                // vec2u(x=payload 低 32 位,
                                                                // y=depthBits 高 32 位)：64 位值
                                                                // 语义 max = 深度优先裁决，深度
                                                                // 同分时取更大 payload（无差别）。
                                                                // 单次原子替代 depth+payload 两遍。
                                                                atomicMax(
                                                                    visDepth.element(pixelIndex),
                                                                    uvec2(
                                                                        o
                                                                            .add(uint(1))
                                                                            .add(uint(pipelineId << 26)),
                                                                        depthBits
                                                                    )
                                                                );
                                                                wrote.assign(wrote.add(1));
                                                            } else {
                                                                If(
                                                                    atomicLoad(
                                                                        visDepth.element(pixelIndex)
                                                                    ).equal(depthBits),
                                                                    () => {
                                                                        atomicStore(
                                                                            visPayload.element(pixelIndex),
                                                                            o.add(uint(1)).add(
                                                                                uint(pipelineId << 26)
                                                                            )
                                                                        );
                                                                    }
                                                                );
                                                            }
                                                        });
                                                    });
                                                }
                                            );
                                        });
                                    }
                                );
                                // 写入像素数按线程聚合后只做一次原子累加：逐像素原子是
                                // 全局同地址串行热点（[4] 语义不变）
                                If(wrote.greaterThan(0), () => {
                                    diag.add(4, wrote);
                                    diag.add(5);
                                });
                            });
                        }
                    );
                });
            }
        );
    }

    // ---------------- resolve ----------------

    /** 像素下标（depthNode / colorNode 共用表达式） */
    private pixelIndex(): Node {
        const x = int(floor(screenCoordinate.x));
        const y = int(floor(screenCoordinate.y));
        return uint(y)
            .mul(uint(this.m_uViewport.x))
            .add(uint(x));
    }

    private buildResolveMeshes(): void {
        if (this.m_resolveMeshes.length > 0) return;
        const M = this.m_pipeline.materialCountValue;
        const compact = this.m_pipeline.compactNode;
        const positions = this.m_vertex.positions;
        const normals = this.m_vertex.normals;
        const uvs = this.m_vertex.uvs;
        const vis = this.m_vis;
        const visDepth = vis.fused ? vis.packedPlain : vis.depthRead;
        const visPayload = vis.fused ? vis.packedPlain : vis.payloadRead;
        // cur 半区基址节点（引用共享 parity uniform，运行时取值）
        const visCurBase = vis.parity.mul(uint(vis.pixelCount));
        // fused：每像素对占 2 槽（payload 在 2i、depth 在 2i+1），resolve 索引 ×2
        const resolveIdxBase = vis.fused
            ? this.pixelIndex().add(visCurBase).mul(uint(2))
            : this.pixelIndex().add(visCurBase);
        const uViewport = this.m_uViewport;
        const pipelineId = this.pipelineId;
        // 逐实例矩阵块（与光栅内核同一份 storage）：前 16 = MVP，后 16 = 模型
        const instanceStride = uint(NaniteSoftwareRaster.INSTANCE_MATRIX_STRIDE);
        const geometry = new BufferGeometry();
        geometry.setAttribute(
            "position",
            new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3)
        );
        // 哑 uv/normal 属性：工厂材质（FlywaveStandard）内部有直接引用 uv/
        // normal attribute 的节点（警告 "Vertex attribute uv not found" 实锤）——
        // 真正的 UV/法线由 uvNode/normalNode 逐像素提供，哑属性只为让这些
        // attribute 节点可解析（读零无害）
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
            material.vertexNode = vec4(ndc, 1.0);
            material.positionNode = this.m_uInvModel
                .mul(cameraWorldMatrix.mul(vec4(viewPosition, 1.0)))
                .xyz;
            // 深度直出可见性缓冲的 NDC z：reversed 深度缓冲（reversedDepthBuffer）
            // 下硬件比较 GreaterEqual（大=近），与割投影同一 convention，直出即可
            material.depthNode = uintBitsToFloat(
                visDepth.element(resolveIdxBase.add(vis.fused ? uint(1) : uint(0)))
            );

            // vis-buffer 逐像素属性获取链（每 mesh 只建一次，全部中间量 toVar
            // 共享）：payload → 段校验（Discard）→ 打包索引剥实例位 → 顶点池 →
            // MVP → 屏幕 → 透视校正重心。uv/normal/color/alphaTest 四个槽位引用
            // 同一批 var 节点（builder 按节点实例去重）——每像素一次载荷校验、
            // 一次顶点池/矩阵拉取、一次重心。此前 fetchPart 每个槽位重跑整链
            // （4 次展开 × 每链 ~50 次 storage 随机读）＝软光栅 resolve 的主要
            // GPU 成本（实测 ~35ms/全屏 mesh，6 mesh ≈ 300ms/帧）。
            const payloadVar = visPayload.element(resolveIdxBase).toVar();
            const idVar = payloadVar.div(uint(1 << 26)).toVar();
            const offsetVar = payloadVar
                .sub(idVar.mul(uint(1 << 26)))
                .sub(uint(1))
                .toVar();
            // 段范围是逐材质数据，走 uniform 而非烘焙成 WGSL 常量：烘焙后正确性
            // 押在 three 的管线缓存键上——同构节点图一旦被判定共用管线，
            // 其余材质段就按第一条管线的段范围丢弃。
            const uSegBase = uniform(this.m_materialBase[m], "uint");
            const uSegCap = uniform(this.m_materialCapacity[m], "uint");
            const discardCheck = () =>
                Discard(
                    payloadVar
                        .equal(uint(0))
                        .or(idVar.notEqual(uint(pipelineId)))
                        .or(
                            offsetVar
                                .greaterThanEqual(uSegBase)
                                .and(offsetVar.lessThan(uSegBase.add(uSegCap)))
                                .not()
                        )
                );
            // 打包索引必须先剥实例位（低 24 位 = arena 全局槽位）——直接
            // 用打包值读属性存储，inst≥1 的树全部越界（WebGPU OOB 返回 0）
            // → UV/法线垃圾 → 颜色噪点团（近景树叶平坦噪点的根因；光栅
            // 内核有 mask24 而此处漏了）
            const mask24 = uint(0xffffff);
            const packed0Var = compact.element(offsetVar).toVar();
            const v0Var = packed0Var.bitAnd(mask24).toVar();
            const v1Var = compact.element(offsetVar.add(uint(1))).bitAnd(mask24).toVar();
            const v2Var = compact.element(offsetVar.add(uint(2))).bitAnd(mask24).toVar();
            const instVar = packed0Var.shiftRight(uint(24)).toVar();
            const instanceBlock = instVar.mul(instanceStride).toVar();
            // 模型矩阵（块后半段）：只用于法线 局部 → RTE 世界
            const modelVar = mat4FromStorage(this.m_mvp, instanceBlock.add(uint(16))).toVar();
            // 顶点裁剪坐标 = MVP（块前半段，与光栅内核逐位同一份）× 局部位置
            const mvpVar = mat4FromStorage(this.m_mvp, instanceBlock).toVar();
            const c0Var = mvpVar.mul(vec4(vertexPosition(positions, v0Var), 1.0)).toVar();
            const c1Var = mvpVar.mul(vec4(vertexPosition(positions, v1Var), 1.0)).toVar();
            const c2Var = mvpVar.mul(vec4(vertexPosition(positions, v2Var), 1.0)).toVar();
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
            const safeAreaVar = select(
                areaVar.abs().lessThan(1e-6),
                float(1e-6),
                areaVar
            ).toVar();
            // 透视校正权重（UE Barycentrics.ush：UVW = (C·RcpW) / dot(C·RcpW)，
            // 分量 i 用对边 (i+1, i+2) 的边函数）。不 clamp：光栅是中心采样，像素
            // 中心恒在胜出三角形内，三系数天然 ∈ [0,1]。
            const w0Var = e1c
                .div(safeAreaVar)
                .div(c0Var.w.max(1e-6))
                .toVar();
            const w1Var = e2c
                .div(safeAreaVar)
                .div(c1Var.w.max(1e-6))
                .toVar();
            const w2Var = e0c
                .div(safeAreaVar)
                .div(c2Var.w.max(1e-6))
                .toVar();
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
                cameraViewMatrix.mul(
                    vec4(modelVar.mul(vec4(normalLocalVar, 0.0)).xyz, 0.0)
                ).xyz
            ).toVar();
            // 解析式 texel 密度（mip 级）：每屏幕像素对应的纹理 texel 数。
            // 不能用 fwidth(uvNode)——它作用在 storage 拉取链上，quad 内两像素
            // 常取 unrelated 三角形，差分是垃圾值（这正是 alphaTest 误杀的
            // 另一半根因）。改用三条边 (UV 跨度 × texSize) / (屏幕像素跨度)
            // 的最大值——UE vis-buffer resolve 自算 LOD 的同族思路。
            // 注意：屏幕跨度【不许】钳到 ≥1px——nanite 远距叶三角形是亚像素级，
            // 钳 1px 会把 minification 全部吃掉 → mip 低估 → mip-fade 不衰减 →
            // 阈值卡 0.333 → alphaTest 误杀 ~80% 叶像素（实测：碎点 vs 硬件密冠）。
            // 【mip 必须钳到贴图 mip 链上限】：亚像素三角形密度可达数万 texel/px
            // → log2 超过贴图最大 mip 级 → textureSampleLevel 越界 = 未定义行为
            // （部分驱动返回 0 = 黑色透明 → 远景模型黑底白噪碎片，truck 实测）。
            // 上限 = log2(texSize)（2048² → 10）。
            const texSize = this.m_uTexelSize[m];
            const mipMax = log2(texSize);
            const r01 = uv1Var.sub(uv0Var).length().mul(texSize).div(s1Var.sub(s0Var).length().max(1e-3));
            const r12 = uv2Var.sub(uv1Var).length().mul(texSize).div(s2Var.sub(s1Var).length().max(1e-3));
            const r20 = uv0Var.sub(uv2Var).length().mul(texSize).div(s0Var.sub(s2Var).length().max(1e-3));
            const mipVar = min(log2(max(max(r01, r12), r20).max(1.0)), mipMax).toVar();

            // uvNode：共享链的透视校正 UV（工厂材质 map/normalMap/MR 采样引用）。
            // 【Discard 不许寄生在 uvNode 里】：uvNode 只在材质引用贴图/法线/
            // MR 采样时才被展开——没有法线/MR 贴图的段不求值 uvNode，payload
            // 校验随之消失 → 全屏叠画。payload 校验放在必然求值的 colorNode。
            material.uvNode = uvFinalVar;

            // normalNode：共享链的视空间法线（变换已并入链）
            material.normalNode = normalViewVar;

            // 【resolve 逐纹素 alpha 裁切——与光栅同条件】（中心采样：像素中心
            // 恒在三角形内，透视校正 UV 单样本 = 硬件语义）
            const fly = material as unknown as {
                alphaTestNode?: unknown;
                alphaTest: number;
            };
            fly.alphaTestNode = null;
            fly.alphaTest = 0;
            if (definition.map && uvs !== null && definition.alphaMode === "MASK") {
                // mip-fade 只对亚像素小三角（最长屏幕边 <2px）生效
                const maxEdgeR = max(
                    max(s1Var.sub(s0Var).length(), s2Var.sub(s1Var).length()),
                    s0Var.sub(s2Var).length()
                );
                const cutThr = float(definition.alphaCutoff ?? 0.5).mul(
                    select(
                        maxEdgeR.lessThan(float(2)),
                        max(float(1).sub(smoothstep(float(1), float(5), mipVar)), float(0.1)),
                        float(1)
                    )
                );
                material.alphaTestNode = Fn(() => {
                    const aFinal = texture(definition.map as never, uvFinalVar).level(
                        mipVar as never
                    ).a;
                    return select(aFinal.greaterThanEqual(cutThr), float(0), float(1));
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
            const viz = getResolveViz();
            if (viz === "flat") {
                const c = [
                    [1.0, 0.15, 0.1],
                    [0.15, 1.0, 0.1],
                    [0.15, 0.15, 1.0]
                ][m % 3];
                material.colorNode = vec3(float(c[0]), float(c[1]), float(c[2]));
            } else if (viz === "uv") {
                material.colorNode = vec4(uvFinalVar.mul(8.0).fract(), 0.0, 1.0);
            } else if (viz === "mip") {
                // mip 0 → 1/7（暗灰），mip 6 → 1（白）
                material.colorNode = vec3(mipVar.add(1.0).div(7.0));
            } else if (viz === "tex" && definition.map) {
                material.colorNode = texture(definition.map as never, uvFinalVar).level(0.0);
            } else if (viz === "norm") {
                material.colorNode = normalViewVar.mul(0.5).add(0.5);
            }

            const mesh = new Mesh(geometry, material);
            mesh.name = `nanite-resolve-${m}`;
            mesh.frustumCulled = false;
            // opaque 队列末尾绘制：resolve 的 depthTest 要对的是硬件场景先写好的
            // 深度（地形/地物遮挡），先画既测不到场景深度，先写出去的深度与硬件
            // 管线的 convention 也没有一致性保证（实机：先画时地形整片盖过 resolve）
            mesh.renderOrder = 1000;
            mesh.visible = false;
            this.m_resolveMeshes.push(mesh);
        }
    }
}

