/* Copyright (C) 2025 flywave.gl contributors */

/**
 * 两遍遮挡（UE bTwoPassOcclusion：CULLING_PASS_OCCLUSION_MAIN → 主遍光栅 → BuildHZBFurthest →
 * CULLING_PASS_OCCLUSION_POST，NaniteCullRaster.cpp:7003-7084）的页内 GPU 对账用例：
 *
 *   occlusionPost  把上一帧 HZB 金字塔伪造成"处处是近处表面"（全部格子 = 0）并让割重跑：
 *                  主遍应把通过视锥的节点全部判为遮挡、零发射、记入被遮挡候选；主遍光栅因此没画
 *                  任何东西 → 帧中 HZB 处处是远平面 → 后遍（帧内路径：帧中 HZB → 后遍剔除 → 后遍
 *                  分箱 → 后遍光栅）重测全部候选，找回的可见簇集合必须与无遮挡的 GPU 割集逐簇一致
 *                  （实例、簇、软件/硬件路由）；后遍找回的记录必须全部进后遍分箱；后遍光栅必须真的
 *                  写了像素（主遍零发射，本帧的像素写入只能来自后遍）。
 *
 * 伪造手法：关掉 HZB 重建（setNaniteDebugFlags skipHzb，?nohzb=1 的同一开关），直接把共享金字塔的
 * 数据区写 0；结束后恢复重建并再次让割重跑。页面须有上一帧深度来源（否则遮挡未启用，跳过）。
 */

import type { WebGPURenderer } from "three/webgpu";
import { Fn, float, instanceIndex, storage, uint } from "three/tsl";
import {
    NaniteSoftwareRaster,
    setNaniteDebugFlags,
    unpackVisibleClusterWords,
    type GpuCutPipeline
} from "@flywave/flywave.gl";
import { SKIPPED, type NaniteTestCase, type NaniteTestContext } from "./unit-test-types";

type CutReadback = Awaited<ReturnType<GpuCutPipeline["readbackForTest"]>>;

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

const occlusionPostCase: NaniteTestCase = {
    name: "occlusionPost: with the previous-frame HZB forced to occlude everything, the main cut records the frustum-visible nodes as occluded candidates; the post pass (frame-mid HZB) then recovers exactly the occlusion-free GPU cut — same (instance, cluster, routing) multiset (UE two-pass occlusion)",
    run: async ctx => {
        if (ctx.rasters.length === 0 || !ctx.rasters.some(raster => raster.hasDispatched))
            return SKIPPED;
        const renderer = ctx.renderer as unknown as WebGPURenderer;
        const shared = ctx.pipelines[0].sharedCut;
        if (!shared.occlusionActive) return SKIPPED; // 页面没有上一帧深度来源：遮挡未启用

        type Snapshot = {
            sets: Map<string, number>[];
            occluded: number;
            /** 后遍分箱覆盖的可见簇记录数（按条目里的 VisibleClusterIndex 去重：一个簇可有多个材质区间 = 多条条目） */
            postBinned: number;
            /** 主遍发射的记录数（主遍 SW + HW 计数快照）：屏幕投影过大、不做遮挡判定的节点在全遮挡伪造下仍由主遍发射 */
            mainTotal: number;
            /** 失败详情用：计数缓冲、主遍计数快照、后遍分箱各组 [offset, SW, HW, entries] */
            debug: string;
        };
        /** 一个批次回读全部管线：可见簇记录（多重集）+ 被遮挡候选数 + 后遍分箱计数 */
        const snapshotCut = async (): Promise<Snapshot> => {
            const batch = await Promise.all([
                ...ctx.pipelines.map(pipeline => pipeline.readbackForTest(renderer)),
                ...ctx.pipelines.map(pipeline =>
                    renderer.getArrayBufferAsync(pipeline.counterAttribute)
                ),
                ...ctx.pipelines.map(pipeline => pipeline.readbackBinsForTest(renderer, true)),
                ...ctx.pipelines.map(pipeline =>
                    renderer.getArrayBufferAsync(pipeline.mainCountsAttr)
                )
            ]);
            const n = ctx.pipelines.length;
            const readbacks = batch.slice(0, n) as CutReadback[];
            const counters = (batch.slice(n, 2 * n) as ArrayBuffer[]).map(
                buffer => new Uint32Array(buffer)
            );
            const postBins = batch.slice(2 * n, 3 * n) as Array<
                Awaited<ReturnType<GpuCutPipeline["readbackBinsForTest"]>>
            >;
            const mainCounts = (batch.slice(3 * n) as ArrayBuffer[]).map(
                buffer => new Uint32Array(buffer)
            );
            let occluded = 0;
            let postBinned = 0;
            let mainTotal = 0;
            const binnedRecords = new Set<string>();
            const debug: string[] = [];
            readbacks.forEach((readback, i) => {
                const M = readback.materialCount;
                occluded += counters[i][M + 4] ?? 0;
                mainTotal += (mainCounts[i][0] ?? 0) + (mainCounts[i][1] ?? 0);
                debug.push(
                    `pipeline ${i}: counter[total,sw,hw,occluded]=${counters[i][M]},${
                        counters[i][M + 1]
                    },${counters[i][M + 2]},${counters[i][M + 4]} mainCounts=[${mainCounts[i][0]},${
                        mainCounts[i][1]
                    }] records sw/hw=${readback.softwareCount}/${
                        readback.hardwareCount
                    } postBins=${JSON.stringify(
                        postBins[i].groups.map(g => [
                            g.offset,
                            g.software,
                            g.hardware,
                            g.entries.length
                        ])
                    )}`
                );
                for (const group of postBins[i].groups) {
                    // 记录下标是各管线自己的缓冲下标：跨管线用 (管线, 下标) 作键
                    for (const [visibleIndex] of group.entries)
                        binnedRecords.add(`${i}:${visibleIndex}`);
                }
            });
            postBinned = binnedRecords.size;
            return {
                sets: readbacks.map(visibleMultiset),
                occluded,
                postBinned,
                mainTotal,
                debug: debug.join(" | ")
            };
        };

        // 伪造手法：关掉 HZB 重建，直接改写共享金字塔的数据区（开头 levelCount × 3 个 float 是 (w, h, base) 表）
        setNaniteDebugFlags({ skipHzb: true });
        try {
            const table = new Float32Array(await renderer.getArrayBufferAsync(shared.hzbAttr));
            const hzb = storage(shared.hzbAttr, "float", table.length);
            const fill = (value: number): void => {
                const kernel = Fn(() => {
                    hzb.element(instanceIndex.add(uint(shared.levelCount * 3))).assign(
                        float(value)
                    );
                })().compute(Math.max(1, table.length - shared.levelCount * 3));
                renderer.compute(kernel);
            };

            // ---- 参照：无遮挡的 GPU 割集（金字塔处处"极远" ⟹ 没有簇会被判遮挡）----
            fill(1e9);
            for (const pipeline of ctx.pipelines) pipeline.invalidateCut();
            await waitFrames(3);
            const reference = await snapshotCut();
            const referenceTotal = reference.sets.reduce((sum, set) => sum + set.size, 0);
            if (referenceTotal === 0)
                return "the occlusion-free reference cut is empty — nothing to recover";

            // ---- 伪造全遮挡的上一帧 HZB：主遍应零发射、记候选 ----
            fill(0);
            for (const pipeline of ctx.pipelines) pipeline.invalidateCut();
            // 割重跑的那一帧：主遍零发射 → 帧中 HZB（可见性缓冲当前半区为空 = 处处远平面）→ 后遍 =
            // 无遮挡的完整割集 → 后遍分箱 → 后遍光栅；之后的帧复用这份割集
            await waitFrames(3);
            const recovered = await snapshotCut();
            const diag = await Promise.all(
                ctx.rasters
                    .filter(raster => raster.hasDispatched)
                    .map(raster => raster.readbackDiagForTest(renderer))
            );

            if (recovered.occluded === 0) {
                return `the main cut recorded no occluded candidate although the previous-frame HZB was forced to occlude everything (occlusion-free cut has ${referenceTotal} records)`;
            }
            let mismatch = "";
            for (let i = 0; i < ctx.pipelines.length; i++) {
                const got = recovered.sets[i];
                const want = reference.sets[i];
                if (sameMultiset(got, want)) continue;
                let missing = 0;
                let extra = 0;
                for (const [key, count] of want) {
                    if ((got.get(key) ?? 0) < count) missing++;
                }
                for (const [key, count] of got) {
                    if ((want.get(key) ?? 0) < count) extra++;
                }
                if (!mismatch) {
                    mismatch = `pipeline ${i}: ${missing} occlusion-free records are missing after the post pass and ${extra} unexpected records appeared (reference ${want.size}, got ${got.size})`;
                }
            }
            if (mismatch) {
                return `${recovered.occluded} occluded candidates were recorded but the post pass did not recover the occlusion-free cut — ${mismatch}`;
            }
            const recoveredTotal = recovered.sets.reduce((sum, set) => sum + set.size, 0);
            // 后遍找回的记录 = 全部记录 − 主遍发射的（屏幕投影过大、不做遮挡判定的节点）；它们必须全部进后遍分箱
            // （主遍那部分在主遍分箱里，由 binning 用例覆盖）
            if (recovered.postBinned + recovered.mainTotal !== recoveredTotal) {
                return `${
                    recoveredTotal - recovered.mainTotal
                } records were emitted by the post pass but ${
                    recovered.postBinned
                } were binned into the post-pass raster groups (UE PostPassBinning; main pass emitted ${
                    recovered.mainTotal
                }) — ${recovered.debug}`;
            }
            // 主遍零发射：本帧光栅器的像素写入只能来自后遍光栅（诊断槽在每次 onScenePass 清零）
            const D = NaniteSoftwareRaster.DIAG;
            const pixelWrites = diag.reduce((sum, slots) => sum + (slots[D.PIXEL_WRITES] ?? 0), 0);
            if (pixelWrites === 0) {
                return "the post pass recovered and binned the cut but the post-pass rasterizer wrote no pixels";
            }
        } finally {
            // ---- 恢复：重新开启 HZB 重建并让割重跑（真实 HZB）----
            setNaniteDebugFlags({ skipHzb: false });
            for (const pipeline of ctx.pipelines) pipeline.invalidateCut();
        }
        await waitFrames(2);
        return null;
    }
};

export const occlusionKernelCases: readonly NaniteTestCase[] = [occlusionPostCase];
