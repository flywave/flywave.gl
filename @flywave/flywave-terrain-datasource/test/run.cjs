/* Copyright (C) 2025 flywave.gl contributors */
/*
 * Shader test entry (runs inside the bundle). Mocha's bdd interface is
 * installed onto globals via the root suite's pre-require hook; the bundle's
 * require.context executes the test modules directly, so trigger the hook
 * installation manually before loading all *.test.ts files.
 */
const Mocha = require("mocha");

const mocha = new Mocha({ ui: "bdd", reporter: "spec", timeout: 20000 });
mocha.suite.emit("pre-require", globalThis, "bundle", mocha);

const shaderContext = require.context("./shaders", true, /\.test\.ts$/);
shaderContext.keys().forEach(key => shaderContext(key));

mocha.run(failures => {
    process.exitCode = failures ? 1 : 0;
});
