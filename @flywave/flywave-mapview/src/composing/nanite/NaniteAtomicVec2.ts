/* Copyright (C) 2025 flywave.gl contributors */

// @ts-nocheck
// (TSL node types are intentionally loose — same convention as the other nanite files.)

import { AtomicFunctionNode, type Node } from "three/webgpu";

/**
 * WGSL 扩展 `atomic_vec2u_min_max` 的 TSL 绑定：对 `atomic<vec2<u32>>` 存储做 64 位
 * 无符号 max。
 *
 * 契约（gpuweb/proposals/atomic-64-min-max.md；Dawn/Tint `wgsl.def` 的 atomics 节）：
 *   - 类型 `atomic<vec2<u32>>` 与它的内置函数都要求着色器顶部 `enable atomic_vec2u_min_max;`。
 *     不启用则 CreateShaderModule 直接报 "The type 'atomic<vec2u>' cannot be used
 *     without the extension 'atomic_vec2u_min_max'"，管线创建失败。
 *   - 标准原子内置的模板约束是 `implicit(T: iu32)`——只接受 32 位标量，`atomicMax` 对
 *     vec2u 没有重载；扩展只提供 `atomicStoreMax` / `atomicStoreMin` 两条语句：
 *     `fn atomicStoreMax(ptr<storage, atomic<vec2<u32>>, read_write>, vec2<u32>)`，无返回值。
 *   - 64 位值 = value.y 为高 32 位、value.x 为低 32 位。
 *
 * three r187 的 AtomicFunctionNode 发的正是 `method( &ptr, value );` 语句（指针构造、
 * 语句形式都与扩展签名一致），builder.enableDirective 也是它自己的扩展开关入口
 * （SubgroupFunctionNode.setup 调 builder.enableSubGroups 同款）——只差这个扩展的
 * 开关。这里沿用同一模式：AtomicFunctionNode 子类在 setup 里启用指令，方法名换成
 * 扩展内置名。
 */
export const WGSL_ATOMIC_VEC2U_MIN_MAX = "atomic_vec2u_min_max";

class AtomicVec2uFunctionNode extends AtomicFunctionNode {
    setup(builder) {
        builder.enableDirective(WGSL_ATOMIC_VEC2U_MIN_MAX);
        return super.setup(builder);
    }
}

/**
 * `atomicStoreMax(&pointer, value);`（语句，无返回值）。
 *
 * @param pointerNode - `storage(..., "uvec2", count).toAtomic()` 的元素
 * @param valueNode - uvec2：(低 32 位, 高 32 位)
 */
export function atomicStoreMaxVec2u(pointerNode: Node, valueNode: Node): Node {
    return new AtomicVec2uFunctionNode("atomicStoreMax", pointerNode, valueNode).toStack();
}
