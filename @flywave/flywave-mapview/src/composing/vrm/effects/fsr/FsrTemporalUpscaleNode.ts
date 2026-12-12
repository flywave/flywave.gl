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
}

export class FsrTemporalUpscaleNode extends TempNode {
    /** Ratio-driven settings, applied to the core per configure. */
    public config: IFsrNodeConfig = { ratio: 1.5, sharpness: 0.8 };

    // ---- inputs ------------------------------------------------------------
    private colorNode: any;
    private depthNode: any;
    private velocityNode: any;
    private camera: any;

    // ---- core state --------------------------------------------------------
    private upscaler: Upscaler | null = null;
    private textureNode: any = null;
    private readyUniform: any;
    /** The renderer, captured at setup/beginFrame for the size sync. */
    private rendererRef: any = null;
    private configured = false;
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

        try {
            this.upscaler.dispatch({ color, depth, velocity, deltaTime: dt }, this.camera);
        } catch (e) {
            console.error("[FSR] dispatch failed:", e);
            throw e;
        }
        this.lastDispatchedFrame = this.frameIndex;
        return true;
    }

    /**
     * Reconfigures when the display or the scene-pass texture size moved, and
     * keeps the sampled output handle in step. Returns false when the scene
     * pass is not on the GPU yet (the frame is skipped, not guessed at).
     *
     * Both halves matter. The input size is read from the scene color's
     * GPUTexture — the authoritative size, through the same three-internals
     * bridge the core uses (`getGPUTexture`). And `configure()` reallocates
     * EVERY core texture, destroying the previous output: the `passTexture`
     * sampling it must be re-pointed afterwards (the vendored UpscalerNode's
     * `textureNode.value = outputTexture`). Sampling a destroyed texture shows
     * stale video memory — which is exactly what a second, displaced earth
     * behind a straight seam in the orbit view turned out to be.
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
        const outputChanged =
            Math.round(sizeScratch.x) !== this.upscaler.displayWidth ||
            Math.round(sizeScratch.y) !== this.upscaler.displayHeight;
        const inputChanged =
            gpuColor.width !== this.upscaler.renderWidth ||
            gpuColor.height !== this.upscaler.renderHeight;
        if (outputChanged || inputChanged) {
            this.configureCore(
                Math.max(1, Math.round(sizeScratch.x)),
                Math.max(1, Math.round(sizeScratch.y)),
                gpuColor.width,
                gpuColor.height
            );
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
        this.upscaler!.configure({
            displayWidth,
            displayHeight,
            renderWidth,
            renderHeight,
            path: "temporal",
            jitter: true,
        });
        this.configured = true;
        // configure() destroyed the texture the graph samples — hand it the new one.
        if (this.textureNode) this.textureNode.value = this.upscaler!.outputTexture;
    }

    /** Live config updates; a ratio change reconfigures (render size). */
    setConfig(config: Partial<IFsrNodeConfig>): void {
        const ratioChanged = config.ratio !== undefined && config.ratio !== this.config.ratio;
        if (config.ratio !== undefined) this.config.ratio = config.ratio;
        if (config.sharpness !== undefined) this.config.sharpness = config.sharpness;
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
        return node?.value ?? node?.renderTarget?.texture ?? node?.passNode?.renderTarget?.texture ?? null;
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
    config: Partial<IFsrNodeConfig> = {}
): FsrTemporalUpscaleNode {
    const node = new FsrTemporalUpscaleNode(colorNode, depthNode, velocityNode, camera);
    node.setConfig(config);
    return node;
}
