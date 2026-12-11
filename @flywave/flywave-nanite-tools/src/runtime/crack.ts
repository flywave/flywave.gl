/* Copyright (C) 2025 flywave.gl contributors */

import type { MeshSection } from '../build/types';
import { computeCut, cutTriangles } from './cut';
import type { CutView } from './cut';
import type { NaniteResource } from './resource';

/**
 * 裂缝测试（验收判据 = UE Nanite 构建器的真不变量：组边界锁的构建后验证）：
 *
 * UE FCluster::SimplifyTriangles 对**组外部边**两端 LockPosition（按位置，全部副本），
 * 保证任何割在组边界两侧的位置身份一致。据此对一组环绕相机的割逐边验证：
 *
 *   - **簇间边**（同一割内被 ≥2 个不同簇引用的位置对）必须两侧各有 ≥1 张面——
 *     某侧 0 面 = 组边界锁被违反（锁位置被折叠合并/承载面被单侧折掉）= 真裂缝，
 *     混合割会在组界看到撕缝。
 *   - **单簇内部**的开边不判败：UE 简化器无流形断言，叶子卡片（蝴蝶结）对角线
 *     的单面折叠让源闭边变开是合法卡片粗化（cut 一致、无跨组错位）。
 *   - 计数 >2（非流形/T 形）记录但不判败；退化边（两端同位置）跳过。
 *
 * 判据依据：Engine/Source/Developer/NaniteBuilder/Private/Cluster.cpp SimplifyTriangles
 * （LockedEdges 构建与简化后按位置对重标）+ MeshSimplifier EvaluateMerge（锁惩罚制）。
 */

export interface CrackReport {
    views: Array<{
        distance: number;
        cutClusters: number;
        triangles: number;
        multiEdges: number;
        /** 无源锚（简化内部位移 > 容差）的角点出现次数；不参与跨簇锁校验。 */
        unanchored: number;
        errors: string[];
    }>;
    ok: boolean;
}

/**
 * 位置身份：源锚定的确定性映射。
 *
 * 源位置先精确注册（float 值 → 稳定 id，即 v2 语义）；weldEpsilon > 0 时再建一个
 * 以源位置为锚点的空间哈希，任何角点（源或解码后）映射到**最近的源位置 id**——
 * 确定性纯函数，无注册顺序依赖。量化 v3 资源的解码副本恒离自己的源顶点最近
 * （噪声 ≤ 半量化步 ≪ 源副本间距），跨簇副本因此必然同 id；源资产自身的缝点
 * 副本（可能相距 ~0.1mm）各归各的锚，边身份两侧一致。
 */
class PositionIds {
    private m_map = new Map<string, number>();
    /** 锚点（源位置）的空间哈希：cell → 锚点下标列表 */
    private m_grid = new Map<string, number[]>();
    private m_epsilon: number;
    /** cell 尺寸 ≥ epsilon，保证 ±1 邻域覆盖 epsilon 半径 */
    private m_cell: number;
    private m_anchors: Array<[number, number, number]> = [];

    constructor(epsilon = 0) {
        this.m_epsilon = epsilon;
        this.m_cell = epsilon > 0 ? epsilon : 1;
    }

    /** 注册一个源位置，返回其稳定 id（精确匹配；重复位置复用 id） */
    anchor(x: number, y: number, z: number): number {
        const key = `${x},${y},${z}`;
        let id = this.m_map.get(key);
        if (id === undefined) {
            id = this.m_anchors.length;
            this.m_map.set(key, id);
            this.m_anchors.push([x, y, z]);
            if (this.m_epsilon > 0) {
                const { cx, cy, cz } = this.cellOf(x, y, z);
                const gk = `${cx},${cy},${cz}`;
                const list = this.m_grid.get(gk);
                if (list) list.push(id);
                else this.m_grid.set(gk, [id]);
            }
        }
        return id;
    }

    private cellOf(x: number, y: number, z: number): { cx: number; cy: number; cz: number } {
        return {
            cx: Math.round(x / this.m_cell),
            cy: Math.round(y / this.m_cell),
            cz: Math.round(z / this.m_cell)
        };
    }

    /** 角点 → 源锚 id。epsilon = 0 时即精确匹配；否则取**最近**源锚（无接受半径门——
     *  同一简化位置的两份副本相差 ≤ 量化步，最近锚恒相同；带门的版本会在容差边界把
     *  一份判锚、另一份判"未锚定"，同一逻辑边两侧 key 失配 → 假悬空） */
    id(x: number, y: number, z: number): number {
        if (this.m_epsilon <= 0) {
            return this.anchor(x, y, z);
        }
        const { cx, cy, cz } = this.cellOf(x, y, z);
        let best = -1;
        let bestDist = Infinity;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                for (let dz = -1; dz <= 1; dz++) {
                    const list = this.m_grid.get(`${cx + dx},${cy + dy},${cz + dz}`);
                    if (!list) continue;
                    for (const id of list) {
                        const [px, py, pz] = this.m_anchors[id];
                        const dd = (px - x) * (px - x) + (py - y) * (py - y) + (pz - z) * (pz - z);
                        if (dd < bestDist) {
                            bestDist = dd;
                            best = id;
                        }
                    }
                }
            }
        }
        return best;
    }

    get size(): number {
        return this.m_anchors.length;
    }

    /** 身份容差（m）；0 = 精确模式 */
    get tolerance(): number {
        return this.m_epsilon;
    }

    /** 锚 id 的坐标（未锚定 id 返回 null） */
    anchorPos(id: number): [number, number, number] | null {
        return this.m_anchors[id] ?? null;
    }

    /** 调试：锚 id 的坐标 */
    describe(id: number): string {
        const [x, y, z] = this.m_anchors[id] ?? [NaN, NaN, NaN];
        return `(${x?.toFixed?.(5)},${y?.toFixed?.(5)},${z?.toFixed?.(5)})`;
    }

    /** 角点邻域内的全部锚 id（eps = 0 → 精确 id 或空） */
    nearIds(x: number, y: number, z: number): number[] {
        if (this.m_epsilon <= 0) {
            const key = `${x},${y},${z}`;
            const id = this.m_map.get(key);
            return id === undefined ? [] : [id];
        }
        const { cx, cy, cz } = this.cellOf(x, y, z);
        const out: number[] = [];
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                for (let dz = -1; dz <= 1; dz++) {
                    const list = this.m_grid.get(`${cx + dx},${cy + dy},${cz + dz}`);
                    if (!list) continue;
                    for (const id of list) {
                        const [px, py, pz] = this.m_anchors[id];
                        const dd = (px - x) * (px - x) + (py - y) * (py - y) + (pz - z) * (pz - z);
                        if (dd <= this.m_epsilon * this.m_epsilon) out.push(id);
                    }
                }
            }
        }
        return out;
    }
}

/** 无向边键（id < 2^26，乘积组合） */
function edgeKey(a: number, b: number): number {
    return a < b ? a * 67108864 + b : b * 67108864 + a;
}

/** 三角形 soup 的边计数（退化边跳过） */
function countEdges(
    tris: ArrayLike<number>,
    resolve: (x: number, y: number, z: number) => number,
    counts: Map<number, number>
): void {
    for (let i = 0; i + 8 < tris.length; i += 9) {
        const a = resolve(tris[i], tris[i + 1], tris[i + 2]);
        const b = resolve(tris[i + 3], tris[i + 4], tris[i + 5]);
        const c = resolve(tris[i + 6], tris[i + 7], tris[i + 8]);
        for (const [x, y] of [
            [a, b],
            [b, c],
            [c, a]
        ]) {
            if (x === y) continue;
            const key = edgeKey(x, y);
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
    }
}

export function crackTest(
    resource: NaniteResource,
    sections: MeshSection[],
    boundsMin: ArrayLike<number>,
    boundsMax: ArrayLike<number>,
    distances: number[] = [0.6, 2, 6, 25, 100],
    /**
     * 位置身份容差（m）。0 = 精确位匹配（v2 资源，割三角形与源逐位一致）；
     * > 0 = 源锚定最近邻映射：源位置先精确注册为锚，资源侧角点取最近源锚，
     * 容差是接受半径（须 ≥ 量化步长的数倍，盖过解码位移）。
     */
    weldEpsilon = 0
): CrackReport {
    const registry = new PositionIds(weldEpsilon);
    const report: CrackReport = { views: [], ok: true };

    // 源网格的开边集合（原始边界）：源侧恒用精确锚注册（判据豁免真边界开边）
    const sourceOpen = new Set<number>();
    {
        const counts = new Map<number, number>();
        for (const section of sections) {
            const p = section.positions;
            const idx = section.indices;
            const soup = new Float32Array(idx.length * 3);
            for (let i = 0; i < idx.length; i++) {
                const v = idx[i];
                soup[i * 3] = p[v * 3];
                soup[i * 3 + 1] = p[v * 3 + 1];
                soup[i * 3 + 2] = p[v * 3 + 2];
            }
            countEdges(soup, (x, y, z) => registry.anchor(x, y, z), counts);
        }
        for (const [key, count] of counts) {
            if (count === 1) sourceOpen.add(key);
        }
    }

    const center = [
        0.5 * (boundsMin[0] + boundsMax[0]),
        0.5 * (boundsMin[1] + boundsMax[1]),
        0.5 * (boundsMin[2] + boundsMax[2])
    ];
    const radius = 0.5 * Math.hypot(
        boundsMax[0] - boundsMin[0],
        boundsMax[1] - boundsMin[1],
        boundsMax[2] - boundsMin[2]
    );

    for (const dist of distances) {
        const d = dist * radius * 2;
        const errors: string[] = [];
        let totalClusters = 0;
        let totalTris = 0;
        let totalMulti = 0;
        let totalUnanchored = 0;
        for (let k = 0; k < 8; k++) {
            const angle = (k / 8) * Math.PI * 2;
            const elev = k % 2 === 0 ? 0.35 : 1.2;
            const view: CutView = {
                position: [
                    center[0] + d * Math.cos(angle) * Math.cos(elev),
                    center[1] + d * Math.sin(angle) * Math.cos(elev),
                    center[2] + d * Math.sin(elev)
                ],
                fovYDeg: 60,
                viewportHeight: 1080,
                errorTargetPx: 1
            };
            const cut = computeCut(resource, view);
            totalClusters += cut.size;
            totalTris += cutTriangles(resource, cut);

            const counts = new Map<number, number>();
            const provenance = new Map<number, Array<[number, number, number, number]>>();
            const anchorClusters = new Map<number, Set<number>>();
            for (const c of cut) {
                const tris = resource.clusterTrianglesPositions(c);
                for (let i = 0; i + 8 < tris.length; i += 9) {
                    const trio = [0, 3, 6].map(o => [tris[i + o], tris[i + o + 1], tris[i + o + 2]] as [number, number, number]);
                    const ids = trio.map(p => registry.id(p[0], p[1], p[2]));
                    // 无源锚 = 简化内部位移超过 weld 容差；它没有跨簇位置身份，
                    // 不能参与锁校验（旧实现把 -1 当 id 编码，会产出 NaN 锚/假悬空）。
                    if (ids.some(id => id < 0)) {
                        totalUnanchored++;
                        continue;
                    }
                    for (const id of ids) {
                        const set = anchorClusters.get(id);
                        if (set) set.add(c);
                        else anchorClusters.set(id, new Set([c]));
                    }
                    for (const [x, y] of [[0, 1], [1, 2], [2, 0]] as const) {
                        if (ids[x] === ids[y]) continue;
                        const k = edgeKey(ids[x], ids[y]);
                        counts.set(k, (counts.get(k) ?? 0) + 1);
                        const arr = provenance.get(k) ?? [];
                        arr.push([c, trio[x][0], trio[x][1], trio[x][2]]);
                        provenance.set(k, arr);
                    }
                }
            }
            if (process.env.NANITE_CRACK_DEBUG) {
                for (const [k, n] of counts) {
                    if (n === 1 && !sourceOpen.has(k)) {
                        const b = k % 67108864;
                        const a = (k - b) / 67108864;
                        const arr = provenance.get(k) ?? [];
                        console.error(`[crack-debug] dist=${dist} 悬空 (${a},${b}) 三角来自簇 ${arr.map(x => x[0])} 角点 ${arr.map(x => x.slice(1).map(v => v.toFixed(5)).join(','))}`);
                        console.error(`[crack-debug]   锚a=${registry.describe(a)} 锚b=${registry.describe(b)}`);
                        // 割内含任一端锚的全部三角形（含簇层级），找伙伴三角的解析分歧
                        const fromAny: string[] = [];
                        for (const c of cut) {
                            const tris = resource.clusterTrianglesPositions(c);
                            for (let i = 0; i + 8 < tris.length; i += 9) {
                                const trio = [0, 3, 6].map(o => [tris[i + o], tris[i + o + 1], tris[i + o + 2]] as [number, number, number]);
                                const ids = trio.map(p => registry.id(p[0], p[1], p[2]));
                                if (ids.includes(a) || ids.includes(b)) {
                                    fromAny.push(`c${c}(L${resource.clusterMisc(c)[0]},${resource.clusterTriangles(c)}t) ids[${ids}] ${trio.map(p => p.map(v => v.toFixed(4)).join(',')).join(' | ')}`);
                                }
                            }
                        }
                        for (const line of fromAny.slice(0, 12)) console.error(`[crack-debug]   ${line}`);
                        break;
                    }
                }
            }
            let multi = 0;
            for (const [key, count] of counts) {
                if (count > 2) {
                    multi++;
                    continue;
                }
                if (count !== 1) continue; // count==2：闭边 ✓
                if (sourceOpen.has(key)) continue; // 源开边：模型真边界/卡片外沿 ✓
                // UE 真不变量（组边界锁的构建后验证）：**两端**锚都被割内 ≥2 个簇
                // 引用 ⇒ 这条边是簇间边界，锁位置两侧共享——单面 = 另一侧承载面
                // 被折掉或端点被移动 = 锁被违反 = 真裂缝（混合割会看到组界撕缝）。
                // 只有一端共享、另一端只属于单簇 ⇒ 这是单簇内部边（共享端点只是
                // 恰好被别的簇在别处引用）；两端都只被 1 簇引用 ⇒ 单簇内部开边 =
                // UE 合法的卡片粗化（蝴蝶结对角线）。两种都不判败。
                const b = key % 67108864;
                const a = (key - b) / 67108864;
                const ca = anchorClusters.get(a);
                const cb = anchorClusters.get(b);
                if (ca && cb && ca.size >= 2 && cb.size >= 2) {
                    errors.push(
                        `悬空边 key=${key}（簇间边界单侧丢面：锚a=${registry.describe(a)} ×${ca?.size ?? 0}簇 锚b=${registry.describe(b)} ×${cb?.size ?? 0}簇）`
                    );
                    if (errors.length >= 5) break;
                }
            }
            totalMulti += multi;
        }
        if (errors.length > 0) report.ok = false;
        report.views.push({
            distance: dist,
            cutClusters: totalClusters,
            triangles: totalTris,
            multiEdges: totalMulti,
            unanchored: totalUnanchored,
            errors
        });
    }
    void registry.size;
    return report;
}

/**
 * 悬空判定的端点容差放行：可疑边的两端各取容差内锚集合，任一组合命中源开边即
 * 不算裂缝。身份解析在源缝副本/退化条带（mm 级密集点）上有歧义，这类假阳性必须
 * 放行；真裂缝的几何缺口是宏观的，不会被放行。
 */
