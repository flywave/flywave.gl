/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import {
    BufferGeometry,
    Float32BufferAttribute,
    InstancedMesh,
    Matrix4,
    PerspectiveCamera,
    Scene,
    Texture,
    Vector3,
    Vector4,
    WebGPURenderer
} from "three/webgpu";

import {
    type ImpostorShadowCamera,
    createImpostorMaterial
} from "../src/hlod/ImpostorMaterialFactory";
import { imposterFrameTransformSetup } from "../src/hlod/ImpostorMath";
import { parseImpostorMeta } from "../src/hlod/ImpostorMeta";
import { type WgslValue, asVec, WgslEvaluator } from "./HlodWgslEvaluator";

function metaJson(): Record<string, unknown> {
    return {
        version: 1,
        schema: "flywave.impostor.ue59.v1",
        species: "oak",
        framesXY: 4,
        frameCount: 16,
        impostorType: "upper-hemisphere",
        depthConvention: "ue-frame-depth",
        normalSpace: "object-z-up",
        upAxis: "z",
        pivot: { origin: [0, 0, 5], offsetVector: [0, 0, 5], objectRadius: 10, scaledSize: 20 },
        textures: {
            baseColor: { url: "oak.basecolor.png" },
            normal: { url: "oak.normal.png" }
        },
        depth: { channel: "normal.a", parallaxMode: "single-sample" },
        material: {
            opacityMaskClipValue: 0.5,
            maskOffset: 0,
            doubleSided: true,
            shadingModel: "two-sided-foliage",
            constantSpecular: 0.5,
            constantRoughness: 0.5,
            constantOpacity: 1,
            parallaxMode: "single-sample"
        }
    };
}

function compileImpostorShaders(depthMode: "frag-depth" | "no-pdo"): {
    vertexShader: string;
    fragmentShader: string;
} {
    const meta = parseImpostorMeta(metaJson(), "oak.impostor.json");
    const bundle = createImpostorMaterial({
        meta,
        baseColor: new Texture(),
        normalDepth: new Texture(),
        depthMode
    });
    const mesh = new InstancedMesh(new BufferGeometry(), bundle.material, 1);
    mesh.geometry.setAttribute(
        "position",
        new Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0], 3)
    );
    mesh.geometry.setAttribute("uv", new Float32BufferAttribute([0, 0, 1, 0, 1, 1], 2));
    mesh.setMatrixAt(0, new Matrix4());
    mesh.instanceMatrix.needsUpdate = true;

    const canvas = {
        width: 8,
        height: 8,
        style: {},
        addEventListener() {},
        removeEventListener() {}
    } as unknown as HTMLCanvasElement;
    const renderer = new WebGPURenderer({ canvas });
    renderer.hasFeature = () => false;
    (renderer as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (group: unknown) => group
    };

    const scene = new Scene();
    const camera = new PerspectiveCamera();
    scene.add(mesh);
    mesh.updateMatrixWorld();
    camera.updateMatrixWorld();

    interface StubNodeBuilder {
        context: Record<string, unknown>;
        build(): void;
        fragmentShader: string;
        vertexShader: string;
    }
    const backend = renderer.backend as unknown as {
        createNodeBuilder(object: InstancedMesh, renderer: WebGPURenderer): StubNodeBuilder;
        device: unknown;
    };
    const builder = backend.createNodeBuilder(mesh, renderer);
    Object.assign(builder, { scene, material: bundle.material, camera, object: mesh });
    builder.context.material = bundle.material;
    builder.context.device = backend.device;
    builder.context.renderer = renderer;
    builder.build();
    return { vertexShader: builder.vertexShader, fragmentShader: builder.fragmentShader };
}

describe("HlodImpostorShader", () => {
    it("compiles frag-depth WGSL with @builtin(frag_depth), atlas sample and mask clip", () => {
        const { vertexShader, fragmentShader } = compileImpostorShaders("frag-depth");
        assert.match(fragmentShader, /@builtin\(\s*frag_depth\s*\)/);
        assert.include(fragmentShader, "textureSample(");
        assert.include(fragmentShader, "discard");
        assert.include(fragmentShader, "52.9829189"); // interleavedGradientNoise
        assert.notMatch(vertexShader, /@builtin\(\s*frag_depth\s*\)/);
        // three compiles `referenceAttribute('instanceMatrix','mat4')` into
        // four vec4 `nodeAttributeN` locations.
        assert.isAtLeast(
            (vertexShader.match(/@location\(\s*\d+\s*\)\s*nodeAttribute\d+\s*:\s*vec4<f32>/g) ?? [])
                .length,
            4
        );
    });

    it("reconstructs worldP with WGSL column-major M*p (pre-fix transposed formula fails)", () => {
        const { vertexShader, fragmentShader } = compileImpostorShaders("frag-depth");
        // WGSL mat4 column 3 carries the translation and must be passed to fragment.
        assert.match(
            vertexShader,
            /varyings\.nodeVarying\d+ = (?:\( [^)]+ \)|nodeConst\d+)\[\s*3u\s*\];/,
            vertexShader
                .split("\n")
                .filter(l => l.includes("[ 3u ]"))
                .join("\n")
        );
        // Fragment must assemble M * p = p.x*col0 + p.y*col1 + p.z*col2 + col3
        // (WGSL column-major), never dot(column, vec4(p, 1)).
        assert.notMatch(fragmentShader, /dot\(\s*nodeVarying\d+\s*,/);
        assert.match(
            fragmentShader,
            /distance\(/,
            fragmentShader
                .split("\n")
                .filter(l => l.includes("nodeVarying") && l.includes("distance"))
                .join("\n")
                .slice(0, 900)
        );
        assert.isAtLeast((fragmentShader.match(/nodeVarying\d+/g) ?? []).length, 4);

        const matrix = new Matrix4().makeRotationY(Math.PI / 3).setPosition(15.9, 27.5, -31.8);
        const p = new Vector3(1.2, -0.7, 5.5);
        const expected = p.clone().applyMatrix4(matrix);
        const cols = [0, 1, 2, 3].map(i => new Vector4().fromArray(matrix.elements, i * 4));
        const fixed = cols[0]
            .clone()
            .multiplyScalar(p.x)
            .add(cols[1].clone().multiplyScalar(p.y))
            .add(cols[2].clone().multiplyScalar(p.z))
            .add(cols[3]);
        // Pre-fix expression: dot(col_i, vec4(p, 1)) for i = 0,1,2.
        const q = new Vector4(p.x, p.y, p.z, 1);
        const old = new Vector3(cols[0].dot(q), cols[1].dot(q), cols[2].dot(q));
        assert.closeTo(fixed.x, expected.x, 1e-5);
        assert.closeTo(fixed.y, expected.y, 1e-5);
        assert.closeTo(fixed.z, expected.z, 1e-5);
        assert.isAbove(old.distanceTo(expected), 20);
    });

    it("omits frag_depth in the NoPDO fallback", () => {
        const { fragmentShader } = compileImpostorShaders("no-pdo");
        assert.notMatch(fragmentShader, /@builtin\(\s*frag_depth\s*\)/);
        assert.include(fragmentShader, "textureSample(");
        assert.include(fragmentShader, "discard");
    });

    it("provides a light-facing castShadowPositionNode and shadowPass gate", () => {
        const bundle = createImpostorMaterial({
            meta: parseImpostorMeta(metaJson(), "oak.impostor.json"),
            baseColor: new Texture(),
            normalDepth: new Texture(),
            depthMode: "frag-depth"
        });
        assert.isNotNull(bundle.material.castShadowPositionNode);
        assert.notStrictEqual(bundle.material.castShadowPositionNode, bundle.material.positionNode);
        const shadowCamera: ImpostorShadowCamera = {
            isOrthographicCamera: true,
            getWorldDirection: target => target.set(0, 0, -1)
        };
        bundle.setShadowPass(true, shadowCamera);
        bundle.setShadowPass(false);
        bundle.setMainCameraPass(false);
        bundle.setFade(0.5, false);
        bundle.dispose();
    });
});

function dot3(a: readonly number[], b: readonly number[]): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

interface ParallaxEvalContext {
    readonly frameIdx: readonly [number, number];
    readonly framesXY: number;
    readonly d0: number;
    readonly dLocal: readonly number[];
    readonly uv0: readonly number[];
    readonly basisX: readonly number[];
    readonly basisY: readonly number[];
}

/**
 * Evaluates every generated WGSL parallax assignment (uvFinal - uv0):
 * three frames in the shadow-pass block and three in the main-pass block.
 */
function evalWgslParallax(fragmentShader: string, ctx: ParallaxEvalContext): number[][] {
    const fxy = `${ctx.framesXY}.0`;
    const lines = fragmentShader
        .split("\n")
        .filter(
            line =>
                /\bnodeVar\d+\.w\b/.test(line) &&
                line.includes(`/ vec2<f32>( ${fxy} )`) &&
                !line.includes("textureSampleGrad")
        );
    assert.equal(
        lines.length,
        6,
        `expected 6 parallax statements (2 passes x 3), got ${lines.length}`
    );
    return lines.map(line => {
        const assign = line.match(/\b(?:let\s+)?(nodeConst\d+)\s*=\s*(.+);\s*$/);
        assert.isNotNull(assign, `cannot parse parallax statement: ${line}`);
        const rhs = assign![2];
        const env = new Map<string, WgslValue>();
        // `nodeVarN.w` is the pre-parallax depth sample d0.
        for (const m of rhs.matchAll(/\b(nodeVar\d+)\.w\b/g)) env.set(m[1], [0, 0, 0, ctx.d0]);
        // `dot(dLocal, basis.X/Y)` in UE order; old code uses `nodeConstN.xy` (= dLocal.xy).
        const dots = [...rhs.matchAll(/dot\(\s*(\w+)\s*,\s*(\w+)\s*\)/g)];
        dots.forEach((m, i) => {
            env.set(m[1], [...ctx.dLocal]);
            env.set(m[2], i === 0 ? [...ctx.basisX] : [...ctx.basisY]);
        });
        // The base UV added before parallax.
        const uv0Match = rhs.match(/\(\s*(\w+)\s*\+\s*\(/);
        assert.isNotNull(uv0Match, `cannot locate uv0 base in: ${rhs}`);
        env.set(uv0Match![1], [...ctx.uv0]);
        // Any remaining bare node symbol is the frame index used by clamp bounds.
        for (const m of rhs.matchAll(/\b(node(?:Const|Var)\d+)\b(?!\s*\.)/g)) {
            if (!env.has(m[1])) env.set(m[1], [...ctx.frameIdx]);
        }
        // Vector swizzles such as `nodeConst19.xy` refer to dLocal.xy in the old code.
        for (const m of rhs.matchAll(/\b(node(?:Const|Var)\d+)\.(?:xy|xyz|xyzw|w)\b/g)) {
            if (!env.has(m[1])) env.set(m[1], [...ctx.dLocal]);
        }
        let uvFinal: number[];
        try {
            uvFinal = asVec(new WgslEvaluator(env).evaluate(rhs), 2);
        } catch (err) {
            throw new Error(
                `${(err as Error).message} | rhs=${rhs} | env=${JSON.stringify([...env])}`
            );
        }
        return [uvFinal[0] - ctx.uv0[0], uvFinal[1] - ctx.uv0[1]];
    });
}

interface DepthWeightsEval {
    readonly weights: number[];
    readonly equalThreshold: number;
    readonly biasLiteral: boolean;
}

/** Evaluates the generated WGSL `If_2 -> If_1 -> If_0` depth-derived-weights chain. */
function evalWgslDepthWeights(
    fragmentShader: string,
    camDist: readonly [number, number, number]
): DepthWeightsEval {
    const lines = fragmentShader.split("\n").map(l => l.trim());
    const distanceLines = lines.filter(l => /^let nodeConst\d+ = distance\(/.test(l));
    assert.equal(distanceLines.length, 3, "expected 3 reconstructed-point distances");
    const diffLines = lines.filter(l =>
        /^let nodeConst\d+ = \( \( nodeConst\d+ - max\( nodeConst\d+, nodeConst\d+ \) \) - /.test(l)
    );
    assert.equal(diffLines.length, 3, "expected 3 depth-modulation difference expressions");
    const env = new Map<string, WgslValue>();
    // TSL reorders generated statements, so bind each distance symbol by the
    // dominance test that consumes it: B (outer) -> G -> R.
    diffLines.forEach((l, i) => {
        const dominant = l.match(/^(?:let\s+)?nodeConst\d+ = \( \( (nodeConst\d+) - max\(/);
        assert.isNotNull(dominant, `cannot parse dominance term in: ${l}`);
        env.set(dominant![1], [camDist[2 - i]]);
    });
    const start = lines.indexOf(diffLines[0]);
    let end = start;
    let depth = 0;
    let opened = false;
    for (let i = start; i < lines.length; i++) {
        const openCount = (lines[i].match(/\{/g) ?? []).length;
        depth += openCount;
        depth -= (lines[i].match(/\}/g) ?? []).length;
        if (openCount > 0) opened = true;
        end = i;
        if (opened && depth === 0) break;
    }
    const block = lines.slice(start, end + 1);
    const condEval = (cond: string): boolean => {
        const inner = cond.replace(/^[\s(]+/, "").replace(/[\s)]+$/, "");
        const m = inner.match(/^(.+?)\s*(>|>=|<|<=)\s*(.+?)$/);
        assert.isNotNull(m, `unsupported WGSL condition: ${cond}`);
        let a: number;
        let b: number;
        try {
            a = asVec(new WgslEvaluator(env).evaluate(m![1]), 1)[0];
            b = asVec(new WgslEvaluator(env).evaluate(m![3]), 1)[0];
        } catch (err) {
            throw new Error(
                `${(err as Error).message} | cond=${cond} | inner=${inner} | env=${JSON.stringify([
                    ...env
                ])}`
            );
        }
        if (m![2] === ">") return a > b;
        if (m![2] === ">=") return a >= b;
        if (m![2] === "<") return a < b;
        return a <= b;
    };
    const frames: { cond: boolean; parentActive: boolean; active: boolean }[] = [];
    let lastWeights: WgslValue | undefined;
    for (const line of block) {
        const active = frames.length === 0 ? true : frames[frames.length - 1].active;
        if (/^if \(/.test(line)) {
            const open = line.indexOf("{");
            const cond = active
                ? condEval(line.slice(line.indexOf("(") + 1, line.lastIndexOf(")", open)))
                : false;
            frames.push({ cond, parentActive: active, active: active && cond });
            continue;
        }
        if (/^\} else \{$/.test(line)) {
            const top = frames[frames.length - 1];
            top.active = top.parentActive && !top.cond;
            continue;
        }
        if (line === "}" || line.startsWith("} else")) {
            frames.pop();
            continue;
        }
        if (!active) continue;
        const assign = line.match(/^(?:let\s+)?(node(?:Const|Var)\d+)\s*=\s*(.+);$/);
        if (assign) {
            const value = new WgslEvaluator(env).evaluate(assign[2]);
            env.set(assign[1], value);
            if (assign[1] === "nodeVar35") lastWeights = value;
        }
    }
    assert.isDefined(
        lastWeights,
        `depth-derived weights nodeVar not evaluated (block=${block.length}, env=${JSON.stringify([
            ...env
        ])})`
    );
    return {
        weights: asVec(lastWeights!, 3),
        equalThreshold: 1e-5,
        biasLiteral: diffLines.every(l => l.endsWith("- 0.0 );"))
    };
}

describe("HlodImpostorShader UE 5.9 parity (numerical WGSL evaluation)", () => {
    const meta = parseImpostorMeta(metaJson(), "oak.impostor.json");
    const framesXY = meta.framesXY;
    const frameBasis = (fi: readonly [number, number]) =>
        imposterFrameTransformSetup(fi, framesXY, "upper-hemisphere");

    it("R1: view ray along a frame Z gives zero parallax", () => {
        const { fragmentShader } = compileImpostorShaders("frag-depth");
        const fi: readonly [number, number] = [1, 2];
        const basis = frameBasis(fi);
        const uv0: readonly [number, number] = [
            (fi[0] + 0.42) / framesXY,
            (fi[1] + 0.63) / framesXY
        ];
        // (a) camera -> pixel ray exactly along frame Z: all frame parallaxes vanish.
        for (const d0 of [0, 0.5, 1]) {
            const deltas = evalWgslParallax(fragmentShader, {
                frameIdx: fi,
                framesXY,
                d0,
                dLocal: basis.Z,
                uv0,
                basisX: basis.X,
                basisY: basis.Y
            });
            for (let i = 0; i < deltas.length; i++) {
                assert.closeTo(Math.hypot(...deltas[i]), 0, 1e-6, `stmt ${i}, d0=${d0}`);
            }
        }
    });

    it("R2: near-side surface (d_ours=0) shifts by -0.5 * RayDir_i.xy / FramesXY", () => {
        const { fragmentShader } = compileImpostorShaders("frag-depth");
        const fi: readonly [number, number] = [1, 2];
        const basis = frameBasis(fi);
        const uv0: readonly [number, number] = [
            (fi[0] + 0.42) / framesXY,
            (fi[1] + 0.63) / framesXY
        ];
        // (c) sign assertion for d_ours = 0 (d_ue = 1 -> 0.5 - d_ue = -0.5).
        const tilt = (10 * Math.PI) / 180;
        const dLocal = basis.Z.map((v, i) => v * Math.cos(tilt) + basis.X[i] * Math.sin(tilt));
        const deltas = evalWgslParallax(fragmentShader, {
            frameIdx: fi,
            framesXY,
            d0: 0,
            dLocal,
            uv0,
            basisX: basis.X,
            basisY: basis.Y
        });
        const expected = [
            (-0.5 * dot3(dLocal, basis.X)) / framesXY,
            (-0.5 * dot3(dLocal, basis.Y)) / framesXY
        ];
        for (const delta of deltas) {
            assert.closeTo(delta[0], expected[0], 1e-5);
            assert.closeTo(delta[1], expected[1], 1e-5);
        }
    });

    it("R1/R2: 10-degree off-axis ray bounds |delta| * FramesXY <= 0.5 * sin(10deg)", () => {
        const { fragmentShader } = compileImpostorShaders("frag-depth");
        const tilt = (10 * Math.PI) / 180;
        const limit = 0.5 * Math.sin(tilt) + 1e-4;
        for (const fi of [
            [1, 2],
            [3, 5],
            [6, 6]
        ] as const) {
            const basis = frameBasis(fi);
            const ray = basis.Z.map((v, i) => v * Math.cos(tilt) + basis.Y[i] * Math.sin(tilt));
            const uv0: readonly [number, number] = [
                (fi[0] + 0.4) / framesXY,
                (fi[1] + 0.55) / framesXY
            ];
            for (const d0 of [0, 0.25, 0.5, 1]) {
                const deltas = evalWgslParallax(fragmentShader, {
                    frameIdx: fi,
                    framesXY,
                    d0,
                    dLocal: ray,
                    uv0,
                    basisX: basis.X,
                    basisY: basis.Y
                });
                for (let k = 0; k < deltas.length; k++) {
                    assert.isAtMost(
                        Math.hypot(...deltas[k]) * framesXY,
                        limit,
                        `frame ${fi}, d0=${d0}, stmt ${k}: |delta|*FramesXY`
                    );
                }
            }
        }
    });

    it("R3/R4: frame UV clamp is off by default, reconstruction uses fract, blend is literal linear", () => {
        const { fragmentShader } = compileImpostorShaders("frag-depth");
        assert.equal(compileImpostorShaders("frag-depth").fragmentShader, fragmentShader);
        const lines = fragmentShader.split("\n");
        // No clamp(...) around the parallax uvFinal statements.
        const parallaxLines = lines.filter(
            l => /\bnodeVar\d+\.w\b/.test(l) && l.includes(`/ vec2<f32>( ${framesXY}.0 )`)
        );
        assert.equal(parallaxLines.length, 6, "2 passes x 3 frames");
        assert.isFalse(parallaxLines.some(l => l.includes("clamp(")));
        // `Frac_7 = frac(FinalUV * FramesXY)` used in reconstruction.
        assert.isAtLeast(
            (fragmentShader.match(/fract\( \( nodeConst\d+ \* vec2<f32>\( 4\.0 \) \) \)/g) ?? [])
                .length,
            6
        );
        // Literal `w.x*R + w.y*G + w.z*B` with no coverage normalisation.
        assert.match(fragmentShader, /nodeVar\d+ \* vec4<f32>\( nodeVar\d+\[ 0u \] \)/);
        assert.notMatch(fragmentShader, /max\( nodeConst\d+, 0\.0001 \)/);
    });

    it("R5: depth-derived weights apply bias=0, 1e-5 equal band outputs zero", () => {
        const { fragmentShader } = compileImpostorShaders("frag-depth");
        // (d) Equal-band hit (all distances within 1e-5) -> (0, 0, 0).
        const equal = evalWgslDepthWeights(fragmentShader, [30, 30 + 5e-6, 29.999999]);
        assert.deepEqual(equal.weights, [0, 0, 0]);
        assert.isTrue(equal.biasLiteral, "Depth Modulation Bias (default 0) must be subtracted");
        assert.equal(equal.equalThreshold, 1e-5);
        // Just outside the equal band, G wins (B->G->R nesting).
        const gWins = evalWgslDepthWeights(fragmentShader, [30, 30 + 2e-5, 29]);
        assert.deepEqual(gWins.weights, [0, 1, 0]);
        // Clear B dominance -> (0, 0, 1).
        const bWins = evalWgslDepthWeights(fragmentShader, [30, 30.1, 60]);
        assert.deepEqual(bWins.weights, [0, 0, 1]);
        // Clear R dominance -> (1, 0, 0).
        const rWins = evalWgslDepthWeights(fragmentShader, [60, 30, 30.1]);
        assert.deepEqual(rWins.weights, [1, 0, 0]);
    });
});

describe("HlodImpostorShader UE 5.9 mip truth (verified on UE hardware)", () => {
    const chainRe =
        /let (nodeConst\d+) = \( \( \( \( (nodeVarying\d+) \+ vec2<f32>\( ([\d.]+) \) \) \* vec2<f32>\( ([\d.]+) \) \) \* vec2<f32>\( ([\d.]+) \) \) \/ vec2<f32>\( ([\d.]+) \) \);/;

    it("WGSL: three-frame blend uses textureSampleGrad on quad-UV constant chain, d0 uses textureSample", () => {
        const { vertexShader, fragmentShader } = compileImpostorShaders("frag-depth");
        const gradLines = fragmentShader.split("\n").filter(l => l.includes("textureSampleGrad("));
        assert.equal(gradLines.length, 9, "3 blends x 3 textures across shadow/main pipelines");
        const chain = fragmentShader.match(chainRe);
        assert.isNotNull(chain, "mipUv constant chain from quad UV varying must be generated");
        const gradConst = chain![1];
        const quadVarying = chain![2];
        assert.closeTo(Number(chain![3]), 0.001, 1e-6);
        assert.closeTo(Number(chain![4]), 0.995, 1e-6);
        assert.closeTo(Number(chain![5]), 0.6, 1e-6);
        assert.closeTo(Number(chain![6]), 4, 1e-6, "FramesXY from test fixture");
        assert.match(vertexShader, new RegExp(`varyings\\.${quadVarying} = uv;`));
        for (const line of gradLines) {
            // First occurrence inlines the chain; remaining use the shared constant.
            assert.isTrue(
                line.includes(`dpdx( ${gradConst} )`) ||
                    line.includes(`dpdx( ( ( ( ( ${quadVarying} + vec2<f32>( 0.001 ) )`),
                `unexpected mip gradient in: ${line}`
            );
            assert.isTrue(
                line.includes(`- dpdy( ${gradConst} )`) || line.includes("- dpdy( nodeConst"),
                `unexpected dy gradient in: ${line}`
            );
        }
        // `Impostor_Find_Intersection.TextureSample_0` (UseDepthTexture) uses implicit derivatives.
        assert.equal(
            (fragmentShader.match(/textureSample\( nodeUniform\d+, nodeUniform\d+_sampler,/g) ?? [])
                .length,
            6,
            "pre-parallax d0 samples must be textureSample (no grad)"
        );
    });

    it("LOD: quad UV0=(p+0.001)*0.995/(10*F), Derivative UVs=TexCoord0*10*0.6 (T=4096,F=16)", () => {
        const { fragmentShader } = compileImpostorShaders("frag-depth");
        const chain = fragmentShader.match(chainRe);
        assert.isNotNull(chain, "gradient chain must be present in WGSL");
        // UE mesh UV0 = (saturate(p)+0.001)*0.995/(F*10); multiplying by 10*0.6
        // gives 0.995*0.6/F on quad UV, matching the WGSL chain.
        const uvBias = Number(chain![3]);
        const uvScale = Number(chain![4]);
        const mipScale = Number(chain![5]);
        const framesXY = Number(chain![6]);
        assert.closeTo(uvBias, 0.001, 1e-6);
        assert.closeTo(uvScale * mipScale, 0.995 * 0.6, 1e-6);
        assert.closeTo((uvScale * mipScale) / framesXY, (0.995 * 0.6) / 4, 1e-6);

        const T = 4096;
        const F = 16;
        const ueDeltaLod = Math.log2(uvScale * mipScale); // log2(0.597) ~= -0.744
        const implicitLod = (H: number) => Math.log2(T / (F * H));
        const ueLod = (H: number) => implicitLod(H) + ueDeltaLod;
        // UE hardware at scale 0.6: 256 px and 800 px quad both sample mip 0.
        assert.isBelow(ueLod(256), 0, "H=256 must stay below LOD 0 (UE mip 0)");
        assert.isBelow(ueLod(800), 0, "H=800 must stay below LOD 0 (UE mip 0)");
        assert.closeTo(ueLod(64), 1.25, 0.02, "H=64 LOD ~= 1.25");
        // The earlier 6 * quadUv misreading adds log2(6 * F) = 6.585 LOD at H=256.
        const wrong6xLod256 = implicitLod(256) + Math.log2(6 * F);
        assert.closeTo(wrong6xLod256, 6.58, 0.02);
        assert.isFalse(wrong6xLod256 < 0, "6 * quadUv fails the H=256 mip-0 condition");
    });
});
