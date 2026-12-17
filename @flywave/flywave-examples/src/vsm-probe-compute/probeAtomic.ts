/* Copyright (C) 2026 flywave.gl contributors */

// @ts-nocheck — TSL node types in @types/three are stricter than the runtime API.

/**
 * Task A: characterise the "chained atomic return value" anomaly.
 *
 * Every variant gets its own kernel and its own buffers. Each kernel records
 * the per-lane `old` value into a plain storage buffer, then feeds that value
 * to a second atomic in a specific way. The page compares the accumulator and
 * the recorded values against CPU expectations.
 *
 * A raw-WGSL control (no TSL) is included so the finding can be attributed to
 * the driver/compiler rather than three's code generation.
 */

import { StorageBufferAttribute } from "three/webgpu";
import {
    Fn,
    atomicAdd,
    atomicMax,
    atomicOr,
    countOneBits,
    globalId,
    localId,
    select,
    storage,
    subgroupBallot,
    subgroupExclusiveAdd,
    storageBarrier,
    uint,
    uniform,
    workgroupBarrier
} from "three/tsl";

import {
    type GpuErrorTracker,
    type ProbeResult,
    type ShaderCapture,
    findSnippet,
    settleDevice
} from "./probeShared";

const THREADS = 256;
const EXPECTED_OLD_SUM = (THREADS * (THREADS - 1)) / 2;

const readU32 = async (renderer: any, attribute: any, count: number): Promise<Uint32Array> =>
    new Uint32Array(await renderer.getArrayBufferAsync(attribute, null, 0, count * 4));

const permutationCheck = (words: Uint32Array, count: number): { bad: number; sum: number } => {
    const seen = new Uint8Array(count);
    let bad = 0;
    let sum = 0;
    for (let i = 0; i < count; i++) {
        const value = words[i];
        sum = (sum + value) >>> 0;
        if (value < count) {
            if (seen[value] === 1) bad++;
            seen[value] = 1;
        } else {
            bad++;
        }
    }
    for (let i = 0; i < count; i++) if (seen[i] !== 1) bad++;
    return { bad, sum };
};

const makeAtomics = (size: number) => {
    const attribute = new StorageBufferAttribute(size, 1, Uint32Array);
    return { attribute, node: storage(attribute, "uint", size).toAtomic() };
};

interface VariantOutcome {
    accumulator: number;
    records: Uint32Array;
    recordsBad: number;
    recordsSum: number;
}

/**
 * Runs one isolated sum variant: `old = atomicAdd(A,1)` then
 * `atomicAdd(B, <value(old)>)`, one workgroup of 256 threads.
 */
const runSumVariant = async (
    renderer: any,
    label: string,
    valueOf: (old: any) => any,
    expected: number,
    sameBuffer = true,
    barrier = false
): Promise<{ result: ProbeResult; outcome: VariantOutcome }> => {
    const aHolder = makeAtomics(16);
    const bHolder = sameBuffer ? aHolder : makeAtomics(16);
    const aNode = aHolder.node;
    const bNode = bHolder.node;
    const bAttribute = bHolder.attribute;
    const recordAttribute = new StorageBufferAttribute(THREADS, 1, Uint32Array);
    const record = storage(recordAttribute, "uint", THREADS);
    const aIndex = uint(0);
    const bIndex = uint(1);

    const kernel = Fn(() => {
        const old = atomicAdd(aNode.element(aIndex), uint(1)).toVar();
        record.element(localId.x).assign(old);
        if (barrier) {
            workgroupBarrier();
            storageBarrier();
            atomicAdd(bNode.element(bIndex), record.element(localId.x));
        } else {
            atomicAdd(bNode.element(bIndex), valueOf(old));
        }
    })().computeKernel([THREADS, 1, 1]);
    renderer.compute(kernel, [1, 1, 1]);
    const bWords = await readU32(renderer, bAttribute, sameBuffer ? 16 : 16);
    const records = await readU32(renderer, recordAttribute, THREADS);
    const check = permutationCheck(records, THREADS);
    const accumulator = bWords[1];
    return {
        outcome: { accumulator, records, recordsBad: check.bad, recordsSum: check.sum },
        result: {
            name: `A ${label}`,
            pass: accumulator === expected && check.bad === 0,
            detail:
                `acc=${accumulator} expected=${expected}, recordsSum=${check.sum}` +
                `, oldPermutationBad=${check.bad}, sameBuffer=${sameBuffer}, barrier=${barrier}`
        }
    };
};

/** Two-kernel variant: write the atomic return to scratch, sum in kernel 2. */
const runScratchAcrossKernels = async (renderer: any): Promise<ProbeResult> => {
    const aNode = makeAtomics(16).node;
    const recordAttribute = new StorageBufferAttribute(THREADS, 1, Uint32Array);
    const record = storage(recordAttribute, "uint", THREADS);
    const bAttribute = new StorageBufferAttribute(16, 1, Uint32Array);
    const bNode = storage(bAttribute, "uint", 16).toAtomic();
    const kernel1 = Fn(() => {
        const old = atomicAdd(aNode.element(uint(0)), uint(1)).toVar();
        record.element(localId.x).assign(old);
    })().computeKernel([THREADS, 1, 1]);
    const kernel2 = Fn(() => {
        atomicAdd(bNode.element(uint(0)), record.element(localId.x));
    })().computeKernel([THREADS, 1, 1]);
    renderer.compute(kernel1, [1, 1, 1]);
    renderer.compute(kernel2, [1, 1, 1]);
    const bWords = await readU32(renderer, bAttribute, 16);
    const records = await readU32(renderer, recordAttribute, THREADS);
    const check = permutationCheck(records, THREADS);
    return {
        name: "A g1 scratch buffer + next kernel",
        pass: bWords[0] === EXPECTED_OLD_SUM && check.bad === 0,
        detail:
            `acc=${bWords[0]} expected=${EXPECTED_OLD_SUM}, recordsSum=${check.sum}` +
            `, oldPermutationBad=${check.bad}`
    };
};

/** Uniformisation confirmation: one counter per subgroup. */
const runSubgroupCounters = async (renderer: any): Promise<ProbeResult> => {
    const aNode = makeAtomics(16).node;
    const bAttribute = new StorageBufferAttribute(16, 1, Uint32Array);
    const bNode = storage(bAttribute, "uint", 16).toAtomic();
    const recordAttribute = new StorageBufferAttribute(THREADS * 4, 1, Uint32Array);
    const record = storage(recordAttribute, "uint", THREADS * 4);
    const kernel = Fn(() => {
        const ballot = subgroupBallot(uint(1).equal(uint(1)));
        const size = countOneBits(ballot.x)
            .add(countOneBits(ballot.y))
            .add(countOneBits(ballot.z))
            .add(countOneBits(ballot.w))
            .toVar();
        const lane = subgroupExclusiveAdd(uint(1)).toVar();
        const subgroupId = localId.x.div(size);
        const old = atomicAdd(aNode.element(uint(0)), uint(1)).toVar();
        const base = localId.x.mul(uint(4));
        record.element(base).assign(old);
        record.element(base.add(uint(1))).assign(lane);
        record.element(base.add(uint(2))).assign(subgroupId);
        record.element(base.add(uint(3))).assign(size);
        atomicAdd(bNode.element(subgroupId), old);
    })().computeKernel([THREADS, 1, 1]);
    renderer.compute(kernel, [1, 1, 1]);
    const bWords = await readU32(renderer, bAttribute, 16);
    const records = await readU32(renderer, recordAttribute, THREADS * 4);
    const oldValues = new Uint32Array(THREADS);
    let size = 0;
    for (let i = 0; i < THREADS; i++) {
        oldValues[i] = records[i * 4];
        size = records[i * 4 + 3];
    }
    const check = permutationCheck(oldValues, THREADS);
    const groups = size > 0 ? THREADS / size : 0;
    const perGroup = [] as number[];
    const expectedUniform = [] as number[];
    const expectedExact = [] as number[];
    for (let g = 0; g < groups; g++) {
        perGroup.push(bWords[g]);
        // Hypothesis: every lane adds the first lane's old value.
        expectedUniform.push(size * records[g * size * 4]);
        // Control: every lane adds its own old value.
        let exact = 0;
        for (let lane = 0; lane < size; lane++) exact += records[(g * size + lane) * 4];
        expectedExact.push(exact >>> 0);
    }
    const uniformMatches = perGroup.every((value, g) => value === expectedUniform[g]);
    const exactMatches = perGroup.every((value, g) => value === expectedExact[g]);
    void globalId;
    return {
        name: "A 1 per-subgroup counters (uniformisation test)",
        pass: uniformMatches && check.bad === 0,
        detail:
            `subgroupSize=${size}, groups=${groups}` +
            `, perGroup=[${perGroup.join(",")}]` +
            `, uniformExpectation=[${expectedUniform.join(",")}]` +
            `, exactExpectation=[${expectedExact.join(",")}]` +
            `, uniformMatches=${uniformMatches}, exactMatches=${exactMatches}` +
            `, oldPermutationBad=${check.bad}, recordsSum=${check.sum}`
    };
};

/** atomicMax / atomicOr with an atomic-return operand. */
const runMinMaxOr = async (renderer: any, op: "max" | "or"): Promise<ProbeResult> => {
    const aNode = makeAtomics(16).node;
    const bAttribute = new StorageBufferAttribute(16, 1, Uint32Array);
    const bNode = storage(bAttribute, "uint", 16).toAtomic();
    const recordAttribute = new StorageBufferAttribute(THREADS, 1, Uint32Array);
    const record = storage(recordAttribute, "uint", THREADS);
    const kernel = Fn(() => {
        const old = atomicAdd(aNode.element(uint(0)), uint(1)).toVar();
        record.element(localId.x).assign(old);
        if (op === "max") {
            atomicMax(bNode.element(uint(0)), old);
        } else {
            atomicOr(bNode.element(uint(0)), old);
        }
    })().computeKernel([THREADS, 1, 1]);
    renderer.compute(kernel, [1, 1, 1]);
    const bWords = await readU32(renderer, bAttribute, 16);
    const records = await readU32(renderer, recordAttribute, THREADS);
    const check = permutationCheck(records, THREADS);
    const expected = op === "max" ? 255 : 0xff;
    const uniformizationValue = op === "max" ? 224 : 0xe0;
    return {
        name: `A h atomic${op === "max" ? "Max" : "Or"} with atomic-return operand`,
        pass: bWords[0] === expected && check.bad === 0,
        detail:
            `acc=${bWords[0]} expected=${expected}` +
            ` (subgroup-uniformised value would be ${uniformizationValue})` +
            `, recordsSum=${check.sum}, oldPermutationBad=${check.bad}`
    };
};

/** One counter vs N counters and different workgroup sizes. */
const runSweepCase = async (
    renderer: any,
    threads: number,
    counters: number
): Promise<ProbeResult> => {
    const aHolder = makeAtomics(16);
    const bHolder = makeAtomics(counters);
    const recordAttribute = new StorageBufferAttribute(threads, 1, Uint32Array);
    const record = storage(recordAttribute, "uint", threads);
    const indexOf = (i: any) => (counters === 1 ? uint(0) : i.div(uint(threads / counters)));
    const kernel = Fn(() => {
        const old = atomicAdd(aHolder.node.element(uint(0)), uint(1)).toVar();
        record.element(localId.x).assign(old);
        atomicAdd(bHolder.node.element(indexOf(localId.x)), old);
    })().computeKernel([threads, 1, 1]);
    renderer.compute(kernel, [1, 1, 1]);
    const bWords = await readU32(renderer, bHolder.attribute, counters);
    const records = await readU32(renderer, recordAttribute, threads);
    const check = permutationCheck(records, threads);
    let total = 0;
    for (const value of bWords) total = (total + value) >>> 0;
    const expected = (threads * (threads - 1)) / 2;
    return {
        name: `A sweep threads=${threads} counters=${counters}`,
        pass: total === expected && check.bad === 0,
        detail:
            `total=${total} expected=${expected}, perCounter=[${Array.from(bWords).join(",")}]` +
            `, recordsSum=${check.sum}, oldPermutationBad=${check.bad}`
    };
};

/** Same single counter, but the index is an expression that folds to 0. */
const runDynamicIndexCase = async (
    renderer: any,
    label: string,
    indexOf: (i: any) => any
): Promise<ProbeResult> => {
    const aHolder = makeAtomics(16);
    const bHolder = makeAtomics(16);
    const recordAttribute = new StorageBufferAttribute(THREADS, 1, Uint32Array);
    const record = storage(recordAttribute, "uint", THREADS);
    const kernel = Fn(() => {
        const old = atomicAdd(aHolder.node.element(uint(0)), uint(1)).toVar();
        record.element(localId.x).assign(old);
        atomicAdd(bHolder.node.element(indexOf(localId.x)), old);
    })().computeKernel([THREADS, 1, 1]);
    renderer.compute(kernel, [1, 1, 1]);
    const bWords = await readU32(renderer, bHolder.attribute, 16);
    const records = await readU32(renderer, recordAttribute, THREADS);
    const check = permutationCheck(records, THREADS);
    return {
        name: `A ${label}`,
        pass: bWords[0] === EXPECTED_OLD_SUM && check.bad === 0,
        detail:
            `acc=${bWords[0]} expected=${EXPECTED_OLD_SUM}, recordsSum=${check.sum}` +
            `, oldPermutationBad=${check.bad}`
    };
};

export async function runAtomicChainProbe(
    renderer: any,
    tracker: GpuErrorTracker,
    capture?: ShaderCapture
): Promise<ProbeResult[]> {
    const results: ProbeResult[] = [];
    const mark = tracker.mark();
    const captureMark = capture?.mark() ?? 0;

    results.push(await runSubgroupCounters(renderer));
    results.push(
        (await runSumVariant(renderer, "a baseline atomicAdd(B,old)", old => old, EXPECTED_OLD_SUM))
            .result
    );
    results.push(
        (
            await runSumVariant(
                renderer,
                "b atomicAdd(B,old+1)",
                old => old.add(uint(1)),
                EXPECTED_OLD_SUM + THREADS
            )
        ).result
    );
    results.push(
        (
            await runSumVariant(
                renderer,
                "c atomicAdd(B,old+0)",
                old => old.add(uint(0)),
                EXPECTED_OLD_SUM
            )
        ).result
    );
    results.push(
        (
            await runSumVariant(
                renderer,
                "d atomicAdd(B,old*1)",
                old => old.mul(uint(1)),
                EXPECTED_OLD_SUM
            )
        ).result
    );
    results.push(
        (
            await runSumVariant(
                renderer,
                "e atomicAdd(B,select(true,old,0))",
                old => select(uint(1).equal(uint(1)), old, uint(0)),
                EXPECTED_OLD_SUM
            )
        ).result
    );
    results.push(
        (
            await runSumVariant(
                renderer,
                "f atomicAdd(B,oldVar)",
                old => {
                    const copy = uint(0).toVar();
                    copy.assign(old);
                    return copy;
                },
                EXPECTED_OLD_SUM
            )
        ).result
    );
    results.push(await runScratchAcrossKernels(renderer));
    results.push(
        (
            await runSumVariant(
                renderer,
                "g2 scratch + barrier in same kernel",
                old => old,
                EXPECTED_OLD_SUM,
                true,
                true
            )
        ).result
    );
    results.push(await runMinMaxOr(renderer, "max"));
    results.push(await runMinMaxOr(renderer, "or"));
    results.push(
        (
            await runSumVariant(
                renderer,
                "i only one atomic-return reuse",
                old => old,
                EXPECTED_OLD_SUM
            )
        ).result
    );
    results.push(
        (
            await runSumVariant(
                renderer,
                "j A and B in different buffers",
                old => old,
                EXPECTED_OLD_SUM,
                false
            )
        ).result
    );

    results.push(await runSweepCase(renderer, 32, 1));
    results.push(await runSweepCase(renderer, 64, 1));
    results.push(await runSweepCase(renderer, 128, 1));
    results.push(await runSweepCase(renderer, 256, 1));
    results.push(await runSweepCase(renderer, 256, 2));
    results.push(await runSweepCase(renderer, 256, 4));
    results.push(await runSweepCase(renderer, 256, 8));
    results.push(
        await runDynamicIndexCase(renderer, "k index = localId & 0", i => i.bitAnd(uint(0)))
    );
    results.push(await runDynamicIndexCase(renderer, "l index = localId * 0", i => i.mul(uint(0))));
    results.push(
        await runDynamicIndexCase(renderer, "m index = uniform(0)", () => uniform(0, "uint"))
    );

    if (capture) {
        const snippet = findSnippet(capture.since(captureMark), [
            "atomicAdd( &nodeUniform0.value[ 1u ]",
            "nodeVar0"
        ]);
        results.push({
            name: "A TSL-generated WGSL evidence",
            pass: true,
            detail: snippet.snippet
        });
    }
    await settleDevice(renderer);
    const errors = tracker.since(mark);
    if (errors.length > 0) {
        results.push({
            name: "A GPU validation errors",
            pass: false,
            detail: errors.join(" | ")
        });
    }
    return results;
}

// -------------------------------------------------------------------------
// Raw WGSL control (no TSL).
// -------------------------------------------------------------------------

interface RawCase {
    name: string;
    body: (withSubgroups: boolean) => string;
    expected: (cells: Uint32Array, outWords: Uint32Array) => boolean;
    expectedText: string;
}

const RAW_CASES: RawCase[] = [
    {
        name: "raw baseline atomicAdd(B,old)",
        body: () => "atomicAdd( &cells.v[1], old );",
        expected: cells => cells[1] === EXPECTED_OLD_SUM,
        expectedText: `cells[1]=${EXPECTED_OLD_SUM}`
    },
    {
        name: "raw atomicAdd(B,old+1)",
        body: () => "atomicAdd( &cells.v[1], old + 1u );",
        expected: cells => cells[1] === EXPECTED_OLD_SUM + THREADS,
        expectedText: `cells[1]=${EXPECTED_OLD_SUM + THREADS}`
    },
    {
        name: "raw per-subgroup counters",
        body: () => "atomicAdd( &cells.v[1u + gid.x / 32u], old );",
        expected: (cells, outWords) => {
            for (let g = 0; g < 8; g++) {
                let sum = 0;
                for (let lane = 0; lane < 32; lane++) sum += outWords[g * 32 + lane];
                if (cells[1 + g] !== sum >>> 0) return false;
            }
            return true;
        },
        expectedText: "cells[1+g]=sum(outWords[32g..32g+31])"
    },
    {
        name: "raw atomicMax(B,old)",
        body: () => "atomicMax( &cells.v[1], old );",
        expected: cells => cells[1] === 255,
        expectedText: "cells[1]=255"
    },
    {
        name: "raw atomicOr(B,old)",
        body: () => "atomicOr( &cells.v[1], old );",
        expected: cells => cells[1] === 0xff,
        expectedText: "cells[1]=255"
    }
];

const runRawCase = async (
    renderer: any,
    tracker: GpuErrorTracker,
    testCase: RawCase,
    withSubgroups: boolean
): Promise<ProbeResult> => {
    const device = (renderer as any).backend.device;
    const usage = (globalThis as any).GPUBufferUsage;
    const mapMode = (globalThis as any).GPUMapMode;
    const label = `${testCase.name}${withSubgroups ? " [enable subgroups]" : " [no subgroups]"}`;
    try {
        const cells = device.createBuffer({
            size: 16 * 4,
            usage: usage.STORAGE | usage.COPY_SRC | usage.COPY_DST
        });
        const out = device.createBuffer({
            size: THREADS * 4,
            usage: usage.STORAGE | usage.COPY_SRC
        });
        const readCells = device.createBuffer({
            size: 16 * 4,
            usage: usage.COPY_DST | usage.MAP_READ
        });
        const readOut = device.createBuffer({
            size: THREADS * 4,
            usage: usage.COPY_DST | usage.MAP_READ
        });
        const extraBuiltin = withSubgroups ? ", @builtin(subgroup_size) sg : u32" : "";
        const code = `${withSubgroups ? "enable subgroups;\n" : ""}
struct Cells { v : array< atomic<u32> > };
@group(0) @binding(0) var<storage, read_write> cells : Cells;
@group(0) @binding(1) var<storage, read_write> out : array<u32>;
@compute @workgroup_size(${THREADS})
fn main( @builtin(global_invocation_id) gid : vec3<u32>${extraBuiltin} ) {
    let old = atomicAdd( &cells.v[0], 1u );
    out[gid.x] = old;
    ${testCase.body(withSubgroups)}
}`;
        device.pushErrorScope("validation");
        const module = device.createShaderModule({ code });
        const pipeline = device.createComputePipeline({
            layout: "auto",
            compute: { module, entryPoint: "main" }
        });
        const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: cells } },
                { binding: 1, resource: { buffer: out } }
            ]
        });
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(1);
        pass.end();
        encoder.copyBufferToBuffer(cells, 0, readCells, 0, 16 * 4);
        encoder.copyBufferToBuffer(out, 0, readOut, 0, THREADS * 4);
        device.queue.submit([encoder.finish()]);
        await readCells.mapAsync(mapMode.READ);
        const cellsWords = new Uint32Array(readCells.getMappedRange().slice(0));
        readCells.unmap();
        await readOut.mapAsync(mapMode.READ);
        const outWords = new Uint32Array(readOut.getMappedRange().slice(0));
        readOut.unmap();
        const error = await device.popErrorScope();
        const check = permutationCheck(outWords, THREADS);
        cells.destroy();
        out.destroy();
        readCells.destroy();
        readOut.destroy();
        if (error) {
            return {
                name: `A ${label}`,
                pass: false,
                detail: `validation: ${error.message}`
            };
        }
        return {
            name: `A ${label}`,
            pass: testCase.expected(cellsWords, outWords) && check.bad === 0,
            detail:
                `cells=[${Array.from(cellsWords.slice(0, 9)).join(",")}]` +
                ` expected ${testCase.expectedText}` +
                `, outSum=${check.sum}, oldPermutationBad=${check.bad}` +
                `; WGSL: ${testCase.body(withSubgroups).trim()}`
        };
    } catch (error) {
        tracker.push(`raw ${label}: ${(error as Error)?.message ?? String(error)}`);
        return {
            name: `A ${label}`,
            pass: false,
            detail: `threw: ${(error as Error)?.message ?? String(error)}`
        };
    }
};

export async function runRawAtomicControls(
    renderer: any,
    tracker: GpuErrorTracker
): Promise<ProbeResult[]> {
    const results: ProbeResult[] = [];
    const device = (renderer as any).backend.device;
    const hasSubgroups = device?.features?.has?.("subgroups") === true;
    results.push({
        name: "A raw environment",
        pass: true,
        detail:
            `device.features has subgroups=${hasSubgroups}` +
            `, userAgent=${(navigator as any).userAgent}`
    });
    for (const testCase of RAW_CASES) {
        results.push(await runRawCase(renderer, tracker, testCase, false));
        if (hasSubgroups) {
            results.push(await runRawCase(renderer, tracker, testCase, true));
        }
    }
    await settleDevice(renderer);
    return results;
}
