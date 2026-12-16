/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Wave / thread-group aggregation helpers used by the Virtual Shadow Map page management kernels.
 *
 * Ported from Unreal Engine 5.8.4:
 *   - Engine/Shaders/Private/WaveOpUtil.ush:53-64    WaveInterlockedAddScalar_
 *   - Engine/Shaders/Private/WaveOpUtil.ush:127-147  the !COMPILER_SUPPORTS_WAVE_VOTE fallback
 *                                                    (plain InterlockedAdd per lane)
 *   - Engine/Shaders/Private/ThreadGroupPrefixSum.ush:26-68 the double-buffered groupshared
 *                                                    exclusive prefix sum used by PackAvailablePages
 *   - Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapPhysicalPageManagement.usf:685-722
 *                                                    (PackAvailablePages: the uniform loop over
 *                                                    MaxPhysicalPages calling ThreadGroupPrefixSum)
 *
 * Design decisions (details in the phase report):
 *   1. UE's wave macros are called from inside branches (PushPhysicalPageList is only called for
 *      cached/requested pages). Tint requires subgroup collective operations to sit in
 *      subgroup-uniform control flow, so the wave operation itself is hoisted to the unconditional
 *      path and lanes that must not participate pass a mask value of 0. Equivalence: for a
 *      uniform Value v, `WaveActiveCountBits(true) * v == WaveActiveSum(v)` and
 *      `WavePrefixCountBits(true) * v == WavePrefixSum(v)`, and lanes with v == 0 neither add to
 *      the counter nor advance the prefix.
 *   2. ThreadGroupPrefixSum's `groupshared` workspace maps to TSL's `workgroupArray`, which emits
 *      `var<workgroup> ... : array<u32, N>`: same address space as UE, per workgroup by
 *      construction, synchronised with `workgroupBarrier()` (GroupMemoryBarrierWithGroupSync). No
 *      storage-buffer scratch is involved.
 *   3. The atomic return value is never used as the operand of another atomic on this platform
 *      (Metal drops the low 5 bits of such an operand). The subgroup path only adds the atomic
 *      return to a prefix sum and broadcasts it, which is exact.
 */

import {
    subgroupAdd as subgroupAddTyped,
    subgroupBroadcastFirst as subgroupBroadcastFirstTyped,
    subgroupElect,
    subgroupExclusiveAdd as subgroupExclusiveAddTyped,
    workgroupBarrier
} from "three/tsl";

import {
    type TslNode,
    type WorkgroupArrayNode,
    atomicAdd,
    If,
    int,
    uint,
    vsmLoop,
    workgroupArray
} from "./VirtualShadowMapTslInterop";

const subgroupAdd = subgroupAddTyped as unknown as (value: TslNode) => TslNode;
const subgroupExclusiveAdd = subgroupExclusiveAddTyped as unknown as (value: TslNode) => TslNode;
const subgroupBroadcastFirst = subgroupBroadcastFirstTyped as unknown as (
    value: TslNode
) => TslNode;

/** Element type of the counter the wave operation targets. */
export type VirtualShadowMapWaveOpElementType = "uint" | "int";

/** Options of {@link waveInterlockedAddScalar}. */
export interface IWaveInterlockedAddScalarOptions {
    /**
     * `true` = UE's COMPILER_SUPPORTS_WAVE_VOTE branch (WaveOpUtil.ush:42-64);
     * `false` = the per-lane InterlockedAdd fallback (WaveOpUtil.ush:127-147).
     */
    useSubgroups?: boolean;
    /** Counter element type (page list counters are `int`). */
    elementType?: VirtualShadowMapWaveOpElementType;
}

/** Result of {@link waveInterlockedAddScalar}. */
export interface IWaveInterlockedAddScalarResult {
    /**
     * Value the calling lane has to use as the counter value *before* its own addition
     * (UE's `OriginalValue`). For the wave path this is `globalOld + WavePrefix(Value)`.
     */
    original: TslNode;
    /** Total added by the wave / lane (`WaveActiveSum(Value)` or `Value`). */
    added: TslNode;
}

/**
 * `WaveInterlockedAddScalar_(Dest, Value, OriginalValue)` (WaveOpUtil.ush:53-64).
 *
 * The subgroup path is:
 *   NumToAdd = WaveActiveCountBits(true) * Value        -> subgroupAdd(maskedValue)
 *   OriginalValue = 0; if (WaveIsFirstLane()) InterlockedAdd(Dest, NumToAdd, OriginalValue)
 *   OriginalValue = WaveReadLaneFirst(OriginalValue) + WavePrefixCountBits(true) * Value
 *                                                     -> subgroupBroadcastFirst + subgroupExclusiveAdd
 *
 * `value` must be uniform across the (active) wave; lanes outside the operation pass 0 (the mask).
 */
export function waveInterlockedAddScalar(
    counter: TslNode,
    value: TslNode,
    options: IWaveInterlockedAddScalarOptions = {}
): IWaveInterlockedAddScalarResult {
    const useSubgroups = options.useSubgroups !== false;
    const cast: (node: TslNode) => TslNode =
        options.elementType === "int"
            ? (node: TslNode) => int(node)
            : (node: TslNode) => uint(node);

    if (!useSubgroups) {
        // WaveOpUtil.ush:127-147: no wave intrinsics, every lane performs its own atomic.
        const original = cast(atomicAdd(counter, cast(value))).toVar();
        return { original, added: cast(value) };
    }

    // Hoisted, unconditional wave operation (design decision 1).
    const maskedValue = cast(value).toVar();
    const added = cast(subgroupAdd(maskedValue)).toVar();
    const prefix = cast(subgroupExclusiveAdd(maskedValue)).toVar();

    const globalOriginal = cast(0).toVar();
    If(subgroupElect(), () => {
        globalOriginal.assign(cast(atomicAdd(counter, added)));
    });
    const broadcastGlobal = cast(subgroupBroadcastFirst(globalOriginal)).toVar();

    return { original: broadcastGlobal.add(prefix).toVar(), added };
}

/** Options of {@link threadGroupPrefixSumBlock}. */
export interface IThreadGroupPrefixSumBlockOptions {
    /** Threads in the block (`NUM_THREADS_PER_GROUP`, ThreadGroupPrefixSum.ush:20-23). */
    numThreadsPerGroup: number;
}

/** Result of {@link threadGroupPrefixSumBlock}. */
export interface IThreadGroupPrefixSumBlockResult {
    /** Exclusive prefix sum for `groupIndex` (ThreadGroupPrefixSum.ush:60-67). */
    prefix: TslNode;
    /** Sum of the whole block, identical for every thread (ThreadGroupPrefixSum.ush:57). */
    groupSum: TslNode;
}

/**
 * `ThreadGroupPrefixSum(Value, GroupThreadIndex [, GroupSumOut])` (ThreadGroupPrefixSum.ush:30-68)
 * for one block of `numThreadsPerGroup` threads.
 *
 * UE's `groupshared uint ThreadGroupPrefixSumWorkspace[2][NUM_THREADS_PER_GROUP]` becomes a TSL
 * `workgroupArray("uint", 2 * numThreadsPerGroup)` (`var<workgroup>`, per workgroup by definition).
 * The double-buffer scan, the exclusive result and the `GroupMemoryBarrierWithGroupSync()` calls
 * are kept verbatim. All threads must call this outside any branch; workspace reads are
 * materialized with `.toVar()` so the generated code cannot re-read across a barrier.
 *
 * Size: 2 * 1024 * 4 = 8 KiB for the 1024-thread block, inside maxComputeWorkgroupStorageSize.
 *
 * NOTE: a variable indexed by a `groupIndex` that is only known at runtime is legal for a
 * `var<workgroup>` array (WGSL restricts *array sizes* and some builtins to const-expressions, not
 * element indices); verified on this device with the probe kernels and the tests of this module.
 *
 * WORKGROUP MEMORY BUDGET: every call site allocates its own 2 * N array (`workgroupArray` emits
 * one `var<workgroup>` per node; it does not reuse a shared scratch). The 1024-thread block is
 * 8 KiB; a kernel that calls this helper twice, or that also declares other workgroup arrays,
 * can exceed the device's 16 KiB maxComputeWorkgroupStorageSize. Keep one call site per kernel.
 *
 * SIGNEDNESS: `ThreadGroupPrefixSum` in UE has an `int` overload and the caller passes `int`
 * values. This port scans `uint`. For the only current caller (PackAvailablePages, whose values
 * are 0/1 and whose group sum is at most NUM_THREADS_PER_GROUP) the two overloads have identical
 * bit patterns, including the wrap at 2^32; this equivalence does not extend to negative inputs
 * or sums above 2^31.
 */
export function threadGroupPrefixSumBlock(
    value: TslNode,
    groupIndex: TslNode,
    options: IThreadGroupPrefixSumBlockOptions
): IThreadGroupPrefixSumBlockResult {
    const numThreads = options.numThreadsPerGroup;
    // ThreadGroupPrefixSumWorkspace[2][NUM_THREADS_PER_GROUP] (ThreadGroupPrefixSum.ush:26).
    const workspace = workgroupArray("uint", 2 * numThreads) as WorkgroupArrayNode;

    const at = (slice: TslNode, index: TslNode) =>
        workspace.element(slice.mul(uint(numThreads)).add(index));

    const curr = uint(0).toVar();
    // ThreadGroupPrefixSumWorkspace[Curr][GroupThreadIndex] = CastToUint(Value);
    at(curr, groupIndex).assign(uint(value));
    workgroupBarrier();

    // for (uint i = 1U; i <= (NUM_THREADS_PER_GROUP / 2U); i *= 2U)
    vsmLoop(
        {
            start: uint(1),
            end: uint(numThreads / 2),
            condition: "<=",
            type: "uint",
            update: "*= 2",
            name: "scanStep"
        },
        ({ scanStep }) => {
            const next = uint(1).sub(curr).toVar();
            If(groupIndex.lessThan(scanStep), () => {
                // ThreadGroupPrefixSumWorkspace[Next][idx] = ThreadGroupPrefixSumWorkspace[Curr][idx]
                at(next, groupIndex).assign(at(curr, groupIndex).toVar());
            }).Else(() => {
                // ... = Curr[idx] + Curr[idx - i]; `idx - i` is only evaluated in this branch, so
                // the uint underflow (and the out-of-range read it would cause) never happens.
                at(next, groupIndex).assign(
                    at(curr, groupIndex)
                        .toVar()
                        .add(at(curr, groupIndex.sub(scanStep)).toVar())
                );
            });
            curr.assign(next);
            workgroupBarrier();
        }
    );

    // GroupSum = ThreadGroupPrefixSumWorkspace[Curr][NUM_THREADS_PER_GROUP - 1];
    const groupSum = at(curr, uint(numThreads - 1)).toVar();
    // return GroupThreadIndex == 0 ? 0 : ThreadGroupPrefixSumWorkspace[Curr][GroupThreadIndex - 1];
    const prefix = uint(0).toVar();
    If(groupIndex.equal(uint(0)), () => {
        prefix.assign(uint(0));
    }).Else(() => {
        prefix.assign(at(curr, groupIndex.sub(uint(1))).toVar());
    });

    return { prefix, groupSum };
}

/** Options of {@link threadGroupPrefixSum}. */
export interface IThreadGroupPrefixSumOptions extends IThreadGroupPrefixSumBlockOptions {
    /**
     * Sequential rounds over the chunk. 1 for the 1024-thread block, 4 for the 256-thread
     * fallback (256 * 4 = the same 1024-element chunk).
     */
    rounds: number;
}

/**
 * Chunk-level scan equal to `PackAvailablePages`' use of `ThreadGroupPrefixSum`
 * (VirtualShadowMapPhysicalPageManagement.usf:699-717): each round scans one block, the block sum
 * is carried forward in `TotalCount`, and a group barrier separates the rounds.
 *
 * `valueAt(elementIndex)` returns the value of one element; `onOffset(elementIndex, offset, value)`
 * receives the exclusive prefix over the whole chunk (UE's `TotalCount + Offset`).
 */
export function threadGroupPrefixSum(
    groupIndex: TslNode,
    valueAt: (elementIndex: TslNode) => TslNode,
    onOffset: (elementIndex: TslNode, offset: TslNode, value: TslNode) => void,
    options: IThreadGroupPrefixSumOptions
): { groupSum: TslNode } {
    const runningTotal = uint(0).toVar();

    vsmLoop(
        { start: uint(0), end: uint(options.rounds), type: "uint", name: "round" },
        ({ round }) => {
            const elementIndex = round
                .mul(uint(options.numThreadsPerGroup))
                .add(groupIndex)
                .toVar();
            const value = uint(valueAt(elementIndex)).toVar();
            const block = threadGroupPrefixSumBlock(value, groupIndex, options);
            onOffset(elementIndex, runningTotal.add(block.prefix), value);
            runningTotal.addAssign(block.groupSum);
            // GroupMemoryBarrierWithGroupSync() at the end of the uniform loop (.usf:716): the next
            // round overwrites slice 0, so every read of the finished scan must complete first.
            workgroupBarrier();
        }
    );

    return { groupSum: runningTotal };
}

/**
 * TODO(vsm-deferred): WaveOpUtil.ush:66-124 also defines WaveInterlockedAdd, *InGroups,
 * WaveInterlockedMin/Max/Or. None of the 15 page management kernels uses them; add them when a
 * kernel needs them (the group-count variants are the likely first user for HZB dispatch args).
 */
