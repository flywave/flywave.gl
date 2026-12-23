/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Baker <-> runtime golden test for the C++ `hlod_billboard_tests` synthetic
 * scene (`species-0.*`). Uses the runtime `BillboardAtlasLoader` (same
 * `flipY=false`, sRGB/linear colour spaces as production) and
 * `createBillboardCardGeometry`, then cross-checks the UV sample coordinate
 * emitted by the compiled TSL/WGSL billboard material.
 *
 * `uvRect = [leftU, bottomV, widthU, heightV]` has `heightV < 0` because the
 * atlas is loaded with `flipY=false` (row 0 = image top, V grows downward),
 * while `y` on the card grows from bottom edge to top edge.
 */

import { assert } from "chai";
import {
    BufferGeometry,
    Float32BufferAttribute,
    InstancedMesh,
    Matrix4,
    MeshStandardNodeMaterial,
    NoColorSpace,
    PerspectiveCamera,
    SRGBColorSpace,
    Scene,
    Texture,
    WebGPURenderer
} from "three/webgpu";

import { BillboardAtlasLoader } from "../src/hlod/BillboardAtlasLoader";
import {
    type BillboardCardGeometryData,
    BILLBOARD_COLLAPSE_THRESHOLD,
    createBillboardCardGeometry
} from "../src/hlod/BillboardMath";
import { parseBillboardMeta } from "../src/hlod/BillboardMeta";
import { createBillboardMaterial } from "../src/hlod/BillboardMaterialFactory";
import { type WgslValue, WgslEvaluator } from "./HlodWgslEvaluator";

const FIXTURE_BASE = "/base/@flywave/flywave-mapview/test/fixtures/billboard-golden";

type Vec2 = readonly [number, number];
type Vec3 = readonly [number, number, number];
type Rgba = readonly [number, number, number, number];

interface RgbRange {
    readonly minRgb: readonly [number, number, number];
    readonly maxRgb: readonly [number, number, number];
    readonly minAlpha?: number;
    readonly maxAlpha?: number;
}

interface MarkerProbe extends RgbRange {
    readonly point?: Vec3;
    readonly cardX?: number;
    readonly cardY?: number;
}

interface GoldenExpected {
    readonly version: 1;
    readonly source: string;
    readonly atlasSize: number;
    readonly bakerVersion: string;
    readonly normalMode: "v9" | "v7-v8";
    readonly side0: {
        readonly frameIndex: number;
        readonly red: MarkerProbe;
        readonly green: MarkerProbe;
        readonly trunk: MarkerProbe;
        readonly empty: MarkerProbe;
    };
    readonly top: {
        readonly frameIndex: number;
        readonly blue: MarkerProbe;
        readonly red: MarkerProbe;
    };
    readonly normalProbe: {
        readonly side0CardX: number;
        readonly side0CardY: number;
        readonly expectedDecoded: Vec3;
        readonly tolerance: number;
        readonly roughnessByteRange: readonly [number, number];
    };
}

/** Bilinear interpolation on the emitted quad corners `(1,1),(0,1),(0,0),(1,0)`. */
function cornerUv(geo: BillboardCardGeometryData, frameIndex: number, x: number, y: number): Vec2 {
    const base = frameIndex * 4;
    const at = (corner: number): Vec2 => [
        geo.uvs[(base + corner) * 2],
        geo.uvs[(base + corner) * 2 + 1]
    ];
    const p00 = at(2); // (x=0, y=0)
    const p10 = at(3); // (x=1, y=0)
    const p01 = at(1); // (x=0, y=1)
    const p11 = at(0); // (x=1, y=1)
    const w = (cx: number, cy: number): number => (cx === 1 ? x : 1 - x) * (cy === 1 ? y : 1 - y);
    return [
        p00[0] * w(0, 0) + p10[0] * w(1, 0) + p01[0] * w(0, 1) + p11[0] * w(1, 1),
        p00[1] * w(0, 0) + p10[1] * w(1, 0) + p01[1] * w(0, 1) + p11[1] * w(1, 1)
    ];
}

/** Recovers card (x,y) from the emitted corner positions for side 0 or top. */
function cardCoordsFromGeometry(
    geo: BillboardCardGeometryData,
    frameIndex: number,
    p: Vec3,
    isTop: boolean
): Vec2 {
    const base = frameIndex * 4;
    const pos = (corner: number): Vec3 => [
        geo.positions[(base + corner) * 3],
        geo.positions[(base + corner) * 3 + 1],
        geo.positions[(base + corner) * 3 + 2]
    ];
    const c11 = pos(0);
    const c00 = pos(2);
    if (isTop) {
        return [(p[0] - c00[0]) / (c11[0] - c00[0]), (p[1] - c00[1]) / (c11[1] - c00[1])];
    }
    return [(p[1] - c00[1]) / (c11[1] - c00[1]), (p[2] - c00[2]) / (c11[2] - c00[2])];
}

interface AtlasPixels {
    readonly width: number;
    readonly height: number;
    readonly bitmap: ImageBitmap;
    readonly canvas: HTMLCanvasElement;
    readonly ctx: CanvasRenderingContext2D;
    sample(uv: Vec2): Rgba;
}

async function openAtlasPixels(texture: Texture): Promise<AtlasPixels> {
    const bitmap = texture.image as ImageBitmap;
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    assert.isNotNull(ctx, "2D context for atlas sampling");
    ctx!.drawImage(bitmap, 0, 0);
    return {
        width: bitmap.width,
        height: bitmap.height,
        bitmap,
        canvas,
        ctx: ctx!,
        sample(uv: Vec2): Rgba {
            // `flipY = false`: V grows downward, identical to canvas Y.
            const px = Math.min(bitmap.width - 1, Math.max(0, Math.floor(uv[0] * bitmap.width)));
            const py = Math.min(bitmap.height - 1, Math.max(0, Math.floor(uv[1] * bitmap.height)));
            const data = ctx!.getImageData(px, py, 1, 1).data;
            return [data[0], data[1], data[2], data[3]];
        }
    };
}

function assertRgbInRange(rgba: Rgba, probe: MarkerProbe, label: string): void {
    for (let c = 0; c < 3; c++) {
        assert.isAtLeast(rgba[c], probe.minRgb[c], `${label} channel ${c} too low`);
        assert.isAtMost(rgba[c], probe.maxRgb[c], `${label} channel ${c} too high`);
    }
    if (probe.minAlpha !== undefined) {
        assert.isAtLeast(rgba[3], probe.minAlpha, `${label} alpha too low`);
    }
    if (probe.maxAlpha !== undefined) {
        assert.isAtMost(rgba[3], probe.maxAlpha, `${label} alpha too high`);
    }
}

/** Compiles the runtime material so the emitted WGSL UV chain can be evaluated. */
function compileRuntimeShaders(
    meta: ReturnType<typeof parseBillboardMeta>,
    colorOpacity: Texture,
    normalRoughness: Texture,
    subsurface: Texture | null
): { vertexShader: string; fragmentShader: string } {
    const geo = createBillboardCardGeometry(meta);
    const bundle = createBillboardMaterial({ meta, colorOpacity, normalRoughness, subsurface });
    const mesh = new InstancedMesh(new BufferGeometry(), bundle.material, 1);
    mesh.geometry.setAttribute("position", new Float32BufferAttribute(geo.positions, 3));
    mesh.geometry.setAttribute("normal", new Float32BufferAttribute(geo.normals, 3));
    mesh.geometry.setAttribute("tangentX", new Float32BufferAttribute(geo.tangentXs, 3));
    mesh.geometry.setAttribute("tangentY", new Float32BufferAttribute(geo.tangentYs, 3));
    mesh.geometry.setAttribute("uv", new Float32BufferAttribute(geo.uvs, 2));
    mesh.geometry.setIndex(geo.indices);
    mesh.setMatrixAt(0, new Matrix4());
    mesh.instanceMatrix.needsUpdate = true;

    const canvas = document.createElement("canvas");
    canvas.width = 8;
    canvas.height = 8;
    const renderer = new WebGPURenderer({ canvas });
    renderer.hasFeature = () => false;
    Object.assign(renderer, {
        _bindings: { getSharedBindGroup: <T>(group: T): T => group }
    });
    const scene = new Scene();
    const camera = new PerspectiveCamera();
    scene.add(mesh);
    mesh.updateMatrixWorld();
    camera.updateMatrixWorld();

    interface StubNodeBuilder {
        context: Record<string, unknown>;
        build(): void;
        fragmentShader: string;
        vertexShader: string;
    }
    interface StubBackend {
        createNodeBuilder(object: InstancedMesh, renderer: WebGPURenderer): StubNodeBuilder;
        device: object;
    }
    const backend: StubBackend = Reflect.get<WebGPURenderer, string>(renderer, "backend");
    const builder = backend.createNodeBuilder(mesh, renderer);
    Object.assign(builder, { scene, material: bundle.material, camera, object: mesh });
    builder.context.material = bundle.material;
    builder.context.device = backend.device;
    builder.context.renderer = renderer;
    builder.build();
    const out = { vertexShader: builder.vertexShader, fragmentShader: builder.fragmentShader };
    bundle.dispose();
    return out;
}

/**
 * Reads the UV coordinate expression that the compiled WGSL fragment stage
 * hands to the first `textureSample`, and evaluates it via `WgslEvaluator`.
 */
function evalWgslAtlasUv(vertexShader: string, fragmentShader: string, cpuUv: Vec2): Vec2 {
    const varyingMatch = vertexShader.match(/varyings\.(\w+) = uv;/);
    assert.isNotNull(varyingMatch, "vertex stage must pass the geometry uv verbatim");
    const varyingName = varyingMatch![1];
    const sampleMatch = fragmentShader.match(/textureSample\( \w+, \w+, ([\w.]+) \);/);
    assert.isNotNull(sampleMatch, "fragment stage textureSample statement missing");
    const env = new Map<string, WgslValue>([[varyingName, [...cpuUv]]]);
    const evaluated = asVec2(new WgslEvaluator(env).evaluate(sampleMatch![1]));
    return evaluated;
}

function asVec2(value: WgslValue): Vec2 {
    if (Array.isArray(value) && value.length >= 2 && value.every(v => typeof v === "number")) {
        return [value[0] as number, value[1] as number];
    }
    throw new Error(`expected vec2 WGSL value, got ${JSON.stringify(value)}`);
}

describe("HLOD billboard golden fixtures (C++ synthetic scene)", () => {
    let expected: GoldenExpected | undefined;
    let meta: ReturnType<typeof parseBillboardMeta>;
    let geo: BillboardCardGeometryData;
    let colorPixels: AtlasPixels;
    let normalPixels: AtlasPixels;
    let shaders: { vertexShader: string; fragmentShader: string };

    before(async () => {
        const response = await fetch(`${FIXTURE_BASE}/expected.json`);
        assert.isTrue(response.ok, "failed to fetch billboard expected.json");
        expected = (await response.json()) as GoldenExpected;
        const loader = new BillboardAtlasLoader();
        const asset = await loader.loadAsset(`${FIXTURE_BASE}/species-0.billboard.json`);
        meta = asset.meta;
        assert.isTrue(meta.frames[0].uvRect[3] < 0, "baker heightV must be negative");
        assert.isFalse(asset.colorOpacity.flipY, "runtime atlas must use flipY=false");
        assert.equal(asset.colorOpacity.colorSpace, SRGBColorSpace);
        assert.equal(asset.normalRoughness.colorSpace, NoColorSpace);
        geo = createBillboardCardGeometry(meta);
        colorPixels = await openAtlasPixels(asset.colorOpacity);
        normalPixels = await openAtlasPixels(asset.normalRoughness);
        shaders = compileRuntimeShaders(
            meta,
            asset.colorOpacity,
            asset.normalRoughness,
            asset.subsurface
        );
    });

    it("matches the C++ baker enum contract and negative-heightV rect", () => {
        if (!expected) return;
        assert.equal(meta.version, expected.version);
        assert.equal(meta.bakerVersion, expected.bakerVersion);
        assert.equal(meta.material.normalMode, expected.normalMode);
        assert.equal(meta.species, "synthetic");
        assert.equal(meta.upAxis, "z");
        assert.equal(meta.sideViewCount, 8);
        assert.equal(meta.includeTopDown, true);
        assert.equal(meta.atlas.columns, 3);
        assert.equal(meta.atlas.rows, 3);
        assert.equal(meta.atlas.frameSize, 256);
        assert.equal(meta.frames.length, 9);
        assert.equal(colorPixels.width, expected.atlasSize);
        assert.equal(colorPixels.height, expected.atlasSize);
        assert.equal(meta.material.opacityMaskClipValue, 0.5);
        assert.closeTo(meta.frames[0].uvRect[1] + meta.frames[0].uvRect[3], 0.727267, 1e-4);
    });

    it("samples side 0 red marker, green top-edge marker and trunk from CPU + WGSL UVs", () => {
        if (!expected) return;
        const f = expected.side0;
        const frame = meta.frames[f.frameIndex];
        const [leftU, bottomV, widthU, heightV] = frame.uvRect;
        assert.isBelow(heightV, 0);

        const sampleMarker = (probe: MarkerProbe, label: string): { uv: Vec2; rgba: Rgba } => {
            const p = probe.point!;
            const xy = cardCoordsFromGeometry(geo, f.frameIndex, p, false);
            const cpuUv = cornerUv(geo, f.frameIndex, xy[0], xy[1]);
            const formulaUv: Vec2 = [leftU + xy[0] * widthU, bottomV + xy[1] * heightV];
            for (let i = 0; i < 2; i++) {
                assert.closeTo(cpuUv[i], formulaUv[i], 1e-6, `${label} geometry UV vs uvRect`);
            }
            const wgslUv = evalWgslAtlasUv(shaders.vertexShader, shaders.fragmentShader, cpuUv);
            assert.closeTo(wgslUv[0], cpuUv[0], 1e-9, `${label} WGSL U passthrough`);
            assert.closeTo(wgslUv[1], cpuUv[1], 1e-9, `${label} WGSL V passthrough`);
            return { uv: cpuUv, rgba: colorPixels.sample(cpuUv) };
        };

        const red = sampleMarker(f.red, "side 0 red");
        const green = sampleMarker(f.green, "side 0 green");
        const trunk = sampleMarker(f.trunk, "side 0 trunk");
        assertRgbInRange(red.rgba, f.red, "side 0 red");
        assertRgbInRange(green.rgba, f.green, "side 0 green");
        assertRgbInRange(trunk.rgba, f.trunk, "side 0 trunk");

        // Horizontal direction: red (+Y) is to the right of the trunk.
        assert.isAbove(red.uv[0], trunk.uv[0], "side 0: red marker on the right");
        assert.isBelow(red.uv[0], leftU + widthU, "side 0: red marker inside the frame");
        // Vertical direction (negative heightV): green (+Z) is at the top edge,
        // hence smaller V than both trunk and red.
        assert.isBelow(green.uv[1], trunk.uv[1], "side 0: green marker above trunk");
        assert.isBelow(green.uv[1], red.uv[1], "side 0: green marker above red");
        assert.isAbove(green.uv[1], bottomV + heightV, "side 0: green marker inside the frame");

        const emptyUv = cornerUv(geo, f.frameIndex, f.empty.cardX!, f.empty.cardY!);
        const emptyRgba = colorPixels.sample(
            evalWgslAtlasUv(shaders.vertexShader, shaders.fragmentShader, emptyUv)
        );
        assertRgbInRange(emptyRgba, f.empty, "side 0 empty margin");
    });

    it("samples top frame blue (+X) on the right and red (+Y) above via CPU + WGSL UVs", () => {
        if (!expected) return;
        const f = expected.top;
        const frame = meta.frames[f.frameIndex];
        const [leftU, bottomV, widthU, heightV] = frame.uvRect;
        assert.isBelow(heightV, 0);

        const sampleMarker = (probe: MarkerProbe, label: string): { uv: Vec2; rgba: Rgba } => {
            const xy = cardCoordsFromGeometry(geo, f.frameIndex, probe.point!, true);
            const cpuUv = cornerUv(geo, f.frameIndex, xy[0], xy[1]);
            for (let i = 0; i < 2; i++) {
                assert.closeTo(
                    cpuUv[i],
                    [leftU + xy[0] * widthU, bottomV + xy[1] * heightV][i],
                    1e-6,
                    `${label} geometry UV vs uvRect`
                );
            }
            const wgslUv = evalWgslAtlasUv(shaders.vertexShader, shaders.fragmentShader, cpuUv);
            assert.deepEqual(wgslUv, cpuUv, `${label} WGSL UV passthrough`);
            return { uv: cpuUv, rgba: colorPixels.sample(wgslUv) };
        };

        const blue = sampleMarker(f.blue, "top blue");
        const red = sampleMarker(f.red, "top red");
        assertRgbInRange(blue.rgba, f.blue, "top blue");
        assertRgbInRange(red.rgba, f.red, "top red");
        assert.isAbove(blue.uv[0], leftU + widthU * 0.5, "top: blue marker on the right");
        assert.isBelow(red.uv[1], blue.uv[1], "top: red marker above blue");
    });

    it("decodes the side 0 normal/roughness atlas and pins the clip threshold", () => {
        if (!expected) return;
        const p = expected.normalProbe;
        const uv = cornerUv(geo, expected.side0.frameIndex, p.side0CardX, p.side0CardY);
        const wgslUv = evalWgslAtlasUv(shaders.vertexShader, shaders.fragmentShader, uv);
        const rgba = normalPixels.sample(wgslUv);
        const decoded: Vec3 = [
            (rgba[0] / 255) * 2 - 1,
            (rgba[1] / 255) * 2 - 1,
            (rgba[2] / 255) * 2 - 1
        ];
        for (let c = 0; c < 3; c++) {
            assert.closeTo(decoded[c], p.expectedDecoded[c], p.tolerance, `decoded normal[${c}]`);
        }
        assert.isAtLeast(rgba[3], p.roughnessByteRange[0]);
        assert.isAtMost(rgba[3], p.roughnessByteRange[1]);
        assert.include(shaders.fragmentShader, "> 0.5", "synthetic clip value in WGSL");
        assert.include(shaders.vertexShader, String(BILLBOARD_COLLAPSE_THRESHOLD));
    });
});
