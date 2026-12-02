/* Sphere.h —— FSphere3f 最小面。
 * ConstructFromPoints / ConstructFromSpheres 与 operator+= 逐字取自 UE 5.8.4
 * Core/Private/Math/Sphere.cpp（Ritter 1990）。 */
#pragma once

#include "CoreTypes.h"
#include "Math/Vector.h"
#include "Math/UnrealMathUtility.h"
#include <cmath>

struct FSphere3f
{
    FVector3f Center;
    float W = 0.0f;

    FSphere3f() = default;
    FSphere3f(const FVector3f& InCenter, float InW) : Center(InCenter), W(InW) {}

    // [ Ritter 1990, "An Efficient Bounding Sphere" ] —— UE Sphere.cpp ConstructFromPoints
    FSphere3f(const FVector3f* Points, int32 Count)
    {
        // Min/max points of AABB
        int32 MinIndex[3] = { 0, 0, 0 };
        int32 MaxIndex[3] = { 0, 0, 0 };

        for (int i = 0; i < Count; i++)
        {
            for (int k = 0; k < 3; k++)
            {
                MinIndex[k] = Points[i][k] < Points[MinIndex[k]][k] ? i : MinIndex[k];
                MaxIndex[k] = Points[i][k] > Points[MaxIndex[k]][k] ? i : MaxIndex[k];
            }
        }

        float LargestDistSqr = 0.0f;
        int32 LargestAxis = 0;
        for (int k = 0; k < 3; k++)
        {
            FVector3f PointMin = Points[MinIndex[k]];
            FVector3f PointMax = Points[MaxIndex[k]];

            float DistSqr = (PointMax - PointMin).SizeSquared();
            if (DistSqr > LargestDistSqr)
            {
                LargestDistSqr = DistSqr;
                LargestAxis = k;
            }
        }

        FVector3f PointMin = Points[MinIndex[LargestAxis]];
        FVector3f PointMax = Points[MaxIndex[LargestAxis]];

        Center = 0.5f * (PointMin + PointMax);
        W = 0.5f * FMath::Sqrt(LargestDistSqr);
        float WSqr = W * W;

        // Adjust to fit all points
        for (int i = 0; i < Count; i++)
        {
            float DistSqr = (Points[i] - Center).SizeSquared();

            if (DistSqr > WSqr)
            {
                float Dist = FMath::Sqrt(DistSqr);
                float t = 0.5f + 0.5f * (W / Dist);

                Center = LerpStable(Points[i], Center, t); //（UE 原文 FMath::LerpStable；shim 为自由函数）
                W = 0.5f * (W + Dist);
            }
        }
    }

    // UE Sphere.cpp ConstructFromSpheres
    FSphere3f(const FSphere3f* Spheres, int32 Count)
    {
        int32 MinIndex[3] = { 0, 0, 0 };
        int32 MaxIndex[3] = { 0, 0, 0 };

        for (int i = 0; i < Count; i++)
        {
            for (int k = 0; k < 3; k++)
            {
                MinIndex[k] = Spheres[i].Center[k] - Spheres[i].W < Spheres[MinIndex[k]].Center[k] - Spheres[MinIndex[k]].W ? i : MinIndex[k];
                MaxIndex[k] = Spheres[i].Center[k] + Spheres[i].W > Spheres[MaxIndex[k]].Center[k] + Spheres[MaxIndex[k]].W ? i : MaxIndex[k];
            }
        }

        float LargestDist = 0.0f;
        int32 LargestAxis = 0;
        for (int k = 0; k < 3; k++)
        {
            FSphere3f SphereMin = Spheres[MinIndex[k]];
            FSphere3f SphereMax = Spheres[MaxIndex[k]];

            float Dist = (SphereMax.Center - SphereMin.Center).Size() + SphereMin.W + SphereMax.W;
            if (Dist > LargestDist)
            {
                LargestDist = Dist;
                LargestAxis = k;
            }
        }

        *this = Spheres[MinIndex[LargestAxis]];
        *this += Spheres[MaxIndex[LargestAxis]];

        for (int i = 0; i < Count; i++)
        {
            *this += Spheres[i];
        }
    }

    // UE TSphere::operator+=（Sphere.h:325-362 逐字）
    FSphere3f& operator+=(const FSphere3f& Other)
    {
        if (W == 0.0f)
        {
            *this = Other;
            return *this;
        }

        FVector3f ToOther = Other.Center - Center;
        float DistSqr = ToOther.SizeSquared();

        if (FMath::Square(W - Other.W) + KINDA_SMALL_NUMBER >= DistSqr)
        {
            // Pick the smaller
            if (W < Other.W)
            {
                *this = Other;
            }
        }
        else
        {
            float Dist = FMath::Sqrt(DistSqr);

            FSphere3f NewSphere;
            NewSphere.W = (Dist + Other.W + W) * 0.5f;
            NewSphere.Center = Center;

            if (Dist > UE_SMALL_NUMBER)
            {
                NewSphere.Center += ToOther * ((NewSphere.W - W) / Dist);
            }

            *this = NewSphere;
        }

        return *this;
    }
};
