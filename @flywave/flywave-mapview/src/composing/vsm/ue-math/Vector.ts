/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Minimal port of the UE 5.8.4 vector types used by the Virtual Shadow Map clipmap math.
 *
 * Source: Engine/Source/Runtime/Core/Public/Math/Vector.h
 *
 * Field names keep the UE `X`/`Y`/`Z` spelling so that expressions can be compared with the C++
 * source line by line. All values are JS doubles, which corresponds to UE's LWC `FVector`
 * (FVector3d) that `FVirtualShadowMapClipmap` uses.
 */

import { UE_SMALL_NUMBER } from "./UnrealMathUtility";

export interface Vector {
    X: number;
    Y: number;
    Z: number;
}

export interface Vector2D {
    X: number;
    Y: number;
}

export interface Vector4 {
    X: number;
    Y: number;
    Z: number;
    W: number;
}

/** FIntPoint */
export interface IntPoint {
    X: number;
    Y: number;
}

/** FInt64Point */
export interface Int64Point {
    X: number;
    Y: number;
}

export const ZeroVector: Vector = { X: 0, Y: 0, Z: 0 };
export const OneVector: Vector = { X: 1, Y: 1, Z: 1 };
export const ZeroVector2D: Vector2D = { X: 0, Y: 0 };

export function makeVector(X: number, Y: number, Z: number): Vector {
    return { X, Y, Z };
}

export function makeVector2D(X: number, Y: number): Vector2D {
    return { X, Y };
}

/** TVector::Size() (Vector.h:1714-1717); Length() just calls Size() (Vector.h:1720-1723). */
export function vectorSize(V: Vector): number {
    return Math.sqrt(V.X * V.X + V.Y * V.Y + V.Z * V.Z);
}

export function vectorLength(V: Vector): number {
    return vectorSize(V);
}

/** TVector::SizeSquared() (Vector.h:1726-1729) */
export function vectorSizeSquared(V: Vector): number {
    return V.X * V.X + V.Y * V.Y + V.Z * V.Z;
}

/**
 * TVector::GetSafeNormal(Tolerance=UE_SMALL_NUMBER, ResultIfZero=ZeroVector)
 * (Vector.h:2058-2073)
 *
 * Note: FMath::InvSqrt is not part of the local UE checkout (it lives in the platform math
 * header); the scalar reference form is 1/sqrt(x), which is what is used here.
 */
export function vectorGetSafeNormal(
    V: Vector,
    tolerance: number = UE_SMALL_NUMBER,
    resultIfZero: Vector = ZeroVector
): Vector {
    const SquareSum = V.X * V.X + V.Y * V.Y + V.Z * V.Z;

    // Not sure if it's safe to add tolerance in there. Might introduce too many errors
    if (SquareSum === 1.0) {
        return { X: V.X, Y: V.Y, Z: V.Z };
    } else if (SquareSum < tolerance) {
        return resultIfZero;
    }
    const Scale = 1.0 / Math.sqrt(SquareSum);
    return makeVector(V.X * Scale, V.Y * Scale, V.Z * Scale);
}

/** TVector operator+ (Vector.h) */
export function vectorAdd(A: Vector, B: Vector): Vector {
    return makeVector(A.X + B.X, A.Y + B.Y, A.Z + B.Z);
}

/** TVector operator- (Vector.h) */
export function vectorSub(A: Vector, B: Vector): Vector {
    return makeVector(A.X - B.X, A.Y - B.Y, A.Z - B.Z);
}

/** TVector operator* (scalar) (Vector.h) */
export function vectorScale(V: Vector, Scale: number): Vector {
    return makeVector(V.X * Scale, V.Y * Scale, V.Z * Scale);
}

/** operator- (unary) (Vector.h) */
export function vectorNegate(V: Vector): Vector {
    return makeVector(-V.X, -V.Y, -V.Z);
}

/** TVector operator| (dot product) (Vector.h) */
export function vectorDot(A: Vector, B: Vector): number {
    return A.X * B.X + A.Y * B.Y + A.Z * B.Z;
}
