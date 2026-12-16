/* Copyright (C) 2025 flywave.gl contributors */

/**
 * TSL port of UE's shadow map ray tracing core:
 *   - `Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapSMRTCommon.ush` (5.8.4)
 *   - `Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapSMRTTemplate.ush`
 *
 * The UE template is instantiated for clipmap ray states
 * (`VirtualShadowMapProjectionDirectional.ush:148-150`); here the "template" is a plain higher
 * order function taking the per-sample lookup, which builds the identical node graph.
 *
 * DESIGN DECISION (random source, content substitution): UE reads the spatiotemporal blue noise
 * lookup textures (`BlueNoise.ScalarTexture` / `BlueNoise.Vec2Texture`, 128x128x64). flywave does
 * not ship that asset, so {@link virtualShadowMapGetRandomSample} keeps UE's structure exactly
 * (the two `R2Sequence` offsets, the pixel address addition, the frame index) and replaces only
 * the texture fetch with an interleaved-gradient-noise channel pair plus the golden-ratio
 * temporal term. UE's own fallback branch (`RandomSequenceCreate`, the `#else` of
 * SMRTCommon.ush:60-63) is the precedent for a non-blue-noise source.
 *
 * DESIGN DECISION (adaptive ray count): UE guards the early exits with `COMPUTESHADER` and
 * `WaveActiveAllTrue` (`VirtualShadowMapProjectionDirectional.ush:280-305`). The material path is
 * a fragment graph; the wave query is expressed with TSL `subgroupAll` when the device reports
 * the `subgroups` feature and collapses to "never early-exit" otherwise, matching the
 * wave-operations plan decision ([[vsm-port-plan]]).
 */

import {
    type TslNode,
    Break,
    float,
    fract,
    If,
    int,
    ivec2,
    select,
    vec2,
    vec4,
    vsmLoop as Loop
} from "../gpu/VirtualShadowMapTslInterop";

/** FSMRTSample (SMRTCommon.ush:12-19). Fields are TSL node handles. */
export interface ISMRTSample {
    bValid: TslNode;
    SampleDepth: TslNode;
    ReferenceDepth: TslNode;
    ExtrapolateSlope: TslNode;
    bResetExtrapolation: TslNode;
}

/** FSMRTResult (SMRTCommon.ush:32-36). */
export interface ISMRTResult {
    bValidHit: TslNode;
    HitDepth: TslNode;
}

/** FSMRTTraceSettings (SMRTCommon.ush:68-75). Plain values (uniform nodes or numbers). */
export interface ISMRTTraceSettings {
    AdaptiveRayCount: TslNode | number;
    RayCount: TslNode | number;
    SamplesPerRay: TslNode | number;
    ExtrapolateMaxSlope: TslNode | number;
    TexelDitherScale: TslNode | number;
}

/** InitSMRTSample (SMRTCommon.ush:21-30). */
export function initSMRTSample(): ISMRTSample {
    return {
        bValid: float(0),
        SampleDepth: float(0),
        ReferenceDepth: float(0),
        ExtrapolateSlope: float(0),
        bResetExtrapolation: float(0)
    };
}

/** R2Sequence (SMRTCommon.ush:39-42). */
export function r2Sequence(n: TslNode): TslNode {
    return fract(float(n).mul(vec2(0.754877669, 0.569840296)));
}

/**
 * `BlueNoiseVec2(PixelPos + Offset, TimeIndex)` substitute (see the file header): an
 * interleaved-gradient-noise channel pair with the golden-ratio temporal term.
 */
function blueNoiseVec2Substitute(pixelCoord: TslNode, timeIndex: TslNode): TslNode {
    const temporal = fract(float(timeIndex).mul(0.6180339887));
    // Interleaved gradient noise (Jimenez 2014): the two channels differ by an integer phase.
    const ign = (x: TslNode, y: TslNode): TslNode =>
        fract(float(52.9829189).mul(fract(float(0.06711056).mul(x).add(float(0.00583715).mul(y)))));
    return vec2(
        fract(ign(pixelCoord.x, pixelCoord.y).add(temporal)),
        fract(ign(pixelCoord.x.add(16.0), pixelCoord.y.add(16.0)).add(temporal))
    );
}

/** Blue noise lookup dimensions in texels (`BlueNoise.Dimensions.xy`). */
export const VSM_BLUE_NOISE_DIMENSIONS = 128;

/** VirtualShadowMapGetRandomSample (SMRTCommon.ush:44-65). */
export function virtualShadowMapGetRandomSample(
    pixelPos: TslNode,
    timeIndex: TslNode,
    sampleIndex: TslNode,
    maxSampleCount: TslNode
): TslNode {
    const offset1 = ivec2(r2Sequence(sampleIndex).mul(float(VSM_BLUE_NOISE_DIMENSIONS)).toInt());
    const offset2 = ivec2(
        r2Sequence(sampleIndex.add(maxSampleCount)).mul(float(VSM_BLUE_NOISE_DIMENSIONS)).toInt()
    );
    return vec4(
        blueNoiseVec2Substitute(pixelPos.add(offset1), timeIndex),
        blueNoiseVec2Substitute(pixelPos.add(offset2), timeIndex)
    );
}

/**
 * SMRTRayCast (`VirtualShadowMapSMRTTemplate.ush:26-141`) instantiated for a caller ray state:
 * `findSample(rayState, sampleTime)` builds `FSMRTSample` (must always set `ReferenceDepth`,
 * template contract line 10). Returns `{ bValidHit, HitDepth }`.
 */
export function smrtRayCast(
    rayState: unknown,
    numSteps: TslNode | number,
    stepOffset: TslNode,
    findSample: (rayState: unknown, sampleTime: TslNode) => ISMRTSample
): ISMRTResult {
    const result: ISMRTResult = {
        bValidHit: float(0).toVar(),
        HitDepth: float(-1.0).toVar()
    };

    // NOTE: Need a magic initializer that we can detect.
    const depthHistoryNotSet = float(-10000.0);
    const depthHistory = float(0).toVar();
    depthHistory.assign(depthHistoryNotSet);
    const depthHistoryTime = float(0).toVar();
    depthHistoryTime.assign(float(-1.0));
    const depthSlope = float(0).toVar();
    const prevReferenceDepth = float(0).toVar();
    prevReferenceDepth.assign(float(-1));
    const slopeScale = float(1).toVar();

    const timeScale = float(-1.0).div(numSteps);
    const timeBias = float(1.0).add(float(1.0).sub(stepOffset).mul(timeScale));

    Loop({ start: int(0), end: int(numSteps).add(int(1)), type: "int" }, ({ i }) => {
        // `Pow2(TimeScale * i + TimeBias)` (Common.ush Pow2 = x*x; WGSL `pow` is undefined
        // for negative bases, so the square is explicit).
        const rayTime = float(timeScale.mul(i).add(timeBias));
        const sampleTime = select(i.equal(int(numSteps)), float(0), rayTime.mul(rayTime));

        const sample = findSample(rayState, sampleTime);

        If(sample.bResetExtrapolation.notEqual(0), () => {
            depthSlope.assign(sample.ExtrapolateSlope);
        });

        If(sample.bValid.notEqual(0), () => {
            const sampleDepth = float(sample.SampleDepth).toVar();
            const referenceDepth = float(sample.ReferenceDepth).toVar();
            If(depthHistory.equal(depthHistoryNotSet), () => {
                // First valid sample we've seen. Do a regular depth compare.
                depthHistory.assign(sampleDepth);
                depthHistoryTime.assign(sampleTime);
                If(sampleDepth.greaterThan(referenceDepth), () => {
                    result.bValidHit.assign(float(1));
                    result.HitDepth.assign(sampleDepth);
                    Break();
                });
            }).Else(() => {
                const deltaReferenceDepth = referenceDepth.sub(prevReferenceDepth);
                // Add a small relative error to the comparison to avoid missing surfaces due to
                // numeric precision issues.
                const epsScale = float(1.05);
                const compareTolerance = float(deltaReferenceDepth.abs().mul(epsScale)).toVar();
                const behind = sampleDepth.sub(referenceDepth).greaterThan(compareTolerance);
                const depthForComparison = float(sampleDepth).toVar();
                const deltaHistoryTime = sampleTime.sub(depthHistoryTime).toVar();

                If(behind, () => {
                    // SMRT_EXTRAPOLATE_SLOPE is enabled for the directional clipmap template.
                    depthForComparison.assign(
                        slopeScale.mul(depthSlope).mul(deltaHistoryTime).add(depthHistory)
                    );
                }).Else(() => {
                    If(sampleDepth.notEqual(depthHistory), () => {
                        const slopeClamp = float(sample.ExtrapolateSlope);
                        depthSlope.assign(sampleDepth.sub(depthHistory).div(deltaHistoryTime));
                        depthSlope.assign(depthSlope.clamp(slopeClamp.negate(), slopeClamp));
                        depthHistory.assign(sampleDepth);
                        depthHistoryTime.assign(sampleTime);
                    });
                });

                const depthDiff = referenceDepth.sub(depthForComparison);
                const halfCompareTolerance = float(0.5).mul(compareTolerance);
                const hit = float(depthDiff.add(halfCompareTolerance))
                    .abs()
                    .lessThan(halfCompareTolerance);
                If(hit, () => {
                    result.bValidHit.assign(float(1));
                    result.HitDepth.assign(depthForComparison);
                    Break();
                });
            });

            prevReferenceDepth.assign(referenceDepth);
        });
    });

    return result;
}

/**
 * `GetSMRTTraceSettingsDirectional` (SMRTCommon.ush:77-86) fed from the CVar snapshot
 * (`r.Shadow.Virtual.SMRT.*`, see `VirtualShadowMapSettings.ts`); the values arrive as uniform
 * nodes so the cvar lookup stays on the CPU.
 */
export function getSMRTTraceSettingsDirectional(settingsUniforms: {
    AdaptiveRayCount: TslNode;
    RayCountDirectional: TslNode;
    SamplesPerRayDirectional: TslNode;
    ExtrapolateMaxSlopeDirectional: TslNode;
    TexelDitherScaleDirectional: TslNode;
}): ISMRTTraceSettings {
    return {
        AdaptiveRayCount: settingsUniforms.AdaptiveRayCount,
        RayCount: settingsUniforms.RayCountDirectional,
        SamplesPerRay: settingsUniforms.SamplesPerRayDirectional,
        ExtrapolateMaxSlope: settingsUniforms.ExtrapolateMaxSlopeDirectional,
        TexelDitherScale: settingsUniforms.TexelDitherScaleDirectional
    };
}

/** Runtime type guard used by tests: keeps the graph nodes from leaking into plain values. */
export function isTslNodeLike(value: unknown): value is TslNode {
    return (
        typeof value === "object" &&
        value !== null &&
        typeof (value as TslNode).toVar === "function"
    );
}
