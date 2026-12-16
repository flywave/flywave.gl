/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Port of UE 5.8.4 `TReversedZOrthoMatrix<T>` constructors.
 *
 * Source: Engine/Source/Runtime/Core/Public/Math/OrthoMatrix.h:39-83
 *
 * Note: UE's `TReversedZOrthoMatrix` stores `-ZScale` in M[2][2] and `1 - ZOffset * ZScale` in
 * M[3][2]; the near plane maps to clip z = 1 and the far plane to clip z = 0 (reversed-Z).
 */

import { Matrix } from "./Matrix";

/**
 * TReversedZOrthoMatrix(T Width, T Height, T ZScale, T ZOffset) (OrthoMatrix.h:65-75).
 *
 * The `(Width != 0.0f) ? (1.0f / Width) : 1.0f` guard is kept verbatim (including the `1.0f`
 * fallback).
 */
export function reversedZOrthoMatrix(
    Width: number,
    Height: number,
    ZScale: number,
    ZOffset: number
): Matrix {
    return new Matrix([
        [Width !== 0.0 ? 1.0 / Width : 1.0, 0.0, 0.0, 0.0],
        [0.0, Height !== 0.0 ? 1.0 / Height : 1.0, 0.0, 0.0],
        [0.0, 0.0, -ZScale, 0.0],
        [0.0, 0.0, 1.0 - ZOffset * ZScale, 1.0]
    ]);
}

/** TReversedZOrthoMatrix(T Left, T Right, T Bottom, T Top, T ZScale, T ZOffset) (OrthoMatrix.h:77-83) */
export function reversedZOrthoMatrixLRBT(
    Left: number,
    Right: number,
    Bottom: number,
    Top: number,
    ZScale: number,
    ZOffset: number
): Matrix {
    return new Matrix([
        [1.0 / (Right - Left), 0.0, 0.0, 0.0],
        [0.0, 1.0 / (Top - Bottom), 0.0, 0.0],
        [0.0, 0.0, -ZScale, 0.0],
        [
            (Left + Right) / (Left - Right),
            (Top + Bottom) / (Bottom - Top),
            1.0 - ZOffset * ZScale,
            1.0
        ]
    ]);
}
