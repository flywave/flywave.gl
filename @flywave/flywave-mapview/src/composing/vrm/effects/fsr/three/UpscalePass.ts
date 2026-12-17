/* Copyright (C) 2025 flywave.gl contributors */
/* Based on @pmndrs/upscaler v0.6.0 (MIT, (c) Dennis Smolek / Poimandres), itself including AMD FidelityFX Super Resolution code (MIT, (c) Advanced Micro Devices). Vendored source: https://github.com/pmndrs/upscaler */
import * as THREE from "three/webgpu";
import { mix, mrt, output, texture, uniform } from "three/tsl";

import { Upscaler } from "./Upscaler";
import {
    resolveVelocitySource,
    type ResolvedVelocitySource,
    type VelocityNodeSource
} from "./velocitySource";
import { getQualityModeRatio } from "../core/math/resolution";
import { DebugView, QualityMode, type RuntimeSettings, type UpscalePath } from "./types";

/**
 * A GPU reset signal for {@link UpscalePass.setResetSignal}: the texture the
 * upscale reads and the callback that writes this frame's verdict into it.
 * They are set and cleared together, so a stale verdict can't outlive its
 * producer.
 */
export interface UpscalePassResetSignal {
    /**
     * Float texture whose red texel (0, 0) > 0.5 makes the frame a reset, e.g.
     * `@pmndrs/motion-vectors`' `MotionFromDepthPass.cutFlag`. It must have a
     * GPU allocation by the first {@link UpscalePass.draw} (render to it, or
     * `renderer.initTexture()`), as for every input.
     */
    texture: THREE.Texture;
    /**
     * Encodes this frame's verdict. Called by {@link UpscalePass.draw} on the
     * temporal path right after the scene renders into `target` and before the
     * upscale dispatches, while `camera` still holds its jittered projection.
     */
    update: (target: THREE.RenderTarget, camera: THREE.Camera) => void;
}

/** Options for {@link UpscalePass.configure}. */
export interface UpscalePassConfig {
    /** Output size in physical pixels. */
    displayWidth: number;
    displayHeight: number;
    /** Which FSR path to run. Defaults to `'temporal'`. */
    path?: UpscalePath;
    /** Quality preset (render-resolution ratio). Ignored if `ratio` is set. */
    quality?: QualityMode;
    /** Explicit upscale ratio (overrides `quality`). `1` = render at display res. */
    ratio?: number;
}

/** Options for the {@link UpscalePass} constructor. */
export interface UpscalePassOptions {
    /**
     * Set false when several passes share one renderer and only one should own
     * the velocity source's projection (default true).
     */
    shareVelocityMatrix?: boolean;
    /**
     * Collect per-pass GPU times into `upscaler.gpuTimings` — see
     * {@link Upscaler.gpuTiming} (default false).
     */
    gpuTiming?: boolean;
    /**
     * What the scene's MRT writes as motion (the output stays named
     * `velocity`). Default: three's `velocity`, which reports deformation —
     * `positionNode`, morph targets, `displacementMap` — wrongly. Pass
     * `MotionVectors.for(renderer)` from `@pmndrs/motion-vectors/three` for
     * exact motion on deformed meshes: the pass sets its `projectionMatrix` to
     * the upscaler's unjittered projection and calls its `beginFrame()` once per
     * {@link UpscalePass.draw}. See {@link VelocityNodeSource} and
     * docs/inputs-and-contracts.md → Motion vectors.
     */
    velocityNode?: VelocityNodeSource;
}

/**
 * High-level drop-in driver: turns "a scene + camera" into an upscaled texture,
 * wrapping every non-obvious integration detail {@link Upscaler} needs.
 *
 * - jitter-free velocity (`velocity.setProjectionMatrix(unjitteredProjectionMatrix)`,
 *   or the same for a caller-supplied `velocityNode`)
 * - MRT output count matched to the render-target attachment count (a `count: 2`
 *   target rendered without a velocity output yields black)
 * - render resolution taken from the upscaler, float depth + half-float color
 * - a full-screen present that uses the renderer's normal output transform,
 *   RGBA included (so a transparent canvas — three's default `alpha: true` —
 *   shows the page wherever the render left alpha below 1); a debug view skips
 *   the tone mapping so it shows raw values
 *
 * Use {@link renderScene} for the common single-view case, or {@link draw} +
 * {@link outputTexture} when you want to present the result yourself (split
 * views, custom composites, feeding another pass). For fine-grained control,
 * drive {@link Upscaler} directly instead.
 */
export class UpscalePass {
    readonly upscaler: Upscaler;

    private readonly _renderer: THREE.WebGPURenderer;
    private readonly _velocity: ResolvedVelocitySource;
    private readonly _mrtFull: ReturnType<typeof mrt>;
    private readonly _mrtColorOnly = mrt({ output });
    private readonly _quad: THREE.QuadMesh;
    private readonly _quadMaterial: THREE.NodeMaterial;

    private _rt: THREE.RenderTarget | null = null;
    private readonly _readyUniform = uniform(0);
    private _path: UpscalePath = "temporal";
    private _reactive: THREE.Texture | null = null;
    private _reactiveOpaque: THREE.Texture | null = null;
    private _resetSignal: UpscalePassResetSignal | null = null;

    /**
     * @param renderer - An initialized `WebGPURenderer`
     * @param options - Velocity source, projection sharing and GPU timing (see {@link UpscalePassOptions})
     * @throws {TypeError} When `options.velocityNode` is neither a node nor a producer
     */
    constructor(renderer: THREE.WebGPURenderer, options: UpscalePassOptions = {}) {
        this._renderer = renderer;
        this._velocity = resolveVelocitySource(options.velocityNode);
        // MRT routes by name: whatever the source, its output is `velocity`.
        this._mrtFull = mrt({ output, velocity: this._velocity.node });
        this.upscaler = new Upscaler({ renderer, gpuTiming: options.gpuTiming });

        // Motion vectors must be jitter-free — hand the velocity source the
        // upscaler's unjittered projection (a stable instance, refreshed each
        // frame). Only one pass should own this per renderer.
        if (options.shareVelocityMatrix !== false) {
            this._velocity.setProjection(this.upscaler.unjitteredProjectionMatrix);
        }

        this._quadMaterial = new THREE.NodeMaterial();
        this._quadMaterial.depthTest = false;
        this._quadMaterial.depthWrite = false;
        this._quadMaterial.fog = false;
        // A full-screen present is an overwrite, not a composite: `NoBlending`
        // copies the upscaled RGBA to the target verbatim. `transparent` is
        // what makes three keep the alpha channel at all (an opaque material
        // resolves to 1), which a transparent canvas over page content needs.
        // With an opaque render (alpha 1 everywhere) the result is unchanged.
        this._quadMaterial.transparent = true;
        this._quadMaterial.blending = THREE.NoBlending;
        this._quad = new THREE.QuadMesh(this._quadMaterial);
    }

    /** Prepare after configuring; await before drawing. */
    init(): Promise<void> {
        return this.upscaler.init();
    }

    /** The render target the scene is drawn into (color [+ velocity], depth). */
    get renderTarget(): THREE.RenderTarget | null {
        return this._rt;
    }

    /** The upscaled linear/HDR result — sample or post-process before presentation. */
    get outputTexture(): THREE.Texture {
        return this.upscaler.outputTexture;
    }

    /**
     * (Re)builds the pipeline + render target for a size/path/quality and
     * resets history. Call on resize and on quality or path changes.
     * @param config - Display size, path and quality/ratio
     */
    configure(config: UpscalePassConfig): void {
        if (config.path === "guides") {
            throw new Error(
                "@pmndrs/upscaler: UpscalePass presents an upscaled image — the 'guides' path " +
                    "produces none. Drive Upscaler directly (configure + dispatchGuides)."
            );
        }
        this._path = config.path ?? "temporal";
        const ratio = config.ratio ?? getQualityModeRatio(config.quality ?? QualityMode.Quality);

        this.upscaler.configure({
            displayWidth: config.displayWidth,
            displayHeight: config.displayHeight,
            customUpscaleRatio: ratio,
            path: this._path
        });

        const rw = this.upscaler.renderWidth;
        const rh = this.upscaler.renderHeight;
        const temporal = this._path === "temporal";

        this._rt?.dispose();
        const depthTexture = new THREE.DepthTexture(rw, rh);
        depthTexture.type = THREE.FloatType;
        this._rt = new THREE.RenderTarget(rw, rh, {
            // Attachment count MUST match the MRT output count used in draw().
            count: temporal ? 2 : 1,
            type: THREE.HalfFloatType,
            depthTexture
        });
        // MRT routes node outputs to attachments BY TEXTURE NAME.
        this._rt.textures[0].name = "output";
        if (temporal) this._rt.textures[1].name = "velocity";

        this._quadMaterial.colorNode = mix(
            texture(this._rt.textures[0]),
            texture(this.upscaler.outputTexture),
            this._readyUniform
        );
        this._quadMaterial.needsUpdate = true;
    }

    /**
     * Renders the scene into the low-res target and runs the FSR passes. The
     * upscaled result lands in {@link outputTexture}; call {@link present} (or
     * sample the texture yourself) to display it.
     * @param scene - Scene to render
     * @param camera - Scene camera
     * @param deltaTime - Seconds since the previous frame
     */
    draw(
        scene: THREE.Scene,
        camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
        deltaTime: number
    ): void {
        const rt = this._rt;
        if (!rt) return;
        const temporal = this._path === "temporal";

        this._readyUniform.value = this.upscaler.isReady ? 1 : 0;
        if (this.upscaler.isReady) this.upscaler.beginFrame(camera);
        // One producer frame per draw: its previous frame is this pass's.
        if (temporal) this._velocity.beginFrame();
        this._renderer.setMRT(temporal ? this._mrtFull : this._mrtColorOnly);
        this._renderer.setRenderTarget(rt);
        this._renderer.render(scene, camera);
        this._renderer.setRenderTarget(null);
        this._renderer.setMRT(null);
        if (this.upscaler.isReady && temporal) this._resetSignal?.update(rt, camera);
        if (this.upscaler.isReady) this.upscaler.endFrame(camera);
        if (!this.upscaler.isReady) return;

        this.upscaler.dispatch(
            {
                color: rt.textures[0],
                depth: rt.depthTexture ?? undefined,
                velocity: temporal ? rt.textures[1] : undefined,
                reactive: this._reactive ?? undefined,
                reactiveOpaqueColor: this._reactiveOpaque ?? undefined,
                resetTexture: temporal ? this._resetSignal?.texture : undefined,
                deltaTime
            },
            camera
        );
    }

    /**
     * Presents {@link outputTexture} using the renderer's output transform.
     * While a debug view is active (temporal path) the renderer's tone mapping
     * is skipped and only its output color space applies, so a debug value `v`
     * reaches the canvas as `v` encoded for that color space — not tone mapped.
     */
    present(): void {
        if (this._path !== "temporal" || this.upscaler.activeDebugView === DebugView.None) {
            this._quad.render(this._renderer);
            return;
        }
        // WebGPURenderer ignores `material.toneMapped`: a canvas-bound frame is
        // tone mapped as a whole by the renderer's output pass, driven by
        // `renderer.toneMapping`, so that is the switch to drop for this draw.
        const toneMapping = this._renderer.toneMapping;
        this._renderer.toneMapping = THREE.NoToneMapping;
        try {
            this._quad.render(this._renderer);
        } finally {
            this._renderer.toneMapping = toneMapping;
        }
    }

    /**
     * Convenience: {@link draw} then {@link present}.
     * @param scene - Scene to render
     * @param camera - Scene camera
     * @param deltaTime - Seconds since the previous frame
     */
    renderScene(
        scene: THREE.Scene,
        camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
        deltaTime: number
    ): void {
        this.draw(scene, camera, deltaTime);
        this.present();
    }

    /**
     * Merges runtime settings into `upscaler.settings`.
     * @param settings - Any subset of {@link RuntimeSettings}
     */
    applySettings(settings: Partial<RuntimeSettings>): void {
        Object.assign(this.upscaler.settings, settings);
    }

    /**
     * Sets the render-resolution reactive mask fed to the next {@link draw}
     * (red channel = reactivity). Pass `null` to clear it.
     * @param texture - A render-res mask texture, or null
     */
    setReactiveMask(texture: THREE.Texture | null): void {
        this._reactive = texture;
    }

    /**
     * Sets a render-res opaque-only color for the next {@link draw}; the
     * upscaler auto-generates the reactive mask from its difference with the
     * final render. An explicit mask set alongside it is max-merged into the
     * generated one, not ignored. Pass `null` to clear.
     * @param texture - A render-res opaque-only color texture, or null
     */
    setReactiveOpaqueColor(texture: THREE.Texture | null): void {
        this._reactiveOpaque = texture;
    }

    /**
     * Sets a GPU reset signal for every following {@link draw} on the temporal
     * path: each frame the `update` callback encodes a verdict (a cut
     * detector) between the scene render and the upscale, and history drops on
     * any frame whose `texture` reads red > 0.5 — same frame, no readback.
     * The texture and its producer are one unit: `null` clears both, so a
     * last verdict of 1 can't keep resetting (and aliasing) every frame after
     * its producer is gone. See docs/inputs-and-contracts.md.
     * @param signal - The verdict texture and its per-frame producer, or null
     */
    setResetSignal(signal: UpscalePassResetSignal | null): void {
        this._resetSignal = signal;
    }

    /**
     * Releases the render target, the present material and the upscaler's GPU
     * resources. The quad's geometry is three's module-level shared quad, owned
     * by every `QuadMesh`, so it is deliberately left alone.
     */
    dispose(): void {
        this._rt?.dispose();
        this._rt = null;
        this._quadMaterial.dispose();
        this.upscaler.dispose();
    }
}
