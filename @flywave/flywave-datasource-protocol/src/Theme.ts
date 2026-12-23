/* Copyright (C) 2025 flywave.gl contributors */

import { type GeoCoordinatesLike } from "@flywave/flywave-geoutils";
import { type Vector3Like } from "@flywave/flywave-geoutils/math/Vector3Like";

import {
    type AerialPerspectiveConfig,
    type CloudConfig,
    type StarsConfig
} from "./AtmosphereConfig";
import { type JsonExpr, type JsonValue } from "./Expr";
import { type InterpolatedPropertyDefinition } from "./InterpolatedPropertyDefs";
import { type PostEffects, ITranslucentLayerConfig } from "./PostEffects";
import {
    type BaseTechniqueParams,
    type BasicExtrudedLineTechniqueParams,
    type ExtrudedPolygonTechniqueParams,
    type FillTechniqueParams,
    type LineTechniqueParams,
    type MarkerTechniqueParams,
    type Pickability,
    type PointTechniqueParams,
    type SegmentsTechniqueParams,
    type ShaderTechniqueParams,
    type SolidLineTechniqueParams,
    type StandardExtrudedLineTechniqueParams,
    type StandardTechniqueParams,
    type TerrainTechniqueParams,
    type TextTechniqueParams,
    type Tile3DBatchMeshTechniqueParams
} from "./TechniqueParams";

/**
 * Map theme is used to define what features are shown and how the map is styled, for example
 * which lightning is used or whether fog should be displayed.
 */
export interface Theme {
    /**
     * The URI of the JSON schema describing themes.
     */
    $schema?: string;

    /**
     * The base `Theme`s or `theme` URLs to extend.
     *
     * @remarks
     * If used, base themes are loaded first, and then all the properties from inherited theme
     * overwrite these defined in base theme.
     */

    extends?: string | Theme | FlatTheme | Array<string | Theme | FlatTheme>;

    /**
     * Actual URL the theme has been loaded from.
     */
    url?: string;

    enableShadows?: boolean;

    /**
     * Nanite runtime configuration (UE 5.8.4 Nanite 的对应旋钮). Omitted entries keep
     * the engine defaults; applied by `MapView` whenever the theme (or a theme patch)
     * carries this section.
     */
    nanite?: NaniteThemeConfig;

    /**
     * Color to be used as a clear background - no map objects.
     * @format color-hex
     */
    clearColor?: string;

    /**
     * Alpha to be used as a clear background - no map objects.
     * @format 0-1
     */
    clearAlpha?: number;

    /**
     * Define the default text style for styling labels and texts.
     */
    defaultTextStyle?: TextStyleDefinition;

    /**
     * Define the lightning available on the three.js scene.
     */
    lights?: Light[];

    /**
     * Define the style of the sky presented in the map scene.
     *
     * @remarks
     * Only effective when atmosphere is disabled or in planar projection mode.
     * In spherical (globe) mode with atmosphere enabled, the physical sky node
     * (atmospheric scattering + sun + moon + stars) takes over.
     */
    sky?: Sky;

    /**
     * Atmosphere, clouds, and celestial body configuration.
     *
     * @remarks
     * Only effective in spherical (globe) projection mode. In planar mode,
     * the atmosphere system is inactive and {@link Theme.sky} is used instead.
     */
    atmosphere?: AtmosphereThemeConfig;

    /**
     * Define the fog used in the map scene.
     */
    fog?: Fog;

    /**
     * The definitions exported by these theme.
     */
    definitions?: Definitions;

    /**
     * Map styles available for datasources used to render the map.
     */
    styles?: Styles;

    /**
     * Define the style to render different types of text used on the map.
     */
    textStyles?: TextStyleDefinition[];

    /**
     * List available fonts to be used while rendering text.
     */
    fontCatalogs?: FontCatalogConfig[];

    /**
     * Optional images to be rendered on the map view.
     */
    images?: ImageDefinitions;

    /**
     * Image textures to be used while rendering geometries on the map view.
     */
    imageTextures?: ImageTexture[];

    /**
     * Optional environment map for reflections and lighting.
     *
     * @remarks
     * Defines a global environment map that can be used for reflections and lighting
     * in the scene. Can be either a cube map or an equirectangular map.
     */
    environment?: EnvironmentMapDefinition | EquirectangularEnvironmentMapDefinition;

    /**
     * Optional list of [[ThemePoiTableDef]]s.
     */
    poiTables?: PoiTableRef[];

    /**
     * Optional list of symbolic priorities for the object
     * created using this {@link Theme}.
     *
     * @remarks
     * The attribute `styleSet` and `category` of the [[Technique]]
     * are used together with [[Theme.priorities]] to sort
     * the objects created using this {@link Theme}, for example:
     *
     *
     * ```json
     * {
     *      "priorities": [
     *          { "group": "tilezen", "category": "outline-1" }
     *      ],
     *      "styles": [
     *          {
     *              "technique": "solid-line",
     *              "styleSet": "tilezen",
     *              "category": "outline-1"
     *          }
     *      ]
     * }
     * ```
     */
    priorities?: StylePriority[];

    /**
     * Optional list of priorities for the screen-space
     * objects created using this style.
     *
     * @remarks
     * The name of the `category` attribute of the screen-space
     * technique (e.g. `"text"`) must match on the strings
     * defined by this [[Theme.labelPriorities]], for example:
     *
     * ```json
     * {
     *      "labelPriorities": [
     *          "continent-labels",
     *          "country-labels",
     *          "state-labels"
     *      ],
     *      "styles": [
     *          {
     *              "technique": "text",
     *              "category": "state-labels"
     *          }
     *      ]
     * }
     * ```
     */
    labelPriorities?: string[];

    /**
     * Post effects configuration for the map rendering manager.
     */
    postEffects?: PostEffects;

    /**
     * Tone mapping exposure value for the renderer.
     */
    toneMappingExposure?: number;

    /**
     * Tone mapping mode for the renderer.
     * @default "agx-punchy"
     */
    toneMappingMode?: ToneMappingMode;

    /**
     * Lens flare effect configuration.
     *
     * @remarks
     * Only effective in spherical (globe) projection mode with atmosphere
     * enabled. Simulates atmospheric lens artifacts (ghosts, halo, glare,
     * bloom) when looking towards the sun.
     */
    lensFlare?: LensFlareThemeConfig;
}

/**
 * Lens flare effect configuration for the {@link Theme}.
 */
export interface LensFlareThemeConfig {
    /**
     * Enable the lens flare effect.
     * @default false
     */
    enabled?: boolean;

    /**
     * Intensity of the bloom component (soft glow around the sun).
     * @default 1.0
     */
    bloomIntensity?: number;

    /**
     * Intensity of ghost artifacts (colored circular reflections).
     * @default 1.0
     */
    ghostIntensity?: number;

    /**
     * Intensity of the halo ring around the sun.
     * @default 1.0
     */
    haloIntensity?: number;

    /**
     * Intensity of the glare (star-burst spikes radiating from the sun).
     * @default 1.0
     */
    glareIntensity?: number;
}

/**
 * Tone mapping modes supported by the renderer.
 *
 * @remarks
 * `"none"` is the pass-through mode: authored (unlit) colors reach the output
 * unchanged, matching classic renderers that never tone-map the map (the
 * `ViewRenderManager` output pass handles it and skips the dithering step).
 */
export type ToneMappingMode =
    | "none"
    | "linear"
    | "reinhard"
    | "cineon"
    | "aces"
    | "agx"
    | "agx-punchy"
    | "neutral";

/**
 * A type representing symbolic render orders.
 */
export interface StylePriority {
    /**
     * The group of this `StylePriority`.
     */
    group: string;

    /**
     * The category of this `StylePriority`.
     */
    category?: string;
}

/**
 * Analytic exponential height fog (`HeightFogConfig`), ported from
 * UnrealEngine's ExponentialHeightFog: a density field
 * `density · exp(−falloff · (height − fogHeight))` integrated analytically
 * along the view ray, plus a directional inscattering lobe around the sun.
 * Distances are meters; the fog lives over tens-of-km scales at most.
 *
 * Every parameter is uniform-fed — slider edits apply on the next frame
 * without a pipeline rebuild. Toggling `enabled` is structural (one
 * pipeline rebuild).
 */
export interface HeightFogConfig {
    /**
     * Enable the height fog pass. It renders after the aerial perspective
     * and before lens flare / bloom.
     *
     * @default false
     */
    enabled?: boolean;

    /**
     * Fog density at `height`, per meter along the view ray. 0 disables the
     * fog optically even when `enabled`.
     *
     * Range: `[0, 1]`. As a reference point, `0.0006` gives roughly 50%
     * transmittance over ~1 km of horizontal ray at the fog height.
     *
     * @default 0.0006
     */
    density?: number;

    /**
     * Height (m above the ellipsoid surface) where the density equals
     * `density`. The engine evaluates heights radially from the surface point
     * below the camera, which is exact enough for the ranges fog lives over.
     *
     * @default 20
     */
    height?: number;

    /**
     * Height falloff, per meter: how quickly density thins above `height`
     * (`0.02` ≈ scale height of 50 m).
     *
     * Range: `[0, +∞)`.
     *
     * @default 0.02
     */
    falloff?: number;

    /**
     * Distance (m) where the fog starts. `0` fogs from the camera.
     *
     * @default 0
     */
    startDistance?: number;

    /**
     * Maximum fog opacity, `1` = fully opaque fog allowed, `0.7` caps the
     * fog at 70% coverage (scene keeps 30% visibility).
     *
     * Range: `[0, 1]`.
     *
     * @default 1
     */
    maxOpacity?: number;

    /**
     * Fog inscattering color, `"#rgb"`, `"#rgba"`, `"#rrggbb"` or
     * `"#rrggbbaa"`. Converted into the renderer's linear working space.
     *
     * @default "#a8b8c8"
     */
    inscatteringColor?: string;

    /**
     * Directional inscattering color — the sun-facing glow inside the fog.
     * Multiplied by a HenyeyGreenstein phase lobe around the sun direction.
     *
     * @default "#fff0dd"
     */
    directionalInscatteringColor?: string;

    /**
     * HenyeyGreenstein anisotropy of the directional inscattering lobe: `0` is
     * uniform, values approaching `1` concentrate the glow into the sun
     * direction (forward scattering — the "fog lit from behind" look). The
     * default matches UnrealEngine's volumetric fog phase (`0.7`), which its
     * matching-exponential-fog mode shares.
     *
     * Range: `[0, 1)`.
     *
     * @default 0.7
     */
    phaseG?: number;

    /**
     * Distance (m) where the directional inscattering starts accumulating.
     *
     * Unused: the directional lobe uses UE's `PROJECT_EXPFOG_MATCHES_VFOG`
     * path (`HenyeyGreensteinPhase`), which forces the directional start
     * distance to 0 (`DirectionalInscatteringStartDistance = 0.0` in
     * HeightFogCommon.ush). Kept for theme compatibility.
     *
     * @default 1000
     */
    directionalInscatteringStartDistance?: number;

    /**
     * Shadow-carved fog: shadow-map samples along the view ray (stratified by
     * fog density) darken the directional inscattering where buildings and
     * trees block the sun — light shafts through the fog. With nothing in
     * shadow the result equals the closed-form integral. Toggling it rebuilds
     * the pipeline once.
     *
     * @default true
     */
    shadows?: boolean;

    /**
     * Distance (m) sky pixels integrate the fog over, blending the horizon
     * into the fog layer. Shorter distances leave more sky visible through
     * the fog; the exponential falloff keeps tall sky angles clear either way.
     *
     * Range: `[1000, +∞)`.
     *
     * @default 50000
     */
    skyDistance?: number;

    /**
     * How much the sky and the sun light the fog's colors, `0..1`. At `1` the
     * inscattering colors act as scattering albedos: the ambient term takes
     * the sky radiance behind the receiver (warm toward a setting sun, cool
     * away from it, dark at night) and the directional term takes the sun
     * illuminance (the sun's transmitted color, fading below the horizon). At
     * `0` the colors are used as they are.
     *
     * Range: `[0, 1]`.
     *
     * @default 1
     */
    skyLightInfluence?: number;

    /**
     * Second height-fog layer (UnrealEngine `SecondFogData`): a second
     * density/falloff pair whose line integral is added to the first fog's,
     * giving two stacked falloffs — a dense ground layer under a thinner,
     * higher haze. See {@link SecondHeightFogConfig}.
     *
     * Omit it for a single fog. With both layers present the observer-height
     * clamp keeps the lower of the two layers' caps (UE `InitFogConstants`).
     *
     * @default undefined (single fog)
     */
    secondFog?: SecondHeightFogConfig;
}

/**
 * Froxel volumetric fog (`atmosphere.volumetricFog`), the UE 5.8.4
 * `UExponentialHeightFogComponent` volumetric settings ported onto the same
 * exponential height-fog density profile. The froxel grid is integrated on
 * the GPU, then sampled by the analytic height fog pass, which excludes its
 * own contribution over the volumetric coverage (UE
 * `PROJECT_EXPFOG_MATCHES_VFOG`). The global density/extinction still comes
 * from {@link HeightFogConfig} — UE reads them from the same component.
 *
 * WebGPU only: the compute froxel grid has no WebGL2 path, so the pass is
 * skipped entirely on the WebGL backend (the analytic fog stays as before).
 * Every value here is uniform-fed; only `enabled`, `gridPixelSize`,
 * `gridSizeZ` and `filteringQuality` are structural (one pipeline rebuild).
 */
export interface VolumetricFogConfig {
    /**
     * Enable the volumetric froxel pass. Requires WebGPU and a spherical
     * (globe) projection; silently ignored on the WebGL2 fallback.
     *
     * @default false
     */
    enabled?: boolean;

    /**
     * Distance (m) the froxel grid covers past `startDistance`. UE stores
     * `VolumetricFogDistance = 6000 cm` on the component and adds
     * `StartDistance` to it before entering the scene
     * (`SceneCore.cpp:430`: `max(Start + Distance, 0)`).
     *
     * Range: `[0, +∞)`; negative values are clamped to 0.
     *
     * @default 60
     */
    distance?: number;

    /**
     * Distance (m) from the camera where the froxel grid starts. The
     * consumer hard-cuts volumetric scattering closer than this (UE
     * `VolumetricFogStartDistance`, `FogRendering.cpp:200`).
     *
     * Range: `[0, +∞)`.
     *
     * @default 0
     */
    startDistance?: number;

    /**
     * Distance (m) over which the integrated scattering fades in from the
     * camera. `0` means fully present from the first slice (the kernel then
     * uses `1e10` for the inverse fade distance, UE `FogRendering.cpp:441`).
     *
     * Range: `[0, +∞)`.
     *
     * @default 0
     */
    nearFadeInDistance?: number;

    /**
     * HenyeyGreenstein anisotropy of the fog's sun lobe. UE clamps this into
     * `[-0.99, 0.99]` in `SceneCore.cpp:418`; negative values scatter
     * backward, positive values concentrate the glow around the sun.
     *
     * Range: `[-0.99, 0.99]`.
     *
     * @default 0.2
     */
    scatteringDistribution?: number;

    /**
     * Fog albedo, `"#rgb"` / `"#rrggbb"` etc., converted into the renderer's
     * linear working space. UE's component default is `FColor::White`.
     *
     * @default "#ffffff"
     */
    albedo?: string;

    /**
     * Fog emissive color, same formats as {@link albedo}. UE's component
     * leaves `FLinearColor` zero-initialized (black).
     *
     * @default "#000000"
     */
    emissive?: string;

    /**
     * Multiplier on the extinction read from the height-fog density profile.
     * UE clamps it to `[0, +∞)` (`SceneCore.cpp:429`).
     *
     * Range: `[0, +∞)`.
     *
     * @default 1
     */
    extinctionScale?: number;

    /**
     * Froxel grid cell size in scene-pass pixels (UE
     * `r.VolumetricFog.GridPixelSize`). Smaller values resolve finer fog at
     * a larger compute cost; structural — changing it rebuilds the graph.
     *
     * Range: `[4, 64]`.
     *
     * @default 16
     */
    gridPixelSize?: number;

    /**
     * Number of froxel slices along the view Z axis (UE
     * `r.VolumetricFog.GridSizeZ`). Structural — changing it rebuilds.
     *
     * Range: `[8, 256]`.
     *
     * @default 64
     */
    gridSizeZ?: number;

    /**
     * Consumer lookup filtering quality: `0` trilinear, `1` bicubic,
     * `2` manual tri-linear with bicubic XY (UE `VolumetricFogFilterQuality`).
     * Structural — changing it rebuilds the graph.
     *
     * Range: integer `[0, 2]`.
     *
     * @default 0
     */
    filteringQuality?: number;

    /**
     * Inject local fog volumes (theme `atmosphere.localFogVolumes`) into the
     * froxel medium, and exclude the volumetric-fog-covered segment from the
     * analytic LFV integral. UE `r.LocalFogVolume.RenderIntoVolumetricFog`
     * (LocalFogVolumeRendering.cpp:31-34, default 1). Structural — changing it
     * rebuilds the graph; the froxel kernel gates the injection loop at build
     * time.
     *
     * @default true
     */
    localFogVolumes?: boolean;

    /**
     * Inject declarative fog volumes (theme `atmosphere.fogVolumes`) into the
     * froxel medium. This is the flywave counterpart of UE's MD_Volume mesh
     * voxelization (`VoxelizeFogVolumePrimitives`, called after MaterialSetupCS
     * in `VolumetricFog.cpp:1900`): the engine has no compute fallback, so the
     * additive shape evaluation runs inside the froxel MaterialSetup kernel.
     * UE has no volume-count limit; this port caps the set at
     * `FOG_VOLUME_MAX` (16) and the polygon at `FOG_VOLUME_MAX_VERTICES` (64).
     * Structural — changing it rebuilds the graph.
     *
     * @default true
     */
    fogVolumes?: boolean;

    /**
     * Temporal reprojection of the previous frame's light-scattering volume
     * (UE `r.VolumetricFog.TemporalReprojection`, `VolumetricFog.cpp:134-140`).
     * When disabled the volume is recomputed every frame with no history.
     * Structural — changing it rebuilds the graph.
     *
     * @default true
     */
    temporalReprojection?: boolean;

    /**
     * Halton (2/3/5) froxel jitter (UE `r.VolumetricFog.Jitter`,
     * `VolumetricFog.cpp:142-148`). Requires temporal reprojection to be
     * effective (UE `VolumetricFogTemporalRandom`). Structural — changing it
     * rebuilds the graph.
     *
     * @default true
     */
    jitter?: boolean;

    /**
     * Reprojection blend weight when history is valid (UE
     * `r.VolumetricFog.HistoryWeight`, `VolumetricFog.cpp:150-156,327`).
     * Uniform-fed: changing it updates the live node without a rebuild.
     *
     * Range: `[0, 1]` (clamped).
     *
     * @default 0.9
     */
    historyWeight?: number;

    /**
     * Conservative froxel culling against the scene depth (UE
     * `r.VolumetricFog.ConservativeDepth`, `VolumetricFog.cpp:191-197`).
     * Structural — changing it rebuilds the graph.
     *
     * @default true
     */
    conservativeDepth?: boolean;

    /**
     * Number of extra frames to render after history is invalidated (first
     * frame, camera cut, resolution change, structural rebuild) so a static
     * scene converges off the noisy 4-supersample first frame instead of
     * stopping there (engine adaptation of UE's continuous-realtime history;
     * UE relies on `bRealtimeUpdate`, `VolumetricFog.cpp:1617-1626`).
     * With HistoryWeight .9, 12 frames leave (1-.9)^12 ~ 28% of the bad frame.
     *
     * Range: `[0, 120]`; 0 disables healing frames.
     *
     * @default 12
     */
    healingFrames?: number;
}

/**
 * Second height-fog layer — UnrealEngine's `SecondFogData`
 * (`FExponentialHeightFogData`, the data "which is not shared between fogs
 * when multiple fogs are set up on a single UExponentialHeightFogComponent").
 *
 * Units follow {@link HeightFogConfig}: per meter, base-2 exponential
 * `density · exp2(−falloff · Δheight)`. (UnrealEngine edits these ×10 smaller
 * in its UI: `FogDensity 0.02` / `FogHeightFalloff 0.2` there are 0.002 /m and
 * 0.02 /m here.)
 */
export interface SecondHeightFogConfig {
    /**
     * Density at this layer's height, per meter. `0` keeps the layer out of
     * the fog optically, and leaves the single-fog picture bit-identical.
     *
     * Clamped to `[0, 1]` — UnrealEngine's `ClampToValidRanges` ("This might
     * be different from the UI clamp": `FogDensity` 0..10 in its UI units).
     *
     * @default 0
     */
    density?: number;

    /**
     * Height falloff, per meter: how quickly this layer thins above its base.
     *
     * Clamped to `[0, 0.2]` — UnrealEngine's `ClampToValidRanges`
     * (`FogHeightFalloff` 0..2 in its UI units).
     *
     * @default 0.02
     */
    falloff?: number;

    /**
     * Base height of this layer, in meters relative to the first fog's
     * `height` (UE `FogData[1].Height = FogData[0].Height + FogHeightOffset`,
     * SceneCore.cpp).
     *
     * @default 0
     */
    heightOffset?: number;
}

/**
 * A local fog volume — the port of UnrealEngine's `ALocalFogVolume` /
 * `ULocalFogVolumeComponent` (`LocalFogVolumeCommon.ush`). A sphere placed in
 * the world carries its own fog: a radial density `D · (1 − d²/r²)` and a
 * local exponential height layer `D · exp(−falloff · z)` on top, both
 * integrated analytically along the view ray (no raymarching, no render
 * target). Unlike the global height fog this is a bounded medium: fog banks
 * in valleys, mist around a lake, smoke plumes.
 *
 * Units follow the UE shader as ported: extinctions are per meter of the
 * volume (UE's `Transmittance = exp(-OpticalDepth × UniformScale ×
 * CENTIMETER_TO_METER)` reduces to the physical meter path), `radius` is the
 * uniform scale of the (initially unit) sphere.
 *
 * All parameters are uniform-fed: editing any field applies on the next frame
 * without a pipeline rebuild. Adding the first volume or removing the last
 * one is structural (one pipeline rebuild).
 */
export interface LocalFogVolumeConfig {
    /**
     * Geographic center of the volume. `altitude` is the ellipsoidal height in
     * meters (the engine's geographic convention).
     */
    center: {
        longitude: number;
        latitude: number;
        altitude?: number;
    };

    /**
     * Radius (m) of the spherical volume — UE's uniform scale. The volume is
     * a unit sphere scaled uniformly; non-uniform scaling is unsupported
     * (same restriction as the UE component).
     *
     * @default 100
     */
    radius?: number;

    /**
     * Orientation of the volume as `[heading, pitch, roll]` degrees. The
     * volume's local Z axis is the height-fog "up"; the default (all zeros)
     * aligns it with the local ENU frame (east, north, up) at `center`, so a
     * sphere on a hillside gets a level fog layer rather than one aligned
     * with the ECEF axis. Rotating it tilts the height gradient (fog hugging
     * a slope).
     *
     * Range: heading/pitch/roll in degrees, any value.
     *
     * @default [0, 0, 0]
     */
    rotation?: [number, number, number];

    /**
     * Radial fog extinction at the sphere center, per meter (UE
     * `RadialFogExtinction`). The density falls off as `1 − d²/r²` toward the
     * sphere edge, which gives the volume its soft boundary.
     *
     * UE combines the two density terms by their opacity product
     * (`T = 1 − (1−TR)(1−TH)`, LocalFogVolumeCommon.ush), so a non-zero height
     * density needs a non-zero radial density to be visible, and vice versa —
     * a volume with only one of the two terms renders nothing. Both defaults
     * are therefore non-zero.
     *
     * Range: `[0, +∞)`.
     *
     * @default 0.002
     */
    radialFogDensity?: number;

    /**
     * Height-fog extinction at the volume's local `heightFogOffset`, per
     * meter (UE `HeightFogExtinction`). This layer is multiplied with the
     * radial coverage (see {@link radialFogDensity}): it shapes the fog body
     * inside the sphere, it cannot produce a volume on its own.
     *
     * Range: `[0, +∞)`.
     *
     * @default 0.001
     */
    heightFogDensity?: number;

    /**
     * Height falloff of the local layer (UE `HeightFogFalloff` UI value).
     * The shader works in unit-sphere space: the effective falloff is
     * `max(value, 1) × 0.01`, UE's own guard ("avoid artifact when the camera
     * is looking toward the horizon at the level of the offset"). UI values of
     * 500–2500 (unit-space 5–25) are the documented working range.
     *
     * Range: `[1, +∞)` effectively; smaller values behave as `1`.
     *
     * @default 1000
     */
    heightFogFalloff?: number;

    /**
     * Offset of the height layer's reference plane from the sphere center,
     * in unit-sphere coordinates (UE `HeightFogOffset`; the UE documentation
     * uses values around -0.12 … 0.12). Positive values raise the layer.
     *
     * Range: `[-1, 1]` in practice.
     *
     * @default 0
     */
    heightFogOffset?: number;

    /**
     * Distance (m) from the camera where the volume starts being visible
     * (UE `FogStartDistance`). The engine keeps UE's global floor: the value
     * is raised to `max(10, startDistance)` (the default of
     * `r.LocalFogVolume.GlobalStartDistance`, 1000 cm).
     *
     * Range: `[0, +∞)`.
     *
     * @default 0
     */
    startDistance?: number;

    /**
     * Scattering albedo of the medium, `"#rgb"`, `"#rgba"`, `"#rrggbb"` or
     * `"#rrggbbaa"`. Multiplies the lit inscattering (sun + sky), so the
     * volume takes the light's color and level.
     *
     * @default "#ffffff"
     */
    fogAlbedo?: string;

    /**
     * Emissive color of the medium. Added after the albedo term and scaled by
     * the volume's coverage, so it follows the density variation (UE
     * `FogEmissive`).
     *
     * @default "#000000"
     */
    fogEmissive?: string;

    /**
     * HenyeyGreenstein anisotropy of the inscattering: `0` is uniform, values
     * approaching `1` concentrate the glow toward the light (a fog bank
     * backlit by the sun). The UE component's default is `0.2`.
     *
     * Range: `[0, 1)`.
     *
     * @default 0.2
     */
    phaseG?: number;

    /**
     * Blend priority (UE `FogSortPriority`, `[-127, 127]`). Volumes are
     * composited back to front: lower values sort farther away, so a volume
     * with a lower priority sits behind one with a higher priority regardless
     * of distance.
     *
     * @default 0
     */
    sortPriority?: number;
}

/**
 * A declarative fog volume: the flywave counterpart of an Unreal Engine
 * `MD_Volume` mesh placed in the fog (`VoxelizeFogVolumePrimitives`). UE uses
 * the primitive's bounding sphere to pick the Z slice range and evaluates the
 * material's density at each froxel (`VolumetricFogVoxelization.usf:338-358`),
 * writing it additively over the MaterialSetup result
 * (`VolumetricFogVoxelization.cpp:442-445`, `BO_Add, BF_One, BF_One`).
 *
 * Here the "material graph" becomes a declarative shape: the CPU projects the
 * geographic vertices into camera-relative ENU meters (f32 ECEF has ~0.5 m ulp
 * and must never be subtracted on the GPU), and the froxel kernel evaluates
 * sphere/OBB masks exactly as UE's `ComputeVolumeShapeMasking`
 * (`VolumetricFogVoxelization.usf:275-306`) plus an even-odd polygon test.
 * Density units are 1/m; UE's `UnitScale = 1/100` (1/m -> 1/cm) is omitted
 * because this engine's froxel extinction is already 1/m. There is no density
 * clamp: UE's `MaxDensityIntoVolumetricFog` is an LFV-only cvar.
 */
export interface FogVolumeConfig {
    /**
     * Bounding shape, evaluated at every froxel centre. All lengths are meters;
     * geographic positions use the engine's ellipsoidal-height convention.
     */
    shape:
        | {
              /** UE `PRIMITIVE_SPHERE_MODE` (`VolumetricFogVoxelization.usf:161`). */
              type: "sphere";
              center: GeoCoordinatesLike;
              /** Sphere radius (m) = UE's `PrimitiveVolumeBounds.w`. */
              radius: number;
          }
        | {
              /** UE `OBJECT_BOX_MODE` (usf:162), an oriented bounding box. */
              type: "box";
              center: GeoCoordinatesLike;
              /** Full extents (m) along the box's local east/north/up axes. */
              size: { x: number; y: number; z: number };
              /** Yaw about local Up in degrees (ENU = 0). @default 0 */
              heading?: number;
          }
        | {
              /**
               * Vertical prism over a planar polygon. The UE idiom is a large
               * Volume-domain box plus a material mask
               * (`Extinction = density × (1 - insideMask)`); the polygon is that
               * mask expressed declaratively instead of as a texture/custom node.
               */
              type: "polygon";
              /** Ring in geographic coordinates; first vertex need not repeat. */
              coordinates: GeoCoordinatesLike[];
              /** Bottom of the prism, ellipsoidal height in meters. */
              minAltitude: number;
              /** Top of the prism, ellipsoidal height in meters. */
              maxAltitude: number;
              /**
               * Override the auto bounding-sphere radius (m). Needed when
               * `invert` is true so the fog shell has a meaningful outer bound.
               */
              boundsRadius?: number;
          };

    /**
     * Fog outside the shape instead of inside it. UE has no inverse-fog
     * switch; this is the "park polygon outside is fog" client case expressed
     * as `mask = 1 - insideMask` on the Volume material's extinction. The fog
     * is still confined to the shape's bounding sphere (UE
     * `PrimitiveVolumeBounds`), so `boundsRadius` should be set explicitly for
     * inverted polygons.
     *
     * @default false
     */
    invert?: boolean;

    /**
     * Optional ellipsoidal-height band (meters) that additionally masks the
     * declared density — the declarative stand-in for a height mask in UE's
     * Volume material graph (the "park outside is fog" idiom is a ground-hugging
     * fog blanket, not an infinitely tall fog column). The band is intersected
     * with the shape mask: `mask = (invert ? 1-inside : inside) && (fogMinAltitude
     * <= altitude <= fogMaxAltitude)`. Ellipsoidal heights in meters, on the
     * same convention as the shape centres/altitudes; `undefined` means unbounded
     * on that side. The CPU converts them to the volume origin's local frame
     * before upload, so the kernel only compares camera-relative metres.
     */
    fogMinAltitude?: number;
    fogMaxAltitude?: number;

    /**
     * Volume-material extinction, per meter (UE `SubsurfaceData.r`, inferred
     * 1/m from `VolumetricFogVoxelization.usf:347-348`'s `UnitScale = 1/100`
     * and the LFV conversion at `VolumetricFog.usf:239-240`). Range `[0, 65000]`.
     */
    extinction: number;

    /**
     * Scattering albedo (`BaseColor`), same color formats as the height fog.
     * Only `extinction × albedo` is stored in VBufferA (`usf:340,357`).
     *
     * @default "#ffffff"
     */
    albedo?: string;

    /**
     * Emissive color (`EmissiveColor`). UE writes `Emissive × Scale` into
     * VBufferB, NOT `× Extinction` (`usf:358`) — unlike the LFV path.
     *
     * @default "#000000"
     */
    emissive?: string;

    /**
     * Sort priority (UE `FogSortPriority`, clamped to `[-127, 127]`). Higher
     * values sort nearer; volumes over the 16-slot capacity are dropped from
     * the far/low-priority end. Injection itself is additive (order-neutral).
     *
     * @default 0
     */
    sortPriority?: number;
}

/**
 * Atmosphere, clouds, and celestial body configuration.
 *
 * @remarks
 * Only effective in spherical (globe) projection mode.
 */
export interface AtmosphereThemeConfig {
    /**
     * Enable the physical atmosphere rendering pipeline (sky, aerial
     * perspective, lighting).
     *
     * When `false`, the sky node, atmosphere light, environment lighting and
     * both clouds and aerial perspective are disabled together.
     *
     * @default true
     */
    enabled?: boolean;

    /**
     * Unix timestamp in milliseconds used to compute sun and moon positions.
     *
     * The time-of-day is derived from this value; it controls light direction,
     * color temperature (day/sunset/night), moon phase and star visibility.
     * When omitted at runtime, the current wall-clock time is used.
     *
     * Range: any valid Unix epoch milliseconds (e.g. `Date.now()`, or a fixed
     * timestamp like `1710000000000`). No clamping is applied.
     */
    sunTime?: number;

    /**
     * Duration in milliseconds over which `sunTime` changes are smoothly
     * interpolated. Set to `0` for an instant snap to the new sun position.
     *
     * Range: `[0, +∞)`. Recommended `0`–`10000`. Values larger than a few
     * seconds make the sun appear to drift slowly across the sky.
     *
     * @default 2000
     */
    sunTimeTransitionDuration?: number;

    /**
     * Multiplier on the sun's direct light on the scene (terrain, models).
     *
     * The sky, the sun disk and the skylight that fills the shadows keep their
     * physical level, so raising it brightens sunlit surfaces without lifting
     * shadows — unlike `toneMappingExposure`, which scales the whole picture.
     * At `1` the light is the physical sunlight; above that sunlit ground is
     * brighter than the sky would imply, which reads as a stronger sun.
     *
     * Range: `[0, +∞)`. `0` removes the direct sunlight (the scene is lit by
     * the sky only). About `2`–`3` gives a marked sunny look at noon.
     *
     * @default 1
     */
    sunIntensity?: number;

    /**
     * Whether the atmosphere sun light casts shadows on the scene
     * (tiles, 3D models, terrain). Disabling improves performance but removes
     * all sun-direction shadows; cloud self-shadowing is controlled separately
     * inside `clouds`.
     *
     * @deprecated Use {@link Theme.enableShadows} as the single shadow switch.
     * When atmosphere is enabled and `enableShadows` is `true`, the sun light
     * automatically casts shadows. This field is kept for backward
     * compatibility with existing theme JSON and will be removed in a future
     * version.
     *
     * @default true
     */
    sunCastShadow?: boolean;

    /**
     * Number of cascaded shadow maps for the atmosphere sun light.
     *
     * Each cascade renders the shadow-casting scene into its own depth map, so
     * fewer cascades directly reduce per-frame draw calls (a scene with many
     * separate casters pays `cascades × casters` submissions). 2 cascades are
     * usually enough for a street-level view; 4 is the highest quality.
     *
     * Range: `2`–`4` (values outside are clamped). Only effective before the
     * first shadow render; after that, use the constructor-time
     * `MapViewOptions.shadowCascades` (changing it later is ignored with a
     * warning because the per-cascade lights are already built).
     *
     * @default 4
     */
    sunShadowCascades?: number;

    /**
     * Resolution (width = height, pixels) of each cascade's shadow map.
     *
     * Larger maps sharpen distant cascades but cost fill rate and memory
     * (`4 × size²` depth texels at four cascades). Range: `256`–`4096`,
     * rounded to the nearest power of two. Like {@link sunShadowCascades}, this
     * is only effective before the first shadow render; afterwards use
     * `MapViewOptions.shadowMapSize`.
     *
     * @default 2048
     */
    sunShadowMapSize?: number;

    /**
     * Shadow filter used by the sun light.
     *
     * three r186 removed `PCFSoftShadowMap` from WebGPURenderer; `PCFShadowMap`
     * now provides the soft filter. Both values are therefore accepted for
     * backwards compatibility and resolve to the same PCF filter.
     *
     * @default "pcf-soft"
     */
    sunShadowFilter?: "pcf" | "pcf-soft";

    /**
     * Maximum distance (meters) from the camera that receives sun shadows.
     *
     * When omitted, the engine derives the range from the visible scene and
     * the camera height (3 km–20 km). Set a smaller value (e.g. `3000`) for a
     * close-range scene to cull distant casters out of the shadow passes.
     * Use `0` to restore the automatic range.
     *
     * Range: `[0, 200000]`. Values above the hard horizon limit (200 km) are
     * clamped; the sun light stops casting shadows entirely at that range.
     */
    sunShadowMaxDistance?: number;

    /**
     * Multiplier on the adaptive per-cascade receiver normal bias of the sun
     * shadows.
     *
     * The engine derives the bias every frame from each cascade's shadow texel
     * size and the sun elevation (`texelWorldSize / tan(elevation)`, clamped
     * to `[0.02, 15]` m), following the two scaling dimensions UnrealEngine
     * applies to its CSM depth bias. This field scales the derived value,
     * e.g. `2` doubles it to trade tighter shadow contact for acne headroom.
     * Values `<= 0` are ignored.
     *
     * @default 1
     */
    sunShadowNormalBiasScale?: number;

    /**
     * Enable percentage-closer soft shadows (PCSS) on the sun shadow —
     * UnrealEngine's `DirectionalPCSS` (`r.Shadow.CSM` PCSS path).
     *
     * A 16-sample Sobol blocker search estimates the average occluder depth
     * per pixel; the penumbra widens with the occluder-to-receiver distance
     * (`tan(source angle) × distance`, clamped to `sunShadowPCSSMaxFilterSize`),
     * and a 32-sample covariance-elliptical PCF produces contact-hardening
     * shadows that are sharp at contact points and soften with caster
     * distance. The Sobol sampling advances per frame and needs the temporal
     * antialiasing (`postEffects.antialiasing: "taa"`) to resolve into smooth
     * shadows.
     *
     * Toggling this rebuilds the render graph; the angle and filter-size knobs
     * below apply live.
     *
     * @default false
     */
    sunShadowPCSS?: boolean;

    /**
     * Full angular size (degrees) of the sun's light source, driving the PCSS
     * penumbra width — UnrealEngine's directional `Source Angle` (0.5° = the
     * UE default `PCSSParameters.x`). Larger angles soften shadows faster with
     * caster distance.
     *
     * Range: `[0.05, 5]`.
     *
     * @default 0.5
     */
    sunShadowPCSSSourceAngle?: number;

    /**
     * Maximum PCSS filter radius in shadow-map UV (bounds both the penumbra
     * and the blocker-search radius) — `PCSSParameters.y`.
     *
     * Range: `[0.005, 0.5]`.
     *
     * @default 0.1
     */
    sunShadowPCSSMaxFilterSize?: number;

    /**
     * Cloud rendering configuration.
     *
     * - `true` — enable clouds with default settings.
     * - `false` / omitted — clouds disabled.
     * - `object` — enable with fine-grained control (see {@link CloudConfig}).
     *
     * Clouds are rendered by a volumetric raymarcher at reduced resolution
     * with temporal upscale. Enabling has a significant GPU cost; pick a
     * `quality` preset accordingly.
     */
    clouds?: boolean | CloudConfig;

    /**
     * Star catalogue rendering. Omitted — the stars are drawn with the engine
     * default brightness; see {@link StarsConfig} to tune or hide them.
     */
    stars?: StarsConfig;

    /**
     * Aerial perspective (atmospheric scattering over the scene) configuration.
     *
     * - `true` — enable with default settings (distance-based haze/fog tinted
     *   by sky and sun color).
     * - `false` / omitted — disabled.
     * - `object` — fine-grained control (see {@link AerialPerspectiveConfig}).
     *
     * Only takes effect when `enabled` is `true`.
     */
    aerialPerspective?: boolean | AerialPerspectiveConfig;

    /**
     * Analytic exponential height fog: a ground-level density layer integrated
     * analytically along the view ray, with a sun-facing inscattering glow.
     * Rendered after the aerial perspective and before lens flare / bloom;
     * see the `HeightFogConfig` fields below for every knob.
     *
     * @default false (off until enabled)
     */
    heightFog?: HeightFogConfig;

    /**
     * Froxel volumetric fog (UE 5.8.4 volumetric settings of the same
     * `ExponentialHeightFogComponent`): a GPU-integrated 3D fog volume that
     * replaces the analytic fog's own contribution over its coverage and adds
     * forward-scattered sunlight and sky SH in-scattering. Requires WebGPU;
     * the WebGL2 fallback keeps the analytic fog only.
     *
     * @default false (off until enabled)
     */
    volumetricFog?: VolumetricFogConfig;

    /**
     * Local fog volumes: bounded spherical fog volumes placed in the world,
     * each with its own radial and local height density (UE `ALocalFogVolume`
     * port, see {@link LocalFogVolumeConfig}). Rendered after the height fog
     * and before lens flare / bloom, composited back to front.
     *
     * The array replaces the previous one wholesale (same merge rule as other
     * array theme fields). An empty/omitted array turns the pass off.
     *
     * @default [] (off)
     */
    localFogVolumes?: LocalFogVolumeConfig[];

    /**
     * Declarative fog volumes (`FogVolumeConfig`), the flywave equivalent of
     * placing MD_Volume meshes in UE's fog. Injected into the froxel medium when
     * `volumetricFog.fogVolumes` is enabled (the default). The array replaces
     * the previous one wholesale; at most 16 volumes / 64 vertices per polygon
     * are kept, with a one-time console error for dropped entries.
     *
     * @default [] (off)
     */
    fogVolumes?: FogVolumeConfig[];

    /**
     * Whether to render the ground/atmosphere intersection band (the horizon
     * haze that meets the terrain). Disable for a cleaner horizon edge.
     *
     * @default true
     */
    showGround?: boolean;

    /**
     * Whether to use raymarching for atmospheric scattering computation.
     * When `false`, a faster analytical/LUT approximation is used instead.
     * Disable for a perf boost at the cost of physical accuracy near the
     * horizon.
     *
     * @default true
     */
    raymarchScattering?: boolean;

    /**
     * Whether to use the precomputed higher-order scattering texture for
     * multi-scattered light. Produces more realistic sky colors (especially
     * at sunrise/sunset) at a small texture-lookup cost.
     *
     * @default true
     */
    higherOrderScatteringTexture?: boolean;

    /**
     * Whether to compute accurate scattering inside shadowed regions
     * (in-scattering through shadow volumes). Disabling yields slightly
     * cheaper but less physically correct shadow tinting.
     *
     * @default true
     */
    accurateShadowScattering?: boolean;

    /**
     * Whether to correct atmospheric altitude using the ellipsoidal Earth
     * model (WGS84) instead of a sphere. Improves altitude accuracy at
     * mid/high latitudes; negligible visual difference near the equator.
     *
     * @default true
     */
    correctAltitude?: boolean;

    /**
     * Whether to constrain the camera within the atmosphere boundaries.
     * When `true`, zooming out beyond the atmosphere shell keeps the camera
     * clipped to a valid altitude so the sky does not invert or break up.
     *
     * @default true
     */
    constrainCamera?: boolean;

    /**
     * Physical atmosphere parameter overrides.
     *
     * These control the underlying atmospheric scattering model. Changing any
     * value triggers a one-time LUT texture rebuild (a brief hitch).
     *
     * Scale factors (rayleighScale, mieScale) are relative to Earth-standard
     * defaults: 1.0 = normal, 2.0 = double, 0.5 = half.
     */
    atmosphereParams?: {
        /** Rayleigh scattering multiplier (sky blue intensity / atmosphere thickness). @default 1 */
        rayleighScale?: number;
        /** Mie scattering + extinction multiplier (fog / haze amount). @default 1 */
        mieScale?: number;
        /** Ground albedo (0–1, grayscale). Reflectance of the ground affecting sky color near horizon. @default 0.3 */
        groundAlbedo?: number;
        /** Mie phase function G (0–1). Higher = stronger forward-scatter (brighter fog around sun). @default 0.8 */
        miePhaseFunctionG?: number;
        /** Luminance scale override. 0 = auto-computed from solar luminance. Controls overall sky/scene brightness. @default 0 */
        luminanceScale?: number;
    };
}

/**
 * A type representing FLYWAVE themes with all the styleset declarations
 * grouped in one `Array`.
 *
 * @internal This type will merge with {@link Theme}.
 */
export type FlatTheme = Omit<Theme, "styles"> & {
    /**
     * The style rules used to render the map.
     */
    styles?: StyleSet;
};

/**
 * Value definition commons.
 */
export type Definition = JsonValue | InterpolatedPropertyDefinition<JsonValue>;

/**
 * This is the old, more verbose, format of the definitions, to be deprecated
 * @deprecated
 */
export interface VerboseDefinition {
    /**
     * The type of the definition.
     */
    type?: "selector" | "boolean" | "number" | "string" | "color";

    /**
     * The value of the definition.
     */
    value: Definition;

    /**
     * The description of the definition.
     */
    description?: string;
}

/**
 * This is to distinguish between definition types at runtime, to be deprecated with
 * {@link VerboseDefinition}
 * @deprecated
 *
 * @param definition
 * @returns `true` if the Definition is of the deprecated {@link VerboseDefinition} type
 */
export function isVerboseDefinition(definition: VerboseDefinition | Definition) {
    return (definition as VerboseDefinition)?.value !== undefined;
}

/**
 * This is a utility function to retrive a definitions value until {@link VerboseDefinition} is fully
 * deprecated
 * @deprecated
 *
 * @param definition
 * @returns value of the given definition.
 */
export function getDefinitionValue(definition: VerboseDefinition | Definition): Definition {
    return isVerboseDefinition(definition)
        ? (definition as VerboseDefinition).value
        : (definition as Definition);
}

/*
 * An set of {@link Definition}s.
 */
export type Definitions = Record<string, Definition | VerboseDefinition>;

export type JsonExprReference = ["ref", string];

/**
 * Checks if the given value is a reference to a definition.
 *
 * @param value - The value of a technique property.
 */
export function isJsonExprReference(value: any): value is JsonExprReference {
    return (
        Array.isArray(value) &&
        value.length === 2 &&
        value[0] === "ref" &&
        typeof value[1] === "string"
    );
}

/**
 * An array of {@link Style}s that are used together to define how a
 * {@link @flywave/flywave-mapview#DataSource} should be rendered.
 *
 * @remarks
 * `StyleSet`s are applied to sources providing vector tiles via their method
 * `setStyleSet`. This is also handle internally when a whole theme is passed to a
 * {@link @flywave/flywave-mapview#MapView} via {@link @flywave/flywave-mapview#MapViewtheme}.
 */
export type StyleSet = Style[];

/**
 * The object that defines what way an item of a {@link @flywave/flywave-mapview#DataSource}
 * should be decoded to assemble a tile.
 *
 * @remarks
 * {@link Style} is describing which features are shown on a map and in what way they are being
 * shown.
 */
export type BaseStyle<Technique, Params> = StyleAttributes<Technique, Params> & Partial<Params>;

/**
 * The common attributes of a {@link Style}.
 */
export interface StyleAttributes<Technique, Params> {
    /**
     * Unique identifier associated with this `Style`.
     */
    id?: string;

    /**
     * Reference to the identifier of an existing `Style` to extend.
     */
    extends?: string;

    /**
     * Condition when this style rule applies.
     *
     * @remarks
     * Condition that is applied to feature properties to check if given {@link Style} this feature
     * should emit geometry of this style.
     */
    when?: string | JsonExpr;

    /**
     * The layer containing the carto features processed by this style rule.
     */
    layer?: string;

    /**
     * Optional. If `true`, no more matching styles will be evaluated.
     */
    final?: boolean;

    /**
     * Human readable description.
     */
    description?: string;

    /**
     * The style set referenced by this styling rule.
     */
    styleSet?: string;

    /**
     * The category of this style.
     */
    category?: string | JsonExpr;

    /**
     * The name of the technique to use.
     *
     * @remarks
     * Technique name. See the classes extending from this class to determine what possible
     * techniques are possible, includes `"line"`, `"fill"`, `"solid-line"`, `"extruded-line"`,
     * `"extruded-polygon"`, `"text"`, `"none"`.
     */
    technique: Technique;

    /**
     * Specify `renderOrder` of value.
     *
     * @remarks
     * @default If not specified in style file, `renderOrder` will be assigned with monotonically
     * increasing values according to style position in file.
     */
    renderOrder?: number | JsonExpr;

    /**
     * Minimal zoom level. If the current zoom level is smaller, the technique will not be used.
     */
    minZoomLevel?: number | JsonExpr;

    /**
     * Maximum zoom level. If the current zoom level is larger, the technique will not be used.
     */
    maxZoomLevel?: number | JsonExpr;

    /**
     * Optional. If `true` or `Pickability.transient`, no IDs will be saved for the geometry
     * this style creates. Default is `Pickability.onlyVisible`, which allows all pickable and visible
     * objects to be picked, Pickability.all, will also allow invisible objects to be
     * picked.
     * @defaultValue `Pickability.onlyVisible`
     * The boolean option is for backwardscompatibilty, please use the Pickability.
     *
     *
     * TODO: deprecate and rename to something that makes more sense
     */
    transient?: boolean | Pickability;

    /**
     * Optional: If `true`, the objects with matching `when` statement will be printed to the
     * console.
     */
    debug?: boolean;

    /**
     * @deprecated Technique parameters are now properties at the Style interface level.
     */
    attr?: Partial<Params>;
}

export type Style =
    | SquaresStyle
    | CirclesStyle
    | PoiStyle
    | LineMarkerStyle
    | LineStyle
    | SegmentsStyle
    | SolidLineStyle
    | LabelRejectionLineStyle
    | FillStyle
    | StandardStyle
    | BasicExtrudedLineStyle
    | StandardExtrudedLineStyle
    | ExtrudedPolygonStyle
    | ShaderStyle
    | Tile3DBatchMeshStyle
    | TerrainStyle
    | TextTechniqueStyle
    | NoneStyle;

/**
 * A dictionary of {@link StyleSet}s.
 */
export type Styles = Record<string, StyleSet>;

/**
 * A reference to a style definition.
 *
 * @remarks
 * Use as value `attrs` to reference value from `definitions`.
 *
 * Example of usage:
 * ```json
 * {
 *   "definitions": {
 *     "roadColor": "#f00"
 *   },
 *   "styles": { "tilezen": [
 *      {
 *       "when": "kind == 'road",
 *       "technique": "solid-line",
 *       "attr": {
 *         "lineColor": { "$ref": "roadColor" }
 *       }
 *     }
 *   ] }
 * }
 * ```
 */

/**
 * The attributes of a technique.
 */
export type Attr<T> = { [P in keyof T]?: T[P] | JsonExpr };

/**
 * Render feature as set of squares rendered in screen space.
 *
 * @see {@link PointTechniqueParams}.
 */
export type SquaresStyle = BaseStyle<"squares", PointTechniqueParams>;

/**
 * Render feature as set of circles rendered in screen space.
 *
 * @see {@link PointTechniqueParams}.
 */
export type CirclesStyle = BaseStyle<"circles", PointTechniqueParams>;

/**
 * Render feature as POIs (icons and text) rendered in screen space.
 *
 * @see [[MarkerTechniqueParams]].
 */
export type PoiStyle = BaseStyle<"labeled-icon", MarkerTechniqueParams>;

/**
 * Render feature as line markers, which is a recurring marker along a line (usually road).
 *
 * @see [[MarkerTechniqueParams]].
 */
export type LineMarkerStyle = BaseStyle<"line-marker", MarkerTechniqueParams>;

/**
 * Render feature as line.
 */
export type LineStyle = BaseStyle<"line", LineTechniqueParams>;

/**
 * Render feature as segments.
 */
export type SegmentsStyle = BaseStyle<"segments", SegmentsTechniqueParams>;

export type SolidLineStyle = BaseStyle<"solid-line" | "dashed-line", SolidLineTechniqueParams>;

export type LabelRejectionLineStyle = BaseStyle<"label-rejection-line", BaseTechniqueParams>;

export type FillStyle = BaseStyle<"fill", FillTechniqueParams>;

export type StandardStyle = BaseStyle<"standard", StandardTechniqueParams>;

export type TerrainStyle = BaseStyle<"terrain", TerrainTechniqueParams>;

export type Tile3DBatchMeshStyle = BaseStyle<"tile3d", Tile3DBatchMeshTechniqueParams>;

export type BasicExtrudedLineStyle = BaseStyle<"extruded-line", BasicExtrudedLineTechniqueParams>;

export type StandardExtrudedLineStyle = BaseStyle<
    "extruded-line",
    StandardExtrudedLineTechniqueParams
>;

/**
 * Style used to draw a geometry as an extruded polygon, for example extruded buildings.
 */
export type ExtrudedPolygonStyle = BaseStyle<"extruded-polygon", ExtrudedPolygonTechniqueParams>;

export type ShaderStyle = BaseStyle<"shader", ShaderTechniqueParams>;

export type TextTechniqueStyle = BaseStyle<"text", TextTechniqueParams>;

export interface NoneStyle extends BaseStyle<"none", Record<string, any>> {
    [name: string]: any;
}

/**
 * Possible lights used for light the map.
 */
export type Light = AmbientLight | DirectionalLight;

export interface BaseLight {
    type: string;
    name: string;
}

/**
 * Ambient light
 */
export interface AmbientLight extends BaseLight {
    /**
     * The type of the light.
     */
    type: "ambient";

    /**
     * The color of this ambient light.
     */
    color: string;

    /**
     * The intensity of this ambient light.
     */
    intensity?: number;
}

/**
 * Directional light.
 */
export interface DirectionalLight extends BaseLight {
    /**
     * The type of the light.
     */
    type: "directional";

    /**
     * The color of this directional light.
     */
    color: string;

    /**
     * The intensity of this directional light.
     */
    intensity: number;

    /**
     * The direction of this directional light.
     */
    direction: Vector3Like;

    /**
     * Determine if this light casts dynamic shadows.
     *
     * @defaultValue false
     */
    castShadow?: boolean;

    /**
     * Offset shadow lookup along the surface normal; the primary mitigation
     * for curved-surface self-shadow acne. Scale with scene units.
     *
     * @defaultValue undefined (engine default, no normal offset)
     */
    shadowNormalBias?: number;

    /**
     * Depth bias of the shadow lookup.
     *
     * @defaultValue 0.00001
     */
    shadowBias?: number;

    /**
     * Square shadow map resolution (width = height).
     *
     * @defaultValue 1024
     */
    shadowMapSize?: number;

    /**
     * Fixed ortho extent (half-width, world units) of the shadow camera.
     * When set, the shadow camera covers a fixed box around the map target
     * instead of following the view frustum — stable shadow boundaries while
     * the camera moves (model/asset previews), at the cost of not shadowing
     * the whole frustum.
     */
    shadowOrthoSize?: number;
}

/**
 * Various text styles used with labels and texts.
 */
export interface TextStyleDefinition {
    name?: string;
    fontCatalogName?: string;

    fontName?: string;
    size?: number;
    backgroundSize?: number;
    fontStyle?: "Regular" | "Bold" | "Italic" | "BoldItalic";
    fontVariant?: "Regular" | "AllCaps" | "SmallCaps";
    rotation?: number;
    /**
     * @format color-hex
     */
    color?: string;
    /**
     * @format color-hex
     */
    backgroundColor?: string;
    opacity?: number;
    backgroundOpacity?: number;

    tracking?: number;
    leading?: number;
    maxLines?: number;
    lineWidth?: number;
    canvasRotation?: number;
    lineRotation?: number;
    wrappingMode?: "None" | "Character" | "Word";
    hAlignment?: "Left" | "Center" | "Right";
    vAlignment?: "Above" | "Center" | "Below";
    /**
     * @format comma separated list of placement tokens, i.e. "TR, TL, C"
     * @see [[PlacementToken]]
     */
    placements?: string;
}

/**
 * Interface that defines a procedural gradient sky.
 */
export interface GradientSky {
    /** Sky type. */
    type: "gradient";
    /**
     * Color of the upper part of the gradient.
     * @format color-hex
     */
    topColor: string;
    /**
     * Color of bottom part of the gradient.
     * @format color-hex
     */
    bottomColor: string;
    /**
     * Color of the ground plane.
     * @format color-hex
     */
    groundColor: string;
    /** Texture's gradient power. */
    monomialPower?: number;
}

/**
 * Interface that defines the options to configure the sky.
 *
 * Cubemap skies were removed: the cubemap only ever rendered when the
 * atmosphere was disabled, is ignored in planar projection, and the accurate
 * star catalogue (atmosphere.stars) is the supported night sky.
 */
export type Sky = GradientSky;

/**
 * Interface that defines the options to configure fog.
 */
export interface Fog {
    /** Fog's color. */
    color: string;
    /** Distance ratio to far plane at which the linear fog begins. */
    ratio: number;

    /** Distance ratio to far plane at which the linear fog ends. */
    range: number;
}

/**
 * Define an image (e.g. icon).
 */
export interface ImageDefinition {
    /** Url to load content from. */
    url: string;
    /** `true` to start loading at init tile, `false` to lazily wait until required. */
    preload: boolean;
    /** Url of JSON file containing the texture atlas */
    atlas?: string;
}

export type ImageDefinitions = Record<string, ImageDefinition>;

/**
 * Can be used to create a texture atlas.
 */
export interface ImageTexture {
    /** Name of ImageTexture. Used to reference texture in the styles. */
    name: string;
    /** Name of ImageDefinition to use. */
    image: string;
    /** Origin of image, defaults to "topleft" */
    origin?: string;
    /** Specify sub-region: Defaults to 0. */
    xOffset?: number;
    /** Specify sub-region: Defaults to 0. */
    yOffset?: number;
    /** Specify sub-region:  Defaults to 0, meaning width is taken from loaded image. */
    width?: number;
    /** Specify sub-region:  Defaults to 0, meaning height is taken from loaded image. */
    height?: number;
    /** Defaults to false. */
    flipH?: boolean;
    /** Defaults to false. */
    flipV?: boolean;
    /** Defaults to 1. */
    opacity?: number;
}

/**
 * Definition for a [[PoiTable]] reference as part of the {@link Theme} object.
 */
export interface PoiTableRef {
    /** Required name of the [[PoiTable]] for later reference. */
    name: string;
    /**
     * Required URL from where to load [[PoiTable]].
     *
     * Should refer to JSON that is matched [[PoiTableDef]] interface.
     */
    url: string;
    /**
     * If set to `true`, the list of values in the field "altNames" will be used as names for this
     * POI.
     */
    useAltNamesForKey: boolean;
}

/**
 * Interface for the JSON description of the [[PoiTable]]. It is being implemented in [[PoiTable]].
 */
export interface PoiTableDef {
    /** Name of the `PoiTable`. Must be unique. */
    name?: string;
    /**
     * Stores the list of {@link PoiTableEntryDef}s.
     */
    poiList?: PoiTableEntryDef[];
}

/**
 * Interface descrining POI entries.
 */
export interface PoiTableEntryDef {
    /** Default name of the POI as the key for looking it up. */
    name?: string;
    /** Alternative names of the POI. */
    altNames?: string[];
    /** Visibility of the POI. If `false`, the POI will not be rendered. */
    visible?: boolean;
    /** Name of the icon, defined in the the texture atlases. */
    iconName?: string;
    /** Stacking mode of the POI. For future use. */
    stackMode?: string;
    /**
     * Priority of the POI to select the visible set in case there are more POIs than can be
     * handled.
     */
    priority?: number;
    /** Minimum zoom level to render the icon on. */
    iconMinLevel?: number;
    /** Maximum zoom level to render the icon on. */
    iconMaxLevel?: number;
    /** Minimum zoom level to render the text label on. */
    textMinLevel?: number;
    /** Maximum zoom level to render the text label on. */
    textMaxLevel?: number;
}

/**
 * Fonts used for all text related rendering.
 */
export interface FontCatalogConfig {
    url: string;
    name: string;
}

/**
 * Define an environment map (cubemap) for reflections and lighting.
 */
export interface EnvironmentMapDefinition {
    /**
     * The URLs of the six cube map faces.
     *
     * @remarks
     * Order: [ +X, -X, +Y, -Y, +Z, -Z ]
     */
    urls: [string, string, string, string, string, string];

    /**
     * `true` to start loading at init tile, `false` to lazily wait until required.
     *
     * @default false
     */
    preload?: boolean;
}

/**
 * Define an equirectangular environment map for reflections and lighting.
 */
export interface EquirectangularEnvironmentMapDefinition {
    /**
     * The URL of the equirectangular environment map.
     */
    url: string;

    /**
     * `true` to start loading at init tile, `false` to lazily wait until required.
     *
     * @default false
     */
    preload?: boolean;
}

/**
 * Nanite runtime configuration（UE 5.8.4 Nanite 旋钮的主题入口，NaniteSystem 消费）。
 * 省略的字段保持引擎默认；`MapView` 在主题加载与每次主题补丁时应用本段。
 */
export interface NaniteThemeConfig {
    /**
     * 屏幕误差目标（像素）= UE r.Nanite.MaxPixelsPerEdge：调大可显著降低绘制三角形数。
     * 语义是**场景 pass 像素**：主视图由时域上采样重建时，实际目标 = 本值 ×
     * {@link NaniteThemeConfig.viewMeshLodBias} 推导的乘子（UE
     * r.Nanite.ViewMeshLODBias），使显示空间的误差与渲染比例无关。
     *
     * @default 1
     */
    errorTargetPx?: number;

    /**
     * UE `r.Nanite.ViewMeshLODBias`：时域上采样主视图（`postEffects.antialiasing =
     * "fsr"` 且场景 pass 低于显示分辨率）的误差目标补偿。乘子 =
     * `1 / min(输出宽/场景pass宽 × 2^-offset, 2^-min)`（DeferredShadingRenderer.cpp:1636-1647）。
     * 空间上采样的抗锯齿模式（smaa/none）不补偿；阴影视图有自己的
     * {@link NaniteThemeConfig.shadowLodBias}，不受本组影响。省略字段 = UE 默认。
     */
    viewMeshLodBias?: {
        /** r.Nanite.ViewMeshLODBias.Enable。@default true */
        enable?: boolean;
        /** r.Nanite.ViewMeshLODBias.Offset：>0 变粗、<0 变细。@default 0 */
        offset?: number;
        /** r.Nanite.ViewMeshLODBias.Min：LODScaleFactor 的上限（-2 = 最多 4）。@default -2 */
        min?: number;
    };

    /**
     * 光栅化路径：`"hardware"`（默认，硬件段直画场景）或 `"software"`
     * （软件可见性缓冲路径；配合 hardwareRasterEdgePx 组成混合/纯软两档）。
     */
    rasterizer?: "hardware" | "software";

    /**
     * 软件路径下的硬件路由阈值（像素，三角形最长投影边，UE
     * r.Nanite.MinPixelsPerEdgeHW = 32）：超阈值/碰裁剪面的簇改走硬件段；
     * ≤ 0 = 纯软件（任何簇都不按大小走硬件）。
     */
    hardwareRasterEdgePx?: number;

    /**
     * 阴影视图 LOD bias = UE r.Shadow.NaniteLODBias（默认 1）：>0 降低阴影细节换取性能。
     *
     * @default 1
     */
    shadowLodBias?: number;

    /**
     * 全部资产的活顶点内存预算（字节；position+normal+uv ≈ 32B/顶点）。超出时
     * 当前视锥外的整资产按最近最少使用淘汰。0 = 不限（默认，无淘汰）。
     *
     * @default 0
     */
    pageByteBudget?: number;

    /**
     * 每帧页解码预算（页数；流式限流）。0 = 不限。
     *
     * @default 0
     */
    pageBudgetPerFrame?: number;

    /**
     * HZB 遮挡剔除（上一帧深度金字塔，UE r.Nanite.OcclusionCulling）：默认开启；
     * `false` 整体关闭（A/B 对拍与诊断用）。
     *
     * @default true
     */
    occlusion?: boolean;
}
