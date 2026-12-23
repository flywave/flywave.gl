// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

import { renderGroup, uniform } from "three/tsl";
import {
    type Camera,
    type Renderer,
    type RenderTarget,
    type Texture,
    Matrix4,
    type Node,
    NodeBuilder,
    Vector2,
    Vector3
} from "three/webgpu";

import { DEFAULT_SHADOW_MAP_SIZE } from "../clouds/QualityPresets";
import { SUN_ANGULAR_RADIUS_EARTH } from "../clouds/sunPenumbra";
import { AtmosphereContextBase } from "./AtmosphereContextBase";
import { AtmosphereLUTNode } from "./AtmosphereLUTNode";
import { AtmosphereParameters } from "./AtmosphereParameters";

const vectorScratch = /*#__PURE__*/ new Vector3();

/**
 * One local fog volume, prepared by AtmosphereSystem from
 * `atmosphere.localFogVolumes` — the CPU-side counterpart of UE's
 * `FLocalFogVolumeGPUInstanceData` (`LocalFogVolumeCommon.ush`). All positions
 * are ECEF meters; the shader moves the view ray into the volume's unit-sphere
 * space with `invTransform` around `centerECEF`.
 */
export interface LocalFogVolumeInstance {
    /** Volume center, ECEF meters. */
    centerECEF: Vector3;
    /**
     * Inverse of the rotation × uniform-scale matrix (translation-free), the
     * port of UE's `PreTranslatedInvTransform`.
     */
    invTransform: Matrix4;
    /** Extinction at the center, per meter (UE `RadialFogExtinction`). */
    radialFogDensity: number;
    /** Local height-layer extinction, per meter (UE `HeightFogExtinction`). */
    heightFogDensity: number;
    /** UE `SafeFallOff`: `max(heightFogFalloff, 1) × 0.01`, unit-sphere space. */
    safeFalloff: number;
    /** Height-layer reference plane, unit-sphere coordinates. */
    heightFogOffset: number;
    /** Near exclusion distance, meters (combined with UE's 10 m global floor). */
    startDistance: number;
    /** Sphere radius, meters (UE `UniformScale`). */
    radius: number;
    /** HenyeyGreenstein phase G. */
    phaseG: number;
    /** UE `FogSortPriority` (int8 range). */
    sortPriority: number;
    /** Scene-linear scattering albedo. */
    albedo: Vector3;
    /** Scene-linear emissive color. */
    emissive: Vector3;
}

/**
 * One declarative fog volume, prepared by AtmosphereSystem from
 * `atmosphere.fogVolumes`. `centerECEF` and `toLocal` are computed in JS double
 * precision so the froxel kernel only ever sees camera-relative meters (an
 * absolute ECEF f32 has ~0.5 m ulp). `toLocal` rotates an ECEF-direction
 * vector into the volume's ENU/box-local frame with no translation.
 */
export interface FogVolumeInstance {
    /** Shape origin, ECEF meters. */
    centerECEF: Vector3;
    /** ECEF-direction -> local rotation (box includes the inverse yaw). */
    toLocal: Matrix4;
    /** 0 sphere, 1 box, 2 polygon (UE `PRIMITIVE_SPHERE_MODE` / `OBJECT_BOX_MODE`). */
    shapeCode: number;
    /** Bounding-sphere radius, meters (UE `PrimitiveVolumeBounds.w`). */
    boundsRadius: number;
    /** Ellipsoidal-height bottom/top of a polygon prism, meters. */
    minAltitude: number;
    maxAltitude: number;
    /**
     * Optional declared fog altitude band in the volume's LOCAL frame (meters
     * from `centerECEF`), converted from the theme's ellipsoidal heights on the
     * CPU. +/-1e9 when unbounded (UE Volume material height-mask idiom).
     */
    fogMinLocal: number;
    fogMaxLocal: number;
    /** Box half-extents in the rotated local frame, meters. */
    halfSize: Vector3;
    /** Volume-material extinction, 1/m. */
    extinction: number;
    /** Fog outside the shape instead of inside it. */
    invert: boolean;
    /** Polygon vertices in local ENU meters, last vertex repeats the first. */
    vertices: Vector2[];
    /** UE `FogSortPriority` (int8 range). */
    sortPriority: number;
    /** Scene-linear scattering albedo. */
    albedo: Vector3;
    /** Scene-linear emissive color. */
    emissive: Vector3;
}

/**
 * UE `GetLocalFogVolumeViewSortingData` packing rule reused for declarative
 * volumes: lower `sortPriority` sorts farther away, then far -> near by camera
 * distance, then stable by index; entries over capacity are dropped from the
 * far/low-priority end. Injection itself is additive (order-neutral), but the
 * packed vertex-slot layout needs a deterministic order.
 */
export function orderFogVolumes(
    instances: readonly FogVolumeInstance[],
    cameraECEF: { x: number; y: number; z: number } | null,
    // Keep in sync with `FOG_VOLUME_MAX` in VolumetricFogTsl.ts. Importing it
    // here would close a cycle through HeightFogTsl -> AtmosphereContext.
    capacity: number = 16
): FogVolumeInstance[] {
    const keys = instances.map((instance, index) => {
        const dx = cameraECEF ? instance.centerECEF.x - cameraECEF.x : 0;
        const dy = cameraECEF ? instance.centerECEF.y - cameraECEF.y : 0;
        const dz = cameraECEF ? instance.centerECEF.z - cameraECEF.z : 0;
        return {
            instance,
            index,
            priority: 127 - Math.max(-127, Math.min(127, Math.round(instance.sortPriority))),
            distance: Math.sqrt(dx * dx + dy * dy + dz * dz)
        };
    });
    keys.sort((a, b) => b.priority - a.priority || b.distance - a.distance || b.index - a.index);
    const discarded = Math.max(0, keys.length - capacity);
    return keys.slice(discarded).map(entry => entry.instance);
}

export class AtmosphereContext extends AtmosphereContextBase {
    lutNode: AtmosphereLUTNode;

    matrixWorldToECEF: any = uniform("mat4").setGroup(renderGroup).setName("matrixWorldToECEF");

    matrixECIToECEF: any = uniform("mat4").setGroup(renderGroup).setName("matrixECIToECEF");

    sunDirectionECEF: any = uniform("vec3").setGroup(renderGroup).setName("sunDirectionECEF");

    moonDirectionECEF: any = uniform("vec3").setGroup(renderGroup).setName("moonDirectionECEF");

    matrixMoonFixedToECEF: any = uniform("mat4")
        .setGroup(renderGroup)
        .setName("matrixMoonFixedToECEF");

    scatteringSampleCount: any = uniform(new Vector2(4, 14))
        .setGroup(renderGroup)
        .setName("scatteringSampleCount");

    matrixViewToECEF: any = uniform("mat4")
        .setGroup(renderGroup)
        .setName("matrixViewToECEF")
        .onRenderUpdate((frame, { value }) => {
            const camera = this.camera ?? frame.camera;
            if (camera == null) {
                return;
            }
            // view → ECEF = matrixWorldToECEF × camera.matrixWorld
            // (camera.matrixWorld transforms camera-local→world, i.e., view→world)
            value.multiplyMatrices(this.matrixWorldToECEF.value, camera.matrixWorld);
        });

    matrixECEFToWorld: any = uniform("mat4")
        .setGroup(renderGroup)
        .setName("matrixECEFToWorld")
        .onRenderUpdate((_, { value }) => {
            value.copy(this.matrixWorldToECEF.value).invert();
        });

    matrixECEFToView: any = uniform("mat4")
        .setGroup(renderGroup)
        .setName("matrixECEFToView")
        .onRenderUpdate((frame, { value }) => {
            const camera = this.camera ?? frame.camera;
            if (camera == null) {
                return;
            }
            value.multiplyMatrices(
                camera.matrixWorldInverse,
                value.copy(this.matrixWorldToECEF.value).invert()
            );
        });

    cameraPositionECEF: any = uniform("vec3")
        .setGroup(renderGroup)
        .setName("cameraPositionECEF")
        .onRenderUpdate((frame, { value }) => {
            if (this._overrideCameraPositionECEF != null) {
                value.copy(this._overrideCameraPositionECEF);
                return;
            }
            const camera = this.camera ?? frame.camera;
            if (camera == null) {
                return;
            }
            value
                .setFromMatrixPosition(camera.matrixWorld)
                .applyMatrix4(this.matrixWorldToECEF.value);
        });

    altitudeCorrectionECEF: any = uniform("vec3")
        .setGroup(renderGroup)
        .setName("altitudeCorrectionECEF")
        .onRenderUpdate((frame, { value }) => {
            if (this._overrideAltitudeCorrectionECEF != null) {
                value.copy(this._overrideAltitudeCorrectionECEF);
                return;
            }
            const camera = this.camera ?? frame.camera;
            if (camera == null) {
                value.setScalar(0);
                return;
            }
            // WGS84 ellipsoid parameters
            const a = 6378137.0;
            const b = 6356752.314245;
            const a2 = a * a;
            const b2 = b * b;
            const pos = vectorScratch
                .setFromMatrixPosition(camera.matrixWorld)
                .applyMatrix4(this.matrixWorldToECEF.value);

            // Project position onto ellipsoid surface (geodetic projection)
            const rx = 1 / a2;
            const ry = 1 / a2;
            const rz = 1 / b2;
            const x2 = pos.x * pos.x * rx;
            const y2 = pos.y * pos.y * ry;
            const z2 = pos.z * pos.z * rz;
            const normSquared = x2 + y2 + z2;
            if (!Number.isFinite(normSquared) || normSquared < 0.1) {
                value.setScalar(0);
                return;
            }

            // Iterative geodetic projection
            const ratio = Math.sqrt(1 / normSquared);
            const ix = pos.x * ratio;
            const iy = pos.y * ratio;
            const iz = pos.z * ratio;
            const gx = ix * rx * 2;
            const gy = iy * ry * 2;
            const gz = iz * rz * 2;
            const gLen = Math.sqrt(gx * gx + gy * gy + gz * gz);
            let lambda = ((1 - ratio) * pos.length()) / (gLen / 2);
            let correction = 0;
            let sx: number, sy: number, sz: number, error: number;
            do {
                lambda -= correction;
                sx = 1 / (1 + lambda * rx);
                sy = 1 / (1 + lambda * ry);
                sz = 1 / (1 + lambda * rz);
                const sx2 = sx * sx;
                const sy2 = sy * sy;
                const sz2 = sz * sz;
                const sx3 = sx2 * sx;
                const sy3 = sy2 * sy;
                const sz3 = sz2 * sz;
                error = x2 * sx2 + y2 * sy2 + z2 * sz2 - 1;
                correction = error / ((x2 * sx3 * rx + y2 * sy3 * ry + z2 * sz3 * rz) * -2);
            } while (Math.abs(error) > 1e-12);

            const surfX = pos.x * sx;
            const surfY = pos.y * sy;
            const surfZ = pos.z * sz;

            // Compute osculating sphere center at surface point
            // normal = (surfX/a², surfY/a², surfZ/b²) normalized
            const nx = surfX / a2;
            const ny = surfY / a2;
            const nz = surfZ / b2;
            const nLen = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
            const bottomRadius = this.parameters.bottomRadius;
            // center = surface - normal * bottomRadius
            // correction = -center = normal * bottomRadius - surface
            value.set(
                nx * nLen * bottomRadius - surfX,
                ny * nLen * bottomRadius - surfY,
                nz * nLen * bottomRadius - surfZ
            );
        });

    cameraHeight: any = uniform(0)
        .setGroup(renderGroup)
        .setName("cameraHeight")
        .onRenderUpdate((frame, self) => {
            const camera = this.camera ?? frame.camera;
            if (camera == null) {
                return;
            }
            // Compute geodetic height: project camera onto ellipsoid surface,
            // then height = distance from camera to surface point along normal.
            const a = 6378137.0;
            const b = 6356752.314245;
            const a2 = a * a;
            const b2 = b * b;
            const pos = vectorScratch
                .setFromMatrixPosition(camera.matrixWorld)
                .applyMatrix4(this.matrixWorldToECEF.value);

            // Use the altitudeCorrectionECEF offset to get the osculating sphere
            // center, then compute height as distance from center minus bottomRadius
            const rx = 1 / a2;
            const rz = 1 / b2;
            const x2 = pos.x * pos.x * rx;
            const y2 = pos.y * pos.y * rx;
            const z2 = pos.z * pos.z * rz;
            const normSquared = x2 + y2 + z2;
            if (!Number.isFinite(normSquared) || normSquared < 0.1) {
                self.value = pos.length() - this.parameters.bottomRadius;
                return;
            }
            // Iterative projection
            const ratio = Math.sqrt(1 / normSquared);
            const ix = pos.x * ratio;
            const iy = pos.y * ratio;
            const iz = pos.z * ratio;
            const gx = ix * rx * 2;
            const gy = iy * rx * 2;
            const gz = iz * rz * 2;
            const gLen = Math.sqrt(gx * gx + gy * gy + gz * gz);
            let lambda = ((1 - ratio) * pos.length()) / (gLen / 2);
            let correction = 0;
            let sx: number, sy: number, sz: number, error: number;
            do {
                lambda -= correction;
                sx = 1 / (1 + lambda * rx);
                sy = 1 / (1 + lambda * rx);
                sz = 1 / (1 + lambda * rz);
                const sx2 = sx * sx;
                const sy2 = sy * sy;
                const sz2 = sz * sz;
                const sx3 = sx2 * sx;
                const sy3 = sy2 * sy;
                const sz3 = sz2 * sz;
                error = x2 * sx2 + y2 * sy2 + z2 * sz2 - 1;
                correction = error / ((x2 * sx3 * rx + y2 * sy3 * rx + z2 * sz3 * rz) * -2);
            } while (Math.abs(error) > 1e-12);

            const surfX = pos.x * sx;
            const surfY = pos.y * sy;
            const surfZ = pos.z * sz;
            self.value = Math.sqrt(
                (pos.x - surfX) ** 2 + (pos.y - surfY) ** 2 + (pos.z - surfZ) ** 2
            );
        });

    cameraPositionUnit = this.cameraPositionECEF
        .mul(this.parametersNode.worldToUnit)
        .toVar("cameraPositionUnit"); // BUG: Cannot use toConst() here

    altitudeCorrectionUnit = this.altitudeCorrectionECEF
        .mul(this.parametersNode.worldToUnit)
        .toVar("altitudeCorrectionUnit"); // BUG: Cannot use toConst() here

    camera?: Camera;
    _overrideCameraPositionECEF?: Vector3 | null;
    _overrideAltitudeCorrectionECEF?: Vector3 | null;
    ellipsoidRadius = 6378137;
    correctAltitude = true;
    constrainCamera = true;
    showGround = true;
    accurateShadowScattering = true;
    raymarchScattering = true;

    // Analytic exponential height fog (UE `HeightFogCommon` port). Distances in
    // meters, evaluated in the ECEF frame; colors are in the pre-tonemap
    // working space of the node graph. `heightFogParams` = (density [1/m],
    // falloff [1/m], fog height [m above the ellipsoid surface at the camera
    // sub-point], start distance [m, 0 = from the camera]); `heightFogParams2`
    // = (end distance [m, 0 = off], max opacity [0..1], HenyeyGreenstein phase
    // g [0..1), directional start distance [m]); `heightFogParams3` = (sky
    // distance [m] — the range sky pixels integrate the fog over, so the
    // horizon fades into the fog instead of shearing against it —, sky light
    // influence [0..1] — 1: the fog colors are scattering albedos over the sky
    // radiance and the sun illuminance, 0: raw colors). Zero density keeps
    // every term inert, so the uniforms can sit in the context unused.
    heightFogParams: any = uniform("vec4").setGroup(renderGroup).setName("heightFogParams");

    heightFogParams2: any = uniform("vec4").setGroup(renderGroup).setName("heightFogParams2");

    heightFogParams3: any = uniform("vec4").setGroup(renderGroup).setName("heightFogParams3");

    heightFogInscattering: any = uniform("vec3")
        .setGroup(renderGroup)
        .setName("heightFogInscattering");

    heightFogDirectional: any = uniform("vec3")
        .setGroup(renderGroup)
        .setName("heightFogDirectional");

    /**
     * Second height-fog line integral (UE `FogData[1]` / `SecondFogData` of
     * the same ExponentialHeightFog, `ExponentialFogParameters2`): a second
     * density/falloff pair whose line integral is added to the first one's.
     * Same convention as `heightFogParams`: (density [1/m], falloff [1/m],
     * fog height [m — already `FogHeight + FogHeightOffset`, as
     * `FExponentialHeightFogSceneInfo` resolves it], unused). Zero density
     * contributes nothing.
     */
    heightFogSecondParams: any = uniform("vec4")
        .setGroup(renderGroup)
        .setName("heightFogSecondParams");

    /**
     * Live local fog volumes (theme `atmosphere.localFogVolumes`), prepared by
     * AtmosphereSystem in ECEF meters. Empty keeps the pass out of the graph.
     */
    localFogVolumeInstances: LocalFogVolumeInstance[] = [];

    /**
     * Live declarative fog volumes (theme `atmosphere.fogVolumes`), prepared by
     * AtmosphereSystem in ECEF meters + camera-relative ENU local coordinates.
     * Empty keeps the froxel injection loop at zero iterations.
     */
    fogVolumeInstances: FogVolumeInstance[] = [];

    /**
     * The sun light's `directIntensity` uniform, set by whoever creates the
     * light: the sky-lit fog multiplies its sun shafts by it, so
     * `atmosphere.sunIntensity` moves the scene and the fog together. `null`
     * means physical (1).
     */
    sunDirectIntensity: Node<"float"> | null = null;

    // Cloud shadow state. Populated by CloudRenderNode.updateBefore() each frame.
    // Consumed by AtmosphereLightNode.setupDirect() to attenuate direct sun light.
    cloudShadowEnabled = false;
    // The atlas the cloud node stacks its resolved shadow cascades into, and
    // the texture node the light samples it through, are shared by every cloud
    // node of this context (see clouds/cloudShadowBinding.ts): lit materials
    // bind them once, so they outlive the node that created them.
    cloudShadowAtlas: RenderTarget | null = null;
    cloudShadowArrayNode: any = null;
    // The cloud node whose frames currently fill the atlas.
    cloudShadowOwner: unknown = null;
    cloudShadowTextureNodes: any[] = [null, null, null, null];
    // Raw (non-temporally-resolved) shadow textures for ground shadow projection.
    // Using raw textures avoids temporal mismatch with current-frame cascade matrices.
    cloudShadowRawTextureNodes: any[] = [null, null, null, null];
    cloudShadowMatrices: Matrix4[] = [new Matrix4(), new Matrix4(), new Matrix4(), new Matrix4()];
    cloudShadowIntervals: Vector2[] = [
        new Vector2(0, 1),
        new Vector2(0, 1),
        new Vector2(0, 1),
        new Vector2(0, 1)
    ];

    // Strength of the sun's direct light (`atmosphere.sunIntensity`, 1 =
    // physical). The scene takes it through the sun light's `directIntensity`;
    // the clouds read it here for their sunlight, so both change together.
    sunIntensity = 1;

    cloudShadowCascadeCount = 0;
    cloudShadowFar = 50000;
    cloudShadowTopHeight = 8000;
    // Edge length in texels of the shadow maps behind the atlas: the ground
    // shadow filter works in texels of that size.
    cloudShadowMapSize = DEFAULT_SHADOW_MAP_SIZE;
    // Sun-size penumbra inputs for the ground shadow filter: the sun's angular
    // radius, the world size of one shadow texel per cascade (metres) and the
    // filter bound in texels.
    cloudShadowSunAngularRadius = SUN_ANGULAR_RADIUS_EARTH;
    cloudShadowTexelWorldSizes: number[] = [1, 1, 1, 1];
    cloudShadowMaxFilterRadius = 6;
    // Direct sun light a full ground cloud shadow retains (0..1). The lit
    // material's ambient term is far weaker than the skylight that really
    // fills a cloud shadow; without a floor the shadow reads black.
    cloudShadowGroundFloor = 0.35;
    // Receiver distance range (metres) over which ground cloud shadows fade
    // back to unshadowed ground: past it the cascade texels stop resolving
    // individual clouds and the harsh remnants read as blotches.
    cloudShadowGroundFadeStart = 40000;
    cloudShadowGroundFadeEnd = 150000;

    constructor(
        parameters = new AtmosphereParameters(),
        lutNode = new AtmosphereLUTNode(parameters)
    ) {
        // Render context: the mutable physical parameters ride uniform nodes
        // (theme `atmosphere.atmosphereParams`), so slider edits are uniform
        // writes instead of a full node-graph rebuild + shader recompile.
        super(parameters, true);
        this.lutNode = lutNode;
    }

    override dispose(): void {
        this.lutNode.dispose();
        this.cloudShadowAtlas?.dispose();
        super.dispose();
    }
}

/** @deprecated Use AtmosphereContext instead. */
export const AtmosphereContextNode = AtmosphereContext;

let fallbackContext: AtmosphereContext | undefined;

export function registerAtmosphereContext(context: AtmosphereContext): void {
    fallbackContext = context;
}

export function getAtmosphereContext(host: NodeBuilder | Renderer): AtmosphereContext {
    const hostContext = host instanceof NodeBuilder ? host.context : host.contextNode.value;
    if (typeof hostContext.getAtmosphere === "function") {
        const atmosphereContext = hostContext.getAtmosphere();
        if (atmosphereContext instanceof AtmosphereContext) {
            return atmosphereContext;
        }
    }
    if (fallbackContext != null) {
        return fallbackContext;
    }
    throw new Error("getAtmosphere() was not found in the context.");
}
