/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Nanite runtime: asset loading (through the shared AssetManager or the
 * single-file container's HTTP Range reader; containers are v1 only),
 * GPU cluster cut / culling, indirect drawing and the scene-level system that
 * drives them.
 *
 * The on-disk format is produced by `flywave-nanite` (v1 single-file `.nanite`)
 * and is independent of the engine; this module is the renderer-side consumer.
 *
 * @packageDocumentation
 */

export * from "./NaniteCapabilities";
export * from "./NaniteContainer";
export * from "./NaniteCullingRules";
export * from "./NaniteCutPipeline";
export * from "./NaniteLoader";
export * from "./NaniteMaterialFactory";
export * from "./NaniteMesh";
export * from "./NaniteRasterRules";
// NaniteCullingRules 与 NaniteRasterRules 都定义了同构的 Vec3（readonly 三元组）：
// 显式指定一个来源，消除 export * 的二义性（TS2308）
export type { Vec3 } from "./NaniteRasterRules";
/**
 * TSL 转写以命名空间导出：它与 CPU 孪生 NaniteRasterRules 的函数同名（UE 原名），
 * 平铺导出会撞名。
 */
export * as NaniteRasterizerTriangle from "./NaniteRasterizerTriangle";
export * from "./NaniteRenderer";
export * from "./NaniteResource";
export * from "./NaniteSoftwareRaster";
export * from "./NaniteSystem";
export * from "./NaniteViewMeshLodBias";
export * from "./NaniteVisibleCluster";
export * from "./NaniteWorldPositionOffset";
