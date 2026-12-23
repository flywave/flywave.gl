/* Copyright (C) 2025 flywave.gl contributors */

import { depthToViewZ } from "@flywave/flywave-atmosphere";
import { float, max, mix, saturate, uniform, vec3, vec4 } from "three/tsl";
import type { Camera, Node } from "three/webgpu";
import type { TranslucentLayerEffect } from "../TranslucentLayerEffect";
import {
    type PostProcessMaterial,
    type PostProcessMaterialInput,
    PostProcessMaterialLocation
} from "./PostProcessMaterial";
import { sceneCustomDepth, sceneDepth } from "./SceneTextures";

/**
 * Shared UE DepthFade see-through coverage, used by both the non-FSR
 * post-process material and the display-resolution ghost layer on the FSR path
 * so the two cannot drift.
 *
 * UE UMaterialExpressionDepthFade::Compile
 * (Engine/Source/Runtime/Engine/Private/Materials/MaterialExpressions.cpp:20112-20134):
 * Result = Opacity * saturate((SceneDepth - PixelDepth) / max(FadeDistance, DELTA))
 * with UE_DELTA = 0.00001f (Core/Public/Math/UnrealMathUtility.h:186). The
 * ES3_1 PixelDepth clamp is mobile-only and not applicable here. Both depths
 * are linearised with the engine's canonical `depthToViewZ`
 * (flywave-atmosphere/src/tsl/transformations.ts:72-84) into positive view
 * metres, with PixelDepth = the occluded object's CustomDepth and SceneDepth =
 * the scene front; the sign is inverted for the occluded case:
 * DepthDiff = PixelDepth - SceneDepth. A hard threshold on the jittered grid
 * flipped boundary texels between exposed/buried each frame; the linear fade
 * smooths that sub-pixel transition. Remaining hard edges at occluder
 * silhouettes (scene depth jumps discontinuously to the object depth) are true
 * depth edges handled by AA.
 *
 * `Distance = fadeDistance * (sceneViewZ / 1000)` is a deliberate deviation
 * from UE's fixed world-space FadeDistance: our view range spans ~100 m to
 * 10 km, so scaling keeps a roughly constant screen-space transition.
 * `fadeDistance = 0` falls back to the UE max(..., UE_DELTA) guard -> hard edge.
 * `customDepth` and `sceneDepthValue` may come from different grids (display-res
 * ghost depth vs nearest render-res scene depth on the FSR path); fadeDistance
 * softens that 1–2 px mismatch at edges.
 */
export function xRaySoftMask(
    customDepth: Node<"float">,
    sceneDepthValue: Node<"float">,
    mixFactor: Node<"float">,
    fadeDistance: Node<"float">,
    camera: Camera
): Node<"float"> {
    // Presence is read from the pass DEPTH, never from alpha: the scene
    // Background ignores layers, so the sky re-renders into this pass with
    // alpha 1 at every non-mesh pixel. Reversed depth: the background lands
    // exactly on the far plane = 0, any real mesh surface is far above epsilon.
    const depthEps = uniform(1e-5);
    const hasObject = customDepth.greaterThan(depthEps);
    // `FnVar` widens depthToViewZ's return to bare `Node`; both branches
    // return a float view-Z node.
    const sceneViewZ = (depthToViewZ(sceneDepthValue, camera) as Node<"float">).negate();
    const pixelViewZ = (depthToViewZ(customDepth, camera) as Node<"float">).negate();
    const fadeWidth = max(fadeDistance.mul(sceneViewZ.div(1000)), float(1e-5));
    const occlusion = saturate(pixelViewZ.sub(sceneViewZ).div(fadeWidth));
    return hasObject.select(occlusion.mul(mixFactor), float(0));
}

/**
 * UE post-process X-ray highlight material for the non-FSR paths, counterpart
 * of `Templates/TemplateResources/Standard/CollaborativeViewer/Content/PostProcess/Selectable_HighLight_Mat.uasset`
 * (SceneTexture PPI_CustomDepth/PPI_CustomStencil/PPI_PostProcessInput0,
 * ScreenPosition/SceneTexelSize UV, Subtract/If mask, LinearInterpolate into
 * EmissiveColor; per-object toggle via `SetRenderCustomDepth` in BP_BasePawn).
 *
 * One deliberate difference: no custom stencil — a single CustomDepth pass is
 * used, and `TranslucentLayerEffect`'s layer-id registry plays the role of the
 * stencil class. Runs at `SceneColorBeforeFog` with priority 0, fused into the
 * scene-colour expression (no extra render target), so fog applies to the
 * ghost like UE's translucent materials.
 */
export function createXRayPostProcessMaterial(
    effect: TranslucentLayerEffect,
    camera: Camera
): PostProcessMaterial {
    // UE Material Parameter Collection scalars: created once, refreshed by
    // updateUniforms so mixFactor / fadeDistance edits never rebuild the graph.
    const mixFactorUniform = uniform(effect.mixFactor);
    const fadeDistanceUniform = uniform(effect.fadeDistance);
    return {
        location: PostProcessMaterialLocation.SceneColorBeforeFog,
        priority: 0,
        updateUniforms(): void {
            mixFactorUniform.value = effect.mixFactor;
            fadeDistanceUniform.value = effect.fadeDistance;
        },
        colorNode(input: PostProcessMaterialInput): Node<"vec4"> {
            const customDepth = sceneCustomDepth(input.sceneTextures);
            if (customDepth === undefined) return input.sceneColor;

            const highlight = effect.highlightColor;
            // Scene-linear pre-tonemap color (UE emissive semantics): by
            // default the occluded part keeps the object's own shaded colour
            // from the second draw (UE OverlayMaterial / bDisableDepthTest);
            // a configured `color` instead renders a flat emissive highlight.
            const emissive =
                highlight != null
                    ? vec3(highlight.r, highlight.g, highlight.b)
                    : input.sceneTextures.customDepthColor?.rgb;
            if (emissive === undefined) return input.sceneColor;

            const mask = xRaySoftMask(
                customDepth,
                sceneDepth(input.sceneTextures),
                mixFactorUniform,
                fadeDistanceUniform,
                camera
            );
            return vec4(mix(input.sceneColor.rgb, emissive, mask), input.sceneColor.a);
        }
    };
}
