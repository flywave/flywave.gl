/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other
// effect/node files: fogLight, TemporalAntialiasNode, bloom.)

import {
    clamp,
    float,
    Fn,
    int,
    interleavedGradientNoise,
    Loop,
    max,
    reference,
    screenCoordinate,
    screenUV,
    select,
    smoothstep,
    uniform,
    vec4
} from "three/tsl";
import { Vector3 } from "three/webgpu";
import { depthToViewZ } from "@flywave/flywave-atmosphere";
import { getViewPosition, getScreenPositionFromClip } from "three/tsl";

/** Persistent uniform slots of the screen-space shadow stage. */
export interface IScreenSpaceShadowUniforms {
    /** March reach along the sun ray, meters. */
    maxRayDistance;
    /** View-space shell a sample may sit in behind the ray point, meters. */
    thickness;
    /** March step count (8–24; cost scales linearly). */
    samples;
    /** Shadow strength: 1 = fully dark occluded pixels, 0 = no-op. */
    intensity;
    /**
     * Distance fade (UE-style): view distance in meters where the shadow
     * signal starts fading toward neutral (default 2000) and where it is
     * fully gone (default 6000). Far, grazing terrain depth-quantizes into
     * bands that the ray march misreads as occluders — the fade silences the
     * far field while contact shadows near the camera stay crisp.
     */
    fadeStart;
    fadeEnd;
    /** Sun direction, scene frame (ECEF direction toward the sun). */
    sunDirection;
    /** Sun direction pre-transformed to view space (written per frame in VRM.render). */
    sunDirectionView;
    /** Debug visualization selector (0 off, see the Fn body). */
    debug;
}

export function createScreenSpaceShadowUniforms(): IScreenSpaceShadowUniforms {
    return {
        maxRayDistance: uniform(120),
        thickness: uniform(1.5),
        samples: uniform(12),
        intensity: uniform(0.8),
        fadeStart: uniform(2000),
        fadeEnd: uniform(6000),
        // Vector3 (not a plain array) so AtmosphereSystem's per-frame write
        // can go through .copy().
        sunDirection: uniform(new Vector3(0, 1, 0)),
        sunDirectionView: uniform(new Vector3(0, 1, 0)),
        debug: uniform(0)
    };
}

/**
 * Screen-space directional shadow (UE5 `ScreenSpaceShadowRayCast.ush`
 * family): from each pixel, march along the sun ray in view space, project
 * every step back to the screen and test whether scene geometry sits within
 * `thickness` in front of the ray point. Returns a 0-1 visibility multiplier
 * for the direct sun term.
 *
 * This is the resolution floor the cascaded shadow map cannot reach (bias
 * gaps, small/off-map casters); it complements SSAO, which is omnidirectional
 * ambient occlusion, while this is directional.
 *
 * Reconstruction uses the SAME helper family for the center pixel and the
 * march samples (three's getViewPosition/getScreenPositionFromClip/projection
 * Depth — the SSAONode set, reversed-depth aware and verified). Mixing in the
 * atmosphere package's screenToPositionView breaks that pairing: its y
 * convention differs and the center pixel comes out vertically mirrored,
 * which shows up as the whole screen falsely shadowing.
 */
export const screenSpaceShadowEffect = (
    depthNode,
    camera,
    uniforms: IScreenSpaceShadowUniforms
): any =>
    Fn(() => {
        const uv0 = screenUV.toConst();

        // Depth read: texel-center sampling of the screen UV (the SSAONode/
        // fogLight cross-backend pattern; .load(screenCoordinate) pairs with
        // a different uv family and reads near-plane values here).
        const depthSize = depthNode.size();
        const depthUv = uv0.mul(depthSize).sub(0.5).floor().add(0.5).div(depthSize);
        const depth = depthNode.sample(depthUv).r;
        // Live camera references (same pattern as SSAONode/depthAwareBlur) —
        // track every projection update without a graph rebuild.
        const projInv = reference("projectionMatrixInverse", "mat4", camera);
        const projMatrix = reference("projectionMatrix", "mat4", camera);
        const centerView = getViewPosition(uv0, depth, projInv).toVar();

        // Sun ray in view space — pre-transformed on the CPU each frame
        // (VRM.render) because cameraViewMatrix inside the final composite
        // resolves against the output quad camera, not the scene camera.
        const dirView = uniforms.sunDirectionView.normalize().toVar();

        // Bias: lift the ray origin along the ray by `thickness`. Without it,
        // early steps on the host surface itself sit inside the thickness
        // shell (a grazing ray hovers < thickness above a plane) and the whole
        // surface self-shadows — the classic contact-shadow bias problem.
        const rayOrigin = centerView.add(dirView.mul(uniforms.thickness)).toVar();

        const occlusion = float(0).toVar();
        const samples = uniforms.samples;
        // Per-pixel IGN jitter decorrelates the step schedule: without it the
        // quantized hits land on shared screen patterns and read as dot
        // artifacts; with it they dissolve into fine grain (TAA averages it
        // out completely in taa mode).
        const jitter = interleavedGradientNoise(screenCoordinate).mul(0.4).add(0.8).toVar();

        Loop({ start: int(1), end: samples, type: "int", condition: "<=" }, ({ i }) => {
            // Quadratic schedule: dense steps near the occluder contact.
            const fi = float(i).div(samples);
            const t = uniforms.maxRayDistance.mul(fi.mul(fi)).mul(jitter);
            // Local step spacing of the same schedule: the along-ray window
            // must cover one spacing, else far occluders slip between steps.
            const stepSpacing = uniforms.maxRayDistance.mul(fi.mul(2)).div(samples).mul(jitter);
            const alongWindow = max(uniforms.thickness, stepSpacing).toVar();
            const rayPoint = rayOrigin.add(dirView.mul(t));
            const clip = projMatrix.mul(vec4(rayPoint, 1));
            const sampleUv = getScreenPositionFromClip(clip).toConst();
            const sampleDepth = depthNode.sample(sampleUv).r;
            const sampleView = getViewPosition(sampleUv, sampleDepth, projInv).toVar();

            // Occlusion test in the RAY frame: decompose the sample's offset
            // from the ray point into `along` (ray-parameter direction) and
            // `perp` (distance from the ray LINE). The old test compared VIEW
            // Z instead — a diagonal world slice that flags entire sunward
            // slopes once the camera tilts past ~60° (grazing terrain read as
            // dotted false shadows). A surface occludes only when it actually
            // passes through the ray segment: |perp| < thickness AND
            // |along| < one step spacing (soft edges via smoothstep).
            const delta = sampleView.sub(rayPoint);
            const along = delta.dot(dirView).toVar();
            const perp = delta.sub(dirView.mul(along)).length();
            const shell = float(1).sub(smoothstep(float(0), uniforms.thickness, perp));
            const seg = float(1).sub(smoothstep(float(0), alongWindow, along.abs()));
            occlusion.assign(max(occlusion, shell.mul(seg)));
        });

        // Distance fade: occlusion scales to 0 across [fadeStart, fadeEnd]
        // (same UE-style treatment as the SSAO fade — far grazing terrain
        // depth-quantizes into bands the march misreads as occluders).
        const fadeStart = uniforms.fadeStart.toVar();
        const fadeEnd = uniforms.fadeEnd.toVar();
        const viewDist = depthToViewZ(depth, camera).abs();
        const fade = clamp(fadeEnd.sub(viewDist).div(max(fadeEnd.sub(fadeStart), 1)), 0, 1);
        // Sky (reversed depth 0) is fully lit; unoccluded pixels are 1 and
        // occluded pixels drop by `intensity` — visibility = 1 - occ × I.
        const visibility = select(
            depth.greaterThan(0),
            float(1).sub(occlusion.mul(uniforms.intensity).mul(fade)),
            1
        ).toVar();
        // NaN guard: an upstream NaN (e.g. the atmosphere context mid-LUT
        // recompute after a sunTime change) poisons dirView/sample math into
        // NaN visibility, and a NaN composite blacks the whole frame. NaN
        // fails both IEEE comparisons, so those pixels fall back to neutral.
        const safeVisibility = select(
            visibility.greaterThan(-0.001).and(visibility.lessThan(1.001)),
            visibility,
            float(1)
        ).toVar();

        // Debug visualization (ALL branches must stay float — a vec3 branch
        // in a float select chain compiles to a constant and poisons every
        // mode): 1 = raw depth, 2 = sun dir x (view), 3 = center distance,
        // 4 = raw occlusion, 5 = final visibility.
        const dbg = uniforms.debug;
        const out = select(
            dbg.equal(1),
            depth.oneMinus(),
            select(
                dbg.equal(2),
                dirView.x.mul(0.5).add(0.5),
                select(
                    dbg.equal(3),
                    centerView.length().mul(0.001).saturate(),
                    select(dbg.equal(4), occlusion, safeVisibility)
                )
            )
        ).toVar();
        return vec4(out, out, out, 1);
    })();
