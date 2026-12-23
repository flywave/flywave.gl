/* Copyright (C) 2025 flywave.gl contributors */

import type { GeoCoordinates } from "@flywave/flywave-geoutils";
import type * as THREE from "three/webgpu";

import type { IDynamicResolutionSettings } from "./effects/fsr/DynamicResolution";
import type { PostProcessMaterial } from "./effects/PostProcessMaterial";

export interface IBloomConfig {
    enabled: boolean;
    intensity: number;
    radius: number;
    threshold: number;
}

export interface IVignetteConfig {
    enabled: boolean;
    offset: number;
    darkness: number;
}

export interface IBrightnessContrastConfig {
    enabled: boolean;
    brightness: number;
    contrast: number;
}

export interface IHueSaturationConfig {
    enabled: boolean;
    hue: number;
    saturation: number;
}

export interface ISepiaConfig {
    enabled: boolean;
    amount: number;
}

export interface IColorGradingLUTConfig {
    enabled: boolean;
    /** Resolved LUT file URL (already through the uriResolver). */
    url: string;
    opacity: number;
}

/**
 * One volumetric fog light (lamp glow through haze). Plain data — registered
 * at runtime via `mapView.addFogLight`; add/remove/reposition never rebuilds
 * the node graph, only uniform slots change. To move a light, update
 * `position` and call `addFogLight` again.
 */
export interface IFogLightDef {
    /** Geographic position of the light (projected to the world frame on add). */
    position: GeoCoordinates;
    /** Light color, 0xRRGGBB. */
    color: number;
    /** Luminous intensity multiplier; ~1 = a bright street lamp. */
    intensity: number;
    /** Halo radius in meters; falloff is 1 / (1 + h² / radius²). */
    radius: number;
    /**
     * Visibility factor 0-1 reserved for the future occlusion pre-pass;
     * consumed premultiplied at uniform upload time. Defaults to 1.
     */
    visibility?: number;
}

export interface IFogLightConfig {
    enabled: boolean;
    /** Global intensity multiplier on top of each light's own intensity. */
    intensity: number;
    /** Halo reach along the view ray (1/m); ~0.002 saturates in a few 100 m. */
    density: number;
}

/**
 * One projected decal (UE-style deferred decal, route A: color/emissive
 * sticker). Plain data — registered at runtime via `mapView.addDecal`;
 * add/remove/move only touch uniform slots and never rebuild the node
 * graph. To move a decal, update `position`/`yaw` and call `addDecal`
 * again (a registered def is updated in place, keeping its slot).
 * Overlapping decals composite in registration order — one registered
 * later lies on top (UE's ascending SortOrder list). Capacity grows in
 * bands (4/8/12/14, max 14 — WebGPU's per-stage
 * sampled-texture limit): only a band crossing rebuilds the graph, decals
 * beyond 14 are ignored.
 */
export interface IDecalDef {
    /** Geographic position of the decal box CENTER (projected on add). */
    position: GeoCoordinates;
    /**
     * Orientation of the decal pattern on the surface: rotation around the
     * LOCAL up axis — the projection's surface normal at `position`
     * (radians, CCW seen from above). At `yaw = 0` the texture lies as
     * authored: its top edge points north. The projection axis always points
     * along the local down, so ground/terrain decals are the natural
     * placement; walls need a route-B normal-projected variant.
     */
    yaw?: number;
    /**
     * Box half-extents in meters, UE decal-component convention: [x = along
     * the projection axis (vertical, the box depth), y = across (texture V),
     * z = across (texture U)]. The projection-axis half-extent must cover
     * the surface relief inside the decal (terrain: >= local height
     * amplitude); the box fade kills the outer ~12% of that range (UE
     * DeferredDecal.usf:185), so pad accordingly.
     */
    size: [number, number, number];
    /** Texture URL (http/data/relative through the MapView uriResolver). */
    texture: string;
    /** Tint color multiplier, 0xRRGGBB. @default 0xffffff */
    tint?: number;
    /** Emissive strength (adds tinted-free texture color). @default 0 */
    emissive?: number;
    /** Base opacity 0-1. @default 1 */
    opacity?: number;
    /**
     * View-distance fade in meters: the decal starts fading out at
     * `fadeStart` and is fully gone at `fadeEnd` (default 1000 / 4000).
     */
    fadeStart?: number;
    fadeEnd?: number;
}

export interface IDecalsConfig {
    enabled: boolean;
}

/**
 * The decal box's world-frame placement, computed by the caller (MapView)
 * through the active projection: on a globe projection "down" is the local
 * ellipsoid normal direction, not world -Z, so the box axes must come from
 * the surface normal at the position (Projection.surfaceNormal), not from
 * hardcoded world axes.
 */
export interface IDecalWorldFrame {
    /** Projected box-center position in the world frame. */
    position: THREE.Vector3;
    /** Unit box axes in the world frame (projection direction = X). */
    axisX: THREE.Vector3;
    axisY: THREE.Vector3;
    axisZ: THREE.Vector3;
}

export interface IOutlineConfig {
    enabled: boolean;
    thickness: number;
    color: string;
    /** X-ray mode (outline hidden parts too). Defaults to true. */
    xray: boolean;
    /** Ring color for occluded silhouette sections; undefined = same as color. */
    hiddenColor?: string;
    /**
     * Keep the mask pass in the node graph while no object is selected
     * (default true; see IOutlineEffect.keepPassAlive). Mirrored from
     * MapRenderingManager.
     */
    keepPassAlive?: boolean;
}

export interface ITemporalAntialiasConfig {
    enabled: boolean;
}

export interface ILensFlareConfig {
    enabled: boolean;
    bloomIntensity: number;
    ghostIntensity: number;
    haloIntensity: number;
    glareIntensity: number;
}

export interface IAerialPerspectiveConfig {
    enabled: boolean;
    lighting?: boolean;
    transmittance?: boolean;
    inscattering?: boolean;
    moonScattering?: boolean;
    correctGeometricError?: boolean;
}

export interface ICloudsConfig {
    enabled: boolean;
}

/**
 * Analytic exponential height fog (theme `atmosphere.heightFog`). The
 * `enabled` flag is the only required structural knob — the node is absent
 * from the graph when off. Every visual parameter (density, falloff, fog
 * height, inscattering colors…) lives in per-context uniforms fed by
 * `AtmosphereSystem` from the theme, so slider edits never rebuild the
 * pipeline; `shadows` rewires the node's CSM input, so toggling it rebuilds.
 */
export interface IHeightFogConfig {
    enabled: boolean;
    /** Shadow-carved fog (CSM sample at the ray midpoint). @default true */
    shadows?: boolean;
}

/**
 * Froxel volumetric fog (theme `atmosphere.volumetricFog`). Mirrors the
 * datasource-protocol `VolumetricFogConfig` for the VRM-side wiring. Only the
 * structural fields live here: visual values are written as uniforms every
 * frame by `AtmosphereSystem` from the same theme config; the reference is
 * kept here so `ViewRenderManager` can read them without importing the
 * protocol package.
 */
export interface IVolumetricFogConfig {
    enabled: boolean;
    /** Froxel cell size in scene-pass pixels. @default 16 */
    gridPixelSize?: number;
    /** Froxel slice count along view Z. @default 64 */
    gridSizeZ?: number;
    /** Consumer lookup quality (0..2). @default 0 */
    filteringQuality?: number;
    /** UE `r.LocalFogVolume.RenderIntoVolumetricFog` (default true). @default true */
    localFogVolumes?: boolean;
    /** Inject declarative fog volumes (theme `atmosphere.fogVolumes`). @default true */
    fogVolumes?: boolean;
    /** Distance (m) past `startDistance`. @default 60 */
    distance?: number;
    /** Grid start distance (m). @default 0 */
    startDistance?: number;
    /** Near fade-in distance (m). @default 0 */
    nearFadeInDistance?: number;
    /** HenyeyGreenstein g, clamped [-0.99, 0.99]. @default 0.2 */
    scatteringDistribution?: number;
    /** Albedo color (hex string). @default "#ffffff" */
    albedo?: string;
    /** Emissive color (hex string). @default "#000000" */
    emissive?: string;
    /** Extinction multiplier, >= 0. @default 1 */
    extinctionScale?: number;
    /** Temporal history reprojection (UE cvar default true). @default true */
    temporalReprojection?: boolean;
    /** Halton froxel jitter (UE cvar default true). @default true */
    jitter?: boolean;
    /** Valid-history blend weight (UE cvar default 0.9). @default 0.9 */
    historyWeight?: number;
    /** Conservative froxel depth culling (UE cvar default true). @default true */
    conservativeDepth?: boolean;
    /** Frames requested after history invalidation to converge on static scenes. @default 12 */
    healingFrames?: number;
}

/**
 * Local fog volumes (theme `atmosphere.localFogVolumes`, UE
 * `ALocalFogVolume` port). `enabled` is the only structural knob — the node
 * is absent from the graph when off. The instance data (transforms, densities,
 * colors) lives in per-context uniforms fed by `AtmosphereSystem`, so every
 * parameter edit applies on the next frame without a rebuild.
 */
export interface ILocalFogVolumesConfig {
    enabled: boolean;
}

export type ToneMappingMode =
    | "none"
    | "linear"
    | "reinhard"
    | "cineon"
    | "aces"
    | "agx"
    | "agx-punchy"
    | "neutral";

/** Anti-aliasing strategy: "none" | "taa" | "smaa" | "fsr" (mutually exclusive). */
export type AntialiasingMode = "none" | "taa" | "smaa" | "fsr";

/**
 * FSR3-shaped temporal upscale config (VRM side; vendored pmndrs/upscaler
 * core). `ratio` is the per-axis upscale ratio (display / render) the scene
 * pass runs at (1 = native-AA mode); `sharpness` is the RCAS amount. WebGPU
 * only.
 */
export interface IFSRConfig {
    /**
     * Per-axis upscale ratio (display / render) the scene pass runs at while
     * dynamic resolution is off; 1 = native-AA mode. Dynamic resolution varies
     * the ratio between 1 / max and 1 / min resolution fraction instead.
     */
    ratio: number;
    /** RCAS sharpness (0..1). */
    sharpness: number;
    /** UE's dynamic resolution heuristic (r.DynamicRes.*); see `IDynamicResolutionConfig`. */
    dynamicResolution: IDynamicResolutionConfig;
}

/**
 * Dynamic resolution config, mirroring the VRM side of
 * `IDynamicResolutionSettings` (the port of UE's r.DynamicRes.* cvars).
 * `enabled` off keeps the FSR `ratio` fixed.
 */
export interface IDynamicResolutionConfig extends IDynamicResolutionSettings {
    enabled: boolean;
}

/**
 * Screen-space reflections config (VRM side, mirrors the theme-facing
 * `ISSREffect` from `@flywave/flywave-datasource-protocol`). The SSR pass
 * itself is gated on `enabled`; WHICH pixels reflect is decided per object
 * through `MapRenderingManager.addReflectiveObject` (material MRT mask), not
 * here.
 */
export interface ISSRConfig {
    enabled: boolean;
    /** Reflection pass resolution relative to the drawing buffer (0.25–1). */
    resolutionScale: number;
    /** Maximum ray march distance in meters. */
    maxRayDistance: number;
    /** Binary-search refinement steps after a coarse-march crossing. */
    binarySearchIterations: number;
    /** View-space surface thickness for hit acceptance (meters). */
    thickness: number;
    /** Screen-UV margin where reflections fade toward the border. */
    edgeFade: number;
    /** Roughness at/above which reflections fade to zero. */
    maxRoughness: number;
    /** Global reflection strength multiplier. */
    intensity: number;
    /** Debug visualization mode (0 off; see ISSREffect.debug). */
    debug: number;
}

/**
 * Screen-space ambient occlusion config. Mirrors three's `SSAONode` knobs
 * (Vogel-disk sampling with a depth-aware blur denoiser). Everything except
 * `enabled` feeds uniforms / JS-side node props, so edits never rebuild the
 * node graph (see MapRenderingManager.syncConfigToViewRenderManager).
 */
/** Mirrors the theme-facing `ISharpenEffect` from datasource-protocol. */
export interface ISharpenConfig {
    enabled: boolean;
    /** Sharpening strength (center-minus-cross mix); 0.25–0.5 is the useful range. */
    amount: number;
}

/**
 * Screen-space contact shadow config (UE `CastScreenSpaceShadowRay` port).
 * Requires the atmosphere sun (wired when the CSM node exists); `enabled` is
 * the only graph-structural field, the rest are uniform-fed.
 */
export interface IScreenSpaceShadowConfig {
    enabled: boolean;
    /** UE `ContactShadowLength`: screen-height fraction, or meters with `lengthInWorldSpace`. Defaults to 0.1. */
    length: number;
    /** UE `bContactShadowLengthInWS`. Defaults to false. */
    lengthInWorldSpace: boolean;
    /** UE `ContactShadowCastingIntensity` [0, 1]. Defaults to 1. */
    castingIntensity: number;
    /** Debug visualization selector (0 off; 1 depth, 2 dir, 3 center, 4 occ, 5 vis, 6 hit). */
    debug: number;
}

export interface ISSAOConfig {
    enabled: boolean;
    /**
     * Where the AO factor is applied:
     *  - "post": multiplied onto the whole frame color in the composite —
     *    darkens sunlit faces too (physically wrong, works for every material).
     *  - "material": the SSAO texture is exposed via
     *    `viewRenderManager.ssaoFactorTextureNode` and materials that opt in
     *    (see @flywave/flywave-materials AoStandardMaterial) multiply it onto
     *    their INDIRECT (IBL) term only — the post multiply is skipped.
     *    Changing this rebuilds the graph once.
     */
    applyMode: "post" | "material";
    /** World-space occlusion gather radius (meters). */
    radius: number;
    /** Occlusion strength multiplier (1 = three's default). */
    intensity: number;
    /** Angle bias suppressing self-occlusion on near-flat surfaces. */
    bias: number;
    /** Vogel-disk sample count per pixel (8–32; runtime cost scales linearly). */
    samples: number;
    /** Blur edge-rejection strength relative to the AO radius. */
    blurSharpness: number;
    /** AO pass resolution relative to the drawing buffer (0.25–1). */
    resolutionScale: number;
    /**
     * Distance fade (UE-style): view distance in meters where the AO signal
     * starts fading toward neutral, and where it is fully gone. three's disk
     * sampler has no per-sample depth rejection, so far, grazing terrain
     * self-occludes in banded false-occlusion stripes — the fade keeps the
     * contact darkening near the camera and silences the far field.
     */
    fadeStart: number;
    fadeEnd: number;
}

/**
 * Automatic exposure (eye adaptation) config — UnrealEngine's histogram eye
 * adaptation (Lens → Exposure). Every field is uniform/live: toggling or
 * retuning does not rebuild the graph.
 */
export interface IAutoExposureConfig {
    /**
     * Enable the adaptation loop: a small luminance tap of the pre-tonemap
     * chain is read back asynchronously (250 ms throttle) and the exposure
     * adapts per frame.
     */
    enabled: boolean;
    /** Exposure compensation multiplier on the adapted exposure. Defaults to 1. */
    key: number;
    /** Histogram percentile where the low-luminance outlier trim stops (%). Defaults to 10. */
    lowPercent: number;
    /** Histogram percentile where the high-luminance outlier trim starts (%). Defaults to 90. */
    highPercent: number;
    /** Lowest adapted scene luminance (linear units). Defaults to 0.03. */
    minBrightness: number;
    /** Highest adapted scene luminance (linear units). Defaults to 8. */
    maxBrightness: number;
    /** Adaptation speed when the scene brightens (EV/s, log2 domain). Defaults to 3. */
    speedUp: number;
    /** Adaptation speed when the scene darkens (EV/s, log2 domain). Defaults to 1. */
    speedDown: number;
    /** Histogram low bound in log2 luminance. Defaults to -8. */
    histogramLogMin: number;
    /** Histogram high bound in log2 luminance. Defaults to 4. */
    histogramLogMax: number;
}

/**
 * Local exposure (UE 5.8.4 Lens → Local Exposure, bilateral-grid method).
 * Decomposes the frame into a base layer (lowered contrast) and a detail
 * layer, so highlights compress and shadows lift without touching local
 * detail. Every field is uniform-fed; only `enabled` is graph-structural.
 */
export interface ILocalExposureConfig {
    /** Toggling rebuilds the graph once. */
    enabled: boolean;
    /** Base-layer contrast above middle grey (UE Highlight Contrast Scale). 0.6–1; < 1 enables the effect. Defaults to 1. */
    highlightContrastScale: number;
    /** Base-layer contrast below middle grey (UE Shadow Contrast Scale). 0.6–1; < 1 lifts shadows. Defaults to 1. */
    shadowContrastScale: number;
    /** Detail-layer strength (UE Detail Strength). Defaults to 1. */
    detailStrength: number;
    /** Blend of the blurred luminance into the bilateral base layer (UE Blurred Luminance Blend). Defaults to 0.6. */
    blurredLuminanceBlend: number;
    /** Gaussian kernel size in percent of the half-res view width (UE Blurred Luminance Kernel Size Percent). Defaults to 50. */
    blurredLuminanceKernelSizePercent: number;
    /** Logarithmic middle-grey adjustment (UE Middle Grey Bias): −1 = 2× darker, 1 = 2× brighter. Defaults to 0. */
    middleGreyBias: number;
    /** Base-layer log-luminance above which the highlight threshold soft-knee starts (UE Highlight Threshold). Defaults to 0. */
    highlightThreshold: number;
    /** Base-layer log-luminance below which the shadow threshold soft-knee starts (UE Shadow Threshold). Defaults to 0. */
    shadowThreshold: number;
    /** Highlight threshold knee softness (UE Highlight Threshold Strength). Defaults to 1. */
    highlightThresholdStrength: number;
    /** Shadow threshold knee softness (UE Shadow Threshold Strength). Defaults to 1. */
    shadowThresholdStrength: number;
}

export interface IViewRenderConfig {
    aerialPerspective: IAerialPerspectiveConfig;
    bloom: IBloomConfig;
    vignette: IVignetteConfig;
    brightnessContrast: IBrightnessContrastConfig;
    hueSaturation: IHueSaturationConfig;
    sepia: ISepiaConfig;
    colorGradingLUT: IColorGradingLUTConfig;
    fogLight: IFogLightConfig;
    decals: IDecalsConfig;
    ssr: ISSRConfig;
    ssao: ISSAOConfig;
    sharpen: ISharpenConfig;
    screenSpaceShadow: IScreenSpaceShadowConfig;
    autoExposure: IAutoExposureConfig;
    localExposure: ILocalExposureConfig;
    fsr: IFSRConfig;
    outline: IOutlineConfig;
    taa: ITemporalAntialiasConfig;
    clouds?: ICloudsConfig;
    heightFog: IHeightFogConfig;
    volumetricFog: IVolumetricFogConfig;
    localFogVolumes: ILocalFogVolumesConfig;
    lensFlare: ILensFlareConfig;
    toneMappingMode: ToneMappingMode;
    antialiasing: AntialiasingMode;
}

import type { TranslucentLayerEffect } from "./TranslucentLayerEffect";

export interface IViewRenderManager {
    readonly config: IViewRenderConfig;
    /** Current FSR node of the built graph (undefined unless fsr mode). */
    readonly m_fsrNode?: unknown;
    bloomObjects: Set<THREE.Object3D>;
    bloomIgnoreObjects: Set<THREE.Object3D>;
    /**
     * Fog lights registered for the volumetric halo pass, keyed by def with
     * the def's geo position projected to the world frame (filled on add).
     */
    fogLights: Map<IFogLightDef, THREE.Vector3>;
    /**
     * Per-frame light uniform refresh (world → camera-relative view space).
     * Called from `MapView.render` right before the frame is submitted; cheap
     * (≤ capacity vector transforms).
     */
    updateFogLights(
        cameraWorldPosition: THREE.Vector3,
        cameraWorldMatrixInverse: THREE.Matrix4
    ): void;
    /**
     * Decals registered for the projected-decal composite, keyed by def with
     * the def's geo placement projected to the world frame (filled on add).
     */
    decals: Map<IDecalDef, IDecalWorldFrame>;
    /**
     * Loaded decal textures by def; written by the async texture loads and
     * copied into the uniform texture slots each frame.
     */
    decalTextures: Map<IDecalDef, THREE.Texture>;
    /**
     * Per-frame decal uniform refresh (world → camera-relative view space),
     * same contract as {@link updateFogLights}.
     */
    updateDecals(cameraWorldPosition: THREE.Vector3, cameraWorldMatrixInverse: THREE.Matrix4): void;
    /**
     * Per-frame camera displacement for the velocity MRT. The scene renders
     * relative-to-eye, so the render camera's matrices hold no translation;
     * this supplies the geo camera's frame-to-frame motion (see
     * `ViewRenderManager.ensureCameraTranslationTerm`). Same call site as
     * {@link updateFogLights}.
     */
    updateCameraTranslation(cameraWorldPosition: THREE.Vector3): void;
    /**
     * NDC velocity (current − previous) for an arbitrary RTE world point, for
     * consumers that know the point per FRAGMENT (fullscreen resolve
     * materials). Uses the same unjittered view-projection pair and camera
     * delta as the scene pass's velocity MRT. Optional: managers without a
     * temporal consumer need not implement it.
     *
     * @param worldPos - RTE world position node (vec3)
     * @returns the velocity node, or null when no temporal consumer exists (the
     *   caller must then leave its material MRT untouched)
     */
    buildPerPixelVelocityNode?(worldPos: unknown): unknown;
    /**
     * Whether the scene pass currently carries the velocity MRT (FSR/TAA
     * graph). Gate for the Nanite per-instance velocity (this manager is
     * passed as the `NaniteVelocityProvider`). Optional: managers without a
     * temporal consumer need not implement it.
     */
    readonly velocityMrtActive?: boolean;
    /**
     * Counts a rendered frame for the dynamic resolution heuristic's GPU cost
     * probe. Called after every rendered frame; a no-op while the FSR
     * antialiasing or its dynamic resolution is off.
     */
    countRenderedFrame(): void;
    /**
     * Forgets the dynamic resolution history and resumes at full resolution
     * (UE's `ResetInternal`), for a hitch that is not the frame's own cost.
     */
    resetDynamicResolution(): void;
    /** Resolution fraction the dynamic resolution heuristic renders at (1 = display); NaN while it is off. */
    readonly dynamicResolutionFraction: number;
    /**
     * UE `EPrimaryScreenPercentageMethod::TemporalUpscale`: the primary view is
     * rendered below the output resolution and reconstructed by a temporal
     * upscaler (FSR here — the only mode that also scales the scene pass, see
     * `getScenePassSize`). Only this method gets the Nanite
     * `r.Nanite.ViewMeshLODBias` compensation: UE drops to `SpatialUpscale`
     * unless the AA method is temporal-accumulation based
     * (SceneRendering.cpp:3658-3668), so spatial-only modes keep the
     * scene-pass pixel target as is.
     */
    readonly isTemporalUpscaling: boolean;
    /**
     * Decides the scene pass resolution for the frame in progress (the dynamic
     * resolution heuristic), idempotent within a frame. Call it before
     * `getScenePassSize` when a consumer must share the scene pass's pixel grid.
     */
    prepareScenePassResolution(): void;
    /**
     * Pixel size of the scene pass render target for the frame in progress:
     * floor(drawing buffer × the pass's resolution scale). Consumers that
     * address the scene pass in texels (the Nanite view) use this size, not
     * the drawing buffer — with FSR the two differ.
     */
    getScenePassSize(target: THREE.Vector2): THREE.Vector2;
    /**
     * Measured GPU cost of one frame in ms under the FSR path: three's render
     * passes plus the FSR core's compute passes. 0 until the first readback
     * lands, and on backends without `timestamp-query`.
     */
    readonly frameGpuMs: number;
    /** Objects registered for the selective outline pass (see MapRenderingManager). */
    outlineObjects: Set<THREE.Object3D>;
    translucentLayerEffect?: TranslucentLayerEffect;
    /** Register a post-process material (dedup by identity). */
    addPostProcessMaterial(material: PostProcessMaterial): void;
    /** Unregister a post-process material. */
    removePostProcessMaterial(material: PostProcessMaterial): void;
    exposure: { value: number };
    gpuPicking: boolean;
    /**
     * Invoked when an async post-effect load finished and flagged
     * `needsUpdate` outside the frame loop; the host schedules a frame
     * (MapView.update) so the change shows on a static map.
     */
    onNeedsRender?: () => void;
    /** Camera-relative camera the pass renders with (produces the pickDepth MRT). */
    readonly renderCamera?: THREE.Camera;
    render(scene: THREE.Scene, camera: THREE.Camera): void;
    setSize(width: number, height: number): void;
    dispose(): void;
    needsUpdate: boolean;
    /**
     * Swaps the color-grading LUT texture asynchronously without a graph
     * rebuild (the texture slot is persistent). `""` restores the neutral
     * identity LUT.
     */
    setLutUrl(url: string): void;
    setLensFlareConfig(config: ILensFlareConfig): void;
    /**
     * Writes the uniform-fed post-effect parameters (bloom strength/radius/
     * threshold, vignette, analytic grading, LUT opacity, SSR config) into the
     * live graph without rebuilding it. Called by
     * `MapRenderingManager.syncConfigToViewRenderManager` after the config
     * copy; these fields are excluded from its rebuild fingerprint.
     */
    applyUniformParams(): void;
    getColorTexture(): THREE.Texture | null;
    getDepthTexture(): THREE.Texture | null;
    readDepthAsync(ndc: THREE.Vector2 | THREE.Vector3): Promise<number | null>;
    readDepth(ndc: THREE.Vector2 | THREE.Vector3): number | null;
    /**
     * Synchronous depth + pickId lookup from the slot cache; null when no
     * readback is available yet (cold pixel / camera moved), pickId 0 when
     * the GPU definitively answered "sky".
     */
    readPickSync(ndc: THREE.Vector2 | THREE.Vector3): { depth: number; pickId: number } | null;
    /** Resolves a pickId to the object rendered with it (prunes stale). */
    getPickedObject(pickId: number): THREE.Object3D | undefined;
    /** Camera-relative render camera for unprojecting GPU depth. */
    readonly pickCamera?: THREE.Camera;
    /**
     * Stable TextureNode carrying the current SSAO factor texture (1×1 white
     * until SSAO is on; the value swaps across graph rebuilds without one).
     * AO-aware materials (AoStandardMaterial.aoFactorNode) sample it.
     */
    readonly ssaoFactorTextureNode: THREE.TextureNode;
}
