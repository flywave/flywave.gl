/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Port of the UE 5.8.4 double-float (DF) types used to ship a pre-view translation to the GPU.
 *
 * Source: Engine/Source/Runtime/Core/Public/Math/DoubleFloat.h:10-110
 *
 * FDFScalar splits a double into two float32s (`High + Low`), the representation that
 * `FVirtualShadowMapProjectionShaderData::PreViewTranslationHigh/Low` uses.
 */

import { type Vector } from "./Vector";

/**
 * FDFScalar (DoubleFloat.h:14-27).
 *
 * `High = static_cast<float>(In); Low = static_cast<float>(In - High);` — the subtraction is done in
 * double, both stores round to float32, which is `Math.fround` in JS.
 */
export class FDFScalar {
    public High: number;
    public Low: number;

    constructor(In: number) {
        this.High = Math.fround(In);
        this.Low = Math.fround(In - this.High);
    }

    public getDouble(): number {
        return this.High + this.Low;
    }
}

/** FDFVector3 (DoubleFloat.h:74-110) with `High`/`Low` as FVector3f. */
export class FDFVector3 {
    public High: Vector;
    public Low: Vector;

    constructor(In: Vector);
    constructor(High: Vector, Low: Vector);
    constructor(InOrHigh: Vector, Low?: Vector) {
        if (Low === undefined) {
            const X = new FDFScalar(InOrHigh.X);
            const Y = new FDFScalar(InOrHigh.Y);
            const Z = new FDFScalar(InOrHigh.Z);
            this.High = { X: X.High, Y: Y.High, Z: Z.High };
            this.Low = { X: X.Low, Y: Y.Low, Z: Z.Low };
        } else {
            this.High = { ...InOrHigh };
            this.Low = { ...Low };
        }
    }

    public getVector3d(): Vector {
        return {
            X: this.High.X + this.Low.X,
            Y: this.High.Y + this.Low.Y,
            Z: this.High.Z + this.Low.Z
        };
    }
}
