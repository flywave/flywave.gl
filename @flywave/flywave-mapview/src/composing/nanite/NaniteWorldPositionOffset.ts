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

import { abs, float, fract, length, max, normalize, pow, select, step, vec2, vec3 } from "three/tsl";
import type { Node } from "three/tsl";

/** WPO 钩子的顶点输入（UE FMaterialVertexParameters 里本仓提供的子集） */
export interface NaniteWpoVertex {
    /** 顶点局部位置（资产空间） */
    positionLocal: Node;
    /** 位移前的世界位置（RTE）：LocalToTranslatedWorld × positionLocal */
    positionWorld: Node;
    /** 实例平移（RTE 世界；= LocalToTranslatedWorld × (0,0,0,1)，风动的 TreePosOffset 用它） */
    instanceTranslation: Node;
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

/**
 * windSway 预设的资产级参数（UE SpeedTree 风的 GlobalWind 层，SpeedTreeCommon.ush:344-412；
 * GlobalWind 是 SpeedTree 分层里唯一不需要顶点权重通道的一层——"global wind can apply to
 * the whole tree, even billboards"，MaterialTemplate.ush:3026-3031——所以普通 GLB 构建的
 * nanite 资产也适用）。省略字段取默认值。
 */
export interface NaniteWindSwayParams {
    /** UE WindGlobal.y：摆幅（米，未缩放资产空间）。默认 0.35 */
    swayMagnitude?: number;
    /** 达到 ~75% 满摆的高度（米，>0；UE WindGlobal.z = 1/此值）。默认 12 */
    fullSwayHeight?: number;
    /** UE WindGlobal.w：高度指数（fAdjust 的幂）。默认 1.3 */
    shapeExponent?: number;
    /** UE WindBranchAdherences.x（原始标量，生效值 = 标量 × 满摆高度）。默认 0.01 */
    adherence?: number;

    /** 实例缩放上限（maxExtent 按它保守放大；实例缩放 ≤ 上限才正确）。默认 1 */
    scaleCap?: number;
}

/**
 * 全局风 uniform（引擎级，全部参与资产共用；UE 的对应物 = WindDirectionalSource +
 * SpeedTree uniform buffer 的 WindVector/WindGlobal/WindBranchAdherences）。
 */
export interface NaniteWindUniforms {
    /** 归一化风向 × 风强（vec2，世界 XY，米）——UE WindVector.xy */
    dirStrength: Node;
    /** UE WindGlobal.x：相位（随时间推进） */
    phase: Node;
    /** UE WindGlobal.y（米） */
    sway: Node;
    /** UE WindGlobal.z = 1/满摆高度 */
    heightFactor: Node;
    /** UE WindGlobal.w */
    shapeExponent: Node;
    /** UE WindBranchAdherences.x（原始标量） */
    adherence: Node;
}

/** UE TrigApproximate（SpeedTreeCommon.ush:152-165）：TriangleWave → CubicSmooth → (x−0.5)·2，标量版 */
const trigApproximateScalar = (x: Node): Node => {
    const wave = abs(fract(x.add(0.5)).mul(2.0).sub(1.0)); // TriangleWave
    const smooth = wave.mul(wave).mul(wave.mul(2.0).negate().add(3.0)); // CubicSmooth
    return smooth.sub(0.5).mul(2.0);
};

/**
 * windSway 预设编译器：把 UE SpeedTree 的 GlobalWind 层（SpeedTreeCommon.ush:344-412，
 * 逐行移植）编译成 {@link NaniteWpoDefinition}。相位/风向/风强走全局 uniform——运行时
 * 调风不重建；maxExtent（米）由参数与资产包围盒解析得出（对应 UE 材质编译器算
 * MaxWPOExtent），覆盖全部顶点/实例/时间的最坏情况。
 *
 * UE 侧的差异（都来自 GetSpeedTreeVertexOffsetInner，MaterialTemplate.ush:2863-3030）：
 *   - vPos 用世界系去平移坐标（= UE 的 OriginalPosition 旋转去缩放变体；实例缩放通过
 *     scaleCap 进 maxExtent，不进 shader）
 *   - vInstancePos = TreePos/1024（:3026 "big numbers don't play nice with trig functions"）
 *   - bPreserveShape = true（:3030）：位移后顶点拉回原半径（绕基弯曲而非整体平移）
 */
export function compileWindSway(
    uniforms: NaniteWindUniforms,
    params: NaniteWindSwayParams = {},
    bounds: { min: readonly number[]; max: readonly number[] }
): { definition: NaniteWpoDefinition } {
    const sway = params.swayMagnitude ?? 0.35;
    const fullSwayHeight = params.fullSwayHeight ?? 12;
    const w = params.shapeExponent ?? 1.3;
    const adherence = params.adherence ?? 0.01;
    const scaleCap = params.scaleCap ?? 1;
    const strengthCap = 1; // 全局风强 uniform 的钳制上限（renderer.setWind 侧保证 |dirStrength| ≤ 1）
    if (!(fullSwayHeight > 0)) {
        throw new Error(`windSway: fullSwayHeight 必须大于 0（UE WindGlobal.z = 1/该值）`);
    }
    // UE WindGlobal.z = 1/满摆高度（fAdjust = max(vPos.z − 0.25h, 0)/h)^w ∈ [0, ~1] 有界；
    // 首次移植曾把 WindGlobal.z 误作"米"直接乘，fAdjust 爆到 545、maxExtent 334 米——
    // 全部簇的剔除盒被撑穿视锥面 → 全量路由硬件（实机抓到后修正）
    const heightFactor = float(1.0 / fullSwayHeight);

    const definition: NaniteWpoDefinition = {
        offset: ({ positionWorld, instanceTranslation }) => {
            // UE：OriginalPosition = 旋转去缩放的局部位置（MaterialTemplate.ush:2932-2934）；
            // 本仓变体 = 世界系去平移（实例缩放经 scaleCap 进 maxExtent）
            // ⚠ 位移图在三处上下文求值：软件内核（Fn 栈内）、resolve 链、批处理材质链（无
            // Fn 栈）——后两处 .assign() 非法（"No stack defined for assign operation"），
            // 只允许 .toVar(初值) 与纯表达式（实机抓到）。以下全部遵守该约束。
            const original = positionWorld.sub(instanceTranslation).toVar();
            // fAdjust（:355-358，SPEEDTREE_Z_UP 分支）：高度贡献，0 → 满摆
            const fAdjust = pow(
                max(original.z.sub(float(0.25).mul(fullSwayHeight)), 0.0).div(fullSwayHeight),
                float(w)
            ).toVar();
            // 主振荡（:363-366）：vOsc = TrigApproximate(float4(vInstancePos.x + WindGlobal.x,
            //                                     vInstancePos.y + WindGlobal.x·0.8, 0, 0))
            // vInstancePos = TreePosOffset（MaterialTemplate.ush:3026 WSDivideByPow2(TreePos, 1024)——
            // 源注释："big numbers don't play nice with the trig functions"。UE 世界坐标是公里级所以
            // 要除；本仓 RTE 坐标是米~百米级，不除（同一公式、同一常数的适用区间修正——
            // 500 棵树挤在百米内，÷1024 后树间相位差 ≈0.05rad，全场同相 = 实机可见的"整体移动"）
            const vOscX = trigApproximateScalar(
                instanceTranslation.x.add(uniforms.phase)
            ).toVar();
            const vOscY = trigApproximateScalar(
                instanceTranslation.y.add(uniforms.phase.mul(0.8))
            ).toVar();
            // fOsc = vOsc.x + vOsc.y²（:367）；fMove = WindGlobal.y·fOsc + adherence/z（:368-371）
            const fOsc = vOscX.add(vOscY.mul(vOscY)).toVar();
            // fMinMove = adherence / WindGlobal.z = adherence·h（随树高缩放的方向依附底量）
            const fMove = uniforms.sway
                .mul(fOsc)
                .add(uniforms.adherence.div(uniforms.heightFactor))
                .mul(fAdjust)
                .toVar();
            // vPos.xy += WindVector.xy · fMove（:377，Z_UP）
            const displaced = original.add(
                vec3(uniforms.dirStrength.x.mul(fMove), uniforms.dirStrength.y.mul(fMove), 0.0)
            ).toVar();
            // bPreserveShape（:409-411）：拉回原半径；风强为零时位移严格为 0（保留 shape 的
            // normalize·length 在 f32 下有 ±1e-6 自恢复抖动，会让 tie 边界像素闪烁——关风 =
            // 逐位一致，A/B 对账依赖它）
            const hasWind = step(length(uniforms.dirStrength), 0.0).oneMinus();
            return select(
                hasWind.greaterThan(0.5),
                normalize(displaced).mul(length(original)).sub(original),
                vec3(0.0)
            );
        },
        maxExtent: windSwayMaxExtent(params, bounds)
    };
    return { definition };
}

/**
 * {@link compileWindSway} 的 maxExtent 解析上界（米；对应 UE 材质编译器的 MaxWPOExtent）。
 * 逐项放大（保守）：|dir|=1、vOsc ∈ [−1,1] ⟹ fOsc ∈ [−1,2]、vPos.z 取包围盒顶、
 * 实例缩放取 scaleCap；preserve-shape 的 z 向变化按"顶点在水平半径 R 的球面上被 xy 推 δ
 * 后拉回半径"的最坏情况给 R − √(R² − δ²)。
 * 返回值同时是 TS 数值孪生的消费入口（对账用例随机抽样验证 |offset| ≤ maxExtent）。
 */
export function windSwayMaxExtent(
    params: NaniteWindSwayParams = {},
    bounds: { min: readonly number[]; max: readonly number[] },
    strengthCap = 1
): [number, number, number] {
    const sway = params.swayMagnitude ?? 0.35;
    const fullSwayHeight = params.fullSwayHeight ?? 12;
    const w = params.shapeExponent ?? 1.3;
    const adherence = params.adherence ?? 0.01;
    const scaleCap = params.scaleCap ?? 1;
    if (!(fullSwayHeight > 0)) {
        throw new Error(`windSway: fullSwayHeight 必须大于 0`);
    }
    // vPos = 世界系去平移坐标：z 顶 = bounds.max[2]·scaleCap（0.25·h 在世界米系，不随缩放）
    const heightWorld = bounds.max[2] * scaleCap;
    const horizontal =
        Math.max(Math.abs(bounds.max[0]), Math.abs(bounds.min[0]), Math.abs(bounds.max[1]), Math.abs(bounds.min[1])) *
        scaleCap;
    // fAdjust 单调随 vPos.z 增：顶点在包围盒顶时最大
    const fAdjustMax = Math.pow(Math.max(heightWorld - 0.25 * fullSwayHeight, 0) / fullSwayHeight, w);
    // fOsc = vOsc.x + vOsc.y² ∈ [−1, 2]（两支 TrigApproximate 各 ∈ [−1,1]）
    const fMoveMax = (2 * sway + adherence * fullSwayHeight) * strengthCap * scaleCap;
    // preserve-shape（位移后拉回原半径 R）：offset = R·u′ − v，u′ = normalize(v + Δ)。
    // 对 v̂·Δ = t ∈ [−Δ, Δ] 的精确最大：offset² = 2R(R − √(R² − Δ²))（t = −Δ²/R 时取到；
    // Δ 径向时 = 0，Δ ⊥ R 时 ≈ Δ）。Δ > 0.9R（风把小树整体翻出半径）为病态区域，
    // 上界按 Δ = 0.9R 钳制。
    const radius = Math.hypot(horizontal, heightWorld);
    const delta = Math.min(fMoveMax * fAdjustMax, radius * 0.9);
    const total = Math.sqrt(2 * radius * (radius - Math.sqrt(radius * radius - delta * delta)));
    return [total, total, total];
}
