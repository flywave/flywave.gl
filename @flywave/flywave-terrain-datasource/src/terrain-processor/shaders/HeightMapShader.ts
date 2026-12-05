/* Copyright (C) 2025 flywave.gl contributors */
// @ts-nocheck

import {
    attribute,
    Discard,
    float,
    floor as tslFloor,
    Fn,
    mod,
    uv as uvNode,
    varying,
    vec2,
    vec4
} from "three/tsl";
import * as THREE from "three/webgpu";
import { NodeMaterial } from "three/webgpu";

import { FaceTypes } from "../../quantized-terrain/quantized-stratum-mesh/decoder";

export class HeightMapShader extends NodeMaterial {
    constructor(vertexShaderType: "quantized" | "stratum") {
        super();
        this.name = "HeightMapShader";
        this.side = THREE.DoubleSide;

        const altitude = attribute("altitude", "float");
        const vheight = varying(altitude, "vheight");
        const faceType = attribute("faceType", "float");
        const webMercatorY = attribute("webMercatorY", "float");

        // WebGPU reads render targets top-to-bottom (unlike WebGL),
        // so no Y-flip is needed compared to the original RawShaderMaterial.
        if (vertexShaderType === "stratum") {
            this.positionNode = vec4(uvNode().x, uvNode().y, 0, 1);
        } else {
            this.positionNode = vec4(uvNode().x, webMercatorY, 0, 1);
        }

        this.fragmentNode = Fn(() => {
            const vector = vec4(6553.6, 25.6, 0.1, 10000.0);
            let v = tslFloor(vheight.add(vector.w).div(vector.z));
            const b = mod(v, 256.0);
            v = tslFloor(v.div(256.0));
            const g = mod(v, 256.0);
            v = tslFloor(v.div(256.0));
            const r = v;
            const color = vec4(r, g, b, float(255.0)).div(255.0);

            if (vertexShaderType === "stratum") {
                // Statement form: `Discard()` is void and must not sit in a
                // select() value branch (`vDiscard.select(Discard(), color)`
                // breaks the vec4 colour build with
                // `TSL: Invalid generated code, expected a "vec4"`; guarded in
                // test/shaders/QuantizedTerrainDiscard.test.ts).
                Discard(faceType.notEqual(float(FaceTypes.TopGroundFace)));
                return color;
            }
            return color;
        })();
    }
}
