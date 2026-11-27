// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

import { Fn, pmremTexture, positionGeometry, uniform, vec4 } from "three/tsl";
import {
    type NodeBuilder,
    type NodeFrame,
    type PMREMNode,
    CubeCamera,
    CubeRenderTarget,
    HalfFloatType,
    Mesh,
    NodeMaterial,
    NodeUpdateType,
    RGBAFormat,
    Vector3
} from "three/webgpu";
import { TempNode } from "../tsl/node";

import { inverseProjectionMatrix } from "../tsl/accessors";
import { getAtmosphereContext } from "./AtmosphereContext";
import { QuadGeometry } from "./QuadGeometry";
import { type SkyNode, sky } from "./SkyNode";

const vectorScratch = /*#__PURE__*/ new Vector3();

export class SkyEnvironmentNode extends TempNode {
    static override get type(): string {
        return "SkyEnvironmentNode";
    }

    _skyNode: SkyNode;

    distanceThreshold = 1000;
    angularThreshold = (0.1 * Math.PI) / 180;

    private readonly renderTarget: CubeRenderTarget;
    private readonly cubeCamera: CubeCamera;
    private readonly material = new NodeMaterial();
    private readonly mesh = new Mesh(new QuadGeometry(), this.material);
    private readonly pmremNode: PMREMNode;

    private currentVersion?: number;
    private readonly prevCameraPosition = new Vector3();
    private readonly prevSunDirection = new Vector3();
    private readonly prevMoonDirection = new Vector3();

    private removeLUTUpdate?: () => void;

    /**
     * Optional screen-space AO factor texture node (single channel, 0-1, per
     * shaded pixel) multiplied into the IBL output. This is the UNIVERSAL
     * ambient-occlusion application point: every material's indirect light
     * samples THIS node, so terrain, buildings and glTF assets all receive AO
     * without any per-material wiring — the engine-equivalent of UE applying
     * SSAO once at the lighting stage.
     *
     * The node must be a STABLE TextureNode whose `.value` swaps between a
     * white 1x1 placeholder (neutral) and the live SSAO render target — the
     * same value-swap mechanism as the LUT node. Swapping the value rebinds
     * WITHOUT a graph rebuild, so SSAO on/off is live in material mode.
     * Leave null to disable.
     */
    aoFactorTextureNode: unknown = null;

    constructor(size = 64) {
        super("vec3");
        this.updateBeforeType = NodeUpdateType.FRAME;
        this.material.name = "SkyEnvironment";

        this._skyNode = sky();
        this._skyNode.showSun = false;
        this._skyNode.showMoon = false;
        this._skyNode.showStars = false;

        const matrixViewToECEF = uniform("mat4")
            .setName("matrixViewToECEF")
            .onRenderUpdate(({ renderer, camera }, { value }) => {
                if (renderer != null && camera != null) {
                    const { matrixWorldToECEF } = getAtmosphereContext(renderer);
                    value.multiplyMatrices(matrixWorldToECEF.value, camera.matrixWorld);
                }
            });

        this._skyNode._rayDirectionECEF = Fn(() => {
            const positionView = inverseProjectionMatrix().mul(vec4(positionGeometry, 1)).xyz;
            return matrixViewToECEF
                .mul(vec4(positionView, 0))
                .xyz.toVarying("rayDirectionECEF")
                .normalize();
        })();

        this.renderTarget = new CubeRenderTarget(size, {
            depthBuffer: false,
            type: HalfFloatType,
            format: RGBAFormat
        });
        this.cubeCamera = new CubeCamera(0.1, 1000, this.renderTarget);

        this.material.vertexNode = vec4(positionGeometry.xy, 0, 1);
        this.material.fragmentNode = this._skyNode;
        this.pmremNode = pmremTexture(this.renderTarget.texture);
        // three r187: PMREMNode's inner texture node is created uv-less from a
        // placeholder (cubeTexture() degrades to a plain TextureNode here),
        // which flips TextureNode.updateMatrix to TRUE. When an environment
        // consumer wraps this node in a radiance context whose getUV returns a
        // vec3 DIRECTION, PMREMNode.setup forwards that vec3 to the inner
        // sample and getTransformedUV builds vec3(vec3uv, 1) — 4 components
        // into a vec3() — which fails the whole lighting graph build (black
        // scene, NaN atmosphere context after a sunTime change). PMREMNode
        // always passes an explicit uv to the inner sample, so the matrix
        // branch is dead code for this node: switch it off.
        const innerTexture = (this.pmremNode as unknown as { _texture?: { setUpdateMatrix?: (value: boolean) => void } })
            ._texture;
        if (innerTexture && typeof innerTexture.setUpdateMatrix === "function") {
            innerTexture.setUpdateMatrix(false);
        }
    }

    override updateBefore({ renderer }: NodeFrame): void {
        if (renderer == null) {
            return;
        }

        const { camera, sunDirectionECEF, moonDirectionECEF } = getAtmosphereContext(renderer);

        if (camera != null) {
            const { prevCameraPosition: prevPosition } = this;
            const nextPosition = vectorScratch;
            // TODO: Ideally, this should be compared against the parameterization
            // values of the LUT. (i.e. radius, angle between view and sun, etc.)
            nextPosition.copy(camera.position).divideScalar(this.distanceThreshold).round();
            if (!prevPosition.equals(nextPosition)) {
                prevPosition.copy(nextPosition);
                this.needsUpdate = true;
            }
        }

        {
            const { prevSunDirection: prevValue } = this;
            const { value } = sunDirectionECEF;
            if (prevValue.angleTo(value) > this.angularThreshold) {
                prevValue.copy(value);
                this.needsUpdate = true;
            }
        }

        {
            const { prevMoonDirection: prevValue } = this;
            const { value } = moonDirectionECEF;
            if (prevValue.angleTo(value) > this.angularThreshold) {
                prevValue.copy(value);
                this.needsUpdate = true;
            }
        }

        if (this.version === this.currentVersion) {
            return;
        }
        this.currentVersion = this.version;
        this.cubeCamera.update(renderer, this.mesh);
    }

    // This setup can be called by many materials.
    override setup(builder: NodeBuilder): unknown {
        if (this.removeLUTUpdate == null) {
            const { lutNode } = getAtmosphereContext(builder);
            const callback = (): void => {
                this.needsUpdate = true;
            };
            lutNode.addEventListener(
                // @ts-expect-error Cannot specify the events map
                "update",
                callback
            );
            this.removeLUTUpdate = () => {
                lutNode.removeEventListener(
                    // @ts-expect-error Cannot specify the events map
                    "update",
                    callback
                );
            };
        }

        const ibl = this.pmremNode;
        if (this.aoFactorTextureNode != null) {
            // Sample the .r SCALAR: the SSAO render target is RedFormat — a
            // raw vec4 sample would zero the G/B channels of the IBL color.
            return ibl.mul(this.aoFactorTextureNode.r);
        }
        return ibl;
    }

    override dispose(): void {
        this.removeLUTUpdate?.();

        this.renderTarget.dispose();
        this.material.dispose();
        this.mesh.geometry.dispose();
        super.dispose();
    }
}

export const skyEnvironment = (
    ...args: ConstructorParameters<typeof SkyEnvironmentNode>
): SkyEnvironmentNode => new SkyEnvironmentNode(...args);
