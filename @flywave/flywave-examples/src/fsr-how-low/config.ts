/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "FSR How Low Can You Go",
    titleZh: "FSR 能压到多低",
    description:
        "Port of @pmndrs/upscaler's s3-how-low demo running on the vendored FSR core: one slider sweeps the render resolution from native down to 1/8 per axis while a wipe compares FSR temporal against bilinear (and native) at the same resolution, with a nearest-neighbour loupe.",
    descriptionZh:
        "移植 @pmndrs/upscaler 的 s3-how-low 演示，跑在本仓库 vendor 的 FSR 核心上：一个滑杆把渲染分辨率从原生一路压到每轴 1/8，分屏擦除对比同分辨率下的 FSR 时域重建与双线性（以及原生），并提供最近邻放大镜逐像素查看。",
    thumbnail,
    code: "rendering-effects",
    order: 10,
    level: "intermediate",
    internal: true,
    tags: ["post-effects", "upscaling", "fsr", "webgpu"],
    apis: ["UpscalePass", "Upscaler", "DebugView"],
    concerns: ["U26"],
    dataPolicy: "offline"
};

export default config;
