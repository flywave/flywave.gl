/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Pixel size of the Nanite view for one frame.
 *
 * UE derives the cluster LOD scale from the view's own pixel size
 * (`FPackedView::UpdateLODScales`, NaniteShared.cpp:195-202:
 * `ViewToPixels = 0.5f * ViewToClip.M[1][1] * ViewSizeAndInvSize.Y`), and the
 * view is a sub-rectangle of the raster context (`ViewRect` against
 * `RasterContextSize`). Here the view is the scene pass render target: the
 * cut, the software rasterizer and the resolve all address that pixel grid.
 *
 * When FSR renders the scene pass below display resolution the view has to
 * follow it. A display-sized view over-refines the cut for pixels that are
 * never rasterized, and the resolve — which addresses the visibility buffer
 * in render-target pixels — then reads only its top-left corner: the
 * software layer comes out magnified and displaced over the hardware one.
 */

export interface NaniteViewSize {
    width: number;
    height: number;
}

function wholeDimension(value: number): number {
    return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 1;
}

/**
 * Resolves the Nanite view size for a frame.
 *
 * `scenePassSize` is the scene pass render target as the host measured it
 * (floor(drawing buffer × resolution scale), the rounding of three's
 * `PassNode.setSize`). A host without a scaled scene pass omits it and the
 * drawing buffer is the view.
 *
 * The visibility buffer is allocated at the drawing buffer (UE's raster
 * context) with the view as its sub-rectangle, so a view can never exceed
 * the drawing buffer; a missing, non-finite or empty size falls back to the
 * drawing buffer.
 */
export function resolveNaniteViewSize(
    drawingBufferWidth: number,
    drawingBufferHeight: number,
    scenePassSize?: Readonly<NaniteViewSize> | null
): NaniteViewSize {
    const bufferWidth = wholeDimension(drawingBufferWidth);
    const bufferHeight = wholeDimension(drawingBufferHeight);
    if (
        scenePassSize === undefined ||
        scenePassSize === null ||
        !Number.isFinite(scenePassSize.width) ||
        !Number.isFinite(scenePassSize.height) ||
        scenePassSize.width <= 0 ||
        scenePassSize.height <= 0
    ) {
        return { width: bufferWidth, height: bufferHeight };
    }
    return {
        width: Math.min(bufferWidth, wholeDimension(scenePassSize.width)),
        height: Math.min(bufferHeight, wholeDimension(scenePassSize.height))
    };
}
