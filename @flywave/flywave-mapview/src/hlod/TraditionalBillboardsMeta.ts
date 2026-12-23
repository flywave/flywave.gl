/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Runtime contract for UE 5.9 ImpostorBaker tier 3 `traditional-billboards`
 * (9 fixed silhouette cards + 3x3 atlas).
 *
 * Truth anchors:
 * - `UE-tradbb-truth-report.md` T3: 81 vertices / 72 triangles, 9 cards x
 *   (1 center + 8 outline vertices), 8 fan triangles per card.
 * - `T5-progress.md` §1: atlas textures are `TA_WRAP` (repeat). The corrected
 *   atlas contract is `top-left-v-down`: PNG row 0 = frame y=0, every frame is
 *   upright, V increases downward, and the top-view card UV0 is offset by +2
 *   (wraps to cell (1,1) under RepeatWrapping).
 * - `hlsl/permutation_{MIP_True,NoParallax,SpriteVS}/BasePass{Pixel,Vertex}Shader.usf`:
 *   three compiled static-switch permutations of `M_Billboard`.
 *
 * All numbers in `cards.json` use the same units as `pivot` (metres in the
 * flywave runtime; the UE truth JSON is centimetres and is divided by 100 when
 * building fixtures).
 */

import { ImpostorContractError } from "./ImpostorMeta";

export type TraditionalBillboardsRowOrder = "top-left-v-down";
export type TraditionalBillboardsWrap = "repeat";

export interface TraditionalBillboardsCardsRef {
    readonly url: string;
    readonly cardCount: 9;
    readonly vertexCount: 81;
    readonly triangleCount: 72;
}

export interface TraditionalBillboardsAtlasConfig {
    readonly rowOrder: TraditionalBillboardsRowOrder;
    readonly wrap: TraditionalBillboardsWrap;
}

export interface TraditionalBillboardsMaterialConfig {
    readonly opacityMaskClipValue: number;
    readonly maskOffset: number;
    readonly doubleSided: boolean;
    readonly shadingModel: "two-sided-foliage";
    readonly constantSpecular: number;
    readonly constantRoughness: number;
    readonly constantOpacity: number;
    /** UE `Parallax Mode`: none | single-sample (BumpOffset) | iterative (POM). */
    readonly parallaxMode: "none" | "single-sample" | "iterative";
    readonly multiIterationParallax: boolean;
    readonly bumpOffsetParallax: boolean;
    readonly useSpriteVertexShader: boolean;
    readonly maxSteps: number;
    readonly enableParallax: number;
    readonly spriteExpansion: number;
    readonly referencePlaneSides: number;
    readonly referencePlaneTop: number;
    readonly backfaceSideThreshold: number;
    readonly backfaceTopThreshold: number;
    readonly backfacingQuadBias: number;
    readonly ditherSideExponent: number;
    readonly ditherTopExponent: number;
    readonly shadowDithering: number;
    readonly scatterMaskMin: number;
    readonly scatterMaskLength: number;
    readonly subsurfaceColor: readonly [number, number, number, number];
}

export interface TraditionalBillboardsConfig {
    readonly cards: TraditionalBillboardsCardsRef;
    readonly atlas: TraditionalBillboardsAtlasConfig;
    readonly material: TraditionalBillboardsMaterialConfig;
}

export interface TraditionalBillboardsCards {
    readonly version: 1;
    readonly species: string;
    readonly cardCount: 9;
    readonly verticesPerCard: 9;
    readonly position: readonly (readonly [number, number, number])[];
    readonly normal: readonly (readonly [number, number, number])[];
    readonly tangentX: readonly (readonly [number, number, number])[];
    readonly flipTangentY: readonly boolean[];
    /** UV0 with V down (top-left atlas origin); top-view card carries +2. */
    readonly uv0: readonly (readonly [number, number])[];
    readonly index: readonly (readonly [number, number, number])[];
}

type JsonObject = Record<string, unknown>;

function fail(path: string, message: string): never {
    throw new ImpostorContractError(path, message);
}

function object(value: unknown, path: string): JsonObject {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        fail(path, `expected an object, got ${describe(value)}`);
    }
    return value as JsonObject;
}

function describe(value: unknown): string {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    if (Array.isArray(value)) return `array(${value.length})`;
    return typeof value;
}

function str(value: unknown, path: string): string {
    if (typeof value !== "string" || value.length === 0) {
        fail(path, `expected a non-empty string, got ${describe(value)}`);
    }
    return value;
}

function num(value: unknown, path: string): number {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        fail(path, `expected a finite number, got ${describe(value)}`);
    }
    return value;
}

function integer<T extends number = number>(value: unknown, path: string, expected?: T): T {
    const result = num(value, path);
    if (!Number.isInteger(result)) fail(path, `expected an integer, got ${result}`);
    if (expected !== undefined && result !== expected) {
        fail(path, `expected ${expected}, got ${result}`);
    }
    return result as T;
}

function boolean(value: unknown, path: string): boolean {
    if (typeof value !== "boolean") fail(path, `expected a boolean, got ${describe(value)}`);
    return value;
}

function enumOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
    if (typeof value !== "string" || !allowed.includes(value as T)) {
        fail(path, `expected one of ${allowed.map(e => `"${e}"`).join(" | ")}`);
    }
    return value as T;
}

function vec3(value: unknown, path: string): readonly [number, number, number] {
    if (!Array.isArray(value) || value.length !== 3) {
        fail(path, `expected [x, y, z], got ${describe(value)}`);
    }
    return [num(value[0], `${path}[0]`), num(value[1], `${path}[1]`), num(value[2], `${path}[2]`)];
}

function vec4(value: unknown, path: string): readonly [number, number, number, number] {
    if (!Array.isArray(value) || value.length !== 4) {
        fail(path, `expected [x, y, z, w], got ${describe(value)}`);
    }
    return [
        num(value[0], `${path}[0]`),
        num(value[1], `${path}[1]`),
        num(value[2], `${path}[2]`),
        num(value[3], `${path}[3]`)
    ];
}

function arrayOf(value: unknown, path: string, expectedLength: number): readonly unknown[] {
    if (!Array.isArray(value) || value.length !== expectedLength) {
        fail(path, `expected an array of length ${expectedLength}, got ${describe(value)}`);
    }
    return value;
}

function safeRelativeUrl(url: string, path: string): string {
    if (url.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) || url.startsWith("//")) {
        fail(path, `asset URL must be relative to its JSON directory: "${url}"`);
    }
    return url;
}

/** Parses the mandatory `traditionalBillboards` block of `impostor.json`. */
export function parseTraditionalBillboardsConfig(
    value: unknown,
    path = "impostor.json.traditionalBillboards"
): TraditionalBillboardsConfig {
    const root = object(value, path);

    const cardsObj = object(root.cards, `${path}.cards`);
    const cards: TraditionalBillboardsCardsRef = {
        url: safeRelativeUrl(str(cardsObj.url, `${path}.cards.url`), `${path}.cards.url`),
        cardCount: integer(cardsObj.cardCount, `${path}.cards.cardCount`, 9),
        vertexCount: integer(cardsObj.vertexCount, `${path}.cards.vertexCount`, 81),
        triangleCount: integer(cardsObj.triangleCount, `${path}.cards.triangleCount`, 72)
    };

    const atlasObj = object(root.atlas, `${path}.atlas`);
    const atlas: TraditionalBillboardsAtlasConfig = {
        rowOrder: enumOf(atlasObj.rowOrder, `${path}.atlas.rowOrder`, ["top-left-v-down"]),
        wrap: enumOf(atlasObj.wrap, `${path}.atlas.wrap`, ["repeat"])
    };

    const m = object(root.material, `${path}.material`);
    const p = `${path}.material`;
    const material: TraditionalBillboardsMaterialConfig = {
        opacityMaskClipValue: num(m.opacityMaskClipValue, `${p}.opacityMaskClipValue`),
        maskOffset: num(m.maskOffset, `${p}.maskOffset`),
        doubleSided: boolean(m.doubleSided, `${p}.doubleSided`),
        shadingModel: enumOf(m.shadingModel, `${p}.shadingModel`, ["two-sided-foliage"]),
        constantSpecular: num(m.constantSpecular, `${p}.constantSpecular`),
        constantRoughness: num(m.constantRoughness, `${p}.constantRoughness`),
        constantOpacity: num(m.constantOpacity, `${p}.constantOpacity`),
        parallaxMode: enumOf(m.parallaxMode, `${p}.parallaxMode`, [
            "none",
            "single-sample",
            "iterative"
        ]),
        multiIterationParallax: boolean(m.multiIterationParallax, `${p}.multiIterationParallax`),
        bumpOffsetParallax: boolean(m.bumpOffsetParallax, `${p}.bumpOffsetParallax`),
        useSpriteVertexShader: boolean(m.useSpriteVertexShader, `${p}.useSpriteVertexShader`),
        maxSteps: integer(m.maxSteps, `${p}.maxSteps`),
        enableParallax: num(m.enableParallax, `${p}.enableParallax`),
        spriteExpansion: num(m.spriteExpansion, `${p}.spriteExpansion`),
        referencePlaneSides: num(m.referencePlaneSides, `${p}.referencePlaneSides`),
        referencePlaneTop: num(m.referencePlaneTop, `${p}.referencePlaneTop`),
        backfaceSideThreshold: num(m.backfaceSideThreshold, `${p}.backfaceSideThreshold`),
        backfaceTopThreshold: num(m.backfaceTopThreshold, `${p}.backfaceTopThreshold`),
        backfacingQuadBias: num(m.backfacingQuadBias, `${p}.backfacingQuadBias`),
        ditherSideExponent: num(m.ditherSideExponent, `${p}.ditherSideExponent`),
        ditherTopExponent: num(m.ditherTopExponent, `${p}.ditherTopExponent`),
        shadowDithering: num(m.shadowDithering, `${p}.shadowDithering`),
        scatterMaskMin: num(m.scatterMaskMin, `${p}.scatterMaskMin`),
        scatterMaskLength: num(m.scatterMaskLength, `${p}.scatterMaskLength`),
        subsurfaceColor: vec4(m.subsurfaceColor, `${p}.subsurfaceColor`)
    };
    if (material.maxSteps < 1) fail(`${p}.maxSteps`, "expected a positive integer");
    return { cards, atlas, material };
}

/** Parses one `cards.json` with strict sizes, finite values and index bounds. */
export function parseTraditionalBillboardsCards(
    value: unknown,
    path = "cards.json"
): TraditionalBillboardsCards {
    const root = object(value, path);
    if (root.version !== 1) {
        fail(`${path}.version`, `unsupported cards version ${describe(root.version)} (expected 1)`);
    }
    const species = str(root.species, `${path}.species`);
    const cardCount = integer(root.cardCount, `${path}.cardCount`, 9);
    const verticesPerCard = integer(root.verticesPerCard, `${path}.verticesPerCard`, 9);
    const vertexCount = cardCount * verticesPerCard;
    // UE 9-card fan: 1 centre vertex + 8 outline vertices -> 8 triangles/card.
    const triangleCount = cardCount * (verticesPerCard - 1);

    const vertices = arrayOf(root.position, `${path}.position`, vertexCount);
    const positions: [number, number, number][] = [];
    for (let i = 0; i < vertexCount; i++) {
        positions.push([...vec3(vertices[i], `${path}.position[${i}]`)]);
    }
    const normals = arrayOf(root.normal, `${path}.normal`, vertexCount);
    const normalList: [number, number, number][] = [];
    for (let i = 0; i < vertexCount; i++) {
        normalList.push([...vec3(normals[i], `${path}.normal[${i}]`)]);
    }
    const tangents = arrayOf(root.tangentX, `${path}.tangentX`, vertexCount);
    const tangentList: [number, number, number][] = [];
    for (let i = 0; i < vertexCount; i++) {
        tangentList.push([...vec3(tangents[i], `${path}.tangentX[${i}]`)]);
    }
    const flips = arrayOf(root.flipTangentY, `${path}.flipTangentY`, vertexCount);
    const flipList = flips.map((entry, i) => boolean(entry, `${path}.flipTangentY[${i}]`));
    const uvs = arrayOf(root.uv0, `${path}.uv0`, vertexCount);
    const uvList: [number, number][] = [];
    for (let i = 0; i < vertexCount; i++) {
        const entry = arrayOf(uvs[i], `${path}.uv0[${i}]`, 2);
        // Top-left-v-down UV0: V increases downward; the top-view card exceeds 1.
        uvList.push([num(entry[0], `${path}.uv0[${i}][0]`), num(entry[1], `${path}.uv0[${i}][1]`)]);
    }
    const indices = arrayOf(root.index, `${path}.index`, triangleCount);
    const indexList: [number, number, number][] = [];
    for (let i = 0; i < triangleCount; i++) {
        const entry = arrayOf(indices[i], `${path}.index[${i}]`, 3);
        const tri: number[] = [];
        for (let c = 0; c < 3; c++) {
            const v = integer(entry[c], `${path}.index[${i}][${c}]`);
            if (v < 0 || v >= vertexCount) {
                fail(
                    `${path}.index[${i}][${c}]`,
                    `vertex index ${v} out of range 0..${vertexCount - 1}`
                );
            }
            tri.push(v);
        }
        indexList.push([tri[0], tri[1], tri[2]]);
    }
    return {
        version: 1,
        species,
        cardCount,
        verticesPerCard,
        position: positions,
        normal: normalList,
        tangentX: tangentList,
        flipTangentY: flipList,
        uv0: uvList,
        index: indexList
    };
}
