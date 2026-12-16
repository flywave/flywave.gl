/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "FSR Rail Stability",
    titleZh: "FSR 细轨稳定性",
    description:
        "The yard's real OSM station tracks (same GeoJSON and same 260 m / 45° view as the 货场孪生 railway-track story) rendered as ballast, sleepers and sub-pixel rail heads: a switch between none / taa / smaa / fsr, a fixed ratio and UE's dynamic resolution, with the scene-pass size and GPU cost read out — the content that makes an upscaler's thin-line stability visible.",
    descriptionZh:
        "用货场孪生 railway-track story 的同一份站场股道数据与同一机位（260 m / 45°）渲染道砟、轨枕与亚像素钢轨：可在 none / taa / smaa / fsr、固定比例与 UE 动态分辨率之间切换，并读出场景 pass 尺寸与 GPU 成本——专门暴露上采样器对细线内容的时域稳定性。",
    thumbnail,
    code: "rendering-effects",
    order: 17,
    level: "intermediate",
    internal: true,
    tags: ["post-effects", "upscaling", "fsr", "antialiasing", "railway", "webgpu"],
    apis: ["antialiasing=fsr", "postEffects.fsr.dynamicResolution", "MapAnchor"],
    concerns: ["U26"],
    dataPolicy: "offline"
};

export default config;
