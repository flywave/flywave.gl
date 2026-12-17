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
    setNaniteDebugFlags,
    unpackVisibleClusterWords,
    type NaniteWpoDefinition
} from "@flywave/flywave.gl";
import {
    BoxGeometry,
    Group,
    Matrix4,
    Mesh,
    MeshStandardNodeMaterial,
    PlaneGeometry,
    Quaternion,
    Vector3,
    type DirectionalLight,
    type StorageBufferAttribute
} from "three/webgpu";
import { cos, float, normalize, select, sin, uint, vec3 } from "three/tsl";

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

/** Resource URL override: `?url=/nanite/truck.nanite` for a smoke test. */
/** 误差目标（像素）：`?err=2` 起始，运行中 [ / ] 键 ±0.5 实时调——直接换算成割集三角形预算 */
/**
 * 默认 2.5px（2026-12-04 在基准场景实测选定：用户钉定机位 + forest-layout 快照，
 * 引擎 heading 路径转 12°/s，相机转动时的帧率）：
 *   err 1px 28.3fps（35.3ms）/ 1.5px 36.0fps（27.8ms）/ 2px 51.6fps（19.4ms）
 *   / 2.5px 59.6fps / 3px 60.0fps；静止 ≥59fps。
 * 消融证明转向时这几十毫秒全是"把约 300 万个三角形光栅化"本身（关软光栅内核→
 * 60fps；隐藏 nanite→仍 28.7fps；纯硬件→26.4fps），割集/HZB 不是瓶颈。
 * 误差目标是 Nanite 的质量旋钮（UE MaxPixelError 同义），也是相机移动掉帧的直接
 * 杠杆；`?err=` 与 [ / ] 键可随时调回 1px 做画质对照。
 */
const ERROR_TARGET_FROM_URL = (() => {
    const raw = new URLSearchParams(window.location.search).get("err");
    const value = raw ? Number.parseFloat(raw) : 2.5;
    return Number.isFinite(value) && value > 0 ? value : 2.5;
})();

const RESOURCE_URL =
    new URLSearchParams(window.location.search).get("url") ?? "/nanite/hornbeam.nanite";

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
                `${tag}: ${args
                    .map(a => String(a))
                    .join(" ")
                    .slice(0, 400)}`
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
    window.addEventListener("error", ev => push("onerror", [ev.message ?? ev.error ?? ev]));
    window.addEventListener("unhandledrejection", ev =>
        push("rejection", [ev.reason instanceof Error ? ev.reason.stack : ev.reason])
    );
    // Minimal structural typing: @webgpu/types is not a dependency of examples.
    const gpu = (
        navigator as unknown as {
            gpu?: {
                requestAdapter(): Promise<{
                    requestDevice(): Promise<{
                        addEventListener(type: string, listener: (ev: unknown) => void): void;
                    }>;
                } | null>;
            };
        }
    ).gpu;
    gpu?.requestAdapter().then(adapter =>
        adapter
            ?.requestDevice()
            .then(device =>
                device.addEventListener("uncapturederror", ev =>
                    push("gpu", [(ev as unknown as { error: unknown }).error])
                )
            )
    );
}

async function main(): Promise<void> {
    const params = new URLSearchParams(window.location.search);
    // ?solo=1：单树标定台（机位写死；声明须在 createExampleMap 之前）
    const solo = params.get("solo") === "1";
    // ?shadowtest=1：单树 + 一块水平地面 + 强制开阴影——检查树投到地面的影子
    // （Nanite 链的投射/接收；放在默认机位对着的双盒位置旁，避免再调机位）
    const shadowtest = params.get("shadowtest") === "1";
    // ?planar=1：平面（mercator）投影台架——同一套 Nanite 场景换平面投影，
    // 检查割集/RTE/锚点/阴影/后处理在无曲率世界上是否出问题。
    const planar = params.get("planar") === "1";
    // ?themenanite=1：验证 theme.nanite 接线（主题注入 err5/纯软/阈值64/bias3/遮挡关，
    // 页面自身的旋钮写入全部让位；系统就绪 1.5s 后再 patchTheme 把 err 改 7 —— 状态栏
    // 最终应显示 "err 7px · mode software · 阴影 LOD bias 3"，且 sharedCut.occlusionActive=false）
    const themenanite = params.get("themenanite") === "1";
    // 抗锯齿模式（?aa=fsr|smaa|taa|none）。fsr 是引擎默认（场景 pass 低于显示
    // 分辨率渲染再时域重建）；?fsrr=1..3 固定上采样比（动态分辨率关闭时生效，
    // 默认 1.5）、?fsrdyn=0 关闭 UE 动态分辨率启发式（默认开）。smaa/taa/none
    // 为对照项。
    const aaParam = params.get("aa");
    const aaRatio = Number.parseFloat(params.get("fsrr") ?? "");
    const aaDynamic = params.get("fsrdyn") !== "0";
    // r.Nanite.ViewMeshLODBias（UE 5.8.4，DeferredShadingRenderer.cpp:1636-1647）：时域
    // 上采样主视图的误差目标补偿，引擎默认 Enable=1/Offset=0/Min=-2（与 UE 一致，默认就
    // 补偿：0.5 档目标 ×0.5，使显示空间误差与渲染比例无关）。A/B 开关：?lodbias=0 关闭
    // 补偿、?lodoffset=<float> 整体偏置（>0 变粗）、?lodmin=<float> 改钳制。
    const lodOffsetRaw = Number.parseFloat(params.get("lodoffset") ?? "");
    const lodMinRaw = Number.parseFloat(params.get("lodmin") ?? "");
    const lodBiasDisabled = params.get("lodbias") === "0";
    const lodBiasTheme =
        Number.isFinite(lodOffsetRaw) || Number.isFinite(lodMinRaw) || lodBiasDisabled
            ? {
                  ...(Number.isFinite(lodOffsetRaw) ? { offset: lodOffsetRaw } : {}),
                  ...(Number.isFinite(lodMinRaw) ? { min: lodMinRaw } : {}),
                  ...(lodBiasDisabled ? { enable: false } : {})
              }
            : undefined;
    const aaPostEffects =
        aaParam === "none"
            ? { antialiasing: "none" as const }
            : aaParam === "taa"
            ? { antialiasing: "taa" as const }
            : aaParam === "smaa"
            ? { antialiasing: "smaa" as const }
            : {
                  antialiasing: "fsr" as const,
                  fsr: {
                      ratio: Number.isFinite(aaRatio) ? Math.min(3, Math.max(1, aaRatio)) : 1.5,
                      dynamicResolution: { enabled: aaDynamic }
                  }
              };
    /**
     * 用户人工摆定的冠内近景固定机位（2026-12-04，12m 冠层内部视角）：
     * 直接写死【相机世界矩阵】（列主序）——控件滚轮缩放在低帧下与引擎 lookAt
     * 状态漂移（zoomLevel 读数停在 74m 而实际相机已在 12m），lookAt 参数
     * 复现不了该位姿。矩阵钉死：引擎 RTE 相机每帧 copy 渲染相机，割集与
     * resolve 均跟随该位姿。
     */
    const SOLO_CAMERA_MATRIX = [
        0.6122817087140362, 0.716125384922694, -0.3350754276928458, 0, -0.7102930145119098,
        0.6843638257322879, 0.16471183189027602, 0, 0.34726782561850456, 0.13715169374962163,
        0.9276823110266822, 0, -2822186.190923135, 4215675.806751822, 3852802.8337094667, 1
    ];
    // 诊断开关（消元测试）：?nohzb=1 跳过 HZB 重建、?nooccl=1 整体关闭遮挡判定、?nopc=1 跳过像素中心剔除（A/B 对拍的参照）、
    // ?viz=flat|uv|mip|tex|norm 软光栅 resolve 颜色探针
    {
        const viz = params.get("viz");
        setNaniteDebugFlags({
            skipHzb: params.get("nohzb") === "1",
            disableOcclusion: params.get("nooccl") === "1",
            skipPixelCenter: params.get("nopc") === "1",
            resolveViz:
                viz === "flat" || viz === "uv" || viz === "mip" || viz === "tex" || viz === "norm"
                    ? viz
                    : "off"
        });
    }
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const { mapView, controls } = await createExampleMap(canvas, {
        // Globe-projected base map + atmosphere (same baseline as the other
        // 3D benches); the flat tilezen theme renders nothing on the globe.
        // ?planar=1 换平面投影时必须换平面主题（globe 主题在 mercator 下同样
        // 渲染不出底图；两者是配对的）。
        projection: planar ? "mercator" : "globe",
        themeObject: {
            extends: planar ? "resources/tilezen_base.json" : "resources/tilezen_base_globe.json",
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
            // antialiasing 由 ?aa= 切换，默认 smaa（无历史 = 无拖影）。taa 于
            // 2026-12-04 按用户裁定退出默认（拖影严重），仅 ?aa=taa 显式开启；
            // ?aa=none 全关；?aa=fsr|smaa|taa 选抗锯齿（fsr 为默认，见上面的 aaPostEffects）。
            postEffects: aaPostEffects,
            // 阴影开关必须落主题：主题异步加载完成时 updateTheme 会用主题的
            // enableShadows 重置 MapView.shadowsEnabled（仅 MapViewOptions 上的
            // 开关会被这次重置抹掉）
            enableShadows: shadowtest || params.get("shadows") === "1",
            // theme.nanite 接线验证（?themenanite=1）：值故意与页面默认（err2.5/混合/bias1）不同，
            // 状态栏读引擎态，能直接看出主题是否生效。无参数时保持 undefined（不改默认渲染输入）
            nanite:
                themenanite || lodBiasTheme !== undefined
                    ? {
                          ...(themenanite
                              ? {
                                    errorTargetPx: 5,
                                    rasterizer: "software" as const,
                                    hardwareRasterEdgePx: 64,
                                    shadowLodBias: 3,
                                    occlusion: false
                                }
                              : {}),
                          ...(lodBiasTheme !== undefined ? { viewMeshLodBias: lodBiasTheme } : {})
                      }
                    : undefined
        },
        // 关闭原生 MSAA（配合上面的 SMAA）
        enableNativeWebglAntialias: false,
        // 用户机位（52m 级近景）对应 zoom ≈ 21.46，引擎默认 maxZoomLevel = 20 会把
        // zoomLevel 钳在 20——保存/还原视角时用 zoomLevel 会退到 117m。按 design-core
        // 的保存口径（target + zoomLevel + tilt + heading 一次 lookAt 还原）必须放开上限。
        maxZoomLevel: 24,
        lookAt: shadowtest
            ? {
                  // 阴影测试专用机位：锚点原点的一棵树 + 地面，斜俯视同时看到树和影子。
                  // `?shadowdist=N`：小树（如 3m 的 linden）用近距，缺省 60m 框 16m 的 hornbeam。
                  target: { lat: ANCHOR.lat, lng: ANCHOR.lng, alt: 0 },
                  distance: Number.parseFloat(params.get("shadowdist") ?? "") || 60,
                  tilt: 55,
                  heading: 135
              }
            : solo
            ? params.get("at") === "origin"
                ? {
                      // `?at=origin`：锚点原点近景（小树调试；配合 nopin 跳过钉死矩阵）
                      target: { lat: ANCHOR.lat, lng: ANCHOR.lng, alt: 0 },
                      distance: 10,
                      tilt: 60,
                      heading: 155
                  }
                : {
                      // 单树标定机位（用户人工摆定，引擎态写死）
                      target: { lat: 37.400305177426915, lng: 123.80044978896997, alt: 0 },
                      zoomLevel: 20,
                      tilt: 60.13346745224822,
                      heading: 155.1179671034464
                  }
            : planar
            ? {
                  // 平面（mercator）默认机位：直接框住锚点森林。球面那套默认机位
                  // （target 在锚点外 219m、distance 99m）在平面语义下相机高度只有
                  // 99·cos59.8°≈50m、视线俯角 30°，森林整个落在视锥外 → 割集
                  // visible=0。同一个 lookAt 状态在球面/平面得到的世界机位不同
                  // （球面 tilt 在目标切空间度量），平面模式需要自己的目标点。
                  target: { lat: ANCHOR.lat, lng: ANCHOR.lng, alt: 0 },
                  distance: 260,
                  tilt: 55,
                  heading: -145
              }
            : params.get("pose") === "far"
            ? {
                  // `?pose=far`：306m 正射机位，供远近两档对照（保持原值）。
                  target: { lat: 37.39997834399809, lng: 123.79982434119637, alt: 0 },
                  zoomLevel: 19.94759881914659,
                  tilt: 0,
                  heading: 175.57598042150448
              }
            : {
                  // 用户当前机位（50m / Tilt 59.8° / Hdg −145.1°）。
                  // 读取口径同 flywave-map-viewer useCameraState / design-core
                  // getVisualizationConfig：target = mapView.target（lng/lat/alt）+ zoomLevel/tilt/heading
                  // + distance = mapView.targetDistance；
                  // 还原口径同 design-core _applyMapViewConfig：一次 lookAt({ target, distance, tilt, heading })。
                  //
                  // 本场景视线中心常命中树冠（本次 target alt=13.14），lookAt 会把非地面 target
                  // **垂直投影到地面**再按 distance 放相机（实测机位下沉 14m）。所以默认值存的是
                  // 视线与椭球面的地面交点（alt=0）+ 相机到该点的 distance；distance 优先于
                  // zoomLevel（lookAtImpl 中 params.zoomLevel 存在时会覆盖 distance），故不写 zoomLevel。
                  target: { lat: 37.39933003854496, lng: 123.80152738600984, alt: 0 },
                  distance: 99.08335521702307,
                  tilt: 59.77064910650686,
                  heading: -145.12389964235211
              }
    });
    logExampleInfo("nanite-test", mapView);

    // `?fog=0`：关掉主题雾（诊断远处植被被雾色洗白；与 Nanite 资产无关）。
    if (params.get("fog") === "0") {
        mapView.fog.enabled = false;
    }

    // 非 solo 默认机位由上面 createExampleMap 的 lookAt 一次性设定（design-core 口径：
    // target + zoomLevel + tilt + heading 一次提交；不要再叠加世界矩阵覆盖——矩阵只改相机、
    // 不改引擎的 lookAt 状态，页面加载后的状态过渡会把机位慢慢拉走）。
    // `?pose=far` = 306m 正射机位（上面的 lookAt 参数），供远近两档对照。

    // ?solo=1：钉死用户标定的相机世界矩阵（不依赖 lookAt 状态机——低帧下
    // 控件/状态漂移会让 lookAt 参数复现不出该位姿）。矩阵钉死后禁矩阵自动
    // 更新并禁画布输入；引擎 RTE 相机每帧 copy 渲染相机 → 割集跟随。
    if (solo && !planar && params.get("nopin") !== "1") {
        const cam = mapView.camera;
        cam.matrixAutoUpdate = false;
        cam.matrix.fromArray(SOLO_CAMERA_MATRIX);
        cam.matrix.decompose(cam.position, cam.quaternion, cam.scale);
        cam.updateMatrixWorld(true);
        mapView.renderer.domElement.style.pointerEvents = "none";
    } else if (solo && planar) {
        // SOLO_CAMERA_MATRIX 是 ECEF 世界的绝对位姿，平面投影下没有意义。
        console.warn("[nanite-test] ?solo=1 与 ?planar=1 不兼容（ECEF 相机矩阵），已忽略钉死机位");
    }

    // three 渲染器自建 GPU device：把 uncapturederror 钩到真设备上（adapter 级
    // 的 requestDevice 是另一个 device，钩不到渲染器的错误）
    {
        const device =
            (
                mapView.renderer as unknown as {
                    backend?: { device?: EventTarget };
                }
            ).backend?.device ?? null;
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
    // 主资产照旧 RESOURCE_URL，附加资产从 /nanite/v3/<名>.nanite 加载（单文件 v1 容器），
    // 实例按下标轮询分配（物种在林丛间交错）。
    const extraNames = (params.get("assets") ?? "")
        .split(",")
        .map(name => name.trim())
        .filter(Boolean);
    const tree = await loader.load(RESOURCE_URL);
    const trees = [tree];
    const treeLabels = [
        RESOURCE_URL.split("/")
            .pop()
            ?.replace(/\.nanite(?:\.json)?$/, "") ?? "primary"
    ];
    for (const name of extraNames) {
        const extra = await loader.load(`/nanite/v3/${name}.nanite`);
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
    // `?sw=1`：软光栅路径（系统+后端首帧惰性创建，与 mem 旋钮同样重试等待）。
    // `?vis32=1`：强制可见性缓冲走"两遍 32 位回退"写入（depth 遍 → payload 遍），
    // 即不暴露 atomic-vec2u-min-max 的浏览器走的那条路径——不用换浏览器就能验证回退路径。
    if (params.get("vis32") === "1") {
        (
            mapView as unknown as {
                m_naniteSystem?: { m_backend?: { m_fusedOverride: boolean | null } };
            }
        ).m_naniteSystem!.m_backend!.m_fusedOverride = false;
    }
    // `?hwedge=N`：硬件路由阈值覆盖——默认即 NaniteSoftwareRaster.DEFAULT_HW_EDGE_PX
    // （2026-12-04 起为 8）；A/B 与弱机器调档用，0 = 纯软件（大三角形全走软光栅）
    const hwEdgeParam = Number.parseFloat(params.get("hwedge") ?? "");
    const hwEdge = Number.isFinite(hwEdgeParam) ? hwEdgeParam : null;
    if ((params.get("sw") === "1" || hwEdge !== null) && !themenanite) {
        const applySoftware = (): void => {
            const sys = (
                mapView as unknown as {
                    m_naniteSystem?: {
                        rasterizer: "hardware" | "software";
                        hardwareRasterEdgePx: number;
                    };
                }
            ).m_naniteSystem;
            if (sys) {
                if (params.get("sw") === "1") sys.rasterizer = "software";
                if (hwEdge !== null) sys.hardwareRasterEdgePx = hwEdge;
            } else {
                setTimeout(applySoftware, 200);
            }
        };
        applySoftware();
    }
    // `?shadowbias=<float>`：r.Shadow.NaniteLODBias（UE 默认 1.0；0 = 全细节，>0 = 降细节）——
    // 阴影视图的目标屏幕误差 = 主视图目标 × 2^bias。N / M 键在档位间切换（见调试台）。
    const shadowBiasSteps = [0, 0.5, 1, 1.5, 2, 3];
    const shadowBiasParam = Number.parseFloat(params.get("shadowbias") ?? "");
    let shadowBiasIndex = Number.isFinite(shadowBiasParam)
        ? shadowBiasSteps.findIndex(step => Math.abs(step - shadowBiasParam) < 1e-6)
        : 2;
    if (shadowBiasIndex < 0) {
        // 不在档位表上的取值也生效（任意非负实数都是合法 bias）
        (
            mapView as unknown as { m_naniteSystem?: { shadowLodBias?: number } }
        ).m_naniteSystem!.shadowLodBias = shadowBiasParam;
        shadowBiasIndex = 2;
    }
    const applyShadowBias = (): void => {
        const sys = (
            mapView as unknown as {
                m_naniteSystem?: { shadowLodBias?: number };
            }
        ).m_naniteSystem;
        if (sys) {
            sys.shadowLodBias = shadowBiasSteps[shadowBiasIndex];
        } else {
            setTimeout(applyShadowBias, 200);
        }
    };
    applyShadowBias();
    // ---- 阴影多视图合批（UE FMultiViewDim）：把引擎 CSM 的级联灯交给 nanite——帧首钩子一次
    // 合并剔除全部级联，每钩只做本视图的光栅/后遍/绘制；不设置 = 旧版逐视图路径。大气系统
    // 可能重建 CSM 节点（换灯/换配置），提供者每帧重查持有灯的 shadowNode.lights。
    // 目前 ?multiview=1 选择启用：三条阴影用例（shadowCut/shadowOcclusion/shadowHzbExact）
    // 的单视图假设（行=实例、按激活槽伪造金字塔）还没适配多视图，默认保持旧路径全绿。
    type CsmHolder = { shadow?: { shadowNode?: { lights?: DirectionalLight[] } } };
    let csmHolder: CsmHolder | null = null;
    const resolveCsmHolder = (): void => {
        csmHolder = null;
        mapView.scene.traverse(((object: CsmHolder) => {
            const lights = object.shadow?.shadowNode?.lights;
            if (Array.isArray(lights) && lights.length > 0 && csmHolder === null) {
                csmHolder = object;
            }
        }) as never);
    };
    const wireShadowViews = (): void => {
        if (new URLSearchParams(window.location.search).get("multiview") !== "1") {
            return; // 选择启用：默认旧版逐视图路径（见上注释）
        }
        const sys = (
            mapView as unknown as {
                m_naniteSystem?: { setShadowViewsProvider?: (p: unknown) => void };
            }
        ).m_naniteSystem;
        if (!sys?.setShadowViewsProvider) {
            setTimeout(wireShadowViews, 200);
            return;
        }
        // ?mvviews=N：合并剔除只用前 N 个级联（多视图诊断旋钮；缺省 = 全部级联）
        const mvViews = Number.parseInt(
            new URLSearchParams(window.location.search).get("mvviews") ?? "",
            10
        );
        const limitViews = (lights: DirectionalLight[]): DirectionalLight[] =>
            Number.isFinite(mvViews) && mvViews >= 1 ? lights.slice(0, mvViews) : lights;
        sys.setShadowViewsProvider(() => {
            const lights = csmHolder?.shadow?.shadowNode?.lights;
            if (Array.isArray(lights) && lights.length > 0) {
                return limitViews(lights);
            }
            resolveCsmHolder();
            return limitViews(csmHolder?.shadow?.shadowNode?.lights ?? []);
        });
    };
    wireShadowViews();
    // `?shnbias=<米>` / `?shbias=<深度>`：阴影【查找】偏置（three LightShadow.normalBias / bias，
    // 逐级联生效；不传 = 引擎 CSM 的默认值 normalBias 0.02 / bias 0）。Nanite 的叶卡在低太阳角下
    // 斜面自遮挡严重（零/小偏置时整片树冠发暗，三条光栅路径都如此），对拍/观感用 ; / ' 键调档。
    const shadowNormalBiasSteps = [0.02, 0.1, 0.2, 0.35, 0.5, 1.0, 2.0];
    const shadowNbParam = Number.parseFloat(params.get("shnbias") ?? "");
    let shadowNormalBias = Number.isFinite(shadowNbParam) ? shadowNbParam : null;
    const shadowDepthBiasParam = Number.parseFloat(params.get("shbias") ?? "");
    let shadowDepthBias = Number.isFinite(shadowDepthBiasParam) ? shadowDepthBiasParam : null;
    const applyShadowLookupBias = (): void => {
        if (shadowNormalBias === null && shadowDepthBias === null) return;
        type ShadowHolder = { shadow?: { camera?: unknown; normalBias?: number; bias?: number } };
        mapView.scene.traverse(((object: ShadowHolder) => {
            const shadow = object.shadow;
            if (!shadow || !shadow.camera) return;
            if (shadowNormalBias !== null && shadow.normalBias !== shadowNormalBias) {
                shadow.normalBias = shadowNormalBias;
            }
            if (shadowDepthBias !== null && shadow.bias !== shadowDepthBias) {
                shadow.bias = shadowDepthBias;
            }
        }) as never);
    };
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
    // ?solo=1：单树标定台——与 ?count=1 同一棵树（0 号在 (0,-60)），机位写死
    // （用户 2026-12-03 人工摆定的冠层近景视角，软/硬路径 A/B 固定基准位）
    const minimal =
        solo ||
        shadowtest ||
        (Number.isFinite(minimalCount) && minimalCount > 0 && minimalCount <= 8);
    const spawnCount = shadowtest ? 1 : minimal ? (solo ? 1 : minimalCount) : FOREST_COUNT;
    // WPO 参数（见下方 "WPO" 段）
    const wpoModeRaw = params.get("wpo");
    const wpoMode = wpoModeRaw === "static" || wpoModeRaw === "sway" ? wpoModeRaw : null;
    const wpoAmp = Number.parseFloat(params.get("wpoamp") ?? "") || 2;
    const wpoDist = Number.parseFloat(params.get("wpodist") ?? "") || 0;

    // 基准场景快照（2026-12-04 用户裁定：当前视角即基准）：实例位姿存档随包发布
    // （resources/nanite/forest-layout.json → /nanite/forest-layout.json），默认按
    // 快照还原——随机撒树每次加载都不同，帧率/画面对比随之失去可比性。`?random=1`
    // 退回随机撒树。
    let pinnedInstances: number[][] = [];
    if (!minimal && params.get("random") !== "1") {
        try {
            const response = await fetch("/nanite/forest-layout.json");
            if (response.ok) {
                const snapshot: unknown = await response.json();
                const entries =
                    snapshot && typeof snapshot === "object" && "instances" in snapshot
                        ? (snapshot as { instances?: unknown }).instances
                        : undefined;
                if (Array.isArray(entries)) {
                    for (const entry of entries as unknown[]) {
                        if (!Array.isArray(entry) || entry.length < 7) {
                            continue;
                        }
                        const numbers = (entry as unknown[]).map(value =>
                            typeof value === "number" ? value : Number.NaN
                        );
                        if (numbers.every(Number.isFinite)) {
                            pinnedInstances.push(numbers);
                        }
                    }
                }
            }
        } catch (error) {
            console.warn("nanite-test 基准场景快照加载失败，退回随机撒树", error);
        }
    }

    // One tangent frame at the anchor; instances live in its local Z-up space.
    const group = new Group() as unknown as MapAnchor;
    // 球面：锚点 ECEF 法向即“上”；平面（mercator）：世界 Z 轴本身就是上，
    // 再按 ECEF 法向摆姿态会把整片林子和地面摆成斜的。
    const upDir = planar
        ? new Vector3(0, 0, 1)
        : ellipsoidProjection
              .projectPoint(new GeoCoordinates(ANCHOR.lat, ANCHOR.lng, ANCHOR.alt), new Vector3())
              .normalize();
    group.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), upDir);
    group.anchor = new GeoCoordinates(ANCHOR.lat, ANCHOR.lng, ANCHOR.alt);
    mapView.mapAnchors.add(group);

    // ?box=1：普通模型投影对照——非 Nanite 的常规网格（走 three 原生阴影光栅），验证
    // 相机快速移动时的影子滞后是 Nanite 内容链特有，还是 CSM/采样层共用
    if (params.get("box") === "1") {
        const box = new Mesh(
            new BoxGeometry(10, 10, 10),
            new MeshStandardNodeMaterial({ color: 0xff2222, roughness: 0.6 })
        );
        box.castShadow = true;
        box.receiveShadow = true;
        box.position.set(31.5, -60, 5);
        group.add(box);

        // 第二个普通盒子（蓝色）：盒→盒影子走 three 原生链，与树→盒（Nanite 链）对照
        const box2 = new Mesh(
            new BoxGeometry(10, 10, 10),
            new MeshStandardNodeMaterial({ color: 0x2266ff, roughness: 0.6 })
        );
        box2.castShadow = true;
        box2.receiveShadow = true;
        box2.position.set(43.5, -60, 5);
        group.add(box2);
        // lagprobe：把两个对照盒暴露给沉降测量仪器（红盒=Nanite 链影子接收面，蓝盒=原生链影源）
        (window as unknown as { __lagProbeBoxes?: { red: Mesh; blue: Mesh } }).__lagProbeBoxes = {
            red: box,
            blue: box2
        };
    }

    // ─── 遮挡剔除端到端台架（?occluder=<边长米>）─────────────────────────────
    // 盒子固定放在“上一个机位”的地表点（用户指定坐标），不再取加载时相机视线交点——
    // 否则每次改默认机位，盒子都会重新落在视野正中，掩盖机位变化、让人误以为默认视角没生效。
    // 盒子是普通 three 网格：走原生场景 pass，写入 VRM 的深度纹理；下一帧起 HZB 把它
    // 后面的 Nanite 簇判为遮挡 → 割集与实际绘制的三角形数应大幅下降。A/B 对照：
    //   `await naniteTest.occluder.setVisible(false)`   盒隐藏（基线）
    //   `await naniteTest.occluder.setVisible(true)`    盒显示（HZB 生效）
    //   `await naniteTest.cutReport()`                  逐管线回读绘制簇/三角形数
    //   `?nooccl=1`                                     遮挡判定整体关闭（证明下降来自 HZB）
    let occluderHandle: {
        mesh: Mesh;
        setVisible(visible: boolean): Promise<void>;
    } | null = null;
    {
        const occluderSide = Number.parseFloat(params.get("occluder") ?? "");
        if (Number.isFinite(occluderSide) && occluderSide > 0) {
            // 上一个机位（46m / Tilt 55.9° / Hdg −149.5°）的地表交点，锚点切空间
            const OCCLUDER_AT = { lat: 37.39992807696924, lng: 123.80071414290721 };
            // 地理→锚点局部换算走 mapView.projection（球面=ECEF，平面=mercator
            // 世界坐标），同一段代码两种投影都成立。
            const anchorEcef = mapView.projection.projectPoint(
                new GeoCoordinates(ANCHOR.lat, ANCHOR.lng, ANCHOR.alt),
                new Vector3()
            );
            const anchorInv = group.quaternion.clone().invert();
            const ground = mapView.projection
                .projectPoint(
                    new GeoCoordinates(OCCLUDER_AT.lat, OCCLUDER_AT.lng, 0),
                    new Vector3()
                )
                .sub(anchorEcef)
                .applyQuaternion(anchorInv);
            const box = new Mesh(
                new BoxGeometry(occluderSide, occluderSide, occluderSide),
                new MeshStandardNodeMaterial({ color: 0x9aa4b2, roughness: 0.85 })
            );
            box.name = "nanite-occluder";
            box.castShadow = false;
            box.receiveShadow = false;
            box.position.set(ground.x, ground.y, occluderSide / 2);
            group.add(box);
            const nextFrames = (count: number): Promise<void> =>
                new Promise(resolve => {
                    let left = count;
                    const step = (): void => {
                        if (--left <= 0) resolve();
                        else requestAnimationFrame(step);
                    };
                    requestAnimationFrame(step);
                });
            const occluderPipelines = (): Array<{ invalidateCut(): void }> => {
                const backend = (
                    mapView as unknown as {
                        m_naniteSystem?: {
                            m_backend?: { pipelines?: Array<{ invalidateCut(): void }> };
                        };
                    }
                ).m_naniteSystem?.m_backend;
                return backend?.pipelines ?? [];
            };
            occluderHandle = {
                mesh: box,
                setVisible: async (visible: boolean) => {
                    box.visible = visible;
                    // HZB 消费的是上一帧深度：先等新深度落地，再让静态相机下被
                    // 视图指纹缓存的割重跑，最后等 HZB 与割各推进一帧。
                    await nextFrames(2);
                    for (const pipeline of occluderPipelines()) pipeline.invalidateCut();
                    await nextFrames(2);
                }
            };
        }
    }

    for (let i = 0; i < spawnCount; i++) {
        const centre = centres[i % centres.length];
        // 多资产：按下标轮询分配物种（0 号恒为主资产）；单资产时退化为原行为
        const src = trees[i % trees.length];
        const instance = i === 0 ? tree : src.instantiate();
        if (shadowtest) {
            // 锚点原点：默认机位（50m / Tilt 60° / Hdg −145°）正对锚点，树与地面在视野中心
            instance.position.set(0, 0, 0);
        } else if (minimal) {
            // 确定性横排：间距 9m，朝向 0，等比 1——只留下"树的数量"这一个变量。
            // `?at=origin`：把最小实例放到锚点原点（配合 solo 近景机位复现小树）。
            if (params.get("at") === "origin") {
                instance.position.set(0, 0, 0);
            } else {
                instance.position.set((i - (spawnCount - 1) / 2) * 9, -60, 0);
            }
        } else if (pinnedInstances[i]) {
            // 基准场景快照：位置 / 绕 Z 转角 / 三轴缩放原样还原（含 0 号对照位）
            const [x, y, z, rotationZ, scaleX, scaleY, scaleZ] = pinnedInstances[i];
            instance.position.set(x, y, z);
            instance.rotation.z = rotationZ;
            instance.scale.set(scaleX, scaleY, scaleZ);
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
        // UE IsPrimitiveShown：阴影 pass 只画 bCastShadow 的图元（NaniteInstanceCulling.usf:70）。
        // `?castshadow=0`：Nanite 实例不投射阴影（阴影 A/B 的"关"侧）
        instance.castShadow = params.get("castshadow") !== "0";
        // `?wpo=static|sway`：图元级 WPO 求值开关（UE PRIMITIVE_SCENE_DATA_FLAG_EVALUATE_WORLD_POSITION_OFFSET）
        // 与按距离关闭（InstanceWPODisableDistance，`?wpodist=<米>`，0 = 不关闭）。材质图只挂在主资产上
        // （见下方 setWorldPositionOffset），别的资产的实例开关无意义。
        instance.worldPositionOffset = wpoMode !== null;
        instance.worldPositionOffsetDisableDistance = wpoDist;
        // ?wind=1：windSway 预设（UE GlobalWind 层）图元自动接线——风强/风向走全局风旋钮
        if (params.get("wind") === "1") {
            instance.windSway = { swayMagnitude: 0.3 };
        }
        group.add(instance);
    }

    // ?shadowtest=1：一块水平地面（锚点切空间 z=0，普通网格接收 CSM 阴影），
    // 树在 (31.5,-60)（与 ?box=1 红盒同址），用于检查树→地面的投影是否正确。
    let shadowGround: Mesh | null = null;
    if (shadowtest) {
        shadowGround = new Mesh(
            // 60m 见方：只包住树和影子，避免过大的接收面把 CSM 级联撑粗（树影会糊成实心块）
            new PlaneGeometry(60, 60),
            new MeshStandardNodeMaterial({ color: 0x8f9aa8, roughness: 0.95, metalness: 0 })
        );
        shadowGround.name = "nanite-shadow-ground";
        shadowGround.receiveShadow = true;
        shadowGround.position.set(0, 0, 0);
        group.add(shadowGround);
        tree.receiveShadow = true;
    }
    // ?shadowtest=1&shadowref=1：树旁一个普通网格对照盒——它的影子走 three 原生阴影链，
    // 与 Nanite 树的影子同灯同地，用来区分"Nanite 链影子错"还是"灯光/机位本来如此"。
    let shadowRef: Mesh | null = null;
    if (shadowtest && params.get("shadowref") === "1") {
        shadowRef = new Mesh(
            new BoxGeometry(2, 2, 2),
            new MeshStandardNodeMaterial({ color: 0xff5555, roughness: 0.7, metalness: 0 })
        );
        shadowRef.name = "nanite-shadow-ref";
        shadowRef.castShadow = true;
        shadowRef.receiveShadow = true;
        shadowRef.position.set(12, 0, 1);
        group.add(shadowRef);
    }

    // ─── WPO（UE 材质的 World Position Offset）──────────────────────────────
    // `?wpo=static`：确定性静态位移——沿"相机（RTE 原点）→ 该顶点位移前世界位置"的径向，偶数实例
    //                向外、奇数实例向内，幅度 `?wpoamp=`（米，默认 2）。不依赖时间，GPU 输出可以在
    //                CPU 上逐值复算（wpo 用例的数值对账）；径向对任意机位都垂直穿过最近的视锥面。
    // `?wpo=sway`  ：随时间摆动（观感用）。
    // `?wpodist=<米>`：实例包围盒中心到主相机超过该距离就不再求值 WPO（UE InstanceWPODisableDistance）。
    const wpoOffsetOf = (
        instanceIndex: number,
        world: [number, number, number]
    ): [number, number, number] | null => {
        if (wpoMode !== "static") return null;
        const length = Math.hypot(world[0], world[1], world[2]) || 1;
        const sign = (instanceIndex & 1) === 0 ? 1 : -1;
        const k = (sign * wpoAmp) / length;
        return [world[0] * k, world[1] * k, world[2] * k];
    };
    if (wpoMode !== null) {
        const definition: NaniteWpoDefinition =
            wpoMode === "static"
                ? {
                      offset: ({ positionWorld, instanceIndex }) =>
                          normalize(positionWorld).mul(
                              float(wpoAmp).mul(
                                  select(
                                      instanceIndex.bitAnd(uint(1)).equal(uint(0)),
                                      float(1),
                                      float(-1)
                                  )
                              )
                          ),
                      maxExtent: [wpoAmp, wpoAmp, wpoAmp]
                  }
                : {
                      offset: ({ instanceIndex, time }) => {
                          const phase = time.mul(1.3).add(float(instanceIndex).mul(1.7));
                          return vec3(
                              sin(phase).mul(wpoAmp),
                              0.0,
                              cos(phase.mul(0.7)).mul(wpoAmp * 0.5)
                          );
                      },
                      maxExtent: [wpoAmp, 0, wpoAmp * 0.5]
                  };
        const applyWpo = (): void => {
            const sys = (
                mapView as unknown as {
                    m_naniteSystem?: {
                        setWorldPositionOffset: (asset: unknown, def: NaniteWpoDefinition) => void;
                    };
                }
            ).m_naniteSystem;
            if (sys) {
                sys.setWorldPositionOffset(tree.asset, definition);
            } else {
                setTimeout(applyWpo, 200);
            }
        };
        applyWpo();
    }

    // `?wind=1`：全局风（UE WindDirectionalSource 语义）。`?windstrength=`（0~1）调风强，
    // 强度 0 = 与未参与风动逐像素一致。
    if (params.get("wind") === "1") {
        const windStrength = Number.parseFloat(params.get("windstrength") ?? "1");
        const applyWind = (): void => {
            const sys = (
                mapView as unknown as {
                    m_naniteSystem?: {
                        setWind: (params: {
                            directionDeg?: number;
                            strength?: number;
                            speed?: number;
                        }) => void;
                    };
                }
            ).m_naniteSystem;
            if (sys) {
                sys.setWind({
                    directionDeg: 30,
                    strength: Number.isFinite(windStrength)
                        ? Math.min(Math.max(windStrength, 0), 1)
                        : 1
                });
            } else {
                setTimeout(applyWind, 200);
            }
        };
        applyWind();
    }

    // `?src=1`：原始 GLB 对照树（引擎 glTF 管线，Y-up 自动转正），原尺寸
    // 无旋转。默认与 0 号 nanite 实例（x=-120,y=-44）排成东西向对照线；
    // solo 模式下把对照树放到单树旁侧 2.5m——钉死机位一帧内直接 A/B
    // 软光栅 nanite vs 硬件 glTF 原模型（形体和细节的硬参照）。
    if (new URLSearchParams(window.location.search).get("src") === "1") {
        try {
            const { loadGLTF, GLTFLoader, createThreeSceneFromGLTF, postProcessGLTF } =
                await import("@flywave/flywave.gl");
            // 对照源模型随 nanite 资产切换：truck 资产配 truck 源 GLB
            const srcGlb = RESOURCE_URL.includes("truck")
                ? "/nanite/truck_source.glb"
                : "/nanite/hornbeam_field02.glb";
            const gltf = await loadGLTF(srcGlb, GLTFLoader);
            const { scene: sourceTree } = createThreeSceneFromGLTF(postProcessGLTF(gltf));
            const offsets = solo
                ? [[12, -60]]
                : [
                      [-22, -44],
                      [-44, -44]
                  ];
            for (const [dx, dy] of offsets) {
                const clone = sourceTree.clone(true);
                clone.position.set(solo ? dx : SOURCE_PAIR_X + dx, dy, 0);
                group.add(clone);
            }
        } catch (error) {
            console.error("source tree load failed", error);
        }
    }

    // `?truck=1`：把 Nanite 卡车资产（/nanite/truck.nanite）放进同一场景，
    // 摆在林外空地并把相机对准它们，用来直接看卡车模型的渲染效果。
    // 位置按锚点切空间换算（与遮挡盒同一套换算），实例 z 抬到资产包围盒底面贴地。
    // `?truck=1&pose=` 指定的默认机位会被卡车展示视角覆盖（只影响本模式）。
    if (params.get("truck") === "1") {
        try {
            const truckAsset = await loader.load("/nanite/truck.nanite");
            // 同遮挡盒：走 mapView.projection，球面/平面通用。
            const anchorEcef = mapView.projection.projectPoint(
                new GeoCoordinates(ANCHOR.lat, ANCHOR.lng, ANCHOR.alt),
                new Vector3()
            );
            const lift = -truckAsset.asset.meta.boundsMin[2];
            // 展示视角：目标点 = 锚点局部 (0, -260)（森林半径 ~180m，林外空地）。
            // 先摆好相机，再把三辆沿【相机右方向】排开、车身长轴对齐该方向，
            // 从南侧正视卡车侧面（锚点局部 x/y 不是 ENU，不能直接按局部轴排）。
            const targetLocal = new Vector3(0, -260, 0);
            const targetEcef = targetLocal
                .clone()
                .applyQuaternion(group.quaternion)
                .add(anchorEcef);
            const targetGeo = mapView.projection.unprojectPoint(targetEcef);
            mapView.lookAt({
                target: {
                    latitude: targetGeo.latitude,
                    longitude: targetGeo.longitude,
                    altitude: 0
                },
                distance: 190,
                tilt: 45,
                heading: 0
            });
            mapView.camera.updateMatrixWorld(true);
            const rightLocal = new Vector3(1, 0, 0)
                .applyQuaternion(mapView.camera.quaternion)
                .applyQuaternion(group.quaternion.clone().invert());
            const yaw = Math.atan2(rightLocal.y, rightLocal.x);
            for (const offset of [-24, 0, 24]) {
                const truck = truckAsset.instantiate();
                truck.position.set(
                    targetLocal.x + rightLocal.x * offset,
                    targetLocal.y + rightLocal.y * offset,
                    lift
                );
                truck.rotation.z = yaw;
                truck.castShadow = params.get("shadows") === "1";
                group.add(truck);
            }
            console.info(
                `[nanite-test] truck asset loaded (3 instances) row @ local (0,-260), lift ${lift.toFixed(
                    2
                )}m`
            );
        } catch (error) {
            console.error("truck asset load failed", error);
        }
    }

    // The engine renders on demand: keep requesting frames so base tiles and
    // Nanite page streaming keep progressing while the test is open.
    // `?mem=N`：页内存预算（MB，0 = 不限）——淘汰管理器的可见可调旋钮。
    const memParam = Number.parseFloat(
        new URLSearchParams(window.location.search).get("mem") ?? ""
    );
    if (Number.isFinite(memParam) && memParam >= 0) {
        const applyBudget = (): void => {
            const sys = (mapView as unknown as { m_naniteSystem?: { pageByteBudget: number } })
                .m_naniteSystem;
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

    // ?lagprobe=1 / window.startLagProbe()：阴影滞后沉降测量（临时仪器，不合入）。脚本原地偏航
    // MOTION 帧→急停→SETTLE 帧，每显示帧同任务抓全帧灰度（480 宽），算每屏像素"最后变化帧"
    // 沉降图（"影子反应慢"的客观化：急停后画面还会变多少帧）；急停后仍处暗影的像素按太阳方向
    // 射线归因（穿蓝盒 OBB = three 原生链 / 穿树球 = Nanite 链）→ 分组沉降统计。起始位姿 =
    // LAG_PROBE_MATRIX（内置浏览器用户实测机位写死，重载后原样恢复）。
    /** lagprobe 起始位姿：用户实测机位（37.40087°,123.80062° 32m / Tilt 25.3° / Hdng −118°） */
    const LAG_PROBE_MATRIX = [
        0.6799163033607454, -0.19173274044218908, 0.7078244402991788, 0, 0.3232089534724023,
        0.9447593713332326, -0.05455269885505718, 0, -0.6582423281982993, 0.26585761808120834,
        0.7043035981854322, 0, -2822176.8585773865, 4215683.174166972, 3852834.013799585, 1
    ];
    const startLagProbe = (): void => {
        const win = window as unknown as {
            __pageErrors?: string[];
            __lagProbeBoxes?: { red: Mesh; blue: Mesh };
            __lagResult?: unknown;
            __lagPng?: (index: number) => string | null;
            __lagRunning?: boolean;
        };
        const boxes = win.__lagProbeBoxes ?? null;
        if (!boxes) {
            console.error("lagprobe: boxes missing");
            return;
        }
        if (win.__lagRunning === true) {
            return;
        }
        win.__lagRunning = true;
        // 相机驱动必须走控件 API：引擎渲染相机从控件变换状态派生，直写 camera 对象到不了渲染
        //（两轮实测：写 position/quaternion 全帧能量=0）。setHeading/setTilt = 用户拖拽同源路径。
        const cam = mapView.camera;
        // 起始位姿写死：页面重载/控制器漂移后仪器仍从同一实测机位起测
        cam.matrix.fromArray(LAG_PROBE_MATRIX);
        cam.matrix.decompose(cam.position, cam.quaternion, cam.scale);
        cam.updateMatrixWorld(true);
        const pose0 = { p: cam.position.clone(), q: cam.quaternion.clone() };
        const controlsAny = controls as
            | { setHeading?: (v: number) => void; setTilt?: (v: number) => void }
            | undefined;
        // 用户实测机位的航向/倾角（浮层读数 32m / Tilt 25.3° / Hdng −118.0°）
        const HEADING0 = -118;
        const TILT0 = 25.3;
        controlsAny?.setTilt?.(TILT0);
        controlsAny?.setHeading?.(HEADING0);

        const dom = mapView.renderer.domElement;
        const cw = 480;
        const ch = Math.max(2, Math.round((cw * dom.height) / Math.max(1, dom.width)));
        const off = document.createElement("canvas");
        off.width = cw;
        off.height = ch;
        const octx = off.getContext("2d", { willReadFrequently: true });
        if (!octx) {
            console.error("lagprobe: 2d context failed");
            return;
        }

        const MOTION = 40;
        const SETTLE = 70;
        const DELTA = 6;
        const yawStep = 0.0105; // rad/渲染帧：原地偏航（用户"快速转动相机"）
        const yawUp = cam.position.clone().normalize(); // ECEF 天向 = 偏航轴
        const stepQ = new Quaternion().setFromAxisAngle(yawUp, yawStep);

        type ProbeFrame = { gray: Uint8Array; q: number[]; p: number[]; ts: number };
        const frames: ProbeFrame[] = [];
        const pngs: string[] = [];
        const analyze = (): void => {
            const total = frames.length;
            const stop = MOTION; // 第一帧"最终位姿"内容的下标（急停后位姿不再变）
            // 帧间能量曲线：Σ|Δ|——沉降过程一目了然（应急停后 1-2 帧归零）
            const energy: number[] = [];
            for (let f = 1; f < total; f++) {
                const a = frames[f - 1].gray;
                const b = frames[f].gray;
                let e = 0;
                for (let i = 0; i < b.length; i++) {
                    e += Math.abs(b[i] - a[i]);
                }
                energy.push(e);
            }
            // 实际停稳帧：控件可能有阻尼拖尾——逐帧四元数差找"真正停止运动"的时刻，
            // 沉降统计从真停稳帧起算（否则阻尼运动会污染沉降窗口）
            const qDiff: number[] = [];
            for (let f = 1; f < total; f++) {
                const qa = new Quaternion().fromArray(frames[f - 1].q);
                const qb = new Quaternion().fromArray(frames[f].q);
                qDiff.push(2 * Math.acos(Math.min(1, Math.abs(qa.dot(qb)))));
            }
            let qStop = stop - 1;
            for (let f = stop; f < total; f++) {
                if (qDiff[f - 1] > 1e-4) {
                    qStop = f;
                }
            }
            const stop2 = Math.max(stop, qStop + 1);
            // 每像素最后变化帧（相对真停稳帧 stop2）；-1 = 停稳后从未变
            const lag = new Int16Array(cw * ch).fill(-1);
            for (let f = stop2; f < total; f++) {
                const a = frames[f - 1].gray;
                const b = frames[f].gray;
                for (let i = 0; i < b.length; i++) {
                    if (Math.abs(b[i] - a[i]) > DELTA) {
                        lag[i] = f - stop2;
                    }
                }
            }
            const still = lag.reduce((n, v) => n + (v >= total - 2 - stop2 ? 1 : 0), 0);
            // 运动段能量上限：应为巨值（视野横扫）——若为 0 说明抓帧没跟上呈现节奏
            let motionEnergy = 0;
            for (let f = 1; f < MOTION; f++) {
                motionEnergy = Math.max(motionEnergy, energy[f - 1]);
            }

            // 分析投影：直接用引擎当帧真渲染相机（nanite 后端每帧 copy 用户相机的 RTE 相机）。
            // 自组"位置+四元数"两轮实测都与画面矛盾（截屏证伪），不再猜帧模型
            boxes.red.updateWorldMatrix(true, false);
            boxes.blue.updateWorldMatrix(true, false);
            const finalPose = frames[frames.length - 1];
            const camPos = new Vector3().fromArray(finalPose.p);
            const camQuat = new Quaternion().fromArray(finalPose.q);
            const engineCam =
                (
                    mapView as unknown as {
                        m_naniteSystem?: {
                            m_backend?: {
                                m_mainCamera?: {
                                    projectionMatrix: Matrix4;
                                    matrixWorldInverse: Matrix4;
                                };
                            };
                        };
                    }
                ).m_naniteSystem?.m_backend?.m_mainCamera ?? null;
            const viewInv =
                engineCam !== null
                    ? engineCam.matrixWorldInverse.clone()
                    : new Matrix4().compose(new Vector3(), camQuat, new Vector3(1, 1, 1));
            const projMat =
                engineCam !== null ? engineCam.projectionMatrix.clone() : cam.projectionMatrix;
            const vp = new Matrix4().multiplyMatrices(projMat, viewInv);
            const invVp = vp.clone().invert();
            const project = (world: Vector3): [number, number] => {
                const v = world.clone().applyMatrix4(vp);
                return [(v.x * 0.5 + 0.5) * cw, (0.5 - v.y * 0.5) * ch];
            };
            const ray = (x: number, y: number): { origin: Vector3; dir: Vector3 } => {
                const nx = (x / cw) * 2 - 1;
                const ny = 1 - (y / ch) * 2;
                const p0 = new Vector3(nx, ny, -1).applyMatrix4(invVp);
                const p1 = new Vector3(nx, ny, 1).applyMatrix4(invVp);
                return { origin: p0, dir: p1.sub(p0).normalize() };
            };

            // 红盒屏区 = 8 角投影包围盒
            let minX = 1e9;
            let minY = 1e9;
            let maxX = -1;
            let maxY = -1;
            for (const sx of [-5, 5]) {
                for (const sy of [-5, 5]) {
                    for (const sz of [0, 10]) {
                        const corner = new Vector3(sx, sy, sz).applyMatrix4(boxes.red.matrixWorld);
                        const [x, y] = project(corner);
                        minX = Math.min(minX, x);
                        minY = Math.min(minY, y);
                        maxX = Math.max(maxX, x);
                        maxY = Math.max(maxY, y);
                    }
                }
            }

            // 太阳方向：AtmosphereSystem 把灯 position 当方向向量用（light.position.clone().normalize()）
            const lights: DirectionalLight[] = [];
            mapView.scene.traverse(o => {
                const l = o as DirectionalLight;
                if (l.isDirectionalLight === true) {
                    lights.push(l);
                }
            });
            const sunDir = new Vector3(0, 0, 1);
            if (lights.length > 0) {
                const lp = lights[0].position;
                if (lp.lengthSq() > 1e-6) {
                    sunDir.copy(lp).normalize();
                }
            }
            const treeCenters: Vector3[] = [];
            for (const child of group.children) {
                if (child !== boxes.red && child !== boxes.blue && child.castShadow === true) {
                    child.updateWorldMatrix(true, false);
                    const wp = new Vector3().setFromMatrixPosition(child.matrixWorld);
                    treeCenters.push(wp.clone().add(wp.clone().normalize().multiplyScalar(5)));
                }
            }
            const blueC = new Vector3().setFromMatrixPosition(boxes.blue.matrixWorld);
            const castBy = (surf: Vector3): "tree" | "blue" | null => {
                for (let t = 0.5; t <= 300; t += 0.5) {
                    const px = surf.x + sunDir.x * t;
                    const py = surf.y + sunDir.y * t;
                    const pz = surf.z + sunDir.z * t;
                    const dx = px - blueC.x;
                    const dy = py - blueC.y;
                    const dz = pz - blueC.z;
                    if (dx * dx + dy * dy + dz * dz < 8.5 * 8.5) {
                        return "blue";
                    }
                    for (const tc of treeCenters) {
                        const dx2 = px - tc.x;
                        const dy2 = py - tc.y;
                        const dz2 = pz - tc.z;
                        if (dx2 * dx2 + dy2 * dy2 + dz2 * dz2 < 7.5 * 7.5) {
                            return "tree";
                        }
                    }
                }
                return null;
            };

            // 暗像素判定（相对最终帧屏区亮部 P85 亮度）+ 归因 + 分组
            const gray0 = frames[total - 1].gray;
            const bright: number[] = [];
            for (let y = Math.max(0, Math.ceil(minY)); y <= Math.min(ch - 1, maxY); y++) {
                for (let x = Math.max(0, Math.ceil(minX)); x <= Math.min(cw - 1, maxX); x++) {
                    bright.push(gray0[y * cw + x]);
                }
            }
            bright.sort((a, b) => a - b);
            const litRef = bright.length > 0 ? bright[Math.floor(bright.length * 0.85)] : 128;
            const darkMask = litRef * 0.6;
            const groups: Record<"tree" | "blue", number[]> = { tree: [], blue: [] };
            const faceAll: number[] = [];
            for (let y = Math.max(0, Math.ceil(minY)); y <= Math.min(ch - 1, maxY); y++) {
                for (let x = Math.max(0, Math.ceil(minX)); x <= Math.min(cw - 1, maxX); x++) {
                    const i = y * cw + x;
                    if (lag[i] >= 0) {
                        faceAll.push(lag[i]);
                    }
                    if (gray0[i] >= darkMask || lag[i] < 0) {
                        continue;
                    }
                    const { origin, dir } = ray(x + 0.5, y + 0.5);
                    // 射线-红盒 OBB：先转到盒局部再 slab 求交
                    const inv = boxes.red.matrixWorld.clone().invert();
                    const lo = origin.clone().applyMatrix4(inv);
                    const ld = dir.clone().transformDirection(inv);
                    let t0 = -Infinity;
                    let t1 = Infinity;
                    const slab = (o: number, d: number): boolean => {
                        if (Math.abs(d) < 1e-9) {
                            return o >= -5 && o <= 5;
                        }
                        let ta = (-5 - o) / d;
                        let tb = (5 - o) / d;
                        if (ta > tb) [ta, tb] = [tb, ta];
                        t0 = Math.max(t0, ta);
                        t1 = Math.min(t1, tb);
                        return t0 <= t1;
                    };
                    if (slab(lo.x, ld.x) && slab(lo.y, ld.y) && slab(lo.z, ld.z) && t1 > 0) {
                        const tHit = Math.max(t0, 0);
                        const surf = origin.clone().add(dir.clone().multiplyScalar(tHit));
                        const by = castBy(surf);
                        if (by !== null) {
                            groups[by].push(lag[i]);
                        }
                    }
                }
            }
            const stats = (
                list: number[]
            ): { n: number; p50: number; p95: number; max: number } => {
                if (list.length === 0) {
                    return { n: 0, p50: -1, p95: -1, max: -1 };
                }
                const sorted = [...list].sort((a, b) => a - b);
                const at = (r: number): number =>
                    sorted[Math.min(sorted.length - 1, Math.floor(r * sorted.length))];
                return {
                    n: sorted.length,
                    p50: at(0.5),
                    p95: at(0.95),
                    max: sorted[sorted.length - 1]
                };
            };
            const dts: number[] = [];
            for (let f = 1; f < frames.length; f++) {
                dts.push(frames[f].ts - frames[f - 1].ts);
            }
            dts.sort((a, b) => a - b);
            const fps = dts.length > 0 ? 1000 / dts[Math.floor(dts.length / 2)] : 0;
            win.__lagResult = {
                ok: true,
                width: cw,
                height: ch,
                total,
                stop,
                fps,
                energy,
                motionEnergy,
                still,
                face: stats(faceAll),
                tree: stats(groups.tree),
                blue: stats(groups.blue),
                boxRect: [minX, minY, maxX, maxY],
                sunDir: sunDir.toArray(),
                trees: treeCenters.length,
                diag: {
                    camPos: camPos.toArray(),
                    camQuat: camQuat.toArray(),
                    redPos: new Vector3().setFromMatrixPosition(boxes.red.matrixWorld).toArray(),
                    bluePos: new Vector3().setFromMatrixPosition(boxes.blue.matrixWorld).toArray(),
                    sunElev: sunDir.dot(camPos.clone().normalize()),
                    boxNdc: (() => {
                        // Vector3.applyMatrix4 已做透视除法（返回 NDC），不存在 .w
                        const c = new Vector3()
                            .setFromMatrixPosition(boxes.red.matrixWorld)
                            .applyMatrix4(vp);
                        return [c.x, c.y];
                    })(),
                    tree0: treeCenters.length > 0 ? treeCenters[0].toArray() : null,
                    lights: lights.length
                },
                errors: win.__pageErrors ?? []
            };
            win.__lagPng = (index: number): string | null => pngs[index] ?? null;
            console.info(
                "[lagprobe] fps=%s | face p50=%s p95=%s max=%s still=%s | tree p50=%s p95=%s max=%s n=%s | blue p50=%s p95=%s max=%s n=%s",
                fps.toFixed(1),
                stats(faceAll).p50,
                stats(faceAll).p95,
                stats(faceAll).max,
                still,
                stats(groups.tree).p50,
                stats(groups.tree).p95,
                stats(groups.tree).max,
                groups.tree.length,
                stats(groups.blue).p50,
                stats(groups.blue).p95,
                stats(groups.blue).max,
                groups.blue.length
            );
        };
        // 同任务抓帧：WebGPU 画布只有在渲染调用返回的同一任务里 drawImage 才拿得到已绘内容
        //（独立 rAF 里抓 = 全黑）。钩 renderer.render：先推进位姿 → 原渲染 → 立即抓灰度。
        let phase = 0; // 0..MOTION+SETTLE-1 抓帧
        const rendererLike = mapView.renderer as unknown as {
            render: (scene: unknown, camera: unknown) => unknown;
            renderAsync?: (scene: unknown, camera: unknown) => Promise<unknown>;
        };
        const sceneOf = mapView.scene;
        // 每显示帧只推进/抓一次：引擎一个 update 里多次调 render（实机 384 次/秒抓到的是同一张
        // 已呈现帧被反复读——vsync 才换纹理），按 rAF 节流到真实呈现节奏
        let tickCaptured = false;
        const tickMarker = (): void => {
            tickCaptured = false;
            requestAnimationFrame(tickMarker);
        };
        requestAnimationFrame(tickMarker);
        const captureNow = (frame: number, poseBefore: { q: number[]; p: number[] }): void => {
            octx.drawImage(dom, 0, 0, cw, ch);
            const data = octx.getImageData(0, 0, cw, ch).data;
            const gray = new Uint8Array(cw * ch);
            for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
                gray[i] = (data[j] * 299 + data[j + 1] * 587 + data[j + 2] * 114) / 1000;
            }
            // 内容对应的是推进前的位姿（本帧引擎相机 copy 已按旧位姿完成）
            frames.push({ gray, q: poseBefore.q, p: poseBefore.p, ts: performance.now() });
            if (frame % 10 === 0 || frame === MOTION + SETTLE - 1) {
                pngs.push(off.toDataURL("image/png"));
            }
        };
        const finishProbe = (): void => {
            // 恢复钉死机位再分析（分析只读已捕获帧与矩阵，不再依赖当前相机）
            cam.position.copy(pose0.p);
            cam.quaternion.copy(pose0.q);
            cam.updateMatrixWorld();
            queueMicrotask(analyze);
        };
        // 位姿驱动：每帧绝对发 setHeading（航向累加），控件负责落到引擎相机；记录逐帧实际
        // 四元数差，分析时用"真正停稳帧"自适应定沉降起点（控件可能有阻尼拖尾）
        let yawAccum = 0;
        const stepFrame = async (
            orig: (scene: unknown, camera: unknown) => Promise<unknown> | unknown,
            scene: unknown,
            camera: unknown,
            isAsync: boolean
        ): Promise<unknown> => {
            const mainFrame = scene === sceneOf && phase >= 0 && phase < MOTION + SETTLE;
            if (!mainFrame || tickCaptured) {
                return isAsync ? await orig(scene, camera) : orig(scene, camera);
            }
            tickCaptured = true;
            const poseBefore = { q: cam.quaternion.toArray(), p: cam.position.toArray() };
            if (phase < MOTION) {
                yawAccum += yawStep;
                controlsAny?.setHeading?.(HEADING0 + (yawAccum * 180) / Math.PI);
            }
            const out = isAsync ? await orig(scene, camera) : orig(scene, camera);
            captureNow(phase, poseBefore);
            phase++;
            if (phase === MOTION + SETTLE) {
                finishProbe();
            }
            return out;
        };
        const origRender = rendererLike.render.bind(rendererLike);
        rendererLike.render = (scene: unknown, camera: unknown): unknown =>
            stepFrame(origRender, scene, camera, false) as unknown;
        if (rendererLike.renderAsync !== undefined) {
            const origAsync = rendererLike.renderAsync.bind(rendererLike);
            rendererLike.renderAsync = async (scene: unknown, camera: unknown): Promise<unknown> =>
                (await stepFrame(origAsync, scene, camera, true)) as unknown;
        }
    };
    Object.assign(window, { startLagProbe });
    if (params.get("lagprobe") === "1") {
        void (async () => {
            // 场景稳定后再开测
            await new Promise(r => setTimeout(r, 4000));
            startLagProbe();
        })();
    }

    const status = createStatusOverlay();
    const nanite = mapView as unknown as {
        m_naniteSystem?: {
            errorTargetPx: number;
            rasterizer: "hardware" | "software";
            shadowLodBias?: number;
            stats?: {
                liveBytes: number;
                budget: number;
                overBudget: boolean;
                evictedAssets: number;
                evictedPages: number;
                loadedPages: number;
                totalPages: number;
            };
            m_backend?: {
                stats: {
                    instances: number;
                    visible: number;
                    submitted: number;
                    mainViewMaxPixelsPerEdgeMultiplier?: number;
                    mainViewErrorTargetPx?: number;
                };
                m_viewport?: { x: number; y: number };
            };
        };
    };
    let errorTargetPx = themenanite ? 5 : ERROR_TARGET_FROM_URL;
    // 只在系统首次可用与按键变化时应用——不每帧强刷（否则外部/自动化设值会被覆盖）
    let errorTargetApplied = false;
    const applyErrorTarget = (): void => {
        // themenanite：误差目标由主题管（页面默认写入会让位，状态栏读主题值）
        if (themenanite || errorTargetApplied || !nanite.m_naniteSystem) {
            return;
        }
        errorTargetApplied = true;
        nanite.m_naniteSystem.errorTargetPx = errorTargetPx;
    };
    window.addEventListener("keydown", event => {
        if (event.key === "[" || event.key === "]") {
            errorTargetPx = Math.min(
                8,
                Math.max(0.25, errorTargetPx + (event.key === "]" ? 0.5 : -0.5))
            );
            errorTargetApplied = false;
            applyErrorTarget();
            event.preventDefault();
        }
        // 阴影查找偏置（LightShadow.normalBias，档位见 shadowNormalBiasSteps）：; − / ' +
        if (event.key === ";" || event.key === "'") {
            const current = shadowNormalBias ?? 0.02;
            let index = shadowNormalBiasSteps.findIndex(step => step >= current - 1e-9);
            if (index < 0) index = shadowNormalBiasSteps.length - 1;
            index = Math.min(
                shadowNormalBiasSteps.length - 1,
                Math.max(0, index + (event.key === "'" ? 1 : -1))
            );
            shadowNormalBias = shadowNormalBiasSteps[index];
            applyShadowLookupBias();
            event.preventDefault();
        }
        // 阴影视图 LOD bias（r.Shadow.NaniteLODBias）：N − / M +
        if (event.key === "n" || event.key === "N" || event.key === "m" || event.key === "M") {
            shadowBiasIndex = Math.min(
                shadowBiasSteps.length - 1,
                Math.max(0, shadowBiasIndex + (event.key === "m" || event.key === "M" ? 1 : -1))
            );
            applyShadowBias();
            event.preventDefault();
        }
    });
    const updateStatus = (): void => {
        applyErrorTarget();
        // 级联阴影对象由引擎 CSM 在首个阴影 pass 里惰性创建：每帧把偏置档位推过去（只在变化时写）
        applyShadowLookupBias();
        const meta = tree.asset.meta;
        const sys = nanite.m_naniteSystem;
        const backend = sys?.m_backend;
        const pageErrors = (window as unknown as { __pageErrors: string[] }).__pageErrors;
        const errorLine =
            pageErrors.length > 0
                ? `⚠ errors ${pageErrors.length}（最新: ${pageErrors[pageErrors.length - 1].slice(
                      0,
                      120
                  )}）`
                : "errors 0";
        const st = sys?.stats;
        const memLine =
            st && st.budget > 0
                ? `mem ${(st.liveBytes / 1048576 || 0).toFixed(1)}/${(st.budget / 1048576).toFixed(
                      0
                  )}MB${st.overBudget ? " ⚠超限" : ""} · 淘汰 ${st.evictedAssets} 资产 / ${
                      st.evictedPages
                  } 页 · 页 ${st.loadedPages}/${st.totalPages}`
                : `mem 无预算 · 页 ${st ? st.loadedPages : "?"}/${st ? st.totalPages : "?"}`;
        // 多资产：逐资产页数（流式进度对账）
        const perAssetPages = trees
            .map((t, i) => `${treeLabels[i]} ${t.asset.loadedPages}/${t.asset.totalPages}`)
            .join(" · ");
        // r.Nanite.ViewMeshLODBias：基线 × 乘子 = 有效目标（乘子恰为 1 时不加尾巴）
        const lodStats = backend?.stats;
        const lodMultiplier = lodStats?.mainViewMaxPixelsPerEdgeMultiplier;
        const lodSuffix =
            lodMultiplier !== undefined &&
            lodMultiplier !== null &&
            Math.abs(lodMultiplier - 1) > 1e-9
                ? ` ×${lodMultiplier.toFixed(3)} = ${(lodStats?.mainViewErrorTargetPx ?? 0).toFixed(
                      2
                  )}px`
                : "";
        status.textContent = [
            `Nanite ${RESOURCE_URL.split("/").pop()}: ${meta.clusters} clusters / ${(
                meta.indexCount / 3
            ).toFixed(0)} tris`,
            `pages ${perAssetPages}`,
            `textures ${meta.textures.length} / instances ${group.children.length}`,
            `bounds ${size.x.toFixed(1)} x ${size.y.toFixed(1)} x ${size.z.toFixed(1)} m`,
            `err ${sys ? sys.errorTargetPx : errorTargetPx}px${lodSuffix} ( [ / ] 调节 ) · mode ${
                sys ? sys.rasterizer : "?"
            } · drawn ${backend ? backend.stats.submitted : "?"} instances`,
            `阴影 LOD bias ${sys ? sys.shadowLodBias : "?"} ( N / M ) · 查找 normalBias ${
                shadowNormalBias ?? "引擎默认"
            } ( ; / ' ) · 视图 ${
                (backend as { shadowStats?: { views: number; instances: number } } | undefined)
                    ?.shadowStats?.views ?? 0
            } · 投射实例 ${
                (backend as { shadowStats?: { views: number; instances: number } } | undefined)
                    ?.shadowStats?.instances ?? 0
            }`,
            memLine,
            errorLine
        ].join("\n");
        requestAnimationFrame(updateStatus);
    };
    updateStatus();

    // ─── 软/硬光栅 A/B 调试台 ────────────────────────────────────────────────
    // 单树标定（?solo=1，机位钉死）下软/硬逐像素对比用；任何场景可用。
    //   Tab        硬件 ↔ 软件（记住软件子档）      1 / 2 / 3   硬件 / 混合 / 纯软件
    //   , / .      混合阈值 − / +（像素：0 1 2 4 8 16 32 64）
    //   B          闪烁对比（硬件 ↔ 软件交替，?ab=<ms> 间隔，默认 700）
    //   V          分屏对比：左 = 按键前一帧快照，右 = 切到另一档后的实时画面，
    //              鼠标拖分界线；V / Esc 退出
    //   S          当前帧存 PNG（nanite-<模式>.png）
    //   N / M      阴影视图 LOD bias − / +（r.Shadow.NaniteLODBias，档位 0 0.5 1 1.5 2 3；?shadows=1 时生效）
    //   ; / '      阴影查找 normalBias − / +（LightShadow.normalBias，档位 0.02 … 2；?shadows=1 时生效）
    // 状态只在按键时改；面板每帧只把"脏"状态推给系统（外部/自动化设值不被覆盖）。
    // 软/硬路由三角形数每 300ms 读回一次光栅器诊断槽（NaniteSoftwareRaster：
    // 0 候选 / 3 软光栅化 / 10 路由到硬件 / 12+2m 材质 m 的硬件数 / 13+2m 溢出
    // 标志；getArrayBufferAsync 的 offset/count 单位是字节）。
    type AbRasterMode = "hardware" | "software";
    interface AbNaniteSystem {
        rasterizer: AbRasterMode;
        hardwareRasterEdgePx: number;
        m_backend?: { m_rasterList?: Array<{ scratchAttr: StorageBufferAttribute }> };
    }
    interface AbReadback {
        getArrayBufferAsync(
            attribute: StorageBufferAttribute,
            target: null,
            offset: number,
            count: number
        ): Promise<ArrayBuffer>;
    }
    interface AbCompare {
        root: HTMLDivElement;
        clip: HTMLDivElement;
        image: HTMLImageElement;
        bar: HTMLDivElement;
        split: number;
        dragging: boolean;
        url: string;
        layout: () => void;
    }
    const abCanvas = mapView.renderer.domElement;
    const abModeParam = params.get("mode");
    const abEdgeSteps = [0, 1, 2, 4, 8, 16, 32, 64];
    const abBlinkMs = Math.max(100, Number.parseFloat(params.get("ab") ?? "") || 700);
    // 默认混合（UE 口径：小簇软件光栅 + VisBuffer resolve，大簇硬件）；?mode=hw 可切纯硬件。
    let abMode: AbRasterMode =
        abModeParam === "hw"
            ? "hardware"
            : abModeParam === "hybrid" || abModeParam === "pure" || params.get("sw") === "1"
            ? "software"
            : "software";
    /** 混合阈值（px）；0 = 纯软件。URL 未指定时首次接触系统后取系统当前值 */
    let abEdge = abModeParam === "pure" ? 0 : hwEdge ?? Number.NaN;
    let abHybridEdge = Number.isFinite(abEdge) && abEdge > 0 ? abEdge : 8;
    let abBlink = params.get("blink") === "1";
    let abDirty = true;
    let abNextBlink = 0;
    let abCompare: AbCompare | null = null;
    const abTag = (mode: AbRasterMode, edge: number): string =>
        mode === "hardware" ? "hardware" : edge > 0 ? `hybrid${edge}px` : "pure-software";
    const abLabel = (mode: AbRasterMode, edge: number): string =>
        mode === "hardware" ? "硬件" : edge > 0 ? `混合（≥${edge}px 走硬件）` : "纯软件";
    const abSetMode = (mode: AbRasterMode, edge?: number): void => {
        abMode = mode;
        if (edge !== undefined) {
            abEdge = edge;
            if (edge > 0) {
                abHybridEdge = edge;
            }
        }
        abBlink = false;
        abDirty = true;
    };
    const abExitCompare = (): void => {
        if (!abCompare) {
            return;
        }
        window.removeEventListener("resize", abCompare.layout);
        abCompare.root.remove();
        URL.revokeObjectURL(abCompare.url);
        abCompare = null;
    };
    const abEnterCompare = (): void => {
        const leftMode = abMode;
        const leftLabel = abLabel(leftMode, abEdge);
        // toBlob 取调用时刻的位图；左半冻结在切换前的这一档
        abCanvas.toBlob(blob => {
            if (!blob || abCompare) {
                return;
            }
            const root = document.createElement("div");
            root.id = "nanite-ab-compare";
            root.style.cssText = [
                "position:fixed",
                "z-index:20",
                "overflow:hidden",
                "cursor:ew-resize",
                "touch-action:none"
            ].join(";");
            const clip = document.createElement("div");
            clip.style.cssText = "position:absolute;left:0;top:0;height:100%;overflow:hidden";
            const image = document.createElement("img");
            const url = URL.createObjectURL(blob);
            image.src = url;
            image.draggable = false;
            image.style.cssText = "position:absolute;left:0;top:0;max-width:none;display:block";
            const bar = document.createElement("div");
            bar.style.cssText =
                "position:absolute;top:0;height:100%;width:2px;background:#fff;box-shadow:0 0 4px rgba(0,0,0,0.9)";
            const caption = document.createElement("div");
            caption.style.cssText = [
                "position:absolute",
                "top:8px",
                "left:50%",
                "transform:translateX(-50%)",
                "color:#fff",
                "font:12px/1.5 monospace",
                "background:rgba(0,0,0,0.65)",
                "padding:4px 10px",
                "border-radius:4px",
                "white-space:pre",
                "pointer-events:none"
            ].join(";");
            const rightLabel = abLabel(leftMode === "hardware" ? "software" : "hardware", abEdge);
            caption.textContent = `A ${leftLabel}（冻结快照）  │  ${rightLabel}（实时）  ·  V / Esc 退出`;
            root.append(clip, image, bar, caption);
            const view: AbCompare = {
                root,
                clip,
                image,
                bar,
                split: 0.5,
                dragging: false,
                url,
                layout: () => undefined
            };
            view.layout = (): void => {
                const rect = abCanvas.getBoundingClientRect();
                root.style.left = `${rect.left}px`;
                root.style.top = `${rect.top}px`;
                root.style.width = `${rect.width}px`;
                root.style.height = `${rect.height}px`;
                image.style.width = `${rect.width}px`;
                image.style.height = `${rect.height}px`;
                clip.style.width = `${view.split * 100}%`;
                bar.style.left = `${view.split * rect.width - 1}px`;
            };
            const setSplit = (event: PointerEvent): void => {
                const rect = abCanvas.getBoundingClientRect();
                view.split = Math.min(
                    1,
                    Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width))
                );
                view.layout();
            };
            root.addEventListener("pointerdown", (event: PointerEvent) => {
                view.dragging = true;
                root.setPointerCapture(event.pointerId);
                setSplit(event);
            });
            root.addEventListener("pointermove", (event: PointerEvent) => {
                if (view.dragging) {
                    setSplit(event);
                }
            });
            const endDrag = (event: PointerEvent): void => {
                view.dragging = false;
                if (root.hasPointerCapture(event.pointerId)) {
                    root.releasePointerCapture(event.pointerId);
                }
            };
            root.addEventListener("pointerup", endDrag);
            root.addEventListener("pointercancel", endDrag);
            window.addEventListener("resize", view.layout);
            document.body.appendChild(root);
            view.layout();
            abCompare = view;
        }, "image/png");
        // 右半：切到另一档
        abSetMode(leftMode === "hardware" ? "software" : "hardware");
    };
    window.addEventListener("keydown", event => {
        if (event.metaKey || event.ctrlKey || event.altKey) {
            return;
        }
        switch (event.code) {
            case "Tab":
                abSetMode(abMode === "hardware" ? "software" : "hardware");
                break;
            case "Digit1":
                abSetMode("hardware");
                break;
            case "Digit2":
                abSetMode("software", abHybridEdge);
                break;
            case "Digit3":
                abSetMode("software", 0);
                break;
            case "Comma":
            case "Period": {
                const current = Number.isFinite(abEdge) ? abEdge : 8;
                const index = abEdgeSteps.findIndex(step => step >= current);
                const base =
                    index >= 0 && abEdgeSteps[index] === current
                        ? index
                        : index < 0
                        ? abEdgeSteps.length - 1
                        : index - 1;
                const next = Math.min(
                    abEdgeSteps.length - 1,
                    Math.max(0, base + (event.code === "Period" ? 1 : -1))
                );
                abSetMode("software", abEdgeSteps[next]);
                break;
            }
            case "KeyB":
                abBlink = !abBlink;
                abNextBlink = 0;
                break;
            case "KeyV":
                if (abCompare) {
                    abExitCompare();
                } else {
                    abEnterCompare();
                }
                break;
            case "KeyS":
                abCanvas.toBlob(blob => {
                    if (!blob) {
                        return;
                    }
                    const link = document.createElement("a");
                    link.href = URL.createObjectURL(blob);
                    link.download = `nanite-${abTag(abMode, abEdge)}.png`;
                    link.click();
                    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
                }, "image/png");
                break;
            case "Escape":
                abBlink = false;
                abExitCompare();
                break;
            default:
                return;
        }
        event.preventDefault();
    });
    const abPanel = document.createElement("div");
    abPanel.id = "nanite-ab-panel";
    abPanel.style.cssText = [
        "position:absolute",
        "top:8px",
        "right:8px",
        "z-index:30",
        "color:#fff",
        "font:12px/1.5 monospace",
        "background:rgba(0,0,0,0.65)",
        "padding:8px 10px",
        "border-radius:4px",
        "white-space:pre",
        "text-align:right",
        "pointer-events:none"
    ].join(";");
    document.body.appendChild(abPanel);
    // 分屏对比层（z-index 20）之上仍能看到状态面板
    status.style.zIndex = "30";
    let abDiagSoftware = 0;
    let abDiagHardware = 0;
    let abDiagAt = 0;
    let abDiagBusy = false;
    let abFrameMs = 16.7;
    let abLastFrame = performance.now();
    let abPanelAt = 0;
    const abTick = (): void => {
        requestAnimationFrame(abTick);
        const now = performance.now();
        abFrameMs += (now - abLastFrame - abFrameMs) * 0.1;
        abLastFrame = now;
        const sys = (mapView as unknown as { m_naniteSystem?: AbNaniteSystem }).m_naniteSystem;
        if (abBlink && now >= abNextBlink) {
            abNextBlink = now + abBlinkMs;
            abMode = abMode === "hardware" ? "software" : "hardware";
            abDirty = true;
        }
        if (sys && abDirty) {
            if (!Number.isFinite(abEdge)) {
                abEdge = sys.hardwareRasterEdgePx;
                abHybridEdge = abEdge > 0 ? abEdge : abHybridEdge;
            }
            sys.rasterizer = abMode;
            sys.hardwareRasterEdgePx = abEdge;
            abDirty = false;
        }
        const rasters = sys?.m_backend?.m_rasterList;
        const raster = rasters?.[rasters.length - 1];
        // 光栅器没派发过内核时（全部材质都是 BLEND）scratch 缓冲在 GPU 上还不存在，不能回读
        if (
            raster &&
            (raster as unknown as { hasDispatched: boolean }).hasDispatched &&
            abMode === "software" &&
            !abDirty &&
            now - abDiagAt >= 300 &&
            !abDiagBusy
        ) {
            abDiagBusy = true;
            const readback = mapView.renderer as unknown as AbReadback;
            readback
                .getArrayBufferAsync(raster.scratchAttr, null, 0, 48)
                .then(async buffer => {
                    const slots = new Uint32Array(buffer);
                    abDiagSoftware = slots[3];
                    // 硬件段：各割管线分箱元数据里的 HWCount 之和（UE RasterGroupMeta.HWCount）
                    const pipelines = (
                        sys as unknown as {
                            m_backend?: {
                                pipelines?: Array<{ binMetaAttr: StorageBufferAttribute }>;
                            };
                        }
                    ).m_backend?.pipelines;
                    let hw = 0;
                    for (const pipeline of pipelines ?? []) {
                        const meta = new Uint32Array(
                            await readback.getArrayBufferAsync(pipeline.binMetaAttr, null, 0, 3 * 4)
                        );
                        hw += meta[2] ?? 0;
                    }
                    abDiagHardware = hw;
                })
                .catch((error: unknown) => {
                    console.warn("nanite A/B 诊断读回失败", error);
                })
                .finally(() => {
                    abDiagBusy = false;
                    abDiagAt = performance.now();
                });
        }
        if (now - abPanelAt < 150) {
            return;
        }
        abPanelAt = now;
        const edge = Number.isFinite(abEdge) ? abEdge : 0;
        const diagLine =
            abMode === "software"
                ? `软光栅 ${abDiagSoftware} tris · 硬件段 ${abDiagHardware} 簇`
                : "软光栅 — · 硬件路由 —（硬件模式）";
        abPanel.textContent = [
            `光栅 ${abLabel(abMode, edge)}${abBlink ? " · 闪烁对比" : ""}${
                abCompare ? " · 分屏对比" : ""
            }`,
            `帧 ${abFrameMs.toFixed(1)}ms`,
            diagLine,
            `Tab 切换 · 1硬件 2混合 3纯软 · ,.阈值 · B闪烁 · V分屏 · S存图`
        ].join("\n");
    };
    abTick();

    // `?red=1`：批处理段换纯红基础节点材质（隔离 FlywaveStandard 材质层的二分开关）
    if (new URLSearchParams(window.location.search).get("red") === "1") {
        void (async () => {
            const { MeshBasicNodeMaterial } = await import("three/webgpu");
            const wait = () => new Promise(r => setTimeout(r, 300));
            for (let i = 0; i < 40; i++) {
                await wait();
                const asset = tree.asset;
                const sys = (
                    mapView as unknown as {
                        m_naniteSystem?: {
                            m_backend?: {
                                m_batched?: WeakMap<
                                    object,
                                    Array<{ segments: { material: unknown }[] }>
                                >;
                            };
                        };
                    }
                ).m_naniteSystem;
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
                const sys = (
                    mapView as unknown as {
                        m_naniteSystem?: {
                            m_backend?: { m_rasterList?: Array<{ resolveMeshes: Mesh[] }> };
                        };
                    }
                ).m_naniteSystem;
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
                const sys = (
                    mapView as unknown as {
                        m_naniteSystem?: {
                            m_backend?: { m_rasterList?: Array<{ resolveMeshes: Mesh[] }> };
                        };
                    }
                ).m_naniteSystem;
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

    // ?themenanite=1 的补丁路径验证：系统就绪后经 themeManager.patchTheme 把误差目标改 7，
    // 状态栏应从主题注入的 5px 变 7px（patchTheme → changedKeys("nanite") → applyNaniteTheme）
    if (themenanite) {
        void (async () => {
            const wait = (): Promise<void> => new Promise(r => setTimeout(r, 300));
            for (let i = 0; i < 100; i++) {
                await wait();
                const sys = (mapView as unknown as { m_naniteSystem?: { errorTargetPx: number } })
                    .m_naniteSystem;
                if (!sys) continue;
                if (Math.abs(sys.errorTargetPx - 5) > 1e-3) continue; // 等主题注入的 5 落地
                await wait();
                (
                    mapView as unknown as {
                        m_themeManager: { patchTheme(delta: Record<string, unknown>): void };
                    }
                ).m_themeManager.patchTheme({ nanite: { errorTargetPx: 7 } });
                console.info("[nanite-test] themenanite patch applied (errorTargetPx → 7)");
                return;
            }
        })();
    }

    // wpo：页面钩子的位移在 CPU 上的复算（static 模式 offsetOf(实例号, 顶点位移前世界位置)；别的模式返回 null）
    const naniteTest = {
        mapView,
        controls,
        loader,
        tree,
        group,
        shadowTest: shadowtest ? { ground: shadowGround, tree, ref: shadowRef } : null,
        occluder: occluderHandle,
        wpo: { mode: wpoMode, amplitude: wpoAmp, disableDistance: wpoDist, offsetOf: wpoOffsetOf },
        // 与 flywave-map-viewer `useCameraState` / flywave-design-core
        // `MapRenderEngine.getVisualizationConfig` + `_applyMapViewConfig` 同口径：
        //   读 = { longitude, latitude, altitude } ← mapView.target，+ zoomLevel / tilt / heading，
        //        再加 distance ← mapView.targetDistance（MapViewConfig.distance）；
        //   还原 = 一次 lookAt({ target, distance, tilt, heading })（distance 优先，避免 zoom 限位）。
        // 注意：target 若不在街面（如树冠 alt≠0），lookAt 会把它垂直投到地面再定位——要精确还原
        // 请传视线与地面的交点 + 相机到该点的 distance（本页默认机位就是这么存的）。
        // 控制台用法：JSON.stringify(naniteTest.cameraState()) / naniteTest.applyCameraState(saved)
        cameraState: () => {
            const target = mapView.target;
            return {
                longitude: target.longitude,
                latitude: target.latitude,
                altitude: target.altitude ?? 0,
                zoomLevel: mapView.zoomLevel,
                tilt: mapView.tilt,
                heading: mapView.heading,
                distance: mapView.targetDistance
            };
        },
        applyCameraState: (state: {
            longitude: number;
            latitude: number;
            altitude?: number;
            zoomLevel?: number;
            tilt: number;
            heading: number;
            distance?: number;
        }): void => {
            mapView.lookAt({
                target: [state.longitude, state.latitude, state.altitude ?? 0],
                // distance 优先：zoomLevel 存在时 lookAtImpl 会用它换算 distance，忽略 distance
                ...(state.distance !== undefined
                    ? { distance: state.distance }
                    : { zoomLevel: state.zoomLevel }),
                tilt: state.tilt,
                heading: state.heading
            });
        }
    };
    Object.assign(window, { naniteTest });
    // r.Nanite.ViewMeshLODBias 回读（A/B 与探针用）：时域上采样判定、乘子、有效目标、
    // 视图/输出网格（屏幕像素）。乘子恰为 1 = 未补偿（空间模式 / 比例 1 / ?lodbias=0）。
    Object.assign(naniteTest, {
        viewLod: (): unknown => {
            const sys = (
                mapView as unknown as {
                    m_naniteSystem?: {
                        m_backend?: {
                            stats?: {
                                mainViewMaxPixelsPerEdgeMultiplier?: number;
                                mainViewErrorTargetPx?: number;
                            };
                            m_viewport?: { x: number; y: number };
                        };
                    };
                }
            ).m_naniteSystem;
            const vrm = (
                mapView as unknown as {
                    mapRenderingManager?: {
                        viewRenderManager?: {
                            isTemporalUpscaling?: boolean;
                            dynamicResolutionFraction?: number;
                        };
                    };
                }
            ).mapRenderingManager?.viewRenderManager;
            const stats = sys?.m_backend?.stats;
            const viewport = sys?.m_backend?.m_viewport;
            return {
                temporalUpscale: vrm?.isTemporalUpscaling ?? null,
                frac:
                    typeof vrm?.dynamicResolutionFraction === "number" &&
                    isFinite(vrm.dynamicResolutionFraction)
                        ? vrm.dynamicResolutionFraction
                        : null,
                multiplier: stats?.mainViewMaxPixelsPerEdgeMultiplier ?? null,
                effectiveTargetPx: stats?.mainViewErrorTargetPx ?? null,
                view: viewport ? [Math.round(viewport.x), Math.round(viewport.y)] : null
            };
        }
    });
    // 遮挡剔除 A/B 的数字回读（?occluder= 台架配套）：
    //   drawnClusters      本帧实际发射的簇数（counter[M]，UE QueueState.TotalClusters）
    //   drawnTriangles     这些簇的真实三角形数（可见簇记录 → 资产每簇三角形数之和；
    //                      硬件段按簇的 NumTriangles 计，不是 128 的绘制上界）
    //   occludedCandidates 主遍被上一帧 HZB 判遮挡、进后遍重测的节点数（counter[M+4]）
    //   occlusionActive    本视图遮挡判定是否启用
    Object.assign(naniteTest, {
        cutReport: async (): Promise<unknown[]> => {
            const backend = (
                mapView as unknown as {
                    m_naniteSystem?: {
                        m_backend?: {
                            pipelines?: Array<{
                                counterAttribute: StorageBufferAttribute;
                                occlusionActive: boolean;
                                resource: { clusterTriangles(cluster: number): number };
                                readbackForTest(renderer: unknown): Promise<{
                                    instances: number;
                                    materialCount: number;
                                    drawnClusters: number;
                                    software: Uint32Array;
                                    hardware: Uint32Array;
                                }>;
                            }>;
                        };
                    };
                }
            ).m_naniteSystem?.m_backend;
            const pipelines = backend?.pipelines ?? [];
            const renderer = mapView.renderer;
            const read = (
                renderer as unknown as {
                    getArrayBufferAsync(attribute: StorageBufferAttribute): Promise<ArrayBuffer>;
                }
            ).getArrayBufferAsync.bind(renderer);
            const report: unknown[] = [];
            for (const pipeline of pipelines) {
                const [readback, counterBuffer] = await Promise.all([
                    pipeline.readbackForTest(renderer),
                    read(pipeline.counterAttribute)
                ]);
                const counter = new Uint32Array(counterBuffer);
                let triangles = 0;
                let software = 0;
                let hardware = 0;
                const accumulate = (words: Uint32Array, isHardware: boolean): void => {
                    for (let k = 0; k + 1 < words.length; k += 2) {
                        const record = unpackVisibleClusterWords(words[k], words[k + 1]);
                        triangles += pipeline.resource.clusterTriangles(record.clusterIndex);
                        if (isHardware) hardware++;
                        else software++;
                    }
                };
                accumulate(readback.software, false);
                accumulate(readback.hardware, true);
                report.push({
                    instances: readback.instances,
                    drawnClusters: readback.drawnClusters,
                    softwareClusters: software,
                    hardwareClusters: hardware,
                    drawnTriangles: triangles,
                    occludedCandidates: counter[readback.materialCount + 4] ?? 0,
                    occlusionActive: pipeline.occlusionActive
                });
            }
            return report;
        }
    });
    // 调试 / 对拍：导出各级联阴影图（覆盖 + 深度分段，比较采样），见 shadow-debug.ts。
    // 用法：await naniteTest.dumpShadowMaps(size)；结果带 length 的 typed array，经 CDP 回传需先 Array.from。
    // 调试：像素中心剔除审计（见 hzb-debug.ts）。用法：await naniteTest.hzbAudit()
    Object.assign(naniteTest, {
        // 伪造阴影视图同址金字塔（上一帧 / 帧中）；null 恢复
        hzbForge: (forge: { prev: number; post: number } | null): void => {
            setNaniteDebugFlags({ forgeInPlace: forge });
        }
    });
    Object.assign(naniteTest, {
        hzbAudit: async (): Promise<unknown> => {
            const { pixelCenterAudit } = await import("./hzb-debug");
            const backend = (
                mapView as unknown as {
                    m_naniteSystem?: { m_backend?: { pipelines?: readonly unknown[] } };
                }
            ).m_naniteSystem?.m_backend;
            return pixelCenterAudit(mapView.renderer, (backend?.pipelines ?? []) as never);
        }
    });
    Object.assign(naniteTest, {
        dumpShadowMaps: async (size = 512): Promise<unknown[]> => {
            const { dumpShadowMaps } = await import("./shadow-debug");
            return (await dumpShadowMaps(mapView.renderer, mapView.scene, size)).map(dump => ({
                ...dump,
                band: Array.from(dump.band)
            }));
        }
    });

    // `?test=1`：跑页内单元测试（nanite-test/unit-tests.ts，GPU 缓冲对账），结果挂
    // window.__naniteTestResults，由 scripts/nanite-gpu-tests.mjs 读取并转成退出码。
    if (params.get("test") === "1") {
        void (async () => {
            const { runNaniteUnitTests } = await import("./unit-tests");
            const out = window as unknown as { __naniteTestResults?: unknown };
            out.__naniteTestResults = { done: false };
            const backendOf = () =>
                (
                    mapView as unknown as {
                        m_naniteSystem?: { m_backend?: { pipelines: readonly unknown[] } };
                    }
                ).m_naniteSystem?.m_backend;
            try {
                const report = await runNaniteUnitTests(
                    () => backendOf()?.pipelines as never,
                    () =>
                        (backendOf() as unknown as { rasters?: readonly unknown[] } | undefined)
                            ?.rasters as never,
                    mapView.renderer,
                    // 阴影视图输入（?shadows=1 且实例投射阴影时非空）：UE RenderShadowDepthAtlasNanite 的对账用例
                    () => {
                        const backend = backendOf() as unknown as
                            | {
                                  shadowPipelines?: readonly unknown[];
                                  shadowRasters?: readonly unknown[];
                                  shadowDepthBuffer?: unknown;
                                  shadowSharedCut?: unknown;
                                  lastShadowView?: unknown;
                              }
                            | undefined;
                        const system = (
                            mapView as unknown as { m_naniteSystem?: { shadowLodBias?: number } }
                        ).m_naniteSystem;
                        if (!backend?.lastShadowView) return null;
                        return {
                            pipelines: backend.shadowPipelines ?? [],
                            rasters: backend.shadowRasters ?? [],
                            depth: backend.shadowDepthBuffer ?? null,
                            shared: backend.shadowSharedCut,
                            shadowFrames: () =>
                                (backend as unknown as { shadowStats?: { frames: number } })
                                    .shadowStats?.frames ?? 0,
                            lastView: backend.lastShadowView,
                            errorTargetPx,
                            lodBias: system?.shadowLodBias ?? 1
                        } as never;
                    },
                    () => mapView.camera as never
                );
                out.__naniteTestResults = report;
                for (const r of report.results) {
                    const tag = r.skipped ? "SKIP" : r.passed ? "PASS" : "FAIL";
                    console[r.skipped || r.passed ? "info" : "error"](
                        `[nanite-test] ${tag} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`
                    );
                }
                console.info(
                    `[nanite-test] ${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped`
                );
            } catch (error) {
                out.__naniteTestResults = {
                    done: true,
                    passed: 0,
                    failed: 1,
                    skipped: 0,
                    results: [
                        { name: "suite", passed: false, skipped: false, detail: String(error) }
                    ]
                };
                console.error("[nanite-test] suite crashed", error);
            }
        })();
    }
}

void main().catch((error: unknown) => {
    console.error("nanite-test failed", error);
    const status = document.createElement("div");
    status.style.cssText =
        "position:absolute;top:8px;left:8px;z-index:10;color:#f88;font:12px monospace;background:rgba(0,0,0,.8);padding:8px";
    status.textContent = `nanite-test failed: ${String(error)}`;
    document.body.appendChild(status);
});
