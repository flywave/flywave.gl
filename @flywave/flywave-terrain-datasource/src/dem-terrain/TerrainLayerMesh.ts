/* Copyright (C) 2025 flywave.gl contributors */

import {
    type TileGeometryBuilder,
    type TileGeometryWithTransform,
    type TileTransformation
} from "@flywave/flywave-geometry";
import { type TilingScheme, GeoBox, TileKey } from "@flywave/flywave-geoutils";
import { type Tile } from "@flywave/flywave-mapview";
import { SurfaceType } from "@flywave/flywave-mapview";
import { DataTexture, Mesh, Quaternion, RGBAFormat, Vector2, Vector3, Vector4 } from "three/webgpu";
import * as THREE from "three/webgpu";

import { type HeightMapModifierManager } from "../ground-modification-manager";
import { type ProjectionSwitchController } from "../ProjectionSwitchController";
import { type DEMLayerKind, emptyOpaqueTex } from "./DEMTileLayerMaterial";

const zAxis = new Vector3(0, 0, 1);
const ORIGIN = new Vector3();
/** mapbox terrain-rgb decoding constants; default unpack vector when no DEM encoding is given explicitly */
const DEFAULT_DEM_UNPACK = new Vector4(6553.6, 25.6, 0.1, 10000.0);

/** Non-allocating counters for the per-mesh write guard (no per-frame logging). */
export interface TerrainLayerWriteStats {
    skipped: number;
    performed: number;
}

export const terrainLayerWriteStats: TerrainLayerWriteStats = { skipped: 0, performed: 0 };

function computeHeightMapPos(tileKey: TileKey, demTileKey: TileKey, yDown: boolean): Vector3 {
    tileKey = TileKey.fromRowColumnLevel(
        !yDown ? tileKey.row : (1 << tileKey.level) - 1 - tileKey.row,
        tileKey.column,
        tileKey.level
    );
    let ah = 1;
    let H = tileKey.level;
    let ae = tileKey.row;
    let J = tileKey.column;

    for (; H > demTileKey.level; H--) {
        ah *= 2;
        ae >>= 1;
        J >>= 1;
    }
    const P = 1 / ah;

    return new Vector3(P, (tileKey.row - ae * ah) * P, (tileKey.column - J * ah) * P);
}

/**
 * Sink used to keep a tile's resources from LRU eviction while a crossfade is
 * still sampling its textures (the outgoing image / DEM may belong to an
 * ancestor tile that is otherwise free to be evicted).
 */
export interface TerrainFadePinSink {
    pinFadeResource(tileKey: TileKey): void;
    unpinFadeResource(tileKey: TileKey): void;
}

/**
 * Per-tile render state shared by all layer meshes of one tile.
 *
 * Computes the per-frame tile state once (projection interpolation, RTE
 * displacement, modifier refresh — all change-guarded) and writes the results
 * into each layer mesh's plain properties, which the shared material graphs
 * read back at draw time via onObjectUpdate. One computation, N cheap copies.
 */
export class TerrainTileState {
    private readonly m_tileKey: TileKey;
    private m_currentTile?: Tile;
    private readonly m_geometry: THREE.BufferGeometry;
    private readonly m_transformation: TileTransformation;
    private readonly m_targetZRotation: number;
    private readonly m_skirtHeight: number;
    private readonly m_isSimplePatch: boolean;
    private readonly m_yDown: boolean;
    private readonly m_terrainTilingScheme: TilingScheme;
    private readonly m_tilingSchemeTileGrid: TileGeometryBuilder;
    private readonly m_projectionSwitchController: ProjectionSwitchController;
    private readonly m_selfGeoBox: GeoBox;
    private readonly m_uPatchPos: THREE.Matrix4 = new THREE.Matrix4();
    private readonly m_scratchInterpPos: Vector3 = new Vector3();

    private m_modifierManager?: HeightMapModifierManager;
    private m_modifierVersion: number = -1;
    private m_modifierTexture: THREE.Texture | null = null;
    private readonly m_modifierUVBounds: Vector4 = new Vector4();
    private m_modifierOp: number = 0;
    private m_mergedTexture: DataTexture | null = null;

    private m_heightMapTexture: THREE.Texture | null = null;
    private readonly m_heightMapPos: Vector4 = new Vector4(1, 0, 0, 0);
    private readonly m_texSize: Vector2 = new Vector2(1, 1);
    /** Unpack vector for the current DEM texture's encoding (follows DEMData.encoding; mapbox by default) */
    private readonly m_demUnpack: Vector4 = DEFAULT_DEM_UNPACK.clone();
    /** Tile key the current height map came from (equals the tile key unless it fell back to an ancestor). */
    private m_heightDemTileKey?: TileKey;

    // --- Outgoing DEM state, only used while a refinement crossfade runs ---
    private m_heightMapTexturePrev: THREE.Texture | null = null;
    private readonly m_heightMapPosPrev: Vector4 = new Vector4(1, 0, 0, 0);
    private readonly m_texSizePrev: Vector2 = new Vector2(1, 1);
    private readonly m_demUnpackPrev: Vector4 = new Vector4();
    private m_heightFade: number = 1;
    private m_heightFadeStart: number = 0;
    private m_heightFadeDuration: number = 0;
    private m_heightFadeActive: boolean = false;
    private m_heightPrevPinKey?: TileKey;
    private m_fadePinSink?: TerrainFadePinSink;
    /**
     * Data-driven skirt extension (the tile's elevation span) pushed into the
     * shared displacement graph — see _skirtExtra in DEMTileLayerMaterial.
     */
    private m_skirtExtra: number = 0;

    private m_lastProjFactor: number = Number.NaN;
    private m_frameDirty: boolean = true;
    /**
     * Bumped whenever any value that writeTo() copies into a layer mesh changes
     * (setters, modifier refresh, fade progress/release). The per-mesh guard
     * compares this instead of re-reading every copied vector. m_frameDirty is
     * intentionally left untouched: it is a legacy setter mark that nothing
     * reads (see report), so this revision is the effective write trigger.
     */
    private m_writeRevision: number = 0;

    readonly quaternion: Quaternion = new Quaternion();
    readonly displacement: Vector3 = new Vector3();
    readonly packCol0: Vector4 = new Vector4();
    readonly patchPos0: Vector4 = new Vector4();
    readonly patchPos1: Vector4 = new Vector4();
    readonly patchPos2: Vector4 = new Vector4();
    readonly patchPos3: Vector4 = new Vector4();

    constructor(
        tileKey: TileKey,
        tilingScheme: TilingScheme,
        projectionSwitchController: ProjectionSwitchController,
        tilingSchemeTileGrid: TileGeometryBuilder,
        geometryWithTransform: TileGeometryWithTransform
    ) {
        this.m_tileKey = tileKey;
        this.m_geometry = geometryWithTransform.geometry;
        this.m_terrainTilingScheme = tilingScheme;
        this.m_projectionSwitchController = projectionSwitchController;
        this.m_tilingSchemeTileGrid = tilingSchemeTileGrid;
        this.m_transformation = geometryWithTransform.transformation;
        this.m_skirtHeight = geometryWithTransform.skirtHeight;
        this.m_isSimplePatch = geometryWithTransform.geometry.mode.is_simple_patch ?? false;
        this.m_yDown = tilingSchemeTileGrid.isYAxisDown();
        this.m_selfGeoBox = this.m_terrainTilingScheme.getGeoBox(tileKey);

        this.m_targetZRotation =
            (Math.PI * 2 * tileKey.column) /
            this.m_tilingSchemeTileGrid
                .getTilingScheme()
                .subdivisionScheme.getLevelDimensionX(tileKey.level);

        this.packCol0.set(0, 0, 0, this.m_isSimplePatch ? 1 : 0);
    }

    get tileKey(): TileKey {
        return this.m_tileKey;
    }

    /**
     * Bind the CURRENT shadow tile incarnation. The displacement must be
     * computed against the very same tile whose center the renderer adds
     * back (TileObjectsRenderer does `position = tile.center + displacement`
     * live) — replicating the legacy mesh, which read `tile.center` every
     * frame instead of snapshotting it.
     */
    attachTile(tile: Tile): void {
        this.m_currentTile = tile;
        ++this.m_writeRevision;
    }

    get geometryRef(): THREE.BufferGeometry {
        return this.m_geometry;
    }

    setModifierManager(manager: HeightMapModifierManager): void {
        this.m_modifierManager = manager;
        this.m_modifierVersion = -1;
        this.m_frameDirty = true;
        ++this.m_writeRevision;
    }

    /**
     * @param fadeDuration - Duration (ms) of the crossfade from the previous
     *   height map to this one. Only refinement (same or finer source level)
     *   fades; a downgrade to an ancestor swaps instantly, matching the
     *   previous look. `0` disables the crossfade.
     */
    setHeightMap(
        texture: THREE.Texture,
        demTileKey: TileKey,
        demUnpack?: THREE.Vector4,
        fadeDuration: number = 0
    ): void {
        const previousTexture = this.m_heightMapTexture;
        const previousDemKey = this.m_heightDemTileKey;

        // The yDown row flip is REQUIRED here: the dem texture buffer rows run
        // south-up (buffer end = north), while the rendered tile rows address
        // the parent grid from the north edge, so the parent-case uv offset
        // must mirror into the south-up fraction (verified numerically at
        // Baotou: correct dem uv.y = 0.9887; sampling uv.y = 0.0112 lands
        // ~3700 km away on the coarse fallback grid). The flip is an identity
        // no-op when dem level == tile level, which is why fine local data
        // never exposed it.
        const yDown = this.m_tilingSchemeTileGrid.isYAxisDown();
        const pos = computeHeightMapPos(this.m_tileKey, demTileKey, yDown);

        const sameTexture = previousTexture === texture;
        const isRefinement =
            previousTexture !== null &&
            !sameTexture &&
            (!previousDemKey || demTileKey.level >= previousDemKey.level);
        if (fadeDuration > 0 && isRefinement) {
            // A previous fade may still be holding a pin; release it before
            // taking over as the new outgoing state.
            this.releaseHeightFade();
            // Snapshot the outgoing sampling state BEFORE overwriting it.
            this.m_heightMapTexturePrev = previousTexture;
            this.m_heightMapPosPrev.copy(this.m_heightMapPos);
            this.m_texSizePrev.copy(this.m_texSize);
            this.m_demUnpackPrev.copy(this.m_demUnpack);
            this.m_heightFade = 0;
            this.m_heightFadeStart = performance.now();
            this.m_heightFadeDuration = fadeDuration;
            this.m_heightFadeActive = true;

            // The outgoing texture usually lives on an ancestor tile that is
            // free to be LRU-evicted; keep it alive until the fade finishes.
            if (previousDemKey) {
                this.m_heightPrevPinKey = previousDemKey;
                this.m_fadePinSink?.pinFadeResource(previousDemKey);
            }
        } else if (!sameTexture) {
            // A real change (downgrade / disabled fade / same-level rebind):
            // cancel any in-flight fade. A rebuild that re-passes the SAME
            // texture must NOT cancel it — terrain shadow tiles are recreated
            // on every imagery/DEM resource arrival, and cancelling here made
            // the height crossfade disappear after one frame.
            this.releaseHeightFade();
        }

        texture.flipY = this.m_yDown;
        this.m_heightMapTexture = texture;
        this.m_heightDemTileKey = demTileKey;
        // DEM texture pixels are uploaded in their source encoding (see DemData._buildTexture),
        // so the decoding constants must follow that encoding (terrarium's
        // (256,1,1/256,32768) has a completely different scale from mapbox —
        // hardcoding mapbox would decode terrarium terrain into hundreds of km)
        if (demUnpack) {
            this.m_demUnpack.copy(demUnpack);
        }
        const img = texture.image as { width?: number; height?: number } | undefined;
        if (img && img.width) {
            this.m_texSize.set(img.width, img.height);
        }
        this.m_heightMapPos.set(pos.x, pos.y, pos.z, 0);
        this.m_frameDirty = true;
        ++this.m_writeRevision;
    }

    /**
     * Drop the elevation texture reference (e.g. when the owning tile is
     * evicted from the terrain LRU and resourceManager.dispose() frees the
     * DEM texture). Sampling a destroyed GPU texture yields undefined
     * elevation (~1.6M m garbage) — the state must fall back to the
     * "no DEM" branch until a fresh texture arrives via setHeightMap.
     * Layer meshes/materials stay alive for warm-cache adoption.
     */
    invalidateElevation(): void {
        this.releaseHeightFade();
        this.m_heightMapTexture = null;
        this.m_heightDemTileKey = undefined;
        this.m_skirtExtra = 0;
        this.m_frameDirty = true;
        ++this.m_writeRevision;
    }

    /** Wire the sink that keeps outgoing textures alive during crossfades. */
    setFadePinSink(sink: TerrainFadePinSink | undefined): void {
        this.m_fadePinSink = sink;
    }

    pinFadeResource(tileKey: TileKey): void {
        this.m_fadePinSink?.pinFadeResource(tileKey);
    }

    unpinFadeResource(tileKey: TileKey): void {
        this.m_fadePinSink?.unpinFadeResource(tileKey);
    }

    /** Whether the height crossfade is still running (used to keep rendering). */
    get isHeightFading(): boolean {
        return this.m_heightFadeActive;
    }

    /** The shadow tile whose center the renderer adds back this frame. */
    get currentTile(): Tile | undefined {
        return this.m_currentTile;
    }

    /** Revision of the values writeTo() copies; per-mesh guards compare against it. */
    get writeRevision(): number {
        return this.m_writeRevision;
    }

    /** Projection factor advanced once per frame, before rendering passes begin. */
    get projectionFactor(): number {
        return this.m_projectionSwitchController.projectionFactor;
    }

    /** True when the modifier manager carries data newer than the last refresh. */
    get isModifierStateDirty(): boolean {
        return (
            this.m_modifierManager !== undefined &&
            this.m_modifierVersion !== this.m_modifierManager.version
        );
    }

    /**
     * Sets the data-driven skirt extension for the current DEM bake (the
     * tile's own elevation span). Skirts then always reach below the tile's
     * lowest elevation, hiding T-junction gaps against coarser neighbors and
     * the hard cliffs at DEM patch boundaries.
     */
    setSkirtExtra(extra: number): void {
        this.m_skirtExtra = Math.max(0, extra);
        this.m_frameDirty = true;
        ++this.m_writeRevision;
    }

    /** Per-frame update — verbatim replica of the legacy updateProjectionTransform. */
    updateFrame(): void {
        const projectionFactor = this.m_projectionSwitchController.projectionFactor;

        const hasRotation = this.m_transformation.interpolateTo(
            projectionFactor,
            this.m_scratchInterpPos,
            this.m_uPatchPos
        );
        if (!hasRotation) {
            this.m_uPatchPos.identity();
        }
        const e = this.m_uPatchPos.elements;
        this.patchPos0.set(e[0], e[1], e[2], e[3]);
        this.patchPos1.set(e[4], e[5], e[6], e[7]);
        this.patchPos2.set(e[8], e[9], e[10], e[11]);
        this.patchPos3.set(e[12], e[13], e[14], e[15]);

        this.quaternion.identity();
        if (!this.m_isSimplePatch) {
            const currentZRotation = this.m_targetZRotation * (1 - projectionFactor);
            this.quaternion.setFromAxisAngle(zAxis, currentZRotation);
        }

        // Live tile center, read every frame — exactly like the legacy mesh
        // (`this.m_tile.center`), so displacement self-cancels against the
        // renderer's `tile.center + displacement` regardless of when/whether
        // the tile's center value is (re)computed.
        this.displacement
            .copy(this.m_scratchInterpPos)
            .sub(this.m_currentTile ? this.m_currentTile.center : ORIGIN);

        this.m_lastProjFactor = projectionFactor;
        this.updateModifierState();
        this.updateHeightFade(performance.now());
    }

    /** Advance the DEM refinement crossfade and release its pin when done. */
    private updateHeightFade(now: number): void {
        if (!this.m_heightFadeActive) return;
        // Fade progress is time-dependent: bump every frame it is active (and
        // the frame it releases) so every layer mesh rewrites the final state.
        ++this.m_writeRevision;
        const t =
            this.m_heightFadeDuration > 0
                ? Math.min(1, (now - this.m_heightFadeStart) / this.m_heightFadeDuration)
                : 1;
        this.m_heightFade = t * t * (3 - 2 * t);
        if (t >= 1) {
            this.releaseHeightFade();
        }
    }

    private releaseHeightFade(): void {
        this.m_heightFadeActive = false;
        this.m_heightFade = 1;
        this.m_heightMapTexturePrev = null;
        if (this.m_heightPrevPinKey) {
            this.m_fadePinSink?.unpinFadeResource(this.m_heightPrevPinKey);
            this.m_heightPrevPinKey = undefined;
        }
    }

    /** Push the current tile state into one layer mesh's draw-time properties. */
    writeTo(mesh: TerrainLayerMesh): void {
        mesh.packCol0.copy(this.packCol0);
        mesh.patchPos0.copy(this.patchPos0);
        mesh.patchPos1.copy(this.patchPos1);
        mesh.patchPos2.copy(this.patchPos2);
        mesh.patchPos3.copy(this.patchPos3);
        mesh.skirtHeight = this.m_skirtHeight;
        mesh.projectionFactor = this.m_lastProjFactor;
        mesh.displacement.copy(this.displacement);
        mesh.quaternion.copy(this.quaternion);

        // Legacy parity (HeightMapTerrainMesh.updateUniforms): without a DEM
        // texture the unpack constants MUST be zero — decoding the 1×1 white
        // dummy with real unpack constants yields ~1.6M m elevation and the
        // tile launches into space.
        if (this.m_heightMapTexture) {
            mesh.heightMapTexture = this.m_heightMapTexture;
            mesh.demUnpack.copy(this.m_demUnpack);
            mesh.heightMapPos.copy(this.m_heightMapPos);
            mesh.texSize.copy(this.m_texSize);
            mesh.skirtExtra = this.m_skirtExtra;
            mesh.heightMapTexturePrev = this.m_heightMapTexturePrev;
            mesh.heightMapPosPrev.copy(this.m_heightMapPosPrev);
            mesh.texSizePrev.copy(this.m_texSizePrev);
            mesh.demUnpackPrev.copy(this.m_demUnpackPrev);
            mesh.heightFade = this.m_heightFade;
            mesh.hasHeightPrev = this.m_heightMapTexturePrev ? 1 : 0;
        } else {
            mesh.heightMapTexture = null;
            mesh.demUnpack.set(0, 0, 0, 0);
            mesh.heightMapPos.set(1, 0, 0, 0);
            mesh.texSize.set(1, 1);
            mesh.skirtExtra = 0;
            mesh.heightMapTexturePrev = null;
            mesh.heightMapPosPrev.set(1, 0, 0, 0);
            mesh.texSizePrev.set(1, 1);
            mesh.demUnpackPrev.set(0, 0, 0, 0);
            mesh.heightFade = 1;
            mesh.hasHeightPrev = 0;
        }

        if (this.m_modifierTexture) {
            mesh.hasModifier = 1;
            mesh.modifierTexture = this.m_modifierTexture;
            mesh.modifierUVBounds.copy(this.m_modifierUVBounds);
            mesh.modifierOp = this.m_modifierOp;
        } else {
            mesh.hasModifier = 0;
            mesh.modifierTexture = null;
        }

        mesh.recordWrite(this.m_writeRevision, this.m_lastProjFactor, this.m_currentTile?.center);
    }

    private updateModifierState(): void {
        if (!this.m_modifierManager) return;
        if (this.m_modifierVersion === this.m_modifierManager.version) return;
        this.m_modifierVersion = this.m_modifierManager.version;

        this.refreshModifierQuery();
        // values applied in writeTo()
        ++this.m_writeRevision;
    }

    private refreshModifierQuery(): void {
        if (this.m_mergedTexture) {
            this.m_mergedTexture.dispose();
            this.m_mergedTexture = null;
        }

        const mods = this.m_modifierManager!.findIntersectingModifiers(this.m_selfGeoBox);

        if (mods.length === 0) {
            this.m_modifierTexture = null;
            return;
        }

        if (mods.length === 1) {
            this.m_modifierTexture = mods[0].texture;
            this.m_modifierOp = mods[0].heightOperation === "replace" ? 1 : 0;
            this.computeModifierUVBounds(mods[0].geoBox);
            return;
        }

        const ref = mods[0].texture!;
        const w = ref.image.width;
        const h = ref.image.height;
        const merged = new Uint8Array(w * h * 4);

        for (const mod of mods) {
            if (!mod.texture) continue;
            const src = mod.texture.image.data as Uint8Array;
            for (let i = 0; i < src.length && i < merged.length; i += 4) {
                const a = src[i + 3];
                if (a === 0) continue;
                const w0 = merged[i + 3] / 255;
                const w1 = a / 255;
                const totalW = w0 + w1;
                if (totalW === 0) continue;
                merged[i] = (merged[i] * w0 + src[i] * w1) / totalW;
                merged[i + 1] = (merged[i + 1] * w0 + src[i + 1] * w1) / totalW;
                merged[i + 2] = (merged[i + 2] * w0 + src[i + 2] * w1) / totalW;
                merged[i + 3] = Math.max(merged[i + 3], a);
            }
        }

        const tex = new DataTexture(merged, w, h, RGBAFormat);
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = true;
        tex.needsUpdate = true;
        this.m_mergedTexture = tex;
        this.m_modifierTexture = tex;
        this.m_modifierOp = mods[0].heightOperation === "replace" ? 1 : 0;

        const unionSW = mods[0].geoBox.southWest.clone();
        const unionNE = mods[0].geoBox.northEast.clone();
        for (let i = 1; i < mods.length; i++) {
            unionSW.latitude = Math.min(unionSW.latitude, mods[i].geoBox.southWest.latitude);
            unionSW.longitude = Math.min(unionSW.longitude, mods[i].geoBox.southWest.longitude);
            unionNE.latitude = Math.max(unionNE.latitude, mods[i].geoBox.northEast.latitude);
            unionNE.longitude = Math.max(unionNE.longitude, mods[i].geoBox.northEast.longitude);
        }
        this.computeModifierUVBounds(new GeoBox(unionSW, unionNE));
    }

    private computeModifierUVBounds(modGeoBox: GeoBox): void {
        const tileMinLon = this.m_selfGeoBox.southWest.longitude;
        const tileMinLat = this.m_selfGeoBox.southWest.latitude;
        const tileMaxLat = this.m_selfGeoBox.northEast.latitude;
        const tileW = this.m_selfGeoBox.northEast.longitude - tileMinLon;
        const tileH = this.m_selfGeoBox.northEast.latitude - tileMinLat;

        const minU = (modGeoBox.southWest.longitude - tileMinLon) / tileW;
        const maxU = (modGeoBox.northEast.longitude - tileMinLon) / tileW;

        const minV = (modGeoBox.southWest.latitude - tileMinLat) / tileH;
        const maxV = (modGeoBox.northEast.latitude - tileMinLat) / tileH;

        this.m_modifierUVBounds.set(minU, minV, maxU, maxV);
    }

    /**
     * UV transform mapping tile UV space into an imagery tile's texture space.
     * Returns false when the transform is not finite.
     *
     * `invertV` (projector decals only): webMercatorY goes 0 at the tile's
     * SOUTH edge → 1 at its NORTH edge, and the projection's world y axis is
     * inverted (y-down). The correct continuous mapping (verified
     * numerically, see the y-down branch below) is a POSITIVE scale with the
     * SIGNED offset (imgMax.y − quantMax.y)/texSize.y — the decal's south
     * edge relative to the tile's south edge. Satellite imagery does NOT use
     * this: its ImageBitmap textures get a shader-side flipY and the
     * original (absolute-value) form is already correct for them.
     */
    computeTextureUvTransform(
        imageryGeoBox: GeoBox,
        imageryTilingScheme: TilingScheme,
        invertV: boolean = false
    ): THREE.Vector4 | false {
        const quantizedWorldBox = new THREE.Box3();
        quantizedWorldBox.expandByPoint(
            imageryTilingScheme.projection.projectPoint(
                this.m_selfGeoBox.southWest,
                new THREE.Vector3()
            )
        );
        quantizedWorldBox.expandByPoint(
            imageryTilingScheme.projection.projectPoint(
                this.m_selfGeoBox.northEast,
                new THREE.Vector3()
            )
        );

        const imageryWorldBox = new THREE.Box3();
        imageryWorldBox.expandByPoint(
            imageryTilingScheme.projection.projectPoint(
                imageryGeoBox.southWest,
                new THREE.Vector3()
            )
        );
        imageryWorldBox.expandByPoint(
            imageryTilingScheme.projection.projectPoint(
                imageryGeoBox.northEast,
                new THREE.Vector3()
            )
        );

        const textureSize = new THREE.Vector2().subVectors(
            imageryWorldBox.max,
            imageryWorldBox.min
        );
        const tileSize = new THREE.Vector2().subVectors(
            quantizedWorldBox.max,
            quantizedWorldBox.min
        );

        const scaleX = Math.abs(tileSize.x / textureSize.x);
        const scaleY = Math.abs(tileSize.y / textureSize.y);

        let offsetX;
        let offsetY;
        if (this.m_tilingSchemeTileGrid.isYAxisDown()) {
            offsetX = Math.abs(quantizedWorldBox.min.x - imageryWorldBox.min.x) / textureSize.x;
            if (invertV) {
                // Correct continuous mapping, verified numerically against
                // the projection's y-down world (y' = −mercator):
                //   webMercatorY w: 1 = tile NORTH, 0 = tile SOUTH;
                //   tUv = (m − decalSouth)/decalHeight
                //       = w·(tileHeight/decalHeight) + (tileSouth − decalSouth)/decalHeight
                // i.e. POSITIVE scale + SIGNED offset
                //   offsetY = (imgMax.y − quantMax.y) / texSize.y
                // (world y-down: quantMax.y is the tile's SOUTH edge,
                // imgMax.y the decal's SOUTH edge). The old Math.abs() form
                // coincided with this only for the tile holding the decal's
                // north edge — every tile further south lost the sign and
                // its decal slice landed mirrored at the wrong end.
                offsetY = (imageryWorldBox.max.y - quantizedWorldBox.max.y) / textureSize.y;
            } else {
                offsetY = Math.abs(quantizedWorldBox.max.y - imageryWorldBox.max.y) / textureSize.y;
            }
        } else {
            offsetX = (quantizedWorldBox.min.x - imageryWorldBox.min.x) / textureSize.x;
            offsetY = (quantizedWorldBox.min.y - imageryWorldBox.min.y) / textureSize.y;
        }

        const transform = new THREE.Vector4(scaleX, scaleY, offsetX, offsetY);

        if (Number.isFinite(transform.length())) {
            return transform;
        }
        return false;
    }

    dispose(): void {
        this.releaseHeightFade();
        if (this.m_mergedTexture) {
            this.m_mergedTexture.dispose();
            this.m_mergedTexture = null;
        }
    }
}

/**
 * Thin layer mesh: shared tile geometry + one dedicated material instance
 * (never shared between meshes). All per-mesh render data lives as PLAIN
 * PROPERTIES here — the shared material graphs read them at draw time via
 * onObjectUpdate, which is what lets every tile reuse ONE compiled pipeline.
 * Never owns its geometry (globally cached in TileGeometryBuilder).
 */
export class TerrainLayerMesh extends Mesh {
    public readonly isTerrainLayerMesh = true;
    // Draped-draw surface capture: this mesh provides ground surfaces.
    public readonly captureSurfaceType = SurfaceType.Terrain;
    public readonly layerKey: string;
    public readonly layerKind: DEMLayerKind;

    /** Live write-guard counters; reachable from the package's public export. */
    public static get writeStats(): TerrainLayerWriteStats {
        return terrainLayerWriteStats;
    }

    // --- Draw-time properties read by the shared material graphs ---
    public heightMapTexture: THREE.Texture | null = null;
    public modifierTexture: THREE.Texture | null = null;
    public layerTexture: THREE.Texture | null = null;
    public uvTransform: Vector4 = new Vector4(1, 1, 0, 0);
    public opacity: number = 1;
    public hasImagery: number = 0;
    public fallbackColor: THREE.Color = new THREE.Color(0.5, 0.5, 0.5);
    public packCol0: Vector4 = new Vector4();
    public patchPos0: Vector4 = new Vector4();
    public patchPos1: Vector4 = new Vector4();
    public patchPos2: Vector4 = new Vector4();
    public patchPos3: Vector4 = new Vector4();
    public demUnpack: Vector4 = new Vector4();
    public heightMapPos: Vector4 = new Vector4(1, 0, 0, 0);
    public texSize: Vector2 = new Vector2(1, 1);
    public skirtHeight: number = 0;
    /** Data-driven skirt extension (tile elevation span) — see _skirtExtra */
    public skirtExtra: number = 0;
    public projectionFactor: number = 0;
    public modifierUVBounds: Vector4 = new Vector4();
    public modifierOp: number = 0;
    public hasModifier: number = 0;
    public displacement: Vector3 = new Vector3();

    // --- Outgoing state for the imagery crossfade (base layer only) ---
    public layerTexturePrev: THREE.Texture | null = null;
    public uvTransformPrev: Vector4 = new Vector4(1, 1, 0, 0);
    public hasImageryPrev: number = 0;
    public imageryFade: number = 1;

    // --- Outgoing state for the DEM height crossfade (written by the state) ---
    public heightMapTexturePrev: THREE.Texture | null = null;
    public heightMapPosPrev: Vector4 = new Vector4(1, 0, 0, 0);
    public texSizePrev: Vector2 = new Vector2(1, 1);
    public demUnpackPrev: Vector4 = new Vector4();
    public heightFade: number = 1;
    public hasHeightPrev: number = 0;

    private readonly m_tileState: TerrainTileState;
    private m_imageryFadeStart: number = 0;
    private m_imageryFadeDuration: number = 0;
    private m_imageryFadeActive: boolean = false;
    private m_layerSourceKey?: TileKey;
    private m_layerSourceKeyPrev?: TileKey;

    // --- Inputs of the last completed writeTo(), for the dirty guard ---
    private m_writtenRevision: number = Number.NaN;
    private m_writtenProjectionFactor: number = Number.NaN;
    private m_writtenCenterX: number = Number.NaN;
    private m_writtenCenterY: number = Number.NaN;
    private m_writtenCenterZ: number = Number.NaN;

    constructor(
        geometry: THREE.BufferGeometry,
        material: THREE.Material,
        tileState: TerrainTileState,
        layerKey: string,
        layerKind: DEMLayerKind
    ) {
        super(geometry, material);

        this.m_tileState = tileState;
        this.layerKey = layerKey;
        this.layerKind = layerKind;
        this.userData.tileKey = tileState.tileKey;

        if (layerKind === "base") {
            this.receiveShadow = true;
        } else {
            this.castShadow = false;
            this.receiveShadow = false;
            this.raycast = () => {};
        }

        this.frustumCulled = false;

        this.onBeforeRender = () => {
            if (this.isUniformWriteRequired(tileState)) {
                tileState.updateFrame();
                tileState.writeTo(this);
                ++terrainLayerWriteStats.performed;
            } else {
                ++terrainLayerWriteStats.skipped;
            }
            const imageryFading = this.updateImageryFade(performance.now());
            // Keep the render loop alive while any crossfade is running —
            // rendering is on-demand, so without this the fade would freeze
            // as soon as the camera stops.
            if (imageryFading || tileState.isHeightFading) {
                const mapView = tileState.currentTile?.mapView;
                if (mapView && !mapView.updatePending) {
                    mapView.update();
                }
            }
        };

        // Pre-compute the draw-time state BEFORE the first render. The
        // renderer positions tile objects as `tile.center + displacement`
        // during scene assembly — BEFORE onBeforeRender fires — so a mesh
        // created with the default (0,0,0) displacement rendered its FIRST
        // frame at the wrong position (one-frame flash on every newly
        // created tile while the camera moves; the pre-refactor pipeline
        // computed displacement at creation and never had this).
        tileState.updateFrame();
        tileState.writeTo(this);
    }

    /** Called by TerrainTileState.writeTo() once its copy is complete. */
    public recordWrite(
        revision: number,
        projectionFactor: number,
        tileCenter: Vector3 | undefined
    ): void {
        this.m_writtenRevision = revision;
        this.m_writtenProjectionFactor = projectionFactor;
        const center = tileCenter ?? ORIGIN;
        this.m_writtenCenterX = center.x;
        this.m_writtenCenterY = center.y;
        this.m_writtenCenterZ = center.z;
    }

    /**
     * Called by the cascaded shadow-map cache to decide whether this mesh's
     * onBeforeRender hook would write new uniform values this frame.
     * True only when at least one input of the recompute + copy changed. All
     * comparisons are exact (no thresholds); no recordWrite, no allocation.
     * Camera position / view matrices never enter the copied values —
     * TileObjectsRenderer applies the RTE anchor to object.position outside
     * this path — so no per-pass keying is needed; every input is read fresh
     * here, before this pass's write.
     */
    public isUniformWriteRequired(state: TerrainTileState = this.m_tileState): boolean {
        if (state.isHeightFading) return true;
        if (state.isModifierStateDirty) return true;
        if (this.m_writtenRevision !== state.writeRevision) return true;
        if (this.m_writtenProjectionFactor !== state.projectionFactor) return true;
        const center = state.currentTile?.center ?? ORIGIN;
        return (
            this.m_writtenCenterX !== center.x ||
            this.m_writtenCenterY !== center.y ||
            this.m_writtenCenterZ !== center.z
        );
    }

    /**
     * Swap albedo imagery in place (plain property write, zero rebuilds).
     *
     * @param sourceKey - Tile key the image came from. When it changes to a
     *   finer level the old texture is crossfaded out; a downgrade to an
     *   ancestor swaps instantly.
     * @param fadeDuration - Crossfade duration in ms (`0` = instant). Only
     *   upgrades fade; the first texture on a fresh mesh must pass `0` so a
     *   tile that replaces its parent does not flash from the fallback gray.
     */
    setImagery(
        tex: THREE.Texture | null,
        uvTransform?: THREE.Vector4,
        sourceKey?: TileKey,
        fadeDuration: number = 0
    ) {
        const changed = tex !== this.layerTexture;
        if (changed) {
            const isUpgrade =
                !this.m_layerSourceKey ||
                !sourceKey ||
                sourceKey.level >= this.m_layerSourceKey.level;
            const canFade = tex !== null && fadeDuration > 0 && isUpgrade;
            if (canFade) {
                // Drop any in-flight fade (and its pin) before becoming the
                // new outgoing state.
                this.releaseImageryFade();
                this.layerTexturePrev = this.layerTexture;
                this.uvTransformPrev.copy(this.uvTransform);
                this.hasImageryPrev = this.hasImagery;
                this.imageryFade = 0;
                this.m_imageryFadeStart = performance.now();
                this.m_imageryFadeDuration = fadeDuration;
                this.m_imageryFadeActive = true;
                if (this.m_layerSourceKey && this.m_layerSourceKey !== sourceKey) {
                    this.m_layerSourceKeyPrev = this.m_layerSourceKey;
                    this.m_tileState.pinFadeResource(this.m_layerSourceKey);
                } else {
                    this.m_layerSourceKeyPrev = undefined;
                }
            } else {
                this.releaseImageryFade();
            }
        }

        this.layerTexture = tex;
        this.hasImagery = tex ? 1 : 0;
        if (uvTransform) {
            this.uvTransform.copy(uvTransform);
        }
        if (sourceKey) {
            this.m_layerSourceKey = sourceKey;
        }
        // Legacy per-material rebind hook. The shared-graph base material
        // picks the texture up per draw via its OBJECT-type node update
        // (reading this.layerTexture), so this branch is inert for it; it
        // remains for materials that still carry a per-material texture node.
        const mat = this.material as any;
        if (mat.imageryTexNode && mat.imageryTexNode.value !== (tex ?? emptyOpaqueTex)) {
            mat.imageryTexNode.value = tex ?? emptyOpaqueTex;
        }
    }

    /** Advance the imagery crossfade; returns whether it is still running. */
    private updateImageryFade(now: number): boolean {
        if (!this.m_imageryFadeActive) return false;
        const t =
            this.m_imageryFadeDuration > 0
                ? Math.min(1, (now - this.m_imageryFadeStart) / this.m_imageryFadeDuration)
                : 1;
        this.imageryFade = t * t * (3 - 2 * t);
        if (t >= 1) {
            this.releaseImageryFade();
            return false;
        }
        return true;
    }

    private releaseImageryFade(): void {
        this.m_imageryFadeActive = false;
        this.imageryFade = 1;
        this.layerTexturePrev = null;
        this.hasImageryPrev = 0;
        if (this.m_layerSourceKeyPrev) {
            this.m_tileState.unpinFadeResource(this.m_layerSourceKeyPrev);
            this.m_layerSourceKeyPrev = undefined;
        }
    }

    /** Swap decal texture / params in place. */
    setLayerTexture(tex: THREE.Texture) {
        this.layerTexture = tex;
        this.hasImagery = 1;
        const mat = this.material as any;
        if (mat.decalTexNode && mat.decalTexNode.value !== tex) {
            mat.decalTexNode.value = tex;
        }
    }

    setLayerOpacity(value: number) {
        this.opacity = value;
    }

    setLayerUvTransform(transform: THREE.Vector4) {
        this.uvTransform.copy(transform);
    }

    dispose(): void {
        this.releaseImageryFade();
        (this.material as THREE.Material).dispose();
    }

    clone(recursive?: boolean): this {
        return this;
    }
}
