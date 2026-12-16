/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Table-driven tests for the VSM shadow-caster collector (P3-0, CPU-only).
 *
 * Runs in the default karma launcher (ChromeHeadless, no WebGPU): nothing here renders.
 * Covers the collection rules shared with the T2a depth pre-pass (castShadow flag,
 * visible chain, depthWrite/visible material policy, per-group material-array split),
 * the RTE large-coordinate precision contract and the pooling/reuse contract.
 */

import { expect } from "chai";
import {
    BoxGeometry,
    BufferGeometry,
    Group,
    InstancedMesh,
    Line,
    Matrix4,
    Mesh,
    MeshBasicNodeMaterial,
    PerspectiveCamera,
    Points,
    Scene,
    Sprite,
    SpriteMaterial
} from "three/webgpu";

import {
    type IVsmShadowCaster,
    collectShadowCasters,
    resetShadowCasters
} from "../src/composing/vsm/VirtualShadowMapCasterCollect";

interface ICaseContext {
    scene: Scene;
    camera: PerspectiveCamera;
    extras: Record<string, unknown>;
}

interface ICollectCase {
    name: string;
    setup(): ICaseContext;
    verify(result: IVsmShadowCaster[], context: ICaseContext): void;
}

function makeCamera(x = 0, y = 0, z = 5): PerspectiveCamera {
    const camera = new PerspectiveCamera(60, 1, 0.1, 1000);
    camera.position.set(x, y, z);
    return camera;
}

function shadowMaterial(): MeshBasicNodeMaterial {
    return new MeshBasicNodeMaterial();
}

function addShadowMesh(
    parent: Scene | Group,
    material: MeshBasicNodeMaterial = shadowMaterial()
): Mesh {
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), material);
    mesh.castShadow = true;
    parent.add(mesh);
    return mesh;
}

const CASES: ICollectCase[] = [
    {
        name: "bounds an InstancedMesh by the union of its active instances",
        setup: () => {
            const scene = new Scene();
            const geometry = new BoxGeometry(1, 1, 1);
            const material = shadowMaterial();
            const instances = new InstancedMesh(geometry, material, 3);
            instances.castShadow = true;
            const matrix = new Matrix4();
            for (let i = 0; i < 3; ++i) {
                matrix.makeTranslation(i === 0 ? 0 : i === 1 ? 10 : -10, 0, 0);
                instances.setMatrixAt(i, matrix);
            }
            instances.instanceMatrix.needsUpdate = true;
            scene.add(instances);
            return { scene, camera: makeCamera(0, 0, 0), extras: { instances } };
        },
        verify: result => {
            expect(result).to.have.lengthOf(1);
            // The geometry sphere alone would be a 1×1×1 box at the origin; the caster must
            // cover every instance (x = -10..10) or HZB culling would drop the whole mesh on
            // levels where the origin box is occluded.
            expect(result[0].worldSphere.center.x).to.be.closeTo(0, 1e-6);
            expect(result[0].worldSphere.center.y).to.be.closeTo(0, 1e-6);
            expect(result[0].worldSphere.center.z).to.be.closeTo(0, 1e-6);
            expect(result[0].worldSphere.radius).to.be.closeTo(10 + Math.sqrt(3) / 2, 1e-6);
        }
    },
    {
        name: "skips an InstancedMesh with count=0",
        setup: () => {
            const scene = new Scene();
            const instances = new InstancedMesh(new BoxGeometry(1, 1, 1), shadowMaterial(), 3);
            instances.castShadow = true;
            instances.count = 0;
            scene.add(instances);
            return { scene, camera: makeCamera(), extras: {} };
        },
        verify: result => {
            expect(result).to.have.lengthOf(0);
        }
    },
    {
        name: "collects a plain castShadow Mesh with its camera-relative world sphere",
        setup: () => {
            const scene = new Scene();
            const mesh = addShadowMesh(scene);
            mesh.position.set(1, 2, 3);
            return { scene, camera: makeCamera(0, 0, 5), extras: { mesh } };
        },
        verify: result => {
            expect(result).to.have.lengthOf(1);
            expect(result[0].object).to.be.instanceOf(Mesh);
            expect(result[0].geometry).to.be.instanceOf(BufferGeometry);
            expect(result[0].materials).to.have.lengthOf(1);
            expect(result[0].worldSphere.center.x).to.be.closeTo(1, 1e-9);
            expect(result[0].worldSphere.center.y).to.be.closeTo(2, 1e-9);
            expect(result[0].worldSphere.center.z).to.be.closeTo(-2, 1e-9); // 3 - 5
            expect(result[0].worldSphere.radius).to.be.closeTo(Math.sqrt(3) / 2, 1e-9);
        }
    },
    {
        name: "skips castShadow=false",
        setup: () => {
            const scene = new Scene();
            const mesh = addShadowMesh(scene);
            mesh.castShadow = false;
            return { scene, camera: makeCamera(), extras: {} };
        },
        verify: result => {
            expect(result).to.have.lengthOf(0);
        }
    },
    {
        name: "skips Line, Points and Sprite even with castShadow=true",
        setup: () => {
            const scene = new Scene();
            const geometry = new BufferGeometry();
            const material = shadowMaterial();
            const line = new Line(geometry, material);
            line.castShadow = true;
            const points = new Points(geometry, material);
            points.castShadow = true;
            // three's type pins Sprite.castShadow to literal false (sprites never cast in
            // the renderer); the runtime flag is still settable, and the collector must
            // skip sprites via the instanceof rule, not via the flag value.
            const sprite = new Sprite(new SpriteMaterial());
            (sprite as unknown as { castShadow: boolean }).castShadow = true;
            scene.add(line, points, sprite);
            return { scene, camera: makeCamera(), extras: {} };
        },
        verify: result => {
            expect(result).to.have.lengthOf(0);
        }
    },
    {
        name: "skips a material with depthWrite=false",
        setup: () => {
            const scene = new Scene();
            const material = shadowMaterial();
            material.depthWrite = false;
            addShadowMesh(scene, material);
            return { scene, camera: makeCamera(), extras: {} };
        },
        verify: result => {
            expect(result).to.have.lengthOf(0);
        }
    },
    {
        name: "collects a transparent material that writes depth (T2a lesson)",
        setup: () => {
            const scene = new Scene();
            const material = shadowMaterial();
            material.transparent = true;
            material.depthWrite = true;
            addShadowMesh(scene, material);
            return { scene, camera: makeCamera(), extras: {} };
        },
        verify: result => {
            expect(result).to.have.lengthOf(1);
        }
    },
    {
        name: "skips a material with visible=false",
        setup: () => {
            const scene = new Scene();
            const material = shadowMaterial();
            material.visible = false;
            addShadowMesh(scene, material);
            return { scene, camera: makeCamera(), extras: {} };
        },
        verify: result => {
            expect(result).to.have.lengthOf(0);
        }
    },
    {
        name: "splits a material array into one entry per group",
        setup: () => {
            const scene = new Scene();
            const geometry = new BoxGeometry(1, 1, 1);
            geometry.clearGroups();
            geometry.addGroup(0, 6, 0);
            geometry.addGroup(6, 30, 1);
            const materials = [shadowMaterial(), shadowMaterial()];
            const mesh = new Mesh(geometry, materials);
            mesh.castShadow = true;
            scene.add(mesh);
            return { scene, camera: makeCamera(), extras: { mesh, materials } };
        },
        verify: (result, context) => {
            expect(result).to.have.lengthOf(2);
            expect(result[0].object).to.equal(context.extras.mesh);
            expect(result[1].object).to.equal(context.extras.mesh);
            expect(result[0].materials).to.have.lengthOf(1);
            expect(result[1].materials).to.have.lengthOf(1);
            expect(result[0].materials[0]).to.not.equal(result[1].materials[0]);
        }
    },
    {
        name: "keeps only the groups whose material writes depth",
        setup: () => {
            const scene = new Scene();
            const geometry = new BoxGeometry(1, 1, 1);
            geometry.clearGroups();
            geometry.addGroup(0, 6, 0);
            geometry.addGroup(6, 30, 1);
            const dropMaterial = shadowMaterial();
            dropMaterial.depthWrite = false;
            const keepMaterial = shadowMaterial();
            const mesh = new Mesh(geometry, [dropMaterial, keepMaterial]);
            mesh.castShadow = true;
            scene.add(mesh);
            return { scene, camera: makeCamera(), extras: { keepMaterial } };
        },
        verify: (result, context) => {
            expect(result).to.have.lengthOf(1);
            expect(result[0].materials[0]).to.equal(context.extras.keepMaterial);
        }
    },
    {
        name: "skips a subtree whose parent has visible=false",
        setup: () => {
            const scene = new Scene();
            const group = new Group();
            group.visible = false;
            addShadowMesh(group);
            scene.add(group);
            return { scene, camera: makeCamera(), extras: {} };
        },
        verify: result => {
            expect(result).to.have.lengthOf(0);
        }
    },
    {
        name: "skips attribute-less geometry (empty bounding sphere, radius < 0)",
        setup: () => {
            const scene = new Scene();
            const geometry = new BufferGeometry(); // computeBoundingSphere -> radius -1
            const material = shadowMaterial();
            const mesh = new Mesh(geometry, material);
            mesh.castShadow = true;
            scene.add(mesh);
            return { scene, camera: makeCamera(), extras: {} };
        },
        verify: result => {
            expect(result).to.have.lengthOf(0);
        }
    },
    {
        name: "skips a material array without groups (three renders nothing)",
        setup: () => {
            const scene = new Scene();
            const geometry = new BoxGeometry(1, 1, 1);
            geometry.clearGroups();
            const mesh = new Mesh(geometry, [shadowMaterial(), shadowMaterial()]);
            mesh.castShadow = true;
            scene.add(mesh);
            return { scene, camera: makeCamera(), extras: {} };
        },
        verify: result => {
            expect(result).to.have.lengthOf(0);
        }
    },
    {
        name: "RTE large coordinates: sphere center stays camera-relative and fround-exact",
        setup: () => {
            const scene = new Scene();
            const root = new Group();
            root.position.set(5000000, 0, 0);
            const mesh = addShadowMesh(root);
            mesh.position.set(0.625, 0, 0);
            scene.add(root);
            return { scene, camera: makeCamera(5000000.5, 0, 0), extras: { mesh } };
        },
        verify: result => {
            expect(result).to.have.lengthOf(1);
            const center = result[0].worldSphere.center;
            // 5,000,000.625 - 5,000,000.5 = 0.125 exactly: the camera subtraction runs in
            // float64 BEFORE any float32 rounding, so fround loses nothing here. An
            // implementation that frounded the world coordinates first would collapse to
            // fround(5000000.625) = 5000000.5 (float32 spacing is ~0.5 m at 5e6) and
            // produce 0 instead of 0.125.
            expect(center.x).to.equal(0.125);
            expect(Math.fround(center.x)).to.equal(0.125);
            expect(center.y).to.equal(0);
            expect(center.z).to.equal(0);
            expect(result[0].worldSphere.radius).to.be.closeTo(Math.sqrt(3) / 2, 1e-9);
        }
    },
    {
        name: "empty scene yields no entries",
        setup: () => ({ scene: new Scene(), camera: makeCamera(), extras: {} }),
        verify: result => {
            expect(result).to.have.lengthOf(0);
        }
    },
    {
        name: "repeated collect + reset reuse the same array and pooled entries",
        setup: () => {
            const scene = new Scene();
            addShadowMesh(scene);
            addShadowMesh(scene);
            return { scene, camera: makeCamera(), extras: {} };
        },
        verify: (result, context) => {
            const first = result;
            const firstEntries = [...first];
            const second = collectShadowCasters(context.scene, context.camera);
            expect(second).to.equal(first); // array identity is stable across frames
            expect(second).to.have.lengthOf(2);
            // Entries come back from the pool (order may be reversed by the pop order).
            expect(second).to.include(firstEntries[0]);
            expect(second).to.include(firstEntries[1]);
            resetShadowCasters();
            expect(first).to.have.lengthOf(0); // reset empties the shared array
            const third = collectShadowCasters(context.scene, context.camera);
            expect(third).to.equal(first);
            expect(third).to.have.lengthOf(2);
            expect(third).to.include(firstEntries[0]);
        }
    }
];

describe("VirtualShadowMapCasterCollect", () => {
    beforeEach(() => {
        resetShadowCasters();
    });

    for (const testCase of CASES) {
        it(testCase.name, () => {
            const context = testCase.setup();
            context.scene.updateMatrixWorld(true);
            context.camera.updateMatrixWorld(true);
            const result = collectShadowCasters(context.scene, context.camera);
            testCase.verify(result, context);
        });
    }

    it("collect over a 200-object scene stays far below a frame budget", () => {
        const scene = new Scene();
        const geometry = new BoxGeometry(1, 1, 1);
        const material = shadowMaterial();
        for (let i = 0; i < 200; i++) {
            const mesh = new Mesh(geometry, material);
            mesh.castShadow = true;
            mesh.position.set(i % 16, (i >> 4) % 12, 0);
            scene.add(mesh);
        }
        const camera = makeCamera(8, 6, 10);
        scene.updateMatrixWorld(true);
        camera.updateMatrixWorld(true);
        collectShadowCasters(scene, camera); // warm-up (bounding spheres computed once)
        const iterations = 50;
        const start = performance.now();
        for (let i = 0; i < iterations; i++) collectShadowCasters(scene, camera);
        const perCollectMs = (performance.now() - start) / iterations;
        expect(collectShadowCasters(scene, camera)).to.have.lengthOf(200);
        expect(perCollectMs).to.be.lessThan(5);
        // The console gate is a lint rule, not a runtime one: this suite reports its
        // measurement through the karma terminal on purpose.
        // eslint-disable-next-line no-console
        console.log(
            `[caster-collect] 200 objects: ${perCollectMs.toFixed(3)} ms/collect ` +
                `(~${((perCollectMs / 200) * 1e3).toFixed(2)} ns/object; 10k objects ~` +
                `${((perCollectMs / 200) * 10000).toFixed(1)} ms linear extrapolation)`
        );
    });
});
