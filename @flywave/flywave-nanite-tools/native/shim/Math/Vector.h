/* Vector.h —— FVector3f 最小面（UE 语义：^ 叉积、| 点积、分量运算） */
#pragma once

#include "CoreTypes.h"
#include "Math/UnrealMathUtility.h"
#include <cmath>

struct FVector2f;
struct FVector4f;

struct FVector3f
{
    float X, Y, Z;

    FVector3f() : X(0), Y(0), Z(0) {}
    explicit FVector3f(float Scalar) : X(Scalar), Y(Scalar), Z(Scalar) {}
    FVector3f(float InX, float InY, float InZ) : X(InX), Y(InY), Z(InZ) {}

    bool operator==(const FVector3f& V) const { return X == V.X && Y == V.Y && Z == V.Z; }
    bool operator!=(const FVector3f& V) const { return !(*this == V); }
    bool operator<(const FVector3f& V) const
    {
        if (X != V.X) return X < V.X;
        if (Y != V.Y) return Y < V.Y;
        return Z < V.Z;
    }

    FVector3f operator+(const FVector3f& V) const { return FVector3f(X + V.X, Y + V.Y, Z + V.Z); }
    FVector3f operator-(const FVector3f& V) const { return FVector3f(X - V.X, Y - V.Y, Z - V.Z); }
    FVector3f operator*(const FVector3f& V) const { return FVector3f(X * V.X, Y * V.Y, Z * V.Z); }
    FVector3f operator/(const FVector3f& V) const { return FVector3f(X / V.X, Y / V.Y, Z / V.Z); }
    FVector3f operator*(float S) const { return FVector3f(X * S, Y * S, Z * S); }
    FVector3f operator/(float S) const { const float I = 1.0f / S; return FVector3f(X * I, Y * I, Z * I); }
    FVector3f operator-() const { return FVector3f(-X, -Y, -Z); }

    FVector3f& operator+=(const FVector3f& V) { X += V.X; Y += V.Y; Z += V.Z; return *this; }
    FVector3f& operator-=(const FVector3f& V) { X -= V.X; Y -= V.Y; Z -= V.Z; return *this; }
    FVector3f& operator*=(const FVector3f& V) { X *= V.X; Y *= V.Y; Z *= V.Z; return *this; }
    FVector3f& operator*=(float S) { X *= S; Y *= S; Z *= S; return *this; }
    FVector3f& operator/=(float S) { const float I = 1.0f / S; X *= I; Y *= I; Z *= I; return *this; }

    float operator|(const FVector3f& V) const { return X * V.X + Y * V.Y + Z * V.Z; }
    FVector3f operator^(const FVector3f& V) const
    {
        return FVector3f(
            Y * V.Z - Z * V.Y,
            Z * V.X - X * V.Z,
            X * V.Y - Y * V.X
        );
    }

    float SizeSquared() const { return X * X + Y * Y + Z * Z; }
    float Size() const { return std::sqrt(SizeSquared()); }
    float Length() const { return Size(); }

    /* UE FVector::Normalize：返回归一化前长度；长度低于容差归零向量 */
    float Normalize(float Tolerance = SMALL_NUMBER)
    {
        const float SquareSum = SizeSquared();
        if (SquareSum > Tolerance * Tolerance)
        {
            const float Scale = 1.0f / std::sqrt(SquareSum);
            X *= Scale; Y *= Scale; Z *= Scale;
            return SquareSum;
        }
        *this = FVector3f(0.0f, 0.0f, 0.0f);
        return 0.0f;
    }

    static const FVector3f ZeroVector;
    static const FVector3f UpVector;
    static const FVector3f ForwardVector;

    float operator[](int32 I) const { return I == 0 ? X : I == 1 ? Y : Z; }
    float& operator[](int32 I) { return I == 0 ? X : I == 1 ? Y : Z; }
    float GetMax() const { return FMath::Max(X, FMath::Max(Y, Z)); }

    static FVector3f Min(const FVector3f& A, const FVector3f& B)
    {
        return FVector3f(FMath::Min(A.X, B.X), FMath::Min(A.Y, B.Y), FMath::Min(A.Z, B.Z));
    }
    static FVector3f Max(const FVector3f& A, const FVector3f& B)
    {
        return FVector3f(FMath::Max(A.X, B.X), FMath::Max(A.Y, B.Y), FMath::Max(A.Z, B.Z));
    }
    static float DistSquared(const FVector3f& A, const FVector3f& B)
    {
        return (B - A).SizeSquared();
    }
};

inline FVector3f operator*(float S, const FVector3f& V) { return V * S; }

/* UE 全局 Swap */
template< typename T >
inline void Swap(T& A, T& B) { T Tmp = A; A = B; B = Tmp; }
inline const FVector3f FVector3f::ZeroVector = FVector3f(0.0f, 0.0f, 0.0f);

/* UE Core：点到包围盒最近点的平方距离（ComputeSquaredDistanceFromBoxToPoint 同款） */
inline float ComputeSquaredDistanceFromBoxToPoint(
    const FVector3f& BoundsMin, const FVector3f& BoundsMax, const FVector3f& Point)
{
    const float Dx = FMath::Max(FMath::Max(BoundsMin.X - Point.X, 0.0f), Point.X - BoundsMax.X);
    const float Dy = FMath::Max(FMath::Max(BoundsMin.Y - Point.Y, 0.0f), Point.Y - BoundsMax.Y);
    const float Dz = FMath::Max(FMath::Max(BoundsMin.Z - Point.Z, 0.0f), Point.Z - BoundsMax.Z);
    return Dx * Dx + Dy * Dy + Dz * Dz;
}



inline const FVector3f FVector3f::UpVector = FVector3f(0.0f, 0.0f, 1.0f);
inline const FVector3f FVector3f::ForwardVector = FVector3f(1.0f, 0.0f, 0.0f);

/* UE FMath::LerpStable（无 FMA 的标准线性插值） */
inline FVector3f LerpStable(const FVector3f& A, const FVector3f& B, float Alpha)
{
    return FVector3f(
        A.X + Alpha * (B.X - A.X),
        A.Y + Alpha * (B.Y - A.Y),
        A.Z + Alpha * (B.Z - A.Z)
    );
}
