/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import { type NaniteResourceMeta, NaniteResource } from "../src/composing/nanite/NaniteResource";

/**
 * The generator's per-vertex page record is base record (12 B: two position
 * code words + packed normal) → UV (4 B when the asset has UVs) → wind record
 * (24 B) — `quantize.cpp EncodeClusterVertices` advances `byte` by
 * `kVertexRecordBytes`, then `kVertexUvBytes`, then writes the wind fields.
 * The runtime used to add only the UV size when locating the wind record, so
 * it decoded the position code / normal as the wind weight and anchors (the
 * SpeedTree wind channel was garbage, not just offset).
 *
 * These tests build a one-cluster / one-page resource by hand with the same
 * header and record layout and assert the decoded values are the encoded ones.
 */

const CLUSTER_COUNT = 1;
const PAGE_VERTEX_COUNT = 3;
const HEADER_FLOATS = 10; // posMin xyz, posScale xyz, uvMin xy, uvScale xy
const WIND_HEADER_FLOATS = 6; // anchorMin xyz, anchorScale xyz
const HEADER_BYTES = (HEADER_FLOATS + WIND_HEADER_FLOATS) * 4; // 64
const RECORD_BYTES = 12;
const UV_BYTES = 4;
const WIND_BYTES = 24;

const POS_MIN = [10, 20, 30];
const POS_SCALE = [1 / 1024, 1 / 1024, 1 / 1024];
const UV_MIN = [0.25, 0.5];
const UV_SCALE = [1 / 65536, 1 / 32768];
const ANCHOR_MIN = [0, 0.5, -2];
const ANCHOR_SCALE = [1 / 1024, 1 / 2048, 1 / 1024];

interface WindVertex {
    /** Quantized position code per axis (decoded = min + q * scale). */
    q: [number, number, number];
    /** Quantized UV pair (hasUVs assets only). */
    uv: [number, number];
    /** Quantized wind fields as written by the generator. */
    weight: number;
    leafScale: number;
    anchors: [number, number, number];
    branch: number;
    grow: number;
    ripple: number;
}

const VERTICES: WindVertex[] = [
    {
        q: [1024, 2048, 3072],
        uv: [16384, 8192],
        weight: 200,
        leafScale: 51,
        anchors: [1024, 4096, 0],
        branch: 0.375,
        grow: 0.125,
        ripple: -0.5
    },
    {
        q: [0, 0, 0],
        uv: [0, 65535],
        weight: 0,
        leafScale: 255,
        anchors: [0, 65535, 512],
        branch: 1,
        grow: -1,
        ripple: 0.25
    },
    {
        q: [2048, 1024, 512],
        uv: [65535, 1],
        weight: 255,
        leafScale: 0,
        anchors: [2047, 1, 1023],
        branch: -0.75,
        grow: 0.5,
        ripple: 2
    }
];

/** Mirrors `EncodeClusterVertices` for an asset with a wind channel. */
function buildPage(vertices: readonly WindVertex[], hasUVs: boolean): Uint8Array {
    const stride = RECORD_BYTES + (hasUVs ? UV_BYTES : 0) + WIND_BYTES;
    const bytes = new Uint8Array(HEADER_BYTES + vertices.length * stride);
    const view = new DataView(bytes.buffer);
    let offset = 0;
    const writeF32 = (value: number): void => {
        view.setFloat32(offset, value, true);
        offset += 4;
    };
    for (const value of POS_MIN) writeF32(value);
    for (const value of POS_SCALE) writeF32(value);
    for (const value of UV_MIN) writeF32(value);
    for (const value of UV_SCALE) writeF32(value);
    for (const value of ANCHOR_MIN) writeF32(value);
    for (const value of ANCHOR_SCALE) writeF32(value);
    for (const vertex of vertices) {
        const [qx, qy, qz] = vertex.q;
        const v0 = (qx | ((qy & 0x7ff) << 21)) >>> 0;
        const v1 = ((qy >>> 11) + qz * 1024) >>> 0;
        view.setUint32(offset, v0, true);
        view.setUint32(offset + 4, v1, true);
        // Octahedral normal quantized to zero (value irrelevant to this test).
        view.setUint32(offset + 8, 0, true);
        offset += RECORD_BYTES;
        if (hasUVs) {
            const [qu, qv] = vertex.uv;
            view.setUint32(offset, (qu | (qv << 16)) >>> 0, true);
            offset += UV_BYTES;
        }
        view.setUint8(offset, vertex.weight);
        view.setUint8(offset + 1, vertex.leafScale);
        view.setUint16(offset + 2, 0, true);
        for (let a = 0; a < 3; a++) {
            view.setUint16(offset + 4 + a * 2, vertex.anchors[a], true);
        }
        view.setUint16(offset + 10, 0, true);
        view.setFloat32(offset + 12, vertex.branch, true);
        view.setFloat32(offset + 16, vertex.grow, true);
        view.setFloat32(offset + 20, vertex.ripple, true);
        offset += WIND_BYTES;
    }
    return bytes;
}

/** One cluster = one page; the structural sections only carry the page routing. */
function buildResource(hasUVs: boolean): NaniteResource {
    // clusterPage u16 at 0, clusterRange u32×4 at 4, clusterMisc u32×4 at 20.
    const structure = new Uint8Array(40);
    const view = new DataView(structure.buffer);
    view.setUint16(0, 0, true);
    // [vertexOffset, vertexCount, indexOffset, indexCount]
    view.setUint32(4, 0, true);
    view.setUint32(8, PAGE_VERTEX_COUNT, true);
    view.setUint32(12, 0, true);
    view.setUint32(16, PAGE_VERTEX_COUNT, true);
    // [mipLevel, sectionIndex, generatingGroup, consumerGroup]
    view.setUint32(20, 0, true);
    view.setUint32(24, 0, true);
    view.setUint32(28, 0xffffffff, true);
    view.setUint32(32, 0xffffffff, true);
    const meta: NaniteResourceMeta = {
        format: "flywave-nanite",
        version: 1,
        upAxis: "y",
        vertexCount: PAGE_VERTEX_COUNT,
        indexCount: PAGE_VERTEX_COUNT,
        clusters: CLUSTER_COUNT,
        groups: 1,
        rootClusters: [0],
        boundsMin: [0, 0, 0],
        boundsMax: [1, 1, 1],
        hasUVs,
        hasWind: true,
        materials: [],
        textures: [],
        sections: {
            clusterPage: { type: "Uint16Array", offset: 0, bytes: 2 },
            clusterRange: { type: "Uint32Array", offset: 4, bytes: 16 },
            clusterMisc: { type: "Uint32Array", offset: 20, bytes: 16 }
        },
        pages: [{ file: "page0.bin", bytes: HEADER_BYTES + PAGE_VERTEX_COUNT * 40 }],
        globalStep: 0,
        globalOrigin: [0, 0, 0],
        quantStepMax: 1
    };
    return new NaniteResource(meta, structure);
}

function closeTo(actual: number, expected: number, message: string): void {
    assert.closeTo(actual, expected, 1e-6, message);
}

describe("NaniteResource wind record (per-vertex layout of quantize.cpp)", () => {
    it("decodes the wind record that follows the base record and the UV pair", () => {
        const resource = buildResource(true);
        resource.decodePage(0, buildPage(VERTICES, true));
        const winds = resource.wind();
        assert.isNotNull(winds);
        const uvs = resource.uvs();
        const positions = resource.positions();
        for (let v = 0; v < VERTICES.length; v++) {
            const vertex = VERTICES[v];
            const at = v * 8;
            closeTo(winds![at], vertex.weight / 255, `v${v} weight`);
            closeTo(winds![at + 1], vertex.branch, `v${v} branch direction`);
            for (let a = 0; a < 3; a++) {
                closeTo(
                    winds![at + 2 + a],
                    ANCHOR_MIN[a] + vertex.anchors[a] * ANCHOR_SCALE[a],
                    `v${v} anchor ${a}`
                );
            }
            closeTo(winds![at + 5], vertex.leafScale / 255, `v${v} leaf scale`);
            closeTo(winds![at + 6], vertex.grow, `v${v} grow direction`);
            closeTo(winds![at + 7], vertex.ripple, `v${v} ripple direction`);
            // The base record / UV decode is unchanged by the fix: positions and
            // UVs must still land at the same slots.
            for (let a = 0; a < 3; a++) {
                closeTo(
                    positions[v * 3 + a],
                    POS_MIN[a] + vertex.q[a] * POS_SCALE[a],
                    `v${v} p${a}`
                );
            }
            closeTo(uvs![v * 2], UV_MIN[0] + vertex.uv[0] * UV_SCALE[0], `v${v} u`);
            closeTo(uvs![v * 2 + 1], UV_MIN[1] + vertex.uv[1] * UV_SCALE[1], `v${v} v`);
        }
    });

    it("decodes the wind record directly after the base record when there are no UVs", () => {
        const resource = buildResource(false);
        resource.decodePage(0, buildPage(VERTICES, false));
        const winds = resource.wind();
        assert.isNotNull(winds);
        for (let v = 0; v < VERTICES.length; v++) {
            const vertex = VERTICES[v];
            const at = v * 8;
            closeTo(winds![at], vertex.weight / 255, `v${v} weight`);
            closeTo(winds![at + 1], vertex.branch, `v${v} branch direction`);
            for (let a = 0; a < 3; a++) {
                closeTo(
                    winds![at + 2 + a],
                    ANCHOR_MIN[a] + vertex.anchors[a] * ANCHOR_SCALE[a],
                    `v${v} anchor ${a}`
                );
            }
            closeTo(winds![at + 5], vertex.leafScale / 255, `v${v} leaf scale`);
            closeTo(winds![at + 6], vertex.grow, `v${v} grow direction`);
            closeTo(winds![at + 7], vertex.ripple, `v${v} ripple direction`);
        }
    });
});
