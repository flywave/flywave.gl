/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { vec4 } from "three/tsl";
import { PerspectiveCamera } from "three/webgpu";

import {
    AtmosphereContext,
    registerAtmosphereContext
} from "../../src/atmosphere/AtmosphereContext";
import { CloudRenderNode } from "../../src/atmosphere/CloudRenderNode";
import { CloudUniforms } from "../../src/clouds/CloudUniforms";

/**
 * `atmosphere.sunIntensity` must brighten the clouds together with the sunlit
 * ground: a stronger sun with unchanged clouds reads as black smoke over a
 * blown-out landscape (seen at 5.3). The clouds are not lit by the sun light
 * — they shade themselves from the atmosphere's illuminance — so the value
 * travels through `AtmosphereContext.sunIntensity` into the cloud uniforms
 * every frame, and the shader multiplies it into each sun illuminance it
 * reads (`cloudTsl.ts`).
 */

describe("sun intensity reaches the clouds（太阳强度同步到云）", function () {
    it("the cloud uniforms start at the physical sunlight", function () {
        expect(new CloudUniforms().sunIntensity.value).to.equal(1);
    });

    it("the atmosphere context starts at the physical sunlight", function () {
        expect(new AtmosphereContext().sunIntensity).to.equal(1);
    });

    it("the render node copies the context's value into the cloud uniforms every frame", function () {
        const context = new AtmosphereContext();
        context.camera = new PerspectiveCamera();
        context.camera.updateMatrixWorld();
        registerAtmosphereContext(context);
        const node = new CloudRenderNode(vec4(0));
        const update = (
            node as unknown as { _updateAtmosphereUniforms(renderer: unknown): void }
        )._updateAtmosphereUniforms.bind(node);
        // A renderer double: `getAtmosphereContext` only reads its context node.
        const renderer = { contextNode: { value: {} } };

        context.sunIntensity = 2.5;
        update(renderer);
        expect(node.cloudUniforms.sunIntensity.value).to.equal(2.5);

        context.sunIntensity = 1;
        update(renderer);
        expect(node.cloudUniforms.sunIntensity.value).to.equal(1);
    });
});
