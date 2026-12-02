/* Vector4.h —— FVector4f 最小面 */
#pragma once

#include "CoreTypes.h"
#include "Math/Vector.h"
#include <cmath>

struct FVector4f
{
    float X, Y, Z, W;

    FVector4f() : X(0), Y(0), Z(0), W(0) {}
    FVector4f(float InX, float InY, float InZ, float InW) : X(InX), Y(InY), Z(InZ), W(InW) {}
    FVector4f(const FVector3f& V, float InW) : X(V.X), Y(V.Y), Z(V.Z), W(InW) {}

    operator FVector3f() const { return FVector3f(X, Y, Z); }

    bool operator==(const FVector4f& V) const { return X == V.X && Y == V.Y && Z == V.Z && W == V.W; }
    bool operator!=(const FVector4f& V) const { return !(*this == V); }

    FVector4f& operator+=(const FVector4f& V) { X += V.X; Y += V.Y; Z += V.Z; W += V.W; return *this; }
    FVector4f& operator*=(float S) { X *= S; Y *= S; Z *= S; W *= S; return *this; }
    FVector4f operator*(float S) const { return FVector4f(X * S, Y * S, Z * S, W * S); }

    float SizeSquared() const { return X * X + Y * Y + Z * Z + W * W; }
};
