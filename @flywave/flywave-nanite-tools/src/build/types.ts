/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Nanite 式虚拟几何资源构建——类型定义。
 *
 * 构建流程与参数对齐 UE5.8 NaniteBuilder（事实与出处见
 * `.agents/skills/flywave-nanite/SKILL.md`）。
 */

/**
 * 源资产的上方向：'y' = glTF 规范（Y-up，构建期转成引擎 Z-up）；
 * 'z' = 非规范资产已是 Z-up，不再旋转。
 */
export type SourceUpAxis = 'y' | 'z';

/** 构建参数；缺省值即 UE5.8 默认 */
export interface NaniteBuildOptions {
    /**
     * 资源名：贴图文件名前缀（`<name>.tex{i}.jpg`）。多个资源常放同一目录，
     * 裸 `tex{i}` 会互相覆盖——由构建入口按源文件名填入。
     */
    name?: string;
    /** 源 GLB 的上方向；缺省 'y'（glTF 规范）。资源坐标恒为引擎坐标系（Z-up） */
    upAxis?: SourceUpAxis;
    //（簇尺寸 128 / 组尺寸 [8,32] / 目标簇 126 / UV 权重 128 全部为 UE 硬编码常量，
    //  在 native/nanite_build.* 内，不作为选项暴露。）
    /** 简化时是否插值 UV（UE bLerpUVs；false 时 UV 权重为 0） */
    lerpUVs?: boolean;
}

export const DEFAULT_BUILD_OPTIONS: Required<NaniteBuildOptions> = {
    name: '',
    upAxis: 'y',
    lerpUVs: true
};

/** 材质信息（含贴图引用与 PBR 因子；贴图字节在资源级 textures 表） */
export interface MaterialInfo {
    /** glTF material 索引；-1 = 图元未指定材质 */
    index: number;
    name: string;
    doubleSided: boolean;
    /** baseColor 贴图在资源 textures 表的下标；无贴图 undefined */
    baseColorTexture?: number;
    /** baseColor 因子（线性 RGBA）；缺省 [1,1,1,1] */
    baseColorFactor?: [number, number, number, number];
    metallicFactor?: number;
    roughnessFactor?: number;
    normalTexture?: number;
    /** metallic-roughness 贴图（G=粗糙度，B=金属度；glTF 语义，线性空间） */
    metallicRoughnessTexture?: number;
    /** glTF alphaMode：缺省（OPAQUE）不写；MASK 走 alphaTest，BLEND 走透明 */
    alphaMode?: 'MASK' | 'BLEND';
    /** MASK 的 alphaCutoff（glTF 缺省 0.5） */
    alphaCutoff?: number;
    /**
     * 叶子材质标记（Blender 自定义属性 → glTF material.extras.foliage）：
     * 运行时启用 UE Two Sided Foliage 的次表面透光项（仅对 MASK/双面植被有意义）。
     */
    foliage?: boolean;
}

/** 资源级贴图（从 GLB images 抽出的原始字节） */
export interface NaniteTexture {
    mime: string;
    /** 建议文件名（CLI 落盘 / meta.textures 记录） */
    file: string;
    bytes: Uint8Array;
}

/**
 * 单材质网格段：builder 的输入单元（同一材质的全部图元合并，已烘节点变换）。
 * 坐标系 = 引擎坐标系（Z-up，Z 为高度）——宿主直接给段时须自行保证。
 */
export interface MeshSection {
    material: MaterialInfo;
    /** xyz 连续 */
    positions: Float32Array;
    /** xyz 连续，单位向量 */
    normals: Float32Array;
    /** uv 连续；无 UV 时为 null */
    uvs: Float32Array | null;
    /**
     * SpeedTree 风通道（每顶点 8 f32，布局同 dag.ts MeshSectionData.wind）；
     * 无风资产为 null。GLB 通道源（SpeedTreeImportFactory.cpp:2742-2776）：
     * TEXCOORD_2=枝风 XY（x=权重，y=打包方向）、TEXCOORD_4.y/TEXCOORD_5.xy=叶锚 xyz、
     * TEXCOORD_6.xy/TEXCOORD_7.x=叶风 XYZ。段间必须全有或全无（dag 按 hasWind 统一处理）。
     */
    wind?: Float32Array | null;
    /** 三角形索引表 */
    indices: Uint32Array;
}

/** 构建统计（CLI `stats` 与日志用） */
export interface BuildStats {
    /** 输入三角数 / 顶点数 */
    inputTriangles: number;
    inputVertices: number;
    /** 各层：{ mipLevel, clusters, triangles, groups, trimmedGroups } */
    levels: Array<{
        mipLevel: number;
        clusters: number;
        triangles: number;
        groups: number;
        trimmedGroups: number;
    }>;
    /** 资源总簇数 / 组数 / 层数 */
    clusters: number;
    groups: number;
    depth: number;
    /** 量化后二进制字节数 */
    binaryBytes: number;
    /** 各阶段耗时（毫秒） */
    timingsMs: Record<string, number>;
}
