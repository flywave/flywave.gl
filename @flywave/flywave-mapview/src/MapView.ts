/* Copyright (C) 2025 flywave.gl contributors */

import {
    type AtmosphereThemeConfig,
    type Env,
    type FlatTheme,
    type FontCatalogConfig,
    type NaniteThemeConfig,
    type PostEffects,
    type TextStyleDefinition,
    type Theme,
    type Value,
    MapEnv
} from "@flywave/flywave-datasource-protocol";
import { type ViewRanges } from "@flywave/flywave-datasource-protocol/ViewRanges";
import {
    type GeoBoxExtentLike,
    type Projection,
    type SphereProjection,
    type TilingScheme,
    type Vector3Like,
    EarthConstants,
    GeoBox,
    GeoCoordinates,
    GeoPolygon,
    isGeoBoxExtentLike,
    isGeoCoordinatesLike,
    isVector3Like,
    mercatorProjection,
    OrientedBox3,
    ProjectionType
} from "@flywave/flywave-geoutils";
import { type GeoCoordLike } from "@flywave/flywave-geoutils/coordinates/GeoCoordLike";
import { type RendererCapabilities } from "@flywave/flywave-materials";
import {
    type TaskQueue,
    type UriResolver,
    assert,
    getOptionValue,
    LoggerManager,
    LogLevel,
    PerformanceTimer
} from "@flywave/flywave-utils";
import * as THREE from "three/webgpu";
import { type Renderer, type WebGPURendererParameters, WebGPURenderer } from "three/webgpu";

import { AnimatedExtrusionHandler } from "./AnimatedExtrusionHandler";
import { BackgroundDataSource } from "./BackgroundDataSource";
import { CameraAnimationBuilder } from "./camera/CameraAnimationBuilder";
import { CameraKeyTrackAnimation, ControlPoint } from "./camera/CameraKeyTrackAnimation";
import type { FlyToBoundsOptions, FlyToOptions } from "./camera/FlyTo";
import { CameraMovementDetector } from "./CameraMovementDetector";
import { CameraUtils } from "./CameraUtils";
import { type ClipPlanesEvaluator, createDefaultClipPlanesEvaluator } from "./ClipPlanesEvaluator";
import {
    type IMapAntialiasSettings,
    type IMapRenderingManager,
    MapRenderingManager
} from "./composing";
import { installCoalescedUniformUploads } from "./composing/CoalescedUniformBackend";
import { PrewarmCoordinator, type PrewarmStatus } from "./composing/PrewarmCoordinator";
import { collectNaniteInstances } from "./composing/nanite/collectNaniteInstances";
import { installAtomicVec2UAdapterProxy } from "./composing/nanite/NaniteAtomicFeature";
import type { NaniteMesh } from "./composing/nanite/NaniteMesh";
import { NaniteRenderer } from "./composing/nanite/NaniteRenderer";
import { NaniteSystem } from "./composing/nanite/NaniteSystem";
import type { NaniteViewSize } from "./composing/nanite/NaniteViewSize";
import type { IDecalDef, IFogLightDef } from "./composing/vrm/ViewRenderTypes";
import { ConcurrentDecoderFacade } from "./ConcurrentDecoderFacade";
import { ConcurrentTilerFacade } from "./ConcurrentTilerFacade";
import { CopyrightInfo } from "./copyrights/CopyrightInfo";
import { type DataSource, type TerrainDataSource } from "./DataSource";
import { type ElevationProvider } from "./ElevationProvider";
import { type ElevationRangeSource } from "./ElevationRangeSource";
import { type DispatcherEvent, EventDispatcher } from "./EventDispatcher";
import {
    type FovCalculation,
    DEFAULT_FOV_CALCULATION,
    MAX_FOV_DEG,
    MIN_FOV_DEG
} from "./FovCalculation";
import { FrustumIntersection } from "./FrustumIntersection";
import { overlayOnElevation } from "./geometry/overlayOnElevation";
import { TileGeometryManager } from "./geometry/TileGeometryManager";
import { HlodSystem, type HlodSystemOptions } from "./hlod/HlodSystem";
import { MapViewImageCache } from "./image/MapViewImageCache";
import { type IntersectParams } from "./IntersectParams";
import { MapAnchors } from "./MapAnchors";
import { MapViewEnvironment } from "./MapViewEnvironment";
import { type MapViewFog } from "./MapViewFog";
import { MapViewTaskScheduler } from "./MapViewTaskScheduler";
import { MapViewThemeManager } from "./MapViewThemeManager";
import { type PickResult, PickHandler } from "./PickHandler";
import { PoiManager } from "./poi/PoiManager";
import { PoiTableManager } from "./poi/PoiTableManager";
import { PolarTileDataSource } from "./PolarTileDataSource";
import { type MapRenderState, readMapRenderState } from "./MapRenderState";
import { ScreenProjector } from "./ScreenProjector";
import { type FrameStats, PerformanceStatistics } from "./Statistics";
import { SurfaceCapturePass } from "./surface-capture/SurfaceCapturePass";
import { MapViewState } from "./text/MapViewState";
import { type TextElement } from "./text/TextElement";
import { TextElementsRenderer } from "./text/TextElementsRenderer";
import { type TextElementsRendererOptions } from "./text/TextElementsRendererOptions";
import { type Tile } from "./Tile";
import { TileObjectRenderer } from "./TileObjectsRenderer";
import { MapViewUtils } from "./Utils";
import {
    type VisibleTileSetOptions,
    ResourceComputationType,
    VisibleTileSet
} from "./VisibleTileSet";
import { type WorldPositionOptions } from "./WorldPositionOptions";

// `process` is provided globally by @types/node (see tsconfig types: ["node"]).

// Cache value, because access to process.env.NODE_ENV is SLOW!
const isProduction = process.env.NODE_ENV === "production";
if (isProduction) {
    // In production: silence logging below error.
    LoggerManager.instance.setLogLevelForAll(LogLevel.Error);
} else {
    // In dev: silence logging below log (silences "debug" and "trace" levels).
    LoggerManager.instance.setLogLevelForAll(LogLevel.Log);
}
export enum TileTaskGroups {
    FETCH_AND_DECODE = "fetch",
    //DECODE = "decode",
    CREATE = "create"
    //UPLOAD = "upload"
}

export enum MapViewEventNames {
    /** Called before this `MapView` starts to render a new frame. */
    Update = "update",
    /** Called when the WebGL canvas is resized. */
    Resize = "resize",
    /** Called when the frame is about to be rendered. */
    Render = "render",
    /** Called when the frame is about to be rendered. */
    WillRender = "will-render",
    /** Called after a frame has been rendered. */
    AfterRender = "didrender",
    /** Called after the first frame has been rendered. */
    FirstFrame = "first-render",
    /**
     * Called when the rendered frame was complete, i.e. all the necessary tiles and resources
     * are loaded and rendered.
     */
    FrameComplete = "frame-complete",
    /** Called when the theme has been loaded with the internal {@link ThemeLoader}. */
    ThemeLoaded = "theme-loaded",
    /** Called when the animation mode has started. */
    AnimationStarted = "animation-started",
    /** Called when the animation mode has stopped. */
    AnimationFinished = "animation-finished",
    /** Called when a camera interaction has been detected. */
    MovementStarted = "movement-started",
    /** Called when a camera interaction has been stopped. */
    MovementFinished = "movement-finished",
    /** Called when a data source has been connected or failed to connect. */
    DataSourceConnect = "datasource-connect",
    /** Emitted when copyright info of rendered map has been changed. */
    CopyrightChanged = "copyright-changed",
    /** Called when the WebGL context is lost. */
    ContextLost = "webglcontext-lost",
    /** Called when the WebGL context is restored. */
    ContextRestored = "webglcontext-restored",
    /** Called when camera position has been changed. */
    CameraPositionChanged = "camera-changed",
    /** Called when dispose has been called, before any cleanup is done. */
    Dispose = "dispose"
}

const logger = LoggerManager.instance.create("MapView");
const DEFAULT_CAM_NEAR_PLANE = 0.1;
const DEFAULT_CAM_FAR_PLANE = 4000000;
const DEFAULT_MIN_ZOOM_LEVEL = 1;

/**
 * Default maximum zoom level.
 */
const DEFAULT_MAX_ZOOM_LEVEL = 20;

/**
 * Default minimum camera height.
 */
const DEFAULT_MIN_CAMERA_HEIGHT = 20;
/**
 * Wall-resting dead zone for the bounds/altitude clamps, in degrees. A camera resting
 * exactly on a wall re-reads a few ulps past it after the geo round-trip every frame;
 * correcting that sub-noise overshoot would loop forever and keep flagging the pose as
 * externally rewritten (which zeroes MapControls' smooth-zoom damping — the wheel would
 * die while resting on a wall). Overshoots below this are left alone.
 */
const CAM_WALL_EPS = 1e-9;
/** Wall-resting dead zone for altitude clamps, in meters. */
const CAM_WALL_ALT_EPS = 1e-6;

/**
 * Style set used by {@link PolarTileDataSource} by default.
 */
const DEFAULT_POLAR_STYLE_SET_NAME = "polar";

/**
 * WebGPU spec default for `maxColorAttachmentBytesPerSample`.
 */
const DEFAULT_MAX_COLOR_ATTACHMENT_BYTES = 32;

// The VRM scene pass can bind up to 5 RGBA16Float MRT channels at once
// (output + TAA velocity + bloom intensity + outline mask / viewZ + pickDepth),
// i.e. 40 B per sample — above the WebGPU default of 32. Probed once per page
// and passed as requiredLimits when the adapter supports more.
let maxColorAttachmentBytesPerSample = DEFAULT_MAX_COLOR_ATTACHMENT_BYTES;
/** 适配器的 maxBufferSize（nanite 全局压实缓冲在大资产 ×256 实例下可达
 *  数百 MB，超 WebGPU 默认 256MB 上限——GPUValidationError 刷屏整树不画）。
 *  0 = 未探测（WebGL 回退 / 无 adapter）。 */
let adapterMaxBufferSize = 0;
/** 适配器的 maxStorageBufferBindingSize（nanite compact 作 compute storage 绑定的上限）。 */
let adapterMaxStorageBufferBindingSize = 0;
/** 适配器的 maxStorageBuffersPerShaderStage（软光栅 compute 内核加入 alpha 测试
 *  的 uvs 绑定后达 9 条 storage binding，超 WebGPU 默认 8——管线创建失败硬墙）。 */
let adapterMaxStorageBuffersPerShaderStage = 0;
/** 适配器的 maxTextureDimension2D（WebGPU 默认 8192；TSR 的历史图集把 FrameStorageCount
 *  个 slice 竖向叠在一张 2D 纹理里，200% history × 4 slice 在输出高度 > 1024 时就越过默认
 *  上限而被降级——请求适配器自己的上限（桌面 Metal 常见 16384）把门槛抬到 2048）。 */
let adapterMaxTextureDimension2D = 0;
/** 适配器的 maxComputeWorkgroupStorageSize（WebGPU 默认 16384；TSR 的 LDS 平铺拒绝
 *  网络 16×16 tile 需要 32 KiB——请求适配器上限，取不到时 TSR 自动退到 10×10 tile）。 */
let adapterMaxComputeWorkgroupStorageSize = 0;
/** 适配器的 maxStorageTexturesPerShaderStage（WebGPU 默认 4；UE 的 RejectShading
 *  一个 pass 写 7 个 UAV，TSR 合并内核需要最多 8 个——请求适配器上限）。 */
let adapterMaxStorageTexturesPerShaderStage = 0;
/** 适配器的 maxComputeInvocationsPerWorkgroup（WebGPU 默认 256；UE 的 TSR tile
 *  是 32×32，按 lane 配置需要 512–1024 线程/workgroup——请求适配器上限）。 */
let adapterMaxComputeInvocationsPerWorkgroup = 0;
let adapterMaxComputeWorkgroupSizeX = 0;

/**
 * Queries the adapter's `maxColorAttachmentBytesPerSample` so the device can be
 * requested with it (three reads `parameters.requiredLimits` inside `init()`).
 * Best effort: on failure the spec default is kept. See
 * https://www.w3.org/TR/webgpu/#limits-maxColorAttachmentBytesPerSample
 */
async function resolveColorAttachmentLimit(forceWebGL: boolean): Promise<void> {
    if (forceWebGL || typeof navigator === "undefined" || !("gpu" in navigator)) {
        return;
    }
    // nanite 可见性缓冲的 64 位原子特性：在任何 requestAdapter 之前包一层
    // 适配器代理（幂等），device 创建时并入 requiredFeatures
    installAtomicVec2UAdapterProxy();
    try {
        // No DOM WebGPU typings guaranteed across build targets.
        const gpu = (navigator as unknown as { gpu?: { requestAdapter?: () => Promise<unknown> } })
            .gpu;
        const adapter = await gpu?.requestAdapter?.();
        const limits = (
            adapter as {
                limits?: {
                    maxColorAttachmentBytesPerSample?: number;
                    maxBufferSize?: number;
                    maxStorageBufferBindingSize?: number;
                    maxStorageBuffersPerShaderStage?: number;
                    maxTextureDimension2D?: number;
                    maxComputeWorkgroupStorageSize?: number;
                    maxStorageTexturesPerShaderStage?: number;
                    maxComputeInvocationsPerWorkgroup?: number;
                    maxComputeWorkgroupSizeX?: number;
                };
            } | null
        )?.limits;
        if (typeof limits?.maxColorAttachmentBytesPerSample === "number") {
            maxColorAttachmentBytesPerSample = limits.maxColorAttachmentBytesPerSample;
        }
        if (typeof limits?.maxBufferSize === "number") {
            adapterMaxBufferSize = limits.maxBufferSize;
        }
        // nanite compact 同时作为 compute 的 storage 绑定：绑定大小上限也要一并
        // 提升（默认 128MB，与 maxBufferSize 是两道独立的墙）
        if (typeof limits?.maxStorageBufferBindingSize === "number") {
            adapterMaxStorageBufferBindingSize = limits.maxStorageBufferBindingSize;
        }
        // 软光栅 compute 内核的 storage 绑定数（alpha 测试的 uvs 加入后 = 9，
        // 超 WebGPU 默认 8；适配器支持更高时一并请求）
        if (typeof limits?.maxStorageBuffersPerShaderStage === "number") {
            adapterMaxStorageBuffersPerShaderStage = limits.maxStorageBuffersPerShaderStage;
        }
        if (typeof limits?.maxTextureDimension2D === "number") {
            adapterMaxTextureDimension2D = limits.maxTextureDimension2D;
        }
        if (typeof limits?.maxComputeWorkgroupStorageSize === "number") {
            adapterMaxComputeWorkgroupStorageSize = limits.maxComputeWorkgroupStorageSize;
        }
        if (typeof limits?.maxStorageTexturesPerShaderStage === "number") {
            adapterMaxStorageTexturesPerShaderStage = limits.maxStorageTexturesPerShaderStage;
        }
        if (typeof limits?.maxComputeInvocationsPerWorkgroup === "number") {
            adapterMaxComputeInvocationsPerWorkgroup = limits.maxComputeInvocationsPerWorkgroup;
        }
        if (typeof limits?.maxComputeWorkgroupSizeX === "number") {
            adapterMaxComputeWorkgroupSizeX = limits.maxComputeWorkgroupSizeX;
        }
    } catch {
        // Keep the default — pipeline creation errors are reported by three.
    }
}

/**
 * The type of `RenderEvent`.
 */
export interface RenderEvent extends DispatcherEvent {
    type: MapViewEventNames;
    time?: number;
}

const cache = {
    vector2: [new THREE.Vector2()],
    vector3: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()],
    rayCaster: new THREE.Raycaster(),
    groundPlane: new THREE.Plane(),
    groundSphere: new THREE.Sphere(undefined, EarthConstants.EQUATORIAL_RADIUS),
    matrix4: [new THREE.Matrix4(), new THREE.Matrix4()],
    transform: [
        {
            position: new THREE.Vector3(),
            xAxis: new THREE.Vector3(),
            yAxis: new THREE.Vector3(),
            zAxis: new THREE.Vector3()
        }
    ],
    color: new THREE.Color()
};

/**
 * Hint for the WebGL implementation on which power mode to prefer.
 *
 * @see https://www.khronos.org/registry/webgl/specs/latest/1.0/#5.14.12
 */
export enum MapViewPowerPreference {
    /** Default value. */
    Default = "default",
    /** Lower power mode, used to conserve energy. */
    LowPower = "low-power",
    /** Maximum performance. */
    HighPerformance = "high-performance"
}

/**
 * User configuration for the {@link MapView}.
 */
export interface MapViewOptions extends TextElementsRendererOptions, Partial<LookAtParams> {
    /**
     * The canvas element used to render the scene.
     */
    canvas: HTMLCanvasElement;

    /**
     * Coalesces per-object uniform buffer uploads into a single transport per
     * frame (WebGPU backend only). Reduces the number of `queue.writeBuffer`
     * calls from one per visible render object to one per frame. Default is
     * `true`; set to `false` to fall back to three's per-object uploads.
     */
    uniformCoalescing?: boolean;

    /**
     * Optional rendering context.
     */
    context?: WebGLRenderingContext;

    /**
     * `true` if the canvas contains an alpha (transparency) buffer or not. Default is `false`.
     */
    alpha?: boolean;

    /**
     * If `true`adds a Background Mesh for each tile
     *
     * @default `false`
     */
    addBackgroundDatasource?: boolean;

    /**
     * Whether the native renderer antialiasing (MSAA) should be enabled.
     *
     * With MSAA enabled the renderer samples default to 4 and every VRM scene
     * pass render target inherits that sample count (PassNode.setup).
     *
     * Default is `false` — MSAA costs 8x on alpha-tested foliage (discard
     * disables early-z, and the multisample depth/coverage machinery amplifies
     * layered leaf-card overdraw; measured 109ms vs 7ms on the same view), and
     * it forces multisampled scene depth, which WebGPU cannot sample in
     * compute (HZB occlusion culling silently dies). Anti-aliasing therefore
     * defaults to the post-process SMAA path (MapRenderingManager resolves an
     * unspecified mode to "smaa"). Opt in with `true` for geometry-heavy
     * scenes without masked foliage.
     *
     * @default `false`
     */
    enableNativeWebglAntialias?: boolean;

    /**
     * Antialias settings for the map rendering. It is better to disable the native antialiasing if
     * the custom antialiasing is enabled.
     */
    customAntialiasSettings?: IMapAntialiasSettings;

    useMapRenderingManager?: (
        width: number,
        height: number,
        mapView: MapView
    ) => MapRenderingManager;

    /**
     * Force the renderer to use the WebGL2 backend even if WebGPU is available.
     *
     * When `false` or `undefined`, the renderer attempts to use WebGPU first and
     * falls back to WebGL2 automatically.
     *
     * @default `false`
     */
    forceWebGL?: boolean;
    /**
     * `Projection` used by the `MapView`.
     *
     * The default value is [[mercatorProjection]].
     */
    projection?: Projection;

    /**
     * The URL of the script that the decoder worker runs. The default URL is
     * `./decoder.bundle.js`.
     *
     * Relative URIs are resolved to full URL using the document's base URL
     * (see: https://www.w3.org/TR/WD-html40-970917/htmlweb.html#h-5.1.2).
     */
    decoderUrl?: string;

    /**
     * The number of Web Workers used to decode data. The default is
     * CLAMP(`navigator.hardwareConcurrency` - 1, 1, 2).
     */
    decoderCount?: number;

    /**
     * The {@link @flywave/flywave-datasource-protocol#Theme} used by Mapview.
     *
     * This Theme can be one of the following:
     *  - `string` : the URI of the theme file used to style this map
     *  - `Theme` : the `Theme` object already loaded
     *  - `Promise<Theme>` : the future `Theme` object
     *  - `undefined` : the theme is not yet set up, but can be set later. Rendering waits until
     *     the theme is set.
     *
     * **Note:** Layers that use a theme do not render any content until that theme is available.
     *
     * Relative URIs are resolved to full URL using the document's base URL
     * (see: https://www.w3.org/TR/WD-html40-970917/htmlweb.html#h-5.1.2).
     *
     * Custom URIs (of theme itself and of resources referenced by theme) may be resolved with help
     * of [[uriResolver]].
     *
     * @see {@link ThemeLoader.load} for details how theme is loaded
     */
    theme?: string | Theme | FlatTheme | Promise<Theme>;

    /**
     *
     */
    useThemeManager?: (
        mapView: MapView,
        uriResolver: UriResolver | undefined
    ) => MapViewThemeManager;

    /**
     *
     */
    useMapViewEnvironment?: (mapView: MapView, options: MapViewOptions) => MapViewEnvironment;
    /**
     * Resolve `URI` referenced in `MapView` assets using this resolver.
     *
     * Use, to support application/deployment specific `URI`s into actual `URLs` that can be loaded
     * with `fetch`.
     *
     * Example:
     * ```
     * uriResolver: new PrefixMapUriResolver({
     *     "local://poiMasterList": "/assets/poiMasterList.json",
     *        // will match only 'local//:poiMasterList' and
     *        // resolve to `/assets/poiMasterList.json`
     *     "local://icons/": "/assets/icons/"
     *        // will match only 'local//:icons/ANYPATH' (and similar) and
     *        // resolve to `/assets/icons/ANYPATH`
     * })
     * ```
     *
     * @see {@link @flywave/flywave-utils#UriResolver}
     * @See {@link @flywave/flywave-utils#PrefixMapUriResolver}
     */
    uriResolver?: UriResolver;

    /**
     * The minimum zoom level; default is `1`.
     */
    minZoomLevel?: number;

    /**
     * Determines the minimum camera height, in meters.
     */
    minCameraHeight?: number;

    /**
     * Enforce {@link MapView.minCameraHeight} as a per-frame floor: the camera altitude
     * never drops below `minCameraHeight` above the ground elevation (above the reference
     * surface when the elevation is unknown). The default `false` keeps the recovery-only
     * behavior — only a genuinely buried camera (clearance below zero) is lifted — which
     * suits top-down map usage; 3D scene / digital-twin views enable the floor so the
     * camera can never clip below the ground plane.
     */
    minCameraHeightFloor?: boolean;

    /**
     * Maximum camera altitude in meters above the projection reference surface. The camera
     * is pushed back down along the surface normal when its altitude exceeds the ceiling.
     * `undefined` (default) leaves the zoom-out unbounded.
     */
    maxCameraHeight?: number;

    /**
     * The maximum zoom level. The default is `14`.
     */
    maxZoomLevel?: number;

    /**
     * User-defined camera clipping planes distance evaluator.
     * If not defined, {@link TiltViewClipPlanesEvaluator} will be used by {@link MapView}.
     *
     * @default {@link TiltViewClipPlanesEvaluator}
     */
    clipPlanesEvaluator?: ClipPlanesEvaluator;

    /**
     * Set to true to extend the frustum culling. This improves the rejection of some tiles, which
     * normal frustum culling cannot detect. You can disable this property to measure performance.
     *
     * @default true
     */
    extendedFrustumCulling?: boolean;

    /**
     * The maximum number of tiles rendered from one data source at a time.
     *
     * @default See [[MapViewDefaults.maxVisibleDataSourceTiles]].
     */
    maxVisibleDataSourceTiles?: number;

    /**
     * Size of a tile cache for one data source.
     *
     * @default See [[MapViewDefaults.tileCacheSize]].
     */
    tileCacheSize?: number;

    /**
     * Specify if the cache should be counted in tiles or in megabytes.
     *
     * @see [[MapViewDefaults.resourceComputationType]].
     */
    resourceComputationType?: ResourceComputationType;

    /**
     * Limits the number of reduced zoom levels (lower detail)
     * to be searched for fallback tiles.
     *
     * When zooming in, newly elected tiles may have not
     * yet loaded. {@link MapView} searches through
     * the tile cache for tiles ready to be displayed in
     * lower zoom levels. The tiles may be
     * located shallower in the quadtree.
     *
     * To disable a cache search, set the value to `0`.
     *
     * @default [[MapViewDefaults.quadTreeSearchDistanceUp]]
     */
    quadTreeSearchDistanceUp?: number;

    /**
     * Limits the number of higher zoom levels (more detailed)
     * to be searched for fallback tiles.
     *
     * When zooming out, newly elected tiles may have not
     * yet loaded. {@link MapView} searches through
     * the tile cache for tiles ready to be displayed in
     * higher zoom levels. These tiles may be
     * located deeper in the quadtree.
     *
     * To disable a cache search, set the value to `0`.
     *
     * @default [[MapViewDefaults.quadTreeSearchDistanceDown]]
     */
    quadTreeSearchDistanceDown?: number;

    /**
     * Set to `true` to measure performance statistics.
     */
    enableStatistics?: boolean;

    /**
     * Preserve the buffers until they are cleared manually or overwritten.
     *
     * Set to `true` in order to copy {@link MapView} canvas contents
     * to an image or another canvas.
     *
     * @default `false`.
     * @see https://threejs.org/docs/#api/renderers/WebGLRenderer.preserveDrawingBuffer
     */
    preserveDrawingBuffer?: boolean;

    /**
     * @deprecated Not needed anymore, roads can be picked by default.
     */
    enableRoadPicking?: boolean;

    /**
     * Set to `true` to allow picking of technique information associated with objects.
     */
    enablePickTechnique?: boolean;

    /**
     * Maximum timeout, in milliseconds, before a [[MOVEMENT_FINISHED_EVENT]] is sent after the
     * latest frame with a camera movement. The default is 300ms.
     */
    movementThrottleTimeout?: number;

    /**
     * How to calculate the Field of View, if not specified, then
     * [[DEFAULT_FOV_CALCULATION]] is used.
     */
    fovCalculation?: FovCalculation;

    /*
     * An array of ISO 639-1 language codes for data sources.
     */
    languages?: string[];

    /**
     * Sets the data sources to use specific country point of view (political view).
     *
     * This option may result in rendering different country borders then commonly accepted for
     * some regions and it mainly regards to so called __disputed borders__. Although not all
     * data sources or themes may support it.
     *
     * @note Country code should be coded in lower-case ISO 3166-1 alpha-2 standard, if this option
     * is `undefined` the majority point of view will be used.
     */
    politicalView?: string;

    /**
     * Set fixed pixel ratio for rendering. Useful when rendering on high resolution displays with
     * low performance GPUs that may be fill-rate limited.
     * @default `window.devicePixelRatio`
     */
    pixelRatio?: number;

    /**
     * Set fixed pixel ratio for rendering when the camera is moving or an animation is running.
     * Useful when rendering on high resolution displays with low performance GPUs that may be
     * fill-rate limited.
     *
     * If a value is specified, a low resolution render pass is used to render the scene into a
     * low resolution render target, before it is copied to the screen.
     *
     * A value of `undefined` disables the low res render pass. Values between 0.5 and
     * `window.devicePixelRatio` can be tried to give  good results. The value should not be larger
     * than `window.devicePixelRatio`.
     *
     * @note Since no anti-aliasing is applied during dynamic rendering with `dynamicPixelRatio`
     * defined, visual artifacts may occur, especially with thin lines..
     *
     * @note The resolution of icons and text labels is not affected.
     *
     * @default `undefined`
     */
    dynamicPixelRatio?: number;

    /**
     * Set maximum FPS (Frames Per Second). If VSync in enabled, the specified number may not be
     * reached, but instead the next smaller number than `maxFps` that is equal to the refresh rate
     * divided by an integer number.
     *
     * E.g.: If the monitors refresh rate is set to 60hz, and if `maxFps` is set to a value of `40`
     * (60hz/1.5), the actual used FPS may be 30 (60hz/2). For displays that have a refresh rate of
     * 60hz, good values for `maxFps` are 30, 20, 15, 12, 10, 6, 3 and 1. A value of `0` is ignored.
     */
    maxFps?: number;

    /**
     * Enable map repeat for planar projections.
     * If `true`, map will be repeated in longitudinal direction continuously.
     * If `false`, map will end on lon -180 & 180 deg.
     *
     * @default `true`
     */
    tileWrappingEnabled?: boolean;

    /**
     * Set tiling scheme for [[BackgroundDataSource]]
     */
    backgroundTilingScheme?: TilingScheme;

    /**
     * Should be the {@link PolarTileDataSource} used on spherical projection.
     * Default is `true`.
     */
    enablePolarDataSource?: boolean;

    /**
     * The name of the [[StyleSet]] used by {@link PolarTileDataSource}
     * to evaluate for the decoding.
     * Default is `"polar"`.
     */
    polarStyleSetName?: string;

    /**
     * Storage level offset of regular tiles from reference datasource to align
     * {@link PolarTileDataSource} tiles to.
     * Default is `-1`.
     */
    polarGeometryLevelOffset?: number;

    /**
     * Hint for the WebGL implementation on which power mode to prefer.
     */
    powerPreference?: MapViewPowerPreference;

    /**
     * Set to `true` to allow rendering scene synchronously.
     *
     * By calling `renderSync()` scene draws immediately, opposite to default case when
     * `update` method requests redraw and waits for the next animation frame.
     *
     * You need to set up your own render loop controller.
     * Event `MapViewEventNames.Update` fired when {@link MapView} requests for an redraw.
     * E.g.: When tiles loaded asynchronously and ready for rendering.
     *
     * @note Internal `maxFps` will be overridden and may not work properly as `renderSync`
     * intended to be called from external render loop.
     *
     * @default false.
     */
    synchronousRendering?: boolean;

    /**
     * Set true to enable rendering mixed levels of detail (increases rendering performance).
     * If not set will enable mixed levels of detail for spherical projection
     * and disable for other projections.
     *
     * @default undefined
     */
    enableMixedLod?: boolean;

    /**
     * If enableMixedLod is `true`, this value will be used to calculate the minimum Pixel Size of a
     * tile regarding to the screen size. When the area of a tile is smaller then this calculated
     * area on the screen, the subdivision of tiles is stopped and therefore higher level tiles will
     * be rendered instead.
     * @beta
     *
     * @default 256
     */
    lodMinTilePixelSize?: number;

    /**
     * Enable shadows in the map. Shadows will only be casted on features that use the "standard"
     * or "extruded-polygon" technique in the map theme.
     * @default false
     */
    enableShadows?: boolean;

    /**
     * Number of cascades for the atmosphere sun shadow. Fewer cascades reduce
     * per-frame shadow draw calls (`cascades × casters`).
     *
     * Constructor-time only: the cascade lights are created on the first shadow
     * pass, so this cannot be changed safely later. Range `2`–`4`.
     * @default 4
     */
    shadowCascades?: number;

    /**
     * Resolution (width = height, pixels) of each sun-shadow cascade map.
     * Constructor-time only. Range `256`–`4096`, snapped to a power of two.
     * @default 2048
     */
    shadowMapSize?: number;

    /**
     * Sun shadow filter. three r186 removed `PCFSoftShadowMap` from
     * WebGPURenderer; `PCFShadowMap` is the soft filter now, so both values
     * resolve to it. Can also be overridden at runtime via
     * `theme.atmosphere.sunShadowFilter`.
     * @default "pcf-soft"
     */
    shadowFilter?: "pcf" | "pcf-soft";

    /**
     * Maximum distance (meters) that receives sun shadows. When omitted the
     * engine derives it from the scene extent and camera height. `0` means
     * automatic. Can also be overridden via `theme.atmosphere.sunShadowMaxDistance`.
     */
    shadowMaxDistance?: number;

    /**
     * Enable throttling for the TaskScheduler
     * @default false
     * @beta
     */
    throttlingEnabled?: boolean;

    /**
     * If set, the view will constrained within the given bounds in geo coordinates.
     */
    maxBounds?: GeoBox;

    maxGeometryHeight?: number;

    minGeometryHeight?: number;

    /**
     * Options for the atmosphere system (including `heightFog`).
     *
     * Applied as the base layer under the theme's `atmosphere` section: the
     * theme overrides these values per key (recursively for nested sections
     * such as `heightFog`), matching the convention that the theme is
     * authoritative over constructor options.
     */
    atmosphereOptions?: AtmosphereThemeConfig;

    /**
     * Enable GPU depth readback for camera collision and world position queries.
     * @default true
     */
    enableGpuPicking?: boolean;
}

/**
 * Default settings used by {@link MapView} collected in one place.
 * @internal
 */
const MapViewDefaults = {
    projection: mercatorProjection,
    addBackgroundDatasource: false,

    maxVisibleDataSourceTiles: 400,
    extendedFrustumCulling: true,

    tileCacheSize: 200,
    resourceComputationType: ResourceComputationType.EstimationInMb,
    quadTreeSearchDistanceUp: 3,
    quadTreeSearchDistanceDown: 2,

    pixelRatio:
        typeof window !== "undefined" && window.devicePixelRatio !== undefined
            ? window.devicePixelRatio
            : 1.0,
    target: new GeoCoordinates(25, 0),
    zoomLevel: 5,
    tilt: 0,
    heading: 0,
    theme: {},
    maxTilesPerFrame: 0
};

/**
 * Parameters for {@link (MapView.lookAt:WITH_PARAMS)}.
 */
export interface LookAtParams {
    /**
     * Target/look at point of the MapView.
     *
     * @note If the given point is not on the ground (altitude != 0) {@link MapView} will do a
     * raycasting internally to find a target on the ground.
     *
     * As a consequence {@link MapView.target} and {@link MapView.zoomLevel}
     * will not match the values
     * that were passed into the {@link (MapView.lookAt:WITH_PARAMS)} method.
     * @default `new GeoCoordinates(25, 0)` in {@link MapView.constructor} context.
     * @default {@link MapView.target} in {@link (MapView.lookAt:WITH_PARAMS)} context.
     */
    target: GeoCoordLike;

    /**
     * Fit MapView to these boundaries.
     *
     * If specified, `zoomLevel` and `distance` parameters are ignored and `lookAt` calculates best
     * `zoomLevel` to fit given bounds.
     *
     * * if `bounds` is {@link @flywave/flywave-geoutils#GeoBox}, then `lookAt`
     *   use {@link LookAtParams.target} or `bounds.target` and
     *   ensure whole box is visible
     *
     * * if `bounds` is {@link @flywave/flywave-geoutils#GeoPolygon}, then `lookAt`
     *   use `bounds.getCentroid()` and ensure whole polygon is visible
     *
     * * if `bounds` is {@link @flywave/flywave-geoutils#GeoBoxExtentLike},
     *   then `lookAt` will use {@link LookAtParams.target} or
     *   current {@link MapView.target} and ensure whole extents are visible
     *
     * * if `bounds` is [[GeoCoordLike]][], then `lookAt` will use {@link LookAtParams.target} or
     *   calculated `target` as center of world box covering given points and ensure all points are
     *   visible
     *
     * Note in sphere projection some points are not visible if you specify bounds that span more
     * than 180 degrees in any direction.
     *
     * @see {@link (MapView.lookAt:WITH_PARAMS)} for details on how `bounds`
     *      interact with `target` parameter
     */
    bounds: GeoBox | GeoBoxExtentLike | GeoCoordLike[] | GeoPolygon;

    /**
     * Camera distance to the target point in world units.
     * @default zoomLevel defaults will be used if not set.
     */
    distance: number;

    /**
     * Zoomlevel of the MapView.
     * @note Takes precedence over distance.
     * @default 5 in {@link MapView.constructor} context.
     * @default {@link MapView.zoomLevel} in {@link (MapView.lookAt:WITH_PARAMS)} context.
     */
    zoomLevel: number;

    /**
     * Tilt angle in degrees. 0 is top down view.
     * @default 0 in {@link MapView.constructor} context.
     * @default {@link MapView.tilt} in {@link (MapView.lookAt:WITH_PARAMS)} context.
     * @note Maximum supported tilt is 89°
     */
    tilt: number;

    /**
     * Heading angle in degrees and clockwise. 0 is north-up.
     * @default 0 in {@link MapView.constructor} context.
     * @default {@link MapView.heading} in {@link (MapView.lookAt:WITH_PARAMS)} context.
     */
    heading: number;
}

/**
 * The core class of the library to call in order to create a map visualization. It needs to be
 * linked to datasources.
 */
export class MapView extends EventDispatcher {
    /**
     * Keep the events here to avoid a global reference to MapView (and thus prevent garbage collection).
     */
    private readonly UPDATE_EVENT: RenderEvent = { type: MapViewEventNames.Update };
    private readonly RENDER_EVENT: RenderEvent = { type: MapViewEventNames.Render };
    private readonly WILL_RENDER_EVENT: RenderEvent = { type: MapViewEventNames.WillRender };
    private readonly DID_RENDER_EVENT: RenderEvent = { type: MapViewEventNames.AfterRender };
    private readonly FIRST_FRAME_EVENT: RenderEvent = { type: MapViewEventNames.FirstFrame };
    private readonly FRAME_COMPLETE_EVENT: RenderEvent = {
        type: MapViewEventNames.FrameComplete
    };

    private readonly THEME_LOADED_EVENT: RenderEvent = {
        type: MapViewEventNames.ThemeLoaded
    };

    private readonly ANIMATION_STARTED_EVENT: RenderEvent = {
        type: MapViewEventNames.AnimationStarted
    };

    private readonly ANIMATION_FINISHED_EVENT: RenderEvent = {
        type: MapViewEventNames.AnimationFinished
    };

    private readonly MOVEMENT_STARTED_EVENT: RenderEvent = {
        type: MapViewEventNames.MovementStarted
    };

    private readonly MOVEMENT_FINISHED_EVENT: RenderEvent = {
        type: MapViewEventNames.MovementFinished
    };

    private readonly CONTEXT_LOST_EVENT: RenderEvent = {
        type: MapViewEventNames.ContextLost
    };

    private readonly CONTEXT_RESTORED_EVENT: RenderEvent = {
        type: MapViewEventNames.ContextRestored
    };

    private readonly COPYRIGHT_CHANGED_EVENT: RenderEvent = {
        type: MapViewEventNames.CopyrightChanged
    };

    private readonly DISPOSE_EVENT: RenderEvent = { type: MapViewEventNames.Dispose };

    /**
     * The instance of {@link MapRenderingManager} managing the rendering of the map. It is a public
     * property to allow access and modification of some parameters of the rendering process at
     * runtime.
     */
    readonly mapRenderingManager: IMapRenderingManager;

    private m_renderLabels: boolean = true;

    private m_movementFinishedUpdateTimerId?: ReturnType<typeof setTimeout>;
    private m_postEffects?: PostEffects;

    private readonly m_screenProjector: ScreenProjector;

    private m_visibleTiles: VisibleTileSet;
    private readonly m_tileObjectRenderer: TileObjectRenderer;

    private m_elevationSource?: DataSource;
    private m_elevationRangeSource?: ElevationRangeSource;
    private m_elevationProvider?: ElevationProvider;
    private m_visibleTileSetLock: boolean = false;
    private readonly m_tileGeometryManager: TileGeometryManager;

    private m_tileWrappingEnabled: boolean = true;

    private m_zoomLevel: number = DEFAULT_MIN_ZOOM_LEVEL;
    private m_minZoomLevel: number = DEFAULT_MIN_ZOOM_LEVEL;
    private m_maxZoomLevel: number = DEFAULT_MAX_ZOOM_LEVEL;
    private readonly m_minCameraHeight: number = DEFAULT_MIN_CAMERA_HEIGHT;
    private m_geoMaxBounds?: GeoBox;
    private m_worldMaxBounds?: THREE.Box3 | OrientedBox3;

    private readonly m_camera: THREE.PerspectiveCamera;

    /**
     * Relative to eye camera.
     *
     * This camera is internal camera used to improve precision
     * when rendering geometries.
     */
    private readonly m_rteCamera = new THREE.PerspectiveCamera();

    private m_yaw = 0;
    private m_pitch = 0;
    private m_roll = 0;
    private m_targetDistance = 0;
    // Consecutive frames whose derived center distance jumped implausibly
    // far from the accepted value (see updateLookAtSettings).
    private m_centerOutlierFrames = 0;
    // Camera matrix at the time the current center bookkeeping was accepted.
    // Guards that center reuse/outlier-rejection only apply while the camera
    // itself has not moved; after a lookAt/drag the book must follow the new
    // camera immediately (m_lastCamMatrixValid false until first accept).
    private readonly m_lastCamMatrix = new THREE.Matrix4();
    private m_lastCamMatrixValid = false;
    private m_targetGeoPos = GeoCoordinates.fromObject(MapViewDefaults.target!);
    // Focus point world coords may be calculated after setting projection, use dummy value here.
    private readonly m_targetWorldPos = new THREE.Vector3();
    private readonly m_viewRanges: ViewRanges = {
        near: DEFAULT_CAM_NEAR_PLANE,
        far: DEFAULT_CAM_FAR_PLANE,
        minimum: DEFAULT_CAM_NEAR_PLANE,
        maximum: DEFAULT_CAM_FAR_PLANE
    };
    // One-shot warning when a non-finite clip-plane range is rejected, so a
    // broken data source/pose is visible in the console without spamming.
    private m_viewRangeWarningLogged = false;

    private m_pointOfView?: THREE.PerspectiveCamera;

    private m_pixelToWorld?: number;
    private m_pixelRatio?: number;
    /** Scratch for the per-frame canvas backing-store check (see render()). */
    private readonly m_drawingBufferSize = new THREE.Vector2();

    /** Default scene for map objects and map anchors */
    private readonly m_scene: THREE.Scene = new THREE.Scene();
    /** Separate scene for overlay map anchors */
    private readonly m_overlayScene: THREE.Scene = new THREE.Scene();
    /** Root node of [[m_scene]] that gets cleared every frame. */
    private readonly m_sceneRoot = new THREE.Object3D();
    /** Root node of [[m_overlayScene]] that gets cleared every frame. */
    private readonly m_overlaySceneRoot = new THREE.Object3D();

    private readonly m_mapAnchors: MapAnchors = new MapAnchors();
    private m_naniteSystem?: NaniteSystem;
    /** HLOD runtime (manifest-driven source/proxy switching); created by {@link loadHlod}. */
    private m_hlodSystem?: HlodSystem;
    /** 主题里的 nanite 配置（theme.nanite）：系统惰性创建，创建后立即应用；补丁路径实时应用 */
    private m_naniteThemeConfig?: NaniteThemeConfig;
    /** theme.nanite.occlusion（默认 true）：false 时本帧不提供遮挡深度来源 */
    private m_naniteOcclusionEnabled = true;
    /** 本帧场景 pass 渲染目标的像素尺寸（Nanite 视图的光栅分辨率），见 updateNaniteInstances */
    private readonly m_naniteScenePassSize = new THREE.Vector2();

    private readonly m_maxGeometryHeight: number = 0;
    private readonly m_minGeometryHeight: number = 0;

    private m_animationCount: number = 0;
    private m_animationFrameHandle: number | undefined;
    private m_drawing: boolean = false;
    /** Engine-level first-frame pipeline precompilation (idle → data → compute → scene → done). */
    private m_prewarm?: PrewarmCoordinator;
    /** Background incremental precompile after new tiles/content mounted. */
    private m_incrementalPrewarmRunning = false;
    private m_incrementalPrewarmDirty = false;
    private m_prewarmAnchorVersion = 0;
    private m_updatePending: boolean = false;
    private readonly m_renderer: Renderer;
    private readonly m_rendererCapabilities: RendererCapabilities;
    private readonly m_rendererReady: Promise<void>;
    private m_rendererInitialized: boolean = false;
    private m_frameNumber = 0;

    private readonly m_textElementsRenderer: TextElementsRenderer;

    private m_forceCameraAspect: number | undefined = undefined;

    // ReturnType<typeof setTimeout> stays correct across browser (number) and
    // Node (NodeJS.Timeout) environments; the value is only used with clearTimeout.
    private m_taskSchedulerTimeout: ReturnType<typeof setTimeout> | undefined = undefined;

    //
    // sources
    //
    private readonly m_tileDataSources: DataSource[] = [];
    private readonly m_connectedDataSources = new Set<string>();
    private readonly m_failedDataSources = new Set<string>();
    private readonly m_polarDataSource?: PolarTileDataSource;
    private readonly m_enablePolarDataSource: boolean = true;

    // gestures
    private readonly m_raycaster = new THREE.Raycaster();
    private readonly m_plane = new THREE.Plane(new THREE.Vector3(0, 0, 1));
    private readonly m_sphere = new THREE.Sphere(undefined, EarthConstants.EQUATORIAL_RADIUS);

    private readonly m_options: MapViewOptions;
    private readonly m_visibleTileSetOptions: VisibleTileSetOptions;

    private readonly m_uriResolver?: UriResolver;

    private m_previousFrameTimeStamp?: number;
    private m_firstFrameRendered = false;
    private m_firstFrameComplete = false;

    private readonly handleRequestAnimationFrame: (frameStartTime: number) => void;

    private readonly m_pickHandler: PickHandler;

    private readonly m_userImageCache: MapViewImageCache = new MapViewImageCache();
    private readonly m_env: MapEnv = new MapEnv({});

    private readonly m_poiManager: PoiManager = new PoiManager(this);

    private readonly m_poiTableManager: PoiTableManager = new PoiTableManager(this);

    private readonly m_collisionDebugCanvas: HTMLCanvasElement | undefined;

    // Detection of camera movement and scene change:
    private readonly m_movementDetector: CameraMovementDetector;

    // Resize observer for automatic canvas resize detection
    private m_resizeObserver?: ResizeObserver;

    private m_thisFrameTilesChanged: boolean | undefined;
    private m_lastTileIds: string = "";
    private m_languages: string[] | undefined;
    private m_politicalView: string | undefined;
    private m_copyrightInfo: CopyrightInfo[] = [];
    private readonly m_animatedExtrusionHandler: AnimatedExtrusionHandler;

    private m_enableMixedLod: boolean | undefined;
    private readonly m_lodMinTilePixelSize: number | undefined;

    private readonly m_taskScheduler: MapViewTaskScheduler;
    private readonly m_themeManager: MapViewThemeManager;
    private readonly m_sceneEnvironment: MapViewEnvironment;

    /** Lazily created surface capture pass (see {@link MapView.surfaceCapture}). */
    private m_surfaceCapturePass?: SurfaceCapturePass;

    // `true` if dispose() has been called on `MapView`.
    private m_disposed = false;

    /**
     * Constructs a new `MapView` with the given options or canvas element.
     *
     * @param options - The `MapView` options or the HTML canvas element used to display the map.
     */
    constructor(options: MapViewOptions) {
        super();

        // make a copy to avoid unwanted changes to the original options.
        this.m_options = { ...options };

        this.m_uriResolver = this.m_options.uriResolver;

        if (this.m_options.minZoomLevel !== undefined) {
            this.m_minZoomLevel = this.m_options.minZoomLevel;
        }

        if (this.m_options.maxZoomLevel !== undefined) {
            this.m_maxZoomLevel = this.m_options.maxZoomLevel;
        }

        if (this.m_options.minCameraHeight !== undefined) {
            this.m_minCameraHeight = this.m_options.minCameraHeight;
        }

        if (this.m_options.maxBounds !== undefined) {
            this.m_geoMaxBounds = this.m_options.maxBounds;
        }

        if (this.m_options.decoderUrl !== undefined) {
            ConcurrentDecoderFacade.defaultScriptUrl = this.m_uriResolver
                ? this.m_uriResolver.resolveUri(this.m_options.decoderUrl)
                : this.m_options.decoderUrl;
        }

        if (this.m_options.decoderCount !== undefined) {
            ConcurrentDecoderFacade.defaultWorkerCount = this.m_options.decoderCount;
        }

        this.m_visibleTileSetOptions = {
            ...MapViewDefaults,
            clipPlanesEvaluator:
                options.clipPlanesEvaluator !== undefined
                    ? options.clipPlanesEvaluator
                    : createDefaultClipPlanesEvaluator()
        };

        if (options.projection !== undefined) {
            this.m_visibleTileSetOptions.projection = options.projection;
        }

        if (options.extendedFrustumCulling !== undefined) {
            this.m_visibleTileSetOptions.extendedFrustumCulling = options.extendedFrustumCulling;
        }

        if (options.maxVisibleDataSourceTiles !== undefined) {
            this.m_visibleTileSetOptions.maxVisibleDataSourceTiles =
                options.maxVisibleDataSourceTiles;
        }

        if (options.tileCacheSize !== undefined) {
            this.m_visibleTileSetOptions.tileCacheSize = options.tileCacheSize;
        }

        if (options.resourceComputationType !== undefined) {
            this.m_visibleTileSetOptions.resourceComputationType = options.resourceComputationType;
        }

        if (options.quadTreeSearchDistanceUp !== undefined) {
            this.m_visibleTileSetOptions.quadTreeSearchDistanceUp =
                options.quadTreeSearchDistanceUp;
        }

        if (options.quadTreeSearchDistanceDown !== undefined) {
            this.m_visibleTileSetOptions.quadTreeSearchDistanceDown =
                options.quadTreeSearchDistanceDown;
        }

        if (options.enablePolarDataSource !== undefined) {
            this.m_enablePolarDataSource = options.enablePolarDataSource;
        }

        this.m_pixelRatio = options.pixelRatio;
        this.m_options.maxFps = this.m_options.maxFps ?? 0;

        this.m_options.enableStatistics = this.m_options.enableStatistics === true;

        this.m_languages = this.m_options.languages;
        this.m_politicalView = this.m_options.politicalView;

        this.handleRequestAnimationFrame = this.renderLoop.bind(this);

        if (this.m_options.tileWrappingEnabled !== undefined) {
            this.m_tileWrappingEnabled = this.m_options.tileWrappingEnabled;
        }

        if (options.maxGeometryHeight != undefined) {
            this.m_maxGeometryHeight = this.m_options.maxGeometryHeight;
        }
        if (options.minGeometryHeight != undefined) {
            this.m_minGeometryHeight = this.m_options.minGeometryHeight;
        }
        // Initialization of the stats
        this.setupStats(this.m_options.enableStatistics);

        // Initialization of the renderer with WebGPU backend (auto-fallback to WebGL2).
        const powerPreference =
            this.m_options.powerPreference === undefined ||
            this.m_options.powerPreference === MapViewPowerPreference.Default
                ? undefined
                : (this.m_options.powerPreference as "low-power" | "high-performance");

        const forceWebGL = this.m_options.forceWebGL === true;

        // Mirror the WebGPU availability check used by
        // resolveColorAttachmentLimit: when WebGPU is unavailable (e.g. a
        // non-secure-context origin where navigator.gpu is absent), the
        // WebGPURenderer silently falls back to the WebGL2 backend, and the
        // reversed depth buffer must be disabled exactly as in the explicit
        // forceWebGL path below.
        const webgpuExpected =
            !forceWebGL && typeof navigator !== "undefined" && "gpu" in navigator;

        const rendererParams: WebGPURendererParameters = {
            canvas: this.canvas,
            forceWebGL,
            antialias: this.nativeWebglAntialiasEnabled,
            // Options.alpha documents "Default is false" — enforce it here.
            // Passing `undefined` through makes three r187 default it to TRUE
            // (premultiplied canvas), which turns every view that does not
            // declare `alpha` into a transparent canvas. The VRM's FSR output
            // does not carry the scene's alpha (the temporal path binds the
            // locks texture as the alpha source), so such views composite as
            // if fully transparent — washed-out frames and screenshots whose
            // background reads as black in image viewers.
            alpha: this.m_options.alpha ?? false,
            // Reversed depth works on the WebGPU backend. On the WebGL2
            // compatibility backend the multisample depth/stencil resolve blit
            // fails GL validation ("Depth/stencil buffer format combination
            // not allowed for blit"), which kills every frame — so the WebGL
            // path keeps the conventional depth convention.
            reversedDepthBuffer: webgpuExpected,
            ...(powerPreference !== undefined ? { powerPreference } : {}),
            requiredLimits: {}
        };

        this.m_renderer = new WebGPURenderer(rendererParams);

        // WebGPURenderer reads parameters.requiredLimits inside init(), so the
        // adapter probe below can fill it in before that runs. NOTE: the
        // backend constructor aliases this.requiredLimits object itself, so it
        // must be mutated in place, never reassigned.
        this.m_rendererReady = resolveColorAttachmentLimit(this.m_options.forceWebGL === true)
            .then(() => {
                if (maxColorAttachmentBytesPerSample > DEFAULT_MAX_COLOR_ATTACHMENT_BYTES) {
                    Object.assign(rendererParams.requiredLimits!, {
                        maxColorAttachmentBytesPerSample
                    });
                }
                // 请求适配器自身的 maxBufferSize（≥ 默认 256MB）：nanite 大资产
                // 全局压实缓冲可超默认上限，CreateBuffer 校验失败会整帧丢弃。
                // 值 = 适配器自己的 limit，requestDevice 必然满足。
                if (adapterMaxBufferSize > 0) {
                    Object.assign(rendererParams.requiredLimits!, {
                        maxBufferSize: adapterMaxBufferSize
                    });
                }
                if (adapterMaxStorageBufferBindingSize > 0) {
                    Object.assign(rendererParams.requiredLimits!, {
                        maxStorageBufferBindingSize: adapterMaxStorageBufferBindingSize
                    });
                }
                // 软光栅光栅内核（含 alpha 测试）每 stage 需 9 条 storage 绑定
                if (adapterMaxStorageBuffersPerShaderStage > 8) {
                    Object.assign(rendererParams.requiredLimits!, {
                        maxStorageBuffersPerShaderStage: adapterMaxStorageBuffersPerShaderStage
                    });
                }
                // 纹理边长上限（默认 8192）：TSR 历史/引导图集按 slice 竖向叠放，
                // 高分辨率下需要适配器自己的更高上限；值 = 适配器 limit，请求必然满足。
                if (adapterMaxTextureDimension2D > 8192) {
                    Object.assign(rendererParams.requiredLimits!, {
                        maxTextureDimension2D: adapterMaxTextureDimension2D
                    });
                }
                // TSR 的 LDS 平铺内核（16×16 tile）需要 32 KiB workgroup 共享内存
                if (adapterMaxComputeWorkgroupStorageSize > 16384) {
                    Object.assign(rendererParams.requiredLimits!, {
                        maxComputeWorkgroupStorageSize: adapterMaxComputeWorkgroupStorageSize
                    });
                }
                // TSR 合并 RejectShading 需要 7–8 个 storage texture / pass
                if (adapterMaxStorageTexturesPerShaderStage > 4) {
                    Object.assign(rendererParams.requiredLimits!, {
                        maxStorageTexturesPerShaderStage: adapterMaxStorageTexturesPerShaderStage
                    });
                }
                // UE 的 32×32 tile lane 布局需要 512–1024 线程/workgroup
                if (adapterMaxComputeInvocationsPerWorkgroup > 256) {
                    Object.assign(rendererParams.requiredLimits!, {
                        maxComputeInvocationsPerWorkgroup: adapterMaxComputeInvocationsPerWorkgroup
                    });
                }
                // UE 直译的 compute 内核（如 PackAvailablePages 的 1024×1×1）沿 X 轴
                // 超 workgroupSizeX 的默认 256；invocations 与 SizeX 是两道独立的墙，
                // 只请求前者时 pipeline 校验仍按默认拒绝。值 = 适配器自己的 limit。
                if (adapterMaxComputeWorkgroupSizeX > 256) {
                    Object.assign(rendererParams.requiredLimits!, {
                        maxComputeWorkgroupSizeX: adapterMaxComputeWorkgroupSizeX
                    });
                }
                return this.m_renderer.init();
            })
            .then(() => {
                this.m_rendererInitialized = true;
                if (this.m_options.uniformCoalescing !== false) {
                    installCoalescedUniformUploads(this.m_renderer);
                }
                // Re-apply the theme-driven environment once the renderer
                // exists. An inline theme object resolves instantly, so its
                // clear color / sky / lights may have been applied BEFORE
                // `m_renderer` was initialized and silently lost (updates hit
                // an uninitialized renderer). Same re-apply as
                // `onWebGLContextRestored`. String themes load over HTTP and
                // are unaffected, which is why they never showed this.
                this.getTheme()
                    .then(theme => {
                        this.m_sceneEnvironment.updateClearColor(
                            theme.clearColor,
                            theme.clearAlpha
                        );
                        this.m_sceneEnvironment.updateSkyBackground(theme.sky, theme.clearColor);
                        this.m_sceneEnvironment.updateLighting(theme.lights);
                        this.m_sceneEnvironment.updateAtmosphere(theme.atmosphere);
                        this.update();
                    })
                    .catch(() => {
                        // No theme set (or load failed): engine defaults apply.
                    });
            });

        this.m_renderer.autoClear = false;
        this.m_renderer.debug.checkShaderErrors = !isProduction;

        this.m_rendererCapabilities = Object.freeze({
            isWebGL2: true,
            logarithmicDepthBuffer: false
        });

        // This is detailed at https://threejs.org/docs/#api/renderers/WebGLRenderer.info
        // When using several WebGLRenderer#render calls per frame, it is the only way to get
        // correct rendering data from ThreeJS.
        this.m_renderer.info.autoReset = false;

        this.m_tileObjectRenderer = new TileObjectRenderer(this.m_env, this.m_renderer);
        this.setupRenderer(this.m_tileObjectRenderer);

        this.m_options.fovCalculation =
            this.m_options.fovCalculation === undefined
                ? DEFAULT_FOV_CALCULATION
                : this.m_options.fovCalculation;
        this.m_options.fovCalculation.fov = THREE.MathUtils.clamp(
            this.m_options.fovCalculation!.fov,
            MIN_FOV_DEG,
            MAX_FOV_DEG
        );
        // Initialization of mCamera and mVisibleTiles
        const { width, height } = this.getCanvasClientSize();
        const aspect = width / height;
        this.m_camera = new THREE.PerspectiveCamera(
            this.m_options.fovCalculation.fov,
            aspect,
            DEFAULT_CAM_NEAR_PLANE,
            DEFAULT_CAM_FAR_PLANE
        );
        this.m_camera.up.set(0, 0, 1);
        this.setFovOnCamera(this.m_options.fovCalculation, height);
        this.projection.projectPoint(this.m_targetGeoPos, this.m_targetWorldPos);
        this.m_scene.add(this.m_camera); // ensure the camera is added to the scene.
        this.m_screenProjector = new ScreenProjector(this.m_camera);

        // Scheduler must be initialized before VisibleTileSet.
        this.m_taskScheduler = new MapViewTaskScheduler(this.maxFps);
        this.m_tileGeometryManager = new TileGeometryManager(this);

        if (options.enableMixedLod !== undefined) {
            this.m_enableMixedLod = options.enableMixedLod;
        }
        if (options.lodMinTilePixelSize !== undefined) {
            this.m_lodMinTilePixelSize = options.lodMinTilePixelSize;
        }

        if (options.addBackgroundDatasource === undefined) {
            options.addBackgroundDatasource = MapViewDefaults.addBackgroundDatasource;
        }

        // this.m_visibleTiles is set in createVisibleTileSet, set it here again only to let tsc
        // know the member is set in the constructor.
        this.m_visibleTiles = this.createVisibleTileSet();
        this.m_sceneEnvironment = this.m_options.useMapViewEnvironment
            ? this.m_options.useMapViewEnvironment(this, options)
            : new MapViewEnvironment(this, options);

        // setup camera with initial position
        this.setupCamera();

        this.m_pickHandler = new PickHandler(
            this,
            this.m_rteCamera,
            this.m_options.enablePickTechnique === true
        );

        this.m_movementDetector = new CameraMovementDetector(
            this.m_options.movementThrottleTimeout,
            () => {
                this.movementStarted();
            },
            () => {
                this.movementFinished();
            }
        );

        const mapPassAntialiasSettings = this.m_options.customAntialiasSettings;
        const useMapRenderingManager = this.m_options.useMapRenderingManager;
        this.mapRenderingManager = useMapRenderingManager
            ? useMapRenderingManager(width, height, this)
            : new MapRenderingManager(width, height, this.m_options.dynamicPixelRatio);
        this.mapRenderingManager.gpuPicking = this.m_options.enableGpuPicking !== false;

        this.m_animatedExtrusionHandler = new AnimatedExtrusionHandler(this);

        if (this.m_enablePolarDataSource) {
            const styleSetName =
                options.polarStyleSetName !== undefined
                    ? options.polarStyleSetName
                    : DEFAULT_POLAR_STYLE_SET_NAME;

            this.m_polarDataSource = new PolarTileDataSource({
                styleSetName,
                geometryLevelOffset: options.polarGeometryLevelOffset
            });

            this.updatePolarDataSource();
        }

        this.m_taskScheduler.addEventListener(MapViewEventNames.Update, () => {
            this.update();
        });

        if (options.throttlingEnabled !== undefined) {
            this.m_taskScheduler.throttlingEnabled = options.throttlingEnabled;
        }

        this.m_themeManager = this.m_options.useThemeManager
            ? this.m_options.useThemeManager(this, this.uriResolver)
            : new MapViewThemeManager(this, this.m_uriResolver);

        // will initialize with an empty theme and updated when theme is loaded and set
        this.m_textElementsRenderer = this.createTextRenderer();

        this.setTheme(getOptionValue(this.m_options.theme, MapViewDefaults.theme));

        // Set up ResizeObserver to automatically detect canvas size changes
        this.setupResizeObserver();

        this.update();
    }

    /**
     * @returns The lights configured by the theme, this is just a convenience method, because the
     * lights can still be accessed by traversing the children of the [[scene]].
     */
    get lights(): THREE.Light[] {
        return this.m_sceneEnvironment.lights;
    }

    get taskQueue(): TaskQueue {
        return this.m_taskScheduler.taskQueue;
    }

    /**
     * Sets up a ResizeObserver to automatically detect canvas size changes
     */
    private setupResizeObserver(): void {
        // Check if ResizeObserver is available in the current environment
        if (typeof ResizeObserver !== "undefined") {
            this.m_resizeObserver = new ResizeObserver(entries => {
                if (entries.length === 0) return;

                const entry = entries[0];
                const { width, height } = entry.contentRect;

                // Only resize if dimensions actually changed
                const canvasWidth =
                    this.m_renderer.domElement.width / this.m_renderer.getPixelRatio();
                const canvasHeight =
                    this.m_renderer.domElement.height / this.m_renderer.getPixelRatio();

                if (Math.abs(canvasWidth - width) > 1 || Math.abs(canvasHeight - height) > 1) {
                    this.resize(width, height);
                }
            });

            this.m_resizeObserver.observe(this.canvas);
        }
    }

    /**
     * @returns Whether label rendering is enabled.
     */
    get renderLabels() {
        return this.m_renderLabels;
    }

    /**
     * Enables or disables rendering of labels.
     * @param value - `true` to enable labels `false` to disable them.
     */
    set renderLabels(value: boolean) {
        this.m_renderLabels = value;
    }

    /**
     * @returns Whether adding of new labels during interaction is enabled.
     */
    get delayLabelsUntilMovementFinished() {
        return this.textElementsRenderer.delayLabelsUntilMovementFinished;
    }

    /**
     * Enables or disables adding of  new labels during interaction. Has no influence on already
     * placed labels
     * @param value - `true` to enable adding `false` to disable them.
     */
    set delayLabelsUntilMovementFinished(value: boolean) {
        this.textElementsRenderer.delayLabelsUntilMovementFinished = value;
    }

    /**
     * @hidden
     * The {@link TextElementsRenderer} select the visible {@link TextElement}s and renders them.
     */
    get textElementsRenderer(): TextElementsRenderer {
        return this.m_textElementsRenderer;
    }

    /**
     * @hidden
     * The {@link CameraMovementDetector} detects camera movements. Made available for performance
     * measurements.
     */
    get cameraMovementDetector(): CameraMovementDetector {
        return this.m_movementDetector;
    }

    /**
     * The {@link AnimatedExtrusionHandler} controls animated extrusion effect
     * of the extruded objects in the {@link Tile}
     */
    get animatedExtrusionHandler(): AnimatedExtrusionHandler {
        return this.m_animatedExtrusionHandler;
    }

    /**
     * The [[TileGeometryManager]] manages geometry during loading and handles hiding geometry of
     * specified [[GeometryKind]]s.
     * @deprecated
     */
    get tileGeometryManager(): TileGeometryManager | undefined {
        return this.m_tileGeometryManager;
    }

    get enableMixedLod(): boolean | undefined {
        return this.m_enableMixedLod;
    }

    set enableMixedLod(enableMixedLod: boolean | undefined) {
        // Skip unnecessary update
        if (this.m_enableMixedLod === enableMixedLod) {
            return;
        }

        this.m_enableMixedLod = enableMixedLod;
        this.createVisibleTileSet();
        this.update();
    }

    get tileWrappingEnabled(): boolean {
        return this.m_tileWrappingEnabled;
    }

    set tileWrappingEnabled(enabled: boolean) {
        if (this.projection.type === ProjectionType.Spherical) {
            logger.warn("Setting this with spherical projection has no affect. Was this intended?");
            return;
        }
        if (enabled !== this.m_tileWrappingEnabled) {
            this.m_tileWrappingEnabled = enabled;
            this.createVisibleTileSet();
        }
        this.update();
    }

    /**
     * Disposes this `MapView`.
     * @override
     *
     * @param freeContext - `true` to force ThreeJS to loose the context. Supply `false` to keep
     * the context for further use.
     *
     * @remarks
     * This function cleans the resources that are managed manually including those that exist in
     * shared caches.
     *
     * Note: This function does not try to clean objects that can be disposed off easily by
     * TypeScript's garbage collecting mechanism. Consequently, if you need to perform a full
     * cleanup, you must ensure that all references to this `MapView` are removed.
     */
    dispose(freeContext = true) {
        // Enforce listeners that we are about to dispose.
        this.DISPOSE_EVENT.time = Date.now();
        this.dispatchEvent(this.DISPOSE_EVENT);

        this.m_disposed = true;

        if (this.m_movementFinishedUpdateTimerId) {
            clearTimeout(this.m_movementFinishedUpdateTimerId);
            this.m_movementFinishedUpdateTimerId = undefined;
        }

        if (this.m_animationFrameHandle !== undefined) {
            cancelAnimationFrame(this.m_animationFrameHandle);
            this.m_animationFrameHandle = undefined;
        }

        // Remove legacy WebGL context event listeners.
        this.canvas.removeEventListener("webglcontextlost", this.onWebGLContextLost);
        this.canvas.removeEventListener("webglcontextrestored", this.onWebGLContextRestored);

        // Disconnect ResizeObserver if it exists
        if (this.m_resizeObserver) {
            this.m_resizeObserver.disconnect();
            this.m_resizeObserver = undefined;
        }

        for (const dataSource of this.m_tileDataSources) {
            dataSource.dispose();
        }
        this.m_prewarm?.dispose();
        this.disposeHlod();
        this.m_surfaceCapturePass?.dispose();
        this.m_visibleTiles.clearTileCache();
        this.m_textElementsRenderer.clearRenderStates();

        // Ensure the renderer backend is initialized before disposing to avoid
        // rejecting the init promise or leaking GPU resources.
        this.m_rendererReady.then(() => {
            if (!this.m_disposed) {
                return;
            }
            this.m_renderer.dispose();
        });

        if (freeContext) {
            // The renderer's backend context is released as part of dispose().
            // Note: forceContextLoss() is WebGL-only and not available on WebGPURenderer.
        }

        this.m_themeManager.dispose();
        this.m_tileGeometryManager.clear();

        this.m_movementDetector.dispose();

        // Destroy the facade if the there are no workers active anymore.
        ConcurrentDecoderFacade.destroyIfTerminated();
        ConcurrentTilerFacade.destroyIfTerminated();

        this.m_taskScheduler.clearQueuedTasks();

        this.overlayScene.clear();
        this.scene.clear();
        this.m_sceneRoot.clear();
        //@ts-ignore
        delete this.renderer.mapView;
        // Remove all event handlers.
        super.dispose();
    }

    /**
     * Is `true` if dispose() as been called on `MapView`.
     */
    get disposed(): boolean {
        return this.m_disposed;
    }

    /**
     * The way the cache usage is computed, either based on size in MB (mega bytes) or in number of
     * tiles.
     */
    get resourceComputationType(): ResourceComputationType {
        return this.m_visibleTiles.resourceComputationType;
    }

    set resourceComputationType(value: ResourceComputationType) {
        this.m_visibleTiles.resourceComputationType = value;
    }

    /**
     * Returns the cache size.
     */
    getCacheSize(): number {
        return this.m_visibleTiles.getDataSourceCacheSize();
    }

    /**
     * Sets the cache size in number of tiles.
     *
     * @param size - The cache size in tiles.
     * @param numVisibleTiles - The number of tiles visible, which is size/2 by default.
     */
    setCacheSize(size: number, numVisibleTiles?: number): void {
        this.m_visibleTiles.setDataSourceCacheSize(size);
        numVisibleTiles = numVisibleTiles !== undefined ? numVisibleTiles : size / 2;
        this.m_visibleTiles.setNumberOfVisibleTiles(Math.floor(numVisibleTiles));
        this.m_themeManager.updateCache();
        this.m_textElementsRenderer.invalidateCache();
        this.update();
    }

    /**
     * Specifies whether extended frustum culling is enabled or disabled.
     */
    get extendedFrustumCulling(): boolean {
        return this.m_options.extendedFrustumCulling !== undefined
            ? this.m_visibleTileSetOptions.extendedFrustumCulling
            : true;
    }

    /**
     * Enable of disable extended frustum culling.
     */
    set extendedFrustumCulling(value: boolean) {
        this.m_visibleTileSetOptions.extendedFrustumCulling = value;
    }

    /**
     * Returns the status of frustum culling after each update.
     */
    get lockVisibleTileSet(): boolean {
        return this.m_visibleTileSetLock;
    }

    /**
     * Enable of disable frustum culling after each update.
     */
    set lockVisibleTileSet(value: boolean) {
        this.m_visibleTileSetLock = value;
    }

    /**
     * Gets the optional camera used to render the scene.
     */
    get pointOfView(): THREE.PerspectiveCamera | undefined {
        return this.m_pointOfView;
    }

    /**
     * Sets the optional camera used to render the scene.
     */
    set pointOfView(pointOfView: THREE.PerspectiveCamera | undefined) {
        this.m_pointOfView = pointOfView;
        this.update();
    }

    /**
     * Loads a post effects definition file.
     *
     * @param postEffectsFile - File URL describing the post effects.
     */
    loadPostEffects(postEffectsFile: string) {
        fetch(postEffectsFile)
            .then(response => response.json())
            .then((postEffects: PostEffects) => {
                this.m_postEffects = postEffects;
                this.setPostEffects();
            });
    }

    /**
     * The abstraction of the {@link MapRenderingManager} API for post effects.
     */
    get postEffects(): PostEffects | undefined {
        return this.m_postEffects;
    }

    set postEffects(postEffects: PostEffects | undefined) {
        this.m_postEffects = postEffects;
        this.setPostEffects();
    }

    /**
     * Register a volumetric fog light (lamp glow through haze). The geo
     * position is projected to the world frame once on add; afterwards
     * add/remove/reposition only touch uniform slots — the node graph is
     * rebuilt only by the `postEffects.fogLight.enabled` switch. Lights
     * beyond the fixed capacity (32) are ignored. To move a light, update
     * the def's `position` and call this again.
     */
    addFogLight(def: IFogLightDef): void {
        this.mapRenderingManager.addFogLight(
            def,
            this.projection.projectPoint(def.position, new THREE.Vector3())
        );
        this.update();
    }

    /** Remove a previously registered fog light (same object identity). */
    removeFogLight(def: IFogLightDef): void {
        this.mapRenderingManager.removeFogLight(def);
        this.update();
    }

    /**
     * Register a projected decal (UE-style deferred decal, route A:
     * color/emissive sticker). Requires `postEffects.decals.enabled` in the
     * theme; the geo placement is projected to the world frame once on add —
     * through the active projection's surface normal, so the box's "down"
     * is the LOCAL down (on a globe projection that is the ellipsoid normal,
     * not world -Z) — and the texture loads asynchronously into a persistent
     * uniform slot; add/remove/move never rebuilds the node graph. Decals
     * beyond the fixed capacity (14, in bands of 4/8/12/14) are ignored. To
     * move a decal, update the def's `position`/`yaw` and call this again.
     *
     * Pattern orientation: `yaw = 0` shows the texture the way it is
     * authored — its top edge pointing north, read upright by a viewer
     * standing south of the decal; `yaw` turns the pattern counter-clockwise
     * seen from above.
     */
    addDecal(def: IDecalDef): void {
        const world = this.projection.projectPoint(def.position, new THREE.Vector3());
        // Local frame at the decal: up = projection surface normal (globe
        // and planar aware), east/north from the world-frame pole axis
        // (degenerate at the poles — decals there are out of scope).
        // Vector3's constructor takes (x, y, z) — surfaceNormal returns a
        // Vector3Like object, so copy its components explicitly.
        const n = this.projection.surfaceNormal(world);
        const up = new THREE.Vector3(n.x, n.y, n.z);
        const east = new THREE.Vector3(0, 0, 1).cross(up);
        if (east.lengthSq() < 1e-8) {
            east.set(1, 0, 0);
        }
        east.normalize();
        const north = new THREE.Vector3().crossVectors(up, east);
        const yaw = def.yaw ?? 0;
        const cos = Math.cos(yaw);
        const sin = Math.sin(yaw);
        // The box frame IS UE's decal-component frame (OSPosition = WorldToDecal
        // * position, DecalRenderingShared.cpp:247): the layer shader samples
        // UV = (OSPosition.z, OSPosition.y) * 0.5 + 0.5 — DeferredDecal.usf
        // DecalUVs = SwizzlePos.xy with SwizzlePos = DecalVector.zyx — with a
        // top-left-origin texture (see MapRenderingManager.addDecal). So:
        //   X = projection axis (local down), Y = texture V (image "down"),
        //   Z = texture U (image "right").
        // At yaw 0 that is X = down, Y = south, Z = east — the UE rotator
        // (Pitch -90, Yaw 90, Roll 0): image-right -> east, image-down ->
        // south, i.e. the authored image upright for a viewer in the south.
        // The three axes keep UE's left-handed order (Y x Z = -X); any frame
        // that breaks it mirrors the pattern.
        this.mapRenderingManager.addDecal(def, {
            position: world,
            axisX: up.clone().negate(),
            axisY: east.clone().multiplyScalar(sin).addScaledVector(north, -cos),
            axisZ: east.clone().multiplyScalar(cos).addScaledVector(north, sin)
        });
        this.update();
    }

    /** Remove a previously registered decal (same object identity). */
    removeDecal(def: IDecalDef): void {
        this.mapRenderingManager.removeDecal(def);
        this.update();
    }

    /**
     * Gets the current `Theme` used by this `MapView` to style map elements.
     * @deprecated
     */
    get theme(): Theme {
        return this.m_themeManager.theme;
    }

    /**
     * Changes the `Theme` used by this `MapView` to style map elements.
     * @deprecated use MapView.setTheme instead
     */
    set theme(theme: Theme) {
        this.setTheme(theme);
    }

    /**
     * Changes the `Theme`used by this `MapView`to style map elements.
     */
    async setTheme(theme: Theme | FlatTheme | string): Promise<Theme> {
        const newTheme = await this.m_themeManager.setTheme(theme);

        this.THEME_LOADED_EVENT.time = Date.now();
        this.dispatchEvent(this.THEME_LOADED_EVENT);
        this.update();
        return newTheme;
    }

    /**
     * Returns the currently set `Theme` as a `Promise` as it might be still loading/updating.
     */
    async getTheme(): Promise<Theme> {
        return await this.m_themeManager.getTheme();
    }

    /**
     * Returns the current resolved `Theme` synchronously.
     *
     * @throws {Error} `"Style is not done loading"` if {@link setTheme} has not completed yet.
     */
    getThemeSync(): Theme {
        return this.m_themeManager.getThemeSync();
    }

    /**
     * Returns a snapshot of the effective, currently-configurable render
     * state: the values the engine is actually using, with defaults filled
     * in, theme/runtime linkage applied and clamps reflected.
     *
     * This is the counterpart of {@link getThemeSync}, which only contains
     * the explicit theme overrides. Read it instead of reconstructing state
     * from the theme plus internal render-manager fields.
     */
    getRenderState(): MapRenderState {
        return readMapRenderState(this);
    }

    /**
     * Apply a partial theme delta to the current resolved theme.
     *
     * @remarks
     * Deep-merges `delta` into the already-loaded theme and only dispatches
     * the changed sections to their respective subsystems (atmosphere, fog,
     * postEffects, etc.). Throws if {@link setTheme} has not completed yet.
     *
     * Properties that require async loading (images, fonts, POI tables,
     * styles, etc.) cannot be modified through this method — use
     * {@link setTheme} instead.
     *
     * @param delta - A partial theme object containing only the properties to change.
     * @throws {Error} `"Style is not done loading"` if called before `setTheme` resolves.
     */
    patchTheme(delta: Theme): void {
        this.m_themeManager.patchTheme(delta);
    }

    /**
     * {@link @flywave/flywave-utils#UriResolver} used to resolve application/deployment
     * specific `URI`s into actual `URLs` that can be loaded with `fetch`.
     */
    get uriResolver(): UriResolver | undefined {
        return this.m_uriResolver;
    }

    /**
     * Gets the value of the forced custom camera aspect.
     * Every time a frame is rendered, `MapView` resets the camera aspect.
     *
     * You can disable this behavior by setting the value to `undefined`.
     */
    get forceCameraAspect(): number | undefined {
        return this.m_forceCameraAspect;
    }

    /**
     * Sets the custom forced camera aspect ratio to use while rendering.
     */
    set forceCameraAspect(aspect: number | undefined) {
        this.m_forceCameraAspect = aspect;
    }

    /**
     * Lists the ISO 639-1 language codes for DataSources to use.
     */
    get languages(): string[] | undefined {
        return this.m_languages;
    }

    /**
     * Sets the list of ISO 639-1 language codes for DataSources to use.
     */
    set languages(languages: string[] | undefined) {
        this.m_languages = languages;
        this.m_tileDataSources.forEach((dataSource: DataSource) => {
            dataSource.setLanguages(this.m_languages);
        });
        this.update();
    }

    /**
     * Get currently presented political point of view - the country code.
     *
     * @note Country code is stored in lower-case ISO 3166-1 alpha-2 standard.
     * @return Country code or undefined if default
     * (majorly accepted) point of view is used.
     */
    get politicalView(): string | undefined {
        return this.m_politicalView;
    }

    /**
     * Set the political view (country code) to be used when rendering disputed features (borders).
     *
     * @note Country code should be encoded in lower-case ISO 3166-1 alpha-2 standard.
     * @param pov - The code of the country which point of view should be presented,
     * if `undefined` or empty string is set then "defacto" or most widely accepted point of view
     * will be presented.
     */
    set politicalView(pov: string | undefined) {
        if (this.m_politicalView === pov) {
            return;
        }
        this.m_politicalView = pov;
        this.m_tileDataSources.forEach((dataSource: DataSource) => {
            dataSource.setPoliticalView(pov);
        });
    }

    get copyrightInfo(): CopyrightInfo[] {
        return this.m_copyrightInfo;
    }

    /**
     * @hidden
     * Disable all fading animations (for debugging and performance measurement). Defaults to
     * `false`.
     */
    set disableFading(disable: boolean) {
        this.m_textElementsRenderer.disableFading = disable;
    }

    get disableFading(): boolean {
        return this.m_textElementsRenderer.disableFading;
    }

    /**
     * @hidden
     * Return current frame number.
     */
    get frameNumber(): number {
        return this.m_frameNumber;
    }

    /**
     * @hidden
     * Reset the frame number to 0.
     */
    resetFrameNumber() {
        this.m_frameNumber = 0;
        this.m_previousFrameTimeStamp = undefined;
    }

    /**
     * Adds an event listener. There are various events that are sent before or after a new frame
     * is rendered.
     *
     * @see [[MapViewEventNames]].
     *
     * @example
     * ```TypeScript
     * let frameCount = 0;
     * mapView.addEventListener(MapViewEventNames.Render, () => {
     *     ++frameCount;
     * });
     * ```
     *
     * @param type - One of the [[MapViewEventNames]] strings.
     * @param listener - The callback invoked when the `MapView` needs to render a new frame.
     */
    addEventListener(type: MapViewEventNames, listener: (event: RenderEvent) => void): void;

    // overrides with THREE.js base classes are not recognized by tslint.
    addEventListener(type: string, listener: (event: RenderEvent) => void): void {
        super.addEventListener(type, listener);
    }

    /**
     * Removes an event listener. There are various events that are sent before or after a new frame
     * is rendered.
     *
     * @see [[MapViewEventNames]].
     *
     * @example
     * ```TypeScript
     * mapView.removeEventListener(MapViewEventNames.Render, listener);
     * ```
     *
     * @param type - One of the [[MapViewEventNames]] strings.
     * @param listener - The callback invoked when the `MapView` needs to render a new frame.
     */
    removeEventListener(type: MapViewEventNames, listener?: (event: RenderEvent) => void): void;

    // overrides with THREE.js base classes are not recognized by tslint.
    removeEventListener(type: string, listener?: (event: RenderEvent) => void): void {
        super.removeEventListener(type, listener);
    }

    /**
     * The HTML canvas element used by this `MapView`.
     */
    get canvas(): HTMLCanvasElement {
        return this.m_options.canvas;
    }

    /**
     * The HTML canvas element used by this `MapView`.
     */
    get collisionDebugCanvas(): HTMLCanvasElement | undefined {
        return this.m_collisionDebugCanvas;
    }

    /**
     * The THREE.js scene used by this `MapView`.
     */
    get scene(): THREE.Scene {
        return this.m_scene;
    }

    /**
     * The THREE.js overlay scene
     */
    get overlayScene(): THREE.Scene {
        return this.m_overlayScene;
    }

    /**
     * The MapViewEnvironment used by this `MapView`.
     * @internal
     */
    get sceneEnvironment(): MapViewEnvironment {
        return this.m_sceneEnvironment;
    }

    /**
     * The THREE.js camera used by this `MapView` to render the main scene.
     *
     * @remarks
     * When modifying the camera all derived properties like:
     * - {@link MapView.target}
     * - {@link MapView.zoomLevel}
     * - {@link MapView.tilt}
     * - {@link MapView.heading}
     * could change.
     * These properties are cached internally and will only be updated in the next animation frame.
     * FIXME: Unfortunately THREE.js is not dispatching any events when camera properties change
     * so we should have an API for enforcing update of cached values.
     */
    get camera(): THREE.PerspectiveCamera {
        return this.m_camera;
    }

    /**
     * The renderer used by this scene.
     */
    get renderer(): Renderer {
        return this.m_renderer;
    }

    /**
     * Resolves when the renderer backend has finished initializing.
     * Await this before calling renderer methods directly.
     */
    get ready(): Promise<void> {
        return this.m_rendererReady;
    }

    /**
     * The renderer capability descriptor used by legacy GLSL materials.
     */
    get capabilities(): RendererCapabilities {
        return this.m_rendererCapabilities;
    }

    /**
     * The color used to clear the view.
     */
    get clearColor() {
        const rendererClearColor = (this.m_renderer.getClearColor as Function)(
            cache.color
        ) as THREE.Color;
        return rendererClearColor !== undefined ? rendererClearColor.getHex() : 0;
    }

    /**
     * The color used to clear the view.
     */
    set clearColor(color: number) {
        this.m_renderer.setClearColor(color);
    }

    /**
     * The alpha used to clear the view.
     */
    get clearAlpha() {
        const rendererClearAlpha = this.m_renderer.getClearAlpha();
        return rendererClearAlpha !== undefined ? rendererClearAlpha : 0;
    }

    /**
     * The alpha used to clear the view.
     */
    set clearAlpha(alpha: number) {
        this.m_renderer.setClearAlpha(alpha);
    }

    /**
     * The projection used to project geo coordinates to world coordinates.
     */
    get projection(): Projection {
        return this.m_visibleTileSetOptions.projection;
    }

    /**
     * Changes the projection at run time.
     *
     * @param projection - The {@link @flywave/flywave-geoutils#Projection} instance to use.
     */
    set projection(projection: Projection) {
        // Remember tilt and heading before setting the projection.
        const tilt = this.tilt;
        const heading = this.heading;

        this.m_visibleTileSetOptions.projection = projection;
        this.updatePolarDataSource();
        this.clearTileCache();
        this.textElementsRenderer.clearRenderStates();
        // this.m_visibleTiles = this.createVisibleTileSet();
        // Set geo max bounds to compute world bounds with new projection.
        this.geoMaxBounds = this.geoMaxBounds;

        this.lookAtImpl({ tilt, heading });
    }

    /**
     * Get camera clipping planes evaluator used.
     */
    get clipPlanesEvaluator(): ClipPlanesEvaluator {
        return this.m_visibleTileSetOptions.clipPlanesEvaluator;
    }

    /**
     * Changes the clip planes evaluator at run time.
     */
    set clipPlanesEvaluator(clipPlanesEvaluator: ClipPlanesEvaluator) {
        this.m_visibleTileSetOptions.clipPlanesEvaluator = clipPlanesEvaluator;
    }

    /**
     * The distance (in pixels) between the screen and the camera.
     * @deprecated Use {@link CameraUtils.getFocalLength}
     */
    get focalLength(): number {
        const focalLength = CameraUtils.getFocalLength(this.m_camera) ?? 0;
        return focalLength;
    }

    /**
     * Get geo coordinates of camera focus (target) point.
     *
     * @remarks
     * This point is not necessarily on the ground, i.e.:
     *  - if the tilt is high and projection is {@link @flywave/flywave-geoutils#sphereProjection}`
     *  - if the camera was modified directly and is not pointing to the ground.
     * In any case the projection of the target point will be in the center of the screen.
     *
     * @returns geo coordinates of the camera focus point.
     */
    get target(): GeoCoordinates {
        return this.m_targetGeoPos;
    }

    /** @internal
     * Get world coordinates of camera focus point.
     *
     * @remarks
     * @note The focus point coordinates are updated with each camera update so you don't need
     * to re-calculate it, although if the camera started looking to the void, the last focus
     * point is stored.
     *
     * @returns world coordinates of the camera focus point.
     */
    get worldTarget(): THREE.Vector3 {
        return this.m_targetWorldPos;
    }

    /** @internal
     * Get distance from camera to the point of focus in world units.
     *
     * @note If camera does not point to any ground anymore the last focus point distance is
     * then returned.
     *
     * @returns Last known focus point distance.
     */
    get targetDistance(): number {
        return this.m_targetDistance;
    }

    /**
     * Get object describing frustum planes distances and min/max visibility range for actual
     * camera setup.
     *
     * @remarks
     * Near and far plane distance are self explanatory while minimum and maximum visibility range
     * describes the extreme near/far planes distances that may be achieved with current camera
     * settings, meaning at current zoom level (ground distance) and any possible orientation.
     * @note Visibility is directly related to camera [[ClipPlaneEvaluator]] used and determines
     * the maximum possible distance of camera far clipping plane regardless of tilt, but may change
     * whenever zoom level changes. Distance is measured in world units which may be approximately
     * equal to meters, but this depends on the distortion related to projection type used.
     * @internal
     */
    get viewRanges(): ViewRanges {
        return this.m_viewRanges;
    }

    /**
     * The position in geo coordinates of the center of the scene.
     * @internal
     */
    get geoCenter(): GeoCoordinates {
        return this.projection.unprojectPoint(this.m_camera.position).normalized();
    }

    /**
     * The position in geo coordinates of the center of the scene.
     *
     * @remarks
     * Longitude values outside of -180 and +180 are acceptable.
     */
    set geoCenter(geoCenter: GeoCoordinates) {
        if (geoCenter.altitude !== undefined) {
            this.projection.projectPoint(geoCenter, this.m_camera.position);
        } else {
            // Preserve the current altitude
            const altitude = this.geoCenter.altitude;

            this.projection.projectPoint(
                new GeoCoordinates(geoCenter.latitude, geoCenter.longitude, altitude),
                this.m_camera.position
            );
        }

        this.update();
    }

    /**
     * The node in this MapView's scene containing the user {@link MapAnchor}s.
     *
     * @remarks
     * All (first level) children of this node will be positioned in world space according to the
     * [[MapAnchor.geoPosition]].
     * Deeper level children can be used to position custom objects relative to the anchor node.
     */
    get mapAnchors(): MapAnchors {
        return this.m_mapAnchors;
    }

    /**
     * Nanite 渲染系统（惰性创建，首个 .nanite 资产入场前可能是 undefined）。
     * 宿主经它设置全局风（`naniteSystem?.setWind(...)`，UE WindDirectionalSource
     * 的对应物；作用范围 = 声明 `mesh.windSway` 的资产）等运行时状态。
     */
    get naniteSystem(): NaniteSystem | undefined {
        return this.m_naniteSystem;
    }

    /**
     * HLOD runtime installed by {@link loadHlod}, if any.
     */
    get hlodSystem(): HlodSystem | undefined {
        return this.m_hlodSystem;
    }

    /**
     * Loads an `hlod.manifest.json` and drives it from the render loop.
     *
     * The manifest is a flat world-Cartesian tile list (docs/hlod-pipeline-design.md
     * §2-4): tile roots are mounted into this view's per-frame {@link m_sceneRoot}
     * with `position = anchor - cameraPosition` and an identity rotation, so
     * tiles render in the same relative-to-eye frame as the rest of the scene.
     * No map anchor is created for them. Asynchronous proxy loads request a frame
     * through {@link update}. Source visibility is delegated to
     * `options.sceneAdapter.setSourceState` (the editor owns the source data) and
     * defaults to leaving it untouched.
     *
     * A previously installed HLOD system is disposed before the new manifest is
     * fetched; if loading fails, the new system is disposed and the error is
     * rethrown.
     */
    async loadHlod(
        manifestUrl: string,
        options: Omit<HlodSystemOptions, "sceneRoot"> = {}
    ): Promise<HlodSystem> {
        if (this.disposed) {
            throw new Error("loadHlod(): MapView has been disposed of.");
        }
        this.disposeHlod();
        const system = new HlodSystem({
            ...options,
            // UE's dithered LOD hand-over is time based (`lod.TemporalLag`).
            temporalLodTransition: options.temporalLodTransition ?? true,
            sceneRoot: this.m_sceneRoot,
            naniteSystem: options.naniteSystem ?? (() => this.m_naniteSystem),
            onNeedsUpdate: () => {
                options.onNeedsUpdate?.();
                this.update();
            }
        });
        this.m_hlodSystem = system;
        try {
            await system.loadManifest(manifestUrl);
        } catch (error) {
            if (this.m_hlodSystem === system) {
                this.m_hlodSystem = undefined;
            }
            system.dispose();
            throw error;
        }
        this.update();
        return system;
    }

    /** Disposes the installed HLOD system (releases proxies and unmounts its tile roots). */
    disposeHlod(): void {
        this.m_hlodSystem?.dispose();
        this.m_hlodSystem = undefined;
    }

    /**
     * Whether the theme asked for Nanite HZB occlusion culling
     * (`theme.nanite.occlusion`, default true). The depth source is only fed
     * to the Nanite system while this is enabled.
     */
    get naniteOcclusionEnabled(): boolean {
        return this.m_naniteOcclusionEnabled;
    }

    /**
     * The position in world coordinates of the center of the scene.
     */
    get worldCenter(): THREE.Vector3 {
        return this.m_camera.position;
    }

    /**
     * Get the [[PickHandler]] for this `mapView`.
     */
    get pickHandler(): PickHandler {
        return this.m_pickHandler;
    }

    /**
     * @internal
     * Get the {@link ImageCache} that belongs to this `MapView`.
     *
     * Images stored in this cache are primarily used for POIs (icons) and they are used with the
     * current theme. Although images can be explicitly added and removed from the cache, it is
     * advised not to remove images from this cache. If an image that is part of client code
     * should be removed at any point other than changing the theme, the {@link useImageCache}
     * should be used instead.
     */
    get imageCache(): MapViewImageCache {
        return this.m_themeManager.imageCache;
    }

    /**
     * Get the {@link ImageCache} for user images that belongs to this `MapView`.
     *
     * Images added to this cache can be removed if no longer required.
     */
    get userImageCache(): MapViewImageCache {
        return this.m_userImageCache;
    }

    /**
     * @hidden
     * @internal
     * Get the {@link PoiManager} that belongs to this `MapView`.
     */
    get poiManager(): PoiManager {
        return this.m_poiManager;
    }

    /**
     * @hidden
     * Get the array of {@link PoiTableManager} that belongs to this `MapView`.
     */
    get poiTableManager(): PoiTableManager {
        return this.m_poiTableManager;
    }

    /**
     * The minimum camera height in meters.
     */
    get minCameraHeight(): number {
        return this.m_minCameraHeight;
    }

    /**
     * The minimum zoom level.
     */
    get minZoomLevel(): number {
        return this.m_minZoomLevel;
    }

    /**
     * The minimum zoom level.
     */
    set minZoomLevel(zoomLevel: number) {
        this.m_minZoomLevel = zoomLevel;
        this.update();
    }

    /**
     * The maximum zoom level. Default is 14.
     */
    get maxZoomLevel(): number {
        return this.m_maxZoomLevel;
    }

    /**
     * The maximum zoom level.
     */
    set maxZoomLevel(zoomLevel: number) {
        this.m_maxZoomLevel = zoomLevel;
        this.update();
    }

    /**
     * The view's maximum bounds in geo coordinates if any.
     */
    get geoMaxBounds(): GeoBox | undefined {
        return this.m_geoMaxBounds;
    }

    /**
     * Sets or clears the view's maximum bounds in geo coordinates.
     *
     * @remarks
     * If set, the view will be
     * constrained to the given geo bounds.
     */
    set geoMaxBounds(bounds: GeoBox | undefined) {
        this.m_geoMaxBounds = bounds;
        this.m_worldMaxBounds = this.m_geoMaxBounds
            ? this.projection.projectBox(
                  this.m_geoMaxBounds,
                  this.projection.type === ProjectionType.Planar
                      ? new THREE.Box3()
                      : new OrientedBox3()
              )
            : undefined;
    }

    /**
     * @hidden
     * @internal
     * The view's maximum bounds in world coordinates if any.
     */
    get worldMaxBounds(): THREE.Box3 | OrientedBox3 | undefined {
        return this.m_worldMaxBounds;
    }

    /**
     * Returns the zoom level for the given camera setup.
     */
    get zoomLevel(): number {
        return this.m_zoomLevel;
    }

    set zoomLevel(zoomLevel: number) {
        this.lookAtImpl({ zoomLevel });
    }

    /**
     * Returns tilt angle in degrees.
     */
    get tilt(): number {
        return THREE.MathUtils.radToDeg(this.m_pitch);
    }

    /**
     * Set the tilt angle of the map.
     * @param tilt -: New tilt angle in degrees.
     */
    set tilt(tilt: number) {
        this.lookAtImpl({ tilt });
    }

    /**
     * Returns heading angle in degrees.
     */
    get heading(): number {
        return -THREE.MathUtils.radToDeg(this.m_yaw);
    }

    /**
     * Set the heading angle of the map.
     * @param heading -: New heading angle in degrees.
     */
    set heading(heading: number) {
        this.lookAtImpl({ heading });
    }

    /**
     * Environment used to evaluate dynamic scene expressions.
     */
    get env(): Env {
        return this.m_env;
    }

    /**
     * Returns the storage level for the given camera setup.
     * @remarks
     * Actual storage level of the rendered data also depends
     * on {@link DataSource.storageLevelOffset}.
     */
    get storageLevel(): number {
        return THREE.MathUtils.clamp(
            Math.floor(this.m_zoomLevel),
            this.m_minZoomLevel,
            this.m_maxZoomLevel
        );
    }

    /**
     * Returns height of the viewport in pixels.
     */
    get viewportHeight(): number {
        return this.canvas.height;
    }

    /**
     * Returns `true` if the native renderer antialiasing (MSAA) is enabled.
     *
     * @default `true`
     */
    get nativeWebglAntialiasEnabled(): boolean {
        return this.m_options.enableNativeWebglAntialias === undefined
            ? false
            : this.m_options.enableNativeWebglAntialias;
    }

    /**
     * Returns {@link DataSource}s displayed by this `MapView`.
     */
    get dataSources(): DataSource[] {
        return this.m_tileDataSources;
    }

    /**
     * Set's the way in which the fov is calculated on the map view.
     *
     * @remarks
     * Note, for this to take visual effect, the map should be rendered
     * after calling this function.
     * @param fovCalculation - How the FOV is calculated.
     */
    setFovCalculation(fovCalculation: FovCalculation) {
        this.m_options.fovCalculation = fovCalculation;
        this.updateCameras();
    }

    /**
     * Returns the unique {@link DataSource} matching the given name.
     */
    getDataSourceByName(dataSourceName: string): DataSource | undefined {
        return this.m_tileDataSources.find(ds => ds.name === dataSourceName);
    }

    /**
     * Returns the array of {@link DataSource}s referring to the same [[StyleSet]].
     */
    getDataSourcesByStyleSetName(styleSetName: string): DataSource[] {
        return this.m_tileDataSources.filter(ds => ds.styleSetName === styleSetName);
    }

    /**
     * Returns true if the specified {@link DataSource} is enabled.
     */
    isDataSourceEnabled(dataSource: DataSource): boolean {
        return (
            dataSource.enabled &&
            dataSource.ready() &&
            this.m_connectedDataSources.has(dataSource.name) &&
            dataSource.isVisible(this.zoomLevel)
        );
    }

    /**
     * Adds a new {@link DataSource} to this `MapView`.
     *
     * @remarks
     * `MapView` needs at least one {@link DataSource} to display something.
     * @param dataSource - The data source.
     */
    async addDataSource(dataSource: DataSource): Promise<void> {
        const twinDataSource = this.getDataSourceByName(dataSource.name);
        if (twinDataSource !== undefined) {
            throw new Error(
                `A DataSource with the name "${dataSource.name}" already exists in this MapView.`
            );
        }

        dataSource.attach(this);
        dataSource.setEnableElevationOverlay(this.m_elevationProvider !== undefined);
        const conflictingDataSource = this.m_tileDataSources.find(
            ds => ds.addGroundPlane === true && !(ds instanceof BackgroundDataSource)
        );
        if (dataSource.addGroundPlane === true && conflictingDataSource !== undefined) {
            // eslint-disable-next-line no-console
            console.warn(
                `The DataSources ${dataSource.name} and ${conflictingDataSource.name} both have a ground plane added, this will cause problems with the fallback logic, see FLYWAVE-14728 & FLYWAVE-15488.`
            );
        }
        this.m_tileDataSources.push(dataSource);
        this.m_sceneEnvironment?.updateBackgroundDataSource();

        try {
            await dataSource.connect();

            const alreadyRemoved = !this.m_tileDataSources.includes(dataSource);
            if (alreadyRemoved) {
                return;
            }
            dataSource.addEventListener(MapViewEventNames.Update, () => {
                this.update();
            });

            const theme = await this.getTheme();
            dataSource.setLanguages(this.m_languages);

            if (theme !== undefined && theme.styles !== undefined) {
                await dataSource.setThemeFromBase(theme);
            }

            this.m_connectedDataSources.add(dataSource.name);

            this.dispatchEvent({
                type: MapViewEventNames.DataSourceConnect,
                dataSourceName: dataSource.name
            });

            this.update();
        } catch (error) {
            // error is a string if a promise was rejected.
            logger.error(
                `Failed to connect to datasource ${dataSource.name}: ${
                    (error as Error).message ?? error
                }`
            );

            this.m_failedDataSources.add(dataSource.name);
            this.dispatchEvent({
                type: MapViewEventNames.DataSourceConnect,
                dataSourceName: dataSource.name,
                error
            });
        }
    }

    /**
     * Removes {@link DataSource} from this `MapView`.
     *
     * @param dataSource - The data source to be removed
     */
    removeDataSource(dataSource: DataSource) {
        const dsIndex = this.m_tileDataSources.indexOf(dataSource);
        if (dsIndex === -1) {
            return;
        }
        dataSource.detach(this);

        this.m_visibleTiles.removeDataSource(dataSource);
        this.m_tileDataSources.splice(dsIndex, 1);
        this.m_connectedDataSources.delete(dataSource.name);
        this.m_failedDataSources.delete(dataSource.name);

        this.m_sceneEnvironment.updateBackgroundDataSource();

        this.update();
    }

    /**
     * Access the `VisibleTileSet` to get access to all current datasources and their visible tiles.
     */
    get visibleTileSet(): VisibleTileSet {
        return this.m_visibleTiles;
    }

    /**
     * Adds new overlay text elements to this `MapView`.
     *
     * @param textElements - Array of {@link TextElement} to be added.
     */
    addOverlayText(textElements: TextElement[]): void {
        this.m_textElementsRenderer.addOverlayText(textElements);
        this.update();
    }

    /**
     * Adds new overlay text elements to this `MapView`.
     *
     * @param textElements - Array of {@link TextElement} to be added.
     */
    clearOverlayText(): void {
        this.m_textElementsRenderer.clearOverlayText();
    }

    /**
     * Adjusts the camera to look at a given geo coordinate with tilt and heading angles.
     *
     * @remarks
     * #### Note on `target` and `bounds`
     *
     * If `bounds` are specified, `zoomLevel` and `distance` parameters are ignored and `lookAt`
     * calculates best zoomLevel (and possibly target) to fit given bounds.
     *
     * Following table shows how relation between `bounds` and target.
     *
     * | `bounds`             | `target`    | actual `target`
     * | ------               | ------      | --------
     * | {@link @flywave/flywave-geoutils#GeoBox}           | _defined_   | `params.target` is used
     * | {@link @flywave/flywave-geoutils#GeoBox}           | `undefined` | `bounds.center` is used as new `target`
     * | {@link @flywave/flywave-geoutils#GeoBoxExtentLike} | `undefined` | current `MapView.target` is used
     * | {@link @flywave/flywave-geoutils#GeoBoxExtentLike} | _defined_   | `params.target` is used
     * | [[GeoCoordLike]][]   | `undefined` | new `target` is calculated as center of world box covering given points
     * | [[GeoCoordLike]][]   | _defined_   | `params.target` is used and zoomLevel is adjusted to view all given geo points
     *
     * In each case, `lookAt` finds minimum `zoomLevel` that covers given extents or geo points.
     *
     * With flat projection, if `bounds` represents points on both sides of anti-meridian, and
     * {@link MapViewOptions.tileWrappingEnabled} is used, `lookAt` will use this knowledge and find
     * minimal view that may cover "next" or "previous" world.
     *
     * With sphere projection if `bounds` represents points on both sides of globe, best effort
     * method is used to find best `target``.
     *
     * #### Examples
     *
     * ```typescript
     * mapView.lookAt({heading: 90})
     *     // look east retaining current `target`, `zoomLevel` and `tilt`
     *
     * mapView.lookAt({lat: 40.707, lng: -74.01})
     *    // look at Manhattan, New York retaining other view params
     *
     * mapView.lookAt(bounds: { latitudeSpan: 10, longitudeSpan: 10})
     *    // look at current `target`, but extending zoomLevel so we see 10 degrees of lat/long span
     * ```
     *
     * @see More examples in [[LookAtExample]].
     *
     * @param params - {@link LookAtParams}
     *
     * {@labels WITH_PARAMS}
     */
    lookAt(params: Partial<LookAtParams>): void;

    /**
     * The method that sets the camera to the desired angle (`tiltDeg`) and `distance` (in meters)
     * to the `target` location, from a certain heading (`headingAngle`).
     *
     * @remarks
     * @param target - The location to look at.
     * @param distance - The distance of the camera to the target in meters.
     * @param tiltDeg - The camera tilt angle in degrees (0 is vertical), curbed below 89deg
     *                @default 0
     * @param headingDeg - The camera heading angle in degrees and clockwise (as opposed to yaw)
     *                   @default 0
     * starting north.
     * @deprecated Use lookAt version with {@link LookAtParams} object parameter.
     */
    lookAt(target: GeoCoordLike, distance: number, tiltDeg?: number, headingDeg?: number): void;

    lookAt(
        targetOrParams: GeoCoordLike | Partial<LookAtParams>,
        distance?: number,
        tiltDeg?: number,
        headingDeg?: number
    ): void {
        if (isGeoCoordinatesLike(targetOrParams)) {
            const zoomLevel =
                distance !== undefined
                    ? MapViewUtils.calculateZoomLevelFromDistance(this, distance)
                    : undefined;

            const params: Partial<LookAtParams> = {
                target: targetOrParams,
                zoomLevel,
                tilt: tiltDeg,
                heading: headingDeg
            };
            this.lookAtImpl(params);
        } else if (typeof targetOrParams === "object") {
            this.lookAtImpl(targetOrParams as Partial<LookAtParams>);
        }
    }

    /**
     * Updates the value of a dynamic property.
     *
     * @remarks
     * Property names starting with a `$`-sign are reserved and any attempt to change their value
     * will result in an error.
     *
     * Themes can access dynamic properties using the `Expr` operator `["dynamic-properties"]`,
     * for example:
     *
     *   `["get", "property name", ["dynamic-properties"]]`
     *
     * @param name - The name of the property.
     * @param value - The value of the property.
     */
    setDynamicProperty(name: string, value: Value) {
        if (name.startsWith("$")) {
            throw new Error(`failed to update the value of the dynamic property '${name}'`);
        }
        this.m_env.entries[name] = value;
        this.update();
    }

    /**
     * Removes the given dynamic property from this {@link MapView}.
     *
     * @remarks
     * Property names starting with a `$`-sign are reserved and any attempt to change their value
     * will result in an error.
     *
     * @param name - The name of the property to remove.
     */
    removeDynamicProperty(name: string) {
        if (name.startsWith("$")) {
            throw new Error(`failed to remove the dynamic property '${name}'`);
        }
        delete this.m_env.entries[name];
        this.update();
    }

    /**
     * Returns `true` if this `MapView` is constantly redrawing the scene.
     */
    get animating(): boolean {
        return this.m_animationCount > 0;
    }

    /**
     * Begin animating the scene.
     */
    beginAnimation() {
        if (this.m_animationCount++ === 0) {
            this.update();
            this.ANIMATION_STARTED_EVENT.time = Date.now();
            this.dispatchEvent(this.ANIMATION_STARTED_EVENT);
        }
    }

    /**
     * Stop animating the scene.
     */
    endAnimation() {
        if (this.m_animationCount > 0) {
            --this.m_animationCount;
        }

        if (this.m_animationCount === 0) {
            this.ANIMATION_FINISHED_EVENT.time = Date.now();
            this.dispatchEvent(this.ANIMATION_FINISHED_EVENT);
        }
    }

    private m_activeCameraAnimation?: CameraKeyTrackAnimation;

    flyTo(options: FlyToOptions): Promise<void> {
        return new Promise<void>(resolve => {
            if (this.m_activeCameraAnimation?.isRunning()) {
                this.m_activeCameraAnimation.stop();
            }

            const start = new ControlPoint({
                timestamp: 0,
                target: this.target,
                tilt: this.tilt,
                heading: this.heading,
                distance: this.targetDistance
            });

            const targetDistance =
                options.distance ??
                (options.zoomLevel !== undefined
                    ? MapViewUtils.calculateDistanceFromZoomLevel(this, options.zoomLevel)
                    : this.targetDistance);

            const end = new ControlPoint({
                timestamp: options.duration ?? 5,
                target: options.target ?? this.target,
                tilt: options.tilt ?? this.tilt,
                heading: options.heading ?? this.heading,
                distance: targetDistance
            });

            const duration = options.duration ?? 5;
            const flyOptions =
                options.curve === "bow"
                    ? CameraAnimationBuilder.createBowFlyToOptions(
                          this,
                          start,
                          end,
                          options.altitude,
                          duration
                      )
                    : { controlPoints: [start, end] };

            const animation = new CameraKeyTrackAnimation(this, flyOptions);
            this.m_activeCameraAnimation = animation;
            animation.start(undefined, () => {
                resolve();
            });
        });
    }

    flyToBounds(options: FlyToBoundsOptions): Promise<void> {
        return new Promise<void>(resolve => {
            this.lookAt({
                bounds: options.bounds,
                tilt: options.tilt,
                heading: options.heading
            });

            const start = new ControlPoint({
                timestamp: 0,
                target: this.target,
                tilt: this.tilt,
                heading: this.heading,
                distance: this.targetDistance
            });

            const end = new ControlPoint({
                timestamp: options.duration ?? 5,
                target: this.target,
                tilt: this.tilt,
                heading: this.heading,
                distance: this.targetDistance
            });

            const duration = options.duration ?? 5;
            const flyOptions =
                options.curve === "bow"
                    ? CameraAnimationBuilder.createBowFlyToOptions(
                          this,
                          start,
                          end,
                          options.altitude,
                          duration
                      )
                    : { controlPoints: [start, end] };

            const animation = new CameraKeyTrackAnimation(this, flyOptions);
            this.m_activeCameraAnimation = animation;
            animation.start(undefined, () => {
                resolve();
            });
        });
    }

    stopCameraAnimation(): void {
        if (this.m_activeCameraAnimation?.isRunning()) {
            this.m_activeCameraAnimation.stop();
        }
    }

    get isCameraAnimating(): boolean {
        return this.m_activeCameraAnimation?.isRunning() ?? false;
    }

    /**
     * Returns `true` if the camera moved in the last frame.
     */
    get cameraIsMoving() {
        return this.m_movementDetector.cameraIsMoving;
    }

    /**
     * Returns `true` if the current frame will immediately be followed by another frame.
     * @deprecated This should only be used for the internal handling of the render loop,
     * if you use your own RenderLoop use {@link MapView::renderSync} in combination with
     * {@link MapViewEventNames.FrameComplete}
     **/
    get isDynamicFrame(): boolean {
        return (
            !this.m_visibleTiles.allVisibleTilesLoaded ||
            this.m_themeManager.isUpdating() ||
            this.cameraIsMoving ||
            this.animating ||
            this.m_updatePending ||
            this.m_animatedExtrusionHandler.isAnimating ||
            this.m_textElementsRenderer.isUpdatePending ||
            this.m_textElementsRenderer.loading ||
            this.hasAnimatedTiles ||
            this.m_prewarm?.isRunning === true ||
            this.m_incrementalPrewarmRunning ||
            this.m_sceneEnvironment?.isSunTimeAnimating === true ||
            // Nanite vertex pages are scheduled inside the frames; keep producing them while a
            // wanted page is in flight or has just been decoded, otherwise the assets freeze at
            // their streaming frontier (coarse parent clusters) until the camera moves.
            this.m_naniteSystem?.isStreaming === true ||
            // Post-processing pipeline rebuilds requested outside the frame
            // loop (e.g. an async LUT/cloud texture finishing its load) must
            // keep the loop alive until vrm.render() consumed the flag.
            this.mapRenderingManager.viewRenderManager?.needsUpdate === true
        );
    }

    /**
     * True when any currently rendered tile contains time-animated materials
     * (e.g. the `water` technique). The render loop must keep producing frames
     * for their TSL `time` nodes to advance while they are on screen — and may
     * stop once no animated tile is rendered anymore.
     */
    get hasAnimatedTiles(): boolean {
        for (const { renderedTiles } of this.m_visibleTiles.dataSourceTileList) {
            for (const tile of renderedTiles.values()) {
                if (tile.hasAnimatedMaterials) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Returns the ratio between a pixel and a world unit for the current camera (in the center of
     * the camera projection).
     */
    get pixelToWorld(): number {
        if (this.m_pixelToWorld === undefined) {
            // At this point fov calculation should be always defined.
            assert(this.m_options.fovCalculation !== undefined);
            // NOTE: Look at distance is the distance to camera focus (and pivot) point.
            // In screen space this point is located in the center of canvas.
            // Given that zoom level is not modified (clamped by camera pitch), the following
            // formulas are all equivalent:
            // lookAtDistance = (EQUATORIAL_CIRCUMFERENCE * focalLength) / (256 * zoomLevel^2);
            // lookAtDistance = abs(cameraPos.z) / cos(cameraPitch);
            // Here we may use precalculated target distance (once pre frame):
            const lookAtDistance = this.m_targetDistance;
            const focalLength = CameraUtils.getFocalLength(this.m_camera);
            assert(focalLength !== undefined);

            // Find world space object size that corresponds to one pixel on screen.
            this.m_pixelToWorld = CameraUtils.convertScreenToWorldSize(
                focalLength!,
                lookAtDistance,
                1
            );
        }
        return this.m_pixelToWorld;
    }

    /**
     * Returns the ratio between a world and a pixel unit for the current camera (in the center of
     * the camera projection).
     */
    get worldToPixel() {
        return 1.0 / this.pixelToWorld;
    }

    get pixelRatio(): number {
        if (this.m_pixelRatio !== undefined) {
            return this.m_pixelRatio;
        }
        return typeof window !== "undefined" && window.devicePixelRatio !== undefined
            ? window.devicePixelRatio
            : 1.0;
    }

    /**
     * PixelRatio in the WebGlRenderer. May contain values > 1.0 for high resolution screens
     * (HiDPI).
     *
     * @remarks
     * A value of `undefined` will make the getter return `window.devicePixelRatio`, setting a value
     * of `1.0` will disable the use of HiDPI on all devices.
     *
     * @note Since the current pixelRatio may have been used in some calculations (e.g. the icons)
     * they may appear in the wrong size now. To ensure proper display of data, a call to
     * `clearTileCache()` is required if the pixelRatio is changed after tiles have been loaded.
     *
     * @memberof MapView
     */
    set pixelRatio(pixelRatio: number) {
        this.m_pixelRatio = pixelRatio;
        if (this.renderer.getPixelRatio() !== this.pixelRatio) {
            this.renderer.setPixelRatio(this.pixelRatio);
        }
    }

    /**
     * Maximum FPS (Frames Per Second).
     *
     * @remarks
     * If VSync in enabled, the specified number may not be
     * reached, but instead the next smaller number than `maxFps` that is equal to the refresh rate
     * divided by an integer number.
     *
     * E.g.: If the monitors refresh rate is set to 60hz, and if `maxFps` is set to a value of `40`
     * (60hz/1.5), the actual used FPS may be 30 (60hz/2). For displays that have a refresh rate of
     * 60hz, good values for `maxFps` are 30, 20, 15, 12, 10, 6, 3 and 1. A value of `0` is ignored.
     */
    set maxFps(value: number) {
        this.m_options.maxFps = value;
        this.m_taskScheduler.maxFps = value;
    }

    get maxFps(): number {
        //this cannot be undefined, as it is defaulting to 0 in the constructor
        return this.m_options.maxFps as number;
    }

    /**
     * PixelRatio ratio for rendering when the camera is moving or an animation is running.
     *
     * @remarks
     * Useful when rendering on high resolution displays with low performance GPUs
     * that may be fill-rate-limited.
     *
     * If a value is specified, a low resolution render pass is used to render the scene into a
     * low resolution render target, before it is copied to the screen.
     *
     * A value of `undefined` disables the low res render pass. Values between 0.5 and
     * `window.devicePixelRatio` can be tried to give  good results. The value should not be larger
     * than `window.devicePixelRatio`.
     *
     * @note Since no anti-aliasing is applied during dynamic rendering with `dynamicPixelRatio`
     * defined, visual artifacts may occur, especially with thin lines..
     *
     * @note The resolution of icons and text labels is not affected.
     *
     * @default `undefined`
     */
    set dynamicPixelRatio(ratio: number | undefined) {
        this.mapRenderingManager.lowResPixelRatio = ratio;
    }

    get dynamicPixelRatio(): number | undefined {
        return this.mapRenderingManager.lowResPixelRatio;
    }

    /**
     * Returns the screen position of the given geo or world position.
     *
     * @param pos - The position as a {@link @flywave/flywave-geoutils#GeoCoordLike} or
     * {@link https://threejs.org/docs/#api/en/math/Vector3 | THREE.Vector3} world position.
     * @returns The screen position in CSS/client coordinates (no pixel ratio applied) or
     * `undefined`.
     */
    getScreenPosition(pos: GeoCoordLike | THREE.Vector3): THREE.Vector2 | undefined {
        if (isVector3Like(pos)) {
            cache.vector3[0].copy(pos);
        } else {
            this.projection.projectPoint(GeoCoordinates.fromObject(pos), cache.vector3[0]);
        }
        const p = this.m_screenProjector.project(cache.vector3[0]);
        if (p !== undefined) {
            const { width, height } = this.getCanvasClientSize();
            p.x = p.x + width / 2;
            p.y = height - (p.y + height / 2);
        }
        return p;
    }

    getWorldPositionAt(
        x: number,
        y: number,
        fallback: true,
        options?: WorldPositionOptions
    ): THREE.Vector3;
    getWorldPositionAt(
        x: number,
        y: number,
        fallback?: boolean,
        options?: WorldPositionOptions
    ): THREE.Vector3 | null;

    /**
     * Returns the world space position from the given screen position.
     *
     * @remarks
     * If `fallback !== true` the return value can be `null`, in case the camera has a high tilt
     * and the given `(x, y)` value is not intersecting the ground plane.
     * If `fallback === true` the return value will always exist but it might not be on the earth
     * surface.
     *
     * This method automatically uses GPU depth buffer for accurate positioning (including terrain
     * and 3D models). When depth reading fails, it falls back to raycasting against the math
     * model (sphere or plane).
     *
     * @param x - The X position in css/client coordinates (without applied display ratio).
     * @param y - The Y position in css/client coordinates (without applied display ratio).
     * @param fallback - Whether to compute a fallback position if depth reading fails.
     * @param options - Query stage control: `useDepth: false` skips the GPU depth stage,
     * `excludeObjects` makes hits on given object subtrees count as a miss (e.g. a placement
     * preview following the cursor), and `terrainOnly: true` answers from elevation-providing
     * data sources only (implies skipping the depth stage).
     */
    getWorldPositionAt(
        x: number,
        y: number,
        fallback?: boolean,
        options?: WorldPositionOptions
    ): THREE.Vector3 | null {
        // Always try to read depth first (includes terrain and 3D models) —
        // unless the caller opts out because scene objects must not answer.
        // A terrain-only query cannot use depth either: the depth buffer holds
        // every rendered surface, not just terrain.
        const useDepth = options?.useDepth !== false && options?.terrainOnly !== true;
        if (useDepth) {
            const worldPosByDepth = this.getWorldPositionAtByDepth(x, y, options?.excludeObjects);
            if (worldPosByDepth !== null) {
                return worldPosByDepth;
            }
        }

        // Depth readback is asynchronous and lands only after a rendered
        // frame, so the first query at any pixel falls through here. Cast the
        // ray through the data sources' surface raycast (the same DEM
        // bisection the camera collision uses) for a sub-meter pixel-accurate
        // hit without waiting for any frame.
        this.m_raycaster.setFromCamera(this.getNormalizedScreenCoordinates(x, y), this.m_camera);
        const worldPosByTerrain = this.castRayThroughDataSources(
            this.m_raycaster,
            false,
            options?.excludeObjects,
            options?.terrainOnly === true
        );
        if (worldPosByTerrain !== null) {
            return worldPosByTerrain.point;
        }

        // No DEM surface hit (below the bisection zoom gate / no elevation
        // source): use raycasting against math model (fallback)
        return this.getWorldPositionAtWithRaycast(x, y, fallback);
    }

    /**
     * Ask every attached tile data source where the given ray hits its data —
     * the data sources' `raycast` (`ICameraCollidable`) contract that the
     * camera collision and the screen-to-surface query share. Sources gate
     * themselves (elevation present, zoom sufficient); with
     * `collisionOnly` the sources that did not opt into camera collision are
     * skipped (the `MapControls` filter). `excludeObjects` drops intersections
     * whose hit object belongs to an excluded subtree; `terrainOnly` keeps only
     * elevation-providing sources (skips primitive / 3D-tiles data sources).
     * @returns Nearest hit — `distance` in the raycaster's frame, `point`
     * already translated to the geo frame — or `null` when nothing was hit.
     */
    public castRayThroughDataSources(
        raycaster: THREE.Raycaster,
        collisionOnly: boolean,
        excludeObjects?: readonly THREE.Object3D[],
        terrainOnly: boolean = false
    ): { distance: number; point: THREE.Vector3 } | null {
        const intersections: THREE.Intersection[] = [];
        for (const dataSource of this.dataSources) {
            const candidate = dataSource as unknown as {
                raycast?: (raycaster: THREE.Raycaster, intersections: THREE.Intersection[]) => void;
                enableCameraCollision?: boolean;
                getElevationProvider?: () => unknown;
            };
            if (typeof candidate.raycast !== "function") {
                continue;
            }
            if (collisionOnly && !candidate.enableCameraCollision) {
                continue;
            }
            // Terrain-only: elevation-providing sources are the DEM surface
            // providers; primitive/3D-tiles/anchor sources are skipped even
            // though they expose their own `raycast`.
            if (
                terrainOnly &&
                typeof (dataSource as Partial<TerrainDataSource>).getElevationProvider !==
                    "function"
            ) {
                continue;
            }
            candidate.raycast(raycaster, intersections);
        }

        // Excluded subtrees must not answer, on the CPU route as well: data
        // sources raycast the scene's registered objects (the primitive data
        // source walks every registered primitive, preview included), so the
        // filter is by hit object rather than by data source.
        const hits =
            excludeObjects !== undefined && excludeObjects.length > 0
                ? intersections.filter(
                      intersection => !this.isExcludedObject(intersection.object, excludeObjects)
                  )
                : intersections;
        if (hits.length === 0) {
            return null;
        }
        hits.sort((a, b) => a.distance - b.distance);
        const nearest = hits[0];
        // Hit points are in render space per the data source contract.
        return { distance: nearest.distance, point: nearest.point.add(this.camera.position) };
    }

    private getWorldPositionAtByDepth(
        x: number,
        y: number,
        excludeObjects?: readonly THREE.Object3D[]
    ): THREE.Vector3 | null {
        const ndc = this.getNormalizedScreenCoordinates(x, y);
        const ndcVector = new THREE.Vector3(ndc.x, ndc.y, 0.5);

        let depth: number | null;
        if (excludeObjects !== undefined && excludeObjects.length > 0) {
            // Excluding objects needs the rendered object behind the pixel:
            // the pickId packed into the same readback resolves it (shared
            // slot mechanics with readDepth, no extra render pass).
            const vrm = this.mapRenderingManager.viewRenderManager;
            if (vrm === undefined) {
                return null;
            }
            const pick = vrm.readPickSync(ndcVector);
            if (pick === null || pick.pickId <= 0) {
                // Cold pixel or sky/background: nothing rendered to answer with.
                return null;
            }
            const hitObject = vrm.getPickedObject(pick.pickId);
            if (hitObject !== undefined && this.isExcludedObject(hitObject, excludeObjects)) {
                // Depth belongs to an excluded subtree (e.g. the placement
                // preview): treat as a miss so the caller falls through to
                // the terrain raycast / math model.
                return null;
            }
            depth = pick.depth;
        } else {
            depth = this.mapRenderingManager.readDepth(ndcVector);
        }

        if (depth === null) {
            return null;
        }
        const ndcWithDepth = new THREE.Vector3(ndc.x, ndc.y, depth * 2.0 - 1.0);

        const worldPosition = new THREE.Vector3();
        return this.ndcToView(ndcWithDepth, worldPosition).add(this.camera.position);
    }

    /** Whether the rendered object (or any of its ancestors) is one of the excluded roots. */
    private isExcludedObject(
        object: THREE.Object3D,
        excludeObjects: readonly THREE.Object3D[]
    ): boolean {
        for (let node: THREE.Object3D | null = object; node !== null; node = node.parent) {
            if (excludeObjects.includes(node)) {
                return true;
            }
        }
        return false;
    }

    private getWorldPositionAtWithRaycast(
        x: number,
        y: number,
        fallback?: boolean
    ): THREE.Vector3 | null {
        this.m_raycaster.setFromCamera(this.getNormalizedScreenCoordinates(x, y), this.m_camera);
        const worldPos =
            this.projection.type === ProjectionType.Spherical
                ? ((this.projection as SphereProjection).rayCast(
                      cache.vector3[0],
                      this.m_raycaster.ray.origin,
                      this.m_raycaster.ray.origin.clone().add(this.m_raycaster.ray.direction)
                  ),
                  cache.vector3[0])
                : this.m_raycaster.ray.intersectPlane(this.m_plane, cache.vector3[0]);

        if (worldPos === null && fallback === true) {
            const cosAlpha = this.m_camera
                .getWorldDirection(cache.vector3[0])
                .dot(this.m_raycaster.ray.direction);

            return cache.vector3[0]
                .copy(this.m_raycaster.ray.direction)
                .multiplyScalar(this.m_camera.far / cosAlpha)
                .add(this.m_camera.position);
        }
        if (worldPos !== null) {
            // Align the math-surface fallback with the terrain: raise the
            // sea-level sphere / z=0 plane intersection to the DEM elevation,
            // mirroring the camera target path (getTargetAndDistance ->
            // getWorldTargetFromCamera, which intersects the ground surface
            // raised by the elevation). Without this, the raycast fallback
            // that serves the first query at any pixel (the GPU depth readback
            // is async and lands only after a rendered frame) returns a
            // sea-level point under elevated terrain. No-op without an
            // elevation source, or before elevation data has loaded.
            this.elevateWorldPositionToTerrain(worldPos);
        }
        return worldPos;
    }

    /**
     * Refine a math-surface raycast hit (sea-level sphere / z=0 plane) to the
     * terrain elevation from the elevation provider. Two iterations converge
     * the parallax between the sea-level hit and the elevated terrain hit.
     * Leaves the point unchanged when no elevation source is attached or no
     * elevation data is loaded yet (height 0 / undefined), preserving the
     * previous behavior in those states.
     */
    private elevateWorldPositionToTerrain(worldPos: THREE.Vector3): void {
        const elevationProvider = this.m_elevationProvider;
        if (elevationProvider === undefined) {
            return;
        }
        const ray = this.m_raycaster.ray;
        const spherical = this.projection.type === ProjectionType.Spherical;
        const hit = new THREE.Vector3();
        for (let iteration = 0; iteration < 2; iteration++) {
            const elevation = elevationProvider.getHeight(this.projection.unprojectPoint(worldPos));
            if (elevation === undefined || elevation === 0) {
                return;
            }
            let intersected: boolean;
            if (spherical) {
                intersected =
                    (this.projection as SphereProjection).rayCast(
                        hit,
                        ray.origin,
                        ray.origin.clone().add(ray.direction),
                        elevation
                    ) !== -1;
            } else {
                intersected =
                    ray.intersectPlane(new THREE.Plane(this.m_plane.normal, -elevation), hit) !==
                    null;
            }
            if (!intersected) {
                return;
            }
            worldPos.copy(hit);
        }
    }

    /**
     * Same as {@link MapView.getGeoCoordinatesAt} but always returning a geo coordinate.
     */
    getGeoCoordinatesAt(x: number, y: number, fallback: true): GeoCoordinates;

    /**
     * Returns the {@link @flywave/flywave-geoutils#GeoCoordinates} from the
     * given screen position.
     *
     * @remarks
     * If `fallback !== true` the return value can be `null`, in case the camera has a high tilt
     * and the given `(x, y)` value is not intersecting the ground plane.
     * If `fallback === true` the return value will always exist but it might not be on the earth
     * surface.
     * If {@link MapView.tileWrappingEnabled} is `true` the returned geo coordinates will have a
     * longitude clamped to [-180,180] degrees.
     * The returned geo coordinates are not normalized so that a map object placed at that position
     * will be below the (x,y) screen coordinates, regardless which world repetition was on screen.
     *
     * @param x - The X position in css/client coordinates (without applied display ratio).
     * @param y - The Y position in css/client coordinates (without applied display ratio).
     * @param fallback - Whether to compute a fallback position if the earth surface is not hit.
     * @returns Un-normalized geo coordinates
     */
    getGeoCoordinatesAt(x: number, y: number, fallback?: boolean): GeoCoordinates | null;

    getGeoCoordinatesAt(x: number, y: number, fallback?: boolean): GeoCoordinates | null {
        const worldPosition = this.getWorldPositionAt(x, y, fallback);
        if (!worldPosition) {
            return null;
        }

        const geoPos = this.projection.unprojectPoint(worldPosition);
        if (!this.tileWrappingEnabled && this.projection.type === ProjectionType.Planar) {
            // When the map is not wrapped we clamp the longitude
            geoPos.longitude = THREE.MathUtils.clamp(geoPos.longitude, -180, 180);
        }
        return geoPos;
    }

    /**
     * Returns the normalized screen coordinates from the given pixel position.
     *
     * @param x - The X position in css/client coordinates (without applied display ratio).
     * @param y - The Y position in css/client coordinates (without applied display ratio).
     */
    getNormalizedScreenCoordinates(x: number, y: number): THREE.Vector2 {
        // use clientWidth and clientHeight as it does not apply the pixelRatio and
        // therefore supports also HiDPI devices
        const { width, height } = this.getCanvasClientSize();
        return new THREE.Vector2((x / width) * 2 - 1, -((y / height) * 2) + 1);
    }

    /**
     * Do a raycast on all objects in the scene. Useful for picking.
     *
     * @remarks
     * Limited to objects that THREE.js can raycast, the solid lines
     * that get their geometry in the shader cannot be tested
     * for intersection.
     *
     * Note, if a {@link DataSource} adds an [[Object3D]]
     * to a {@link Tile}, it will be only pickable once
     * {@link MapView.render} has been called, this is because
     * {@link MapView.render} method creates the
     * internal three.js root [[Object3D]] which is used in the [[PickHandler]] internally.
     * This method will not test for intersection custom objects added to the scene by for
     * example calling directly the [[scene.add]] method from THREE.
     *
     * @param x - The X position in css/client coordinates (without applied display ratio).
     * @param y - The Y position in css/client coordinates (without applied display ratio).
     * @param parameters - The intersection test behaviour may be adjusted by providing an instance
     * of {@link IntersectParams}.
     * @returns The list of intersection results.
     */
    intersectMapObjects(x: number, y: number, parameters?: IntersectParams): PickResult[] {
        return this.m_pickHandler.intersectMapObjects(x, y, parameters);
    }

    /**
     * Resize the HTML canvas element and the THREE.js `WebGLRenderer`.
     *
     * @param width - The new width.
     * @param height - The new height.
     */
    resize(width: number, height: number) {
        // A zero/NaN size carries no usable projection (and WebGPU rejects
        // zero-sized attachments); keep the previous size until a real resize
        // arrives. This is what an embedded/hidden window reports momentarily
        // while it is being collapsed or restored.
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
            return;
        }
        this.m_renderer.setSize(width, height, false);
        if (this.m_renderer.getPixelRatio() !== this.pixelRatio) {
            this.m_renderer.setPixelRatio(this.pixelRatio);
        }

        if (this.mapRenderingManager !== undefined) {
            this.mapRenderingManager.setSize(width, height);
        }

        if (this.collisionDebugCanvas !== undefined) {
            this.collisionDebugCanvas.width = width;
            this.collisionDebugCanvas.height = height;
        }

        this.updateCameras();
        this.update();

        this.dispatchEvent({
            type: MapViewEventNames.Resize,
            size: {
                width,
                height
            }
        });
    }

    /**
     * Redraws scene immediately
     *
     * @remarks
     * @note Before using this method, set `synchronousRendering` to `true`
     * in the {@link MapViewOptions}
     *
     * @param frameStartTime - Optional timestamp for start of frame.
     * Default: [[PerformanceTimer.now()]]
     */
    renderSync(frameStartTime?: number) {
        if (frameStartTime === undefined) {
            frameStartTime = PerformanceTimer.now();
        }
        this.renderGuarded(frameStartTime, true);
    }

    /**
     * Requests a redraw of the scene.
     */
    update() {
        if (this.disposed) {
            logger.warn("update(): MapView has been disposed of.");
            return;
        }

        this.dispatchEvent(this.UPDATE_EVENT);

        // Skip if update is already in progress
        if (this.m_updatePending) {
            return;
        }

        // Set update flag
        this.m_updatePending = true;

        this.startRenderLoop();
    }

    /**
     * Returns `true` if an update has already been requested, such that after a currently rendering
     * frame, the next frame will be rendered immediately.
     */
    get updatePending(): boolean {
        return this.m_updatePending;
    }

    /**
     * Requests a redraw of the scene.
     * @deprecated Use the [[update]] method instead.
     */
    requestUpdateIfNeeded() {
        this.update();
    }

    /**
     * Remaining GPU compile work in the current prewarm phase (UE
     * `FShaderPipelineCache::NumPrecompilesRemaining` analogue). `0` once the
     * engine has finished precompiling and is ready to present frames.
     */
    get compileRemaining(): number {
        return this.m_prewarm?.remaining ?? 0;
    }

    /** Read-only pipeline prewarm status. Applications need not call anything. */
    get compileStatus(): PrewarmStatus {
        return this.m_prewarm?.status ?? { phase: "idle", loaded: 0, total: 0, remaining: 0 };
    }

    /** Lazily creates the engine-internal prewarm coordinator. */
    private getPrewarm(): PrewarmCoordinator {
        if (!this.m_prewarm) {
            this.m_prewarm = new PrewarmCoordinator({
                runner: {
                    // Never block the first frame on optional/background data
                    // sources (e.g. a model-preview ground-tile raster that may
                    // load slowly or fail): prewarm what is mounted now and let
                    // incremental prewarm handle content arriving later.
                    isDataReady: () => true,
                    collectComputeNodes: () => this.m_naniteSystem?.collectComputeNodes() ?? [],
                    compileCompute: async (nodes, onProgress) => {
                        await this.m_renderer.compileComputeAsync([...nodes], event =>
                            onProgress(event.loaded, event.total)
                        );
                    },
                    compileScene: async (scene, camera, onProgress) => {
                        await this.m_renderer.compileAsync(scene, camera, null, event =>
                            onProgress(event.loaded, event.total)
                        );
                    }
                },
                onComplete: () => {
                    if (!this.disposed) {
                        this.update();
                    }
                }
            });
        }
        return this.m_prewarm;
    }

    /**
     * Incremental, non-blocking pipeline prewarm for content mounted after the
     * first frame (streamed GLB / tiles / Nanite pages). Runs through three's
     * budgeted compile scheduler and never gates the current frame; cached
     * pipelines are skipped by three's node-hash cache.
     */
    private scheduleIncrementalPrewarm(camera: THREE.Camera): void {
        if (this.m_incrementalPrewarmRunning) {
            this.m_incrementalPrewarmDirty = true;
            return;
        }
        this.m_incrementalPrewarmRunning = true;
        this.m_incrementalPrewarmDirty = false;
        const scene = this.m_scene;
        void (async () => {
            try {
                const nodes = this.m_naniteSystem?.collectComputeNodes() ?? [];
                if (nodes.length > 0) {
                    await this.m_renderer.compileComputeAsync([...nodes]);
                }
                await this.m_renderer.compileAsync(scene, camera, null);
            } catch (error) {
                logger.warn("incremental prewarm failed; falling back to lazy compilation", error);
            } finally {
                this.m_incrementalPrewarmRunning = false;
                if (this.disposed) {
                    // ignore
                } else if (this.m_incrementalPrewarmDirty) {
                    this.m_incrementalPrewarmDirty = false;
                    this.scheduleIncrementalPrewarm(camera);
                } else {
                    // frames were held while the renderer state was precompiling
                    this.update();
                }
            }
        })();
    }

    /**
     * Clear the tile cache.
     *
     * @remarks
     * Remove the {@link Tile} objects created by cacheable
     * {@link DataSource}s. If a {@link DataSource} name is
     * provided, this method restricts the eviction the {@link DataSource} with the given name.
     *
     * @param dataSourceName - The name of the {@link DataSource}.
     * @param filter Optional tile filter
     */
    clearTileCache(dataSourceName?: string, filter?: (tile: Tile) => boolean) {
        if (this.m_visibleTiles === undefined) {
            // This method is called in the shadowsEnabled function, which is initialized in the
            // setupRenderer function,
            return;
        }
        if (dataSourceName !== undefined) {
            const dataSource = this.getDataSourceByName(dataSourceName);
            if (dataSource) {
                this.m_visibleTiles.clearTileCache(dataSource, filter);
                dataSource.clearCache();
            }
        } else {
            this.m_visibleTiles.clearTileCache(undefined, filter);
            this.m_tileDataSources.forEach(dataSource => {
                dataSource.clearCache();
            });
        }

        if (this.m_elevationProvider !== undefined) {
            this.m_elevationProvider.clearCache();
        }
    }

    /**
     * Apply visitor to all visible tiles.
     *
     * @param fun - Visitor function
     */
    forEachVisibleTile(fun: (tile: Tile) => void) {
        this.m_visibleTiles.forEachVisibleTile(fun);
    }

    /**
     * Apply a visitor function to all tiles in the cache.
     *
     * @param visitor - Visitor function
     */
    forEachCachedTile(visitor: (tile: Tile) => void) {
        this.m_visibleTiles.forEachCachedTile(visitor);
    }

    /**
     * Visit each tile in visible, rendered, and cached sets.
     *
     * @remarks
     *  * Visible and temporarily rendered tiles will be marked for update and retained.
     *  * Cached but not rendered/visible will be evicted.
     *
     * @param dataSource - If passed, only the tiles from this {@link DataSource} instance
     * are processed. If `undefined`, tiles from all {@link DataSource}s are processed.
     * @param filter Optional tile filter
     */
    markTilesDirty(dataSource?: DataSource, filter?: (tile: Tile) => boolean) {
        this.m_visibleTiles.markTilesDirty(dataSource, filter);
        this.update();
    }

    /**
     * Sets the DataSource which contains the elevations, the elevation range source, and the
     * elevation provider.
     *
     * @remarks
     * Only a single elevation source is possible per {@link MapView}.
     * If the terrain-datasource is merged with this repository, we could internally construct
     * the {@link ElevationRangeSource} and the {@link ElevationProvider}
     * and access would be granted to
     * the application when it asks for it, to simplify the API.
     *
     * @param elevationSource - The datasource containing the terrain tiles.
     * @param elevationRangeSource - Allows access to the elevation min / max per tile.
     * @param elevationProvider - Allows access to the elevation at a given location or a ray
     *      from the camera.
     */
    async setElevationSource(
        elevationSource: TerrainDataSource,
        elevationRangeSource: ElevationRangeSource = elevationSource.getElevationRangeSource(),
        elevationProvider: ElevationProvider = elevationSource.getElevationProvider()
    ) {
        // Remove previous elevation source if present
        if (this.m_elevationSource && this.m_elevationSource !== elevationSource) {
            this.removeDataSource(this.m_elevationSource);
        }

        // Add as datasource if it was not added before
        const isPresent = this.m_tileDataSources.includes(elevationSource);
        if (!isPresent) {
            await this.addDataSource(elevationSource);
        }
        this.m_elevationSource = elevationSource;
        this.m_elevationRangeSource = elevationRangeSource;
        if (!this.m_elevationRangeSource.ready()) {
            await this.m_elevationRangeSource.connect();
        }
        this.m_elevationProvider = elevationProvider;
        this.dataSources.forEach(dataSource => {
            dataSource.setEnableElevationOverlay(true);
        });
        this.m_tileGeometryManager.setTileUpdateCallback((tile: Tile) => {
            overlayOnElevation(tile);
        });
        this.clearTileCache();
    }

    /**
     * Clears any elevation sources and provider previously set.
     * @param elevationSource - The datasource to be cleared.
     */
    clearElevationSource(elevationSource: DataSource) {
        this.removeDataSource(elevationSource);
        this.m_elevationSource = undefined;
        this.m_elevationRangeSource = undefined;
        this.m_elevationProvider = undefined;
        this.dataSources.forEach(dataSource => {
            dataSource.setEnableElevationOverlay(false);
        });
        this.m_tileGeometryManager.setTileUpdateCallback(undefined);
        this.clearTileCache();
    }

    get elevationSource(): TerrainDataSource | undefined {
        return this.m_elevationSource as TerrainDataSource | undefined;
    }

    /**
     * Public access to {@link MapViewFog} allowing to toggle it by setting its `enabled` property.
     */
    get fog(): MapViewFog {
        return this.m_sceneEnvironment.fog;
    }

    private setPostEffects() {
        // First clear all the effects, then enable them from what is specified.
        this.mapRenderingManager.bloom.enabled = false;
        this.mapRenderingManager.vignette.enabled = false;
        this.mapRenderingManager.sepia.enabled = false;
        this.mapRenderingManager.hueSaturation.enabled = false;
        this.mapRenderingManager.taaEnabled = false;
        this.mapRenderingManager.colorGradingLUT.enabled = false;
        this.mapRenderingManager.colorGradingLUT.url = "";
        this.mapRenderingManager.colorGradingLUT.opacity = 1;
        this.mapRenderingManager.fogLight.enabled = false;
        this.mapRenderingManager.fogLight.intensity = 1;
        this.mapRenderingManager.fogLight.density = 0.002;
        this.mapRenderingManager.decals.enabled = false;
        this.mapRenderingManager.ssr = {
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
        this.mapRenderingManager.ssao = {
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
        this.mapRenderingManager.sharpen = {
            enabled: false,
            amount: 0.3
        };
        this.mapRenderingManager.screenSpaceShadow = {
            enabled: false,
            length: 0.1,
            lengthInWorldSpace: false,
            castingIntensity: 1,
            debug: 0
        };
        this.mapRenderingManager.autoExposure = {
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
        this.mapRenderingManager.localExposure = {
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
        if (this.m_postEffects !== undefined) {
            if (this.m_postEffects.bloom !== undefined) {
                Object.assign(this.mapRenderingManager.bloom, this.m_postEffects.bloom);
            }
            if (this.m_postEffects.outline !== undefined) {
                this.mapRenderingManager.updateOutline(this.m_postEffects.outline);
            }
            if (this.m_postEffects.vignette !== undefined) {
                Object.assign(this.mapRenderingManager.vignette, this.m_postEffects.vignette);
            }
            if (this.m_postEffects.sepia !== undefined) {
                Object.assign(this.mapRenderingManager.sepia, this.m_postEffects.sepia);
            }
            if (this.m_postEffects.hueSaturation !== undefined) {
                Object.assign(
                    this.mapRenderingManager.hueSaturation,
                    this.m_postEffects.hueSaturation
                );
            }
            if (this.m_postEffects.brightnessContrast !== undefined) {
                Object.assign(
                    this.mapRenderingManager.brightnessContrast,
                    this.m_postEffects.brightnessContrast
                );
            }
            if (this.m_postEffects.colorGradingLUT !== undefined) {
                const lut = this.mapRenderingManager.colorGradingLUT;
                Object.assign(lut, this.m_postEffects.colorGradingLUT);
                // Relative LUT paths (e.g. "resources/lut/fuji-160c.png")
                // resolve through the same uriResolver chain as theme
                // resources; absolute http(s)/data/blob URLs pass through.
                if (lut.url !== "" && !/^(https?:|data:|blob:)/i.test(lut.url)) {
                    lut.url = this.m_uriResolver?.resolveUri(lut.url) ?? lut.url;
                }
            }
            if (this.m_postEffects.fogLight !== undefined) {
                // Lights are NOT part of the theme config — they register at
                // runtime via addFogLight/removeFogLight (bloom-object style).
                Object.assign(this.mapRenderingManager.fogLight, this.m_postEffects.fogLight);
            }
            if (this.m_postEffects.decals !== undefined) {
                // Decal instances are NOT part of the theme config — they
                // register at runtime via addDecal/removeDecal (fogLight
                // style); the theme switch only arms the composite pass.
                Object.assign(this.mapRenderingManager.decals, this.m_postEffects.decals);
            }
            if (this.m_postEffects.ssr !== undefined) {
                // Reflective surfaces register at runtime via
                // addReflectiveObject/removeReflectiveObject (bloom style).
                Object.assign(this.mapRenderingManager.ssr, this.m_postEffects.ssr);
            }
            if (this.m_postEffects.ssao !== undefined) {
                Object.assign(this.mapRenderingManager.ssao, this.m_postEffects.ssao);
            }
            if (this.m_postEffects.sharpen !== undefined) {
                Object.assign(this.mapRenderingManager.sharpen, this.m_postEffects.sharpen);
            }
            if (this.m_postEffects.screenSpaceShadow !== undefined) {
                Object.assign(
                    this.mapRenderingManager.screenSpaceShadow,
                    this.m_postEffects.screenSpaceShadow
                );
            }
            if (this.m_postEffects.autoExposure !== undefined) {
                Object.assign(
                    this.mapRenderingManager.autoExposure,
                    this.m_postEffects.autoExposure
                );
            }
            if (this.m_postEffects.localExposure !== undefined) {
                Object.assign(
                    this.mapRenderingManager.localExposure,
                    this.m_postEffects.localExposure
                );
            }
            if (this.m_postEffects.fsr !== undefined) {
                // The heuristic's settings are one nested object: assign it
                // whole so a theme that sets any of its fields replaces the
                // rest of them too, rather than leaving a half-old set.
                const { dynamicResolution, ...fsr } = this.m_postEffects.fsr;
                Object.assign(this.mapRenderingManager.fsr, fsr);
                if (dynamicResolution !== undefined) {
                    this.mapRenderingManager.fsr.dynamicResolution = {
                        ...this.mapRenderingManager.fsr.dynamicResolution,
                        ...dynamicResolution
                    };
                }
            }
            if (this.m_postEffects.antialiasing !== undefined) {
                this.mapRenderingManager.antialiasing = this.m_postEffects.antialiasing;
                // Keep the deprecated boolean in sync for legacy consumers.
                this.mapRenderingManager.taaEnabled = this.m_postEffects.antialiasing === "taa";
            } else if (this.m_postEffects.taa !== undefined) {
                // Deprecated: `taa: true` → `antialiasing: "taa"`.
                this.mapRenderingManager.taaEnabled = this.m_postEffects.taa;
                this.mapRenderingManager.antialiasing = this.m_postEffects.taa ? "taa" : "none";
            }
        }

        this.mapRenderingManager.syncPostEffectsToVRM();
    }

    /**
     * Returns the elevation provider.
     */
    get elevationProvider(): ElevationProvider | undefined {
        return this.m_elevationProvider;
    }

    /**
     * @beta
     */
    get throttlingEnabled(): boolean {
        return this.m_taskScheduler.throttlingEnabled === true;
    }

    /**
     * @beta
     */
    set throttlingEnabled(enabled: boolean) {
        this.m_taskScheduler.throttlingEnabled = enabled;
    }

    get shadowsEnabled(): boolean {
        return this.m_options.enableShadows === true;
    }

    /**
     * Constructor-time sun-shadow cascade count (see {@link MapViewOptions.shadowCascades}).
     * @internal
     */
    get shadowCascades(): number {
        return this.m_options.shadowCascades ?? 4;
    }

    /**
     * Constructor-time sun-shadow map size (see {@link MapViewOptions.shadowMapSize}).
     * @internal
     */
    get shadowMapSize(): number {
        return this.m_options.shadowMapSize ?? 2048;
    }

    /**
     * Sun-shadow filter (see {@link MapViewOptions.shadowFilter}).
     * @internal
     */
    get shadowFilter(): "pcf" | "pcf-soft" {
        return this.m_options.shadowFilter ?? "pcf-soft";
    }

    /**
     * Sun-shadow maximum distance in metres; `undefined`/`0` means automatic.
     * @internal
     */
    get shadowMaxDistance(): number | undefined {
        const value = this.m_options.shadowMaxDistance;
        return value !== undefined && value > 0 ? value : undefined;
    }

    set shadowsEnabled(enabled: boolean) {
        // shadowMap is undefined if we are testing (three.js always set it to be defined).
        if (
            this.m_renderer.shadowMap === undefined ||
            enabled === this.m_renderer.shadowMap.enabled
        ) {
            return;
        }
        this.m_options.enableShadows = enabled;
        // There is a bug in three.js where this doesn't currently work once enabled.
        this.m_renderer.shadowMap.enabled = enabled;
        // Do NOT reset shadowMap.type here: the default is applied in setupRenderer
        // and the theme can override it (atmosphere.sunShadowFilter). Re-applying
        // PCFSoft on every toggle silently discarded that configuration.
        this.clearTileCache();
    }

    private extractAttitude() {
        const camera = this.m_camera;
        const projection = this.projection;

        const cameraPos = cache.vector3[1];
        const transform = cache.transform[0];
        const tangentSpaceMatrix = cache.matrix4[1];
        // 1. Build the matrix of the tangent space of the camera.
        cameraPos.setFromMatrixPosition(camera.matrixWorld); // Ensure using world position.
        projection.localTangentSpace(this.m_targetGeoPos, transform);
        tangentSpaceMatrix.makeBasis(transform.xAxis, transform.yAxis, transform.zAxis);

        // 2. Change the basis of matrixWorld to the tangent space to get the new base axes.
        cache.matrix4[0].copy(tangentSpaceMatrix).invert().multiply(camera.matrixWorld);
        transform.xAxis.setFromMatrixColumn(cache.matrix4[0], 0);
        transform.yAxis.setFromMatrixColumn(cache.matrix4[0], 1);
        transform.zAxis.setFromMatrixColumn(cache.matrix4[0], 2);

        // 3. Deduce orientation from the base axes.
        let yaw = 0;
        let pitch = 0;
        let roll = 0;

        // Decompose rotation matrix into Z0 X Z1 Euler angles.
        const epsilon = 1e-10;
        const d = transform.zAxis.dot(cameraPos.set(0, 0, 1));
        if (d < 1.0 - epsilon) {
            if (d > -1.0 + epsilon) {
                yaw = Math.atan2(transform.zAxis.x, -transform.zAxis.y);
                pitch = Math.acos(transform.zAxis.z);
                roll = Math.atan2(transform.xAxis.x, transform.yAxis.z);
            } else {
                // Looking bottom-up with space.z.z == -1.0
                yaw = -Math.atan2(-transform.yAxis.x, transform.xAxis.x);
                pitch = 180;
                roll = 0;
            }
        } else {
            // Looking top-down with space.z.z == 1.0
            yaw = Math.atan2(-transform.yAxis.x, transform.xAxis.x);
            pitch = 0.0;
            roll = 0.0;
        }

        return {
            yaw,
            pitch,
            roll
        };
    }

    private lookAtImpl(params: Partial<LookAtParams>): void {
        const tilt = Math.min(getOptionValue(params.tilt, this.tilt), MapViewUtils.MAX_TILT_DEG);
        const heading = getOptionValue(params.heading, this.heading);
        const distance =
            params.zoomLevel !== undefined
                ? MapViewUtils.calculateDistanceFromZoomLevel(
                      this,
                      THREE.MathUtils.clamp(
                          params.zoomLevel,
                          this.m_minZoomLevel,
                          this.m_maxZoomLevel
                      )
                  )
                : params.distance !== undefined
                ? params.distance
                : this.m_targetDistance;

        let target: GeoCoordinates | undefined;
        if (params.bounds !== undefined) {
            let geoPoints: GeoCoordLike[];

            if (params.bounds instanceof GeoBox) {
                target = params.target
                    ? GeoCoordinates.fromObject(params.target)
                    : params.bounds.center;
                geoPoints = MapViewUtils.geoBoxToGeoPoints(params.bounds);
            } else if (params.bounds instanceof GeoPolygon) {
                target = params.bounds.getCentroid();
                geoPoints = params.bounds.coordinates;
            } else if (isGeoBoxExtentLike(params.bounds)) {
                target = params.target ? GeoCoordinates.fromObject(params.target) : this.target;
                const box = GeoBox.fromCenterAndExtents(target, params.bounds);
                geoPoints = MapViewUtils.geoBoxToGeoPoints(box);
            } else if (Array.isArray(params.bounds)) {
                geoPoints = params.bounds;
                if (params.target !== undefined) {
                    target = GeoCoordinates.fromObject(params.target);
                }
            } else {
                throw Error("#lookAt: Invalid 'bounds' value");
            }
            if (
                // if the points are created from the corners of the geoBox don't cluster them
                !(params.bounds instanceof GeoBox || params.bounds instanceof GeoPolygon) &&
                this.m_tileWrappingEnabled &&
                this.projection.type === ProjectionType.Planar
            ) {
                // In flat projection, with wrap around enabled, we should detect clusters of
                // points around  anti-meridian and possible move some points to sibling worlds.
                //
                // Here, we fit points into minimal geo box taking world wrapping into account.
                geoPoints = MapViewUtils.wrapGeoPointsToScreen(geoPoints, target!);
            }
            const worldPoints = geoPoints.map(point =>
                this.projection.projectPoint(GeoCoordinates.fromObject(point), new THREE.Vector3())
            );
            const worldTarget = new THREE.Vector3();
            if (target! === undefined) {
                const box = new THREE.Box3().setFromPoints(worldPoints);
                box.getCenter(worldTarget);
                this.projection.scalePointToSurface(worldTarget);
                target = this.projection.unprojectPoint(worldTarget);
            } else {
                this.projection.projectPoint(target, worldTarget);
            }

            if (params.zoomLevel !== undefined || params.distance !== undefined) {
                this.lookAtImpl({
                    tilt,
                    heading,
                    distance,
                    target
                });
                return;
            }

            this.lookAtImpl(
                MapViewUtils.getFitBoundsLookAtParams(target, worldTarget, worldPoints, {
                    tilt,
                    heading,
                    minDistance: MapViewUtils.calculateDistanceFromZoomLevel(
                        this,
                        this.maxZoomLevel
                    ),
                    projection: this.projection,
                    camera: this.camera
                })
            );
            return;
        }
        target =
            params.target !== undefined ? GeoCoordinates.fromObject(params.target) : this.target;

        // MapViewUtils#setRotation uses pitch, not tilt, which is different in sphere projection.
        // But in sphere, in the tangent space of the target of the camera, pitch = tilt. So, put
        // the camera on the target, so the tilt can be passed to getRotation as a pitch.
        MapViewUtils.getCameraRotationAtTarget(
            this.projection,
            target,
            -heading,
            tilt,
            this.camera.quaternion
        );

        MapViewUtils.getCameraPositionFromTargetCoordinates(
            target,
            distance,
            -heading,
            tilt,
            this.projection,
            this.camera.position
        );
        this.camera.updateMatrixWorld(true);

        // Make sure to update all properties that are accessible via API (e.g. zoomlevel) b/c
        // otherwise they would be updated as recently as in the next animation frame.
        this.updateLookAtSettings();
        this.update();
    }

    /**
     * Plug-in PolarTileDataSource for spherical projection and plug-out otherwise
     */
    private updatePolarDataSource() {
        const dataSource = this.m_polarDataSource;
        if (this.m_enablePolarDataSource === true && dataSource !== undefined) {
            const twinDataSource = this.getDataSourceByName(dataSource.name);

            if (this.projection.type === ProjectionType.Spherical) {
                if (twinDataSource === undefined) {
                    this.addDataSource(dataSource);
                }
            } else {
                if (twinDataSource !== undefined) {
                    this.removeDataSource(dataSource);
                }
            }
        }
    }

    /**
     * Updates the camera and the projections and resets the screen collisions,
     * note, setupCamera must be called before this is called.
     *
     * @remarks
     * @param viewRanges - optional parameter that supplies new view ranges, most importantly
     * near/far clipping planes distance. If parameter is not provided view ranges will be
     * calculated from [[ClipPlaneEvaluator]] used in {@link VisibleTileSet}.
     */
    private updateCameras(viewRanges?: ViewRanges) {
        // Update look at settings first, so that other components (e.g. ClipPlanesEvaluator) get
        // the up to date tilt, targetDistance, ...
        this.m_camera.updateMatrixWorld(false);
        this.updateLookAtSettings();

        const { width, height } = this.m_renderer.getSize(cache.vector2[0]);
        // A collapsed viewport (window/panel resized to zero, hidden canvas) has no
        // meaningful aspect or projection: width / height would be Infinity and the
        // FOV assertion (focal length > 0) would throw. Keep the previous camera
        // parameters until the canvas gets a real size again.
        if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
            this.m_camera.aspect =
                this.m_forceCameraAspect !== undefined ? this.m_forceCameraAspect : width / height;
            this.setFovOnCamera(this.m_options.fovCalculation!, height);
        }

        // When calculating clip planes account for the highest building on the earth,
        // multiplying its height by projection scaling factor. This approach assumes
        // constantHeight property of extruded polygon technique is set as default false,
        // otherwise the near plane margins will be bigger then required, but still correct.
        const projectionScale = this.projection.getScaleFactor(this.camera.position);
        const maxGeometryHeightScaled = Math.max(
            this.m_maxGeometryHeight,
            projectionScale *
                this.m_tileDataSources.reduce((r, ds) => Math.max(r, ds.maxGeometryHeight), 0)
        );

        const minGeometryHeightScaled = Math.min(
            this.m_minGeometryHeight,
            projectionScale *
                this.m_tileDataSources.reduce((r, ds) => Math.min(r, ds.minGeometryHeight), 0)
        );

        // Copy all properties from new view ranges to our readonly object.
        // This allows to keep all view ranges references valid and keeps up-to-date
        // information within them. Works the same as copping all properties one-by-one.
        const previousNear = this.m_camera.near;
        const previousFar = this.m_camera.far;
        Object.assign(
            this.m_viewRanges,
            viewRanges === undefined
                ? this.m_visibleTiles.updateClipPlanes(
                      maxGeometryHeightScaled,
                      minGeometryHeightScaled
                  )
                : viewRanges
        );

        // A non-finite clip plane (NaN elevation range, NaN data-source
        // geometry height, degenerate camera pose) must never reach the
        // projection matrix: `near = NaN` makes `elements[9]` NaN, and the
        // next FOV recompute then trips the focal-length assertion, which
        // kills the render loop. Keep the last finite range instead.
        const { near, far } = this.m_viewRanges;
        if (
            !Number.isFinite(near) ||
            near <= 0 ||
            !Number.isFinite(far) ||
            far <= near ||
            !Number.isFinite(this.m_viewRanges.minimum) ||
            !Number.isFinite(this.m_viewRanges.maximum)
        ) {
            const fallbackNear =
                Number.isFinite(previousNear) && previousNear > 0
                    ? previousNear
                    : DEFAULT_CAM_NEAR_PLANE;
            const fallbackFar =
                Number.isFinite(previousFar) && previousFar > fallbackNear
                    ? previousFar
                    : fallbackNear * 1000;
            if (!this.m_viewRangeWarningLogged) {
                this.m_viewRangeWarningLogged = true;
                logger.warn("Rejected non-finite camera clip planes and kept the previous range", {
                    rejected: { ...this.m_viewRanges },
                    fallbackNear,
                    fallbackFar
                });
            }
            this.m_viewRanges.near = fallbackNear;
            this.m_viewRanges.far = fallbackFar;
            this.m_viewRanges.minimum = fallbackNear;
            this.m_viewRanges.maximum = fallbackFar;
        }
        this.m_camera.near = this.m_viewRanges.near;
        this.m_camera.far = this.m_viewRanges.far;

        this.m_camera.updateProjectionMatrix();

        // Update the "relative to eye" camera. Copy the public camera parameters
        // and place the "relative to eye" at the world's origin.
        this.m_rteCamera.copy(this.m_camera);
        this.m_rteCamera.position.setScalar(0);
        this.m_rteCamera.updateMatrixWorld(true);
        // Rebuild the projection natively instead of copying m_camera's. The
        // scene pass never renders with the geo camera, so nothing here gives
        // it the backend's reversed-depth flag; when it carries the flag at
        // runtime that is only a side effect of other passes rendering with it
        // (e.g. the atmosphere's stars). Copying a NON-reversed matrix makes
        // every fragment fail the depth test against the reversed depth
        // buffer, and the frame renders black (WebGL backend). The RTE camera
        // is rendered with, so its own updateProjectionMatrix produces the
        // correct reversed matrix on both backends.
        this.m_rteCamera.updateProjectionMatrix();

        this.m_textElementsRenderer?.updateCamera();

        this.m_screenProjector.update(this.camera, width, height);

        this.m_pixelToWorld = undefined;
        this.m_sceneEnvironment.update();
    }

    public getRteCamera(): THREE.PerspectiveCamera {
        return this.m_rteCamera;
    }

    /**
     * Per-frame surface capture (depth + surface type) for ground-draped
     * rendering. Created on first access; the pass renders itself during the
     * `WillRender` phase and costs nothing while no meshes are tagged.
     */
    public get surfaceCapture(): SurfaceCapturePass {
        if (this.m_surfaceCapturePass === undefined) {
            this.m_surfaceCapturePass = new SurfaceCapturePass(this);
        }
        return this.m_surfaceCapturePass;
    }

    /**
     * Keeps the camera eye inside {@link MapView.geoMaxBounds} as a full 3D wall. The constrain
     * of the view center (target) walls in what the camera looks at, but a tilted camera's eye
     * can sit outside the bounds while looking back into them — clamping the eye's
     * longitude/latitude keeps the whole camera within the bounds horizontally. When the bounds
     * declare a vertical extent (`minAltitude`/`maxAltitude`), the eye's altitude is clamped in
     * as well, which also bounds the zoom-out distance (the eye cannot leave the bounds column,
     * so the eye-to-target distance stays finite). Each component is clamped independently and
     * the position is re-projected in place — the correction only removes the overshoot, it
     * never teleports the camera. Runs per frame inside the camera pipeline
     * ({@link updateLookAtSettings}), so the clamped pose is what gets rendered.
     */
    private constrainCameraPositionToBounds(): void {
        const bounds = this.m_geoMaxBounds;
        if (bounds === undefined) {
            return;
        }
        const cameraPos = this.camera.position;
        const geoCoords = this.projection.unprojectPoint(cameraPos);
        const minLng = bounds.southWest.longitude;
        const maxLng = bounds.northEast.longitude;
        const minLat = bounds.southWest.latitude;
        const maxLat = bounds.northEast.latitude;
        // A zero-span axis is a wall without an inside: clamping a tilted eye
        // into it pins the camera to that single longitude/latitude, and since
        // the clamp runs every frame no gesture can ever move the view away
        // (a single-point data set yields exactly such bounds). Leave the axis
        // unconstrained instead of trapping the camera on the point.
        const lngSpan = maxLng - minLng;
        const latSpan = maxLat - minLat;
        // Sub-noise overshoot must NOT be corrected: the geo round-trip is not idempotent,
        // so a camera resting exactly on a wall reads back a few ulps past it every frame.
        // Rewriting the pose each frame for that would (a) never converge and (b) look like
        // a foreign camera write to MapControls, which would keep zeroing its smooth-zoom
        // damping — the wheel would stop working entirely while resting on a wall.
        const clampedLng =
            lngSpan <= 0 ||
            Math.abs(geoCoords.longitude - minLng) < CAM_WALL_EPS ||
            Math.abs(geoCoords.longitude - maxLng) < CAM_WALL_EPS
                ? geoCoords.longitude
                : Math.min(Math.max(geoCoords.longitude, minLng), maxLng);
        const clampedLat =
            latSpan <= 0 ||
            Math.abs(geoCoords.latitude - minLat) < CAM_WALL_EPS ||
            Math.abs(geoCoords.latitude - maxLat) < CAM_WALL_EPS
                ? geoCoords.latitude
                : Math.min(Math.max(geoCoords.latitude, minLat), maxLat);
        let clampedAlt = geoCoords.altitude;
        const minAltitude = bounds.minAltitude;
        if (minAltitude !== undefined && clampedAlt < minAltitude - CAM_WALL_ALT_EPS) {
            clampedAlt = minAltitude;
        }
        const maxAltitude = bounds.maxAltitude;
        if (maxAltitude !== undefined && clampedAlt > maxAltitude + CAM_WALL_ALT_EPS) {
            clampedAlt = maxAltitude;
        }
        if (
            clampedLng === geoCoords.longitude &&
            clampedLat === geoCoords.latitude &&
            clampedAlt === geoCoords.altitude
        ) {
            return;
        }
        geoCoords.longitude = clampedLng;
        geoCoords.latitude = clampedLat;
        geoCoords.altitude = clampedAlt;
        this.projection.projectPoint(geoCoords, cameraPos);
        this.camera.updateMatrixWorld(true);
    }

    /**
     * Camera altitude constraints, evaluated per frame inside the camera pipeline:
     * - floor (`minCameraHeightFloor` enabled): the camera altitude never drops below
     *   `minCameraHeight` above the ground elevation (above the reference surface when the
     *   elevation is unknown) — the camera can never clip below the ground plane;
     * - recovery (default): only a genuinely buried camera (clearance below zero) is lifted
     *   back to `minCameraHeight` above the ground, so legitimate low-altitude views never
     *   jump upwards;
     * - ceiling (`maxCameraHeight` set): the camera is pushed back down when its altitude
     *   exceeds the ceiling.
     *
     * @param groundElevation - Ground elevation at the camera position in meters, when known
     * (undefined leaves the recovery branch inert and floors against the reference surface).
     */
    private applyCameraAltitudeConstraints(groundElevation?: number): void {
        const cameraPos = this.camera.position;
        const geoCoords = this.projection.unprojectPoint(cameraPos);
        const altitude = geoCoords.altitude;
        if (altitude === undefined || !Number.isFinite(altitude)) {
            return;
        }

        const floorEnforced = this.m_options.minCameraHeightFloor === true;
        let constrainedAltitude = altitude;
        // The altitude the floor/recovery just enforced (if any). A ceiling
        // below it is unsatisfiable: applying it would undo the floor and pin
        // the camera at ground level, where the controls cannot pick a ground
        // point anymore and the view can never be lifted again.
        let safetyFloor: number | undefined;
        if (floorEnforced) {
            safetyFloor = (groundElevation ?? 0) + this.minCameraHeight;
            if (constrainedAltitude < safetyFloor - CAM_WALL_ALT_EPS) {
                constrainedAltitude = safetyFloor;
            }
        } else if (groundElevation !== undefined) {
            const clearance = altitude - groundElevation;
            if (clearance < 0) {
                safetyFloor = groundElevation + this.minCameraHeight;
                constrainedAltitude = safetyFloor;
            }
        }
        const ceiling = this.m_options.maxCameraHeight;
        // A non-positive ceiling cannot host a perspective view (the eye must
        // stay above the surface), and a ceiling below the enforced floor is
        // contradictory. Such a ceiling is ignored instead of pushing the
        // camera down to/under the ground.
        const usableCeiling =
            ceiling !== undefined &&
            ceiling > 0 &&
            (safetyFloor === undefined || ceiling >= safetyFloor)
                ? ceiling
                : undefined;
        if (usableCeiling !== undefined && constrainedAltitude > usableCeiling + CAM_WALL_ALT_EPS) {
            constrainedAltitude = usableCeiling;
        }
        if (constrainedAltitude === altitude) {
            return;
        }

        geoCoords.altitude = constrainedAltitude;
        this.projection.projectPoint(geoCoords, cameraPos);
        this.camera.updateMatrixWorld(true);
    }

    /**
     * Derive the look at settings (i.e. target, zoom, ...) from the current camera.
     */
    protected updateLookAtSettings() {
        // Center-locked zero-CPU collision: GPU center depth hit → use the GPU value;
        // miss (cold slot / sky / degenerate) → take getTargetAndDistance's pure math
        // branch (analytic ground/sphere intersection + elevation), no collidables
        // passed, no raycast run against any enableCameraCollision data source.
        const viewRenderManager = this.mapRenderingManager?.viewRenderManager;
        const gpuDepth = viewRenderManager?.readDepth(new THREE.Vector2(0, 0)) ?? null;
        let target: THREE.Vector3;
        let distance: number;
        let final: boolean;
        let altitude: number | undefined;

        const renderCam = viewRenderManager?.renderCamera;
        // The GPU depth slot does not distinguish the sky/background sphere
        // from real geometry, so an above-horizon view can report a bogus
        // "hit" kilometers away (and drag the rotation pivot with it).
        // Above the horizon there is no ground at the screen center by
        // construction, so skip the depth path entirely.
        const lookingAtSky = this.extractAttitude().pitch > MapViewUtils.MAX_TILT_RAD;
        let gpuTargetUsed = false;
        if (
            !lookingAtSky &&
            gpuDepth !== null &&
            gpuDepth > 0 &&
            gpuDepth < 1 &&
            this.camera instanceof THREE.PerspectiveCamera &&
            renderCam
        ) {
            const ndcZ = gpuDepth * 2.0 - 1.0;
            target = new THREE.Vector3(0, 0, ndcZ)
                .unproject(renderCam)
                .add(this.camera.position.clone().sub(renderCam.position));
            distance = this.camera.position.distanceTo(target);
            // Degenerate hit — the camera has reached (or is inside) the
            // surface at the screen center. Fall back to the CPU path, it
            // also restores the min-height constraint (altitude) that the
            // GPU fast-path skips.
            gpuTargetUsed = distance >= this.camera.near;
            // The depth slot also cannot tell a plausible ground hit from a
            // depth-edge artifact (background sphere rim, cloud/card edge,
            // tile seam): in views pinned against the bounds ceiling those
            // alternate frame by frame, and the flapping target feeds both
            // the bounds-constrain pan and the controls' balance pass, which
            // then swing the camera wall-to-wall. When the GPU target
            // disagrees with the analytic ground intersection by half the
            // claimed distance, treat the slot as unreliable for this frame
            // and take the analytic value instead. Genuine near-ground hits
            // (rooftops etc.) deviate by far less and keep the fast path.
            if (gpuTargetUsed) {
                const analytic = MapViewUtils.getTargetAndDistance(
                    this.projection,
                    this.camera,
                    this.elevationProvider
                );
                if (analytic.hitGround && analytic.target.distanceTo(target) > 0.5 * distance) {
                    gpuTargetUsed = false;
                }
            }
        }
        if (gpuTargetUsed) {
            final = true;
        } else {
            // GPU miss (cold slot / sky / on-surface degeneracy — at global zoom the
            // center often faces the sky or the background sphere; pickId=0 clears the
            // depth slot, so we land here every frame): pure math ground/sphere
            // intersection with no collidables (zero data-source collision). Computed
            // fresh every frame, never reusing a stale value — a frozen center target
            // and the camera being dragged would tug against each other and oscillate.
            const result = MapViewUtils.getTargetAndDistance(
                this.projection,
                this.camera,
                this.elevationProvider
            );
            target = result.target;
            distance = result.distance;
            final = result.final;
            altitude = result.altitude;

            // The ray missed the ground (looking at the sky). Anchor the center
            // at the ground point directly below the camera instead of the
            // along-view fallback, whose distance is ~1/cos(89°) × clearance
            // (kilometres at low altitude). The far fallback used to drag the
            // MapControls rotation pivot, zoom level and LOD with it.
            if (!result.hitGround) {
                const nadirGeo = this.projection.unprojectPoint(this.camera.position);
                nadirGeo.altitude = altitude ?? 0;
                const nadir = this.projection.projectPoint(nadirGeo, new THREE.Vector3());
                const nadirDistance = this.camera.position.distanceTo(nadir);
                if (Number.isFinite(nadirDistance)) {
                    target = nadir;
                    distance = Math.max(nadirDistance, 1);
                }
            }
        }

        // Temporal coherence guard on the derived center distance. The two
        // sources above disagree systematically (the analytic fallback
        // intersects the equatorial sphere, which sits kilometers away from
        // the rendered ellipsoid surface at mid/high latitudes), and the GPU
        // center pixel itself flips between surfaces when it sits on a depth
        // edge (building silhouette / line ribbon / text quad). The
        // alternation flipped $pixelToMeters every other frame, making every
        // pixel-sized style (solid-line widths, text sizes) pulse between two
        // sizes. A real camera distance never doubles within one damped
        // frame, so keep the previous accepted state on implausible jumps —
        // but ONLY while the camera itself has not moved: after a lookAt /
        // drag the new distance is legitimate and rejecting it would lock
        // the book (and with it zoom, styles, loaded tiles) at the old view.
        const cameraMoved =
            !this.m_lastCamMatrixValid || !this.camera.matrixWorld.equals(this.m_lastCamMatrix);
        if (this.m_targetDistance > 0 && !cameraMoved) {
            const jump = Math.abs(distance - this.m_targetDistance) / this.m_targetDistance;
            if (jump > 0.3 && this.m_centerOutlierFrames < 3) {
                this.m_centerOutlierFrames++;
                const { yaw, pitch, roll } = this.extractAttitude();
                this.m_yaw = yaw;
                this.m_pitch = pitch;
                this.m_roll = roll;
                return;
            }
        }
        this.m_centerOutlierFrames = 0;

        if (!final) {
            this.update();
        }
        if (this.geoMaxBounds) {
            // A zero-area box has no interior to pan inside: clamping the view center
            // into it pins the target to the single point and every pan gesture is
            // undone on the next frame. Single-point data sets produce exactly such
            // bounds, so the target wall is only enforced when the box has at least one
            // real axis (a line-like box still clamps meaningfully in one direction).
            const bounds = this.geoMaxBounds;
            const hasPanAxis =
                bounds.northEast.longitude - bounds.southWest.longitude > 0 ||
                bounds.northEast.latitude - bounds.southWest.latitude > 0;
            if (hasPanAxis) {
                ({ target, distance } = MapViewUtils.constrainTargetAndDistanceToViewBounds(
                    target,
                    distance,
                    this
                ));
            }
            // Wall the camera eye in as well: the constrain above clamps the view center
            // (target), but a tilted camera's eye can sit outside the bounds while looking
            // back into them. Runs inside the camera pipeline, so the clamped pose is what
            // gets rendered this frame.
            this.constrainCameraPositionToBounds();
        }
        // Apply camera altitude constraints (floor / burial recovery / ceiling).
        // Use ground elevation sampled at the terrain source's maximum detail:
        // `altitude` above is a coarse terrain sample for ray-ground intersection,
        // and coarse progressive-loading fallback tiles can sit well above a
        // legitimate low-altitude camera (mistaken for "buried" and lifted up).
        this.applyCameraAltitudeConstraints(MapViewUtils.getCameraGroundElevation(this));

        this.m_targetWorldPos.copy(target);
        this.m_targetGeoPos = this.projection.unprojectPoint(this.m_targetWorldPos);
        this.m_targetDistance = distance;
        this.m_zoomLevel = MapViewUtils.calculateZoomLevelFromDistance(this, this.m_targetDistance);
        this.m_lastCamMatrix.copy(this.camera.matrixWorld);
        this.m_lastCamMatrixValid = true;

        const { yaw, pitch, roll } = this.extractAttitude();
        this.m_yaw = yaw;
        this.m_pitch = pitch;
        this.m_roll = roll;
    }

    /**
     * Update `Env` instance used for style `Expr` evaluations.
     */
    private updateEnv() {
        this.m_env.entries.$zoom = this.m_zoomLevel;

        // This one introduces unnecessary calculation of pixelToWorld, even if it's barely
        // used in our styles.
        this.m_env.entries.$pixelToMeters = this.pixelToWorld;

        this.m_env.entries.$frameNumber = this.m_frameNumber;
    }

    /**
     * Transfer the NDC point to view space.
     * @param vector - Vector to transform.
     * @param result - Result to place calculation.
     */
    public ndcToView(vector: Vector3Like, result: THREE.Vector3): THREE.Vector3 {
        result
            .set(vector.x, vector.y, vector.z)
            .applyMatrix4(this.camera.projectionMatrixInverse)
            // Make sure to apply rotation, hence use the rte camera
            .applyMatrix4(this.m_rteCamera.matrixWorld);
        return result;
    }

    /**
     * Render loop callback that should only be called by [[requestAnimationFrame]].
     * Will trigger [[requestAnimationFrame]] again if updates are pending or  animation is running.
     * @param frameStartTime - The start time of the current frame
     */
    private renderLoop(frameStartTime: number) {
        // Render loop shouldn't run when synchronous rendering is enabled or if `MapView` has been
        // disposed of.
        if (this.m_options.synchronousRendering === true || this.disposed) {
            return;
        }

        // Defer rendering until the renderer backend has finished initializing.
        if (!this.m_rendererInitialized) {
            this.m_animationFrameHandle = requestAnimationFrame(this.handleRequestAnimationFrame);
            return;
        }

        if (this.maxFps === 0) {
            // Render with max fps
            this.renderGuarded(frameStartTime);
        } else {
            // Limit fps by skipping frames

            // Magic ingredient to compensate time flux.
            const fudgeTimeInMs = 3;
            const frameInterval = 1000 / this.maxFps;
            const previousFrameTime =
                this.m_previousFrameTimeStamp === undefined ? 0 : this.m_previousFrameTimeStamp;
            const targetTime = previousFrameTime + frameInterval - fudgeTimeInMs;

            if (frameStartTime >= targetTime) {
                this.renderGuarded(frameStartTime);
            }
        }

        // Continue rendering if update is pending or animation is running
        if (this.isDynamicFrame) {
            this.m_animationFrameHandle = requestAnimationFrame(this.handleRequestAnimationFrame);
        } else {
            // Stop rendering if no update is pending
            this.m_animationFrameHandle = undefined;
        }
    }

    /**
     * Start render loop if not already running.
     */
    private startRenderLoop() {
        if (this.m_animationFrameHandle !== undefined || this.m_options.synchronousRendering) {
            return;
        }

        this.m_animationFrameHandle = requestAnimationFrame(this.handleRequestAnimationFrame);
    }

    /**
     * Returns the list of the enabled data sources.
     */
    private getEnabledTileDataSources(): DataSource[] {
        // ### build this list once decoders && datasources are ready

        const enabledDataSources: DataSource[] = [];

        for (const dataSource of this.m_tileDataSources) {
            if (this.isDataSourceEnabled(dataSource)) {
                enabledDataSources.push(dataSource);
            }
        }

        return enabledDataSources;
    }

    /**
     * Runs a frame and guarantees the re-entrancy flag is released.
     *
     * `render()` clears `m_drawing` only on its normal exit path; a thrown
     * assertion (e.g. a NaN downstream state) left the flag set forever and
     * every later frame returned early — the map appeared frozen even though
     * the loop kept scheduling frames.
     */
    private renderGuarded(frameStartTime: number, synchronous = false): void {
        // Nested call (e.g. from an event dispatched inside a running frame):
        // render() will bail out on its own; do not touch the in-progress
        // frame's flag.
        if (this.m_drawing) {
            this.render(frameStartTime, synchronous);
            return;
        }
        try {
            this.render(frameStartTime, synchronous);
        } finally {
            this.m_drawing = false;
        }
    }

    /**
     * Renders the current frame.
     */
    /**
     * Applies `theme.nanite`（{@link NaniteThemeConfig}）到 Nanite 运行时：省略的字段保持
     * 当前值，整段缺省（undefined）不触碰。主题在渲染器就绪前加载，所以配置先存下来，
     * 系统惰性创建后立即应用（{@link updateNaniteInstances}）；之后每次主题补丁实时应用。
     */
    applyNaniteTheme(config?: NaniteThemeConfig | null): void {
        this.m_naniteThemeConfig = config ?? undefined;
        // 遮挡开关独立于其余字段：每帧的 setOcclusionSource 都要吃到
        this.m_naniteOcclusionEnabled = config?.occlusion !== false;
        this.applyNaniteConfigToSystem();
    }

    private applyNaniteConfigToSystem(): void {
        const config = this.m_naniteThemeConfig;
        const system = this.m_naniteSystem;
        if (!system || !config) {
            return;
        }
        if (config.errorTargetPx !== undefined) {
            system.errorTargetPx = config.errorTargetPx;
        }
        if (config.rasterizer !== undefined) {
            system.rasterizer = config.rasterizer;
        }
        if (config.hardwareRasterEdgePx !== undefined) {
            system.hardwareRasterEdgePx = config.hardwareRasterEdgePx;
        }
        if (config.shadowLodBias !== undefined) {
            system.shadowLodBias = config.shadowLodBias;
        }
        if (config.viewMeshLodBias !== undefined) {
            // 嵌套 partial：在当前值上逐字段合并（省略字段保持引擎/既有值）
            system.viewMeshLodBias = { ...system.viewMeshLodBias, ...config.viewMeshLodBias };
        }
        if (config.pageByteBudget !== undefined) {
            system.pageByteBudget = config.pageByteBudget;
        }
        if (config.pageBudgetPerFrame !== undefined) {
            system.pageBudgetPerFrame = config.pageBudgetPerFrame;
        }
    }

    /**
     * Runs the Nanite cut/streaming pass for this frame. Instances are collected
     * from the scene graph (`isNaniteMesh`); the system/renderer pair is created
     * lazily once the WebGPU renderer exists.
     */
    private updateNaniteInstances(): void {
        if (!this.m_renderer) {
            return;
        }
        if (!this.m_naniteSystem) {
            this.m_naniteSystem = new NaniteSystem(this.m_renderer as WebGPURenderer);
            this.m_naniteSystem.attachBackend(new NaniteRenderer());
            // 主题（theme.nanite）可能在系统创建前就已加载：创建后立即落盘
            this.applyNaniteConfigToSystem();
            // 阴影视图提供者自动接线（原先只有 nanite-test 台架有）：CSM 级联灯 → 合并
            // 阴影视图剔除（UE 帧首一次建全部 FPackedView 的等价物）+ 静态帧跳过。
            // 灯源从 AtmosphereSystem 现读：CSM 重建自动反映；shadowNode 非 CSM（如 VSM）
            // 时为空 = 旧逐视图路径。
            this.m_naniteSystem.setShadowViewsProvider(() =>
                this.m_sceneEnvironment.atmosphere.csmShadowLights
            );
        }
        // 隐藏的 Nanite 实例不参与渲染（three/UE `bVisible` 语义：自身或祖先
        // visible === false 的子树整体不绘制）。见 collectNaniteInstances。
        const instances: NaniteMesh[] = collectNaniteInstances(this.m_scene);
        const viewRenderManager = this.mapRenderingManager.viewRenderManager;
        const depthTexture = viewRenderManager?.getDepthTexture?.() ?? null;
        const renderCamera = viewRenderManager?.renderCamera;
        this.m_naniteSystem.setOcclusionSource(
            this.m_naniteOcclusionEnabled && depthTexture && renderCamera
                ? { depthTexture, projection: renderCamera.projectionMatrix }
                : null
        );
        // 速度 MRT：软光栅 resolve 是全屏三角形，它的 positionNode 是常数深度的着色
        // 平面（z0），拿去做速度会把平移项按 z0 放大（实测 108 m 树冠偏 4.1×）。把
        // ViewRenderManager 交进去，resolve 材质改用逐像素世界点生成材质级 velocity
        // 覆盖（见 NaniteVelocityProvider / NaniteSoftwareRaster.setVelocityProvider）。
        this.m_naniteSystem.setVelocityProvider(viewRenderManager ?? null);
        // Nanite 视图 = 场景 pass 的像素网格（UE FPackedView.ViewSizeAndInvSize）：FSR 把
        // 场景 pass 降到显示分辨率以下时，割集 / 软光栅 / resolve 必须跟着这个尺寸走。
        // 分辨率比例（含动态分辨率的逐帧决议）由 VRM 持有——先让它在消费之前定下来。
        let scenePassSize: NaniteViewSize | undefined;
        if (instances.length > 0 && viewRenderManager?.getScenePassSize) {
            viewRenderManager.prepareScenePassResolution?.();
            scenePassSize = viewRenderManager.getScenePassSize(this.m_naniteScenePassSize);
        }
        // UE EPrimaryScreenPercentageMethod::TemporalUpscale：主视图由时域上采样器重建
        // （fsr 是本引擎唯一的时域上采样 + 场景 pass 缩放模式）。r.Nanite.ViewMeshLODBias
        // 只补偿这个方法；与 scenePassSize 成对提供（乘子比较两个网格的宽度）。
        const temporalUpscale = viewRenderManager?.isTemporalUpscaling === true;
        // 空实例表也要推进系统：淘汰管理器需要回收已卸载资产的页内存
        this.m_naniteSystem.update(instances, {
            renderer: this.m_renderer as WebGPURenderer,
            scene: this.m_scene,
            camera: this.m_rteCamera,
            frustum: this.m_visibleTiles.frustum,
            scenePassSize,
            temporalUpscale
        });
    }

    /**
     * Advances the HLOD system for this frame. Runs after the scene root has
     * been truncated (so tile roots are re-mounted every frame) and before
     * rendering. The camera position and the frustum are in world (pre-RTE)
     * coordinates, matching the tile anchors and world bounds; the system
     * converts every tile root into the relative-to-eye frame itself.
     */
    private updateHlod(): void {
        const system = this.m_hlodSystem;
        if (!system || system.disposed) {
            return;
        }
        // The map tiling frustum is in the tile/geo frame and can be empty in
        // planar/local views. HLOD tile bounds are world Cartesian, so build the
        // frustum from the public world camera instead.
        const viewProjection = new THREE.Matrix4().multiplyMatrices(
            this.m_camera.projectionMatrix,
            this.m_camera.matrixWorldInverse
        );
        const frustum = new THREE.Frustum().setFromProjectionMatrix(
            viewProjection,
            this.m_camera.coordinateSystem,
            this.m_camera.reversedDepth
        );
        if (
            system.update({
                cameraPosition: this.m_camera.position,
                timeSeconds: performance.now() / 1000,
                fieldOfViewDegrees: this.m_options.fovCalculation?.fov,
                // World-frame view frustum (same frame as the tile anchors/bounds).
                frustum
            })
        ) {
            // Visible state changed (fade step / fallback): keep the on-demand
            // loop alive so the fade reaches its target without camera motion.
            this.update();
        }
    }

    private render(frameStartTime: number, synchronous = false): void {
        if (this.m_drawing) {
            return;
        }

        if (this.disposed) {
            logger.warn("render(): MapView has been disposed of.");
            return;
        }

        this.RENDER_EVENT.time = frameStartTime;
        this.dispatchEvent(this.RENDER_EVENT);

        this.m_tileObjectRenderer.prepareRender();

        ++this.m_frameNumber;

        let currentFrameEvent: FrameStats | undefined;
        const stats = PerformanceStatistics.instance;
        const gatherStatistics: boolean = stats.enabled;
        if (gatherStatistics) {
            currentFrameEvent = stats.currentFrame;

            if (this.m_previousFrameTimeStamp !== undefined) {
                // In contrast to fullFrameTime we also measure the application code
                // for the FPS. This means FPS != 1000 / fullFrameTime.
                const timeSincePreviousFrame = frameStartTime - this.m_previousFrameTimeStamp;
                currentFrameEvent.setValue("render.fps", 1000 / timeSincePreviousFrame);
            }

            // We store the last frame statistics at the beginning of the next frame b/c additional
            // work (i.e. geometry creation) is done outside of the animation frame but still needs
            // to be added to the `fullFrameTime` (see [[TileGeometryLoader]]).
            stats.storeAndClearFrameInfo();

            currentFrameEvent = currentFrameEvent as FrameStats;
            currentFrameEvent.setValue("renderCount.frameNumber", this.m_frameNumber);
        }

        this.m_previousFrameTimeStamp = frameStartTime;

        let setupTime: number | undefined;
        let cullTime: number | undefined;
        let textPlacementTime: number | undefined;
        let drawTime: number | undefined;
        let textDrawTime: number | undefined;
        let endTime: number | undefined;

        this.m_renderer.info.reset();

        this.m_updatePending = false;
        this.m_thisFrameTilesChanged = undefined;

        this.m_drawing = true;

        if (this.m_renderer.getPixelRatio() !== this.pixelRatio) {
            this.m_renderer.setPixelRatio(this.pixelRatio);
        }

        // A canvas resized outside the renderer API desynchronizes three's
        // cached canvas pass attachments from the swap-chain texture; heal it
        // before any pass is encoded this frame.
        this.syncCanvasBackingStore();

        this.updateCameras();
        this.updateEnv();

        // NOTE: no renderer.clear() here. On WebGPU, clear() renders through
        // the default-framebuffer path at samples=0 (needsFrameBufferTarget),
        // while the post-processing output quad runs at renderer.samples —
        // three r185 rebuilt the canvas depth buffer on EVERY pass
        // transition (~15-30MB GPU alloc/free per frame). The fullscreen
        // output quad repaints the whole canvas anyway; depth is cleared
        // after the quad instead (see the depth-only clear below, matched
        // to the post pass sample count).

        // clear the scenes
        this.m_sceneRoot.children.length = 0;
        this.m_overlaySceneRoot.children.length = 0;

        if (gatherStatistics) {
            setupTime = PerformanceTimer.now();
        }

        // TBD: Update renderList only any of its params (camera, etc...) has changed.
        if (!this.lockVisibleTileSet) {
            this.m_visibleTiles.minGeometryHeight = this.m_minGeometryHeight;
            this.m_visibleTiles.maxGeometryHeight = this.m_maxGeometryHeight;
            const viewRangesStatus = this.m_visibleTiles.updateRenderList(
                this.storageLevel,
                Math.floor(this.zoomLevel),
                this.getEnabledTileDataSources(),
                this.m_frameNumber,
                this.m_elevationRangeSource
            );
            // View ranges has changed due to features (with elevation) that affects clip planes
            // positioning, update cameras with new clip planes positions.
            if (viewRangesStatus.viewRangesChanged) {
                this.updateCameras(viewRangesStatus.viewRanges);
            }
        }

        if (gatherStatistics) {
            cullTime = PerformanceTimer.now();
        }

        const renderList = this.m_visibleTiles.dataSourceTileList;

        // no need to check everything if we're not going to create text renderer.
        renderList.forEach(({ zoomLevel, renderedTiles }) => {
            renderedTiles.forEach(tile => {
                this.m_tileObjectRenderer.render(
                    tile,
                    zoomLevel,
                    this.zoomLevel,
                    this.m_camera.position,
                    this.m_sceneRoot
                );

                //We know that rendered tiles are visible (in the view frustum), so we update the
                //frame number, note we don't do this for the visibleTiles because some may still be
                //loading (and therefore aren't visible in the sense of being seen on the screen).
                //Note also, this number isn't currently used anywhere so should be considered to be
                //removed in the future (though could be good for debugging purposes).
                tile.frameNumLastVisible = this.m_frameNumber;
            });
        });

        this.updateHlod();

        this.m_mapAnchors.update(
            this.projection,
            this.camera.position,
            this.m_sceneRoot,
            this.m_overlaySceneRoot
        );

        this.m_animatedExtrusionHandler.update(this.zoomLevel);

        if (currentFrameEvent !== undefined) {
            // Make sure the counters all have a value.
            currentFrameEvent.addValue("renderCount.numTilesRendered", 0);
            currentFrameEvent.addValue("renderCount.numTilesVisible", 0);
            currentFrameEvent.addValue("renderCount.numTilesLoading", 0);

            // Increment the counters for all data sources.
            renderList.forEach(({ zoomLevel, renderedTiles, visibleTiles, numTilesLoading }) => {
                currentFrameEvent!.addValue("renderCount.numTilesRendered", renderedTiles.size);
                currentFrameEvent!.addValue("renderCount.numTilesVisible", visibleTiles.length);
                currentFrameEvent!.addValue("renderCount.numTilesLoading", numTilesLoading);
            });
        }

        if (this.m_movementDetector.checkCameraMoved(this, frameStartTime)) {
            //FIXME: Shouldn't we use target here?
            const { latitude, longitude, altitude } = this.geoCenter;
            this.dispatchEvent({
                type: MapViewEventNames.CameraPositionChanged,
                latitude,
                longitude,
                altitude,
                // FIXME: Can we remove yaw, pitch and roll
                yaw: this.m_yaw,
                pitch: this.m_pitch,
                roll: this.m_roll,
                tilt: this.tilt,
                heading: this.heading,
                zoom: this.zoomLevel
            });
        }

        // The camera used to render the scene.
        const camera = this.m_pointOfView !== undefined ? this.m_pointOfView : this.m_rteCamera;

        if (this.renderLabels && !this.m_pointOfView) {
            this.m_textElementsRenderer.placeText(renderList, frameStartTime);
        }

        if (gatherStatistics) {
            textPlacementTime = PerformanceTimer.now();
        }

        this.dispatchEvent(this.WILL_RENDER_EVENT);
        // Fog-light uniforms are camera-relative VIEW-space: subtract the geo
        // camera's world position (MapAnchors offset convention) and rotate by
        // the inverse of the render camera's world matrix (RTE rotation).
        this.mapRenderingManager.updateFogLights(
            (this.m_pointOfView ?? this.camera).position,
            camera.matrixWorldInverse
        );
        // Decal uniforms are camera-relative VIEW space (same convention as
        // the fog lights above): RTE offset + rotate by the render camera's
        // inverse world matrix.
        this.mapRenderingManager.updateDecals(
            (this.m_pointOfView ?? this.camera).position,
            camera.matrixWorldInverse
        );
        // The velocity MRT reprojects through the render camera's matrices,
        // which carry no translation in the relative-to-eye frame — hand it
        // the geo camera's position so it recovers the frame's camera motion.
        this.mapRenderingManager.updateCameraTranslation(
            (this.m_pointOfView ?? this.camera).position
        );
        this.updateNaniteInstances();

        // Engine-side pipeline prewarm: compile compute kernels and scene
        // pipelines through three's budgeted scheduler before presenting the
        // first frame. While it runs, isDynamicFrame keeps the rAF loop alive
        // and each frame is skipped here; no application call is involved.
        if (!synchronous && this.m_options.synchronousRendering !== true) {
            const prewarm = this.getPrewarm();
            if (!prewarm.isComplete || this.m_incrementalPrewarmRunning) {
                if (!prewarm.isComplete) {
                    prewarm.start({ scene: this.m_scene, camera });
                }
                this.m_drawing = false;
                return;
            }
        }

        // New streamed tiles/content after the first frame: run a bounded
        // incremental compile only once the visible set is stable. Starting it
        // in the middle of terrain streaming (or during camera motion) would
        // interleave three's compileAsync state with normal frames and flicker
        // the canvas.
        let incrementalPrewarm = false;
        if (
            this.m_firstFrameRendered &&
            this.m_prewarm?.isComplete === true &&
            !this.cameraIsMoving
        ) {
            const anchorsChanged = this.m_mapAnchors.version !== this.m_prewarmAnchorVersion;
            // Tile-driven incremental warm waits until the visible terrain set
            // is settled so streaming tiles do not trigger repeated compiles;
            // anchor-driven content (e.g. GLB preview models) is independent of
            // data-source tile loading and may run immediately.
            const tilesChanged =
                this.m_visibleTiles.allVisibleTilesLoaded && this.checkIfTilesChanged();
            if (tilesChanged || anchorsChanged) {
                this.m_prewarmAnchorVersion = this.m_mapAnchors.version;
                incrementalPrewarm = true;
            }
        }

        this.mapRenderingManager.render(
            this.m_renderer,
            this.m_scene,
            camera,
            !this.isDynamicFrame,
            this.m_previousFrameTimeStamp
        );

        if (incrementalPrewarm) {
            this.scheduleIncrementalPrewarm(camera);
        }

        // NOTE: deliberately no depth clear here. renderer.clear() always
        // renders through the internal framebuffer-target path (samples=0 —
        // needsFrameBufferTarget), which would re-trigger the sample-count
        // flip-flop with the samples=N post quad and recreate the canvas
        // depth buffer every pass. The freshly-recreated (zeroed) depth
        // buffer of the old per-frame clear was, in reversed-depth terms,
        // equivalent to "no depth constraint" for the text/overlay passes —
        // skipping the clear preserves that exact behavior.

        if (gatherStatistics) {
            drawTime = PerformanceTimer.now();
        }

        // Text and overlay content is display-referred: its colors are
        // authored sRGB values and must reach the canvas unchanged, so these
        // passes run without the output transform. The main scene's
        // working-space -> sRGB encoding is baked into the VRM
        // RenderPipeline (outputColorTransform).
        if (this.renderLabels && !this.m_pointOfView) {
            const savedColorSpace = this.m_renderer.outputColorSpace;
            this.m_renderer.outputColorSpace = THREE.ColorManagement.workingColorSpace;
            this.withSingleSampledCanvasPass(() =>
                this.m_textElementsRenderer.renderText(this.m_viewRanges.maximum)
            );
            this.m_renderer.outputColorSpace = savedColorSpace;
        }

        if (this.m_overlaySceneRoot.children.length > 0) {
            // Same pass-through convention as the text pass above.
            const savedColorSpace = this.m_renderer.outputColorSpace;
            this.m_renderer.outputColorSpace = THREE.ColorManagement.workingColorSpace;
            this.withSingleSampledCanvasPass(() =>
                this.m_renderer.render(this.m_overlayScene, camera)
            );
            this.m_renderer.outputColorSpace = savedColorSpace;
        }

        if (gatherStatistics) {
            textDrawTime = PerformanceTimer.now();
        }

        if (!this.m_firstFrameRendered) {
            this.m_firstFrameRendered = true;
            this.m_prewarmAnchorVersion = this.m_mapAnchors.version;

            if (gatherStatistics) {
                stats.appResults.set("firstFrame", frameStartTime);
            }

            this.FIRST_FRAME_EVENT.time = frameStartTime;
            this.dispatchEvent(this.FIRST_FRAME_EVENT);
        }

        this.m_visibleTiles.disposePendingTiles();

        this.m_drawing = false;

        this.checkCopyrightUpdates();

        // do this post paint therefore use a Timeout, if it has not been executed cancel and
        // create a new one
        if (this.m_taskSchedulerTimeout !== undefined) {
            clearTimeout(this.m_taskSchedulerTimeout);
        }
        this.m_taskSchedulerTimeout = setTimeout(() => {
            this.m_taskSchedulerTimeout = undefined;
            this.m_taskScheduler.processPending(frameStartTime);
        }, 0);

        if (currentFrameEvent !== undefined) {
            endTime = PerformanceTimer.now();

            const frameRenderTime = endTime - frameStartTime;

            currentFrameEvent.setValue("render.setupTime", setupTime! - frameStartTime);
            currentFrameEvent.setValue("render.cullTime", cullTime! - setupTime!);
            currentFrameEvent.setValue("render.textPlacementTime", textPlacementTime! - cullTime!);
            currentFrameEvent.setValue("render.drawTime", drawTime! - textPlacementTime!);
            currentFrameEvent.setValue("render.textDrawTime", textDrawTime! - drawTime!);
            currentFrameEvent.setValue("render.cleanupTime", endTime - textDrawTime!);
            currentFrameEvent.setValue("render.frameRenderTime", frameRenderTime);

            // Initialize the fullFrameTime with the frameRenderTime If we also create geometry in
            // this frame, this number will be increased in the TileGeometryLoader.
            currentFrameEvent.setValue("render.fullFrameTime", frameRenderTime);
            currentFrameEvent.setValue("render.geometryCreationTime", 0);

            // Add THREE.js statistics
            stats.addWebGLInfo(this.m_renderer.info);

            // Add memory statistics
            // FIXME:
            // This will only measure the memory of the rendering and not of the geometry creation.
            // Assuming the garbage collector is not kicking in immediately we will at least see
            // the geometry creation memory consumption accounted in the next frame.
            stats.addMemoryInfo();
        }

        // Rendered frames are what the dynamic resolution heuristic's GPU
        // cost probe splits its timestamp readbacks between.
        this.mapRenderingManager.countRenderedFrame();

        this.DID_RENDER_EVENT.time = frameStartTime;
        this.dispatchEvent(this.DID_RENDER_EVENT);

        // After completely rendering this frame, it is checked if this frame was the first complete
        // frame, with no more tiles, geometry and labels waiting to be added, and no animation
        // running. The initial placement of text in this render call may have changed the loading
        // state of the TextElementsRenderer, so this has to be checked again.
        // FLYWAVE-10919: Fading is currently ignored by the frame complete event.
        if (!this.isDynamicFrame) {
            if (this.m_firstFrameComplete === false) {
                this.m_firstFrameComplete = true;
                if (gatherStatistics) {
                    stats.appResults.set("firstFrameComplete", frameStartTime);
                }
            }

            this.FRAME_COMPLETE_EVENT.time = frameStartTime;
            this.dispatchEvent(this.FRAME_COMPLETE_EVENT);
        }
    }

    private setupCamera() {
        assert(this.m_visibleTiles !== undefined);

        this.m_options.target = GeoCoordinates.fromObject(
            getOptionValue(this.m_options.target, MapViewDefaults.target)
        );
        this.m_options.tilt = getOptionValue(this.m_options.tilt, MapViewDefaults.tilt);

        this.m_options.heading = getOptionValue(this.m_options.heading, MapViewDefaults.heading);

        // this.m_options.zoomLevel = getOptionValue(
        //     this.m_options.zoomLevel,
        //     MapViewDefaults.zoomLevel
        // );
        this.lookAtImpl(this.m_options);

        // ### move & customize
        const { width, height } = this.getCanvasClientSize();
        this.resize(width, height);
    }

    private createVisibleTileSet(): VisibleTileSet {
        assert(this.m_tileGeometryManager !== undefined);

        if (this.m_visibleTiles) {
            // Dispose of all resources before the old instance is replaced.
            this.m_visibleTiles.clearTileCache();
            this.m_visibleTiles.disposePendingTiles();
        }

        const enableMixedLod = this.m_enableMixedLod === undefined ? true : this.m_enableMixedLod;

        this.m_visibleTiles = new VisibleTileSet(
            new FrustumIntersection(
                this.m_camera,
                this,
                this.m_visibleTileSetOptions.extendedFrustumCulling,
                this.m_tileWrappingEnabled,
                enableMixedLod,
                this.m_lodMinTilePixelSize
            ),
            this.m_tileGeometryManager,
            this.m_visibleTileSetOptions,
            this.taskQueue
        );
        return this.m_visibleTiles;
    }

    private movementStarted() {
        this.m_textElementsRenderer.movementStarted();

        this.MOVEMENT_STARTED_EVENT.time = Date.now();
        this.dispatchEvent(this.MOVEMENT_STARTED_EVENT);
    }

    private movementFinished() {
        this.m_textElementsRenderer.movementFinished();

        this.MOVEMENT_FINISHED_EVENT.time = Date.now();
        this.dispatchEvent(this.MOVEMENT_FINISHED_EVENT);

        // render at the next possible time.
        if (!this.animating) {
            if (this.m_movementFinishedUpdateTimerId !== undefined) {
                clearTimeout(this.m_movementFinishedUpdateTimerId);
            }
            this.m_movementFinishedUpdateTimerId = setTimeout(() => {
                this.m_movementFinishedUpdateTimerId = undefined;
                this.update();
            }, 0);
        }
    }

    /**
     * Check if the set of visible tiles changed since the last frame.
     *
     * May be called multiple times per frame.
     *
     * Equality is computed by creating a string containing the IDs of the tiles.
     */
    private checkIfTilesChanged() {
        if (this.m_thisFrameTilesChanged !== undefined) {
            return this.m_thisFrameTilesChanged;
        }
        const renderList = this.m_visibleTiles.dataSourceTileList;

        const tileIdList: string[] = [];

        tileIdList.length = 0;

        renderList.forEach(({ dataSource, renderedTiles }) => {
            renderedTiles.forEach(tile => {
                tileIdList.push(
                    dataSource.name +
                        "-" +
                        tile.tileKey.mortonCode(dataSource.getTilingScheme().mortonTileEncoding)
                );
            });
        });

        tileIdList.sort();

        const newTileIds = tileIdList.join("#");

        if (newTileIds !== this.m_lastTileIds) {
            this.m_lastTileIds = newTileIds;
            this.m_thisFrameTilesChanged = true;
        } else {
            this.m_thisFrameTilesChanged = false;
        }

        return this.m_thisFrameTilesChanged;
    }

    private checkCopyrightUpdates() {
        if (!this.checkIfTilesChanged()) {
            return;
        }

        const newCopyrightInfo = this.getRenderedTilesCopyrightInfo();
        if (newCopyrightInfo === this.m_copyrightInfo) {
            return;
        }
        if (newCopyrightInfo.length === this.m_copyrightInfo.length) {
            let allEqual = true;
            for (let i = 0; i < newCopyrightInfo.length; i++) {
                const a = newCopyrightInfo[i];
                const b = this.m_copyrightInfo[i];
                if (a.label !== b.label) {
                    allEqual = false;
                    break;
                }
            }
            if (allEqual) {
                return;
            }
        }
        this.m_copyrightInfo = newCopyrightInfo;
        this.dispatchEvent(this.COPYRIGHT_CHANGED_EVENT);
    }

    private getRenderedTilesCopyrightInfo(): CopyrightInfo[] {
        let result: CopyrightInfo[] = [];
        for (const tileList of this.m_visibleTiles.dataSourceTileList) {
            for (const tile of Array.from(tileList.renderedTiles.values())) {
                const tileCopyrightInfo = tile.copyrightInfo;
                if (tileCopyrightInfo === undefined || tileCopyrightInfo.length === 0) {
                    continue;
                }
                result = CopyrightInfo.mergeArrays(result, tileCopyrightInfo);
            }
        }
        return result;
    }

    private setupStats(enable: boolean) {
        new PerformanceStatistics(enable, 1000);
    }

    private setupRenderer(tileObjectRenderer: TileObjectRenderer) {
        this.m_scene.add(this.m_sceneRoot);
        this.m_overlayScene.add(this.m_overlaySceneRoot);

        // Default sun-shadow filter. AtmosphereSystem can override this from the
        // theme (`atmosphere.sunShadowFilter`); toggling shadows must not reset it.
        // three r186 removed PCFSoftShadowMap for WebGPURenderer — PCFShadowMap
        // now provides the soft filter.
        this.m_renderer.shadowMap.type = THREE.PCFShadowMap;

        this.shadowsEnabled = this.m_options.enableShadows ?? false;

        tileObjectRenderer.setupRenderer();
    }

    /**
     * three r187 (WebGPU) caches the canvas render-pass descriptor per sample
     * count (`WebGPUBackend._getDefaultRenderPassDescriptor`). The VRM final
     * output is a fullscreen quad rendered with `currentSamples === 0`; a
     * following text/overlay pass at the renderer-wide MSAA count would rebuild
     * the descriptor against the shared multisample colour buffer (whose
     * contents are stale), and its resolve overwrites the map. Render those
     * passes single-sampled while the VRM pipeline is active: the final image
     * is single-sampled anyway, while VRM scene passes keep their own render
     * target sample count.
     */
    private withSingleSampledCanvasPass(render: () => void): void {
        if (this.mapRenderingManager.viewRenderManager == null) {
            render();
            return;
        }
        const renderer = this.m_renderer as Renderer & { _samples: number };
        if (renderer.samples === 0) {
            render();
            return;
        }
        const samples = renderer._samples;
        renderer._samples = 0;
        try {
            render();
        } finally {
            renderer._samples = samples;
        }
    }

    /**
     * Keep the canvas backing store consistent with the renderer's
     * drawing-buffer size.
     *
     * three builds the canvas depth/multisample attachments from
     * `renderer.getDrawingBufferSize()` (the CanvasTarget's logical size times
     * the renderer pixel ratio), while the swap-chain texture always follows
     * the `<canvas>` element's own `width`/`height`. A host app that sizes the
     * canvas itself — a common way to implement a "render scale" setting, e.g.
     * `canvas.width = cssWidth * devicePixelRatio` — leaves the two out of
     * sync, and every canvas pass then fails WebGPU validation with
     * "The depth stencil attachment ... does not match the size of the other
     * attachments". Render scaling belongs in {@link MapView.pixelRatio} (or
     * `renderer.setPixelRatio`/`setDrawingBufferSize`); this guard only heals
     * a canvas that was resized behind the renderer's back, before the first
     * pass of the frame is encoded.
     */
    private syncCanvasBackingStore(): void {
        const canvas = this.m_renderer.domElement as HTMLCanvasElement;
        const size = this.m_renderer.getDrawingBufferSize(this.m_drawingBufferSize);
        if (canvas.width === size.x && canvas.height === size.y) {
            return;
        }
        const { width, height } = this.getCanvasClientSize();
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
            return;
        }
        this.m_renderer.setSize(width, height, false);
    }

    private createTextRenderer(): TextElementsRenderer {
        return new TextElementsRenderer(
            new MapViewState(this, this.checkIfTilesChanged.bind(this)),
            this.m_screenProjector,
            this.m_poiManager,
            this.m_renderer,
            this.m_rendererCapabilities,
            [this.imageCache, this.userImageCache],
            this.m_options
        );
    }

    /**
     * @internal
     * @param fontCatalogs
     * @param textStyles
     * @param defaultTextStyle
     */
    public async resetTextRenderer(
        fontCatalogs?: FontCatalogConfig[],
        textStyles?: TextStyleDefinition[],
        defaultTextStyle?: TextStyleDefinition
    ): Promise<void> {
        await this.m_textElementsRenderer.updateFontCatalogs(fontCatalogs);
        await this.m_textElementsRenderer.updateTextStyles(textStyles, defaultTextStyle);
        this.update();
    }

    /**
     * Default handler for webglcontextlost event.
     *
     * Note: The renderer `this.m_renderer` may not be initialized when this function is called.
     */
    private readonly onWebGLContextLost = (event: Event) => {
        this.dispatchEvent(this.CONTEXT_LOST_EVENT);
        logger.warn("WebGL context lost", event);
    };

    /**
     * Default handler for webglcontextrestored event.
     *
     * Note: The renderer `this.m_renderer` may not be initialized when this function is called.
     */
    private readonly onWebGLContextRestored = (event: Event) => {
        this.dispatchEvent(this.CONTEXT_RESTORED_EVENT);
        if (this.m_renderer !== undefined) {
            this.textElementsRenderer.restoreRenderers(this.m_renderer);
            this.getTheme().then(theme => {
                this.m_sceneEnvironment.updateClearColor(theme.clearColor, theme.clearAlpha);
                this.update();
            });
        }
        logger.warn("WebGL context restored", event);
    };

    /**
     * Sets the field of view calculation, and applies it immediately to the camera.
     *
     * @param fovCalculation - How to calculate the FOV
     * @param height - Viewport height.
     */
    private setFovOnCamera(fovCalculation: FovCalculation, height: number) {
        // Degenerate viewport (0/NaN height) would derive a zero focal length and
        // trip the "Focal length must be larger than 0" assertion. There is
        // nothing meaningful to apply until the canvas has a real size.
        if (!Number.isFinite(height) || height <= 0) {
            return;
        }

        // `setFovCalculation()` does not clamp its input; keep a bad runtime
        // value from turning the whole FOV/focal-length chain into NaN.
        const fovDeg = THREE.MathUtils.clamp(
            Number.isFinite(fovCalculation.fov) ? fovCalculation.fov : DEFAULT_FOV_CALCULATION.fov,
            MIN_FOV_DEG,
            MAX_FOV_DEG
        );

        // A poisoned projection matrix (NaN near/far left behind by a
        // degenerate frame) makes the principal-point lookup below return NaN
        // and trips the focal-length assertion. Rebuild the matrix from the
        // last finite camera parameters before doing the FOV math.
        const projectionElements = this.m_camera.projectionMatrix.elements;
        if (!Number.isFinite(projectionElements[8]) || !Number.isFinite(projectionElements[9])) {
            const camera = this.m_camera;
            if (!Number.isFinite(camera.near) || camera.near <= 0) {
                camera.near = DEFAULT_CAM_NEAR_PLANE;
            }
            if (!Number.isFinite(camera.far) || camera.far <= camera.near) {
                camera.far = camera.near * 1000;
            }
            if (
                !Number.isFinite(camera.fov) ||
                camera.fov < MIN_FOV_DEG ||
                camera.fov > MAX_FOV_DEG
            ) {
                camera.fov = fovDeg;
            }
            if (!Number.isFinite(camera.aspect) || camera.aspect <= 0) {
                camera.aspect = 1;
            }
            camera.updateProjectionMatrix();
        }

        const fovRad = THREE.MathUtils.degToRad(fovDeg);

        if (fovCalculation.type === "fixed") {
            CameraUtils.setVerticalFov(this.m_camera, fovRad, height);
            return;
        }

        let focalLength = CameraUtils.getFocalLength(this.m_camera);
        if (focalLength === undefined) {
            CameraUtils.setVerticalFov(this.m_camera, fovRad, height);
            focalLength = CameraUtils.getFocalLength(this.m_camera);
        }
        CameraUtils.setFocalLength(this.m_camera, focalLength!, height);
    }

    /**
     * Get canvas client size in css/client pixels.
     *
     * Supports canvases not attached to DOM, which have 0 as `clientWidth` and `clientHeight` by
     * calculating it from actual canvas size and current pixel ratio.
     */
    public getCanvasClientSize(): { width: number; height: number } {
        const { clientWidth, clientHeight } = this.canvas;
        if (
            clientWidth === 0 ||
            clientHeight === 0 ||
            typeof clientWidth !== "number" ||
            typeof clientHeight !== "number"
        ) {
            const pixelRatio = this.m_renderer.getPixelRatio();
            return {
                width: Math.round(this.canvas.width / pixelRatio),
                height: Math.round(this.canvas.height / pixelRatio)
            };
        } else {
            return { width: clientWidth, height: clientHeight };
        }
    }
}
