/* Copyright (C) 2026 flywave.gl contributors */

import type { ExampleConfig } from "../common";

const config: ExampleConfig = {
    title: "Volumetric Fog Kernel Lab",
    titleZh: "体积雾内核台架",
    description:
        "UE 5.8.4 froxel volumetric fog M1 kernel bench: CPU grid math, three compute kernels, " +
        "consumer lookup, and closed-form physics invariants (L1-L6) read back from the GPU. " +
        "Standalone WebGPURenderer, no MapView; results in window.__vfogLab.result.",
    descriptionZh:
        "UE 5.8.4 froxel 体积雾 M1 内核台架：CPU 网格数学、三个 compute kernel、消费端 lookup，" +
        "以及从 GPU 回读的闭式物理不变量（L1-L6）。独立 WebGPURenderer，不依赖 MapView；" +
        "结果在 window.__vfogLab.result。",
    // No source thumbnail exists for this internal page; the gallery falls back.
    thumbnail: "thumbnail.png",
    code: "internal",
    order: 910,
    level: "advanced",
    tags: ["volumetric-fog", "webgpu", "tsl", "compute", "diagnostic"],
    apis: ["WebGPURenderer", "Storage3DTexture", "computeKernel", "texture3D", "textureStore"],
    concerns: ["U26"],
    dataPolicy: "offline",
    internal: true
};

export default config;
