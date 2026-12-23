/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
import * as THREE from "three/webgpu";

/** Scratch for updateFogLights — avoids per-light Color allocation each frame. */
const _fogLightColor = new THREE.Color();
const _fogLightOffset = new THREE.Vector3();
/** Scratch for updateDecals — avoids per-decal Vector3 allocation each frame. */
const _decalCenter = new THREE.Vector3();
const _decalAxisX = new THREE.Vector3();
const _decalAxisY = new THREE.Vector3();
/** Scratch for the IBL factor target resize check. */
const _ssaoIblSizeScratch = new THREE.Vector2();
/** Scratch for parsing the volumetric fog theme colors (linear working space). */
const _vfogColor = new THREE.Color();

import type {
    type AerialPerspectiveNode,
    type BloomNode,
    type CloudRenderNode,
    type FogSkyLuminanceCallback,
    type LensFlareNode,
    type TemporalAntialiasNode,
    type VolumetricFogCompositeNode,
    type VolumetricFogNode,
    CascadedShadowMapsNode
} from "@flywave/flywave-atmosphere";
import {
    aerialPerspective,
    agxPunchyToneMapping,
    cloudRender,
    convertToTexture,
    overCloudOverlay,
    renderTarget as renderTargetRTT,
    depthToViewZ,
    dithering,
    scenePassLoad,
    heightFog,
    lensFlare,
    localFogVolumes,
    shadowLength,
    smaaWrapped,
    temporalAntialias,
    volumetricFog,
    volumetricFogComposite
} from "@flywave/flywave-atmosphere";
import { AoStandardMaterial } from "@flywave/flywave-materials";
import {
    cameraProjectionMatrix,
    cameraViewMatrix,
    clamp,
    depth,
    dot,
    float,
    floor,
    Fn,
    max,
    min,
    mix,
    mod,
    modelViewMatrix,
    modelWorldMatrix,
    mrt,
    normalView,
    output,
    pass,
    positionLocal,
    positionView,
    rtt,
    screenUV,
    select,
    sub,
    texture,
    uniform,
    vec2,
    vec3,
    vec4,
    viewportUV
} from "three/tsl";
import {
    type Renderer,
    DataTexture,
    MeshBasicNodeMaterial,
    NodeMaterial,
    NodeUpdateType,
    RenderPipeline
} from "three/webgpu";

import type { VsmDepthPrepass } from "../vsm/VsmDepthPrepass";
import { bloom } from "./effects/bloom";
import {
    AutoExposureAdapter,
    computeTargetExposure,
    decodeHalfFloats,
    type IAutoExposureParams
} from "./effects/autoExposure";
import {
    brightnessContrast,
    createColorGradingUniforms,
    hueSaturation,
    sepia
} from "./effects/colorGrading";
import { colorGradingLut, ColorGradingLutController } from "./effects/colorGradingLUT";
import { localExposure, type LocalExposureNode } from "./effects/localExposure";
import {
    DYNAMIC_RESOLUTION_DEFAULTS,
    DynamicResolutionHeuristic
} from "./effects/fsr/DynamicResolution";
import { fsrTemporalUpscale } from "./effects/fsr/FsrTemporalUpscaleNode";
import { xRaySoftMask } from "./effects/XRayPostProcessMaterial";
import {
    type IDecalUniforms,
    createDecalUniforms,
    DECAL_MAX_CAPACITY,
    decalCapacityFor,
    decalComposite,
    decalLayer
} from "./effects/decal";
import {
    type IFogLightUniforms,
    createFogLightUniforms,
    FOG_LIGHT_CAPACITY,
    fogLight as fogLightEffect
} from "./effects/fogLight";
import { CustomDepthPass } from "./effects/customDepth/CustomDepthPass";
import { outline } from "./effects/outline";
import {
    applyPostProcessMaterialChain,
    getPostProcessMaterialChain,
    type PostProcessMaterial,
    type PostProcessMaterialLocationValue,
    PostProcessMaterialLocation
} from "./effects/PostProcessMaterial";
import type { SceneTextures } from "./effects/SceneTextures";
import {
    createScreenSpaceShadowUniforms,
    screenSpaceShadowEffect,
    updateScreenSpaceShadowFrame
} from "./effects/screenSpaceShadow";
import { type SSAONode, ssao } from "./effects/ssao";
import { type SSRNode, ssr } from "./effects/ssr";
import { createSharpenUniforms, sharpenEffect } from "./effects/sharpen";
import { createVignetteUniforms, vignette } from "./effects/vignette";
import {
    type TranslucentLayerEffect,
    OUTLINE_LAYER_BIT,
    SPLAT_DEPTH_LAYER_BIT,
    TRANSLUCENT_LAYER_BIT
} from "./TranslucentLayerEffect";
import type {
    IDecalDef,
    IDecalWorldFrame,
    IFogLightDef,
    ILensFlareConfig,
    IViewRenderConfig,
    IViewRenderManager
} from "./ViewRenderTypes";

interface DepthSlot {
    /** Pixel the cached invW was read from, in render-target pixels. */
    px: number;
    py: number;
    invW: number | null;
    /** Cached pickId (MRT G channel) — 0 = sky/no geometry, >0 = meshId. */
    pickId: number | null;
    inFlight: boolean;
    camPos: THREE.Vector3;
    camDir: THREE.Vector3;
}

function createDepthSlot(): DepthSlot {
    return {
        px: -1,
        py: -1,
        invW: null,
        pickId: null,
        inFlight: false,
        camPos: new THREE.Vector3(),
        camDir: new THREE.Vector3()
    };
}

/**
 * 1×1 opaque white texture, the neutral value of the SSAO IBL factor.
 *
 * `needsUpdate` is not optional: three only uploads a texture whose version is
 * above zero, any other texture keeps the zero-filled default GPU texture —
 * the factor would read 0 and switch every material's IBL off.
 */
function createWhitePlaceholder(): THREE.DataTexture {
    const texture = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    texture.needsUpdate = true;
    return texture;
}

export class ViewRenderManager implements IViewRenderManager {
    readonly config: IViewRenderConfig = {
        aerialPerspective: { enabled: false },
        bloom: { enabled: false, intensity: 0.05, radius: 0.5, threshold: 0.5 },
        vignette: { enabled: false, offset: 1, darkness: 1 },
        brightnessContrast: { enabled: false, brightness: 0, contrast: 0 },
        hueSaturation: { enabled: false, hue: 0, saturation: 0 },
        sepia: { enabled: false, amount: 0 },
        colorGradingLUT: { enabled: false, url: "", opacity: 1 },
        fogLight: { enabled: false, intensity: 1, density: 0.002 },
        decals: { enabled: false },
        ssr: {
            enabled: false,
            resolutionScale: 0.5,
            maxRayDistance: 5000,
            binarySearchIterations: 4,
            thickness: 2,
            edgeFade: 0.9,
            maxRoughness: 0.6,
            intensity: 1,
            debug: 0
        },
        ssao: {
            enabled: false,
            applyMode: "material",
            // World-space meters; street-level views need ~5-10 m, aerial ~15 m.
            radius: 8,
            intensity: 1,
            bias: 0.025,
            samples: 16,
            blurSharpness: 2,
            resolutionScale: 0.5,
            fadeStart: 2000,
            fadeEnd: 6000
        },
        sharpen: {
            enabled: false,
            // Above ~0.7 halos appear on high-contrast edges.
            amount: 0.3
        },
        screenSpaceShadow: {
            enabled: false,
            length: 0.1,
            lengthInWorldSpace: false,
            castingIntensity: 1,
            debug: 0
        },
        autoExposure: {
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
        },
        // UE defaults are neutral (contrast 1, detail 1) — Local Exposure only
        // starts working when a contrast scale drops below 1.
        localExposure: {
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
        },
        outline: {
            enabled: false,
            thickness: 2,
            color: "#ffffff",
            xray: true,
            keepPassAlive: true
        },
        taa: { enabled: false },
        fsr: {
            // FSR "Quality": the scene pass renders at 2/3 per axis.
            ratio: 1.5,
            sharpness: 0.8,
            // UE's dynamic resolution (r.DynamicRes.*): holds the frame time
            // budget by varying the render scale between the min and max
            // resolution fraction. The budget targets 60 Hz; UE ships 33.3 ms.
            dynamicResolution: {
                enabled: true,
                ...DYNAMIC_RESOLUTION_DEFAULTS
            }
        },
        clouds: { enabled: false },
        heightFog: { enabled: false },
        // UE ExponentialHeightFogComponent volumetric defaults (cm → m) — the
        // density profile itself still rides the analytic height fog above.
        volumetricFog: {
            enabled: false,
            distance: 60,
            startDistance: 0,
            nearFadeInDistance: 0,
            scatteringDistribution: 0.2,
            albedo: "#ffffff",
            emissive: "#000000",
            extinctionScale: 1,
            gridPixelSize: 16,
            gridSizeZ: 64,
            filteringQuality: 0,
            // UE r.LocalFogVolume.RenderIntoVolumetricFog default 1.
            localFogVolumes: true,
            // Declarative MD_Volume-equivalent fog volumes (structural gate).
            fogVolumes: true,
            healingFrames: 12
        },
        localFogVolumes: { enabled: false },
        // FSR is the default: it renders the scene pass below display
        // resolution and reconstructs it (jitter + accumulation + RCAS), so it
        // is the only AA mode that gets CHEAPER as the display gets larger —
        // and the dynamic resolution heuristic holds the frame budget on top.
        // SMAA stays the non-temporal fallback, TAA the plain temporal one.
        antialiasing: "fsr",
        lensFlare: {
            enabled: true,
            // The glare (diffraction spikes), halo and ghosts are what makes a
            // sun read as a sun rather than a bright dot. The previous 1e-5
            // intensities paid for all four passes every frame and then
            // multiplied three of them by effectively zero. Tuned against a
            // direct view of the noon sun: glare only changes within 0..5e-5
            // (0.05 reads as oversized white spikes), the others within the
            // ranges below (3x these read as opaque ghost blobs).
            bloomIntensity: 0.2,
            ghostIntensity: 0.003,
            haloIntensity: 0.04,
            glareIntensity: 0.000025
        },
        toneMappingMode: "agx-punchy"
    };

    needsUpdate: boolean = true;

    private pipeline?: RenderPipeline;
    private passNode?: ReturnType<typeof pass>;
    /**
     * Per-frame camera velocity uniforms feeding the TAA velocity MRT (see
     * `ensureCameraVelocity`). Persist across graph rebuilds so `previous`
     * always refers to the truly previous rendered frame.
     */
    private m_cameraVelocity?: {
        current: any;
        previous: any;
        node: any;
        scratch: THREE.Matrix4;
        initialized: boolean;
    };
    /**
     * Geo-frame camera position of the previous rendered frame, and the
     * frame-to-frame camera displacement it yields (see
     * `updateCameraTranslation`). Undefined until the second frame.
     */
    private m_velocityPrevGeoCamera?: THREE.Vector3;
    private m_velocityCameraDelta = new THREE.Vector3();
    private m_velocityTranslation?: any;
    /**
     * Per-object velocity state feeding the scene pass's velocity MRT entry:
     * every DRAWN mesh auto-registers (WeakMap, key = `frame.object` — no
     * parent walk, no opt-in). The entry's previous position comes from the
     * object's RTE matrixWorld AS RENDERED LAST TIME, re-anchored into the
     * current RTE frame — a moving model's own displacement folds in, while a
     * static object's re-anchored matrix equals its current modelWorldMatrix
     * exactly, so the reprojection degenerates to the camera-only formula.
     * This replaces the per-object velocity nodes removed earlier (their
     * JS-side uniform pairs desynced from per-object uploads in the batched
     * tile scene): ONE shared uniform swapped per draw — the proven `uPickId`
     * mechanism, and `renderId` keeps multi-draw frames from advancing the
     * stored matrix mid-render.
     *
     * UE shape (RendererScene.cpp:3318 FSceneVelocityData::StartFrame): a
     * per-component PreviousLocalToWorld map rolled per frame, GPU primitive
     * data re-uploaded only on the frame after a move, entries unused for 10
     * frames trimmed. Ours rolls per draw instead — there is no GPUScene
     * upload to save, and mesh churn cleans up through the WeakMap itself.
     */
    private readonly m_objectVelocityState = new WeakMap<
        THREE.Object3D,
        { matrix: THREE.Matrix4; camera: THREE.Vector3; renderId: number }
    >();
    private customDepthPass?: CustomDepthPass;
    private readonly postProcessMaterials: PostProcessMaterial[] = [];
    /** Outline-only mask pass (OUTLINE_LAYER_BIT objects, fresh depth buffer). */
    private outlineMaskPassNode?: ReturnType<typeof pass>;
    private m_outlineMaskMaterial?: MeshBasicNodeMaterial;
    private lensFlareNode?: LensFlareNode;
    /** Persistent LUT texture slot; reused across graph rebuilds. */
    private m_lutController?: ColorGradingLutController;
    private m_appliedLutUrl?: string;

    private ensureFogLightUniforms(): IFogLightUniforms {
        if (this.m_fogLightUniforms === undefined) {
            this.m_fogLightUniforms = createFogLightUniforms();
        }
        return this.m_fogLightUniforms;
    }

    /**
     * Per-frame camera velocity feeding the TAA / FSR velocity MRT.
     *
     * The per-object velocity nodes (the atmosphere package's highpVelocity
     * AND three r187's official `velocity`) update JS-side uniform pairs per
     * rendered object; in the batched tile scene those updates desync from the
     * per-object uniform uploads, and with a completely static camera the
     * velocity MRT fills with garbage (~0.6 NDC), making the TAA reject its
     * history every frame — the output degenerates to the raw jittered sample
     * (whole-image jitter at rest, smeared lines in motion). Map geometry is
     * static in world space, so the reprojection offset is fully determined by
     * the camera transform: feed the current / previous view-projection
     * matrices as ordinary FRAME-scoped uniforms and compute the offset from
     * them — no per-object state at all.
     *
     * THE CAMERA TRANSLATION TERM. The scene renders RELATIVE-TO-EYE: the
     * render camera sits at the origin and every object's world position is
     * `geoPosition - cameraGeoPosition`. Both matrices therefore carry the
     * camera's ROTATION and PROJECTION only — a camera translation (wheel
     * zoom, dolly, pan) leaves them unchanged, while it does move the camera
     * relative to the scene, which is exactly what changes the picture.
     * Reprojecting this frame's position with the previous matrices alone
     * misses that entirely, so the measured motion was ~0 for a zoom: every
     * temporal consumer kept reprojecting a still history over frames that
     * were scaling, and stacked one zoom level over another (ghosting on
     * wheel zoom in TAA and FSR alike — measured on the fsr-map-yard
     * stage: 1590 of 1626 frames of real wheel zoom moved the geo camera by
     * up to kilometres while the view-projection pair did not change).
     *
     * Static geometry lets the previous-frame position be reconstructed
     * exactly. For a point at geo `G`, cameras `C0` (this frame) / `C1`
     * (previous):
     *     p0 = G - C0,  p1 = G - C1 = p0 + (C0 - C1)
     * The RTE frame shares the geo frame's orientation, so the camera
     * displacement `C0 - C1` is added to this frame's position as is.
     * `updateCameraTranslation` supplies it; under pure rotation it is ~0
     * and the reprojection reduces to the previous behaviour.
     *
     * PER-OBJECT TERM (2026-12-18). The formula above still assumed every
     * drawn object is static — a self-moving model's displacement was absent
     * and it dragged a ghost along its motion path. The entry now reads the
     * object's previous RTE modelMatrix from `m_objectVelocityState` (every
     * drawn mesh auto-registers; ONE shared OBJECT-stage uniform swapped per
     * draw — the `uPickId` mechanism that demonstrably survives the batched
     * tile scene where per-material uniform nodes did not). p1 becomes
     *     p1 = MGeo_prev · x − C1 = prevModel · x + ΔC
     * and for a static object the re-anchored prevModel equals this frame's
     * modelWorldMatrix, so the reprojection degenerates to the formula above
     * — the tile scene is unchanged. UE keeps the same per-primitive previous
     * transforms for all primitives and derives `bOutputVelocity` from the
     * transform delta (RendererScene.cpp:3350 GetPrimitiveUniformShader
     * Parameters_RenderThread); no opt-in exists there either.
     */
    private ensureCameraVelocity(): any {
        if (this.m_cameraVelocity == null) {
            // FRAME-scoped on purpose. A uniform with no update callback has
            // updateType NONE: three uploads it ONCE, when the bind group is
            // built, and never again — per-frame JS-side mutations then never
            // reach the GPU. Returning the value re-uploads it every frame;
            // `updateCameraVelocity` / `updateCameraTranslation` run before
            // the pipeline renders, so each frame uploads that frame's values.
            const currentMatrix = new THREE.Matrix4();
            const previousMatrix = new THREE.Matrix4();
            const cameraDelta = this.m_velocityCameraDelta;
            const current = uniform(currentMatrix).onUpdate(
                () => currentMatrix,
                NodeUpdateType.FRAME
            );
            const previous = uniform(previousMatrix).onUpdate(
                () => previousMatrix,
                NodeUpdateType.FRAME
            );
            const translation = uniform(cameraDelta).onUpdate(
                () => cameraDelta,
                NodeUpdateType.FRAME
            );
            this.m_velocityTranslation = translation;
            // Per-object previous model matrix, swapped per draw from
            // `m_objectVelocityState` (see the field doc). Publishing the
            // CURRENT matrix for a first-seen object reproduces the old
            // camera-only reconstruction exactly, so static geometry — the
            // whole tile scene — is unchanged modulo fp rounding.
            const self = this;
            const prevModel = uniform(new THREE.Matrix4()).onUpdate(function (frame: any): void {
                self.updateObjectVelocityUniform(frame, prevModel.value);
            }, NodeUpdateType.OBJECT);
            const worldPos = modelWorldMatrix.mul(positionLocal);
            const currentClip = current.mul(worldPos).toVertexStage();
            // Where this very point was LAST frame, in last frame's RTE frame:
            // the object's previous RTE model matrix re-anchored into this
            // frame's RTE frame (translation column shifted by −ΔC) applied to
            // the local position, then + ΔC — same translation term as the old
            // camera-only formula (homogeneous w = 1, so the translation is
            // not scaled by w). A self-moving object's displacement ΔO folds
            // in through prevModel; the camera-only formula (`p + ΔC`) was
            // blind to it — the moving model dragged a ghost along its motion
            // path.
            const previousWorldPos = vec4(
                prevModel.mul(positionLocal).xyz.add(translation),
                1
            ).toVertexStage();
            const previousClip = previous.mul(previousWorldPos).toVertexStage();
            const node = sub(
                currentClip.xyz.div(currentClip.w),
                previousClip.xyz.div(previousClip.w)
            );
            this.m_cameraVelocity = {
                current,
                previous,
                node,
                scratch: new THREE.Matrix4(),
                initialized: false
            };
        }
        return this.m_cameraVelocity.node;
    }

    /**
     * NDC velocity (current − previous) for an ARBITRARY RTE world position,
     * evaluated wherever the caller builds it. Fullscreen resolve materials
     * need it per FRAGMENT, so — unlike `ensureCameraVelocity`, which varies
     * the clip pair for ordinary meshes — the result must NOT be wrapped in
     * `.toVertexStage()`.
     *
     * Same inputs as the scene-pass velocity MRT: the unjittered
     * current/previous view-projection pair plus the camera delta that turns
     * this frame's RTE point into last frame's RTE point (`p_prev = p + ΔC`).
     *
     * The Nanite software-raster resolve material is the consumer
     * (`NaniteSoftwareRaster.buildResolveMeshes`): its `positionNode` is a
     * constant-depth shading plane (z0) and using that point for velocity
     * scales the translation term by `z_pixel / z0` (measured 4.1x at 108 m,
     * 19x at 499 m). Its per-pixel world point already exists for the shadow
     * lookup; feed that one instead. UE does the same: Nanite velocity is
     * reconstructed per pixel from SvPosition + depth
     * (`NaniteVertexDeformation.ush:348`, `NaniteDepthExport.usf:185`).
     *
     * @param worldPos - RTE world position node (vec3)
     */
    buildPerPixelVelocityNode(worldPos: any): any {
        const v = this.m_cameraVelocity;
        if (v == null) {
            // No temporal consumer: the scene pass carries no velocity attachment,
            // so callers must NOT install a velocity-only material MRT (a
            // material-level MRT replaces the fragment output when the pass has
            // no renderer MRT at all). Report "no override".
            return null;
        }
        // Both clips come from the SAME unjittered pair. Do not substitute a
        // clip position interpolated in the material: those carry the pass's
        // jitter (measured 2.4e-4 NDC at 8 px/frame) and the producer must emit
        // the jitter-free delta, exactly like UE's Calculate3DVelocity, which
        // subtracts both frames' TemporalAAJitter (VelocityCommon.ush:11-12).
        /* eslint-disable @typescript-eslint/no-unsafe-argument -- TSL node graph:
           the node inputs are untyped in this @ts-nocheck file. */
        const currentClip = v.current.mul(vec4(worldPos, 1.0));
        const previousWorld = vec4(worldPos.xyz.add(this.m_velocityTranslation), 1.0);
        const previousClip = v.previous.mul(previousWorld);
        return sub(currentClip.xyz.div(currentClip.w), previousClip.xyz.div(previousClip.w));
        /* eslint-enable @typescript-eslint/no-unsafe-argument */
    }

    /**
     * Whether the scene pass carries the velocity MRT (`taaEnabled ||
     * antialiasing === "fsr"`). Gate for the Nanite per-instance velocity
     * (provider contract `NaniteVelocityProvider.velocityMrtActive` — this
     * manager is passed as the provider by `MapView.updateNaniteInstances`).
     */
    get velocityMrtActive(): boolean {
        return this.m_cameraVelocity != null;
    }

    /**
     * OBJECT-stage update of the velocity entry's per-object uniform
     * (`ensureCameraVelocity`): every drawn mesh auto-registers under
     * `frame.object`. Re-anchor the stored previous matrix into the current
     * RTE frame, publish it, then capture this frame's matrixWorld as the next
     * "previous" (by draw time three has already run `updateMatrixWorld`, so
     * `matrixWorld` is exactly what this render draws with). First sighting
     * publishes the current matrix — the reprojection then degenerates to the
     * camera-only formula for that frame.
     */
    private updateObjectVelocityUniform(frame: any, value: THREE.Matrix4): void {
        const object = frame.object as THREE.Object3D | undefined;
        if (object == null) return;
        // Current geo camera position (`updateCameraTranslation` runs right
        // before the render, so this is this frame's).
        const now = this.m_velocityPrevGeoCamera;
        const state = this.m_objectVelocityState.get(object);
        if (state === undefined) {
            // First draw of this mesh (or first after churn): no previous
            // transform exists — publish the current matrix and seed history.
            value.copy(object.matrixWorld);
            this.m_objectVelocityState.set(object, {
                matrix: object.matrixWorld.clone(),
                camera: (now ?? new THREE.Vector3()).clone(),
                renderId: frame.renderId as number
            });
            return;
        }
        if (state.renderId === frame.renderId) return; // already advanced this render
        // Re-anchor: the stored matrix sits in the frame that anchored at
        // `state.camera`; this frame anchors at `now`. The translation column
        // shifts by −(now − state.camera).
        value.copy(state.matrix);
        if (now !== undefined) {
            value.elements[12] -= now.x - state.camera.x;
            value.elements[13] -= now.y - state.camera.y;
            value.elements[14] -= now.z - state.camera.z;
        }
        state.renderId = frame.renderId as number;
        if (now !== undefined) state.camera.copy(now);
        state.matrix.copy(object.matrixWorld);
    }

    /**
     * Advance the camera-velocity uniform pair once per rendered frame. Must
     * run BEFORE the pipeline renders (the camera projection is still
     * unjittered at that point — the TAA applies its jitter later, inside the
     * pipeline's before-callback).
     */
    private updateCameraVelocity(camera: THREE.Camera): void {
        const v = this.m_cameraVelocity;
        if (v == null) return; // no temporal consumer → no velocity MRT
        const vp = v.scratch.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        if (!v.initialized) {
            // First frame (or first after a reset): zero velocity.
            v.previous.value.copy(vp);
            v.current.value.copy(vp);
            v.initialized = true;
        } else {
            v.previous.value.copy(v.current.value);
            v.current.value.copy(vp);
        }
    }

    /**
     * Supplies the camera's frame-to-frame GEO displacement to the velocity
     * MRT (see `ensureCameraVelocity`). Called by MapRenderingManager right
     * before `render`, with the same camera-world-position argument as
     * `updateFogLights` / `updateDecals`.
     *
     * @param cameraWorldPosition - The geo camera's world position this frame
     */
    updateCameraTranslation(cameraWorldPosition: THREE.Vector3): void {
        if (this.m_cameraVelocity == null) return; // no temporal consumer
        const prev = this.m_velocityPrevGeoCamera;
        if (prev === undefined) {
            // No previous frame yet: no displacement (zero velocity).
            this.m_velocityCameraDelta.set(0, 0, 0);
            this.m_velocityPrevGeoCamera = cameraWorldPosition.clone();
            return;
        }
        this.m_velocityCameraDelta.copy(cameraWorldPosition).sub(prev);
        prev.copy(cameraWorldPosition);
    }

    /** Clamps an FSR upscale ratio to what the scene pass can be sized at. */
    private clampFsrRatio(ratio: number): number {
        return Math.min(4, Math.max(1, ratio));
    }

    /**
     * Whether UE's dynamic resolution heuristic drives the FSR render scale:
     * FSR selected, the heuristic switched on, and a GPU that can time its
     * passes (see `gpuTimingAvailable`).
     */
    private fsrDynamicResolutionEnabled(): boolean {
        return (
            this.config.antialiasing === "fsr" &&
            this.config.fsr.dynamicResolution?.enabled === true &&
            this.config.fsr.dynamicResolution.frameTimeBudgetMs > 0 &&
            this.gpuTimingAvailable()
        );
    }

    /**
     * Mirrors `config.fsr.dynamicResolution` into the heuristic. Called from
     * the graph build and from `applyUniformParams`, so a settings edit takes
     * effect without a rebuild (the settings are plain numbers read per frame).
     * The fraction bounds double as ratio bounds: the FSR scene pass cannot
     * render ABOVE display resolution, so the max fraction is capped at 1.
     */
    private syncDynamicResolutionSettings(): void {
        const d = this.config.fsr.dynamicResolution;
        if (d == null) {
            return;
        }
        this.m_dynamicResolution.configure({
            frameTimeBudgetMs: d.frameTimeBudgetMs,
            targetedHeadRoom: d.targetedHeadRoom,
            minResolutionFraction: d.minResolutionFraction,
            maxResolutionFraction: Math.min(d.maxResolutionFraction, 1),
            historySize: d.historySize,
            frameWeightExponent: d.frameWeightExponent,
            minResolutionChangePeriod: d.minResolutionChangePeriod,
            increaseAmortizationFactor: d.increaseAmortizationFactor,
            changeThreshold: d.changeThreshold,
            maxConsecutiveOverBudgetFrameCount: d.maxConsecutiveOverBudgetFrameCount
        });
    }

    /**
     * Hands the heuristic the GPU cost measured for the previous frame(s) and
     * moves the scene pass to the resolution fraction it chose. Runs once per
     * frame, before anything renders — the same order as UE, which times the
     * frames it has already rendered and sizes the next one.
     *
     * Changing the fraction is `PassNode.setResolutionScale` only: the pass
     * sizes its render target on its next update, and the FSR node follows the
     * scene colour's new GPU size on its own (its per-frame size sync). No
     * graph rebuild, no shader recompile — UE resizes its targets the same
     * way between frames.
     */
    private updateDynamicResolution(): void {
        const pass = this.passNode;
        if (pass == null || !this.fsrDynamicResolutionEnabled()) {
            return;
        }
        const fraction = this.m_dynamicResolution.resolutionFraction;
        if (fraction !== this.m_dynamicResolutionScale) {
            this.m_dynamicResolutionScale = fraction;
            // Keep the scene-pass scale in sync with the heuristic between
            // rebuilds: single source of truth for every scene-grid consumer
            // (`m_aerialInputRtt`). The display-resolution ghost pass is not
            // moved by dynamic resolution (UE SeparateTranslucency 100%).
            this.m_scenePassScale = fraction;
            pass.setResolutionScale(fraction);
            // The aerial RTT shares the scene pass's pixel grid; both sides
            // size as floor(drawingBufferSize * scale), so they must move
            // together or the FSR input would see a resized color texture.
            if (this.m_aerialInputRtt != null) {
                this.m_aerialInputRtt.setResolutionScale(fraction);
            }
        }
    }

    /**
     * Decides the scene pass resolution for the frame in progress: hands the
     * heuristic the GPU cost of the frames already rendered and moves the pass
     * to the fraction it chose. Idempotent within a frame. The host calls it
     * before anything that must share the scene pass's pixel grid (the Nanite
     * view, see `getScenePassSize`); `render` calls it again right before the
     * pipeline renders, which is a no-op when the host already did.
     */
    prepareScenePassResolution(): void {
        if (this.m_scenePassResolutionPrepared) {
            return;
        }
        this.m_scenePassResolutionPrepared = true;
        // GPU frame-cost probe (render + FSR compute): runs for the whole FSR
        // lifetime so the readout has a number with dynamic resolution off,
        // and so the heuristic starts from a warmed window when it is on.
        if (this.config.antialiasing === "fsr" && this.gpuTimingAvailable()) {
            this.pollGpuFrameCost();
        }
        this.updateDynamicResolution();
    }

    /**
     * Pixel size of the scene pass render target for the frame in progress:
     * floor(drawing buffer × the pass's resolution scale), the rounding of
     * three's `PassNode.setSize`. Consumers that address the scene pass in
     * texels — the Nanite view (UE `FPackedView.ViewSizeAndInvSize`) — must
     * use this size, never the drawing buffer: with FSR the two differ. Call
     * `prepareScenePassResolution` first, or the size is the previous frame's
     * while the heuristic is moving the fraction.
     */
    getScenePassSize(target: THREE.Vector2): THREE.Vector2 {
        this.renderer.getDrawingBufferSize(target);
        // Same scale the pass was built with and last moved to (buildNodeGraph
        // / updateDynamicResolution).
        let scale = 1;
        if (this.passNode != null && this.config.antialiasing === "fsr") {
            scale = this.fsrDynamicResolutionEnabled()
                ? this.m_dynamicResolutionScale
                : 1 / this.clampFsrRatio(this.config.fsr.ratio);
        }
        target.x = Math.max(1, Math.floor(target.x * scale));
        target.y = Math.max(1, Math.floor(target.y * scale));
        return target;
    }

    /**
     * Whether the GPU can time its passes at all (`timestamp-query`). Without
     * it there is no honest frame cost to steer by: a frame INTERVAL is not
     * one under vsync (it is the refresh period whenever the GPU keeps up,
     * whatever the load), so the heuristic stays off rather than guess.
     */
    private gpuTimingAvailable(): boolean {
        return this.renderer.hasFeature?.("timestamp-query") === true;
    }

    /**
     * Hands the heuristic the GPU cost measured for the previous frame window
     * and requests the next readback when none is in flight. The readback is
     * asynchronous and never blocks a frame.
     *
     * Two accounting rules matter here, both verified against three r187:
     *
     *  - `renderer.resolveTimestampsAsync()` returns only the LAST frame's
     *    total (`WebGPUTimestampQueryPool` keeps a per-frame map and returns
     *    `framesDuration[last]`), while a single resolve drains EVERY pass of
     *    every frame rendered since the previous one. The per-frame cost is
     *    therefore `sum(pool.timestamps) / frames` — dividing the returned
     *    total by the frame count (as this probe first did) under-reports by
     *    the window length, and the heuristic then reads a 25 ms frame as
     *    3 ms and never lowers the resolution.
     *  - The FSR core submits its compute passes on its own command encoder
     *    (`device.createCommandEncoder`), outside three's backend, so the
     *    compute pool never sees them. Its vendored `GpuTimer` does; that sum
     *    is added per frame here, or the heuristic misses the entire upscaler
     *    cost at reduced resolutions.
     */
    private pollGpuFrameCost(): void {
        const probe = this.m_gpuFrameCost;
        const renderer = this.renderer;
        if (probe.pending) {
            return;
        }

        // Consume the previous window: it covered `windowFrames` rendered frames.
        if (probe.windowFrames > 0 && probe.windowMs > 0) {
            const perFrameMs = probe.windowMs / probe.windowFrames;
            probe.perFrameMs = perFrameMs;
            // Readout history: the median of the recent raw window costs. No
            // spike filter — a single GPU frame's passes can cost 5 or 18 ms
            // for the same workload depending on which RTT passes the drained
            // window happened to cover, and clamping high samples made the
            // readout disagree with what the heuristic was actually fed.
            probe.samples.push(perFrameMs);
            if (probe.samples.length > 16) probe.samples.shift();
            if (this.fsrDynamicResolutionEnabled()) {
                for (let i = 0; i < probe.windowFrames; i++) {
                    this.m_dynamicResolution.pushFrameTime(perFrameMs);
                }
            }
        }
        probe.windowMs = 0;
        probe.windowFrames = 0;

        const counted = probe.framesSinceReadback;
        if (counted <= 0) {
            return;
        }
        probe.framesSinceReadback = 0;
        probe.pending = true;

        const render = renderer.resolveTimestampsAsync("render");
        const compute = renderer.resolveTimestampsAsync("compute");
        void Promise.all([render, compute])
            .then(([renderLast, computeLast]) => {
                const fsrMs = (this.m_fsrNode?.gpuMs ?? 0) * counted;
                probe.windowMs =
                    this.timestampWindowMs(renderLast, "render") +
                    this.timestampWindowMs(computeLast, "compute") +
                    fsrMs;
                probe.windowFrames = counted;
            })
            .catch(() => {
                probe.windowMs = 0;
                probe.windowFrames = 0;
            })
            .finally(() => {
                probe.pending = false;
            });
    }

    /**
     * Cost of every pass drained by the last resolve, in ms. three's return
     * value is the last frame only; the pool's map holds the whole window.
     */
    private timestampWindowMs(last: unknown, type: "render" | "compute"): number {
        const pool = (
            this.renderer.backend as unknown as {
                timestampQueryPool?: Record<string, { timestamps?: Map<string, number> }>;
            }
        ).timestampQueryPool?.[type];
        let sum = 0;
        let count = 0;
        pool?.timestamps?.forEach(value => {
            sum += value;
            count++;
        });
        return count > 0 ? sum : Number(last) || 0;
    }

    /**
     * Forgets the dynamic resolution history and resumes at full resolution
     * (UE's `ResetInternal`, used there after a device loss or a hitch that
     * is not the frame's own cost). The heuristic starts over from UE's
     * initial state — full resolution, one frame of timing ignored — exactly
     * as on engine start.
     */
    resetDynamicResolution(): void {
        this.m_dynamicResolution.reset();
        this.m_dynamicResolutionScale = 1;
        // The next readback must not be split across the frames before it.
        this.m_gpuFrameCost.framesSinceReadback = 0;
        this.m_gpuFrameCost.windowMs = 0;
        this.m_gpuFrameCost.windowFrames = 0;
        this.m_gpuFrameCost.samples.length = 0;
        if (this.passNode != null && this.fsrDynamicResolutionEnabled()) {
            this.passNode.setResolutionScale(1);
        }
    }

    /**
     * Counts a submitted frame for the GPU cost probe. Called by
     * MapRenderingManager after every rendered frame; a no-op while the
     * heuristic is off.
     */
    countRenderedFrame(): void {
        if (this.config.antialiasing === "fsr" && this.gpuTimingAvailable()) {
            this.m_gpuFrameCost.framesSinceReadback++;
        }
    }

    /**
     * The measured GPU cost of one frame, in ms — render passes (three's
     * timestamp pool) plus the FSR core's compute passes. 0 until the first
     * readback lands. Diagnostics today, the dynamic-resolution input.
     */
    get frameGpuMs(): number {
        const samples = this.m_gpuFrameCost.samples;
        if (samples.length === 0) return 0;
        const sorted = samples.slice().sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)];
    }

    /**
     * The resolution fraction the dynamic resolution heuristic is rendering
     * at (1 = display resolution), for diagnostics. NaN while it is off.
     */
    get dynamicResolutionFraction(): number {
        return this.fsrDynamicResolutionEnabled() ? this.m_dynamicResolutionScale : Number.NaN;
    }

    /**
     * UE `EPrimaryScreenPercentageMethod::TemporalUpscale`: the primary view is
     * reconstructed from a lower-resolution scene pass by a temporal upscaler
     * (`fsrTemporalUpscale` — the only one here, and the only mode that scales
     * the scene pass, see `getScenePassSize`). At ratio 1 the two grids match
     * and the Nanite LOD-bias multiplier is exactly 1, so reporting "fsr" is
     * correct even at native resolution. Spatial-only modes (smaa / none) do
     * not compensate; `taa` keeps the pass at display resolution, which equals
     * UE's "TemporalUpscale at 100%" where the factor is 1 as well.
     */
    get isTemporalUpscaling(): boolean {
        return this.config.antialiasing === "fsr";
    }

    /**
     * Rewrite the fog-light uniform slots from the {@link fogLights} set.
     * Scene frame is the geo world frame translated by the camera's world
     * position (same convention as `MapAnchors.update`), but the fog shader
     * integrates in VIEW space — so the offset is additionally rotated by
     * the inverse of the render camera's world matrix (position-less RTE
     * rotation).
     */
    updateFogLights(
        cameraWorldPosition: THREE.Vector3,
        cameraWorldMatrixInverse: THREE.Matrix4
    ): void {
        const u = this.m_fogLightUniforms;
        if (u === undefined) return; // graph not built (effect never enabled)
        // The node reads the (created-once, reused-across-rebuilds) uniform
        // slots, so mirror the live config into them every frame — slider
        // changes go through config only.
        u.intensity.value = this.config.fogLight.intensity;
        u.density.value = this.config.fogLight.density;
        // UniformArrayNode keeps the ORIGINAL object array in `.array` (its
        // `.value` is the BufferNode's null!) and re-uploads it per render —
        // mutate the Vector3/Vector4 slots in place.
        const posArr = u.positions.array as THREE.Vector3[];
        const dataArr = u.data.array as THREE.Vector4[];
        let slot = 0;
        for (const [def, world] of this.fogLights) {
            if (slot >= FOG_LIGHT_CAPACITY) break;
            _fogLightOffset.set(
                world.x - cameraWorldPosition.x,
                world.y - cameraWorldPosition.y,
                world.z - cameraWorldPosition.z
            );
            _fogLightOffset.applyMatrix4(cameraWorldMatrixInverse);
            posArr[slot].set(_fogLightOffset.x, _fogLightOffset.y, _fogLightOffset.z);
            const visibility = def.visibility ?? 1;
            _fogLightColor.setHex(def.color);
            dataArr[slot].set(
                _fogLightColor.r * def.intensity * visibility,
                _fogLightColor.g * def.intensity * visibility,
                _fogLightColor.b * def.intensity * visibility,
                Math.max(def.radius, 1)
            );
            slot++;
        }
        u.count.value = slot;
    }

    private ensureDecalUniforms(capacity: number): IDecalUniforms {
        // Recreate only on a capacity-band change (the arrays' length is
        // baked into the shader); within a band the slots persist across
        // rebuilds, so texture swaps stay rebind-only.
        if (
            this.m_decalUniforms === undefined ||
            this.m_decalUniforms.textures.length !== capacity
        ) {
            this.m_decalUniforms = createDecalUniforms(capacity);
        }
        return this.m_decalUniforms;
    }

    /**
     * Rewrite the decal uniform slots from the {@link decals} registry. Same
     * camera-relative convention as {@link updateFogLights}: the scene frame
     * is the geo world frame translated by the camera's world position, and
     * the composite works in VIEW space, so the box center and orientation
     * axes are additionally rotated by the inverse of the render camera's
     * world matrix (position-less RTE rotation). The world-frame axes come
     * from the caller ({@link IDecalWorldFrame}) — on a globe projection
     * "down" is the local surface-normal direction, not world -Z.
     */
    updateDecals(
        cameraWorldPosition: THREE.Vector3,
        cameraWorldMatrixInverse: THREE.Matrix4
    ): void {
        const u = this.m_decalUniforms;
        if (u === undefined) return; // graph not built (effect never enabled)
        const capacity = u.textures.length;
        const centerArr = u.centers.array as THREE.Vector3[];
        const axArr = u.axesX.array as THREE.Vector3[];
        const ayArr = u.axesY.array as THREE.Vector3[];
        const azArr = u.axesZ.array as THREE.Vector3[];
        const extArr = u.extents.array as THREE.Vector3[];
        const tintArr = u.tintData.array as THREE.Vector4[];
        const paramArr = u.params.array as THREE.Vector4[];
        let slot = 0;
        for (const [def, frame] of this.decals) {
            if (slot >= capacity) break;
            // Scene frame → view space: subtract the geo camera position
            // (MapAnchor offset convention), then apply the RTE camera's
            // inverse world matrix (rotation only).
            _decalCenter.set(
                frame.position.x - cameraWorldPosition.x,
                frame.position.y - cameraWorldPosition.y,
                frame.position.z - cameraWorldPosition.z
            );
            _decalCenter.applyMatrix4(cameraWorldMatrixInverse);
            centerArr[slot].copy(_decalCenter);
            _decalAxisX.copy(frame.axisX).transformDirection(cameraWorldMatrixInverse);
            axArr[slot].copy(_decalAxisX);
            _decalAxisY.copy(frame.axisY).transformDirection(cameraWorldMatrixInverse);
            ayArr[slot].copy(_decalAxisY);
            azArr[slot].copy(frame.axisZ).transformDirection(cameraWorldMatrixInverse);
            extArr[slot].set(def.size[0], def.size[1], def.size[2]);
            const tint = _fogLightColor.setHex(def.tint ?? 0xffffff);
            tintArr[slot].set(tint.r, tint.g, tint.b, def.opacity ?? 1);
            paramArr[slot].set(def.emissive ?? 0, 0, def.fadeStart ?? 1000, def.fadeEnd ?? 4000);
            this.decalSlotDefs[slot] = def;
            slot++;
        }
        this.decalSlotDefs.length = slot;
        u.count.value = slot;
        // Copy the loaded textures into the persistent slots by slot index —
        // the SAME index order the loop above established, so a texture swap
        // (async load resolution) lands on the right decal without a rebuild.
        for (let i = 0; i < slot; i++) {
            const tex = this.decalTextures.get(this.decalSlotDefs[i]);
            if (tex !== undefined && u.textures[i].value !== tex) {
                u.textures[i].value = tex;
                this.onNeedsRender?.();
            }
        }
    }

    private aerialNode?: AerialPerspectiveNode;
    /**
     * Aerial-perspective RTT at the scene-pass resolution, used as the FSR
     * color input when both are enabled: it must render after the scene pass
     * and before the FSR dispatch, once per frame (see the FSR block).
     */
    private m_aerialInputRtt?: any;
    /** Display-resolution ghost layer RTT (FSR path only, post-upscaler). */
    private m_ghostLayerRtt?: any;
    private m_ghostAerialNode?: any;
    private m_ghostHeightFogNode?: any;
    private m_ghostLocalFogVolumesNode?: any;
    private m_ghostVolumetricFogCompositeNode?: any;
    private readonly m_ghostMixUniform = uniform(0.4);
    private readonly m_ghostFadeDistanceUniform = uniform(5);
    /** The scene pass's resolution scale of the current build (dynamic res or 1/ratio). */
    private m_scenePassScale = 1;
    private heightFogNode?: ReturnType<typeof heightFog>;
    /**
     * Volumetric froxel node of the current build (WebGPU only). Owned by the
     * graph: rebuilt on structural changes, disposed on teardown. Its uniform
     * bundle is fed every frame by AtmosphereSystem via onVolumetricFogFrame.
     */
    private m_vfogNode?: VolumetricFogNode;
    /** UE-front-most volumetric composite; owns the froxel dispatch. */
    private m_vfogCompositeNode?: VolumetricFogCompositeNode;
    /** Reversed-depth linearization uniforms for the froxel depth constraint. */
    private m_vfogDepthA?: ReturnType<typeof uniform>;
    private m_vfogDepthB?: ReturnType<typeof uniform>;
    private localFogVolumesNode?: ReturnType<typeof localFogVolumes>;
    private m_cloudNode?: CloudRenderNode;
    /**
     * Samples the cloud overlay for the composite after the temporal upscaler
     * (see `buildNodeGraph`). The cloud node ping-pongs its output buffers, so
     * the node stays in the graph and only its texture is reassigned on every
     * swap (`onTexturesSwapped`).
     */
    private m_cloudOverlayNode?: any;
    private readonly pendingCloudConfig?: Record<string, unknown>;
    /**
     * Called once the cloud render node finishes its async texture load and is
     * ready to accept config. AtmosphereSystem hooks this to push the persisted
     * cloud config (quality preset + overrides) that arrived before the node
     * existed.
     */
    onCloudNodeReady?: () => void;
    /**
     * Called when an async post-effect load (e.g. LUT texture) finished and
     * set {@link needsUpdate}. AtmosphereSystem wires this to
     * `mapView.update()` so the frame is actually scheduled on a static map.
     */
    onNeedsRender?: () => void;
    /**
     * Per-frame uniform feed for the volumetric fog compute kernels. Set by
     * AtmosphereSystem once the VRM exists: the froxel node's uniforms are
     * independent (compute does not refresh the atmosphere renderGroup), so
     * they must be written before `pipeline.render()` every frame. Receives
     * the render camera as well as this manager.
     */
    onVolumetricFogFrame?: (vrm: ViewRenderManager, camera: THREE.Camera) => void;
    /**
     * The analytic fog sky term, built by AtmosphereSystem from the SAME
     * atmosphere context the analytic passes use. Handed to the froxel node at
     * construction so both paths call one function; null keeps the standalone
     * SH fallback (bench page).
     */
    volumetricFogSkyLuminance?: FogSkyLuminanceCallback | null;
    /**
     * Set when the graph was built before three's CSM node had its cascade
     * lights (they are created by the first shadow pass). The aerial
     * perspective shadow-length node would then compile to a constant zero
     * forever, so the next frame rebuilds the graph once the cascades exist.
     */
    private m_waitingForCsmCascades = false;
    private taaNode?: TemporalAntialiasNode;
    private ssrNode?: SSRNode;
    /**
     * Local exposure node of the CURRENT graph build (UE Lens → Local
     * Exposure). Recreated per rebuild like the SSR node; its post-process
     * settings are uniforms, so `applyUniformParams` retunes it in place.
     */
    private m_localExposureNode?: LocalExposureNode;
    /**
     * FSR3-shaped temporal upscale node of the CURRENT graph build (vendored
     * pmndrs/upscaler core; see effects/fsr/). Recreated per rebuild;
     * beginFrame/endFrame drive the jitter and the per-frame dispatch lands
     * inside the graph (updateBefore).
     */
    m_fsrNode?: import("./effects/fsr/FsrTemporalUpscaleNode").FsrTemporalUpscaleNode;
    /**
     * Optional VSM main-view depth pre-pass (T2a). Installed by
     * `MapRenderingManager.setVirtualShadowMapDepthPrepass`; when undefined the
     * per-frame call below is a no-op (default off = zero behavior change).
     */
    vsmDepthPrepass?: VsmDepthPrepass;
    /**
     * UE's dynamic resolution heuristic (r.DynamicRes.*). Persistent across
     * graph rebuilds like the velocity uniforms: its frame-time history must
     * span rebuilds, or every rebuild would restart it at full resolution.
     */
    private readonly m_dynamicResolution = new DynamicResolutionHeuristic();
    /** The scene-pass resolution scale the heuristic last applied. */
    private m_dynamicResolutionScale = 1;
    /** The frame in progress already had its scene pass resolution decided. */
    private m_scenePassResolutionPrepared = false;
    /**
     * GPU frame-cost probe for the heuristic (UE's
     * `TotalFrameGPUBusyTimeMs`). WebGPU timestamp queries time every render
     * and compute pass; the sums are read back asynchronously, at most one
     * readback in flight, and never block a frame.
     */
    private readonly m_gpuFrameCost = {
        /** A readback was issued and has not resolved yet. */
        pending: false,
        /** GPU cost of the whole window the last readback covered, in ms. */
        windowMs: 0,
        /** Frames that window covered (the resolve drains all of them at once). */
        windowFrames: 0,
        /** Window cost normalised per frame — what the heuristic is fed. */
        perFrameMs: 0,
        /** Recent per-frame costs for the readout (median; no spike filter). */
        samples: [] as number[],
        /** Frames submitted since the last readback was issued. */
        framesSinceReadback: 0
    };
    /** SSAO node of the CURRENT graph build (see config.ssao; recreated per rebuild). */
    private ssaoNode?: SSAONode;
    /**
     * Dedicated render target baking (AO × distance fade) for the material
     * side of the SSAO application. Owned by the VRM and created once —
     * SSAO node rebuilds only rewire the CONTENT node, so the texture object
     * materials sample is stable across rebuilds and toggles (no destroyed
     * texture submits, no bind-group churn).
     *
     * Why a fixed texture with a content switch instead of swapping
     * `ssaoFactorTextureNode.value` between the placeholder and the live
     * target: the value swap rebinds neither reliably nor at all — in r187 a
     * static scene never refreshes the material bind groups after the swap,
     * so materials kept sampling the neutral white placeholder while the new
     * target already rendered real AO (measured: target readback all-black,
     * pixel delta ON/OFF ≈ noise). Rendering INTO one texture and switching
     * its content via the `m_ssaoIblOn` uniform (AO chain × on + (1-on)) is
     * binding-free: ON → the target holds the AO factor, OFF/post → it
     * holds neutral white and every material's multiply is a no-op.
     */
    private m_ssaoIblTarget?: THREE.RenderTarget;
    /** Content switch of the IBL factor target: 1 = bake the AO chain, 0 = neutral white. */
    private readonly m_ssaoIblOn = uniform(0);
    private readonly m_ssaoIblMaterial = new THREE.NodeMaterial();
    private readonly m_ssaoIblQuad = new THREE.QuadMesh(this.m_ssaoIblMaterial);
    // (typed loose — file is @ts-nocheck)
    private m_ssaoIblRendererState?: any;
    /**
     * Retired SSAO nodes awaiting disposal. Since the universal IBL
     * application, materials sample the SSAO render target directly: a node
     * replaced during a rebuild may still be referenced by submits that were
     * encoded before the replacement and flush asynchronously — destroying
     * it immediately fails those submits ("Destroyed texture ... used in a
     * submit", thousands per slider drag). Parked nodes are disposed only
     * after a delay well beyond any in-flight window.
     */
    private m_ssaoGraveyard: { node: SSAONode; at: number }[] = [];
    private m_ssaoGraveyardTimer?: ReturnType<typeof setInterval>;
    /** Distance-fade uniform slots of the current SSAO composite (with ssaoNode). */
    private m_ssaoFadeStart?: ReturnType<typeof uniform<"float">>;
    private m_ssaoFadeEnd?: ReturnType<typeof uniform<"float">>;
    /**
     * Bloom pass of the CURRENT graph build. The node itself is rebuilt with
     * the graph, but strength/radius/threshold are uniforms — the handle lets
     * `applyUniformParams` push theme edits without a rebuild (a rebuilt
     * graph would dispose the pipeline and recompile every shader).
     */
    private m_bloomNode?: BloomNode;
    /** Uniform slots reused across graph rebuilds (see applyUniformParams). */
    private readonly m_vignetteUniforms = createVignetteUniforms();
    private readonly m_colorGradingUniforms = createColorGradingUniforms();
    private readonly m_sharpenUniforms = createSharpenUniforms();
    /**
     * Screen-space shadow slots. `sunDirection` is written per frame by
     * AtmosphereSystem (the atmosphere context's ECEF sun direction);
     * `screenRayLengthMultiplier` and `frameIndexMod8` per rendered frame by
     * `render`; the rest mirror `config.screenSpaceShadow`.
     */
    readonly screenSpaceShadowUniforms = createScreenSpaceShadowUniforms();
    /** Rendered-frame counter feeding the contact shadow's dither (UE `FrameIndex`). */
    private m_screenSpaceShadowFrame = 0;

    // Auto exposure (UE histogram eye adaptation): the luminance tap RTT is
    // unconditional in the graph (~16 texels); `enabled` gates the async
    // readback (250 ms throttle) and the per-frame exposure adaptation.
    private autoExposureLumNode: any = null;
    private autoExposureRT: any = null;
    autoExposureBase: number = 3;
    private m_aeAdapter = new AutoExposureAdapter();
    private m_aeTargetExposure: number | null = null;
    private m_aeReadbackInFlight = false;
    private m_aeLastReadbackAt = -Infinity;
    private m_aeLastAdaptAt = -Infinity;
    private m_aeWarned = false;
    /**
     * 1×1 white placeholder the factor node falls back to while SSAO has never
     * been enabled: every material's IBL multiply is then a no-op.
     *
     * MUST be declared before {@link ssaoFactorTextureNode}: class fields
     * initialise in declaration order, and `texture(undefined, …)` does not
     * throw — three hands back its all-zero `EmptyTexture`. Together with the
     * missing upload flag this silently zeroed every lit material's
     * image-based lighting while SSAO was off (terrain, buildings and glTF
     * lost their sky indirect light from 2026-11-27 until 2026-11-29).
     */
    private readonly m_ssaoPlaceholderTexture = createWhitePlaceholder();
    /**
     * STABLE TextureNode consumed by AO-aware materials
     * (AoStandardMaterial.aoFactorNode): the white placeholder until the SSAO
     * node exists, then `.value` is the persistent IBL factor target across
     * graph rebuilds (see {@link m_ssaoIblTarget}).
     */
    // EXPLICIT screenUV: without it the node is created uv-less (updateMatrix
    // = true) and, once multiplied into the IBL inside the radiance context,
    // inherits that context's getUV — a vec3 direction — which
    // getTransformedUV turns into vec3(vec3uv, 1): four components into
    // vec3(), failing every lighting graph build (6 errors per boot).
    // screenUV is also the CORRECT uv for a screen-space AO factor.
    readonly ssaoFactorTextureNode = texture(this.m_ssaoPlaceholderTexture, screenUV);
    private _smaaNode?: ReturnType<typeof smaa>;
    private readonly scene?: THREE.Scene;
    private camera?: THREE.Camera;
    bloomObjects = new Set<THREE.Object3D>();
    bloomIgnoreObjects = new Set<THREE.Object3D>();
    /**
     * Fog lights feeding the halo pass, keyed by def (re-adding a def moves
     * it) with the def's geo position projected to the world frame once on
     * add — the per-frame upload must not redo the projection.
     */
    fogLights = new Map<IFogLightDef, THREE.Vector3>();
    /**
     * Decals registered for the projected-decal composite (see IDecalDef),
     * keyed by def with the def's geo placement projected to the world frame
     * incl. box axes (filled by MapRenderingManager.addDecal, fogLight
     * convention).
     */
    decals = new Map<IDecalDef, IDecalWorldFrame>();
    /** Loaded decal textures by def (async loads land here). */
    decalTextures = new Map<IDecalDef, THREE.Texture>();
    /** Def per live uniform slot, refreshed by updateDecals. */
    private decalSlotDefs: IDecalDef[] = [];
    /** 贴花层 RTT（诊断/对账读回；每图谱重建换实例——用前先取）。 */
    get decalLayerTarget(): THREE.RenderTarget | undefined {
        return this.m_decalLayerNode?.renderTarget ?? undefined;
    }
    /** Persistent decal uniform slots; reused across graph rebuilds. */
    private m_decalUniforms?: IDecalUniforms;
    /** Decal layer RTT of the CURRENT graph build (recreated per rebuild). */
    private m_decalLayerNode?: ReturnType<typeof renderTargetRTT>;
    /** Persistent fog-light uniform slots; reused across graph rebuilds. */
    private m_fogLightUniforms?: IFogLightUniforms;
    /**
     * Objects registered for the selective outline (populated via
     * `MapRenderingManager.addOutlineObject`, tagged with `OUTLINE_LAYER_BIT`).
     * The outline mask pass only exists while this set is non-empty; it
     * renders ONLY these objects into a fresh depth buffer, whose "depth < 1"
     * footprint is the FULL silhouette (occluded parts included) that
     * `vrm/effects/outline` dilates.
     */
    outlineObjects = new Set<THREE.Object3D>();
    translucentLayerEffect?: TranslucentLayerEffect;

    /** Register a post-process material (UE AddPostProcessMaterial, dedup by identity). */
    addPostProcessMaterial(material: PostProcessMaterial): void {
        if (this.postProcessMaterials.includes(material)) return;
        this.postProcessMaterials.push(material);
        this.needsUpdate = true;
    }

    /** Unregister a post-process material. */
    removePostProcessMaterial(material: PostProcessMaterial): void {
        const index = this.postProcessMaterials.indexOf(material);
        if (index === -1) return;
        this.postProcessMaterials.splice(index, 1);
        this.needsUpdate = true;
    }

    /**
     * Create or drop the UE CustomDepth pass for this graph build
     * (`bHasCustomDepthPrimitives` gating, `CustomDepthRendering.cpp:216-288`).
     * The pass shares the scene pass's camera, jitter and (with FSR) pixel
     * grid so CustomDepth matches SceneDepthZ extent (`SceneTextures.cpp:505-507,545`).
     */
    private renderCustomDepthPass(
        scene: THREE.Scene,
        camera: THREE.Camera,
        samples: number,
        active: boolean,
        resolutionScale: number
    ): void {
        this.customDepthPass?.dispose();
        this.customDepthPass = undefined;
        if (!active || this.translucentLayerEffect == null) return;

        const buildingLayers = new THREE.Layers();
        buildingLayers.set(TRANSLUCENT_LAYER_BIT);
        const ghostMode =
            this.translucentLayerEffect.highlightColor == null ? "sceneColor" : "depth";
        this.customDepthPass = new CustomDepthPass(scene, camera, {
            layers: buildingLayers,
            samples,
            resolutionScale,
            mode: ghostMode
        });
    }

    /** Release the display-resolution ghost layer and its private fog nodes. */
    private disposeGhostLayerNodes(): void {
        this.m_ghostLayerRtt?.dispose();
        this.m_ghostLayerRtt = undefined;
        this.m_ghostHeightFogNode?.dispose();
        this.m_ghostHeightFogNode = undefined;
        this.m_ghostLocalFogVolumesNode?.dispose();
        this.m_ghostLocalFogVolumesNode = undefined;
        this.m_ghostVolumetricFogCompositeNode?.dispose();
        this.m_ghostVolumetricFogCompositeNode = undefined;
        this.m_ghostAerialNode = undefined;
    }

    /**
     * Apply the UE post-process material chain at `location`, fused into one
     * expression (no extra render target).
     */
    private applyPostProcessMaterials(
        location: PostProcessMaterialLocationValue,
        sceneColor: THREE.Node<"vec4">,
        sceneTextures: SceneTextures
    ): { node: THREE.Node<"vec4">; changed: boolean } {
        const chain = getPostProcessMaterialChain(this.postProcessMaterials, location);
        return applyPostProcessMaterialChain(chain, sceneColor, sceneTextures);
    }

    csmShadowNode?: CascadedShadowMapsNode;
    exposure = uniform(3);

    gpuPicking: boolean = false;

    /**
     * The camera-relative camera the pass actually renders with (positioned
     * at the origin) — the pose that produced the pickDepth contents. GPU
     * depth must be unprojected with THIS camera, not MapView's geo-world
     * camera (the two frames are ~Earth-radius apart).
     */
    get renderCamera(): THREE.Camera | undefined {
        return this.camera;
    }

    private mrtKeys: string[] = ["output"];
    private pickDepthTexIndex: number = -1;
    private readonly lastCameraPos: THREE.Vector3 = new THREE.Vector3();
    private readonly lastCameraDir: THREE.Vector3 = new THREE.Vector3();
    private readonly tmpDir: THREE.Vector3 = new THREE.Vector3();

    /** Screen-center depth, auto-refreshed on camera motion (updateLookAtSettings). */
    private centerSlot: DepthSlot = createDepthSlot();
    /** Depth of the last non-center pixel queried through {@link readDepth}. */
    private querySlot: DepthSlot = createDepthSlot();

    /** Dense pickId assignment: rendered object → id (weak — no retention). */
    private readonly gpuPickIds = new WeakMap<THREE.Object3D, number>();
    /** Dense pickId → rendered object (validated for scene connectivity). */
    private readonly gpuPickRegistry = new Map<number, THREE.Object3D>();
    private nextGpuPickId = 1;
    /** Scene root for connectivity validation of registry entries. */
    private pickSceneRoot: THREE.Object3D | null = null;

    /**
     * Resolves a pickId (decoded from the pickDepth MRT) to the object that
     * was rendered with it. Entries whose object has left the scene graph
     * since (unloaded tile) are pruned here.
     */
    getPickedObject(pickId: number): THREE.Object3D | undefined {
        if (pickId <= 0) return undefined;
        const object = this.gpuPickRegistry.get(pickId);
        if (object === undefined) return undefined;
        let root: THREE.Object3D | null = object;
        while (root !== null && root.parent !== null) root = root.parent;
        if (root !== this.pickSceneRoot) {
            this.gpuPickRegistry.delete(pickId);
            this.gpuPickIds.delete(object);
            return undefined;
        }
        return object;
    }

    get aerialPerspectiveNode(): AerialPerspectiveNode | undefined {
        return this.aerialNode;
    }

    /** The live froxel node, undefined on WebGL / when volumetric fog is off. */
    get volumetricFogNode(): VolumetricFogNode | undefined {
        return this.m_vfogNode;
    }

    /** Reversed-depth linearization uniforms consumed by the froxel kernels. */
    get volumetricFogDepthUniforms():
        | { a: ReturnType<typeof uniform>; b: ReturnType<typeof uniform> }
        | undefined {
        if (this.m_vfogDepthA == null || this.m_vfogDepthB == null) return undefined;
        return { a: this.m_vfogDepthA, b: this.m_vfogDepthB };
    }

    get cloudNode(): CloudRenderNode | undefined {
        return this.m_cloudNode;
    }

    constructor(private readonly renderer: Renderer) {
        // Engine-wide material-mode SSAO: route the stable factor node into
        // AoStandardMaterial's NATIVE aoNode channel (three's
        // setupAmbientOcclusion → context.ambientOcclusion → multiplied onto
        // the indirect sky/IBL terms by PhysicalLightingModel). One static
        // assignment covers every AoStandardMaterial created afterwards —
        // glTF loaders included — with zero per-material wiring. In post
        // mode the factor texture stays the neutral white placeholder, so
        // the ambient multiply is a no-op and the two apply modes never
        // double-darken.
        AoStandardMaterial.globalAoNode = this.ssaoFactorTextureNode.r;
    }

    /**
     * Auto exposure (UE histogram eye adaptation): kick the async luminance
     * readback on the 250 ms throttle and advance the per-frame adaptation,
     * then drive the exposure uniform (base manual exposure × adapted scale).
     * GPU → CPU transfer is async and throttled; the adaptation itself is
     * O(1) per frame on the main thread.
     */
    private updateAutoExposure(): void {
        const ae = this.config.autoExposure;
        if (ae?.enabled !== true) return;

        // Resolve the RT from the CURRENT tap node every call: VRM rebuilds
        // recreate the node (and its render target), so a build-time captured
        // handle would go stale.
        const lumNode = this.autoExposureLumNode;
        const rt = lumNode ? lumNode.renderTarget : null;
        if (rt == null || typeof rt.width !== "number") return;

        const now = performance.now();
        const dtSeconds =
            this.m_aeLastAdaptAt === -Infinity
                ? 1 / 60
                : Math.min(0.1, (now - this.m_aeLastAdaptAt) / 1000);
        this.m_aeLastAdaptAt = now;

        // 首次启用 / 图谱重建后，RTT 纹理要等第一次 RenderTargetNode.updateBefore 落地才有
        // GPU 侧描述符（backend.get(texture).textureDescriptorGPU）；提前读回会在
        // copyTextureToBuffer 里抛 "reading 'format'"，白白吃掉一次 250ms 节拍并打出
        // "adaptation paused" 的误导警告（重试本会自愈）。就绪前直接跳过本拍。
        const aeTexture =
            lumNode != null && lumNode.renderTarget != null
                ? lumNode.renderTarget.textures[0]
                : null;
        const aeTextureReady =
            aeTexture != null &&
            (
                this.renderer as unknown as {
                    backend?: { get(texture: unknown): { textureDescriptorGPU?: object } };
                }
            ).backend?.get(aeTexture)?.textureDescriptorGPU != null;

        if (
            aeTextureReady &&
            this.m_aeReadbackInFlight === false &&
            now - this.m_aeLastReadbackAt > 250
        ) {
            this.m_aeLastReadbackAt = now;
            this.m_aeReadbackInFlight = true;
            void this.renderer
                .readRenderTargetPixelsAsync(rt, 0, 0, rt.width, rt.height)
                .then((pixels: Uint16Array) => {
                    const luminances = decodeHalfFloats(pixels.subarray(0, rt.width * rt.height));
                    const params: IAutoExposureParams = this.config.autoExposure;
                    const target = computeTargetExposure(luminances, params);
                    if (this.m_aeAdapter.hasFirstMeasurement === false) {
                        this.m_aeAdapter.snap(target);
                    }
                    this.m_aeTargetExposure = target;
                })
                .catch((error: unknown) => {
                    if (this.m_aeWarned === false) {
                        this.m_aeWarned = true;
                        // eslint-disable-next-line no-console
                        console.warn(
                            "ViewRenderManager: auto-exposure readback failed; exposure adaptation paused.",
                            error
                        );
                    }
                })
                .finally(() => {
                    this.m_aeReadbackInFlight = false;
                });
        }

        if (this.m_aeTargetExposure != null) {
            const params: IAutoExposureParams = this.config.autoExposure;
            const smoothed = this.m_aeAdapter.adapt(this.m_aeTargetExposure, dtSeconds, params);
            // Applied scale = key / smoothedExposure (UE: MiddleGreyExposureCompensation
            // × SmoothedExposureScale), composed with the manual exposure.
            const scale = (ae.key ?? 1) / Math.max(smoothed, 1e-4);
            this.exposure.value = this.autoExposureBase * scale;
        }
    }

    /**
     * Local exposure's per-frame eye-adaptation inputs (FEyeAdaptationData):
     * GlobalExposure is the multiplier the tone mapper applies to the scene
     * color, and the middle-grey reference is the exposure compensation
     * *target* (with auto exposure the smoothed exposure alone changes frame
     * to frame and must not move the middle grey).
     *
     * The local-exposure factor only sees `log2(GlobalExposure / MC)`, so
     * mode-specific tone-curve gains (agx-punchy's internal ×1.5) cancel and
     * are deliberately left out of both.
     */
    private updateLocalExposure(): void {
        const node = this.m_localExposureNode;
        if (node == null) return;
        const ae = this.config.autoExposure;
        const globalExposure = this.exposure.value;
        // UE manual exposure keeps the middle grey at the calibrated display
        // level (the theme's exposure is that calibration); with eye
        // adaptation the pivot follows the adaptation target (base × key).
        const middleGreyExposure =
            ae?.enabled === true ? this.autoExposureBase * (ae.key ?? 1) : this.exposure.value;
        node.setExposure(globalExposure, middleGreyExposure);
        node.setHistogram(ae?.histogramLogMin ?? -8, ae?.histogramLogMax ?? 4);
    }

    private buildNodeGraph(scene: THREE.Scene, camera: THREE.Camera): void {
        this.pipeline?.dispose();
        this.camera = camera;
        this.pickSceneRoot = scene;

        const taaEnabled = this.config.antialiasing === "taa";
        const bloomEnabled = this.config.bloom.enabled;
        const ssrEnabled = this.config.ssr.enabled;
        const ssaoEnabled = this.config.ssao.enabled;
        // Projected decals composite (effects/decal): reconstructs positions
        // from the scene depth, so like every depth consumer it forces
        // single-sampled scene passes (see sceneSamples below).
        const decalsEnabled = this.config.decals.enabled;
        const outlineEnabled =
            this.config.outline.enabled &&
            (this.outlineObjects.size > 0 || this.config.outline.keepPassAlive === true);
        // Outline only needs single-sampled scene passes when its compositing
        // actually reads the main scene depth (occlusion test: xray off, or a
        // hiddenColor is set). Plain xray without hiddenColor never taps the
        // scene depth — the silhouette comes from the dedicated mask pass —
        // so the main scene pass keeps its geometric MSAA in that mode.
        const outlineNeedsSceneDepth =
            outlineEnabled &&
            (!this.config.outline.xray || this.config.outline.hiddenColor != null);
        const aerialEnabled = this.config.aerialPerspective.enabled;
        // UE bHasCustomDepthPrimitives: the CustomDepth pass is created only
        // while registered primitives are flagged. It reads CustomDepth against
        // the scene depth, so like every depth consumer it needs single-sampled
        // scene passes (see sceneSamples below).
        const customDepthActive =
            this.translucentLayerEffect != null && this.translucentLayerEffect.hasObjects;
        const hasCSM = this.csmShadowNode != null;
        // three populates CSMShadowNode.lights during the first shadow pass
        // (`_init`), which can happen after this post-processing graph is
        // built. shadowLength() compiles to a constant zero when there are no
        // cascades, so treat that as "not ready" and rebuild after the pass.
        const hasCsmCascades = (this.csmShadowNode?.lights.length ?? 0) > 0;
        // God rays (the epipolar shadow-length chain) are skipped on the WebGL
        // backend: the chain reads its intermediate textures through
        // .load(screenCoordinate) patterns that resolve to all zeros there,
        // corrupting the aerial transmittance (dashed slice artifacts and
        // terrain fading to bare inscatter). Shadow maps themselves are
        // unaffected — only the god-ray effect is dropped.
        const webglBackend =
            (this.renderer as { backend?: { isWebGPUBackend?: boolean } } | undefined)?.backend
                ?.isWebGPUBackend !== true;
        const hasGodRays = hasCSM && !webglBackend && hasCsmCascades;
        // The height-fog shadow carve consumes the cascade maps the same way
        // the god-ray chain does — hold its node back until they have rendered.
        const heightFogWantsCascades =
            this.config.heightFog?.enabled === true && this.config.heightFog?.shadows !== false;
        const vfogWantsCascades =
            this.config.volumetricFog?.enabled === true && !webglBackend;
        this.m_waitingForCsmCascades =
            hasCSM &&
            !webglBackend &&
            (aerialEnabled || heightFogWantsCascades || vfogWantsCascades) &&
            !hasCsmCascades;

        const WORLD_TO_UNIT = 0.001;

        const mrtEntries: Record<string, unknown> = { output };
        // TAA velocity source. The per-object velocity NODES (the atmosphere
        // package's highpVelocity AND three r187's official `velocity`) both
        // desync from per-object uniform uploads in the batched tile scene:
        // with a completely static camera the velocity MRT fills with
        // cross-object garbage (uniform ~0.6 NDC — reproducible by rendering
        // the velocity texture to screen), the TAA then rejects its history
        // every frame and the output degenerates to the raw jittered sample
        // (whole-image jitter on a static map). So the entry is uniform-based
        // (`ensureCameraVelocity`): FRAME-scoped current/previous
        // view-projection pairs for the camera motion, plus a per-object
        // previous modelMatrix swapped per draw from
        // `m_objectVelocityState` (OBJECT stage — the proven `uPickId`
        // pattern) that folds self-moving models into the reprojection while
        // static geometry measures exactly zero at rest.
        if (taaEnabled || this.config.antialiasing === "fsr") {
            mrtEntries.velocity = this.ensureCameraVelocity();
        }
        if (bloomEnabled) mrtEntries.bloomIntensity = float(0);
        if (ssrEnabled) {
            // SSR reflectivity mask: default vec4(0) = NOT reflective (the
            // raymarch skips pixels with reflectivity < 0.01). Tagged
            // materials override this entry through their own mrtNode (see
            // MapRenderingManager.addReflectiveObject).
            mrtEntries.ssrData = vec4(0);
        }
        if (ssaoEnabled) {
            // View-space normals for the SSAO disk sampling. The pass render
            // target is HalfFloat, so negative components survive unclamped
            // (same reason viewZUnit can store negative view z). Materials
            // with their own mrtNode keep this entry: three merges the
            // renderer-level and material-level MRTs by name (mrt.merge).
            mrtEntries.normal = normalView;
        }
        if (aerialEnabled && hasGodRays) {
            mrtEntries.viewZUnit = positionView.z.mul(WORLD_TO_UNIT);
        }
        if (this.gpuPicking) {
            // pickDepth MRT packs depth AND identity:
            //   R = 1/w (view depth) — zeroed for non-scene draws (background)
            //   G/B = dense pickId split into two 11-bit halves (half-float
            //         channels hold integers exactly only up to 2048)
            // Decode: pickId = G + B * 2048.
            //
            // The pickId is a dense id assigned by the renderer itself at
            // draw time (uniform with NodeUpdateType.OBJECT runs once per
            // rendered object, frame.object is that object) — every mesh
            // drawn through this pass is automatically identifiable, no
            // cooperation from data sources or loaders required.
            //
            // Objects OUTSIDE the pick scene graph draw with pickId 0 → miss.
            // That covers three's background sphere (scene.backgroundNode —
            // the sky AND the atmosphere's ground shading, which is shader
            // color on that sphere, never geometry) plus any manually
            // injected fullscreen quad. Connectivity is re-checked every draw
            // because the positionView length test below cannot detect the
            // background: three reconstructs fragment-stage positionView from
            // clip space when the material has a vertexNode, and the
            // background material forces clip z to the far plane, so its
            // |positionView| is the far-plane distance, not the unit-sphere
            // radius — isSky never fires there and the background would
            // otherwise leak a garbage near-camera depth past the pickId>0
            // gate of readDepth/readDepthAsync.
            const self = this;
            const uPickId = uniform(0).onUpdate(function (frame: any) {
                const object: THREE.Object3D = frame.object;
                // Same connectivity rule as getPickedObject: only descendants
                // of the picked scene root are identifiable. The background
                // mesh (never parented into the scene) reads 0 → every gated
                // consumer sees a definitive miss and falls back to CPU.
                let root: THREE.Object3D | null = object;
                while (root !== null && root.parent !== null) root = root.parent;
                if (root !== self.pickSceneRoot) {
                    this.value = 0;
                    return;
                }
                let id = self.gpuPickIds.get(object);
                if (id === undefined) {
                    id = self.nextGpuPickId++;
                    self.gpuPickIds.set(object, id);
                    self.gpuPickRegistry.set(id, object);
                }
                this.value = id;
            }, NodeUpdateType.OBJECT);
            const clipPos = cameraProjectionMatrix.mul(positionView);
            // Non-scene draws (pickId 0) also zero R, so a consumer reading
            // depth WITHOUT the pickId gate sees invW <= 0 → miss instead of
            // the background sphere's bogus ~1m-from-camera depth.
            const invW = select(uPickId.lessThan(float(0.5)), float(0), float(1).div(clipPos.w));
            const isSky = positionView.length().lessThan(1.5);
            const idLo = select(isSky, float(0), mod(uPickId, float(2048)));
            const idHi = select(isSky, float(0), floor(uPickId.div(float(2048))));
            mrtEntries.pickDepth = vec4(invW, idLo, idHi, float(1));
        }

        this.mrtKeys = Object.keys(mrtEntries);

        // Scene pass sample count: follow renderer.samples (MSAA) so every
        // pass render target stays in the same pipeline-cache bucket — the
        // r185 WebGPUBackend.getRenderCacheKey includes the context sample
        // count, and a diverging RT would split the cache. EXCEPTION: the
        // WebGPU backend has no depth resolve, so a multisampled depth
        // attachment can be neither copied nor sampled; every depth-consuming
        // feature (TAA history copy, SSR depth raymarch, outline depth
        // morphology) forces single-sampled scene passes. TAA provides its
        // own AA, so nothing is lost in that mode.
        const fsrEnabled = this.config.antialiasing === "fsr";
        const sceneSamples =
            this.config.antialiasing === "taa" ||
            fsrEnabled ||
            ssrEnabled ||
            ssaoEnabled ||
            decalsEnabled ||
            (outlineEnabled && outlineNeedsSceneDepth) ||
            customDepthActive
                ? 0
                : this.renderer.samples;
        // Depth format note for the fsr mode: the FSR core loads depth with
        // textureLoad, which needs depth32float. No custom depth texture is
        // needed — PassNode.setup already forces FloatType on the pass depth
        // whenever the renderer uses a reversed depth buffer, so the fsr pass
        // is built exactly like every other mode's.
        this.passNode =
            Object.keys(mrtEntries).length > 1
                ? pass(scene, camera, { samples: sceneSamples }).setMRT(mrt(mrtEntries))
                : pass(scene, camera, { samples: sceneSamples });
        // FSR renders the scene below display resolution; the pass node
        // scales its internal render target while every downstream consumer
        // samples by UV. The scale is the reciprocal of the upscale ratio,
        // which matches the core's `getPassRenderResolution` floor rounding
        // exactly. With dynamic resolution on, the heuristic owns it from
        // the next frame on (see `updateDynamicResolution`); the first frame
        // starts at the scale it last settled on.
        if (fsrEnabled) {
            const scale = this.fsrDynamicResolutionEnabled()
                ? this.m_dynamicResolutionScale
                : 1 / this.clampFsrRatio(this.config.fsr.ratio);
            this.m_scenePassScale = scale;
            this.passNode.setResolutionScale(scale);
        }

        const colorNode = this.passNode.getTextureNode("output");
        const depthNode = this.passNode.getTextureNode("depth");

        // UE CustomDepth / own-material second pass + post-process material
        // chain: evaluated at SceneColorBeforeFog on the scene pass pixel grid,
        // before aerial/fog, tone mapping and any upscaling.
        this.renderCustomDepthPass(
            scene,
            camera,
            sceneSamples,
            customDepthActive,
            fsrEnabled && !webglBackend && this.translucentLayerEffect?.highlightColor != null
                ? this.m_scenePassScale
                : 1
        );
        const sceneTextures: SceneTextures = {
            sceneDepth: depthNode,
            customDepth: this.customDepthPass?.depthTexture,
            customDepthColor: this.customDepthPass?.colorTexture,
            webgl: webglBackend
        };

        // Volumetric fog (UE froxel grid): WebGPU only, same gate as
        // localExposure / FSR. The node is a pass-through whose updateBefore
        // dispatches the three compute kernels before the consuming height-fog
        // pass draws (the cloud node uses the same three trick). The depth
        // constraint needs the scene depth TEXTURE node (not scenePassLoad,
        // which is the fragment-side accessor) plus the camera-derived
        // reversed-depth linearization pair fed in render().
        this.m_vfogCompositeNode?.dispose();
        this.m_vfogCompositeNode = undefined;
        this.m_vfogNode?.dispose();
        this.m_vfogNode = undefined;
        if (this.config.volumetricFog?.enabled === true && !webglBackend) {
            const depthA = (this.m_vfogDepthA ??= uniform(0).onUpdate(function () {
                return this.value;
            }, NodeUpdateType.FRAME));
            const depthB = (this.m_vfogDepthB ??= uniform(0).onUpdate(function () {
                return this.value;
            }, NodeUpdateType.FRAME));
            // M2b: feed the real CSM once its cascades have rendered (the same
            // wait-and-rebuild gate the analytic fog uses). The kernel copies
            // each cascade depth into a non-compare texture before its compute
            // dispatch, because a comparison sampler is fragment-only in TSL.
            this.m_vfogNode = volumetricFog({
                config: {
                    gridPixelSize: this.config.volumetricFog.gridPixelSize ?? 16,
                    gridSizeZ: this.config.volumetricFog.gridSizeZ ?? 64,
                    // Structural (already in the rebuild fingerprint): the
                    // kernel bakes the sample count of the filtered lookup.
                    filteringQuality: this.config.volumetricFog.filteringQuality ?? 0,
                    // Structural compile-time gate for the LFV injection loop.
                    localFogVolumes: this.config.volumetricFog.localFogVolumes !== false,
                    // Structural compile-time gate for the declarative fog-volume loop.
                    fogVolumes: this.config.volumetricFog.fogVolumes !== false
                },
                csm: hasCsmCascades ? this.csmShadowNode : null,
                sceneDepthSource: { texture: depthNode, a: depthA, b: depthB },
                skyLuminance: this.volumetricFogSkyLuminance ?? null
            });
            // The theme can be latched before the VRM exists, so the earlier
            // applyUniformParams() had no node to write to. Seed the fresh
            // node's value uniforms here as well (hot edits use the same
            // method — no rebuild).
            this.applyVolumetricFogParams();
        }

        // UE LocalFogVolumeCommon.ush:368-375 gates the analytic exclusion on
        // `LFVRenderInVolumetricFog && bPlatformSupportsVolumetricFogOntranslucent`.
        // The froxel node is built above, so its max-distance uniform can be
        // shared verbatim with the analytic LFV node built below (both paths).
        const lfvExcludeVolumetricFog =
            this.config.volumetricFog?.enabled === true &&
            !webglBackend &&
            this.config.volumetricFog.localFogVolumes !== false;
        const lfvVolumetricFogMaxDistance = lfvExcludeVolumetricFog
            ? this.m_vfogNode?.maxDistanceUniform ?? null
            : null;

        if (this.gpuPicking) {
            this.passNode.getTextureNode("pickDepth");
        }

        // Outline mask prepass: renders ONLY the outlined objects (bit 11)
        // with their own fresh depth buffer. Because no scene occluder takes
        // part in this pass, the depth footprint is the complete projected
        // silhouette — hidden portions included — which is what enables the
        // X-ray outline (`vrm/effects/outline` reads this depth; the engine
        // uses a REVERSED depth buffer, so "inside" = depth > 0, the sky /
        // background writes 0 and Background ignores layers anyway).
        // Plain override material further down: per-material mrtNode (bloom/
        // translucent entries) would otherwise replace the whole fragment
        // output in this MRT-less pass and crash pipeline creation
        // ("structures must have at least one member"). Same pattern as the
        // buildingColor pass below.
        if (outlineEnabled) {
            const outlineLayers = new THREE.Layers();
            outlineLayers.set(OUTLINE_LAYER_BIT);
            if (!this.m_outlineMaskMaterial) {
                const maskMat = new MeshBasicNodeMaterial();
                maskMat.transparent = true;
                maskMat.blending = THREE.NoBlending;
                this.m_outlineMaskMaterial = maskMat;
            }
            // Mask pass stays single-sampled: its depth IS the silhouette
            // mask the outline effect samples, and a multisampled depth
            // attachment cannot be resolved/sampled on WebGPU.
            this.outlineMaskPassNode = pass(scene, camera, { samples: 0 });
            this.outlineMaskPassNode.setLayers(outlineLayers);
            this.outlineMaskPassNode.overrideMaterial = this.m_outlineMaskMaterial;
        } else {
            this.outlineMaskPassNode = undefined;
        }

        let outputNode = colorNode;

        // The cloud node is a pass-through (its `setup` returns its colour
        // input) that renders the frame's cloud targets in `updateBefore`. A
        // pass that samples those targets must have the node in its own input
        // chain: three runs a pass's `updateBefore` nodes before drawing it, so
        // the cloud update lands ahead of the pass — without the node the pass
        // draws first and composites the previous frame's clouds (they lagged
        // the terrain by one frame of camera motion). When the aerial
        // perspective runs inside the temporal upscaler (below), that pass is
        // the upscaler's input, so the node is created here to lead its chain.
        const cloudsEnabled = Boolean(this.config.clouds?.enabled);
        const cloudsLeadAerial = cloudsEnabled && fsrEnabled && !webglBackend && aerialEnabled;
        if (cloudsLeadAerial) {
            this.attachCloudNode(outputNode, depthNode);
        }

        // FSR: the vendored pmndrs/upscaler core (hand-written WGSL compute,
        // FSR3-shaped) upscales the scene pass. It consumes the raw scene
        // colour + depth + velocity, and the scene pass renders below display
        // resolution (setResolutionScale above). The node
        // applies the Halton jitter itself from the beginFrame/endFrame calls
        // in render(); the velocity MRT stays jitter-free because the velocity
        // uniforms are refreshed before the jitter lands (updateCameraVelocity
        // ordering).
        // Height fog, local fog volumes and volumetric fog ride the temporal
        // accumulator on the FSR path (inside the upscaler's pre-input RTT
        // below): the later fog blocks must not add them a second time
        // downstream of the upscaler. For volumetric fog this also matters for
        // correctness, not just double compositing: the composite node owns the
        // froxel updateBefore dispatch, so building it twice makes the four
        // froxel kernels run twice per frame.
        let heightFogInsideUpscaler = false;
        let localFogVolumesInsideUpscaler = false;
        let volumetricFogInsideUpscaler = false;

        if (fsrEnabled && !webglBackend) {
            const velocityNode = this.passNode.getTextureNode("velocity");
            // Aerial perspective and height fog belong INSIDE the temporal
            // accumulation. UE applies the aerial LUT on opaque in the base
            // pass (`r.SkyAtmosphere.AerialPerspectiveLUT.FastApplyOnOpaque`)
            // and composites the exponential height fog into scene color
            // before the post chain (`RenderFog`, DeferredShadingRenderer.cpp)
            // — both ahead of the temporal upscaler. Downstream of FSR they
            // read a display pixel from the sub-display-resolution, jittered
            // scene depth; at grazing angles / silhouettes the depth jumps
            // between "far surface" and "sky" across one pixel, the depth
            // clip rejects the history there, and the haze flips every frame
            // — the shimmering horizon. Evaluating both at the scene-pass
            // resolution into the RTT that FSR consumes as its color input
            // puts them in the accumulator.
            let fsrColorInput: any = outputNode;
            let fsrInputSource: any = cloudsLeadAerial ? this.m_cloudNode! : outputNode;
            let fsrNeedsInputRtt = false;
            // Shadow-length node shared by the main aerial pass and the
            // display-resolution ghost fog chain (god rays from CSM).
            let shadowLengthNode = null;
            if (hasGodRays) {
                const viewZUnitTex = this.passNode.getTextureNode("viewZUnit");
                shadowLengthNode = shadowLength(this.csmShadowNode, viewZUnitTex);
            }
            if (aerialEnabled) {
                // The cloud node leads the input chain (see above), so this
                // frame's cloud shadow length (god rays) is ready when the
                // pass samples it.
                this.aerialNode = aerialPerspective(fsrInputSource, depthNode, shadowLengthNode);
                this.aerialNode.setConfig(this.config.aerialPerspective);
                // The cloud OVERLAY is not composited in this pass. The cloud
                // node resolves it at display resolution, and inside the
                // upscaler it would be upsampled with the scene and carried by
                // camera-only motion (the clouds' own depth is not in that
                // motion). It is composited after the upscaler, below, as on
                // the graphs without an upscaler.
                this.aerialNode.compositeCloudOverlay = false;
                fsrInputSource = this.aerialNode;
                fsrNeedsInputRtt = true;
            }
            // Height fog inside the temporal accumulator (see the comment
            // above): the fog pass reads the scene-pass depth at the same
            // resolution as the scene pass — the UE `RenderFog` placement.
            // Local fog volumes follow (below) for the same reason. The cloud
            // overlay composited after the upscaler stays unfogged on this
            // path (it cannot ride the upscaler: its own motion is not in the
            // camera-only velocity).
            if (this.config.heightFog?.enabled) {
                const fogShadows = this.config.heightFog.shadows !== false;
                // Pure analytic layer (height fog); the froxel lookup is
                // composited IN FRONT after the LFV pass, UE `RenderFog`
                // placement. The consumer argument still enables
                // ExcludeDistance.
                this.heightFogNode = heightFog(
                    fsrInputSource,
                    depthNode,
                    webglBackend,
                    fogShadows && hasCsmCascades ? this.csmShadowNode : null,
                    this.m_vfogNode ?? null
                );
                fsrInputSource = this.heightFogNode;
                heightFogInsideUpscaler = true;
                fsrNeedsInputRtt = true;
            }
            // Local fog volumes after the global height fog (UE splats local
            // volumes after its fog pass), also ahead of the temporal upscaler:
            // downstream of FSR they would read the sub-display-resolution,
            // jittered scene depth and their silhouette coverage would flip
            // every frame — the same shimmer the height fog had.
            if (this.config.localFogVolumes?.enabled) {
                this.localFogVolumesNode = localFogVolumes(
                    fsrInputSource,
                    depthNode,
                    webglBackend,
                    lfvExcludeVolumetricFog,
                    lfvVolumetricFogMaxDistance
                );
                fsrInputSource = this.localFogVolumesNode;
                localFogVolumesInsideUpscaler = true;
                fsrNeedsInputRtt = true;
            }
            // UE order: the volumetric lookup is the FRONT-most fog layer; its
            // updateBefore runs the froxel kernels before this pass draws.
            if (this.m_vfogNode != null) {
                this.m_vfogCompositeNode = volumetricFogComposite(
                    this.m_vfogNode,
                    fsrInputSource,
                    depthNode,
                    webglBackend
                );
                fsrInputSource = this.m_vfogCompositeNode;
                fsrNeedsInputRtt = true;
                volumetricFogInsideUpscaler = true;
            }
            if (fsrNeedsInputRtt) {
                // `convertToTexture` is NOT usable here: the atmosphere node is
                // a TSL proxy and answers `isTextureNode` truthy, so
                // convertToTexture returns the node itself instead of wrapping
                // it in an RTT (verified on device: the "RTT" had no
                // renderTarget and kept a display-size value texture). `rtt()`
                // always allocates one.
                const preInput = rtt(fsrInputSource);
                preInput.autoUpdate = false;
                preInput.textureNeedsUpdate = true;
                // Same scale as the scene pass: both derive the render target
                // size as floor(drawingBufferSize * scale), so the pre-input
                // pass shares the scene pass's pixel grid exactly.
                // `updateDynamicResolution` keeps it in step with the
                // heuristic's fraction.
                preInput.setResolutionScale(this.m_scenePassScale);
                this.m_aerialInputRtt = preInput;
                fsrColorInput = preInput;
            } else {
                this.m_aerialInputRtt = undefined;
            }
            // Separate DISPLAY-RESOLUTION see-through layer (UE
            // r.SeparateTranslucencyScreenPercentage = 100 default,
            // TranslucentRendering.cpp:89-95;
            // r.TSR.ForceSeparateTranslucency = 1, SceneRendering.cpp:420-423;
            // UE has no temporal resolve for translucency — only bilinear /
            // nearest-depth upsample when <100%, SeparateTranslucency.ush:23-75).
            // Its own fog chain reads GHOST depth so fog matches the buried
            // surface, mirroring the main path's config calls, then RTTs at
            // display scale (no resolution scale) for post-upscaler compositing.
            const ghostDepthTex = this.customDepthPass?.depthTexture;
            const ghostColorTex = this.customDepthPass?.colorTexture;
            const highlight = this.translucentLayerEffect?.highlightColor;
            if (ghostDepthTex != null && (ghostColorTex != null || highlight != null)) {
                let ghostFogged: any = vec4(
                    ghostColorTex != null
                        ? ghostColorTex.rgb
                        : vec3(highlight!.r, highlight!.g, highlight!.b),
                    float(1)
                );
                if (aerialEnabled) {
                    this.m_ghostAerialNode = aerialPerspective(
                        ghostFogged,
                        ghostDepthTex,
                        shadowLengthNode
                    );
                    this.m_ghostAerialNode.setConfig(this.config.aerialPerspective);
                    this.m_ghostAerialNode.compositeCloudOverlay = false;
                    ghostFogged = this.m_ghostAerialNode;
                }
                if (this.config.heightFog?.enabled) {
                    const fogShadows = this.config.heightFog.shadows !== false;
                    this.m_ghostHeightFogNode = heightFog(
                        ghostFogged,
                        ghostDepthTex,
                        webglBackend,
                        fogShadows && hasCsmCascades ? this.csmShadowNode : null,
                        this.m_vfogNode ?? null
                    );
                    ghostFogged = this.m_ghostHeightFogNode;
                }
                if (this.config.localFogVolumes?.enabled) {
                    this.m_ghostLocalFogVolumesNode = localFogVolumes(
                        ghostFogged,
                        ghostDepthTex,
                        webglBackend,
                        lfvExcludeVolumetricFog,
                        lfvVolumetricFogMaxDistance
                    );
                    ghostFogged = this.m_ghostLocalFogVolumesNode;
                }
                if (this.m_vfogNode != null) {
                    this.m_ghostVolumetricFogCompositeNode = volumetricFogComposite(
                        this.m_vfogNode,
                        ghostFogged,
                        ghostDepthTex,
                        webglBackend
                    );
                    // VolumetricFogNode.dispatch has no internal frame guard
                    // (VolumetricFogTsl.ts:1957-1982), so disable this second
                    // consumer's auto updateBefore: the main m_vfogCompositeNode
                    // dispatches the froxel kernels once per frame.
                    this.m_ghostVolumetricFogCompositeNode.updateBeforeType = NodeUpdateType.NONE;
                    ghostFogged = this.m_ghostVolumetricFogCompositeNode;
                }
                const ghostRtt = rtt(ghostFogged);
                ghostRtt.autoUpdate = false;
                ghostRtt.textureNeedsUpdate = true;
                this.m_ghostLayerRtt = ghostRtt;
            } else {
                this.disposeGhostLayerNodes();
            }
            this.m_fsrNode?.dispose();
            // The jitter phase count must cover the largest upscale the session
            // can reach, not the ratio of this instant: under dynamic
            // resolution the scene pass moves between frames and each step
            // keeps the same sequence (a changing phase count would change the
            // jitter pattern mid-flight). See FsrTemporalUpscaleNode.
            const fsrJitterRatio = this.fsrDynamicResolutionEnabled()
                ? 1 /
                  Math.max(
                      0.01,
                      this.config.fsr.dynamicResolution?.minResolutionFraction ??
                          DYNAMIC_RESOLUTION_DEFAULTS.minResolutionFraction
                  )
                : this.clampFsrRatio(this.config.fsr.ratio);
            // The see-through layer is no longer in fsrInputSource: the FSR
            // core receives no translucent inputs (its optional bindings get
            // 1×1 zero dummies).
            this.m_fsrNode = fsrTemporalUpscale(fsrColorInput, depthNode, velocityNode, camera, {
                ...this.config.fsr,
                jitterPhaseRatio: fsrJitterRatio,
                dynamicResolution: this.fsrDynamicResolutionEnabled()
            });
            // The aerial RTT is not in the scene pass: it samples this frame's
            // scene color/depth, so it has to render after the pass and before
            // the dispatch. The graph may reach the FSR node first — the node
            // renders this pre-input itself (see FsrTemporalUpscaleNode).
            this.m_fsrNode.preColorNode = this.m_aerialInputRtt ?? null;
            // Dynamic resolution is uniform-free and rebuild-free: the
            // heuristic just moves the scene pass's resolution scale. A graph
            // rebuild must not restart it, so only sync the settings. The
            // renderer is initialised by the time a graph is built, which is
            // when its timestamp tracking can be switched on for the probe.
            this.syncDynamicResolutionSettings();
            // Timestamp tracking stays on for the whole FSR lifetime, not just
            // under dynamic resolution: the probe feeds `frameGpuMs`, and the
            // heuristic must find a warmed window the moment it is enabled.
            this.renderer.backend.trackTimestamp = true;
            // Consumers that sample the frame with arbitrary UVs need a
            // TextureNode: SSR calls `colorNode.sample(uv)` for its reflection
            // rays, and the bare node (a `mix` of the two textures) has no
            // `.sample` — the graph build then throws and the frame shows the
            // clear color (the "SSR on = dark frame" bug). Wrap ONE RTT for
            // the whole chain, updated once per frame: `autoUpdate` off, and
            // the dirty flag set right after the node's dispatch. A plain
            // FRAME-updated RTT re-renders on every `renderer.render()` (this
            // post chain makes ~55 per frame) — that was the 55-fullscreen-
            // passes-per-frame bug.
            const fsrOutput = convertToTexture(this.m_fsrNode);
            fsrOutput.autoUpdate = false;
            fsrOutput.textureNeedsUpdate = true;
            this.m_fsrNode.onDispatched = () => {
                fsrOutput.textureNeedsUpdate = true;
            };
            outputNode = fsrOutput;
            if (this.m_ghostLayerRtt != null && this.customDepthPass?.depthTexture != null) {
                // Composite the display-res fogged ghost layer AFTER the FSR
                // upscaler (UE ComposeSeparateTranslucency.usf:61-103), before
                // cloud overlay / SSR / SSAO / decals so those still act on the
                // ghost. Depth-grid note: customDepth is display-res
                // (unjittered projection) while depthNode is render-res
                // (Halton-jittered); scenePassLoad fetches each on its own
                // grid, so this compares unjittered display-res ghost depth
                // against the nearest jittered render-res scene depth — the
                // projections differ by less than one jittered scene texel,
                // covered by fadeDistance (with jitter off the measured
                // boundary drops 6.52 -> 2.48).
                // The mask is applied ONCE here (not baked into the ghost RTT)
                // to avoid squaring mixFactor.
                const ghostSoftMask = xRaySoftMask(
                    scenePassLoad(this.customDepthPass.depthTexture, webglBackend),
                    scenePassLoad(depthNode, webglBackend),
                    this.m_ghostMixUniform,
                    this.m_ghostFadeDistanceUniform,
                    camera
                );
                outputNode = vec4(
                    mix(fsrOutput.rgb, this.m_ghostLayerRtt.sample(viewportUV).rgb, ghostSoftMask),
                    fsrOutput.a
                );
            }
            if (cloudsLeadAerial) {
                // The cloud overlay on the upscaled frame, at display
                // resolution: the expression the aerial pass ends with on the
                // other graphs (`overCloudOverlay`).
                this.m_cloudOverlayNode ??= texture(this.m_cloudNode!.overlayTexture);
                this.m_cloudOverlayNode.value = this.m_cloudNode!.overlayTexture;
                outputNode = vec4(
                    overCloudOverlay(outputNode.rgb, this.m_cloudOverlayNode.sample(viewportUV)),
                    outputNode.a
                );
            }
        } else if (this.m_fsrNode != null) {
            this.m_fsrNode.dispose();
            this.m_fsrNode = undefined;
            this.m_aerialInputRtt = undefined;
            this.m_cloudOverlayNode = undefined;
            this.disposeGhostLayerNodes();
        } else {
            // Non-FSR rebuild: no pass-resolution aerial RTT lives in the
            // chain; the aerial (if enabled) stays downstream below.
            this.m_aerialInputRtt = undefined;
            this.m_cloudOverlayNode = undefined;
            this.disposeGhostLayerNodes();
        }

        // SSR first in the chain (linear, pre-tonemap, pre-atmosphere): it
        // needs the raw lit scene + depth + reflectivity mask, and its
        // composite becomes the input the rest of the chain grades. Recreated
        // per rebuild (same lifecycle as the TAA node); its uniform params
        // live-update via setConfig without rebuilds.
        if (ssrEnabled) {
            const ssrDataNode = this.passNode.getTextureNode("ssrData");
            this.ssrNode?.dispose();
            this.ssrNode = ssr(outputNode, depthNode, ssrDataNode, camera);
            this.ssrNode.setConfig(this.config.ssr);
            outputNode = this.ssrNode;
        } else if (this.ssrNode != null) {
            // Drop the stale handle: its params are uniform-fed (see
            // applyUniformParams), no consumer may touch a disposed node.
            this.ssrNode.dispose();
            this.ssrNode = undefined;
        }

        // SSAO multiplies the lit scene color BEFORE clouds/aerial/tonemap:
        // it is a geometry-domain signal, not a grade. three's SSAONode is
        // reversed-depth aware end-to-end (isBackgroundDepth's `<= 0` branch,
        // getViewPosition's clip-z path and depthAwareBlur's
        // perspectiveDepthToViewZ all read the renderer's reversedDepthBuffer
        // flag), so the raw scene depth feeds it directly. Like every depth
        // consumer it forces single-sampled scene passes (sceneSamples above).
        if (ssaoEnabled) {
            const previousNode = this.ssaoNode;
            this.ssaoNode = ssao(depthNode, this.passNode.getTextureNode("normal"), camera);
            // Seed every param at CREATION: applyUniformParams has already run
            // by the time the rebuilt graph lands (it fires inside the sync
            // that flipped `enabled`), so without this the node renders with
            // three's defaults (radius 0.5 m) until the next config edit.
            this.ssaoNode.radius.value = this.config.ssao.radius;
            this.ssaoNode.intensity.value = this.config.ssao.intensity;
            this.ssaoNode.bias.value = this.config.ssao.bias;
            this.ssaoNode.samples.value = this.config.ssao.samples;
            this.ssaoNode.blurSharpness.value = this.config.ssao.blurSharpness;
            this.ssaoNode.resolutionScale = this.config.ssao.resolutionScale;
            this.ssaoNode.blurEnabled = true;
            // The OLD render target must outlive in-flight submits: park the
            // old node and dispose it after a safe delay.
            if (previousNode != null) {
                this.parkSSAONode(previousNode);
            }

            // Distance fade (UE-style). three's disk sampler has no per-sample
            // depth rejection: on far, grazing terrain the view-plane disk
            // strides whole depth bands and self-occlusion turns into banded
            // false-occlusion stripes. Fade the AO to neutral with view
            // distance so contact darkening stays near the camera and the far
            // field reads clean. Depth read through the shared scenePassLoad
            // helper (backend read + the pass's own texel, see the helper).
            this.m_ssaoFadeStart = uniform(this.config.ssao.fadeStart);
            this.m_ssaoFadeEnd = uniform(this.config.ssao.fadeEnd);
            const fadeSpan = max(this.m_ssaoFadeEnd.sub(this.m_ssaoFadeStart), 1).toConst();
            const fadeDepth = scenePassLoad(depthNode, webglBackend).r;
            const viewDistance = depthToViewZ(fadeDepth, camera).abs();
            const aoFade = clamp(
                this.m_ssaoFadeEnd.sub(viewDistance).div(fadeSpan),
                0,
                1
            ).toConst();
            // Reference the CONTAINER node's output (.r), NOT getTextureNode():
            // getTextureNode() returns the inner texture node only — the SSAO
            // container itself never enters the graph, its per-frame
            // updateBefore (which renders the AO with radius/intensity) is
            // never dispatched, and the output freezes regardless of the
            // uniforms. three's own SSAO demo wires `aoPass.r` for exactly
            // this reason.
            const aoFactor = this.ssaoNode.r.mul(aoFade).add(aoFade.oneMinus()).toConst();
            // "post": multiply the whole frame color (darkens sunlit faces
            // too — the physically-wrong-but-universal route). The IBL factor
            // target bakes neutral white (m_ssaoIblOn = 0): post already owns
            // the whole-frame application and a second per-material
            // application would double-darken the indirect term.
            //
            // "material": bake (AO × distance fade) into the DEDICATED
            // render target owned by the VRM, and let every material's native
            // aoNode channel sample THAT (via ssaoFactorTextureNode →
            // context.ambientOcclusion → indirect diffuse + specular). The
            // indirection exists because:
            // 1. the SSAO node's own render target is destroyed/recreated
            //    with the node (and on resolution changes) — a live material
            //    sampling it produced "Destroyed texture used in a submit"
            //    floods;
            // 2. the fade samples the scene depth texture — legal in this
            //    RT pass, illegal inside scene material graphs (WebGPU depth
            //    usage sync-scope conflict).
            // The baked content switches through m_ssaoIblOn (× on + 1-on):
            // ON → AO chain, OFF → neutral white. The texture OBJECT never
            // changes, so material bind groups never need a rebinding (the
            // value-swap route silently kept materials on the placeholder —
            // see the field comment).
            if (this.config.ssao.applyMode === "post") {
                outputNode = outputNode.mul(aoFactor);
                this.m_ssaoIblOn.value = 0;
                this.ensureSsaoIblTarget(aoFactor);
            } else {
                this.m_ssaoIblOn.value = 1;
                this.ensureSsaoIblTarget(aoFactor);
            }
        } else if (this.ssaoNode != null) {
            // Same stale-handle rule as the SSR node above. Neutralize the
            // factor target BEFORE parking the old node: materials keep
            // sampling the persistent factor texture in submits that are
            // already encoded — its content must flip to white while the
            // SSAO chain disappears.
            const previousNode = this.ssaoNode;
            this.ssaoNode = undefined;
            this.m_ssaoFadeStart = undefined;
            this.m_ssaoFadeEnd = undefined;
            this.m_ssaoIblOn.value = 0;
            // Content = plain white constant, referencing NOTHING from the
            // dying graph — the parked node can then be reaped safely.
            const white = vec4(1, 1, 1, 1);
            if (this.m_ssaoIblMaterial.fragmentNode !== white) {
                this.m_ssaoIblMaterial.fragmentNode = white;
                this.m_ssaoIblMaterial.needsUpdate = true;
            }
            this.parkSSAONode(previousNode);
        }

        // Screen-space contact shadow (UE CastScreenSpaceShadowRay port) —
        // the resolution floor under the cascaded shadow map (bias gaps,
        // small/off-map casters). Omnidirectional SSAO above and this
        // directional term together are the near-field grounding pair.
        // Requires the atmosphere sun (the CSM node's presence is the proxy);
        // its per-frame sun direction arrives through AtmosphereSystem writing
        // `screenSpaceShadowUniforms`.
        const sshEnabled = this.config.screenSpaceShadow.enabled && this.csmShadowNode != null;
        if (sshEnabled) {
            const shadow = screenSpaceShadowEffect(
                depthNode,
                camera,
                this.screenSpaceShadowUniforms
            );
            // A debug view replaces the frame with its greyscale readout (a
            // readout multiplied into the scene color is no readout: it goes
            // through the tone mapping with it); the normal mode multiplies
            // the contact-shadow factor into the frame.
            outputNode = select(
                this.screenSpaceShadowUniforms.debug.greaterThan(0),
                shadow,
                outputNode.mul(shadow)
            );
            // Materialize the composite into its own RTT (same convention as
            // the lens flare below). The effect samples the scene depth and
            // its own factor grid through RTT nodes; inline in the downstream
            // materials the factor texture did not refresh against the frame
            // (fresh page loads rendered without the shadow until another
            // structural rebuild happened), while a dedicated pass keeps the
            // factor update → composite sample ordering explicit on every
            // frame.
            outputNode = convertToTexture(outputNode);
        }

        // Projected decals (UE deferred decal route A: color/emissive) —
        // surface-domain signal on the raw lit scene, BEFORE clouds/aerial/
        // bloom/tonemap so atmosphere haze and the tone curve see them (UE
        // applies decals in the GBuffer stage). The layer renders into a
        // dedicated HalfFloat RTT: per-slot decal textures must not eat the
        // main chain's 16-per-stage sampled-texture budget (see effects/
        // decal). Uniform slots persist across rebuilds; only `enabled`
        // toggling or a capacity-band crossing rebuilds the graph — decal
        // add/remove/move inside a band just rewrites the arrays via
        // updateDecals.
        if (decalsEnabled) {
            const u = this.ensureDecalUniforms(decalCapacityFor(Math.max(this.decals.size, 1)));
            const decalLayerNode = renderTargetRTT(decalLayer(depthNode, camera, u), {
                name: "DecalLayer"
            });
            this.m_decalLayerNode = decalLayerNode;
            outputNode = decalComposite(outputNode, decalLayerNode.getTextureNode());
        } else {
            this.m_decalLayerNode = undefined;
        }

        // UE translucent-pass position: after the opaque scene colour and
        // opaque-only screen-space effects (SSR/SSAO/contact shadows/decals),
        // before the non-FSR cloud attach and aerial perspective / fog / bloom
        // so every fog applies to the ghost. Fused into the chain expression,
        // no extra render target. On the FSR path SSAO/SSR run after the
        // upscaler and therefore still touch the ghost.
        outputNode = this.applyPostProcessMaterials(
            PostProcessMaterialLocation.SceneColorBeforeFog,
            outputNode,
            sceneTextures
        ).node;

        // Clouds first (matches reference EffectComposer order: Clouds before
        // AerialPerspective). AerialPerspective then processes the cloud+scene
        // composite and applies god rays from cloud shadowLength.
        if (cloudsEnabled) {
            if (!cloudsLeadAerial) {
                this.attachCloudNode(outputNode, depthNode);
                outputNode = this.m_cloudNode;
            }
            // `cloudsLeadAerial`: created above as the passthrough that leads
            // the upscaler-input aerial pass. It keeps passing the raw scene
            // colour through that pass, and its overlay was composited after
            // the upscaler — nothing to do here.
        } else if (this.m_cloudNode != null) {
            this.m_cloudNode.dispose();
            this.m_cloudNode = undefined;
        }

        if (aerialEnabled) {
            // When FSR is active the aerial already runs at the scene-pass
            // resolution ABOVE, inside the upscaler's color input (UE's
            // base-pass model). Adding it again here would fog the frame twice
            // and re-introduce the downstream depth lookup this exists to
            // avoid — only the cloud wiring below applies to that path.
            if (this.m_aerialInputRtt == null) {
                let shadowLengthNode = null;
                if (hasGodRays) {
                    const viewZUnitTex = this.passNode.getTextureNode("viewZUnit");
                    shadowLengthNode = shadowLength(this.csmShadowNode, viewZUnitTex);
                }
                this.aerialNode = aerialPerspective(outputNode, depthNode, shadowLengthNode);
                this.aerialNode.setConfig(this.config.aerialPerspective);
                outputNode = this.aerialNode;
            }
            // Feed cloud shadow length (god rays) + cloud overlay into aerial perspective.
            if (this.m_cloudNode != null) {
                // The cloud resolve ping-pongs its output buffers, so every
                // swap hands out new texture objects. The consumers re-bind
                // them through texture nodes that stay in their graphs — a
                // binding update (see AerialPerspectiveNode.setCloudOverlay) —
                // right after the swap, hence ahead of the passes that sample
                // them in the same frame.
                const bindCloudOutputs = (): void => {
                    const clouds = this.m_cloudNode!;
                    this.aerialNode!.setCloudShadowLength(clouds.shadowLengthTexture);
                    if (this.m_cloudOverlayNode != null) {
                        this.m_cloudOverlayNode.value = clouds.overlayTexture;
                    } else {
                        this.aerialNode!.setCloudOverlay(clouds.overlayTexture);
                    }
                };
                bindCloudOutputs();
                this.m_cloudNode.onTexturesSwapped = bindCloudOutputs;
            }
        }

        // Height fog sits after the far-field atmosphere (aerial perspective)
        // and before the camera artifacts (lens flare, bloom), so those see the
        // fogged scene. On the FSR path it instead rides the upscaler's
        // pre-input chain (`heightFogInsideUpscaler` above) — the temporal-
        // accumulator placement UE's `RenderFog` has before AA. Uniform-fed:
        // toggling `enabled`/`shadows` is structural (the reconcilers force the
        // rebuild); every visual parameter rides the atmosphere context
        // uniforms. The shadow carve needs rendered cascade maps, so the CSM
        // input only wires once `hasCsmCascades` (the same wait-and-rebuild the
        // god-ray chain uses, extended below).
        if (this.config.heightFog?.enabled) {
            // On the FSR path the fog node was already built inside the
            // upscaler's pre-input chain (see `heightFogInsideUpscaler`
            // above) — adding it here would fog the frame twice.
            if (!heightFogInsideUpscaler) {
                const fogShadows = this.config.heightFog.shadows !== false;
                // Pure analytic layer; the froxel lookup is composited in
                // front after the LFV pass (see below).
                this.heightFogNode = heightFog(
                    outputNode,
                    depthNode,
                    webglBackend,
                    fogShadows && hasCsmCascades ? this.csmShadowNode : null,
                    this.m_vfogNode ?? null
                );
                outputNode = this.heightFogNode;
            }
        } else if (this.heightFogNode != null) {
            this.heightFogNode.dispose();
            this.heightFogNode = undefined;
        }

        // Local fog volumes (theme `atmosphere.localFogVolumes`, UE
        // ALocalFogVolume port) sit after the global height fog: both are
        // media composited over the surface, and UE splats local volumes after
        // its fog pass. On the FSR path the node was already built inside the
        // upscaler's pre-input chain (`localFogVolumesInsideUpscaler` above) —
        // adding it here would composite the fog twice and re-read the
        // display-resolution jittered depth. Uniform-fed — only the empty ↔
        // non-empty transition is structural (reconciled by AtmosphereSystem),
        // every parameter edit rides the context uniform arrays.
        if (this.config.localFogVolumes?.enabled) {
            if (!localFogVolumesInsideUpscaler) {
                this.localFogVolumesNode = localFogVolumes(
                    outputNode,
                    depthNode,
                    webglBackend,
                    lfvExcludeVolumetricFog,
                    lfvVolumetricFogMaxDistance
                );
                outputNode = this.localFogVolumesNode;
            }
        } else if (this.localFogVolumesNode != null) {
            this.localFogVolumesNode.dispose();
            this.localFogVolumesNode = undefined;
        }

        // UE-front-most volumetric layer, after height fog and LFV. This node
        // also owns the froxel updateBefore dispatch (the old chain-head
        // passThrough is gone). No node on WebGL / froxel-off paths. On the FSR
        // path the composite node was already built inside the upscaler's
        // pre-input chain; building it here too would dispatch the four froxel
        // kernels a second time every frame (9 compute passes instead of 5).
        if (this.m_vfogNode != null && !volumetricFogInsideUpscaler) {
            this.m_vfogCompositeNode = volumetricFogComposite(
                this.m_vfogNode,
                outputNode,
                depthNode,
                webglBackend
            );
            outputNode = this.m_vfogCompositeNode;
        }

        if (this.config.lensFlare.enabled) {
            if (!this.lensFlareNode) {
                this.lensFlareNode = lensFlare(convertToTexture(outputNode));
                this.lensFlareNode.setConfig(this.config.lensFlare);
            } else {
                this.lensFlareNode.inputNode = convertToTexture(outputNode);
                this.lensFlareNode.setConfig(this.config.lensFlare);
            }
            outputNode = this.lensFlareNode;
        } else if (this.lensFlareNode != null) {
            this.lensFlareNode.dispose();
            this.lensFlareNode = undefined;
        }

        // Fog light halos — additive volumetric inscattering around the
        // registered point lights, pre-tonemapping so agx grades it with the
        // frame. The uniform slots persist across rebuilds; only `enabled`
        // toggling rebuilds the graph, light add/remove/reposition just
        // rewrites the arrays via updateFogLights.
        if (this.config.fogLight.enabled) {
            const u = this.ensureFogLightUniforms();
            const webglDepthRead =
                (this.renderer as { backend?: { isWebGPUBackend?: boolean } } | undefined)?.backend
                    ?.isWebGPUBackend !== true;
            outputNode = outputNode.add(fogLightEffect(depthNode, camera, u, webglDepthRead));
        }

        if (bloomEnabled) {
            const bloomIntensityPass = this.passNode.getTextureNode("bloomIntensity");
            const bloomInput =
                bloomIntensityPass != null ? outputNode.mul(bloomIntensityPass) : outputNode;
            // Keep the handle: strength/radius/threshold are uniforms, so
            // subsequent theme edits are applied in place by
            // `applyUniformParams` instead of rebuilding the graph.
            this.m_bloomNode = bloom(
                bloomInput,
                this.config.bloom.intensity,
                this.config.bloom.radius,
                this.config.bloom.threshold
            );
            outputNode = outputNode.add(this.m_bloomNode);
        } else {
            this.m_bloomNode = undefined;
        }

        // Auto-exposure luminance tap: materialize the pre-tonemap chain's
        // luminance into a tiny RTT (~16 texels) for the async CPU readback.
        // The tap is referenced neutrally (adds back its own zero) so the
        // visible chain is unchanged; the RT renders every frame and is read
        // back on a 250 ms throttle in render().
        // 亮度 Fn 必须捕获【挂中性 tap 之前】的链：Fn 体在 shader 构建期才求值，闭包看到的是
        // 变量的最终值——若用 outputNode（已含下面的 tap），RTT 的写 pass 会采样它自己的目标
        // 纹理（同一 render pass 内 RenderAttachment+TextureBinding，WebGPU 非法，每帧
        // GPUValidationError 洪水、renderContext 整帧作废）。
        const preTapOutput = outputNode;
        this.autoExposureLumNode = renderTargetRTT(
            Fn(() => {
                const c = preTapOutput.rgb;
                // UE CalculateEyeAdaptationLuminance: max(dot(color, weights), min)
                const lum = max(dot(c, vec3(0.2126, 0.7152, 0.0722)), 1e-4);
                return vec4(float(lum), float(lum), float(lum), float(1));
            })(),
            { name: "autoExposureLuminance", resolutionScale: 1 / 320 }
        );
        this.autoExposureRT = this.autoExposureLumNode.renderTarget;
        outputNode = outputNode.add(this.autoExposureLumNode.getTextureNode().mul(0));

        // Local exposure: the last stop before the tone mapper — UE applies
        // the same factor inline there (PostProcessTonemap.usf:411-423, :523).
        // WebGPU only (compute + a 3D storage texture; WebGL has neither).
        if (this.config.localExposure.enabled && !webglBackend) {
            this.m_localExposureNode?.dispose();
            this.m_localExposureNode = localExposure(outputNode, camera);
            this.m_localExposureNode.setConfig(this.config.localExposure);
            this.m_localExposureNode.setHistogram(
                this.config.autoExposure.histogramLogMin,
                this.config.autoExposure.histogramLogMax
            );
            outputNode = this.m_localExposureNode;
        } else if (this.m_localExposureNode != null) {
            this.m_localExposureNode.dispose();
            this.m_localExposureNode = undefined;
        }

        let finalNode = this.applyToneMapping(outputNode);

        if (taaEnabled) {
            const velocityNode = this.passNode.getTextureNode("velocity");
            this.taaNode = temporalAntialias(finalNode, depthNode, velocityNode, camera);
            finalNode = this.taaNode;
        } else if (this.config.antialiasing === "smaa") {
            const smaaNode = smaaWrapped(finalNode);
            this._smaaNode = smaaNode;
            finalNode = smaaNode;
        } else {
            this._smaaNode = null;
        }

        // Unsharp-mask sharpening AFTER the AA stage — its whole point is to
        // restore the crispness AA softens. Neighbour taps need a texture, so
        // the chain materializes through convertToTexture when AA is off.
        if (this.config.sharpen.enabled) {
            finalNode = sharpenEffect(convertToTexture(finalNode), this.m_sharpenUniforms);
        }

        if (outlineEnabled) {
            finalNode = outline(
                finalNode,
                this.outlineMaskPassNode.getTextureNode("depth"),
                this.config.outline.thickness,
                this.config.outline.color,
                {
                    sceneDepthTexture: depthNode,
                    hiddenColor: this.config.outline.hiddenColor,
                    xray: this.config.outline.xray !== false
                }
            );
        }
        if (this.config.vignette.enabled) {
            finalNode = vignette(finalNode, this.m_vignetteUniforms);
        }
        if (this.config.brightnessContrast.enabled) {
            finalNode = brightnessContrast(finalNode, this.m_colorGradingUniforms);
        }
        if (this.config.hueSaturation.enabled) {
            finalNode = hueSaturation(finalNode, this.m_colorGradingUniforms);
        }
        if (this.config.sepia.enabled) {
            finalNode = sepia(finalNode, this.m_colorGradingUniforms);
        }

        // 3D LUT film grading — applied AFTER all analytic grading so the LUT
        // grades the finished image; translucent/dithering still run after.
        if (this.config.colorGradingLUT.enabled) {
            // Diff the URL here (syncConfigToViewRenderManager doesn't know
            // about async loads): a changed URL kicks off the texture swap in
            // the background; the (neutral or previous) texture stays until
            // it resolves, then one rebuild picks up domain uniforms.
            const lutUrl = this.config.colorGradingLUT.url;
            this.setLutUrl(lutUrl);
            if (this.config.colorGradingLUT.opacity > 0) {
                finalNode = colorGradingLut(
                    finalNode,
                    this.ensureLutController(),
                    this.config.colorGradingLUT.opacity
                );
            }
        }

        // Dithering hides banding introduced by tone mapping; in the "none"
        // pass-through mode (harp.gl parity) it would instead scatter flat
        // authored fills across ±2 LSB — skip it there.
        if (this.config.toneMappingMode !== "none") {
            finalNode = finalNode.add(dithering);
        }

        this.pipeline = new RenderPipeline(
            this.renderer,
            finalNode as ConstructorParameters<typeof RenderPipeline>[1]
        );
        // Bake the working-space -> output-space transform into the final
        // pass. `RenderPipeline` reads `renderer.outputColorSpace` (sRGB by
        // default; a host may choose a linear/HDR target) and temporarily
        // switches the renderer to working space while drawing the quad, so
        // this is the ONLY linear-to-output conversion — do not also set
        // `renderer.outputColorSpace` by hand.
        this.pipeline.outputColorTransform = true;
        this.needsUpdate = false;

        const rt = this.passNode?.renderTarget;
        if (rt && this.gpuPicking) {
            this.pickDepthTexIndex = rt.textures.findIndex(
                (t: THREE.Texture) => t.name === "pickDepth"
            );
        }
    }

    /**
     * Creates the cloud node shared by every graph, or re-points it at this
     * graph's colour and depth. The node's `setup` passes the colour through;
     * it belongs to a graph so that its `updateBefore` — which renders the
     * frame's cloud targets — runs ahead of the passes that sample them.
     */
    private attachCloudNode(colorNode: any, depthNode: any): void {
        if (!this.m_cloudNode) {
            this.m_cloudNode = cloudRender(colorNode, depthNode, this.renderer);
            this.m_cloudNode.onReady = () => {
                this.cloudNodeBecameReady(this.pendingCloudConfig);
            };
        } else {
            this.m_cloudNode._colorNode = colorNode;
            this.m_cloudNode._depthNode = depthNode ?? null;
        }
    }

    /**
     * The cloud node finished loading its textures: whatever was deferred
     * until then is applied and the graph is rebuilt. All of this happens
     * outside the frame loop, so the rebuild also asks for the frame that
     * shows it — on a map at rest nothing else would ever bring the clouds up.
     */
    private cloudNodeBecameReady(pending: Record<string, unknown> | undefined): void {
        const node = this.m_cloudNode;
        if (node == null) {
            return;
        }
        node.onReady = null;
        if (pending) {
            node.setConfig(pending as any);
        }
        // Let AtmosphereSystem push its persisted config now that the node is
        // ready (covers the case where updateOptions ran before the
        // VRM/cloudNode existed).
        this.onCloudNodeReady?.();
        this.needsUpdate = true;
        this.onNeedsRender?.();
    }

    private applyToneMapping(color: any, mode?: string, exposure: any = this.exposure): any {
        const tmMode = mode ?? this.config.toneMappingMode;
        // Pass-through: authored (unlit) colors reach the output unchanged,
        // as in harp.gl which never tone-maps the map.
        if (tmMode === "none") {
            return vec4(color.rgb, 1);
        }
        if (tmMode === "agx-punchy") {
            return vec4(agxPunchyToneMapping(color.rgb, exposure), 1);
        }
        const tmMapping: Record<string, number> = {
            aces: THREE.ACESFilmicToneMapping,
            linear: THREE.LinearToneMapping,
            reinhard: THREE.ReinhardToneMapping,
            cineon: THREE.CineonToneMapping,
            agx: THREE.AgXToneMapping,
            neutral: THREE.NeutralToneMapping
        };
        const tm = tmMapping[tmMode];
        if (tm !== undefined) {
            return color.toneMapping(tm, exposure);
        }
        console.warn(
            `ViewRenderManager: unsupported tone mapping mode "${tmMode}", falling back to aces`
        );
        return color.toneMapping(THREE.ACESFilmicToneMapping, exposure);
    }

    render(scene: THREE.Scene, camera: THREE.Camera): void {
        if (this.needsUpdate || this.pipeline == null) {
            this.buildNodeGraph(scene, camera);
        }

        this.updateAutoExposure();
        this.updateLocalExposure();

        // Screen-space shadow sun and up directions, world → view. Done per
        // frame on the CPU because cameraViewMatrix inside the final composite
        // resolves against the output quad camera, not the scene camera.
        if (this.config.screenSpaceShadow.enabled) {
            const shadowUniforms = this.screenSpaceShadowUniforms;
            shadowUniforms.sunDirectionView.value
                .copy(shadowUniforms.sunDirection.value)
                .transformDirection(camera.matrixWorldInverse);
            // UE view state the ray cast reads: the perspective half-FOV
            // tangents and the frame index its dither advances with.
            updateScreenSpaceShadowFrame(
                shadowUniforms,
                camera as THREE.PerspectiveCamera,
                this.m_screenSpaceShadowFrame++
            );
        }

        // Update near/far from camera for depth linearization
        if (camera instanceof THREE.PerspectiveCamera) {
            this.cameraNearFar.near = camera.near;
            this.cameraNearFar.far = camera.far;
        }

        // Push live post-process parameters (UE Material Parameter Collection
        // analog) once per frame without rebuilding the node graph.
        for (let i = 0; i < this.postProcessMaterials.length; i++) {
            this.postProcessMaterials[i].updateUniforms?.();
        }

        // Per-frame TAA camera velocity — must run before the pipeline applies
        // its jitter (the camera projection is still unjittered here).
        this.updateCameraVelocity(camera);

        // Live soft-mask parameters for the display-resolution ghost composite.
        this.m_ghostMixUniform.value = this.translucentLayerEffect?.mixFactor ?? 0;
        this.m_ghostFadeDistanceUniform.value = this.translucentLayerEffect?.fadeDistance ?? 5;

        // Manual drive for the SSAO chain: in material mode the SSAO node's
        // output reaches materials only through the persistent IBL factor
        // target, which puts NEITHER the SSAO node NOR the factor target
        // into the dispatched graph — three's per-frame update never runs
        // them. In post mode the composite references the SSAO output, but
        // its dispatch proved unreliable in our on-demand loop as well.
        // Drive the SSAO node explicitly in both modes, then bake the factor
        // target (AO chain in material mode, neutral white in post mode —
        // the m_ssaoIblOn uniform decides) before anything samples it.
        // They read the scene depth of the previous frame (1-frame lag,
        // invisible for a contact effect).
        if (this.ssaoNode != null && this.config.ssao.enabled) {
            this.ssaoNode.updateBefore({ renderer: this.renderer });
        }
        this.renderSsaoIblTarget();

        // The aerial RTT (FSR color input) consumes this frame's scene pass:
        // mark it dirty once per frame here. A FRAME-updated RTT would
        // re-render on every `renderer.render()` (the 55-passes-per-frame
        // bug); the FSR node renders it explicitly before its dispatch.
        if (this.m_aerialInputRtt != null) {
            this.m_aerialInputRtt.textureNeedsUpdate = true;
        }
        if (this.m_ghostLayerRtt != null) {
            this.m_ghostLayerRtt.textureNeedsUpdate = true;
        }

        // FSR consumes the jittered scene pass: apply the frame's jitter
        // right before the pipeline renders (the scene pass runs inside it),
        // then restore the camera after. The velocity uniforms above were
        // refreshed BEFORE this jitter lands, so the motion MRT stays
        // jitter-free.
        // Resolution decision for this frame; a no-op when the host already
        // made it for a consumer that shares the scene pass's pixel grid. The
        // stamp only covers the gap up to here — the next frame decides afresh.
        this.prepareScenePassResolution();
        this.m_scenePassResolutionPrepared = false;
        // Feed the froxel grid + its independent (compute-safe) uniforms after
        // the resolution decision but before the FSR jitter lands. The node's
        // updateBefore dispatches the kernels later, from the consuming pass.
        if (this.m_vfogNode != null) {
            this.onVolumetricFogFrame?.(this, camera);
        }
        // Sync the display-resolution ghost pass's unjittered RTE camera before
        // the pipeline (and FSR jitter) runs; its depth/colour stay free of
        // Halton sub-pixel jitter (UE TranslucentRendering.cpp:1138-1139).
        this.customDepthPass?.syncUnjitteredCamera(camera);
        this.m_fsrNode?.beginFrame(this.renderer);
        if (this.vsmDepthPrepass != null) {
            // VSM ordering: the depth pre-pass AND the VSM frame update (page marking,
            // allocation, page-depth pool drawing, sampling uniforms) must run BEFORE
            // pipeline.render(). The flywave RTE frame re-expresses the whole world
            // relative to the camera every frame, so the page pool has to be rasterized
            // from this frame's scene transforms; the old ordering (pre-pass in the
            // pipeline before-callback, VSM update after pipeline.render()) sampled the
            // previous frame's world and made shadows lag one frame behind camera motion.
            // A static frame (same view/scene/light) skips both: renderFrameImmediate
            // returns false and the complete listener (VSM update) is not flushed.
            if (this.vsmDepthPrepass.renderFrameImmediate(scene, camera, this.passNode)) {
                this.vsmDepthPrepass.flushFrameComplete();
            }
        }
        this.pipeline.render();
        // No-op on the VSM path above; kept for hosts that flush asynchronously.
        this.vsmDepthPrepass?.flushFrameComplete();
        this.m_fsrNode?.endFrame();

        // The scene pass above is also the first shadow pass, which is what
        // creates the CSM cascade lights. If the graph was built before they
        // existed, rebuild it once so the shadow-length god-ray node compiles
        // against real cascades; onNeedsRender wakes the on-demand loop.
        if (this.m_waitingForCsmCascades && (this.csmShadowNode?.lights.length ?? 0) > 0) {
            this.m_waitingForCsmCascades = false;
            this.needsUpdate = true;
            this.onNeedsRender?.();
        }

        if (this.gpuPicking) {
            const moved =
                this.lastCameraPos.distanceToSquared(camera.position) > 0.01 ||
                this.lastCameraDir.distanceToSquared(camera.getWorldDirection(this.tmpDir)) >
                    0.0001;
            this.lastCameraPos.copy(camera.position);
            if (moved) {
                this.requestCenterDepthRead();
            }
            // Keep the query slot continuously fresh while it is in use —
            // same reliable mechanism as the center cache (per-frame refresh,
            // inFlight-throttled), instead of one-shot call-time requests.
            if (this.querySlot.px >= 0 && performance.now() - this.querySlotLastUse < 1000) {
                this.requestDepthRead(this.querySlot, this.querySlot.px, this.querySlot.py);
            }
        }
    }

    setSize(width: number, height: number): void {
        this.needsUpdate = true;
    }

    private ensureLutController(): ColorGradingLutController {
        if (this.m_lutController == null) {
            this.m_lutController = new ColorGradingLutController();
        }
        return this.m_lutController;
    }

    /**
     * Swap the color-grading LUT texture in the background. The texture slot
     * (and its domain uniforms) is shared across graph rebuilds — three's
     * `NodeSampledTexture3D.update` exchanges the bind-group texture when
     * `textureNode.value` changes — so a swap needs no rebuild, only a frame.
     * Called by MapRenderingManager when the theme LUT url changes; the url is
     * excluded from the rebuild fingerprint on purpose, otherwise every preset
     * pick would recompile the whole node graph.
     */
    setLutUrl(url: string): void {
        if (url === this.m_appliedLutUrl) {
            return;
        }
        this.m_appliedLutUrl = url;
        this.ensureLutController()
            .setLut(url)
            .then(changed => {
                if (changed) {
                    this.onNeedsRender?.();
                }
            })
            .catch(error => {
                // Keep the previous texture; allow a later sync to retry the url.
                if (this.m_appliedLutUrl === url) {
                    this.m_appliedLutUrl = undefined;
                }
                console.warn(`ViewRenderManager: failed to load LUT "${url}"`, error);
            });
    }

    dispose(): void {
        this.pipeline?.dispose();
        this.pipeline = undefined;
        this.passNode = undefined;
        this.customDepthPass?.dispose();
        this.customDepthPass = undefined;
        this.disposeGhostLayerNodes();
        this.outlineMaskPassNode = undefined;
        this.m_outlineMaskMaterial?.dispose();
        this.m_outlineMaskMaterial = undefined;
        this.lensFlareNode = undefined;
        this.aerialNode = undefined;
        this.m_cloudNode = undefined;
        this.m_cloudOverlayNode = undefined;
        this.m_vfogNode?.dispose();
        this.m_vfogNode = undefined;
        this.taaNode = undefined;
        this.m_bloomNode = undefined;
        this.ssrNode?.dispose();
        this.ssrNode = undefined;
        this.m_localExposureNode?.dispose();
        this.m_localExposureNode = undefined;
        this.ssaoNode?.dispose();
        this.ssaoNode = undefined;
        this.m_lutController?.dispose();
        this.m_lutController = undefined;
        this.m_appliedLutUrl = undefined;
        this.m_waitingForCsmCascades = false;
        this.centerSlot = createDepthSlot();
        this.querySlot = createDepthSlot();
        this.gpuPickRegistry.clear();
        this.pickSceneRoot = null;
    }

    setLensFlareConfig(config: ILensFlareConfig): void {
        const wasEnabled = this.config.lensFlare.enabled;
        this.config.lensFlare = config;
        if (this.lensFlareNode != null) {
            // Intensity fields are uniforms on the persistent flare node.
            this.lensFlareNode.setConfig(config);
        }
        // Only the arm state is baked into the graph (the flare node is
        // added/removed by `enabled`); intensity edits must not recompile.
        if (config.enabled !== wasEnabled) {
            this.needsUpdate = true;
        }
    }

    /**
     * Push uniform-fed post-effect parameters into the live graph. These
     * fields are deliberately excluded from the rebuild fingerprint in
     * `MapRenderingManager.syncConfigToViewRenderManager`: changing them never
     * alters the node structure, so a theme edit must not dispose the
     * pipeline and recompile every shader in the chain.
     *
     * Safe to call unconditionally, including while a rebuild is pending (the
     * rebuilt graph re-reads the same config; writing the old nodes is a
     * harmless no-op for the frame that is about to be replaced).
     */
    /**
     * Park a replaced SSAO node: keep it (and its render targets) alive past
     * the in-flight submit window, then dispose on a timer. Capped at 6
     * parked nodes — beyond that the oldest is disposed immediately (a drag
     * across a slider produces rebuilds faster than the reap interval, and
     * the oldest parked node is guaranteed stale by then).
     */
    private parkSSAONode(node: SSAONode): void {
        this.m_ssaoGraveyard.push({ node, at: Date.now() });
        while (this.m_ssaoGraveyard.length > 6) {
            const evicted = this.m_ssaoGraveyard.shift();
            evicted.node.dispose();
        }
        if (this.m_ssaoGraveyardTimer == null) {
            this.m_ssaoGraveyardTimer = setInterval(() => this.reapSSAOGraveyard(), 2000);
        }
    }

    private reapSSAOGraveyard(): void {
        const now = Date.now();
        this.m_ssaoGraveyard = this.m_ssaoGraveyard.filter(entry => {
            if (now - entry.at >= 4000) {
                entry.node.dispose();
                return false;
            }
            return true;
        });
        if (this.m_ssaoGraveyard.length === 0 && this.m_ssaoGraveyardTimer != null) {
            clearInterval(this.m_ssaoGraveyardTimer);
            this.m_ssaoGraveyardTimer = undefined;
        }
    }

    /**
     * Create-or-refresh the persistent IBL factor target. The TEXTURE is
     * adopted by `ssaoFactorTextureNode` exactly once and never swapped (see
     * the field comment for why the value-swap route was abandoned); a graph
     * rebuild only re-points the CONTENT node at the new build's faded-AO
     * chain (the previous build's chain is parked/disposed and must not be
     * rendered from).
     */
    private ensureSsaoIblTarget(aoChain: unknown): void {
        if (this.m_ssaoIblTarget == null) {
            this.m_ssaoIblTarget = new THREE.RenderTarget(1, 1, {
                depthBuffer: false,
                type: THREE.HalfFloatType
            });
            this.m_ssaoIblTarget.texture.name = "SSAO.IBLFactor";
            this.ssaoFactorTextureNode.value = this.m_ssaoIblTarget.texture;
        }
        // NaN guard FIRST: on scenes whose depth sampling yields NaN inside
        // the SSAO node (huge/off-view camera states, exotic mesh data), a
        // raw NaN would bake into the factor target and every AoStandard-
        // Material sampling it outputs NaN → WebGPU NaN pixels render BLACK.
        // A NaN AO sample means "no valid occlusion" → treat as white (1).
        // `equal(v, v)` is TRUE exactly for valid numbers, and select() is
        // "cond ? a : b" (r187 ConditionalNode) — so the AO chain is kept on
        // the equal=true lanes and the NaN lanes (equal=false) map to 1.
        // Branch order matters: the inverted form select(float(1), aoChain)
        // maps every VALID AO sample to 1 and kills material-mode SSAO
        // entirely (measured: factor RT uniform 1.0 while the SSAO node's
        // own RT carried 0.56-1.0 content).
        const aoSafe = (aoChain as { equal: (v: unknown) => unknown })
            .equal(aoChain)
            .select(aoChain, float(1)) as THREE.Node;
        // × on + (1-on): on=1 bakes the AO chain, on=0 bakes neutral white —
        // the mode/toggle switch is a uniform write, not a graph rebuild.
        const chain = (aoSafe as { mul: (v: unknown) => unknown })
            .mul(this.m_ssaoIblOn)
            .add(this.m_ssaoIblOn.oneMinus()) as THREE.Node;
        if (this.m_ssaoIblMaterial.fragmentNode !== chain) {
            this.m_ssaoIblMaterial.fragmentNode = chain;
            this.m_ssaoIblMaterial.needsUpdate = true;
        }
    }

    /**
     * Bake the current factor content into the persistent IBL target. Driven
     * manually in render() (see the drive comment there), like the SSAO node
     * itself — nothing in the dispatched graph updates it.
     */
    private renderSsaoIblTarget(): void {
        const rt = this.m_ssaoIblTarget;
        if (rt == null) {
            return;
        }
        const size = this.renderer.getDrawingBufferSize(_ssaoIblSizeScratch);
        if (rt.width !== size.width || rt.height !== size.height) {
            rt.setSize(size.width, size.height);
        }
        this.m_ssaoIblRendererState = THREE.RendererUtils.resetRendererState(
            this.renderer,
            this.m_ssaoIblRendererState
        );
        this.renderer.setRenderTarget(rt);
        this.m_ssaoIblQuad.render(this.renderer);
        THREE.RendererUtils.restoreRendererState(this.renderer, this.m_ssaoIblRendererState);
    }

    applyUniformParams(): void {
        if (this.m_bloomNode != null) {
            this.m_bloomNode.strength.value = this.config.bloom.intensity;
            this.m_bloomNode.radius.value = this.config.bloom.radius;
            this.m_bloomNode.threshold.value = this.config.bloom.threshold;
        }

        this.m_vignetteUniforms.offset.value = this.config.vignette.offset;
        this.m_vignetteUniforms.darkness.value = this.config.vignette.darkness;

        this.m_sharpenUniforms.amount.value = this.config.sharpen.amount;

        // `hueSaturation` has no hue term in the shader (only saturation is
        // applied), so there is nothing to write for `config.hueSaturation.hue`.
        this.m_colorGradingUniforms.brightness.value = this.config.brightnessContrast.brightness;
        this.m_colorGradingUniforms.contrast.value = this.config.brightnessContrast.contrast;
        this.m_colorGradingUniforms.saturation.value = this.config.hueSaturation.saturation;
        this.m_colorGradingUniforms.sepiaAmount.value = this.config.sepia.amount;

        if (this.m_lutController != null) {
            // Persistent controller uniform (see colorGradingLut's blend).
            this.m_lutController.opacity.value = this.config.colorGradingLUT.opacity;
        }

        // Recreated per rebuild, all params are uniforms (resolution changes
        // are applied by its own updateBefore sizing).
        this.ssrNode?.setConfig(this.config.ssr);
        this.m_localExposureNode?.setConfig(this.config.localExposure);
        this.syncDynamicResolutionSettings();

        if (this.ssaoNode != null) {
            this.ssaoNode.radius.value = this.config.ssao.radius;
            this.ssaoNode.intensity.value = this.config.ssao.intensity;
            this.ssaoNode.bias.value = this.config.ssao.bias;
            this.ssaoNode.samples.value = this.config.ssao.samples;
            this.ssaoNode.blurSharpness.value = this.config.ssao.blurSharpness;
            // JS-side props (blurEnabled gates the two blur quad passes;
            // resolutionScale feeds setSize on the next frame) — no rebuild.
            this.ssaoNode.resolutionScale = this.config.ssao.resolutionScale;
            this.m_ssaoFadeStart!.value = this.config.ssao.fadeStart;
            this.m_ssaoFadeEnd!.value = this.config.ssao.fadeEnd;
        }

        {
            const u = this.config.screenSpaceShadow;
            const su = this.screenSpaceShadowUniforms;
            su.length.value = u.length;
            su.lengthInWorldSpace.value = u.lengthInWorldSpace ? 1 : 0;
            su.castingIntensity.value = u.castingIntensity;
            su.debug.value = u.debug;
        }

        this.applyVolumetricFogParams();
    }

    /**
     * Volumetric fog VALUE fields: hot uniform writes, never a rebuild.
     * Camera/sun/sky/fog-profile values are fed per frame by
     * AtmosphereSystem; these are the direct theme knobs. Structural fields
     * (enabled/gridPixelSize/gridSizeZ/filteringQuality/localFogVolumes/
     * fogVolumes) are deliberately excluded here — they belong in the rebuild
     * signature in MapRenderingManager.syncConfigToViewRenderManager.
     */
    private applyVolumetricFogParams(): void {
        if (this.m_vfogNode == null) return;
        const u = this.config.volumetricFog;
        const vu = this.m_vfogNode.uniforms;
        _vfogColor.set(u.albedo ?? "#ffffff");
        vu.globalAlbedo.value.set(_vfogColor.r, _vfogColor.g, _vfogColor.b);
        _vfogColor.set(u.emissive ?? "#000000");
        vu.globalEmissive.value.set(_vfogColor.r, _vfogColor.g, _vfogColor.b);
        vu.extinctionScale.value = Math.max(0, u.extinctionScale ?? 1);
        vu.phaseG.value = Math.max(-0.99, Math.min(0.99, u.scatteringDistribution ?? 0.2));
        const start = Math.max(0, u.startDistance ?? 0);
        const fade = Math.max(0, u.nearFadeInDistance ?? 0);
        vu.startDistance.value = start;
        vu.maxDistance.value = Math.max(0, start + Math.max(0, u.distance ?? 60));
        // UE FogRendering.cpp:441 — 1/nearFadeInDistance, fallback 1e10 (1/m).
        vu.nearFadeInDistanceInv.value = fade > 0 ? 1 / fade : 1e10;
        // UE r.VolumetricFog.HistoryWeight (:150-156, :327) — value field,
        // structural temporal flags live in the rebuild signature instead.
        vu.historyWeight.value = Math.max(0, Math.min(1, u.historyWeight ?? 0.9));
    }

    getColorTexture(): THREE.Texture | null {
        return this.passNode?.renderTarget?.texture ?? null;
    }

    getDepthTexture(): THREE.Texture | null {
        return this.passNode?.renderTarget?.depthTexture ?? null;
    }

    /**
     * Synchronous depth lookup at the given NDC position. The screen center is
     * kept warm by render(); any other pixel is tracked by the query slot,
     * which render() refreshes EVERY FRAME while recently used (same reliable
     * mechanism as the center cache). readDepth only reads — no call-time
     * request races.
     */
    readDepth(ndc: THREE.Vector2 | THREE.Vector3): number | null {
        const slot = this.acquirePickSlot(ndc);
        if (slot === null || slot.invW === null) return null;
        return this.invWToNdcZ(slot.invW);
    }

    /**
     * Synchronous depth + pickId lookup at the given NDC position — the GPU
     * picking entry used by MapView.intersectMapObjects. Same slot mechanics
     * as {@link readDepth}.
     *
     * @returns null when no readback is available yet (cold pixel / camera
     * moved); `{ depth, pickId: 0 }` when the GPU definitively answered
     * "sky/background"; `{ depth, pickId > 0 }` when geometry was hit — the
     * pickId is the meshId registered by the owning data source.
     */
    readPickSync(ndc: THREE.Vector2 | THREE.Vector3): { depth: number; pickId: number } | null {
        const slot = this.acquirePickSlot(ndc);
        if (slot === null || slot.pickId === null || slot.invW === null) return null;
        return { depth: this.invWToNdcZ(slot.invW), pickId: slot.pickId };
    }

    /**
     * Routes an NDC position to the depth slot tracking it (center slot for
     * the screen center, query slot otherwise), triggers refreshes, and
     * applies the staleness rules. Returns the slot to read from, or null
     * when GPU picking is off / the pixel is out of bounds.
     */
    private acquirePickSlot(ndc: THREE.Vector2 | THREE.Vector3): DepthSlot | null {
        if (!this.gpuPicking || this.camera == null) return null;
        const rt = this.passNode?.renderTarget;
        if (rt == null || this.pickDepthTexIndex < 0) return null;

        const { x, y } = this.ndcToPixel(ndc, rt);
        if (x < 0 || x >= rt.width || y < 0 || y >= rt.height) return null;

        this.querySlotLastUse = performance.now();

        if (x === Math.round(rt.width * 0.5) && y === Math.round(rt.height * 0.5)) {
            const moved =
                this.centerSlot.camPos.distanceToSquared(this.camera.position) > 0.01 ||
                this.centerSlot.camDir.distanceToSquared(
                    this.camera.getWorldDirection(this.tmpDir)
                ) > 0.0001;
            if (moved) {
                this.requestDepthRead(this.centerSlot, x, y);
            }
            return this.centerSlot;
        }

        const slot = this.querySlot;
        // Retarget only when the pixel actually moved beyond tolerance — hand
        // jitter wanders ±1px between events and an exact comparison reset
        // the slot on every call, keeping it permanently cold (all MISS).
        if (Math.abs(slot.px - x) > 2 || Math.abs(slot.py - y) > 2) {
            slot.px = x;
            slot.py = y;
            slot.invW = null;
            slot.pickId = null;
            this.requestDepthRead(slot, x, y);
            return null;
        }

        // Serve only when the camera has NOT moved since the value was
        // captured: the slot's depth is 1-2 frames old (readback latency);
        // unprojecting it with the CURRENT camera mixes two poses and drifts
        // the point by the per-frame camera motion — during fast zoom (up to
        // 90% of remaining distance per frame) that put points tens of meters
        // behind walls. When moved, report a miss: the async fetch path
        // (fetchGpuDepthAsync) captures matrices at submit time and is
        // pose-consistent.
        const moved =
            slot.camPos.distanceToSquared(this.camera.position) > 0.01 ||
            slot.camDir.distanceToSquared(this.camera.getWorldDirection(this.tmpDir)) > 0.0001;
        if (moved) {
            this.requestDepthRead(slot, x, y);
            return null;
        }

        this.requestDepthRead(slot, x, y); // keep refreshing (inFlight throttles)
        return slot;
    }

    private querySlotLastUse: number = 0;

    private invWToNdcZ(invW: number): number {
        // Use the actual projection matrix instead of hand-written formula
        const zEye = -1 / invW;
        const pm = this.camera!.projectionMatrix.elements;
        const zClip = pm[10] * zEye + pm[14];
        const wClip = -zEye;
        const ndcZ = zClip / wClip;
        return ndcZ * 0.5 + 0.5;
    }

    /**
     * NDC → render-target pixel, top-left origin (WebGPU texture row 0 is the
     * top). Same convention as MapViewPoints' ndcToScreen — the inverse of
     * MapView.getNormalizedScreenCoordinates — but in render-target pixels,
     * rounded to the NEAREST pixel (ceil grabs the neighbor across 0.5px
     * boundaries, which on silhouette edges is a different surface).
     */
    private ndcToPixel(
        ndc: THREE.Vector2 | THREE.Vector3,
        rt: THREE.RenderTarget
    ): { x: number; y: number } {
        return {
            x: Math.round(((ndc.x + 1) / 2) * rt.width),
            y: Math.round(((1 - ndc.y) / 2) * rt.height)
        };
    }

    private readonly cameraNearFar: { near: number; far: number } = { near: 1, far: 1000 };

    async readDepthAsync(ndc: THREE.Vector2 | THREE.Vector3): Promise<number | null> {
        const rt = this.passNode?.renderTarget;
        if (rt == null || this.pickDepthTexIndex < 0) return null;

        const { x, y } = this.ndcToPixel(ndc, rt);
        if (x < 0 || x >= rt.width || y < 0 || y >= rt.height) return null;

        try {
            const data = await this.renderer.readRenderTargetPixelsAsync(
                rt,
                x,
                y,
                1,
                1,
                this.pickDepthTexIndex
            );
            // pickDepth packs depth (R) and pickId (G/B): G + B * 2048
            const raw = data as Uint16Array;
            const pickId = halfFloatToNumber(raw[1]) + halfFloatToNumber(raw[2]) * 2048;
            if (!(pickId > 0)) return null; // sky/background
            const invW = halfFloatToNumber(raw[0]);
            if (!isFinite(invW) || invW <= 0) return null;
            if (this.camera == null) return null;
            const zEye = -1 / invW;
            const pm = this.camera.projectionMatrix.elements;
            const zClip = pm[10] * zEye + pm[14];
            const wClip = -zEye;
            const ndcZ = zClip / wClip;
            return ndcZ * 0.5 + 0.5;
        } catch {
            return null;
        }
    }

    /**
     * The camera-relative render camera — needed to unproject GPU depth.
     */
    get pickCamera(): THREE.Camera | undefined {
        return this.camera;
    }

    private requestCenterDepthRead(): void {
        const rt = this.passNode?.renderTarget;
        if (rt == null) return;
        this.requestDepthRead(
            this.centerSlot,
            Math.round(rt.width * 0.5),
            Math.round(rt.height * 0.5)
        );
    }

    private requestDepthRead(slot: DepthSlot, x: number, y: number): void {
        // Serialize ALL depth readbacks — concurrent readRenderTargetPixelsAsync
        // calls (query slot + per-frame center refresh) trample each other's
        // results and resolve to 0, starving every consumer.
        if (slot.inFlight || this.depthReadBusy || this.pickDepthTexIndex < 0) return;
        const rt = this.passNode?.renderTarget;
        if (rt == null || this.camera == null) return;

        slot.camPos.copy(this.camera.position);
        slot.camDir.copy(this.camera.getWorldDirection(this.tmpDir));

        slot.inFlight = true;
        this.depthReadBusy = true;

        this.renderer
            .readRenderTargetPixelsAsync(rt, x, y, 1, 1, this.pickDepthTexIndex)
            .then(data => {
                // pickDepth texture packs depth and identity:
                //   R = invW (view depth), G/B = pickId split into two
                //   11-bit halves (decode: G + B * 2048). pickId 0 = sky.
                // Only serve when pickId > 0 (real geometry) AND R > 0.
                const raw = data as Uint16Array;
                const pickId = halfFloatToNumber(raw[1]) + halfFloatToNumber(raw[2]) * 2048;
                if (!(pickId > 0)) {
                    // Definitive empty (sky/background): clear any stale geometry
                    // value so consumers see a miss, not the previous hit.
                    slot.invW = null;
                    slot.pickId = 0;
                    return;
                }
                const invW = halfFloatToNumber(raw[0]);
                if (isFinite(invW) && invW > 0) {
                    slot.invW = invW;
                    slot.pickId = pickId;
                    slot.px = x;
                    slot.py = y;
                }
            })
            .catch(() => {})
            .finally(() => {
                slot.inFlight = false;
                this.depthReadBusy = false;
            });
    }

    private depthReadBusy: boolean = false;
}

function halfFloatToNumber(u16: number): number {
    const s = (u16 >> 15) & 1;
    const e = (u16 >> 10) & 0x1f;
    const f = u16 & 0x3ff;
    if (e === 0) return 0;
    if (e === 31) return f ? NaN : s ? -Infinity : Infinity;
    return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}
