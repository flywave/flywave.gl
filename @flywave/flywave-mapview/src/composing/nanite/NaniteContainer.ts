/* Copyright (C) 2025 flywave.gl contributors */

/**
 * 单文件 Nanite 容器的运行时读取器（`<name>.nanite`），只接受容器 v1。
 *
 * 容器版本（header offset 8 与 manifest 的 `version` 取同一个值）唯一为 1。
 * 旧 TypeScript 工具链写出的 legacy v4 容器已停止支持：header / TOC / payload
 * 布局与 v1 相同，但版本号不同；本读取器对 v4 直接拒绝，只接受 v1 容器。
 * v4 资产需用 v1 构建工具重新生成。
 *
 * v3 的多文件布局（manifest / structure / pages / textures）已由外部 C++
 * 构建工具 `flywave-nanite` 打包成 header + TOC + 对齐 payload 的单文件；
 * 本类按 HTTP Range 只取需要的块：
 *
 * - 首次 `bytes=0-65535` 一次拿到 header + TOC +（通常）manifest；
 * - structure 一次取整块（割集/GPU 管线构造需要完整结构表）；
 * - 顶点页按 streamingOrder 一页一次；原始页字节解码后即丢，不进 AssetManager；
 * - 内嵌贴图按 texture 下标取 Range → Blob → Image，材质创建时懒加载。
 *
 * 服务器不支持 Range（回 200）时退化为整文件下载：只告警一次，后续全部走
 * 本地切片。webpack-dev-server 就属于这一类；生产静态宿主（nginx/S3/OSS/
 * COS/R2）通常支持 206。
 *
 * 格式常量与 C++ 构建工具 `flywave-nanite-tools/src/container.h` 保持一致。
 */

import {
    type AlphaCutoutMipOptions,
    applyAlphaCutoutMipsToTexture
} from "@flywave/flywave-materials";
import { TransferManager } from "@flywave/flywave-transfer-manager";
import { Texture } from "three/webgpu";

import type { TextureLoaderLike } from "./NaniteMaterialFactory";
import type { NaniteResourceMeta } from "./NaniteResource";

const CONTAINER_MAGIC = "FWNANITE";
/**
 * 唯一支持的容器版本，header 与 manifest 共用。legacy v4 已停止支持，
 * 见模块头注释。
 */
const CONTAINER_VERSION = 1;

function unsupportedVersionMessage(version: number, url: string): string {
    if (version === 4) {
        return `Nanite 容器版本 4 不受支持：legacy v4 已停止支持，` + `只接受 v1 容器（${url}）`;
    }
    return `Nanite 容器版本 ${version} 不受支持（只接受 v1 容器，${url}）`;
}
const CONTAINER_HEADER_BYTES = 64;
const CONTAINER_TOC_ENTRY_BYTES = 40;
const CONTAINER_KIND_MANIFEST = 1;
const CONTAINER_KIND_STRUCTURE = 2;
const CONTAINER_KIND_PAGE = 3;
const CONTAINER_KIND_TEXTURE = 4;
const CONTAINER_FLAG_EMBEDDED_TEXTURES = 1;
/** header+TOC+manifest 通常落在这 64KB 内（dracaena 36 项 TOC 仅 1.4KB）。 */
const FIRST_CHUNK_BYTES = 64 * 1024;
/** 贴图伪 URL；由本模块的 NaniteContainerTextureLoader 解析。 */
const TEXTURE_URL_PREFIX = "nanite-container-tex:";

interface ContainerHeader {
    flags: number;
    tocOffset: number;
    tocBytes: number;
    tocCount: number;
    fileBytes: number;
}

export interface NaniteContainerTocEntry {
    kind: number;
    index: number;
    codec: number;
    offset: number;
    bytes: number;
    rawBytes: number;
}

export interface NaniteContainerOpenOptions {
    signal?: AbortSignal;
}

interface RangeResult {
    bytes: Uint8Array;
    /** 服务器报的完整文件长度（Content-Range 的 /N；未知为 null）。 */
    totalBytes: number | null;
}

function readU32(view: DataView, offset: number): number {
    return view.getUint32(offset, true);
}

function readU64(view: DataView, offset: number): number {
    const low = view.getUint32(offset, true);
    const high = view.getUint32(offset + 4, true);
    return low + high * 0x100000000;
}

/**
 * 单文件容器的 Range 读取器。一个实例对应一个资产 URL；页/贴图不跨资产共享。
 */
export class NaniteContainer {
    private readonly m_url: string;
    private m_meta!: NaniteResourceMeta;
    private m_toc: NaniteContainerTocEntry[] = [];
    /** kind·2^32 + index → entry（页/贴图多时避免逐次线性查找）。 */
    private readonly m_entryMap = new Map<number, NaniteContainerTocEntry>();
    private m_header!: ContainerHeader;

    /** 服务器忽略 Range 时缓存的完整文件（此后所有读取走切片）。 */
    private m_fullBytes: Uint8Array | null = null;
    private m_rangeSupported = true;
    private m_warnedNoRange = false;
    private m_warnedNoContentRange = false;
    private m_structure: Promise<Uint8Array> | null = null;
    private m_textureLoader: NaniteContainerTextureLoader | null = null;

    private constructor(url: string) {
        this.m_url = url;
    }

    static async open(
        url: string,
        options: NaniteContainerOpenOptions = {}
    ): Promise<NaniteContainer> {
        const container = new NaniteContainer(url);
        await container.open(options);
        return container;
    }

    get url(): string {
        return this.m_url;
    }

    get meta(): NaniteResourceMeta {
        return this.m_meta;
    }

    get toc(): readonly NaniteContainerTocEntry[] {
        return this.m_toc;
    }

    get fileBytes(): number {
        return this.m_header.fileBytes;
    }

    get rangeSupported(): boolean {
        return this.m_rangeSupported;
    }

    get hasEmbeddedTextures(): boolean {
        return (this.m_header.flags & CONTAINER_FLAG_EMBEDDED_TEXTURES) !== 0;
    }

    /** 贴图伪 URL——只有 {@link textureLoader} 认识（单文件容器恒内嵌贴图）。 */
    textureUrl(index: number): string {
        return `${TEXTURE_URL_PREFIX}${index}`;
    }

    get textureLoader(): TextureLoaderLike {
        if (!this.m_textureLoader) {
            this.m_textureLoader = new NaniteContainerTextureLoader(this);
        }
        return this.m_textureLoader;
    }

    /** structure 只取一次（多个 NaniteAsset 共享同一个 container 时不重复下载）。 */
    readStructure(signal?: AbortSignal): Promise<Uint8Array> {
        if (!this.m_structure) {
            this.m_structure = this.readEntryBytes(
                this.findEntry(CONTAINER_KIND_STRUCTURE, 0),
                signal
            ).catch(error => {
                this.m_structure = null;
                throw error;
            });
        }
        return this.m_structure;
    }

    readPage(index: number, signal?: AbortSignal): Promise<Uint8Array> {
        return this.readEntryBytes(this.findEntry(CONTAINER_KIND_PAGE, index), signal);
    }

    async readTexture(
        index: number,
        signal?: AbortSignal
    ): Promise<{ bytes: Uint8Array; mime: string }> {
        const definition = this.m_meta.textures[index];
        if (!definition) {
            throw new Error(`Nanite 容器没有贴图 ${index}`);
        }
        const bytes = await this.readEntryBytes(
            this.findEntry(CONTAINER_KIND_TEXTURE, index),
            signal
        );
        return { bytes, mime: definition.mime };
    }

    dispose(): void {
        this.m_textureLoader?.dispose();
        this.m_textureLoader = null;
    }

    private findEntry(kind: number, index: number): NaniteContainerTocEntry {
        const entry = this.m_entryMap.get(kind * 0x100000000 + index);
        if (!entry) {
            throw new Error(`Nanite 容器缺少 TOC 项 kind=${kind} index=${index}（${this.m_url}）`);
        }
        return entry;
    }

    private async open(options: NaniteContainerOpenOptions): Promise<void> {
        const first = await this.downloadRange(0, FIRST_CHUNK_BYTES - 1, options.signal);
        let head = first.bytes;
        if (head.byteLength < CONTAINER_HEADER_BYTES) {
            throw new Error(
                `Nanite 容器过短：${head.byteLength} < ${CONTAINER_HEADER_BYTES}（${this.m_url}）`
            );
        }
        const magic = String.fromCharCode(...head.subarray(0, CONTAINER_MAGIC.length));
        if (magic !== CONTAINER_MAGIC) {
            throw new Error(`Nanite 容器 magic 不符：${magic}（${this.m_url}）`);
        }
        const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
        const version = readU32(view, 8);
        if (version !== CONTAINER_VERSION) {
            throw new Error(unsupportedVersionMessage(version, this.m_url));
        }
        const header: ContainerHeader = {
            flags: readU32(view, 12),
            tocOffset: readU32(view, 20),
            tocBytes: readU32(view, 24),
            tocCount: readU32(view, 28),
            fileBytes: readU64(view, 32)
        };
        if (header.tocBytes !== header.tocCount * CONTAINER_TOC_ENTRY_BYTES) {
            throw new Error(
                `Nanite 容器 TOC 长度不符：${header.tocCount} × ${CONTAINER_TOC_ENTRY_BYTES} ≠ ${header.tocBytes}`
            );
        }
        if (header.tocOffset < CONTAINER_HEADER_BYTES) {
            throw new Error(
                `Nanite 容器 TOC 偏移 ${header.tocOffset} < ${CONTAINER_HEADER_BYTES}（${this.m_url}）`
            );
        }
        // header 的长度必须与服务器实际文件长度一致，否则 TOC 偏移可能来自另一版本。
        if (first.totalBytes !== null && first.totalBytes !== header.fileBytes) {
            throw new Error(
                `Nanite 容器长度不一致：header ${header.fileBytes} ≠ HTTP ${first.totalBytes}（${this.m_url}）`
            );
        }
        if (this.m_fullBytes && this.m_fullBytes.byteLength !== header.fileBytes) {
            throw new Error(
                `Nanite 容器长度不一致：header ${header.fileBytes} ≠ 下载 ${this.m_fullBytes.byteLength}（${this.m_url}）`
            );
        }
        const tocEnd = header.tocOffset + header.tocBytes;
        if (tocEnd > header.fileBytes) {
            throw new Error(
                `Nanite 容器 TOC 越界：${tocEnd} > ${header.fileBytes}（${this.m_url}）`
            );
        }
        if (tocEnd > head.byteLength && this.m_rangeSupported) {
            // TOC 超出首个 64KB 块（页/贴图极多的资产）：补取 TOC 尾部。
            const tail = await this.downloadRange(head.byteLength, tocEnd - 1, options.signal);
            const merged = new Uint8Array(tocEnd);
            merged.set(head, 0);
            merged.set(tail.bytes, head.byteLength);
            head = merged;
        }
        if (tocEnd > head.byteLength) {
            throw new Error(
                `Nanite 容器 TOC 未完整读取：${tocEnd} > ${head.byteLength}（${this.m_url}）`
            );
        }
        this.m_header = header;
        this.m_toc = this.parseToc(head, header);
        this.m_entryMap.clear();
        for (const entry of this.m_toc) {
            this.m_entryMap.set(entry.kind * 0x100000000 + entry.index, entry);
        }

        // 对齐后的 manifest 在 TOC 之后；首个 64KB 块通常已覆盖。
        const manifestEntry = this.findEntry(CONTAINER_KIND_MANIFEST, 0);
        let manifestBytes: Uint8Array;
        if (manifestEntry.offset + manifestEntry.bytes <= head.byteLength) {
            manifestBytes = head.subarray(
                manifestEntry.offset,
                manifestEntry.offset + manifestEntry.bytes
            );
        } else {
            manifestBytes = await this.readEntryBytes(manifestEntry, options.signal);
        }
        const meta = JSON.parse(new TextDecoder().decode(manifestBytes)) as NaniteResourceMeta;
        if (meta.format !== "flywave-nanite") {
            throw new Error(
                `Nanite 容器 manifest 格式不符：${meta.format}（期望 flywave-nanite，${this.m_url}）`
            );
        }
        if (meta.version !== CONTAINER_VERSION) {
            throw new Error(unsupportedVersionMessage(meta.version, this.m_url));
        }
        this.m_meta = meta;

        // TOC 完整性：页按 manifest 页数逐项存在；单文件容器必须内嵌全部贴图。
        for (let i = 0; i < meta.pages.length; i++) {
            this.findEntry(CONTAINER_KIND_PAGE, i);
        }
        if (!this.hasEmbeddedTextures) {
            throw new Error(`Nanite 单文件容器必须内嵌贴图（不接受松散兄弟贴图）：${this.m_url}`);
        }
        for (let i = 0; i < meta.textures.length; i++) {
            this.findEntry(CONTAINER_KIND_TEXTURE, i);
        }
    }

    private parseToc(head: Uint8Array, header: ContainerHeader): NaniteContainerTocEntry[] {
        const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
        const entries: NaniteContainerTocEntry[] = [];
        for (let i = 0; i < header.tocCount; i++) {
            const at = header.tocOffset + i * CONTAINER_TOC_ENTRY_BYTES;
            const entry: NaniteContainerTocEntry = {
                kind: readU32(view, at),
                index: readU32(view, at + 4),
                codec: readU32(view, at + 8),
                offset: readU64(view, at + 16),
                bytes: readU64(view, at + 24),
                rawBytes: readU64(view, at + 32)
            };
            if (entry.offset + entry.bytes > header.fileBytes) {
                throw new Error(
                    `Nanite 容器 TOC 项 ${i} 越界：${entry.offset}+${entry.bytes} > ${header.fileBytes}`
                );
            }
            if (entry.codec !== 0) {
                throw new Error(`Nanite 容器 TOC 项 ${i} codec ${entry.codec} 不受支持`);
            }
            entries.push(entry);
        }
        return entries;
    }

    private async readEntryBytes(
        entry: NaniteContainerTocEntry,
        signal?: AbortSignal
    ): Promise<Uint8Array> {
        if (entry.bytes === 0) {
            return new Uint8Array(0);
        }
        if (this.m_fullBytes) {
            return this.m_fullBytes.subarray(entry.offset, entry.offset + entry.bytes);
        }
        const result = await this.downloadRange(
            entry.offset,
            entry.offset + entry.bytes - 1,
            signal
        );
        if (result.bytes.byteLength !== entry.bytes) {
            throw new Error(
                `Nanite 容器 TOC 项 kind=${entry.kind} index=${entry.index} ` +
                    `收到 ${result.bytes.byteLength} B，期望 ${entry.bytes} B（${this.m_url}）`
            );
        }
        return result.bytes;
    }

    private async downloadRange(
        start: number,
        end: number,
        signal?: AbortSignal
    ): Promise<RangeResult> {
        if (this.m_fullBytes) {
            return {
                bytes: this.m_fullBytes.subarray(start, Math.min(end + 1, this.m_fullBytes.length)),
                totalBytes: this.m_fullBytes.length
            };
        }
        const response = await TransferManager.instance().download(this.m_url, {
            headers: { Range: `bytes=${start}-${end}` },
            signal
        });
        if (response.status === 200) {
            // 服务器忽略 Range：body 就是整个文件，只能整取（生产宿主通常不会走到这里）。
            const bytes = new Uint8Array(await response.arrayBuffer());
            this.m_fullBytes = bytes;
            this.m_rangeSupported = false;
            if (!this.m_warnedNoRange) {
                this.m_warnedNoRange = true;
                console.warn(
                    `[nanite] ${this.m_url} 不支持 HTTP Range（HTTP 200），` +
                        `已整取 ${(bytes.byteLength / 1048576).toFixed(2)} MB；` +
                        `生产环境请确认静态宿主支持 206（nginx/S3/OSS/COS/R2）。`
                );
            }
            return {
                bytes: bytes.subarray(start, Math.min(end + 1, bytes.byteLength)),
                totalBytes: bytes.byteLength
            };
        }
        if (response.status !== 206) {
            throw new Error(
                `Nanite 容器 Range 请求失败：HTTP ${response.status} ` +
                    `bytes=${start}-${end}（${this.m_url}）`
            );
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        const contentRange = response.headers.get("Content-Range");
        let totalBytes: number | null = null;
        if (contentRange) {
            const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/.exec(contentRange.trim());
            if (!match) {
                throw new Error(
                    `Nanite 容器 Content-Range 无法解析：${contentRange}（${this.m_url}）`
                );
            }
            const gotStart = Number(match[1]);
            const gotEnd = Number(match[2]);
            if (gotStart !== start || gotEnd > end) {
                throw new Error(
                    `Nanite 容器 Content-Range 与请求不符：请求 ${start}-${end}，` +
                        `收到 ${contentRange}（${this.m_url}）`
                );
            }
            if (gotEnd - gotStart + 1 !== bytes.byteLength) {
                throw new Error(
                    `Nanite 容器 Content-Range 长度不符：${contentRange} ≠ ${bytes.byteLength} B`
                );
            }
            if (match[3] !== "*") {
                totalBytes = Number(match[3]);
                if (this.m_header && totalBytes !== this.m_header.fileBytes) {
                    throw new Error(
                        `Nanite 容器长度不一致：header ${this.m_header.fileBytes} ` +
                            `≠ Content-Range ${totalBytes}（${this.m_url}）`
                    );
                }
            }
        } else if (!this.m_warnedNoContentRange) {
            // 跨域且未 expose Content-Range 时读不到；字节数仍可校验。
            this.m_warnedNoContentRange = true;
            console.warn(
                `[nanite] ${this.m_url} 的 206 响应没有可读的 Content-Range ` +
                    `（跨域需 Access-Control-Expose-Headers: Content-Range）。`
            );
        }
        if (bytes.byteLength === 0) {
            throw new Error(`Nanite 容器 Range 响应为空：bytes=${start}-${end}（${this.m_url}）`);
        }
        return { bytes, totalBytes };
    }
}

/**
 * 内嵌贴图加载器：`TextureLoader` 的同步 `load()` 契约不变，先返回空 Texture，
 * Range 取字节 → Blob URL → Image，解码完成后挂 image 并 `needsUpdate`。
 * 每个贴图下标只解码一次（材质重建复用同一 HTMLImageElement）。
 */
class NaniteContainerTextureLoader implements TextureLoaderLike {
    private readonly m_images = new Map<number, Promise<HTMLImageElement>>();

    constructor(private readonly m_container: NaniteContainer) {}

    load(url: string): Texture {
        return this.createTexture(url, null);
    }

    loadAlphaCutout(url: string, options: AlphaCutoutMipOptions = {}): Texture {
        return this.createTexture(url, options);
    }

    private createTexture(url: string, cutout: AlphaCutoutMipOptions | null): Texture {
        const texture = new Texture();
        const match = /^nanite-container-tex:(\d+)$/.exec(url);
        if (!match) {
            console.warn(`[nanite] 无法识别的容器贴图 URL：${url}`);
            return texture;
        }
        const index = Number(match[1]);
        let image = this.m_images.get(index);
        if (!image) {
            image = this.fetchImage(index);
            this.m_images.set(index, image);
        }
        image
            .then(decoded => {
                texture.image = decoded;
                if (cutout && applyAlphaCutoutMipsToTexture(texture, cutout)) {
                    return;
                }
                // Fallback: decoded image but no readable pixels / DOM support —
                // let the GPU generate regular straight-alpha mipmaps.
                if (cutout) {
                    texture.generateMipmaps = true;
                }
                texture.needsUpdate = true;
            })
            .catch(error => {
                console.warn(`[nanite] 容器贴图 ${index} 解码失败：`, error);
            });
        return texture;
    }

    dispose(): void {
        this.m_images.clear();
    }

    private async fetchImage(index: number): Promise<HTMLImageElement> {
        const { bytes, mime } = await this.m_container.readTexture(index);
        // 复制到独立 ArrayBuffer，避免 Blob 持有整个容器/页的 backing store。
        const copy = bytes.slice();
        const buffer = copy.buffer as ArrayBuffer;
        const objectUrl = URL.createObjectURL(new Blob([buffer], { type: mime }));
        try {
            return await new Promise<HTMLImageElement>((resolve, reject) => {
                const image = new Image();
                image.onload = () => {
                    resolve(image);
                };
                image.onerror = () => {
                    reject(new Error(`Image 解码失败（texture ${index}, ${mime}）`));
                };
                image.src = objectUrl;
            });
        } finally {
            URL.revokeObjectURL(objectUrl);
        }
    }
}
