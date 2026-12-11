/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Nanite 单文件容器 v4（`<name>.nanite`）。
 *
 * v3 一个资产 = manifest.json + 结构 bin + N 个顶点页 + M 张贴图；上传/部署时
 * 文件数太多。v4 把它们装进一个文件，由 header + TOC 给出每块的绝对偏移，
 * 运行时按 HTTP Range 只取需要的块（见 flywave-mapview 的 NaniteContainer）。
 *
 * 布局（全部 little-endian）：
 *
 *   offset 0         64 B   header
 *   offset 64        N×40 B TOC
 *   align 4096       ...    manifest JSON（UTF-8，version = 4）
 *   align 4096       ...    structure bin（section offset 仍相对此块起点）
 *   align 4096       ...    vertex page 0..N-1（粗→细）
 *   align 4096       ...    texture 0..M-1（原始 PNG/JPG 字节）
 *
 * 不压缩（codec = 0）。要压缩时按块预压缩，codec 字段记录算法；不要在 HTTP
 * 层对容器做 gzip/brotli——那会让 Range 偏移变成压缩流偏移，客户端不可预知。
 */

import type { EncodedResource, NaniteResourceMeta } from './encode';
import type { NaniteTexture } from './types';

export const NANITE_CONTAINER_MAGIC = 'FWNANITE';
export const NANITE_CONTAINER_VERSION = 4;
export const NANITE_CONTAINER_EXTENSION = '.nanite';
export const NANITE_CONTAINER_HEADER_BYTES = 64;
export const NANITE_CONTAINER_TOC_ENTRY_BYTES = 40;
/** 每块 payload 的起始对齐（SSD / 对象存储 / HTTP Range 的友好粒度）。 */
export const NANITE_CONTAINER_ALIGN = 4096;

/** TOC 表项 kind。 */
export const NANITE_CONTAINER_KIND_MANIFEST = 1;
export const NANITE_CONTAINER_KIND_STRUCTURE = 2;
export const NANITE_CONTAINER_KIND_PAGE = 3;
export const NANITE_CONTAINER_KIND_TEXTURE = 4;

/** Header flags。 */
export const NANITE_CONTAINER_FLAG_EMBEDDED_TEXTURES = 1;

export interface NaniteContainerTocEntry {
    kind: number;
    index: number;
    codec: number;
    offset: number;
    bytes: number;
    rawBytes: number;
}

export interface NaniteContainerView {
    version: number;
    flags: number;
    fileBytes: number;
    entries: NaniteContainerTocEntry[];
}

export interface ReadNaniteContainerResult {
    meta: NaniteResourceMeta;
    bin: Uint8Array;
    pages: Uint8Array[];
    textures: NaniteTexture[];
    flags: number;
}

function alignTo(value: number, alignment: number): number {
    return Math.ceil(value / alignment) * alignment;
}

function writeU32(view: DataView, offset: number, value: number): void {
    view.setUint32(offset, value >>> 0, true);
}

/** 不用 BigInt：资产/贴图总量远低于 2^53，low + high·2^32 足够。 */
function writeU64(view: DataView, offset: number, value: number): void {
    const low = value >>> 0;
    const high = Math.floor(value / 0x100000000);
    view.setUint32(offset, low, true);
    view.setUint32(offset + 4, high >>> 0, true);
}

function readU32(view: DataView, offset: number): number {
    return view.getUint32(offset, true);
}

function readU64(view: DataView, offset: number): number {
    const low = view.getUint32(offset, true);
    const high = view.getUint32(offset + 4, true);
    return low + high * 0x100000000;
}

interface PendingEntry {
    kind: number;
    index: number;
    bytes: Uint8Array;
}

/**
 * 把 `buildNaniteResource` 的输出打包成单文件容器（贴图恒内嵌）。返回的 meta
 * 只用于诊断（容器里写的是 version = 4 的副本，调用方原对象不被修改）。
 */
export function packNaniteContainer(resource: EncodedResource): Uint8Array {
    const meta: NaniteResourceMeta = { ...resource.meta, version: NANITE_CONTAINER_VERSION };
    const manifest = new TextEncoder().encode(JSON.stringify(meta));

    const entries: PendingEntry[] = [
        { kind: NANITE_CONTAINER_KIND_MANIFEST, index: 0, bytes: manifest },
        { kind: NANITE_CONTAINER_KIND_STRUCTURE, index: 0, bytes: resource.bin }
    ];
    for (let i = 0; i < resource.pages.length; i++) {
        entries.push({ kind: NANITE_CONTAINER_KIND_PAGE, index: i, bytes: resource.pages[i].bytes });
    }
    for (let i = 0; i < resource.textures.length; i++) {
        entries.push({
            kind: NANITE_CONTAINER_KIND_TEXTURE,
            index: i,
            bytes: resource.textures[i].bytes
        });
    }

    const tocBytes = entries.length * NANITE_CONTAINER_TOC_ENTRY_BYTES;
    let cursor = alignTo(NANITE_CONTAINER_HEADER_BYTES + tocBytes, NANITE_CONTAINER_ALIGN);
    const placed: Array<{ entry: PendingEntry; offset: number }> = [];
    for (const entry of entries) {
        placed.push({ entry, offset: cursor });
        cursor = alignTo(cursor + entry.bytes.byteLength, NANITE_CONTAINER_ALIGN);
    }

    const out = new Uint8Array(cursor);
    const view = new DataView(out.buffer);
    for (let i = 0; i < NANITE_CONTAINER_MAGIC.length; i++) {
        out[i] = NANITE_CONTAINER_MAGIC.charCodeAt(i);
    }
    writeU32(view, 8, NANITE_CONTAINER_VERSION);
    writeU32(view, 12, NANITE_CONTAINER_FLAG_EMBEDDED_TEXTURES);
    writeU32(view, 16, NANITE_CONTAINER_HEADER_BYTES);
    writeU32(view, 20, NANITE_CONTAINER_HEADER_BYTES);
    writeU32(view, 24, tocBytes);
    writeU32(view, 28, entries.length);
    writeU64(view, 32, out.byteLength);

    let toc = NANITE_CONTAINER_HEADER_BYTES;
    for (const { entry, offset } of placed) {
        writeU32(view, toc, entry.kind);
        writeU32(view, toc + 4, entry.index);
        writeU32(view, toc + 8, 0); // codec: raw
        writeU32(view, toc + 12, 0); // flags
        writeU64(view, toc + 16, offset);
        writeU64(view, toc + 24, entry.bytes.byteLength);
        writeU64(view, toc + 32, entry.bytes.byteLength);
        toc += NANITE_CONTAINER_TOC_ENTRY_BYTES;
        out.set(entry.bytes, offset);
    }
    return out;
}

/** 解析 header + TOC（不复制 payload）。 */
export function parseNaniteContainer(bytes: Uint8Array): NaniteContainerView {
    if (bytes.byteLength < NANITE_CONTAINER_HEADER_BYTES) {
        throw new Error(`Nanite 容器过短：${bytes.byteLength} < ${NANITE_CONTAINER_HEADER_BYTES}`);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < NANITE_CONTAINER_MAGIC.length; i++) {
        if (bytes[i] !== NANITE_CONTAINER_MAGIC.charCodeAt(i)) {
            throw new Error('Nanite 容器 magic 不符（不是 FWNANITE 文件）');
        }
    }
    const version = readU32(view, 8);
    if (version !== NANITE_CONTAINER_VERSION) {
        throw new Error(`Nanite 容器版本 ${version} 不受支持（期望 ${NANITE_CONTAINER_VERSION}）`);
    }
    const flags = readU32(view, 12);
    const headerBytes = readU32(view, 16);
    if (headerBytes < NANITE_CONTAINER_HEADER_BYTES || headerBytes > bytes.byteLength) {
        throw new Error(`Nanite 容器 headerBytes ${headerBytes} 非法`);
    }
    const tocOffset = readU32(view, 20);
    const tocBytes = readU32(view, 24);
    const tocCount = readU32(view, 28);
    if (tocOffset < NANITE_CONTAINER_HEADER_BYTES) {
        throw new Error(`Nanite 容器 TOC 偏移 ${tocOffset} < ${NANITE_CONTAINER_HEADER_BYTES}`);
    }
    if (tocOffset + tocBytes > bytes.byteLength) {
        throw new Error(
            `Nanite 容器 TOC 越界：${tocOffset}+${tocBytes} > ${bytes.byteLength}`
        );
    }
    if (tocCount * NANITE_CONTAINER_TOC_ENTRY_BYTES !== tocBytes) {
        throw new Error(
            `Nanite 容器 TOC 长度不符：count ${tocCount} × ${NANITE_CONTAINER_TOC_ENTRY_BYTES} ≠ ${tocBytes}`
        );
    }
    const entries: NaniteContainerTocEntry[] = [];
    for (let i = 0; i < tocCount; i++) {
        const at = tocOffset + i * NANITE_CONTAINER_TOC_ENTRY_BYTES;
        const entry: NaniteContainerTocEntry = {
            kind: readU32(view, at),
            index: readU32(view, at + 4),
            codec: readU32(view, at + 8),
            offset: readU64(view, at + 16),
            bytes: readU64(view, at + 24),
            rawBytes: readU64(view, at + 32)
        };
        if (entry.offset + entry.bytes > bytes.byteLength) {
            throw new Error(
                `Nanite 容器 TOC 项 ${i} 越界：${entry.offset}+${entry.bytes} > ${bytes.byteLength}`
            );
        }
        entries.push(entry);
    }
    return {
        version,
        flags,
        fileBytes: readU64(view, 32),
        entries
    };
}

function findEntry(
    view: NaniteContainerView,
    kind: number,
    index: number
): NaniteContainerTocEntry {
    const entry = view.entries.find(e => e.kind === kind && e.index === index);
    if (!entry) {
        throw new Error(`Nanite 容器缺少 TOC 项 kind=${kind} index=${index}`);
    }
    return entry;
}

function copyEntry(bytes: Uint8Array, view: NaniteContainerView, kind: number, index: number): Uint8Array {
    const entry = findEntry(view, kind, index);
    return bytes.subarray(entry.offset, entry.offset + entry.bytes);
}

/**
 * 读取完整容器的结构（Node/CLI 用；浏览器运行时按 Range 逐块读取，不会一次
 * 把整个文件读进内存）。
 */
export function readNaniteContainer(bytes: Uint8Array): ReadNaniteContainerResult {
    const view = parseNaniteContainer(bytes);
    if (view.fileBytes !== bytes.byteLength) {
        throw new Error(
            `Nanite 容器长度不符：header ${view.fileBytes} ≠ 文件 ${bytes.byteLength}`
        );
    }
    const manifestEntry = findEntry(view, NANITE_CONTAINER_KIND_MANIFEST, 0);
    const manifestBytes = bytes.subarray(
        manifestEntry.offset,
        manifestEntry.offset + manifestEntry.bytes
    );
    const meta = JSON.parse(new TextDecoder().decode(manifestBytes)) as NaniteResourceMeta;
    if (meta.version !== NANITE_CONTAINER_VERSION) {
        throw new Error(
            `Nanite 容器 manifest 版本 ${meta.version}（期望 ${NANITE_CONTAINER_VERSION}）`
        );
    }
    const bin = copyEntry(bytes, view, NANITE_CONTAINER_KIND_STRUCTURE, 0);
    const pages: Uint8Array[] = [];
    for (let i = 0; i < meta.pages.length; i++) {
        pages.push(copyEntry(bytes, view, NANITE_CONTAINER_KIND_PAGE, i));
    }
    const textures: NaniteTexture[] = [];
    const embedded = (view.flags & NANITE_CONTAINER_FLAG_EMBEDDED_TEXTURES) !== 0;
    if (embedded) {
        for (let i = 0; i < meta.textures.length; i++) {
            textures.push({
                file: meta.textures[i].file,
                mime: meta.textures[i].mime,
                bytes: copyEntry(bytes, view, NANITE_CONTAINER_KIND_TEXTURE, i)
            });
        }
    }
    return { meta, bin, pages, textures, flags: view.flags };
}
