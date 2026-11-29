/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { type RenderTarget, HalfFloatType, LinearFilter, Matrix4, Vector2 } from "three/webgpu";

import { AtmosphereLight } from "../../src/atmosphere/AtmosphereLight";
import { AtmosphereLightNode } from "../../src/atmosphere/AtmosphereLightNode";
import {
    type CloudShadowSource,
    acquireCloudShadowAtlas,
    linkCloudShadow,
    unlinkCloudShadow
} from "../../src/clouds/cloudShadowBinding";
import { DEFAULT_SHADOW_MAP_SIZE } from "../../src/clouds/QualityPresets";

/**
 * Ground cloud shadows are wired through the atmosphere context: the cloud
 * node copies its resolved shadow cascades into an atlas the context keeps for
 * all of its cloud nodes, and the atmosphere light binds that atlas. Lit
 * materials decide at build time whether they sample it, so the atlas must be
 * the same one whatever cloud node fills it — and a program built before any
 * atlas existed has to be rebuilt once.
 */

interface FakeContext extends CloudShadowSource {
    matrixWorldToECEF: { value: Matrix4 };
    cloudShadowEnabled: boolean;
    cloudShadowAtlas: RenderTarget | null;
    cloudShadowArrayNode: unknown;
    cloudShadowOwner: unknown;
    cloudShadowCascadeCount: number;
    cloudShadowFar: number;
    cloudShadowTopHeight: number;
    // Absent on purpose in makeContext(): the node must fall back to the default.
    cloudShadowMapSize?: number;
    cloudShadowMatrices: Matrix4[];
    cloudShadowIntervals: Vector2[];
}

const SLICES = 3;

function makeContext(): FakeContext {
    return {
        matrixWorldToECEF: { value: new Matrix4() },
        cloudShadowEnabled: false,
        cloudShadowAtlas: null,
        cloudShadowArrayNode: null,
        cloudShadowOwner: null,
        cloudShadowCascadeCount: 3,
        cloudShadowFar: 1e5,
        cloudShadowTopHeight: 2300,
        cloudShadowMatrices: Array.from({ length: 4 }, () => new Matrix4()),
        cloudShadowIntervals: Array.from({ length: 4 }, () => new Vector2(0, 1))
    };
}

/** A cloud node publishing its frames: the atlas is registered and enabled. */
function publishCloudFrames(context: FakeContext, owner: unknown = {}): void {
    acquireCloudShadowAtlas(context, SLICES);
    linkCloudShadow(context, owner);
}

// The fields under test are private on the node; the binding is only observable there.
interface NodeInternals {
    atmosphereContext?: FakeContext;
    cloudShadowArrayNode: unknown;
    m_cloudShadowProgram: "unbuilt" | "without" | "with";
    version: number;
    cloudShadowEnabled: { value: number };
    updateBefore(frame: unknown): void;
    usesCloudShadow(): boolean;
}

function makeNode(context: FakeContext, options: { castShadow?: boolean } = {}): NodeInternals {
    const light = new AtmosphereLight(1e5, "sun");
    light.castShadow = options.castShadow === true;
    const node = new AtmosphereLightNode(light) as unknown as NodeInternals;
    node.atmosphereContext = context;
    return node;
}

describe("acquireCloudShadowAtlas（云节点取用地面云影图集）", function () {
    it("没有上下文时各建一张：阴影图尺寸见方、三个级联高、半精度线性过滤", function () {
        const first = acquireCloudShadowAtlas(null, SLICES);
        const second = acquireCloudShadowAtlas(null, SLICES);
        expect(second.atlas).to.not.equal(first.atlas);
        expect(first.atlas.width).to.equal(DEFAULT_SHADOW_MAP_SIZE);
        expect(first.atlas.height).to.equal(DEFAULT_SHADOW_MAP_SIZE * SLICES);
        expect(first.atlas.texture.type).to.equal(HalfFloatType);
        expect(first.atlas.texture.minFilter).to.equal(LinearFilter);
        expect(first.atlas.texture.magFilter).to.equal(LinearFilter);
        expect(first.atlas.depthBuffer).to.equal(false);
    });

    it("登记到上下文：之后的云节点取到同一张图集和同一个纹理节点", function () {
        const context = makeContext();
        const first = acquireCloudShadowAtlas(context, SLICES);
        expect(context.cloudShadowAtlas).to.equal(first.atlas);
        expect(context.cloudShadowArrayNode).to.equal(first.node);

        // Clouds switched off and on: the next cloud node claims the parked pair.
        const second = acquireCloudShadowAtlas(context, SLICES);
        expect(second.atlas).to.equal(first.atlas);
        expect(second.node).to.equal(first.node);
    });

    it("按给定的尺寸与片数建图", function () {
        const atlas = acquireCloudShadowAtlas(null, 2, 256).atlas;
        expect([atlas.width, atlas.height]).to.deep.equal([256, 512]);
    });
});

describe("linkCloudShadow / unlinkCloudShadow（谁在给图集出帧）", function () {
    it("节点解除后地面不再按云影遮光", function () {
        const context = makeContext();
        linkCloudShadow(context, "cloud");
        expect(context.cloudShadowEnabled).to.equal(true);
        expect(context.cloudShadowOwner).to.equal("cloud");

        expect(unlinkCloudShadow(context, "cloud")).to.equal(true);
        expect(context.cloudShadowEnabled).to.equal(false);
        expect(context.cloudShadowOwner).to.equal(null);
    });

    it("槽位已被新节点占用时，旧节点的解除不生效", function () {
        const context = makeContext();
        linkCloudShadow(context, "old");
        linkCloudShadow(context, "new");
        expect(unlinkCloudShadow(context, "old")).to.equal(false);
        expect(context.cloudShadowEnabled).to.equal(true);
        expect(context.cloudShadowOwner).to.equal("new");
        expect(unlinkCloudShadow(context, "new")).to.equal(true);
        expect(context.cloudShadowEnabled).to.equal(false);
    });

    it("重复解除是空操作", function () {
        const context = makeContext();
        linkCloudShadow(context, "cloud");
        expect(unlinkCloudShadow(context, "cloud")).to.equal(true);
        expect(unlinkCloudShadow(context, "cloud")).to.equal(false);
        expect(context.cloudShadowEnabled).to.equal(false);
    });
});

describe("AtmosphereLightNode（地面云影图集绑定）", function () {
    it("上下文登记图集后绑定一次；关云只关 uniform，绑定不变", function () {
        const context = makeContext();
        const node = makeNode(context, { castShadow: true });
        expect(node.cloudShadowArrayNode).to.equal(null);

        publishCloudFrames(context);
        node.updateBefore({});
        expect(node.cloudShadowArrayNode).to.equal(context.cloudShadowArrayNode);
        expect(node.cloudShadowEnabled.value).to.equal(1);

        // Clouds switched off: the atlas keeps its last frame, the light must
        // not sample it.
        unlinkCloudShadow(context, context.cloudShadowOwner);
        node.updateBefore({});
        expect(node.cloudShadowEnabled.value).to.equal(0);
        expect(node.cloudShadowArrayNode).to.equal(context.cloudShadowArrayNode);

        // Clouds switched back on: no new binding to track.
        linkCloudShadow(context, {});
        const version = node.version;
        for (let i = 0; i < 5; ++i) node.updateBefore({});
        expect(node.cloudShadowEnabled.value).to.equal(1);
        expect(node.cloudShadowArrayNode).to.equal(context.cloudShadowArrayNode);
        expect(node.version).to.equal(version);
    });

    it("图集出现之前编译的受光材质要重编：投影光的版本号进材质缓存键", function () {
        const context = makeContext();
        const node = makeNode(context, { castShadow: true });
        // A lit material was built while no atlas existed.
        expect(node.usesCloudShadow()).to.equal(false);
        const version = node.version;

        publishCloudFrames(context);
        node.updateBefore({});
        expect(node.version).to.equal(version + 1);
        // The rebuild samples the atlas; later frames leave the programs alone.
        expect(node.usesCloudShadow()).to.equal(true);
        node.updateBefore({});
        expect(node.version).to.equal(version + 1);
    });

    it("不投影的光：版本号不进缓存键，改推进渲染器的上下文版本", function () {
        const context = makeContext();
        const node = makeNode(context);
        expect(node.usesCloudShadow()).to.equal(false);
        const version = node.version;
        const renderer = { contextNode: { version: 4 } };

        publishCloudFrames(context);
        node.updateBefore({ renderer });
        expect(renderer.contextNode.version).to.equal(5);
        expect(node.version).to.equal(version);
        expect(node.cloudShadowArrayNode).to.equal(context.cloudShadowArrayNode);
    });

    it("没有渲染器可失效时只完成绑定", function () {
        const context = makeContext();
        const node = makeNode(context);
        expect(node.usesCloudShadow()).to.equal(false);
        publishCloudFrames(context);
        node.updateBefore({});
        expect(node.cloudShadowArrayNode).to.equal(context.cloudShadowArrayNode);
    });

    it("还没有受光材质编译过，或程序已含采样：不触发重编", function () {
        // Startup: the atlas is registered before the first lit material.
        const context = makeContext();
        const fresh = makeNode(context, { castShadow: true });
        const renderer = { contextNode: { version: 0 } };
        const version = fresh.version;
        publishCloudFrames(context);
        fresh.updateBefore({ renderer });
        expect(fresh.version).to.equal(version);
        expect(renderer.contextNode.version).to.equal(0);
        expect(fresh.usesCloudShadow()).to.equal(true);

        // Already sampling the atlas.
        fresh.updateBefore({ renderer });
        expect(fresh.version).to.equal(version);
        expect(renderer.contextNode.version).to.equal(0);
    });

    it("级联数等 uniform 跟随上下文", function () {
        const context = makeContext();
        const node = makeNode(context);
        publishCloudFrames(context);
        context.cloudShadowCascadeCount = 2;
        node.updateBefore({});
        const internals = node as unknown as {
            cloudShadowCascadeCount: { value: number };
            cloudShadowFar: { value: number };
        };
        expect(internals.cloudShadowCascadeCount.value).to.equal(2);
        expect(internals.cloudShadowFar.value).to.equal(1e5);
    });
});

describe("AtmosphereLightNode（太阳角大小的半影输入）", function () {
    interface PenumbraUniforms {
        cloudShadowSunAngularRadius: { value: number };
        cloudShadowTexelWorldSizes: { value: { x: number; y: number; z: number; w: number } };
        cloudShadowMaxFilterRadius: { value: number };
    }

    it("太阳角半径、每级联纹素世界尺寸、滤波上限跟随上下文", function () {
        const context = makeContext() as FakeContext & Record<string, unknown>;
        Object.assign(context, {
            cloudShadowSunAngularRadius: 0.05,
            cloudShadowTexelWorldSizes: [36, 75, 268, 1],
            cloudShadowMaxFilterRadius: 6
        });
        const node = makeNode(context) as unknown as PenumbraUniforms & NodeInternals;
        publishCloudFrames(context);
        node.updateBefore({});
        expect(node.cloudShadowSunAngularRadius.value).to.equal(0.05);
        expect(node.cloudShadowTexelWorldSizes.value.toArray()).to.deep.equal([36, 75, 268, 1]);
        expect(node.cloudShadowMaxFilterRadius.value).to.equal(6);
    });

    it("上下文缺这些字段时回退到真实太阳角半径与安全默认值", function () {
        const context = makeContext();
        const node = makeNode(context) as unknown as PenumbraUniforms & NodeInternals;
        publishCloudFrames(context);
        node.updateBefore({});
        expect(node.cloudShadowSunAngularRadius.value).to.equal(0.00465);
        expect(node.cloudShadowTexelWorldSizes.value.toArray()).to.deep.equal([1, 1, 1, 1]);
        expect(node.cloudShadowMaxFilterRadius.value).to.equal(6);
    });
});

describe("AtmosphereLightNode（地面云影的阴影图尺寸）", function () {
    // The adaptive filter radius counts texels of the shadow maps behind the
    // atlas, so both must follow the size the cloud node allocated them at.
    interface SizeUniforms {
        cloudShadowMapSize: { value: number };
        cloudShadowTexelSize: { value: Vector2 };
    }

    it("阴影图尺寸与图集纹素大小跟随上下文，换预设后跟着变", function () {
        const context = makeContext();
        const node = makeNode(context) as unknown as SizeUniforms & NodeInternals;
        publishCloudFrames(context);

        context.cloudShadowMapSize = 256;
        node.updateBefore({});
        expect(node.cloudShadowMapSize.value).to.equal(256);
        expect(node.cloudShadowTexelSize.value.toArray()).to.deep.equal([1 / 256, 1 / 256]);

        context.cloudShadowMapSize = 512;
        node.updateBefore({});
        expect(node.cloudShadowMapSize.value).to.equal(512);
        expect(node.cloudShadowTexelSize.value.toArray()).to.deep.equal([1 / 512, 1 / 512]);
    });

    it("上下文没有尺寸信息时回退到默认的 512", function () {
        const context = makeContext();
        const node = makeNode(context) as unknown as SizeUniforms & NodeInternals;
        publishCloudFrames(context);
        node.updateBefore({});
        expect(node.cloudShadowMapSize.value).to.equal(512);
        expect(node.cloudShadowTexelSize.value.toArray()).to.deep.equal([1 / 512, 1 / 512]);
    });
});
