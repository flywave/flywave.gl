/* Copyright (C) 2025 flywave.gl contributors
 *
 * nanite-dag —— UE NaniteBuilder 构建链 CLI（用户裁定：算法零自创）。
 * 一次进程把源网格跑完整条 DAG（叶簇 GraphPartitioner 切分 → 层循环
 * ReduceGroup（合并/外边锁/FMeshSimplifier 简化/SplitCluster 重分簇）），
 * 输出全量簇与组表，TS 侧只做量化编码与磁盘格式。
 *
 * 算法原文：UE 5.8.4 Engine/Source/Developer/NaniteBuilder（见 nanite_build.h
 * 头注释与各函数行号对照）。
 *
 * 输入（argv[1]，小端二进制）：
 *   u32 numSections
 *   u32 hasWind                       // 1 = 每段 uv 块后带每顶点 32 字节风通道块
 *   每 section {
 *     u32 numVerts
 *     f32 positions[numVerts*3]
 *     f32 normals[numVerts*3]
 *     f32 uvs[numVerts*2]
 *     f32 wind[numVerts*8]            // 仅 hasWind=1：[枝权重, 锚点xyz, 叶风xyz, 叶组号]
 *     u32 numIndexes
 *     u32 indexes[numIndexes]
 *     i32 materials[numIndexes/3]
 *   }
 *   u32 bLerpUVs
 *   f32 maxEdgeLengthFactor
 *
 * 输出（argv[2]）：
 *   u32 numClusters
 *   每 cluster {
 *     u32 numVerts
 *     f32 verts[numVerts*16]           // [pos3, normal3, uv2, wind8]；恒 16 f32/顶点
 *                                      // （无风资产 wind8 全 0；有风资产穿透原值）
 *     u32 numIndexes
 *     u32 indexes[numIndexes]
 *     i32 materials[numIndexes/3]      // 24 位（UV 镜像位已抹）
 *     i32 mipLevel
 *     u32 generatingGroup              // 0xffffffff = 叶
 *     u32 group                        // 消费组
 *     u64 guid
 *     f32 bounds[6]                    // AABB min.xyz max.xyz
 *     f32 sphereBounds[4]              // center.xyz radius
 *     f32 lodBounds[4]
 *     f32 lodError
 *     f32 edgeLength                   // 叶为负值（UE 约定）
 *     f32 surfaceArea
 *   }
 *   u32 numGroups
 *   每 group {
 *     u32 numChildren
 *     u32 children[numChildren]        // 全局簇 id
 *     u32 numParents
 *     u32 parents[numParents]
 *     f32 lodBounds[4]
 *     f32 parentLodError
 *     u32 mipLevel
 *   }
 *   f32 totalBounds[6]
 *   f32 surfaceArea
 */

#include "nanite_build.h"
#include "nanite_encode.h"
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>

namespace
{
    struct Reader
    {
        const uint8* P;
        uint32 U32() { uint32 V; memcpy(&V, P, 4); P += 4; return V; }
        float F32() { float V; memcpy(&V, P, 4); P += 4; return V; }
        int32 I32() { int32 V; memcpy(&V, P, 4); P += 4; return V; }
        uint64 U64() { uint64 V; memcpy(&V, P, 8); P += 8; return V; }
        void Bytes(void* Dst, size_t N) { memcpy(Dst, P, N); P += N; }
    };

    struct Writer
    {
        std::vector<uint8> Buf;
        void U32(uint32 V) { Buf.insert(Buf.end(), (uint8*)&V, (uint8*)&V + 4); }
        void I32(int32 V) { Buf.insert(Buf.end(), (uint8*)&V, (uint8*)&V + 4); }
        void U64(uint64 V) { Buf.insert(Buf.end(), (uint8*)&V, (uint8*)&V + 8); }
        void F32(float V) { Buf.insert(Buf.end(), (uint8*)&V, (uint8*)&V + 4); }
        void Bytes(const void* Src, size_t N) { Buf.insert(Buf.end(), (const uint8*)Src, (const uint8*)Src + N); }
    };
}

int main(int argc, char** argv)
{
    if (argc != 3)
    {
        fprintf(stderr, "usage: nanite-dag <in.bin> <out.bin>\n");
        return 2;
    }

    FILE* InFile = fopen(argv[1], "rb");
    if (!InFile) { fprintf(stderr, "cannot open %s\n", argv[1]); return 1; }
    fseek(InFile, 0, SEEK_END);
    long Size = ftell(InFile);
    fseek(InFile, 0, SEEK_SET);
    std::vector<uint8> InBuf(Size);
    if (Size > 0 && fread(InBuf.data(), 1, Size, InFile) != (size_t)Size) { fprintf(stderr, "read failed\n"); return 1; }
    fclose(InFile);

    Reader In{ InBuf.data() };
    Writer Out;

    const uint32 NumSections = In.U32();
    const uint32 HasWind = In.U32();

    flynrt::FClusterDAG DAG;
    DAG.Settings.bLerpUVs = true;
    DAG.Settings.MaxEdgeLengthFactor = 0.0f;

    // 段数据按 UE AddMesh 契约存活到 DAG.Build() 之后（FMeshVertexView 持指针，
    // 声明在 main 作用域：循环内局部 vector 会在迭代结束销毁 → 视图悬垂）
    std::vector<std::vector<float>> OwnedPositions(NumSections);
    std::vector<std::vector<float>> OwnedNormals(NumSections);
    std::vector<std::vector<float>> OwnedUVs(NumSections);
    std::vector<std::vector<float>> OwnedWinds(NumSections);
    std::vector<std::vector<uint32>> OwnedIndexes(NumSections);
    std::vector<std::vector<int32>> OwnedMaterials(NumSections);
    std::vector<TArray<uint32>> OwnedIndexesArr(NumSections);
    std::vector<TArray<int32>> OwnedMaterialsArr(NumSections);

    for (uint32 si = 0; si < NumSections; si++)
    {
        const uint32 NumVerts = In.U32();
        std::vector<float>& Positions = OwnedPositions[si];
        std::vector<float>& Normals = OwnedNormals[si];
        std::vector<float>& UVs = OwnedUVs[si];
        Positions.resize((size_t)NumVerts * 3);
        Normals.resize((size_t)NumVerts * 3);
        UVs.resize((size_t)NumVerts * 2);
        In.Bytes(Positions.data(), Positions.size() * 4);
        In.Bytes(Normals.data(), Normals.size() * 4);
        In.Bytes(UVs.data(), UVs.size() * 4);

        // 风通道块（仅 hasWind=1）：每顶点 8 f32，纯穿透属性——原样送入 FMeshVertexView
        std::vector<float>& Winds = OwnedWinds[si];
        if (HasWind)
        {
            Winds.resize((size_t)NumVerts * 8);
            In.Bytes(Winds.data(), Winds.size() * 4);
        }

        const uint32 NumIndexes = In.U32();
        std::vector<uint32>& Indexes = OwnedIndexes[si];
        Indexes.resize(NumIndexes);
        In.Bytes(Indexes.data(), NumIndexes * 4);

        std::vector<int32>& Materials = OwnedMaterials[si];
        Materials.resize(NumIndexes / 3);
        In.Bytes(Materials.data(), Materials.size() * 4);

        TArray<uint32>& IndexesArr = OwnedIndexesArr[si];
        IndexesArr.Append(Indexes.data(), (int32)Indexes.size());
        TArray<int32>& MaterialsArr = OwnedMaterialsArr[si];
        MaterialsArr.Append(Materials.data(), (int32)Materials.size());
        flynrt::FMeshVertexView View;
        View.Position = reinterpret_cast<const FVector3f*>(Positions.data());
        View.Normal = reinterpret_cast<const FVector3f*>(Normals.data());
        View.UVs = reinterpret_cast<const FVector2f*>(UVs.data());
        View.Wind = HasWind ? Winds.data() : nullptr;
        View.Num = NumVerts;

        FBounds3f VertexBounds;
        for (uint32 v = 0; v < NumVerts; v++)
            VertexBounds += View.Position[v];

        
        DAG.AddMesh(View, IndexesArr, MaterialsArr, VertexBounds,
            flynrt::FVertexFormat{ /*NumTexCoords=*/1, /*NumBoneInfluences=*/0, false, false, false });
    }

    const uint32 bLerpUVs = In.U32();
    const float MaxEdgeLengthFactor = In.F32();
    DAG.Settings.bLerpUVs = bLerpUVs != 0;
    DAG.Settings.MaxEdgeLengthFactor = MaxEdgeLengthFactor;

    DAG.Build();

    /* ---- UE NaniteEncode.cpp:1425-1458 的 Encode 前处理（此前缺失，2026-12-05 补）----
     * 顺序与 UE 一致：Sanitize 顶点数据 → 剔除退化三角形 → 按材质区间重排 →
     * ConstrainClusters（FIFO 尾随窗口 32 的三角形重排 / 顶点重编号与复制；> 256 顶点的簇一分为二）
     * → VerifyClusterConstraints。光栅器的簇内顶点缓存依赖 Constrain 的尾随窗口性质。 */
    flynrt::SanitizeVertexData(DAG.Clusters);
    {
        uint32 Before = 0;
        for (const flynrt::FCluster& C : DAG.Clusters) Before += C.NumTris;
        flynrt::RemoveDegenerateTriangles(DAG.Clusters);
        uint32 After = 0;
        for (const flynrt::FCluster& C : DAG.Clusters) After += C.NumTris;
        fprintf(stderr, "[nanite-encode] RemoveDegenerateTriangles: %u -> %u triangles (-%u)\n", Before, After, Before - After);
    }
    flynrt::BuildMaterialRanges(DAG.Clusters);
    flynrt::ConstrainClusters(DAG.Groups, DAG.Clusters);
    flynrt::VerifyClusterConstraints(DAG.Clusters);

    /* ---- 输出 ----
     * 顶点块恒定 16 f32/顶点（[pos3, normal3, uv2, wind8]，TS 侧无条件按 16 解析）：
     * 有风资产 = 簇内原生 16 f32 直写（wind 为穿透原值）；无风资产簇内仍是 8 f32
     * （旧格式零行为变化），逐顶点补 8 个 0 f32 风通道。 */
    Out.U32((uint32)DAG.Clusters.size());
    for (const flynrt::FCluster& C : DAG.Clusters)
    {
        Out.U32(C.Verts.Num());
        const uint32 VertFloats = C.Verts.GetVertSize();
        for (uint32 v = 0; v < (uint32)C.Verts.Num(); v++)
        {
            Out.Bytes(C.Verts.Array.data() + (size_t)v * VertFloats, (size_t)VertFloats * 4);
            if (VertFloats == 8)
            {
                static const float ZeroWind[8] = { 0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f };
                Out.Bytes(ZeroWind, sizeof(ZeroWind));
            }
        }
        Out.U32((uint32)C.Indexes.size());
        Out.Bytes(C.Indexes.data(), C.Indexes.size() * 4);
        for (int32 M : C.MaterialIndexes) Out.I32(M & 0xffffff);
        Out.I32(C.MipLevel);
        Out.U32(C.GeneratingGroupIndex);
        Out.U32(C.GroupIndex);
        Out.U32(C.SectionIndex);
        Out.U64(C.GUID);
        Out.F32(C.Bounds.Min.X); Out.F32(C.Bounds.Min.Y); Out.F32(C.Bounds.Min.Z);
        Out.F32(C.Bounds.Max.X); Out.F32(C.Bounds.Max.Y); Out.F32(C.Bounds.Max.Z);
        Out.F32(C.SphereBounds.Center.X); Out.F32(C.SphereBounds.Center.Y); Out.F32(C.SphereBounds.Center.Z);
        Out.F32(C.SphereBounds.W);
        Out.F32(C.LODBounds.Center.X); Out.F32(C.LODBounds.Center.Y); Out.F32(C.LODBounds.Center.Z);
        Out.F32(C.LODBounds.W);
        Out.F32(C.LODError);
        Out.F32(C.EdgeLength);
        Out.F32(C.SurfaceArea);
    }

    Out.U32((uint32)DAG.Groups.size());
    for (const flynrt::FClusterGroup& G : DAG.Groups)
    {
        Out.U32((uint32)G.Children.size());
        for (const flynrt::FClusterRef& Ref : G.Children) Out.U32(Ref.ClusterIndex);
        Out.U32((uint32)G.Parents.size());
        for (uint32 P : G.Parents) Out.U32(P);
        Out.F32(G.LODBounds.Center.X); Out.F32(G.LODBounds.Center.Y); Out.F32(G.LODBounds.Center.Z);
        Out.F32(G.LODBounds.W);
        Out.F32(G.ParentLODError);
        Out.U32(G.MipLevel);
        Out.U32(G.bRoot ? 1u : 0u);
    }

    Out.F32(DAG.TotalBounds.Min.X); Out.F32(DAG.TotalBounds.Min.Y); Out.F32(DAG.TotalBounds.Min.Z);
    Out.F32(DAG.TotalBounds.Max.X); Out.F32(DAG.TotalBounds.Max.Y); Out.F32(DAG.TotalBounds.Max.Z);
    Out.F32(DAG.SurfaceArea);

    FILE* OutFile = fopen(argv[2], "wb");
    if (!OutFile) { fprintf(stderr, "cannot open %s\n", argv[2]); return 1; }
    if (fwrite(Out.Buf.data(), 1, Out.Buf.size(), OutFile) != Out.Buf.size()) { fprintf(stderr, "write failed\n"); return 1; }
    fclose(OutFile);

    fprintf(stderr, "[nanite-dag] clusters=%d groups=%d\n", (int)DAG.Clusters.size(), (int)DAG.Groups.size());

    // 诊断：组 LOD 球对子簇的包含性复核
    int ContainFails = 0;
    for (size_t gi = 0; gi < DAG.Groups.size(); gi++)
    {
        const flynrt::FClusterGroup& G = DAG.Groups[gi];
        for (flynrt::FClusterRef Child : G.Children)
        {
            const flynrt::FCluster& C = DAG.Clusters[Child.ClusterIndex];
            FVector3f D = C.LODBounds.Center - G.LODBounds.Center;
            float Off = D.Size();
            if (Off + C.LODBounds.W > G.LODBounds.W + 1e-4f && ContainFails < 5)
            {
                fprintf(stderr, "[contain] g=%zu child=%u child_r=%f off=%f group_r=%f group_nchildren=%d\n",
                    gi, Child.ClusterIndex, C.LODBounds.W, Off, G.LODBounds.W, (int32)G.Children.Num());
                ContainFails++;
            }
        }
    }
    fprintf(stderr, "[contain] total fails=%d\n", ContainFails);
    return 0;
}
