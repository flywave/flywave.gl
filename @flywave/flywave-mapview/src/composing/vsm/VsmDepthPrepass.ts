/* Copyright (C) 2025 flywave.gl contributors */

/**
 * VSM main-view depth pre-pass (T2a).
 *
 * UE's page marking reads the CURRENT frame's scene depth after the deferred base
 * pass. flywave.gl is forward-rendered and has no global depth pre-pass, so when VSM
 * is enabled this pre-pass draws the same scene depth into a dedicated depth-only
 * target before the main scene pass. The page-marking compute (T2b) consumes it.
 *
 * Ordering inside the frame (`ViewRenderManager.render`):
 *   NaniteRenderer.update -> scene-pass resolution -> FSR beginFrame
 *   -> depth pre-pass (this file; normally the LAST RenderPipeline before-callback,
 *      after TAA applied its Halton view offset) -> pipeline.render() (main pass)
 *   -> post processing.
 *
 * Depth material policy: every source material gets its own derived, cached
 * depth-only NodeMaterial. three's `scene.overrideMaterial` path is NOT used because
 * it copies only `positionNode` + `alphaTest`/`alphaMap` and drops `alphaTestNode`,
 * `vertexNode` and `side`, which produces real under-marked-page cases:
 *   - a single-sided wall seen from inside: the back face must stay culled;
 *   - alpha-tested vegetation cards: holes must let the ground depth through.
 *
 * Nanite software-raster geometry is exported separately (VsmNaniteDepthExport).
 * `scene.onBeforeRender` is untouched: the Nanite shadow-view hook only reacts to
 * `overrideMaterial.isShadowPassMaterial`, which a regular depth material is not.
 */

import {
    type Camera,
    type Material,
    type Mesh,
    type Object3D,
    type Renderer,
    type RenderPipeline,
    type Scene,
    type Texture,
    NodeMaterial,
    Vector2,
    warnOnce
} from "three/webgpu";

import type { IVsmDepthSource } from "./VsmDepthSource";
import { VsmDepthSource, VsmScenePassView } from "./VsmDepthSource";
import { VsmDepthTarget } from "./VsmDepthTarget";
import { VsmNaniteDepthExport } from "./VsmNaniteDepthExport";

/** Structural view of the scene-pass texture node (`PassNode.getTextureNode`). */
export interface IVsmScenePassTextureNode {
    value: Texture | null;
}

/** Structural view of three's `PassNode`, limited to what the pre-pass reads. */
export interface IVsmScenePass {
    readonly options?: { readonly samples?: number };
    readonly renderTarget: { readonly samples: number };
    getResolutionScale(): number;
    getTextureNode(name: string): IVsmScenePassTextureNode;
}

type RenderObjectFunction = NonNullable<Parameters<Renderer["setRenderObjectFunction"]>[0]>;

/** three's private render-pipeline callback slot (feature-detected, with a fallback). */
interface IRenderPipelineContextData {
    onBeforePipelineCallbacks?: Array<() => void>;
}

interface IRenderPipelineInternals {
    needsUpdate?: boolean;
    _contextData?: IRenderPipelineContextData | null;
}

interface ISceneBackgroundNode {
    backgroundNode?: unknown;
}

interface IMaterialTextureCarrier {
    map?: Texture | null;
    alphaMap?: Texture | null;
    displacementMap?: Texture | null;
    displacementScale?: number;
    displacementBias?: number;
}

/**
 * Structural snapshot of every value the derived depth material copies. `version`
 * alone is not enough: plain property assignments (e.g. `material.side = DoubleSide`,
 * `material.positionNode = node`) do not bump `Material.version`, and a stale derived
 * material would silently keep the old culling/vertex graph.
 */
interface IDepthMaterialSignature {
    version: number;
    side: Material["side"];
    alphaTest: number;
    opacity: number;
    vertexColors: boolean;
    alphaHash: boolean;
    clippingPlanes: Material["clippingPlanes"];
    depthWrite: boolean;
    depthTest: boolean;
    depthFunc: Material["depthFunc"];
    polygonOffset: boolean;
    polygonOffsetFactor: number;
    polygonOffsetUnits: number;
    map: Texture | null;
    alphaMap: Texture | null;
    displacementMap: Texture | null;
    displacementScale: number;
    displacementBias: number;
    alphaTestNode: unknown;
    positionNode: unknown;
    castShadowPositionNode: unknown;
    vertexNode: unknown;
    colorNode: unknown;
    opacityNode: unknown;
    maskNode: unknown;
}

interface IDepthMaterialCacheEntry {
    signature: IDepthMaterialSignature;
    material: NodeMaterial;
}

interface IPendingFrame {
    scene: Scene;
    camera: Camera;
    passNode: IVsmScenePass;
    width: number;
    height: number;
}

/**
 * Fallback reason for a frame that could not use the RenderPipeline callback slot.
 * `undefined` when the pre-pass ran as the last pipeline before-callback.
 */
export type VsmDepthPrepassFallback =
    | "no-pipeline"
    | "pipeline-will-rebuild"
    | "pipeline-context-unavailable"
    | "no-scene-pass";

/**
 * Main-view depth pre-pass. Create it with the renderer used by `ViewRenderManager`,
 * call {@link renderFrame} once per rendered frame (after FSR `beginFrame`, before
 * `pipeline.render`), and hand {@link depthSource} to the page-marking consumer.
 */
export class VsmDepthPrepass {
    private readonly m_renderer: Renderer;
    private readonly m_source = new VsmDepthSource();
    private readonly m_nanite = new VsmNaniteDepthExport();
    private readonly m_depthMaterials = new Map<Material, IDepthMaterialCacheEntry>();
    private readonly m_size = new Vector2();

    private m_target?: VsmDepthTarget;
    private m_disposed = false;
    private m_frameId = 0;
    private m_executedFrameId = -1;

    private m_pendingFrame?: IPendingFrame;
    private m_attachedCallbacks: Array<() => void> | null = null;
    private m_fallbackFrames = 0;
    private m_lastFallbackReason?: VsmDepthPrepassFallback;

    /**
     * Optional "this frame's depth is published" callback (T2b-2). Runs at the end of
     * {@link executeFrame} on BOTH execution timings (RenderPipeline before-callback and the
     * direct-render fallback), after {@link VsmDepthSource} holds the current frame's texture
     * and view snapshot. The consumer (the VSM system) therefore sees exactly the projection
     * that produced the depth, jitter included.
     */
    private m_frameCompleteListener?: (scene: Scene, camera: Camera) => void;
    /**
     * Optional static-frame gate (VSM reuse): called with the resolved depth-pass size before
     * rendering. Returning true means the consumer reuses the previous frame's VSM state
     * (identical view projection/scene/light), so this pass skips rendering the depth and
     * publishing it; `renderFrameImmediate` then reports `false` so the host also skips the
     * flush (no VSM frame update runs).
     */
    private m_skipFramePredicate?: (
        scene: Scene,
        camera: Camera,
        width: number,
        height: number
    ) => boolean;
    /**
     * The frame whose depth was just published, waiting for the host to call
     * {@link flushFrameComplete} after `pipeline.render()` finished. Node-graph compute work
     * cannot be submitted from inside the pipeline's before-callback (three's renderer is
     * between command encoders there); deferring it to the end of the frame keeps it in the
     * same frame and after the depth, with the sun/light state the main pass used.
     */
    private m_pendingComplete: { scene: Scene; camera: Camera } | null = null;

    private readonly m_currentView = new VsmScenePassView();
    private readonly m_previousView = new VsmScenePassView();
    private m_hasPreviousView = false;
    private m_lastScenePassTexture: Texture | null = null;
    private m_lastScenePassWidth = 0;
    private m_lastScenePassHeight = 0;
    private m_lastFrameId = -1;

    /** Last frame's depth view for tier "previous"; valid after one completed frame. */
    private m_previousPublished = false;

    constructor(renderer: Renderer) {
        this.m_renderer = renderer;
    }

    /** Consumer hand-off object (depth texture, size, tier, frame identity, view). */
    get depthSource(): IVsmDepthSource {
        return this.m_source;
    }

    /** Why the last frame could not use the pipeline callback slot, if it could not. */
    get lastFallbackReason(): VsmDepthPrepassFallback | undefined {
        return this.m_lastFallbackReason;
    }

    /**
     * Registers the consumer that runs once the frame's depth is published. `undefined` detaches.
     * The callback runs after the depth pass and after `VsmDepthSource` is updated, in the same
     * frame; on a failed frame it does not run (the source reports `valid === false`).
     */
    setFrameCompleteListener(listener?: (scene: Scene, camera: Camera) => void): void {
        this.m_frameCompleteListener = listener;
    }

    /**
     * Registers the static-frame skip gate (called before rendering with the depth-pass size).
     * `undefined` removes the gate.
     */
    setSkipFramePredicate(
        predicate?: (scene: Scene, camera: Camera, width: number, height: number) => boolean
    ): void {
        this.m_skipFramePredicate = predicate;
    }

    /**
     * Runs the completion listener for the depth published this frame. The host calls this once
     * per rendered frame after `pipeline.render()` (both pre-pass timings end up here).
     */
    flushFrameComplete(): void {
        const pending = this.m_pendingComplete;
        this.m_pendingComplete = null;
        if (pending !== null) {
            this.m_frameCompleteListener?.(pending.scene, pending.camera);
        }
    }

    /**
     * Runs (or schedules, when the pipeline callback slot is available) this frame's
     * depth pre-pass. Must be called after the scene-pass resolution for the frame is
     * final (FSR `beginFrame` already applied) and before `pipeline.render()`.
     */
    renderFrame(
        scene: Scene,
        camera: Camera,
        pipeline: RenderPipeline | undefined,
        passNode: IVsmScenePass | undefined
    ): void {
        if (this.m_disposed) return;

        this.m_frameId++;
        this.m_source.beginFrame(this.m_frameId);
        if (passNode == null) {
            // Without the scene pass there is no size/view contract for the depth.
            // Publish nothing this frame (valid stays false).
            this.m_lastFallbackReason = "no-scene-pass";
            this.invalidatePreviousFrame();
            return;
        }
        // Never let a pre-pass failure escape into ViewRenderManager.render() and
        // abort the main render. The callback path has its own guard in
        // executePendingFrame(); this one covers size resolution and pipeline-slot
        // inspection as well.
        try {
            this.resolveScenePassSize(passNode, this.m_size);
            this.m_pendingFrame = {
                scene,
                camera,
                passNode,
                width: this.m_size.x,
                height: this.m_size.y
            };

            if (this.tryAttachToPipeline(pipeline)) {
                // The callback runs inside pipeline.render(), after TAA's jitter callback.
                return;
            }
            this.executePendingFrame();
        } catch (error) {
            this.failFrame(error);
        }
    }

    /**
     * Runs the pre-pass synchronously now (never through the `RenderPipeline`
     * before-callback slot) and publishes this frame's depth to the source. The host
     * calls {@link flushFrameComplete} right afterwards, BEFORE `pipeline.render()`.
     *
     * The VSM consumer needs its per-frame update (page marking/allocation, page-depth
     * pool drawing, sampling uniforms) to execute before the main pass. In the flywave
     * RTE frame the whole world is re-expressed relative to the camera every frame, so
     * the physical page pool has to be rasterized from the same frame's scene transforms
     * the main pass shades. With the deferred hook point (`renderFrame` + flush after
     * `pipeline.render()`) the VSM state was one frame behind the geometry, which showed
     * up as shadows trailing camera motion.
     *
     * No fallback warning: `no-pipeline` is the intended mode here.
     *
     * @returns true when this frame's depth was rendered and published (the host must call
     * {@link flushFrameComplete}); false when the pass failed, had no scene pass, or the
     * static-frame gate skipped it (previous VSM state reused).
     */
    renderFrameImmediate(
        scene: Scene,
        camera: Camera,
        passNode: IVsmScenePass | undefined
    ): boolean {
        if (this.m_disposed) return false;

        this.m_frameId++;
        this.m_source.beginFrame(this.m_frameId);
        if (passNode == null) {
            this.m_lastFallbackReason = "no-scene-pass";
            this.invalidatePreviousFrame();
            return false;
        }
        try {
            this.resolveScenePassSize(passNode, this.m_size);
            const width = this.m_size.x;
            const height = this.m_size.y;
            if (this.m_skipFramePredicate?.(scene, camera, width, height) === true) {
                // Static frame: the consumer keeps the previous frame's VSM state; nothing
                // is rendered or published, and the host skips the complete listener.
                return false;
            }
            this.m_pendingFrame = { scene, camera, passNode, width, height };
            this.executePendingFrame();
            return this.m_pendingComplete !== null;
        } catch (error) {
            this.failFrame(error);
            return false;
        }
    }

    dispose(): void {
        if (this.m_disposed) return;
        this.m_disposed = true;

        if (this.m_attachedCallbacks !== null) {
            const index = this.m_attachedCallbacks.indexOf(this.m_pipelineCallback);
            if (index !== -1) this.m_attachedCallbacks.splice(index, 1);
        }
        this.m_attachedCallbacks = null;
        this.m_pendingFrame = undefined;
        this.m_pendingComplete = null;

        this.m_target?.dispose();
        this.m_target = undefined;

        for (const entry of this.m_depthMaterials.values()) {
            entry.material.dispose();
        }
        this.m_depthMaterials.clear();
        this.m_nanite.dispose();
        this.m_source.clear();
        this.m_previousPublished = false;
    }

    /**
     * Appends (or re-appends) the pre-pass callback to three's private
     * `RenderPipeline` before-callback list. Returns false when the slot is not
     * available this frame; the caller then renders directly (FSR jitter only).
     */
    private tryAttachToPipeline(pipeline: RenderPipeline | undefined): boolean {
        if (pipeline === undefined) {
            this.reportFallback("no-pipeline");
            return false;
        }

        const internals = pipeline as unknown as IRenderPipelineInternals;
        if (internals.needsUpdate === true) {
            // `_update()` will replace `_contextData` at the start of render(); a callback
            // pushed now would be dropped silently.
            this.reportFallback("pipeline-will-rebuild");
            return false;
        }

        const context = internals._contextData;
        const callbacks = context?.onBeforePipelineCallbacks;
        if (context == null || !Array.isArray(callbacks)) {
            this.reportFallback("pipeline-context-unavailable");
            return false;
        }

        // Keep exactly one copy and move it to the end: TAA (and any other effect that
        // registered earlier) must apply its view offset before the pre-pass renders.
        const index = callbacks.indexOf(this.m_pipelineCallback);
        if (index !== -1) callbacks.splice(index, 1);
        callbacks.push(this.m_pipelineCallback);

        this.m_attachedCallbacks = callbacks;
        this.m_fallbackFrames = 0;
        this.m_lastFallbackReason = undefined;
        return true;
    }

    private reportFallback(reason: VsmDepthPrepassFallback): void {
        this.m_lastFallbackReason = reason;
        this.m_fallbackFrames++;
        // The first frame after a graph build legitimately has no context yet; only
        // report a persistent fallback, once per reason.
        if (this.m_fallbackFrames >= 2) {
            warnOnce(
                `VsmDepthPrepass: RenderPipeline callback slot unavailable (${reason}); ` +
                    "rendering the depth pre-pass directly before pipeline.render() — " +
                    "TAA jitter is not applied to those frames."
            );
        }
    }

    private readonly m_pipelineCallback = (): void => {
        this.executePendingFrame();
    };

    private executePendingFrame(): void {
        const pending = this.m_pendingFrame;
        if (pending === undefined) return;
        this.m_pendingFrame = undefined;
        if (this.m_executedFrameId === this.m_frameId) return;
        this.m_executedFrameId = this.m_frameId;

        try {
            this.executeFrame(
                pending.scene,
                pending.camera,
                pending.passNode,
                pending.width,
                pending.height
            );
        } catch (error) {
            // Swallow and publish "invalid": an exception here must not abort the
            // frame's main pass, and page marking must not consume stale depth.
            this.failFrame(error);
        }
    }

    private failFrame(error: unknown): void {
        this.m_pendingFrame = undefined;
        this.m_source.invalidate();
        this.invalidatePreviousFrame();
        const message = error instanceof Error ? error.message : String(error);
        warnOnce(
            `VsmDepthPrepass: depth pre-pass failed (${message}); ` +
                "depth source invalid for this frame."
        );
    }

    private executeFrame(
        scene: Scene,
        camera: Camera,
        passNode: IVsmScenePass,
        width: number,
        height: number
    ): void {
        if (this.m_disposed) return;

        this.captureView(camera);

        const requestedTier = this.m_source.requestedTier;
        if (requestedTier === "previous" && this.canUsePrevious(passNode, width, height)) {
            this.m_source.setPrevious(
                this.m_lastScenePassTexture!,
                width,
                height,
                this.m_frameId - 1,
                this.m_previousView
            );
            this.finishFrame(passNode, width, height);
            this.m_pendingComplete = { scene, camera };
            return;
        }

        let rendered = false;
        try {
            this.renderDepthPass(scene, camera, width, height);
            rendered = true;
        } finally {
            if (rendered) {
                this.m_source.setPrepass(
                    this.m_target!.texture,
                    width,
                    height,
                    this.m_frameId,
                    this.m_currentView
                );
                this.finishFrame(passNode, width, height);
                this.m_pendingComplete = { scene, camera };
            } else {
                this.invalidatePreviousFrame();
            }
        }
    }

    /**
     * Tier "previous" is valid only when the main pass depth texture is the exact
     * object we saw last frame, it has the current scene-pass size, the pass did not
     * change sample count, and last frame really rendered with it.
     */
    private canUsePrevious(passNode: IVsmScenePass, width: number, height: number): boolean {
        if (!this.m_previousPublished || !this.m_hasPreviousView) return false;
        if (this.m_lastFrameId !== this.m_frameId - 1) return false;
        if (this.m_lastScenePassWidth !== width || this.m_lastScenePassHeight !== height) {
            return false;
        }
        if (this.getScenePassSamples(passNode) > 0) return false;

        const texture = this.getScenePassDepthTexture(passNode);
        if (texture === null || texture !== this.m_lastScenePassTexture) return false;

        const image = texture.image as { width?: number; height?: number } | undefined;
        return image?.width === width && image?.height === height;
    }

    private finishFrame(passNode: IVsmScenePass, width: number, height: number): void {
        this.m_lastScenePassTexture = this.getScenePassDepthTexture(passNode);
        this.m_lastScenePassWidth = width;
        this.m_lastScenePassHeight = height;
        this.m_previousView.copyFromView(this.m_currentView);
        this.m_hasPreviousView = true;
        this.m_lastFrameId = this.m_frameId;
        this.m_previousPublished = true;
    }

    private invalidatePreviousFrame(): void {
        this.m_lastFrameId = -1;
        this.m_lastScenePassTexture = null;
        this.m_previousPublished = false;
    }

    private captureView(camera: Camera): void {
        const clip = camera as Camera & { near?: number; far?: number };
        this.m_currentView.copyFrom(
            camera,
            clip.near ?? 0,
            clip.far ?? 0,
            this.m_renderer.reversedDepthBuffer
        );
    }

    private resolveScenePassSize(passNode: IVsmScenePass, target: Vector2): Vector2 {
        this.m_renderer.getDrawingBufferSize(target);
        const scale = passNode.getResolutionScale();
        target.x = Math.max(1, Math.floor(target.x * scale));
        target.y = Math.max(1, Math.floor(target.y * scale));
        return target;
    }

    private getScenePassSamples(passNode: IVsmScenePass): number {
        const configured = passNode.options?.samples;
        return configured !== undefined ? configured : this.m_renderer.samples;
    }

    private getScenePassDepthTexture(passNode: IVsmScenePass): Texture | null {
        try {
            return passNode.getTextureNode("depth").value;
        } catch {
            return null;
        }
    }

    /**
     * Renders the scene depth into the dedicated target. Every renderer / scene state
     * the pass mutates is restored in the `finally`, including on a thrown object
     * render callback.
     */
    private renderDepthPass(scene: Scene, camera: Camera, width: number, height: number): void {
        if (this.m_target === undefined) {
            this.m_target = new VsmDepthTarget(this.m_renderer, width, height);
        } else {
            this.m_target.setSize(width, height);
        }

        const renderer = this.m_renderer;
        const previousTarget = renderer.getRenderTarget();
        const previousAutoClear = renderer.autoClear;
        const previousAutoClearColor = renderer.autoClearColor;
        const previousAutoClearDepth = renderer.autoClearDepth;
        const previousAutoClearStencil = renderer.autoClearStencil;
        const previousClearDepth = renderer.getClearDepth();
        const previousRenderObjectFunction = renderer.getRenderObjectFunction();
        const previousMrt = renderer.getMRT() as ReturnType<Renderer["getMRT"]> | null;
        const previousBackground = scene.background;
        const sceneWithBackground = scene as Scene & ISceneBackgroundNode;
        const hadBackgroundNode = "backgroundNode" in sceneWithBackground;
        const previousBackgroundNode = sceneWithBackground.backgroundNode;

        const naniteState = this.m_nanite.begin(scene);

        try {
            // The sky/atmosphere background is not geometry and must not write depth.
            scene.background = null;
            sceneWithBackground.backgroundNode = null;

            renderer.setMRT(null);
            renderer.setRenderTarget(this.m_target.renderTarget);
            renderer.autoClear = true;
            renderer.autoClearColor = true;
            renderer.autoClearDepth = true;
            renderer.autoClearStencil = true;
            // Reversed depth: getClearDepth() = 1 - 1 = 0 ("no geometry"; near = 1).
            renderer.setClearDepth(1);
            renderer.setRenderObjectFunction(this.m_renderObject);

            renderer.render(scene, camera);
        } finally {
            naniteState.restore();

            scene.background = previousBackground;
            if (hadBackgroundNode) {
                sceneWithBackground.backgroundNode = previousBackgroundNode;
            } else {
                delete sceneWithBackground.backgroundNode;
            }

            renderer.setRenderObjectFunction(previousRenderObjectFunction);
            renderer.setMRT(previousMrt);
            renderer.setClearDepth(
                renderer.reversedDepthBuffer ? 1 - previousClearDepth : previousClearDepth
            );
            renderer.autoClear = previousAutoClear;
            renderer.autoClearColor = previousAutoClearColor;
            renderer.autoClearDepth = previousAutoClearDepth;
            renderer.autoClearStencil = previousAutoClearStencil;
            renderer.setRenderTarget(previousTarget);
        }
    }

    /**
     * Per-object substitution: every mesh whose material writes depth draws with a
     * derived depth material, regardless of `transparent`; only `depthWrite = false`
     * and non-mesh objects are skipped. Nanite export materials are already
     * depth-only.
     */
    private readonly m_renderObject: RenderObjectFunction = (
        object,
        scene,
        camera,
        geometry,
        material,
        group,
        lightsNode,
        clippingContext,
        passId
    ) => {
        if (!this.isDepthCaster(object, material)) return;

        const depthMaterial = this.m_nanite.isExportMaterial(material)
            ? material
            : this.getDepthMaterial(material);

        this.m_renderer.renderObject(
            object,
            scene,
            camera,
            geometry,
            depthMaterial,
            group,
            lightsNode,
            clippingContext,
            passId
        );
    };

    /** Public derivation for sibling passes (phase-3 page depth rendering). */
    public getDepthMaterialFor(source: Material): NodeMaterial {
        return this.getDepthMaterial(source);
    }

    private isDepthCaster(object: Object3D, material: Material): boolean {
        if ((object as Mesh).isMesh !== true) return false;
        if (material.visible === false) return false;
        // The only criterion is whether the main pass writes depth. `transparent`
        // is NOT a criterion: three merely puts those objects in another render list
        // and sorts them, while `depthWrite === true` still writes depth. In
        // particular the engine's translucent extruded-building depth-proxy mesh
        // (`DepthPrePass.createDepthPrePassMaterial`) has `transparent = true`,
        // `depthWrite = true`; skipping it loses those buildings' VSM depth and thus
        // their pages/shadows.
        if (material.depthWrite === false) return false;
        return true;
    }

    private getDepthMaterial(source: Material): NodeMaterial {
        const cached = this.m_depthMaterials.get(source);
        if (cached !== undefined && this.matchesDepthMaterialSignature(source, cached.signature)) {
            return cached.material;
        }
        if (cached !== undefined) {
            cached.material.dispose();
        }

        const material = new NodeMaterial();
        material.name = `VsmDepthPrepass [${source.name || source.type}]`;
        material.side = source.side;
        material.alphaTest = source.alphaTest;
        material.vertexColors = source.vertexColors;
        material.alphaHash = source.alphaHash;
        material.opacity = source.opacity;
        material.clippingPlanes = source.clippingPlanes;
        material.polygonOffset = source.polygonOffset;
        material.polygonOffsetFactor = source.polygonOffsetFactor;
        material.polygonOffsetUnits = source.polygonOffsetUnits;
        material.colorWrite = false;
        // Copy the source's depth policy verbatim so a `depthTest = false` material
        // still writes depth exactly as it does in the main pass. Production
        // materials currently use Less/LessEqual (order independent). The pre-pass
        // skips depthWrite = false objects, so a source depthFunc that depends on
        // draw order (e.g. EqualDepth) is only equivalent when those skipped objects
        // cannot sit between the kept draws; that boundary is documented here.
        material.depthWrite = source.depthWrite;
        material.depthTest = source.depthTest;
        material.depthFunc = source.depthFunc;
        material.depthNode = null;
        material.transparent = false;
        material.fog = false;
        material.lights = false;
        material.allowOverride = false;

        const sourceTextures = source as Material & IMaterialTextureCarrier;
        const targetTextures = material as NodeMaterial & IMaterialTextureCarrier;
        targetTextures.map = sourceTextures.map ?? null;
        targetTextures.alphaMap = sourceTextures.alphaMap ?? null;
        targetTextures.displacementMap = sourceTextures.displacementMap ?? null;
        targetTextures.displacementScale = sourceTextures.displacementScale ?? 1;
        targetTextures.displacementBias = sourceTextures.displacementBias ?? 0;

        const sourceNodes = source as Material & {
            isNodeMaterial?: boolean;
            alphaTestNode?: NodeMaterial["alphaTestNode"];
            positionNode?: NodeMaterial["positionNode"];
            castShadowPositionNode?: NodeMaterial["castShadowPositionNode"];
            vertexNode?: NodeMaterial["vertexNode"];
            colorNode?: NodeMaterial["colorNode"];
            opacityNode?: NodeMaterial["opacityNode"];
            maskNode?: NodeMaterial["maskNode"];
        };
        if (sourceNodes.isNodeMaterial === true) {
            material.alphaTestNode = sourceNodes.alphaTestNode ?? null;
            // VSM prepass renders a light-space shadow view. Copy
            // `castShadowPositionNode` so WPO/billboard orientation is the
            // shadow-facing one (Renderer._getShadowNodes does the same), and
            // prefer it for the depth prepass's own vertex position.
            material.castShadowPositionNode = sourceNodes.castShadowPositionNode ?? null;
            material.positionNode =
                sourceNodes.castShadowPositionNode ?? sourceNodes.positionNode ?? null;
            material.vertexNode = sourceNodes.vertexNode ?? null;
            material.colorNode = sourceNodes.colorNode ?? null;
            material.opacityNode = sourceNodes.opacityNode ?? null;
            material.maskNode = sourceNodes.maskNode ?? null;
        }

        this.m_depthMaterials.set(source, {
            signature: this.readDepthMaterialSignature(source),
            material
        });
        return material;
    }

    private readDepthMaterialSignature(source: Material): IDepthMaterialSignature {
        const textures = source as Material & IMaterialTextureCarrier;
        const nodes = source as Material & {
            isNodeMaterial?: boolean;
            alphaTestNode?: unknown;
            positionNode?: unknown;
            castShadowPositionNode?: unknown;
            vertexNode?: unknown;
            colorNode?: unknown;
            opacityNode?: unknown;
            maskNode?: unknown;
        };
        const isNode = nodes.isNodeMaterial === true;
        return {
            version: source.version,
            side: source.side,
            alphaTest: source.alphaTest,
            opacity: source.opacity,
            vertexColors: source.vertexColors,
            alphaHash: source.alphaHash,
            clippingPlanes: source.clippingPlanes,
            depthWrite: source.depthWrite,
            depthTest: source.depthTest,
            depthFunc: source.depthFunc,
            polygonOffset: source.polygonOffset,
            polygonOffsetFactor: source.polygonOffsetFactor,
            polygonOffsetUnits: source.polygonOffsetUnits,
            map: textures.map ?? null,
            alphaMap: textures.alphaMap ?? null,
            displacementMap: textures.displacementMap ?? null,
            displacementScale: textures.displacementScale ?? 1,
            displacementBias: textures.displacementBias ?? 0,
            alphaTestNode: isNode ? nodes.alphaTestNode ?? null : null,
            positionNode: isNode ? nodes.positionNode ?? null : null,
            castShadowPositionNode: isNode ? nodes.castShadowPositionNode ?? null : null,
            vertexNode: isNode ? nodes.vertexNode ?? null : null,
            colorNode: isNode ? nodes.colorNode ?? null : null,
            opacityNode: isNode ? nodes.opacityNode ?? null : null,
            maskNode: isNode ? nodes.maskNode ?? null : null
        };
    }

    private matchesDepthMaterialSignature(
        source: Material,
        signature: IDepthMaterialSignature
    ): boolean {
        const textures = source as Material & IMaterialTextureCarrier;
        const nodes = source as Material & {
            isNodeMaterial?: boolean;
            alphaTestNode?: unknown;
            positionNode?: unknown;
            castShadowPositionNode?: unknown;
            vertexNode?: unknown;
            colorNode?: unknown;
            opacityNode?: unknown;
            maskNode?: unknown;
        };
        const isNode = nodes.isNodeMaterial === true;
        return (
            signature.version === source.version &&
            signature.side === source.side &&
            signature.alphaTest === source.alphaTest &&
            signature.opacity === source.opacity &&
            signature.vertexColors === source.vertexColors &&
            signature.alphaHash === source.alphaHash &&
            signature.clippingPlanes === source.clippingPlanes &&
            signature.depthWrite === source.depthWrite &&
            signature.depthTest === source.depthTest &&
            signature.depthFunc === source.depthFunc &&
            signature.polygonOffset === source.polygonOffset &&
            signature.polygonOffsetFactor === source.polygonOffsetFactor &&
            signature.polygonOffsetUnits === source.polygonOffsetUnits &&
            signature.map === (textures.map ?? null) &&
            signature.alphaMap === (textures.alphaMap ?? null) &&
            signature.displacementMap === (textures.displacementMap ?? null) &&
            signature.displacementScale === (textures.displacementScale ?? 1) &&
            signature.displacementBias === (textures.displacementBias ?? 0) &&
            signature.alphaTestNode === (isNode ? nodes.alphaTestNode ?? null : null) &&
            signature.positionNode === (isNode ? nodes.positionNode ?? null : null) &&
            signature.castShadowPositionNode ===
                (isNode ? nodes.castShadowPositionNode ?? null : null) &&
            signature.vertexNode === (isNode ? nodes.vertexNode ?? null : null) &&
            signature.colorNode === (isNode ? nodes.colorNode ?? null : null) &&
            signature.opacityNode === (isNode ? nodes.opacityNode ?? null : null) &&
            signature.maskNode === (isNode ? nodes.maskNode ?? null : null)
        );
    }
}
