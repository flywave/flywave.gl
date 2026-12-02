/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "Nanite Runtime (Forest)",
    titleZh: "Nanite 运行时（森林）",
    description:
        "Instances one real tree asset (built with flywave-nanite) as a 500-tree clustered forest through the engine runtime: AssetManager-backed loading, root-page-first streaming, CPU instance culling, GPU cluster cut and per-material indirect drawing.",
    descriptionZh:
        "把一棵真实树木资产（flywave-nanite 构建）实例化成 500 棵随机成簇的森林，经引擎运行时渲染：AssetManager 加载缓存、根页先画、CPU 实例剔除、GPU 簇级割与逐材质间接绘制。",
    thumbnail,
    code: "rendering-effects",
    order: 15,
    level: "advanced",
    tags: ["nanite", "virtual-geometry", "lod", "diagnostic"],
    apis: ["NaniteLoader", "NaniteMesh"],
    concerns: ["U26"],
    internal: true
};

export default config;
