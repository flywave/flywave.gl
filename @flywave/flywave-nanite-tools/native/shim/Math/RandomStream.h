/* RandomStream.h —— FRandomStream shim：简化器只用 ctor(int32)/GetFraction()，
 * 三段实现逐字取自 UE 5.8.4 Core/Public/Math/RandomStream.h（LCG 常量与位技巧一致） */
#pragma once

#include "CoreTypes.h"

struct FRandomStream
{
private:
    int32 InitialSeed;
    mutable uint32 Seed;

    void MutateSeed() const
    {
        Seed = (Seed * 196314165U) + 907633515U;
    }

public:
    FRandomStream()
        : InitialSeed(0)
        , Seed(0)
    {
    }

    explicit FRandomStream(int32 InSeed)
        : InitialSeed(InSeed)
        , Seed(uint32(InSeed))
    {
    }

    float GetFraction() const
    {
        MutateSeed();

        float Result;

        *(uint32*)&Result = 0x3F800000U | (Seed >> 9);

        return Result - 1.0f;
    }
};
