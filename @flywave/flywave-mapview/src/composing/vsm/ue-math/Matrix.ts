/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Minimal port of UE 5.8.4 `TMatrix<T>` (LWC `FMatrix` == FMatrix44d) plus the matrix factories that
 * the Virtual Shadow Map clipmap uses.
 *
 * Sources:
 *   Engine/Source/Runtime/Core/Public/Math/Matrix.h
 *   Engine/Source/Runtime/Core/Public/Math/Matrix.inl
 *   Engine/Source/Runtime/Core/Private/Math/UnrealMath.cpp  (FMath::MatrixInverse, double overload)
 *   Engine/Source/Runtime/Core/Private/Math/UnrealMathSSE.cpp (VectorMatrixMultiply, double overload)
 *   Engine/Source/Runtime/Core/Public/Math/ScaleMatrix.h
 *   Engine/Source/Runtime/Core/Public/Math/TranslationMatrix.h
 *
 * Convention: UE stores a 4x4 as four rows and transforms row vectors (`v * M`). `M[row][col]` is
 * kept exactly as in the C++ source so expressions can be diffed.
 */

import { fmathIsNearlyZero } from "./UnrealMathUtility";
import { type Vector, type Vector4 } from "./Vector";

/** Row of a plane/vector constructor argument: (X, Y, Z, W). */
export interface Plane {
    X: number;
    Y: number;
    Z: number;
    W: number;
}

export type EAxis = "X" | "Y" | "Z";

export class Matrix {
    /** M[row][column] */
    public readonly M: number[][];

    /** TMatrix(EForceInit) == zero-initialized. */
    constructor(rows?: number[][]) {
        if (rows === undefined) {
            this.M = [
                [0, 0, 0, 0],
                [0, 0, 0, 0],
                [0, 0, 0, 0],
                [0, 0, 0, 0]
            ];
        } else {
            this.M = rows.map(row => row.slice(0, 4));
        }
    }

    /** TMatrix(const TPlane<T>& InX, const TPlane<T>& InY, const TPlane<T>& InZ, const TPlane<T>& InW) (Matrix.inl:27-35) */
    public static fromPlanes(InX: Plane, InY: Plane, InZ: Plane, InW: Plane): Matrix {
        return new Matrix([
            [InX.X, InX.Y, InX.Z, InX.W],
            [InY.X, InY.Y, InY.Z, InY.W],
            [InZ.X, InZ.Y, InZ.Z, InZ.W],
            [InW.X, InW.Y, InW.Z, InW.W]
        ]);
    }

    /** TMatrix(const TVector<T>& InX, ... InW) (Matrix.inl:37-46); W row gets (0,0,0,1). */
    public static fromVectors(InX: Vector, InY: Vector, InZ: Vector, InW: Vector): Matrix {
        return new Matrix([
            [InX.X, InX.Y, InX.Z, 0.0],
            [InY.X, InY.Y, InY.Z, 0.0],
            [InZ.X, InZ.Y, InZ.Z, 0.0],
            [InW.X, InW.Y, InW.Z, 1.0]
        ]);
    }

    /** TMatrix::SetIdentity (Matrix.inl:48-54) */
    public static identity(): Matrix {
        return new Matrix([
            [1, 0, 0, 0],
            [0, 1, 0, 0],
            [0, 0, 1, 0],
            [0, 0, 0, 1]
        ]);
    }

    public clone(): Matrix {
        return new Matrix(this.M);
    }

    /**
     * TMatrix::operator* (Matrix.inl:66-72) -> VectorMatrixMultiply (UnrealMathSSE.cpp:101-...).
     * (A * B)[i][j] = sum_k A[i][k] * B[k][j].
     */
    public multiply(Other: Matrix): Matrix {
        const A = this.M;
        const B = Other.M;
        const Result: number[][] = [];
        for (let i = 0; i < 4; i++) {
            const Row: number[] = [0, 0, 0, 0];
            for (let j = 0; j < 4; j++) {
                Row[j] =
                    A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j] + A[i][3] * B[3][j];
            }
            Result.push(Row);
        }
        return new Matrix(Result);
    }

    /** TMatrix::GetTransposed (Matrix.inl:221-...) */
    public getTransposed(): Matrix {
        const M = this.M;
        return new Matrix([
            [M[0][0], M[1][0], M[2][0], M[3][0]],
            [M[0][1], M[1][1], M[2][1], M[3][1]],
            [M[0][2], M[1][2], M[2][2], M[3][2]],
            [M[0][3], M[1][3], M[2][3], M[3][3]]
        ]);
    }

    /** TMatrix::GetOrigin (Matrix.inl:640-643) */
    public getOrigin(): Vector {
        return { X: this.M[3][0], Y: this.M[3][1], Z: this.M[3][2] };
    }

    /** TMatrix::GetColumn (Matrix.inl:739-743) */
    public getColumn(i: number): Vector {
        return { X: this.M[0][i], Y: this.M[1][i], Z: this.M[2][i] };
    }

    /** TMatrix::GetScaledAxis (Matrix.inl:646-...) */
    public getScaledAxis(axis: EAxis): Vector {
        switch (axis) {
            case "X":
                return { X: this.M[0][0], Y: this.M[0][1], Z: this.M[0][2] };
            case "Y":
                return { X: this.M[1][0], Y: this.M[1][1], Z: this.M[1][2] };
            case "Z":
                return { X: this.M[2][0], Y: this.M[2][1], Z: this.M[2][2] };
        }
    }

    /** TMatrix::RemoveTranslation (Matrix.inl:544-551) */
    public removeTranslation(): Matrix {
        const Result = this.clone();
        Result.M[3][0] = 0.0;
        Result.M[3][1] = 0.0;
        Result.M[3][2] = 0.0;
        return Result;
    }

    /**
     * TMatrix::TransformFVector4 (Matrix.inl:170-177) -> VectorTransformVector
     * (UnrealMathFPU.h:1649-1661, double/double overload): row vector times matrix.
     */
    public transformFVector4(P: Vector4): Vector4 {
        const M = this.M;
        return {
            X: P.X * M[0][0] + P.Y * M[1][0] + P.Z * M[2][0] + P.W * M[3][0],
            Y: P.X * M[0][1] + P.Y * M[1][1] + P.Z * M[2][1] + P.W * M[3][1],
            Z: P.X * M[0][2] + P.Y * M[1][2] + P.Z * M[2][2] + P.W * M[3][2],
            W: P.X * M[0][3] + P.Y * M[1][3] + P.Z * M[2][3] + P.W * M[3][3]
        };
    }

    /** TMatrix::TransformPosition (Matrix.inl:184-187) */
    public transformPosition(V: Vector): Vector4 {
        return this.transformFVector4({ X: V.X, Y: V.Y, Z: V.Z, W: 1.0 });
    }

    /** TMatrix::TransformVector (Matrix.inl:204-207) */
    public transformVector(V: Vector): Vector4 {
        return this.transformFVector4({ X: V.X, Y: V.Y, Z: V.Z, W: 0.0 });
    }

    /** TMatrix::InverseTransformPosition (Matrix.inl:191-195) */
    public inverseTransformPosition(V: Vector): Vector4 {
        return this.inverse().transformPosition(V);
    }

    /**
     * TMatrix::Inverse (Matrix.inl:384-401).
     *
     * Returns the identity for a zero-scale matrix and for non-invertible matrices, exactly like
     * UE does.
     */
    public inverse(): Matrix {
        // Check for zero scale matrix to invert
        if (
            fmathIsNearlyZero(this.getScaledAxis("X").X) &&
            fmathIsNearlyZero(this.getScaledAxis("X").Y) &&
            fmathIsNearlyZero(this.getScaledAxis("X").Z) &&
            fmathIsNearlyZero(this.getScaledAxis("Y").X) &&
            fmathIsNearlyZero(this.getScaledAxis("Y").Y) &&
            fmathIsNearlyZero(this.getScaledAxis("Y").Z) &&
            fmathIsNearlyZero(this.getScaledAxis("Z").X) &&
            fmathIsNearlyZero(this.getScaledAxis("Z").Y) &&
            fmathIsNearlyZero(this.getScaledAxis("Z").Z)
        ) {
            // just set to zero - avoids unsafe inverse of zero and duplicates what QNANs were
            // resulting in before (scaling away all children)
            return Matrix.identity();
        }
        return fmathMatrixInverse(this);
    }
}

/**
 * FMath::MatrixInverse(FMatrix44d*, const FMatrix44d*) (UnrealMath.cpp:836-926).
 *
 * Stores the identity and reports failure when the determinant is zero or non-finite.
 */
export function fmathMatrixInverse(SrcMatrix: Matrix): Matrix {
    const M = SrcMatrix.M;
    const Result: number[][] = [
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0]
    ];
    const Tmp: number[][] = [
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0]
    ];
    const Det: number[] = [0, 0, 0, 0];

    Tmp[0][0] = M[2][2] * M[3][3] - M[2][3] * M[3][2];
    Tmp[0][1] = M[1][2] * M[3][3] - M[1][3] * M[3][2];
    Tmp[0][2] = M[1][2] * M[2][3] - M[1][3] * M[2][2];

    Tmp[1][0] = M[2][2] * M[3][3] - M[2][3] * M[3][2];
    Tmp[1][1] = M[0][2] * M[3][3] - M[0][3] * M[3][2];
    Tmp[1][2] = M[0][2] * M[2][3] - M[0][3] * M[2][2];

    Tmp[2][0] = M[1][2] * M[3][3] - M[1][3] * M[3][2];
    Tmp[2][1] = M[0][2] * M[3][3] - M[0][3] * M[3][2];
    Tmp[2][2] = M[0][2] * M[1][3] - M[0][3] * M[1][2];

    Tmp[3][0] = M[1][2] * M[2][3] - M[1][3] * M[2][2];
    Tmp[3][1] = M[0][2] * M[2][3] - M[0][3] * M[2][2];
    Tmp[3][2] = M[0][2] * M[1][3] - M[0][3] * M[1][2];

    Det[0] = M[1][1] * Tmp[0][0] - M[2][1] * Tmp[0][1] + M[3][1] * Tmp[0][2];
    Det[1] = M[0][1] * Tmp[1][0] - M[2][1] * Tmp[1][1] + M[3][1] * Tmp[1][2];
    Det[2] = M[0][1] * Tmp[2][0] - M[1][1] * Tmp[2][1] + M[3][1] * Tmp[2][2];
    Det[3] = M[0][1] * Tmp[3][0] - M[1][1] * Tmp[3][1] + M[2][1] * Tmp[3][2];

    const Determinant = M[0][0] * Det[0] - M[1][0] * Det[1] + M[2][0] * Det[2] - M[3][0] * Det[3];

    if (Determinant === 0.0 || !Number.isFinite(Determinant)) {
        return Matrix.identity();
    }

    const RDet = 1.0 / Determinant;

    Result[0][0] = RDet * Det[0];
    Result[0][1] = -RDet * Det[1];
    Result[0][2] = RDet * Det[2];
    Result[0][3] = -RDet * Det[3];
    Result[1][0] = -RDet * (M[1][0] * Tmp[0][0] - M[2][0] * Tmp[0][1] + M[3][0] * Tmp[0][2]);
    Result[1][1] = RDet * (M[0][0] * Tmp[1][0] - M[2][0] * Tmp[1][1] + M[3][0] * Tmp[1][2]);
    Result[1][2] = -RDet * (M[0][0] * Tmp[2][0] - M[1][0] * Tmp[2][1] + M[3][0] * Tmp[2][2]);
    Result[1][3] = RDet * (M[0][0] * Tmp[3][0] - M[1][0] * Tmp[3][1] + M[2][0] * Tmp[3][2]);
    Result[2][0] =
        RDet *
        (M[1][0] * (M[2][1] * M[3][3] - M[2][3] * M[3][1]) -
            M[2][0] * (M[1][1] * M[3][3] - M[1][3] * M[3][1]) +
            M[3][0] * (M[1][1] * M[2][3] - M[1][3] * M[2][1]));
    Result[2][1] =
        -RDet *
        (M[0][0] * (M[2][1] * M[3][3] - M[2][3] * M[3][1]) -
            M[2][0] * (M[0][1] * M[3][3] - M[0][3] * M[3][1]) +
            M[3][0] * (M[0][1] * M[2][3] - M[0][3] * M[2][1]));
    Result[2][2] =
        RDet *
        (M[0][0] * (M[1][1] * M[3][3] - M[1][3] * M[3][1]) -
            M[1][0] * (M[0][1] * M[3][3] - M[0][3] * M[3][1]) +
            M[3][0] * (M[0][1] * M[1][3] - M[0][3] * M[1][1]));
    Result[2][3] =
        -RDet *
        (M[0][0] * (M[1][1] * M[2][3] - M[1][3] * M[2][1]) -
            M[1][0] * (M[0][1] * M[2][3] - M[0][3] * M[2][1]) +
            M[2][0] * (M[0][1] * M[1][3] - M[0][3] * M[1][1]));
    Result[3][0] =
        -RDet *
        (M[1][0] * (M[2][1] * M[3][2] - M[2][2] * M[3][1]) -
            M[2][0] * (M[1][1] * M[3][2] - M[1][2] * M[3][1]) +
            M[3][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]));
    Result[3][1] =
        RDet *
        (M[0][0] * (M[2][1] * M[3][2] - M[2][2] * M[3][1]) -
            M[2][0] * (M[0][1] * M[3][2] - M[0][2] * M[3][1]) +
            M[3][0] * (M[0][1] * M[2][2] - M[0][2] * M[2][1]));
    Result[3][2] =
        -RDet *
        (M[0][0] * (M[1][1] * M[3][2] - M[1][2] * M[3][1]) -
            M[1][0] * (M[0][1] * M[3][2] - M[0][2] * M[3][1]) +
            M[3][0] * (M[0][1] * M[1][2] - M[0][2] * M[1][1]));
    Result[3][3] =
        RDet *
        (M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) -
            M[1][0] * (M[0][1] * M[2][2] - M[0][2] * M[2][1]) +
            M[2][0] * (M[0][1] * M[1][2] - M[0][2] * M[1][1]));

    return new Matrix(Result);
}

/**
 * TScaleMatrix(const TVector<T>& Scale) (ScaleMatrix.h:70-81).
 *
 * Note: the FMatrix-typed call sites (`FScaleMatrix(FVector(0.5f, -0.5f, 1.0f))`) resolve to the
 * double specialization, whose entries are `T(0.0f)` etc.
 */
export function scaleMatrix(Scale: Vector): Matrix {
    return new Matrix([
        [Scale.X, 0.0, 0.0, 0.0],
        [0.0, Scale.Y, 0.0, 0.0],
        [0.0, 0.0, Scale.Z, 0.0],
        [0.0, 0.0, 0.0, 1.0]
    ]);
}

/** TTranslationMatrix(const TVector<T>& Delta) (TranslationMatrix.h:37-45) */
export function translationMatrix(Delta: Vector): Matrix {
    return new Matrix([
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [Delta.X, Delta.Y, Delta.Z, 1.0]
    ]);
}

/** Redirects TMatrix::TMatrix() default-constructed matrix to an explicit zero matrix. */
export const ZeroMatrix: Matrix = new Matrix();
