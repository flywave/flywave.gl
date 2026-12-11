/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Source runner for flywave-nanite-tools (Node >= 22.6 type stripping).
 *
 * The package's published bin loads `lib/cli.js` (a tsc product). This runner
 * executes `src/cli.ts` directly through Node's type stripping + a tiny
 * extensionless-import loader, so a global install sees the current source
 * without running a build. `bin/flywave-nanite-source` wires the required Node
 * flags and NANITE_NATIVE_BIN_DIR.
 */

import { createRequire } from "node:module";

// The CLI's texture codecs are CJS `require("pngjs" / "jpeg-js")` calls; make
// `require` available in this ESM runner before importing the CLI.
globalThis.require = createRequire(new URL("../", import.meta.url));

const { cliMain } = await import(new URL("../src/cli.ts", import.meta.url).href);

try {
    process.exitCode = await cliMain(process.argv.slice(2));
} catch (error) {
    console.error(error);
    process.exitCode = 1;
}
