/* Copyright (C) 2026 flywave.gl contributors */

/**
 * VSM mechanism probe page (internal diagnostic).
 *
 * Boots a standalone WebGPURenderer (no MapView) and runs the P-A / P-B
 * fact-finding probes for porting Unreal Engine Virtual Shadow Maps:
 * u32 shadow-page pool in a storage buffer, fragment-side 56-tap SMRT-like
 * reads, workgroup prefix sums, storage atomics, indirect dispatch, integer
 * builtins and r32uint storage textures.
 *
 * Automation handle: `window.vsmProbe` (not the repo's blacklisted probe
 * names). `runAll()` resolves to the result array; `done` becomes true when
 * the page has finished.
 */

import { WebGPURenderer } from "three/webgpu";

import {
    runBytePackCalibration,
    runProbeA,
    PROBE_HEIGHT,
    PROBE_WIDTH
} from "./probeA";
import { runAtomicChainProbe, runRawAtomicControls } from "./probeAtomic";
import { collectDeviceCapabilities, runProbeB } from "./probeB";
import { runProbeC } from "./probeC";
import { runTapTiming } from "./probeTiming";
import { type ProbeResult, GpuErrorTracker, ShaderCapture, sleep } from "./probeShared";

const boot = async (): Promise<void> => {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement | null;
    const handle: any = {
        results: [] as ProbeResult[],
        done: false,
        error: null as string | null,
        capabilities: null as unknown,
        shaderCapture: false,
        width: PROBE_WIDTH,
        height: PROBE_HEIGHT,
        mode: "all",
        runAll: null as null | (() => Promise<ProbeResult[]>)
    };
    (window as any).vsmProbe = handle;

    const hud = document.createElement("pre");
    hud.style.cssText =
        "position:fixed;left:8px;top:8px;right:8px;bottom:8px;z-index:9999;" +
        "margin:0;padding:10px;overflow:auto;background:rgba(8,12,20,.88);color:#d8e4f0;" +
        "font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;";
    hud.textContent = "vsm-probe-compute: booting WebGPU...";
    document.body.appendChild(hud);

    const renderHud = (lines: string[]) => {
        hud.textContent = lines.join("\n");
    };

    let runPromise: Promise<ProbeResult[]> | null = null;

    const execute = async (): Promise<ProbeResult[]> => {
        const results: ProbeResult[] = [];
        const tracker = new GpuErrorTracker();
        const capture = new ShaderCapture();
        try {
            if (!canvas) throw new Error("missing <canvas id='mapCanvas'>");
            if (!(navigator as any).gpu) throw new Error("navigator.gpu is not available");
            canvas.width = PROBE_WIDTH;
            canvas.height = PROBE_HEIGHT;
            const renderer = new WebGPURenderer({
                canvas,
                antialias: false,
                forceWebGL: false
            });
            await renderer.init();
            renderer.setPixelRatio(1);
            renderer.setSize(PROBE_WIDTH, PROBE_HEIGHT, false);
            tracker.attach(renderer);
            capture.attach(renderer);
            handle.shaderCapture = capture.available();
            handle.capabilities = await collectDeviceCapabilities(renderer);
            renderHud([
                "vsm-probe-compute: running...",
                `device: ${JSON.stringify(handle.capabilities.device.limits)}`,
                `compatibilityMode: ${handle.capabilities.compatibilityMode}`
            ]);

            const mode = new URLSearchParams(location.search).get("mode") ?? "all";
            handle.mode = mode;
            const guarded = async (name: string, run: () => Promise<ProbeResult[]>) => {
                try {
                    results.push(...(await run()));
                } catch (error) {
                    results.push({
                        name,
                        pass: false,
                        detail: `threw: ${(error as Error)?.stack ?? String(error)}`
                    });
                }
            };

            if (mode === "atomic") {
                await guarded("A task suite", () =>
                    runAtomicChainProbe(renderer, tracker, capture)
                );
                await guarded("A raw suite", () => runRawAtomicControls(renderer, tracker));
            } else if (mode === "raw") {
                await guarded("A raw suite", () => runRawAtomicControls(renderer, tracker));
            } else if (mode === "timing") {
                await guarded("B timing suite", () => runTapTiming(renderer, tracker));
            } else {
                await guarded("Calibration", async () => [
                    await runBytePackCalibration(renderer, tracker)
                ]);
                if (!tracker.errors.some(e => /shader|compil|WGSL|pipeline/i.test(e))) {
                    await guarded("P-A suite", () => runProbeA(renderer, capture, tracker));
                    await guarded("P-B suite", () =>
                        runProbeB(renderer, capture, tracker, handle.capabilities)
                    );
                    await guarded("P-C suite", () => runProbeC(renderer, capture, tracker));
                } else {
                    results.push({
                        name: "P-A / P-B skipped",
                        pass: false,
                        detail: "a shader/pipeline error was reported before the probes started"
                    });
                }
            }

            await sleep(100);
            results.push({
                name: "Device: no uncaptured WebGPU errors",
                pass: tracker.errors.length === 0,
                detail:
                    tracker.errors.length === 0
                        ? "0 uncaptured errors"
                        : `${tracker.errors.length} error(s): ${tracker.errors.join(" | ")}`
            });
            handle.results = results;
            handle.shaders = capture.modules;
            return results;
        } catch (error) {
            handle.error = (error as Error)?.stack ?? String(error);
            results.push({
                name: "boot",
                pass: false,
                detail: handle.error
            });
            handle.results = results;
            return results;
        } finally {
            handle.done = true;
            const lines = [
                `vsm-probe-compute  done=${handle.done}  shaderCapture=${handle.shaderCapture}`,
                handle.error ? `ERROR: ${handle.error}` : `results: ${handle.results.length}`,
                ""
            ];
            for (const result of handle.results as ProbeResult[]) {
                lines.push(`${result.pass ? "PASS" : "FAIL"} ${result.name}`);
                lines.push(`     ${result.detail}`);
            }
            renderHud(lines);
        }
    };

    handle.runAll = async () => {
        runPromise = runPromise ?? execute();
        return runPromise;
    };

    // Auto-run so the CDP driver only has to poll `window.vsmProbe.done`.
    void handle.runAll();
};

boot().catch(error => {
    const handle = (window as any).vsmProbe;
    if (handle) {
        handle.done = true;
        handle.error = (error as Error)?.stack ?? String(error);
    }
    // eslint-disable-next-line no-console
    console.error("vsm-probe-compute boot failed:", error);
});
