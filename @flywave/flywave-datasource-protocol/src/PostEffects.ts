/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Anti-aliasing mode. A single field selects the active AA strategy (they are
 * mutually exclusive): `"fsr"` (the default) renders the scene pass below
 * display resolution and reconstructs it temporally, `"none"` disables AA,
 * `"taa"` uses temporal AA, `"smaa"` uses subpixel morphological AA.
 */
export type AntialiasingMode = "none" | "taa" | "smaa" | "fsr";

export interface PostEffects {
    bloom?: IBloomEffect;
    outline?: IOutlineEffect;
    vignette?: IVignetteEffect;
    sepia?: ISepiaEffect;
    hueSaturation?: IHueSaturationEffect;
    brightnessContrast?: IBrightnessContrastEffect;
    colorGradingLUT?: IColorGradingLUTEffect;
    fogLight?: IFogLightEffect;
    /**
     * UE-style projected decals (color/emissive stickers on surfaces). The
     * theme switch only arms the composite pass; the decals themselves
     * register at runtime via `mapView.addDecal` / `removeDecal`
     * (bloom-object style) — per-instance decals are scene state, not theme
     * state.
     */
    decals?: IDecalEffect;
    /** Screen-space reflections; reflective surfaces are tagged per object. */
    ssr?: ISSREffect;
    /** Screen-space ambient occlusion (contact darkening in creases/corners). */
    ssao?: ISSAOEffect;
    /** Unsharp-mask sharpening applied after anti-aliasing (crisp imagery/text). */
    sharpen?: ISharpenEffect;
    /**
     * Screen-space directional (sun) shadow — the resolution floor under the
     * cascaded shadow map. Requires the atmosphere sun.
     */
    screenSpaceShadow?: IScreenSpaceShadowEffect;
    /**
     * Automatic exposure (eye adaptation) — UnrealEngine's histogram eye
     * adaptation: the scene luminance distribution is measured into a log2
     * histogram, outlier percentiles are trimmed, and the exposure adapts
     * with separate up/down speeds (fast brightening, slower darkening).
     */
    autoExposure?: IAutoExposureEffect;
    /**
     * Local exposure (UnrealEngine Lens → Local Exposure): a bilateral grid
     * of the log-luminance base layer lowers highlight/shadow contrast while
     * a detail layer keeps local contrast, so bright windows and dark
     * corners both stay readable without moving the global exposure.
     */
    localExposure?: ILocalExposureEffect;
    /**
     * FSR3-shaped temporal upscaling (vendored @pmndrs/upscaler core), the
     * default antialiasing. Selected through `antialiasing: "fsr"`; this
     * object carries its tuning knobs, including UE's dynamic resolution.
     * Requires the WebGPU backend.
     */
    fsr?: IFSREffect;
    /**
     * Anti-aliasing strategy selector (mutually exclusive), `"fsr"` when
     * omitted. Replaces the legacy `taa?: boolean` field; `taa: true` is
     * still accepted as a deprecated alias for `antialiasing: "taa"`.
     */
    antialiasing?: AntialiasingMode;
    /** @deprecated Use `antialiasing: "taa"` instead. */
    taa?: boolean;
}

/**
 * Local exposure configuration (UnrealEngine Lens → Local Exposure, the
 * bilateral-grid method that is UE's default). The effect is identity while
 * every contrast scale and the detail strength are 1; lower a contrast scale
 * to start compressing that side of the luminance range.
 */
export interface ILocalExposureEffect {
    /**
     * Toggling rebuilds the render pipeline once (WebGPU only — the grid is a
     * compute pass).
     *
     * @default false
     */
    enabled?: boolean;
    /**
     * Contrast of the base layer above middle grey (UnrealEngine "Highlight
     * Contrast"). Value 1 disables the effect; 0.6–1 is the useful range.
     *
     * @default 1
     */
    highlightContrastScale?: number;
    /**
     * Contrast of the base layer below middle grey (UnrealEngine "Shadow
     * Contrast"). Value 1 disables the effect; 0.6–1 is the useful range.
     *
     * @default 1
     */
    shadowContrastScale?: number;
    /**
     * Strength of the detail layer (UnrealEngine "Detail Strength"), the
     * fraction of local luminance detail preserved. Usually 1.
     *
     * @default 1
     */
    detailStrength?: number;
    /**
     * Blend between the bilateral-filtered base layer and a screen-space
     * blurred luminance (UnrealEngine "Blurred Luminance Blend"). Blurring
     * reduces ringing around bright objects; 0.4–0.6 is the useful range.
     *
     * @default 0.6
     */
    blurredLuminanceBlend?: number;
    /**
     * Gaussian blur kernel size, in percent of the (half-resolution) view
     * width (UnrealEngine "Blurred Luminance Kernel Size Percent").
     *
     * @default 50
     */
    blurredLuminanceKernelSizePercent?: number;
    /**
     * Logarithmic adjustment of the local-exposure middle grey (UnrealEngine
     * "Middle Grey Bias"): 0 neutral, −1 = 2× darker, 1 = 2× brighter.
     *
     * @default 0
     */
    middleGreyBias?: number;
    /**
     * Soft-knee start (log2 luminance above middle grey) for the highlight
     * threshold in the base layer (UnrealEngine "Highlight Threshold").
     *
     * @default 0
     */
    highlightThreshold?: number;
    /**
     * Soft-knee start (log2 luminance below middle grey) for the shadow
     * threshold in the base layer (UnrealEngine "Shadow Threshold").
     *
     * @default 0
     */
    shadowThreshold?: number;
    /**
     * Softness of the highlight threshold knee (UnrealEngine "Highlight
     * Threshold Strength").
     *
     * @default 1
     */
    highlightThresholdStrength?: number;
    /**
     * Softness of the shadow threshold knee (UnrealEngine "Shadow Threshold
     * Strength").
     *
     * @default 1
     */
    shadowThresholdStrength?: number;
}

/**
 * Automatic exposure (eye adaptation) configuration — UnrealEngine's
 * histogram eye adaptation (Lens → Exposure).
 */
export interface IAutoExposureEffect {
    /**
     * Enable the adaptation loop: a small luminance RTT is read back
     * asynchronously (250 ms throttle) and the exposure adapts per frame.
     * Toggling does not rebuild the graph.
     *
     * @default false
     */
    enabled?: boolean;
    /**
     * Exposure compensation multiplier applied on top of the adapted
     * exposure (UnrealEngine's "Exposure Compensation").
     *
     * @default 1
     */
    key?: number;
    /**
     * Histogram percentile where the low-luminance outlier trim stops
     * (UnrealEngine "Low Percent"). Above this fraction of the total
     * histogram weight the bins count toward the average.
     *
     * Range: `[1, 99]` (%). Values within 0.0001 of `highPercent` disable
     * adaptation (UE's legacy-project special case).
     *
     * @default 10
     */
    lowPercent?: number;
    /**
     * Histogram percentile where the high-luminance outlier trim starts
     * (UnrealEngine "High Percent").
     *
     * Range: `[1, 99]` (%).
     *
     * @default 90
     */
    highPercent?: number;
    /**
     * Lowest adapted scene luminance in linear units — the exposure stops
     * brightening below this average (UnrealEngine "Min Brightness").
     *
     * @default 0.03
     */
    minBrightness?: number;
    /**
     * Highest adapted scene luminance in linear units — the exposure stops
     * darkening above this average (UnrealEngine "Max Brightness").
     *
     * @default 8
     */
    maxBrightness?: number;
    /**
     * Adaptation speed when the scene brightens (EV/s in log2 domain,
     * UnrealEngine "Speed Up").
     *
     * @default 3
     */
    speedUp?: number;
    /**
     * Adaptation speed when the scene darkens (EV/s in log2 domain,
     * UnrealEngine "Speed Down"). Slow-on-dark mimics the human eye.
     *
     * @default 1
     */
    speedDown?: number;
    /**
     * Histogram low bound in log2 scene luminance
     * (UnrealEngine "Histogram Log White Min" in the extended range).
     *
     * @default -8
     */
    histogramLogMin?: number;
    /**
     * Histogram high bound in log2 scene luminance
     * (UnrealEngine "Histogram Log White Max" in the extended range).
     *
     * @default 4
     */
    histogramLogMax?: number;
    /**
     * Log2-exposure jump size where the adaptation switches from the smooth
     * exponential curve to a constant-rate linear sweep (UE
     * `EyeAdaptation_StartDistance`; the UE C++ default binding is not part of
     * the reference checkout — exposed as a knob).
     *
     * @default 1
     */
    exponentialTransitionDistance?: number;
}

export interface IOutlineEffect {
    /**
     * @deprecated The selective outline is enabled at runtime via
     * `mapRenderingManager.addOutlineObject` / `removeOutlineObject`
     * (one outlined object is enough to turn it on). This field is ignored.
     */
    enabled: boolean;
    /** Stroke width in pixels (mask dilation radius). */
    thickness: number;
    /** Ring color for the visible part of the silhouette. */
    color: string;
    /**
     * X-ray mode: also outline the parts of the object hidden behind other
     * geometry. Defaults to `true`.
     */
    xray?: boolean;
    /**
     * Ring color for the occluded (hidden) part of the silhouette in X-ray
     * mode. Defaults to `color`. Set e.g. to a dimmer tone for the classic
     * "bright visible / dim hidden" look.
     */
    hiddenColor?: string;
    /**
     * Keep the outline mask pass in the node graph while nothing is selected
     * (default `true`): toggling selections stays a draw-time layer-bit
     * toggle — no pipeline rebuild, no flicker. The empty mask reads as "no
     * silhouette", so the idle effect is a visual no-op that only costs the
     * background redraw of the mask pass. Set `false` to tear the pass down
     * when the last outlined object is removed: idle scenes then pay nothing,
     * but every 0↔1 selection change recompiles the whole post-processing
     * chain — only worth it for rarely used, battery-sensitive highlights.
     */
    keepPassAlive?: boolean;
}

export interface IBloomEffect {
    enabled: boolean;
    strength?: number;
    radius?: number;
    luminancePassThreshold?: number;
}

export interface IVignetteEffect {
    enabled: boolean;
    offset: number;
    darkness: number;
}

export interface ISepiaEffect {
    enabled: boolean;
    amount: number;
}

export interface IHueSaturationEffect {
    enabled: boolean;
    hue: number;
    saturation: number;
}

export interface IBrightnessContrastEffect {
    enabled: boolean;
    brightness: number;
    contrast: number;
}

/**
 * 3D LUT color grading applied to the final tone-mapped image (after all
 * analytic grading effects like brightnessContrast/sepia). The LUT file is
 * loaded asynchronously; until it resolves a neutral LUT keeps the image
 * unchanged.
 */
export interface IColorGradingLUTEffect {
    enabled: boolean;
    /**
     * LUT file URL. Relative paths resolve through the MapView `uriResolver`
     * (built-in presets live under `resources/lut/`). Supported formats:
     * `.cube`, `.3dl`, and 2D strip images `.png` / `.jpg` / `.jpeg`.
     */
    url: string;
    /** Blend factor between the original and the graded color, 0-1. */
    opacity?: number;
}

/**
 * Volumetric light halos (lamp glow through haze) around point lights
 * registered at runtime via `mapView.addFogLight` / `removeFogLight`.
 * Deliberately NOT an environmental fog: scene haze stays owned by the
 * existing atmosphere / FogExp2 stack. The switch rebuilds the pipeline
 * once; adding/removing/moving lights only updates uniform slots.
 */
export interface IFogLightEffect {
    enabled: boolean;
    /** Global intensity multiplier on top of each light's own intensity. */
    intensity?: number;
    /**
     * Halo reach along the view ray (1/m). Higher = shorter, denser glow;
     * 0.002 ≈ glow saturating within a few hundred meters.
     */
    density?: number;
}

/**
 * UE-style projected decals (route A: color/emissive sticker blending).
 * Enabling rebuilds the render pipeline once; individual decals register at
 * runtime via `mapView.addDecal` / `removeDecal` and never rebuild.
 */
export interface IDecalEffect {
    enabled: boolean;
}

/**
 * Screen-space reflections (SSR). A single shared post-effect pass: any mesh
 * tagged reflective (via `mapRenderingManager.addReflectiveObject`) writes a
 * reflectivity mask into the scene pass MRT and the SSR pass reflects the
 * already-rendered frame onto those pixels — no second scene render.
 *
 * Reflective surfaces only pay for the pixels they cover on screen; the
 * screen-space method cannot reflect geometry that is off-screen (misses fade
 * the reflection out rather than producing artifacts).
 */
export interface ISSREffect {
    /** Toggling rebuilds the render pipeline once. */
    enabled: boolean;
    /**
     * Reflection pass resolution scale relative to the drawing buffer
     * (0.25–1). Lower is cheaper and blurrier. Defaults to 0.5.
     */
    resolutionScale?: number;
    /** Maximum ray march distance in meters. Defaults to 5000. */
    maxRayDistance?: number;
    /**
     * Binary-search refinement steps after the coarse march finds a crossing.
     * Defaults to 4.
     */
    binarySearchIterations?: number;
    /**
     * View-space thickness (meters) of the surface a ray may "pass through"
     * before a crossing counts as a hit — suppresses self-intersection on the
     * reflector itself. Defaults to 2.
     */
    thickness?: number;
    /**
     * Screen-space UV margin where reflections start fading out toward the
     * screen border (rays leaving the screen have no scene to reflect).
     * Defaults to 0.9.
     */
    edgeFade?: number;
    /**
     * Roughness beyond which reflections fade to zero. Reflective surfaces
     * tagged with roughness above this render without reflections. Defaults
     * to 0.6.
     */
    maxRoughness?: number;
    /**
     * Global reflection strength multiplier on top of each surface's own
     * reflectivity. Defaults to 1.
     */
    intensity?: number;
    /**
     * Debug visualization for the raymarch stage (0 = off):
     * 1 — R/G encode the sampled screen UV of the hit, B the hit weight;
     *     masked-but-missed pixels render dim green. Black = not tagged.
     * 2 — the unpacked view-space surface normal, remapped to RGB.
     */
    debug?: number;
}

/**
 * Screen-space ambient occlusion (SSAO). Darkens contact areas and creases
 * (pillar/ground junctions, building bases, gully lines) using three's
 * SSAONode: a per-pixel rotated Vogel disk over the scene depth plus a
 * depth-aware blur denoiser. Enabling it switches the scene pass to
 * single-sampled (it consumes scene depth), which trades MSAA for the AO
 * signal — pair it with TAA/SMAA for anti-aliasing.
 */
/**
 * Unsharp-mask sharpening applied AFTER the anti-aliasing stage (taa/smaa)
 * and before outlines: a 5-tap laplacian at screen resolution that restores
 * the crispness AA softens on imagery, text and building edges. `amount` is
 * the mix of (center − blurred) added back; 0.25–0.5 is the useful range,
 * above ~0.7 halos appear on high-contrast edges.
 */
export interface ISharpenEffect {
    /** Toggling rebuilds the render pipeline once. */
    enabled: boolean;
    /** Sharpening strength (center-minus-cross mix). Defaults to 0.3. */
    amount?: number;
}

/**
 * Screen-space shadow — UnrealEngine's contact shadows
 * (`ScreenSpaceShadowRayCast.ush` / `CastScreenSpaceShadowRay`). From each
 * pixel one ray of `length` is traced toward the sun in screen space and the
 * scene depth is read at 8 dithered points along it; a sample that has
 * slipped behind the stored surface shadows the pixel. It produces the tight
 * dark lines at contact points that the cascaded shadow map's bias and texel
 * size leave open. Runs inline in the composite.
 *
 * UnrealEngine multiplies the contact shadow into the light's direct term;
 * this engine renders forward (the scene depth exists only once the scene
 * pass is done), so the factor multiplies the frame color — the same
 * limitation as SSAO's "post" mode.
 *
 * The dither advances with the frame index exactly as in UnrealEngine
 * (`InterleavedGradientNoise(pixel, StateFrameIndexMod8)`), which resolves
 * under temporal antialiasing; with other antialiasing modes shadow edges
 * show the 8-step dither grain.
 */
export interface IScreenSpaceShadowEffect {
    /** Toggling rebuilds the render pipeline once. */
    enabled: boolean;
    /**
     * UE `ContactShadowLength`: the reach of the ray traced from every pixel
     * toward the sun. A fraction of the screen height at the pixel's depth
     * (`0.1` = a tenth of the screen height), or meters when
     * `lengthInWorldSpace` is set.
     *
     * @default 0.1
     */
    length?: number;
    /**
     * UE `bContactShadowLengthInWS`: read `length` as a world-space distance
     * in meters instead of a fraction of the screen height.
     *
     * @default false
     */
    lengthInWorldSpace?: boolean;
    /**
     * UE `ContactShadowCastingIntensity`: how dark a hit shadows the pixel,
     * `0` = none, `1` = fully.
     *
     * Range: `[0, 1]`.
     *
     * @default 1
     */
    castingIntensity?: number;
    /**
     * Debug visualization selector (0 off; 1 depth, 2 sun dir, 3 center
     * distance, 4 occlusion, 5 visibility, 6 hit distance).
     */
    debug?: number;
}

export interface ISSAOEffect {
    /** Toggling rebuilds the render pipeline once. */
    enabled: boolean;
    /**
     * Where the AO factor is applied: "post" multiplies the whole frame
     * color (default, works for every material); "material" exposes the SSAO
     * texture via `viewRenderManager.ssaoFactorTextureNode` for
     * AO-aware materials (AoStandardMaterial) that apply it to their indirect
     * term only — the post multiply is skipped. Changing rebuilds once.
     */
    applyMode?: "post" | "material";
    /** World-space occlusion gather radius in meters. Defaults to 8. */
    radius?: number;
    /** Occlusion strength multiplier. Defaults to 1. */
    intensity?: number;
    /** Angle bias suppressing self-occlusion on near-flat surfaces. Defaults to 0.025. */
    bias?: number;
    /** Vogel-disk sample count per pixel (8–32). Defaults to 16. */
    samples?: number;
    /** Blur edge-rejection strength relative to the AO radius. Defaults to 2. */
    blurSharpness?: number;
    /** AO pass resolution relative to the drawing buffer. Defaults to 0.5. */
    resolutionScale?: number;
    /**
     * Distance fade (UE-style): view distance in meters where the AO starts
     * fading toward neutral (default 2000) and where it is fully gone
     * (default 6000). Keeps contact darkening near the camera and suppresses
     * false-occlusion banding on far, grazing terrain.
     */
    fadeStart?: number;
    fadeEnd?: number;
}

export interface ITranslucentLayerConfig {
    /** Blend factor (0-1) of the see-through part: 0 = invisible, 1 = solid. Default 0.4. */
    mixFactor?: number;
    /** Width of the soft see-through transition in metres per km of view depth (UE DepthFade Distance, scaled by view depth). 0 = hard edge. Default 5. */
    fadeDistance?: number;
    /** Blend mode */
    blendMode?: "mix" | "add" | "multiply" | "screen";
    /** Highlight color */
    color?: string;
    /** Occlusion distance threshold (in meters), effect is not displayed beyond this distance, default is 1.0 */
    occlusionDistance?: number;
    /** Whether to use original object color blending, default is true */
    useObjectColor?: boolean;
    /** Original color blending intensity (0-1), default is 0.5 */
    objectColorMix?: number;

    mode?: "normal" | "background";
}

/**
 * Dynamic resolution — UnrealEngine's `r.DynamicRes.*` heuristic. The frame
 * time budget is held by varying the resolution the scene pass renders at:
 * a frame that runs long lowers it, headroom raises it again, and the
 * resolution does not change more often than the change period, to keep the
 * temporal upsample's jitter pattern intact. Every field is optional and
 * defaults to UE's value; only `frameTimeBudgetMs` defaults to a 60 Hz budget
 * where UE ships 33.3 ms.
 */
export interface IDynamicResolutionEffect {
    /**
     * Runs the heuristic. Off keeps the FSR `ratio` fixed.
     *
     * @default true
     */
    enabled?: boolean;
    /** `r.DynamicRes.FrameTimeBudget`: the frame's time budget in milliseconds. 0 disables the heuristic. */
    frameTimeBudgetMs?: number;
    /** `r.DynamicRes.TargetedGPUHeadRoomPercentage` as a fraction (0.1 = 10%): headroom kept below the budget. */
    targetedHeadRoom?: number;
    /** `r.DynamicRes.MinScreenPercentage` as a fraction of the display resolution (0.5 = 50%). */
    minResolutionFraction?: number;
    /** `r.DynamicRes.MaxScreenPercentage` as a fraction; capped at 1, the scene pass never renders above the display. */
    maxResolutionFraction?: number;
    /** `r.DynamicRes.HistorySize`: number of frames kept in the history. */
    historySize?: number;
    /** `r.DynamicRes.FrameWeightExponent`: recursive weight of frame N-1 against frame N. */
    frameWeightExponent?: number;
    /** `r.DynamicRes.MinResolutionChangePeriod`: frames between two resolution changes. */
    minResolutionChangePeriod?: number;
    /** `r.DynamicRes.IncreaseAmortizationBlendFactor`: damps raising the resolution back, to avoid oscillation. */
    increaseAmortizationFactor?: number;
    /** `r.DynamicRes.ChangePercentageThreshold` as a fraction: smaller changes than this are skipped. */
    changeThreshold?: number;
    /** `r.DynamicRes.MaxConsecutiveOverBudgetGPUFrameCount`: this many consecutive over-budget frames react at once. */
    maxConsecutiveOverBudgetFrameCount?: number;
}

/**
 * FSR3-shaped temporal upscaling: the scene pass renders below the display
 * resolution and is reconstructed to it from a jittered temporal history.
 * Every field is optional; the engine defaults are FSR on (see
 * {@link PostEffects.antialiasing}), `ratio` 1.5, `sharpness` 0.8 and the
 * dynamic resolution heuristic on.
 */
export interface IFSREffect {
    /**
     * Fixed per-axis upscale ratio (display / render) the scene pass runs at
     * while dynamic resolution is off; 1 = render at display resolution
     * (native AA). 1.5 is FSR's "Quality", 2 its "Performance".
     *
     * @default 1.5
     */
    ratio?: number;
    /**
     * RCAS sharpening of the reconstructed image, 0..1.
     *
     * @default 0.8
     */
    sharpness?: number;
    /**
     * UE's dynamic resolution heuristic; on by default.
     *
     * @default enabled: true
     */
    dynamicResolution?: IDynamicResolutionEffect;
}
