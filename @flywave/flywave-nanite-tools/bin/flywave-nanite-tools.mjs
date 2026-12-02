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

await import(cliPath);
