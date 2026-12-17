// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

// TSL struct construction and field destructureation use patterns not
// fully supported by @types/three@0.184.

import { float, ivec2, renderGroup, struct, uint, uniform, uvec2, vec3 } from "three/tsl";
import { type Renderer, type StructNode, NodeBuilder, Vector3 } from "three/webgpu";

import type { Node, NodeType } from "../tsl/node";
import { reinterpretType } from "../tsl/types";
import type {
    AtmosphereParameters,
    DensityProfile,
    DensityProfileLayer
} from "./AtmosphereParameters";
import {
    Angle,
    Dimensionless,
    DimensionlessSpectrum,
    InverseLength,
    IrradianceSpectrum,
    Length,
    ScatteringSpectrum
} from "./dimensional";

export const densityProfileLayerStruct = struct(
    {
        width: Length,
        expTerm: Dimensionless,
        expScale: InverseLength,
        linearTerm: InverseLength,
        constantTerm: Dimensionless
    },
    "DensityProfileLayer"
);

export const densityProfileStruct = struct(
    {
        layer0: densityProfileLayerStruct.name,
        layer1: densityProfileLayerStruct.name
    },
    "DensityProfile"
);

const atmosphereParametersLayout = {
    worldToUnit: Dimensionless,
    solarIrradiance: IrradianceSpectrum,
    sunAngularRadius: Angle,
    bottomRadius: Length,
    topRadius: Length,
    rayleighDensity: densityProfileStruct.name,
    rayleighScattering: ScatteringSpectrum,
    mieDensity: densityProfileStruct.name,
    mieScattering: ScatteringSpectrum,
    mieExtinction: ScatteringSpectrum,
    miePhaseFunctionG: Dimensionless,
    absorptionDensity: densityProfileStruct.name,
    absorptionExtinction: ScatteringSpectrum,
    groundAlbedo: DimensionlessSpectrum,
    minCosLight: Dimensionless,
    sunRadianceToLuminance: DimensionlessSpectrum,
    skyRadianceToLuminance: DimensionlessSpectrum,
    luminanceScale: Dimensionless,
    transmittanceTextureSize: "uvec2",
    irradianceTextureSize: "uvec2",
    multipleScatteringTextureSize: "uvec2",
    scatteringTextureRadiusSize: "uint",
    scatteringTextureCosViewSize: "uint",
    scatteringTextureCosLightSize: "uint",
    scatteringTextureCosViewLightSize: "uint"
};

export const atmosphereParametersStruct = struct(
    atmosphereParametersLayout,
    "AtmosphereParameters"
);

function densityProfileLayer(layer: DensityProfileLayer, worldToUnit: number): StructNode {
    const { width, expTerm, expScale, linearTerm, constantTerm } = layer;
    return densityProfileLayerStruct({
        width: float(width * worldToUnit),
        expTerm: float(expTerm),
        expScale: float(expScale / worldToUnit),
        linearTerm: float(linearTerm / worldToUnit),
        constantTerm: float(constantTerm)
    });
}

function densityProfile(profile: DensityProfile, worldToUnit: number): StructNode {
    return densityProfileStruct({
        layer0: densityProfileLayer(profile.layers[0], worldToUnit),
        layer1: densityProfileLayer(profile.layers[1], worldToUnit)
    });
}

type AtmosphereParametersFields = {
    [K in keyof typeof atmosphereParametersLayout]: (typeof atmosphereParametersLayout)[K] extends NodeType
        ? Node<(typeof atmosphereParametersLayout)[K]>
        : Node;
};

const DESTRUCTIBLE = Symbol("DESTRUCTIBLE");

export function makeDestructible(node: Node): Node & AtmosphereParametersFields {
    reinterpretType<
        StructNode &
            AtmosphereParametersFields & {
                [DESTRUCTIBLE]?: boolean;
            }
    >(node);
    if (node[DESTRUCTIBLE] === true) {
        return node;
    }
    for (const key in atmosphereParametersLayout) {
        if (Object.hasOwn(atmosphereParametersLayout, key)) {
            node[key] = node.get(key);
        }
    }
    node[DESTRUCTIBLE] = true;
    return node;
}

/**
 * Parameter vector [1/m] → unit-sphere [1/unit] (the `parametersNode` unit-space
 * convention every scattering kernel expects).
 */
function unitScattering(v: { x: number; y: number; z: number }, worldToUnit: number): Vector3 {
    return new Vector3(v.x / worldToUnit, v.y / worldToUnit, v.z / worldToUnit);
}

export class AtmosphereContextBase {
    readonly parameters: AtmosphereParameters;
    readonly parametersNode: Node & AtmosphereParametersFields;

    // Live physical-parameter uniforms (theme `atmosphere.atmosphereParams`).
    // When a context opts in (`uniformParameters = true`), these feed the
    // `atmosphereParameters` struct instead of constants: a slider edit writes
    // the uniform value and every consuming shader (sky, aerial, fog, light,
    // materials, the 4 LUT compute kernels) keeps its compiled WGSL. Re-baking
    // the struct as constants changes the source text of every consumer and
    // forces a recompile. Both the render context and the LUT compute context
    // opt in:
    //  - render context: defaults to the shared `renderGroup` buffer (like the
    //    rest of its uniforms), names `atmosphere*`;
    //  - LUT compute context: default object group (`uniformGroup = null` —
    //    the shared render buffer is a render-pass mechanism a compute dispatch
    //    never refreshes), names `atmosphereLut*` so the names cannot collide
    //    in the shared group's name registry.
    readonly rayleighScatteringUniform?: any;
    readonly mieScatteringUniform?: any;
    readonly mieExtinctionUniform?: any;
    readonly groundAlbedoUniform?: any;
    readonly miePhaseFunctionGUniform?: any;
    readonly luminanceScaleUniform?: any;

    constructor(
        parameters: AtmosphereParameters,
        uniformParameters = false,
        uniformNamePrefix = "atmosphere",
        uniformGroup: any = renderGroup
    ) {
        this.parameters = parameters;

        const {
            worldToUnit,
            solarIrradiance,
            sunAngularRadius,
            bottomRadius,
            topRadius,
            rayleighDensity,
            rayleighScattering,
            mieDensity,
            mieScattering,
            mieExtinction,
            miePhaseFunctionG,
            absorptionDensity,
            absorptionExtinction,
            groundAlbedo,
            minCosLight,
            sunRadianceToLuminance,
            skyRadianceToLuminance,
            luminanceScale,
            transmittanceTextureSize,
            irradianceTextureSize,
            multipleScatteringTextureSize,
            scatteringTextureRadiusSize,
            scatteringTextureCosViewSize,
            scatteringTextureCosLightSize,
            scatteringTextureCosViewLightSize
        } = parameters;

        let rayleighScatteringNode: any;
        let mieScatteringNode: any;
        let mieExtinctionNode: any;
        let miePhaseFunctionGNode: any;
        let groundAlbedoNode: any;
        let luminanceScaleNode: any;
        if (uniformParameters) {
            const makeUniform = (value: any, suffix: string): any => {
                const node = uniform(value).setName(`${uniformNamePrefix}${suffix}`);
                // `renderGroup` is the shared per-render uniform buffer the
                // render context's other uniforms ride; compute kernels keep
                // the default object group (updated at every dispatch).
                return uniformGroup != null ? node.setGroup(uniformGroup) : node;
            };
            this.rayleighScatteringUniform = makeUniform(
                unitScattering(rayleighScattering, worldToUnit),
                "RayleighScattering"
            );
            this.mieScatteringUniform = makeUniform(
                unitScattering(mieScattering, worldToUnit),
                "MieScattering"
            );
            this.mieExtinctionUniform = makeUniform(
                unitScattering(mieExtinction, worldToUnit),
                "MieExtinction"
            );
            this.groundAlbedoUniform = makeUniform(groundAlbedo.clone(), "GroundAlbedo");
            this.miePhaseFunctionGUniform = makeUniform(miePhaseFunctionG, "MiePhaseFunctionG");
            this.luminanceScaleUniform = makeUniform(luminanceScale, "LuminanceScale");
            rayleighScatteringNode = this.rayleighScatteringUniform;
            mieScatteringNode = this.mieScatteringUniform;
            mieExtinctionNode = this.mieExtinctionUniform;
            miePhaseFunctionGNode = this.miePhaseFunctionGUniform;
            groundAlbedoNode = this.groundAlbedoUniform;
            luminanceScaleNode = this.luminanceScaleUniform;
        } else {
            rayleighScatteringNode = vec3(
                rayleighScattering.x / worldToUnit,
                rayleighScattering.y / worldToUnit,
                rayleighScattering.z / worldToUnit
            );
            mieScatteringNode = vec3(
                mieScattering.x / worldToUnit,
                mieScattering.y / worldToUnit,
                mieScattering.z / worldToUnit
            );
            mieExtinctionNode = vec3(
                mieExtinction.x / worldToUnit,
                mieExtinction.y / worldToUnit,
                mieExtinction.z / worldToUnit
            );
            miePhaseFunctionGNode = float(miePhaseFunctionG);
            groundAlbedoNode = vec3(groundAlbedo);
            luminanceScaleNode = float(luminanceScale);
        }

        this.parametersNode = makeDestructible(
            atmosphereParametersStruct({
                worldToUnit: float(worldToUnit),
                solarIrradiance: vec3(solarIrradiance),
                sunAngularRadius: float(sunAngularRadius),
                bottomRadius: float(bottomRadius * worldToUnit),
                topRadius: float(topRadius * worldToUnit),
                rayleighDensity: densityProfile(rayleighDensity, worldToUnit),
                rayleighScattering: rayleighScatteringNode,
                mieDensity: densityProfile(mieDensity, worldToUnit),
                mieScattering: mieScatteringNode,
                mieExtinction: mieExtinctionNode,
                miePhaseFunctionG: miePhaseFunctionGNode,
                absorptionDensity: densityProfile(absorptionDensity, worldToUnit),
                absorptionExtinction: vec3(
                    absorptionExtinction.x / worldToUnit,
                    absorptionExtinction.y / worldToUnit,
                    absorptionExtinction.z / worldToUnit
                ),
                groundAlbedo: groundAlbedoNode,
                minCosLight: float(minCosLight),
                sunRadianceToLuminance: vec3(sunRadianceToLuminance),
                skyRadianceToLuminance: vec3(skyRadianceToLuminance),
                luminanceScale: luminanceScaleNode,
                transmittanceTextureSize: ivec2(transmittanceTextureSize),
                irradianceTextureSize: ivec2(irradianceTextureSize),
                multipleScatteringTextureSize: uvec2(multipleScatteringTextureSize),
                scatteringTextureRadiusSize: uint(scatteringTextureRadiusSize),
                scatteringTextureCosViewSize: uint(scatteringTextureCosViewSize),
                scatteringTextureCosLightSize: uint(scatteringTextureCosLightSize),
                scatteringTextureCosViewLightSize: uint(scatteringTextureCosViewLightSize)
            }).toConst("atmosphereParameters")
        );
    }

    /**
     * Copies the mutable physical fields of `this.parameters` into the uniform
     * nodes (render context only; LUT compute contexts are rebuilt from
     * `parameters` on every refresh).
     */
    syncParameterUniforms(): void {
        if (this.rayleighScatteringUniform == null) {
            return;
        }
        const p = this.parameters;
        const w = p.worldToUnit;
        this.rayleighScatteringUniform.value.set(
            p.rayleighScattering.x / w,
            p.rayleighScattering.y / w,
            p.rayleighScattering.z / w
        );
        this.mieScatteringUniform.value.set(
            p.mieScattering.x / w,
            p.mieScattering.y / w,
            p.mieScattering.z / w
        );
        this.mieExtinctionUniform.value.set(
            p.mieExtinction.x / w,
            p.mieExtinction.y / w,
            p.mieExtinction.z / w
        );
        this.groundAlbedoUniform.value.copy(p.groundAlbedo);
        this.miePhaseFunctionGUniform.value = p.miePhaseFunctionG;
        this.luminanceScaleUniform.value = p.luminanceScale;
    }

    dispose(): void {}
}

export function getAtmosphereContextBase(host: NodeBuilder | Renderer): AtmosphereContextBase {
    const hostContext = host instanceof NodeBuilder ? host.context : host.contextNode?.value;
    if (typeof hostContext?.getAtmosphere !== "function") {
        if (fallbackContextBase != null) return fallbackContextBase;
        console.error(
            "[getAtmosphereContextBase] no getAtmosphere. hostContext keys:",
            hostContext ? Object.keys(hostContext) : "<null>",
            "host:",
            host
        );
        throw new Error("getAtmosphere() was not found in the context.");
    }
    const atmosphereContext = hostContext.getAtmosphere();
    if (!(atmosphereContext instanceof AtmosphereContextBase)) {
        throw new Error("getAtmosphere() must return an instanceof AtmosphereContextBase.");
    }
    return atmosphereContext;
}

let fallbackContextBase: AtmosphereContextBase | undefined;

export function registerAtmosphereContextBase(context: AtmosphereContextBase): void {
    fallbackContextBase = context;
}
