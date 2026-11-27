/* Copyright (C) 2025 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "SSAO Probe",
    titleZh: "SSAO 探针场",
    description:
        "Screen-space ambient occlusion test range: a sphere-on-plane contact ring, a slat wall sweeping gap widths (2-32 m), a small box city for base/corner occlusion, and a colonnade for curved-surface self-shadowing. Every stage goes through theme.postEffects.ssao.",
    descriptionZh:
        "屏幕空间环境光遮蔽（SSAO）试验场：球压平面的接触环、板条墙的缝隙宽度扫描（2-32 米）、方块城的地角/底边遮蔽、柱廊的曲面自遮挡。全部通过 theme.postEffects.ssao 控制。",
    thumbnail,
    code: "rendering-effects",
    order: 12,
    level: "intermediate",
    tags: ["post-effects", "ssao", "gui"],
    apis: ["postEffects.ssao"],
    concerns: ["U26"],
    dataPolicy: "open-data"
};

export default config;
