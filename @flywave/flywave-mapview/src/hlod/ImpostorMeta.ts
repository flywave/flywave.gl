/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Runtime contract for the C++ `flywave-hlod-tools` impostor bake output.
 *
 * Authoritative schema: `tools/flywave-hlod-tools` design §5 (`cxx-bake-design.md`).
 * The three top-level enum declarations (`depthConvention`, `normalSpace`,
 * `upAxis`) are strict: a mismatch is rejected rather than silently reinterpreted.
 * Unknown fields are allowed for forward compatibility; missing required fields
 * are rejected with the JSON path of the offending value.
 */

import {
    type TraditionalBillboardsConfig,
    parseTraditionalBillboardsConfig
} from "./TraditionalBillboardsMeta";

export type ImpostorType = "full-sphere" | "upper-hemisphere" | "traditional-billboards";
export type ImpostorDepthConvention = "ue-frame-depth";
export type ImpostorNormalSpace = "object-z-up";
export type ImpostorUpAxis = "z";
/** "iterative" is exclusive to the `traditional-billboards` third tier. */
export type ImpostorParallaxMode = "single-sample" | "none" | "iterative";

export interface ImpostorTextureRef {
    readonly url: string;
    readonly width?: number;
    readonly height?: number;
}

export interface ImpostorMaterialParams {
    readonly opacityMaskClipValue: number;
    readonly maskOffset: number;
    readonly doubleSided: boolean;
    readonly shadingModel: "two-sided-foliage";
    readonly constantSpecular: number;
    readonly constantRoughness: number;
    readonly constantOpacity: number;
    readonly parallaxMode: ImpostorParallaxMode;
}

export interface ImpostorBakeParams {
    readonly atlasResolution: number;
    readonly atlasResolutionPerFrame: number;
}

export interface ImpostorMeta {
    readonly version: 1;
    readonly schema: string;
    readonly species: string;
    readonly framesXY: number;
    readonly frameCount: number;
    readonly impostorType: ImpostorType;
    readonly depthConvention: ImpostorDepthConvention;
    readonly normalSpace: ImpostorNormalSpace;
    readonly upAxis: ImpostorUpAxis;
    readonly pivot: {
        readonly origin: readonly [number, number, number];
        readonly offsetVector: readonly [number, number, number];
        readonly objectRadius: number;
        readonly scaledSize: number;
    };
    readonly textures: {
        readonly baseColor: ImpostorTextureRef;
        readonly normal: ImpostorTextureRef;
    };
    readonly depth: {
        readonly channel: "normal.a";
        readonly parallaxMode: ImpostorParallaxMode;
    };
    readonly material: ImpostorMaterialParams;
    readonly bake?: ImpostorBakeParams;
    readonly frameDirections?: readonly (readonly [number, number, number])[];
    readonly traditionalBillboards?: TraditionalBillboardsConfig;
}

export interface ImpostorInstance {
    readonly translation: readonly [number, number, number];
    readonly rotation: readonly [number, number, number, number];
    readonly scale: readonly [number, number, number];
}

export interface ImpostorInstancesAsset {
    readonly species: string;
    /** URL of `impostor.json`, resolved relative to the instances JSON. */
    readonly asset: string;
    readonly instances: readonly ImpostorInstance[];
}

export interface ImpostorInstancesPayload {
    readonly version: 1;
    readonly assets: readonly ImpostorInstancesAsset[];
}

export class ImpostorContractError extends Error {
    readonly path: string;

    constructor(path: string, message: string) {
        super(`[hlod-impostor] ${path || "<document>"}: ${message}`);
        this.name = "ImpostorContractError";
        this.path = path;
    }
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

function optionalNumber(value: unknown, path: string, defaultValue: number): number {
    return value === undefined ? defaultValue : num(value, path);
}

function optionalBoolean(value: unknown, path: string, defaultValue: boolean): boolean {
    if (value === undefined) return defaultValue;
    if (typeof value !== "boolean") fail(path, `expected a boolean, got ${describe(value)}`);
    return value;
}

function requireEnum<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
    if (typeof value !== "string" || !allowed.includes(value as T)) {
        fail(
            path,
            `expected one of ${allowed.map(e => `"${e}"`).join(" | ")}, got ${describe(value)}`
        );
    }
    return value as T;
}

function safeRelativeUrl(url: string, path: string): string {
    // C++ §5.1: all asset URLs are relative to their JSON directory (e.g.
    // `<levelId>/<tileId>.instances.json` references
    // `../species/species-N.impostor.json`); payload-root escape is enforced by
    // the C++ producer (manifest.cpp:26-41 / requireSafePayloadAsset).
    if (url.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) || url.startsWith("//")) {
        fail(path, `asset URL must be relative to its JSON directory: "${url}"`);
    }
    return url;
}

function textureRef(value: unknown, path: string): ImpostorTextureRef {
    const record = object(value, path);
    const url = safeRelativeUrl(str(record.url, `${path}.url`), `${path}.url`);
    let width: number | undefined;
    let height: number | undefined;
    if (record.width !== undefined) width = integer(record.width, `${path}.width`);
    if (record.height !== undefined) height = integer(record.height, `${path}.height`);
    return { url, width, height };
}

/** Parses one `species/*.impostor.json` according to the C++ §5.3 contract. */
export function parseImpostorMeta(value: unknown, path = "impostor.json"): ImpostorMeta {
    const root = object(value, path);
    if (root.version !== 1) {
        fail(
            `${path}.version`,
            `unsupported impostor metadata version ${describe(root.version)} (expected 1)`
        );
    }
    // Three explicit top-level enums mandated by the runtime/C++ contract.
    const depthConvention = requireEnum(root.depthConvention, `${path}.depthConvention`, [
        "ue-frame-depth"
    ]);
    const normalSpace = requireEnum(root.normalSpace, `${path}.normalSpace`, ["object-z-up"]);
    const upAxis = requireEnum(root.upAxis, `${path}.upAxis`, ["z"]);

    const schema = str(root.schema, `${path}.schema`);
    const species = str(root.species, `${path}.species`);
    const framesXY = integer(root.framesXY, `${path}.framesXY`);
    if (framesXY < 2 || framesXY > 64) {
        fail(`${path}.framesXY`, `expected 2..64, got ${framesXY}`);
    }
    const frameCount = integer(root.frameCount, `${path}.frameCount`);
    if (frameCount !== framesXY * framesXY) {
        fail(
            `${path}.frameCount`,
            `expected framesXY^2 (${framesXY * framesXY}), got ${frameCount}`
        );
    }
    const impostorType = requireEnum(root.impostorType, `${path}.impostorType`, [
        "full-sphere",
        "upper-hemisphere",
        "traditional-billboards"
    ]);
    if (impostorType === "traditional-billboards") {
        if (framesXY !== 3) {
            fail(`${path}.framesXY`, `expected 3 for traditional-billboards, got ${framesXY}`);
        }
        if (root.traditionalBillboards === undefined) {
            fail(`${path}.traditionalBillboards`, "required for traditional-billboards");
        }
    } else if (root.traditionalBillboards !== undefined) {
        fail(`${path}.traditionalBillboards`, "only allowed for traditional-billboards");
    }

    const pivot = object(root.pivot, `${path}.pivot`);
    const origin = vec3(pivot.origin, `${path}.pivot.origin`);
    const offsetVector = vec3(pivot.offsetVector, `${path}.pivot.offsetVector`);
    const objectRadius = positive(pivot.objectRadius, `${path}.pivot.objectRadius`);
    const scaledSize = positive(pivot.scaledSize, `${path}.pivot.scaledSize`);
    if (Math.abs(scaledSize - 2 * objectRadius) > 1e-3 * Math.max(1, scaledSize)) {
        fail(
            `${path}.pivot.scaledSize`,
            `expected 2 * objectRadius (${2 * objectRadius}), got ${scaledSize}`
        );
    }

    const textures = object(root.textures, `${path}.textures`);
    const baseColor = textureRef(textures.baseColor, `${path}.textures.baseColor`);
    const normal = textureRef(textures.normal, `${path}.textures.normal`);

    const depth = object(root.depth, `${path}.depth`);
    requireEnum(depth.channel, `${path}.depth.channel`, ["normal.a"]);
    const material = object(root.material, `${path}.material`);
    const traditional = impostorType === "traditional-billboards";
    // Contract anchor: UE 5.9 third tier writes `material.parallaxMode` (none /
    // single-sample / iterative) and omits `depth.parallaxMode`; the legacy two
    // tiers carry `depth.parallaxMode` defaulting to "single-sample" and require
    // both fields to agree. Resolve the depth default from the third-tier
    // material block before the consistency check.
    const parallaxChoices: readonly ImpostorParallaxMode[] = traditional
        ? ["single-sample", "none", "iterative"]
        : ["single-sample", "none"];
    const depthParallaxMode = requireEnum(
        depth.parallaxMode ?? (traditional ? (material.parallaxMode ?? "none") : "single-sample"),
        `${path}.depth.parallaxMode`,
        parallaxChoices
    );
    const opacityMaskClipValue = optionalNumber(
        material.opacityMaskClipValue,
        `${path}.material.opacityMaskClipValue`,
        0.5
    );
    const maskOffset = optionalNumber(material.maskOffset, `${path}.material.maskOffset`, 0);
    const constantSpecular = optionalNumber(
        material.constantSpecular,
        `${path}.material.constantSpecular`,
        0.5
    );
    const constantRoughness = optionalNumber(
        material.constantRoughness,
        `${path}.material.constantRoughness`,
        0.5
    );
    const constantOpacity = optionalNumber(
        material.constantOpacity,
        `${path}.material.constantOpacity`,
        1
    );
    const shadingModel = requireEnum(
        material.shadingModel ?? "two-sided-foliage",
        `${path}.material.shadingModel`,
        ["two-sided-foliage"]
    );
    const parallaxMode = requireEnum(
        material.parallaxMode ?? depthParallaxMode,
        `${path}.material.parallaxMode`,
        parallaxChoices
    );
    if (parallaxMode !== depthParallaxMode) {
        fail(`${path}.material.parallaxMode`, `conflicts with depth.parallaxMode`);
    }

    let bake: ImpostorBakeParams | undefined;
    if (root.bake !== undefined) {
        const bakeRecord = object(root.bake, `${path}.bake`);
        const atlasResolution = integer(bakeRecord.atlasResolution, `${path}.bake.atlasResolution`);
        const atlasResolutionPerFrame = integer(
            bakeRecord.atlasResolutionPerFrame,
            `${path}.bake.atlasResolutionPerFrame`
        );
        if (atlasResolutionPerFrame * framesXY !== atlasResolution) {
            fail(
                `${path}.bake.atlasResolution`,
                `expected framesXY * atlasResolutionPerFrame (${
                    framesXY * atlasResolutionPerFrame
                }), got ${atlasResolution}`
            );
        }
        bake = { atlasResolution, atlasResolutionPerFrame };
    }

    let frameDirections: readonly (readonly [number, number, number])[] | undefined;
    if (root.frameDirections !== undefined) {
        if (!Array.isArray(root.frameDirections) || root.frameDirections.length !== frameCount) {
            fail(`${path}.frameDirections`, `expected ${frameCount} direction vectors`);
        }
        frameDirections = root.frameDirections.map((entry, i) =>
            vec3(entry, `${path}.frameDirections[${i}]`)
        );
    }

    const traditionalBillboards =
        impostorType === "traditional-billboards"
            ? parseTraditionalBillboardsConfig(
                  root.traditionalBillboards,
                  `${path}.traditionalBillboards`
              )
            : undefined;

    return {
        version: 1,
        schema,
        species,
        framesXY,
        frameCount,
        impostorType,
        depthConvention,
        normalSpace,
        upAxis,
        pivot: { origin, offsetVector, objectRadius, scaledSize },
        textures: { baseColor, normal },
        depth: { channel: "normal.a", parallaxMode: depthParallaxMode },
        material: {
            opacityMaskClipValue,
            maskOffset,
            doubleSided: optionalBoolean(
                material.doubleSided,
                `${path}.material.doubleSided`,
                true
            ),
            shadingModel,
            constantSpecular,
            constantRoughness,
            constantOpacity,
            parallaxMode
        },
        bake,
        frameDirections,
        traditionalBillboards
    };
}

/** Parses one `<levelId>/<tileId>.instances.json` (C++ §5.1). */
export function parseImpostorInstances(
    value: unknown,
    path = "instances.json"
): ImpostorInstancesPayload {
    const root = object(value, path);
    if (root.version !== 1) {
        fail(
            `${path}.version`,
            `unsupported instances version ${describe(root.version)} (expected 1)`
        );
    }
    if (!Array.isArray(root.assets) || root.assets.length === 0) {
        fail(`${path}.assets`, "expected a non-empty assets array");
    }
    const assets = root.assets.map((entry, assetIndex): ImpostorInstancesAsset => {
        const assetPath = `${path}.assets[${assetIndex}]`;
        const record = object(entry, assetPath);
        const species = str(record.species, `${assetPath}.species`);
        const asset = safeRelativeUrl(
            str(record.asset, `${assetPath}.asset`),
            `${assetPath}.asset`
        );
        if (!Array.isArray(record.instances) || record.instances.length === 0) {
            fail(`${assetPath}.instances`, "expected a non-empty instances array");
        }
        const instances = record.instances.map((inst, i): ImpostorInstance => {
            const instPath = `${assetPath}.instances[${i}]`;
            const instRecord = object(inst, instPath);
            return {
                translation: vec3(instRecord.translation, `${instPath}.translation`),
                rotation: vec4(instRecord.rotation, `${instPath}.rotation`),
                scale: vec3(instRecord.scale, `${instPath}.scale`)
            };
        });
        return { species, asset, instances };
    });
    return { version: 1, assets };
}
