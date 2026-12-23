/* Copyright (C) 2025 flywave.gl contributors */

import { assert } from "chai";
import { vec3, vec4 } from "three/tsl";
import {
    BufferGeometry,
    Float32BufferAttribute,
    InstancedMesh,
    Matrix3,
    Matrix4,
    type Node,
    MeshStandardNodeMaterial,
    PerspectiveCamera,
    Quaternion,
    Scene,
    Texture,
    Vector3,
    WebGPURenderer
} from "three/webgpu";

import {
    buildBillboardNormalNodes,
    buildBillboardV78NormalNodes,
    buildBillboardVertexNodes,
    createBillboardMaterial
} from "../src/hlod/BillboardMaterialFactory";
import {
    type BillboardOpacityInputs,
    BILLBOARD_COLLAPSE_THRESHOLD,
    BILLBOARD_K_NUMERATOR,
    BILLBOARD_OPACITY_BIAS,
    BILLBOARD_VIEW_PLUS_RIGHT_CAMERA,
    billboardCameraVectorToWorld,
    billboardDot,
    billboardNormalOutput,
    billboardNormalOutputV78,
    billboardOpacityScale,
    cardBasis,
    createBillboardCardGeometry,
    ueNormalize
} from "../src/hlod/BillboardMath";
import { type BillboardVec3, parseBillboardMeta } from "../src/hlod/BillboardMeta";
import { billboardMetaJson } from "./HlodBillboardFixture";
import { type WgslValue, asVec, WgslEvaluator } from "./HlodWgslEvaluator";

const N_TS: BillboardVec3 = [0.6, -0.4, 0.69314718056];

function compileShader(
    material: MeshStandardNodeMaterial,
    instanceMatrix = new Matrix4()
): {
    vertexShader: string;
    fragmentShader: string;
} {
    const meta = parseBillboardMeta(billboardMetaJson(), "oak.billboard.json");
    const geoData = createBillboardCardGeometry(meta);
    const mesh = new InstancedMesh(new BufferGeometry(), material, 1);
    mesh.geometry.setAttribute("position", new Float32BufferAttribute(geoData.positions, 3));
    mesh.geometry.setAttribute("normal", new Float32BufferAttribute(geoData.normals, 3));
    mesh.geometry.setAttribute("tangentX", new Float32BufferAttribute(geoData.tangentXs, 3));
    mesh.geometry.setAttribute("tangentY", new Float32BufferAttribute(geoData.tangentYs, 3));
    mesh.geometry.setAttribute("uv", new Float32BufferAttribute(geoData.uvs, 2));
    mesh.geometry.setIndex(geoData.indices);
    mesh.setMatrixAt(0, instanceMatrix);
    mesh.instanceMatrix.needsUpdate = true;

    const canvas = document.createElement("canvas");
    canvas.width = 8;
    canvas.height = 8;
    const renderer = new WebGPURenderer({ canvas });
    renderer.hasFeature = () => false;
    Object.assign(renderer, {
        _bindings: { getSharedBindGroup: <T>(group: T): T => group }
    });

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
    interface StubBackend {
        createNodeBuilder(object: InstancedMesh, renderer: WebGPURenderer): StubNodeBuilder;
        device: object;
    }
    const backend: StubBackend = Reflect.get<WebGPURenderer, string>(renderer, "backend");
    const builder = backend.createNodeBuilder(mesh, renderer);
    Object.assign(builder, { scene, material, camera, object: mesh });
    builder.context.material = material;
    builder.context.device = backend.device;
    builder.context.renderer = renderer;
    builder.build();
    return { vertexShader: builder.vertexShader, fragmentShader: builder.fragmentShader };
}

function compileBillboardShaders(instanceMatrix = new Matrix4()): {
    vertexShader: string;
    fragmentShader: string;
} {
    const meta = parseBillboardMeta(billboardMetaJson(), "oak.billboard.json");
    const bundle = createBillboardMaterial({
        meta,
        colorOpacity: new Texture(),
        normalRoughness: new Texture(),
        subsurface: null
    });
    const result = compileShader(bundle.material, instanceMatrix);
    bundle.dispose();
    return result;
}

/** Compiles the exported normal node graph into a probe material's WGSL. */
function compileNormalProbe(
    output: "normalTS" | "normalWorld",
    nTsValue: BillboardVec3 = N_TS
): string {
    const meta = parseBillboardMeta(billboardMetaJson(), "oak.billboard.json");
    const vertex = buildBillboardVertexNodes(meta);
    const normalNodes = buildBillboardNormalNodes({
        vV: vertex.V,
        vN: vertex.Nworld,
        vT: vertex.Tworld,
        vB: vertex.Bworld,
        nTs: vec3(...nTsValue)
    });
    const probe = new MeshStandardNodeMaterial();
    probe.positionNode = vertex.finalLocal;
    probe.colorNode = vec4(
        output === "normalTS" ? normalNodes.normalTS : normalNodes.normalWorld,
        1
    );
    return compileShader(probe).fragmentShader;
}

function letStatements(shader: string): Array<{ name: string; rhs: string }> {
    const start = shader.includes("@fragment")
        ? shader.indexOf("@fragment")
        : shader.indexOf("@vertex");
    const end = shader.indexOf("return ", start);
    return shader
        .slice(start, end >= 0 ? end : undefined)
        .split("\n")
        .map(l => l.trim())
        .map(l => l.match(/^let (nodeConst\d+) = (.+);$/))
        .filter((m): m is RegExpMatchArray => m !== null)
        .map(m => ({ name: m[1], rhs: m[2] }));
}

interface EvalCase {
    readonly V: BillboardVec3;
    readonly N: BillboardVec3;
    readonly nz: number;
}

function vertexOpacityEvalContext(view: EvalCase): BillboardOpacityInputs {
    const V = ueNormalize(view.V);
    const origin: BillboardVec3 = [12, -5, 3];
    const distance = 100;
    return {
        origin,
        cameraPosition: [
            origin[0] - V[0] * distance,
            origin[1] - V[1] * distance,
            origin[2] - V[2] * distance
        ],
        objectOrientation: [0, 0, 1],
        vertexNormalWS: view.N,
        vertexNormalLocalZ: view.nz,
        billboardCount: 8
    };
}

function matrixColumn(m: Matrix4, column: number): BillboardVec3 {
    const e = m.elements;
    return [e[column * 4], e[column * 4 + 1], e[column * 4 + 2]];
}

function vec3Of(v: Vector3): BillboardVec3 {
    return [v.x, v.y, v.z];
}

/** Absolute local axis in world space from the instance quaternion (three.js). */
function rotatedAxis(q: Quaternion, axis: BillboardVec3): BillboardVec3 {
    return vec3Of(new Vector3(...axis).applyQuaternion(q).normalize());
}

/** `Transform_0` World->Local vector transform: full inverse linear matrix. */
function worldToLocalZ(m: Matrix4, worldNormal: BillboardVec3): number {
    return new Vector3(...worldNormal).applyMatrix3(new Matrix3().setFromMatrix4(m).invert()).z;
}

function opacityInputsForMatrix(
    m: Matrix4,
    Vraw: BillboardVec3,
    worldNormal: BillboardVec3
): BillboardOpacityInputs {
    const V = ueNormalize(Vraw);
    const origin = matrixColumn(m, 3);
    const distance = 100;
    return {
        origin,
        cameraPosition: [
            origin[0] - V[0] * distance,
            origin[1] - V[1] * distance,
            origin[2] - V[2] * distance
        ],
        objectOrientation: ueNormalize(matrixColumn(m, 2)),
        vertexNormalWS: worldNormal,
        vertexNormalLocalZ: worldToLocalZ(m, worldNormal),
        billboardCount: 8
    };
}

/**
 * Evaluates the compiled WGSL `ObjectOrientation` normalization from the raw
 * scaled column 2 of the instance matrix; never substitutes a CPU-computed A.
 */
function evalWgslA(vertexShader: string, m: Matrix4): BillboardVec3 {
    const body = vertexShader.slice(
        vertexShader.indexOf("@vertex"),
        vertexShader.indexOf("return varyings;")
    );
    const aStmt = letStatements(body).find(s =>
        /^\( nodeConst1\[\s*2u\s*\]\.xyz \* vec3<f32>\( inverseSqrt\(/.test(s.rhs)
    );
    assert.isDefined(aStmt, "compiled WGSL ObjectOrientation (column 2) statement missing");
    const expr = aStmt!.rhs.replace(/nodeConst1\[\s*2u\s*\]\.xyz/g, "Araw");
    const env = new Map<string, WgslValue>([["Araw", [...matrixColumn(m, 2)]]]);
    const v = asVec(new WgslEvaluator(env).evaluate(expr), 3);
    return [v[0], v[1], v[2]];
}

/**
 * Evaluates the compiled WGSL vertex-stage `OpacityScale` chain. Base inputs
 * (raw O - CameraPositionWS, raw object +Z axis, Nworld and n_z) come from the
 * CPU twin; every arithmetic step from `Normalize` through `Saturate` is read
 * from the generated WGSL statements (no hand-written replica of the formula).
 */
function evalWgslOpacityScale(
    vertexShader: string,
    inputs: BillboardOpacityInputs
): { opacityScale: number; d: number; c: number; collapseBranch: boolean } {
    const body = vertexShader.slice(
        vertexShader.indexOf("@vertex"),
        vertexShader.indexOf("return varyings;")
    );
    const statements = letStatements(body);
    const env = new Map<string, WgslValue>();
    const originMinusCam: BillboardVec3 = [
        inputs.origin[0] - inputs.cameraPosition[0],
        inputs.origin[1] - inputs.cameraPosition[1],
        inputs.origin[2] - inputs.cameraPosition[2]
    ];
    const Araw: BillboardVec3 = [...inputs.objectOrientation];
    assert.match(
        body,
        /nodeConst1\[\s*2u\s*\]\.xyz/,
        "ObjectOrientation must read instance local +Z (column 2), not +Y (column 1)"
    );
    assert.notMatch(body, /\( nodeConst1\[\s*1u\s*\]\.xyz \* vec3<f32>\( inverseSqrt\(/);
    // Matrix-derived values bound from the CPU twin:
    env.set("nodeConst2", [...originMinusCam]);
    env.set("Araw", [...Araw]);
    env.set("nodeConst10", [...inputs.vertexNormalWS]);
    env.set("nzTerm", [inputs.vertexNormalLocalZ]);
    const matrixStages = new Set([
        "nodeConst0",
        "nodeConst1",
        "nodeConst7",
        "nodeConst8",
        "nodeConst9",
        "nodeConst10"
    ]);

    for (const { name, rhs } of statements) {
        if (matrixStages.has(name)) continue;
        // Column-major WGSL matrix indexing and the local inverse transform
        // are bound to their CPU-twin equivalents.
        const expr = rhs
            .replace(/nodeConst1\[\s*2u\s*\]\.xyz/g, "Araw")
            .replace(/\(\s*nodeConst7\s*\*\s*nodeConst10\s*\)\.z/g, "nzTerm");
        if (expr.includes("[") || expr.includes("nodeUniform")) continue;
        try {
            env.set(name, new WgslEvaluator(env).evaluate(expr));
        } catch (err) {
            throw new Error(`${(err as Error).message} | let ${name} = ${expr};`);
        }
    }

    // Fail loudly if the generated WGSL no longer carries the UE constants.
    assert.include(body, String(BILLBOARD_K_NUMERATOR / inputs.billboardCount));
    assert.include(body, `+ ${BILLBOARD_OPACITY_BIAS}`);
    assert.include(body, `> ${BILLBOARD_COLLAPSE_THRESHOLD}`);
    assert.include(body, "1e-12"); // UE Normalize rsqrt guard
    const opacityStmt = statements.find(s => s.rhs.includes(`+ ${BILLBOARD_OPACITY_BIAS}`));
    assert.isDefined(opacityStmt, "compiled WGSL opacityScale statement missing");
    const opacityScale = asVec(env.get(opacityStmt!.name)!, 1)[0];

    const dStmt = statements.find(
        s => s.rhs.includes("inverseSqrt") && s.rhs.includes("nodeConst10")
    );
    assert.isDefined(dStmt, "compiled WGSL d expression missing");
    const d = asVec(new WgslEvaluator(env).evaluate(dStmt!.rhs), 1)[0];
    const cStmt = statements.find(s => /^dot\( nodeConst4, nodeConst3 \)$/.test(s.rhs));
    assert.isDefined(cStmt, "compiled WGSL c expression missing");
    const c = asVec(new WgslEvaluator(env).evaluate(cStmt!.rhs), 1)[0];

    const ifMatch = body.match(/if \( \( (\w+) > 0\.1 \) \)/);
    assert.isNotNull(ifMatch, "collapse threshold branch missing");
    assert.equal(ifMatch![1], opacityStmt!.name);
    assert.match(
        body,
        /nodeVar0 = \( - \( nodeConst1 \* vec4<f32>\( position, 1\.0 \) \)\.xyz \);/
    );
    return { opacityScale, d, c, collapseBranch: !(opacityScale > 0.1) };
}

interface NormalEvalContext {
    readonly T: BillboardVec3;
    readonly B: BillboardVec3;
    readonly N: BillboardVec3;
    readonly V: BillboardVec3;
    readonly viewPlusWorld: BillboardVec3;
}

/**
 * Evaluates the compiled WGSL normal-output probe. Matrix-derived world basis
 * vectors and V are bound from the CPU twin; every `Transform`/`Multiply`/
 * `Add`/`Normalize` expression is read from the generated WGSL statements.
 */
function evalWgslNormalProbe(fragmentShader: string, ctx: NormalEvalContext): number[] {
    const shaderLines = fragmentShader.split("\n");
    const colorLine = shaderLines.find(l =>
        /DiffuseColor = vec4<f32>\( \( .+ \* vec3<f32>\( inverseSqrt\(/.test(l)
    );
    assert.isDefined(colorLine, "normalized normal output statement missing");
    const colorLineIndex = shaderLines.indexOf(colorLine!);
    const statements = letStatements(shaderLines.slice(0, colorLineIndex).join("\n"));
    const env = new Map<string, WgslValue>();
    const viewPlusStmt = statements.find(s => s.rhs.startsWith("vec2<f32>( dot("));
    assert.isDefined(viewPlusStmt, "View->Tangent (1,1,0) WGSL statement missing");
    const captured = [...viewPlusStmt!.rhs.matchAll(/, (\w+) \)/g)].map(m => m[1]);
    assert.equal(captured.length, 2, `cannot parse View->Tangent statement: ${viewPlusStmt!.rhs}`);
    const [T, B] = captured;
    env.set(T, [...ctx.T]);
    env.set(B, [...ctx.B]);
    env.set(viewPlusStmt!.name, [
        billboardDot(ctx.viewPlusWorld, ctx.T),
        billboardDot(ctx.viewPlusWorld, ctx.B)
    ]);

    // Locate `V = ueNormalize(O - cameraPosition)` and the world-space normal
    // matrix transform. The matrix-derived Nworld is bound as a unit vector:
    // the inline UE rsqrt normalisation in WGSL leaves it unchanged.
    const rawVStmt = statements.find(s => s.rhs.includes("- render.cameraPosition )"));
    assert.isDefined(rawVStmt, "O - CameraPositionWS statement missing");
    const vStmt = statements.find(s =>
        new RegExp(`^\\( ${rawVStmt!.name} \\* vec3<f32>\\( inverseSqrt\\(`).test(s.rhs)
    );
    assert.isDefined(vStmt, "UE Normalize(V) statement missing");
    env.set(vStmt!.name, [...ctx.V]);

    const nMatStmt = statements.find(s => s.rhs.includes("transpose( tsl_inverse_mat3("));
    assert.isDefined(nMatStmt, "world normal matrix statement missing");
    const rawNStmt = statements.find(s => s.rhs.includes(`${nMatStmt!.name}[`));
    assert.isDefined(rawNStmt, "world normal transform statement missing");
    env.set(rawNStmt!.name, [...ctx.N]);

    for (const { name, rhs } of statements) {
        if (env.has(name)) continue;
        if (
            rhs.includes("[") ||
            rhs.includes("nodeUniform") ||
            rhs.includes("tsl_inverse_mat3") ||
            rhs.includes("transpose(") ||
            rhs.includes("mat3x3") ||
            rhs.includes("mat4x4") ||
            rhs.includes("dpdx") ||
            rhs.includes("dpdy")
        ) {
            continue;
        }
        // Statements whose inputs are matrix-derived (not bound) are skipped;
        // the final normal expression must evaluate completely without them.
        const refs = [...rhs.matchAll(/\bnodeConst\d+\b/g)].map(m => m[0]);
        if (refs.some(ref => !env.has(ref))) continue;
        try {
            env.set(name, new WgslEvaluator(env).evaluate(rhs));
        } catch (err) {
            throw new Error(`${(err as Error).message} | let ${name} = ${rhs};`);
        }
    }

    // Final DiffuseColor normalizes the raw output with the UE rsqrt form.
    const raw = colorLine!.match(
        /DiffuseColor = vec4<f32>\( \( (.+) \* vec3<f32>\( inverseSqrt\(/
    )!;
    let normalRaw: number[];
    try {
        normalRaw = asVec(new WgslEvaluator(env).evaluate(raw[1]), 3);
    } catch (err) {
        throw new Error(
            `${(err as Error).message} | normal raw = ${raw[1]} | env=${JSON.stringify([
                ...env
            ])} | stmts=${statements.map(s => s.name).join(",")} | around=${JSON.stringify(
                shaderLines.slice(colorLineIndex - 2, colorLineIndex + 2)
            )}`
        );
    }
    return [...ueNormalize([normalRaw[0], normalRaw[1], normalRaw[2]])];
}

function compileV78NormalProbe(nTsValue: BillboardVec3 = N_TS): string {
    const meta = parseBillboardMeta(billboardMetaJson());
    const vertex = buildBillboardVertexNodes(meta);
    const normalWorld = buildBillboardV78NormalNodes({
        vT: vertex.Tworld,
        vB: vertex.Bworld,
        vN: vertex.Nworld,
        nTs: vec3(...nTsValue)
    });
    const probe = new MeshStandardNodeMaterial();
    probe.positionNode = vertex.finalLocal;
    probe.colorNode = vec4(normalWorld, 1);
    return compileShader(probe).fragmentShader;
}

interface V78NormalEvalContext {
    readonly T: BillboardVec3;
    readonly B: BillboardVec3;
    readonly N: BillboardVec3;
    readonly worldPositionCameraRelative: BillboardVec3;
}

/**
 * Evaluates the compiled WGSL `SpeedTreeBillboardNormals` probe. World basis
 * vectors and the camera-relative world position are read from the generated
 * statements; every arithmetic step comes from the compiled WGSL expression.
 */
function evalWgslV78NormalProbe(
    fragmentShader: string,
    ctx: V78NormalEvalContext,
    nTs: BillboardVec3
): number[] {
    const shaderLines = fragmentShader.split("\n");
    const colorLine = shaderLines.find(l =>
        /DiffuseColor = vec4<f32>\( \( .+ \* vec3<f32>\( inverseSqrt\(/.test(l)
    );
    assert.isDefined(colorLine, "normalized world normal output statement missing");
    const colorLineIndex = shaderLines.indexOf(colorLine!);
    const statements = letStatements(shaderLines.slice(0, colorLineIndex).join("\n"));
    const addStmt = statements.find(s => s.rhs.includes("* -1.0") && s.rhs.includes("inverseSqrt"));
    assert.isDefined(addStmt, "Add_3 (Transform + (-nTs.z)*V) WGSL statement missing");
    assert.include(addStmt!.rhs, "1e-12", "UE Normalize rsqrt guard missing");
    assert.match(colorLine!, new RegExp(`DiffuseColor = vec4<f32>\\( \\( ${addStmt!.name} \\*`));
    const wpStmt = statements.find(s => s.rhs === "( v_positionWorld - render.cameraPosition )");
    assert.isDefined(wpStmt, "WorldPosition_1 WPT_CameraRelative statement missing");
    const appendStmt = statements.find(s =>
        /^vec3<f32>\( vec3<f32>\( .+ \)\.x, vec3<f32>\( .+ \)\.y, 0\.0 \)$/.test(s.rhs)
    );
    assert.isDefined(appendStmt, "AppendVector_3 (nTs.rg, Constant_3=0) statement missing");
    const handles = [...addStmt!.rhs.matchAll(/\( (\w+) \* vec3<f32>\( inverseSqrt\(/g)].map(
        m => m[1]
    );
    assert.equal(handles.length, 4, `expected T/B/N/WP handles in ${addStmt!.rhs}`);
    const [tName, bName, nName, wpName] = handles;
    assert.equal(wpName, wpStmt!.name, "camera-relative world position must feed Multiply_6");
    const env = new Map<string, WgslValue>([
        [tName, [...ctx.T]],
        [bName, [...ctx.B]],
        [nName, [...ctx.N]],
        [wpName, [...ctx.worldPositionCameraRelative]],
        [appendStmt!.name, [nTs[0], nTs[1], 0]]
    ]);
    const raw = asVec(new WgslEvaluator(env).evaluate(addStmt!.rhs), 3);
    return [...ueNormalize([raw[0], raw[1], raw[2]])];
}

describe("HlodBillboardShader WGSL numeric parity", () => {
    it("selects the v7-v8 world-space normal branch from material.normalMode", () => {
        const v78 = parseBillboardMeta(billboardMetaJson(8, true, "v7-v8"));
        const v9 = parseBillboardMeta(billboardMetaJson(8, true, "v9"));
        const bundle78 = createBillboardMaterial({
            meta: v78,
            colorOpacity: new Texture(),
            normalRoughness: new Texture(),
            subsurface: null
        });
        const bundle9 = createBillboardMaterial({
            meta: v9,
            colorOpacity: new Texture(),
            normalRoughness: new Texture(),
            subsurface: null
        });
        // The material's `normalNode` is consumed by the lighting model; compile
        // it as a probe's color to inspect the exact generated normal formula.
        const probe78 = new MeshStandardNodeMaterial();
        probe78.positionNode = bundle78.material.positionNode;
        // @types/three types normalNode as generic `Node`; both factories assign a
        // vec3 view-space normal, and we guard the nullable field without `!`.
        const normal78 = bundle78.material.normalNode as Node<"vec3"> | null;
        const normal9 = bundle9.material.normalNode as Node<"vec3"> | null;
        probe78.colorNode = vec4(normal78 ?? vec3(0, 0, 1), 1);
        const probe9 = new MeshStandardNodeMaterial();
        probe9.positionNode = bundle9.material.positionNode;
        probe9.colorNode = vec4(normal9 ?? vec3(0, 0, 1), 1);
        const shader78 = compileShader(probe78).fragmentShader;
        const shader9 = compileShader(probe9).fragmentShader;
        bundle78.dispose();
        bundle9.dispose();
        assert.include(
            shader78,
            "v_positionWorld - render.cameraPosition",
            "v78 must use camera-relative position"
        );
        assert.include(shader78, "* -1.0");
        assert.notInclude(shader78, "render.cameraWorldMatrix");
        assert.include(shader9, "render.cameraWorldMatrix");
        assert.notInclude(shader9, "v_positionWorld - render.cameraPosition");
    });

    it("matches the CPU v7-v8 NormalWS twin from compiled WGSL (tilted + non-uniform scale)", () => {
        // Absolute world basis for a 12deg X tilt with scale (0.9,1.1,1.05),
        // matching the compiled vertex-stage T/B/N computation.
        const c = Math.cos((12 * Math.PI) / 180);
        const s = Math.sin((12 * Math.PI) / 180);
        const T: BillboardVec3 = [0, c, s];
        const B: BillboardVec3 = [0, s, -c];
        const N: BillboardVec3 = [-1, 0, 0];
        const A: BillboardVec3 = [0, -s, c];
        const nTs: BillboardVec3 = [0.4, -0.3, 0.8660254037844386];
        const cases: ReadonlyArray<{
            readonly label: string;
            readonly toPixel: BillboardVec3;
            readonly expected: BillboardVec3;
        }> = [
            {
                label: "camera along card front normal",
                toPixel: [-N[0], -N[1], -N[2]],
                expected: [-0.866025, 0.328886, 0.376609]
            },
            {
                label: "camera along tilted local +Z",
                toPixel: [-A[0], -A[1], -A[2]],
                expected: [0, 0.120731, 0.992685]
            }
        ];
        const shader = compileV78NormalProbe(nTs);
        for (const { label, toPixel, expected } of cases) {
            const ctx: V78NormalEvalContext = {
                T,
                B,
                N,
                worldPositionCameraRelative: [toPixel[0] * 100, toPixel[1] * 100, toPixel[2] * 100]
            };
            const cpu = billboardNormalOutputV78({
                nTs,
                T,
                B,
                N,
                worldPositionCameraRelative: ctx.worldPositionCameraRelative
            });
            const wgsl = evalWgslV78NormalProbe(shader, ctx, nTs);
            for (let i = 0; i < 3; i++) {
                assert.closeTo(wgsl[i], cpu.worldNormal[i], 1e-5, `${label} CPU mismatch [${i}]`);
                assert.closeTo(wgsl[i], expected[i], 1e-5, `${label} absolute [${i}]`);
            }
        }
        // Symbol check with a flat normal map (0,0,1) looking straight at the card.
        const flat = evalWgslV78NormalProbe(
            compileV78NormalProbe([0, 0, 1]),
            { T, B, N, worldPositionCameraRelative: [-N[0] * 100, -N[1] * 100, -N[2] * 100] },
            [0, 0, 1]
        );
        for (let i = 0; i < 3; i++) {
            assert.closeTo(flat[i], N[i], 1e-6, `flat normal map must face camera [${i}]`);
        }
    });

    const { vertexShader, fragmentShader } = compileBillboardShaders();

    it("compiles masked foliage WGSL with collapse branch, clip and screen door", () => {
        assert.match(fragmentShader, /@builtin\(\s*position\s*\)/);
        assert.include(fragmentShader, "textureSample(");
        assert.include(fragmentShader, "discard");
        assert.include(fragmentShader, "52.9829189"); // interleavedGradientNoise
        assert.include(fragmentShader, "vOpacityScale");
        assert.include(fragmentShader, "> 0.1");
        assert.isAtLeast(
            (vertexShader.match(/@location\(\s*\d+\s*\)\s*nodeAttribute\d+\s*:\s*vec4<f32>/g) ?? [])
                .length,
            4
        );
    });

    const views: ReadonlyArray<{ readonly label: string; readonly view: EvalCase }> = [
        { label: "level front-facing card", view: { V: [1, 0, 0], N: [-1, 0, 0], nz: 0 } },
        {
            label: "+45deg card",
            view: { V: [1, 0, 0], N: [-Math.SQRT1_2, Math.SQRT1_2, 0], nz: 0 }
        },
        {
            label: "-45deg card",
            view: { V: [1, 0, 0], N: [-Math.SQRT1_2, -Math.SQRT1_2, 0], nz: 0 }
        },
        {
            label: "67.5deg card (collapsed)",
            view: {
                V: [1, 0, 0],
                N: [-Math.cos((67.5 * Math.PI) / 180), Math.sin((67.5 * Math.PI) / 180), 0],
                nz: 0
            }
        },
        { label: "top-down side card", view: { V: [0, 0, -1], N: [-1, 0, 0], nz: 0 } },
        { label: "top-down top card", view: { V: [0, 0, -1], N: [0, 0, 1], nz: 1 } },
        {
            label: "60deg elevation side card",
            view: {
                V: [-Math.cos((60 * Math.PI) / 180), 0, -Math.sin((60 * Math.PI) / 180)],
                N: [-1, 0, 0],
                nz: 0
            }
        }
    ];

    for (const { label, view } of views) {
        it(`matches the CPU twin value-for-value (${label})`, () => {
            const inputs = vertexOpacityEvalContext(view);
            const cpu = billboardOpacityScale(inputs);
            const wgsl = evalWgslOpacityScale(vertexShader, inputs);
            assert.closeTo(wgsl.c, cpu.c, 1e-6, "c mismatch");
            assert.closeTo(wgsl.d, cpu.d, 1e-6, "d mismatch");
            assert.closeTo(wgsl.opacityScale, cpu.opacityScale, 1e-6, "OpacityScale mismatch");
            assert.equal(wgsl.collapseBranch, cpu.collapse);
        });
    }

    it("catches missing +0.02, c^4 and signed-d errors in the compiled WGSL", () => {
        assert.include(vertexShader, "+ 0.02");
        assert.include(vertexShader, "( nodeConst13 * nodeConst13 )"); // c^8, not c^4
        assert.include(vertexShader, "( nodeConst11 * nodeConst11 )"); // d*d, not signed d
        const inputs = vertexOpacityEvalContext({
            V: [-Math.cos(Math.PI / 3), 0, -Math.sin(Math.PI / 3)],
            N: [-1, 0, 0],
            nz: 0
        });
        const actual = evalWgslOpacityScale(vertexShader, inputs).opacityScale;
        const k = 1.75 / 8;
        const wrongNoBias = actual - BILLBOARD_OPACITY_BIAS;
        const wrongC4 = k * (1 - Math.sin(Math.PI / 3) ** 4) + BILLBOARD_OPACITY_BIAS;
        const wrongSignedD = -k * (1 - Math.sin(Math.PI / 3) ** 8) + BILLBOARD_OPACITY_BIAS;
        assert.isAbove(Math.abs(actual - wrongNoBias), 0.01);
        assert.isAbove(Math.abs(actual - wrongC4), 0.01);
        assert.isAbove(Math.abs(actual - wrongSignedD), 0.1);
    });

    it("clips the fragment with ColorOpacity.a * OpacityScale at 0.1", () => {
        const maskLine = fragmentShader
            .split("\n")
            .find(l =>
                /let nodeConst\d+ = \( \( nodeVar\d+\.w \* vOpacityScale \) > 0\.1 \);/.test(l)
            );
        assert.isDefined(maskLine, "compiled fragment OpacityMask comparison missing");
        const cmp = maskLine!.match(/= \((.+)\);$/)![1].trim();
        const parts = cmp.split(">");
        assert.equal(parts.length, 2);
        const lhs = parts[0].trim();
        const threshold = Number.parseFloat(parts[1].trim());
        assert.closeTo(threshold, 0.1, 1e-12);
        const evalMask = (alpha: number, opacityScale: number): number =>
            asVec(
                new WgslEvaluator(
                    new Map<string, WgslValue>([
                        ["nodeVar1", [1, 1, 1, alpha]],
                        ["vOpacityScale", [opacityScale]]
                    ])
                ).evaluate(lhs),
                1
            )[0];
        assert.isAbove(evalMask(0.5, 0.23875), threshold);
        assert.isAtMost(evalMask(0.5, 0.1), threshold); // 0.05 <= 0.1 -> discarded
        assert.isAtMost(evalMask(0.2, 0.23875), threshold); // 0.04775 <= 0.1 -> discarded
    });

    it("emits Transform_3 as three camera (1,0,-1) = UE ViewForward+ViewRight", () => {
        const fragment = compileNormalProbe("normalTS");
        const match = fragment.match(
            /\( render\.cameraWorldMatrix \* vec4<f32>\( ([^)]+) \) \)\.xyz/
        );
        assert.isNotNull(
            match,
            `View->World constant-vector transform missing; vec4 statements:\n${fragment
                .split("\n")
                .filter(l => l.includes("vec4<f32>"))
                .join("\n")}`
        );
        const values = (match![1] as string).split(",").map(part => Number.parseFloat(part.trim()));
        assert.equal(values.length, 4, `unexpected vec4 literal: ${match![2]}`);
        for (let i = 0; i < 4; i++) {
            assert.closeTo(values[i], [...BILLBOARD_VIEW_PLUS_RIGHT_CAMERA, 0][i], 1e-6);
        }
        // Level Z-up camera looking +X: forward = (1,0,0), right = (0,-1,0),
        // up = (0,0,1), so the physical UE (1,1,0) vector is (1,-1,0) here.
        const world = billboardCameraVectorToWorld(
            BILLBOARD_VIEW_PLUS_RIGHT_CAMERA,
            [0, -1, 0],
            [0, 0, 1],
            [-1, 0, 0]
        );
        assert.closeTo(world[2], 0, 1e-12);
        assert.closeTo(billboardDot(world, [0, 0, -1]), 0, 1e-12); // dot(W, B) = 0
    });

    it("matches the CPU Normal output (tangent space and world space) from WGSL", () => {
        const T: BillboardVec3 = [0, 1, 0];
        const B: BillboardVec3 = [0, 0, -1];
        const N: BillboardVec3 = [-1, 0, 0];
        const V = ueNormalize([1, 0, 0]);
        // Level camera at -X looking +X: UE ViewForward+ViewRight = (1,-1,0),
        // giving dot(W,T) = -1, dot(W,B) = 0.
        const viewPlusWorld = billboardCameraVectorToWorld(
            BILLBOARD_VIEW_PLUS_RIGHT_CAMERA,
            [0, -1, 0],
            [0, 0, 1],
            [-1, 0, 0]
        );
        for (const nTs of [[0, 0, 1] as BillboardVec3, N_TS]) {
            const ctx = { T, B, N, V, viewPlusWorld };
            const cpu = billboardNormalOutput({
                nTs,
                T,
                B,
                N,
                V,
                viewPlusXYWorld: viewPlusWorld
            });
            const tangentProbe = evalWgslNormalProbe(compileNormalProbe("normalTS", nTs), ctx);
            const worldProbe = evalWgslNormalProbe(compileNormalProbe("normalWorld", nTs), ctx);
            for (let i = 0; i < 3; i++) {
                assert.closeTo(tangentProbe[i], cpu.tangentNormal[i], 1e-5, `tangentNormal[${i}]`);
                assert.closeTo(worldProbe[i], cpu.worldNormal[i], 1e-5, `worldNormal[${i}]`);
            }
            assert.closeTo(tangentProbe[1], 0, 1e-6, "level view must zero the image-down term");
            assert.closeTo(worldProbe[2], 0, 1e-6, "level view world normal must be horizontal");
            if (nTs[0] === 0 && nTs[1] === 0) {
                // normalTS = normalize((n.x, 0, n.z)) up to dot(W,T) = -1.
                for (let i = 0; i < 3; i++) {
                    assert.closeTo(tangentProbe[i], [-0, 0, 1][i], 1e-6);
                }
                for (let i = 0; i < 3; i++) {
                    assert.closeTo(worldProbe[i], N[i], 1e-6);
                }
            }
        }
    });

    // rot4 probe instance 4: 12deg tilt about X, non-uniform scale (0.9,1.1,1.05).
    const TILTED_QUAT = new Quaternion(0.10452846326765347, 0, 0, 0.9945218953682733);
    const tiltedMatrix = new Matrix4().compose(
        new Vector3(6, 16, 0),
        TILTED_QUAT,
        new Vector3(0.9, 1.1, 1.05)
    );
    const tiltedVertexShader = compileBillboardShaders(tiltedMatrix).vertexShader;
    const side6 = cardBasis(parseBillboardMeta(billboardMetaJson()).frames[6], 8);
    const topFrame = cardBasis(parseBillboardMeta(billboardMetaJson()).frames[8], 8);
    const elev20: BillboardVec3 = [0, Math.cos(Math.PI / 9), -Math.sin(Math.PI / 9)];

    it("derives ObjectOrientation from the tilted instance's local +Z column (absolute WGSL value)", () => {
        const expectedZ = rotatedAxis(TILTED_QUAT, [0, 0, 1]);
        const expectedY = rotatedAxis(TILTED_QUAT, [0, 1, 0]);
        const wgslA = evalWgslA(tiltedVertexShader, tiltedMatrix);
        for (let i = 0; i < 3; i++) {
            assert.closeTo(wgslA[i], expectedZ[i], 1e-5, `WGSL A[${i}] must be local +Z`);
        }
        assert.isAbove(
            Math.hypot(wgslA[0] - expectedY[0], wgslA[1] - expectedY[1], wgslA[2] - expectedY[2]),
            0.5,
            "A must not be the local +Y axis (old column-1 bug)"
        );
        const inputs = opacityInputsForMatrix(
            tiltedMatrix,
            elev20,
            rotatedAxis(TILTED_QUAT, side6.N)
        );
        for (let i = 0; i < 3; i++) {
            assert.closeTo(inputs.objectOrientation[i], expectedZ[i], 1e-6, `CPU A[${i}]`);
        }
        assert.closeTo(wgslA[0], inputs.objectOrientation[0], 1e-5);
        assert.closeTo(wgslA[1], inputs.objectOrientation[1], 1e-5);
        assert.closeTo(wgslA[2], inputs.objectOrientation[2], 1e-5);
        // Column-major matrix layout: column 3 is the instance origin.
        assert.deepEqual(matrixColumn(tiltedMatrix, 3), [6, 16, 0]);
    });

    it("keeps the facing side card visible and collapses the top card at 20deg elevation along +Y", () => {
        const expectedZ = rotatedAxis(TILTED_QUAT, [0, 0, 1]);
        const expectedY = rotatedAxis(TILTED_QUAT, [0, 1, 0]);
        const k = BILLBOARD_K_NUMERATOR / 8;
        const sideInputs = opacityInputsForMatrix(
            tiltedMatrix,
            elev20,
            rotatedAxis(TILTED_QUAT, side6.N)
        );
        const topInputs = opacityInputsForMatrix(
            tiltedMatrix,
            elev20,
            rotatedAxis(TILTED_QUAT, topFrame.N)
        );
        const cpuSide = billboardOpacityScale(sideInputs);
        const cpuTop = billboardOpacityScale(topInputs);
        const wgslSide = evalWgslOpacityScale(tiltedVertexShader, sideInputs);
        const wgslTop = evalWgslOpacityScale(tiltedVertexShader, topInputs);
        assert.closeTo(wgslSide.opacityScale, cpuSide.opacityScale, 1e-6);
        assert.closeTo(wgslTop.opacityScale, cpuTop.opacityScale, 1e-6);
        assert.closeTo(cpuSide.opacityScale, k + BILLBOARD_OPACITY_BIAS, 0.02);
        assert.isAbove(
            cpuSide.opacityScale,
            BILLBOARD_COLLAPSE_THRESHOLD,
            "side card must not collapse"
        );
        assert.closeTo(cpuTop.opacityScale, BILLBOARD_OPACITY_BIAS, 0.02);
        assert.isAtMost(
            cpuTop.opacityScale,
            BILLBOARD_COLLAPSE_THRESHOLD,
            "top card must collapse"
        );
        assert.isFalse(cpuSide.collapse);
        assert.isTrue(cpuTop.collapse);
        // The old local +Y orientation reproduces the floating-pancake failure:
        // facing side collapses and top card becomes visible.
        const wrongSide = billboardOpacityScale({ ...sideInputs, objectOrientation: expectedY });
        const wrongTop = billboardOpacityScale({ ...topInputs, objectOrientation: expectedY });
        assert.isTrue(wrongSide.collapse, "old local +Y orientation collapses the facing side");
        assert.isFalse(wrongTop.collapse, "old local +Y orientation shows the top card");
        assert.isAbove(wrongTop.opacityScale, 0.4);
        assert.closeTo(expectedZ[2], 0.9781476, 1e-6);
    });

    it("shows only the top card for the tilted instance in exact top-down view", () => {
        const down: BillboardVec3 = [0, 0, -1];
        const meta = parseBillboardMeta(billboardMetaJson());
        for (const frame of meta.frames) {
            const basis = cardBasis(frame, meta.sideViewCount);
            const nWorld = rotatedAxis(TILTED_QUAT, basis.N);
            const inputs = opacityInputsForMatrix(tiltedMatrix, down, nWorld);
            const cpu = billboardOpacityScale(inputs);
            const wgsl = evalWgslOpacityScale(tiltedVertexShader, inputs);
            assert.closeTo(wgsl.opacityScale, cpu.opacityScale, 1e-6, `frame ${frame.index}`);
            if (frame.kind === "top") {
                assert.isAbove(cpu.opacityScale, 0.8);
                assert.isFalse(cpu.collapse);
            } else {
                assert.isAtMost(cpu.opacityScale, 0.06, `side frame ${frame.index} must collapse`);
                assert.isTrue(cpu.collapse);
            }
        }
    });

    it("keeps UE's full-inverse World->Local scale in n_z for scale (0.7,0.7,1.25)", () => {
        // rot4 probe instance 2: yaw 30deg, non-uniform scale (0.7,0.7,1.25).
        const q = new Quaternion(0, 0, 0.25881904510252074, 0.9659258262890683);
        const m = new Matrix4().compose(new Vector3(-14, 8, 0), q, new Vector3(0.7, 0.7, 1.25));
        const inputs = opacityInputsForMatrix(m, [0, 0, -1], [0, 0, 1]);
        // UE HLSLMaterialTranslator.cpp:11344 + PrimitiveUniformShaderParametersBuilder.h:327,330:
        // GetWorldToLocal = LocalToRelativeWorld.Inverse() (includes scale), so n_z = 1/1.25.
        assert.closeTo(inputs.vertexNormalLocalZ, 0.8, 1e-6, "n_z must carry inverse Z scale");
        assert.isBelow(Math.abs(inputs.vertexNormalLocalZ - 1), 0.21, "no-scale n_z=1 is wrong");
        const cpu = billboardOpacityScale(inputs);
        const wgsl = evalWgslOpacityScale(compileBillboardShaders(m).vertexShader, inputs);
        assert.closeTo(wgsl.opacityScale, cpu.opacityScale, 1e-6);
        assert.isAbove(cpu.opacityScale, 0.8);
        assert.isFalse(cpu.collapse);
    });
});
