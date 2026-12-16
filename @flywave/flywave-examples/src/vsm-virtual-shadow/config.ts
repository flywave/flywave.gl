/* Copyright (C) 2026 flywave.gl contributors */

import type { ExampleConfig } from "../common";
import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "Virtual Shadow Maps (UE port)",
    titleZh: "虚拟阴影映射（UE 移植）",
    description:
        "Live view of the ported Unreal Engine 5.8.4 Virtual Shadow Maps: a lit ground plane " +
        "with shadow-casting blocks under a directional sun, the full page pipeline (page " +
        "marking, clipmap allocation, the physical page pool, SMRT sampling and the per-page " +
        "HZB occlusion cull) running inside the real render loop, and a HUD with the page " +
        "pass render/skip counters plus the HZB culled-pair count. Toggle the VSM system to " +
        "compare against the renderer's built-in PCF shadow.",
    descriptionZh:
        "移植自虚幻引擎 5.8.4 的虚拟阴影映射实时视图：受光地面与投影方块，完整页管线（页标记、" +
        "clipmap 分配、物理页池、SMRT 采样与每页 HZB 遮挡剔除）运行在真实渲染循环里，HUD 显示页" +
        "深度 pass 的渲染/跳过计数与 HZB 剔除对数。可一键关闭 VSM 与渲染器内建 PCF 阴影对比。",
    thumbnail,
    code: "rendering-effects",
    order: 9,
    level: "advanced",
    tags: ["shadows", "vsm", "virtual-shadow-maps", "smrt", "hzb", "unreal", "webgpu"],
    apis: ["MapRenderingManager", "ViewRenderManager", "setVirtualShadowMaps", "shadowNode"],
    concerns: ["U28"],
    dataPolicy: "offline"
};

export default config;
