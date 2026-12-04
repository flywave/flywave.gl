/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck — TSL-typed node graph (same convention as ViewRenderManager)

/**
 * Hardware-raster Nanite backend: one GPU cut pipeline per asset chunk, rendering
 * through a per-material-segment indirect draw that reads the compacted index
 * buffer produced by the cut compute pass. Shadows reuse the same indirect
 * draw (`castShadow` on the batched segments): the shadow pass inherits the
 * material `positionNode` (three r187 Renderer merges it into the shadow
 * override), so no separate proxy geometry exists.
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
    Frustum,
    Group,
    Matrix4,
    Mesh,
    Sphere,
    StorageBufferAttribute,
    Vector2,
    Vector3,
    Vector4,
    type Color,
    type IndirectStorageBufferAttribute,
    type Material,
    type Object3D,
    type Texture,
    type WebGPURenderer
} from "three/webgpu";
import {
    bitAnd,
    float,
    fwidth,
    log2,
    materialReference,
    mat4,
    max,
    negateOnBackSide,
    normalize,
    shiftRight,
    smoothstep,
    storage,
    texture,
    uint,
    vec2,
    vec3,
    vec4,
    varying,
    vertexIndex
} from "three/tsl";

import {
    GpuCutPipeline,
    NaniteSharedCutResources,
    type ComputeRenderer,
    type OcclusionSource
} from "./NaniteCutPipeline";
import {
    detectNaniteCapabilities,
    type NaniteCapabilities,
    type VisibilityWriteMode
} from "./NaniteCapabilities";
import {
    mat4FromStorage,
    NaniteSoftwareRaster,
    NaniteVisibilityBuffer,
    type NaniteRasterFrame,
    type NaniteResolveMaterial,
    type NaniteVertexStorage
} from "./NaniteSoftwareRaster";
import { deviceSupportsAtomicVec2U } from "./NaniteAtomicFeature";
import { createNaniteMaterials } from "./NaniteMaterialFactory";
import type { NaniteAsset } from "./NaniteLoader";
import type { NaniteMesh } from "./NaniteMesh";
import type { NaniteFrameState, NaniteRenderBackend } from "./NaniteSystem";

interface AttributeSet {
    position: BufferAttribute;
    normal: BufferAttribute;
    uv: BufferAttribute | null;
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
    /** 挂载父节点（anchor 链）；每帧取其 matrixWorld 的逆做恒等化 */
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

/** 本帧已收集待分阶段派发的 (asset, pipeline, batch) 记录 */
interface PendingBatch {
    asset: NaniteAsset;
    pipeline: GpuCutPipeline;
    batch: PipelineBatch;
    /** prepareInstances 的视图指纹是否变化（false=缓存命中，后续割阶段跳过） */
    prepared: boolean;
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
    /** 每 asset 的批处理段（每 pipeline 分块 × 材质一条间接命令，挂实例父节点=anchor 复制路径） */
    private readonly m_batched = new WeakMap<NaniteAsset, BatchedSegments[]>();
    /** 已创建批处理段的 asset 列表（WeakMap 不可遍历，帧首隐藏用） */
    private readonly m_batchedAssets: NaniteAsset[] = [];
    /** 软光栅模式下 BLEND 材质的硬件透明回退段（透明不进可见性缓冲，UE 语义） */
    private readonly m_blendBatched = new WeakMap<NaniteAsset, BatchedSegments[]>();
    private readonly m_blendBatchedAssets: NaniteAsset[] = [];
    /** 软光栅模式的硬件路由段（超阈值 / 碰近裁剪面的三角形）：索引 = 光栅器的硬件索引表 */
    private readonly m_hwFallback = new WeakMap<NaniteAsset, BatchedSegments[]>();
    private readonly m_hwFallbackAssets: NaniteAsset[] = [];
    /** 每 pipeline 的批处理材质（positionNode 按顶点取实例矩阵） */
    private readonly m_batchedMaterials = new WeakMap<GpuCutPipeline, Material[]>();
    private readonly m_attributes = new WeakMap<NaniteAsset, AttributeSet>();
    private readonly m_materials = new WeakMap<NaniteAsset, Material[]>();
    private readonly m_pipelines = new WeakMap<NaniteAsset, GpuCutPipeline[]>();
    /** 每 asset 已分配的实例槽位回收表（槽位决定 pipeline 分块） */
    private readonly m_freeSlots = new WeakMap<NaniteAsset, number[]>();
    private readonly m_nextSlots = new WeakMap<NaniteAsset, number>();
    private readonly m_localSpheres = new WeakMap<NaniteAsset, Sphere>();
    /** 每 asset 的单个割管线实例上限（compact 缓冲按实例分段，受显存上限约束） */
    private readonly m_maxInstances = 256;
    /** 每 asset 的割管线分块数上限（超出容量的最远实例不画） */
    private readonly m_maxPipelineChunks = 4;
    /** 光栅化路径：hardware = 每实例每材质间接绘制；software = 软光栅 + resolve */
    rasterizer: "hardware" | "software" = "hardware";
    private m_hwEdgePx = NaniteSoftwareRaster.DEFAULT_HW_EDGE_PX;
    /** 软光栅模式的硬件路由阈值（像素，三角形最长投影边；≤ 0 = 纯软件） */
    get hardwareRasterEdgePx(): number {
        return this.m_hwEdgePx;
    }
    set hardwareRasterEdgePx(value: number) {
        this.m_hwEdgePx = value;
        for (const raster of this.m_rasterList) {
            raster.hardwareRasterEdgePx = value;
        }
    }
    private m_capabilities: NaniteCapabilities | null = null;
    private m_vis: NaniteVisibilityBuffer | null = null;
    /** bench A/B：强制关闭/开启融合路径（null = 按设备探测） */
    m_fusedOverride: boolean | null = null;
    private m_rasters = new WeakMap<GpuCutPipeline, NaniteSoftwareRaster>();
    private readonly m_rasterList: NaniteSoftwareRaster[] = [];
    private readonly m_pipelineIds = new Map<GpuCutPipeline, number>();
    private readonly m_vertexStorage = new WeakMap<NaniteAsset, NaniteVertexStorage>();
    private readonly m_resolveMaterials = new WeakMap<NaniteAsset, NaniteResolveMaterial[]>();
    private m_active = new Set<NaniteMesh>();
    private m_errorTargetPx = 1;
    private m_occlusion: OcclusionSource | null = null;
    private readonly m_viewport = new Vector2();
    /** 跨 asset 共享的视口级割资源（HZB 金字塔等，见 NaniteSharedCutResources） */
    private readonly m_sharedCut = new NaniteSharedCutResources();
    /** 本帧分阶段派发的工作集（update 结束时清空） */
    private readonly m_pending: PendingBatch[] = [];

    get errorTargetPx(): number {
        return this.m_errorTargetPx;
    }
    set errorTargetPx(value: number) {
        this.m_errorTargetPx = Math.max(value, 0.01);
    }

    /** Last frame's scene depth + projection; null disables occlusion culling. */
    setOcclusionSource(source: OcclusionSource | null): void {
        this.m_occlusion = source;
    }

    /** Per-frame instance statistics (observability: HUD / diagnostics). */
    readonly stats = {
        /** Instances collected from the scene graph this frame. */
        instances: 0,
        /** Instances that passed the CPU frustum test. */
        visible: 0,
        /** Instances submitted to a GPU cut pipeline (bounded by the pipeline pool). */
        submitted: 0
    };

    update(instances: NaniteMesh[], frame: NaniteFrameState): void {
        this.releaseRemoved(instances);

        const renderer = frame.renderer as unknown as ComputeRenderer & RendererWithBufferSize;
        renderer.getDrawingBufferSize(this.m_viewport);
        const viewportHeight = Math.max(this.m_viewport.y, 1);
        const camera = frame.camera;

        // CPU 实例剔除：视锥外的实例不进 GPU 割（同时也把每 asset 的活跃实例
        // 数压到 GPU 割缓冲的上限内——compact 索引按实例分段，显存是硬约束）。
        // 视锥必须从 RTE 渲染相机自建：frame.frustum 是 geo 帧的（VisibleTileSet），
        // 和实例的 RTE 世界包围球不在同一坐标系。
        const view = new Matrix4()
            .compose(camera.position, camera.quaternion, camera.scale)
            .invert();
        const viewProjection = new Matrix4().multiplyMatrices(
            camera.projectionMatrix,
            view
        );
        const frustum = new Frustum().setFromProjectionMatrix(
            viewProjection,
            camera.coordinateSystem,
            camera.reversedDepth
        );
        const software = this.rasterizer === "software";
        this.m_capabilities ??= detectNaniteCapabilities(
            frame.renderer as WebGPURenderer
        );
        const vis = software
            ? this.ensureVisibilityBuffer(
                  frame.renderer,
                  this.m_capabilities.visibilityWrite,
                  this.m_viewport.x,
                  this.m_viewport.y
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
        for (const [cache, assets] of [
            [this.m_batched, this.m_batchedAssets],
            [this.m_blendBatched, this.m_blendBatchedAssets],
            [this.m_hwFallback, this.m_hwFallbackAssets]
        ] as const) {
            for (const asset of assets) {
                const batched = cache.get(asset);
                if (batched) {
                    for (const chunk of batched) {
                        if (chunk) chunk.root.visible = false;
                    }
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
            // 批处理段挂【实例的父节点】（anchor 复制路径上的容器），按分块惰性创建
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
                pipeline.setParams(this.m_errorTargetPx);
                renderablesDeclare(pipeline, renderer);
                // 阶段一：CPU 实例表 + reset。HZB/main/copy/finalize 在收集完所有
                // asset 的 pipeline 后分阶段派发（共享 HZB 只归约一次、各 reset 的
                // 共享计数清零必须先于一切 main）
                const prepared = pipeline.prepareInstances(
                    renderer,
                    camera,
                    models,
                    viewportHeight,
                    this.m_occlusion
                );
                this.m_pending.push({ asset, pipeline, batch, prepared });
            }
        }

        // 帧间乒乓与清屏只在"本帧确有割集消费"时进行：缓存命中帧不 flip 不清，
        // resolve 继续读上一填充的半区。此前每帧无条件 flip+清屏但清屏内核
        // 静默失效（.compute(N) 直连派发在本引擎上下文不可靠），翻到未填充
        // 半区产生幽灵交替/陈旧深度混读。清屏改走 flipAndClear 的上传通道。
        if (vis && this.m_pending.length > 0) {
            vis.flipAndClear();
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
                p.pipeline.dispatchCopyAndFinalize(renderer);
            }
        }
        // 阶段五：消费割结果（软光栅读 compact——必须在 copy 之后）
        for (const { asset, pipeline, batch } of this.m_pending) {
            // 槽位决定分块；段挂实例的父节点（anchor 复制路径上的容器）
            const chunk = Math.floor(batch.entries[0].slot / this.m_maxInstances);
            const parent = batch.meshes[0].parent as Object3D;
            if (software) {
                // 割结果已在 counter/compact：软光栅消费它们写可见性缓冲
                const raster = this.getRaster(pipeline, asset);
                if (raster) {
                    // resolve 材质 = 工厂材质本体（场景光照，与硬件路径同灯），
                    // 无需手写光照接线
                    raster.raster({
                        renderer: frame.renderer as WebGPURenderer,
                        instanceCount: batch.meshes.length,
                        viewProj: viewProjection,
                        viewportWidth: this.m_viewport.x,
                        viewportHeight: this.m_viewport.y,
                        nearPlane: camera.near,
                        models: pipeline.modelsData
                    });
                    raster.addToScene(frame.scene);
                    for (const mesh of raster.resolveMeshes) mesh.visible = true;
                    // 硬件路由段（最长投影边超阈值 / 碰近裁剪面的三角形）：索引表
                    // 与间接命令由上面的 raster() 写好，这里点亮
                    this.showSegments(
                        this.ensureBatchedChunk(asset, chunk, parent, renderer, "hwFallback")
                    );
                }
                // BLEND 材质不进可见性缓冲（UE 语义：透明不在软光栅里）：
                // 硬件透明回退段点亮（resolve 是 opaque pass，透明段天然后画）
                this.showSegments(this.ensureBatchedChunk(asset, chunk, parent, renderer, "blend"));
            } else {
                // 硬件路径：批处理段（每材质一条间接命令覆盖全部实例）点亮。
                // 阴影随段走：castShadow=true 让 shadow pass 复用同一条间接命令
                // 与打包索引（r187 把材质 positionNode 合并进阴影 override），
                // 无独立代理几何、无每帧 CPU 填充。
                this.showSegments(this.ensureBatchedChunk(asset, chunk, parent, renderer));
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

    dispose(): void {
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
        pipeline.setParams(this.m_errorTargetPx);
        const renderables: InstanceRenderables = { pipeline, slot };
        this.m_renderables.set(mesh, renderables);
        return renderables;
    }

    /**
     * 每 asset 的批处理段：每 pipeline 分块 × 材质段一个 Mesh、一条间接命令覆盖
     * 该分块全部实例（drawcall = 分块数 × 材质数）。挂载点 = 实例的父节点
     * （anchor 复制路径上的容器，与旧 per-instance 段同一渲染路径）；段自身恒等
     * 矩阵，顶点级实例矩阵由 positionNode 从 compactInst/models 取。
     */
    /**
     * 每分块的批处理段惰性创建（chunk 首次被实例命中才建，省显存）。三种段共用
     * 批处理材质——材质按 vertex_index 取打包索引（inst<<24 | 顶点号），与索引
     * 来源无关，只有索引缓冲和间接命令不同：
     *   batched     硬件路径：索引 = compact 本体，每材质一条间接命令覆盖该分块
     *               全部实例（drawcall = 分块数 × 材质数）；
     *   blend       软光栅模式的透明回退段：只建 BLEND 材质段（透明不进可见性
     *               缓冲，UE 语义）；
     *   hwFallback  软光栅模式的硬件路由段：索引 = 光栅器的硬件索引表（最长投影边
     *               超阈值 / 碰近裁剪面的三角形，UE SmallEnoughToDraw →
     *               bUseHWRaster），间接命令由光栅器每帧写。段先于 resolve
     *               （renderOrder 1000）画：先写深度和颜色，resolve 的软件像素再做
     *               深度测试。
     * 段挂实例的父节点（anchor 复制路径上的容器），自身恒等矩阵——顶点级实例
     * 矩阵由 positionNode 从 models 取。
     */
    private ensureBatchedChunk(
        asset: NaniteAsset,
        chunk: number,
        parent: Object3D,
        renderer: ComputeRenderer,
        variant: "batched" | "blend" | "hwFallback" = "batched"
    ): BatchedSegments {
        const cache =
            variant === "batched"
                ? this.m_batched
                : variant === "blend"
                  ? this.m_blendBatched
                  : this.m_hwFallback;
        const assets =
            variant === "batched"
                ? this.m_batchedAssets
                : variant === "blend"
                  ? this.m_blendBatchedAssets
                  : this.m_hwFallbackAssets;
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
        const attributes = this.getAttributes(asset);
        const vertex = this.getVertexStorage(asset);
        const pipeline = this.getPipeline(asset, chunk);
        pipeline.setParams(this.m_errorTargetPx);
        renderablesDeclare(pipeline, renderer);
        const batchedMaterials = this.getBatchedMaterials(asset, pipeline, vertex);
        // 索引缓冲 = 打包索引（值为 inst<<24|vtx）：vertex_index 即打包值，
        // positionNode 从中解包实例号与顶点号（UE 顶点拉取式，无独立序号缓冲）
        let index: StorageBufferAttribute;
        let indirect: IndirectStorageBufferAttribute;
        if (variant === "hwFallback") {
            const raster = this.m_rasters.get(pipeline);
            if (!raster) {
                throw new Error(
                    "Nanite 硬件路由段：光栅器尚未创建（必须在 raster.raster() 之后建段）"
                );
            }
            index = raster.hwIndexAttr;
            indirect = raster.hwIndirectAttr;
        } else {
            index = pipeline.compactIndex;
            indirect = pipeline.indirect;
        }
        const root = new Group();
        root.name = `nanite-${variant}-${chunk}`;
        root.matrixAutoUpdate = false;
        const segments: Mesh[] = [];
        const data = pipeline.data;
        for (let m = 0; m < batchedMaterials.length && m < data.materialCount; m++) {
            if (data.materialCapacity[m] === 0) {
                continue;
            }
            const isBlend = asset.meta.materials[m]?.alphaMode === "BLEND";
            if ((variant === "blend") !== isBlend) {
                continue;
            }
            const geometry = new BufferGeometry();
            geometry.setAttribute("position", attributes.position);
            geometry.setAttribute("normal", attributes.normal);
            if (attributes.uv) {
                geometry.setAttribute("uv", attributes.uv);
            }
            geometry.setIndex(index);
            geometry.setIndirect(indirect, m * 20);
            geometry.boundingSphere = pipeline.bounds.clone();
            geometry.boundingBox = new Box3(
                new Vector3(...asset.meta.boundsMin),
                new Vector3(...asset.meta.boundsMax)
            );
            const segment = new Mesh(geometry, batchedMaterials[m]);
            segment.name = `nanite-${variant}-${chunk}-${m}`;
            segment.frustumCulled = false; // culling happens per cluster in compute
            segment.receiveShadow = true;
            // 阴影 = 主 pass 割集的间接绘制复用：shadow pass 继承材质 positionNode
            // （Renderer._getShadowNodes），MASK 材质的 alpha 抠洞由 colorNode.a
            // （拉取式 UV）驱动——见 getBatchedMaterials 里 map 置空的注释。
            // 硬件路由段不投影：软件路径的其余三角形不投影，只让路由出去的那部分
            // 投影会随距离忽有忽无。
            segment.castShadow = variant !== "hwFallback";
            segment.matrixAutoUpdate = false;
            segments.push(segment);
            root.add(segment);
        }
        parent.add(root);
        const created: BatchedSegments = { pipeline, chunk, root, segments, parent };
        list[chunk] = created;
        return created;
    }

    /**
     * 点亮一批段。恒等化段的世界矩阵：positionNode 已输出 RTE 世界坐标，anchor
     * 父链矩阵若再乘一次会把段送出屏幕（实例矩阵已含同一变换）。
     */
    private showSegments(batched: BatchedSegments): void {
        batched.root.matrix.copy(batched.parent.matrixWorld).invert();
        batched.root.matrixWorldNeedsUpdate = true;
        batched.root.visible = true;
    }

    /** 批处理材质：positionNode/normalNode/uvNode 全 storage 顶点拉取（序号 = vertex_index） */
    private getBatchedMaterials(
        asset: NaniteAsset,
        pipeline: GpuCutPipeline,
        vertex: NaniteVertexStorage
    ): Material[] {
        const cached = this.m_batchedMaterials.get(pipeline);
        if (cached) {
            return cached;
        }
        const base = this.getMaterials(asset);
        const models = pipeline.modelsNode;
        const positions = vertex.positions;
        const normals = vertex.normals;
        const uvs = vertex.uvs;
        const out = base.map(src => {
            // 工厂材质恒为节点材质（克隆保留 positionNode/uvNode 等槽位）
            const mat = src.clone();
            // vertex_index = 索引缓冲值 = 打包索引（高 8 位实例号 / 低 24 位顶点号）：
            // 顶点数据从顶点池 storage 拉取，实例矩阵从 models 拉取（mesh 恒等矩阵）
            const packed = vertexIndex;
            const v = packed.bitAnd(uint(0xffffff));
            const inst = packed.shiftRight(uint(24));
            const model = mat4FromStorage(models, inst.mul(uint(16)));
            const localPos = vec3(
                positions.element(v.mul(uint(3))),
                positions.element(v.mul(uint(3)).add(uint(1))),
                positions.element(v.mul(uint(3)).add(uint(2)))
            );
            const localNormal = normalize(
                vec3(
                    normals.element(v.mul(uint(3))),
                    normals.element(v.mul(uint(3)).add(uint(1))),
                    normals.element(v.mul(uint(3)).add(uint(2)))
                )
            );
            mat.positionNode = model.mul(vec4(localPos, 1.0)).xyz;
            // normal/uv 由 fragment 阶段消费，必须显式 varying 化：storage 拉取引用
            // u32 vertexIndex，three 以 flat varying（@interpolate(flat)）把它传进
            // fragment——每三角形只取引发顶点一个顶点的数据。UV 退化成每三角形一个
            // texel 的马赛克（叶卡近看整片纯色平板的根因），法线退化成块面受光。
            // varying() 强制顶点阶段取值 + 跨三角形线性插值。
            // 双面材质的背面法线翻转（three 默认法线路径的 negateOnBackSide / UE
            // GetNaniteTwoSidedSign）：自定义 normalNode 会整体替换默认法线
            // （NodeMaterial.setupNormal），默认路径的 faceDirection 翻转随之丢失。
            // 背面朝向相机的面按未翻转法线着色发黑（卡车甲板上面在资产里绕序反向，
            // 近看整片黑，而 resolve 逐像素做了翻转）。翻转依赖片元内置量
            // frontFacing，所以包在 varying 结果外面、在片元阶段求值。
            mat.normalNode = negateOnBackSide(
                varying(normalize(model.mul(vec4(localNormal, 0.0)).xyz))
            );
            if (uvs) {
                const uvFetched = varying(
                    vec2(
                        uvs.element(v.mul(uint(2))),
                        uvs.element(v.mul(uint(2)).add(uint(1)))
                    )
                );
                mat.uvNode = uvFetched;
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
                if (mat.map) {
                    mat.colorNode = texture(mat.map, uvFetched).mul(
                        materialReference("color", "color")
                    );
                    mat.map = null;
                }
            }
            // FlywaveStandard 的 mip-fade alphaTestNode 硬编码 uv attribute（序号索引下
            // 读越界）——重写为基于拉取式 uvNode 的同款 mip 渐弱阈值
            const fly = mat as unknown as {
                alphaTestNode?: unknown;
                alphaTest: number;
                uvNode?: unknown;
            };
            if (fly.alphaTestNode !== undefined && fly.uvNode) {
                const map = src.map as { image?: { width?: number; height?: number } } | null;
                const texSize = Math.max(
                    map?.image?.width ?? 1024,
                    map?.image?.height ?? 1024,
                    1024
                );
                const texelsPerPixel = fwidth(fly.uvNode as never).length().mul(float(texSize));
                const mipLevel = log2(max(texelsPerPixel, float(1)));
                const fade = smoothstep(float(1), float(5), mipLevel);
                fly.alphaTestNode = float(fly.alphaTest).mul(max(float(1).sub(fade), float(0.1)));
            }
            return mat;
        });
        this.m_batchedMaterials.set(pipeline, out);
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
            const pipeline = new GpuCutPipeline(asset.resource, this.m_maxInstances, this.m_sharedCut);
            pipeline.setParams(this.m_errorTargetPx);
            pool.push(pipeline);
        }
        return pool[chunk];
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

    private getRaster(
        pipeline: GpuCutPipeline,
        asset: NaniteAsset
    ): NaniteSoftwareRaster | null {
        const existing = this.m_rasters.get(pipeline);
        if (existing) {
            return existing;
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
            pipeline.rasterDispatchAttr
        );
        this.m_rasters.set(pipeline, raster);
        this.m_rasterList.push(raster);
        raster.hardwareRasterEdgePx = this.m_hwEdgePx;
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
        const positionAttr = new StorageBufferAttribute(
            positions as unknown as number,
            1
        );
        const normalAttr = new StorageBufferAttribute(normals as unknown as number, 1);
        const uvAttr = uvs
            ? new StorageBufferAttribute(uvs as unknown as number, 1)
            : null;
        const set: NaniteVertexStorage = {
            positions: storage(positionAttr, "float", positions.length),
            normals: storage(normalAttr, "float", normals.length),
            uvs: uvAttr ? storage(uvAttr, "float", uvs.length) : null
        };
        // storage 属性不像顶点属性会被动上传：必须显式触发首次上传，否则 GPU 缓冲恒为 0
        positionAttr.needsUpdate = true;
        normalAttr.needsUpdate = true;
        if (uvAttr) {
            uvAttr.needsUpdate = true;
        }
        asset.onPageDecoded(ranges => {
            for (const range of ranges) {
                positionAttr.addUpdateRange(range.start * 3, range.count * 3);
                normalAttr.addUpdateRange(range.start * 3, range.count * 3);
                uvAttr?.addUpdateRange(range.start * 2, range.count * 2);
            }
            positionAttr.needsUpdate = true;
            normalAttr.needsUpdate = true;
            if (uvAttr) {
                uvAttr.needsUpdate = true;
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
                    material.opacity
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
        const attributes: AttributeSet = {
            // Live arrays owned by the resource: page decoding updates them in
            // place, and the attributes only need partial uploads.
            position: new BufferAttribute(resource.positions(), 3),
            normal: new BufferAttribute(resource.normals(), 3),
            uv: uvs ? new BufferAttribute(uvs, 2) : null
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
        }
        attributes.position.needsUpdate = true;
        attributes.normal.needsUpdate = true;
        if (attributes.uv) {
            attributes.uv.needsUpdate = true;
        }
    }

    private getMaterials(asset: NaniteAsset): Material[] {
        const existing = this.m_materials.get(asset);
        if (existing) {
            return existing;
        }
        const materials = createNaniteMaterials(asset.manifestUrl, asset.meta);
        this.m_materials.set(asset, materials);
        return materials;
    }
}
