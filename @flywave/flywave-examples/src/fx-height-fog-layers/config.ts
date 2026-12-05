/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";
import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "Height Fog Layers (UE)",
    titleZh: "双层高度雾（UE 移植）",
    description:
        "Standalone test bed for the second line integral of the UnrealEngine ExponentialHeightFog port " +
        "(UE SecondFogData): two exponential height fogs with their own density and falloff, summed before " +
        "the ray length. A dense ground layer under a thinner, higher haze, each on its own GUI. " +
        "No clouds, no local fog volumes — each pixel difference comes from the fog layers alone.",
    descriptionZh:
        "UnrealEngine ExponentialHeightFog 移植中第二条线积分（UE SecondFogData）的独立测试页：" +
        "两层各自独立密度/衰减的指数高度雾，线积分相加后再乘射线长度——贴地浓雾加更高更薄的一层霾，各自独立 GUI。" +
        "没有云、没有局部雾体——画面上每一处差异都只来自雾层。",
    thumbnail,
    code: "rendering-effects",
    order: 99,
    level: "advanced",
    tags: ["atmosphere", "fog", "height-fog", "unreal"],
    apis: ["theme.atmosphere.heightFog.secondFog"],
    dataPolicy: "open-data",
    // Standalone verification/demo page driven from the second fog layer work.
    internal: true
};

export default config;
