/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";
import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "HLOD (Auto-Tiled Forest)",
    titleZh: "HLOD（自动划分森林）",
    description:
        "World-Cartesian HLOD manifest produced by flywave-hlod: automatic L0/L1 tiles, mesh-simplified GLB and Nanite proxies, rendered as RTE scene-root content (no MapAnchor).",
    descriptionZh:
        "flywave-hlod 生成的世界笛卡尔 HLOD：自动划分 L0/L1 tile、简化 GLB 与 Nanite 代理，以 RTE sceneRoot 内容渲染（不走 MapAnchor）。",
    thumbnail,
    code: "rendering-effects",
    order: 16,
    level: "advanced",
    tags: ["hlod", "nanite", "lod", "vegetation"],
    apis: ["MapView.loadHlod", "HlodSystem"],
    concerns: ["U26"],
    internal: true
};

export default config;
