/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Cull bounds of a Nanite cluster.
 *
 * UE culls with `Cluster.BoxBoundsCenter / BoxBoundsExtent` (NaniteDataDecode.ush;
 * NaniteCullingCommon.ush `InitNodeCullingBounds`: `Bounds.BoxCenter = Cluster.BoxBoundsCenter;
 * Bounds.BoxExtent = Cluster.BoxBoundsExtent`), the axis-aligned box `FCluster::Bound()` grows
 * over the cluster's vertex positions. The container carries no per-cluster box, only
 * `SphereBounds` — UE's Ritter sphere (`Sphere.cpp` `ConstructFromPoints`), whose fit test keeps
 * the initial radius and which therefore does not always enclose the points; UE never culls with
 * it. The exact box is rebuilt here from the decoded vertices once the cluster's page is
 * available, which is the same data UE's builder measured.
 *
 * Two boxes per cluster, six floats each (center xyz, extent xyz):
 *  - cull box: the cluster's own vertices, tested when the cluster is emitted;
 *  - node box: tested when the traversal decides whether to descend into a cluster's children.
 *    UE gates this with `HierarchyNodeSlice.BoxBoundsCenter / BoxBoundsExtent` = the group-part
 *    bounds, `Bounds += Cluster.Bounds` over the part's clusters (NaniteEncodePageAssignment.cpp;
 *    `HNode.Bounds = Part.Bounds`, NaniteEncodeHierarchy.cpp), i.e. the union of the children's
 *    own boxes. That relies on the builder keeping a cluster's geometry wrapped around its
 *    subtree. Here the box is the union over the whole subtree — the children's own boxes and
 *    the children's node boxes, bottom up — so a DAG whose intermediate clusters are smaller
 *    than their descendants (the C++ tool emits such: a root whose children all sit off screen
 *    while the level below reaches into the view) does not lose visible clusters. For a nested
 *    DAG the two coincide; a cluster's own geometry never gates the descent.
 */
export const CULL_BOX_FLOATS = 6;

/**
 * Writes the cull box of the `count` vertices at arena slots `base .. base + count` into `out`
 * at `offset`. Returns false for an empty cluster and leaves `out` untouched.
 */
export function writeClusterCullBox(
    positions: Float32Array,
    base: number,
    count: number,
    out: Float32Array,
    offset: number
): boolean {
    if (count <= 0) {
        return false;
    }
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    const end = base + count;
    for (let v = base; v < end; v++) {
        for (let k = 0; k < 3; k++) {
            const value = positions[v * 3 + k];
            if (value < min[k]) {
                min[k] = value;
            }
            if (value > max[k]) {
                max[k] = value;
            }
        }
    }
    writeBox(min, max, out, offset);
    return true;
}

/**
 * Writes the node cull box of a cluster: the union over its `children` of each child's own cull
 * box (`boxes`) and each child's node box (`nodes`), `CULL_BOX_FLOATS` each. Parts that are not
 * derived yet are skipped: a cluster whose page is missing is not drawn, and the box is rebuilt
 * when its page arrives. Returns false for a group without children or without any derived
 * part, and leaves `out` untouched.
 *
 * Call bottom up (children before their parent): a child's node box must already be written
 * (`written[child] === 1`) to be folded in.
 */
export function writeNodeCullBox(
    boxes: ArrayLike<number>,
    nodes: ArrayLike<number>,
    children: ArrayLike<number>,
    derived: ArrayLike<number>,
    written: ArrayLike<number>,
    out: Float32Array,
    offset: number
): boolean {
    if (children.length === 0) {
        return false;
    }
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    const fold = (table: ArrayLike<number>, child: number): void => {
        const base = child * CULL_BOX_FLOATS;
        for (let k = 0; k < 3; k++) {
            min[k] = Math.min(min[k], table[base + k] - table[base + 3 + k]);
            max[k] = Math.max(max[k], table[base + k] + table[base + 3 + k]);
        }
    };
    for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (derived[child] !== 0) {
            fold(boxes, child);
        }
        if (written[child] !== 0) {
            fold(nodes, child);
        }
    }
    if (min[0] === Infinity) {
        return false;
    }
    writeBox(min, max, out, offset);
    return true;
}

/** center = (min + max) / 2, extent = (max − min) / 2 — UE NaniteEncode.cpp:155-159. */
function writeBox(min: number[], max: number[], out: Float32Array, offset: number): void {
    for (let k = 0; k < 3; k++) {
        out[offset + k] = (min[k] + max[k]) * 0.5;
        out[offset + 3 + k] = (max[k] - min[k]) * 0.5;
    }
}
