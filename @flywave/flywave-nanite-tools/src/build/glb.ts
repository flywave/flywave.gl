/* Copyright (C) 2025 flywave.gl contributors */

import type { MaterialInfo, MeshSection, NaniteTexture, SourceUpAxis } from './types';

/**
 * GLB（二进制 glTF）读取 → 单材质网格段列表。
 *
 * 一期范围：三角形图元、float32 位置/法线/UV；节点变换（matrix 或 TRS）烘焙进顶点，
 * 同一材质的全部图元合并为一个网格段。Draco/meshopt 压缩、量化位置、稀疏访问器不支持
 * （会给出明确报错）。
 *
 * 坐标系：节点变换后是 glTF 世界坐标（规范 Y-up）；缺省再转成引擎坐标系（Z-up），
 * 段的 positions/normals 与后续簇、LOD 球、包围盒全在引擎坐标系，运行时零换算。
 */

const COMPONENT_TYPES: Record<number, string> = {
    5120: 'int8',
    5121: 'uint8',
    5122: 'int16',
    5123: 'uint16',
    5125: 'uint32',
    5126: 'float32'
};

const COMPONENT_SIZES: Record<string, number> = {
    int8: 1,
    uint8: 1,
    int16: 2,
    uint16: 2,
    uint32: 4,
    float32: 4
};

const TYPE_COMPONENTS: Record<string, number> = {
    SCALAR: 1,
    VEC2: 2,
    VEC3: 3,
    VEC4: 4
};

const NORMALIZED_MAX: Record<string, number> = {
    int8: 127,
    uint8: 255,
    int16: 32767,
    uint16: 65535,
    uint32: 1,
    float32: 1
};

/** 列主序 4×4 矩阵 */
type Matrix4 = number[];

interface GlbJson {
    scene?: number;
    scenes?: Array<{ nodes?: number[] }>;
    nodes?: GlbNode[];
    meshes?: Array<{ primitives?: GlbPrimitive[] }>;
    materials?: GlbMaterial[];
    textures?: Array<{ source?: number }>;
    images?: Array<{ mimeType?: string; bufferView?: number; name?: string }>;
    accessors?: GlbAccessor[];
    bufferViews?: GlbBufferView[];
    extensionsRequired?: string[];
}

interface GlbMaterial {
    name?: string;
    doubleSided?: boolean;
    alphaMode?: string;
    alphaCutoff?: number;
    pbrMetallicRoughness?: {
        baseColorFactor?: number[];
        baseColorTexture?: { index: number };
        metallicFactor?: number;
        roughnessFactor?: number;
        metallicRoughnessTexture?: { index: number };
    };
    normalTexture?: { index: number };
    /** Blender custom properties (`export_extras=True`); the conversion marks foliage materials. */
    extras?: { foliage?: boolean };
}

interface GlbNode {
    mesh?: number;
    children?: number[];
    matrix?: number[];
    translation?: number[];
    rotation?: number[];
    scale?: number[];
}

interface GlbPrimitive {
    attributes?: Record<string, number>;
    indices?: number;
    material?: number;
    mode?: number;
    extensions?: Record<string, unknown>;
}

interface GlbAccessor {
    bufferView?: number;
    byteOffset?: number;
    componentType: number;
    count: number;
    type: string;
    normalized?: boolean;
    sparse?: unknown;
}

interface GlbBufferView {
    buffer?: number;
    byteOffset?: number;
    byteLength: number;
    byteStride?: number;
}

export interface GlbLoadResult {
    /** 每个材质一段（引擎坐标系，Z-up） */
    sections: MeshSection[];
    /** 全部材质（含未被任何图元引用的；贴图引用指向 textures 下标） */
    materials: MaterialInfo[];
    /** 资源级贴图池（GLB images 原始字节） */
    textures: NaniteTexture[];
}

export interface GlbParseOptions {
    /** 源资产的上方向；缺省 'y'（glTF 规范）→ 输出转成引擎 Z-up */
    upAxis?: SourceUpAxis;
}

export function parseGlb(buffer: ArrayBuffer, options: GlbParseOptions = {}): GlbLoadResult {
    const toEngineUp = (options.upAxis ?? 'y') === 'y';
    const view = new DataView(buffer);
    if (buffer.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67) {
        throw new Error('不是 GLB 文件（magic 不匹配）');
    }
    const version = view.getUint32(4, true);
    if (version !== 2) {
        throw new Error(`不支持的 glTF 版本：${version}`);
    }
    const jsonLength = view.getUint32(12, true);
    const jsonType = view.getUint32(16, true);
    if (jsonType !== 0x4e4f534a) {
        throw new Error('GLB 首个 chunk 不是 JSON');
    }
    const jsonText = new TextDecoder().decode(
        new Uint8Array(buffer, 20, jsonLength)
    );
    const json = JSON.parse(jsonText) as GlbJson;

    let binOffset = 20 + jsonLength;
    let binLength = 0;
    if (binOffset + 8 <= buffer.byteLength) {
        binLength = view.getUint32(binOffset, true);
        const binType = view.getUint32(binOffset + 4, true);
        if (binType !== 0x004e4942) {
            throw new Error('GLB 第二个 chunk 不是 BIN');
        }
        binOffset += 8;
    }
    const bin = new DataView(buffer, binOffset, binLength);

    // ---- 贴图池：GLB images 原始字节（仅被材质引用的） ----
    const usedTexSources = new Set<number>();
    for (const m of json.materials ?? []) {
        const bc = m.pbrMetallicRoughness?.baseColorTexture?.index;
        if (bc !== undefined && json.textures?.[bc]?.source !== undefined) {
            usedTexSources.add(json.textures[bc].source as number);
        }
        const nt = m.normalTexture?.index;
        if (nt !== undefined && json.textures?.[nt]?.source !== undefined) {
            usedTexSources.add(json.textures[nt].source as number);
        }
        const mr = m.pbrMetallicRoughness?.metallicRoughnessTexture?.index;
        if (mr !== undefined && json.textures?.[mr]?.source !== undefined) {
            usedTexSources.add(json.textures[mr].source as number);
        }
    }
    const textures: NaniteTexture[] = [];
    const sourceToTexIndex = new Map<number, number>();
    for (const [imgIndex, img] of (json.images ?? []).entries()) {
        if (!usedTexSources.has(imgIndex)) continue;
        if (img.bufferView === undefined) continue; // 外部/URI 贴图不支持
        const bv = json.bufferViews?.[img.bufferView];
        if (!bv) continue;
        const base = bv.byteOffset ?? 0;
        textures.push({
            mime: img.mimeType ?? 'image/png',
            file: '',
            bytes: new Uint8Array(buffer, binOffset + base, bv.byteLength)
        });
        sourceToTexIndex.set(imgIndex, textures.length - 1);
    }

    const texRef = (texIndex?: number): number | undefined => {
        if (texIndex === undefined) return undefined;
        const source = json.textures?.[texIndex]?.source;
        if (source === undefined) return undefined;
        return sourceToTexIndex.get(source);
    };

    const materials: MaterialInfo[] = (json.materials ?? []).map((m, i) => {
        const pbr = m.pbrMetallicRoughness ?? {};
        const bcFactor = pbr.baseColorFactor;
        const info: MaterialInfo = {
            index: i,
            name: m.name ?? `material_${i}`,
            doubleSided: m.doubleSided === true,
            baseColorTexture: texRef(pbr.baseColorTexture?.index),
            normalTexture: texRef(m.normalTexture?.index),
            metallicRoughnessTexture: texRef(pbr.metallicRoughnessTexture?.index),
            // glTF 规范缺省 1/1（与 MR 贴图相乘；贴图缺省时就是全金属/全粗糙）
            metallicFactor: pbr.metallicFactor ?? 1,
            roughnessFactor: pbr.roughnessFactor ?? 1
        };
        if (bcFactor && bcFactor.length >= 3) {
            info.baseColorFactor = [
                bcFactor[0],
                bcFactor[1],
                bcFactor[2],
                bcFactor[3] ?? 1
            ];
        }
        if (m.alphaMode === 'MASK' || m.alphaMode === 'BLEND') {
            info.alphaMode = m.alphaMode;
        }
        if (m.alphaMode === 'MASK' && typeof m.alphaCutoff === 'number') {
            info.alphaCutoff = m.alphaCutoff;
        }
        // SpeedTree 叶子材质（Blender 自定义属性）：启用 UE Two Sided Foliage 的透光项
        if (m.extras?.foliage === true) {
            info.foliage = true;
        }
        return info;
    });

    const required = json.extensionsRequired ?? [];
    if (required.some(e => /draco|meshopt/i.test(e))) {
        throw new Error(
            `GLB 依赖压缩扩展 ${required.join(', ')}：请先用 gltf-transform 等工具解压后再构建`
        );
    }

    interface SectionBuilder {
        material: MaterialInfo;
        positions: Float32Array[];
        normals: Float32Array[];
        uvs: Array<Float32Array | null>;
        wind: Array<Float32Array | null>;
        indices: Uint32Array[];
        vertexCount: number;
        anyUv: boolean;
        anyWind: boolean;
    }
    const builders = new Map<number, SectionBuilder>();
    const getBuilder = (materialIndex: number): SectionBuilder => {
        let b = builders.get(materialIndex);
        if (!b) {
            const material: MaterialInfo =
                materialIndex >= 0 && materials[materialIndex]
                    ? materials[materialIndex]
                    : { index: -1, name: 'default', doubleSided: false };
            b = {
                material,
                positions: [],
                normals: [],
                uvs: [],
                wind: [],
                indices: [],
                vertexCount: 0,
                anyUv: false,
                anyWind: false
            };
            builders.set(materialIndex, b);
        }
        return b;
    };

    const IDENTITY = identityMatrix();
    const visit = (nodeIndex: number, parent: Matrix4): void => {
        const node = json.nodes?.[nodeIndex];
        if (!node) return;
        const local = node.matrix ?? composeTrs(node);
        const world = parent === IDENTITY ? local : multiplyMatrix(parent, local);
        const isIdentity = matricesEqual(world, IDENTITY);
        const mirror = !isIdentity && matrixDeterminant(world) < 0;

        if (node.mesh !== undefined) {
            const primitives = json.meshes?.[node.mesh]?.primitives ?? [];
            for (const prim of primitives) {
                if ((prim.mode ?? 4) !== 4) continue; // 仅三角形
                const ext = prim.extensions;
                if (
                    ext &&
                    ('KHR_draco_mesh_compression' in ext ||
                        'EXT_meshopt_compression' in ext)
                ) {
                    throw new Error('图元使用了 Draco/meshopt 压缩：请先解压');
                }
                const attrs = prim.attributes ?? {};
                if (attrs.POSITION === undefined) {
                    throw new Error('图元缺少 POSITION 属性');
                }
                const positions = readAccessorAsFloat(json, bin, attrs.POSITION, 'POSITION');
                const vertexCount = positions.length / 3;
                const normals =
                    attrs.NORMAL !== undefined
                        ? readAccessorAsFloat(json, bin, attrs.NORMAL, 'NORMAL')
                        : null;
                const uvs =
                    attrs.TEXCOORD_0 !== undefined
                        ? readAccessorAsFloat(json, bin, attrs.TEXCOORD_0, 'TEXCOORD_0')
                        : null;
                // SpeedTree 风通道提取（SpeedTreeImportFactory.cpp:2742-2776）：
                // UV2=枝风 XY（x=权重，y=UnpackNormalFromFloat 打包方向）、
                // UV4.y/UV5.xy=叶锚 xyz、UV6.xy/UV7.x=叶风 XYZ。
                // 有无以 TEXCOORD_2 为准（UE 表中枝/枝叶/叶几何全部填 UV2）；
                // GLB 任一图元带 UV2 即整资产走风通道，缺通道逐槽补零。
                const uv2 =
                    attrs.TEXCOORD_2 !== undefined
                        ? readAccessorAsFloat(json, bin, attrs.TEXCOORD_2, 'TEXCOORD_2')
                        : null;
                const uv4 =
                    attrs.TEXCOORD_4 !== undefined
                        ? readAccessorAsFloat(json, bin, attrs.TEXCOORD_4, 'TEXCOORD_4')
                        : null;
                const uv5 =
                    attrs.TEXCOORD_5 !== undefined
                        ? readAccessorAsFloat(json, bin, attrs.TEXCOORD_5, 'TEXCOORD_5')
                        : null;
                const uv6 =
                    attrs.TEXCOORD_6 !== undefined
                        ? readAccessorAsFloat(json, bin, attrs.TEXCOORD_6, 'TEXCOORD_6')
                        : null;
                const uv7 =
                    attrs.TEXCOORD_7 !== undefined
                        ? readAccessorAsFloat(json, bin, attrs.TEXCOORD_7, 'TEXCOORD_7')
                        : null;
                let wind: Float32Array | null = null;
                if (uv2) {
                    wind = new Float32Array(vertexCount * 8);
                    for (let i = 0; i < vertexCount; i++) {
                        wind[i * 8] = uv2[i * 2];
                        wind[i * 8 + 1] = uv2[i * 2 + 1];
                        wind[i * 8 + 2] = uv4 ? uv4[i * 2 + 1] : 0;
                        wind[i * 8 + 3] = uv5 ? uv5[i * 2] : 0;
                        wind[i * 8 + 4] = uv5 ? uv5[i * 2 + 1] : 0;
                        wind[i * 8 + 5] = uv6 ? uv6[i * 2] : 0;
                        wind[i * 8 + 6] = uv6 ? uv6[i * 2 + 1] : 0;
                        wind[i * 8 + 7] = uv7 ? uv7[i * 2] : 0;
                    }
                }
                let indices =
                    prim.indices !== undefined
                        ? readAccessorUint32(json, bin, prim.indices)
                        : sequentialIndices(vertexCount);
                if (mirror) {
                    indices = flipWinding(indices);
                }

                const transformedPositions = new Float32Array(vertexCount * 3);
                let transformedNormals: Float32Array;
                if (isIdentity) {
                    transformedPositions.set(positions);
                } else {
                    applyMatrixToPositions(world, positions, transformedPositions);
                }
                if (normals) {
                    transformedNormals = normals.slice();
                    if (!isIdentity) {
                        applyCofactorToNormals(world, normals, transformedNormals, mirror);
                    }
                } else {
                    transformedNormals = computeSmoothNormals(
                        transformedPositions,
                        indices,
                        vertexCount
                    );
                }
                if (toEngineUp) {
                    rotateYUpToZUp(transformedPositions, transformedNormals);
                }

                const builder = getBuilder(prim.material ?? -1);
                const base = builder.vertexCount;
                builder.positions.push(transformedPositions);
                builder.normals.push(transformedNormals);
                builder.uvs.push(uvs);
                builder.anyUv = builder.anyUv || uvs !== null;
                builder.wind.push(wind);
                builder.anyWind = builder.anyWind || wind !== null;
                const globalIndices = new Uint32Array(indices.length);
                for (let i = 0; i < indices.length; i++) {
                    globalIndices[i] = indices[i] + base;
                }
                builder.indices.push(globalIndices);
                builder.vertexCount += vertexCount;
            }
        }
        for (const child of node.children ?? []) {
            visit(child, world);
        }
    };

    const roots: number[] = [];
    const scene = json.scenes?.[json.scene ?? 0];
    if (scene?.nodes && scene.nodes.length > 0) {
        roots.push(...scene.nodes);
    } else {
        (json.nodes ?? []).forEach((n, i) => {
            if (n.mesh !== undefined) roots.push(i);
        });
    }
    for (const root of roots) visit(root, IDENTITY);

    const sections: MeshSection[] = [];
    for (const builder of builders.values()) {
        if (builder.vertexCount === 0) continue;
        let uvs: Float32Array | null = null;
        if (builder.anyUv) {
            uvs = new Float32Array(builder.vertexCount * 2);
            let offset = 0;
            for (let c = 0; c < builder.uvs.length; c++) {
                const chunk = builder.uvs[c];
                const count = builder.positions[c].length / 3;
                if (chunk) uvs.set(chunk, offset);
                offset += count * 2;
            }
        }
        let wind: Float32Array | null = null;
        if (builder.anyWind) {
            wind = new Float32Array(builder.vertexCount * 8);
            let offset = 0;
            for (let c = 0; c < builder.wind.length; c++) {
                const chunk = builder.wind[c];
                const count = builder.positions[c].length / 3;
                if (chunk) wind.set(chunk, offset);
                offset += count * 8;
            }
        }
        sections.push({
            material: builder.material,
            positions: concatFloat32(builder.positions),
            normals: concatFloat32(builder.normals),
            uvs,
            wind,
            indices: concatUint32(builder.indices)
        });
    }
    return { sections, materials, textures };
}

function readAccessorRaw(
    json: GlbJson,
    bin: DataView,
    index: number,
    what: string
): { typeName: string; data: ArrayBufferView; count: number } {
    const accessor = json.accessors?.[index];
    if (!accessor) throw new Error(`accessor ${index}（${what}）不存在`);
    if (accessor.sparse) throw new Error(`${what} 使用了稀疏访问器，不支持`);
    if (accessor.bufferView === undefined) {
        throw new Error(`${what} 的 accessor 没有 bufferView，不支持`);
    }
    const typeName = COMPONENT_TYPES[accessor.componentType];
    if (!typeName) throw new Error(`${what} 的 componentType 未知`);
    const viewInfo = json.bufferViews?.[accessor.bufferView];
    if (!viewInfo) throw new Error(`${what} 的 bufferView 不存在`);
    const components = TYPE_COMPONENTS[accessor.type] ?? 1;
    const size = COMPONENT_SIZES[typeName];
    const tightStride = size * components;
    const stride = viewInfo.byteStride ?? tightStride;
    const base = (viewInfo.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const count = accessor.count * components;
    const out = createArray(typeName, count);
    const src = new Uint8Array(bin.buffer, bin.byteOffset + base);
    const dst = new Uint8Array(out.buffer, out.byteOffset);
    if (stride === tightStride) {
        dst.set(src.subarray(0, count * size));
    } else {
        for (let i = 0; i < accessor.count; i++) {
            dst.set(
                src.subarray(i * stride, i * stride + tightStride),
                i * tightStride
            );
        }
    }
    return { typeName, data: out, count };
}

function createArray(typeName: string, count: number): ArrayBufferView {
    switch (typeName) {
        case 'int8':
            return new Int8Array(count);
        case 'uint8':
            return new Uint8Array(count);
        case 'int16':
            return new Int16Array(count);
        case 'uint16':
            return new Uint16Array(count);
        case 'uint32':
            return new Uint32Array(count);
        default:
            return new Float32Array(count);
    }
}

function readAccessorAsFloat(
    json: GlbJson,
    bin: DataView,
    index: number,
    what: string
): Float32Array {
    const raw = readAccessorRaw(json, bin, index, what);
    const out = new Float32Array(raw.count);
    const data = raw.data;
    if (data instanceof Float32Array) {
        out.set(data);
        return out;
    }
    if (what === 'POSITION') {
        throw new Error('POSITION 不是 float32（量化位置），不支持');
    }
    const normalized = json.accessors?.[index]?.normalized === true;
    const max = NORMALIZED_MAX[raw.typeName] ?? 1;
    for (let i = 0; i < raw.count; i++) {
        const v = data[i] as number;
        out[i] = normalized ? Math.max(-1, v / max) : v;
    }
    return out;
}

function readAccessorUint32(
    json: GlbJson,
    bin: DataView,
    index: number
): Uint32Array {
    const raw = readAccessorRaw(json, bin, index, 'indices');
    const out = new Uint32Array(raw.count);
    for (let i = 0; i < raw.count; i++) {
        out[i] = raw.data[i] as number;
    }
    return out;
}

function sequentialIndices(count: number): Uint32Array {
    const out = new Uint32Array(count);
    for (let i = 0; i < count; i++) out[i] = i;
    return out;
}

function flipWinding(indices: Uint32Array): Uint32Array {
    const out = indices.slice();
    for (let i = 0; i + 2 < out.length; i += 3) {
        const t = out[i + 1];
        out[i + 1] = out[i + 2];
        out[i + 2] = t;
    }
    return out;
}

function concatFloat32(chunks: Float32Array[]): Float32Array {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Float32Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}

function concatUint32(chunks: Uint32Array[]): Uint32Array {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint32Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}

/** 按位置去重的面积加权平滑法线（同位置的缝顶点得到相同法线） */
function computeSmoothNormals(
    positions: Float32Array,
    indices: Uint32Array,
    vertexCount: number
): Float32Array {
    const normals = new Float32Array(vertexCount * 3);
    for (let i = 0; i + 2 < indices.length; i += 3) {
        const a = indices[i] * 3;
        const b = indices[i + 1] * 3;
        const c = indices[i + 2] * 3;
        const abx = positions[b] - positions[a];
        const aby = positions[b + 1] - positions[a + 1];
        const abz = positions[b + 2] - positions[a + 2];
        const acx = positions[c] - positions[a];
        const acy = positions[c + 1] - positions[a + 1];
        const acz = positions[c + 2] - positions[a + 2];
        // 叉积模长 = 2×面积，天然按面积加权
        const nx = aby * acz - abz * acy;
        const ny = abz * acx - abx * acz;
        const nz = abx * acy - aby * acx;
        for (const v of [a, b, c]) {
            normals[v] += nx;
            normals[v + 1] += ny;
            normals[v + 2] += nz;
        }
    }
    // 同位置顶点合并法线
    const byPosition = new Map<string, number[]>();
    for (let v = 0; v < vertexCount; v++) {
        const key = `${positions[v * 3]},${positions[v * 3 + 1]},${positions[v * 3 + 2]}`;
        let list = byPosition.get(key);
        if (!list) {
            list = [];
            byPosition.set(key, list);
        }
        list.push(v);
    }
    const merged = new Float32Array(vertexCount * 3);
    for (const list of byPosition.values()) {
        let nx = 0;
        let ny = 0;
        let nz = 0;
        for (const v of list) {
            nx += normals[v * 3];
            ny += normals[v * 3 + 1];
            nz += normals[v * 3 + 2];
        }
        for (const v of list) {
            merged[v * 3] = nx;
            merged[v * 3 + 1] = ny;
            merged[v * 3 + 2] = nz;
        }
    }
    for (let v = 0; v < vertexCount; v++) {
        const nx = merged[v * 3];
        const ny = merged[v * 3 + 1];
        const nz = merged[v * 3 + 2];
        const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (len > 0) {
            merged[v * 3] = nx / len;
            merged[v * 3 + 1] = ny / len;
            merged[v * 3 + 2] = nz / len;
        } else {
            merged[v * 3 + 2] = 1;
        }
    }
    return merged;
}

/**
 * glTF 规范 Y-up → 引擎 Z-up：绕 X 轴 +90°，(x, y, z) → (x, −z, y)。
 * 纯旋转（行列式 +1）：三角形环绕方向不变，法线同样旋转。
 */
function rotateYUpToZUp(positions: Float32Array, normals: Float32Array): void {
    for (let o = 0; o < positions.length; o += 3) {
        const py = positions[o + 1];
        const pz = positions[o + 2];
        positions[o + 1] = -pz;
        positions[o + 2] = py;
        const ny = normals[o + 1];
        const nz = normals[o + 2];
        normals[o + 1] = -nz;
        normals[o + 2] = ny;
    }
}

function identityMatrix(): Matrix4 {
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function matricesEqual(a: Matrix4, b: Matrix4): boolean {
    for (let i = 0; i < 16; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function multiplyMatrix(a: Matrix4, b: Matrix4): Matrix4 {
    const out = new Array<number>(16);
    for (let c = 0; c < 4; c++) {
        for (let r = 0; r < 4; r++) {
            out[c * 4 + r] =
                a[r] * b[c * 4] +
                a[4 + r] * b[c * 4 + 1] +
                a[8 + r] * b[c * 4 + 2] +
                a[12 + r] * b[c * 4 + 3];
        }
    }
    return out;
}

function composeTrs(node: GlbNode): Matrix4 {
    const t = node.translation ?? [0, 0, 0];
    const q = node.rotation ?? [0, 0, 0, 1];
    const s = node.scale ?? [1, 1, 1];
    const x = q[0];
    const y = q[1];
    const z = q[2];
    const w = q[3];
    const x2 = x + x;
    const y2 = y + y;
    const z2 = z + z;
    const xx = x * x2;
    const xy = x * y2;
    const xz = x * z2;
    const yy = y * y2;
    const yz = y * z2;
    const zz = z * z2;
    const wx = w * x2;
    const wy = w * y2;
    const wz = w * z2;

    return [
        (1 - (yy + zz)) * s[0],
        (xy + wz) * s[0],
        (xz - wy) * s[0],
        0,
        (xy - wz) * s[1],
        (1 - (xx + zz)) * s[1],
        (yz + wx) * s[1],
        0,
        (xz + wy) * s[2],
        (yz - wx) * s[2],
        (1 - (xx + yy)) * s[2],
        0,
        t[0],
        t[1],
        t[2],
        1
    ];
}

function matrixDeterminant(m: Matrix4): number {
    const a = m[0];
    const b = m[1];
    const c = m[2];
    const d = m[4];
    const e = m[5];
    const f = m[6];
    const g = m[8];
    const h = m[9];
    const i = m[10];
    return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
}

function applyMatrixToPositions(
    m: Matrix4,
    src: Float32Array,
    out: Float32Array
): void {
    const count = src.length / 3;
    for (let v = 0; v < count; v++) {
        const o = v * 3;
        const x = src[o];
        const y = src[o + 1];
        const z = src[o + 2];
        out[o] = m[0] * x + m[4] * y + m[8] * z + m[12];
        out[o + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
        out[o + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
    }
}

/**
 * 法线经余因子矩阵（= det × 逆转置）变换后归一化；镜像时再取反。
 * 余因子矩阵对缩放自动给出正确方向，无需单独归一化行列式。
 *
 * 注意余因子的行列下标：n'_i = Σ_j C[i][j]·n_j。此前 c_ij 实际算的是
 * C[j][i]（转置）——法线被逆旋转：卡车节点绕 Y 转 90°，位置正转、法线反转，
 * 两者差 180°，竖直面法线全部与几何反向（软件/硬件路径着色都错，源 GLB
 * 自身 100% 一致）。
 */
function applyCofactorToNormals(
    m: Matrix4,
    src: Float32Array,
    out: Float32Array,
    mirror: boolean
): void {
    // 真余因子 C[i][j] = (-1)^(i+j) × 划去第 i 行第 j 列的余子式（源矩阵列主序）
    const c00 = m[5] * m[10] - m[6] * m[9];
    const c01 = m[2] * m[9] - m[1] * m[10];
    const c02 = m[1] * m[6] - m[2] * m[5];
    const c10 = m[6] * m[8] - m[4] * m[10];
    const c11 = m[0] * m[10] - m[2] * m[8];
    const c12 = m[2] * m[4] - m[0] * m[6];
    const c20 = m[4] * m[9] - m[5] * m[8];
    const c21 = m[1] * m[8] - m[0] * m[9];
    const c22 = m[0] * m[5] - m[1] * m[4];
    const sign = mirror ? -1 : 1;
    const count = src.length / 3;
    for (let v = 0; v < count; v++) {
        const o = v * 3;
        const x = src[o];
        const y = src[o + 1];
        const z = src[o + 2];
        const nx = c00 * x + c01 * y + c02 * z;
        const ny = c10 * x + c11 * y + c12 * z;
        const nz = c20 * x + c21 * y + c22 * z;
        const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (len > 0) {
            out[o] = (sign * nx) / len;
            out[o + 1] = (sign * ny) / len;
            out[o + 2] = (sign * nz) / len;
        } else {
            out[o] = sign * x;
            out[o + 1] = sign * y;
            out[o + 2] = sign * z;
        }
    }
}
