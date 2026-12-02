/* Range.h —— FRange 最小面（GraphPartitioner 用） */
#pragma once

#include "CoreTypes.h"

struct FRange
{
    int32 Begin = 0;
    int32 End = 0;

    FRange() = default;
    FRange(int32 InBegin, int32 InEnd) : Begin(InBegin), End(InEnd) {}
    int32 Num() const { return End - Begin; }

    bool operator<(const FRange& Other) const { return Begin < Other.Begin; }
};
