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
export {
    NANITE_CONTAINER_ALIGN,
    NANITE_CONTAINER_EXTENSION,
    NANITE_CONTAINER_HEADER_BYTES,
    NANITE_CONTAINER_KIND_MANIFEST,
    NANITE_CONTAINER_KIND_PAGE,
    NANITE_CONTAINER_KIND_STRUCTURE,
    NANITE_CONTAINER_KIND_TEXTURE,
    NANITE_CONTAINER_MAGIC,
    NANITE_CONTAINER_TOC_ENTRY_BYTES,
    NANITE_CONTAINER_VERSION,
    packNaniteContainer,
    parseNaniteContainer,
    readNaniteContainer
} from './build/container';
export type {
    NaniteContainerTocEntry,
    NaniteContainerView,
    ReadNaniteContainerResult
} from './build/container';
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
