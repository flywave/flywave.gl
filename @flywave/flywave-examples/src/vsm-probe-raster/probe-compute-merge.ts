/* Copyright (C) 2026 flywave.gl contributors */

/**
 * R5: merge a compute-written u32 depth buffer into the hardware depth pool.
 *
 * The compute kernel writes float bit patterns into a `u32` storage buffer.
 * A fullscreen triangle then writes `bitcast(word)` through `material.depthNode`
 * and relies on the reversed-depth `greater-equal` test to keep `max(hw, compute)`.
 */

import {
    OrthographicCamera,
    Scene,
    StorageBufferAttribute
} from "three/webgpu";
import {
    Discard,
    Fn,
    If,
    bitcast,
    globalId,
    screenCoordinate,
    select,
    storage,
    uint,
    vec4
} from "three/tsl";

import {
    addBox,
    channelAt,
    clearPoolDepth,
    createDepthPool,
    createFullscreenPass,
    DepthWindowExporter,
    disposeDepthPool,
    floatBits,
    getDevice,
    renderRetained,
    type ProbeEnv,
    type ProbeResult
} from "./probe-core";

const POOL_WIDTH = 4096;
const POOL_HEIGHT = 2048;
const WINDOW = 64;

/** R5 entry point. */
export async function runR5(env: ProbeEnv): Promise<ProbeResult> {
    const { renderer } = env;
    const pool = createDepthPool(POOL_WIDTH, POOL_HEIGHT);
    const exporter = new DepthWindowExporter(pool.depth, WINDOW);

    const winX = POOL_WIDTH / 2 - WINDOW / 2;
    const winY = POOL_HEIGHT / 2 - WINDOW / 2;

    // Hardware base: a small near box in front of a wide far box.
    const scene = new Scene();
    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
    camera.updateMatrixWorld(true);
    const nearBox = addBox(scene, 0, 0, -5, 0.2, 0xff4040);
    const farBox = addBox(scene, 0, 0, -8, 1.6, 0x4040ff);
    nearBox.visible = true;
    farBox.visible = true;
    clearPoolDepth(renderer, pool);
    renderRetained(renderer, pool, scene, camera);

    const hw = await exporter.read(renderer, winX, winY);
    // A reference window above the compute window: compute leaves it at 0.
    const reference = await exporter.read(renderer, winX, winY - WINDOW - 16);

    // Compute depth: 0.5 on even columns, 0.99 on odd columns inside the window.
    const pixels = POOL_WIDTH * POOL_HEIGHT;
    const attribute = new (StorageBufferAttribute as any)(pixels, 1, Uint32Array);
    const storageNode = storage as any;
    const depthWrite = storageNode(attribute, "uint", pixels);
    const depthRead = storageNode(attribute, "uint", pixels).toReadOnly();
    const bitsLow = floatBits(0.5);
    const bitsHigh = floatBits(0.99);
    const uWinX = uint(winX);
    const uWinY = uint(winY);
    const uWinSize = uint(WINDOW);
    const kernel = Fn(() => {
        const x = globalId.x;
        const y = globalId.y;
        If(
            x.greaterThanEqual(uWinX)
                .and(x.lessThan(uWinX.add(uWinSize)))
                .and(y.greaterThanEqual(uWinY))
                .and(y.lessThan(uWinY.add(uWinSize))),
            () => {
                const odd = x.bitAnd(uint(1)).equal(uint(1));
                const bits = select(odd, uint(bitsHigh), uint(bitsLow));
                depthWrite.element(y.mul(uint(POOL_WIDTH)).add(x)).assign(bits);
            }
        );
    })().computeKernel([8, 8, 1]);
    renderer.compute(kernel, [POOL_WIDTH / 8, POOL_HEIGHT / 8, 1]);

    // Read back four words of the compute buffer itself.
    const words = new Uint32Array(
        await renderer.getArrayBufferAsync(
            attribute,
            null,
            (winY * POOL_WIDTH + winX) * 4,
            WINDOW * 4
        )
    );
    const expectedBits = (x: number): number => ((x & 1) === 1 ? bitsHigh : bitsLow);
    const wordsMatch = Array.from(words).every((word, x) => word === expectedBits(x));

    // Merge: fragment writes bitcast(word) as depth, discards zero words.
    const readWord = () =>
        depthRead.element(
            uint(screenCoordinate.y)
                .mul(uint(POOL_WIDTH))
                .add(uint(screenCoordinate.x))
        );
    const merge = createFullscreenPass(
        () => {
            const word = readWord();
            Discard(word.equal(uint(0)));
            return vec4(0.0, 0.0, 0.0, 1.0);
        },
        {
            depthNode: () => bitcast(readWord(), "float"),
            colorWrite: true,
            depthTest: true,
            depthWrite: true
        }
    );

    renderer.setRenderTarget(pool.rt);
    renderer.render(merge.scene, merge.camera);

    const merged = await exporter.read(renderer, winX, winY);
    const mergedReference = await exporter.read(renderer, winX, winY - WINDOW - 16);

    let mismatches = 0;
    let computeWins = 0;
    let hardwareWins = 0;
    let maxError = 0;
    const expectedLow = 0.5;
    const expectedHigh = 0.99;
    for (let y = 0; y < WINDOW; y++) {
        for (let x = 0; x < WINDOW; x++) {
            const hardware = channelAt(hw, WINDOW, x, y);
            const compute = x % 2 === 1 ? expectedHigh : expectedLow;
            const expected = Math.max(hardware, compute);
            const actual = channelAt(merged, WINDOW, x, y);
            maxError = Math.max(maxError, Math.abs(actual - expected));
            if (Math.abs(actual - expected) > 1e-6) {
                mismatches++;
            }
            if (compute > hardware) {
                computeWins++;
            } else {
                hardwareWins++;
            }
        }
    }

    let referenceStable = true;
    for (let y = 0; y < WINDOW; y++) {
        for (let x = 0; x < WINDOW; x++) {
            if (
                Math.abs(
                    channelAt(reference, WINDOW, x, y) - channelAt(mergedReference, WINDOW, x, y)
                ) > 1e-7
            ) {
                referenceStable = false;
            }
        }
    }

    const hardwareDepth = channelAt(hw, WINDOW, WINDOW / 2, WINDOW / 2);
    const mergedCenter = channelAt(merged, WINDOW, WINDOW / 2, WINDOW / 2);
    const pass =
        wordsMatch &&
        mismatches === 0 &&
        hardwareWins > 0 &&
        computeWins > 0 &&
        referenceStable &&
        Math.abs(mergedCenter - Math.max(hardwareDepth, expectedLow)) < 1e-7;

    env.log(
        `R5 merged mismatches=${mismatches} maxErr=${maxError} hwWins=${hardwareWins} computeWins=${computeWins}`
    );
    exporter.dispose();
    renderer.setRenderTarget(null);
    disposeDepthPool(pool);
    await getDevice(renderer)?.queue?.onSubmittedWorkDone();

    return makeResult(
        "R5 compute u32 depth merged via depthNode",
        pass,
        `computeWordsMatch=${wordsMatch} mismatchedTexels=${mismatches}/${WINDOW * WINDOW} maxError=${maxError} hardwareWins=${hardwareWins} computeWins=${computeWins} referenceStable=${referenceStable} hwCenter=${hardwareDepth.toFixed(
            6
        )} mergedCenter=${mergedCenter.toFixed(6)} expectedCenter=${Math.max(
            hardwareDepth,
            expectedLow
        ).toFixed(6)}`
    );
}

function makeResult(name: string, pass: boolean, detail: string): ProbeResult {
    return { name, pass, detail };
}
