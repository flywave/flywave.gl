/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { float } from "three/tsl";
import { type Node, NodeFrame, type UniformNode } from "three/webgpu";

import { AtmosphereContext } from "../src/atmosphere/AtmosphereContext";
import { AtmosphereLight } from "../src/atmosphere/AtmosphereLight";
import { AtmosphereLightNode, sunThroughCloudShadow } from "../src/atmosphere/AtmosphereLightNode";

/**
 * `AtmosphereLight.intensity` must scale the light once.
 *
 * three's `AnalyticLightNode.update` folds `light.intensity` into the colour
 * node (`color × intensity`), and the direct light colour is that node times
 * the body's luminance. The port's own `intensity` uniform exists for the
 * indirect term, which bypasses the colour node; multiplying it into the direct
 * term as well (the state before 2026-11-30) made the direct light quadratic
 * in the intensity: 2 gave ×4. Invisible at the default 1, wrong everywhere
 * else. The moon's relative luminance must likewise appear once per term.
 *
 * The graph is inspected rather than rendered: the claim is about which inputs
 * the direct light colour reads, and that is decided before any GPU work.
 */

const MOON_RELATIVE_INTENSITY = 2.5e-6;

interface DirectLightProbe {
    light: AtmosphereLight;
    node: AtmosphereLightNode;
    /** The `lightColor` three multiplies the lighting with. */
    lightColor: Node;
    /** What the node adds to the lighting context's irradiance (ambient). */
    indirectTerm: Node;
    /** The node's own uniform: the indirect term's intensity. */
    intensity: UniformNode<number>;
}

function probeDirectLight(intensity: number, body: "sun" | "moon" = "sun"): DirectLightProbe {
    const light = new AtmosphereLight(1, body);
    light.intensity = intensity;
    const node = new AtmosphereLightNode(light);
    // `setup` picks the context up from the builder's `getAtmosphere`; hand it
    // a real offline context so every uniform the direct term reads exists.
    (node as unknown as { atmosphereContext?: AtmosphereContext }).atmosphereContext =
        new AtmosphereContext();
    node.update(new NodeFrame());

    // The lighting context's irradiance as a sink: the term it receives is
    // wanted below. (The cloud-shadow branch of `setupDirect` uses `If` and
    // needs a live build stack, so it is not exercised here; the formula it
    // applies is pinned by the exported `sunThroughCloudShadow` tests.)
    let indirectTerm: Node | undefined;
    const irradiance = {
        addAssign(node: Node): unknown {
            indirectTerm = node;
            return this;
        }
    };
    const result = node.setupDirect({ context: { irradiance } } as never);
    if (result == null || indirectTerm == null) {
        throw new Error("setupDirect returned no light");
    }
    return {
        light,
        node,
        lightColor: result.lightColor as Node,
        indirectTerm,
        intensity: (node as unknown as { intensity: UniformNode<number> }).intensity
    };
}

/** TSL hands out proxies for raw nodes; identify a node by the proxy it maps to. */
function proxyOf(n: unknown): unknown {
    return (n as { __nodeObject?: unknown } | null | undefined)?.__nodeObject ?? n;
}

/** Every node reachable from `root`, each once. Iterative: the graph is deep. */
function reachable(root: Node): unknown[] {
    const nodes = new Set<unknown>();
    const pending: Node[] = [root];
    while (pending.length > 0) {
        const current = pending.pop() as Node;
        if (nodes.has(proxyOf(current))) {
            continue;
        }
        nodes.add(proxyOf(current));
        for (const child of current.getChildren()) {
            pending.push(child);
        }
    }
    return [...nodes];
}

function withValue(nodes: unknown[], value: number): unknown[] {
    return nodes.filter(current => (current as { value?: unknown }).value === value);
}

/** Graph edges below `root` that read `target`: two multiplies by one uniform count as 2. */
function reads(root: Node, target: unknown): number {
    let count = 0;
    for (const current of reachable(root)) {
        for (const child of (current as Node).getChildren()) {
            if (proxyOf(child) === proxyOf(target)) {
                ++count;
            }
        }
    }
    return count;
}

describe("AtmosphereLightNode intensity（直射光只乘一次 light.intensity）", function () {
    it("the direct light colour reads light.intensity through three's colour node only", function () {
        const { node, lightColor, intensity } = probeDirectLight(2);
        const nodes = reachable(lightColor);

        expect(
            nodes.some(current => proxyOf(current) === proxyOf(node.colorNode)),
            "the colour node carries the intensity (and the shadow map)"
        ).to.equal(true);
        expect(
            nodes.some(current => proxyOf(current) === proxyOf(intensity)),
            "the node's own intensity uniform feeds the indirect term only"
        ).to.equal(false);
    });

    it("three's colour node carries light.intensity exactly once", function () {
        // The direct term relies on this instead of its own multiply.
        const { light, node } = probeDirectLight(2);
        light.color.setRGB(0.5, 0.25, 1);

        node.update(new NodeFrame());

        expect([node.color.r, node.color.g, node.color.b]).to.deep.equal([1, 0.5, 2]);
    });

    it("the indirect term takes its intensity from the node's own uniform", function () {
        const { indirectTerm, intensity } = probeDirectLight(3);

        expect(intensity.value).to.equal(3);
        expect(
            reachable(indirectTerm).some(current => proxyOf(current) === proxyOf(intensity))
        ).to.equal(true);
        expect(probeDirectLight(0).intensity.value).to.equal(0);
    });

    it("the moon's relative luminance scales the indirect uniform and the direct term once each", function () {
        const moon = probeDirectLight(2, "moon");

        expect(moon.intensity.value).to.equal(2 * MOON_RELATIVE_INTENSITY);
        expect(withValue(reachable(moon.lightColor), MOON_RELATIVE_INTENSITY)).to.have.length(1);
    });

    it("the sun's direct term carries no body factor", function () {
        const sun = probeDirectLight(2, "sun");

        expect(sun.intensity.value).to.equal(2);
        expect(withValue(reachable(sun.lightColor), MOON_RELATIVE_INTENSITY)).to.have.length(0);
    });
});

/**
 * `atmosphere.sunIntensity` (the light's `directIntensity`) is the lever that
 * brightens sunlit surfaces without lifting shadows: it scales the direct
 * term only. Reaching the indirect term instead would scale the skylight too
 * and turn it into another exposure control.
 */
describe("AtmosphereLightNode directIntensity（太阳强度只放大直射光）", function () {
    it("defaults to 1: the direct light is the physical sunlight", function () {
        expect(probeDirectLight(1).light.directIntensity.value).to.equal(1);
    });

    it("the direct light colour is multiplied by it once", function () {
        const { light, lightColor } = probeDirectLight(1);

        expect(reads(lightColor, light.directIntensity)).to.equal(1);
    });

    it("the indirect term (skylight) is not scaled by it", function () {
        const { light, indirectTerm } = probeDirectLight(1);

        expect(reads(indirectTerm, light.directIntensity)).to.equal(0);
    });

    it("the moon's direct term takes the same multiplier", function () {
        const moon = probeDirectLight(1, "moon");

        expect(reads(moon.lightColor, moon.light.directIntensity)).to.equal(1);
    });
});

/** Value of an expression built from plain numbers and +, −, ×, ÷, oneMinus. */
function evaluate(node: Node): number {
    const value = (node as { value?: unknown }).value;
    if (typeof value === "number") {
        return value;
    }
    const math = node as {
        isMathNode?: boolean;
        method?: string;
        aNode?: Node;
        bNode?: Node;
    };
    if (math.isMathNode === true && math.aNode != null) {
        const a = evaluate(math.aNode);
        switch (math.method) {
            case "oneMinus":
                return 1 - a;
            case "negate":
                return -a;
            default:
                throw new Error(`unexpected math method ${math.method}`);
        }
    }
    const operator = node as { isOperatorNode?: boolean; op?: string; aNode?: Node; bNode?: Node };
    if (operator.isOperatorNode !== true || operator.aNode == null || operator.bNode == null) {
        throw new Error(`not a plain numeric node: ${(node as object).constructor.name}`);
    }
    const a = evaluate(operator.aNode);
    const b = evaluate(operator.bNode);
    switch (operator.op) {
        case "+":
            return a + b;
        case "-":
            return a - b;
        case "*":
            return a * b;
        case "/":
            return a / b;
        default:
            throw new Error(`unexpected operator ${operator.op}`);
    }
}

/**
 * A cloud shadow keeps a floor of the sun's light so it does not read black
 * (the floor stands in for skylight). That floor is skylight, not sunlight: it
 * must not grow with `atmosphere.sunIntensity`. With the floor scaled along, a
 * ×5.3 sun kept 1.86× the physical light inside its shadows and they washed
 * out (measured on the real frame: the shadow darkened the ground by 13 levels
 * at 1, by 12 at 5.3).
 */
describe("sun through a cloud shadow（云影里保留的光不随太阳强度放大）", function () {
    const CLOUD_SHADOW_FLOOR = 0.35;

    it("in full shadow the receiver keeps the floor of the physical light, whatever the sun strength", function () {
        for (const sunIntensity of [1, 2, 5.3]) {
            const kept = evaluate(
                sunThroughCloudShadow(float(0), float(CLOUD_SHADOW_FLOOR), float(sunIntensity))
            );
            expect(kept).to.be.closeTo(CLOUD_SHADOW_FLOOR, 1e-12);
        }
    });

    it("unshadowed, the receiver gets the sun's strength in full", function () {
        for (const sunIntensity of [1, 2, 5.3]) {
            expect(
                evaluate(
                    sunThroughCloudShadow(float(1), float(CLOUD_SHADOW_FLOOR), float(sunIntensity))
                )
            ).to.be.closeTo(sunIntensity, 1e-12);
        }
    });

    it("in a partial shadow only the visible part of the sun takes the strength", function () {
        expect(
            evaluate(sunThroughCloudShadow(float(0.5), float(CLOUD_SHADOW_FLOOR), float(2)))
        ).to.be.closeTo(CLOUD_SHADOW_FLOOR * 0.5 + 2 * 0.5, 1e-12);
    });

    it("at the default strength it is the previous floor formula", function () {
        for (const visible of [0, 0.37, 0.8, 1]) {
            expect(
                evaluate(sunThroughCloudShadow(float(visible), float(CLOUD_SHADOW_FLOOR), float(1)))
            ).to.be.closeTo(visible * (1 - CLOUD_SHADOW_FLOOR) + CLOUD_SHADOW_FLOOR, 1e-12);
        }
    });

    it("composes the node's own strength uniform and a floor uniform", function () {
        const { node, light } = probeDirectLight(2);
        const floor = float(CLOUD_SHADOW_FLOOR);

        const kept = sunThroughCloudShadow(float(0), floor, light.directIntensity);
        expect(evaluate(kept)).to.be.closeTo(CLOUD_SHADOW_FLOOR, 1e-12);

        // The node owns the floor uniform the helper is fed; its default keeps
        // the physical-light floor until the cloud system sets it.
        const nodeFloor = (node as unknown as { cloudShadowGroundFloor?: { value?: number } })
            .cloudShadowGroundFloor;
        expect(nodeFloor?.value).to.equal(CLOUD_SHADOW_FLOOR);
    });
});
