/* Copyright (C) 2025 flywave.gl contributors */

/** @module
 *
 * Parsed-asset cache shared by every resource loader (glTF templates, Nanite
 * resources, textures). Downloads go through {@link TransferManager}; this
 * manager owns the parsed result, its reference count and capacity-driven
 * eviction.
 *
 * Concurrency: calls for the same cache key share one download and one parse.
 * Lifetime: every successful load retains the entry; the caller must release it
 * when the resource is no longer used. Entries are only evicted at zero
 * references (pinned entries stay regardless of capacity).
 */

import { TransferManager } from "./TransferManager";

/**
 * Parses downloaded bytes into a runtime asset. Implementations belong to the
 * concrete loader (glTF, Nanite, texture); the manager caches and evicts the
 * result.
 */
export interface AssetParser<T> {
    parse(url: string, bytes: ArrayBuffer, signal: AbortSignal): Promise<T>;
    /** Runtime size in bytes for the capacity account (defaults to the download size). */
    sizeOf?(value: T): number;
    /** Releases CPU/GPU resources of the cached value. */
    dispose?(value: T): void;
}

export interface AssetLoadOptions {
    /** Cache key (default: the URL). Use it to scope entries by format or page. */
    key?: string;
    /** Eviction hint: higher priority entries survive longer. */
    priority?: number;
    signal?: AbortSignal;
}

export interface AssetManagerOptions {
    /** Soft capacity in bytes; entries above it are evicted LRU-first. */
    maxBytes?: number;
}

export interface AssetManagerStats {
    entries: number;
    bytes: number;
    hits: number;
    misses: number;
}

interface AssetEntry {
    key: string;
    value: unknown;
    parser: AssetParser<unknown>;
    bytes: number;
    priority: number;
    lastUsed: number;
    refCount: number;
    pinned: boolean;
}

/**
 * Reference-counted LRU cache for parsed assets, with a shared download path.
 *
 * The manager is application-scoped: create one per application (or use
 * {@link AssetManager.instance}) and hand it to every loader. It is not owned by
 * a MapView, so multiple views share the same cached resources.
 */
export class AssetManager {
    /** Default soft capacity: 256 MiB. */
    static readonly defaultMaxBytes = 256 * 1024 * 1024;

    private static m_instance: AssetManager | undefined;

    /** Shared application-level instance. */
    static instance(): AssetManager {
        if (!AssetManager.m_instance) {
            AssetManager.m_instance = new AssetManager();
        }
        return AssetManager.m_instance;
    }

    private readonly m_maxBytes: number;
    private readonly m_entries = new Map<string, AssetEntry>();
    private readonly m_pending = new Map<string, Promise<AssetEntry>>();
    private m_tick = 0;
    private m_hits = 0;
    private m_misses = 0;

    constructor(options: AssetManagerOptions = {}) {
        this.m_maxBytes = options.maxBytes ?? AssetManager.defaultMaxBytes;
    }

    /**
     * Loads an asset, returning the cached value when present. Concurrent calls
     * for the same key share one download and one parse.
     *
     * Every successful call retains the entry (`refCount + 1`); the caller must
     * call {@link release} when done.
     */
    async load<T>(url: string, parser: AssetParser<T>, options: AssetLoadOptions = {}): Promise<T> {
        const key = options.key ?? url;
        const cached = this.m_entries.get(key);
        if (cached) {
            cached.lastUsed = ++this.m_tick;
            cached.refCount++;
            this.m_hits++;
            return cached.value as T;
        }

        let pending = this.m_pending.get(key);
        if (!pending) {
            pending = this.download(key, url, parser as AssetParser<unknown>, options);
            this.m_pending.set(key, pending);
            // Remove the in-flight slot on both success and failure; the
            // rejection is still delivered to every awaiting caller.
            pending.finally(() => this.m_pending.delete(key)).catch(() => undefined);
        } else {
            this.m_hits++;
        }
        const entry = await pending;
        entry.lastUsed = ++this.m_tick;
        entry.refCount++;
        return entry.value as T;
    }

    /** Increments the reference count of a cached entry (no-op when absent). */
    retain(key: string): void {
        const entry = this.m_entries.get(key);
        if (entry) {
            entry.refCount++;
        }
    }

    /**
     * Decrements the reference count. An entry reaching zero becomes eligible
     * for eviction, but is not evicted until capacity is exceeded.
     */
    release(key: string): void {
        const entry = this.m_entries.get(key);
        if (entry && entry.refCount > 0) {
            entry.refCount--;
        }
    }

    /** Pinned entries are never evicted; use for resources that must stay resident. */
    pin(key: string, pinned: boolean): void {
        const entry = this.m_entries.get(key);
        if (entry) {
            entry.pinned = pinned;
        }
    }

    stats(): AssetManagerStats {
        let bytes = 0;
        for (const entry of this.m_entries.values()) {
            bytes += entry.bytes;
        }
        return { entries: this.m_entries.size, bytes, hits: this.m_hits, misses: this.m_misses };
    }

    /** Releases every cached value and clears the manager. */
    dispose(): void {
        for (const entry of this.m_entries.values()) {
            entry.parser.dispose?.(entry.value);
        }
        this.m_entries.clear();
        this.m_pending.clear();
    }

    private async download(
        key: string,
        url: string,
        parser: AssetParser<unknown>,
        options: AssetLoadOptions
    ): Promise<AssetEntry> {
        const signal = options.signal ?? new AbortController().signal;
        const bytes = await TransferManager.instance().downloadArrayBuffer(url, { signal });
        const value = await parser.parse(url, bytes, signal);
        const entry: AssetEntry = {
            key,
            value,
            parser,
            bytes: Math.max(parser.sizeOf?.(value) ?? bytes.byteLength, 0),
            priority: options.priority ?? 0,
            lastUsed: ++this.m_tick,
            refCount: 0,
            pinned: false
        };
        this.m_misses++;
        this.m_entries.set(key, entry);
        this.evict();
        return entry;
    }

    /**
     * Evicts unreferenced, unpinned entries (lowest priority, then least
     * recently used) until the capacity is satisfied. Over-capacity is
     * tolerated when every remaining entry is still referenced.
     */
    private evict(): void {
        let total = 0;
        for (const entry of this.m_entries.values()) {
            total += entry.bytes;
        }
        if (total <= this.m_maxBytes) {
            return;
        }
        const candidates = [...this.m_entries.values()]
            .filter(entry => entry.refCount === 0 && !entry.pinned)
            .sort((a, b) => a.priority - b.priority || a.lastUsed - b.lastUsed);
        for (const entry of candidates) {
            if (total <= this.m_maxBytes) {
                break;
            }
            entry.parser.dispose?.(entry.value);
            this.m_entries.delete(entry.key);
            total -= entry.bytes;
        }
    }
}
