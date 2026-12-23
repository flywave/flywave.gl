/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";

import {
    applyRelativePdoToReversedDepth,
    directionToFrameGrid,
    imposterFrameTransformSetup,
    perspectiveDepthToViewZReversed,
    reconstructObjectPoint,
    vec3Distance
} from "../src/hlod/ImpostorMath";
import { parseImpostorMeta } from "../src/hlod/ImpostorMeta";

const FIXTURE_BASE = "/base/@flywave/flywave-mapview/test/fixtures/impostor-golden";

type Vec3 = readonly [number, number, number];

interface GoldenProbe {
    readonly name: string;
    readonly frame: readonly [number, number];
    readonly frameIndex: number;
    readonly pixel: readonly [number, number];
    readonly basis: {
        readonly direction: Vec3;
        readonly X_bake: Vec3;
        readonly Y_bake: Vec3;
        readonly Z_bake: Vec3;
    };
    readonly expected: {
        readonly object: string;
        readonly baseColor: readonly [number, number, number, number];
        readonly normal: Vec3;
        readonly depth: number;
    };
}

interface GoldenExpected {
    readonly version: 1;
    readonly schema: string;
    readonly upAxis: "z";
    readonly normalSpace: "object-z-up";
    readonly depthConvention: "ue-frame-depth";
    readonly options: {
        readonly framesXY: number;
        readonly atlasResolutionPerFrame: number;
        readonly alphaDilationPixels: number;
    };
    readonly probes: readonly GoldenProbe[];
    readonly maskProbe: {
        readonly frame: readonly [number, number];
        readonly holeSurvivalMin: number;
        readonly solidPassMin: number;
        readonly grid: readonly {
            readonly pixel: readonly [number, number];
            readonly solid: boolean;
        }[];
    };
}

async function fetchFixture(name: string): Promise<Response> {
    return fetch(`${FIXTURE_BASE}/${name}`);
}

async function readPixelPng(
    url: string,
    x: number,
    y: number
): Promise<readonly [number, number, number, number]> {
    const response = await fetchFixture(url);
    assert.isTrue(response.ok, `failed to fetch ${url}`);
    const bitmap = await createImageBitmap(await response.blob());
    try {
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext("2d");
        assert.isNotNull(ctx);
        ctx?.drawImage(bitmap, 0, 0);
        const data = ctx?.getImageData(x, y, 1, 1).data;
        assert.isDefined(data);
        return [data![0], data![1], data![2], data![3]];
    } finally {
        bitmap.close();
    }
}

describe("HLOD impostor golden fixtures (C++ CPU baker)", () => {
    let expected: GoldenExpected | undefined;

    before(async function () {
        const response = await fetchFixture("expected.json");
        if (!response.ok) {
            // Fixtures are copied verbatim once the C++ baker publishes them.
            this.skip();
            return;
        }
        expected = (await response.json()) as GoldenExpected;
    });

    it("parses impostor.json and matches the golden enum contract", async () => {
        if (!expected) return;
        const response = await fetchFixture("impostor.json");
        assert.isTrue(response.ok);
        const meta = parseImpostorMeta(await response.json(), "golden/impostor.json");
        assert.equal(meta.depthConvention, expected.depthConvention);
        assert.equal(meta.normalSpace, expected.normalSpace);
        assert.equal(meta.upAxis, expected.upAxis);
        assert.equal(meta.framesXY, expected.options.framesXY);
        assert.equal(meta.bake?.atlasResolutionPerFrame, expected.options.atlasResolutionPerFrame);
    });

    it("matches every probe's frame basis, RGBA, object normal and depth", async () => {
        if (!expected) return;
        const N = expected.options.framesXY;
        for (const probe of expected.probes) {
            const grid = directionToFrameGrid(probe.basis.direction, "upper-hemisphere");
            assert.closeTo(grid[0] * (N - 1), probe.frame[0], 3e-3, probe.name);
            assert.closeTo(grid[1] * (N - 1), probe.frame[1], 3e-3, probe.name);
            const basis = imposterFrameTransformSetup(probe.frame, N, "upper-hemisphere");
            for (let i = 0; i < 3; i++) {
                assert.closeTo(basis.X[i], probe.basis.X_bake[i], 1e-4, probe.name);
                assert.closeTo(basis.Y[i], probe.basis.Y_bake[i], 1e-4, probe.name);
                assert.closeTo(-basis.Z[i], probe.basis.Z_bake[i], 1e-4, probe.name);
            }

            const cell = expected.options.atlasResolutionPerFrame;
            const px = probe.pixel[0] + probe.frame[0] * cell;
            const py = probe.pixel[1] + probe.frame[1] * cell;
            const rgba = await readPixelPng("basecolor.png", px, py);
            const nrm = await readPixelPng("normal.png", px, py);
            for (let c = 0; c < 3; c++) {
                assert.closeTo(
                    rgba[c] / 255,
                    probe.expected.baseColor[c],
                    0.02,
                    `${probe.name} basecolor[${c}]`
                );
            }
            // DFAlpha stores a signed distance field near edges, so solid
            // texels are only guaranteed to exceed the 0.5 clip threshold.
            assert.equal(
                rgba[3] / 255 > 0.5,
                probe.expected.baseColor[3] > 0.5,
                `${probe.name} alpha must be on the same side of the 0.5 clip value`
            );
            for (let c = 0; c < 3; c++) {
                assert.closeTo(
                    nrm[c] / 255,
                    probe.expected.normal[c] * 0.5 + 0.5,
                    0.02,
                    `${probe.name} normal[${c}]`
                );
            }
            assert.closeTo(nrm[3] / 255, probe.expected.depth, 0.01, `${probe.name} depth`);
        }
    });

    it("closes relative PDO on a golden probe with known depth", async () => {
        if (!expected) return;
        const probe = expected.probes[0];
        const response = await fetchFixture("impostor.json");
        const meta = parseImpostorMeta(await response.json(), "golden/impostor.json");
        const basis = imposterFrameTransformSetup(probe.frame, meta.framesXY, "upper-hemisphere");
        const cell = expected.options.atlasResolutionPerFrame;
        const uvFrame: readonly [number, number] = [
            (probe.pixel[0] - probe.frame[0] * cell + 0.5) / cell,
            (probe.pixel[1] - probe.frame[1] * cell + 0.5) / cell
        ];
        const localP = reconstructObjectPoint(
            basis,
            uvFrame,
            probe.expected.depth,
            meta.pivot.scaledSize,
            meta.pivot.offsetVector
        );
        // `Distance_4`: A = Add_8 (reconstructed world point),
        // B = WorldPosition_2 with WPT_Default (pixel's own post-WPO position).
        const cardOffset = meta.pivot.scaledSize * 0.5;
        const pixelWorld: Vec3 = [
            localP[0] + basis.Z[0] * cardOffset,
            localP[1] + basis.Z[1] * cardOffset,
            localP[2] + basis.Z[2] * cardOffset
        ];
        const relPdo = vec3Distance(localP, pixelWorld);
        assert.closeTo(relPdo, cardOffset, 1e-3);
        const near = 0.1;
        const far = 4000000;
        const pixelViewZ = -probe.expected.depth * meta.pivot.objectRadius;
        const finalDepth = applyRelativePdoToReversedDepth(relPdo, pixelViewZ, near, far, false);
        assert.isAbove(finalDepth, 0);
        assert.isBelow(
            perspectiveDepthToViewZReversed(finalDepth, near, far),
            pixelViewZ,
            "positive PDO pushes the pixel away from the camera"
        );
    });

    it("preserves UE DFAlpha perforation holes across the clip threshold", async () => {
        if (!expected) return;
        const cell = expected.options.atlasResolutionPerFrame;
        const frame = expected.maskProbe.frame;
        const response = await fetchFixture("basecolor.png");
        assert.isTrue(response.ok);
        const bitmap = await createImageBitmap(await response.blob());
        try {
            const canvas = document.createElement("canvas");
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            const ctx = canvas.getContext("2d");
            assert.isNotNull(ctx);
            ctx?.drawImage(bitmap, 0, 0);
            let holes = 0;
            let holePass = 0;
            let solids = 0;
            let solidPass = 0;
            for (const entry of expected.maskProbe.grid) {
                const px = entry.pixel[0] + frame[0] * cell;
                const py = entry.pixel[1] + frame[1] * cell;
                const alpha = (ctx?.getImageData(px, py, 1, 1).data[3] ?? 0) / 255;
                if (entry.solid) {
                    solids++;
                    if (alpha > 0.5) solidPass++;
                } else {
                    holes++;
                    if (alpha < 0.5) holePass++;
                }
            }
            assert.isAbove(holes, 0);
            assert.isAbove(solids, 0);
            assert.isAtLeast(
                holePass / holes,
                expected.maskProbe.holeSurvivalMin,
                "perforation hole alpha must stay below the 0.5 clip value"
            );
            assert.isAtLeast(
                solidPass / solids,
                expected.maskProbe.solidPassMin,
                "solid texel alpha must stay above the 0.5 clip value"
            );
        } finally {
            bitmap.close();
        }
    });
});
