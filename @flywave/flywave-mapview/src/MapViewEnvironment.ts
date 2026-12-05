/* Copyright (C) 2025 flywave.gl contributors */

import {
    type AtmosphereThemeConfig,
    type GradientSky,
    type LensFlareThemeConfig,
    type Light,
    type Sky,
    type ToneMappingMode
} from "@flywave/flywave-datasource-protocol";
import { type Vector3Like, ProjectionType } from "@flywave/flywave-geoutils";
import { getOptionValue, LoggerManager } from "@flywave/flywave-utils";
import * as THREE from "three/webgpu";

import { BackgroundDataSource } from "./BackgroundDataSource";
import { AtmosphereSystem } from "./composing/AtmosphereSystem";
import { type MapView, type MapViewOptions } from "./MapView";
import { MapViewFog } from "./MapViewFog";
import { SkyBackground } from "./SkyBackground";
import { createLight } from "./ThemeHelpers";

const logger = LoggerManager.instance.create("MapViewEnvironment");

export const DEFAULT_CLEAR_COLOR = 0xffffff;

const cache = {
    vector3: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()],
    frustumPoints: [
        new THREE.Vector3(),
        new THREE.Vector3(),
        new THREE.Vector3(),
        new THREE.Vector3(),
        new THREE.Vector3(),
        new THREE.Vector3(),
        new THREE.Vector3(),
        new THREE.Vector3()
    ]
};

export type MapViewEnvironmentOptions = Pick<
    MapViewOptions,
    "addBackgroundDatasource" | "backgroundTilingScheme" | "atmosphereOptions"
>;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Layers `MapViewOptions.atmosphereOptions` under the theme's `atmosphere`
 * section: the constructor options are the base, the theme overrides them per
 * key (recursively for nested sections such as `heightFog`), matching the
 * convention that the theme is authoritative over constructor options.
 * `undefined` override values keep the base; arrays and primitives replace.
 */
export function mergeAtmosphereThemeConfig(
    base?: AtmosphereThemeConfig,
    override?: AtmosphereThemeConfig
): AtmosphereThemeConfig | undefined {
    if (base == null) {
        return override;
    }
    if (override == null) {
        return base;
    }
    const merged: Record<string, unknown> = { ...base };
    for (const key of Object.keys(override)) {
        const overrideValue = (override as Record<string, unknown>)[key];
        if (overrideValue === undefined) {
            continue;
        }
        const baseValue = (base as Record<string, unknown>)[key];
        merged[key] =
            isPlainObject(baseValue) && isPlainObject(overrideValue)
                ? mergeAtmosphereThemeConfig(
                      baseValue as AtmosphereThemeConfig,
                      overrideValue as AtmosphereThemeConfig
                  )
                : overrideValue;
    }
    return merged as AtmosphereThemeConfig;
}
/**
 * Class handling the Scene Environment, like fog, sky, background datasource, clearColor etc
 *  for MapView
 */
export class MapViewEnvironment {
    private readonly m_fog: MapViewFog;
    private m_skyBackground?: SkyBackground;
    private readonly m_atmosphere?: AtmosphereSystem;
    private m_createdLights?: THREE.Light[];
    private m_overlayCreatedLights?: THREE.Light[];
    private readonly m_backgroundDataSource?: BackgroundDataSource;
    /** `MapViewOptions.atmosphereOptions`, the base layer under the theme. */
    private readonly m_atmosphereOptions?: AtmosphereThemeConfig;

    constructor(private readonly m_mapView: MapView, options: MapViewEnvironmentOptions) {
        this.m_atmosphereOptions = options.atmosphereOptions;
        this.m_fog = new MapViewFog(this.m_mapView.scene);
        this.m_atmosphere = new AtmosphereSystem(this.m_mapView);
        if (options.addBackgroundDatasource !== false) {
            this.m_backgroundDataSource = new BackgroundDataSource();
            this.m_mapView.addDataSource(this.m_backgroundDataSource);
        }
        if (
            options.backgroundTilingScheme !== undefined &&
            this.m_backgroundDataSource !== undefined
        ) {
            this.m_backgroundDataSource.setTilingScheme(options.backgroundTilingScheme);
        }
        this.updateClearColor();
    }

    get lights(): THREE.Light[] {
        return this.m_createdLights ?? [];
    }

    get fog(): MapViewFog {
        return this.m_fog;
    }

    get atmosphere(): AtmosphereSystem {
        return this.m_atmosphere;
    }

    get isSunTimeAnimating(): boolean {
        return this.m_atmosphere?.isSunTimeAnimating ?? false;
    }

    updateBackgroundDataSource() {
        if (this.m_backgroundDataSource) {
            this.m_backgroundDataSource.updateStorageLevelOffset();
        }
    }

    clearBackgroundDataSource() {
        if (this.m_backgroundDataSource !== undefined) {
            this.m_mapView.clearTileCache(this.m_backgroundDataSource.name);
        }
    }

    update() {
        this.m_fog.update(this.m_mapView, this.m_mapView.targetDistance);
        if (
            this.m_skyBackground !== undefined &&
            this.m_mapView.projection.type === ProjectionType.Planar
        ) {
            this.m_skyBackground.updateCamera(this.m_mapView.camera);
        }
        this.updateLights();
        this.m_atmosphere.update();
    }

    updateClearColor(clearColor?: string, clearAlpha?: number) {
        if (clearColor !== undefined) {
            this.m_mapView.renderer.setClearColor(new THREE.Color(clearColor), clearAlpha);
        } else {
            this.m_mapView.renderer.setClearColor(DEFAULT_CLEAR_COLOR, clearAlpha);
        }
    }

    updateSkyBackground(sky?: Sky, clearColor?: string) {
        if (this.m_skyBackground instanceof SkyBackground && sky !== undefined) {
            // there is a sky in the view and there is a sky option in the theme. Update the colors
            this.updateSkyBackgroundColors(sky, clearColor);
        } else if (this.m_skyBackground === undefined && sky !== undefined) {
            // there is no sky in the view but there is a sky option in the theme
            this.addNewSkyBackground(sky, clearColor);
            return;
        } else if (this.m_skyBackground instanceof SkyBackground && sky === undefined) {
            // there is a sky in the view, but not in the theme
            this.removeSkyBackGround();
        }
    }

    updateAtmosphere(options?: AtmosphereThemeConfig) {
        this.m_atmosphere?.updateOptions(
            mergeAtmosphereThemeConfig(this.m_atmosphereOptions, options)
        );
    }

    updateToneMapping(exposure?: number, mode?: ToneMappingMode) {
        this.m_atmosphere?.updateToneMapping(exposure, mode);
    }

    updateLensFlare(config?: LensFlareThemeConfig) {
        const vrm = this.m_mapView.mapRenderingManager?.viewRenderManager;
        if (vrm == null) return;
        const merged = {
            ...vrm.config.lensFlare,
            ...(config ?? { enabled: false })
        };
        vrm.setLensFlareConfig(merged);
    }

    createLight(lightDescription: Light) {
        return createLight(lightDescription);
    }

    updateLighting(lights?: Light[]) {
        if (this.m_createdLights) {
            this.m_createdLights.forEach((light: THREE.Light) => {
                this.m_mapView.scene.remove(light);
            });
        }

        this.m_overlayCreatedLights?.forEach(light => {
            this.m_mapView.overlayScene.remove(light);
            if (light instanceof THREE.DirectionalLight) {
                this.m_mapView.overlayScene.remove(light.target);
            }
        });

        if (lights !== undefined) {
            this.m_createdLights = [];
            this.m_overlayCreatedLights = [];

            lights.forEach((lightDescription: Light) => {
                const light = this.createLight(lightDescription);
                if (!light) {
                    logger.warn(
                        `MapView: failed to create light ${lightDescription.name} of type ${lightDescription.type}`
                    );
                    return;
                }
                this.m_mapView.scene.add(light);

                if ((light as THREE.DirectionalLight).isDirectionalLight) {
                    const directionalLight = light as THREE.DirectionalLight;
                    // This is needed so that the target is updated automatically, see:
                    // https://threejs.org/docs/#api/en/lights/DirectionalLight.target
                    this.m_mapView.scene.add(directionalLight.target);
                }
                this.m_createdLights!.push(light);

                const clonedLight: THREE.Light = light.clone() as THREE.Light;
                this.m_mapView.overlayScene.add(clonedLight);
                if (clonedLight instanceof THREE.DirectionalLight) {
                    this.m_mapView.overlayScene.add(clonedLight.target.clone());
                }
            });
        }
    }

    /**
     * Update the directional light camera. Note, this requires the cameras to first be updated.
     */
    updateLights() {
        // TODO: FLYWAVE-9479 Globe doesn't support shadows.
        if (
            !this.m_mapView.shadowsEnabled ||
            this.m_mapView.projection.type === ProjectionType.Spherical ||
            this.m_createdLights === undefined ||
            this.m_createdLights.length === 0
        ) {
            return;
        }

        const points: Vector3Like[] = [
            // near plane points
            { x: -1, y: -1, z: -1 },
            { x: 1, y: -1, z: -1 },
            { x: -1, y: 1, z: -1 },
            { x: 1, y: 1, z: -1 },

            // far planes points
            { x: -1, y: -1, z: 1 },
            { x: 1, y: -1, z: 1 },
            { x: -1, y: 1, z: 1 },
            { x: 1, y: 1, z: 1 }
        ];
        const transformedPoints = points.map((p, i) =>
            this.m_mapView.ndcToView(p, cache.frustumPoints[i])
        );

        this.m_createdLights.forEach(element => {
            const directionalLight = element as THREE.DirectionalLight;
            if (directionalLight.isDirectionalLight === true) {
                const lightDirection = cache.vector3[0];
                lightDirection.copy(directionalLight.target.position);
                lightDirection.sub(directionalLight.position);
                lightDirection.normalize();

                const normal = cache.vector3[1];
                if (this.m_mapView.projection.type === ProjectionType.Planar) {
                    // -Z points to the camera, we can't use Projection.surfaceNormal, because
                    // webmercator and mercator give different results.
                    normal.set(0, 0, -1);
                } else {
                    // Globe shadow support to be implemented.
                    //this.projection.surfaceNormal(target, normal);
                }

                // The camera of the shadow has the same height as the map camera, and the target is
                // also the same. The position is then calculated based on the light direction and
                // the height
                // using basic trigonometry.
                const tilt = this.m_mapView.tilt;
                const cameraHeight =
                    this.m_mapView.targetDistance * Math.cos(THREE.MathUtils.degToRad(tilt));
                const lightPosHyp = cameraHeight / normal.dot(lightDirection);

                directionalLight.target.position
                    .copy(this.m_mapView.worldTarget)
                    .sub(this.m_mapView.camera.position);
                directionalLight.position.copy(this.m_mapView.worldTarget);
                directionalLight.position.addScaledVector(lightDirection, -lightPosHyp);
                directionalLight.position.sub(this.m_mapView.camera.position);
                directionalLight.updateMatrixWorld();
                directionalLight.shadow.updateMatrices(directionalLight);

                // Fixed-ortho mode (theme `shadowOrthoSize`): keep the shadow
                // camera box stable around the map target instead of following
                // the view frustum — shadow boundaries stay put while the
                // camera moves (model/asset preview use case). Otherwise the
                // box is fitted to the frustum below every frame, which makes
                // shadow density/boundaries jump while navigating.
                const fixedOrtho = (
                    directionalLight as unknown as {
                        userData?: { shadowOrthoSize?: number };
                    }
                ).userData?.shadowOrthoSize;
                const camera = directionalLight.shadow.camera;
                if (fixedOrtho !== undefined && fixedOrtho > 0) {
                    camera.left = -fixedOrtho;
                    camera.right = fixedOrtho;
                    camera.top = fixedOrtho;
                    camera.bottom = -fixedOrtho;
                    camera.near = -fixedOrtho * 2;
                    camera.far = fixedOrtho * 4;
                    camera.updateProjectionMatrix();
                    // shadow.updateMatrices() above ran with the PREVIOUS
                    // projection — the shadow matrix must be rebuilt after the
                    // ortho box changes, otherwise sampling is garbled and the
                    // whole covered area is misclassified as shadowed.
                    directionalLight.shadow.updateMatrices(directionalLight);
                } else {
                    const pointsInLightSpace = transformedPoints.map(p =>
                        this.viewToLightSpace(p.clone(), camera)
                    );

                    const box = new THREE.Box3();
                    pointsInLightSpace.forEach(point => {
                        box.expandByPoint(point);
                    });
                    camera.left = box.min.x;
                    camera.right = box.max.x;
                    camera.top = box.max.y;
                    camera.bottom = box.min.y;
                    // Moving back to the light the near plane in order to catch high buildings, that
                    // are not visible by the camera, but existing on the scene.
                    camera.near = -box.max.z * 0.95;
                    camera.far = -box.min.z;
                    camera.updateProjectionMatrix();
                }
            }
        });
    }

    private addNewSkyBackground(sky: Sky, clearColor: string | undefined) {
        if (sky.type === "gradient" && (sky as GradientSky).groundColor === undefined) {
            sky.groundColor = getOptionValue(clearColor, "#000000");
        }
        this.m_skyBackground = new SkyBackground(
            sky,
            this.m_mapView.projection.type,
            this.m_mapView.camera
        );
        this.m_mapView.scene.background = this.m_skyBackground.texture;
    }

    private removeSkyBackGround() {
        this.m_mapView.scene.background = null;
        if (this.m_skyBackground !== undefined) {
            this.m_skyBackground.dispose();
            this.m_skyBackground = undefined;
        }
    }

    private updateSkyBackgroundColors(sky: Sky, clearColor: string | undefined) {
        if (sky.type === "gradient" && (sky as GradientSky).groundColor === undefined) {
            sky.groundColor = getOptionValue(clearColor, "#000000");
        }
        if (this.m_skyBackground !== undefined) {
            this.m_skyBackground.updateTexture(sky, this.m_mapView.projection.type);
            this.m_mapView.scene.background = this.m_skyBackground.texture;
        }
    }

    /**
     * Transfer from view space to camera space.
     * @param viewPos - position in view space, result is stored here.
     */
    private viewToLightSpace(viewPos: THREE.Vector3, camera: THREE.Camera): THREE.Vector3 {
        return viewPos.applyMatrix4(camera.matrixWorldInverse);
    }
}
