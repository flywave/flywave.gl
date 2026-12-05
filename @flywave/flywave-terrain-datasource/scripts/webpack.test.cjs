/* Copyright (C) 2025 flywave.gl contributors */
/*
 * Shader test runner config: bundles test/shaders/*.test.ts into a single CJS
 * file for mocha. Background: the package lib is extensionless ESM, so mocha's
 * `./test/*.js` glob cannot run any .ts file (broken chain); ts-node/tsx are
 * not available, and webpack+ts-loader is the proven in-repo solution (same as
 * @flywave/flywave-3dtile-datasource/scripts/webpack.test.cjs and the
 * @flywave/flywave-atmosphere test runner). The materials under test import
 * only three/tsl and three/webgpu, so no @flywave aliases are needed.
 */
const PKG = __dirname + "/..";
const ROOT = PKG + "/../..";
const TSLOADER =
    ROOT + "/node_modules/.pnpm/ts-loader@9.5.4_typescript@5.8.2_webpack@5.104.1/node_modules";

module.exports = {
    context: PKG,
    mode: "none",
    target: "node",
    entry: "./test/run.cjs",
    output: { path: PKG + "/test-dist", filename: "run.cjs" },
    resolve: {
        extensions: [".ts", ".js"],
        fallback: { path: false }
    },
    resolveLoader: {
        modules: [TSLOADER, PKG + "/node_modules", ROOT + "/node_modules"]
    },
    module: {
        rules: [
            {
                test: /\.ts$/,
                loader: "ts-loader",
                exclude: /node_modules/,
                options: {
                    transpileOnly: true,
                    compilerOptions: {
                        module: "ESNext",
                        target: "ES2022",
                        esModuleInterop: true
                    }
                }
            }
        ]
    },
    stats: "errors-warnings"
};
