/* Copyright (C) 2026 flywave.gl contributors */

import type { ExampleConfig } from "../common";
import thumbnail from "./thumbnail.png";

const config: ExampleConfig = {
    title: "Nanite Hot Add",
    titleZh: "Nanite 热添加（动态实例）",
    description:
        "Interactive bench: one Nanite asset is loaded once and instances are added on demand from a button. Each click instantiates the shared asset (no re-download, no TSL rebuild, no texture upload) and the panel prints per-add sync cost, the following frame-time window and a live .nanite request counter.",
    descriptionZh:
        "交互台架：一个 Nanite 资产只加载一次，之后用按钮按需添加实例。每次点击都是同资产实例化（无重复下载、无 TSL 重编译、无贴图上传），面板实时显示每次添加的同步耗时、随后帧时间窗口与 .nanite 请求数。",
    thumbnail,
    code: "rendering-effects",
    order: 16,
    level: "advanced",
    tags: ["nanite", "diagnostic", "performance"],
    apis: ["NaniteLoader", "NaniteMesh"],
    concerns: ["U26"],
    internal: true
};

export default config;
