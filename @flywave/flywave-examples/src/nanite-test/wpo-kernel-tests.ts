/* Copyright (C) 2025 flywave.gl contributors */

/**
 * WPO（UE 材质的 World Position Offset，NaniteWorldPositionOffset.ts）的页内 GPU 对账用例。
 * 页面须带 `?wpo=static`（确定性位移：偶数实例 +X、奇数实例 −X，`?wpoamp=` 米）：
 *
 *   wpoFlags   可见簇记录的 NANITE_CULLING_FLAG_ENABLE_WPO 必须与割内核的开关判定一致：
 *              图元求值（limitDistanceSq ≥ 0）且未按距离关闭（distanceSq < limitDistanceSq）的实例，
 *              其全部记录带旗标；其余实例的记录一律不带（NaniteInstanceCulling.usf:429-432、
 *              NaniteCullingCommon.ush:486-505）。
 *   wpoBounds  剔除包围盒的外扩（NaniteClusterCulling.usf:168-169）：把 6 棵树抬到林冠之上并沿最近
 *              视锥面的法线挪到面外 0.5 米（它们的 WPO 外扩包围球仍与视锥相交，照常提交），按各实例
 *              重新排到的表下标对应的位移方向判定：径向位移朝向视锥内的必须被画出（外扩让移进视锥
 *              的几何没被剔除）；随后关掉这些实例的求值开关（= 不外扩），它们必须不再被发射。
 *              位移朝外的实例不断言"不发射"：UE 的节点级包围盒以未位移的簇为中心外扩，贴边外一个
 *              外扩量之内的簇都会被保守发射，由光栅化裁掉。
 *
 * 带 WPO 的顶点变换数值对账在 shadowDepth 用例里（记录带旗标时 CPU 孪生先加位移再投影）。
 */

import { Vector3, type WebGPURenderer } from "three/webgpu";
import {
    NANITE_CULLING_FLAG,
    unpackVisibleClusterWords,
    type GpuCutPipeline,
    type NaniteInstanceWpo
} from "@flywave/flywave.gl";
import { compileWindSway, windSwayMaxExtent } from "@flywave/flywave.gl";
import { SKIPPED, type NaniteTestCase, type NaniteTestContext } from "./unit-test-types";

type CutReadback = Awaited<ReturnType<GpuCutPipeline["readbackForTest"]>>;

/** 页面是否处于静态 WPO 模式（偶数实例 +X、奇数实例 −X） */
function pageWpoAmplitude(): number | null {
    const wpo = (
        window as unknown as {
            naniteTest?: { wpo?: { mode: string | null; amplitude: number } };
        }
    ).naniteTest?.wpo;
    return wpo && wpo.mode === "static" ? wpo.amplitude : null;
}

/** UE 剔除内核的 WPO 开关（ProgrammableRasterDistanceInternal）：bEvaluateWPO && dist² < 禁用距离² */
function wpoEnabled(entry: NaniteInstanceWpo | null): boolean {
    return !!entry && entry.limitDistanceSq >= 0 && entry.distanceSq < entry.limitDistanceSq;
}

/** 列主序 4×4 求逆（通用伴随法；VP = uvp × model⁻¹ 用） */
function invert4(m: ArrayLike<number>): number[] {
    const a = Array.from(m);
    const o = new Array<number>(16).fill(0);
    o[0] =
        a[5] * a[10] * a[15] -
        a[5] * a[11] * a[14] -
        a[9] * a[6] * a[15] +
        a[9] * a[7] * a[14] +
        a[13] * a[6] * a[11] -
        a[13] * a[7] * a[10];
    o[4] =
        -a[4] * a[10] * a[15] +
        a[4] * a[11] * a[14] +
        a[8] * a[6] * a[15] -
        a[8] * a[7] * a[14] -
        a[12] * a[6] * a[11] +
        a[12] * a[7] * a[10];
    o[8] =
        a[4] * a[9] * a[15] -
        a[4] * a[11] * a[13] -
        a[8] * a[5] * a[15] +
        a[8] * a[7] * a[13] +
        a[12] * a[5] * a[11] -
        a[12] * a[7] * a[9];
    o[12] =
        -a[4] * a[9] * a[14] +
        a[4] * a[10] * a[13] +
        a[8] * a[5] * a[14] -
        a[8] * a[6] * a[13] -
        a[12] * a[5] * a[10] +
        a[12] * a[6] * a[9];
    o[1] =
        -a[1] * a[10] * a[15] +
        a[1] * a[11] * a[14] +
        a[9] * a[2] * a[15] -
        a[9] * a[3] * a[14] -
        a[13] * a[2] * a[11] +
        a[13] * a[3] * a[10];
    o[5] =
        a[0] * a[10] * a[15] -
        a[0] * a[11] * a[14] -
        a[8] * a[2] * a[15] +
        a[8] * a[3] * a[14] +
        a[12] * a[2] * a[11] -
        a[12] * a[3] * a[10];
    o[9] =
        -a[0] * a[9] * a[15] +
        a[0] * a[11] * a[13] +
        a[8] * a[1] * a[15] -
        a[8] * a[3] * a[13] -
        a[12] * a[1] * a[11] +
        a[12] * a[3] * a[9];
    o[13] =
        a[0] * a[9] * a[14] -
        a[0] * a[10] * a[13] -
        a[8] * a[1] * a[14] +
        a[8] * a[2] * a[13] +
        a[12] * a[1] * a[10] -
        a[12] * a[2] * a[9];
    o[2] =
        a[1] * a[6] * a[15] -
        a[1] * a[7] * a[14] -
        a[5] * a[2] * a[15] +
        a[5] * a[3] * a[14] +
        a[13] * a[2] * a[7] -
        a[13] * a[3] * a[6];
    o[6] =
        -a[0] * a[6] * a[15] +
        a[0] * a[7] * a[14] +
        a[4] * a[2] * a[15] -
        a[4] * a[3] * a[14] -
        a[12] * a[2] * a[7] +
        a[12] * a[3] * a[6];
    o[10] =
        a[0] * a[5] * a[15] -
        a[0] * a[7] * a[13] -
        a[4] * a[1] * a[15] +
        a[4] * a[3] * a[13] +
        a[12] * a[1] * a[7] -
        a[12] * a[3] * a[5];
    o[14] =
        -a[0] * a[5] * a[14] +
        a[0] * a[6] * a[13] +
        a[4] * a[1] * a[14] -
        a[4] * a[2] * a[13] -
        a[12] * a[1] * a[6] +
        a[12] * a[2] * a[5];
    o[3] =
        -a[1] * a[6] * a[11] +
        a[1] * a[7] * a[10] +
        a[5] * a[2] * a[11] -
        a[5] * a[3] * a[10] -
        a[9] * a[2] * a[7] +
        a[9] * a[3] * a[6];
    o[7] =
        a[0] * a[6] * a[11] -
        a[0] * a[7] * a[10] -
        a[4] * a[2] * a[11] +
        a[4] * a[3] * a[10] +
        a[8] * a[2] * a[7] -
        a[8] * a[3] * a[6];
    o[11] =
        -a[0] * a[5] * a[11] +
        a[0] * a[7] * a[9] +
        a[4] * a[1] * a[11] -
        a[4] * a[3] * a[9] -
        a[8] * a[1] * a[7] +
        a[8] * a[3] * a[5];
    o[15] =
        a[0] * a[5] * a[10] -
        a[0] * a[6] * a[9] -
        a[4] * a[1] * a[10] +
        a[4] * a[2] * a[9] +
        a[8] * a[1] * a[6] -
        a[8] * a[2] * a[5];
    let det = a[0] * o[0] + a[1] * o[4] + a[2] * o[8] + a[3] * o[12];
    if (det === 0) return o;
    det = 1 / det;
    for (let i = 0; i < 16; i++) o[i] *= det;
    return o;
}

function mul4(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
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

function transformPoint(
    m: ArrayLike<number>,
    x: number,
    y: number,
    z: number
): [number, number, number] {
    return [
        m[0] * x + m[4] * y + m[8] * z + m[12],
        m[1] * x + m[5] * y + m[9] * z + m[13],
        m[2] * x + m[6] * y + m[10] * z + m[14]
    ];
}

/**
 * 球与视锥是否相交。vp = 视 × 投影（列主序），裁剪体 x/y ∈ [−1, 1]、z ∈ [0, 1]（WebGPU，reversed 与否
 * 不影响平面）：六个平面取自齐次坐标的行组合，逐平面判 dot(n, c) + d ≥ −r·|n|。
 */
function sphereIntersectsFrustum(
    center: [number, number, number],
    radius: number,
    vp: ArrayLike<number>
): boolean {
    const row = (r: number): number[] => [vp[r], vp[4 + r], vp[8 + r], vp[12 + r]];
    const r0 = row(0),
        r1 = row(1),
        r2 = row(2),
        r3 = row(3);
    const planes: number[][] = [
        r3.map((v, k) => v + r0[k]), // x ≥ −1
        r3.map((v, k) => v - r0[k]), // x ≤ 1
        r3.map((v, k) => v + r1[k]), // y ≥ −1
        r3.map((v, k) => v - r1[k]), // y ≤ 1
        r2, // z ≥ 0
        r3.map((v, k) => v - r2[k]) // z ≤ w
    ];
    for (const p of planes) {
        const n = Math.hypot(p[0], p[1], p[2]);
        if (n === 0) continue;
        const d = p[0] * center[0] + p[1] * center[1] + p[2] * center[2] + p[3];
        if (d < -radius * n) return false;
    }
    return true;
}

// ---------------------------------------------------------------------------
// wpoFlags
// ---------------------------------------------------------------------------

const wpoFlagsCase: NaniteTestCase = {
    name: "wpoFlags: NANITE_CULLING_FLAG_ENABLE_WPO on every visible-cluster record == the instance's WPO switch (primitive evaluates WPO and is not distance-disabled; UE NaniteInstanceCulling.usf:429-432)",
    run: async ctx => {
        if (pageWpoAmplitude() === null) return SKIPPED;
        const renderer = ctx.renderer as unknown as WebGPURenderer;
        if (ctx.pipelines.length === 0) return "no pipeline";
        // 一个批次：全部管线的实例表 WPO 输入（CPU 侧）+ 可见簇记录回读
        const wpoTables = ctx.pipelines.map(pipeline => pipeline.instanceWpoForTest());
        const readbacks = await Promise.all(
            ctx.pipelines.map(pipeline => pipeline.readbackForTest(renderer))
        );
        let checked = 0;
        let flagged = 0;
        let enabledInstances = 0;
        let disabledInstances = 0;
        let mismatch = 0;
        let first = "";
        for (let p = 0; p < ctx.pipelines.length; p++) {
            const table = wpoTables[p];
            table.forEach(entry => (wpoEnabled(entry) ? enabledInstances++ : disabledInstances++));
            const decode = (words: Uint32Array): void => {
                for (let k = 0; k + 1 < words.length; k += 2) {
                    const record = unpackVisibleClusterWords(words[k], words[k + 1]);
                    const expected = wpoEnabled(table[record.instanceId] ?? null);
                    const actual = (record.flags & NANITE_CULLING_FLAG.ENABLE_WPO) !== 0;
                    checked++;
                    if (actual) flagged++;
                    if (expected !== actual) {
                        mismatch++;
                        if (!first) {
                            first = `pipeline ${p} instance ${record.instanceId} cluster ${
                                record.clusterIndex
                            }: flag ${actual ? "set" : "clear"} but the instance ${
                                expected ? "evaluates" : "does not evaluate"
                            } WPO`;
                        }
                    }
                }
            };
            decode(readbacks[p].software);
            decode(readbacks[p].hardware);
        }
        if (checked === 0) return "no visible cluster to check";
        if (enabledInstances === 0) {
            return `no instance evaluates WPO (${disabledInstances} disabled) — the page must attach a WPO definition and enable it on the instances`;
        }
        if (flagged === 0) {
            return `${enabledInstances} instances evaluate WPO but none of ${checked} visible-cluster records carries NANITE_CULLING_FLAG_ENABLE_WPO`;
        }
        if (mismatch > 0)
            return `${mismatch} of ${checked} records disagree with the instance WPO switch — first: ${first}`;
        return null;
    }
};

// ---------------------------------------------------------------------------
// wpoBounds
// ---------------------------------------------------------------------------

type Plane = { n: [number, number, number]; d: number };

/** 视锥的四个侧面（单位法线朝内）：x ∈ [−1, 1] → r3 ± r0；y ∈ [−1, 1] → r3 ± r1 */
function frustumSidePlanes(vp: ArrayLike<number>): Plane[] {
    const row = (r: number): number[] => [vp[r], vp[4 + r], vp[8 + r], vp[12 + r]];
    const r0 = row(0),
        r1 = row(1),
        r3 = row(3);
    const normalize = (p: number[]): Plane => {
        const len = Math.hypot(p[0], p[1], p[2]);
        return { n: [p[0] / len, p[1] / len, p[2] / len], d: p[3] / len };
    };
    return [
        normalize(r3.map((v, k) => v + r0[k])),
        normalize(r3.map((v, k) => v - r0[k])),
        normalize(r3.map((v, k) => v + r1[k])),
        normalize(r3.map((v, k) => v - r1[k]))
    ];
}

/** 球心到平面的有符号距离（朝内为正；球与视锥该面相交 ⟺ ≥ −半径） */
function signedDistance(plane: Plane, c: [number, number, number]): number {
    return plane.n[0] * c[0] + plane.n[1] * c[1] + plane.n[2] * c[2] + plane.d;
}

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

/** 页面静态钩子的位移符号：偶数实例沿径向向外（+1）、奇数实例向内（−1）（见 index.ts） */
function staticShiftSign(instanceIndex: number): number {
    return (instanceIndex & 1) === 0 ? 1 : -1;
}

/** 挪出去的实例数：全部撞上"位移背向视锥"（表下标奇偶各半）的概率 1/2⁶ */
const MOVED_COUNT = 6;
/** 摆到视锥边缘外的余量（米）：位移幅度大于它即可回到视锥内 */
const EDGE_MARGIN = 0.5;
/** 抬到林冠之上的高度（米）：不被别的树遮挡，判定只看视锥 */
const RAISE = 30;

interface Snapshot {
    full: NonNullable<ReturnType<GpuCutPipeline["cullInputsForTest"]>>;
    wpo: Array<NaniteInstanceWpo | null>;
    meshes: readonly unknown[];
    drawn: Set<number>;
    vp: number[];
}

const wpoBoundsCase: NaniteTestCase = {
    name: "wpoBounds: instances placed just outside the frustum are drawn exactly when their WPO moves the geometry back in (UE Bounds.BoxExtent += LocalWPOExtent, NaniteClusterCulling.usf:168-169) and never when the primitive does not evaluate WPO",
    run: async ctx => {
        const amplitude = pageWpoAmplitude();
        if (amplitude === null) return SKIPPED;
        const renderer = ctx.renderer as unknown as WebGPURenderer;
        const backend = (
            window as unknown as {
                naniteTest?: {
                    mapView?: {
                        m_naniteSystem?: {
                            m_backend?: {
                                pipelineInstances: (pipeline: GpuCutPipeline) => readonly unknown[];
                            };
                        };
                    };
                };
            }
        ).naniteTest?.mapView?.m_naniteSystem?.m_backend;
        const pipeline = ctx.pipelines.find(candidate =>
            candidate.instanceWpoForTest().some(wpoEnabled)
        );
        if (!pipeline) return "no pipeline has an instance that evaluates WPO";
        if (!backend?.pipelineInstances)
            return "render backend does not expose pipelineInstances()";
        const meta = pipeline.resource.meta;
        const min = meta.boundsMin;
        const max = meta.boundsMax;
        const centerLocal: [number, number, number] = [
            (min[0] + max[0]) / 2,
            (min[1] + max[1]) / 2,
            (min[2] + max[2]) / 2
        ];
        const radiusLocal = Math.hypot(
            max[0] - centerLocal[0],
            max[1] - centerLocal[1],
            max[2] - centerLocal[2]
        );

        /** 一个批次：实例表输入（CPU 侧）+ 可见簇记录回读；视 × 投影 = uvp₀ × model₀⁻¹ */
        const snapshot = async (): Promise<Snapshot> => {
            const full = pipeline.cullInputsForTest();
            if (!full || full.count === 0) throw new Error("pipeline has no instance table");
            const [wpo, readback] = await Promise.all([
                Promise.resolve(pipeline.instanceWpoForTest()),
                pipeline.readbackForTest(renderer)
            ]);
            const drawn = new Set<number>();
            for (const words of [readback.software, readback.hardware]) {
                for (let k = 0; k + 1 < words.length; k += 2) {
                    drawn.add(unpackVisibleClusterWords(words[k], words[k + 1]).instanceId);
                }
            }
            return {
                full,
                wpo,
                meshes: backend.pipelineInstances(pipeline),
                drawn,
                vp: mul4(
                    Array.from(full.uvpRows.subarray(0, 16)),
                    invert4(full.model.subarray(0, 16))
                )
            };
        };
        const instanceCenter = (snap: Snapshot, i: number): [number, number, number] =>
            transformPoint(snap.full.model.subarray(i * 16, i * 16 + 16), ...centerLocal);
        const instanceRadius = (snap: Snapshot, i: number): number =>
            radiusLocal *
            Math.max(
                Math.hypot(
                    snap.full.model[i * 16],
                    snap.full.model[i * 16 + 1],
                    snap.full.model[i * 16 + 2]
                ),
                Math.hypot(
                    snap.full.model[i * 16 + 4],
                    snap.full.model[i * 16 + 5],
                    snap.full.model[i * 16 + 6]
                ),
                Math.hypot(
                    snap.full.model[i * 16 + 8],
                    snap.full.model[i * 16 + 9],
                    snap.full.model[i * 16 + 10]
                )
            );

        const before = await snapshot();
        const planes = frustumSidePlanes(before.vp);
        // 挑当前被画出的实例；每个先抬到林冠之上（不被动别的树遮挡），再沿最近视锥面的内法线反向
        // 挪出（球心到该面的有符号距离 = −R − 余量：球整体在视锥外）。只接受挪出后对【其余】各面的
        // 距离仍在 WPO 外扩范围内的实例——掉到两个面之外的角落里，外扩也够不着，实例级剔除是对的
        const candidates = [...before.drawn].sort((x, y) => x - y);
        if (candidates.length < 2) {
            console.info(`wpoBounds skipped: only ${candidates.length} instance drawn`);
            return SKIPPED;
        }
        /** 页面网格（引擎 NaniteMesh 的鸭子类型视图）：位置可写、WPO 求值开关可写 */
        type MovedMesh = {
            position: Vector3;
            worldPositionOffset: boolean;
        };
        const moved: Array<{ mesh: MovedMesh; original: [number, number, number]; plane: Plane }> =
            [];
        /** 实例的模型矩阵（RTE 世界 ← 局部，列主序 16） */
        const modelOf = (snap: Snapshot, i: number): ArrayLike<number> =>
            snap.full.model.subarray(i * 16, i * 16 + 16);
        /**
         * 把实例沿世界方向 w 挪（w = 相机相对的世界系，与实例表同帧）：实例的 position 在父节点（锚点）
         * 坐标系里，经 parent.worldToLocal 换算——不能拿实例自身的旋转去换（它带随机朝向）
         */
        const moveWorld = (
            mesh: MovedMesh,
            origin: [number, number, number],
            w: [number, number, number]
        ): void => {
            const target = new Vector3(origin[0] + w[0], origin[1] + w[1], origin[2] + w[2]);
            const parent = mesh as unknown as { parent: { worldToLocal(v: Vector3): Vector3 } };
            parent.parent.worldToLocal(target);
            mesh.position.set(target.x, target.y, target.z);
        };
        try {
            for (const i of candidates) {
                if (moved.length >= MOVED_COUNT) break;
                const mesh = before.meshes[i] as MovedMesh | undefined;
                if (!mesh) throw new Error(`no mesh for table instance ${i}`);
                const model = modelOf(before, i);
                const center = instanceCenter(before, i);
                const radius = instanceRadius(before, i);
                // 抬高：沿实例的局部 Z（锚点切平面的天向）抬 RAISE 米
                const sz = Math.hypot(model[8], model[9], model[10]) || 1;
                const up: [number, number, number] = [
                    (RAISE * model[8]) / sz,
                    (RAISE * model[9]) / sz,
                    (RAISE * model[10]) / sz
                ];
                const raised: [number, number, number] = [
                    center[0] + up[0],
                    center[1] + up[1],
                    center[2] + up[2]
                ];
                // 最近的视锥面
                let plane = planes[0];
                for (const candidate of planes) {
                    if (signedDistance(candidate, raised) < signedDistance(plane, raised))
                        plane = candidate;
                }
                const m = signedDistance(plane, raised) + radius + EDGE_MARGIN;
                const worldShift: [number, number, number] = [
                    -plane.n[0] * m,
                    -plane.n[1] * m,
                    -plane.n[2] * m
                ];
                const final: [number, number, number] = [
                    raised[0] + worldShift[0],
                    raised[1] + worldShift[1],
                    raised[2] + worldShift[2]
                ];
                // 其余各面：外扩后的球（R + amp）仍须相交
                if (
                    planes.some(
                        candidate =>
                            candidate !== plane &&
                            signedDistance(candidate, final) < -(radius + amplitude)
                    )
                ) {
                    continue;
                }
                moved.push({
                    mesh,
                    original: [mesh.position.x, mesh.position.y, mesh.position.z],
                    plane
                });
                moveWorld(mesh, transformPoint(model, 0, 0, 0), [
                    worldShift[0] + up[0],
                    worldShift[1] + up[1],
                    worldShift[2] + up[2]
                ]);
            }
            if (moved.length < 2) {
                console.info(
                    `wpoBounds skipped: only ${moved.length} instance can be placed outside a single frustum plane`
                );
                return SKIPPED;
            }
            // 实例矩阵变了 → 视图指纹变 → 下一帧割重跑
            await waitFrames(4);
            const after = await snapshot();
            let mismatch = "";
            // 贴边外侧、WPO 朝向视锥的实例：必须被发射（外扩让移进视锥的几何没被剔除）。
            // 位移背离视锥的实例在这里不做"不发射"断言：UE 的节点级包围盒以【未位移】的簇为中心外扩
            // （位移方向任意，盒须覆盖两种可能），贴边外一个外扩量之内的簇都会被保守发射，由光栅化裁掉。
            const favorableMeshes: MovedMesh[] = [];
            let favorable = 0;
            for (const { mesh } of moved) {
                // 事实判定：网格自己的世界矩阵（渲染器写入实例表的同一份）→ 球心 / 半径 / 到四个面的距离
                (
                    mesh as unknown as { updateWorldMatrix(a: boolean, b: boolean): void }
                ).updateWorldMatrix(true, false);
                const matrixWorld = (
                    mesh as unknown as { matrixWorld: { elements: ArrayLike<number> } }
                ).matrixWorld.elements;
                const center = transformPoint(matrixWorld, ...centerLocal);
                const radius =
                    radiusLocal *
                    Math.max(
                        Math.hypot(matrixWorld[0], matrixWorld[1], matrixWorld[2]),
                        Math.hypot(matrixWorld[4], matrixWorld[5], matrixWorld[6]),
                        Math.hypot(matrixWorld[8], matrixWorld[9], matrixWorld[10])
                    );
                const distances = planes.map(plane => signedDistance(plane, center));
                // 外扩后的球（R + amp）够不着某个面 = 实例级剔除是对的（它被摆到了角落），不计入
                if (distances.some(d => d < -(radius + amplitude))) continue;
                const i = after.meshes.indexOf(mesh);
                if (i < 0) {
                    return `an instance whose WPO-expanded bounds (radius ${radius.toFixed(
                        1
                    )} + ${amplitude}) intersect the frustum (plane distances ${distances
                        .map(d => d.toFixed(1))
                        .join(", ")}) was not submitted to the pipeline`;
                }
                if (!wpoEnabled(after.wpo[i] ?? null)) {
                    return `moved instance (table index ${i}) does not evaluate WPO — is ?wpodist= excluding it?`;
                }
                const d0 = Math.min(...distances);
                if (!(d0 < -radius + EDGE_MARGIN * 2)) {
                    mismatch ||= `table instance ${i} did not end up outside the frustum (signed distance ${d0.toFixed(
                        2
                    )} vs radius ${radius.toFixed(2)})`;
                    continue;
                }
                // 静态钩子：沿"相机 → 顶点"的径向，偶数实例向外（+）、奇数实例向内（−），幅度 amp；
                // 球心处的位移对每个面的有符号距离贡献 = s·amp·(r̂·n̂)；位移后的球须与每个面相交才算移回视锥
                const length = Math.hypot(center[0], center[1], center[2]) || 1;
                const sign = staticShiftSign(i);
                const movedBackIn = planes.every(
                    (plane, k) =>
                        distances[k] +
                            sign *
                                amplitude *
                                ((center[0] * plane.n[0] +
                                    center[1] * plane.n[1] +
                                    center[2] * plane.n[2]) /
                                    length) >=
                        -radius
                );
                if (!movedBackIn) continue;
                favorable++;
                if (!after.drawn.has(i)) {
                    mismatch ||= `table instance ${i}: WPO moves the geometry back into the frustum (nearest plane distance ${d0.toFixed(
                        2
                    )} vs radius ${radius.toFixed(
                        2
                    )}) but it is not drawn — the WPO-expanded bounds did not let it in`;
                } else {
                    favorableMeshes.push(mesh);
                }
            }
            if (mismatch) return mismatch;
            if (favorable === 0) {
                console.info(
                    "wpoBounds skipped: all moved instances have their WPO pointing away from the frustum"
                );
                return SKIPPED;
            }
            // 图元不求值 WPO（UE PRIMITIVE_SCENE_DATA_FLAG_EVALUATE_WORLD_POSITION_OFFSET 关）= 不外扩：
            // 同一批贴边外侧的实例必须不再被发射
            const flagHolder = favorableMeshes;
            const flags = flagHolder.map(holder => holder.worldPositionOffset);
            try {
                for (const holder of flagHolder) holder.worldPositionOffset = false;
                await waitFrames(4);
                const off = await snapshot();
                for (const mesh of favorableMeshes) {
                    const i = off.meshes.indexOf(mesh);
                    if (i >= 0 && off.drawn.has(i)) {
                        return `table instance ${i} is outside the frustum and its primitive no longer evaluates WPO (no bounds expansion) but it is still drawn`;
                    }
                }
            } finally {
                flagHolder.forEach((holder, k) => {
                    holder.worldPositionOffset = flags[k];
                });
            }
            return null;
        } finally {
            for (const { mesh, original } of moved)
                mesh.position.set(original[0], original[1], original[2]);
            await waitFrames(2);
        }
    }
};

/**
 * windSway 预设（UE SpeedTree GlobalWind 层移植）的对账：
 *  1) maxExtent 解析上界覆盖 TS 数值孪生（与 shader 同式的 f64 复算）在随机参数/顶点/时间下的最坏位移；
 *  2) 图元接线：mesh.windSway 非空 ⟹ 渲染器自动挂上风动材质图（软光栅器 .wpo 绑定非空）；
 *  3) 强度归零 = 与未参与风动逐像素一致（截图对账由 scripts 驱动完成，这里断言接线与恢复）。
 */
const windSwayCase: NaniteTestCase = {
    name: "windSway: the engine-native wind preset (UE SpeedTree GlobalWind port) — the analytic maxExtent covers the worst-case displacement of the f64 twin across random params/vertices/times, and declaring mesh.windSway wires the wind graph automatically",
    run: async ctx => {
        // ---- 1) 解析上界覆盖 f64 孪生（同式复算，含 TrigApproximate/CubicSmooth/TriangleWave）----
        const trigApproxScalar = (x: number): number => {
            const wave = Math.abs(((((x + 0.5) % 1) + 1) % 1) * 2 - 1); // TriangleWave（fract 半径内）
            const smooth = wave * wave * (3 - 2 * wave); // CubicSmooth
            return (smooth - 0.5) * 2;
        };
        let seed = 0x2f6a88c1;
        const random = (): number => {
            seed =
                (Math.imul(seed ^ (seed >>> 15), seed | 1) ^
                    (seed + Math.imul(seed ^ (seed >>> 7), seed | 61))) >>>
                0;
            return seed / 4294967296;
        };
        let checked = 0;
        for (let sample = 0; sample < 400; sample++) {
            const swayMagnitude = random() * 1.2;
            const fullSwayHeight = 2 + random() * 12;
            const shapeExponent = 0.6 + random() * 1.4;
            const adherence = random() * 0.3;
            const scaleCap = 1;
            const bounds = {
                min: [-3 - random() * 2, -2 - random() * 2, random() * 2] as const,
                max: [3 + random() * 2, 2 + random() * 2, 12 + random() * 6] as const
            };
            const extent = windSwayMaxExtent(
                { swayMagnitude, fullSwayHeight, shapeExponent, adherence, scaleCap },
                bounds,
                1
            );
            // 风向取最坏方向（单位向量，两分量任意）；风强 = cap = 1；相位/时间/实例随机
            const dirX = Math.sin(random() * Math.PI * 2);
            const dirY = Math.cos(random() * Math.PI * 2);
            const wind = {
                dirX,
                dirY,
                phase: random() * 40,
                sway: swayMagnitude,
                adherence,
                fullSwayHeight
            };
            for (let v = 0; v < 6; v++) {
                // 顶点取包围盒内（高度取顶——fAdjust 最大处；水平取水平半径极——preserve-shape 最坏处）
                const tops = [bounds.max[2], bounds.max[2] * 0.8];
                const worldZ = tops[v % tops.length];
                const horizontal = random() < 0.5 ? bounds.max[0] : -bounds.min[0];
                const world = [horizontal, bounds.max[1] * random(), worldZ] as [
                    number,
                    number,
                    number
                ];
                const translation = [random() * 5000, random() * 5000, 0] as [
                    number,
                    number,
                    number
                ];
                // fAdjust = max(vPos.z − 0.25h, 0)/h)^w（h = 满摆高度；UE WindGlobal.z = 1/h）
                const fAdjust = Math.pow(
                    Math.max(worldZ - 0.25 * wind.fullSwayHeight, 0) / wind.fullSwayHeight,
                    shapeExponent
                );
                const instX = translation[0] / 1024;
                const instY = translation[1] / 1024;
                const vOscX = trigApproxScalar(instX + wind.phase);
                const vOscY = trigApproxScalar(instY + wind.phase * 0.8);
                const fOsc = vOscX + vOscY * vOscY;
                // fMinMove = adherence / WindGlobal.z = adherence·h（随树高缩放）
                const fMove = (wind.sway * fOsc + wind.adherence * wind.fullSwayHeight) * fAdjust;
                // preserve-shape：位移后拉回【原】半径 R = |vPos|（SpeedTreeCommon.ush:409-411
                // normalize(displaced)·length(original)）——绕基旋转，可放大 xy 分量
                let vx = world[0] + wind.dirX * fMove;
                let vy = world[1] + wind.dirY * fMove;
                let vz = world[2];
                const radius0 = Math.hypot(world[0], world[1], world[2]);
                const radius1 = Math.hypot(vx, vy, vz);
                const k = radius0 / radius1;
                const offX = Math.abs(vx * k - world[0]);
                const offY = Math.abs(vy * k - world[1]);
                const offZ = Math.abs(vz * k - world[2]);
                if (offX > extent[0] + 1e-4 || offY > extent[1] + 1e-4 || offZ > extent[2] + 1e-4) {
                    return `sample ${sample}: displacement [${offX.toFixed(4)}, ${offY.toFixed(
                        4
                    )}, ${offZ.toFixed(4)}] exceeds the analytic maxExtent [${extent
                        .map(e => e.toFixed(4))
                        .join(", ")}]`;
                }
                checked++;
            }
        }
        if (checked === 0) return "no extent samples checked";

        // ---- 2) 图元接线：页面声明了 wind（?wind=1）⟹ 每个软光栅器都自动挂上风动图（.wpo 绑定非空）----
        const windDeclared = new URLSearchParams(window.location.search).get("wind") === "1";
        if (!windDeclared) return SKIPPED; // 页面未声明风动：接线检查不适用
        if (ctx.rasters.length === 0) return SKIPPED; // 硬件模式没有软件光栅器
        const unwired = ctx.rasters.filter(raster => raster.wpo === null).length;
        if (unwired > 0) {
            return `instances declare windSway but ${unwired}/${ctx.rasters.length} software rasterizers have no wind graph bound (wpo === null) — the primitive-level auto wiring did not run`;
        }
        return null;
    }
};

export const wpoKernelCases: readonly NaniteTestCase[] = [
    wpoFlagsCase,
    wpoBoundsCase,
    windSwayCase
];
