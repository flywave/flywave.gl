// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */
// (TSL node types are intentionally loose — same convention as tsr.ts.)

/**
 * FSR3-shaped temporal upscale node wrapping the vendored pmndrs/upscaler
 * core (`./three/Upscaler` over `./core/UpscalerCore`, hand-written WGSL
 * compute passes, MIT — see ./README.md).
 *
 * Division of labour with `ViewRenderManager` (mirrors the TSR node's
 * contract):
 *  - VRM renders the scene pass at `1 / ratio` scale
 * (`PassNode.setResolutionScale`) with the camera-velocity MRT enabled, and
 * drives `beginFrame(renderer)` / `endFrame()` right around
 * `RenderPipeline.render()`. The velocity uniforms are refreshed BEFORE the
 * jitter is applied (same invariant as the TAA velocity), so the motion MRT
 * stays jitter-free.
 *  - `beginFrame` applies the core's Halton sub-pixel jitter as a camera view
 * offset (the same mechanism the vendored node's pipeline hooks use) and
 * syncs the configured resolution.
 *  - `updateBefore` (once per frame, guarded by the frame identity exactly
 * like the TSR node — downstream RTT re-renders must not re-dispatch)
 * resolves the scene pass textures and hands them to the core's `dispatch`,
 * which encodes its WGSL compute passes on its own command encoder and
 * submits it on the shared queue — the same way three submits its own
 * render passes and compute groups (one command buffer each, ordered by
 * graph evaluation). Running between the scene pass's submit and the submit
 * of whatever samples this node, it lands in the same frame.
 *
 * The output is `mix(sceneColor, fsrOutput, ready)`: while the WGSL pipelines
 * are still compiling (async) the raw scene color passes through, exactly
 * like the vendored UpscalePass's readyUniform pattern.
 *
 * DYNAMIC RESOLUTION. The scene pass moves between frames (the UE heuristic
 * in `DynamicResolution.ts` drives it). A display-size change reconfigures
 * the core; a render-only change does not — `syncResolution` calls
 * `Upscaler.setRenderSize`, which keeps every texture and the temporal state
 * (history, locks, guide buffers) and only moves the render size the shaders
 * dispatch with. The frames right after a step reproject across guides written
 * at the old size; the depth clip reads that as disocclusion and the history
 * re-converges. That transient is the intended cost of a step — a full
 * reconfigure (`configure()`) would also reallocate, reset the history, rebuild
 * the jitter sequence and change its phase count, which showed up as the
 * "breathing" pulse on thin geometry every time the heuristic moved a step.
 *
 * The depth input must be a `depth32float` texture — the core reads depth
 * with `textureLoad`. That is already the scene pass's format here: the
 * engine renders with a reversed depth buffer, under which three's
 * `PassNode.setup` forces `FloatType` on the pass depth. The fsr mode
 * therefore builds its scene pass exactly like every other mode's.
 */

import { TempNode } from "@flywave/flywave-atmosphere";
import { mix, passTexture, uniform } from "three/tsl";
import * as THREE from "three/webgpu";

import { NodeUpdateType } from "three/webgpu";

import { Upscaler } from "./three/Upscaler";
import { getGPUTexture } from "./three/internal/threeWebGPU";
import { getPassRenderResolution } from "./core/math/resolution";

const sizeScratch = new THREE.Vector2();

export interface IFsrNodeConfig {
    /** Per-axis upscale ratio (display / render). 1 = native AA mode. */
    ratio: number;
    /** RCAS sharpness (0..1, FSR default 0.8). */
    sharpness: number;
    /**
     * Ratio whose jitter phase count the sequence uses. Defaults to
     * {@link ratio}. Dynamic resolution passes the worst case
     * (`1 / minResolutionFraction`) here, so the phase count is fixed for the
     * session and a scale step does not change the jitter pattern.
     */
    jitterPhaseRatio?: number;
    /**
     * True when the scene pass size can move between frames (dynamic
     * resolution). The core then allocates its render-sized textures for the
     * display size up front, so every step is a pure render-size move
     * (`Upscaler.setRenderSize`) — no reallocation, no history reset.
     * Defaults to false: a fixed render size keeps the exact-size allocation.
     */
    dynamicResolution?: boolean;
}

/** A scene-pass / display size pair, in pixels. */
export interface IFsrResolutionSize {
    displayWidth: number;
    displayHeight: number;
    renderWidth: number;
    renderHeight: number;
}

/**
 * What a change of sizes needs from the core's lifecycle:
 *
 *  - `display`: the output size changed (window resize, graph rebuild at a
 *    new size). Every internal texture is reallocated and the history is
 *    discarded — nothing transforms across an output resize.
 *  - `render`: only the scene-pass size changed. This is what dynamic
 *    resolution does every few frames; the core keeps every texture and its
 *    temporal state (`UpscalerCore.setRenderSize`) — the first frames after
 *    the step reproject across data written at the old size, the depth clip
 *    reads that as disocclusion, and the history re-converges.
 *  - `none`: nothing to do.
 *
 * Exported for the unit tests: this decision is the whole dynamic-resolution
 * contract of the node (a render-only change must never reconfigure).
 */
export type FsrResolutionChange = "none" | "render" | "display";

/** Classifies a size change; `previous === null` means nothing configured yet. */
export function classifyFsrResolutionChange(
    previous: IFsrResolutionSize | null,
    next: IFsrResolutionSize
): FsrResolutionChange {
    if (previous == null) return "display";
    if (
        previous.displayWidth !== next.displayWidth ||
        previous.displayHeight !== next.displayHeight
    ) {
        return "display";
    }
    if (previous.renderWidth !== next.renderWidth || previous.renderHeight !== next.renderHeight) {
        return "render";
    }
    return "none";
}

export class FsrTemporalUpscaleNode extends TempNode {
    /** Ratio-driven settings, applied to the core per configure. */
    public config: IFsrNodeConfig = { ratio: 1.5, sharpness: 0.8 };

    // ---- inputs ------------------------------------------------------------
    private colorNode: any;
    private depthNode: any;
    /** Optional CustomDepth / translucent depth + own-material colour (render resolution). */
    public seeThroughDepthNode: any = null;
    public ghostColorNode: any = null;
    /** Live translucent-layer parameters, pushed per frame by ViewRenderManager. */
    public ghostMix = 0;
    public ghostFadeDistance = 5;
    private velocityNode: any;
    private camera: any;

    // ---- core state --------------------------------------------------------
    private upscaler: Upscaler | null = null;
    private textureNode: any = null;
    private readyUniform: any;
    /** The renderer, captured at setup/beginFrame for the size sync. */
    private rendererRef: any = null;
    private configured = false;
    /** Sizes the core is currently configured for (see the classifier). */
    private configuredSize: IFsrResolutionSize | null = null;
    private frameOpen = false;
    /** Frame identity advanced by endFrame; dedups multi-run updateBefore. */
    private frameIndex = 0;
    private lastDispatchedFrame = -1;
    private lastTime = 0;
    private warnedMissingInputs = false;
    /**
     * Called right after a frame's dispatch lands. ViewRenderManager uses it
     * to refresh the one-per-frame output RTT it hands to consumers that need
     * a TextureNode (SSR samples the frame with arbitrary UVs via `.sample`).
     */
    public onDispatched?: () => void;
    /**
     * A node that must render after the scene pass but BEFORE the dispatch
     * reads the color input — the scene-pass-resolution aerial-perspective
     * RTT (UE applies aerial perspective on opaque in the base pass, i.e.
     * ahead of the temporal upscaler). The graph may evaluate this node after
     * the FSR node, so the node renders it explicitly at dispatch time. Null
     * when the color input is the scene pass itself.
     */
    public preColorNode: { updateBefore(frame?: unknown): void } | null = null;

    /**
     * Optional reactive mask, forwarded verbatim to the core's dispatch (see
     * `core/types.ts`: render resolution, r channel 0..1, white = favour the
     * current frame). When null the core binds its inert 1×1 zero dummy —
     * the pre-existing behaviour. Caller-authored CPU textures are uploaded
     * with `renderer.initTexture` on first use, so they need not have been
     * rendered into the scene first.
     */
    public reactiveTexture: THREE.Texture | null = null;

    /**
     * Optional opaque-only color for the core's auto-generated reactive mask
     * (the `generateReactive` pass diffs it against the final color). Same
     * upload handling as {@link reactiveTexture}.
     */
    public reactiveOpaqueColorTexture: THREE.Texture | null = null;

    /** Textures already handed to `renderer.initTexture` (idempotence guard). */
    private readonly uploadedTextures = new WeakSet<THREE.Texture>();

    constructor(colorNode: any, depthNode: any, velocityNode: any, camera: any) {
        super("vec4");
        this.colorNode = colorNode;
        this.depthNode = depthNode;
        this.velocityNode = velocityNode;
        this.camera = camera;
        this.readyUniform = uniform(0);
        // FRAME: the dispatch must run once per rendered frame after the scene
        // pass, regardless of how many graph renders sample this node.
        this.updateBeforeType = NodeUpdateType.FRAME;
    }

    /** Called by ViewRenderManager right before RenderPipeline.render(). */
    beginFrame(renderer: any): void {
        this.rendererRef = renderer;
        if (this.upscaler == null) return;
        if (this.upscaler.isReady) {
            this.frameOpen = true;
            this.upscaler.beginFrame(this.camera);
        }
    }

    /**
     * Called by ViewRenderManager right after RenderPipeline.render(): only
     * restores the camera's view offset and advances the frame identity.
     *
     * The dispatch deliberately does NOT live here. three submits every
     * render pass and every compute group as its own command buffer, in the
     * order the node graph is evaluated — so `updateBefore` (between the
     * scene pass's submit and the submit of whatever samples this node) is
     * the correct, same-frame slot: exactly the contract the TSR node uses.
     * Dispatching here instead would land AFTER the whole frame, and the
     * screen would show the previous frame's upscale (verified wrong on
     * device, 2026-12-12).
     */
    endFrame(): void {
        if (this.frameOpen) {
            this.frameOpen = false;
            this.upscaler?.endFrame(this.camera);
        }
        this.frameIndex++;
    }

    /** Encodes the FSR passes once per VRM frame (RTT re-renders deduped). */
    private dispatchOnce(): boolean {
        if (this.upscaler == null || !this.upscaler.isReady) return false;
        if (this.lastDispatchedFrame === this.frameIndex) return false;

        // The color input may be a pass-resolution RTT (aerial perspective)
        // that has not been evaluated yet: render it now — the scene pass has
        // run, and the dispatch is about to read its texture. It renders at
        // most once per frame (the caller re-arms its dirty flag per frame).
        if (this.preColorNode) {
            try {
                this.preColorNode.updateBefore({ renderer: this.rendererRef });
            } catch {
                // A skipped pre-pass frame is handled below (inputs missing).
            }
        }
        const color = this.textureOf(this.colorNode);
        const depth = this.textureOf(this.depthNode);
        const velocity = this.textureOf(this.velocityNode);
        if (!color || !depth || !velocity) {
            if (!this.warnedMissingInputs) {
                this.warnedMissingInputs = true;
                console.warn(
                    "[FSR] temporal upscale needs scene color + depth + velocity textures; none resolved."
                );
            }
            return false;
        }
        if (!this.syncResolution()) return false;

        const now = typeof performance !== "undefined" ? performance.now() : 0;
        const dt = this.lastTime > 0 ? Math.min((now - this.lastTime) / 1000, 0.1) : 1 / 60;
        this.lastTime = now;

        // Caller-authored masks are plain CPU textures: they must exist on the
        // GPU before the core resolves them (`getGPUTexture` throws otherwise).
        for (const mask of [this.reactiveTexture, this.reactiveOpaqueColorTexture]) {
            if (mask != null && this.rendererRef != null && !this.uploadedTextures.has(mask)) {
                this.rendererRef.initTexture(mask);
                this.uploadedTextures.add(mask);
            }
        }
        try {
            this.upscaler.dispatch(
                {
                    color,
                    depth,
                    seeThroughDepth: this.textureOf(this.seeThroughDepthNode) ?? undefined,
                    ghostColor: this.textureOf(this.ghostColorNode) ?? undefined,
                    ghostMix: this.ghostMix,
                    ghostFadeDistance: this.ghostFadeDistance,
                    velocity,
                    deltaTime: dt,
                    ...(this.reactiveTexture != null ? { reactive: this.reactiveTexture } : {}),
                    ...(this.reactiveOpaqueColorTexture != null
                        ? { reactiveOpaqueColor: this.reactiveOpaqueColorTexture }
                        : {})
                },
                this.camera
            );
        } catch (e) {
            console.error("[FSR] dispatch failed:", e);
            throw e;
        }
        this.lastDispatchedFrame = this.frameIndex;
        return true;
    }

    /**
     * Reconciles the core's sizes with the current pass/display sizes.
     *
     * A display-size change reconfigures (which reallocates and resets the
     * history). A render-only change — what dynamic resolution does — only
     * moves the core's render size, keeping every texture and the temporal
     * state: the history survives the step and re-converges over the frames
     * after it (see `classifyFsrResolutionChange`). Returns false when the
     * scene pass is not on the GPU yet (the frame is skipped, not guessed at).
     *
     * Both halves matter. The input size is read from the scene color's
     * GPUTexture — the authoritative size, through the same three-internals
     * bridge the core uses (`getGPUTexture`). And a display-size configure
     * reallocates EVERY core texture, destroying the previous output: the
     * `passTexture` sampling it must be re-pointed afterwards (the vendored
     * UpscalerNode's `textureNode.value = outputTexture`). Sampling a
     * destroyed texture shows stale video memory — which is exactly what a
     * second, displaced earth behind a straight seam in the orbit view turned
     * out to be.
     */
    private syncResolution(): boolean {
        const renderer = this.rendererRef;
        if (this.upscaler == null) return false;
        let gpuColor: GPUTexture;
        try {
            gpuColor = getGPUTexture(renderer, this.textureOf(this.colorNode) as THREE.Texture);
        } catch {
            return false; // pass textures not GPU-backed yet (async compile)
        }
        renderer.getDrawingBufferSize(sizeScratch);
        const next: IFsrResolutionSize = {
            displayWidth: Math.max(1, Math.round(sizeScratch.x)),
            displayHeight: Math.max(1, Math.round(sizeScratch.y)),
            renderWidth: gpuColor.width,
            renderHeight: gpuColor.height
        };
        switch (classifyFsrResolutionChange(this.configuredSize, next)) {
            case "display":
                this.configureCore(
                    next.displayWidth,
                    next.displayHeight,
                    next.renderWidth,
                    next.renderHeight
                );
                break;
            case "render":
                if (!this.upscaler.setRenderSize(next.renderWidth, next.renderHeight)) {
                    // Outgrew the allocated capacity (only reachable if the
                    // output shrank without the node seeing a rebuild): fall
                    // back to the full reconfigure, which does reset.
                    this.configureCore(
                        next.displayWidth,
                        next.displayHeight,
                        next.renderWidth,
                        next.renderHeight
                    );
                }
                this.configuredSize = next;
                break;
            default:
                break;
        }
        return true;
    }

    /** One place that configures the core and re-points the sampled output. */
    private configureCore(
        displayWidth: number,
        displayHeight: number,
        renderWidth: number,
        renderHeight: number
    ): void {
        const dynamic = this.config.dynamicResolution === true;
        this.upscaler!.configure({
            displayWidth,
            displayHeight,
            renderWidth,
            renderHeight,
            path: "temporal",
            jitter: true,
            jitterPhaseRatio: this.config.jitterPhaseRatio ?? this.config.ratio,
            // Dynamic resolution moves the render size; allocate the working
            // set for the largest size it can reach (the display size — the
            // fraction never exceeds 1) so a step never reallocates.
            ...(dynamic
                ? { capacityRenderWidth: displayWidth, capacityRenderHeight: displayHeight }
                : {})
        });
        this.configured = true;
        this.configuredSize = { displayWidth, displayHeight, renderWidth, renderHeight };
        // The accumulator must cover at least one full jitter cycle. The
        // session's phase count is fixed at the worst-case ratio (dynamic
        // resolution), so at lower ratios it can exceed the 24-frame default —
        // a 32-phase sequence averaged over 24 frames never completes a cycle
        // and the reconstruction keeps sliding through the phases (measured on
        // the rail page: 32 phases/24 frames left ~40% more >8-level flicker
        // than the same ratio with 18 phases and a full cycle).
        this.upscaler!.settings.maxAccumulation = Math.max(24, this.upscaler!.jitterPhaseCount);
        // configure() destroyed the texture the graph samples — hand it the new one.
        if (this.textureNode) this.textureNode.value = this.upscaler!.outputTexture;
    }

    /** Live config updates; a ratio change reconfigures (render size). */
    setConfig(config: Partial<IFsrNodeConfig>): void {
        const ratioChanged = config.ratio !== undefined && config.ratio !== this.config.ratio;
        if (config.ratio !== undefined) this.config.ratio = config.ratio;
        if (config.sharpness !== undefined) this.config.sharpness = config.sharpness;
        if (config.jitterPhaseRatio !== undefined)
            this.config.jitterPhaseRatio = config.jitterPhaseRatio;
        if (config.dynamicResolution !== undefined)
            this.config.dynamicResolution = config.dynamicResolution;
        if (this.upscaler != null) this.upscaler.settings.sharpness = this.config.sharpness;
        if (ratioChanged && this.upscaler != null) this.configured = false;
    }

    override setup(builder: any): any {
        const renderer = builder.renderer;
        if (this.upscaler == null) {
            this.upscaler = new Upscaler({ renderer });
            this.upscaler.settings.sharpness = this.config.sharpness;
            // The core's own GpuTimer is the only source that sees the FSR
            // compute passes: they are submitted on the core's device encoder,
            // outside three's backend, so `resolveTimestampsAsync("compute")`
            // never counts them. The engine's frame-cost probe adds this sum
            // (`gpuMs`) to the render passes it measures.
            this.upscaler.gpuTiming = true;
        }

        // Register the pass texture nodes as graph dependencies so three
        // renders the scene pass in-pipeline before this node's updateBefore
        // (the core's passes read them from outside the graph). Same pattern
        // as the vendored UpscalerNode and the zero-weight reference trick in
        // tsr.ts's setup().
        const props = builder.getNodeProperties(this);
        props.colorNode = this.colorNode;
        props.depthNode = this.depthNode;
        props.seeThroughDepthNode = this.seeThroughDepthNode;
        props.ghostColorNode = this.ghostColorNode;
        props.velocityNode = this.velocityNode;

        // Seed a configuration so outputTexture exists for passTexture; the
        // real input size is corrected in updateBefore once the pass rendered
        // (predicted with three's floor rounding — issue #88 upstream).
        if (!this.configured) {
            renderer.getDrawingBufferSize(sizeScratch);
            const render = getPassRenderResolution(
                sizeScratch.x,
                sizeScratch.y,
                Math.max(1, this.config.ratio)
            );
            this.configureCore(
                Math.max(1, Math.round(sizeScratch.x)),
                Math.max(1, Math.round(sizeScratch.y)),
                render.width,
                render.height
            );
        }
        if (this.textureNode == null) {
            this.textureNode = passTexture(this as never, this.upscaler.outputTexture);
        }
        return mix(this.colorNode as never, this.textureNode as never, this.readyUniform);
    }

    /** Resolves the three texture behind a pass texture node. */
    private textureOf(node: any): THREE.Texture | null {
        return (
            node?.value ??
            node?.renderTarget?.texture ??
            node?.passNode?.renderTarget?.texture ??
            null
        );
    }

    /**
     * Graph-side update: keeps the ready mix fresh and dispatches the FSR
     * passes once per VRM frame (see endFrame for why this is the right
     * slot). Guarded by the frame identity exactly like the TSR node —
     * downstream RTT re-renders re-run updateBefore and must not re-dispatch.
     */
    override updateBefore(frame: any): void {
        const renderer = frame.renderer;
        if (renderer == null || this.upscaler == null) return;
        this.rendererRef = renderer;
        this.readyUniform.value = this.upscaler.isReady ? 1 : 0;
        if (this.dispatchOnce()) this.onDispatched?.();
    }

    /** Latest per-frame FSR compute cost in ms (0 until the timer has a sample). */
    get gpuMs(): number {
        const timings = this.upscaler?.gpuTimings;
        if (timings == null || timings.size === 0) return 0;
        let sum = 0;
        timings.forEach(value => (sum += value));
        return sum;
    }

    override dispose(): void {
        this.upscaler?.dispose();
        this.upscaler = null;
        this.textureNode = null;
        super.dispose();
    }
}

/** Factory matching the TSR/TAA factory signature used by ViewRenderManager. */
export function fsrTemporalUpscale(
    colorNode: any,
    depthNode: any,
    velocityNode: any,
    camera: any,
    config: Partial<IFsrNodeConfig> = {},
    seeThroughDepthNode: any = null,
    ghostColorNode: any = null
): FsrTemporalUpscaleNode {
    const node = new FsrTemporalUpscaleNode(colorNode, depthNode, velocityNode, camera);
    node.seeThroughDepthNode = seeThroughDepthNode;
    node.ghostColorNode = ghostColorNode;
    node.setConfig(config);
    return node;
}
