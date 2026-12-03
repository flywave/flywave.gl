/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck — TSL-typed node graph (same convention as ViewRenderManager)
/**
 * 软件光栅（UE Nanite Rasterizer 移植，第一版）：
 *
 *   NaniteRasterizer.usf/.ush —— SetupTriangle：边函数、面积符号、bbox、透视校正深度；
 *                               像素中心覆盖（双符号，不剔背面）。
 *   NaniteWritePixel.ush     —— 可见性缓冲写入：fallback32 两遍（先 depth atomicMax，
 *                               再重放写 payload）；vec2u64/native64 单次 64 位原子
 *                               写的分支已按 capability 预留（three r187 无 vec2u
 *                               原子节点，到位后一行切换）。
 *   NaniteRasterBinning.usf  —— 暂未独立实现：按 (实例, 材质段) 一个 workgroup 循环
 *                               三角形（Nanite 三角形小，逐三角形 bbox 扫描即可；
 *                               binning 是调度优化，后续补）。
 *   NaniteDepthExport.usf    —— resolve 材质 depthNode 直接写回场景深度。
 *   NaniteShadeBinning.usf   —— 每材质一张全屏三角形读可见性缓冲重建三角形并着色
 *                               （光照暂为简化 lambert；UE ShadeCommon 移植待补）。
 *
 * payload 32 位：高 6 位 pipelineId，低 26 位 = 压实三角形偏移 + 1。
 * resolve：偏移反查压实索引 → 三顶点（共享顶点池绝对下标）；实例号 =
 * 偏移 / compactCapacity；材质段 = 偏移落在哪个 materialBase 区间。
 */

import {
    BufferGeometry,
    DataTexture,
    DoubleSide,
    Float32BufferAttribute,
    Matrix4,
    Mesh,
    MeshBasicNodeMaterial,
    Object3D,
    RGBAFormat,
    IndirectStorageBufferAttribute,
    StorageBufferAttribute,
    Vector2,
    Vector3,
    Vector4,
    type Node,
    type Texture,
    type WebGPURenderer
} from "three/webgpu";
import {
    Discard,
    Fn,
    If,
    Loop,
    PI,
    bitAnd,
    computeKernel,
    cross,
    log2,
    mix,
    pow,
    shiftRight,
    atomicAdd,
    atomicLoad,
    atomicMax,
    atomicStore,
    bitcast,
    dot,
    float,
    floor,
    instanceIndex,
    int,
    ivec2,
    mat4,
    max,
    min,
    normalize,
    positionGeometry,
    screenCoordinate,
    select,
    smoothstep,
    storage,
    texture,
    uint,
    uniform,
    sRGBTransferEOTF,
    sRGBTransferOETF,
    uvec2,
    vec2,
    vec3,
    vec4
} from "three/tsl";
import type { ComputeNode } from "three/webgpu";
import type { GpuCutPipeline } from "./NaniteCutPipeline";
import type { VisibilityWriteMode } from "./NaniteCapabilities";

type StorageNode = ReturnType<typeof storage>;

/** 1×1 白贴图（无 baseColor 贴图的材质用） */
function whiteTexture(): Texture {
    const data = new Uint8Array([255, 255, 255, 255]);
    const tex = new DataTexture(data, 1, 1, RGBAFormat);
    tex.needsUpdate = true;
    return tex;
}

// three r187 的 bitcast 代理只收 (value, targetType) 两参；输入类型由值节点推断
const floatBitsToUint = (value: Node): Node => bitcast(value, "uint");
const uintBitsToFloat = (value: Node): Node => bitcast(value, "float");

/** 边函数（UE SetupTriangle；定点是精度/性能优化，这里用浮点等价） */
function edgeFunction(a: Node, b: Node, p: Node): Node {
    return b.x
        .sub(a.x)
        .mul(p.y.sub(a.y))
        .sub(b.y.sub(a.y).mul(p.x.sub(a.x)));
}

/** 裁剪坐标 → 屏幕像素（WebGPU NDC y 向上、帧缓冲原点左上） */
function clipToScreen(clip: Node, viewport: Node): Node {
    const invW = float(1.0).div(clip.w);
    return vec2(
        clip.x.mul(invW).mul(0.5).add(0.5).mul(viewport.x),
        float(1.0).sub(clip.y.mul(invW).mul(0.5).add(0.5)).mul(viewport.y)
    );
}

/** storage（列主序 16 floats）→ mat4 */
export function mat4FromStorage(buffer: StorageNode, base: Node): Node {
    const col = (c: number): Node =>
        vec4(
            buffer.element(base.add(uint(c * 4))),
            buffer.element(base.add(uint(c * 4 + 1))),
            buffer.element(base.add(uint(c * 4 + 2))),
            buffer.element(base.add(uint(c * 4 + 3)))
        );
    return mat4(col(0), col(1), col(2), col(3));
}

function vertexPosition(positions: StorageNode, index: Node): Node {
    return vec3(
        positions.element(index.mul(uint(3))),
        positions.element(index.mul(uint(3)).add(uint(1))),
        positions.element(index.mul(uint(3)).add(uint(2)))
    );
}

function vertexNormal(normals: StorageNode | null, index: Node): Node {
    if (!normals) return vec3(0.0, 0.0, 1.0);
    return vec3(
        normals.element(index.mul(uint(3))),
        normals.element(index.mul(uint(3)).add(uint(1))),
        normals.element(index.mul(uint(3)).add(uint(2)))
    );
}

function vertexUv(uvs: StorageNode | null, index: Node): Node {
    if (!uvs) return vec2(0.0);
    return vec2(
        uvs.element(index.mul(uint(2))),
        uvs.element(index.mul(uint(2)).add(uint(1)))
    );
}

/**
 * 可见性缓冲（8B/像素：depth u32 + payload u32）。写入路径三态，布局不变。
 *
 * `fused = true` 时启用 64 位原子单遍写入（WebGPU 特性
 * `atomic-vec2u-min-max`，W3C 规范 GPUFeatureName）：每像素打包为
 * `vec2u(payload, depthBits)`（x=低 32 位，y=高 32 位；比较按 64 位整数值，
 * 深度位序单调 ⇒ 深度优先裁决），单次 `atomicMax` 替代 depth+payload 两遍。
 * 非融合布局不变（无该特性的浏览器回退两遍路径）。
 */
export class NaniteVisibilityBuffer {
    readonly mode: VisibilityWriteMode;
    readonly fused: boolean;
    readonly width: number;
    readonly height: number;
    readonly pixelCount: number;
    /** compute 阶段 atomic 写入（融合模式下不用——见 packedAtomic） */
    readonly depth: StorageNode;
    readonly payload: StorageNode;
    /** resolve 阶段只读（融合模式下 = packed 缓冲的 plain u32 视图，索引 ×2） */
    readonly depthRead: StorageNode;
    readonly payloadRead: StorageNode;
    readonly clearKernel: ComputeNode;
    /** 原始属性（读回/诊断用） */
    readonly depthAttribute: StorageBufferAttribute;
    readonly payloadAttribute: StorageBufferAttribute;
    /** 融合模式：每像素 [payload, depthBits] 交错的 u32 缓冲（2N 长度） */
    readonly packedAttribute: StorageBufferAttribute;
    /** 融合模式：`array<atomic<vec2u>>` 原子视图（N 元素，x=payload y=depth） */
    readonly packedAtomic: StorageNode;
    /** 融合模式：plain u32 视图（clear / prev 拷贝 / resolve 读） */
    readonly packedPlain: StorageNode;
    /** 融合模式：上一帧最终深度（prevPlain[i]，供光栅内核早期剔除 plain 读——
     *  packed 原子绑定与 plain 绑定不能同 bind group 共存，故独立缓冲） */
    readonly prevDepthAttribute: StorageBufferAttribute;
    readonly prevDepthPlain: StorageNode;
    readonly copyPrevKernel: ComputeNode | null;
    /**
     * 帧间乒乓：深度缓冲双倍长（cur 半区 + prev 半区），parity 翻转选择，
     * 无需 GPU→CPU→GPU 拷贝。0 = 前半是 cur；1 = 后半是 cur。
     */
    readonly parity = uniform(0, "uint");

    constructor(mode: VisibilityWriteMode, width: number, height: number, fused = false) {
        this.mode = mode;
        this.fused = fused;
        this.width = width;
        this.height = height;
        this.pixelCount = width * height;
        const depthAttr = new StorageBufferAttribute(this.pixelCount * 2, 1, Uint32Array);
        const payloadAttr = new StorageBufferAttribute(this.pixelCount * 2, 1, Uint32Array);
        this.depthAttribute = depthAttr;
        this.payloadAttribute = payloadAttr;
        this.depth = storage(depthAttr, "uint", this.pixelCount * 2).toAtomic();
        this.payload = storage(payloadAttr, "uint", this.pixelCount * 2).toAtomic();
        // resolve 只读视图：非融合 = 各自缓冲；融合 = packed 的 plain u32 视图
        // （depth 在 2i+1，payload 在 2i，消费方按 fused 调索引）
        this.depthRead = storage(depthAttr, "uint", this.pixelCount * 2).toReadOnly();
        this.payloadRead = storage(payloadAttr, "uint", this.pixelCount * 2).toReadOnly();
        if (fused) {
            this.packedAttribute = new StorageBufferAttribute(this.pixelCount * 2, 1, Uint32Array);
            // array<atomic<vec2u>>：x = payload（低 32 位），y = depthBits（高 32 位）
            this.packedAtomic = storage(this.packedAttribute, "uvec2", this.pixelCount).toAtomic();
            this.packedPlain = storage(this.packedAttribute, "uint", this.pixelCount * 2);
            this.prevDepthAttribute = new StorageBufferAttribute(this.pixelCount, 1, Uint32Array);
            this.prevDepthPlain = storage(this.prevDepthAttribute, "uint", this.pixelCount);
            // 融合模式清屏：packed 原子绑定与 plain 绑定不能同 bind group 共存，
            // 清屏只用 plain 视图写零（feature 只含 min/max，无 vec2u atomicStore）
            this.clearKernel = Fn(() => {
                const i = instanceIndex;
                If(i.lessThan(uint(this.pixelCount)), () => {
                    const idx = i.add(this.parity.mul(uint(this.pixelCount))).mul(uint(2));
                    this.packedPlain.element(idx).assign(uint(0));
                    this.packedPlain.element(idx.add(uint(1))).assign(uint(0));
                });
            })().compute(this.pixelCount);
            // 本帧栅格完成后把 cur 深度拷入 prevPlain（下一帧早期剔除 plain 读）
            this.copyPrevKernel = Fn(() => {
                const i = instanceIndex;
                If(i.lessThan(uint(this.pixelCount)), () => {
                    const cur = i.add(this.parity.mul(uint(this.pixelCount)));
                    this.prevDepthPlain.element(i).assign(
                        this.packedPlain.element(cur.mul(uint(2)).add(uint(1)))
                    );
                });
            })().compute(this.pixelCount);
        } else {
            this.packedAttribute = depthAttr; // 占位（融合路径不使用）
            this.packedAtomic = this.depth;
            this.packedPlain = this.depthRead;
            this.prevDepthAttribute = depthAttr;
            this.prevDepthPlain = this.depthRead;
            this.copyPrevKernel = null;
            this.clearKernel = Fn(() => {
                const i = instanceIndex;
                If(i.lessThan(uint(this.pixelCount)), () => {
                    const idx = i.add(this.parity.mul(uint(this.pixelCount)));
                    atomicStore(this.depth.element(idx), uint(0));
                    atomicStore(this.payload.element(idx), uint(0));
                });
            })().compute(this.pixelCount);
        }
    }

    /** cur 半区基址（本帧写入/resolve 读取） */
    curBase(): Node {
        return this.parity.mul(uint(this.pixelCount));
    }

    /** prev 半区基址（上一帧最终深度，早期剔除用） */
    prevBase(): Node {
        return uint(1).sub(this.parity).mul(uint(this.pixelCount));
    }

    /** 帧间翻转 cur/prev 槽位（在 clear 之前调用） */
    flip(): void {
        this.parity.value = 1 - this.parity.value;
    }

    /** 本帧最终深度（诊断读回用；cur 半区） */
    get curDepthAttributeView(): { attr: StorageBufferAttribute; offset: number } {
        return {
            attr: this.fused ? this.packedAttribute : this.depthAttribute,
            offset: this.parity.value * this.pixelCount * (this.fused ? 2 : 1)
        };
    }
}

/** 每 asset 共享的顶点 storage 镜像（页解码时同步 addUpdateRange） */
export interface NaniteVertexStorage {
    positions: StorageNode;
    normals: StorageNode | null;
    uvs: StorageNode | null;
}

/**
 * resolve 材质描述（UE NaniteShadeCommon 的属性解码输入）：与硬件材质同源
 * （NaniteMaterialFactory 的 meta.materials），包含 baseColor/normal/MR 贴图、
 * PBR 因子、alpha 模式（MASK → alphaCoverage mip fade）。
 */
export interface NaniteResolveMaterial {
    map: Texture | null;
    normalMap: Texture | null;
    metallicRoughnessMap: Texture | null;
    color: Vector4;
    metalness: number;
    roughness: number;
    /** glTF alphaMode；MASK 走 alphaCoverage（远处 mip 不消失） */
    alphaMode: "OPAQUE" | "MASK" | "BLEND";
    alphaCutoff: number;
    doubleSided: boolean;
}

/** 一帧的渲染参数 */
export interface NaniteRasterFrame {
    renderer: WebGPURenderer;
    instanceCount: number;
    viewProj: Matrix4;
    viewportWidth: number;
    viewportHeight: number;
    /** 每实例 RTE 世界矩阵（CPU 源数组，float × 16/实例，列主序）——
     * MVP 在 CPU f64 里预算：viewProj × RTE 模型。不得用 ECEF 的
     * matrixWorld 混乘重基视图（坐标系混乘 = 严禁项）。 */
    models: Float32Array;
}

/**
 * 单个 pipeline（割缓冲分块）的软光栅：消费本帧割结果（counter/compact），
 * 产出可见性缓冲并驱动该 pipeline 的 resolve（每材质一张全屏三角形）。
 */
export class NaniteSoftwareRaster {
    readonly pipelineId: number;

    private readonly m_pipeline: GpuCutPipeline;
    private readonly m_vis: NaniteVisibilityBuffer;
    private readonly m_vertex: NaniteVertexStorage;
    private readonly m_materials: NaniteResolveMaterial[];
    private readonly m_uViewProj = uniform(new Matrix4());
    private readonly m_uViewport = uniform(new Vector2(1, 1));
    private readonly m_uInstances = uniform(0, "uint");
    private readonly m_uCompactCapacity = uniform(1, "uint");
    /** 材质段基址/容量（构建期常量，kernel 内按材质展开；M 很小） */
    private readonly m_materialBase: Uint32Array;
    private readonly m_materialCapacity: Uint32Array;
    /** BLEND 材质段位掩码（bit m = 材质 m 是 BLEND；内核运行时按段测，透明段不进可见性缓冲） */
    private readonly m_uBlendMask = uniform(0, "uint");
    private readonly m_uSunDir = uniform(new Vector3(0.4, 0.3, 0.85).normalize());
    private readonly m_uSunColor = uniform(new Vector3(1.0, 0.95, 0.9));
    private readonly m_uAmbientColor = uniform(new Vector3(0.4, 0.45, 0.5));
    private readonly m_uCameraPos = uniform(new Vector3());
    private readonly m_depthKernel: ComputeNode | null;
    private readonly m_payloadKernel: ComputeNode | null;
    /** 融合模式：depth+payload 单遍 packed 原子内核（vis.fused 时替代上面两个） */
    private readonly m_fusedKernel: ComputeNode | null;
    /** 间接 dispatch 参数（args kernel 写入 [wg,1,1]）：按实际三角形数精确派发 */
    private readonly m_dispatchAttr: IndirectStorageBufferAttribute;
    private readonly m_dispatchKernel: ComputeNode;
    private readonly m_resolveMeshes: Mesh[] = [];
    /** 软光栅单 pipeline 实例上限（与割池分块 256 对齐） */
    private readonly m_maxRasterInstances = 256;
    /** 逐实例 MVP（CPU f64 预算，见 raster() 注释） */
    readonly m_mvpAttr = new StorageBufferAttribute(this.m_maxRasterInstances * 16, 1, Float32Array);
    private readonly m_mvp: ReturnType<typeof storage>;
    /** 光栅诊断计数器 [0]=跑到的线程 [1]=w≤0 [2]=bbox空 [3]=area退化
     *  [4]=写入像素数 [5]=≥1像素的三角形 [6]=total读取值（回读诊断用） */
    readonly debugAttr = new StorageBufferAttribute(8, 1, Uint32Array);
    private readonly m_debug: ReturnType<typeof storage>;
    private readonly m_debugKernel: ComputeNode;

    constructor(
        pipeline: GpuCutPipeline,
        vis: NaniteVisibilityBuffer,
        vertex: NaniteVertexStorage,
        materials: NaniteResolveMaterial[],
        pipelineId: number
    ) {
        this.m_pipeline = pipeline;
        this.m_vis = vis;
        this.m_vertex = vertex;
        this.m_materials = materials;
        this.pipelineId = pipelineId;
        // 段表必须用全局压实区间（与割内核写入同源）：单实例表在多实例下全部
        // 错位，materialHit 全灭（软件路径不可见树根因，见 GpuCutPipeline 构造器）
        this.m_materialBase = pipeline.data.globalMaterialBase;
        this.m_materialCapacity = pipeline.data.globalMaterialCapacity;
        let blendMask = 0;
        for (let m = 0; m < materials.length && m < 32; m++) {
            if (materials[m]?.alphaMode === "BLEND") {
                blendMask |= 1 << m;
            }
        }
        this.m_uBlendMask.value = blendMask;
        // m_debug 必须先于 kernel 构建赋值（buildRasterKernel 闭包引用它）
        this.m_debug = storage(this.debugAttr, "uint", 8).toAtomic();
        this.m_mvp = storage(this.m_mvpAttr, "float", 16 * this.m_maxRasterInstances);
        // 融合模式：单遍 packed 原子内核替代 depth+payload 两遍
        this.m_depthKernel = this.m_vis.fused ? null : this.buildRasterKernel("depth");
        this.m_payloadKernel = this.m_vis.fused ? null : this.buildRasterKernel("payload");
        this.m_fusedKernel = this.m_vis.fused ? this.buildRasterKernel("fused") : null;
        this.m_dispatchAttr = new IndirectStorageBufferAttribute(4, 1, Uint32Array);
        this.m_dispatchKernel = this.buildDispatchKernel();
        this.m_debugKernel = Fn(() => {
            const i = instanceIndex;
            If(i.lessThan(uint(8)), () => {
                atomicStore(this.m_debug.element(i), uint(0));
            });
        })().compute(8);
        this.buildResolveMeshes();
    }

    /** 本帧：uniforms + CPU f64 逐实例 MVP + 提交光栅 kernel（depth → payload 两遍） */
    raster(frame: NaniteRasterFrame): void {
        this.m_uInstances.value = frame.instanceCount;
        this.m_uCompactCapacity.value = this.m_pipeline.data.globalCompactCapacity;
        this.m_uViewport.value.set(frame.viewportWidth, frame.viewportHeight);
        // RTE 相机恒在原点
        this.m_uCameraPos.value.set(0, 0, 0);
        // 逐实例 MVP = viewProj × RTE 模型矩阵，在 CPU（JS f64）里完成乘法——
        // 与内核原式等价，但 ECEF/RTE 混乘的抵消在 f64 里消化。两个输入必须
        // 同坐标系（重基视图 × RTE 模型），混乘 ECEF matrixWorld 是严禁项。
        const mvp = this.m_mvpAttr.array as Float32Array;
        const vp = frame.viewProj.elements;
        const models = frame.models;
        const cap = this.m_maxRasterInstances;
        const n = Math.min(frame.instanceCount, cap);
        for (let i = 0; i < n; i++) {
            const mb = models;
            const ob = i * 16;
            const m0 = mb[ob], m1 = mb[ob + 1], m2 = mb[ob + 2], m3 = mb[ob + 3];
            const m4 = mb[ob + 4], m5 = mb[ob + 5], m6 = mb[ob + 6], m7 = mb[ob + 7];
            const m8 = mb[ob + 8], m9 = mb[ob + 9], m10 = mb[ob + 10], m11 = mb[ob + 11];
            const m12 = mb[ob + 12], m13 = mb[ob + 13], m14 = mb[ob + 14], m15 = mb[ob + 15];
            // 列主序 × 列主序（MVP = VP × M）
            for (let col = 0; col < 4; col++) {
                const a0 = vp[col], a1 = vp[col + 4], a2 = vp[col + 8], a3 = vp[col + 12];
                mvp[ob + col] = a0 * m0 + a1 * m1 + a2 * m2 + a3 * m3;
                mvp[ob + col + 4] = a0 * m4 + a1 * m5 + a2 * m6 + a3 * m7;
                mvp[ob + col + 8] = a0 * m8 + a1 * m9 + a2 * m10 + a3 * m11;
                mvp[ob + col + 12] = a0 * m12 + a1 * m13 + a2 * m14 + a3 * m15;
            }
        }
        this.m_mvpAttr.needsUpdate = true;
        // args kernel 先在 GPU 侧累计本帧可见三角形总数（NaniteRasterBinning 简化）；
        // 光栅线程 = 压实区平铺三角形下标，超出 total 的线程立即退出。
        // WebGPU 单维 workgroup 上限 65535：超出部分折到 y 维（instanceIndex 线性展开）。
        const r = frame.renderer as unknown as {
            compute(node: ComputeNode, dispatchSize?: number | number[]): void;
        };
        r.compute(this.m_pipeline.rasterArgsKernel);
        // dispatch 参数由 dispatchKernel 写入（wg = ceil(total/64)+1）
        r.compute(this.m_dispatchKernel);
        r.compute(this.m_debugKernel);
        if (this.m_fusedKernel) {
            // 单遍：packed vec2u 原子 max（深度+载荷一次写入），随后把 cur 深度
            // 拷入 prevPlain（下一帧早期剔除 plain 读）
            r.compute(this.m_fusedKernel, this.m_dispatchAttr);
            r.compute(this.m_vis.copyPrevKernel!);
        } else {
            r.compute(this.m_depthKernel!, this.m_dispatchAttr);
            r.compute(this.m_payloadKernel!, this.m_dispatchAttr);
        }
    }

    /** resolve 全屏三角形加入场景（可见性由 renderer 每帧切换） */
    addToScene(scene: Object3D): void {
        for (const mesh of this.m_resolveMeshes) {
            if (mesh.parent !== scene) scene.add(mesh);
        }
    }

    get resolveMeshes(): Mesh[] {
        return this.m_resolveMeshes;
    }

    /** 光照（RTE 世界）：太阳方向/颜色、环境光颜色、相机位置 */
    setLighting(sunDir: Vector3, sunColor: Vector3, ambientColor: Vector3): void {
        this.m_uSunDir.value.copy(sunDir).normalize();
        this.m_uSunColor.value.copy(sunColor);
        this.m_uAmbientColor.value.copy(ambientColor);
    }

    // ---------------- 光栅 kernel ----------------

    /**
     * 单线程 kernel：args[3]（本帧三角形总数）→ 间接 dispatch 参数
     * [ceil(total/64)+1, 1, 1]（total ≤ 4.19M 保证 wg ≤ 65535）。
     */
    private buildDispatchKernel(): ComputeNode {
        const rasterArgs = this.m_pipeline.rasterArgsNode;
        const dispatch = storage(this.m_dispatchAttr, "uint", 4).toAtomic();
        return Fn(() => {
            If(instanceIndex.equal(uint(0)), () => {
                const total = atomicLoad(rasterArgs.element(uint(3)));
                // 单维 workgroup 上限 65535：超出折到 y 维（instanceIndex 线性展开）
                const wg = max(total.div(uint(64)).add(uint(1)), uint(1));
                atomicStore(dispatch.element(uint(0)), min(wg, uint(65535)));
                // ceil(wg / 65535)：余数也要一个 workgroup
                atomicStore(dispatch.element(uint(1)), wg.add(uint(65534)).div(uint(65535)));
                atomicStore(dispatch.element(uint(2)), uint(1));
            });
        })().compute(1);
    }


    /**
     * SetupTriangle + 覆盖测试 + 透视校正深度 + WritePixel（按 pass 分流）。
     * 每线程 1 个三角形：线程号 = 各材质段三角形拼接序号。压实区按材质分段
     * （硬件走每材质间接绘制），线程必须先按段定位 (material, offset)——不能
     * 把 compact 当连续三角形数组读（段间有未写零槽，读出 (0,0,0) 退化三角）。
     * dispatch = Σ counter[m]/3（rasterArgs[3]），线程按本帧 total 早退。
     */
    private buildRasterKernel(pass: "depth" | "payload" | "fused"): ComputeNode {
        const compact = this.m_pipeline.compactNode;
        const positions = this.m_vertex.positions;
        // fused：visDepth 绑定 = packed vec2u 原子视图（x=payload y=depth）
        const visDepth = pass === "fused" ? this.m_vis.packedAtomic : this.m_vis.depth;
        const visPayload = this.m_vis.payload;
        const uViewport = this.m_uViewport;
        const rasterArgs = this.m_pipeline.rasterArgsNode;
        const counter = this.m_pipeline.counterNode;
        const uints = this.m_pipeline.uintsNode;
        const uMaterialBase = this.m_pipeline.materialBaseOffset;
        const materialCount = this.m_pipeline.materialCountValue;
        const pipelineId = this.pipelineId;
        const vis = this.m_vis;
        const pixelCount = uint(vis.pixelCount);

        return Fn(() => {
            const tri = instanceIndex;
            const total = atomicLoad(rasterArgs.element(uint(3))).toVar();
            // 诊断计数（仅 depth pass 记账）：[0]=进入线程 [1]=w>0 [2]=bbox 有效
            // [3]=area 有效 [4]=写入像素 [5]=≥1像素三角形 [6]=bbox 扫描像素数
            const dbg = pass === "payload" ? null : this.m_debug;
            const dbgAdd = (slot: number, value?: Node): void => {
                if (dbg) atomicAdd(dbg.element(uint(slot)), value === undefined ? uint(1) : value);
            };
            If(tri.lessThan(total), () => {
                dbgAdd(0);
                // 段定位：rem 逐段减去 counter[m]/3，命中段取 materialBase[m] + rem*3。
                // BLEND 段不进可见性缓冲（UE 语义：透明不在软光栅里）——命中 BLEND 的
                // 线程记 segFound=2 退出，由硬件透明回退段绘制（NaniteRenderer）。
                // 位掩码随 Loop 每迭代右移一位（bit0 = 材质 ms），避开 shiftLeft。
                const rem = tri.toVar();
                const segFound = uint(0).toVar();
                const segOff = uint(0).toVar();
                const blendMask = this.m_uBlendMask.toVar();
                Loop({ name: "ms", end: uint(materialCount) }, ({ ms }) => {
                    const segTris = atomicLoad(counter.element(ms)).div(uint(3));
                    If(
                        rem.lessThan(segTris).and(segFound.equal(uint(0))),
                        () => {
                            If(blendMask.bitAnd(uint(1)).notEqual(uint(0)), () => {
                                segFound.assign(uint(2));
                            }).Else(() => {
                                segFound.assign(uint(1));
                                segOff.assign(
                                    uints
                                        .element(uint(uMaterialBase).add(ms))
                                        .add(rem.mul(uint(3)))
                                );
                            });
                        }
                    );
                    If(segFound.equal(uint(0)), () => {
                        rem.assign(rem.sub(segTris));
                    });
                    blendMask.assign(blendMask.shiftRight(uint(1)));
                });
                If(segFound.equal(uint(1)), () => {
                const o = segOff.toVar();
                // 全局压实 + 打包索引（高 8 位实例号 / 低 24 位顶点号）
                const packed0 = compact.element(o).toVar();
                const inst = packed0.shiftRight(uint(24)).toVar();
                // cur/prev 半区基址（parity 乒乓）
                const curBase = vis.parity.mul(pixelCount).toVar();
                const prevBase = uint(1).sub(vis.parity).mul(pixelCount).toVar();
                const mvp = mat4FromStorage(this.m_mvp, inst.mul(uint(16)));
                const mask24 = uint(0xffffff);
                const i0 = packed0.bitAnd(mask24);
                const i1 = compact.element(o.add(uint(1))).bitAnd(mask24);
                const i2 = compact.element(o.add(uint(2))).bitAnd(mask24);
                // MVP 已在 CPU f64 预算（raster()）——避免 ECEF 量级 f32 相乘抵消
                const c0 = mvp.mul(vec4(vertexPosition(positions, i0), 1.0));
                const c1 = mvp.mul(vec4(vertexPosition(positions, i1), 1.0));
                const c2 = mvp.mul(vec4(vertexPosition(positions, i2), 1.0));
                If(
                    c0.w
                        .greaterThan(0.0)
                        .and(c1.w.greaterThan(0.0))
                        .and(c2.w.greaterThan(0.0)),
                    () => {
                        dbgAdd(1);
                        const s0 = clipToScreen(c0, uViewport);
                        const s1 = clipToScreen(c1, uViewport);
                        const s2 = clipToScreen(c2, uViewport);
                        const z0 = c0.z.div(c0.w);
                        const z1 = c1.z.div(c1.w);
                        const z2 = c2.z.div(c2.w);
                        // 保守 bbox：仅钳到视口（不截断大三角形——63 钳制曾截掉树冠）
                        const minX = max(floor(min(min(s0.x, s1.x), s2.x)), 0.0).toVar();
                        const maxX = min(
                            floor(max(max(s0.x, s1.x), s2.x)),
                            uViewport.x.sub(1.0)
                        ).toVar();
                        const minY = max(floor(min(min(s0.y, s1.y), s2.y)), 0.0).toVar();
                        const maxY = min(
                            floor(max(max(s0.y, s1.y), s2.y)),
                            uViewport.y.sub(1.0)
                        ).toVar();
                        // 早期剔除：三角形最近点仍在上一帧 bbox 采样到的最远表面
                        // 之后（reversed depth：z 大 = 近）→ 整三角形跳过（UE 深度桶同族）
                        const triNearest = max(max(z0, z1), z2);
                        // prev 与 cur 是同一底层缓冲：prev 读取必须走 atomicLoad，
                        // 避免 read-write 与 read-only 同 pass 双绑（WebGPU 禁止）。
                        // fused：prev 深度在独立 prevPlain 缓冲（packed 原子绑定
                        // 与 plain 绑定不能同 bind group 共存），plain 读、无偏移。
                        const prevAt = (pt: Node): Node =>
                            pass === "fused"
                                ? this.m_vis.prevDepthPlain.element(
                                      pt.y.mul(uint(uViewport.x)).add(pt.x)
                                  )
                                : atomicLoad(
                                      visDepth.element(prevBase.add(pt.y.mul(uint(uViewport.x)).add(pt.x)))
                                  );
                        const s00 = vec2(minX, minY);
                        const s10 = vec2(maxX, minY);
                        const s01 = vec2(minX, maxY);
                        const s11 = vec2(maxX, maxY);
                        const sc = vec2(
                            minX.add(maxX).mul(0.5),
                            minY.add(maxY).mul(0.5)
                        );
                        const minPrev = min(
                            min(prevAt(s00), prevAt(s10)),
                            min(
                                min(prevAt(s01), prevAt(s11)),
                                prevAt(sc)
                            )
                        ).toVar();
                        // 3% 相对偏置：同深度带的叶片/邻叶浮点抖动不误剔
                        const occluded = triNearest.lessThan(minPrev.mul(0.97));
                        If(
                            minX.lessThanEqual(maxX).and(minY.lessThanEqual(maxY)),
                            () => {
                                dbgAdd(2);
                                dbgAdd(
                                    6,
                                    uint(
                                        floor(
                                            maxX
                                                .sub(minX)
                                                .add(1.0)
                                                .max(0.0)
                                                .mul(maxY.sub(minY).add(1.0).max(0.0))
                                        )
                                    )
                                );
                                const area = edgeFunction(s0, s1, s2);
                                If(area.abs().greaterThan(1e-9), () => {
                                    dbgAdd(3);
                                    const wrote = uint(0).toVar();
                                    Loop(
                                        {
                                            name: "py",
                                            start: uint(minY),
                                            end: uint(maxY).add(uint(1)),
                                            type: "uint"
                                        },
                                        ({ py }) => {
                                            Loop(
                                                {
                                                    name: "px",
                                                    start: uint(minX),
                                                    end: uint(maxX).add(uint(1)),
                                                    type: "uint"
                                                },
                                                ({ px }) => {
                                                    const p = vec2(
                                                        float(px).add(0.5),
                                                        float(py).add(0.5)
                                                    );
                                                    // 边函数屏幕线性 ⇒ 像素矩形角点 min/max =
                                                    // 中心值 ∓ (|ex|+|ey|)/2（ex/ey 为边向量分量；
                                                    // 精确，免 12 次角点求值）
                                                    const e01 = s1.sub(s0);
                                                    const e12 = s2.sub(s1);
                                                    const e20 = s0.sub(s2);
                                                    const e0 = edgeFunction(s0, s1, p);
                                                    const e1 = edgeFunction(s1, s2, p);
                                                    const e2 = edgeFunction(s2, s0, p);
                                                    const g0 = e01.x.abs().add(e01.y.abs()).mul(0.5);
                                                    const g1 = e12.x.abs().add(e12.y.abs()).mul(0.5);
                                                    const g2 = e20.x.abs().add(e20.y.abs()).mul(0.5);
                                                    const minE0 = e0.sub(g0);
                                                    const maxE0 = e0.add(g0);
                                                    const minE1 = e1.sub(g1);
                                                    const maxE1 = e1.add(g1);
                                                    const minE2 = e2.sub(g2);
                                                    const maxE2 = e2.add(g2);
                                                    // 保守覆盖（UE SoftwareRasterizer 同款）：像素方块与三角形
                                                    // 有交集即覆盖——只要没有任何一条边的整个方块都在外侧
                                                    // （maxE≥0 一侧），就保留。之前写成"整块在三角形内"
                                                    // （minE≥0）会把所有边缘像素拒掉 → 覆盖率仅 ~6%。
                                                    const covered = maxE0
                                                        .greaterThanEqual(0.0)
                                                        .and(maxE1.greaterThanEqual(0.0))
                                                        .and(maxE2.greaterThanEqual(0.0))
                                                        .or(
                                                            minE0
                                                                .lessThanEqual(0.0)
                                                                .and(minE1.lessThanEqual(0.0))
                                                                .and(minE2.lessThanEqual(0.0))
                                                        );
                                                    const straddle = minE0
                                                        .lessThanEqual(0.0)
                                                        .and(maxE0.greaterThanEqual(0.0))
                                                        .and(minE1.lessThanEqual(0.0))
                                                        .and(maxE1.greaterThanEqual(0.0))
                                                        .and(minE2.lessThanEqual(0.0))
                                                        .and(maxE2.greaterThanEqual(0.0));
                                                    const inside = covered.or(straddle);
                                                    If(inside, () => {
                                                        // 重心 clamp（亚像素三角形允许中心在外）
                                                        const b0 = e0
                                                            .div(area)
                                                            .clamp(0.0, 1.0)
                                                            .toVar();
                                                        const b1 = e1
                                                            .div(area)
                                                            .clamp(0.0, 1.0)
                                                            .toVar();
                                                        const b2 = e2
                                                            .div(area)
                                                            .clamp(0.0, 1.0)
                                                            .toVar();
                                                        // 深度 = 屏幕重心系数对 NDC z（z/w，屏幕线性量）
                                                        // 的线性插值——此前再做透视校正除以 invW 等于把
                                                        // w 除两遍，全屏深度恒 ≈0.5 与距离无关（reversed
                                                        // 投影下树永远输给地形 z，整片被吞的根因）
                                                        const z = b0
                                                            .mul(z0)
                                                            .add(b1.mul(z1))
                                                            .add(b2.mul(z2));
                                                        const pixelIndex = curBase.add(
                                                            py.mul(uint(uViewport.x)).add(px)
                                                        );
                                                        const depthBits = floatBitsToUint(z);
                                                        if (pass === "depth") {
                                                            atomicMax(
                                                                visDepth.element(pixelIndex),
                                                                depthBits
                                                            );
                                                            dbgAdd(4);
                                                            wrote.add(1);
                                                        } else if (pass === "fused") {
                                                            // vec2u(x=payload 低 32 位,
                                                            // y=depthBits 高 32 位)：64 位值
                                                            // 语义 max = 深度优先裁决，深度
                                                            // 同分时取更大 payload（无差别）。
                                                            // 单次原子替代 depth+payload 两遍。
                                                            atomicMax(
                                                                visDepth.element(pixelIndex),
                                                                uvec2(
                                                                    o
                                                                        .add(uint(1))
                                                                        .add(uint(pipelineId << 26)),
                                                                    depthBits
                                                                )
                                                            );
                                                            dbgAdd(4);
                                                            wrote.add(1);
                                                        } else {
                                                            If(
                                                                atomicLoad(
                                                                    visDepth.element(pixelIndex)
                                                                ).equal(depthBits),
                                                                () => {
                                                                    atomicStore(
                                                                        visPayload.element(
                                                                            pixelIndex
                                                                        ),
                                                                        o.add(uint(1)).add(
                                                                            uint(pipelineId << 26)
                                                                        )
                                                                    );
                                                                }
                                                            );
                                                        }
                                                    });
                                                }
                                            );
                                        }
                                    );
                                    If(wrote.greaterThan(0), () => {
                                        dbgAdd(5);
                                    });
                                });
                            });
                        });
                    });
                    }
                );
        })().computeKernel([64, 1, 1]);
    }

    // ---------------- resolve ----------------

    /** 像素下标（depthNode / colorNode 共用表达式） */
    private pixelIndex(): Node {
        const x = int(floor(screenCoordinate.x));
        const y = int(floor(screenCoordinate.y));
        return uint(y)
            .mul(uint(this.m_uViewport.x))
            .add(uint(x));
    }

    private buildResolveMeshes(): void {
        if (this.m_resolveMeshes.length > 0) return;
        const M = this.m_pipeline.materialCountValue;
        const compact = this.m_pipeline.compactNode;
        const models = this.m_pipeline.modelsNode;
        const positions = this.m_vertex.positions;
        const normals = this.m_vertex.normals;
        const uvs = this.m_vertex.uvs;
        const vis = this.m_vis;
        const visDepth = vis.fused ? vis.packedPlain : vis.depthRead;
        const visPayload = vis.fused ? vis.packedPlain : vis.payloadRead;
        // cur 半区基址节点（引用共享 parity uniform，运行时取值）
        const visCurBase = vis.parity.mul(uint(vis.pixelCount));
        // fused：每像素对占 2 槽（payload 在 2i、depth 在 2i+1），resolve 索引 ×2
        const resolveIdxBase = vis.fused
            ? this.pixelIndex().add(visCurBase).mul(uint(2))
            : this.pixelIndex().add(visCurBase);
        const uViewport = this.m_uViewport;
        const uViewProj = this.m_uViewProj;
        const uSunDir = this.m_uSunDir;
        const uSunColor = this.m_uSunColor;
        const uAmbientColor = this.m_uAmbientColor;
        const uCameraPos = this.m_uCameraPos;
        const pipelineId = this.pipelineId;
        const geometry = new BufferGeometry();
        geometry.setAttribute(
            "position",
            new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3)
        );
        for (let m = 0; m < M; m++) {
            const definition = this.m_materials[m];
            // BLEND 不建 resolve 段：raster 已跳过其三角形，可见性缓冲不会有该段
            // 像素（透明由硬件回退段绘制，UE 语义）
            if (definition?.alphaMode === "BLEND") continue;
            const baseTexture = definition?.map ?? whiteTexture();
            const normalTexture = definition?.normalMap ?? null;
            const mrTexture = definition?.metallicRoughnessMap ?? null;
            const uBaseColor = uniform(
                definition?.color ?? new Vector4(1, 1, 1, 1)
            );
            const uRoughness = uniform(definition?.roughness ?? 0.8);
            const uMetalness = uniform(definition?.metalness ?? 0.0);
            const material = new MeshBasicNodeMaterial({
                depthTest: true,
                depthWrite: true,
                side: DoubleSide
            });
            material.name = `nanite-resolve-${m}`;
            // 全屏三角形：顶点直接输出裁剪坐标
            material.vertexNode = vec4(positionGeometry.xy, 0.0, 1.0);
            // 深度直出可见性缓冲的 NDC z：reversed 深度缓冲（reversedDepthBuffer）
            // 下硬件比较 GreaterEqual（大=近），与割投影同一 convention，直出即可
            material.depthNode = uintBitsToFloat(
                visDepth.element(resolveIdxBase.add(vis.fused ? uint(1) : uint(0)))
            );
            material.colorNode = Fn(() => {
                const idx = resolveIdxBase;
                const payload = visPayload.element(idx);
                const id = payload.div(uint(1 << 26));
                const offset = payload.sub(id.mul(uint(1 << 26))).sub(uint(1));
                // offset 是全局压实偏移（含实例基址 inst*compactCapacity）：
                // 实例内局部偏移 = offset - inst*CC；材质段区间按局部偏移判断
                // 全局压实：offset 即全局压实位置；实例号从打包索引值解包
                const inst = compact.element(offset).shiftRight(uint(24));
                const baseM = uint(this.m_materialBase[m]);
                const capM = uint(this.m_materialCapacity[m]);
                const materialHit = offset
                    .greaterThanEqual(baseM)
                    .and(offset.lessThan(baseM.add(capM)));
                Discard(
                    payload
                        .equal(uint(0))
                        .or(id.notEqual(uint(pipelineId)))
                        .or(materialHit.not())
                );
                // 三个顶点（共享顶点池绝对下标）→ 世界坐标 → 裁剪坐标 → 屏幕
                // 打包索引必须先剥实例位（低 24 位 = arena 全局槽位）——直接
                // 用打包值读属性存储，inst≥1 的树全部越界（WebGPU OOB 返回 0）
                // → UV/法线垃圾 → 颜色噪点团（近景树叶平坦噪点的根因；光栅
                // 内核有 mask24 而此处漏了）
                const mask24 = uint(0xffffff);
                const v0 = compact.element(offset).bitAnd(mask24);
                const v1 = compact.element(offset.add(uint(1))).bitAnd(mask24);
                const v2 = compact.element(offset.add(uint(2))).bitAnd(mask24);
                const model = mat4FromStorage(models, inst.mul(uint(16)));
                const p0 = model.mul(vec4(vertexPosition(positions, v0), 1.0));
                const p1 = model.mul(vec4(vertexPosition(positions, v1), 1.0));
                const p2 = model.mul(vec4(vertexPosition(positions, v2), 1.0));
                const c0 = uViewProj.mul(p0);
                const c1 = uViewProj.mul(p1);
                const c2 = uViewProj.mul(p2);
                const s0 = clipToScreen(c0, uViewport);
                const s1 = clipToScreen(c1, uViewport);
                const s2 = clipToScreen(c2, uViewport);
                const area = edgeFunction(s0, s1, s2);
                const p = screenCoordinate.xy;
                // 保守光栅化允许像素中心落在三角形外（亚像素三角形），重心会外推
                // 爆炸：clamp 到 [0,1] 再归一化（UE NaniteShadeCommon 同样 clamp）
                const safeArea = select(area, float(1e-6), area.abs().lessThan(1e-6));
                const b0raw = edgeFunction(s0, s1, p).div(safeArea).clamp(0.0, 1.0).toVar();
                const b1raw = edgeFunction(s1, s2, p).div(safeArea).clamp(0.0, 1.0).toVar();
                const b2raw = edgeFunction(s2, s0, p).div(safeArea).clamp(0.0, 1.0).toVar();
                const bsum = b0raw.add(b1raw).add(b2raw).max(1e-6);
                const b0 = b0raw.div(bsum);
                const b1 = b1raw.div(bsum);
                const b2 = b2raw.div(bsum);
                const w0 = b0.div(c0.w.max(1e-6));
                const w1 = b1.div(c1.w.max(1e-6));
                const w2 = b2.div(c2.w.max(1e-6));
                const invW = w0.add(w1).add(w2).max(1e-6);
                const worldPos = w0
                    .mul(p0.xyz)
                    .add(w1.mul(p1.xyz))
                    .add(w2.mul(p2.xyz))
                    .div(invW);
                const normalLocal = normalize(
                    w0.mul(vertexNormal(normals, v0))
                        .add(w1.mul(vertexNormal(normals, v1)))
                        .add(w2.mul(vertexNormal(normals, v2)))
                );
                // 世界法线：model 含非均匀缩放时需用逆转置；实例缩放是均匀的，直接 mat3
                let normalWorld = normalize(model.mul(vec4(normalLocal, 0.0)).xyz);
                // 双面材质：背面翻转法线（绕序由屏幕空间叉积符号判定）
                if (definition.doubleSided) {
                    const facing = edgeFunction(s0, s1, s2).greaterThan(0.0);
                    normalWorld = normalize(
                        select(normalWorld.negate(), normalWorld, facing)
                    );
                }
                const uvInterp = w0
                    .mul(vertexUv(uvs, v0))
                    .add(w1.mul(vertexUv(uvs, v1)))
                    .add(w2.mul(vertexUv(uvs, v2)))
                    .div(invW);
                // ---- 属性解码（UE NaniteShadeCommon）----
                // baseTex 是 sRGB 纹理：必须 EOTF 线性化后再进光照——直接当线性
                // 用 = albedo 提亮 ~2.2γ，输出又被 sRGB 编码 = 双重提亮（树叶发白）
                const baseTex = texture(baseTexture, uvInterp);
                // EOTF 只作用 RGB（gltf 的 alpha 通道不做 sRGB 转换）
                const baseTexLinear = vec4(sRGBTransferEOTF(baseTex.rgb), baseTex.a);
                let albedo = baseTexLinear.rgb.mul(uBaseColor.rgb);
                let alpha = baseTexLinear.a.mul(uBaseColor.a);
                let roughness = uRoughness;
                let metalness = uMetalness;
                if (mrTexture) {
                    const mr = texture(mrTexture, uvInterp);
                    roughness = mr.g.mul(uRoughness);
                    metalness = mr.b.mul(uMetalness);
                }
                // alphaCoverage（UE bDoScaleMipsForAlphaCoverage 的运行时等价）：
                // 采样 mip 越高、平均 alpha 越低 → 阈值随 mip 衰减，远处不消失
                if (definition.alphaMode === "MASK") {
                    // 解析 mip 级别（UE GetMaterialTextureDensities 同款）：
                    // 屏幕面积/UV 面积比 → 每纹素像素数。fwidth 在 Discard 后不可用
                    // （非一致控制流），用三角形屏幕面积与 UV 面积之比代替。
                    // map.image 在纹理异步加载完成前是 null——此处每次材质 setup 都会
                    // 执行，无守卫时抛 TypeError 且管线永不编译（软光栅整树不可见根因，
                    // 错误日志实测）。回退 1024；图像就绪后 setup 重跑自动取到真值。
                    const mapImage = definition.map?.image as { width?: number; height?: number } | null;
                    const texSize = mapImage
                        ? Math.max(mapImage.width ?? 1024, mapImage.height ?? 1024)
                        : 1024;
                    const screenArea = area.abs().mul(0.5).max(1e-6);
                    const uvArea = cross(
                        vec3(vertexUv(uvs, v1).sub(vertexUv(uvs, v0)), 0.0),
                        vec3(vertexUv(uvs, v2).sub(vertexUv(uvs, v0)), 0.0)
                    ).z.abs().mul(0.5).max(1e-9);
                    // texels per pixel = sqrt(uvArea × texSize² / screenArea)
                    const texelsPerPixel = uvArea
                        .mul(float(texSize * texSize))
                        .div(screenArea)
                        .sqrt();
                    // ⚠ mip 级乘 texSize 是刻意保留的覆盖率补偿：UE 依赖纹理导入
                    // 期 bDoScaleMipsForAlphaCoverage（各 mip alpha 预缩放保覆盖率）
                    // + 固定阈值；我们的纹理无该预处理（mip alpha 均值随层级衰减），
                    // 高估 mip 级 → decay 恒 1 → 阈值降到 0.1×cutoff 补偿覆盖率。
                    // 若按 UE 原文 log2(texelsPerPixel) 固定阈值，整树丢叶（实测）。
                    // 正解 = 构建链 dilate 阶段做 alpha mip 缩放（待办）。
                    const mipLevel = log2(max(texelsPerPixel, float(1)).mul(float(texSize)));
                    const fade = smoothstep(float(1), float(5), mipLevel);
                    const threshold = float(definition.alphaCutoff).mul(
                        max(float(1).sub(fade), float(0.1))
                    );
                    Discard(alpha.lessThan(threshold));
                }
                // 法线贴图：TBN 由几何法线 + UV 导数构造（无切线属性）
                if (normalTexture) {
                    // 切线由三角形的 UV/位置差解析构造（无 fwidth）：
                    // T = (dp1*du2 - dp2*du1) / det，B = (dp2*dv1 - dp1*dv2) / det
                    const nTex = texture(normalTexture, uvInterp).xyz.mul(2.0).sub(1.0);
                    const dp1 = p1.xyz.sub(p0.xyz);
                    const dp2 = p2.xyz.sub(p0.xyz);
                    const duv1 = vertexUv(uvs, v1).sub(vertexUv(uvs, v0));
                    const duv2 = vertexUv(uvs, v2).sub(vertexUv(uvs, v0));
                    const det = duv1.x.mul(duv2.y).sub(duv2.x.mul(duv1.y));
                    const safeDet = select(float(1.0), det, det.abs().greaterThan(1e-9));
                    const tangent = normalize(
                        dp1.mul(duv2.y).sub(dp2.mul(duv1.y)).div(safeDet)
                    );
                    const bitangent = normalize(
                        dp2.mul(duv1.x).sub(dp1.mul(duv2.x)).div(safeDet)
                    );
                    // 正交化（Gram-Schmidt），避免 T 与 N 不垂直
                    const T = normalize(tangent.sub(normalWorld.mul(dot(tangent, normalWorld))));
                    const B = normalize(cross(normalWorld, T));
                    const nWorld = normalize(
                        T.mul(nTex.x).add(B.mul(nTex.y)).add(normalWorld.mul(nTex.z))
                    );
                    normalWorld = nWorld;
                }
                // ---- 光照（简化 PBR：Lambert 漫反射 + GGX 高光近似）----
                const N = normalWorld;
                const L = uSunDir;
                const V = normalize(uCameraPos.sub(worldPos));
                const H = normalize(L.add(V));
                const ndotl = max(dot(N, L), 0.0);
                const ndotv = max(dot(N, V), 1e-4);
                const ndoth = max(dot(N, H), 0.0);
                const a = roughness.mul(roughness);
                const d = a.mul(a).div(
                    PI.mul(pow(ndoth.mul(ndoth).mul(a.mul(a).sub(1.0)).add(1.0), 2.0))
                );
                const k = roughness.mul(roughness).div(8.0);
                const g = ndotl
                    .div(ndotl.mul(float(1).sub(k)).add(k))
                    .mul(ndotv.div(ndotv.mul(float(1).sub(k)).add(k)));
                const f0 = mix(vec3(0.04), albedo, metalness);
                const F = f0.add(float(1).sub(f0).mul(pow(float(1).sub(dot(H, V)), 5.0)));
                const specular = d.mul(g).mul(F).div(max(float(4).mul(ndotv).mul(ndotl), 1e-4));
                const diffuse = albedo.mul(float(1).sub(metalness)).div(PI);
                const sunColor = uSunColor.mul(ndotl);
                const color = diffuse
                    .add(specular)
                    .mul(sunColor)
                    .add(albedo.mul(uAmbientColor));
                // 输出 opaque alpha=1：vis-buffer resolve 是不透明 pass——MASK
                // 靠上方 alphaCoverage Discard 抠洞，存活像素的纹理 alpha 是 mip
                // 渐变半透明值，写进帧缓冲会与页面白底合成（three renderer
                // alpha 默认 true）→ 树冠斑驳发白（实机截图实锤）。
                // 光照在线性域完成（albedo 已 EOTF 线性化），输出手动 OETF 编码
                // 到 sRGB——全屏 resolve quad 直出帧缓冲，不走 three 的输出
                // colorTransform（实测：无编码则整树变暗）
                return vec4(sRGBTransferOETF(color), 1.0);
            })();
            // MASK 走 colorNode 内的 Discard（alphaCoverage 阈值）；OPAQUE 不裁
            material.alphaTest = 0.0;
            material.transparent = false;
            const mesh = new Mesh(geometry, material);
            mesh.name = `nanite-resolve-${m}`;
            mesh.frustumCulled = false;
            // opaque 队列末尾绘制：resolve 的 depthTest 要对的是硬件场景先写好的
            // 深度（地形/地物遮挡），先画既测不到场景深度，先写出去的深度与硬件
            // 管线的 convention 也没有一致性保证（实机：先画时地形整片盖过 resolve）
            mesh.renderOrder = 1000;
            mesh.visible = false;
            this.m_resolveMeshes.push(mesh);
        }
    }
}

