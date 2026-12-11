/* CoreTypes.h —— UE Core 类型 shim（仅为 native/ue 下的 UE 原文提供最小编译面）。
 * 算法文件零修改；本目录所有 shim 只提供 UE Core 的最小类型/宏面。 */

#pragma once

#include <cstdint>
#include <cstddef>
#include <cassert>
#include <cfloat>
#include <cstdio>
#include <cstdlib>
#ifndef TEXT
#define TEXT(str) L##str
#endif

typedef uint8_t  uint8;
typedef int8_t   int8;
typedef uint16_t uint16;
typedef int16_t  int16;
typedef uint32_t uint32;
typedef int32_t  int32;
typedef uint64_t uint64;
typedef int64_t  int64;
typedef uintptr_t SIZE_T;
typedef intptr_t  PTRINT;

#define RESTRICT        __restrict
#define FORCEINLINE     inline
#define UE_FORCEINLINE_HINT inline
#define FORCENOINLINE   __attribute__((noinline))
#define CORE_API
#define QUADRICMESHREDUCTION_API

/* ENoInit：UE 禁初始化哨兵类型（TStaticHashTable 未被简化器实例化，仅解析） */
struct ENoInit {};

#define INDEX_NONE      (-1)
#define MAX_flt         FLT_MAX
#define MAX_uint32      0xffffffffu
#define MAX_uint8       0xffu
#define MAX_int32       0x7fffffff
#define SMALL_NUMBER    (1.e-8f)
#define UE_SMALL_NUMBER (1.e-8f)
#define UE_KINDA_SMALL_NUMBER (1.e-4f)
#define KINDA_SMALL_NUMBER (1.e-4f)
#define THRESH_POINTS_ARE_SAME  (0.00001f)
#define THRESH_UVS_ARE_SAME     (0.0009765625f)

/* UE 栈分配宏（MatrixUtil/Quadric 用） */
#include <alloca.h>
#define FMemory_Alloca(SIZE) alloca(SIZE)

/* UE 日志分类（简化器静态定义，shim 为空） */
#define DEFINE_LOG_CATEGORY_STATIC(...)

/* UE FFloat32：浮点位视图（尺寸归一用，字段布局与 IEEE754 单精度一致） */
struct FFloat32
{
    union
    {
        struct
        {
            uint32 Mantissa : 23;
            uint32 Exponent : 8;
            uint32 Sign : 1;
        } Components;
        float FloatValue;
    };

    FFloat32(float InFloatValue = 0.0f) { FloatValue = InFloatValue; }
};

typedef float real_t;

/* UE FPlatformMemory::OnOutOfMemory（CLI 下直接中止） */
[[noreturn]] inline void UE_OnOutOfMemory(uint64 Size, uint32 Alignment)
{
    fprintf(stderr, "Out of memory (%llu bytes, align %u)\n", (unsigned long long)Size, Alignment);
    abort();
}
struct FPlatformMemory
{
    static void OnOutOfMemory(uint64 Size, uint32 Alignment) { UE_OnOutOfMemory(Size, Alignment); }
};
