/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck — TSL-typed node graph (same convention as ViewRenderManager)

/**
 * Hardware-raster Nanite backend: one GPU cut pipeline per instance, rendering
 * through a per-material-segment indirect draw that reads the compacted index
 * buffer produced by the cut compute pass.
 *
 * Instances of the same asset share vertex attributes, materials, the decoded
 * pages and a full-resolution shadow-proxy geometry; only the per-frame cut
 * state (mask, counters, compacted indices, indirect commands) is per instance.
 */

import {
    Box3,
    BufferAttribute,
    BufferGeometry,
    Frustum,
    Group,
    InstancedMesh,
    Matrix4,
    Mesh,
    MeshBasicMaterial,
    MeshStandardNodeMaterial,
    Sphere,
    StorageBufferAttribute,
    Vector2,
    Vector3,
    Vector4,
    type Color,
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
    mat4,
    max,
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

/**
 * 首次 compute 前声明缓冲的最终用途（index / indirect）。必须在绑定 storage 之前，
 * 否则 WebGPU 按纯 storage 创建，后续 SetIndexBuffer 因缺 BufferUsage::Index 整帧失败。
 */
function renderablesDeclare(pipeline: GpuCutPipeline, renderer: ComputeRenderer): void {
    pipeline.declareBuffers(renderer);
}


/** Proxy material: writes nothing in the main pass, still casts into CSM. */
const SHADOW_PROXY_MATERIAL = new MeshBasicMaterial({
    colorWrite: false,
    depthWrite: false,
    depthTest: false
});

export class NaniteRenderer implements NaniteRenderBackend {
    private readonly m_renderables = new WeakMap<NaniteMesh, InstanceRenderables>();
    /** 每 asset 的批处理段（每 pipeline 分块 × 材质一条间接命令，挂实例父节点=anchor 复制路径） */
    private readonly m_batched = new WeakMap<NaniteAsset, BatchedSegments[]>();
    /** 已创建批处理段的 asset 列表（WeakMap 不可遍历，帧首隐藏用） */
    private readonly m_batchedAssets: NaniteAsset[] = [];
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
    private readonly m_shadowGeometries = new WeakMap<NaniteAsset, BufferGeometry>();
    /** 每 asset 的阴影代理（一次 draw 覆盖全部实例；全分辨率/逐实例代理会压垮阴影 pass） */
    private readonly m_shadowMeshes = new WeakMap<NaniteAsset, InstancedMesh>();
    /** 已创建代理的 asset 列表（WeakMap 不可遍历；每帧先整体隐藏） */
    private readonly m_shadowAssets: NaniteAsset[] = [];
    /** 光栅化路径：hardware = 每实例每材质间接绘制；software = 软光栅 + resolve */
    rasterizer: "hardware" | "software" = "hardware";
    private m_capabilities: NaniteCapabilities | null = null;
    private m_vis: NaniteVisibilityBuffer | null = null;
    private m_rasters = new WeakMap<GpuCutPipeline, NaniteSoftwareRaster>();
    private readonly m_rasterList: NaniteSoftwareRaster[] = [];
    private readonly m_pipelineIds = new Map<GpuCutPipeline, number>();
    private readonly m_vertexStorage = new WeakMap<NaniteAsset, NaniteVertexStorage>();
    private readonly m_resolveMaterials = new WeakMap<NaniteAsset, NaniteResolveMaterial[]>();
    private m_active = new Set<NaniteMesh>();
    private m_errorTargetPx = 1;
    private m_occlusion: OcclusionSource | null = null;
    private readonly m_viewport = new Vector2();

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
        if (software) {
            const vis = this.ensureVisibilityBuffer(
                this.m_capabilities.visibilityWrite,
                this.m_viewport.x,
                this.m_viewport.y
            );
            // 帧间乒乓：翻到另一半并清空 cur（每帧一次，与 pipeline 数无关）
            vis.flip();
            (renderer as ComputeRenderer).compute(vis.clearKernel);
        }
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
        for (const asset of this.m_batchedAssets) {
            const batched = this.m_batched.get(asset);
            if (batched) {
                for (const chunk of batched) {
                    if (chunk) chunk.root.visible = false;
                }
            }
        }
        // 阴影代理同样先整体隐藏，本帧提交的实例再填充实例矩阵
        for (const asset of this.m_shadowAssets) {
            const proxy = this.m_shadowMeshes.get(asset);
            if (proxy) proxy.visible = false;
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
            const submitted: NaniteMesh[] = [];
            for (const mesh of meshes) {
                const entry = this.ensureRenderables(mesh);
                if (!entry) {
                    continue; // 槽位耗尽：超出割池容量，本帧不画
                }
                submitted.push(mesh);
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
                // 恒等化批处理段世界矩阵：positionNode 已输出 RTE 世界坐标，anchor
                // 父链矩阵若再乘一次会把树送出屏幕（实例矩阵已含同一变换）
                {
                    const chunk = Math.floor(batch.entries[0].slot / this.m_maxInstances);
                    const bseg = this.ensureBatchedChunk(asset, chunk, meshes[0].parent as Object3D, renderer);
                    bseg.root.matrix.copy(bseg.parent.matrixWorld).invert();
                    bseg.root.matrixWorldNeedsUpdate = true;
                }
                const models = batch.meshes.map(mesh => mesh.matrixWorld);
                pipeline.loadedPages = asset.loadedPages;
                pipeline.setParams(this.m_errorTargetPx);
                renderablesDeclare(pipeline, renderer);
                pipeline.updateInstances(
                    renderer,
                    camera,
                    models,
                    viewportHeight,
                    this.m_occlusion
                );
                if (software) {
                    // 割结果已在 counter/compact：软光栅消费它们写可见性缓冲
                    const raster = this.getRaster(pipeline, asset);
                    if (raster) {
                        raster.raster({
                            renderer: frame.renderer as WebGPURenderer,
                            instanceCount: batch.meshes.length,
                            viewProj: viewProjection,
                            viewportWidth: this.m_viewport.x,
                            viewportHeight: this.m_viewport.y,
                            models: pipeline.modelsData
                        });
                        raster.addToScene(frame.scene);
                        for (const mesh of raster.resolveMeshes) mesh.visible = true;
                    }
                } else {
                    // 硬件路径：批处理段（每材质一条间接命令覆盖全部实例）点亮
                    const chunk = Math.floor(batch.entries[0].slot / this.m_maxInstances);
                    const bseg = this.ensureBatchedChunk(asset, chunk, meshes[0].parent as Object3D, renderer);
                    bseg.root.visible = true;
                }
            }

            this.updateShadowProxy(asset, submitted, frame.scene);
        }
    }

    /**
     * 每 asset 一个 InstancedMesh 阴影代理：把本帧提交实例的 world 矩阵写入实例表，
     * 阴影 pass 一次 draw 覆盖全部实例。逐实例代理在 500 棵时会多出 500 次 draw，
     * 移动镜头时直接把帧预算顶爆（p95 16.7→32ms 实测）。
     */
    private updateShadowProxy(asset: NaniteAsset, meshes: NaniteMesh[], scene: Object3D): void {
        let proxy = this.m_shadowMeshes.get(asset);
        if (!proxy) {
            const capacity = this.m_maxInstances * this.m_maxPipelineChunks;
            proxy = new InstancedMesh(
                this.getShadowGeometry(asset),
                SHADOW_PROXY_MATERIAL,
                capacity
            );
            proxy.name = "nanite-shadow-instances";
            proxy.frustumCulled = false; // 实例矩阵是 RTE world，几何包围球不含实例变换
            proxy.castShadow = true;
            proxy.receiveShadow = false;
            proxy.matrixAutoUpdate = false;
            proxy.count = 0;
            this.m_shadowMeshes.set(asset, proxy);
            this.m_shadowAssets.push(asset);
            scene.add(proxy);
        }
        const count = Math.min(meshes.length, proxy.instanceMatrix.count);
        for (let i = 0; i < count; i++) {
            proxy.setMatrixAt(i, meshes[i].matrixWorld);
        }
        proxy.count = count;
        proxy.instanceMatrix.needsUpdate = true;
        proxy.visible = count > 0;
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
        for (const asset of this.m_shadowAssets) {
            const proxy = this.m_shadowMeshes.get(asset);
            if (proxy) proxy.removeFromParent();
        }
        this.m_shadowAssets.length = 0;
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
    /** 每分块的批处理段惰性创建（chunk 首次被实例命中才建，省显存） */
    private ensureBatchedChunk(asset: NaniteAsset, chunk: number, parent: Object3D, renderer: ComputeRenderer): BatchedSegments {
        const existingList = this.m_batched.get(asset);
        if (existingList && existingList[chunk]) {
            return existingList[chunk];
        }
        let list = existingList;
        if (!list) {
            list = [];
            this.m_batched.set(asset, list);
            this.m_batchedAssets.push(asset);
        }
        const attributes = this.getAttributes(asset);
        const materials = this.getMaterials(asset);
        const vertex = this.getVertexStorage(asset);
        const pipeline = this.getPipeline(asset, chunk);
        pipeline.setParams(this.m_errorTargetPx);
        renderablesDeclare(pipeline, renderer);
        const batchedMaterials = this.getBatchedMaterials(asset, pipeline, vertex);
        const root = new Group();
        root.name = `nanite-batched-${chunk}`;
        root.matrixAutoUpdate = false;
        const segments: Mesh[] = [];
        const data = pipeline.data;
        for (let m = 0; m < batchedMaterials.length && m < data.materialCount; m++) {
            if (data.materialCapacity[m] === 0) {
                continue;
            }
            const geometry = new BufferGeometry();
            geometry.setAttribute("position", attributes.position);
            geometry.setAttribute("normal", attributes.normal);
            if (attributes.uv) {
                geometry.setAttribute("uv", attributes.uv);
            }
            // 索引缓冲 = compact 本体（值为 inst<<24|vtx 的打包索引）：vertex_index 即
            // 打包值，positionNode 从中解包实例号与顶点号（UE 顶点拉取式，无独立序号缓冲）
            geometry.setIndex(pipeline.compactIndex);
            geometry.setIndirect(pipeline.indirect, m * 20);
            geometry.boundingSphere = pipeline.bounds.clone();
            geometry.boundingBox = new Box3(
                new Vector3(...asset.meta.boundsMin),
                new Vector3(...asset.meta.boundsMax)
            );
            const segment = new Mesh(geometry, batchedMaterials[m]);
            segment.name = `nanite-batched-${chunk}-${m}`;
            segment.frustumCulled = false; // culling happens per cluster in compute
            segment.receiveShadow = true;
            segment.castShadow = false; // shadows come from the instanced proxy
            segment.matrixAutoUpdate = false;
            segments.push(segment);
            root.add(segment);
        }
        parent.add(root);
        const created: BatchedSegments = { pipeline, chunk, root, segments, parent };
        list[chunk] = created;
        return created;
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
            // 非 NodeMaterial（工厂 OPAQUE 用普通 MeshStandardMaterial）必须转节点材质，
            // 否则 positionNode 被静默忽略 → 顶点按序号索引飞出屏幕
            const isNode = (src as unknown as { isNodeMaterial?: boolean }).isNodeMaterial === true;
            let mat: Material;
            if (isNode) {
                mat = src.clone();
            } else {
                const std = new MeshStandardNodeMaterial({
                    name: src.name,
                    metalness: src.metalness,
                    roughness: src.roughness,
                    side: src.side
                });
                std.map = src.map ?? null;
                std.normalMap = src.normalMap ?? null;
                std.metalnessMap = src.metalnessMap ?? null;
                std.roughnessMap = src.roughnessMap ?? null;
                std.color.copy(src.color);
                std.alphaTest = src.alphaTest;
                if (src.normalMap && std.normalScale && src.normalScale) {
                    std.normalScale.copy(src.normalScale);
                }
                mat = std;
            }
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
            mat.normalNode = varying(normalize(model.mul(vec4(localNormal, 0.0)).xyz));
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
                if (mat.map) {
                    mat.colorNode = texture(mat.map, uvFetched);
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

    /**
     * 每 asset 的批处理段：每 pipeline 分块 × 材质段一个 Mesh、一条间接命令覆盖
     * 该分块全部实例（drawcall = 分块数 × 材质数，与 UE 的 per-pass 一条间接一致）。
     * 段挂帧场景（恒等矩阵）；顶点级实例矩阵由 positionNode 从 compactInst/models 取。
     */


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
     */
    private getPipeline(asset: NaniteAsset, chunk = 0): GpuCutPipeline {
        let pool = this.m_pipelines.get(asset);
        if (!pool) {
            pool = [];
            this.m_pipelines.set(asset, pool);
        }
        while (pool.length <= chunk) {
            const pipeline = new GpuCutPipeline(asset.resource, this.m_maxInstances);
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
        this.m_vis = new NaniteVisibilityBuffer(mode, w, h);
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
            id
        );
        this.m_rasters.set(pipeline, raster);
        this.m_rasterList.push(raster);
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

    /**
     * 阴影代理几何：取**最粗一级**（根簇）的索引。全分辨率代理在密林里等于把
     * 主 pass 再画一遍（500 棵 × 26.8k = 1340 万三角形），阴影轮廓用粗级足够；
     * 顶点共享主段的 attribute，材质与主 pass 相同（colorWrite=false 只进 CSM）。
     */
    private getShadowGeometry(asset: NaniteAsset): BufferGeometry {
        // 阴影并入割集管线：镜像割产出选中簇集（asset.shadowClusters），阴影
        // 画割选内容（粗细随割自适应）；镜像未运行（null）退化为最粗一级。
        // revision 变化才重建索引（镜像割低频运行）。
        const existing = this.m_shadowGeometries.get(asset);
        const revision = asset.shadowClustersRevision;
        if (existing && existing.userData.shadowRevision === revision && existing.userData.shadowReady === true) {
            return existing.geometry;
        }
        const resource = asset.resource;
        const attributes = this.getAttributes(asset);
        let maxMip = 0;
        for (let cluster = 0; cluster < resource.clusterCount; cluster++) {
            const mip = resource.clusterMisc(cluster)[0];
            if (mip > maxMip) maxMip = mip;
        }
        const cutSet = asset.shadowClusters;
        const indices: number[] = [];
        for (let cluster = 0; cluster < resource.clusterCount; cluster++) {
            if (cutSet ? !cutSet.has(cluster) : resource.clusterMisc(cluster)[0] !== maxMip) {
                continue;
            }
            if (!resource.isPageLoaded(resource.clusterPageOf(cluster))) {
                continue;
            }
            const range = resource.clusterRange(cluster);
            const slots = resource.clusterIndices(cluster);
            const base = resource.clusterArenaBase(cluster);
            for (let i = 0; i < range[3]; i++) {
                indices.push(base + slots[i]);
            }
        }
        const geometry = existing ? existing.geometry : new BufferGeometry();
        geometry.setAttribute("position", attributes.position);
        geometry.setAttribute("normal", attributes.normal);
        if (attributes.uv) {
            geometry.setAttribute("uv", attributes.uv);
        }
        geometry.setIndex(new BufferAttribute(new Uint32Array(indices), 1));
        geometry.boundingSphere = new Box3(
            new Vector3(...asset.meta.boundsMin),
            new Vector3(...asset.meta.boundsMax)
        ).getBoundingSphere(new Sphere());
        geometry.userData.shadowRevision = revision;
        geometry.userData.shadowReady = indices.length > 0;
        this.m_shadowGeometries.set(asset, geometry);
        return geometry;
    }
}
