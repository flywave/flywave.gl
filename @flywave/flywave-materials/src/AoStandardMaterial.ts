/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck

/**
 * Backward-compatible alias.
 *
 * The engine-owned standard material (screen-space AO factor + masked-alpha
 * coverage) now lives in `FlywaveStandardMaterial`; this name is kept so
 * existing imports (engine glTF pipeline, hosts, examples) keep working. New
 * code should use `FlywaveStandardMaterial` directly.
 */
export { FlywaveStandardMaterial as AoStandardMaterial } from "./FlywaveStandardMaterial";
