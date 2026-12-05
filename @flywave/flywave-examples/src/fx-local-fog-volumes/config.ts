/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "Local Fog Volumes",
    titleZh: "局部雾体（UE 移植）",
    description:
        "Standalone test bed for the UE ALocalFogVolume port: one bounded fog volume over the DEM terrain, " +
        "declared in the page theme so a reload keeps it, with every UE parameter on its own GUI. " +
        "No clouds, no height fog — every pixel difference comes from the local volume.",
    descriptionZh:
        "UE ALocalFogVolume 移植的独立测试页：DEM 地形上放一个有界雾体，直接写在页面主题里（刷新保留），" +
        "全部 UE 参数独立 GUI。没有云、没有全局高度雾——画面上每一处差异都只来自局部雾体。",
    thumbnail,
    code: "rendering-effects",
    order: 99,
    level: "advanced",
    tags: ["atmosphere", "fog", "local-fog-volume", "unreal"],
    apis: ["theme.atmosphere.localFogVolumes"],
    dataPolicy: "open-data",
    // Standalone verification/demo page driven from the local fog volume work.
    internal: true
};

export default config;
