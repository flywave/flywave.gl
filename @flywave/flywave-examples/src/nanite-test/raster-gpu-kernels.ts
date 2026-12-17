/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck — TSL-typed node graph (same convention as ViewRenderManager)
/**
 * 页内 GPU 对账用的测试内核（见 raster-kernel-tests.ts）：与光栅内核共用同一份 TSL 函数
 * （NaniteRasterizerTriangle.ts），只把输入换成可控的数据、把输出写进可回读的缓冲。
 */

import {
    Fn,
    If,
    Loop,
    atomicOr,
    float,
    globalId,
    instanceIndex,
    localId,
    nodeObject,
    storage,
    uint,
    uvec2,
    vec2,
    vec4,
    workgroupId
} from "three/tsl";
import type { ComputeNode } from "three/webgpu";
import {
    NaniteRasterizerTriangle,
    type GpuCutPipeline,
    type NaniteVisibilityBuffer
} from "@flywave/flywave.gl";

const {
    MAX_RASTER_EXTENT,
    SubgroupUniformityDiagnostic,
    createRollingVertexCache,
    pullRollingVertex,
    rasterizeTriRect,
    rasterizeTriScanline,
    setupTriangle
} = NaniteRasterizerTriangle;

/** 合成三角形数（一线程一三角形） */
export const RASTER_RULES_TRIANGLE_COUNT = 256;
/** 合成三角形的视口（像素）：与 UE 光栅器钳位上限 MaxPixel = MinPixel + 63 同宽 */
export const RASTER_RULES_VIEWPORT = 64;
/** 每行的位图字数：64 像素 / 32 */
const WORDS_PER_ROW = RASTER_RULES_VIEWPORT / 32;
/** 每个三角形的覆盖位图字数：64 行 × 2 字 = 4096 位 */
export const RASTER_RULES_WORDS_PER_TRIANGLE = (MAX_RASTER_EXTENT + 1) * WORDS_PER_ROW;

/**
 * 一线程一合成三角形：verts[t·3+k] = 子像素裁剪坐标（vec4：x/y 子像素码、z、1/w），
 * 跑 SetupTriangle + RasterizeTri_Rect + RasterizeTri_Scanline，把两条循环各自覆盖的像素
 * 写成 64×64 位图（bit = y·64 + x，相对视口左上角）；valid[t] = Tri.bIsValid。
 */
export function buildRasterRulesKernel(
    vertsAttr: StorageBufferAttribute,
    rectBitsAttr: StorageBufferAttribute,
    scanBitsAttr: StorageBufferAttribute,
    validAttr: StorageBufferAttribute,
    backFaceCull: boolean
): ComputeNode {
    const verts = storage(vertsAttr, "vec4", RASTER_RULES_TRIANGLE_COUNT * 3);
    const rectBits = storage(
        rectBitsAttr,
        "uint",
        RASTER_RULES_TRIANGLE_COUNT * RASTER_RULES_WORDS_PER_TRIANGLE
    ).toAtomic();
    const scanBits = storage(
        scanBitsAttr,
        "uint",
        RASTER_RULES_TRIANGLE_COUNT * RASTER_RULES_WORDS_PER_TRIANGLE
    ).toAtomic();
    const valid = storage(validAttr, "uint", RASTER_RULES_TRIANGLE_COUNT);
    const viewport = vec2(RASTER_RULES_VIEWPORT, RASTER_RULES_VIEWPORT);

    return Fn(() => {
        const t = instanceIndex.toVar();
        const v0 = verts.element(t.mul(uint(3)));
        const v1 = verts.element(t.mul(uint(3)).add(uint(1)));
        const v2 = verts.element(t.mul(uint(3)).add(uint(2)));
        // UE：FRasterTri Tri = SetupTriangle< NANITE_SUBPIXEL_SAMPLES, !NANITE_TWO_SIDED >( ScissorRect, Verts );
        const tri = setupTriangle(v0, v1, v2, backFaceCull, viewport);
        If(tri.valid.equal(uint(1)), () => {
            valid.element(t).assign(uint(1));
            const base = t.mul(uint(RASTER_RULES_WORDS_PER_TRIANGLE));
            const mark = bits => (x, y) => {
                const word = y.mul(uint(WORDS_PER_ROW)).add(x.shiftRight(uint(5)));
                atomicOr(bits.element(base.add(word)), uint(1).shiftLeft(x.bitAnd(uint(31))));
            };
            rasterizeTriRect(tri, mark(rectBits));
            rasterizeTriScanline(tri, mark(scanBits));
        });
    })().compute(RASTER_RULES_TRIANGLE_COUNT);
}

/** UE NANITE_MAX_CLUSTER_TRIANGLES：一个材质区间的三角形数上限 */
const MAX_CLUSTER_TRIANGLES = 128;

/**
 * 一个 workgroup（32 线程 = 一个 wave）处理 entries[g] = (簇号, RangeStart, RangeNum)：
 * 按光栅内核像素可编程路径的同一套流程（DecodeTriangleIndices → pullRollingVertex）滚动
 * 缓存该区间的顶点，把每个三角形三个顶点【实际读到的槽位号 + 1】写出
 * （subpixelOut / uvOut 两路编码不同，0 = 未初始化的读数）。
 * fetchSubpixel(slot) = vec4(slot + 1, 2·slot + 1, 0, 1)，fetchUv(slot) = vec2(slot + 1, 3·slot + 1)。
 */
export function buildRollingCacheKernel(
    pipeline: GpuCutPipeline,
    entriesAttr: StorageBufferAttribute,
    subpixelAttr: StorageBufferAttribute,
    uvAttr: StorageBufferAttribute,
    entryCount: number
): ComputeNode {
    const uints = pipeline.uintsNode;
    const entries = storage(entriesAttr, "uint", entryCount * 3);
    const subpixelOut = storage(subpixelAttr, "uint", entryCount * MAX_CLUSTER_TRIANGLES * 3);
    const uvOut = storage(uvAttr, "uint", entryCount * MAX_CLUSTER_TRIANGLES * 3);
    const triStartOffset = pipeline.triStartOffset;
    const srcIndexOffset = pipeline.srcIndexOffset;
    const numVertsOffset = pipeline.numVertsOffset;

    return Fn(() => {
        nodeObject(new SubgroupUniformityDiagnostic()).toStack();
        const g = workgroupId.x.toVar();
        const entry = g.mul(uint(3));
        const c = entries.element(entry);
        const rangeStart = entries.element(entry.add(uint(1)));
        const rangeNum = entries.element(entry.add(uint(2))).toVar();
        const triStart = uints.element(uint(triStartOffset).add(c)).toVar();
        const numVerts = uints.element(uint(numVertsOffset).add(c)).toVar();
        const cache = createRollingVertexCache();
        const fetchSubpixel = slot =>
            vec4(float(slot).add(1.0), float(slot).mul(2.0).add(1.0), 0.0, 1.0);
        const fetchUv = slot => vec2(float(slot).add(1.0), float(slot).mul(3.0).add(1.0));

        // for( uint FirstTriIndex = 0; FirstTriIndex < TriRange.Num; FirstTriIndex += 32 )
        Loop(
            { name: "first", start: uint(0), end: rangeNum, type: "uint", update: "+= 32" },
            ({ first }) => {
                const localTriIndex = first.add(localId.x).toVar();
                const triValid = localTriIndex.lessThan(rangeNum);
                const triIndex = rangeStart.add(localTriIndex).toVar();
                const s = [uint(0).toVar(), uint(0).toVar(), uint(0).toVar()];
                for (let k = 0; k < 3; k++) {
                    If(triValid, () => {
                        s[k].assign(
                            uints.element(
                                uint(srcIndexOffset)
                                    .add(triStart.add(triIndex).mul(uint(3)))
                                    .add(uint(k))
                            )
                        );
                    });
                }
                const pulled = pullRollingVertex(cache, s, numVerts, fetchSubpixel, fetchUv);
                If(triValid, () => {
                    const at = g
                        .mul(uint(MAX_CLUSTER_TRIANGLES * 3))
                        .add(localTriIndex.mul(uint(3)));
                    for (let k = 0; k < 3; k++) {
                        subpixelOut.element(at.add(uint(k))).assign(uint(pulled.subpixel[k].x));
                        uvOut.element(at.add(uint(k))).assign(uint(pulled.uv[k].y));
                    }
                });
            }
        );
    })().computeKernel([32, 1, 1]);
}

/** 清屏用例的哨兵字：写进可见性缓冲后，若下一帧的清屏没生效就会残留 */
export const VIS_SENTINEL = 0xdeadbeef;
/** 哨兵内核的线程组大小 */
const SENTINEL_THREADS = 64;

/**
 * 把可见性缓冲第 half 个半区里 [offset, offset + count) 这些像素全部写成哨兵
 * （融合 = 每像素 uvec2 两个字；两遍回退 = depth、payload 各一个字）。
 * 返回内核与工作组数（调用方 `renderer.compute(kernel, [groups, 1, 1])`）。
 */
export function buildVisSentinelKernel(
    vis: NaniteVisibilityBuffer,
    half: number,
    offset: number,
    count: number
): { kernel: ComputeNode; groups: number } {
    const base = half * vis.pixelCount + offset;
    const sentinel = uint(VIS_SENTINEL);
    const kernel = Fn(() => {
        const i = globalId.x.toVar();
        If(i.lessThan(uint(count)), () => {
            const at = uint(base).add(i);
            if (vis.fused) {
                storage(vis.packedAttribute, "uvec2", vis.pixelCount * 2)
                    .element(at)
                    .assign(uvec2(sentinel, sentinel));
            } else {
                storage(vis.depthAttribute, "uint", vis.pixelCount * 2)
                    .element(at)
                    .assign(sentinel);
                storage(vis.payloadAttribute, "uint", vis.pixelCount * 2)
                    .element(at)
                    .assign(sentinel);
            }
        });
    })().computeKernel([SENTINEL_THREADS, 1, 1]);
    return { kernel, groups: Math.ceil(count / SENTINEL_THREADS) };
}
