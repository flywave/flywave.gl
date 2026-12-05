/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck — TSL-typed node graph (same convention as the rasterizer)

/**
 * Nanite 的世界位置偏移（WPO）—— UE 材质的 World Position Offset 在 Nanite 管线里的对应物。
 *
 * UE 结构（全部移植）：
 *   材质    MaterialShader.EvaluateWorldPositionOffset()（NaniteRasterizationCommon.ush:430-440）：
 *           GetMaterialWorldPositionOffset(VertexParameters)，返回【平移后世界空间】的位移。
 *   图元    PRIMITIVE_SCENE_DATA_FLAG_EVALUATE_WORLD_POSITION_OFFSET（是否求值）、
 *           _WPO_DISABLE_DISTANCE + InstanceWPODisableDistanceSquared（按到剔除视图原点的距离关闭）、
 *           MaxWPOExtent（世界空间逐轴位移上界）。
 *   实例剔除 bEnableWPO = bEvaluateWPO && bIsVisible；带距离关闭时 bEnableWPO = 实例包围盒中心的
 *           距离² < InstanceWPODisableDistanceSquared（NaniteCullingCommon.ush:486-505）；根候选节点
 *           带 NANITE_CULLING_FLAG_ENABLE_WPO（NaniteInstanceCulling.usf:429-432），子节点继承。
 *   节点剔除 Bounds.BoxExtent += LocalWPOExtent（= |MaxWPOExtent × InvNonUniformScale|），只在启用
 *           时外扩（NaniteClusterCulling.usf:168-169、:459-469）。
 *   光栅    bEvaluateWPO = (VisibleCluster.Flags & NANITE_CULLING_FLAG_ENABLE_WPO) != 0（:446-450）；
 *           TranslatedWorld = LocalToTranslatedWorld × pos；if (bEvaluateWPO) TranslatedWorld += WPO；
 *           clip = TranslatedWorldToClip × TranslatedWorld（NaniteRasterizer.usf:795-820，硬件路径
 *           :2623-2645 同式）。
 *
 * 本仓映射：材质图 = 资产级 TSL 钩子（{@link NaniteWpoDefinition}，整个资产的材质共用一张图），
 * 由 NaniteRenderer.setWorldPositionOffset 挂到资产上；图元级开关 / 禁用距离在 NaniteMesh 上
 * （worldPositionOffset / worldPositionOffsetDisableDistance）。同一张节点图在三处求值：软件光栅的
 * compute 内核（逐顶点）、硬件段 / 阴影段的顶点阶段、resolve 的片元阶段——所以钩子必须是输入的
 * 纯函数，且只能用 compute 里合法的节点（uniform / storage / 显式 level 的纹理采样；没有导数）。
 */

import type { Node } from "three/tsl";

/** WPO 钩子的顶点输入（UE FMaterialVertexParameters 里本仓提供的子集） */
export interface NaniteWpoVertex {
    /** 顶点局部位置（资产空间） */
    positionLocal: Node;
    /** 位移前的世界位置（RTE）：LocalToTranslatedWorld × positionLocal */
    positionWorld: Node;
    /** 实例在割管线实例表里的下标 */
    instanceIndex: Node;
    /** 时间（秒） */
    time: Node;
}

/** UE GetMaterialWorldPositionOffset：返回平移后世界空间的位移（vec3） */
export type NaniteWpoEvaluator = (vertex: NaniteWpoVertex) => Node;

/**
 * UE PrimitiveData 的 WPO 部分：材质图 + 位移上界。
 * maxExtent 必须是钩子输出在【单位缩放实例】上的逐轴上界——剔除的包围盒外扩完全依赖它，低估会
 * 让移出原包围盒的几何被视锥 / 遮挡剔除（UE 同样靠材质编译期的 MaxWPOExtent）。
 */
export interface NaniteWpoDefinition {
    offset: NaniteWpoEvaluator;
    /** UE PrimitiveData.MaxWPOExtent：世界空间逐轴位移上界（米，单位缩放） */
    maxExtent: readonly [number, number, number];
}

/** 渲染器提供给光栅器 / 批处理材质的 WPO 绑定 */
export interface NaniteWpoBinding {
    definition: NaniteWpoDefinition;
    /** 渲染器的时间 uniform（秒）——全部资产、全部路径共用同一个节点 */
    time: Node;
}

/**
 * 一个实例在割内核里的 WPO 输入（实例表字段 INSTANCE_WPO_*）。剔除内核按 UE 原式重算开关：
 * wpoOn = (limitDistanceSq ≥ 0) && (distanceSq < limitDistanceSq)。
 */
export interface NaniteInstanceWpo {
    /** 局部空间逐轴外扩量 = |MaxWPOExtent| / 各轴缩放（UE GetLocalMaxWPOExtent） */
    extent: readonly [number, number, number];
    /** 实例包围盒中心到剔除视图原点（RTE 原点）的距离² */
    distanceSq: number;
    /** −1 = 图元不求值 WPO；+∞ = 不按距离关闭；否则 = 禁用距离² */
    limitDistanceSq: number;
}
