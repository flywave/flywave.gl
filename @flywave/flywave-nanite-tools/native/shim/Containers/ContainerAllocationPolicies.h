/* ContainerAllocationPolicies.h —— shim：HashTable 冻结内存镜像路径恒 false（if constexpr 丢弃） */
#pragma once
#include "CoreTypes.h"

template< typename Allocator >
struct TAllocatorTraits
{
    static constexpr bool SupportsFreezeMemoryImage = false;
};
