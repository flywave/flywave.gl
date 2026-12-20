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
    type LocalFogVolumeInstance,
    createPcssShadowUniforms,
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
    type HeightFogConfig,
    type LocalFogVolumeConfig,
    type SecondHeightFogConfig,
    type ToneMappingMode
} from "@flywave/flywave-datasource-protocol";
import { ProjectionType } from "@flywave/flywave-geoutils";
import { texture } from "three/tsl";
import type { Renderer } from "three/webgpu";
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
            this.mapView.mapRenderingManager.viewRenderManager = vrm;
            this.mapView.mapRenderingManager.syncPostEffectsToVRM();
            // VRM now exists — push any cloud config that updateOptions()
            // received earlier (it had no VRM to apply to at that time).
            this.applyCloudConfig();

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
        this.updateLocalFogVolumes(options?.localFogVolumes);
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
        const desiredLocalFogVolumes = effective && this.m_localFogVolumeInstances.length > 0;

        const vrmChanged =
            vrm == null ||
            vrm.config.lensFlare.enabled !== desiredLensFlare ||
            vrm.config.aerialPerspective.enabled !== desiredAerial ||
            (vrm.config.clouds != null && vrm.config.clouds.enabled !== desiredClouds) ||
            (vrm.config.heightFog != null && vrm.config.heightFog.enabled !== desiredHeightFog) ||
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
}
