/* Copyright (C) 2025 flywave.gl contributors */

import { applyAlphaCutoutMipsToTexture, FlywaveStandardMaterial } from "@flywave/flywave-materials";
import {
    type Camera,
    type InstancedBufferAttribute,
    type Object3D,
    type TextureFilter,
    type Wrapping,
    AnimationClip,
    Bone,
    BufferAttribute,
    BufferGeometry,
    ClampToEdgeWrapping,
    CompressedTexture,
    DoubleSide,
    DynamicDrawUsage,
    EquirectangularReflectionMapping,
    FrontSide,
    Group,
    InstancedMesh,
    InterpolateDiscrete,
    InterpolateLinear,
    InterpolateSmooth,
    LinearFilter,
    LinearMipmapLinearFilter,
    LinearMipmapNearestFilter,
    LineBasicNodeMaterial,
    LineSegments,
    Material,
    Matrix4,
    Mesh,
    MeshStandardNodeMaterial,
    MirroredRepeatWrapping,
    NearestFilter,
    NearestMipmapLinearFilter,
    NearestMipmapNearestFilter,
    NoColorSpace,
    NumberKeyframeTrack,
    OrthographicCamera,
    PerspectiveCamera,
    Quaternion,
    QuaternionKeyframeTrack,
    RepeatWrapping,
    Scene,
    Skeleton,
    SkinnedMesh,
    SRGBColorSpace,
    Texture,
    Vector2,
    Vector3,
    VectorKeyframeTrack
} from "three/webgpu";

import type {
    AnimationChannel,
    GLTFAccessorPostprocessed,
    GLTFAnimationPostprocessed,
    GLTFMaterialPostprocessed,
    GLTFMeshPrimitivePostprocessed,
    GLTFNodePostprocessed,
    GLTFPostprocessed
} from "../types/gltf-postprocessed-schema";
import {
    createGaussianSplatPlaceholder,
    startGaussianSplatPlaceholders
} from "./gaussian-splat-mesh";

interface ConversionOptions {
    preserveHierarchy?: boolean;
    includeInvisible?: boolean;
    /**
     * Up axis of the source asset. The engine world is Z-up (map convention);
     * the scene root is rotated accordingly so spec-compliant glTF assets
     * (Y-up) stand upright. Defaults to "y" per the glTF specification,
     * mirroring the 3D Tiles gltfUpAxis handling.
     */
    upAxis?: "x" | "y" | "z";
    createMaterial?: (
        gltfMaterial: GLTFMaterialPostprocessed,
        textureMap: Map<string, Texture>
    ) => Material;
}

const DEFAULT_OPTIONS: Required<ConversionOptions> = {
    preserveHierarchy: true,
    includeInvisible: false,
    upAxis: "y",
    createMaterial: undefined as any
};

interface ThreeSceneResult {
    scene: Scene;
    animations: AnimationClip[];
    nodes: Map<string, Object3D>;
    textures: Texture[];
    extras: any;
}

function createThreeSceneFromGLTF(
    gltf: GLTFPostprocessed,
    options: ConversionOptions = {}
): ThreeSceneResult {
    if (!gltf) throw new Error("GLTF data is required");
    if (!gltf.scenes) throw new Error("GLTF must contain scenes");

    const mergedOptions = { ...DEFAULT_OPTIONS, ...options };
    const scene = new Scene();
    const animations: AnimationClip[] = [];
    const nodeMap = new Map<string, Object3D>();

    const { map: textureMap, array: textureArray } = processTextures(gltf);
    const materialMap = processMaterials(gltf, textureMap, mergedOptions.createMaterial);
    const meshMap = processMeshes(gltf, materialMap);
    const cameraMap = processCameras(gltf);

    processNodes(gltf, { meshMap, cameraMap, nodeMap }, mergedOptions);

    setupScene(gltf, scene, nodeMap);

    processSkins(gltf, nodeMap);
    processAnimations(gltf, animations, nodeMap);

    applyUpAxisRotation(scene, mergedOptions.upAxis);

    applyEnvMap(scene, gltf.extras, textureArray);

    // Gaussian splat meshes are created asynchronously by gaussian-splat-lite. Expose their
    // readiness so the tile loader can wait for the content before marking the tile loaded.
    // Only placeholders attached to nodes (not the glTF mesh cache) are started.
    const splatInitializations = startGaussianSplatPlaceholders(scene);
    if (splatInitializations.length > 0) {
        scene.userData.splatInitializations = Promise.all(splatInitializations);
    }

    return { scene, animations, nodes: nodeMap, textures: textureArray, extras: gltf.extras };
}

// Texture processing
function processTextures(gltf: GLTFPostprocessed): { map: Map<string, Texture>; array: Texture[] } {
    const textureMap = new Map<string, Texture>();
    const textureArray: Texture[] = [];
    if (!gltf.textures) return { map: textureMap, array: textureArray };

    for (const gltfTexture of gltf.textures) {
        const image = gltfTexture.source?.image as any;

        let texture: Texture;
        if (image?.compressedTexture instanceof CompressedTexture) {
            texture = image.compressedTexture;
            texture.needsUpdate = true;
        } else {
            texture = new Texture();
            texture.flipY = false;
            if (image) {
                texture.image = image.data;
                texture.needsUpdate = true;
            }
        }

        applySamplerParameters(gltfTexture, texture);
        textureMap.set(gltfTexture.id, texture);
        textureArray.push(texture);
    }

    return { map: textureMap, array: textureArray };
}

// glTF samplers specify filters and wraps as raw GL enums (9728/9729/9984-9987,
// 33071/33648/10497) while three textures expect their own constants
// (1003-1008, 1000-1002). Assigning the raw GL enums makes three's lookup
// tables miss, and glTexParameteri receives undefined (GL_INVALID_ENUM:
// "Texture filter not recognized") — so the sampler settings never applied.
const GL_FILTER_TO_THREE: Record<number, TextureFilter> = {
    9728: NearestFilter, // NEAREST
    9729: LinearFilter, // LINEAR
    9984: NearestMipmapNearestFilter, // NEAREST_MIPMAP_NEAREST
    9985: LinearMipmapNearestFilter, // LINEAR_MIPMAP_NEAREST
    9986: NearestMipmapLinearFilter, // NEAREST_MIPMAP_LINEAR
    9987: LinearMipmapLinearFilter // LINEAR_MIPMAP_LINEAR
};

const GL_WRAP_TO_THREE: Record<number, Wrapping> = {
    33071: ClampToEdgeWrapping, // CLAMP_TO_EDGE
    33648: MirroredRepeatWrapping, // MIRRORED_REPEAT
    10497: RepeatWrapping // REPEAT
};

function applySamplerParameters(gltfTexture: any, texture: Texture): void {
    if (!gltfTexture.sampler) return;

    const { magFilter, minFilter, wrapS, wrapT } = gltfTexture.sampler;

    // glTF defines magFilter as NEAREST (9728) or LINEAR (9729) only.
    texture.magFilter = magFilter === 9728 ? NearestFilter : LinearFilter;
    texture.minFilter = GL_FILTER_TO_THREE[minFilter] ?? LinearMipmapLinearFilter;
    texture.wrapS = GL_WRAP_TO_THREE[wrapS] ?? RepeatWrapping;
    texture.wrapT = GL_WRAP_TO_THREE[wrapT] ?? RepeatWrapping;

    const mipmapFilters = [
        LinearMipmapLinearFilter,
        LinearMipmapNearestFilter,
        NearestMipmapLinearFilter,
        NearestMipmapNearestFilter
    ];

    if (mipmapFilters.includes(texture.minFilter as any)) {
        texture.generateMipmaps = true;
    }
}

// Material processing
function processMaterials(
    gltf: GLTFPostprocessed,
    textureMap: Map<string, Texture>,
    createMaterial?: ConversionOptions["createMaterial"]
): Map<string, Material> {
    const materialMap = new Map<string, Material>();
    if (!gltf.materials) return materialMap;

    for (const gltfMaterial of gltf.materials) {
        const material =
            createMaterial?.(gltfMaterial, textureMap) ||
            createDefaultMaterial(gltfMaterial, textureMap);
        materialMap.set(gltfMaterial.id, material);
    }

    return materialMap;
}

function createDefaultMaterial(
    gltfMaterial: GLTFMaterialPostprocessed,
    textureMap: Map<string, Texture>
): MeshStandardNodeMaterial {
    // glTF 2.0 规范:MASK 未指定 alphaCutoff 时默认 0.5(兜底 0 = 永不
    // 裁剪,半透明边缘像素全部漏出 → 植被叶片黑边)
    const alphaTest = gltfMaterial.alphaCutoff ?? (gltfMaterial.alphaMode === "MASK" ? 0.5 : 0);
    // Masked (alpha-tested) content keeps its coverage at distance via the
    // base color texture's cutout mip chain (RGB dilation + alpha coverage
    // scaling, applied in applyPbrProperties); the material keeps a fixed cutoff.
    // FlywaveStandardMaterial extends MeshStandardNodeMaterial and applies the
    // engine's per-pixel SSAO factor to the final lit output (sky/background
    // pixels never pass through a material, so they are exempt by construction).
    const material = new FlywaveStandardMaterial({
        name: gltfMaterial.name || "",
        side: gltfMaterial.doubleSided ? DoubleSide : FrontSide,
        transparent: gltfMaterial.alphaMode === "BLEND",
        alphaTest,
        depthWrite: gltfMaterial.alphaMode !== "BLEND",
        roughness: 1.0,
        metalness: 1.0
    });

    applyPbrProperties(gltfMaterial, material, textureMap);
    applyNormalProperties(gltfMaterial, material, textureMap);
    applyEmissiveProperties(gltfMaterial, material, textureMap);
    applyOcclusionProperties(gltfMaterial, material, textureMap);

    material.userData.gltfMaterial = gltfMaterial;
    return material;
}

/**
 * glTF `textureInfo.texCoord` selects which TEXCOORD_n set a texture samples
 * (0 → uv, 1 → uv1, ...); three resolves it through `Texture.channel`, which
 * defaults to 0. The same image may be referenced by slots using different
 * texCoord sets, so clone the texture when another channel was claimed first.
 */
function withTexCoordChannel(texture: Texture, texCoord: number | undefined): Texture {
    const channel = texCoord ?? 0;
    if (texture.channel === channel) return texture;
    const clone = texture.clone();
    clone.channel = channel;
    return clone;
}

/**
 * One glTF image may be referenced by several slots (and several materials).
 * Color slots (baseColor, emissive) and data slots (normal,
 * metallicRoughness, occlusion) need different decode spaces, and three
 * chooses the GPU texture format from `texture.colorSpace` at upload — so
 * tagging the shared instance would leak one slot's space into another
 * (e.g. a normal map decoded as sRGB). Clone whenever the requested space
 * differs; the clone shares the decoded image, only the GPU upload differs.
 */
function withColorSpace(texture: Texture, colorSpace: Texture["colorSpace"]): Texture {
    if (texture.colorSpace === colorSpace) return texture;
    const clone = texture.clone();
    clone.colorSpace = colorSpace;
    return clone;
}

function applyPbrProperties(
    gltfMaterial: GLTFMaterialPostprocessed,
    material: MeshStandardNodeMaterial,
    textureMap: Map<string, Texture>
): void {
    if (!gltfMaterial.pbrMetallicRoughness) return;

    const pbr = gltfMaterial.pbrMetallicRoughness;

    if (pbr.baseColorFactor) {
        material.color.fromArray(pbr.baseColorFactor);
        material.opacity = pbr.baseColorFactor[3] ?? material.opacity;
    }

    if (pbr.baseColorTexture) {
        const source = textureMap.get(pbr.baseColorTexture.texture.id);
        if (source) {
            const texture = withColorSpace(source, SRGBColorSpace);
            material.map = withTexCoordChannel(texture, pbr.baseColorTexture.texCoord);
            if (gltfMaterial.alphaMode === "MASK") {
                // UE-style cutout mip chain: dilate RGB into transparent texels and
                // scale mip channels to preserve alpha coverage at a fixed cutoff.
                applyAlphaCutoutMipsToTexture(material.map, {
                    srgb: material.map.colorSpace === SRGBColorSpace,
                    dilateMinAlpha: material.alphaTest
                });
            }
            // glTF MASK cutout relies solely on the baseColor texture's own
            // alpha channel × alphaTest. Do NOT also assign alphaMap: in the
            // WebGPU/TSL pipeline opacity composes as `opacity × alphaMap`
            // sampled from the texture's COLOR channels, so an sRGB baseColor
            // texture would drive fragment alpha toward its red channel and
            // alphaTest discards everything (foliage renders bare).
        }
    }

    material.metalness = pbr.metallicFactor ?? material.metalness;
    material.roughness = pbr.roughnessFactor ?? material.roughness;

    if (pbr.metallicRoughnessTexture) {
        const source = textureMap.get(pbr.metallicRoughnessTexture.texture.id);
        if (source) {
            const tex = withColorSpace(source, NoColorSpace);
            material.metalnessMap = withTexCoordChannel(tex, pbr.metallicRoughnessTexture.texCoord);
            material.roughnessMap = material.metalnessMap;
        }
    }
}

function applyNormalProperties(
    gltfMaterial: GLTFMaterialPostprocessed,
    material: MeshStandardNodeMaterial,
    textureMap: Map<string, Texture>
): void {
    if (!gltfMaterial.normalTexture) return;

    const source = textureMap.get(gltfMaterial.normalTexture.texture.id);
    if (source) {
        const tex = withColorSpace(source, NoColorSpace);
        material.normalMap = withTexCoordChannel(tex, gltfMaterial.normalTexture.texCoord);
        material.normalScale = new Vector2(
            gltfMaterial.normalTexture.scale ?? 1.0,
            gltfMaterial.normalTexture.scale ?? 1.0
        );
    }
}

function applyEmissiveProperties(
    gltfMaterial: GLTFMaterialPostprocessed,
    material: MeshStandardNodeMaterial,
    textureMap: Map<string, Texture>
): void {
    if (gltfMaterial.emissiveTexture) {
        const source = textureMap.get(gltfMaterial.emissiveTexture.texture.id);
        if (source) {
            const tex = withColorSpace(source, SRGBColorSpace);
            material.emissiveMap = withTexCoordChannel(tex, gltfMaterial.emissiveTexture.texCoord);
        }
    }

    if (gltfMaterial.emissiveFactor) {
        material.emissive.fromArray(gltfMaterial.emissiveFactor);
        material.emissiveIntensity = 1.0;
    } else if (gltfMaterial.emissiveTexture) {
        material.emissive.set(0xffffff);
        material.emissiveIntensity = 1.0;
    }
}

function applyOcclusionProperties(
    gltfMaterial: GLTFMaterialPostprocessed,
    material: MeshStandardNodeMaterial,
    textureMap: Map<string, Texture>
): void {
    if (!gltfMaterial.occlusionTexture) return;

    const source = textureMap.get(gltfMaterial.occlusionTexture.texture.id);
    if (!source) return;

    // A 1x1 occlusion image is an exporter placeholder (commonly a solid black
    // texel). Used as `aoMap` it multiplies the whole indirect term by zero and
    // the model renders as a black silhouette; treat it as "no occlusion".
    const image = source.image as { width?: number; height?: number } | null | undefined;
    if ((image?.width ?? 0) <= 1 && (image?.height ?? 0) <= 1) return;

    const tex = withColorSpace(source, NoColorSpace);
    material.aoMap = withTexCoordChannel(tex, gltfMaterial.occlusionTexture.texCoord);
    material.aoMapIntensity = gltfMaterial.occlusionTexture.strength ?? 1.0;
}

// Mesh processing
function processMeshes(
    gltf: GLTFPostprocessed,
    materialMap: Map<string, Material>
): Map<string, Object3D> {
    const meshMap = new Map<string, Object3D>();
    if (!gltf.meshes) return meshMap;

    for (const gltfMesh of gltf.meshes) {
        const group = new Group();
        group.name = gltfMesh.name || "";

        for (const primitive of gltfMesh.primitives) {
            if (primitive.extras?.isGaussianSplatting) {
                group.add(createGaussianSplatPlaceholder(primitive));
                continue;
            }

            const geometry = createPrimitiveGeometry(primitive);
            const material = primitive.material
                ? materialMap.get(primitive.material?.id) || new MeshStandardNodeMaterial()
                : new MeshStandardNodeMaterial();

            const mesh = createMeshForPrimitive(gltf, primitive, geometry, material, gltfMesh);
            group.add(mesh);
        }

        meshMap.set(gltfMesh.id, group);
    }

    return meshMap;
}

const ATTRIBUTES = {
    POSITION: "position",
    NORMAL: "normal",
    TANGENT: "tangent",
    TEXCOORD_0: "uv",
    TEXCOORD_1: "uv1",
    TEXCOORD_2: "uv2",
    TEXCOORD_3: "uv3",
    COLOR_0: "color",
    WEIGHTS_0: "skinWeight",
    JOINTS_0: "skinIndex"
};
function createPrimitiveGeometry(primitive: GLTFMeshPrimitivePostprocessed): BufferGeometry {
    const geometry = new BufferGeometry();

    // Set attributes
    for (const [name, accessor] of Object.entries(primitive.attributes)) {
        geometry.setAttribute(
            ATTRIBUTES[name.toUpperCase() as keyof typeof ATTRIBUTES] || name,
            createBufferAttribute(accessor)
        );
    }

    // Set indices
    if (primitive.indices) {
        geometry.setIndex(createBufferAttribute(primitive.indices));
    }

    // Compute necessary data
    if (geometry.attributes.position) {
        geometry.computeBoundingSphere();
    }

    if (!geometry.attributes.normal && geometry.attributes.position) {
        // geometry.computeVertexNormals();
    }

    return geometry;
}

function createMeshForPrimitive(
    gltf: GLTFPostprocessed,
    primitive: GLTFMeshPrimitivePostprocessed,
    geometry: BufferGeometry,
    material: Material,
    gltfMesh: any
): Object3D {
    if (!!primitive.extras?.isGaussianSplatting) {
        return createGaussianSplatPlaceholder(primitive);
    }

    if (primitive.mode === 1) {
        const rawmaterial = material as MeshStandardNodeMaterial;
        const lineMaterial = new LineBasicNodeMaterial();
        Material.prototype.copy.call(lineMaterial, material);
        lineMaterial.color.copy(rawmaterial.color);
        lineMaterial.map = rawmaterial.map;

        return new LineSegments(geometry, lineMaterial);
    }

    // Check if geometry has vertex colors and set material property accordingly
    if (geometry.attributes.color) {
        if (
            material instanceof MeshStandardNodeMaterial ||
            material instanceof LineBasicNodeMaterial
        ) {
            material.vertexColors = true;
        }
    }

    const isSkinned = primitive.attributes.JOINTS_0 && primitive.attributes.WEIGHTS_0;
    const mesh = isSkinned
        ? new SkinnedMesh(geometry, material as MeshStandardNodeMaterial)
        : new Mesh(geometry, material as MeshStandardNodeMaterial);

    if (
        material instanceof MeshStandardNodeMaterial &&
        material.aoMap &&
        geometry.attributes.uv &&
        !geometry.attributes.uv1
    ) {
        geometry.setAttribute("uv1", geometry.attributes.uv);
    }

    // Tangents are intentionally NOT computed here. three's node-based normal
    // mapping derives the tangent frame from UV/position derivatives when the
    // attribute is absent (Tangent.js -> tangentViewFrame), and
    // BufferGeometry.computeTangents() only supports indexed geometries: a
    // non-indexed glTF primitive logs "Missing required attributes" and keeps
    // no tangents, while degenerate UVs can produce NaNs.

    // Handle morph targets
    if (primitive.targets?.length > 0) {
        applyMorphTargets(gltf, primitive, geometry);
        if (gltfMesh.weights) {
            mesh.morphTargetInfluences = [...gltfMesh.weights];
        }
    }

    return mesh;
}

function applyMorphTargets(
    gltf: GLTFPostprocessed,
    primitive: GLTFMeshPrimitivePostprocessed,
    geometry: BufferGeometry
): void {
    const morphAttributes: Record<string, BufferAttribute[]> = {};

    for (let i = 0; i < primitive.targets.length; i++) {
        const target = primitive.targets[i];

        for (const [attributeName, accessor] of Object.entries(target)) {
            if (!morphAttributes[attributeName]) {
                morphAttributes[attributeName] = [];
            }

            morphAttributes[attributeName][i] = createBufferAttribute(gltf.accessors[accessor]);
        }
    }

    for (const [attributeName, attributes] of Object.entries(morphAttributes)) {
        geometry.morphAttributes[attributeName] = attributes;
    }

    if (geometry.morphAttributes.position) {
        geometry.morphTargetsRelative = true;
    }
}

function createBufferAttribute(accessor: GLTFAccessorPostprocessed): BufferAttribute {
    const componentSizeMap = {
        SCALAR: 1,
        VEC2: 2,
        VEC3: 3,
        VEC4: 4,
        MAT2: 4,
        MAT3: 9,
        MAT4: 16
    };

    const componentSize = componentSizeMap[accessor.type] || 1;
    const attribute = new BufferAttribute(
        accessor.value,
        componentSize,
        accessor.normalized || false
    );

    attribute.setUsage(35044); // STATIC_DRAW
    return attribute;
}

// Camera processing
function processCameras(gltf: GLTFPostprocessed): Map<string, Camera> {
    const cameraMap = new Map<string, Camera>();
    if (!gltf.cameras) return cameraMap;

    for (const gltfCamera of gltf.cameras) {
        let camera: Camera;

        if (gltfCamera.type === "perspective" && gltfCamera.perspective) {
            const { yfov, aspectRatio, znear, zfar } = gltfCamera.perspective;
            camera = new PerspectiveCamera(
                yfov * (180 / Math.PI),
                aspectRatio || 1.0,
                znear,
                zfar || Infinity
            );
        } else if (gltfCamera.type === "orthographic" && gltfCamera.orthographic) {
            const { xmag, ymag, znear, zfar } = gltfCamera.orthographic;
            camera = new OrthographicCamera(-xmag, xmag, ymag, -ymag, znear, zfar);
        } else {
            camera = new PerspectiveCamera();
        }

        camera.name = gltfCamera.name || "";
        camera.userData.gltfCamera = gltfCamera;
        cameraMap.set(gltfCamera.name, camera);
    }

    return cameraMap;
}

// Node processing
function processNodes(
    gltf: GLTFPostprocessed,
    dependencies: {
        meshMap: Map<string, Object3D>;
        cameraMap: Map<string, Camera>;
        nodeMap: Map<string, Object3D>;
    },
    options: ConversionOptions
): void {
    if (!gltf.nodes) return;

    // First pass: create nodes
    for (const gltfNode of gltf.nodes) {
        dependencies.nodeMap.set(gltfNode.id, createNode(gltfNode, dependencies));
    }

    // Second pass: build hierarchy and apply transforms
    for (const gltfNode of gltf.nodes) {
        const node = dependencies.nodeMap.get(gltfNode.id);
        if (!node) continue;

        applyTransform(gltfNode, node);

        // Add children recursively
        addChildrenRecursively(gltfNode, node, dependencies.nodeMap);
    }
}

/**
 * Recursively add all children of the node
 * @param gltfNode the current glTF node
 * @param node the current Three.js node object
 * @param nodeMap the node map
 */
function addChildrenRecursively(
    gltfNode: GLTFNodePostprocessed,
    node: Object3D,
    nodeMap: Map<string, Object3D>
): void {
    if (gltfNode.children) {
        for (const childGltfNode of gltfNode.children) {
            const childNode = nodeMap.get(childGltfNode.id);
            if (childNode) {
                node.add(childNode);
                // Recursively process the children of the child node
                addChildrenRecursively(childGltfNode, childNode, nodeMap);
            }
        }
    }
}

function createNode(
    gltfNode: GLTFNodePostprocessed,
    dependencies: {
        meshMap: Map<string, Object3D>;
        cameraMap: Map<string, Camera>;
    }
): Object3D {
    const instanceAttributes = gltfNode.userData?.instance;
    const hasInstancing = instanceAttributes && Object.keys(instanceAttributes).length > 0;

    if (hasInstancing && gltfNode.mesh) {
        return createInstancedNodeGroup(gltfNode, dependencies.meshMap);
    }

    if (gltfNode.mesh) {
        return dependencies.meshMap.get(gltfNode.mesh.id)?.clone() || new Group();
    }

    if (gltfNode.camera) {
        return dependencies.cameraMap.get(gltfNode.camera.name)?.clone() || new Group();
    }

    return new Group();
}

function createInstancedNodeGroup(
    gltfNode: GLTFNodePostprocessed,
    meshMap: Map<string, Object3D>
): Object3D {
    const group = new Group();
    group.name = gltfNode.name || "";
    const instanceAttributes = gltfNode.userData?.instance;

    if (!gltfNode.mesh || !instanceAttributes) return group;

    const mesh = meshMap.get(gltfNode.mesh.id);
    if (!mesh) return group;

    // Traverse to find all meshes in the group
    mesh.traverse(child => {
        if (child instanceof Mesh && child.geometry instanceof BufferGeometry) {
            const instancedMesh = createInstancedMesh(child, instanceAttributes);
            group.add(instancedMesh);
        }
    });

    return group;
}

function createInstancedMesh(
    sourceMesh: Mesh,
    instanceAttributes: Record<string, InstancedBufferAttribute>
): InstancedMesh {
    const instanceCount = Object.values(instanceAttributes).reduce(
        (count, attr) => Math.max(count, attr.count),
        0
    );

    if (instanceCount === 0) return new InstancedMesh(sourceMesh.geometry, sourceMesh.material, 0);

    // Share geometry unless custom (non-TRS) instance attributes must be
    // attached to it. Cloning the full geometry per instanced node is the
    // main load-jank source when a source mesh is shared by many nodes
    // (grassland.glb: 566 nodes referencing 40 meshes).
    const customAttrNames = Object.keys(instanceAttributes).filter(
        name => name !== "TRANSLATION" && name !== "ROTATION" && name !== "SCALE"
    );
    const geometry = customAttrNames.length > 0 ? sourceMesh.geometry.clone() : sourceMesh.geometry;
    const material = sourceMesh.material;
    const instancedMesh = new InstancedMesh(geometry, material, instanceCount);

    // Apply instance matrices
    const matrices = calculateInstanceMatrices(instanceAttributes, instanceCount);
    for (let i = 0; i < instanceCount; i++) {
        instancedMesh.setMatrixAt(i, matrices[i]);
    }
    instancedMesh.instanceMatrix.needsUpdate = true;

    // Apply other instance attributes
    for (const name of customAttrNames) {
        const attr = instanceAttributes[name];
        geometry.setAttribute(name, attr);
        attr.setUsage(DynamicDrawUsage);
    }

    return instancedMesh;
}

function calculateInstanceMatrices(
    attributes: Record<string, InstancedBufferAttribute>,
    instanceCount: number
): Matrix4[] {
    const matrices = new Array<Matrix4>(instanceCount);
    const tempPosition = new Vector3();
    const tempRotation = new Quaternion();
    const tempScale = new Vector3(1, 1, 1);
    const matrix = new Matrix4();

    const translationAttr = attributes.TRANSLATION;
    const rotationAttr = attributes.ROTATION;
    const scaleAttr = attributes.SCALE;

    for (let i = 0; i < instanceCount; i++) {
        if (translationAttr) tempPosition.fromBufferAttribute(translationAttr, i);
        if (rotationAttr) tempRotation.fromBufferAttribute(rotationAttr, i);
        if (scaleAttr) tempScale.fromBufferAttribute(scaleAttr, i);

        matrix.compose(tempPosition, tempRotation, tempScale);
        matrices[i] = matrix.clone();
    }

    return matrices;
}

function applyTransform(gltfNode: GLTFNodePostprocessed, node: Object3D): void {
    if (gltfNode.matrix) {
        const matrix = new Matrix4().fromArray(gltfNode.matrix);
        matrix.decompose(node.position, node.quaternion, node.scale);
    } else {
        if (gltfNode.translation) node.position.fromArray(gltfNode.translation);
        if (gltfNode.rotation) node.quaternion.fromArray(gltfNode.rotation);
        if (gltfNode.scale) node.scale.fromArray(gltfNode.scale);
    }

    node.name = gltfNode.name || "";
    node.userData.gltfNode = gltfNode;
    if (gltfNode.extras) node.userData.extras = gltfNode.extras;
}

// Scene setup
function setupScene(gltf: GLTFPostprocessed, scene: Scene, nodeMap: Map<string, Object3D>): void {
    if (!gltf.scene) return;

    const defaultScene = gltf.scene;
    scene.name = defaultScene.name || "";

    if (defaultScene.extras) {
        scene.userData.extras = defaultScene.extras;
    }

    // Add the root nodes of the scene (children were already added recursively in processNodes)
    for (const nodeId of defaultScene.nodes || []) {
        const node = nodeMap.get(nodeId.id.toString());
        if (node) {
            scene.add(node);
        }
    }
}

// Skin processing
function processSkins(gltf: GLTFPostprocessed, nodeMap: Map<string, Object3D>): void {
    if (!gltf.skins) return;

    for (const gltfSkin of gltf.skins) {
        const joints = collectJoints(gltfSkin, nodeMap);
        if (joints.length === 0) continue;

        const inverseBindMatrices = createInverseBindMatrices(gltfSkin);
        const skeleton = new Skeleton(joints, inverseBindMatrices);
        skeleton.uuid = gltfSkin.name || "";

        bindSkeletonToMeshes(gltf, gltfSkin, skeleton, nodeMap);
    }
}

function collectJoints(gltfSkin: any, nodeMap: Map<string, Object3D>): Bone[] {
    const joints: Bone[] = [];

    // Post-processor resolves skin joints to node references; look them up
    // through their `id` (nodeMap is keyed by the resolved string id).
    for (const jointNodeRef of gltfSkin.joints) {
        const jointNode = nodeMap.get(jointNodeRef?.id?.toString() ?? "");

        if (jointNode instanceof Bone) {
            joints.push(jointNode);
        } else if (jointNode) {
            const bone = convertNodeToBone(jointNode);
            joints.push(bone);
            nodeMap.set(jointNodeRef.id.toString(), bone);
        }
    }

    return joints;
}

function convertNodeToBone(node: Object3D): Bone {
    const bone = new Bone();
    bone.name = node.name;
    bone.position.copy(node.position);
    bone.quaternion.copy(node.quaternion);
    bone.scale.copy(node.scale);
    bone.userData = { ...node.userData };

    const parent = node.parent;
    if (parent) {
        parent.remove(node);
        parent.add(bone);
    }

    while (node.children.length > 0) {
        bone.add(node.children[0]);
    }

    return bone;
}

function createInverseBindMatrices(gltfSkin: any): Matrix4[] | null {
    if (!gltfSkin.inverseBindMatrices?.value) return null;

    const matrices: Matrix4[] = [];
    const rawMatrices = gltfSkin.inverseBindMatrices.value;

    for (let i = 0; i < gltfSkin.joints.length; i++) {
        const matrix = new Matrix4().fromArray(rawMatrices, i * 16);
        matrices.push(matrix);
    }

    return matrices;
}

function bindSkeletonToMeshes(
    gltf: GLTFPostprocessed,
    gltfSkin: any,
    skeleton: Skeleton,
    nodeMap: Map<string, Object3D>
): void {
    for (const gltfNode of gltf.nodes || []) {
        if (gltfNode.skin?.id === gltfSkin.id) {
            const node = nodeMap.get(gltfNode.id);
            node?.traverse(child => {
                if (child instanceof SkinnedMesh && !child.skeleton) {
                    child.bind(skeleton, child.bindMatrix || new Matrix4());
                    child.skeleton = skeleton;
                }
            });
        }
    }
}

// Animation processing
function processAnimations(
    gltf: GLTFPostprocessed,
    animations: AnimationClip[],
    nodeMap: Map<string, Object3D>
): void {
    if (!gltf.animations) return;

    for (const gltfAnimation of gltf.animations) {
        const tracks = [];

        for (const channel of gltfAnimation.channels) {
            const track = createAnimationTrack(gltf, channel, gltfAnimation, nodeMap);
            if (track) tracks.push(track);
        }

        if (tracks.length > 0) {
            const clip = new AnimationClip(gltfAnimation.name || "animation", -1, tracks);
            (clip as any).userData.gltfAnimation = gltfAnimation;
            animations.push(clip);
        }
    }
}

function createAnimationTrack(
    gltf: GLTFPostprocessed,
    channel: AnimationChannel,
    gltfAnimation: GLTFAnimationPostprocessed,
    nodeMap: Map<string, Object3D>
): any {
    // Post-processor resolves the channel target node to a node reference.
    const targetNode = nodeMap.get(channel.target.node?.id?.toString() ?? "");
    if (!targetNode) return null;

    const sampler = gltfAnimation.samplers[channel.sampler];
    if (!sampler) return null;

    const inputAccessor = gltf.accessors[sampler.input];
    const outputAccessor = gltf.accessors[sampler.output];
    if (!inputAccessor || !outputAccessor) return null;

    const times = inputAccessor.value;
    const values = outputAccessor.value;
    const path = channel.target.path;

    let track;
    switch (path) {
        case "translation":
            track = new VectorKeyframeTrack(`${targetNode.uuid}.position`, times, values);
            break;
        case "rotation":
            track = new QuaternionKeyframeTrack(`${targetNode.uuid}.quaternion`, times, values);
            break;
        case "scale":
            track = new VectorKeyframeTrack(`${targetNode.uuid}.scale`, times, values);
            break;
        case "weights":
            track = new NumberKeyframeTrack(
                `${targetNode.uuid}.morphTargetInfluences`,
                times,
                values
            );
            break;
        default:
            return null;
    }

    track.setInterpolation(
        sampler.interpolation === "STEP"
            ? InterpolateDiscrete
            : sampler.interpolation === "CUBICSPLINE"
            ? InterpolateSmooth
            : InterpolateLinear
    );

    return track;
}

// Up-axis conversion (asset up → engine Z-up), mirroring the 3D Tiles
// gltfUpAxis handling in flywave-3dtile-datasource TilesRenderer.
function applyUpAxisRotation(scene: Scene, upAxis: "x" | "y" | "z"): void {
    if (upAxis === "y") {
        // glTF spec default: +Y up → rotate about X so +Y maps to +Z.
        scene.rotation.x = Math.PI / 2;
    } else if (upAxis === "x") {
        scene.rotation.y = -Math.PI / 2;
    }
    // "z": already Z-up, no rotation.
}

function applyEnvMap(scene: Scene, extras: any, textures: Texture[]): void {
    if (!extras || extras.envMapTexture == null) return;

    const envMap = textures[extras.envMapTexture];
    if (!envMap) return;

    envMap.mapping = EquirectangularReflectionMapping;
    scene.environment = envMap;
}
export { createThreeSceneFromGLTF, type ConversionOptions };
