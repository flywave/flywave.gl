/* Copyright (C) 2025 flywave.gl contributors */

import {
    type IAutoExposureEffect,
    type IBloomEffect,
    type IBrightnessContrastEffect,
    type IColorGradingLUTEffect,
    type IDecalEffect,
    type IFogLightEffect,
    type IHueSaturationEffect,
    type ILocalExposureEffect,
    type IOutlineEffect,
    type IScreenSpaceShadowEffect,
    type ISepiaEffect,
    type ISharpenEffect,
    type ISSAOEffect,
    type ISSREffect,
    type ITranslucentLayerConfig,
    type IVignetteEffect
} from "@flywave/flywave-datasource-protocol";
import { diffuseColor, mrt, normalView, uniform, vec3, vec4 } from "three/tsl";
import type * as THREE from "three/webgpu";
import { type Renderer, SRGBColorSpace, TextureLoader } from "three/webgpu";

import { type IPassManager } from "./IPassManager";
import {
    type AntialiasingMode,
    type IDecalDef,
    type IDecalWorldFrame,
    type IFogLightDef,
    type IFSRConfig,
    type IScreenSpaceShadowConfig,
    type ISharpenConfig,
    type IViewRenderManager,
    decalCapacityFor
} from "./vrm";
import { DYNAMIC_RESOLUTION_DEFAULTS } from "./vrm/effects/fsr/DynamicResolution";
import { packOctahedralNormal } from "./vrm/effects/ssr";
import { OUTLINE_LAYER_BIT, TranslucentLayerEffect } from "./vrm/TranslucentLayerEffect";
import {
    type IVirtualShadowMapViewOptions,
    type IVirtualShadowMapViewRenderer,
    VirtualShadowMapView
} from "./vsm/VirtualShadowMapView";
import { VsmDepthPrepass } from "./vsm/VsmDepthPrepass";
import type { IVsmDepthSource } from "./vsm/VsmDepthSource";

/**
 * Per-surface reflection parameters stored on `mat.userData.__ssrParams` and
 * compiled into the material's `ssrData` MRT entry. `reflectivity` doubles as
 * the fresnel F0: 0.02 ≈ water, 0.04–0.08 ≈ polished stone, ~0.9 ≈ mirror.
 */
export interface IReflectiveParams {
    /** Reflection strength / fresnel F0 (0–1). Below 0.01 = not reflective. */
    reflectivity: number;
    /** Surface roughness (0–1); drives reflection falloff, see ssr.maxRoughness. */
    roughness: number;
}

export interface IReflectiveObjectHandle {
    /** Live-tune parameters (uniforms — no pipeline or shader rebuild). */
    update(params: Partial<IReflectiveParams>): void;
    /** Remove the reflection mask; the material itself is left untouched. */
    delete(): void;
}

export enum MSAASampling {
    Level_0 = 0,
    Level_1 = 1,
    Level_2 = 2,
    Level_4 = 4,
    Level_8 = 8
}

export interface IMapAntialiasSettings {
    msaaEnabled: boolean;
    dynamicMsaaSamplingLevel?: MSAASampling;
    staticMsaaSamplingLevel?: MSAASampling;
}

/**
 * Material carrying the bloom/translucent multi-render-target (MRT) node and the
 * per-object userData the bloom/translucent passes key off. `mrtNode` is left
 * as `Node | null` (the return type of three's `mrt()`) instead of `unknown`.
 */
type BloomMrtMaterial = THREE.Material & {
    mrtNode: THREE.Node | null;
    userData?: Record<string, unknown>;
};

/**
 * The VSM pre-pass field lives on the concrete `ViewRenderManager`. It is not part of
 * `IViewRenderManager` on purpose: the field is an internal opt-in hook, not part of
 * the public VRM contract (and the VRM type file is owned by another change set).
 */
type VsmDepthPrepassHost = IViewRenderManager & { vsmDepthPrepass?: VsmDepthPrepass };

/** Defaults for {@link addReflectiveObject} — "polished floor" territory. */
const DEFAULT_REFLECTIVE_PARAMS: IReflectiveParams = {
    reflectivity: 0.8,
    roughness: 0.08
};

export interface ICustomEffect {
    id: string;
    enabled: boolean;
    order?: number;
}

export interface IMapRenderingManager extends IPassManager {
    bloom: IBloomEffect;
    outline: IOutlineEffect;
    vignette: IVignetteEffect;
    sepia: ISepiaEffect;
    hueSaturation: IHueSaturationEffect;
    brightnessContrast: IBrightnessContrastEffect;
    colorGradingLUT: IColorGradingLUTEffect;
    fogLight: IFogLightEffect;
    taaEnabled: boolean;
    antialiasing: AntialiasingMode;
    dynamicMsaaSamplingLevel: MSAASampling;
    msaaEnabled: boolean;
    staticMsaaSamplingLevel: MSAASampling;

    viewRenderManager?: IViewRenderManager;
    gpuPicking: boolean;

    render(
        renderer: Renderer,
        scene: THREE.Scene,
        camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
        isStaticFrame: boolean,
        time?: number
    ): void;

    updateOutline(options: { thickness: number; color: string }): void;

    lowResPixelRatio?: number;

    addBloomObject(object: THREE.Object3D): void;
    removeBloomObject(object: THREE.Object3D): void;
    addIgnoreBloomObject(object: THREE.Object3D): void;
    removeIgnoreBloomObject(object: THREE.Object3D): void;

    ssr: ISSREffect;
    /** FSR3-shaped temporal upscale config (see the class field below). */
    fsr: IFSRConfig;
    /** Local exposure (UE Lens → Local Exposure, bilateral-grid method). */
    localExposure: ILocalExposureEffect;
    /** Screen-space ambient occlusion config (see the property docs below). */
    ssao: ISSAOEffect;
    /** Post-AA unsharp-mask sharpening config (see the property docs below). */
    sharpen: ISharpenConfig;
    /** Screen-space directional (sun) shadow config. */
    screenSpaceShadow: IScreenSpaceShadowConfig;
    autoExposure: IAutoExposureEffect;
    /**
     * Tag an object subtree as reflective (screen-space reflections). The
     * engine patches each material's `ssrData` MRT output — the material's
     * own shading is untouched and no per-object pipeline is created; the
     * pixels these surfaces cover pay for the SSR march, nothing else does.
     * Requires `ssr.enabled` (theme `postEffects.ssr`). Call `MapView.update`
     * afterwards (on-demand render loop).
     */
    addReflectiveObject(
        object: THREE.Object3D,
        params?: Partial<IReflectiveParams>
    ): IReflectiveObjectHandle;
    removeReflectiveObject(object: THREE.Object3D): void;

    /**
     * Register a fog light (volumetric lamp halo). Plain data def plus the
     * def's geo position already projected to the world frame by the caller
     * (MapView). Adding, removing or moving lights never rebuilds the node
     * graph.
     */
    addFogLight(def: IFogLightDef, worldPosition: THREE.Vector3): void;
    removeFogLight(def: IFogLightDef): void;
    /** Per-frame uniform refresh (world → camera-relative view space). */
    updateFogLights(
        cameraWorldPosition: THREE.Vector3,
        cameraWorldMatrixInverse: THREE.Matrix4
    ): void;

    decals: IDecalEffect;
    /**
     * Register a projected decal (UE-style). Plain data def plus the def's
     * geo placement already projected to the world frame incl. box axes
     * (IDecalWorldFrame) by the caller (MapView). The def's texture loads
     * asynchronously and swaps into the persistent uniform slot without a
     * rebuild. Adding, removing or moving decals never rebuilds the node
     * graph (a capacity-band crossing does, see effects/decal).
     */
    addDecal(def: IDecalDef, world: IDecalWorldFrame): void;
    removeDecal(def: IDecalDef): void;
    /** Per-frame uniform refresh (world → camera-relative view space). */
    updateDecals(cameraWorldPosition: THREE.Vector3, cameraWorldMatrixInverse: THREE.Matrix4): void;
    /**
     * Per-frame camera displacement for the velocity MRT (the relative-to-eye
     * render camera's matrices carry no translation). Same call site as
     * `updateFogLights`.
     */
    updateCameraTranslation(cameraWorldPosition: THREE.Vector3): void;
    /**
     * Counts a rendered frame for the dynamic resolution heuristic's GPU cost
     * probe (UE r.DynamicRes.*). Called after every rendered frame.
     */
    countRenderedFrame(): void;
    /**
     * Forgets the dynamic resolution history and resumes at full resolution
     * (UE's `ResetInternal`), for a hitch that is not the frame's own cost.
     */
    resetDynamicResolution(): void;

    addOutlineObject(object: THREE.Object3D): void;
    removeOutlineObject(object: THREE.Object3D): void;

    addTranslucentObject(object: THREE.Object3D, layer: string): void;
    removeTranslucentObject(object: THREE.Object3D): void;
    addTranslucentLayer(layer: string, layerConfig: ITranslucentLayerConfig): void;
    updateTranslucentLayer(
        layer: string,
        config: {
            mixFactor?: number;
            blendMode?: "mix" | "add" | "multiply" | "screen";
        }
    ): void;
    removeTranslucentLayer(layer: string): void;
    clearTranslucentObjects(layer?: string): void;

    addCustomEffect(customEffect: ICustomEffect): void;
    removeCustomEffect(effectId: string): boolean;
    getCustomEffect(effectId: string): ICustomEffect | undefined;
    setCustomEffectEnabled(effectId: string, enabled: boolean): boolean;
    updateCustomEffect(effectId: string, updater: (effect: ICustomEffect) => void): boolean;
    getAllCustomEffects(): ICustomEffect[];

    setDepthPickingStencilRef(stencilRef: number): void;
    setDepthReadingFilter(classificationType: number): void;
    readDepth(ndc: THREE.Vector2 | THREE.Vector3): number | null;

    syncPostEffectsToVRM(): void;

    /**
     * Opt-in VSM main-view depth pre-pass (T2a). Default off: no extra pass, no node
     * graph change, zero additional work. Effective from the next rendered frame
     * (callers must schedule one, e.g. `MapView.update()`).
     */
    setVirtualShadowMapDepthPrepass(enabled: boolean): void;
    /**
     * Depth hand-off for the VSM page-marking step. Undefined until VSM is enabled and
     * a frame has been submitted; the object is stable across frames (tier switches
     * mutate it in place).
     */
    getVirtualShadowMapDepthSource(): IVsmDepthSource | undefined;

    /**
     * Opt-in Virtual Shadow Maps (T2b-2). Enabling implies the T2a depth pre-pass; the VSM
     * system object is created on the next rendered frame and runs once per frame right after
     * the pre-pass published this frame's depth. Disabling releases every VSM GPU resource.
     * Default off: no allocation, no renderer call.
     */
    setVirtualShadowMaps(enabled: boolean): void;
    /** The live VSM system of the current VRM; undefined while disabled / before a frame. */
    getVirtualShadowMapSystem(): VirtualShadowMapView | undefined;
    /**
     * VSM overrides (pool size, clipmap range, cvars). Set before `setVirtualShadowMaps(true)`.
     * Mirrors the concrete manager's property so MapView consumers can size the pool.
     */
    virtualShadowMapOptions?: Omit<
        import("./vsm/VirtualShadowMapView").IVirtualShadowMapViewOptions,
        "renderer"
    >;

    setTranslucentRenderer(
        renderer: import("three/webgpu").Renderer,
        scene: THREE.Scene,
        camera: THREE.Camera
    ): void;
}

export class MapRenderingManager implements IMapRenderingManager {
    bloom = {
        enabled: false,
        strength: 2.5,
        radius: 0.67,
        luminancePassThreshold: 0.0
    };

    /**
     * Selective outline config. `enabled` is selection-driven: any
     * `addOutlineObject` call arms the mask pass, and it then STAYS in the
     * node graph (default `keepPassAlive: true`) so toggling selections never
     * recompiles the post-processing pipeline — the empty mask reads as "no
     * silhouette" and the effect is a visual no-op. Set `keepPassAlive:
     * false` to tear the pass down when the last outlined object is removed
     * (idle scenes pay nothing, but every 0↔1 selection change rebuilds the
     * whole chain). `xray: true` (default) outlines the FULL silhouette
     * including geometry hidden behind occluders; `hiddenColor` optionally
     * recolors those occluded ring sections.
     */
    outline: IOutlineEffect = {
        enabled: false,
        thickness: 2,
        color: "#ffffff",
        xray: true,
        hiddenColor: undefined,
        keepPassAlive: true
    };

    vignette = {
        enabled: false,
        offset: 1.0,
        darkness: 1.0
    };

    sepia = {
        enabled: false,
        amount: 0.5
    };

    hueSaturation = {
        enabled: false,
        hue: 0.0,
        saturation: 0.0
    };

    brightnessContrast = {
        enabled: false,
        brightness: 0.0,
        contrast: 0.0
    };

    /**
     * 3D LUT color grading. `url` must be an absolute/resolved URL by the
     * time it reaches the VRM (MapView.setPostEffects resolves relative
     * paths through the uriResolver). Empty URL = neutral (no-op) LUT.
     */
    colorGradingLUT: IColorGradingLUTEffect = {
        enabled: false,
        url: "",
        opacity: 1
    };

    /**
     * Volumetric light halos. Lights live in the VRM's `fogLights` registry
     * (addFogLight/removeFogLight below); this slot only carries the global
     * config. Toggling `enabled` rebuilds the graph once.
     */
    fogLight: IFogLightEffect = {
        enabled: false,
        intensity: 1,
        density: 0.002
    };

    /**
     * UE-style projected decals (color/emissive stickers). Decal instances
     * live in the VRM's `decals` registry (addDecal/removeDecal below); this
     * slot only carries the global switch. Toggling `enabled` rebuilds the
     * graph once.
     */
    decals: IDecalEffect = {
        enabled: false
    };

    /**
     * Screen-space reflections global config. Which pixels reflect is decided
     * per object via {@link addReflectiveObject}; this slot only carries the
     * pass config. Toggling `enabled` rebuilds the graph once.
     */
    ssr: ISSREffect = {
        enabled: false,
        resolutionScale: 0.5,
        maxRayDistance: 5000,
        binarySearchIterations: 4,
        thickness: 2,
        edgeFade: 0.9,
        maxRoughness: 0.6,
        intensity: 1,
        debug: 0
    };

    taaEnabled: boolean = false;
    /**
     * Active anti-aliasing strategy. Drives `vrm.config.antialiasing`.
     * `taaEnabled` is kept as a deprecated alias (maps to "taa").
     *
     * Default "fsr"：原生 MSAA 已默认关闭（alpha 裁剪植被成本 ×8，且多采样
     * 深度不可被 compute 采样、HZB 遮挡剔除失效），未显式指定 AA 的应用走
     * 后处理抗锯齿而不是完全无抗锯齿。默认是 FSR 时域上采样：场景 pass 以
     * 低于显示的分辨率渲染再重建，是唯一随显示器变大反而更省的抗锯齿，
     * 且 UE 的动态分辨率启发式在其上守住帧时间预算。"smaa"（非时域）与
     * "taa"（普通时域）保留为可选项。
     */
    antialiasing: AntialiasingMode = "fsr";

    /**
     * Screen-space ambient occlusion (three's SSAONode: Vogel-disk sampling +
     * depth-aware blur). Theme-facing: `postEffects.ssao` lands here through
     * `MapView.setPostEffects`, then `syncConfigToViewRenderManager` copies
     * it into the VRM; only `enabled` is graph-structural, every other field
     * is a uniform/JS prop (no rebuild). Enabling also forces single-sampled
     * scene passes (depth consumer). Call `MapView.update` afterwards
     * (on-demand render loop).
     */
    ssao: ISSAOEffect = {
        enabled: false,
        applyMode: "material",
        radius: 8,
        intensity: 1,
        bias: 0.025,
        samples: 16,
        blurSharpness: 2,
        resolutionScale: 0.5,
        fadeStart: 2000,
        fadeEnd: 6000
    };

    /**
     * Post-AA unsharp-mask sharpening. Restores the crispness AA softens on
     * imagery, text and building edges; runs at screen resolution after
     * taa/smaa. Copied into `vrm.config.sharpen` by
     * `syncConfigToViewRenderManager`; only `enabled` is graph-structural.
     */
    sharpen: ISharpenConfig = {
        enabled: false,
        amount: 0.3
    };

    /**
     * Screen-space contact shadow (UE `CastScreenSpaceShadowRay` port) — the
     * resolution floor under the cascaded shadow map (bias gaps, small or
     * off-map casters). Requires the atmosphere sun; enabling without it is a
     * no-op. Only `enabled` is graph-structural.
     */
    screenSpaceShadow: IScreenSpaceShadowConfig = {
        enabled: false,
        length: 0.1,
        lengthInWorldSpace: false,
        castingIntensity: 1,
        debug: 0
    };

    /** Auto exposure (eye adaptation) state; synced to the VRM (all live). */
    autoExposure: IAutoExposureEffect = {
        enabled: false,
        key: 1,
        lowPercent: 10,
        highPercent: 90,
        minBrightness: 0.03,
        maxBrightness: 8,
        speedUp: 3,
        speedDown: 1,
        histogramLogMin: -8,
        histogramLogMax: 4
    };

    /**
     * Local exposure (UE Lens → Local Exposure, bilateral-grid method).
     * Copied into `vrm.config.localExposure` by
     * `syncConfigToViewRenderManager`; only `enabled` is graph-structural,
     * the rest are uniforms.
     */
    localExposure: ILocalExposureEffect = {
        enabled: false,
        highlightContrastScale: 1,
        shadowContrastScale: 1,
        detailStrength: 1,
        blurredLuminanceBlend: 0.6,
        blurredLuminanceKernelSizePercent: 50,
        middleGreyBias: 0,
        highlightThreshold: 0,
        shadowThreshold: 0,
        highlightThresholdStrength: 1,
        shadowThresholdStrength: 1
    };

    /**
     * FSR3-shaped temporal upscale configuration (the default
     * antialiasing, `"fsr"`; vendored pmndrs/upscaler core). `ratio` is the
     * fixed upscale ratio used while dynamic resolution is off — it sets the
     * scene-pass resolution scale, which is structural (in the rebuild
     * fingerprint). `sharpness` is a live RCAS setting. `dynamicResolution`
     * is UE's r.DynamicRes.* heuristic: when enabled it varies the render
     * scale itself between the min and max resolution fraction, so the fixed
     * `ratio` is not part of the graph and no rebuild is involved either way.
     */
    fsr: IFSRConfig = {
        ratio: 1.5,
        sharpness: 0.8,
        dynamicResolution: {
            enabled: true,
            ...DYNAMIC_RESOLUTION_DEFAULTS
        }
    };

    private m_msaaEnabled: boolean = true;
    private m_width: number = 1;
    private m_height: number = 1;
    private m_dynamicMsaaSamplingLevel: MSAASampling;
    private m_staticMsaaSamplingLevel: MSAASampling;
    private m_lowResPixelRatio?: number;
    private readonly m_customEffects = new Map<string, ICustomEffect>();
    private m_pendingBloomObjects: THREE.Object3D[] = [];
    private m_pendingOutlineObjects: THREE.Object3D[] = [];
    /**
     * Persistent registry of tagged reflective subtrees. Re-applied on every
     * `syncPostEffectsToVRM`: objects tagged BEFORE the theme loaded (while
     * `ssr.enabled` was still false) get their ssrData material entries
     * written once the effect turns on, and disabling strips them cleanly
     * (no stray ssrData entry left in an MRT-less pass).
     */
    private m_reflectiveObjects: THREE.Object3D[] = [];
    private m_pendingFogLights: Array<{ def: IFogLightDef; world: THREE.Vector3 }> = [];
    private m_pendingDecals: Array<{ def: IDecalDef; world: IDecalWorldFrame }> = [];
    /** Decal textures that resolved before the VRM existed, by def. */
    private readonly m_decalTextures = new Map<IDecalDef, THREE.Texture>();
    private readonly m_decalLoader: TextureLoader = new TextureLoader();
    private m_gpuPicking: boolean = false;

    private _viewRenderManager?: IViewRenderManager;
    /** VSM depth pre-pass opt-in (T2a); false keeps the render path untouched. */
    private m_vsmDepthPrepassEnabled = false;
    private m_vsmDepthPrepass?: VsmDepthPrepass;
    /** Last seen canvas drawing-buffer size, for the static-frame resize invalidation. */
    private m_vsmStaticCanvasWidth = 0;
    private m_vsmStaticCanvasHeight = 0;
    /** VSM system opt-in (T2b-2); implies the depth pre-pass. */
    private m_virtualShadowMapsEnabled = false;
    private m_virtualShadowMapView?: VirtualShadowMapView;
    /**
     * The absolute geo camera world position `MapView` forwards every frame
     * (`updateCameraTranslation`); the VSM frame-complete listener hands it to the view as
     * the UE primary-view origin. Undefined until the first frame.
     */
    private m_lastCameraWorldPosition?: THREE.Vector3;
    /**
     * VSM configuration used when the system object is created (scalability preset, CVar
     * overrides, pool size). Set before `setVirtualShadowMaps(true)`.
     */
    virtualShadowMapOptions?: Omit<IVirtualShadowMapViewOptions, "renderer">;
    get viewRenderManager(): IViewRenderManager | undefined {
        return this._viewRenderManager;
    }

    set viewRenderManager(vrm: IViewRenderManager | undefined) {
        const changed = vrm !== this._viewRenderManager;
        this._viewRenderManager = vrm;
        if (vrm) vrm.gpuPicking = this.m_gpuPicking;
        if (changed) {
            // The pre-pass is bound to the renderer used by the VRM; a VRM
            // replacement creates a fresh one on the next rendered frame. The
            // VSM system owns GPU buffers, so it is released with it.
            this.m_vsmDepthPrepass?.dispose();
            this.m_vsmDepthPrepass = undefined;
            this.detachVirtualShadowMapView();
        }
    }

    set gpuPicking(value: boolean) {
        this.m_gpuPicking = value;
        if (this._viewRenderManager) {
            this._viewRenderManager.gpuPicking = value;
            this._viewRenderManager.needsUpdate = true;
        }
    }

    get gpuPicking(): boolean {
        return this.m_gpuPicking;
    }

    constructor(
        width: number,
        height: number,
        lowResPixelRatio: number | undefined,
        antialiasSettings: IMapAntialiasSettings | undefined = { msaaEnabled: false }
    ) {
        this.m_dynamicMsaaSamplingLevel =
            antialiasSettings?.dynamicMsaaSamplingLevel ?? MSAASampling.Level_1;
        this.m_staticMsaaSamplingLevel =
            antialiasSettings?.staticMsaaSamplingLevel ?? MSAASampling.Level_4;
        this.msaaEnabled = antialiasSettings?.msaaEnabled ?? false;
        this.lowResPixelRatio = lowResPixelRatio;
        this.setSize(width, height);
    }

    private syncConfigToViewRenderManager(): void {
        const vrm = this.viewRenderManager;
        if (vrm == null) return;

        // Graph-structural fingerprint: the fields baked into the node graph
        // at build time. A re-sync with identical values must stay
        // rebuild-free — a whole-chain dispose+recompile is a visible stall —
        // so `needsUpdate` is only set when this fingerprint actually
        // changes. Uniform-fed fields (bloom strength/radius/threshold,
        // vignette offset/darkness, brightness/contrast/hue-saturation/sepia
        // amounts, LUT opacity, SSR params, SSAO params, fogLight
        // intensity/density) and the async-swapped LUT url are excluded on
        // purpose;
        // `vrm.applyUniformParams()` writes them into the live graph instead.
        const signature = () => {
            const c = vrm.config;
            return JSON.stringify([
                c.antialiasing,
                c.taa.enabled,
                c.bloom.enabled,
                c.outline,
                c.vignette.enabled,
                c.brightnessContrast.enabled,
                c.hueSaturation.enabled,
                c.sepia.enabled,
                c.colorGradingLUT.enabled,
                // opacity 0 means "LUT pass not in the graph" (the builder
                // skips it), so crossing 0/1 is structural; the value itself
                // is a uniform (written by applyUniformParams).
                c.colorGradingLUT.opacity > 0,
                c.fogLight.enabled,
                c.decals.enabled,
                c.ssr.enabled,
                c.ssao.enabled,
                c.ssao.applyMode,
                c.sharpen.enabled,
                c.screenSpaceShadow.enabled,
                c.localExposure.enabled,
                // Volumetric fog: the froxel grid dimensions and the node's
                // very presence are baked into the graph. Every other field
                // (distance/phase/colors/extinction…) is a uniform written by
                // applyUniformParams, so it must stay OUT of this fingerprint.
                c.volumetricFog?.enabled === true,
                c.volumetricFog?.enabled === true ? c.volumetricFog.gridPixelSize : -1,
                c.volumetricFog?.enabled === true ? c.volumetricFog.gridSizeZ : -1,
                c.volumetricFog?.enabled === true ? c.volumetricFog.filteringQuality : -1,
                // UE r.LocalFogVolume.RenderIntoVolumetricFog: gates the froxel
                // injection loop and the analytic exclusion at build time.
                c.volumetricFog?.enabled === true
                    ? c.volumetricFog.localFogVolumes !== false
                    : false,
                // Declarative fog volumes: gates the froxel shape loop at build
                // time; instance data is fed per frame and stays out of the key.
                c.volumetricFog?.enabled === true ? c.volumetricFog.fogVolumes !== false : false,
                // M2a structural switches (history/jitter/conservative depth
                // kernels are selected at build time); historyWeight is a value.
                c.volumetricFog?.enabled === true
                    ? c.volumetricFog.temporalReprojection !== false
                    : false,
                c.volumetricFog?.enabled === true ? c.volumetricFog.jitter !== false : false,
                c.volumetricFog?.enabled === true
                    ? c.volumetricFog.conservativeDepth !== false
                    : false,
                // fsr: the scene-pass resolution scale is structural, but
                // with dynamic resolution on the heuristic moves it between
                // frames without a rebuild — so only a FIXED ratio counts.
                // sharpness and the heuristic's settings are live.
                c.antialiasing === "fsr" && c.fsr.dynamicResolution.enabled !== true
                    ? c.fsr.ratio
                    : -1,
                c.antialiasing === "fsr" ? c.fsr.dynamicResolution.enabled === true : false
            ]);
        };
        const before = signature();

        // Reconcile the selection-driven `enabled` flag with what the VRM
        // gate will actually build (enabled && (selection || keepPassAlive)).
        // This keeps the flag truthful after e.g. un-arming keepPassAlive
        // while idle (pass drops, flag must drop too), while pending
        // pre-VRM selections count as "about to exist" so the flag survives
        // the VRM-creation sync. Runs BEFORE the copy below so the VRM
        // config gets the reconciled value.
        this.outline.enabled =
            this.outline.enabled &&
            (vrm.outlineObjects.size > 0 ||
                this.m_pendingOutlineObjects.length > 0 ||
                this.outline.keepPassAlive === true);

        vrm.config.bloom.enabled = this.bloom.enabled;
        vrm.config.bloom.intensity = this.bloom.strength;
        vrm.config.bloom.radius = this.bloom.radius;
        vrm.config.bloom.threshold = this.bloom.luminancePassThreshold;

        vrm.config.outline.enabled = this.outline.enabled;
        vrm.config.outline.thickness = this.outline.thickness;
        vrm.config.outline.color = this.outline.color;
        vrm.config.outline.xray = this.outline.xray !== false;
        vrm.config.outline.hiddenColor = this.outline.hiddenColor;
        vrm.config.outline.keepPassAlive = this.outline.keepPassAlive === true;

        vrm.config.vignette.enabled = this.vignette.enabled;
        vrm.config.vignette.offset = this.vignette.offset;
        vrm.config.vignette.darkness = this.vignette.darkness;

        vrm.config.brightnessContrast.enabled = this.brightnessContrast.enabled;
        vrm.config.brightnessContrast.brightness = this.brightnessContrast.brightness;
        vrm.config.brightnessContrast.contrast = this.brightnessContrast.contrast;

        vrm.config.hueSaturation.enabled = this.hueSaturation.enabled;
        vrm.config.hueSaturation.hue = this.hueSaturation.hue;
        vrm.config.hueSaturation.saturation = this.hueSaturation.saturation;

        vrm.config.sepia.enabled = this.sepia.enabled;
        vrm.config.sepia.amount = this.sepia.amount;

        vrm.config.colorGradingLUT.enabled = this.colorGradingLUT.enabled;
        vrm.config.colorGradingLUT.url = this.colorGradingLUT.url;
        vrm.config.colorGradingLUT.opacity = this.colorGradingLUT.opacity ?? 1;
        // The URL is deliberately outside the rebuild signature: swapping the
        // preset must not recompile the graph, so the async texture swap is
        // kicked off right here instead of only inside buildNodeGraph.
        const lutUrl = this.colorGradingLUT.url ?? "";
        if (this.colorGradingLUT.enabled || lutUrl !== "") {
            vrm.setLutUrl(lutUrl);
        }

        vrm.config.fogLight.enabled = this.fogLight.enabled;
        // intensity/density are uniforms the fog node reads per frame.
        vrm.config.fogLight.intensity = this.fogLight.intensity ?? 1;
        vrm.config.fogLight.density = this.fogLight.density ?? 0.002;

        vrm.config.decals.enabled = this.decals.enabled;

        Object.assign(vrm.config.ssr, this.ssr);

        Object.assign(vrm.config.ssao, this.ssao);

        Object.assign(vrm.config.sharpen, this.sharpen);

        Object.assign(vrm.config.screenSpaceShadow, this.screenSpaceShadow);

        // Auto exposure is uniform-only: the luminance tap RTT always runs in
        // the graph (~16 texels); `enabled` gates the readback + adaptation.
        Object.assign(vrm.config.autoExposure, this.autoExposure);

        Object.assign(vrm.config.localExposure, this.localExposure);

        Object.assign(vrm.config.fsr, this.fsr);

        vrm.config.taa.enabled = this.taaEnabled;
        // Resolve the active AA mode: the explicit `antialiasing` field wins,
        // but the deprecated `taaEnabled` boolean still maps to "taa".
        vrm.config.antialiasing =
            this.antialiasing !== "none" ? this.antialiasing : this.taaEnabled ? "taa" : "none";

        if (signature() !== before) {
            vrm.needsUpdate = true;
        }
        // The copied params that are NOT in the fingerprint never changed the
        // graph, so they can be pushed into the live nodes unconditionally —
        // including when a rebuild is already pending (the rebuilt graph
        // re-reads the same config).
        vrm.applyUniformParams();
    }

    syncPostEffectsToVRM(): void {
        this.syncConfigToViewRenderManager();
        const vrm = this.viewRenderManager;
        if (vrm != null) {
            for (const obj of this.m_pendingBloomObjects) {
                vrm.bloomObjects.add(obj);
                this.applyBloomMrtNode(obj, 1);
            }
            this.m_pendingBloomObjects = [];
            for (const obj of this.m_pendingOutlineObjects) {
                vrm.outlineObjects.add(obj);
                this.applyOutlineLayer(obj, true);
            }
            this.m_pendingOutlineObjects = [];
            for (const { def, world } of this.m_pendingFogLights) {
                vrm.fogLights.set(def, world);
            }
            this.m_pendingFogLights = [];
            for (const { def, world } of this.m_pendingDecals) {
                vrm.decals.set(def, world);
            }
            this.m_pendingDecals = [];
            // Textures that resolved while the VRM was still absent.
            for (const [def, texture] of this.m_decalTextures) {
                if (vrm.decals.has(def)) {
                    vrm.decalTextures.set(def, texture);
                }
            }
            // Reflective tags live in the materials, but the ssrData entry is
            // gated on `ssr.enabled` — which this sync may have just flipped.
            // Re-apply so tags added before the theme loaded (enabled still
            // false at the time) land now, and a disable strips them cleanly.
            for (const obj of this.m_reflectiveObjects) {
                this.applyReflectiveMrtNode(obj);
            }
        }
    }

    setVirtualShadowMapDepthPrepass(enabled: boolean): void {
        this.m_vsmDepthPrepassEnabled = enabled;
        if (!enabled) {
            this.detachVirtualShadowMapDepthPrepass();
        }
    }

    getVirtualShadowMapDepthSource(): IVsmDepthSource | undefined {
        return this.m_vsmDepthPrepass?.depthSource;
    }

    setVirtualShadowMaps(enabled: boolean): void {
        this.m_virtualShadowMapsEnabled = enabled;
        if (enabled) {
            // VSM marking consumes the current frame's pre-pass depth: enabling VSM
            // implies the T2a pre-pass.
            this.m_vsmDepthPrepassEnabled = true;
        } else {
            // VSM's only depth producer is the pre-pass; disabling VSM disables it too
            // (re-enable it explicitly to keep the pre-pass without VSM).
            this.m_vsmDepthPrepassEnabled = false;
            this.detachVirtualShadowMapDepthPrepass();
        }
    }

    getVirtualShadowMapSystem(): VirtualShadowMapView | undefined {
        return this.m_virtualShadowMapView;
    }

    /**
     * Creates/attaches or tears down the pre-pass. When disabled (default), this
     * method does one boolean check and returns — no allocation, no renderer call.
     */
    private syncVirtualShadowMapDepthPrepass(renderer: Renderer): void {
        const vrm = this.viewRenderManager;
        if (!this.m_vsmDepthPrepassEnabled || vrm == null) {
            if (this.m_vsmDepthPrepass !== undefined) {
                this.detachVirtualShadowMapDepthPrepass();
            }
            this.syncVirtualShadowMapView(renderer);
            return;
        }

        if (this.m_vsmDepthPrepass === undefined) {
            this.m_vsmDepthPrepass = new VsmDepthPrepass(renderer);
        }

        const host = vrm as VsmDepthPrepassHost;
        if (host.vsmDepthPrepass !== this.m_vsmDepthPrepass) {
            host.vsmDepthPrepass = this.m_vsmDepthPrepass;
        }
        this.syncVirtualShadowMapView(renderer);
    }

    /**
     * T2b-2: creates/attaches or tears down the VSM system. The system runs from the
     * pre-pass completion callback, i.e. after the frame's depth is published and inside
     * the same frame, on both pre-pass execution timings.
     */
    private syncVirtualShadowMapView(renderer: Renderer): void {
        if (!this.m_virtualShadowMapsEnabled || this.m_vsmDepthPrepass === undefined) {
            this.detachVirtualShadowMapView();
            return;
        }
        const prepass = this.m_vsmDepthPrepass;
        if (this.m_virtualShadowMapView === undefined) {
            const userOptions = this.virtualShadowMapOptions;
            // An explicit user budget always wins: the CVar override and the array option are
            // two spellings of the same knob (the fx-shadow-stress example asks for 2048 via
            // `cvarOverrides["r.Shadow.Virtual.MaxPhysicalPages"]`), so a CVar-only request must
            // not be silently clamped to the 512 default below.
            const userMaxPhysicalPages =
                userOptions?.arrayOptions?.maxPhysicalPages ??
                (userOptions?.cvarOverrides?.["r.Shadow.Virtual.MaxPhysicalPages"] as
                    | number
                    | undefined);
            this.m_virtualShadowMapView = new VirtualShadowMapView({
                ...userOptions,
                // Flywave-facing default: UE Scalability ShadowQuality@1 tier (512 pages +
                // SMRT 4 rays x 2 samples, VirtualShadowMapSettings.ts ShadowQualityPresets).
                // The ported CVar table itself keeps UE's base defaults (2048 pages, SMRT
                // 7 rays x 8 samples = 56 samples/pixel). The base SMRT default measured
                // 15.9 ms/frame at 2560x1234 (vs +2.5 ms total VSM overhead over CSM at the
                // @1 tier); flywave's full-scene SMRT runs in the material fragment shader
                // (no wave-adaptive ray early exits, which WGSL restricts to subgroup-uniform
                // control flow), so the @1 sample count is the practical default. Tier still
                // overridable via virtualShadowMapOptions.scalability or SMRT CVar overrides.
                scalability: userOptions?.scalability ?? "ShadowQuality_1",
                // Flywave-facing pool default: UE Scalability ShadowQuality@0/@1 tier (512
                // pages, VirtualShadowMapSettings.ts ShadowQualityPresets). The ported CVar
                // table itself keeps UE's 2048. Measured: the 2048-page tier allocates
                // 134-268 MB and two 2560x1440 contexts hit Metal/WebGPU device loss; 512
                // pages saves ~4x. Higher tiers stay opt-in via virtualShadowMapOptions or a
                // MaxPhysicalPages CVar override.
                arrayOptions: {
                    maxPhysicalPages: userMaxPhysicalPages ?? 512,
                    ...userOptions?.arrayOptions
                },
                renderer: renderer as unknown as IVirtualShadowMapViewRenderer,
                webgpuRenderer:
                    (renderer as { isWebGPURenderer?: boolean }).isWebGPURenderer === true
                        ? renderer
                        : undefined,
                depthMaterialDeriver: (source: unknown) =>
                    prepass.getDepthMaterialFor(source as never),
                // A late allocation readback that moved the mirror must get one more frame
                // even though the camera already stopped (otherwise the broken state freezes).
                onDeferredAllocations: () => {
                    this.viewRenderManager?.onNeedsRender?.();
                }
            });
        }
        const view = this.m_virtualShadowMapView;
        prepass.setFrameCompleteListener((scene, camera) => {
            // UE primary-view semantics: the whole translated-world chain anchors to the
            // absolute camera position (null before the first `updateCameraTranslation`
            // falls back to the render camera's own position, i.e. the old RTE-anchored
            // behaviour). Must be refreshed before every `renderFrame`.
            view.setPrimaryViewOrigin(
                this.m_lastCameraWorldPosition === undefined
                    ? null
                    : {
                          X: this.m_lastCameraWorldPosition.x,
                          Y: this.m_lastCameraWorldPosition.y,
                          Z: this.m_lastCameraWorldPosition.z
                      }
            );
            view.renderFrame(scene, camera, prepass.depthSource);
        });
        prepass.setSkipFramePredicate((scene, camera, width, height) => {
            // The static key must not hash the FSR-scaled depth size (dynamic-resolution
            // steps would rebuild every few frames), so a real CANVAS resize is detected
            // here instead: the drawing buffer size changes only on genuine resizes, and
            // page marking built for the old pixel grid must not be reused across one.
            const canvas = (renderer as { canvas?: HTMLCanvasElement }).canvas;
            if (canvas !== undefined) {
                if (
                    canvas.width !== this.m_vsmStaticCanvasWidth ||
                    canvas.height !== this.m_vsmStaticCanvasHeight
                ) {
                    this.m_vsmStaticCanvasWidth = canvas.width;
                    this.m_vsmStaticCanvasHeight = canvas.height;
                    view.invalidateStaticFrame();
                }
            }
            return view.trySkipStaticFrame(scene, camera, width, height);
        });
    }

    private detachVirtualShadowMapView(): void {
        this.m_vsmDepthPrepass?.setFrameCompleteListener(undefined);
        this.m_vsmDepthPrepass?.setSkipFramePredicate(undefined);
        this.m_virtualShadowMapView?.dispose();
        this.m_virtualShadowMapView = undefined;
    }

    private detachVirtualShadowMapDepthPrepass(): void {
        this.detachVirtualShadowMapView();
        this.m_vsmDepthPrepass?.dispose();
        this.m_vsmDepthPrepass = undefined;

        const host = this.viewRenderManager as VsmDepthPrepassHost | undefined;
        if (host !== undefined && host.vsmDepthPrepass !== undefined) {
            host.vsmDepthPrepass = undefined;
        }
    }

    render(
        renderer: Renderer,
        scene: THREE.Scene,
        camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
        isStaticFrame: boolean
    ): void {
        this.syncVirtualShadowMapDepthPrepass(renderer);
        // Test/diagnostics only: the mutation suite substitutes this jitter-free projection.
        this.m_virtualShadowMapView?.captureUnjitteredProjection(camera);
        if (this.viewRenderManager != null) {
            this.viewRenderManager.render(scene, camera);
        } else {
            renderer.render(scene, camera);
        }
    }

    setSize(width: number, height: number): void {
        this.m_width = width;
        this.m_height = height;
        this.viewRenderManager?.setSize(width, height);
        this.m_translucentLayerEffect?.setSize(width, height);
    }

    setTranslucentRenderer(
        _renderer: import("three/webgpu").Renderer,
        _scene: THREE.Scene,
        _camera: THREE.Camera
    ): void {
        if (this.m_translucentLayerEffect == null) {
            this.m_translucentLayerEffect = new TranslucentLayerEffect();
            this.viewRenderManager!.translucentLayerEffect = this.m_translucentLayerEffect;
        }
    }

    updateOutline(options: Partial<IOutlineEffect>): void {
        // `enabled` is deprecated (selection-driven); ignore it here.
        const { enabled: _ignored, ...config } = options;
        Object.assign(this.outline, config);
        this.syncConfigToViewRenderManager();
    }

    addBloomObject(object: THREE.Object3D): void {
        this.m_pendingBloomObjects.push(object);
        const vrm = this.viewRenderManager;
        if (vrm == null) return;
        vrm.bloomObjects.add(object);
        this.applyBloomMrtNode(object, 1);
    }

    removeBloomObject(object: THREE.Object3D): void {
        this.m_pendingBloomObjects = this.m_pendingBloomObjects.filter(o => o !== object);
        const vrm = this.viewRenderManager;
        if (vrm == null) return;
        if (!vrm.bloomObjects.has(object)) return;
        vrm.bloomObjects.delete(object);
        this.applyBloomMrtNode(object, 0);
    }

    addFogLight(def: IFogLightDef, worldPosition: THREE.Vector3): void {
        this.m_pendingFogLights.push({ def, world: worldPosition });
        const vrm = this.viewRenderManager;
        if (vrm == null) return;
        vrm.fogLights.set(def, worldPosition);
    }

    removeFogLight(def: IFogLightDef): void {
        this.m_pendingFogLights = this.m_pendingFogLights.filter(d => d.def !== def);
        this.viewRenderManager?.fogLights.delete(def);
    }

    updateFogLights(
        cameraWorldPosition: THREE.Vector3,
        cameraWorldMatrixInverse: THREE.Matrix4
    ): void {
        this.viewRenderManager?.updateFogLights(cameraWorldPosition, cameraWorldMatrixInverse);
    }

    updateCameraTranslation(cameraWorldPosition: THREE.Vector3): void {
        // Kept for the virtual shadow map's primary-view origin: the render camera is
        // relative-to-eye (position 0), so the VSM frame needs the absolute geo position
        // `MapView` already computes for the velocity/fog uniforms.
        this.m_lastCameraWorldPosition = cameraWorldPosition.clone();
        this.viewRenderManager?.updateCameraTranslation(cameraWorldPosition);
    }

    countRenderedFrame(): void {
        this.viewRenderManager?.countRenderedFrame();
    }

    resetDynamicResolution(): void {
        this.viewRenderManager?.resetDynamicResolution();
    }

    addDecal(def: IDecalDef, world: IDecalWorldFrame): void {
        this.m_pendingDecals.push({ def, world });
        const vrm = this.viewRenderManager;
        if (vrm == null) return;
        vrm.decals.set(def, world);
        // Capacity bands (effects/decal): the layer shader bakes its slot
        // count, so only a band crossing may recompile — add/remove inside a
        // band stays rebuild-free (grow-only; shrinks apply on the next
        // enable toggle's rebuild).
        if (
            vrm.config.decals.enabled &&
            decalCapacityFor(vrm.decals.size) > decalCapacityFor(Math.max(vrm.decals.size - 1, 1))
        ) {
            vrm.needsUpdate = true;
            vrm.onNeedsRender?.();
        }
        // Kick off the async texture load right away; the resolved texture
        // lands in vrm.decalTextures (or m_decalTextures while pre-VRM) and
        // updateDecals swaps it into the persistent uniform slot — no
        // rebuild, one onNeedsRender frame when it arrives.
        this.m_decalLoader.load(
            def.texture,
            texture => {
                texture.colorSpace = SRGBColorSpace;
                // UE's decal UV formula (DeferredDecal.usf DecalUVs =
                // SwizzlePos.xy) assumes a TOP-LEFT texture origin, the D3D
                // convention UE samples with. three's default is bottom-left
                // (GL flipY); leaving it would mirror V, i.e. mirror the
                // whole pattern along its diagonal.
                texture.flipY = false;
                this.m_decalTextures.set(def, texture);
                if (vrm.decalTextures.has(def) || vrm.decals.has(def)) {
                    vrm.decalTextures.set(def, texture);
                    vrm.onNeedsRender?.();
                }
            },
            undefined,
            () => {
                console.warn(`MapRenderingManager: failed to load decal texture "${def.texture}"`);
            }
        );
    }

    removeDecal(def: IDecalDef): void {
        this.m_pendingDecals = this.m_pendingDecals.filter(d => d.def !== def);
        this.m_decalTextures.delete(def);
        const vrm = this.viewRenderManager;
        if (vrm == null) return;
        vrm.decals.delete(def);
        vrm.decalTextures.delete(def);
    }

    updateDecals(
        cameraWorldPosition: THREE.Vector3,
        cameraWorldMatrixInverse: THREE.Matrix4
    ): void {
        this.viewRenderManager?.updateDecals(cameraWorldPosition, cameraWorldMatrixInverse);
    }

    private applyBloomMrtNode(object: THREE.Object3D, intensity: number): void {
        object.traverse(child => {
            const mat = (child as THREE.Mesh).material as BloomMrtMaterial | undefined;
            if (mat != null) {
                mat.userData = mat.userData ?? {};
                mat.userData.__bloomIntensity = intensity;
                this.rebuildMrtNode(mat);
            }
        });
    }

    addIgnoreBloomObject(object: THREE.Object3D): void {
        this.viewRenderManager?.bloomIgnoreObjects.add(object);
    }

    addReflectiveObject(
        object: THREE.Object3D,
        params?: Partial<IReflectiveParams>
    ): IReflectiveObjectHandle {
        if (!this.m_reflectiveObjects.includes(object)) {
            this.m_reflectiveObjects.push(object);
        }
        this.applyReflectiveMrtNode(object, params);

        const mrm = this;
        return {
            update(latest: Partial<IReflectiveParams>): void {
                mrm.applyReflectiveMrtNode(object, latest);
            },
            delete(): void {
                mrm.removeReflectiveObject(object);
            }
        };
    }

    removeReflectiveObject(object: THREE.Object3D): void {
        this.m_reflectiveObjects = this.m_reflectiveObjects.filter(o => o !== object);
        this.applyReflectiveMrtNode(object, null);
    }

    /**
     * Write/clear `__ssrParams` on every material of the subtree and rebuild
     * its mrtNode. `params == null` clears the tag; omitted = re-apply the
     * stored tag (used by the postEffects sync). Object-level params merge
     * over material-level ones (a material may carry baked-in params from
     * `createSurfaceMaterial`), both over the defaults.
     */
    private applyReflectiveMrtNode(
        object: THREE.Object3D,
        params?: Partial<IReflectiveParams> | null
    ): void {
        object.traverse(child => {
            const mat = (child as THREE.Mesh).material as BloomMrtMaterial | undefined;
            if (mat == null) return;
            mat.userData = mat.userData ?? {};
            if (params === null) {
                delete mat.userData.__ssrParams;
                delete mat.userData.__ssrUniforms;
            } else {
                const baked = mat.userData.__ssrParams as IReflectiveParams | undefined;
                mat.userData.__ssrParams = {
                    ...DEFAULT_REFLECTIVE_PARAMS,
                    ...baked,
                    ...params
                };
            }
            this.rebuildMrtNode(mat);
        });
        this.viewRenderManager?.onNeedsRender?.();
    }

    private rebuildMrtNode(mat: BloomMrtMaterial): void {
        const entries: Record<string, THREE.Node> = {};
        const bloomIntensity = mat.userData?.__bloomIntensity;
        if (bloomIntensity != null) {
            entries.bloomIntensity = uniform(bloomIntensity);
        }
        const layerId = mat.userData?.__translucentLayerId;
        if (layerId != null) {
            entries.translucentLayerId = uniform(layerId);
            entries.translucentColor = diffuseColor.rgb;
        }
        // SSR reflectivity mask — only while the SSR pass exists (the pass
        // MRT layout carries the ssrData attachment only then; a stray mrtNode
        // entry in an MRT-less pass would replace the fragment output). The
        // uniforms are cached on the material so handle.update() rewrites
        // values live, without a shader rebuild.
        const ssrParams = mat.userData?.__ssrParams as IReflectiveParams | undefined;
        if (ssrParams != null && this.ssr.enabled) {
            // A three uniform node, typed loosely: the @types/three
            // `uniform()` overload infers `unknown` and fails vec4()'s
            // Node<"float"> overload.
            type FloatUniform = THREE.Node<"float"> & { value: number };
            interface SsrUniforms {
                reflectivity: FloatUniform;
                roughness: FloatUniform;
            }
            let u = mat.userData.__ssrUniforms as SsrUniforms | undefined;
            if (u == null) {
                u = {
                    reflectivity: uniform(ssrParams.reflectivity) as FloatUniform,
                    roughness: uniform(ssrParams.roughness) as FloatUniform
                };
                mat.userData.__ssrUniforms = u;
            }
            u.reflectivity.value = ssrParams.reflectivity;
            u.roughness.value = ssrParams.roughness;
            entries.ssrData = vec4(
                packOctahedralNormal(normalView.normalize()),
                u.reflectivity,
                u.roughness
            );
        }
        mat.mrtNode = Object.keys(entries).length > 0 ? mrt(entries) : null;
        mat.needsUpdate = true;
    }

    removeIgnoreBloomObject(object: THREE.Object3D): void {
        this.viewRenderManager?.bloomIgnoreObjects.delete(object);
    }

    addOutlineObject(object: THREE.Object3D): void {
        this.m_pendingOutlineObjects.push(object);
        // `enabled` doubles as the "mask pass is in the graph" flag: it is
        // only false after a teardown (or before the first arming). While it
        // is armed — including the keepPassAlive idle state — selection is a
        // draw-time layer-bit toggle and must not recompile the pipeline.
        const passAppears = !this.outline.enabled;
        this.outline.enabled = true;
        const vrm = this.viewRenderManager;
        if (vrm == null) return;
        // Flip the VRM config copy too: theme sync never carries `enabled`
        // (updateOutline drops it as selection-driven), so without this a
        // runtime first selection would rebuild the graph still without the
        // mask pass.
        vrm.config.outline.enabled = true;
        vrm.outlineObjects.add(object);
        if (passAppears) {
            vrm.needsUpdate = true;
        }
        this.applyOutlineLayer(object, true);
    }

    removeOutlineObject(object: THREE.Object3D): void {
        this.m_pendingOutlineObjects = this.m_pendingOutlineObjects.filter(o => o !== object);
        const vrm = this.viewRenderManager;
        if (vrm == null) return;
        if (!vrm.outlineObjects.has(object)) return;
        vrm.outlineObjects.delete(object);
        this.applyOutlineLayer(object, false);
        if (vrm.outlineObjects.size === 0 && this.outline.keepPassAlive !== true) {
            // Last selection gone and the pass is not kept alive: drop the
            // outline pass on the next node graph rebuild, so idle scenes pay
            // nothing for it. With keepPassAlive the empty mask renders only
            // the background, which in the reversed-depth buffer reads as
            // "no silhouette" — the effect is a visual no-op and re-selection
            // stays a pure layer-bit toggle.
            this.outline.enabled = false;
            vrm.needsUpdate = true;
        }
    }

    /**
     * Tags/untags an object (whole subtree) with OUTLINE_LAYER_BIT. The
     * ViewRenderManager renders only bit-11 objects into the outline mask
     * pass, so no material modification is involved.
     */
    private applyOutlineLayer(object: THREE.Object3D, enable: boolean): void {
        object.traverse(child => {
            if (enable) {
                child.layers.enable(OUTLINE_LAYER_BIT);
            } else {
                child.layers.disable(OUTLINE_LAYER_BIT);
            }
        });
    }

    private m_translucentLayerEffect?: TranslucentLayerEffect;

    addTranslucentObject(object: THREE.Object3D, layer: string): void {
        const wasEmpty = this.m_translucentLayerEffect?.hasObjects === false;
        this.m_translucentLayerEffect?.addObject(object, layer);
        object.traverse(child => {
            const mat = (child as THREE.Mesh).material as BloomMrtMaterial | undefined;
            if (mat && !mat.userData?.__translucentLayerId) {
                mat.userData = mat.userData || {};
                mat.userData.__translucentLayerId = layer;
                this.rebuildMrtNode(mat);
            }
        });
        if (wasEmpty && this.viewRenderManager) this.viewRenderManager.needsUpdate = true;
    }

    removeTranslucentObject(object: THREE.Object3D): void {
        this.m_translucentLayerEffect?.removeObject(object);
        object.traverse(child => {
            const mat = (child as THREE.Mesh).material as BloomMrtMaterial | undefined;
            if (mat?.userData?.__translucentLayerId) {
                delete mat.userData.__translucentLayerId;
                this.rebuildMrtNode(mat);
            }
        });
        const isEmpty = this.m_translucentLayerEffect?.hasObjects === false;
        if (isEmpty && this.viewRenderManager) this.viewRenderManager.needsUpdate = true;
    }

    /**
     * Unregister every translucent mesh of one layer at once. A disable only
     * revisits ACTIVE tiles through the datasource watcher, so meshes whose
     * tiles went inactive earlier would otherwise stay registered forever
     * (pass armed, layer bits on, objects pinned). One-time toggle cost, not
     * per-frame.
     */
    clearTranslucentObjects(layer?: string): void {
        const effect = this.m_translucentLayerEffect;
        if (effect == null || !effect.hasObjects) return;
        effect.forEachRegistered(object => {
            object.traverse(child => {
                const mat = (child as THREE.Mesh).material as BloomMrtMaterial | undefined;
                if (mat?.userData?.__translucentLayerId) {
                    delete mat.userData.__translucentLayerId;
                    this.rebuildMrtNode(mat);
                }
            });
        }, layer);
        effect.clearObjects(layer);
        // Re-read the live getter: the early return above narrowed it to `true`,
        // and clearing one layer may still leave other layers registered.
        const hasObjects: boolean = effect.hasObjects;
        if (!hasObjects && this.viewRenderManager) {
            this.viewRenderManager.needsUpdate = true;
        }
    }

    addTranslucentLayer(layer: string, layerConfig: ITranslucentLayerConfig): void {
        this.m_translucentLayerEffect?.addLayer(layer, layerConfig);
    }

    updateTranslucentLayer(
        layer: string,
        config: { mixFactor?: number; blendMode?: "mix" | "add" | "multiply" | "screen" }
    ): void {
        this.m_translucentLayerEffect?.updateLayer(layer, config);
    }

    removeTranslucentLayer(layer: string): void {
        this.m_translucentLayerEffect?.removeLayer(layer);
    }

    addCustomEffect(customEffect: ICustomEffect): void {
        this.m_customEffects.set(customEffect.id, customEffect);
    }

    removeCustomEffect(effectId: string): boolean {
        return this.m_customEffects.delete(effectId);
    }

    getCustomEffect(effectId: string): ICustomEffect | undefined {
        return this.m_customEffects.get(effectId);
    }

    setCustomEffectEnabled(effectId: string, enabled: boolean): boolean {
        const e = this.m_customEffects.get(effectId);
        if (e) {
            e.enabled = enabled;
            return true;
        }
        return false;
    }

    updateCustomEffect(effectId: string, updater: (effect: ICustomEffect) => void): boolean {
        const e = this.m_customEffects.get(effectId);
        if (e) {
            updater(e);
            return true;
        }
        return false;
    }

    getAllCustomEffects(): ICustomEffect[] {
        return Array.from(this.m_customEffects.values());
    }

    setDepthPickingStencilRef(stencilRef: number): void {}
    setDepthReadingFilter(classificationType: number): void {}
    readDepth(ndc: THREE.Vector2 | THREE.Vector3): number | null {
        return this.viewRenderManager?.readDepth(ndc) ?? null;
    }

    set dynamicMsaaSamplingLevel(samplingLevel: MSAASampling) {
        this.m_dynamicMsaaSamplingLevel = samplingLevel;
    }

    get dynamicMsaaSamplingLevel(): MSAASampling {
        return this.m_dynamicMsaaSamplingLevel;
    }

    set msaaEnabled(value: boolean) {
        this.m_msaaEnabled = value;
    }

    get msaaEnabled(): boolean {
        return this.m_msaaEnabled;
    }

    set staticMsaaSamplingLevel(samplingLevel: MSAASampling) {
        this.m_staticMsaaSamplingLevel = samplingLevel;
    }

    get staticMsaaSamplingLevel(): MSAASampling {
        return this.m_staticMsaaSamplingLevel;
    }

    get lowResPixelRatio(): number | undefined {
        return this.m_lowResPixelRatio;
    }

    set lowResPixelRatio(pixelRatio: number | undefined) {
        this.m_lowResPixelRatio = pixelRatio;
    }
}
