/* Copyright (C) 2025 flywave.gl contributors */

import type { NaniteResource } from './resource';

/**
 * 运行时割（参考实现，Phase B 的 CPU 选割与 CLI crack 测试共用）：
 *
 *   从根簇出发；簇的屏幕空间误差 = lodError × 像素/世界单位（按其 LOD 球最近距离）
 *   误差 ≤ errorTargetPx（足够精细）或是叶 → 画入割；否则下探 groups[gen].children。
 *
 * 无裂缝性来自构建期不变量：父簇与子簇沿组边界几何完全一致 + 割按
 * lodError（组一致性数据）单调下探。
 */

export interface CutView {
    /** 相机位置（资源局部坐标） */
    position: ArrayLike<number>;
    /** 垂直视场角（度） */
    fovYDeg: number;
    /** 视口高度（像素） */
    viewportHeight: number;
    /** 目标屏幕误差（像素）——语义同 UE r.Nanite.MaxPixelsPerEdge=1 的默认割 */
    errorTargetPx: number;
    /** 距离下限（屏幕误差距离式的防零钳制）；缺省 1。GPU 割与此同口径，勿喂相机 near 平面 */
    near?: number;
}

/** 距离 d（米）处的像素/世界单位换算 */
export function pixelsPerUnit(distance: number, fovYDeg: number, viewportHeight: number): number {
    const d = Math.max(distance, 1e-3);
    return viewportHeight / (2 * Math.tan((0.5 * fovYDeg * Math.PI) / 180) * d);
}

/**
 * 计算割。返回画入割的簇 id 集合。
 * 割中三角数 = 割的 LOD 三角预算（可用于统计/断言）。
 *
 * 分页可用性门控（v3）：子簇未全部加载的组不许下探——太粗的簇在组可解析前
 * 暂当叶簇画（粗层页先加载，父簇先于子簇可用，被访问的簇恒已加载）。
 * 页按序加载到全量后，门控恒通过，割与 v2 语义一致。
 */
export function computeCut(
    resource: NaniteResource,
    view: CutView,
    cut: Set<number> = new Set()
): Set<number> {
    cut.clear();
    const near = view.near ?? 1;
    const loadedPages = resource.loadedPages;
    // visited 防重：同组父簇共享生成组（下探 children 含兄弟），每簇至多判定
    // 一次——既无指数爆炸也无漏画（"按组丢弃兄弟"会丢掉该画/该下探的簇）。
    const visited = new Set<number>();
    const stack: number[] = resource.rootClusters.slice();
    while (stack.length > 0) {
        const c = stack.pop() as number;
        if (visited.has(c)) continue;
        visited.add(c);
        const sphere = resource.clusterLodBounds(c);
        const dx = sphere[0] - view.position[0];
        const dy = sphere[1] - view.position[1];
        const dz = sphere[2] - view.position[2];
        const distance = Math.max(Math.sqrt(dx * dx + dy * dy + dz * dz) - sphere[3], near);
        const errPx =
            resource.clusterLodError(c) *
            pixelsPerUnit(distance, view.fovYDeg, view.viewportHeight);
        const genGroup = resource.clusterGeneratingGroup(c);
        const resolvable = genGroup < 0 || resource.groupMaxPage(genGroup) < loadedPages;
        if (errPx <= view.errorTargetPx || !resolvable) {
            cut.add(c);
        } else {
            const children = resource.groupChildren(genGroup);
            for (let i = 0; i < children.length; i++) {
                const child = children[i] as number;
                if (!visited.has(child)) stack.push(child);
            }
        }
    }
    return cut;
}

/** 割的三角数 */
export function cutTriangles(resource: NaniteResource, cut: Set<number>): number {
    let tris = 0;
    for (const c of cut) tris += resource.clusterTriangles(c);
    return tris;
}
