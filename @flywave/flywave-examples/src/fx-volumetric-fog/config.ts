/* Copyright (C) 2026 flywave.gl contributors */

import type { ExampleConfig } from "../common";
import thumbnail from "../fx-height-fog-layers/thumbnail.png";

const config: ExampleConfig = {
    title: "Volumetric Fog (UE 5.8.4)",
    titleZh: "体积雾（UE 5.8.4）",
    description:
        "UnrealEngine's froxel volumetric fog wired into the analytic exponential height fog: " +
        "a GPU-integrated 3D grid lit by the sun and the sky, replacing the analytic fog over " +
        "its coverage. Toggle it against the height-fog-only picture, change the forward " +
        "scattering lobe, and watch the grid resolution switch.",
    descriptionZh:
        "将 UnrealEngine 的 froxel 体积雾接入解析指数高度雾：GPU 积分的三维网格由太阳与天空照明，" +
        "在覆盖范围内替代解析雾。可与纯高度雾一键 A/B，调节前向散射相位与网格精度。",
    thumbnail,
    code: "rendering-effects",
    order: 100,
    level: "advanced",
    tags: ["atmosphere", "fog", "volumetric-fog", "unreal", "webgpu"],
    apis: ["theme.atmosphere.volumetricFog"],
    dataPolicy: "open-data"
};

export default config;
