/* Copyright (C) 2025 flywave.gl contributors */

export * from './cluster';
export * from './dag-types';
export * from './dag';
export { encodeResource, NANITE_FORMAT, NANITE_FORMAT_VERSION } from './encode';
export type { EncodedResource, NaniteResourceMeta } from './encode';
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
} from './container';
export type {
    NaniteContainerTocEntry,
    NaniteContainerView,
    ReadNaniteContainerResult
} from './container';
export * from './glb';
export { buildNaniteResource } from './nanite';
export { DEFAULT_BUILD_OPTIONS } from './types';
export type {
    BuildStats,
    MeshSection,
    MaterialInfo,
    NaniteBuildOptions,
    NaniteTexture,
    SourceUpAxis
} from './types';
