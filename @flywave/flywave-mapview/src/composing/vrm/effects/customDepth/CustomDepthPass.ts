/* Copyright (C) 2025 flywave.gl contributors */

import { context, float, pass } from "three/tsl";
import {
    type Camera,
    type Layers,
    MeshBasicNodeMaterial,
    NoBlending,
    type Object3D,
    OrthographicCamera,
    type PassNode,
    PerspectiveCamera,
    type TextureNode
} from "three/webgpu";

export type CustomDepthPassMode = "depth" | "sceneColor";

export interface CustomDepthPassOptions {
    layers: Layers;
    samples: number;
    resolutionScale: number;
    mode: CustomDepthPassMode;
}

/**
 * Second pass for translucentDepth registered primitives, in two modes:
 *
 * - `"depth"` — UE CustomDepth (`bRenderCustomDepth`, depth-only,
 *   `CustomDepthRendering.cpp:100-131,216-288`): a plain
 *   `MeshBasicNodeMaterial` with `colorWrite = false` (three r187 maps that to
 *   `GPUColorWriteFlags.None` in `WebGPUPipelineUtils.js:938-942`), used when
 *   a highlight colour is configured.
 * - `"sceneColor"` — UE OverlayMaterial / Disable-Depth-Test second draw with
 *   the objects' OWN materials, using an UNJITTERED camera clone on the FSR
 *   path (UE `TranslucentRendering.cpp:1138-1139` removes TAA projection
 *   jitter from the separate-translucency pass; three's jitter is a view
 *   offset via `setViewOffset`, `PerspectiveCamera.js:304-332`, consumed by
 *   `updateProjectionMatrix`, `:353-381`, and applied by
 *   `applyJitterViewOffset` in `fsr/three/math/viewOffset.ts:55-87`). Measured
 *   on device (static FSR 1.5): ghost HC interior 10.88 → 0.76 with jitter
 *   off (SMAA ref 0.80), >8 px 20.35% → 0%, ghost colour RTT 6.93 → 1.94.
 *   `"depth"` mode deliberately KEEPS the jittered camera: its depth is
 *   compared with the jittered scene depth on the same render-pass grid. `bDisableDepthTest` in
 *   `UE Engine/Source/Runtime/Engine/Public/Materials/Material.h:658-660`
 *   ("Whether to draw on top of opaque pixels even if behind them. This only
 *   has meaning for translucency."), `MaterialShared.h:1277,2477,3324`, depth
 *   state `<false, CF_Always>` in
 *   `UE Engine/Source/Runtime/Renderer/Private/TranslucentRendering.h:148-165`
 *   and `BasePassRendering.cpp:257-259,282,305-307`; `OverlayMaterial` in
 *   `UE Engine/Source/Runtime/Engine/Classes/Components/MeshComponent.h:42-56`:
 *   "Mesh will be rendered twice - once with a base material and once with
 *   overlay material"; drawn at
 *   `UE Engine/Source/Runtime/Engine/Private/StaticMeshSceneProxy.cpp:1386-1396`
 *   with `bOverlayMaterial = true`, `CastShadow = false`). `overrideMaterial` is
 *   null and the pass has its own depth buffer (cleared to far), so the test
 *   against the scene depth is effectively disabled while self-occlusion is
 *   kept. The occlusion test lives in `XRayPostProcessMaterial`
 *   (`customDepth < sceneDepth - bias` ⟷ UE `PixelDepth > SceneDepth`;
 *   `UE HLSLMaterialTranslator.cpp:1818-1821`, `MaterialExpressions.cpp:10755-10761,10794-10820`).
 *
 * Both modes keep UE `r.CustomDepthTemporalAAJitter = 1` (same camera and
 * `beginFrame` Halton jitter) plus `bHasCustomDepthPrimitives` on-demand
 * creation (`CustomDepthRendering.cpp:216-288`). Resolution: on the FSR path
 * `"sceneColor"` renders at DISPLAY resolution (`resolutionScale = 1`, UE
 * `r.SeparateTranslucencyScreenPercentage = 100` default,
 * `TranslucentRendering.cpp:89-95`; `r.TSR.ForceSeparateTranslucency = 1`,
 * `SceneRendering.cpp:420-423`) and `setResolutionScale` is a no-op so dynamic
 * resolution never moves it; `"depth"` mode keeps the scene-pass scale (its
 * depth feeds the X-ray material at render resolution on non-FSR paths). With
 * custom depth at display res while scene depth is at render res, the X-ray
 * mask compares display-res ghost depth against the nearest render-res scene
 * depth (`scenePassLoad`), softened by `fadeDistance`. Outside FSR,
 * CustomDepth extent === SceneDepthZ extent (`SceneTextures.cpp:505-507,545`). Per-primitive
 * `bRenderCustomDepth` / `CustomDepthStencilValue` are represented by
 * `Object3D.layers.enable(TRANSLUCENT_LAYER_BIT)` plus the layer-id registry in
 * `TranslucentLayerEffect` — no custom stencil pass yet.
 *
 * Lighting contract for `"sceneColor"`: lights must carry
 * `TRANSLUCENT_LAYER_BIT` to light this layer-masked pass (`AtmosphereLight`
 * does at `composing/AtmosphereSystem.ts:605`, theme lights already cover every
 * layer via `layers.enableAll()` in `ThemeHelpers.createLight`; three culls
 * lights by layers at `StandardDrawingPipeline.js:187`); `scene.environmentNode`
 * is scene-level and not layer-culled. Cost: a second full shading of the
 * registered meshes at
 * scene-pass resolution each frame, plus one extra shader/pipeline variant per
 * material (one-time); shadows are NOT re-rendered (`ShadowNode.updateBefore`
 * frame/camera guard at `ShadowNode.js:810-816`). Opaque-only screen-space
 * effects (SSAO/SSR/contact shadows, aerial/fog post passes) are not part of
 * the ghost colour — they come from UE's opaque base pass.
 */
export class CustomDepthPass {
    private passNode?: PassNode;
    private readonly overrideMaterial?: MeshBasicNodeMaterial;
    private readonly mode: CustomDepthPassMode;
    /** Separate pose-synced camera without FSR's sub-pixel view offset. */
    private readonly unjitteredCamera?: Camera;

    constructor(scene: Object3D, camera: Camera, options: CustomDepthPassOptions) {
        this.mode = options.mode;

        if (options.mode === "sceneColor") {
            const clone = camera.clone();
            if (clone instanceof PerspectiveCamera || clone instanceof OrthographicCamera) {
                clone.clearViewOffset();
                clone.updateProjectionMatrix();
            }
            this.unjitteredCamera = clone;
        }
        this.passNode = pass(scene, this.unjitteredCamera ?? camera, { samples: options.samples });
        if (options.resolutionScale !== 1) {
            this.passNode.setResolutionScale(options.resolutionScale);
        }
        this.passNode.setLayers(options.layers);

        if (options.mode === "depth") {
            const material = new MeshBasicNodeMaterial();
            material.transparent = true;
            material.blending = NoBlending;
            // WebGPUPipelineUtils maps colorWrite=false to GPUColorWriteFlags.None.
            material.colorWrite = false;
            this.overrideMaterial = material;
            this.passNode.overrideMaterial = material;
        } else {
            this.passNode.overrideMaterial = null;
            // three's node-builder cache key omits the render-target MRT layout
            // (RenderObject.js:1008-1038 contains renderer.contextNode.id/version).
            // A per-pass ContextNode gives this single-attachment pass its own
            // shader variant, leaving the main MRT pass untouched.
            this.passNode.contextNode = context(float(0));
        }
    }

    /** UE `SceneTexture:CustomDepth` on the pass's own texel grid. */
    get depthTexture(): TextureNode {
        return this.passNode!.getTextureNode("depth");
    }

    /**
     * Own-material shaded colour of the registered meshes (`"sceneColor"` mode),
     * or undefined in `"depth"` mode where no colour is emitted.
     */
    get colorTexture(): TextureNode | undefined {
        return this.mode === "sceneColor" ? this.passNode!.getTextureNode("output") : undefined;
    }

    /**
     * Copy the RTE pose and base projection parameters from the (possibly
     * jittered) scene camera, then clear any view offset so this pass renders
     * with the unjittered projection. Called once per frame before render.
     * No-op in `"depth"` mode, which keeps the jittered camera.
     */
    syncUnjitteredCamera(jittered: Camera): void {
        const target = this.unjitteredCamera;
        if (target == null) return;
        target.position.copy(jittered.position);
        target.quaternion.copy(jittered.quaternion);
        target.scale.copy(jittered.scale);
        if (jittered instanceof PerspectiveCamera && target instanceof PerspectiveCamera) {
            target.near = jittered.near;
            target.far = jittered.far;
            target.fov = jittered.fov;
            target.aspect = jittered.aspect;
            target.zoom = jittered.zoom;
            target.filmOffset = jittered.filmOffset;
            target.clearViewOffset();
            target.updateProjectionMatrix();
        } else if (jittered instanceof OrthographicCamera && target instanceof OrthographicCamera) {
            target.near = jittered.near;
            target.far = jittered.far;
            target.left = jittered.left;
            target.right = jittered.right;
            target.top = jittered.top;
            target.bottom = jittered.bottom;
            target.zoom = jittered.zoom;
            target.clearViewOffset();
            target.updateProjectionMatrix();
        }
        target.updateMatrixWorld(true);
    }

    setResolutionScale(scale: number): void {
        // Display-resolution sceneColor ghost is independent of dynamic resolution.
        if (this.mode === "depth") this.passNode?.setResolutionScale(scale);
    }

    dispose(): void {
        this.overrideMaterial?.dispose();
        if (this.passNode != null) {
            this.passNode.overrideMaterial = null;
            this.passNode.contextNode = null;
            this.passNode = undefined;
        }
    }
}
