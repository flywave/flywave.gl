/* Copyright (C) 2025 flywave.gl contributors */

/**
 * UE 光栅器移植的页内 GPU 对账用例（测试内核在 raster-gpu-kernels.ts，与光栅内核共用同一份
 * TSL 函数 NaniteRasterizerTriangle.ts）：
 *
 *   rasterRules    合成三角形 → GPU SetupTriangle / RasterizeTri_Rect / RasterizeTri_Scanline 的
 *                  覆盖位图 == CPU 孪生（NaniteRasterRules.ts；karma 单测已把孪生钉到手算值和
 *                  参考判定）。
 *   rollingCache   已加载资产的全部材质区间 → GPU 滚动顶点缓存（真 subgroupShuffle / subgroupAny，
 *                  与光栅内核同一套循环）的读数 == CPU 复现 simulateRollingCache；并核对资产满足
 *                  UE ConstrainClusterFIFO 的 32 尾随窗口约束——光栅器像素可编程路径的数据前提。
 */

import { StorageBufferAttribute, type WebGPURenderer } from "three/webgpu";
import {
    NaniteRasterizerTriangle,
    unpackVisibleClusterWords,
    findConstraintViolation,
    type MirrorView,
    rasterizeTriRect as rasterizeTriRectCpu,
    rasterizeTriScanline as rasterizeTriScanlineCpu,
    setupTriangle as setupTriangleCpu,
    simulateRollingCache,
    type RasterTriRules,
    type SubpixelVertex
} from "@flywave/flywave.gl";

/** UE NaniteRasterizer.usf:301-305 VERTEX_CACHE_SIZE（= NANITE_MAX_CLUSTER_VERTICES） */
const { VERTEX_CACHE_SIZE } = NaniteRasterizerTriangle;
import {
    VIS_SENTINEL,
    RASTER_RULES_TRIANGLE_COUNT,
    RASTER_RULES_VIEWPORT,
    RASTER_RULES_WORDS_PER_TRIANGLE,
    buildRasterRulesKernel,
    buildRollingCacheKernel,
    buildVisSentinelKernel
} from "./raster-gpu-kernels";
import { SKIPPED, type NaniteTestCase, type NaniteTestContext } from "./unit-test-types";

const SUBPIXEL = 256;
/** UE NANITE_MAX_CLUSTER_TRIANGLES：一个材质区间的三角形数上限 */
const MAX_CLUSTER_TRIANGLES = 128;
const VIEWPORT: [number, number] = [RASTER_RULES_VIEWPORT, RASTER_RULES_VIEWPORT];

type Triangle = [SubpixelVertex, SubpixelVertex, SubpixelVertex];

/** 确定性伪随机（LCG），保证每次运行同一批三角形 */
function makeRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

/**
 * 合成三角形：中心散在 [−3, 67] px，半径 0.2 ~ 5.5 px（亚像素到十来个像素，含跨出视口的）。
 * GPU 是 f32：重基后的顶点坐标与边向量都 ≤ 11 px = 2816 子像素，边函数 C 的乘积 < 2^24，
 * C/256 的步进全程精确——这是与 CPU（double）逐位一致的前提。
 */
function makeTriangles(): Triangle[] {
    const random = makeRandom(20261205);
    const out: Triangle[] = [];
    for (let i = 0; i < RASTER_RULES_TRIANGLE_COUNT; i++) {
        const cx = (random() * 70 - 3) * SUBPIXEL;
        const cy = (random() * 70 - 3) * SUBPIXEL;
        const r = (0.2 + random() * 5.3) * SUBPIXEL;
        const pick = (): SubpixelVertex => ({
            x: Math.floor(cx + (random() - 0.5) * 2 * r),
            y: Math.floor(cy + (random() - 0.5) * 2 * r),
            z: 0.5,
            w: 4
        });
        out.push([pick(), pick(), pick()]);
    }
    return out;
}

/** CPU 孪生的覆盖（"x,y"）；无效三角形不调光栅循环（UE 只在 Tri.bIsValid 时调） */
function coverageCpu(tri: RasterTriRules, scanline: boolean): string[] {
    if (!tri.valid) return [];
    const out: string[] = [];
    const write = (x: number, y: number): void => {
        out.push(`${x},${y}`);
    };
    if (scanline) rasterizeTriScanlineCpu(tri, write);
    else rasterizeTriRectCpu(tri, write);
    return out;
}

/**
 * 扫描线循环里 f32 舍入可能翻转取整的三角形：某行某条边的 CrossX（= CY / Edge.y，同时是
 * MinX 或 MaxX）落在整数 1e-3 之内——像素中心到这条边不到 1e-3 像素。这类三角形不进 GPU 对账
 * （两边精度不同，取整方向不受控），其余必须逐像素一致。
 */
function nearEdgeRoundingHazard(tri: RasterTriRules): boolean {
    if (!tri.valid) return false;
    let cy0 = tri.c0;
    let cy1 = tri.c1;
    let cy2 = tri.c2;
    const edgeY = [tri.edge12[1], tri.edge20[1], tri.edge01[1]];
    const invEdge = edgeY.map(e => (e === 0 ? 1e8 : 1 / e));
    const near = (v: number): boolean => Math.abs(v - Math.round(v)) < 1e-3;
    for (let y = tri.minPx[1]; y <= tri.maxPx[1]; y++) {
        for (let k = 0; k < 3; k++) {
            if (edgeY[k] !== 0 && near([cy0, cy1, cy2][k] * invEdge[k])) return true;
        }
        cy0 += tri.edge12[0];
        cy1 += tri.edge20[0];
        cy2 += tri.edge01[0];
    }
    return false;
}

/** 位图 → "x,y"（bit = y·64 + x） */
function decodeBits(words: Uint32Array, triangle: number): string[] {
    const out: string[] = [];
    const base = triangle * RASTER_RULES_WORDS_PER_TRIANGLE;
    for (let i = 0; i < RASTER_RULES_WORDS_PER_TRIANGLE; i++) {
        const w = words[base + i];
        if (w === 0) continue;
        const y = Math.floor(i / 2);
        const x0 = (i % 2) * 32;
        for (let b = 0; b < 32; b++) {
            if (((w >>> b) & 1) !== 0) out.push(`${x0 + b},${y}`);
        }
    }
    return out;
}

function samePixels(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false;
    const set = new Set(a);
    if (set.size !== a.length) return false;
    for (const k of b) if (!set.has(k)) return false;
    return true;
}

async function readUint32(
    renderer: WebGPURenderer,
    attr: StorageBufferAttribute
): Promise<Uint32Array> {
    const array = attr.array as Uint32Array;
    const buffer = await renderer.getArrayBufferAsync(attr, null, 0, array.byteLength);
    return new Uint32Array(buffer, 0, array.length);
}

const rasterRulesCase: NaniteTestCase = {
    name: "rasterRules: GPU SetupTriangle / RasterizeTri_Rect / RasterizeTri_Scanline cover pixel-for-pixel the same set as the CPU transcription (UE NaniteRasterizer.ush)",
    run: async (ctx: NaniteTestContext) => {
        const renderer = ctx.renderer as unknown as WebGPURenderer;
        const triangles = makeTriangles();
        const vertices = new Float32Array(RASTER_RULES_TRIANGLE_COUNT * 3 * 4);
        triangles.forEach((t, i) => {
            t.forEach((v, k) => vertices.set([v.x, v.y, v.z, v.w], (i * 3 + k) * 4));
        });
        let compared = 0;
        let covered = 0;
        let invalid = 0;
        for (const cull of [false, true]) {
            // @types/three 的 StorageBufferAttribute 只声明 2 参（typed array | count, itemSize）；
            // three r187 运行时的第三参 typeClass 不进类型，这里显式建 Uint32Array（运行时等价）
            const vertsAttr = new StorageBufferAttribute(Float32Array.from(vertices), 1);
            const rectAttr = new StorageBufferAttribute(
                new Uint32Array(RASTER_RULES_TRIANGLE_COUNT * RASTER_RULES_WORDS_PER_TRIANGLE),
                1
            );
            const scanAttr = new StorageBufferAttribute(
                new Uint32Array(RASTER_RULES_TRIANGLE_COUNT * RASTER_RULES_WORDS_PER_TRIANGLE),
                1
            );
            const validAttr = new StorageBufferAttribute(
                new Uint32Array(RASTER_RULES_TRIANGLE_COUNT),
                1
            );
            renderer.compute(
                buildRasterRulesKernel(vertsAttr, rectAttr, scanAttr, validAttr, cull)
            );
            const [rect, scan, valid] = await Promise.all([
                readUint32(renderer, rectAttr),
                readUint32(renderer, scanAttr),
                readUint32(renderer, validAttr)
            ]);
            for (let t = 0; t < RASTER_RULES_TRIANGLE_COUNT; t++) {
                const tri = setupTriangleCpu(
                    triangles[t][0],
                    triangles[t][1],
                    triangles[t][2],
                    cull,
                    VIEWPORT
                );
                if (nearEdgeRoundingHazard(tri)) continue;
                const label = `triangle ${t} ${JSON.stringify(triangles[t])} cull=${cull}`;
                if (valid[t] !== (tri.valid ? 1 : 0)) {
                    return `${label}: GPU bIsValid=${valid[t]}, CPU ${tri.valid}`;
                }
                const gpuRect = decodeBits(rect, t);
                const gpuScan = decodeBits(scan, t);
                if (!tri.valid) {
                    if (gpuRect.length > 0 || gpuScan.length > 0) {
                        return `${label}: invalid triangle wrote ${gpuRect.length} rect / ${gpuScan.length} scanline pixels`;
                    }
                    invalid++;
                    continue;
                }
                const cpuRect = coverageCpu(tri, false);
                const cpuScan = coverageCpu(tri, true);
                if (!samePixels(gpuRect, cpuRect)) {
                    return `${label}: GPU RasterizeTri_Rect covers ${
                        gpuRect.length
                    } px [${gpuRect.slice(0, 6)}], CPU ${cpuRect.length} px [${cpuRect.slice(
                        0,
                        6
                    )}]`;
                }
                if (!samePixels(gpuScan, cpuScan)) {
                    return `${label}: GPU RasterizeTri_Scanline covers ${
                        gpuScan.length
                    } px [${gpuScan.slice(0, 6)}], CPU ${cpuScan.length} px [${cpuScan.slice(
                        0,
                        6
                    )}]`;
                }
                compared++;
                covered += gpuRect.length;
            }
        }
        if (compared < RASTER_RULES_TRIANGLE_COUNT) {
            return `only ${compared} triangles were compared (${invalid} invalid)`;
        }
        if (covered < compared * 2) {
            return `coverage suspiciously sparse: ${covered} pixels over ${compared} triangles`;
        }
        return null;
    }
};

interface MaterialRange {
    cluster: number;
    /** 簇内三角形区间 */
    start: number;
    count: number;
    /** 该区间三角形 × 3 个簇内顶点槽位 */
    slots: Uint32Array;
}

const rollingCacheCase: NaniteTestCase = {
    name: "rollingCache: GPU wave rolling vertex cache reads == CPU simulation on every material range of the loaded asset (UE NaniteRasterizer.usf:612-749), and the asset satisfies ConstrainClusterFIFO's 32 trailing window",
    run: async (ctx: NaniteTestContext) => {
        const renderer = ctx.renderer as unknown as WebGPURenderer;
        let total = 0;
        for (const pipeline of ctx.pipelines) {
            if (!pipeline.resourceFullyLoaded) {
                return "asset not fully loaded — vertex pages still streaming";
            }
            const resource = pipeline.resource;
            const cut = pipeline.data;
            const entries: number[] = [];
            const ranges: MaterialRange[] = [];
            for (let c = 0; c < resource.clusterCount; c++) {
                const vertexCount = resource.clusterRange(c)[1];
                // UE VerifyClusterConstraints：check( Cluster.Verts.Num() <= NANITE_MAX_CLUSTER_VERTICES || Cluster.NumTris == 0 )
                // （NaniteEncodeConstrain.cpp:307）——光栅器不透明路径的 groupshared 全簇缓存（VERTEX_CACHE_SIZE）
                // 装得下整个簇的前提
                if (resource.clusterTriangles(c) > 0 && vertexCount > VERTEX_CACHE_SIZE) {
                    return `cluster ${c} has ${vertexCount} vertices > NANITE_MAX_CLUSTER_VERTICES (${VERTEX_CACHE_SIZE}) — the asset was not split by ConstrainClusters, the opaque rasterizer path cannot cache the whole cluster`;
                }
                const indices = resource.clusterIndices(c);
                const materials = resource.clusterTriMaterials(c);
                let tri = 0;
                for (let r = 0; r < cut.runCount[c]; r++) {
                    const at = (cut.runOffset[c] + r) * 3;
                    const material = cut.runs[at];
                    const srcStart = cut.runs[at + 1];
                    const count = cut.runs[at + 2] / 3;
                    if (count > MAX_CLUSTER_TRIANGLES) {
                        return `cluster ${c} material ${material}: ${count} triangles exceed NANITE_MAX_CLUSTER_TRIANGLES`;
                    }
                    // UE BuildMaterialRanges（Cluster.cpp:2245-2340）：材质区间在簇的三角形序里连续，
                    // 运行时按资产顺序消费（buildGpuCutData）——run 的三角形 = 资产同位置的三角形
                    for (let t = tri; t < tri + count; t++) {
                        if (materials[t] !== material) {
                            return `cluster ${c} triangle ${t} has material ${materials[t]} but sits in the range of material ${material} — material ranges are not contiguous in the asset (BuildMaterialRanges) or the runtime reordered them`;
                        }
                    }
                    const slots = cut.srcIndex.subarray(srcStart, srcStart + count * 3);
                    const assetSlots = indices.subarray(tri * 3, (tri + count) * 3);
                    for (let i = 0; i < slots.length; i++) {
                        if (slots[i] !== assetSlots[i]) {
                            return `cluster ${c} material ${material}: runtime srcIndex[${i}] = ${
                                slots[i]
                            } but the asset's triangle ${tri + Math.floor(i / 3)} corner ${
                                i % 3
                            } is ${
                                assetSlots[i]
                            } — the runtime must consume triangles in asset order`;
                        }
                    }
                    // UE VerifyClusterConstraints（NaniteEncodeConstrain.cpp:305-345）：运行时的区间顺序就是资产的
                    // 区间顺序，所以逐区间从头检查与 UE 的逐簇累计最大值检查等价（UE 的 MaxVertexIndex 只增）
                    const bad = findConstraintViolation(slots);
                    if (bad >= 0) {
                        return `cluster ${c} material ${material}: triangle ${bad} references a vertex outside the 32 trailing window — the asset was not built with ConstrainClusters, the pixel-programmable rasterizer would read stale vertices`;
                    }
                    ranges.push({ cluster: c, start: tri, count, slots });
                    entries.push(c, tri, count);
                    tri += count;
                }
                if (tri * 3 !== indices.length) {
                    return `cluster ${c}: material ranges cover ${tri} triangles but the cluster has ${
                        indices.length / 3
                    }`;
                }
            }
            const n = ranges.length;
            const entriesAttr = new StorageBufferAttribute(Uint32Array.from(entries), 1);
            const subpixelAttr = new StorageBufferAttribute(
                new Uint32Array(n * MAX_CLUSTER_TRIANGLES * 3),
                1
            );
            const uvAttr = new StorageBufferAttribute(
                new Uint32Array(n * MAX_CLUSTER_TRIANGLES * 3),
                1
            );
            // 派发数必须是数组（工作组数）：three 把单个数字当成【调用数】，按 32 线程的工作组折算
            renderer.compute(
                buildRollingCacheKernel(pipeline, entriesAttr, subpixelAttr, uvAttr, n),
                [n, 1, 1]
            );
            const [subpixel, uv] = await Promise.all([
                readUint32(renderer, subpixelAttr),
                readUint32(renderer, uvAttr)
            ]);
            for (let g = 0; g < n; g++) {
                const { cluster, start, count, slots } = ranges[g];
                const vertexCount = resource.clusterRange(cluster)[1];
                const expected = simulateRollingCache(slots, vertexCount);
                for (let i = 0; i < count; i++) {
                    for (let k = 0; k < 3; k++) {
                        const at = g * MAX_CLUSTER_TRIANGLES * 3 + i * 3 + k;
                        const slot = expected[i * 3 + k];
                        // 两路编码：subpixel.x = 槽位 + 1，uv.y = 3·槽位 + 1；未初始化的读数 = 0
                        const expectSubpixel = slot < 0 ? 0 : slot + 1;
                        const expectUv = slot < 0 ? 0 : slot * 3 + 1;
                        if (subpixel[at] !== expectSubpixel || uv[at] !== expectUv) {
                            return `cluster ${cluster} range [${start}, ${
                                start + count
                            }) triangle ${i} corner ${k}: GPU read slot ${subpixel[at] - 1} / uv ${
                                uv[at]
                            }, CPU simulation ${slot}`;
                        }
                        total++;
                    }
                }
            }
        }
        if (total === 0) return "no material range to check";
        return null;
    }
};

/** 等若干帧（与 settle 同口径） */
function waitFrames(count: number): Promise<void> {
    let remaining = count;
    return new Promise(resolve => {
        const step = (): void => {
            if (--remaining <= 0) resolve();
            else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
    });
}

const rasterClearCase: NaniteTestCase = {
    name: "rasterClear: the per-frame visibility buffer clear (UE NaniteRasterClear.usf) really clears the frame's buffer — direct clear reads back 0 and no sentinel survives the next frame's flip",
    run: async (ctx: NaniteTestContext) => {
        const renderer = ctx.renderer as unknown as WebGPURenderer;
        const raster = ctx.rasters.find(candidate => candidate.hasDispatched);
        if (!raster) return SKIPPED;
        const vis = raster.visibilityBuffer;
        // 主 pass 可见性缓冲才有半区乒乓（阴影 pass 的 DepthOnly 缓冲无 parity / 半区回读）；
        // 用 === 判别（字面量判别式在 truthiness 的 falsy 分支不收窄类联合）
        if (vis.depthOnly === true) return SKIPPED;
        // 取半区开头一段（画面前 78 行：右上角是背景、左侧是树冠，0 与非 0 都会有）
        const offset = 0;
        const count = Math.min(200000, vis.pixelCount);
        type VisWords = { words: Uint32Array; depth: Uint32Array; payload: Uint32Array };
        /** 全部原始槽（融合 = words；两遍回退 = depth + payload），每像素 2 个 */
        const allWords = (read: VisWords): number[] =>
            vis.fused ? Array.from(read.words) : [...read.depth, ...read.payload];
        for (const mode of [1, 2] as const) {
            vis.fastVisBufferClear = mode;
            // ---- (b) 哨兵：写进"下一帧会翻转过去并清屏"的半区，等帧过去后不许残留 ----
            const next = 1 - vis.parity.value;
            const fill = buildVisSentinelKernel(vis, next, offset, count);
            renderer.compute(fill.kernel, [fill.groups, 1, 1]);
            const seeded = allWords(await vis.readbackHalfForTest(renderer, next, offset, count));
            const seededHits = seeded.filter(w => w === VIS_SENTINEL).length;
            if (seededHits !== count * 2) {
                return `mode ${mode}: sentinel fill wrote ${seededHits} of ${
                    count * 2
                } words — the test cannot seed the next half`;
            }
            // 一帧后 parity 翻到 next（清屏 + 光栅），再一帧翻回来：此时 next 半区 = 那一帧清屏后的光栅结果
            await waitFrames(2);
            const after = await vis.readbackHalfForTest(renderer, next, offset, count);
            const hits = allWords(after).filter(w => w === VIS_SENTINEL).length;
            if (hits > 0) {
                return `mode ${mode}: ${hits} sentinel words survived the frame that flipped to this half — the raster clear did not clear it`;
            }
            const background = after.depth.filter(w => w === 0).length;
            const geometry = after.payload.filter(w => w !== 0).length;
            if (background === 0 || geometry === 0) {
                return `mode ${mode}: the slice has ${background} background pixels and ${geometry} geometry pixels — the sentinel check would be vacuous`;
            }
            // ---- (a) 直接清【当前】半区 → 全 0 ----
            vis.clearCurrent(renderer);
            const cleared = allWords(await vis.readbackForTest(renderer, offset, count));
            const nonzero = cleared.filter(w => w !== 0).length;
            if (nonzero > 0) {
                return `mode ${mode}: ${nonzero} of ${cleared.length} words remain non-zero after clearing the current half`;
            }
        }
        vis.fastVisBufferClear = 1;
        return null;
    }
};

/**
 * CPU 镜像割（流式需求的唯一来源）必须与 GPU 割同构：GPU 这一帧实际画出的每个簇，
 * 镜像割在同样的实例 / 相机 / 目标下都得判成"绘制内容"（drawn），否则它所在的页永远不会
 * 被请求，GPU 侧只能停在粗态。实例视图从页面里同一批 mesh 的矩阵和同一个相机构造。
 */
const mirrorCutCase: NaniteTestCase = {
    name: "mirrorCut: every cluster the GPU cut draws this frame is also a drawn cluster of the CPU mirror cut (UE ShouldVisitChildInternal + SmallEnoughToDraw on the same instances)",
    run: async (ctx: NaniteTestContext) => {
        const system = (
            window as unknown as {
                naniteTest?: {
                    mapView?: {
                        m_naniteSystem?: {
                            runMirrorCutForTest: (
                                asset: unknown,
                                views: readonly MirrorView[]
                            ) => { decisions: Int8Array };
                        };
                    };
                };
            }
        ).naniteTest?.mapView?.m_naniteSystem;
        if (!system) return "nanite system not reachable";
        interface NaniteMeshLike {
            isMesh?: boolean;
            asset?: { resource: unknown };
        }
        const assets = (
            (window as unknown as { naniteTest?: { group?: { children: NaniteMeshLike[] } } })
                .naniteTest?.group?.children ?? []
        )
            .filter(candidate => candidate.isMesh && candidate.asset)
            .map(candidate => candidate.asset as { resource: unknown });
        let checked = 0;
        let mismatch = 0;
        let first = "";
        for (const pipeline of ctx.pipelines) {
            // 与镜像割同一份输入：割管线本帧实际消费的实例表（相机在原点、RTE、k / target、UniformScale）
            const inputs = pipeline.cullInputs();
            if (!inputs) continue;
            const resource = pipeline.resource;
            const readback = await pipeline.readbackForTest(ctx.renderer as never);
            const drawn = new Map<number, Set<number>>();
            const decode = (words: Uint32Array): void => {
                for (let k = 0; k + 1 < words.length; k += 2) {
                    const r = unpackVisibleClusterWords(words[k], words[k + 1]);
                    let set = drawn.get(r.instanceId);
                    if (!set) {
                        set = new Set<number>();
                        drawn.set(r.instanceId, set);
                    }
                    set.add(r.clusterIndex);
                }
            };
            decode(readback.software);
            decode(readback.hardware);
            const asset = assets.find(candidate => candidate.resource === resource);
            if (!asset) return "pipeline resource not found among the page's meshes";
            // 镜像割逐实例求值；这里对每个有绘制簇的实例单独跑（视图数组只含该实例）
            for (const [instanceId, clusters] of drawn) {
                const view: MirrorView = {
                    viewForward: inputs.view.viewForward,
                    nearPlane: inputs.view.near,
                    minScale: inputs.minScale(instanceId),
                    maxScale: inputs.maxScale(instanceId),
                    model: inputs.model(instanceId),
                    kOverTarget: inputs.kOverTarget(instanceId),
                    ortho: inputs.view.ortho > 0.5
                };
                const result = system.runMirrorCutForTest(asset, [view]);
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
                            }): GPU drew it but the mirror cut says ${verdict}`;
                        }
                    }
                }
            }
        }
        if (checked === 0) return "no drawn cluster to check";
        if (mismatch > 0)
            return `${mismatch} of ${checked} GPU-drawn clusters are not drawn clusters of the mirror cut — first: ${first}`;
        return null;
    }
};

export const rasterKernelCases: readonly NaniteTestCase[] = [
    rasterRulesCase,
    rollingCacheCase,
    rasterClearCase,
    mirrorCutCase
];
