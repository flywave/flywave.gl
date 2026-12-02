/* UnrealMathUtility.h —— FMath 最小面（按简化器实际引用） */
#pragma once

#include "CoreTypes.h"
#include <cmath>
#include <cstring>
#include <algorithm>

struct FMath
{
    template< class A, class B >
    static constexpr auto Min(const A X, const B Y) { return X < Y ? X : Y; }
    template< class A, class B >
    static constexpr auto Max(const A X, const B Y) { return X > Y ? X : Y; }
    template< class T >
    static constexpr T Min3(const T A, const T B, const T C) { return Min(A, Min(B, C)); }
    template< class T >
    static constexpr T Abs(const T A) { return A < (T)0 ? -A : A; }
    template< class T >
    static constexpr T Clamp(const T X, const T MinValue, const T MaxValue)
    {
        return Max(Min(X, MaxValue), MinValue);
    }
    template< class T >
    static constexpr T Square(const T X) { return X * X; }
    template< class T >
    static constexpr T Lerp(const T A, const T B, const float Alpha) { return (T)(A + Alpha * (B - A)); }

    static float Sqrt(float V) { return std::sqrt(V); }
    static bool IsFinite(float V) { return std::isfinite(V); }
    static bool IsFinite(double V) { return std::isfinite(V); }
    static uint32 FloorLog2(uint32 V)
    {
        uint32 Result = 0;
        while (V >>= 1) ++Result;
        return Result;
    }
    static bool IsPowerOfTwo(uint32 V) { return (V & (V - 1)) == 0; }
    static uint32 RoundUpToPowerOfTwo(uint32 V)
    {
        if (V <= 1) return 1;
        uint32 P = 1;
        while (P < V) P <<= 1;
        return P;
    }
    static uint32 DivideAndRoundUp(uint32 A, uint32 B) { return (A + B - 1) / B; }
    static int32 Max3(int32 A, int32 B, int32 C) { return Max(A, Max(B, C)); }
    static int32 RoundToInt(float V) { return (int32)std::lroundf(V); }
    static uint32 MortonCode3(uint32 V)
    {
        uint32 X = V & 0x09249249;
        X = (X | (X >> 2)) & 0x030C30C3;
        X = (X | (X >> 4)) & 0x0300F00F;
        X = (X | (X >> 8)) & 0x030000C3;
        X = (X | (X >> 16)) & 0x000003FF;
        return X;
    }
    static int32 DivideAndRoundNearest(int32 A, int32 B) { return (A + B / 2) / B; }
    static uint32 CountBits(uint64 V)
    {
        uint32 N = 0;
        while (V) { V &= V - 1; ++N; }
        return N;
    }
};
