/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
import {
    float,
    Fn,
    luminance,
    mix,
    nodeObject,
    passTexture,
    smoothstep,
    texture,
    uniform,
    uv,
    vec2,
    vec4
} from "three/tsl";
import {
    HalfFloatType,
    NodeMaterial,
    NodeUpdateType,
    QuadMesh,
    RendererUtils,
    RenderTarget,
    Vector2
} from "three/webgpu";
import { TempNode } from "./node";

const _quadMesh = /*@__PURE__*/ new QuadMesh();
const _size = /*@__PURE__*/ new Vector2();

let _rendererState;

/**
 * Compact bloom node.
 *
 * The previous UnrealBloom port ran 12 full-screen passes per frame: a bright
 * pass, five mip levels with a separate horizontal and vertical separable
 * blur each, and a composite. This implementation keeps the same public
 * threshold / strength / radius contract but produces the effect in three
 * passes:
 *
 *  1. luminance high-pass at 1/2 resolution;
 *  2. downsample + wide blur from 1/2 to 1/8;
 *  3. tent blur / upsample from 1/8 to 1/4.
 *
 * The downstream composite (`scene + bloom`) is a node expression, so it
 * fuses into the next material instead of adding another pass. The wider
 * kernel in the two blur passes preserves the low-frequency glow that the
 * five-level mip chain produced, with a fraction of the pass-setup cost.
 */
class BloomNode extends TempNode {
    static get type() {
        return "BloomNode";
    }

    constructor(inputNode, strength = 1, radius = 0, threshold = 0) {
        super("vec4");

        this.inputNode = inputNode;
        this.strength = uniform(strength);
        this.radius = uniform(radius);
        this.threshold = uniform(threshold);
        this.smoothWidth = uniform(0.01);

        this._renderTargetBright = new RenderTarget(1, 1, {
            depthBuffer: false,
            type: HalfFloatType
        });
        this._renderTargetBright.texture.name = "Bloom.bright";
        this._renderTargetBright.texture.generateMipmaps = false;

        this._renderTargetDown = new RenderTarget(1, 1, {
            depthBuffer: false,
            type: HalfFloatType
        });
        this._renderTargetDown.texture.name = "Bloom.down";
        this._renderTargetDown.texture.generateMipmaps = false;

        this._renderTargetOut = new RenderTarget(1, 1, {
            depthBuffer: false,
            type: HalfFloatType
        });
        this._renderTargetOut.texture.name = "Bloom.out";
        this._renderTargetOut.texture.generateMipmaps = false;

        this._brightTexelSize = uniform(new Vector2(1, 1));
        this._smallTexelSize = uniform(new Vector2(1, 1));

        this._highPassFilterMaterial = null;
        this._downsampleMaterial = null;
        this._upsampleMaterial = null;

        this._textureNodeBright = texture(this._renderTargetBright.texture);
        this._textureNodeDown = texture(this._renderTargetDown.texture);
        this._textureOutput = passTexture(this, this._renderTargetOut.texture);

        this.updateBeforeType = NodeUpdateType.FRAME;
    }

    getTextureNode() {
        return this._textureOutput;
    }

    setSize(width, height) {
        const brightWidth = Math.max(1, Math.round(width / 2));
        const brightHeight = Math.max(1, Math.round(height / 2));
        const downWidth = Math.max(1, Math.round(width / 8));
        const downHeight = Math.max(1, Math.round(height / 8));
        const outWidth = Math.max(1, Math.round(width / 4));
        const outHeight = Math.max(1, Math.round(height / 4));

        this._renderTargetBright.setSize(brightWidth, brightHeight);
        this._renderTargetDown.setSize(downWidth, downHeight);
        this._renderTargetOut.setSize(outWidth, outHeight);

        this._brightTexelSize.value.set(1 / brightWidth, 1 / brightHeight);
        this._smallTexelSize.value.set(1 / downWidth, 1 / downHeight);
    }

    updateBefore(frame) {
        const { renderer } = frame;

        _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);

        const size = renderer.getDrawingBufferSize(_size);
        this.setSize(size.width, size.height);

        if (
            this._highPassFilterMaterial == null ||
            this._downsampleMaterial == null ||
            this._upsampleMaterial == null
        ) {
            RendererUtils.restoreRendererState(renderer, _rendererState);
            return;
        }

        // 1. Luminance high-pass at 1/2 resolution.
        renderer.setRenderTarget(this._renderTargetBright);
        _quadMesh.material = this._highPassFilterMaterial;
        _quadMesh.name = "Bloom [ High Pass ]";
        _quadMesh.render(renderer);

        // 2. Downsample and widen the bright signal to 1/8.
        renderer.setRenderTarget(this._renderTargetDown);
        _quadMesh.material = this._downsampleMaterial;
        _quadMesh.name = "Bloom [ Downsample ]";
        _quadMesh.render(renderer);

        // 3. Upsample the wide kernel to 1/4 for the downstream composite.
        renderer.setRenderTarget(this._renderTargetOut);
        _quadMesh.material = this._upsampleMaterial;
        _quadMesh.name = "Bloom [ Upsample ]";
        _quadMesh.render(renderer);

        RendererUtils.restoreRendererState(renderer, _rendererState);
    }

    setup(builder) {
        const luminosityHighPass = Fn(() => {
            const texel = this.inputNode;
            const value = luminance(texel.rgb);
            const alpha = smoothstep(
                this.threshold,
                this.threshold.add(this.smoothWidth),
                value
            );
            return mix(vec4(0), texel, alpha);
        });

        this._highPassFilterMaterial = this._highPassFilterMaterial || new NodeMaterial();
        this._highPassFilterMaterial.fragmentNode = luminosityHighPass().context(
            builder.getSharedContext()
        );
        this._highPassFilterMaterial.name = "Bloom_highPass";
        this._highPassFilterMaterial.needsUpdate = true;

        const uvNode = uv();

        const downsamplePass = Fn(() => {
            const texel = this._brightTexelSize;
            const x = vec2(1, 0).mul(texel);
            const y = vec2(0, 1).mul(texel);
            const x2 = x.mul(2);
            const y2 = y.mul(2);

            const center = this._textureNodeBright.sample(uvNode).rgb;
            const axial1 = this._textureNodeBright
                .sample(uvNode.add(x))
                .rgb.add(this._textureNodeBright.sample(uvNode.sub(x)).rgb)
                .add(this._textureNodeBright.sample(uvNode.add(y)).rgb)
                .add(this._textureNodeBright.sample(uvNode.sub(y)).rgb);
            const axial2 = this._textureNodeBright
                .sample(uvNode.add(x2))
                .rgb.add(this._textureNodeBright.sample(uvNode.sub(x2)).rgb)
                .add(this._textureNodeBright.sample(uvNode.add(y2)).rgb)
                .add(this._textureNodeBright.sample(uvNode.sub(y2)).rgb);

            const sum = center
                .mul(0.5)
                .add(axial1.mul(0.125))
                .add(axial2.mul(0.0625))
                .div(1.25);

            return vec4(sum, 1.0);
        });

        this._downsampleMaterial = this._downsampleMaterial || new NodeMaterial();
        this._downsampleMaterial.fragmentNode = downsamplePass().context(
            builder.getSharedContext()
        );
        this._downsampleMaterial.name = "Bloom_downsample";
        this._downsampleMaterial.needsUpdate = true;

        const upsamplePass = Fn(() => {
            const texel = this._smallTexelSize;
            const r = mix(float(2), float(24), this.radius.clamp(0, 1));
            const x = vec2(r, 0).mul(texel);
            const y = vec2(0, r).mul(texel);
            const d = vec2(r, r).mul(texel);

            const center = this._textureNodeDown.sample(uvNode).rgb;
            const axial = this._textureNodeDown
                .sample(uvNode.add(x))
                .rgb.add(this._textureNodeDown.sample(uvNode.sub(x)).rgb)
                .add(this._textureNodeDown.sample(uvNode.add(y)).rgb)
                .add(this._textureNodeDown.sample(uvNode.sub(y)).rgb);
            const diagonal = this._textureNodeDown
                .sample(uvNode.add(d))
                .rgb.add(this._textureNodeDown.sample(uvNode.sub(d)).rgb)
                .add(
                    this._textureNodeDown
                        .sample(uvNode.add(vec2(r, r.negate()).mul(texel)))
                        .rgb
                )
                .add(
                    this._textureNodeDown
                        .sample(uvNode.add(vec2(r.negate(), r).mul(texel)))
                        .rgb
                );

            const sum = center
                .mul(4)
                .add(axial.mul(2))
                .add(diagonal)
                .div(16);

            return vec4(sum.mul(this.strength), 1.0);
        });

        this._upsampleMaterial = this._upsampleMaterial || new NodeMaterial();
        this._upsampleMaterial.fragmentNode = upsamplePass().context(
            builder.getSharedContext()
        );
        this._upsampleMaterial.name = "Bloom_upsample";
        this._upsampleMaterial.needsUpdate = true;

        return this._textureOutput;
    }

    dispose() {
        this._renderTargetBright.dispose();
        this._renderTargetDown.dispose();
        this._renderTargetOut.dispose();

        if (this._highPassFilterMaterial !== null) this._highPassFilterMaterial.dispose();
        if (this._downsampleMaterial !== null) this._downsampleMaterial.dispose();
        if (this._upsampleMaterial !== null) this._upsampleMaterial.dispose();
    }
}

/**
 * TSL function for creating a bloom effect.
 *
 * @param {Node<vec4>} node - The node that represents the input of the effect.
 * @param {number} [strength=1] - The strength of the bloom.
 * @param {number} [radius=0] - The radius of the bloom.
 * @param {number} [threshold=0] - The luminance threshold limits which bright areas contribute to the bloom effect.
 * @returns {BloomNode}
 */
export const bloom = (node, strength, radius, threshold) =>
    new BloomNode(nodeObject(node), strength, radius, threshold);

export default BloomNode;
