/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "SSAO Ground-Truth Verify",
    titleZh: "SSAO 真值验证",
    description:
        "Internal scientific verification for the screen-space AO/shadow effects: renders the probe range, computes ground truth by CPU Monte-Carlo ray tracing against the SAME analytic primitives, and reports RMSE / Pearson correlation / false-positive rates plus scene invariants.",
    descriptionZh:
        "屏幕空间 AO/阴影效果的内部科学验证页：渲染探针场，对同一份解析图元做 CPU 蒙特卡洛光追真值，报告 RMSE / 皮尔逊相关系数 / 假阳性率及场景不变量。",
    thumbnail,
    code: "rendering-effects",
    order: 13,
    level: "advanced",
    tags: ["post-effects", "ssao", "verification", "diagnostic"],
    apis: ["postEffects.ssao", "postEffects.screenSpaceShadow"],
    concerns: ["U26"],
    dataPolicy: "open-data",
    // Scientific verification bench driven by browser automation.
    internal: true
};

export default config;
