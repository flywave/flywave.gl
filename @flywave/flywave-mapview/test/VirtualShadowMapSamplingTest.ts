/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Phase-4 sampling test: drives the ported `TraceDirectional` chain end-to-end on a hand-built
 * fixture — the phase-3 box page pool, a synthetic page-table block and a packed projection
 * block — and reads the shadow factor back as render output. A page-table corruption mutation
 * must turn the shadowed probe fully lit.
 *
 * Fixture numbers (see [[vsm-port-plan]] phase-4 notes): light looks down -z, box z in
 * [-430,-370]; the lit probe (0.1, 0.14, -3.0) m resolves a valid page whose pool texel is 0
 * (outside the box raster) and the shadowed probe (0.1, 0.1, -4.31) m sits behind the box
 * (receiver clip z 0.895 < pool depth 0.902). Both probes sit at |P| ~= 324/442 cm so the
 * biased level is 8 and the sample resolves to base+0 (the only mapped block); the packed
 * ClipmapLevel is 8 with CountRemaining 17.
 */

import { assert } from "chai";
import {
    BoxGeometry,
    Matrix4,
    Mesh,
    MeshBasicNodeMaterial,
    PerspectiveCamera,
    PlaneGeometry,
    RenderTarget,
    Scene,
    StorageBufferAttribute,
    Vector3
} from "three/webgpu";

import {
    float,
    Fn,
    normalWorld,
    positionWorld,
    storageOf,
    uint,
    uniform,
    vec3,
    vec4
} from "../src/composing/vsm/gpu/VirtualShadowMapTslInterop";
import type { IVirtualShadowMapSamplingContext } from "../src/composing/vsm/sampling/VirtualShadowMapSamplingProjection";
import {
    sampleVirtualShadowMapDirectional,
    VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV,
    vsmProjectionMulRowVector
} from "../src/composing/vsm/sampling/VirtualShadowMapSamplingProjection";
import { Matrix } from "../src/composing/vsm/ue-math/Matrix";
import { ShadowEncodePageTable } from "../src/composing/vsm/VirtualShadowMapPageAccess";
import { VirtualShadowMapPageDepthPass } from "../src/composing/vsm/VirtualShadowMapPageDepthPass";
import {
    CalcTranslatedWorldToShadowUVMatrix,
    CalcTranslatedWorldToShadowUVNormalMatrix,
    LightType_Directional,
    VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL,
    VSM_PSD_DECODE_OFFSET_FLAGS,
    VSM_PSD_DECODE_OFFSET_LIGHT_DIRECTION,
    VSM_PSD_DECODE_OFFSET_LIGHT_ID,
    VSM_PSD_DECODE_OFFSET_LIGHT_RADIUS,
    VSM_PSD_DECODE_OFFSET_LIGHT_SOURCE_RADIUS,
    VSM_PSD_DECODE_OFFSET_LIGHT_TYPE,
    VSM_PSD_DECODE_OFFSET_MIN_MIP_LEVEL,
    VSM_PSD_DECODE_OFFSET_RESOLUTION_LOD_BIAS,
    VSM_PSD_DECODE_OFFSET_SHADOW_VIEW_TO_CLIP,
    VSM_PSD_DECODE_OFFSET_TEXEL_DITHER_SCALE,
    VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV,
    VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV_NORMAL as UV_NORMAL_OFFSET
} from "../src/composing/vsm/VirtualShadowMapProjectionData";
import {
    type IVsmTestContext,
    createVsmDepthTestContext,
    disposeVsmDepthTestContext,
    waitForGpu
} from "./VsmDepthPrepassTestUtils";

const POOL_PAGES_X = 8;
const MAX_PHYSICAL_PAGES = 64;
const POOL_TEXELS = POOL_PAGES_X * 128;
const LEVEL_RADIUS_CM = 1024;
const BASE_ID = 8192;
const PAGE_TABLE_WIDTH = 256;
const PAGE_TABLE_HEIGHT = 192;
// +1 level headroom: block for id 8192 spans [8192*92, 8193*92).
const PROJECTION_WORDS = (BASE_ID + 18) * 92;
const VSM_PACKED_CLIP_LEVEL_BIAS = 1024;

function buildLevelViewToClip(): Matrix4 {
    const worldToView = new Matrix4().lookAt(
        new Vector3(0, 0, 0),
        new Vector3(0, 0, -1),
        new Vector3(0, 1, 0)
    );
    const far = 4096;
    const near = 1;
    const proj = new Matrix4();
    proj.set(
        1 / LEVEL_RADIUS_CM,
        0,
        0,
        0,
        0,
        1 / LEVEL_RADIUS_CM,
        0,
        0,
        0,
        0,
        1 / (far - near),
        far / (far - near),
        0,
        0,
        0,
        1
    );
    return proj.multiply(worldToView);
}

/** three column-major -> UE row-vector `Matrix`. */
function ueRows(three: Matrix4): Matrix {
    const rows: number[][] = [];
    for (let row = 0; row < 4; ++row) {
        rows.push([
            three.elements[row * 4 + 0],
            three.elements[row * 4 + 1],
            three.elements[row * 4 + 2],
            three.elements[row * 4 + 3]
        ]);
    }
    return new Matrix(rows);
}

/** Packs the 368-byte projection block for `BASE_ID` directly at the documented offsets. */
function packProjectionBlock(words: Uint32Array): void {
    const viewToClip = buildLevelViewToClip();
    const identity = new Matrix([
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1]
    ]);
    const uvMatrix = CalcTranslatedWorldToShadowUVMatrix(identity, ueRows(viewToClip));
    const normalMatrix = CalcTranslatedWorldToShadowUVNormalMatrix(identity, ueRows(viewToClip));
    const view = new DataView(words.buffer);
    const block = BASE_ID * 92 * 4;
    const putMatrix = (offset: number, matrix: Matrix): void => {
        for (let row = 0; row < 4; ++row) {
            for (let column = 0; column < 4; ++column) {
                view.setFloat32(
                    block + offset + (row * 4 + column) * 4,
                    matrix.M[row][column],
                    true
                );
            }
        }
    };
    putMatrix(VSM_PSD_DECODE_OFFSET_SHADOW_VIEW_TO_CLIP, ueRows(viewToClip));
    putMatrix(VSM_PSD_DECODE_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV, uvMatrix);
    putMatrix(UV_NORMAL_OFFSET, normalMatrix);
    view.setFloat32(block + VSM_PSD_DECODE_OFFSET_LIGHT_DIRECTION + 0, 0, true);
    view.setFloat32(block + VSM_PSD_DECODE_OFFSET_LIGHT_DIRECTION + 4, 0, true);
    view.setFloat32(block + VSM_PSD_DECODE_OFFSET_LIGHT_DIRECTION + 8, -1, true);
    view.setUint32(block + VSM_PSD_DECODE_OFFSET_LIGHT_TYPE, LightType_Directional, true);
    view.setFloat32(block + VSM_PSD_DECODE_OFFSET_LIGHT_RADIUS, 0, true);
    view.setFloat32(block + VSM_PSD_DECODE_OFFSET_LIGHT_SOURCE_RADIUS, 0, true);
    view.setFloat32(block + VSM_PSD_DECODE_OFFSET_RESOLUTION_LOD_BIAS, 0, true);
    view.setFloat32(block + VSM_PSD_DECODE_OFFSET_TEXEL_DITHER_SCALE, 1, true);
    view.setInt32(
        block + VSM_PSD_DECODE_OFFSET_CLIPMAP_LEVEL,
        ((8 + VSM_PACKED_CLIP_LEVEL_BIAS) << 16) | 17,
        true
    );
    view.setUint32(block + VSM_PSD_DECODE_OFFSET_FLAGS, 0, true);
    view.setUint32(block + VSM_PSD_DECODE_OFFSET_MIN_MIP_LEVEL, 0, true);
    view.setUint32(block + VSM_PSD_DECODE_OFFSET_LIGHT_ID, 1, true);
}

describe("VSM sampling (phase 4)", function () {
    this.timeout(600000);

    let context: IVsmTestContext | null = null;

    before(async function () {
        this.timeout(120000);
        context = await createVsmDepthTestContext(POOL_TEXELS, POOL_TEXELS);
        if (context === null) this.skip();
    });

    after(() => {
        disposeVsmDepthTestContext(context);
        context = null;
    });

    it("lit and shadowed probes via TraceDirectional; corrupt page table mutation is all-lit", async () => {
        const ctx = context!;
        const pass = new VirtualShadowMapPageDepthPass(ctx.renderer, {
            physicalPagesX: POOL_PAGES_X,
            maxPhysicalPages: MAX_PHYSICAL_PAGES,
            deriveDepthMaterial: source => source
        });

        // The box, exactly as in the phase-3 pool test.
        const scene = new Scene();
        const box = new Mesh(new BoxGeometry(60, 60, 60), new MeshBasicNodeMaterial());
        box.castShadow = true;
        box.position.set(100, 100, -400);
        box.updateMatrixWorld(true);
        scene.add(box);
        const camera = new PerspectiveCamera(30, 1, 0.05, 500);
        camera.position.set(1.0, 1.0, -2.4);

        const allocatedPages: Array<[number, number, number, number]> = [];
        for (let py = 55; py <= 59; ++py) {
            for (let px = 68; px <= 72; ++px) {
                allocatedPages.push([px, py, px - 68, py - 55]);
            }
        }
        const target = new RenderTarget(64, 64);
        pass.renderPageDepths({
            scene,
            camera,
            levels: [
                {
                    worldToView: new Matrix4(),
                    viewToClip: buildLevelViewToClip(),
                    allocatedPages,
                    levelRadiusCm: LEVEL_RADIUS_CM
                }
            ]
        });
        await waitForGpu(ctx.device);

        // Synthetic page table block: handle BASE_ID -> block (128, 0) with rowShift 8.
        // three r187 freezes a read-only storage binding's content at first upload, so each
        // phase gets its own pre-filled attribute (needsUpdate does not propagate here — the
        // production path mutates the page table through compute, which shares one buffer).
        const makeTable = (fill: (array: Uint32Array) => void): StorageBufferAttribute => {
            const attribute = new StorageBufferAttribute(
                new Uint32Array(PAGE_TABLE_WIDTH * PAGE_TABLE_HEIGHT),
                1
            );
            fill(attribute.array as Uint32Array);
            attribute.needsUpdate = true;
            return attribute;
        };
        const entriesInto =
            (physical: { x: number; y: number } | null) =>
            (array: Uint32Array): void => {
                if (physical === null) return;
                for (const [cx, cy] of allocatedPages) {
                    // Entries are indexed by the RAW per-level page coordinates (0..127).
                    array[cy * PAGE_TABLE_WIDTH + 128 + cx] = ShadowEncodePageTable(
                        physical,
                        true,
                        false
                    );
                }
            };
        const zeroTable = makeTable(entriesInto(null));
        const variantTable = makeTable(entriesInto({ x: 7, y: 7 }));
        const cleanTable = makeTable(entriesInto(null));
        {
            const array = cleanTable.array as Uint32Array;
            for (const [cx, cy, poolX, poolY] of allocatedPages) {
                array[cy * PAGE_TABLE_WIDTH + 128 + cx] = ShadowEncodePageTable(
                    { x: poolX, y: poolY },
                    true,
                    false
                );
            }
            cleanTable.needsUpdate = true;
        }
        let pageTable = cleanTable;

        const projectionData = new StorageBufferAttribute(new Uint32Array(PROJECTION_WORDS), 1);
        packProjectionBlock(projectionData.array as Uint32Array);
        projectionData.needsUpdate = true;

        const samplingUniforms = {
            pvtHigh: uniform(vec3(0, 0, 0)),
            pvtLow: uniform(vec3(0, 0, 0)),
            frameIndex: uniform(0, "uint"),
            vsmId: uniform(BASE_ID, "uint"),
            lightDirection: uniform(vec3(0, 0, -1)),
            sourceRadius: uniform(0)
        };
        const makeSamplingContext = (
            table: StorageBufferAttribute
        ): IVirtualShadowMapSamplingContext => ({
            projectionData: storageOf(projectionData, "uint", projectionData.count),
            pageTable: storageOf(table, "uint", table.count),
            pageTableWidth: uniform(PAGE_TABLE_WIDTH, "uint"),
            physicalPagePool: pass.poolTexture,
            primaryPreViewTranslationHigh: samplingUniforms.pvtHigh,
            primaryPreViewTranslationLow: samplingUniforms.pvtLow,
            pageTableRowShift: uniform(8, "uint"),
            pageTableRowMask: uniform(0xff, "uint")
        });
        const makeProbeGraph = (
            table: StorageBufferAttribute
        ): { graph: unknown; ctx: IVirtualShadowMapSamplingContext } => {
            const samplingCtx = makeSamplingContext(table);
            const probeGraph = Fn(() => {
                const translatedWorld = positionWorld.mul(100.0).toVar();
                // DIAG: single-sample path — G = bValid, B/A = physical texel address (scaled).
                // DIAG: the sampler's own base page from its UV path.
                const uvz = vsmProjectionMulRowVector(
                    samplingCtx,
                    samplingUniforms.vsmId,
                    VSM_PSD_OFFSET_TRANSLATED_WORLD_TO_SHADOW_UV,
                    vec4(translatedWorld, 1.0)
                );
                const diagPageX = uvz.x.mul(128.0).div(255.0);
                const diagPageY = uvz.y.mul(128.0).div(255.0);
                const result = sampleVirtualShadowMapDirectional(
                    samplingCtx,
                    samplingUniforms.vsmId,
                    translatedWorld,
                    float(0),
                    normalWorld,
                    true,
                    float(-1)
                );
                void diagPageX;
                void diagPageY;
                return vec4(result.ShadowFactor, result.bValid, 0, 1);
            })();
            return { graph: probeGraph, ctx: samplingCtx };
        };

        // Probe planes: green marks "sampled pixel", red = shadow factor.
        const probeScene = new Scene();
        const probeMeshes: Mesh[] = [];
        const addProbe = (position: [number, number, number], size: number): Mesh => {
            const mesh = new Mesh(new PlaneGeometry(size, size), new MeshBasicNodeMaterial());
            mesh.position.set(position[0], position[1], position[2]);
            mesh.updateMatrixWorld(true);
            probeScene.add(mesh);
            probeMeshes.push(mesh);
            return mesh;
        };
        let currentCtx: IVirtualShadowMapSamplingContext | null = null;
        const useTable = (table: StorageBufferAttribute): void => {
            pageTable = table;
            const built = makeProbeGraph(table);
            currentCtx = built.ctx;
            const graph = built.graph;
            for (const mesh of probeMeshes) {
                const material = new MeshBasicNodeMaterial();
                material.colorNode = graph as never;
                mesh.material = material;
            }
        };
        addProbe([1.0, 1.0, -3.0], 0.04);
        addProbe([1.15, 1.0, -4.31], 0.08).frustumCulled = false;

        const readPixels = async (): Promise<{ green: number; lit: number; dark: number }> => {
            await waitForGpu(ctx.device);
            const pixels = await ctx.renderer.readRenderTargetPixelsAsync(target, 0, 0, 64, 64);
            const flat = pixels as Uint8Array;
            let green = 0;
            let lit = 0;
            let dark = 0;
            for (let i = 0; i < 64 * 64; ++i) {
                // lit: shadow factor high (invalid pages and unoccluded receivers alike);
                // dark: a VALID sample (G = bValid) that came back occluded.
                if (flat[i * 4] > 200) lit++;
                else if (flat[i * 4 + 1] > 100 && flat[i * 4] < 30) dark++;
                if (flat[i * 4 + 1] > 100) green++;
            }
            return { green, lit, dark };
        };
        const renderProbes = async (): Promise<{ green: number; lit: number; dark: number }> => {
            ctx.renderer.setRenderTarget(target);
            ctx.renderer.setClearColor(0x000000);
            ctx.renderer.clear(true, true, false);
            ctx.renderer.render(probeScene, camera);
            ctx.renderer.setRenderTarget(null);
            await waitForGpu(ctx.device);
            return await readPixels();
        };

        // Warm-up: the first renders of a fresh pipeline (compilation + bind-group creation)
        // do not reliably reflect buffer updates; discard them before the measured phases.
        useTable(cleanTable);
        await renderProbes();
        await renderProbes();

        // Mutation: an all-invalid page table must light every probe.
        useTable(zeroTable);
        const mutated = await renderProbes();
        {
            const row = await ctx.renderer.readRenderTargetPixelsAsync(target, 0, 32, 64, 1);
            const samples: string[] = [];
            for (const x of [4, 31, 45]) {
                const o = x * 4;
                samples.push(`x${x}=f${row[o]} v${row[o + 1]} px${row[o + 2]} py${row[o + 3]}`);
            }
            // eslint-disable-next-line no-console
            console.log(`P4 DIAG mutation row: ${samples.join(" ")}`);
            const gpuWords = (await ctx.renderer.getArrayBufferAsync(
                pageTable as never,
                null,
                0,
                pageTable.count * 4
            )) as Uint32Array;
            // eslint-disable-next-line no-console
            console.log(
                `P4 DIAG gpu table: w14790=${gpuWords[14790]} w14276=${gpuWords[14276]} ` +
                    `nonZero=${Array.from(gpuWords).filter(w => w !== 0).length}`
            );
        }
        // eslint-disable-next-line no-console
        console.log(
            `P4 DIAG mutation(zero table): green=${mutated.green} lit=${mutated.lit} dark=${mutated.dark}`
        );
        assert.isAbove(mutated.lit, 40, "probes must rasterize (lit via invalid pages)");
        assert.equal(mutated.dark, 0, "mutation: invalid page table must light everything");

        // Discriminator: valid entries pointing at an EMPTY pool page (7,7) — if the sampler
        // honors this table, everything is lit (occluder depth 0).
        useTable(variantTable);
        const variant = await renderProbes();
        // eslint-disable-next-line no-console
        console.log(
            `P4 DIAG variant(empty pool page): green=${variant.green} lit=${variant.lit} dark=${variant.dark}`
        );

        // Restore: the shadowed probe goes dark, the lit probe stays lit.
        useTable(cleanTable);
        pageTable.needsUpdate = true;

        const clean = await renderProbes();
        {
            const readCtx = currentCtx!;
            const wordRead = Fn(() => {
                const word = readCtx.pageTable
                    .element(uint(57).mul(readCtx.pageTableWidth).add(uint(198)))
                    .toVar();
                return vec4(
                    float(word.bitAnd(0xff)).mul(1.0 / 255.0),
                    float(word.shiftRight(8).bitAnd(0xff)).mul(1.0 / 255.0),
                    float(word.shiftRight(16).bitAnd(0xff)).mul(1.0 / 255.0),
                    1
                );
            })();
            const wordMaterial = new MeshBasicNodeMaterial();
            wordMaterial.colorNode = wordRead;
            const wordMesh = new Mesh(new PlaneGeometry(0.08, 0.08), wordMaterial);
            wordMesh.position.set(1.15, 1.06, -4.31);
            wordMesh.frustumCulled = false;
            probeScene.add(wordMesh);
            const wordStats = await renderProbes();
            // eslint-disable-next-line no-console
            console.log(`P4 DIAG word stats: lit=${wordStats.lit} dark=${wordStats.dark}`);
            const row = await ctx.renderer.readRenderTargetPixelsAsync(target, 40, 30, 8, 1);
            const samples: string[] = [];
            for (let i = 0; i < 8; ++i) {
                samples.push(`${row[i * 4]},${row[i * 4 + 1]},${row[i * 4 + 2]}`);
            }
            // eslint-disable-next-line no-console
            console.log(`P4 DIAG clean word row: ${samples.join(" ")}`);
            probeScene.remove(wordMesh);
            wordMaterial.dispose();
        }
        {
            const row = await ctx.renderer.readRenderTargetPixelsAsync(target, 0, 32, 64, 1);
            const samples: string[] = [];
            for (const x of [29, 31, 40, 42, 44, 46]) {
                const o = x * 4;
                samples.push(`x${x}=f${row[o]} v${row[o + 1]} px${row[o + 2]} py${row[o + 3]}`);
            }
            // eslint-disable-next-line no-console
            console.log(`P4 DIAG clean row: ${samples.join(" ")}`);
        }
        assert.isAbove(clean.lit, 20, "lit probe must sample factor 1");
        assert.isAbove(clean.dark, 10, "shadowed probe must sample factor 0");
        ctx.errors.assertNone("sampling");
        pass.dispose();
    });
});
