#!/usr/bin/env node
/* Copyright (C) 2025 flywave.gl contributors */

/**
 * flywave-nanite-tools CLI wrapper: loads the package build output lib/cli.js.
 * During development, bundle src/cli.ts with esbuild and run it directly
 * (see package.json / README).
 */

import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = join(here, '../lib/cli.js');

if (!fs.existsSync(cliPath)) {
    console.error(
        'flywave-nanite-tools: lib/cli.js not found — build the package first ' +
            '(pnpm --filter @flywave/flywave-nanite-tools run build), or bundle ' +
            'src/cli.ts with esbuild and run it directly.'
    );
    process.exit(1);
}

// CJS 产物经 ESM import 加载时，src/cli.ts 的 require.main 自动执行守卫不成立
// （曾经静默空转 exit 0）——这里显式调用导出的 cliMain 并透传退出码
const cli = await import(cliPath);
const main = cli.cliMain ?? cli.default?.cliMain;
if (typeof main !== 'function') {
    console.error('flywave-nanite-tools: lib/cli.js 未导出 cliMain。');
    process.exit(1);
}
process.exitCode = await main(process.argv.slice(2));
