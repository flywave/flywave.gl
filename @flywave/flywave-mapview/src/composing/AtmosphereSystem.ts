// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

import {
    type AtmosphereCelestialUniforms,
    type SkyNode,
    AtmosphereContext,
    AtmosphereLight,
    AtmosphereLightNode,
    AtmosphereLUTNode,
    AtmosphereParameters,
    type IPcssShadowUniforms,
    type FogVolumeInstance,
    FOG_VOLUME_MAX,
    FOG_VOLUME_MAX_VERTICES,
    FOG_VOLUME_STRIDE_VEC4,
    FOG_VOLUME_SHAPE_BOX,
    FOG_VOLUME_SHAPE_POLYGON,
    FOG_VOLUME_SHAPE_SPHERE,
    type LocalFogVolumeInstance,
    createInvDeviceZToWorldZTransform,
    createPcssShadowUniforms,
    getIndirectLuminance,
    orderFogVolumes,
    orderLocalFogVolumes,
    getTransmittanceToSun,
    invDeviceZFromThreeProjection,
    pcssShadowFilter,
    registerAtmosphereContext,
    resolveResourceUrl,
    sky,
    skyEnvironment,
    updateCelestialDirections
} from "@flywave/flywave-atmosphere";
import { CascadedShadowMapsNode } from "@flywave/flywave-atmosphere";
import {
    type AerialPerspectiveConfig,
    type AtmosphereThemeConfig,
    type CloudConfig,
    type FogVolumeConfig,
    type HeightFogConfig,
    type LocalFogVolumeConfig,
    type SecondHeightFogConfig,
    type ToneMappingMode,
    type VolumetricFogConfig
} from "@flywave/flywave-datasource-protocol";
import { ProjectionType } from "@flywave/flywave-geoutils";
import { float, Fn, int, screenUV, select, texture, uniform, uniformArray, vec2, vec4 } from "three/tsl";
import type { Renderer, TypedArray } from "three/webgpu";
import * as THREE from "three/webgpu";

import { TiltViewClipPlanesEvaluator } from "../ClipPlanesEvaluator";
import { type MapView } from "../MapView";
import type { AtmosphereRuntimeState } from "../MapRenderState";
import { computeSunShadowNormalBias } from "./SunShadowNormalBias";
import { EarthCelestialDirections } from "./celestial/EarthCelestialDirections";
import { JulianDate } from "./celestial/JulianDate";
import { Simon1994PlanetaryPositions } from "./celestial/Simon1994PlanetaryPositions";
import { TRANSLUCENT_LAYER_BIT, TranslucentLayerEffect } from "./vrm/TranslucentLayerEffect";
import { ViewRenderManager } from "./vrm/ViewRenderManager";

const FRUSTUM_CORNERS = [
    { x: -1, y: -1, z: -1 },
    { x: 1, y: -1, z: -1 },
    { x: -1, y: 1, z: -1 },
    { x: 1, y: 1, z: -1 },
    { x: -1, y: -1, z: 1 },
    { x: 1, y: -1, z: 1 },
    { x: -1, y: 1, z: 1 },
    { x: 1, y: 1, z: 1 }
];

/** Clamp a theme cascade count into the range the CSM split scheme supports. */
function clampShadowCascades(value: number): number {
    return Math.min(4, Math.max(2, Math.round(value)));
}

/** Clamp a theme shadow-map size into [256, 4096] and snap it to a power of two. */
function clampShadowMapSize(value: number): number {
    const size = Math.min(4096, Math.max(256, Math.round(value)));
    return 2 ** Math.round(Math.log2(size));
}

/**
 * Parse a `#rgb` / `#rgba` / `#rrggbb` / `#rrggbbaa` theme color into a
 * THREE.Color (ColorManagement converts it into the linear working space).
 * A malformed string keeps the fallback instead of warning into the console.
 */
function parseThemeColor(value: string, fallback: THREE.Color): THREE.Color {
    if (!/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value.trim())) {
        return fallback;
    }
    return new THREE.Color(value.trim());
}

/** Clamp a theme numeric value to a finite number, optionally with a floor. */
function finiteOr(value: number | undefined, fallback: number, clampMin?: number): number {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return fallback;
    }
    return clampMin !== undefined ? Math.max(value, clampMin) : value;
}

// Sky probe layout for the volumetric fog's SH sky term (AtmosphereSystem):
// equal-area rings over the upper hemisphere, plus held-out directions. The fit
// is a band-2 real SH (9 bases x RGB = the kernel's 9 float4 rows).
const VF_SKY_SH_RINGS = 6;
const VF_SKY_SH_PER_RING = 12;
const VF_SKY_SH_SAMPLES = VF_SKY_SH_RINGS * VF_SKY_SH_PER_RING;
const VF_SKY_SH_HELD_OUT = 24;
const VF_SKY_SH_BASES = 9;
const VF_SKY_PROBE_PIXELS = 1 + VF_SKY_SH_SAMPLES + VF_SKY_SH_HELD_OUT;

export class AtmosphereSystem {
    private static readonly MOON_RADIUS = 1737400;
    private static readonly SHADOW_DISABLE_DISTANCE = 2e5;
    /**
     * Upper bound for the adaptive shadow-range floor (m). The shadow far must never
     * collapse below a floor, or the cut-off line where shadows stop lands inside the
     * typical tilted view as a hard brightness step (low-sun long-shadow views make it
     * obvious — a near-horizontal seam across the terrain). The floor now scales with the
     * camera height above terrain (3 km–20 km) instead of always being 20 km, so a
     * street-level view does not pay for a 20 km cascade-3 footprint.
     */
    private static readonly SHADOW_MINIMUM_DISTANCE = 20000;

    /**
    private currentDate?: Date;
    private targetDate?: Date;
    private m_sunTimeTransitionDuration: number = 2000;
    private m_lastSunTimeUpdateMs: number = 0;
    /** Current SkyEnvironmentNode instance (recreated on atmosphere enable). */
    private m_skyEnvironmentNode?: { aoFactorTextureNode?: unknown };
    /**
     * The VRM's STABLE SSAO factor texture node (its `.value` swaps between a
     * white placeholder and the live SSAO render target). Assigned to the
     * sky environment node once — later value swaps are live in material
     * graphs without any rebuild.
     */
    private m_envAOFactorNode?: unknown;
    private readonly m_celestialDirections: EarthCelestialDirections;
    private m_atmosphereContext?: AtmosphereContext;
    /** Serializes in-place LUT recomputes after live parameter edits. */
    private m_lutRefreshRunning: boolean = false;
    private m_lutRefreshPending: boolean = false;
    private m_skyNode?: SkyNode;
    private m_atmosphereLight?: AtmosphereLight;
    private m_csmShadowNode?: CascadedShadowMapsNode;
    private m_atmosphereEnabled: boolean = true;
    private m_cloudsEnabled: boolean = false;
    // Full cloud config (including quality preset + per-parameter overrides).
    // Kept here because the VRM/cloudNode may not exist yet when updateOptions
    // runs; applyCloudConfig() pushes it to the cloudNode once it is ready.
    private m_cloudConfig: Record<string, unknown> | null = null;
    private m_showGround: boolean = true;
    private m_raymarchScattering: boolean = true;
    private m_higherOrderScatteringTexture: boolean = true;
    private m_accurateShadowScattering: boolean = true;
    private m_correctAltitude: boolean = true;
    private m_constrainCamera: boolean = true;
    // Shadow configuration (theme: atmosphere.sunShadow*). Applied by
    // applyShadowOptions(); changing the cascade count rebuilds the CSM node and
    // forces shadow materials to recompile.
    private m_shadowCascades = 4;
    private m_shadowMapSize = 2048;
    private m_shadowFilter: "pcf" | "pcf-soft" = "pcf-soft";
    private m_shadowMaxDistance?: number;
    // `atmosphere.sunShadowNormalBiasScale`: multiplier on the adaptive
    // per-cascade receiver normal bias (see SunShadowNormalBias.ts).
    private m_sunShadowNormalBiasScale: number = 1;
    // PCSS (theme: atmosphere.sunShadowPCSS*). The filter swap is structural
    // (a graph rebuild); the source angle and the filter-size bound are
    // uniform-only.
    private m_sunShadowPCSS: boolean = false;
    private m_sunShadowPCSSSourceAngle: number = 0.5;
    private m_sunShadowPCSSMaxFilterSize: number = 0.1;
    private m_pcssUniforms: IPcssShadowUniforms | null = null;
    // Wiring state of the cascade shadows: `true`/`false` = filterNode set to
    // the PCSS filter / cleared; `null` = pending (the CSM lights did not
    // exist yet at the last attempt).
    private m_pcssWired: boolean | null = null;
    // `atmosphere.heightFog` — analytic exponential height fog. These fields are
    // both the documented theme defaults and the live values; applyHeightFog()
    // mirrors them into the context uniforms (uniform-fed: no pipeline rebuild).
    // Colors are hex integers (parsed from theme strings); the shader reads the
    // linear working-space components via THREE.Color.
    private m_heightFogEnabled: boolean = false;
    private m_heightFogDensity: number = 6e-4;
    private m_heightFogHeight: number = 20;
    private m_heightFogFalloff: number = 0.02;
    private m_heightFogStartDistance: number = 0;
    private m_heightFogEndDistance: number = 0;
    private m_heightFogMaxOpacity: number = 1;
    private m_heightFogInscatteringColor: THREE.Color = new THREE.Color(0xa8b8c8);
    private m_heightFogDirectionalColor: THREE.Color = new THREE.Color(0xfff0dd);
    private m_heightFogPhaseG: number = 0.7;
    private m_heightFogDirectionalStartDistance: number = 1000;
    private m_heightFogSkyDistance: number = 50000;
    private m_heightFogSkyLightInfluence: number = 1;
    // `atmosphere.volumetricFog` — UE ExponentialHeightFogComponent's
    // volumetric settings. The density profile is the height fog above; these
    // are the froxel-grid knobs and the albedo/emissive/extinction/phase of
    // that same medium. Structural knobs are mirrored into the VRM config;
    // value knobs are written through vrm.applyUniformParams().
    private m_vfogEnabled: boolean = false;
    private m_vfogDistance: number = 60;
    private m_vfogStartDistance: number = 0;
    private m_vfogNearFadeInDistance: number = 0;
    private m_vfogScatteringDistribution: number = 0.2;
    private m_vfogAlbedo: THREE.Color = new THREE.Color(0xffffff);
    private m_vfogEmissive: THREE.Color = new THREE.Color(0x000000);
    private m_vfogExtinctionScale: number = 1;
    private m_vfogGridPixelSize: number = 16;
    private m_vfogGridSizeZ: number = 64;
    private m_vfogFilteringQuality: number = 0;
    // UE r.LocalFogVolume.RenderIntoVolumetricFog (default 1): structural gate.
    private m_vfogLocalFogVolumes: boolean = true;
    // MD_Volume-equivalent declarative fog volumes (default on): structural gate.
    private m_vfogFogVolumes: boolean = true;
    // M2a cvars (card 07 defaults: temporal/jitter/conservative on, weight .9).
    private m_vfogTemporalReprojection: boolean = true;
    private m_vfogJitter: boolean = true;
    private m_vfogHistoryWeight: number = 0.9;
    private m_vfogConservativeDepth: boolean = true;
    // The froxel node's uniforms are NOT in the atmosphere renderGroup —
    // compute dispatches never refresh that group. Sun illuminance and sky
    // radiance are therefore sampled from the atmosphere LUTs ONCE into a
    // VF_SKY_PROBE_PIXELS x 1 float target: pixel 0 the sun illuminance,
    // pixels 1..K the sky radiance in K fitted directions, the remaining ones
    // held-out directions for the fit error. Read back on the CPU and reduced
    // to an L1 radiance SH — UE's `SkyLightColor × GetSkySHDiffuseSimple(dir)`
    // form (VolumetricFog.usf:991-1051) — refreshed when the sun or the camera
    // position moves.
    private m_vfogProbeTarget?: THREE.RenderTarget;
    private m_vfogProbeMaterial?: THREE.NodeMaterial;
    private m_vfogProbeQuad?: THREE.QuadMesh;
    private m_vfogProbeUniforms?: {
        sunDirection: ReturnType<typeof uniform>;
        cameraUnit: ReturnType<typeof uniform>;
        viewDirection: ReturnType<typeof uniform>;
        sunIntensity: ReturnType<typeof uniform>;
        probeDirs: ReturnType<typeof uniformArray>;
    };
    private m_vfogProbeContext?: AtmosphereContext;
    private m_vfogProbePending: boolean = false;
    private m_vfogProbeFailed: boolean = false;
    private m_vfogFramesSinceLut: number = 0;
    private m_vfogFrame: number = 0;
    // M3: healing frames requested after a history invalidation. UE's
    // bRealtimeUpdate gate (VolumetricFog.cpp:1617-1626) assumes a continuous
    // rAF; this engine renders on demand, so a static scene would otherwise
    // stop on the noisy first (no-history, 4-supersample) frame. Default 12 =
    // (1-HistoryWeight)^12 ~ 28% residual of that frame at weight .9.
    private m_vfogHealingFrames: number = 12;
    // M2a history state. UE's validity test (cpp:1617-1626) relies on a
    // continuous realtime frame loop; this engine renders on demand, so the
    // gate is explicit: a previous frame was drawn, the camera/grid did not
    // jump (cut), and the theme's structural generation did not change.
    private m_vfogHistoryValid: boolean = false;
    private m_vfogStructureGen: number = 0;
    private m_vfogLastStructureGen: number = -1;
    private readonly m_vfogPrevVP = new THREE.Matrix4();
    private readonly m_vfogPrevViewToECEF = new THREE.Matrix4();
    private readonly m_vfogPrevCameraECEF = new THREE.Vector3(NaN, NaN, NaN);
    private readonly m_vfogPrevViewRect = new THREE.Vector2(0, 0);
    private readonly m_vfogPrevDisplay = new THREE.Vector2(0, 0);
    private readonly m_vfogPrevResourceGrid = new THREE.Vector2(0, 0);
    private readonly m_vfogPrevProj = new THREE.Matrix4();
    private readonly m_vfogScratchVP = new THREE.Matrix4();
    private readonly m_vfogScratchRotInv = new THREE.Matrix4();
    private readonly m_vfogScratchReprojection = new THREE.Matrix4();
    private readonly m_vfogScratchDelta = new THREE.Vector3();
    private readonly m_vfogScratchClipOffset = new THREE.Vector4();
    private readonly m_vfogProbeSun = new THREE.Vector3(1, 1, 1);
    private readonly m_vfogProbeSky = new THREE.Color(0xa8b8c8);
    private readonly m_vfogProbeSunKey = new THREE.Vector3(NaN, NaN, NaN);
    private readonly m_vfogProbeViewKey = new THREE.Vector3(NaN, NaN, NaN);
    /** Camera ECEF position the sky SH was fitted at (refresh key). */
    private readonly m_vfogProbePosKey = new THREE.Vector3(NaN, NaN, NaN);
    /** Band-2 sky-radiance SH: row r = RGB coefficients of basis r, ENU frame. */
    private readonly m_vfogSkyShRows = Array.from({ length: VF_SKY_SH_BASES }, () => new THREE.Vector4());
    /** Local ENU basis (east / north / up, ECEF) the SH rows are fitted in. */
    private readonly m_vfogSkyEast = new THREE.Vector3(1, 0, 0);
    private readonly m_vfogSkyNorth = new THREE.Vector3(0, 1, 0);
    private readonly m_vfogSkyUp = new THREE.Vector3(0, 0, 1);
    private m_vfogSkyShReady = false;
    /** Max / mean relative held-out luminance error of the last SH fit. */
    private m_vfogSkyShError = NaN;
    private m_vfogSkyShErrorMean = NaN;
    private readonly m_vfogSkyScratch = new THREE.Vector3();
    private readonly m_vfogScratchSize = new THREE.Vector2();
    private readonly m_vfogScratchDisplay = new THREE.Vector2();
    private readonly m_vfogScratchMatrix = new THREE.Matrix4();
    private readonly m_vfogScratchPosition = new THREE.Vector3();
    private readonly m_vfogScratchDirection = new THREE.Vector3();
    private readonly m_vfogScratchUnit = new THREE.Vector3();
    // `atmosphere.heightFog.secondFog` — UE `SecondFogData` (the second line
    // integral of the same ExponentialHeightFog). Density 0 keeps it out.
    private m_heightFogSecondDensity: number = 0;
    private m_heightFogSecondFalloff: number = 0.02;
    private m_heightFogSecondHeightOffset: number = 0;
    // Shadows carved into the fog (CSM compare sample at the ray midpoint,
    // modulating the directional inscattering). Toggling it rewires the fog
    // node's inputs, so it is structural: updateHeightFog forces a rebuild.
    private m_heightFogShadows: boolean = true;
    // `atmosphere.localFogVolumes` — UE LocalFogVolumeComponent port. The
    // instances are prepared here (ECEF transforms, UE's packing guards) and
    // stored on the context; the pass itself is uniform-fed. Empty ↔ non-empty
    // is the structural switch, reconciled by applyAtmosphereEnabled.
    private m_localFogVolumeInstances: LocalFogVolumeInstance[] = [];
    // Source configs of the instances above, kept for the runtime state
    // read-back (`getState`) — the prepared instances lose the geographic
    // centers, rotation and original color strings.
    private m_localFogVolumesSource: LocalFogVolumeConfig[] = [];
    // `atmosphere.fogVolumes` — declarative MD_Volume equivalents prepared as
    // camera-relative ENU instances. The empty ↔ non-empty transition needs no
    // rebuild (the froxel loop is count-gated); the `volumetricFog.fogVolumes`
    // switch is the structural one.
    private m_fogVolumeInstances: FogVolumeInstance[] = [];
    private m_fogVolumesSource: FogVolumeConfig[] = [];
    private m_fogVolumesWarned: boolean = false;
    // The constructor-time context cannot compute its LUTs (the renderer does
    // not exist yet); `update()` computes them once on the first ready frame.
    private m_lutBootstrapDone: boolean = false;
    private readonly m_atmosphereOverrides: {
        rayleighScale: number;
        mieScale: number;
        groundAlbedo: number;
        miePhaseFunctionG: number;
        luminanceScale: number;
    } = {
        rayleighScale: 1,
        mieScale: 1,
        groundAlbedo: 0.3,
        miePhaseFunctionG: 0.8,
        luminanceScale: 0
    };

    // Earth-standard defaults the overrides scale. Kept unmutated so every
    // apply (initial context creation and live slider edits) starts from the
    // same baseline — a slider can move both up and down.
    private readonly m_defaultAtmosphereParams = new AtmosphereParameters();

    private readonly m_rebuildScheduled: boolean = false;
    private m_toneMappingExposure: number = 3;
    private m_toneMappingMode?: ToneMappingMode;
    // `atmosphere.sunIntensity`: kept here so a rebuilt context starts with it.
    private m_sunIntensity: number = 1;
    private m_lastCsmMaxFar: number = 0;
    private m_lastCsmClosest: number = 0;
    private readonly m_scratchMoonPos = new THREE.Vector3();

    private static readonly CONTEXT_KEY = "getAtmosphere";

    constructor(private readonly mapView: MapView) {
        this.m_celestialDirections = new EarthCelestialDirections();
        this.init();
    }

    private get isSpherical(): boolean {
        return this.mapView.projection.type === ProjectionType.Spherical;
    }

    private init(): void {
        this.buildAtmosphereContext();
        this.init2();
    }

    private buildAtmosphereContext(): void {
        this.m_atmosphereContext = this.createAtmosphereContext();
        registerAtmosphereContext(this.m_atmosphereContext);
    }

    private createAtmosphereContext(): AtmosphereContext {
        const baseParams = new AtmosphereParameters();
        this.applyAtmosphereOverrides(baseParams);

        const lutNode = new AtmosphereLUTNode(baseParams);
        const context = new AtmosphereContext(baseParams, lutNode);
        // LUT chunks compute one per rendered frame; under the on-demand loop
        // a startup page can stop rendering after 1-2 frames and hold a black
        // sky forever (nothing flags a new render once the loop goes idle).
        // Each chunk completion schedules the next render until all four have
        // landed, then the loop goes idle on a fully lit frame. Also covers
        // rebuilds, where the same hold would freeze the frame on stale
        // published tables.
        lutNode.addEventListener("update", () => this.mapView.update());
        context.camera = this.mapView.camera;
        context._overrideCameraPositionECEF = this.mapView.camera.position;
        context.showGround = this.m_showGround;
        context.raymarchScattering = this.m_raymarchScattering;
        context.accurateShadowScattering = this.m_accurateShadowScattering;
        context.correctAltitude = this.m_correctAltitude;
        context.constrainCamera = this.m_constrainCamera;
        context.sunIntensity = this.m_sunIntensity;
        // The sky-lit height fog reads the sun light's direct intensity; the
        // light is created after the first context, so init2() re-hooks it.
        context.sunDirectIntensity = this.m_atmosphereLight?.directIntensity ?? null;
        this.applyHeightFogTo(context);
        context.localFogVolumeInstances = this.m_localFogVolumeInstances;
        return context;
    }

    /**
     * Writes the theme `atmosphereParams` overrides into `params`' mutable
     * fields. `rayleighScale`/`mieScale`/`groundAlbedo`/`miePhaseFunctionG`
     * also feed the LUT tables; `luminanceScale` is a pure output multiplier.
     */
    private applyAtmosphereOverrides(params: AtmosphereParameters): void {
        const base = this.m_defaultAtmosphereParams;
        const o = this.m_atmosphereOverrides;
        params.rayleighScattering.copy(base.rayleighScattering).multiplyScalar(o.rayleighScale);
        params.mieScattering.copy(base.mieScattering).multiplyScalar(o.mieScale);
        params.mieExtinction.copy(base.mieExtinction).multiplyScalar(o.mieScale);
        params.groundAlbedo.copy(base.groundAlbedo).setScalar(o.groundAlbedo);
        params.miePhaseFunctionG = o.miePhaseFunctionG;
        params.luminanceScale = o.luminanceScale > 0 ? o.luminanceScale : base.luminanceScale;
    }

    /**
     * Applies a live `atmosphereParams` edit without rebuilding the node
     * graph: writes the mutable parameter uniforms in place (the render
     * context's `parametersNode` fields are uniform nodes — see
     * AtmosphereContextBase) and, when the edit touches a LUT input, recomputes
     * the LUT tables over the same compute kernels. Every consuming shader
     * keeps its compiled WGSL, so no pipeline is recompiled and the VRM graph
     * is not rebuilt.
     */
    private applyAtmosphereParams(refreshLut: boolean): void {
        const context = this.m_atmosphereContext;
        if (context == null) return;
        this.applyAtmosphereOverrides(context.parameters);
        context.syncParameterUniforms();
        if (refreshLut) {
            this.requestLutRefresh();
        }
        this.mapView.update();
    }

    /**
     * Recomputes the LUT tables in place from the current parameters. Coalesces
     * concurrent edits (a slider drag fires many changes): one refresh runs at
     * a time and a pending request re-runs after it finishes. No-op before the
     * bootstrap — `ensureLutComputed`'s compute reads the updated parameters.
     */
    private requestLutRefresh(): void {
        if (!this.m_lutBootstrapDone) return;
        const context = this.m_atmosphereContext;
        const renderer = this.mapView.renderer as Renderer & { _initialized?: boolean };
        if (context == null || renderer == null || renderer._initialized === false) return;
        if (this.m_lutRefreshRunning) {
            this.m_lutRefreshPending = true;
            return;
        }
        this.m_lutRefreshRunning = true;
        void context.lutNode
            .refreshTextures(renderer)
            .catch((error: unknown) => {
                // eslint-disable-next-line no-console
                console.error("AtmosphereSystem: failed to refresh the LUT textures", error);
            })
            .finally(() => {
                this.m_lutRefreshRunning = false;
                if (this.m_lutRefreshPending) {
                    this.m_lutRefreshPending = false;
                    this.requestLutRefresh();
                }
                this.mapView.update();
            });
    }

    private init2(): void {
        // Shadow budget from the constructor-time MapView options. These cannot be
        // changed after the first shadow pass (the CSM node's per-cascade lights are
        // created then), so they must be read before any material compiles.
        this.m_shadowCascades = clampShadowCascades(this.mapView.shadowCascades);
        this.m_shadowMapSize = clampShadowMapSize(this.mapView.shadowMapSize);
        this.m_shadowFilter = this.mapView.shadowFilter;
        this.m_shadowMaxDistance = this.mapView.shadowMaxDistance;

        this.m_skyNode = sky();
        this.m_skyNode.showSun = true;
        this.m_skyNode.showMoon = true;
        this.m_skyNode.showStars = true;
        this.m_skyNode.moonNode.intensity.value = 10;
        this.loadMoonTextures();

        this.m_atmosphereLight = new AtmosphereLight(1e5, "sun");
        this.m_atmosphereLight.intensity = 1;
        this.m_atmosphereLight.castShadow = true;
        this.m_atmosphereLight.shadow.mapSize.set(this.m_shadowMapSize, this.m_shadowMapSize);
        // Default filter for the sun shadows; the theme can override it at runtime
        // through `atmosphere.sunShadowFilter` (see applyShadowOptions). three r186
        // removed PCFSoftShadowMap for WebGPURenderer, so both "pcf" and "pcf-soft"
        // resolve to PCFShadowMap (which now provides the soft filter).
        this.mapView.renderer.shadowMap.type = THREE.PCFShadowMap;
        // Constant NDC bias must stay 0 here: the cascade depth shell spans ±lightMargin
        // (≈20 km), so even -0.0005 maps to ~20 m of world depth offset — enough to
        // peter-pan a meter-scale model's whole shadow off its receiver (shadows appear
        // halved/absent). Depth comparison relies on the world-space normalBias instead.
        this.m_atmosphereLight.shadow.bias = 0;
        this.m_atmosphereLight.shadow.normalBias = 0.02;
        this.m_atmosphereLight.shadow.camera.near = 0;
        this.m_atmosphereLight.shadow.camera.far = 3e5;
        this.m_atmosphereLight.shadow.camera.left = -1e5;
        this.m_atmosphereLight.shadow.camera.right = 1e5;
        this.m_atmosphereLight.shadow.camera.top = 1e5;
        this.m_atmosphereLight.shadow.camera.bottom = -1e5;

        this.m_csmShadowNode = new CascadedShadowMapsNode(this.m_atmosphereLight);
        this.m_csmShadowNode.cascades = this.m_shadowCascades;
        this.m_csmShadowNode.maxFar = 1e5;
        this.m_csmShadowNode.fade = false;
        this.m_atmosphereLight.shadow.shadowNode = this.m_csmShadowNode;
        if (this.m_atmosphereContext != null) {
            this.m_atmosphereContext.sunDirectIntensity = this.m_atmosphereLight.directIntensity;
        }

        this.mapView.ready.then(() => {
            const renderer = this.mapView.renderer as Renderer & {
                contextNode?: { value: Record<string, unknown> };
            };
            if (renderer.contextNode != null) {
                renderer.contextNode.value[AtmosphereSystem.CONTEXT_KEY] = () =>
                    this.m_atmosphereContext;
            }

            // three r187 registers the custom light node on the light class
            // itself (`Light.registerNode`). Host bundles still shipping an
            // older three only expose the legacy `renderer.library.addLight`,
            // so detect at runtime: a planar map never renders the atmosphere
            // light, and must not die during startup because of a version
            // mismatch in this optional registration.
            const registrableLight = AtmosphereLight as typeof AtmosphereLight & {
                registerNode?: (nodeClass: typeof AtmosphereLightNode) => void;
            };
            const lightLibrary = (
                renderer as {
                    library?: {
                        addLight?: (
                            lightClass: typeof AtmosphereLight,
                            nodeClass: typeof AtmosphereLightNode
                        ) => void;
                    };
                }
            ).library;
            if (typeof registrableLight.registerNode === "function") {
                registrableLight.registerNode(AtmosphereLightNode);
            } else if (typeof lightLibrary?.addLight === "function") {
                lightLibrary.addLight(AtmosphereLight, AtmosphereLightNode);
            }

            const scene = this.mapView.scene as THREE.Scene & {
                backgroundNode?: THREE.Scene["backgroundNode"];
                environmentNode?: THREE.Scene["environmentNode"];
            };

            if (!this.isSpherical) {
                this.m_toneMappingExposure = 1;
                // Planar default; a mode the theme set explicitly wins.
                if (this.m_toneMappingMode === undefined) {
                    this.m_toneMappingMode = "aces";
                }
            }

            const vrm = new ViewRenderManager(renderer);
            vrm.csmShadowNode = this.m_csmShadowNode;
            const canvas = renderer.domElement as HTMLCanvasElement;
            vrm.setSize(canvas.clientWidth || 1, canvas.clientHeight || 1);
            vrm.exposure.value = this.m_toneMappingExposure;
            // The auto-exposure loop composes the adapted scale with this
            // manual base when enabled (the VRM re-applies it per frame).
            vrm.autoExposureBase = this.m_toneMappingExposure;
            renderer.toneMapping = THREE.NoToneMapping;
            // Async effect loads (e.g. LUT textures) request a frame through
            // this hook once their needsUpdate flag is set.
            vrm.onNeedsRender = () => {
                this.mapView.update();
            };
            // The froxel node's uniform bundle lives outside the atmosphere
            // renderGroup; feed it from this system every rendered frame.
            vrm.onVolumetricFogFrame = (manager, renderCamera) => {
                this.feedVolumetricFog(manager, renderCamera);
            };
            this.mapView.mapRenderingManager.viewRenderManager = vrm;
            this.mapView.mapRenderingManager.syncPostEffectsToVRM();
            // VRM now exists — push any config that updateOptions() received
            // earlier (it had no VRM to apply to at that time). Both the cloud
            // node and the fog knobs are latched: the theme is usually loaded
            // before init2() creates the VRM.
            this.applyCloudConfig();
            this.syncVolumetricFogConfig();

            const cam = this.mapView.getRteCamera();
            this.mapView.mapRenderingManager.setTranslucentRenderer(
                renderer,
                this.mapView.scene,
                cam
            );
            this.applyToneMappingMode();

            this.m_atmosphereLight.layers.enable(TRANSLUCENT_LAYER_BIT);
            this.mapView.scene.add(this.m_atmosphereLight);

            this.applyAtmosphereEnabled();
        });
    }

    get atmosphereContext(): AtmosphereContext | undefined {
        return this.m_atmosphereContext;
    }

    get isSunTimeAnimating(): boolean {
        return this.targetDate !== undefined;
    }

    /**
     * 当前 CSM 级联灯（阴影视图提供者消费：多视图合并剔除的视图集 = UE FShadowSceneRenderer
     * 建全部 FPackedView 的等价物）。shadowNode 被别的实现替换（如 VSM）或 CSM 尚未建灯时
     * 返回空 = 阴影视图走旧逐视图路径；nanite 阴影静态帧跳过依赖合并路径。
     */
    get csmShadowLights(): readonly THREE.DirectionalLight[] {
        const light = this.m_atmosphereLight;
        if (light == null || this.m_csmShadowNode == null) {
            return [];
        }
        if (light.shadow.shadowNode !== this.m_csmShadowNode) {
            return [];
        }
        return this.m_csmShadowNode.lights ?? [];
    }

    /**
     * One-shot LUT bootstrap for the constructor-time context. The first
     * context is created before the renderer exists, so the initialize +
     * refreshTextures sequence never ran for it: the tables stay empty and
     * every fresh page load renders the atmosphere-dependent post chain black.
     * Called from `update()` — outside any frame render, where the compute is
     * known to work.
     */
    private ensureLutComputed(): void {
        if (this.m_lutBootstrapDone) return;
        const renderer = this.mapView.renderer as Renderer & {
            _initialized?: boolean;
        };
        if (renderer == null || renderer._initialized === false) return;
        const context = this.m_atmosphereContext;
        if (context == null) return;
        try {
            context.lutNode.initialize(renderer);
        } catch (error) {
            // eslint-disable-next-line no-console
            console.error("AtmosphereSystem: failed to initialize the LUT textures", error);
            return;
        }
        this.m_lutBootstrapDone = true;
        void context.lutNode.refreshTextures(renderer).catch((error: unknown) => {
            // eslint-disable-next-line no-console
            console.error("AtmosphereSystem: failed to rebuild the LUT textures", error);
        });
    }

    /**
     * Wire the PCSS filter onto the cascade shadows when the wanted state
     * differs from what is wired. Retries once per `update()` until the CSM
     * cascade lights exist (they are created on the first shadow render). A
     * live filter swap rewires in place and asks the ViewRenderManager for a
     * rebuild, because the shadow filter is baked into the sampling materials
     * at build time.
     */
    private ensurePcssWired(): void {
        if (this.m_pcssWired === this.m_sunShadowPCSS) return;
        const csm = this.m_csmShadowNode;
        if (csm == null || csm.lights.length === 0) return;

        if (this.m_pcssUniforms == null) {
            this.m_pcssUniforms = createPcssShadowUniforms();
        }
        this.m_pcssUniforms.tanLightSourceAngle.value = Math.tan(
            ((this.m_sunShadowPCSSSourceAngle / 2) * Math.PI) / 180
        );
        this.m_pcssUniforms.maxKernelSize.value = this.m_sunShadowPCSSMaxFilterSize;

        const filterNode = this.m_sunShadowPCSS ? pcssShadowFilter(this.m_pcssUniforms) : null;
        for (const cascadeLight of csm.lights) {
            cascadeLight.shadow.filterNode = filterNode;
        }
        const hadFilter = this.m_pcssWired === true;
        this.m_pcssWired = this.m_sunShadowPCSS;

        // The shadow filter is baked into each lit material's node graph at
        // its first build (three reads `shadow.filterNode` in ShadowNode's
        // setup), and three caches that sampling subgraph on the ShadowNode
        // instance (`_node`) — it only rebuilds when `shadowMap.type` changes.
        // Drop the cached subgraph so the next build re-runs setupShadow and
        // picks up the new filterNode; flip the sun light's castShadow term of
        // the lights cache key so the lit materials actually rebuild (no frame
        // renders in between). The same recompile UnrealEngine does when its
        // PCSS permutation flips. Tiles loaded later build with the wired
        // filter directly.
        for (const cascadeShadowNode of csm._shadowNodes) {
            cascadeShadowNode._node = null;
            cascadeShadowNode._currentShadowType = null;
        }
        const light = this.m_atmosphereLight;
        if (light != null) {
            const castShadow = light.castShadow;
            light.castShadow = !castShadow;
            light.castShadow = castShadow;
        }
        if (hadFilter !== this.m_sunShadowPCSS) {
            // The post chain samples the cascades too (epipolar shadow
            // length); rebuild it alongside.
            const vrm = this.mapView.mapRenderingManager?.viewRenderManager;
            if (vrm != null) vrm.needsUpdate = true;
            this.mapView.update();
        }
    }

    update(date?: Date): void {
        this.ensureLutComputed();
        this.ensurePcssWired();
        if (date !== undefined) {
            this.currentDate = date;
            this.targetDate = undefined;
        } else {
            this.interpolateSunTime();
        }

        const d = this.currentDate ?? new Date();

        if (this.m_atmosphereContext != null) {
            updateCelestialDirections(
                this.m_atmosphereContext as unknown as AtmosphereCelestialUniforms,
                this.m_celestialDirections,
                d
            );

            this.updateMoonAngularRadius(d);
            this.updateCsmMaxFar();

            if (this.m_atmosphereLight != null) {
                this.m_atmosphereLight.target.position.set(0, 0, 0);
                this.m_atmosphereLight.target.updateMatrixWorld();
            }

            // Feed the screen-space shadow pass (the CSM proxy for "atmosphere
            // sun present" gates its wiring); the scene frame is an ECEF
            // translation, so the context's ECEF direction carries over.
            const vrm = this.mapView?.mapRenderingManager?.viewRenderManager;
            if (vrm?.screenSpaceShadowUniforms != null) {
                const ecef = (
                    this.m_atmosphereContext as unknown as {
                        sunDirectionECEF?: { value?: THREE.Vector3 };
                    }
                ).sunDirectionECEF;
                if (ecef?.value != null) {
                    vrm.screenSpaceShadowUniforms.sunDirection.value.copy(ecef.value);
                }
            }

            // Universal AO: hand the sky environment node the VRM's STABLE
            // SSAO factor texture node, so every material's indirect light
            // (terrain tiles, buildings, glTF) receives ambient occlusion
            // without any per-material wiring. The VRM value-swaps the node's
            // texture on SSAO enable/disable — live in built material graphs,
            // identity-compared here so the assignment happens once.
            if (vrm != null && this.m_envAOFactorNode !== vrm.ssaoFactorTextureNode) {
                this.m_envAOFactorNode = vrm.ssaoFactorTextureNode;
                const envNode = this.m_skyEnvironmentNode;
                if (envNode != null) {
                    envNode.aoFactorTextureNode = this.m_envAOFactorNode;
                }
            }
        }

        if (this.m_vfogEnabled) {
            this.ensureVfogProbe();
            this.refreshVfogProbe();
        }
    }

    updateOptions(options?: AtmosphereThemeConfig): void {
        if (options?.sunTime !== undefined) {
            this.targetDate = new Date(options.sunTime);
            if (this.currentDate === undefined) {
                this.currentDate = new Date(options.sunTime);
                this.targetDate = undefined;
            }
        }
        if (options?.sunTimeTransitionDuration !== undefined) {
            this.m_sunTimeTransitionDuration = options.sunTimeTransitionDuration;
        }
        if (options?.enabled !== undefined) {
            this.m_atmosphereEnabled = options.enabled;
        }
        if (options?.sunCastShadow !== undefined) {
            this.mapView.shadowsEnabled = options.sunCastShadow;
        }
        this.applyShadowOptions(options);
        if (options?.clouds !== undefined) {
            this.m_cloudsEnabled = typeof options.clouds === "boolean" ? options.clouds : true;
            if (typeof options.clouds === "object") {
                this.m_cloudConfig = { ...this.m_cloudConfig, ...options.clouds };
                this.applyCloudConfig();
            }
        }
        const starIntensity = options?.stars?.intensity;
        if (
            starIntensity !== undefined &&
            Number.isFinite(starIntensity) &&
            this.m_skyNode != null
        ) {
            // A live uniform: nothing in the node graph changes, the next frame
            // shows it.
            this.m_skyNode.starsNode.intensity.value = Math.max(starIntensity, 0);
        }
        const sunIntensity = options?.sunIntensity;
        if (
            sunIntensity !== undefined &&
            Number.isFinite(sunIntensity) &&
            this.m_atmosphereLight != null
        ) {
            // The sun's direct light only, as a live uniform: on the scene
            // through the light, inside the clouds through the context. The sky
            // and the skylight in the shadows keep their level.
            this.m_sunIntensity = Math.max(sunIntensity, 0);
            this.m_atmosphereLight.directIntensity.value = this.m_sunIntensity;
            if (this.m_atmosphereContext != null) {
                this.m_atmosphereContext.sunIntensity = this.m_sunIntensity;
            }
        }
        this.updateHeightFog(options?.heightFog);
        this.updateVolumetricFog(options?.volumetricFog);
        this.updateLocalFogVolumes(options?.localFogVolumes);
        this.updateFogVolumes(options?.fogVolumes);
        if (
            options?.aerialPerspective !== undefined &&
            typeof options.aerialPerspective === "object"
        ) {
            const vrm = this.mapView?.mapRenderingManager?.viewRenderManager;
            if (vrm) {
                vrm.config.aerialPerspective = {
                    ...vrm.config.aerialPerspective,
                    ...options.aerialPerspective
                };
                if (vrm.aerialNode != null) {
                    vrm.aerialNode.setConfig(options.aerialPerspective);
                }
                vrm.needsUpdate = true;
            }
        }
        const ctx = this.m_atmosphereContext;
        let needsPipelineRebuild = false;
        if (ctx != null) {
            if (options?.showGround !== undefined && options.showGround !== this.m_showGround) {
                this.m_showGround = options.showGround;
                ctx.showGround = this.m_showGround;
                needsPipelineRebuild = true;
            }
            if (
                options?.raymarchScattering !== undefined &&
                options.raymarchScattering !== this.m_raymarchScattering
            ) {
                this.m_raymarchScattering = options.raymarchScattering;
                ctx.raymarchScattering = this.m_raymarchScattering;
                needsPipelineRebuild = true;
            }
            if (
                options?.higherOrderScatteringTexture !== undefined &&
                options.higherOrderScatteringTexture !== this.m_higherOrderScatteringTexture
            ) {
                this.m_higherOrderScatteringTexture = options.higherOrderScatteringTexture;
                ctx.parameters.higherOrderScatteringTexture = this.m_higherOrderScatteringTexture;
                needsPipelineRebuild = true;
            }
            if (
                options?.accurateShadowScattering !== undefined &&
                options.accurateShadowScattering !== this.m_accurateShadowScattering
            ) {
                this.m_accurateShadowScattering = options.accurateShadowScattering;
                ctx.accurateShadowScattering = this.m_accurateShadowScattering;
                needsPipelineRebuild = true;
            }
            if (
                options?.correctAltitude !== undefined &&
                options.correctAltitude !== this.m_correctAltitude
            ) {
                this.m_correctAltitude = options.correctAltitude;
                ctx.correctAltitude = this.m_correctAltitude;
                needsPipelineRebuild = true;
            }
            if (
                options?.constrainCamera !== undefined &&
                options.constrainCamera !== this.m_constrainCamera
            ) {
                this.m_constrainCamera = options.constrainCamera;
                ctx.constrainCamera = this.m_constrainCamera;
                needsPipelineRebuild = true;
            }
        }
        if (needsPipelineRebuild) {
            const vrm = this.mapView?.mapRenderingManager?.viewRenderManager;
            if (vrm != null) vrm.needsUpdate = true;
        }
        let needsAtmosphereParamApply = false;
        let lutParamsChanged = false;
        const ap = options?.atmosphereParams;
        if (ap != null && typeof ap === "object") {
            if (
                ap.rayleighScale != null &&
                ap.rayleighScale !== this.m_atmosphereOverrides.rayleighScale
            ) {
                this.m_atmosphereOverrides.rayleighScale = ap.rayleighScale;
                needsAtmosphereParamApply = true;
                lutParamsChanged = true;
            }
            if (ap.mieScale != null && ap.mieScale !== this.m_atmosphereOverrides.mieScale) {
                this.m_atmosphereOverrides.mieScale = ap.mieScale;
                needsAtmosphereParamApply = true;
                lutParamsChanged = true;
            }
            if (
                ap.groundAlbedo != null &&
                ap.groundAlbedo !== this.m_atmosphereOverrides.groundAlbedo
            ) {
                this.m_atmosphereOverrides.groundAlbedo = ap.groundAlbedo;
                needsAtmosphereParamApply = true;
                lutParamsChanged = true;
            }
            if (
                ap.miePhaseFunctionG != null &&
                ap.miePhaseFunctionG !== this.m_atmosphereOverrides.miePhaseFunctionG
            ) {
                this.m_atmosphereOverrides.miePhaseFunctionG = ap.miePhaseFunctionG;
                needsAtmosphereParamApply = true;
                lutParamsChanged = true;
            }
            if (
                ap.luminanceScale != null &&
                ap.luminanceScale !== this.m_atmosphereOverrides.luminanceScale
            ) {
                this.m_atmosphereOverrides.luminanceScale = ap.luminanceScale;
                needsAtmosphereParamApply = true;
            }
        }
        if (needsAtmosphereParamApply) this.applyAtmosphereParams(lutParamsChanged);
        this.applyAtmosphereEnabled();
    }

    /**
     * Apply the `atmosphere.sunShadow*` theme knobs.
     *
     * Cascades and map size are baked into the CSM node on the first shadow pass
     * (the per-cascade lights and depth targets are created then). Swapping the
     * node afterwards crashes `CSMShadowNode.updateBefore` (its camera is still
     * null) and disposing the old maps silently leaves stale shadow textures, so
     * those two knobs are constructor-time only ({@link MapViewOptions}), and a
     * late theme change is ignored with a warning. The filter (a program cache
     * key) and the maximum distance stay live.
     */
    private applyShadowOptions(options?: AtmosphereThemeConfig): void {
        if (options == null) return;

        const csmInitialized =
            this.m_csmShadowNode != null && this.m_csmShadowNode.lights.length > 0;
        const requestedCascades = clampShadowCascades(
            options.sunShadowCascades ?? this.m_shadowCascades
        );
        const requestedMapSize = clampShadowMapSize(
            options.sunShadowMapSize ?? this.m_shadowMapSize
        );
        const nextFilter = options.sunShadowFilter ?? this.m_shadowFilter;
        const nextMaxDistance =
            options.sunShadowMaxDistance !== undefined
                ? options.sunShadowMaxDistance > 0
                    ? Math.min(
                          options.sunShadowMaxDistance,
                          AtmosphereSystem.SHADOW_DISABLE_DISTANCE
                      )
                    : undefined
                : this.m_shadowMaxDistance;
        // A non-positive (or non-finite) scale would zero or poison the bias;
        // keep the current one instead.
        const nextNormalBiasScale =
            options.sunShadowNormalBiasScale !== undefined &&
            Number.isFinite(options.sunShadowNormalBiasScale) &&
            options.sunShadowNormalBiasScale > 0
                ? options.sunShadowNormalBiasScale
                : this.m_sunShadowNormalBiasScale;

        // Cascades/map size only before the first shadow render.
        const nextCascades = csmInitialized ? this.m_shadowCascades : requestedCascades;
        const nextMapSize = csmInitialized ? this.m_shadowMapSize : requestedMapSize;
        if (
            csmInitialized &&
            (requestedCascades !== nextCascades || requestedMapSize !== nextMapSize)
        ) {
            logger.warn(
                "atmosphere.sunShadowCascades/sunShadowMapSize changed after shadow rendering " +
                    "started; set MapViewOptions.shadowCascades/shadowMapSize (or reload) instead."
            );
        }

        const cascadesChanged = nextCascades !== this.m_shadowCascades;
        const mapSizeChanged = nextMapSize !== this.m_shadowMapSize;
        const filterChanged = nextFilter !== this.m_shadowFilter;
        const maxDistanceChanged = nextMaxDistance !== this.m_shadowMaxDistance;
        const biasScaleChanged = nextNormalBiasScale !== this.m_sunShadowNormalBiasScale;

        // PCSS knobs: the enable toggle is structural, the angle and the
        // filter-size bound ride in uniforms (live on the next frame).
        const nextPcssEnabled =
            typeof options.sunShadowPCSS === "boolean"
                ? options.sunShadowPCSS
                : this.m_sunShadowPCSS;
        const nextPcssAngle =
            options.sunShadowPCSSSourceAngle !== undefined &&
            Number.isFinite(options.sunShadowPCSSSourceAngle) &&
            options.sunShadowPCSSSourceAngle > 0
                ? options.sunShadowPCSSSourceAngle
                : this.m_sunShadowPCSSSourceAngle;
        const nextPcssMaxFilterSize =
            options.sunShadowPCSSMaxFilterSize !== undefined &&
            Number.isFinite(options.sunShadowPCSSMaxFilterSize) &&
            options.sunShadowPCSSMaxFilterSize > 0
                ? options.sunShadowPCSSMaxFilterSize
                : this.m_sunShadowPCSSMaxFilterSize;
        const pcssEnabledChanged = nextPcssEnabled !== this.m_sunShadowPCSS;
        const pcssAngleChanged = nextPcssAngle !== this.m_sunShadowPCSSSourceAngle;
        const pcssMaxChanged = nextPcssMaxFilterSize !== this.m_sunShadowPCSSMaxFilterSize;

        const pcssChanged = pcssEnabledChanged || pcssAngleChanged || pcssMaxChanged;
        if (
            !cascadesChanged &&
            !mapSizeChanged &&
            !filterChanged &&
            !maxDistanceChanged &&
            !biasScaleChanged &&
            !pcssChanged
        ) {
            return;
        }

        this.m_shadowCascades = nextCascades;
        this.m_shadowMapSize = nextMapSize;
        this.m_shadowFilter = nextFilter;
        this.m_shadowMaxDistance = nextMaxDistance;
        this.m_sunShadowNormalBiasScale = nextNormalBiasScale;

        if (pcssChanged) {
            this.m_sunShadowPCSS = nextPcssEnabled;
            this.m_sunShadowPCSSSourceAngle = nextPcssAngle;
            this.m_sunShadowPCSSMaxFilterSize = nextPcssMaxFilterSize;
            if (this.m_pcssUniforms == null) {
                this.m_pcssUniforms = createPcssShadowUniforms();
            }
            this.m_pcssUniforms.tanLightSourceAngle.value = Math.tan(
                ((nextPcssAngle / 2) * Math.PI) / 180
            );
            this.m_pcssUniforms.maxKernelSize.value = nextPcssMaxFilterSize;
            // The filter swap rewires the cascade shadows on the next update;
            // a live filter swap needs the shadow materials rebuilt afterwards.
            this.m_pcssWired = null;
        }

        const light = this.m_atmosphereLight;
        if (light != null) {
            if (mapSizeChanged) {
                light.shadow.mapSize.set(nextMapSize, nextMapSize);
            }
            if (filterChanged) {
                // r186: PCFSoftShadowMap is gone; PCFShadowMap is the soft filter.
                this.mapView.renderer.shadowMap.type = THREE.PCFShadowMap;
            }
            if (cascadesChanged) {
                this.rebuildCsmShadowNode(nextCascades);
            }
            // Force a fresh split/layout pass with the new settings.
            this.m_lastCsmMaxFar = 0;
            this.m_lastCsmClosest = 0;
        }

        this.mapView.update();
    }

    /**
     * Replace the CSM node. Only safe before the first shadow pass: the new node
     * starts with `camera === null` and `lights.length === 0`, and its
     * `updateBefore` would throw if it were plugged into a running light graph.
     */
    private rebuildCsmShadowNode(cascades: number): void {
        const light = this.m_atmosphereLight;
        if (light == null) return;

        const previous = this.m_csmShadowNode;
        if (previous != null) {
            previous.dispose();
        }

        const csm = new CascadedShadowMapsNode(light);
        csm.cascades = cascades;
        csm.maxFar = 1e5;
        csm.fade = false;
        light.shadow.shadowNode = csm;
        this.m_csmShadowNode = csm;
        // The replacement's cascade shadows are fresh clones without the
        // filter; the next update() rewires per the current intent.
        this.m_pcssWired = null;
    }

    updateToneMapping(exposure?: number, mode?: ToneMappingMode): void {
        if (exposure !== undefined) {
            this.m_toneMappingExposure = exposure;
            const renderer = this.mapView.renderer as import("three/webgpu").Renderer | null;
            if (renderer != null) renderer.toneMappingExposure = this.m_toneMappingExposure;
            const vrm = this.mapView.mapRenderingManager.viewRenderManager;
            if (vrm != null) {
                vrm.exposure.value = this.m_toneMappingExposure;
                // The auto-exposure loop composes the adapted scale with this
                // manual base when enabled (the VRM re-applies it per frame).
                vrm.autoExposureBase = this.m_toneMappingExposure;
            }
        }
        if (mode !== undefined) {
            this.m_toneMappingMode = mode;
            this.applyToneMappingMode();
        }
    }

    /**
     * Push the persisted cloud config (quality preset + overrides) to the
     * cloudNode. Called from updateOptions() and re-callable later once the
     * VRM/cloudNode has been created by the first render.
     */
    private applyCloudConfig(): void {
        if (this.m_cloudConfig == null) return;
        const vrm = this.mapView?.mapRenderingManager?.viewRenderManager;
        if (vrm == null) return;
        // Re-apply whenever the cloud node finishes its async init, in case
        // updateOptions ran before the node existed.
        vrm.onCloudNodeReady = () => {
            this.applyCloudConfig();
        };
        if (vrm.cloudNode != null) {
            vrm.cloudNode.setConfig(this.m_cloudConfig as any);
        } else {
            // CloudNode is created lazily in buildNodeGraph; hand the config
            // over via the VRM's pending slot so it is applied on creation.
            vrm.pendingCloudConfig = this.m_cloudConfig;
        }
    }

    private applyToneMappingMode(): void {
        const mode = this.m_toneMappingMode;
        if (mode == null) return;
        const renderer = this.mapView.renderer as import("three/webgpu").Renderer | null;
        if (renderer == null) return;
        const vrm = this.mapView.mapRenderingManager.viewRenderManager;
        renderer.toneMapping = THREE.NoToneMapping;
        renderer.toneMappingExposure = this.m_toneMappingExposure;
        if (vrm != null) {
            vrm.config.toneMappingMode = mode;
            vrm.exposure.value = this.m_toneMappingExposure;
            // The auto-exposure loop composes the adapted scale with this
            // manual base when enabled (the VRM re-applies it per frame).
            vrm.autoExposureBase = this.m_toneMappingExposure;
            vrm.needsUpdate = true;
        }
    }

    /**
     * Snapshot of the effective atmosphere state.
     *
     * This is the read-back counterpart of `AtmosphereThemeConfig`: defaults
     * are filled in, runtime linkage is applied (atmosphere off disables
     * clouds / aerial perspective / height fog), and clamped values (shadow
     * cascades and map size, fog opacity, phase…) are the ones actually in
     * use. Prefer this over guessing from the theme.
     */
    getState(): AtmosphereRuntimeState {
        const effective = this.m_atmosphereEnabled && this.isSpherical;
        const vrm = this.mapView?.mapRenderingManager?.viewRenderManager;
        const vrmAerial = vrm?.config.aerialPerspective;
        const vrmClouds = vrm?.config.clouds;
        const vrmHeightFog = vrm?.config.heightFog;
        const vrmLocalFog = vrm?.config.localFogVolumes;
        const vrmFogVolumes = vrm?.config.volumetricFog?.fogVolumes;
        const colorToHex = (value: THREE.Color): string =>
            `#${value.getHexString(THREE.SRGBColorSpace)}`;

        return {
            themeEnabled: this.m_atmosphereEnabled,
            enabled: effective,
            isSpherical: this.isSpherical,
            sunTime: this.getCurrentDate().getTime(),
            isSunTimeAnimating: this.isSunTimeAnimating,
            sunTimeTransitionDuration: this.m_sunTimeTransitionDuration,
            sunIntensity: this.m_sunIntensity,
            stars: {
                intensity: this.m_skyNode?.starsNode.intensity.value ?? 0
            },
            atmosphereParams: { ...this.m_atmosphereOverrides },
            sunShadow: {
                cascades: this.m_shadowCascades,
                mapSize: this.m_shadowMapSize,
                filter: this.m_shadowFilter,
                maxDistance: this.m_shadowMaxDistance,
                normalBiasScale: this.m_sunShadowNormalBiasScale,
                pcss: this.m_sunShadowPCSS,
                pcssSourceAngle: this.m_sunShadowPCSSSourceAngle,
                pcssMaxFilterSize: this.m_sunShadowPCSSMaxFilterSize
            },
            clouds: {
                enabled:
                    vrmClouds !== undefined ? vrmClouds.enabled : effective && this.m_cloudsEnabled,
                ...(this.m_cloudConfig != null
                    ? { config: { ...this.m_cloudConfig } as unknown as CloudConfig }
                    : {})
            },
            aerialPerspective: {
                enabled: vrmAerial !== undefined ? vrmAerial.enabled : effective,
                lighting: vrmAerial?.lighting ?? false,
                transmittance: vrmAerial?.transmittance ?? true,
                inscattering: vrmAerial?.inscattering ?? true,
                moonScattering: vrmAerial?.moonScattering ?? false,
                correctGeometricError: vrmAerial?.correctGeometricError ?? true
            },
            heightFog: {
                enabled:
                    vrmHeightFog !== undefined
                        ? vrmHeightFog.enabled
                        : effective && this.m_heightFogEnabled,
                config: {
                    enabled: this.m_heightFogEnabled,
                    density: this.m_heightFogDensity,
                    height: this.m_heightFogHeight,
                    falloff: this.m_heightFogFalloff,
                    startDistance: this.m_heightFogStartDistance,
                    endDistance: this.m_heightFogEndDistance,
                    maxOpacity: this.m_heightFogMaxOpacity,
                    inscatteringColor: colorToHex(this.m_heightFogInscatteringColor),
                    directionalInscatteringColor: colorToHex(this.m_heightFogDirectionalColor),
                    phaseG: this.m_heightFogPhaseG,
                    directionalInscatteringStartDistance: this.m_heightFogDirectionalStartDistance,
                    shadows: this.m_heightFogShadows,
                    skyDistance: this.m_heightFogSkyDistance,
                    skyLightInfluence: this.m_heightFogSkyLightInfluence,
                    secondFog: {
                        density: this.m_heightFogSecondDensity,
                        falloff: this.m_heightFogSecondFalloff,
                        heightOffset: this.m_heightFogSecondHeightOffset
                    }
                }
            },
            localFogVolumes: {
                enabled:
                    vrmLocalFog !== undefined
                        ? vrmLocalFog.enabled
                        : effective && this.m_localFogVolumeInstances.length > 0,
                volumes: JSON.parse(
                    JSON.stringify(this.m_localFogVolumesSource)
                ) as LocalFogVolumeConfig[]
            },
            fogVolumes: {
                enabled:
                    vrmFogVolumes !== false &&
                    effective &&
                    this.m_vfogEnabled &&
                    this.m_fogVolumeInstances.length > 0,
                volumes: JSON.parse(JSON.stringify(this.m_fogVolumesSource)) as FogVolumeConfig[]
            },
            flags: {
                showGround: this.m_showGround,
                raymarchScattering: this.m_raymarchScattering,
                higherOrderScatteringTexture: this.m_higherOrderScatteringTexture,
                accurateShadowScattering: this.m_accurateShadowScattering,
                correctAltitude: this.m_correctAltitude,
                constrainCamera: this.m_constrainCamera
            }
        };
    }

    getCurrentDate(): Date {
        return this.currentDate ?? this.targetDate ?? new Date();
    }

    setCurrentDate(date: Date, instant: boolean = false): void {
        if (instant || this.m_sunTimeTransitionDuration <= 0) {
            this.currentDate = date;
            this.targetDate = undefined;
        } else {
            this.targetDate = date;
            if (this.currentDate === undefined) {
                this.currentDate = new Date(date.getTime());
                this.targetDate = undefined;
            }
        }
        this.update();
        this.mapView.update();
    }

    private static readonly MS_PER_DAY = 86400000;

    private timeOfDayMs(d: Date): number {
        return (
            ((d.getHours() * 60 + d.getMinutes()) * 60 + d.getSeconds()) * 1000 +
            d.getMilliseconds()
        );
    }

    private interpolateSunTime(): void {
        if (this.targetDate === undefined || this.currentDate === undefined) {
            return;
        }

        const now = performance.now();
        if (this.m_lastSunTimeUpdateMs === 0) {
            this.m_lastSunTimeUpdateMs = now;
        }
        const deltaMs = Math.min(now - this.m_lastSunTimeUpdateMs, 100);
        this.m_lastSunTimeUpdateMs = now;

        const target = this.targetDate;
        // ?? 2000: a lost duration (undefined) used to poison alpha into NaN,
        // which constructed an Invalid Date that permanently stuck the
        // transition (the completion check `NaN < 1` is never true) and NaN'd
        // the whole atmosphere context — black scene after any sunTime change.
        const duration = this.m_sunTimeTransitionDuration ?? 2000;

        if (duration <= 0) {
            this.currentDate = new Date(target.getTime());
            this.targetDate = undefined;
            this.m_lastSunTimeUpdateMs = 0;
            return;
        }

        // Step 1: Instantly snap calendar date (year/month/day) to target
        const cur = this.currentDate;
        if (
            cur.getFullYear() !== target.getFullYear() ||
            cur.getMonth() !== target.getMonth() ||
            cur.getDate() !== target.getDate()
        ) {
            this.currentDate = new Date(
                target.getFullYear(),
                target.getMonth(),
                target.getDate(),
                cur.getHours(),
                cur.getMinutes(),
                cur.getSeconds(),
                cur.getMilliseconds()
            );
        }

        if (deltaMs <= 0) return;

        // Step 2: Interpolate time-of-day (ms since midnight) using shortest path
        const curTod = this.timeOfDayMs(this.currentDate);
        const tgtTod = this.timeOfDayMs(target);

        let diff = tgtTod - curTod;
        if (diff > AtmosphereSystem.MS_PER_DAY / 2) diff -= AtmosphereSystem.MS_PER_DAY;
        if (diff < -AtmosphereSystem.MS_PER_DAY / 2) diff += AtmosphereSystem.MS_PER_DAY;

        if (Math.abs(diff) < 1) {
            this.currentDate = new Date(target.getTime());
            this.targetDate = undefined;
            this.m_lastSunTimeUpdateMs = 0;
            return;
        }

        // NaN/undefined-proof interpolation (duration guarded above).
        const timeConstant = Math.max(duration, 1) / 5;
        const alpha = 1 - Math.exp(-deltaMs / timeConstant);
        const newTod = curTod + diff * alpha;

        // Wrap into [0, MS_PER_DAY) and construct date on target's calendar day
        const wrappedTod =
            ((newTod % AtmosphereSystem.MS_PER_DAY) + AtmosphereSystem.MS_PER_DAY) %
            AtmosphereSystem.MS_PER_DAY;
        const totalSec = Math.floor(wrappedTod / 1000);
        const constructed = new Date(
            target.getFullYear(),
            target.getMonth(),
            target.getDate(),
            Math.floor(totalSec / 3600),
            Math.floor((totalSec % 3600) / 60),
            totalSec % 60,
            Math.round(wrappedTod % 1000)
        );
        if (Number.isNaN(constructed.getTime())) {
            // Self-heal: never let an invalid intermediate date latch the
            // transition (Invalid's own getters return NaN, so the completion
            // check below can never fire again once poisoned).
            this.currentDate = new Date(target.getTime());
            this.targetDate = undefined;
            this.m_lastSunTimeUpdateMs = 0;
            return;
        }
        this.currentDate = constructed;
    }

    private loadMoonTextures(): void {
        const skyNode = this.m_skyNode;
        if (skyNode == null) return;

        const loader = new THREE.TextureLoader();
        const resolve = (uri: string) => resolveResourceUrl(uri);

        const colorTex = loader.load(resolve("resources/moon/color.jpg"), tex => {
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.anisotropy = 16;
        });
        skyNode.moonNode.colorNode = texture(colorTex);

        const displacementTex = loader.load(resolve("resources/moon/displacement.jpg"), tex => {
            tex.colorSpace = THREE.NoColorSpace;
            tex.generateMipmaps = false;
        });
        skyNode.moonNode.displacementNode = texture(displacementTex);
    }

    private updateMoonAngularRadius(date: Date): void {
        const skyNode = this.m_skyNode;
        if (skyNode == null) return;

        const jd = JulianDate.fromDate(date);
        Simon1994PlanetaryPositions.computeMoonPositionInEarthInertialFrame(
            jd,
            this.m_scratchMoonPos
        );
        const distance = this.m_scratchMoonPos.length();
        const angularRadius = AtmosphereSystem.MOON_RADIUS / distance;
        skyNode.moonNode.angularRadius.value = angularRadius;
    }

    private updateCsmMaxFar(): void {
        const csm = this.m_csmShadowNode;
        const light = this.m_atmosphereLight;
        if (csm == null || light == null) return;

        // The far PLANE stays globe-spanning (d + r + maxElev, reversed depth — nothing visible
        // is ever clipped, so looking far away costs nothing). But the CSM cascades need the
        // SCENE extent: fed the planetary far they spread over 200 km and shadow resolution
        // collapses to sub-texel mush (a 100 m caster under a single ~12 m texel). Give them
        // the tight, view-dependent scene far (the pre-globe-coverage formula) instead; the
        // disable branch below still switches shadows off at horizon-scale ranges.
        const projection = this.mapView.projection;
        const sceneFar =
            projection.type === ProjectionType.Spherical
                ? (this.mapView.clipPlanesEvaluator as TiltViewClipPlanesEvaluator).computeSceneFar(
                      this.mapView.camera,
                      projection,
                      this.mapView.elevationProvider
                  )
                : Number(this.mapView.viewRanges.far);

        // Cesium-style closest-object proxy: the camera height above TERRAIN stands in for the
        // nearest receiver size (a camera skimming 20 m above the ground observes meter-scale
        // receivers; a satellite view only needs block-scale shadows). NOTE this must be the
        // height above the elevation surface, NOT the ellipsoid altitude — terrain at 300 m
        // would otherwise make a street-level camera read "large objects" and never clamp.
        // Below the small-object threshold the CascadedShadowMapsNode clamps each cascade's
        // depth extent, decoupling near resolution from the total range.
        const groundDistance = projection.groundDistance(this.mapView.camera.position);
        const terrainElevation = this.mapView.elevationProvider?.getHeight(
            this.mapView.projection.unprojectPoint(this.mapView.camera.position),
            14
        );
        const heightAboveTerrain =
            terrainElevation !== undefined ? groundDistance - terrainElevation : groundDistance;
        csm.closestObjectSize = Math.max(heightAboveTerrain, 1);

        // Planetary kill-switch: judged on the UNCLAMPED scene estimate. The previous code
        // compared the already-clamped `viewFar` against the limit, so the branch could never
        // fire and shadows stayed enabled at horizon/globe scale.
        const userMaxDistance = this.m_shadowMaxDistance;
        if (userMaxDistance === undefined && sceneFar > AtmosphereSystem.SHADOW_DISABLE_DISTANCE) {
            if (light.castShadow) {
                light.castShadow = false;
            }
            return;
        }

        // Adaptive shadow-range floor: keep the full 20 km only for high/aerial cameras; a
        // street-level view scales the floor with the camera height (3 km–20 km) so the
        // cascade split distances — and the footprint each cascade re-renders — stay small.
        // Measured on the stress demo: a 4-cascade 20 km range put the whole caster set into
        // cascades 2 and 3; capping the range to 3 km cut shadow draw calls by ~26% at the
        // same load. An explicit `sunShadowMaxDistance` wins over both the scene estimate and
        // the floor. ×10 matches the visible ground footprint at a 55° tilt.
        const adaptiveFloor = Math.min(
            AtmosphereSystem.SHADOW_MINIMUM_DISTANCE,
            Math.max(3000, heightAboveTerrain * 10)
        );
        const viewFar =
            userMaxDistance !== undefined
                ? Math.min(userMaxDistance, AtmosphereSystem.SHADOW_DISABLE_DISTANCE)
                : Math.min(
                      Math.max(sceneFar, adaptiveFloor),
                      AtmosphereSystem.SHADOW_DISABLE_DISTANCE
                  );

        if (!light.castShadow && this.m_atmosphereEnabled && this.mapView.shadowsEnabled) {
            light.castShadow = true;
        }

        csm.lightMargin = viewFar;

        // Sun elevation drives the per-cascade caster sweep length (shadow length is
        // casterHeight / sin(elevation)). The scene is RTE (a translation of ECEF), so
        // the camera's radial direction is the local up and the light position points
        // towards the sun in the same frame.
        const up = this.mapView.camera.position.clone().normalize();
        const sunDirection = light.position.clone().normalize();
        csm.sunElevationSin = THREE.MathUtils.clamp(Math.abs(sunDirection.dot(up)), 0.05, 1);

        const desiredMaxFar = viewFar;
        // UE 原式（ShadowSetup.cpp ProjectWholeSceneDirectionalShadow）：全场景方向光级联视锥
        // 每帧无条件重推，没有"范围变化超阈值才更新"的门控——门控会让级联覆盖停留旧值，
        // 影子图案相对几何滞后滑动（zoom 抖动时最明显）。three CSMShadowNode.updateFrustums
        // 的文档同样要求"每次相机变化都调用"= 每移动帧。旧门控（maxFar 10% / closest 4% /
        // cameraMoved ε）是为压 split 跳变发明的；跳变若复现，按 UE 的级联混合因子处理，
        // 不靠冻结更新。
        if (csm.camera != null) {
            csm.maxFar = desiredMaxFar;
            csm.updateFrustums();
            this.m_lastCsmMaxFar = desiredMaxFar;
            this.m_lastCsmClosest = csm.closestObjectSize;
        }

        for (let i = 0; i < csm.lights.length; i++) {
            const sc = csm.lights[i].shadow.camera;
            sc.near = 0;
            sc.far = viewFar * 3;
            sc.updateProjectionMatrix();
        }

        // Adaptive receiver normal bias, per cascade (see SunShadowNormalBias.ts):
        // three renders the shadow depth pass itself, so UnrealEngine's texel-size
        // and slope scaling of the depth bias both land on the sampled normalBias
        // instead. Writes are plain uniform updates — no material rebuild. The
        // elevation sine is clamped to [0.05, 1] above; the helper re-guards.
        for (let i = 0; i < csm.lights.length; i++) {
            const cascadeShadow = csm.lights[i].shadow;
            const cascadeCam = cascadeShadow.camera;
            const texelWidth = (cascadeCam.right - cascadeCam.left) / cascadeShadow.mapSize.width;
            cascadeShadow.normalBias = computeSunShadowNormalBias(
                texelWidth,
                csm.sunElevationSin,
                this.m_sunShadowNormalBiasScale
            );
        }
    }

    private applyAtmosphereEnabled(): void {
        const effective = this.m_atmosphereEnabled && this.isSpherical;

        const vrm = this.mapView.mapRenderingManager.viewRenderManager;
        const desiredLensFlare = effective;
        const desiredAerial = effective;
        const desiredClouds = effective && this.m_cloudsEnabled;
        const desiredHeightFog = effective && this.m_heightFogEnabled;
        const desiredVolumetricFog = effective && this.m_vfogEnabled;
        const desiredLocalFogVolumes = effective && this.m_localFogVolumeInstances.length > 0;

        const vrmChanged =
            vrm == null ||
            vrm.config.lensFlare.enabled !== desiredLensFlare ||
            vrm.config.aerialPerspective.enabled !== desiredAerial ||
            (vrm.config.clouds != null && vrm.config.clouds.enabled !== desiredClouds) ||
            (vrm.config.heightFog != null && vrm.config.heightFog.enabled !== desiredHeightFog) ||
            (vrm.config.volumetricFog != null &&
                vrm.config.volumetricFog.enabled !== desiredVolumetricFog) ||
            (vrm.config.localFogVolumes != null &&
                vrm.config.localFogVolumes.enabled !== desiredLocalFogVolumes);

        const lightNeedsUpdate =
            this.m_atmosphereLight != null &&
            (this.m_atmosphereLight.visible !== effective ||
                this.m_atmosphereLight.castShadow !== (effective && this.mapView.shadowsEnabled));

        const scene = this.mapView.scene as THREE.Scene & {
            backgroundNode?: THREE.Scene["backgroundNode"];
            environmentNode?: THREE.Scene["environmentNode"];
        };
        // Enabled side MUST also compare environmentNode: an environment-less
        // but background-matching scene (detach, partial HMR reset) would
        // early-return here forever and the SSAO material-mode factor (which
        // rides scene.environmentNode → SkyEnvironmentNode) silently dies.
        const sceneNeedsUpdate = effective
            ? scene.backgroundNode !== (this.m_skyNode as THREE.Scene["backgroundNode"]) ||
              scene.environmentNode !==
                  (this.m_skyEnvironmentNode as THREE.Scene["environmentNode"])
            : scene.backgroundNode != null || scene.environmentNode != null;

        if (!vrmChanged && !lightNeedsUpdate && !sceneNeedsUpdate) {
            return;
        }

        if (lightNeedsUpdate && this.m_atmosphereLight != null) {
            this.m_atmosphereLight.visible = effective;
            this.m_atmosphereLight.castShadow = effective && this.mapView.shadowsEnabled;
        }

        if (sceneNeedsUpdate) {
            if (effective) {
                scene.background = null;
                scene.backgroundNode = this.m_skyNode as THREE.Scene["backgroundNode"];
                const skyEnvNode = skyEnvironment() as unknown as {
                    aoFactorTextureNode?: unknown;
                } & THREE.Scene["environmentNode"];
                // Re-attach the universal AO factor node. Wire it DIRECTLY
                // from the VRM's stable texture node — NOT from
                // m_envAOFactorNode (which the per-frame sync fills LATER):
                // assigning undefined at creation leaves the node with a null
                // factor, the material graphs built at that moment cache the
                // multiply-less chain, and later property updates never
                // rebuild them (the SSAO factor silently dies).
                this.m_skyEnvironmentNode = skyEnvNode;
                const vrm = this.mapView.mapRenderingManager.viewRenderManager;
                skyEnvNode.aoFactorTextureNode = vrm ? vrm.ssaoFactorTextureNode : null;
                // The environment capture is deferred while the camera moves;
                // ask for the still frame that performs it (on-demand loop).
                (skyEnvNode as { onNeedsRender?: () => void }).onNeedsRender = () =>
                    vrm?.onNeedsRender?.();
                scene.environmentNode = skyEnvNode as THREE.Scene["environmentNode"];
            } else {
                scene.backgroundNode = null;
                scene.environmentNode = null;
                this.m_skyEnvironmentNode = undefined;
            }
        }

        if (vrmChanged && vrm != null) {
            vrm.config.lensFlare.enabled = desiredLensFlare;
            vrm.config.aerialPerspective.enabled = desiredAerial;
            if (vrm.config.clouds != null) {
                vrm.config.clouds.enabled = desiredClouds;
            }
            if (vrm.config.heightFog != null) {
                vrm.config.heightFog.enabled = desiredHeightFog;
            }
            if (vrm.config.volumetricFog != null) {
                vrm.config.volumetricFog.enabled = desiredVolumetricFog;
            }
            if (vrm.config.localFogVolumes != null) {
                vrm.config.localFogVolumes.enabled = desiredLocalFogVolumes;
            }
            vrm.needsUpdate = true;
            // The structural flip rewires the render graph. On the on-demand
            // render loop nothing else asks for the frame that rebuilds it, so
            // a theme that enables a pass at load time (e.g. static
            // `atmosphere.localFogVolumes`) would stay node-less until the
            // next user interaction. Wake exactly one frame.
            this.mapView.update();
        }
    }

    /**
     * Sync the `atmosphere.heightFog` theme section into the live uniforms.
     * Uniform-only: nothing here rebuilds the pipeline; the `enabled` flip is
     * structural and reconciled by {@link applyAtmosphereEnabled} (which
     * `updateOptions` calls at its end).
     */
    private updateHeightFog(fog?: HeightFogConfig): void {
        if (fog == null) return;
        if (fog.enabled !== undefined) {
            this.m_heightFogEnabled = fog.enabled;
        }
        const num = (v: number | undefined, fallback: number, clampMin?: number): number => {
            if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
            return clampMin !== undefined ? Math.max(v, clampMin) : v;
        };
        this.m_heightFogDensity = num(fog.density, this.m_heightFogDensity, 0);
        this.m_heightFogHeight = num(fog.height, this.m_heightFogHeight);
        this.m_heightFogFalloff = num(fog.falloff, this.m_heightFogFalloff, 0);
        this.m_heightFogStartDistance = num(fog.startDistance, this.m_heightFogStartDistance, 0);
        this.m_heightFogEndDistance = num(fog.endDistance, this.m_heightFogEndDistance, 0);
        this.m_heightFogMaxOpacity = THREE.MathUtils.clamp(
            num(fog.maxOpacity, this.m_heightFogMaxOpacity, 0),
            0,
            1
        );
        this.m_heightFogPhaseG = THREE.MathUtils.clamp(
            num(fog.phaseG, this.m_heightFogPhaseG, 0),
            0,
            0.99
        );
        this.m_heightFogDirectionalStartDistance = num(
            fog.directionalInscatteringStartDistance,
            this.m_heightFogDirectionalStartDistance,
            0
        );
        this.m_heightFogSkyDistance = Math.max(
            num(fog.skyDistance, this.m_heightFogSkyDistance, 0),
            1000
        );
        this.m_heightFogSkyLightInfluence = THREE.MathUtils.clamp(
            num(fog.skyLightInfluence, this.m_heightFogSkyLightInfluence, 0),
            0,
            1
        );
        if (fog.secondFog !== undefined) {
            this.updateHeightFogSecond(fog.secondFog);
        }
        if (fog.shadows !== undefined && fog.shadows !== this.m_heightFogShadows) {
            this.m_heightFogShadows = fog.shadows;
            // Structural: the fog node's CSM input is wired at graph build
            // time, and the ViewRenderManager reads the flag off its own
            // config when it rebuilds the chain — mirror it there first, or
            // the rebuild reproduces the same node.
            const vrm = this.mapView?.mapRenderingManager?.viewRenderManager;
            if (vrm != null) {
                if (vrm.config.heightFog == null) {
                    vrm.config.heightFog = { enabled: false };
                }
                vrm.config.heightFog.shadows = fog.shadows;
                vrm.needsUpdate = true;
            }
        }
        if (typeof fog.inscatteringColor === "string") {
            this.m_heightFogInscatteringColor = parseThemeColor(
                fog.inscatteringColor,
                this.m_heightFogInscatteringColor
            );
        }
        if (typeof fog.directionalInscatteringColor === "string") {
            this.m_heightFogDirectionalColor = parseThemeColor(
                fog.directionalInscatteringColor,
                this.m_heightFogDirectionalColor
            );
        }
        this.applyHeightFogTo(this.m_atmosphereContext);
    }

    /**
     * Second height-fog line integral (UE `SecondFogData`), uniform-only.
     * The ranges are UE's `FExponentialHeightFogData::ClampToValidRanges` —
     * "This might be different from the UI clamp": `FogDensity` 0..10 and
     * `FogHeightFalloff` 0..2 in its UI units, which are this theme's
     * per-meter values ×10. Fields left out keep their live value.
     */
    private updateHeightFogSecond(second: SecondHeightFogConfig): void {
        const num = (v: number | undefined, fallback: number): number =>
            typeof v === "number" && Number.isFinite(v) ? v : fallback;
        this.m_heightFogSecondDensity = THREE.MathUtils.clamp(
            num(second.density, this.m_heightFogSecondDensity),
            0,
            1
        );
        this.m_heightFogSecondFalloff = THREE.MathUtils.clamp(
            num(second.falloff, this.m_heightFogSecondFalloff),
            0,
            0.2
        );
        this.m_heightFogSecondHeightOffset = num(
            second.heightOffset,
            this.m_heightFogSecondHeightOffset
        );
    }

    /** Mirror the current height-fog values into a context's uniforms. */
    private applyHeightFogTo(context: AtmosphereContext | undefined): void {
        if (context == null) return;
        context.heightFogParams.value.set(
            this.m_heightFogDensity,
            this.m_heightFogFalloff,
            this.m_heightFogHeight,
            this.m_heightFogStartDistance
        );
        context.heightFogParams2.value.set(
            this.m_heightFogEndDistance,
            this.m_heightFogMaxOpacity,
            this.m_heightFogPhaseG,
            this.m_heightFogDirectionalStartDistance
        );
        context.heightFogParams3.value.set(
            this.m_heightFogSkyDistance,
            this.m_heightFogSkyLightInfluence,
            0,
            0
        );
        // UE SceneCore.cpp: FogData[1].Height = FogData[0].Height + SecondFogData.FogHeightOffset
        context.heightFogSecondParams.value.set(
            this.m_heightFogSecondDensity,
            this.m_heightFogSecondFalloff,
            this.m_heightFogHeight + this.m_heightFogSecondHeightOffset,
            0
        );
        // uniform("vec3") values are Vector3s; Color carries r/g/b (no x/y/z),
        // so copy() would poison the uniform with NaN — write by components.
        context.heightFogInscattering.value.set(
            this.m_heightFogInscatteringColor.r,
            this.m_heightFogInscatteringColor.g,
            this.m_heightFogInscatteringColor.b
        );
        context.heightFogDirectional.value.set(
            this.m_heightFogDirectionalColor.r,
            this.m_heightFogDirectionalColor.g,
            this.m_heightFogDirectionalColor.b
        );
    }

    /**
     * Sync `theme.atmosphere.volumetricFog` into the live state. UE values:
     * distance 6000 cm (60 m), g 0.2, albedo white, emissive black,
     * extinction 1, start/near-fade 0; SceneCore.cpp:418/429 clamps g into
     * [-0.99, 0.99] and extinction to >= 0. All fields except the four
     * structural knobs are uniform-fed (no pipeline rebuild).
     */
    private updateVolumetricFog(fog?: VolumetricFogConfig): void {
        if (fog == null) return;
        // Snapshot the structural knobs BEFORE clamping/assigning so the
        // history-invalidation generation can detect a real change.
        const prevGridPS = this.m_vfogGridPixelSize;
        const prevGridZ = this.m_vfogGridSizeZ;
        const prevFiltering = this.m_vfogFilteringQuality;
        const prevLocalFogVolumes = this.m_vfogLocalFogVolumes;
        const prevFogVolumes = this.m_vfogFogVolumes;
        const prevTemporal = this.m_vfogTemporalReprojection;
        const prevJitter = this.m_vfogJitter;
        const prevConservative = this.m_vfogConservativeDepth;
        const num = (v: number | undefined, fallback: number, min: number): number =>
            Math.max(min, finiteOr(v, fallback, min));
        if (fog.enabled !== undefined) {
            this.m_vfogEnabled = fog.enabled === true;
        }
        this.m_vfogDistance = num(fog.distance, this.m_vfogDistance, 0);
        this.m_vfogStartDistance = num(fog.startDistance, this.m_vfogStartDistance, 0);
        this.m_vfogNearFadeInDistance = num(
            fog.nearFadeInDistance,
            this.m_vfogNearFadeInDistance,
            0
        );
        this.m_vfogScatteringDistribution = Math.max(
            -0.99,
            Math.min(0.99, finiteOr(fog.scatteringDistribution, this.m_vfogScatteringDistribution))
        );
        this.m_vfogExtinctionScale = num(fog.extinctionScale, this.m_vfogExtinctionScale, 0);
        this.m_vfogGridPixelSize = Math.max(
            4,
            Math.min(64, Math.round(finiteOr(fog.gridPixelSize, this.m_vfogGridPixelSize)))
        );
        this.m_vfogGridSizeZ = Math.max(
            8,
            Math.min(256, Math.round(finiteOr(fog.gridSizeZ, this.m_vfogGridSizeZ)))
        );
        this.m_vfogFilteringQuality = Math.max(
            0,
            Math.min(2, Math.round(finiteOr(fog.filteringQuality, this.m_vfogFilteringQuality)))
        );
        if (fog.localFogVolumes !== undefined) {
            this.m_vfogLocalFogVolumes = fog.localFogVolumes === true;
        }
        if (fog.fogVolumes !== undefined) {
            this.m_vfogFogVolumes = fog.fogVolumes === true;
        }
        // Card 07 defaults: temporal/jitter/conservative on, weight .9.
        if (fog.temporalReprojection !== undefined) {
            this.m_vfogTemporalReprojection = fog.temporalReprojection === true;
        }
        if (fog.jitter !== undefined) this.m_vfogJitter = fog.jitter === true;
        if (fog.conservativeDepth !== undefined) {
            this.m_vfogConservativeDepth = fog.conservativeDepth === true;
        }
        if (fog.historyWeight !== undefined) {
            this.m_vfogHistoryWeight = Math.max(0, Math.min(1, finiteOr(fog.historyWeight, 0.9)));
        }
        if (fog.healingFrames !== undefined) {
            this.m_vfogHealingFrames = Math.max(
                0,
                Math.min(120, Math.round(finiteOr(fog.healingFrames, 12)))
            );
        }
        if (
            prevGridPS !== this.m_vfogGridPixelSize ||
            prevGridZ !== this.m_vfogGridSizeZ ||
            prevFiltering !== this.m_vfogFilteringQuality ||
            prevLocalFogVolumes !== this.m_vfogLocalFogVolumes ||
            prevFogVolumes !== this.m_vfogFogVolumes ||
            prevTemporal !== this.m_vfogTemporalReprojection ||
            prevJitter !== this.m_vfogJitter ||
            prevConservative !== this.m_vfogConservativeDepth
        ) {
            // A rebuilt froxel node has fresh, uninitialized history textures.
            this.m_vfogStructureGen++;
        }
        if (typeof fog.albedo === "string") {
            this.m_vfogAlbedo = parseThemeColor(fog.albedo, this.m_vfogAlbedo);
        }
        if (typeof fog.emissive === "string") {
            this.m_vfogEmissive = parseThemeColor(fog.emissive, this.m_vfogEmissive);
        }
        this.syncVolumetricFogConfig();
    }

    /**
     * Mirror the clamped state into the VRM config. Structural changes bump
     * needsUpdate (a fresh froxel grid is allocated at build time); value
     * changes go through applyUniformParams only. The enabled flag is also
     * reconciled by applyAtmosphereEnabled (atmosphere/projection gating).
     */
    private syncVolumetricFogConfig(): void {
        const vrm = this.mapView?.mapRenderingManager?.viewRenderManager;
        if (vrm == null || vrm.config.volumetricFog == null) return;
        const c = vrm.config.volumetricFog;
        const effective = this.m_atmosphereEnabled && this.isSpherical && this.m_vfogEnabled;
        const structuralChanged =
            c.enabled !== effective ||
            c.gridPixelSize !== this.m_vfogGridPixelSize ||
            c.gridSizeZ !== this.m_vfogGridSizeZ ||
            c.filteringQuality !== this.m_vfogFilteringQuality ||
            c.localFogVolumes !== this.m_vfogLocalFogVolumes ||
            c.fogVolumes !== this.m_vfogFogVolumes ||
            c.temporalReprojection !== this.m_vfogTemporalReprojection ||
            c.jitter !== this.m_vfogJitter ||
            c.conservativeDepth !== this.m_vfogConservativeDepth;
        c.enabled = effective;
        c.gridPixelSize = this.m_vfogGridPixelSize;
        c.gridSizeZ = this.m_vfogGridSizeZ;
        c.filteringQuality = this.m_vfogFilteringQuality;
        c.localFogVolumes = this.m_vfogLocalFogVolumes;
        c.fogVolumes = this.m_vfogFogVolumes;
        c.temporalReprojection = this.m_vfogTemporalReprojection;
        c.jitter = this.m_vfogJitter;
        c.conservativeDepth = this.m_vfogConservativeDepth;
        c.historyWeight = this.m_vfogHistoryWeight;
        c.distance = this.m_vfogDistance;
        c.startDistance = this.m_vfogStartDistance;
        c.nearFadeInDistance = this.m_vfogNearFadeInDistance;
        c.scatteringDistribution = this.m_vfogScatteringDistribution;
        c.albedo = `#${this.m_vfogAlbedo.getHexString()}`;
        c.emissive = `#${this.m_vfogEmissive.getHexString()}`;
        c.extinctionScale = this.m_vfogExtinctionScale;
        if (structuralChanged) {
            vrm.needsUpdate = true;
            this.mapView.update();
        }
        vrm.applyUniformParams();
    }

    /**
     * Plan B sky-light production: sample the atmosphere LUTs ONCE into a
     * 2x1 float target — texel 0 = sun illuminance at the camera, texel 1 =
     * indirect sky luminance in the representative (camera-forward)
     * sky direction — then cache the values on the CPU. UE's SkyLightColor is a
     * single color uniform, so this representative-direction radiance is its
     * equivalent. A GPU-side per-froxel LUT lookup (plan A) is deferred to M3.
     * Re-reads only when the sun or view direction changes measurably.
     */
    private ensureVfogProbe(): void {
        const ctx = this.m_atmosphereContext;
        const renderer = this.mapView.renderer as Renderer & { _initialized?: boolean };
        if (
            this.m_vfogProbeFailed ||
            !this.m_vfogEnabled ||
            !this.m_lutBootstrapDone ||
            ctx == null ||
            renderer == null ||
            renderer._initialized === false
        ) {
            return;
        }
        if (this.m_vfogProbeContext === ctx && this.m_vfogProbeTarget != null) return;
        this.m_vfogProbeTarget?.dispose();
        this.m_vfogProbeMaterial?.dispose();
        this.m_vfogProbeContext = ctx;

        const target = new THREE.RenderTarget(VF_SKY_PROBE_PIXELS, 1, {
            type: THREE.FloatType,
            depthBuffer: false,
            minFilter: THREE.NearestFilter,
            magFilter: THREE.NearestFilter
        });
        const sunDirection = uniform(new THREE.Vector3(0, 1, 0), "vec3");
        const cameraUnit = uniform(new THREE.Vector3(1, 0, 0), "vec3");
        const viewDirection = uniform(new THREE.Vector3(0, 0, -1), "vec3");
        const sunIntensity = uniform(1, "float");
        // One pixel per probe slot: 0 = sun illuminance, the rest evaluate the
        // sky along probeDirs[k]. A single draw — per-draw viewport/scissor
        // changes do not take effect inside one render pass on this backend.
        const probeDirs = uniformArray(
            Array.from({ length: VF_SKY_PROBE_PIXELS }, () => new THREE.Vector3(0, 1, 0)),
            "vec3"
        );
        const p = ctx.parametersNode;
        const transmittance = ctx.lutNode.getTextureNode("transmittance");
        const material = new THREE.NodeMaterial();
        material.toneMapped = false;
        material.fragmentNode = Fn(() => {
            const radius = cameraUnit.length();
            const cosLight = cameraUnit.dot(sunDirection).div(radius);
            const sun = p.solarIrradiance
                .mul(getTransmittanceToSun(transmittance, radius, cosLight))
                .mul(p.sunRadianceToLuminance)
                .mul(p.luminanceScale)
                .mul(sunIntensity);
            // Pixel k (top-left origin, QuadMesh.uv()) addresses slot k; dynamic
            // indexing of a uniform array is valid in a fragment shader.
            const slot = int(screenUV.x.mul(float(VF_SKY_PROBE_PIXELS)))
                .clamp(0, VF_SKY_PROBE_PIXELS - 1)
                .toVar("vfogProbeSlot");
            const probeDir = probeDirs.element(slot).toVar("vfogProbeDir");
            const sky = getIndirectLuminance(cameraUnit, probeDir, vec2(0), sunDirection).get(
                "luminance"
            );
            return select(slot.lessThan(1), vec4(sun, 1), vec4(sky, 1));
        })();
        const quad = new THREE.QuadMesh();
        quad.material = material;
        this.m_vfogProbeTarget = target;
        this.m_vfogProbeMaterial = material;
        this.m_vfogProbeQuad = quad;
        this.m_vfogProbeUniforms = { sunDirection, cameraUnit, viewDirection, sunIntensity, probeDirs };
    }

    /** Dispatch the cached LUT readback when the sun/view direction changed. */
    private refreshVfogProbe(): void {
        if (this.m_vfogProbePending || this.m_vfogProbeFailed) return;
        const ctx = this.m_atmosphereContext;
        const target = this.m_vfogProbeTarget;
        const quad = this.m_vfogProbeQuad;
        const uniforms = this.m_vfogProbeUniforms;
        const renderer = this.mapView.renderer as Renderer & { _initialized?: boolean };
        if (
            ctx == null ||
            target == null ||
            quad == null ||
            uniforms == null ||
            renderer == null ||
            renderer._initialized === false ||
            this.m_vfogFramesSinceLut < 3
        ) {
            return;
        }
        const sun = ctx.sunDirectionECEF?.value as THREE.Vector3 | undefined;
        if (sun == null) return;
        const camera = this.mapView.camera;
        const position = (ctx._overrideCameraPositionECEF ?? camera.position) as THREE.Vector3;
        // The representative direction must be a bright SKY direction: the
        // camera forward at a tilted map view points into the ground, and the
        // zenith is much dimmer than the horizon in this atmospheric model.
        // Project the sun onto the local horizon and tip it slightly upward:
        // that reads as the warm hemisphere UE bakes into SkyLightColor.
        // Local ENU basis at the camera — the SH rows are fitted in this frame.
        const up = this.m_vfogScratchPosition.copy(position).normalize();
        const east = this.m_vfogSkyEast.set(0, 0, 1).cross(up);
        if (east.lengthSq() < 1e-10) east.set(1, 0, 0);
        east.normalize();
        const north = this.m_vfogSkyNorth.crossVectors(up, east);
        this.m_vfogSkyUp.copy(up);
        // Refresh keys: the sun moved, or the camera moved far enough that the
        // local frame / LUT position changed. (The analytic fog re-evaluates its
        // sky lookup per pixel; the fit is its band-limited equivalent.)
        const threshold = 0.01;
        const positionThreshold = 2000;
        if (
            sun.distanceToSquared(this.m_vfogProbeSunKey) < threshold * threshold &&
            position.distanceToSquared(this.m_vfogProbePosKey) <
                positionThreshold * positionThreshold
        ) {
            return;
        }
        const worldToUnit = ctx.parameters.worldToUnit;
        uniforms.sunDirection.value.copy(sun);
        uniforms.cameraUnit.value.copy(position).multiplyScalar(worldToUnit);
        uniforms.sunIntensity.value = this.m_sunIntensity;
        this.m_vfogProbeSunKey.copy(sun);
        this.m_vfogProbePosKey.copy(position);

        this.m_vfogProbePending = true;
        const saved = THREE.RendererUtils.resetRendererState(renderer);
        renderer.setRenderTarget(target);
        // Probe slots 1..N: direction k - 1 (mirrored above the horizon) in ECEF.
        const dirs = uniforms.probeDirs.array;
        dirs[0].set(0, 1, 0);
        for (let k = 1; k < VF_SKY_PROBE_PIXELS; ++k) {
            const enu = this.vfogSkyProbeEnu(k - 1, this.m_vfogSkyScratch);
            dirs[k]
                .set(0, 0, 0)
                .addScaledVector(east, enu.x)
                .addScaledVector(north, enu.y)
                .addScaledVector(up, enu.z)
                .normalize();
        }
        quad.render(renderer);
        renderer.setRenderTarget(null);
        THREE.RendererUtils.restoreRendererState(renderer, saved);
        void renderer.readRenderTargetPixelsAsync(target, 0, 0, VF_SKY_PROBE_PIXELS, 1).then(
            (pixels: TypedArray) => {
                this.m_vfogProbePending = false;
                if (!(pixels instanceof Float32Array)) {
                    console.error(
                        "AtmosphereSystem: volumetric fog probe readback did not return a Float32Array"
                    );
                    this.m_vfogProbeFailed = true;
                    return;
                }
                const data = pixels;
                if (
                    data == null ||
                    data.length < VF_SKY_PROBE_PIXELS * 4 ||
                    data.some((v: number) => !Number.isFinite(v) || v < 0)
                ) {
                    this.m_vfogProbeFailed = true;
                    return;
                }
                this.m_vfogProbeSun.set(data[0], data[1], data[2]);
                this.applyVfogSkyShFit(data);
                this.mapView.update();
            },
            () => {
                // Keep the last cached values; the next direction change
                // retries instead of spamming a failing readback.
                this.m_vfogProbePending = false;
                this.m_vfogProbeFailed = true;
            }
        );
    }

    /**
     * Per-frame feed of the froxel node's independent uniforms. Everything
     * here is CPU numeric state — compute dispatches do not refresh the
     * atmosphere renderGroup, so none of these may be read from it blindly.
     */
    private feedVolumetricFog(vrm: ViewRenderManager, camera: THREE.PerspectiveCamera): void {
        const node = vrm.volumetricFogNode;
        const ctx = this.m_atmosphereContext;
        const renderer = this.mapView.renderer as Renderer;
        if (node == null || ctx == null || renderer == null) return;
        const u = node.uniforms;
        // Same unit scale the analytic height fog uses for its CSM matrices —
        // the compute kernel folds it into every cascade lookup (M2b).
        u.worldToUnit.value = ctx.parameters.worldToUnit;
        const geoCamera = this.mapView.camera;
        const viewToEcef = this.m_vfogScratchMatrix.multiplyMatrices(
            ctx.matrixWorldToECEF.value,
            geoCamera.matrixWorld
        );
        const position = (ctx._overrideCameraPositionECEF ?? geoCamera.position) as THREE.Vector3;
        // The projection/view matrices are captured BEFORE FSR's beginFrame
        // jitter lands (VRM calls this hook ahead of it), so they are
        // unjittered like UE's `UnjitteredPrevTranslatedWorldToClip`.

        const start = Math.max(0, this.m_vfogStartDistance);
        const maxDistance = Math.max(0, start + this.m_vfogDistance);
        const viewRect = vrm.getScenePassSize(this.m_vfogScratchSize);
        const display = renderer.getDrawingBufferSize(this.m_vfogScratchDisplay);

        // ---- M2a history validity (UE cpp:1617-1626, on-demand adaptation) ----
        const hasPrev = this.m_vfogFrame > 0 && Number.isFinite(this.m_vfogPrevCameraECEF.x);
        // A camera cut is a DISCONTINUOUS jump, not ordinary smooth motion
        // (reprojection handles the latter). Thresholds are deliberately wide.
        const cameraCut =
            hasPrev &&
            (position.distanceToSquared(this.m_vfogPrevCameraECEF) > 50000 * 50000 ||
                this.matrixRotationJump(viewToEcef, this.m_vfogPrevViewToECEF) > 0.5);
        // UE cpp:2034-2045 keeps the history across view-size changes by
        // expressing the lookup in the previous view's extent (FSR dynamic
        // resolution moves the scene-pass rect on every step). Only a capacity
        // change — the drawing buffer resized, which reallocates the 3D volumes
        // and leaves the history undefined — invalidates it.
        const capacityChanged =
            hasPrev &&
            (this.m_vfogPrevDisplay.x !== display.x || this.m_vfogPrevDisplay.y !== display.y);
        const structureChanged = this.m_vfogLastStructureGen !== this.m_vfogStructureGen;
        this.m_vfogHistoryValid =
            this.m_vfogTemporalReprojection &&
            hasPrev &&
            !cameraCut &&
            !capacityChanged &&
            !structureChanged;
        u.historyValid.value = this.m_vfogHistoryValid ? 1 : 0;

        // M3 engine adaptation of UE's continuous-realtime history gate:
        // on-demand rendering stops the rAF loop as soon as the scene is
        // static, which would freeze the noisy 4-supersample, no-history
        // frame after a cut/resize/rebuild. Camera motion is a softer reset
        // (reprojection handles it) but explicit healing still guarantees
        // convergence after the user lets go. The hook is the same one the
        // LUT / cloud async paths use: mapView.update() sets updatePending so
        // isDynamicFrame keeps requesting frames until the counter is full.
        const cameraMoved =
            hasPrev &&
            (position.distanceToSquared(this.m_vfogPrevCameraECEF) > 0.01 * 0.01 ||
                this.matrixRotationJump(viewToEcef, this.m_vfogPrevViewToECEF) > 1e-4);
        if (this.m_vfogTemporalReprojection) {
            if (!this.m_vfogHistoryValid || cameraMoved) {
                node.framesSinceHistoryInvalid = 0;
            } else {
                node.framesSinceHistoryInvalid++;
            }
            if (node.framesSinceHistoryInvalid < this.m_vfogHealingFrames) {
                vrm.onNeedsRender?.();
            }
        }

        // Fold P_prev × R_prev⁻¹ × R_current into one mat4 and the ECEF camera
        // delta into a clip offset. No 6.4e6 m ECEF subtraction in the shader.
        if (this.m_vfogTemporalReprojection) {
            this.m_vfogScratchRotInv.copy(this.m_vfogPrevViewToECEF).invert();
            this.m_vfogScratchReprojection
                .multiplyMatrices(this.m_vfogPrevProj, this.m_vfogScratchRotInv)
                .multiply(viewToEcef);
            if (hasPrev) {
                this.m_vfogScratchDelta.copy(position).sub(this.m_vfogPrevCameraECEF);
                this.m_vfogScratchClipOffset
                    .set(
                        this.m_vfogScratchDelta.x,
                        this.m_vfogScratchDelta.y,
                        this.m_vfogScratchDelta.z,
                        0
                    )
                    .applyMatrix4(
                        this.m_vfogScratchVP.multiplyMatrices(
                            this.m_vfogPrevProj,
                            this.m_vfogScratchRotInv
                        )
                    );
            } else {
                this.m_vfogScratchClipOffset.set(0, 0, 0, 0);
            }
            u.prevReprojectionMatrix.value.copy(this.m_vfogScratchReprojection);
            u.prevReprojectionOffset.value.copy(this.m_vfogScratchClipOffset);
        }

        u.matrixViewToECEF.value.copy(viewToEcef);
        u.matrixECEFToView.value.copy(viewToEcef).invert();
        u.projectionMatrix.value.copy(camera.projectionMatrix);
        u.inverseProjectionMatrix.value.copy(camera.projectionMatrixInverse);
        const d = invDeviceZFromThreeProjection(camera.projectionMatrix);
        const inv = createInvDeviceZToWorldZTransform(d.depthMul, d.depthAdd);
        u.invDeviceZToWorldZTransform.value.set(inv.c0, inv.c1, inv.c2, inv.c3);

        u.cameraPositionECEF.value.copy(position);

        // ---- P2: froxel LFV injection uniforms ----
        // Same ordered instance set the analytic LFV pass consumes (UE's
        // per-view priority/distance sort with the engine's 16-slot capacity).
        // The centre is subtracted in JS double precision and only then stored
        // into f32 uniforms: an ECEF absolute value has ~0.5 m f32 ulp.
        const orderedLfvs = orderLocalFogVolumes(this.m_localFogVolumeInstances, position);
        u.lfvCount.value = orderedLfvs.length;
        for (let i = 0; i < orderedLfvs.length; ++i) {
            const instance = orderedLfvs[i];
            (u.lfvCenterRel.array[i] as THREE.Vector3).copy(instance.centerECEF).sub(position);
            (u.lfvInvTransform.array[i] as THREE.Matrix4).copy(instance.invTransform);
            (u.lfvParams.array[i] as THREE.Vector4).set(
                instance.radialFogDensity,
                instance.heightFogDensity,
                instance.safeFalloff,
                instance.heightFogOffset
            );
            (u.lfvParams2.array[i] as THREE.Vector4).set(
                instance.startDistance,
                instance.radius,
                instance.phaseG,
                0
            );
            (u.lfvAlbedo.array[i] as THREE.Vector3).copy(instance.albedo);
            (u.lfvEmissive.array[i] as THREE.Vector3).copy(instance.emissive);
        }

        // ---- P3: declarative fog volume injection uniforms (MD_Volume) ----
        // Same priority/distance packing as LFV (UE's packing key). The centre
        // is subtracted in JS double precision before the f32 upload. All
        // per-volume fields share ONE vec4 array (WebGPU caps a shader stage at
        // 12 uniform buffers); polygon vertices are re-packed in the SAME order
        // so the kernel's slot-5 zw range always matches the instance.
        const orderedFvs = orderFogVolumes(this.m_fogVolumeInstances, position, FOG_VOLUME_MAX);
        const packed = u.fvPacked.array as THREE.Vector4[];
        let vertexCursor = 0;
        let fvWritten = 0;
        const fvVertexCapacity = FOG_VOLUME_MAX * FOG_VOLUME_MAX_VERTICES;
        for (let i = 0; i < orderedFvs.length; ++i) {
            const instance = orderedFvs[i];
            const vertexCount = instance.vertices.length;
            if (vertexCursor + vertexCount > fvVertexCapacity) break;
            const base = i * FOG_VOLUME_STRIDE_VEC4;
            const e = instance.toLocal.elements;
            packed[base].set(
                instance.centerECEF.x - position.x,
                instance.centerECEF.y - position.y,
                instance.centerECEF.z - position.z,
                instance.shapeCode
            );
            // Column-major mat4: columns 0..2 are the rotation; column 3 is
            // translation-free and never referenced (kernel input w = 0).
            packed[base + 1].set(e[0], e[1], e[2], e[3]);
            packed[base + 2].set(e[4], e[5], e[6], e[7]);
            packed[base + 3].set(e[8], e[9], e[10], e[11]);
            packed[base + 4].set(
                instance.boundsRadius,
                instance.minAltitude,
                instance.maxAltitude,
                0
            );
            packed[base + 5].set(
                instance.extinction,
                instance.invert ? 1 : 0,
                vertexCursor,
                vertexCount
            );
            packed[base + 6].set(instance.halfSize.x, instance.halfSize.y, instance.halfSize.z, 0);
            packed[base + 7].set(instance.albedo.x, instance.albedo.y, instance.albedo.z, 0);
            packed[base + 8].set(instance.emissive.x, instance.emissive.y, instance.emissive.z, 0);
            for (let v = 0; v < vertexCount; ++v) {
                (u.fvVertices.array[vertexCursor + v] as THREE.Vector2).copy(
                    instance.vertices[v]
                );
            }
            vertexCursor += vertexCount;
            fvWritten++;
        }
        u.fvCount.value = fvWritten;

        let height = ctx.cameraHeight?.value ?? 0;
        if (!Number.isFinite(height) || Math.abs(height) < 1e-6) {
            // The context's onRenderUpdate value is one frame behind on the
            // first render; fall back to the geocentric radius difference.
            height = Math.max(0, position.length() - ctx.parameters.bottomRadius);
        }
        u.cameraHeight.value = height;

        // Reversed-depth linearization: deviceZ = A + B/viewZ with
        // A = -projection[10], B = projection[14]; linear = B/(deviceZ - A).
        const e = camera.projectionMatrix.elements;
        const depthUniforms = vrm.volumetricFogDepthUniforms;
        if (depthUniforms != null) {
            depthUniforms.a.value = e[14];
            depthUniforms.b.value = -e[10];
        }

        const fog = ctx.heightFogParams.value;
        const second = ctx.heightFogSecondParams.value;
        u.fogDensity0.value = fog.x;
        u.fogFalloff0.value = fog.y;
        u.fogHeight0.value = fog.z;
        u.fogDensity1.value = second.x;
        u.fogFalloff1.value = second.y;
        u.fogHeight1.value = second.z;

        const sun = ctx.sunDirectionECEF?.value as THREE.Vector3 | undefined;
        if (sun != null) u.sunDirection.value.copy(sun);
        u.sunIlluminance.value.copy(this.m_vfogProbeSun);
        // UE sky term `SkyLightColor × GetSkySHDiffuseSimple(CV × -g)`
        // (VolumetricFog.usf:991-1051). Once the sky probe has been read back,
        // the skySh rows carry an L1 fit of the LUT sky radiance in the local
        // ENU frame and skyLight is 1. Before the first readback the neutral
        // fallback applies: unit SH (row 0 = (1,1,1)) × a single color, which is
        // UE's literal single-SkyLightColor form.
        const fitted = this.m_vfogSkyShReady;
        u.skyLight.value.set(
            fitted ? 1 : this.m_vfogProbeSky.r,
            fitted ? 1 : this.m_vfogProbeSky.g,
            fitted ? 1 : this.m_vfogProbeSky.b
        );
        u.skyShEast.value.copy(this.m_vfogSkyEast);
        u.skyShNorth.value.copy(this.m_vfogSkyNorth);
        u.skyShUp.value.copy(this.m_vfogSkyUp);
        u.skyVolumetricIntensity.value = this.m_heightFogSkyLightInfluence;
        u.skyVisibility.value = 1;
        for (let i = 0; i < 9; ++i) {
            const row = u.skySh.array[i] as THREE.Vector4;
            // Basis 0 is the constant term, so the fallback is a unit sky.
            if (i === 0) row.set(1, 1, 1, 0);
            else row.set(0, 0, 0, 0);
            if (fitted) row.copy(this.m_vfogSkyShRows[i]);
        }
        node.skyShFitError = this.m_vfogSkyShError;
        node.skyShFitErrorMean = this.m_vfogSkyShErrorMean;

        node.prepare({
            viewRectSize: { x: viewRect.x, y: viewRect.y },
            displaySize: { x: display.x, y: display.y },
            prevViewRectSize: hasPrev
                ? { x: this.m_vfogPrevViewRect.x, y: this.m_vfogPrevViewRect.y }
                : { x: viewRect.x, y: viewRect.y },
            nearPlane: camera.near,
            // Grid Z spans the FOG range, not the 4000 km camera far plane
            // (same convention as the kernel bench).
            farPlane: maxDistance,
            startDistance: start,
            maxDistance,
            frameNumber: this.m_vfogFrame++,
            // M2a cvars — the bench omits these and keeps M1's jitter/history off.
            jitter: this.m_vfogJitter,
            temporalReprojection: this.m_vfogTemporalReprojection,
            historyWeight: this.m_vfogHistoryWeight,
            conservativeDepth: this.m_vfogConservativeDepth
        });
        // `prepare()` seeds prevResourceGridSize with the CURRENT grid; restore
        // the previous frame's value for FixupHistoryUV's gather (card 04 :14).
        if (hasPrev) {
            u.prevResourceGridSize.value.copy(this.m_vfogPrevResourceGrid);
        }
        const mapping = node.gridMapping;
        if (mapping != null) {
            this.m_vfogPrevResourceGrid.set(mapping.resourceGrid.x, mapping.resourceGrid.y);
        }

        // Latch this frame's transforms for the next frame's reprojection.
        this.m_vfogPrevProj.copy(camera.projectionMatrix);
        this.m_vfogPrevViewToECEF.copy(viewToEcef);
        this.m_vfogPrevCameraECEF.copy(position);
        this.m_vfogPrevViewRect.set(viewRect.x, viewRect.y);
        this.m_vfogPrevDisplay.set(display.x, display.y);
        this.m_vfogLastStructureGen = this.m_vfogStructureGen;
        this.m_vfogFramesSinceLut++;
    }

    /**
     * Probe direction k in the camera's local ENU frame, on an equal-area ring
     * grid over the UPPER hemisphere: a below-horizon lookup of the analytic
     * fog is mirrored above the horizon (HeightFogTsl.ts `skyRay`), so the
     * fitted function only lives there. Held-out directions (k ≥ the fitted
     * count) sit half a ring step off the fitted grid.
     */
    private vfogSkyProbeEnu(k: number, out: THREE.Vector3): THREE.Vector3 {
        const heldOut = k >= VF_SKY_SH_SAMPLES;
        const i = heldOut ? k - VF_SKY_SH_SAMPLES : k;
        const ring = Math.floor(i / VF_SKY_SH_PER_RING);
        const col = i % VF_SKY_SH_PER_RING;
        // Equal-area rings: sin(elevation) uniformly spaced on (0, 1).
        const z = (ring + 0.5) / VF_SKY_SH_RINGS;
        const r = Math.sqrt(Math.max(0, 1 - z * z));
        const az = ((col + (heldOut ? 0.5 : 0) + ring * 0.5) / VF_SKY_SH_PER_RING) * Math.PI * 2;
        return out.set(Math.cos(az) * r, Math.sin(az) * r, z);
    }

    /** Real SH bases up to band 2 of a unit direction, unnormalized. */
    private vfogSkyBasis(d: THREE.Vector3, out: number[]): number[] {
        const { x, y, z } = d;
        out[0] = 1;
        out[1] = x;
        out[2] = y;
        out[3] = z;
        out[4] = x * y;
        out[5] = y * z;
        out[6] = z * x;
        out[7] = x * x - y * y;
        out[8] = 3 * z * z - 1;
        return out;
    }

    /**
     * Reduce the sky probe to UE's `SkyLightColor × GetSkySHDiffuseSimple(dir)`
     * form: a least-squares band-2 SH fit of the sampled radiance in the local
     * ENU frame. Row r holds the RGB coefficients of basis r, which the kernel
     * sums against the same bases of `CV × -g`. The held-out samples give the
     * fit error (the fit is band-limited, so this is the model error, not noise).
     */
    private applyVfogSkyShFit(data: Float32Array): void {
        const nB = VF_SKY_SH_BASES;
        // Normal equations of the SH bases over the fitted samples.
        const a = Array.from({ length: nB }, () => new Array<number>(nB).fill(0));
        const b = Array.from({ length: nB }, () => [0, 0, 0]);
        const phi = new Array<number>(nB).fill(0);
        for (let k = 0; k < VF_SKY_SH_SAMPLES; ++k) {
            this.vfogSkyBasis(this.vfogSkyProbeEnu(k, this.m_vfogSkyScratch), phi);
            const o = (k + 1) * 4;
            for (let i = 0; i < nB; ++i) {
                for (let j = 0; j < nB; ++j) a[i][j] += phi[i] * phi[j];
                for (let c = 0; c < 3; ++c) b[i][c] += phi[i] * data[o + c];
            }
        }
        const coeff = this.solveLinear(a, b); // coeff[basis][channel]
        if (coeff == null) return;
        for (let r = 0; r < nB; ++r) {
            this.m_vfogSkyShRows[r].set(coeff[r][0], coeff[r][1], coeff[r][2], 0);
        }
        // Held-out error on luminance (Rec. 709).
        let max = 0;
        let sum = 0;
        let count = 0;
        for (let k = VF_SKY_SH_SAMPLES; k < VF_SKY_SH_SAMPLES + VF_SKY_SH_HELD_OUT; ++k) {
            this.vfogSkyBasis(this.vfogSkyProbeEnu(k, this.m_vfogSkyScratch), phi);
            const o = (k + 1) * 4;
            let predicted = 0;
            let reference = 0;
            for (let c = 0; c < 3; ++c) {
                const w = c === 0 ? 0.2126 : c === 1 ? 0.7152 : 0.0722;
                let v = 0;
                for (let r = 0; r < nB; ++r) v += coeff[r][c] * phi[r];
                predicted += w * v;
                reference += w * data[o + c];
            }
            const rel = Math.abs(predicted - reference) / Math.max(reference, 1e-6);
            max = Math.max(max, rel);
            sum += rel;
            count++;
        }
        this.m_vfogSkyShError = max;
        this.m_vfogSkyShErrorMean = sum / Math.max(1, count);
        this.m_vfogSkyShReady = true;
    }

    /** Gaussian elimination with partial pivoting on an n x n system, 3 RHS. */
    private solveLinear(a: number[][], b: number[][]): number[][] | null {
        const n = a.length;
        const m = a.map((row, i) => [...row, ...b[i]]);
        for (let col = 0; col < n; ++col) {
            let pivot = col;
            for (let r = col + 1; r < n; ++r) {
                if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
            }
            if (Math.abs(m[pivot][col]) < 1e-12) return null;
            if (pivot !== col) {
                const t = m[pivot];
                m[pivot] = m[col];
                m[col] = t;
            }
            const d = m[col][col];
            for (let c = col; c < n + 3; ++c) m[col][c] /= d;
            for (let r = 0; r < n; ++r) {
                if (r === col) continue;
                const f = m[r][col];
                if (f === 0) continue;
                for (let c = col; c < n + 3; ++c) m[r][c] -= f * m[col][c];
            }
        }
        return m.map((row) => row.slice(n));
    }

    /** Max absolute 3×3 rotation-element jump — a coarse camera-cut detector. */
    private matrixRotationJump(a: THREE.Matrix4, b: THREE.Matrix4): number {
        const ea = a.elements;
        const eb = b.elements;
        let max = 0;
        for (const c of [0, 1, 2, 4, 5, 6, 8, 9, 10]) {
            max = Math.max(max, Math.abs(ea[c] - eb[c]));
        }
        return max;
    }

    /**
     * Rebuild the CPU-side local fog volume instances from the theme
     * (`atmosphere.localFogVolumes`) — the port of UE's
     * `GetLocalFogVolumeViewSortingData` preparation: drop volumes whose
     * extinctions are both non-positive, apply UE's packing guards
     * (`SafeFallOff = max(falloff, 1) × 0.01`, radius, phase clamp) and build
     * the ECEF → unit-sphere transform. Downstream everything is a uniform
     * write; the empty ↔ non-empty transition is the only structural change
     * (reconciled by {@link applyAtmosphereEnabled}).
     */
    private updateLocalFogVolumes(volumes?: LocalFogVolumeConfig[]): void {
        if (volumes === undefined) return;
        this.m_localFogVolumesSource = JSON.parse(
            JSON.stringify(volumes)
        ) as LocalFogVolumeConfig[];
        const instances: LocalFogVolumeInstance[] = [];
        const projection = this.mapView?.projection;
        if (projection != null && projection.type === ProjectionType.Spherical) {
            const albedoFallback = new THREE.Color(0xffffff);
            const emissiveFallback = new THREE.Color(0x000000);
            for (const volume of volumes) {
                if (volume == null || volume.center == null) continue;
                const { longitude, latitude, altitude } = volume.center;
                if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) continue;

                // UE: "this volume will never be visible".
                const radialFogDensity = finiteOr(volume.radialFogDensity, 0.002, 0);
                const heightFogDensity = finiteOr(volume.heightFogDensity, 0.001, 0);
                if (radialFogDensity <= 0 && heightFogDensity <= 0) continue;

                // UE's uniform scale is never allowed to collapse.
                const radius = Math.max(finiteOr(volume.radius, 100), 1e-3);
                const center = projection.projectPoint(
                    {
                        longitude,
                        latitude,
                        altitude: Number.isFinite(altitude) ? (altitude as number) : 0
                    },
                    new THREE.Vector3()
                ) as THREE.Vector3;

                // Local ENU frame: the volume's local Z is the height-fog
                // "up", so the default orientation gives a level fog layer on
                // any point of the globe (not one aligned with the ECEF Z).
                const normal = projection.surfaceNormal(center);
                const up = new THREE.Vector3(normal.x, normal.y, normal.z);
                if (up.lengthSq() < 1e-12) {
                    up.copy(center);
                }
                up.normalize();
                const east = new THREE.Vector3(0, 0, 1).cross(up);
                if (east.lengthSq() < 1e-12) {
                    // Poles: any east works; pick the component of +X.
                    east.set(1, 0, 0).addScaledVector(up, -up.x);
                }
                east.normalize();
                const north = new THREE.Vector3().crossVectors(up, east).normalize();

                // Optional [heading, pitch, roll] rotation (degrees), applied
                // in that order to the local ENU basis.
                const rotationValues = Array.isArray(volume.rotation) ? volume.rotation : [0, 0, 0];
                const heading = THREE.MathUtils.degToRad(finiteOr(rotationValues[0], 0));
                const pitch = THREE.MathUtils.degToRad(finiteOr(rotationValues[1], 0));
                const roll = THREE.MathUtils.degToRad(finiteOr(rotationValues[2], 0));
                const rotation = new THREE.Quaternion();
                if (heading !== 0 || pitch !== 0 || roll !== 0) {
                    rotation
                        .setFromAxisAngle(up, -heading)
                        .multiply(new THREE.Quaternion().setFromAxisAngle(east, pitch))
                        .multiply(new THREE.Quaternion().setFromAxisAngle(north, roll));
                }

                // UE `PreTranslatedInvTransform` = inverse(RotationScale):
                // columns are the local axes scaled by the sphere radius.
                const xAxis = east.clone().applyQuaternion(rotation).multiplyScalar(radius);
                const yAxis = north.clone().applyQuaternion(rotation).multiplyScalar(radius);
                const zAxis = up.clone().applyQuaternion(rotation).multiplyScalar(radius);
                const invTransform = new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis).invert();

                const albedoColor =
                    typeof volume.fogAlbedo === "string"
                        ? parseThemeColor(volume.fogAlbedo, albedoFallback)
                        : albedoFallback;
                const emissiveColor =
                    typeof volume.fogEmissive === "string"
                        ? parseThemeColor(volume.fogEmissive, emissiveFallback)
                        : emissiveFallback;

                instances.push({
                    centerECEF: center,
                    invTransform,
                    radialFogDensity,
                    heightFogDensity,
                    // UE's packing guard, "to avoid artifact when the camera is
                    // looking toward the horizon at the level of the offset".
                    safeFalloff: Math.max(finiteOr(volume.heightFogFalloff, 1000), 1) * 0.01,
                    heightFogOffset: finiteOr(volume.heightFogOffset, 0),
                    startDistance: finiteOr(volume.startDistance, 0, 0),
                    radius,
                    phaseG: THREE.MathUtils.clamp(finiteOr(volume.phaseG, 0.2), 0, 0.99),
                    sortPriority: THREE.MathUtils.clamp(
                        Math.round(finiteOr(volume.sortPriority, 0)),
                        -127,
                        127
                    ),
                    albedo: new THREE.Vector3(albedoColor.r, albedoColor.g, albedoColor.b),
                    emissive: new THREE.Vector3(emissiveColor.r, emissiveColor.g, emissiveColor.b)
                });
            }
        }
        this.m_localFogVolumeInstances = instances;
        if (this.m_atmosphereContext != null) {
            this.m_atmosphereContext.localFogVolumeInstances = instances;
        }
    }

    /**
     * Rebuild the CPU-side declarative fog volumes from the theme
     * (`atmosphere.fogVolumes`). UE's MD_Volume primitive contributes a bounding
     * sphere plus a material evaluated at each froxel; here the shape is declared
     * on the theme and projected into ENU meters around its origin. All ECEF
     * subtraction happens here in JS double precision (an absolute ECEF f32 has
     * ~0.5 m ulp). Overflow of the fixed uniform arrays is reported once and
     * the extra entries are dropped — UE itself has no volume-count limit.
     */
    private updateFogVolumes(volumes?: FogVolumeConfig[]): void {
        if (volumes === undefined) return;
        this.m_fogVolumesSource = JSON.parse(JSON.stringify(volumes)) as FogVolumeConfig[];
        const instances: FogVolumeInstance[] = [];
        const projection = this.mapView?.projection;
        let dropped = Math.max(0, volumes.length - FOG_VOLUME_MAX);
        if (projection != null && projection.type === ProjectionType.Spherical) {
            const albedoFallback = new THREE.Color(0xffffff);
            const emissiveFallback = new THREE.Color(0x000000);
            for (let vi = 0; vi < Math.min(volumes.length, FOG_VOLUME_MAX); ++vi) {
                const volume = volumes[vi];
                const shape = volume?.shape;
                if (shape == null) continue;

                let longitude = 0;
                let latitude = 0;
                let altitude = 0;
                let minAltitude = 0;
                let maxAltitude = 0;
                let shapeCode = FOG_VOLUME_SHAPE_SPHERE;
                let boundsRadius = 0;
                const halfSize = new THREE.Vector3();
                const vertices: THREE.Vector2[] = [];

                if (shape.type === "polygon") {
                    const ring = shape.coordinates;
                    if (ring.length < 3) continue;
                    // Last slot repeats vertex 0 (the closing edge in the kernel).
                    const maxVertices = FOG_VOLUME_MAX_VERTICES - 1;
                    dropped += Math.max(0, ring.length - maxVertices);
                    const count = Math.min(ring.length, maxVertices);
                    for (let i = 0; i < count; ++i) {
                        longitude += ring[i].longitude;
                        latitude += ring[i].latitude;
                    }
                    longitude /= count;
                    latitude /= count;
                    minAltitude = finiteOr(shape.minAltitude, 0);
                    maxAltitude = Math.max(minAltitude, finiteOr(shape.maxAltitude, minAltitude));
                    // Put the origin at the vertical centre of the prism: the
                    // local altitude range is then symmetric and the default
                    // bounding sphere is max(horizontal reach, altitude half-width).
                    altitude = (minAltitude + maxAltitude) / 2;
                } else {
                    if (shape.center == null) continue;
                    longitude = shape.center.longitude;
                    latitude = shape.center.latitude;
                    altitude = Number.isFinite(shape.center.altitude)
                        ? (shape.center.altitude as number)
                        : 0;
                    if (shape.type === "sphere") {
                        // UE PRIMITIVE_SPHERE_MODE: bounds sphere == the shape.
                        boundsRadius = Math.max(finiteOr(shape.radius, 100), 1e-3);
                    } else {
                        shapeCode = FOG_VOLUME_SHAPE_BOX;
                        halfSize.set(
                            Math.max(finiteOr(shape.size?.x, 1), 1e-3) / 2,
                            Math.max(finiteOr(shape.size?.y, 1), 1e-3) / 2,
                            Math.max(finiteOr(shape.size?.z, 1), 1e-3) / 2
                        );
                        // UE OBJECT_BOX_MODE: the sphere bound must contain the
                        // whole OBB (its half-diagonal).
                        boundsRadius = halfSize.length();
                    }
                }
                if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) continue;

                const center = projection.projectPoint(
                    { longitude, latitude, altitude },
                    new THREE.Vector3()
                ) as THREE.Vector3;
                // Same ENU construction the LFV path uses (surface normal, not
                // ECEF Z), so a volume on a slope keeps a level local frame.
                const normal = projection.surfaceNormal(center);
                const up = new THREE.Vector3(normal.x, normal.y, normal.z);
                if (up.lengthSq() < 1e-12) up.copy(center);
                up.normalize();
                const east = new THREE.Vector3(0, 0, 1).cross(up);
                if (east.lengthSq() < 1e-12) east.set(1, 0, 0).addScaledVector(up, -up.x);
                east.normalize();
                const north = new THREE.Vector3().crossVectors(up, east).normalize();
                // makeBasis stores east/north/up as COLUMNS; transposing makes
                // them the rows, i.e. an ECEF-direction -> ENU rotation.
                const toEnu = new THREE.Matrix4().makeBasis(east, north, up).transpose();
                const toLocal = toEnu.clone();

                if (shape.type === "box") {
                    const headingRad = THREE.MathUtils.degToRad(finiteOr(shape.heading, 0));
                    if (headingRad !== 0) {
                        // Rotate the box axes by heading about Up; the inverse
                        // rotation takes a world direction into box-local space.
                        toLocal.premultiply(new THREE.Matrix4().makeRotationZ(-headingRad));
                    }
                } else if (shape.type === "polygon") {
                    shapeCode = FOG_VOLUME_SHAPE_POLYGON;
                    for (const geo of shape.coordinates.slice(0, FOG_VOLUME_MAX_VERTICES - 1)) {
                        const ecef = projection.projectPoint(
                            {
                                longitude: geo.longitude,
                                latitude: geo.latitude,
                                altitude
                            },
                            new THREE.Vector3()
                        ) as THREE.Vector3;
                        const local = ecef.sub(center).applyMatrix4(toEnu);
                        vertices.push(new THREE.Vector2(local.x, local.y));
                    }
                    if (vertices.length > 0) vertices.push(vertices[0].clone());
                    let maxHorizontalSq = 0;
                    for (const vertex of vertices) {
                        maxHorizontalSq = Math.max(maxHorizontalSq, vertex.lengthSq());
                    }
                    const altitudeHalfWidth = (maxAltitude - minAltitude) / 2;
                    boundsRadius = finiteOr(
                        shape.boundsRadius,
                        Math.sqrt(maxHorizontalSq + altitudeHalfWidth * altitudeHalfWidth),
                        1e-3
                    );
                    minAltitude -= altitude;
                    maxAltitude -= altitude;
                }

                const albedoColor =
                    typeof volume.albedo === "string"
                        ? parseThemeColor(volume.albedo, albedoFallback)
                        : albedoFallback;
                const emissiveColor =
                    typeof volume.emissive === "string"
                        ? parseThemeColor(volume.emissive, emissiveFallback)
                        : emissiveFallback;
                instances.push({
                    centerECEF: center,
                    toLocal,
                    shapeCode,
                    boundsRadius,
                    minAltitude,
                    maxAltitude,
                    halfSize,
                    extinction: Math.max(0, finiteOr(volume.extinction, 0)),
                    invert: volume.invert === true,
                    vertices,
                    sortPriority: THREE.MathUtils.clamp(
                        Math.round(finiteOr(volume.sortPriority, 0)),
                        -127,
                        127
                    ),
                    albedo: new THREE.Vector3(albedoColor.r, albedoColor.g, albedoColor.b),
                    emissive: new THREE.Vector3(emissiveColor.r, emissiveColor.g, emissiveColor.b)
                });
            }
        }
        if (dropped > 0) {
            if (!this.m_fogVolumesWarned) {
                console.error(
                    `AtmosphereSystem: dropped ${dropped} fog volume(s)/polygon vertex(ies) ` +
                        `beyond the platform capacity (${FOG_VOLUME_MAX} volumes, ` +
                        `${FOG_VOLUME_MAX_VERTICES} vertices each).`
                );
                this.m_fogVolumesWarned = true;
            }
        } else {
            this.m_fogVolumesWarned = false;
        }
        this.m_fogVolumeInstances = instances;
        if (this.m_atmosphereContext != null) {
            this.m_atmosphereContext.fogVolumeInstances = instances;
        }
    }
}
