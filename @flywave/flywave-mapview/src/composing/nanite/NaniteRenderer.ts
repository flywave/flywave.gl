/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck — TSL-typed node graph (same convention as ViewRenderManager)

/**
 * Hardware-raster Nanite backend: one GPU cut pipeline per asset chunk, rendering
 * through a per-material-segment indirect draw that reads the compacted index
 * buffer produced by the cut compute pass.
 *
 * Shadows = UE RenderShadowDepthAtlasNanite（ShadowDepthRendering.cpp:1496-1683，非 VSM
 * 路径）：每个阴影视图（three 的每个级联是一次 `renderer.render(scene, shadowCamera)`）
 * 自成一套割管线（MaxPixelsPerEdge × 2^r.Shadow.NaniteLODBias、正交级联关闭近平面裁剪 =
 * 深度钳制、PrevAtlasHZB = 该级联上一帧 Nanite 深度的金字塔、bTwoPassOcclusion = true）→ 只写深度的
 * 软光栅（NaniteDepthBuffer）→ NaniteEmitShadow.usf 的深度写出三角把整张深度图搬进阴影图；路由到硬件的
 * 簇由阴影视图自己的批处理段直接画进阴影图（UE HWRasterize 的 DEPTH_ONLY 置换：顶点 z = 0.5·w 绕开
 * 深度裁剪 + 片元插值深度回写）。各资产共用一批阴影视图割管线 + 多槽共享资源（每级联一槽，见
 * NaniteSharedCutResources）。入口是帧场景的渲染前钩子（three 以阴影覆盖材质渲染场景 = 一个阴影视图）。
 *
 * In software-raster mode the triangles routed to hardware (longest projected
 * edge above the threshold / crossing the near plane — UE SmallEnoughToDraw →
 * bUseHWRaster) are drawn by hardware-fallback segments: same batched
 * materials, index buffer = the raster's hardware index table.
 *
 * Instances of the same asset share vertex attributes, materials and the
 * decoded pages; only the per-frame cut state (mask, counters, compacted
 * indices, indirect commands) is per pipeline chunk.
 */

import {
    Box3,
    BufferAttribute,
    BufferGeometry,
    Float32BufferAttribute,
    Frustum,
    Group,
    Matrix4,
    Mesh,
    NodeMaterial,
    Sphere,
    StorageBufferAttribute,
    Vector2,
    Vector3,
    Vector4,
    type Camera,
    type Color,
    type ComputeNode,
    type DirectionalLight,
    type IndirectStorageBufferAttribute,
    type Material,
    type Node,
    type Object3D,
    type Texture,
    type WebGPURenderer
} from "three/webgpu";
import {
    Discard,
    Fn,
    bitAnd,
    bitcast,
    cameraProjectionMatrix,
    cameraProjectionMatrixInverse,
    cameraViewMatrix,
    cameraWorldMatrix,
    clamp,
    float,
    floor,
    fwidth,
    instanceIndex,
    int,
    log2,
    materialReference,
    mat4,
    max,
    mrt,
    negateOnBackSide,
    normalize,
    positionGeometry,
    positionView,
    reference,
    screenCoordinate,
    select,
    shiftRight,
    smoothstep,
    storage,
    sub,
    texture,
    uint,
    uniform,
    vec2,
    vec3,
    vec4,
    varying,
    vertexIndex
} from "three/tsl";
import { tangentSpaceNormalMap, wireStandardTextureSlots } from "./NaniteMaterialSlots";
import { createScreenDoorFade, type ScreenDoorFade } from "../../hlod/screenDoorFade";

import {
    BIN_DATA_STRIDE,
    BIN_META_STRIDE,
    INSTANCE_PREV_UVP,
    INSTANCE_STRIDE,
    INSTANCE_UVP,
    OCCLUSION_FROM_ACTIVE_SLOT,
    GpuCutPipeline,
    NaniteSharedCutResources,
    RASTERIZER_ARG_COUNT,
    type ComputeRenderer,
    type ICullViewInput,
    type OcclusionSource,
    type PostHzbSource
} from "./NaniteCutPipeline";
import { NANITE_CULLING_FLAG, VISIBLE_CLUSTER_DWORDS } from "./NaniteVisibleCluster";
import {
    NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS,
    resolveMaxPixelsPerEdgeMultiplier,
    type NaniteViewMeshLodBias
} from "./NaniteViewMeshLodBias";
import { resolveNaniteViewSize } from "./NaniteViewSize";
import type {
    NaniteInstanceWpo,
    NaniteWpoBinding,
    NaniteWpoDefinition
} from "./NaniteWorldPositionOffset";
import { boxCullFrustumOrtho, boxCullFrustumPerspective } from "./NaniteCullingRules";
import {
    detectNaniteCapabilities,
    type NaniteCapabilities,
    type VisibilityWriteMode
} from "./NaniteCapabilities";
import {
    depthSnapshotCopyDispatch,
    mat4FromStorage,
    NaniteDepthBuffer,
    NaniteSoftwareRaster,
    NaniteVisibilityBuffer,
    type NaniteRasterFrame,
    type NaniteRasterTarget,
    type NaniteResolveMaterial,
    type NaniteVertexStorage
} from "./NaniteSoftwareRaster";
import { deviceSupportsAtomicVec2U } from "./NaniteAtomicFeature";
import { createNaniteMaterials } from "./NaniteMaterialFactory";
import type { NaniteAsset } from "./NaniteLoader";
import type { NaniteMesh } from "./NaniteMesh";
import type { NaniteFrameState, NaniteRenderBackend, NaniteVelocityProvider } from "./NaniteSystem";

/** 材质级 MRT 覆盖槽位（three 的 `mrtNode` 只在 `NodeMaterial` 上声明，克隆保留该槽位）。 */
type MrtMaterial = Material & { mrtNode: unknown };
import {
    compileSpeedTreeWind,
    compileWindSway,
    type NaniteSpeedTreeUniforms,
    type NaniteSpeedTreeParams,
    type NaniteWindSwayParams,
    type NaniteWindUniforms
} from "./NaniteWorldPositionOffset";

interface AttributeSet {
    position: BufferAttribute;
    normal: BufferAttribute;
    uv: BufferAttribute | null;
    /** SpeedTree 风通道镜像（8 f32/顶点，布局 = 池 wind）；无风资产 null */
    wind: BufferAttribute | null;
}

interface InstanceRenderables {
    pipeline: GpuCutPipeline;
    /** 该实例在 asset 割池里的固定槽位（决定 pipeline 分块，帧间不变） */
    slot: number;
}

/** 每 asset 的批处理段：一个 pipeline 分块 × 材质段一条间接命令（drawcall = 分块数×材质数） */
interface BatchedSegments {
    pipeline: GpuCutPipeline;
    chunk: number;
    root: Group;
    segments: Mesh[];
    /** 段根挂载点：渲染器自有根（不是实例父节点）；每帧取其 matrixWorld 的逆做恒等化 */
    parent: Object3D;
}

/** 同一 pipeline 分块内的一批实例（实例表按数组下标密排） */
interface PipelineBatch {
    meshes: NaniteMesh[];
    entries: InstanceRenderables[];
}

interface RendererWithBufferSize {
    getDrawingBufferSize(target: Vector2): Vector2;
}

/** three 渲染目标（阴影 pass 的当前目标 = 阴影图；NaniteEmitShadow 的 DestRect 尺寸） */
export interface RenderTargetSize {
    width: number;
    height: number;
    depthTexture?: Texture | null;
}

/**
 * 阴影专用物体（阴影视图的批处理段、深度写出三角）所在的图层。three 的阴影 pass 用阴影相机
 * 渲染场景；updateShadow 只在阴影相机图层掩码为默认值（仅 0 层）时把主相机图层复制给它
 * （ShadowNode.js updateShadow）。阴影专用物体放进本层，阴影视图开始时把本层并入阴影相机
 * 掩码——主相机不见它们，阴影相机可见。不用 visible 开关区分主/阴影视图的原因：帧内顺序是
 * 主 pass 的 updateBefore 里先跑完所有阴影 pass、再构建主 pass 渲染列表，阴影 pass 里点亮的
 * 物体会漏进主 pass；而引擎 CSM 的投射物闸门（sceneHasCasters）在阴影 pass 之后按"场景里
 * 可见的投射物"决定接收端是否查阴影图。图层两边都对。引擎已占 10（半透明）/ 11（描边）/ 12（表面捕获）。
 */
const SHADOW_LAYER_BIT = 13;
/** 阴影视图专用物体的包围球半径：它们的覆盖范围 = 整张阴影图的任意深度（引擎 CSM 按
 * 几何包围球 × matrixWorld 过滤与级联切片无关的投射物，CascadedShadowMapsNode.filterCasters） */
const SHADOW_CASTER_BOUNDS = new Sphere(new Vector3(0, 0, 0), Number.POSITIVE_INFINITY);

/** 最近一个阴影视图的观测记录（见 NaniteRenderer.lastShadowView） */
export interface NaniteShadowViewRecord {
    /** 阴影相机（级联的正交相机）：视图 = projectionMatrix × matrixWorldInverse */
    camera: Camera;
    /** 阴影图尺寸（像素） */
    width: number;
    height: number;
    /** 阴影图渲染目标（depthTexture = 阴影深度图） */
    renderTarget: RenderTargetSize & { depthTexture?: Texture | null };
}

/** 一个阴影视图里待分阶段派发的 (asset, 阴影视图割管线, 实例批) 记录 */
interface ShadowWork {
    asset: NaniteAsset;
    pipeline: GpuCutPipeline;
    meshes: NaniteMesh[];
    /** 本视图的割是否重新跑了（false = 视图指纹未变，复用该管线上一次的割集） */
    cut: boolean;
}

/**
 * 阴影多视图合批（UE FMultiViewDim 同构）的本帧分块：行 = (实例 × 视图) view-major。
 * prepare 在帧首钩子一次跑全部视图；每视图的光栅 / 后遍 / 硬件绘制在各自钩子切片。
 */
interface ShadowChunk {
    asset: NaniteAsset;
    pipeline: GpuCutPipeline;
    /** 本分块的投射物并集（按到主相机距离排序，同旧分块规则） */
    meshes: NaniteMesh[];
    /** 每视图可见的实例（行序） */
    perView: Matrix4[][];
    /** 每视图行段在 view-major 行布局里的起点 */
    rowBases: number[];
    /** 实例 → WPO 输入（逐实例一次；distanceSq 到 RTE 原点，视图无关，同旧路径） */
    wpo: Map<NaniteMesh, NaniteInstanceWpo | null>;
    parent: Object3D;
    /** 本帧 prepareViews 是否重跑（false = 指纹命中，复用割集） */
    cut: boolean;
}

/** 本帧已收集待分阶段派发的 (asset, pipeline, batch) 记录 */
interface PendingBatch {
    asset: NaniteAsset;
    pipeline: GpuCutPipeline;
    batch: PipelineBatch;
    /** prepareInstances 的视图指纹是否变化（false=缓存命中，后续割阶段跳过） */
    prepared: boolean;
}

/**
 * 一个资产已建批处理材质的跨淡登记：不透明材质走 screen-door，
 * 本征透明材质（BLEND）退回统一 alpha。
 */
interface NaniteFadeMaterials {
    materials: Material[];
    baseOpacity: number[];
    baseTransparent: boolean[];
    dithers: Array<ScreenDoorFade | null>;
}

/**
 * 首次 compute 前声明缓冲的最终用途（index / indirect）。必须在绑定 storage 之前，
 * 否则 WebGPU 按纯 storage 创建，后续 SetIndexBuffer 因缺 BufferUsage::Index 整帧失败。
 */
function renderablesDeclare(pipeline: GpuCutPipeline, renderer: ComputeRenderer): void {
    pipeline.declareBuffers(renderer);
}

export class NaniteRenderer implements NaniteRenderBackend {
    private readonly m_renderables = new WeakMap<NaniteMesh, InstanceRenderables>();
    /**
     * 每 asset 的硬件绘制段（UE HWRasterizeVS 的实例化绘制）：每 pipeline 分块 × 材质（光栅组）
     * 一条 drawIndirect，挂实例父节点 = anchor 复制路径。消费可见簇缓冲硬件段的分箱条目。
     */
    private readonly m_batched = new WeakMap<NaniteAsset, BatchedSegments[]>();
    /** 已创建硬件绘制段的 asset 列表（WeakMap 不可遍历，帧首隐藏用） */
    private readonly m_batchedAssets: NaniteAsset[] = [];
    /**
     * 每 pipeline 的硬件绘制材质（positionNode 按 (InstanceID, VertexID) 拉取顶点）。条目记住构建时的
     * WPO 绑定：资产的 WPO 材质图更换后条目失效，已建的绘制段改指向重建的材质。
     */
    private readonly m_batchedMaterials = new WeakMap<
        GpuCutPipeline,
        { wpo: NaniteWpoBinding | null; materials: Material[] }
    >();
    /**
     * HLOD 跨淡：资产级不透明度因子（1 = 原始）。主遍 / 后遍批处理材质克隆与软光栅
     * resolve 材质都在此因子下求值；阴影 / 深度 pass 不参与淡出。
     */
    private readonly m_assetOpacity = new WeakMap<NaniteAsset, number>();
    /** 跨淡细层一侧标记（screen-door 图案取粗层补集） */
    private readonly m_assetInvertDither = new WeakMap<NaniteAsset, boolean>();
    /** 已建的批处理材质（按资产去重），淡入淡出时同步改写 */
    private readonly m_fadeMaterialLists = new WeakMap<NaniteAsset, NaniteFadeMaterials[]>();
    /** 最近一次主视图 prepareInstances 时各割管线实例表对应的网格（表下标 = 数组下标；单元测试用） */
    private readonly m_pipelineMeshes = new WeakMap<GpuCutPipeline, readonly NaniteMesh[]>();
    /** 全部已建的批处理段（主遍 / 后遍 / 阴影）：WPO 材质图更换时给它们换材质 */
    private readonly m_segmentRegistry: Array<{
        group: BatchedSegments;
        shadow: boolean;
        post: boolean;
    }> = [];
    /**
     * 资产的 WPO 材质图（UE 材质的 WorldPositionOffset；图元级开关在 NaniteMesh 上）。条目对象在
     * 材质图不变时保持同一身份——光栅器 / 批处理材质据此判断是否需要重建。
     */
    private readonly m_wpo = new WeakMap<NaniteAsset, NaniteWpoBinding>();
    /** 全部资产、全部路径共用的时间（秒）uniform：WPO 材质图的 VertexParameters.Time */
    readonly uTime = uniform(0, "float");
    /** 全局风（UE WindDirectionalSource + SpeedTree uniform 的对应物）：风向×风强 / 相位 / 摆幅 / 高度归一 / 指数 / 依附 */
    readonly uWindDirStrength = uniform(new Vector2(0, 0));
    readonly uWindPhase = uniform(0);
    readonly uWindSway = uniform(0);
    readonly uWindHeightFactor = uniform(1 / 12);
    readonly uWindShapeExponent = uniform(1);
    readonly uWindAdherence = uniform(0);
    /** 枝/叶层距离/依附旋钮（UE SH_* 分量；频率在编译期进 time 表达式） */
    readonly uWindBranchDistance = uniform(0);
    readonly uWindBranchWhip = uniform(0);
    readonly uWindBranchDirAdherence = uniform(0);
    readonly uWindLeafRippleDistance = uniform(0);
    private m_windSpeed = 1.3;
    private m_windLastAt = -1;
    /** 已编译风动的资产 → 参数指纹（图元自动接线；参数变了才重编译） */
    private readonly m_windSwayCompiled = new WeakMap<NaniteAsset, string>();
    private readonly m_windUniforms: NaniteWindUniforms = {
        dirStrength: this.uWindDirStrength,
        phase: this.uWindPhase,
        sway: this.uWindSway,
        heightFactor: this.uWindHeightFactor,
        shapeExponent: this.uWindShapeExponent,
        adherence: this.uWindAdherence
    };
    /** SpeedTree 枝/叶层 STData（compileSpeedTreeWind 消费；时间分量 = uTime × 频率旋钮） */
    private readonly m_speedTreeUniforms: NaniteSpeedTreeUniforms = {
        branch: vec4(this.uTime.mul(0), this.uWindBranchDistance, 0, 0),
        branchTwitch: vec4(0.75, 0.3, 0, 0),
        branchWhip: vec4(this.uWindBranchWhip, 0, 0, 0),
        branchAnchor: vec4(0, 0, 0, 0),
        branchAdherences: vec4(this.uWindAdherence, this.uWindBranchDirAdherence, 0, 0),
        turbulences: vec4(0.3, 0, 0, 0),
        animation: this.uTime,
        leafRipple: vec4(this.uTime.mul(0), this.uWindLeafRippleDistance, 0, 0),
        leafTumble: vec4(this.uTime.mul(0), 0, 0, 0),
        leafTwitch: vec4(0, 0, this.uTime.mul(0), 0)
    };

    private readonly m_attributes = new WeakMap<NaniteAsset, AttributeSet>();
    private readonly m_materials = new WeakMap<NaniteAsset, Material[]>();
    private readonly m_pipelines = new WeakMap<NaniteAsset, GpuCutPipeline[]>();
    /** 每 asset 已分配的实例槽位回收表（槽位决定 pipeline 分块） */
    private readonly m_freeSlots = new WeakMap<NaniteAsset, number[]>();
    private readonly m_nextSlots = new WeakMap<NaniteAsset, number>();
    private readonly m_localSpheres = new WeakMap<NaniteAsset, Sphere>();
    /** 每 asset 的单个割管线实例上限（可见簇缓冲 / 分箱缓冲按实例数定容） */
    private readonly m_maxInstances = 256;
    /** 每 asset 的割管线分块数上限（超出容量的最远实例不画） */
    private readonly m_maxPipelineChunks = 4;
    /**
     * 光栅化路径（UE RenderFlags）：hardware = NANITE_RENDER_FLAG_FORCE_HW_RASTER（全部簇走硬件
     * 光栅）；software = 剔除阶段逐簇路由（UE SmallEnoughToDraw）+ 软光栅 + resolve。
     */
    /**
     * 光栅模式。默认 = UE 的混合口径（`r.Nanite.MinPixelsPerEdgeHW = 32`：投影最长边超过阈值的簇走
     * 硬件光栅，其余走软件光栅写 VisBuffer 再单次 resolve）。本机实测近景森林（884×1237，
     * 118 实例 / ~9600 簇）：纯硬件 16.2ms、混合 11.5ms（远机位 4.8 vs 5.7，均 60fps）——
     * 近景的差距就是 UE 设计里"每像素只着色一次"的收益（纯硬件是逐片元材质 + alpha 测试过绘制）。
     */
    rasterizer: "hardware" | "software" = "software";
    /**
     * r.Nanite.MinPixelsPerEdgeHW：簇的保守投影最长边超过该像素数时走硬件光栅（UE 默认 32）。
     * 实际喂给割管线的值还会被钳到软件光栅的 64px 有效域（≤63），见
     * `NaniteCullingRules.effectiveMinPixelsPerEdgeHW`。
     */
    private m_hwEdgePx = NaniteSoftwareRaster.DEFAULT_HW_EDGE_PX;
    get hardwareRasterEdgePx(): number {
        return this.m_hwEdgePx;
    }
    set hardwareRasterEdgePx(value: number) {
        this.m_hwEdgePx = value;
    }
    private m_capabilities: NaniteCapabilities | null = null;
    private m_vis: NaniteVisibilityBuffer | null = null;
    /** bench A/B：强制关闭/开启融合路径（null = 按设备探测） */
    m_fusedOverride: boolean | null = null;
    private m_rasters = new WeakMap<GpuCutPipeline, NaniteSoftwareRaster>();
    private readonly m_rasterList: NaniteSoftwareRaster[] = [];
    /** 速度 MRT 提供者（见 {@link NaniteVelocityProvider}）：转发给每个软光栅 */
    private m_velocityProvider: NaniteVelocityProvider | null = null;
    /** provider.velocityMrtActive 快照（true = 场景 pass 带 velocity MRT）：硬件段速度覆盖的门 */
    private m_velocityActive = false;
    private readonly m_pipelineIds = new Map<GpuCutPipeline, number>();
    private readonly m_vertexStorage = new WeakMap<NaniteAsset, NaniteVertexStorage>();
    private readonly m_resolveMaterials = new WeakMap<NaniteAsset, NaniteResolveMaterial[]>();
    private m_active = new Set<NaniteMesh>();
    private m_errorTargetPx = 1;
    private m_occlusion: OcclusionSource | null = null;
    /** 本帧的绘制缓冲尺寸：可见性缓冲（光栅上下文）按它分配 */
    private readonly m_drawingBuffer = new Vector2();
    /** 本帧的 Nanite 视图尺寸（场景 pass 的像素网格）：割集 / 软光栅 / resolve 共用 */
    private readonly m_viewport = new Vector2();
    /** 跨 asset 共享的视口级割资源（HZB 金字塔等，见 NaniteSharedCutResources） */
    private readonly m_sharedCut = new NaniteSharedCutResources();
    /** 本帧分阶段派发的工作集（update 结束时清空） */
    private readonly m_pending: PendingBatch[] = [];

    // ---- 阴影视图（UE RenderShadowDepthAtlasNanite）----
    /**
     * r.Shadow.NaniteLODBias（默认 1.0，"0 = full detail. >0 = reduced detail"）：
     * FShadowSceneRenderer::ComputeNaniteShadowsLODScaleFactor() = 2^(−bias) × 流式质量系数，
     * FPackedViewParams::MaxPixelsPerEdgeMultipler = 1 / 该系数 → MaxPixelsPerEdge × 2^bias
     * （NaniteShared.cpp:245 `CVarNaniteMaxPixelsPerEdge * Params.MaxPixelsPerEdgeMultipler`；
     * MinPixelsPerEdgeHW 不乘）。流式质量系数本仓恒 1（无质量分级）。
     */
    private m_shadowLodBias = 1;
    get shadowLodBias(): number {
        return this.m_shadowLodBias;
    }
    set shadowLodBias(value: number) {
        this.m_shadowLodBias = Number.isFinite(value) ? value : 1;
    }
    /**
     * r.Nanite.ViewMeshLODBias（UE 默认 enable=1 / offset=0 / min=-2）：时域上采样的
     * 主视图把屏幕误差目标乘 {@link resolveMaxPixelsPerEdgeMultiplier}。只作用于主视图——
     * 阴影视图有自己的 2^-NaniteLODBias（见上方 m_shadowLodBias），不参与本补偿。
     */
    private m_viewMeshLodBias: NaniteViewMeshLodBias = { ...NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS };
    get viewMeshLodBias(): NaniteViewMeshLodBias {
        return this.m_viewMeshLodBias;
    }
    /** 全量赋值（主题 partial 由 MapView 合并）；主视图下一帧的割指纹自动失效，无需强制重割 */
    set viewMeshLodBias(value: Readonly<NaniteViewMeshLodBias>) {
        const defaults = NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS;
        this.m_viewMeshLodBias = {
            enable: value.enable === true,
            offset: Number.isFinite(value.offset) ? value.offset : defaults.offset,
            min: Number.isFinite(value.min) ? value.min : defaults.min
        };
    }
    /** 本帧主视图的 MaxPixelsPerEdge 乘子（1 = 不补偿）；update() 开头按本帧两个网格重算 */
    private m_mainViewMppe = 1;
    /**
     * 阴影视图共享的视口级割资源（同址模式）：UE 每个阴影图集一座 PrevAtlasHZB（PrevAtlasHZBs[AtlasIndex]）
     * = 该图集上一帧 Nanite 深度的金字塔；本仓每个级联相机一槽，帧中 HZB 与它同址（见 NaniteSharedCutResources）
     */
    private readonly m_shadowShared = new NaniteSharedCutResources(true);
    /** 级联相机 → 共享资源里的槽号（首次出现的顺序；槽 0 留空） */
    private readonly m_shadowSlots = new Map<Camera, number>();
    /**
     * 阴影视图提供者（多视图合批，UE FShadowSceneRenderer 在 DrawGeometry 前显式建全部
     * FPackedView 的等价物）：返回本帧全部阴影视图的 CSM 级联灯（灯序 = 级联序）。设置后
     * 帧首钩子一次合并剔除全部级联、每钩只做本视图的光栅/后遍/绘制；null = 旧版逐视图路径。
     * 灯（而非相机）：hook(0) 时其他级联 shadow 相机的矩阵还是上一帧的（three 逐灯刷新
     * LightShadow.updateMatrices），灯与 target 的世界矩阵是新鲜的——位姿从灯现推（同式）。
     */
    private m_shadowViewsProvider: (() => readonly DirectionalLight[]) | null = null;
    /** 本帧合并的视图（灯序）与每视图槽号（帧首钩子填写；slice 按钩子相机查视图号） */
    private m_mergedLights: readonly DirectionalLight[] = [];
    private m_mergedSlots: number[] = [];
    /** 本帧合并 prepare 过的分块（slice 逐视图消费） */
    private m_mergedChunks: ShadowChunk[] = [];
    /** 本帧合并割是否重跑了（slice 的后遍门控，同旧 per-view 的 cut 语义） */
    private m_mergedCut = false;
    /** 合并路径本帧失败（回退旧路径；下一帧帧首钩子重试） */
    private m_mergedFallback = false;
    /** 级联数变化的告警（每次 provider 设置只告一次） */
    private m_mergedWarned = false;
    private readonly m_shadowPipelines = new WeakMap<NaniteAsset, GpuCutPipeline[]>();
    private m_shadowRasters = new WeakMap<GpuCutPipeline, NaniteSoftwareRaster>();
    private readonly m_shadowRasterList: NaniteSoftwareRaster[] = [];
    /** 阴影视图的批处理段（按阴影视图割管线；每管线一个分块） */
    private readonly m_shadowSegments = new WeakMap<GpuCutPipeline, BatchedSegments>();
    private readonly m_shadowSegmentList: BatchedSegments[] = [];
    /** 阴影视图的后遍硬件段（每阴影视图割管线一个；消费后遍分箱） */
    private readonly m_shadowPostSegments = new WeakMap<GpuCutPipeline, BatchedSegments>();
    private readonly m_shadowPostSegmentList: BatchedSegments[] = [];
    /**
     * 阴影图集的深度缓冲（UE FRasterContext DepthOnly：RasterContextSize = AtlasSize）——
     * 共享光栅暂存：每视图清屏复用，视图深度经快照/深度写出三角搬到阴影图。
     */
    private m_shadowDepth: NaniteDepthBuffer | null = null;
    /**
     * 每视图深度快照（阴影静态帧跳过）：完整帧在本视图最终深度（主遍+后遍）落定后整块拷入；
     * 跳过帧的深度写出三角直接读快照，省掉整条软光栅流水线。UE 无对应物——缓存整帧阴影
     * 深度（UE cached whole-scene shadows）的等价物。内存 = 视图数 × AtlasSize × 4B。
     */
    private m_shadowSnaps: NaniteDepthBuffer[] = [];
    /** 快照拷贝内核（收集给引擎 prewarm；按视图惰性登记） */
    private readonly m_shadowSnapCopies: ComputeNode[] = [];
    /** 快照的 NaniteEmitShadow.usf 全屏深度写出三角（每视图一枚，只在阴影 pass 画） */
    private m_shadowSnapMeshes: (Mesh | null)[] = [];
    /** 深度写出三角的像素下标 / 反投影用的 uniform：阴影图尺寸、挂载节点矩阵的逆 */
    private readonly m_uShadowMapSize = uniform(new Vector2(1, 1));
    private readonly m_uInvHost = uniform(new Matrix4());
    /**
     * 阴影批处理材质共享的视图 uniform：m_uShadowDepthClamp = 1 ⇔ 视图关闭了近裁剪
     * （UE `if (!bNearClip) Out.Position.z = 0.5f * Out.Position.w`）；m_uShadowHalfDepthZ =
     * 正交视空间里 clip.z = 0.5·clip.w 的 z。每个阴影视图渲染前刷新。
     */
    private readonly m_uShadowDepthClamp = uniform(0, "float");
    private readonly m_uShadowHalfDepthZ = uniform(0, "float");
    /**
     * 阴影硬件段共享的视图号 uniform：合并多视图（viewCount = 级联数）时，分箱组键 =
     * 视图 × 材质，硬件段材质取分箱条目必须加视图基址——此前组号只有材质号，级联 1..3 的
     * 硬件段读的是视图 0 的分箱（对本级联不可见的簇 = 空组 / 错簇）：阴影图大面积缺材质、
     * 存储深度被更低的表面顶替（实测同一纹素 GLB 0.6538 / nanite 0.6507，接收端全亮）。
     * 每个阴影视图渲染前刷新；单视图管线（主遍 / 旧逐视图阴影）不消费它（常量 0）。
     */
    private readonly m_uShadowView = uniform(0, "uint");
    /** 最近一帧的实例表 / 主渲染相机 / 帧场景（阴影视图在场景渲染前钩子里取用） */
    private m_instances: NaniteMesh[] = [];
    private m_mainCamera: Camera | null = null;
    private m_hookedScene: Object3D | null = null;
    private m_hookedPrevious: ((...args: unknown[]) => void) | null = null;
    /**
     * 绘制段根（渲染器自有）：同资产跨父节点/锚点共享批处理段，段根不能挂任何
     * 用户节点——首个实例的父节点被移除时，所有实例的段会一起被带走。段根挂在
     * 帧场景根，showSegments 每帧仍按父链逆矩阵恒等化（与 models 的 RTE 世界矩阵同帧）。
     */
    private m_renderRoot: Group | null = null;
    private m_renderRootScene: Object3D | null = null;
    private readonly m_scratchViewProjection = new Matrix4();
    /** 合并剔除的相机位姿推导用临时量（three LightShadow.updateMatrices 的 _lookTarget 等价物） */
    private readonly m_lookTarget = new Vector3();
    private readonly m_scratchLocalToClip = new Matrix4();
    /**
     * 阴影视图观测（HUD / 单元测试）：本帧渲染的阴影视图数与提交的实例数；frames = 渲染过阴影视图的
     * 累计帧数（引擎隔帧更新阴影时，单元测试按它等"阴影帧"而不是 rAF 帧）
     */
    readonly shadowStats = { views: 0, instances: 0, frames: 0 };
    /**
     * 最近一个阴影视图（帧末 = 最后一个级联）：相机、阴影图尺寸与阴影图渲染目标。单元测试对账
     * 阴影视图割集 / 深度缓冲 / 阴影图用——帧内各阴影视图依次复用同一批阴影视图割管线，
     * 帧末它们的回读结果就对应这最后一个视图。
     */
    lastShadowView: NaniteShadowViewRecord | null = null;
    /**
     * 两遍遮挡的后遍阶段协调（UE 主 pass → BuildHZBFurthest → OCCLUSION_POST → PostPassBinning →
     * 后遍光栅，NaniteCullRaster.cpp:7003-7084）：本帧会派发主遍光栅的光栅器、尚未完成主遍派发的
     * 数、本帧割重跑过的管线。后遍只在本帧有割重跑时运行——被遮挡候选只在割重跑时产生，逐帧重跑
     * 会把同一批记录反复追加进可见簇缓冲。
     */
    private m_frameRasters: NaniteSoftwareRaster[] = [];
    private m_mainPending = 0;
    private m_cutPipelines: GpuCutPipeline[] = [];
    private readonly m_postPhase = (renderer: WebGPURenderer): void => {
        if (this.m_mainPending > 0 && --this.m_mainPending === 0) {
            this.runPostOcclusion(renderer);
        }
    };
    /** 后遍硬件段（每割管线一个分块；消费后遍分箱的硬件绘制参数） */
    private readonly m_postSegments = new WeakMap<GpuCutPipeline, BatchedSegments>();
    private readonly m_postSegmentList: BatchedSegments[] = [];
    private readonly m_batchedPostMaterials = new WeakMap<
        GpuCutPipeline,
        { wpo: NaniteWpoBinding | null; materials: Material[] }
    >();
    /** 帧中 HZB 深度来源的身份编号（按光栅目标对象分配） */
    private readonly m_targetIds = new WeakMap<object, number>();
    private m_nextTargetId = 1;

    get errorTargetPx(): number {
        return this.m_errorTargetPx;
    }
    set errorTargetPx(value: number) {
        this.m_errorTargetPx = Math.max(value, 0.01);
    }

    /**
     * 给资产挂 / 摘 WPO 材质图（UE 材质的 World Position Offset）。实例是否求值由各 NaniteMesh 的
     * worldPositionOffset 决定。更换材质图后：该资产的软光栅器（内核里逐顶点求值）、硬件 / 阴影 /
     * 后遍批处理材质在下一帧惰性重建，已建的绘制段改指向新材质；割在下一帧重跑。
     */
    setWorldPositionOffset(asset: NaniteAsset, definition: NaniteWpoDefinition | null): void {
        if (!definition) {
            this.m_wpo.delete(asset);
        } else {
            this.m_wpo.set(asset, { definition, time: this.uTime });
        }
        for (const pipeline of this.pipelinesOf(asset)) {
            pipeline.invalidateCut();
        }
        const rasters = this.m_rasterList.filter(
            raster => raster.pipeline.resource === asset.resource
        );
        for (const raster of rasters) {
            for (const mesh of raster.resolveMeshes) mesh.removeFromParent();
            const index = this.m_rasterList.indexOf(raster);
            if (index >= 0) this.m_rasterList.splice(index, 1);
            this.m_rasters.delete(raster.pipeline);
        }
        for (const entry of this.m_segmentRegistry) {
            if (entry.group.pipeline.resource !== asset.resource) continue;
            const materials = this.batchedMaterialsFor(
                asset,
                entry.group.pipeline,
                entry.shadow,
                entry.post
            );
            entry.group.segments.forEach((segment, m) => {
                segment.material = materials[m];
            });
        }
    }

    /**
     * 资产级不透明度覆盖（HLOD 跨淡）：0..1，1 = 原始。直接作用于该资产的主遍 / 后遍
     * 批处理材质与软光栅 resolve 材质；已建段立即更新，新段在构建时继承当前因子。
     *
     * 材质归资产所有，因此同资产的多个实例共享同一淡出值（HLOD 每个 cell 一份资产，
     * 正好是需要的那一档粒度）。阴影 / 深度 pass 不参与淡出。
     */
    setAssetOpacity(asset: NaniteAsset, opacity: number, invertDither: boolean = false): void {
        const factor = Math.min(1, Math.max(0, Number.isFinite(opacity) ? opacity : 1));
        if (
            (this.m_assetOpacity.get(asset) ?? 1) === factor &&
            (this.m_assetInvertDither.get(asset) ?? false) === invertDither
        ) {
            return;
        }
        this.m_assetOpacity.set(asset, factor);
        this.m_assetInvertDither.set(asset, invertDither);
        const lists = this.m_fadeMaterialLists.get(asset);
        if (lists) {
            for (const entry of lists) {
                this.applyFadeOpacity(entry, factor, invertDither);
            }
        }
        // 软光栅路径：resolve 材质是工厂材质的独立克隆，单独套用因子
        for (const raster of this.m_rasterList) {
            if (raster.pipeline.resource === asset.resource) {
                raster.setOpacity(factor, invertDither);
            }
        }
        const resolve = this.m_resolveMaterials.get(asset);
        if (resolve) {
            const base = this.getMaterials(asset);
            resolve.forEach((material, index) => {
                material.color.w = (base[index]?.opacity ?? 1) * factor;
            });
        }
    }

    /**
     * Builds the screen-door mask for one opaque material clone. Alpha-tested
     * the material keeps its fixed alphaTest (texture mip chain preserves coverage); the mask multiplies
     * the diffuse alpha so a rejected pixel is discarded, never blended.
     */
    private createMaterialDither(material: Material, baseOpacity: number): ScreenDoorFade {
        const dither = createScreenDoorFade(baseOpacity);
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
        return dither;
    }

    private applyFadeOpacity(
        entry: NaniteFadeMaterials,
        factor: number,
        invertDither: boolean = false
    ): void {
        entry.materials.forEach((material, index) => {
            let dither = entry.dithers[index];
            if (material.transparent) {
                // Intrinsically transparent material: uniform alpha is correct.
                material.opacity = entry.baseOpacity[index] * factor;
                return;
            }
            if (!dither && factor < 1) {
                // Opaque material entering a fade: switch it to dithered coverage
                // (UE dithered LOD transition) instead of alpha blending.
                dither = this.createMaterialDither(material, entry.baseOpacity[index]);
                entry.dithers[index] = dither;
            }
            if (dither) {
                dither.set(factor, invertDither);
                return;
            }
            // Not fading: keep the original opaque material untouched.
            material.opacity = entry.baseOpacity[index];
            if (material.transparent !== entry.baseTransparent[index]) {
                material.transparent = entry.baseTransparent[index];
                material.needsUpdate = true;
            }
        });
    }

    /** 资产的全部割管线（主视图 / 阴影视图） */
    private pipelinesOf(asset: NaniteAsset): GpuCutPipeline[] {
        const out: GpuCutPipeline[] = [];
        for (const mesh of this.m_active) {
            if (mesh.asset !== asset) continue;
            const entry = this.m_renderables.get(mesh);
            if (entry) out.push(entry.pipeline);
        }
        return out;
    }

    /**
     * 一个实例的 WPO 输入（实例表 INSTANCE_WPO_*；UE PrimitiveData 的 WPO 部分 + InstanceDrawDistSq）：
     *   LocalWPOExtent = |MaxWPOExtent × InvNonUniformScale|（NaniteSceneCommon.ush:56-60）；
     *   距离² = 实例包围盒中心（LocalBoundsCenter × LocalToTranslatedWorld）到剔除视图原点（RTE 原点）的距离²；
     *   图元不求值 → limitDistanceSq = −1；不按距离关闭 → +∞；否则 = 禁用距离²。
     */
    /**
     * 设置全局风（UE WindDirectionalSource 的对应物）：风向（度）/ 风强（米，摆幅全开时的
     * 位移上限）/ 相位推进速度。风强为 0 = 全部风动分量归零（与未参与风动逐像素一致）。
     * 作用范围 = 显式声明 `mesh.windSway` 的资产（图元自动接线），见 applyWindSwayIfPresent。
     */
    setWind(params: { directionDeg?: number; strength?: number; speed?: number }): void {
        if (params.directionDeg !== undefined || params.strength !== undefined) {
            const angle = ((params.directionDeg ?? this.m_windDirectionDeg) * Math.PI) / 180;
            this.m_windDirectionDeg = params.directionDeg ?? this.m_windDirectionDeg;
            const strength = Math.min(Math.max(params.strength ?? this.m_windStrength, 0), 1);
            this.uWindDirStrength.value.set(Math.cos(angle) * strength, Math.sin(angle) * strength);
            this.m_windStrength = strength;
            // 风强为 0 = 关风：摆幅与依附一并归零（UE WindVector = 0 + WindGlobal.y = 0 的组合）
            this.uWindSway.value = strength > 0 ? this.m_windSwayMagnitude : 0;
            this.uWindAdherence.value = strength > 0 ? this.m_windAdherence : 0;
        }
        if (params.speed !== undefined) {
            this.m_windSpeed = params.speed;
        }
    }

    /** 当前全局风状态（面板回读；与 setWind 输入同口径，缺省 = 关风） */
    get wind(): { directionDeg: number; strength: number; speed: number } {
        return {
            directionDeg: this.m_windDirectionDeg,
            strength: this.m_windStrength,
            speed: this.m_windSpeed
        };
    }
    private m_windDirectionDeg = 0;
    private m_windStrength = 0;
    private m_windSwayMagnitude = 0.35;
    private m_windAdherence = 0.01;

    /**
     * 图元自动接线：实例声明了 windSway 就为它的资产编译（或复用）风动材质图并置求值开关——
     * 用户从加载到出效果不需要手写 NaniteWpoDefinition。
     */
    private applyWindSwayIfPresent(mesh: NaniteMesh): void {
        const params = mesh.windSway;
        if (params == null) {
            return;
        }
        // 开关跟随全局风强：强度 0 时实例走非 WPO 路径（裁剪坐标与未参与逐位一致）；
        // 每帧刷新——运行时改风强立即生效
        mesh.worldPositionOffset = this.m_windStrength > 0;
        mesh.worldPositionOffsetDisableDistance = mesh.worldPositionOffsetDisableDistance || 150;
        const asset = mesh.asset;
        const fingerprint = JSON.stringify(params);
        if (this.m_windSwayCompiled.get(asset) === fingerprint) {
            return;
        }
        // 烘焙了 SpeedTree 风通道的资产走全层预设（Global+Branch+Leaf，UE 调度）；
        // 普通资产保持 Global-only 的 windSway（GlobalWind 是唯一不需要通道的层）
        const bounds = { min: asset.meta.boundsMin, max: asset.meta.boundsMax };
        const definition = asset.meta.hasWind
            ? compileSpeedTreeWind(
                  this.m_windUniforms,
                  this.m_speedTreeUniforms,
                  params as NaniteSpeedTreeParams,
                  bounds
              ).definition
            : compileWindSway(this.m_windUniforms, params, bounds).definition;
        this.setWorldPositionOffset(asset, definition);
        this.m_windSwayCompiled.set(asset, fingerprint);
    }

    private instanceWpo(mesh: NaniteMesh): NaniteInstanceWpo | null {
        const definition = this.m_wpo.get(mesh.asset)?.definition;
        if (!definition || !mesh.worldPositionOffset) {
            return null;
        }
        const m = mesh.matrixWorld.elements;
        const axisScale = (c: number): number =>
            Math.max(1e-6, Math.hypot(m[c], m[c + 1], m[c + 2]));
        const disable = mesh.worldPositionOffsetDisableDistance;
        return {
            extent: [
                Math.abs(definition.maxExtent[0] / axisScale(0)),
                Math.abs(definition.maxExtent[1] / axisScale(4)),
                Math.abs(definition.maxExtent[2] / axisScale(8))
            ],
            distanceSq: this.worldSphere(mesh).center.lengthSq(),
            limitDistanceSq: disable > 0 ? disable * disable : Infinity
        };
    }

    /** Last frame's scene depth + projection; null disables occlusion culling. */
    setOcclusionSource(source: OcclusionSource | null): void {
        this.m_occlusion = source;
    }

    /**
     * 速度 MRT 的提供者（`MapView.updateNaniteInstances` 每帧注入）。
     * 软光栅 resolve 用逐实例 UVP 对重建速度（见 `NaniteSoftwareRaster.setVelocityProvider`）；
     * 硬件批处理段此前走场景 pass 的相机-only velocity（真实顶点世界点 + ΔC），对移动模型
     * 同样瞎（物体自身位移不在相机项里），现同样改用实例表 UVP 对（`buildBatchedMaterials`，
     * 仅主视图段）。阴影视图没有 velocity MRT，`m_shadowRasterList` 不接。
     */
    setVelocityProvider(provider: NaniteVelocityProvider | null): void {
        if (this.m_velocityProvider === provider) return;
        this.m_velocityProvider = provider;
        this.m_velocityActive = provider?.velocityMrtActive === true;
        for (const raster of this.m_rasterList) {
            raster.setVelocityProvider(provider);
        }
    }

    /** Per-frame instance statistics (observability: HUD / diagnostics). */
    readonly stats = {
        /** Instances collected from the scene graph this frame. */
        instances: 0,
        /** Instances that passed the CPU frustum test. */
        visible: 0,
        /** Instances submitted to a GPU cut pipeline (bounded by the pipeline pool). */
        submitted: 0,
        /** 本帧主视图的 MaxPixelsPerEdge 乘子（r.Nanite.ViewMeshLODBias；1 = 无补偿） */
        mainViewMaxPixelsPerEdgeMultiplier: 1,
        /** 本帧主视图实际使用的屏幕误差目标（像素）= errorTargetPx × 上一项 */
        mainViewErrorTargetPx: 1
    };

    update(instances: NaniteMesh[], frame: NaniteFrameState): void {
        this.releaseRemoved(instances);

        const renderer = frame.renderer as unknown as ComputeRenderer & RendererWithBufferSize;
        // Nanite 视图 = 场景 pass 的像素网格（UE FPackedView.ViewSizeAndInvSize，割集的
        // LOD 比例由它推导）：FSR 把场景 pass 降到显示分辨率以下时，割集 / 软光栅 /
        // resolve 必须一起跟过去，否则 resolve 按渲染目标像素索引只会读到可见性缓冲的
        // 左上角。可见性缓冲仍按绘制缓冲分配（UE 的 RasterContextSize，视图是其子矩形），
        // 动态分辨率改比例时不必重建。
        renderer.getDrawingBufferSize(this.m_drawingBuffer);
        const viewSize = resolveNaniteViewSize(
            this.m_drawingBuffer.x,
            this.m_drawingBuffer.y,
            frame.scenePassSize
        );
        this.m_viewport.set(viewSize.width, viewSize.height);
        // r.Nanite.ViewMeshLODBias（DeferredShadingRenderer.cpp:1636-1647）：时域上采样的
        // 主视图把误差目标乘 1/LODScaleFactor。比例的两个网格都用本帧实际值：视图是
        // resolveNaniteViewSize 裁决后的那个（与 k 同源），输出网格 = 绘制缓冲。目标一变
        // 割指纹自动失效（NaniteCutPipeline.prepareViews mix(errorTargetPx)），动态分辨率
        // 变档时随之重割。
        this.m_mainViewMppe = resolveMaxPixelsPerEdgeMultiplier(
            frame.temporalUpscale === true,
            this.m_drawingBuffer,
            viewSize,
            this.m_viewMeshLodBias
        );
        this.stats.mainViewMaxPixelsPerEdgeMultiplier = this.m_mainViewMppe;
        this.stats.mainViewErrorTargetPx = this.m_errorTargetPx * this.m_mainViewMppe;
        const viewportHeight = viewSize.height;
        const viewportWidth = viewSize.width;
        const camera = frame.camera;
        // 阴影视图（UE 每个阴影视图各自剔除）在本帧场景渲染前钩子里取用：全部实例、主相机、场景
        this.m_instances = instances;
        this.m_mainCamera = camera;
        this.hookScene(frame.scene);
        // 段根 = 渲染器自有（同资产跨父节点共享批处理段，生命周期不随用户节点）
        const renderRoot = this.ensureRenderRoot(frame.scene);

        // windSway 图元自动接线（在批处理编译前）；全局相位按 dt 推进（UE WindGlobal.x）
        {
            const now = performance.now() / 1000;
            if (this.m_windLastAt < 0) {
                this.m_windLastAt = now;
            }
            const dt = Math.min(0.1, now - this.m_windLastAt);
            this.m_windLastAt = now;
            if (this.m_windStrength > 0) {
                this.uWindPhase.value += dt * this.m_windSpeed;
            }
        }
        // 上一帧点亮的阴影专用物体全部熄灭（引擎 CSM 的投射物闸门按"可见投射物"统计：
        // 没有实例投射阴影的帧不能让闸门空开）；本帧的阴影视图会重新点亮提交了的分块
        for (const segments of this.m_shadowSegmentList) {
            segments.root.visible = false;
        }
        for (const segments of this.m_shadowPostSegmentList) {
            segments.root.visible = false;
        }
        for (const mesh of this.m_shadowSnapMeshes) {
            if (mesh !== null && mesh !== undefined) {
                mesh.visible = false;
            }
        }
        this.shadowStats.views = 0;
        this.shadowStats.instances = 0;

        // CPU 实例剔除：视锥外的实例不进 GPU 割（同时也把每 asset 的活跃实例
        // 数压到 GPU 割缓冲的上限内——compact 索引按实例分段，显存是硬约束）。
        // 视锥必须从 RTE 渲染相机自建：frame.frustum 是 geo 帧的（VisibleTileSet），
        // 和实例的 RTE 世界包围球不在同一坐标系。
        const view = new Matrix4()
            .compose(camera.position, camera.quaternion, camera.scale)
            .invert();
        const viewProjection = new Matrix4().multiplyMatrices(camera.projectionMatrix, view);
        const frustum = new Frustum().setFromProjectionMatrix(
            viewProjection,
            camera.coordinateSystem,
            camera.reversedDepth
        );
        const software = this.rasterizer === "software";
        // WPO 材质图的时间输入（UE VertexParameters.Time，秒）
        this.uTime.value = performance.now() / 1000;
        this.m_frameRasters = [];
        this.m_mainPending = 0;
        this.m_cutPipelines = [];
        this.m_capabilities ??= detectNaniteCapabilities(frame.renderer as WebGPURenderer);
        const vis = software
            ? this.ensureVisibilityBuffer(
                  frame.renderer,
                  this.m_capabilities.visibilityWrite,
                  this.m_drawingBuffer.x,
                  this.m_drawingBuffer.y
              )
            : null;
        // resolve 全屏三角形先整体隐藏，本帧有提交的 pipeline 再显示
        for (const raster of this.m_rasterList) {
            for (const mesh of raster.resolveMeshes) mesh.visible = false;
        }
        const visible: NaniteMesh[] = [];
        const distances = new Map<NaniteMesh, number>();
        for (const mesh of instances) {
            mesh.updateWorldMatrix(true, false);
            this.applyWindSwayIfPresent(mesh);
            const sphere = this.worldSphere(mesh);
            if (frustum.intersectsSphere(sphere)) {
                visible.push(mesh);
                // RTE 相机在原点：球心模长即距离（排序用平方即可）。
                distances.set(mesh, sphere.center.lengthSq());
            }
        }
        // 割缓冲按实例分段，显存有硬上限：可见实例超过上限时按距离由近及远提交，
        // 保证被截掉的是远处实例而不是任意插入序。
        visible.sort((a, b) => (distances.get(a) ?? 0) - (distances.get(b) ?? 0));

        // instance-major：按 asset 分组，一个 compute dispatch 覆盖该 asset 的全部实例
        this.stats.instances = instances.length;
        this.stats.visible = visible.length;
        this.stats.submitted = 0;

        // 视锥外/超出容量的实例不画：先把已建好的段隐藏，命中者再显示。
        // （segment.frustumCulled = false，隐藏必须显式做，否则上一帧的间接命令会继续画。）
        for (const asset of this.m_batchedAssets) {
            const batched = this.m_batched.get(asset);
            if (batched) {
                for (const chunk of batched) {
                    if (chunk) chunk.root.visible = false;
                }
            }
        }

        const capacity = this.m_maxInstances * this.m_maxPipelineChunks;
        const groups = new Map<NaniteAsset, NaniteMesh[]>();
        for (const mesh of visible) {
            const list = groups.get(mesh.asset);
            if (list) {
                // 可见实例超出割池总容量时远处实例不画（visible 已按距离升序）。
                if (list.length < capacity) list.push(mesh);
            } else {
                groups.set(mesh.asset, [mesh]);
            }
        }

        for (const [asset, meshes] of groups) {
            // 槽位决定分块，分块内实例号每帧按提交顺序重排（间接命令随之重写）。
            // 批处理段挂渲染器自有根（不是实例父节点），按分块惰性创建
            const batches = new Map<GpuCutPipeline, PipelineBatch>();
            for (const mesh of meshes) {
                const entry = this.ensureRenderables(mesh);
                if (!entry) {
                    continue; // 槽位耗尽：超出割池容量，本帧不画
                }
                let batch = batches.get(entry.pipeline);
                if (!batch) {
                    batch = { meshes: [], entries: [] };
                    batches.set(entry.pipeline, batch);
                }
                batch.meshes.push(mesh);
                batch.entries.push(entry);
            }

            for (const [pipeline, batch] of batches) {
                this.stats.submitted += batch.meshes.length;
                for (const mesh of batch.meshes) {
                    mesh.updateWorldMatrix(true, false);
                }
                const models = batch.meshes.map(mesh => mesh.matrixWorld);
                pipeline.loadedPages = asset.loadedPages;
                pipeline.setParams(this.mainViewErrorTargetPx(), this.m_hwEdgePx);
                // 硬件模式 = UE NANITE_RENDER_FLAG_FORCE_HW_RASTER：全部簇走硬件光栅
                pipeline.setForceHardwareRaster(!software);
                renderablesDeclare(pipeline, renderer);
                // 阶段一：CPU 实例表 + reset。HZB/main/copy/finalize 在收集完所有
                // asset 的 pipeline 后分阶段派发（共享 HZB 只归约一次、各 reset 的
                // 共享计数清零必须先于一切 main）
                const prepared = pipeline.prepareInstances(
                    renderer,
                    camera,
                    models,
                    viewportHeight,
                    viewportWidth,
                    this.m_occlusion,
                    batch.meshes.map(mesh => this.instanceWpo(mesh)),
                    // UE FPackedViewParams::RasterContextSize = 绘制缓冲：视图（场景 pass）是它的
                    // 子矩形，HZB 容量按它分配，视图尺寸随 FSR 变化时只改表不重建。
                    { width: this.m_drawingBuffer.x, height: this.m_drawingBuffer.y }
                );
                this.m_pending.push({ asset, pipeline, batch, prepared });
                this.m_pipelineMeshes.set(pipeline, batch.meshes);
                if (prepared) {
                    this.m_cutPipelines.push(pipeline);
                }
            }
        }

        // 帧间乒乓与清屏只在"本帧确有割集消费"时进行（UE AddClearVisBufferPass 的 bClearTarget）：
        // 缓存命中帧不 flip 不清，resolve 继续读上一填充的半区（UE 的 VisBuffer64[2] 双缓冲 +
        // PrevVisBuffer）。清屏 = FRasterClearCS 计算内核（NaniteVisibilityBuffer.flipAndClear）。
        if (vis && this.m_pending.length > 0) {
            vis.flipAndClear(renderer);
        }
        // 阶段二：共享 HZB 归约（跨 asset 每帧一次；无 pipeline 跑割则跳过）
        let anyPrepared = false;
        for (const p of this.m_pending) {
            if (p.prepared) {
                anyPrepared = true;
                break;
            }
        }
        if (anyPrepared) {
            this.m_sharedCut.dispatchHzb(renderer);
        }
        // 阶段三+四：main → 压实拷贝 → finalize（缓存命中帧整段跳过，复用上帧割集）
        for (const p of this.m_pending) {
            if (p.prepared) {
                p.pipeline.dispatchMain(renderer);
                p.pipeline.dispatchBinning(renderer);
            }
        }
        // 阶段五：点亮绘制段。硬件段（可见簇缓冲硬件段 → 分箱 HW 条目）在两种模式下都由
        // 硬件绘制段消费；软件/混合模式再让光栅器在场景 pass 里消费软件段并点亮 resolve 网格。
        // 必须在分箱 SCATTER 之后：绘制段的 drawIndirect 参数与分箱条目此时才就绪。
        for (const { asset, pipeline, batch } of this.m_pending) {
            // 槽位决定分块；段挂渲染器自有根（不挂实例父节点）
            const chunk = Math.floor(batch.entries[0].slot / this.m_maxInstances);
            this.showSegments(this.ensureBatchedChunk(asset, chunk, renderRoot, renderer));
            if (software) {
                // 割结果在可见簇缓冲 / 分箱条目：光栅器消费软件段写可见性缓冲
                // 后遍硬件段（UE PostPass 的 "HW Rasterize (Triangles)"）：与主遍段同一套材质置换，
                // 消费后遍分箱的绘制参数；后遍没有簇时实例数为 0
                this.showSegments(this.ensurePostSegments(asset, pipeline, renderRoot, renderer));
                const raster = this.getRaster(pipeline, asset);
                if (raster) {
                    // 两遍遮挡：有 resolve 网格（会触发 onScenePass）的光栅器计入本帧主遍派发
                    if (raster.resolveMeshes.length > 0) {
                        this.m_frameRasters.push(raster);
                        raster.onMainDispatched = this.m_postPhase;
                        this.m_mainPending++;
                    }
                    // resolve 材质 = 工厂材质本体（场景光照，与硬件路径同灯）
                    // 不传视/投影矩阵：两者都在场景 pass 里取相机当帧值（含 TAA
                    // 抖动；视矩阵取 three 实际使用的 matrixWorldInverse），见
                    // NaniteSoftwareRaster.onScenePass
                    raster.raster({
                        renderer: frame.renderer as WebGPURenderer,
                        instanceCount: batch.meshes.length,
                        viewportWidth: this.m_viewport.x,
                        viewportHeight: this.m_viewport.y,
                        nearPlane: camera.near,
                        models: pipeline.modelsData,
                        uvpRows: pipeline.lastUvpRows ?? undefined,
                        prevUvpRows: pipeline.lastPrevUvpRows ?? undefined
                    });
                    raster.addToScene(frame.scene);
                    for (const mesh of raster.resolveMeshes) mesh.visible = true;
                    raster.applyResolveMask();
                }
            }
        }
        this.m_pending.length = 0;
    }

    /** Drops per-instance renderables of a mesh. */
    release(mesh: NaniteMesh): void {
        const renderables = this.m_renderables.get(mesh);
        if (!renderables) {
            return;
        }
        // 不 dispose 段 geometry：其 attributes 与 index 和同一 asset 的全部实例共享
        // （per-asset pipeline 的 compact 索引/顶点缓冲），dispose 会释放共享 GPU
        // 缓冲，导致之后新建的实例没有索引可画。
        this.m_renderables.delete(mesh);
        this.freeSlot(mesh.asset, renderables.slot);
    }

    /**
     * Empty-scene freeze (`NaniteSystem` calls this once when the last instance
     * leaves the scene). `update()` is the only place that hides the resolve
     * meshes / segment roots / shadow depth mesh, and an empty instance list
     * used to skip it entirely — the full-screen `nanite-resolve-*` meshes then
     * kept drawing the last visibility buffer (a frozen forest). Hides every
     * Nanite-owned object and drops the instance state; the scene hook is
     * detached too, so shadow passes do no Nanite work while the scene is empty.
     * The next `update()` re-hooks and re-shows what its frame needs.
     */
    deactivate(): void {
        for (const raster of this.m_rasterList) {
            for (const mesh of raster.resolveMeshes) {
                mesh.visible = false;
            }
        }
        // 主遍 / 后遍 / 阴影视图的批处理段（含硬件路由段）全在段根下，逐根隐藏
        // （段是共享对象，不能摘除；update 会按本帧提交重新点亮）。
        for (const entry of this.m_segmentRegistry) {
            entry.group.root.visible = false;
        }
        for (const mesh of this.m_shadowSnapMeshes) {
            if (mesh !== null && mesh !== undefined) {
                mesh.visible = false;
            }
        }
        // 旧实例表若留着，空场景里的阴影 pass 会拿它重新点亮段。
        this.m_instances = [];
        this.m_mainCamera = null;
        this.m_pending.length = 0;
        this.m_frameRasters.length = 0;
        this.m_mainPending = 0;
        // update() is what normally rewrites the per-frame counters; without it
        // they would keep reporting the last frame's instances forever.
        this.stats.instances = 0;
        this.stats.visible = 0;
        this.stats.submitted = 0;
        this.shadowStats.views = 0;
        this.shadowStats.instances = 0;
        this.unhookScene();
    }

    dispose(): void {
        this.unhookScene();
        for (const mesh of this.m_shadowSnapMeshes) {
            mesh?.removeFromParent();
        }
        this.m_shadowSnapMeshes = [];
        this.m_shadowSnaps = [];
        this.m_shadowSnapCopies.length = 0;
        // resolve 全屏网格挂在帧场景根（不是段根）：单独摘除，否则 dispose 之后
        // 仍在场景里画最后一张可见性缓冲。
        for (const raster of this.m_rasterList) {
            for (const mesh of raster.resolveMeshes) {
                mesh.removeFromParent();
            }
        }
        this.m_rasterList.length = 0;
        this.m_rasters = new WeakMap();
        for (const raster of this.m_shadowRasterList) {
            for (const mesh of raster.resolveMeshes) {
                mesh.removeFromParent();
            }
        }
        this.m_shadowRasterList.length = 0;
        this.m_shadowRasters = new WeakMap();
        // 段根归渲染器所有：销毁时整棵摘除（缓存里的 BatchedSegments.parent 指向它）。
        // 登记表里可能还有已从段根摘下的旧段（阴影池重建），逐个确认不在场景中。
        this.m_renderRoot?.removeFromParent();
        this.m_renderRoot = null;
        this.m_renderRootScene = null;
        for (const entry of this.m_segmentRegistry) {
            entry.group.root.removeFromParent();
        }
        this.m_segmentRegistry.length = 0;
        this.m_batchedAssets.length = 0;
        this.m_postSegmentList.length = 0;
        this.m_shadowSegmentList.length = 0;
        this.m_shadowPostSegmentList.length = 0;
        for (const mesh of this.m_active) {
            this.release(mesh);
        }
        this.m_active.clear();
    }

    private releaseRemoved(instances: NaniteMesh[]): void {
        const current = new Set(instances);
        for (const mesh of this.m_active) {
            if (!current.has(mesh)) {
                this.release(mesh);
            }
        }
        this.m_active = current;
    }

    private ensureRenderables(mesh: NaniteMesh): InstanceRenderables | null {
        const existing = this.m_renderables.get(mesh);
        if (existing) {
            return existing;
        }
        const asset = mesh.asset;
        const slot = this.allocateSlot(asset);
        if (slot === null) {
            return null;
        }
        const pipeline = this.getPipeline(asset, Math.floor(slot / this.m_maxInstances));
        pipeline.setParams(this.mainViewErrorTargetPx(), this.m_hwEdgePx);
        const renderables: InstanceRenderables = { pipeline, slot };
        this.m_renderables.set(mesh, renderables);
        return renderables;
    }

    /**
     * 每分块的硬件绘制段惰性创建：每 pipeline 分块 × 材质（光栅组）一个 Mesh，一条 drawIndirect
     * （UE HWRasterizeVS：实例化绘制，instanceCount = 该组硬件段簇数，每实例 NANITE_MAX_CLUSTER_TRIANGLES
     * × 3 个顶点；顶点着色器按 (InstanceID, VertexID) 从分箱硬件段拉取簇与三角形，材质 positionNode
     * 里解码）。段挂渲染器自有根（不是实例父节点），自身恒等矩阵——顶点级实例矩阵由
     * positionNode 从 models 取。
     * 透明材质（UE bTranslucent）在分箱时进硬件段，同样由这里的段绘制（材质自身透明）。
     */
    private ensureBatchedChunk(
        asset: NaniteAsset,
        chunk: number,
        parent: Object3D,
        renderer: ComputeRenderer
    ): BatchedSegments {
        const cache = this.m_batched;
        const assets = this.m_batchedAssets;
        const existingList = cache.get(asset);
        if (existingList && existingList[chunk]) {
            return existingList[chunk];
        }
        let list = existingList;
        if (!list) {
            list = [];
            cache.set(asset, list);
            assets.push(asset);
        }
        const vertex = this.getVertexStorage(asset);
        const pipeline = this.getPipeline(asset, chunk);
        pipeline.setParams(this.mainViewErrorTargetPx(), this.m_hwEdgePx);
        renderablesDeclare(pipeline, renderer);
        const created = this.buildSegments(
            asset,
            pipeline,
            parent,
            this.getBatchedMaterials(asset, pipeline, vertex),
            `nanite-batched-${chunk}`,
            false
        );
        created.chunk = chunk;
        list[chunk] = created;
        return created;
    }

    /**
     * 一个割管线分块的硬件绘制段：每材质（光栅组）一个 Mesh + 一条 drawIndirect（UE HWRasterizeVS：
     * 实例化绘制，instanceCount = 该组硬件段簇数，每实例 NANITE_MAX_CLUSTER_TRIANGLES × 3 个顶点；
     * 顶点着色器按 (InstanceID, VertexID) 从分箱硬件段拉取簇与三角形，材质 positionNode 里解码）。
     * 段挂渲染器自有根（不是实例父节点），自身恒等矩阵——顶点级实例矩阵由 positionNode
     * 从 models 取。透明材质（UE bTranslucent）在分箱时进硬件段，同样由这里的段绘制。
     * shadow = 阴影视图的段：只存在于阴影专用图层、投射阴影、包围球取无界（见 SHADOW_LAYER_BIT /
     * SHADOW_CASTER_BOUNDS）。创建后整体隐藏，由 showSegments 点亮。
     */
    private buildSegments(
        asset: NaniteAsset,
        pipeline: GpuCutPipeline,
        parent: Object3D,
        batchedMaterials: Material[],
        name: string,
        shadow: boolean,
        post = false
    ): BatchedSegments {
        const attributes = this.getAttributes(asset);
        const root = new Group();
        root.name = name;
        root.matrixAutoUpdate = false;
        root.visible = false;
        const segments: Mesh[] = [];
        const data = pipeline.data;
        for (let m = 0; m < batchedMaterials.length && m < data.materialCount; m++) {
            const geometry = new BufferGeometry();
            geometry.setAttribute("position", attributes.position);
            geometry.setAttribute("normal", attributes.normal);
            if (attributes.uv) {
                geometry.setAttribute("uv", attributes.uv);
            }
            // 无索引缓冲（drawIndirect）：顶点数据全部由材质 positionNode 从 storage 拉取。
            // 组 m 的绘制参数在 hwDrawArgsAttr 的字节偏移 m × NANITE_RASTERIZER_ARG_COUNT × 4。
            geometry.setIndirect(
                post ? pipeline.hwDrawArgsPostAttr : pipeline.hwDrawArgsAttr,
                m * RASTERIZER_ARG_COUNT * 4
            );
            if (shadow) {
                geometry.boundingSphere = SHADOW_CASTER_BOUNDS.clone();
            } else {
                geometry.boundingSphere = pipeline.bounds.clone();
                geometry.boundingBox = new Box3(
                    new Vector3(...asset.meta.boundsMin),
                    new Vector3(...asset.meta.boundsMax)
                );
            }
            const segment = new Mesh(geometry, batchedMaterials[m]);
            segment.name = `${name}-${m}`;
            segment.frustumCulled = false; // culling happens per cluster in compute
            segment.receiveShadow = !shadow;
            segment.castShadow = shadow;
            if (shadow) {
                segment.layers.set(SHADOW_LAYER_BIT);
            }
            segment.matrixAutoUpdate = false;
            segments.push(segment);
            root.add(segment);
        }
        parent.add(root);
        const created: BatchedSegments = { pipeline, chunk: -1, root, segments, parent };
        this.m_segmentRegistry.push({ group: created, shadow, post });
        return created;
    }

    /**
     * 点亮一批段。恒等化段的世界矩阵：positionNode 已输出 RTE 世界坐标，anchor
     * 父链矩阵若再乘一次会把段送出屏幕（实例矩阵已含同一变换）。
     *
     * 恒等化必须在【本次绘制前】生效。只写 matrix + 脏标记时，matrixWorld 要等下一次
     * scene.updateMatrixWorld 遍历才重算；而阴影视图的顺序是 遍历 → onBeforeRender（本钩子）→
     * 绘制——绘制用的是上一次遍历留下的旧逆矩阵（上一帧父矩阵的逆），实例矩阵却是本帧新鲜的：
     * 运动中段被多乘 P(t)·P(t−1)⁻¹ = 一个相机步长的平移（实机：zoom 每帧段世界矩阵平移 2.5m、
     * 随阻尼衰减，静止为 0）= Nanite 投射物的影子每帧偏一个相机步长、停下才收敛（"影子慢一拍"）；
     * 普通网格不经此段，影子正常。UE HWRasterizeVS 直接用当帧 PrimitiveData
     * （LocalToTranslatedWorld）变换顶点，没有节点变换这一层，不存在此滞后。
     */
    private showSegments(batched: BatchedSegments): void {
        const parent = batched.parent;
        // 父链取本帧矩阵（RTE 偏移在祖先的局部矩阵里，逐级重算，不依赖遍历时机）
        parent.updateWorldMatrix(true, false);
        batched.root.matrix.copy(parent.matrixWorld).invert();
        // 立即重算 root 与全部段的 matrixWorld（root.matrixAutoUpdate = false，matrix 不被覆盖；
        // 段局部矩阵恒等 → 段世界矩阵 = root 的逆矩阵）
        batched.root.updateMatrixWorld(true);
        batched.root.visible = true;
    }

    /**
     * 批处理材质：positionNode/normalNode/uvNode 全 storage 顶点拉取（序号 = vertex_index）。
     * shadow = true（阴影视图的批处理段）再加 UE HWRasterize 的 DEPTH_ONLY 置换：
     *   NaniteRasterizer.usf:2699-2705  const bool bNearClip = …; if (!bNearClip) Out.Position.z = 0.5f * Out.Position.w;
     *   NaniteRasterizer.usf:3295-3310  SvPosition = float4(In.Position.xy, In.Clip.z / In.Clip.w, In.Clip.w)
     *                                   → FVisBufferPixel(PixelPos, PixelValue, SvPosition.z)，Write 前 Depth = saturate(Depth)
     * three 的对应物：castShadowPositionNode（阴影 pass 的覆盖材质取它当位置节点）承担顶点着色器的
     * 深度钳制；depthNode 承担片元写出的深度（UE 是 InterlockedMax 进 OutDepthBuffer，本仓硬件段
     * 直画阴影图 = 已裁定的平台适配，深度比较 GreaterEqual 等价取最大）。
     */
    private getBatchedMaterials(
        asset: NaniteAsset,
        pipeline: GpuCutPipeline,
        vertex: NaniteVertexStorage,
        shadow = false,
        post = false
    ): Material[] {
        const wpo = this.m_wpo.get(asset) ?? null;
        const cache = post ? this.m_batchedPostMaterials : this.m_batchedMaterials;
        const cached = cache.get(pipeline);
        // 条目记住构建时的 WPO 绑定：资产换了材质图（条目对象身份不同）就重建
        if (cached && cached.wpo === wpo) {
            return cached.materials;
        }
        const materials = this.buildBatchedMaterials(asset, pipeline, vertex, shadow, post, wpo);
        cache.set(pipeline, { wpo, materials });
        // 已建的段改指向重建的材质（主遍 / 后遍 / 阴影各自缓存，按管线与用途区分）
        for (const entry of this.m_segmentRegistry) {
            if (entry.group.pipeline !== pipeline) continue;
            if (entry.shadow !== shadow || entry.post !== post) continue;
            entry.group.segments.forEach((segment, m) => {
                segment.material = materials[m];
            });
        }
        return materials;
    }

    /** 批处理材质的构建（不缓存；缓存与失效见 getBatchedMaterials） */
    private buildBatchedMaterials(
        asset: NaniteAsset,
        pipeline: GpuCutPipeline,
        vertex: NaniteVertexStorage,
        shadow: boolean,
        post: boolean,
        wpo: NaniteWpoBinding | null
    ): Material[] {
        const base = this.getMaterials(asset);
        const models = pipeline.modelsNode;
        const positions = vertex.positions;
        const normals = vertex.normals;
        const uvs = vertex.uvs;
        // UE HWRasterizeVS（NaniteRasterizer.usf:3161-3222）的输入表：光栅组元数据 / 分箱条目 /
        // 可见簇记录 / 簇的三角形区间与源索引
        const binMeta = post ? pipeline.binMetaPostNode : pipeline.binMetaNode;
        const binData = post ? pipeline.binDataPostNode : pipeline.binDataNode;
        const visible = pipeline.visibleClustersNode;
        const uints = pipeline.uintsNode;
        const out = base.map((src, group) => {
            // 工厂材质恒为节点材质（克隆保留 positionNode/uvNode 等槽位）
            const mat = src.clone();
            // 段挂实例父节点、自身矩阵 = 父矩阵的逆（showSegments）：modelMatrix 恒单位，位置节点输出
            // 的就是 RTE 世界坐标
            // UE HWRasterizeVS：实例化绘制（无索引缓冲）。InstanceID = 本光栅组硬件段的条目号；
            // FetchClusterRef<true>(InstanceID)（:155-181）取该组的分箱条目——本仓分箱时硬件段
            // 已排进组的 [SWCount, SWCount + HWCount) 区间（AllocateRasterGroupCluster：HW 接在 SW 段之后）。
            //   LocalTriIndex = VertexID / 3；corner = VertexID % 3；
            //   LocalTriIndex < TriRange.Num 时 TriIndex = TriRange.Start + LocalTriIndex，取该三角形的
            //   第 corner 个顶点；否则 Position = (0, 0, 0, 1)（退化三角形，不出片元）。
            // 合并多视图的阴影段：组键 = 视图 × 材质（binning 写入 recView*M+mat，软件光栅按
            // uGroupBase = viewIndex*组数 切片）——硬件段取分箱条目必须用同一视图基址，间接绘制
            // 参数 (v*M+m) 也按它切片；单视图管线组号 = 材质号，与旧布局一致。
            const groupIndex =
                shadow && pipeline.viewCount > 1
                    ? this.m_uShadowView.mul(uint(pipeline.materialCountValue)).add(uint(group))
                    : uint(group);
            const groupBase = groupIndex.mul(uint(BIN_META_STRIDE));
            const entryBase = binMeta
                .element(groupBase)
                .add(binMeta.element(groupBase.add(uint(1))))
                .add(instanceIndex)
                .mul(uint(BIN_DATA_STRIDE))
                .toVar();
            const visibleIndex = binData.element(entryBase).toVar();
            const packed = binData.element(entryBase.add(uint(1))).toVar();
            const rangeStart = packed.shiftRight(uint(8)).bitAnd(uint(0xff)).toVar();
            const rangeNum = packed.bitAnd(uint(0xff)).toVar();
            const localTriIndex = vertexIndex.div(uint(3)).toVar();
            const corner = vertexIndex.mod(uint(3)).toVar();
            const triValid = localTriIndex.lessThan(rangeNum).toVar();
            // GetVisibleCluster（UnpackVisibleCluster）→ 实例号、簇号
            const vb = visibleIndex.mul(uint(VISIBLE_CLUSTER_DWORDS)).toVar();
            const d0 = visible.element(vb).toVar();
            const d1 = visible.element(vb.add(uint(1))).toVar();
            const inst = d0
                .shiftRight(uint(17))
                .bitOr(d1.bitAnd(uint(0x1ff)).shiftLeft(uint(15)))
                .toVar();
            const cluster = d1.shiftRight(uint(9)).toVar();
            // DecodeTriangleIndices：srcIndex[(簇区间起点 + TriIndex) × 3 + corner]；
            // 打包值 = inst<<24 + 簇 arena 基址 + 簇内顶点槽位（与顶点池下标约定一致）
            const triIndex = rangeStart.add(localTriIndex).toVar();
            const srcSlot = uint(pipeline.layout.uSrcIndexOff)
                .add(
                    uints
                        .element(uint(pipeline.layout.uTriStart).add(cluster))
                        .add(triIndex)
                        .mul(uint(3))
                )
                .add(corner);
            const packedVertex = inst
                .shiftLeft(uint(24))
                .add(uints.element(uint(pipeline.layout.uArenaBase).add(cluster)))
                .add(uints.element(srcSlot))
                .toVar();
            const v = packedVertex.bitAnd(uint(0xffffff));
            const model = mat4FromStorage(models, inst.mul(uint(16)));
            const localPos = vec3(
                positions.element(v.mul(uint(3))),
                positions.element(v.mul(uint(3)).add(uint(1))),
                positions.element(v.mul(uint(3)).add(uint(2)))
            ).toVar();
            // SpeedTree 风通道（8 f32/顶点；无风资产 windNode 为 null → 通道 undefined）
            const windCh = vertex.wind
                ? {
                      a: vec4(
                          vertex.wind.element(v.mul(uint(8))),
                          vertex.wind.element(v.mul(uint(8)).add(uint(1))),
                          vertex.wind.element(v.mul(uint(8)).add(uint(2))),
                          vertex.wind.element(v.mul(uint(8)).add(uint(3)))
                      ),
                      b: vec4(
                          vertex.wind.element(v.mul(uint(8)).add(uint(4))),
                          vertex.wind.element(v.mul(uint(8)).add(uint(5))),
                          vertex.wind.element(v.mul(uint(8)).add(uint(6))),
                          vertex.wind.element(v.mul(uint(8)).add(uint(7)))
                      )
                  }
                : null;
            const localNormal = normalize(
                vec3(
                    normals.element(v.mul(uint(3))),
                    normals.element(v.mul(uint(3)).add(uint(1))),
                    normals.element(v.mul(uint(3)).add(uint(2)))
                )
            );
            // 三角形号超出区间（每实例固定 384 个顶点的补齐部分）：UE 输出 (0, 0, 0, 1) 的退化位置
            const worldPos = model.mul(vec4(localPos, 1.0)).xyz;
            // WPO（UE NaniteRasterizer.usf:2623-2645 硬件路径的顶点变换）：
            //   WorldPositionOffset = 0; if (Flags & NANITE_CULLING_FLAG_ENABLE_WPO) WorldPositionOffset = EvaluateWorldPositionOffset();
            //   PointTranslatedWorld = mul( float4( InputVert.Position, 1 ), LocalToWorld ).xyz + WorldPositionOffset;
            // 记录旗标逐簇开关；顶点阶段求值（UE 的 VertexParameters：局部位置 / 位移前世界位置 / 实例 / 时间）
            let worldPosFinal = worldPos;
            if (wpo) {
                const wpoOn = d0
                    .bitAnd(uint(0x1f))
                    .bitAnd(uint(NANITE_CULLING_FLAG.ENABLE_WPO))
                    .notEqual(uint(0))
                    .toVar();
                const offset = wpo.definition.offset({
                    positionLocal: localPos,
                    positionWorld: worldPos,
                    instanceTranslation: model.mul(vec4(0.0, 0.0, 0.0, 1.0)).xyz,
                    instanceIndex: inst,
                    time: wpo.time,
                    windA: windCh?.a,
                    windB: windCh?.b,
                    instanceLinear: model
                });
                worldPosFinal = select(wpoOn, worldPos.add(offset), worldPos).toVar();
            }
            mat.positionNode = select(triValid, worldPosFinal, vec3(0.0));
            // 逐实例速度（UVP 对重建，UE NaniteDepthExport.usf:185）：上一帧位置 =
            // INSTANCE_PREV_UVP × 局部顶点、本帧位置 = INSTANCE_UVP × 同一局部顶点
            // （两支 unjittered；场景 pass 的相机项对移动模型是瞎的——自身位移不在 ΔC 里，
            // 移动的车在 FSR 下拖鬼影）。顶点阶段求值（.toVertexStage() varying 化）。
            // 阴影段不接：阴影视图没有 velocity MRT。
            if (!shadow && this.m_velocityActive) {
                const instBase = inst.mul(uint(INSTANCE_STRIDE));
                const currClip = mat4FromStorage(
                    pipeline.instanceTableNode,
                    instBase.add(uint(INSTANCE_UVP))
                ).mul(vec4(localPos, 1.0));
                const prevClip = mat4FromStorage(
                    pipeline.instanceTableNode,
                    instBase.add(uint(INSTANCE_PREV_UVP))
                ).mul(vec4(localPos, 1.0));
                const velocity = sub(
                    currClip.xyz.div(currClip.w),
                    prevClip.xyz.div(prevClip.w)
                ).toVertexStage();
                (mat as MrtMaterial).mrtNode = mrt({ velocity });
            }
            if (shadow) {
                // UE NaniteRasterizer.usf:2699-2705：关闭近裁剪的视图把顶点放到恒定深度 0.5（绕开硬件
                // 深度裁剪；正交投影 clip.w = 1，x/y 不受 z 影响），真实深度由片元写出
                const viewPos = cameraViewMatrix.mul(vec4(worldPosFinal, 1.0));
                const clampedWorld = cameraWorldMatrix.mul(
                    vec4(viewPos.xy, this.m_uShadowHalfDepthZ, 1.0)
                ).xyz;
                // Padding vertices past the material run must degenerate, or the shadow pass
                // (which replaces positionNode with castShadowPositionNode) draws ghost triangles.
                mat.castShadowPositionNode = select(
                    triValid,
                    select(
                        this.m_uShadowDepthClamp.greaterThan(0.5),
                        clampedWorld,
                        worldPos
                    ),
                    vec3(0.0)
                );
                // UE NaniteRasterizer.usf:3295-3310 + NaniteWritePixel.ush:81-84：Clip.z / Clip.w 插值
                // 深度（与 three 自身的裁剪位置同式 P × V × M × local），深度钳制视图 saturate
                // （"When near clipping is disabled we need to move the geometry"）
                const clip = cameraProjectionMatrix.mul(viewPos);
                const clipZW = varying(vec2(clip.z, clip.w));
                const deviceZ = clipZW.x.div(clipZW.y);
                // Invalid padding vertices write the reversed-depth clear value (0) so they cast nothing.
                mat.depthNode = select(
                    triValid,
                    select(
                        this.m_uShadowDepthClamp.greaterThan(0.5),
                        clamp(deviceZ, 0.0, 1.0),
                        deviceZ
                    ),
                    float(0)
                );
                // UE 阴影光栅用的是材质自己的单/双面判定（光栅器不翻面）：软件路径按同一判定剔除
                // 背面，硬件段不走 three 的 shadowSide 默认值（单面材质默认画背面），两条路径同一批面
                mat.shadowSide = mat.side;
            }
            // normal/uv 由 fragment 阶段消费，必须显式 varying 化：storage 拉取引用
            // u32 vertexIndex，three 以 flat varying（@interpolate(flat)）把它传进
            // fragment——每三角形只取引发顶点一个顶点的数据。UV 退化成每三角形一个
            // texel 的马赛克（叶卡近看整片纯色平板的根因），法线退化成块面受光。
            // varying() 强制顶点阶段取值 + 跨三角形线性插值。
            // normalNode 是【视空间】法线（three 的 materialNormal = normalView，
            // 默认链 = modelNormalMatrix × n → cameraViewMatrix → 片元 normalize）。
            // 实例矩阵块是 RTE 世界矩阵（positionNode = model × 局部位置），所以
            // 世界法线还必须乘 cameraViewMatrix：此前直接把世界法线当视空间法线
            // 交给着色，等于把法线按相机姿态（tilt/heading）转错了空间——硬件路径
            // 与 resolve（视空间法线）同一片叶子亮度差近 10 倍的根因。
            // varying 里只放依赖顶点的世界法线（storage 拉取必须在顶点阶段求值），
            // 视矩阵乘法、normalize、背面翻转（依赖片元内置量 frontFacing，
            // NodeMaterial.setupNormal 的自定义法线会丢掉默认路径的 faceDirection
            // 翻转）都在片元阶段做——与 three 默认链同构。
            const worldNormal = varying(model.mul(vec4(localNormal, 0.0)).xyz);
            const geomNormal = negateOnBackSide(
                normalize(cameraViewMatrix.mul(vec4(worldNormal, 0.0)).xyz)
            ).toVar();
            let normalNode: Node = geomNormal;
            // 拉取式 UV（片元阶段的 varying）；无 UV 存储时为 null
            let uvFetched: Node | null = null;
            if (uvs) {
                uvFetched = varying(
                    vec2(uvs.element(v.mul(uint(2))), uvs.element(v.mul(uint(2)).add(uint(1))))
                );
                // map 采样必须显式走拉取式 UV：MaterialNode.COLOR 的 map 节点用默认
                // uv() 属性（r187 MaterialReferenceNode texture(null) 不消费 uvNode），
                // 而 batched 索引是打包值（inst<<24|vtx），多实例时对 slot≥1 越界——
                // WebGPU 钳到末顶点 → 整树采样同一 texel（近看纯色平板的根因）。
                // colorNode 直接采样 map 即绕开该路径；alpha（alphaTest 用）随 vec4 保留。
                // map 槽位置空（贴图由 colorNode 持引用）：shadow pass 的 alpha 公式是
                // map.a(默认 uv) × colorNode.a——批处理段的 vertex_index 是打包值，默认
                // uv 属性钳位到末顶点 = 单 texel 垃圾，会污染阴影抠洞；置空后阴影 alpha
                // 只走 colorNode.a（拉取式 UV，正确）。
                // 颜色 = 基础色因子 × 贴图（glTF baseColor = baseColorFactor ×
                // baseColorTexture，线性空间）。因子取纯色引用：materialColor 在
                // 材质挂着 map 时是 color × map(默认 uv)，不是纯色。
                // 引用必须显式绑定到【本批处理材质】：materialReference 绑定的是"正在构建的
                // 材质"，阴影 pass 里 three 把 colorNode 移植到覆盖材质上求 alpha，那里的 color
                // 是 undefined（NodeMaterial:ShadowMaterial）→ 更新 uniform 时读 undefined.r 抛错。
                if (mat.map) {
                    mat.colorNode = texture(mat.map, uvFetched).mul(
                        reference("color", "color", mat)
                    );
                    mat.map = null;
                }
                // 金属度/粗糙度/AO/自发光同理必须显式接管（否则单纹素常数，见
                // NaniteMaterialSlots）；真实光栅化下隐式 LOD 有效
                wireStandardTextureSlots(mat, slot => texture(slot, uvFetched));
                // 切空间法线贴图：three 的切线架靠 uv() 属性求导（此处是哑值），
                // 换成 positionView / 拉取式 uv 的真实屏幕导数
                const normalMap = mat.normalMap as Texture | null | undefined;
                if (normalMap?.isTexture === true) {
                    normalNode = tangentSpaceNormalMap({
                        normal: geomNormal,
                        q0: positionView.dFdx(),
                        q1: positionView.dFdy(),
                        st0: uvFetched.dFdx(),
                        st1: uvFetched.dFdy(),
                        sample: texture(normalMap, uvFetched),
                        format: normalMap.format,
                        scale: materialReference("normalScale", "vec2"),
                        flip: node => negateOnBackSide(node)
                    });
                }
            }
            mat.normalNode = normalNode;
            // 固定 alphaTest（UE OpacityMaskClipValue）：覆盖率由 AlphaCutoutTexture 的
            // mip 链保持，材质不再挂逐 mip 降阈值的 alphaTestNode；three 的 alpha test
            // 读取 colorNode 的 alpha（colorNode 显式采样拉取式 UV 的贴图）。
            return mat;
        });
        // HLOD 跨淡：构建时套用当前资产因子，并把克隆登记到资产名下；后续 setAssetOpacity
        // 直接改写这些材质。基础材质保持源 alpha 因子不动，避免再次克隆时叠加。
        if (!shadow) {
            const fade: NaniteFadeMaterials = {
                materials: out,
                baseOpacity: base.map(material => material.opacity),
                baseTransparent: out.map(material => material.transparent),
                // Built on the first real fade only (see applyFadeOpacity):
                // assets that never fade must not pay for the noise pattern.
                dithers: out.map(() => null)
            };
            let lists = this.m_fadeMaterialLists.get(asset);
            if (!lists) {
                lists = [];
                this.m_fadeMaterialLists.set(asset, lists);
            }
            lists.push(fade);
            this.applyFadeOpacity(
                fade,
                this.m_assetOpacity.get(asset) ?? 1,
                this.m_assetInvertDither.get(asset) ?? false
            );
        }
        return out;
    }

    /** 实例的 RTE 世界包围球（asset 局部包围球 × 实例矩阵） */
    private worldSphere(mesh: NaniteMesh): Sphere {
        const asset = mesh.asset;
        let local = this.m_localSpheres.get(asset);
        if (!local) {
            const min = asset.meta.boundsMin;
            const max = asset.meta.boundsMax;
            const center = new Vector3(
                (min[0] + max[0]) / 2,
                (min[1] + max[1]) / 2,
                (min[2] + max[2]) / 2
            );
            const radius = center.distanceTo(new Vector3(max[0], max[1], max[2]));
            local = new Sphere(center, radius);
            this.m_localSpheres.set(asset, local);
        }
        // WPO：UE 实例的 LocalBoundsExtent 在 CPU 侧已含材质的位移范围（实例级剔除不外扩，GPU 只在
        // 节点级外扩）——实例求值 WPO 时包围球按 MaxWPOExtent 的最大分量（世界空间）扩大
        const definition = this.m_wpo.get(asset)?.definition;
        if (definition && mesh.worldPositionOffset) {
            const m = mesh.matrixWorld.elements;
            const scale = Math.max(
                Math.hypot(m[0], m[1], m[2]),
                Math.hypot(m[4], m[5], m[6]),
                Math.hypot(m[8], m[9], m[10])
            );
            const worldExtent = Math.max(
                Math.abs(definition.maxExtent[0]),
                Math.abs(definition.maxExtent[1]),
                Math.abs(definition.maxExtent[2])
            );
            return new Sphere(
                local.center.clone().applyMatrix4(mesh.matrixWorld),
                local.radius * scale + worldExtent
            );
        }
        return local.clone().applyMatrix4(mesh.matrixWorld);
    }

    /**
     * 每 asset 的割管线池：一个管线容纳 m_maxInstances 个实例的割状态，超过
     * 容量时按分块追加管线（compact 缓冲按实例分段，单缓冲受 WebGPU 绑定上限约束）。
     * 所有管线注入同一份共享视口资源（HZB 跨 asset 每帧只归约一次）。
     */
    private getPipeline(asset: NaniteAsset, chunk = 0): GpuCutPipeline {
        let pool = this.m_pipelines.get(asset);
        if (!pool) {
            pool = [];
            this.m_pipelines.set(asset, pool);
        }
        while (pool.length <= chunk) {
            const pipeline = new GpuCutPipeline(
                asset.resource,
                this.m_maxInstances,
                this.m_sharedCut
            );
            pipeline.setParams(this.mainViewErrorTargetPx(), this.m_hwEdgePx);
            pool.push(pipeline);
        }
        return pool[chunk];
    }

    // ---------------- 阴影视图（UE RenderShadowDepthAtlasNanite） ----------------

    /**
     * First-use construction ahead of the asset's first visible frame (UE
     * registers render state at mesh creation, not at first draw). Called by
     * `NaniteSystem.drainPrewarm` — one asset per rendered frame — when an HLOD
     * proxy finishes loading, so the level-switch frame does not pay:
     * cut-pipeline construction (CPU tables + kernel node graphs), vertex
     * storage buffers (hundreds of MB on coarse tiles), hardware/post segment
     * meshes and the software raster with its resolve materials.
     *
     * What deliberately stays on first use: WGSL/pipeline compilation for the
     * compute kernels (three r187 has no compile-only path for compute) and
     * for the render materials (compiling outside the live scene would key a
     * different lights node → a pipeline variant that the real frame would
     * miss). The cut fingerprint also stays untouched — prewarm never runs a
     * dispatch, so no GPU cut state is produced here.
     */
    prewarm(asset: NaniteAsset, renderer: ComputeRenderer): void {
        if (this.m_prewarmed.has(asset)) {
            return;
        }
        this.m_prewarmed.add(asset);
        const pipeline = this.getPipeline(asset, 0);
        const renderRoot = this.ensureRenderRoot(this.m_renderRootScene);
        // 段/后遍段/光栅器与顶点 GPU 缓冲：全部与渲染路径同一条惰性构造链，
        // 预热后首帧直接命中缓存。可见缓冲未初始化（首个渲染帧之前）时跳过
        // 光栅器——它依赖绘制缓冲尺寸，首帧会照旧惰性构建。
        this.ensureBatchedChunk(asset, 0, renderRoot, renderer);
        this.ensurePostSegments(asset, pipeline, renderRoot, renderer);
        this.getAttributes(asset);
        if (this.m_vis) {
            const raster = this.getRaster(pipeline, asset);
            // Resolve 网格平时由渲染路径的 raster.addToScene 挂场景；预热期先挂上
            // （幂等），boot 的 compileScene 才能把 resolve 材质也编译掉——它们是
            // 切层帧残留 render-pipeline 编译的最大一块。
            if (raster && this.m_renderRootScene) {
                raster.addToScene(this.m_renderRootScene);
            }
        }
    }

    private readonly m_prewarmed = new WeakSet<NaniteAsset>();

    /**
     * 每资产阴影视图的割管线池（分块规则同主 pass）：与主视图管线【分开】——同一帧里阴影视图
     * 的割集写在阴影 pass 之前就绪、主视图的割集要到主 pass 绘制时才被消费，共用一套管线会
     * 让后跑的阴影视图割集覆盖主视图割集。所有阴影视图管线共用 m_shadowShared（每个级联一个 HZB 槽，
     * 各级联轮流使用同一批管线：槽号在视图指纹里，换级联必重跑割）。
     */
    private getShadowPipeline(asset: NaniteAsset, chunk: number, views?: number): GpuCutPipeline {
        let pool = this.m_shadowPipelines.get(asset);
        if (!pool) {
            pool = [];
            this.m_shadowPipelines.set(asset, pool);
        }
        while (pool.length <= chunk) {
            // 多视图合批管线按级联数建行容量（行 = 实例 × 视图）；旧路径保持单视图
            const pipeline = new GpuCutPipeline(
                asset.resource,
                this.m_maxInstances,
                this.m_shadowShared,
                views !== undefined ? { views } : undefined
            );
            pipeline.setNearClip(true);
            pipeline.setParams(this.shadowErrorTargetPx(), this.m_hwEdgePx);
            // UE 原式：阴影视图割管线每帧无条件重割——RTE 相机平移不可见（zoom/pan 下
            // 阴影割指纹在相对系逐位不变），指纹缓存会把树深度内容冻住数帧再跳变（用户实测）
            pipeline.setForceRecut(true);
            pool.push(pipeline);
        }
        return pool[chunk];
    }

    /**
     * 阴影视图提供者（多视图合批的接线点）：返回本帧全部阴影视图的 CSM 级联灯。持有 CSM
     * 的组合层（示例页 / 宿主）把 `csm.lights` 交给 nanite；null = 旧版逐视图路径
     * （每级联各跑一遍完整剔除+分箱+光栅）。
     */
    setShadowViewsProvider(provider: (() => readonly DirectionalLight[]) | null): void {
        this.m_shadowViewsProvider = provider;
        this.m_mergedFallback = false;
        this.m_mergedLights = [];
        this.m_mergedChunks = [];
    }

    /**
     * 帧首钩子的合并剔除（UE RenderShadowDepthAtlasNanite：全部阴影视图各建一个 FPackedView
     * 后一次 DrawGeometry；NaniteInstanceCulling.usf:322-327 逐视图循环贯穿候选队列）：
     * CPU 逐视图投射物剔除 → 每资产并集分块 → 每管线一次 prepareViews（行 = 实例 × 视图，
     * view-major）→ 一次 dispatchMain + dispatchBinning（全部视图的记录一起分箱，
     * 组键 = 视图 × 材质）。每视图的光栅 / 后遍 / 绘制由 renderShadowViewSlice 在各自钩子做。
     * 失败（视图集不可用 / 管线视图数不符）返回 false，本帧回退旧逐视图路径。
     */
    private prepareShadowViewsMerged(
        compute: ComputeRenderer,
        width: number,
        height: number,
        ortho: boolean,
        clampToNearPlane: boolean,
        nearClip: boolean,
        projection: ArrayLike<number>,
        software: boolean
    ): boolean {
        const lights = this.m_shadowViewsProvider?.() ?? null;
        if (!lights || lights.length === 0 || lights.length > 8) {
            return false;
        }
        // 相机位姿从灯现推（three LightShadow.updateMatrices :46964-46969 同式）：
        // hook(0) 时其他级联 shadow 相机的矩阵是上一帧的，灯与 target 的是新鲜的
        const cameras: Camera[] = [];
        for (const light of lights) {
            const shadowCam = light.shadow.camera as Camera;
            shadowCam.position.setFromMatrixPosition(light.matrixWorld);
            this.m_lookTarget.setFromMatrixPosition(light.target.matrixWorld);
            shadowCam.lookAt(this.m_lookTarget);
            shadowCam.updateMatrixWorld();
            // CSM 的 updateFrustums 只在"级联范围变化 >4%/10%"时才重写 left/right + 投影——
            // 相机对象的 projectionMatrix 可能停留在旧状态；prepare 用它算 ViewToPixels/uvp，
            // 必须与阴影渲染实际用的范围一致（从当前 left/right/top/bottom 重算一遍）
            (
                shadowCam as unknown as { updateProjectionMatrix: () => void }
            ).updateProjectionMatrix();
            cameras.push(shadowCam);
        }
        if (!cameras.includes(this.lastShadowView?.camera ?? null)) {
            return false;
        }
        // 提供者接线晚于首个阴影帧时（页加载竞态），旧池按旧视图数创建——之后的每一帧合并
        // prepare 都会视图数不匹配而回退旧路径，两条路径逐帧混切 = 阴影闪烁/拖尾（实机抓到）。
        // 检测到旧池视图数不符：隐藏并摘除旧阴影段/光栅器，清池，按新级联数重建。
        const stalePoolAsset = (): NaniteAsset | null => {
            for (const mesh of this.m_active) {
                const pool = this.m_shadowPipelines.get(mesh.asset);
                if (pool !== undefined && pool.length > 0 && pool[0].viewCount !== cameras.length) {
                    return mesh.asset;
                }
            }
            return null;
        };
        if (stalePoolAsset() !== null) {
            if (!this.m_mergedWarned) {
                console.warn(
                    "[nanite] 阴影多视图：旧割管线池视图数 %d ≠ 级联数 %d，重建阴影割管线池",
                    (() => {
                        const pool = this.m_shadowPipelines.get(
                            stalePoolAsset() ?? this.m_active[0]?.asset
                        );
                        return pool?.[0]?.viewCount ?? -1;
                    })(),
                    cameras.length
                );
                this.m_mergedWarned = true;
            }
            for (const segments of this.m_shadowSegmentList) {
                segments.root.visible = false;
                segments.root.removeFromParent();
            }
            this.m_shadowSegmentList.length = 0;
            this.m_shadowSegments.clear();
            for (const segments of this.m_shadowPostSegmentList) {
                segments.root.visible = false;
                segments.root.removeFromParent();
            }
            this.m_shadowPostSegmentList.length = 0;
            this.m_shadowPostSegments.clear();
            this.m_shadowRasters.clear();
            this.m_shadowRasterList.length = 0;
            for (const mesh of this.m_active) {
                this.m_shadowPipelines.delete(mesh.asset);
            }
        }
        const slots = cameras.map(camera => this.shadowSlotOf(camera));
        const slotStates = slots.map(slot => this.m_shadowShared.slotState(slot));
        const useOrthoCull = ortho || clampToNearPlane;
        const clipZ: [number, number] = [-projection[10], projection[14]];
        // CPU 逐视图投射物剔除（UE NaniteInstanceCulling.usf:301-309 IsPrimitiveShown +
        // BoxCullFrustumOrtho）→ 每资产并集 + 视图位掩码
        const viewProjections = cameras.map(camera =>
            new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
        );
        const viewClipZ = cameras.map(
            camera =>
                [-camera.projectionMatrix.elements[10], camera.projectionMatrix.elements[14]] as [
                    number,
                    number
                ]
        );
        const byAsset = new Map<NaniteAsset, Map<NaniteMesh, number[]>>();
        const distances = new Map<NaniteMesh, number>();
        for (const mesh of this.m_instances) {
            if (mesh.castShadow !== true) {
                continue; // 阴影 pass 只画投射阴影的图元
            }
            mesh.updateWorldMatrix(true, false);
            const viewsHit: number[] = [];
            for (let v = 0; v < cameras.length; v++) {
                if (
                    !this.shadowViewCulls(
                        mesh,
                        viewProjections[v],
                        useOrthoCull,
                        nearClip,
                        viewClipZ[v]
                    )
                ) {
                    viewsHit.push(v);
                }
            }
            if (viewsHit.length === 0) {
                continue;
            }
            distances.set(mesh, this.worldSphere(mesh).center.lengthSq());
            let list = byAsset.get(mesh.asset);
            if (!list) {
                list = new Map();
                byAsset.set(mesh.asset, list);
            }
            list.set(mesh, viewsHit);
        }
        // 遮挡开关：全部视图都有上一帧金字塔才开（UE PrevAtlasHZB == nullptr 的视图不做遮挡判定；
        // 共享门控是全有或全无——合批的同一次派发里逐视图系数已在 views 表行上）
        const allHzb = slotStates.every(state => state !== null);
        this.m_shadowShared.uOcclusion.value = allHzb ? 1 : 0;
        const capacity = this.m_maxInstances * this.m_maxPipelineChunks;
        const chunks: ShadowChunk[] = [];
        let warned = this.m_mergedWarned;
        for (const [asset, casters] of byAsset) {
            const meshes = [...casters.keys()].sort(
                (a, b) => (distances.get(a) ?? 0) - (distances.get(b) ?? 0)
            );
            const batches = new Map<GpuCutPipeline, NaniteMesh[]>();
            for (let i = 0; i < meshes.length && i < capacity; i++) {
                const pipeline = this.getShadowPipeline(
                    asset,
                    Math.floor(i / this.m_maxInstances),
                    lights.length
                );
                let list = batches.get(pipeline);
                if (!list) {
                    list = [];
                    batches.set(pipeline, list);
                }
                list.push(meshes[i]);
            }
            for (const [pipeline, chunkMeshes] of batches) {
                if (pipeline.viewCount !== cameras.length) {
                    if (!warned) {
                        console.warn(
                            "[nanite] 阴影多视图：级联数变化（%d → %d），本帧回退逐视图路径",
                            pipeline.viewCount,
                            cameras.length
                        );
                        warned = true;
                    }
                    return false;
                }
                renderablesDeclare(pipeline, compute);
                pipeline.loadedPages = asset.loadedPages;
                pipeline.setParams(this.shadowErrorTargetPx(), this.m_hwEdgePx);
                pipeline.setNearClip(nearClip);
                pipeline.setForceHardwareRaster(!software);
                const perView: Matrix4[][] = [];
                const rowBases: number[] = [];
                const wpo = new Map<NaniteMesh, NaniteInstanceWpo | null>();
                for (const mesh of chunkMeshes) {
                    wpo.set(mesh, this.instanceWpo(mesh));
                }
                const inputs: ICullViewInput[] = [];
                let base = 0;
                for (let v = 0; v < cameras.length; v++) {
                    const list = chunkMeshes
                        .filter(mesh => casters.get(mesh)?.includes(v) === true)
                        .map(mesh => mesh.matrixWorld);
                    perView.push(list);
                    rowBases.push(base);
                    base += list.length;
                    const state = slotStates[v];
                    inputs.push({
                        camera: cameras[v],
                        models: list,
                        instanceWpo: list.map(matrix => {
                            for (const mesh of chunkMeshes) {
                                if (mesh.matrixWorld === matrix) {
                                    return wpo.get(mesh) ?? null;
                                }
                            }
                            return null;
                        }),
                        slot: slots[v],
                        fingerprintTag: slots[v],
                        hzbOffset: state?.offset ?? 0,
                        hzbDepthA: state?.depthA ?? 0,
                        hzbDepthB: state?.depthB ?? 1,
                        hzbOrtho: state?.ortho ?? false
                    });
                }
                // 合并阴影视图：视图矩形 = 整张阴影图，raster 上下文同尺寸（UE 阴影视图的
                // FPackedView 覆盖整个阴影图 → RasterContextSize == ViewRect 尺寸；阴影槽容量恒等于
                // 活动尺寸，跨级联尺寸不同也是各自的槽，不会互相顶掉）
                const cut = pipeline.prepareViews(compute, inputs, width, height, {
                    width,
                    height
                });
                chunks.push({
                    asset,
                    pipeline,
                    meshes: chunkMeshes,
                    perView,
                    rowBases,
                    wpo,
                    parent: this.m_renderRoot ?? (chunkMeshes[0].parent as Object3D),
                    cut
                });
            }
        }
        this.m_mergedWarned = warned;
        // 分阶段派发（同旧路径）：全部管线的 reset（prepareViews 内）已完 → 全部 main → 全部分箱
        let cutAny = false;
        for (const item of chunks) {
            if (item.cut) {
                item.pipeline.dispatchMain(compute);
                cutAny = true;
            }
        }
        for (const item of chunks) {
            if (item.cut) {
                item.pipeline.dispatchBinning(compute);
            }
        }
        this.m_mergedLights = lights;
        this.m_mergedSlots = slots;
        this.m_mergedChunks = chunks;
        this.m_mergedCut = cutAny;
        return true;
    }

    /**
     * 逐视图钩子（多视图合批的视图切片）：本视图的清屏 → 软光栅（读本视图的分箱区、写行段的
     * MVP）→ 硬件段（重绑本视图的间接区间）→ 帧中 HZB（本槽）→ 后遍剔除/分箱（候选按行视图
     * 过滤）→ 后遍光栅 → 后遍硬件段 → 深度写出三角 → 本槽终态 HZB（下一帧的 PrevAtlasHZB）。
     */
    private renderShadowViewSlice(
        renderer: WebGPURenderer,
        compute: ComputeRenderer,
        shadowCamera: Camera,
        width: number,
        height: number,
        ortho: boolean,
        projection: ArrayLike<number>,
        software: boolean
    ): void {
        const v = this.m_mergedLights
            .map(light => light.shadow.camera as Camera)
            .indexOf(shadowCamera);
        if (v < 0) {
            return;
        }
        // 阴影硬件段的视图基址（组键 = 视图 × 材质；见 m_uShadowView 注释）。钩子在
        // renderer.render 开头跑、段绘制在同一次 render 的末尾——uniform 先于本视图的绘制刷新。
        this.m_uShadowView.value = v;
        const slot = this.m_mergedSlots[v];
        const depth = this.ensureShadowDepth(width, height);
        const hzbSource = this.shadowHzbSource(depth, projection, ortho);
        let occlusion = false;
        if (software) {
            this.m_shadowShared.setRasterSource(slot, hzbSource);
            occlusion = this.m_shadowShared.activateSlot(slot);
        } else {
            this.m_shadowShared.activateSlot(0);
        }
        // 逐视图点亮前先熄灭全部阴影段：段按管线共享、间接区间按视图重绑定——上一视图的段若
        // 仍可见，会在本级联的阴影 pass 里把【别的视图】的簇画进本级联的阴影图（重影随级联
        // 轮换 = 用户实测的阴影闪烁）。旧路径无需此步：同一批段的间接参数每钩整体重写。
        for (const segments of this.m_shadowSegmentList) {
            segments.root.visible = false;
        }
        // 深度写出三角同理逐视图熄灭：每视图一枚（读各自的快照缓冲），上一视图的不熄灭
        // 会把别的视图的深度写进本级联的阴影图。
        for (const mesh of this.m_shadowSnapMeshes) {
            if (mesh !== null && mesh !== undefined) {
                mesh.visible = false;
            }
        }
        for (const segments of this.m_shadowPostSegmentList) {
            segments.root.visible = false;
        }
        // UE InitRasterContext：bClearTarget = true → 清本视图的深度缓冲（逐视图清 + 逐视图搬出）
        depth.clearForRaster(renderer);
        const rasters: NaniteSoftwareRaster[] = [];
        for (const item of this.m_mergedChunks) {
            const pipeline = item.pipeline;
            const rows = item.perView[v];
            this.shadowStats.instances += rows.length;
            // 硬件段：组 m 的绘制参数重绑到本视图区间 [(v×M+m)×ARG_COUNT×4 字节] 再点亮
            const segments = this.ensureShadowSegments(item.asset, pipeline, item.parent, compute);
            for (let m = 0; m < segments.segments.length; m++) {
                segments.segments[m].geometry.setIndirect(
                    pipeline.hwDrawArgsAttr,
                    (v * pipeline.materialCountValue + m) * RASTERIZER_ARG_COUNT * 4
                );
            }
            this.showSegments(segments);
            if (software && rows.length > 0) {
                const raster = this.getShadowRaster(pipeline, item.asset);
                if (raster) {
                    const rowBase = item.rowBases[v];
                    raster.raster({
                        instanceCount: rows.length,
                        viewportWidth: width,
                        viewportHeight: height,
                        nearPlane: shadowCamera.near,
                        models: pipeline.modelsData.subarray(
                            rowBase * 16,
                            (rowBase + rows.length) * 16
                        ),
                        viewIndex: v,
                        rowBase
                    });
                    rasters.push(raster);
                }
            }
        }
        for (const raster of rasters) {
            raster.onScenePass(renderer, shadowCamera);
        }
        // 两遍遮挡（UE CullingConfig.bTwoPassOcclusion，ShadowDepthRendering.cpp:1601）：本视图的
        // 帧中 HZB（slot 同址）→ 后遍剔除（候选按行的视图号过滤）→ 后遍分箱（postStarts[v] 起点）
        // → 后遍光栅。只在合并割重跑的帧做（候选只在割重跑时产生）
        if (software && this.m_mergedCut && occlusion) {
            this.m_shadowShared.setPostHzbSource(hzbSource);
            this.m_shadowShared.dispatchPostHzb(compute);
            for (const item of this.m_mergedChunks) {
                if (!item.cut) {
                    continue;
                }
                item.pipeline.uPostView.value = v;
                item.pipeline.dispatchPost(compute);
                item.pipeline.dispatchPostBinning(compute);
            }
        }
        for (const raster of rasters) {
            if (raster.pipeline.hasPostCut) {
                raster.dispatchPost(renderer);
            }
        }
        // 后遍硬件段（本视图的后遍间接区间）
        for (const item of this.m_mergedChunks) {
            if (!item.pipeline.hasPostCut) {
                continue;
            }
            const segments = this.ensureShadowPostSegments(
                item.asset,
                item.pipeline,
                item.parent,
                compute
            );
            for (let m = 0; m < segments.segments.length; m++) {
                segments.segments[m].geometry.setIndirect(
                    item.pipeline.hwDrawArgsPostAttr,
                    (v * item.pipeline.materialCountValue + m) * RASTERIZER_ARG_COUNT * 4
                );
            }
            this.showSegments(segments);
        }
        // NaniteEmitShadow：软件光栅写了深度图，才把整图快照进本视图缓冲并点亮深度写出三角。
        // 快照在最终深度（主遍+后遍）落定后、阴影 pass 绘制之前提交（compute 与绘制同队列有序）；
        // 静态帧跳过时深度写出三角直接读这份快照。
        if (rasters.length > 0) {
            const snap = this.ensureShadowSnapshot(v, width, height);
            if (snap !== null) {
                const copyKernel = snap.snapshotCopyKernelFrom(depth.depthRead);
                if (!this.m_shadowSnapCopies.includes(copyKernel)) {
                    this.m_shadowSnapCopies.push(copyKernel);
                }
                renderer.compute(copyKernel, depthSnapshotCopyDispatch(depth.width, depth.height));
                const mesh = this.ensureShadowSnapshotMesh(v, snap);
                if (mesh !== null && mesh.parent !== null) {
                    this.m_uShadowMapSize.value.set(width, height);
                    this.m_uInvHost.value.copy((mesh.parent as Object3D).matrixWorld).invert();
                    mesh.visible = true;
                }
            }
        }
        // "Shadow.AtlasHZB"（ShadowDepthRendering.cpp:1640-1653）：本视图终态深度重建金字塔
        // → 下一帧该槽主遍的 PrevAtlasHZB
        if (software) {
            this.m_shadowShared.setPostHzbSource(hzbSource);
            this.m_shadowShared.dispatchHzb(compute);
        }
        this.shadowStats.views++;
    }

    /**
     * 主视图的屏幕误差目标（场景 pass 像素）= r.Nanite.MaxPixelsPerEdge × ViewMeshLODBias
     * 乘子（UE DeferredShadingRenderer.cpp:1647 的 MaxPixelsPerEdgeMultipler）。阴影视图
     * 不用它——见 {@link shadowErrorTargetPx}。
     */
    private mainViewErrorTargetPx(): number {
        return this.m_errorTargetPx * this.m_mainViewMppe;
    }

    /** 阴影视图的目标屏幕误差 = 主视图目标 × 2^r.Shadow.NaniteLODBias（见 m_shadowLodBias） */
    private shadowErrorTargetPx(): number {
        return this.m_errorTargetPx * 2 ** this.m_shadowLodBias;
    }

    /** 全部阴影视图割管线（只读；CPU 镜像割取流式需求信号用） */
    get shadowPipelines(): readonly GpuCutPipeline[] {
        const out: GpuCutPipeline[] = [];
        const seen = new Set<NaniteAsset>();
        for (const mesh of this.m_active) {
            const asset = mesh.asset;
            if (seen.has(asset)) continue;
            seen.add(asset);
            const pool = this.m_shadowPipelines.get(asset);
            if (pool) {
                for (const pipeline of pool) out.push(pipeline);
            }
        }
        return out;
    }

    /** 阴影视图的软光栅器（只读；单元测试 / 诊断用） */
    get shadowRasters(): readonly NaniteSoftwareRaster[] {
        return this.m_shadowRasterList;
    }

    /** 阴影图集深度缓冲（只读；单元测试回读用） */
    get shadowDepthBuffer(): NaniteDepthBuffer | null {
        return this.m_shadowDepth;
    }

    /** 把阴影视图入口挂到帧场景的渲染前钩子（链式：保留已有的钩子） */
    private hookScene(scene: Object3D): void {
        if (this.m_hookedScene === scene) {
            return;
        }
        this.unhookScene();
        const previous = scene.onBeforeRender;
        scene.onBeforeRender = (
            r: WebGPURenderer,
            s: Object3D,
            camera: Camera,
            renderTarget: RenderTargetSize | null
        ) => {
            previous.call(scene, r, s, camera, renderTarget);
            this.onSceneBeforeRender(r, camera, renderTarget);
        };
        this.m_hookedScene = scene;
        this.m_hookedPrevious = previous;
        this.attachShadowDepthMeshes();
    }

    /**
     * 渲染器自有的绘制段根。所有批处理段（主遍/后遍/阴影）都挂在它下面，绝不挂
     * 用户节点：同资产在多父节点/多锚点间共享段时，首个实例的父节点被移除不能
     * 带走其他实例的绘制段。段根挂在帧场景根，showSegments 仍按父链逆矩阵把段
     * 恒等化到世界空间（models 里的实例矩阵是 RTE 世界矩阵）。
     */
    private ensureRenderRoot(scene: Object3D | null): Group {
        if (this.m_renderRoot) {
            if (scene && (this.m_renderRootScene !== scene || this.m_renderRoot.parent !== scene)) {
                // 换场景/被外部 clear：整棵段根子树搬过去；BatchedSegments.parent 仍是同一对象
                scene.add(this.m_renderRoot);
                this.m_renderRootScene = scene;
            }
            return this.m_renderRoot;
        }
        const root = new Group();
        root.name = "nanite-render-root";
        root.matrixAutoUpdate = false;
        // Prewarm 可能在首帧之前跑（无场景可挂）：先建离场根，首帧
        // ensureRenderRoot(frame.scene) 时按上面的搬挂逻辑接上。
        if (scene) {
            scene.add(root);
            this.m_renderRootScene = scene;
        }
        this.m_renderRoot = root;
        return root;
    }

    private unhookScene(): void {
        if (!this.m_hookedScene) {
            return;
        }
        this.m_hookedScene.onBeforeRender = this.m_hookedPrevious as never;
        this.m_hookedScene = null;
        this.m_hookedPrevious = null;
    }

    /**
     * 场景渲染前钩子（Renderer.render 开头、渲染列表构建之前；阴影 pass 也是一次
     * `renderer.render(scene, shadow.camera)`，所以每个级联各触发一次）。
     * three 的阴影 pass 以阴影覆盖材质（isShadowPassMaterial）渲染场景——这正是 UE 的"一个
     * 阴影视图"：在此跑该视图的剔除 + 只写深度光栅，阴影 pass 随后的绘制命令消费它们的产出
     * （renderer.compute 每次调用自成命令缓冲立即提交，阴影 pass 的绘制命令在其 render() 末尾
     * 才提交，先后有序）。
     */
    private onSceneBeforeRender(
        renderer: WebGPURenderer,
        camera: Camera,
        renderTarget: RenderTargetSize | null
    ): void {
        const scene = this.m_hookedScene;
        const sceneOverride = (
            scene as { overrideMaterial?: Material & { isShadowPassMaterial?: boolean } } | null
        )?.overrideMaterial;
        if (!sceneOverride || sceneOverride.isShadowPassMaterial !== true) {
            return;
        }
        this.renderShadowView(renderer, camera, renderTarget);
    }

    /**
     * 一个阴影视图（ShadowDepthRendering.cpp:1496-1683）：
     *   FPackedView（视图矩阵 = 阴影视图、ViewRect = 整张阴影图、MaxPixelsPerEdgeMultipler =
     *   1 / ComputeNaniteShadowsLODScaleFactor()、Flags = ShouldClampToNearPlane() ? 0 : NEAR_CLIP）
     *   → IRenderer::Create(…PrevAtlasHZB) → DrawGeometry（剔除 + 分箱 + 光栅）
     *   → Nanite::EmitShadowMap（整张深度图搬进阴影图）。
     */
    private renderShadowView(
        renderer: WebGPURenderer,
        shadowCamera: Camera,
        renderTarget: RenderTargetSize | null
    ): void {
        const width = renderTarget?.width ?? 0;
        const height = renderTarget?.height ?? 0;
        if (!(width > 0 && height > 0) || !renderTarget) {
            return;
        }
        if (this.shadowStats.views === 0) {
            this.shadowStats.frames++;
        }
        this.lastShadowView = { camera: shadowCamera, width, height, renderTarget };
        // Initializer.Flags = ProjectedShadowInfo->ShouldClampToNearPlane() ? 0u : NANITE_VIEW_FLAG_NEAR_CLIP
        // （:1560-1561 "Orthographic shadow projections want depth clamping rather than clipping"）。
        // FProjectedShadowInfo::ShouldClampToNearPlane()（ShadowRendering.h:828）=
        // IsWholeSceneDirectionalShadow() || (bPreShadow && bDirectionalLight)——本仓的阴影视图只有
        // 引擎 CSM 的级联（正交）；透视阴影视图保留近裁剪
        const ortho =
            (shadowCamera as { isOrthographicCamera?: boolean }).isOrthographicCamera === true;
        const clampToNearPlane = ortho;
        const nearClip = !clampToNearPlane;
        const projection = shadowCamera.projectionMatrix.elements;
        this.m_uShadowDepthClamp.value = clampToNearPlane ? 1 : 0;
        if (clampToNearPlane) {
            // 正交投影 clip.w = 1、clip.z = e[10]·z_view + e[14]：clip.z = 0.5 的视空间 z
            this.m_uShadowHalfDepthZ.value = (0.5 - projection[14]) / projection[10];
        }
        // 阴影相机图层 = 主相机图层 ∪ 阴影专用层（three updateShadow 的复制规则 + 本层）
        shadowCamera.layers.mask = (this.m_mainCamera?.layers.mask ?? 1) | (1 << SHADOW_LAYER_BIT);
        this.m_capabilities ??= detectNaniteCapabilities(renderer);
        const software = this.rasterizer === "software";
        const compute = renderer as unknown as ComputeRenderer;
        const depth = this.ensureShadowDepth(width, height);
        // ---- 阴影多视图合批（UE FMultiViewDim）：帧首钩子一次合并剔除全部级联，本钩子只做
        // 本视图的光栅/后遍/绘制；provider 未设置或本帧合并失败 = 旧版逐视图路径 ----
        if (this.m_shadowViewsProvider !== null) {
            if (this.shadowStats.views === 0) {
                this.m_mergedFallback = !this.prepareShadowViewsMerged(
                    compute,
                    width,
                    height,
                    ortho,
                    clampToNearPlane,
                    nearClip,
                    projection,
                    software
                );
            }
            if (!this.m_mergedFallback) {
                this.renderShadowViewSlice(
                    renderer,
                    compute,
                    shadowCamera,
                    width,
                    height,
                    ortho,
                    projection,
                    software
                );
                return;
            }
        }
        // PrevAtlasHZB（ShadowDepthRendering.cpp:1597 `PrevAtlasHZBs[AtlasIndex]`）：每个阴影视图（本仓 = 每个
        // 级联相机）一座上一帧深度的金字塔，深度 = 本图集的 Nanite 深度缓冲（RasterContext.DepthBuffer，
        // :1640-1653）。软件光栅才有深度可建；没有上一帧（首帧）= UE 的 PrevAtlasHZB == nullptr，
        // 主遍不做遮挡判定
        const slot = this.shadowSlotOf(shadowCamera);
        const hzbSource = this.shadowHzbSource(depth, projection, ortho);
        let occlusion = false;
        if (software) {
            this.m_shadowShared.setRasterSource(slot, hzbSource);
            occlusion = this.m_shadowShared.activateSlot(slot);
        } else {
            // 纯硬件模式没有 Nanite 光栅深度：槽 0 恒为空 = 关闭遮挡判定
            this.m_shadowShared.activateSlot(0);
        }

        // 实例级（UE NaniteInstanceCulling.usf:301-309 + FCullingContext::Frustum()）：
        //   IsPrimitiveShown：bIsShadowPass && !bCastShadow → 不画；
        //   BoxCullFrustum(LocalBoxCenter, LocalBoxExtent, …, bIsOrtho, bNearClip, …)：
        //   if (bIsOrtho || !bNearClip) return BoxCullFrustumOrtho(…)（NaniteHZBCull.ush:543-552）
        const useOrthoCull = ortho || clampToNearPlane;
        const clipZ: [number, number] = [-projection[10], projection[14]];
        const viewProjection = this.m_scratchViewProjection.multiplyMatrices(
            shadowCamera.projectionMatrix,
            shadowCamera.matrixWorldInverse
        );
        const casters = new Map<NaniteAsset, NaniteMesh[]>();
        const distances = new Map<NaniteMesh, number>();
        for (const mesh of this.m_instances) {
            if (mesh.castShadow !== true) {
                continue; // 阴影 pass 只画投射阴影的图元
            }
            mesh.updateWorldMatrix(true, false);
            if (this.shadowViewCulls(mesh, viewProjection, useOrthoCull, nearClip, clipZ)) {
                continue;
            }
            let list = casters.get(mesh.asset);
            if (!list) {
                list = [];
                casters.set(mesh.asset, list);
            }
            list.push(mesh);
            // RTE 相机在原点：球心模长即到主相机的距离（割池溢出时先丢远处实例，同主 pass）
            distances.set(mesh, this.worldSphere(mesh).center.lengthSq());
        }

        const capacity = this.m_maxInstances * this.m_maxPipelineChunks;
        const work: ShadowWork[] = [];
        for (const [asset, meshes] of casters) {
            meshes.sort((a, b) => (distances.get(a) ?? 0) - (distances.get(b) ?? 0));
            // 按投射物顺序每 m_maxInstances 个实例一个阴影视图割管线分块。不借用主视图的槽位：
            // 只在阴影视锥里可见的实例若去主割池占槽，会凭空造出从不跑割的主视图管线
            const batches = new Map<GpuCutPipeline, NaniteMesh[]>();
            for (let i = 0; i < meshes.length && i < capacity; i++) {
                const pipeline = this.getShadowPipeline(asset, Math.floor(i / this.m_maxInstances));
                let list = batches.get(pipeline);
                if (!list) {
                    list = [];
                    batches.set(pipeline, list);
                }
                list.push(meshes[i]);
            }
            for (const [pipeline, list] of batches) {
                const models: Matrix4[] = list.map(mesh => mesh.matrixWorld);
                pipeline.loadedPages = asset.loadedPages;
                pipeline.setParams(this.shadowErrorTargetPx(), this.m_hwEdgePx);
                pipeline.setNearClip(nearClip);
                // 硬件模式 = NANITE_RENDER_FLAG_FORCE_HW_RASTER（同主 pass）
                pipeline.setForceHardwareRaster(!software);
                renderablesDeclare(pipeline, compute);
                // 遮挡来源 = 本视图激活的槽（上面的 activateSlot），共享状态不在这里动
                //（r.Shadow.NaniteUseHZB 默认 1）
                work.push({
                    asset,
                    pipeline,
                    meshes: list,
                    cut: pipeline.prepareInstances(
                        compute,
                        shadowCamera,
                        models,
                        height,
                        width,
                        OCCLUSION_FROM_ACTIVE_SLOT,
                        list.map(mesh => this.instanceWpo(mesh)),
                        // 阴影视图覆盖整张阴影图：raster 上下文 = 阴影图尺寸
                        { width, height }
                    )
                });
            }
        }

        // UE InitRasterContext：bClearTarget = true → AddClearVisBufferPass 清本视图的深度缓冲
        depth.clearForRaster(renderer);
        // 分阶段派发（同主 pass）：各管线的 reset（prepareInstances 内）已全部完成 → 全部 main → 全部分箱
        let cut = false;
        for (const item of work) {
            if (item.cut) {
                item.pipeline.dispatchMain(compute);
                cut = true;
            }
        }
        for (const item of work) {
            if (item.cut) {
                item.pipeline.dispatchBinning(compute);
            }
        }
        // 硬件段：路由到硬件的簇由阴影视图的批处理段直接画进阴影图（阴影 pass 的绘制命令）
        const rasters: NaniteSoftwareRaster[] = [];
        for (const item of work) {
            const parent = this.m_renderRoot ?? (item.meshes[0].parent as Object3D);
            this.showSegments(
                this.ensureShadowSegments(item.asset, item.pipeline, parent, compute)
            );
            this.shadowStats.instances += item.meshes.length;
            if (software) {
                const raster = this.getShadowRaster(item.pipeline, item.asset);
                if (raster) {
                    raster.raster({
                        renderer,
                        instanceCount: item.meshes.length,
                        viewportWidth: width,
                        viewportHeight: height,
                        nearPlane: shadowCamera.near,
                        models: item.pipeline.modelsData
                    });
                    rasters.push(raster);
                }
            }
        }
        for (const raster of rasters) {
            raster.onScenePass(renderer, shadowCamera);
        }
        // 两遍遮挡（UE CullingConfig.bTwoPassOcclusion = true，ShadowDepthRendering.cpp:1601；
        // NaniteCullRaster.cpp:7022-7084）：主遍光栅深度 → 帧中 HZB（BuildPreviousOccluderHZB）→ OCCLUSION_POST
        // → PostPassBinning → 后遍光栅。帧中剔除 / 分箱只在本帧割重跑的管线上做（候选只在割重跑时产生）；
        // 后遍光栅每帧都跑（深度缓冲每帧清屏）
        if (software && cut && occlusion) {
            this.m_shadowShared.setPostHzbSource(hzbSource);
            this.m_shadowShared.dispatchPostHzb(renderer);
            for (const item of work) {
                if (item.cut) {
                    item.pipeline.dispatchPost(compute);
                    item.pipeline.dispatchPostBinning(compute);
                }
            }
        }
        for (const raster of rasters) {
            if (raster.pipeline.hasPostCut) {
                raster.dispatchPost(renderer);
            }
        }
        // 后遍硬件段（消费后遍分箱；阴影 pass 的绘制命令）
        for (const item of work) {
            if (item.pipeline.hasPostCut) {
                this.showSegments(
                    this.ensureShadowPostSegments(
                        item.asset,
                        item.pipeline,
                        this.m_renderRoot ?? (item.meshes[0].parent as Object3D),
                        compute
                    )
                );
            }
        }
        // NaniteEmitShadow：软件光栅写了深度图，才把整图快照进本视图缓冲并点亮深度写出三角
        // （槽位-1 = 快照下标；旧逐视图路径与合并路径共用同一套快照/写出机制）
        if (rasters.length > 0) {
            const snap = this.ensureShadowSnapshot(slot - 1, width, height);
            if (snap !== null) {
                const copyKernel = snap.snapshotCopyKernelFrom(depth.depthRead);
                if (!this.m_shadowSnapCopies.includes(copyKernel)) {
                    this.m_shadowSnapCopies.push(copyKernel);
                }
                renderer.compute(copyKernel, depthSnapshotCopyDispatch(depth.width, depth.height));
                const mesh = this.ensureShadowSnapshotMesh(slot - 1, snap);
                if (mesh !== null && mesh.parent !== null) {
                    this.m_uShadowMapSize.value.set(width, height);
                    this.m_uInvHost.value.copy((mesh.parent as Object3D).matrixWorld).invert();
                    mesh.visible = true;
                }
            }
        }
        // "Shadow.AtlasHZB"（ShadowDepthRendering.cpp:1640-1653）：DrawGeometry 之后由本视图的最终深度
        // （主遍 + 后遍）重建金字塔 → 下一帧主遍的 PrevAtlasHZB
        if (software) {
            this.m_shadowShared.setPostHzbSource(hzbSource);
            this.m_shadowShared.dispatchHzb(renderer);
        }
        this.shadowStats.views++;
    }

    /**
     * 两遍遮挡的后遍阶段（UE NaniteCullRaster.cpp:7022-7084）：主遍光栅已把本帧深度写进可见性缓冲 →
     *   ① 帧中 HZB（"BuildPreviousOccluderHZB"：BuildHZBFurthest，每格最远表面）
     *   ② 各割管线 OCCLUSION_POST（只重测主遍记下的被遮挡候选）+ PostPassBinning
     *   ③ 后遍软件光栅（消费后遍分箱）；后遍硬件段随后由场景 pass 直接绘制
     * 全部在本帧最后一个光栅器派发完主遍之后、任何 resolve 网格绘制之前提交（renderer.compute 立即
     * 提交、与随后的绘制命令同队列有序）。只在"本帧有割重跑"时运行：被遮挡候选只在割重跑时产生。
     * 硬件直接绘制的簇不经过可见性缓冲，帧中 HZB 只含软件光栅的深度（比 UE 少了硬件段；后遍多找回
     * 的簇会在 resolve 的深度测试里被场景深度挡住，只是多做功，不会错画）。纯硬件模式没有软件光栅
     * 深度，不运行后遍（单遍遮挡）。
     */
    private runPostOcclusion(renderer: WebGPURenderer): void {
        const cut = this.m_cutPipelines;
        if (cut.length > 0 && this.m_sharedCut.occlusionActive && this.m_vis) {
            // ①② 只在本帧有割重跑时做（结果随割集缓存）
            const compute = renderer as unknown as ComputeRenderer;
            this.buildPostHzb(renderer);
            for (const pipeline of cut) {
                pipeline.dispatchPost(compute);
                pipeline.dispatchPostBinning(compute);
            }
        }
        // ③ 后遍光栅每帧都跑：可见性缓冲逐帧翻转清屏，后遍找回了簇的管线必须逐帧重画它们
        for (const raster of this.m_frameRasters) {
            if (raster.pipeline.hasPostCut) {
                raster.dispatchPost(renderer);
            }
        }
    }

    /** 两遍遮挡的帧中 HZB（UE "BuildPreviousOccluderHZB"）：把本帧软件光栅写进可见性缓冲的深度归约成第二座金字塔 */
    buildPostHzb(renderer: WebGPURenderer): void {
        const target = this.m_vis;
        // 深度约定取割内核本帧实际消费的视图参数（clip.z = A·w + B，A = −e[10]，B = e[14]）
        const inputs = this.m_cutPipelines.find(pipeline => pipeline.cullInputs())?.cullInputs();
        if (!target || !inputs) {
            return;
        }
        let id = this.m_targetIds.get(target);
        if (id === undefined) {
            id = this.m_nextTargetId++;
            this.m_targetIds.set(target, id);
        }
        // UE BuildHZBFurthest 的 SceneDepth 输入（NaniteCullRaster.cpp:7040-7055）：本引擎割跑在
        // 场景 pass 之前，唯一可得的场景深度是上一帧那张纹理（主遍 HZB 同源）；尺寸与光栅缓冲
        // 不一致时（换缓冲的瞬间）不并入，回到纯光栅深度。
        const occlusion = this.m_occlusion;
        const depthImage = occlusion?.depthTexture.image as
            | { width: number; height: number }
            | undefined;
        const sceneDepth =
            occlusion !== null &&
            depthImage !== undefined &&
            depthImage.width === target.width &&
            depthImage.height === target.height
                ? {
                      texture: occlusion.depthTexture,
                      depthA: occlusion.projection.elements[10],
                      depthB: occlusion.projection.elements[14],
                      ortho: occlusion.ortho === true
                  }
                : undefined;
        this.m_sharedCut.setPostHzbSource({
            id,
            width: target.width,
            height: target.height,
            depthWord: (pixel: Node) => target.depthWordAt(pixel),
            depthA: -inputs.view.clipZ[0],
            depthB: inputs.view.clipZ[1],
            ortho: inputs.view.ortho > 0.5,
            sceneDepth
        });
        this.m_sharedCut.dispatchPostHzb(renderer);
    }

    /** 后遍硬件段（每个主视图割管线一个；惰性创建，与主遍段挂同一个实例父节点） */
    private ensurePostSegments(
        asset: NaniteAsset,
        pipeline: GpuCutPipeline,
        parent: Object3D,
        renderer: ComputeRenderer
    ): BatchedSegments {
        const existing = this.m_postSegments.get(pipeline);
        if (existing) {
            return existing;
        }
        renderablesDeclare(pipeline, renderer);
        const vertex = this.getVertexStorage(asset);
        const materials = this.getBatchedMaterials(asset, pipeline, vertex, false, true);
        const created = this.buildSegments(
            asset,
            pipeline,
            parent,
            materials,
            `nanite-batched-post-${this.m_postSegmentList.length}`,
            false,
            true
        );
        this.m_postSegments.set(pipeline, created);
        this.m_postSegmentList.push(created);
        return created;
    }

    /**
     * UE FCullingContext::Frustum() 的实例包围盒剔除（NaniteCullingCommon.ush:528-555）：
     * LocalBox = 资产包围盒（实例局部），LocalToTranslatedWorld = 实例矩阵（RTE 世界）。
     * 返回 true = 整盒在视锥外。
     */
    private shadowViewCulls(
        mesh: NaniteMesh,
        viewProjection: Matrix4,
        useOrthoCull: boolean,
        nearClip: boolean,
        clipZ: readonly [number, number]
    ): boolean {
        const meta = mesh.asset.meta;
        const min = meta.boundsMin;
        const max = meta.boundsMax;
        const centerLocal: [number, number, number] = [
            (min[0] + max[0]) / 2,
            (min[1] + max[1]) / 2,
            (min[2] + max[2]) / 2
        ];
        const extentLocal: [number, number, number] = [
            (max[0] - min[0]) / 2,
            (max[1] - min[1]) / 2,
            (max[2] - min[2]) / 2
        ];
        const localToClip = this.m_scratchLocalToClip.multiplyMatrices(
            viewProjection,
            mesh.matrixWorld
        ).elements;
        const cull = useOrthoCull
            ? boxCullFrustumOrtho(centerLocal, extentLocal, localToClip, nearClip)
            : boxCullFrustumPerspective(centerLocal, extentLocal, localToClip, clipZ);
        return !cull.visible;
    }

    /**
     * 阴影图集深度缓冲（UE FRasterContext 的 RasterContextSize = AtlasSize）。尺寸随阴影图；换尺寸 =
     * 换缓冲：绑定旧缓冲的阴影视图光栅器与深度写出三角随之作废，按新缓冲惰性重建。
     */
    private ensureShadowDepth(width: number, height: number): NaniteDepthBuffer {
        if (
            this.m_shadowDepth &&
            this.m_shadowDepth.width === width &&
            this.m_shadowDepth.height === height
        ) {
            return this.m_shadowDepth;
        }
        const next = new NaniteDepthBuffer(width, height);
        this.m_shadowDepth = next;
        this.m_shadowRasterList.length = 0;
        this.m_shadowRasters = new WeakMap();
        return next;
    }

    /**
     * 每视图深度快照缓冲（阴影静态帧跳过）：按视图下标惰性建；尺寸不符 = 阴影图重建，
     * 该视图快照与静态跳过状态一并作废。返回 null 仅当入参异常。
     */
    private ensureShadowSnapshot(
        index: number,
        width: number,
        height: number
    ): NaniteDepthBuffer | null {
        if (index < 0) {
            return null;
        }
        const existing = this.m_shadowSnaps[index];
        if (existing !== undefined) {
            if (existing.width === width && existing.height === height) {
                return existing;
            }
            const oldMesh = this.m_shadowSnapMeshes[index];
            if (oldMesh !== null && oldMesh !== undefined) {
                oldMesh.removeFromParent();
                (oldMesh.material as Material).dispose();
                oldMesh.geometry.dispose();
                this.m_shadowSnapMeshes[index] = null;
            }
            this.m_shadowSnaps[index] = new NaniteDepthBuffer(width, height);
        }
        if (this.m_shadowSnaps[index] === undefined) {
            this.m_shadowSnaps[index] = new NaniteDepthBuffer(width, height);
        }
        return this.m_shadowSnaps[index] ?? null;
    }

    /** 快照的深度写出三角（惰性建 + 挂帧场景根；模型矩阵的逆由 m_uInvHost 抵消） */
    private ensureShadowSnapshotMesh(index: number, snap: NaniteDepthBuffer): Mesh | null {
        let mesh = this.m_shadowSnapMeshes[index] ?? null;
        if (mesh === null) {
            mesh = this.buildShadowDepthMesh(snap);
            mesh.visible = false;
            this.m_shadowSnapMeshes[index] = mesh;
        }
        const scene = this.m_hookedScene;
        if (scene !== null && mesh.parent !== scene) {
            scene.add(mesh);
        }
        return scene !== null ? mesh : null;
    }

    /** 全部快照深度写出三角挂到帧场景根（场景每帧重建，钩子时重挂） */
    private attachShadowDepthMeshes(): void {
        const scene = this.m_hookedScene;
        if (scene === null) {
            return;
        }
        for (const mesh of this.m_shadowSnapMeshes) {
            if (mesh !== null && mesh !== undefined && mesh.parent !== scene) {
                scene.add(mesh);
            }
        }
    }

    private getShadowRaster(
        pipeline: GpuCutPipeline,
        asset: NaniteAsset
    ): NaniteSoftwareRaster | null {
        const existing = this.m_shadowRasters.get(pipeline);
        if (existing) {
            return existing;
        }
        if (!this.m_shadowDepth) {
            return null;
        }
        const raster = new NaniteSoftwareRaster(
            pipeline,
            this.m_shadowDepth,
            this.getVertexStorage(asset),
            this.getResolveMaterials(asset),
            this.getMaterials(asset),
            0,
            this.m_wpo.get(asset) ?? null
        );
        this.m_shadowRasters.set(pipeline, raster);
        this.m_shadowRasterList.push(raster);
        return raster;
    }

    /** 阴影视图的批处理段（每个阴影视图割管线一个分块；材质 = 深度钳制置换的批处理材质） */
    private ensureShadowSegments(
        asset: NaniteAsset,
        pipeline: GpuCutPipeline,
        parent: Object3D,
        renderer: ComputeRenderer
    ): BatchedSegments {
        const existing = this.m_shadowSegments.get(pipeline);
        if (existing) {
            return existing;
        }
        renderablesDeclare(pipeline, renderer);
        const vertex = this.getVertexStorage(asset);
        const materials = this.getBatchedMaterials(asset, pipeline, vertex, true);
        const created = this.buildSegments(
            asset,
            pipeline,
            parent,
            materials,
            `nanite-shadow-${this.m_shadowSegmentList.length}`,
            true
        );
        this.m_shadowSegments.set(pipeline, created);
        this.m_shadowSegmentList.push(created);
        return created;
    }

    /** 级联相机 → HZB 槽（UE PrevAtlasHZBs[AtlasIndex]；按相机对象首次出现的顺序编号，槽 0 留空） */
    private shadowSlotOf(shadowCamera: Camera): number {
        let slot = this.m_shadowSlots.get(shadowCamera);
        if (slot === undefined) {
            // 相机对象被重建（灯光换了级联设置）时旧槽不再有写方：清表重编
            if (this.m_shadowSlots.size >= 16) {
                this.m_shadowSlots.clear();
            }
            slot = this.m_shadowSlots.size + 1;
            this.m_shadowSlots.set(shadowCamera, slot);
        }
        return slot;
    }

    /**
     * 阴影视图的 HZB 深度来源（UE BuildHZBFurthest(RasterizedDepth = RasterContext.DepthBuffer)）：本图集的
     * Nanite 深度缓冲 + 视图的投影（设备深度 → 视轴距离的换算）。
     */
    private shadowHzbSource(
        depth: NaniteDepthBuffer,
        projection: ArrayLike<number>,
        ortho: boolean
    ): PostHzbSource {
        let id = this.m_targetIds.get(depth);
        if (id === undefined) {
            id = this.m_nextTargetId++;
            this.m_targetIds.set(depth, id);
        }
        return {
            id,
            width: depth.width,
            height: depth.height,
            depthWord: (pixel: Node) => depth.depthWordAt(pixel),
            depthA: projection[10],
            depthB: projection[14],
            ortho
        };
    }

    /** 阴影视图的后遍硬件段（每个阴影视图割管线一个；材质 = 深度钳制置换的后遍批处理材质） */
    private ensureShadowPostSegments(
        asset: NaniteAsset,
        pipeline: GpuCutPipeline,
        parent: Object3D,
        renderer: ComputeRenderer
    ): BatchedSegments {
        const existing = this.m_shadowPostSegments.get(pipeline);
        if (existing) {
            return existing;
        }
        renderablesDeclare(pipeline, renderer);
        const vertex = this.getVertexStorage(asset);
        const materials = this.getBatchedMaterials(asset, pipeline, vertex, true, true);
        const created = this.buildSegments(
            asset,
            pipeline,
            parent,
            materials,
            `nanite-shadow-post-${this.m_shadowPostSegmentList.length}`,
            true,
            true
        );
        this.m_shadowPostSegments.set(pipeline, created);
        this.m_shadowPostSegmentList.push(created);
        return created;
    }

    /**
     * NaniteEmitShadow.usf（Nanite.cpp:488-528 EmitShadowMap 的全屏 pass）：
     *   EmitShadowMapPS：uint DepthInt = DepthBuffer[PixelPos]; if (DepthInt != 0) OutDepth = DeviceZ; else discard;
     * DEPTH_OUTPUT_TYPE：UE 把 reversed-Z 的 DeviceZ 换算成它的非反转阴影图深度（正交 1 − saturate(DeviceZ)，
     * 透视 有理式）；three 的阴影图本来就是 reversed-Z（阴影相机继承 renderer.reversedDepthBuffer），
     * 对应输出即 DeviceZ 本身——正交近裁剪关闭时 DeviceZ 可 > 1，光栅写入已 saturate
     * （= UE 的 saturate，"Clamp that back to the near plane"）。DepthBias 在 UE 是写入侧的常量偏置，
     * three 在采样侧统一施加（shadow.bias），Nanite 与普通投射物同一套，写入不带偏置。
     */
    private buildShadowDepthMesh(depth: NaniteDepthBuffer): Mesh {
        const geometry = new BufferGeometry();
        geometry.setAttribute(
            "position",
            new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3)
        );
        geometry.boundingSphere = SHADOW_CASTER_BOUNDS.clone();
        const material = new NodeMaterial();
        // three 的阴影 pass 把正面材质翻成只画背面（Renderer._shadowSide：投射物画背面以减轻
        // peter-panning）——本三角不是投射物，是 UE 的全屏 pass（FPixelShaderUtils::AddFullscreenPass
        // 的默认光栅状态，不翻面）；不显式定 shadowSide 它会被当背面剔掉，阴影图恒空
        material.shadowSide = material.side;
        // 全屏三角形的裁剪位置 (x, y, 0.5)——UE EmitCubemapShadowVS（NaniteEmitShadow.usf:64）
        // `float4(Corner * 4.0f - 1.0f, 0.5f, 1.0f)`：顶点放在裁剪范围中部，真实深度由片元写出。
        // 不能取 0（远平面边界）：three 的 positionNode 是模型局部坐标，裁剪位置要经
        // P·V·M·M⁻¹V⁻¹P⁻¹ 往返，float32 误差让 z 落到边界外 → 整个三角形被裁掉、阴影图恒空（实机）。
        const unprojected = cameraProjectionMatrixInverse.mul(vec4(positionGeometry.xy, 0.5, 1.0));
        const viewPoint = unprojected.xyz.div(unprojected.w);
        material.positionNode = this.m_uInvHost.mul(
            cameraWorldMatrix.mul(vec4(viewPoint, 1.0))
        ).xyz;
        // int2 PixelPos = (int2)SvPosition.xy; uint DepthInt = DepthBuffer[PixelPos + SourceOffset];
        // （SourceOffset = 0：本仓每个级联独占一张阴影图，视图矩形 = 整图）
        const pixelX = int(floor(screenCoordinate.x));
        const pixelY = int(floor(screenCoordinate.y));
        const depthInt = depth.depthRead.element(
            uint(pixelY).mul(uint(this.m_uShadowMapSize.x)).add(uint(pixelX))
        );
        material.depthNode = bitcast(depthInt, "float");
        material.colorNode = Fn(() => {
            Discard(depthInt.equal(uint(0)));
            return vec4(0.0, 0.0, 0.0, 1.0);
        })();
        const mesh = new Mesh(geometry, material);
        mesh.name = "nanite-shadow-depth";
        mesh.frustumCulled = false;
        mesh.castShadow = true;
        mesh.layers.set(SHADOW_LAYER_BIT);
        mesh.matrixAutoUpdate = false;
        mesh.visible = false;
        return mesh;
    }

    /** 全部软光栅器（只读；单元测试 / 诊断用）。软件/混合模式下每割管线一个。 */
    get rasters(): readonly NaniteSoftwareRaster[] {
        return this.m_rasterList;
    }

    /** 主视图的共享割资源（只读；单元测试改动 HZB 内容用） */
    get sharedCut(): NaniteSharedCutResources {
        return this.m_sharedCut;
    }

    /** 阴影视图的共享割资源（只读；单元测试读各槽的 PrevAtlasHZB 金字塔用） */
    get shadowSharedCut(): NaniteSharedCutResources {
        return this.m_shadowShared;
    }

    /** 割管线实例表对应的网格（表下标 = 数组下标；最近一次主视图 prepareInstances 的结果，单元测试用） */
    pipelineInstances(pipeline: GpuCutPipeline): readonly NaniteMesh[] {
        return this.m_pipelineMeshes.get(pipeline) ?? [];
    }

    /** 全部割管线（只读；单元测试 / 诊断用）。资产从活动实例枚举——管线表是 WeakMap，不可迭代。 */
    get pipelines(): readonly GpuCutPipeline[] {
        const out: GpuCutPipeline[] = [];
        const seen = new Set<NaniteAsset>();
        for (const mesh of this.m_active) {
            const asset = mesh.asset;
            if (seen.has(asset)) continue;
            seen.add(asset);
            const pool = this.m_pipelines.get(asset);
            if (pool) {
                for (const pipeline of pool) out.push(pipeline);
            }
        }
        return out;
    }

    /**
     * Every compute kernel owned by the active Nanite content (cut pipelines,
     * software rasters, shadow variations). Used by the engine prewarm phase;
     * deduplicated because rasters and pipelines share some kernels.
     */
    collectComputeNodes(): ComputeNode[] {
        const nodes = new Set<ComputeNode>();
        const add = (kernel: ComputeNode | undefined): void => {
            if (kernel != null) {
                nodes.add(kernel);
            }
        };
        for (const pipeline of this.pipelines) {
            for (const kernel of pipeline.computeNodes) {
                add(kernel);
            }
        }
        for (const raster of this.rasters) {
            for (const kernel of raster.computeNodes) {
                add(kernel);
            }
        }
        for (const pipeline of this.shadowPipelines) {
            for (const kernel of pipeline.computeNodes) {
                add(kernel);
            }
        }
        for (const raster of this.shadowRasters) {
            for (const kernel of raster.computeNodes) {
                add(kernel);
            }
        }
        for (const kernel of this.m_shadowSnapCopies) {
            add(kernel);
        }
        return [...nodes];
    }

    /** 实例在 asset 割池里的固定槽位（回收优先，总容量受分块数约束）。 */
    private allocateSlot(asset: NaniteAsset): number | null {
        let free = this.m_freeSlots.get(asset);
        if (!free) {
            free = [];
            this.m_freeSlots.set(asset, free);
        }
        const reused = free.pop();
        if (reused !== undefined) {
            return reused;
        }
        const next = this.m_nextSlots.get(asset) ?? 0;
        if (next >= this.m_maxInstances * this.m_maxPipelineChunks) {
            return null;
        }
        this.m_nextSlots.set(asset, next + 1);
        return next;
    }

    private freeSlot(asset: NaniteAsset, slot: number): void {
        let free = this.m_freeSlots.get(asset);
        if (!free) {
            free = [];
            this.m_freeSlots.set(asset, free);
        }
        free.push(slot);
    }

    /** 可见性缓冲按绘制缓冲尺寸分配；尺寸变化时重建（旧 raster/resolve 全部作废） */
    private ensureVisibilityBuffer(
        renderer: ComputeRenderer,
        mode: VisibilityWriteMode,
        width: number,
        height: number
    ): NaniteVisibilityBuffer {
        const w = Math.max(1, Math.floor(width));
        const h = Math.max(1, Math.floor(height));
        if (this.m_vis && this.m_vis.width === w && this.m_vis.height === h) {
            return this.m_vis;
        }
        for (const raster of this.m_rasterList) {
            for (const mesh of raster.resolveMeshes) mesh.removeFromParent();
        }
        // 光栅器作废：清缓存，阶段五按新可见性缓冲惰性重建
        this.m_rasterList.length = 0;
        this.m_rasters = new WeakMap();
        this.m_pipelineIds.clear();
        // 64 位原子融合（atomic-vec2u-min-max）：设备特性启用则单遍写入，
        // 否则回退两遍路径（CoalescedUniformBackend 同款能力适配）。
        // m_fusedOverride：bench A/B 强制开关（null = 按设备探测）
        const fused = this.m_fusedOverride ?? deviceSupportsAtomicVec2U(renderer);
        this.m_vis = new NaniteVisibilityBuffer(mode, w, h, fused);
        return this.m_vis;
    }

    private getRaster(pipeline: GpuCutPipeline, asset: NaniteAsset): NaniteSoftwareRaster | null {
        const wpo = this.m_wpo.get(asset) ?? null;
        const existing = this.m_rasters.get(pipeline);
        if (existing) {
            if (existing.wpo === wpo) {
                return existing;
            }
            // 资产换了 WPO 材质图：内核里烤着旧图，resolve 网格同样——整体作废重建
            for (const mesh of existing.resolveMeshes) mesh.removeFromParent();
            const index = this.m_rasterList.indexOf(existing);
            if (index >= 0) this.m_rasterList.splice(index, 1);
            this.m_rasters.delete(pipeline);
        }
        if (!this.m_vis) {
            return null;
        }
        let id = this.m_pipelineIds.get(pipeline);
        if (id === undefined) {
            if (this.m_pipelineIds.size >= 64) {
                console.warn("Nanite 软光栅：pipeline 分块超过 64，超出部分回退硬件光栅");
                return null;
            }
            id = this.m_pipelineIds.size;
            this.m_pipelineIds.set(pipeline, id);
        }
        const raster = new NaniteSoftwareRaster(
            pipeline,
            this.m_vis,
            this.getVertexStorage(asset),
            this.getResolveMaterials(asset),
            this.getMaterials(asset),
            id,
            wpo
        );
        // HLOD 跨淡：resolve 材质创建时继承当前覆盖率与补集标记
        raster.setOpacity(
            this.m_assetOpacity.get(asset) ?? 1,
            this.m_assetInvertDither.get(asset) ?? false
        );
        this.m_rasters.set(pipeline, raster);
        this.m_rasterList.push(raster);
        raster.setVelocityProvider(this.m_velocityProvider);
        return raster;
    }

    /** 软光栅用的顶点 storage 镜像（与硬件 attribute 同源数组，页解码同步更新范围） */
    private getVertexStorage(asset: NaniteAsset): NaniteVertexStorage {
        const existing = this.m_vertexStorage.get(asset);
        if (existing) {
            return existing;
        }
        const resource = asset.resource;
        const positions = resource.positions();
        const normals = resource.normals();
        const uvs = resource.uvs();
        const wind = resource.wind();
        const positionAttr = new StorageBufferAttribute(positions as unknown as number, 1);
        const normalAttr = new StorageBufferAttribute(normals as unknown as number, 1);
        const uvAttr = uvs ? new StorageBufferAttribute(uvs as unknown as number, 1) : null;
        const windAttr = wind ? new StorageBufferAttribute(wind as unknown as number, 1) : null;
        const set: NaniteVertexStorage = {
            positions: storage(positionAttr, "float", positions.length),
            normals: storage(normalAttr, "float", normals.length),
            uvs: uvAttr ? storage(uvAttr, "float", uvs.length) : null,
            wind: windAttr ? storage(windAttr, "float", wind!.length) : null
        };
        // storage 属性不像顶点属性会被动上传：必须显式触发首次上传，否则 GPU 缓冲恒为 0
        positionAttr.needsUpdate = true;
        normalAttr.needsUpdate = true;
        if (uvAttr) {
            uvAttr.needsUpdate = true;
        }
        if (windAttr) {
            windAttr.needsUpdate = true;
        }
        asset.onPageDecoded(ranges => {
            for (const range of ranges) {
                positionAttr.addUpdateRange(range.start * 3, range.count * 3);
                normalAttr.addUpdateRange(range.start * 3, range.count * 3);
                uvAttr?.addUpdateRange(range.start * 2, range.count * 2);
                windAttr?.addUpdateRange(range.start * 8, range.count * 8);
            }
            positionAttr.needsUpdate = true;
            normalAttr.needsUpdate = true;
            if (uvAttr) {
                uvAttr.needsUpdate = true;
            }
            if (windAttr) {
                windAttr.needsUpdate = true;
            }
        });
        this.m_vertexStorage.set(asset, set);
        return set;
    }

    /**
     * resolve 材质描述：与硬件材质同源（NaniteMaterialFactory 产物 + asset.meta）。
     * 贴图直接复用硬件材质已加载的 Texture（同一个 GPU 纹理），不重复加载。
     */
    private getResolveMaterials(asset: NaniteAsset): NaniteResolveMaterial[] {
        const existing = this.m_resolveMaterials.get(asset);
        if (existing) {
            return existing;
        }
        const materials = this.getMaterials(asset);
        const definitions = asset.meta.materials;
        const out = materials.map((material, index) => {
            const map = (material as { map?: Texture | null }).map ?? null;
            const normalMap = (material as { normalMap?: Texture | null }).normalMap ?? null;
            const metallicRoughnessMap =
                (material as { metalnessMap?: Texture | null }).metalnessMap ?? null;
            const color = (material as { color?: Color }).color;
            const definition = definitions[index];
            return {
                map,
                normalMap,
                metallicRoughnessMap,
                color: new Vector4(
                    color ? color.r : 1,
                    color ? color.g : 1,
                    color ? color.b : 1,
                    material.opacity * (this.m_assetOpacity.get(asset) ?? 1)
                ),
                metalness: (material as { metalness?: number }).metalness ?? 0,
                roughness: (material as { roughness?: number }).roughness ?? 0.8,
                alphaMode: definition?.alphaMode ?? "OPAQUE",
                alphaCutoff: definition?.alphaCutoff ?? 0.5,
                doubleSided: definition?.doubleSided ?? false
            } satisfies NaniteResolveMaterial;
        });
        this.m_resolveMaterials.set(asset, out);
        return out;
    }

    private getAttributes(asset: NaniteAsset): AttributeSet {
        const existing = this.m_attributes.get(asset);
        if (existing) {
            return existing;
        }
        const resource = asset.resource;
        const uvs = resource.uvs();
        const wind = resource.wind();
        const attributes: AttributeSet = {
            // Live arrays owned by the resource: page decoding updates them in
            // place, and the attributes only need partial uploads.
            position: new BufferAttribute(resource.positions(), 3),
            normal: new BufferAttribute(resource.normals(), 3),
            uv: uvs ? new BufferAttribute(uvs, 2) : null,
            wind: wind ? new BufferAttribute(wind, 8) : null
        };
        this.m_attributes.set(asset, attributes);
        // Upload what the loader already decoded (root page), then track the
        // streaming pages: without the update ranges the GPU buffer stays at
        // the first frame (coarse layer only) and fine clusters render with
        // zero vertices up close.
        attributes.position.needsUpdate = true;
        attributes.normal.needsUpdate = true;
        if (attributes.uv) {
            attributes.uv.needsUpdate = true;
        }
        if (attributes.wind) {
            attributes.wind.needsUpdate = true;
        }
        asset.onPageDecoded(ranges => this.applyVertexRanges(attributes, ranges));
        return attributes;
    }

    private applyVertexRanges(
        attributes: AttributeSet,
        ranges: Array<{ start: number; count: number }>
    ): void {
        for (const range of ranges) {
            attributes.position.addUpdateRange(range.start * 3, range.count * 3);
            attributes.normal.addUpdateRange(range.start * 3, range.count * 3);
            if (attributes.uv) {
                attributes.uv.addUpdateRange(range.start * 2, range.count * 2);
            }
            if (attributes.wind) {
                attributes.wind.addUpdateRange(range.start * 8, range.count * 8);
            }
        }
        attributes.position.needsUpdate = true;
        attributes.normal.needsUpdate = true;
        if (attributes.uv) {
            attributes.uv.needsUpdate = true;
        }
        if (attributes.wind) {
            attributes.wind.needsUpdate = true;
        }
    }

    private getMaterials(asset: NaniteAsset): Material[] {
        const existing = this.m_materials.get(asset);
        if (existing) {
            return existing;
        }
        const materials = createNaniteMaterials(asset.meta, asset.textureLoader, index =>
            asset.textureUrl(index)
        );
        this.m_materials.set(asset, materials);
        return materials;
    }
}
