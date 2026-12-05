// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

import {
    attribute,
    cross,
    dot,
    float,
    Fn,
    If,
    mix as tslMix,
    normalize,
    positionLocal,
    select,
    texture,
    transformNormalToView,
    uniform,
    uv as uvNode,
    vec2,
    vec3,
    vec4
} from "three/tsl";
import * as THREE from "three/webgpu";
import { MeshBasicNodeMaterial, MeshStandardNodeMaterial } from "three/webgpu";

function dummyTex(alpha: number = 255): THREE.DataTexture {
    const t = new THREE.DataTexture(
        new Uint8Array([255, 255, 255, alpha]),
        1,
        1,
        THREE.RGBAFormat,
        THREE.UnsignedByteType
    );
    t.minFilter = THREE.LinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = false;
    t.wrapS = THREE.ClampToEdgeWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    t.needsUpdate = true;
    return t;
}

const emptyOpaqueTex = dummyTex(255);
const emptyTransparentTex = dummyTex(0);

export type DEMLayerKind = "base" | "overlay" | "projector";

// ---------------------------------------------------------------------------
// SHARED SINGLETON NODE GRAPHS (one per layer variant).
//
// CRITICAL performance contract (proven by the pre-refactor DEMTileMeshMaterial
// at 60fps): the TSL graphs are built ONCE at module load. Every material
// instance assigns these same node instances, so every tile compiles to the
// SAME generated shader → one pipeline per variant for the whole scene.
// Per-mesh values are resolved at draw time via onObjectUpdate reading plain
// properties from the mesh object (see TerrainLayerMesh). Material INSTANCES
// are still per-mesh (never shared), but the compiled program is shared.
// ---------------------------------------------------------------------------

// Height-map (elevation) texture — vertex displacement + fragment workaround.
//
// LOAD-BEARING: every shared texture node needs its OWN dummy texture
// instance BOTH at module init AND as its per-draw fallback.
// TextureNode.getUniformHash() is `this.value.uuid`; UniformNode.generate()
// merges nodes that hash alike into ONE binding. Two paths put two nodes on
// the same value, and either one silently kills a binding:
// 1. sharing one dummy instance at module init (fixed below), and
// 2. the per-draw callbacks collapsing to a SHARED fallback
//    (`?? emptyOpaqueTex`) whenever tile data has not arrived yet — on a cold
//    load the FIRST build then hashes nodes identically, the imagery node is
//    merged into the height-map binding, its own binding never exists, and
//    every tile draw fails WebGPU validation → whole tiles silently vanish.
const _heightMapTex = texture(dummyTex(255));
const _heightMapFallback = dummyTex(255);
_heightMapTex.onObjectUpdate(({ object }) => object.heightMapTexture ?? _heightMapFallback);

// Previous elevation texture, sampled only while a DEM refinement crossfade
// is running (parent DEM -> exact DEM). Same dummy/fallback contract as
// _heightMapTex: a distinct dummy instance is REQUIRED, otherwise the two
// nodes hash alike and one binding is silently dropped.
const _heightMapTexPrev = texture(dummyTex(255));
const _heightMapFallbackPrev = dummyTex(255);
_heightMapTexPrev.onObjectUpdate(
    ({ object }) => object.heightMapTexturePrev ?? _heightMapFallbackPrev
);

// Ground-modification (brush/excavation) height+mask texture.
const _modifierTex = texture(dummyTex(255));
const _modifierFallback = dummyTex(255);
_modifierTex.onObjectUpdate(({ object }) => object.modifierTexture ?? _modifierFallback);

// This layer's albedo / decal texture — SHARED node used DIRECTLY in the
// graph. Re-wrapping it as `texture(_layerTex, uv)` clones the node and the
// clone does not carry this update callback; keep sampling through this node
// itself (attach uv via `.uvNode`, see below).
//
// Load-bearing construction detail: the node is created WITHOUT a uv
// argument, so `updateMatrix` stays true and TextureNode.setup() ends its
// updateType re-computation with OBJECT (matrix uniform present). Passing
// the uv to texture() — or assigning `.uvNode` before setUpdateMatrix runs
// — would let setup() stomp updateType back to NONE and the per-draw swap
// below would never execute. NodeFrame.updateNode() honors updateType at
// CALL time, not registration time.
const _layerTex = texture(dummyTex(255));
const _layerFallback = dummyTex(255);
_layerTex.onObjectUpdate(({ object }) => object.layerTexture ?? _layerFallback);

// Previous albedo/decal texture for the in-place imagery crossfade. Kept as
// its own node (and dummy) for the same binding-hash reason as above.
const _layerTexPrev = texture(dummyTex(255));
const _layerFallbackPrev = dummyTex(255);
_layerTexPrev.onObjectUpdate(({ object }) => object.layerTexturePrev ?? _layerFallbackPrev);

// Per-mesh plain-value uniforms (resolved per draw call from the mesh).
const _uvTransform = uniform(new THREE.Vector4(1, 1, 0, 0));
_uvTransform.onObjectUpdate(({ object }) => object.uvTransform ?? _uvTransform.value);

const _uvTransformPrev = uniform(new THREE.Vector4(1, 1, 0, 0));
_uvTransformPrev.onObjectUpdate(({ object }) => object.uvTransformPrev ?? _uvTransformPrev.value);

/** 0 -> previous texture, 1 -> current texture (smoothstep-eased on the CPU). */
const _imageryFade = uniform(1);
_imageryFade.onObjectUpdate(({ object }) => object.imageryFade ?? 1);

const _hasImageryPrev = uniform(0);
_hasImageryPrev.onObjectUpdate(({ object }) => object.hasImageryPrev ?? 0);

const _opacity = uniform(1);
_opacity.onObjectUpdate(({ object }) => object.opacity ?? 1);

const _hasImagery = uniform(0);
_hasImagery.onObjectUpdate(({ object }) => object.hasImagery ?? 0);

const _fallbackColor = uniform(new THREE.Color(0.5, 0.5, 0.5));
_fallbackColor.onObjectUpdate(({ object }) => object.fallbackColor ?? _fallbackColor.value);

// Per-tile geometry/elevation uniforms (same layout as the legacy material).
const _packCol0 = uniform(new THREE.Vector4());
_packCol0.onObjectUpdate(({ object }) => object.packCol0 ?? _packCol0.value);

const _patchPos0 = uniform(new THREE.Vector4());
_patchPos0.onObjectUpdate(({ object }) => object.patchPos0 ?? _patchPos0.value);
const _patchPos1 = uniform(new THREE.Vector4());
_patchPos1.onObjectUpdate(({ object }) => object.patchPos1 ?? _patchPos1.value);
const _patchPos2 = uniform(new THREE.Vector4());
_patchPos2.onObjectUpdate(({ object }) => object.patchPos2 ?? _patchPos2.value);
const _patchPos3 = uniform(new THREE.Vector4());
_patchPos3.onObjectUpdate(({ object }) => object.patchPos3 ?? _patchPos3.value);

const _demUnpack = uniform(new THREE.Vector4());
_demUnpack.onObjectUpdate(({ object }) => object.demUnpack ?? _demUnpack.value);

const _heightMapPos = uniform(new THREE.Vector4(1, 0, 0, 0));
_heightMapPos.onObjectUpdate(({ object }) => object.heightMapPos ?? _heightMapPos.value);

const _texSize = uniform(new THREE.Vector2(1, 1));
_texSize.onObjectUpdate(({ object }) => object.texSize ?? _texSize.value);

// Previous DEM sampling state, used only while a height crossfade is active.
// Kept separate from the current state because the old texture may come from
// an ancestor tile: its uv window, texel size and unpack vector all differ.
const _heightMapPosPrev = uniform(new THREE.Vector4(1, 0, 0, 0));
_heightMapPosPrev.onObjectUpdate(
    ({ object }) => object.heightMapPosPrev ?? _heightMapPosPrev.value
);

const _texSizePrev = uniform(new THREE.Vector2(1, 1));
_texSizePrev.onObjectUpdate(({ object }) => object.texSizePrev ?? _texSizePrev.value);

const _demUnpackPrev = uniform(new THREE.Vector4());
_demUnpackPrev.onObjectUpdate(({ object }) => object.demUnpackPrev ?? _demUnpackPrev.value);

/** 0 -> previous DEM surface, 1 -> current DEM surface (smoothstep on the CPU). */
const _heightFade = uniform(1);
_heightFade.onObjectUpdate(({ object }) => object.heightFade ?? 1);

const _hasHeightMapPrev = uniform(0);
_hasHeightMapPrev.onObjectUpdate(({ object }) => object.hasHeightPrev ?? 0);

// Border/texel-center offset used by tileUvToDemSample. Calibrated
// empirically (Baotou coarse-fallback sweep, 2026-11): 0.5 puts the displaced
// mesh exactly on the height-query surface; 1.5 read one texel south
// (~+220 m on the L3 fallback grid).
const _demSampleOffset = uniform(0.5);

const _skirtHeight = uniform(0);
_skirtHeight.onObjectUpdate(({ object }) => object.skirtHeight ?? 0);

const _projFactor = uniform(0);
_projFactor.onObjectUpdate(({ object }) => object.projectionFactor ?? 0);

const _modifierUVBounds = uniform(new THREE.Vector4());
_modifierUVBounds.onObjectUpdate(
    ({ object }) => object.modifierUVBounds ?? _modifierUVBounds.value
);

const _modifierOp = uniform(0);
_modifierOp.onObjectUpdate(({ object }) => object.modifierOp ?? 0);

const _hasModifier = uniform(0);
_hasModifier.onObjectUpdate(({ object }) => object.hasModifier ?? 0);

/**
 * Data-driven skirt extension on top of the fixed geometry skirt depth.
 * Set per tile from the tile's own elevation span (max - min) so the skirt
 * always reaches below the tile's lowest elevation — this is what hides
 * T-junction gaps against coarser neighbors (their straight edges cut
 * across terrain the finer edge bends around) and the hard cliffs at DEM
 * patch boundaries, regardless of how steep the data is.
 */
const _skirtExtra = uniform(0);
_skirtExtra.onObjectUpdate(({ object }) => object.skirtExtra ?? 0);

/**
 * Shared vertex-stage terrain displacement graph.
 *
 * Built EXACTLY ONCE and assigned to ALL layer variants (base / overlay /
 * projector). This is a hard correctness requirement, not just a perf one:
 * patchPos uniforms carry world-magnitude values (~6.4e6 m), where a single
 * ULP is ~0.5 m. If variants used separately built graphs, the generated
 * WGSL text would differ (e.g. base's normal block) and GPU compilers could
 * fuse/schedule the position math differently — meter-scale vertex
 * divergence and obvious z-fighting between the base and its coincident
 * decal layers. One shared node instance ⇒ identical position codegen ⇒
 * bit-identical depth for every layer of a tile.
 *
 * The normal block is always built; MeshBasicNodeMaterial variants never
 * read the varying, so their compilers eliminate it without touching the
 * live position sequence.
 */
const s_sharedNodes = (() => {
    const mercatorPosition = attribute("mercatorPosition", "vec3");
    const pos = positionLocal;
    const texUv = uvNode();
    const webMercatorY = attribute("webMercatorY", "float");

    const isSimplePatch = _packCol0.w.greaterThan(0);

    const decodeElevation = Fn(([v]: [ReturnType<typeof vec4>]) => {
        return dot(vec4(v.xyz.mul(255.0), float(-1.0)), _demUnpack);
    });

    // Same decode against the outgoing DEM's encoding (ancestor tiles may use
    // a different encoding than the tile's own data).
    const decodeElevationPrev = Fn(([v]: [ReturnType<typeof vec4>]) => {
        return dot(vec4(v.xyz.mul(255.0), float(-1.0)), _demUnpackPrev);
    });

    // The modifier texture is always mapbox terrain-rgb encoded (by
    // HeightMapModifierManager convention), so decoding MUST use the mapbox
    // constants — never reuse _demUnpack: with a terrarium DEM _demUnpack is
    // (256,1,1/256,32768), and decoding a mapbox-encoded modifier with it
    // yields negative values tens of thousands of meters deep.
    const _modifierUnpack = uniform(new THREE.Vector4(6553.6, 25.6, 0.1, 10000.0));
    const decodeModifierElevation = Fn(([v]: [ReturnType<typeof vec4>]) => {
        return dot(vec4(v.xyz.mul(255.0), float(-1.0)), _modifierUnpack);
    });

    const tileUvToDemSampleWith = Fn(
        ([t, pos, size]: [
            ReturnType<typeof vec2>,
            ReturnType<typeof vec4>,
            ReturnType<typeof vec2>
        ]) => {
            // The DEM texture carries a 1-texel border (size = core grid + 2, see
            // DemData._buildTexture), so tile-uv [0, 1] across the core grid maps
            // to texture-uv (tileUv * (texSize - 2) + K) / texSize with the
            // texel-center constant K = 0.5 (empirically calibrated — see the
            // uniform comment). Sampling raw tile-uv instead drifts the sampled
            // position across the tile — sub-meter on fine grids, tens of
            // kilometers (hundreds of meters of elevation) on coarse fallback
            // tiles.
            const sample = vec2(t.x.mul(pos.x).add(pos.z), t.y.mul(pos.x).add(pos.y));
            const core = size.x.sub(2);
            return vec2(
                sample.x.mul(core).add(_demSampleOffset.x).div(size.x),
                sample.y.mul(size.y.sub(2)).add(_demSampleOffset.x).div(size.y)
            );
        }
    );

    const tileUvToDemSample = Fn(([t]: [ReturnType<typeof vec2>]) =>
        tileUvToDemSampleWith(t, _heightMapPos, _texSize)
    );

    const tileUvToDemSamplePrev = Fn(([t]: [ReturnType<typeof vec2>]) =>
        tileUvToDemSampleWith(t, _heightMapPosPrev, _texSizePrev)
    );

    const applyModifier = Fn(([height, t]: [ReturnType<typeof float>, ReturnType<typeof vec2>]) => {
        const b = _modifierUVBounds;
        const inside = t.x
            .greaterThanEqual(b.x)
            .and(t.x.lessThanEqual(b.z))
            .and(t.y.greaterThanEqual(b.y))
            .and(t.y.lessThanEqual(b.w));
        const modUv = vec2(
            t.x.sub(b.x).div(b.z.sub(b.x)),
            float(1).sub(t.y.sub(b.y).div(b.w.sub(b.y)))
        );
        const modSample = texture(_modifierTex, modUv);
        const modH = decodeModifierElevation(modSample);
        const isAdd = _modifierOp.equal(0);
        const mod = select(
            isAdd,
            height.add(modH.mul(modSample.a)),
            tslMix(height, modH, modSample.a)
        );
        const hasA = select(modSample.a.greaterThan(0.001), mod, height);
        const ins = select(inside, hasA, height);
        return select(_hasModifier.greaterThan(0), ins, height);
    });

    const smoothElevationVertex = Fn(([t]: [ReturnType<typeof vec2>]) => {
        const hNew = decodeElevation(texture(_heightMapTex, tileUvToDemSample(t)));
        // Previous DEM sample is only meaningful while a height crossfade is
        // active; the select keeps a single-code-path graph (no per-tile
        // shader variants) and falls back to the current surface otherwise.
        const hPrev = decodeElevationPrev(texture(_heightMapTexPrev, tileUvToDemSamplePrev(t)));
        const h = select(_hasHeightMapPrev.greaterThan(0), tslMix(hPrev, hNew, _heightFade), hNew);
        return applyModifier(h, t);
    });

    const computeMvPos = Fn(([fUv, fPos]: [ReturnType<typeof vec2>, ReturnType<typeof vec3>]) => {
        const dx = fPos.x;
        const result = vec4(0, 0, 0, 1).toVar();

        If(isSimplePatch, () => {
            const p1 = _patchPos0.add(_patchPos1.mul(dx));
            const p2 = _patchPos2.add(_patchPos3.mul(dx));
            const bp = p1.add(p2.sub(p1).mul(fPos.y));
            const tn = normalize(cross(_patchPos0.xyz, _patchPos3.xyz));
            // Skirt vertices (fPos.z < 0) extend by the fixed geometry depth
            // PLUS the tile's elevation span — see _skirtExtra.
            const skirtH = select(
                fPos.z.lessThan(0),
                _skirtHeight.negate().sub(_skirtExtra),
                fPos.z
            );
            const hi = smoothElevationVertex(fUv);
            const height = hi.add(skirtH);
            result.assign(bp.add(vec4(tn.mul(height), 0.0)));
        }).Else(() => {
            result.assign(tslMix(vec4(fPos, 1.0), vec4(mercatorPosition, 1.0), _projFactor));
        });

        return result;
    });

    const vTerrainNormal = vec3(0, 1, 0).toVarying("vTerrainNormal");

    const positionNode = Fn(() => {
        const finalPos = computeMvPos(texUv, pos).xyz.toVar();

        // NOTE: computed unconditionally, NOT inside an If. In three r187 a
        // varying assigned inside a conditionally executed block no longer
        // interpolates per vertex (the whole surface shades with one constant
        // normal). The value is only consumed for simple patches; for other
        // tiles the fragment-side select picks `defaultNormal`.
        const texelsPerUV = _texSize.x.mul(_heightMapPos.x);
        const e = float(1.0).div(texelsPerUV);
        const ox = vec2(e, float(0));
        const oy = vec2(float(0), e);

        const pR = computeMvPos(texUv.add(ox), vec3(pos.x.add(e), pos.y, pos.z)).xyz;
        const pL = computeMvPos(texUv.sub(ox), vec3(pos.x.sub(e), pos.y, pos.z)).xyz;
        const pU = computeMvPos(texUv.add(oy), vec3(pos.x, pos.y.add(e), pos.z)).xyz;
        const pD = computeMvPos(texUv.sub(oy), vec3(pos.x, pos.y.sub(e), pos.z)).xyz;

        const dxa = pR.sub(pL);
        const dya = pU.sub(pD);

        vTerrainNormal.assign(transformNormalToView(normalize(cross(dxa, dya))));

        return finalPos;
    })();

    return {
        positionNode,
        vTerrainNormal,
        texUv,
        tileUvToDemSample,
        tileUvToDemSamplePrev,
        webMercatorY
    };
})();

// WORKAROUND (inherited from the legacy DEMTileMeshMaterial): sample the
// height-map once in the fragment stage so its binding gets VERTEX|FRAGMENT
// visibility; vertex-only bindings are unstable under WebGPU after LOD splits.
// The outgoing DEM texture participates in the height crossfade, so it needs
// the same visibility treatment.
function withHeightMapVisibilityFix(color, nodes) {
    const demUv = nodes.tileUvToDemSample(nodes.texUv);
    const demUvPrev = nodes.tileUvToDemSamplePrev(nodes.texUv);
    // Pure expression — assign would require an Fn() stack context, and the
    // overlay materials call this from plain-expression colorNodes.
    return color
        .add(texture(_heightMapTex, demUv).mul(0.0001))
        .add(texture(_heightMapTexPrev, demUvPrev).mul(0.0001));
}

// --- Base variant: lit, one imagery texture as albedo or solid fallback ---
//
// The color graph is a SHARED singleton assigned to every tile: identical
// node instances across materials keep NodeMaterial.customProgramCacheKey()
// (which recursively hashes node identities) equal for every tile, so the
// renderer shares ONE NodeBuilderState / WGSL for the whole scene. Per-tile
// imagery arrives through _layerTex's OBJECT update + binding rebind, and
// per-tile scalars through the onObjectUpdate uniforms — none of which
// affect the compiled shader.
const s_baseNodes = (() => {
    const mapUv = vec2(s_sharedNodes.texUv.x, s_sharedNodes.webMercatorY);
    // Imagery textures are bound with flipY = false on EVERY backend (see
    // TerrainTileLoader): three r185 flips ImageBitmap textures at upload on
    // WebGPU but at upload AND in the shader on the WebGL fallback, so a
    // texture-level flip cannot be made backend-independent. The uvTransform
    // maps tile uv to the imagery's row index in the old (flipped-texture)
    // space, where v=0 meant the tile's south edge; with zero flips the bitmap
    // row 0 is its top (north), hence the explicit 1 - v here.
    const tUv = vec2(
        mapUv.x.mul(_uvTransform.x).add(_uvTransform.z),
        float(1).sub(mapUv.y.mul(_uvTransform.y).add(_uvTransform.w))
    );
    // uv window of the outgoing image; an ancestor image covers a larger
    // geoBox, so it needs its own transform while the crossfade runs.
    const tUvPrev = vec2(
        mapUv.x.mul(_uvTransformPrev.x).add(_uvTransformPrev.z),
        float(1).sub(mapUv.y.mul(_uvTransformPrev.y).add(_uvTransformPrev.w))
    );
    // Attach the uv AFTER construction (plain property write) — see the
    // load-bearing note on _layerTex above.
    _layerTex.uvNode = tUv;
    _layerTexPrev.uvNode = tUvPrev;
    const inRange = tUv.x
        .greaterThanEqual(float(-0.01))
        .and(tUv.x.lessThanEqual(float(1.01)))
        .and(tUv.y.greaterThanEqual(float(-0.01)))
        .and(tUv.y.lessThanEqual(float(1.01)));
    const inRangePrev = tUvPrev.x
        .greaterThanEqual(float(-0.01))
        .and(tUvPrev.x.lessThanEqual(float(1.01)))
        .and(tUvPrev.y.greaterThanEqual(float(-0.01)))
        .and(tUvPrev.y.lessThanEqual(float(1.01)));

    const colorNode = Fn(() => {
        const useImagery = _hasImagery.equal(1).and(inRange);
        const currentColor = select(useImagery, _layerTex, vec4(_fallbackColor, 1.0));
        // With no outgoing image the fade starts from the same solid fallback
        // the tile rendered before its imagery arrived.
        const useImageryPrev = _hasImageryPrev.equal(1).and(inRangePrev);
        const previousColor = select(useImageryPrev, _layerTexPrev, vec4(_fallbackColor, 1.0));
        const color = tslMix(previousColor, currentColor, _imageryFade);
        return withHeightMapVisibilityFix(color, s_sharedNodes);
    })();

    return { colorNode };
})();

// NOTE: the base material's graph above and the overlay/projector colorNodes
// are per-VARIANT singletons (not per material instance): byte-identical
// WGSL per variant → still one pipeline per variant. The decal TEXTURE of
// overlay materials remains per-material (rebound via `.value =` by
// TerrainLayerMesh.setLayerTexture) because overlay/projector layers may mix
// several different textures across tiles at the same time — a single shared
// node could only hold one of them per draw.

/**
 * Lit base terrain material — one shared instance for every tile (see
 * {@link defaultDEMTileBaseMaterial}). Owns depth writing, lighting, shadow
 * receiving and picking. Renders the first available imagery texture as
 * albedo, or a solid fallback color.
 *
 * All TSL graphs are SHARED module-level singletons; per-tile state
 * (imagery texture, uvTransform, hasImagery, geometry uniforms) is resolved
 * at draw time via OBJECT-type node updates reading plain properties from
 * the mesh (see TerrainLayerMesh). Never store per-tile state on the
 * material — that forks the builder cache key (NodeMaterial
 * .customProgramCacheKey() hashes node identities) and forces one shader
 * graph build per tile, which drops frames while tiles stream in.
 */
export class DEMTileBaseMaterial extends MeshStandardNodeMaterial {
    private _isSharedSingleton?: boolean;

    constructor(parameters?: THREE.MeshStandardMaterialParameters) {
        super({ wireframe: false, transparent: false, blending: THREE.NoBlending, ...parameters });
        this.positionNode = s_sharedNodes.positionNode;
        this.colorNode = s_baseNodes.colorNode;
    }

    /**
     * Marks this instance as the process-wide base material: tile meshes
     * dispose their material when they unload (TerrainLayerMesh.dispose),
     * which must not destroy the shared instance.
     */
    markSharedSingleton(): this {
        this._isSharedSingleton = true;
        return this;
    }

    dispose() {
        if (this._isSharedSingleton) return;
        super.dispose();
    }

    public setupNormal(builder: unknown) {
        const defaultNormal = super.setupNormal(builder);
        return select(_packCol0.w.greaterThan(0), s_sharedNodes.vTerrainNormal, defaultNormal);
    }
}

/**
 * The single base material shared by every DEM terrain tile.
 *
 * A material instance per tile is not just extra memory: three's shadow pass
 * derives per-material shadow nodes (`Renderer._getShadowNodes`, cached per
 * material + version) and hashes them into the material cache key, so every
 * tile got its own `ShadowMaterial` graph — one full TSL graph build (~5 ms)
 * inside the shadow pass for every terrain tile streamed in while the camera
 * moves. Sharing the instance derives that graph once and lets
 * `NodeManager.nodeBuilderCache` serve every tile.
 */
export const defaultDEMTileBaseMaterial = new DEMTileBaseMaterial().markSharedSingleton();

/** Returns the base material for a DEM terrain tile (always the shared one). */
export function acquireDEMTileBaseMaterial(): DEMTileBaseMaterial {
    return defaultDEMTileBaseMaterial;
}

/**
 * Unlit decal overlay material for additional imagery layers AND projector
 * layers. Never writes depth, never casts/receives shadows, never picked.
 *
 * The position graph is SHARED with the base material (see s_sharedNodes) so
 * the decal's depth is bit-identical to the base surface — no z-fighting, no
 * polygon offset needed.
 *
 * Sampling is tile-UV × uvTransform for ALL decal kinds (satellite overlays
 * and projector decals ride the identical path — the world-space orthographic
 * projector-matrix mode was REMOVED: it depth-conflicted with the base
 * surface at certain view angles, which is what originally motivated the
 * UV-transform rewrite).
 *
 * The decal TEXTURE is per-material (module-level shared texture nodes lose
 * per-object values in this architecture — the "white decal" bug) and is
 * rebound IN PLACE via `.value =` by TerrainLayerMesh.setLayerTexture. The
 * colorNode is a PLAIN expression (no Fn wrapper): every material instance
 * generates byte-identical WGSL, so all tiles share ONE compiled pipeline
 * (per-material Fn colorNodes caused a recompile per tile).
 */
export class DEMTileOverlayMaterial extends MeshBasicNodeMaterial {
    /** Per-material decal texture node; rebind via `.value =` (in place). */
    public decalTexNode: any;

    constructor(parameters?: THREE.MeshBasicMaterialParameters) {
        super({
            wireframe: false,
            transparent: true,
            blending: THREE.NormalBlending,
            ...parameters
        });
        this.depthWrite = false;
        this.positionNode = s_sharedNodes.positionNode;

        // Tile-UV × uvTransform with a hard [0,1] gate. The final `1 - v`
        // mirrors the base-variant convention: imagery is bound with zero
        // texture flips on every backend (see s_baseNodes / TerrainTileLoader).
        const mapUv = vec2(s_sharedNodes.texUv.x, s_sharedNodes.webMercatorY);
        const tUv = vec2(
            mapUv.x.mul(_uvTransform.x).add(_uvTransform.z),
            float(1).sub(mapUv.y.mul(_uvTransform.y).add(_uvTransform.w))
        );
        const inRange = tUv.x
            .greaterThanEqual(float(0))
            .and(tUv.x.lessThanEqual(float(1)))
            .and(tUv.y.greaterThanEqual(float(0)))
            .and(tUv.y.lessThanEqual(float(1)));
        const gate = select(inRange, float(1), float(0));
        this.decalTexNode = texture(emptyOpaqueTex, tUv);
        const a = this.decalTexNode.a.mul(_opacity).mul(gate);
        const color = vec4(this.decalTexNode.rgb.mul(_opacity), a).toVar();
        this.colorNode = withHeightMapVisibilityFix(color, s_sharedNodes);
    }
}

export { emptyOpaqueTex, emptyTransparentTex };
