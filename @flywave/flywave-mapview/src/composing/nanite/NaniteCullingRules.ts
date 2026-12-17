/* Copyright (C) 2025 flywave.gl contributors */

/**
 * UE 5.8.4 剔除判定公式的 CPU 转写（纯 TS，不依赖 three）。
 *
 * 用途：
 *   1. 单元测试的基准——GPU 内核（TSL）里的同名函数必须与这里逐值一致；
 *   2. CPU 镜像割（流式优先序）与 GPU 割用同一套公式。
 *
 * UE 出处（Engine/Shaders/Private/Nanite/）：
 *   - GetProjectedEdgeScales        NaniteCullingCommon.ush:112-159
 *   - SmallEnoughToDraw             NaniteClusterCulling.usf:287-312
 *   - ShouldVisitChildInternal      NaniteClusterCulling.usf:258-285
 *   - BoxCullFrustumPerspective     NaniteHZBCull.ush:470-537
 *   - BoxCullFrustumOrtho           NaniteHZBCull.ush:414-440
 *   - GetScreenRect / MipLevelForRect / IsVisibleHZB   NaniteHZBCull.ush:69-105 / :42-66 / :112-201
 *   - LODScale / LODScaleHW         NaniteShared.cpp:195-202：
 *       ViewToPixels = 0.5·ViewToClip[1][1]·ViewSize.Y；LODScale = ViewToPixels / r.Nanite.MaxPixelsPerEdge；
 *       LODScaleHW = ViewToPixels / r.Nanite.MinPixelsPerEdgeHW（默认 1.0 / 32.0，NaniteCullRaster.cpp:133-145）
 *
 * 坐标约定：球心、视前方向都在"平移到相机原点的世界空间"（UE TranslatedWorld；本仓 = RTE）。
 * 本仓的深度约定与 UE 相同：reversed-Z，近平面处 NDC z = 1；裁剪空间
 * clip.z = a·w + b（透视投影下 w = 视轴距离），(a, b) 由投影矩阵给出（见 boxCullFrustumPerspective）。
 */

export type Vec3 = readonly [number, number, number];

/**
 * UE GetProjectedEdgeScales(...).x：包围球在视锥内的最小"投影边长比例"
 * （= 最近点的视轴深度 × 最小余弦）。正交投影恒为 1（NaniteCullingCommon.ush:114-118）。
 * 整球都在近平面之后时返回 0。
 */
export function getProjectedEdgeScaleMin(
    center: Vec3,
    radius: number,
    viewForward: Vec3,
    nearPlane: number
): number {
    const distToClusterSq = center[0] * center[0] + center[1] * center[1] + center[2] * center[2]; // 相机在原点
    const z = viewForward[0] * center[0] + viewForward[1] * center[1] + viewForward[2] * center[2];
    const xSq = distToClusterSq - z * z;
    const x = Math.sqrt(Math.max(0, xSq));
    const distToTSq = distToClusterSq - radius * radius;
    const distToT = Math.sqrt(Math.max(0, distToTSq));
    const scaledCosTheta = distToT;
    const scaledSinTheta = radius;
    const scaleToUnit = 1 / distToClusterSq;
    let by = (scaledSinTheta * x + scaledCosTheta * z) * scaleToUnit;
    let ty = (-scaledSinTheta * x + scaledCosTheta * z) * scaleToUnit;

    const h = nearPlane - z;
    if (distToTSq < 0 || by * distToT < nearPlane) {
        const bx = Math.max(x - Math.sqrt(radius * radius - h * h), 0);
        by = (nearPlane * 1) / Math.sqrt(bx * bx + nearPlane * nearPlane);
    }
    if (distToTSq < 0 || ty * distToT < nearPlane) {
        const tx = x + Math.sqrt(radius * radius - h * h);
        ty = (nearPlane * 1) / Math.sqrt(tx * tx + nearPlane * nearPlane);
    }
    const minZ = Math.max(z - radius, nearPlane);
    const minCosAngle = ty;
    if (z + radius > nearPlane) {
        return minZ * minCosAngle;
    }
    return 0;
}

/**
 * UE 软件光栅的硬边界 = `SetupTriangle` 的 `Tri.MaxPixel = min( MaxPixel, MinPixel + 63 )`
 * （NaniteRasterizer.ush:73；同处注释 "Max triangle size should only be 7x7 pixels"）。
 * 超过 64px 的三角形会被该钳位静默裁掉右/下角，所以软件光栅只接收投影最长边 ≤ 63px 的簇
 * （子像素量化最多再加 1/256px，包围盒最坏 64×64，恰好落进钳位内）。
 *
 * UE 默认 `r.Nanite.MinPixelsPerEdgeHW = 32` 时这条边界天然成立，源码里没有独立判据；
 * 这里把它显式写进路由，是为了让台架把阈值设为 +∞（本仓的"纯软"配置，UE 的 cvar 超域
 * 用法）时也不会把 >63px 的簇送进软件光栅——那种配置在 UE 里同样会裁三角形。
 */
export const NANITE_MAX_SOFTWARE_EDGE_PX = 63;

/**
 * 有效 `MinPixelsPerEdgeHW`：钳到软件光栅的 64px 有效域。
 * `≤ 0`（台架"不按阈值路由"）先映射为 +∞，再钳到 63——大簇仍然交硬件。
 * 返回值就是内核用的阈值：簇的投影最长边 > 返回值时走硬件（`SmallEnoughToDraw`）。
 */
export function effectiveMinPixelsPerEdgeHW(value: number): number {
    const threshold = value > 0 ? value : Number.POSITIVE_INFINITY;
    return Math.min(threshold, NANITE_MAX_SOFTWARE_EDGE_PX);
}

/** UE SmallEnoughToDraw 的输入与结果（NaniteClusterCulling.usf:287-312） */
export interface SmallEnoughInput {
    /** GetProjectedEdgeScales(...).x */
    projectedEdgeScaleMin: number;
    /** Cluster.LODError（资源局部单位） */
    lodError: number;
    /** Cluster.EdgeLength（资源局部单位；叶簇带负号标记，UE 取绝对值） */
    edgeLength: number;
    /** UniformScale = MeshMinDeformScale × min3(NonUniformScale.xyz) */
    uniformScale: number;
    /** HWEdgeScale = NonUniformScale.w × NodeMaxDeformScale（实例缩放的最大分量） */
    maxScale: number;
    /** NaniteView.LODScale = ViewToPixels / r.Nanite.MaxPixelsPerEdge（像素/世界单位 ÷ 目标误差像素） */
    lodScale: number;
    /** NaniteView.LODScaleHW = ViewToPixels / r.Nanite.MinPixelsPerEdgeHW */
    lodScaleHW: number;
    /** RenderFlags & NANITE_RENDER_FLAG_FORCE_HW_RASTER */
    forceHardwareRaster?: boolean;
}

/**
 * UE SmallEnoughToDraw：
 *   bVisible      = ProjectedEdgeScale > UniformScale · LODError · LODScale
 *   bUseHWRaster |= ProjectedEdgeScale < HWEdgeScale · |EdgeLength| · LODScaleHW  （FORCE_HW_RASTER 时恒 true）
 */
export function smallEnoughToDraw(input: SmallEnoughInput): {
    visible: boolean;
    useHardwareRaster: boolean;
} {
    const {
        projectedEdgeScaleMin: pes,
        lodError,
        edgeLength,
        uniformScale,
        maxScale,
        lodScale,
        lodScaleHW
    } = input;
    const visible = pes > uniformScale * lodError * lodScale;
    let useHardwareRaster = false;
    if (input.forceHardwareRaster) {
        useHardwareRaster = true;
    } else {
        useHardwareRaster ||= pes < maxScale * Math.abs(edgeLength) * lodScaleHW;
    }
    return { visible, useHardwareRaster };
}

/** BoxCullFrustumPerspective 的结果（只保留剔除/路由用得到的字段） */
export interface BoxFrustumCull {
    /** bBehindNearPlane && bInFrontFarPlane && !bFrustumCull */
    visible: boolean;
    /** bInFrontNearPlane：有角点在近平面之前 */
    crossesNearPlane: boolean;
    /** bBehindFarPlane：有角点在远平面之后 */
    crossesFarPlane: boolean;
    /** 8 个角点里最大的裁剪 w（最远的角点的视轴距离；全在相机后时 ≤ 0） */
    maxW: number;
    /** 8 个角点里最小的裁剪 w（最近的角点的视轴距离 = UE Rect.Depth = MaxZ / MinW 对应的 w；正交 = 1） */
    minW: number;
    /** 屏幕矩形（NDC，已除 w；跨过相机平面时为整屏 [-1, 1]） */
    rectMin: Vec3;
    rectMax: Vec3;
}

/**
 * 4×4 矩阵的第 c 列（列主序存储的 16 个数）。clip = A·p = Σ p[c]·col(c)：第 c 个输入分量对应 A 的第 c 列。
 * UE 是行向量约定，mul(v, M) = Σ v[r]·M[r] —— UE 说的『第 r 行』就是这里的『第 r 列』。
 */
function col(elements: ArrayLike<number>, c: number): [number, number, number, number] {
    return [elements[4 * c], elements[4 * c + 1], elements[4 * c + 2], elements[4 * c + 3]];
}

/**
 * UE BoxCullFrustumPerspective（NaniteHZBCull.ush）：局部空间包围盒 → 裁剪空间的 8 角点测试。
 *
 * @param centerLocal   包围盒中心（实例局部）
 * @param extentLocal   包围盒半长（实例局部）
 * @param worldToClipTimesLocalToWorld  UE 的 mul(LocalToWorld, WorldToClip)，即 clip = 该矩阵 × (局部点, 1)。列主序 16 个数
 * @param clipZ         (a, b)：clip.z = a·w + b（本仓 = (−e[10], e[14])，e 为投影矩阵）
 * @param skipFrustumCull  UE bSkipFrustumCull：不做侧面剔除（主遍遮挡判定传 bSkipPrevCullFrustum = true）
 */
export function boxCullFrustumPerspective(
    centerLocal: Vec3,
    extentLocal: Vec3,
    worldToClipTimesLocalToWorld: ArrayLike<number>,
    clipZ: readonly [number, number],
    skipFrustumCull = false
): BoxFrustumCull {
    const M = worldToClipTimesLocalToWorld;
    // UE：DX = 2·Extent.x · mul(LocalToWorld[0], WorldToClip)……PC = col0·x + col1·y + col2·z + col3
    const r0 = col(M, 0);
    const r1 = col(M, 1);
    const r2 = col(M, 2);
    const r3 = col(M, 3);
    // PC = (Center − Extent 对应分量带符号) · rows：P000 = M × (Center − Extent, 1)
    const lo: Vec3 = [
        centerLocal[0] - extentLocal[0],
        centerLocal[1] - extentLocal[1],
        centerLocal[2] - extentLocal[2]
    ];
    const point = (sx: number, sy: number, sz: number): [number, number, number, number] => {
        const x = lo[0] + (sx ? 2 * extentLocal[0] : 0);
        const y = lo[1] + (sy ? 2 * extentLocal[1] : 0);
        const z = lo[2] + (sz ? 2 * extentLocal[2] : 0);
        return [
            r3[0] + x * r0[0] + y * r1[0] + z * r2[0],
            r3[1] + x * r0[1] + y * r1[1] + z * r2[1],
            r3[2] + x * r0[2] + y * r1[2] + z * r2[2],
            r3[3] + x * r0[3] + y * r1[3] + z * r2[3]
        ];
    };
    // UE 以两个隔离 pass 依次评估 8 个角点；这里逐角点评估，结果相同
    const corners = [
        point(0, 0, 0),
        point(0, 0, 1),
        point(1, 0, 0),
        point(1, 0, 1),
        point(1, 1, 0),
        point(1, 1, 1),
        point(0, 1, 0),
        point(0, 1, 1)
    ];
    let minW = Number.POSITIVE_INFINITY;
    let maxW = Number.NEGATIVE_INFINITY;
    let planesMin = [1, 1, 1, 1];
    let rectMin: [number, number, number] = [1, 1, 1];
    let rectMax: [number, number, number] = [-1, -1, -1];
    for (const pc of corners) {
        minW = Math.min(minW, pc[3]);
        maxW = Math.max(maxW, pc[3]);
        // PlanesMin = min(PlanesMin, float4(PC.xy, -PC.xy) - PC.w)
        const p = [pc[0] - pc[3], pc[1] - pc[3], -pc[0] - pc[3], -pc[1] - pc[3]];
        planesMin = [
            Math.min(planesMin[0], p[0]),
            Math.min(planesMin[1], p[1]),
            Math.min(planesMin[2], p[2]),
            Math.min(planesMin[3], p[3])
        ];
        const psx = pc[0] / pc[3];
        const psy = pc[1] / pc[3];
        rectMin = [Math.min(rectMin[0], psx), Math.min(rectMin[1], psy), rectMin[2]];
        rectMax = [Math.max(rectMax[0], psx), Math.max(rectMax[1], psy), rectMax[2]];
    }
    const [a, b] = clipZ;
    const minZ = a * maxW + b; // MaxW 处的 z
    const maxZ = a * minW + b; // MinW 处的 z
    // UE：MinZ = MaxW·ViewToClip[2][2] + ViewToClip[3][2]，MaxZ = MinW·ViewToClip[2][2] + ViewToClip[3][2]
    // 近平面 z=1
    const inFrontNearPlane = minW <= maxZ;
    const behindNearPlane = maxW > minZ;
    // 远平面 z=0
    const inFrontFarPlane = 0 < maxZ;
    const behindFarPlane = 0 >= minZ;
    const crossesNearPlane = inFrontNearPlane;
    const crossesFarPlane = behindFarPlane;
    let visible = behindNearPlane && inFrontFarPlane;
    if (minW <= 0 && maxW > 0) {
        rectMin = [-1, -1, -1];
        rectMax = [1, 1, 1];
    } else {
        rectMin[2] = minZ / maxW;
        rectMax[2] = maxZ / minW;
    }
    // if (!bSkipFrustumCull) { const bool bFrustumCull = any(PlanesMin > 0.0f); bIsVisible = bIsVisible && !bFrustumCull; }
    const frustumCull = planesMin.some(v => v > 0);
    if (!skipFrustumCull) {
        visible = visible && !frustumCull;
    }
    return { visible, crossesNearPlane, crossesFarPlane, maxW, minW, rectMin, rectMax };
}

/** 一个实例视图下割需要的量（实例局部系；UE 把相机平移到原点 = TranslatedWorld，这里把相机变换到实例局部系） */
/**
 * 镜像割的一个实例视图。相机在原点（UE TranslatedWorld；本仓 RTE），全部量都取自割管线
 * 本帧上传给内核的实例表——与 GPU 割同一份数据，不自算。
 */
export interface MirrorView {
    /** UE NaniteView.ViewForward（RTE 世界系，相机在原点） */
    viewForward: Vec3;
    /** UE NaniteView.NearPlane */
    nearPlane: number;
    /** UE UniformScale = MeshMinDeformScale × min3(NonUniformScale.xyz)（LODError 的缩放） */
    minScale: number;
    /** UE NonUniformScale.w（实例缩放最大分量：包围球半径的缩放，GPU projectEdgeScaleMin 同口径） */
    maxScale: number;
    /** UE FInstanceDynamicData.LocalToTranslatedWorld（RTE 世界矩阵，列主序 16 个）：LOD 球心局部 → 世界 */
    model: ArrayLike<number>;
    /** UE NaniteView.LODScale = ViewToPixels / MaxPixelsPerEdge（与割实例表的 k / target 同源） */
    kOverTarget: number;
    /**
     * 正交投影（UE NaniteView.ViewToClip[3][3] >= 1，阴影视图的级联相机）：GetProjectedEdgeScales
     * 在正交下恒返回 (1, 1)（NaniteCullingCommon.ush:114-118），不进透视公式。
     */
    ortho: boolean;
}

/**
 * UE 层级遍历的两级"够细"判定在全部实例视图上的合并（任一实例觉得不够细 = 不够细）。
 * 返回误差像素 / 目标像素：值 > 1 表示"不够细"。kOverTarget = LODScale = ViewToPixels / MaxPixelsPerEdge。
 *
 *   组级门 ShouldVisitChildInternal（NaniteClusterCulling.usf:258-285）：
 *     ProjectedEdgeScales.x <= LODScale · UniformScale · MaxParentLODError → 继续下探这个组
 *   簇级门 SmallEnoughToDraw（:287-312）：
 *     bVisible = ProjectedEdgeScale > UniformScale · LODError · LODScale
 * 两者都 ⟺ LODError · UniformScale · LODScale / pes 与 1 比较。
 */
export function screenErrorRatio(
    lodError: number,
    sphereLocal: ArrayLike<number>,
    view: MirrorView
): number {
    // UE InitNodeCullingBounds → TransformNodeCullingBounds：LOD 球经 LocalToTranslatedWorld 变换到
    // 相机在原点的世界空间，半径乘 NonUniformScale.w（GPU projectEdgeScaleMin 同式）
    const m = view.model;
    const x = sphereLocal[0];
    const y = sphereLocal[1];
    const z = sphereLocal[2];
    const center: Vec3 = [
        m[0] * x + m[4] * y + m[8] * z + m[12],
        m[1] * x + m[5] * y + m[9] * z + m[13],
        m[2] * x + m[6] * y + m[10] * z + m[14]
    ];
    // float2 GetProjectedEdgeScales(…): if (NaniteView.ViewToClip[3][3] >= 1.0f) return float2(1, 1); // Ortho
    const pes = view.ortho
        ? 1
        : getProjectedEdgeScaleMin(
              center,
              sphereLocal[3] * view.maxScale,
              view.viewForward,
              view.nearPlane
          );
    if (pes <= 0) {
        // 整个球在近平面后面：UE 判不可见，不贡献细化需求
        return 0;
    }
    return (lodError * view.minScale * view.kOverTarget) / pes;
}

/** 一个簇在割里的状态 */
export type MirrorClusterDecision = "pruned" | "drawn" | "descend";

/**
 * 对单个簇做 UE 两级门判定（见 screenErrorRatio）；每个视图自带 LODScale。
 *   pruned  —— 消费组对全部视图都够细：GPU 侧父簇在割里，本簇及子树都不画
 *   drawn   —— 够细 / 叶簇（无生成组）/ 生成组子页未全加载（unresolved：GPU 侧以本簇为叶簇渐进显示）
 *   descend —— 否则
 */
export function mirrorClusterDecision(
    clusterLodError: number,
    clusterLodBounds: ArrayLike<number>,
    consumerGroup: number,
    groupLodError: number,
    groupLodBounds: ArrayLike<number> | null,
    generatingGroup: number,
    generatingGroupFullyLoaded: boolean,
    views: readonly MirrorView[]
): MirrorClusterDecision {
    if (consumerGroup >= 0 && groupLodBounds !== null) {
        // 组级门：全部视图都"组够细"（ratio ≤ 1）才剪枝
        let allFine = true;
        for (const view of views) {
            if (screenErrorRatio(groupLodError, groupLodBounds, view) > 1) {
                allFine = false;
                break;
            }
        }
        if (allFine) {
            return "pruned";
        }
    }
    if (generatingGroup < 0 || !generatingGroupFullyLoaded) {
        return "drawn";
    }
    for (const view of views) {
        if (screenErrorRatio(clusterLodError, clusterLodBounds, view) > 1) {
            return "descend";
        }
    }
    return "drawn";
}

/**
 * UE BoxCullFrustumOrtho（NaniteHZBCull.ush:414-440）：包围盒在裁剪空间的 AABB。
 * UE BoxCullFrustum（:543-552）：if (bIsOrtho || !bNearClip) return BoxCullFrustumOrtho(…)
 * —— 正交视图，或关闭了近裁剪的视图（阴影视图的深度钳制，NANITE_VIEW_FLAG_NEAR_CLIP 未置位）。
 * clip.z 是 reversed-Z [0,1]（近 = 1，远 = 0）；正交下 w = 1。
 *
 * @param centerLocal   包围盒中心（实例局部）
 * @param extentLocal   包围盒半长（实例局部）
 * @param worldToClipTimesLocalToWorld  WorldToClip × LocalToWorld（列主序 16 个数；clip = col0·x + col1·y + col2·z + col3）
 * @param nearClip      NANITE_VIEW_FLAG_NEAR_CLIP：true 时 RectMin.z >= 1（整盒在近平面之前）剔除
 * @param skipFrustumCull  UE bSkipFrustumCull：不做侧面剔除
 */
export function boxCullFrustumOrtho(
    centerLocal: Vec3,
    extentLocal: Vec3,
    worldToClipTimesLocalToWorld: ArrayLike<number>,
    nearClip: boolean,
    skipFrustumCull = false
): BoxFrustumCull {
    const M = worldToClipTimesLocalToWorld;
    const r0 = col(M, 0);
    const r1 = col(M, 1);
    const r2 = col(M, 2);
    const r3 = col(M, 3);
    // float3 CenterClip = mul( mul( float4( Center, 1 ), LocalToWorld ), WorldToClip ).xyz;
    const centerClip: [number, number, number, number] = [
        r3[0] + centerLocal[0] * r0[0] + centerLocal[1] * r1[0] + centerLocal[2] * r2[0],
        r3[1] + centerLocal[0] * r0[1] + centerLocal[1] * r1[1] + centerLocal[2] * r2[1],
        r3[2] + centerLocal[0] * r0[2] + centerLocal[1] * r1[2] + centerLocal[2] * r2[2],
        r3[3] + centerLocal[0] * r0[3] + centerLocal[1] * r1[3] + centerLocal[2] * r2[3]
    ];
    // float3 ClipDelta = abs( Extent.x * mul(LocalToWorld[0], WorldToClip).xyz ) + abs( Extent.y * … ) + abs( Extent.z * … );
    const clipDelta: [number, number, number] = [0, 0, 0];
    const rectMin: [number, number, number] = [0, 0, 0];
    const rectMax: [number, number, number] = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
        clipDelta[i] =
            Math.abs(extentLocal[0] * r0[i]) +
            Math.abs(extentLocal[1] * r1[i]) +
            Math.abs(extentLocal[2] * r2[i]);
        rectMin[i] = centerClip[i] - clipDelta[i];
        rectMax[i] = centerClip[i] + clipDelta[i];
    }
    // Cull.bCrossesFarPlane = Cull.RectMin.z < 0.0f;
    const crossesFarPlane = rectMin[2] < 0;
    // Cull.bCrossesNearPlane = Cull.RectMax.z > 1.0f;
    const crossesNearPlane = rectMax[2] > 1;
    // Cull.bIsVisible = Cull.RectMax.z > 0.0f; // Far clip
    let visible = rectMax[2] > 0;
    // if (bNearClip) Cull.bIsVisible = Cull.bIsVisible && Cull.RectMin.z < 1.0f;
    if (nearClip) {
        visible = visible && rectMin[2] < 1;
    }
    // const bool bFrustumCull = any(or(Cull.RectMax.xy < -1.0f, Cull.RectMin.xy > 1.0f));
    const frustumCull = rectMax[0] < -1 || rectMax[1] < -1 || rectMin[0] > 1 || rectMin[1] > 1;
    if (!skipFrustumCull) {
        visible = visible && !frustumCull;
    }
    // 正交下 w = 1：包围盒 8 角点的 w 全是 centerClip.w（= LocalToWorld 第 3 列的 w）
    const maxW = centerClip[3];
    return {
        visible,
        crossesNearPlane,
        crossesFarPlane,
        maxW,
        minW: maxW,
        rectMin: [rectMin[0], rectMin[1], rectMin[2]],
        rectMax: [rectMax[0], rectMax[1], rectMax[2]]
    };
}

/** UE FScreenRect 里 HZB 用得到的字段（NaniteHZBCull.ush:27-36） */
export interface ScreenRectRules {
    /** Rect.Pixels：(左, 上, 右, 下)，含端点（行 0 = 顶部） */
    pixels: [number, number, number, number];
    /** Rect.bOverlapsPixelCenter */
    overlapsPixelCenter: boolean;
    /** Rect.HZBTexels：所选级上（含端点）的纹素矩形 [x0, y0, x1, y1] */
    texels: [number, number, number, number];
    /** Rect.HZBLevel */
    level: number;
}

/**
 * UE MipLevelForRect（NaniteHZBCull.ush:42-66）：选出能用 footprint（Nanite 取 4）个纹素盖住整条矩形（含端点）
 * 的最低一级。
 *   int2 MipLevelXY = firstbithigh( RectPixels.zw - RectPixels.xy );
 *   int MipLevel = max( max( MipLevelXY.x, MipLevelXY.y ) - MipOffset, 0 );       // MipOffset = log2(footprint) − 1
 *   MipLevel += any( ( RectPixels.zw >> MipLevel ) - ( RectPixels.xy >> MipLevel ) > MaxPixelOffset ) ? 1 : 0;
 * firstbithigh(x) = 31 − countLeadingZeros(x)（x = 0 时 = −1）。footprint 须是 2 的幂。
 */
export function mipLevelForRect(texels: ArrayLike<number>, footprint: number): number {
    const firstBitHigh = (v: number): number => (v === 0 ? -1 : 31 - Math.clz32(v));
    const mipOffset = Math.log2(footprint) - 1;
    const maxPixelOffset = footprint - 1;
    let level = Math.max(
        Math.max(firstBitHigh(texels[2] - texels[0]), firstBitHigh(texels[3] - texels[1])) -
            mipOffset,
        0
    );
    const spanX = (texels[2] >> level) - (texels[0] >> level);
    const spanY = (texels[3] >> level) - (texels[1] >> level);
    if (spanX > maxPixelOffset || spanY > maxPixelOffset) {
        level += 1;
    }
    return level;
}

/**
 * UE GetScreenRect（NaniteHZBCull.ush:69-105），ViewRect = (0, 0, viewWidth, viewHeight)：
 *   RectUV = saturate( float4( CullRectMin.xy, CullRectMax.xy ) * float2(0.5, -0.5).xyxy + 0.5 ).xwzy;
 *   Rect.Pixels = int4( RectUV * ViewSize.xyxy + float4(0.5f, 0.5f, -0.5f, -0.5f) );   （向零截断）
 *   Rect.Pixels.xy = max( Rect.Pixels.xy, 0 );  Rect.Pixels.zw = min( Rect.Pixels.zw, ViewRect.zw - 1 );
 *   Rect.bOverlapsPixelCenter = all( Rect.Pixels.zw >= Rect.Pixels.xy );
 *   Rect.HZBTexels = int4( Rect.Pixels.xy, max( Rect.Pixels.xy, Rect.Pixels.zw ) ) >> log2(baseTile);
 *   Rect.HZBLevel = MipLevelForRect( Rect.HZBTexels, footprint );  Rect.HZBTexels >>= Rect.HZBLevel;
 * UE 的 HZB mip 0 = 半分辨率（右移 1 位）；本仓 HZB 最细一级的格子是 baseTile 像素，右移位数随之。
 * .xwzy 把 (min.x′, min.y′, max.x′, max.y′) 重排成 (min.x′, max.y′, max.x′, min.y′)，所以 Rect.Pixels =
 * (左, 上, 右, 下)（含端点）。rectMin / rectMax = BoxCullFrustum 的 RectMin / RectMax（xy = NDC，z 这里不用）。
 */
export function getScreenRect(
    rectMin: ArrayLike<number>,
    rectMax: ArrayLike<number>,
    viewWidth: number,
    viewHeight: number,
    baseTile: number,
    footprint: number
): ScreenRectRules {
    const sat = (v: number): number => Math.min(1, Math.max(0, v));
    // .xwzy：(min.x', max.y', max.x', min.y')；y' 已翻成行方向（行 0 = 顶部，max.y 是最上一行）
    const u0 = sat(rectMin[0] * 0.5 + 0.5);
    const rowBottom = sat(-rectMin[1] * 0.5 + 0.5);
    const rowTop = sat(-rectMax[1] * 0.5 + 0.5);
    const u1 = sat(rectMax[0] * 0.5 + 0.5);
    // (左, 上, 右, 下)，向零截断（int4(−0.5) = 0；+ 0 把 JS 的 −0 归成 0）
    const raw = [
        Math.trunc(u0 * viewWidth + 0.5) + 0,
        Math.trunc(rowTop * viewHeight + 0.5) + 0,
        Math.trunc(u1 * viewWidth - 0.5) + 0,
        Math.trunc(rowBottom * viewHeight - 0.5) + 0
    ];
    const pixels: [number, number, number, number] = [
        Math.max(raw[0], 0),
        Math.max(raw[1], 0),
        Math.min(raw[2], viewWidth - 1),
        Math.min(raw[3], viewHeight - 1)
    ];
    const shift = Math.log2(baseTile);
    const texels: [number, number, number, number] = [
        pixels[0] >> shift,
        pixels[1] >> shift,
        Math.max(pixels[0], pixels[2]) >> shift,
        Math.max(pixels[1], pixels[3]) >> shift
    ];
    const level = mipLevelForRect(texels, footprint);
    return {
        pixels,
        overlapsPixelCenter: pixels[2] >= pixels[0] && pixels[3] >= pixels[1],
        texels: [texels[0] >> level, texels[1] >> level, texels[2] >> level, texels[3] >> level],
        level
    };
}

/**
 * UE IsVisibleHZB(Rect, bSample4x4 = true)（NaniteHZBCull.ush:112-201 的逐采样分支）：所选级上的足迹 =
 * 纹素 x ∈ [x0, min(x0 + 3, x1)]、y ∈ [y0, min(y0 + 3, y1)]，取全部纹素的最小设备深度（reversed-Z = 最远
 * 表面）；visible ⟺ Rect.Depth >= MinDepth。本仓金字塔单元存的是视轴距离（furthest，与设备深度反向单调）：
 * hz = 槽内下标 → 视轴距离（开头是 (w, h, base) 表），足迹取最大值，visible ⟺ nearDistance <= 最大值。
 * nearDistance = 盒最近点的视轴距离（透视 = BoxCullFrustum 的 minW；正交 = clip.z 两端点换算出的 W 里小的）。
 */
export function hzbVisible(
    rect: ScreenRectRules,
    nearDistance: number,
    hz: (index: number) => number
): boolean {
    const entry = rect.level * 3;
    const gridW = hz(entry);
    const base = hz(entry + 2);
    const x0 = rect.texels[0];
    const y0 = rect.texels[1];
    const x1 = Math.min(rect.texels[2], x0 + 3);
    const y1 = Math.min(rect.texels[3], y0 + 3);
    let farthest = 0;
    for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
            farthest = Math.max(farthest, hz(base + y * gridW + x));
        }
    }
    return nearDistance <= farthest;
}
