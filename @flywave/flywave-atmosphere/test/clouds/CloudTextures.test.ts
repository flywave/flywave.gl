/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { Data3DTexture, Texture, TextureLoader } from "three/webgpu";

import { CloudTextures } from "../../src/clouds/CloudTextures";

type FetchLike = typeof globalThis.fetch;

/** Texture bytes for one 3D texture of the given size. */
const volume = (size: number): ArrayBuffer => new Uint8Array(size ** 3).buffer;

describe("CloudTextures（加载缓存）", function () {
    const GLOBAL = globalThis as unknown as { fetch?: FetchLike };
    let savedFetch: FetchLike | undefined;
    let savedLoadAsync: TextureLoader["loadAsync"];

    beforeEach(function () {
        savedFetch = GLOBAL.fetch;
        savedLoadAsync = TextureLoader.prototype.loadAsync;
        // No DOM in node: hand out plain textures instead of decoding PNGs.
        TextureLoader.prototype.loadAsync = () => Promise.resolve(new Texture());
    });

    afterEach(function () {
        GLOBAL.fetch = savedFetch;
        TextureLoader.prototype.loadAsync = savedLoadAsync;
    });

    function installFetch(script: ReadonlyArray<"fail" | "ok">): { calls: number[] } {
        const state = { calls: [] as number[] };
        let call = 0;
        GLOBAL.fetch = (() => {
            const step = script[Math.min(call++, script.length - 1)];
            state.calls.push(step === "fail" ? 0 : 1);
            return step === "fail"
                ? Promise.reject(new Error("network down"))
                : Promise.resolve({ arrayBuffer: async () => volume(call % 2 ? 128 : 32) });
        }) as FetchLike;
        return state;
    }

    it("加载失败不被缓存：下一次 load() 重新尝试并成功", async function () {
        // shape.bin fails on the first load; the retry fetches both volumes again.
        const fetchState = installFetch(["fail", "ok", "ok"]);
        const url = "http://clouds.test/retry/";

        let error: unknown;
        try {
            await CloudTextures.load(url);
        } catch (caught) {
            error = caught;
        }
        expect(error).to.be.instanceOf(Error);
        expect((error as Error).message).to.include("network down");
        // Loader failures (a DOM Event for an <img>) used to surface with no
        // message and no hint of which asset failed.
        expect((error as Error).message).to.include(url + "shape.bin");

        const textures = await CloudTextures.load(url);
        expect(fetchState.calls).to.deep.equal([0, 1, 1]);
        expect(textures.shapeTexture).to.be.instanceOf(Data3DTexture);
        expect(textures.shapeDetailTexture).to.be.instanceOf(Data3DTexture);
        expect(textures.localWeatherTexture).to.be.instanceOf(Texture);
        expect(textures.turbulenceTexture).to.be.instanceOf(Texture);
    });

    it("成功加载只执行一次：后续调用拿到同一组纹理", async function () {
        installFetch(["ok"]);
        const url = "http://clouds.test/cached/";
        const first = await CloudTextures.load(url);
        const second = await CloudTextures.load(url);
        expect(second).to.equal(first);
    });
});
