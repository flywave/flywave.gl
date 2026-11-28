/* Copyright (C) 2025 flywave.gl contributors */

/** Atmosphere-context side of the ground cloud-shadow wiring. */
export interface CloudShadowSource {
    cloudShadowEnabled: boolean;
    cloudShadowArrayNode: unknown;
}

/**
 * Unlink `atlasNode` from the atmosphere context while the context still points
 * at it.
 *
 * The atmosphere light samples the cloud shadow atlas through the context, so a
 * cloud node that goes away (clouds switched off, render graph rebuilt) must
 * drop the wiring — otherwise the ground keeps reading the atlas of the
 * disposed node. A newer cloud node may already own the slot; then the wiring
 * is theirs and nothing is touched.
 */
export function unlinkCloudShadow(context: CloudShadowSource, atlasNode: unknown): boolean {
    if (context.cloudShadowArrayNode !== atlasNode) return false;
    context.cloudShadowEnabled = false;
    context.cloudShadowArrayNode = null;
    return true;
}
