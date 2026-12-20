/* Copyright (C) 2026 flywave.gl contributors */

/**
 * FSR camera-motion quality probe.
 *
 * A minimal synthetic scene (one anchored GLB over a ground slab, no tiles,
 * terrain or atmosphere) for the question "why does image quality drop when
 * the camera moves?" Two independent causes are separated by URL knobs:
 *
 *  - `?dr=1|0`   FSR dynamic-resolution heuristic on/off (default on, the
 *               engine default). When on, the scene pass renders below the
 *               display resolution and the fraction is reported live.
 *  - `?speed=<deg/s>` programmatic heading orbit (0 = static camera).
 *  - `?ratio=<n>` fixed upscale ratio while dr=0 (default 1.5).
 *  - `?aa=fsr|smaa|none` antialiasing mode (default fsr).
 *
 * `window.__cameraQuality` exposes `mapView`, `state`, `snapshot` (live
 * fraction + GPU probe + fps) and `capture` (canvas crop PNG + edge/temporal
 * metrics) for browser-automation A/B captures.
 */

import {
    type MapAnchor,
    type Theme,
    GeoCoordinates,
    MapView,
    MapViewEventNames
} from "@flywave/flywave.gl";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import * as THREE from "three/webgpu";

import { createExampleMap } from "../common";

const MODEL_URL = "http://127.0.0.1/complex.glb";
const SITE = { lat: 36.6512, lng: 117.12 };
const MODEL_SIZE_M = 60;
const TILT_DEG = 68;

const query = new URLSearchParams(window.location.search);
function numberParam(name: string, fallback: number): number {
    const raw = query.get(name);
    if (raw == null || raw.trim() === "") return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
}
function aaParam(): "fsr" | "smaa" | "none" {
    const raw = query.get("aa");
    return raw === "smaa" || raw === "none" ? raw : "fsr";
}

const state = {
    aa: aaParam(),
    dr: query.get("dr") !== "0",
    ratio: Math.min(4, Math.max(1, numberParam("ratio", 1.5))),
    speed: numberParam("speed", 45)
};

let mapView: MapView;
let canvasEl: HTMLCanvasElement;
let orbitDistance = 100;
let orbitHeading = 0;
let fps = 0;
let fpsFrames = 0;
let fpsWindowStart = performance.now();
let status = "starting";

function vrm(): any {
    return (mapView.mapRenderingManager as any)?.viewRenderManager ?? null;
}

function orbitLookAt(): void {
    mapView.lookAt({
        target: { latitude: SITE.lat, longitude: SITE.lng, altitude: 0 },
        distance: orbitDistance,
        tilt: TILT_DEG,
        heading: orbitHeading
    });
}

async function placeModel(): Promise<void> {
    const gltf = await new GLTFLoader().loadAsync(MODEL_URL);
    const scene = gltf.scene;
    const box = new THREE.Box3().setFromObject(scene);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const scale = MODEL_SIZE_M / Math.max(size.x, size.z, 1e-6);
    scene.scale.setScalar(scale);
    scene.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale);
    const upright = new THREE.Group();
    upright.rotation.x = Math.PI / 2;
    upright.add(scene);

    const holder = new THREE.Group() as MapAnchor<THREE.Group>;
    const rad = Math.PI / 180;
    const east = new THREE.Vector3(-Math.sin(SITE.lng * rad), Math.cos(SITE.lng * rad), 0);
    const up = new THREE.Vector3(
        Math.cos(SITE.lat * rad) * Math.cos(SITE.lng * rad),
        Math.cos(SITE.lat * rad) * Math.sin(SITE.lng * rad),
        Math.sin(SITE.lat * rad)
    );
    holder.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(east, up.clone().cross(east), up));
    holder.add(upright);
    const ground = new THREE.Mesh(
        new THREE.BoxGeometry(MODEL_SIZE_M * 4, MODEL_SIZE_M * 4, 1),
        new THREE.MeshStandardNodeMaterial({ color: new THREE.Color(0x9aa0a8), roughness: 1 })
    );
    ground.position.setZ(-0.5);
    holder.add(ground);
    holder.anchor = new GeoCoordinates(SITE.lat, SITE.lng, 0);
    mapView.mapAnchors.add(holder);
}

interface Snapshot {
    aa: string;
    dr: boolean;
    ratio: number;
    speed: number;
    fraction: number;
    sceneScale: number;
    gpuSamplesMs: number[];
    gpuLastMs: number;
    budgetMs: number;
    headroom: number;
    fps: number;
    status: string;
}

function snapshot(): Snapshot {
    const manager = vrm();
    const dr = manager?.m_dynamicResolution;
    const probe = manager?.m_gpuFrameCost;
    return {
        aa: state.aa,
        dr: state.dr,
        ratio: state.ratio,
        speed: state.speed,
        fraction: manager?.dynamicResolutionFraction ?? Number.NaN,
        sceneScale: manager?.m_dynamicResolutionScale ?? Number.NaN,
        gpuSamplesMs: (probe?.samples ?? []).map((v: number) => +v.toFixed(2)),
        gpuLastMs: +(probe?.perFrameMs ?? 0).toFixed(2),
        budgetMs: dr?.m_settings?.frameTimeBudgetMs ?? 0,
        headroom: dr?.m_settings?.targetedHeadRoom ?? 0,
        fps: +fps.toFixed(1),
        status
    };
}

/** Central crop PNG + edge/temporal metrics, same shape as the motion-alias probe. */
function capture(): Promise<Record<string, unknown>> {
    return new Promise(resolve => {
        requestAnimationFrame(() => {
            const w = Math.round(canvasEl.width * 0.44);
            const h = Math.round(canvasEl.height * 0.42);
            const x = Math.round((canvasEl.width - w) / 2);
            const y = Math.round(canvasEl.height * 0.3);
            const c = document.createElement("canvas");
            c.width = w;
            c.height = h;
            const ctx = c.getContext("2d")!;
            ctx.drawImage(canvasEl, x, y, w, h, 0, 0, w, h);
            const data = ctx.getImageData(0, 0, w, h).data;
            let edges = 0;
            let sum = 0;
            for (let py = 1; py < h; py++) {
                for (let px = 1; px < w; px++) {
                    const i = (py * w + px) * 4;
                    let min = 255;
                    let max = 0;
                    for (let k = 0; k < 3; k++) {
                        const v = data[i + k];
                        if (v < min) min = v;
                        if (v > max) max = v;
                    }
                    if (max - min > 24) edges++;
                    sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
                }
            }
            const n = (w - 1) * (h - 1);
            resolve({
                png: c.toDataURL("image/png"),
                crop: { x, y, width: w, height: h },
                edgeRatio: +((100 * edges) / n).toFixed(3),
                meanLuma: +(sum / n).toFixed(2),
                frame: 0,
                ...snapshot()
            });
        });
    });
}

async function main(): Promise<void> {
    canvasEl = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const { mapView: view } = await createExampleMap(canvasEl, {
        themeObject: {
            clearColor: "#262b33",
            enableShadows: false,
            atmosphere: { enabled: false },
            lights: [
                { type: "ambient", name: "probe-ambient", color: "#9aa4b4", intensity: 0.6 },
                {
                    type: "directional",
                    name: "probe-sun",
                    color: "#fff2dc",
                    intensity: 2.0,
                    direction: { x: 0.4, y: -0.7, z: 0.6 }
                }
            ],
            postEffects: {
                antialiasing: state.aa,
                fsr: {
                    ratio: state.ratio,
                    sharpness: 0.8,
                    dynamicResolution: { enabled: state.dr }
                }
            }
        } satisfies Theme,
        lookAt: {
            target: { lat: SITE.lat, lng: SITE.lng, alt: 0 },
            distance: 120,
            tilt: TILT_DEG,
            heading: 0
        },
        controls: false
    });
    mapView = view;
    status = "loading model";

    const hud = document.createElement("div");
    hud.style.cssText =
        "position:fixed;left:14px;bottom:14px;padding:8px 12px;background:rgba(8,10,14,.84);" +
        "border:1px solid rgba(255,255,255,.12);border-radius:9px;color:#cfd8e3;" +
        "font:12px/1.5 ui-monospace,Menlo,monospace;z-index:6;pointer-events:none;";
    document.body.appendChild(hud);

    await placeModel();
    const fovRad = THREE.MathUtils.degToRad(mapView.camera.fov);
    orbitDistance = ((MODEL_SIZE_M / 2 / Math.tan(fovRad / 2)) * 0.9) / 1;
    orbitLookAt();
    mapView.update();
    status = "ready";

    let last = performance.now();
    const tick = (): void => {
        const now = performance.now();
        const delta = Math.min((now - last) / 1000, 0.1);
        last = now;
        if (state.speed !== 0) {
            orbitHeading = (orbitHeading + state.speed * delta) % 360;
            orbitLookAt();
        }
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);

    mapView.addEventListener(MapViewEventNames.AfterRender, () => {
        fpsFrames++;
        const now = performance.now();
        const span = now - fpsWindowStart;
        if (span >= 500) {
            fps = (fpsFrames * 1000) / span;
            fpsFrames = 0;
            fpsWindowStart = now;
        }
        const s = snapshot();
        hud.textContent =
            `aa=${s.aa} dr=${s.dr} ratio=${s.ratio} speed=${s.speed}deg/s\n` +
            `fraction=${Number.isFinite(s.fraction) ? s.fraction.toFixed(3) : "n/a"} ` +
            `sceneScale=${Number.isFinite(s.sceneScale) ? s.sceneScale.toFixed(3) : "n/a"}\n` +
            `gpuLast=${s.gpuLastMs}ms budget=${s.budgetMs.toFixed(1)}ms headroom=${s.headroom} ` +
            `fps=${s.fps}\nstatus=${s.status}`;
    });
    mapView.beginAnimation();

    (window as unknown as { __cameraQuality: object }).__cameraQuality = {
        mapView,
        state,
        snapshot,
        capture,
        setSpeed: (v: number): Snapshot => {
            state.speed = Number(v);
            return snapshot();
        },
        setDr: (on: boolean): Snapshot => {
            state.dr = !!on;
            mapView.patchTheme({
                postEffects: {
                    antialiasing: state.aa,
                    fsr: {
                        ratio: state.ratio,
                        sharpness: 0.8,
                        dynamicResolution: { enabled: state.dr }
                    }
                }
            });
            return snapshot();
        }
    };
}

main().catch((error: unknown) => {
    status = `error: ${error instanceof Error ? error.message : String(error)}`;
    console.error("fsr-camera-quality failed:", error);
});
