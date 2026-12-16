/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Persistent virtual shadow map state and per-frame projection-data update, i.e. the orchestrator's
 * counterpart of `FVirtualShadowMapArray` (Engine/Source/Runtime/Renderer/Private/
 * VirtualShadowMaps/VirtualShadowMapArray.h / .cpp).
 *
 * UE sources (5.8.4):
 *   - VirtualShadowMapArray.cpp:928-1044   `Initialize`: MaxPhysicalPages / pool row geometry,
 *                                           StaticCachedArrayIndex / StaticHZBArrayIndex
 *   - VirtualShadowMapArray.cpp:1046-1102  `AllocateShadowMapSlots` / `AllocateDirectional`
 *                                           (one full shadow map per clipmap *level*)
 *   - VirtualShadowMapArray.cpp:905-926    `UpdateNextData` (previous id -> next id mapping)
 *   - VirtualShadowMapArray.cpp:2579-2625  BeginMarkPages: ProjectionData scatter upload and the
 *                                           per-page dispatcher id bins
 *   - VirtualShadowMapArray.cpp:2998-3022  `GatherClipmapIds` -> DirectionalLightIds
 *   - VirtualShadowMapClipmap.cpp:200-608  clipmap construction and per-level projection data
 *
 * Scope of this step (design decisions, see the phase report):
 *   - Directional clipmaps only; the data structures keep the UE multi-light shape but
 *     `lights.length` must equal the configured number of lights (1 in every test).
 *   - `r.Shadow.Virtual.UseReceiverMaskDirectional` is forced to false in the CVar snapshot before
 *     any consumer reads it. The receiver-mask hierarchy of GenerateHierarchicalPageFlags is
 *     deferred to phase 3, and the same flag is consumed by UpdatePhysicalPages (it forces
 *     DYNAMIC_UNCACHED), so switching it off at the source is the only sound way to keep the
 *     projector and the page manager consistent. Re-enable it in phase 3 together with both
 *     consumers.
 *   - `FVirtualShadowMapCacheEntry::UpdateClipmapLevel` in `VirtualShadowMapClipmap.ts` does not
 *     (yet) produce `NextData`; the array keeps its own per-level page-space location and computes
 *     `FNextVirtualShadowMapData` with the same validity predicate (see `buildFrame`). The twin
 *     consumes the array's NextData, so this is a design decision documented in the report.
 */

import { VirtualShadowMapGpuBuffers } from "./gpu/VirtualShadowMapGpuBuffers";
import {
    type IVirtualShadowMapGpuLayout,
    createVirtualShadowMapGpuLayout
} from "./gpu/VirtualShadowMapGpuLayout";
import {
    type IVirtualShadowMapGpuLayoutUniforms,
    createVirtualShadowMapGpuLayoutUniforms
} from "./gpu/VirtualShadowMapPageManagementKernels";
import { type IVirtualShadowMapPageMarkingViewData } from "./gpu/VirtualShadowMapPageMarkingKernels";
import {
    type IVirtualShadowMapPerPageDispatch,
    type IVirtualShadowMapPerPagePass,
    VirtualShadowMapPerPageBinBuilder
} from "./gpu/VirtualShadowMapPerPageDispatch";
import { type IVsmNextVirtualShadowMapData } from "./reference/VirtualShadowMapPageManagementState";
import { type Vector } from "./ue-math/Vector";
import { ViewMatrices } from "./ue-math/ViewMatrices";
import {
    type VirtualShadowMapClipmapCacheManager,
    type VirtualShadowMapClipmapDependentView,
    type VirtualShadowMapClipmapLightSceneInfo,
    GetLevelRadius,
    VirtualShadowMapClipmap,
    VirtualShadowMapClipmapConfig,
    VirtualShadowMapPerLightCacheEntry
} from "./VirtualShadowMapClipmap";
import {
    VSM_LEVEL0_DIM_PAGES_XY,
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_NEXT_FLAG_ID_VALID,
    VSM_NEXT_FLAG_KEEP_PAGE
} from "./VirtualShadowMapDefinitions";
import {
    type IVirtualShadowMapFrameViewInput,
    createVirtualShadowMapFrameViewMatrices,
    createVirtualShadowMapPageMarkingViewData
} from "./VirtualShadowMapFrame";
import { packVirtualShadowMapProjectionShaderData } from "./VirtualShadowMapProjectionData";
import {
    type VirtualShadowMapCvarLookup,
    GetVirtualShadowMapCvarBool,
    GetVirtualShadowMapCvarInt,
    ShadowQualityPresets,
    VirtualShadowMapDefaultCvarValues
} from "./VirtualShadowMapSettings";

/** `FVirtualShadowMap::Level0DimPagesXY >> 2` is the page-space unit of a clipmap corner offset. */
const VSM_CLIPMAP_PAGE_OFFSET_SCALE = VSM_LEVEL0_DIM_PAGES_XY >> 2;

/** One directional light fed into the frame. Direction points along the light's travel. */
export interface IVirtualShadowMapFrameLight {
    /** `FLightSceneInfo.Id.GetIndex()`. */
    lightId: number;
    /** `Proxy->GetDirection()`; does not need to be normalized (the clipmap normalizes it). */
    direction: Vector;
    /** `Proxy->GetSourceRadius()` in UE units (centimetres). */
    sourceRadius: number;
    /** `Proxy->GetVSMResolutionLodBias()`. */
    vsmResolutionLodBias: number;
    /** `Proxy->GetVSMTexelDitherScale()`. */
    vsmTexelDitherScale: number;
}

/** Options of {@link VirtualShadowMapArray}. */
export interface IVirtualShadowMapArrayOptions {
    /** Scalability preset whose VSM overrides are applied (`ShadowQualityPresets` key). */
    scalability?: string;
    /** Explicit CVar overrides applied after the preset. */
    cvarOverrides?: Record<string, number | boolean>;
    /** Number of directional lights (one full shadow map block per light). 1 is the tested scope. */
    numFullShadowMaps?: number;
    /** `r.Shadow.Virtual.MaxPhysicalPages`; defaults to the resolved CVar. */
    maxPhysicalPages?: number;
    /** Pool row width used to derive PhysicalPageRowMask/Shift (default 16384 like UE). */
    physicalPoolTextureWidth?: number;
    /** Page-table atlas row packing (default 64; tests lower it). */
    pageTableEntriesPerRow?: number;
    /** Allocate the physical page pool backing store (needed by the initialize kernel). */
    allocatePagePool?: boolean;
    /** Test-only clipmap config overrides (FirstLevel/LastLevel/...). */
    clipmapConfigOverrides?: Partial<VirtualShadowMapClipmapConfig>;
    /**
     * Verification-only deviation of the NextData Z-criterion (mutation suite). Production must
     * leave it undefined. UE: `if ((DeltaZ + LevelRadius) > 0.9 * Clipmap.ViewRadiusZ)`.
     *   - "dropLevelRadius": `DeltaZ > 0.9 * ViewRadiusZ`
     *   - "zeroGuardBand":   `(DeltaZ + LevelRadius) > 0` (always true -> everything invalidates)
     */
    nextDataMutation?: "dropLevelRadius" | "zeroGuardBand";
}

/**
 * Resolves the CVar lookup: declared defaults, then the Scalability preset, then explicit
 * overrides. `r.Shadow.Virtual.UseReceiverMaskDirectional` is forced off last (see file header).
 */
export function resolveVirtualShadowMapCvars(
    scalability?: string,
    overrides?: Record<string, number | boolean>
): VirtualShadowMapCvarLookup {
    const values: Record<string, number | boolean> = { ...VirtualShadowMapDefaultCvarValues };
    if (scalability !== undefined) {
        const preset = ShadowQualityPresets[scalability];
        if (preset === undefined) {
            throw new Error(`Unknown VSM scalability preset "${scalability}"`);
        }
        for (const [name, value] of Object.entries(preset.Overrides)) {
            values[name] = value;
        }
    }
    if (overrides !== undefined) {
        for (const [name, value] of Object.entries(overrides)) {
            values[name] = value;
        }
    }
    // Phase 3 deferral: receiver masks are not implemented (see the file header).
    values["r.Shadow.Virtual.UseReceiverMaskDirectional"] = false;
    return values as VirtualShadowMapCvarLookup;
}

/** Per-frame parameters resolved from the CVar snapshot once per array. */
export interface IVirtualShadowMapArrayConfig {
    cvarValues: VirtualShadowMapCvarLookup;
    maxPhysicalPages: number;
    /** `CacheManager->IsCacheEnabled()` (VirtualShadowMapCacheManager.cpp:1195-1198). */
    cacheEnabled: boolean;
    /** `CVarCacheAllocateViaLRU` (default 1). */
    cacheAllocateViaLRU: boolean;
    /** `GVSMMaxPageAgeSinceLastRequest`. */
    maxPageAgeSinceLastRequest: number;
    /** `CVarVSMDeferredInvalidationBudget`. */
    deferredInvalidationBudget: number;
    /** `bUseClearedFlags = r.Shadow.Virtual.ForceFullPageClears == 0`. */
    useClearedFlags: boolean;
    /** `bUseHzbOcclusion` (`r.Shadow.Virtual.UseHZB`). */
    useHzbOcclusion: boolean;
    /** `HasSeparateDynamicHZB()` -> `UniformParameters.StaticHZBArrayIndex`. */
    staticHZBArrayIndex: number;
    /** `CVarShadowsVirtualForceFullHZBUpdate`. */
    forceFullHZBUpdate: boolean;
    /** `VirtualShadowMap.GlobalResolutionLodBias`. */
    globalResolutionLodBias: number;
}

/** Reads the CVar-derived config. */
export function createVirtualShadowMapArrayConfig(
    cvarValues: VirtualShadowMapCvarLookup,
    maxPhysicalPagesOverride?: number
): IVirtualShadowMapArrayConfig {
    const cacheEnabled = GetVirtualShadowMapCvarBool(cvarValues, "r.Shadow.Virtual.Cache");
    return {
        cvarValues,
        maxPhysicalPages:
            maxPhysicalPagesOverride ??
            Math.max(
                1,
                GetVirtualShadowMapCvarInt(cvarValues, "r.Shadow.Virtual.MaxPhysicalPages")
            ),
        cacheEnabled,
        // CVarCacheAllocateViaLRU has no entry in VirtualShadowMapSettings.ts; UE's default is 1.
        cacheAllocateViaLRU: true,
        maxPageAgeSinceLastRequest: GetVirtualShadowMapCvarInt(
            cvarValues,
            "r.Shadow.Virtual.Cache.MaxPageAgeSinceLastRequest"
        ),
        deferredInvalidationBudget: GetVirtualShadowMapCvarInt(
            cvarValues,
            "r.Shadow.Virtual.DeferredInvalidationBudget"
        ),
        // r.Shadow.Virtual.ForceFullPageClears has no entry in the settings table; its default is
        // 0, so the cleared-flags path (the efficient one) is active.
        useClearedFlags: true,
        useHzbOcclusion: GetVirtualShadowMapCvarBool(cvarValues, "r.Shadow.Virtual.UseHZB"),
        // VirtualShadowMapArray.cpp:975-984: separate dynamic HZB requires the cache and the CVar.
        staticHZBArrayIndex:
            cacheEnabled && GetVirtualShadowMapCvarBool(cvarValues, "r.Shadow.Virtual.DynamicHZB")
                ? 1
                : 0,
        // r.Shadow.Virtual.ForceFullHZBUpdate has no settings entry; default 0.
        forceFullHZBUpdate: false,
        globalResolutionLodBias: 0
    };
}

/** Inputs of one array frame. */
export interface IVirtualShadowMapArrayFrameInput {
    /** `Scene.GetFrameNumberRenderThread()`. */
    sceneFrameNumber: number;
    /** Main view (metric world; converted to UE units by the adapter). */
    view: IVirtualShadowMapFrameViewInput;
    /** One entry per configured light, in allocation order. */
    lights: readonly IVirtualShadowMapFrameLight[];
    /** Light mobility factor fed to `InterpolateResolutionBias`. */
    lightMobilityFactor?: number;
    /** Dependent-view identity (`PackedCullingViewId`). */
    dependentView?: VirtualShadowMapClipmapDependentView;
}

/** Everything the twin and the GPU layer need for one frame, produced by the array. */
export interface IVirtualShadowMapArrayFrameData {
    sceneFrameNumber: number;
    /** Page-marking view record (shared by the GPU kernel and the twin). */
    pageMarkingView: IVirtualShadowMapPageMarkingViewData;
    /** `ProjectionData` buffer content, exactly the bytes uploaded to the GPU. */
    projectionData: ArrayBuffer;
    /** Per-VSM-id packed entries (for focused assertions). */
    projectionDataBySlot: Map<number, ArrayBuffer>;
    /** Per-page dispatcher id list (`VirtualShadowMapIds` SRV), padded to `vsmIdsElementCount`. */
    virtualShadowMapIds: Uint32Array;
    /** Non-empty per-page dispatcher bins in dispatch order. */
    perPagePasses: IVirtualShadowMapPerPagePass[];
    /** Ids in the order the per-page dispatcher visits them (length = numFullShadowMaps). */
    perPageIds: Uint32Array;
    /** `PerViewData.DirectionalLightIds` (clipmap base ids). */
    directionalLightIds: Uint32Array;
    /** `FNextVirtualShadowMapData` indexed by previous VSM id. */
    nextData: IVsmNextVirtualShadowMapData[];
    numFullShadowMaps: number;
    numSinglePageShadowMaps: number;
    /** Per-light clipmap base id and level count (coverage instrumentation). */
    clipmaps: Array<{ lightId: number; baseVirtualShadowMapId: number; levelCount: number }>;
    /** Per-level `CornerOffset` in page space (coverage instrumentation for alignment jumps). */
    clipmapCornerOffsets: Array<readonly [number, number]>;
    /** True when the cache produced keep-page mappings this frame (`IsCacheDataAvailable`). */
    cacheDataAvailable: boolean;
    /**
     * Per-level inputs and outcome of the NextData validity decision, for the test's independent
     * recomputation of the UE predicate (VirtualShadowMapCacheManager.cpp:259-312).
     */
    nextDataAudit: Array<{
        virtualShadowMapId: number;
        absoluteLevel: number;
        levelRadius: number;
        cachedViewCenterZ: number;
        cachedViewRadiusZ: number;
        newViewCenterZ: number;
        newViewRadiusZ: number;
        wasRendered: boolean;
        flags: number;
    }>;
}

/** Per-level state the array has to remember between frames for NextData. */
interface IClipmapLevelPreviousState {
    pageSpaceLocationX: number;
    pageSpaceLocationY: number;
    viewCenterZ: number;
    viewRadiusZ: number;
    wpoThreshold: number;
}

/**
 * `FVirtualShadowMapArray` (minimal scope): persistent buffers, directional clipmaps and the
 * per-frame projection-data / id / NextData update.
 */
export class VirtualShadowMapArray {
    readonly layout: IVirtualShadowMapGpuLayout;
    readonly buffers: VirtualShadowMapGpuBuffers;
    readonly uniforms: IVirtualShadowMapGpuLayoutUniforms;
    readonly config: IVirtualShadowMapArrayConfig;

    readonly maxPhysicalPages: number;
    /**
     * `GetNumFullShadowMaps()`: the number of level virtual shadow maps (one per clipmap level,
     * UE allocates a contiguous id block per clipmap in `AllocateDirectional`).
     */
    readonly numFullShadowMaps: number;
    /** Number of directional lights; each owns one clipmap and one contiguous id block. */
    readonly numDirectionalLights: number;
    /** Clipmap levels per light, derived from the CVar snapshot (perspective path). */
    readonly levelsPerLight: number;
    readonly numSinglePageShadowMaps = 0;
    readonly numShadowMapSlots: number;

    sceneFrameNumber = 0;
    /** `FVirtualShadowMapArray::NextData`. */
    nextData: IVsmNextVirtualShadowMapData[] = [];

    /**
     * Element ranges of `dirtyPageFlags` the view marked on the CPU (the pages of its last full
     * page-depth render). The orchestrator uploads them at the start of the hzb stage — after
     * frame-setup's Clear(dirtyPageFlags) and before `SelectPagesForHZB` — and clears this to
     * null again. Set by `VirtualShadowMapView.markRenderedPagesDirty`.
     */
    pendingDirtyFlagsUpload: Array<{ start: number; count: number }> | null = null;

    private readonly m_options: IVirtualShadowMapArrayOptions;
    private readonly m_lightCacheEntries = new Map<string, VirtualShadowMapPerLightCacheEntry>();
    private readonly m_previousLevels = new Map<string, IClipmapLevelPreviousState>();
    private readonly m_cacheManagerShim: VirtualShadowMapClipmapCacheManager;
    private m_clipmaps: VirtualShadowMapClipmap[] = [];
    private m_clipmapBaseIds: number[] = [];
    private m_frameData: IVirtualShadowMapArrayFrameData | null = null;
    /**
     * Reusable CPU copy of the packed projection data (projectionDataElementCount * 4 bytes,
     * ~3 MB for the default 17-slot clipmap layout). Allocating it per frame churned
     * ~180 MB/s of JS heap (observed 2026-12-15: fps 60 -> 5 within a minute while idle); the
     * frame's slots are overwritten in place each buildFrame, and every consumer reads it
     * within the same frame (renderPageDepthsForFrame decodes from it synchronously).
     */
    private m_packedProjection: ArrayBuffer | null = null;
    /** Reusable per-frame upload scratch for `packNextVirtualShadowMapData` (131 KB per frame). */
    private m_nextMapScratch: Uint32Array | null = null;
    /** Reusable per-frame `vsmIds` upload array (33 KB per frame). */
    private m_vsmIdsScratch: Uint32Array | null = null;

    constructor(options: IVirtualShadowMapArrayOptions = {}) {
        this.m_options = options;
        const cvarValues = resolveVirtualShadowMapCvars(options.scalability, options.cvarOverrides);
        this.config = createVirtualShadowMapArrayConfig(cvarValues, options.maxPhysicalPages);
        this.numDirectionalLights = options.numFullShadowMaps ?? 1;
        if (this.numDirectionalLights <= 0) {
            throw new Error("VirtualShadowMapArray needs at least one directional light (clipmap)");
        }
        // LEVEL COUNT: perspective clipmaps use [FirstLevel, max(FirstLevel, LastLevel)]; the ortho
        // estimation that can raise FirstLevel is out of this step's scope and is rejected in
        // buildFrame when the constructed count differs.
        const firstLevel = GetVirtualShadowMapCvarInt(
            cvarValues,
            "r.Shadow.Virtual.Clipmap.FirstLevel"
        );
        const lastLevel = Math.max(
            firstLevel,
            GetVirtualShadowMapCvarInt(cvarValues, "r.Shadow.Virtual.Clipmap.LastLevel")
        );
        this.levelsPerLight = lastLevel - firstLevel + 1;
        this.numFullShadowMaps = this.numDirectionalLights * this.levelsPerLight;

        this.layout = createVirtualShadowMapGpuLayout({
            maxPhysicalPages: this.config.maxPhysicalPages,
            physicalPoolTextureWidth: options.physicalPoolTextureWidth,
            pageTableEntriesPerRow: options.pageTableEntriesPerRow,
            numFullShadowMaps: this.numFullShadowMaps
        });
        this.maxPhysicalPages = this.layout.maxPhysicalPages;
        this.numShadowMapSlots = this.layout.numShadowMapSlots;
        this.buffers = new VirtualShadowMapGpuBuffers(this.layout, {
            allocatePagePool: options.allocatePagePool !== false
        });
        this.uniforms = createVirtualShadowMapGpuLayoutUniforms(this.layout);
        this.uniforms.numSinglePageShadowMaps.value = this.numSinglePageShadowMaps;

        this.m_cacheManagerShim = {
            IsCacheEnabled: () => this.config.cacheEnabled,
            FindCreateLightCacheEntry: (
                lightId: number,
                uniqueViewKey: number,
                levelCount: number,
                shadowTypeId: number
            ) => this.findCreateLightCacheEntry(lightId, uniqueViewKey, levelCount, shadowTypeId)
        };
    }

    /** `GetMaxPhysicalPages()` after rounding to the pool row width. */
    getMaxPhysicalPages(): number {
        return this.maxPhysicalPages;
    }

    /** `GetNumShadowMaps()`. */
    getNumShadowMaps(): number {
        return this.numFullShadowMaps + this.numSinglePageShadowMaps;
    }

    /** `GetTotalAllocatedPhysicalPages()` (.cpp:1170-1175). */
    getTotalAllocatedPhysicalPages(): number {
        return 2 * this.maxPhysicalPages;
    }

    /** `CacheManager->IsCacheDataAvailable()` for the persistent-buffer model. */
    isCacheDataAvailable(): boolean {
        return this.config.cacheEnabled && this.sceneFrameNumber > 0;
    }

    /** The frame data of the last {@link buildFrame} (null before the first frame). */
    get frameData(): IVirtualShadowMapArrayFrameData | null {
        return this.m_frameData;
    }

    /** `FVirtualShadowMapArray::UpdateNextData` (.cpp:905-914). */
    updateNextData(prevVirtualShadowMapId: number, data: IVsmNextVirtualShadowMapData): void {
        if (prevVirtualShadowMapId >= this.nextData.length) {
            while (this.nextData.length <= prevVirtualShadowMapId) {
                this.nextData.push({
                    flags: 0,
                    nextVirtualShadowMapId: 0,
                    pageAddressOffset: [0, 0]
                });
            }
        }
        this.nextData[prevVirtualShadowMapId] = data;
    }

    /**
     * Rebuilds the clipmaps and the projection-data upload for one frame.
     *
     * UE order: `AllocateVirtualShadowMapIds` (ShadowSceneRenderer.cpp:645-676) allocates one
     * contiguous id block per clipmap, then the clipmap constructor computes the projection data,
     * then BeginMarkPages packs it and seeds `VirtualShadowMapIds`.
     */
    buildFrame(input: IVirtualShadowMapArrayFrameInput): IVirtualShadowMapArrayFrameData {
        if (input.lights.length !== this.numDirectionalLights) {
            throw new Error(
                `VirtualShadowMapArray was built for ${this.numDirectionalLights} lights but the ` +
                    `frame has ${input.lights.length}`
            );
        }
        this.sceneFrameNumber = input.sceneFrameNumber;

        const frameView = createVirtualShadowMapFrameViewMatrices(input.view);
        const viewMatrices = new ViewMatrices({
            ViewOrigin: frameView.viewOrigin,
            ViewRotationMatrix: input.view.worldToViewRotation,
            ProjectionMatrix: input.view.viewToClip,
            CameraToViewTarget: { X: 0, Y: 0, Z: 0 }
        });

        const clipmapConfig = VirtualShadowMapClipmapConfig.GetGlobal(this.config.cvarValues);
        // Belt and braces: the CVar snapshot already forces the receiver mask off (file header).
        clipmapConfig.bUseReceiverMask = false;
        if (this.m_options.clipmapConfigOverrides !== undefined) {
            Object.assign(clipmapConfig, this.m_options.clipmapConfigOverrides);
        }

        const dependentView: VirtualShadowMapClipmapDependentView = input.dependentView ?? {
            SceneRendererPrimaryViewId: 0,
            PersistentViewIdIndex: 0,
            ViewKey: 0
        };

        // Allocate one contiguous id block per clipmap, exactly like AllocateDirectional().
        this.m_clipmaps = [];
        this.m_clipmapBaseIds = [];
        let nextVirtualShadowMapId = VSM_MAX_SINGLE_PAGE_SHADOW_MAPS;
        const clipmaps: IVirtualShadowMapArrayFrameData["clipmaps"] = [];
        for (const light of input.lights) {
            const lightSceneInfo: VirtualShadowMapClipmapLightSceneInfo = {
                LightDirection: light.direction,
                VSMResolutionLodBias: light.vsmResolutionLodBias,
                SourceRadius: light.sourceRadius,
                VSMTexelDitherScale: light.vsmTexelDitherScale,
                LightId: light.lightId
            };
            const clipmap = new VirtualShadowMapClipmap(
                this.m_cacheManagerShim,
                lightSceneInfo,
                viewMatrices,
                {
                    X: input.view.viewRectSize[0],
                    Y: input.view.viewRectSize[1]
                },
                dependentView,
                input.lightMobilityFactor ?? 0,
                clipmapConfig,
                this.config.cvarValues
            );
            this.m_clipmaps.push(clipmap);
            this.m_clipmapBaseIds.push(nextVirtualShadowMapId);
            if (clipmap.GetLevelCount() !== this.levelsPerLight) {
                throw new Error(
                    `Clipmap level count ${clipmap.GetLevelCount()} differs from the layout's ` +
                        `${this.levelsPerLight}; the ortho level estimation is out of scope and the ` +
                        `persistent buffers would need a resize`
                );
            }
            clipmaps.push({
                lightId: light.lightId,
                baseVirtualShadowMapId: nextVirtualShadowMapId,
                levelCount: clipmap.GetLevelCount()
            });
            nextVirtualShadowMapId += clipmap.GetLevelCount();
        }

        // ProjectionData scatter upload + NextData (see the file header for the NextData decision).
        // The packed CPU buffer is reused across frames (see m_packedProjection): a fresh
        // 3 MB ArrayBuffer per frame was ~180 MB/s of heap churn.
        const packedProjectionBytes = this.layout.projectionDataElementCount * 4;
        if (
            this.m_packedProjection === null ||
            this.m_packedProjection.byteLength !== packedProjectionBytes
        ) {
            this.m_packedProjection = new ArrayBuffer(packedProjectionBytes);
        }
        const packedProjection = this.m_packedProjection;
        const packedBytes = new Uint8Array(packedProjection);
        const projectionDataBySlot = new Map<number, ArrayBuffer>();
        const nextData: IVsmNextVirtualShadowMapData[] = [];
        const clipmapCornerOffsets: Array<readonly [number, number]> = [];
        const nextDataAudit: IVirtualShadowMapArrayFrameData["nextDataAudit"] = [];
        const builder = new VirtualShadowMapPerPageBinBuilder();

        for (let lightIndex = 0; lightIndex < this.m_clipmaps.length; ++lightIndex) {
            const clipmap = this.m_clipmaps[lightIndex];
            const baseId = this.m_clipmapBaseIds[lightIndex];
            const perLightEntry = clipmap.PerLightCacheEntry!;
            const levelCount = clipmap.GetLevelCount();
            for (let levelIndex = 0; levelIndex < levelCount; ++levelIndex) {
                const virtualShadowMapId = baseId + levelIndex;
                const entry = perLightEntry.ShadowMapEntries[levelIndex];
                const projection = clipmap.GetProjectionShaderData(levelIndex);
                if (projection === null) {
                    throw new Error(
                        `Clipmap level ${levelIndex} of light ${input.lights[lightIndex].lightId} ` +
                            `has no projection data`
                    );
                }
                const packed = packVirtualShadowMapProjectionShaderData(projection);
                projectionDataBySlot.set(virtualShadowMapId, packed);
                packedBytes.set(new Uint8Array(packed), virtualShadowMapId * packed.byteLength);
                builder.add(virtualShadowMapId, projection.MinMipLevel);

                // NextData for the *same* id in the previous frame (ids are stable per light level).
                const levelKey = `${input.lights[lightIndex].lightId}:${levelIndex}`;
                const previous = this.m_previousLevels.get(levelKey);
                const pageOffset = clipmap.LevelData[levelIndex].CornerOffset;
                const currentPageX = pageOffset.X * VSM_CLIPMAP_PAGE_OFFSET_SCALE;
                const currentPageY = pageOffset.Y * VSM_CLIPMAP_PAGE_OFFSET_SCALE;
                clipmapCornerOffsets.push([pageOffset.X, pageOffset.Y]);

                // FVirtualShadowMapCacheEntry::UpdateClipmapLevel validity predicate
                // (VirtualShadowMapCacheManager.cpp:259-312), line by line:
                //   bCacheValid = (PerLightEntry.RenderedFrameNumber >= 0)
                //   bCacheValid &= (ViewRadiusZ == Clipmap.ViewRadiusZ)
                //   DeltaZ = |ViewCenterZ - Clipmap.ViewCenterZ|
                //   if ((DeltaZ + LevelRadius) > 0.9 * Clipmap.ViewRadiusZ) bCacheValid = false
                //   (WPO threshold check, cvar-gated)
                // The ported clipmap updates the entry only when invalid, so after construction
                // `entry` holds the cached values when valid and the new values when invalid;
                // `previous` is the cached state this frame's construction compared against.
                const cachedViewCenterZ =
                    previous !== undefined ? previous.viewCenterZ : entry.ViewCenterZ;
                const cachedViewRadiusZ =
                    previous !== undefined ? previous.viewRadiusZ : entry.ViewRadiusZ;
                const cachedWpoThreshold =
                    previous !== undefined
                        ? previous.wpoThreshold
                        : entry.WPODistanceDisableThresholdSquared;
                const cachedPageX =
                    previous !== undefined ? previous.pageSpaceLocationX : currentPageX;
                const cachedPageY =
                    previous !== undefined ? previous.pageSpaceLocationY : currentPageY;
                const absoluteLevel = clipmap.GetClipmapLevel(levelIndex);
                const levelRadius = GetLevelRadius(absoluteLevel);
                const wasRendered = perLightEntry.RenderedFrameNumber >= 0;
                let bCacheValid = wasRendered && previous !== undefined;
                bCacheValid = bCacheValid && entry.ViewRadiusZ === cachedViewRadiusZ;
                if (bCacheValid) {
                    const DeltaZ = Math.abs(entry.ViewCenterZ - cachedViewCenterZ);
                    const guardBand = 0.9 * cachedViewRadiusZ;
                    const limit =
                        this.m_options.nextDataMutation === "dropLevelRadius"
                            ? guardBand
                            : guardBand - levelRadius;
                    // "zeroGuardBand" reproduces `(DeltaZ + LevelRadius) > 0`: LevelRadius > 0, so
                    // the UE inequality holds for every rendered level.
                    if (this.m_options.nextDataMutation === "zeroGuardBand" || DeltaZ > limit) {
                        bCacheValid = false;
                    }
                }
                const wpoInvalidates =
                    GetVirtualShadowMapCvarBool(
                        this.config.cvarValues,
                        "r.Shadow.Virtual.Clipmap.WPODisableDistance.InvalidateOnScaleChange"
                    ) && entry.WPODistanceDisableThresholdSquared !== cachedWpoThreshold;
                if (bCacheValid && wpoInvalidates) {
                    bCacheValid = false;
                }
                const kept = bCacheValid;
                if (kept) {
                    this.updateNextData(virtualShadowMapId, {
                        flags: VSM_NEXT_FLAG_KEEP_PAGE | VSM_NEXT_FLAG_ID_VALID,
                        // UpdateUnreferencedCacheEntries (CacheManager.cpp:1368-1371): every kept
                        // entry carries the new block base + index; ids are stable per light/level
                        // in this phase, so it is this level's own id.
                        nextVirtualShadowMapId: virtualShadowMapId,
                        pageAddressOffset: [
                            ((currentPageX - cachedPageX) | 0) >>> 0,
                            ((currentPageY - cachedPageY) | 0) >>> 0
                        ]
                    });
                } else {
                    this.updateNextData(virtualShadowMapId, {
                        flags: 0,
                        nextVirtualShadowMapId: 0,
                        pageAddressOffset: [0, 0]
                    });
                }
                nextData[virtualShadowMapId] = this.nextData[virtualShadowMapId];
                nextDataAudit.push({
                    virtualShadowMapId,
                    absoluteLevel,
                    levelRadius,
                    cachedViewCenterZ,
                    cachedViewRadiusZ,
                    newViewCenterZ: entry.ViewCenterZ,
                    newViewRadiusZ: entry.ViewRadiusZ,
                    wasRendered,
                    flags: this.nextData[virtualShadowMapId].flags
                });
                this.m_previousLevels.set(levelKey, {
                    pageSpaceLocationX: currentPageX,
                    pageSpaceLocationY: currentPageY,
                    viewCenterZ: entry.ViewCenterZ,
                    viewRadiusZ: entry.ViewRadiusZ,
                    wpoThreshold: entry.WPODistanceDisableThresholdSquared
                });
            }
        }
        // NextData is indexed by the previous id; ids below the single-page boundary (8192) are
        // gaps. They stay `undefined`: `packNextVirtualShadowMapData` leaves the zeroed packed
        // slots untouched for them, which is byte-identical to the old
        // `{ flags: 0, nextVirtualShadowMapId: 0, pageAddressOffset: [0, 0] }` gap entries — but
        // filling ~8200 gap objects per frame was ~400 KB/frame (~20 MB/s) of JS heap churn
        // (measured 2026-12-15, the last remaining per-frame allocation in the VSM path).

        const perPage: IVirtualShadowMapPerPageDispatch = builder.build();
        // Reused scratch: a fresh 33 KB (vsmIds) + 131 KB (nextMap) typed array per frame was
        // ~10 MB/s of JS heap churn (measured 2026-12-15).
        if (
            this.m_vsmIdsScratch === null ||
            this.m_vsmIdsScratch.length !== this.layout.vsmIdsElementCount
        ) {
            this.m_vsmIdsScratch = new Uint32Array(this.layout.vsmIdsElementCount);
        }
        const virtualShadowMapIds = this.m_vsmIdsScratch;
        virtualShadowMapIds.fill(0);
        virtualShadowMapIds.set(perPage.ids);
        const directionalLightIds = new Uint32Array(this.m_clipmapBaseIds.length);
        directionalLightIds.set(this.m_clipmapBaseIds.map(id => id >>> 0));

        const pageMarkingView = createVirtualShadowMapPageMarkingViewData(input.view, {
            cvarValues: this.config.cvarValues,
            globalResolutionLodBias: this.config.globalResolutionLodBias
        });

        const frameData: IVirtualShadowMapArrayFrameData = {
            sceneFrameNumber: this.sceneFrameNumber,
            pageMarkingView,
            projectionData: packedProjection,
            projectionDataBySlot,
            virtualShadowMapIds,
            perPagePasses: perPage.passes,
            perPageIds: perPage.ids,
            directionalLightIds,
            nextData,
            numFullShadowMaps: this.numFullShadowMaps,
            numSinglePageShadowMaps: this.numSinglePageShadowMaps,
            clipmaps,
            clipmapCornerOffsets,
            cacheDataAvailable: this.isCacheDataAvailable(),
            nextDataAudit
        };
        this.m_frameData = frameData;
        return frameData;
    }

    /**
     * Uploads the frame's projection data and id lists into the persistent GPU buffers.
     * With a `renderer` the changed slots are flushed explicitly (ranged `queue.writeBuffer` per
     * projection slot, see `VirtualShadowMapGpuBuffers.flush`); without one the buffers are only
     * marked dirty for the CPU-twin / deferred paths.
     */
    uploadFrame(frame: IVirtualShadowMapArrayFrameData, renderer?: unknown): void {
        for (const [slot, packed] of frame.projectionDataBySlot) {
            this.buffers.seedProjectionData(slot, packed, renderer);
        }
        this.buffers.seed("vsmIds", frame.virtualShadowMapIds, 0, renderer);
        if (
            this.m_nextMapScratch === null ||
            this.m_nextMapScratch.length !== this.layout.nextMapElementCount
        ) {
            this.m_nextMapScratch = new Uint32Array(this.layout.nextMapElementCount);
        }
        this.buffers.seed(
            "nextMap",
            packNextVirtualShadowMapData(frame.nextData, this.layout, this.m_nextMapScratch),
            0,
            renderer
        );
    }

    /**
     * `FVirtualShadowMapPerLightCacheEntry::MarkRendered` (VirtualShadowMapCacheManager.h:121):
     * called once the frame's shadow rendering is done, i.e. at the end of the orchestrator's
     * frame.
     */
    markFrameRendered(): void {
        for (const clipmap of this.m_clipmaps) {
            if (clipmap.PerLightCacheEntry !== null) {
                clipmap.PerLightCacheEntry.RenderedFrameNumber = this.sceneFrameNumber;
            }
        }
    }

    private findCreateLightCacheEntry(
        lightId: number,
        uniqueViewKey: number,
        levelCount: number,
        shadowTypeId: number
    ): VirtualShadowMapPerLightCacheEntry {
        const key = `${lightId}:${uniqueViewKey}:${shadowTypeId}`;
        const existing = this.m_lightCacheEntries.get(key);
        if (existing !== undefined && existing.ShadowMapEntries.length === levelCount) {
            return existing;
        }
        // VirtualShadowMapCacheManager.cpp:1246-1305: a level-count change recreates the entry.
        const created = new VirtualShadowMapPerLightCacheEntry(levelCount);
        this.m_lightCacheEntries.set(key, created);
        return created;
    }
}

/** Packs `FNextVirtualShadowMapData` for the GPU (`structured buffer`, 4 u32 per entry). */
export function packNextVirtualShadowMapData(
    nextData: readonly IVsmNextVirtualShadowMapData[],
    layout: IVirtualShadowMapGpuLayout,
    target?: Uint32Array
): Uint32Array {
    const packed =
        target !== undefined && target.length === layout.nextMapElementCount
            ? target
            : new Uint32Array(layout.nextMapElementCount);
    if (packed === target) packed.fill(0);
    for (let id = 0; id < nextData.length && id * 4 < packed.length; ++id) {
        const entry = nextData[id];
        if (entry === undefined) continue;
        packed[id * 4] = entry.flags >>> 0;
        packed[id * 4 + 1] = entry.nextVirtualShadowMapId >>> 0;
        packed[id * 4 + 2] = entry.pageAddressOffset[0] >>> 0;
        packed[id * 4 + 3] = entry.pageAddressOffset[1] >>> 0;
    }
    return packed;
}
