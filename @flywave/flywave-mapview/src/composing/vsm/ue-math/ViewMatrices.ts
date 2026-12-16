/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Minimal port of UE 5.8.4 `FViewMatrices` (the parts the VSM clipmap reads) and of
 * `FViewMatrices::InvertProjectionMatrix`.
 *
 * Sources:
 *   Engine/Source/Runtime/Engine/Public/SceneView.h:321-330 (FMinimalInitializer),
 *                                                       :449-581 (accessors),
 *                                                       :799-848 (InvertProjectionMatrix)
 *   Engine/Source/Runtime/Engine/Private/SceneView.cpp:666-758 (FViewMatrices::Init)
 *
 * Deferred (header not available or out of scope for phase 1):
 *   - AdjustProjectionMatrixForRHI: its declaration is not part of the local checkout; the
 *     projection matrix is taken as already RHI-adjusted (identity adjustment).
 *   - ScreenToClipMatrix / stereo / first-person / HMD / Overridden* matrices / ScreenScale /
 *     PerProjectionDepthThicknessScale: not read by the clipmap.
 */

import { Matrix, translationMatrix } from "./Matrix";
import { fmathIsNearlyZero } from "./UnrealMathUtility";
import { type Vector, type Vector2D, ZeroVector } from "./Vector";

/** FMinimalInitializer (SceneView.h:321-330); the members the clipmap path uses. */
export interface MinimalViewMatricesInitializer {
    ViewRotationMatrix: Matrix;
    ProjectionMatrix: Matrix; // ViewToClip
    ViewOrigin: Vector;
    CameraToViewTarget?: Vector;
}

export class ViewMatrices {
    public ViewOrigin: Vector = ZeroVector;
    public PreViewTranslation: Vector = ZeroVector;
    public CameraToViewTarget: Vector = ZeroVector;

    public ViewToClip: Matrix = Matrix.identity();
    public ClipToView: Matrix = Matrix.identity();
    public WorldToView: Matrix = Matrix.identity();
    public ViewToWorld: Matrix = Matrix.identity();
    public WorldToClip: Matrix = Matrix.identity();
    public ClipToWorld: Matrix = Matrix.identity();

    public TranslatedViewMatrix: Matrix = Matrix.identity();
    public InvTranslatedViewMatrix: Matrix = Matrix.identity();
    public TranslatedWorldToClip: Matrix = Matrix.identity();
    public ClipToTranslatedWorld: Matrix = Matrix.identity();

    public ProjectionScale: Vector2D = { X: 0, Y: 0 };

    constructor(Initializer: MinimalViewMatricesInitializer) {
        this.init(Initializer);
    }

    private init(Initializer: MinimalViewMatricesInitializer): void {
        let ViewRotationMatrix = Initializer.ViewRotationMatrix;

        // TODO(vsm-deferred): ViewToClip = AdjustProjectionMatrixForRHI(Initializer.ProjectionMatrix)
        // — the declaration of AdjustProjectionMatrixForRHI is not part of the local UE checkout.
        this.ViewToClip = Initializer.ProjectionMatrix;
        this.ClipToView = invertProjectionMatrix(this.ViewToClip);
        // TODO(vsm-deferred): ScreenToClipMatrix = ScreenToClipProjectionMatrix();

        let LocalViewOrigin = Initializer.ViewOrigin;
        if (!isOriginNearlyZero(ViewRotationMatrix)) {
            const InverseTranslated = ViewRotationMatrix.inverseTransformPosition(ZeroVector);
            LocalViewOrigin = addVector(LocalViewOrigin, {
                X: InverseTranslated.X,
                Y: InverseTranslated.Y,
                Z: InverseTranslated.Z
            });
            ViewRotationMatrix = ViewRotationMatrix.removeTranslation();
        }

        this.WorldToView = translationMatrix(negateVector(LocalViewOrigin)).multiply(
            ViewRotationMatrix
        );

        // Compute the view projection matrix and its inverse.
        this.WorldToClip = this.WorldToView.multiply(this.ViewToClip);

        // For precision reasons the view matrix inverse is calculated independently.
        this.ViewToWorld = ViewRotationMatrix.getTransposed().multiply(
            translationMatrix(LocalViewOrigin)
        );
        this.ClipToWorld = this.ClipToView.multiply(this.ViewToWorld);

        // Translate world-space so its origin is at ViewOrigin for improved precision.
        this.ViewOrigin = LocalViewOrigin;
        this.PreViewTranslation = negateVector(LocalViewOrigin);
        this.CameraToViewTarget = Initializer.CameraToViewTarget ?? ZeroVector;

        this.TranslatedViewMatrix = ViewRotationMatrix;
        this.InvTranslatedViewMatrix = ViewRotationMatrix.getTransposed();

        this.TranslatedWorldToClip = this.TranslatedViewMatrix.multiply(this.ViewToClip);
        this.ClipToTranslatedWorld = this.ClipToView.multiply(this.InvTranslatedViewMatrix);

        // Compute screen scale factors.
        if (this.isPerspectiveProjection()) {
            this.ProjectionScale.X = Math.abs(this.ViewToClip.M[0][0]);
            this.ProjectionScale.Y = Math.abs(this.ViewToClip.M[1][1]);
        } else {
            // No FOV for ortho so do not scale
            this.ProjectionScale = { X: 1.0, Y: 1.0 };
        }
        // TODO(vsm-deferred): ScreenScale, PerProjectionDepthThicknessScale, first-person
        // matrices and the stereo horizontal scale (bStereo) — not read by the VSM clipmap.
    }

    /** SceneView.h:578-581 */
    public isPerspectiveProjection(): boolean {
        return this.ViewToClip.M[3][3] < 1.0;
    }

    /** SceneView.h:449-452 */
    public getClipToView(): Matrix {
        return this.ClipToView;
    }

    /** SceneView.h:525 (GetProjectionMatrix -> GetViewToClip) */
    public getProjectionMatrix(): Matrix {
        return this.ViewToClip;
    }

    /** SceneView.h:454-457 */
    public getWorldToView(): Matrix {
        return this.WorldToView;
    }

    /** SceneView.h:562-565 */
    public getCameraToViewTarget(): Vector {
        return this.CameraToViewTarget;
    }

    /** SceneView.h:567-570 */
    public getProjectionScale(): Vector2D {
        return this.ProjectionScale;
    }

    /** SceneView.h: GetViewOrigin */
    public getViewOrigin(): Vector {
        return this.ViewOrigin;
    }
}

/**
 * FViewMatrices::InvertProjectionMatrix (SceneView.h:799-848).
 *
 * The `M.M[*] == 0.0f` guard values are compared exactly, as in UE.
 */
export function invertProjectionMatrix(M: Matrix): Matrix {
    if (
        M.M[1][0] === 0.0 &&
        M.M[3][0] === 0.0 &&
        M.M[0][1] === 0.0 &&
        M.M[3][1] === 0.0 &&
        M.M[0][2] === 0.0 &&
        M.M[1][2] === 0.0 &&
        M.M[0][3] === 0.0 &&
        M.M[1][3] === 0.0 &&
        M.M[2][3] === 1.0 &&
        M.M[3][3] === 0.0
    ) {
        // Solve the common case directly with very high precision.
        /*
        M =
        | a | 0 | 0 | 0 |
        | 0 | b | 0 | 0 |
        | s | t | c | 1 |
        | 0 | 0 | d | 0 |
        */

        const a = M.M[0][0];
        const b = M.M[1][1];
        const c = M.M[2][2];
        const d = M.M[3][2];
        const s = M.M[2][0];
        const t = M.M[2][1];

        return Matrix.fromPlanes(
            { X: 1.0 / a, Y: 0.0, Z: 0.0, W: 0.0 },
            { X: 0.0, Y: 1.0 / b, Z: 0.0, W: 0.0 },
            { X: 0.0, Y: 0.0, Z: 0.0, W: 1.0 / d },
            { X: -s / a, Y: -t / b, Z: 1.0, W: -c / d }
        );
    } else {
        return M.inverse();
    }
}

function isOriginNearlyZero(M: Matrix): boolean {
    // SceneView.cpp:678 `!ViewRotationMatrix.GetOrigin().IsNearlyZero(0.0f)` — the tolerance is
    // explicitly 0.0f, not UE_SMALL_NUMBER.
    const Origin = M.getOrigin();
    return (
        fmathIsNearlyZero(Origin.X, 0.0) &&
        fmathIsNearlyZero(Origin.Y, 0.0) &&
        fmathIsNearlyZero(Origin.Z, 0.0)
    );
}

function addVector(A: Vector, B: Vector): Vector {
    return { X: A.X + B.X, Y: A.Y + B.Y, Z: A.Z + B.Z };
}

function negateVector(V: Vector): Vector {
    return { X: -V.X, Y: -V.Y, Z: -V.Z };
}
