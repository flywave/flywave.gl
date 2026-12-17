/* Copyright (C) 2025 flywave.gl contributors */

/**
 * FSR motion-period aliasing repro page.
 *
 * Reproduces the "edges crawl while the camera moves, sharpen shortly after
 * it stops" behaviour of the engine's default AA: the vendored pmndrs/upscaler
 * temporal path at a fixed ratio, with its UE-TSR-style history weight clamp
 * (`alpha >= 1 - amplitude * clamp(pixelVelocity / pixelSpeed, 0, 1)`). Under
 * motion nearly every pixel exceeds the 0.5 display-px/frame full-clamp
 * velocity, the current-frame weight jumps to >= 75%, the temporal
 * accumulation effectively stops, and the low-resolution scene pass's raw
 * aliasing shows through; at rest the accumulation recovers over ~24 frames.
 *
 * The scene is deliberately synthetic and data-free (one anchored GLB over a
 * ground slab, plain lights, no streamed tiles): nothing but the AA path
 * differs between runs. Knobs arrive as URL query parameters and are mirrored
 * in the HUD:
 *  - `?aa=fsr|smaa|none`   AA mode (default fsr)
 *  - `?ratio=1.5`          fixed FSR upscale ratio (1.0 = native resolution)
 *  - `?clamp=0.75`         historyWeightAmplitude (0 disables the clamp)
 *  - `?speed=45`           orbit angular speed in deg/s (0 = static camera)
 *
 * `window.__motionAlias` exposes the map view plus `setClamp` / `setRatio` /
 * `setAA` / `setSpeed` / `capture` for CDP-driven measurement. `capture`
 * reads the WebGPU canvas inside the frame's task (the only window in which
 * drawImage returns the presented frame) and computes both metrics: the
 * 3x3-luma-gradient edge ratio and the frame-to-frame temporal diff ratio.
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

import { applyPanelStyle, createExampleGui, createExampleMap } from "../common";

/** The repro model (served from the local static host, CORS opened). */
const MODEL_URL = "http://127.0.0.1/complex.glb";

/** Anchor site. The theme carries no datasources, so nothing streams here. */
const SITE = { lat: 36.6512, lng: 117.12 };

/** The model is normalized so its largest horizontal extent is this many meters. */
const MODEL_SIZE_M = 60;

/** Ground slab side length as a multiple of the model footprint. */
const GROUND_FACTOR = 4;

/** Orbit tilt in degrees (flywave: 0 = nadir, 90 = horizon; ~70 shows facades). */
const TILT_DEG = 68;

/** Extra margin over the exact fit distance (model fills most of the frame). */
const DISTANCE_MARGIN = 0.9;

/** Mirrors the engine default (1.0 = full clamp at 0.5 display px of motion per frame). */
const PIXEL_SPEED = 1.0;

// ---- URL knobs ------------------------------------------------------------------------

const query = new URLSearchParams(window.location.search);

function numberParam(name: string, fallback: number): number {
    const raw = query.get(name);
    if (raw == null || raw.trim() === "") {
        return fallback;
    }
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
}

function aaParam(): "fsr" | "smaa" | "none" {
    const raw = query.get("aa");
    return raw === "smaa" || raw === "none" ? raw : "fsr";
}

const state = {
    antialiasing: aaParam(),
    ratio: Math.min(4, Math.max(1, numberParam("ratio", 1.5))),
    clamp: numberParam("clamp", 0.75),
    speed: numberParam("speed", 45),
    reactive: query.get("reactive") === "1"
};

// ---- globals --------------------------------------------------------------------------

let mapView: MapView;
let canvasEl: HTMLCanvasElement;
let orbitDistance = 100;
let orbitHeading = 0;
let frameCounter = 0;
let fps = 0;
let statusText = "starting";
const guiControllers: Array<{ updateDisplay(): unknown }> = [];

// ---- camera ---------------------------------------------------------------------------

/**
 * Drives the camera through the public lookAt with an altitude-carrying
 * target ({latitude, longitude, altitude}): a plain {lat, lng} shape would
 * DROP the altitude. The heading orbit keeps target/distance/tilt fixed, so
 * the only frame-to-frame change is the intended camera motion.
 */
function orbitLookAt(): void {
    mapView.lookAt({
        target: { latitude: SITE.lat, longitude: SITE.lng, altitude: 0 },
        distance: orbitDistance,
        tilt: TILT_DEG,
        heading: orbitHeading
    });
}

// ---- FSR clamp wiring -----------------------------------------------------------------

interface FsrSettingsLike {
    historyWeightAmplitude: number;
    historyWeightPixelSpeed: number;
}

interface FsrNodeLike {
    upscaler?: { settings: FsrSettingsLike; isReady?: boolean };
    reactiveTexture?: THREE.Texture | null;
    reactiveOpaqueColorTexture?: THREE.Texture | null;
}

function currentFsrNode(): FsrNodeLike | null {
    const manager = mapView.mapRenderingManager as unknown as {
        viewRenderManager?: { m_fsrNode?: FsrNodeLike };
    };
    return manager?.viewRenderManager?.m_fsrNode ?? null;
}

/**
 * Pushes the clamp knobs into the live upscaler's settings. The core re-reads
 * its settings snapshot at the start of every dispatch (`_startDispatch`
 * refreshes `_effectiveSettings` from `settings`, and the accumulate constants
 * are staged from that snapshot in the same dispatch), so a plain settings
 * write lands on the NEXT frame — no reconfigure, no texture re-point.
 *
 * A graph rebuild (AA mode / fixed-ratio change) recreates the node with the
 * default amplitude 0.75, so this is re-run after every patch AND idempotently
 * on every rendered frame.
 */
function syncFsrSettings(): boolean {
    const settings = currentFsrNode()?.upscaler?.settings;
    if (settings == null) {
        return false;
    }
    settings.historyWeightAmplitude = state.clamp;
    settings.historyWeightPixelSpeed = PIXEL_SPEED;
    return true;
}

// ---- reactive split probe ---------------------------------------------------------------

/** The scene-pass-sized split mask currently handed to the node, if any. */
let reactiveMask: THREE.CanvasTexture | null = null;
let reactiveMaskSize = "";

/**
 * `?reactive=1` (or the GUI toggle) builds a scene-pass-sized mask whose LEFT
 * half is white (fully reactive — flagged pixels snap to the current frame)
 * and right half black, and hands it to the live FSR node. The node forwards
 * it into the core's accumulate stage; a null texture keeps the core's 1×1
 * zero dummy (stock path). A graph rebuild recreates the node, so the
 * assignment re-runs every rendered frame (idempotent). The split lets one
 * capture compare both paths on the same frame.
 */
function syncReactive(): boolean {
    const node = currentFsrNode();
    if (node == null) {
        return false;
    }
    if (!state.reactive) {
        node.reactiveTexture = null;
        return true;
    }
    const vrm = mapView.mapRenderingManager.viewRenderManager;
    if (vrm?.getScenePassSize == null) {
        return false;
    }
    const size = vrm.getScenePassSize(new THREE.Vector2());
    // `?rxside=right` mirrors the split so the same content can be measured
    // on both sides across two runs (clean A/B on one building).
    const reactiveRight = query.get("rxside") === "right";
    const key = `${size.x}x${size.y}:${reactiveRight ? "r" : "l"}`;
    if (reactiveMask == null || reactiveMaskSize !== key) {
        const canvas = document.createElement("canvas");
        canvas.width = size.x;
        canvas.height = size.y;
        const g = canvas.getContext("2d");
        if (g == null) {
            return false;
        }
        const split = Math.floor(size.x / 2);
        g.fillStyle = "#ffffff";
        if (reactiveRight) {
            g.fillRect(split, 0, size.x - split, size.y);
            g.fillStyle = "#000000";
            g.fillRect(0, 0, split, size.y);
        } else {
            g.fillRect(0, 0, split, size.y);
            g.fillStyle = "#000000";
            g.fillRect(split, 0, size.x - split, size.y);
        }
        reactiveMask = new THREE.CanvasTexture(canvas);
        reactiveMask.name = "motionAliasReactiveMask";
        reactiveMaskSize = key;
    }
    node.reactiveTexture = reactiveMask;
    return true;
}

// ---- config push ----------------------------------------------------------------------

function applyAaState(): void {
    // dat.gui hands dropdown values back as strings — coerce before use.
    state.ratio = Number(state.ratio);
    mapView.patchTheme({
        postEffects: {
            antialiasing: state.antialiasing,
            fsr: {
                ratio: state.ratio,
                sharpness: 0.8,
                dynamicResolution: { enabled: false }
            }
        }
    });
    syncFsrSettings();
    syncReactive();
    guiControllers.forEach(controller => controller.updateDisplay());
    updateHud();
}

// ---- HUD ------------------------------------------------------------------------------

function updateHud(): void {
    const el = document.getElementById("motionAliasHud");
    if (el == null) {
        return;
    }
    const manager = mapView.mapRenderingManager;
    const vrm = manager?.viewRenderManager;
    let passText = "n/a";
    if (vrm?.getScenePassSize != null) {
        const size = vrm.getScenePassSize(new THREE.Vector2());
        passText = `${size.x}x${size.y}`;
    }
    const core = currentFsrNode()?.upscaler == null ? null : readCoreSize();
    const coreText = core == null ? "" : `  ·  core ${core[0]}x${core[1]}`;
    const status =
        state.antialiasing === "fsr" && currentFsrNode()?.upscaler?.isReady === false
            ? " (compiling)"
            : "";
    el.textContent =
        `aa=${state.antialiasing}${status}  ratio=${state.ratio.toFixed(2)}  ` +
        `clamp=${state.clamp}  rx=${state.reactive ? "split" : "off"}  ` +
        `speed=${state.speed}°/s  fps=${fps.toFixed(0)}  ` +
        `pass=${passText}${coreText}  ${statusText}`;
}

/** The core's render/display sizes, through the same cast the rail page uses. */
function readCoreSize(): [number, number] | null {
    const manager = mapView.mapRenderingManager as unknown as {
        viewRenderManager?: {
            m_fsrNode?: { upscaler?: { _core?: { renderWidth: number; renderHeight: number } } };
        };
    };
    const core = manager?.viewRenderManager?.m_fsrNode?.upscaler?._core;
    return core == null ? null : [core.renderWidth, core.renderHeight];
}

// ---- capture + metrics ----------------------------------------------------------------

interface CropRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

interface CaptureResult {
    /** Crop rect in canvas backing-store pixels. */
    crop: CropRect;
    /** PNG data URL of the crop at its original size (main evidence). */
    png: string;
    /** Share of crop pixels whose 3x3 luma max-min exceeds 24. */
    edgeRatio: number;
    /**
     * Share of crop pixels whose luma moved more than 8 levels since the
     * previous capture. NaN on the first capture of a page load.
     */
    temporalDiffRatio: number;
    /** Edge ratio of the crop's left half (the reactive side of the split). */
    edgeLeft: number;
    /** Edge ratio of the crop's right half (the stock side of the split). */
    edgeRight: number;
    /** Per-half temporal diff, like {@link temporalDiffRatio}. */
    temporalLeft: number;
    temporalRight: number;
    meanLuma: number;
    fps: number;
    frame: number;
    aa: string;
    ratio: number;
    clamp: number;
    speed: number;
}

let previousLuma: Float32Array | null = null;
let previousLeftLuma: Float32Array | null = null;
let previousRightLuma: Float32Array | null = null;
let previousCrop: CropRect | null = null;

/** Central crop that keeps the building in frame at every orbit heading. */
function cropRect(): CropRect {
    const width = Math.round(canvasEl.width * 0.44);
    const height = Math.round(canvasEl.height * 0.42);
    return {
        x: Math.round((canvasEl.width - width) / 2),
        y: Math.round(canvasEl.height * 0.3),
        width,
        height
    };
}

function lumaAt(data: Uint8ClampedArray, index: number): number {
    const o = index * 4;
    return 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
}

function computeMetrics(
    data: Uint8ClampedArray,
    crop: CropRect
): Pick<
    CaptureResult,
    | "edgeRatio"
    | "temporalDiffRatio"
    | "edgeLeft"
    | "edgeRight"
    | "temporalLeft"
    | "temporalRight"
    | "meanLuma"
> {
    const { width, height } = crop;
    const count = width * height;
    const luma = new Float32Array(count);
    let sum = 0;
    for (let i = 0; i < count; i++) {
        luma[i] = lumaAt(data, i);
        sum += luma[i];
    }
    // The reactive probe mask is the canvas's LEFT half (white = fully
    // reactive), so left-of-crop is the reactive side and right is stock. The
    // two mask-seam columns are excluded from the per-side edge counts.
    const splitX = width >> 1;
    let edges = 0;
    let edgesLeft = 0;
    let edgesRight = 0;
    for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
            let min = 255;
            let max = 0;
            for (let dy = -1; dy <= 1; dy++) {
                const row = (y + dy) * width + x;
                for (let dx = -1; dx <= 1; dx++) {
                    const value = luma[row + dx];
                    if (value < min) {
                        min = value;
                    }
                    if (value > max) {
                        max = value;
                    }
                }
            }
            if (max - min > 24) {
                edges++;
                if (x < splitX - 1) {
                    edgesLeft++;
                } else if (x > splitX + 1) {
                    edgesRight++;
                }
            }
        }
    }
    const comparable =
        previousLuma != null &&
        previousCrop != null &&
        previousCrop.width === width &&
        previousCrop.height === height;
    const prevL = comparable ? previousLeftLuma : null;
    const prevR = comparable ? previousRightLuma : null;
    let moved = 0;
    let movedLeft = 0;
    let movedRight = 0;
    if (comparable) {
        const prev = previousLuma as Float32Array;
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const i = y * width + x;
                if (Math.abs(luma[i] - prev[i]) > 8) {
                    moved++;
                }
                if (prevL != null && x < splitX && Math.abs(luma[i] - prevL[y * splitX + x]) > 8) {
                    movedLeft++;
                }
                if (
                    prevR != null &&
                    x >= splitX &&
                    Math.abs(luma[i] - prevR[y * (width - splitX) + (x - splitX)]) > 8
                ) {
                    movedRight++;
                }
            }
        }
    }
    previousLuma = luma;
    previousCrop = { ...crop };
    // Keep half-width luma copies for the per-side temporal diff.
    const leftLuma = new Float32Array(splitX * height);
    const rightLuma = new Float32Array((width - splitX) * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (x < splitX) {
                leftLuma[y * splitX + x] = luma[y * width + x];
            } else {
                rightLuma[y * (width - splitX) + (x - splitX)] = luma[y * width + x];
            }
        }
    }
    previousLeftLuma = leftLuma;
    previousRightLuma = rightLuma;
    return {
        edgeRatio: edges / Math.max(1, (width - 2) * (height - 2)),
        temporalDiffRatio: comparable ? moved / count : Number.NaN,
        edgeLeft: edgesLeft / Math.max(1, (splitX - 2) * (height - 2)),
        edgeRight: edgesRight / Math.max(1, (width - splitX - 2) * (height - 2)),
        temporalLeft: comparable && prevL != null ? movedLeft / (splitX * height) : Number.NaN,
        temporalRight:
            comparable && prevR != null ? movedRight / ((width - splitX) * height) : Number.NaN,
        meanLuma: sum / count
    };
}

/** Grab + measure synchronously (called inside the frame's task). */
function grabFrame(): CaptureResult {
    const crop = cropRect();
    const stage = document.createElement("canvas");
    stage.width = crop.width;
    stage.height = crop.height;
    const g = stage.getContext("2d") as CanvasRenderingContext2D;
    g.drawImage(canvasEl, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
    const image = g.getImageData(0, 0, crop.width, crop.height);
    const metrics = computeMetrics(image.data, crop);
    frameCounter++;
    return {
        crop,
        png: stage.toDataURL("image/png"),
        ...metrics,
        fps,
        frame: frameCounter,
        aa: state.antialiasing,
        ratio: state.ratio,
        clamp: state.clamp,
        speed: state.speed
    };
}

/**
 * Waits for the next rendered frame and reads the crop out of it. The hook
 * runs on AfterRender and defers to a microtask, which lands right after
 * `render()` returns but still inside the frame's rAF callback — the only
 * window in which a WebGPU canvas still holds the presented frame (any other
 * timing reads black).
 */
function capture(): Promise<CaptureResult> {
    return new Promise<CaptureResult>((resolve, reject) => {
        const onAfterRender = (): void => {
            queueMicrotask(() => {
                mapView.removeEventListener(MapViewEventNames.AfterRender, onAfterRender);
                try {
                    resolve(grabFrame());
                } catch (error) {
                    reject(error instanceof Error ? error : new Error(String(error)));
                }
            });
        };
        mapView.addEventListener(MapViewEventNames.AfterRender, onAfterRender);
        mapView.update(); // keep frames coming at speed=0 too
    });
}

// ---- scene ----------------------------------------------------------------------------

/**
 * Loads the GLB through the engine's own pipeline, normalizes it to a known
 * footprint, and anchors it. The anchor's local frame is ECEF (MapAnchors only
 * writes position), so the whole scene hangs off ONE group carrying the local
 * ENU basis (`Matrix4.makeBasis(east, north, up)` → quaternion); the model sits
 * inside an upright group that maps glTF's Y-up onto the frame's Z-up.
 */
async function placeModel(): Promise<void> {
    // three's GLTFLoader: the engine's `loadGLTF` types `scene` as optional
    // and this GLB parses without one; this is the proven plain-GLB + anchor
    // path (interaction-picking).
    const gltf = await new GLTFLoader().loadAsync(MODEL_URL);
    const scene = gltf.scene;

    const box = new THREE.Box3().setFromObject(scene);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    // glTF is Y-up: the horizontal footprint spans X/Z, Y is height.
    const horizontal = Math.max(size.x, size.z, 1e-6);
    const scale = MODEL_SIZE_M / horizontal;
    scene.scale.setScalar(scale);
    // Center the footprint on the anchor and base it on y = 0, in the glTF
    // frame; the upright group below maps Y-up onto the anchor's Z-up.
    scene.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale);

    const upright = new THREE.Group();
    upright.rotation.x = Math.PI / 2; // glTF Y-up -> anchored frame Z-up
    upright.add(scene);

    const holder = new THREE.Group() as MapAnchor<THREE.Group>;
    const rad = Math.PI / 180;
    const east = new THREE.Vector3(-Math.sin(SITE.lng * rad), Math.cos(SITE.lng * rad), 0);
    const up = new THREE.Vector3(
        Math.cos(SITE.lat * rad) * Math.cos(SITE.lng * rad),
        Math.cos(SITE.lat * rad) * Math.sin(SITE.lng * rad),
        Math.sin(SITE.lat * rad)
    );
    const north = new THREE.Vector3().crossVectors(up, east);
    holder.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(east, north, up));
    holder.add(upright);

    // Ground slab with its top at z = 0: a reference surface and extra
    // silhouette edges (the sky-colored background alone hides many edges).
    const ground = new THREE.Mesh(
        new THREE.BoxGeometry(MODEL_SIZE_M * GROUND_FACTOR, MODEL_SIZE_M * GROUND_FACTOR, 1),
        new THREE.MeshStandardNodeMaterial({ color: new THREE.Color(0x9aa0a8), roughness: 1 })
    );
    ground.position.setZ(-0.5);
    holder.add(ground);

    holder.anchor = new GeoCoordinates(SITE.lat, SITE.lng, 0);
    mapView.mapAnchors.add(holder);
}

// ---- main -----------------------------------------------------------------------------

async function main(): Promise<void> {
    canvasEl = document.getElementById("mapCanvas") as HTMLCanvasElement;
    if (!canvasEl) {
        throw new Error("Map canvas not found");
    }

    const { mapView: view } = await createExampleMap(canvasEl, {
        // Minimal on purpose: no imagery, no terrain, no atmosphere. A plain
        // lit scene keeps every frame identical across runs, and with no
        // elevation source there is no camera collision to slide the lookAt
        // off its framing (the demo-page `terrain.enableCameraCollision=false`
        // convention is moot without a terrain source).
        themeObject: {
            clearColor: "#262b33",
            enableShadows: false,
            atmosphere: { enabled: false },
            lights: [
                {
                    type: "ambient",
                    name: "motion-alias-ambient",
                    color: "#9aa4b4",
                    intensity: 0.6
                },
                {
                    type: "directional",
                    name: "motion-alias-sun",
                    color: "#fff2dc",
                    intensity: 2.0,
                    direction: { x: 0.4, y: -0.7, z: 0.6 }
                }
            ],
            postEffects: {
                antialiasing: state.antialiasing,
                fsr: {
                    ratio: state.ratio,
                    sharpness: 0.8,
                    // Mirrors the user app: dynamic resolution OFF, fixed ratio.
                    dynamicResolution: { enabled: false }
                }
            }
        } satisfies Theme,
        lookAt: {
            target: { lat: SITE.lat, lng: SITE.lng, alt: 0 },
            distance: 120,
            tilt: TILT_DEG,
            heading: 0
        },
        // The camera is driven programmatically; interactive controls would
        // fight the orbit.
        controls: false
    });
    mapView = view;
    statusText = "loading model";

    const hud = document.createElement("div");
    hud.id = "motionAliasHud";
    hud.style.cssText =
        "position:fixed;left:14px;bottom:14px;padding:8px 12px;" +
        "background:rgba(8,10,14,.84);border:1px solid rgba(255,255,255,.12);border-radius:9px;" +
        "color:#cfd8e3;font:12px/1.5 ui-monospace,Menlo,monospace;z-index:6;pointer-events:none;";
    document.body.appendChild(hud);

    // Fit the camera to the model's footprint once it is anchored.
    const modelReady = placeModel().then(() => {
        const fovRad = THREE.MathUtils.degToRad(mapView.camera.fov);
        orbitDistance = ((MODEL_SIZE_M / 2 / Math.tan(fovRad / 2)) * DISTANCE_MARGIN) / 1;
        orbitLookAt();
        mapView.update();
        statusText = "waiting fsr";
    });

    // `ready` resolves once the model is framed AND (fsr mode) the upscaler is
    // live with the requested clamp applied.
    const ready = (async (): Promise<void> => {
        await modelReady;
        await new Promise<void>(resolve => {
            const check = (): void => {
                const fsrLive =
                    state.antialiasing !== "fsr" ||
                    (currentFsrNode()?.upscaler?.isReady === true &&
                        syncFsrSettings() &&
                        syncReactive());
                if (fsrLive) {
                    mapView.removeEventListener(MapViewEventNames.AfterRender, check);
                    resolve();
                }
            };
            mapView.addEventListener(MapViewEventNames.AfterRender, check);
        });
        statusText = "ready";
        updateHud();
    })();
    ready.catch((error: unknown) => {
        statusText = `error: ${error instanceof Error ? error.message : String(error)}`;
        updateHud();
    });

    // ---- GUI + HUD knobs.

    const gui = createExampleGui();
    applyPanelStyle(gui.domElement);
    guiControllers.push(
        gui
            .add(state, "antialiasing", ["fsr", "smaa", "none"])
            .name("antialiasing")
            .onChange(applyAaState),
        gui.add(state, "ratio", [1.0, 1.5, 2.0]).name("fsr ratio").onChange(applyAaState),
        gui.add(state, "clamp", 0, 1, 0.05).name("clamp amplitude").onChange(applyAaState),
        gui.add(state, "speed", 0, 120, 5).name("orbit speed deg/s").onChange(applyAaState),
        gui
            .add(state, "reactive")
            .name("reactive split")
            .onChange(() => {
                syncReactive();
                updateHud();
            })
    );
    gui.open();

    // ---- per-frame driving.

    let lastTime = performance.now();
    let fpsFrames = 0;
    let fpsWindowStart = lastTime;
    // Drive the orbit from a plain rAF loop: `lookAt` requests an update
    // itself, so advancing it from the map's Update event re-enters the
    // event and blows the stack (measured: "Maximum call stack size
    // exceeded" on every moving page). rAF decouples the two.
    const tickOrbit = (): void => {
        const now = performance.now();
        const delta = Math.min((now - lastTime) / 1000, 0.1);
        lastTime = now;
        if (state.speed !== 0) {
            orbitHeading = (orbitHeading + state.speed * delta) % 360;
            orbitLookAt();
        }
        requestAnimationFrame(tickOrbit);
    };
    requestAnimationFrame(tickOrbit);
    mapView.addEventListener(MapViewEventNames.AfterRender, () => {
        syncFsrSettings(); // idempotent; re-arms after any graph rebuild
        syncReactive();
        fpsFrames++;
        const now = performance.now();
        const span = now - fpsWindowStart;
        if (span >= 500) {
            fps = (fpsFrames * 1000) / span;
            fpsFrames = 0;
            fpsWindowStart = now;
        }
        updateHud();
    });

    // Continuous frames: the temporal accumulation (and its clamp) is the
    // subject of this page — an on-demand map would freeze the history.
    mapView.beginAnimation();

    // ---- automation hook.
    const snapshot = (): Record<string, unknown> => ({
        aa: state.antialiasing,
        ratio: state.ratio,
        clamp: currentFsrNode()?.upscaler?.settings?.historyWeightAmplitude ?? state.clamp,
        pixelSpeed: currentFsrNode()?.upscaler?.settings?.historyWeightPixelSpeed ?? PIXEL_SPEED,
        reactive: state.reactive,
        speed: state.speed,
        status: statusText
    });
    (window as unknown as { __motionAlias: object }).__motionAlias = {
        mapView,
        ready,
        state,
        snapshot,
        setClamp: (value: number): Record<string, unknown> => {
            state.clamp = value;
            syncFsrSettings();
            guiControllers.forEach(controller => controller.updateDisplay());
            updateHud();
            return snapshot();
        },
        setRatio: (value: number): Record<string, unknown> => {
            state.ratio = Math.min(4, Math.max(1, Number(value)));
            applyAaState();
            return snapshot();
        },
        setAA: (mode: string): Record<string, unknown> => {
            if (mode === "fsr" || mode === "smaa" || mode === "none") {
                state.antialiasing = mode;
                applyAaState();
            }
            return snapshot();
        },
        setSpeed: (value: number): Record<string, unknown> => {
            state.speed = Number(value);
            guiControllers.forEach(controller => controller.updateDisplay());
            updateHud();
            return snapshot();
        },
        setReactive: (on: boolean): Record<string, unknown> => {
            state.reactive = !!on;
            syncReactive();
            guiControllers.forEach(controller => controller.updateDisplay());
            updateHud();
            return snapshot();
        },
        capture
    };
}

main().catch((error: unknown) => {
    console.error("Example initialization failed:", error);
});
