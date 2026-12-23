/* Copyright (C) 2026 flywave.gl contributors */

import type { ExampleConfig } from "../common";
import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "Nanite HLOD Forest (2000 trees)",
    titleZh: "Nanite HLOD 森林（2000 株）",
    description:
        "End-to-end flywave-hlod pipeline: 2000 high-poly trees published as Nanite instances " +
        "plus HLOD cards. Default loads the hybrid impostor build " +
        "(?manifest=http://127.0.0.1/植被/nanite-hlod-forest/published-impostor/hlod.manifest.json); " +
        "?manifest=http://127.0.0.1/植被/nanite-hlod-forest/published/hlod.manifest.json loads " +
        "the Nanite-only build; " +
        "?manifest=http://127.0.0.1/植被/nanite-hlod-forest/published-billboard/hlod.manifest.json " +
        "loads the UE 5.9 SpeedTree billboard build; " +
        "?manifest=http://127.0.0.1/植被/nanite-hlod-forest/published-tradbb/hlod.manifest.json" +
        " loads the UE 5.9 traditional-billboards build.",
    descriptionZh:
        "flywave-hlod 端到端管线：2000 株高模树发布为 Nanite 实例 + HLOD 卡片。默认加载 impostor 混合产物（?manifest=http://127.0.0.1/植被/nanite-hlod-forest/published-impostor/hlod.manifest.json）；仅 Nanite 对照为 ?manifest=http://127.0.0.1/植被/nanite-hlod-forest/published/hlod.manifest.json；UE 5.9 SpeedTree billboard 产物为 ?manifest=http://127.0.0.1/植被/nanite-hlod-forest/published-billboard/hlod.manifest.json；UE 5.9 traditional-billboards 产物为 ?manifest=http://127.0.0.1/植被/nanite-hlod-forest/published-tradbb/hlod.manifest.json。面板实时显示逐层可见瓦片与 Nanite 割集读数。",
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
