/* Copyright (C) 2025 flywave.gl contributors */

/**
 * 投影贴花 pass（effects/decal，route A）的页内对账用例：
 *
 *  decalCoverage  贴花层 RTT（HalfFloat，专层渲染贴花贡献）读回断言——
 *    1) `?decal=1` 下非零覆盖 > 0 且 < 半屏（盒剔除把盒外像素拒掉）；
 *    2) `postEffects.decals.enabled=false` 关闭后 RTT 全零（开关真的拆了合成输入，恢复后回来）。
 *    遮挡正确性（冠下贴花只在缝隙显示）需要逐像素深度/法线知识，由截图对账（scripts 驱动）覆盖，
 *    RTT 读回无法区分"被遮挡"与"盒外"——两者在贴花层里都写 0。
 */

import { GeoCoordinates } from "@flywave/flywave.gl";
import { SKIPPED, type NaniteTestCase, type NaniteTestContext } from "./unit-test-types";

const decalCoverageCase: NaniteTestCase = {
    name: "decalCoverage: with ?decal=1 the decal layer RTT has nonzero coverage (bounded under half the screen — box culling works), and postEffects.decals.enabled=false zeroes it entirely (restored afterwards)",
    run: async (ctx) => {
        void ctx;
        const w = window as unknown as {
            naniteTest?: {
                mapView?: {
                    camera: unknown;
                    renderer: unknown;
                    projection?: { unprojectPoint(v: unknown): unknown };
                    mapRenderingManager?: {
                        viewRenderManager?: {
                            decals: Map<unknown, unknown>;
                            decalTextures: Map<unknown, unknown>;
                            decalSlotDefs: unknown[];
                            config: { decals: { enabled: boolean } };
                            decalLayerTarget?: { width: number; height: number };
                            m_decalUniforms?: {
                                count: { value: number };
                                textures: { length: number }[];
                            };
                        };
                    };
                    m_themeManager?: { patchTheme(delta: Record<string, unknown>): void };
                };
            };
        };
        const mapView = w.naniteTest?.mapView;
        const vrm = mapView?.mapRenderingManager?.viewRenderManager;
        if (!mapView || !vrm) return SKIPPED;
        if (vrm.decals.size === 0) return SKIPPED; // 页面未放贴花（?decal=1）
        const renderer = mapView.renderer as unknown as {
            readRenderTargetPixelsAsync: (
                rt: unknown,
                x: number,
                y: number,
                w: number,
                h: number
            ) => Promise<Float32Array>;
        };
        const settle = (): Promise<void> => new Promise(r => setTimeout(r, 1200));
        const readCoverage = async (): Promise<number> => {
            const rt = vrm.decalLayerTarget;
            if (!rt) return -1;
            const rgba = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, rt.width, rt.height);
            let nonzero = 0;
            for (let i = 0; i < rgba.length; i += 4) {
                if (rgba[i] !== 0 || rgba[i + 1] !== 0 || rgba[i + 2] !== 0 || rgba[i + 3] !== 0) nonzero++;
            }
            return nonzero / (rgba.length / 4);
        };

        // 探针纹理：4×4 纯色 canvas 现生成（数据 URL 必有效；无效 PNG 解码失败永不落地
        // → 插槽空转 = RTT 全零，实机抓到）
        const c = document.createElement("canvas");
        c.width = 4;
        c.height = 4;
        const g = c.getContext("2d")!;
        g.fillStyle = "#40a0ff";
        g.fillRect(0, 0, 4, 4);

        // 探针盒放在【当前相机视轴】命中的表面处（不写死机位——风页/基准页/单树页
        // 机位各不相同，写死锚点 geo 会被 126m 甩出视轴，全部假零）：
        //   视轴点 = 相机 ECEF + 前向 ×（相机离地 − 15m）→ 视轴上树冠顶附近的表面点；
        //   盒心 = 该点 + 8m 高度，纵向半跨 12m（罩住表面 ±（−4~+20m）），
        //   横向半跨 40m（罩住注视点整棵树冠）。盒测试对深度重建精度的检验不变。
        const projection = mapView.projection as unknown as {
            unprojectPoint(v: { x: number; y: number; z: number }): { lat: number; lng: number };
            unprojectAltitude(v: { x: number; y: number; z: number }): number;
        };
        const camAny = mapView.camera as unknown as {
            matrixWorld: { elements: ArrayLike<number> };
        };
        const e = camAny.matrixWorld.elements;
        const camPos = [e[12], e[13], e[14]];
        const fwd = [-e[8], -e[9], -e[10]];
        const fwdLen = Math.hypot(fwd[0], fwd[1], fwd[2]);
        for (let i = 0; i < 3; i++) fwd[i] /= fwdLen;
        const camAlt = projection.unprojectAltitude({ x: camPos[0], y: camPos[1], z: camPos[2] });
        const axisDist = Math.max(camAlt - 15, 20);
        const axisPoint = {
            x: camPos[0] + fwd[0] * axisDist,
            y: camPos[1] + fwd[1] * axisDist,
            z: camPos[2] + fwd[2] * axisDist
        };
        const axisGeo = projection.unprojectPoint(axisPoint);
        const surfAlt = projection.unprojectAltitude(axisPoint);
        const probeDef: Record<string, unknown> = {
            position: new GeoCoordinates(axisGeo.lat, axisGeo.lng, surfAlt + 8),
            yaw: 0,
            // 横向半跨 12m：83m 机位下画面 footprint 半径远大于 12m → 盒只罩住
            // 画面中心一小块（覆盖 ∈ (0, 半屏)），"盒剔除"才真的有断言内容
            size: [12, 12, 12],
            texture: c.toDataURL("image/png"),
            tint: 0xffffff,
            opacity: 1,
            emissive: 0,
            fadeStart: 1000,
            fadeEnd: 4000
        };
        mapView.addDecal(probeDef);

        // 数据 URL 纹理异步解码：加载完成前插槽一直是 1×1 全透明占位
        // （alpha = 0 → 覆盖恒零的假阴性）。先等纹理真正落进 decalTextures。
        {
            const deadline = Date.now() + 10000;
            while (!vrm.decalTextures.has(probeDef) && Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 200));
            }
            if (!vrm.decalTextures.has(probeDef)) {
                return "the probe decal texture did not load within 10 s (data URL decode stalled)";
            }
        }
        await settle();

        try {
            // ---- 1) 探针贴花（注视点）+ 基准机位：覆盖 > 0 且 < 半屏 ----
            await settle();
            const coverageOn = await readCoverage();
            if (coverageOn < 0) return "the decal layer RTT is missing although decals are enabled";
            if (coverageOn === 0) {
                const diag = {
                    registered: vrm.decals.size,
                    slots: vrm.decalSlotDefs.length,
                    probeRegistered: vrm.decals.has(probeDef),
                    textures: vrm.decalTextures.size,
                    rtSize: vrm.decalLayerTarget
                        ? [vrm.decalLayerTarget.width, vrm.decalLayerTarget.height]
                        : null
                };
                return `the decal layer RTT is entirely zero with the probe box on the camera's view axis — diag ${JSON.stringify(diag)}`;
            }
            if (coverageOn > 0.5) {
                return `decal coverage ${(coverageOn * 100).toFixed(1)}% exceeds half the screen — box culling is not rejecting outside pixels`;
            }

            // ---- 2) 关闭：postEffects.decals.enabled=false → 覆盖 0；恢复 → > 0 ----
            // 关闭会整体拆掉层 RTT 节点（m_decalLayerNode = undefined）：
            // readCoverage 的 -1（RTT 消失）与 0（画了但全零）同为"零覆盖"语义
            w.naniteTest!.mapView!.m_themeManager.patchTheme({
                postEffects: { decals: { enabled: false } }
            });
            await settle();
            const coverageOff = await readCoverage();
            w.naniteTest!.mapView!.m_themeManager.patchTheme({
                postEffects: { decals: { enabled: true } }
            });
            // 恢复要等层节点重建（patch 后首帧才重新挂 RTT），轮询到它回来再读
            {
                const deadline = Date.now() + 10000;
                while (!vrm.decalLayerTarget && Date.now() < deadline) {
                    await new Promise(r => setTimeout(r, 200));
                }
            }
            await settle();
            const coverageRestored = await readCoverage();
            if (coverageOff > 0) {
                return `decals disabled but the layer RTT still has ${coverageOff.toFixed(4)} nonzero coverage`;
            }
            if (coverageRestored <= 0) {
                return "decals re-enabled but the layer RTT stayed zero — the composite input did not come back";
            }
            return null;
        } finally {
            mapView.removeDecal(probeDef);
            // 相机由测试页基准矩阵钉死：下一个用例/页面状态按基准自动还原
            // （套件内 wpoBounds 先例：移相机用例结束后恢复基准）
            await settle();
        }
    }
};

export const decalKernelCases: readonly NaniteTestCase[] = [decalCoverageCase];
