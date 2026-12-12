/* Copyright (C) 2025 flywave.gl contributors */

export { ViewRenderManager } from "./ViewRenderManager";
export type { IViewRenderManager, IViewRenderConfig, AntialiasingMode } from "./ViewRenderTypes";
export type {
    IBloomConfig,
    IVignetteConfig,
    ILensFlareConfig,
    IFSRConfig,
    IDynamicResolutionConfig
} from "./ViewRenderTypes";
export {
    DYNAMIC_RESOLUTION_DEFAULTS,
    DynamicResolutionHeuristic,
    type IDynamicResolutionSettings
} from "./effects/fsr/DynamicResolution";
export type { IFogLightDef, IFogLightConfig } from "./ViewRenderTypes";
export type { IDecalDef, IDecalsConfig, IDecalWorldFrame } from "./ViewRenderTypes";
export { DECAL_MAX_CAPACITY, decalCapacityFor } from "./effects/decal";
export type { IDecalUniforms } from "./effects/decal";
export type { ISSAOConfig } from "./ViewRenderTypes";
export type { ISharpenConfig } from "./ViewRenderTypes";
export type { IScreenSpaceShadowConfig } from "./ViewRenderTypes";
export { FOG_LIGHT_CAPACITY } from "./effects/fogLight";
export type { IFogLightUniforms } from "./effects/fogLight";
