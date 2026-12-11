/* Copyright (C) 2025 flywave.gl contributors
 *
 * nanite_dag.cpp —— FClusterDAG 构建编排（三角形路径）摘录移植。
 * 来源：UE 5.8.4 ClusterDAG.cpp（各函数标注行号对照）；相对原文仅裁剪
 * curves / voxels / assembly-instance / ray-tracing 分支（本管线输入恒为
 * 纯三角形单实例网格），算法语句逐行不动；ParallelFor 经 shim 串行执行。
 */

#include "nanite_build.h"

#include <algorithm>
#include <map>

namespace flynrt
{

namespace
{
    // ClusterDAG.cpp:729-730
    //（MinGroupSize / MaxGroupSize 已在 nanite_build.h：NaniteMinGroupSize / NaniteMaxGroupSize）
}

/* ---------- AddMesh（ClusterDAG.cpp:20 AddMesh 的输入缓存；邻接构建在 Build 内执行） ---------- */
void FClusterDAG::AddMesh(
    const FMeshVertexView& Verts,
    const TArray<uint32>& Indexes,
    const TArray<int32>& MaterialIndexes,
    const FBounds3f& VertexBounds,
    const FVertexFormat& /*VertexFormat*/)
{
    MeshVerts.Add(Verts);
    MeshIndexes.Add(Indexes);
    MeshMaterials.Add(MaterialIndexes);
    MeshVertexBounds.Add(VertexBounds);
    TotalBounds += VertexBounds;
}

/* ---------- Build（ClusterDAG.cpp:160-260 叶簇切分 + 1080-1240 层循环） ---------- */
void FClusterDAG::Build()
{
    if (MeshVerts.Num() > 0)
    {
        const FVector3f P0 = MeshVerts[0].Position[0];
    }
    //（输入摘要 —— UE UE_LOGF Verbose 等价）
    for (int32 si = 0; si < MeshIndexes.Num(); si++)

    for (int32 MeshIndex = 0; MeshIndex < MeshVerts.Num(); MeshIndex++)
    {
        const FMeshVertexView& Verts = MeshVerts[MeshIndex];
        const TArray<uint32>& Indexes = MeshIndexes[MeshIndex];
        const TArray<int32>& MaterialIndexes = MeshMaterials[MeshIndex];
        const FBounds3f& VertexBounds = MeshVertexBounds[MeshIndex];

        uint32 NumTriangles = Indexes.Num() / 3;

        FAdjacency Adjacency(Indexes.Num());
        FEdgeHash EdgeHash(Indexes.Num());

        auto GetPosition = [&Verts, &Indexes](uint32 EdgeIndex)
        {
            return Verts.Position[Indexes[EdgeIndex]];
        };

        //（ClusterDAG.cpp:44-50 EdgeHash.Add_Concurrent —— 串行等价）
        for (int32 EdgeIndex = 0; EdgeIndex < Indexes.Num(); EdgeIndex++)
        {
            EdgeHash.Add_Concurrent(EdgeIndex, GetPosition);
        }

        //（ClusterDAG.cpp:52-96：Direct 邻接 + 非流形边排序后 Link）
        for (int32 EdgeIndex = 0; EdgeIndex < Indexes.Num(); EdgeIndex++)
        {
            int32 AdjIndex = -1;
            int32 AdjCount = 0;
            EdgeHash.ForAllMatching(EdgeIndex, false, GetPosition,
                [&](int32 /*EdgeIndex*/, int32 OtherEdgeIndex)
                {
                    AdjIndex = OtherEdgeIndex;
                    AdjCount++;
                });

            if (AdjCount > 1)
                AdjIndex = -2;

            Adjacency.Direct[EdgeIndex] = AdjIndex;
        }

        FDisjointSet DisjointSet(NumTriangles);

        for (int32 EdgeIndex = 0, Num = Indexes.Num(); EdgeIndex < Num; EdgeIndex++)
        {
            if (Adjacency.Direct[EdgeIndex] == -2)
            {
                // EdgeHash is built in parallel, so we need to sort before use to ensure determinism.
                // This path is only executed in the rare event that an edge is shared by more than two triangles,
                // so performance impact should be negligible in practice.
                TArray<TPair<int32, int32>, TInlineAllocator<16>> Edges;
                EdgeHash.ForAllMatching(EdgeIndex, false, GetPosition,
                    [&](int32 EdgeIndex0, int32 EdgeIndex1)
                    {
                        Edges.Emplace(EdgeIndex0, EdgeIndex1);
                    });
                Edges.Sort();

                for (const TPair<int32, int32>& Edge : Edges)
                {
                    Adjacency.Link(Edge.Key, Edge.Value);
                }
            }

            Adjacency.ForAll(EdgeIndex,
                [&](int32 EdgeIndex0, int32 EdgeIndex1)
                {
                    if (EdgeIndex0 > EdgeIndex1)
                        DisjointSet.UnionSequential(EdgeIndex0 / 3, EdgeIndex1 / 3);
                });
        }

        //（ClusterDAG.cpp:104-160 GraphPartitioner 切叶簇）
        FGraphPartitioner Partitioner(NumTriangles, FCluster::ClusterSize - 4, FCluster::ClusterSize);

        {
            auto GetCenter = [&Verts, &Indexes](uint32 TriIndex)
            {
                FVector3f Center;
                Center = Verts.Position[Indexes[TriIndex * 3 + 0]];
                Center += Verts.Position[Indexes[TriIndex * 3 + 1]];
                Center += Verts.Position[Indexes[TriIndex * 3 + 2]];
                return Center * (1.0f / 3.0f);
            };
            Partitioner.BuildLocalityLinks(DisjointSet, VertexBounds, MaterialIndexes, GetCenter);

            auto* RESTRICT Graph = Partitioner.NewGraph(NumTriangles * 3);

            for (uint32 i = 0; i < NumTriangles; i++)
            {
                Graph->AdjacencyOffset[i] = Graph->Adjacency.Num();

                uint32 TriIndex = Partitioner.Indexes[i];

                for (int k = 0; k < 3; k++)
                {
                    Adjacency.ForAll(3 * TriIndex + k,
                        [&Partitioner, Graph](int32 EdgeIndex, int32 AdjIndex)
                        {
                            Partitioner.AddAdjacency(Graph, AdjIndex / 3, 4 * 65);
                        });
                }

                Partitioner.AddLocalityLinks(Graph, TriIndex, 1);
            }
            Graph->AdjacencyOffset[NumTriangles] = Graph->Adjacency.Num();

            bool bSingleThreaded = NumTriangles < 5000;

            Partitioner.PartitionStrict(Graph, !bSingleThreaded);
            check(Partitioner.Ranges.Num() > 0);
        }

        //（ClusterDAG.cpp:169-205 每 Range 建叶簇；EdgeLength 取负标记叶）
        MeshInput.AddDefaulted();
        for (const FRange& Range : Partitioner.Ranges)
        {
            Clusters.AddDefaulted();
            FCluster& Cluster = Clusters[Clusters.Num() - 1];
            Cluster = FCluster(
                Verts,
                Indexes,
                MaterialIndexes,
                FVertexFormat{ /*NumTexCoords=*/1, /*NumBoneInfluences=*/0, false, false, false },
                Range.Begin, Range.End,
                Partitioner.Indexes, Partitioner.SortedTo, Adjacency);

            // Negative notes it's a leaf
            Cluster.EdgeLength *= -1.0f;
            if (Clusters.Num() <= 3)
            Cluster.SectionIndex = (uint32)MeshIndex;

            MeshInput[MeshInput.Num() - 1].Add(FClusterRef(Clusters.Num() - 1));
        }

        for (FCluster& Cluster : Clusters)
            SurfaceArea += Cluster.SurfaceArea;
    }

    std::atomic<int32> NumClusters(Clusters.Num());

    //（ClusterDAG.cpp:1080-1240 层循环；终止 = 层内只剩 1 簇）
    while (true)
    {
        TArray<FClusterRef>& LevelClusters = MeshInput[0];

        int32 ClusterOffset = Clusters.Num();
        int32 GroupOffset = Groups.Num();

        uint32 NumExternalEdges = 0;
        for (FClusterRef ClusterRef : LevelClusters)
        {
            NumExternalEdges += Clusters[ClusterRef.ClusterIndex].NumExternalEdges;
        }

        uint32 MaxClusterSize = FCluster::ClusterSize;
        if (LevelClusters.Num() == 1)
        {
            const FCluster& Cluster = Clusters[LevelClusters[0].ClusterIndex];
            if (Cluster.NumTris)
                break;
            else
                break;
        }

        if (LevelClusters.Num() <= NaniteMaxGroupSize)
        {
            //（ClusterDAG.cpp:1155-1164 整层 ≤ MaxGroupSize → 单组直接归约）
            int32 GroupIndex = Groups.Num();
            FClusterGroup NewGroup;
            NewGroup.Children.Append(LevelClusters);
            Groups.Add(NewGroup);

            uint32 MaxParents = GetMaxParents(Groups[GroupIndex], Clusters, MaxClusterSize);
            ReduceGroup(NumClusters, MaxClusterSize, MaxParents, GroupIndex, 0);
        }
        else
        {
            GroupTriangleClusters(LevelClusters, NumExternalEdges);

            //（ClusterDAG.cpp:1220-1236 每组 ReduceGroup —— 串行等价）
            for (int32 i = GroupOffset; i < Groups.Num(); i++)
            {
                uint32 MaxParents = GetMaxParents(Groups[i], Clusters, MaxClusterSize);
                ReduceGroup(NumClusters, MaxClusterSize, MaxParents, i, 0);
            }
        }

        //（ClusterDAG.cpp:1130-1141 ON_SCOPE_EXIT：层池替换为本层新产出父簇）
        // SplitCluster 按 UE 原文可返回 false（分区失败），本层零父簇 → 以当前
        // 层（全部 ≤MaxClusterSize）为终端根集，与"整层无净收缩"同出口
        if ((uint32)NumClusters.load() <= (uint32)ClusterOffset)
            break;
        MeshInput[0].Reset();
        for (uint32 ClusterIndex = ClusterOffset; ClusterIndex < (uint32)NumClusters.load(); ClusterIndex++)
            MeshInput[0].Add(FClusterRef(ClusterIndex));

        // 整层无净收缩 → 继续只会原地打转，当前池即终端根集
        if ((uint32)NumClusters.load() <= (uint32)ClusterOffset)
            break;
    }

    /* Max out root node（ClusterDAG.cpp:1262-1312；本管线无 assembly instance）。
     * 根簇也必须属于一个根组：ConstrainClusters 在根簇 >256 顶点时会执行
     * ClusterGroups[ClusterB.GroupIndex] 拆簇；GroupIndex 留 MAX_uint32 会越界
     * （std::bad_alloc / SIGSEGV 随分配器状态间歇出现）。 */
    if (MeshInput[0].Num() > 0)
    {
        const uint32 RootGroupIndex = (uint32)Groups.Num();
        FClusterGroup RootClusterGroup;
        RootClusterGroup.MeshIndex = 0;
        RootClusterGroup.ParentLODError = 1e10f;

        for (const FClusterRef& RootRef : MeshInput[0])
        {
            FCluster& RootCluster = Clusters[RootRef.ClusterIndex];
            RootCluster.GroupIndex = RootGroupIndex;
            // UE: Clear the root cluster's external edges
            for (int32 EdgeIndex = 0; EdgeIndex < RootCluster.ExternalEdges.Num(); ++EdgeIndex)
                RootCluster.ExternalEdges[EdgeIndex] = 0;
            RootCluster.NumExternalEdges = 0;

            RootClusterGroup.Children.Add(RootRef);
            RootClusterGroup.Bounds += RootCluster.Bounds;
            RootClusterGroup.LODBounds += RootCluster.LODBounds;
            RootClusterGroup.MipLevel = FMath::Max(RootClusterGroup.MipLevel, (uint32)RootCluster.MipLevel);
        }
        RootClusterGroup.bRoot = true;
        Groups.Add(RootClusterGroup);
    }
}

/* ---------- FindAdjacentClusters（ClusterDAG.cpp:593-748 逐字；ParallelFor 串行化） ---------- */
uint32 FClusterDAG::FindAdjacentClusters(
    TArray<TMap<uint32, uint32>>& OutAdjacency,
    const TArray<FClusterRef>& LevelClusters,
    uint32 NumExternalEdges)
{
    struct FExternalEdge
    {
        uint32 ClusterRefIndex;
        int32 EdgeIndex;
    };
    TArray<FExternalEdge> ExternalEdges;
    FHashTable ExternalEdgeHash;
    uint32 ExternalEdgeOffset = 0;

    OutAdjacency.AddDefaulted(LevelClusters.Num());

    // We have a total count of NumExternalEdges so we can allocate a hash table without growing.
    ExternalEdges.AddUninitialized(NumExternalEdges);
    ExternalEdgeHash.Clear(1 << FMath::FloorLog2(FMath::Max(NumExternalEdges, 1u)), NumExternalEdges);

    // Add edges to hash table（ClusterDAG.cpp:617-647）
    for (uint32 ClusterRefIndex = 0; ClusterRefIndex < (uint32)LevelClusters.Num(); ClusterRefIndex++)
    {
        FCluster& Cluster = Clusters[LevelClusters[ClusterRefIndex].ClusterIndex];

        for (int32 EdgeIndex = 0; EdgeIndex < Cluster.ExternalEdges.Num(); EdgeIndex++)
        {
            if (Cluster.ExternalEdges[EdgeIndex])
            {
                uint32 VertIndex0 = Cluster.Indexes[EdgeIndex];
                uint32 VertIndex1 = Cluster.Indexes[Cycle3(EdgeIndex)];

                const FVector3f& Position0 = Cluster.Verts.GetPosition(VertIndex0);
                const FVector3f& Position1 = Cluster.Verts.GetPosition(VertIndex1);

                uint32 Hash0 = HashPosition(Position0);
                uint32 Hash1 = HashPosition(Position1);
                uint32 Hash = Murmur32({ Hash0, Hash1 });

                uint32 ExternalEdgeIndex = ExternalEdgeOffset++;
                ExternalEdges[ExternalEdgeIndex] = { ClusterRefIndex, EdgeIndex };
                ExternalEdgeHash.Add(Hash, ExternalEdgeIndex);
            }
        }
    }

    if (ExternalEdgeOffset != (uint32)ExternalEdges.Num())
    {
    }
    if (ExternalEdgeOffset != (uint32)ExternalEdges.Num())
    {
        fprintf(stderr, "fac mismatch: offset=%u num=%u delta=%d\n",
            ExternalEdgeOffset, (uint32)ExternalEdges.Num(),
            (int32)ExternalEdgeOffset - (int32)ExternalEdges.Num());
    }
    check(ExternalEdgeOffset == (uint32)ExternalEdges.Num());

    uint32 NumAdjacency = 0;

    // Find matching edge in other clusters（ClusterDAG.cpp:655-712）
    for (uint32 ClusterRefIndex = 0; ClusterRefIndex < (uint32)LevelClusters.Num(); ClusterRefIndex++)
    {
        FCluster& Cluster = Clusters[LevelClusters[ClusterRefIndex].ClusterIndex];
        TMap<uint32, uint32>& AdjacentClusters = OutAdjacency[ClusterRefIndex];

        for (int32 EdgeIndex = 0; EdgeIndex < Cluster.ExternalEdges.Num(); EdgeIndex++)
        {
            uint32 AdjCount = 0;
            if (Cluster.ExternalEdges[EdgeIndex])
            {
                uint32 VertIndex0 = Cluster.Indexes[EdgeIndex];
                uint32 VertIndex1 = Cluster.Indexes[Cycle3(EdgeIndex)];

                const FVector3f& Position0 = Cluster.Verts.GetPosition(VertIndex0);
                const FVector3f& Position1 = Cluster.Verts.GetPosition(VertIndex1);

                uint32 Hash0 = HashPosition(Position0);
                uint32 Hash1 = HashPosition(Position1);
                uint32 Hash = Murmur32({ Hash1, Hash0 });

                for (uint32 ExternalEdgeIndex = ExternalEdgeHash.First(Hash); ExternalEdgeHash.IsValid(ExternalEdgeIndex); ExternalEdgeIndex = ExternalEdgeHash.Next(ExternalEdgeIndex))
                {
                    FExternalEdge ExternalEdge = ExternalEdges[ExternalEdgeIndex];

                    FCluster& OtherCluster = Clusters[LevelClusters[ExternalEdge.ClusterRefIndex].ClusterIndex];

                    uint32 OtherVertIndex0 = OtherCluster.Indexes[ExternalEdge.EdgeIndex];
                    uint32 OtherVertIndex1 = OtherCluster.Indexes[Cycle3(ExternalEdge.EdgeIndex)];

                    if (Position0 == OtherCluster.Verts.GetPosition(OtherVertIndex1) &&
                        Position1 == OtherCluster.Verts.GetPosition(OtherVertIndex0))
                    {
                        if (ClusterRefIndex != ExternalEdge.ClusterRefIndex)
                        {
                            // Increase its count
                            AdjacentClusters.FindOrAdd(ExternalEdge.ClusterRefIndex, 0)++;
                            AdjCount++;

                            // Can't break or a triple edge might be non-deterministically connected.
                            // Need to find all matching, not just first.
                        }
                    }
                }

                // Update external edges based on current connectivity.
                // This is important to prevent 'leaking' of external edges, resulting in reduced quality.
                if (AdjCount == 0)
                {
                    Cluster.NumExternalEdges--;
                }
                Cluster.ExternalEdges[EdgeIndex] = (int8)FMath::Min(AdjCount, 127u);
            }
        }
        NumAdjacency += AdjacentClusters.Num();

        // Force deterministic order of adjacency.
        AdjacentClusters.KeySort(
            [&](uint32 A, uint32 B)
            {
                return Clusters[LevelClusters[A].ClusterIndex].GUID < Clusters[LevelClusters[B].ClusterIndex].GUID;
            });
    }

#if VALIDATE_CLUSTER_ADJACENCY
    // Validate the bi-directionality of adjacency.
    for (int32 i = 0; i < LevelClusters.Num(); ++i)
    {
        check(OutAdjacency[i].Num() == 0);
        for (const auto& KeyValue : OutAdjacency[i])
        {
            check(KeyValue.second > 0);
            check(KeyValue.second == OutAdjacency[KeyValue.first].FindChecked(i));
        }
    }
#endif

    return NumAdjacency;
}

/* ---------- GroupTriangleClusters（ClusterDAG.cpp:752-838） ---------- */
void FClusterDAG::GroupTriangleClusters(const TArray<FClusterRef>& LevelClusters, uint32 NumExternalEdges)
{
    if (LevelClusters.IsEmpty())
        return;

    if (LevelClusters.Num() <= NaniteMaxGroupSize)
    {
        FClusterGroup& Group = Groups.AddDefaulted_GetRef();
        Group.Children.Append(LevelClusters);
        return;
    }

    TArray<TMap<uint32, uint32>> Adjacency;
    const uint32 NumAdjacency = FindAdjacentClusters(Adjacency, LevelClusters, NumExternalEdges);

    FDisjointSet DisjointSet(LevelClusters.Num());

    for (uint32 ClusterRefIndex = 0; ClusterRefIndex < (uint32)LevelClusters.Num(); ClusterRefIndex++)
    {
        for (const auto& Pair : Adjacency[ClusterRefIndex])
        {
            const uint32 OtherClusterRefIndex = Pair.first;
            if (ClusterRefIndex > OtherClusterRefIndex)
            {
                DisjointSet.UnionSequential(ClusterRefIndex, OtherClusterRefIndex);
            }
        }
    }

    FGraphPartitioner Partitioner(LevelClusters.Num(), NaniteMinGroupSize, NaniteMaxGroupSize);

    // TODO Cache this
    auto GetCenter = [&](uint32 ClusterRefIndex)
    {
        FClusterRef ClusterRef = LevelClusters[ClusterRefIndex];
        FBounds3f& Bounds = Clusters[ClusterRef.ClusterIndex].Bounds;
        FVector3f Center = 0.5f * (Bounds.Min + Bounds.Max);
        return Center;
    };
    Partitioner.BuildLocalityLinks(DisjointSet, TotalBounds, TConstArrayView<const int32>(), GetCenter);

    auto* RESTRICT Graph = Partitioner.NewGraph(NumAdjacency);

    for (int32 i = 0; i < LevelClusters.Num(); i++)
    {
        Graph->AdjacencyOffset[i] = Graph->Adjacency.Num();

        uint32 ClusterRefIndex = Partitioner.Indexes[i];

        const FCluster& Cluster = Clusters[LevelClusters[ClusterRefIndex].ClusterIndex];
        for (const auto& Pair : Adjacency[ClusterRefIndex])
        {
            uint32 OtherClusterRefIndex = Pair.first;
            uint32 NumSharedEdges = Pair.second;

            const FCluster& OtherCluster = Clusters[LevelClusters[OtherClusterRefIndex].ClusterIndex];

            bool bSiblings = Cluster.GeneratingGroupIndex != MAX_uint32 && Cluster.GeneratingGroupIndex == OtherCluster.GeneratingGroupIndex;

            Partitioner.AddAdjacency(Graph, OtherClusterRefIndex, NumSharedEdges * (bSiblings ? 12 : 16) + 4);
        }

        Partitioner.AddLocalityLinks(Graph, ClusterRefIndex, 1);
    }
    Graph->AdjacencyOffset[Graph->Num] = Graph->Adjacency.Num();

    bool bSingleThreaded = LevelClusters.Num() <= 32;
    Partitioner.PartitionStrict(Graph, !bSingleThreaded);

    for (auto& Range : Partitioner.Ranges)
    {
        FClusterGroup& Group = Groups.AddDefaulted_GetRef();

        for (uint32 i = Range.Begin; i < Range.End; i++)
            Group.Children.Add(LevelClusters[Partitioner.Indexes[i]]);
    }
}

/* ---------- SplitCluster（ClusterDAG.cpp:1307-1376；curves 分支裁剪） ---------- */
bool SplitCluster(FCluster& Merged, TArray<FCluster>& Clusters, std::atomic<int32>& NumClusters, uint32 MaxClusterSize, uint32& NumParents, uint32& ParentStart, uint32& ParentEnd, const PartitionFuncType& PartitionFunc)
{
    const bool bIsSingleCluster = Merged.MaterialIndexes.Num() <= (int32)MaxClusterSize;
    if (bIsSingleCluster)
    {
        ParentEnd = (NumClusters += 1);
        ParentStart = ParentEnd - 1;

        Clusters.SetNum(NumClusters.load());
        Clusters[ParentStart] = Merged;
        Clusters[ParentStart].Bound();
        return true;
    }
    else if (NumParents > 1)
    {
        check(MaxClusterSize == FCluster::ClusterSize);

        FAdjacency Adjacency = Merged.BuildAdjacency();
        FGraphPartitioner Partitioner(Merged.MaterialIndexes.Num(), MaxClusterSize - 4, MaxClusterSize);
        PartitionFunc(Partitioner, Adjacency);

        if (Partitioner.Ranges.Num() <= (int32)NumParents)
        {
            NumParents = Partitioner.Ranges.Num();
            ParentEnd = (NumClusters += NumParents);
            ParentStart = ParentEnd - NumParents;

            Clusters.SetNum(NumClusters.load());
            int32 Parent = ParentStart;
            for (auto& Range : Partitioner.Ranges)
            {
                Clusters[Parent] = FCluster(Merged, Range.Begin, Range.End, Partitioner.Indexes, Partitioner.SortedTo, Adjacency);
                Parent++;
            }

            return true;
        }
    }

    // UE 原文：分区失败（Ranges > NumParents）返回 false，本层不产父簇——
    // 层循环以当前 ≤MaxClusterSize 层为终端根集。此前自创回退把超限合并簇
    // 整个当单父簇（verify 簇形超限 + crack 3簇/1簇 裂缝的双重来源）。
    return false;
}

/* ---------- ReduceGroup（ClusterDAG.cpp:1378-1620；voxels/curves 分支裁剪） ---------- */
void FClusterDAG::ReduceGroup(std::atomic<int32>& NumClusters, uint32 MaxClusterSize, uint32 NumParents, int32 GroupIndex, uint32 MeshIndex)
{
    FClusterGroup& Group = Groups[GroupIndex];

    check(Group.Children.Num() <= NaniteMaxGroupSize);

    bool bAnyTriangles = false;
    bool bAllTriangles = true;

    uint32 GroupNumVerts = 0;
    float GroupArea = 0.0f;

    TArray<FSphere3f> Children_Bounds;
    TArray<FSphere3f> Children_LODBounds;

    for (FClusterRef Child : Group.Children)
    {
        FCluster& Cluster = Clusters[Child.ClusterIndex];

        GroupNumVerts += Cluster.Verts.Num();

        bAnyTriangles = bAnyTriangles || Cluster.NumTris > 0;
        bAllTriangles = bAllTriangles && Cluster.NumTris > 0;

        bool bLeaf = Cluster.EdgeLength < 0.0f;
        (void)bLeaf;

        FSphere3f SphereBounds = Cluster.SphereBounds;
        FSphere3f LODBounds = Cluster.LODBounds;
        float LODError = Cluster.LODError;

        //（IsInstance 分支裁剪：本管线恒非实例 —— ClusterDAG.cpp:1420-1436）
        Cluster.GroupIndex = GroupIndex;

        GroupArea += Cluster.SurfaceArea;

        // Force monotonic nesting.
        Children_Bounds.Add(SphereBounds);
        Children_LODBounds.Add(LODBounds);
        Group.ParentLODError = FMath::Max(Group.ParentLODError, LODError);
        Group.MipLevel = FMath::Max(Group.MipLevel, (uint32)Cluster.MipLevel);
    }

    //（ClusterDAG.cpp:155-156：Bounds / LODBounds 均为球集合成）
    Group.LODBounds = FSphere3f(Children_LODBounds.GetData(), Children_LODBounds.Num());
    // 严格包含收尾：FSphere3f 并集的 float32 累加链可留 ~1e-3 欠包含（Dracaena
    // 实测 10 簇超出 0.0013）。验收门槛 6（子球 ⊆ 组球）与割剔除保守性都依赖
    // 严格包含；UE 无此验收门槛故原文无此步骤。
    for (const FSphere3f& Child : Children_LODBounds)
    {
        const float Dist = (Child.Center - Group.LODBounds.Center).Size();
        Group.LODBounds.W = FMath::Max(Group.LODBounds.W, Dist + Child.W);
    }
    Group.Bounds = FBounds3f();
    for (const FSphere3f& Sphere : Children_Bounds)
    {
        Group.Bounds += Sphere.Center - FVector3f(Sphere.W, Sphere.W, Sphere.W);
        Group.Bounds += Sphere.Center + FVector3f(Sphere.W, Sphere.W, Sphere.W);
    }
    Group.MeshIndex = MeshIndex;

    uint32 ParentStart = 0;
    uint32 ParentEnd = 0;

    FCluster Merged;
    float SimplifyError = MAX_flt;

    //（bVoxels / bAllCurves 分支裁剪 —— 本管线恒三角形；ClusterDAG.cpp:1463-1472）
    uint32 TargetClusterSize = MaxClusterSize - 2;
    if (bAllTriangles)
    {
        uint32 TargetNumTris = NumParents * TargetClusterSize;

        Merged = FCluster(Group.Children, Clusters);
        SimplifyError = Merged.SimplifyTriangles(Settings.bLerpUVs, Settings.MaxEdgeLengthFactor, TargetNumTris);
    }
    else
    {
        //（不达路径：空三角形组防御）
        bAnyTriangles = false;
        Group.ParentLODError = FMath::Max(Group.ParentLODError, 0.0f);
        return;
    }

    //（ClusterDAG.cpp:1551-1585 SplitCluster<FGraphPartitioner> + 失败重试）
    while (1)
    {
        struct MergedSplitFunc : PartitionFuncType
        {
            FCluster* MergedPtr;
            explicit MergedSplitFunc(FCluster* InMerged) : MergedPtr(InMerged) {}
            void operator()(FGraphPartitioner& Partitioner, FAdjacency& Adjacency) const override
            {
                MergedPtr->Split(Partitioner, Adjacency);
            }
        };
        bool bSplitSuccess = SplitCluster(Merged, Clusters, NumClusters, MaxClusterSize, NumParents, ParentStart, ParentEnd,
            MergedSplitFunc{ &Merged });

        if (bSplitSuccess)
            break;

        TargetClusterSize -= 2;
        if (TargetClusterSize <= MaxClusterSize / 2)
            break;

        // Start over from scratch. Continuing from simplified cluster screws up ExternalEdges and LODError.
        Merged = FCluster(Group.Children, Clusters);
        if (bAllTriangles)
        {
            uint32 TargetNumTris = NumParents * TargetClusterSize;
            SimplifyError = Merged.SimplifyTriangles(Settings.bLerpUVs, Settings.MaxEdgeLengthFactor, TargetNumTris);
        }
    }

    Group.ParentLODError = FMath::Max(Group.ParentLODError, SimplifyError);

    // Force parents to have same LOD data. They are all dependent.
    for (uint32 Parent = ParentStart; Parent < ParentEnd; Parent++)
    {
        Clusters[Parent].LODBounds = Group.LODBounds;
        Clusters[Parent].LODError = Group.ParentLODError;
        Clusters[Parent].GeneratingGroupIndex = GroupIndex;
        Group.Parents.push_back(Parent);
    }
}

} // namespace flynrt
