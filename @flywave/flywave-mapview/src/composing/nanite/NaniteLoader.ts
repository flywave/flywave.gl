/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Loads Nanite single-file containers (`<name>.nanite`, v1 only) through the
 * {@link NaniteContainer} HTTP Range reader.
 *
 * v3 松散文件格式（`.nanite.json` manifest + `.nanite.bin` + `.p{i}.bin` 页 +
 * 兄弟贴图）已停止支持；legacy v4 单文件容器也已停止支持，需用 v1 构建工具
 * 重新生成。
 *
 * A loaded {@link NaniteAsset} owns the decoded attribute arrays; renderer
 * objects ({@link NaniteMesh}) share it across instances.
 */

import { NaniteContainer } from "./NaniteContainer";
import type { TextureLoaderLike } from "./NaniteMaterialFactory";
import { NaniteMesh } from "./NaniteMesh";
import {
    NaniteResource,
    nanitePerf,
    type NaniteResourceMeta,
    type NaniteVertexRange
} from "./NaniteResource";

function isContainerUrl(url: string): boolean {
    return /\.nanite(?:[?#]|$)/i.test(url);
}

/** Resolves on the next animation frame (setTimeout fallback off the main page). */
function yieldFrame(): Promise<void> {
    return new Promise(resolve => {
        if (typeof requestAnimationFrame === "function") {
            requestAnimationFrame(() => resolve());
        } else {
            setTimeout(resolve, 16);
        }
    });
}

/** A Nanite resource ready for rendering: structural views + decoded pages. */
export class NaniteAsset {
    readonly meta: NaniteResourceMeta;
    readonly resource: NaniteResource;
    private readonly m_manifestUrl: string;
    private readonly m_container: NaniteContainer;
    private readonly m_pageListeners = new Set<(ranges: NaniteVertexRange[]) => void>();
    private m_loading: Promise<NaniteVertexRange[]> | null = null;

    constructor(
        manifestUrl: string,
        meta: NaniteResourceMeta,
        resource: NaniteResource,
        container: NaniteContainer
    ) {
        this.m_manifestUrl = manifestUrl;
        this.meta = meta;
        this.resource = resource;
        this.m_container = container;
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

    /** Container URL (diagnostics / UI labels). */
    get manifestUrl(): string {
        return this.m_manifestUrl;
    }

    get container(): NaniteContainer {
        return this.m_container;
    }

    /** 内嵌贴图的懒加载器（单文件容器只允许内嵌贴图）。 */
    get textureLoader(): TextureLoaderLike {
        return this.m_container.textureLoader;
    }

    /** 贴图伪 URL，由容器的 textureLoader 解析。 */
    textureUrl(index: number): string {
        return this.m_container.textureUrl(index);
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
     * The page `loadNextPage()` would decode next, or -1. Lets the streaming
     * scheduler budget compressed page bytes before committing to a decode.
     */
    peekNextPage(): number {
        const totalPages = this.resource.totalPages;
        // 流式优先序：镜像割产出的 wanted 页优先（demand-driven），退化取最低
        // 未加载页（粗到细兜底）。
        const order = this.streamingOrder;
        if (order) {
            for (const p of order) {
                if (p >= 0 && p < totalPages && !this.resource.isPageLoaded(p)) {
                    return p;
                }
            }
        }
        for (let p = 0; p < totalPages; p++) {
            if (!this.resource.isPageLoaded(p)) {
                return p;
            }
        }
        return -1;
    }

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
        const pageIndex = this.peekNextPage();
        const totalPages = this.resource.totalPages;
        if (pageIndex === -1 || pageIndex >= totalPages) {
            return Promise.resolve([]);
        }
        // 按页 Range 取块；解码后原始字节即丢，不保留缓存。
        this.m_loading = this.m_container
            .readPage(pageIndex)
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
 * Loads Nanite assets by single-file container URL. Safe to share across views,
 * datasources and primitives.
 */
export class NaniteLoader {
    /** URL → shared asset + reference count (UE: one StaticMesh asset). */
    private readonly m_loaded = new Map<string, { asset: NaniteAsset; refs: number }>();
    /** URL → in-flight load, so concurrent tiles share one container read. */
    private readonly m_pending = new Map<string, Promise<NaniteAsset>>();
    /**
     * Tail of the CPU-section gate: container parses run strictly one per
     * frame. Concurrent HLOD proxy loads (level preload fires several at once)
     * resolve their fetches in the same frame; without this gate their
     * `NaniteResource` constructions — tens to hundreds of milliseconds of
     * main-thread typed-array work each — land in one long frame.
     */
    private m_cpuTail: Promise<void> = Promise.resolve();

    /**
     * Runs `run` after every previously enqueued CPU section AND after a frame
     * boundary, so at most one section executes per frame.
     */
    private enqueueCpu<T>(run: () => T): Promise<T> {
        const result = this.m_cpuTail.then(async () => {
            await yieldFrame();
            return run();
        });
        // Keep the tail waiting only on completion (not the value), so one
        // failing section cannot wedge the chain for later containers.
        this.m_cpuTail = result.then(
            () => undefined,
            () => undefined
        );
        return result;
    }

    /**
     * Loads a Nanite resource and returns a scene object sharing the decoded
     * asset. Add it to `mapView.mapAnchors` (or any scene node) like a regular
     * GLTF mesh.
     */
    async load(url: string, options: { signal?: AbortSignal } = {}): Promise<NaniteMesh> {
        return new NaniteMesh(await this.loadAsset(url, options));
    }

    /**
     * Loads the container header/TOC/manifest + structure and decodes the root
     * page, so the returned asset is immediately renderable.
     */
    async loadAsset(url: string, options: { signal?: AbortSignal } = {}): Promise<NaniteAsset> {
        const cached = this.m_loaded.get(url);
        if (cached) {
            cached.refs++;
            return cached.asset;
        }
        const pending = this.m_pending.get(url);
        if (pending) {
            const asset = await pending;
            const entry = this.m_loaded.get(url);
            if (entry) {
                entry.refs++;
            }
            return asset;
        }
        const promise = this.openAsset(url, options);
        this.m_pending.set(url, promise);
        try {
            const asset = await promise;
            this.m_loaded.set(url, { asset, refs: 1 });
            return asset;
        } finally {
            this.m_pending.delete(url);
        }
    }

    private async openAsset(url: string, options: { signal?: AbortSignal }): Promise<NaniteAsset> {
        if (!isContainerUrl(url)) {
            throw new Error(
                `Nanite 松散文件格式（.nanite.json/.nanite.bin/pages/兄弟贴图）已停止支持：${url}；` +
                    `请用 flywave-nanite build 重建为 v1 单文件 .nanite`
            );
        }
        const container = await NaniteContainer.open(url, { signal: options.signal });
        const meta = container.meta;
        const structureStartedAt = typeof performance !== "undefined" ? performance.now() : 0;
        const structure = await container.readStructure(options.signal);
        if (structureStartedAt !== 0) {
            nanitePerf.structureMs += performance.now() - structureStartedAt;
            nanitePerf.structureBytes += structure.byteLength;
        }
        // 表视图 + 竞技场分配是打开容器的主要主线程开销：入 CPU 闸门（每帧至多
        // 一个容器），并单独计时（structureMs 只盖住 Range 取字节，不含解析）。
        const resource = await this.enqueueCpu(() => {
            const startedAt = typeof performance !== "undefined" ? performance.now() : 0;
            try {
                return new NaniteResource(meta, structure);
            } finally {
                if (startedAt !== 0) {
                    nanitePerf.resourceMs += performance.now() - startedAt;
                }
            }
        });
        const asset = new NaniteAsset(url, meta, resource, container);
        // Root page first: the coarse layer makes the asset drawable.
        await asset.loadNextPage();
        return asset;
    }

    /**
     * Releases one reference to a shared asset. Instanced proxies share one
     * asset across N meshes/tiles; the container is disposed only when the
     * last reference is released.
     */
    releaseAsset(asset: NaniteAsset): void {
        const entry = this.m_loaded.get(asset.manifestUrl);
        if (!entry || entry.asset !== asset) {
            // Asset was not created by this loader (or already released).
            asset.container.dispose();
            return;
        }
        entry.refs--;
        if (entry.refs <= 0) {
            this.m_loaded.delete(asset.manifestUrl);
            asset.container.dispose();
        }
    }

    /** Convenience for single-instance callers: releases the mesh's asset. */
    release(mesh: NaniteMesh): void {
        this.releaseAsset(mesh.asset);
    }
}
