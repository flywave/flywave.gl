/* Vector2D.h —— FVector2f 最小面 */
#pragma once

#include "CoreTypes.h"

struct FVector2f
{
    float X, Y;

    FVector2f() : X(0), Y(0) {}
    explicit FVector2f(float Scalar) : X(Scalar), Y(Scalar) {}
    FVector2f(float InX, float InY) : X(InX), Y(InY) {}

    float operator[](int32 I) const { return I == 0 ? X : Y; }
    float& operator[](int32 I) { return I == 0 ? X : Y; }
    bool operator==(const FVector2f& V) const { return X == V.X && Y == V.Y; }
    bool operator!=(const FVector2f& V) const { return !(*this == V); }
    FVector2f operator-(const FVector2f& V) const { return FVector2f(X - V.X, Y - V.Y); }
    FVector2f operator+(const FVector2f& V) const { return FVector2f(X + V.X, Y + V.Y); }
    FVector2f& operator-=(const FVector2f& V) { X -= V.X; Y -= V.Y; return *this; }
    FVector2f operator*(float S) const { return FVector2f(X * S, Y * S); }
};
