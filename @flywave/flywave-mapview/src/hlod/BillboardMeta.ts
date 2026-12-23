/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Runtime contract v1 for the C++ `flywave-hlod-tools` SpeedTree billboard bake
 * (`<species>.billboard.json`). Pinned with the C++ baker and editor; a mismatch
 * is rejected with the JSON path of the offending value instead of being
 * silently reinterpreted.
 *
 * `frames` are ordered side 0..sideViewCount-1 followed by the optional top-down
 * card. `uvRect = [leftU, bottomV, widthU, heightV]` uses top-down atlas V
 * (`flipY = false`, row 0 = image top): `bottomV` is the V at the card's bottom
 * edge and `heightV < 0`, so `UV = (leftU + x * widthU, bottomV + y * heightV)`
 * with x along `tangentX` from left to right and y from the card bottom edge to
 * its top edge.
 */

import {
    type ImpostorInstance,
    type ImpostorInstancesAsset,
    type ImpostorInstancesPayload,
    parseImpostorInstances
} from "./ImpostorMeta";

export type BillboardFrameKind = "side" | "top";
export type BillboardUpAxis = "z";
/** UE SpeedTree billboard Normal output variant; absent in metadata means legacy "v9". */
export type BillboardNormalMode = "v9" | "v7-v8";

export type BillboardVec3 = readonly [number, number, number];
export type BillboardUvRect = readonly [number, number, number, number];

export interface BillboardFrameMeta {
    readonly kind: BillboardFrameKind;
    readonly index: number;
    readonly yawDegrees: number | null;
    readonly normal: BillboardVec3;
    readonly tangentX: BillboardVec3;
    readonly uvRect: BillboardUvRect;
}

export interface BillboardMeta {
    readonly version: 1;
    readonly species: string;
    readonly upAxis: BillboardUpAxis;
    readonly sideViewCount: number;
    readonly includeTopDown: boolean;
    readonly bakerVersion: string | number;
    readonly card: {
        readonly width: number;
        readonly bottom: number;
        readonly top: number;
        readonly topCardHeight: number | null;
    };
    readonly atlas: {
        readonly columns: number;
        readonly rows: number;
        readonly frameSize: number;
    };
    readonly frames: readonly BillboardFrameMeta[];
    readonly textures: {
        readonly colorOpacity: string;
        readonly normalRoughness: string;
        readonly subsurface: string | null;
    };
    readonly material: {
        readonly opacityMaskClipValue: number;
        readonly twoSided: boolean;
        readonly shadingModel: "two-sided-foliage";
        readonly ditheredLodTransition: true;
        readonly castShadowAsMasked: false;
        readonly normalMode: BillboardNormalMode;
    };
}

export type BillboardInstance = ImpostorInstance;
export type BillboardInstancesAsset = ImpostorInstancesAsset;
export type BillboardInstancesPayload = ImpostorInstancesPayload;

/** The `.instances.json` payload is identical to the impostor contract. */
export const parseBillboardInstances = parseImpostorInstances;

export class BillboardContractError extends Error {
    readonly path: string;

    constructor(path: string, message: string) {
        super(`[hlod-billboard] ${path || "<document>"}: ${message}`);
        this.name = "BillboardContractError";
        this.path = path;
    }
}

type JsonObject = Record<string, unknown>;

function fail(path: string, message: string): never {
    throw new BillboardContractError(path, message);
}

function describe(value: unknown): string {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    if (Array.isArray(value)) return `array(${value.length})`;
    return typeof value;
}

function isObject(value: unknown): value is JsonObject {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown, path: string): JsonObject {
    if (!isObject(value)) {
        fail(path, `expected an object, got ${describe(value)}`);
    }
    return value;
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

function positive(value: unknown, path: string): number {
    const result = num(value, path);
    if (result <= 0) fail(path, `expected a positive number, got ${result}`);
    return result;
}

function integer(value: unknown, path: string): number {
    const result = num(value, path);
    if (!Number.isInteger(result)) fail(path, `expected an integer, got ${result}`);
    return result;
}

function bool(value: unknown, path: string): boolean {
    if (typeof value !== "boolean") {
        fail(path, `expected a boolean, got ${describe(value)}`);
    }
    return value;
}

function vec3(value: unknown, path: string): BillboardVec3 {
    if (!Array.isArray(value) || value.length !== 3) {
        fail(path, `expected [x, y, z], got ${describe(value)}`);
    }
    return [num(value[0], `${path}[0]`), num(value[1], `${path}[1]`), num(value[2], `${path}[2]`)];
}

function uvRect(value: unknown, path: string): BillboardUvRect {
    if (!Array.isArray(value) || value.length !== 4) {
        fail(path, `expected [leftU, bottomV, widthU, heightV], got ${describe(value)}`);
    }
    const left = num(value[0], `${path}[0]`);
    const bottom = num(value[1], `${path}[1]`);
    const width = positive(value[2], `${path}[2]`);
    // The baker's bottomV is the V at the card's bottom edge (top-down atlas),
    // so heightV is negative; only the two V edges must lie in [0, 1].
    const height = num(value[3], `${path}[3]`);
    const top = bottom + height;
    if (height === 0) fail(path, `expected a non-zero heightV, got ${height}`);
    if (
        left < -1e-6 ||
        bottom < -1e-6 ||
        top < -1e-6 ||
        left + width > 1 + 1e-6 ||
        bottom > 1 + 1e-6 ||
        top > 1 + 1e-6
    ) {
        fail(path, `uvRect [${left}, ${bottom}, ${width}, ${height}] exceeds unit atlas`);
    }
    return [left, bottom, width, height];
}

function nullableNumber(value: unknown, path: string): number | null {
    return value === null ? null : num(value, path);
}

function relativeUrl(value: unknown, path: string): string {
    const url = str(value, path);
    if (url.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) || url.startsWith("//")) {
        fail(path, `asset URL must be relative to its JSON directory: "${url}"`);
    }
    return url;
}

/** Parses one `species/*.billboard.json` according to contract v1. */
export function parseBillboardMeta(value: unknown, path = "billboard.json"): BillboardMeta {
    const root = object(value, path);
    if (root.version !== 1) {
        fail(
            `${path}.version`,
            `unsupported billboard metadata version ${describe(root.version)} (expected 1)`
        );
    }
    const species = str(root.species, `${path}.species`);
    if (root.upAxis !== "z") {
        fail(`${path}.upAxis`, `expected "z", got ${describe(root.upAxis)}`);
    }
    const sideViewCount = integer(root.sideViewCount, `${path}.sideViewCount`);
    if (sideViewCount < 1 || sideViewCount > 64) {
        fail(`${path}.sideViewCount`, `expected 1..64, got ${sideViewCount}`);
    }
    const includeTopDown = bool(root.includeTopDown, `${path}.includeTopDown`);
    const bakerVersionValue = root.bakerVersion;
    let bakerVersion: string | number;
    if (typeof bakerVersionValue === "string" && bakerVersionValue.length > 0) {
        bakerVersion = bakerVersionValue;
    } else if (typeof bakerVersionValue === "number" && Number.isFinite(bakerVersionValue)) {
        bakerVersion = bakerVersionValue;
    } else {
        fail(
            `${path}.bakerVersion`,
            `expected a version string or number, got ${describe(bakerVersionValue)}`
        );
    }

    const cardRecord = object(root.card, `${path}.card`);
    const width = positive(cardRecord.width, `${path}.card.width`);
    const bottom = num(cardRecord.bottom, `${path}.card.bottom`);
    const top = num(cardRecord.top, `${path}.card.top`);
    if (top <= bottom) {
        fail(`${path}.card.top`, `top (${top}) must exceed bottom (${bottom})`);
    }
    const topCardHeight = nullableNumber(cardRecord.topCardHeight, `${path}.card.topCardHeight`);
    if (includeTopDown && topCardHeight === null) {
        fail(`${path}.card.topCardHeight`, "required when includeTopDown is true");
    }

    const atlasRecord = object(root.atlas, `${path}.atlas`);
    const columns = integer(atlasRecord.columns, `${path}.atlas.columns`);
    const rows = integer(atlasRecord.rows, `${path}.atlas.rows`);
    const frameSize = integer(atlasRecord.frameSize, `${path}.atlas.frameSize`);
    if (columns <= 0) fail(`${path}.atlas.columns`, `expected a positive integer, got ${columns}`);
    if (rows <= 0) fail(`${path}.atlas.rows`, `expected a positive integer, got ${rows}`);
    if (frameSize <= 0) {
        fail(`${path}.atlas.frameSize`, `expected a positive integer, got ${frameSize}`);
    }

    if (!Array.isArray(root.frames)) {
        fail(`${path}.frames`, `expected an array, got ${describe(root.frames)}`);
    }
    const expectedFrames = sideViewCount + (includeTopDown ? 1 : 0);
    if (root.frames.length !== expectedFrames) {
        fail(`${path}.frames`, `expected ${expectedFrames} frames, got ${root.frames.length}`);
    }
    const frames = root.frames.map((entry, i): BillboardFrameMeta => {
        const framePath = `${path}.frames[${i}]`;
        const record = object(entry, framePath);
        const expectedKind: BillboardFrameKind = i < sideViewCount ? "side" : "top";
        if (record.kind !== expectedKind) {
            fail(`${framePath}.kind`, `expected "${expectedKind}", got ${describe(record.kind)}`);
        }
        const index = integer(record.index, `${framePath}.index`);
        if (index !== i) {
            fail(`${framePath}.index`, `expected ${i}, got ${index}`);
        }
        const yawDegrees =
            record.yawDegrees === null ? null : num(record.yawDegrees, `${framePath}.yawDegrees`);
        const normal = vec3(record.normal, `${framePath}.normal`);
        const tangentX = vec3(record.tangentX, `${framePath}.tangentX`);
        const rect = uvRect(record.uvRect, `${framePath}.uvRect`);
        return { kind: expectedKind, index, yawDegrees, normal, tangentX, uvRect: rect };
    });

    const texturesRecord = object(root.textures, `${path}.textures`);
    const colorOpacity = relativeUrl(texturesRecord.colorOpacity, `${path}.textures.colorOpacity`);
    const normalRoughness = relativeUrl(
        texturesRecord.normalRoughness,
        `${path}.textures.normalRoughness`
    );
    const subsurface =
        texturesRecord.subsurface === null
            ? null
            : relativeUrl(texturesRecord.subsurface, `${path}.textures.subsurface`);

    const materialRecord = object(root.material, `${path}.material`);
    const opacityMaskClipValue = num(
        materialRecord.opacityMaskClipValue,
        `${path}.material.opacityMaskClipValue`
    );
    if (opacityMaskClipValue < 0 || opacityMaskClipValue >= 1) {
        fail(`${path}.material.opacityMaskClipValue`, "expected a value in [0, 1)");
    }
    const twoSided = bool(materialRecord.twoSided, `${path}.material.twoSided`);
    if (materialRecord.shadingModel !== "two-sided-foliage") {
        fail(`${path}.material.shadingModel`, 'expected "two-sided-foliage"');
    }
    if (materialRecord.ditheredLodTransition !== true) {
        fail(`${path}.material.ditheredLodTransition`, "expected true (contract v1)");
    }
    if (materialRecord.castShadowAsMasked !== false) {
        fail(`${path}.material.castShadowAsMasked`, "expected false (contract v1)");
    }
    let normalMode: BillboardNormalMode;
    if (materialRecord.normalMode === undefined) {
        normalMode = "v9";
    } else if (materialRecord.normalMode === "v9" || materialRecord.normalMode === "v7-v8") {
        normalMode = materialRecord.normalMode;
    } else {
        fail(`${path}.material.normalMode`, 'expected "v9" or "v7-v8"');
    }

    return {
        version: 1,
        species,
        upAxis: "z",
        sideViewCount,
        includeTopDown,
        bakerVersion,
        card: { width, bottom, top, topCardHeight },
        atlas: { columns, rows, frameSize },
        frames,
        textures: { colorOpacity, normalRoughness, subsurface },
        material: {
            opacityMaskClipValue,
            twoSided,
            shadingModel: "two-sided-foliage",
            ditheredLodTransition: true,
            castShadowAsMasked: false,
            normalMode
        }
    };
}
