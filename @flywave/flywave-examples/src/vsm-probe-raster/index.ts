/* Copyright (C) 2026 flywave.gl contributors */

/**
 * VSM raster probe page (second feasibility round, internal diagnostic).
 *
 * Verifies, on real WebGPU (Metal), the mechanisms needed to port UE Virtual
 * Shadow Maps onto a single `depth32float` page pool:
 *   R1 reversed-depth attachment + hardware `greater` (max)
 *   R2 multiple `renderer.render` calls with RT viewport/scissor per page
 *   R3 one pass with per-object viewport/scissor (`setRenderObjectFunction`)
 *   R4 ArrayCamera multi-viewport draws
 *   R5 compute-written u32 depth merged through `material.depthNode`
 *   R6 rough CPU submit cost (200 casters x 20 pages, both pool sizes)
 *   R7 pool size limit / 16384x2048 depth attachment
 *
 * Automation handle (no blacklisted prefix): `window.vsmProbeRaster`.
 * `?run=1` starts the full run automatically; otherwise call `runAll()`.
 */

import { OrthographicCamera, Scene, WebGPURenderer } from "three/webgpu";
import { screenUV, texture } from "three/tsl";

import { runR5 } from "./probe-compute-merge";
import {
    addBox,
    clearPoolDepth,
    createDepthPool,
    createFullscreenPass,
    createProbeRenderer,
    disposeDepthPool,
    installGpuErrorSink,
    renderRetained,
    type ProbeEnv,
    type ProbeResult
} from "./probe-core";
import { runR1, runR2, runR3, runR4 } from "./probe-raster";
import { runR6, runR7 } from "./probe-cost-limits";

const CANVAS_WIDTH = 2560;
const CANVAS_HEIGHT = 1440;

type ProbeRunner = (env: ProbeEnv) => Promise<ProbeResult>;

interface ProbeHandle {
    readyState: "booting" | "ready" | "error";
    bootError: string | null;
    results: ProbeResult[];
    gpuErrors: string[];
    notes: string[];
    limits: Record<string, number>;
    runAll: () => Promise<ProbeResult[]>;
    run: (names: string[]) => Promise<ProbeResult[]>;
    clearErrors: () => void;
    preview: () => Promise<void>;
    renderer: WebGPURenderer | null;
}

const RUNNERS: Array<[string, ProbeRunner]> = [
    ["R1", runR1],
    ["R2", runR2],
    ["R3", runR3],
    ["R4", runR4],
    ["R5", runR5],
    ["R6", runR6],
    ["R7", runR7]
];

/** Minimal on-page HUD so a human can see progress without devtools. */
function createHud(): HTMLDivElement {
    const hud = document.createElement("div");
    hud.style.cssText = [
        "position:absolute",
        "top:8px",
        "left:8px",
        "z-index:10",
        "max-width:70%",
        "max-height:95%",
        "overflow:auto",
        "padding:8px 10px",
        "background:rgba(0,0,0,0.72)",
        "color:#d8ffd8",
        "font:12px/1.45 Menlo,Consolas,monospace",
        "white-space:pre-wrap",
        "pointer-events:none"
    ].join(";");
    document.body.appendChild(hud);
    return hud;
}

async function boot(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    if (!canvas) {
        throw new Error("canvas #mapCanvas not found");
    }
    canvas.width = CANVAS_WIDTH;
    canvas.height = CANVAS_HEIGHT;

    const hud = createHud();
    const gpuErrors: string[] = [];
    const notes: string[] = [];
    const results: ProbeResult[] = [];
    const limits: Record<string, number> = {};
    const log = (line: string): void => {
        notes.push(line);
        hud.textContent = [`state=${handle.readyState}`, ...notes.slice(-24)].join("\n");
        // eslint-disable-next-line no-console
        console.log(`[vsm-probe-raster] ${line}`);
    };

    const handle: ProbeHandle = {
        readyState: "booting",
        bootError: null,
        results,
        gpuErrors,
        notes,
        limits,
        runAll: async () => run([]),
        run: async names => run(names),
        clearErrors: () => {
            gpuErrors.length = 0;
        },
        preview: async () => {},
        renderer: null
    };
    (window as unknown as { vsmProbeRaster: ProbeHandle }).vsmProbeRaster = handle;

    /** Renders a 2x2 page grid drawn through RT viewport/scissor to the canvas. */
    const renderPreview = async (renderer: WebGPURenderer): Promise<void> => {
        const pool = createDepthPool(1024, 512);
        const scene = new Scene();
        const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
        camera.updateMatrixWorld(true);
        const colors = [0xff5050, 0x50ff50, 0x5050ff, 0xffd050];
        clearPoolDepth(renderer, pool);
        for (let page = 0; page < 4; page++) {
            scene.clear();
            addBox(scene, 0, 0, -5, 1.4, colors[page]);
            pool.rt.viewport.set(page * 256, 0, 256, 256);
            pool.rt.scissor.set(page * 256, 0, 256, 256);
            pool.rt.scissorTest = true;
            renderRetained(renderer, pool, scene, camera);
        }
        const blit = createFullscreenPass(() => texture(pool.rt.texture, screenUV));
        renderer.setRenderTarget(null);
        const previousClear = renderer.autoClearColor;
        renderer.autoClear = true;
        renderer.autoClearColor = true;
        renderer.render(blit.scene, blit.camera);
        renderer.autoClear = false;
        renderer.autoClearColor = previousClear;
        disposeDepthPool(pool);
        log("preview: 4 pages via RT viewport/scissor blitted to canvas");
    };

    const run = async (names: string[]): Promise<ProbeResult[]> => {
        results.length = 0;
        const env: ProbeEnv = {
            renderer: handle.renderer as WebGPURenderer,
            canvas,
            gpuErrors,
            log
        };
        const selected =
            names.length === 0 ? RUNNERS : RUNNERS.filter(([name]) => names.includes(name));
        for (const [name, runner] of selected) {
            const errorMark = gpuErrors.length;
            let result: ProbeResult;
            try {
                result = await runner(env);
            } catch (error) {
                result = { name, pass: false, detail: `threw: ${String(error)}` };
            }
            const newErrors = gpuErrors.slice(errorMark);
            if (newErrors.length > 0) {
                result = {
                    name: result.name,
                    pass: false,
                    detail: `${result.detail} | GPU ERRORS: ${newErrors.join(" ; ")}`
                };
            }
            results.push(result);
            log(`${result.pass ? "PASS" : "FAIL"} ${result.name}`);
        }
        hud.textContent = [
            `state=${handle.readyState}`,
            `gpuErrors=${gpuErrors.length}`,
            ...results.map(
                item => `${item.pass ? "PASS" : "FAIL"} ${item.name}\n  ${item.detail}`
            )
        ].join("\n");
        return results;
    };

    try {
        const renderer = await createProbeRenderer(canvas, CANVAS_WIDTH, CANVAS_HEIGHT);
        handle.renderer = renderer;
        installGpuErrorSink(renderer, gpuErrors);
        const device = (renderer.backend as any)?.device;
        limits.maxTextureDimension2D = device?.limits?.maxTextureDimension2D ?? -1;
        limits.maxStorageBufferBindingSize = device?.limits?.maxStorageBufferBindingSize ?? -1;
        limits.maxBufferSize = device?.limits?.maxBufferSize ?? -1;
        limits.canvasWidth = CANVAS_WIDTH;
        limits.canvasHeight = CANVAS_HEIGHT;
        handle.readyState = "ready";
        handle.preview = async () => renderPreview(renderer);
        log(
            `renderer ready; reversedDepthBuffer=${renderer.reversedDepthBuffer} ` +
                `maxTextureDimension2D=${limits.maxTextureDimension2D}`
        );
        if (new URLSearchParams(window.location.search).get("run") === "1") {
            void run([]).then(() => renderPreview(renderer).catch(() => undefined));
        }
    } catch (error) {
        handle.readyState = "error";
        handle.bootError = String(error);
        hud.textContent = `state=error\n${handle.bootError}`;
        // eslint-disable-next-line no-console
        console.error("[vsm-probe-raster] boot failed", error);
    }
}

void boot();
