/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { vec4 } from "three/tsl";
import {
    BufferGeometry,
    DirectionalLight,
    Group,
    Line,
    LineBasicMaterial,
    Mesh,
    MeshBasicMaterial,
    NodeFrame,
    Object3D,
    PerspectiveCamera,
    Points,
    PointsMaterial,
    Scene,
    Sprite,
    SpriteMaterial
} from "three/webgpu";

import { CascadedShadowMapsNode, sceneHasCasters } from "../src/atmosphere/CascadedShadowMapsNode";

/**
 * Lit materials skip the sun-shadow cascade lookup while the scene holds nothing that
 * can cast: every cascade is empty then and the lookup is pure fragment cost. The gate
 * is one uniform, refreshed every frame from the scene graph.
 */

function makeCaster(): Mesh {
    const mesh = new Mesh(new BufferGeometry(), new MeshBasicMaterial());
    mesh.castShadow = true;
    return mesh;
}

function gateOf(node: CascadedShadowMapsNode): { value: number } {
    return (node as unknown as { m_hasCasters: { value: number } }).m_hasCasters;
}

describe("CascadedShadowMapsNode caster gate", () => {
    describe("sceneHasCasters", () => {
        it("is false for an empty scene", () => {
            expect(sceneHasCasters(new Scene())).to.equal(false);
        });

        it("ignores lights: a light's castShadow only switches its own shadow node on", () => {
            const scene = new Scene();
            const sun = new DirectionalLight();
            sun.castShadow = true;
            scene.add(sun);
            scene.add(sun.target);
            expect(sceneHasCasters(scene)).to.equal(false);
        });

        it("ignores non-renderable objects: cascade placeholders are plain Object3Ds with castShadow", () => {
            const scene = new Scene();
            for (let i = 0; i < 4; ++i) {
                const placeholder = new Object3D();
                placeholder.castShadow = true;
                scene.add(placeholder);
            }
            expect(sceneHasCasters(scene)).to.equal(false);
        });

        it("counts lines, points and sprites that cast, each on its own", () => {
            const line = new Line(new BufferGeometry(), new LineBasicMaterial());
            const points = new Points(new BufferGeometry(), new PointsMaterial());
            const sprite = new Sprite(new SpriteMaterial());
            for (const caster of [line, points, sprite]) {
                const scene = new Scene();
                scene.add(caster);
                expect(sceneHasCasters(scene), "without castShadow").to.equal(false);
                caster.castShadow = true;
                expect(sceneHasCasters(scene), caster.type).to.equal(true);
            }
        });

        it("is true for a visible caster", () => {
            const scene = new Scene();
            scene.add(makeCaster());
            expect(sceneHasCasters(scene)).to.equal(true);
        });

        it("is false when the caster itself is hidden", () => {
            const scene = new Scene();
            const caster = makeCaster();
            caster.visible = false;
            scene.add(caster);
            expect(sceneHasCasters(scene)).to.equal(false);
        });

        it("is false under a hidden ancestor: three never descends hidden objects", () => {
            const scene = new Scene();
            const group = new Group();
            group.visible = false;
            group.add(makeCaster());
            scene.add(group);
            expect(sceneHasCasters(scene)).to.equal(false);
        });

        it("ignores objects that only receive shadows", () => {
            const scene = new Scene();
            const receiver = makeCaster();
            receiver.castShadow = false;
            receiver.receiveShadow = true;
            scene.add(receiver);
            expect(sceneHasCasters(scene)).to.equal(false);
        });

        it("finds a caster nested in groups", () => {
            const scene = new Scene();
            const inner = new Group();
            inner.add(makeCaster());
            const outer = new Group();
            outer.add(inner);
            scene.add(outer);
            expect(sceneHasCasters(scene)).to.equal(true);
        });
    });

    describe("updateBefore", () => {
        function run(scene: Scene | null): { value: number } {
            const node = new CascadedShadowMapsNode(new DirectionalLight());
            const frame = new NodeFrame();
            if (scene != null) {
                frame.scene = scene;
            }
            node.updateBefore(frame);
            return gateOf(node);
        }

        it("opens the gate for a scene that holds a caster", () => {
            const scene = new Scene();
            scene.add(makeCaster());
            expect(run(scene).value).to.equal(1);
        });

        it("closes the gate for a scene whose only casters are lights and placeholders", () => {
            const scene = new Scene();
            const sun = new DirectionalLight();
            sun.castShadow = true;
            scene.add(sun);
            const placeholder = new Object3D();
            placeholder.castShadow = true;
            scene.add(placeholder);
            expect(run(scene).value).to.equal(0);
        });

        it("closes the gate when the frame has no scene", () => {
            expect(run(null).value).to.equal(0);
        });

        it("follows the scene from frame to frame", () => {
            const node = new CascadedShadowMapsNode(new DirectionalLight());
            const scene = new Scene();
            const caster = makeCaster();
            const frame = new NodeFrame();
            frame.scene = scene;

            node.updateBefore(frame);
            expect(gateOf(node).value).to.equal(0);

            scene.add(caster);
            node.updateBefore(frame);
            expect(gateOf(node).value).to.equal(1);

            scene.remove(caster);
            node.updateBefore(frame);
            expect(gateOf(node).value).to.equal(0);
        });
    });

    describe("setup", () => {
        it("wraps the cascade lookup in a gate on the caster uniform", () => {
            const node = new CascadedShadowMapsNode(new DirectionalLight());
            // An initialized camera keeps setup() from running _init() (needs a builder).
            node.camera = new PerspectiveCamera();
            const lookup = vec4(0.25);
            const internal = node as unknown as { _setupStandard: () => typeof lookup };
            internal._setupStandard = () => lookup;

            const gated = node.setup({}) as unknown as {
                type?: string;
                condNode?: { op?: string; aNode?: unknown };
                ifNode?: unknown;
                elseNode?: unknown;
            };

            // casters > 0 ? lookup : lit — the cascade lookup sits in the gated branch
            // and the condition reads the caster uniform in the opening direction.
            expect(gated.type).to.equal("ConditionalNode");
            expect(gated.ifNode).to.equal(lookup);
            expect(gated.elseNode).to.not.equal(undefined);
            expect(gated.condNode?.op).to.equal(">");
            expect(gated.condNode?.aNode).to.equal(gateOf(node));
        });
    });
});
