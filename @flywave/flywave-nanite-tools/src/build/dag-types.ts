/* Copyright (C) 2025 flywave.gl contributors */

/** 组（DAG 节点）：消费一批簇、生成父簇；LOD 数据组内共享（UE FClusterGroup）。 */
export interface DagGroup {
    /** 组 LOD 球 [cx, cy, cz, r]：子簇 LODBounds 的包围球 */
    lodBounds: Float64Array;
    /** max(子簇 lodError, 简化误差)（ClusterDAG.cpp:1587） */
    parentLodError: number;
    mipLevel: number;
    /** 被本组消费的子簇（全局簇 id） */
    children: number[];
    /** 本组生成的父簇（全局簇 id） */
    parents: number[];
    /** UE FClusterGroup::bRoot：根组，Children 即割集起点。 */
    bRoot: boolean;
}
