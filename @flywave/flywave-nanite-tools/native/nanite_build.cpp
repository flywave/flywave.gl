/* Copyright (C) 2025 flywave.gl contributors
 *
 * nanite_build.cpp —— UE NaniteBuilder 构建链（三角形路径）摘录移植实现。
 * 所有函数保留「Cluster.cpp:NNN / ClusterDAG.cpp:NNN」行号对照；相对原文仅裁剪
 * curves / voxels / assembly-instance / ray-tracing 分支，算法语句逐行不动。
 */

#include "nanite_build.h"

#include <algorithm>
#include <map>

namespace flynrt
{

FCluster& GetCluster(const FClusterRef& Ref, std::vector<FCluster>& AllClusters)
{
    return AllClusters[Ref.ClusterIndex];
}
const FCluster& GetCluster(const FClusterRef& Ref, const std::vector<FCluster>& AllClusters)
{
    return AllClusters[Ref.ClusterIndex];
}

/* ---------- 属性修正（Cluster.cpp:23-44 的 <false,false,false> 实例化 + 表） ---------- */
namespace
{
    typedef void (CorrectAttributesFunction)(float* Attributes);

    void CorrectAttributesAll(float* Attributes)
    {
        // CorrectAttributes<false,false,false>：仅 Normal 段（Cluster.cpp:23-26）
        FVector3f& Normal = *reinterpret_cast<FVector3f*>(Attributes);
        Normal.Normalize();
    }

    CorrectAttributesFunction* CorrectAttributesFunctions[2][2][2] =
    {
        {
            { CorrectAttributesAll, CorrectAttributesAll },
            { CorrectAttributesAll, CorrectAttributesAll }
        },
        {
            { CorrectAttributesAll, CorrectAttributesAll },
            { CorrectAttributesAll, CorrectAttributesAll }
        }
    };
    //（本管线恒 [false][false][false]；表结构保留 Cluster.cpp:55-62 形状，其余实例化不可达）

    // Cluster.cpp:66-101 CopyVertices（无切线/颜色/骨骼段为死分支）
    void CopyVertices(const FMeshVertexView& InVerts, FVertexArray& OutVerts, uint32 NewIndex, uint32 OldIndex)
    {
        OutVerts.GetPosition(NewIndex) = InVerts.Position[OldIndex];
        OutVerts.GetNormal(NewIndex) = InVerts.Normal[OldIndex];
        if (OutVerts.Format.NumTexCoords > 0 && InVerts.UVs)
        {
            FVector2f& DstUV = *OutVerts.GetUVs(NewIndex);
            DstUV.X = InVerts.UVs[OldIndex].X;
            DstUV.Y = InVerts.UVs[OldIndex].Y;
        }
    }

    // Cluster.cpp:103-113 SanitizeAndCorrectAttributes（自由函数）
    void SanitizeAndCorrectAttributes(FVertexArray& OutVerts)
    {
        OutVerts.Sanitize();

        for (uint32 VertIndex = 0; VertIndex < OutVerts.Num(); VertIndex++)
        {
            // Make sure this vertex is valid from the start
            CorrectAttributesFunctions[OutVerts.Format.bHasTangents][OutVerts.Format.bHasCurveRadius][OutVerts.Format.bHasColors](OutVerts.GetAttributes(VertIndex));
        }
    }
}

/* ---------- 叶簇（Cluster.cpp:140-258） ---------- */
FCluster::FCluster(
    const FMeshVertexView& InVerts,
    const TArray<uint32>& InIndexes,
    const TArray<int32>& InMaterialIndexes,
    const FVertexFormat& InFormat,
    uint32 Begin, uint32 End,
    const TArray<uint32>& SortedIndexes,
    const TArray<uint32>& SortedTo,
    const FAdjacency& Adjacency)
{
    Verts.Format = InFormat;
    Verts.InitFormat();

    GUID = (uint64(Begin) << 32) | End;

    NumTris = End - Begin;

    Verts.Reserve(NumTris);
    Indexes.reserve((size_t)NumTris * 3);
    MaterialIndexes.reserve(NumTris);
    ExternalEdges.reserve((size_t)NumTris * 3);
    NumExternalEdges = 0;

    std::map<uint32, uint32> OldToNewIndex;

    for (uint32 i = Begin; i < End; i++)
    {
        uint32 TriIndex = SortedIndexes[i];

        for (uint32 k = 0; k < 3; k++)
        {
            uint32 OldIndex = InIndexes[TriIndex * 3 + k];
            auto It = OldToNewIndex.find(OldIndex);
            uint32 NewIndex = It != OldToNewIndex.end() ? It->second : ~0u;

            if (NewIndex == ~0u)
            {
                NewIndex = Verts.AddUninitialized();
                OldToNewIndex.emplace(OldIndex, NewIndex);

                CopyVertices(InVerts, Verts, NewIndex, OldIndex);
                if (Verts.Num() == 1)
                {
                }
            }

            Indexes.push_back(NewIndex);

            int32 EdgeIndex = int32(TriIndex * 3 + k);
            int32 AdjCount = 0;

            Adjacency.ForAll(EdgeIndex,
                [&AdjCount, Begin, End, &SortedTo](int32 EdgeIndex, int32 AdjIndex)
                {
                    uint32 AdjTri = SortedTo[AdjIndex / 3];
                    if (AdjTri < Begin || AdjTri >= End)
                        AdjCount++;
                });

            ExternalEdges.push_back((uint8)FMath::Min<int32>(AdjCount, MAX_uint8)); // MAX_uint8 上限保持原文语义（钳到 255）
            NumExternalEdges += AdjCount != 0 ? 1 : 0;
        }

        MaterialIndexes.push_back(InMaterialIndexes[TriIndex]);
    }

    //（原文此处调用 SanitizeAndCorrectAttributes(Verts) —— Cluster.cpp:255）
    // 摘录说明：见下方 Build 末尾统一说明；行为保持：叶簇构造后立即修正属性
    {
        FVertexArray& V = Verts;
        V.Sanitize();
        for (uint32 VertIndex = 0; VertIndex < V.Num(); VertIndex++)
        {
            CorrectAttributesFunctions[V.Format.bHasTangents][V.Format.bHasCurveRadius][V.Format.bHasColors](V.GetAttributes(VertIndex));
        }
    }

    Bound();
}

/* ---------- 拆分（Cluster.cpp:262-340） ---------- */
FCluster::FCluster(
    const FCluster& SrcCluster,
    uint32 Begin, uint32 End,
    const TArray<uint32>& SortedIndexes,
    const TArray<uint32>& SortedTo,
    const FAdjacency& Adjacency)
    : MipLevel(SrcCluster.MipLevel) //（Cluster.cpp:263 构造器初始化列表——父簇继承层级）
{
    GUID = Murmur64({ SrcCluster.GUID, (uint64)Begin, (uint64)End });

    uint32 NumElements = End - Begin;

    Verts.Format = SrcCluster.Verts.Format;
    Verts.InitFormat();

    NumTris = NumElements;

    Verts.Reserve(NumElements);
    Indexes.reserve((size_t)NumElements * 3);
    MaterialIndexes.reserve(NumElements);
    ExternalEdges.reserve((size_t)NumElements * 3);
    NumExternalEdges = 0;

    std::map<uint32, uint32> OldToNewIndex;
    OldToNewIndex.emplace(0, 0);

    for (uint32 i = Begin; i < End; i++)
    {
        uint32 TriIndex = SortedIndexes[i];

        for (uint32 k = 0; k < 3; k++)
        {
            uint32 OldIndex = SrcCluster.Indexes[TriIndex * 3 + k];
            auto It = OldToNewIndex.find(OldIndex);
            uint32 NewIndex = It != OldToNewIndex.end() ? It->second : ~0u;

            if (NewIndex == ~0u)
            {
                NewIndex = Verts.AddUninitialized();
                OldToNewIndex.emplace(OldIndex, NewIndex);
                //（原文 Add( &SrcCluster.Verts.GetPosition( OldIndex ) ) —— Cluster.cpp:308：
                //  拆分侧直接整顶点拷贝，等价实现如下）
                Verts.GetPosition(NewIndex) = SrcCluster.Verts.GetPosition(OldIndex);
                Verts.GetNormal(NewIndex) = SrcCluster.Verts.GetNormal(OldIndex);
                if (Verts.Format.NumTexCoords > 0)
                {
                    Verts.GetUVs(NewIndex)[0] = SrcCluster.Verts.GetUVs(OldIndex)[0];
                    Verts.GetUVs(NewIndex)[1] = SrcCluster.Verts.GetUVs(OldIndex)[1];
                }
            }

            Indexes.push_back(NewIndex);

            int32 EdgeIndex = int32(TriIndex * 3 + k);
            int32 AdjCount = SrcCluster.ExternalEdges[EdgeIndex];

            Adjacency.ForAll(EdgeIndex,
                [&AdjCount, Begin, End, &SortedTo](int32 EdgeIndex, int32 AdjIndex)
                {
                    uint32 AdjTri = SortedTo[AdjIndex / 3];
                    if (AdjTri < Begin || AdjTri >= End)
                        AdjCount++;
                });

            ExternalEdges.push_back((uint8)FMath::Min<int32>(AdjCount, MAX_uint8));
            NumExternalEdges += AdjCount != 0 ? 1 : 0;
        }

        MaterialIndexes.push_back(SrcCluster.MaterialIndexes[TriIndex]);
    }

    Bound();
}

/* ---------- 合并（Cluster.cpp:407-690；curves/voxels/instance 分支裁剪） ---------- */
FCluster::FCluster(const TArray<FClusterRef>& ChildrenRefs, const TArray<FCluster>& AllClusters)
{
    uint32 NumVertsGuess = 0;
    for (FClusterRef ChildRef : ChildrenRefs)
    {
        const FCluster& Child = AllClusters[ChildRef.ClusterIndex];

        NumVertsGuess += Child.Verts.Num();
        NumTris += Child.NumTris;

        // Can jump multiple levels but guarantee it steps at least 1.
        MipLevel = FMath::Max(MipLevel, Child.MipLevel + 1);

        GUID = Murmur64({ GUID, Child.GUID });
    }

    Verts.Format.NumTexCoords = 1; // 本管线恒 1 套 UV（其余格式位恒 false）
    Verts.InitFormat();

    Verts.Reserve(NumVertsGuess);
    Indexes.reserve((size_t)NumTris * 3);
    MaterialIndexes.reserve(FMath::Max(NumTris, 1u));
    ExternalEdges.reserve((size_t)NumTris * 3);

    FHashTable VertHashTable(1 << FMath::FloorLog2(FMath::Max(NumVertsGuess, 1u)), NumVertsGuess);

    for (FClusterRef ChildRef : ChildrenRefs)
    {
        const FCluster& Child = AllClusters[ChildRef.ClusterIndex];

        //（Cluster.cpp:631-634 非实例分支：包围盒与面积逐子簇累加——SurfaceArea
        //  驱动 SimplifyTriangles 的 PositionScale 尺寸归一，漏加会把顶点缩成
        //  denormal、二次项全零、误差恒 0）
        Bounds += Child.Bounds;
        SurfaceArea += Child.SurfaceArea;

        // Triangles（Cluster.cpp:644-656；FindOrAddHash 位置哈希 + 完整顶点比较）
        for (int32 i = 0; i < Child.Indexes.Num(); i++)
        {
            const float* ChildVert = (float*)&Child.Verts.GetPosition(Child.Indexes[i]);

            uint32 NewIndex = Verts.FindOrAddHash(ChildVert, Verts.Num(), VertHashTable);
            if (NewIndex == Verts.Num())
            {
                //（原文 Verts.Add( ChildVert ) 整顶点入池 —— FVertexArray::Add）
                Verts.Add(ChildVert);
            }

            Indexes.push_back(NewIndex);
        }

        ExternalEdges.Append(Child.ExternalEdges);

        if (Child.NumTris > 0)
        {
            MaterialIndexes.Append(Child.MaterialIndexes);
        }
    }

    // TODO Clear ExternalEdges when this cluster contains all triangles for this level.
    FAdjacency Adjacency = BuildAdjacency();

    int32 ChildIndex = 0;
    int32 MinIndex = 0;
    int32 MaxIndex = AllClusters[ChildrenRefs[0].ClusterIndex].ExternalEdges.Num();

    for (int32 EdgeIndex = 0; EdgeIndex < ExternalEdges.Num(); EdgeIndex++)
    {
        if (EdgeIndex >= MaxIndex)
        {
            ChildIndex++;
            MinIndex = MaxIndex;
            MaxIndex += AllClusters[ChildrenRefs[ChildIndex].ClusterIndex].ExternalEdges.Num();
        }

        int32 AdjCount = ExternalEdges[EdgeIndex];

        Adjacency.ForAll(EdgeIndex,
            [&AdjCount, MinIndex, MaxIndex](int32 EdgeIndex, int32 AdjIndex)
            {
                if (AdjIndex < MinIndex || AdjIndex >= MaxIndex)
                    AdjCount--;
            });

        // This seems like a sloppy workaround for a bug elsewhere but it is possible an interior edge is moved during simplification to
        // match another cluster and it isn't reflected in this count. Sounds unlikely but any hole closing could do this.
        // The only way to catch it would be to rebuild full adjacency after every pass which isn't practical.
        AdjCount = FMath::Max(AdjCount, 0);

        ExternalEdges[EdgeIndex] = (uint8)FMath::Min<int32>(AdjCount, MAX_uint8);
        NumExternalEdges += AdjCount != 0 ? 1 : 0;
    }

    //（原文尾部 ensure( NumTris == Indexes.Num() / 3 ) 等断言保留）
    ensure(NumTris == (uint32)Indexes.size() / 3);
    check(MaterialIndexes.size() > 0);
}

/* ---------- BuildAdjacency（Cluster.cpp:1245-1272） ---------- */
FAdjacency FCluster::BuildAdjacency() const
{
    FAdjacency Adjacency(Indexes.Num());
    FEdgeHash EdgeHash(Indexes.Num());

    for (int32 EdgeIndex = 0; EdgeIndex < Indexes.Num(); EdgeIndex++)
    {
        Adjacency.Direct[EdgeIndex] = -1;

        EdgeHash.ForAllMatching(EdgeIndex, true,
            [this](int32 CornerIndex)
            {
                return Verts.GetPosition(Indexes[CornerIndex]);
            },
            [&](int32 EdgeIndex, int32 OtherEdgeIndex)
            {
                Adjacency.Link(EdgeIndex, OtherEdgeIndex);
            });
    }

    return Adjacency;
}

/* ---------- SimplifyTriangles（Cluster.cpp:911-1120；fallback 分支裁剪） ---------- */
float FCluster::SimplifyTriangles(bool bLerpUVs, float MaxEdgeLengthFactor, uint32 TargetNumTris)
{
    const float TargetError = 0.0f;
    const uint32 LimitNumTris = 0;

    if ((TargetNumTris >= NumTris && TargetError == 0.0f) || LimitNumTris >= NumTris)
    {
        return 0.0f;
    }

    const uint32 MAX_STATIC_TEXCOORDS = 8;
    float UVArea[MAX_STATIC_TEXCOORDS] = { 0.0f };
    if (Verts.Format.NumTexCoords > 0)
    {
        for (uint32 TriIndex = 0; TriIndex < NumTris; TriIndex++)
        {
            uint32 Index0 = Indexes[TriIndex * 3 + 0];
            uint32 Index1 = Indexes[TriIndex * 3 + 1];
            uint32 Index2 = Indexes[TriIndex * 3 + 2];

            FVector2f* UV0 = Verts.GetUVs(Index0);
            FVector2f* UV1 = Verts.GetUVs(Index1);
            FVector2f* UV2 = Verts.GetUVs(Index2);

            for (uint32 UVIndex = 0; UVIndex < Verts.Format.NumTexCoords; UVIndex++)
            {
                FVector2f EdgeUV1 = UV1[UVIndex] - UV0[UVIndex];
                FVector2f EdgeUV2 = UV2[UVIndex] - UV0[UVIndex];
                float SignedArea = 0.5f * (EdgeUV1.X * EdgeUV2.Y - EdgeUV1.Y * EdgeUV2.X);
                UVArea[UVIndex] += FMath::Abs(SignedArea);

                // Force an attribute discontinuity for UV mirroring edges.
                MaterialIndexes[TriIndex] |= (SignedArea >= 0.0f ? 1 : 0) << (UVIndex + 24);
            }
        }
    }

    float TriangleSize = FMath::Sqrt(SurfaceArea / (float)NumTris);

    FFloat32 CurrentSize(FMath::Max(TriangleSize, THRESH_POINTS_ARE_SAME));
    FFloat32 DesiredSize(0.25f);
    FFloat32 FloatScale(1.0f);

    // Lossless scaling by only changing the float exponent.
    int32 Exponent = FMath::Clamp((int)DesiredSize.Components.Exponent - (int)CurrentSize.Components.Exponent, -126, 127);
    FloatScale.Components.Exponent = Exponent + 127;    // ExpBias
    float PositionScale = FloatScale.FloatValue;

    for (uint32 i = 0; i < Verts.Num(); i++)
    {
        Verts.GetPosition(i) *= PositionScale;
    }
    float ScaledTargetError = TargetError * PositionScale;

    uint32 NumAttributes = Verts.GetVertSize() - 3;
    std::vector<float> AttributeWeights;

    // Normal
    AttributeWeights.push_back(1.0f);
    AttributeWeights.push_back(1.0f);
    AttributeWeights.push_back(1.0f);

    //（bHasTangents / bHasColors / 骨骼段：本管线恒 false —— Cluster.cpp:996-1013）

    // Normalize UVWeights
    for (uint32 UVIndex = 0; UVIndex < Verts.Format.NumTexCoords; UVIndex++)
    {
        float UVWeight = 0.0f;
        if (bLerpUVs)
        {
            float TriangleUVSize = FMath::Sqrt(UVArea[UVIndex] / (float)NumTris);
            TriangleUVSize = FMath::Max(TriangleUVSize, THRESH_UVS_ARE_SAME);
            UVWeight = 1.0f / (128.0f * TriangleUVSize);
        }
        AttributeWeights.push_back(UVWeight);
        AttributeWeights.push_back(UVWeight);
    }

    FMeshSimplifier Simplifier(Verts.Array.data(), Verts.Num(), Indexes.GetData(), Indexes.Num(), MaterialIndexes.GetData(), NumAttributes);

    //（Cluster.cpp:1028 LockedEdges 表：坐标对 → 外部邻接数；查询顺序与收集一致）
    std::map<std::pair<FVector3f, FVector3f>, uint8> LockedEdges;
    for (size_t EdgeIndex = 0; EdgeIndex < ExternalEdges.size(); EdgeIndex++)
    {
        if (ExternalEdges[EdgeIndex])
        {
            uint32 VertIndex0 = Indexes[EdgeIndex];
            uint32 VertIndex1 = Indexes[Cycle3(EdgeIndex)];

            const FVector3f& Position0 = Verts.GetPosition(VertIndex0);
            const FVector3f& Position1 = Verts.GetPosition(VertIndex1);

            Simplifier.LockPosition(Position0);
            Simplifier.LockPosition(Position1);

            LockedEdges.emplace(std::make_pair(Position0, Position1), ExternalEdges[EdgeIndex]);
        }
    }

    //（Cluster.cpp:1043 SetCorrectAttributes——漏抄：折叠候选的
    // CalcAttributesAndEvaluate 之后需归一化属性（MeshSimplify.cpp:519），
    // 缺失时误差值带偏置 → 折叠序列与 UE 不同 → 锁边对侧面被折出裂缝）
    Simplifier.SetCorrectAttributes( CorrectAttributesFunctions[ Verts.Format.bHasTangents ][ Verts.Format.bHasCurveRadius ][ Verts.Format.bHasColors ] );
    Simplifier.SetAttributeWeights(AttributeWeights.data());
    Simplifier.SetEdgeWeight(2.0f);
    Simplifier.SetMaxEdgeLengthFactor(MaxEdgeLengthFactor);

    float MaxErrorSqr = Simplifier.Simplify(
        Verts.Num(), TargetNumTris, FMath::Square(ScaledTargetError),
        0, LimitNumTris, MAX_flt);

    check(Simplifier.GetRemainingNumVerts() > 0);
    check(Simplifier.GetRemainingNumTris() > 0);

    Simplifier.Compact();

    Verts.SetNum(Simplifier.GetRemainingNumVerts());
    Indexes.SetNum(Simplifier.GetRemainingNumTris() * 3);
    MaterialIndexes.SetNum(Simplifier.GetRemainingNumTris());
    ExternalEdges.Init( 0, Simplifier.GetRemainingNumTris() * 3 ); // Cluster.cpp:1085 Init(0,N) 零填充，SetNum 残留旧旗标=漏抄

    NumTris = Simplifier.GetRemainingNumTris();

    NumExternalEdges = 0;
    for (int32 EdgeIndex = 0; EdgeIndex < ExternalEdges.Num(); EdgeIndex++)
    {
        auto Edge = std::make_pair(
            Verts.GetPosition(Indexes[EdgeIndex]),
            Verts.GetPosition(Indexes[Cycle3(EdgeIndex)])
        );
        auto It = LockedEdges.find(Edge);
        if (It != LockedEdges.end())
        {
            ExternalEdges[EdgeIndex] = It->second;
            NumExternalEdges++;
        }
    }

    const float InvScale = 1.0f / PositionScale;
    for (uint32 i = 0; i < Verts.Num(); i++)
    {
        Verts.GetPosition(i) *= InvScale;
    }

    for (uint32 TriIndex = 0; TriIndex < NumTris; TriIndex++)
    {
        // Remove UV mirroring bits
        MaterialIndexes[TriIndex] &= 0xffffff;
    }

    return FMath::Sqrt(MaxErrorSqr) * InvScale;
}

/* ---------- Split（Cluster.cpp:1177-1245） ---------- */
void FCluster::Split(FGraphPartitioner& Partitioner, const FAdjacency& Adjacency) const
{
    FDisjointSet DisjointSet(NumTris);
    for (int32 EdgeIndex = 0; EdgeIndex < Indexes.Num(); EdgeIndex++)
    {
        Adjacency.ForAll(EdgeIndex,
            [&DisjointSet](int32 EdgeIndex0, int32 EdgeIndex1)
            {
                if (EdgeIndex0 > EdgeIndex1)
                    DisjointSet.UnionSequential(EdgeIndex0 / 3, EdgeIndex1 / 3);
            });
    }

    auto GetCenter = [this](uint32 TriIndex)
    {
        FVector3f Center;
        Center = Verts.GetPosition(Indexes[TriIndex * 3 + 0]);
        Center += Verts.GetPosition(Indexes[TriIndex * 3 + 1]);
        Center += Verts.GetPosition(Indexes[TriIndex * 3 + 2]);
        return Center * (1.0f / 3.0f);
    };

    Partitioner.BuildLocalityLinks(DisjointSet, Bounds, MaterialIndexes, GetCenter);

    auto* RESTRICT Graph = Partitioner.NewGraph(NumTris * 3);

    for (uint32 i = 0; i < NumTris; i++)
    {
        Graph->AdjacencyOffset[i] = Graph->Adjacency.Num();

        uint32 TriIndex = Partitioner.Indexes[i];

        // Add shared edges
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
    Graph->AdjacencyOffset[NumTris] = Graph->Adjacency.Num();

    Partitioner.PartitionStrict(Graph, false);
}

/* ---------- Bound（Cluster.cpp:1400-1460，曲线段裁剪） ---------- */
void FCluster::Bound()
{
    Bounds = FBounds3f();
    SurfaceArea = 0.0f;

    std::vector<FVector3f> Positions;
    Positions.resize(Verts.Num());

    for (uint32 i = 0; i < Verts.Num(); i++)
    {
        Positions[i] = Verts.GetPosition(i);
        Bounds += Positions[i];
    }
    SphereBounds = FSphere3f(Positions.data(), (int32)Positions.size());
    LODBounds = SphereBounds;

    float MaxEdgeLength2 = 0.0f;

    // Triangles
    for (int i = 0; i < Indexes.Num(); i += 3)
    {
        FVector3f v[3];
        v[0] = Verts.GetPosition(Indexes[i + 0]);
        v[1] = Verts.GetPosition(Indexes[i + 1]);
        v[2] = Verts.GetPosition(Indexes[i + 2]);

        FVector3f Edge01 = v[1] - v[0];
        FVector3f Edge12 = v[2] - v[1];
        FVector3f Edge20 = v[0] - v[2];

        MaxEdgeLength2 = FMath::Max(MaxEdgeLength2, Edge01.SizeSquared());
        MaxEdgeLength2 = FMath::Max(MaxEdgeLength2, Edge12.SizeSquared());
        MaxEdgeLength2 = FMath::Max(MaxEdgeLength2, Edge20.SizeSquared());

        float TriArea = 0.5f * (Edge01 ^ Edge20).Size();
        SurfaceArea += TriArea;
    }

    EdgeLength = sqrtf(MaxEdgeLength2);
}

} // namespace flynrt
