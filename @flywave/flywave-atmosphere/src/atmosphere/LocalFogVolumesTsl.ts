/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other
// effect/node files: AerialPerspectiveNode, CloudRenderNode, HeightFogTsl.)

import {
    Break,
    exp,
    float,
    Fn,
    If,
    log,
    Loop,
    pow,
    positionGeometry,
    select,
    uniform,
    uniformArray,
    vec2,
    vec3,
    vec4,
    viewportUV
} from "three/tsl";
import {
    Matrix4,
    type Node,
    NodeUpdateType,
    type NodeBuilder,
    type TextureNode,
    Vector3,
    Vector4
} from "three/webgpu";

import type { LocalFogVolumeInstance } from "./AtmosphereContext";
import { getAtmosphereContext } from "./AtmosphereContext";
import { getTransmittanceToSun } from "./common";
import { getIndirectLuminance } from "./runtime";
import { cameraFar, inverseProjectionMatrix, projectionMatrix } from "../tsl/accessors";
import { TempNode } from "../tsl/node";
import { depthToViewZ, scenePassLoad, screenToPositionView } from "../tsl/transformations";

/**
 * Fixed instance capacity — UE caps the per-tile list at
 * `r.LocalFogVolume.TileMaxInstanceCount` (32); one full-screen pass here
 * evaluates every slot per pixel, so 16 keeps the worst case bounded while
 * staying well above realistic scene counts. Instances past the capacity are
 * dropped with UE's own discard rule (see {@link orderLocalFogVolumes}).
 */
export const LOCAL_FOG_VOLUME_MAX = 16;

/**
 * UE `r.LocalFogVolume.GlobalStartDistance` default, 1000 cm. The shader uses
 * `max(global, per-volume)` as the near exclusion (LocalFogVolumeCommon.ush).
 */
const LOCAL_FOG_VOLUME_GLOBAL_START_DISTANCE = 10; // meters

/** Uniform slots shared by the shader and the per-frame refresh. */
interface LocalFogVolumeUniforms {
    centers: any;
    invTransforms: any;
    params: any;
    params2: any;
    albedos: any;
    emissives: any;
    count: any;
}

function createLocalFogVolumeUniforms(): LocalFogVolumeUniforms {
    const capacity = LOCAL_FOG_VOLUME_MAX;
    return {
        centers: uniformArray(
            Array.from({ length: capacity }, () => new Vector3()),
            "vec3"
        ).setName("localFogVolumeCenters"),
        invTransforms: uniformArray(
            Array.from({ length: capacity }, () => new Matrix4()),
            "mat4"
        ).setName("localFogVolumeInvTransforms"),
        // (radialFogDensity, heightFogDensity, safeFalloff, heightFogOffset)
        params: uniformArray(
            Array.from({ length: capacity }, () => new Vector4()),
            "vec4"
        ).setName("localFogVolumeParams"),
        // (startDistance m, radius m, phaseG, reserved)
        params2: uniformArray(
            Array.from({ length: capacity }, () => new Vector4()),
            "vec4"
        ).setName("localFogVolumeParams2"),
        albedos: uniformArray(
            Array.from({ length: capacity }, () => new Vector3()),
            "vec3"
        ).setName("localFogVolumeAlbedos"),
        emissives: uniformArray(
            Array.from({ length: capacity }, () => new Vector3()),
            "vec3"
        ).setName("localFogVolumeEmissives"),
        count: uniform(0).setName("localFogVolumeCount")
    };
}

/** Minimal shape the ordering needs from an instance. */
export interface LocalFogVolumeSortable {
    centerECEF: { x: number; y: number; z: number };
    sortPriority: number;
}

const distanceBitsScratch = new Float32Array(1);
const distanceBitsUint = new Uint32Array(distanceBitsScratch.buffer);

/**
 * UE's per-view instance ordering (`GetLocalFogVolumeViewSortingData`):
 *
 *  - the sort key packs `Priority` (high 16 bits), `Distance` (32 bits, the
 *    float bit pattern) and the instance `Index` (low 16 bits), and the
 *    comparator sorts DESCENDING (`operator<` returns `A.PackedData >
 *    B.PackedData`), so volumes come out farthest-first inside one priority —
 *    the back-to-front order the per-instance compositing expects;
 *  - the priority field is UE's proxy value `127 − int8(sortPriority)`, so a
 *    LOWER theme `sortPriority` sorts farther (the UE documentation's "lower
 *    values sort farther away");
 *  - when there are more instances than the slot capacity, UE discards the
 *    FIRST `count − TileMaxInstanceCount` entries of the sorted array and
 *    keeps the rest (the nearest / highest-priority ones).
 *
 * Distance is computed in double and bit-cast from float32 exactly like UE's
 * `float(DistanceToView)` → `BitCast<uint32>`.
 */
export function orderLocalFogVolumes<T extends LocalFogVolumeSortable>(
    instances: readonly T[],
    cameraECEF: { x: number; y: number; z: number } | null,
    capacity = LOCAL_FOG_VOLUME_MAX
): T[] {
    const keys = instances.map((instance, index) => {
        const dx = cameraECEF ? instance.centerECEF.x - cameraECEF.x : 0;
        const dy = cameraECEF ? instance.centerECEF.y - cameraECEF.y : 0;
        const dz = cameraECEF ? instance.centerECEF.z - cameraECEF.z : 0;
        const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
        distanceBitsScratch[0] = distance;
        const priority = 127 - Math.max(-127, Math.min(127, Math.round(instance.sortPriority)));
        return { instance, index, priority, distance: distanceBitsUint[0] };
    });
    keys.sort((a, b) => b.priority - a.priority || b.distance - a.distance || b.index - a.index);
    const discarded = Math.max(0, keys.length - capacity);
    return keys.slice(discarded).map(entry => entry.instance);
}

/**
 * Repack the live instances into the uniform slots in UE's sorted order. Runs
 * every rendered frame: the order depends on the camera distance, so it cannot
 * be baked at theme-update time.
 */
export function refreshLocalFogVolumeUniforms(
    instances: readonly LocalFogVolumeInstance[],
    cameraECEF: { x: number; y: number; z: number } | null,
    uniforms: LocalFogVolumeUniforms
): void {
    const ordered = orderLocalFogVolumes(instances, cameraECEF);
    const centers = uniforms.centers.array as Vector3[];
    const invTransforms = uniforms.invTransforms.array as Matrix4[];
    const params = uniforms.params.array as Vector4[];
    const params2 = uniforms.params2.array as Vector4[];
    const albedos = uniforms.albedos.array as Vector3[];
    const emissives = uniforms.emissives.array as Vector3[];

    for (let i = 0; i < ordered.length; ++i) {
        const instance = ordered[i];
        centers[i].copy(instance.centerECEF);
        invTransforms[i].copy(instance.invTransform);
        params[i].set(
            instance.radialFogDensity,
            instance.heightFogDensity,
            instance.safeFalloff,
            instance.heightFogOffset
        );
        params2[i].set(instance.startDistance, instance.radius, instance.phaseG, 0);
        albedos[i].copy(instance.albedo);
        emissives[i].copy(instance.emissive);
    }
    uniforms.count.value = ordered.length;
}

const cameraScratch = new Vector3();

/**
 * Analytic local fog volumes, ported from UnrealEngine's
 * `LocalFogVolumeCommon.ush` (`ULocalFogVolumeComponent` /
 * `LocalFogVolumeSplat.usf`).
 *
 * Each volume is a unit sphere moved/scaled into the world. Per pixel the view
 * ray is transformed into the volume's unit-sphere space, clipped against the
 * sphere, the near start distance and the scene depth, and the optical depth
 * is integrated in closed form:
 *
 *  - radial density `D · (1 − d²)` →
 *    `−(c·L + b·L² + L³/3) · 3/4` (UE's analytic sphere integral);
 *  - local height density `D · exp(−falloff · z)` →
 *    `(D / (falloff·dz)) · (exp(−F0) − exp(−(F0 + F1)))`, `F0 = max(−80, …)`
 *    (the reworked form UE uses "to avoid large input to exp leading to inf
 *    and nan");
 *  - the two optical depths combine as `T = 1 − (1 − TR)(1 − TH)`, and the
 *    volume's transmittance is `exp(−(−log T) · radius)` — UE's
 *    `UniformScale × CENTIMETER_TO_METER`, i.e. the meter radius.
 *
 * Scattering follows the same equations as UE's volumetric fog: the sun's
 * illuminance times the raw HenyeyGreenstein phase (called with `−phaseG`
 * against UE's `+2·G·cos` form, which is the forward lobe), plus a sky term,
 * times the albedo, plus emissive, all scaled by the integrated coverage
 * (albedo = 1 makes the integrated luminance equal the coverage — the
 * Mathematica proof at the bottom of `LocalFogVolumeCommon.ush`).
 *
 * The sky term is the one substitution: UE samples its sky irradiance SH at
 * `RayDirWorld × −phaseG` (a legacy quirk its own VolumetricFog.usf documents
 * as "should be × PhaseG, kept for backward compatibility"); we have no SH, so
 * this port samples the atmosphere's sky radiance along the (horizon-mirrored)
 * view ray — the same substitute the sky-lit height fog uses for its ambient
 * term.
 *
 * The analytic path has no shadows — UE states it cannot use AO/shadow maps;
 * shadowed local fog needs the voxelized volumetric-fog path, which this
 * engine does not have.
 */
export class LocalFogVolumesNode extends TempNode {
    static override get type(): string {
        return "LocalFogVolumesNode";
    }

    private _colorNode: Node<"vec4">;
    private _depthNode: TextureNode;
    private _webglDepthRead: boolean;
    /** UE `LFVRenderInVolumetricFog && bPlatformSupportsVolumetricFogOntranslucent`. */
    private _excludeVolumetricFog: boolean;
    /** The froxel node's `View.VolumetricFogMaxDistance` uniform (same node). */
    private _volumetricFogMaxDistance: Node | null;

    constructor(
        colorNode: Node<"vec4">,
        depthNode: TextureNode,
        webglDepthRead = false,
        excludeVolumetricFog = false,
        volumetricFogMaxDistance: Node | null = null
    ) {
        super("vec4");
        this._colorNode = colorNode;
        this._depthNode = depthNode;
        this._webglDepthRead = webglDepthRead;
        this._excludeVolumetricFog = excludeVolumetricFog;
        this._volumetricFogMaxDistance = volumetricFogMaxDistance;
    }

    override setup(builder: NodeBuilder): unknown {
        const atmosphereContext = getAtmosphereContext(builder);
        const {
            camera,
            matrixViewToECEF,
            cameraPositionECEF,
            cameraPositionUnit,
            altitudeCorrectionUnit,
            sunDirectionECEF,
            lutNode,
            parametersNode
        } = atmosphereContext;
        const { _colorNode: colorNode, _depthNode: depthNode } = this;

        const uniforms = createLocalFogVolumeUniforms();
        // The refresh rides on a uniform the shader samples (the same
        // EventNode-safe pattern the height-fog CSM arrays use): node updates
        // run for the whole material before any uniform upload of the draw.
        uniforms.count.onUpdate(() => {
            const source =
                atmosphereContext._overrideCameraPositionECEF ?? atmosphereContext.camera?.position;
            let cameraECEF: Vector3 | null = null;
            if (source != null) {
                cameraECEF = cameraScratch
                    .copy(source)
                    .applyMatrix4(atmosphereContext.matrixWorldToECEF.value);
            }
            refreshLocalFogVolumeUniforms(
                atmosphereContext.localFogVolumeInstances,
                cameraECEF,
                uniforms
            );
        }, NodeUpdateType.RENDER);

        // Mirror the height fog / aerial perspective depth read: same pass
        // depth texture, read through the same scenePassLoad helper (backend
        // read + the pass's own texel when this node out-renders the pass).
        const depth = scenePassLoad(depthNode, this._webglDepthRead).r.toConst();

        return Fn(() => {
            // Sky pixels carry no surface (reversed depth clears to 0, the
            // WebGL convention is ≥ 1). UE's splat reconstructs the far-plane
            // position for them (`DeviceZ = max(1e-12, DeviceZ)`), so use the
            // camera far distance along the pixel ray.
            const isSky = select(
                builder.renderer.reversedDepthBuffer,
                depth.lessThanEqual(0.0),
                depth.greaterThanEqual(1.0)
            );

            const viewZ = depthToViewZ(depth, camera);
            const positionView = screenToPositionView(
                viewportUV,
                depth,
                viewZ,
                projectionMatrix(camera),
                inverseProjectionMatrix(camera)
            ).toVar();

            const pixelViewDir = inverseProjectionMatrix(camera)
                .mul(vec4(positionGeometry, 1))
                .xyz.normalize();
            const pixelEcefDir = matrixViewToECEF.mul(vec4(pixelViewDir, 0)).xyz.normalize();
            const rel = select(
                isSky,
                pixelEcefDir.mul(cameraFar(camera)),
                matrixViewToECEF.mul(vec4(positionView, 1)).xyz.sub(cameraPositionECEF)
            ).toVar();
            const rayLen = rel.length().max(1e-3).toVar();
            const rayDir = rel.div(rayLen).toVar();
            const cameraPos = cameraPositionECEF.toVar();

            // Sun illuminance in scene units — the same product the scene's
            // direct light receives (UE's LFV directional colour is
            // `GetSunIlluminanceAccountingForSkyAtmospherePerPixelTransmittance`).
            const cameraUnit = cameraPositionUnit.add(altitudeCorrectionUnit).toVar();
            const cameraRadius = cameraUnit.length().toVar();
            const sunIlluminance = parametersNode.solarIrradiance
                .mul(
                    getTransmittanceToSun(
                        lutNode.getTextureNode("transmittance"),
                        cameraRadius,
                        cameraUnit.dot(sunDirectionECEF).div(cameraRadius)
                    )
                )
                .mul(parametersNode.sunRadianceToLuminance)
                .mul(parametersNode.luminanceScale)
                .mul(atmosphereContext.sunDirectIntensity ?? float(1.0))
                .toVar();
            const sunDir = sunDirectionECEF.normalize().toVar();

            // Sky radiance around the receiver, the substitute for UE's
            // SkySH term (see the class comment). Ground-facing rays are
            // mirrored above the horizon, like the height fog's ambient term,
            // so the volume is lit by the sky hemisphere rather than by the
            // dark ground below it.
            const up = cameraPositionECEF.normalize().toVar();
            const skyRay = rayDir
                .sub(up.mul(rayDir.dot(up).min(0.0).mul(2.0)))
                .normalize()
                .toVar();
            const skyRadiance = getIndirectLuminance(
                cameraUnit,
                skyRay,
                vec2(0.0),
                sunDirectionECEF
            )
                .get("luminance")
                .toVar();

            const luminance = vec3(0.0).toVar();
            const transmittance = float(1.0).toVar();

            // Fixed-capacity loop, the same shape as fogLight's light slots:
            // `count` gates the live prefix (a uniform break keeps the dead
            // slots from running the integral at all).
            Loop({ start: 0, end: LOCAL_FOG_VOLUME_MAX, type: "int" }, ({ i }: any) => {
                If(float(i).greaterThanEqual(uniforms.count), () => {
                    Break();
                });

                const center = uniforms.centers.element(i).toVar();
                const invTransform = uniforms.invTransforms.element(i);
                const params = uniforms.params.element(i).toVar();
                const params2 = uniforms.params2.element(i).toVar();
                const albedo = uniforms.albedos.element(i).toVar();
                const emissive = uniforms.emissives.element(i).toVar();

                const radialFogDensity = params.x.toVar();
                const heightFogDensity = params.y.toVar();
                const falloff = params.z.toVar();
                const heightFogOffset = params.w.toVar();
                const startDistance = params2.x.toVar();
                const radius = params2.y.toVar();
                const phaseG = params2.z.toVar();

                // ---- Unit-sphere space (UE's `U` suffix) ----
                const rayPosU = invTransform.mul(vec4(cameraPos.sub(center), 0)).xyz.toVar();
                const rayDirU = invTransform.mul(vec4(rayDir, 0)).xyz.normalize().toVar();
                const depthPosU = invTransform
                    .mul(vec4(cameraPos.add(rel).sub(center), 0))
                    .xyz.toVar();
                const depthLenU = depthPosU.sub(rayPosU).length().toVar();

                // UE `RayIntersectSphere(RayPosU, RayDirU, float4(0, 0, 0, 1))`:
                // with a normalized direction the quadratic is `−b ± sqrt(b² − c)`.
                const bSphere = rayDirU.dot(rayPosU).toVar();
                const cSphere = rayPosU.dot(rayPosU).sub(1.0).toVar();
                const discriminant = bSphere.mul(bSphere).sub(cSphere).toVar();
                const hit = discriminant.greaterThanEqual(0.0);
                const root = discriminant.max(0.0).sqrt().toVar();
                const tsNearRaw = select(hit, bSphere.negate().sub(root), float(-1.0));
                const tsFarRaw = select(hit, bSphere.negate().add(root), float(-1.0));

                // UE: `TsU = max(LFVStartDistance × UniformScaleInv, TsU)` with
                // `LFVStartDistance = max(globalStart, instanceStart)`.
                const startU = startDistance
                    .max(LOCAL_FOG_VOLUME_GLOBAL_START_DISTANCE)
                    .div(radius)
                    .toVar();
                const tsNear = tsNearRaw.max(startU).min(depthLenU).toVar();
                const tsFar = tsFarRaw.max(startU).min(depthLenU).toVar();

                // UE LocalFogVolumeCommon.ush:368-375 — when the volume is also
                // voxelized into the froxel grid, the analytic pass starts after
                // the segment the volumetric fog already covers. UE divides
                // `View.VolumetricFogMaxDistance` (along view Z) by the cosine to
                // the camera forward and by the unit-sphere scale. three.js
                // looks down -Z (UE down +Z); using -Z here makes a screen-centre
                // pixel's CosAngle ~= 1, self-proving the sign.
                if (this._excludeVolumetricFog && this._volumetricFogMaxDistance != null) {
                    const viewForward = matrixViewToECEF
                        .mul(vec4(0, 0, -1, 0))
                        .xyz.normalize()
                        .toVar();
                    const cosAngle = rayDir.dot(viewForward).toVar();
                    const invCosAngle = select(
                        cosAngle.greaterThan(0.0001),
                        float(1).div(cosAngle),
                        float(0)
                    ).toVar();
                    const excludeU = this._volumetricFogMaxDistance
                        .mul(invCosAngle)
                        .div(radius)
                        .toVar();
                    tsNear.assign(tsNear.max(excludeU));
                    tsFar.assign(tsFar.max(excludeU));
                }

                // UE `if (any(TsU > 0.0))`.
                If(tsNear.greaterThan(0.0).or(tsFar.greaterThan(0.0)), () => {
                    // UE: `RayTracedLengthU = max(0, abs(TsU.y − TsU.x))`.
                    const rayLenU = tsFar.sub(tsNear).abs().max(0.0).toVar();
                    If(rayLenU.greaterThan(0.0), () => {
                        const rayStartU = rayPosU.add(rayDirU.mul(tsNear)).toVar();

                        // ---- Radial integral (UE's sphere-density form) ----
                        const b = rayDirU.dot(rayStartU).toVar();
                        const c = rayStartU.dot(rayStartU).sub(1.0).toVar();
                        const h = b.mul(b).sub(c).toVar();
                        const radialOpticalDepth = float(0.0).toVar();
                        If(h.greaterThanEqual(0.0), () => {
                            const sqrtH = h.max(0.0).sqrt().toVar();
                            const length0 = b.negate().sub(sqrtH).max(0.0).toVar();
                            const length1 = b.negate().add(sqrtH).max(0.0).min(rayLenU).toVar();
                            const length0Sqr = length0.mul(length0).toVar();
                            const length1Sqr = length1.mul(length1).toVar();
                            const integral0 = c
                                .mul(length0)
                                .add(b.mul(length0Sqr))
                                .add(length0Sqr.mul(length0).div(3.0))
                                .negate()
                                .toVar();
                            const integral1 = c
                                .mul(length1)
                                .add(b.mul(length1Sqr))
                                .add(length1Sqr.mul(length1).div(3.0))
                                .negate()
                                .toVar();
                            radialOpticalDepth.assign(
                                radialFogDensity
                                    .mul(integral1.sub(integral0))
                                    .mul(3.0 / 4.0)
                                    .max(0.0)
                            );
                        });

                        // ---- Local height-fog integral ----
                        const heightOpticalDepth = float(0.0).toVar();
                        If(heightFogDensity.greaterThan(0.0), () => {
                            const startHeight = rayStartU.z.sub(heightFogOffset).toVar();
                            // UE: divide by RayDir.z, so keep it off zero.
                            const safeDirThreshold = 0.0001;
                            const signRayDirZ = select(rayDirU.z.greaterThanEqual(0.0), 1.0, -1.0);
                            const safeRayDirZ = select(
                                rayDirU.z.abs().lessThan(safeDirThreshold),
                                signRayDirZ.mul(safeDirThreshold),
                                rayDirU.z
                            ).toVar();
                            // UE's reworked form avoids feeding huge values to
                            // exp: `F0 = max(-80, StartHeight × Falloff)`.
                            const factor0 = startHeight.mul(falloff).max(-80.0).toVar();
                            const factor1 = safeRayDirZ.mul(rayLenU).mul(falloff).toVar();
                            heightOpticalDepth.assign(
                                heightFogDensity
                                    .div(falloff.mul(safeRayDirZ))
                                    .mul(
                                        exp(factor0.negate()).sub(
                                            exp(factor0.add(factor1).negate())
                                        )
                                    )
                            );
                        });

                        // ---- Combine (UE's reference path) ----
                        // `T = 1 − (1 − TR)(1 − TH)`; `OD = −log(T)`; then the
                        // volume scale converts the unit-space optical depth
                        // into the meter path (`UniformScale × 0.01` = radius m).
                        const tr = exp(radialOpticalDepth.negate());
                        const th = exp(heightOpticalDepth.negate());
                        const t = float(1.0).sub(float(1.0).sub(tr).mul(float(1.0).sub(th)));
                        const opticalDepth = log(t).negate();
                        const instanceTransmittance = exp(
                            opticalDepth.mul(radius).negate()
                        ).toVar();
                        // Albedo = 1 makes the integrated luminance factor equal
                        // the coverage (UE's Mathematica proof).
                        const coverage = float(1.0).sub(instanceTransmittance).toVar();

                        // ---- In-scattering (same equations as the volumetric fog) ----
                        // UE calls `HenyeyGreensteinPhase(-phaseG, dot(rayDir,
                        // lightDir))` with `HenyeyGreensteinPhase(G, cos) =
                        // (1 − G²) / (4π (1 + G² + 2·G·cos)^1.5)`, which with
                        // G = −phaseG is the forward lobe below.
                        const cosSun = rayDir.dot(sunDir).toVar();
                        const hg = float(1.0)
                            .sub(phaseG.mul(phaseG))
                            .div(
                                float(4.0 * Math.PI).mul(
                                    pow(
                                        float(1.0)
                                            .add(phaseG.mul(phaseG))
                                            .sub(float(2.0).mul(phaseG).mul(cosSun)),
                                        1.5
                                    )
                                )
                            )
                            .toVar();
                        const inScattering = sunIlluminance
                            .mul(hg)
                            .add(skyRadiance)
                            .mul(albedo)
                            .add(emissive)
                            .mul(coverage)
                            .toVar();

                        // ---- Back-to-front compositing (UE's per-instance loop) ----
                        // `L = L × T_i + L_i`, `T = T × T_i`.
                        luminance.assign(luminance.mul(instanceTransmittance).add(inScattering));
                        transmittance.assign(transmittance.mul(instanceTransmittance));
                    });
                });
            });

            return vec4(colorNode.rgb.mul(transmittance).add(luminance), colorNode.a).toVar();
        })();
    }
}

/**
 * Build the local fog volume compositing node. Inserted AFTER the height fog
 * and BEFORE lens flare / bloom, so the camera artifacts see the fogged scene.
 * The instance data comes from `AtmosphereContext.localFogVolumeInstances`
 * (fed by AtmosphereSystem from the theme), so every parameter edit is a
 * uniform write; only the empty ↔ non-empty transition rebuilds the graph.
 */
export const localFogVolumes = (
    colorNode: Node<"vec4">,
    depthNode: TextureNode,
    webglDepthRead = false,
    excludeVolumetricFog = false,
    volumetricFogMaxDistance: Node | null = null
): LocalFogVolumesNode =>
    new LocalFogVolumesNode(
        colorNode,
        depthNode,
        webglDepthRead,
        excludeVolumetricFog,
        volumetricFogMaxDistance
    );
