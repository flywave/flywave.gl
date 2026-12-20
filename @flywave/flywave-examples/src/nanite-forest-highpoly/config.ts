/* Copyright (C) 2026 flywave.gl contributors */

import type { ExampleConfig } from "../common";
import thumbnail from "./thumbnail.png";

export const config: ExampleConfig = {
    title: "Nanite Forest High-Poly (800 fir trees)",
    titleZh: "Nanite 高模森林对比（800 棵冷杉）",
    description:
        "Fair 800-instance A/B bench on one 157k-triangle 1.3 m fir scaled 8x, " +
        "viewed from 200 m: only the ?mode arm loads assets, GLB and Nanite arms " +
        "share the cutout material chain, shadows switch for real, and frame times " +
        "plus rasterized triangles are read back live. HLOD is pending a high-poly proxy.",
    descriptionZh:
        "同一株 15.7 万三角、1.3 米高的冷杉放大 8 倍、800 实例、200 米机位的公平 A/B：" +
        "?mode 只加载被选中的臂，GLB 与 Nanite 臂共用 cutout 材质链，阴影真实开关，" +
        "面板实时回读帧时间与光栅三角形；HLOD 臂明确标注等待高模代理。",
    thumbnail,
    code: "rendering-effects",
    order: 18,
    level: "advanced",
    tags: ["nanite", "hlod", "instancing", "vegetation", "benchmark", "highpoly"],
    apis: ["NaniteLoader", "MapView.mapRenderingManager", "InstancedMesh", "patchTheme"],
    dataPolicy: "offline",
    internal: true
};
