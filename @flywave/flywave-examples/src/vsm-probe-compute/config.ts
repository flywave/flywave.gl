/* Copyright (C) 2026 flywave.gl contributors */

import type { ExampleConfig } from "../common";

import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "VSM WebGPU Mechanism Probe",
    titleZh: "VSM WebGPU 底层机制探针",
    description:
        "Internal first-round feasibility probe for porting Unreal Engine Virtual Shadow Maps: u32 shadow-page depth pool in a storage buffer, 7x8 fragment-side depth taps, workgroup prefix sum, storage atomics, indirect dispatch, integer builtins, r32uint storage textures and device limits. Results are read back and verified against CPU references.",
    descriptionZh:
        "把虚幻引擎 Virtual Shadow Maps 移植进 flywave.gl 的第一轮可行性探针：storage buffer 里的 u32 阴影页深度池、片元端 7×8 深度点读、workgroup 前缀和、storage 原子、间接派发、整数内建、r32uint storage texture 与设备限制；全部回读并与 CPU 基准比对。",
    thumbnail,
    code: "internal",
    order: 900,
    level: "advanced",
    dataPolicy: "offline",
    tags: ["vsm", "webgpu", "tsl", "compute", "diagnostic"],
    apis: [
        "WebGPURenderer",
        "StorageBufferAttribute",
        "atomicMax",
        "workgroupArray",
        "workgroupBarrier",
        "IndirectStorageBufferAttribute",
        "StorageTexture"
    ],
    concerns: ["U26"],
    // Internal mechanism bench driven by browser automation.
    internal: true
};

export default config;
