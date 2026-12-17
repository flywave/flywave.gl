/* Copyright (C) 2026 flywave.gl contributors */

import { assert } from "chai";

import {
    CULL_BOX_FLOATS,
    writeClusterCullBox,
    writeNodeCullBox
} from "../src/composing/nanite/NaniteCullBounds";

/**
 * The cluster cull box is UE `Cluster.BoxBoundsCenter / BoxBoundsExtent`: the axis-aligned box
 * of the cluster's vertex positions (`FCluster::Bound()`). It is rebuilt at runtime because the
 * container only stores UE's Ritter `SphereBounds`, which does not always enclose the points:
 * on the HLOD vegetation tiles ~60% of stored spheres leave vertices outside (up to 42 m), and
 * a subtree whose stored sphere projected off the screen edge was culled while its geometry
 * overlapped the edge (6 clusters of a 6-tree tile at the default view).
 */

interface BoxCase {
    name: string;
    /** Arena slots `base .. base + count` hold these vertices. */
    base: number;
    vertices: ReadonlyArray<readonly [number, number, number]>;
    expected: [number, number, number, number, number, number];
}

const cases: BoxCase[] = [
    {
        name: "two opposite corners",
        base: 0,
        vertices: [
            [0, 0, 0],
            [2, 4, 6]
        ],
        expected: [1, 2, 3, 1, 2, 3]
    },
    {
        name: "a single point has no extent",
        base: 0,
        vertices: [[-7.25, 3.5, 0.125]],
        expected: [-7.25, 3.5, 0.125, 0, 0, 0]
    },
    {
        name: "negative coordinates",
        base: 0,
        vertices: [
            [-10, -1, -5],
            [-4, -9, 5]
        ],
        expected: [-7, -5, 0, 3, 4, 5]
    },
    {
        name: "vertices behind the base slot are ignored",
        base: 3,
        vertices: [
            [100, 100, 100],
            [1, 1, 1],
            [99, 99, 99],
            [3, 1, 7],
            [3, 5, 7]
        ],
        expected: [3, 3, 7, 0, 2, 0]
    }
];

describe("writeClusterCullBox (UE Cluster.BoxBoundsCenter / BoxBoundsExtent)", () => {
    for (const { name, base, vertices, expected } of cases) {
        it(`places the box of ${name}`, () => {
            const positions = new Float32Array(vertices.length * 3);
            vertices.forEach(([x, y, z], v) => {
                positions.set([x, y, z], v * 3);
            });
            const out = new Float32Array(CULL_BOX_FLOATS).fill(-1);
            assert.isTrue(writeClusterCullBox(positions, base, vertices.length - base, out, 0));
            assert.deepEqual(Array.from(out), expected);
        });
    }

    it("writes at the given offset and leaves the rest of the table alone", () => {
        const positions = new Float32Array([5, 5, 5, 9, 7, 6]);
        const out = new Float32Array(2 * CULL_BOX_FLOATS).fill(123);
        assert.isTrue(writeClusterCullBox(positions, 0, 2, out, CULL_BOX_FLOATS));
        assert.deepEqual(Array.from(out), [123, 123, 123, 123, 123, 123, 7, 6, 5.5, 2, 1, 0.5]);
    });

    it("refuses an empty cluster and leaves the slot untouched", () => {
        const out = new Float32Array(CULL_BOX_FLOATS).fill(9);
        assert.isFalse(writeClusterCullBox(new Float32Array(0), 0, 0, out, 0));
        assert.deepEqual(Array.from(out), [9, 9, 9, 9, 9, 9]);
    });

    it("contains every vertex of random clusters, however the points are spread", () => {
        // Deterministic LCG so a failure reproduces.
        let seed = 0x9e3779b9;
        const next = (): number => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed / 4294967296;
        };
        for (let trial = 0; trial < 300; trial++) {
            const count = 1 + Math.floor(next() * 128);
            const base = Math.floor(next() * 64);
            const positions = new Float32Array((base + count) * 3);
            // Thin and flat shapes are the ones a sphere fits worst.
            const thin = trial % 3;
            for (let v = base; v < base + count; v++) {
                for (let k = 0; k < 3; k++) {
                    const value = (next() * 2 - 1) * 400;
                    positions[v * 3 + k] = thin === k ? value * 0.002 : value;
                }
            }
            const out = new Float32Array(CULL_BOX_FLOATS);
            assert.isTrue(writeClusterCullBox(positions, base, count, out, 0));
            for (let v = base; v < base + count; v++) {
                for (let k = 0; k < 3; k++) {
                    const value = positions[v * 3 + k];
                    const slack = 1e-6 * (1 + Math.abs(value));
                    assert.isAtMost(
                        Math.abs(value - out[k]),
                        out[3 + k] + slack,
                        `trial ${trial}: vertex ${v} axis ${k} outside its box`
                    );
                }
            }
        }
    });
});

interface NodeBoxCase {
    name: string;
    /** Cull boxes (own geometry) of a few clusters, `[center xyz, extent xyz]` each. */
    boxes: ReadonlyArray<readonly [number, number, number, number, number, number]>;
    /** Node boxes already written for those clusters (their own subtrees). */
    nodes: ReadonlyArray<readonly [number, number, number, number, number, number]>;
    children: readonly number[];
    /** Which clusters have their own box derived. */
    derived: readonly number[];
    /** Which clusters have their node box written. */
    written: readonly number[];
    result: boolean;
    expected: [number, number, number, number, number, number] | null;
}

const nodeCases: NodeBoxCase[] = [
    {
        name: "the union of two children far apart",
        boxes: [
            [0, 0, 0, 1, 1, 1],
            [10, 0, 4, 1, 2, 1]
        ],
        nodes: [
            [0, 0, 0, 0, 0, 0],
            [0, 0, 0, 0, 0, 0]
        ],
        children: [0, 1],
        derived: [1, 1],
        written: [0, 0],
        result: true,
        expected: [5, 0, 2, 6, 2, 3]
    },
    {
        name: "children listed in any order, duplicates included",
        boxes: [
            [0, 0, 0, 1, 1, 1],
            [-4, 2, 0, 1, 1, 1],
            [3, -2, 0, 0.5, 0.5, 0.5]
        ],
        nodes: [
            [0, 0, 0, 0, 0, 0],
            [0, 0, 0, 0, 0, 0],
            [0, 0, 0, 0, 0, 0]
        ],
        children: [2, 0, 2, 1],
        derived: [1, 1, 1],
        written: [0, 0, 0],
        result: true,
        expected: [-0.75, 0.25, 0, 4.25, 2.75, 1]
    },
    {
        name: "a child's own box does not wrap its subtree, so its node box is folded in too",
        boxes: [
            // the parent-to-be: its own geometry
            [0, 0, 0, 50, 50, 50],
            // child: own geometry near the origin …
            [0, 0, 0, 1, 1, 1],
            // … while the child's subtree reaches far out
            [0, 0, 0, 0, 0, 0]
        ],
        nodes: [
            [0, 0, 0, 0, 0, 0],
            [40, 0, -30, 3, 2, 1],
            [0, 0, 0, 0, 0, 0]
        ],
        children: [1],
        derived: [0, 1, 0],
        written: [0, 1, 0],
        result: true,
        expected: [21, 0, -15, 22, 2, 16]
    },
    {
        name: "a child whose page is not decoded and whose node box is not written is skipped",
        boxes: [
            [0, 0, 0, 1, 1, 1],
            [10, 0, 0, 1, 1, 1]
        ],
        nodes: [
            [0, 0, 0, 0, 0, 0],
            [0, 0, 0, 0, 0, 0]
        ],
        children: [0, 1],
        derived: [1, 0],
        written: [0, 0],
        result: true,
        expected: [0, 0, 0, 1, 1, 1]
    },
    {
        name: "a group without children",
        boxes: [[0, 0, 0, 1, 1, 1]],
        nodes: [[0, 0, 0, 0, 0, 0]],
        children: [],
        derived: [1],
        written: [0],
        result: false,
        expected: null
    },
    {
        name: "a group with nothing derived in it yet",
        boxes: [
            [0, 0, 0, 1, 1, 1],
            [10, 0, 0, 1, 1, 1]
        ],
        nodes: [
            [0, 0, 0, 0, 0, 0],
            [0, 0, 0, 0, 0, 0]
        ],
        children: [0, 1],
        derived: [0, 0],
        written: [0, 0],
        result: false,
        expected: null
    }
];

describe("writeNodeCullBox (node bound = union of the cluster's whole subtree)", () => {
    for (const { name, boxes, nodes, children, derived, written, result, expected } of nodeCases) {
        it(`writes ${name}`, () => {
            const table = new Float32Array(boxes.length * CULL_BOX_FLOATS);
            boxes.forEach((box, c) => {
                table.set(box, c * CULL_BOX_FLOATS);
            });
            const nodeTable = new Float32Array(nodes.length * CULL_BOX_FLOATS);
            nodes.forEach((box, c) => {
                nodeTable.set(box, c * CULL_BOX_FLOATS);
            });
            const out = new Float32Array(CULL_BOX_FLOATS).fill(-1);
            assert.equal(
                writeNodeCullBox(table, nodeTable, children, derived, written, out, 0),
                result
            );
            assert.deepEqual(
                Array.from(out),
                expected ?? [-1, -1, -1, -1, -1, -1],
                result ? "the union box" : "an untouched slot"
            );
        });
    }

    it("contains every derived child box and every written child node box of random groups", () => {
        let seed = 0x2545f491;
        const next = (): number => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed / 4294967296;
        };
        for (let trial = 0; trial < 200; trial++) {
            const count = 1 + Math.floor(next() * 16);
            const randomBox = (): [number, number, number, number, number, number] => [
                next() * 200 - 100,
                next() * 200 - 100,
                next() * 200 - 100,
                next() * 20,
                next() * 20,
                next() * 20
            ];
            const table = new Float32Array(count * CULL_BOX_FLOATS);
            const nodeTable = new Float32Array(count * CULL_BOX_FLOATS);
            const derived = new Uint8Array(count);
            const written = new Uint8Array(count);
            const children: number[] = [];
            for (let c = 0; c < count; c++) {
                table.set(randomBox(), c * CULL_BOX_FLOATS);
                nodeTable.set(randomBox(), c * CULL_BOX_FLOATS);
                if (next() < 0.8) children.push(c);
                if (next() < 0.7) derived[c] = 1;
                if (next() < 0.7) written[c] = 1;
            }
            const out = new Float32Array(CULL_BOX_FLOATS);
            const result = writeNodeCullBox(table, nodeTable, children, derived, written, out, 0);
            const parts = children.filter(c => derived[c] === 1 || written[c] === 1);
            assert.equal(result, parts.length > 0);
            if (!result) continue;
            for (const child of parts) {
                const sources = [derived[child] ? table : null, written[child] ? nodeTable : null];
                for (const source of sources) {
                    if (!source) continue;
                    for (let k = 0; k < 3; k++) {
                        const low =
                            source[child * CULL_BOX_FLOATS + k] -
                            source[child * CULL_BOX_FLOATS + 3 + k];
                        const high =
                            source[child * CULL_BOX_FLOATS + k] +
                            source[child * CULL_BOX_FLOATS + 3 + k];
                        const slack = 1e-6 * (1 + Math.abs(high) + Math.abs(low));
                        assert.isAtMost(
                            Math.abs(low - out[k]),
                            out[3 + k] + slack,
                            `trial ${trial}: child ${child} axis ${k} low corner outside`
                        );
                        assert.isAtMost(
                            Math.abs(high - out[k]),
                            out[3 + k] + slack,
                            `trial ${trial}: child ${child} axis ${k} high corner outside`
                        );
                    }
                }
            }
        }
    });
});
