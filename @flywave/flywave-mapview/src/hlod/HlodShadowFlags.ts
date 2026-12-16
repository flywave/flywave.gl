/* Copyright (C) 2025 flywave.gl contributors */

import type { Object3D } from "three/webgpu";

/**
 * HLOD proxies have to cast/receive shadows if any of their source components
 * do. UE computes this on build/load in `ALODActor::DetermineShadowingFlags`
 * (`LODActor.cpp:917-936`): every flag is cleared, then OR-ed over all source
 * actors' `UStaticMeshComponent` flags and assigned to the single LOD
 * component. A proxy here is one three object tree, so the OR is over its
 * meshes and the result is applied to the whole tree.
 *
 * Flags are only ever enabled: a tree with no flagged mesh is left untouched,
 * since three's own defaults and engine setup decide those cases.
 */
export interface HlodShadowFlags {
    castShadow: boolean;
    receiveShadow: boolean;
}

/** OR of the shadow flags over an object tree (UE `DetermineShadowingFlags`). */
export function collectHlodShadowFlags(root: Object3D): HlodShadowFlags {
    let castShadow = false;
    let receiveShadow = false;
    root.traverse(child => {
        castShadow = castShadow || child.castShadow === true;
        receiveShadow = receiveShadow || child.receiveShadow === true;
    });
    return { castShadow, receiveShadow };
}

/**
 * Applies the OR result to every node of the proxy tree. Returns the result so
 * callers can expose it as diagnostics.
 */
export function applyHlodShadowFlags(root: Object3D): HlodShadowFlags {
    const flags = collectHlodShadowFlags(root);
    if (!flags.castShadow && !flags.receiveShadow) {
        return flags;
    }
    root.traverse(child => {
        if (flags.castShadow) {
            child.castShadow = true;
        }
        if (flags.receiveShadow) {
            child.receiveShadow = true;
        }
    });
    return flags;
}
