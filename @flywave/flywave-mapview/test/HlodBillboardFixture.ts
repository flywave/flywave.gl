/* Copyright (C) 2025 flywave.gl contributors */

import type { BillboardNormalMode } from "../src/hlod/BillboardMeta";

/** Shared contract-v1 billboard metadata fixture for the HLOD billboard tests. */
export function billboardMetaJson(
    sideViewCount = 8,
    includeTopDown = true,
    normalMode: BillboardNormalMode = "v9"
): Record<string, unknown> {
    const frames: Array<Record<string, unknown>> = [];
    for (let i = 0; i < sideViewCount; i++) {
        const yawDegrees = 90 - (360 * i) / sideViewCount;
        const yaw = (yawDegrees * Math.PI) / 180;
        frames.push({
            kind: "side",
            index: i,
            yawDegrees,
            normal: [-Math.sin(yaw), Math.cos(yaw), 0],
            tangentX: [Math.cos(yaw), Math.sin(yaw), 0],
            uvRect: [(i % 4) * 0.25, Math.floor(i / 4) / 3, 0.25, 1 / 3]
        });
    }
    if (includeTopDown) {
        frames.push({
            kind: "top",
            index: sideViewCount,
            yawDegrees: null,
            normal: [0, 0, 1],
            tangentX: [1, 0, 0],
            uvRect: [0, 2 / 3, 0.25, 1 / 3]
        });
    }
    return {
        version: 1,
        species: "oak",
        upAxis: "z",
        sideViewCount,
        includeTopDown,
        bakerVersion: "1.0.0",
        card: { width: 10, bottom: 0, top: 12, topCardHeight: 8 },
        atlas: { columns: 4, rows: 3, frameSize: 256 },
        frames,
        textures: {
            colorOpacity: "oak.coloropacity.png",
            normalRoughness: "oak.normalroughness.png",
            subsurface: null
        },
        material: {
            opacityMaskClipValue: 0.1,
            twoSided: false,
            shadingModel: "two-sided-foliage",
            ditheredLodTransition: true,
            castShadowAsMasked: false,
            normalMode
        }
    };
}

export function billboardInstancesJson(): Record<string, unknown> {
    return {
        version: 1,
        assets: [
            {
                species: "oak",
                asset: "../species/oak.billboard.json",
                instances: [
                    {
                        translation: [10, 20, 0],
                        rotation: [0, 0, 0, 1],
                        scale: [1, 1, 1]
                    }
                ]
            }
        ]
    };
}
