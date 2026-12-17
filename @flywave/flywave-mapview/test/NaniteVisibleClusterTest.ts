/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    NANITE_CULLING_FLAG,
    NANITE_MAX_INSTANCES_BITS,
    NANITE_POOL_CLUSTER_REF_BITS,
    NANITE_MAX_VIEWS_PER_CULL_RASTERIZE_PASS_BITS,
    NANITE_NUM_CULLING_FLAG_BITS,
    packVisPixelX,
    packVisibleCluster,
    packVisibleClusterWords,
    unpackVisPixelX,
    unpackVisibleCluster,
    unpackVisibleClusterWords
} from "../src/composing/nanite/NaniteVisibleCluster";

/**
 * Visible-cluster record layout — UE 5.8.4 FVisibleCluster
 * (NaniteDataDecode.ush:44-56, PackVisibleCluster :369-394, BitPacking.ush WriteBits/ReadBits).
 *
 * The GPU kernel writes the closed-form words (packVisibleClusterWords). The
 * generic implementation transcribes UE's bit-by-bit WriteBits. These tests pin
 * the two to each other, so the shader layout can never drift from UE's.
 */

function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

describe("NaniteVisibleCluster", () => {
    describe("constants (NaniteDefinitions.h)", () => {
        it("matches UE flag bits and field widths", () => {
            assert.equal(NANITE_NUM_CULLING_FLAG_BITS, 5);
            assert.equal(NANITE_CULLING_FLAG.TEST_LOD, 0x1);
            assert.equal(NANITE_CULLING_FLAG.USE_HW, 0x2);
            assert.equal(NANITE_CULLING_FLAG.CACHE_AS_STATIC, 0x4);
            assert.equal(NANITE_CULLING_FLAG.ENABLE_WPO, 0x8);
            assert.equal(NANITE_CULLING_FLAG.FALLBACK_RASTER, 0x10);
            assert.equal(NANITE_MAX_VIEWS_PER_CULL_RASTERIZE_PASS_BITS, 12);
            assert.equal(NANITE_MAX_INSTANCES_BITS, 24);
            // NANITE_POOL_CLUSTER_REF_BITS = 32 - NANITE_CLUSTER_MIN_EXPECTED_GPU_SIZE_BITS(9)
            assert.equal(NANITE_POOL_CLUSTER_REF_BITS, 23);
            // 5 + 12 + 24 + 23 = 64: the non-extended record is exactly two dwords
            assert.equal(
                NANITE_NUM_CULLING_FLAG_BITS +
                    NANITE_MAX_VIEWS_PER_CULL_RASTERIZE_PASS_BITS +
                    NANITE_MAX_INSTANCES_BITS +
                    NANITE_POOL_CLUSTER_REF_BITS,
                64
            );
        });
    });

    describe("packVisibleClusterWords vs UE WriteBits", () => {
        it("is bit-identical on hand-computed vectors", () => {
            // flags = TEST_LOD, view 0, instance 0, cluster 0 → dword0 = 1, dword1 = 0
            assert.deepEqual(
                packVisibleCluster({ flags: 1, viewId: 0, instanceId: 0, clusterIndex: 0 }),
                [1, 0]
            );
            assert.deepEqual(
                packVisibleClusterWords({ flags: 1, viewId: 0, instanceId: 0, clusterIndex: 0 }),
                [1, 0]
            );
            // instance = 1<<15 lands entirely in dword1's low bits
            assert.deepEqual(
                packVisibleClusterWords({
                    flags: 0,
                    viewId: 0,
                    instanceId: 1 << 15,
                    clusterIndex: 0
                }),
                [0, 1]
            );
            // cluster = 1 sits at bit 9 of dword1
            assert.deepEqual(
                packVisibleClusterWords({ flags: 0, viewId: 0, instanceId: 0, clusterIndex: 1 }),
                [0, 1 << 9]
            );
            // view = 1 sits at bit 5 of dword0
            assert.deepEqual(
                packVisibleClusterWords({ flags: 0, viewId: 1, instanceId: 0, clusterIndex: 0 }),
                [1 << 5, 0]
            );
        });

        it("is bit-identical on field boundaries", () => {
            const flags = [0, 1, 0x10, 0x1f];
            const views = [0, 1, 0xfff];
            const instances = [0, 1, 0x7fff, 0x8000, 0x123456, 0xfffffe, 0xffffff];
            const clusters = [0, 1, 0x1ff, 0x200, 0x7ffffe, 0x7fffff];
            for (const f of flags) {
                for (const v of views) {
                    for (const i of instances) {
                        for (const c of clusters) {
                            const record = { flags: f, viewId: v, instanceId: i, clusterIndex: c };
                            assert.deepEqual(
                                packVisibleClusterWords(record),
                                packVisibleCluster(record)
                            );
                        }
                    }
                }
            }
        });

        it("is bit-identical on 100k random records", () => {
            const rnd = mulberry32(0x6a11e);
            for (let k = 0; k < 100000; k++) {
                const record = {
                    flags: Math.floor(rnd() * 32),
                    viewId: Math.floor(
                        rnd() * (1 << NANITE_MAX_VIEWS_PER_CULL_RASTERIZE_PASS_BITS)
                    ),
                    instanceId: Math.floor(rnd() * (1 << NANITE_MAX_INSTANCES_BITS)),
                    clusterIndex: Math.floor(rnd() * (1 << NANITE_POOL_CLUSTER_REF_BITS))
                };
                const expected = packVisibleCluster(record);
                const actual = packVisibleClusterWords(record);
                if (expected[0] !== actual[0] || expected[1] !== actual[1]) {
                    assert.fail(`mismatch for ${JSON.stringify(record)}: ${expected} vs ${actual}`);
                }
            }
        });
    });

    describe("unpackVisibleClusterWords vs UE ReadBits", () => {
        it("round-trips every field and equals the UE transcription", () => {
            const rnd = mulberry32(0xb511);
            for (let k = 0; k < 100000; k++) {
                const record = {
                    flags: Math.floor(rnd() * 32),
                    viewId: Math.floor(rnd() * 4096),
                    instanceId: Math.floor(rnd() * (1 << 24)),
                    clusterIndex: Math.floor(rnd() * (1 << 23))
                };
                const [d0, d1] = packVisibleCluster(record);
                assert.deepEqual(unpackVisibleClusterWords(d0, d1), record);
                assert.deepEqual(unpackVisibleCluster(d0, d1), record);
            }
        });

        it("unpacks arbitrary dword pairs identically to UE ReadBits", () => {
            const rnd = mulberry32(0xc0de);
            for (let k = 0; k < 100000; k++) {
                const d0 = Math.floor(rnd() * 4294967296);
                const d1 = Math.floor(rnd() * 4294967296);
                assert.deepEqual(unpackVisibleClusterWords(d0, d1), unpackVisibleCluster(d0, d1));
            }
        });
    });

    describe("range checks", () => {
        it("rejects fields wider than UE allots", () => {
            assert.throws(
                () =>
                    packVisibleClusterWords({
                        flags: 32,
                        viewId: 0,
                        instanceId: 0,
                        clusterIndex: 0
                    }),
                RangeError
            );
            assert.throws(
                () =>
                    packVisibleClusterWords({
                        flags: 0,
                        viewId: 4096,
                        instanceId: 0,
                        clusterIndex: 0
                    }),
                RangeError
            );
            assert.throws(
                () =>
                    packVisibleClusterWords({
                        flags: 0,
                        viewId: 0,
                        instanceId: 1 << 24,
                        clusterIndex: 0
                    }),
                RangeError
            );
            assert.throws(
                () =>
                    packVisibleClusterWords({
                        flags: 0,
                        viewId: 0,
                        instanceId: 0,
                        clusterIndex: 1 << 23
                    }),
                RangeError
            );
            assert.throws(
                () => packVisibleCluster({ flags: -1, viewId: 0, instanceId: 0, clusterIndex: 0 }),
                RangeError
            );
        });
    });

    describe("PackVisPixelX (NaniteDataDecode.ush:890-899)", () => {
        it("is ((visible + 1) << 8) | tri and never zero", () => {
            assert.equal(packVisPixelX(0, 0), 0x100);
            assert.equal(packVisPixelX(5, 127), (6 << 8) | 127);
            assert.equal(packVisPixelX(0x1ffff, 0xff), ((0x1ffff + 1) << 8) | 0xff);
            for (let visible = 0; visible < 300; visible++) {
                for (let tri = 0; tri < 128; tri++) {
                    assert.deepEqual(unpackVisPixelX(packVisPixelX(visible, tri)), {
                        visibleClusterIndex: visible,
                        triIndex: tri
                    });
                }
            }
        });
    });
});
