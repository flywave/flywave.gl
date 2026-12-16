/* Copyright (C) 2025 flywave.gl contributors */
/* Based on @pmndrs/upscaler and @pmndrs/motion-vectors v0.6.0 (MIT, (c) Dennis Smolek / Poimandres), itself including AMD FidelityFX Super Resolution code (MIT, (c) Advanced Micro Devices). Vendored source: https://github.com/pmndrs/upscaler */
/**
 * The single source of the core's default runtime settings.
 *
 * `UpscalerCore`'s constructor and the three adapter's `Upscaler` both used to
 * declare this object literally, which let the two drift; both now import it.
 * The `FsrHistoryWeightClampTest` asserts the clamp fields so the defaults
 * cannot regress unnoticed.
 */
import { type RuntimeSettings, DebugView } from "./types";

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = {
    sharpness: 0.8,
    rcasDenoise: false,
    maxAccumulation: 24,
    exposure: 1.0,
    autoExposure: true,
    lockThinFeatures: true,
    detectShadingChanges: true,
    // Motion validity clamp, ported from UE TSR's `r.TSR.Velocity.WeightClamping*`
    // (TemporalSuperResolution/TSRUpdateHistory.usf:1259-1282). The values are
    // UE 5.9's derived defaults: `WeightClampingSampleCount 4` over
    // `r.TSR.History.SampleCount 16` gives amplitude = 1 - 4/16, and
    // `WeightClampingPixelSpeed` is 1.0 — i.e. while moving the history keeps
    // at most 25% of the blend, with the ramp saturating at ~0.5 display
    // pixels of motion per frame. (The 5.8-era TemporalSuperResolution.cpp is
    // not in the local sparse checkout; if its History.SampleCount default was
    // 8, the era-faithful amplitude is 0.5.) `0` disables the clamp and makes
    // the accumulate pass bit-identical to the pre-clamp port.
    historyWeightAmplitude: 0.75,
    historyWeightPixelSpeed: 1.0,
    debugView: DebugView.None
};
