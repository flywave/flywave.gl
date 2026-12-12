/* Copyright (C) 2025 flywave.gl contributors */

import { TransferManager } from "@flywave/flywave-transfer-manager";
import * as chai from "chai";
import chai_as_promised from "chai-as-promised";
import * as sinon from "sinon";

import { NaniteContainer } from "../src/composing/nanite/NaniteContainer";

chai.use(chai_as_promised);
const { assert, expect } = chai;

const URL = "https://example.com/tree.nanite";
const MAGIC = "FWNANITE";
const HEADER_BYTES = 64;
const TOC_ENTRY_BYTES = 40;
const ALIGN = 4096;
const KIND_MANIFEST = 1;
const KIND_STRUCTURE = 2;
const KIND_PAGE = 3;
const KIND_TEXTURE = 4;
const STRUCTURE_BYTES = new Uint8Array([1, 2, 3, 4]);
const PAGE_BYTES = new Uint8Array([5, 6, 7, 8]);
const TEXTURE_BYTES = new Uint8Array([9, 10, 11, 12]);

interface ContainerOptions {
    /** Container version word at header offset 8. */
    headerVersion: number;
    /** Manifest `version`; defaults to the header version. */
    manifestVersion?: number;
}

function writeU32(view: DataView, offset: number, value: number): void {
    view.setUint32(offset, value >>> 0, true);
}

function writeU64(view: DataView, offset: number, value: number): void {
    view.setUint32(offset, value >>> 0, true);
    view.setUint32(offset + 4, Math.floor(value / 0x100000000) >>> 0, true);
}

function align(value: number, alignment: number): number {
    return Math.ceil(value / alignment) * alignment;
}

/**
 * Mirrors `packNaniteContainer` (`flywave-nanite-tools/src/container.cpp`) so the
 * reader is exercised against the real header / TOC / 4 KB-aligned payload layout.
 * The version words are parameterized so rejection of every non-v1 version
 * (including legacy v4) can be tested.
 */
function buildContainer({
    headerVersion,
    manifestVersion = headerVersion
}: ContainerOptions): Uint8Array {
    const manifest = new TextEncoder().encode(
        JSON.stringify({
            format: "flywave-nanite",
            version: manifestVersion,
            pages: [{ file: "tree.p0.bin", bytes: PAGE_BYTES.byteLength }],
            textures: [{ file: "tree.tex0.png", mime: "image/png" }]
        })
    );
    const payloads = [
        { kind: KIND_MANIFEST, index: 0, bytes: manifest },
        { kind: KIND_STRUCTURE, index: 0, bytes: STRUCTURE_BYTES },
        { kind: KIND_PAGE, index: 0, bytes: PAGE_BYTES },
        { kind: KIND_TEXTURE, index: 0, bytes: TEXTURE_BYTES }
    ];

    const tocBytes = payloads.length * TOC_ENTRY_BYTES;
    let cursor = align(HEADER_BYTES + tocBytes, ALIGN);
    const placed = payloads.map(payload => {
        const offset = cursor;
        cursor = align(cursor + payload.bytes.byteLength, ALIGN);
        return { ...payload, offset };
    });

    const bytes = new Uint8Array(cursor);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < MAGIC.length; i++) {
        bytes[i] = MAGIC.charCodeAt(i);
    }
    writeU32(view, 8, headerVersion);
    writeU32(view, 12, 1); // CONTAINER_FLAG_EMBEDDED_TEXTURES
    writeU32(view, 16, HEADER_BYTES);
    writeU32(view, 20, HEADER_BYTES);
    writeU32(view, 24, tocBytes);
    writeU32(view, 28, payloads.length);
    writeU64(view, 32, bytes.byteLength);

    let toc = HEADER_BYTES;
    for (const payload of placed) {
        writeU32(view, toc, payload.kind);
        writeU32(view, toc + 4, payload.index);
        writeU32(view, toc + 8, 0); // codec: raw
        writeU32(view, toc + 12, 0); // flags
        writeU64(view, toc + 16, payload.offset);
        writeU64(view, toc + 24, payload.bytes.byteLength);
        writeU64(view, toc + 32, payload.bytes.byteLength);
        bytes.set(payload.bytes, payload.offset);
        toc += TOC_ENTRY_BYTES;
    }
    return bytes;
}

/** Serves `bytes` from `TransferManager.download` with 206 + Content-Range, Range-aware. */
function serveBytes(bytes: Uint8Array): sinon.SinonStub {
    return sinon
        .stub(TransferManager.instance(), "download")
        .callsFake(async (_url: RequestInfo, init?: RequestInit): Promise<Response> => {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range ?? "");
            if (!match) {
                throw new Error(`unexpected Range header: ${headers.Range}`);
            }
            const start = Number(match[1]);
            const end = Math.min(Number(match[2]), bytes.byteLength - 1);
            const slice = bytes.subarray(start, end + 1);
            return {
                status: 206,
                headers: {
                    get: (name: string) =>
                        name === "Content-Range"
                            ? `bytes ${start}-${end}/${bytes.byteLength}`
                            : null
                },
                arrayBuffer: async () => slice.slice().buffer as ArrayBuffer
            } as unknown as Response;
        });
}

describe("NaniteContainer", function () {
    let download: sinon.SinonStub | undefined;

    afterEach(function () {
        download?.restore();
        download = undefined;
    });

    it("opens a minimal v1 container", async function () {
        const bytes = buildContainer({ headerVersion: 1 });
        download = serveBytes(bytes);

        const container = await NaniteContainer.open(URL);

        assert.equal(container.meta.format, "flywave-nanite");
        assert.equal(container.meta.version, 1);
        assert.equal(container.fileBytes, bytes.byteLength);
        assert.deepEqual(await container.readStructure(), STRUCTURE_BYTES);
        assert.deepEqual(await container.readPage(0), PAGE_BYTES);
        assert.deepEqual(await container.readTexture(0), {
            bytes: TEXTURE_BYTES,
            mime: "image/png"
        });
    });

    it("rejects a legacy v4 container", async function () {
        const bytes = buildContainer({ headerVersion: 4 });
        download = serveBytes(bytes);

        await expect(NaniteContainer.open(URL)).to.be.rejectedWith(
            /Nanite 容器版本 4 不受支持.*legacy v4 已停止支持.*只接受 v1/
        );
    });

    for (const version of [2, 3, 5]) {
        it(`rejects container version ${version}`, async function () {
            download = serveBytes(buildContainer({ headerVersion: version }));

            await expect(NaniteContainer.open(URL)).to.be.rejectedWith(
                new RegExp(`Nanite 容器版本 ${version} 不受支持.*只接受 v1`)
            );
        });
    }

    it("rejects a legacy v4 manifest", async function () {
        download = serveBytes(buildContainer({ headerVersion: 1, manifestVersion: 4 }));

        await expect(NaniteContainer.open(URL)).to.be.rejectedWith(
            /Nanite 容器版本 4 不受支持.*legacy v4 已停止支持.*只接受 v1/
        );
    });

    it("rejects a manifest version outside the supported set", async function () {
        download = serveBytes(buildContainer({ headerVersion: 1, manifestVersion: 5 }));

        await expect(NaniteContainer.open(URL)).to.be.rejectedWith(
            /Nanite 容器版本 5 不受支持.*只接受 v1/
        );
    });
});
