/* PlatformAtomics.h —— FPlatformAtomics::InterlockedExchange 最小面 */
#pragma once
#include "CoreTypes.h"

struct FPlatformAtomics
{
    static int32 InterlockedExchange(volatile int32* Dest, int32 Value)
    {
        return __c11_atomic_exchange((_Atomic(int32)*)Dest, Value, __ATOMIC_SEQ_CST);
    }
};
