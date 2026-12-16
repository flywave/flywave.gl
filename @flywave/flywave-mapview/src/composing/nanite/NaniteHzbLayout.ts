/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Layout of one view's HZB (hierarchical Z-buffer) pyramid inside the shared
 * storage buffer.
 *
 * UE keeps this layout out of the shaders and in data: the HZB extent is a
 * per-frame shader parameter (`SHADER_PARAMETER( FVector2f, HZBSize )`,
 * NaniteCullRaster.cpp:534; `CullingParameters.HZBSize = PrevHZB ?
 * PrevHZB->Desc.Extent : FVector2f(0.0f)`, NaniteCullRaster.cpp:6788) and every
 * texel is addressed from it plus a mip level
 * (`// TexelSize = (1 / HZBSize) * exp2(MipLevel);`, NaniteHZBCull.ush:138-139),
 * with mip 0 hard-coded to half resolution
 * (`// First level of HZB is hard-coded to start at half resolution.` /
 * `Rect.HZBTexels = Rect.HZBTexels >> 1;` / `Rect.HZBLevel =
 * MipLevelForRect( Rect.HZBTexels, … );`, NaniteHZBCull.ush:97-101).
 *
 * This module is the same idea for a storage buffer: `hzbLevels` turns a pixel
 * size into the level chain (UE rounds mip 0 up to a power of two —
 * `HZBSize.X = Max( RoundUpToPowerOfTwo( ViewRect.Width() ) >> SizeShift, 1u )`,
 * SceneTextureReductions.cpp:132-139 — whereas this repo halves with a ceiling;
 * that pre-existing deviation is kept so occlusion results do not move), and
 * the first `3 * levels` floats of a pyramid are a `(w, h, base)` table the
 * kernels read by level index.
 *
 * The size that owns the storage is a *capacity* (UE `FPackedViewParams::
 * RasterContextSize`, NaniteShared.cpp:291-297 — a view is a rect inside a
 * fixed raster context); the size whose levels are in the table is the active
 * view extent. A pyramid therefore has one level chain for the capacity
 * (`hzbFloatCount`) and one for whatever view it currently holds
 * (`hzbActiveEnd`), and the active layout has to fit inside the capacity
 * (`hzbActiveFits`).
 *
 * Pure module: no three.js, no DOM — the pipeline builds storage from it and
 * the unit tests pin it against a closed form.
 */

/**
 * HZB mip 0 tile edge in full-resolution pixels = UE's "HZB mip 0 covers
 * (2x+0, 2y+0), (2x+1, 2y+0), (2x+0, 2y+1), (2x+1, 2y+1) in full resolution
 * target" (NaniteHZBCull.ush:97-101). Every further level doubles the tile.
 */
export const HZB_BASE_TILE = 2;

/** One level of a pyramid: tile edge, grid size and start offset (in floats) */
export interface HzbLevel {
    /** Cell edge in full-resolution pixels (`HZB_BASE_TILE << level`) */
    tile: number;
    /** Cells across */
    w: number;
    /** Cells down */
    h: number;
    /** Start index in floats, relative to the pyramid start (the table included) */
    base: number;
}

/**
 * A pixel size as a whole, positive number of pixels. Texture extents are
 * integers; a fractional or non-finite size (a stale or not-yet-sized render
 * target) degenerates to 1 instead of producing a non-terminating chain.
 */
function wholeSize(value: number): number {
    return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 1;
}

/**
 * The level chain of a pyramid for a pixel size: mip 0 = half resolution,
 * each further level halves with a ceiling, until the view is one cell. The
 * first `3 * levels` floats are the `(w, h, base)` table, each level's `base`
 * is relative to the pyramid start (so the table is `base[0] = 3 * levels`).
 *
 * `hzbLevels(1280, 720)` has 11 levels: 640×360, 320×180, …, 2×1, 1×1.
 */
export function hzbLevels(width: number, height: number): HzbLevel[] {
    const dims: Array<[number, number]> = [];
    let w = Math.max(1, Math.ceil(wholeSize(width) / HZB_BASE_TILE));
    let h = Math.max(1, Math.ceil(wholeSize(height) / HZB_BASE_TILE));
    for (;;) {
        dims.push([w, h]);
        if (w <= 1 && h <= 1) break;
        w = Math.max(1, Math.ceil(w / 2));
        h = Math.max(1, Math.ceil(h / 2));
    }
    const levels: HzbLevel[] = [];
    let tile = HZB_BASE_TILE;
    let base = dims.length * 3;
    for (const [lw, lh] of dims) {
        levels.push({ tile, w: lw, h: lh, base });
        base += lw * lh;
        tile *= 2;
    }
    return levels;
}

/** Number of levels of a pyramid for a pixel size (the table holds 3 floats per level) */
export function hzbLevelCount(width: number, height: number): number {
    return hzbLevels(width, height).length;
}

/** Floats a pyramid for a pixel size occupies: the `(w, h, base)` table plus every cell */
export function hzbFloatCount(width: number, height: number): number {
    const levels = hzbLevels(width, height);
    const top = levels[levels.length - 1];
    return top.base + top.w * top.h;
}

/**
 * One past the last float a computed layout uses: the table plus every cell of
 * every level. Equal to `hzbFloatCount` of the same size; taking an existing
 * chain keeps callers from re-deriving it from the size.
 */
export function hzbActiveEnd(levels: readonly HzbLevel[]): number {
    if (levels.length === 0) {
        return 0;
    }
    const top = levels[levels.length - 1];
    return top.base + top.w * top.h;
}

/**
 * Whether a view of `width × height` fits a pyramid allocated for
 * `capWidth × capHeight`: the view must lie inside the raster context (UE
 * clips the view rect to the raster context, NaniteShared.cpp:291-297) and its
 * level chain has to end inside the capacity's floats.
 *
 * The second condition is implied by the first — both grid sizes and the level
 * count are monotone in the view size, so every level of the smaller view is
 * no larger than the same level of the capacity and the chain is no longer —
 * but it is asserted here so a future change to the layout cannot silently
 * overrun the buffer.
 */
export function hzbActiveFits(
    capWidth: number,
    capHeight: number,
    width: number,
    height: number
): boolean {
    if (!(width > 0) || !(height > 0) || !(capWidth > 0) || !(capHeight > 0)) {
        return false;
    }
    if (wholeSize(width) > wholeSize(capWidth) || wholeSize(height) > wholeSize(capHeight)) {
        return false;
    }
    return hzbActiveEnd(hzbLevels(width, height)) <= hzbFloatCount(capWidth, capHeight);
}
