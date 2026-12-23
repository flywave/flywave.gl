/* Copyright (C) 2026 flywave.gl contributors */

import type { ExampleConfig } from "../common";
import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "Nanite HLOD Forest (2000 trees)",
    titleZh: "Nanite HLOD 森林（2000 株）",
    description:
        "End-to-end flywave-hlod pipeline: 2000 high-poly trees published as L0 Nanite " +
        "instances, with per-level visibility and Nanite cut-report readouts.",
    descriptionZh:
        "flywave-hlod 端到端管线：2000 株高模树发布为 L0 Nanite 实例，面板实时显示逐层可见瓦片与 Nanite 割集读数。",
    thumbnail,
    code: "rendering-effects",
    order: 17,
    level: "advanced",
    tags: ["hlod", "nanite", "lod", "vegetation"],
    apis: ["MapView.loadHlod", "HlodSystem"],
    concerns: ["U26"],
    internal: true
};

export default config;
