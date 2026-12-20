/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";
import thumbnail from "./thumbnail.png";

export const config: ExampleConfig = {
    title: "Nanite Forest Benchmark (3000 trees)",
    titleZh: "Nanite 森林对比测试（3000 棵）",
    description:
        "Same 3000 deterministic tree transforms rendered as GLB InstancedMesh, shared-asset Nanite instances and a two-level HLOD dataset. Toggle modes and shadows at runtime.",
    descriptionZh:
        "同一份 3000 棵树确定性变换，分别以 GLB InstancedMesh、共享 Nanite 资产实例和两级 HLOD 数据渲染；运行时可切换模式和阴影。",
    thumbnail,
    code: "rendering-effects",
    order: 17,
    level: "advanced",
    tags: ["nanite", "hlod", "instancing", "vegetation", "benchmark"],
    apis: ["NaniteLoader", "MapView.loadHlod", "InstancedMesh"],
    dataPolicy: "offline",
    internal: true
};
