/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Scene-level Nanite manager: drives vertex-page streaming within a per-frame
 * budget and hands the visible instance list to the render backend. Instances
 * of the same asset share one {@link NaniteAsset}, not one pipeline.
 *
 * The instance list comes from the scene graph (MapView collects every
 * `isNaniteMesh` node each frame); the system owns no registry of its own, so
 * adding/removing an anchor is the only lifecycle operation needed.
 */

import {
    type Camera,
    type ComputeNode,
    type Frustum,
    type Object3D,
    type WebGPURenderer,
    Vector2,
    Vector3
} from "three/webgpu";

import { detectNaniteCapabilities, type NaniteCapabilities } from "./NaniteCapabilities";
import { mirrorClusterDecision, type MirrorView } from "./NaniteCullingRules";
import {
    NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS,
    type NaniteViewMeshLodBias
} from "./NaniteViewMeshLodBias";
import { NaniteSoftwareRaster } from "./NaniteSoftwareRaster";
import { sumNaniteStreamingStats } from "./NaniteStreamingStats";
import type { DirectionalLight } from "three/webgpu";
import type { GpuCutPipeline, OcclusionSource } from "./NaniteCutPipeline";
import type { NaniteMesh } from "./NaniteMesh";
import type { NaniteAsset } from "./NaniteLoader";
import { nanitePerf } from "./NaniteResource";
import type { NaniteViewSize } from "./NaniteViewSize";
import type { NaniteWpoDefinition } from "./NaniteWorldPositionOffset";

export interface NaniteFrameState {
    renderer: WebGPURenderer;
    scene: Object3D;
    camera: Camera;
    frustum: Frustum;
    /**
     * 场景 pass 渲染目标的像素尺寸——Nanite 视图的光栅分辨率（UE
     * `FPackedView.ViewSizeAndInvSize`：视图是光栅上下文里的子矩形，割集的 LOD 比例
     * 由它推导）。省略 = 绘制缓冲。FSR 把场景 pass 降到显示分辨率以下时必须传入，
     * 见 `NaniteViewSize.ts`。
     */
    scenePassSize?: Readonly<NaniteViewSize>;
    /**
     * UE `PrimaryScreenPercentageMethod == TemporalUpscale`：主视图由时域上采样器
     * 重建（本引擎 = `aa=fsr`），割的屏幕误差目标要按 UE `r.Nanite.ViewMeshLODBias`
     * 收窄。与 `scenePassSize` 必须成对提供（乘子比较两个网格的宽度）；省略 =
     * false = 乘子恰为 1。见 `NaniteViewMeshLodBias.ts`。
     */
    temporalUpscale?: boolean;
}

/**
 * 速度 MRT 的提供者（`ViewRenderManager` 结构上满足）。
 *
 * 为什么需要它：Nanite 软光栅的 resolve 材质是全屏三角形，`positionNode` 是
 * 「相机射线上常数 NDC 深度 z0 平面上的点」。那是**着色**近似（fog/IBL 距离），
 * 拿去做速度会把平移项按平面深度放大——z0 被 `Math.max(0.02, …)` 钳到 25 m
 * （实测 near=0.5 的页面），108 m 树冠的平移项实测偏 4.1×、499 m 偏 19×。
 *
 * 现行机制（2026-12-18）：resolve/硬件段不再用世界点 + 相机项公式——那对移动模型
 * 是瞎的（相机-only 速度把上一帧位置按 `p + ΔC` 重建，物体自身位移完全不在里面，
 * 移动的车在 FSR 下拖鬼影）。改用实例表里的 UVP 对：`PrevUVP × 局部顶点` 与
 * `UVP × 局部顶点` 的 NDC 差（UE NaniteDepthExport.usf:185 的 Current/Prev UVP 形状）。
 * provider 因此只需要回答「场景 pass 现在是否带 velocity MRT」。
 */
export interface NaniteVelocityProvider {
    /**
     * 可选：true = 场景 pass 当前带 velocity MRT（FSR/TAA 图）。resolve/硬件段据此
     * 挂逐实例 velocity 覆盖；false/缺省 = 不注入（无 velocity MRT 的 pass 上，材质级
     * velocity 条目会顶掉整个颜色输出）。
     */
    readonly velocityMrtActive?: boolean;
    /**
     * 可选：相机-only 的世界点速度（旧 resolve 公式；渲染路径已改走 UVP 对重建，
     * 不再调用，保留作公共面）。
     */
    buildPerPixelVelocityNode?(worldPos: any): any;
}

/** Rasterization backend (hardware or software) driven by the system. */
export interface NaniteRenderBackend {
    update(instances: NaniteMesh[], frame: NaniteFrameState): void;
    /** Compute kernels owned by the active Nanite content (pipeline prewarm). */
    collectComputeNodes?(): ComputeNode[];
    /**
     * Called once when the last instance leaves the scene: hide every
     * Nanite-owned object and drop the per-frame instance state. Later empty
     * frames do not call {@link update} at all (nothing to draw, no work); the
     * next `update` with instances re-activates the backend.
     */
    deactivate?(): void;
    setOcclusionSource?(source: OcclusionSource | null): void;
    /**
     * Velocity-MRT provider (the ViewRenderManager). The software-raster
     * resolve material is a fullscreen triangle whose `positionNode` sits on a
     * constant-depth shading plane; its velocity must instead use the
     * per-pixel world point it already resolves for shadows (see
     * {@link NaniteVelocityProvider}).
     */
    setVelocityProvider?(provider: NaniteVelocityProvider | null): void;
    /** 光栅化路径：hardware = 每实例每材质间接绘制；software = 软光栅 + resolve */
    rasterizer?: "hardware" | "software";
    /** 全局风（UE WindDirectionalSource）：作用范围 = 显式声明 mesh.windSway 的资产 */
    setWind?(params: { directionDeg?: number; strength?: number; speed?: number }): void;
    /**
     * 软光栅模式的硬件路由阈值（像素，簇的保守投影最长边）。≤ 0 = 关闭阈值判据；
     * 软件光栅仍守住 UE SetupTriangle 的 64px 有效域，>63px 的簇一律交硬件
     * （见 `NaniteCullingRules.effectiveMinPixelsPerEdgeHW`）。
     */
    hardwareRasterEdgePx?: number;
    /** 目标屏幕误差（像素），驱动逐簇 LOD 选择 */
    errorTargetPx?: number;
    /** r.Shadow.NaniteLODBias（默认 1.0）：阴影视图的目标屏幕误差 = 主视图目标 × 2^bias */
    shadowLodBias?: number;
    /**
     * r.Nanite.ViewMeshLODBias.{Enable,Offset,Min}（UE 默认 enable=1/offset=0/min=-2）：
     * 时域上采样主视图的误差目标补偿。只作用于主视图——阴影视图有自己的
     * `2^-r.Shadow.NaniteLODBias`（ShadowSceneRenderer.cpp:142），不吃这个补偿。
     */
    viewMeshLodBias?: NaniteViewMeshLodBias;
    /**
     * 阴影视图提供者（多视图合批，UE FMultiViewDim）：返回本帧全部 CSM 级联灯；null = 旧版
     * 逐视图路径。接线点 = 持有 CSM 的组合层（引擎大气系统 / 示例页）。
     */
    setShadowViewsProvider?(provider: (() => readonly DirectionalLight[]) | null): void;
    /** 全部割管线（CPU 镜像割从这里取与 GPU 割同一份实例表输入） */
    readonly pipelines?: readonly GpuCutPipeline[];
    /** 阴影视图的割管线（UE 阴影 pass 同样产生流式请求：CullingConfig.bUpdateStreaming） */
    readonly shadowPipelines?: readonly GpuCutPipeline[];
    /** 给资产挂 / 摘 WPO 材质图（UE 材质的 World Position Offset）；实例级开关在 NaniteMesh 上 */
    setWorldPositionOffset?(asset: NaniteAsset, definition: NaniteWpoDefinition | null): void;
    /**
     * First-use construction ahead of the asset's first visible frame (UE
     * registers render state at mesh creation, not at first draw): cut
     * pipeline, vertex GPU buffers, segment meshes, software raster. Optional;
     * backends without it simply build lazily on first draw.
     */
    prewarm?(asset: NaniteAsset, renderer: WebGPURenderer): void;
    /**
     * 资产级不透明度覆盖（HLOD 跨淡）；1 = 原始，0..1 淡出。阴影 / 深度 pass 不参与。
     * `invertDither` 标记跨淡的细层一侧：screen-door 图案取粗层的补集。
     */
    setAssetOpacity?(asset: NaniteAsset, opacity: number, invertDither?: boolean): void;
    /** 当前全局风状态（面板回读；与 setWind 输入同口径） */
    getWind?(): { directionDeg: number; strength: number; speed: number };
    dispose(): void;
}

export class NaniteSystem {
    readonly capabilities: NaniteCapabilities;

    private m_backend: NaniteRenderBackend | null = null;
    /** True while the backend has seen a non-empty instance list (deactivate gate). */
    private m_backendActive = false;
    private m_occlusion: OcclusionSource | null = null;
    /** 速度 MRT 提供者（见 {@link NaniteVelocityProvider}）；换后端时补发。 */
    private m_velocityProvider: NaniteVelocityProvider | null = null;
    /** Maximum vertex pages decoded per frame (across all instances). */
    private m_pageBudgetPerFrame = 2;
    /**
     * Live-vertex memory budget in bytes across all assets (position+normal
     * +uv floats per vertex). 0 = unbounded (default; no eviction). When the
     * total exceeds the budget, whole assets outside the current visible
     * instance set are evicted least-recently-seen first.
     */
    private m_pageByteBudget = 0;
    /** Asset → last frame index it appeared in the visible instance list. */
    private readonly m_lastSeenFrame = new Map<NaniteAsset, number>();
    /** Asset → per-page last-used frame index (CPU mirror cut, low frequency). */
    private readonly m_pageLastUsed = new WeakMap<NaniteAsset, Map<number, number>>();
    /** Asset → last frame the mirror cut ran on it. */
    private readonly m_mirrorFrame = new WeakMap<NaniteAsset, number>();
    private m_frameIndex = 0;
    private m_disposed = false;
    /** CPU 镜像割的运行间隔（帧）与页陈旧阈值。 */
    private static readonly MIRROR_INTERVAL = 30;
    private static readonly PAGE_STALE_FRAMES = 90;
    private readonly m_scratchSize = new Vector2();
    /** 预算超限告警的边沿标记：越界时告警一次，回到界内复位（不逐帧刷屏） */
    private m_budgetBreached = false;
    /**
     * Demand-driven page loads in flight (see {@link NaniteSystem.isStreaming}). A load counts
     * from the `loadNextPage()` call until its promise settles, so a failure never keeps the
     * loop alive (the next frame that renders for another reason retries, as before).
     */
    private m_streamLoads = 0;
    /** A wanted page was decoded since the last {@link NaniteSystem.update} consumed it. */
    private m_pagesArrived = false;

    /** 流式/淘汰的累计观测（HUD / 长时行为观察用；数值在 evictIfNeeded 内结账） */
    readonly stats = {
        /** 已解码顶点字节总量（所有见过的资产；每帧淘汰后口径） */
        liveBytes: 0,
        /** 上界（pageByteBudget；0 = 未配置预算） */
        budget: 0,
        /** 当前是否超限（淘汰跑完后仍 > budget） */
        overBudget: false,
        /** 累计整资产淘汰数 */
        evictedAssets: 0,
        /** 累计页淘汰数（含整资产淘汰展开的页） */
        evictedPages: 0,
        /** Σ已加载页 / Σ总页数（所有见过资产） */
        loadedPages: 0,
        totalPages: 0,
        /** 累计页解码耗时（主线程，诊断） */
        decodeMs: 0,
        /** 累计解码页数 */
        decodePages: 0,
        /** 累计结构段读取耗时 */
        structureMs: 0,
        /** 最近一帧 NaniteSystem.update 的 CPU 耗时（含镜像割/实例准备） */
        lastUpdateMs: 0,
        /** 历史最大 update 耗时 */
        maxUpdateMs: 0
    };

    constructor(renderer: WebGPURenderer) {
        this.capabilities = detectNaniteCapabilities(renderer);
    }

    get pageBudgetPerFrame(): number {
        return this.m_pageBudgetPerFrame;
    }
    set pageBudgetPerFrame(budget: number) {
        this.m_pageBudgetPerFrame = Math.max(0, Math.floor(budget));
    }

    /**
     * Per-frame cap on COMPRESSED page bytes scheduled for decode (0 =
     * unbounded). Decoded vertex data expands several-fold (u16-quantized
     * positions/normals/uv → f32 arena writes → GPU partial uploads), so a
     * page-count budget alone still bursts tens of MB of uploads into one
     * frame when large pages stream in (measured 166 MB in a single frame on
     * the 92-tree forest at a level switch). The cap spreads that traffic.
     */
    get pageBytesBudgetPerFrame(): number {
        return this.m_pageBytesBudgetPerFrame;
    }
    set pageBytesBudgetPerFrame(budget: number) {
        this.m_pageBytesBudgetPerFrame = Math.max(0, Math.floor(budget));
    }

    private m_pageBytesBudgetPerFrame = 4 << 20;

    /**
     * Queues an asset for first-use construction (UE registers render state at
     * mesh creation, not at first draw). HLOD proxy factories call this when a
     * proxy finishes loading; the queue drains one asset per rendered frame in
     * {@link update}, moving cut-pipeline construction, vertex GPU buffers and
     * segment/raster materials off the level-switch frame.
     */
    prewarm(mesh: NaniteMesh): void {
        const asset = mesh.asset;
        if (!this.m_prewarmQueued.has(asset) && !this.m_prewarmDone.has(asset)) {
            this.m_prewarmQueued.add(asset);
            this.m_prewarmQueue.push(asset);
        }
    }

    /** One queued asset per frame; idempotent and failure-tolerant. */
    private drainPrewarm(frame: NaniteFrameState): void {
        const asset = this.m_prewarmQueue.shift();
        if (asset === undefined) {
            return;
        }
        this.m_prewarmQueued.delete(asset);
        this.m_prewarmDone.add(asset);
        this.m_prewarmGeneration++;
        try {
            this.m_backend?.prewarm?.(asset, frame.renderer);
        } catch (error) {
            // Prewarm is an optimization: any failure must not break the
            // lazy first-draw path, which builds the same objects on demand.
            console.warn(`Nanite prewarm failed for ${asset.manifestUrl}:`, error);
        }
    }

    private readonly m_prewarmQueue: NaniteAsset[] = [];
    private readonly m_prewarmQueued = new Set<NaniteAsset>();
    private readonly m_prewarmDone = new Set<NaniteAsset>();
    /** Bumped after each drain; lets the host re-arm its incremental compile. */
    private m_prewarmGeneration = 0;

    /** Assets still waiting for their first-use prewarm drain (host hook-up). */
    get pendingPrewarmCount(): number {
        return this.m_prewarmQueue.length;
    }

    /** Monotonic count of completed prewarm drains (host compares to re-arm). */
    get prewarmGeneration(): number {
        return this.m_prewarmGeneration;
    }

    /** Live-vertex memory budget in bytes (0 = unbounded; no eviction). */
    get pageByteBudget(): number {
        return this.m_pageByteBudget;
    }
    set pageByteBudget(budget: number) {
        this.m_pageByteBudget = Math.max(0, Math.floor(budget));
    }

    /**
     * True while a vertex page the view needs is still on its way to the screen: a page load is
     * in flight, or a page was decoded since the last `update()` (its clusters enter the cut
     * only in the next frame). MapView keeps its on-demand render loop alive on this signal.
     *
     * Pages are scheduled inside `update()`, i.e. only while frames are rendered. Without this
     * signal the loop stopped as soon as the camera was still and the fades had settled, with
     * every asset frozen at its streaming frontier: the DAG groups whose child pages had not
     * arrived are drawn as their coarse parent clusters, so a tile of trees showed bare trunks
     * until the camera moved. Tiles have the same contract through
     * `VisibleTileSet.allVisibleTilesLoaded`; UE needs no equivalent because it renders every
     * frame and `FNaniteStreamingManager` advances with it.
     */
    get isStreaming(): boolean {
        return this.m_pagesArrived || this.m_streamLoads > 0;
    }

    /**
     * 光栅化路径（转发给 backend）。默认 software = UE 的混合口径
     * （r.Nanite.MinPixelsPerEdgeHW=32：小簇软件光栅 + VisBuffer 单次 resolve，大簇硬件）；
     * 实测近景森林比纯硬件快 4.7ms（884×1237：11.5 vs 16.2）。`hardware` 仅作对照/回退。
     */
    get rasterizer(): "hardware" | "software" {
        return this.m_backend?.rasterizer ?? "software";
    }
    set rasterizer(mode: "hardware" | "software") {
        if (this.m_backend) {
            this.m_backend.rasterizer = mode;
        }
    }

    /** 软光栅模式的硬件路由阈值（像素，簇的保守投影最长边；≤ 0 = 关闭阈值判据，>63px 仍交硬件），转发给 backend */
    get hardwareRasterEdgePx(): number {
        return this.m_backend?.hardwareRasterEdgePx ?? NaniteSoftwareRaster.DEFAULT_HW_EDGE_PX;
    }
    set hardwareRasterEdgePx(value: number) {
        if (this.m_backend) {
            this.m_backend.hardwareRasterEdgePx = value;
        }
    }

    /** 割的屏幕误差目标（像素，转发给 backend；缺省 1）——调大可显著降低绘制三角形数 */
    get errorTargetPx(): number {
        return this.m_backend?.errorTargetPx ?? 1;
    }
    set errorTargetPx(value: number) {
        this.m_errorTargetPx = value;
        if (this.m_backend) {
            this.m_backend.errorTargetPx = value;
        }
    }
    private m_errorTargetPx = 1;

    /** r.Shadow.NaniteLODBias（转发给 backend；默认 1.0） */
    get shadowLodBias(): number {
        return this.m_backend?.shadowLodBias ?? 1;
    }
    set shadowLodBias(value: number) {
        if (this.m_backend) {
            this.m_backend.shadowLodBias = value;
        }
    }

    /**
     * r.Nanite.ViewMeshLODBias（转发给 backend；UE 默认 enable=1/offset=0/min=-2）。
     * 全量赋值（主题 partial 由 MapView 合并）；主视图下一帧的割指纹自动失效。
     */
    get viewMeshLodBias(): NaniteViewMeshLodBias {
        return this.m_viewMeshLodBias;
    }
    set viewMeshLodBias(value: Readonly<NaniteViewMeshLodBias>) {
        const defaults = NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS;
        this.m_viewMeshLodBias = {
            enable: value.enable === true,
            offset: Number.isFinite(value.offset) ? value.offset : defaults.offset,
            min: Number.isFinite(value.min) ? value.min : defaults.min
        };
        if (this.m_backend) {
            this.m_backend.viewMeshLodBias = this.m_viewMeshLodBias;
        }
    }

    private m_viewMeshLodBias: NaniteViewMeshLodBias = { ...NANITE_VIEW_MESH_LOD_BIAS_DEFAULTS };

    /** 阴影视图提供者（多视图合批，转发给 backend；null = 旧版逐视图路径） */
    setShadowViewsProvider(provider: (() => readonly DirectionalLight[]) | null): void {
        this.m_backend?.setShadowViewsProvider?.(provider);
    }

    attachBackend(backend: NaniteRenderBackend): void {
        if (this.m_backend && this.m_backend !== backend) {
            this.m_backend.dispose();
        }
        this.m_backend = backend;
        // A fresh backend owns no visible objects yet.
        this.m_backendActive = false;
        backend.setOcclusionSource?.(this.m_occlusion);
        backend.setVelocityProvider?.(this.m_velocityProvider);
        // theme.nanite.viewMeshLodBias 可能在系统创建前就已加载：挂上 backend 立即重放
        // （只重放本字段——errorTargetPx / shadowLodBias 的既有语义不变）。
        backend.viewMeshLodBias = this.m_viewMeshLodBias;
    }

    /**
     * 速度 MRT 的逐像素提供者（`MapView.updateNaniteInstances` 每帧传 viewRenderManager）。
     * 只对软光栅 resolve 材质生效；硬件段的速度本就是真实顶点世界点。
     */
    setVelocityProvider(provider: NaniteVelocityProvider | null): void {
        this.m_velocityProvider = provider;
        this.m_backend?.setVelocityProvider?.(provider);
    }

    /**
     * 给资产挂 / 摘 WPO 材质图（UE 材质的 World Position Offset，NaniteWorldPositionOffset.ts）。
     * 实例是否求值 / 是否按距离关闭由各 NaniteMesh 的 worldPositionOffset / worldPositionOffsetDisableDistance 决定。
     */
    setWorldPositionOffset(asset: NaniteAsset, definition: NaniteWpoDefinition | null): void {
        this.m_backend?.setWorldPositionOffset?.(asset, definition);
    }

    /**
     * 资产级不透明度覆盖（HLOD 跨淡）：0..1，1 = 原始。由 HlodSystem 在选择/淡入
     * 过程中逐帧驱动；后端不支持时静默保持原样（子集实现允许省略）。
     */
    setAssetOpacity(asset: NaniteAsset, opacity: number, invertDither: boolean = false): void {
        this.m_backend?.setAssetOpacity?.(asset, opacity, invertDither);
    }

    /** 全局风（UE WindDirectionalSource 的对应物）：作用范围 = 显式声明 mesh.windSway 的资产 */
    setWind(params: { directionDeg?: number; strength?: number; speed?: number }): void {
        this.m_backend?.setWind?.(params);
    }

    /** 当前全局风状态（回读；后端未建时给引擎缺省 = 关风、速度 1.3） */
    get wind(): { directionDeg: number; strength: number; speed: number } {
        return this.m_backend?.getWind?.() ?? { directionDeg: 0, strength: 0, speed: 1.3 };
    }

    /** Last frame's scene depth; null disables HZB occlusion culling. */
    setOcclusionSource(source: OcclusionSource | null): void {
        this.m_occlusion = source;
        this.m_backend?.setOcclusionSource?.(source);
    }

    /** Per-frame entry point, called before the scene pass. */
    update(instances: NaniteMesh[], frame: NaniteFrameState): void {
        if (this.m_disposed) {
            return;
        }
        const updateStartedAt = typeof performance !== "undefined" ? performance.now() : 0;
        this.m_frameIndex++;
        // Prewarm drain first: it must run even on empty-instance frames
        // (preloaded coarse-level assets have no instances yet), one per frame.
        this.drainPrewarm(frame);
        // 镜像割必须先于淘汰：位姿变化时淘汰若用 stale 的 selected 集，会把
        // 新位姿需要的页先杀掉（加载/淘汰抖动 → drawn 崩零，实机抓过）。
        if (instances.length > 0 && this.m_pageByteBudget > 0) {
            // 镜像割只在配置了预算时有意义（它的产出 = 页级 LRU 与流式优先序）
            this.mirrorCuts(instances, frame);
        }
        this.evictIfNeeded(instances);
        if (instances.length > 0) {
            this.m_backendActive = true;
            this.schedulePages(instances, frame);
            this.m_backend?.update(instances, frame);
        } else if (this.m_backendActive) {
            // Last instance left the scene. The backend's update() is the only
            // place that hides resolve meshes / segment roots / shadow depth
            // meshes, so without this one-shot call they keep drawing the last
            // visibility buffer (a frozen forest). Empty frames after this do
            // no backend work at all; re-adding an instance calls update()
            // again, which re-shows what the new frame needs.
            this.m_backendActive = false;
            this.m_backend?.deactivate?.();
        }
        // Everything decoded before this point has been consumed by this frame's cut and
        // uploads; a page decoding later sets the flag again and asks for one more frame.
        this.m_pagesArrived = false;
        this.stats.decodeMs = nanitePerf.decodeMs;
        this.stats.decodePages = nanitePerf.decodePages;
        this.stats.structureMs = nanitePerf.structureMs;
        if (updateStartedAt !== 0) {
            const elapsed = performance.now() - updateStartedAt;
            this.stats.lastUpdateMs = elapsed;
            this.stats.maxUpdateMs = Math.max(this.stats.maxUpdateMs, elapsed);
        }
    }

    /** Compute kernels owned by the active Nanite backend (engine pipeline prewarm). */
    collectComputeNodes(): ComputeNode[] {
        return this.m_backend?.collectComputeNodes?.() ?? [];
    }

    /**
     * UE StreamingManager-style budget eviction, whole-asset granularity:
     * when live vertex bytes exceed {@link pageByteBudget}, assets OUTSIDE the
     * current visible instance set are evicted least-recently-seen first (all
     * pages of the asset at once). Per-page LRU inside a visible asset needs a
     * CPU-visible cut signal and is deliberately not approximated here.
     */
    private evictIfNeeded(instances: NaniteMesh[]): void {
        const budget = this.m_pageByteBudget;
        // Assets retained from earlier budgeted frames. No budget = no evictor
        // state; the recency map is only refreshed in the budgeted path (see
        // below), so eviction order is unchanged.
        const seenAssets =
            budget > 0 ? [...this.m_lastSeenFrame.entries()].filter(([, seen]) => seen > 0) : [];
        // Statistics are budget-independent (and asset-de-duplicated by the
        // helper): an unbudgeted scene still streams pages, so the HUD must not
        // read `页 0/0` (the old early return skipped the accounting).
        const accounted = sumNaniteStreamingStats(
            instances,
            seenAssets.map(([asset]) => asset),
            liveBytesOf
        );
        const record = this.stats;
        record.liveBytes = accounted.liveBytes;
        record.budget = budget;
        record.loadedPages = accounted.loadedPages;
        record.totalPages = accounted.totalPages;
        if (budget <= 0) {
            record.overBudget = false;
            this.m_budgetBreached = false;
            return;
        }

        // Refresh visibility recency (eviction input, budgeted path only).
        for (const mesh of instances) {
            this.m_lastSeenFrame.set(mesh.asset, this.m_frameIndex);
        }
        // Per-asset view for the page-level LRU below (instances share assets).
        const activeAssets = new Set<NaniteAsset>();
        for (const mesh of instances) {
            activeAssets.add(mesh.asset);
        }
        let total = accounted.liveBytes;
        if (total <= budget) {
            // 回到界内：复位告警边沿
            record.overBudget = false;
            this.m_budgetBreached = false;
            return;
        }

        // Eviction candidates, in order: ①整资产离开可见集（LRU 最老先）
        // ②可见资产的页——页级 LRU（mirrorCuts 产出的 selected 之外且陈旧）。
        let evictedAssets = 0;
        let evictedPages = 0;
        const absent = seenAssets
            .filter(([asset]) => !instances.some(mesh => mesh.asset === asset))
            .sort((a, b) => a[1] - b[1]);
        for (const [asset, seen] of absent) {
            if (total <= budget) {
                break;
            }
            const bytes = liveBytesOf(asset);
            if (bytes === 0) {
                continue;
            }
            const resource = asset.resource;
            for (let p = 0; p < resource.totalPages; p++) {
                if (resource.isPageLoaded(p)) {
                    evictedPages++;
                    resource.freePage(p);
                }
            }
            total -= bytes;
            evictedAssets++;
            this.m_lastSeenFrame.delete(asset);
            this.m_pageLastUsed.delete(asset);
        }
        if (total > budget) {
            // 页级 LRU：可见资产内、不在当前 selected 集且 lastUsed 陈旧的页。
            // 按 asset 去重遍历（同 asset 实例共享页表，按 mesh 跑是重复扫描）
            for (const asset of activeAssets) {
                if (total <= budget) {
                    break;
                }
                const stride = byteStride(asset);
                const resource = asset.resource;
                const pageLastUsed = this.m_pageLastUsed.get(asset);
                const selected = this.m_lastSelected.get(asset);
                if (!pageLastUsed) {
                    continue;
                }
                const stale: number[] = [];
                for (let p = 0; p < resource.totalPages; p++) {
                    if (!resource.isPageLoaded(p)) {
                        continue;
                    }
                    if (selected && selected.has(p)) {
                        continue;
                    }
                    // 从未进过镜像的页（刚加载）按【首次检查时刻】锚定一个镜像周期
                    // 的宽限——旧版用移动参照（frameIndex-30），页龄永远停在 30 帧，
                    // 永远达不到 90 帧陈旧线 = 淘汰永不触发（长时观察实锤）。
                    // 锚定后宽限随真实时间增长；期间被 selected 刷新则由镜像分支重置。
                    let used = pageLastUsed.get(p);
                    if (used === undefined) {
                        used = this.m_frameIndex - NaniteSystem.MIRROR_INTERVAL;
                        pageLastUsed.set(p, used);
                    }
                    if (this.m_frameIndex - used > NaniteSystem.PAGE_STALE_FRAMES) {
                        stale.push(p);
                    }
                }
                stale.sort((a, b) => (pageLastUsed.get(a) ?? 0) - (pageLastUsed.get(b) ?? 0));
                for (const p of stale) {
                    if (total <= budget) {
                        break;
                    }
                    const pageBytes = resource.pageVertexSpan(p) * stride;
                    resource.freePage(p);
                    total -= pageBytes;
                    evictedPages++;
                }
            }
        }
        // 上界断言：淘汰跑完仍超界 = 预算配得太小（selected 集本身就超预算）或
        // 记账漂移——边沿告警一次，回界内复位（不逐帧刷屏）。
        record.liveBytes = total;
        record.overBudget = total > budget;
        record.evictedAssets += evictedAssets;
        record.evictedPages += evictedPages;
        if (record.overBudget && !this.m_budgetBreached) {
            this.m_budgetBreached = true;
            console.warn(
                `[nanite] 页预算超限且淘汰后仍无法回落：live ${(total / 1048576).toFixed(
                    1
                )}MB > budget ${(budget / 1048576).toFixed(
                    1
                )}MB（selected 集超过预算本身？可见资产的工作集大于预算，或预算配得太小）`
            );
        } else if (!record.overBudget) {
            this.m_budgetBreached = false;
        }
    }

    /**
     * Advances streaming for assets that are not complete, most important
     * asset first. Importance is the solid angle of the instance bounds
     * `(radius / distance)²` in the RTE frame — a big, close asset hogs the
     * budget before a distant one, instead of whichever instance happened to
     * come first in the scene-graph walk. `loadNextPage` coalesces concurrent
     * calls per asset, so this stays idempotent under the per-frame budget.
     *
     * Pages decode strictly coarse-to-fine (`NaniteResource.decodePage`
     * enforces the order), so there is no intra-asset page priority yet —
     * that, and eviction, need a per-page availability bitfield through the
     * GPU cut (replacing the sequential `groupMaxPage` gate).
     */
    private schedulePages(instances: NaniteMesh[], frame: NaniteFrameState): void {
        let budget = this.m_pageBudgetPerFrame;
        if (budget <= 0) {
            return;
        }
        let bytes = 0;

        // Best importance per asset (instances of one asset share it).
        const wanted = new Map<NaniteAsset, number>();
        for (const mesh of instances) {
            const asset = mesh.asset;
            if (asset.isComplete || wanted.has(asset)) {
                continue;
            }
            wanted.set(asset, this.importanceOf(mesh, frame));
        }
        if (wanted.size === 0) {
            return;
        }

        const ordered = [...wanted.entries()].sort((a, b) => b[1] - a[1]);
        for (const [asset] of ordered) {
            if (budget <= 0) {
                break;
            }
            // Compressed-byte cap: one page of a large container can expand to
            // tens of MB of f32 arena writes and GPU partial uploads; decode
            // at most ~pageBytesBudgetPerFrame (compressed) per frame.
            const page = asset.peekNextPage();
            const size = page >= 0 ? asset.meta.pages[page]?.bytes ?? 0 : 0;
            if (bytes > 0 && bytes + size > this.m_pageBytesBudgetPerFrame) {
                break;
            }
            bytes += size;
            budget--;
            this.loadNextPageTracked(asset);
        }
    }

    /**
     * Starts one page of `asset` and, when the page is one the view asks for, reports the load
     * through {@link NaniteSystem.isStreaming} until the decoded page has been drawn.
     */
    private loadNextPageTracked(asset: NaniteAsset): void {
        const wanted = this.pageLoadIsWanted(asset);
        if (wanted) {
            this.m_streamLoads++;
        }
        asset
            .loadNextPage()
            .then(
                () => {
                    // Only a wanted page changes the cut; an unwanted one would ask for a frame
                    // that schedules the next unwanted load, and the chain would never idle.
                    if (wanted) {
                        this.m_pagesArrived = true;
                    }
                },
                error => {
                    // Decode failures only stall that asset's fine pages; the root
                    // page keeps it renderable.
                    console.warn(`Nanite page streaming failed for ${asset.manifestUrl}:`, error);
                }
            )
            .finally(() => {
                if (wanted) {
                    this.m_streamLoads--;
                }
            });
    }

    /**
     * Whether the next page of `asset` is on the path to what the view draws. Without a byte
     * budget every load is: pages arrive coarse to fine and nothing is evicted. With a budget
     * the CPU mirror cut names the wanted pages (`streamingOrder`); once those are loaded the
     * remaining loads only refill pages the page LRU freed as unused, and keeping frames alive
     * for them would loop (each arrival asks for a frame that starts the next load).
     */
    private pageLoadIsWanted(asset: NaniteAsset): boolean {
        if (this.m_pageByteBudget <= 0 || asset.streamingOrder === null) {
            return true;
        }
        const totalPages = asset.resource.totalPages;
        return asset.streamingOrder.some(
            page => page >= 0 && page < totalPages && !asset.resource.isPageLoaded(page)
        );
    }

    /**
     * CPU 镜像割（UE StreamingManager 的需求信号，低频运行）：按 GPU 割同构的
     * 谓词遍历资产层级，产出每资产 ①selectedPages（本帧被画簇的页 → LRU 回填）
     * ②wantedPages（未加载但遍历可达的页 → 流式优先序）。粗粒度近似：同资产
     * 多实例取最大缩放合并成一次割。
     */
    /**
     * CPU 镜像割 = UE 流式需求的发现（RequestPageRange：NaniteClusterCulling.usf:581，可见的叶节点
     * 在剔除遍历里顺手登记页请求）。UE 里它和剔除是同一趟遍历、同一份 NaniteView；本仓剔除在
     * GPU 上，流式调度在 CPU 上，所以按管线用【割内核本帧实际消费的实例表】（相机在原点、
     * RTE 模型矩阵、k / target / 实例缩放）重放同一套判定（NaniteCullingRules.mirrorClusterDecision）。
     * 不得从 mesh.matrixWorld / camera.matrixWorld 自己重算——那是 ECEF / 重基两套原点。
     */
    private mirrorCuts(instances: NaniteMesh[], _frame: NaniteFrameState): void {
        const backend = this.m_backend;
        const pipelines = backend?.pipelines;
        if (!backend || !pipelines) {
            return;
        }
        // UE CullingConfig.bUpdateStreaming（r.Shadow.NaniteUpdateStreaming 默认 1）：阴影 pass 的
        // 剔除遍历同样登记页请求——阴影视图割管线的实例表一并进镜像割
        const viewsOf = backend.shadowPipelines
            ? pipelines.concat(backend.shadowPipelines)
            : pipelines;
        const byResource = new Map<GpuCutPipeline["resource"], GpuCutPipeline[]>();
        for (const pipeline of viewsOf) {
            let group = byResource.get(pipeline.resource);
            if (!group) {
                group = [];
                byResource.set(pipeline.resource, group);
            }
            group.push(pipeline);
        }
        for (const [resource, group] of byResource) {
            const asset = instances.find(mesh => mesh.asset.resource === resource)?.asset;
            if (!asset) {
                continue;
            }
            const last = this.m_mirrorFrame.get(asset) ?? -1;
            if (this.m_frameIndex - last < NaniteSystem.MIRROR_INTERVAL) {
                continue;
            }
            const views: MirrorView[] = [];
            for (const pipeline of group) {
                const inputs = pipeline.cullInputs();
                if (!inputs || inputs.count === 0) {
                    continue;
                }
                const { viewForward, near } = inputs.view;
                for (let i = 0; i < inputs.count; i++) {
                    views.push({
                        viewForward,
                        nearPlane: near,
                        minScale: inputs.minScale(i),
                        maxScale: inputs.maxScale(i),
                        model: inputs.model(i),
                        kOverTarget: inputs.kOverTarget(i),
                        ortho: inputs.view.ortho > 0.5
                    });
                }
            }
            if (views.length === 0) {
                continue;
            }
            this.m_mirrorFrame.set(asset, this.m_frameIndex);
            this.runMirrorCut(asset, views);
        }
    }

    /**
     * 与 GPU 割同构的 CPU 遍历：簇可画 = 页已加载 ∧（够细 ∨ 无生成组 ∨
     * 组部分加载）；下探 = 不够细 ∧ 有生成组 ∧ 组有已加载子簇。"够细" = UE
     * SmallEnoughToDraw（与 GpuCutPipeline.screenError 同式）。未加载但
     * 可达 → wantedPages（流式按此优先）；可画 → selectedPages（LRU 回填）。
     */
    private runMirrorCut(asset: NaniteAsset, views: readonly MirrorView[]): void {
        const resource = asset.resource;
        const n = resource.clusterCount;
        const bitmap = resource.pageBitmap;
        const pageOf = (c: number): number => resource.clusterPageOf(c);
        const loaded = (c: number): boolean => {
            const page = pageOf(c);
            return (bitmap[page >>> 5] & (1 << (page & 31))) !== 0;
        };
        // 每组 resident/span（与 refreshAvailability 同口径）
        const groups = resource.groupCount;
        const resident = new Uint32Array(groups);
        const span = new Uint32Array(groups);
        for (let c = 0; c < n; c++) {
            const consumer = resource.clusterConsumerGroup(c);
            if (consumer >= 0) {
                span[consumer] += 1;
                if (loaded(c)) {
                    resident[consumer] += 1;
                }
            }
        }
        const selected = new Set<number>();
        const wanted = new Set<number>();
        const visited = new Set<number>();
        let pageLastUsed = this.m_pageLastUsed.get(asset);
        if (!pageLastUsed) {
            pageLastUsed = new Map();
            this.m_pageLastUsed.set(asset, pageLastUsed);
        }
        const stack: number[] = resource.rootClusters.slice();
        // UE 流式需求发现：GPU 割在组部分加载（unresolved）时画父簇停止——
        // 那是绘制状态；镜像割必须越过该前沿继续探测（否则没人申请未加载页，
        // 系统永久停在粗态）。因此：已加载簇按误差决定是否下探，未加载簇记入
        // wanted（需求）并刷新其 lastUsed（前沿即使用中，防页级 LRU 抖动）。
        // 与 GpuCutPipeline 的遍历内核逐门对齐（UE HierarchyTraversal 两级门：组级
        // ShouldVisitChildInternal → 簇级 SmallEnoughToDraw），判定在 NaniteCullingRules.mirrorClusterDecision。
        // 逐实例求值：UE 每个 FNaniteView 对全部实例做 ProcessCluster，各实例按自己的缩放判定；
        // 任一实例觉得不够细就要下探（各实例会画的页取并集）。此前合并成一次割
        // （k 乘最大缩放、球面近似 errPx = err·k/dist）——与 GPU 割不同构，页请求会偏。
        while (stack.length > 0) {
            const c = stack.pop() as number;
            if (visited.has(c)) {
                continue;
            }
            visited.add(c);
            const page = pageOf(c);
            const genGroup = resource.clusterGeneratingGroup(c);
            if (!loaded(c)) {
                wanted.add(page);
                pageLastUsed.set(page, this.m_frameIndex);
                continue;
            }
            const consumer = resource.clusterConsumerGroup(c);
            const decision = mirrorClusterDecision(
                resource.clusterLodError(c),
                resource.clusterLodBounds(c),
                consumer,
                consumer >= 0 ? resource.groupLodError(consumer) : 0,
                consumer >= 0 ? resource.groupLodBounds(consumer) : null,
                genGroup,
                genGroup >= 0 && resident[genGroup] >= span[genGroup],
                views
            );
            if (decision === "pruned") {
                // 消费组够细 → GPU 侧父簇在割里，本簇及其子树都不画：不选中、不下探
                continue;
            }
            if (decision === "drawn") {
                // 真正解析：本簇即绘制内容，不再下探
                selected.add(page);
                pageLastUsed.set(page, this.m_frameIndex);
                continue;
            }
            // 下探途经的已加载粗页【不刷新 lastUsed】——遍历路过 ≠ 使用。
            // 旧版无条件刷新导致粗页永远新鲜，页级 LRU 形同虚设（预算超限
            // 也 0 淘汰，长时观察实锤）。粗页仍是 selected（其它更近实例/更粗
            // 视角选它）时由 selected 分支统一刷新。
            const children = resource.groupChildren(genGroup);
            for (let i = 0; i < children.length; i++) {
                const child = children[i] as number;
                if (!visited.has(child)) {
                    stack.push(child);
                }
            }
        }
        // LRU 回填 + 流式优先序
        for (const page of selected) {
            pageLastUsed.set(page, this.m_frameIndex);
        }
        asset.streamingOrder = [...wanted].sort((a, b) => a - b);
        this.m_lastSelected.set(asset, selected);
    }

    private readonly m_lastSelected = new WeakMap<NaniteAsset, Set<number>>();

    /**
     * 单元测试用：按给定的实例视图跑一次镜像割，返回每个簇的判定（-1 = 未到达，
     * 0 = pruned，1 = drawn，2 = descend）与选中/请求的页。不写流式状态（streamingOrder /
     * lastUsed），只读页可用性。
     */
    runMirrorCutForTest(
        asset: NaniteAsset,
        views: readonly MirrorView[]
    ): { decisions: Int8Array; selected: number[]; wanted: number[] } {
        const resource = asset.resource;
        const n = resource.clusterCount;
        const bitmap = resource.pageBitmap;
        const pageOf = (c: number): number => resource.clusterPageOf(c);
        const loaded = (c: number): boolean => {
            const page = pageOf(c);
            return (bitmap[page >>> 5] & (1 << (page & 31))) !== 0;
        };
        const groups = resource.groupCount;
        const resident = new Uint32Array(groups);
        const span = new Uint32Array(groups);
        for (let c = 0; c < n; c++) {
            const consumer = resource.clusterConsumerGroup(c);
            if (consumer >= 0) {
                span[consumer] += 1;
                if (loaded(c)) {
                    resident[consumer] += 1;
                }
            }
        }
        const decisions = new Int8Array(n).fill(-1);
        const selected = new Set<number>();
        const wanted = new Set<number>();
        const visited = new Set<number>();
        const stack: number[] = resource.rootClusters.slice();
        while (stack.length > 0) {
            const c = stack.pop() as number;
            if (visited.has(c)) {
                continue;
            }
            visited.add(c);
            const page = pageOf(c);
            const genGroup = resource.clusterGeneratingGroup(c);
            if (!loaded(c)) {
                wanted.add(page);
                decisions[c] = 1;
                continue;
            }
            const consumer = resource.clusterConsumerGroup(c);
            const decision = mirrorClusterDecision(
                resource.clusterLodError(c),
                resource.clusterLodBounds(c),
                consumer,
                consumer >= 0 ? resource.groupLodError(consumer) : 0,
                consumer >= 0 ? resource.groupLodBounds(consumer) : null,
                genGroup,
                genGroup >= 0 && resident[genGroup] >= span[genGroup],
                views
            );
            decisions[c] = decision === "pruned" ? 0 : decision === "drawn" ? 1 : 2;
            if (decision === "pruned") {
                continue;
            }
            if (decision === "drawn") {
                selected.add(page);
                continue;
            }
            const children = resource.groupChildren(genGroup);
            for (let i = 0; i < children.length; i++) {
                const child = children[i] as number;
                if (!visited.has(child)) {
                    stack.push(child);
                }
            }
        }
        return {
            decisions,
            selected: [...selected].sort((a, b) => a - b),
            wanted: [...wanted].sort((a, b) => a - b)
        };
    }

    private viewportHeight(frame: NaniteFrameState): number {
        frame.renderer.getSize(this.m_scratchSize);
        return this.m_scratchSize.height;
    }

    /** Solid angle of the instance bounds as seen from the camera (RTE frame). */
    private importanceOf(mesh: NaniteMesh, frame: NaniteFrameState): number {
        const m = mesh.matrixWorld.elements;
        // Max basis-column length = the instance's largest scale factor.
        const sx = Math.hypot(m[0], m[1], m[2]);
        const sy = Math.hypot(m[4], m[5], m[6]);
        const sz = Math.hypot(m[8], m[9], m[10]);
        const maxScale = Math.max(sx, sy, sz);

        const meta = mesh.asset.meta;
        const cx = (meta.boundsMin[0] + meta.boundsMax[0]) * 0.5;
        const cy = (meta.boundsMin[1] + meta.boundsMax[1]) * 0.5;
        const cz = (meta.boundsMin[2] + meta.boundsMax[2]) * 0.5;
        // Local radius first (both points in the asset's local frame), then
        // transform the center; radius scales with the instance's max scale.
        this.m_boundsCorner.set(meta.boundsMax[0], meta.boundsMax[1], meta.boundsMax[2]);
        const localRadius = this.m_boundsCenter.set(cx, cy, cz).distanceTo(this.m_boundsCorner);
        this.m_boundsCenter.applyMatrix4(mesh.matrixWorld);
        const radius = localRadius * maxScale;
        const distance = this.m_boundsCenter.length();
        const d = Math.max(distance, radius, 1e-3);
        return (radius / d) * (radius / d);
    }

    private readonly m_boundsCenter = new Vector3();
    private readonly m_boundsCorner = new Vector3();

    dispose(): void {
        this.m_disposed = true;
        this.m_backend?.dispose();
        this.m_backend = null;
        this.m_backendActive = false;
        this.m_streamLoads = 0;
        this.m_pagesArrived = false;
    }
}

/** 每顶点字节数（position+normal 各 3 float，uv 2 float，WebGPU 4 字节/float）。 */
function byteStride(asset: NaniteAsset): number {
    return asset.resource.meta.hasUVs ? 32 : 24;
}

/** Decoded vertex bytes of one asset (the accounting's per-asset byte count). */
function liveBytesOf(asset: NaniteAsset): number {
    return asset.resource.arenaStats().usedVertices * byteStride(asset);
}
