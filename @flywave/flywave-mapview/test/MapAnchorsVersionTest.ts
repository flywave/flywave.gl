/* Copyright (C) 2026 flywave.gl contributors */

import { assert } from "chai";
import { Group } from "three/webgpu";

import { MapAnchors } from "../src/MapAnchors";

describe("MapAnchors version", () => {
    it("increments on add, remove and clear so the engine can prewarm new content", () => {
        const anchors = new MapAnchors();
        const a = new Group();
        const b = new Group();
        const v0 = anchors.version;
        anchors.add(a);
        const v1 = anchors.version;
        anchors.add(b);
        const v2 = anchors.version;
        anchors.remove(a);
        const v3 = anchors.version;
        anchors.clear();
        const v4 = anchors.version;
        anchors.clear();

        assert.isAbove(v1, v0);
        assert.isAbove(v2, v1);
        assert.isAbove(v3, v2);
        assert.isAbove(v4, v3);
        assert.strictEqual(anchors.version, v4);
    });
});
