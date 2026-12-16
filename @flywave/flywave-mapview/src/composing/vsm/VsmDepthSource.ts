/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Hand-off object between the VSM main-view depth pre-pass (T2a) and its consumers
 * (the page-marking kernel in T2b).
 *
 * The pre-pass owns the depth texture; consumers read {@link IVsmDepthSource}. The
 * source is deliberately a small, mutable-in-place object: switching the debug tier
 * at runtime must not rebuild any node graph (`TextureNode.value` style), and the
 * consumer must be able to tell whether the depth it sees belongs to the frame it is
 * currently marking.
 *
 * Tier "prepass": the texture was rendered by the pre-pass for the current frame
 * (`isCurrentFrame === true`). Tier "previous": the texture is the main pass's own
 * depth attachment, written by the previous frame (`isCurrentFrame === false`). The
 * "previous" tier can become unavailable (graph rebuild, resize, dynamic-resolution
 * scale change, MSAA); on such a frame the pre-pass falls back to tier "prepass" and
 * reports `tier === "prepass"`.
 */

import { type Texture, Matrix4 } from "three/webgpu";

/** Which path produced the depth currently exposed by the source. */
export type VsmDepthSourceTier = "prepass" | "previous";

/**
 * Scene-pass view parameters matching the depth in the source.
 *
 * The matrices are live snapshots: read them within the frame you are marking; take
 * a copy if you need to retain them across frames. The pre-pass renders the depth with
 * this exact projection (including any TAA/FSR jitter that was active for the pass).
 */
export interface IVsmScenePassView {
    /** Camera projection matrix used to render the depth (jitter included). */
    readonly projectionMatrix: Matrix4;
    /** Camera view matrix (`camera.matrixWorldInverse`) used to render the depth. */
    readonly cameraWorldMatrixInverse: Matrix4;
    /** `projectionMatrix * cameraWorldMatrixInverse`, pre-multiplied for consumers. */
    readonly viewProjectionMatrix: Matrix4;
    readonly cameraNear: number;
    readonly cameraFar: number;
    /** True when the engine/renderer uses the reversed depth convention (near = 1). */
    readonly reversedDepthBuffer: boolean;
}

/** Public hand-off surface consumed by the VSM page-marking step. */
export interface IVsmDepthSource {
    /** Depth texture of the reported frame, or `null` before the first successful frame. */
    readonly texture: Texture | null;
    readonly width: number;
    readonly height: number;
    /**
     * Tier that produced {@link texture} for the last frame. May differ from
     * {@link requestedTier} on a fallback frame (the requested "previous" tier was
     * invalid, so the pre-pass produced fresh depth).
     */
    readonly tier: VsmDepthSourceTier;
    /** Tier the consumer asked for; the debug switch for the "previous" path. */
    readonly requestedTier: VsmDepthSourceTier;
    /** Frame that produced {@link texture}; for "previous" this is `frameId - 1`. */
    readonly frameId: number;
    /** True when the depth was rendered by this frame's pre-pass. */
    readonly isCurrentFrame: boolean;
    /**
     * Whether {@link texture} is usable for the frame reported by {@link frameId}.
     *
     * False in exactly these cases:
     *   - no frame has completed yet (fresh instance, disabled, or disposed);
     *   - `renderFrame` had no scene-pass node, so the target size/view cannot be
     *     verified;
     *   - the pre-pass execution threw (object render hook, pipeline attach, GPU
     *     setup) and was caught by the pre-pass guard;
     *   - the frame's pipeline callback was attached but three rebuilt
     *     `RenderPipeline._contextData` inside the same `render()` (external
     *     `toneMapping`/`outputColorSpace` change), dropping the callback: the
     *     frame's `beginFrame` invalidation is never followed by a publish;
     *   - the requested "previous" tier was invalid and the fallback pre-pass
     *     failed.
     * A missing pipeline context, a first frame before the graph has built its
     * `_contextData`, or `pipeline.needsUpdate` before the render are NOT invalid by
     * themselves: those frames use the direct fallback, render current-frame depth
     * (FSR jitter only) and publish `valid = true`.
     */
    readonly valid: boolean;
    readonly view: IVsmScenePassView;
    /** Runtime debug switch; affects the next frame, never the node graph. */
    setTier(tier: VsmDepthSourceTier): void;
}

/** Internal mutable view snapshot shared by the source and the pre-pass. */
export class VsmScenePassView implements IVsmScenePassView {
    readonly projectionMatrix = new Matrix4();
    readonly cameraWorldMatrixInverse = new Matrix4();
    readonly viewProjectionMatrix = new Matrix4();
    cameraNear = 0;
    cameraFar = 0;
    reversedDepthBuffer = false;

    /** Copies the current camera state (projection may already carry jitter). */
    copyFrom(
        camera: { projectionMatrix: Matrix4; matrixWorldInverse: Matrix4 },
        near: number,
        far: number,
        reversedDepthBuffer: boolean
    ): void {
        this.projectionMatrix.copy(camera.projectionMatrix);
        this.cameraWorldMatrixInverse.copy(camera.matrixWorldInverse);
        this.viewProjectionMatrix.multiplyMatrices(
            camera.projectionMatrix,
            camera.matrixWorldInverse
        );
        this.cameraNear = near;
        this.cameraFar = far;
        this.reversedDepthBuffer = reversedDepthBuffer;
    }

    copyFromView(view: IVsmScenePassView): void {
        this.projectionMatrix.copy(view.projectionMatrix);
        this.cameraWorldMatrixInverse.copy(view.cameraWorldMatrixInverse);
        this.viewProjectionMatrix.copy(view.viewProjectionMatrix);
        this.cameraNear = view.cameraNear;
        this.cameraFar = view.cameraFar;
        this.reversedDepthBuffer = view.reversedDepthBuffer;
    }
}

/** Concrete source implementation owned by {@link VsmDepthPrepass}. */
export class VsmDepthSource implements IVsmDepthSource {
    private m_texture: Texture | null = null;
    private m_width = 0;
    private m_height = 0;
    private m_tier: VsmDepthSourceTier = "prepass";
    private m_requestedTier: VsmDepthSourceTier = "prepass";
    private m_frameId = -1;
    private m_isCurrentFrame = false;
    private m_valid = false;
    private readonly m_view = new VsmScenePassView();

    get texture(): Texture | null {
        return this.m_texture;
    }

    get width(): number {
        return this.m_width;
    }

    get height(): number {
        return this.m_height;
    }

    get tier(): VsmDepthSourceTier {
        return this.m_tier;
    }

    get requestedTier(): VsmDepthSourceTier {
        return this.m_requestedTier;
    }

    get frameId(): number {
        return this.m_frameId;
    }

    get isCurrentFrame(): boolean {
        return this.m_isCurrentFrame;
    }

    get valid(): boolean {
        return this.m_valid;
    }

    get view(): IVsmScenePassView {
        return this.m_view;
    }

    setTier(tier: VsmDepthSourceTier): void {
        this.m_requestedTier = tier;
    }

    /** Starts a new frame: nothing usable is published until a path reports success. */
    beginFrame(frameId: number): void {
        this.m_frameId = frameId;
        this.m_isCurrentFrame = false;
        this.m_valid = false;
    }

    /** Publishes this frame's pre-pass depth. */
    setPrepass(
        texture: Texture,
        width: number,
        height: number,
        frameId: number,
        view: IVsmScenePassView
    ): void {
        this.m_texture = texture;
        this.m_width = width;
        this.m_height = height;
        this.m_tier = "prepass";
        this.m_frameId = frameId;
        this.m_isCurrentFrame = true;
        this.m_valid = true;
        this.m_view.copyFromView(view);
    }

    /** Publishes the previous frame's main-pass depth texture. */
    setPrevious(
        texture: Texture,
        width: number,
        height: number,
        frameId: number,
        view: IVsmScenePassView
    ): void {
        this.m_texture = texture;
        this.m_width = width;
        this.m_height = height;
        this.m_tier = "previous";
        this.m_frameId = frameId;
        this.m_isCurrentFrame = false;
        this.m_valid = true;
        this.m_view.copyFromView(view);
    }

    /**
     * Marks the current frame unusable without discarding the texture (used when the
     * pre-pass failed after `beginFrame`). Consumers must check {@link valid}.
     */
    invalidate(): void {
        this.m_isCurrentFrame = false;
        this.m_valid = false;
    }

    /** Drops the published texture (disable / dispose). */
    clear(): void {
        this.m_texture = null;
        this.m_width = 0;
        this.m_height = 0;
        this.m_frameId = -1;
        this.m_isCurrentFrame = false;
        this.m_valid = false;
        this.m_tier = "prepass";
    }
}
