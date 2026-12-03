/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck — TSL-typed node graph (same convention as ViewRenderManager)

import { Frustum, Matrix4, Sphere, Vector2, Vector3, Vector4 } from 'three/webgpu';
import type { BufferAttribute, Camera, ComputeNode, Node, Texture } from 'three/webgpu';
import { IndirectStorageBufferAttribute, StorageBufferAttribute } from 'three/webgpu';
import {
    Fn,
    If,
    Loop,
    atomicAdd,
    atomicLoad,
    atomicMax,
    atomicMin,
    atomicStore,
    bitcast,
    dot,
    exp2,
    instanceIndex,
    int,
    ivec2,
    length,
    max,
    min,
    float,
    select,
    storage,
    textureLoad,
    uniform,
    uint,
    vec2,
    vec3,
    vec4
} from 'three/tsl';
import type { NaniteResource } from "./NaniteResource";

/**
 * GPU 选割 + 视锥剔除 + 间接绘制参数生成（Phase C）。
 *
 * 每帧三段 compute（各自独立 submit，段间才有屏障）：
 *   reset     —— 清零计数与簇状态表
 *   main      —— UE HierarchyTraversal（层1种子并行）：每实例 64 线程，线程 0 判根、
 *                其余各领一个根子簇并行下探，子树剪枝，命中叶簇 → 把该簇按材质段
 *                连续排好的索引原子追加进"压实索引缓冲"
 *   finalize  —— 每材质段写一条间接绘制命令（indexCount = 本帧压实计数）
 *
 * 割成员资格谓词：簇 c 在割里 ⟺ c 够细 ∧ c 的消费者组 g 的父簇太粗。
 * 遍历靠单调性剪枝：任一祖先若够细，其后代（含 g 的父簇）必然够细，于是 g
 * 根本不会被展开；反之 g 的父簇太粗时，每条链上的祖先都太粗，g 必然可达。
 * 判定谓词与旧逐簇平铺版逐项一致（构建期 verify：两个模型各 2520 机位 /
 * 60 万次簇判定与遍历式参考割零差异），遍历只改访问顺序 + 增加剪枝。
 *
 * 渲染侧每个材质段一个 Mesh：共享顶点属性与同一个压实索引缓冲（该缓冲同时是
 * storage 与 index，three 原生支持），`geometry.setIndirect()` 指向本材质段的
 * 命令。CPU 不参与每帧选割、不依赖回读、不重建索引。
 *
 * 索引布局：每个簇的三角形先按材质段重排成连续 run（加载期一次），run 表
 * (material, srcStart, indexCount)。压实时按 run 整段拷贝，同一材质段的 run 在
 * 压实缓冲里首尾相接，一条 drawIndexed 就能画完。
 *
 * 遮挡剔除（HZB）：每帧先由"上一帧场景深度纹理"归约出金字塔（最细一级每格 16×16 像素，
 * 之后每级 ×2：16/32/64/128/256px；每格存该覆盖区内**最远**表面的视轴距离——最保守），
 * main 内核按簇包围球的屏幕半径选级（取格子边长 > 2r/3 的最小一级，保证每轴至多擦到 4 格），
 * 取覆盖到的 ≤4×4 个格子中最远表面的最大值，它仍比簇**最近点**近才判为被遮挡。
 * 级与级之间只差 2 倍而不是 16 倍：中等大小的簇也能用上够细的格子，否则它们的矩形几乎
 * 必然擦到含天空的粗格子而永远判不了遮挡。深度来源由宿主提供（OcclusionSource），没有来源时跳过遮挡剔除。
 *
 * 缓冲布局：WebGPU 限制每个着色器阶段最多 8 个 storage buffer，所以只读数据打成
 * 两个大缓冲（float 一个、uint 一个；-1 用 0xffffffff 哨兵），main 内核共绑 7 个。
 *
 * 与 UE 对齐：UE 是持久线程的层级遍历（父节点被剔除即整棵子树不再访问）；这里
 * 同为层级遍历 + 子树剪枝，线程粒度做静态分食（每实例 64 线程各领一个根子簇；
 * WebGPU 无持久线程，一线程一实例的朴素版是串行延迟链，实测慢 5 倍）。跨线程
 * 经 DAG 共享生成组到达同一簇时用 atomicExchange 抢 visited 去重。页单调（子簇页
 * ≥ 父簇页，DAG 拓扑序构建保证）使"页未加载"也能整枝跳过。
 */

/** 可驱动 compute 的最小渲染器接口（three WebGPURenderer 的子集） */
export interface ComputeRenderer {
    compute(node: ComputeNode): void;
    getArrayBufferAsync?(
        attribute: BufferAttribute,
        target?: unknown,
        offset?: number,
        count?: number
    ): Promise<ArrayBuffer>;
}

export function supportsCompute(renderer: unknown): renderer is ComputeRenderer {
    return (
        typeof renderer === 'object' &&
        renderer !== null &&
        typeof (renderer as { compute?: unknown }).compute === 'function'
    );
}

/**
 * 遮挡剔除的深度来源：上一帧场景深度纹理 + 实际渲染相机的投影矩阵。
 * 深度纹理行 0 = 屏幕顶部（NDC y=+1）；透视投影下 clip.w = 视轴距离，
 * 深度缓冲值 = −e[10] + e[14]/W（reversed 与否都成立），故 W = e[14]/(depth + e[10])。
 */
export interface OcclusionSource {
    depthTexture: Texture;
    /** 实际渲染相机的投影矩阵（不是"地理相机"的：引擎场景 pass 用的是 RTE 相机） */
    projection: Matrix4;
}

/** HZB 最细一级的格子边长（像素）；之后每级 ×2 */
const HZB_BASE_TILE = 16;
/** 金字塔级数：16 / 32 / 64 / 128 / 256px */
const HZB_LEVELS = 5;
/** 最粗一级的格子边长 */
const HZB_TOP_TILE = HZB_BASE_TILE * 2 ** (HZB_LEVELS - 1);
/**
 * 包围球屏幕半径（像素）达到它就按不遮挡处理：矩形宽 2r ≥ 3×最粗格子，每轴会擦到 5 格以上，
 * 超出 4×4 的采样窗口。换算：格子边长 T 能保证每轴 ≤ 4 格的条件是 T > 2r/3。
 */
const HZB_MAX_RADIUS_PX = (3 * HZB_TOP_TILE) / 2;

/** HZB 一级的几何：格子边长、格子数、在 hzb 缓冲里的起始下标 */
interface HzbLevel {
    tile: number;
    w: number;
    h: number;
    base: number;
}

/** 由绘制缓冲尺寸推出各级几何；缓冲开头 HZB_LEVELS×3 个 float 是 (w, h, base) 表，供内核按级查 */
function hzbLevels(width: number, height: number): HzbLevel[] {
    const levels: HzbLevel[] = [];
    let tile = HZB_BASE_TILE;
    let w = Math.max(1, Math.ceil(width / tile));
    let h = Math.max(1, Math.ceil(height / tile));
    let base = HZB_LEVELS * 3;
    for (let l = 0; l < HZB_LEVELS; l++) {
        levels.push({ tile, w, h, base });
        base += w * h;
        tile *= 2;
        w = Math.max(1, Math.ceil(w / 2));
        h = Math.max(1, Math.ceil(h / 2));
    }
    return levels;
}

/** 簇状态表取值（回读 / 验收用） */
export const CLUSTER_STATE = {
    /** 从未被访问 */
    outside: 0,
    /** 已访问过（遍历去重：DAG 里多个父簇共享同一生成组，不去重会指数重访） */
    visited: 1,
    /** 在割里（LOD 判定通过，尚未过剔除） */
    inCut: 2,
    /** 在割里且通过视锥剔除 */
    frustumVisible: 3,
    /** 真正发射（遮挡剔除也通过） */
    drawn: 4
} as const;

/** 回读得到的 GPU 侧状态（滞后若干帧，仅用于显示 / 验收） */
export interface GpuCutStats {
    /** LOD 割的簇数（剔除前）——应与 CPU 参考割逐簇一致 */
    cutClusters: number;
    /** 通过视锥剔除的簇数 */
    frustumClusters: number;
    /** 真正发射索引的簇数 */
    drawnClusters: number;
    /** 每材质段压实后的索引数 */
    indexCounts: number[];
    /** 压实索引总数 / 3 */
    triangles: number;
}

/** GPU 侧需要的展开数据（CPU 加载期构建一次） */
export interface GpuCutData {
    clusterCount: number;
    materialCount: number;
    /** run 表：3R = (material, srcStart, indexCount) */
    runs: Uint32Array;
    runOffset: Uint32Array;
    runCount: Uint32Array;
    /** 重排后的全局索引（vertexOffset + 簇内槽位），按簇 × 材质段连续 */
    srcIndex: Uint32Array;
    /** 每材质段在压实索引缓冲里的起始偏移 */
    materialBase: Uint32Array;
    /** 每材质段压实容量（= 叶簇该材质索引总数 + 余量） */
    materialCapacity: Uint32Array;
    /** 压实索引缓冲总容量 */
    compactCapacity: number;
    /**
     * 全局压实（每材质一个连续区覆盖全部实例）的段基址/容量/总容量：
     * 单实例表 × maxInstances。割内核与 resolve 的段定位都用这套；
     * 单实例表只用于"零容量 ⇒ 全局零容量"这类语义。
     */
    globalMaterialBase: Uint32Array;
    globalMaterialCapacity: Uint32Array;
    globalCompactCapacity: number;
}

/** 割是叶簇集的某种替换，每材质三角形数不会超过叶簇总数；余量防记账误差 */
const COMPACT_SLACK = 64;

/** uint 缓冲里的"无"哨兵（int 的 -1） */
const NONE = 0xffffffff;

/** 诊断开关（消元测试用；默认全开）：跳过 HZB 重建 / 跳过索引压实拷贝 */
let g_skipHzb = false;
let g_skipCompact = false;
export function setNaniteDebugFlags(flags: { skipHzb?: boolean; skipCompact?: boolean }): void {
    if (flags.skipHzb !== undefined) g_skipHzb = flags.skipHzb;
    if (flags.skipCompact !== undefined) g_skipCompact = flags.skipCompact;
}

/**
 * 实例表每个实例的 float 数：camLocal(3) + k(1) + target(1) + loadedPages(1)
 * + 视锥平面(6×4=24) + HZB 用的 viewProj 行(4×4=16) = 46。
 */
const INSTANCE_STRIDE = 46;
const INSTANCE_CAM = 0;
const INSTANCE_K = 3;
const INSTANCE_TARGET = 4;
const INSTANCE_LOADED_PAGES = 5;
const INSTANCE_PLANES = 6;
const INSTANCE_VIEW_PROJ = 30;

/**
 * 层1种子并行遍历（UE HierarchyTraversal 的工作分食粒度）：每实例 SEED_CAP 个线程，
 * 线程 0 判根，根太粗时其余线程各领根的一个子簇并行下探自己的子树。一线程一实例的
 * 朴素遍历是串行延迟链（500 线程喂不满 GPU、每次访存延迟无法被隐藏），实测 5 倍慢。
 * 子簇数超线程数时线程 0 兜底串行整棵（罕见路径，不丢覆盖）。
 */
const SEED_CAP = 64;
/** 每线程子树遍历栈容量：深树 + 钻石形共享组的重复入栈会抬高前沿（实测 32 不够，
 *  丢最深层的叶簇）；64 后零丢失。满则停推（宁可少画一层不写穿邻段） */
const SUBSTACK = 64;

/** 把资源展开成 GPU 侧布局（CPU 拾取也用同一份索引来源） */
export function buildGpuCutData(resource: NaniteResource): GpuCutData {
    const clusterCount = resource.clusterCount;
    const materialCount = Math.max(1, resource.meta.materials.length);
    const runOffset = new Uint32Array(clusterCount);
    const runCount = new Uint32Array(clusterCount);
    const runs: number[] = [];
    const srcIndex: number[] = [];
    const leafTotals = new Uint32Array(materialCount);
    const byMaterial = new Map<number, number[]>();

    for (let c = 0; c < clusterCount; c++) {
        const r = resource.clusterRange(c);
        const slots = resource.clusterIndices(c);
        const mats = resource.clusterTriMaterials(c);
        byMaterial.clear();
        const triCount = r[3] / 3;
        for (let t = 0; t < triCount; t++) {
            const mat = mats[t];
            let list = byMaterial.get(mat);
            if (!list) {
                list = [];
                byMaterial.set(mat, list);
            }
            for (let k = 0; k < 3; k++) list.push(slots[t * 3 + k]);
        }
        const isLeaf = resource.clusterMisc(c)[0] === 0;
        runOffset[c] = runs.length / 3;
        const ordered = [...byMaterial.entries()].sort((a, b) => a[0] - b[0]);
        for (const [mat, list] of ordered) {
            runs.push(mat, srcIndex.length, list.length);
            for (const v of list) srcIndex.push(v);
            if (isLeaf) leafTotals[mat] += list.length;
        }
        runCount[c] = runs.length / 3 - runOffset[c];
    }

    const materialBase = new Uint32Array(materialCount);
    const materialCapacity = new Uint32Array(materialCount);
    let cursor = 0;
    for (let m = 0; m < materialCount; m++) {
        materialBase[m] = cursor;
        materialCapacity[m] = leafTotals[m] + COMPACT_SLACK;
        cursor += materialCapacity[m];
    }

        return {
            clusterCount,
            materialCount,
            runs: new Uint32Array(runs),
            runOffset,
            runCount,
            srcIndex: new Uint32Array(srcIndex),
            materialBase,
            materialCapacity,
            compactCapacity: cursor,
            globalMaterialBase: new Uint32Array(0),
            globalMaterialCapacity: new Uint32Array(0),
            globalCompactCapacity: 0
        };
    }

type StorageNode = ReturnType<typeof storage>;

/** HZB 一级的几何：格子边长、格子数、在 hzb 缓冲里的起始下标 */
export interface HzbLevelShared {
    tile: number;
    w: number;
    h: number;
    base: number;
}

/**
 * 跨 asset 共享的视口级割资源（每渲染器一份）：HZB 金字塔（深度来源、各级归约
 * 内核、诊断计数）。它与"哪个 asset"无关，只与视图相关——逐 pipeline 自带时，
 * N 资产场景每帧重复 N×HZB_LEVELS 次全屏归约。
 *
 * 压实任务队列/拷贝内核不共享：拷贝内核要写各 pipeline 自己的 compact 缓冲，
 * 共享队列无法用单内核按 pipeline 分账（那需要全局 compact = 阶段二全局管线）。
 *
 * 没有 pipeline 注入时退化：每个 GpuCutPipeline 自建一份，行为与旧版逐
 * pipeline 资源完全一致。
 */
export class NaniteSharedCutResources {
    /** HZB 金字塔缓冲：[(w,h,base)×LEVELS][各级格子 far 值]（重建时整体换内容） */
    hzb: StorageNode;
    /** 由上一帧场景深度归约出金字塔的内核，按级依次 submit（空 = 无深度来源） */
    hzbKernels: ComputeNode[] = [];
    /** HZB 诊断计数（跨 pipeline 聚合；单资产时与旧逐 pipeline 口径一致） */
    readonly hzbDebugAttr = new StorageBufferAttribute(
        new Uint32Array([0, 0, 0, 0x7f7fffff, 0, 0, 0, 0]) as unknown as number,
        1
    );
    readonly hzbDebug: StorageNode;
    readonly uDepthA = uniform(0);
    readonly uDepthB = uniform(1);
    readonly uSamples = uniform(1, 'int');
    readonly uViewport = uniform(new Vector2(1, 1));
    readonly uOcclusion = uniform(0);

    private m_hzbKey = '';
    /** HZB 缓冲随深度纹理重建时通知（各 pipeline 重建 main 内核以重绑共享缓冲） */
    private readonly m_hzbRebuildListeners: Array<() => void> = [];
    private m_lastOcclusion = false;

    constructor() {
        // main 内核绑定 HZB 缓冲，而 HZB 的尺寸随深度纹理而定：先建 1×1 占位，
        // 深度来源就绪/变化时重建（setOcclusionSource → rebuildHzb）
        this.rebuildHzb(null, 1, 1, 1);
        this.hzbDebug = storage(this.hzbDebugAttr, 'uint', 8).toAtomic();
    }

    /** HZB 重建后需要重建 main 内核的 pipeline 注册回调（重绑共享 HZB 缓冲） */
    onHzbRebuild(listener: () => void): void {
        this.m_hzbRebuildListeners.push(listener);
    }

    /** 最近一帧是否启用了遮挡剔除 */
    get occlusionActive(): boolean {
        return this.m_lastOcclusion;
    }

    /**
     * 设置 / 清除遮挡剔除的深度来源：纹理、采样数或尺寸变化时重建金字塔与
     * 内核并广播 main 内核重建。返回是否启用遮挡剔除。
     */
    setOcclusionSource(renderer: ComputeRenderer, source: OcclusionSource | null): boolean {
        if (!source) {
            if (this.m_hzbKey !== 'none') {
                this.m_hzbKey = 'none';
                this.rebuildHzb(null, 1, 1, 1);
            }
            this.m_lastOcclusion = false;
            this.uOcclusion.value = 0;
            return false;
        }
        const tex = source.depthTexture;
        const image = tex.image as { width: number; height: number } | undefined;
        const width = image?.width ?? 0;
        const height = image?.height ?? 0;
        if (width === 0 || height === 0) {
            this.m_lastOcclusion = false;
            this.uOcclusion.value = 0;
            return false;
        }
        const backend = (renderer as unknown as {
            backend?: { utils?: { getTextureSampleData?(t: Texture): { primarySamples: number } } };
        }).backend;
        let samples = 1;
        try {
            samples = backend?.utils?.getTextureSampleData?.(tex)?.primarySamples ?? tex.samples ?? 1;
        } catch {
            samples = tex.samples ?? 1;
        }
        samples = Math.max(1, samples);
        if (samples > 1 && this.m_hzbKey !== 'msaa-warned') {
            // WebGPU 多采样深度附件不能采样：HZB 全 0（天空）→ 遮挡剔除静默失效
            this.m_hzbKey = 'msaa-warned';
            console.warn(
                '[nanite] 深度纹理为多采样（samples=%d），无法被 compute 采样，遮挡剔除禁用——把场景 AA 配成 taa/smaa 单采样 pass',
                samples
            );
        }
        const key = `${width}x${height}x${samples}#${(tex as { id?: number }).id ?? ''}`;
        if (key === this.m_hzbKey) {
            const e = source.projection.elements;
            this.uDepthA.value = e[10];
            this.uDepthB.value = e[14];
            this.m_lastOcclusion = true;
            this.uOcclusion.value = 1;
            return true;
        }
        this.m_hzbKey = key;
        this.rebuildHzb(source, samples, width, height);
        // 遮挡矩形的屏幕坐标换算用深度纹理尺寸（不是绘制缓冲尺寸）
        this.uViewport.value.set(width, height);
        this.m_lastOcclusion = true;
        this.uOcclusion.value = 1;
        return true;
    }

    /** 按绘制缓冲尺寸重建金字塔缓冲与各级归约内核；广播 main 内核重建 */
    private rebuildHzb(depth: OcclusionSource | null, samples: number, width: number, height: number): void {
        const levels = hzbLevels(width, height);
        const top = levels[HZB_LEVELS - 1];
        const floats = new Float32Array(top.base + top.w * top.h);
        for (let l = 0; l < HZB_LEVELS; l++) {
            floats[l * 3] = levels[l].w;
            floats[l * 3 + 1] = levels[l].h;
            floats[l * 3 + 2] = levels[l].base;
        }
        this.hzb = bufferOf(floats, 'float');
        this.hzbKernels = [];
        if (depth) {
            const e = depth.projection.elements;
            this.uDepthA.value = e[10];
            this.uDepthB.value = e[14];
            this.uSamples.value = samples;
            this.hzbKernels.push(this.buildHzbBaseKernel(depth.depthTexture, width, height, levels[0]));
            for (let l = 1; l < HZB_LEVELS; l++) {
                this.hzbKernels.push(this.buildHzbReduceKernel(levels[l - 1], levels[l]));
            }
        }
        for (const listener of this.m_hzbRebuildListeners) {
            listener();
        }
    }

    /** 派发 HZB 归约（每帧一次，跨 pipeline 共享；无深度来源时空操作） */
    dispatchHzb(renderer: ComputeRenderer): void {
        if (g_skipHzb) {
            return;
        }
        for (const kernel of this.hzbKernels) renderer.compute(kernel);
    }

    /** 最细一级：每格 = 16×16 像素 × 全部 MSAA 采样点里最远表面的视轴距离 */
    private buildHzbBaseKernel(
        depthTexture: Texture,
        width: number,
        height: number,
        level: HzbLevelShared
    ): ComputeNode {
        const hzb = this.hzb;
        const uA = this.uDepthA;
        const uB = this.uDepthB;
        const uSamples = this.uSamples;
        const tile = level.tile;
        const t = instanceIndex;
        const tx = int(t).mod(int(level.w));
        const ty = int(t).div(int(level.w));
        const debug = this.hzbDebug;
        const centerTile = uint((level.h >> 1) * level.w + (level.w >> 1));
        return Fn(() => {
            const far = float(0).toVar();
            Loop(tile * tile, ({ i }) => {
                const px = tx.mul(int(tile)).add(i.mod(int(tile)));
                const py = ty.mul(int(tile)).add(i.div(int(tile)));
                If(px.lessThan(int(width)).and(py.lessThan(int(height))), () => {
                    // three r187 的 textureLoad 直接吃整数纹素坐标；多重采样深度纹理第 3 参数 = 采样点
                    Loop(uSamples, ({ i: s }) => {
                        const d = textureLoad(depthTexture, ivec2(px, py), s);
                        far.assign(max(far, uB.div(d.add(uA))));
                    });
                });
            });
            hzb.element(uint(level.base).add(t)).assign(far);
            // 诊断出口：[0]=tile0 far（float bits）[1]=中心 tile far
            // [2]=含树 tile 计数（跨帧累计）[3]=全屏最小 far（只降不升）
            If(t.equal(uint(0)), () => {
                atomicStore(debug.element(uint(0)), bitcast(far, "uint"));
            });
            If(t.equal(centerTile), () => {
                atomicStore(debug.element(uint(1)), bitcast(far, "uint"));
            });
            If(far.lessThan(float(1e6)), () => {
                atomicAdd(debug.element(uint(2)), uint(1));
            });
            atomicMin(debug.element(uint(3)), bitcast(far, "uint"));
        })().compute(level.w * level.h);
    }

    /** 更粗一级：每格 = 上一级 2×2 个格子里的最大值 */
    private buildHzbReduceKernel(parent: HzbLevelShared, level: HzbLevelShared): ComputeNode {
        const hzb = this.hzb;
        const t = instanceIndex;
        const tx = int(t).mod(int(level.w));
        const ty = int(t).div(int(level.w));
        const parentBase = uint(parent.base);
        return Fn(() => {
            const far = float(0).toVar();
            Loop(4, ({ i }) => {
                const sx = tx.mul(int(2)).add(i.mod(int(2)));
                const sy = ty.mul(int(2)).add(i.div(int(2)));
                If(sx.lessThan(int(parent.w)).and(sy.lessThan(int(parent.h))), () => {
                    far.assign(
                        max(far, hzb.element(parentBase.add(uint(sy.mul(int(parent.w)).add(sx)))))
                    );
                });
            });
            hzb.element(uint(level.base).add(t)).assign(far);
        })().compute(level.w * level.h);
    }
}

/** 遮挡判定的预计算量（见 occlusionRect） */
interface OcclusionRect {
    /** 簇球心的裁剪坐标（w = 视轴距离） */
    clip: Node;
    /** 屏幕半径 ≥ HZB_MAX_RADIUS_PX：矩形无法被 4×4 格子覆盖，按不遮挡处理 */
    tooBig: Node;
    /** 所选级在 hzb 缓冲里的起始下标与每行格子数（随级号查表，运行时才定） */
    base: Node;
    gridW: Node;
    x0: Node;
    x1: Node;
    y0: Node;
    y1: Node;
}

/** 一维标量存储缓冲；array 直接成为属性的底层数组（零拷贝） */
function bufferOf(array: Float32Array | Uint32Array, type: 'float' | 'uint'): StorageNode {
    const attr = new StorageBufferAttribute(array as unknown as number, 1);
    return storage(attr, type, array.length);
}

export class GpuCutPipeline {
    readonly data: GpuCutData;

    /** 压实索引缓冲（全局：每材质连续区覆盖全部实例）：作各 Mesh 的 geometry.index（storage + index） */
    readonly compactIndex: StorageBufferAttribute;
    /** 平行实例表：compactInst[i] = compactIndex[i] 所属实例号（批处理顶点级取实例矩阵用） */
/** 索引值打包：高 8 位 = 实例号，低 24 位 = 顶点池下标（顶点池 < 16M，实例 ≤ 256） */
    static readonly INDEX_PACK_INST_SHIFT = 24;
    /** 间接绘制命令：每材质段 5 × u32（indexCount, instanceCount, firstIndex, baseVertex, baseInstance） */
    readonly indirect: IndirectStorageBufferAttribute;
    /** 模型包围球（资源局部；每个材质段 Mesh 的 geometry 共用） */
    readonly bounds: Sphere;

    private readonly m_clusterCount: number;
    private readonly m_materialCount: number;
    private m_errorTargetPx = 1;

    /** 实例上限：可写缓冲与实例表一次分配，避免运行时扩容重绑 */
    readonly maxInstances: number;
    /** 实例表（CPU 侧镜像，上传为 storage buffer） */
    private readonly m_instanceData: Float32Array;
    private readonly m_instanceTableAttr: StorageBufferAttribute;
    private readonly m_instanceTable: StorageNode;
    /** 每实例 RTE 世界矩阵（列主序 16 floats）：软光栅在 compute 里变换簇顶点 */
    private readonly m_modelsData: Float32Array;
    private readonly m_modelsAttr: StorageBufferAttribute;
    private readonly m_models: StorageNode;
    private readonly m_uInstances = uniform(0, 'uint');

    // ---- 只读数据（两个打包缓冲 + 源索引） ----
    /** [lodBounds 4N][lodError N][groupLodBounds 4G][groupLodError G] */
    private readonly m_floats: StorageNode;
    private readonly m_fLodError = 0;
    private readonly m_fGroupLodBounds = 0;
    private readonly m_fGroupLodError = 0;
    /** [genGroup N][consumerGroup N][runOffset N][runCount N][runs 3R][materialBase M][materialEnd M] */
    private readonly m_uints: StorageNode;
    private readonly m_uConsumer = 0;
    private readonly m_uRunOffset = 0;
    private readonly m_uRunCount = 0;
    private readonly m_uRuns = 0;
    private readonly m_uMaterialBase = 0;
    private readonly m_uMaterialEnd = 0;
    private readonly m_uPageOf = 0;
    private readonly m_uGroupMaxPage = 0;
    private readonly m_uAvail = 0;
    private readonly m_uGroupResident = 0;
    private readonly m_uGroupSpan = 0;
    private readonly m_uArenaBase = 0;
    private readonly m_uintsAttr: StorageBufferAttribute;
    private readonly m_resource: NaniteResource;
    /** 层级遍历（UE HierarchyTraversal）：[groupChildOff G+1][groupChildren C][roots R] */
    private readonly m_uGroupChildOff = 0;
    private readonly m_uGroupChildren = 0;
    private readonly m_uRoots = 0;
    private readonly m_rootCount = 0;
    /** srcIndex 并入只读 uints 大缓冲（storage ≤8：主内核腾槽给 compactInst） */
    private readonly m_uSrcIndexOff = 0;
    // ---- 每帧写入 ----
    /** [0, M) = 各材质段压实索引数，[M] = 发射簇数；atomic */
    private readonly m_counter: StorageNode;
    private readonly m_counterAttr: StorageBufferAttribute;
    /** counter 缓冲每实例 stride：[0, M] 计数 + SEED_CAP×SUBSTACK 遍历栈区（栈不占独立绑定，storage ≤8） */
    private readonly m_counterStride = 0;
    /** 每簇状态（CLUSTER_STATE） */
    private readonly m_mask: StorageNode;
    private readonly m_maskAttr: StorageBufferAttribute;
    private readonly m_compact: StorageNode;
    private readonly m_indirect: StorageNode;

    // ---- uniforms ----
    private readonly m_uCam = uniform(new Vector3());
    private readonly m_uK = uniform(1);
    private readonly m_uNear = uniform(1);
    private readonly m_uTarget = uniform(1);
    private readonly m_uLoadedPages = uniform(1, 'uint');
    private readonly m_uPlanes = Array.from({ length: 6 }, () => uniform(new Vector4()));

    // ---- 遮挡剔除：HZB 金字塔为视口级资源，跨 pipeline 共享（见
    //      NaniteSharedCutResources）；本类仅保留诊断队列与 compact 等 per-asset 项 ----
    private readonly m_shared: NaniteSharedCutResources;
    /** 视图指纹（见 updateInstances 缓存注释）：一致时跳过整条割管线 */
    private m_viewKey = '';
    /** 压实任务队列（发射期登记描述符，拷贝期大规模并行）：
     *  每 run 4×u32 = [outStart, srcBase, count, instBits]；[0]=本帧 run 数 */
    private static readonly RUNS_MAX = 131072;
    private readonly m_runQueueAttr = new StorageBufferAttribute(GpuCutPipeline.RUNS_MAX * 5, 1, Uint32Array);
    private readonly m_runCountAttr = new StorageBufferAttribute(4, 1, Uint32Array);
    private readonly m_runQueue: StorageNode;
    private readonly m_runCount: StorageNode;
    private readonly m_runCountRead: StorageNode;
    private readonly m_compactCopyKernel: ComputeNode;

    private readonly m_resetKernel: ComputeNode;
    private m_mainKernel: ComputeNode;
    private readonly m_finalizeKernel: ComputeNode;
    /** 软光栅：本帧可见三角形总数（原子累计）+ 求和 kernel（RasterBinning 的简化） */
    private readonly m_rasterArgsAttr: StorageBufferAttribute;
    private readonly m_rasterArgs: StorageNode;
    private readonly m_rasterArgsKernel: ComputeNode;

    /** prepareInstances 成功帧的实例数（dispatchMain 按此精确派发） */
    private m_activeInstanceCount = 0;
    private readonly m_stats: GpuCutStats = {
        cutClusters: 0,
        frustumClusters: 0,
        drawnClusters: 0,
        indexCounts: [],
        triangles: 0
    };
    private m_lastMask: Uint32Array | null = null;
    private m_readbackPending = false;

    constructor(
        resource: NaniteResource,
        maxInstances = 64,
        shared?: NaniteSharedCutResources
    ) {
        // 共享视口资源先于一切内核构建（main 内核要绑共享 HZB 缓冲）；不注入时
        // 自建一份 = 与旧版逐 pipeline 资源完全一致
        this.m_shared = shared ?? new NaniteSharedCutResources();
        const maxInst = Math.max(1, Math.floor(maxInstances));
        const n = resource.clusterCount;
        const groups = resource.groupCount;
        const data = buildGpuCutData(resource);
        this.data = data;
        this.m_clusterCount = n;
        this.m_materialCount = data.materialCount;
        this.m_resource = resource;

    // ---- uint 打包缓冲 ----
    this.m_uConsumer = n;
    this.m_uRunOffset = 2 * n;
    this.m_uRunCount = 3 * n;
    this.m_uRuns = 4 * n;
    this.m_uMaterialBase = 4 * n + data.runs.length;
    this.m_uMaterialEnd = this.m_uMaterialBase + data.materialCount;
    this.m_uPageOf = this.m_uMaterialEnd + data.materialCount;
    this.m_uGroupMaxPage = this.m_uPageOf + n;
        // 全局压实（UE 设计）：每材质一个连续区覆盖全部实例。容量 = 单实例叶子预算
        // × 分块实例数（全局割集最坏 = 每实例都切满叶子预算），总显存与旧按实例布局
        // 一致。⚠️ uMaterialBase/uMaterialEnd 必须用全局区间：曾有版本沿用单实例区间，
        //    割集 677 万索引写进 8 万槽缓冲 → 越界 → 整个 draw 被 WebGPU 丢弃。
        const globalMaterialBase = new Uint32Array(data.materialCount);
        const globalMaterialCapacity = new Uint32Array(data.materialCount);
        let globalCursor = 0;
        for (let m = 0; m < data.materialCount; m++) {
            globalMaterialBase[m] = globalCursor;
            globalMaterialCapacity[m] = data.materialCapacity[m] * maxInst;
            globalCursor += globalMaterialCapacity[m];
        }
        // 全局压实段表挂到 data：resolve 的段定位必须与割内核的写入区间（uints
        // 缓冲里的全局表）同源——曾用单实例表做 materialHit 检查，多实例下全局
        // 偏移全部落区间外，resolve 全部 Discard（软件路径整树不可见的根因）。
        data.globalMaterialBase = globalMaterialBase;
        data.globalMaterialCapacity = globalMaterialCapacity;
        data.globalCompactCapacity = globalCursor;
        // 层级遍历（UE HierarchyTraversal）：组的子簇表 + 根簇表
        this.m_uGroupChildOff = this.m_uGroupMaxPage + groups;
        this.m_uGroupChildren = this.m_uGroupChildOff + groups + 1;
        let childTotal = 0;
        for (let g = 0; g < groups; g++) childTotal += resource.groupChildren(g).length;
        this.m_rootCount = resource.rootClusters.length;
        this.m_uRoots = this.m_uGroupChildren + childTotal;
        this.m_uSrcIndexOff = this.m_uRoots + this.m_rootCount;
        // 每簇可用位（1=页已加载）+ 每组已加载簇计数：流式闸门逐页化。
        // 每帧由 pageBitmap 派生（见 refreshAvailability），淘汰清位即自动生效。
        this.m_uAvail = this.m_uSrcIndexOff + data.srcIndex.length;
        this.m_uGroupResident = this.m_uAvail + n;
        this.m_uGroupSpan = this.m_uGroupResident + groups;
        this.m_uArenaBase = this.m_uGroupSpan + groups;
        const uints = new Uint32Array(this.m_uArenaBase + n);
        for (let c = 0; c < n; c++) {
            const gen = resource.clusterGeneratingGroup(c);
            const consumer = resource.clusterConsumerGroup(c);
            uints[c] = gen < 0 ? NONE : gen;
            uints[this.m_uConsumer + c] = consumer < 0 ? NONE : consumer;
        }
        uints.set(data.runOffset, this.m_uRunOffset);
        uints.set(data.runCount, this.m_uRunCount);
        uints.set(data.runs, this.m_uRuns);
        uints.set(globalMaterialBase, this.m_uMaterialBase);
        for (let m = 0; m < data.materialCount; m++) {
            uints[this.m_uMaterialEnd + m] = globalMaterialBase[m] + globalMaterialCapacity[m];
        }
        for (let c = 0; c < n; c++) {
            uints[this.m_uPageOf + c] = resource.clusterPageOf(c);
        }
        for (let g = 0; g < groups; g++) {
            uints[this.m_uGroupMaxPage + g] = resource.groupMaxPage(g);
        }
        for (let g = 0; g < groups; g++) {
            uints[this.m_uGroupSpan + g] = resource.groupChildren(g).length;
        }
        let childCursor = 0;
        for (let g = 0; g < groups; g++) {
            const children = resource.groupChildren(g);
            uints[this.m_uGroupChildOff + g] = childCursor;
            for (let i = 0; i < children.length; i++) {
                uints[this.m_uGroupChildren + childCursor + i] = children[i];
            }
            childCursor += children.length;
        }
        uints[this.m_uGroupChildOff + groups] = childCursor;
        for (let r = 0; r < this.m_rootCount; r++) {
            uints[this.m_uRoots + r] = resource.rootClusters[r];
        }
        uints.set(data.srcIndex, this.m_uSrcIndexOff);
        this.m_uintsAttr = new StorageBufferAttribute(uints as unknown as number, 1);
        this.m_uints = storage(this.m_uintsAttr, 'uint', uints.length).toReadOnly();

        // ---- float 打包缓冲 ----
        this.m_fLodError = 4 * n;
        this.m_fGroupLodBounds = 5 * n;
        this.m_fGroupLodError = 5 * n + 4 * groups;
        const floats = new Float32Array(6 * n + 5 * groups);
        for (let c = 0; c < n; c++) {
            const b = resource.clusterLodBounds(c);
            floats[c * 4] = b[0];
            floats[c * 4 + 1] = b[1];
            floats[c * 4 + 2] = b[2];
            floats[c * 4 + 3] = b[3];
            floats[this.m_fLodError + c] = resource.clusterLodError(c);
        }
        for (let g = 0; g < groups; g++) {
            const b = resource.groupLodBounds(g);
            floats[this.m_fGroupLodBounds + g * 4] = b[0];
            floats[this.m_fGroupLodBounds + g * 4 + 1] = b[1];
            floats[this.m_fGroupLodBounds + g * 4 + 2] = b[2];
            floats[this.m_fGroupLodBounds + g * 4 + 3] = b[3];
            floats[this.m_fGroupLodError + g] = resource.groupLodError(g);
        }
        this.m_floats = bufferOf(floats, 'float').toReadOnly();

        // ---- 可写缓冲（按实例分段：instance-major，一个 compute 处理所有实例）----
        this.maxInstances = maxInst;
        // 计数全局化：[0, M) 材质计数、[M] 发射簇数；栈区按实例紧跟其后
        this.m_counterStride = SEED_CAP * SUBSTACK;
        const counterCapacity = data.materialCount + 1 + this.m_counterStride * maxInst;
        this.m_counterAttr = new StorageBufferAttribute(counterCapacity, 1, Uint32Array);
        this.m_counter = storage(this.m_counterAttr, 'uint', counterCapacity).toAtomic();
        const maskCapacity = n * maxInst;
        this.m_maskAttr = new StorageBufferAttribute(maskCapacity, 1, Uint32Array);
        // atomic：层1种子并行遍历里多个线程会争同一共享簇，visited 去重用 atomicMax 返回旧值语义
        this.m_mask = storage(this.m_maskAttr, 'uint', maskCapacity).toAtomic();
        // 全局压实（UE 设计）：每材质一个连续区覆盖全部实例。容量 = 单实例叶子预算
        const compactCapacity = globalCursor;
        this.compactIndex = new StorageBufferAttribute(compactCapacity, 1, Uint32Array);
        this.m_compact = storage(this.compactIndex, 'uint', compactCapacity);
        const indirectCapacity = data.materialCount * 5;
        const indirectAttr = new IndirectStorageBufferAttribute(indirectCapacity, 1);
        this.indirect = indirectAttr;
        this.m_indirect = storage(indirectAttr, 'uint', indirectCapacity);

        // 实例表：每实例 camLocal/k/target/loadedPages/planes/uvp，kernel 按 inst 读取
        this.m_instanceData = new Float32Array(INSTANCE_STRIDE * maxInst);
        this.m_instanceTableAttr = new StorageBufferAttribute(this.m_instanceData as unknown as number, 1);
        this.m_instanceTable = storage(this.m_instanceTableAttr, 'float', INSTANCE_STRIDE * maxInst);
        // 每实例世界矩阵：软光栅在 compute 里把簇顶点变换到 RTE 世界
        this.m_modelsData = new Float32Array(16 * maxInst);
        this.m_modelsAttr = new StorageBufferAttribute(this.m_modelsData as unknown as number, 1);
        this.m_models = storage(this.m_modelsAttr, 'float', 16 * maxInst);
        // 软光栅 args：元素 3 = 本帧可见三角形总数（atomic 累计）
        this.m_rasterArgsAttr = new StorageBufferAttribute(4, 1, Uint32Array);
        this.m_rasterArgs = storage(this.m_rasterArgsAttr, 'uint', 4).toAtomic();

        const min = resource.meta.boundsMin;
        const max = resource.meta.boundsMax;
        const center = new Vector3(
            (min[0] + max[0]) / 2,
            (min[1] + max[1]) / 2,
            (min[2] + max[2]) / 2
        );
        this.bounds = new Sphere(center, center.distanceTo(new Vector3(max[0], max[1], max[2])));

        this.m_runQueue = storage(this.m_runQueueAttr, "uint", GpuCutPipeline.RUNS_MAX * 5);
        this.m_runCount = storage(this.m_runCountAttr, "uint", 4).toAtomic();
        this.m_runCountRead = storage(this.m_runCountAttr, "uint", 4);
        this.m_resetKernel = this.buildResetKernel();
        this.m_finalizeKernel = this.buildFinalizeKernel();
        this.m_rasterArgsKernel = this.buildRasterArgsKernel();
        this.m_compactCopyKernel = this.buildCompactCopyKernel();
        // main 内核绑定【共享】HZB 缓冲，而 HZB 的尺寸随深度纹理而定：深度来源
        // 就绪/变化时共享资源重建缓冲，此处注册重建回调重绑（NaniteSharedCutResources）
        this.m_shared.onHzbRebuild(() => {
            this.m_mainKernel = this.buildMainKernel();
        });
        this.m_mainKernel = this.buildMainKernel();
    }

    // -------------------------------------------------------------------------
    // 内核
    // -------------------------------------------------------------------------

    /** 目标屏幕误差（像素） */
    setParams(errorTargetPx: number): void {
        this.m_errorTargetPx = errorTargetPx;
    }

    /**
     * 已加载的顶点页数（分页流式）。由宿主每帧从 resource.loadedPages 同步：
     * 页号 ≥ 此值的簇不可画；组 children 页号最大值 ≥ 此值时该组不可下探，
     * 太粗的父簇暂当叶簇画（与 CPU 参考割 computeCut 同口径）。v2 资源恒为 1。
     */
    loadedPages = 1;

    /**
     * three 的缓冲用途"谁先用谁定"：compute 先绑定会按纯 storage 创建，之后当索引 /
     * 间接缓冲用会缺用途而整帧失败——首次 compute 前让后端按最终用途创建这两个缓冲。
     * 守卫随管线走（管线重建即换新缓冲对象，须重新声明）。
     */
    declareBuffers(renderer: ComputeRenderer): void {
        if (this.m_buffersDeclared) return;
        this.m_buffersDeclared = true;
        const backend = (renderer as unknown as {
            backend?: {
                createIndexAttribute?: (attr: BufferAttribute) => void;
                createIndirectStorageAttribute?: (attr: BufferAttribute) => void;
            };
        }).backend;
        backend?.createIndexAttribute?.(this.compactIndex);
        backend?.createIndirectStorageAttribute?.(this.indirect);
    }

    private m_buffersDeclared = false;

    /** 屏幕误差 = lodError × 像素/世界单位（按包围球最近距离），与 CPU 参考割同式 */
    private screenError(error: Node, center: Node, radius: Node, k: Node, cam: Node): Node {
        return error.mul(k).div(this.viewDistance(center, radius, cam));
    }

    /**
     * 从 resource.pageBitmap 派生每簇可用位与每组已加载簇计数，整缓冲重上传。
     * 淘汰清位后下一帧自动生效；本缓冲每帧全量刷新，无增量记账。
     */
    private refreshAvailability(): void {
        const uints = this.m_uintsAttr.array as unknown as Uint32Array;
        const n = this.m_clusterCount;
        const groups = this.m_resource.groupCount;
        const bitmap = this.m_resource.pageBitmap;
        const uPageOf = this.m_uPageOf;
        const uConsumer = this.m_uConsumer;
        const uAvail = this.m_uAvail;
        const uResident = this.m_uGroupResident;
        uints.fill(0, uAvail, uAvail + n);
        uints.fill(0, uResident, uResident + groups);
        for (let c = 0; c < n; c++) {
            const page = uints[uPageOf + c];
            if ((bitmap[page >>> 5] & (1 << (page & 31))) === 0) {
                continue;
            }
            uints[uAvail + c] = 1;
            const consumer = uints[uConsumer + c];
            if (consumer !== NONE) {
                uints[uResident + consumer] += 1;
            }
            uints[this.m_uArenaBase + c] = this.m_resource.clusterArenaBase(c);
        }
        // needsUpdate 单独对 storage 属性静默失效（首建后 GPU 内容不随 CPU
        // 数组刷新——页解码时代的同族坑），必须显式声明更新区间。
        this.m_uintsAttr.addUpdateRange(0, this.m_uintsAttr.array.length);
        this.m_uintsAttr.needsUpdate = true;
    }

    /** 包围球到相机的最近距离（不小于近裁剪） */
    private viewDistance(center: Node, radius: Node, cam: Node): Node {
        return max(length(center.sub(cam)).sub(radius), this.m_uNear);
    }

    /** 实例表读取：inst 为实例下标节点，offset 为字段偏移（float 下标） */
    private instanceField(inst: Node, offset: number): Node {
        return this.m_instanceTable.element(inst.mul(uint(INSTANCE_STRIDE)).add(uint(offset)));
    }

    /**
     * 遮挡判定的预计算部分（纯表达式，Fn 体内只做采样循环）。
     * 选级：矩形宽 2r，格子边长 T 能保证每轴至多擦到 4 格的条件是 T > 2r/3——取满足条件的
     * 最小一级（格子越细越能剔）。令 t = 2r/3，则级号 = #{k ≥ 0 : 16·2^k ≤ t}；t 达到最粗
     * 一级的边长时无级可用（tooBig）。
     */
    private occlusionRect(
        center: Node,
        radius: Node,
        k: Node,
        cam: Node,
        uvpRows: Node[]
    ): OcclusionRect {
        const hzb = this.m_shared.hzb;
        const center4 = vec4(center, 1);
        const clip = vec4(
            dot(uvpRows[0], center4),
            dot(uvpRows[1], center4),
            dot(uvpRows[2], center4),
            dot(uvpRows[3], center4)
        );
        const ndc = clip.xy.div(clip.w);
        // 深度纹理行 0 = 屏幕顶部
        const sx = ndc.x.mul(0.5).add(0.5).mul(this.m_shared.uViewport.x);
        const sy = ndc.y.mul(-0.5).add(0.5).mul(this.m_shared.uViewport.y);
        const radiusPx = max(radius.mul(k).div(this.viewDistance(center, radius, cam)), float(1));
        const t = radiusPx.mul(2 / 3);
        let level = float(0);
        for (let i = 0; i < HZB_LEVELS - 1; i++) {
            level = level.add(
                select(t.greaterThanEqual(float(HZB_BASE_TILE * 2 ** i)), float(1), float(0))
            );
        }
        const tile = exp2(level).mul(float(HZB_BASE_TILE));
        // 级几何查表：hzb 开头的 (w, h, base) × HZB_LEVELS
        const entry = int(level).mul(3);
        const gridW = int(hzb.element(entry));
        const gridH = int(hzb.element(entry.add(1)));
        const toCell = (v: Node, clampMax: Node) =>
            int(v.div(tile).floor().max(float(0)).min(float(clampMax)));
        return {
            clip,
            tooBig: t.greaterThanEqual(float(HZB_TOP_TILE)),
            base: int(hzb.element(entry.add(2))),
            gridW,
            x0: toCell(sx.sub(radiusPx), gridW.sub(1)),
            x1: toCell(sx.add(radiusPx), gridW.sub(1)),
            y0: toCell(sy.sub(radiusPx), gridH.sub(1)),
            y1: toCell(sy.add(radiusPx), gridH.sub(1))
        };
    }

    /**
     * 矩形覆盖到的 ≤4×4 个 HZB 格子里最远表面的**最大值**。含可变变量与循环，必须在 Fn 体内调用。
     * 取最大值而非最小值：遮挡的充要条件是"每一格都整体比簇近"，即各格最远表面中的最大者
     * 仍比簇最近点近；取最小值会把"矩形擦到任意一格全被近处盖住"误判成遮挡（实测：簇矩形
     * 一个角擦到整格是墙的 256px 格子就被剔）。
     */
    private hzbFarthest(rect: OcclusionRect): Node {
        const hzb = this.m_shared.hzb;
        const farthest = float(0).toVar();
        // 按矩形实际格数循环（远处簇只有 1×1 格：1 次迭代而非固定 16 次）
        const dx = rect.x1.sub(rect.x0).add(int(1)).toVar();
        const dy = rect.y1.sub(rect.y0).add(int(1)).toVar();
        Loop({ name: 'y', start: int(0), end: dy, type: 'int' }, ({ y }) => {
            Loop({ name: 'x', start: int(0), end: dx, type: 'int' }, ({ x }) => {
                const tx = rect.x0.add(x);
                const ty = rect.y0.add(y);
                farthest.assign(
                    max(farthest, hzb.element(rect.base.add(ty.mul(rect.gridW)).add(tx)))
                );
            });
        });
        return farthest;
    }

    /** 打包 float 缓冲里 index 起连续 4 个 float = 球心 xyz + 半径 */
    private sphereAt(index: Node): { center: Node; radius: Node } {
        const f = this.m_floats;
        return {
            center: vec3(f.element(index), f.element(index.add(uint(1))), f.element(index.add(uint(2)))),
            radius: f.element(index.add(uint(3)))
        };
    }

    private buildResetKernel(): ComputeNode {
        const per = Math.max(this.m_clusterCount, this.m_materialCount + 1);
        const counter = this.m_counter;
        const mask = this.m_mask;
        const rasterArgs = this.m_rasterArgs;
        const instances = this.m_uInstances;
        const M = this.m_materialCount;
        const n = this.m_clusterCount;
        const sharedDebug = this.m_shared.hzbDebug;
        return Fn(() => {
            const idx = instanceIndex;
            const inst = idx.div(uint(per));
            const j = idx.mod(uint(per));
            If(inst.lessThan(instances), () => {
                If(j.lessThan(uint(M + 1)), () => {
                    atomicStore(counter.element(j), uint(0));
                });
                If(j.lessThan(uint(n)), () => {
                    atomicStore(mask.element(inst.mul(uint(n)).add(j)), uint(0));
                });
            });
            // 软光栅 args[3] = 本帧三角形总数，随割一起清零；共享诊断 [6][7] 与
            // 共享队列计数同样在此清零（幂等：多 pipeline 的 reset 都清一次无害，
            // 但必须全部先于任何 main 派发——分阶段派发保证）
            If(inst.equal(uint(0)).and(j.equal(uint(0))), () => {
                atomicStore(rasterArgs.element(uint(3)), uint(0));
                atomicStore(this.m_runCount.element(uint(0)), uint(0));
                atomicStore(sharedDebug.element(uint(6)), uint(0));
                atomicStore(sharedDebug.element(uint(7)), uint(0));
            });
        })().computeKernel([64, 1, 1]);
    }

    /**
     * 压实拷贝内核（UE 式压实分离）：每 run 4 线程按 lane 交错写，
     * 线程总数 = RUNS_MAX×4，按本帧 run 数早退。种子遍历线程不再
     * 承担逐索引串行拷贝（那是旋转掉帧的根因）。
     */
    private buildCompactCopyKernel(): ComputeNode {
        const q = this.m_runQueue;
        const runCountRead = this.m_runCountRead;
        const out = this.m_compact;
        const u = this.m_uints;
        const dbg = this.m_shared.hzbDebug;
        return Fn(() => {
            const t = instanceIndex;
            const runId = t.div(uint(4));
            const lane = t.mod(uint(4));
            const total = runCountRead.element(uint(0));
            // 诊断：[4]=total 读值 [5]=run0 的 count [6]=进入线程数 [7]=写入索引数
            //（[6]/[7] 由 reset 内核清零，这里只累加）
            If(t.equal(uint(0)), () => {
                atomicStore(dbg.element(uint(4)), total);
            });
            If(t.equal(uint(1)), () => {
                atomicStore(dbg.element(uint(5)), q.element(uint(2)));
            });
            If(
                runId.lessThan(total).and(runId.lessThan(uint(GpuCutPipeline.RUNS_MAX))),
                () => {
                    atomicAdd(dbg.element(uint(6)), uint(1));
                    const qb = runId.mul(uint(5));
                    const outStart = q.element(qb);
                    const srcBase = q.element(qb.add(uint(1)));
                    const count = q.element(qb.add(uint(2)));
                    const instBits = q.element(qb.add(uint(3)));
                    const arenaBase = q.element(qb.add(uint(4)));
                    // lane 交错的步进循环：每轮 4 线程合计写连续 4 个索引（合并写）
                    // 必须显式 type:uint——Loop 参数默认 int，与 uint end 比较会生成
                    // 非法 WGSL（i32 与 u32 比较）→ pipeline 创建失败
                    Loop(
                        {
                            name: "cp",
                            start: uint(0),
                            end: count.add(uint(3)).sub(lane).div(uint(4)),
                            type: "uint"
                        },
                        ({ cp }) => {
                            const k = lane.add(cp.mul(uint(4)));
                            If(k.lessThan(count), () => {
                                out.element(outStart.add(k)).assign(
                                    instBits.add(arenaBase).add(u.element(srcBase.add(k)))
                                );
                                atomicAdd(dbg.element(uint(7)), uint(1));
                            });
                        }
                    );
                }
            );
        })().computeKernel([64, 1, 1]);
    }

    private buildFinalizeKernel(): ComputeNode {
        const M = this.m_materialCount;
        const indirect = this.m_indirect;
        const counter = this.m_counter;
        const base = this.m_uints;
        const baseOffset = this.m_uMaterialBase;
        return Fn(() => {
            const m = instanceIndex;
            If(m.lessThan(uint(M)), () => {
                // 全局压实：每材质一条命令画全部实例的三角形（drawcall = M，不再按实例展开）
                const cmd = m.mul(uint(5));
                indirect.element(cmd).assign(atomicLoad(counter.element(m)));
                indirect.element(cmd.add(uint(1))).assign(uint(1));
                indirect.element(cmd.add(uint(2))).assign(base.element(uint(baseOffset).add(m)));
                indirect.element(cmd.add(uint(3))).assign(uint(0));
                indirect.element(cmd.add(uint(4))).assign(uint(0));
            });
        })().compute(M);
    }

    /**
     * 软光栅 args（NaniteRasterBinning 的简化等价）：把各 (实例, 材质段) 的
     * 压实三角形数原子累计进 rasterArgs[3]，供光栅 kernel 早退与动态上限。
     */
    private buildRasterArgsKernel(): ComputeNode {
        const M = this.m_materialCount;
        const counter = this.m_counter;
        const rasterArgs = this.m_rasterArgs;
        return Fn(() => {
            const m = instanceIndex;
            If(m.lessThan(uint(M)), () => {
                const segTris = atomicLoad(counter.element(m)).div(uint(3));
                If(segTris.greaterThan(uint(0)), () => {
                    atomicAdd(rasterArgs.element(uint(3)), segTris);
                });
            });
        })().compute(M);
    }

    /**
     * UE HierarchyTraversal 移植（层1种子并行版）：dispatch = 每实例 SEED_CAP 个线程。
     * 线程 0 判根：够细直接发射；太粗且可下探时，线程 1..SEED_CAP-1 各领根的一个子簇，
     * 从那里深度优先下探到各自的割叶（显式小栈）。跨线程会经 DAG 共享生成组到达同一簇，
     * visited 用 atomicExchange 抢占去重，恰一线程判定/发射。判定谓词与逐簇平铺版逐项
     * 等价（割集与 CPU 参考割 cut.ts 零差异，实机逐簇比对），子树剪枝消掉全量簇评估。
     * 根的子簇数超线程数时线程 0 兜底串行整棵；多根资产每根独占一个线程。
     */
    private buildMainKernel(): ComputeNode {
        const f = this.m_floats;
        const u = this.m_uints;
        // counter 布局（atomic 绑定）：[0, M) 材质计数、[M] 发射簇数、之后是每线程遍历栈区
        // （栈的推入/弹出走 atomicStore/atomicLoad）
        const counter = this.m_counter;
        const mask = this.m_mask;
        const n = this.m_clusterCount;
        const M = this.m_materialCount;
        const instances = this.m_uInstances;
        const table = this.m_instanceTable;
        const fLodError = this.m_fLodError;
        const fGroupLodBounds = this.m_fGroupLodBounds;
        const fGroupLodError = this.m_fGroupLodError;
        const uConsumer = this.m_uConsumer;
        const uRunOffset = this.m_uRunOffset;
        const uRunCount = this.m_uRunCount;
        const uRuns = this.m_uRuns;
        const uMaterialBase = this.m_uMaterialBase;
        const uMaterialEnd = this.m_uMaterialEnd;
        const uPageOf = this.m_uPageOf;
        const uGroupMaxPage = this.m_uGroupMaxPage;
        const uAvail = this.m_uAvail;
        const uGroupResident = this.m_uGroupResident;
        const uGroupSpan = this.m_uGroupSpan;
        const uArenaBase = this.m_uArenaBase;
        const uGroupChildOff = this.m_uGroupChildOff;
        const uGroupChildren = this.m_uGroupChildren;
        const uRoots = this.m_uRoots;
        const rootCount = this.m_rootCount;

        const instField = (instBase: Node, offset: number): Node =>
            table.element(instBase.add(uint(offset)));

        return Fn(() => {
            const t = instanceIndex;
            const inst = t.div(uint(SEED_CAP));
            const j = t.mod(uint(SEED_CAP));

            If(inst.lessThan(instances), () => {
                const instBase = inst.mul(uint(INSTANCE_STRIDE));
                const cam = vec3(
                    instField(instBase, INSTANCE_CAM),
                    instField(instBase, INSTANCE_CAM + 1),
                    instField(instBase, INSTANCE_CAM + 2)
                );
                const k = instField(instBase, INSTANCE_K);
                const target = instField(instBase, INSTANCE_TARGET);
                const planes: Node[] = [];
                for (let p = 0; p < 6; p++) {
                    const o = INSTANCE_PLANES + p * 4;
                    planes.push(
                        vec4(
                            instField(instBase, o),
                            instField(instBase, o + 1),
                            instField(instBase, o + 2),
                            instField(instBase, o + 3)
                        )
                    );
                }
                const uvpRows: Node[] = [];
                for (let r = 0; r < 4; r++) {
                    const o = INSTANCE_VIEW_PROJ + r * 4;
                    uvpRows.push(
                        vec4(
                            instField(instBase, o),
                            instField(instBase, o + 1),
                            instField(instBase, o + 2),
                            instField(instBase, o + 3)
                        )
                    );
                }

                const maskBase = inst.mul(uint(n));

                /**
                 * 发射一个割叶簇：状态标记 → 视锥 → HZB 遮挡 → 索引压实拷贝。
                 * 仅属主线程会走到（visited 抢占保证），状态写入无竞争。
                 */
                const emit = (c: Node, center: Node, radius: Node) => {
                    atomicStore(mask.element(maskBase.add(c)), uint(CLUSTER_STATE.inCut));
                    let nearest = dot(planes[0].xyz, center).add(planes[0].w);
                    for (let p = 1; p < 6; p++) {
                        nearest = min(nearest, dot(planes[p].xyz, center).add(planes[p].w));
                    }
                    If(nearest.greaterThan(radius.negate()), () => {
                        atomicStore(mask.element(maskBase.add(c)), uint(CLUSTER_STATE.frustumVisible));
                        const rect = this.occlusionRect(center, radius, k, cam, uvpRows);
                        const farthest = this.hzbFarthest(rect);
                        const occluded = this.m_shared.uOcclusion
                            .greaterThan(float(0.5))
                            .and(rect.tooBig.not())
                            .and(
                                farthest
                                    .mul(float(1.02))
                                    .add(float(0.05))
                                    .lessThan(rect.clip.w.sub(radius))
                            );
                        If(occluded.not(), () => {
                            atomicStore(mask.element(maskBase.add(c)), uint(CLUSTER_STATE.drawn));
                            atomicAdd(counter.element(uint(M)), uint(1));
                            // 发射：按 run 把索引原子追加到本实例本材质段的压实区
                            const runOffset = u.element(c.add(uint(uRunOffset)));
                            Loop({ name: 'run', end: u.element(c.add(uint(uRunCount))) }, ({ run }) => {
                                const at = runOffset.add(run).mul(uint(3)).add(uint(uRuns));
                                const mat = u.element(at);
                                const srcStart = u.element(at.add(uint(1)));
                                const count = u.element(at.add(uint(2)));
                                const dst = atomicAdd(counter.element(mat), count);
                                If(
                                    dst.add(count).lessThan(u.element(mat.add(uint(uMaterialEnd)))),
                                    () => {
                                        const outStart = u.element(mat.add(uint(uMaterialBase))).add(dst);
                                        // 打包实例号进索引值高 8 位：材质内 positionNode 从
                                        // vertex_index（= 索引缓冲值本身）解包实例与顶点
                                        const instBits = inst.mul(uint(1 << 24));
                                        // 发射期只登记描述符（每 run 4×u32）——真正的索引拷贝
                                        // 放到独立的 4 线程/run 并行内核（UE 式压实分离：
                                        // 种子线程内串行写数百万索引是旋转掉帧的根因）
                                        if (!g_skipCompact) {
                                            const runId = atomicAdd(this.m_runCount.element(uint(0)), uint(1));
                                            If(runId.lessThan(uint(GpuCutPipeline.RUNS_MAX)), () => {
                                                const qb = runId.mul(uint(5));
                                                const q = this.m_runQueue;
                                                q.element(qb).assign(outStart);
                                                q.element(qb.add(uint(1))).assign(
                                                    uint(this.m_uSrcIndexOff).add(srcStart)
                                                );
                                                q.element(qb.add(uint(2))).assign(count);
                                                q.element(qb.add(uint(3))).assign(instBits);
                                                // arena 基址：srcIndex 存的是簇内局部槽位
                                                q.element(qb.add(uint(4))).assign(u.element(c.add(uint(uArenaBase))));
                                            });
                                        }
                                    }
                                );
                            });
                        });
                    });
                };

                // ---- 从给定簇深度优先下探到割叶（谓词与 CPU 参考割 cut.ts 同构）----
                const traverseFrom = (c0: Node) => {
                    const stackBase = uint(M + 1)
                        .add(inst.mul(uint(this.m_counterStride)))
                        .add(j.mul(uint(SUBSTACK)));
                    const sp = uint(0).toVar();
                    // 认领初始簇：大组兜底时线程 0 可能已串行认领了这棵子树，别的线程到此让位
                    const prev0 = atomicMax(mask.element(maskBase.add(c0)), uint(CLUSTER_STATE.visited));
                    If(prev0.equal(uint(0)), () => {
                    atomicStore(counter.element(stackBase), c0);
                    sp.assign(uint(1));
                    Loop({ name: 'visit', end: uint(n) }, () => {
                        If(sp.greaterThan(uint(0)), () => {
                            sp.subAssign(uint(1));
                            const c = atomicLoad(counter.element(stackBase.add(sp))).toVar();
                            // 【二分】标量门控对照：loadedPages 顺序语义
                            If(u.element(c.add(uint(uAvail))).equal(uint(1)), () => {
                                If(true, () => {
                                    const gen = u.element(c);
                                    const noGen = gen.equal(uint(NONE));
                                    const genIdx = select(noGen, uint(0), gen);
                                    const unresolved = noGen
                                        .not()
                                        .and(
                                            u.element(genIdx.add(uint(uGroupResident))).lessThan(
                                                u.element(genIdx.add(uint(uGroupSpan)))
                                            )
                                        );
                                    // 消费者组够细时父簇在割里：整棵子树剪枝
                                    const noGroup = u.element(c.add(uint(uConsumer))).equal(uint(NONE));
                                    const g = select(noGroup, uint(0), u.element(c.add(uint(uConsumer))));
                                    const group = this.sphereAt(g.mul(uint(4)).add(uint(fGroupLodBounds)));
                                    const coarse = noGroup.or(
                                        this.screenError(
                                            f.element(g.add(uint(fGroupLodError))),
                                            group.center,
                                            group.radius,
                                            k,
                                            cam
                                        ).greaterThan(target)
                                    );
                                    If(coarse, () => {
                                        const { center, radius } = this.sphereAt(c.mul(uint(4)));
                                        const fine = this.screenError(
                                            f.element(c.add(uint(fLodError))),
                                            center,
                                            radius,
                                            k,
                                            cam
                                        )
                                            .lessThanEqual(target)
                                            .or(noGen)
                                            .or(unresolved);
                                        If(fine, () => {
                                            emit(c, center, radius);
                                        }).Else(() => {
                                            // 太粗：下探生成组的全部子簇（子页未全加载时 fine 已兜底为叶簇）
                                            If(noGen.or(unresolved).not(), () => {
                                                const off = u.element(genIdx.add(uint(uGroupChildOff)));
                                                const end = u.element(
                                                    genIdx.add(uint(uGroupChildOff)).add(uint(1))
                                                );
                                                Loop({ name: 'push', end: end.sub(off) }, ({ push }) => {
                                                    const child = u.element(
                                                        uint(uGroupChildren).add(off).add(push)
                                                    );
                                                    // 入栈即认领：atomicMax 返回旧值，恰一线程拿到 0，
                                                    // 重复入栈从源头消失（栈压回到纯树前沿）；栈满先检查
                                                    // 不认领（若别处还有路径可到，留给那条路径）
                                                    If(sp.lessThan(uint(SUBSTACK)), () => {
                                                        const prevC = atomicMax(
                                                            mask.element(maskBase.add(child)),
                                                            uint(CLUSTER_STATE.visited)
                                                        );
                                                        If(prevC.equal(uint(0)), () => {
                                                            atomicStore(
                                                                counter.element(stackBase.add(sp)),
                                                                child
                                                            );
                                                            sp.addAssign(uint(1));
                                                        });
                                                    });
                                                });
                                            });
                                        });
                                    });
                                });
                            });
                        });
                    });
                    });
                };

                if (rootCount === 1) {
                    // 单根资产（常规情形）：线程 0 判根，线程 1.. 各领一个子簇
                    const root = u.element(uint(uRoots));
                    const rootSphere = this.sphereAt(root.mul(uint(4)));
                    const rootLoaded = u.element(root.add(uint(uAvail))).equal(uint(1));
                    const genR = u.element(root);
                    const noGenR = genR.equal(uint(NONE));
                    const genIdxR = select(noGenR, uint(0), genR);
                    const unresolvedR = noGenR
                        .not()
                        .and(u.element(genIdxR.add(uint(uGroupResident))).lessThan(
                            u.element(genIdxR.add(uint(uGroupSpan)))
                        ));
                    const fineR = this.screenError(
                        f.element(root.add(uint(fLodError))),
                        rootSphere.center,
                        rootSphere.radius,
                        k,
                        cam
                    )
                        .lessThanEqual(target)
                        .or(noGenR)
                        .or(unresolvedR);
                    const descendR = fineR.not().and(noGenR.not()).and(unresolvedR.not());

                    If(j.equal(uint(0)), () => {
                        If(rootLoaded, () => {
                            If(fineR, () => {
                                emit(root, rootSphere.center, rootSphere.radius);
                            }).Else(() => {
                                If(descendR, () => {
                                    // 子簇数超线程数：线程 0 兜底串行整棵（罕见路径，不丢覆盖）
                                    const off = u.element(genIdxR.add(uint(uGroupChildOff)));
                                    const end = u.element(genIdxR.add(uint(uGroupChildOff)).add(uint(1)));
                                    If(end.sub(off).greaterThan(uint(SEED_CAP - 1)), () => {
                                        traverseFrom(root);
                                    });
                                });
                            });
                        });
                    });
                    If(j.greaterThan(uint(0)), () => {
                        // 每线程重算根判定（结果一致）；子簇自带页 gate
                        If(descendR, () => {
                            const off = u.element(genIdxR.add(uint(uGroupChildOff)));
                            const end = u.element(genIdxR.add(uint(uGroupChildOff)).add(uint(1)));
                            const childIdx = j.add(off).sub(uint(1));
                            If(childIdx.lessThan(end), () => {
                                traverseFrom(u.element(uint(uGroupChildren).add(childIdx)));
                            });
                        });
                    });
                } else {
                    // 多根资产：每根独占一个线程全量下探
                    If(j.lessThan(uint(rootCount)), () => {
                        traverseFrom(u.element(uint(uRoots).add(j)));
                    });
                }
            });
        })().computeKernel([64, 1, 1]);
    }

    // -------------------------------------------------------------------------
    // 每帧
    // -------------------------------------------------------------------------

    /**
     * 阶段一：CPU 实例表更新 + reset 派发（共享诊断清零也在本阶段，幂等）。
     * 返回视图指纹是否变化——false 时后续阶段（HZB/main/copy/finalize）整段跳过。
     * 分阶段的原因：共享 HZB 归约必须先于所有 pipeline 的 main（main 读 HZB），
     * 而各 pipeline 的 reset 清共享计数必须先于所有 main（main 原子累加）——
     * 单方法"reset→hzb→main"的旧顺序在多 pipeline 下会互相清掉对方的产出。
     */
    prepareInstances(
        renderer: ComputeRenderer,
        camera: Camera,
        models: Matrix4[],
        viewportHeight: number,
        occlusion: OcclusionSource | null = null
    ): boolean {
        const count = Math.min(models.length, this.maxInstances);
        // 页可用性派生必须在视图指纹早退之前：页加载只改 pageBitmap、不改视图指纹，
    // 缓存命中跳过时若不同步派生，avail/arenaBase 冻结在旧页快照 → 新页簇被割集
    // 全关（实机：7/7 页后 drawn=0）。
        this.refreshAvailability();
        // ---- 视图指纹（1/4096 精度；量化误差只会让缓存更早失效，不会漏更新）----
        let h = 2166136261 >>> 0;
        const mix = (v: number): void => {
            h ^= Math.round(v * 4096) >>> 0;
            h = Math.imul(h, 16777619) >>> 0;
        };
        for (const e of camera.matrixWorld.elements) mix(e);
        for (const e of camera.projectionMatrix.elements) mix(e);
        mix(viewportHeight);
        mix(this.m_errorTargetPx);
        mix(this.loadedPages);
        mix(count);
        for (let i = 0; i < count; i++) {
            for (const e of models[i].elements) mix(e);
        }
        if (occlusion) {
            mix((occlusion.depthTexture as { id?: number }).id ?? 0);
        } else {
            mix(-1);
        }
        const viewKey = `${h.toString(16)}:${count}`;
        if (viewKey === this.m_viewKey) {
            return false;
        }
        this.m_viewKey = viewKey;
        this.m_activeInstanceCount = count;
        const n = this.m_clusterCount;
        const M = this.m_materialCount;
        const view = new Matrix4()
            .compose(camera.position, camera.quaternion, camera.scale)
            .invert();
        const perspective = camera as { fov?: number };
        const k =
            perspective.fov !== undefined
                ? viewportHeight / (2 * Math.tan((0.5 * perspective.fov * Math.PI) / 180))
                : 1;
        // uOcclusion/uViewport 由共享资源在 setOcclusionSource 内自维护
        const occlusionOn = occlusion !== null && this.m_shared.setOcclusionSource(renderer, occlusion);

        const data = this.m_instanceData;
        const viewModel = new Matrix4();
        const mvp = new Matrix4();
        const uvp = new Matrix4();
        const inverseModel = new Matrix4();
        const camLocal = new Vector3();
        const frustum = new Frustum();
        for (let i = 0; i < count; i++) {
            viewModel.multiplyMatrices(view, models[i]);
            mvp.multiplyMatrices(camera.projectionMatrix, viewModel);
            inverseModel.copy(viewModel).invert();
            camLocal.set(0, 0, 0).applyMatrix4(inverseModel);
            frustum.setFromProjectionMatrix(mvp, camera.coordinateSystem, camera.reversedDepth);
            // UE per-instance cut: cluster errors are in the asset's local
            // units, so the screen error must scale with the instance's max
            // axis scale — a scaled-up instance cuts finer, a shrunk one
            // coarser. Unscaled instances keep k unchanged (exact identity).
            const mEl = models[i].elements;
            const maxScale = Math.max(
                Math.hypot(mEl[0], mEl[1], mEl[2]),
                Math.hypot(mEl[4], mEl[5], mEl[6]),
                Math.hypot(mEl[8], mEl[9], mEl[10])
            );
            const base = i * INSTANCE_STRIDE;
            const scaleFix = k * maxScale;
            data[base + INSTANCE_CAM] = camLocal.x;
            data[base + INSTANCE_CAM + 1] = camLocal.y;
            data[base + INSTANCE_CAM + 2] = camLocal.z;
            data[base + INSTANCE_K] = scaleFix;
            data[base + INSTANCE_TARGET] = this.m_errorTargetPx;
            data[base + INSTANCE_LOADED_PAGES] = this.loadedPages;
            for (let p = 0; p < 6; p++) {
                const plane = frustum.planes[p];
                const o = base + INSTANCE_PLANES + p * 4;
                data[o] = plane.normal.x;
                data[o + 1] = plane.normal.y;
                data[o + 2] = plane.normal.z;
                data[o + 3] = plane.constant;
            }
            if (occlusionOn && occlusion) {
                uvp.multiplyMatrices(occlusion.projection, viewModel);
                const e = uvp.elements;
                for (let r = 0; r < 4; r++) {
                    const o = base + INSTANCE_VIEW_PROJ + r * 4;
                    data[o] = e[r];
                    data[o + 1] = e[4 + r];
                    data[o + 2] = e[8 + r];
                    data[o + 3] = e[12 + r];
                }
            }
        }
        this.m_uInstances.value = count;
        this.m_instanceTableAttr.needsUpdate = true;
        // 软光栅用：每实例 RTE 世界矩阵（列主序）
        for (let i = 0; i < count; i++) {
            this.m_modelsData.set(models[i].elements, i * 16);
        }
        this.m_modelsAttr.needsUpdate = true;
        if (count > 0) {
            this.m_lastCamLocal.set(
                data[INSTANCE_CAM],
                data[INSTANCE_CAM + 1],
                data[INSTANCE_CAM + 2]
            );
        }
        this.m_lastK = k;

        // dispatch 按实际实例数精确派发（computeKernel 节点允许 dispatchSize；
        // 单维 ≤65535，超出折 y 维，instanceIndex 线性展开等价平铺）
        // 本阶段只派发 reset（清计数/mask/共享队列计数）；main 留给 dispatchMain
        // ——共享 HZB 归约必须插在两者之间（main 读 HZB）
        const per = Math.max(n, M + 1);
        const wg = Math.ceil((count * per) / 64);
        const gx = Math.min(wg, 65535);
        const gy = Math.ceil(wg / 65535);
        renderer.compute(this.m_resetKernel, [gx, gy, 1]);
        return true;
    }

    /** 阶段三：main 派发（层1种子并行遍历，每实例 SEED_CAP 线程）。prepare=true 后调用。 */
    dispatchMain(renderer: ComputeRenderer): void {
        const count = Math.min(this.m_activeInstanceCount, this.maxInstances);
        const wgMain = Math.ceil((count * SEED_CAP) / 64);
        const mgy = Math.ceil(wgMain / 65535);
        renderer.compute(this.m_mainKernel, [Math.min(wgMain, 65535), mgy, 1]);
    }

    /** 阶段四+五：压实拷贝（own 队列，每 run 4 线程）+ finalize（间接命令）。 */
    dispatchCopyAndFinalize(renderer: ComputeRenderer): void {
        if (!g_skipCompact) {
            const wgCopy = Math.ceil((GpuCutPipeline.RUNS_MAX * 5) / 64);
            const cgy = Math.ceil(wgCopy / 65535);
            renderer.compute(this.m_compactCopyKernel, [Math.min(wgCopy, 65535), cgy, 1]);
        }
        renderer.compute(this.m_finalizeKernel);
    }

    /**
     * 单 pipeline 兼容入口：三阶段顺序执行（reset → 共享 HZB → main → copy →
     * finalize，与旧逐 pipeline 顺序一致）。
     */
    updateInstances(
        renderer: ComputeRenderer,
        camera: Camera,
        models: Matrix4[],
        viewportHeight: number,
        occlusion: OcclusionSource | null = null
    ): void {
        if (this.prepareInstances(renderer, camera, models, viewportHeight, occlusion)) {
            this.m_shared.dispatchHzb(renderer);
            this.dispatchMain(renderer);
            this.dispatchCopyAndFinalize(renderer);
        }
    }

    /** 单实例兼容入口（旧调用方/本仓图元） */
    update(
        renderer: ComputeRenderer,
        camera: Camera,
        model: Matrix4,
        viewportHeight: number,
        occlusion: OcclusionSource | null = null
    ): void {
        this.updateInstances(renderer, camera, [model], viewportHeight, occlusion);
    }

    /** 最近一帧是否启用了遮挡剔除（委托共享资源，跨 pipeline 一致） */
    get occlusionActive(): boolean {
        return this.m_shared.occlusionActive;
    }

    /** 最近一帧喂给内核的相机局部位置（资源局部）与"距离 1 处像素/世界单位"（调试 / 验收用） */
    get lastView(): Readonly<{ camLocal: Readonly<Vector3>; k: number }> {
        return { camLocal: this.m_lastCamLocal, k: this.m_lastK };
    }

    private readonly m_lastCamLocal = new Vector3();
    private m_lastK = 0;

    /** 最近一次回读的状态（可能滞后若干帧） */
    get stats(): Readonly<GpuCutStats> {
        return this.m_stats;
    }

    /** 最近一次回读的簇状态表（验收用） */
    get clusterStates(): Uint32Array | null {
        return this.m_lastMask;
    }

    /**
     * 异步回读状态表与计数（显示 / 验收用；渲染路径不依赖它）。同一时刻只允许一个
     * 挂起的回读，返回是否发起了新的回读。
     */
    requestStats(renderer: ComputeRenderer): boolean {
        const read = renderer.getArrayBufferAsync?.bind(renderer);
        if (this.m_readbackPending || !read) return false;
        this.m_readbackPending = true;
        void (async () => {
            try {
                const [counterBuf, maskBuf] = await Promise.all([
                    read(this.m_counterAttr),
                    read(this.m_maskAttr)
                ]);
                const counter = new Uint32Array(counterBuf);
                const mask = new Uint32Array(maskBuf);
                let cut = 0;
                let frustum = 0;
                let drawn = 0;
                for (let i = 0; i < mask.length; i++) {
                    const s = mask[i];
                    if (s >= CLUSTER_STATE.inCut) cut++;
                    if (s >= CLUSTER_STATE.frustumVisible) frustum++;
                    if (s >= CLUSTER_STATE.drawn) drawn++;
                }
                const indexCounts: number[] = [];
                let indices = 0;
                for (let m = 0; m < this.m_materialCount; m++) {
                    indexCounts.push(counter[m]);
                    indices += counter[m];
                }
                this.m_lastMask = mask;
                this.m_stats.cutClusters = cut;
                this.m_stats.frustumClusters = frustum;
                this.m_stats.drawnClusters = drawn;
                this.m_stats.indexCounts = indexCounts;
                this.m_stats.triangles = indices / 3;
            } catch (err) {
                console.error('Nanite GPU 割状态回读失败', err);
            } finally {
                this.m_readbackPending = false;
            }
        })();
        return true;
    }

    // ---- 软光栅（NaniteSoftwareRaster）消费的只读视图 ----
    /** 每材质段压实索引计数（atomic u32；raster 用 atomicLoad 读） */
    get counterNode(): StorageNode {
        return this.m_counter;
    }
    /** 压实索引缓冲（只读；元素 = 共享顶点池的绝对下标） */
    get compactNode(): StorageNode {
        return this.m_compact;
    }
    /** 每实例 RTE 世界矩阵（float × 16/实例，列主序） */
    get modelsNode(): StorageNode {
        return this.m_models;
    }
    /** 每实例 RTE 世界矩阵的 CPU 源数组（float × 16/实例，列主序）——软光栅 CPU 预算 MVP 用 */
    get modelsData(): Float32Array {
        return this.m_modelsData;
    }
    get materialCountValue(): number {
        return this.m_materialCount;
    }
    get materialBase(): Uint32Array {
        return this.data.materialBase;
    }
    get materialCapacity(): Uint32Array {
        return this.data.materialCapacity;
    }
    get compactCapacity(): number {
        return this.data.compactCapacity;
    }
    /** 软光栅 args：元素 3 = 本帧可见三角形总数（atomic） */
    get rasterArgsNode(): StorageNode {
        return this.m_rasterArgs;
    }
    /** uint 打包缓冲（材质段基址表在其内，软光栅分段定位用） */
    get uintsNode(): StorageNode {
        return this.m_uints;
    }
    /** uints 内材质段基址表偏移 */
    get materialBaseOffset(): number {
        return this.m_uMaterialBase;
    }
    get rasterArgsKernel(): ComputeNode {
        return this.m_rasterArgsKernel;
    }
    /** 计数缓冲原始属性（诊断读回用） */
    get counterAttribute(): StorageBufferAttribute {
        return this.m_counterAttr;
    }
}
