/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "FSR Motion Aliasing",
    titleZh: "FSR 运动期锯齿",
    description:
        "Reproduces the motion-period aliasing of the engine's default AA (the FSR temporal upscaler at a fixed ratio): an anchored GLB under a programmatic heading orbit, with URL knobs for AA mode, ratio, the history weight clamp amplitude and the orbit speed, a HUD with fps and scene-pass size, and a CDP capture hook returning PNG crops plus edge/temporal metrics.",
    descriptionZh:
        "复现引擎默认 AA（FSR 定比时域上采样）的运动期锯齿：锚定 GLB 在程序化轨道机位下旋转，URL 旋钮切换 AA 模式、比例、历史权重钳制幅度与轨道速度，HUD 显示 fps 与场景 pass 尺寸，并提供 CDP 取证钩子返回 PNG 裁剪与边缘/时域指标。",
    thumbnail,
    code: "rendering-effects",
    order: 18,
    level: "advanced",
    internal: true,
    tags: ["post-effects", "upscaling", "fsr", "antialiasing", "motion", "webgpu"],
    apis: [
        "antialiasing=fsr",
        "postEffects.fsr.ratio",
        "historyWeightAmplitude",
        "MapView.lookAt",
        "MapAnchor"
    ],
    concerns: [
        "The clamp knob writes upscaler.settings directly (the core re-reads its settings snapshot at every dispatch); a graph rebuild resets it, so the page re-applies it every frame."
    ],
    dataPolicy: "offline"
};

export default config;
