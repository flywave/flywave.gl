// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

import {
    instancedBufferAttribute,
    log,
    mix,
    pow,
    screenSize,
    uniform,
    vec3,
    vec4
} from "three/tsl";
import {
    type BufferAttribute,
    type NodeBuilder,
    AdditiveBlending,
    PointsNodeMaterial
} from "three/webgpu";

import { cameraFar, projectionMatrix } from "../tsl/accessors";
import { FnLayout } from "../tsl/FnLayout";
import { FnVar } from "../tsl/FnVar";
import type { Node } from "../tsl/node";
import { getAtmosphereContext } from "./AtmosphereContext";

const log10 = FnLayout({
    name: "log10",
    type: "float",
    inputs: [{ name: "x", type: "float" }]
})(([x]) => log(x).mul(1 / Math.log(10)));

// See: https://en.wikipedia.org/wiki/Surface_brightness
const magnitudeToLuminance = /*#__PURE__*/ FnVar(
    (magnitude: Node<"float">, solidAngle: Node<"float">): Node<"float"> => {
        const steradiansToSquareArcSecs = 4.25e10;
        const surfaceBrightness = magnitude
            .add(log10(solidAngle.mul(steradiansToSquareArcSecs)).mul(2.5))
            .toConst();
        return pow(10, surfaceBrightness.mul(-0.4)).mul(10.8e4);
    }
);

export class StarsNodeMaterial extends PointsNodeMaterial {
    // Pixels the point is assumed to cover when its flux is spread into a
    // per-pixel luminance. It has to match the rasterized size (the material's
    // `size`, 1 px): a larger value here only spreads the same flux thinner,
    // it does not draw a bigger point.
    pointSize = uniform(1);
    // The physical luminance above is scaled into display range at the end of
    // the sky pipeline, whose fixed daylight exposure leaves the unscaled
    // catalogue below the tone-mapping floor. This multiplier brings the stars
    // back without touching the brightness model; the theme overrides it with
    // `atmosphere.stars.intensity`.
    intensity = uniform(5e5);

    magnitudeRange = [-2, 8];

    positionBuffer?: BufferAttribute;
    magnitudeBuffer?: BufferAttribute;
    colorBuffer?: BufferAttribute;

    constructor() {
        super();
        this.depthTest = true;
        this.depthWrite = false;
        this.transparent = true;
        this.blending = AdditiveBlending;
        this.sizeAttenuation = false;
    }

    override setupNormal(): Node {
        return vec3(0);
    }

    override setup(builder: NodeBuilder): void {
        const atmosphereContext = getAtmosphereContext(builder);
        const camera = atmosphereContext.camera ?? builder.camera;
        if (camera == null) {
            return;
        }

        const { positionBuffer, magnitudeBuffer, colorBuffer } = this;
        if (positionBuffer == null || magnitudeBuffer == null || colorBuffer == null) {
            super.setup(builder);
            return;
        }

        const instancePosition = instancedBufferAttribute(positionBuffer, "vec3");
        const instanceMagnitude = instancedBufferAttribute(magnitudeBuffer, "float");
        const instanceColor = instancedBufferAttribute(colorBuffer, "vec3");

        const { matrixECIToECEF, matrixECEFToWorld, parametersNode } = atmosphereContext;
        const { luminanceScale } = parametersNode;

        const directionECEF = matrixECIToECEF.mul(vec4(instancePosition, 0)).xyz;
        const directionWorld = matrixECEFToWorld.mul(vec4(directionECEF, 0)).xyz;
        this.positionNode = directionWorld.mul(cameraFar(camera));

        // Magnitude is stored between 0 to 1 within the given range:
        const magnitude = mix(this.magnitudeRange[0], this.magnitudeRange[1], instanceMagnitude.x);

        // This is only true at the screen center, but they are points anyway.
        const solidAngle = this.pointSize
            .mul(2)
            .div(screenSize.y.mul(projectionMatrix(camera)[1][1]))
            .pow2();
        const luminance = magnitudeToLuminance(magnitude, solidAngle);

        this.colorNode = luminance
            .mul(luminanceScale)
            .mul(instanceColor)
            .mul(this.intensity)
            .toVertexStage();

        super.setup(builder);
    }
}
