/* Copyright (C) 2025 flywave.gl contributors */

//    Mocha discourages using arrow functions, see https://mochajs.org/#arrow-functions

import { expect } from "chai";
import { uniform } from "three/tsl";

import { AoStandardMaterial } from "../src/AoStandardMaterial";

describe("AoStandardMaterial", function () {
    // Save/restore the static so other suites never see engine state here.
    let savedGlobalAoNode: unknown;

    beforeEach(function () {
        savedGlobalAoNode = AoStandardMaterial.globalAoNode;
        AoStandardMaterial.globalAoNode = null;
    });

    afterEach(function () {
        AoStandardMaterial.globalAoNode = savedGlobalAoNode;
    });

    describe("#constructor()", function () {
        it("leaves the factor unset when the global is not assigned", function () {
            const material = new AoStandardMaterial();
            expect(material.aoLightFactorNode).to.equal(null);
        });

        it("adopts the global AO factor node created BEFORE the instance", function () {
            const factor = uniform(1.0);
            AoStandardMaterial.globalAoNode = factor;
            const material = new AoStandardMaterial();
            expect(material.aoLightFactorNode).to.equal(factor);
        });

        it("keeps pre-existing instances unchanged when the static is assigned later", function () {
            const material = new AoStandardMaterial();
            const factor = uniform(1.0);
            AoStandardMaterial.globalAoNode = factor;
            // Late assignment must not silently mutate existing instances:
            // their graphs were built without the factor, and mutating the
            // field without bumping material.version would desync the cached
            // graph. Hosts assign the static at view setup, before materials.
            expect(material.aoLightFactorNode).to.equal(null);
            expect(AoStandardMaterial.globalAoNode).to.equal(factor);
        });
    });

    describe("#setupOutput()", function () {
        it("multiplies the lit output by the factor when set", function () {
            const factor = uniform(0.5);
            AoStandardMaterial.globalAoNode = factor;
            const material = new AoStandardMaterial();
            // Node-level structural probe: run setupOutput against a minimal
            // fake builder. super.setupOutput only handles fog (fog=false by
            // default → passthrough), so no real renderer is needed.
            const calls: unknown[] = [];
            const fakeSuperOutput = (b: unknown, node: unknown): unknown => {
                calls.push(node);
                return node;
            };
            const proto = Object.getPrototypeOf(material);
            const superSetupOutput = Object.getPrototypeOf(proto).setupOutput;
            (Object.getPrototypeOf(proto) as { setupOutput: unknown }).setupOutput =
                fakeSuperOutput;
            try {
                const outNode = { mul: (f: unknown) => ({ multiplied: true, f }) };
                material.setupOutput({} as unknown, outNode);
                expect(calls.length).to.equal(1);
                expect((calls[0] as { multiplied?: boolean }).multiplied).to.equal(true);
            } finally {
                (Object.getPrototypeOf(proto) as { setupOutput: unknown }).setupOutput =
                    superSetupOutput;
            }
        });

        it("passes the output through untouched when no factor is set", function () {
            const material = new AoStandardMaterial();
            const calls: unknown[] = [];
            const fakeSuperOutput = (b: unknown, node: unknown): unknown => {
                calls.push(node);
                return node;
            };
            const proto = Object.getPrototypeOf(material);
            const superSetupOutput = Object.getPrototypeOf(proto).setupOutput;
            (Object.getPrototypeOf(proto) as { setupOutput: unknown }).setupOutput =
                fakeSuperOutput;
            try {
                const outNode = { mul: () => ({ multiplied: true }) };
                material.setupOutput({} as unknown, outNode);
                expect(calls.length).to.equal(1);
                expect(calls[0]).to.equal(outNode);
            } finally {
                (Object.getPrototypeOf(proto) as { setupOutput: unknown }).setupOutput =
                    superSetupOutput;
            }
        });
    });
});
