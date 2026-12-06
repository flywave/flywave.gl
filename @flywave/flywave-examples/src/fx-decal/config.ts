/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "Projected Decals",
    titleZh: "投影贴花",
    description:
        "Deferred projected decals (UE DeferredDecal route A): box-projected 'sticker' decals composited over the lit scene, with depth-buffer occlusion (a decal behind a pillar stays hidden), per-decal tint/opacity/emissive, view-distance fade and live add/remove through the public MapView.addDecal/removeDecal API.",
    descriptionZh:
        "延迟投影贴花（UE DeferredDecal 路线 A）：盒投影的贴纸级贴花合成在光照场景上，深度缓冲遮挡（柱子后面的贴花不显示）、逐张贴花的 tint/透明度/发光、视距淡出，增删走公共 MapView.addDecal/removeDecal API。",
    thumbnail,
    code: "rendering-effects",
    order: 10,
    level: "intermediate",
    tags: ["post-effects", "decal", "gui"],
    apis: [
        "MapView.addDecal",
        "MapView.removeDecal",
        "postEffects.decals.enabled",
        "IDecalDef.opacity",
        "IDecalDef.emissive",
        "IDecalDef.fadeStart/fadeEnd"
    ],
    features: ["Decal projection (box)", "Depth occlusion", "Multi-slot blending", "Distance fade"]
};

export default config;
