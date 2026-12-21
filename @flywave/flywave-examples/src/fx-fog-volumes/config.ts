/* Copyright (C) 2026 flywave.gl contributors */

import type { ExampleConfig } from "../common";
import thumbnail from "../fx-height-fog-layers/thumbnail.png";

const config: ExampleConfig = {
    title: "Fog Volumes (arbitrary shapes)",
    titleZh: "声明式雾体（任意形状边界）",
    description:
        "Declarative fog volumes injected into the froxel grid, the flywave equivalent of " +
        "Unreal Engine MD_Volume meshes. A concave park polygon with invert fills the area " +
        "OUTSIDE the park with fog; a sphere and an oriented box show the other shape modes. " +
        "This is the engine's standard Volume-domain box plus a material mask, expressed as " +
        "theme data instead of a material graph.",
    descriptionZh:
        "将声明式雾体注入 froxel 网格，对应 UE 的 MD_Volume 网格体素化。凹多边形园区开启 invert 后，" +
        "雾填充园区之外；球与有向盒演示其余形状。等价于 UE 的 Volume 域大盒加遮罩材质，但用主题数据声明。",
    thumbnail,
    code: "rendering-effects",
    order: 101,
    level: "advanced",
    tags: ["atmosphere", "fog", "volumetric-fog", "polygon", "unreal", "webgpu"],
    apis: ["theme.atmosphere.fogVolumes", "theme.atmosphere.volumetricFog.fogVolumes"],
    dataPolicy: "open-data"
};

export default config;
