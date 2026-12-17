/* Copyright (C) 2026 flywave.gl contributors */

import type { Camera, ComputeNode, Scene } from "three/webgpu";

/**
 * Engine-side pipeline precompilation coordinator (UE PSO precache analogue:
 * `CollectPSOInitializers` → `RequestPrecachePSOs` → `NumPrecompilesRemaining`).
 *
 * `MapView` starts it before the first frame is presented. Every phase runs
 * through a budgeted executor:
 * - `compileCompute` → three `Renderer.compileComputeAsync` (8 ms budget / rAF yield);
 * - `compileScene`   → three `Renderer.compileAsync` (same scheduler);
 * - `compilePost`    → optional host hook.
 *
 * There are no events: callers may read {@link status} / `MapView.compileRemaining`.
 */
export type PrewarmPhase =
    | "idle"
    | "data"
    | "compute"
    | "scene"
    | "post"
    | "done"
    | "failed"
    | "cancelled";

export interface PrewarmStatus {
    phase: PrewarmPhase;
    loaded: number;
    total: number;
    remaining: number;
}

export interface PrewarmContext {
    scene: Scene;
    camera: Camera;
}

export interface PrewarmRunner {
    /** Visible tiles / textures / Nanite pages ready enough to build pipelines. */
    isDataReady(): boolean;
    /** Compute kernels to precompile (empty for ordinary mesh-only content). */
    collectComputeNodes(context: PrewarmContext): readonly ComputeNode[];
    compileCompute(
        nodes: readonly ComputeNode[],
        onProgress: (loaded: number, total: number) => void
    ): Promise<void>;
    compileScene(
        scene: Scene,
        camera: Camera,
        onProgress: (loaded: number, total: number) => void
    ): Promise<void>;
    compilePost?(scene: Scene, camera: Camera): Promise<void>;
}

export interface PrewarmCoordinatorOptions {
    runner: PrewarmRunner;
    /** Called when compilation ends (done, failed or cancelled). */
    onComplete?: (status: PrewarmStatus) => void;
    /** Polling interval while waiting for content data (ms). */
    dataPollMs?: number;
}

const DEFAULT_DATA_POLL_MS = 16;

export class PrewarmCoordinator {
    private readonly m_runner: PrewarmRunner;
    private readonly m_onComplete?: (status: PrewarmStatus) => void;
    private readonly m_dataPollMs: number;
    private m_status: PrewarmStatus = { phase: "idle", loaded: 0, total: 0, remaining: 0 };
    private m_generation = 0;
    private m_running = false;
    private m_error: unknown;

    constructor(options: PrewarmCoordinatorOptions) {
        this.m_runner = options.runner;
        this.m_onComplete = options.onComplete;
        this.m_dataPollMs = Math.max(1, options.dataPollMs ?? DEFAULT_DATA_POLL_MS);
    }

    get status(): PrewarmStatus {
        return { ...this.m_status };
    }

    /** Remaining compile work in the current phase (UE NumPrecompilesRemaining analogue). */
    get remaining(): number {
        return this.m_status.remaining;
    }

    get isRunning(): boolean {
        return this.m_running;
    }

    /** True once the coordinator will no longer hold back the first frame. */
    get isComplete(): boolean {
        return (
            this.m_status.phase === "done" ||
            this.m_status.phase === "failed" ||
            this.m_status.phase === "cancelled"
        );
    }

    get error(): unknown {
        return this.m_error;
    }

    /**
     * Starts a run. Idempotent while running or after completion; a failed or
     * cancelled coordinator can be restarted for newly visible content.
     */
    start(context: PrewarmContext): void {
        if (this.m_running || this.m_status.phase === "done") {
            return;
        }
        this.m_error = undefined;
        this.m_running = true;
        const generation = ++this.m_generation;
        this.setStatus("data", 0, 1);
        void this.run(generation, context);
    }

    cancel(): void {
        if (this.isComplete && !this.m_running) {
            return;
        }
        this.m_generation++;
        this.m_running = false;
        this.setStatus("cancelled", 0, 0);
        this.m_onComplete?.(this.status);
    }

    dispose(): void {
        this.cancel();
    }

    private async run(generation: number, context: PrewarmContext): Promise<void> {
        try {
            while (!this.m_runner.isDataReady()) {
                if (!this.isCurrent(generation)) {
                    return;
                }
                await delay(this.m_dataPollMs);
            }
            if (!this.isCurrent(generation)) {
                return;
            }

            const nodes = this.m_runner.collectComputeNodes(context);
            if (nodes.length > 0) {
                this.setStatus("compute", 0, nodes.length);
                await this.m_runner.compileCompute(nodes, (loaded, total) => {
                    if (this.isCurrent(generation)) {
                        this.setStatus("compute", loaded, total > 0 ? total : nodes.length);
                    }
                });
                if (!this.isCurrent(generation)) {
                    return;
                }
            } else {
                this.setStatus("compute", 0, 0);
            }

            this.setStatus("scene", 0, 1);
            await this.m_runner.compileScene(context.scene, context.camera, (loaded, total) => {
                if (this.isCurrent(generation)) {
                    this.setStatus("scene", loaded, total > 0 ? total : this.m_status.total);
                }
            });
            if (!this.isCurrent(generation)) {
                return;
            }

            if (this.m_runner.compilePost) {
                this.setStatus("post", 0, 1);
                await this.m_runner.compilePost(context.scene, context.camera);
                if (!this.isCurrent(generation)) {
                    return;
                }
            }

            this.m_running = false;
            this.setStatus("done", 1, 1);
            this.m_onComplete?.(this.status);
        } catch (error) {
            if (!this.isCurrent(generation)) {
                return;
            }
            this.m_error = error;
            this.m_running = false;
            this.setStatus("failed", 0, 0);
            // A failed precompile must never strand the render loop: report
            // completion so the host can present the frame (pipelines will be
            // built lazily by three, same as without prewarm).
            this.m_onComplete?.(this.status);
        }
    }

    private isCurrent(generation: number): boolean {
        return this.m_generation === generation && this.m_running;
    }

    private setStatus(phase: PrewarmPhase, loaded: number, total: number): void {
        const remaining =
            phase === "done" || phase === "failed" || phase === "cancelled"
                ? 0
                : Math.max(0, total - loaded);
        this.m_status = { phase, loaded, total, remaining };
    }
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => {
        setTimeout(resolve, ms);
    });
}
