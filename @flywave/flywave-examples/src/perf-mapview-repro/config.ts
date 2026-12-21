/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";
import thumbnail from "../fx-clouds/thumbnail.png";

const config: ExampleConfig = {
    title: "MapView Performance Repro",
    titleZh: "MapView 性能复现",
    description:
        "Minimal MapView performance harness. Toggle clouds / aerial perspective / terrain / shadows / " +
        "3D Tiles (repeatable tilesetUrl) via URL query at creation time, reload for each combination, " +
        "and read FPS / renderer info through window.__repro. wind=0 zeroes cloud drift for " +
        "time-independent captures. AA is fixed to TAA (aa=none triggers the zero-member struct defect).",
    descriptionZh:
        "最小 MapView 性能复现页。通过 URL query 在创建期开关云 / 空气透视 / 地形 / 阴影 / 三维瓦片" +
        "（可重复的 tilesetUrl），每种组合整页 reload，通过 window.__repro 读取帧率与渲染统计。" +
        "wind=0 冻结云漂移。AA 固定 TAA（aa=none 会触发零成员结构体缺陷）。",
    code: "perf-mapview-repro",
    order: 99,
    level: "advanced",
    tags: ["performance", "mapview", "clouds", "atmosphere", "terrain", "shadows", "3dtiles"],
    apis: [
        "MapView",
        "DEMTerrainSource",
        "CustomTileProvider",
        "ellipsoidProjection",
        "TileRenderDataSource"
    ],
    concerns: ["U23", "U24"],
    dataPolicy: "open-data",
    internal: true,
    thumbnail
};

export default config;
