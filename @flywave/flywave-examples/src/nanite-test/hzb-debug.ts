/* Copyright (C) 2025 flywave.gl contributors */

/**
 * 遮挡 / 像素中心剔除的页内审计（调试用，naniteTest.hzbAudit）：
 *   同一机位下读两份 GPU 割集——A = 开"矩形不压像素中心即不可见"，B = 关（setNaniteDebugFlags
 *   skipPixelCenter）——遮挡判定两边都关（disableOcclusion），差集就只来自像素中心规则。
 *   对 B 里每个簇在 CPU 上按 UE 原式重算像素矩形（getScreenRect），统计：
 *     被 GPU 剔掉的簇里 CPU 认为仍压着像素中心的有多少（应 = 0）、GPU 保留的里 CPU 认为不压的有多少（应 = 0）、
 *     被剔簇的像素矩形尺寸分布。
 */

import {
    HZB_BASE_TILE,
    HZB_FOOTPRINT,
    boxCullFrustumOrtho,
    boxCullFrustumPerspective,
    getScreenRect,
    setNaniteDebugFlags,
    unpackVisibleClusterWords,
    type GpuCutPipeline
} from "@flywave/flywave.gl";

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

type Record = { pipeline: number; instanceId: number; clusterIndex: number; hardware: boolean };

async function readSet(renderer: unknown, pipelines: readonly GpuCutPipeline[]): Promise<Record[]> {
    const out: Record[] = [];
    const readbacks = await Promise.all(
        pipelines.map(pipeline => pipeline.readbackForTest(renderer as never))
    );
    readbacks.forEach((readback, p) => {
        const decode = (words: Uint32Array, hardware: boolean): void => {
            for (let k = 0; k + 1 < words.length; k += 2) {
                const record = unpackVisibleClusterWords(words[k], words[k + 1]);
                out.push({
                    pipeline: p,
                    instanceId: record.instanceId,
                    clusterIndex: record.clusterIndex,
                    hardware
                });
            }
        };
        decode(readback.software, false);
        decode(readback.hardware, true);
    });
    return out;
}

/** 一个簇的剔除盒在屏幕上的像素矩形（CPU，f64） */
function clusterRect(
    pipeline: GpuCutPipeline,
    record: Record,
    inputs: NonNullable<ReturnType<GpuCutPipeline["cullInputsForTest"]>>
) {
    // The box the cull kernels test (UE Cluster.BoxBoundsCenter / BoxBoundsExtent).
    const box = pipeline.cullBoxFor(record.clusterIndex);
    const i = record.instanceId;
    if (i >= inputs.count) return null;
    const center: [number, number, number] = [box[0], box[1], box[2]];
    const extent: [number, number, number] = [box[3], box[4], box[5]];
    const uvp = inputs.uvpRows.subarray(i * 16, i * 16 + 16);
    const cull =
        inputs.view.ortho > 0.5 || !inputs.view.nearClip
            ? boxCullFrustumOrtho(center, extent, uvp, inputs.view.nearClip)
            : boxCullFrustumPerspective(center, extent, uvp, inputs.view.clipZ);
    const rect = getScreenRect(
        cull.rectMin,
        cull.rectMax,
        inputs.view.viewSize[0],
        inputs.view.viewSize[1],
        HZB_BASE_TILE,
        HZB_FOOTPRINT
    );
    return { cull, rect, uvp: Array.from(uvp), center, extent };
}

export async function pixelCenterAudit(
    renderer: unknown,
    pipelines: readonly GpuCutPipeline[]
): Promise<unknown> {
    setNaniteDebugFlags({ disableOcclusion: true, skipPixelCenter: false });
    for (const pipeline of pipelines) pipeline.invalidateCut();
    await waitFrames(4);
    const withRule = await readSet(renderer, pipelines);
    setNaniteDebugFlags({ skipPixelCenter: true });
    for (const pipeline of pipelines) pipeline.invalidateCut();
    await waitFrames(4);
    const without = await readSet(renderer, pipelines);
    const inputs = pipelines.map(pipeline => pipeline.cullInputsForTest());
    setNaniteDebugFlags({ disableOcclusion: false, skipPixelCenter: false });
    for (const pipeline of pipelines) pipeline.invalidateCut();

    const key = (r: Record): string =>
        `${r.pipeline}:${r.instanceId}:${r.clusterIndex}:${r.hardware ? 1 : 0}`;
    const kept = new Set(withRule.map(key));
    const tris = (pipeline: number, cluster: number): number => {
        const data = pipelines[pipeline].data;
        const offset = data.runOffset[cluster];
        let indices = 0;
        for (let r = 0; r < data.runCount[cluster]; r++) indices += data.runs[(offset + r) * 3 + 2];
        return indices / 3;
    };
    let removed = 0;
    let removedTris = 0;
    let removedOverlapping = 0;
    let removedFrustumVisible = 0;
    /** 被剔且视锥可见的簇：矩形宽 / 高（像素，浮点）分桶 */
    const extentHistogram = new Map<string, number>();
    let keptTotal = 0;
    let keptTris = 0;
    let keptNotOverlapping = 0;
    let frustumInvisibleKept = 0;
    /** 被剔簇的矩形宽度 / 高度直方图（像素，含端点；"无重叠"单列） */
    const sizeHistogram = new Map<string, number>();
    const samples: unknown[] = [];
    for (const record of without) {
        const k = key(record);
        const input = inputs[record.pipeline];
        if (!input) continue;
        const info = clusterRect(pipelines[record.pipeline], record, input);
        if (!info) continue;
        if (kept.has(k)) {
            keptTotal++;
            keptTris += tris(record.pipeline, record.clusterIndex);
            if (!info.rect.overlapsPixelCenter) keptNotOverlapping++;
            if (!info.cull.visible) frustumInvisibleKept++;
            continue;
        }
        removed++;
        removedTris += tris(record.pipeline, record.clusterIndex);
        if (info.cull.visible) {
            removedFrustumVisible++;
            const wpx =
                ((info.cull.rectMax[0] - info.cull.rectMin[0]) / 2) * input.view.viewSize[0];
            const hpx =
                ((info.cull.rectMax[1] - info.cull.rectMin[1]) / 2) * input.view.viewSize[1];
            const longest = Math.max(wpx, hpx);
            const bucket =
                longest < 0.5
                    ? "<0.5"
                    : longest < 1
                    ? "<1"
                    : longest < 2
                    ? "<2"
                    : longest < 4
                    ? "<4"
                    : longest < 8
                    ? "<8"
                    : longest < 32
                    ? "<32"
                    : ">=32";
            extentHistogram.set(bucket, (extentHistogram.get(bucket) ?? 0) + 1);
            if (samples.length < 8 && longest >= 2) {
                samples.push({
                    pipeline: record.pipeline,
                    instance: record.instanceId,
                    cluster: record.clusterIndex,
                    wpx,
                    hpx,
                    pixels: info.rect.pixels,
                    ndcMin: [info.cull.rectMin[0], info.cull.rectMin[1]],
                    ndcMax: [info.cull.rectMax[0], info.cull.rectMax[1]],
                    minW: info.cull.minW
                });
            }
        }
        if (info.rect.overlapsPixelCenter) {
            removedOverlapping++;
            if (samples.length < 6) {
                samples.push({
                    pipeline: record.pipeline,
                    instance: record.instanceId,
                    cluster: record.clusterIndex,
                    pixels: info.rect.pixels,
                    ndcMin: [info.cull.rectMin[0], info.cull.rectMin[1]],
                    ndcMax: [info.cull.rectMax[0], info.cull.rectMax[1]],
                    minW: info.cull.minW,
                    visible: info.cull.visible
                });
            }
        }
        const w = info.rect.pixels[2] - info.rect.pixels[0] + 1;
        const h = info.rect.pixels[3] - info.rect.pixels[1] + 1;
        const bucket = !info.rect.overlapsPixelCenter
            ? "none"
            : w <= 1 && h <= 1
            ? "1x1"
            : w <= 2 && h <= 2
            ? "<=2"
            : w <= 4 && h <= 4
            ? "<=4"
            : ">4";
        sizeHistogram.set(bucket, (sizeHistogram.get(bucket) ?? 0) + 1);
    }
    return {
        withRule: withRule.length,
        without: without.length,
        removed,
        removedTris,
        removedOverlapping,
        removedFrustumVisible,
        extentHistogram: Object.fromEntries(extentHistogram),
        keptTotal,
        keptTris,
        keptNotOverlapping,
        frustumInvisibleKept,
        sizeHistogram: Object.fromEntries(sizeHistogram),
        view: inputs.map(input =>
            input
                ? {
                      viewSize: input.view.viewSize,
                      ortho: input.view.ortho,
                      nearClip: input.view.nearClip,
                      count: input.count
                  }
                : null
        ),
        samples
    };
}
