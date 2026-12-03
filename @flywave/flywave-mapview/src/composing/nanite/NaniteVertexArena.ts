/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Vertex arena allocator for page-owned vertex data (UE Nanite streaming
 * semantics): pages allocate a contiguous vertex range from a shared arena,
 * free it on eviction. Pure bookkeeping — the arena holds no vertex data;
 * the owner uploads page payloads at the returned base offsets and keeps its
 * own CPU mirror for incremental GPU updates.
 *
 * Three attribute streams (position ×3, normal ×3, uv ×2 floats) share one
 * vertex-slot index: allocation and free-lists are in vertices; per-stream
 * float offsets derive as `base * stride`. Growth doubles the capacity and
 * adds one trailing free range; first-fit allocation coalesces on free, so
 * fragmentation stays bounded without defragmentation.
 */

interface FreeRange {
    offset: number;
    count: number;
}

export class VertexArena {
    private m_capacity: number;
    private readonly m_free: FreeRange[] = [];
    private m_usedVertices = 0;
    /** Times a grow reallocated the arena — callers rebuild GPU buffers. */
    private m_growthCount = 0;

    constructor(initialCapacity = 65536) {
        this.m_capacity = Math.max(1, Math.floor(initialCapacity));
        this.m_free.push({ offset: 0, count: this.m_capacity });
    }

    get capacity(): number {
        return this.m_capacity;
    }
    get usedVertices(): number {
        return this.m_usedVertices;
    }
    get growthCount(): number {
        return this.m_growthCount;
    }

    /**
     * Allocates `vertexCount` contiguous slots, growing the arena when no free
     * gap fits. Returns the base slot index.
     */
    alloc(vertexCount: number): number {
        const count = Math.max(1, Math.floor(vertexCount));
        // First fit over the offset-sorted free list.
        for (let i = 0; i < this.m_free.length; i++) {
            const range = this.m_free[i];
            if (range.count < count) {
                continue;
            }
            const base = range.offset;
            if (range.count === count) {
                this.m_free.splice(i, 1);
            } else {
                range.offset += count;
                range.count -= count;
            }
            this.m_usedVertices += count;
            return base;
        }
        // Grow: double until the tail gap fits (the last free range, if any,
        // ends at capacity; grow appends one fresh trailing range).
        let grow = Math.max(this.m_capacity, count);
        while (grow < count) {
            grow *= 2;
        }
        const newCapacity = this.m_capacity + grow;
        const tail = this.m_free[this.m_free.length - 1];
        if (tail && tail.offset + tail.count === this.m_capacity) {
            tail.count += grow;
        } else {
            this.m_free.push({ offset: this.m_capacity, count: grow });
        }
        this.m_capacity = newCapacity;
        this.m_growthCount++;
        return this.alloc(count);
    }

    /** Returns a freed range back to the arena, coalescing with neighbours. */
    free(base: number, vertexCount: number): void {
        const count = Math.max(1, Math.floor(vertexCount));
        this.m_usedVertices = Math.max(0, this.m_usedVertices - count);
        const range: FreeRange = { offset: base, count };
        const at = this.m_free.findIndex(r => r.offset > base);
        const index = at === -1 ? this.m_free.length : at;
        this.m_free.splice(index, 0, range);
        // Coalesce with the previous and next gaps.
        const prev = this.m_free[index - 1];
        if (prev && prev.offset + prev.count === base) {
            prev.count += count;
            this.m_free.splice(index, 1);
            if (this.m_free[index] && prev.offset + prev.count === this.m_free[index].offset) {
                prev.count += this.m_free[index].count;
                this.m_free.splice(index, 1);
            }
            return;
        }
        const next = this.m_free[index + 1];
        if (next && base + count === next.offset) {
            range.count += next.count;
            this.m_free.splice(index + 1, 1);
        }
    }
}
