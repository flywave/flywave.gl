/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Per-frame Nanite instance collection from the scene graph.
 *
 * three.js visibility semantics: an object with `visible === false` is not
 * rendered and neither is anything below it (the renderer's project pass
 * returns before descending). UE's `bVisible` flag has the same meaning — a
 * primitive that is not in the scene is not drawn. The collection therefore
 * skips an invisible node's whole subtree instead of just the node.
 *
 * The walk is depth-first in `Object3D.traverse` order (parent first, children
 * in array order), allocates only the result array and creates no closures,
 * so the per-frame cost stays at the level of the plain traverse it replaces.
 */

import type { Object3D } from "three/webgpu";

import type { NaniteMesh } from "./NaniteMesh";

export function collectNaniteInstances(root: Object3D): NaniteMesh[] {
    const out: NaniteMesh[] = [];
    collectInto(root, out);
    return out;
}

function collectInto(object: Object3D, out: NaniteMesh[]): void {
    // Same early-out as the renderer's project pass: invisible = subtree hidden.
    if (object.visible === false) {
        return;
    }
    if ((object as NaniteMesh).isNaniteMesh === true) {
        out.push(object as NaniteMesh);
    }
    const children = object.children;
    for (let i = 0, n = children.length; i < n; i++) {
        collectInto(children[i], out);
    }
}
