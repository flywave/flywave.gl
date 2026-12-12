/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "FSR Map Yard",
    titleZh: "FSR 地图测试场",
    description:
        "The ported @pmndrs/upscaler s3-how-low legibility yard (eye chart, notice board, chain-link fence, lattice sphere, spoked wheel) rendered through this engine's map pipeline: the scene pass runs below display resolution and the vendored FSR core upscales it inside the VRM chain, with SMAA as the toggle-back mode.",
    descriptionZh:
        "移植 @pmndrs/upscaler s3-how-low 的可读性测试场（视力表、公告板、铁丝网、格构球、辐条轮），由本引擎的地图管线渲染：场景 pass 以低于显示的分辨率运行，vendor 的 FSR 核心在 VRM 链内上采样，可切回 SMAA 对照。",
    thumbnail,
    code: "rendering-effects",
    order: 11,
    level: "intermediate",
    internal: true,
    tags: ["post-effects", "upscaling", "fsr", "webgpu"],
    apis: ["antialiasing=fsr", "UpscalePass", "MapAnchor"],
    concerns: ["U26"],
    dataPolicy: "offline"
};

export default config;
