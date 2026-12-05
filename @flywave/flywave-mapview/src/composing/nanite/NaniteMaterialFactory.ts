/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Builds engine materials for a Nanite resource from its manifest: base color
 * (sRGB, glTF UV convention), normal and metallic-roughness textures, plus the
 * masked-alpha coverage handling of {@link FlywaveStandardMaterial} so distant
 * foliage keeps its coverage instead of being clipped away.
 */

import { FlywaveStandardMaterial } from "@flywave/flywave-materials";
import {
    Color,
    DoubleSide,
    FrontSide,
    LinearMipmapLinearFilter,
    LinearSRGBColorSpace,
    MeshStandardNodeMaterial,
    RepeatWrapping,
    SRGBColorSpace,
    TextureLoader,
    type Material,
    type Texture
} from "three/webgpu";

import type { NaniteResourceMeta } from "./NaniteResource";

function siblingUrl(manifestUrl: string, file: string): string {
    return manifestUrl.replace(/[^/]*$/, "") + file;
}

function loadTexture(loader: TextureLoader, url: string, srgb: boolean): Texture {
    const texture = loader.load(url);
    texture.flipY = false;
    texture.wrapS = RepeatWrapping;
    texture.wrapT = RepeatWrapping;
    texture.minFilter = LinearMipmapLinearFilter;
    texture.generateMipmaps = true;
    // 注意：不要开 anisotropy——resolve 用 textureSampleLevel（显式 LOD，
    // 规范上不吃各向异性），但驱动仍按 anisotropy 展开 8-tap 采样：
    // 冠内全覆盖时帧时间 17ms→79ms 的实测回归即此（2026-12-04 撤除）。
    if (srgb) {
        texture.colorSpace = SRGBColorSpace;
    }
    return texture;
}

/** Creates one material per manifest entry; textures load asynchronously. */
export function createNaniteMaterials(
    manifestUrl: string,
    meta: NaniteResourceMeta,
    loader: TextureLoader = new TextureLoader()
): Material[] {
    return meta.materials.map(definition => {
        // glTF baseColor = baseColorFactor × baseColorTexture；因子是【线性】RGBA
        // （贴图才是 sRGB），省略即 [1,1,1,1]。此前整个因子被丢弃：无贴图材质
        // 全是默认白（卡车的近黑橡胶/饰条段画成白），带色调因子的贴图材质
        // （树皮 0.62/0.60/0.51）偏亮。
        const factor = definition.baseColorFactor ?? [1, 1, 1, 1];
        const options = {
            name: definition.name,
            color: new Color().setRGB(factor[0], factor[1], factor[2], LinearSRGBColorSpace),
            opacity: factor[3],
            metalness: definition.metallicFactor ?? 0,
            roughness: definition.roughnessFactor ?? 0.8,
            side: definition.doubleSided ? DoubleSide : FrontSide
        };
        const baseColor = definition.baseColorTexture;
        const baseColorTexture =
            baseColor !== undefined && meta.textures[baseColor]
                ? loadTexture(loader, siblingUrl(manifestUrl, meta.textures[baseColor].file), true)
                : undefined;
        const normalTexture = definition.normalTexture;
        const metallicRoughness = definition.metallicRoughnessTexture;

        if (definition.alphaMode === "MASK") {
            // alphaCoverage needs the base color texture it samples.
            const material = new FlywaveStandardMaterial({
                ...options,
                alphaTest: definition.alphaCutoff ?? 0.5,
                ...(baseColorTexture
                    ? { alphaCoverage: { texture: baseColorTexture, uvChannel: 0 } }
                    : {})
            });
            material.map = baseColorTexture ?? null;
            material.normalMap =
                normalTexture !== undefined && meta.textures[normalTexture]
                    ? loadTexture(loader, siblingUrl(manifestUrl, meta.textures[normalTexture].file), false)
                    : null;
            if (metallicRoughness !== undefined && meta.textures[metallicRoughness]) {
                const mr = loadTexture(
                    loader,
                    siblingUrl(manifestUrl, meta.textures[metallicRoughness].file),
                    false
                );
                material.metalnessMap = mr;
                material.roughnessMap = mr;
            }
            return material;
        }

        // 必须是节点材质：软光栅 resolve 直接在这些材质的克隆上挂
        // position/uv/normal/color 节点。three 的管线缓存键对经典材质只取
        // 材质类型 + 属性值、不取节点内容——7 个段网格会坍缩成一条管线
        // （第一条的节点图），其余材质段全被别人的节点图丢弃。
        const material = new MeshStandardNodeMaterial(options);
        if (baseColorTexture) {
            material.map = baseColorTexture;
        }
        if (definition.alphaMode === "BLEND") {
            material.transparent = true;
        }
        if (normalTexture !== undefined && meta.textures[normalTexture]) {
            material.normalMap = loadTexture(
                loader,
                siblingUrl(manifestUrl, meta.textures[normalTexture].file),
                false
            );
        }
        if (metallicRoughness !== undefined && meta.textures[metallicRoughness]) {
            const mr = loadTexture(
                loader,
                siblingUrl(manifestUrl, meta.textures[metallicRoughness].file),
                false
            );
            material.metalnessMap = mr;
            material.roughnessMap = mr;
        }
        return material;
    });
}
