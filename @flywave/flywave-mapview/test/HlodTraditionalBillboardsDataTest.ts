/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import { ClampToEdgeWrapping, RepeatWrapping } from "three/webgpu";

import { ImpostorAtlasLoader } from "../src/hlod/ImpostorAtlasLoader";
import { parseImpostorMeta } from "../src/hlod/ImpostorMeta";
import {
    type TraditionalBillboardsCards,
    parseTraditionalBillboardsCards
} from "../src/hlod/TraditionalBillboardsMeta";
import { createTraditionalBillboardsGeometry } from "../src/hlod/TraditionalBillboardsHlodProxy";
import { getTraditionalBillboardsNoiseValues } from "../src/hlod/TraditionalBillboardsNoise";

const FIXTURE_BASE = "/base/@flywave/flywave-mapview/test/fixtures/tradbb-golden";

async function readFixture(name: string): Promise<Record<string, unknown>> {
    const response = await fetch(`${FIXTURE_BASE}/${name}`);
    assert.isTrue(response.ok, `failed to fetch ${name}`);
    return (await response.json()) as Record<string, unknown>;
}

describe("HLOD traditional-billboards golden fixture and contract", () => {
    let metaJson: Record<string, unknown>;
    let cardsJson: Record<string, unknown>;
    let tangentsJson: Record<string, unknown>;
    let micJson: Record<string, unknown>;

    before(async () => {
        metaJson = await readFixture("impostor.json");
        cardsJson = await readFixture("cards.json");
        tangentsJson = await readFixture("tangents.json");
        micJson = await readFixture("Fir_MIC_full.json");
    });

    it("parses impostor.json with the corrected contract defaults", () => {
        const meta = parseImpostorMeta(metaJson, "fir.impostor.json");
        assert.equal(meta.impostorType, "traditional-billboards");
        assert.equal(meta.framesXY, 3);
        assert.equal(meta.frameCount, 9);
        assert.closeTo(meta.pivot.objectRadius, 0.68961235, 1e-6);
        assert.closeTo(meta.pivot.scaledSize, 2 * meta.pivot.objectRadius, 1e-6);
        assert.deepEqual(meta.pivot.offsetVector, [0, 0, 0.65036896]);
        const cfg = meta.traditionalBillboards;
        assert.isDefined(cfg);
        assert.deepEqual(cfg!.cards, {
            url: "cards.json",
            cardCount: 9,
            vertexCount: 81,
            triangleCount: 72
        });
        assert.deepEqual(cfg!.atlas, { rowOrder: "top-left-v-down", wrap: "repeat" });
        const m = cfg!.material;
        assert.equal(m.parallaxMode, "none");
        assert.equal(m.doubleSided, false);
        assert.equal(m.constantOpacity, 0.5);
        assert.equal(m.maxSteps, 256);
        assert.closeTo(m.spriteExpansion, 0.35, 1e-5);
        // UE MIC `Backfacing Quad Bias = 8` is in centimetres; the baked
        // metre-space contract stores 0.08 (runtime math reads this value).
        assert.closeTo(m.backfacingQuadBias, 0.08, 1e-6);
        assert.closeTo(m.scatterMaskMin, 0.35, 1e-5);
        assert.closeTo(m.scatterMaskLength, 0.5, 1e-6);
        assert.deepEqual(m.subsurfaceColor, [1, 1, 1, 1.5]);
        // Cross-check against UE MIC full dump.
        const scalars = micJson.scalars as Record<string, number>;
        assert.closeTo(meta.pivot.scaledSize * 100, scalars["Default Mesh Size"], 1e-3);
        assert.closeTo(m.maxSteps, scalars.MaxSteps, 1e-5);
        assert.closeTo(m.spriteExpansion, scalars["Sprite Expansion"], 1e-5);
        assert.closeTo(m.constantOpacity, scalars.Opacity, 1e-5);
        const micSss = (micJson.vectors as Record<string, number[]>).SubsurfaceColor;
        assert.deepEqual([...m.subsurfaceColor], micSss);
    });

    it("parses cards.json (81 verts / 72 tris) with UE V-up +2 top-card UV", () => {
        const cards = parseTraditionalBillboardsCards(cardsJson, "cards.json");
        assert.equal(cards.version, 1);
        assert.equal(cards.species, "Fir");
        assert.equal(cards.cardCount, 9);
        assert.equal(cards.verticesPerCard, 9);
        assert.equal(cards.position.length, 81);
        assert.equal(cards.normal.length, 81);
        assert.equal(cards.tangentX.length, 81);
        assert.equal(cards.flipTangentY.length, 81);
        assert.equal(cards.uv0.length, 81);
        assert.equal(cards.index.length, 72);
        // UE truth T3: top view card (frame 4) center UV = (2.4995, 2.4995),
        // wraps to frame cell (1,1) under RepeatWrapping.
        const topCenter = cards.uv0[4 * 9];
        assert.closeTo(topCenter[0], 2.499498, 1e-6);
        assert.closeTo(topCenter[1], 2.499498, 1e-6);
        const wrapped = [
            topCenter[0] - Math.floor(topCenter[0]),
            topCenter[1] - Math.floor(topCenter[1])
        ];
        assert.deepEqual(
            wrapped.map(x => Math.floor(x * 3)),
            [1, 1]
        );
        // UE truth T3: card center vertex == 1x OffsetVector (not 2x).
        assert.deepEqual([...cards.position[0]], [0, 0, 0.65036896]);
        // All card vertices finite, indices in range.
        for (const v of [...cards.position, ...cards.normal, ...cards.tangentX, ...cards.uv0]) {
            for (const x of v) assert.isTrue(Number.isFinite(x));
        }
        for (const tri of cards.index) {
            for (const idx of tri) {
                assert.isAtLeast(idx, 0);
                assert.isBelow(idx, 81);
            }
        }
        assert.isTrue(cards.flipTangentY.every(flag => flag === false));
    });

    it("matches UE LOD1 tangents and uploads 9-card BufferGeometry", () => {
        const cards = parseTraditionalBillboardsCards(cardsJson, "cards.json");
        const ueVertices = tangentsJson.vertices as Record<string, unknown>[];
        assert.equal(ueVertices.length, 81);
        for (let i = 0; i < 81; i++) {
            const t = ueVertices[i];
            for (let k = 0; k < 3; k++) {
                assert.closeTo(
                    cards.tangentX[i][k],
                    (t.tangent_x as number[])[k],
                    0.003,
                    `tangentX mismatch at vertex ${i} comp ${k}`
                );
            }
            for (let k = 0; k < 3; k++) {
                assert.closeTo(
                    cards.normal[i][k],
                    (t.tangent_z_normal as number[])[k],
                    0.003,
                    `normal mismatch at vertex ${i} comp ${k}`
                );
            }
        }
        const geometry = createTraditionalBillboardsGeometry(cards);
        assert.equal(geometry.getAttribute("position").count, 81);
        assert.equal(geometry.getAttribute("normal").count, 81);
        assert.equal(geometry.getAttribute("tangentX").count, 81);
        assert.equal(geometry.getAttribute("tangentYFlip").count, 81);
        assert.equal(geometry.getAttribute("uv").count, 81);
        assert.equal(geometry.getIndex()?.count, 216);
        assert.instanceOf(geometry.getIndex()?.array, Uint16Array);
        assert.closeTo(geometry.getAttribute("uv").getX(4 * 9), 2.499498, 1e-6);
        geometry.dispose();
    });

    it("rejects malformed traditionalBillboards metadata and cards", () => {
        const badType = { ...metaJson, impostorType: "upper-hemisphere" };
        assert.throws(() => parseImpostorMeta(badType), /traditionalBillboards/);
        const threeByThree = { ...metaJson, framesXY: 4, frameCount: 16 };
        assert.throws(
            () => parseImpostorMeta(threeByThree),
            /expected 3 for traditional-billboards/
        );
        for (const badKey of ["cards", "atlas", "material"] as const) {
            const bad = {
                ...metaJson,
                traditionalBillboards: {
                    ...(metaJson.traditionalBillboards as Record<string, unknown>)
                }
            };
            delete (bad.traditionalBillboards as Record<string, unknown>)[badKey];
            assert.throws(() => parseImpostorMeta(bad), new RegExp(badKey));
        }
        const badMode = {
            ...metaJson,
            traditionalBillboards: {
                ...(metaJson.traditionalBillboards as Record<string, unknown>),
                material: {
                    ...((metaJson.traditionalBillboards as Record<string, unknown>)
                        .material as Record<string, unknown>),
                    parallaxMode: "multi-iteration"
                }
            }
        };
        assert.throws(() => parseImpostorMeta(badMode), /expected one of/);
        const badRowOrder = {
            ...metaJson,
            traditionalBillboards: {
                ...(metaJson.traditionalBillboards as Record<string, unknown>),
                atlas: { rowOrder: "ue-image", wrap: "repeat" }
            }
        };
        assert.throws(() => parseImpostorMeta(badRowOrder), /top-left-v-down/);

        assert.throws(
            () => parseTraditionalBillboardsCards({ ...cardsJson, cardCount: 8 }, "cards.json"),
            /expected 9/
        );
        const nonFinite = { ...cardsJson, position: [...(cardsJson.position as number[][])] };
        nonFinite.position[0] = [Number.NaN, 0, 0];
        assert.throws(() => parseTraditionalBillboardsCards(nonFinite), /finite number/);
        const badIndex = { ...cardsJson, index: [...(cardsJson.index as number[][])] };
        badIndex.index[0] = [0, 1, 999];
        assert.throws(() => parseTraditionalBillboardsCards(badIndex), /out of range/);
        const badUv = { ...cardsJson, uv0: [...(cardsJson.uv0 as number[][])] };
        badUv.uv0[0] = [0.5];
        assert.throws(() => parseTraditionalBillboardsCards(badUv), /length 2/);
    });

    it("loads traditional atlas with RepeatWrapping and keeps octahedral clamp", async () => {
        const originalFetch = globalThis.fetch;
        const pngBase64 =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8" +
            "z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        const pngBytes = Uint8Array.from(atob(pngBase64), c => c.charCodeAt(0));
        globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
            const url = String(input);
            if (url === "trad.impostor.json") {
                return new Response(JSON.stringify(metaJson), { status: 200 });
            }
            if (url === "octa.impostor.json") {
                const oct = {
                    ...metaJson,
                    impostorType: "upper-hemisphere",
                    framesXY: 4,
                    frameCount: 16,
                    bake: { atlasResolution: 2048, atlasResolutionPerFrame: 512 }
                };
                delete (oct as Record<string, unknown>).traditionalBillboards;
                return new Response(JSON.stringify(oct), { status: 200 });
            }
            if (url.endsWith(".png")) return new Response(pngBytes, { status: 200 });
            return new Response(null, { status: 404 });
        }) as typeof fetch;
        try {
            const loader = new ImpostorAtlasLoader();
            const trad = await loader.loadAsset("trad.impostor.json");
            assert.equal(trad.baseColor.wrapS, RepeatWrapping);
            assert.equal(trad.baseColor.wrapT, RepeatWrapping);
            assert.equal(trad.normalDepth.wrapS, RepeatWrapping);
            assert.equal(trad.baseColor.colorSpace, "srgb");
            assert.equal(trad.normalDepth.colorSpace, "");
            const oct = await loader.loadAsset("octa.impostor.json");
            assert.equal(oct.baseColor.wrapS, ClampToEdgeWrapping);
            assert.equal(oct.normalDepth.wrapT, ClampToEdgeWrapping);
            loader.releaseAsset(trad);
            loader.releaseAsset(oct);
            assert.equal(loader.loadedCount, 0);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it("embeds UE Good64x64TilingNoiseHighFreq without external files", () => {
        const noise = getTraditionalBillboardsNoiseValues();
        assert.equal(noise.length, 64 * 64);
        assert.isAtLeast(Math.min(...noise), 0);
        assert.isAtMost(Math.max(...noise), 1);
        const mean = noise.reduce((a, b) => a + b, 0) / noise.length;
        assert.closeTo(mean, 128 / 255, 0.01);
    });
});
