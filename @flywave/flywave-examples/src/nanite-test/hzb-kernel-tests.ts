/* Copyright (C) 2025 flywave.gl contributors */

/**
 * HZB 遮挡判定（UE FBoxCull::FrustumHZB、GetScreenRect、MipLevelForRect、IsVisibleHZB）与金字塔建塔的页内
 * GPU 对账用例：
 *
 *   hzbExact         把主视图的上一帧金字塔伪造成常量 D（全部格子 = D）并让割重跑：主遍应恰好把"上一帧视图里
 *                    盒最近点比 D 远"的节点 / 簇判为遮挡（记入被遮挡候选），其余照常发射。对全部候选与全部
 *                    主遍发射的记录在 CPU 上按 UE 原式重算（boxCullFrustum → getScreenRect → hzbVisible），
 *                    逐条一致。
 *   shadowHzb        阴影视图的金字塔 == 该级联 Nanite 深度缓冲的 CPU 归约（最细一级 2×2 像素取最远，逐级 ×2；
 *                    UE BuildHZBFurthest ← RasterContext.DepthBuffer）。
 *   shadowOcclusion  伪造阴影视图的两座同址金字塔：上一帧 = 极远（处处不遮挡）取无遮挡参照割集；上一帧 = 0
 *                    （处处遮挡）+ 帧中 = 极远 ⟹ 主遍零发射、全部记候选，后遍找回的集合 == 参照割集，且全部
 *                    进后遍分箱（UE CullingConfig.bTwoPassOcclusion = true）。
 *   shadowHzbExact   真实金字塔（上一帧终态）下，阴影视图主遍的候选 / 发射记录与 CPU 重算逐条一致。
 */

import { Matrix4 } from "three/webgpu";
import type { WebGPURenderer } from "three/webgpu";
import { Fn, float, instanceIndex, storage, uint } from "three/tsl";
import {
    HZB_BASE_TILE,
    HZB_FOOTPRINT,
    NaniteSoftwareRaster,
    boxCullFrustumOrtho,
    boxCullFrustumPerspective,
    getScreenRect,
    hzbVisible,
    setNaniteDebugFlags,
    unpackVisibleClusterWords,
    type GpuCutPipeline,
    type NaniteInstanceWpo,
    type NaniteSharedCutResources,
    type ScreenRectRules
} from "@flywave/flywave.gl";
import { SKIPPED, type NaniteTestCase, type NaniteTestContext } from "./unit-test-types";

type CutReadback = Awaited<ReturnType<GpuCutPipeline["readbackForTest"]>>;
type Decoded = ReturnType<typeof unpackVisibleClusterWords>;
type Inputs = NonNullable<ReturnType<GpuCutPipeline["cullInputsForTest"]>>;

function waitFrames(count: number): Promise<void> {
    let remaining = count;
    return new Promise(resolve => {
        const step = (): void => {
            if (--remaining <= 0) resolve();
            else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
    });
}

/**
 * 让阴影视图稳定到"主遍读的就是缓冲里当前这座金字塔"。同址槽的"上一帧金字塔"是每个阴影视图在帧末重建的：
 * 改动（伪造开关 / 恢复）之后的第一个阴影帧只负责把新内容写进槽，第二个阴影帧的主遍才读它。引擎可能隔帧
 * 更新阴影，所以按"阴影帧"数等，不按 rAF 帧。
 */
async function settleShadow(ctx: NaniteTestContext): Promise<void> {
    const shadow = ctx.shadow;
    if (!shadow) return;
    // CSM 级联范围随 closestObjectSize 逐帧重推导：先等相机投影进入稳态（连续两帧不变），
    // 否则 prepare 时的行表与快照时的相机会错位（实机：表 k=3.44 vs 相机 k=7.46）。
    {
        const signature = (): string => {
            const lights = ((
                window as unknown as {
                    naniteTest?: {
                        mapView?: {
                            m_naniteSystem?: { m_backend?: { m_mergedLights?: unknown } };
                        };
                    };
                }
            ).naniteTest?.mapView?.m_naniteSystem?.m_backend?.m_mergedLights ?? []) as Array<{
                shadow: { camera: { projectionMatrix: { elements: ArrayLike<number> } } };
            }>;
            return lights
                .map(light => light.shadow.camera.projectionMatrix.elements[5].toFixed(9))
                .join(",");
        };
        let last = signature();
        let stable = 0;
        let guard = 0;
        while (stable < 2 && guard < 60) {
            await waitFrames(1);
            const next = signature();
            stable = next === last ? stable + 1 : 0;
            last = next;
            guard++;
        }
    }
    // 多视图合并：锻造（fillActive）在每钩末尾才落槽，而合并主遍在 hook(0) 一次读【全部】槽 =
    // 上一帧末状态。要稳定读到锻造后的金字塔，必须连续三轮"每帧显式失效 → 整帧重跑"：
    //   帧1：主遍读旧槽、各钩把锻造值写进自己的槽；
    //   帧2：主遍读锻造槽、候选/后遍按锻造值产出；
    //   帧3：状态不再变化（相机静止、指纹虽被再次失效但产出一致）。
    // 旧实现隔帧失效 + 尾帧缓存，快照可能读到缓存帧的旧状态（合并路径的 postStarts 四钩全等、
    // 候选空即由此来）。
    for (let round = 0; round < 3; round++) {
        for (const pipeline of shadow.pipelines) pipeline.invalidateCut();
        const start = shadow.shadowFrames();
        let guard = 0;
        while (shadow.shadowFrames() === start) {
            await waitFrames(1);
            if (++guard > 240) throw new Error("shadow views stopped rendering");
        }
    }
}

/** 可见簇记录的多重集：key = 实例:簇:软件(0)/硬件(1) → 条数 */
function visibleMultiset(readback: CutReadback): Map<string, number> {
    const set = new Map<string, number>();
    const add = (words: Uint32Array, hardware: boolean): void => {
        for (let k = 0; k + 1 < words.length; k += 2) {
            const record = unpackVisibleClusterWords(words[k], words[k + 1]);
            const key = `${record.instanceId}:${record.clusterIndex}:${hardware ? 1 : 0}`;
            set.set(key, (set.get(key) ?? 0) + 1);
        }
    };
    add(readback.software, false);
    add(readback.hardware, true);
    return set;
}

function sameMultiset(a: Map<string, number>, b: Map<string, number>): boolean {
    if (a.size !== b.size) return false;
    for (const [key, count] of a) {
        if (b.get(key) !== count) return false;
    }
    return true;
}

function decode(words: Uint32Array): Decoded[] {
    const list: Decoded[] = [];
    for (let k = 0; k + 1 < words.length; k += 2) {
        list.push(unpackVisibleClusterWords(words[k], words[k + 1]));
    }
    return list;
}

/** 上一帧视图的深度约定（金字塔建成时的投影 e[10]、e[14]、是否正交） */
interface PrevDepth {
    depthA: number;
    depthB: number;
    ortho: boolean;
}

/**
 * UE 主遍遮挡判定（NaniteCullingCommon.ush:625-644）的 CPU 转写：包围盒用上一帧视图投影
 * （PrevLocalToTranslatedWorld × PrevTranslatedWorldToClip = inputs.prevUvpRows；bSkipPrevCullFrustum = true），
 * 上一帧可见且不碰近平面时 bWasOccluded = !IsVisibleHZB(GetScreenRect(HZBTestViewRect, PrevFrustumCull, 4), true)。
 * margin = 足迹里最远表面 − 盒最近点的视轴距离（≥ 0 = 可见）；GPU 是 f32，|margin| 很小的记录两种结果都接受。
 * wpo = 该实例的 WPO 输入（实例表 INSTANCE_WPO_*）：求值开关打开时剔除盒各轴加 LocalWPOExtent 的最大分量。
 */
function mainPassDecision(
    pipeline: GpuCutPipeline,
    inputs: Inputs,
    pyramid: Float32Array,
    prev: PrevDepth,
    instanceId: number,
    cluster: number,
    wpo: NaniteInstanceWpo | null
): { occluded: boolean; margin: number; nearW: number; rect: ScreenRectRules | null } {
    // The box the cull kernels test: UE Cluster.BoxBoundsCenter / BoxBoundsExtent, rebuilt from
    // the cluster's decoded vertices (the stored sphere is not the cull bound).
    const box = pipeline.cullBoxFor(cluster);
    const center: [number, number, number] = [box[0], box[1], box[2]];
    // Bounds.BoxExtent += LocalWPOExtent，只在 bEnableWPO 时（NaniteCullingCommon.ush:486-505、NaniteClusterCulling.usf:459-469）
    const wpoOn = wpo !== null && wpo.limitDistanceSq >= 0 && wpo.distanceSq < wpo.limitDistanceSq;
    const expand = wpoOn
        ? Math.max(Math.abs(wpo.extent[0]), Math.abs(wpo.extent[1]), Math.abs(wpo.extent[2]))
        : 0;
    const extent: [number, number, number] = [box[3] + expand, box[4] + expand, box[5] + expand];
    const uvp = inputs.prevUvpRows.subarray(instanceId * 16, instanceId * 16 + 16);
    const nearClip = inputs.view.nearClip;
    const cull =
        prev.ortho || !nearClip
            ? boxCullFrustumOrtho(center, extent, uvp, nearClip, true)
            : boxCullFrustumPerspective(center, extent, uvp, [-prev.depthA, prev.depthB], true);
    // 盒最近点的视轴距离：透视 = 最小裁剪 w；正交 clip.w = 1，clip.z = −e[10]·W + e[14] ⟹ W = (e[14] − clip.z) / e[10]
    const nearW = prev.ortho
        ? Math.min(
              (prev.depthB - cull.rectMin[2]) / prev.depthA,
              (prev.depthB - cull.rectMax[2]) / prev.depthA
          )
        : cull.minW;
    if (!cull.visible || cull.crossesNearPlane) {
        return { occluded: false, margin: Number.POSITIVE_INFINITY, nearW, rect: null };
    }
    const rect = getScreenRect(
        cull.rectMin,
        cull.rectMax,
        inputs.view.viewSize[0],
        inputs.view.viewSize[1],
        HZB_BASE_TILE,
        HZB_FOOTPRINT
    );
    const entry = rect.level * 3;
    const gridW = pyramid[entry];
    const base = pyramid[entry + 2];
    const x0 = rect.texels[0];
    const y0 = rect.texels[1];
    const x1 = Math.min(rect.texels[2], x0 + HZB_FOOTPRINT - 1);
    const y1 = Math.min(rect.texels[3], y0 + HZB_FOOTPRINT - 1);
    let farthest = 0;
    for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) farthest = Math.max(farthest, pyramid[base + y * gridW + x]);
    }
    return {
        occluded: !hzbVisible(rect, nearW, index => pyramid[index]),
        margin: farthest - nearW,
        nearW,
        rect
    };
}

/** 一条管线的主遍结果：被遮挡候选 + 主遍发射的记录（后遍的记录追加在它们之后） */
interface MainPassReadback {
    candidates: Array<{ instanceId: number; cluster: number }>;
    main: Array<{ record: Decoded; hardware: boolean }>;
}

async function readMainPass(
    renderer: WebGPURenderer,
    pipeline: GpuCutPipeline
): Promise<MainPassReadback> {
    const readback = await pipeline.readbackForTest(renderer as never);
    const counters = new Uint32Array(await renderer.getArrayBufferAsync(pipeline.counterAttribute));
    const candidateWords = new Uint32Array(
        await renderer.getArrayBufferAsync(pipeline.occludedCandidatesAttrReadOnly)
    );
    const occluded = counters[readback.materialCount + 4] ?? 0;
    const candidates: MainPassReadback["candidates"] = [];
    for (let k = 0; k < occluded && k < candidateWords.length; k++) {
        const packed = candidateWords[k];
        candidates.push({ instanceId: packed >>> 24, cluster: packed & 0xffffff });
    }
    // 后遍从未跑过（纯硬件模式没有帧中 HZB / 后遍；主遍计数快照缓冲也就从未上传）→ 全部记录都是主遍的。
    // 多视图：捕获内核写 postStarts（[0..1] = 帧首钩子时刻的计数 = 主遍总量），mainCounts 从未上传
    const postRan = pipeline.hasPostCut;
    const mainCounts = postRan
        ? new Uint32Array(
              await renderer.getArrayBufferAsync(
                  pipeline.viewCount > 1 ? pipeline.postStartsAttr : pipeline.mainCountsAttr
              )
          )
        : null;
    // 软件段回读 = 发射序（缓冲自底向上）；硬件段回读 = 缓冲序，即发射序的逆序（自顶向下写，最后发射的在最前）
    const softwareRecords = decode(readback.software);
    const hardwareRecords = decode(readback.hardware);
    const software = mainCounts ? softwareRecords.slice(0, mainCounts[0]) : softwareRecords;
    const hardware = mainCounts
        ? hardwareRecords.slice(hardwareRecords.length - mainCounts[1])
        : hardwareRecords;
    return {
        candidates,
        main: [
            ...software.map(record => ({ record, hardware: false })),
            ...hardware.map(record => ({ record, hardware: true }))
        ]
    };
}

/** 把全部候选与全部主遍发射记录同 CPU 重算逐条对账；返回失败详情或 null */
function compareWithCpu(
    what: string,
    pipelines: readonly GpuCutPipeline[],
    passes: MainPassReadback[],
    pyramid: Float32Array,
    prev: PrevDepth,
    /** 多视图：逐视图的槽（金字塔槽基址 + 上一帧深度约定）；单视图省略 = 共享金字塔/约定 */
    viewSlots?: Array<{ offset: number; prev: PrevDepth }>
): string | null {
    const MARGIN = 0.02;
    let candidatesChecked = 0;
    let emittedChecked = 0;
    let ambiguous = 0;
    const perRow = (
        inputs: { viewId: Uint32Array },
        row: number
    ): { pyramid: Float32Array; prev: PrevDepth } => {
        const slot = viewSlots?.[inputs.viewId[row] ?? 0];
        return slot
            ? { pyramid: pyramid.subarray(slot.offset), prev: slot.prev }
            : { pyramid, prev };
    };
    for (let p = 0; p < pipelines.length; p++) {
        const inputs = pipelines[p].cullInputsForTest();
        if (!inputs) return `${what}: pipeline ${p} has not run a cull`;
        const wpoTable = pipelines[p].instanceWpoForTest();
        for (const { instanceId, cluster } of passes[p].candidates) {
            if (instanceId >= inputs.count) continue;
            const at = perRow(inputs, instanceId);
            const decision = mainPassDecision(
                pipelines[p],
                inputs,
                at.pyramid,
                at.prev,
                instanceId,
                cluster,
                wpoTable[instanceId] ?? null
            );
            if (Math.abs(decision.margin) < MARGIN) {
                ambiguous++;
                continue;
            }
            if (!decision.occluded) {
                const slot = viewSlots?.[inputs.viewId[instanceId] ?? 0];
                const current = mainPassDecision(
                    pipelines[p],
                    { ...inputs, prevUvpRows: inputs.uvpRows },
                    at.pyramid,
                    at.prev,
                    instanceId,
                    cluster,
                    wpoTable[instanceId] ?? null
                );
                return `${what}: instance ${instanceId} (view ${
                    inputs.viewId[instanceId]
                }, slot prev e10 ${slot?.prev.depthA ?? prev.depthA} e14 ${
                    slot?.prev.depthB ?? prev.depthB
                } ortho ${
                    slot?.prev.ortho ?? prev.ortho
                }) cluster ${cluster} was recorded as an occluded candidate but the UE test on CPU keeps it visible (margin ${decision.margin.toFixed(
                    3
                )} m, with the current view ${
                    current.occluded
                        ? `occluded ${current.margin.toFixed(3)} m`
                        : `visible ${current.margin.toFixed(3)} m`
                })`;
            }
            candidatesChecked++;
        }
        for (const { record, hardware } of passes[p].main) {
            if (record.instanceId >= inputs.count) continue;
            const at = perRow(inputs, record.instanceId);
            const decision = mainPassDecision(
                pipelines[p],
                inputs,
                at.pyramid,
                at.prev,
                record.instanceId,
                record.clusterIndex,
                wpoTable[record.instanceId] ?? null
            );
            if (Math.abs(decision.margin) < MARGIN) {
                ambiguous++;
                continue;
            }
            if (decision.occluded) {
                const lod = pipelines[p].resource.clusterSphere(record.clusterIndex);
                const cur = inputs.uvpRows.subarray(
                    record.instanceId * 16,
                    record.instanceId * 16 + 16
                );
                const pre = inputs.prevUvpRows.subarray(
                    record.instanceId * 16,
                    record.instanceId * 16 + 16
                );
                let drift = 0;
                for (let k = 0; k < 16; k++) drift = Math.max(drift, Math.abs(cur[k] - pre[k]));
                const current = mainPassDecision(
                    pipelines[p],
                    { ...inputs, prevUvpRows: inputs.uvpRows },
                    at.pyramid,
                    at.prev,
                    record.instanceId,
                    record.clusterIndex,
                    wpoTable[record.instanceId] ?? null
                );
                return `${what}: instance ${record.instanceId} cluster ${record.clusterIndex}${
                    hardware ? " (hardware)" : ""
                } was emitted by the main pass but the UE test on CPU culls it (margin ${decision.margin.toFixed(
                    3
                )} m, nearW ${decision.nearW.toFixed(
                    3
                )}, with the current view ${current.nearW.toFixed(3)}, prev rect level ${
                    decision.rect.level
                }, texels ${decision.rect.texels.join(",")}, lod r ${lod[3].toFixed(
                    2
                )}, uvp drift ${drift.toExponential(2)}, main counts ${
                    passes[p].main.length
                }, candidates ${passes[p].candidates.length}, prev e10 ${prev.depthA} e14 ${
                    prev.depthB
                })`;
            }
            emittedChecked++;
        }
    }
    if (candidatesChecked + emittedChecked === 0) return `${what}: nothing to check`;
    return null;
}

/**
 * 把主视图"上一帧金字塔"的全部格子写成常量并让割重跑（skipHzb：主视图的金字塔每帧由上一帧场景深度重建，
 * 关掉重建后伪造内容一直有效）。
 *
 * 存储按容量分配（UE FPackedViewParams::RasterContextSize）：`shared.levelCount` 是容量级数，
 * 级表长 = 容量级数 × 3，格子一直填到缓冲末尾（整份容量）。活动视图只是容量的子矩形，所以只
 * 校验活动布局内的格子（`activeFloatCount`）：容量尾部在活动视图变小后本来就不会被建塔内核写，
 * 伪造值留在那里不代表任何割读到的内容。CPU 参照仍按级表索引（表里写的是活动 base），校验范围
 * 变化不削弱对账。
 */
async function forgeMainPyramid(
    renderer: WebGPURenderer,
    shared: NaniteSharedCutResources,
    pipelines: readonly GpuCutPipeline[],
    value: number
): Promise<Float32Array> {
    const levels = shared.levelCount;
    const tableLength = new Float32Array(await renderer.getArrayBufferAsync(shared.hzbAttr)).length;
    const hzb = storage(shared.hzbAttr, "float", tableLength);
    renderer.compute(
        Fn(() => {
            hzb.element(instanceIndex.add(uint(levels * 3))).assign(float(value));
        })().compute(Math.max(1, tableLength - levels * 3))
    );
    for (const pipeline of pipelines) pipeline.invalidateCut();
    await waitFrames(3);
    const pyramid = new Float32Array(await renderer.getArrayBufferAsync(shared.hzbAttr));
    const activeFloats: number = shared.activeFloatCount;
    const activeEnd = pyramid.length < activeFloats ? pyramid.length : activeFloats;
    for (let i = levels * 3; i < activeEnd; i++) {
        if (pyramid[i] !== value) {
            throw new Error(`the forged pyramid was rebuilt (cell ${i} = ${pyramid[i]})`);
        }
    }
    return pyramid;
}

/** 全部主遍记录在给定投影下的盒最近点视轴距离（升序） */
function nearDistances(
    pipelines: readonly GpuCutPipeline[],
    passes: MainPassReadback[],
    pyramid: Float32Array,
    prev: PrevDepth,
    previousView: boolean
): number[] {
    const out: number[] = [];
    pipelines.forEach((pipeline, p) => {
        const inputs = pipeline.cullInputsForTest();
        if (!inputs) return;
        const view = previousView ? inputs : { ...inputs, prevUvpRows: inputs.uvpRows };
        const wpoTable = pipeline.instanceWpoForTest();
        for (const { record } of passes[p].main) {
            if (record.instanceId >= inputs.count) continue;
            out.push(
                mainPassDecision(
                    pipeline,
                    view,
                    pyramid,
                    prev,
                    record.instanceId,
                    record.clusterIndex,
                    wpoTable[record.instanceId] ?? null
                ).nearW
            );
        }
    });
    return out.sort((a, b) => a - b);
}

const hzbExactCase: NaniteTestCase = {
    name: "hzbExact: with the previous-frame pyramid forged to a constant distance that splits the scene, every occluded candidate and every main-pass record of the main view matches the UE test recomputed on CPU (BoxCullFrustum with the previous view → GetScreenRect → MipLevelForRect → 4×4 footprint); then again against the real pyramid",
    run: async ctx => {
        const shared = ctx.pipelines[0].sharedCut;
        if (!shared.occlusionActive) return SKIPPED; // 页面没有上一帧深度来源：遮挡未启用
        const renderer = ctx.renderer as unknown as WebGPURenderer;
        const prev: PrevDepth = {
            depthA: shared.uDepthA.value,
            depthB: shared.uDepthB.value,
            ortho: shared.uOrthoDepth.value > 0.5
        };
        const readPasses = async (): Promise<MainPassReadback[]> =>
            Promise.all(ctx.pipelines.map(pipeline => readMainPass(renderer, pipeline)));
        setNaniteDebugFlags({ skipHzb: true });
        let mismatch: string | null = null;
        try {
            // ---- 参照：金字塔处处极远 ⟹ 没有簇被判遮挡；取全部主遍记录的盒最近点距离的 55% 分位做 D ----
            await forgeMainPyramid(renderer, shared, ctx.pipelines, 1e9);
            const open = await readPasses();
            const distances = nearDistances(ctx.pipelines, open, new Float32Array(0), prev, true);
            if (distances.length < 50) {
                mismatch = `only ${distances.length} main-pass records with an all-far pyramid — nothing to check`;
            } else {
                // 金字塔单元是 f32：伪造值先舍到 f32，回读才能逐格相等
                const D = Math.fround(distances[Math.floor(distances.length * 0.55)]);
                const pyramid = await forgeMainPyramid(renderer, shared, ctx.pipelines, D);
                const passes = await readPasses();
                const candidates = passes.reduce((sum, pass) => sum + pass.candidates.length, 0);
                const emitted = passes.reduce((sum, pass) => sum + pass.main.length, 0);
                if (candidates < 50) {
                    mismatch = `only ${candidates} occluded candidates with every pyramid cell = ${D} m (${emitted} emitted) — the forged distance does not split the scene, the check is vacuous`;
                } else {
                    mismatch = compareWithCpu(
                        `cells = ${D} m, ${candidates} candidates / ${emitted} emitted`,
                        ctx.pipelines,
                        passes,
                        pyramid,
                        prev
                    );
                }
            }
        } finally {
            // ---- 恢复：重新开启 HZB 重建并让割重跑（真实 HZB）----
            setNaniteDebugFlags({ skipHzb: false });
            for (const pipeline of ctx.pipelines) pipeline.invalidateCut();
        }
        await waitFrames(2);
        if (mismatch) return mismatch;
        // ---- 真实金字塔（上一帧场景深度归约）下同一对账：主遍读的格子就是回读的这一份 ----
        const real = new Float32Array(await renderer.getArrayBufferAsync(shared.hzbAttr));
        const realPasses = await readPasses();
        return compareWithCpu("real pyramid", ctx.pipelines, realPasses, real, {
            depthA: shared.uDepthA.value,
            depthB: shared.uDepthB.value,
            ortho: shared.uOrthoDepth.value > 0.5
        });
    }
};

const scratchBuffer = new ArrayBuffer(4);
const scratchF32 = new Float32Array(scratchBuffer);
const scratchU32 = new Uint32Array(scratchBuffer);

const shadowHzbCase: NaniteTestCase = {
    name: "shadowHzb: the shadow view's pyramid equals the CPU reduction of its Nanite depth buffer — level 0 = furthest of each 2×2 pixel block (device depth → view distance), coarser levels = max of 2×2 (UE BuildHZBFurthest of RasterContext.DepthBuffer → PrevAtlasHZB)",
    run: async ctx => {
        const shadow = ctx.shadow;
        if (!shadow || !shadow.depth || !shadow.lastView || shadow.rasters.length === 0)
            return SKIPPED;
        const renderer = ctx.renderer as unknown as WebGPURenderer;
        const depth = shadow.depth;
        const shared = shadow.shared;
        const levels = shared.levelCount;
        const offset = shared.slotOffset;
        // 同一批回读 = 同一同步段里的原子快照（深度缓冲与金字塔必须对应同一帧的同一级联）
        const [tableBuffer, words] = await Promise.all([
            renderer.getArrayBufferAsync(shared.hzbAttr),
            depth.readbackForTest(renderer as never, 0, depth.width * depth.height)
        ]);
        const pyramid = new Float32Array(tableBuffer);
        const A = shared.uPostDepthA.value;
        const B = shared.uPostDepthB.value;
        const ortho = shared.uPostOrtho.value > 0.5;
        // UE EmitShadowMap：DepthInt == 0 的像素没有表面 = 最远
        const viewDistance = (word: number): number => {
            if (word === 0) return 1e9;
            scratchU32[0] = word;
            const d = scratchF32[0];
            return ortho ? (B - d) / A : B / (d + A);
        };
        const width = depth.width;
        const height = depth.height;
        let previous: Float64Array | null = null;
        let previousW = 0;
        let previousH = 0;
        let mismatch = 0;
        let checked = 0;
        for (let level = 0; level < levels; level++) {
            const gridW = pyramid[offset + level * 3];
            const gridH = pyramid[offset + level * 3 + 1];
            const base = offset + pyramid[offset + level * 3 + 2];
            const cells = new Float64Array(gridW * gridH);
            for (let ty = 0; ty < gridH; ty++) {
                for (let tx = 0; tx < gridW; tx++) {
                    let farthest = 0;
                    if (level === 0) {
                        for (let dy = 0; dy < HZB_BASE_TILE; dy++) {
                            const py = ty * HZB_BASE_TILE + dy;
                            if (py >= height) continue;
                            for (let dx = 0; dx < HZB_BASE_TILE; dx++) {
                                const px = tx * HZB_BASE_TILE + dx;
                                if (px < width)
                                    farthest = Math.max(
                                        farthest,
                                        viewDistance(words[py * width + px])
                                    );
                            }
                        }
                    } else {
                        const parent = previous as Float64Array;
                        for (let dy = 0; dy < 2; dy++) {
                            const sy = ty * 2 + dy;
                            if (sy >= previousH) continue;
                            for (let dx = 0; dx < 2; dx++) {
                                const sx = tx * 2 + dx;
                                if (sx < previousW)
                                    farthest = Math.max(farthest, parent[sy * previousW + sx]);
                            }
                        }
                    }
                    cells[ty * gridW + tx] = farthest;
                    const gpu = pyramid[base + ty * gridW + tx];
                    const tolerance = Math.max(1e-3, 1e-5 * Math.max(farthest, gpu));
                    checked++;
                    if (Math.abs(gpu - farthest) > tolerance) {
                        mismatch++;
                        if (mismatch <= 5) {
                            return `level ${level} cell (${tx}, ${ty}): GPU ${gpu} vs CPU ${farthest} (ortho ${ortho}, e10 ${A}, e14 ${B})`;
                        }
                    }
                }
            }
            previous = cells;
            previousW = gridW;
            previousH = gridH;
        }
        if (checked === 0) return "no pyramid cell to check";
        return null;
    }
};

/** 阴影视图割集的一次快照：可见簇记录（多重集）+ 被遮挡候选数 + 后遍分箱覆盖的记录数 + 主遍发射数 */
interface ShadowSnapshot {
    sets: Map<string, number>[];
    occluded: number;
    postBinned: number;
    mainTotal: number;
}

async function snapshotShadow(ctx: NaniteTestContext): Promise<ShadowSnapshot> {
    const renderer = ctx.renderer as unknown as WebGPURenderer;
    const pipelines = ctx.shadow?.pipelines ?? [];
    const n = pipelines.length;
    const batch = await Promise.all([
        ...pipelines.map(pipeline => pipeline.readbackForTest(renderer)),
        ...pipelines.map(pipeline => renderer.getArrayBufferAsync(pipeline.counterAttribute)),
        ...pipelines.map(pipeline => pipeline.readbackBinsForTest(renderer, true)),
        // 多视图：postStarts[0..1] = 主遍总量（捕获内核不写 mainCounts）；单视图 = mainCounts
        ...pipelines.map(pipeline =>
            renderer.getArrayBufferAsync(
                pipeline.viewCount > 1 ? pipeline.postStartsAttr : pipeline.mainCountsAttr
            )
        )
    ]);
    const readbacks = batch.slice(0, n) as CutReadback[];
    const counters = (batch.slice(n, 2 * n) as ArrayBuffer[]).map(
        buffer => new Uint32Array(buffer)
    );
    const postBins = batch.slice(2 * n, 3 * n) as Array<
        Awaited<ReturnType<GpuCutPipeline["readbackBinsForTest"]>>
    >;
    const mainCounts = (batch.slice(3 * n, 4 * n) as ArrayBuffer[]).map(
        buffer => new Uint32Array(buffer)
    );
    let occluded = 0;
    let mainTotal = 0;
    const binnedRecords = new Set<string>();
    readbacks.forEach((readback, i) => {
        occluded += counters[i][readback.materialCount + 4] ?? 0;
        mainTotal += (mainCounts[i][0] ?? 0) + (mainCounts[i][1] ?? 0);
        for (const group of postBins[i].groups) {
            for (const [visibleIndex] of group.entries) binnedRecords.add(`${i}:${visibleIndex}`);
        }
    });
    return {
        sets: readbacks.map(visibleMultiset),
        occluded,
        postBinned: binnedRecords.size,
        mainTotal
    };
}

const shadowOcclusionCase: NaniteTestCase = {
    name: "shadowOcclusion: the shadow view runs UE two-pass occlusion — with the previous atlas HZB forged to occlude everything and the frame-mid HZB to occlude nothing, the main pass records the frustum-visible nodes as occluded candidates and the post pass recovers exactly the occlusion-free shadow cut, all of it binned into the post-pass raster groups",
    run: async ctx => {
        const shadow = ctx.shadow;
        if (
            !shadow ||
            !shadow.depth ||
            shadow.rasters.length === 0 ||
            shadow.pipelines.length === 0
        ) {
            return SKIPPED;
        }
        if (!shadow.shared.occlusionActive) {
            return "the shadow view has no previous atlas HZB although the software rasterizer wrote depth (r.Shadow.NaniteUseHZB)";
        }
        // ---- 参照：上一帧 / 帧中都"处处极远" ⟹ 没有簇会被判遮挡 ----
        setNaniteDebugFlags({ forgeInPlace: { prev: 1e9, post: 1e9 } });
        await settleShadow(ctx);
        const reference = await snapshotShadow(ctx);
        const referenceTotal = reference.sets.reduce((sum, set) => sum + set.size, 0);
        if (referenceTotal === 0)
            return "the occlusion-free shadow cut is empty — nothing to recover";
        // ---- 上一帧处处遮挡 + 帧中处处不遮挡：主遍零发射、记候选 → 后遍找回全部 ----
        setNaniteDebugFlags({ forgeInPlace: { prev: 0, post: 1e9 } });
        await settleShadow(ctx);
        const recovered = await snapshotShadow(ctx);
        const diag = await Promise.all(
            shadow.rasters.map(raster => raster.readbackDiagForTest(ctx.renderer as never))
        );
        const D = NaniteSoftwareRaster.DIAG;
        const pixelWrites = diag.reduce((sum, slots) => sum + (slots[D.PIXEL_WRITES] ?? 0), 0);
        // ---- 恢复真实建塔，并让下一用例读到稳定状态 ----
        setNaniteDebugFlags({ forgeInPlace: null });
        await settleShadow(ctx);
        if (recovered.occluded === 0) {
            return `the shadow main pass recorded no occluded candidate although the previous atlas HZB was forced to occlude everything (occlusion-free cut has ${referenceTotal} records)`;
        }
        for (let i = 0; i < shadow.pipelines.length; i++) {
            if (!sameMultiset(recovered.sets[i], reference.sets[i])) {
                // 逐视图分账：哪一级联的行没被后遍找回（行 = 实例 × 视图，key 首段 = 行号）
                const inputs = shadow.pipelines[i].cullInputsForTest();
                const byView = (set: Map<string, number>): string => {
                    const per: number[] = [];
                    set.forEach((count, key) => {
                        const row = Number(key.split(":")[0] ?? 0);
                        const v = inputs?.viewId[row] ?? 0;
                        per[v] = (per[v] ?? 0) + count;
                    });
                    return per.map((n, v) => `v${v}=${n ?? 0}`).join(" ");
                };
                // 逐视图候选数 + 后遍起点：候选有没有、后遍有没有跑
                const candByView: number[] = [];
                let postStartsDump = "";
                try {
                    const pass = await readMainPass(ctx.renderer as never, shadow.pipelines[i]);
                    for (const { instanceId } of pass.candidates) {
                        const v = inputs?.viewId[instanceId] ?? 0;
                        candByView[v] = (candByView[v] ?? 0) + 1;
                    }
                    const ps = new Uint32Array(
                        await (
                            ctx.renderer as never as {
                                getArrayBufferAsync(a: unknown): Promise<ArrayBuffer>;
                            }
                        ).getArrayBufferAsync(shadow.pipelines[i].postStartsAttr)
                    );
                    postStartsDump = Array.from(ps.slice(0, 8)).join(",");
                } catch {
                    postStartsDump = "unavailable";
                }
                return `shadow pipeline ${i}: after the post pass ${
                    recovered.sets[i].size
                } records vs the occlusion-free reference ${
                    reference.sets[i].size
                } (multisets differ; recovered[${byView(recovered.sets[i])}] reference[${byView(
                    reference.sets[i]
                )}] candidates[${candByView}] postStarts[${postStartsDump}])`;
            }
        }
        const recoveredTotal = recovered.sets.reduce((sum, set) => sum + set.size, 0);
        if (recovered.postBinned + recovered.mainTotal !== recoveredTotal) {
            return `${
                recoveredTotal - recovered.mainTotal
            } records were emitted by the shadow post pass but ${
                recovered.postBinned
            } were binned into the post-pass raster groups (main pass emitted ${
                recovered.mainTotal
            })`;
        }
        if (pixelWrites === 0) {
            return "the shadow post pass recovered and binned the cut but the post-pass rasterizer wrote no pixels";
        }
        return null;
    }
};

const shadowHzbExactCase: NaniteTestCase = {
    name: "shadowHzbExact: every occluded candidate and every main-pass record of the shadow view matches the UE test recomputed on CPU with the previous view = the ortho cascade camera — once against the real previous atlas HZB, once against a forged constant pyramid that splits the casters",
    run: async ctx => {
        const shadow = ctx.shadow;
        if (
            !shadow ||
            !shadow.depth ||
            shadow.rasters.length === 0 ||
            shadow.pipelines.length === 0
        ) {
            return SKIPPED;
        }
        if (!shadow.shared.occlusionActive) return SKIPPED;
        const renderer = ctx.renderer as unknown as WebGPURenderer;
        const shared = shadow.shared;
        await settleShadow(ctx);
        const prev: PrevDepth = {
            depthA: shared.uDepthA.value,
            depthB: shared.uDepthB.value,
            ortho: shared.uOrthoDepth.value > 0.5
        };
        // 多视图：行读各自级联的槽（合并缓冲里的基址 + 建成时的深度约定）；单视图 = 激活槽一份
        const mergedSlots = ((
            window as unknown as {
                naniteTest?: {
                    mapView?: { m_naniteSystem?: { m_backend?: { m_mergedSlots?: number[] } } };
                };
            }
        ).naniteTest?.mapView?.m_naniteSystem?.m_backend?.m_mergedSlots ?? null) as number[] | null;
        const viewSlots =
            mergedSlots && mergedSlots.length > 0
                ? mergedSlots.map(slot => {
                      const state = shared.slotState(slot);
                      return {
                          offset: state?.offset ?? shared.slotOffset,
                          prev: {
                              depthA: state?.depthA ?? prev.depthA,
                              depthB: state?.depthB ?? prev.depthB,
                              ortho: state?.ortho ?? prev.ortho
                          } as PrevDepth
                      };
                  })
                : undefined;
        const readAll = async (): Promise<[Float32Array, MainPassReadback[]]> => {
            const [tableBuffer, ...passes] = await Promise.all([
                renderer.getArrayBufferAsync(shared.hzbAttr),
                ...shadow.pipelines.map(pipeline => readMainPass(renderer, pipeline))
            ]);
            // 多视图回读整个合并缓冲（compareWithCpu 按行的视图选槽基址）；单视图切激活槽
            return [
                viewSlots
                    ? new Float32Array(tableBuffer)
                    : new Float32Array(tableBuffer).slice(shared.slotOffset),
                passes
            ];
        };
        // ---- 真实金字塔（上一帧终态）----
        const [real, realPasses] = await readAll();
        const mismatch = compareWithCpu(
            "shadow view, real pyramid",
            shadow.pipelines,
            realPasses,
            real,
            prev,
            viewSlots
        );
        if (mismatch) return mismatch;
        // ---- 伪造常量 D：取全部投射簇上一帧视图里盒最近点距离的 60% 分位，让主遍真的有一批候选 ----
        setNaniteDebugFlags({ forgeInPlace: { prev: 1e9, post: 1e9 } });
        try {
            await settleShadow(ctx);
            const [, open] = await readAll();
            const distances: number[] = [];
            shadow.pipelines.forEach((pipeline, p) => {
                const inputs = pipeline.cullInputsForTest();
                if (!inputs) return;
                for (const { record } of open[p].main) {
                    if (record.instanceId >= inputs.count) continue;
                    distances.push(
                        mainPassDecision(
                            pipeline,
                            inputs,
                            real,
                            prev,
                            record.instanceId,
                            record.clusterIndex,
                            pipeline.instanceWpoForTest()[record.instanceId] ?? null
                        ).nearW
                    );
                }
            });
            if (distances.length < 50)
                return "the shadow view has too few casters for a meaningful check";
            distances.sort((a, b) => a - b);
            // 金字塔单元是 f32：伪造值先舍到 f32，回读才能逐格相等
            const D = Math.fround(distances[Math.floor(distances.length * 0.6)]);
            setNaniteDebugFlags({ forgeInPlace: { prev: D, post: 1e9 } });
            await settleShadow(ctx);
            const [forged, forgedPasses] = await readAll();
            // 槽开头 levelCount × 3 个 float 是 (w, h, base) 表，其后才是格子。多视图 = 整个合并
            // 缓冲（含主视图槽 0），逐槽跳过表区（fillActive 只填格子区；每槽的格子都应 = D）；
            // 单视图 = 激活槽的切片，表区在 [0, tableFloats)
            const slotBases = viewSlots ? [0, ...viewSlots.map(slot => slot.offset)] : [0];
            const tableFloats = shared.levelCount * 3;
            const tableWords = new Set<number>();
            for (const base of slotBases) {
                for (let t = 0; t < tableFloats; t++) tableWords.add(base + t);
            }
            for (let i = 0; i < forged.length; i++) {
                if (tableWords.has(i)) continue;
                if (forged[i] !== D) {
                    return `the forged shadow pyramid was rebuilt (cell ${i} = ${forged[i]})`;
                }
            }
            const candidates = forgedPasses.reduce((sum, pass) => sum + pass.candidates.length, 0);
            if (candidates === 0)
                return `no shadow occluded candidate with every pyramid cell = ${D} m`;
            return compareWithCpu(
                `shadow view, cells = ${D.toFixed(2)} m, ${candidates} candidates`,
                shadow.pipelines,
                forgedPasses,
                forged,
                prev,
                viewSlots
            );
        } finally {
            setNaniteDebugFlags({ forgeInPlace: null });
            await settleShadow(ctx);
        }
    }
};

const hzbPrevViewCase: NaniteTestCase = {
    name: "hzbPrevView: after the camera moves, the main-pass occlusion test projects every bounds with the PREVIOUS view (PrevLocalToTranslatedWorld × PrevTranslatedWorldToClip), not the current one — decisions match the CPU test on the previous view and differ from the current view where the two disagree",
    run: async ctx => {
        const shared = ctx.pipelines[0].sharedCut;
        if (!shared.occlusionActive) return SKIPPED;
        const renderer = ctx.renderer as unknown as WebGPURenderer;
        const camera = ctx.camera;
        const prev: PrevDepth = {
            depthA: shared.uDepthA.value,
            depthB: shared.uDepthB.value,
            ortho: shared.uOrthoDepth.value > 0.5
        };
        // 基准机位是用户亲定的：只改朝向（绕相机自身 X 轴俯仰 1.5°），位置不动，结束后按原矩阵恢复
        const saved = camera.matrix.clone();
        const pitched = saved.clone().multiply(new Matrix4().makeRotationX((1.5 * Math.PI) / 180));
        setNaniteDebugFlags({ skipHzb: true });
        let mismatch: string | null = null;
        try {
            // ---- 金字塔处处极远时读全部主遍记录，取盒最近点距离的 55% 分位做 D（透视 / 正交机位都适用）----
            await forgeMainPyramid(renderer, shared, ctx.pipelines, 1e9);
            const open = await Promise.all(
                ctx.pipelines.map(pipeline => readMainPass(renderer, pipeline))
            );
            const distances = nearDistances(ctx.pipelines, open, new Float32Array(0), prev, true);
            if (distances.length < 50)
                return "too few main-pass records to choose a forged distance";
            const D = Math.fround(distances[Math.floor(distances.length * 0.55)]);
            const pyramid = await forgeMainPyramid(renderer, shared, ctx.pipelines, D);
            // ---- 机位改变后的第一次割重跑：上一帧视图 = 改变前的机位 ----
            camera.matrixAutoUpdate = true;
            camera.matrix.copy(pitched);
            camera.matrix.decompose(camera.position, camera.quaternion, camera.scale);
            camera.updateMatrixWorld(true);
            await waitFrames(3);
            const passes = await Promise.all(
                ctx.pipelines.map(pipeline => readMainPass(renderer, pipeline))
            );
            mismatch = compareWithCpu(
                `after a 1.5° pitch, cells = ${D} m`,
                ctx.pipelines,
                passes,
                pyramid,
                prev
            );
            // ---- 这一对账必须能区分"上一帧视图"与"当前视图"：两种投影下判定不同的记录数 > 0 ----
            let differ = 0;
            for (let p = 0; p < ctx.pipelines.length && !mismatch; p++) {
                const inputs = ctx.pipelines[p].cullInputsForTest();
                if (!inputs) continue;
                let drift = 0;
                for (let k = 0; k < inputs.count * 16; k++) {
                    drift = Math.max(drift, Math.abs(inputs.prevUvpRows[k] - inputs.uvpRows[k]));
                }
                if (drift === 0) {
                    mismatch =
                        "the camera move did not reach the cull inputs (previous and current view are identical)";
                    break;
                }
                const now = { ...inputs, prevUvpRows: inputs.uvpRows };
                const wpoTable = ctx.pipelines[p].instanceWpoForTest();
                const count = (instanceId: number, cluster: number): void => {
                    const wpo = wpoTable[instanceId] ?? null;
                    const before = mainPassDecision(
                        ctx.pipelines[p],
                        inputs,
                        pyramid,
                        prev,
                        instanceId,
                        cluster,
                        wpo
                    );
                    const current = mainPassDecision(
                        ctx.pipelines[p],
                        now,
                        pyramid,
                        prev,
                        instanceId,
                        cluster,
                        wpo
                    );
                    if (Math.abs(before.margin) >= 0.02 && Math.abs(current.margin) >= 0.02) {
                        if (before.occluded !== current.occluded) differ++;
                    }
                };
                for (const { record } of passes[p].main) {
                    if (record.instanceId < inputs.count)
                        count(record.instanceId, record.clusterIndex);
                }
                for (const { instanceId, cluster } of passes[p].candidates) {
                    if (instanceId < inputs.count) count(instanceId, cluster);
                }
            }
            if (!mismatch && differ === 0) {
                mismatch =
                    "no record decides differently under the previous and the current view — the check cannot tell them apart";
            }
        } finally {
            camera.matrixAutoUpdate = true;
            camera.matrix.copy(saved);
            camera.matrix.decompose(camera.position, camera.quaternion, camera.scale);
            camera.updateMatrixWorld(true);
            setNaniteDebugFlags({ skipHzb: false });
            for (const pipeline of ctx.pipelines) pipeline.invalidateCut();
        }
        await waitFrames(2);
        return mismatch;
    }
};

export const hzbKernelCases: readonly NaniteTestCase[] = [
    hzbExactCase,
    hzbPrevViewCase,
    shadowHzbCase,
    shadowOcclusionCase,
    shadowHzbExactCase
];
