/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import { ImpostorAtlasLoader } from "../src/hlod/ImpostorAtlasLoader";
import { parseImpostorInstances, parseImpostorMeta } from "../src/hlod/ImpostorMeta";

function sampleMeta(): Record<string, unknown> {
    return {
        version: 1,
        schema: "flywave.impostor.ue59.v1",
        generator: "flywave-hlod test",
        species: "oak",
        framesXY: 8,
        frameCount: 64,
        impostorType: "upper-hemisphere",
        depthConvention: "ue-frame-depth",
        normalSpace: "object-z-up",
        upAxis: "z",
        pivot: {
            origin: [0, 0, 5],
            offsetVector: [0, 0, 5],
            objectRadius: 10,
            scaledSize: 20,
            centerXYOnMeshPivot: false,
            meshScale: [1, 1, 1]
        },
        textures: {
            baseColor: { url: "oak.basecolor.png", width: 2048, height: 2048 },
            normal: { url: "oak.normal.png", width: 2048, height: 2048 }
        },
        depth: { channel: "normal.a", parallaxMode: "single-sample" },
        material: {
            opacityMaskClipValue: 0.5,
            maskOffset: 0,
            doubleSided: true,
            shadingModel: "two-sided-foliage",
            constantSpecular: 0.5,
            constantRoughness: 0.5,
            constantOpacity: 1,
            parallaxMode: "single-sample"
        },
        bake: { atlasResolution: 2048, atlasResolutionPerFrame: 256 },
        futureField: "ignored for forward compatibility"
    };
}

function sampleInstances(): Record<string, unknown> {
    return {
        version: 1,
        assets: [
            {
                species: "oak",
                asset: "../species/oak.impostor.json",
                instances: [
                    {
                        translation: [1, 2, 3],
                        rotation: [0, 0, 0, 1],
                        scale: [1, 1, 1]
                    }
                ]
            }
        ]
    };
}

describe("HLOD impostor data contract", () => {
    it("parses impostor.json with forward-compatible unknown fields", () => {
        const meta = parseImpostorMeta(sampleMeta(), "oak.impostor.json");
        assert.equal(meta.version, 1);
        assert.equal(meta.framesXY, 8);
        assert.equal(meta.frameCount, 64);
        assert.equal(meta.depthConvention, "ue-frame-depth");
        assert.equal(meta.normalSpace, "object-z-up");
        assert.equal(meta.upAxis, "z");
        assert.equal(meta.impostorType, "upper-hemisphere");
        assert.equal(meta.bake?.atlasResolutionPerFrame, 256);
        assert.deepEqual(meta.pivot.offsetVector, [0, 0, 5]);
    });

    it("rejects missing or mismatched top-level enum declarations", () => {
        for (const [key, value] of [
            ["depthConvention", "other-depth"],
            ["normalSpace", "tangent"],
            ["upAxis", "y"]
        ] as const) {
            const bad = sampleMeta();
            bad[key] = value;
            assert.throws(
                () => parseImpostorMeta(bad),
                /expected one of/,
                `should reject ${key}=${value}`
            );
            delete bad[key];
            assert.throws(() => parseImpostorMeta(bad), /expected one of/);
        }
    });

    it("rejects missing required fields and inconsistent sizes", () => {
        const noTextures = sampleMeta();
        delete noTextures.textures;
        assert.throws(() => parseImpostorMeta(noTextures), /textures/);
        const badCount = sampleMeta();
        badCount.frameCount = 63;
        assert.throws(() => parseImpostorMeta(badCount), /framesXY\^2/);
        const badRadius = sampleMeta();
        (badRadius.pivot as Record<string, unknown>).scaledSize = 19;
        assert.throws(() => parseImpostorMeta(badRadius), /2 \* objectRadius/);
        const absolute = sampleMeta();
        (absolute.textures as Record<string, unknown>).baseColor = {
            url: "http://example.invalid/secret.png"
        };
        assert.throws(() => parseImpostorMeta(absolute), /must be relative/);
    });

    it("parses instances.json and rejects unsafe asset paths", () => {
        const payload = parseImpostorInstances(sampleInstances());
        assert.equal(payload.version, 1);
        assert.equal(payload.assets.length, 1);
        assert.equal(payload.assets[0].species, "oak");
        assert.equal(payload.assets[0].asset, "../species/oak.impostor.json");
        assert.deepEqual(payload.assets[0].instances[0].translation, [1, 2, 3]);
        const bad = sampleInstances();
        (bad.assets as Record<string, unknown>[])[0].asset = "http://evil/impostor.json";
        assert.throws(() => parseImpostorInstances(bad), /must be relative/);
    });

    it("reference-counts shared atlases and preserves texture color spaces", async () => {
        const originalFetch = globalThis.fetch;
        const pngBytes = Uint8Array.from(
            atob(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
            ),
            c => c.charCodeAt(0)
        );
        globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
            const url = String(input);
            if (url === "oak.impostor.json") {
                return new Response(JSON.stringify(sampleMeta()), {
                    status: 200,
                    headers: { "Content-Type": "application/json" }
                });
            }
            if (url === "oak.basecolor.png" || url === "oak.normal.png") {
                return new Response(pngBytes, { status: 200 });
            }
            return new Response(null, { status: 404 });
        }) as typeof fetch;
        try {
            const loader = new ImpostorAtlasLoader();
            const [a, b] = await Promise.all([
                loader.loadAsset("oak.impostor.json"),
                loader.loadAsset("oak.impostor.json")
            ]);
            assert.strictEqual(a, b);
            assert.equal(loader.loadedCount, 1);
            assert.equal(a.baseColor.colorSpace, "srgb");
            assert.equal(a.normalDepth.colorSpace, "");
            assert.equal(a.baseColor.flipY, false);
            assert.equal(a.normalDepth.flipY, false);
            loader.releaseAsset(a);
            assert.equal(loader.loadedCount, 1);
            loader.releaseAsset(b);
            assert.equal(loader.loadedCount, 0);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});
