/* UnrealMemory.h —— FMemory 最小面 */
#pragma once

#include "CoreTypes.h"
#include <cstring>
#include <cstdlib>

struct FMemory
{
    static void* Memcpy(void* Dest, const void* Src, SIZE_T Count) { return std::memcpy(Dest, Src, Count); }
    template< typename T >
    static void Memcpy(T& Dest, const T& Src) { std::memcpy(&Dest, &Src, sizeof(T)); }
    static void* Memset(void* Dest, uint8 Value, SIZE_T Count) { return std::memset(Dest, Value, Count); }
    static void* Memzero(void* Dest, SIZE_T Count) { return std::memset(Dest, 0, Count); }
    static void* Realloc(void* Original, SIZE_T Size, uint32 Alignment = 0)
    {
        (void)Alignment;
        if (Size == 0) { std::free(Original); return nullptr; }
        return std::realloc(Original, Size);
    }
    static void Free(void* Original) { std::free(Original); }
    static void Memswap(void* A, void* B, SIZE_T Size)
    {
        uint8* a = (uint8*)A; uint8* b = (uint8*)B;
        while (Size--) { uint8 t = *a; *a++ = *b; *b++ = t; }
    }
};
