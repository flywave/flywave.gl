/* Copyright (C) 2026 flywave.gl contributors */

import type { ExampleConfig } from "../common";
import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "Nanite Yard Repro",
    titleZh: "Nanite 场站接入复现（地形+complex+gate）",
    description:
        "Diagnostic bench: terrain + marshalling-yard complex/gate models in Nanite and GLB forms (?mode=nanite|glb|none) with ablation switches (?err/?shadows/?atmo/?aa/?orbit) and a window.__yardRepro automation hook for frame-time attribution.",
    descriptionZh:
        "诊断台架：地形 + 场站 complex/gate 模型的 Nanite 与 GLB 双形态（?mode=nanite|glb|none），带消融开关（?err/?shadows/?atmo/?aa/?orbit）与 window.__yardRepro 自动化钩子，用于归因接入 nanite 后的掉帧。",
    thumbnail,
    code: "rendering-effects",
    order: 17,
    level: "advanced",
    tags: ["nanite", "diagnostic", "performance"],
    apis: ["NaniteLoader", "NaniteMesh", "loadGLTF"],
    concerns: ["U26"],
    internal: true
};

export default config;
