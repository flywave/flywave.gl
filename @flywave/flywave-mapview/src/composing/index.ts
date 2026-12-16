/* Copyright (C) 2025 flywave.gl contributors */

export { type IPassManager } from "./IPassManager";
export {
    type IMapAntialiasSettings,
    type IMapRenderingManager,
    MapRenderingManager,
    MSAASampling,
    type ICustomEffect,
    type IReflectiveObjectHandle,
    type IReflectiveParams
} from "./MapRenderingManager";
export { ViewRenderManager } from "./vrm";
export { type IDecalDef, type IDecalWorldFrame } from "./vrm";
export {
    PipelineWatch,
    installPipelineWatch,
    type IPipelineWatchEvent,
    type IPipelineWatchOptions,
    type IPipelineWatchReport,
    type PipelineWatchEventKind
} from "./PipelineWatch";
export { createSurfaceMaterial, REFLECTION_PRESETS, type ReflectionPresetName } from "./reflective";
export * from "./nanite";
export { createVirtualShadowMapDirectionalDebugNode } from "./vsm/sampling/VirtualShadowMapSamplingNode";
export type {
    IVirtualShadowMapSamplingFrameUniforms,
    IVirtualShadowMapSamplingNodeResources
} from "./vsm/sampling/VirtualShadowMapSamplingNode";
export {
    calcBiasedAbsoluteClipmapLevelForSampling,
    calcDistanceToClipmapOriginSquared,
    computeVirtualShadowMapOptimalSlopeBias,
    getViewToShadowTranslation,
    sampleVirtualShadowMapClipmap,
    VSM_PSD_OFFSET_CLIPMAP_LEVEL_PACKED,
    VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV,
    vsmProjectionFloat,
    vsmProjectionInt,
    vsmProjectionMulRowVector
} from "./vsm/sampling/VirtualShadowMapSamplingProjection";
export { VSM_PACKED_CLIP_LEVEL_BIAS } from "./vsm/VirtualShadowMapDefinitions";
