/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import { Group, Object3D } from "three/webgpu";

import { collectNaniteInstances } from "../src/composing/nanite/collectNaniteInstances";

/**
 * `MapView.updateNaniteInstances` used to push every `isNaniteMesh` node found
 * by `Object3D.traverse`, ignoring `visible`. three.js (and UE `bVisible`)
 * semantics: an object with `visible === false` is not rendered and neither is
 * anything below it. These tests pin the traversal to that rule, including the
 * depth-first `traverse` order the per-frame pass relied on.
 */

function naniteMesh(name: string): Object3D {
    const object = new Object3D();
    object.name = name;
    (object as unknown as { isNaniteMesh: boolean }).isNaniteMesh = true;
    return object;
}

function names(instances: readonly Object3D[]): string[] {
    return instances.map(object => object.name);
}

describe("collectNaniteInstances (three visibility semantics)", () => {
    it("collects a visible Nanite mesh", () => {
        const scene = new Group();
        const mesh = naniteMesh("tree");
        scene.add(mesh);
        assert.deepEqual(names(collectNaniteInstances(scene)), ["tree"]);
    });

    it("ignores a Nanite mesh with visible === false", () => {
        const scene = new Group();
        const mesh = naniteMesh("hidden");
        mesh.visible = false;
        scene.add(mesh);
        assert.deepEqual(names(collectNaniteInstances(scene)), []);
    });

    it("ignores a mesh under an invisible group and does not descend into it", () => {
        const scene = new Group();
        const hiddenGroup = new Group();
        hiddenGroup.name = "hidden-group";
        hiddenGroup.visible = false;
        const inner = naniteMesh("inner");
        hiddenGroup.add(inner);
        scene.add(hiddenGroup);
        assert.deepEqual(names(collectNaniteInstances(scene)), []);
    });

    it("still collects the sibling of an invisible group", () => {
        const scene = new Group();
        const hiddenGroup = new Group();
        hiddenGroup.visible = false;
        hiddenGroup.add(naniteMesh("hidden-inner"));
        const visible = naniteMesh("visible-sibling");
        scene.add(hiddenGroup);
        scene.add(visible);
        assert.deepEqual(names(collectNaniteInstances(scene)), ["visible-sibling"]);
    });

    it("skips the children of an invisible Nanite mesh", () => {
        const scene = new Group();
        const hidden = naniteMesh("hidden-parent");
        hidden.visible = false;
        hidden.add(naniteMesh("visible-child"));
        scene.add(hidden);
        assert.deepEqual(names(collectNaniteInstances(scene)), []);
    });

    it("returns nothing when the root itself is invisible", () => {
        const scene = new Group();
        scene.add(naniteMesh("tree"));
        scene.visible = false;
        assert.deepEqual(names(collectNaniteInstances(scene)), []);
    });

    it("walks non-Nanite groups and preserves depth-first traverse order", () => {
        const scene = new Group();
        const outer = new Group();
        const nested = naniteMesh("nested");
        outer.add(nested);
        scene.add(outer);
        scene.add(naniteMesh("direct"));
        const last = naniteMesh("last");
        scene.add(last);

        // Ground truth: Object3D.traverse order for the all-visible graph.
        const expected: string[] = [];
        scene.traverse(object => {
            if ((object as unknown as { isNaniteMesh?: boolean }).isNaniteMesh === true) {
                expected.push(object.name);
            }
        });
        assert.deepEqual(names(collectNaniteInstances(scene)), expected);
        assert.deepEqual(expected, ["nested", "direct", "last"]);
    });
});
