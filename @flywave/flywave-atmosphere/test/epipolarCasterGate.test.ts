/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { texture, uniform, uniformArray } from "three/tsl";
import {
    type NodeMaterial,
    DepthTexture,
    DirectionalLight,
    Matrix4,
    NodeFrame,
    PerspectiveCamera,
    RenderTarget,
    Scene,
    Texture,
    Vector2,
    WebGPURenderer
} from "three/webgpu";

import { AtmosphereContext } from "../src/atmosphere/AtmosphereContext";
import { CascadedShadowMapsNode } from "../src/atmosphere/CascadedShadowMapsNode";
import { ShadowLengthNode } from "../src/atmosphere/ShadowLengthNode";
import { CoordinateNode } from "../src/atmosphere/ShadowLengthNode/CoordinateNode";
import { EpipolarShadowLengthNode } from "../src/atmosphere/ShadowLengthNode/EpipolarShadowLengthNode";
import { MinMaxLevelsNode } from "../src/atmosphere/ShadowLengthNode/MinMaxLevelsNode";
import { SliceEndpointsNode } from "../src/atmosphere/ShadowLengthNode/SliceEndpointsNode";
import { SliceUVDirectionNode } from "../src/atmosphere/ShadowLengthNode/SliceUVDirectionNode";
import { UnwarpEpipolarNode } from "../src/atmosphere/ShadowLengthNode/UnwarpEpipolarNode";

/**
 * The epipolar chain marches the CSM shadow maps. Without a caster every cascade is
 * empty and the march finds nothing however far it walks, so the march and the passes
 * only it needs (the min/max pyramid, the slice directions) are switched off. The rest
 * of the chain keeps running: its output — "nothing in shadow, first shadow at the end
 * of the ray" — stays what an empty march produces (measured on terrain with clouds:
 * the chain is 4.4 ms of a 19.8 ms frame at a 35° view, 2560×1440).
 */

interface PassNode {
    hasCasters?: { value: number };
    update(frame: NodeFrame): void;
}

interface MeshHolder {
    mesh: { render: (...args: unknown[]) => unknown };
}

/** A renderer double: every method is a counting no-op. */
function makeRenderer(): { renderer: unknown; calls: Record<string, number> } {
    const calls: Record<string, number> = {};
    const renderer = new Proxy(
        {},
        {
            get: (_target, property: string) => () => {
                calls[property] = (calls[property] ?? 0) + 1;
                return 0;
            },
            set: () => true
        }
    );
    return { renderer, calls };
}

function countDraws(node: PassNode): () => number {
    let draws = 0;
    (node as unknown as MeshHolder).mesh.render = () => {
        ++draws;
    };
    return () => draws;
}

// One open frame draws a single quad, except MinMaxLevels (one draw per pyramid level).
function makePass(kind: "SliceUVDirectionNode" | "MinMaxLevelsNode"): {
    node: PassNode;
    openDraws: number;
} {
    switch (kind) {
        case "SliceUVDirectionNode": {
            const node = new SliceUVDirectionNode();
            node.csmShadowNode = {
                cascades: 4
            } as unknown as SliceUVDirectionNode["csmShadowNode"];
            node.epipolarSliceCount = uniform(64, "float");
            node.firstCascade = uniform(0, "uint");
            return { node, openDraws: 1 };
        }
        case "MinMaxLevelsNode": {
            const node = new MinMaxLevelsNode();
            const light = { shadow: { mapSize: new Vector2(64, 64) } };
            node.csmShadowNode = {
                cascades: 4,
                lights: [light]
            } as unknown as MinMaxLevelsNode["csmShadowNode"];
            node.epipolarSliceCount = uniform(64, "float");
            node.firstCascade = uniform(0, "uint");
            // Pyramid of a 64 texel wide map: one level each for step 2, 4, 8 and 16.
            return { node, openDraws: 4 };
        }
    }
}

type CsmNode = ConstructorParameters<typeof ShadowLengthNode>[0];

function makeCascadeLight(): DirectionalLight {
    const placeholder = new DirectionalLight();
    placeholder.shadow.map = {
        depthTexture: new Texture()
    } as unknown as typeof placeholder.shadow.map;
    return placeholder;
}

/** A flywave CSM node with the state `ShadowLengthNode.setup` reads. */
function makeCsm(): CascadedShadowMapsNode {
    const csm = new CascadedShadowMapsNode(new DirectionalLight());
    csm.camera = new PerspectiveCamera();
    for (let cascade = 0; cascade < csm.cascades; ++cascade) {
        csm.lights.push(makeCascadeLight());
    }
    return csm;
}

/** The minimum a plain CSMShadowNode offers: no caster gate. */
function makeBareCsm(): CsmNode {
    return {
        camera: new PerspectiveCamera(),
        cascades: 4,
        lights: [0, 1, 2, 3].map(makeCascadeLight)
    } as unknown as CsmNode;
}

function setupShadowLength(csm: CsmNode): { node: ShadowLengthNode; result: unknown } {
    const node = new ShadowLengthNode(csm, texture(new Texture()));
    // ShadowLengthNode reads the atmosphere through the builder's context node.
    const atmosphere = Object.create(AtmosphereContext.prototype) as AtmosphereContext;
    Object.assign(atmosphere, { parameters: { worldToUnit: 1e-3 } });
    const builder = { contextNode: { value: { getAtmosphere: () => atmosphere } } };
    return { node, result: node.setup(builder as never) };
}

/** The cascade loop as three lowers it: `for ( var i : i32 = i32( <first cascade> ); i < 4; i ++ ) {`. */
const CASCADE_LOOP = /for \( var i : i32 = i32\( object\.nodeUniform\d+ \); i < 4; i \+\+ \) \{/g;

/** `if ( ( <uniform> > 0.0 ) ) {` right before the cascade loop: the march gated on the caster uniform. */
const GATED_MARCH =
    /if \( \( object\.nodeUniform\d+ > 0\.0 \) \) \{\s*for \( var i : i32 = i32\( object\.nodeUniform\d+ \); i < 4; i \+\+ \) \{/;

/** The tail that turns "nothing found" into "first shadow at the end of the ray". */
const EMPTY_MARCH_TAIL = /\} else \{\s*\w+\.y = \w+;/;

/** Loops of the march body: one step loop and one hierarchy descent per cascade. */
const MARCH_WHILES = /\bwhile \(/g;

const count = (pattern: RegExp, text: string): number => (text.match(pattern) ?? []).length;

/** Compiles the march pass offline (no GPU device; see the cloud resolve test). */
function compileMarchShader(gated: boolean): string {
    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    };
    const renderer = new WebGPURenderer({ canvas });
    renderer.hasFeature = () => false;
    renderer.hasCompatibility = () => false;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };
    (renderer as unknown as { _renderTarget: RenderTarget })._renderTarget = new RenderTarget(8, 8);

    const node = new EpipolarShadowLengthNode();
    const camera = new PerspectiveCamera();
    node.camera = camera;
    node.csmShadowNode = { cascades: 4 } as unknown as EpipolarShadowLengthNode["csmShadowNode"];
    node.epipolarSliceCount = uniform(64, "float");
    node.maxSliceSampleCount = uniform(32, "float");
    node.firstCascade = uniform(0, "uint");
    node.maxShadowStep = uniform(64, "float");
    node.shadowCascadeArray = uniformArray(
        [
            new Vector2(0, 100),
            new Vector2(100, 400),
            new Vector2(400, 2000),
            new Vector2(2000, 1e5)
        ],
        "vec2"
    );
    node.shadowMatrixArray = uniformArray(
        [new Matrix4(), new Matrix4(), new Matrix4(), new Matrix4()],
        "mat4"
    );
    node.shadowDepthNodes = [0, 1, 2, 3].map(() => {
        const depth = new DepthTexture(8, 8);
        // Without a device, hand the backend the sample count it would read from the
        // GPU texture when the builder asks for the texture's dimension.
        renderer.backend.set(depth, { texture: { sampleCount: 1 } });
        return texture(depth);
    });
    node.coordinateNode = texture(new Texture());
    node.sliceUVDirectionNode = texture(new Texture());
    node.minMaxLevelsNode = texture(new Texture());
    node.hasCasters = gated ? uniform(1, "float") : undefined;

    const atmosphere = new AtmosphereContext();
    atmosphere.camera = camera;

    const { mesh, material } = node as unknown as {
        mesh: Scene["children"][number];
        material: NodeMaterial;
    };
    const scene = new Scene();
    scene.add(mesh);
    mesh.updateMatrixWorld();
    camera.updateMatrixWorld();

    const builder = renderer.backend.createNodeBuilder(mesh, renderer);
    Object.assign(builder, { scene, material, camera, object: mesh });
    builder.context.material = material;
    builder.context.device = renderer.backend.device;
    builder.context.renderer = renderer;
    builder.context.getAtmosphere = () => atmosphere;
    node.setup(builder as never);
    builder.build();
    return builder.fragmentShader;
}

describe("Epipolar shadow-length caster gate", () => {
    describe("passes only the march needs", () => {
        for (const kind of ["SliceUVDirectionNode", "MinMaxLevelsNode"] as const) {
            it(`${kind}: draws nothing while the gate is closed`, () => {
                const { node } = makePass(kind);
                const draws = countDraws(node);
                const { renderer, calls } = makeRenderer();
                node.hasCasters = uniform(0, "float");

                node.update({ renderer } as NodeFrame);

                expect(draws()).to.equal(0);
                // Skipped entirely: no render target switch, no consolidation copy.
                expect(calls.setRenderTarget ?? 0).to.equal(0);
                expect(calls.copyTextureToTexture ?? 0).to.equal(0);
            });

            it(`${kind}: draws its pass while the gate is open`, () => {
                const { node, openDraws } = makePass(kind);
                const draws = countDraws(node);
                const { renderer } = makeRenderer();
                node.hasCasters = uniform(1, "float");

                node.update({ renderer } as NodeFrame);

                expect(draws()).to.equal(openDraws);
            });

            it(`${kind}: follows the gate from frame to frame`, () => {
                const { node, openDraws } = makePass(kind);
                const draws = countDraws(node);
                const { renderer } = makeRenderer();
                const gate = uniform(1, "float");
                node.hasCasters = gate;

                node.update({ renderer } as NodeFrame);
                expect(draws()).to.equal(openDraws);

                gate.value = 0;
                node.update({ renderer } as NodeFrame);
                expect(draws()).to.equal(openDraws);

                gate.value = 1;
                node.update({ renderer } as NodeFrame);
                expect(draws()).to.equal(openDraws * 2);
            });

            it(`${kind}: stays ungated when no gate is wired`, () => {
                const { node, openDraws } = makePass(kind);
                const draws = countDraws(node);
                const { renderer } = makeRenderer();

                node.update({ renderer } as NodeFrame);

                expect(draws()).to.equal(openDraws);
            });

            it(`${kind}: still skips a null renderer first`, () => {
                const { node } = makePass(kind);
                const draws = countDraws(node);
                node.hasCasters = uniform(1, "float");

                node.update({ renderer: null } as unknown as NodeFrame);

                expect(draws()).to.equal(0);
            });
        }
    });

    describe("march pass", () => {
        it("gates the cascade march on the caster uniform", () => {
            const gated = compileMarchShader(true);

            expect(GATED_MARCH.test(gated)).to.equal(true);
            expect(count(CASCADE_LOOP, gated)).to.equal(1);
            expect(count(MARCH_WHILES, gated)).to.equal(2);
        });

        it("leaves the march ungated for a chain without a gate", () => {
            const ungated = compileMarchShader(false);

            expect(GATED_MARCH.test(ungated)).to.equal(false);
            expect(count(CASCADE_LOOP, ungated)).to.equal(1);
            expect(count(MARCH_WHILES, ungated)).to.equal(2);
        });

        it("keeps the empty-march result: first shadow at the end of the ray", () => {
            for (const gated of [true, false]) {
                expect(EMPTY_MARCH_TAIL.test(compileMarchShader(gated))).to.equal(true);
            }
        });

        it("keeps drawing while the gate is closed", () => {
            const node = new EpipolarShadowLengthNode();
            const draws = countDraws(node);
            const { renderer } = makeRenderer();
            node.epipolarSliceCount = uniform(64, "float");
            node.maxSliceSampleCount = uniform(32, "float");
            node.hasCasters = uniform(0, "float");

            node.update({ renderer } as NodeFrame);

            expect(draws()).to.equal(1);
        });
    });

    describe("passes the output needs", () => {
        it("have no gate: SliceEndpoints, Coordinate and UnwarpEpipolar always draw", () => {
            const endpoints = new SliceEndpointsNode();
            endpoints.epipolarSliceCount = uniform(64, "float");
            const coordinate = new CoordinateNode();
            coordinate.epipolarSliceCount = uniform(64, "float");
            coordinate.maxSliceSampleCount = uniform(32, "float");
            const unwarp = new UnwarpEpipolarNode();
            unwarp.screenSize = uniform(new Vector2(64, 64));
            const passes: PassNode[] = [endpoints, coordinate, unwarp];
            const { renderer } = makeRenderer();

            for (const node of passes) {
                // Even if a caller wires a gate, these passes ignore it.
                Object.assign(node, { hasCasters: uniform(0, "float") });
                const draws = countDraws(node);
                node.update({ renderer } as NodeFrame);
                expect(draws()).to.equal(1);
            }
        });
    });

    describe("ShadowLengthNode.setup", () => {
        it("feeds the CSM caster gate to the march and the two passes it alone needs", () => {
            const { node } = setupShadowLength(makeCsm());
            const { hasCastersNode: gate } = node.csmShadowNode as CascadedShadowMapsNode;

            expect(node.sliceUVDirectionNode.hasCasters).to.equal(gate);
            expect(node.minMaxLevelsNode.hasCasters).to.equal(gate);
            expect(node.epipolarShadowLengthNode.hasCasters).to.equal(gate);
            expect("hasCasters" in node.sliceEndpointsNode).to.equal(false);
            expect("hasCasters" in node.coordinateNode).to.equal(false);
            expect("hasCasters" in node.unwarpEpipolarNode).to.equal(false);
        });

        it("returns the chain's unwarp texture ungated", () => {
            const { node, result } = setupShadowLength(makeCsm());

            expect(result).to.equal(node.unwarpEpipolarNode.getTextureNode());
        });

        it("leaves the chain ungated for a CSM node without a caster gate", () => {
            const { node } = setupShadowLength(makeBareCsm());

            expect(node.sliceUVDirectionNode.hasCasters).to.equal(undefined);
            expect(node.minMaxLevelsNode.hasCasters).to.equal(undefined);
            expect(node.epipolarShadowLengthNode.hasCasters).to.equal(undefined);
        });
    });

    describe("CascadedShadowMapsNode.hasCastersNode", () => {
        it("is the uniform the lit materials gate on, refreshed every frame", () => {
            const csm = new CascadedShadowMapsNode(new DirectionalLight());
            const internal = csm as unknown as { m_hasCasters: { value: number } };

            expect(csm.hasCastersNode).to.equal(internal.m_hasCasters);

            const scene = new Scene();
            const frame = new NodeFrame();
            frame.scene = scene;
            const caster = new DirectionalLight(); // stands in for any caster object
            (caster as unknown as { isMesh: boolean }).isMesh = true;
            caster.castShadow = true;

            csm.updateBefore(frame);
            expect(csm.hasCastersNode.value).to.equal(0);

            scene.add(caster);
            csm.updateBefore(frame);
            expect(csm.hasCastersNode.value).to.equal(1);

            scene.remove(caster);
            csm.updateBefore(frame);
            expect(csm.hasCastersNode.value).to.equal(0);
        });
    });
});
