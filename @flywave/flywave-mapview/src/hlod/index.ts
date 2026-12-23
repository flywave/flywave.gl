/* Copyright (C) 2025 flywave.gl contributors */

/**
 * HLOD runtime for `hlod.manifest.json` (docs/hlod-pipeline-design.md §2-4):
 * strict validation of the flat world-Cartesian tile manifest, distance-based
 * level selection with hysteresis, per-tile cross-fades and source fallback,
 * relative-to-eye tile placement into the per-frame scene root, and real `glb`
 * / `nanite` proxy loaders.
 *
 * The runtime never uses map anchors and never interprets coordinates as geo
 * positions: tiles are placed at `anchor - cameraPosition` with an identity
 * rotation.
 *
 * @packageDocumentation
 */

export * from "./HlodLevel";
export * from "./HlodManifest";
export * from "./HlodProxyFactory";
export * from "./HlodSystem";
export * from "./HlodTile";
export * from "./HlodTemporalLod";
export * from "./HlodViewDistanceScale";
export * from "./HlodShadowFlags";
export * from "./ImpostorMeta";
export * from "./ImpostorMath";
export * from "./ImpostorAtlasLoader";
export * from "./ImpostorMaterialFactory";
export * from "./ImpostorHlodProxy";
export * from "./HlodFoliageMaterial";
export * from "./BillboardMeta";
export * from "./BillboardMath";
export * from "./BillboardAtlasLoader";
export * from "./BillboardMaterialFactory";
export * from "./BillboardHlodProxy";
export * from "./TraditionalBillboardsMeta";
export * from "./TraditionalBillboardsMath";
export * from "./TraditionalBillboardsNoise";
export * from "./TraditionalBillboardsMaterialFactory";
export * from "./TraditionalBillboardsHlodProxy";
