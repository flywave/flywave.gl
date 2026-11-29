/* Copyright (C) 2025 flywave.gl contributors */

import { texture } from "three/tsl";
import { type TextureNode, HalfFloatType, LinearFilter, RenderTarget } from "three/webgpu";

import { DEFAULT_SHADOW_MAP_SIZE } from "./QualityPresets";

/** Atmosphere-context side of the ground cloud-shadow wiring. */
export interface CloudShadowSource {
    cloudShadowEnabled: boolean;
    /**
     * The ground-shadow atlas and the texture node the atmosphere light samples
     * it through. Filled by the first cloud node of the context; see
     * `acquireCloudShadowAtlas`.
     */
    cloudShadowAtlas?: RenderTarget | null;
    cloudShadowArrayNode: unknown;
    /** The cloud node whose frames fill the atlas. */
    cloudShadowOwner?: unknown;
}

export interface CloudShadowAtlas {
    atlas: RenderTarget;
    node: TextureNode;
}

/**
 * The atlas a cloud node copies its resolved shadow cascades into, `slices`
 * of `mapSize` stacked vertically, and the texture node the atmosphere light
 * samples it through.
 *
 * The pair is parked on `context`: every cloud node of that context — the ones
 * created later, when clouds are switched back on included — writes into the
 * same atlas. Lit materials bind the atlas when their program is built, so a
 * stable one means switching clouds off and on never leaves them reading a
 * disposed texture, nor needs them rebuilt. Without a context the atlas is the
 * caller's alone.
 */
export function acquireCloudShadowAtlas(
    context: CloudShadowSource | null,
    slices: number,
    mapSize = DEFAULT_SHADOW_MAP_SIZE
): CloudShadowAtlas {
    const parked = context?.cloudShadowAtlas;
    const parkedNode = context?.cloudShadowArrayNode;
    if (parked != null && parkedNode != null) {
        return { atlas: parked, node: parkedNode as TextureNode };
    }
    const atlas = new RenderTarget(mapSize, mapSize * slices, {
        depthBuffer: false,
        type: HalfFloatType
    });
    atlas.texture.minFilter = LinearFilter;
    atlas.texture.magFilter = LinearFilter;
    atlas.texture.name = "Clouds [Shadow Atlas]";
    const node = texture(atlas.texture);
    if (context != null) {
        context.cloudShadowAtlas = atlas;
        context.cloudShadowArrayNode = node;
    }
    return { atlas, node };
}

/** `owner` is the cloud node whose frames fill the atlas from now on. */
export function linkCloudShadow(context: CloudShadowSource, owner: unknown): void {
    context.cloudShadowOwner = owner;
    context.cloudShadowEnabled = true;
}

/**
 * `owner` stops filling the atlas: the ground is lit without cloud shadows.
 *
 * A newer cloud node may already have taken the slot — the render graph is
 * rebuilt while its predecessor is disposed — then nothing is touched. The
 * atlas itself stays; it is shared (see `acquireCloudShadowAtlas`).
 */
export function unlinkCloudShadow(context: CloudShadowSource, owner: unknown): boolean {
    if (context.cloudShadowOwner !== owner) return false;
    context.cloudShadowEnabled = false;
    context.cloudShadowOwner = null;
    return true;
}
