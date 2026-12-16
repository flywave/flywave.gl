/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Minimal port of UE 5.8.4 rotator math used by the VSM clipmap:
 *   - TVector::ToOrientationRotator / TVector::Rotation (UnrealMath.cpp:200-223)
 *   - TRotator::Vector (UnrealMath.cpp:371-...)
 *   - TRotationTranslationMatrix ctor (RotationTranslationMatrix.h:42-96)
 *   - TRotationMatrix ctor (RotationMatrix.h:19-23, via the translation-matrix ctor with a zero
 *     origin)
 *   - TInverseRotationMatrix ctor (InverseRotationMatrix.h:35-61)
 *
 * Angles are in degrees, matching UE. All math is done in double, matching UE's LWC `FVector` /
 * `FMatrix` (FVector3d / FMatrix44d).
 */

import { Matrix } from "./Matrix";
import {
    fmathDegreesToRadians,
    fmathFmod,
    fmathRadiansToDegrees,
    UE_PI
} from "./UnrealMathUtility";
import { type Vector, makeVector } from "./Vector";

export interface Rotator {
    Pitch: number;
    Yaw: number;
    Roll: number;
}

export const ZeroRotator: Rotator = { Pitch: 0, Yaw: 0, Roll: 0 };

/** TVector::ToOrientationRotator (UnrealMath.cpp:200-223); TVector::Rotation() forwards to it. */
export function toOrientationRotator(V: Vector): Rotator {
    const R: Rotator = { Pitch: 0, Yaw: 0, Roll: 0 };

    // Find yaw.
    R.Yaw = fmathRadiansToDegrees(Math.atan2(V.Y, V.X));

    // Find pitch.
    R.Pitch = fmathRadiansToDegrees(Math.atan2(V.Z, Math.sqrt(V.X * V.X + V.Y * V.Y)));

    // Find roll.
    R.Roll = 0;

    return R;
}

/**
 * TRotator::Vector (UnrealMath.cpp:371-...).
 *
 * Note: the NaN diagnostic branch (`ENABLE_NAN_DIAGNOSTIC`) has no numeric effect and is not
 * ported; `FMath::SinCos(&S, &C, X)` is `{ S = sin(X), C = cos(X) }`.
 */
export function rotatorVector(Rot: Rotator): Vector {
    // Remove winding and clamp to [-360, 360]
    const PitchNoWinding = fmathFmod(Rot.Pitch, 360.0);
    const YawNoWinding = fmathFmod(Rot.Yaw, 360.0);

    const SP = Math.sin(fmathDegreesToRadians(PitchNoWinding));
    const CP = Math.cos(fmathDegreesToRadians(PitchNoWinding));
    const SY = Math.sin(fmathDegreesToRadians(YawNoWinding));
    const CY = Math.cos(fmathDegreesToRadians(YawNoWinding));
    return makeVector(CP * CY, CP * SY, SP);
}

/**
 * TRotationTranslationMatrix<T>::TRotationTranslationMatrix(const TRotator<T>& Rot, const
 * TVector<T>& Origin) (RotationTranslationMatrix.h:42-96), scalar (non-vector-intrinsic) path.
 */
export function rotationTranslationMatrix(Rot: Rotator, Origin: Vector): Matrix {
    const SP = Math.sin(fmathDegreesToRadians(Rot.Pitch));
    const CP = Math.cos(fmathDegreesToRadians(Rot.Pitch));
    const SY = Math.sin(fmathDegreesToRadians(Rot.Yaw));
    const CY = Math.cos(fmathDegreesToRadians(Rot.Yaw));
    const SR = Math.sin(fmathDegreesToRadians(Rot.Roll));
    const CR = Math.cos(fmathDegreesToRadians(Rot.Roll));

    return new Matrix([
        [CP * CY, CP * SY, SP, 0.0],
        [SR * SP * CY - CR * SY, SR * SP * SY + CR * CY, -SR * CP, 0.0],
        [-(CR * SP * CY + SR * SY), CY * SR - CR * SP * SY, CR * CP, 0.0],
        [Origin.X, Origin.Y, Origin.Z, 1.0]
    ]);
}

/** TRotationMatrix<T>(const TRotator<T>& Rot) (RotationMatrix.h:19-23) */
export function rotationMatrix(Rot: Rotator): Matrix {
    return rotationTranslationMatrix(Rot, { X: 0, Y: 0, Z: 0 });
}

/**
 * TInverseRotationMatrix<T>::TInverseRotationMatrix(const TRotator<T>& Rot)
 * (InverseRotationMatrix.h:35-61).
 *
 * NOTE: the source writes the angle inline as `Rot.X * UE_PI / 180.f`, i.e. it multiplies by the
 * *float* UE_PI (3.1415927410125732) first and divides afterwards. That is deliberately different
 * from FMath::DegreesToRadians (which is `Deg * (UE_PI / 180.f)` for the template overload and
 * `Deg * (UE_DOUBLE_PI / 180.0)` for the double overload), so the expression is reproduced here
 * with its own association order instead of calling a shared helper.
 *
 * Evaluated in the source order: (Yaw * Pitch) * Roll.
 */
export function inverseRotationMatrix(Rot: Rotator): Matrix {
    const Yaw = (Rot.Yaw * UE_PI) / 180.0;
    const Pitch = (Rot.Pitch * UE_PI) / 180.0;
    const Roll = (Rot.Roll * UE_PI) / 180.0;

    const YawMatrix = new Matrix([
        [Math.cos(Yaw), -Math.sin(Yaw), 0.0, 0.0],
        [Math.sin(Yaw), Math.cos(Yaw), 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [0.0, 0.0, 0.0, 1.0]
    ]);
    const PitchMatrix = new Matrix([
        [Math.cos(Pitch), 0.0, -Math.sin(Pitch), 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [Math.sin(Pitch), 0.0, Math.cos(Pitch), 0.0],
        [0.0, 0.0, 0.0, 1.0]
    ]);
    const RollMatrix = new Matrix([
        [1.0, 0.0, 0.0, 0.0],
        [0.0, Math.cos(Roll), Math.sin(Roll), 0.0],
        [0.0, -Math.sin(Roll), Math.cos(Roll), 0.0],
        [0.0, 0.0, 0.0, 1.0]
    ]);

    return YawMatrix.multiply(PitchMatrix).multiply(RollMatrix);
}
