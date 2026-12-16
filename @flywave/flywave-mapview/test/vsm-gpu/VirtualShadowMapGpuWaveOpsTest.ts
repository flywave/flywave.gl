/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Tests of the wave / thread-group aggregation helpers
 * (`src/composing/vsm/gpu/VirtualShadowMapWaveOps.ts`).
 *
 * Three groups:
 *   1. offline WGSL assertions (no GPU): the subgroup path must compile to
 *      subgroupAdd/subgroupExclusiveAdd/subgroupBroadcastFirst and the per-lane fallback must not
 *      contain a single `subgroup` token — this is what stops the fallback from being silently
 *      replaced by the same kernel;
 *   2. waveInterlockedAddScalar: both paths return a permutation of the counter range, for a fully
 *      active wave and for masked lanes (WaveOpUtil.ush:53-64 / :127-147);
 *   3. threadGroupPrefixSum: exclusive prefix sums match a CPU scan for the 1024-thread block and
 *      for the 256 x 4 fallback (ThreadGroupPrefixSum.ush:30-68, PackAvailablePages .usf:685-722).
 */

import { assert } from "chai";
import { Fn, globalId, If, int, localId, uint, uniform, workgroupId } from "three/tsl";
import { StorageBufferAttribute, WebGPURenderer } from "three/webgpu";

import { type TslNode, storageOf } from "../../src/composing/vsm/gpu/VirtualShadowMapTslInterop";
import {
    threadGroupPrefixSum,
    waveInterlockedAddScalar
} from "../../src/composing/vsm/gpu/VirtualShadowMapWaveOps";
import {
    type IVirtualShadowMapGpuTestContext,
    createVirtualShadowMapGpuTestContext,
    disposeVirtualShadowMapGpuTestContext,
    isPermutationOfRange,
    runKernel
} from "./VirtualShadowMapGpuTestUtils";

/**
 * `StorageBufferAttribute` over a typed array: the declared constructor takes (array, itemSize),
 * the three-argument (count, itemSize, type) form is not declared.
 */
function storageAttribute(
    elementCount: number,
    Ctor: Uint32ArrayConstructor | Int32ArrayConstructor
): StorageBufferAttribute {
    return new StorageBufferAttribute(new Ctor(elementCount), 1);
}

/** Compiles a wave kernel offline and returns the WGSL three generates (no GPU needed). */
function compileWaveKernelWgsl(useSubgroups: boolean): string {
    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    };
    // The offline recipe only needs an object the builder can query; no device is created.
    const renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement });
    // The device is absent offline; report every feature as supported so three does not log a
    // warning for the subgroup intrinsics (the codegen is identical either way).
    renderer.hasFeature = () => true;
    renderer.hasCompatibility = () => false;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };

    const counter = storageAttribute(1, Uint32Array);
    const output = storageAttribute(32, Uint32Array);
    const counterNode = storageOf(counter, "uint", 1).toAtomic();
    const outputNode = storageOf(output, "uint", 32);
    const kernel = Fn(() => {
        const result = waveInterlockedAddScalar(counterNode.element(uint(0)), uint(1), {
            useSubgroups
        });
        outputNode.element(globalId.x).assign(result.original);
    })().computeKernel([32, 1, 1]);

    const backend = renderer.backend as unknown as {
        createNodeBuilder(
            object: unknown,
            target: unknown
        ): {
            compute: unknown;
            build(): void;
            computeShader: string;
        };
    };
    const builder = backend.createNodeBuilder(null, renderer);
    builder.compute = kernel;
    builder.build();
    return builder.computeShader;
}

/** Compiles a workgroupArray prefix-sum kernel offline and returns the WGSL. */
function compilePrefixSumKernelWgsl(numThreadsPerGroup: number, rounds: number): string {
    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    };
    const renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement });
    renderer.hasFeature = () => true;
    renderer.hasCompatibility = () => false;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };

    const elements = numThreadsPerGroup * rounds;
    const input = storageOf(storageAttribute(elements, Uint32Array), "uint", elements);
    const output = storageOf(storageAttribute(elements, Uint32Array), "uint", elements);
    const kernel = Fn(() => {
        const result = threadGroupPrefixSum(
            localId.x,
            elementIndex => input.element(elementIndex),
            (elementIndex, offset) => {
                output.element(elementIndex).assign(offset);
            },
            { numThreadsPerGroup, rounds }
        );
        If(localId.x.equal(uint(0)), () => {
            output.element(uint(0)).assign(result.groupSum);
        });
    })().computeKernel([numThreadsPerGroup, 1, 1]);

    const backend = renderer.backend as unknown as {
        createNodeBuilder(
            object: unknown,
            target: unknown
        ): {
            compute: unknown;
            build(): void;
            computeShader: string;
        };
    };
    const builder = backend.createNodeBuilder(null, renderer);
    builder.compute = kernel;
    builder.build();
    return builder.computeShader;
}

describe("VSM wave ops: offline WGSL (no GPU)", () => {
    it("compiles the subgroup path with the UE intrinsics", () => {
        const wgsl = compileWaveKernelWgsl(true);
        assert.include(wgsl, "enable subgroups;");
        assert.include(wgsl, "subgroupAdd");
        assert.include(wgsl, "subgroupExclusiveAdd");
        assert.include(wgsl, "subgroupBroadcastFirst");
        assert.match(wgsl, /atomicAdd\(\s*&/);
    });

    it("compiles the per-lane fallback with no subgroup intrinsic at all", () => {
        const wgsl = compileWaveKernelWgsl(false);
        // three emits the `subgroup_size` builtin whenever the device advertises the feature, so
        // the guard is on the collective calls, not on the word "subgroup".
        assert.notMatch(wgsl, /subgroup(Add|ExclusiveAdd|BroadcastFirst|Elect)\s*\(/);
        assert.include(wgsl, "atomicAdd");
    });

    it("compiles different kernels for the two paths", () => {
        assert.notEqual(compileWaveKernelWgsl(true), compileWaveKernelWgsl(false));
    });

    it("uses a workgroup-scoped array (not a storage scratch) for the prefix sum", () => {
        // UE's ThreadGroupPrefixSum uses `groupshared`; TSL's workgroupArray must emit
        // `var<workgroup> ... : array<u32, 2 * NUM_THREADS_PER_GROUP>`.
        const wgsl = compilePrefixSumKernelWgsl(1024, 1);
        assert.match(wgsl, /var<workgroup>/);
        assert.match(wgsl, /array<\s*u32,\s*2048\s*>/);
        assert.match(wgsl, /workgroupBarrier\(\)/);
        // The 256 x 4 fallback keeps the same 8 KiB workspace.
        const fallback = compilePrefixSumKernelWgsl(256, 4);
        assert.match(fallback, /var<workgroup>/);
        assert.match(fallback, /array<\s*u32,\s*512\s*>/);
    });
});

// ---------------------------------------------------------------------------------------------
// GPU differential tests
// ---------------------------------------------------------------------------------------------
describe("VSM wave ops on the GPU", function () {
    this.timeout(240000);

    let context: IVirtualShadowMapGpuTestContext | null = null;

    before(async function () {
        this.timeout(120000);
        context = await createVirtualShadowMapGpuTestContext();
        if (context === null) this.skip();
    });

    after(() => {
        disposeVirtualShadowMapGpuTestContext(context);
        context = null;
    });

    const WAVE_THREADS = 1024;

    /** One submission of waveInterlockedAddScalar; returns the observed values. */
    async function submitWaveInterlockedAdd(options: {
        useSubgroups: boolean;
        expectedBase: number;
        /** Uniform value across the wave (UE's scalar case). */
        uniformValue?: number;
        /** Per-lane mask values; takes precedence over `uniformValue`. */
        laneValues?: Uint32Array;
    }): Promise<{ offsets: Uint32Array; added: Uint32Array; counter: number }> {
        const counterAttribute = storageAttribute(1, Uint32Array);
        const offsetAttribute = storageAttribute(WAVE_THREADS, Uint32Array);
        const addedAttribute = storageAttribute(WAVE_THREADS, Uint32Array);
        counterAttribute.array[0] = options.expectedBase;

        const counter = storageOf(counterAttribute, "uint", 1).toAtomic();
        const offsets = storageOf(offsetAttribute, "uint", WAVE_THREADS);
        const addedValues = storageOf(addedAttribute, "uint", WAVE_THREADS);

        let valueNode: TslNode;
        if (options.laneValues !== undefined) {
            const laneAttribute = storageAttribute(WAVE_THREADS, Uint32Array);
            laneAttribute.array.set(options.laneValues);
            const laneNode = storageOf(laneAttribute, "uint", WAVE_THREADS).toReadOnly();
            valueNode = laneNode.element(globalId.x);
        } else {
            valueNode = uniform(options.uniformValue ?? 1, "uint");
        }

        const kernel = Fn(() => {
            const result = waveInterlockedAddScalar(counter.element(uint(0)), valueNode, {
                useSubgroups: options.useSubgroups
            });
            offsets.element(globalId.x).assign(result.original);
            addedValues.element(globalId.x).assign(result.added);
        })().computeKernel([WAVE_THREADS, 1, 1]);

        await runKernel(
            context!,
            { kernel, dispatch: [1, 1, 1] },
            `waveInterlockedAddScalar subgroups=${options.useSubgroups}`
        );

        const read = async (attribute: StorageBufferAttribute, elements: number) =>
            new Uint32Array(await context!.read(attribute, elements * 4));
        return {
            offsets: await read(offsetAttribute, WAVE_THREADS),
            added: await read(addedAttribute, WAVE_THREADS),
            counter: (await read(counterAttribute, 1))[0]
        };
    }

    async function checkWaveInterlockedAdd(
        useSubgroups: boolean,
        valueFor: (lane: number) => number,
        expectedBase: number
    ): Promise<void> {
        // Uniform scalar across the whole wave: every lane takes one offset.
        const uniformRun = await submitWaveInterlockedAdd({
            useSubgroups,
            expectedBase,
            uniformValue: 1
        });
        assert.isTrue(
            isPermutationOfRange(uniformRun.offsets, expectedBase, WAVE_THREADS),
            "uniform value: offsets must be a permutation of [base, base + 1024)"
        );
        assert.equal(uniformRun.counter, expectedBase + WAVE_THREADS);
        // UE's macro returns the wave total: per-subgroup for the subgroup path (the hardware
        // wave is the granularity), per-lane value for the fallback. Derive the subgroup size from
        // the observed value instead of assuming 32.
        const waveTotal = uniformRun.added[0];
        for (let lane = 0; lane < WAVE_THREADS; ++lane) {
            assert.equal(uniformRun.added[lane], waveTotal, `added at lane ${lane}`);
        }
        const subgroupSize = useSubgroups ? waveTotal : 1;
        if (useSubgroups) {
            assert.equal(WAVE_THREADS % subgroupSize, 0, "subgroup size must divide the group");
        }

        // Per-lane masks: only participating lanes consume an offset.
        const laneValues = new Uint32Array(WAVE_THREADS);
        let participants = 0;
        for (let lane = 0; lane < WAVE_THREADS; ++lane) {
            laneValues[lane] = valueFor(lane);
            if (laneValues[lane] !== 0) participants += 1;
        }
        const maskedRun = await submitWaveInterlockedAdd({
            useSubgroups,
            expectedBase,
            laneValues
        });
        const observed: number[] = [];
        for (let lane = 0; lane < WAVE_THREADS; ++lane) {
            if (laneValues[lane] !== 0) observed.push(maskedRun.offsets[lane]);
        }
        assert.isTrue(
            isPermutationOfRange(Uint32Array.from(observed), expectedBase, participants),
            "masked lanes must receive exactly the offsets of the participating lanes"
        );
        assert.equal(maskedRun.counter, expectedBase + participants);
        for (let lane = 0; lane < WAVE_THREADS; ++lane) {
            let expectedAdded = laneValues[lane];
            if (useSubgroups) {
                // Participants of the same hardware wave (derived above) are added together.
                const waveStart = Math.floor(lane / subgroupSize) * subgroupSize;
                expectedAdded = 0;
                for (let other = waveStart; other < waveStart + subgroupSize; ++other) {
                    if (laneValues[other] !== 0) expectedAdded += 1;
                }
            }
            assert.equal(maskedRun.added[lane], expectedAdded, `masked added at lane ${lane}`);
        }
        assert.deepEqual(context!.errors.errors, []);
    }

    it("subgroup path: uniform and masked lanes", async () => {
        assert.isNotNull(context);
        await checkWaveInterlockedAdd(true, lane => (lane % 3 === 0 ? 0 : 1), 1000);
    });

    it("per-lane fallback: uniform and masked lanes", async () => {
        assert.isNotNull(context);
        await checkWaveInterlockedAdd(false, lane => (lane % 3 === 0 ? 0 : 1), 5000);
    });

    /** CPU exclusive scan (u32 arithmetic, like ThreadGroupPrefixSum's uint overload). */
    function exclusiveScan(values: Uint32Array): Uint32Array {
        const result = new Uint32Array(values.length);
        let total = 0;
        for (let i = 0; i < values.length; ++i) {
            result[i] = total;
            total = (total + values[i]) >>> 0;
        }
        return result;
    }

    async function runPrefixSum(
        values: Uint32Array,
        numThreadsPerGroup: 1024 | 256,
        rounds: number
    ): Promise<void> {
        assert.equal(values.length, numThreadsPerGroup * rounds);
        const inputAttribute = storageAttribute(values.length, Uint32Array);
        inputAttribute.array.set(values);
        const outputAttribute = storageAttribute(values.length, Uint32Array);
        const totalAttribute = storageAttribute(1, Uint32Array);
        const input = storageOf(inputAttribute, "uint", values.length).toReadOnly();
        const output = storageOf(outputAttribute, "uint", values.length);
        const totalOut = storageOf(totalAttribute, "uint", 1);

        const kernel = Fn(() => {
            const groupIndex = localId.x.toVar();
            const result = threadGroupPrefixSum(
                groupIndex,
                elementIndex => input.element(elementIndex),
                (elementIndex, offset) => {
                    output.element(elementIndex).assign(offset);
                },
                { numThreadsPerGroup, rounds }
            );
            If(groupIndex.equal(uint(0)), () => {
                totalOut.element(uint(0)).assign(result.groupSum);
            });
        })().computeKernel([numThreadsPerGroup, 1, 1]);

        await runKernel(
            context!,
            { kernel, dispatch: [1, 1, 1] },
            `threadGroupPrefixSum ${numThreadsPerGroup}x${rounds}`
        );

        const actual = new Uint32Array(await context!.read(outputAttribute, values.length * 4));
        const total = new Uint32Array(await context!.read(totalAttribute, 4));
        assert.deepEqual(Array.from(actual), Array.from(exclusiveScan(values)));
        let expectedTotal = 0;
        for (const value of values) expectedTotal = (expectedTotal + value) >>> 0;
        assert.equal(total[0], expectedTotal);
        assert.deepEqual(context!.errors.errors, []);
    }

    it("prefix sum: 1024-thread block, all lanes active", async () => {
        assert.isNotNull(context);
        const values = new Uint32Array(1024);
        for (let i = 0; i < values.length; ++i) values[i] = i % 3 === 0 ? 1 : 0;
        await runPrefixSum(values, 1024, 1);
    });

    it("prefix sum: 1024-thread block, all lanes masked off", async () => {
        assert.isNotNull(context);
        await runPrefixSum(new Uint32Array(1024), 1024, 1);
    });

    it("prefix sum: 1024-thread block with values above one", async () => {
        assert.isNotNull(context);
        const values = new Uint32Array(1024);
        for (let i = 0; i < values.length; ++i) values[i] = i % 4;
        await runPrefixSum(values, 1024, 1);
    });

    it("prefix sum: 256 x 4 fallback over the same 1024-element chunk", async () => {
        assert.isNotNull(context);
        const values = new Uint32Array(1024);
        for (let i = 0; i < values.length; ++i) values[i] = i % 5 === 0 ? 0 : 1;
        await runPrefixSum(values, 256, 4);
    });

    it("prefix sum: 256 x 4 fallback with all lanes masked off", async () => {
        assert.isNotNull(context);
        await runPrefixSum(new Uint32Array(1024), 256, 4);
    });

    it("prefix sum: two workgroups keep separate workgroup-array workspaces", async () => {
        assert.isNotNull(context);
        // 2 workgroups x 256 threads, one round each: the workgroupArray must not be shared, so
        // each group scans its own chunk and reports its own total.
        const threads = 256;
        const workgroups = 2;
        const values = new Uint32Array(threads * workgroups);
        for (let i = 0; i < values.length; ++i) values[i] = (i * 3 + 1) % 7 === 0 ? 0 : 1;
        const inputAttribute = storageAttribute(values.length, Uint32Array);
        inputAttribute.array.set(values);
        const outputAttribute = storageAttribute(values.length, Uint32Array);
        const totalsAttribute = storageAttribute(workgroups, Uint32Array);
        const input = storageOf(inputAttribute, "uint", values.length).toReadOnly();
        const output = storageOf(outputAttribute, "uint", values.length);
        const totals = storageOf(totalsAttribute, "uint", workgroups);
        const kernel = Fn(() => {
            const groupIndex = localId.x.toVar();
            const chunkBase: TslNode = workgroupId.mul(uint(threads)).toVar();
            const result = threadGroupPrefixSum(
                groupIndex,
                elementIndex => input.element(chunkBase.add(elementIndex)),
                (elementIndex, offset) => {
                    output.element(chunkBase.add(elementIndex)).assign(offset);
                },
                { numThreadsPerGroup: threads, rounds: 1 }
            );
            If(groupIndex.equal(uint(0)), () => {
                totals.element(workgroupId).assign(result.groupSum);
            });
        })().computeKernel([threads, 1, 1]);
        await runKernel(
            context!,
            { kernel, dispatch: [workgroups, 1, 1] },
            "threadGroupPrefixSum multi-workgroup"
        );
        const actual = new Uint32Array(await context!.read(outputAttribute, values.length * 4));
        const totalsOut = new Uint32Array(await context!.read(totalsAttribute, workgroups * 4));
        for (let group = 0; group < workgroups; ++group) {
            const chunk = values.slice(group * threads, (group + 1) * threads);
            const expected = exclusiveScan(chunk);
            let expectedTotal = 0;
            for (const value of chunk) expectedTotal = (expectedTotal + value) >>> 0;
            assert.deepEqual(
                Array.from(actual.slice(group * threads, (group + 1) * threads)),
                Array.from(expected),
                `workgroup ${group} prefix`
            );
            assert.equal(totalsOut[group], expectedTotal, `workgroup ${group} total`);
        }
        assert.deepEqual(context!.errors.errors, []);
    });

    it("waveInterlockedAddScalar: int element type keeps signed offsets", async () => {
        assert.isNotNull(context);
        // The production page lists are `int` (RWStructuredBuffer<int>), so the helper has to work
        // with signed counters too. Every lane adds -1; the returned originals must be 1024
        // distinct negative values and the counter must end at -1024.
        const threads = 1024;
        const counterAttribute = storageAttribute(1, Int32Array);
        const offsetAttribute = storageAttribute(threads, Int32Array);
        const counter = storageOf(counterAttribute, "int", 1).toAtomic();
        const offsets = storageOf(offsetAttribute, "int", threads);
        const kernel = Fn(() => {
            const result = waveInterlockedAddScalar(counter.element(uint(0)), int(-1), {
                useSubgroups: true,
                elementType: "int"
            });
            offsets.element(globalId.x).assign(result.original);
        })().computeKernel([threads, 1, 1]);
        await runKernel(context!, { kernel, dispatch: [1, 1, 1] }, "waveInterlockedAddScalar int");
        const words = new Int32Array(await context!.read(offsetAttribute, threads * 4));
        const counterValue = new Int32Array(await context!.read(counterAttribute, 4))[0];
        const sorted = Array.from(words).sort((a, b) => a - b);
        // The counter starts at 0 and every lane adds -1, so the observed "original values" are
        // 0, -1, ..., -1023 (a lane's primary value is the counter *before* its own addition).
        for (let i = 0; i < threads; ++i) {
            assert.equal(sorted[i], -threads + 1 + i, `sorted offset ${i}`);
        }
        assert.equal(counterValue, -threads);
        assert.deepEqual(context!.errors.errors, []);
    });
});
