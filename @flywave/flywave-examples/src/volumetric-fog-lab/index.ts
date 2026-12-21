/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Standalone volumetric-fog kernel bench (UE 5.8.4 M1).
 *
 * No MapView: a bare WebGPURenderer drives the three froxel kernels through
 * `VolumetricFogNode.prepare()/dispatch()`, then reads results back with
 * storage buffers / render targets. Each check is a closed-form physics
 * invariant (L1-L6), not a second implementation of the algorithm.
 *
 * Automation handle: `window.__vfogLab.result` (JSON result table) and
 * `window.__vfogLab.done`. The page writes the same table into the DOM.
 */

import {
    computeDepthFromZSlice,
    computeZSliceFromDepth,
    convertFromDeviceZ,
    convertToDeviceZ,
    createInvDeviceZToWorldZTransform,
    getVolumetricFogGridZParams,
    invDeviceZFromThreeProjection,
    VolumetricFogNode,
    VolumetricFogUniforms,
    volumetricFog
} from "@flywave/flywave-atmosphere";
import {
    exp2,
    float,
    Fn,
    instanceIndex,
    screenUV,
    storage,
    texture3D,
    uniform,
    vec2,
    vec3,
    vec4
} from "three/tsl";
import {
    FloatType,
    LinearFilter,
    Matrix4,
    NodeMaterial,
    PerspectiveCamera,
    QuadMesh,
    RenderTarget,
    StorageBufferAttribute,
    Vector2,
    Vector3,
    Vector4,
    WebGPUCoordinateSystem,
    WebGPURenderer
} from "three/webgpu";

const WIDTH = 320;
const HEIGHT = 192;
const GRID_PIXEL_SIZE = 16;
const GRID_SIZE_Z = 64;
const FOG_FAR = 60; // UE component default: 6000 cm (Start + Distance).
const CAM_NEAR = 0.1; // MapView DEFAULT_CAM_NEAR_PLANE.
const CAM_FAR = 4000000; // MapView DEFAULT_CAM_FAR_PLANE.
const FOV = 40; // MapView DEFAULT_FOV_CALCULATION.fov.
const EARTH_RADIUS = 6378137;
const PROBE_THREADS = 64;

interface CaseResult {
    id: string;
    name: string;
    pass: boolean;
    detail: string;
    values: Record<string, number>;
}

interface LabResult {
    pass: boolean;
    cases: CaseResult[];
    generatedAt: string;
}

interface LabHandle {
    done: boolean;
    error: string | null;
    result: LabResult | null;
    renderer: WebGPURenderer | null;
    node: VolumetricFogNode | null;
}

type ProbeKernel = ReturnType<typeof makeProbeKernel>;

const handle: LabHandle = {
    done: false,
    error: null,
    result: null,
    renderer: null,
    node: null
};
(globalThis as { __vfogLab?: LabHandle }).__vfogLab = handle;

const hud = document.createElement("pre");
hud.style.cssText =
    "position:fixed;left:8px;top:8px;right:8px;bottom:8px;z-index:9999;margin:0;" +
    "padding:10px;overflow:auto;background:rgba(8,12,20,.9);color:#d8e4f0;" +
    "font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;";
hud.textContent = "volumetric-fog-lab: booting WebGPU...";
document.body.appendChild(hud);

function showResult(result: LabResult): void {
    const lines = [
        `volumetric-fog-lab: ${result.pass ? "ALL PASS" : "FAILED"}`,
        ...result.cases.map(
            c =>
                `${c.pass ? "PASS" : "FAIL"} ${c.id} ${c.name}: ${c.detail}` +
                (Object.keys(c.values).length > 0 ? `\n      ${JSON.stringify(c.values)}` : "")
        )
    ];
    hud.textContent = lines.join("\n");
}

function mkCase(
    id: string,
    name: string,
    pass: boolean,
    detail: string,
    values: Record<string, number> = {}
): CaseResult {
    return { id, name, pass, detail, values };
}

/** Build a probe kernel that samples a 3D storage texture at explicit froxel coords. */
function makeProbeKernel(
    node: VolumetricFogNode,
    uniforms: VolumetricFogUniforms,
    input: StorageBufferAttribute,
    output: StorageBufferAttribute,
    count: number
) {
    const inNode = storage(input, "vec4", count);
    const outNode = storage(output, "vec4", count);
    return Fn(() => {
        const i = instanceIndex;
        const c = inNode.element(i);
        const uvw = vec3(c.xyz).add(0.5).div(uniforms.resourceGridSize);
        outNode.element(i).assign(texture3D(node.integrated, uvw).level(float(0)));
    })().computeKernel([PROBE_THREADS, 1, 1]);
}

/** Build a probe kernel that recomputes the froxel center view position on GPU. */
function makePositionKernel(
    uniforms: VolumetricFogUniforms,
    input: StorageBufferAttribute,
    output: StorageBufferAttribute,
    count: number
) {
    const inNode = storage(input, "vec4", count);
    const outNode = storage(output, "vec4", count);
    return Fn(() => {
        const i = instanceIndex;
        const coord = inNode.element(i).xyz;
        // UE VolumetricFog.usf:71-78, in this engine's RTE view frame.
        const volumeUV = vec2(coord.xy).add(0.5).div(uniforms.viewGridSize.xy);
        const volumeNDC = volumeUV.mul(2).sub(1).mul(vec2(1, -1));
        const slice = vec3(coord).add(0.5).z;
        const p = uniforms.gridZParams;
        const depth = exp2(slice.div(p.z)).sub(p.y).div(p.x);
        const inv = uniforms.invDeviceZToWorldZTransform;
        const deviceZ = float(1).div(depth.add(inv.w).mul(inv.z));
        const viewH = uniforms.inverseProjectionMatrix.mul(
            vec4(volumeNDC.x, volumeNDC.y, deviceZ, 1)
        );
        outNode.element(i).assign(vec4(viewH.xyz.div(viewH.w), deviceZ));
    })().computeKernel([PROBE_THREADS, 1, 1]);
}

async function readProbe(
    renderer: WebGPURenderer,
    kernel: ProbeKernel,
    output: StorageBufferAttribute,
    count: number
): Promise<Float32Array> {
    void renderer.compute(kernel, [Math.ceil(count / PROBE_THREADS), 1, 1]);
    const buffer = await renderer.getArrayBufferAsync(output);
    return new Float32Array(buffer, 0, count * 4);
}

function createProbe(count: number): {
    input: StorageBufferAttribute;
    output: StorageBufferAttribute;
} {
    return {
        input: new StorageBufferAttribute(count, 4),
        output: new StorageBufferAttribute(count, 4)
    };
}

/** Manual trilinear interpolation through a froxel-value accessor. */
function trilinear(
    at: (x: number, y: number, z: number) => number,
    gx: number,
    gy: number,
    gz: number,
    uvw: [number, number, number]
): number {
    // Hardware 3D-texture filtering addresses texel centres: texel coordinate
    // = uvw * size - 0.5, NOT uvw * (size - 1). The latter shifts the
    // interpolation weight by (uvw - 0.5) and was the 0.012 trilinear error.
    const fx = Math.min(Math.max(Math.min(Math.max(uvw[0], 0), 1) * gx - 0.5, 0), gx - 1);
    const fy = Math.min(Math.max(Math.min(Math.max(uvw[1], 0), 1) * gy - 0.5, 0), gy - 1);
    const fz = Math.min(Math.max(Math.min(Math.max(uvw[2], 0), 1) * gz - 0.5, 0), gz - 1);
    const x0 = Math.floor(fx),
        y0 = Math.floor(fy),
        z0 = Math.floor(fz);
    const x1 = Math.min(x0 + 1, gx - 1),
        y1 = Math.min(y0 + 1, gy - 1),
        z1 = Math.min(z0 + 1, gz - 1);
    const ax = fx - x0,
        ay = fy - y0,
        az = fz - z0;
    const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
    const c00 = lerp(at(x0, y0, z0), at(x1, y0, z0), ax);
    const c10 = lerp(at(x0, y1, z0), at(x1, y1, z0), ax);
    const c01 = lerp(at(x0, y0, z1), at(x1, y0, z1), ax);
    const c11 = lerp(at(x0, y1, z1), at(x1, y1, z1), ax);
    return lerp(lerp(c00, c10, ay), lerp(c01, c11, ay), az);
}

const boot = async (): Promise<void> => {
    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement | null;
    if (canvas == null) throw new Error("missing <canvas id='mapCanvas'>");
    if (!("gpu" in navigator)) throw new Error("navigator.gpu is not available");

    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    const renderer = new WebGPURenderer({
        canvas,
        antialias: false,
        forceWebGL: false,
        reversedDepthBuffer: true
    });
    await renderer.init();
    renderer.setPixelRatio(1);
    renderer.setSize(WIDTH, HEIGHT, false);
    handle.renderer = renderer;

    const camera = new PerspectiveCamera(FOV, WIDTH / HEIGHT, CAM_NEAR, CAM_FAR);
    camera.coordinateSystem = WebGPUCoordinateSystem;
    // `reversedDepth` is a getter over the plain `_reversedDepth` field; [[Set]]
    // updates that field without touching the getter.
    Object.assign(camera, { _reversedDepth: true });
    camera.updateProjectionMatrix();

    const uniforms = new VolumetricFogUniforms();
    const node = volumetricFog({ uniforms, config: { gridPixelSize: GRID_PIXEL_SIZE, gridSizeZ: GRID_SIZE_Z } });
    handle.node = node;

    // Camera frame: RTE camera at origin, radial up = ECEF +X, forward = +Y.
    const basis = new Matrix4().makeBasis(
        new Vector3(0, 0, -1), // view +X -> ECEF -Z (east)
        new Vector3(1, 0, 0), // view +Y -> ECEF +X (radial up)
        new Vector3(0, -1, 0) // view +Z -> ECEF -Y (camera looks along -Z -> +Y)
    );
    const cameraEcef = new Vector3(EARTH_RADIUS, 0, 0);
    const sunDir = new Vector3(0.2, 0.9, 0.385).normalize();

    const writeCamera = (): void => {
        uniforms.matrixViewToECEF.value.copy(basis);
        uniforms.matrixECEFToView.value.copy(basis).invert();
        uniforms.projectionMatrix.value.copy(camera.projectionMatrix);
        uniforms.inverseProjectionMatrix.value.copy(camera.projectionMatrixInverse);
        const d = invDeviceZFromThreeProjection(camera.projectionMatrix);
        const inv = createInvDeviceZToWorldZTransform(d.depthMul, d.depthAdd);
        uniforms.invDeviceZToWorldZTransform.value.set(inv.c0, inv.c1, inv.c2, inv.c3);
        uniforms.cameraPositionECEF.value.copy(cameraEcef);
    };
    writeCamera();

    const writeFog = (density: number, albedo: number, sun: number): void => {
        uniforms.cameraHeight.value = 10;
        // MatchHeightFogFactor = .5 (VolumetricFog.usf:176-177): drive the
        // written extinction to `density` by doubling the layer density.
        uniforms.fogDensity0.value = density * 2;
        uniforms.fogFalloff0.value = 0; // constant medium
        uniforms.fogHeight0.value = 0;
        uniforms.fogDensity1.value = 0;
        uniforms.fogFalloff1.value = 0;
        uniforms.fogHeight1.value = 0;
        uniforms.globalAlbedo.value.set(albedo, albedo, albedo);
        uniforms.globalEmissive.value.set(0, 0, 0);
        uniforms.extinctionScale.value = 1;
        uniforms.phaseG.value = 0.3;
        // UE FogRendering.cpp:441 — 1/NearFadeInDistance, fallback 1e10 (1/m).
        uniforms.nearFadeInDistanceInv.value = 1e10; // FadeIn = 1 from slice 0.
        uniforms.sunDirection.value.copy(sunDir);
        uniforms.sunIlluminance.value.set(sun, sun, sun);
        uniforms.skyLight.value.set(0, 0, 0);
        uniforms.skyVolumetricIntensity.value = 0;
        uniforms.skyVisibility.value = 0;
        uniforms.shadowFactor.value = 1; // CSM null -> single shadow tap = 1.
        uniforms.gridCenterOffsetFromDepthBuffer.value = -1; // no depth source.
        for (let i = 0; i < 9; ++i) {
            const row = uniforms.skySh.array[i] as Vector4;
            row.set(i === 0 ? 1 : 0, i === 0 ? 1 : 0, i === 0 ? 1 : 0, 1);
        }
    };

    const prepare = (frame = 0, startDistance = 0): void => {
        node.prepare({
            viewRectSize: { x: WIDTH, y: HEIGHT },
            displaySize: { x: WIDTH, y: HEIGHT },
            nearPlane: CAM_NEAR,
            farPlane: FOG_FAR,
            startDistance,
            maxDistance: FOG_FAR + startDistance,
            frameNumber: frame
        });
    };

    const cases: CaseResult[] = [];
    const mapping = (): NonNullable<VolumetricFogNode["gridMapping"]> => {
        const m = node.gridMapping;
        if (m == null) throw new Error("grid mapping missing");
        return m;
    };

    // ---- L1: Z distribution (pure CPU math) ---------------------------------
    {
        const zParams = getVolumetricFogGridZParams(0, CAM_NEAR, FOG_FAR, GRID_SIZE_Z, 32);
        const d0 = computeDepthFromZSlice(zParams, 0);
        const dZ = computeDepthFromZSlice(zParams, GRID_SIZE_Z);
        const rt0 = computeZSliceFromDepth(zParams, d0);
        const rtZ = computeZSliceFromDepth(zParams, dZ);
        const nearErr = Math.abs(d0 - (CAM_NEAR + 0.095));
        const farErr = Math.abs(dZ - FOG_FAR);
        const rtErr = Math.max(Math.abs(rt0), Math.abs(rtZ - GRID_SIZE_Z));
        const pass = nearErr < 1e-6 && farErr < 1e-4 && rtErr < 1e-4;
        cases.push(
            mkCase(
                "L1",
                "Z distribution",
                pass,
                pass ? "slice0=N, sliceZ=F, roundtrip exact within f64" : "Z params mismatch",
                {
                    slice0Depth: d0,
                    sliceZDepth: dZ,
                    nearErr,
                    farErr,
                    roundtripErr: rtErr,
                    B: zParams.b,
                    O: zParams.o
                }
            )
        );
    }

    // Prepare capacity + uniforms before any GPU probe dispatch.
    writeFog(0.02, 1, 0);
    prepare(0);

    // Probe buffers.
    // Column reads cover all GRID_SIZE_Z layers; a smaller buffer silently
    // truncates typed-array writes and leaves the tail of the readback as NaN.
    const probeCount = GRID_SIZE_Z;
    const probe = createProbe(probeCount);
    const probeKernel = makeProbeKernel(node, uniforms, probe.input, probe.output, probeCount);
    const positionProbe = createProbe(probeCount);
    const positionKernel = makePositionKernel(
        uniforms,
        positionProbe.input,
        positionProbe.output,
        probeCount
    );

    // ---- L2: froxel center -> view/ECEF roundtrip (GPU) ----------------------
    {
        const m = mapping();
        const gx = m.viewGrid.x;
        const gy = m.viewGrid.y;
        const zParams = uniforms.gridZParams.value;
        const inv = uniforms.invDeviceZToWorldZTransform.value;
        const samples = [
            [0, 0, 0],
            [Math.floor(gx / 2), Math.floor(gy / 2), 10],
            [gx - 1, 0, 32],
            [0, gy - 1, 63],
            [gx - 1, gy - 1, 63]
        ];
        const coords = new Float32Array(probeCount * 4);
        samples.forEach((s, i) => {
            coords[i * 4] = s[0];
            coords[i * 4 + 1] = s[1];
            coords[i * 4 + 2] = s[2];
        });
        positionProbe.input.array.set(coords);
        positionProbe.input.needsUpdate = true;
        const data = await readProbe(renderer, positionKernel, positionProbe.output, probeCount);

        let maxNdcErr = 0;
        let maxDepthErr = 0;
        const details: Record<string, number> = {};
        samples.forEach((s, i) => {
            const vx = data[i * 4];
            const vy = data[i * 4 + 1];
            const vz = data[i * 4 + 2];
            const dev = data[i * 4 + 3];
            // Independent CPU projection through three's Matrix4.
            const clip = new Vector4(vx, vy, vz, 1).applyMatrix4(camera.projectionMatrix);
            const ndcX = clip.x / clip.w;
            const ndcY = clip.y / clip.w;
            const cpuDev = clip.z / clip.w;
            const expectNdcX = ((s[0] + 0.5) / gx) * 2 - 1;
            const expectNdcY = -(((s[1] + 0.5) / gy) * 2 - 1);
            // Pixel footprint tolerance: one grid pixel in NDC plus f32 slack.
            maxNdcErr = Math.max(
                maxNdcErr,
                Math.abs(ndcX - expectNdcX),
                Math.abs(ndcY - expectNdcY)
            );
            maxDepthErr = Math.max(maxDepthErr, Math.abs(dev - cpuDev));
            details[`froxel_${i}_deviceZ`] = dev;
        });
        // Device-Z conversion consistency with the UE-literal port (fudge
        // factor gives ~2.5e-8 at 60 m with near=0.1 / far=4e6).
        const depthAt60 = convertToDeviceZ(60, {
            c0: inv.x,
            c1: inv.y,
            c2: inv.z,
            c3: inv.w
        });
        const roundTrip60 = convertFromDeviceZ(depthAt60, {
            c0: inv.x,
            c1: inv.y,
            c2: inv.z,
            c3: inv.w
        });
        const depthRoundTripErr = Math.abs(roundTrip60 - 60);
        const pass =
            maxNdcErr < 2 / gx + 1e-3 &&
            maxDepthErr < 1e-5 &&
            depthRoundTripErr < 0.2;
        cases.push(
            mkCase(
                "L2",
                "froxel->view roundtrip (GPU + three Matrix4)",
                pass,
                pass ? "NDC within one froxel; device Z agrees with three clip.z/w" : "roundtrip mismatch",
                {
                    ...details,
                    maxNdcErr,
                    maxDeviceZErr: maxDepthErr,
                    depthAt60,
                    depthRoundTripErr
                }
            )
        );
    }

    // ---- L3 / L4: run kernels with a uniform medium -------------------------
    const SIGMA = 0.02; // 1/m extinction written into VBufferA.w.
    const ALBEDO = 0.7;
    const SUN = 2.0;
    writeFog(SIGMA, ALBEDO, SUN);
    prepare(1);
    node.dispatch(renderer);

    const m = mapping();
    const gx = m.resourceGrid.x;
    const gy = m.resourceGrid.y;
    const gz = m.resourceGrid.z;

    // Helper: read one integrated column at a given froxel (x,y,z).
    const readColumn = async (x: number, y: number, layerCount: number): Promise<Float32Array> => {
        const coords = new Float32Array(probeCount * 4);
        for (let i = 0; i < layerCount; ++i) {
            coords[i * 4] = x;
            coords[i * 4 + 1] = y;
            coords[i * 4 + 2] = i;
        }
        probe.input.array.set(coords);
        probe.input.needsUpdate = true;
        return readProbe(renderer, probeKernel, probe.output, probeCount);
    };

    // CPU path length from L2-validated geometry (three's projection + inverse).
    const pathLengths = (x: number, y: number): number[] => {
        const invProj = camera.projectionMatrixInverse;
        // gridZParams.value is a Vector3 (x=B, y=O, z=S), not a GridZParams
        // object with .b/.o/.s — passing it directly produced NaN depths.
        const z3 = uniforms.gridZParams.value;
        const gridParams = { b: z3.x, o: z3.y, s: z3.z };
        const inv = uniforms.invDeviceZToWorldZTransform.value;
        const cellView = (zz: number, oz: number): Vector3 => {
            const uvx = (x + 0.5) / gx;
            const uvy = (y + 0.5) / gy;
            const ndcX = uvx * 2 - 1;
            const ndcY = -(uvy * 2 - 1);
            const depth = computeDepthFromZSlice(gridParams, Math.max(zz + oz, 0));
            const dev = convertToDeviceZ(depth, { c0: inv.x, c1: inv.y, c2: inv.z, c3: inv.w });
            const h = new Vector4(ndcX, ndcY, dev, 1).applyMatrix4(invProj);
            return new Vector3(h.x / h.w, h.y / h.w, h.z / h.w);
        };
        let prev = cellView(0, 0);
        const out: number[] = [];
        for (let z = 0; z < GRID_SIZE_Z; ++z) {
            const cur = cellView(z, 0.5);
            out.push(cur.clone().sub(prev).length());
            prev = cur;
        }
        return out;
    };

    {
        const centerX = Math.floor(gx / 2);
        const centerY = Math.floor(gy / 2);
        const col = await readColumn(centerX, centerY, GRID_SIZE_Z);
        const steps = pathLengths(centerX, centerY);
        let maxErr = 0;
        let accumulated = 0;
        for (let z = 0; z < GRID_SIZE_Z; ++z) {
            accumulated += steps[z];
            const expected = Math.exp(-SIGMA * accumulated);
            maxErr = Math.max(maxErr, Math.abs(col[z * 4 + 3] - expected));
        }
        // Off-axis column: longer path -> lower transmittance at the same slice.
        const edge = await readColumn(gx - 1, 0, GRID_SIZE_Z);
        const offAxisLower = edge[(GRID_SIZE_Z - 1) * 4 + 3] < col[(GRID_SIZE_Z - 1) * 4 + 3];
        // Camera-relative quantities are computed in RTE view space (UE
        // translated world ≙ view); absolute ECEF is used only for CSM. That
        // removes the 0.5 m f32 ULP from step length, so the floor is the
        // rgba16float quantization (~5e-4 relative), not ~3.5e-3.
        const pass = maxErr < 3e-3 && offAxisLower;
        cases.push(
            mkCase(
                "L3",
                "uniform medium transmittance",
                pass,
                pass ? "T(k)=exp(-sigma*path) and off-axis column is darker" : "transmittance mismatch",
                {
                    maxTransmittanceErr: maxErr,
                    centerT64: col[(GRID_SIZE_Z - 1) * 4 + 3],
                    offAxisT64: edge[(GRID_SIZE_Z - 1) * 4 + 3],
                    pathLengthLast: accumulated
                }
            )
        );
    }

    {
        const centerX = Math.floor(gx / 2);
        const centerY = Math.floor(gy / 2);
        const col = await readColumn(centerX, centerY, GRID_SIZE_Z);
        // Energy conservation: rgb = albedo * sun * HG * (1 - T).
        // UE usf:930 evaluates HG at each froxel's own camera vector, not at
        // the exact forward axis. This column is ~1 deg off-axis and dHG/dcos
        // ~= -0.29 here, so using (0,0,-1) biased this check by ~5e-3.
        // Recover the froxel direction from the L2-validated view geometry.
        const z3 = uniforms.gridZParams.value;
        const inv = uniforms.invDeviceZToWorldZTransform.value;
        const dev = convertToDeviceZ(
            computeDepthFromZSlice({ b: z3.x, o: z3.y, s: z3.z }, 0.5),
            { c0: inv.x, c1: inv.y, c2: inv.z, c3: inv.w }
        );
        const h = new Vector4(
            ((centerX + 0.5) / gx) * 2 - 1,
            -(((centerY + 0.5) / gy) * 2 - 1),
            dev,
            1
        ).applyMatrix4(camera.projectionMatrixInverse);
        const viewDir = new Vector3(h.x / h.w, h.y / h.w, h.z / h.w);
        const cameraVectorEcef = viewDir.transformDirection(basis);
        const cosTheta = sunDir.dot(cameraVectorEcef.negate());
        const g = uniforms.phaseG.value;
        const hg =
            (1 - g * g) /
            (4 * Math.PI * Math.pow(1 + g * g + 2 * g * cosTheta, 1.5));
        let maxErr = 0;
        for (let z = 0; z < GRID_SIZE_Z; ++z) {
            const t = col[z * 4 + 3];
            const expected = ALBEDO * SUN * hg * (1 - t);
            for (let c = 0; c < 3; ++c) {
                maxErr = Math.max(maxErr, Math.abs(col[z * 4 + c] - expected));
            }
        }
        // Same half-float floor as L3: HG*(1-T) inherits dT.
        const pass = maxErr < 3e-3;
        cases.push(
            mkCase(
                "L4",
                "uniform medium energy conservation",
                pass,
                pass ? "rgb = albedo*L*HG*(1-T)" : "energy conservation mismatch",
                { maxRgbErr: maxErr, HG: hg }
            )
        );
    }

    // ---- L5: consumer lookup (trilinear + hard cut) -------------------------
    {
        const rt = new RenderTarget(4, 4, {
            type: FloatType,
            depthBuffer: false,
            minFilter: LinearFilter,
            magFilter: LinearFilter
        });
        const probeDepth = uniform(30, "float");
        const material = new NodeMaterial();
        material.fragmentNode = node.lookup(screenUV, probeDepth);
        const quad = new QuadMesh(material);

        const renderLookup = async (depth: number): Promise<Float32Array> => {
            probeDepth.value = depth;
            renderer.setRenderTarget(rt);
            quad.render(renderer);
            renderer.setRenderTarget(null);
            return (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 4, 4)) as Float32Array;
        };

        // Manual interpolation needs all 8 neighbours around the sampled UV.
        // screenUV = screenCoordinate / screenSize, i.e. the CENTRE of the
        // readback texel (row 2, col 2 of a 4x4 RT): (2+0.5)/4 = 0.625.
        const su = 2.5 / 4;
        const sv = 2.5 / 4;
        const uvScale = uniforms.screenToResourceUV.value;
        const zParams = uniforms.gridZParams.value;
        const volumeU = su * uvScale.x;
        const volumeV = sv * uvScale.y;
        const normZ =
            (Math.log2(30 * zParams.x + zParams.y) * zParams.z) / GRID_SIZE_Z;
        const volumeUV: [number, number, number] = [volumeU, volumeV, normZ];
        const fx = volumeU * gx - 0.5;
        const fy = volumeV * gy - 0.5;
        const fz = normZ * gz - 0.5;
        const coords = new Float32Array(probeCount * 4);
        let idx = 0;
        for (let dz = 0; dz <= 1; ++dz)
            for (let dy = 0; dy <= 1; ++dy)
                for (let dx = 0; dx <= 1; ++dx) {
                    coords[idx * 4] = Math.min(Math.max(Math.floor(fx) + dx, 0), gx - 1);
                    coords[idx * 4 + 1] = Math.min(Math.max(Math.floor(fy) + dy, 0), gy - 1);
                    coords[idx * 4 + 2] = Math.min(Math.max(Math.floor(fz) + dz, 0), gz - 1);
                    ++idx;
                }
        probe.input.array.set(coords);
        probe.input.needsUpdate = true;
        const neighbourhood = await readProbe(renderer, probeKernel, probe.output, probeCount);
        const px = await renderLookup(30);
        let maxErr = 0;
        // Readback rows are top-down; the 4x4 quad covers the whole RT.
        const texel = (2 * 4 + 2) * 4;
        const baseX = Math.floor(fx);
        const baseY = Math.floor(fy);
        const baseZ = Math.floor(fz);
        const at = (x: number, y: number, z: number): number => {
            const dx = x - baseX;
            const dy = y - baseY;
            const dz = z - baseZ;
            return neighbourhood[(dz * 4 + dy * 2 + dx) * 4 + 3]; // alpha
        };
        const expectedAlpha = trilinear(at, gx, gy, gz, volumeUV);
        maxErr = Math.abs(px[texel + 3] - expectedAlpha);
        // Also compare rgb with the same access pattern.
        for (let c = 0; c < 3; ++c) {
            const atC = (x: number, y: number, z: number): number => {
                const dx = x - baseX;
                const dy = y - baseY;
                const dz = z - baseZ;
                return neighbourhood[(dz * 4 + dy * 2 + dx) * 4 + c];
            };
            const expected = trilinear(atC, gx, gy, gz, volumeUV);
            maxErr = Math.max(maxErr, Math.abs(px[texel + c] - expected));
        }

        // Hard cut: depth < startDistance -> literal (0,0,0,1).
        const originalStart = uniforms.startDistance.value;
        uniforms.startDistance.value = 100;
        const cutPx = await renderLookup(30);
        uniforms.startDistance.value = originalStart;
        const cutA = cutPx[texel + 3];
        const cutRgb = Math.max(
            Math.abs(cutPx[texel]),
            Math.abs(cutPx[texel + 1]),
            Math.abs(cutPx[texel + 2])
        );
        const pass = maxErr < 4e-3 && Math.abs(cutA - 1) < 1e-5 && cutRgb < 1e-5;
        cases.push(
            mkCase(
                "L5",
                "consumer lookup + start-distance hard cut",
                pass,
                pass ? "trilinear matches manual interpolation; hard cut is (0,0,0,1)" : "lookup mismatch",
                { maxTrilinearErr: maxErr, hardCutAlpha: cutA, hardCutRgb: cutRgb }
            )
        );
        material.dispose();
        quad.dispose();
        rt.dispose();
    }

    // ---- L6: uniform refresh across frames ----------------------------------
    {
        // Frame A: dark, high density. 0.3 /m over the ~3.7 m path to slice 7
        // gives T~0.33, so a stale-frame uniform would miss deltaT > 0.5;
        // 0.06 /m only produced deltaT~0.19 and did not exercise the guard.
        writeFog(0.3, 1, 0);
        prepare(2);
        node.dispatch(renderer);
        const a = await readColumn(Math.floor(gx / 2), Math.floor(gy / 2), 8);
        // Frame B: clear, no density; also move camera height (uniform).
        writeFog(0, 1, 0);
        uniforms.cameraHeight.value = 400;
        prepare(3);
        node.dispatch(renderer);
        const b = await readColumn(Math.floor(gx / 2), Math.floor(gy / 2), 8);
        const deltaT = Math.abs(a[7 * 4 + 3] - b[7 * 4 + 3]);
        const pass = deltaT > 0.5 && b[7 * 4 + 3] > 0.99;
        cases.push(
            mkCase(
                "L6",
                "per-frame uniform refresh",
                pass,
                pass ? "two frames with different uniforms read back different values" : "uniforms stale",
                { frameATransmittance: a[7 * 4 + 3], frameBTransmittance: b[7 * 4 + 3], deltaT }
            )
        );
    }

    const result: LabResult = {
        pass: cases.every(c => c.pass),
        cases,
        generatedAt: new Date().toISOString()
    };
    handle.result = result;
    showResult(result);
    handle.done = true;
};

boot().catch(error => {
    const message = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
    handle.error = message;
    handle.done = true;
    hud.textContent = `volumetric-fog-lab: ERROR\n${message}`;
});
