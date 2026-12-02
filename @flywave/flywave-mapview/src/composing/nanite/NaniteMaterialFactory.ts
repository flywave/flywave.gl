/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Builds engine materials for a Nanite resource from its manifest: base color
 * (sRGB, glTF UV convention), normal and metallic-roughness textures, plus the
 * masked-alpha coverage handling of {@link FlywaveStandardMaterial} so distant
 * foliage keeps its coverage instead of being clipped away.
 */

import { FlywaveStandardMaterial } from "@flywave/flywave-materials";
import {
    DoubleSide,
    FrontSide,
    LinearMipmapLinearFilter,
    MeshStandardMaterial,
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
        const options = {
            name: definition.name,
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

        const material = new MeshStandardMaterial(options);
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
