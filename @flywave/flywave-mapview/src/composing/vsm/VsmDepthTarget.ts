/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Depth-only render target used by the VSM main-view depth pre-pass.
 *
 * three r187 supports `count: 0` render targets: the texture list is empty and the
 * target size is taken from its depth texture. The engine always renders with a
 * reversed depth buffer (near = 1), so the attachment is `depth32float` and the clear
 * value must be 0 to mean "no geometry". `Renderer.setClearDepth(1)` produces that
 * clear under the reversed convention; it is restored by the caller.
 *
 * If a backend cannot render to a depth-only target (the WebGL2 fallback path), the
 * target falls back to the minimal legal color attachment, `r8unorm` (`RedFormat` +
 * `UnsignedByteType`). Never RGBA8: the color content is unused and 4x the bandwidth.
 */

import {
    type Renderer,
    DepthTexture,
    FloatType,
    RedFormat,
    RenderTarget,
    UnsignedByteType
} from "three/webgpu";

/** Structural view of the backend flags three exposes at runtime. */
interface IBackendFlags {
    isWebGLBackend?: boolean;
}

export class VsmDepthTarget {
    private m_width: number;
    private m_height: number;
    private readonly m_useColorFallback: boolean;
    private readonly m_renderTarget: RenderTarget;
    private m_depthTexture: DepthTexture;

    constructor(renderer: Renderer, width: number, height: number) {
        const backend = renderer.backend as unknown as IBackendFlags;
        this.m_useColorFallback = backend.isWebGLBackend === true;
        this.m_width = Math.max(1, Math.floor(width));
        this.m_height = Math.max(1, Math.floor(height));
        this.m_depthTexture = this.createDepthTexture(this.m_width, this.m_height);
        this.m_renderTarget = this.createRenderTarget(
            this.m_width,
            this.m_height,
            this.m_depthTexture
        );
    }

    get renderTarget(): RenderTarget {
        return this.m_renderTarget;
    }

    get texture(): DepthTexture {
        return this.m_depthTexture;
    }

    get width(): number {
        return this.m_width;
    }

    get height(): number {
        return this.m_height;
    }

    /** Resizes the target; returns true when the pixel size changed. */
    setSize(width: number, height: number): boolean {
        const nextWidth = Math.max(1, Math.floor(width));
        const nextHeight = Math.max(1, Math.floor(height));
        if (nextWidth === this.m_width && nextHeight === this.m_height) {
            return false;
        }

        this.m_width = nextWidth;
        this.m_height = nextHeight;
        // RenderTarget.setSize disposes the old attachments (including the depth
        // texture); install a fresh depth texture afterwards so the identity change
        // is visible to "previous"-tier validity checks.
        this.m_renderTarget.setSize(nextWidth, nextHeight);
        this.m_depthTexture = this.createDepthTexture(nextWidth, nextHeight);
        this.m_renderTarget.depthTexture = this.m_depthTexture;
        return true;
    }

    dispose(): void {
        this.m_renderTarget.dispose();
        this.m_depthTexture.dispose();
    }

    private createDepthTexture(width: number, height: number): DepthTexture {
        const texture = new DepthTexture(width, height, FloatType);
        texture.name = "VsmDepthPrepass [depth]";
        return texture;
    }

    private createRenderTarget(
        width: number,
        height: number,
        depthTexture: DepthTexture
    ): RenderTarget {
        if (this.m_useColorFallback) {
            return new RenderTarget(width, height, {
                count: 1,
                format: RedFormat,
                type: UnsignedByteType,
                depthBuffer: true,
                depthTexture,
                samples: 0
            });
        }

        return new RenderTarget(width, height, {
            count: 0,
            depthBuffer: true,
            depthTexture,
            samples: 0
        });
    }
}
