/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    clampHistoryAlpha,
    conditionedToLinear,
    historyPixelVelocity,
    historyWeightClampUniforms,
    historyWeightMaxValidity,
    linearToConditioned,
    UE_NDC_SPAN
} from "../src/composing/vrm/effects/fsr/core/historyWeightClamp";
import { ConstantsBuffer } from "../src/composing/vrm/effects/fsr/core/internal/ConstantsBuffer";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/composing/vrm/effects/fsr/core/settings";
import { ACCUMULATE_SHADER } from "../src/composing/vrm/effects/fsr/core/shaders/accumulate";
import { WGSL_COLOR, WGSL_CONSTANTS } from "../src/composing/vrm/effects/fsr/core/shaders/common";
import { DebugView } from "../src/composing/vrm/effects/fsr/core/types";
import {
    type UpscalerCoreOptions,
    UpscalerCore
} from "../src/composing/vrm/effects/fsr/core/UpscalerCore";
import { type UpscalerOptions, Upscaler } from "../src/composing/vrm/effects/fsr/three/Upscaler";

/**
 * The accumulate pass's motion validity clamp — the port of UE TSR's
 * `r.TSR.Velocity.WeightClamping*`
 * (`TemporalSuperResolution/TSRUpdateHistory.usf:1259-1282`). Under motion the
 * history's blend weight is capped (`PrevWeight = min(PrevWeight, MaxValidity)`)
 * so a reprojected history cannot be averaged into a low-pass; since
 * `PrevWeight` is `(1 - alpha)` here, the cap arrives as a floor on `alpha`.
 *
 * Verified on three levels:
 *  - the CPU reference in `core/historyWeightClamp.ts` against hand-derived
 *    values (the velocity unit is "NDC x display px" = 2x a display pixel per
 *    frame; the luma-stability floor compares LINEAR Luma4 on both sides);
 *  - the shipped defaults (`DEFAULT_RUNTIME_SETTINGS`) field by field against
 *    the pre-extraction literals — the single-source extraction must not move
 *    any default;
 *  - the generated WGSL: the exact expressions, and their ORDER (after the
 *    lock boost, before the reactive mix), which pins the CPU reference to the
 *    shader so the two cannot drift apart.
 *
 * At zero motion the floor is exactly 0 (`clamp(0, 0, 1) = 0` → `MaxValidity
 * = 1`), so a still camera is bit-identical; amplitude 0 skips the whole
 * block. Both properties are asserted here and re-checked in the browser.
 */

const WIDTH = 2560;
const HEIGHT = 1440;
const AMP = 0.75; // UE 5.9: 1 - WeightClampingSampleCount(4) / History.SampleCount(16)
const SPEED = 1.0; // UE 5.9: r.TSR.Velocity.WeightClampingPixelSpeed

/** Motion of `px` display pixels per frame along x, as a UV delta. */
const motionX = (px: number): number => px / WIDTH;

/** Uniform grey in LINEAR color. */
const grey = (v: number): readonly [number, number, number] => [v, v, v];
/** The same grey in the accumulate pass's conditioned (invertible tonemap) space. */
const conditioned = (v: number): readonly [number, number, number] => linearToConditioned(grey(v));

/**
 * The alpha floor the clamp produces (`1 - maxValidity`), derived through the
 * public entry with a zero base alpha — `clampHistoryAlpha` returns
 * `max(alpha, 1 - maxValidity)`, so a 0 input isolates the floor. This also
 * exercises the amplitude-0 early return (which yields exactly 0).
 */
const floor = (
    motionXPx: number,
    amplitude: number,
    curLinear: readonly [number, number, number],
    histLinear: readonly [number, number, number]
): number =>
    clampHistoryAlpha(
        0,
        motionX(motionXPx),
        0,
        WIDTH,
        HEIGHT,
        amplitude,
        SPEED,
        linearToConditioned(curLinear),
        linearToConditioned(histLinear)
    );

/** A minimal device: the core's constructor only reads `limits`. */
const fakeDevice = (): UpscalerCoreOptions["device"] =>
    ({
        limits: {
            maxBindGroups: 8,
            maxBindingsPerBindGroup: 8,
            maxSampledTexturesPerShaderStage: 16,
            maxStorageTexturesPerShaderStage: 8,
            maxStorageBuffersPerShaderStage: 8,
            maxUniformBuffersPerShaderStage: 8,
            maxSamplersPerShaderStage: 16,
            maxUniformBufferBindingSize: 8192,
            maxComputeWorkgroupSizeX: 8,
            maxComputeWorkgroupSizeY: 8,
            maxComputeInvocationsPerWorkgroup: 64,
            maxComputeWorkgroupStorageSize: 1024
        }
    } as UpscalerCoreOptions["device"]);

describe("FsrHistoryWeightClamp", () => {
    //* Velocity unit

    it("zero motion has zero pixel velocity", () => {
        assert.strictEqual(historyPixelVelocity(0, 0, WIDTH, HEIGHT), 0);
    });

    it("1 display px/frame is 2.0 in UE's NDC-x-pixels unit", () => {
        // UE_NDC_SPAN = 2: `length(motion * 2 * displaySize)` doubles a real
        // pixel displacement, which is exactly UE's OutputPixelVelocity.
        assert.strictEqual(UE_NDC_SPAN, 2);
        assert.strictEqual(historyPixelVelocity(motionX(1), 0, WIDTH, HEIGHT), 2);
        // y is scaled by the display height, not the width
        assert.strictEqual(historyPixelVelocity(0, 1 / HEIGHT, WIDTH, HEIGHT), 2);
    });

    it("0.25 px/frame stays sub-saturated (the ramp regime)", () => {
        assert.strictEqual(historyPixelVelocity(motionX(0.25), 0, WIDTH, HEIGHT), 0.5);
    });

    it("velocity is resolution independent: the same pixel motion gives the same value on a smaller display", () => {
        // The same 0.25 px/frame on a 1280x720 display: same velocity, hence
        // the same clamp — a render-grid implementation would halve it at
        // ratio 2 and shift the whole ramp with the upscale ratio.
        assert.strictEqual(historyPixelVelocity(0.25 / 1280, 0, 1280, 720), 0.5);
    });

    //* Clamp table

    it("T1: zero motion leaves the floor at 0 (bit-identical at rest)", () => {
        assert.strictEqual(floor(0, AMP, grey(0.5), grey(0.5)), 0);
        assert.strictEqual(floor(0, 1.0, grey(0.5), grey(0.5)), 0);
    });

    it("T2: 0.25 px/frame ramps to floor 0.375 at amplitude 0.75", () => {
        assert.strictEqual(floor(0.25, AMP, grey(0.5), grey(0.5)), 0.375);
    });

    it("T3: 1 px/frame and beyond saturate at the amplitude (0.75)", () => {
        assert.strictEqual(floor(1, AMP, grey(0.5), grey(0.5)), 0.75);
        assert.strictEqual(floor(8, AMP, grey(0.5), grey(0.5)), 0.75);
    });

    it("T5: amplitude 0 disables the clamp entirely", () => {
        assert.strictEqual(floor(8, 0, grey(0.5), grey(0.5)), 0);
        assert.strictEqual(floor(0.25, 0, grey(0.8), grey(0.2)), 0);
    });

    it("T6: the luma-stability floor keeps a high-contrast edge's history under motion", () => {
        // linear 0.8 vs 0.2 → Luma4 3.2 vs 0.8 → floor of validity 0.75,
        // above the motion clamp's own ceiling (0.25) → history keeps 75%.
        assert.closeTo(floor(8, AMP, grey(0.8), grey(0.2)), 0.25, 1e-9);
        // and the floor can only LOOSEN the clamp, never tighten it:
        assert.closeTo(floor(0.25, AMP, grey(0.8), grey(0.2)), 0.25, 1e-9);
    });

    it("T7: a black texel pair stays finite (the 0/0 guard)", () => {
        const value = floor(8, AMP, grey(0), grey(0));
        assert.isFinite(value);
        assert.strictEqual(value, 0.75);
    });

    it("T8: the clamp wins over the lock boost (lock cannot re-pin history under motion)", () => {
        // A full lock on a low-contrast feature takes alpha to its floor
        // 1/(2*maxAccumulation); the motion clamp must still raise it.
        const lockedAlpha = 1 / (2 * 24);
        const out = clampHistoryAlpha(
            lockedAlpha,
            motionX(2),
            0,
            WIDTH,
            HEIGHT,
            AMP,
            SPEED,
            conditioned(0.5),
            conditioned(0.5)
        );
        assert.strictEqual(out, 0.75);
    });

    it("T9: the floor is monotone in velocity and amplitude, and bounded to [0, 1]", () => {
        let previous = 0;
        for (let px = 0; px <= 8.0001; px += 0.125) {
            const value = floor(px, AMP, grey(0.5), grey(0.5));
            assert.isAtLeast(value, previous - 1e-12, `velocity ${px}`);
            assert.isAtMost(value, 1);
            previous = value;
        }
        previous = 0;
        for (let amp = 0; amp <= 1.0001; amp += 0.05) {
            const value = floor(2, amp, grey(0.5), grey(0.5));
            assert.isAtLeast(value, previous - 1e-12, `amplitude ${amp}`);
            assert.isAtMost(value, 1);
            previous = value;
        }
    });

    it("T6b: the luma comparison happens in LINEAR color (tonemap undone on both sides)", () => {
        // In conditioned space the same edge would read much closer
        // (0.8→0.444, 0.2→0.167, ratio 0.267) and under-protect the edge;
        // the reference must undo the tonemap so the ratio matches UE's
        // linear-domain 0.75.
        const validity = historyWeightMaxValidity(
            8,
            AMP,
            SPEED,
            linearToConditioned(grey(0.8)),
            linearToConditioned(grey(0.2))
        );
        assert.closeTo(validity, 0.75, 1e-9);
        // round trip: conditionedToLinear is the exact inverse
        const c = linearToConditioned(grey(0.8));
        for (let i = 0; i < 3; i++) {
            assert.closeTo(conditionedToLinear(c)[i], 0.8, 1e-12);
        }
    });

    //* Shipped defaults (extraction must not move any value)

    it("T10: DEFAULT_RUNTIME_SETTINGS keeps every pre-extraction field and adds exactly the clamp pair", () => {
        // The literals both default objects used before the extraction.
        const legacy = {
            sharpness: 0.8,
            rcasDenoise: false,
            maxAccumulation: 24,
            exposure: 1.0,
            autoExposure: true,
            lockThinFeatures: true,
            detectShadingChanges: true,
            debugView: DebugView.None
        };
        for (const [key, value] of Object.entries(legacy)) {
            assert.strictEqual(
                DEFAULT_RUNTIME_SETTINGS[key as keyof typeof legacy],
                value,
                `field ${key}`
            );
        }
        assert.strictEqual(DEFAULT_RUNTIME_SETTINGS.historyWeightAmplitude, 0.75);
        assert.strictEqual(DEFAULT_RUNTIME_SETTINGS.historyWeightPixelSpeed, 1.0);
        assert.strictEqual(
            Object.keys(DEFAULT_RUNTIME_SETTINGS).length,
            Object.keys(legacy).length + 2
        );
    });

    it("T11: both entry points start from the shared default, and mutating a copy does not leak", () => {
        const core = new UpscalerCore({ device: fakeDevice() });
        assert.deepStrictEqual(core.settings, DEFAULT_RUNTIME_SETTINGS);
        core.settings.sharpness = 0.1;
        core.settings.historyWeightAmplitude = 0;
        assert.strictEqual(DEFAULT_RUNTIME_SETTINGS.sharpness, 0.8);
        assert.strictEqual(DEFAULT_RUNTIME_SETTINGS.historyWeightAmplitude, 0.75);

        const upscaler = new Upscaler({ renderer: {} } as unknown as UpscalerOptions);
        assert.deepStrictEqual(upscaler.settings, DEFAULT_RUNTIME_SETTINGS);
        upscaler.settings.sharpness = 0.2;
        assert.strictEqual(DEFAULT_RUNTIME_SETTINGS.sharpness, 0.8);
    });

    it("T12: uniform staging clamps amplitude to [0,1] and keeps the inverse finite", () => {
        assert.deepStrictEqual(historyWeightClampUniforms(0.75, 1), {
            amplitude: 0.75,
            invPixelSpeed: 1
        });
        assert.deepStrictEqual(historyWeightClampUniforms(1.25, 1), {
            amplitude: 1,
            invPixelSpeed: 1
        });
        assert.deepStrictEqual(historyWeightClampUniforms(-0.5, 1), {
            amplitude: 0,
            invPixelSpeed: 1
        });
        assert.deepStrictEqual(historyWeightClampUniforms(0.5, 2), {
            amplitude: 0.5,
            invPixelSpeed: 0.5
        });
        // a ~zero pixelSpeed means "any motion fully clamps", staged as a large
        // finite inverse (velocity can be exactly 0 at rest; 0 * inf = NaN)
        assert.deepStrictEqual(historyWeightClampUniforms(0.75, 0), {
            amplitude: 0.75,
            invPixelSpeed: 1.0e4
        });
    });

    it("S10: ConstantsBuffer stages the clamp at float offsets 24/25 (bytes 96/100)", () => {
        const buffer = new ConstantsBuffer({
            createBuffer: () => ({
                destroy() {
                    /* fake */
                }
            })
        } as unknown as ConstructorParameters<typeof ConstantsBuffer>[0]);
        buffer.setHistoryWeightClamp(0.75, 1);
        const f32 = (buffer as unknown as { _f32: Float32Array })._f32;
        assert.strictEqual(f32[24], 0.75);
        assert.strictEqual(f32[25], 1);
        // the metering dim the pyramid pass shares (u32 index 23) stays intact
        const u32 = (buffer as unknown as { _u32: Uint32Array })._u32;
        assert.strictEqual(u32[23], 32);
        buffer.dispose();
    });

    //* WGSL: the shader is pinned to the CPU reference (text + order)

    /** The clamp block's slice of the assembled shader, marker → reactive mix. */
    const clampBlock = (): string => {
        const start = ACCUMULATE_SHADER.indexOf("//* History-Weight Clamping");
        const end = ACCUMULATE_SHADER.indexOf("alpha = mix(alpha, 1.0, REACTIVE_STRENGTH");
        assert.isAbove(start, -1, "clamp block marker present");
        assert.isAbove(end, start, "reactive mix after the clamp block");
        return ACCUMULATE_SHADER.slice(start, end);
    };

    it("S1/S3/S4/S6/S7: the exact UE expressions are in the shader", () => {
        // velocity: NDC span (2) over the DISPLAY grid
        assert.include(ACCUMULATE_SHADER, "length(motion * (2.0 * C.displaySize))");
        // the cap and its saturate (WGSL has no `saturate`, hence clamp)
        assert.include(ACCUMULATE_SHADER, "1.0 - C.historyWeightAmplitude");
        assert.include(
            ACCUMULATE_SHADER,
            "clamp(pixelVelocity * C.invHistoryPixelSpeed, 0.0, 1.0)"
        );
        // the luma-stability floor, both sides un-tonemapped to linear
        assert.include(ACCUMULATE_SHADER, "luma4(tonemapInvert(current))");
        assert.include(ACCUMULATE_SHADER, "luma4(tonemapInvert(rectifiedHistory))");
        // the cap arrives as a floor on alpha
        assert.include(ACCUMULATE_SHADER, "alpha = max(alpha, 1.0 - maxValidity)");
        // the 0/0 guard
        assert.include(ACCUMULATE_SHADER, "if (lumaMax > 1.0e-5)");
    });

    it("S5: the block sits after the lock boost and before the reactive mix", () => {
        const idxLock = ACCUMULATE_SHADER.indexOf("LOCK_HISTORY_BOOST * lockLife");
        const idxClamp = ACCUMULATE_SHADER.indexOf("historyWeightAmplitude > 0.0");
        const idxReactive = ACCUMULATE_SHADER.indexOf("alpha = mix(alpha, 1.0, REACTIVE_STRENGTH");
        const idxResult = ACCUMULATE_SHADER.indexOf(
            "let result = mix(rectifiedHistory, current, alpha)"
        );
        for (const [name, idx] of [
            ["lock", idxLock],
            ["clamp", idxClamp],
            ["reactive", idxReactive],
            ["result", idxResult]
        ] as const) {
            assert.isAbove(idx, -1, `${name} present`);
        }
        assert.isBelow(idxLock, idxClamp, "clamp after the lock boost");
        assert.isBelow(idxClamp, idxReactive, "clamp before the reactive mix");
        assert.isBelow(idxReactive, idxResult, "reactive before the final blend");
    });

    it("S2/S9: the clamp block uses the display grid only and takes no maxAccumulation shortcut", () => {
        const block = clampBlock();
        assert.notInclude(block, "C.renderSize", "velocity must not use the render grid");
        assert.notInclude(
            block,
            "C.maxAccumulation",
            "amplitude must come from the uniform, not from A"
        );
    });

    it("S8: the shared WGSL chunks carry the helper and the two uniforms", () => {
        assert.include(WGSL_COLOR, "fn luma4(");
        assert.include(WGSL_CONSTANTS, "historyWeightAmplitude : f32");
        assert.include(WGSL_CONSTANTS, "invHistoryPixelSpeed   : f32");
    });
});
