/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import { type NaniteResourceMeta, NaniteResource } from "../src/composing/nanite/NaniteResource";

/**
 * Page-availability generation counter (`pageBitmapGeneration`).
 *
 * The GPU cut's per-frame availability upload can be gated on this counter.
 * A bitmap snapshot comparison is not enough: evicting a page and decoding it
 * again inside one frame leaves the bitmap words identical while the cluster
 * arena bases changed. Every mark/unmark must bump the counter, so consumers
 * see any change even when the words happen to match.
 */

const HEADER_BYTES = 10 * 4; // posMin xyz, posScale xyz, uvMin xy, uvScale xy
const RECORD_BYTES = 12; // position codes (2 words) + packed normal
const PAGE_VERTICES = 1;

/** One cluster on page 0 with a single vertex (no UV, no wind). */
function buildResource(): NaniteResource {
    const structure = new Uint8Array(40);
    const view = new DataView(structure.buffer);
    view.setUint16(0, 0, true); // clusterPage[0] = 0
    // clusterRange[0] = [vertexOffset, vertexCount, indexOffset, indexCount]
    view.setUint32(4, 0, true);
    view.setUint32(8, PAGE_VERTICES, true);
    view.setUint32(12, 0, true);
    view.setUint32(16, 3, true);
    // clusterMisc[0] = [mipLevel, sectionIndex, generatingGroup, consumerGroup]
    view.setUint32(20, 0, true);
    view.setUint32(24, 0, true);
    view.setUint32(28, 0xffffffff, true);
    view.setUint32(32, 0xffffffff, true);
    const meta: NaniteResourceMeta = {
        format: "flywave-nanite",
        version: 1,
        upAxis: "y",
        vertexCount: PAGE_VERTICES,
        indexCount: 3,
        clusters: 1,
        groups: 1,
        rootClusters: [0],
        boundsMin: [0, 0, 0],
        boundsMax: [1, 1, 1],
        hasUVs: false,
        hasWind: false,
        materials: [],
        textures: [],
        sections: {
            clusterPage: { type: "Uint16Array", offset: 0, bytes: 2 },
            clusterRange: { type: "Uint32Array", offset: 4, bytes: 16 },
            clusterMisc: { type: "Uint32Array", offset: 20, bytes: 16 }
        },
        pages: [{ file: "page0.bin", bytes: HEADER_BYTES + RECORD_BYTES }],
        globalStep: 0,
        globalOrigin: [0, 0, 0],
        quantStepMax: 1
    };
    return new NaniteResource(meta, structure);
}

/** Encodes one cluster: quantization header + one zero vertex record. */
function buildPage(): Uint8Array {
    const bytes = new Uint8Array(HEADER_BYTES + PAGE_VERTICES * RECORD_BYTES);
    const view = new DataView(bytes.buffer);
    for (let a = 0; a < 3; a++) {
        view.setFloat32(12 + a * 4, 1, true); // posScale = (1, 1, 1)
    }
    view.setFloat32(32, 1, true); // uvScale.x
    view.setFloat32(36, 1, true); // uvScale.y
    return bytes;
}

describe("NaniteResource pageBitmapGeneration (availability changes)", () => {
    it("is zero at construction", () => {
        assert.equal(buildResource().pageBitmapGeneration, 0);
    });

    it("bumps once when a page is marked loaded", () => {
        const resource = buildResource();
        resource.markPageLoaded(0);
        assert.equal(resource.pageBitmapGeneration, 1);
        assert.isTrue(resource.isPageLoaded(0));
    });

    it("bumps once when a page is unmarked", () => {
        const resource = buildResource();
        resource.markPageLoaded(0);
        resource.unmarkPageLoaded(0);
        assert.equal(resource.pageBitmapGeneration, 2);
        assert.isFalse(resource.isPageLoaded(0));
    });

    it("decodePage bumps it exactly once", () => {
        const resource = buildResource();
        assert.equal(resource.pageBitmapGeneration, 0);
        resource.decodePage(0, buildPage());
        assert.equal(resource.pageBitmapGeneration, 1);
        assert.isTrue(resource.isPageLoaded(0));
        // A page that is not loaded has no arena range: freePage is a no-op.
        resource.freePage(1);
        assert.equal(resource.pageBitmapGeneration, 1);
    });

    it("never decreases across mark / unmark / decode / evict", () => {
        const resource = buildResource();
        const seen: number[] = [resource.pageBitmapGeneration];
        resource.markPageLoaded(0);
        seen.push(resource.pageBitmapGeneration);
        resource.unmarkPageLoaded(0);
        seen.push(resource.pageBitmapGeneration);
        resource.decodePage(0, buildPage());
        seen.push(resource.pageBitmapGeneration);
        resource.freePage(0);
        seen.push(resource.pageBitmapGeneration);
        for (let i = 1; i < seen.length; i++) {
            assert.isAbove(seen[i], seen[i - 1], `step ${i}`);
        }
        assert.deepEqual(seen, [0, 1, 2, 3, 4]);
    });
});
