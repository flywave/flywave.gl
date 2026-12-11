/* Copyright (C) 2025 flywave.gl contributors */

import { GeoBox, GeoCoordinates, sphereProjection } from "@flywave/flywave-geoutils";
import { type MapViewOptions, MapView, MapViewPowerPreference } from "@flywave/flywave-mapview";
import * as TestUtils from "@flywave/flywave-test-utils/WebGLStub";
import { expect } from "chai";
import * as sinon from "sinon";
import * as THREE from "three/webgpu";

import { MapControls } from "../src/MapControls";

/**
 * A control that reports every ground pick as landing on the camera itself-
 * exactly what a ray cast from a camera resting on the surface does (the ray
 * origin lies on the ellipsoid, so the intersection distance is zero).
 */
class GroundedMapControls extends MapControls {
    constructor(mapView: MapView) {
        super(mapView, { pivotIndicator: false });
    }

    updateOnce() {
        return (this as any).update();
    }

    protected rayCastWorld(result: THREE.Vector3, origin: THREE.Vector3): number {
        result.copy(origin);
        return 0;
    }
}

describe("Grounded camera constraints and controls", function () {
    let sandbox: sinon.SinonSandbox;
    let canvas: HTMLCanvasElement;
    let mapViewOptions: MapViewOptions;

    beforeEach(function () {
        sandbox = sinon.createSandbox();
        const clearColorStub = sandbox.stub();
        const rendererStub = TestUtils.getRendererStub(sandbox, clearColorStub) as any;
        // The default stub returns undefined for both; the controls' unproject
        // path needs a real viewport and a finite pixel ratio.
        rendererStub.getPixelRatio = () => 1;
        rendererStub.getViewport = (viewport: THREE.Vector4) =>
            viewport.set(0, 0, canvas.width, canvas.height);
        sandbox.stub(THREE, "WebGPURenderer" as never).returns(rendererStub);

        canvas = document.createElement("canvas");
        canvas.width = 1033;
        canvas.height = 1793;
        // PivotIndicator (and the controls) require a parent element.
        document.body.appendChild(canvas);

        mapViewOptions = {
            canvas,
            powerPreference: MapViewPowerPreference.HighPerformance,
            movementThrottleTimeout: 50,
            addBackgroundDatasource: false,
            maxVisibleDataSourceTiles: 300,
            lodMinTilePixelSize: 512,
            maxGeometryHeight: 8848,
            minGeometryHeight: 0,
            zoomLevel: 17,
            projection: sphereProjection,
            enablePolarDataSource: false,
            target: new GeoCoordinates(36.79460588481734, 117.61746743784798, 0)
        };
    });

    afterEach(function () {
        canvas.remove();
        sandbox.restore();
    });

    const cameraAltitude = (mapView: MapView) =>
        mapView.projection.unprojectPoint(mapView.camera.position).altitude!;

    it("degenerate bounds do not pin the camera eye", function () {
        const mapView = new MapView(mapViewOptions);
        mapView.projection.projectPoint(new GeoCoordinates(10, 20, 500), mapView.camera.position);
        mapView.camera.updateMatrixWorld(true);
        mapView.geoMaxBounds = new GeoBox(new GeoCoordinates(0, 0), new GeoCoordinates(0, 0));
        const positionBefore = mapView.camera.position.clone();

        (mapView as any).constrainCameraPositionToBounds();

        expect(mapView.camera.position).deep.equals(positionBefore);
        mapView.dispose();
    });

    it("degenerate bounds do not pin the view target", function () {
        const mapView = new MapView(mapViewOptions);
        mapView.lookAt({
            target: new GeoCoordinates(20, 20, 0),
            distance: 500,
            tilt: 0
        });
        mapView.geoMaxBounds = new GeoBox(new GeoCoordinates(0, 0), new GeoCoordinates(0, 0));

        (mapView as any).updateLookAtSettings();

        const target = mapView.projection.unprojectPoint(mapView.worldTarget);
        expect(target.longitude).to.be.closeTo(20, 1e-3);
        expect(target.latitude).to.be.closeTo(20, 1e-3);
        mapView.dispose();
    });

    it("a zero ceiling cannot pin the camera at ground level", function () {
        const mapView = new MapView({
            ...mapViewOptions,
            minCameraHeight: 5,
            minCameraHeightFloor: true,
            maxCameraHeight: 0
        });
        mapView.projection.projectPoint(new GeoCoordinates(10, 20, 200), mapView.camera.position);
        mapView.camera.updateMatrixWorld(true);

        (mapView as any).applyCameraAltitudeConstraints(0);

        expect(cameraAltitude(mapView)).to.be.closeTo(200, 1e-2);
        mapView.dispose();
    });

    it("wheel zoom-out lifts a camera resting on the ground", function () {
        const mapView = new MapView(mapViewOptions);
        const target = new GeoCoordinates(36.79460588481734, 117.61746743784798, 0);
        mapView.projection.projectPoint(target, mapView.camera.position);
        mapView.camera.updateMatrixWorld(true);
        // Refresh the derived center so the stale look-at distance cannot feed
        // the balance pass with a pivot the camera is not actually on.
        (mapView as any).updateLookAtSettings();
        expect(cameraAltitude(mapView)).to.be.closeTo(0, 1e-2);

        const controls = new GroundedMapControls(mapView);
        const windowEventHandler = (controls as any).windowEventHandler;
        windowEventHandler.lastMouseX = canvas.width / 2;
        windowEventHandler.lastMouseY = canvas.height / 2;
        // A wheel notch downwards: the handler accumulates -2 per notch and the
        // zoom path reads a negative delta as zoom-out.
        windowEventHandler.lastMouseZ = -2;

        for (let i = 0; i < 30; i++) {
            controls.updateOnce();
        }

        expect(cameraAltitude(mapView)).to.be.greaterThan(1);
        controls.destroy();
        mapView.dispose();
    });
});
