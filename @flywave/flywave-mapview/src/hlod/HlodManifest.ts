/* Copyright (C) 2025 flywave.gl contributors */

/**
 * `hlod.manifest.json` — the runtime contract produced by the HLOD build tool
 * (`tools/flywave-hlod-tools`, docs/hlod-pipeline-design.md §2-4).
 *
 * The manifest is a flat tile list over one world-Cartesian frame:
 * - metres, world axes, Z up; the runtime never interprets an anchor as a geo
 *   coordinate (no longitude/latitude, ECEF, ENU or projection);
 * - `tile.anchor` is the tile centre in world coordinates and `tile.bounds` the
 *   local AABB, so the tile world AABB is `anchor + bounds` (identity rotation);
 * - tile content is authored in world-axis local space (no ENU rotation);
 * - every tile belongs to exactly one level (`levelId`), points at its coarse
 *   parent tile (`parentId`, `null` on the coarsest level) and lists the finer
 *   tiles it owns in `children`.
 *
 * Parsing is strict: unknown fields, unsupported version / frame / tile type,
 * unknown level or tile references and malformed values throw an
 * {@link HlodManifestError} carrying the JSON path of the offending field.
 */

/** Three finite numbers: a tile anchor or a tile-local AABB corner. */
export type HlodVec3 = [number, number, number];

/** Tile payload types supported by the runtime in this round. */
export const HLOD_LEVEL_TYPES = ["glb", "nanite", "nanite-instanced"] as const;

export type HlodLevelType = (typeof HLOD_LEVEL_TYPES)[number];

/** World-Cartesian frame: metres, world axes, no projection. */
export interface HlodFrameManifest {
    type: "cartesian";
    unit: "meter";
}

/**
 * One HLOD level: the tile edge length of the level and the distance band at
 * which its proxies replace the finer level / the source data.
 */
export interface HlodLevelManifest {
    id: string;
    /** Coarser level id or `null` for the coarsest level. */
    parent: string | null;
    /** Tile edge length of this level in metres. */
    tileSize: number;
    /** Distance at which this level's proxies become eligible. */
    minVisibleDistance: number;
    /** Distance band used for the proxy cross-fade (and the switch-back hysteresis). */
    fadeRange: number;
}

/** Tile-local AABB (relative to {@link HlodTileManifest.anchor}). */
export interface HlodTileBounds {
    min: HlodVec3;
    max: HlodVec3;
}

/** One built tile: anchor + local bounds + one proxy asset. */
export interface HlodTileManifest {
    id: string;
    /** Level this tile belongs to. */
    levelId: string;
    /** Coarse parent tile or `null` on the coarsest level. */
    parentId: string | null;
    /** Finer tiles owned by this tile (empty on the finest level). */
    children: string[];
    /** Tile centre in world coordinates (metres). */
    anchor: HlodVec3;
    /** Local AABB relative to {@link anchor}. */
    bounds: HlodTileBounds;
    /** Asset URL, relative to the manifest URL unless absolute. */
    asset: string;
    /** Payload type; drives proxy factory selection. */
    type: HlodLevelType;
    /** Build statistics (diagnostics only). */
    triangles?: number;
    materials?: number;
    bytes?: number;
}

/** Parsed and validated `hlod.manifest.json`. */
export interface HlodManifest {
    version: 1;
    frame: HlodFrameManifest;
    /** Edge length of the finest level's tiles, in metres. */
    tileSize: number;
    /**
     * Levels ordered from the finest (index 0) to the coarsest level, i.e. by
     * increasing `minVisibleDistance`. The parser canonicalises the order.
     */
    levels: HlodLevelManifest[];
    tiles: HlodTileManifest[];
    /** Build timestamp (diagnostics only). */
    generatedAt?: string;
    /** Build tool version (diagnostics only). */
    toolVersion?: string;
}

/**
 * Raised for every manifest validation / loading failure.
 *
 * `path` is the JSON path of the offending field (`tiles[0].children`),
 * `source` the manifest URL (or any caller-provided label).
 */
export class HlodManifestError extends Error {
    readonly path: string;
    readonly source?: string;

    constructor(path: string, message: string, source?: string) {
        super(`${source ? `${source}: ` : ""}${path || "<manifest>"}: ${message}`);
        this.name = "HlodManifestError";
        this.path = path;
        this.source = source;
    }
}

type JsonObject = Record<string, unknown>;

function fail(path: string, message: string, source?: string): never {
    throw new HlodManifestError(path, message, source);
}

function isObject(value: unknown): value is JsonObject {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, path: string, source?: string): JsonObject {
    if (!isObject(value)) {
        fail(path, `expected an object, got ${describe(value)}`, source);
    }
    return value;
}

function requireArray(value: unknown, path: string, source?: string): unknown[] {
    if (!Array.isArray(value)) {
        fail(path, `expected an array, got ${describe(value)}`, source);
    }
    return value;
}

function requireString(value: unknown, path: string, source?: string): string {
    if (typeof value !== "string" || value.length === 0) {
        fail(path, `expected a non-empty string, got ${describe(value)}`, source);
    }
    return value;
}

function optionalString(value: unknown, path: string, source?: string): string | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== "string" || value.length === 0) {
        fail(path, `expected a non-empty string, got ${describe(value)}`, source);
    }
    return value;
}

function requireNumber(value: unknown, path: string, source?: string): number {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        fail(path, `expected a finite number, got ${describe(value)}`, source);
    }
    return value;
}

function requirePositive(value: unknown, path: string, source?: string): number {
    const number = requireNumber(value, path, source);
    if (number <= 0) {
        fail(path, `expected a positive number, got ${number}`, source);
    }
    return number;
}

function requireNonNegative(value: unknown, path: string, source?: string): number {
    const number = requireNumber(value, path, source);
    if (number < 0) {
        fail(path, `expected a non-negative number, got ${number}`, source);
    }
    return number;
}

function optionalCount(value: unknown, path: string, source?: string): number | undefined {
    if (value === undefined) {
        return undefined;
    }
    const number = requireNonNegative(value, path, source);
    if (!Number.isInteger(number)) {
        fail(path, `expected a non-negative integer, got ${number}`, source);
    }
    return number;
}

function requireVec3(value: unknown, path: string, source?: string): HlodVec3 {
    const array = requireArray(value, path, source);
    if (array.length !== 3) {
        fail(path, `expected [x, y, z], got ${array.length} element(s)`, source);
    }
    return [
        requireNumber(array[0], `${path}[0]`, source),
        requireNumber(array[1], `${path}[1]`, source),
        requireNumber(array[2], `${path}[2]`, source)
    ];
}

function hasOwn(object: JsonObject, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(object, key);
}

/** Rejects fields the runtime does not understand (typos must not pass silently). */
function requireOnlyFields(
    object: JsonObject,
    allowed: ReadonlySet<string>,
    path: string,
    source?: string
): void {
    for (const key of Object.keys(object)) {
        if (!allowed.has(key)) {
            const fieldPath = path ? `${path}["${key}"]` : key;
            fail(
                fieldPath,
                `unsupported field "${key}" (allowed: ${[...allowed]
                    .map(entry => `"${entry}"`)
                    .join(", ")})`,
                source
            );
        }
    }
}

function requireVersion(value: unknown, source?: string): 1 {
    if (typeof value !== "number" || !Number.isInteger(value)) {
        fail("version", `expected integer 1, got ${describe(value)}`, source);
    }
    if (value !== 1) {
        fail("version", `unsupported manifest version ${value} (supported: 1)`, source);
    }
    return 1;
}

const FRAME_FIELDS: ReadonlySet<string> = new Set(["type", "unit"]);

function requireFrame(value: unknown, source?: string): HlodFrameManifest {
    const frame = requireObject(value, "frame", source);
    requireOnlyFields(frame, FRAME_FIELDS, "frame", source);
    if (frame.type !== "cartesian") {
        fail("frame.type", `expected "cartesian", got ${describe(frame.type)}`, source);
    }
    if (frame.unit !== "meter") {
        fail("frame.unit", `expected "meter", got ${describe(frame.unit)}`, source);
    }
    return { type: "cartesian", unit: "meter" };
}

const LEVEL_FIELDS: ReadonlySet<string> = new Set([
    "id",
    "parent",
    "tileSize",
    "minVisibleDistance",
    "fadeRange"
]);

function parseLevel(value: unknown, index: number, source?: string): HlodLevelManifest {
    const path = `levels[${index}]`;
    const level = requireObject(value, path, source);
    requireOnlyFields(level, LEVEL_FIELDS, path, source);
    const id = requireString(level.id, `${path}.id`, source);
    if (!hasOwn(level, "parent")) {
        fail(
            `${path}.parent`,
            'missing required field "parent" (use null for the coarsest level)',
            source
        );
    }
    const parent =
        level.parent === null ? null : requireString(level.parent, `${path}.parent`, source);
    return {
        id,
        parent,
        tileSize: requirePositive(level.tileSize, `${path}.tileSize`, source),
        minVisibleDistance: requireNonNegative(
            level.minVisibleDistance,
            `${path}.minVisibleDistance`,
            source
        ),
        fadeRange: requireNonNegative(level.fadeRange, `${path}.fadeRange`, source)
    };
}

interface ParsedLevel {
    level: HlodLevelManifest;
    index: number;
}

/**
 * Parses the level chain and returns it ordered from the finest to the coarsest
 * level.
 *
 * The runtime selects exactly one level per root tile by distance, so the
 * levels must form a single linear chain: one `parent: null` level, one child
 * level per level, and distance bands that grow from the finest to the coarsest
 * level. Anything else is rejected instead of being resolved by guessing.
 */
function parseLevels(value: unknown, source?: string): HlodLevelManifest[] {
    const array = requireArray(value, "levels", source);
    if (array.length === 0) {
        fail("levels", "expected at least one level", source);
    }

    const parsed: ParsedLevel[] = [];
    const byId = new Map<string, ParsedLevel>();
    array.forEach((entry, index) => {
        const level = parseLevel(entry, index, source);
        if (byId.has(level.id)) {
            fail(`levels[${index}].id`, `duplicate level id "${level.id}"`, source);
        }
        const item: ParsedLevel = { level, index };
        byId.set(level.id, item);
        parsed.push(item);
    });

    const childrenOf = new Map<string, ParsedLevel[]>();
    for (const item of parsed) {
        const parentId = item.level.parent;
        if (parentId === null) {
            continue;
        }
        if (parentId === item.level.id) {
            fail(
                `levels[${item.index}].parent`,
                `level "${item.level.id}" cannot be its own parent`,
                source
            );
        }
        if (!byId.has(parentId)) {
            fail(
                `levels[${item.index}].parent`,
                `unknown parent level "${parentId}" referenced by "${item.level.id}"`,
                source
            );
        }
        const children = childrenOf.get(parentId) ?? [];
        children.push(item);
        childrenOf.set(parentId, children);
    }

    // A parent cycle would make the coarsest-level chain unbounded.
    for (const item of parsed) {
        const seen = new Set<string>([item.level.id]);
        let current: HlodLevelManifest = item.level;
        while (current.parent !== null) {
            if (seen.has(current.parent)) {
                fail(
                    `levels[${item.index}].parent`,
                    `parent cycle detected at level "${current.parent}"`,
                    source
                );
            }
            seen.add(current.parent);
            current = byId.get(current.parent)!.level;
        }
    }

    const coarsest = parsed.filter(item => item.level.parent === null);
    if (coarsest.length !== 1) {
        fail(
            "levels",
            `expected exactly one coarsest level (parent: null), found ${coarsest.length}`,
            source
        );
    }

    const chain: ParsedLevel[] = [];
    let current: ParsedLevel | undefined = coarsest[0];
    while (current) {
        chain.push(current);
        const children = childrenOf.get(current.level.id) ?? [];
        if (children.length > 1) {
            fail(
                `levels[${children[1].index}].parent`,
                `level "${current.level.id}" has ${children.length} child levels (` +
                    `${children.map(entry => `"${entry.level.id}"`).join(", ")}); ` +
                    "an HLOD level chain must be linear",
                source
            );
        }
        current = children[0];
    }
    if (chain.length !== parsed.length) {
        fail(
            "levels",
            "the level chain is not connected: every level must belong to the chain that ends " +
                "at the coarsest level",
            source
        );
    }

    // Finest first.
    const ordered = chain.slice().reverse();
    for (let index = 1; index < ordered.length; index++) {
        const finer = ordered[index - 1];
        const coarser = ordered[index];
        if (coarser.level.minVisibleDistance <= finer.level.minVisibleDistance) {
            fail(
                `levels[${coarser.index}].minVisibleDistance`,
                `level "${coarser.level.id}" is coarser than "${finer.level.id}" but its ` +
                    `minVisibleDistance (${coarser.level.minVisibleDistance}) is not greater than ` +
                    `${finer.level.minVisibleDistance}; distance bands must grow strictly from ` +
                    "the finest to the coarsest level",
                source
            );
        }
    }
    return ordered.map(item => item.level);
}

const TILE_FIELDS: ReadonlySet<string> = new Set([
    "id",
    "levelId",
    "parentId",
    "children",
    "anchor",
    "bounds",
    "asset",
    "type",
    "triangles",
    "materials",
    "bytes"
]);

const BOUNDS_FIELDS: ReadonlySet<string> = new Set(["min", "max"]);

function parseChildren(value: unknown, path: string, source?: string): string[] {
    const array = requireArray(value, path, source);
    const seen = new Set<string>();
    return array.map((entry, index) => {
        const id = requireString(entry, `${path}[${index}]`, source);
        if (seen.has(id)) {
            fail(`${path}[${index}]`, `duplicate child tile id "${id}"`, source);
        }
        seen.add(id);
        return id;
    });
}

function parseTile(
    value: unknown,
    index: number,
    levelsById: ReadonlyMap<string, HlodLevelManifest>,
    supportedTypes: ReadonlySet<string>,
    source?: string
): HlodTileManifest {
    const path = `tiles[${index}]`;
    const tile = requireObject(value, path, source);
    requireOnlyFields(tile, TILE_FIELDS, path, source);

    const id = requireString(tile.id, `${path}.id`, source);
    const levelId = requireString(tile.levelId, `${path}.levelId`, source);
    if (!levelsById.has(levelId)) {
        fail(
            `${path}.levelId`,
            `unknown level reference "${levelId}" (not declared in levels)`,
            source
        );
    }
    if (!hasOwn(tile, "parentId")) {
        fail(
            `${path}.parentId`,
            'missing required field "parentId" (use null on the coarsest level)',
            source
        );
    }
    const parentId =
        tile.parentId === null ? null : requireString(tile.parentId, `${path}.parentId`, source);

    const children = parseChildren(tile.children, `${path}.children`, source);
    const anchor = requireVec3(tile.anchor, `${path}.anchor`, source);

    const boundsObject = requireObject(tile.bounds, `${path}.bounds`, source);
    requireOnlyFields(boundsObject, BOUNDS_FIELDS, `${path}.bounds`, source);
    const min = requireVec3(boundsObject.min, `${path}.bounds.min`, source);
    const max = requireVec3(boundsObject.max, `${path}.bounds.max`, source);
    for (let axis = 0; axis < 3; axis++) {
        if (min[axis] > max[axis]) {
            fail(
                `${path}.bounds`,
                `min[${axis}] (${min[axis]}) exceeds max[${axis}] (${max[axis]})`,
                source
            );
        }
    }

    const type = requireString(tile.type, `${path}.type`, source);
    if (!supportedTypes.has(type)) {
        fail(
            `${path}.type`,
            `unsupported tile type "${type}" (supported: ${[...supportedTypes]
                .map(entry => `"${entry}"`)
                .join(" | ")})`,
            source
        );
    }

    return {
        id,
        levelId,
        parentId,
        children,
        anchor,
        bounds: { min, max },
        asset: requireString(tile.asset, `${path}.asset`, source),
        type: type as HlodLevelType,
        triangles: optionalCount(tile.triangles, `${path}.triangles`, source),
        materials: optionalCount(tile.materials, `${path}.materials`, source),
        bytes: optionalCount(tile.bytes, `${path}.bytes`, source)
    };
}

function parseTiles(
    value: unknown,
    levels: readonly HlodLevelManifest[],
    supportedTypes: ReadonlySet<string>,
    source?: string
): HlodTileManifest[] {
    const array = requireArray(value, "tiles", source);
    if (array.length === 0) {
        fail("tiles", "expected at least one tile", source);
    }

    const levelsById = new Map(levels.map(level => [level.id, level] as const));
    const tiles = array.map((entry, index) =>
        parseTile(entry, index, levelsById, supportedTypes, source)
    );

    const byId = new Map<string, HlodTileManifest>();
    const indexById = new Map<string, number>();
    tiles.forEach((tile, index) => {
        if (byId.has(tile.id)) {
            fail(`tiles[${index}].id`, `duplicate tile id "${tile.id}"`, source);
        }
        byId.set(tile.id, tile);
        indexById.set(tile.id, index);
    });

    // Parent references: every tile below the coarsest level has exactly one
    // parent tile of the next coarser level.
    tiles.forEach((tile, index) => {
        const level = levelsById.get(tile.levelId)!;
        if (tile.parentId === null) {
            if (level.parent !== null) {
                fail(
                    `tiles[${index}].parentId`,
                    `tile "${tile.id}" has no parent tile but level "${level.id}" is not the ` +
                        `coarsest level (expected a parent tile of level "${level.parent}")`,
                    source
                );
            }
            return;
        }
        const parent = byId.get(tile.parentId);
        if (!parent) {
            fail(
                `tiles[${index}].parentId`,
                `unknown parent tile "${tile.parentId}" referenced by "${tile.id}"`,
                source
            );
        }
        if (level.parent !== parent.levelId) {
            fail(
                `tiles[${index}].parentId`,
                `tile "${tile.id}" of level "${level.id}" must have a parent tile of level ` +
                    `"${level.parent}", but "${parent.id}" is level "${parent.levelId}"`,
                source
            );
        }
    });

    // Children must be declared on the parent and point back to it.
    const actualChildren = new Map<string, string[]>();
    for (const tile of tiles) {
        if (tile.parentId === null) {
            continue;
        }
        const list = actualChildren.get(tile.parentId) ?? [];
        list.push(tile.id);
        actualChildren.set(tile.parentId, list);
    }
    tiles.forEach((tile, index) => {
        const childIndex = indexById.get(tile.id);
        const declared = new Set(tile.children);
        for (const childId of tile.children) {
            if (childId === tile.id) {
                fail(
                    `tiles[${index}].children`,
                    `tile "${tile.id}" cannot be its own child`,
                    source
                );
            }
            const child = byId.get(childId);
            if (!child) {
                fail(
                    `tiles[${index}].children`,
                    `unknown child tile "${childId}" referenced by "${tile.id}"`,
                    source
                );
            }
            if (child.parentId !== tile.id) {
                fail(
                    `tiles[${index}].children`,
                    `children lists "${childId}" but its parentId is ` +
                        `${child.parentId === null ? "null" : `"${child.parentId}"`}`,
                    source
                );
            }
        }
        for (const actualId of actualChildren.get(tile.id) ?? []) {
            if (!declared.has(actualId)) {
                fail(
                    `tiles[${childIndex}].children`,
                    `tile "${actualId}" lists "${tile.id}" as its parent but is missing from ` +
                        "children",
                    source
                );
            }
        }
    });

    // A finer tile must live inside its coarse parent's world box. Levels are
    // nested grids; a child outside its parent would be unreachable from the
    // coarse cell's coverage and leave a hole in the distance hand-over. Checked
    // after reference validation so a broken parent link reports the reference
    // rather than the resulting geometry.
    const worldBounds = new Map(tiles.map(tile => [tile.id, tileWorldBounds(tile)] as const));
    tiles.forEach((tile, index) => {
        if (tile.parentId === null) {
            return;
        }
        const child = worldBounds.get(tile.id)!;
        const parent = worldBounds.get(tile.parentId)!;
        for (let axis = 0; axis < 3; axis++) {
            if (
                child.min[axis] < parent.min[axis] - BOUNDS_EPSILON ||
                child.max[axis] > parent.max[axis] + BOUNDS_EPSILON
            ) {
                fail(
                    `tiles[${index}].bounds`,
                    `tile "${tile.id}" bounds fall outside its parent tile "${tile.parentId}" ` +
                        `on axis ${"xyz"[axis]}`,
                    source
                );
            }
        }
    });

    return tiles;
}

/**
 * Parses and validates a decoded `hlod.manifest.json` document.
 *
 * @param data - decoded JSON (not a string)
 * @param source - label used in error messages (usually the manifest URL)
 * @throws {@link HlodManifestError} for every unsupported or malformed value.
 */
export function parseHlodManifest(data: unknown, source?: string): HlodManifest {
    const root = requireObject(data, "", source);
    requireOnlyFields(
        root,
        new Set(["version", "frame", "tileSize", "levels", "tiles", "generatedAt", "toolVersion"]),
        "",
        source
    );
    const version = requireVersion(root.version, source);
    const frame = requireFrame(root.frame, source);
    const tileSize = requirePositive(root.tileSize, "tileSize", source);
    const levels = parseLevels(root.levels, source);
    // The global tileSize is the only size in the contract: level n must be
    // tileSize * 2^n. A mismatching level size would silently place tiles on a
    // grid the builder never used.
    levels.forEach((level, index) => {
        const expected = tileSize * 2 ** index;
        if (level.tileSize !== expected) {
            fail(
                `levels[${index}].tileSize`,
                `level "${level.id}" declares tileSize ${level.tileSize}, expected ` +
                    `tileSize * 2^${index} (${expected})`,
                source
            );
        }
    });
    const supportedTypes = new Set<string>(HLOD_LEVEL_TYPES);
    const tiles = parseTiles(root.tiles, levels, supportedTypes, source);

    return {
        version,
        frame,
        tileSize,
        levels,
        tiles,
        generatedAt: optionalString(root.generatedAt, "generatedAt", source),
        toolVersion: optionalString(root.toolVersion, "toolVersion", source)
    };
}

/**
 * Resolves a manifest-relative asset URL.
 *
 * Absolute URLs (with a scheme) and protocol-relative URLs are returned as-is.
 * A relative manifest URL is resolved by joining its directory, which keeps
 * `file:`-less test fixtures and local paths working where `new URL` cannot.
 */
export function resolveHlodAssetUrl(baseUrl: string | undefined, asset: string): string {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(asset) || asset.startsWith("//")) {
        return asset;
    }
    if (!baseUrl) {
        return asset;
    }
    try {
        return new URL(asset, baseUrl).href;
    } catch {
        const queryIndex = baseUrl.search(/[?#]/);
        const pathOnly = queryIndex >= 0 ? baseUrl.slice(0, queryIndex) : baseUrl;
        const slashIndex = pathOnly.lastIndexOf("/");
        return slashIndex >= 0 ? `${pathOnly.slice(0, slashIndex + 1)}${asset}` : asset;
    }
}

/** Tolerance for comparing authored tile boxes that are meant to touch exactly. */
const BOUNDS_EPSILON = 1e-6;

/** World AABB of one tile: `anchor + bounds`, identity rotation. */
function tileWorldBounds(tile: HlodTileManifest): HlodTileBounds {
    const { anchor, bounds } = tile;
    return {
        min: [
            anchor[0] + bounds.min[0],
            anchor[1] + bounds.min[1],
            anchor[2] + bounds.min[2]
        ],
        max: [
            anchor[0] + bounds.max[0],
            anchor[1] + bounds.max[1],
            anchor[2] + bounds.max[2]
        ]
    };
}

function describe(value: unknown): string {
    if (value === null) {
        return "null";
    }
    if (value === undefined) {
        return "undefined";
    }
    if (Array.isArray(value)) {
        return `array(${value.length})`;
    }
    if (typeof value === "string") {
        return `string(${JSON.stringify(value)})`;
    }
    return typeof value;
}
