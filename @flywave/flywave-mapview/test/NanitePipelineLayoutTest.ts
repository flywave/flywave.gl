/* Copyright (C) 2026 flywave.gl contributors */

import { assert } from "chai";

import {
    type NanitePipelineTableLayout,
    computeNanitePipelineTableLayout,
    createNanitePipelineRuntimeUniforms
} from "../src/composing/nanite/NanitePipelineLayout";

interface LayoutCase {
    name: string;
    input: {
        clusterCount: number;
        groupCount: number;
        runCount: number;
        groupChildTotal: number;
        rootCount: number;
        srcIndexCount: number;
    };
    /** Gold offsets: every field the kernels index with. */
    expected: {
        uConsumer: number;
        uRunOffset: number;
        uRunCount: number;
        uRuns: number;
        uPageOf: number;
        uGroupMaxPage: number;
        uGroupChildOff: number;
        uGroupChildren: number;
        uRoots: number;
        uSrcIndexOff: number;
        uAvail: number;
        uGroupResident: number;
        uGroupSpan: number;
        uArenaBase: number;
        uTriStart: number;
        uTriCount: number;
        uNumVerts: number;
        fBounds: number;
        fNode: number;
        fLodError: number;
        fGroupLodBounds: number;
        fGroupLodError: number;
        fEdgeLen: number;
        uintCount: number;
        floatCount: number;
    };
}

describe("NanitePipelineLayout (asset-independent shader identity)", () => {
    const cases: LayoutCase[] = [
        {
            name: "minimal asset (1 cluster, 1 group, no runs)",
            input: {
                clusterCount: 1,
                groupCount: 1,
                runCount: 0,
                groupChildTotal: 0,
                rootCount: 1,
                srcIndexCount: 0
            },
            expected: {
                uConsumer: 1,
                uRunOffset: 2,
                uRunCount: 3,
                uRuns: 4,
                uPageOf: 4,
                uGroupMaxPage: 5,
                uGroupChildOff: 6,
                uGroupChildren: 8,
                uRoots: 8,
                uSrcIndexOff: 9,
                uAvail: 9,
                uGroupResident: 10,
                uGroupSpan: 11,
                uArenaBase: 12,
                uTriStart: 13,
                uTriCount: 14,
                uNumVerts: 15,
                uintCount: 16,
                fBounds: 4,
                fNode: 10,
                fLodError: 16,
                fGroupLodBounds: 17,
                fGroupLodError: 21,
                fEdgeLen: 22,
                floatCount: 23
            }
        },
        {
            name: "two-tree-like assets keep every field back to back",
            input: {
                clusterCount: 233,
                groupCount: 4,
                runCount: 96,
                groupChildTotal: 38,
                rootCount: 3,
                srcIndexCount: 12048
            },
            expected: {
                uConsumer: 233,
                uRunOffset: 466,
                uRunCount: 699,
                uRuns: 932,
                uPageOf: 1028,
                uGroupMaxPage: 1261,
                uGroupChildOff: 1265,
                uGroupChildren: 1270,
                uRoots: 1308,
                uSrcIndexOff: 1311,
                uAvail: 13359,
                uGroupResident: 13592,
                uGroupSpan: 13596,
                uArenaBase: 13600,
                uTriStart: 13833,
                uTriCount: 14066,
                uNumVerts: 14299,
                uintCount: 14532,
                fBounds: 932,
                fNode: 2330,
                fLodError: 3728,
                fGroupLodBounds: 3961,
                fGroupLodError: 3977,
                fEdgeLen: 3981,
                floatCount: 4214
            }
        }
    ];

    for (const { name, input, expected } of cases) {
        it(`places the tables for ${name}`, () => {
            const layout = computeNanitePipelineTableLayout(input);
            assert.deepEqual(layout, { ...layout, ...expected });
        });
    }

    it("never overlaps: each uint field starts at or after the previous region ends", () => {
        const layout = computeNanitePipelineTableLayout({
            clusterCount: 64,
            groupCount: 3,
            runCount: 20,
            groupChildTotal: 12,
            rootCount: 2,
            srcIndexCount: 960
        });
        const sequence: Array<[string, number, number]> = [
            ["uConsumer", layout.uConsumer, 64],
            ["uRunOffset", layout.uRunOffset, 64],
            ["uRunCount", layout.uRunCount, 64],
            ["uRuns", layout.uRuns, 20],
            ["uPageOf", layout.uPageOf, 64],
            ["uGroupMaxPage", layout.uGroupMaxPage, 3],
            ["uGroupChildOff", layout.uGroupChildOff, 4],
            ["uGroupChildren", layout.uGroupChildren, 12],
            ["uRoots", layout.uRoots, 2],
            ["uSrcIndexOff", layout.uSrcIndexOff, 960],
            ["uAvail", layout.uAvail, 64],
            ["uGroupResident", layout.uGroupResident, 3],
            ["uGroupSpan", layout.uGroupSpan, 3],
            ["uArenaBase", layout.uArenaBase, 64],
            ["uTriStart", layout.uTriStart, 64],
            ["uTriCount", layout.uTriCount, 64],
            ["uNumVerts", layout.uNumVerts, 64]
        ];
        for (const [field, start] of sequence) {
            const previous = sequence[sequence.indexOf(sequence.find(e => e[0] === field)) - 1];
            if (previous) {
                assert.isAtLeast(
                    start,
                    previous[1] + previous[2],
                    `${field} must not overlap ${previous[0]}`
                );
            }
        }
        // The child-offset table keeps one terminator entry after the group list.
        assert.equal(
            layout.uGroupChildren,
            layout.uGroupChildOff + 3 + 1,
            "terminator entry required"
        );
        assert.equal(layout.uintCount, layout.uNumVerts + 64);
        assert.equal(layout.floatCount, layout.fEdgeLen + 64);
    });

    it("scales with the asset so two different assets never share a table identity", () => {
        const small = computeNanitePipelineTableLayout({
            clusterCount: 100,
            groupCount: 2,
            runCount: 10,
            groupChildTotal: 4,
            rootCount: 1,
            srcIndexCount: 900
        });
        const large = computeNanitePipelineTableLayout({
            clusterCount: 367,
            groupCount: 2,
            runCount: 10,
            groupChildTotal: 4,
            rootCount: 1,
            srcIndexCount: 900
        });
        for (const field of ["uAvail", "uArenaBase", "fBounds", "uintCount"] as const) {
            assert.notEqual(small[field], large[field], `${field} must differ across assets`);
        }
    });

    it("rejects non-integer or negative sizes", () => {
        assert.throws(() =>
            computeNanitePipelineTableLayout({
                clusterCount: 1.5,
                groupCount: 1,
                runCount: 0,
                groupChildTotal: 0,
                rootCount: 1,
                srcIndexCount: 0
            })
        );
        assert.throws(() =>
            computeNanitePipelineTableLayout({
                clusterCount: -1,
                groupCount: 1,
                runCount: 0,
                groupChildTotal: 0,
                rootCount: 1,
                srcIndexCount: 0
            })
        );
    });

    it("mirrors the layout into uniforms whose .value equals the CPU numbers", () => {
        const layout: NanitePipelineTableLayout = computeNanitePipelineTableLayout({
            clusterCount: 64,
            groupCount: 3,
            runCount: 20,
            groupChildTotal: 12,
            rootCount: 2,
            srcIndexCount: 960
        });
        const uniforms = createNanitePipelineRuntimeUniforms(layout, {
            clusterCount: 64,
            maxVisibleClusters: 256,
            queueEntries: 256,
            countsBase: 1024,
            maxClusterIndirections: 512
        });
        const pairs: Array<[string, number]> = [
            ["uConsumer", layout.uConsumer],
            ["uRunOffset", layout.uRunOffset],
            ["uRunCount", layout.uRunCount],
            ["uRuns", layout.uRuns],
            ["uPageOf", layout.uPageOf],
            ["uGroupMaxPage", layout.uGroupMaxPage],
            ["uGroupChildOff", layout.uGroupChildOff],
            ["uGroupChildren", layout.uGroupChildren],
            ["uRoots", layout.uRoots],
            ["uSrcIndexOff", layout.uSrcIndexOff],
            ["uAvail", layout.uAvail],
            ["uGroupResident", layout.uGroupResident],
            ["uGroupSpan", layout.uGroupSpan],
            ["uArenaBase", layout.uArenaBase],
            ["uTriStart", layout.uTriStart],
            ["uTriCount", layout.uTriCount],
            ["uNumVerts", layout.uNumVerts],
            ["fBounds", layout.fBounds],
            ["fNode", layout.fNode],
            ["fLodError", layout.fLodError],
            ["fGroupLodBounds", layout.fGroupLodBounds],
            ["fGroupLodError", layout.fGroupLodError],
            ["fEdgeLen", layout.fEdgeLen],
            ["clusterCount", 64],
            ["maxVisibleClusters", 256],
            ["queueEntries", 256],
            ["countsBase", 1024],
            ["maxClusterIndirections", 512]
        ];
        for (const [field, value] of pairs) {
            assert.equal(uniforms[field].value, value, `uniform ${field}`);
        }
    });
});
