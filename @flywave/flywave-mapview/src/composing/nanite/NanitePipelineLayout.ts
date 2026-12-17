/* Copyright (C) 2026 flywave.gl contributors */

import { uniform } from "three/tsl";
import type { UniformNode } from "three/webgpu";

/**
 * Sizes that place the per-asset packed tables of a cut pipeline.
 */
export interface NanitePipelineTableLayoutInput {
    /** Cluster count of the asset. */
    clusterCount: number;
    /** Material group count of the asset. */
    groupCount: number;
    /** Material run count of the asset. */
    runCount: number;
    /** Total child-cluster entries over all groups. */
    groupChildTotal: number;
    /** Root cluster count of the asset. */
    rootCount: number;
    /** Element count of the packed source index array. */
    srcIndexCount: number;
}

/**
 * Element offsets of every per-asset field in the packed uint and float tables.
 *
 * The tables hold variable-size arrays back to back, so each offset is a function of the
 * asset (cluster count, group count, run count, ...). The CPU needs the numbers to fill the
 * arrays; kernels read the same numbers through {@link NanitePipelineTableUniforms}.
 */
export interface NanitePipelineTableLayout {
    /** Total element count of the uint table. */
    uintCount: number;
    /** Total element count of the float table. */
    floatCount: number;
    /** uint table: per-cluster consumer group. */
    uConsumer: number;
    /** uint table: per-cluster material run offset. */
    uRunOffset: number;
    /** uint table: per-cluster material run count. */
    uRunCount: number;
    /** uint table: material runs (three uints each). */
    uRuns: number;
    /** uint table: per-cluster page index. */
    uPageOf: number;
    /** uint table: per-group highest page. */
    uGroupMaxPage: number;
    /** uint table: per-group child-table offset (one extra terminator entry). */
    uGroupChildOff: number;
    /** uint table: concatenated child-cluster tables. */
    uGroupChildren: number;
    /** uint table: root clusters. */
    uRoots: number;
    /** uint table: packed source triangle index array. */
    uSrcIndexOff: number;
    /** uint table: per-cluster page-available bit. */
    uAvail: number;
    /** uint table: per-group resident cluster count. */
    uGroupResident: number;
    /** uint table: per-group child span. */
    uGroupSpan: number;
    /** uint table: per-cluster vertex arena base. */
    uArenaBase: number;
    /** uint table: per-cluster triangle range start. */
    uTriStart: number;
    /** uint table: per-cluster triangle count. */
    uTriCount: number;
    /** uint table: per-cluster vertex count. */
    uNumVerts: number;
    /**
     * float table: per-cluster cull box, center xyz + extent xyz (six floats each). UE
     * `Cluster.BoxBoundsCenter / BoxBoundsExtent`, rebuilt from the decoded vertices; the
     * container's `clusterSphere` (UE Ritter `SphereBounds`, not guaranteed to enclose) is only
     * the placeholder for clusters whose page is not available.
     */
    fBounds: number;
    /**
     * float table: per-cluster node cull box, center xyz + extent xyz (six floats each). The
     * union of the exact boxes of a cluster's whole subtree — a conservative superset of UE's
     * `HierarchyNodeSlice.BoxBoundsCenter / BoxBoundsExtent` (group-part bounds, `Bounds +=
     * Cluster.Bounds`, NaniteEncodePageAssignment.cpp; `HNode.Bounds = Part.Bounds`,
     * NaniteEncodeHierarchy.cpp). Tested when the traversal decides whether to descend.
     */
    fNode: number;
    /** float table: per-cluster LOD error. */
    fLodError: number;
    /** float table: per-group LOD bounds (four floats each). */
    fGroupLodBounds: number;
    /** float table: per-group LOD error. */
    fGroupLodError: number;
    /** float table: per-cluster edge length. */
    fEdgeLen: number;
}

/** Every uint table field a kernel indexes with. */
const UINT_TABLE_FIELDS = [
    "uConsumer",
    "uRunOffset",
    "uRunCount",
    "uRuns",
    "uPageOf",
    "uGroupMaxPage",
    "uGroupChildOff",
    "uGroupChildren",
    "uRoots",
    "uSrcIndexOff",
    "uAvail",
    "uGroupResident",
    "uGroupSpan",
    "uArenaBase",
    "uTriStart",
    "uTriCount",
    "uNumVerts"
] as const;

/** Every float table field a kernel indexes with. */
const FLOAT_TABLE_FIELDS = [
    "fBounds",
    "fNode",
    "fLodError",
    "fGroupLodBounds",
    "fGroupLodError",
    "fEdgeLen"
] as const;

function assertSize(name: keyof NanitePipelineTableLayoutInput, value: number): void {
    if (!Number.isInteger(value) || value < 0) {
        throw new RangeError(
            `Nanite pipeline table layout: ${name} must be a non-negative integer, got ${String(
                value
            )}`
        );
    }
}

/**
 * Places the per-asset packed tables of a cut pipeline.
 *
 * Order is part of the container contract between the CPU fill loops and the kernels:
 * the uint table stacks the per-cluster arrays, the group / root / source-index tables and
 * the streaming gates; the float table stacks the cluster bounds followed by the group bounds.
 */
export function computeNanitePipelineTableLayout(
    input: NanitePipelineTableLayoutInput
): NanitePipelineTableLayout {
    for (const key of Object.keys(input) as Array<keyof NanitePipelineTableLayoutInput>) {
        assertSize(key, input[key]);
    }
    const n = input.clusterCount;
    const groups = input.groupCount;

    const uConsumer = n;
    const uRunOffset = 2 * n;
    const uRunCount = 3 * n;
    const uRuns = 4 * n;
    const uPageOf = uRuns + input.runCount;
    const uGroupMaxPage = uPageOf + n;
    const uGroupChildOff = uGroupMaxPage + groups;
    const uGroupChildren = uGroupChildOff + groups + 1;
    const uRoots = uGroupChildren + input.groupChildTotal;
    const uSrcIndexOff = uRoots + input.rootCount;
    const uAvail = uSrcIndexOff + input.srcIndexCount;
    const uGroupResident = uAvail + n;
    const uGroupSpan = uGroupResident + groups;
    const uArenaBase = uGroupSpan + groups;
    const uTriStart = uArenaBase + n;
    const uTriCount = uTriStart + n;
    const uNumVerts = uTriCount + n;
    const uintCount = uNumVerts + n;

    const fBounds = 4 * n;
    const fNode = fBounds + 6 * n;
    const fLodError = fNode + 6 * n;
    const fGroupLodBounds = fLodError + n;
    const fGroupLodError = fGroupLodBounds + 4 * groups;
    const fEdgeLen = fGroupLodError + groups;
    const floatCount = fEdgeLen + n;

    return {
        uintCount,
        floatCount,
        uConsumer,
        uRunOffset,
        uRunCount,
        uRuns,
        uPageOf,
        uGroupMaxPage,
        uGroupChildOff,
        uGroupChildren,
        uRoots,
        uSrcIndexOff,
        uAvail,
        uGroupResident,
        uGroupSpan,
        uArenaBase,
        uTriStart,
        uTriCount,
        uNumVerts,
        fBounds,
        fNode,
        fLodError,
        fGroupLodBounds,
        fGroupLodError,
        fEdgeLen
    };
}

/** A uint uniform node (`uniform(value, "uint")`). */
export type NaniteUintUniform = UniformNode<"uint">;

/**
 * Uniform twins of the table offsets.
 *
 * three r187 caches shader programs by generated WGSL text (`Pipelines.js`:
 * `programs.compute.get(nodeBuilderState.computeShader)`), and Dawn compiles per text. An
 * offset baked as a literal therefore gives every asset its own shader set and a full GPU
 * compile on first use. Kernels must read the offsets from these uniforms instead, which is
 * also how UE keeps mesh data out of shaders: a mesh material shader map is keyed by material
 * and vertex factory type only (`MaterialShared.h`: `FVertexFactoryType* VFType`,
 * `VertexFactoryTypeDependencies`); Nanite binds cluster, page and vertex data per draw.
 */
export type NanitePipelineTableUniforms = {
    readonly [K in
        | (typeof UINT_TABLE_FIELDS)[number]
        | (typeof FLOAT_TABLE_FIELDS)[number]]: NaniteUintUniform;
};

/** Capacity scalars that depend on the asset and are read by kernels. */
export interface NanitePipelineCapacityInput {
    /** Cluster count of the asset. */
    clusterCount: number;
    /** Capacity of the per-row visible-cluster records (rows × clusters). */
    maxVisibleClusters: number;
    /** Entries of one candidate queue half (rows × clusters). */
    queueEntries: number;
    /** Index of the queue count pair inside the candidate buffer. */
    countsBase: number;
    /** Capacity of the raster indirection table. */
    maxClusterIndirections: number;
}

/** Everything a kernel needs to know about the asset layout. */
export interface NanitePipelineRuntimeUniforms extends NanitePipelineTableUniforms {
    readonly clusterCount: NaniteUintUniform;
    readonly maxVisibleClusters: NaniteUintUniform;
    readonly queueEntries: NaniteUintUniform;
    readonly countsBase: NaniteUintUniform;
    readonly maxClusterIndirections: NaniteUintUniform;
}

/**
 * Creates the uniform twins of a table layout and its capacity scalars. Call once per
 * pipeline, before any kernel is built: kernels capture these nodes when they are built.
 */
export function createNanitePipelineRuntimeUniforms(
    table: NanitePipelineTableLayout,
    capacity: NanitePipelineCapacityInput
): NanitePipelineRuntimeUniforms {
    return {
        uConsumer: uniform(table.uConsumer, "uint"),
        uRunOffset: uniform(table.uRunOffset, "uint"),
        uRunCount: uniform(table.uRunCount, "uint"),
        uRuns: uniform(table.uRuns, "uint"),
        uPageOf: uniform(table.uPageOf, "uint"),
        uGroupMaxPage: uniform(table.uGroupMaxPage, "uint"),
        uGroupChildOff: uniform(table.uGroupChildOff, "uint"),
        uGroupChildren: uniform(table.uGroupChildren, "uint"),
        uRoots: uniform(table.uRoots, "uint"),
        uSrcIndexOff: uniform(table.uSrcIndexOff, "uint"),
        uAvail: uniform(table.uAvail, "uint"),
        uGroupResident: uniform(table.uGroupResident, "uint"),
        uGroupSpan: uniform(table.uGroupSpan, "uint"),
        uArenaBase: uniform(table.uArenaBase, "uint"),
        uTriStart: uniform(table.uTriStart, "uint"),
        uTriCount: uniform(table.uTriCount, "uint"),
        uNumVerts: uniform(table.uNumVerts, "uint"),
        fBounds: uniform(table.fBounds, "uint"),
        fNode: uniform(table.fNode, "uint"),
        fLodError: uniform(table.fLodError, "uint"),
        fGroupLodBounds: uniform(table.fGroupLodBounds, "uint"),
        fGroupLodError: uniform(table.fGroupLodError, "uint"),
        fEdgeLen: uniform(table.fEdgeLen, "uint"),
        clusterCount: uniform(capacity.clusterCount, "uint"),
        maxVisibleClusters: uniform(capacity.maxVisibleClusters, "uint"),
        queueEntries: uniform(capacity.queueEntries, "uint"),
        countsBase: uniform(capacity.countsBase, "uint"),
        maxClusterIndirections: uniform(capacity.maxClusterIndirections, "uint")
    };
}
