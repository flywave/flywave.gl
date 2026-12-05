/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";
import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "Contact Shadow (UE)",
    titleZh: "接触阴影（UE 移植）",
    description:
        "Standalone test bed for the UnrealEngine CastScreenSpaceShadowRay port: the SSAO probe range " +
        "(sphere on slab, slat walls, box city, colonnade) with one sun ray traced per pixel, " +
        "every UE parameter on its own GUI, cascaded shadow maps on for comparison. " +
        "No clouds, no fog, no SSAO — each pixel difference comes from the contact shadow alone.",
    descriptionZh:
        "UnrealEngine CastScreenSpaceShadowRay 移植的独立测试页：SSAO 探针场（球压平板、板条墙、方块城、柱廊），" +
        "每像素朝太阳追踪一条射线，全部 UE 参数独立 GUI，级联阴影贴图同时开启以便对照。" +
        "没有云、没有雾、没有 SSAO——画面上每一处差异都只来自接触阴影。",
    thumbnail,
    code: "rendering-effects",
    order: 99,
    level: "advanced",
    tags: ["post-effects", "shadow", "contact-shadow", "screen-space", "unreal"],
    apis: ["postEffects.screenSpaceShadow"],
    dataPolicy: "open-data",
    // Standalone verification/demo page driven from the contact shadow work.
    internal: true
};

export default config;
