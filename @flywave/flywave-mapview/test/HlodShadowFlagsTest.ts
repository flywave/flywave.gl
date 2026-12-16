/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import { Group, Mesh, PlaneGeometry } from "three/webgpu";

import { applyHlodShadowFlags, collectHlodShadowFlags } from "../src/hlod/HlodShadowFlags";

function tree(castShadow: boolean, receiveShadow: boolean): Group {
    const root = new Group();
    const child = new Mesh(new PlaneGeometry());
    child.castShadow = castShadow;
    child.receiveShadow = receiveShadow;
    root.add(child);
    return root;
}

describe("HlodShadowFlags (UE LODActor.cpp:917-936)", () => {
    it("ORs castShadow over the tree", () => {
        const root = new Group();
        root.add(tree(true, false), tree(false, false));
        assert.deepEqual(collectHlodShadowFlags(root), {
            castShadow: true,
            receiveShadow: false
        });
    });

    it("ORs receiveShadow over the tree", () => {
        const root = new Group();
        root.add(tree(false, true), tree(false, false));
        assert.deepEqual(collectHlodShadowFlags(root), {
            castShadow: false,
            receiveShadow: true
        });
    });

    it("applies the OR result to every node, including the groups", () => {
        const root = new Group();
        root.add(tree(true, false), tree(false, true));
        const flags = applyHlodShadowFlags(root);
        assert.deepEqual(flags, { castShadow: true, receiveShadow: true });
        root.traverse(child => {
            assert.isTrue(child.castShadow);
            assert.isTrue(child.receiveShadow);
        });
    });

    it("leaves an unflagged tree untouched", () => {
        const root = tree(false, false);
        applyHlodShadowFlags(root);
        root.traverse(child => {
            assert.isFalse(child.castShadow);
            assert.isFalse(child.receiveShadow);
        });
    });
});
