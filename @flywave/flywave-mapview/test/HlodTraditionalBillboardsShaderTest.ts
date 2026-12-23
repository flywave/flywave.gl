/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import {
    BufferGeometry,
    Float32BufferAttribute,
    InstancedMesh,
    Matrix3,
    Matrix4,
    PerspectiveCamera,
    Quaternion,
    Scene,
    Texture,
    Uint16BufferAttribute,
    Vector3,
    WebGPURenderer
} from "three/webgpu";

import { type ImpostorMeta, parseImpostorMeta } from "../src/hlod/ImpostorMeta";
import { createTraditionalBillboardsNodeGraph } from "../src/hlod";
import {
    type TradbbVec2,
    type TradbbVec3,
    type TraditionalBillboardsAtlasSampler,
    type TraditionalBillboardsEvalResult,
    type TraditionalBillboardsPermutation,
    evaluateTraditionalBillboards,
    traditionalBillboardsPermutation,
    ueUvToTextureUv
} from "../src/hlod/TraditionalBillboardsMath";
import {
    type TraditionalBillboardsCards,
    parseTraditionalBillboardsCards
} from "../src/hlod/TraditionalBillboardsMeta";
import { getTraditionalBillboardsNoiseValues } from "../src/hlod/TraditionalBillboardsNoise";
import {
    type TradbbValue,
    type TradbbWgslTextureLookup,
    TradbbWgslEvaluator
} from "./HlodTradbbWgslEvaluator";

const FIXTURE_BASE = "/base/@flywave/flywave-mapview/test/fixtures/tradbb-golden";
const NOISE_VALUES = getTraditionalBillboardsNoiseValues();

interface ShaderPair {
    readonly vertexShader: string;
    readonly fragmentShader: string;
}

function withParallaxMode(
    meta: ImpostorMeta,
    mode: "none" | "single-sample" | "iterative"
): ImpostorMeta {
    const cfg = meta.traditionalBillboards!;
    return {
        ...meta,
        traditionalBillboards: {
            ...cfg,
            material: { ...cfg.material, parallaxMode: mode }
        }
    };
}

function withSpriteVS(meta: ImpostorMeta): ImpostorMeta {
    const cfg = meta.traditionalBillboards!;
    return {
        ...meta,
        traditionalBillboards: {
            ...cfg,
            material: { ...cfg.material, useSpriteVertexShader: true }
        }
    };
}

/** Synthetic atlas: distinct cells + linear depth ramp, identical BaseColor/Normal data. */
function createSyntheticAtlas(): TraditionalBillboardsAtlasSampler {
    const sampleRgba = (texUv: readonly number[]): [number, number, number, number] => {
        const u = texUv[0] - Math.floor(texUv[0]);
        const v = texUv[1] - Math.floor(texUv[1]);
        const cellX = Math.min(2, Math.floor(u * 3));
        const cellY = Math.min(2, Math.floor(v * 3));
        const localU = u * 3 - cellX;
        const localV = v * 3 - cellY;
        // High coverage in the centre, transparent near the cell border.
        const coverage = localU > 0.08 && localU < 0.92 && localV > 0.08 && localV < 0.92 ? 1 : 0;
        const height = Math.min(1, 0.15 + 0.95 * localV);
        return [0.2 + 0.08 * cellX, 0.3 + 0.06 * cellY, 0.4 + 0.05 * cellX, coverage * height];
    };
    return {
        baseColor: sampleRgba,
        normalDepth: sampleRgba,
        noise: (pixelPosition: readonly number[]) => {
            const u = pixelPosition[0] / 64;
            const v = pixelPosition[1] / 64;
            const x0 = Math.floor(u) & 63;
            const y0 = Math.floor(v) & 63;
            const x1 = (x0 + 1) & 63;
            const y1 = (y0 + 1) & 63;
            const fx = u - Math.floor(u);
            const fy = v - Math.floor(v);
            const n00 = NOISE_VALUES[y0 * 64 + x0];
            const n10 = NOISE_VALUES[y0 * 64 + x1];
            const n01 = NOISE_VALUES[y1 * 64 + x0];
            const n11 = NOISE_VALUES[y1 * 64 + x1];
            return (n00 * (1 - fx) + n10 * fx) * (1 - fy) + (n01 * (1 - fx) + n11 * fx) * fy;
        }
    };
}

const ATLAS = createSyntheticAtlas();

/** Compiles the shipping node graph offline to vertex + fragment WGSL. */
function compileTradbbShaders(
    meta: ImpostorMeta,
    cards: TraditionalBillboardsCards,
    modelAnchor: TradbbVec3 = [0, 0, 0]
): ShaderPair {
    const graph = createTraditionalBillboardsNodeGraph({
        meta,
        baseColor: new Texture(),
        normalDepth: new Texture()
    });
    const geometry = new BufferGeometry();
    const pos = new Float32Array(cards.position.length * 3);
    const nor = new Float32Array(cards.normal.length * 3);
    const tan = new Float32Array(cards.tangentX.length * 3);
    const flip = new Float32Array(cards.flipTangentY.length);
    const uvArr = new Float32Array(cards.uv0.length * 2);
    for (let i = 0; i < cards.position.length; i++) {
        pos.set(cards.position[i], i * 3);
        nor.set(cards.normal[i], i * 3);
        tan.set(cards.tangentX[i], i * 3);
        flip[i] = cards.flipTangentY[i] ? -1 : 1;
        uvArr.set(cards.uv0[i], i * 2);
    }
    const idx = new Uint16Array(cards.index.length * 3);
    for (let i = 0; i < cards.index.length; i++) idx.set(cards.index[i], i * 3);
    geometry.setAttribute("position", new Float32BufferAttribute(pos, 3));
    geometry.setAttribute("normal", new Float32BufferAttribute(nor, 3));
    geometry.setAttribute("tangentX", new Float32BufferAttribute(tan, 3));
    geometry.setAttribute("tangentYFlip", new Float32BufferAttribute(flip, 1));
    geometry.setAttribute("uv", new Float32BufferAttribute(uvArr, 2));
    geometry.setIndex(new Uint16BufferAttribute(idx, 1));
    const mesh = new InstancedMesh(geometry, graph.material, 1);
    mesh.setMatrixAt(0, new Matrix4());
    mesh.instanceMatrix.needsUpdate = true;

    const renderer = new WebGPURenderer({ canvas: document.createElement("canvas") });
    renderer.hasFeature = () => false;
    Object.assign(renderer, {
        _bindings: { getSharedBindGroup: (group: object) => group }
    });
    const scene = new Scene();
    const camera = new PerspectiveCamera();
    mesh.position.set(...modelAnchor);
    scene.add(mesh);
    mesh.updateMatrixWorld();
    camera.updateMatrixWorld();
    interface StubNodeBuilder {
        context: Record<string, unknown>;
        build(): void;
        fragmentShader: string;
        vertexShader: string;
    }
    const backend = Reflect.get(renderer as object, "backend") as {
        createNodeBuilder(object: InstancedMesh, renderer: WebGPURenderer): StubNodeBuilder;
    };
    const builder = backend.createNodeBuilder(mesh, renderer);
    Object.assign(builder, { scene, material: graph.material, camera, object: mesh });
    builder.context.material = graph.material;

    builder.context.renderer = renderer;
    builder.build();
    geometry.dispose();
    graph.material.dispose();
    return { vertexShader: builder.vertexShader, fragmentShader: builder.fragmentShader };
}

function mainBody(shader: string, entry: "@vertex" | "@fragment"): string[] {
    const start = shader.indexOf(entry);
    assert.isAtLeast(start, 0, `missing ${entry}`);
    const lines = shader
        .slice(start)
        .split("\n")
        .map(l => l.trim());
    // Skip the `fn main(...) {` signature.
    const open = lines.findIndex(l => l.endsWith("{"));
    assert.isAtLeast(open, 0);
    const body = lines.slice(open + 1);
    let depth = 1;
    for (let i = 0; i < body.length; i++) {
        depth += (body[i].match(/\{/g) ?? []).length;
        depth -= (body[i].match(/\}/g) ?? []).length;
        if (depth <= 0) return body.slice(0, i);
    }
    return body;
}

interface UniformRoles {
    readonly shadowPass: string;
    readonly shadowPassVs: string;
    readonly shadowAliases: readonly string[];
    readonly temporalIndex: string;
    readonly shadowToLight: string;
    readonly modelWorldMatrix: string;
    readonly fadeCoverage: string;
    readonly fadeInvert: string;
    readonly all: readonly string[];
}

function detectUniformRoles(vs: string, fs: string): UniformRoles {
    const all = [
        ...new Set(
            [vs, fs].flatMap(s => [...s.matchAll(/object\.(nodeUniform\d+)/g)].map(m => m[1]))
        )
    ];
    const vsBody = mainBody(vs, "@vertex").join("\n");
    const fsBody = mainBody(fs, "@fragment").join("\n");
    const vec3Uniforms = [...vs.matchAll(/\b(nodeUniform\d+) : vec3<f32>/g)].map(m => m[1]);
    const shadowToLight = vec3Uniforms.find(n => vsBody.includes(`object.${n}`));
    const modelWorldMatrix = [...vs.matchAll(/\b(nodeUniform\d+) : mat4x4<f32>/g)]
        .map(m => m[1])
        .find(n => vsBody.includes(`object.${n}`));
    // Shadow pass is the uniform gating `shadowDithering = 1.5` in the fragment.
    const shadowPassFromDither = [
        ...fsBody.matchAll(
            /if \( \( object\.(nodeUniform\d+) > 0\.5 \) \) \{\s*nodeVar\d+ = 1\.5;/g
        )
    ].map(m => m[1])[0];
    const shadowPassVs =
        [
            ...vsBody.matchAll(
                /if \( \( object\.(nodeUniform\d+) > 0\.5 \) \) \{\s*\w+ = object\.\w+;/g
            )
        ].map(m => m[1])[0] ?? shadowPassFromDither;
    const shadowPass =
        [
            ...fsBody.matchAll(
                /if \( \( object\.(nodeUniform\d+) > 0\.5 \) \) \{\s*nodeVar\d+ = 1\.5;/g
            )
        ].map(m => m[1])[0] ??
        [...fsBody.matchAll(/if \( \( object\.(nodeUniform\d+) > 0\.5 \) \)/g)].map(m => m[1])[0];
    const temporalIndex = [
        ...fsBody.matchAll(/fragCoord\.xy \+ vec2<f32>\( object\.(nodeUniform\d+), object\.\1 \)/g)
    ].map(m => m[1])[0];
    const fadeCoverage = [...fsBody.matchAll(/step\( \( 1\.0 - object\.(nodeUniform\d+) \),/g)].map(
        m => m[1]
    )[0];
    const fadeInvert = [
        ...fsBody.matchAll(
            new RegExp(
                "if \\( \\( object\\.(nodeUniform\\d+) > 0\\.5 \\) \\) \\{\\s*" +
                    "let \\w+ = fn\\d+\\( fragCoord\\.xy \\);",
                "g"
            )
        )
    ].map(m => m[1])[0];
    assert.isDefined(shadowToLight, "shadowToLight uniform not found");
    assert.isDefined(modelWorldMatrix, "modelWorldMatrix uniform not found");
    assert.isDefined(shadowPass, "shadowPass uniform not found");
    assert.isDefined(temporalIndex, "temporalIndex uniform not found");
    const shadowAliases = [
        ...new Set([
            ...[...vsBody.matchAll(/object\.(nodeUniform\d+)\s*[><]=?\s*0\.5/g)].map(m => m[1]),
            ...[...fsBody.matchAll(/object\.(nodeUniform\d+)\s*[><]=?\s*0\.5/g)].map(m => m[1])
        ])
    ];
    return {
        shadowToLight: shadowToLight!,
        modelWorldMatrix: modelWorldMatrix!,
        temporalIndex: temporalIndex!,
        shadowPass: shadowPass!,
        shadowPassVs: shadowPassVs!,
        shadowAliases,
        fadeCoverage: fadeCoverage ?? "",
        fadeInvert: fadeInvert ?? "",
        all
    };
}

interface EvalContext {
    readonly meta: ImpostorMeta;
    readonly cards: TraditionalBillboardsCards;
    readonly vertexIndex: number;
    /** Column-major `modelWorldMatrix * instanceMatrix` in RTE world space. */
    readonly objectToWorld: readonly number[];
    /** Column-major modelWorldMatrix (tile anchor); defaults to identity. */
    readonly modelWorldMatrix?: readonly number[];
    /** Column-major instanceMatrix; defaults to objectToWorld for identity model. */
    readonly instanceMatrix?: readonly number[];
    readonly cameraWorld: TradbbVec3;
    readonly shadowToLightWorld: TradbbVec3;
    readonly shadowPass: boolean;
    readonly pixelPosition: TradbbVec2;
    readonly shaders: ShaderPair;
}

const IDENT_MATRIX = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

interface EvaluatedWgsl {
    readonly cpu: TraditionalBillboardsEvalResult;
    readonly records: Map<string, TradbbValue>;
    readonly atlasSamples: readonly (readonly number[])[];
    readonly vertexFinalLocal: number[];
    readonly vertexClipPosition: number[];
    readonly varyingKeys: readonly string[];
    readonly opacityMask: number;
    readonly viewAngleDithering: number;
    readonly parallaxMaskFinal: number;
    readonly uvFinal: number[];
}

function evaluateShaders(ctx: EvalContext): EvaluatedWgsl {
    const cfg = ctx.meta.traditionalBillboards!;
    const perm: TraditionalBillboardsPermutation = traditionalBillboardsPermutation(cfg);
    const cpu = evaluateTraditionalBillboards({
        meta: ctx.meta,
        cards: ctx.cards,
        permutation: perm,
        vertexIndex: ctx.vertexIndex,
        objectToWorld: ctx.objectToWorld,
        cameraWorld: ctx.cameraWorld,
        shadowToLightWorld: ctx.shadowToLightWorld,
        pixelPosition: ctx.pixelPosition,
        temporalIndex: 0,
        shadowPass: ctx.shadowPass,
        atlas: ATLAS
    });
    const roles = detectUniformRoles(ctx.shaders.vertexShader, ctx.shaders.fragmentShader);
    const modelWorldMatrix = ctx.modelWorldMatrix ?? IDENT_MATRIX;
    const instanceMatrix = ctx.instanceMatrix ?? ctx.objectToWorld;
    const cameraWorld: TradbbValue = [...ctx.cameraWorld];
    const shadowToLightWorld: TradbbValue = [...ctx.shadowToLightWorld];
    const vertexEnv = new Map<string, TradbbValue>();
    vertexEnv.set("position", [...ctx.cards.position[ctx.vertexIndex]]);
    vertexEnv.set("normal", [...ctx.cards.normal[ctx.vertexIndex]]);
    vertexEnv.set("tangentX", [...ctx.cards.tangentX[ctx.vertexIndex]]);
    vertexEnv.set("tangentYFlip", ctx.cards.flipTangentY[ctx.vertexIndex] ? -1 : 1);
    vertexEnv.set("uv", [...ctx.cards.uv0[ctx.vertexIndex]]);
    // three r187 applies instanceMatrix to positionLocal before positionNode;
    // the shipping VS output composes instM * finalLocal to stay model-local.
    // Detect the instanceMatrix attribute slot from the compiled WGSL so the
    // evaluator follows CSE/attribute numbering for every permutation.
    const vsBody = mainBody(ctx.shaders.vertexShader, "@vertex");
    const finalPosAssign = [...vsBody].reverse().find(l => l.startsWith("positionLocal = "));
    assert.isDefined(finalPosAssign, "VS positionLocal assignment not found");
    const instMatConst = finalPosAssign!.match(/\( (\w+) \* vec4<f32>/)?.[1];
    assert.isDefined(instMatConst, "VS output must apply instanceMatrix");
    const instMatDef = vsBody.find(l => l.startsWith(`let ${instMatConst} = mat4x4<f32>(`));
    assert.isDefined(instMatDef, "instanceMatrix construction not found");
    const instAttrIndices = [...instMatDef!.matchAll(/nodeAttribute(\d+)/g)].map(m => Number(m[1]));
    assert.equal(instAttrIndices.length, 4, "instanceMatrix uses 4 vec4 attributes");
    for (let i = 0; i < 12; i++) vertexEnv.set(`nodeAttribute${i}`, [0, 0, 0, 0]);
    for (let c = 0; c < 4; c++) {
        vertexEnv.set(`nodeAttribute${c}`, modelWorldMatrix.slice(c * 4, c * 4 + 4));
        vertexEnv.set(`nodeAttribute${instAttrIndices[c]}`, instanceMatrix.slice(c * 4, c * 4 + 4));
    }
    vertexEnv.set("render.cameraPosition", cameraWorld);
    vertexEnv.set("render.cameraViewMatrix", IDENT_MATRIX);
    vertexEnv.set("render.cameraProjectionMatrix", IDENT_MATRIX);
    for (const name of roles.all) {
        vertexEnv.set(`object.${name}`, 0);
    }
    vertexEnv.set(`object.${roles.modelWorldMatrix}`, [...modelWorldMatrix]);
    for (const alias of roles.shadowAliases) {
        vertexEnv.set(`object.${alias}`, ctx.shadowPass ? 1 : 0);
    }
    vertexEnv.set(`object.${roles.shadowToLight}`, shadowToLightWorld);

    // Zero-initialise `var<private>` declarations (matches WGSL default zero).
    for (const m of ctx.shaders.vertexShader.matchAll(/var<private> (\w+) : (\w+)/g)) {
        vertexEnv.set(m[1], zeroForType(m[2]));
    }
    const vertexRecords = new Map<string, TradbbValue>();
    const vertexEval = new TradbbWgslEvaluator(
        vertexEnv,
        { sample: () => [0, 0, 0, 0] },
        (name, value) => vertexRecords.set(name, value)
    );
    vertexEval.runBlock(mainBody(ctx.shaders.vertexShader, "@vertex"));
    const vertexFinalLocal = [...(vertexEnv.get("positionLocal") as number[])];

    // Fragment inherits all vertex-computed varyings from the compiled VS.
    const fragEnv = new Map<string, TradbbValue>();
    for (const [k, v] of vertexRecords) {
        if (k.startsWith("nodeVarying")) fragEnv.set(k, v);
    }
    fragEnv.set("fragCoord.xy", [...ctx.pixelPosition]);
    fragEnv.set("render.cameraPosition", cameraWorld);
    fragEnv.set("render.cameraViewMatrix", IDENT_MATRIX);
    for (const name of roles.all) fragEnv.set(`object.${name}`, 0);
    fragEnv.set(`object.${roles.modelWorldMatrix}`, [...modelWorldMatrix]);
    for (const alias of roles.shadowAliases) {
        fragEnv.set(`object.${alias}`, ctx.shadowPass ? 1 : 0);
    }
    fragEnv.set(`object.${roles.shadowToLight}`, shadowToLightWorld);
    fragEnv.set(`object.${roles.temporalIndex}`, 0);
    if (roles.fadeCoverage) fragEnv.set(`object.${roles.fadeCoverage}`, 1);

    for (const m of ctx.shaders.fragmentShader.matchAll(/var<private> (\w+) : (\w+)/g)) {
        if (!fragEnv.has(m[1])) fragEnv.set(m[1], zeroForType(m[2]));
    }
    for (const m of ctx.shaders.fragmentShader.matchAll(/@location\(\s*\d+\s*\) (\w+) : (\w+)/g)) {
        if (!fragEnv.has(m[1])) fragEnv.set(m[1], zeroForType(m[2]));
    }
    for (const m of ctx.shaders.fragmentShader.matchAll(
        /var (nodeUniform\d+) : texture_2d<f32>/g
    )) {
        fragEnv.set(m[1], [0, 0, 0, 0]);
        fragEnv.set(`${m[1]}_sampler`, [0, 0, 0, 0]);
    }
    const noiseUniform = [
        ...ctx.shaders.fragmentShader.matchAll(
            new RegExp(
                "textureSample\\(\\s*(nodeUniform\\d+),\\s*\\w+_sampler,\\s*" +
                    "\\( fragCoord\\.xy \\/ vec2<f32>\\( 64\\.0 \\) \\)",
                "g"
            )
        )
    ].map(m => m[1])[0];
    assert.isDefined(noiseUniform, "DitherTemporalAA noise sample not found in compiled WGSL");
    const atlasSamples: number[][] = [];
    const fragRecords = new Map<string, TradbbValue>();
    const textureLookup: TradbbWgslTextureLookup = {
        sample: (uniformName, uv, _level) => {
            if (uniformName === noiseUniform) {
                return [ATLAS.noise(asVec2([uv[0] * 64, uv[1] * 64])), 0, 0, 1];
            }
            const rgba = ATLAS.baseColor(asVec2(uv));
            atlasSamples.push([...uv]);
            return [...rgba];
        }
    };
    const fragEval = new TradbbWgslEvaluator(fragEnv, textureLookup, (name, value) =>
        fragRecords.set(name, value)
    );
    const fragLines = mainBody(ctx.shaders.fragmentShader, "@fragment");
    fragEval.runBlock(fragLines);

    // Locate the UE OpacityMask expression (`round(BaseColor.a) * ... + MaskOffset`).
    const maskLine = fragLines.find(l =>
        /^let nodeConst\d+ = .*round\( \w+\.w \) \* \w+ \) \* \w+/.test(l)
    );
    assert.isDefined(maskLine, "OpacityMask expression not found in compiled WGSL");
    const maskRhs = maskLine!.replace(/^let nodeConst\d+ = /, "").replace(/;$/, "");
    const opacityMask = (fragEval.evaluate(maskRhs) as number[])[0];
    const factors = maskRhs.match(/round\( (\w+)\.w \) \* (\w+)(?: \) \* (\w+))?/);
    assert.isNotNull(factors, `cannot parse OpacityMask factors: ${maskRhs}`);
    const viewAngleDithering = asScalarValue(fragEnv.get(factors![2])!);
    const parallaxMaskFinal = factors![3] ? asScalarValue(fragEnv.get(factors![3])!) : 1;

    // Locate UVs Final (`clamp( ... )` feeding the atlas textureSample).
    const clampLines = fragLines.filter(l =>
        /^(?:let )?(?:nodeConst|nodeVar)\d+ = clamp\(/.test(l)
    );
    let uvFinal: number[];
    if (clampLines.length > 0) {
        const uvFinalLine = clampLines[clampLines.length - 1];
        uvFinal = [
            ...(fragEval.evaluate(
                uvFinalLine.replace(/^(?:let )?(?:nodeConst|nodeVar)\d+ = /, "").replace(/;$/, "")
            ) as number[])
        ];
    } else {
        // `parallaxMode="none"` has no UV Clamped branch: UVs Final = uv0,
        // passed directly through the identity UV conversion at sampling.
        const lastSample = atlasSamples[atlasSamples.length - 1];
        assert.isDefined(lastSample, "atlas sample not found in compiled WGSL");
        uvFinal = [lastSample[0], lastSample[1]];
    }

    return {
        cpu,
        records: fragRecords,
        atlasSamples,
        vertexFinalLocal,
        vertexClipPosition: [
            ...((vertexEnv.get("VERTEX_v_modelViewProjection") as number[]) ?? [])
        ],
        varyingKeys: [...vertexRecords.keys()].filter(k => k.startsWith("nodeVarying")),
        opacityMask,
        viewAngleDithering,
        parallaxMaskFinal,
        uvFinal
    };
}

interface CameraCase {
    readonly name: string;
    readonly cameraWorld: TradbbVec3;
    readonly shadowToLightWorld: TradbbVec3;
}

const SHADOW_TO_LIGHT: TradbbVec3 = [-0.5, 0.5, 0.70710678];
const OBJECT_RADIUS = 0.6896123504638672;

function cameraCases(centerWorld: TradbbVec3): readonly CameraCase[] {
    const d = 2.4 * OBJECT_RADIUS;
    return [
        {
            name: "eye",
            cameraWorld: [centerWorld[0] - d, centerWorld[1], centerWorld[2]],
            shadowToLightWorld: SHADOW_TO_LIGHT
        },
        {
            name: "up45",
            cameraWorld: [
                centerWorld[0] - d / Math.SQRT2,
                centerWorld[1],
                centerWorld[2] + d / Math.SQRT2
            ],
            shadowToLightWorld: SHADOW_TO_LIGHT
        },
        {
            name: "top",
            cameraWorld: [centerWorld[0], centerWorld[1], centerWorld[2] + d],
            shadowToLightWorld: SHADOW_TO_LIGHT
        },
        // Along card 0's normal (-X) reversed: camera is on the back side.
        {
            name: "reverse-normal",
            cameraWorld: [centerWorld[0] + d, centerWorld[1], centerWorld[2]],
            shadowToLightWorld: SHADOW_TO_LIGHT
        }
    ];
}

/** Counts `@location` outputs in the compiled WGSL vertex VaryingsStruct. */
function countVertexOutputs(vertexShader: string): number {
    assert.include(vertexShader, "@vertex", "missing @vertex entry point");
    const beforeFragment = vertexShader.split("@fragment")[0];
    const struct = beforeFragment.match(/struct VaryingsStruct\s*\{([\s\S]*?)\};/);
    assert.isNotNull(struct, "VaryingsStruct not found in vertex WGSL");
    const locations = [...struct![1].matchAll(/@location\(\s*(\d+)\s*\)/g)].map(m => Number(m[1]));
    assert.deepEqual(
        [...locations].sort((a, b) => a - b),
        locations.map((_, i) => i),
        "vertex @location outputs must be densely numbered"
    );
    return locations.length;
}

function makeInstanceMatrix(
    yawDeg: number,
    tiltXDeg: number,
    scale: TradbbVec3,
    translation: TradbbVec3 = [0, 0, 0]
): readonly number[] {
    const qYaw = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), (yawDeg * Math.PI) / 180);
    const qTilt = new Quaternion().setFromAxisAngle(
        new Vector3(1, 0, 0),
        (tiltXDeg * Math.PI) / 180
    );
    const m = new Matrix4().compose(
        new Vector3(...translation),
        qYaw.multiply(qTilt),
        new Vector3(...scale)
    );
    return [...m.elements];
}

function mulColumnMajor(
    m: readonly number[],
    v: TradbbVec3,
    includeTranslation: boolean
): TradbbVec3 {
    const out: number[] = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
        for (let r = 0; r < 3; r++) out[r] += m[c * 4 + r] * v[c];
    }
    if (includeTranslation) {
        out[0] += m[12];
        out[1] += m[13];
        out[2] += m[14];
    }
    return [out[0], out[1], out[2]];
}

interface InstanceCase {
    readonly name: string;
    readonly objectToWorld: readonly number[];
}

/** Identity plus the three rot4 rotated/tilted non-uniform instances. */
function instanceCases(): readonly InstanceCase[] {
    return [
        { name: "identity", objectToWorld: IDENT_MATRIX },
        { name: "rot4-yaw30", objectToWorld: makeInstanceMatrix(30, 0, [0.7, 0.7, 1.25]) },
        { name: "rot4-yaw135", objectToWorld: makeInstanceMatrix(135, 0, [1.3, 1.3, 0.85]) },
        { name: "rot4-tiltX12", objectToWorld: makeInstanceMatrix(0, 12, [0.9, 1.1, 1.05]) }
    ];
}

describe("HLOD traditional-billboards UE 5.9 WGSL numerical parity", () => {
    let meta: ImpostorMeta;
    let cards: TraditionalBillboardsCards;
    const permutations = ["none", "single-sample", "iterative"] as const;
    const shaders = new Map<string, ShaderPair>();

    before(async () => {
        const metaResponse = await fetch(`${FIXTURE_BASE}/impostor.json`);
        const cardsResponse = await fetch(`${FIXTURE_BASE}/cards.json`);
        assert.isTrue(metaResponse.ok && cardsResponse.ok);
        meta = parseImpostorMeta(await metaResponse.json(), "fir.impostor.json");
        cards = parseTraditionalBillboardsCards(await cardsResponse.json(), "cards.json");
        for (const mode of permutations) {
            shaders.set(mode, compileTradbbShaders(withParallaxMode(meta, mode), cards));
        }
        shaders.set(
            "sprite-vs",
            compileTradbbShaders(withSpriteVS(withParallaxMode(meta, "none")), cards)
        );
    });

    it("samples the top-left-v-down atlas without any V flip", () => {
        // BaseColor, Normal, BumpOffset height, POM internal SampleLevel:
        // raw UV0 passes straight through with RepeatWrapping.
        for (const [name, pair] of shaders) {
            assert.notMatch(
                pair.fragmentShader,
                /vec2<f32>\( \w+\.x, \( 1\.0 - \w+\.y \) \)/,
                `no 1-V conversion in ${name}`
            );
        }
        const iterative = shaders.get("iterative")!.fragmentShader;
        assert.include(iterative, "while ( ( nodeVar");
        assert.include(iterative, "-1000000.0");
        // POM step count uses the literal HLSL 8.0, decoupled from the 0.08 m
        // backfacingQuadBias sort bias (only present in the vertex shader).
        assert.include(iterative, "mix( 256.0, 8.0");
        assert.include(iterative, "i32( floor(");
        assert.notInclude(iterative, "0.08");
        assert.include(shaders.get("iterative")!.vertexShader, "* 0.08 )");
        assert.include(iterative, "textureSampleLevel");
    });

    it("packs vertex->fragment varyings within WebGPU maxInterStageShaderVariables=16", () => {
        for (const [name, pair] of shaders) {
            const outputs = countVertexOutputs(pair.vertexShader);
            assert.isAtMost(outputs, 16, `${name} vertex @location outputs`);
        }
        const iterative = shaders.get("iterative")!;
        const vs = iterative.vertexShader;
        const vec4Varyings = [...vs.matchAll(/varyings\.(\w+) = vec4<f32>\(/g)].map(m => m[1]);
        assert.isAtLeast(vec4Varyings.length, 4, "custom varyings are packed into vec4");
        const unpackedCount = countVertexOutputs(vs) + vec4Varyings.length * 3;
        assert.isAbove(unpackedCount, 16, "unpacked varyings must exceed WebGPU's limit");
    });

    it("matches CPU twin across all 3 parallax permutations x 4 camera positions", () => {
        const center = meta.pivot.offsetVector;
        for (const mode of permutations) {
            const pair = shaders.get(mode)!;
            for (const cam of cameraCases(center)) {
                for (const vertexIndex of [0, 4 * 9]) {
                    const result = evaluateShaders({
                        meta: withParallaxMode(meta, mode),
                        cards,
                        vertexIndex,
                        objectToWorld: IDENT_MATRIX,
                        cameraWorld: cam.cameraWorld,
                        shadowToLightWorld: cam.shadowToLightWorld,
                        shadowPass: false,
                        pixelPosition: [320, 240] as TradbbVec2,
                        shaders: pair
                    });
                    const label = `${mode}/${cam.name}/v${vertexIndex}`;
                    // Exact-top camera on a vertical side card is edge-on
                    // (RayTS.z = 0): UE HLSL divides by RayTS.z unguarded, so
                    // both CPU twin and WGSL produce non-finite UVs here.
                    if (
                        !Number.isFinite(result.cpu.uvFinal[0]) ||
                        !Number.isFinite(result.cpu.uvFinal[1])
                    ) {
                        assert.isTrue(
                            !Number.isFinite(result.uvFinal[0]) ||
                                !Number.isFinite(result.uvFinal[1]),
                            `edge-on non-finite UVs ${label}`
                        );
                        continue;
                    }
                    assert.closeTo(
                        result.opacityMask,
                        result.cpu.opacityMask,
                        1e-4,
                        `OpacityMask ${label}`
                    );
                    assert.closeTo(
                        result.viewAngleDithering,
                        result.cpu.viewAngleDithering,
                        1e-4,
                        `VAD ${label}`
                    );
                    assert.closeTo(
                        result.parallaxMaskFinal,
                        result.cpu.parallaxMaskFinal,
                        1e-4,
                        `PMF ${label}`
                    );
                    assert.closeTo(
                        result.uvFinal[0],
                        result.cpu.uvFinal[0],
                        1e-4,
                        `UVsFinal.x ${label}`
                    );
                    assert.closeTo(
                        result.uvFinal[1],
                        result.cpu.uvFinal[1],
                        1e-4,
                        `UVsFinal.y ${label}`
                    );
                    assert.closeTo(
                        result.vertexFinalLocal[0],
                        result.cpu.finalWorld[0],
                        1e-4,
                        `WPO.x ${label}`
                    );
                    assert.closeTo(
                        result.vertexFinalLocal[1],
                        result.cpu.finalWorld[1],
                        1e-4,
                        `WPO.y ${label}`
                    );
                    assert.closeTo(
                        result.vertexFinalLocal[2],
                        result.cpu.finalWorld[2],
                        1e-4,
                        `WPO.z ${label}`
                    );
                    assert.isAtLeast(result.viewAngleDithering, 0, `VAD range ${label}`);
                    assert.isAtMost(result.viewAngleDithering, 1, `VAD range ${label}`);
                    // Final BaseColor/Normal sample uses the raw top-left-v-down UV.
                    const expectedTexUv = ueUvToTextureUv(result.cpu.uvFinal);
                    assert.isTrue(
                        result.atlasSamples.some(
                            uv =>
                                Math.abs(uv[0] - expectedTexUv[0]) <= 1e-4 &&
                                Math.abs(uv[1] - expectedTexUv[1]) <= 1e-4
                        ),
                        `final UVsFinal sample missing ${label}`
                    );
                    // First sample is height (BumpOffset at UV0 or POM internal ray march).
                    for (const uv of result.atlasSamples) {
                        assert.isTrue(
                            Number.isFinite(uv[0]) && Number.isFinite(uv[1]),
                            `non-finite atlas sample ${label}`
                        );
                    }
                }
            }
        }
    });

    it("reproduces TopMask, Ray Bounds and top-card UV wrap to frame cell (1,1)", () => {
        const pair = shaders.get("none")!;
        const center = meta.pivot.offsetVector;
        const topCam = cameraCases(center)[2];
        const topResult = evaluateShaders({
            meta: withParallaxMode(meta, "none"),
            cards,
            vertexIndex: 4 * 9,
            objectToWorld: IDENT_MATRIX,
            cameraWorld: topCam.cameraWorld,
            shadowToLightWorld: topCam.shadowToLightWorld,
            shadowPass: false,
            pixelPosition: [320, 240] as TradbbVec2,
            shaders: pair
        });
        assert.closeTo(topResult.cpu.topMask, 1, 1e-6);
        assert.closeTo(topResult.uvFinal[0], 2.499498, 1e-5);
        assert.closeTo(topResult.uvFinal[1], 2.499498, 1e-5);
        const texUv = ueUvToTextureUv(asVec2(topResult.uvFinal));
        const wrapped: TradbbVec2 = [
            texUv[0] - Math.floor(texUv[0]),
            texUv[1] - Math.floor(texUv[1])
        ];
        assert.deepEqual(
            wrapped.map(x => Math.floor(x * 3)),
            [1, 1],
            "top card wraps to frame (1,1)"
        );
        assert.closeTo(wrapped[0], 0.499498, 1e-5);
        assert.closeTo(wrapped[1], 0.499498, 1e-5);
        const finalAtlasSample = topResult.atlasSamples[topResult.atlasSamples.length - 1];
        assert.closeTo(finalAtlasSample[0], 2.499498, 1e-5);
        assert.closeTo(finalAtlasSample[1], 2.499498, 1e-5);
        assert.deepEqual(
            topResult.cpu.rayBounds.map(b => [...b]),
            [
                [7 / 3, 7 / 3],
                [8 / 3, 8 / 3]
            ]
        );
        // Side card TopMask = 0 and its bounds are cell (0,0).
        const sideResult = evaluateShaders({
            meta: withParallaxMode(meta, "none"),
            cards,
            vertexIndex: 0,
            objectToWorld: IDENT_MATRIX,
            cameraWorld: topCam.cameraWorld,
            shadowToLightWorld: topCam.shadowToLightWorld,
            shadowPass: false,
            pixelPosition: [320, 240] as TradbbVec2,
            shaders: pair
        });
        assert.closeTo(sideResult.cpu.topMask, 0, 1e-6);
        assert.deepEqual(
            sideResult.cpu.rayBounds.map(b => [...b]),
            [
                [0, 0],
                [1 / 3, 1 / 3]
            ]
        );
        assert.closeTo(
            sideResult.vertexFinalLocal[0],
            sideResult.cpu.finalWorld[0],
            1e-4,
            "back-facing side card WPO collapse matches CPU twin"
        );
        // Absolute WPO semantics: front-facing top card stays on its card plane;
        // a back-facing side card collapses to -sortBias = (0,0,-0.08) in RTE
        // world space (all 9 card vertices share the same point -> zero area).
        assert.closeTo(topResult.cpu.backFaceMask, 1, 1e-6);
        assert.closeTo(sideResult.cpu.backFaceMask, 0, 1e-6);
        assert.closeTo(sideResult.cpu.finalWorld[0], 0, 1e-6);
        assert.closeTo(sideResult.cpu.finalWorld[1], 0, 1e-6);
        assert.closeTo(sideResult.cpu.finalWorld[2], -0.08, 1e-6);
        assert.isAbove(Math.hypot(...topResult.cpu.finalWorld), 0.5);
        assert.closeTo(
            sideResult.cpu.wpoWorld[0] + cards.position[0][0],
            0,
            1e-6,
            "collapse WPO cancels vertexWorld.x"
        );
    });

    it("applies UE GetShadowReplaceState branches", () => {
        const center = meta.pivot.offsetVector;
        const cam = cameraCases(center)[0];
        for (const mode of permutations) {
            const pair = shaders.get(mode)!;
            const main = evaluateShaders({
                meta: withParallaxMode(meta, mode),
                cards,
                vertexIndex: 0,
                objectToWorld: IDENT_MATRIX,
                cameraWorld: cam.cameraWorld,
                shadowToLightWorld: cam.shadowToLightWorld,
                shadowPass: false,
                pixelPosition: [320, 240] as TradbbVec2,
                shaders: pair
            });
            const shadow = evaluateShaders({
                meta: withParallaxMode(meta, mode),
                cards,
                vertexIndex: 0,
                objectToWorld: IDENT_MATRIX,
                cameraWorld: cam.cameraWorld,
                shadowToLightWorld: cam.shadowToLightWorld,
                shadowPass: true,
                pixelPosition: [320, 240] as TradbbVec2,
                shaders: pair
            });
            assert.closeTo(shadow.parallaxMaskFinal, 1, 1e-6, `shadow PMF ${mode}`);
            assert.closeTo(shadow.opacityMask, shadow.cpu.opacityMask, 1e-4, `shadow mask ${mode}`);
            assert.closeTo(
                shadow.viewAngleDithering,
                shadow.cpu.viewAngleDithering,
                1e-4,
                `shadow VAD ${mode}`
            );
            assert.closeTo(shadow.uvFinal[0], 0.166165, 1e-3, `shadow UVsFinal.x ${mode}`);
            assert.closeTo(shadow.uvFinal[1], 0.166165, 1e-3, `shadow UVsFinal.y ${mode}`);
            assert.isTrue(
                Math.abs(shadow.viewAngleDithering - main.viewAngleDithering) > 1e-5,
                `shadow dithering exponent must differ ${mode}`
            );
        }
    });

    it("supports SpriteVS virtual-plane UV path", () => {
        const pair = shaders.get("sprite-vs")!;
        const cam = cameraCases(meta.pivot.offsetVector)[0];
        const result = evaluateShaders({
            meta: withSpriteVS(withParallaxMode(meta, "none")),
            cards,
            vertexIndex: 0,
            objectToWorld: IDENT_MATRIX,
            cameraWorld: cam.cameraWorld,
            shadowToLightWorld: cam.shadowToLightWorld,
            shadowPass: false,
            pixelPosition: [320, 240] as TradbbVec2,
            shaders: pair
        });
        assert.closeTo(result.opacityMask, result.cpu.opacityMask, 1e-3);
        assert.closeTo(result.uvFinal[0], result.cpu.uvFinal[0], 1e-3);
        assert.closeTo(result.uvFinal[1], result.cpu.uvFinal[1], 1e-3);
        assert.include(pair.fragmentShader, "ceil("); // VirtualPlaneMask branch
    });

    it("mutation check: POM step sign, clamp bounds and re-added 1-V break WGSL parity", () => {
        const pair = shaders.get("iterative")!;
        const center = meta.pivot.offsetVector;
        // POM step sign: `rayheight -= stepsize` -> `rayheight += stepsize`.
        const pomSign = pair.fragmentShader.replace(
            /(nodeVar\d+) = \( \1 - (nodeConst\d+) \);/g,
            "$1 = ( $1 + $2 );"
        );
        const swapped = pair.fragmentShader.replace(
            /clamp\( (nodeVar\d+), (nodeConst\d+), (nodeConst\d+) \);/,
            "clamp( $1, $3, $2 );"
        );
        // Re-add the old incorrect `1 - V` flip at both atlas sampling sites.
        const readdFlip = pair.fragmentShader.replace(
            /vec2<f32>\( (\w+)\.x, \1\.y \)/g,
            "vec2<f32>( $1.x, ( 1.0 - $1.y ) )"
        );
        assert.notEqual(pomSign, pair.fragmentShader, "POM sign mutation must apply");
        assert.notEqual(swapped, pair.fragmentShader, "clamp mutation must apply");
        assert.notEqual(readdFlip, pair.fragmentShader, "re-added 1-V mutation must apply");

        let signSensitive = false;
        let clampSensitive = false;
        let flipSensitive = false;
        for (const cam of cameraCases(center)) {
            for (const vertexIndex of [0, 1, 4 * 9]) {
                const ctx = {
                    meta: withParallaxMode(meta, "iterative"),
                    cards,
                    vertexIndex,
                    objectToWorld: IDENT_MATRIX,
                    cameraWorld: cam.cameraWorld,
                    shadowToLightWorld: cam.shadowToLightWorld,
                    shadowPass: false,
                    pixelPosition: [320, 240] as TradbbVec2
                };
                const baseline = evaluateShaders({ ...ctx, shaders: pair });
                const mutSign = evaluateShaders({
                    ...ctx,
                    shaders: { ...pair, fragmentShader: pomSign }
                });
                if (
                    mutSign.atlasSamples.some(
                        (uv, i) =>
                            baseline.atlasSamples[i] !== undefined &&
                            (Math.abs(uv[0] - baseline.atlasSamples[i][0]) > 1e-3 ||
                                Math.abs(uv[1] - baseline.atlasSamples[i][1]) > 1e-3)
                    ) ||
                    Math.abs(mutSign.opacityMask - baseline.opacityMask) > 1e-3 ||
                    Math.abs(mutSign.uvFinal[0] - baseline.uvFinal[0]) > 1e-3 ||
                    Math.abs(mutSign.uvFinal[1] - baseline.uvFinal[1]) > 1e-3
                ) {
                    signSensitive = true;
                }
                const mutClamp = evaluateShaders({
                    ...ctx,
                    shaders: { ...pair, fragmentShader: swapped }
                });
                if (
                    Math.abs(mutClamp.uvFinal[0] - baseline.cpu.uvFinal[0]) > 1e-3 ||
                    Math.abs(mutClamp.uvFinal[1] - baseline.cpu.uvFinal[1]) > 1e-3
                ) {
                    clampSensitive = true;
                }
                const mutFlip = evaluateShaders({
                    ...ctx,
                    shaders: { ...pair, fragmentShader: readdFlip }
                });
                if (
                    mutFlip.atlasSamples.some(
                        uv => Math.abs(uv[1] - ueUvToTextureUv(baseline.cpu.uvFinal)[1]) > 0.05
                    )
                ) {
                    flipSensitive = true;
                }
            }
        }
        assert.isTrue(signSensitive, "POM step sign mutation must break at least one case");
        assert.isTrue(clampSensitive, "clamp bounds mutation must break at least one case");
        assert.isTrue(flipSensitive, "re-added 1-V mutation must break at least one case");
    });

    it("keeps WGSL parity and instance-aligned top card for rot4 transforms", () => {
        const offset = meta.pivot.offsetVector;
        const centerWorld: TradbbVec3 = [offset[0], offset[1], offset[2]];
        const d = 2.4 * OBJECT_RADIUS;
        for (const inst of instanceCases()) {
            const instanceCenter = mulColumnMajor(inst.objectToWorld, centerWorld, true);
            const localZ = mulColumnMajor(inst.objectToWorld, [0, 0, 1], false);
            const zLen = Math.hypot(...localZ);
            const unitZ: TradbbVec3 = [localZ[0] / zLen, localZ[1] / zLen, localZ[2] / zLen];
            // Camera along the instance's own local +Z: top card is front-facing.
            const alongInstanceZ: TradbbVec3 = [
                instanceCenter[0] + unitZ[0] * d,
                instanceCenter[1] + unitZ[1] * d,
                instanceCenter[2] + unitZ[2] * d
            ];
            const cams = [
                ...cameraCases(instanceCenter),
                { name: "along-instance-z", cameraWorld: alongInstanceZ }
            ];
            for (const mode of permutations) {
                const pair = shaders.get(mode)!;
                for (const cam of cams) {
                    for (const vertexIndex of [0, 4 * 9]) {
                        const result = evaluateShaders({
                            meta: withParallaxMode(meta, mode),
                            cards,
                            vertexIndex,
                            objectToWorld: inst.objectToWorld,
                            cameraWorld: cam.cameraWorld,
                            shadowToLightWorld: SHADOW_TO_LIGHT,
                            shadowPass: false,
                            pixelPosition: [320, 240] as TradbbVec2,
                            shaders: pair
                        });
                        const label = `${inst.name}/${mode}/${cam.name}/v${vertexIndex}`;
                        if (
                            !Number.isFinite(result.cpu.uvFinal[0]) ||
                            !Number.isFinite(result.cpu.uvFinal[1])
                        ) {
                            assert.isTrue(
                                !Number.isFinite(result.uvFinal[0]) ||
                                    !Number.isFinite(result.uvFinal[1]),
                                `edge-on non-finite UVs ${label}`
                            );
                            continue;
                        }
                        assert.closeTo(
                            result.opacityMask,
                            result.cpu.opacityMask,
                            1e-3,
                            `mask ${label}`
                        );
                        assert.closeTo(
                            result.viewAngleDithering,
                            result.cpu.viewAngleDithering,
                            1e-3,
                            `VAD ${label}`
                        );
                        assert.closeTo(
                            result.parallaxMaskFinal,
                            result.cpu.parallaxMaskFinal,
                            1e-3,
                            `PMF ${label}`
                        );
                        assert.closeTo(
                            result.uvFinal[0],
                            result.cpu.uvFinal[0],
                            1e-3,
                            `UV.x ${label}`
                        );
                        assert.closeTo(
                            result.uvFinal[1],
                            result.cpu.uvFinal[1],
                            1e-3,
                            `UV.y ${label}`
                        );
                        // With identity modelWorldMatrix, the VS model-local
                        // output (instM * finalLocal) equals the RTE world pos.
                        for (let k = 0; k < 3; k++) {
                            assert.closeTo(
                                result.vertexFinalLocal[k],
                                result.cpu.finalWorld[k],
                                1e-3,
                                `WPO.${k} ${label}`
                            );
                        }
                        if (vertexIndex === 4 * 9 && cam.name === "along-instance-z") {
                            // Top-view card plane equals the instance's local +Z plane.
                            assert.closeTo(result.cpu.backFaceMask, 1, 1e-6, `top front ${label}`);
                            assert.closeTo(result.cpu.cosAlongZ, 1, 1e-3, `cosAlongZ ${label}`);
                            assert.closeTo(result.viewAngleDithering, 1, 1e-3, `top VAD ${label}`);
                            const m4 = new Matrix4().fromArray([...inst.objectToWorld]);
                            const nMat = new Matrix3().getNormalMatrix(m4);
                            const planeNormal = new Vector3(...cards.normal[4 * 9])
                                .applyMatrix3(nMat)
                                .normalize();
                            assert.closeTo(
                                planeNormal.dot(new Vector3(...unitZ)),
                                1,
                                1e-4,
                                `top card plane follows instance +Z ${label}`
                            );
                        }
                    }
                }
            }
        }
    });

    it("composes modelWorldMatrix and instanceMatrix into the VS output (three r187 setupPosition)", () => {
        // Non-zero tile anchor + non-unit instance transform (translation, yaw,
        // non-uniform scale): three r187 NodeMaterial.js:798-808 applies
        // instanceMatrix BEFORE positionNode, so the VS output must be model-local.
        const anchor: TradbbVec3 = [12.5, -7.25, 3.0];
        const modelWorldMatrix = new Matrix4().makeTranslation(...anchor).elements;
        const instM = makeInstanceMatrix(30, 0, [0.7, 0.8, 1.2], [1.5, -2.0, 0.4]);
        const objectToWorld = new Matrix4()
            .fromArray([...modelWorldMatrix])
            .multiply(new Matrix4().fromArray([...instM])).elements;
        const pair = compileTradbbShaders(withParallaxMode(meta, "none"), cards, anchor);

        // Structural guard against regressing to a pure instance-local output:
        // the final positionLocal assignment must multiply by the CSE'd
        // instanceMatrix mat4 (built from nodeAttribute4..7 or 5..8).
        const vsBody = mainBody(pair.vertexShader, "@vertex");
        const finalPosAssign = [...vsBody].reverse().find(l => l.startsWith("positionLocal = "));
        assert.isDefined(finalPosAssign, "VS positionLocal assignment not found");
        const instMatConst = finalPosAssign!.match(/\( (\w+) \* vec4<f32>/)?.[1];
        assert.isDefined(instMatConst, "VS output must apply instanceMatrix");
        const instMatDef = vsBody.find(l => l.startsWith(`let ${instMatConst} = mat4x4<f32>(`));
        assert.isDefined(instMatDef, "instanceMatrix construction not found");
        const instAttrIndices = [...instMatDef!.matchAll(/nodeAttribute(\d+)/g)].map(m =>
            Number(m[1])
        );
        assert.equal(instAttrIndices.length, 4);
        assert.isAtLeast(
            instAttrIndices[0],
            4,
            "instanceMatrix must be separate from modelWorldMatrix"
        );
        assert.include(
            vsBody.join("\n"),
            `object.${
                detectUniformRoles(pair.vertexShader, pair.fragmentShader).modelWorldMatrix
            } * ${instMatConst}`,
            "world-space UE math must compose modelWorldMatrix * instanceMatrix"
        );

        const offset = meta.pivot.offsetVector;
        const centerWorld = mulColumnMajor(objectToWorld, [offset[0], offset[1], offset[2]], true);
        const d = 2.4 * OBJECT_RADIUS;
        const cameraWorld: TradbbVec3 = [centerWorld[0] - d, centerWorld[1], centerWorld[2]];
        for (const vertexIndex of [0, 4 * 9]) {
            const result = evaluateShaders({
                meta: withParallaxMode(meta, "none"),
                cards,
                vertexIndex,
                objectToWorld: [...objectToWorld],
                modelWorldMatrix: [...modelWorldMatrix],
                instanceMatrix: instM,
                cameraWorld,
                shadowToLightWorld: SHADOW_TO_LIGHT,
                shadowPass: false,
                pixelPosition: [320, 240] as TradbbVec2,
                shaders: pair
            });
            assert.closeTo(
                result.opacityMask,
                result.cpu.opacityMask,
                1e-4,
                `opacityMask with anchor v${vertexIndex}`
            );
            const invObjectToWorld = new Matrix4().fromArray([...objectToWorld]).invert().elements;
            const expectedFinalLocal = mulColumnMajor(
                invObjectToWorld,
                asVec3(result.cpu.finalWorld),
                true
            );
            const expectedModelLocal = mulColumnMajor(instM, expectedFinalLocal, true);
            for (let k = 0; k < 3; k++) {
                assert.closeTo(
                    result.vertexFinalLocal[k],
                    expectedModelLocal[k],
                    1e-4,
                    `VS model-local.${k} v${vertexIndex}`
                );
            }
            assert.isAbove(
                Math.hypot(
                    result.vertexFinalLocal[0] - expectedFinalLocal[0],
                    result.vertexFinalLocal[1] - expectedFinalLocal[1],
                    result.vertexFinalLocal[2] - expectedFinalLocal[2]
                ),
                0.1,
                `VS output must not be pure instance-local v${vertexIndex}`
            );
            // Clip position = identity projection * modelViewMatrix *
            // vec4(modelLocal, 1) with identity cameraViewMatrix; equals the
            // RTE world position computed analytically by the CPU twin.
            assert.closeTo(result.vertexClipPosition.length, 4, 1e-6);
            for (let k = 0; k < 3; k++) {
                assert.closeTo(
                    result.vertexClipPosition[k],
                    result.cpu.finalWorld[k],
                    1e-4,
                    `clip/world.${k} v${vertexIndex}`
                );
            }
            assert.closeTo(result.vertexClipPosition[3], 1, 1e-6);
        }
    });

    it("decouples POM step count from the 0.08 m backfacingQuadBias", () => {
        const center = meta.pivot.offsetVector;
        const d = 2.4 * OBJECT_RADIUS;
        const pair = shaders.get("iterative")!;
        const withBias = (bias: number): ImpostorMeta => {
            const cfg = meta.traditionalBillboards!;
            return {
                ...meta,
                traditionalBillboards: {
                    ...cfg,
                    material: {
                        ...cfg.material,
                        parallaxMode: "iterative",
                        backfacingQuadBias: bias
                    }
                }
            };
        };
        const evalAt = (
            bias: number,
            vertexIndex: number,
            cameraWorld: TradbbVec3,
            shaderPair: ShaderPair = pair
        ) =>
            evaluateShaders({
                meta: withBias(bias),
                cards,
                vertexIndex,
                objectToWorld: IDENT_MATRIX,
                cameraWorld,
                shadowToLightWorld: SHADOW_TO_LIGHT,
                shadowPass: false,
                pixelPosition: [320, 240] as TradbbVec2,
                shaders: shaderPair
            });
        // Perpendicular incidence on the top card: Local75 -> 8.0, Local77 -> 1/8.
        const topCamera: TradbbVec3 = [center[0], center[1], center[2] + d];
        const perp = evalAt(0.08, 4 * 9, topCamera);
        assert.closeTo(perp.cpu.pomSteps, 8, 1e-6, "perpendicular POM steps = 8");
        assert.closeTo(perp.cpu.pomStepSize, 0.125, 1e-6, "perpendicular stepsize = 1/8");
        // Changing only backfacingQuadBias (0.08 m vs 8 cm) must not alter POM.
        const cmBias = evalAt(8, 4 * 9, topCamera);
        assert.closeTo(cmBias.cpu.pomSteps, perp.cpu.pomSteps, 1e-6);
        assert.closeTo(cmBias.cpu.pomStepSize, perp.cpu.pomStepSize, 1e-6);
        assert.closeTo(cmBias.uvFinal[0], perp.uvFinal[0], 1e-4);
        assert.closeTo(cmBias.uvFinal[1], perp.uvFinal[1], 1e-4);
        // Glancing incidence on side card 0 (camera in its plane): MaxSteps = 256.
        const glancing = evalAt(0.08, 0, topCamera);
        assert.closeTo(glancing.cpu.pomSteps, 256, 1e-6, "glancing POM steps = MaxSteps");
        assert.closeTo(glancing.cpu.pomStepSize, 1 / 256, 1e-6, "glancing stepsize = 1/MaxSteps");
        // 45-degree incidence: vertex sort bias = 0.08 * (1 - cos45) metres.
        const up45 = evalAt(0.08, 0, cameraCases(center)[1].cameraWorld);
        assert.closeTo(
            Math.hypot(...up45.cpu.wpoWorld),
            0.08 * (1 - Math.SQRT1_2),
            1e-5,
            "45-degree BackfacingSortBias magnitude in metres"
        );
        // Mutation check: feeding the 0.08 m sort bias into POM's literal 8.0
        // must break WGSL/CPU parity.
        const mutated = pair.fragmentShader.replace("mix( 256.0, 8.0", "mix( 256.0, 0.08");
        assert.notEqual(mutated, pair.fragmentShader, "POM literal mutation must apply");
        const obliqueCamera = cameraCases(center)[1].cameraWorld;
        const baseline = evalAt(0.08, 0, obliqueCamera);
        const mutResult = evalAt(0.08, 0, obliqueCamera, { ...pair, fragmentShader: mutated });
        assert.isTrue(
            mutResult.atlasSamples.some(
                (uv, i) =>
                    baseline.atlasSamples[i] !== undefined &&
                    (Math.abs(uv[0] - baseline.atlasSamples[i][0]) > 1e-4 ||
                        Math.abs(uv[1] - baseline.atlasSamples[i][1]) > 1e-4)
            ),
            "replacing POM literal 8.0 with backfacingQuadBias must break POM ray march"
        );
    });
});

function zeroForType(wgslType: string): TradbbValue {
    const vec = wgslType.match(/^vec([234])<f32>$/);
    if (vec) return Array(Number(vec[1])).fill(0);
    return 0;
}

function asScalarValue(v: TradbbValue): number {
    return typeof v === "number" ? v : v[0];
}

function asVec2(v: readonly number[]): TradbbVec2 {
    return [v[0], v[1]];
}

function asVec3(v: readonly number[]): TradbbVec3 {
    return [v[0], v[1], v[2]];
}
