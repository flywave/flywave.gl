/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Ground-truth verification bench for the screen-space AO / sun-shadow
 * effects. Driven by browser automation — no GUI.
 *
 * Method:
 *  1. The probe range (fx-ssao-probe's analytic primitive table) is rendered
 *     from a fixed camera in four states: baseline (both effects off), SSAO
 *     on, and the SSH debug=4 raw-occlusion readout.
 *  2. For a fixed crop of pixels the CPU ray-traces the SAME analytic
 *     primitives:
 *      - ground-truth AO by 64-sample cosine-weighted Monte-Carlo over the
 *        hemisphere (visibility against the primitive set),
 *      - ground-truth sun visibility by a single shadow ray.
 *  3. Metrics: AO RMSE / mean error / Pearson correlation against the GPU
 *     factor (the on/off pixel ratio — SSAO multiplies the whole lighting, so
 *     the ratio IS the applied AO factor for these Lambertian surfaces);
 *     sun-shadow false-positive / detection rates against the binary GT;
 *     invariants (sky pixels must be untouched; occlusion on the open slab
 *     must stay small).
 *
 * The report lands in `window.ssaoVerifyReport` (read by the automation
 * driver; internal example, exempt from the debug-handle blacklist).
 */

import { ArcGISTileProvider, GeoCoordinates, type MapView, type Theme } from "@flywave/flywave.gl";

import { Matrix4, Vector2, Vector3, Vector4 } from "three/webgpu";

import { createExampleMap, demoTerrain, logExampleInfo } from "../common";

import {
    buildProbeGroup,
    PROBE_CENTER,
    PROBE_PLATEAU_ALT,
    PROBE_PRIMITIVES,
    type ProbePrimitive
} from "../fx-ssao-probe/probeScene";

const GUI_SSAO = { enabled: true, radius: 12, intensity: 1, samples: 16, fadeEnd: 6000 };

function buildTheme(): Theme {
    return {
        extends: "resources/tilezen_base_globe.json",
        lights: [],
        atmosphere: { enabled: true, sunTime: new Date().setHours(11, 0, 0, 0) },
        postEffects: {
            antialiasing: "smaa",
            ssao: { ...GUI_SSAO }
        }
    };
}

/* ---------------- CPU ray tracer against PROBE_PRIMITIVES ---------------- */

interface Hit {
    t: number;
    normal: Vector3; // local frame
}

function intersectPrimitive(p: ProbePrimitive, o: Vector3, d: Vector3): Hit | null {
    if (p.kind === "box") {
        // slab method per axis
        let tmin = -Infinity;
        let tmax = Infinity;
        let axis = 0;
        let sign = 1;
        const c = p.center;
        const h = p.half;
        const oa = [o.x, o.y, o.z];
        const da = [d.x, d.y, d.z];
        const ca = [c[0], c[1], c[2]];
        const ha = [h[0], h[1], h[2]];
        for (let a = 0; a < 3; a++) {
            if (Math.abs(da[a]) < 1e-9) {
                if (oa[a] < ca[a] - ha[a] || oa[a] > ca[a] + ha[a]) return null;
                continue;
            }
            const t1 = (ca[a] - ha[a] - oa[a]) / da[a];
            const t2 = (ca[a] + ha[a] - oa[a]) / da[a];
            const near = t1 < t2 ? t1 : t2;
            const far = t1 < t2 ? t2 : t1;
            if (near > tmin) {
                tmin = near;
                axis = a;
                sign = da[a] > 0 ? -1 : 1;
            }
            if (far < tmax) tmax = far;
            if (tmin > tmax) return null;
        }
        if (tmin < 0.05) return null; // origin-inside / too close guard
        const n = new Vector3();
        n.setComponent(axis, sign);
        return { t: tmin, normal: n };
    }
    if (p.kind === "sphere") {
        const cx = o.x - p.center[0];
        const cy = o.y - p.center[1];
        const cz = o.z - p.center[2];
        const b = cx * d.x + cy * d.y + cz * d.z;
        const c = cx * cx + cy * cy + cz * cz - p.r * p.r;
        const disc = b * b - c; // d normalized
        if (disc < 0) return null;
        const t = -b - Math.sqrt(disc);
        if (t < 0.05) return null;
        const n = new Vector3(cx + t * d.x, cy + t * d.y, cz + t * d.z).divideScalar(p.r);
        return { t, normal: n };
    }
    // cylinderZ: r on xy, |z - cz| <= halfLen
    const ox = o.x - p.center[0];
    const oy = o.y - p.center[1];
    const a = d.x * d.x + d.y * d.y;
    if (a < 1e-12) return null;
    const b = ox * d.x + oy * d.y;
    const cc = ox * ox + oy * oy - p.r * p.r;
    const disc = b * b - a * cc;
    if (disc < 0) return null;
    const sq = Math.sqrt(disc);
    for (const t of [(-b - sq) / a, (-b + sq) / a]) {
        if (t < 0.05) continue;
        const z = o.z + t * d.z;
        if (Math.abs(z - p.center[2]) > p.halfLen) continue;
        const n = new Vector3(ox + t * d.x, oy + t * d.y, 0).normalize();
        return { t, normal: n };
    }
    return null;
}

function nearestHit(o: Vector3, d: Vector3): Hit | null {
    let best: Hit | null = null;
    for (const p of PROBE_PRIMITIVES) {
        const h = intersectPrimitive(p, o, d);
        if (h && (best == null || h.t < best.t)) best = h;
    }
    return best;
}

function anyHit(o: Vector3, d: Vector3, maxT: number): boolean {
    for (const p of PROBE_PRIMITIVES) {
        const h = intersectPrimitive(p, o, d);
        if (h && h.t < maxT) return true;
    }
    return false;
}

function randomUnitVector(): Vector3 {
    for (;;) {
        const x = Math.random() * 2 - 1;
        const y = Math.random() * 2 - 1;
        const z = Math.random() * 2 - 1;
        const l = x * x + y * y + z * z;
        if (l > 0.01 && l < 1) return new Vector3(x, y, z).normalize();
    }
}

/** Cosine-weighted Monte-Carlo AO: mean visibility under cosine sampling. */
function aoGroundTruth(point: Vector3, normal: Vector3, samples: number): number {
    let visible = 0;
    const origin = point.clone().add(normal.clone().multiplyScalar(0.08));
    for (let i = 0; i < samples; i++) {
        const dir = normal.clone().add(randomUnitVector()).normalize();
        if (!anyHit(origin, dir, 1e5)) visible++;
    }
    return visible / samples;
}

/* ----------------------------- verification ----------------------------- */

const CROP_W = 96;
const CROP_H = 64;

interface PixelGt {
    kind: "sky" | "surface";
    ao: number; // ground truth AO (surface only)
    sunBlocked: boolean; // ground truth sun visibility (surface only)
}

async function main(): Promise<void> {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;
    const { mapView } = await createExampleMap(canvas, {
        themeObject: buildTheme(),
        lookAt: {
            // Tight framing: sphere contact + surrounding open slab.
            target: {
                lat: PROBE_CENTER.lat + 40 / 111320,
                lng:
                    PROBE_CENTER.lng -
                    170 / (111320 * Math.cos((PROBE_CENTER.lat * Math.PI) / 180)),
                alt: PROBE_PLATEAU_ALT + 6
            },
            zoomLevel: 18.2,
            tilt: 42,
            heading: 1.1
        }
    });
    logExampleInfo("fx-ssao-verify", mapView);
    Object.assign(window, { ssaoVerifyDebug: { mapView } });

    const { group } = buildProbeGroup(mapView);

    const terrain = demoTerrain();
    terrain.enableCameraCollision = false;
    mapView.setElevationSource(terrain);
    terrain.addWebTileDataSource(new ArcGISTileProvider({ minDataLevel: 0, maxDataLevel: 18 }));

    await mapView.getTheme();
    mapView.update();

    // Human visitors get the lit probe scene and stop here; the capture
    // sequence (which flickers through debug readouts and pre-warmup black
    // frames by design) only runs for the automation driver via ?auto=1.
    if (!new URLSearchParams(window.location.search).has("auto")) {
        return;
    }

    // Settle: imagery + atmosphere LUTs + CSM cascades + pipelines. Captures
    // earlier than ~15s demonstrably catch pre-warmup black frames (the
    // canvas-center sentinel alone does not cover the crop corner).
    await new Promise(r => setTimeout(r, 15000));

    const mrm = mapView.mapRenderingManager;
    const drive = (): void => {
        for (let i = 0; i < 6; i++) mapView.renderSync();
    };

    // Fixed camera snapshot for the ray generator.
    const camera = mapView.getRteCamera();
    camera.updateMatrixWorld();
    camera.updateProjectionMatrix();

    const W = canvas.width;
    const H = canvas.height;
    const projInv = camera.projectionMatrixInverse.clone();
    // matrixWorldInverse is renderer-refreshed; invert fresh to avoid staleness.
    const matWorldInv = camera.matrixWorld.clone().invert();

    const capture = (store: string): void => {
        drive();
        const src = document.getElementById("mapCanvas") as HTMLCanvasElement;
        const c = document.createElement("canvas");
        c.width = src.width;
        c.height = src.height;
        c.getContext("2d").drawImage(src, 0, 0);
        (window as unknown as Record<string, unknown>)[store] = c
            .getContext("2d")
            .getImageData(0, 0, c.width, c.height);
    };

    /** Crop mean luminance at a backing-pixel anchor — the warm-up sentinel. */
    const cropMeanAt = (img: ImageData, cx: number, cy: number): number => {
        let s = 0;
        let n = 0;
        for (let y = 0; y < CROP_H; y += 4) {
            for (let x = 0; x < CROP_W; x += 4) {
                const i = ((cy + y) * img.width + (cx + x)) * 4;
                s += 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
                n++;
            }
        }
        return s / n;
    };

    /** Capture with warm-up retry. The startup graph can sample the
     * atmosphere LUTs before their async compute lands and the on-demand
     * loop then holds a black frame; the LUT task queue ticks through the
     * page's OWN rAF-driven scheduling, so the retry must WAIT on the wall
     * clock (busy renderSync loops do not tick it) and only flush a frame at
     * the end. useCropSentinel watches the actual compare region; the
     * occlusion-debug frame is dark by design and keeps the center sentinel. */
    const sleepMs = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
    const captureSettled = async (store: string, useCropSentinel: boolean): Promise<void> => {
        for (let attempt = 0; attempt < 6; attempt++) {
            capture(store);
            const img = (window as unknown as Record<string, ImageData>)[store];
            const mean = useCropSentinel
                ? cropMeanAt(img, x0, y0)
                : cropMeanAt(img, Math.round(img.width / 2 - 48), Math.round(img.height / 2 - 32));
            if (mean > 15) return;
            await sleepMs(2500);
            drive();
        }
    };

    const setStates = async (ssao: boolean, ssh: boolean, sshDebug: number): Promise<void> => {
        mrm.ssao.enabled = ssao;
        mrm.screenSpaceShadow.enabled = ssh;
        mrm.screenSpaceShadow.debug = sshDebug;
        mrm.syncPostEffectsToVRM();
        mapView.update();
        await new Promise(r => setTimeout(r, 400));
        drive();
    };

    // ---- crop: anchor on the sphere contact point via the AUTHORITATIVE
    // screen projector (MapView.getScreenPosition returns CSS px; scale to
    // backing pixels). The manual camera-matrix projection disagreed with the
    // actual view framing. ----
    const contact = new Vector3(-170, 40, 0).applyQuaternion(group.quaternion).add(group.position);
    const sp = mapView.getScreenPosition(contact);
    const scaleX = W / canvas.clientWidth;
    const scaleY = H / canvas.clientHeight;
    const cxPx = Math.round((sp?.x ?? canvas.clientWidth / 2) * scaleX);
    const cyPx = Math.round((sp?.y ?? canvas.clientHeight / 2) * scaleY);
    const x0 = Math.max(0, Math.min(W - CROP_W, cxPx - CROP_W / 2));
    const y0 = Math.max(0, Math.min(H - CROP_H, cyPx - CROP_H / 2));

    // ---- GPU captures (order chosen so the baseline is last, after the
    // imagery has fully settled) ----
    // Baseline FIRST: the startup theme graph samples the atmosphere LUTs
    // before their async compute lands and renders black until some config
    // flip forces a rebuild — an engine-level startup-ordering issue (logged,
    // not fixed here). A fingerprint flip now rebuilds the graph with ready
    // LUTs, giving every subsequent state a sane starting point.
    await setStates(false, false, 0);
    await captureSettled("vBase", true);
    await setStates(true, false, 0);
    await captureSettled("vSsaoOn", true);
    const verifyConfigSnapshot = JSON.parse(
        JSON.stringify({ ssao: mrm.ssao, ssh: mrm.screenSpaceShadow })
    );
    await setStates(false, true, 4);
    await captureSettled("vSshOccl", false);

    const imgOn = (window as unknown as Record<string, ImageData>).vSsaoOn;
    const imgBase = (window as unknown as Record<string, ImageData>).vBase;
    const imgOccl = (window as unknown as Record<string, ImageData>).vSshOccl;

    // ---- ray generator (scene frame) from pixel → two unprojections ----
    const rayForPixel = (px: number, py: number): Vector3 => {
        const ndc = new Vector2((2 * px) / W - 1, 1 - (2 * py) / H);
        // Vector3.applyMatrix4 applies the w-division internally; the two
        // endpoints span the ray under any z convention (reversed or not).
        const a = new Vector3(ndc.x, ndc.y, 0).applyMatrix4(projInv);
        const b = new Vector3(ndc.x, ndc.y, 1).applyMatrix4(projInv);
        // The unprojected direction is VIEW space — rotate into the scene
        // frame with the camera world rotation (the RTE camera carries the
        // local ECEF orientation; skipping this aims every ray wrong).
        return b.sub(a).normalize().transformDirection(camera.matrixWorld);
    };

    // world → group-local helpers
    const quatInv = group.quaternion.clone().invert();
    const toLocal = (v: Vector3): Vector3 => v.clone().sub(group.position).applyQuaternion(quatInv);
    const dirLocal = (v: Vector3): Vector3 => v.clone().applyQuaternion(quatInv);

    const sunWorld = (
        mrm.viewRenderManager as unknown as {
            screenSpaceShadowUniforms: { sunDirection: { value: Vector3 } };
        }
    ).screenSpaceShadowUniforms.sunDirection.value;
    const sunLocal = dirLocal(sunWorld).normalize();

    // ---- projection/ray self-check: do GT rays through the CROP CENTER hit
    // what the camera actually renders there? ----
    const diagRay = rayForPixel(Math.round(x0 + CROP_W / 2), Math.round(y0 + CROP_H / 2));
    const diagHit = nearestHit(toLocal(camera.position.clone()), dirLocal(diagRay));
    const diagContactRayDir = toLocal(contact.clone().sub(camera.position.clone())).normalize();
    const diagContactHit = nearestHit(toLocal(camera.position.clone()), diagContactRayDir);
    const selfCheck = {
        cropCenterRayHit:
            diagHit == null ? "miss" : { t: +diagHit.t.toFixed(2), n: diagHit.normal.toArray() },
        contactRayHit:
            diagContactHit == null
                ? "miss"
                : { t: +diagContactHit.t.toFixed(2), n: diagContactHit.normal.toArray() },
        contactScreen: { px: cxPx, py: cyPx },
        cameraNearFar: [camera.near, camera.far],
        projInvSample: projInv.toArray().slice(0, 4)
    };

    // ---- CPU ground truth + GPU comparison over the crop ----
    const MC_SAMPLES = 64;
    let nSky = 0;
    let nSurface = 0;
    const aoGt: number[] = [];
    const aoGpu: number[] = [];
    const occlGt: number[] = [];
    const occlGpu: number[] = [];
    let skyDeltaViolations = 0;
    const px = (img: ImageData, x: number, y: number): number => {
        const i = (y * W + x) * 4;
        return 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
    };

    for (let y = 0; y < CROP_H; y++) {
        for (let x = 0; x < CROP_W; x++) {
            const gx = Math.round(x0 + x);
            const gy = Math.round(y0 + y);
            const dirScene = rayForPixel(gx, gy);
            const origin = camera.position.clone();
            const hit = nearestHit(toLocal(origin), dirLocal(dirScene));
            if (hit == null) {
                nSky++;
                // invariant: sky untouched by SSAO
                const d = Math.abs(px(imgOn, gx, gy) - px(imgBase, gx, gy));
                if (d > 2) skyDeltaViolations++;
                continue;
            }
            nSurface++;
            const pointLocal = toLocal(origin).add(dirLocal(dirScene).multiplyScalar(hit.t));
            const ao = aoGroundTruth(pointLocal, hit.normal, MC_SAMPLES);
            const blocked = anyHit(
                pointLocal
                    .add(hit.normal.clone().multiplyScalar(0.05))
                    .add(sunLocal.clone().multiplyScalar(0.05)),
                sunLocal,
                1e5
            );
            aoGt.push(ao);
            const lumBase = px(imgBase, gx, gy);
            const lumOn = px(imgOn, gx, gy);
            aoGpu.push(lumBase > 2 ? Math.min(1, lumOn / lumBase) : 1);
            const iOccl = (gy * W + gx) * 4;
            occlGpu.push(imgOccl.data[iOccl] / 255);
            occlGt.push(blocked ? 1 : 0);
        }
    }

    // ---- metrics ----
    const rmse = (a: number[], b: number[]): number => {
        let s = 0;
        for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2;
        return Math.sqrt(s / Math.max(1, a.length));
    };
    const pearson = (a: number[], b: number[]): number => {
        const n = Math.min(a.length, b.length);
        if (n < 2) return 0;
        let sa = 0,
            sb = 0,
            saa = 0,
            sbb = 0,
            sab = 0;
        for (let i = 0; i < n; i++) {
            sa += a[i];
            sb += b[i];
            saa += a[i] * a[i];
            sbb += b[i] * b[i];
            sab += a[i] * b[i];
        }
        const cov = sab - (sa * sb) / n;
        const va = saa - (sa * sa) / n;
        const vb = sbb - (sb * sb) / n;
        return cov / Math.sqrt(Math.max(1e-12, va * vb));
    };

    let aoErrSum = 0;
    for (let i = 0; i < aoGt.length; i++) aoErrSum += aoGpu[i] - aoGt[i];
    // open-slab reference: GT AO > 0.9 pixels — GPU must not over-darken
    let openN = 0;
    let openFalsePositive = 0;
    for (let i = 0; i < aoGt.length; i++) {
        if (aoGt[i] > 0.9) {
            openN++;
            if (aoGpu[i] < 0.85) openFalsePositive++;
        }
    }
    // sun-shadow GT rates
    let blockedN = 0;
    let blockedDetected = 0;
    let openOcclN = 0;
    let openOcclFalsePositive = 0;
    for (let i = 0; i < occlGt.length; i++) {
        if (occlGt[i] === 1) {
            blockedN++;
            if (occlGpu[i] > 0.15) blockedDetected++;
        } else {
            openOcclN++;
            if (occlGpu[i] > 0.25) openOcclFalsePositive++;
        }
    }

    const report = {
        selfCheck,
        crop: { x: Math.round(x0), y: Math.round(y0), w: CROP_W, h: CROP_H },
        config: verifyConfigSnapshot,
        camera: { zoomLevel: +mapView.zoomLevel.toFixed(2), W, H },
        counts: { nSurface, nSky, skyDeltaViolations },
        ao: {
            rmse: +rmse(aoGpu, aoGt).toFixed(4),
            meanErr: +(aoErrSum / Math.max(1, aoGt.length)).toFixed(4),
            pearson: +pearson(aoGpu, aoGt).toFixed(4),
            openSlabN: openN,
            openSlabFalsePositive: openN ? +(openFalsePositive / openN).toFixed(4) : null
        },
        sunShadow: {
            blockedN,
            blockedDetectedRate: blockedN ? +(blockedDetected / blockedN).toFixed(4) : null,
            openOcclN,
            openOcclFalsePositiveRate: openOcclN
                ? +(openOcclFalsePositive / openOcclN).toFixed(4)
                : null,
            rmseVsBinary: +rmse(occlGpu, occlGt).toFixed(4)
        }
    };
    Object.assign(window, { ssaoVerifyReport: report });
    // eslint-disable-next-line no-console
    console.log("SSAO-VERIFY", JSON.stringify(report));

    // Restore a human-friendly view: the verification ends on the debug=4
    // raw-occlusion readout, which is near-black by design (open surfaces
    // have ~0 occlusion). Leave SSAO on so the contact darkening stays
    // visible.
    await setStates(true, false, 0);
    drive();
    document.title = "verify-done";
}

void main();
