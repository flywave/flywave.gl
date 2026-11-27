/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "AO Model Bench (glTF)",
    titleZh: "AO 模型测试台（glTF）",
    description:
        "Internal bench: white boxes plus the customs building (freight-yard-twin customer asset) loaded through the engine pipeline (materials come out as AoStandardMaterial), on an AO-aware slab with material-mode screen-space SSAO. A/B the AO toggle, apply mode and sun time.",
    descriptionZh:
        "内部测试台：白盒 + 经引擎管线加载的海关楼（freight-yard-twin 客户资产，材质输出为 AoStandardMaterial），放在 AO 感知的地板上，默认材质模式屏幕空间 SSAO。可 A/B 对比 AO 开关、施加模式与太阳时间。",
    thumbnail,
    code: "rendering-effects",
    order: 14,
    level: "advanced",
    tags: ["gltf", "ssao", "diagnostic"],
    apis: ["AoStandardMaterial", "postEffects.ssao", "loadGLTF"],
    concerns: ["U26"],
    dataPolicy: "open-data",
    // Loads the 3.4 MB customs building from local resources (git-tracked).
    internal: true
};

export default config;
