/* Copyright (C) 2025 flywave.gl contributors */

/**
 * The single interop boundary between the statically typed three/TSL entry points and the Virtual
 * Shadow Map compute kernels, whose node graphs are built dynamically and therefore cannot be typed
 * by `@types/three`.
 *
 * WARNING: this is the only module of the VSM GPU port that re-types the TSL entry points to `any`.
 * A kernel function body built from these handles is NOT checked by tsc: a method name typo such as
 * `index.toVarr()` still compiles with zero TypeScript errors and only fails when the pipeline is
 * created (or, worse, generates wrong WGSL silently). Every kernel built on these helpers must
 * therefore have a GPU differential test against the CPU twin; a green tsc is not evidence that a
 * kernel is correct.
 *
 * The aliases exist because `@types/three` types the compute graph from the static call signatures
 * and rejects node handles (e.g. a node variable for the dispatch id, or a uniform read as an
 * argument to `If`). The node values themselves stay `any`, like the rest of the repo's compute
 * code. Do not add business logic here: only entry-point aliases and the shared `storageOf` helper.
 */

import {
    atomicAdd as atomicAddTyped,
    atomicLoad as atomicLoadTyped,
    atomicMax as atomicMaxTyped,
    atomicMin as atomicMinTyped,
    atomicOr as atomicOrTyped,
    atomicStore as atomicStoreTyped,
    bitcast as bitcastTyped,
    Break as BreakTyped,
    clamp as clampTyped,
    cos as cosTyped,
    cross as crossTyped,
    dot as dotTyped,
    exp2 as exp2Typed,
    float as floatTyped,
    Fn as FnTyped,
    fract as fractTyped,
    If as IfTyped,
    int as intTyped,
    ivec2 as ivec2Typed,
    length as lengthTyped,
    localId as localIdTyped,
    Loop,
    max as maxTyped,
    min as minTyped,
    normalize as normalizeTyped,
    normalWorld as normalWorldTyped,
    positionWorld as positionWorldTyped,
    screenCoordinate as screenCoordinateTyped,
    select as selectTyped,
    sin as sinTyped,
    storage as storageTyped,
    subgroupOr as subgroupOrTyped,
    textureLoad as textureLoadTyped,
    uint as uintTyped,
    uvec2 as uvec2Typed,
    uintBitsToFloat as uintBitsToFloatTyped,
    uniform as uniformTyped,
    vec2 as vec2Typed,
    vec3 as vec3Typed,
    vec4 as vec4Typed,
    workgroupArray as workgroupArrayTyped,
    workgroupBarrier
} from "three/tsl";

/** One dynamically built TSL node handle (the WARNING above explains why this is `any`). */
export type TslNode = any;

/** `uint(value)` (`TslNode`). */
export const uint = uintTyped as unknown as (value?: TslNode) => TslNode;
/** `int(value)` (`TslNode`). */
export const int = intTyped as unknown as (value?: TslNode) => TslNode;
/** `uniform(value, type)`; the type argument keeps u32/i32 from being inferred as float. */
export const uniform = uniformTyped as unknown as (value: TslNode, type?: string) => TslNode;
/** `select(condition, whenTrue, whenFalse)` (`TslNode`). */
export const select = selectTyped as unknown as (
    condition: TslNode,
    whenTrue: TslNode,
    whenFalse: TslNode
) => TslNode;
/** `max(a, b)` (`TslNode`). */
export const max = maxTyped as unknown as (a: TslNode, b: TslNode) => TslNode;
/** `min(a, b)` (`TslNode`). */
export const min = minTyped as unknown as (a: TslNode, b: TslNode) => TslNode;
/** `If(condition, body).Else(...)` with dynamic node conditions. */
export const If = IfTyped as unknown as (
    condition: TslNode,
    body: () => void
) => { Else(otherwise: () => void): void };

/**
 * `Loop(params, body)` with the r187 `name` option (LoopNode.generate() reads `param.name`) and
 * dynamically built bounds. Each nested loop needs an explicit `name`: TSL names a single-parameter
 * loop `i`, and an inner loop with the same name shadows the outer one in the generated WGSL.
 */
export const vsmLoop = Loop as unknown as (
    params: {
        start?: TslNode;
        end?: TslNode;
        condition?: string;
        type?: string;
        update?: TslNode;
        name?: string;
    },
    body: (inputs: TslNode) => void
) => TslNode;

/**
 * `storage(buffer, type, count)`: the implementation takes three arguments (the type is needed to
 * keep u32/i32 from being inferred as float), while three's typings narrow the call to two.
 */
export const storageOf = storageTyped as unknown as (
    value: unknown,
    type: string,
    count: number
) => TslNode;

/** `workgroupArray` node with the element accessor the implementation provides. */
export type WorkgroupArrayNode = ReturnType<typeof workgroupArrayTyped> & {
    element(index: TslNode): TslNode;
};

/** `workgroupArray(type, count)` (`var<workgroup>` array; the TSL equivalent of `groupshared`). */
export const workgroupArray = workgroupArrayTyped as unknown as (
    type: string,
    count: number
) => WorkgroupArrayNode;

/** `atomicAdd(pointer, value)` (`TslNode`); the pointer must be an atomic storage element. */
export const atomicAdd = atomicAddTyped as unknown as (pointer: TslNode, value: TslNode) => TslNode;
/** `atomicMin(pointer, value)` (`TslNode`); returns the value before the update. */
export const atomicMin = atomicMinTyped as unknown as (pointer: TslNode, value: TslNode) => TslNode;
/** `atomicMax(pointer, value)` (`TslNode`); returns the value before the update. */
export const atomicMax = atomicMaxTyped as unknown as (pointer: TslNode, value: TslNode) => TslNode;
/** `atomicOr(pointer, value)` (`TslNode`); returns the value before the update. */
export const atomicOr = atomicOrTyped as unknown as (pointer: TslNode, value: TslNode) => TslNode;
/** `atomicLoad(pointer)` (`TslNode`). */
export const atomicLoad = atomicLoadTyped as unknown as (pointer: TslNode) => TslNode;
/** `atomicStore(pointer, value)` statement. */
export const atomicStore = atomicStoreTyped as unknown as (
    pointer: TslNode,
    value: TslNode
) => TslNode;

/** `Loop`'s `break` statement (`Break()`), for the "first match wins" searches in UE loops. */
export const Break = BreakTyped as unknown as () => TslNode;

/**
 * `localId` (`SV_GroupThreadID` / WGSL `local_invocation_id`). The alias exists for the same reason
 * as `globalId` in the kernels: the node is `any` like every other TSL handle here.
 */
export const localId = localIdTyped as unknown as TslNode;

export { workgroupBarrier };

// --- Phase-4 sampling graph aliases (same boundary rules as the kernel aliases above) ---

/** `float(value)` (`TslNode`). */
export const float = floatTyped as unknown as (value?: TslNode | number) => TslNode;
/** `vec2(...)` (`TslNode`). */
export const vec2 = vec2Typed as unknown as (...values: Array<TslNode | number>) => TslNode;
/** `vec3(...)` (`TslNode`). */
export const vec3 = vec3Typed as unknown as (...values: Array<TslNode | number>) => TslNode;
/** `vec4(...)` (`TslNode`). */
export const vec4 = vec4Typed as unknown as (...values: Array<TslNode | number>) => TslNode;
/** `ivec2(...)` (`TslNode`). */
export const ivec2 = ivec2Typed as unknown as (...values: Array<TslNode | number>) => TslNode;
/** `uvec2(...)` (`TslNode`). Component-wise float/uint -> uvec2 vector conversion. */
export const uvec2 = uvec2Typed as unknown as (...values: Array<TslNode | number>) => TslNode;
/** `dot(a, b)` (`TslNode`). */
export const dot = dotTyped as unknown as (a: TslNode, b: TslNode) => TslNode;
/** `clamp(v, low, high)` (`TslNode`). */
export const clamp = clampTyped as unknown as (
    v: TslNode,
    low: TslNode | number,
    high: TslNode | number
) => TslNode;
/** `fract(v)` (`TslNode`). */
export const fract = fractTyped as unknown as (v: TslNode) => TslNode;
/** `exp2(v)` (`TslNode`). */
export const exp2 = exp2Typed as unknown as (v: TslNode) => TslNode;
/** `cos(v)` (`TslNode`). */
export const cos = cosTyped as unknown as (v: TslNode) => TslNode;
/** `sin(v)` (`TslNode`). */
export const sin = sinTyped as unknown as (v: TslNode) => TslNode;
/** `normalize(v)` (`TslNode`). */
export const normalize = normalizeTyped as unknown as (v: TslNode) => TslNode;
/** `cross(a, b)` (`TslNode`). */
export const cross = crossTyped as unknown as (a: TslNode, b: TslNode) => TslNode;
/** `length(v)` (`TslNode`). */
export const length = lengthTyped as unknown as (v: TslNode) => TslNode;
/** `textureLoad(texture, coordinates, mipLevel)` (`TslNode`). */
export const textureLoad = textureLoadTyped as unknown as (
    texture: unknown,
    coordinates: TslNode,
    mipLevel?: TslNode | number
) => TslNode;
/** `uintBitsToFloat(word)` (`TslNode`). */
export const uintBitsToFloat = uintBitsToFloatTyped as unknown as (word: TslNode) => TslNode;
/** `bitcast(node, type)` (`TslNode`). */
export const bitcast = bitcastTyped as unknown as (node: TslNode, type: string) => TslNode;
/** `screenCoordinate` node (main-view pixel coordinates, float vec2). */
export const screenCoordinate = screenCoordinateTyped as unknown as TslNode;
/** `positionWorld` node (world-space position of the shaded fragment). */
export const positionWorld = positionWorldTyped as unknown as TslNode;
/** `normalWorld` node (world-space normal of the shaded fragment). */
export const normalWorld = normalWorldTyped as unknown as TslNode;
/** `subgroupOr(value)` (`TslNode`); `WaveActiveAllTrue` is `subgroupOr(mask) == 0`. */
export const subgroupOr = subgroupOrTyped as unknown as (value: TslNode) => TslNode;
/** `Fn(body)`: builds a node-graph function; the result is called to produce a node. */
export const Fn = FnTyped as unknown as (body: () => TslNode) => () => TslNode;
