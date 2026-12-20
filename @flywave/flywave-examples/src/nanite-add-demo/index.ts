/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Nanite hot-add demo (multi-asset): several DIFFERENT tree assets are listed
 * in the panel; the first asset loads at boot, the rest load lazily on their
 * first click. That makes the cost structure directly observable:
 *   - first click on a NEW asset = full first load (download + unpack + TSL
 *     build + texture upload + GPU pipeline compile) -> visible stall;
 *   - every later click on the SAME asset = instantiate the shared asset
 *     (~0 ms, no new requests).
 * The panel prints per-add sync cost, the following frame-time window, and a
 * live .nanite request counter.
 */

import {
    type MapView,
    type NaniteMesh,
    ellipsoidProjection,
    GeoCoordinates,
    NaniteLoader
} from "@flywave/flywave.gl";
import { Group, Mesh, MeshStandardNodeMaterial, PlaneGeometry, Vector3 } from "three/webgpu";

import { createExampleMap, logExampleInfo } from "../common";

/** Flat open-water bench site (same as nanite-test). */
const ANCHOR = { lat: 37.4, lng: 123.8, alt: 2 };

/** Default assets: two DIFFERENT trees from the vegetation dataset (nginx:80).
 * `?url=` keeps single-asset mode; `?urls=a,b` picks the full list. */
const DEFAULT_URLS =
    "http://127.0.0.1/植被/nanite/tree.nanite,http://127.0.0.1/植被/nanite/tree-3.nanite";
const ASSET_URLS = (() => {
    const params = new URLSearchParams(window.location.search);
    const list = params.get("url") ?? params.get("urls") ?? DEFAULT_URLS;
    return list
        .split(",")
        .map(entry => entry.trim())
        .filter(Boolean);
})();

/** Asset i's instances ring around a centre stepped along local X (metres). */
const CENTER_STEP = 24;
const GOLDEN_ANGLE = 2.39996323;
const RING_RADIUS = 15;

/** Frames sampled per add to expose any stall the click might have caused. */
const WINDOW_FRAMES = 45;

interface AssetSlot {
    url: string;
    name: string;
    index: number;
    tree: NaniteMesh | null;
    loading: boolean;
    firstLoadMs: number | null;
    requestsAtFirstLoad: string | null;
    addedCount: number;
    statusEl: HTMLElement;
    buttons: HTMLButtonElement[];
}

declare global {
    interface Window {
        __naniteAddDemo?: {
            mapView: MapView;
            addOf(index: number, count: number): void;
            clearAdded(): void;
            stats(): Array<{
                name: string;
                loaded: boolean;
                firstLoadMs: number | null;
                added: number;
            }>;
        };
    }
}

function assetName(url: string): string {
    return url.split("/").pop()?.replace(/\.nanite$/, "") ?? url;
}

function naniteRequestCount(): number {
    return performance.getEntriesByType("resource").filter(entry => /\.nanite/.test(entry.name))
        .length;
}

function el(tag: string, css: string, text?: string): HTMLElement {
    const node = document.createElement(tag);
    node.style.cssText = css;
    if (text !== undefined) {
        node.textContent = text;
    }
    return node;
}

async function sampleFrames(frames: number): Promise<{ medianMs: number; maxMs: number }> {
    const deltas: number[] = [];
    let last = performance.now();
    for (let i = 0; i < frames; i++) {
        await new Promise<void>(resolve => {
            requestAnimationFrame(() => resolve());
        });
        const now = performance.now();
        deltas.push(now - last);
        last = now;
    }
    const sorted = [...deltas].sort((a, b) => a - b);
    return {
        medianMs: sorted[Math.floor(sorted.length / 2)],
        maxMs: sorted[sorted.length - 1]
    };
}

async function main(): Promise<void> {
    const params = new URLSearchParams(window.location.search);
    const planar = params.get("planar") === "1";
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const { mapView } = await createExampleMap(canvas, {
        projection: planar ? "mercator" : "globe",
        themeObject: {
            extends: planar ? "resources/tilezen_base.json" : "resources/tilezen_base_globe.json",
            // Fixed bench lights (same as nanite-test): without them the PBR
            // foliage renders black once the atmosphere sun is absent.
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
            // SMAA (no history): keeps frame times deterministic for the
            // per-add measurement; FSR dynamic resolution would add noise.
            postEffects: { antialiasing: "smaa" as const },
            // The shadow switch must live in the theme: the async theme load
            // resets MapView.shadowsEnabled from it.
            enableShadows: params.get("shadows") !== "0"
        },
        enableNativeWebglAntialias: false,
        lookAt: {
            target: { lat: ANCHOR.lat, lng: ANCHOR.lng, alt: 0 },
            distance: Number.parseFloat(params.get("dist") ?? "") || (ASSET_URLS.length > 1 ? 85 : 60),
            tilt: Number.parseFloat(params.get("tilt") ?? "") || 55,
            heading: Number.parseFloat(params.get("heading") ?? "") || 135
        }
    });
    logExampleInfo("nanite-add-demo", mapView);

    // One tangent frame at the anchor; everything lives in its local Z-up
    // space (same convention as nanite-test).
    const group = Object.assign(new Group(), {
        anchor: new GeoCoordinates(ANCHOR.lat, ANCHOR.lng, ANCHOR.alt)
    });
    const upDir = planar
        ? new Vector3(0, 0, 1)
        : ellipsoidProjection
              .projectPoint(new GeoCoordinates(ANCHOR.lat, ANCHOR.lng, ANCHOR.alt), new Vector3())
              .normalize();
    group.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), upDir);
    mapView.mapAnchors.add(group);

    // Receiver ground sized to cover every asset centre plus its ring.
    const groundWidth = 40 + CENTER_STEP * ASSET_URLS.length;
    const ground = new Mesh(
        new PlaneGeometry(groundWidth, 110),
        new MeshStandardNodeMaterial({ color: 0x8f9aa8, roughness: 0.95, metalness: 0 })
    );
    ground.receiveShadow = true;
    ground.position.set((-CENTER_STEP * (ASSET_URLS.length - 1)) / 2, 0, 0);
    group.add(ground);

    // ─── UI panel ────────────────────────────────────────────────────────
    const panel = el(
        "div",
        [
            "position:absolute",
            "top:12px",
            "right:12px",
            "z-index:10",
            "width:400px",
            "color:#eee",
            "font:12px/1.6 monospace",
            "background:rgba(15,18,24,0.82)",
            "padding:12px 14px",
            "border-radius:6px",
            "text-align:left"
        ].join(";")
    );
    panel.appendChild(
        el("div", "font-weight:bold;font-size:13px;margin-bottom:4px", "Nanite 热添加（多资产）")
    );
    panel.appendChild(
        el(
            "div",
            "color:#9ab;margin-bottom:10px",
            "首次添加新资产 = 全额首载（下载+解包+编译），会卡；同款再加 = 近零成本"
        )
    );

    const counterLine = el("div", "margin-bottom:8px;color:#cde");
    panel.appendChild(counterLine);
    const assetRows = el("div", "margin-bottom:10px");
    panel.appendChild(assetRows);
    const logBox = el("div", "border-top:1px solid #345;padding-top:8px;color:#bca");
    panel.appendChild(logBox);
    document.body.appendChild(panel);

    const buttonCss =
        "padding:4px 10px;background:#2c62d9;color:#fff;border:0;border-radius:4px;font:12px monospace;cursor:pointer";

    // ─── Assets ──────────────────────────────────────────────────────────
    const loader = new NaniteLoader();
    const slots: AssetSlot[] = [];
    const added: Array<{ instance: NaniteMesh; slot: AssetSlot }> = [];
    const logLines: string[] = [];

    function appendLog(line: string): void {
        logLines.unshift(line);
        if (logLines.length > 10) {
            logLines.length = 10;
        }
        logBox.textContent = logLines.join("\n");
    }

    function refreshCounters(): void {
        const loaded = slots.filter(slot => slot.tree !== null).length;
        counterLine.textContent = `已加载资产 ${loaded}/${slots.length} · 实例 ${added.length + loaded} · .nanite 请求 ${naniteRequestCount()}`;
    }

    function setRowEnabled(slot: AssetSlot, enabled: boolean): void {
        for (const button of slot.buttons) {
            button.disabled = !enabled;
            button.style.opacity = enabled ? "1" : "0.5";
        }
    }

    function setStatus(slot: AssetSlot, text: string): void {
        slot.statusEl.textContent = text;
    }

    const clearButton = el(
        "button",
        `${buttonCss};background:#a33;margin-bottom:10px`,
        "清空全部添加"
    ) as HTMLButtonElement;
    clearButton.addEventListener("click", () => {
        const removed = added.length;
        for (const entry of added) {
            group.remove(entry.instance);
        }
        added.length = 0;
        for (const slot of slots) {
            slot.addedCount = 0;
            if (slot.tree) {
                setStatus(slot, `首载 ${Math.round(slot.firstLoadMs ?? 0)}ms · 已添加 0`);
            }
        }
        refreshCounters();
        appendLog(`已移除 ${removed} 个添加实例`);
    });
    panel.insertBefore(clearButton, assetRows);

    for (const [index, url] of ASSET_URLS.entries()) {
        const slot: AssetSlot = {
            url,
            name: assetName(url),
            index,
            tree: null,
            loading: false,
            firstLoadMs: null,
            requestsAtFirstLoad: null,
            addedCount: 0,
            statusEl: el("span", "color:#cde"),
            buttons: []
        };

        const row = el("div", "display:flex;align-items:center;gap:8px;margin-bottom:6px");
        const label = el(
            "span",
            "width:90px;color:#fff;overflow:hidden;text-overflow:ellipsis",
            slot.name
        );
        const addButton = el("button", buttonCss, "添加") as HTMLButtonElement;
        const addFiveButton = el("button", buttonCss, "×5") as HTMLButtonElement;
        slot.buttons = [addButton, addFiveButton];
        addButton.addEventListener("click", () => {
            void addOf(slot, 1);
        });
        addFiveButton.addEventListener("click", () => {
            void addOf(slot, 5);
        });
        row.appendChild(label);
        row.appendChild(addButton);
        row.appendChild(addFiveButton);
        row.appendChild(slot.statusEl);
        assetRows.appendChild(row);
        slots.push(slot);
    }

    function addInstanceOf(slot: AssetSlot): void {
        if (!slot.tree) {
            return;
        }
        const ordinal = slot.addedCount + 1;
        const start = performance.now();
        const instance = slot.tree.instantiate();
        const center = -CENTER_STEP * slot.index;
        const angle = ordinal * GOLDEN_ANGLE;
        instance.position.set(
            center + RING_RADIUS * Math.cos(angle),
            0,
            RING_RADIUS * Math.sin(angle)
        );
        instance.castShadow = true;
        instance.receiveShadow = true;
        group.add(instance);
        const syncMs = performance.now() - start;
        slot.addedCount += 1;
        added.push({ instance, slot });
        const firstTouch =
            slot.firstLoadMs !== null && ordinal === 1
                ? ` · 首载 ${Math.round(slot.firstLoadMs)}ms（请求 ${slot.requestsAtFirstLoad ?? ""}）`
                : "";
        const requestsAtAdd = naniteRequestCount();
        setStatus(slot, `已添加 ${slot.addedCount}`);
        refreshCounters();
        void sampleFrames(WINDOW_FRAMES).then(stats => {
            const flagged = stats.maxMs > 100 ? " ⚠ 长帧" : "";
            appendLog(
                `#${ordinal}[${slot.name}]${firstTouch} · 同步 ${syncMs.toFixed(2)}ms · ` +
                    `后${WINDOW_FRAMES}帧 中位 ${stats.medianMs.toFixed(1)} / 最大 ` +
                    `${stats.maxMs.toFixed(1)}ms · 请求 ${requestsAtAdd}${flagged}`
            );
        });
    }

    async function addOf(slot: AssetSlot, count: number): Promise<void> {
        if (!slot.tree) {
            if (slot.loading) {
                return;
            }
            slot.loading = true;
            setRowEnabled(slot, false);
            setStatus(slot, "加载中…（下载+解包+编译）");
            const requestsBefore = naniteRequestCount();
            const loadStart = performance.now();
            try {
                slot.tree = await loader.load(slot.url);
            } catch (error) {
                setStatus(slot, `加载失败: ${String(error).slice(0, 60)}`);
                slot.loading = false;
                setRowEnabled(slot, true);
                appendLog(`[${slot.name}] 加载失败: ${String(error).slice(0, 120)}`);
                return;
            }
            slot.firstLoadMs = performance.now() - loadStart;
            slot.requestsAtFirstLoad = `${requestsBefore}→${naniteRequestCount()}`;
            slot.loading = false;
            setRowEnabled(slot, true);
            appendLog(
                `[${slot.name}] 首次加载完成: ${Math.round(slot.firstLoadMs)}ms（请求 ` +
                    `${slot.requestsAtFirstLoad}）；下方帧窗口含首次渲染编译`
            );
        }
        for (let i = 0; i < count; i++) {
            addInstanceOf(slot);
        }
        refreshCounters();
    }

    // First asset loads at boot; its base tree sits at the local origin so the
    // bench always has one visible tree per loaded asset.
    const first = slots[0];
    const bootStart = performance.now();
    first.tree = await loader.load(first.url);
    first.firstLoadMs = performance.now() - bootStart;
    first.requestsAtFirstLoad = `0→${naniteRequestCount()}`;
    first.tree.castShadow = true;
    first.tree.receiveShadow = true;
    group.add(first.tree);
    setStatus(first, `首载 ${Math.round(first.firstLoadMs ?? 0)}ms · 已添加 0`);
    refreshCounters();
    appendLog(`[${first.name}] 启动加载完成: ${Math.round(first.firstLoadMs ?? 0)}ms`);

    window.__naniteAddDemo = {
        mapView,
        addOf: (index, count) => {
            void addOf(slots[index], count);
        },
        clearAdded: () => {
            clearButton.click();
        },
        stats: () =>
            slots.map(slot => ({
                name: slot.name,
                loaded: slot.tree !== null,
                firstLoadMs: slot.firstLoadMs,
                added: slot.addedCount
            }))
    };

    // Continuous frames: the panel measures deltas against this loop.
    const tick = (): void => {
        requestAnimationFrame(tick);
        try {
            mapView.update();
        } catch (error) {
            appendLog(`frame failed: ${String(error)}`);
        }
    };
    requestAnimationFrame(tick);
}

void main().catch((error: unknown) => {
    const banner = document.createElement("div");
    banner.style.cssText =
        "position:absolute;top:8px;left:8px;z-index:10;color:#f88;font:12px monospace;background:rgba(0,0,0,.8);padding:8px";
    banner.textContent = `nanite-add-demo failed: ${String(error)}`;
    document.body.appendChild(banner);
});
