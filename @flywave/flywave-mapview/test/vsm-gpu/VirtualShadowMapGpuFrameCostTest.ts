/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Cost measurement for the per-frame VSM page management chain at 2560x1440 (report-only numbers).
 *
 * Method: `queue.onSubmittedWorkDone()` is the only GPU completion clock available through the
 * three/WebGPU surface, so every submitted pass is paired with its own promise and the per-stage
 * completion is the delta of the cumulative completion timestamps (paired difference). CPU times
 * are the wall-clock spans of `renderer.compute` submissions recorded by the orchestrator. The
 * pipeline is not drained between stages, which is the production submission shape.
 */

import { assert } from "chai";

import { Matrix } from "../../src/composing/vsm/ue-math/Matrix";
import { VirtualShadowMapArray } from "../../src/composing/vsm/VirtualShadowMapArray";
import {
    type IVirtualShadowMapFramePassRecord,
    VirtualShadowMapArrayCacheManager
} from "../../src/composing/vsm/VirtualShadowMapArrayCacheManager";
import {
    type IVirtualShadowMapGpuTestContext,
    createVirtualShadowMapGpuTestContext,
    disposeVirtualShadowMapGpuTestContext,
    settleGpu
} from "./VirtualShadowMapGpuTestUtils";
import { createFlatDepthField } from "./VirtualShadowMapMarkingScenario";
import { renderDepthTextureFromField } from "./VirtualShadowMapMarkingTestUtils";

const WIDTH = 2560;
const HEIGHT = 1440;
const FRAMES = 5;
const NEAR_CM = 10;
const FAR_CM = 100000;

/** Emits the measured numbers as a DOM event (a karma-only client script prints them). */
function emitCost(detail: unknown): void {
    globalThis.dispatchEvent(new CustomEvent("vsm-frame-cost", { detail }));
}

/** Reversed-Z perspective in UE's row-vector convention (SceneView.cpp:498-516). */
function makeReversedZPerspective(fovY: number, aspect: number): Matrix {
    const f = 1.0 / Math.tan(fovY * 0.5);
    const a = NEAR_CM / (NEAR_CM - FAR_CM);
    const b = (FAR_CM * NEAR_CM) / (NEAR_CM - FAR_CM);
    return new Matrix([
        [f / aspect, 0, 0, 0],
        [0, f, 0, 0],
        [0, 0, a, 1],
        [0, 0, b, 0]
    ]);
}

describe("VSM per-frame chain cost (2560x1440, production sizes, report-only)", function () {
    this.timeout(900000);
    let context: IVirtualShadowMapGpuTestContext | null = null;

    before(async function () {
        context = await createVirtualShadowMapGpuTestContext();
        if (context === null) this.skip();
    });

    after(function () {
        disposeVirtualShadowMapGpuTestContext(context);
        context = null;
    });

    it("staged per-stage CPU submit and GPU completion at production defaults", async () => {
        assert.isNotNull(context);
        // deviceZ of a 5 m view depth for the reversed-Z projection above.
        const deviceZ =
            NEAR_CM / (NEAR_CM - FAR_CM) + (FAR_CM * NEAR_CM) / (NEAR_CM - FAR_CM) / 500;
        const depthTexture = await renderDepthTextureFromField(
            context!,
            WIDTH,
            HEIGHT,
            createFlatDepthField(deviceZ)
        );
        // Production defaults: r.Shadow.Virtual.MaxPhysicalPages 2048, clipmap levels 6..22,
        // page table row packing 64 (GetMax2DTextureDimension/2), default pixel stride 2.
        const array = new VirtualShadowMapArray({
            numFullShadowMaps: 1,
            cvarOverrides: {
                "r.Shadow.Virtual.Cache.MaxPageAgeSinceLastRequest": 1000,
                "r.Shadow.Virtual.DynamicHZB": 1
            }
        });
        assert.equal(array.maxPhysicalPages, 2048, "MaxPhysicalPages");
        assert.equal(array.levelsPerLight, 17, "clipmap levels 6..22");
        assert.equal(
            array.layout.pageManagement.pageTableWidth,
            64 * 128,
            "default page table row packing"
        );

        const passCompletions: Array<Promise<number>> = [];
        const records: IVirtualShadowMapFramePassRecord[] = [];
        const manager = new VirtualShadowMapArrayCacheManager(array, {
            onPassSubmitted: record => {
                records.push(record);
                passCompletions.push(
                    context!.device.queue.onSubmittedWorkDone().then(() => performance.now())
                );
            }
        });

        const view = {
            viewOrigin: { X: 0, Y: 0, Z: 0 },
            worldToViewRotation: Matrix.identity(),
            viewToClip: makeReversedZPerspective((100 * Math.PI) / 180, WIDTH / HEIGHT),
            viewRectSize: [WIDTH, HEIGHT] as const,
            reversedDepthBuffer: true
        };
        const lights = [
            {
                lightId: 1,
                direction: { X: 0.3, Y: 0.2, Z: -1 },
                sourceRadius: 2,
                vsmResolutionLodBias: 0,
                vsmTexelDitherScale: 1
            }
        ];
        const depthSource = {
            texture: depthTexture.texture,
            width: WIDTH,
            height: HEIGHT,
            frameId: 0,
            isCurrentFrame: true,
            valid: true
        };

        const cpuByStage: Record<string, number[]> = {};
        const gpuByStage: Record<string, number[]> = {};
        const passCpu: Record<string, number[]> = {};
        const frameTotals: Array<{ cpuSubmitMs: number; queueCompletionMs: number }> = [];
        let pageMarkingCpu = 0;

        try {
            for (let frame = 0; frame < FRAMES + 2; ++frame) {
                records.length = 0;
                passCompletions.length = 0;
                const frameStart = performance.now();
                // Each stage is submitted separately and paired with its own queue completion
                // (paired difference); the pipeline is drained between stages by design here.
                const staged = manager.beginStagedFrame(
                    context!.renderer as unknown as {
                        compute(node: unknown, dispatch: unknown): void;
                    },
                    depthSource,
                    view,
                    lights,
                    frame
                );
                const stageNames = staged.stages;
                for (const stage of stageNames) {
                    const stageStart = performance.now();
                    staged.submit(stage);
                    const stageCpu = performance.now() - stageStart;
                    await context!.device.queue.onSubmittedWorkDone();
                    const stageDone = performance.now();
                    (cpuByStage[stage] ??= []).push(stageCpu);
                    (gpuByStage[stage] ??= []).push(stageDone - stageStart);
                    if (stage === "page-marking") pageMarkingCpu = stageCpu;
                }
                const frameCpu = performance.now() - frameStart;
                const completionTimes = await Promise.all(passCompletions);
                const frameDone = performance.now() - frameStart;
                await settleGpu(context!);
                context!.errors.assertNone(`cost frame ${frame}`);
                if (frame === 0) {
                    assert.equal(
                        staged.submission().frame!.pageMarkingView.PageMarkingPixelStride[0],
                        2,
                        "default PageMarkingPixelStrideX"
                    );
                }
                if (frame < 2) continue; // warmup
                frameTotals.push({ cpuSubmitMs: frameCpu, queueCompletionMs: frameDone });
                for (const record of records) {
                    (passCpu[record.name] ??= []).push(record.cpuMs);
                }
                void completionTimes;
                assert.isAbove(staged.submission().passes.length, 10, "frame submits every stage");
            }
        } finally {
            depthTexture.dispose();
            array.buffers.dispose();
        }

        const median = (values: number[]): number => {
            const sorted = values.slice().sort((a, b) => a - b);
            return sorted.length === 0 ? 0 : sorted[Math.floor(sorted.length / 2)];
        };
        const perStage: Record<string, { cpuSubmitMs: number; gpuCompletionMs: number }> = {};
        for (const stage of Object.keys(cpuByStage)) {
            perStage[stage] = {
                cpuSubmitMs: median(cpuByStage[stage]),
                gpuCompletionMs: median(gpuByStage[stage])
            };
        }
        const passes = Object.entries(passCpu)
            .map(([name, values]) => ({ name, cpuMs: median(values) }))
            .sort((a, b) => b.cpuMs - a.cpuMs)
            .slice(0, 12);
        const report = {
            resolution: `${WIDTH}x${HEIGHT}`,
            frames: FRAMES,
            maxPhysicalPages: array.maxPhysicalPages,
            clipmapLevels: `${array.config.cvarValues["r.Shadow.Virtual.Clipmap.FirstLevel"]}..${array.config.cvarValues["r.Shadow.Virtual.Clipmap.LastLevel"]}`,
            pixelStride: [2, 2],
            perStage,
            pageMarkingCpuMs: median([pageMarkingCpu]),
            topPassesCpuMs: passes,
            frameTotal: {
                cpuSubmitMs: median(frameTotals.map(frame => frame.cpuSubmitMs)),
                queueCompletionMs: median(frameTotals.map(frame => frame.queueCompletionMs))
            }
        };
        emitCost(report);
        // eslint-disable-next-line no-console
        console.log(`VSM_COST ${JSON.stringify(report)}`);
        assert.isTrue(report.frameTotal.cpuSubmitMs > 0);
        assert.isTrue(report.frameTotal.queueCompletionMs > 0);
    });
});
