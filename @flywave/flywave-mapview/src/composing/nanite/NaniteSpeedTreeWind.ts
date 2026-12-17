/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck — TSL-typed node graph (same convention as the rasterizer)

/**
 * UE SpeedTree 风的枝/叶层（SpeedTreeCommon.ush 逐行移植 + MaterialTemplate.ush:2863-3030
 * 的调度）。全局风层在 NaniteWorldPositionOffset.ts（compileWindSway）；本文件补齐：
 *
 *   UnpackNormalFromFloat（:126-134）—— 打包方向值来自烘焙风通道（GLB TEXCOORD_2.y/6.y/7.x，
 *     外部 C++ 构建工具 glb_reader.cpp 提取；原 TS 编排实现已归档），f32 原值存储零量化。
 *   TriangleWave/CubicSmooth/TrigApproximate（:140-165）—— vec4。
 *   Oscillate（:272-325）—— 复杂振荡（BRANCH_OSC_COMPLEX，BEST 档 true）；返回值带
 *     vOscillations.w（DirectionalBranchWindFrondStyle 的 whip 项要用，:530）。
 *   Turbulence（:331-340）、Twitch（:243-254）。
 *   RotationMatrix（:172-194）—— 轴角旋转；以三行 vec3 存（纯节点 dot 组合，不引入 TSL
 *     mat3 的元素序歧义）。
 *   SimpleBranchWind（:406-434）—— BEST 档枝层（bWhip=false, bRoll=false, bComplex=true）。
 *   DirectionalBranchWindFrondStyle（:491-537）—— PALM 档枝层（BranchAnchor 依附），
 *     BranchWind 调度一并移植，windType 旋到 palm 才生效。
 *   BranchWind（:542-558）—— 枝层调度：applies to all geometry（MaterialTemplate:3013-3018）。
 *   LeafRipple（:566-596）、LeafTumble（:600-687）、LeafWind（:793-810）—— 叶层：
 *     BEST = 仅 tumble、BEST_PLUS = ripple + tumble（UE 优化假设叶组 1/2 同参数，:797）。
 *
 * 与 UE 的差异（逐条平台适配，无算法改动）：
 *   1. 几何类型门控：UE 按 .srt 的 GeometryType 逐 draw call 分派；GLB 构建链没有该标注。
 *      数据驱动等价判定 = 顶点叶通道非零（叶几何烘焙锚点/生长向/叶缩放，枝几何为零通道，
 *      SpeedTreeImportFactory.cpp:2742-2776 导入表保证）→ 叶层以 leafScale > 0 门控；
 *      枝层照 UE 应用于全部几何。
 *   2. LeafWindTrigOffset = 世界系锚点 xy（MaterialTemplate:3002-3003）；本仓同式。
 *   3. 振荡时间：UE 按 .srt 频率曲线逐帧积分（SpeedTreeWind.cpp:237-240）；常频率下等价
 *      于 time × 频率，引擎侧用 time 节点 × 频率旋钮（UE 默认频率 = 0 → 层静止）。
 *   4. WindAnimation.x（Turbulence 的 fGlobalTime）：顶点工厂 cpp 不在稀疏检出内，按消费端
 *      语义（全局推进的时间）接渲染器 time uniform。
 *
 * STData 旋钮默认值全部来自 UE 构造器（SpeedTreeWind.cpp:71-107 SParams、:32-44
 * SBranchWindLevel、:49-65 SWindGroup）：曲线距离/依附/whip 默认 0（层静止；UE 的 .srt
 * 提供真实值，宿主旋钮是它的对应物）；turbulence 0.3 / twitch 0.75 / twitchFreqScale 0.3 /
 * twitchSharpness 20（频率 0 时按 :321-324 守卫归 0）。
 *
 * 求值上下文约束（与 compileWindSway 相同）：三处上下文共用（软件内核 Fn 栈内 / resolve 链 /
 * 批处理材质链）——全部纯表达式节点，无 .assign() / .toVar() 依赖。
 */

import {
    acos,
    clamp,
    cos,
    dot,
    float,
    fract,
    mix,
    normalize,
    pow,
    saturate,
    select,
    sin,
    vec3,
    vec4
} from "three/tsl";
import type { Node } from "three/tsl";

/** UE FSpeedTreeData 里本仓消费的分量（打包语义 = SpeedTreeCommon.ush 消费端） */
export interface ISpeedTreeWindData {
    /** xyz = 风向×强度，w = whip 强度（Oscillate bWhip 的幅度源，:314/:530） */
    windVector: Node;
    /** x = 全局振荡时间，y = 全局距离，z = 1/满摆高度，w = 高度指数 */
    windGlobal: Node;
    /** x = 枝振荡时间，y = 枝距离（米） */
    windBranch: Node;
    /** x = twitch，y = twitch 频率缩放 */
    windBranchTwitch: Node;
    /** x = whip */
    windBranchWhip: Node;
    /** xyz = 枝锚（DirectionalBranchWindFrondStyle 的依附点，:533） */
    windBranchAnchor: Node;
    /** x = 全局方向依附，y = 枝方向依附（米） */
    windBranchAdherences: Node;
    /** x = 枝湍流 */
    windTurbulences: Node;
    /** x = 全局推进时间（Turbulence 的 fGlobalTime，:337） */
    windAnimation: Node;
    /** x = 叶 ripple 时间，y = 叶 ripple 距离（米） */
    windLeafRipple: Node;
    /** x = tumble 时间，y = flip，z = twist，w = 方向依附（米） */
    windLeafTumble: Node;
    /** x = twitch throw，y = twitch sharpness，z = twitch 时间 */
    windLeafTwitch: Node;
}

/** SPEEDTREE_WIND_TYPE（MaterialTemplate.ush 的 SpeedTree 风档位子集） */
export const SPEEDTREE_WIND_TYPE = {
    NONE: 0,
    FASTEST: 1,
    FAST: 2,
    BEST: 3,
    BEST_PLUS: 4,
    PALM: 5
} as const;

/** UE UnpackNormalFromFloat（SpeedTreeCommon.ush:126-134）：frac 展开 → [−1,1]³（不归一化） */
export const unpackNormalFromFloat = (fValue: Node): Node => {
    const decoded = vec3(fract(fValue.div(16.0)), fract(fValue), fract(fValue.mul(0.0625)));
    return decoded.mul(2.0).sub(1.0);
};

/** UE TriangleWave（:152-155），vec4 */
const triangleWave4 = (v: Node): Node => abs(fract(v.add(0.5)).mul(2.0).sub(1.0));

/** UE CubicSmooth（:143-147），vec4 */
const cubicSmooth4 = (v: Node): Node => v.mul(v).mul(v.mul(2.0).negate().add(3.0));

/** UE TrigApproximate（:161-164），vec4 */
export const trigApproximate4 = (v: Node): Node => cubicSmooth4(triangleWave4(v)).sub(0.5).mul(2.0);

/** UE Twitch（:243-254）：fAmount · saturate(trig + 1)/2)^sharpness */
export const twitch = (vPos: Node, fAmount: Node, fSharpness: Node, fTime: Node): Node => {
    // c_fTwitchFudge = 0.87（:245）
    const oscillations = trigApproximate4(
        vec4(fTime.add(vPos.x).add(vPos.z), fTime.mul(0.87).add(vPos.y), 0.0, 0.0)
    );
    const t = oscillations.x.mul(oscillations.y).mul(oscillations.y);
    return fAmount.mul(pow(saturate(t.add(1.0).mul(0.5)), fSharpness));
};

/** UE Turbulence（:331-340） */
export const turbulence = (
    fTime: Node,
    fOffset: Node,
    fGlobalTime: Node,
    fTurbulence: Node
): Node => {
    // c_fTurbulenceFactor = 0.1（:334）
    const oscillations = trigApproximate4(
        vec4(
            fTime.mul(0.1).add(fOffset),
            fGlobalTime.mul(fTurbulence).mul(0.1).add(fOffset),
            0.0,
            0.0
        )
    );
    const prod = oscillations.x.mul(oscillations.y).mul(oscillations.x).mul(oscillations.y);
    return float(1.0).sub(prod.mul(fTurbulence));
};

export interface IOscillateResult {
    /** fOscillation（:323/:345） */
    value: Node;
    /** vOscillations.w（whip 项，DirectionalBranchWindFrondStyle :530 用） */
    whip: Node;
}

/** UE Oscillate（:272-325）。bComplex = BRANCH_OSC_COMPLEX；bRoll 在 UE 源已注释 */
export const oscillate = (
    st: ISpeedTreeWindData,
    fTime: Node,
    fOffset: Node,
    fWeight: Node,
    fWhip: Node,
    bWhip: boolean,
    bComplex: boolean,
    fTwitch: Node,
    fTwitchFreqScale: Node
): IOscillateResult => {
    if (bComplex) {
        const v = bWhip
            ? trigApproximate4(
                  vec4(
                      fTime.add(fOffset),
                      fTime.mul(fTwitchFreqScale).add(fOffset),
                      fTwitchFreqScale.mul(0.5).mul(fTime.add(fOffset)),
                      fTime.add(fOffset).add(float(1.0).sub(fWeight))
                  )
              )
            : trigApproximate4(
                  vec4(
                      fTime.add(fOffset),
                      fTime.mul(fTwitchFreqScale).add(fOffset),
                      fTwitchFreqScale.mul(0.5).mul(fTime.add(fOffset)),
                      0.0
                  )
              );
        const fFineDetail = v.x;
        let fBroadDetail = v.y.mul(v.z);
        // fTarget/fAmount + 双重 lerp（:298-302，源连写两次逐行保留）
        const fTarget = select(fBroadDetail.lessThan(0.0), float(-1.0), float(1.0));
        const fAmount = select(fBroadDetail.lessThan(0.0), fBroadDetail.abs(), fBroadDetail);
        fBroadDetail = mix(fBroadDetail, fTarget, fAmount);
        fBroadDetail = mix(fBroadDetail, fTarget, fAmount);
        let fOscillation = fBroadDetail
            .mul(fTwitch)
            .mul(st.windVector.w.oneMinus())
            .add(fFineDetail.mul(float(1.0).sub(fTwitch)));
        if (bWhip) {
            fOscillation = fOscillation.mul(float(1.0).add(v.w.mul(fWhip)));
        }
        return { value: fOscillation, whip: v.w };
    }
    const v = bWhip
        ? trigApproximate4(
              vec4(
                  fTime.add(fOffset),
                  fTime.mul(0.689).add(fOffset),
                  0.0,
                  fTime.add(fOffset).add(float(1.0).sub(fWeight))
              )
          )
        : trigApproximate4(vec4(fTime.add(fOffset), fTime.mul(0.689).add(fOffset), 0.0, 0.0));
    let fOscillation = v.x.add(v.y.mul(v.x));
    if (bWhip) {
        fOscillation = fOscillation.mul(float(1.0).add(v.w.mul(fWhip)));
    }
    return { value: fOscillation, whip: v.w };
};

/** 轴角旋转（UE RotationMatrix :172-194）：三行 vec3 表示，纯节点 dot 组合 */
export interface IRotationRows {
    r0: Node;
    r1: Node;
    r2: Node;
}

export const rotationMatrix = (vAxis: Node, fAngle: Node): IRotationRows => {
    const s = sin(fAngle);
    const c = cos(fAngle);
    const t = float(1.0).sub(c);
    const x = vAxis.x;
    const y = vAxis.y;
    const z = vAxis.z;
    return {
        r0: vec3(
            t.mul(x).mul(x).add(c),
            t.mul(x).mul(y).sub(s.mul(z)),
            t.mul(x).mul(z).add(s.mul(y))
        ),
        r1: vec3(
            t.mul(x).mul(y).add(s.mul(z)),
            t.mul(y).mul(y).add(c),
            t.mul(y).mul(z).sub(s.mul(x))
        ),
        r2: vec3(
            t.mul(x).mul(z).sub(s.mul(y)),
            t.mul(y).mul(z).add(s.mul(x)),
            t.mul(z).mul(z).add(c)
        )
    };
};

/** 行向量旋转作用 vec3 */
const rotVec = (m: IRotationRows, v: Node): Node => vec3(dot(m.r0, v), dot(m.r1, v), dot(m.r2, v));

/** 旋转复合（行主序 a·b） */
const rotMul = (a: IRotationRows, b: IRotationRows): IRotationRows => {
    const bCol0 = vec3(b.r0.x, b.r1.x, b.r2.x);
    const bCol1 = vec3(b.r0.y, b.r1.y, b.r2.y);
    const bCol2 = vec3(b.r0.z, b.r1.z, b.r2.z);
    return {
        r0: vec3(dot(a.r0, bCol0), dot(a.r0, bCol1), dot(a.r0, bCol2)),
        r1: vec3(dot(a.r1, bCol0), dot(a.r1, bCol1), dot(a.r1, bCol2)),
        r2: vec3(dot(a.r2, bCol0), dot(a.r2, bCol1), dot(a.r2, bCol2))
    };
};

/** UE SimpleBranchWind（:406-434），BEST 档（bWhip=false, bRoll=false, bComplex=true） */
export const simpleBranchWind = (
    st: ISpeedTreeWindData,
    vPos: Node,
    vInstancePos: Node,
    fWeight: Node,
    fOffset: Node,
    fTime: Node,
    fDistance: Node,
    fWhip: Node,
    fTwitch: Node,
    fTwitchScale: Node
): Node => {
    // vWindVector = Unpack(fOffset) · fWeight（:421-423，不归一化）
    const vWindVector = unpackNormalFromFloat(fOffset).mul(fWeight);
    // fTime += vInstancePos.x + vInstancePos.y（:426 实例去同步）
    const time = fTime.add(vInstancePos.x).add(vInstancePos.y);
    const fOsc = oscillate(st, time, fOffset, fWeight, fWhip, false, true, fTwitch, fTwitchScale);
    return vPos.add(vWindVector.mul(fOsc.value).mul(fDistance));
};

/** UE DirectionalBranchWindFrondStyle（:491-537），PALM 档枝层 */
export const directionalBranchWindFrondStyle = (
    st: ISpeedTreeWindData,
    vPos: Node,
    vInstancePos: Node,
    fWeight: Node,
    fOffset: Node,
    fTime: Node,
    fDistance: Node,
    fTurbulence: Node,
    fAdherence: Node,
    fTwitch: Node,
    fTwitchScale: Node,
    fWhip: Node
): Node => {
    const vWindVector = unpackNormalFromFloat(fOffset).mul(fWeight);
    const time = fTime.add(vInstancePos.x).add(vInstancePos.y);
    const fOsc = oscillate(st, time, fOffset, fWeight, fWhip, true, false, fTwitch, fTwitchScale);
    const out = vPos.add(vWindVector.mul(fOsc.value).mul(fDistance));
    // fAdherenceScale = Turbulence(...) + whip 项（:522-530）
    const adherenceScale = turbulence(time, fOffset, st.windAnimation.x, fTurbulence).add(
        fOsc.whip.mul(st.windVector.w).mul(fWhip)
    );
    // vWindAdherenceVector = WindBranchAnchor − vPos（:533-534）
    return out.add(
        st.windBranchAnchor.xyz.sub(out).mul(fAdherence).mul(adherenceScale).mul(fWeight)
    );
};

/** UE BranchWind（:542-558）：枝层调度（vWindData.xy = 权重, 打包方向） */
export const branchWind = (
    st: ISpeedTreeWindData,
    vPos: Node,
    vInstancePos: Node,
    vWindData: Node,
    windType: number
): Node => {
    if (windType === SPEEDTREE_WIND_TYPE.PALM) {
        return directionalBranchWindFrondStyle(
            st,
            vPos,
            vInstancePos,
            vWindData.x,
            vWindData.y,
            st.windBranch.x,
            st.windBranch.y,
            st.windTurbulences.x,
            st.windBranchAdherences.y,
            st.windBranchTwitch.x,
            st.windBranchTwitch.y,
            st.windBranchWhip.x
        );
    }
    return simpleBranchWind(
        st,
        vPos,
        vInstancePos,
        vWindData.x,
        vWindData.y,
        st.windBranch.x,
        st.windBranch.y,
        st.windBranchWhip.x,
        st.windBranchTwitch.x,
        st.windBranchTwitch.y
    );
};

/** UE LeafRipple（:566-596）。BEST_PLUS 路径固定 bDirectional=false（:801-803） */
export const leafRipple = (
    vPos: Node,
    vDirection: Node,
    fScale: Node,
    fPackedRippleDir: Node,
    fTime: Node,
    fAmount: Node,
    fTrigOffset: Node
): Node => {
    const fMoveAmount = fAmount.mul(
        trigApproximate4(vec4(fTime.add(fTrigOffset), 0.0, 0.0, 0.0)).x
    );
    const vRippleDir = unpackNormalFromFloat(fPackedRippleDir);
    return vPos.add(vRippleDir.mul(fMoveAmount).mul(fScale));
};

export interface ILeafTumbleResult {
    position: Node;
    /** 旋转后的方向（UE inout vDirection；WPO 只用位置，材质侧可选用） */
    direction: Node;
}

/** UE LeafTumble（:600-687）。BEST 档 LeafWind 固定 bTwitch=true, bRoll=false（:806-808） */
export const leafTumble = (
    st: ISpeedTreeWindData,
    vPos: Node,
    vDirection: Node,
    fScale: Node,
    vAnchor: Node,
    vGrowthDir: Node,
    fTrigOffset: Node,
    fTime: Node,
    fFlip: Node,
    fTwist: Node,
    fAdherence: Node,
    vTwitch: Node,
    windType: number
): ILeafTumbleResult => {
    // 振荡前置（:612-614）：vFracs = frac((vAnchor + fTrigOffset)·30.3)
    const vFracs = fract(vAnchor.add(fTrigOffset).mul(30.3));
    const fOffset = vFracs.x.add(vFracs.y).add(vFracs.z);
    const oscillations = trigApproximate4(
        vec4(
            fTime.add(fOffset),
            fTime.mul(0.75).sub(fOffset),
            fTime.mul(0.01).add(fOffset),
            fTime.mul(1.0).add(fOffset)
        )
    );
    // 移到叶原点（:616-618）
    const vOriginPos0 = vPos.sub(vAnchor);
    const fLength = vOriginPos0.length();
    // twist（:620-622）
    const fOsc0 = oscillations.x.add(oscillations.y.mul(oscillations.y));
    let matTumble = rotationMatrix(vGrowthDir, fScale.mul(fTwist).mul(fOsc0));
    if (Number(windType) >= SPEEDTREE_WIND_TYPE.BEST_PLUS) {
        // with wind（:624-651）：轴 = cross(growthDir, WindVector)，Z_UP 分支 vAxis.z += fDot
        const crossX = st.windVector.y.mul(vGrowthDir.z).sub(st.windVector.z.mul(vGrowthDir.y));
        const crossY = st.windVector.z.mul(vGrowthDir.x).sub(st.windVector.x.mul(vGrowthDir.z));
        const crossZ = st.windVector.x.mul(vGrowthDir.y).sub(st.windVector.y.mul(vGrowthDir.x));
        const fDot = clamp(dot(st.windVector.xyz, vGrowthDir), -1.0, 1.0);
        const vAxis = normalize(vec3(crossX, crossY, crossZ.add(fDot)));
        const fAngle = acos(fDot);
        // fOsc = vOsc.y − vOsc.x²（:644）
        const fOsc = oscillations.y.sub(oscillations.x.mul(oscillations.x));
        // bTwitch（:646-649）：Twitch(vAnchor, throw, sharpness, time + fOffset)
        const tw = twitch(vAnchor, vTwitch.x, vTwitch.y, vTwitch.z.add(fOffset));
        // fAdherenceScale = 1（Roll 注释掉，:641-643）
        const angle = fScale.mul(fAngle.mul(fAdherence).add(fOsc.mul(fFlip)).add(tw));
        matTumble = rotMul(matTumble, rotationMatrix(vAxis, angle));
    }
    return {
        // vOriginPos = normalize(mul(matTumble, vOriginPos)) · fLength；return + vAnchor（:656-660）
        position: normalize(rotVec(matTumble, vOriginPos0)).mul(fLength).add(vAnchor),
        direction: rotVec(matTumble, vDirection)
    };
};

/** UE LeafWind（:793-810）：叶层调度。返回 { position, direction } */
export const leafWind = (
    st: ISpeedTreeWindData,
    vPos: Node,
    vDirection: Node,
    fScale: Node,
    vAnchor: Node,
    fPackedGrowthDir: Node,
    fPackedRippleDir: Node,
    fRippleTrigOffset: Node,
    windType: number
): ILeafTumbleResult => {
    let position = vPos;
    let direction = vDirection;
    if (Number(windType) >= SPEEDTREE_WIND_TYPE.BEST_PLUS) {
        position = leafRipple(
            position,
            direction,
            fScale,
            fPackedRippleDir,
            st.windLeafRipple.x,
            st.windLeafRipple.y,
            fRippleTrigOffset
        );
    }
    if (Number(windType) >= SPEEDTREE_WIND_TYPE.BEST) {
        const vGrowthDir = unpackNormalFromFloat(fPackedGrowthDir);
        const r = leafTumble(
            st,
            position,
            direction,
            fScale,
            vAnchor,
            vGrowthDir,
            fPackedGrowthDir, // fTrigOffset = 打包生长向值本身（:806，UE 原式复用）
            st.windLeafTumble.x,
            st.windLeafTumble.y,
            st.windLeafTumble.z,
            st.windLeafTumble.w,
            st.windLeafTwitch.xyz,
            windType
        );
        position = r.position;
        direction = r.direction;
    }
    return { position, direction };
};
