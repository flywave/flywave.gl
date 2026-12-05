// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

import {
    attribute,
    Discard,
    float,
    Fn,
    If,
    mix as tslMix,
    select,
    texture,
    uniform,
    uv as uvNode,
    vec2,
    vec4
} from "three/tsl";
import * as THREE from "three/webgpu";
import { MeshBasicNodeMaterial, MeshStandardNodeMaterial } from "three/webgpu";

function dummyTex(): THREE.DataTexture {
    const t = new THREE.DataTexture(
        new Uint8Array([255, 255, 255, 255]),
        1,
        1,
        THREE.RGBAFormat,
        THREE.UnsignedByteType
    );
    t.minFilter = THREE.LinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = false;
    t.needsUpdate = true;
    return t;
}

function transparentTex(): THREE.DataTexture {
    const t = new THREE.DataTexture(
        new Uint8Array([0, 0, 0, 0]),
        1,
        1,
        THREE.RGBAFormat,
        THREE.UnsignedByteType
    );
    t.minFilter = THREE.LinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = false;
    t.needsUpdate = true;
    return t;
}

const emptyTexture = dummyTex();
const emptyTransparentTex = transparentTex();
const emptyImageryTextures = [dummyTex(), dummyTex(), dummyTex(), dummyTex(), dummyTex()];

const _imageryTex = [
    texture(emptyImageryTextures[0]),
    texture(emptyImageryTextures[1]),
    texture(emptyImageryTextures[2]),
    texture(emptyImageryTextures[3]),
    texture(emptyImageryTextures[4])
];

_imageryTex[0].onObjectUpdate(({ object }) => object.imageryTextures[0] ?? emptyImageryTextures[0]);
_imageryTex[1].onObjectUpdate(({ object }) => object.imageryTextures[1] ?? emptyImageryTextures[1]);
_imageryTex[2].onObjectUpdate(({ object }) => object.imageryTextures[2] ?? emptyImageryTextures[2]);
_imageryTex[3].onObjectUpdate(({ object }) => object.imageryTextures[3] ?? emptyImageryTextures[3]);
_imageryTex[4].onObjectUpdate(({ object }) => object.imageryTextures[4] ?? emptyImageryTextures[4]);

const _imageryTransform = [
    uniform(new THREE.Vector4(1, 1, 0, 0)).onObjectUpdate(
        ({ object }) => object.imageryTransforms[0]
    ),
    uniform(new THREE.Vector4(1, 1, 0, 0)).onObjectUpdate(
        ({ object }) => object.imageryTransforms[1]
    ),
    uniform(new THREE.Vector4(1, 1, 0, 0)).onObjectUpdate(
        ({ object }) => object.imageryTransforms[2]
    ),
    uniform(new THREE.Vector4(1, 1, 0, 0)).onObjectUpdate(
        ({ object }) => object.imageryTransforms[3]
    ),
    uniform(new THREE.Vector4(1, 1, 0, 0)).onObjectUpdate(
        ({ object }) => object.imageryTransforms[4]
    )
];

const _imageryCount = uniform(0).onObjectUpdate(({ object }) => object.imageryCount);

const _waterMaskTex = texture(emptyTexture);
_waterMaskTex.onObjectUpdate(({ object }) => object.waterMaskTexture ?? emptyTexture);

const _waterMaskTranslationAndScale = uniform(new THREE.Vector4()).onObjectUpdate(
    ({ object }) => object.waterMaskTranslationAndScale
);

const _waterMaskNoisyTranslationAndScale = uniform(new THREE.Vector4()).onObjectUpdate(
    ({ object }) => object.waterMaskNoisyTranslationAndScale
);

const _normalSampler = texture(emptyTexture);
_normalSampler.onObjectUpdate(({ object }) => object.normalSampler ?? emptyTexture);

const _frameNumber = uniform(0.0).onObjectUpdate(({ object }) => object.frameNumber);

/**
 * Per-tile clip window (uMin, vMin, uMax, vMax) in the tile's own
 * (uv.x, webMercatorY) space, plus its enable flag.
 *
 * A tile that is rendered from an ancestor's mesh (the loading-period
 * fallback) uses this to discard the fragments outside its own extent, so the
 * ancestor covers exactly the requested tile without a height raster, without
 * geometry clipping and without overlapping neighbouring tiles.
 */
const DEFAULT_CLIP_UV_RECT = new THREE.Vector4(0, 0, 1, 1);
const _clipUvRect = uniform(DEFAULT_CLIP_UV_RECT.clone()).onObjectUpdate(
    ({ object }) => object.clipUvRect ?? DEFAULT_CLIP_UV_RECT
);
const _clipEnabled = uniform(0.0).onObjectUpdate(({ object }) => object.clipEnabled ?? 0);

const _clipUvTransform = uniform(new THREE.Vector3(1, 0, 0)).onObjectUpdate(
    ({ object }) => object.clipUvTransform
);

function buildNodes() {
    const texUv = uvNode();
    const webMercatorY = attribute("webMercatorY", "float");
    const mapUv = vec2(texUv.x, webMercatorY);

    // Discard everything outside the per-tile clip window. Disabled (0) for
    // regular tiles, enabled only when an ancestor mesh is drawn for a tile
    // that has no exact resource yet.
    const clipped = _clipEnabled
        .greaterThan(0.5)
        .and(
            mapUv.x
                .lessThan(_clipUvRect.x)
                .or(mapUv.x.greaterThan(_clipUvRect.z))
                .or(mapUv.y.lessThan(_clipUvRect.y))
                .or(mapUv.y.greaterThan(_clipUvRect.w))
        );

    // The clip discard must be a flow statement (`if (clipped) { discard; }`).
    // `Discard()` is a void expression, so placing it in a select() VALUE
    // branch (`clipped.select(Discard(), color)`) breaks the vec4 colour
    // build: three emits `TSL: Invalid generated code, expected a "vec4"`
    // and silently falls back to a constant, dropping the discard entirely
    // (regression guarded in test/shaders/QuantizedTerrainDiscard.test.ts).
    // The Fn lives at module scope so every material instance references the
    // same node graph and compiles to one shared pipeline — per-instance Fn
    // colour nodes would recompile per tile (see QuantizedDecalMaterial).
    const colorNode = Fn(() => {
        If(clipped, () => {
            Discard();
        });

        const color = vec4(0.0).toVar();

        for (let i = 0; i < 5; i++) {
            const tUv = vec2(
                mapUv.x.mul(_imageryTransform[i].x).add(_imageryTransform[i].z),
                mapUv.y.mul(_imageryTransform[i].y).add(_imageryTransform[i].w)
            );
            const inRange = tUv.x
                .greaterThanEqual(float(-0.001))
                .and(tUv.x.lessThanEqual(float(1.001)))
                .and(tUv.y.greaterThanEqual(float(-0.001)))
                .and(tUv.y.lessThanEqual(float(1.001)));
            const patchColor = texture(_imageryTex[i], tUv);
            color.assign(select(inRange.and(float(i).lessThan(_imageryCount)), patchColor, color));
        }

        return tslMix(color, vec4(1.0), float(0.1));
    })();

    return { colorNode, clipped };
}

const s_nodes = buildNodes();

/**
 * Quantized mesh material for rendering Cesium-style quantized-mesh terrain.
 *
 * All per-tile data is read directly from the mesh object at render time via
 * onObjectUpdate, so no per-tile properties exist on the material itself.
 * This ensures the shader is compiled only once and shared by all tiles.
 */
export class QuantizedMeshMaterial extends MeshStandardNodeMaterial {
    public defines: Record<string, unknown> = {};
    private _isSharedSingleton?: boolean;

    constructor(parameters?: THREE.MeshStandardMaterialParameters) {
        super(parameters);
        // Shared module-scope graph: discards fragments outside the tile's
        // clip window (`clipEnabled` is zero for regular tiles, so the branch
        // is a no-op for them), then blends the imagery layers on top.
        this.colorNode = s_nodes.colorNode;
    }

    dispose() {
        if (this._isSharedSingleton) return;
        super.dispose();
    }

    markSharedSingleton(): this {
        this._isSharedSingleton = true;
        return this;
    }
}

const defaultQuantizedMeshMaterial = new QuantizedMeshMaterial({
    wireframe: false,
    transparent: false,
    blending: THREE.NoBlending
}).markSharedSingleton();

export { emptyTexture, emptyTransparentTex, emptyImageryTextures, defaultQuantizedMeshMaterial };

// ---------------------------------------------------------------------------
// Projector decal material — one MESH (and one material instance) per layer
// per tile, mirroring the DEM layer×mesh pipeline. The decal mesh shares the
// quantized tile geometry (worker geometry carries uv + webMercatorY), so its
// depth is bit-identical to the base surface (depthWrite off, no z-fighting).
//
// The decal TEXTURE and the tile-UV transform are PER-MATERIAL nodes set once
// at creation (quantized tiles rebuild their objects on every load — no
// in-place updates needed). The colorNode is a PLAIN expression (no Fn
// wrapper): every instance generates byte-identical WGSL → one shared
// pipeline (per-material Fn colorNodes caused a recompile per tile — DEM
// path lesson). Transform math: SIGNED south-anchor offset, see
// computeDecalUvTransform in QuantizedMesh.ts.
// ---------------------------------------------------------------------------
export class QuantizedDecalMaterial extends MeshBasicNodeMaterial {
    /** Decal texture node; value is set once at creation. */
    public decalTexNode: any;
    /** Tile-UV → decal-UV transform (x/y = scale, z/w = offset). */
    public uvTexTransform: any;
    /** Layer opacity. */
    public opacityUniform: any;

    constructor(parameters?: THREE.MeshBasicMaterialParameters) {
        super({
            wireframe: false,
            transparent: true,
            blending: THREE.NormalBlending,
            ...parameters
        });
        this.depthWrite = false;

        this.uvTexTransform = uniform(new THREE.Vector4(1, 1, 0, 0));
        this.opacityUniform = uniform(1);

        const texUv = uvNode();
        const webMercatorY = attribute("webMercatorY", "float");
        const tUv = vec2(
            texUv.x.mul(this.uvTexTransform.x).add(this.uvTexTransform.z),
            webMercatorY.mul(this.uvTexTransform.y).add(this.uvTexTransform.w)
        );
        const inRange = tUv.x
            .greaterThanEqual(float(0))
            .and(tUv.x.lessThanEqual(float(1)))
            .and(tUv.y.greaterThanEqual(float(0)))
            .and(tUv.y.lessThanEqual(float(1)));
        const gate = select(inRange, float(1), float(0));
        this.decalTexNode = texture(emptyTransparentTex, tUv);
        const a = this.decalTexNode.a.mul(this.opacityUniform).mul(gate);
        this.colorNode = vec4(this.decalTexNode.rgb.mul(this.opacityUniform), a).toVar();
    }
}
