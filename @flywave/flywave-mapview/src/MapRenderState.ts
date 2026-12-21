/* Copyright (C) 2025 flywave.gl contributors */

import type {
    CloudConfig,
    Fog,
    FogVolumeConfig,
    HeightFogConfig,
    LocalFogVolumeConfig
} from "@flywave/flywave-datasource-protocol";
import { ProjectionType } from "@flywave/flywave-geoutils";

import type {
    AntialiasingMode,
    IViewRenderConfig,
    ToneMappingMode
} from "./composing/vrm/ViewRenderTypes";
import type { MapView } from "./MapView";

/**
 * Effective sun-shadow configuration of the atmosphere system.
 *
 * Values are the ones the engine actually applies: cascade count and map size
 * are the clamped values, not the raw theme requests.
 */
export interface AtmosphereSunShadowState {
    cascades: number;
    mapSize: number;
    filter: "pcf" | "pcf-soft";
    maxDistance?: number;
    normalBiasScale: number;
    pcss: boolean;
    pcssSourceAngle: number;
    pcssMaxFilterSize: number;
}

export interface AtmosphereCloudsState {
    /** The cloud channel is actually rendering (atmosphere on + cloud channel on). */
    enabled: boolean;
    /**
     * Theme-specified cloud overrides. Engine defaults and the selected
     * quality preset are applied when the cloud node consumes this config, so
     * omitted fields mean "engine default", not "unset".
     */
    config?: CloudConfig;
}

export interface AtmosphereAerialPerspectiveState {
    enabled: boolean;
    lighting: boolean;
    transmittance: boolean;
    inscattering: boolean;
    moonScattering: boolean;
    correctGeometricError: boolean;
}

export interface AtmosphereHeightFogState {
    /** The pass is actually rendering (atmosphere on + heightFog enabled). */
    enabled: boolean;
    /** Live config with engine defaults filled in; colors are sRGB hex strings. */
    config: HeightFogConfig;
}

export interface AtmosphereLocalFogVolumesState {
    /** The pass is actually rendering (atmosphere on + at least one valid volume). */
    enabled: boolean;
    /** The configured volumes as supplied by the theme (not the prepared ECEF instances). */
    volumes: LocalFogVolumeConfig[];
}

export interface AtmosphereFogVolumesState {
    /** Volumetric fog injection is on and at least one volume is valid. */
    enabled: boolean;
    /** The configured volumes as supplied by the theme (declarative shapes). */
    volumes: FogVolumeConfig[];
}

/**
 * Effective atmosphere state — the read-back counterpart of
 * `AtmosphereThemeConfig`.
 *
 * Unlike `MapView.getThemeSync().atmosphere`, every field here is what the
 * renderer is using right now: defaults are filled in, theme linkage is
 * applied (atmosphere off disables clouds/aerial/height fog), and clamps are
 * reflected. Consumers should prefer this over reconstructing the state from
 * the theme and internal render-manager fields.
 */
export interface AtmosphereRuntimeState {
    /** The theme asked for the atmosphere (`atmosphere.enabled`). */
    themeEnabled: boolean;
    /** The atmosphere pipeline is effective (`themeEnabled && spherical projection`). */
    enabled: boolean;
    isSpherical: boolean;
    /** Current sun time in Unix epoch milliseconds (wall clock when no sunTime is set). */
    sunTime: number;
    isSunTimeAnimating: boolean;
    sunTimeTransitionDuration: number;
    sunIntensity: number;
    stars: { intensity: number };
    /** Live atmosphere physical parameters (theme `atmosphere.atmosphereParams`). */
    atmosphereParams: {
        rayleighScale: number;
        mieScale: number;
        groundAlbedo: number;
        miePhaseFunctionG: number;
        luminanceScale: number;
    };
    sunShadow: AtmosphereSunShadowState;
    clouds: AtmosphereCloudsState;
    aerialPerspective: AtmosphereAerialPerspectiveState;
    heightFog: AtmosphereHeightFogState;
    localFogVolumes: AtmosphereLocalFogVolumesState;
    /** Optional so external state literals written before P3 keep type-checking. */
    fogVolumes?: AtmosphereFogVolumesState;
    flags: {
        showGround: boolean;
        raymarchScattering: boolean;
        higherOrderScatteringTexture: boolean;
        accurateShadowScattering: boolean;
        correctAltitude: boolean;
        constrainCamera: boolean;
    };
}

export interface NaniteRuntimeState {
    rasterizer: "hardware" | "software";
    errorTargetPx: number;
    hardwareRasterEdgePx: number;
    shadowLodBias: number;
    pageByteBudget: number;
    pageBudgetPerFrame: number;
    /** HZB occlusion culling source is enabled. */
    occlusion: boolean;
    wind: { directionDeg: number; strength: number; speed: number };
}

/**
 * Effective render state snapshot.
 *
 * `viewRender` carries the post-processing / lens-flare / tone-mapping config
 * owned by the view render manager; `atmosphere` carries the atmosphere
 * system's live state; `nanite` carries the Nanite runtime knobs. Together
 * they are the engine's authoritative "what is currently configured and
 * rendering" answer — the theme (`getThemeSync()`) only contains explicit
 * overrides, not defaults or runtime linkage.
 */
export interface MapRenderState {
    projection: "globe" | "planar";
    clearColor?: string;
    clearAlpha?: number;
    fog: {
        enabled: boolean;
        config?: Fog;
    };
    shadows: {
        enabled: boolean;
        cascades: number;
        mapSize: number;
        filter: "pcf" | "pcf-soft";
        maxDistance?: number;
    };
    /** Present once the view render manager exists. */
    toneMapping?: { mode: ToneMappingMode; exposure: number };
    antialiasing?: AntialiasingMode;
    atmosphere?: AtmosphereRuntimeState;
    /** Live view-render-manager config (post effects, lens flare, AA, …). */
    viewRender?: IViewRenderConfig;
    nanite?: NaniteRuntimeState;
}

/** Deep-copy a plain config object so callers cannot mutate engine state. */
function copyPlain<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Reads the effective render state from `mapView`.
 *
 * The same snapshot is also available as {@link MapView.getRenderState}.
 */
export function readMapRenderState(mapView: MapView): MapRenderState {
    // The read API is also usable before the theme has finished loading;
    // theme-derived fields are simply omitted in that window.
    let theme: ReturnType<MapView["getThemeSync"]> | undefined;
    try {
        theme = mapView.getThemeSync();
    } catch {
        theme = undefined;
    }
    const vrm = mapView.mapRenderingManager?.viewRenderManager;
    const atmosphere = mapView.sceneEnvironment?.atmosphere;
    const naniteSystem = mapView.naniteSystem;

    return {
        projection: mapView.projection?.type === ProjectionType.Spherical ? "globe" : "planar",
        clearColor: theme?.clearColor,
        clearAlpha: theme?.clearAlpha,
        fog: {
            enabled: mapView.fog?.enabled === true,
            config: theme?.fog ? copyPlain(theme.fog) : undefined
        },
        shadows: {
            enabled: mapView.shadowsEnabled,
            cascades: mapView.shadowCascades,
            mapSize: mapView.shadowMapSize,
            filter: mapView.shadowFilter,
            maxDistance: mapView.shadowMaxDistance
        },
        toneMapping: vrm
            ? { mode: vrm.config.toneMappingMode, exposure: vrm.exposure.value }
            : undefined,
        antialiasing: vrm?.config.antialiasing,
        atmosphere: atmosphere?.getState(),
        viewRender: vrm ? copyPlain(vrm.config) : undefined,
        nanite: naniteSystem
            ? {
                  rasterizer: naniteSystem.rasterizer,
                  errorTargetPx: naniteSystem.errorTargetPx,
                  hardwareRasterEdgePx: naniteSystem.hardwareRasterEdgePx,
                  shadowLodBias: naniteSystem.shadowLodBias,
                  pageByteBudget: naniteSystem.pageByteBudget,
                  pageBudgetPerFrame: naniteSystem.pageBudgetPerFrame,
                  occlusion: mapView.naniteOcclusionEnabled,
                  wind: { ...naniteSystem.wind }
              }
            : undefined
    };
}
