/* Copyright (C) 2026 flywave.gl contributors */
// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other
// effect/node files: bloom, fogLight, TemporalAntialiasNode, LensFlareNode.)

import {
    depthToViewZ,
    inverseProjectionMatrix,
    projectionMatrix,
    screenToPositionView
} from "@flywave/flywave-atmosphere";
import {
    clamp,
    float,
    Fn,
    If,
    int,
    saturate,
    select,
    texture,
    uniform,
    uniformArray,
    vec2,
    vec3,
    vec4,
    viewportUV
} from "three/tsl";
import { type Camera, type TextureNode, DataTexture, Vector3, Vector4 } from "three/webgpu";

/**
 * UE-style deferred (projected box) decals — route A: color/emissive
 * "sticker" decal blending, ported from UnrealEngine's deferred decal
 * pipeline:
 *
 *   Engine/Shaders/Private/DeferredDecal.usf
 *   Engine/Shaders/Private/MaterialTemplate.ush  (ComputeDecalUVFromSvPosition
 *                                                 + the decal mip-edge trick)
 *   Engine/Shaders/Private/Common.ush            (ConvertFromDeviceZ)
 *   Engine/Source/Runtime/Renderer/Private/DecalRenderingShared.cpp
 *                                                (SvPositionToDecal setup)
 *
 * Structural deviation from UE, on purpose: UE rasterizes each decal's
 * bounding frustum (DeferredDecal.usf MainVS, `mul(InPosition,
 * FrustumComponentToClip)`) and runs the decal pixel shader on its
 * fragments. Here the decal contribution renders into its OWN HalfFloat RTT
 * (a fogLight-style screen-space pass over fixed uniform slots), and the
 * post chain composites that layer "over" the scene — UE renders decals as
 * a separate pass too (its DBuffer/EMissive decal pass). Where a box covers
 * a pixel this produces exactly the decal-space position UE's pixel shader
 * computes — UE's own pixel shader ALSO re-projects SvPosition.z from the
 * depth buffer (DeferredDecal.usf:129-137, `In.SvPosition.z =
 * LookupDeviceZ(ScreenUV)`) before evaluating SvPositionToDecal, so
 * coverage/occlusion semantics are identical: a decal hidden behind
 * foreground geometry reconstructs onto the occluder's surface, falls
 * outside the box, and is discarded (the per-pixel box test replaces UE's
 * `clip(OSPosition.xyz + 1.0f); clip(1.0f - OSPosition.xyz);` at
 * DeferredDecal.usf:142-145). Non-uniform-scale normal correction
 * (MaterialTemplate.ush:4228-4235, DecalToWorldInvScale) is a route-B
 * concern (normal/roughness decals) and is intentionally absent.
 *
 * WHY a dedicated RTT + capacity bands: the layer shader binds one sampled
 * texture per decal slot plus the scene depth. WebGPU's default per-stage
 * limit is 16 sampled textures, so an unbounded unrolled slot list breaks
 * pipeline creation (23 bindings on the nanite-test page). The decal layer
 * keeps its texture budget to itself (<= 14 slots + depth <= 15) and the
 * main chain pays exactly one extra texture for the layer. Slot capacity
 * grows in bands ({@link decalCapacityFor}); only a band crossing rebuilds
 * the graph — add/remove inside a band just rewrites uniform slots.
 */

/**
 * Capacity bands. The largest band must keep slot textures + scene depth
 * <= the WebGPU default per-stage sampled-texture limit (16).
 */
const DECAL_CAPACITY_BANDS: readonly number[] = [4, 8, 12, 14];

/** Absolute decal slot cap (largest band). */
export const DECAL_MAX_CAPACITY = DECAL_CAPACITY_BANDS[DECAL_CAPACITY_BANDS.length - 1];

/**
 * Smallest capacity band that fits `count` decals. A graph rebuild happens
 * only when this value changes (add/remove inside a band is rebuild-free).
 */
export const decalCapacityFor = (count: number): number => {
    for (const band of DECAL_CAPACITY_BANDS) {
        if (count <= band) return band;
    }
    return DECAL_MAX_CAPACITY;
};

/** 1x1 fully transparent placeholder — a decal is invisible until its
 * texture finishes loading (alpha 0 blend = exact no-op). */
function createTransparentPlaceholder(): DataTexture {
    const texture = new DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
    texture.needsUpdate = true;
    return texture;
}

export interface IDecalUniforms {
    /** Box centers, vec3[capacity] (view space, meters). */
    centers: ReturnType<typeof uniformArray>;
    /** Box local unit axes (projection dir = X), vec3[capacity] each. */
    axesX: ReturnType<typeof uniformArray>;
    axesY: ReturnType<typeof uniformArray>;
    axesZ: ReturnType<typeof uniformArray>;
    /** Box half-extents (meters); unit-box space is rel / extents. */
    extents: ReturnType<typeof uniformArray>;
    /** rgb = tint color (linear), a = base opacity. */
    tintData: ReturnType<typeof uniformArray>;
    /** x = emissive strength, y reserved, z = fadeStart (m), w = fadeEnd (m). */
    params: ReturnType<typeof uniformArray>;
    /** Persistent texture slots; `.value` swaps when a decal texture loads. */
    textures: TextureNode[];
    /** Number of valid slots (<= capacity). */
    count: ReturnType<typeof uniform>;
}

export const createDecalUniforms = (capacity: number): IDecalUniforms => ({
    centers: uniformArray(
        Array.from({ length: capacity }, () => new Vector3()),
        "vec3"
    ),
    axesX: uniformArray(
        Array.from({ length: capacity }, () => new Vector3(1, 0, 0)),
        "vec3"
    ),
    axesY: uniformArray(
        Array.from({ length: capacity }, () => new Vector3(0, 1, 0)),
        "vec3"
    ),
    axesZ: uniformArray(
        Array.from({ length: capacity }, () => new Vector3(0, 0, 1)),
        "vec3"
    ),
    extents: uniformArray(
        Array.from({ length: capacity }, () => new Vector3(1, 1, 1)),
        "vec3"
    ),
    tintData: uniformArray(
        Array.from({ length: capacity }, () => new Vector4(1, 1, 1, 1)),
        "vec4"
    ),
    params: uniformArray(
        Array.from({ length: capacity }, () => new Vector4(0, 0, 1000, 4000)),
        "vec4"
    ),
    textures: Array.from({ length: capacity }, () => texture(createTransparentPlaceholder())),
    count: uniform(0)
});

/**
 * Decal layer body: evaluates every registered decal box at the current
 * pixel and composites the decals source-over in slot order (= registration
 * order, a decal registered later lies on top). Rendered into
 * a dedicated HalfFloat RTT ({@link decalComposite}); the main chain then
 * composites that layer over the scene color.
 *
 * Per pixel:
 *  1. Reconstruct the view-space surface position from the (reversed) scene
 *     depth — the engine-side equivalent of UE's SvPositionToScreenPosition2
 *     (DeferredDecal.usf:105-122) followed by its clip->world leg
 *     (SvPositionToDecal = pixel->clip base * ClipToWorld * WorldToDecal,
 *     DecalRenderingShared.cpp:261-279; ConvertFromDeviceZ Common.ush:1373
 *     maps the depth-buffer value the same way our depthToViewZ does).
 *  2. WorldToDecal (the inverse component transform with scale,
 *     DecalRenderingShared.cpp:246-247) applied as three dot products with
 *     the orthonormal box axes over the half-extents — this IS UE's
 *     OSPosition (unit box coordinates).
 *  3. DecalVector = OSPosition * 0.5 + 0.5, SwizzlePos = DecalVector.zyx,
 *     DecalUVs = SwizzlePos.xy (DeferredDecal.usf:152-158) — projection
 *     direction is the box local X axis, U runs along local Z, V along
 *     local Y. The formula presumes UE's top-left texture origin, so decal
 *     textures load with flipY = false (MapRenderingManager.addDecal) —
 *     three's default bottom-left origin mirrors the pattern. Which way Y
 *     and Z point at yaw 0 is MapView.addDecal's (the box frame).
 *  4. Mip-edge technique: the decal UV gradients are evaluated by finite
 *     differences against the four neighbor texels' own depth-reconstructed
 *     UVs, keeping whichever one-sided difference is SHORTER
 *     (MaterialTemplate.ush:1364-1389 ComputeDecalDDX/DDY over
 *     ComputeDecalUVFromSvPosition:1351-1362). Fed to the sampler as an
 *     explicit gradient (textureSampleGrad), which also keeps the sampling
 *     legal inside the per-pixel (non-uniform) box branch.
 *  5. Box fade `saturate(4 - 4 * abs(SwizzlePos.z * 2 - 1))`
 *     (DeferredDecal.usf:185; UE's DecalParams.x screen-size fade is
 *     replaced by the per-decal view-distance fade), plus the per-decal
 *     view-distance fade (same remap family as the SSAO distance fade).
 *  6. Route-A per-decal color: tint * texture.rgb (diffuse) +
 *     emissive * texture.rgb (emissive), weighted by
 *     texture.a * opacity * boxFade * distFade.
 */
export const decalLayer = (
    depthNode: TextureNode,
    camera: Camera,
    u: IDecalUniforms
): ReturnType<ReturnType<typeof Fn>> =>
    Fn(() => {
        const size = depthNode.size();
        const texel = viewportUV.mul(size).sub(0.5).floor().toConst();
        // Texel-center UV (the established post-chain depth read: outline/
        // ssr sample scene RTT textures through UV math, never .load()).
        const uvAt = (ox: number, oy: number) =>
            texel.add(vec2(ox, oy)).add(0.5).div(size);

        const depth = depthNode.sample(uvAt(0, 0)).r.toConst();
        const viewZ = depthToViewZ(depth, camera).toConst();
        const positionView = screenToPositionView(
            viewportUV,
            depth,
            viewZ,
            projectionMatrix(camera),
            inverseProjectionMatrix(camera)
        ).toConst();
        // Planar view distance (same metric as the SSAO distance fade).
        const viewDistance = viewZ.negate().toConst();

        // Neighbor-texel surface position, used for the finite-difference
        // decal UV gradients (UE ComputeDecalDDX/DDY). Emitted as a WGSL
        // function so the per-slot reconstructions share one body.
        const positionAtTexel = Fn(([uvT]) => {
            const d = depthNode.sample(uvT).r;
            const vz = depthToViewZ(d, camera);
            return screenToPositionView(
                uvT,
                d,
                vz,
                projectionMatrix(camera),
                inverseProjectionMatrix(camera)
            );
        });

        // Unit-box coordinates of an arbitrary view position vs slot i
        // (UE: WorldToDecal * position, i.e. OSPosition before the clip test).
        const unitBoxAt = (slot: number, pos: any) => {
            const rel = pos.sub(u.centers.element(slot));
            return vec3(
                rel.dot(u.axesX.element(slot)),
                rel.dot(u.axesY.element(slot)),
                rel.dot(u.axesZ.element(slot))
            ).div(u.extents.element(slot));
        };
        // DeferredDecal.usf:152-158 for arbitrary unit-box coords.
        const decalUVOf = (box: any) => box.mul(0.5).add(0.5).zyx.xy;

        // Accumulated premultiplied layer.
        const layerRgb = vec3(0).toVar();
        const layerAlpha = float(0).toVar();

        for (let i = 0; i < u.textures.length; i++) {
            const active = select(int(i).lessThan(u.count), float(1), float(0));
            const os = unitBoxAt(i, positionView).toVar();
            const a = os.abs();
            // UE: clip(OSPosition.xyz + 1.0f); clip(1.0f - OSPosition.xyz);
            const inside = active.mul(
                select(
                    a.x.lessThan(1).and(a.y.lessThan(1)).and(a.z.lessThan(1)),
                    float(1),
                    float(0)
                )
            );

            If(inside.greaterThan(float(0.5)), () => {
                const uv = decalUVOf(os);

                // MaterialTemplate.ush:1364-1389 — two one-sided differences
                // per axis over neighbor pixels' own reconstructed UVs, the
                // shorter one wins (kills the 2x2 mip artifact at depth
                // discontinuities, e.g. the decal running over a box edge).
                const uvX0 = uv.sub(decalUVOf(unitBoxAt(i, positionAtTexel(uvAt(-1, 0)))));
                const uvX1 = decalUVOf(unitBoxAt(i, positionAtTexel(uvAt(1, 0)))).sub(uv);
                const gradX = select(
                    uvX0.dot(uvX0).lessThan(uvX1.dot(uvX1)),
                    uvX0,
                    uvX1
                );
                const uvY0 = uv.sub(decalUVOf(unitBoxAt(i, positionAtTexel(uvAt(0, -1)))));
                const uvY1 = decalUVOf(unitBoxAt(i, positionAtTexel(uvAt(0, 1)))).sub(uv);
                const gradY = select(
                    uvY0.dot(uvY0).lessThan(uvY1.dot(uvY1)),
                    uvY0,
                    uvY1
                );

                // Explicit-gradient sampling (textureSampleGrad): legal in
                // non-uniform control flow, and the carrier of the corrected
                // mip selection. .sample(uv) keeps referenceNode -> the slot
                // node, so later .value swaps (async texture loads) rebind.
                const sampled = u.textures[i].sample(uv);
                sampled.gradNode = [gradX, gradY];

                const tex = sampled.rgba.toVar();
                const params = u.params.element(i);
                const tintData = u.tintData.element(i);

                // UE box fade (DeferredDecal.usf:185): SwizzlePos.z is the
                // projection-axis coordinate 0..1, so `abs(z*2-1)` = |os.x| —
                // full weight through the box interior, fading out over the
                // outer quarter toward BOTH caps, then the per-decal
                // view-distance fade.
                const boxFade = saturate(float(4).sub(float(4).mul(os.x.abs())));
                const fadeSpan = params.w.sub(params.z).max(1);
                const distFade = clamp(
                    params.w.sub(viewDistance).div(fadeSpan),
                    float(0),
                    float(1)
                );

                // Per-decal coverage (UE's opacity × the two fades).
                const alpha = tex.a.mul(tintData.a).mul(boxFade).mul(distFade);
                const color = tex.rgb.mul(tintData.rgb).add(tex.rgb.mul(params.x));
                // Source-over in slot order. UE draws every decal as its own
                // blended pass, in SortDecalList order (DecalRenderingShared.cpp:
                // ascending SortOrder — later = on top); folding the same
                // sequence into one layer is `layer = over(layer, decal)`.
                layerRgb.assign(layerRgb.mul(alpha.oneMinus()).add(color.mul(alpha)));
                layerAlpha.assign(layerAlpha.mul(alpha.oneMinus()).add(alpha));
            });
        }

        return vec4(layerRgb, layerAlpha);
    })();

/**
 * Chain-side composite: layer "over" scene color (premultiplied source).
 * Runs BEFORE clouds/aerial/bloom/tonemap (UE applies decals in the GBuffer
 * stage, i.e. on the raw lit scene), so atmosphere haze, bloom and the tone
 * curve all see the decal.
 */
export const decalComposite = (
    colorNode: any,
    layerTextureNode: TextureNode
): any => {
    const layer = layerTextureNode.rgba.toConst();
    return vec4(
        colorNode.rgb.mul(layer.a.oneMinus()).add(layer.rgb),
        colorNode.a
    );
};
