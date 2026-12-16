/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { float } from "three/tsl";
import { type Renderer, type RenderTarget, Texture, TextureLoader } from "three/webgpu";

import { AtmosphereContext } from "../../src/atmosphere/AtmosphereContext";
import { CloudRenderNode } from "../../src/atmosphere/CloudRenderNode";
import { linkCloudShadow } from "../../src/clouds/cloudShadowBinding";
import { DEFAULT_SHADOW_MAP_SIZE } from "../../src/clouds/QualityPresets";

/**
 * The shadow maps, the ground-shadow atlas that stacks them and the cascade
 * texel snapping all follow the quality preset's map size. The preset used to
 * declare 256/512/1024 while every map was allocated at a fixed 512.
 *
 * The atlas itself is the atmosphere context's, shared by every cloud node of
 * that context: lit materials bind it when their program is built, so it must
 * not come and go with the cloud nodes.
 *
 * The node is driven headless: with the cloud renderer marked ready,
 * setQuality applies a preset without a renderer, and RenderTarget.setSize
 * only records the size.
 */

interface ShadowTarget {
    width: number;
    height: number;
}

interface NodeInternals {
    cloudRenderReady: boolean;
    shadowMRT: ShadowTarget;
    shadowResolvedMRT: ShadowTarget;
    shadowHistoryMRT: ShadowTarget;
    shadowArrayTexture: ShadowTarget;
    shadowArrayNode: unknown;
    cascadedShadowMaps: { mapSize: { x: number; y: number }; cascadeCount: number };
    cloudUniforms: { shadowTexelSize: { value: { x: number; y: number } } };
    _shadowResolveFrameCount: number;
    cloudInitialized: boolean;
    ensureCloudInit(renderer: Renderer): Promise<void>;
    setup(builder: unknown): unknown;
    dispose(): void;
}

const SHADOW_CASCADE_COUNT = 3;

function makeReadyNode(): NodeInternals {
    const node = new CloudRenderNode(float(0)) as unknown as NodeInternals;
    node.cloudRenderReady = true;
    return node;
}

/** A renderer whose context answers getAtmosphere(), as the engine's does. */
function makeSharedNode(context: AtmosphereContext): NodeInternals {
    const renderer = { contextNode: { value: { getAtmosphere: () => context } } };
    const node = new CloudRenderNode(
        float(0),
        null,
        renderer as unknown as Renderer
    ) as unknown as NodeInternals;
    node.cloudRenderReady = true;
    return node;
}

function countDisposals(target: ShadowTarget & RenderTarget): () => number {
    let count = 0;
    target.addEventListener("dispose", () => ++count);
    return () => count;
}

/** Everything that must agree on the map size, as plain arrays. */
function layout(node: NodeInternals): Record<string, unknown> {
    const maps = [node.shadowMRT, node.shadowResolvedMRT, node.shadowHistoryMRT];
    return {
        maps: maps.map(rt => [rt.width, rt.height]),
        atlas: [node.shadowArrayTexture.width, node.shadowArrayTexture.height],
        cascadeMapSize: [node.cascadedShadowMaps.mapSize.x, node.cascadedShadowMaps.mapSize.y],
        texel: [
            node.cloudUniforms.shadowTexelSize.value.x,
            node.cloudUniforms.shadowTexelSize.value.y
        ]
    };
}

function expectedLayout(size: number): Record<string, unknown> {
    return {
        maps: Array.from({ length: 3 }, () => [size, size]),
        atlas: [size, size * SHADOW_CASCADE_COUNT],
        cascadeMapSize: [size, size],
        texel: [1 / size, 1 / size]
    };
}

describe("CloudRenderNode（阴影图尺寸跟随质量预设）", function () {
    it("新建节点按默认尺寸分配三张阴影图与图集", function () {
        expect(layout(makeReadyNode())).to.deep.equal(expectedLayout(DEFAULT_SHADOW_MAP_SIZE));
        expect(DEFAULT_SHADOW_MAP_SIZE).to.equal(512);
    });

    it("low：阴影图、图集、级联纹素对齐与采样纹素尺寸一起缩到 256", function () {
        const node = makeReadyNode();
        node.setQuality("low");
        expect(layout(node)).to.deep.equal(expectedLayout(256));
    });

    it("换尺寸后阴影时域解析重新起步（历史缓冲是按旧尺寸排布的）", function () {
        const node = makeReadyNode();
        node._shadowResolveFrameCount = 7;
        node.setQuality("low");
        expect(node._shadowResolveFrameCount).to.equal(0);
    });

    it("同一尺寸的预设之间切换不重新分配、不打断时域累积", function () {
        const node = makeReadyNode();
        node.setQuality("low");
        node._shadowResolveFrameCount = 9;
        // low and medium share the 256 maps
        node.setQuality("medium");
        expect(layout(node)).to.deep.equal(expectedLayout(256));
        expect(node._shadowResolveFrameCount).to.equal(9);
        // ultra keeps the high preset's 512
        node.setQuality("high");
        node.setQuality("ultra");
        expect(layout(node)).to.deep.equal(expectedLayout(512));
    });

    it("high：回到 512；来回切换后不残留", function () {
        const node = makeReadyNode();
        for (const preset of ["low", "high", "medium", "ultra", "high"] as const) {
            node.setQuality(preset);
        }
        expect(layout(node)).to.deep.equal(expectedLayout(512));
    });
});

describe("CloudRenderNode（共享的地面云影图集）", function () {
    it("同一上下文的云节点写同一张图集：关云再开云建的新节点沿用", function () {
        const context = new AtmosphereContext();
        const first = makeSharedNode(context);
        expect(context.cloudShadowAtlas).to.equal(first.shadowArrayTexture);
        expect(context.cloudShadowArrayNode).to.equal(first.shadowArrayNode);

        const second = makeSharedNode(context);
        expect(second.shadowArrayTexture).to.equal(first.shadowArrayTexture);
        expect(second.shadowArrayNode).to.equal(first.shadowArrayNode);
    });

    it("登记图集不等于出帧：节点建好时地面仍不按云影遮光", function () {
        const context = new AtmosphereContext();
        makeSharedNode(context);
        expect(context.cloudShadowEnabled).to.equal(false);
    });

    it("新节点按自己的阴影图尺寸重排共享图集", function () {
        const context = new AtmosphereContext();
        const first = makeSharedNode(context);
        first.setQuality("low");

        // 512 maps over the atlas the first node laid out at 256.
        const second = makeSharedNode(context);
        expect([second.shadowArrayTexture.width, second.shadowArrayTexture.height]).to.deep.equal([
            512,
            512 * SHADOW_CASCADE_COUNT
        ]);
        expect(layout(second)).to.deep.equal(expectedLayout(512));
    });

    it("节点销毁：让出出帧的槽位，共享图集不释放", function () {
        const context = new AtmosphereContext();
        const node = makeSharedNode(context);
        linkCloudShadow(context, node);
        const atlas = node.shadowArrayTexture;
        const disposals = countDisposals(atlas);

        node.dispose();
        expect(context.cloudShadowEnabled).to.equal(false);
        expect(context.cloudShadowAtlas).to.equal(atlas);
        expect(disposals()).to.equal(0);
    });

    it("别的节点销毁不影响正在出帧的节点", function () {
        const context = new AtmosphereContext();
        const active = makeSharedNode(context);
        linkCloudShadow(context, active);

        // The render graph is rebuilt while its predecessor is disposed.
        makeSharedNode(context).dispose();
        expect(context.cloudShadowEnabled).to.equal(true);
        expect(context.cloudShadowOwner).to.equal(active);
    });

    it("没有渲染器的节点独占图集，销毁时释放", function () {
        const node = makeReadyNode();
        const atlas = node.shadowArrayTexture;
        const disposals = countDisposals(atlas);
        node.dispose();
        expect(disposals()).to.equal(1);
    });

    it("没有上下文可共享时，重复 setup 不重建私有图集", function () {
        const node = makeReadyNode();
        const atlas = node.shadowArrayTexture;
        const disposals = countDisposals(atlas);
        node.setup({ renderer: undefined });
        node.setup({ renderer: undefined });
        expect(node.shadowArrayTexture).to.equal(atlas);
        expect(disposals()).to.equal(0);
    });

    it("上下文在构造时还取不到：setup 时补上登记，换成共享图集", function () {
        const context = new AtmosphereContext();
        // The renderer's context carries no atmosphere yet.
        const late: { contextNode: { value?: unknown } } = { contextNode: {} };
        const node = new CloudRenderNode(
            float(0),
            null,
            late as unknown as Renderer
        ) as unknown as NodeInternals;
        expect(context.cloudShadowAtlas).to.equal(null);
        expect(node.shadowArrayTexture).to.not.equal(null);

        late.contextNode.value = { getAtmosphere: () => context };
        // Keeps setup() from loading the cloud textures.
        node.cloudInitialized = true;
        node.setup({ renderer: late });
        expect(node.shadowArrayTexture).to.equal(context.cloudShadowAtlas);
        expect(node.shadowArrayNode).to.equal(context.cloudShadowArrayNode);
    });
});

describe("CloudRenderNode（云资源 URL 只解析一次）", function () {
    const GLOBAL = globalThis as unknown as {
        window?: { FLYWAVE_BASE_URL?: string };
        fetch?: typeof globalThis.fetch;
    };
    let savedWindow: { FLYWAVE_BASE_URL?: string } | undefined;
    let createdWindow = false;
    let savedBaseUrl: string | undefined;
    let savedLoadAsync: TextureLoader["loadAsync"];
    let savedFetch: typeof globalThis.fetch;

    beforeEach(function () {
        // Environment-agnostic stubbing: in the karma browser window is
        // getter-only (it cannot be replaced or removed wholesale), so only its
        // FLYWAVE_BASE_URL property is manipulated; under node (the atmosphere
        // package test chain) window is undefined and can be created temporarily.
        savedWindow = GLOBAL.window;
        createdWindow = savedWindow == null;
        if (savedWindow == null) {
            savedWindow = {};
            GLOBAL.window = savedWindow;
        }
        savedBaseUrl = savedWindow.FLYWAVE_BASE_URL;
        // A sub-path base is what breaks when the base is applied twice:
        // "/vendor/" + "resources/..." resolved again yields "/vendor/vendor/...".
        savedWindow.FLYWAVE_BASE_URL = "/vendor/";
        savedLoadAsync = TextureLoader.prototype.loadAsync;
        savedFetch = GLOBAL.fetch;
    });

    afterEach(function () {
        TextureLoader.prototype.loadAsync = savedLoadAsync;
        GLOBAL.fetch = savedFetch;
        if (createdWindow) {
            delete GLOBAL.window;
        } else if (savedWindow != null) {
            if (savedBaseUrl === undefined) delete savedWindow.FLYWAVE_BASE_URL;
            else savedWindow.FLYWAVE_BASE_URL = savedBaseUrl;
        }
    });

    it("ensureCloudInit 以同一个基址请求四个纹理，不出现 /vendor/vendor", async function () {
        const requested: string[] = [];
        TextureLoader.prototype.loadAsync = function (url: string) {
            requested.push(url);
            return Promise.resolve(new Texture());
        };
        GLOBAL.fetch = ((url: string) => {
            requested.push(url);
            return Promise.resolve({
                arrayBuffer: async () => new Uint8Array(128 ** 3).buffer
            });
        }) as unknown as typeof globalThis.fetch;

        // No renderer: the constructor must not start loading on its own.
        const node = new CloudRenderNode(float(0)) as unknown as NodeInternals;
        expect(node.cloudInitialized).to.equal(false);

        await node.ensureCloudInit({} as Renderer);

        expect(requested).to.deep.equal([
            "/vendor/resources/clouds/local_weather.png",
            "/vendor/resources/clouds/turbulence.png",
            "/vendor/resources/clouds/shape.bin",
            "/vendor/resources/clouds/shape_detail.bin"
        ]);
        expect(node.cloudRenderReady).to.equal(true);
    });
});
