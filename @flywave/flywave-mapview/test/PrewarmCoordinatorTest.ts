/* Copyright (C) 2026 flywave.gl contributors */

import { assert } from "chai";
import { type Camera, type ComputeNode, PerspectiveCamera, type Scene } from "three/webgpu";

import {
    PrewarmCoordinator,
    type PrewarmContext,
    type PrewarmRunner
} from "../src/composing/PrewarmCoordinator";

function makeContext(): PrewarmContext {
    return {
        scene: {} as Scene,
        camera: new PerspectiveCamera()
    };
}

function makeNodes(count: number): ComputeNode[] {
    return new Array(count).fill({}) as ComputeNode[];
}

function deferred(): {
    promise: Promise<void>;
    resolve: () => void;
    reject: (error: unknown) => void;
} {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

class FakeRunner implements PrewarmRunner {
    readonly calls: string[] = [];
    dataReady = true;
    computeNodes: ComputeNode[] = [];
    compileComputeGate?: ReturnType<typeof deferred>;
    compileSceneGate?: ReturnType<typeof deferred>;
    compilePostGate?: ReturnType<typeof deferred>;
    sceneProgress?: (loaded: number, total: number) => void;
    failAt?: "compute" | "scene" | "post";

    isDataReady(): boolean {
        this.calls.push("isDataReady");
        return this.dataReady;
    }

    collectComputeNodes(): readonly ComputeNode[] {
        this.calls.push("collectComputeNodes");
        return this.computeNodes;
    }

    async compileCompute(
        nodes: readonly ComputeNode[],
        onProgress: (loaded: number, total: number) => void
    ): Promise<void> {
        this.calls.push("compileCompute");
        if (this.compileComputeGate) {
            onProgress(1, nodes.length);
            await this.compileComputeGate.promise;
            if (this.failAt === "compute") throw new Error("compute failed");
            onProgress(nodes.length, nodes.length);
        } else {
            if (this.failAt === "compute") throw new Error("compute failed");
            onProgress(nodes.length, nodes.length);
        }
    }

    async compileScene(
        _scene: Scene,
        _camera: Camera,
        onProgress: (loaded: number, total: number) => void
    ): Promise<void> {
        this.calls.push("compileScene");
        this.sceneProgress = onProgress;
        if (this.compileSceneGate) {
            onProgress(1, 3);
            await this.compileSceneGate.promise;
        }
        if (this.failAt === "scene") throw new Error("scene failed");
        onProgress(3, 3);
    }

    async compilePost(): Promise<void> {
        this.calls.push("compilePost");
        if (this.compilePostGate) {
            await this.compilePostGate.promise;
        }
        if (this.failAt === "post") throw new Error("post failed");
    }
}

async function flush(): Promise<void> {
    for (let i = 0; i < 8; i++) {
        await Promise.resolve();
    }
}

function wait(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

describe("PrewarmCoordinator", () => {
    it("runs data → compute → scene → post → done", async () => {
        const runner = new FakeRunner();
        runner.computeNodes = makeNodes(2);
        const completions: string[] = [];
        const coordinator = new PrewarmCoordinator({
            runner,
            onComplete: status => completions.push(status.phase)
        });
        coordinator.start(makeContext());
        await flush();
        await flush();

        assert.deepEqual(
            runner.calls.filter(c => c.startsWith("compile")),
            ["compileCompute", "compileScene", "compilePost"]
        );
        assert.deepEqual(completions, ["done"]);
        assert.strictEqual(coordinator.status.phase, "done");
        assert.strictEqual(coordinator.remaining, 0);
        assert.isTrue(coordinator.isComplete);
        assert.isFalse(coordinator.isRunning);
    });

    it("skips the compute phase when there are no compute nodes", async () => {
        const runner = new FakeRunner();
        const coordinator = new PrewarmCoordinator({ runner });
        coordinator.start(makeContext());
        await flush();
        await flush();
        assert.notInclude(runner.calls, "compileCompute");
        assert.include(runner.calls, "compileScene");
        assert.strictEqual(coordinator.status.phase, "done");
    });

    it("exposes progress and remaining work in the active phase", async () => {
        const runner = new FakeRunner();
        runner.computeNodes = makeNodes(4);
        runner.compileComputeGate = deferred();
        const coordinator = new PrewarmCoordinator({ runner });
        coordinator.start(makeContext());
        await flush();

        assert.strictEqual(coordinator.status.phase, "compute");
        assert.strictEqual(coordinator.status.loaded, 1);
        assert.strictEqual(coordinator.status.total, 4);
        assert.strictEqual(coordinator.remaining, 3);

        runner.compileComputeGate.resolve();
        await flush();
        await flush();
        assert.strictEqual(coordinator.status.phase, "done");
        assert.strictEqual(coordinator.remaining, 0);
    });

    it("waits for data readiness before compiling", async () => {
        const runner = new FakeRunner();
        runner.dataReady = false;
        const coordinator = new PrewarmCoordinator({ runner, dataPollMs: 1 });
        coordinator.start(makeContext());
        await flush();
        assert.strictEqual(coordinator.status.phase, "data");
        assert.notInclude(runner.calls, "compileScene");

        runner.dataReady = true;
        await wait(20);
        await flush();
        assert.strictEqual(coordinator.status.phase, "done");
    });

    it("is idempotent while running and after completion", async () => {
        const runner = new FakeRunner();
        const coordinator = new PrewarmCoordinator({ runner });
        coordinator.start(makeContext());
        coordinator.start(makeContext());
        await flush();
        await flush();
        coordinator.start(makeContext());
        await flush();
        assert.strictEqual(runner.calls.filter(c => c === "compileScene").length, 1);
    });

    it("stops at cancel and does not enter later phases", async () => {
        const runner = new FakeRunner();
        runner.computeNodes = makeNodes(2);
        runner.compileComputeGate = deferred();
        const completions: string[] = [];
        const coordinator = new PrewarmCoordinator({
            runner,
            onComplete: status => completions.push(status.phase)
        });
        coordinator.start(makeContext());
        await flush();
        coordinator.cancel();
        assert.strictEqual(coordinator.status.phase, "cancelled");
        assert.isTrue(coordinator.isComplete);

        runner.compileComputeGate.resolve();
        await flush();
        await flush();
        assert.notInclude(runner.calls, "compileScene");
        assert.deepEqual(completions, ["cancelled"]);
    });

    it("marks failed and releases the render gate when a phase throws", async () => {
        const runner = new FakeRunner();
        runner.failAt = "scene";
        const completions: string[] = [];
        const coordinator = new PrewarmCoordinator({
            runner,
            onComplete: status => completions.push(status.phase)
        });
        coordinator.start(makeContext());
        await flush();
        await flush();
        assert.strictEqual(coordinator.status.phase, "failed");
        assert.isTrue(coordinator.isComplete);
        assert.isFalse(coordinator.isRunning);
        assert.deepEqual(completions, ["failed"]);
        assert.isNotNull(coordinator.error);
    });

    it("dispose cancels an in-flight run", async () => {
        const runner = new FakeRunner();
        runner.compileSceneGate = deferred();
        const coordinator = new PrewarmCoordinator({ runner });
        coordinator.start(makeContext());
        await flush();
        coordinator.dispose();
        assert.strictEqual(coordinator.status.phase, "cancelled");
        runner.compileSceneGate.resolve();
        await flush();
        assert.strictEqual(coordinator.status.phase, "cancelled");
    });
});
