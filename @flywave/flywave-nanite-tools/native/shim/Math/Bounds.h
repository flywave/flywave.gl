/* Bounds.h —— FBounds3f 最小面（UE 语义：+= 合并、GetSize 分量） */
#pragma once

#include "CoreTypes.h"
#include "Math/Vector.h"
#include <cmath>

struct FBounds3f
{
    FVector3f Min;
    FVector3f Max;

    FBounds3f()
        : Min(MAX_flt, MAX_flt, MAX_flt)
        , Max(-MAX_flt, -MAX_flt, -MAX_flt)
    {}
    FBounds3f(const FVector3f& InMin, const FVector3f& InMax) : Min(InMin), Max(InMax) {}

    FBounds3f& operator+=(const FVector3f& V)
    {
        Min = FVector3f::Min(Min, V);
        Max = FVector3f::Max(Max, V);
        return *this;
    }
    FBounds3f& operator+=(const FBounds3f& B)
    {
        Min = FVector3f::Min(Min, B.Min);
        Max = FVector3f::Max(Max, B.Max);
        return *this;
    }
    FVector3f GetSize() const { return Max - Min; }
    FVector3f GetCenter() const { return (Min + Max) * 0.5f; }
    bool IsValid() const { return Min.X <= Max.X && Min.Y <= Max.Y && Min.Z <= Max.Z; }
};
