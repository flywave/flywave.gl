/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Builds engine materials for a Nanite resource from its manifest: base color
 * (sRGB, glTF UV convention), normal and metallic-roughness textures. Masked
 * (MASK) base color textures get the UE-style cutout preprocessing
 * ({@link AlphaCutoutMipOptions}): RGB dilation into transparent texels plus a
 * coverage-preserving mip chain, so fixed-cutoff alpha tests keep foliage
 * coverage at distance without black fringes.
 */

import { type AlphaCutoutMipOptions, FlywaveStandardMaterial } from "@flywave/flywave-materials";
import {
    type Material,
    type Texture,
    Color,
    DoubleSide,
    FrontSide,
    LinearMipmapLinearFilter,
    LinearSRGBColorSpace,
    MeshStandardNodeMaterial,
    RepeatWrapping,
    SRGBColorSpace
} from "three/webgpu";

import type { NaniteResourceMeta } from "./NaniteResource";

/**
 * `TextureLoader` 的最小面：容器贴图加载器保持同步 `load()` 契约，先返回空
 * Texture，字节解码完成后再挂 image。
 */
export interface TextureLoaderLike {
    load(url: string): Texture;
    /**
     * Optional masked-cutout variant of {@link load}: returns a Texture whose
     * image/mipmaps are preprocessed with {@link AlphaCutoutMipOptions} once
     * the async image decode completes (still synchronous create contract).
     */
    loadAlphaCutout?(url: string, options?: AlphaCutoutMipOptions): Texture;
}

function configureTexture(texture: Texture, srgb: boolean, gpuMipmaps: boolean): Texture {
    texture.flipY = false;
    texture.wrapS = RepeatWrapping;
    texture.wrapT = RepeatWrapping;
    texture.minFilter = LinearMipmapLinearFilter;
    texture.generateMipmaps = gpuMipmaps;
    // 注意：不要开 anisotropy——resolve 用 textureSampleLevel（显式 LOD，
    // 规范上不吃各向异性），但驱动仍按 anisotropy 展开 8-tap 采样：
    // 冠内全覆盖时帧时间 17ms→79ms 的实测回归即此（2026-12-04 撤除）。
    if (srgb) {
        texture.colorSpace = SRGBColorSpace;
    }
    return texture;
}

function loadTexture(loader: TextureLoaderLike, url: string, srgb: boolean): Texture {
    return configureTexture(loader.load(url), srgb, true);
}

function loadAlphaCutoutTexture(
    loader: TextureLoaderLike,
    url: string,
    alphaCutoff: number
): Texture {
    if (loader.loadAlphaCutout) {
        return configureTexture(
            loader.loadAlphaCutout(url, { srgb: true, dilateMinAlpha: alphaCutoff }),
            true,
            false
        );
    }
    return loadTexture(loader, url, true);
}

/**
 * Creates one material per manifest entry; textures load asynchronously.
 *
 * `textureUrl` 返回容器贴图伪 URL（由容器的 `textureLoader` 按 Range 懒加载）。
 * 单文件容器是唯一支持的格式，因此不再有兄弟文件回退。
 */
export function createNaniteMaterials(
    meta: NaniteResourceMeta,
    loader: TextureLoaderLike,
    textureUrl: (index: number) => string
): Material[] {
    const urlOf = (index: number): string => textureUrl(index);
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
                ? definition.alphaMode === "MASK"
                    ? loadAlphaCutoutTexture(
                          loader,
                          urlOf(baseColor),
                          definition.alphaCutoff ?? 0.5
                      )
                    : loadTexture(loader, urlOf(baseColor), true)
                : undefined;
        const normalTexture = definition.normalTexture;
        const metallicRoughness = definition.metallicRoughnessTexture;

        if (definition.alphaMode === "MASK") {
            const material = new FlywaveStandardMaterial({
                ...options,
                alphaTest: definition.alphaCutoff ?? 0.5,
                // SpeedTree 叶子（glTF extras.foliage）：UE Two Sided Foliage 透光项
                foliage: definition.foliage === true
            });
            material.map = baseColorTexture ?? null;
            material.normalMap =
                normalTexture !== undefined && meta.textures[normalTexture]
                    ? loadTexture(loader, urlOf(normalTexture), false)
                    : null;
            if (metallicRoughness !== undefined && meta.textures[metallicRoughness]) {
                const mr = loadTexture(loader, urlOf(metallicRoughness), false);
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
            material.normalMap = loadTexture(loader, urlOf(normalTexture), false);
        }
        if (metallicRoughness !== undefined && meta.textures[metallicRoughness]) {
            const mr = loadTexture(loader, urlOf(metallicRoughness), false);
            material.metalnessMap = mr;
            material.roughnessMap = mr;
        }
        return material;
    });
}
