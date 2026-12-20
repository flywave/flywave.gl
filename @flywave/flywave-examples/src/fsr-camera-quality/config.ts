/* Copyright (C) 2026 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "FSR camera-motion quality probe",
    titleZh: "FSR 相机运动画质探针",
    description:
        "Isolated probe for image quality dropping while the camera moves: one anchored GLB over a plain ground slab, no tiles/terrain/atmosphere. URL knobs toggle the FSR dynamic-resolution heuristic and the orbit speed; the hook exposes the live resolution fraction, the GPU cost probe history and a canvas crop with edge/temporal metrics for A/B captures.",
    descriptionZh:
        "隔离探针：定位相机移动时画质下降——一个锚定 GLB + 地面平板，无瓦片/地形/大气。URL 旋钮切换 FSR 动态分辨率与轨道速度；钩子暴露实时分辨率系数、GPU 成本探针历史与画布裁剪的边缘/时域指标，用于 A/B 取证。",
    thumbnail,
    code: "rendering-effects",
    order: 19,
    level: "advanced",
    internal: true,
    tags: ["post-effects", "upscaling", "fsr", "dynamic-resolution", "camera", "webgpu"],
    apis: ["antialiasing=fsr", "postEffects.fsr.dynamicResolution", "MapView.lookAt", "MapAnchor"],
    concerns: [
        "The mapping is synthetic and data-free on purpose: only the AA/dynamic-resolution path differs between runs."
    ],
    dataPolicy: "offline"
};

export default config;
