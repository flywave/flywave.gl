/* ParallelFor.h —— shim：单线程串行执行（结果与并行一致；本工具追求确定性输出） */
#pragma once

#include "CoreTypes.h"

enum EParallelForFlags
{
    EParallelForFlags_None = 0,
    EParallelForFlags_Unbalanced = 1
};

template< typename FunctionType >
inline void ParallelFor(const wchar_t* /*Name*/, int32 Num, int32 BatchSize, FunctionType Body, int32 Flags = 0)
{
    (void)BatchSize; (void)Flags;
    for (int32 i = 0; i < Num; i++)
    {
        Body(i);
    }
}

template< typename FunctionType >
inline void ParallelFor(int32 Num, FunctionType Body)
{
    for (int32 i = 0; i < Num; i++)
    {
        Body(i);
    }
}
