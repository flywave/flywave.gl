/* Copyright (C) 2025 flywave.gl contributors */
// UE 5.8.4 NaniteBuilder Encode 阶段的簇约束（见 nanite_encode.h 头注释）。
// 每个函数旁注 UE 文件:行号；逐行照抄，仅做三类机械替换：
//   ParallelFor → 串行循环（shim 约定）；Swap / TArray::Sort(谓词) → std::swap / std::sort（谓词是全序，结果相同）；
//   UE_LOGF → fprintf(stderr)。

#include "nanite_build.h"
#include "nanite_encode.h"

#include <algorithm>
#include <cstdint>
#include <cstdio>

namespace flynrt
{

/* NaniteDefinitions.h:21-23, 31 */
#define NANITE_MAX_CLUSTER_TRIANGLES 128u
#define NANITE_MAX_CLUSTER_MATERIALS 64
/* NaniteDefinitions.h:20 */
#define NANITE_CONSTRAINED_CLUSTER_CACHE_SIZE 32

/* ---------- FCluster::BuildMaterialRanges（Cluster.cpp:2245-2340，三角形分支） ---------- */
void FCluster::BuildMaterialRanges()
{
    check(MaterialRanges.Num() == 0);
    check(NumTris * 3 == (uint32)Indexes.Num());

    TArray<int32> MaterialElements;
    TArray<int32> MaterialCounts;

    MaterialElements.AddUninitialized(MaterialIndexes.Num());
    MaterialCounts.AddZeroed(NANITE_MAX_CLUSTER_MATERIALS);

    // Tally up number per material index
    for (int32 i = 0; i < MaterialIndexes.Num(); i++)
    {
        MaterialElements[i] = i;
        check(MaterialIndexes[i] >= 0 && MaterialIndexes[i] < NANITE_MAX_CLUSTER_MATERIALS);
        MaterialCounts[MaterialIndexes[i]]++;
    }

    // Sort by range count descending, and material index ascending.
    // This groups the material ranges from largest to smallest, which is
    // more efficient for evaluating the sequences on the GPU, and also makes
    // the minus one encoding work (the first range must have more than 1 tri).
    std::sort(
        MaterialElements.GetData(),
        MaterialElements.GetData() + MaterialElements.Num(),
        [&](int32 A, int32 B)
        {
            int32 IndexA = MaterialIndexes[A];
            int32 IndexB = MaterialIndexes[B];
            int32 CountA = MaterialCounts[IndexA];
            int32 CountB = MaterialCounts[IndexB];

            if (CountA != CountB)
                return CountA > CountB;

            if (IndexA != IndexB)
                return IndexA < IndexB;

            return A < B;
        });

    FMaterialRange CurrentRange;
    CurrentRange.RangeStart = 0;
    CurrentRange.RangeLength = 0;
    CurrentRange.MaterialIndex = MaterialElements.Num() > 0 ? (uint32)MaterialIndexes[MaterialElements[0]] : 0;

    for (int32 i = 0; i < MaterialElements.Num(); i++)
    {
        int32 MaterialIndex = MaterialIndexes[MaterialElements[i]];

        // Material changed, so add current range and reset
        if (CurrentRange.RangeLength > 0 && (uint32)MaterialIndex != CurrentRange.MaterialIndex)
        {
            MaterialRanges.Add(CurrentRange);

            CurrentRange.RangeStart = (uint32)i;
            CurrentRange.RangeLength = 1;
            CurrentRange.MaterialIndex = (uint32)MaterialIndex;
        }
        else
        {
            ++CurrentRange.RangeLength;
        }
    }

    // Add last triangle to range
    if (CurrentRange.RangeLength > 0)
    {
        MaterialRanges.Add(CurrentRange);
    }

    //（Cluster.cpp:2315-2337：按材质区间重排三角形，顶点编号不动）
    if (NumTris)
    {
        TArray<uint32> NewIndexes;
        TArray<int32> NewMaterialIndexes;

        NewIndexes.AddUninitialized(Indexes.Num());
        NewMaterialIndexes.AddUninitialized(MaterialIndexes.Num());

        for (uint32 NewIndex = 0; NewIndex < NumTris; NewIndex++)
        {
            uint32 OldIndex = (uint32)MaterialElements[NewIndex];
            NewIndexes[NewIndex * 3 + 0] = Indexes[OldIndex * 3 + 0];
            NewIndexes[NewIndex * 3 + 1] = Indexes[OldIndex * 3 + 1];
            NewIndexes[NewIndex * 3 + 2] = Indexes[OldIndex * 3 + 2];
            NewMaterialIndexes[NewIndex] = MaterialIndexes[OldIndex];
        }
        std::swap(Indexes, NewIndexes);
        std::swap(MaterialIndexes, NewMaterialIndexes);
    }
    //（Cluster.cpp:2338-2360：曲线 / 体素分支——本工具管线只有三角形，裁剪）
}

/* ---------- SanitizeVertexData（NaniteEncode.cpp:1427-1432；FVertexArray::Sanitize 本体在 nanite_build.h，含 Cluster.cpp:2380-2461） ---------- */
void SanitizeVertexData(TArray<FCluster>& Clusters)
{
    for (int32 i = 0; i < Clusters.Num(); i++)
    {
        Clusters[i].Verts.Sanitize();
    }
}

/* ---------- RemoveDegenerateTriangles（NaniteEncode.cpp:1083-1120） ---------- */

static void RemoveDegenerateTriangles(FCluster& Cluster)
{
    uint32 NumOldTriangles = Cluster.NumTris;
    uint32 NumNewTriangles = 0;

    for (uint32 OldTriangleIndex = 0; OldTriangleIndex < NumOldTriangles; OldTriangleIndex++)
    {
        uint32 i0 = Cluster.Indexes[OldTriangleIndex * 3 + 0];
        uint32 i1 = Cluster.Indexes[OldTriangleIndex * 3 + 1];
        uint32 i2 = Cluster.Indexes[OldTriangleIndex * 3 + 2];
        int32 mi = Cluster.MaterialIndexes[OldTriangleIndex];

        if (i0 != i1 && i0 != i2 && i1 != i2)
        {
            Cluster.Indexes[NumNewTriangles * 3 + 0] = i0;
            Cluster.Indexes[NumNewTriangles * 3 + 1] = i1;
            Cluster.Indexes[NumNewTriangles * 3 + 2] = i2;
            Cluster.MaterialIndexes[NumNewTriangles] = mi;

            NumNewTriangles++;
        }
    }
    Cluster.NumTris = NumNewTriangles;
    Cluster.Indexes.SetNum(NumNewTriangles * 3);
    Cluster.MaterialIndexes.SetNum(NumNewTriangles);
}

void RemoveDegenerateTriangles(TArray<FCluster>& Clusters)
{
    // ParallelFor(TEXT("NaniteEncode.RemoveDegenerateTriangles.PF"), Clusters.Num(), 512, …) —— 串行
    for (int32 ClusterIndex = 0; ClusterIndex < Clusters.Num(); ClusterIndex++)
    {
        if (Clusters[ClusterIndex].NumTris)
            RemoveDegenerateTriangles(Clusters[ClusterIndex]);
    }
}

/* ---------- BuildMaterialRanges（NaniteEncodeMaterial.cpp:180-190） ---------- */
// Sort cluster triangles into material ranges. Add Material ranges to clusters.
void BuildMaterialRanges(TArray<FCluster>& Clusters)
{
    for (int32 ClusterIndex = 0; ClusterIndex < Clusters.Num(); ClusterIndex++)
    {
        Clusters[ClusterIndex].BuildMaterialRanges();
    }
}

/* ---------- NaniteEncodeConstrain.cpp ---------- */

//（NaniteEncodeConstrain.cpp:15-19）Weights for individual cache entries based on simulated annealing
// optimization on DemoLevel.
static int16 CacheWeightTable[NANITE_CONSTRAINED_CLUSTER_CACHE_SIZE] =
{
     577,	 616,	 641,  512,		 614,  635,  478,  651,
      65,	 213,	 719,  490,		 213,  726,  863,  745,
     172,	 939,	 805,  885,		 958, 1208, 1319, 1318,
    1475,	1779,	2342,  159,		2307, 1998, 1211,  932
};

//（NaniteEncodeConstrain.cpp:23-24）
// Constrain cluster to only use vertex references that are within a fixed sized trailing window from the current highest encountered vertex index.
// Triangles are reordered based on a FIFO-style cache optimization to minimize the number of vertices that need to be duplicated.
static void ConstrainClusterFIFO(FCluster& Cluster)
{
    uint32 NumOldTriangles = Cluster.NumTris;
    uint32 NumOldVertices = Cluster.Verts.Num();

    const uint32 MAX_CLUSTER_TRIANGLES_IN_DWORDS = (NANITE_MAX_CLUSTER_TRIANGLES + 31) / 32;

    // 簇顶点数上界 = 128 三角形 × 3 角（顶点编号即按此范围索引）
    check(NumOldVertices <= NANITE_MAX_CLUSTER_TRIANGLES * 3);

    uint32 VertexToTriangleMasks[NANITE_MAX_CLUSTER_TRIANGLES * 3][MAX_CLUSTER_TRIANGLES_IN_DWORDS] = {};

    // Generate vertex to triangle masks
    for (uint32 i = 0; i < NumOldTriangles; i++)
    {
        uint32 i0 = Cluster.Indexes[i * 3 + 0];
        uint32 i1 = Cluster.Indexes[i * 3 + 1];
        uint32 i2 = Cluster.Indexes[i * 3 + 2];
        check(i0 != i1 && i1 != i2 && i2 != i0); // Degenerate input triangle!

        VertexToTriangleMasks[i0][i >> 5] |= 1 << (i & 31);
        VertexToTriangleMasks[i1][i >> 5] |= 1 << (i & 31);
        VertexToTriangleMasks[i2][i >> 5] |= 1 << (i & 31);
    }

    uint32 TrianglesEnabled[MAX_CLUSTER_TRIANGLES_IN_DWORDS] = {};	// Enabled triangles are in the current material range and have not yet been visited.
    uint32 TrianglesTouched[MAX_CLUSTER_TRIANGLES_IN_DWORDS] = {};	// Touched triangles have had at least one of their vertices visited.

    uint16 OptimizedIndexes[NANITE_MAX_CLUSTER_TRIANGLES * 3];

    uint32 NumNewVertices = 0;
    uint32 NumNewTriangles = 0;
    uint16 OldToNewVertex[NANITE_MAX_CLUSTER_TRIANGLES * 3];
    uint16 NewToOldVertex[NANITE_MAX_CLUSTER_TRIANGLES * 3] = {};	// Initialize to make static analysis happy
    memset(OldToNewVertex, -1, sizeof(OldToNewVertex));

    auto ScoreVertex = [&OldToNewVertex, &NumNewVertices](uint32 OldVertex)
    {
        uint16 NewIndex = OldToNewVertex[OldVertex];

        int32 CacheScore = 0;
        if (NewIndex != 0xFFFF)
        {
            uint32 CachePosition = (NumNewVertices - 1) - NewIndex;
            if (CachePosition < NANITE_CONSTRAINED_CLUSTER_CACHE_SIZE)
                CacheScore = CacheWeightTable[CachePosition];
        }

        return CacheScore;
    };

    uint32 RangeStart = 0;
    for (int32 RangeIndex = 0; RangeIndex < Cluster.MaterialRanges.Num(); RangeIndex++)
    {
        const FMaterialRange& MaterialRange = Cluster.MaterialRanges[RangeIndex];
        check(RangeStart == MaterialRange.RangeStart);
        uint32 RangeLength = MaterialRange.RangeLength;

        // Enable triangles from current range
        for (uint32 i = 0; i < MAX_CLUSTER_TRIANGLES_IN_DWORDS; i++)
        {
            int32 RangeStartRelativeToDword = (int32)RangeStart - (int32)i * 32;
            int32 BitStart = FMath::Max(RangeStartRelativeToDword, 0);
            int32 BitEnd = FMath::Max(RangeStartRelativeToDword + (int32)RangeLength, 0);
            uint32 StartMask = BitStart < 32 ? ((1u << BitStart) - 1u) : 0xFFFFFFFFu;
            uint32 EndMask = BitEnd < 32 ? ((1u << BitEnd) - 1u) : 0xFFFFFFFFu;
            TrianglesEnabled[i] |= StartMask ^ EndMask;
        }

        while (true)
        {
            uint32 NextTriangleIndex = 0xFFFF;
            int32 NextTriangleScore = 0;

            // Pick highest scoring available triangle
            for (uint32 TriangleDwordIndex = 0; TriangleDwordIndex < MAX_CLUSTER_TRIANGLES_IN_DWORDS; TriangleDwordIndex++)
            {
                uint32 CandidateMask = TrianglesTouched[TriangleDwordIndex] & TrianglesEnabled[TriangleDwordIndex];
                while (CandidateMask)
                {
                    uint32 TriangleDwordOffset = (uint32)__builtin_ctz(CandidateMask);	// FMath::CountTrailingZeros
                    CandidateMask &= CandidateMask - 1;

                    int32 TriangleIndex = (TriangleDwordIndex << 5) + TriangleDwordOffset;

                    int32 TriangleScore = 0;
                    TriangleScore += ScoreVertex(Cluster.Indexes[TriangleIndex * 3 + 0]);
                    TriangleScore += ScoreVertex(Cluster.Indexes[TriangleIndex * 3 + 1]);
                    TriangleScore += ScoreVertex(Cluster.Indexes[TriangleIndex * 3 + 2]);

                    if (TriangleScore > NextTriangleScore)
                    {
                        NextTriangleIndex = TriangleIndex;
                        NextTriangleScore = TriangleScore;
                    }
                }
            }

            if (NextTriangleIndex == 0xFFFF)
            {
                // If we didn't find a triangle. It might be because it is part of a separate component. Look for an unvisited triangle to restart from.
                for (uint32 TriangleDwordIndex = 0; TriangleDwordIndex < MAX_CLUSTER_TRIANGLES_IN_DWORDS; TriangleDwordIndex++)
                {
                    uint32 EnableMask = TrianglesEnabled[TriangleDwordIndex];
                    if (EnableMask)
                    {
                        NextTriangleIndex = (TriangleDwordIndex << 5) + (uint32)__builtin_ctz(EnableMask);
                        break;
                    }
                }

                if (NextTriangleIndex == 0xFFFF)
                    break;
            }

            uint32 OldIndex0 = Cluster.Indexes[NextTriangleIndex * 3 + 0];
            uint32 OldIndex1 = Cluster.Indexes[NextTriangleIndex * 3 + 1];
            uint32 OldIndex2 = Cluster.Indexes[NextTriangleIndex * 3 + 2];

            // Mark incident triangles
            for (uint32 i = 0; i < MAX_CLUSTER_TRIANGLES_IN_DWORDS; i++)
            {
                TrianglesTouched[i] |= VertexToTriangleMasks[OldIndex0][i] | VertexToTriangleMasks[OldIndex1][i] | VertexToTriangleMasks[OldIndex2][i];
            }

            uint16& NewIndex0 = OldToNewVertex[OldIndex0];
            uint16& NewIndex1 = OldToNewVertex[OldIndex1];
            uint16& NewIndex2 = OldToNewVertex[OldIndex2];

            // Generate new indices such that they are all within a trailing window of NANITE_CONSTRAINED_CLUSTER_CACHE_SIZE of NumNewVertices.
            // This can require multiple iterations as new/duplicate vertices can push other vertices outside the window.
            uint32 TestNumNewVertices = NumNewVertices;
            TestNumNewVertices += (NewIndex0 == 0xFFFF) + (NewIndex1 == 0xFFFF) + (NewIndex2 == 0xFFFF);

            while (true)
            {
                if (NewIndex0 != 0xFFFF && TestNumNewVertices - NewIndex0 >= NANITE_CONSTRAINED_CLUSTER_CACHE_SIZE)
                {
                    NewIndex0 = 0xFFFF;
                    TestNumNewVertices++;
                    continue;
                }

                if (NewIndex1 != 0xFFFF && TestNumNewVertices - NewIndex1 >= NANITE_CONSTRAINED_CLUSTER_CACHE_SIZE)
                {
                    NewIndex1 = 0xFFFF;
                    TestNumNewVertices++;
                    continue;
                }

                if (NewIndex2 != 0xFFFF && TestNumNewVertices - NewIndex2 >= NANITE_CONSTRAINED_CLUSTER_CACHE_SIZE)
                {
                    NewIndex2 = 0xFFFF;
                    TestNumNewVertices++;
                    continue;
                }
                break;
            }

            if (NewIndex0 == 0xFFFF) { NewIndex0 = uint16(NumNewVertices++); }
            if (NewIndex1 == 0xFFFF) { NewIndex1 = uint16(NumNewVertices++); }
            if (NewIndex2 == 0xFFFF) { NewIndex2 = uint16(NumNewVertices++); }
            NewToOldVertex[NewIndex0] = uint16(OldIndex0);
            NewToOldVertex[NewIndex1] = uint16(OldIndex1);
            NewToOldVertex[NewIndex2] = uint16(OldIndex2);

            // Output triangle
            OptimizedIndexes[NumNewTriangles * 3 + 0] = NewIndex0;
            OptimizedIndexes[NumNewTriangles * 3 + 1] = NewIndex1;
            OptimizedIndexes[NumNewTriangles * 3 + 2] = NewIndex2;
            NumNewTriangles++;

            // Disable selected triangle
            TrianglesEnabled[NextTriangleIndex >> 5] &= ~(1u << (NextTriangleIndex & 31u));
        }
        RangeStart += RangeLength;
    }

    check(NumNewTriangles == NumOldTriangles);
    check(NumNewVertices <= NANITE_MAX_CLUSTER_TRIANGLES * 3);

    // Write back new triangle order
    for (uint32 i = 0; i < NumNewTriangles * 3; i++)
    {
        Cluster.Indexes[i] = OptimizedIndexes[i];
    }

    // Write back new vertex order including possibly duplicates
    FVertexArray OldVertices(Cluster.Verts.Format);
    std::swap(OldVertices, Cluster.Verts);

    Cluster.Verts.Reserve(NumNewVertices);
    for (uint32 i = 0; i < NumNewVertices; i++)
    {
        Cluster.Verts.Add(&OldVertices.GetPosition(NewToOldVertex[i]));
    }
}

//（NaniteEncodeConstrain.cpp:229-262）
static void BuildClusterFromClusterTriangleRange(const FCluster& InCluster, FCluster& OutCluster, uint32 StartTriangle, uint32 NumTriangles)
{
    OutCluster = InCluster;
    OutCluster.Indexes.Empty();
    OutCluster.MaterialIndexes.Empty();
    OutCluster.MaterialRanges.Empty();

    // Copy triangle indices and material indices.
    // Ignore that some of the vertices will no longer be referenced as that will be cleaned up in ConstrainCluster* pass
    OutCluster.Indexes.SetNumUninitialized(NumTriangles * 3);
    OutCluster.MaterialIndexes.SetNumUninitialized(NumTriangles);
    for (uint32 i = 0; i < NumTriangles; i++)
    {
        uint32 TriangleIndex = StartTriangle + i;

        OutCluster.MaterialIndexes[i] = InCluster.MaterialIndexes[TriangleIndex];
        OutCluster.Indexes[i * 3 + 0] = InCluster.Indexes[TriangleIndex * 3 + 0];
        OutCluster.Indexes[i * 3 + 1] = InCluster.Indexes[TriangleIndex * 3 + 1];
        OutCluster.Indexes[i * 3 + 2] = InCluster.Indexes[TriangleIndex * 3 + 2];
    }

    OutCluster.NumTris = NumTriangles;

    // Rebuild material range and reconstrain
    OutCluster.BuildMaterialRanges();
    //（#if NANITE_USE_STRIP_INDICES → ConstrainAndStripifyCluster；默认 0 → ConstrainClusterFIFO）
    ConstrainClusterFIFO(OutCluster);
}

//（NaniteEncodeConstrain.cpp:264-303）
void ConstrainClusters(TArray<FClusterGroup>& ClusterGroups, TArray<FCluster>& Clusters)
{
    // Calculate stats
    uint32 TotalOldTriangles = 0;
    uint32 TotalOldVertices = 0;
    for (int32 i = 0; i < Clusters.Num(); i++)
    {
        TotalOldTriangles += Clusters[i].NumTris;
        TotalOldVertices += Clusters[i].Verts.Num();
    }

    for (int32 i = 0; i < Clusters.Num(); i++)
    {
        if (Clusters[i].NumTris)
        {
            ConstrainClusterFIFO(Clusters[i]);
        }
    }

    uint32 TotalNewTriangles = 0;
    uint32 TotalNewVertices = 0;

    // Constrain clusters
    const uint32 NumOldClusters = (uint32)Clusters.Num();
    for (uint32 i = 0; i < NumOldClusters; i++)
    {
        TotalNewTriangles += Clusters[i].NumTris;
        TotalNewVertices += Clusters[i].Verts.Num();

        // Split clusters with too many verts
        if (Clusters[i].Verts.Num() > NANITE_MAX_CLUSTER_VERTICES && Clusters[i].NumTris)
        {
            FCluster ClusterA, ClusterB;
            uint32 NumTrianglesA = Clusters[i].NumTris / 2;
            uint32 NumTrianglesB = Clusters[i].NumTris - NumTrianglesA;
            BuildClusterFromClusterTriangleRange(Clusters[i], ClusterA, 0, NumTrianglesA);
            BuildClusterFromClusterTriangleRange(Clusters[i], ClusterB, NumTrianglesA, NumTrianglesB);
            Clusters[i] = ClusterA;
            // ASSEMBLYTODO Many groups might reference this cluster.
            ClusterGroups[ClusterB.GroupIndex].Children.Add(FClusterRef((uint32)Clusters.Num()));
            Clusters.Add(ClusterB);
        }
    }

    // Calculate stats
    uint32 TotalNewTrianglesWithSplits = 0;
    uint32 TotalNewVerticesWithSplits = 0;
    for (int32 i = 0; i < Clusters.Num(); i++)
    {
        TotalNewTrianglesWithSplits += Clusters[i].NumTris;
        TotalNewVerticesWithSplits += Clusters[i].Verts.Num();
    }

    fprintf(stderr, "[nanite-encode] ConstrainClusters:\n");
    fprintf(stderr, "[nanite-encode]   Input: %u Clusters, %u Triangles and %u Vertices\n", NumOldClusters, TotalOldTriangles, TotalOldVertices);
    fprintf(stderr, "[nanite-encode]   Output without splits: %u Clusters, %u Triangles and %u Vertices\n", NumOldClusters, TotalNewTriangles, TotalNewVertices);
    fprintf(stderr, "[nanite-encode]   Output with splits: %d Clusters, %u Triangles and %u Vertices\n", Clusters.Num(), TotalNewTrianglesWithSplits, TotalNewVerticesWithSplits);
}

//（NaniteEncodeConstrain.cpp:305-333）
void VerifyClusterConstraints(const FCluster& Cluster)
{
    check(Cluster.NumTris * 3 == (uint32)Cluster.Indexes.Num());
    check(Cluster.Verts.Num() <= NANITE_MAX_CLUSTER_VERTICES || Cluster.NumTris == 0);

    const uint32 NumTriangles = Cluster.NumTris;

    uint32 MaxVertexIndex = 0;
    for (uint32 i = 0; i < NumTriangles; i++)
    {
        uint32 Index0 = Cluster.Indexes[i * 3 + 0];
        uint32 Index1 = Cluster.Indexes[i * 3 + 1];
        uint32 Index2 = Cluster.Indexes[i * 3 + 2];
        MaxVertexIndex = FMath::Max(MaxVertexIndex, FMath::Max(FMath::Max(Index0, Index1), Index2));
        check(MaxVertexIndex - Index0 < NANITE_CONSTRAINED_CLUSTER_CACHE_SIZE);
        check(MaxVertexIndex - Index1 < NANITE_CONSTRAINED_CLUSTER_CACHE_SIZE);
        check(MaxVertexIndex - Index2 < NANITE_CONSTRAINED_CLUSTER_CACHE_SIZE);
    }
}

void VerifyClusterConstraints(const TArray<FCluster>& Clusters)
{
    for (int32 i = 0; i < Clusters.Num(); i++)
    {
        VerifyClusterConstraints(Clusters[i]);
    }
}

} // namespace flynrt
