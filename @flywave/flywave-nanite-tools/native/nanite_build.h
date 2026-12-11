/* Copyright (C) 2025 flywave.gl contributors
 *
 * nanite_build.h —— UE NaniteBuilder 构建链（三角形路径）摘录移植。
 *
 * 来源：UE 5.8.4 Engine/Source/Developer/NaniteBuilder/Private/{Cluster.h,
 * Cluster.cpp, ClusterDAG.h, ClusterDAG.cpp, GraphPartitioner.h(verbatim ue/),
 * NaniteUtilities/TriangleUtil.h(verbatim ue/)。每个函数保留「Cluster.cpp:NNN」
 * 行号对照；相对原文只裁剪 curves / voxels / assembly-instance / ray-tracing
 * 分支（本管线输入恒为纯三角形网格），算法语句逐行不动。
 * SimplifyTriangles 的完整外壳见 simplify_cli.cpp（并入本 TU 由 NANO_BUILD_DIFFERENTIATE 控制）。
 */

#pragma once

#include "CoreMinimal.h"
#include "Math/Bounds.h"
#include "Math/Sphere.h"
#include "Math/Vector.h"
/* MeshSimplify.h 与 TriangleUtil.h 各自定义同名 HashPosition（UE 分属两个模块、
 * 经 namespace Nanite 作用域屏蔽共存；本 TU 单元内用宏重命名 MeshSimplify 侧，
 * 实现与数值逐 token 相同，非算法改动。 */
#define HashPosition HashPosition_MeshSimplifyShim
#include "MeshSimplify.h"
#undef HashPosition
#include "TriangleUtil.h"
#include "GraphPartitioner.h"
#include "DisjointSet.h"
#include "Containers/HashTable.h"
#include "Containers/BinaryHeap.h"
#include "uecompat/Containers.h"

#include <atomic>
#include <vector>
#include <map>
#include <cstring>

#define NANITE_MAX_COORDINATE_VALUE 1e12f
#define VALIDATE_CLUSTER_ADJACENCY 0
#define NANITE_MAX_CLUSTER_VERTICES 256

namespace flynrt
{

// TriangleUtil 的 FAdjacency/FEdgeHash/HashPosition 在 namespace Nanite（UE 同款），此处引入
using Nanite::FAdjacency;
using Nanite::FEdgeHash;
using Nanite::HashPosition;

/* ---------- FVertexFormat（Cluster.h:46-88，本管线恒 [no tangents][no curve][no colors] + 1 UV） ---------- */
/* bHasWind：SpeedTree 风通道（每顶点 8 f32：[枝权重, 锚点xyz, 叶风xyz, 叶组号]），
 * 排在全部 UE 段之后（GetWindOffset = 骨骼影响段末尾）。纯穿透属性：QEM/简化/
 * Sanitize 不读不改，仅随顶点拷贝整体搬运（本管线扩展，UE 无对应段）。 */
struct FVertexFormat
{
    uint8 NumTexCoords = 0;
    uint8 NumBoneInfluences = 0;
    bool bHasTangents = false;
    bool bHasCurveRadius = false;
    bool bHasColors = false;
    bool bHasWind = false;

    FORCEINLINE bool Matches(const FVertexFormat& Other) const
    {
        return
            NumTexCoords == Other.NumTexCoords &&
            NumBoneInfluences == Other.NumBoneInfluences &&
            bHasTangents == Other.bHasTangents &&
            bHasCurveRadius == Other.bHasCurveRadius &&
            bHasColors == Other.bHasColors &&
            bHasWind == Other.bHasWind;
    }
    FORCEINLINE uint8 GetCurveRadiusOffset() const { return 6 + (bHasTangents ? 4 : 0); }
    FORCEINLINE uint8 GetColorOffset() const { return GetCurveRadiusOffset() + (bHasCurveRadius ? 4 : 0); }
    FORCEINLINE uint8 GetUVOffset() const { return GetColorOffset() + (bHasColors ? 4 : 0); }
    FORCEINLINE uint8 GetBoneInfluenceOffset() const { return GetUVOffset() + (NumTexCoords * 2); }
    FORCEINLINE uint8 GetWindOffset() const { return GetBoneInfluenceOffset() + (NumBoneInfluences * 2); }
    FORCEINLINE uint8 GetVertSize() const { return GetWindOffset() + (bHasWind ? 8 : 0); }
};

/* ---------- FVertexArray（Cluster.h:90-191 + Cluster.cpp FindOrAddHash/Sanitize） ---------- */
class FVertexArray
{
public:
    TArray<float> Array;
    FVertexFormat Format;

private:
    uint32 NumVerts = 0;
    uint8 CurveRadiusOffset = 0;
    uint8 ColorOffset = 0;
    uint8 UVOffset = 0;
    uint8 BoneInfluenceOffset = 0;
    uint8 WindOffset = 0;
    uint8 VertSize = 0;

public:
    FVertexArray() = default;
    explicit FVertexArray(const FVertexFormat& InFormat) : Format(InFormat) { InitFormat(); }

    void InitFormat()
    {
        CurveRadiusOffset = Format.GetCurveRadiusOffset();
        ColorOffset = Format.GetColorOffset();
        UVOffset = Format.GetUVOffset();
        BoneInfluenceOffset = Format.GetBoneInfluenceOffset();
        WindOffset = Format.GetWindOffset();
        VertSize = Format.GetVertSize();
    }

    // Cluster.cpp:104-121（FindOrAddHash：哈希按位置、比较按完整顶点）
    uint32 FindOrAddHash(const float* Vert, uint32 VertIndex, FHashTable& HashTable) const
    {
        const FVector3f& Position = *reinterpret_cast<const FVector3f*>(Vert);

        uint32 Hash = HashPosition(Position);
        uint32 NewIndex;
        for (NewIndex = HashTable.First(Hash); HashTable.IsValid(NewIndex); NewIndex = HashTable.Next(NewIndex))
        {
            uint32 i;
            for (i = 0; i < VertSize; i++)
            {
                if (Vert[i] != Array[(size_t)NewIndex * VertSize + i])
                    break;
            }
            if (i == VertSize)
                break;
        }
        if (!HashTable.IsValid(NewIndex))
        {
            NewIndex = VertIndex;
            HashTable.Add(Hash, NewIndex);
        }

        return NewIndex;
    }

    // Cluster.cpp Sanitize（无切线/颜色/骨骼段为死分支，保留结构）
    void Sanitize()
    {
        const float FltThreshold = NANITE_MAX_COORDINATE_VALUE;

        for (uint32 VertexIndex = 0; VertexIndex < NumVerts; VertexIndex++)
        {
            FVector3f& Position = GetPosition(VertexIndex);
            SanitizeFloat(Position.X, -FltThreshold, FltThreshold, 0.0f);
            SanitizeFloat(Position.Y, -FltThreshold, FltThreshold, 0.0f);
            SanitizeFloat(Position.Z, -FltThreshold, FltThreshold, 0.0f);

            FVector3f& Normal = GetNormal(VertexIndex);
            SanitizeVector(Normal, FltThreshold, FVector3f::UpVector);

            //（bHasTangents / bHasCurveRadius / bHasColors 段在本管线恒 false，见 Cluster.cpp:2419-2458；
            //  bHasWind 风通道为纯穿透属性，UE 无对应段——刻意不清洗，保持源值原样）
            if (Format.NumTexCoords > 0)
            {
                FVector2f* UVs = GetUVs(VertexIndex);
                for (uint32 UVIndex = 0; UVIndex < Format.NumTexCoords; UVIndex++)
                {
                    //（Cluster.cpp:2459-2465；此前是空占位——漏抄，2026-12-05 补）
                    SanitizeFloat(UVs[UVIndex].X, -FltThreshold, FltThreshold, 0.0f);
                    SanitizeFloat(UVs[UVIndex].Y, -FltThreshold, FltThreshold, 0.0f);
                }
            }
        }
    }

    uint32 AddUninitialized(uint32 Count = 1)
    {
        uint32 NewIndex = NumVerts;
        Array.resize(Array.size() + (size_t)Count * VertSize);
        NumVerts += Count;
        return NewIndex;
    }
    uint32 Add(const void* VertsData, uint32 Count = 1)
    {
        uint32 NewIndex = AddUninitialized(Count);
        FMemory::Memcpy(Array.data() + (size_t)NewIndex * VertSize, VertsData, (size_t)Count * VertSize * sizeof(float));
        return NewIndex;
    }

    FORCEINLINE uint8 GetVertSize() const { return VertSize; }
    FORCEINLINE uint32 Num() const { return NumVerts; }
    FORCEINLINE void Reserve(uint32 Count) { Array.reserve((size_t)Count * VertSize); }
    FORCEINLINE void SetNum(uint32 Count) { Array.resize((size_t)Count * VertSize); NumVerts = Count; }

    FORCEINLINE FVector3f& GetPosition(uint32 VertIndex) { return *Fetch<FVector3f>(VertIndex, 0); }
    FORCEINLINE float* GetAttributes(uint32 VertIndex) { return Fetch<float>(VertIndex, 3); }
    FORCEINLINE FVector3f& GetNormal(uint32 VertIndex) { return *Fetch<FVector3f>(VertIndex, 3); }
    FORCEINLINE FVector2f* GetUVs(uint32 VertIndex) { return Fetch<FVector2f>(VertIndex, UVOffset); }
    // 风通道（仅 bHasWind 时存在；纯穿透——只随顶点拷贝，不参与任何计算）
    FORCEINLINE float* GetWind(uint32 VertIndex) { return Fetch<float>(VertIndex, WindOffset); }
    FORCEINLINE const FVector3f& GetPosition(uint32 VertIndex) const { return *FetchC<FVector3f>(VertIndex, 0); }
    FORCEINLINE const float* GetAttributes(uint32 VertIndex) const { return FetchC<float>(VertIndex, 3); }
    FORCEINLINE const FVector3f& GetNormal(uint32 VertIndex) const { return *FetchC<FVector3f>(VertIndex, 3); }
    FORCEINLINE const FVector2f* GetUVs(uint32 VertIndex) const { return FetchC<FVector2f>(VertIndex, UVOffset); }
    FORCEINLINE const float* GetWind(uint32 VertIndex) const { return FetchC<float>(VertIndex, WindOffset); }

    template< typename T >
    FORCEINLINE T* Fetch(uint32 VertIndex, uint32 Offset)
    {
        return reinterpret_cast<T*>(Array.data() + (size_t)VertIndex * VertSize + Offset);
    }
    template< typename T >
    FORCEINLINE const T* FetchC(uint32 VertIndex, uint32 Offset) const
    {
        return reinterpret_cast<const T*>(Array.data() + (size_t)VertIndex * VertSize + Offset);
    }

    // Cluster.cpp:2381-2399
    static void SanitizeFloat(float& X, float MinValue, float MaxValue, float DefaultValue)
    {
        if (X >= MinValue && X <= MaxValue)
            ;
        else if (X < MinValue)
            X = MinValue;
        else if (X > MaxValue)
            X = MaxValue;
        else
            X = DefaultValue;
    }
    static void SanitizeVector(FVector3f& V, float MaxValue, FVector3f DefaultValue)
    {
        if (!(V.X >= -MaxValue && V.X <= MaxValue &&
              V.Y >= -MaxValue && V.Y <= MaxValue &&
              V.Z >= -MaxValue && V.Z <= MaxValue))    // Don't flip condition. This is intentionally written like this to be NaN-safe.
        {
            V = DefaultValue;
        }
    }
};

/* ---------- CorrectAttributes<false,false,false>（Cluster.cpp:23-44） ---------- */
//（本实例化：只有 Normal 段生效，其余分支恒 false）
inline void CorrectAttributes(float* Attributes)
{
    FVector3f& Normal = *reinterpret_cast<FVector3f*>(Attributes);
    Normal.Normalize();
}

/* ---------- 源网格顶点视图（对齐 FConstMeshBuildVertexView 的字段访问面） ---------- */
/* Wind：每顶点 8 f32 的 SpeedTree 风通道（可为 null = 无风）；纯穿透——叶簇构造
 * 时按值拷入簇顶点，此后 split/合并整顶点拷贝自动携带，QEM 不读不改。 */
struct FMeshVertexView
{
    const FVector3f* Position = nullptr;
    const FVector3f* Normal = nullptr;
    const FVector2f* UVs = nullptr;
    const float* Wind = nullptr;
    uint32 Num = 0;
};

/* ---------- FClusterRef（Cluster.h:24-44；本管线恒非 instance） ---------- */
class FCluster;
class FClusterGroup;

struct FClusterRef
{
    uint32 InstanceIndex;
    uint32 ClusterIndex;

    explicit FClusterRef(uint32 InClusterIndex)
        : InstanceIndex(MAX_uint32), ClusterIndex(InClusterIndex) {}

    bool IsInstance() const { return InstanceIndex != MAX_uint32; }
};

/* ---------- FMaterialRange（Cluster.h:238-243；三角形子集） ---------- */
struct FMaterialRange
{
    uint32 RangeStart;
    uint32 RangeLength;
    uint32 MaterialIndex;
};

/* ---------- FCluster（三角形子集；字段对齐 Cluster.h:272-328） ---------- */
class FCluster
{
public:
    FCluster() {}

    // 叶簇（Cluster.cpp:140-258）
    FCluster(
        const FMeshVertexView& InVerts,
        const TArray<uint32>& InIndexes,
        const TArray<int32>& InMaterialIndexes,
        const FVertexFormat& InFormat,
        uint32 Begin, uint32 End,
        const TArray<uint32>& SortedIndexes,
        const TArray<uint32>& SortedTo,
        const FAdjacency& Adjacency);

    // 拆分（Cluster.cpp:262-340）
    FCluster(
        const FCluster& SrcCluster,
        uint32 Begin, uint32 End,
        const TArray<uint32>& SortedIndexes,
        const TArray<uint32>& SortedTo,
        const FAdjacency& Adjacency);

    // 合并（Cluster.cpp:407-690；curves/voxels 分支裁剪）
    FCluster(const TArray<FClusterRef>& Children, const TArray<FCluster>& AllClusters);

    // 简化（Cluster.cpp:911-1120；bLerpUVs/MaxEdgeLengthFactor 由 Settings 参数化）
    float SimplifyTriangles(bool bLerpUVs, float MaxEdgeLengthFactor, uint32 TargetNumTris);

    FAdjacency BuildAdjacency() const; // Cluster.cpp:1245-1270
    void Split(FGraphPartitioner& Partitioner, const FAdjacency& Adjacency) const; // Cluster.cpp:1177-1243
    void Bound(); // Cluster.cpp:1400-1460（曲线段裁剪）
    void BuildMaterialRanges(); // Cluster.cpp:2245-2340（三角形分支；实现见 nanite_encode.cpp）

    FORCEINLINE bool IsVoxel() const { return NumTris == 0; }

    static const uint32 ClusterSize = 128;
    static const uint32 MaxNumSegmentPerCluster = NANITE_MAX_CLUSTER_VERTICES;

    uint32 NumTris = 0;

    FVertexArray Verts;
    TArray<uint32> Indexes;
    TArray<int32> MaterialIndexes;

    TArray<uint8> ExternalEdges;
    uint32 NumExternalEdges = 0;

    FBounds3f Bounds;
    uint64 GUID = 0;
    int32 MipLevel = 0;

    float EdgeLength = 0.0f;
    float LODError = 0.0f;
    float SurfaceArea = 0.0f;
    float ParentLODError = 0.0f;
    float ParentSphereBoundRadius = 0.0f;

    FSphere3f SphereBounds;
    FSphere3f LODBounds;

    uint32 GroupIndex = MAX_uint32;
    uint32 GeneratingGroupIndex = MAX_uint32;
    uint32 PageIndex = MAX_uint32;
    uint32 SectionIndex = 0; // 叶簇来源段（flynrt 编排层用；UE 无此字段——磁盘格式的材质表归属）

    TArray<FMaterialRange> MaterialRanges; // Cluster.h:328（Encode 阶段 BuildMaterialRanges 填）

};

/* ---------- FClusterGroup / FClusterDAG（ClusterDAG.h:47-60 + 三角形子集） ---------- */
struct FClusterGroup
{
    //（ClusterDAG.h:47-56 字面子集：Bounds/LODBounds/ParentLODError/MipLevel/MeshIndex/Children）
    FBounds3f Bounds;
    FSphere3f LODBounds;
    float ParentLODError = 0.0f;
    uint32 MipLevel = 0;
    uint32 MeshIndex = 0;
    TArray<FClusterRef> Children;
    TArray<uint32> Parents; // 本仓磁盘格式需要父链（UE 由 consumerGroup 反查；等价数据）
    /** UE FClusterGroup::bRoot（ClusterDAG.h）：根组，Children 即 DAG 起点。 */
    bool bRoot = false;
};

struct FClusterSettings
{
    float MaxEdgeLengthFactor = 0.0f;
    bool bLerpUVs = true;
    bool bSeparable = false;
};

class FClusterDAG
{
public:
    // 单段三角形网格（flynrt 编排层输入；UE 多段 AddMesh 的并集语义由多次 AddMesh 保持）
    void AddMesh(
        const FMeshVertexView& Verts,
        const TArray<uint32>& Indexes,
        const TArray<int32>& MaterialIndexes,
        const FBounds3f& VertexBounds,
        const FVertexFormat& VertexFormat); // ClusterDAG.cpp:21-260

    void Build(); // ClusterDAG.cpp:260-2600（叶簇切分 + 层循环；曲线/体素/assembly 分支裁剪）

    TArray<FCluster> Clusters;
    TArray<FClusterGroup> Groups;
    FBounds3f TotalBounds;
    float SurfaceArea = 0.0f;
    FClusterSettings Settings;

    void ReduceGroup(std::atomic<int32>& NumClusters, uint32 MaxClusterSize, uint32 NumParents, int32 GroupIndex, uint32 MeshIndex); // ClusterDAG.cpp:1378-1620
    uint32 FindAdjacentClusters(TArray<TMap<uint32, uint32>>& OutAdjacency, const TArray<FClusterRef>& LevelClusters, uint32 NumExternalEdges); // ClusterDAG.cpp:593-748
    void GroupTriangleClusters(const TArray<FClusterRef>& LevelClusters, uint32 NumExternalEdges); // ClusterDAG.cpp:752-838

private:
    TArray<FMeshVertexView> MeshVerts;
    TArray<TArray<uint32>> MeshIndexes;
    TArray<TArray<int32>> MeshMaterials;
    TArray<FBounds3f> MeshVertexBounds;
    TArray<TArray<FClusterRef>> MeshInput;
};

const FCluster& GetCluster(const FClusterRef& Ref, const TArray<FCluster>& AllClusters);
FCluster& GetCluster(const FClusterRef& Ref, TArray<FCluster>& AllClusters);

/* ---------- GetMaxParents（ClusterDAG.cpp:729-750，曲线分支裁剪） ---------- */
class FClusterDAG;

/* SplitCluster（ClusterDAG.cpp:1307）：PartitionFunc = Merged.Split 的调用器 */
struct PartitionFuncType
{
    virtual void operator()(FGraphPartitioner& Partitioner, FAdjacency& Adjacency) const = 0;
    virtual ~PartitionFuncType() = default;
};
bool SplitCluster(FCluster& Merged, TArray<FCluster>& Clusters, std::atomic<int32>& NumClusters, uint32 MaxClusterSize, uint32& NumParents, uint32& ParentStart, uint32& ParentEnd, const PartitionFuncType& PartitionFunc);

inline uint32 GetMaxParents(const FClusterGroup& Group, const TArray<FCluster>& Clusters, uint32 MaxClusterSize)
{
    uint32 NumGroupElements = 0;
    for (FClusterRef Child : Group.Children)
    {
        const FCluster& Cluster = Clusters[Child.ClusterIndex];
        NumGroupElements += Cluster.MaterialIndexes.Num();
    }
    return FMath::DivideAndRoundUp(NumGroupElements, MaxClusterSize * 2);
}

static const uint32 NaniteMinGroupSize = 8;  // ClusterDAG.cpp:729
static const uint32 NaniteMaxGroupSize = 32; // ClusterDAG.cpp:730

} // namespace flynrt
