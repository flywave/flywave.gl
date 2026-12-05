/* Copyright (C) 2025 flywave.gl contributors */

/**
 * 页内单元测试的共享类型（unit-tests.ts 与各专项用例文件共用）。
 */

import type { Camera, Texture } from "three/webgpu";
import type {
    GpuCutPipeline,
    NaniteDepthBuffer,
    NaniteSharedCutResources,
    NaniteSoftwareRaster
} from "@flywave/flywave.gl";

/**
 * 阴影视图（UE RenderShadowDepthAtlasNanite）的用例输入。帧内各阴影视图依次复用同一批阴影视图割
 * 管线与同一张深度缓冲，帧末的回读对应最后一个视图（lastView = 最后一个级联）。
 */
export interface NaniteTestShadowContext {
    /** 阴影视图割管线（每个资产每 m_maxInstances 个投射实例一条） */
    pipelines: readonly GpuCutPipeline[];
    /** 阴影视图的只写深度光栅器（软件/混合模式；与 pipelines 按需配对，见 raster.pipeline） */
    rasters: readonly NaniteSoftwareRaster[];
    /** 阴影图集深度缓冲（UE DepthOnly 光栅上下文） */
    depth: NaniteDepthBuffer | null;
    /** 最近一个阴影视图：阴影相机、阴影图尺寸、阴影图渲染目标 */
    lastView: {
        camera: Camera;
        width: number;
        height: number;
        renderTarget: { depthTexture?: Texture | null };
    } | null;
    /** 主视图的目标屏幕误差与阴影视图 LOD bias（r.Shadow.NaniteLODBias） */
    errorTargetPx: number;
    lodBias: number;
    /** 阴影视图的共享割资源（各槽 = 各级联的 PrevAtlasHZB 金字塔；帧末激活的是最后一个级联的槽） */
    shared: NaniteSharedCutResources;
    /** 渲染过阴影视图的累计帧数（引擎可能隔帧更新阴影：等"阴影帧"而不是 rAF 帧） */
    shadowFrames: () => number;
}

/** 用例上下文：割管线与一个能回读 GPU 缓冲的渲染器 */
export interface NaniteTestContext {
    pipelines: readonly GpuCutPipeline[];
    /** 软件/混合模式下的光栅器（与 pipelines 一一对应）；硬件模式为空 */
    rasters: readonly NaniteSoftwareRaster[];
    renderer: unknown;
    /** 阴影视图输入；null = 页面没有开阴影或没有投射实例（阴影用例计为跳过） */
    shadow: NaniteTestShadowContext | null;
    /** 页面的主渲染相机（引擎态；用例改动后必须原样恢复） */
    camera: Camera;
}

/** 用例不适用的返回值（如硬件模式下没有软件光栅器）：计为跳过，不算失败 */
export const SKIPPED = Symbol("skipped");

export type NaniteTestCase = {
    name: string;
    /** 返回 null = 通过；返回字符串 = 失败详情；返回 SKIPPED = 本页模式下不适用 */
    run: (ctx: NaniteTestContext) => Promise<string | null | typeof SKIPPED>;
};
