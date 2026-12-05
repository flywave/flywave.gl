/* Copyright (C) 2025 flywave.gl contributors */
/*
 * UE 5.8.4 NaniteBuilder Encode 阶段的簇约束（此前构建链缺失，2026-12-05 补齐）。
 *
 * 调用顺序 = Engine/Source/Developer/NaniteBuilder/Private/Encode/NaniteEncode.cpp:1440-1458：
 *   RemoveDegenerateTriangles(Clusters)   NaniteEncode.cpp:1083-1120
 *   BuildMaterialRanges(Clusters)         NaniteEncodeMaterial.cpp:180-190 → FCluster::BuildMaterialRanges
 *                                         （Cluster.cpp:2245-2340 三角形分支）
 *   ConstrainClusters(Groups, Clusters)   NaniteEncodeConstrain.cpp:22-303
 *   VerifyClusterConstraints(Clusters)    NaniteEncodeConstrain.cpp:305-345（UE 为 DO_CHECK；本工具恒开）
 *
 * ConstrainClusterFIFO 的原文注释（NaniteEncodeConstrain.cpp:23-24）：
 *   "Constrain cluster to only use vertex references that are within a fixed sized trailing window from
 *    the current highest encountered vertex index. Triangles are reordered based on a FIFO-style cache
 *    optimization to minimize the number of vertices that need to be duplicated."
 * 运行时光栅器的簇内顶点缓存（NaniteRasterizer.usf ClusterRasterize：VertexCache_PointSubpixelClip[Index & 63]、
 * WaveReadLaneAt(…, Index & 31)）依赖这条约束——没有它，窗口外的顶点会被读成别的顶点
 * （离线仿真：hornbeam 25% 的三角形读错）。
 *
 * 裁剪说明（与构建链其余部分同口径）：NANITE_USE_STRIP_INDICES 默认 0 → 只移植 ConstrainClusterFIFO；
 * ConstrainAndStripifyCluster、曲线/体素分支不在本工具管线内；ParallelFor 串行。
 */
#ifndef FLYNRT_NANITE_ENCODE_H
#define FLYNRT_NANITE_ENCODE_H

#include "nanite_build.h"

namespace flynrt
{

/* NaniteEncode.cpp:1427-1432 SanitizeVertexData（FVertexArray::Sanitize，Cluster.cpp:2403-2461） */
void SanitizeVertexData(TArray<FCluster>& Clusters);

/* NaniteEncode.cpp:1083-1120 */
void RemoveDegenerateTriangles(TArray<FCluster>& Clusters);

/* NaniteEncodeMaterial.cpp:180-190 */
void BuildMaterialRanges(TArray<FCluster>& Clusters);

/* NaniteEncodeConstrain.cpp:278-303 */
void ConstrainClusters(TArray<FClusterGroup>& ClusterGroups, TArray<FCluster>& Clusters);

/* NaniteEncodeConstrain.cpp:305-345：违反约束时 check 失败（本工具不用 NDEBUG） */
void VerifyClusterConstraints(const FCluster& Cluster);
void VerifyClusterConstraints(const TArray<FCluster>& Clusters);

} // namespace flynrt

#endif
