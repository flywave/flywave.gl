/* Copyright (C) 2025 flywave.gl contributors */

import { ProjectionType } from "@flywave/flywave-geoutils";
import { expect } from "chai";

import type { MapView } from "../src/MapView";
import {
    type AtmosphereRuntimeState,
    type MapRenderState,
    readMapRenderState
} from "../src/MapRenderState";

const ATMOSPHERE_STATE: AtmosphereRuntimeState = {
    themeEnabled: true,
    enabled: true,
    isSpherical: true,
    sunTime: 1710000000000,
    isSunTimeAnimating: false,
    sunTimeTransitionDuration: 2000,
    sunIntensity: 2,
    stars: { intensity: 500000 },
    atmosphereParams: {
        rayleighScale: 1,
        mieScale: 1,
        groundAlbedo: 0.3,
        miePhaseFunctionG: 0.8,
        luminanceScale: 0
    },
    sunShadow: {
        cascades: 3,
        mapSize: 1024,
        filter: "pcf",
        maxDistance: 5000,
        normalBiasScale: 1.5,
        pcss: true,
        pcssSourceAngle: 0.5,
        pcssMaxFilterSize: 0.1
    },
    clouds: { enabled: true, config: { coverage: 0.4 } },
    aerialPerspective: {
        enabled: true,
        lighting: false,
        transmittance: true,
        inscattering: true,
        moonScattering: false,
        correctGeometricError: true
    },
    heightFog: {
        enabled: true,
        config: { enabled: true, density: 6e-4, height: 20, falloff: 0.02 }
    },
    localFogVolumes: { enabled: true, volumes: [] },
    flags: {
        showGround: true,
        raymarchScattering: true,
        higherOrderScatteringTexture: true,
        accurateShadowScattering: true,
        correctAltitude: true,
        constrainCamera: true
    }
};

function createMapView(withRuntime: boolean): MapView {
    const viewRenderManager = withRuntime
        ? {
              config: {
                  aerialPerspective: { enabled: true },
                  clouds: { enabled: true },
                  heightFog: { enabled: true },
                  localFogVolumes: { enabled: true },
                  lensFlare: { enabled: true },
                  toneMappingMode: "aces",
                  antialiasing: "smaa",
                  bloom: { enabled: false },
                  ssao: { enabled: false }
              },
              exposure: { value: 2.5 }
          }
        : undefined;

    const naniteSystem = withRuntime
        ? {
              rasterizer: "software",
              errorTargetPx: 1.5,
              hardwareRasterEdgePx: 48,
              shadowLodBias: 2,
              pageByteBudget: 1024 * 1024,
              pageBudgetPerFrame: 4,
              wind: { directionDeg: 90, strength: 0.5, speed: 1.3 }
          }
        : undefined;

    return {
        projection: { type: ProjectionType.Spherical },
        getThemeSync: () => ({
            clearColor: "#112233",
            clearAlpha: 0.5,
            fog: { color: "#aabbcc", ratio: 2, range: 100 }
        }),
        fog: { enabled: true },
        shadowsEnabled: true,
        shadowCascades: 3,
        shadowMapSize: 1024,
        shadowFilter: "pcf",
        shadowMaxDistance: 5000,
        mapRenderingManager: { viewRenderManager },
        sceneEnvironment: withRuntime ? { atmosphere: { getState: () => ATMOSPHERE_STATE } } : {},
        naniteSystem,
        naniteOcclusionEnabled: withRuntime
    } as unknown as MapView;
}

describe("readMapRenderState", function () {
    it("reads the effective state from the engine accessors", function () {
        const state: MapRenderState = readMapRenderState(createMapView(true));

        expect(state.projection).to.equal("globe");
        expect(state.clearColor).to.equal("#112233");
        expect(state.clearAlpha).to.equal(0.5);
        expect(state.fog.enabled).to.be.true;
        expect(state.fog.config?.color).to.equal("#aabbcc");
        expect(state.shadows).to.deep.equal({
            enabled: true,
            cascades: 3,
            mapSize: 1024,
            filter: "pcf",
            maxDistance: 5000
        });
        expect(state.toneMapping).to.deep.equal({ mode: "aces", exposure: 2.5 });
        expect(state.antialiasing).to.equal("smaa");
        expect(state.atmosphere).to.equal(ATMOSPHERE_STATE);
        expect(state.viewRender?.antialiasing).to.equal("smaa");
        expect(state.nanite).to.deep.equal({
            rasterizer: "software",
            errorTargetPx: 1.5,
            hardwareRasterEdgePx: 48,
            shadowLodBias: 2,
            pageByteBudget: 1024 * 1024,
            pageBudgetPerFrame: 4,
            occlusion: true,
            wind: { directionDeg: 90, strength: 0.5, speed: 1.3 }
        });
    });

    it("keeps the snapshot independent from the render-manager config", function () {
        const mapView = createMapView(true);
        const state = readMapRenderState(mapView);
        state.viewRender!.antialiasing = "none";
        expect(mapView.mapRenderingManager.viewRenderManager?.config.antialiasing).to.equal("smaa");
    });

    it("omits runtime-owned fields before the systems exist", function () {
        const state = readMapRenderState(createMapView(false));

        expect(state.toneMapping).to.be.undefined;
        expect(state.antialiasing).to.be.undefined;
        expect(state.atmosphere).to.be.undefined;
        expect(state.viewRender).to.be.undefined;
        expect(state.nanite).to.be.undefined;
        // Theme/shadow values are available without the render manager.
        expect(state.shadows.enabled).to.be.true;
        expect(state.projection).to.equal("globe");
    });
});
