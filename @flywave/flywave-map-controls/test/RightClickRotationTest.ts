/* Copyright (C) 2025 flywave.gl contributors */

import { GeoCoordinates, sphereProjection } from "@flywave/flywave-geoutils";
import { type MapViewOptions, MapView, MapViewPowerPreference } from "@flywave/flywave-mapview";
import * as TestUtils from "@flywave/flywave-test-utils/WebGLStub";
import { expect } from "chai";
import * as sinon from "sinon";
import * as THREE from "three/webgpu";

import { MapControls } from "../src/MapControls";

class TestMapControls extends MapControls {
    constructor(mapView: MapView) {
        super(mapView, { pivotIndicator: false });
    }

    updateOnce() {
        return (this as any).update();
    }

    get input(): any {
        return (this as any).windowEventHandler;
    }
}

describe("MapControls right-button rotation", function () {
    let sandbox: sinon.SinonSandbox;
    let canvas: HTMLCanvasElement;
    let mapViewOptions: MapViewOptions;

    beforeEach(function () {
        sandbox = sinon.createSandbox();
        const rendererStub = TestUtils.getRendererStub(sandbox, sandbox.stub()) as any;
        rendererStub.getPixelRatio = () => 1;
        rendererStub.getViewport = (viewport: THREE.Vector4) =>
            viewport.set(0, 0, canvas.width, canvas.height);
        sandbox.stub(THREE, "WebGPURenderer" as never).returns(rendererStub);

        canvas = document.createElement("canvas");
        canvas.width = 1200;
        canvas.height = 800;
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
            zoomLevel: 14,
            projection: sphereProjection,
            enablePolarDataSource: false,
            target: new GeoCoordinates(36.79460588481734, 117.61746743784798, 0)
        };
    });

    afterEach(function () {
        canvas.remove();
        sandbox.restore();
    });

    function idle(controls: TestMapControls): void {
        controls.input.lastMouseX = canvas.width / 2;
        controls.input.lastMouseY = canvas.height / 2;
        for (let i = 0; i < 30; i++) {
            controls.updateOnce();
        }
    }

    it("does not turn the pointer travel before the press into a rotation", function () {
        const mapView = new MapView(mapViewOptions);
        const controls = new TestMapControls(mapView);
        idle(controls);

        const before = mapView.camera.quaternion.clone();

        // The pointer is still travelling towards the press point when the right
        // button goes down: that pre-press travel must not be played back as a
        // rotation (its inertia tail used to run on through the following click).
        controls.input.lastMouseX = canvas.width / 2 + 120;
        controls.input.mouseDown[2] = true;
        controls.updateOnce();
        const atPress = mapView.camera.quaternion.angleTo(before);

        controls.input.mouseDown[2] = false;
        for (let i = 0; i < 5; i++) {
            controls.updateOnce();
        }
        const afterClick = mapView.camera.quaternion.angleTo(before);

        expect(atPress).to.be.lessThan(1e-4);
        expect(afterClick).to.be.lessThan(1e-4);

        controls.destroy();
        mapView.dispose();
    });

    it("still rotates while the held button is dragged", function () {
        const mapView = new MapView(mapViewOptions);
        const controls = new TestMapControls(mapView);
        idle(controls);

        const before = mapView.camera.quaternion.clone();

        // Press edge: only captures the pivot.
        controls.input.mouseDown[2] = true;
        controls.updateOnce();

        // Dragging with the button held rotates from the second frame on.
        controls.input.lastMouseX = canvas.width / 2 + 60;
        controls.updateOnce();

        expect(mapView.camera.quaternion.angleTo(before)).to.be.greaterThan(0.01);

        controls.destroy();
        mapView.dispose();
    });
});
