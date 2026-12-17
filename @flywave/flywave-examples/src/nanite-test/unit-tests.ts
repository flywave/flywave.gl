/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Nanite 运行时页内单元测试（GPU 侧数据对账）。
 *
 * 纯逻辑（位打包等）的单测在 `@flywave/flywave-mapview/test/`（karma）；这里覆盖
 * 只有跑起来才能验的部分：compute 内核写进 GPU 缓冲的结果是否符合 UE 语义。
 * 由测试页 `?test=1` 触发，结果挂到 `window.__naniteTestResults`，
 * `scripts/nanite-gpu-tests.mjs` 用无界面 Chrome 读取并转成进程退出码。
 *
 * 每个用例 = 一个名字 + 一个 async 函数：返回 null = 通过，返回字符串 = 失败详情。
 */

import type { Camera } from "three/webgpu";
import {
    CLUSTER_STATE,
    NANITE_CULLING_FLAG,
    NaniteSoftwareRaster,
    unpackVisPixelX,
    boxCullFrustumOrtho,
    boxCullFrustumPerspective,
    getProjectedEdgeScaleMin,
    smallEnoughToDraw,
    unpackVisibleClusterWords,
    type GpuCutPipeline,
    type GpuCutReadback
} from "@flywave/flywave.gl";
import { rasterKernelCases } from "./raster-kernel-tests";
import { shadowKernelCases } from "./shadow-kernel-tests";
import { occlusionKernelCases } from "./occlusion-kernel-tests";
import { wpoKernelCases } from "./wpo-kernel-tests";
import { hzbKernelCases } from "./hzb-kernel-tests";
import {
    SKIPPED,
    type NaniteTestCase,
    type NaniteTestContext,
    type NaniteTestShadowContext
} from "./unit-test-types";

/** 单个用例的结果 */
export interface NaniteUnitTestResult {
    name: string;
    passed: boolean;
    /** 本页模式下不适用（如硬件模式下没有软件光栅器） */
    skipped: boolean;
    /** 失败详情（通过时空串） */
    detail: string;
}

/** 整套结果（window.__naniteTestResults） */
export interface NaniteUnitTestReport {
    done: boolean;
    passed: number;
    failed: number;
    skipped: number;
    results: NaniteUnitTestResult[];
}

/**
 * 用例上下文 / 跳过标记 / 用例类型在 unit-test-types.ts（与专项用例文件共用）；
 * 光栅器三角形阶段与滚动顶点缓存的 GPU 对账用例在 raster-kernel-tests.ts。
 */

/** 解码后的可见簇记录 + 它在缓冲里的段与序号 */
interface DecodedVisible {
    software: ReturnType<typeof unpackVisibleClusterWords>[];
    hardware: ReturnType<typeof unpackVisibleClusterWords>[];
    readback: GpuCutReadback;
}

async function readAll(
    ctx: NaniteTestContext
): Promise<Array<{ pipeline: GpuCutPipeline; data: DecodedVisible }>> {
    const out: Array<{ pipeline: GpuCutPipeline; data: DecodedVisible }> = [];
    for (const pipeline of ctx.pipelines) {
        const readback = await pipeline.readbackForTest(ctx.renderer as never);
        const decode = (words: Uint32Array): ReturnType<typeof unpackVisibleClusterWords>[] => {
            const list = [];
            for (let k = 0; k + 1 < words.length; k += 2) {
                list.push(unpackVisibleClusterWords(words[k], words[k + 1]));
            }
            return list;
        };
        out.push({
            pipeline,
            data: {
                software: decode(readback.software),
                hardware: decode(readback.hardware),
                readback
            }
        });
    }
    return out;
}

/** 簇的三角形数：该簇全部 run 的索引数之和 / 3（run 表 = 簇内材质区间，覆盖整簇） */
function clusterTriangleCount(pipeline: GpuCutPipeline, cluster: number): number {
    const data = pipeline.data;
    const offset = data.runOffset[cluster];
    let indices = 0;
    for (let r = 0; r < data.runCount[cluster]; r++) {
        indices += data.runs[(offset + r) * 3 + 2];
    }
    return indices / 3;
}

/** (inst, c) 的字符串键 */
const key = (instanceId: number, clusterIndex: number): string => `${instanceId}:${clusterIndex}`;

const CASES: NaniteTestCase[] = [
    {
        name: "visibleClusters: every pipeline has emitted records for the static view",
        run: async ctx => {
            const all = await readAll(ctx);
            if (all.length === 0) return "no cut pipeline exists";
            for (const { pipeline, data } of all) {
                const total = data.readback.softwareCount + data.readback.hardwareCount;
                if (data.readback.instances === 0) continue;
                if (total === 0) {
                    return `pipeline with ${data.readback.instances} instances emitted 0 visible clusters`;
                }
            }
            return null;
        }
    },
    {
        name: "visibleClusters: record layout = UE PackVisibleCluster (flags / viewId / instanceId / clusterIndex)",
        run: async ctx => {
            const all = await readAll(ctx);
            // UE 的簇旗标位：TEST_LOD、USE_HW，以及 WPO 求值的 ENABLE_WPO（?wpo= 页面，NaniteDefinitions.h:186-190）
            const allowedFlags =
                NANITE_CULLING_FLAG.TEST_LOD |
                NANITE_CULLING_FLAG.USE_HW |
                NANITE_CULLING_FLAG.ENABLE_WPO;
            for (const { data } of all) {
                const { instances, clusterCount } = data.readback;
                for (const [segment, list] of [
                    ["software", data.software],
                    ["hardware", data.hardware]
                ] as const) {
                    for (let k = 0; k < list.length; k++) {
                        const r = list[k];
                        if ((r.flags & ~allowedFlags) !== 0) {
                            return `${segment}[${k}]: unexpected flag bits ${r.flags}`;
                        }
                        if ((r.flags & NANITE_CULLING_FLAG.TEST_LOD) === 0) {
                            return `${segment}[${k}]: TEST_LOD not set (flags=${r.flags})`;
                        }
                        // 单视图：ViewId 恒 0
                        if (r.viewId !== 0) return `${segment}[${k}]: viewId=${r.viewId}`;
                        if (r.instanceId >= instances) {
                            return `${segment}[${k}]: instanceId ${r.instanceId} >= ${instances}`;
                        }
                        if (r.clusterIndex >= clusterCount) {
                            return `${segment}[${k}]: clusterIndex ${r.clusterIndex} >= ${clusterCount}`;
                        }
                    }
                }
            }
            return null;
        }
    },
    {
        name: "visibleClusters: (instance, cluster) pairs are unique — visited dedupe emits each cluster once",
        run: async ctx => {
            const all = await readAll(ctx);
            for (const { data } of all) {
                const seen = new Set<string>();
                for (const list of [data.software, data.hardware]) {
                    for (const r of list) {
                        const k = key(r.instanceId, r.clusterIndex);
                        if (seen.has(k)) return `duplicate record ${k}`;
                        seen.add(k);
                    }
                }
            }
            return null;
        }
    },
    {
        name: "visibleClusters: record set == clusters in CLUSTER_STATE.drawn; counters agree (UE TotalClusters / VisibleClustersArgsSWHW)",
        run: async ctx => {
            const all = await readAll(ctx);
            for (const { data } of all) {
                const { mask, clusterCount, drawnClusters, softwareCount, hardwareCount } =
                    data.readback;
                const drawn = new Set<string>();
                let drawnStates = 0;
                for (let i = 0; i < mask.length; i++) {
                    if (mask[i] === CLUSTER_STATE.drawn) {
                        drawnStates++;
                        drawn.add(key(Math.floor(i / clusterCount), i % clusterCount));
                    }
                }
                const emitted = new Set<string>();
                for (const list of [data.software, data.hardware]) {
                    for (const r of list) emitted.add(key(r.instanceId, r.clusterIndex));
                }
                if (drawnClusters !== drawnStates) {
                    return `counter TotalClusters=${drawnClusters} but ${drawnStates} clusters in state drawn`;
                }
                if (softwareCount + hardwareCount !== drawnClusters) {
                    return `software(${softwareCount}) + hardware(${hardwareCount}) != TotalClusters(${drawnClusters})`;
                }
                if (emitted.size !== drawn.size) {
                    return `emitted ${emitted.size} records but ${drawn.size} clusters are drawn`;
                }
                for (const k of emitted) {
                    if (!drawn.has(k)) return `record ${k} is not in state drawn`;
                }
            }
            return null;
        }
    },
    {
        name: "binning: every visible cluster is exported to its material's raster group with valid triangle ranges (UE RasterBinBuild)",
        run: async ctx => {
            const all = await readAll(ctx);
            for (const { pipeline, data } of all) {
                const cut = pipeline.data;
                // 两遍遮挡：后遍（UE PostPassBinning）找回的记录在后遍分箱里。两套分箱各自必须自洽，
                // 合并后覆盖全部可见记录
                const binsSets = [await pipeline.readbackBinsForTest(ctx.renderer as never)];
                if (pipeline.hasPostCut) {
                    binsSets.push(await pipeline.readbackBinsForTest(ctx.renderer as never, true));
                }
                // 记录下标 → (记录, 是否硬件段)
                const byIndex = new Map<
                    number,
                    { software: boolean; record: ReturnType<typeof unpackVisibleClusterWords> }
                >();
                for (const [software, list] of [
                    [true, data.software],
                    [false, data.hardware]
                ] as const) {
                    const words = software ? data.readback.software : data.readback.hardware;
                    list.forEach((record, k) => {
                        // 软件段记录占缓冲下标 [0, softwareCount)，硬件段占 [maxVisible − hardwareCount, maxVisible)
                        const index = software
                            ? k
                            : pipeline.maxVisibleClusters - data.readback.hardwareCount + k;
                        byIndex.set(index, { software, record });
                    });
                }
                const exported = new Set<number>();
                for (const bins of binsSets) {
                    // 组区间两两不交、首尾相接（UE RasterGroupReserve：ClusterOffset = 分配器累加）
                    const groups = [...bins.groups].sort((a, b) => a.offset - b.offset);
                    let cursor = 0;
                    for (const group of groups) {
                        if (group.offset !== cursor) {
                            return `raster group at offset ${group.offset} but the previous groups end at ${cursor}`;
                        }
                        cursor += group.software + group.hardware;
                    }
                    if (cursor !== bins.used)
                        return `groups cover ${cursor} entries but ${bins.used} are used`;
                    for (const group of bins.groups) {
                        if (group.entries.length !== group.software + group.hardware) {
                            return `group at ${group.offset}: ${group.entries.length} entries for SW ${group.software} + HW ${group.hardware}`;
                        }
                        for (let k = 0; k < group.entries.length; k++) {
                            const [visibleIndex, packed] = group.entries[k];
                            const entry = byIndex.get(visibleIndex);
                            if (!entry)
                                return `entry ${k} references visible cluster ${visibleIndex}, which was not emitted`;
                            const isSoftware = k < group.software;
                            const rasterBin = packed >>> 16;
                            // UE ExportRasterGroup：bTranslucent → bSoftware = false——半透明材质的区间进所在组的
                            // 硬件段，即使该簇本身在软件段
                            const translucent =
                                (
                                    pipeline.resource.meta.materials as
                                        | Array<{ alphaMode?: string } | undefined>
                                        | undefined
                                )?.[rasterBin]?.alphaMode === "BLEND";
                            if (!translucent && isSoftware !== entry.software) {
                                return `entry ${k} of the group at ${group.offset} is in the ${
                                    isSoftware ? "software" : "hardware"
                                } range but the cluster was emitted to the ${
                                    entry.software ? "software" : "hardware"
                                } segment`;
                            }
                            if (isSoftware && !entry.software) {
                                return `entry ${k} of the group at ${group.offset} is in the software range but the cluster was emitted to the hardware segment`;
                            }
                            if (
                                ((entry.record.flags & NANITE_CULLING_FLAG.USE_HW) !== 0) !==
                                !entry.software
                            ) {
                                return `cluster ${entry.record.clusterIndex} of instance ${entry.record.instanceId}: USE_HW flag disagrees with its segment`;
                            }
                            const rangeStart = (packed >>> 8) & 0xff;
                            const rangeNum = packed & 0xff;
                            const c = entry.record.clusterIndex;
                            // 材质 = 光栅组；区间必须落在该簇该材质的 run 里
                            const runOffset = cut.runOffset[c];
                            let expected: [number, number] | null = null;
                            let tri = 0;
                            for (let r = 0; r < cut.runCount[c]; r++) {
                                const at = (runOffset + r) * 3;
                                const count = cut.runs[at + 2] / 3;
                                if (cut.runs[at] === rasterBin) expected = [tri, count];
                                tri += count;
                            }
                            if (!expected)
                                return `cluster ${c}: no material range for raster bin ${rasterBin}`;
                            if (expected[0] !== rangeStart || expected[1] !== rangeNum) {
                                return `cluster ${c} material ${rasterBin}: range [${rangeStart}, ${rangeNum}) but the cluster's range is [${expected[0]}, ${expected[1]})`;
                            }
                            exported.add(visibleIndex);
                        }
                    }
                }
                // 每个可见簇至少导出一个条目（覆盖全部材质区间）
                for (const index of byIndex.keys()) {
                    if (!exported.has(index))
                        return `visible cluster ${index} was not exported to any raster group`;
                }
            }
            return null;
        }
    },
    {
        name: "culling: USE_HW on every visible cluster == UE SmallEnoughToDraw routing OR bNeedsClipping, recomputed on CPU",
        run: async ctx => {
            const all = await readAll(ctx);
            let checked = 0;
            let hardware = 0;
            for (const { pipeline, data } of all) {
                const inputs = pipeline.cullInputsForTest();
                if (!inputs) return `pipeline has not run a cull yet`;
                const resource = pipeline.resource;
                const { view } = inputs;
                for (const list of [data.software, data.hardware]) {
                    for (const record of list) {
                        const c = record.clusterIndex;
                        const i = record.instanceId;
                        if (i >= inputs.count || c >= resource.clusterCount) continue;
                        const lod = resource.clusterLodBounds(c);
                        const own = pipeline.cullBoxFor(c);
                        const m = inputs.model.subarray(i * 16, i * 16 + 16); // 列主序
                        const center = [
                            m[0] * lod[0] + m[4] * lod[1] + m[8] * lod[2] + m[12],
                            m[1] * lod[0] + m[5] * lod[1] + m[9] * lod[2] + m[13],
                            m[2] * lod[0] + m[6] * lod[1] + m[10] * lod[2] + m[14]
                        ] as [number, number, number];
                        const radius = lod[3] * inputs.maxScale[i];
                        const pes =
                            view.ortho !== 0
                                ? 1
                                : getProjectedEdgeScaleMin(
                                      center,
                                      radius,
                                      view.viewForward,
                                      view.near
                                  );
                        const lodScale = inputs.k[i] / inputs.target[i];
                        const lodScaleHW = inputs.k[i] / view.hardwareEdgePx;
                        const route = smallEnoughToDraw({
                            projectedEdgeScaleMin: pes,
                            lodError: resource.clusterLodError(c),
                            edgeLength: resource.clusterEdgeLength(c),
                            uniformScale: inputs.minScale[i],
                            maxScale: inputs.maxScale[i],
                            lodScale,
                            lodScaleHW
                        });
                        // bNeedsClipping：剔除盒（UE = Cluster.BoxBounds；本仓 = 簇自身几何球外接立方体）8 角点是否碰近/远平面
                        // uvpRows = LocalToWorld × ViewToClip 的列向量（列主序）
                        // UE BoxCullFrustum：if (bIsOrtho || !bNearClip) → BoxCullFrustumOrtho，否则透视 8 角点
                        const boxCenter: [number, number, number] = [own[0], own[1], own[2]];
                        const boxExtent: [number, number, number] = [own[3], own[4], own[5]];
                        const cull =
                            view.ortho > 0.5 || !view.nearClip
                                ? boxCullFrustumOrtho(
                                      boxCenter,
                                      boxExtent,
                                      inputs.uvpRows.subarray(i * 16, i * 16 + 16),
                                      view.nearClip
                                  )
                                : boxCullFrustumPerspective(
                                      boxCenter,
                                      boxExtent,
                                      inputs.uvpRows.subarray(i * 16, i * 16 + 16),
                                      view.clipZ
                                  );
                        // 硬件模式 = NANITE_RENDER_FLAG_FORCE_HW_RASTER：全部走硬件
                        const expected =
                            pipeline.forceHardwareRaster ||
                            route.useHardwareRaster ||
                            cull.crossesNearPlane ||
                            cull.crossesFarPlane;
                        const actual = (record.flags & NANITE_CULLING_FLAG.USE_HW) !== 0;
                        // 判定边界上的浮点误差：投影边长比例与阈值相对差 < 1e-4 时两种结果都接受
                        const threshold =
                            inputs.maxScale[i] *
                            Math.abs(resource.clusterEdgeLength(c)) *
                            lodScaleHW;
                        const onBoundary =
                            Math.abs(pes - threshold) <= 1e-4 * Math.max(threshold, 1e-9);
                        if (expected !== actual && !onBoundary) {
                            return `cluster ${c} of instance ${i}: GPU USE_HW=${actual}, CPU=${expected} (pes ${pes}, hw threshold ${threshold}, route ${route.useHardwareRaster}, crossesNear ${cull.crossesNearPlane}, crossesFar ${cull.crossesFarPlane})`;
                        }
                        checked++;
                        if (actual) hardware++;
                    }
                }
            }
            if (checked === 0) return "no visible cluster to check";
            // 两种路由都必须出现过（测试机位上既有小簇也有铺满屏的大三角形资产才有意义）；
            // 纯软件模式（阈值 ≤ 0 → MinPixelsPerEdgeHW = +∞）按设计不按大小路由，零硬件簇是正确结果
            const pureSoftware = all.every(({ pipeline }) => {
                const inputs = pipeline.cullInputsForTest();
                return inputs !== null && !Number.isFinite(inputs.view.hardwareEdgePx);
            });
            if (hardware === 0 && checked > 20000 && !pureSoftware) {
                return `${checked} clusters checked and none routed to hardware — routing is not deciding`;
            }
            return null;
        }
    },
    {
        name: "raster: every triangle of every software-visible cluster enters the software rasterizer (UE ClusterRasterize triangle loop covers TriRange.Num)",
        run: async ctx => {
            // 硬件模式下没有软件光栅器（或全部材质是 BLEND、内核从未派发）：本用例不适用
            if (ctx.rasters.length === 0 || !ctx.rasters.some(raster => raster.hasDispatched))
                return SKIPPED;
            if (ctx.rasters.length !== ctx.pipelines.length) {
                return `${ctx.rasters.length} rasterizers for ${ctx.pipelines.length} pipelines — cannot pair them`;
            }
            const D = NaniteSoftwareRaster.DIAG;
            const all = await readAll(ctx);
            for (let i = 0; i < all.length; i++) {
                const { data } = all[i];
                if (!ctx.rasters[i].hasDispatched) continue;
                const diag = await ctx.rasters[i].readbackDiagForTest(ctx.renderer as never);
                // 一工作组一簇：线程号 < 簇三角形数的线程各处理一个三角形
                let expected = 0;
                for (const r of data.software)
                    expected += clusterTriangleCount(ctx.pipelines[i], r.clusterIndex);
                if (diag[D.ENTERING] !== expected) {
                    return `pipeline ${i}: rasterizer entered ${
                        diag[D.ENTERING]
                    } triangles, visible clusters hold ${expected}`;
                }
            }
            return null;
        }
    },
    {
        name: "raster: stage counters are monotone and the software path actually writes pixels",
        run: async ctx => {
            // 硬件模式下没有软件光栅器（或全部材质是 BLEND、内核从未派发）：本用例不适用
            if (ctx.rasters.length === 0 || !ctx.rasters.some(raster => raster.hasDispatched))
                return SKIPPED;
            const D = NaniteSoftwareRaster.DIAG;
            for (let i = 0; i < ctx.rasters.length; i++) {
                if (!ctx.rasters[i].hasDispatched) continue;
                const diag = await ctx.rasters[i].readbackDiagForTest(ctx.renderer as never);
                const label = `raster ${i}: [entering ${diag[D.ENTERING]}, winding ${
                    diag[D.GATED]
                }, bbox ${diag[D.BBOX_IN_VIEW]}, soft ${diag[D.SOFT]}, px ${diag[D.PIXEL_WRITES]}]`;
                // UE ClusterRasterize 的漏斗：bTriValid → 通过绕序判定（SetupTriangle 的背面剔除 / 换绕序）
                // → Tri.bIsValid（包围矩形非空）。最后两级在 SetupTriangle 里是同一个判定点，必然相等。
                if (
                    !(
                        diag[D.SOFT] === diag[D.BBOX_IN_VIEW] &&
                        diag[D.BBOX_IN_VIEW] <= diag[D.GATED] &&
                        diag[D.GATED] <= diag[D.ENTERING]
                    )
                ) {
                    return `not monotone — ${label}`;
                }
                if (diag[D.THREADS_WROTE] > diag[D.SOFT]) {
                    return `more threads wrote pixels than triangles were rasterized — ${label}`;
                }
                if (diag[D.SOFT] > 0 && diag[D.PIXEL_WRITES] === 0) {
                    return `triangles were rasterized but no pixel was written — ${label}`;
                }
                if (diag[D.BBOX_PIXELS_SUM] < diag[D.PIXEL_WRITES]) {
                    return `more pixel writes than rasterized bounding-box pixels — ${label}`;
                }
            }
            return null;
        }
    },
    ...rasterKernelCases,
    ...shadowKernelCases,
    ...occlusionKernelCases,
    ...wpoKernelCases,
    ...hzbKernelCases
];

/**
 * 等待割管线出现且全部资产的顶点页加载完成，再静置若干帧（割集按视图指纹缓存，静止后
 * GPU 状态稳定）。加载期页陆续到位、割集每帧在变，那时读到的计数不构成一个稳定快照。
 */
async function settle(
    getPipelines: () => readonly GpuCutPipeline[],
    frames = 30
): Promise<readonly GpuCutPipeline[]> {
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    for (let i = 0; i < 3600; i++) {
        const pipelines = getPipelines();
        if (pipelines.length > 0 && pipelines.every(pipeline => pipeline.resourceFullyLoaded)) {
            for (let f = 0; f < frames; f++) await frame();
            return getPipelines();
        }
        await frame();
    }
    throw new Error("nanite pipelines did not finish loading within 3600 frames");
}

/** 跑整套用例，返回报告 */
export async function runNaniteUnitTests(
    getPipelines: () => readonly GpuCutPipeline[],
    getRasters: () => readonly NaniteSoftwareRaster[],
    renderer: unknown,
    getShadow: () => NaniteTestShadowContext | null = () => null,
    getCamera: () => Camera = () => {
        throw new Error("no camera");
    }
): Promise<NaniteUnitTestReport> {
    const results: NaniteUnitTestResult[] = [];
    let pipelines: readonly GpuCutPipeline[] = [];
    try {
        pipelines = await settle(getPipelines);
    } catch (error) {
        results.push({
            name: "settle: nanite pipelines present",
            passed: false,
            skipped: false,
            detail: String(error)
        });
    }
    if (pipelines.length > 0) {
        const ctx: NaniteTestContext = {
            pipelines,
            rasters: getRasters(),
            renderer,
            shadow: getShadow(),
            camera: getCamera()
        };
        for (const testCase of CASES) {
            try {
                const failure = await testCase.run(ctx);
                results.push({
                    name: testCase.name,
                    passed: failure === null,
                    skipped: failure === SKIPPED,
                    detail: typeof failure === "string" ? failure : ""
                });
            } catch (error) {
                // TypeError 这类运行时异常没有栈就没法定位（多视图适配期尤甚）：带上堆栈
                const stack = error instanceof Error ? `\n${error.stack ?? ""}` : "";
                results.push({
                    name: testCase.name,
                    passed: false,
                    skipped: false,
                    detail: `${String(error)}${stack}`
                });
            }
        }
    }
    const failed = results.filter(r => !r.passed && !r.skipped).length;
    const skipped = results.filter(r => r.skipped).length;
    return { done: true, passed: results.length - failed - skipped, failed, skipped, results };
}
