/* Copyright (C) 2025 flywave.gl contributors */

import { buildDag } from './dag';
import { encodeResource } from './encode';
import type { EncodedResource } from './encode';
import { parseGlb } from './glb';
import type { GlbLoadResult } from './glb';
import type { MeshSection, NaniteBuildOptions } from './types';
import { dilateTexture, setPixelCodec } from './dilate';
import type { PixelCodec } from './dilate';

/**
 * 一站式构建入口：GLB（或现成网格段）→ DAG → 运行时资源（.json meta + .bin + 贴图）。
 *
 * 坐标系：GLB 输入按源资产上方向（options.upAxis，缺省 glTF 规范 Y-up）转成引擎
 * 坐标系（Z-up）；直接给网格段时段坐标须已是引擎坐标系。
 *
 * 贴图集 padding 会经 mipmap 渗色（远景颜色被 padding 淹没），构建期默认做
 * 颜色外扩（dilation）——需要宿主注入像素编解码器（Node=jpeg-js，浏览器=Canvas）：
 * `setPixelCodec({ decode, encode })`。未注入时跳过外扩（贴图原样）。
 */

export interface BuildResourceResult extends EncodedResource {
    /** GLB 解析结果（materials 全表），便于宿主接线材质 */
    gltf?: GlbLoadResult;
}

export { setPixelCodec };
export type { PixelCodec };

export async function buildNaniteResource(
    input: { glbBuffer: ArrayBuffer } | { sections: MeshSection[] },
    options: NaniteBuildOptions = {}
): Promise<BuildResourceResult> {
    const gltf = 'glbBuffer' in input ? parseGlb(input.glbBuffer, { upAxis: options.upAxis }) : undefined;
    const meshSections: MeshSection[] = gltf ? gltf.sections : input.sections;
    const materials = gltf ? gltf.materials : meshSections.map(s => s.material);
    const textures = gltf ? gltf.textures : [];
    // GLB 的多 section = 同一 mesh 的材质分段（UE FMeshBuildVertexView 是 mesh 级
    // 顶点池 + MaterialIndexes）—— 构建前合并为单段：顶点池拼接 + 索引全局重排 +
    // 每三角形材质 id = 段号（材质表按段，encode 合并）。
    const totalVerts = meshSections.reduce((sum, s) => sum + s.positions.length / 3, 0);
    const totalTris = meshSections.reduce((sum, s) => sum + s.indices.length / 3, 0);
    const hasUVs = meshSections.some(s => s.uvs !== null);
    // 风通道同 UV 模式合并：任一段有 → 合并段全有（缺块补零）。直连 buildDag 的
    // 宿主段不走此处，仍受 dag 约定（段间必须一致）约束。
    const hasWind = meshSections.some(s => s.wind != null);
    const positions = new Float32Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    const uvs = hasUVs ? new Float32Array(totalVerts * 2) : null;
    const wind = hasWind ? new Float32Array(totalVerts * 8) : null;
    const indices = new Uint32Array(totalTris * 3);
    const materialIds = new Uint16Array(totalTris);
    {
        let vertBase = 0;
        let triBase = 0;
        meshSections.forEach((s, si) => {
            positions.set(s.positions, vertBase * 3);
            normals.set(s.normals, vertBase * 3);
            if (hasUVs && s.uvs) uvs.set(s.uvs, vertBase * 2);
            if (wind && s.wind) wind.set(s.wind, vertBase * 8);
            for (let i = 0; i < s.indices.length; i++) indices[triBase * 3 + i] = s.indices[i] + vertBase;
            materialIds.fill(si, triBase, triBase + s.indices.length / 3);
            vertBase += s.positions.length / 3;
            triBase += s.indices.length / 3;
        });
    }
    const sections = [{ positions, normals, uvs, wind, indices, materialIds }];
    const dag = await buildDag({ sections }, { lerpUVs: options.lerpUVs ?? true });
    const encoded = encodeResource(dag, materials, textures, options);

    // ---- 贴图集外扩（有编解码器才做；无则贴图原样） ----
    // 外扩是可选优化（减少 mip 渗色）：解码器不支持的贴图变体（特殊 zlib 流、
    // 16-bit 等）保留原贴图，不中断整次构建。
    if (textures.length > 0) {
        for (let ti = 0; ti < textures.length; ti++) {
            const usingSections = meshSections
                .filter(s => s.material.baseColorTexture === ti)
                .map(s => ({
                    uvs: s.uvs as Float32Array,
                    indices: s.indices
                }))
                .filter(s => s.uvs);
            if (usingSections.length === 0) continue;
            try {
                dilateTexture(encoded.textures[ti], usingSections);
            } catch (error) {
                console.warn(`跳过贴图外扩 ${encoded.textures[ti].file}: ${String(error)}`);
            }
        }
    }

    return gltf ? { ...encoded, gltf } : encoded;
}
