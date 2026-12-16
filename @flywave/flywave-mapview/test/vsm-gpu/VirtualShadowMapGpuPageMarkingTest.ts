/* Copyright (C) 2025 flywave.gl contributors */

/**
 * GPU ↔ CPU-twin differential tests for the two Virtual Shadow Map page-marking kernels
 * (phase 2, step T1b):
 *
 *   GeneratePageFlagsFromPixels  (VirtualShadowMapPageMarking.usf:320-615, directional branch)
 *   MarkCoarsePages              (VirtualShadowMapPageMarking.usf:800-873, directional branch)
 *
 * Every scenario is run in the two dispatches that share the UE statement body:
 *   - serial: dispatch (1,1,1), one thread walks every pixel/thread in the twin's order;
 *   - normal: the UE dispatch (8x8 threads, grid from ViewRect / PixelStride; 256x1 for coarse).
 * Both must match the twin (`reference/VirtualShadowMapPageMarkingReference.ts`) bit for bit over
 * the whole `pageRequestFlags` buffer.
 *
 * The depth input is exercised both ways through the same emitter:
 *   - depth32float texture rendered from a TSL field (production depth-prepass shape);
 *   - float storage buffer.
 *
 * The suite skips cleanly when the karma browser has no WebGPU adapter, so the default
 * (disable-gpu) karma run stays green.
 */

import { assert } from "chai";
import { vec3 } from "three/tsl";
import { type Node, WebGPURenderer } from "three/webgpu";

import { VirtualShadowMapGpuBuffers } from "../../src/composing/vsm/gpu/VirtualShadowMapGpuBuffers";
import {
    type IVirtualShadowMapGpuLayout,
    createVirtualShadowMapGpuLayout
} from "../../src/composing/vsm/gpu/VirtualShadowMapGpuLayout";
import {
    type IGeneratePageFlagsFromPixelsKernels,
    type IVirtualShadowMapPageMarkingGpuPixelInputs,
    type IVirtualShadowMapPageMarkingViewData,
    createGeneratePageFlagsFromPixelsKernels,
    createMarkCoarsePagesKernels,
    createMarkPageAtMipKernels,
    createVirtualShadowMapPageMarkingDepthStorageInput,
    createVirtualShadowMapPageMarkingDepthTextureInput,
    createVirtualShadowMapPageMarkingKernelUniforms,
    getGeneratePageFlagsFromPixelsDispatch
} from "../../src/composing/vsm/gpu/VirtualShadowMapPageMarkingKernels";
import { VirtualShadowMapPageMarkingGpuAuxBuffers } from "../../src/composing/vsm/gpu/VirtualShadowMapPageMarkingSupport";
import {
    type TslNode,
    uint,
    uniform
} from "../../src/composing/vsm/gpu/VirtualShadowMapTslInterop";
import { type VirtualShadowMapPageManagementState } from "../../src/composing/vsm/reference/VirtualShadowMapPageManagementState";
import { VSM_PAGE_FLAGS_PIXEL } from "../../src/composing/vsm/reference/VirtualShadowMapPageMarkingReference";
import {
    VSM_MAX_SINGLE_PAGE_SHADOW_MAPS,
    VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL,
    VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW,
    VSM_PROJ_FLAG_UNREFERENCED
} from "../../src/composing/vsm/VirtualShadowMapDefinitions";
import {
    type VirtualShadowMapProjectionShaderData,
    packVirtualShadowMapProjectionShaderData
} from "../../src/composing/vsm/VirtualShadowMapProjectionData";
import {
    type IVirtualShadowMapGpuTestContext,
    assertGpuBufferExact,
    createVirtualShadowMapGpuTestContext,
    disposeVirtualShadowMapGpuTestContext,
    readVirtualShadowMapGpuBuffer,
    runKernel
} from "./VirtualShadowMapGpuTestUtils";
import {
    createMarkingTwinState,
    createStepDepthField,
    makeMarkingView,
    makeShadowUVMatrix,
    makeSyntheticProjectionData,
    markingLayoutOptions,
    packMarkingProjectionData,
    runMarkingTwin
} from "./VirtualShadowMapMarkingScenario";
import {
    type IRenderedDepthTexture,
    evaluateDepthField,
    renderDepthTextureFromField
} from "./VirtualShadowMapMarkingTestUtils";

const BASE_ID = VSM_MAX_SINGLE_PAGE_SHADOW_MAPS; // 8192

/** One complete page-marking scenario. */
interface IMarkingGpuScenario {
    name: string;
    layout: IVirtualShadowMapGpuLayout;
    state: VirtualShadowMapPageManagementState;
    view: IVirtualShadowMapPageMarkingViewData;
    projectionEntries: Map<number, VirtualShadowMapProjectionShaderData>;
    projectionBuffer: ArrayBuffer;
    directionalLightIds: number[];
    virtualShadowMapIds: number[];
    numFullShadowMaps: number;
    /** Layout size when active ids need blocks beyond `numFullShadowMaps` (default same). */
    layoutNumFullShadowMaps: number;
    width: number;
    height: number;
    depth: Float32Array;
    normals: Float32Array | null;
    coarseFirst: boolean;
    firstPerson: boolean;
    expectsNoMarkings: boolean;
    pageTableEntriesPerRow: number;
    /** Set when the depth is read through a rendered depth32float texture. */
    depthField: ReturnType<typeof createStepDepthField> | null;
}

/** Builds entries for one clipmap: `firstLevel`..`firstLevel + levelCount - 1`. */
function makeClipmapEntries(
    baseId: number,
    firstLevel: number,
    levelCount: number,
    uvMatrix: ReturnType<typeof makeShadowUVMatrix>,
    flagsForIndex: (index: number) => number = () => 0
): Map<number, VirtualShadowMapProjectionShaderData> {
    const entries = new Map<number, VirtualShadowMapProjectionShaderData>();
    for (let index = 0; index < levelCount; ++index) {
        entries.set(
            baseId + index,
            makeSyntheticProjectionData({
                clipmapLevel: firstLevel + index,
                clipmapIndex: index,
                clipmapLevelCountRemaining: levelCount - index,
                uvMatrix,
                flags: flagsForIndex(index)
            })
        );
    }
    return entries;
}

/** Assembles a scenario from its entries and depth buffer. */
function buildScenario(options: {
    name: string;
    width: number;
    height: number;
    svPositionToTranslatedWorld: readonly number[];
    entries: Map<number, VirtualShadowMapProjectionShaderData>;
    directionalLightIds: number[];
    numFullShadowMaps: number;
    /** Layout size when the active ids need blocks beyond `numFullShadowMaps` (default same). */
    layoutNumFullShadowMaps?: number;
    depth: Float32Array;
    normals?: Float32Array | null;
    view?: {
        pixelStride?: readonly [number, number];
        bCullBackfacingPixels?: boolean;
        pageDilationBorderSizeDirectional?: number;
        globalResolutionLodBias?: number;
        firstPersonPixelRequestBias?: number;
    };
    coarseFirst?: boolean;
    firstPerson?: boolean;
    expectsNoMarkings?: boolean;
    pageTableEntriesPerRow?: number;
    virtualShadowMapIds?: number[];
    depthField?: ReturnType<typeof createStepDepthField> | null;
}): IMarkingGpuScenario {
    const layoutOptions = markingLayoutOptions(
        options.layoutNumFullShadowMaps ?? options.numFullShadowMaps,
        options.pageTableEntriesPerRow ?? 1
    );
    const layout = createVirtualShadowMapGpuLayout(layoutOptions);
    const state = runMarkingTwinState(
        options.layoutNumFullShadowMaps ?? options.numFullShadowMaps,
        options.pageTableEntriesPerRow ?? 1
    );
    const virtualShadowMapIds: number[] =
        options.virtualShadowMapIds ?? [...options.entries.keys()].sort((a, b) => a - b);
    const view = makeMarkingView({
        width: options.width,
        height: options.height,
        svPositionToTranslatedWorld: options.svPositionToTranslatedWorld,
        pixelStride: options.view?.pixelStride,
        bCullBackfacingPixels: options.view?.bCullBackfacingPixels,
        pageDilationBorderSizeDirectional: options.view?.pageDilationBorderSizeDirectional,
        globalResolutionLodBias: options.view?.globalResolutionLodBias,
        firstPersonPixelRequestBias: options.view?.firstPersonPixelRequestBias
    });
    return {
        name: options.name,
        layout,
        state,
        view,
        projectionEntries: options.entries,
        projectionBuffer: packMarkingProjectionData(options.entries),
        directionalLightIds: options.directionalLightIds,
        virtualShadowMapIds,
        numFullShadowMaps: options.numFullShadowMaps,
        layoutNumFullShadowMaps: options.layoutNumFullShadowMaps ?? options.numFullShadowMaps,
        width: options.width,
        height: options.height,
        depth: options.depth,
        normals: options.normals ?? null,
        coarseFirst: options.coarseFirst ?? true,
        firstPerson: options.firstPerson ?? false,
        expectsNoMarkings: options.expectsNoMarkings ?? false,
        pageTableEntriesPerRow: options.pageTableEntriesPerRow ?? 1,
        depthField: options.depthField ?? null
    };
}

function runMarkingTwinState(
    numFullShadowMaps: number,
    pageTableEntriesPerRow = 1
): VirtualShadowMapPageManagementState {
    return createMarkingTwinState(markingLayoutOptions(numFullShadowMaps, pageTableEntriesPerRow));
}

/** The twin run for a scenario (bit-exact expected buffer). */
function runTwinScenario(scenario: IMarkingGpuScenario): Uint32Array {
    const result = runMarkingTwin({
        state: scenario.state,
        projectionData: scenario.projectionBuffer,
        view: scenario.view,
        depth: scenario.depth,
        width: scenario.width,
        normals: scenario.normals,
        directionalLightIds: scenario.directionalLightIds,
        virtualShadowMapIds: scenario.virtualShadowMapIds,
        numFullShadowMaps: scenario.numFullShadowMaps,
        coarseFirst: scenario.coarseFirst,
        firstPerson: scenario.firstPerson
    });
    return result.pageRequestFlags;
}

/** Twin write count, for the "no markings" assertion. */
function countNonZero(values: Uint32Array): number {
    let count = 0;
    for (const value of values) if (value !== 0) count += 1;
    return count;
}

/** Runs one scenario on the GPU in one mode and returns the page-request flags. */
async function runGpuScenario(
    context: IVirtualShadowMapGpuTestContext,
    scenario: IMarkingGpuScenario,
    mode: "serial" | "normal",
    useTextureDepth: boolean,
    renderedDepth: IRenderedDepthTexture | null
): Promise<Uint32Array> {
    const buffers = new VirtualShadowMapGpuBuffers(scenario.layout);
    for (const [id, data] of scenario.projectionEntries) {
        buffers.seedProjectionData(id, packVirtualShadowMapProjectionShaderData(data));
    }
    buffers.seed("vsmIds", scenario.virtualShadowMapIds);
    buffers.seed("pageRequestFlags", new Uint32Array(scenario.layout.pageRequestFlagsElementCount));

    const aux = new VirtualShadowMapPageMarkingGpuAuxBuffers(scenario.layout, {
        directionalLightIds: scenario.directionalLightIds.length,
        depthElements: useTextureDepth ? undefined : scenario.width * scenario.height,
        normalElements: scenario.normals === null ? undefined : scenario.width * scenario.height
    });
    aux.seed("directionalLightIds", scenario.directionalLightIds);
    if (scenario.normals !== null) {
        aux.seed("worldNormalStorage", scenario.normals);
    }

    let pixelInputs: IVirtualShadowMapPageMarkingGpuPixelInputs;
    if (useTextureDepth) {
        assert.isNotNull(renderedDepth);
        pixelInputs = createVirtualShadowMapPageMarkingDepthTextureInput(renderedDepth.texture);
    } else {
        aux.seed("depthStorage", scenario.depth);
        pixelInputs = createVirtualShadowMapPageMarkingDepthStorageInput(
            aux.view("depthStorage"),
            uniform(scenario.width, "uint")
        );
    }
    if (scenario.firstPerson) {
        pixelInputs.isFirstPerson = () => uint(1).notEqual(uint(0));
    }
    if (scenario.normals !== null) {
        const normalStorage = aux.view("worldNormalStorage");
        const width = scenario.width;
        pixelInputs.worldNormal = (x, y) => {
            const base = y.mul(uint(width)).add(x).mul(uint(3));
            return vec3(
                normalStorage.element(base) as Node<"float">,
                normalStorage.element(base.add(uint(1))) as Node<"float">,
                normalStorage.element(base.add(uint(2))) as Node<"float">
            );
        };
    }

    const uniforms = createVirtualShadowMapPageMarkingKernelUniforms(
        scenario.layout,
        scenario.view
    );
    const pixelKernels: IGeneratePageFlagsFromPixelsKernels =
        createGeneratePageFlagsFromPixelsKernels(
            buffers,
            uniforms,
            aux.view("directionalLightIds"),
            scenario.directionalLightIds.length,
            pixelInputs
        );
    const coarseKernels = createMarkCoarsePagesKernels(
        buffers,
        uniforms,
        buffers.views("vsmIds").ro,
        scenario.numFullShadowMaps,
        0
    );
    const pixelKernel = mode === "serial" ? pixelKernels.serial : pixelKernels.normal;
    const coarseKernel = mode === "serial" ? coarseKernels.serial : coarseKernels.normal;

    const label = `${scenario.name} (${mode}${useTextureDepth ? ", depth texture" : ""})`;
    if (scenario.coarseFirst) {
        await runKernel(context, coarseKernel, `${label} MarkCoarsePages`);
        await runKernel(context, pixelKernel, `${label} GeneratePageFlagsFromPixels`);
    } else {
        await runKernel(context, pixelKernel, `${label} GeneratePageFlagsFromPixels`);
        await runKernel(context, coarseKernel, `${label} MarkCoarsePages`);
    }
    const result = await readVirtualShadowMapGpuBuffer(context, buffers, "pageRequestFlags");
    context.errors.assertNone(label);
    buffers.dispose();
    aux.dispose();
    return result as Uint32Array;
}

/**
 * Offline WGSL compilation (no GPU needed): builds the generated shader text through the same
 * node builder the renderer uses and pins the parts that matter for the UE port.
 */
function compileKernelWgsl(kernel: TslNode, existingRenderer?: WebGPURenderer): string {
    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    };
    let renderer = existingRenderer;
    if (renderer === undefined) {
        renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement });
        renderer.hasFeature = () => true;
        renderer.hasCompatibility = () => false;
        (renderer as unknown as { _bindings: unknown })._bindings = {
            getSharedBindGroup: (group: unknown) => group
        };
    }
    const backend = renderer.backend as unknown as {
        createNodeBuilder(
            object: unknown,
            target: unknown
        ): { compute: unknown; build(): void; computeShader: string };
    };
    const builder = backend.createNodeBuilder(null, renderer);
    builder.compute = kernel;
    builder.build();
    return builder.computeShader;
}

/** Number of `var<storage...>` bindings in a WGSL module. */
function countStorageBindings(wgsl: string): number {
    return (wgsl.match(/@binding\(\s*\d+\s*\)\s*@group\(\s*0\s*\)\s*var<storage/g) ?? []).length;
}

describe("VSM page marking offline WGSL", () => {
    function buildKernels() {
        const entries = new Map<number, VirtualShadowMapProjectionShaderData>();
        const lightA = makeClipmapEntries(
            BASE_ID,
            6,
            4,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5)
        );
        const lightB = makeClipmapEntries(
            BASE_ID + 4,
            6,
            4,
            makeShadowUVMatrix(1 / 8192, -1 / 8192, 0.25, 0.75)
        );
        for (const [id, data] of lightA) entries.set(id, data);
        for (const [id, data] of lightB) entries.set(id, data);
        const scenario = buildScenario({
            name: "offline WGSL",
            width: 16,
            height: 16,
            svPositionToTranslatedWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, -8, -8, -256, 1],
            entries,
            directionalLightIds: [BASE_ID, BASE_ID + 4],
            numFullShadowMaps: 8,
            depth: new Float32Array(16 * 16).fill(0.75)
        });
        const buffers = new VirtualShadowMapGpuBuffers(scenario.layout);
        const aux = new VirtualShadowMapPageMarkingGpuAuxBuffers(scenario.layout, {
            directionalLightIds: scenario.directionalLightIds.length,
            depthElements: scenario.width * scenario.height,
            normalElements: scenario.width * scenario.height
        });
        const uniforms = createVirtualShadowMapPageMarkingKernelUniforms(
            scenario.layout,
            scenario.view
        );
        const storageInputs = createVirtualShadowMapPageMarkingDepthStorageInput(
            aux.view("depthStorage"),
            uniform(scenario.width, "uint")
        );
        const normalStorage = aux.view("worldNormalStorage");
        const normalInputs: IVirtualShadowMapPageMarkingGpuPixelInputs = {
            ...storageInputs,
            worldNormal: (x, y) =>
                vec3(
                    normalStorage.element(
                        y.mul(uint(scenario.width)).add(x).mul(uint(3))
                    ) as Node<"float">,
                    normalStorage.element(
                        y.mul(uint(scenario.width)).add(x).mul(uint(3)).add(uint(1))
                    ) as Node<"float">,
                    normalStorage.element(
                        y.mul(uint(scenario.width)).add(x).mul(uint(3)).add(uint(2))
                    ) as Node<"float">
                )
        };
        return {
            buffers,
            aux,
            storagePixel: createGeneratePageFlagsFromPixelsKernels(
                buffers,
                uniforms,
                aux.view("directionalLightIds"),
                scenario.directionalLightIds.length,
                storageInputs
            ),
            normalPixel: createGeneratePageFlagsFromPixelsKernels(
                buffers,
                uniforms,
                aux.view("directionalLightIds"),
                scenario.directionalLightIds.length,
                normalInputs
            ),
            coarse: createMarkCoarsePagesKernels(
                buffers,
                uniforms,
                buffers.views("vsmIds").ro,
                scenario.numFullShadowMaps,
                0
            ),
            mip: createMarkPageAtMipKernels(buffers, uniforms, BASE_ID, 1, storageInputs)
        };
    }

    it("compiles the kernel variants with at most 8 storage bindings", () => {
        const kernels = buildKernels();
        const variants: Array<[string, TslNode]> = [
            ["generate-normal", kernels.storagePixel.normal.kernel],
            ["generate-serial", kernels.storagePixel.serial.kernel],
            ["coarse-normal", kernels.coarse.normal.kernel],
            ["coarse-serial", kernels.coarse.serial.kernel],
            ["generate-normal-with-normals", kernels.normalPixel.normal.kernel],
            ["mark-page-mip", kernels.mip.normal.kernel]
        ];
        for (const [name, kernel] of variants) {
            const wgsl = compileKernelWgsl(kernel);
            const bindings = countStorageBindings(wgsl);
            assert.isAtLeast(bindings, 2, `${name}: storage bindings`);
            assert.isAtMost(bindings, 8, `${name}: storage bindings (WebGPU baseline)`);
            assert.notMatch(
                wgsl,
                /subgroup(Add|ExclusiveAdd|Broadcast|Ballot|Elect)/,
                `${name}: no subgroup intrinsics`
            );
            if (name.startsWith("generate")) {
                assert.include(wgsl, "log2", `${name}: clipmap level uses log2`);
            }
            if (name === "mark-page-mip") {
                // A1: the level dimensions must be an expression of the mip uniform, not a
                // constant 16384/16383 baked into the shader.
                assert.match(
                    wgsl,
                    />>\s*object\.nodeUniform\d+/,
                    `${name}: CalcLevelDimsTexels shifts by the mip uniform`
                );
                assert.notInclude(wgsl, "16383u", `${name}: no baked max address`);
                assert.include(wgsl, "25u", `${name}: pixel page flags`);
            }
        }
        assert.include(
            compileKernelWgsl(kernels.storagePixel.normal.kernel),
            "storage",
            "storage depth variant reads an array"
        );
        kernels.buffers.dispose();
        kernels.aux.dispose();
    });

    it("rejects PageMarkingPixelStride outside [1, 128]", () => {
        const make = (stride: readonly [number, number]) => {
            const entries = makeClipmapEntries(
                BASE_ID,
                6,
                1,
                makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5)
            );
            const scenario = buildScenario({
                name: "stride contract",
                width: 16,
                height: 16,
                svPositionToTranslatedWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, -8, -8, -256, 1],
                entries,
                directionalLightIds: [BASE_ID],
                numFullShadowMaps: 1,
                depth: new Float32Array(16 * 16),
                view: { pixelStride: stride }
            });
            const buffers = new VirtualShadowMapGpuBuffers(scenario.layout);
            const uniforms = createVirtualShadowMapPageMarkingKernelUniforms(
                scenario.layout,
                scenario.view
            );
            return {
                buffers,
                build: () =>
                    createGeneratePageFlagsFromPixelsKernels(
                        buffers,
                        uniforms,
                        buffers.views("vsmIds").ro,
                        1,
                        { deviceZ: () => uniform(0, "float") }
                    )
            };
        };
        const zero = make([0, 1]);
        assert.throws(() => zero.build(), /PageMarkingPixelStrideX/);
        zero.buffers.dispose();
        const tooLarge = make([1, 129]);
        assert.throws(() => tooLarge.build(), /PageMarkingPixelStrideY/);
        tooLarge.buffers.dispose();
        const valid = make([128, 128]);
        assert.doesNotThrow(() => valid.build());
        valid.buffers.dispose();
    });
});

/** Runs the test-only injected-mip kernel and compares the whole buffer to a hand expectation. */
async function runInjectedMipCase(
    context: IVirtualShadowMapGpuTestContext,
    scenario: IMarkingGpuScenario,
    mipLevel: number,
    expectedTexelIndex: number,
    mode: "serial" | "normal"
): Promise<void> {
    const buffers = new VirtualShadowMapGpuBuffers(scenario.layout);
    for (const [id, data] of scenario.projectionEntries) {
        buffers.seedProjectionData(id, packVirtualShadowMapProjectionShaderData(data));
    }
    buffers.seed("vsmIds", scenario.virtualShadowMapIds);
    buffers.seed("pageRequestFlags", new Uint32Array(scenario.layout.pageRequestFlagsElementCount));
    const aux = new VirtualShadowMapPageMarkingGpuAuxBuffers(scenario.layout, {
        directionalLightIds: 1,
        depthElements: scenario.width * scenario.height
    });
    aux.seed("directionalLightIds", [BASE_ID]);
    aux.seed("depthStorage", scenario.depth);
    const uniforms = createVirtualShadowMapPageMarkingKernelUniforms(
        scenario.layout,
        scenario.view
    );
    const pixelInputs = createVirtualShadowMapPageMarkingDepthStorageInput(
        aux.view("depthStorage"),
        uniform(scenario.width, "uint")
    );
    const kernels = createMarkPageAtMipKernels(buffers, uniforms, BASE_ID, mipLevel, pixelInputs);
    const expected = new Uint32Array(scenario.layout.pageRequestFlagsElementCount);
    expected[expectedTexelIndex] = 25;
    try {
        const kernel = mode === "serial" ? kernels.serial : kernels.normal;
        await runKernel(context, kernel, `markPage mip ${mipLevel} (${mode})`);
        assertGpuBufferExact(
            await readVirtualShadowMapGpuBuffer(context, buffers, "pageRequestFlags"),
            expected,
            `markPage mip ${mipLevel} (${mode})`
        );
        context.errors.assertNone(`markPage mip ${mipLevel} (${mode})`);
    } finally {
        buffers.dispose();
        aux.dispose();
    }
}

describe("VSM GPU page marking kernels (UE 5.8.4)", function () {
    this.timeout(600000);

    let context: IVirtualShadowMapGpuTestContext | null = null;

    before(async function () {
        this.timeout(120000);
        context = await createVirtualShadowMapGpuTestContext();
        if (context === null) this.skip();
    });

    after(() => {
        disposeVirtualShadowMapGpuTestContext(context);
        context = null;
    });

    // -----------------------------------------------------------------------------------------
    // Scenario fixtures
    // -----------------------------------------------------------------------------------------

    const flatViewMatrix = (worldZ: number, pixels: number) => [
        1,
        0,
        0,
        0,
        0,
        1,
        0,
        0,
        0,
        0,
        0,
        0,
        -pixels / 2,
        -pixels / 2,
        worldZ,
        1
    ];

    /** Two directional lights, four levels each, flat depth. */
    function makeTwoLightScenario(): IMarkingGpuScenario {
        const entries = new Map<number, VirtualShadowMapProjectionShaderData>();
        const lightA = makeClipmapEntries(
            BASE_ID,
            6,
            4,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5)
        );
        const lightB = makeClipmapEntries(
            BASE_ID + 4,
            6,
            4,
            makeShadowUVMatrix(1 / 8192, -1 / 8192, 0.25, 0.75)
        );
        for (const [id, data] of lightA) entries.set(id, data);
        for (const [id, data] of lightB) entries.set(id, data);
        const depth = new Float32Array(16 * 16).fill(0.75);
        return buildScenario({
            name: "two lights, 16x16, stride 1",
            width: 16,
            height: 16,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 16),
            entries,
            directionalLightIds: [BASE_ID, BASE_ID + 4],
            numFullShadowMaps: 8,
            depth
        });
    }

    /** Six levels, depth sweeping the near ground .. far slope, storage depth. */
    function makeMultiLevelScenario(): IMarkingGpuScenario {
        const entries = makeClipmapEntries(
            BASE_ID,
            6,
            6,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5)
        );
        const width = 128;
        const height = 64;
        const depth = new Float32Array(width * height);
        for (let y = 0; y < height; ++y) {
            const value = Math.fround(0.999 - (0.998 * (y + 0.5)) / height);
            for (let x = 0; x < width; ++x) depth[y * width + x] = value;
        }
        return buildScenario({
            name: "six levels, near ground + far slope, 128x64",
            width,
            height,
            svPositionToTranslatedWorld: [
                0.25, 0, 0, 0, 0, 0.25, 0, 0, 0, 0, -4000, 0, -16, -8, 4000, 1
            ],
            entries,
            directionalLightIds: [BASE_ID],
            numFullShadowMaps: 6,
            depth
        });
    }

    /** Full-HD-ish 2K frame (2048x1080) with stride 2. */
    function make2KScenario(): IMarkingGpuScenario {
        const width = 2048;
        const height = 1080;
        const entries = makeClipmapEntries(
            BASE_ID,
            6,
            6,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5)
        );
        const depth = new Float32Array(width * height);
        for (let y = 0; y < height; ++y) {
            const value = Math.fround(0.999 - (0.998 * (y + 0.5)) / height);
            for (let x = 0; x < width; ++x) depth[y * width + x] = value;
        }
        return buildScenario({
            name: "2K 2048x1080, stride 2",
            width,
            height,
            svPositionToTranslatedWorld: [
                0.25, 0, 0, 0, 0, 0.25, 0, 0, 0, 0, -4000, 0, -256, -135, 4000, 1
            ],
            entries,
            directionalLightIds: [BASE_ID],
            numFullShadowMaps: 6,
            depth,
            view: { pixelStride: [2, 2] }
        });
    }

    /** Normals: +Z on the left half, -Z on the right half, cull enabled. */
    function makeBackfaceScenario(): IMarkingGpuScenario {
        const entries = makeClipmapEntries(
            BASE_ID,
            6,
            4,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5)
        );
        for (const data of entries.values()) data.LightDirection = { X: 0, Y: 0, Z: 1 };
        const width = 16;
        const height = 16;
        const depth = new Float32Array(width * height).fill(0.75);
        const normals = new Float32Array(width * height * 3);
        for (let y = 0; y < height; ++y) {
            for (let x = 0; x < width; ++x) {
                const index = (y * width + x) * 3;
                normals[index + 2] = x < width / 2 ? 1 : -1;
            }
        }
        return buildScenario({
            name: "backface normals, left +Z / right -Z",
            width,
            height,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 16),
            entries,
            directionalLightIds: [BASE_ID],
            numFullShadowMaps: 4,
            depth,
            normals,
            view: { bCullBackfacingPixels: true }
        });
    }

    /** Empty depth (cleared to 0): no page requests at all. */
    function makeEmptyDepthScenario(): IMarkingGpuScenario {
        const entries = makeClipmapEntries(
            BASE_ID,
            6,
            4,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5)
        );
        return buildScenario({
            name: "empty depth (clear 0)",
            width: 64,
            height: 64,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 64),
            entries,
            directionalLightIds: [BASE_ID],
            numFullShadowMaps: 4,
            depth: new Float32Array(64 * 64),
            expectsNoMarkings: true
        });
    }

    /** Depth32float texture: step field (near / far), six levels. */
    function makeDepthTextureScenario(): IMarkingGpuScenario {
        const entries = makeClipmapEntries(
            BASE_ID,
            6,
            6,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5)
        );
        const width = 64;
        const height = 64;
        const field = createStepDepthField(width / 2, 0.9, 0.1);
        return buildScenario({
            name: "depth32float texture, step near/far, 64x64",
            width,
            height,
            svPositionToTranslatedWorld: [
                0.25, 0, 0, 0, 0, 0.25, 0, 0, 0, 0, -4000, 0, -8, -8, 4000, 1
            ],
            entries,
            directionalLightIds: [BASE_ID],
            numFullShadowMaps: 6,
            depth: evaluateDepthField(field, width, height),
            depthField: field
        });
    }

    /** Dilation around a page corner (four dither parities). */
    function makeDilationScenario(): IMarkingGpuScenario {
        const uvMatrix = makeShadowUVMatrix(1 / 16384, -1 / 16384, 8315 / 16384, 8318 / 16384);
        const entries = makeClipmapEntries(BASE_ID, 6, 4, uvMatrix);
        const depth = new Float32Array(16 * 16);
        for (const x of [8, 9, 10, 11]) depth[8 * 16 + x] = 0.75;
        return buildScenario({
            name: "dilation around a page corner",
            width: 16,
            height: 16,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 16),
            entries,
            directionalLightIds: [BASE_ID],
            numFullShadowMaps: 4,
            depth,
            view: { pageDilationBorderSizeDirectional: 0.05 }
        });
    }

    /** Negative shadow UV: must clamp to page 0, not wrap to the last page. */
    function makeNegativeUvScenario(): IMarkingGpuScenario {
        const entries = makeClipmapEntries(
            BASE_ID,
            6,
            4,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, -0.9, 0.5)
        );
        return buildScenario({
            name: "negative shadow UV clamps to page 0",
            width: 16,
            height: 16,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 16),
            entries,
            directionalLightIds: [BASE_ID],
            numFullShadowMaps: 4,
            depth: new Float32Array(16 * 16).fill(0.75)
        });
    }

    /** Out-of-clip UV: bInClip rejects every pixel. */
    function makeOutOfClipScenario(): IMarkingGpuScenario {
        const entries = makeClipmapEntries(
            BASE_ID,
            6,
            4,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, 2, 0.5)
        );
        return buildScenario({
            name: "shadow UV outside the clip volume",
            width: 16,
            height: 16,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 16),
            entries,
            directionalLightIds: [BASE_ID],
            numFullShadowMaps: 4,
            depth: new Float32Array(16 * 16).fill(0.75),
            expectsNoMarkings: true
        });
    }

    /**
     * Backface threshold `max(abs(LightSourceRadius), 0.1)`: light A radius 0.5 marks (dot
     * -0.3 > -0.5), light B radius 0 does not (-0.3 < -0.1).
     */
    function makeRadiusThresholdScenario(): IMarkingGpuScenario {
        const entries = new Map<number, VirtualShadowMapProjectionShaderData>();
        const lightA = makeClipmapEntries(
            BASE_ID,
            6,
            4,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5)
        );
        const lightB = makeClipmapEntries(
            BASE_ID + 4,
            6,
            4,
            makeShadowUVMatrix(1 / 8192, -1 / 8192, 0.25, 0.75)
        );
        for (const data of lightA.values()) {
            data.LightDirection = { X: 0, Y: 0, Z: -0.3 };
            data.LightSourceRadius = 0.5;
        }
        for (const data of lightB.values()) {
            data.LightDirection = { X: 0, Y: 0, Z: -0.3 };
            data.LightSourceRadius = 0;
        }
        for (const [id, data] of lightA) entries.set(id, data);
        for (const [id, data] of lightB) entries.set(id, data);
        const width = 16;
        const height = 16;
        const normals = new Float32Array(width * height * 3);
        for (let i = 0; i < width * height; ++i) normals[i * 3 + 2] = 1;
        return buildScenario({
            name: "backface radius threshold (0.5 marks, 0 does not)",
            width,
            height,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 16),
            entries,
            directionalLightIds: [BASE_ID, BASE_ID + 4],
            numFullShadowMaps: 8,
            depth: new Float32Array(width * height).fill(0.75),
            normals,
            view: { bCullBackfacingPixels: true }
        });
    }

    /**
     * First-person pixels: suppressed for a first-person shadow map, marked otherwise
     * (`FirstPersonPixelRequestBias = 0` keeps the level in range).
     */
    function makeFirstPersonScenario(): IMarkingGpuScenario {
        const entries = new Map<number, VirtualShadowMapProjectionShaderData>();
        const firstPersonMap = makeClipmapEntries(
            BASE_ID,
            6,
            4,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5),
            () => VSM_PROJ_FLAG_IS_FIRST_PERSON_SHADOW
        );
        const normalMap = makeClipmapEntries(
            BASE_ID + 4,
            6,
            4,
            makeShadowUVMatrix(1 / 8192, -1 / 8192, 0.25, 0.75)
        );
        for (const [id, data] of firstPersonMap) entries.set(id, data);
        for (const [id, data] of normalMap) entries.set(id, data);
        return buildScenario({
            name: "first-person pixels (first-person shadow suppressed)",
            width: 16,
            height: 16,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 16),
            entries,
            directionalLightIds: [BASE_ID, BASE_ID + 4],
            numFullShadowMaps: 8,
            depth: new Float32Array(16 * 16).fill(0.75),
            firstPerson: true,
            view: { firstPersonPixelRequestBias: 0 }
        });
    }

    /** Unreferenced coarse light: no page requests. */
    function makeUnreferencedCoarseScenario(): IMarkingGpuScenario {
        const entries = makeClipmapEntries(
            BASE_ID,
            6,
            1,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5),
            () => VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL | VSM_PROJ_FLAG_UNREFERENCED
        );
        return buildScenario({
            name: "unreferenced coarse light",
            width: 16,
            height: 16,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 16),
            entries,
            directionalLightIds: [BASE_ID],
            numFullShadowMaps: 1,
            depth: new Float32Array(16 * 16),
            expectsNoMarkings: true
        });
    }

    /** Same known scene with `NumPageTablesEntriesPerRow = 2` (row mask/shift non-zero). */
    function makeRowsOfTwoScenario(): IMarkingGpuScenario {
        const entries = makeClipmapEntries(
            BASE_ID,
            6,
            4,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5)
        );
        return buildScenario({
            name: "page table rows of 2",
            width: 16,
            height: 16,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 16),
            entries,
            directionalLightIds: [BASE_ID],
            numFullShadowMaps: 4,
            pageTableEntriesPerRow: 2,
            depth: new Float32Array(16 * 16).fill(0.75)
        });
    }

    /** Non-contiguous, out-of-order full-map ids: thread -> id must follow `vsmIds`. */
    function makeNonContiguousIdsScenario(): IMarkingGpuScenario {
        const ids = [BASE_ID + 3, BASE_ID, BASE_ID + 2]; // 8195, 8192, 8194
        const entries = new Map<number, VirtualShadowMapProjectionShaderData>();
        for (const id of ids) {
            entries.set(
                id,
                makeSyntheticProjectionData({
                    clipmapLevel: 6,
                    clipmapIndex: 0,
                    clipmapLevelCountRemaining: 1,
                    uvMatrix: makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5),
                    flags: VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL
                })
            );
        }
        return buildScenario({
            name: "non-contiguous out-of-order ids",
            width: 16,
            height: 16,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 16),
            entries,
            directionalLightIds: [],
            numFullShadowMaps: 3,
            layoutNumFullShadowMaps: 4,
            virtualShadowMapIds: ids,
            depth: new Float32Array(16 * 16)
        });
    }

    /** Projection entry with the packed clipmap level -1 (not a clipmap): mark nothing. */
    function makePackedNotClipmapScenario(): IMarkingGpuScenario {
        const entries = new Map<number, VirtualShadowMapProjectionShaderData>([
            [
                BASE_ID,
                makeSyntheticProjectionData({
                    clipmapLevel: 6,
                    clipmapIndex: 0,
                    clipmapLevelCountRemaining: 1,
                    uvMatrix: makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5),
                    packedClipmapLevel: 0xffffffff
                })
            ]
        ]);
        return buildScenario({
            name: "non-clipmap projection entry (packed -1)",
            width: 16,
            height: 16,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 16),
            entries,
            directionalLightIds: [BASE_ID],
            numFullShadowMaps: 1,
            depth: new Float32Array(16 * 16).fill(0.75),
            expectsNoMarkings: true
        });
    }

    /** One valid pixel for the test-only injected-mip kernel (pixel (8, 8)). */
    function makeMipScenario(): IMarkingGpuScenario {
        const entries = makeClipmapEntries(
            BASE_ID,
            6,
            4,
            makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5)
        );
        const depth = new Float32Array(16 * 16);
        depth[8 * 16 + 8] = 0.75;
        return buildScenario({
            name: "markPage injected mip",
            width: 16,
            height: 16,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 16),
            entries,
            directionalLightIds: [BASE_ID],
            numFullShadowMaps: 4,
            depth
        });
    }

    /** Coarse + pixel collision, in both pass orders (UE requires coarse first). */
    function makeCoarseOrderScenario(coarseFirst: boolean): IMarkingGpuScenario {
        const uvMatrix = makeShadowUVMatrix(1 / 16384, -1 / 16384, 0.5, 0.5);
        const entries = makeClipmapEntries(BASE_ID, 6, 4, uvMatrix, index =>
            index === 2 ? VSM_PROJ_FLAG_IS_COARSE_CLIP_LEVEL : 0
        );
        const depth = new Float32Array(16 * 16);
        depth[7 * 16 + 8] = 0.75; // pixel (8, 7) -> page (64, 64) of entry 8194
        return buildScenario({
            name: `coarse ${coarseFirst ? "then" : "after"} pixel`,
            width: 16,
            height: 16,
            svPositionToTranslatedWorld: flatViewMatrix(-256, 16),
            entries,
            directionalLightIds: [BASE_ID],
            numFullShadowMaps: 4,
            depth,
            coarseFirst
        });
    }

    // -----------------------------------------------------------------------------------------
    // Differential runs
    // -----------------------------------------------------------------------------------------

    const scenarioBuilders: Array<{
        name: string;
        build: () => IMarkingGpuScenario;
        useTextureDepth?: boolean;
    }> = [
        { name: "two lights / stride 1", build: makeTwoLightScenario },
        { name: "multi-level near/far", build: makeMultiLevelScenario },
        { name: "2K / stride 2", build: make2KScenario },
        { name: "page table rows of 2", build: makeRowsOfTwoScenario },
        { name: "non-contiguous out-of-order ids", build: makeNonContiguousIdsScenario },
        { name: "non-clipmap packed -1", build: makePackedNotClipmapScenario },
        { name: "backface culling", build: makeBackfaceScenario },
        { name: "backface radius threshold", build: makeRadiusThresholdScenario },
        { name: "first-person pixels", build: makeFirstPersonScenario },
        { name: "page dilation corner", build: makeDilationScenario },
        { name: "negative shadow UV", build: makeNegativeUvScenario },
        { name: "outside clip volume", build: makeOutOfClipScenario },
        { name: "unreferenced coarse", build: makeUnreferencedCoarseScenario },
        { name: "empty depth", build: makeEmptyDepthScenario },
        { name: "coarse before pixel", build: () => makeCoarseOrderScenario(true) },
        { name: "pixel before coarse", build: () => makeCoarseOrderScenario(false) },
        { name: "depth texture", build: makeDepthTextureScenario, useTextureDepth: true }
    ];

    for (const builder of scenarioBuilders) {
        const scenario = builder.build();
        const expected = runTwinScenario(scenario).slice();
        if (scenario.expectsNoMarkings) {
            assert.equal(countNonZero(expected), 0, "twin must mark no pages");
        } else {
            assert.isAbove(countNonZero(expected), 0, "twin must mark some pages");
        }
        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: ${builder.name}`, async () => {
                assert.isNotNull(context);
                let renderedDepth: IRenderedDepthTexture | null = null;
                try {
                    if (builder.useTextureDepth === true) {
                        renderedDepth = await renderDepthTextureFromField(
                            context!,
                            scenario.width,
                            scenario.height,
                            scenario.depthField!
                        );
                    }
                    const actual = await runGpuScenario(
                        context!,
                        scenario,
                        mode,
                        builder.useTextureDepth === true,
                        renderedDepth
                    );
                    assertGpuBufferExact(actual, expected, `${mode}: ${builder.name}`);
                    assert.equal(
                        countNonZero(actual),
                        countNonZero(expected),
                        `${mode}: ${builder.name} marked page count`
                    );
                } finally {
                    renderedDepth?.dispose();
                }
            });
        }
    }

    for (const mip of [
        // mip 1: dims 8192, page (32, 31); id 8192, mip 1 level offsets (0, 128)
        { level: 1, texel: 44960 },
        // mip 6: dims 256, page (1, 0); level offsets (124, 128)
        { level: 6, texel: 41085 }
    ]) {
        for (const mode of ["serial", "normal"] as const) {
            it(`${mode}: markPage with injected mip ${mip.level}`, async () => {
                assert.isNotNull(context);
                await runInjectedMipCase(context!, makeMipScenario(), mip.level, mip.texel, mode);
            });
        }
    }

    it("dispatches the UE group counts for the pixel and coarse passes", () => {
        assert.deepEqual(getGeneratePageFlagsFromPixelsDispatch([16, 16], [1, 1]), [2, 2, 1]);
        assert.deepEqual(getGeneratePageFlagsFromPixelsDispatch([16, 16], [2, 2]), [1, 1, 1]);
        assert.deepEqual(
            getGeneratePageFlagsFromPixelsDispatch([2048, 1080], [2, 2]),
            [128, 68, 1]
        );
        const scenario = makeCoarseOrderScenario(true);
        const buffers = new VirtualShadowMapGpuBuffers(scenario.layout);
        const kernels = createMarkCoarsePagesKernels(
            buffers,
            createVirtualShadowMapPageMarkingKernelUniforms(scenario.layout, scenario.view),
            buffers.views("vsmIds").ro,
            300,
            43
        );
        assert.deepEqual(kernels.normal.dispatch, [2, 1, 1]);
        assert.deepEqual(kernels.serial.dispatch, [1, 1, 1]);
        buffers.dispose();
    });

    it("uses the UE page flags for pixel-marked pages", () => {
        assert.equal(VSM_PAGE_FLAGS_PIXEL, 1 | 8 | 16);
    });
});
