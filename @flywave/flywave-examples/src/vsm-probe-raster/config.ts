/* Copyright (C) 2026 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

/**
 * Internal diagnostic page for the VSM (Virtual Shadow Maps) feasibility probe:
 * multi-viewport depth rendering into one `depth32float` pool plus a compute
 * depth merge. Not part of the public gallery.
 */
const config: ExampleConfig = {
    title: "VSM Probe: Multi-Viewport Depth Raster",
    titleZh: "VSM 探针：多视口深度光栅",
    description:
        "Internal probe for porting UE Virtual Shadow Maps onto a single reversed-Z depth32float pool: " +
        "hardware viewport/scissor pages, ArrayCamera sub-viewports, a compute-written u32 depth merged " +
        "through material.depthNode, depth readback and rough CPU cost.",
    descriptionZh:
        "把 UE Virtual Shadow Maps 移植到单张反转深度 depth32float 池的内部探针：硬件 viewport/scissor " +
        "分页、ArrayCamera 子视口、compute u32 深度经 material.depthNode 合并、深度回读与粗略 CPU 开销。",
    thumbnail,
    code: "internal",
    order: 31,
    level: "advanced",
    tags: ["webgpu", "vsm", "shadow", "depth", "viewport", "diagnostic"],
    apis: ["WebGPURenderer", "RenderTarget", "DepthTexture", "ArrayCamera", "depthNode"],
    concerns: [
        "Raster probe only: it does not integrate with MapView; the depth pool is a standalone render target"
    ],
    internal: true
};

export default config;
