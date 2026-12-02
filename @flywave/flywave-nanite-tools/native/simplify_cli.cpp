/* Copyright (C) 2025 flywave.gl contributors
 *
 * nanite-uesimplify —— UE FMeshSimplifier 命令行包装（用户裁定：算法零自创，
 * 简化内核逐字移植 UE 5.8.4 MeshSimplifier 模块）。
 *
 * 本文件 = NaniteBuilder/Private/Cluster.cpp 的 FCluster::SimplifyTriangles
 * （Engine/Source/Developer/NaniteBuilder，tag 5.8.4-release，行 911-1120）
 * 的逐行移植外壳，外加批量层 IO（一次进程处理整层全部组，Node 侧每层调一次）。
 * 省略分支（与 Cluster.cpp 对应行）：
 *   - RayTracingFallback 相关 ShrinkVoxelTriangles / ShrinkTriGroupWithMostSurfaceAreaLoss
 *     仅在 FoliageOverOcclusionBias > 0 时启用（ReduceGroup 不传 → nullptr → 跳过）
 *   - PreserveSurfaceArea 仅 ShapePreservation::PreserveArea（默认 None → 跳过）
 *
 * 输入（argv[1]，小端二进制）：
 *   u32 numGroups
 *   u32 numAttributes            // UE Verts.GetVertSize() - 3（本管线 normal3+uv2 = 5）
 *   u32 bLerpUVs                 // DAG.Settings.bLerpUVs
 *   f32 maxEdgeLengthFactor      // DAG.Settings.MaxEdgeLengthFactor（默认 0）
 *   每组 {
 *     u32 numVerts
 *     f32 verts[numVerts * (3 + numAttributes)]   // UE FMeshBuildVertexData 布局 [pos3, attrs...]
 *     u32 numIndexes
 *     u32 indexes[numIndexes]
 *     i32 materialIndexes[numIndexes/3]           // 24 位材质（UV 镜像位由壳内追加）
 *     u32 numExternalCorners
 *     u32 externalCorners[numExternalCorners]     // 组外部边两端顶点号，成对
 *     u32 targetNumTris                           // NumParents * (MaxClusterSize - 2)
 *   }
 *
 * 输出（argv[2]）：
 *   u32 numGroups
 *   每组 {
 *     u32 numVerts
 *     f32 verts[numVerts * (3 + numAttributes)]   // 已按 1/PositionScale 还原
 *     u32 numIndexes
 *     u32 indexes[numIndexes]
 *     i32 materialIndexes[numIndexes/3]           // 已抹 UV 镜像位（& 0xffffff）
 *   }
 *   f32 maxErrors[numGroups]       // Sqrt(MaxErrorSqr) * InvScale，追加在全部组负载后
 */

#include "MeshSimplify.h"
#include "CoreTypes.h"
#include <cstdio>
#include <cstdlib>
#include <cmath>
#include <cstring>
#include <vector>

/* ---------- 二进制 IO（小端、宿主即小端） ---------- */

struct Reader
{
    const uint8* P;
    const uint8* End;

    uint32 U32() { uint32 V; memcpy(&V, P, 4); P += 4; return V; }
    float F32() { float V; memcpy(&V, P, 4); P += 4; return V; }
    void Bytes(void* Dst, size_t N) { memcpy(Dst, P, N); P += N; }
};

struct Writer
{
    std::vector<uint8> Buf;

    void U32(uint32 V) { Buf.insert(Buf.end(), (uint8*)&V, (uint8*)&V + 4); }
    void I32(int32 V) { Buf.insert(Buf.end(), (uint8*)&V, (uint8*)&V + 4); }
    void F32(float V) { Buf.insert(Buf.end(), (uint8*)&V, (uint8*)&V + 4); }
    void Bytes(const void* Src, size_t N) { Buf.insert(Buf.end(), (const uint8*)Src, (const uint8*)Src + N); }
};

/* ---------- FCluster::SimplifyTriangles 逐行移植 ---------- */

static float SimplifyGroup(
    Reader& In,
    Writer& Out,
    uint32 NumAttributes,
    bool bLerpUVs,
    float MaxEdgeLengthFactor
)
{
    const uint32 NumVerts = In.U32();
    std::vector<float> Verts((size_t)NumVerts * (3 + NumAttributes));
    In.Bytes(Verts.data(), Verts.size() * 4);

    const uint32 NumIndexes = In.U32();
    std::vector<uint32> Indexes(NumIndexes);
    In.Bytes(Indexes.data(), NumIndexes * 4);

    const uint32 NumTris = NumIndexes / 3;
    std::vector<int32> MaterialIndexes(NumTris);
    In.Bytes(MaterialIndexes.data(), NumTris * 4);

    const uint32 NumExternalCorners = In.U32();
    std::vector<uint32> ExternalCorners(NumExternalCorners);
    In.Bytes(ExternalCorners.data(), NumExternalCorners * 4);

    const uint32 TargetNumTris = In.U32();

    /* --- Cluster.cpp:914-917 短路：目标不小于当前 → 不简化直接返回（UE 同款） ---
     *   if( ( TargetNumTris >= NumTris && TargetError == 0.0f ) || LimitNumTris >= NumTris )
     *       return 0.0f;
     * （ReduceGroup 路径 TargetError 恒 0、LimitNumTris 传 0，只有前半生效） */
    if( TargetNumTris >= NumTris )
    {
        Out.U32( NumVerts );
        Out.Bytes( Verts.data(), Verts.size() * 4 );
        Out.U32( NumIndexes );
        Out.Bytes( Indexes.data(), NumIndexes * 4 );
        for( uint32 TriIndex = 0; TriIndex < NumTris; TriIndex++ )
        {
            Out.I32( MaterialIndexes[ TriIndex ] & 0xffffff );
        }
        return 0.0f;
    }

    /* --- Cluster.cpp:921-947 UV 面积累计 + 镜像材质位 --- */
    const uint32 MAX_STATIC_TEXCOORDS = 8;
    float UVArea[MAX_STATIC_TEXCOORDS] = { 0.0f };
    const uint32 NumTexCoords = (NumAttributes >= 5) ? 1u : 0u; // 本管线仅 1 套 UV（属性 5 = normal3+uv2）
    if( NumTexCoords > 0 )
    {
        for( uint32 TriIndex = 0; TriIndex < NumTris; TriIndex++ )
        {
            uint32 Index0 = Indexes[ TriIndex * 3 + 0 ];
            uint32 Index1 = Indexes[ TriIndex * 3 + 1 ];
            uint32 Index2 = Indexes[ TriIndex * 3 + 2 ];

            const float* UV0 = &Verts[ (3 + NumAttributes) * Index0 + 3 + 3 ];
            const float* UV1 = &Verts[ (3 + NumAttributes) * Index1 + 3 + 3 ];
            const float* UV2 = &Verts[ (3 + NumAttributes) * Index2 + 3 + 3 ];

            for( uint32 UVIndex = 0; UVIndex < NumTexCoords; UVIndex++ )
            {
                float EdgeUV1x = UV1[0] - UV0[0];
                float EdgeUV1y = UV1[1] - UV0[1];
                float EdgeUV2x = UV2[0] - UV0[0];
                float EdgeUV2y = UV2[1] - UV0[1];
                float SignedArea = 0.5f * ( EdgeUV1x * EdgeUV2y - EdgeUV1y * EdgeUV2x );
                UVArea[ UVIndex ] += FMath::Abs( SignedArea );

                // Force an attribute discontinuity for UV mirroring edges.
                // Quadric could account for this but requires much larger UV weights which raises error on meshes which have no visible issues otherwise.
                MaterialIndexes[ TriIndex ] |= ( SignedArea >= 0.0f ? 1 : 0 ) << ( UVIndex + 24 );
            }
        }
    }

    /* --- Cluster.cpp:949-971 尺寸归一（浮点指数缩放，平均三角形尺寸 → 0.25） --- */
    float SurfaceArea = 0.0f;
    for( uint32 TriIndex = 0; TriIndex < NumTris; TriIndex++ )
    {
        const float* p0 = &Verts[ (3 + NumAttributes) * Indexes[ TriIndex * 3 + 0 ] ];
        const float* p1 = &Verts[ (3 + NumAttributes) * Indexes[ TriIndex * 3 + 1 ] ];
        const float* p2 = &Verts[ (3 + NumAttributes) * Indexes[ TriIndex * 3 + 2 ] ];
        FVector3f e1( p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2] );
        FVector3f e2( p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2] );
        SurfaceArea += ( e1 ^ e2 ).Size() * 0.5f;
    }
    float TriangleSize = FMath::Sqrt( SurfaceArea / (float)NumTris );

    FFloat32 CurrentSize( FMath::Max( TriangleSize, THRESH_POINTS_ARE_SAME ) );
    FFloat32 DesiredSize( 0.25f );
    FFloat32 FloatScale( 1.0f );

    // Lossless scaling by only changing the float exponent.
    int32 Exponent = FMath::Clamp( (int)DesiredSize.Components.Exponent - (int)CurrentSize.Components.Exponent, -126, 127 );
    FloatScale.Components.Exponent = Exponent + 127;    // ExpBias
    float PositionScale = FloatScale.FloatValue;

    for( uint32 i = 0; i < NumVerts; i++ )
    {
        Verts[ (3 + NumAttributes) * i + 0 ] *= PositionScale;
        Verts[ (3 + NumAttributes) * i + 1 ] *= PositionScale;
        Verts[ (3 + NumAttributes) * i + 2 ] *= PositionScale;
    }
    float TargetError = 0.0f;       // ReduceGroup 路径恒 0（SimplifyTriangles 缺省参）
    TargetError *= PositionScale;

    /* --- Cluster.cpp:973-1010 属性权重表（本管线无切线/颜色/骨骼影响，仅 Normal + UV 段） --- */
    std::vector<float> AttributeWeights;
    // Normal
    AttributeWeights.push_back( 1.0f );
    AttributeWeights.push_back( 1.0f );
    AttributeWeights.push_back( 1.0f );

    // Normalize UVWeights
    for( uint32 UVIndex = 0; UVIndex < NumTexCoords; UVIndex++ )
    {
        float UVWeight = 0.0f;
        if( bLerpUVs )
        {
            float TriangleUVSize = FMath::Sqrt( UVArea[UVIndex] / (float)NumTris );
            TriangleUVSize = FMath::Max( TriangleUVSize, THRESH_UVS_ARE_SAME );
            UVWeight =  1.0f / ( 128.0f * TriangleUVSize );
        }
        AttributeWeights.push_back( UVWeight );
        AttributeWeights.push_back( UVWeight );
    }

    /* --- Cluster.cpp:1021-1041 构造简化器 + 锁外边两端位置 --- */
    FMeshSimplifier Simplifier( Verts.data(), NumVerts, Indexes.data(), NumIndexes, MaterialIndexes.data(), NumAttributes );

    for( uint32 ExternalIndex = 0; ExternalIndex < NumExternalCorners; ExternalIndex += 2 )
    {
        uint32 VertIndex0 = ExternalCorners[ ExternalIndex ];
        uint32 VertIndex1 = ExternalCorners[ ExternalIndex + 1 ];

        const FVector3f& Position0 = *reinterpret_cast< const FVector3f* >( &Verts[ (3 + NumAttributes) * VertIndex0 ] );
        const FVector3f& Position1 = *reinterpret_cast< const FVector3f* >( &Verts[ (3 + NumAttributes) * VertIndex1 ] );

        Simplifier.LockPosition( Position0 );
        Simplifier.LockPosition( Position1 );
    }

    /* --- Cluster.cpp:1042-1049 简化调用 --- */
    Simplifier.SetAttributeWeights( AttributeWeights.data() );
    Simplifier.SetEdgeWeight( 2.0f );
    Simplifier.SetMaxEdgeLengthFactor( MaxEdgeLengthFactor );

    float MaxErrorSqr = Simplifier.Simplify(
        NumVerts, TargetNumTris, FMath::Square( TargetError ),
        0, 0, MAX_flt );

    check( Simplifier.GetRemainingNumVerts() > 0 );
    check( Simplifier.GetRemainingNumTris() > 0 );

    /* --- Cluster.cpp:1103-1109 Compact + UV 镜像位抹除 --- */
    Simplifier.Compact();

    const uint32 RemainingNumVerts = Simplifier.GetRemainingNumVerts();
    const uint32 RemainingNumTris = Simplifier.GetRemainingNumTris();

    /* --- Cluster.cpp:1113-1120 还原缩放 + 返回误差 --- */
    const float InvScale = 1.0f / PositionScale;
    for( uint32 i = 0; i < RemainingNumVerts; i++ )
    {
        Verts[ (3 + NumAttributes) * i + 0 ] *= InvScale;
        Verts[ (3 + NumAttributes) * i + 1 ] *= InvScale;
        Verts[ (3 + NumAttributes) * i + 2 ] *= InvScale;
    }

    for( uint32 TriIndex = 0; TriIndex < RemainingNumTris; TriIndex++ )
    {
        // Remove UV mirroring bits
        MaterialIndexes[ TriIndex ] &= 0xffffff;
    }

    /* 落盘（还原后的顶点 + 压缩后的索引 + 材质表） */
    Out.U32( RemainingNumVerts );
    Out.Bytes( Verts.data(), (size_t)RemainingNumVerts * (3 + NumAttributes) * 4 );
    Out.U32( RemainingNumTris * 3 );
    Out.Bytes( Indexes.data(), (size_t)RemainingNumTris * 3 * 4 );
    for( uint32 TriIndex = 0; TriIndex < RemainingNumTris; TriIndex++ )
    {
        Out.I32( MaterialIndexes[ TriIndex ] );
    }

    return FMath::Sqrt( MaxErrorSqr ) * InvScale;
}

int main( int argc, char** argv )
{
    if( argc != 3 )
    {
        fprintf( stderr, "usage: uesimplify <in.bin> <out.bin>\n" );
        return 2;
    }

    FILE* InFile = fopen( argv[1], "rb" );
    if( !InFile ) { fprintf( stderr, "cannot open %s\n", argv[1] ); return 1; }
    fseek( InFile, 0, SEEK_END );
    long Size = ftell( InFile );
    fseek( InFile, 0, SEEK_SET );
    std::vector<uint8> InBuf( Size );
    if( Size > 0 && fread( InBuf.data(), 1, Size, InFile ) != (size_t)Size ) { fprintf( stderr, "read failed\n" ); return 1; }
    fclose( InFile );

    Reader In{ InBuf.data(), InBuf.data() + InBuf.size() };
    Writer Out;

    const uint32 NumGroups = In.U32();
    const uint32 NumAttributes = In.U32();
    const uint32 bLerpUVs = In.U32();
    const float MaxEdgeLengthFactor = In.F32();

    Out.U32( NumGroups );

    std::vector<float> GroupErrors( NumGroups );
    for( uint32 GroupIndex = 0; GroupIndex < NumGroups; GroupIndex++ )
    {
        GroupErrors[ GroupIndex ] = SimplifyGroup( In, Out, NumAttributes, bLerpUVs != 0, MaxEdgeLengthFactor );
    }

    // 每组误差追加在全部组负载之后（Node 侧按组序读取）
    for( uint32 GroupIndex = 0; GroupIndex < NumGroups; GroupIndex++ )
    {
        Out.F32( GroupErrors[ GroupIndex ] );
    }

    FILE* OutFile = fopen( argv[2], "wb" );
    if( !OutFile ) { fprintf( stderr, "cannot open %s\n", argv[2] ); return 1; }
    if( fwrite( Out.Buf.data(), 1, Out.Buf.size(), OutFile ) != Out.Buf.size() ) { fprintf( stderr, "write failed\n" ); return 1; }
    fclose( OutFile );

    return 0;
}
