/* Copyright (C) 2025 flywave.gl contributors */

/**
 * The subset of FMath (UnrealMathUtility.h) that the VSM clipmap math depends on, ported with the
 * exact expressions used by UE (constants included).
 *
 * Source: Engine/Source/Runtime/Core/Public/Math/UnrealMathUtility.h
 */

/**
 * UnrealMathUtility.h:129 `UE_PI (3.1415926535897932f)` — a *float* literal, i.e. the double value
 * 3.1415927410125732. Used by TInverseRotationMatrix (InverseRotationMatrix.h:38-50), which
 * multiplies before dividing; see `inverseRotationMatrix` in Rotator.ts.
 */
export const UE_PI = Math.fround(3.141592653589793);
/** UnrealMathUtility.h:130 `UE_SMALL_NUMBER (1.e-8f)` — float literal. */
export const UE_SMALL_NUMBER = Math.fround(1.0e-8);
/** UnrealMathUtility.h:131 `UE_KINDA_SMALL_NUMBER (1.e-4f)` — float literal. */
export const UE_KINDA_SMALL_NUMBER = Math.fround(1.0e-4);
/** UnrealMathUtility.h:138 `UE_DOUBLE_PI` — true double-precision pi. */
export const UE_DOUBLE_PI = 3.141592653589793;

/** C float.h FLT_MAX, as used by FVector2f defaults and the clipmap DynamicDepthCullRange. */
export const FLT_MAX = 3.4028234663852886e38;

/** FMath::DegreesToRadians(double) (UnrealMathUtility.h:884): `DegVal * (UE_DOUBLE_PI / 180.0)`. */
export function fmathDegreesToRadians(deg: number): number {
    return deg * (UE_DOUBLE_PI / 180.0);
}

/** FMath::RadiansToDegrees(double) (UnrealMathUtility.h:870) */
export function fmathRadiansToDegrees(rad: number): number {
    return rad * (180.0 / UE_DOUBLE_PI);
}

/**
 * FMath::Log2(double) (UnrealMathUtility.h:744-750)
 *
 * Note: this is deliberately `Loge(Value) * 1.4426950408889634` and not `Math.log2`; UE multiplies
 * by the rounded reciprocal constant.
 */
export function fmathLog2(value: number): number {
    const LogToLog2 = 1.4426950408889634; // 1.0 / Loge(2.0);
    return Math.log(value) * LogToLog2;
}

/**
 * FMath::Log2(float) (UnrealMathUtility.h:729-735): the float overload uses the rounded float
 * constant `1.44269502f` and a float `Loge`, so the whole expression stays in float32.
 */
export function fmathLog2Float(value: number): number {
    const LogToLog2 = 1.44269502; // 1.f / Loge(2.f)
    return Math.fround(Math.fround(Math.log(Math.fround(value))) * Math.fround(LogToLog2));
}

/** FMath::Pow (UnrealMathUtility.h) */
export function fmathPow(base: number, exponent: number): number {
    return Math.pow(base, exponent);
}

/** FMath::Fmod (UnrealMathUtility.h); C fmod semantics, identical to the JS remainder operator. */
export function fmathFmod(value: number, divisor: number): number {
    return value % divisor;
}

/** FMath::CeilToDouble (UnrealPlatformMathSSE4.h:56-59) */
export function fmathCeilToDouble(value: number): number {
    return Math.ceil(value);
}

/** FMath::FloorToDouble (UnrealPlatformMathSSE4.h:37-40) */
export function fmathFloorToDouble(value: number): number {
    return Math.floor(value);
}

/**
 * FMath::RoundToDouble (UnrealPlatformMathSSE4.h:47-50): `FloorToDouble(F + 0.5)`.
 *
 * Note: the generic (non-SSE) platform implementation lives in GenericPlatformMath.h, which is not
 * part of the local UE checkout; the SSE4 header that is on disk is the x64 code path.
 */
export function fmathRoundToDouble(value: number): number {
    return fmathFloorToDouble(value + 0.5);
}

/**
 * FMath::RoundToInt64.
 *
 * Note: GenericPlatformMath.h is not on disk. The x64 SSE implementation (UnrealPlatformMathSSE.h:
 * 118-121) is `_mm_cvtsd_si64(F + F + 0.5) >> 1`, which for every value representable here agrees
 * with `floor(F + 0.5)` (the times-2 transform + arithmetic shift reproduces round-half-up); this
 * equality is asserted by the unit tests.
 */
export function fmathRoundToInt64(value: number): number {
    return fmathFloorToDouble(value + 0.5);
}

/** FMath::Abs */
export function fmathAbs(value: number): number {
    return Math.abs(value);
}

/** FMath::Max (UnrealMathUtility.h): `(A >= B) ? A : B` */
export function fmathMax(a: number, b: number): number {
    return a >= b ? a : b;
}

/** FMath::Min (UnrealMathUtility.h): `(A <= B) ? A : B` */
export function fmathMin(a: number, b: number): number {
    return a <= b ? a : b;
}

/** FMath::Lerp (UnrealMathUtility.h:1121-1126), T = double: `A + Alpha * (B - A)`. */
export function fmathLerp(A: number, B: number, Alpha: number): number {
    return A + Alpha * (B - A);
}

/**
 * FMath::Lerp (UnrealMathUtility.h:1121-1126) with T = float: every operand and intermediate is
 * rounded to float32, left to right: `(float)(A + (float)(Alpha * (float)(B - A)))`.
 */
export function fmathLerpFloat(A: number, B: number, Alpha: number): number {
    const A32 = Math.fround(A);
    const B32 = Math.fround(B);
    const Alpha32 = Math.fround(Alpha);
    return Math.fround(A32 + Math.fround(Alpha32 * Math.fround(B32 - A32)));
}

/** FMath::IsNearlyZero (UnrealMathUtility.h:407-410) */
export function fmathIsNearlyZero(value: number, tolerance: number = UE_SMALL_NUMBER): boolean {
    return Math.abs(value) <= tolerance;
}
