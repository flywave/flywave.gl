/* Copyright (C) 2025 flywave.gl contributors */

/**
 * 投影贴花 pass（effects/decal，route A）的页内对账用例。量测读的是贴花层 RTT
 * （HalfFloat，专层渲染贴花贡献）：行序自上而下（行 0 = 屏幕顶行），像素值是
 * 预乘 alpha 的线性色。相机统一钉在广场顶正上方（tilt 0、heading 0）：屏幕
 * 上=北、右=东，广场顶恰在相机正下方 `OVERHEAD_DISTANCE` 处，所以每个贴花的
 * 屏幕尺寸可以解析算出（米/像素 = 2·D·tan(fov/2) / 画布高）。
 *
 *  decalCoverage    盒投影的覆盖语义：
 *     1) 贴在广场顶上的探针贴花（纯洋红）覆盖的像素数 = 解析面积（±20%）；
 *     2) 同尺寸盒子悬在广场顶上方 200 m → 贡献恰为 0（盒剔除：只有落在盒内的
 *        表面才接收贴花）；
 *     3) `postEffects.decals.enabled=false` → 贴花层清零，恢复后回来。
 *  decalOrientation 图案朝向（UE 约定）：
 *     yaw 0 时贴图按原样铺在地面——俯视（北朝上）下贴图左上→西北、右上→东北、
 *     左下→西南、右下→东南（不镜像；UE 的左上原点贴图约定）；yaw +90° 图案
 *     逆时针转 90°。
 *  decalTerrain      地形上的贴花：盒深由足迹内的高程数据推导时，倾斜地形上
 *     足迹内处处全权重（内缩足迹 ≥90% 被覆盖）；同位置换 5 m 浅盒则漏掉大半
 *     （盒剔除对起伏有效——也证明本场地确实有起伏，量测有区分力）。
 */

import type { IDecalDef, MapView } from "@flywave/flywave.gl";

// 共享测试类型（页内单元测试架；nanite-test 是宿主目录）
import { SKIPPED, type NaniteTestCase } from "../nanite-test/unit-test-types";
import {
    CENTER,
    PLATEAU_ALT,
    plazaGeo,
    TERRAIN_DECALS,
    terrainBox,
    terrainRelief,
    VIEWS
} from "./scene";

/** 正上方机位到广场顶的距离（m）。 */
const OVERHEAD_DISTANCE = 560;

/** 探针贴花的半边长（m）。 */
const PROBE_HALF = 30;

/** 四象限标定贴图的半边长（m）。 */
const CALIBRATION_HALF = 100;

/** 标定贴图上取样的位置：从贴花中心朝各角走贴花边长的比例（避开角上的字）。 */
const QUADRANT_SAMPLE = 0.22;

/** 纹理异步加载的等待上限（ms）。 */
const TEXTURE_TIMEOUT_MS = 10000;

/** 每次改动后让画面稳定的时间（ms；按需渲染的静态页要留出重绘帧）。 */
const SETTLE_MS = 1500;

/** 地形贴花用例：机位到足迹中心（地形中位高度处）的距离（m）。 */
const TERRAIN_OVERHEAD_DISTANCE = 700;

/** 足迹屏幕方框的内缩比例：地形高低让各点到相机的距离变化约 ±10%，内缩后框内每个像素必然落在水平足迹内。 */
const FOOTPRINT_INSET = 0.82;

/** 对照用的浅盒半深（m）：只罩住中位高度附近一条窄带。 */
const SHALLOW_DEPTH = 5;

/** 高程数据（瓦片流式加载）的等待上限（ms）。 */
const TERRAIN_DATA_TIMEOUT_MS = 20000;

/** IViewRenderManager 的贴花面（decalLayerTarget 是实现类上的 getter，接口未暴露）。 */
interface IDecalLayerHost {
    readonly config: { decals: { enabled: boolean } };
    readonly decalTextures: Map<IDecalDef, unknown>;
    readonly decalLayerTarget?: { width: number; height: number };
}

interface IRendererLike {
    readRenderTargetPixelsAsync(
        target: { width: number; height: number },
        x: number,
        y: number,
        width: number,
        height: number
    ): Promise<ArrayLike<number>>;
}

/** 引擎的机位描述：target + targetDistance + tilt + heading。 */
interface IPose {
    latitude: number;
    longitude: number;
    altitude: number;
    distance: number;
    tilt: number;
    heading: number;
}

type Rgba = [number, number, number, number];

/** 贴花层 RTT 的读回（half float 原码）。 */
interface ILayer {
    width: number;
    height: number;
    /** 第 i 个像素（行优先、自上而下）的线性色。 */
    pixel(i: number): Rgba;
    /** 满足条件的像素个数。 */
    count(predicate: (rgba: Rgba) => boolean): number;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function layerHost(mapView: MapView): IDecalLayerHost | null {
    const manager = mapView.mapRenderingManager.viewRenderManager;
    return (manager as unknown as IDecalLayerHost | undefined) ?? null;
}

function halfToFloat(bits: number): number {
    const sign = (bits & 0x8000) !== 0 ? -1 : 1;
    const exponent = (bits >> 10) & 0x1f;
    const fraction = bits & 0x3ff;
    if (exponent === 0) {
        return sign * (fraction / 1024) * 2 ** -14;
    }
    if (exponent === 31) {
        return fraction !== 0 ? NaN : sign * Infinity;
    }
    return sign * (1 + fraction / 1024) * 2 ** (exponent - 15);
}

/** 读回贴花层；贴花关闭时层 RTT 被拆掉，返回 null（= 零覆盖）。 */
async function readLayer(mapView: MapView): Promise<ILayer | null> {
    const target = layerHost(mapView)?.decalLayerTarget;
    if (target === undefined) {
        return null;
    }
    const renderer = mapView.renderer as unknown as IRendererLike;
    const raw = await renderer.readRenderTargetPixelsAsync(
        target,
        0,
        0,
        target.width,
        target.height
    );
    const pixel = (i: number): Rgba => [
        halfToFloat(raw[i * 4]),
        halfToFloat(raw[i * 4 + 1]),
        halfToFloat(raw[i * 4 + 2]),
        halfToFloat(raw[i * 4 + 3])
    ];
    return {
        width: target.width,
        height: target.height,
        pixel,
        count(predicate) {
            let n = 0;
            for (let i = 0; i < raw.length / 4; i++) {
                if (predicate(pixel(i))) n++;
            }
            return n;
        }
    };
}

const isMagenta = ([r, g, b]: Rgba): boolean => r > 0.8 && b > 0.8 && g < 0.2;
const isCovered = (rgba: Rgba): boolean => rgba[3] > 0;

/** 等到贴花的纹理真正落进槽位（数据 URL 纹理是异步解码的）。 */
async function waitForTexture(mapView: MapView, def: IDecalDef): Promise<boolean> {
    const deadline = Date.now() + TEXTURE_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (layerHost(mapView)?.decalTextures.has(def) === true) {
            return true;
        }
        await sleep(200);
    }
    return false;
}

/** 贴花层 RTT 回来（贴花重新启用后图谱重建，首帧才重新挂上）。 */
async function waitForLayer(mapView: MapView): Promise<boolean> {
    const deadline = Date.now() + TEXTURE_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (layerHost(mapView)?.decalLayerTarget !== undefined) {
            return true;
        }
        await sleep(200);
    }
    return false;
}

/** 纯色不透明贴图（canvas → 数据 URL）。 */
function solidTexture(cssColor: string): string {
    const canvas = document.createElement("canvas");
    canvas.width = 4;
    canvas.height = 4;
    const g = canvas.getContext("2d")!;
    g.fillStyle = cssColor;
    g.fillRect(0, 0, 4, 4);
    return canvas.toDataURL("image/png");
}

/** 四象限标定贴图（贴图坐标：u 向右、v 向下）：左上红、右上绿、左下蓝、右下黄。 */
function quadrantTexture(): string {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 256;
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#ff0000";
    g.fillRect(0, 0, 128, 128);
    g.fillStyle = "#00ff00";
    g.fillRect(128, 0, 128, 128);
    g.fillStyle = "#0000ff";
    g.fillRect(0, 128, 128, 128);
    g.fillStyle = "#ffff00";
    g.fillRect(128, 128, 128, 128);
    return canvas.toDataURL("image/png");
}

/** 贴花 def：广场局部 (0, 0) 处、贴花层里最后注册（= 最上层）。 */
function decalAt(mapView: MapView, altitude: number, half: number, texture: string): IDecalDef {
    return {
        position: plazaGeo(mapView, 0, 0, altitude),
        yaw: 0,
        size: [4, half, half],
        texture,
        tint: 0xffffff,
        opacity: 1,
        emissive: 0,
        fadeStart: 2000,
        fadeEnd: 8000
    };
}

function lookFrom(mapView: MapView, pose: IPose): void {
    mapView.lookAt({
        target: { latitude: pose.latitude, longitude: pose.longitude, altitude: pose.altitude },
        distance: pose.distance,
        tilt: pose.tilt,
        heading: pose.heading
    });
    mapView.update();
}

const DEFAULT_POSE: IPose = {
    latitude: CENTER.lat,
    longitude: CENTER.lng,
    altitude: PLATEAU_ALT,
    distance: VIEWS.plaza.distance ?? 640,
    tilt: VIEWS.plaza.tilt,
    heading: VIEWS.plaza.heading
};

/** 正上方机位：广场顶中心正上方 `OVERHEAD_DISTANCE` 处俯视，北朝上。 */
const OVERHEAD_POSE: IPose = {
    latitude: CENTER.lat,
    longitude: CENTER.lng,
    altitude: PLATEAU_ALT,
    distance: OVERHEAD_DISTANCE,
    tilt: 0,
    heading: 0
};

/**
 * 把相机钉到一个正上方机位执行 `body`，结束后原样还原机位。还原用引擎自己的机位
 * 描述（target + targetDistance + tilt + heading，`MapView.tilt = …` 这类 setter
 * 内部走的就是同一条 lookAt 路径）；描述不可用时退回页面默认机位。
 */
async function withOverheadPose<T>(
    mapView: MapView,
    pose: IPose,
    body: () => Promise<T>
): Promise<T> {
    const target = mapView.target;
    const { targetDistance } = mapView;
    const restorable =
        target.altitude !== undefined && Number.isFinite(targetDistance) && targetDistance > 0;
    const saved: IPose | null = restorable
        ? {
              latitude: target.latitude,
              longitude: target.longitude,
              altitude: target.altitude ?? 0,
              distance: targetDistance,
              tilt: mapView.tilt,
              heading: mapView.heading
          }
        : null;
    lookFrom(mapView, pose);
    try {
        await sleep(SETTLE_MS);
        return await body();
    } finally {
        lookFrom(mapView, saved ?? DEFAULT_POSE);
    }
}

/** 正上方机位下、距离相机 `distance` 处的平面上的米/像素。 */
function metersPerPixel(mapView: MapView, layer: ILayer, distance: number): number {
    const fov = (mapView.camera as { fov?: number }).fov;
    if (typeof fov !== "number") {
        throw new Error("the page camera has no vertical field of view");
    }
    return (2 * distance * Math.tan((fov * Math.PI) / 360)) / layer.height;
}

function pageMapView(): MapView | null {
    const w = window as unknown as { naniteTest?: { mapView?: MapView } };
    return w.naniteTest?.mapView ?? null;
}

const decalCoverageCase: NaniteTestCase = {
    name: "decalCoverage: a probe decal ON the plaza top covers its analytic footprint (±20%), the same box floating 200 m above the plaza contributes nothing (box culling), and postEffects.decals.enabled=false zeroes the layer (restored afterwards)",
    run: async () => {
        const mapView = pageMapView();
        const host = mapView === null ? null : layerHost(mapView);
        if (mapView === null || host === null || !host.config.decals.enabled) {
            return SKIPPED; // 页面没有开贴花
        }

        return withOverheadPose(mapView, OVERHEAD_POSE, async () => {
            // 贴花层是活的（页面自己的贴花在贡献）
            const live = await readLayer(mapView);
            if (live === null) {
                return "the decal layer RTT is missing although decals are enabled";
            }
            const baseline = live.count(isCovered);
            if (baseline === 0) {
                return "the decal layer is entirely zero above the plaza with the page's own decals registered";
            }
            const mpp = metersPerPixel(mapView, live, OVERHEAD_DISTANCE);
            const sidePx = (PROBE_HALF * 2) / mpp;
            const expected = sidePx * sidePx;
            const texture = solidTexture("#ff00ff");

            // ---- 1) 探针贴在广场顶 ----
            const onSurface = decalAt(mapView, PLATEAU_ALT, PROBE_HALF, texture);
            mapView.addDecal(onSurface);
            try {
                if (!(await waitForTexture(mapView, onSurface))) {
                    return "the probe decal texture did not load within 10 s (data URL decode stalled)";
                }
                await sleep(SETTLE_MS);
                const layer = await readLayer(mapView);
                const onCount = layer === null ? 0 : layer.count(isMagenta);
                const error = Math.abs(onCount - expected) / expected;
                if (error > 0.2) {
                    return `a ${
                        PROBE_HALF * 2
                    } m probe on the plaza covers ${onCount} px, expected ${expected.toFixed(
                        0
                    )} px (${sidePx.toFixed(1)} px per side at ${mpp.toFixed(
                        4
                    )} m/px) — box extent or projection is off`;
                }
            } finally {
                mapView.removeDecal(onSurface);
            }

            // ---- 2) 同尺寸盒子悬在广场顶上方：盒内没有任何表面 ----
            const FLOAT_HEIGHT = 200;
            const floating = decalAt(mapView, PLATEAU_ALT + FLOAT_HEIGHT, PROBE_HALF, texture);
            mapView.addDecal(floating);
            try {
                if (!(await waitForTexture(mapView, floating))) {
                    return "the floating probe decal texture did not load within 10 s (data URL decode stalled)";
                }
                await sleep(SETTLE_MS);
                const layer = await readLayer(mapView);
                const floatingCount = layer === null ? 0 : layer.count(isMagenta);
                if (floatingCount !== 0) {
                    return `a probe box floating ${FLOAT_HEIGHT} m above the plaza still covers ${floatingCount} px — pixels outside the box receive the decal`;
                }
            } finally {
                mapView.removeDecal(floating);
            }

            // ---- 3) 关闭 → 零覆盖；恢复 → 回来 ----
            mapView.patchTheme({ postEffects: { decals: { enabled: false } } });
            await sleep(SETTLE_MS);
            const off = await readLayer(mapView);
            const offCount = off === null ? 0 : off.count(isCovered);
            mapView.patchTheme({ postEffects: { decals: { enabled: true } } });
            if (offCount !== 0) {
                return `decals disabled but the layer RTT still has ${offCount} covered pixels`;
            }
            if (!(await waitForLayer(mapView))) {
                return "decals re-enabled but the layer RTT did not come back";
            }
            await sleep(SETTLE_MS);
            const restored = await readLayer(mapView);
            const restoredCount = restored === null ? 0 : restored.count(isCovered);
            if (restoredCount === 0) {
                return "decals re-enabled but the layer RTT stayed zero — the composite input did not come back";
            }
            return null;
        });
    }
};

/** 四象限的线性色（贴图 sRGB 纯色 → 线性）。 */
const QUADRANT_COLORS = {
    red: [1, 0, 0],
    green: [0, 1, 0],
    blue: [0, 0, 1],
    yellow: [1, 1, 0]
} as const;
type QuadrantColor = keyof typeof QUADRANT_COLORS;

/** 取样点离哪种象限色最近；同时返回到该色的最大分量偏差。 */
function classify([r, g, b]: Rgba): { color: QuadrantColor; deviation: number } {
    let best: { color: QuadrantColor; deviation: number } = { color: "red", deviation: Infinity };
    for (const color of Object.keys(QUADRANT_COLORS) as QuadrantColor[]) {
        const reference = QUADRANT_COLORS[color];
        const deviation = Math.max(
            Math.abs(r - reference[0]),
            Math.abs(g - reference[1]),
            Math.abs(b - reference[2])
        );
        if (deviation < best.deviation) {
            best = { color, deviation };
        }
    }
    return best;
}

const decalOrientationCase: NaniteTestCase = {
    name: "decalOrientation: at yaw 0 the texture lies as authored seen from above with north up (top-left→NW, top-right→NE, bottom-left→SW, bottom-right→SE — not mirrored), and yaw +90° turns the pattern counter-clockwise",
    run: async () => {
        const mapView = pageMapView();
        const host = mapView === null ? null : layerHost(mapView);
        if (mapView === null || host === null || !host.config.decals.enabled) {
            return SKIPPED; // 页面没有开贴花
        }

        return withOverheadPose(mapView, OVERHEAD_POSE, async () => {
            const calibration = decalAt(mapView, PLATEAU_ALT, CALIBRATION_HALF, quadrantTexture());
            mapView.addDecal(calibration);
            try {
                if (!(await waitForTexture(mapView, calibration))) {
                    return "the calibration decal texture did not load within 10 s (data URL decode stalled)";
                }
                /** 读四个象限中心区的颜色并核对期望（[NW, NE, SW, SE]）。 */
                const check = async (
                    expected: readonly QuadrantColor[]
                ): Promise<string | null> => {
                    await sleep(SETTLE_MS);
                    const layer = await readLayer(mapView);
                    if (layer === null) {
                        return "the decal layer RTT is missing although decals are enabled";
                    }
                    const cx = Math.floor(layer.width / 2);
                    const cy = Math.floor(layer.height / 2);
                    const off = Math.round(
                        (QUADRANT_SAMPLE * CALIBRATION_HALF * 2) /
                            metersPerPixel(mapView, layer, OVERHEAD_DISTANCE)
                    );
                    const samples = {
                        NW: layer.pixel((cy - off) * layer.width + (cx - off)),
                        NE: layer.pixel((cy - off) * layer.width + (cx + off)),
                        SW: layer.pixel((cy + off) * layer.width + (cx - off)),
                        SE: layer.pixel((cy + off) * layer.width + (cx + off))
                    };
                    const seen = {
                        NW: classify(samples.NW),
                        NE: classify(samples.NE),
                        SW: classify(samples.SW),
                        SE: classify(samples.SE)
                    };
                    const corners = ["NW", "NE", "SW", "SE"] as const;
                    for (let i = 0; i < corners.length; i++) {
                        const corner = corners[i];
                        if (seen[corner].color !== expected[i] || seen[corner].deviation > 0.15) {
                            return `${corner} reads ${JSON.stringify(samples[corner])} (nearest ${
                                seen[corner].color
                            }), expected ${expected[i]} — seen ${JSON.stringify(seen)}`;
                        }
                    }
                    return null;
                };

                // 贴图原样：左上→西北、右上→东北、左下→西南、右下→东南
                const yaw0 = await check(["red", "green", "blue", "yellow"]);
                if (yaw0 !== null) {
                    return `at yaw 0: ${yaw0}`;
                }
                // 逆时针转 90°：右上→西北、右下→东北、左上→西南、左下→东南
                calibration.yaw = Math.PI / 2;
                mapView.addDecal(calibration); // 已注册的 def 原地更新
                const yaw90 = await check(["green", "yellow", "red", "blue"]);
                if (yaw90 !== null) {
                    return `at yaw +90°: ${yaw90}`;
                }
                return null;
            } finally {
                mapView.removeDecal(calibration);
            }
        });
    }
};

const decalTerrainCase: NaniteTestCase = {
    name: "decalTerrain: on the sloped terrain, a decal whose box depth is derived from the elevation data covers the whole footprint (≥90% of the inset footprint at full alpha), while a 5 m deep box at the same spot misses more than half of it (box culling against relief)",
    run: async () => {
        const mapView = pageMapView();
        const host = mapView === null ? null : layerHost(mapView);
        if (mapView === null || host === null || !host.config.decals.enabled) {
            return SKIPPED; // 页面没有开贴花
        }
        // 高程数据随可见瓦片流式加载：等到足迹内采得到为止
        const spec = TERRAIN_DECALS[0];
        const deadline = Date.now() + TERRAIN_DATA_TIMEOUT_MS;
        let relief = terrainRelief(mapView, spec.x, spec.y, spec.half);
        while (relief === null && Date.now() < deadline) {
            await sleep(500);
            relief = terrainRelief(mapView, spec.x, spec.y, spec.half);
        }
        if (relief === null) {
            return SKIPPED; // 高程数据没到（离线 / 瓦片源不可用）
        }
        const box = terrainBox(relief, spec.half);
        const center = plazaGeo(mapView, spec.x, spec.y, box.altitude);
        const pose: IPose = {
            latitude: center.latitude,
            longitude: center.longitude,
            altitude: box.altitude,
            distance: TERRAIN_OVERHEAD_DISTANCE,
            tilt: 0,
            heading: 0
        };
        return withOverheadPose(mapView, pose, async () => {
            const probe: IDecalDef = {
                position: center,
                yaw: 0,
                size: box.size,
                texture: solidTexture("#ff00ff"),
                tint: 0xffffff,
                opacity: 1,
                emissive: 0,
                fadeStart: 2000,
                fadeEnd: 8000
            };
            mapView.addDecal(probe);
            try {
                if (!(await waitForTexture(mapView, probe))) {
                    return "the terrain probe decal texture did not load within 10 s (data URL decode stalled)";
                }
                /** 内缩足迹方框内被洋红探针覆盖的像素比例。 */
                const covered = async (): Promise<number | string> => {
                    await sleep(SETTLE_MS);
                    const layer = await readLayer(mapView);
                    if (layer === null) {
                        return "the decal layer RTT is missing although decals are enabled";
                    }
                    const mpp = metersPerPixel(mapView, layer, TERRAIN_OVERHEAD_DISTANCE);
                    const cx = Math.floor(layer.width / 2);
                    const cy = Math.floor(layer.height / 2);
                    const halfPx = Math.round((spec.half * FOOTPRINT_INSET) / mpp);
                    let covered = 0;
                    let total = 0;
                    for (let y = cy - halfPx; y <= cy + halfPx; y++) {
                        for (let x = cx - halfPx; x <= cx + halfPx; x++) {
                            total++;
                            if (isMagenta(layer.pixel(y * layer.width + x))) {
                                covered++;
                            }
                        }
                    }
                    return covered / total;
                };

                // ---- 1) 盒深盖住起伏：足迹内处处全权重 ----
                const deep = await covered();
                if (typeof deep === "string") {
                    return deep;
                }
                if (deep < 0.9) {
                    return `a box ${box.size[0].toFixed(0)} m deep (derived from a ${(
                        relief.max - relief.min
                    ).toFixed(0)} m relief) covers only ${(deep * 100).toFixed(
                        1
                    )}% of the footprint on the terrain`;
                }

                // ---- 2) 对照：同一位置换成 5 m 浅盒 → 只剩中位高度附近一条窄带 ----
                probe.size = [SHALLOW_DEPTH, spec.half, spec.half];
                mapView.addDecal(probe); // 已注册的 def 原地更新
                const shallow = await covered();
                if (typeof shallow === "string") {
                    return shallow;
                }
                if (shallow > 0.5) {
                    return `a ${SHALLOW_DEPTH} m deep box still covers ${(shallow * 100).toFixed(
                        1
                    )}% of the footprint — either box culling ignores relief or the site is flat`;
                }
                return null;
            } finally {
                mapView.removeDecal(probe);
            }
        });
    }
};

export const decalKernelCases: readonly NaniteTestCase[] = [
    decalCoverageCase,
    decalOrientationCase,
    decalTerrainCase
];
