/* Copyright (C) 2025 flywave.gl contributors */

/**
 * 阴影光栅 pass（UE RenderShadowDepthAtlasNanite，非 VSM 路径）的页内 GPU 对账用例：
 *
 *   shadowCut    阴影视图割管线：视图标志（正交 + 深度钳制 + 硬件路由阈值不乘）、LOD 目标 =
 *                主视图目标 × 2^r.Shadow.NaniteLODBias（UE FPackedView::UpdateLODScales：k 同式，
 *                MaxPixelsPerEdge × MaxPixelsPerEdgeMultipler）、GPU 画出的每个簇都是 CPU 镜像割在
 *                同一阴影视图实例表下的绘制簇。
 *   shadowDepth  阴影视图的只写深度缓冲（UE EOutputBufferMode::DepthOnly）对不透明三角形的包络：
 *                软件可见簇的每个不透明三角形，按 CPU 孪生（NaniteRasterRules：SetupTriangle +
 *                RasterizeTri，rasterRules 用例已证与 GPU 逐像素一致）判定覆盖的像素上，缓冲里的
 *                深度必须与孪生的深度平面一致或更近（reversed-Z 字序），且不能是空（0）——顶点拉取、
 *                实例矩阵、视/投影任一环节错位都会在这里现形。记录带 ENABLE_WPO 旗标时（?wpo=），
 *                顶点先加页面钩子的位移（CPU 孪生：位移是顶点位移前世界位置的函数）再投影：
 *                clip = ViewProj × (Model × pos + WPO)。
 *   shadowEmit   NaniteEmitShadow：阴影视图深度缓冲里有表面的像素，阴影图里的深度与它一致
 *                （比较采样 d − tol 处必须"更近"、d + tol 处必须"不更近"——阴影图为空 = 0 即
 *                EmitShadowMapPS 的 discard 分支）。
 *
 * 帧内各阴影视图（级联）依次复用同一批阴影视图割管线与同一张深度缓冲，帧末的回读对应最后一个
 * 视图（NaniteRenderer.lastShadowView）；相机静止时它与下一帧同一视图的内容一致。
 *
 * 【快照必须一个批次取】页面在用例运行期间继续出帧，每帧 4 个级联轮流重写这批缓冲：分多次 await
 * 回读会读到"上一帧末的深度 + 下一帧某个级联的记录"（实机：间歇性失配）。three 的
 * getArrayBufferAsync 在调用时同步提交 GPU 拷贝（只 await mapAsync），渲染 pass 也在 render()
 * 内同步提交——同一同步代码段里发出的全部回读 / pass 是同一帧状态的原子快照。各用例因此把
 * CPU 侧输入（cullInputs）与全部 GPU 回读放在同一个同步段里发出、之间不 await。
 */

import {
    FloatType,
    NodeMaterial,
    QuadMesh,
    RGBAFormat,
    RenderTarget,
    type Node,
    type Texture,
    type WebGPURenderer
} from "three/webgpu";
import {
    add,
    bitcast,
    float,
    floor,
    int,
    screenCoordinate,
    sub,
    texture,
    uint,
    uniform,
    vec2,
    vec4
} from "three/tsl";
import {
    NANITE_CULLING_FLAG,
    rasterizeTriAdaptive,
    setupTriangle as setupTriangleCpu,
    subpixelCoordinates,
    unpackVisibleClusterWords,
    type GpuCutPipeline,
    type MirrorView,
    type SubpixelVertex
} from "@flywave/flywave.gl";

/**
 * 页面 WPO 钩子在 CPU 上的孪生（naniteTest.wpo.offsetOf，见 index.ts 的 ?wpo= 段）：记录带
 * ENABLE_WPO 旗标时三角形顶点要先加该实例的位移再投影。页面没有给孪生而旗标出现 = 失败。
 */
function pageWpoOffset(
    instanceId: number,
    world: [number, number, number]
): [number, number, number] | null | "missing" {
    const wpo = (
        window as unknown as {
            naniteTest?: {
                wpo?: {
                    offsetOf: (
                        instanceIndex: number,
                        world: [number, number, number]
                    ) => [number, number, number] | null;
                };
            };
        }
    ).naniteTest?.wpo;
    if (!wpo) return "missing";
    return wpo.offsetOf(instanceId, world);
}
import { SKIPPED, type NaniteTestCase, type NaniteTestContext } from "./unit-test-types";

type ShadowSystem = {
    runMirrorCutForTest: (asset: unknown, views: readonly MirrorView[]) => { decisions: Int8Array };
};

function shadowSystem(): ShadowSystem | null {
    return (
        (window as unknown as { naniteTest?: { mapView?: { m_naniteSystem?: ShadowSystem } } })
            .naniteTest?.mapView?.m_naniteSystem ?? null
    );
}

interface NaniteMeshLike {
    isMesh?: boolean;
    asset?: { resource: unknown };
}

function pageAssets(): Array<{ resource: unknown }> {
    return (
        (
            window as unknown as {
                naniteTest?: { group?: { children: NaniteMeshLike[] } };
            }
        ).naniteTest?.group?.children ?? []
    )
        .filter(candidate => candidate.isMesh && candidate.asset)
        .map(candidate => candidate.asset as { resource: unknown });
}

/** 一条阴影视图割管线的原子快照：CPU 侧输入 + GPU 记录回读（同一批次，见文件头） */
interface ShadowPipelineSnapshot {
    pipeline: GpuCutPipeline;
    inputs: ReturnType<GpuCutPipeline["cullInputs"]>;
    full: ReturnType<GpuCutPipeline["cullInputsForTest"]>;
    readback: Awaited<ReturnType<GpuCutPipeline["readbackForTest"]>>;
}

/**
 * 同步段里先取全部 CPU 侧输入快照、再发出全部 GPU 回读；调用方必须把它与其它回读 / pass 放在
 * 同一个 Promise.all 里（各入参函数在被调用时同步执行到第一个 await）。
 */
async function snapshotShadowPipelines(
    pipelines: readonly GpuCutPipeline[],
    renderer: unknown
): Promise<ShadowPipelineSnapshot[]> {
    const inputs = pipelines.map(pipeline => pipeline.cullInputs());
    const full = pipelines.map(pipeline => pipeline.cullInputsForTest());
    const readbacks = await Promise.all(
        pipelines.map(pipeline => pipeline.readbackForTest(renderer as never))
    );
    return pipelines.map((pipeline, i) => ({
        pipeline,
        inputs: inputs[i],
        full: full[i],
        readback: readbacks[i]
    }));
}

/** 可见簇记录（软件段 + 硬件段）→ 实例号 → 该实例画出的簇集合 */
function drawnClusters(snapshot: ShadowPipelineSnapshot): Map<number, Set<number>> {
    const drawn = new Map<number, Set<number>>();
    const decode = (words: Uint32Array): void => {
        for (let k = 0; k + 1 < words.length; k += 2) {
            const record = unpackVisibleClusterWords(words[k], words[k + 1]);
            let set = drawn.get(record.instanceId);
            if (!set) {
                set = new Set<number>();
                drawn.set(record.instanceId, set);
            }
            set.add(record.clusterIndex);
        }
    };
    decode(snapshot.readback.software);
    decode(snapshot.readback.hardware);
    return drawn;
}

/** UE r.Nanite.MinPixelsPerEdgeHW（默认 32）：阴影视图的倍率只乘 MaxPixelsPerEdge，不乘它 */
const HARDWARE_EDGE_PX = 32;

// ---------------------------------------------------------------------------
// shadowCut
// ---------------------------------------------------------------------------

/**
 * 等 CSM 级联相机的投影进入稳态（连续两帧不变）：级联范围随 closestObjectSize 逐帧重推导
 * （大气系统逐帧测量），相机/场景变动后会收敛几个帧。不稳态时"prepare 时的行表"与"快照
 * 时的相机"错位（实机：表 k=3.44 vs 相机 k=7.46，钳制瞬态）。超时照常返回（用例自己的判定
 * 会说话）。
 */
async function waitForStableShadowCameras(maxFrames = 60): Promise<void> {
    const signature = (): string => {
        const lights = ((
            window as unknown as {
                naniteTest?: {
                    mapView?: { m_naniteSystem?: { m_backend?: { m_mergedLights?: unknown } } };
                };
            }
        ).naniteTest?.mapView?.m_naniteSystem?.m_backend?.m_mergedLights ?? []) as Array<{
            shadow: { camera: { projectionMatrix: { elements: ArrayLike<number> } } };
        }>;
        return lights
            .map(light => light.shadow.camera.projectionMatrix.elements[5].toFixed(9))
            .join(",");
    };
    let last = signature();
    let stable = 0;
    for (let guard = 0; guard < maxFrames && stable < 2; guard++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        const next = signature();
        stable = next === last ? stable + 1 : 0;
        last = next;
    }
}

const shadowCutCase: NaniteTestCase = {
    name: "shadowCut: every cluster a shadow view's GPU cut draws is a drawn cluster of the CPU mirror cut under the same shadow view; view = ortho + depth clamp, LOD target = main target × 2^NaniteLODBias (UE per-shadow-view FPackedView)",
    run: async ctx => {
        const shadow = ctx.shadow;
        if (!shadow) return SKIPPED;
        const view = shadow.lastView;
        if (!view) return "no shadow view was rendered";
        const system = shadowSystem();
        if (!system) return "nanite system not reachable";
        const assets = pageAssets();
        const mainEdgePx =
            ctx.pipelines.find(pipeline => pipeline.cullInputs())?.cullInputs()?.view
                .hardwareEdgePx ?? null;
        // 级联投影稳态：行表的 k 来自 prepare 时的相机，快照时相机还在漂（closestObjectSize
        // 钳制瞬态）会让两者错位——先等稳态再快照
        await waitForStableShadowCameras();
        // FPackedViewParams::MaxPixelsPerEdgeMultipler = 1 / ComputeNaniteShadowsLODScaleFactor()，后者 =
        // 2^(−bias) × 质量系数 → MaxPixelsPerEdge = r.Nanite.MaxPixelsPerEdge × 2^bias
        const expectedTarget = shadow.errorTargetPx * 2 ** shadow.lodBias;
        // 多视图合批（UE FMultiViewDim）：行 = (实例 × 视图)，每行的 ViewToPixels 用【自己级联】的
        // 相机（合并灯表 → shadow 相机）；旧版逐视图路径没有灯表 → 全部行用当前钩子的单相机
        type CascadeCam = { projectionMatrix: { elements: ArrayLike<number> } };
        const mergedLights = ((
            window as unknown as {
                naniteTest?: {
                    mapView?: { m_naniteSystem?: { m_backend?: { m_mergedLights?: unknown } } };
                };
            }
        ).naniteTest?.mapView?.m_naniteSystem?.m_backend?.m_mergedLights ?? null) as Array<{
            shadow: { camera: CascadeCam };
        }> | null;
        const cascadeCameras: CascadeCam[] =
            mergedLights && mergedLights.length > 0
                ? mergedLights.map(light => light.shadow.camera)
                : [view.camera];
        // FPackedView::UpdateLODScales（NaniteShared.cpp:195）：ViewToPixels = 0.5 · ViewToClip[1][1] · ViewSizeY。
        // 期望值取【prepare 时】管线自己记录的逐视图 k（锚点）：CSM 级联范围随 closestObjectSize
        // 逐帧重推导，快照时刻的相机投影可能与 prepare 时不同（瞬态），锚点才是"计算时用的参数"。
        const kExpectedFor = (
            pipeline: GpuCutPipeline,
            rows: { viewId: Uint32Array },
            row: number
        ): number => pipeline.preparedViewKs[rows.viewId[row]] ?? 0;
        // 漂移重试：closestObjectSize 钳制瞬态会让 prepare 时锚点与快照时相机错位——失效重跑
        // prepare（锚点随当前相机更新）后再校验；收敛后仍漂 = 真 bug
        const checkOnce = async (): Promise<string | null> => {
            let snapshots = await snapshotShadowPipelines(shadow.pipelines, ctx.renderer);
            let drifted = false;
            let checked = 0;
            let mismatch = 0;
            let first = "";
            let perPipelineDrift = "";
            for (const { pipeline, inputs, full, readback } of snapshots) {
                if (!inputs || !full || inputs.count === 0) continue;
                // Initializer.Flags = ShouldClampToNearPlane() ? 0 : NANITE_VIEW_FLAG_NEAR_CLIP（级联 = 深度钳制）
                if (inputs.view.ortho !== 1) {
                    return `shadow view is not flagged orthographic (ortho = ${inputs.view.ortho})`;
                }
                if (inputs.view.nearClip !== false) {
                    return "shadow view has near clipping enabled — cascade views must clamp to the near plane (UE ShouldClampToNearPlane)";
                }
                // MinPixelsPerEdgeHW 不乘 MaxPixelsPerEdgeMultipler：与主视图同值（含台架的纯软件档 +∞）
                if (mainEdgePx === null) {
                    return "no main-view pipeline to read the hardware routing threshold from";
                }
                if (inputs.view.hardwareEdgePx !== mainEdgePx) {
                    return `hardware routing threshold in the shadow view is ${inputs.view.hardwareEdgePx}px but the main view's is ${mainEdgePx}px — UE keeps MinPixelsPerEdgeHW (default ${HARDWARE_EDGE_PX}) out of the shadow LOD multiplier`;
                }
                for (let i = 0; i < inputs.count; i++) {
                    const target = full.k[i] / inputs.kOverTarget(i);
                    if (!(Math.abs(target - expectedTarget) <= 1e-6 * expectedTarget)) {
                        return `instance ${i}: shadow LOD target ${target} ≠ main target × 2^bias = ${expectedTarget}`;
                    }
                    const anchorK = kExpectedFor(pipeline, full, i);
                    if (!(Math.abs(full.k[i] - anchorK) <= 1e-6 * Math.max(1e-9, anchorK))) {
                        // 行 k 与锚点不一致 = 行/视图映射错位（真 bug）
                        return `instance ${i} (view ${full.viewId[i]}): ViewToPixels ${full.k[i]} ≠ the prepared anchor ${anchorK} for that view — row/view mapping mismatch`;
                    }
                    const liveK =
                        0.5 *
                        (cascadeCameras[full.viewId[i]] ?? view.camera).projectionMatrix
                            .elements[5] *
                        view.height;
                    if (Math.abs(anchorK - liveK) > 1e-6 * Math.max(1e-9, liveK)) {
                        // 锚点与当前相机不一致 = closestObjectSize 钳制瞬态（级联范围逐帧重推导还没收敛）
                        drifted = true;
                        perPipelineDrift = `anchor ${anchorK.toFixed(2)} vs live ${liveK.toFixed(
                            2
                        )} m·px (view ${full.viewId[i]}, prepare viewSize ${
                            inputs.view.viewSize[0]
                        }x${inputs.view.viewSize[1]}, snapshot ${view.width}x${view.height})`;
                        break;
                    }
                }
                if (drifted) break;
                const resource = pipeline.resource;
                const asset = assets.find(candidate => candidate.resource === resource);
                if (!asset) return "shadow pipeline resource not found among the page's meshes";
                for (const [instanceId, clusters] of drawnClusters({
                    pipeline,
                    inputs,
                    full,
                    readback
                })) {
                    const instanceView: MirrorView = {
                        viewForward: inputs.view.viewForward,
                        nearPlane: inputs.view.near,
                        minScale: inputs.minScale(instanceId),
                        maxScale: inputs.maxScale(instanceId),
                        model: inputs.model(instanceId),
                        kOverTarget: inputs.kOverTarget(instanceId),
                        ortho: inputs.view.ortho > 0.5
                    };
                    const result = system.runMirrorCutForTest(asset, [instanceView]);
                    for (const c of clusters) {
                        checked++;
                        if (result.decisions[c] !== 1) {
                            mismatch++;
                            if (!first) {
                                const verdict = ["pruned", "drawn", "descend", "unreached"][
                                    result.decisions[c] === -1 ? 3 : result.decisions[c]
                                ];
                                first = `instance ${instanceId} cluster ${c} (page ${resource.clusterPageOf(
                                    c
                                )}, level ${
                                    resource.clusterMisc(c)[0]
                                }): the shadow cut drew it but the mirror cut says ${verdict}`;
                            }
                        }
                    }
                }
            }
            if (drifted) {
                return `DRIFT: cascade extents transient not converged (${perPipelineDrift})`;
            }
            if (checked === 0) return "the shadow view drew no cluster";
            if (mismatch > 0) {
                return `${mismatch} of ${checked} shadow-drawn clusters are not drawn clusters of the mirror cut — first: ${first}`;
            }
            return null;
        };
        // 钳制瞬态（closestObjectSize 逐帧重推导）会让锚点与快照时相机错位：失效重跑 prepare
        // （锚点随当前相机更新）后重试；收敛后仍漂 = 真 bug
        let outcome = await checkOnce();
        for (
            let attempt = 0;
            outcome !== null && outcome.startsWith("DRIFT") && attempt < 4;
            attempt++
        ) {
            for (const pipeline of shadow.pipelines) pipeline.invalidateCut();
            await waitForStableShadowCameras();
            await new Promise(resolve => requestAnimationFrame(resolve));
            outcome = await checkOnce();
        }
        return outcome !== null && outcome.startsWith("DRIFT")
            ? `${outcome} — closestObjectSize clamp transient did not converge after retries`
            : outcome;
    }
};

// ---------------------------------------------------------------------------
// shadowDepth
// ---------------------------------------------------------------------------

/** 列主序 4×4 矩阵乘：out = a × b */
function multiply(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
    const out = new Array<number>(16).fill(0);
    for (let col = 0; col < 4; col++) {
        for (let row = 0; row < 4; row++) {
            out[col * 4 + row] =
                a[row] * b[col * 4] +
                a[4 + row] * b[col * 4 + 1] +
                a[8 + row] * b[col * 4 + 2] +
                a[12 + row] * b[col * 4 + 3];
        }
    }
    return out;
}

/** 列主序 4×4 矩阵 × 列向量 (x, y, z, 1) → 裁剪位置 */
function project(
    m: ArrayLike<number>,
    x: number,
    y: number,
    z: number
): [number, number, number, number] {
    return [
        m[0] * x + m[4] * y + m[8] * z + m[12],
        m[1] * x + m[5] * y + m[9] * z + m[13],
        m[2] * x + m[6] * y + m[10] * z + m[14],
        m[3] * x + m[7] * y + m[11] * z + m[15]
    ];
}

/** 确定性伪随机（种子固定：同一资产同一视图的采样可复现） */
function makeRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

/** 最多检查的三角形数 */
const MAX_TRIANGLES = 600;
/** 每个三角形最多检查的覆盖像素数 */
const SAMPLES_PER_TRIANGLE = 4;
/** 深度容差（reversed-Z 设备深度；级联远面 9km 下 2e-5 ≈ 0.18m） */
const DEPTH_TOL = 2e-5;

const shadowDepthCase: NaniteTestCase = {
    name: "shadowDepth: the shadow view's depth-only raster buffer (UE EOutputBufferMode::DepthOnly) holds, at pixel centres covered by opaque software-visible triangles, a surface at least as near as that triangle — never empty, never farther (reversed-Z)",
    run: async ctx => {
        const shadow = ctx.shadow;
        if (!shadow || !shadow.lastView || !shadow.depth) return SKIPPED;
        const rasters = shadow.rasters.filter(candidate => candidate.hasDispatched);
        if (rasters.length === 0) return SKIPPED;
        const renderer = ctx.renderer as unknown as WebGPURenderer;
        const { camera, width, height } = shadow.lastView;
        if ((camera as { isOrthographicCamera?: boolean }).isOrthographicCamera !== true) {
            return "depth envelope check is written for orthographic (cascade) shadow views only";
        }
        const depth = shadow.depth;
        if (depth.width !== width || depth.height !== height) {
            return `depth buffer is ${depth.width}×${depth.height} but the shadow map is ${width}×${height}`;
        }
        // 一个批次：深度缓冲 + 全部阴影视图割管线的记录回读（CPU 侧实例表快照一并取）
        const [snapshots, words] = await Promise.all([
            snapshotShadowPipelines(
                rasters.map(raster => raster.pipeline),
                renderer
            ),
            depth.readbackForTest(renderer, 0, depth.pixelCount)
        ]);
        const storedDepth = new Float32Array(words.length);
        new Uint32Array(storedDepth.buffer).set(words);

        // 与 NaniteSoftwareRaster.onScenePass 同一份视/投影：投影 = 阴影相机当帧 projectionMatrix，
        // 视 = matrixWorldInverse
        const viewProjection = multiply(
            camera.projectionMatrix.elements,
            camera.matrixWorldInverse.elements
        );
        const viewport: [number, number] = [width, height];
        const random = makeRandom(20261205);
        let sampled = 0;
        let violations = 0;
        let triangles = 0;
        let first = "";
        for (const { pipeline, full, readback } of snapshots) {
            if (!full) continue;
            const resource = pipeline.resource;
            const materials = resource.meta.materials as Array<{
                alphaMode?: string;
                doubleSided?: boolean;
            }>;
            const positions = resource.positions();
            const records: Array<ReturnType<typeof unpackVisibleClusterWords>> = [];
            for (let k = 0; k + 1 < readback.software.length; k += 2) {
                records.push(
                    unpackVisibleClusterWords(readback.software[k], readback.software[k + 1])
                );
            }
            // 随机打乱后顺序取用，直到三角形预算用完
            for (let i = records.length - 1; i > 0; i--) {
                const j = Math.floor(random() * (i + 1));
                [records[i], records[j]] = [records[j], records[i]];
            }
            for (const record of records) {
                if (triangles >= MAX_TRIANGLES) break;
                // UE bEvaluateWPO = (VisibleCluster.Flags & NANITE_CULLING_FLAG_ENABLE_WPO) != 0
                const wpoOn = (record.flags & NANITE_CULLING_FLAG.ENABLE_WPO) !== 0;
                const c = record.clusterIndex;
                const range = resource.clusterRange(c);
                const indexCount = range[3];
                if (indexCount === 0) continue;
                const indices = resource.clusterIndices(c);
                const triMaterials = resource.clusterTriMaterials(c);
                const arenaBase = resource.clusterArenaBase(c);
                const model = full.model.subarray(
                    record.instanceId * 16,
                    record.instanceId * 16 + 16
                );
                for (let t = 0; t < indexCount / 3 && triangles < MAX_TRIANGLES; t++) {
                    const material = materials[triMaterials[t]];
                    // 只用不透明材质（alphaMode 缺省 = OPAQUE，同 NaniteResolveMaterial 的口径）：
                    // MASK 材质的片元可能被材质遮罩丢弃（UE EvaluatePixel），丢弃处的像素可以是更远的表面
                    if ((material?.alphaMode ?? "OPAQUE") !== "OPAQUE") continue;
                    const verts: SubpixelVertex[] = [];
                    for (let k = 0; k < 3; k++) {
                        const v = arenaBase + indices[t * 3 + k];
                        // TranslatedWorld = LocalToTranslatedWorld × pos（+ WPO）；clip = TranslatedWorldToClip × TranslatedWorld
                        const world = project(
                            model,
                            positions[v * 3],
                            positions[v * 3 + 1],
                            positions[v * 3 + 2]
                        );
                        const wpoOffset = wpoOn
                            ? pageWpoOffset(record.instanceId, [world[0], world[1], world[2]])
                            : null;
                        if (wpoOffset === "missing") {
                            return `instance ${record.instanceId} cluster ${c} carries NANITE_CULLING_FLAG_ENABLE_WPO but the page exposes no CPU twin of its WPO hook (naniteTest.wpo.offsetOf)`;
                        }
                        const wx = world[0] + (wpoOffset ? wpoOffset[0] : 0);
                        const wy = world[1] + (wpoOffset ? wpoOffset[1] : 0);
                        const wz = world[2] + (wpoOffset ? wpoOffset[2] : 0);
                        verts.push(
                            subpixelCoordinates(project(viewProjection, wx, wy, wz), viewport)
                        );
                    }
                    // 与光栅内核同一套纯函数（NaniteRasterizerTriangle.ts 的 CPU 孪生）：顶点变换 →
                    // CalculateSubpixelCoordinates → SetupTriangle → RasterizeTri_Adaptive
                    // （UE SetupTriangle<!NANITE_TWO_SIDED>：单面材质剔除背面）
                    const tri = setupTriangleCpu(
                        verts[0],
                        verts[1],
                        verts[2],
                        material.doubleSided !== true,
                        viewport
                    );
                    if (!tri.valid) continue;
                    const covered: Array<[number, number, number]> = [];
                    rasterizeTriAdaptive(
                        tri,
                        (x, y, cBary) => {
                            // float DeviceZ = Tri.DepthPlane.x + Tri.DepthPlane.y * C.y + Tri.DepthPlane.z * C.z;
                            covered.push([
                                x,
                                y,
                                tri.depthPlane[0] +
                                    tri.depthPlane[1] * cBary[1] +
                                    tri.depthPlane[2] * cBary[2]
                            ]);
                        },
                        false,
                        tri.maxPx[0] - tri.minPx[0] > 4
                    );
                    triangles++;
                    const stride = Math.max(1, Math.floor(covered.length / SAMPLES_PER_TRIANGLE));
                    for (
                        let k = 0;
                        k < covered.length && k / stride < SAMPLES_PER_TRIANGLE;
                        k += stride
                    ) {
                        const [x, y, triangleDepth] = covered[k];
                        if (x < 0 || y < 0 || x >= width || y >= height) continue;
                        const stored = storedDepth[y * width + x];
                        sampled++;
                        if (stored <= 0 || stored < triangleDepth - DEPTH_TOL) {
                            violations++;
                            if (!first) {
                                first = `pixel (${x}, ${y}) of instance ${
                                    record.instanceId
                                } cluster ${c} triangle ${t} (depth ${triangleDepth.toFixed(6)}, ${
                                    covered.length
                                } covered pixels) holds ${
                                    stored <= 0
                                        ? "no surface"
                                        : `a farther surface ${stored.toFixed(6)}`
                                }`;
                            }
                        }
                    }
                }
            }
        }
        // 资产在这个阴影视图里没有足够的软件可见不透明三角形（例如纯叶卡资产：叶卡 = MASK，
        // 树干的大三角形路由到硬件）→ 无可对账内容
        if (sampled < 20) {
            console.info(
                `shadowDepth skipped: ${triangles} software-visible opaque triangles considered, ${sampled} covered-pixel samples in the last shadow view`
            );
            return SKIPPED;
        }
        if (violations > 0) {
            return `${violations} of ${sampled} opaque-triangle samples contradict the shadow depth buffer — first: ${first}`;
        }
        return null;
    }
};

// ---------------------------------------------------------------------------
// shadowEmit
// ---------------------------------------------------------------------------

/** 阴影图深度量化 + 比较采样的容差（reversed-Z 设备深度） */
const EMIT_TOL = 4e-6;

const shadowEmitCase: NaniteTestCase = {
    name: "shadowEmit: every pixel the shadow view's depth-only raster covers is emitted into the shadow map with the same depth (UE NaniteEmitShadow.usf: DepthInt != 0 → OutDepth = DeviceZ, else discard)",
    run: async ctx => {
        const shadow = ctx.shadow;
        if (!shadow || !shadow.lastView || !shadow.depth) return SKIPPED;
        const renderer = ctx.renderer as unknown as WebGPURenderer;
        const { width, height, renderTarget } = shadow.lastView;
        const depthTexture = renderTarget.depthTexture as Texture | null | undefined;
        if (!depthTexture) return "the shadow map has no depth texture";
        const depth = shadow.depth;
        if (depth.width !== width || depth.height !== height) {
            return `depth buffer is ${depth.width}×${depth.height} but the shadow map is ${width}×${height}`;
        }

        // 比较采样 pass：逐像素对阴影图做比较采样。阴影图是 reversed-Z（阴影相机继承
        // renderer.reversedDepthBuffer），比较函数 GreaterEqual：compare(ref) = [ref ≥ 阴影图深度]。
        // 调用时同步提交渲染与回读（见文件头的快照说明）。
        const sampleShadowMap = async (
            references: readonly [Node<"float">, Node<"float">, Node<"float">, Node<"float">]
        ): Promise<Float32Array> => {
            const target = new RenderTarget(width, height, {
                format: RGBAFormat,
                type: FloatType,
                depthBuffer: false
            });
            const material = new NodeMaterial();
            const shadowMap = texture(depthTexture, screenCoordinate.xy.div(vec2(width, height)));
            // @types/three 把 compare 的返回类型标成 this（TextureNode<"vec4">），
            // 运行时是 float 标量节点；vec4(Scalar…) 需要按语义收窄
            const compare = (ref: Node<"float"> | number): Node<"float"> =>
                shadowMap.compare(ref) as unknown as Node<"float">;
            material.fragmentNode = vec4(
                compare(references[0]),
                compare(references[1]),
                compare(references[2]),
                compare(references[3])
            );
            const quad = new QuadMesh(material);
            const previous = renderer.getRenderTarget();
            try {
                renderer.setRenderTarget(target);
                quad.render(renderer);
                return (await renderer.readRenderTargetPixelsAsync(
                    target,
                    0,
                    0,
                    width,
                    height
                )) as unknown as Float32Array;
            } finally {
                renderer.setRenderTarget(previous);
                quad.geometry.dispose();
                material.dispose();
                target.dispose();
            }
        };

        // ---- 比较采样的语义自检：compare(ref) = [ref ≥ 阴影图深度] ----
        // 任何纹素的深度都在 [0, 1]：compare(−1) 必须处处为 0、compare(1) 必须处处为 1；
        // compare(0) = 1 ⇔ 空纹素（reversed-Z 清屏值 0）。
        const semantic = await sampleShadowMap([float(-1.0), float(1.0), float(0.0), float(0.5)]);
        const texels = width * height;
        if (semantic.length < texels * 4) {
            return `compare pass returned ${semantic.length} floats for ${texels} pixels × 4`;
        }
        let wrongLow = 0;
        let wrongHigh = 0;
        let mapEmpty = 0;
        let mapDeep = 0;
        for (let i = 0; i < texels; i++) {
            if (semantic[i * 4] > 0.5) wrongLow++;
            if (semantic[i * 4 + 1] < 0.5) wrongHigh++;
            if (semantic[i * 4 + 2] > 0.5) mapEmpty++;
            if (semantic[i * 4 + 3] < 0.5) mapDeep++;
        }
        if (wrongLow > 0 || wrongHigh > 0) {
            return `shadow map compare sampling is not [reference ≥ depth]: compare(-1) is 1 at ${wrongLow} texels, compare(1) is 0 at ${wrongHigh} texels`;
        }
        if (mapDeep === 0 && mapEmpty === texels) {
            return `the shadow map of the last shadow view is entirely empty (0 of ${texels} texels hold a depth) — nothing is emitted into it`;
        }

        // ---- 发射对账（一个批次：比较采样 pass + 阴影视图深度缓冲回读）----
        // 缓冲深度 d 处 compare(d − tol) 必须为 0（阴影图不更远）、compare(d + tol) 为 1（阴影图不更近）。
        // 第三路 compare(0) 给出阴影图的非空范围（失败详情用）。
        const uTolerance = uniform(EMIT_TOL, "float");
        const pixel = uint(int(floor(screenCoordinate.y)))
            .mul(uint(height))
            .add(uint(int(floor(screenCoordinate.x))));
        // bitcast 的返回类型在 @types/three 里是 BitcastNode（无标量类型参数），按语义收窄成 float
        const deviceZ = bitcast(
            depth.depthRead.element(pixel),
            "float"
        ) as unknown as Node<"float">;
        const compareRun = sampleShadowMap([
            sub(deviceZ, uTolerance),
            add(deviceZ, uTolerance),
            float(0.0),
            float(1.0)
        ]);
        const depthRun = depth.readbackForTest(renderer, 0, depth.pixelCount);
        const [compare, words] = await Promise.all([compareRun, depthRun]);

        let covered = 0;
        for (let i = 0; i < words.length; i++) {
            if (words[i] !== 0) covered++;
        }
        if (covered < 50) return SKIPPED; // 这个阴影视图里软件光栅几乎没有覆盖（无可对账内容）
        if (compare.length < words.length * 4) {
            return `compare pass returned ${compare.length} floats for ${words.length} pixels × 4`;
        }
        let mapNonEmpty = 0;
        let mapMinX = width;
        let mapMinY = height;
        let mapMaxX = -1;
        let mapMaxY = -1;
        let coveredMinX = width;
        let coveredMinY = height;
        let coveredMaxX = -1;
        let coveredMaxY = -1;
        let checked = 0;
        let missing = 0;
        let nearer = 0;
        let equal = 0;
        let first = "";
        for (let i = 0; i < words.length; i++) {
            const x = i % width;
            const y = Math.floor(i / width);
            if (compare[i * 4 + 2] < 0.5) {
                mapNonEmpty++;
                if (x < mapMinX) mapMinX = x;
                if (y < mapMinY) mapMinY = y;
                if (x > mapMaxX) mapMaxX = x;
                if (y > mapMaxY) mapMaxY = y;
            }
            if (words[i] === 0) continue;
            if (x < coveredMinX) coveredMinX = x;
            if (y < coveredMinY) coveredMinY = y;
            if (x > coveredMaxX) coveredMaxX = x;
            if (y > coveredMaxY) coveredMaxY = y;
            checked++;
            const below = compare[i * 4];
            const above = compare[i * 4 + 1];
            if (below > 0.5) {
                // 阴影图深度 ≤ d − tol：空（= 0，未发射）或更远
                missing++;
                if (!first) {
                    first = `pixel ${i} (x ${x}, y ${y}): shadow map depth is ≤ buffer depth − tol (compare(d − tol) = ${below})`;
                }
            } else if (above < 0.5) {
                nearer++; // 阴影图里是更近的表面：路由到硬件的簇直画阴影图，可以比软件缓冲更近
            } else {
                equal++;
            }
        }
        const mapSummary = `shadow map holds ${mapNonEmpty} non-empty texels in x [${mapMinX}, ${mapMaxX}] y [${mapMinY}, ${mapMaxY}]; the software raster covered ${checked} pixels in x [${coveredMinX}, ${coveredMaxX}] y [${coveredMinY}, ${coveredMaxY}]`;
        if (missing > 0) {
            return `${missing} of ${checked} software-rasterized pixels are not emitted into the shadow map with their depth — first: ${first}; ${mapSummary}`;
        }
        if (equal === 0) {
            return `none of ${checked} software-rasterized pixels matches the shadow map depth (all nearer) — the emit path is not writing the rasterized depth; ${mapSummary}`;
        }
        return null;
    }
};

export const shadowKernelCases: readonly NaniteTestCase[] = [
    shadowCutCase,
    shadowDepthCase,
    shadowEmitCase
];
