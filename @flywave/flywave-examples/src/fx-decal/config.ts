/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "Projected Decals",
    titleZh: "投影贴花",
    description:
        "Deferred projected decals (UE DeferredDecal route A): box-projected 'sticker' decals composited over the lit scene, on a flat plaza and draped over the natural terrain — with depth-buffer occlusion (a decal behind a pillar stays hidden), stacking order, per-decal tint/opacity/emissive, view-distance fade, live add/remove through the public MapView.addDecal/removeDecal API, and terrain boxes derived from the elevation data.",
    descriptionZh:
        "延迟投影贴花（UE DeferredDecal 路线 A）：盒投影的贴纸级贴花合成在光照场景上，既贴平面广场也贴合真实地形起伏——深度缓冲遮挡（柱子后面的贴花不显示）、叠放顺序、逐张贴花的 tint/透明度/发光、视距淡出，增删走公共 MapView.addDecal/removeDecal API，地形贴花的盒深由高程数据推导。",
    thumbnail,
    code: "rendering-effects",
    order: 10,
    level: "intermediate",
    tags: ["post-effects", "decal", "terrain", "gui"],
    apis: [
        "MapView.addDecal",
        "MapView.removeDecal",
        "postEffects.decals.enabled",
        "IDecalDef.opacity",
        "IDecalDef.emissive",
        "IDecalDef.yaw",
        "IDecalDef.fadeStart/fadeEnd",
        "MapView.elevationProvider"
    ],
    features: [
        "Decal projection (box)",
        "Terrain conforming",
        "Depth occlusion",
        "Multi-decal stacking",
        "Distance fade"
    ]
};

export default config;
