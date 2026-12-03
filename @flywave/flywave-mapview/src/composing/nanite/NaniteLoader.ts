/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Loads Nanite resources (manifest, structural binary, quantized vertex pages)
 * through the shared {@link AssetManager}, so instances of the same URL reuse
 * one download/parse and one reference-counted entry.
 *
 * A loaded {@link NaniteAsset} owns the decoded attribute arrays; renderer
 * objects ({@link NaniteMesh}) share it across instances.
 */

import { AssetManager, type AssetParser } from "@flywave/flywave-transfer-manager";

import { NaniteMesh } from "./NaniteMesh";
import { NaniteResource, type NaniteResourceMeta, type NaniteVertexRange } from "./NaniteResource";

/** Format version produced by `flywave-nanite build`. */
const NANITE_FORMAT_VERSION = 3;

const metaParser: AssetParser<NaniteResourceMeta> = {
    async parse(_url, bytes) {
        return JSON.parse(new TextDecoder().decode(new Uint8Array(bytes))) as NaniteResourceMeta;
    },
    sizeOf(value) {
        return JSON.stringify(value).length;
    }
};

const bytesParser: AssetParser<Uint8Array> = {
    async parse(_url, bytes) {
        return new Uint8Array(bytes);
    }
};

/** Joins a resource-relative file name with the manifest's directory. */
function siblingUrl(manifestUrl: string, file: string): string {
    return manifestUrl.replace(/[^/]*$/, "") + file;
}

/** A Nanite resource ready for rendering: structural views + decoded pages. */
export class NaniteAsset {
    readonly meta: NaniteResourceMeta;
    readonly resource: NaniteResource;
    private readonly m_manifestUrl: string;
    private readonly m_assetManager: AssetManager;
    private readonly m_pageFiles: string[];
    private readonly m_pageListeners = new Set<(ranges: NaniteVertexRange[]) => void>();
    private m_loading: Promise<NaniteVertexRange[]> | null = null;

    constructor(
        manifestUrl: string,
        meta: NaniteResourceMeta,
        resource: NaniteResource,
        assetManager: AssetManager
    ) {
        this.m_manifestUrl = manifestUrl;
        this.meta = meta;
        this.resource = resource;
        this.m_assetManager = assetManager;
        this.m_pageFiles = meta.pages.map(page => page.file);
    }

    /**
     * Registers a callback fired after each page decode with the written vertex
     * ranges (for partial GPU attribute uploads). The listener is also invoked
     * once immediately with the already-decoded range, so the first renderer
     * uploads what the loader decoded before it attached.
     */
    onPageDecoded(listener: (ranges: NaniteVertexRange[]) => void): void {
        this.m_pageListeners.add(listener);
        if (this.resource.loadedPages > 0 && this.resource.vertexCount > 0) {
            listener([{ start: 0, count: this.resource.vertexCount }]);
        }
    }

    /** Manifest URL (used to resolve sibling textures). */
    get manifestUrl(): string {
        return this.m_manifestUrl;
    }

    get loadedPages(): number {
        return this.resource.loadedPages;
    }
    get totalPages(): number {
        return this.resource.totalPages;
    }
    get isComplete(): boolean {
        return this.resource.isComplete;
    }
    /**
     * 流式优先序（页号升序）。由调度方的需求信号（CPU 镜像割的 wanted 页）写入；
     * null = 无信号，按最低未加载页顺序。
     */
    streamingOrder: number[] | null = null;
    /**
     * 阴影代理的割集（镜像割选中的簇号集合）+ 代数。NaniteSystem 每次镜像割
     * 后更新；阴影几何按 revision 变化重建索引（阴影并入割集管线）。
     */
    shadowClusters: Set<number> | null = null;
    shadowClustersRevision = 0;

    /**
     * Decodes the next vertex page (coarse to fine). Concurrent calls share the
     * same in-flight page.
     *
     * Page selection walks the availability bitmap for the LOWEST unloaded
     * page instead of a high-water counter: eviction clears bits mid-sequence,
     * and the coarse-first order guarantees the DAG stays renderable.
     */
    loadNextPage(): Promise<NaniteVertexRange[]> {
        if (this.m_loading) {
            return this.m_loading;
        }
        const totalPages = this.m_pageFiles.length;
        // 流式优先序：镜像割产出的 wanted 页优先（demand-driven），退化取最低
        // 未加载页（粗到细兜底）。
        let pageIndex = -1;
        const order = this.streamingOrder;
        if (order) {
            for (const p of order) {
                if (p >= 0 && p < totalPages && !this.resource.isPageLoaded(p)) {
                    pageIndex = p;
                    break;
                }
            }
        }
        if (pageIndex === -1) {
            for (let p = 0; p < totalPages; p++) {
                if (!this.resource.isPageLoaded(p)) {
                    pageIndex = p;
                    break;
                }
            }
        }
        if (pageIndex === -1 || pageIndex >= totalPages) {
            return Promise.resolve([]);
        }
        const file = this.m_pageFiles[pageIndex];
        const url = siblingUrl(this.m_manifestUrl, file);
        this.m_loading = this.m_assetManager
            .load(url, bytesParser, {
                key: `nanite:page:${this.m_manifestUrl}#${file}`,
                // Fine pages are prefetchable: below the root/structural priority.
                priority: 1
            })
            .then(bytes => {
                this.m_loading = null;
                const ranges = this.resource.decodePage(pageIndex, bytes);
                for (const listener of this.m_pageListeners) {
                    listener(ranges);
                }
                return ranges;
            })
            .catch(error => {
                this.m_loading = null;
                throw error;
            });
        return this.m_loading;
    }
}

/**
 * Loads Nanite assets by manifest URL. Stateless beyond the injected
 * {@link AssetManager}; safe to share across views, datasources and primitives.
 */
export class NaniteLoader {
    constructor(private readonly m_assetManager: AssetManager = AssetManager.instance()) {}

    /**
     * Loads a Nanite resource and returns a scene object sharing the decoded
     * asset. Add it to `mapView.mapAnchors` (or any scene node) like a regular
     * GLTF mesh.
     */
    async load(url: string, options: { signal?: AbortSignal } = {}): Promise<NaniteMesh> {
        return new NaniteMesh(await this.loadAsset(url, options));
    }

    /**
     * Loads the manifest + structural binary and decodes the root page, so the
     * returned asset is immediately renderable (coarse layer complete).
     */
    async loadAsset(url: string, options: { signal?: AbortSignal } = {}): Promise<NaniteAsset> {
        const meta = await this.m_assetManager.load(url, metaParser, {
            key: `nanite:meta:${url}`,
            priority: 10,
            signal: options.signal
        });
        if (meta.format !== "flywave-nanite") {
            throw new Error(`Nanite resource format mismatch: ${meta.format}`);
        }
        if (meta.version < NANITE_FORMAT_VERSION) {
            throw new Error(
                `Nanite resource version ${meta.version} is outdated; rebuild it with flywave-nanite`
            );
        }

        const structureUrl = url.replace(/\.json$/, ".bin");
        const structure = await this.m_assetManager.load(structureUrl, bytesParser, {
            key: `nanite:struct:${url}`,
            priority: 10,
            signal: options.signal
        });

        const resource = new NaniteResource(meta, structure);
        const asset = new NaniteAsset(url, meta, resource, this.m_assetManager);

        // Root page first: the coarse layer makes the asset drawable.
        await asset.loadNextPage();
        return asset;
    }

    /** Releases one reference of every cached entry of an instance's asset. */
    release(mesh: NaniteMesh): void {
        const asset = mesh.asset;
        const url = asset.manifestUrl;
        this.m_assetManager.release(`nanite:meta:${url}`);
        this.m_assetManager.release(`nanite:struct:${url}`);
        for (const page of asset.meta.pages) {
            this.m_assetManager.release(`nanite:page:${url}#${page.file}`);
        }
    }
}
