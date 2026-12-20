/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other nanite files.)

import { dot, float, materialReference, mat3, select, unpackNormal, vec3 } from "three/tsl";
import {
    RGFormat,
    RED_GREEN_RGTC2_Format,
    RG11_EAC_Format,
    type MeshStandardNodeMaterial,
    type Node,
    type Texture
} from "three/webgpu";

/** 贴图槽位采样器：贴图 → 已带正确 UV 与 mip 级的采样节点（硬件：拉取式 UV + 隐式 LOD；resolve：透视校正 UV + 解析 level） */
export type SlotSampler = (texture: Texture) => Node;

/** 按属性名的槽位采样器（resolve 共享图）：属性名 + 贴图 → 采样节点 */
export type SlotSamplerByName = (propertyName: string, texture: Texture) => Node;

/**
 * 把标准材质的非颜色贴图槽位（金属度 / 粗糙度 / AO / 自发光）接到显式采样器上。
 * 公式逐条照抄 three r187 MaterialNode 的对应分支（MeshStandardNodeMaterial 优先
 * 取材质上的 roughnessNode / metalnessNode，NodeMaterial 优先取 aoNode / emissiveNode）。
 *
 * 【为什么必须接管】three 的 MaterialNode 对这些槽位用【几何 uv() 属性】采样，不消费
 * material.uvNode（r187 已无该机制）。nanite 两条路径的几何 uv 属性都是哑值：批处理
 * 几何的 vertex_index 是打包值（inst<<24|vtx，多实例下钳到末顶点）、resolve 是全屏
 * 三角形（恒 (0,0)）——不接管则金属度/粗糙度/AO/自发光全部退化成【单纹素常数】
 * （hornbeam 叶材质实测：硬件粗糙度恒取末顶点 texel、软件恒取 (0,0) texel = 0.624，
 * 而逐像素真值均值 ≈0.82 —— 软/硬同表面高光形态差异的根因）。
 */
export function wireStandardTextureSlots(
    material: MeshStandardNodeMaterial,
    sample: SlotSampler
): void {
    const metalnessMap = material.metalnessMap;
    if (metalnessMap?.isTexture === true) {
        material.metalnessNode = materialReference("metalness", "float").mul(
            sample(metalnessMap).b
        );
    }
    const roughnessMap = material.roughnessMap;
    if (roughnessMap?.isTexture === true) {
        material.roughnessNode = materialReference("roughness", "float").mul(
            sample(roughnessMap).g
        );
    }
    const aoMap = material.aoMap;
    if (aoMap?.isTexture === true) {
        material.aoNode = sample(aoMap)
            .r.sub(1.0)
            .mul(materialReference("aoMapIntensity", "float"))
            .add(1.0);
    }
    const emissiveMap = material.emissiveMap;
    if (emissiveMap?.isTexture === true) {
        material.emissiveNode = materialReference("emissive", "color")
            .mul(materialReference("emissiveIntensity", "float"))
            .mul(sample(emissiveMap));
    }
}

/**
 * 按属性名接槽位：采样器拿到的是【材质属性名 + 贴图】而不是贴图本体。
 *
 * resolve 共享图（2026-12-18）用这个形态：类原型图只建一份，槽位采样走
 * `materialReference(属性名, "texture")`——按渲染对象读各自材质的贴图。这样
 * 同类材质的槽位节点是同一实例 → 材质缓存键相等 → three 只编一份 WGSL
 * （节点实例 id 参与材质缓存键，逐材质新建的图永远各编一遍）。
 */
export function wireStandardTextureSlotsByName(
    material: MeshStandardNodeMaterial,
    sample: SlotSamplerByName
): void {
    const metalnessMap = material.metalnessMap;
    if (metalnessMap?.isTexture === true) {
        material.metalnessNode = materialReference("metalness", "float").mul(
            sample("metalnessMap", metalnessMap).b
        );
    }
    const roughnessMap = material.roughnessMap;
    if (roughnessMap?.isTexture === true) {
        material.roughnessNode = materialReference("roughness", "float").mul(
            sample("roughnessMap", roughnessMap).g
        );
    }
    const aoMap = material.aoMap;
    if (aoMap?.isTexture === true) {
        material.aoNode = sample("aoMap", aoMap)
            .r.sub(1.0)
            .mul(materialReference("aoMapIntensity", "float"))
            .add(1.0);
    }
    const emissiveMap = material.emissiveMap;
    if (emissiveMap?.isTexture === true) {
        material.emissiveNode = materialReference("emissive", "color")
            .mul(materialReference("emissiveIntensity", "float"))
            .mul(sample("emissiveMap", emissiveMap));
    }
}

/** three NormalMapNode 的 RG 打包判定（MaterialNode.NORMAL 分支逐字同款） */
function isNormalRGPacking(format: number): boolean {
    return format === RGFormat || format === RED_GREEN_RGTC2_Format || format === RG11_EAC_Format;
}

/**
 * 切空间法线贴图：three TangentUtils「无预计算切线」切线架 + NormalMapNode 的等价式。
 *
 * three 自己的切线架靠 dFdx/dFdy(uv()) 属性求导，nanite 两条路径都用不了（哑 uv 属性）
 * ——导数由调用方提供：硬件批处理材质用 positionView / 拉取式 uv 的 dFdx/dFdy（真实
 * 光栅化，导数有效），resolve 用重心系数的解析前向差分（全屏三角形上硬件导数是垃圾）。
 * q0/q1 = 视空间位置沿屏幕 +x/+y 的导数，st0/st1 = UV 导数（UV 单位）。
 * flip = 背面翻转（three 对 tangentView / bitangentView 同样套 negateOnBackSide）。
 */
export function tangentSpaceNormalMap(input: {
    /** 几何法线（视空间，已做背面翻转） */
    normal: Node;
    /** d(positionView)/dx */
    q0: Node;
    /** d(positionView)/dy */
    q1: Node;
    /** d(uv)/dx（UV 单位） */
    st0: Node;
    /** d(uv)/dy（UV 单位） */
    st1: Node;
    /** 法线贴图采样（已带 UV 与 mip 级） */
    sample: Node;
    /** 贴图格式（RG 打包判定） */
    format: number;
    /** material.normalScale */
    scale: Node;
    /** 背面翻转 */
    flip: (node: Node) => Node;
}): Node {
    const n = input.normal.toVar();
    const q1perp = input.q1.cross(n);
    const q0perp = n.cross(input.q0);
    const t = q1perp.mul(input.st0.x).add(q0perp.mul(input.st1.x)).toVar();
    const b = q1perp.mul(input.st0.y).add(q0perp.mul(input.st1.y)).toVar();
    const det = t.dot(t).max(b.dot(b));
    // TSL select 是 (cond, ifTrue, ifFalse)——JS 序
    const scale = select(det.equal(0.0), float(0.0), det.inverseSqrt()).toVar();
    const tangent = input.flip(t.mul(scale)).toVar();
    const bitangent = input.flip(b.mul(scale)).toVar();
    let normalMap = input.sample.mul(2.0).sub(1.0);
    if (isNormalRGPacking(input.format)) {
        normalMap = unpackNormal(normalMap.xy);
    }
    normalMap = vec3(normalMap.xy.mul(input.scale), normalMap.z);
    return mat3(tangent, bitangent, n).mul(normalMap).normalize();
}
