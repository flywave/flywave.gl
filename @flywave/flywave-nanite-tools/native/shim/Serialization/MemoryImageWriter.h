/* MemoryImageWriter.h —— shim：冻结镜像路径（SupportsFreezeMemoryImage=false）不实例化，
 * 但 WriteMemoryImage 成员函数体仍需解析：提供带 WriteBytes 的完整类 + 布局描述所需符号 */
#pragma once
#include "CoreTypes.h"
#include <cstdint>

class FMemoryImageWriter
{
public:
    void WriteBytes(uint64 /*Value*/) const {}
    void WriteBytes(uint32 /*Value*/) const {}
    void WriteCompressedSize(uint32 /*Value*/) const {}
};

class FMemoryUnfreezeContent;

struct FTypeLayoutDesc
{
    const char* Name = "shim";
};

struct FPlatformTypeLayoutParameters
{
    uint32 MaxFieldAlignment = 8;
    uint32 SizeDefaults8 = 0;
    uint32 PointerSize = 8;
};
struct FSHA1;

inline uint32 AppendHashForNameAndSize(const char* /*Name*/, size_t /*Size*/, FSHA1& /*Hasher*/) { return 0; }

template< typename T >
inline const FTypeLayoutDesc& StaticGetTypeLayoutDesc()
{
    static FTypeLayoutDesc Desc;
    return Desc;
}

#define DECLARE_TEMPLATE_INTRINSIC_TYPE_LAYOUT(...)
