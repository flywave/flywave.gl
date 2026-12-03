/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Nanite runtime test: a real tree asset built as a Nanite resource is
 * instanced as a clustered forest (500 trees in six random clumps) so
 * shared-asset behavior, page streaming, GPU cluster cut, CPU instance culling
 * and indirect drawing can be observed. Automation hook: `window.naniteTest`
 * (mapView + loader + root instance).
 */

import {
    type MapAnchor,
    ArcGISTileProvider,
    ellipsoidProjection,
    GeoCoordinates,
    NaniteLoader,
    setNaniteDebugFlags
} from "@flywave/flywave.gl";
import { Group, Vector3, type Mesh } from "three/webgpu";

import { createExampleMap, demoTerrain, logExampleInfo } from "../common";

/** Flat open-water site (same bench area as gltf-ao-tree). */
const ANCHOR = { lat: 37.4, lng: 123.8, alt: 2 };

/** Forest composition: total instances, random clumps and clump field radius (m).
 * 林分参数按"真实感"约束：树冠 ~13m 直径，株距应 ~8-15m——500 棵在半径 180m
 * 的场地里分 8 丛，丛内散布 28-55m，树冠相接但不再互相穿模（旧参数 6 丛/110m
 * 半径/散布 16-36m = 每丛 83 棵完全重叠，林内视角被树冠汤糊死）。 */
const FOREST_COUNT = 500;
const FOREST_CLUSTERS = 8;
const FOREST_RADIUS = 180;

/** `?src=1` 对照线基点：0 号 nanite 实例在 (X, -44)，源树在 (X-22/-44, -44)，株距 22m。
 * 放在新林场（半径 180）的西缘外，从林内看是独立的 1:1 对照树。 */
const SOURCE_PAIR_X = -210;

/** Resource URL override: `?url=/nanite/truck.nanite.json` for a smoke test. */
/** 误差目标（像素）：`?err=2` 起始，运行中 [ / ] 键 ±0.5 实时调——直接换算成割集三角形预算 */
const ERROR_TARGET_FROM_URL = (() => {
    const raw = new URLSearchParams(window.location.search).get("err");
    const value = raw ? Number.parseFloat(raw) : 1;
    return Number.isFinite(value) && value > 0 ? value : 1;
})();

const RESOURCE_URL =
    new URLSearchParams(window.location.search).get("url") ?? "/nanite/hornbeam.nanite.json";

function createStatusOverlay(): HTMLDivElement {
    const status = document.createElement("div");
    status.style.cssText = [
        "position:absolute",
        "top:8px",
        "left:8px",
        "z-index:10",
        "color:#fff",
        "font:12px/1.5 monospace",
        "background:rgba(0,0,0,0.65)",
        "padding:8px 10px",
        "border-radius:4px",
        "white-space:pre",
        "pointer-events:none"
    ].join(";");
    document.body.appendChild(status);
    return status;
}

// 常驻错误收集器（模块首行执行，零漏采）：console + onerror + unhandledrejection
// （three/WebGPU 管线错误常走未处理 rejection）+ GPU uncapturederror。
// 调试铁律：先读 __pageErrors 再判任何现象；错误数同时显示在状态面板。
(window as unknown as { __pageErrors: string[] }).__pageErrors = [];
{
    const bag = (window as unknown as { __pageErrors: string[] }).__pageErrors;
    const push = (tag: string, args: unknown[]): void => {
        if (bag.length < 200) {
            bag.push(
                `${tag}: ${args.map(a => String(a)).join(" ").slice(0, 400)}`
            );
        }
    };
    const origError = console.error.bind(console);
    const origWarn = console.warn.bind(console);
    console.error = (...args: unknown[]) => {
        push("E", args);
        origError(...args);
    };
    console.warn = (...args: unknown[]) => {
        push("W", args);
        origWarn(...args);
    };
    window.addEventListener("error", ev =>
        push("onerror", [ev.message ?? ev.error ?? ev])
    );
    window.addEventListener("unhandledrejection", ev =>
        push("rejection", [ev.reason instanceof Error ? ev.reason.stack : ev.reason])
    );
    navigator.gpu?.requestAdapter().then(adapter =>
        adapter?.requestDevice().then(device =>
            device.addEventListener("uncapturederror", ev =>
                push("gpu", [(ev as unknown as { error: unknown }).error])
            )
        )
    );
}

async function main(): Promise<void> {
    const params = new URLSearchParams(window.location.search);
    // 诊断开关（消元测试）：?nohzb=1 跳过 HZB 重建、?nocompact=1 跳过索引压实
    {
        setNaniteDebugFlags({
            skipHzb: params.get("nohzb") === "1",
            skipCompact: params.get("nocompact") === "1"
        });
    }
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const { mapView } = await createExampleMap(canvas, {
        // Globe-projected base map + atmosphere (same baseline as the other
        // 3D benches); the flat tilezen theme renders nothing on the globe.
        themeObject: {
            extends: "resources/tilezen_base_globe.json",
            // 固定灯光：atmo=0 时大气太阳不存在，PBR 树模型会全黑
            // （同 data-occlusion-test 的固定台架灯光）
            lights: [
                { type: "ambient", name: "ambientLight", color: "#ffffff", intensity: 0.6 },
                {
                    type: "directional",
                    name: "sunLight",
                    color: "#ffffff",
                    intensity: 1.1,
                    direction: { x: 0.5, y: 0.8, z: 1 }
                }
            ],
            atmosphere: {
                enabled: params.get("atmo") !== "0",
                sunTime: new Date().setHours(11, 0, 0, 0)
            },
            // 后处理 SMAA（定案）：alpha 裁剪植被的标准配置——
            // 原生 MSAA + alphaTest 禁用 early-z，满屏叶卡叠层时成本 ×8；
            // 单采样场景 pass 同时让 HZB 可用。TAA 有拖影（叶卡高对比闪烁会被
            // 历史拉出鬼影），SMAA 无历史、无拖影，静态观感好。
            postEffects: { antialiasing: "smaa" },
            // 阴影开关必须落主题：主题异步加载完成时 updateTheme 会用主题的
            // enableShadows 重置 MapView.shadowsEnabled（仅 MapViewOptions 上的
            // 开关会被这次重置抹掉）
            enableShadows: params.get("shadows") === "1"
        },
        // 关闭原生 MSAA（配合上面的 SMAA）
        enableNativeWebglAntialias: false,
        lookAt: {
            target: { ...ANCHOR, alt: ANCHOR.alt + 2 },
            // 林场半径 180m：18.0 一屏装下整片（旧的 18.6 是按 110m 林场取的）
            zoomLevel: 18.0,
            tilt: 58,
            heading: 200
        }
    });
    logExampleInfo("nanite-test", mapView);

    // three 渲染器自建 GPU device：把 uncapturederror 钩到真设备上（adapter 级
    // 的 requestDevice 是另一个 device，钩不到渲染器的错误）
    {
        const device = (
            (mapView.renderer as unknown as {
                backend?: { device?: EventTarget };
            }).backend?.device
        ) ?? null;
        const bag = (window as unknown as { __pageErrors: string[] }).__pageErrors;
        device?.addEventListener("uncapturederror", ev => {
            // GPUValidationError 必须取 .message——String(error) 只得到
            // "[object GPUValidationError]"（多资产 GPU 校验刷屏时全靠它定位）
            const err = (ev as unknown as { error?: { message?: string } }).error;
            bag.push(`gpu: ${err?.message ?? String(err)}`.slice(0, 500));
        });
    }

    // Terrain + elevation tiles: `?ground=1` 显式开启；默认纯树测试（地面/影像全部
    // 不建，drawcall 与三角形预算完全归 nanite）
    if (params.get("ground") === "1") {
        const terrain = demoTerrain();
        terrain.enableCameraCollision = false;
        mapView.setElevationSource(terrain);
        terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }));
    }

    const loader = new NaniteLoader();
    // `?assets=a,b`：多资产 bench（跨 pipeline/HZB 共享路径的真实消费者）。
    // 主资产照旧 RESOURCE_URL，附加资产从 /nanite/v3/<名>.nanite.json 加载，
    // 实例按下标轮询分配（物种在林丛间交错）。
    const extraNames = (params.get("assets") ?? "")
        .split(",")
        .map(name => name.trim())
        .filter(Boolean);
    const tree = await loader.load(RESOURCE_URL);
    const trees = [tree];
    const treeLabels = [RESOURCE_URL.split("/").pop()?.replace(/\.nanite\.json$/, "") ?? "primary"];
    for (const name of extraNames) {
        const extra = await loader.load(`/nanite/v3/${name}.nanite.json`);
        trees.push(extra);
        treeLabels.push(name);
    }
    // `?blend=1`：叶材质改成 BLEND（运行时验证台架——软光栅透明回退路径。
    // 必须在首帧渲染前改：resolve/批处理材质都按 meta.alphaMode 一次性构建）
    if (params.get("blend") === "1") {
        for (const t of trees) {
            for (const mat of t.asset.meta.materials) {
                mat.alphaMode = "BLEND";
            }
        }
    }
    // `?sw=1`：软光栅路径（系统+后端首帧惰性创建，与 mem 旋钮同样重试等待）
    if (params.get("sw") === "1") {
        const applySoftware = (): void => {
            const sys = (mapView as unknown as { m_naniteSystem?: { rasterizer: "hardware" | "software" } }).m_naniteSystem;
            if (sys) {
                sys.rasterizer = "software";
            } else {
                setTimeout(applySoftware, 200);
            }
        };
        applySoftware();
    }
    const boundsMin = tree.asset.meta.boundsMin;
    const boundsMax = tree.asset.meta.boundsMax;
    const size = new Vector3(
        boundsMax[0] - boundsMin[0],
        boundsMax[1] - boundsMin[1],
        boundsMax[2] - boundsMin[2]
    );

    // Random clumps: cluster centres inside FOREST_RADIUS, triangular jitter
    // within each clump so the forest reads as patches with clearings.
    const centres: Array<{ x: number; y: number; spread: number }> = [];
    for (let i = 0; i < FOREST_CLUSTERS; i++) {
        const angle = Math.random() * Math.PI * 2;
        const radius = Math.sqrt(Math.random()) * FOREST_RADIUS;
        centres.push({
            x: Math.cos(angle) * radius,
            y: Math.sin(angle) * radius,
            spread: 28 + Math.random() * 27
        });
    }

    // `?count=N`（≤8）：最小确定性还原——N 棵排成固定间距的横排（无随机
    // 旋转/缩放/抖动），用于 1 棵 vs N 棵同机位对比 LOD 行为。
    const countRaw = new URLSearchParams(window.location.search).get("count");
    const minimalCount = countRaw ? Number.parseInt(countRaw, 10) : NaN;
    const minimal = Number.isFinite(minimalCount) && minimalCount > 0 && minimalCount <= 8;
    const spawnCount = minimal ? minimalCount : FOREST_COUNT;

    // One tangent frame at the anchor; instances live in its local Z-up space.
    const group = new Group() as unknown as MapAnchor;
    const upDir = ellipsoidProjection
        .projectPoint(new GeoCoordinates(ANCHOR.lat, ANCHOR.lng, ANCHOR.alt), new Vector3())
        .normalize();
    group.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), upDir);
    group.anchor = new GeoCoordinates(ANCHOR.lat, ANCHOR.lng, ANCHOR.alt);
    mapView.mapAnchors.add(group);

    for (let i = 0; i < spawnCount; i++) {
        const centre = centres[i % centres.length];
        // 多资产：按下标轮询分配物种（0 号恒为主资产）；单资产时退化为原行为
        const src = trees[i % trees.length];
        const instance = i === 0 ? tree : src.instantiate();
        if (minimal) {
            // 确定性横排：间距 9m，朝向 0，等比 1——只留下"树的数量"这一个变量
            instance.position.set((i - (spawnCount - 1) / 2) * 9, -60, 0);
        } else if (i === 0) {
            // 0 号实例钉到林缘对照位（?src=1 时与源树成一条东西向对照线）
            instance.position.set(SOURCE_PAIR_X, -44, 0);
        } else {
            instance.position.set(
                centre.x + (Math.random() + Math.random() - 1) * centre.spread,
                centre.y + (Math.random() + Math.random() - 1) * centre.spread,
                0
            );
            instance.rotation.z = Math.random() * Math.PI * 2;
            instance.scale.setScalar(0.8 + Math.random() * 0.45);
        }
        group.add(instance);
    }

    // `?src=1`：原始 GLB 对照树（引擎 glTF 管线，Y-up 自动转正），原尺寸
    // 无旋转，与 0 号 nanite 实例（x=-120,y=-44）排成东西向对照线——
    // 同锚点同光照，直接 A/B 形体与细节差异。
    if (new URLSearchParams(window.location.search).get("src") === "1") {
        try {
            const { loadGLTF, GLTFLoader, createThreeSceneFromGLTF, postProcessGLTF } =
                await import("@flywave/flywave.gl");
            const gltf = await loadGLTF("/nanite/hornbeam_field02.glb", GLTFLoader);
            const { scene: sourceTree } = createThreeSceneFromGLTF(postProcessGLTF(gltf));
            for (const dx of [-22, -44]) {
                const clone = sourceTree.clone(true);
                clone.position.set(SOURCE_PAIR_X + dx, -44, 0);
                group.add(clone);
            }
        } catch (error) {
            console.error("source tree load failed", error);
        }
    }

    // The engine renders on demand: keep requesting frames so base tiles and
    // Nanite page streaming keep progressing while the test is open.
    // `?mem=N`：页内存预算（MB，0 = 不限）——淘汰管理器的可见可调旋钮。
    const memParam = Number.parseFloat(new URLSearchParams(window.location.search).get("mem") ?? "");
    if (Number.isFinite(memParam) && memParam >= 0) {
        const applyBudget = (): void => {
            const sys = (mapView as unknown as { m_naniteSystem?: { pageByteBudget: number } }).m_naniteSystem;
            if (sys) {
                sys.pageByteBudget = memParam * 1024 * 1024;
            } else {
                setTimeout(applyBudget, 200);
            }
        };
        applyBudget();
    }
    const tick = (): void => {
        // Schedule first: a throwing update must not kill the loop (that made
        // the tree flash once and then the canvas went black).
        requestAnimationFrame(tick);
        try {
            mapView.update();
        } catch (error) {
            console.error("nanite-test frame failed", error);
        }
    };
    requestAnimationFrame(tick);

    const status = createStatusOverlay();
    const nanite = (mapView as unknown as {
        m_naniteSystem?: {
            errorTargetPx: number;
            rasterizer: "hardware" | "software";
            stats?: {
                liveBytes: number;
                budget: number;
                overBudget: boolean;
                evictedAssets: number;
                evictedPages: number;
                loadedPages: number;
                totalPages: number;
            };
            m_backend?: { stats: { instances: number; visible: number; submitted: number } };
        }
    });
    let errorTargetPx = ERROR_TARGET_FROM_URL;
    // 只在系统首次可用与按键变化时应用——不每帧强刷（否则外部/自动化设值会被覆盖）
    let errorTargetApplied = false;
    const applyErrorTarget = (): void => {
        if (nanite.m_naniteSystem && !errorTargetApplied) {
            errorTargetApplied = true;
            nanite.m_naniteSystem.errorTargetPx = errorTargetPx;
        }
    };
    window.addEventListener("keydown", (event) => {
        if (event.key === "[" || event.key === "]") {
            errorTargetPx = Math.min(8, Math.max(0.25, errorTargetPx + (event.key === "]" ? 0.5 : -0.5)));
            errorTargetApplied = false;
            applyErrorTarget();
            event.preventDefault();
        }
    });
    const updateStatus = (): void => {
        applyErrorTarget();
        const meta = tree.asset.meta;
        const sys = nanite.m_naniteSystem;
        const backend = sys?.m_backend;
        const pageErrors = (window as unknown as { __pageErrors: string[] }).__pageErrors;
        const errorLine = pageErrors.length > 0
            ? `⚠ errors ${pageErrors.length}（最新: ${pageErrors[pageErrors.length - 1].slice(0, 120)}）`
            : "errors 0";
        const st = sys?.stats;
        const memLine = st && st.budget > 0
            ? `mem ${((st.liveBytes / 1048576) || 0).toFixed(1)}/${(st.budget / 1048576).toFixed(0)}MB${st.overBudget ? " ⚠超限" : ""} · 淘汰 ${st.evictedAssets} 资产 / ${st.evictedPages} 页 · 页 ${st.loadedPages}/${st.totalPages}`
            : `mem 无预算 · 页 ${st ? st.loadedPages : "?"}/${st ? st.totalPages : "?"}`;
        // 多资产：逐资产页数（流式进度对账）
        const perAssetPages = trees
            .map((t, i) => `${treeLabels[i]} ${t.asset.loadedPages}/${t.asset.totalPages}`)
            .join(" · ");
        status.textContent = [
            `Nanite ${RESOURCE_URL.split("/").pop()}: ${meta.clusters} clusters / ${(meta.indexCount / 3).toFixed(0)} tris`,
            `pages ${perAssetPages}`,
            `textures ${meta.textures.length} / instances ${group.children.length}`,
            `bounds ${size.x.toFixed(1)} x ${size.y.toFixed(1)} x ${size.z.toFixed(1)} m`,
            `err ${sys ? sys.errorTargetPx : errorTargetPx}px ( [ / ] 调节 ) · mode ${sys ? sys.rasterizer : "?"} · drawn ${backend ? backend.stats.submitted : "?"} instances`,
            memLine,
            errorLine
        ].join("\n");
        requestAnimationFrame(updateStatus);
    };
    updateStatus();

    // `?red=1`：批处理段换纯红基础节点材质（隔离 FlywaveStandard 材质层的二分开关）
    if (new URLSearchParams(window.location.search).get("red") === "1") {
        void (async () => {
            const { MeshBasicNodeMaterial } = await import("three/webgpu");
            const wait = () => new Promise(r => setTimeout(r, 300));
            for (let i = 0; i < 40; i++) {
                await wait();
                const asset = tree.asset;
                const sys = (mapView as unknown as {
                    m_naniteSystem?: {
                        m_backend?: {
                            m_batched?: WeakMap<object, Array<{ segments: { material: unknown }[] }>>;
                        };
                    };
                }).m_naniteSystem;
                const batched = sys?.m_backend?.m_batched.get(asset);
                if (!batched) continue;
                let hit = false;
                {
                    for (const chunk of batched) {
                        for (const seg of chunk.segments) {
                            const prev = seg.material as unknown as {
                                positionNode?: unknown;
                                normalNode?: unknown;
                                uvNode?: unknown;
                            };
                            const red = new MeshBasicNodeMaterial() as unknown as {
                                name: string;
                                positionNode?: unknown;
                                normalNode?: unknown;
                                uvNode?: unknown;
                            };
                            red.name = "nanite-red-probe";
                            red.positionNode = prev.positionNode;
                            red.normalNode = prev.normalNode;
                            red.uvNode = prev.uvNode;
                            seg.material = red;
                            hit = true;
                        }
                    }
                }
                if (hit) break;
            }
        })();
    }

    // `?depthprobe=<v>`：resolve 材质深度输出替换为常数——深度 convention 的
    // 消元诊断（0.9/0.1 两点可判定深度缓冲方向与地形深度区间）
    const depthProbe = params.get("depthprobe");
    if (depthProbe !== null) {
        void (async () => {
            const { float } = await import("three/tsl");
            const wait = () => new Promise(r => setTimeout(r, 300));
            for (let i = 0; i < 60; i++) {
                await wait();
                const sys = (mapView as unknown as {
                    m_naniteSystem?: {
                        m_backend?: { m_rasterList?: Array<{ resolveMeshes: Mesh[] }> };
                    };
                }).m_naniteSystem;
                const rasters = sys?.m_backend?.m_rasterList;
                if (!rasters || rasters.length === 0) {
                    continue;
                }
                const v = float(parseFloat(depthProbe));
                let n = 0;
                for (const r of rasters) {
                    for (const mesh of r.resolveMeshes) {
                        const mat = mesh.material as unknown as {
                            depthNode?: unknown;
                            depthTest: boolean;
                            needsUpdate: boolean;
                        };
                        mat.depthNode = v;
                        mat.depthTest = true;
                        mat.needsUpdate = true;
                        n++;
                    }
                }
                if (n > 0) {
                    console.info(`depthprobe=${depthProbe} applied to ${n} resolve materials`);
                    return;
                }
            }
        })();
    }
    // `?resolveflat=1`：resolve colorNode 换纯红（去掉 payload/Discard 依赖）——
    // 隔离 depthNode 的 storage 读取是否在深度输出路径生效（红树现形=读取正常）
    if (params.get("resolveflat") === "1") {
        void (async () => {
            const { vec4 } = await import("three/tsl");
            const wait = () => new Promise(r => setTimeout(r, 300));
            for (let i = 0; i < 60; i++) {
                await wait();
                const sys = (mapView as unknown as {
                    m_naniteSystem?: {
                        m_backend?: { m_rasterList?: Array<{ resolveMeshes: Mesh[] }> };
                    };
                }).m_naniteSystem;
                const rasters = sys?.m_backend?.m_rasterList;
                if (!rasters || rasters.length === 0) {
                    continue;
                }
                let n = 0;
                for (const r of rasters) {
                    for (const mesh of r.resolveMeshes) {
                        const mat = mesh.material as unknown as {
                            colorNode?: unknown;
                            needsUpdate: boolean;
                        };
                        mat.colorNode = vec4(1, 0, 0, 1);
                        mat.needsUpdate = true;
                        n++;
                    }
                }
                if (n > 0) {
                    console.info(`resolveflat applied to ${n} resolve materials`);
                    return;
                }
            }
        })();
    }

    Object.assign(window, { naniteTest: { mapView, loader, tree, group } });
}

void main().catch((error: unknown) => {
    console.error("nanite-test failed", error);
    const status = document.createElement("div");
    status.style.cssText =
        "position:absolute;top:8px;left:8px;z-index:10;color:#f88;font:12px monospace;background:rgba(0,0,0,.8);padding:8px";
    status.textContent = `nanite-test failed: ${String(error)}`;
    document.body.appendChild(status);
});
