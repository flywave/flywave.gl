/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "AO Model Bench (glTF)",
    titleZh: "AO 模型测试台（glTF）",
    description:
        "Internal bench: a glTF model (Khronos DamagedHelmet) loaded through the engine pipeline (materials come out as AoStandardMaterial), placed on an AO-aware ground slab with screen-space SSAO + sun shadows on. A/B the AO toggle and sun time.",
    descriptionZh:
        "内部测试台：经引擎管线加载 glTF 模型（Khronos DamagedHelmet，材质输出为 AoStandardMaterial），放在 AO 感知的地板上，开启屏幕空间 SSAO + 太阳阴影。可 A/B 对比 AO 开关与太阳时间。",
    thumbnail,
    code: "rendering-effects",
    order: 14,
    level: "advanced",
    tags: ["gltf", "ssao", "diagnostic"],
    apis: ["AoStandardMaterial", "postEffects.ssao", "loadGLTF"],
    concerns: ["U26"],
    dataPolicy: "open-data",
    // Loads the 3.7 MB Khronos DamagedHelmet sample from local resources.
    internal: true
};

export default config;
