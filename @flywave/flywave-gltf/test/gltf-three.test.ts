/* Copyright (C) 2025 flywave.gl contributors */

import * as chai from "chai";
import * as THREE from "three/webgpu";

import { createThreeSceneFromGLTF } from "../src/gltf/api/gltf-three";
import { type GLTFPostprocessed } from "../src/gltf/types/gltf-postprocessed-schema";

const { expect } = chai;

/**
 * Builds the smallest glTF that still produces a material: one triangle whose
 * primitive references `material`. The texture `source.image.data` stands in
 * for the decoded image; nothing uploads in these tests.
 */
function createMaterialFromGltf(material: unknown, textures: unknown[]): THREE.Material {
    const gltf = {
        scenes: [{ id: "scene0", nodes: [{ id: "node0" }] }],
        scene: { id: "scene0", nodes: [{ id: "node0" }] },
        nodes: [{ id: "node0", mesh: { id: "mesh0" } }],
        meshes: [
            {
                id: "mesh0",
                primitives: [
                    {
                        attributes: {
                            POSITION: {
                                type: "VEC3",
                                value: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
                                normalized: false
                            }
                        },
                        material: { id: "material0" }
                    }
                ]
            }
        ],
        materials: [material],
        textures
    } as unknown as GLTFPostprocessed;

    const { scene } = createThreeSceneFromGLTF(gltf);
    let mesh: THREE.Mesh | undefined;
    scene.traverse(object => {
        if (object instanceof THREE.Mesh) mesh = object;
    });
    expect(mesh, "glTF conversion did not produce a mesh").to.not.be.undefined;
    return mesh!.material as THREE.Material;
}

function imageTexture(id: string) {
    return { id, source: { image: { data: { width: 4, height: 4 } } } };
}

describe("glTF material texture color spaces", function () {
    it("tags color slots sRGB and data slots linear when one image is shared", function () {
        const textureId = "texture0";
        const material = createMaterialFromGltf(
            {
                id: "material0",
                pbrMetallicRoughness: {
                    baseColorTexture: { texture: { id: textureId } },
                    metallicRoughnessTexture: { texture: { id: textureId } }
                },
                normalTexture: { texture: { id: textureId } },
                occlusionTexture: { texture: { id: textureId } },
                emissiveTexture: { texture: { id: textureId } }
            },
            [imageTexture(textureId)]
        ) as THREE.MeshStandardNodeMaterial;

        // Color slots decode sRGB…
        expect(material.map!.colorSpace).to.equal(THREE.SRGBColorSpace);
        expect(material.emissiveMap!.colorSpace).to.equal(THREE.SRGBColorSpace);
        // …data slots must stay linear, even though they reference the same
        // glTF image id (a shared Texture instance would leak the space).
        expect(material.normalMap!.colorSpace).to.equal(THREE.NoColorSpace);
        expect(material.metalnessMap!.colorSpace).to.equal(THREE.NoColorSpace);
        expect(material.aoMap!.colorSpace).to.equal(THREE.NoColorSpace);
        expect(material.normalMap).to.not.equal(material.map);
        expect(material.metalnessMap).to.not.equal(material.map);
    });

    it("keeps a normal-only image linear", function () {
        const textureId = "texture0";
        const material = createMaterialFromGltf(
            {
                id: "material0",
                normalTexture: { texture: { id: textureId } }
            },
            [imageTexture(textureId)]
        ) as THREE.MeshStandardNodeMaterial;

        expect(material.normalMap!.colorSpace).to.equal(THREE.NoColorSpace);
    });
});
