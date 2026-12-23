/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    BillboardContractError,
    parseBillboardInstances,
    parseBillboardMeta
} from "../src/hlod/BillboardMeta";
import { billboardInstancesJson, billboardMetaJson } from "./HlodBillboardFixture";

function clone(value: Record<string, unknown>): Record<string, unknown> {
    return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function rejects(path: string, mutator: (doc: Record<string, unknown>) => void): void {
    const doc = clone(billboardMetaJson());
    mutator(doc);
    let error: unknown;
    try {
        parseBillboardMeta(doc, "oak.billboard.json");
    } catch (caught) {
        error = caught;
    }
    assert.instanceOf(error, BillboardContractError);
    assert.include((error as BillboardContractError).path, path);
}

describe("HLOD billboard metadata contract v1", () => {
    it("parses the 8 side + 1 top contract fixture", () => {
        const meta = parseBillboardMeta(billboardMetaJson(), "oak.billboard.json");
        assert.equal(meta.version, 1);
        assert.equal(meta.species, "oak");
        assert.equal(meta.upAxis, "z");
        assert.equal(meta.sideViewCount, 8);
        assert.isTrue(meta.includeTopDown);
        assert.equal(meta.bakerVersion, "1.0.0");
        assert.deepEqual(meta.card, { width: 10, bottom: 0, top: 12, topCardHeight: 8 });
        assert.deepEqual(meta.atlas, { columns: 4, rows: 3, frameSize: 256 });
        assert.equal(meta.frames.length, 9);
        assert.equal(meta.frames[0].kind, "side");
        assert.equal(meta.frames[0].yawDegrees, 90);
        assert.closeTo(meta.frames[0].normal[0], -1, 1e-9);
        assert.closeTo(meta.frames[0].normal[1], 0, 1e-9);
        assert.closeTo(meta.frames[0].tangentX[1], 1, 1e-9);
        assert.equal(meta.frames[8].kind, "top");
        assert.isNull(meta.frames[8].yawDegrees);
        assert.deepEqual(meta.frames[8].normal, [0, 0, 1]);
        assert.equal(meta.textures.colorOpacity, "oak.coloropacity.png");
        assert.equal(meta.textures.normalRoughness, "oak.normalroughness.png");
        assert.isNull(meta.textures.subsurface);
        assert.deepEqual(meta.material, {
            opacityMaskClipValue: 0.1,
            twoSided: false,
            shadingModel: "two-sided-foliage",
            ditheredLodTransition: true,
            castShadowAsMasked: false,
            normalMode: "v9"
        });
    });

    it("defaults missing material.normalMode to v9 and rejects unknown values", () => {
        const legacy = clone(billboardMetaJson());
        delete (legacy.material as Record<string, unknown>).normalMode;
        const parsed = parseBillboardMeta(legacy, "oak.billboard.json");
        assert.equal(parsed.material.normalMode, "v9");

        const v78 = clone(billboardMetaJson());
        (v78.material as Record<string, unknown>).normalMode = "v7-v8";
        assert.equal(parseBillboardMeta(v78).material.normalMode, "v7-v8");
        rejects("material.normalMode", d => {
            (d.material as Record<string, unknown>).normalMode = "v10";
        });
    });

    it("accepts side-only metadata with topCardHeight=null and optional subsurface", () => {
        const doc = billboardMetaJson(4, false);
        doc.card = { width: 6, bottom: -1, top: 9, topCardHeight: null };
        doc.textures = {
            colorOpacity: "pine.coloropacity.png",
            normalRoughness: "pine.normalroughness.png",
            subsurface: "pine.subsurface.png"
        };
        const meta = parseBillboardMeta(doc);
        assert.equal(meta.frames.length, 4);
        assert.isNull(meta.card.topCardHeight);
        assert.equal(meta.textures.subsurface, "pine.subsurface.png");
    });

    it("rejects version, upAxis, frame order/count and uvRect violations", () => {
        rejects("version", d => {
            d.version = 2;
        });
        rejects("upAxis", d => {
            d.upAxis = "y";
        });
        rejects("sideViewCount", d => {
            d.sideViewCount = 0;
        });
        rejects("frames", d => {
            if (Array.isArray(d.frames)) d.frames.pop();
        });
        rejects("frames[3].kind", d => {
            (d.frames as Array<Record<string, unknown>>)[3].kind = "top";
        });
        rejects("frames[2].index", d => {
            (d.frames as Array<Record<string, unknown>>)[2].index = 5;
        });
        rejects("frames[0].uvRect", d => {
            (d.frames as Array<Record<string, unknown>>)[0].uvRect = [0.9, 0, 0.5, 0.5];
        });
        rejects("card.top", d => {
            (d.card as Record<string, unknown>).top = -5;
        });
        rejects("card.topCardHeight", d => {
            (d.card as Record<string, unknown>).topCardHeight = null;
        });
        rejects("atlas.columns", d => {
            (d.atlas as Record<string, unknown>).columns = 0;
        });
    });

    it("rejects absolute texture paths and contract v1 material flags", () => {
        rejects("textures.colorOpacity", d => {
            (d.textures as Record<string, unknown>).colorOpacity = "/abs/oak.png";
        });
        rejects("textures.subsurface", d => {
            (d.textures as Record<string, unknown>).subsurface = "https://example.com/s.png";
        });
        rejects("material.opacityMaskClipValue", d => {
            (d.material as Record<string, unknown>).opacityMaskClipValue = 1;
        });
        rejects("material.shadingModel", d => {
            (d.material as Record<string, unknown>).shadingModel = "default-lit";
        });
        rejects("material.ditheredLodTransition", d => {
            (d.material as Record<string, unknown>).ditheredLodTransition = false;
        });
        rejects("material.castShadowAsMasked", d => {
            (d.material as Record<string, unknown>).castShadowAsMasked = true;
        });
    });

    it("shares the exact impostor .instances.json payload parser", () => {
        const payload = parseBillboardInstances(billboardInstancesJson(), "tile.instances.json");
        assert.equal(payload.version, 1);
        assert.equal(payload.assets.length, 1);
        assert.equal(payload.assets[0].asset, "../species/oak.billboard.json");
        assert.deepEqual(payload.assets[0].instances[0].translation, [10, 20, 0]);
    });
});
