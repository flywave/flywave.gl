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
