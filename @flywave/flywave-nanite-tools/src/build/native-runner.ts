/* Copyright (C) 2025 flywave.gl contributors */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

/** 定位 native/ 下的 CLI 二进制：env 覆盖 → 从 cwd 向上找包目录。 */
export function resolveNativeBinary(name: 'nanite-dag'): string {
    const env = process.env.NANITE_NATIVE_BIN_DIR;
    if (env) return join(env, name);
    let dir = resolve();
    for (;;) {
        const candidate = join(dir, 'packages', 'flywave-nanite-tools', 'native', 'bin', name);
        try {
            readFileSync(candidate);
            return candidate;
        } catch {
            /* keep walking up */
        }
        const candidateLocal = join(dir, 'native', 'bin', name);
        try {
            readFileSync(candidateLocal);
            return candidateLocal;
        } catch {
            /* keep walking up */
        }
        const parent = resolve(dir, '..');
        if (parent === dir) break;
        dir = parent;
    }
    throw new Error(
        `native/bin/${name} not found — build it first: cd packages/flywave-nanite-tools/native && ./build.sh`
    );
}

/** 跑一次 native CLI（输入/输出均为小端二进制 Buffer）；进程失败抛错。 */
export function runNativeProcess(bin: string, input: Buffer): Buffer {
    const dir = mkdtempSync(join(tmpdir(), 'nanite-native-'));
    const inPath = join(dir, 'in.bin');
    const outPath = join(dir, 'out.bin');
    writeFileSync(inPath, input);
    // 调试钩子：把序列化后的 native 输入复制到指定路径，便于直接用
    // sanitizer / 调试器复跑（原临时目录仍会在失败时清理）。
    if (process.env.NANITE_KEEP_INPUT) {
        writeFileSync(process.env.NANITE_KEEP_INPUT, input);
    }

    // stderr 直通宿主（诊断可见且避免 pipe 缓冲满导致的写阻塞死锁）
    const proc = spawnSync(bin, [inPath, outPath], { stdio: ['ignore', 'ignore', 'inherit'] });
    if (proc.error) {
        throw new Error(`${bin} spawn error: ${String(proc.error)}`);
    }
    if (proc.status !== 0) {
        rmSync(dir, { recursive: true, force: true });
        throw new Error(`${bin} failed (status=${proc.status} signal=${proc.signal})`);
    }
    const out = readFileSync(outPath);
    rmSync(dir, { recursive: true, force: true });
    return out;
}
