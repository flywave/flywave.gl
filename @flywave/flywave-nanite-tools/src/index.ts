/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Offline Nanite asset pipeline (build-side only).
 *
 * The browser runtime lives in `@flywave/flywave-mapview` (composing/nanite);
 * this package never ships rendering code. `src/runtime/` is the CPU-side
 * validator shared with the CLI acceptance gates (verify / crack).
 */

export { buildDag } from './build/dag';
export type { DagResult, DagGroup } from './build/dag';
export { encodeResource, NANITE_FORMAT, NANITE_FORMAT_VERSION } from './build/encode';
export type { EncodedResource, NaniteResourceMeta } from './build/encode';
export { parseGlb } from './build/glb';
export type { GlbLoadResult, GlbParseOptions } from './build/glb';
export { buildNaniteResource } from './build/nanite';
export type { BuildResourceResult } from './build/nanite';
export { DEFAULT_BUILD_OPTIONS } from './build/types';
export type {
    BuildStats,
    MeshSection,
    MaterialInfo,
    NaniteBuildOptions,
    SourceUpAxis
} from './build/types';
export { NaniteResource } from './runtime/resource';
export type { CutView } from './runtime/cut';
export { computeCut, cutTriangles, pixelsPerUnit } from './runtime/cut';
export { crackTest } from './runtime/crack';
export type { CrackReport } from './runtime/crack';
