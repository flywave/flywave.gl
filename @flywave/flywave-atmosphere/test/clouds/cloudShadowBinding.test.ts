/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";
import { Matrix4, Vector2 } from "three/webgpu";

import { AtmosphereLight } from "../../src/atmosphere/AtmosphereLight";
import { AtmosphereLightNode } from "../../src/atmosphere/AtmosphereLightNode";
import { unlinkCloudShadow } from "../../src/clouds/cloudShadowBinding";

/**
 * Ground cloud shadows are wired through the atmosphere context: the cloud
 * node publishes its shadow atlas there, the atmosphere light node binds it.
 * The cloud node is recreated — atlas included — whenever clouds are switched
 * back on, so both ends must track the atlas by identity.
 */

interface FakeContext {
    matrixWorldToECEF: { value: Matrix4 };
    cloudShadowEnabled: boolean;
    cloudShadowArrayNode: unknown;
    cloudShadowCascadeCount: number;
    cloudShadowFar: number;
    cloudShadowTopHeight: number;
    // Absent on purpose in makeContext(): the node must fall back to the default.
    cloudShadowMapSize?: number;
    cloudShadowMatrices: Matrix4[];
    cloudShadowIntervals: Vector2[];
}

function makeContext(): FakeContext {
    return {
        matrixWorldToECEF: { value: new Matrix4() },
        cloudShadowEnabled: false,
        cloudShadowArrayNode: null,
        cloudShadowCascadeCount: 3,
        cloudShadowFar: 1e5,
        cloudShadowTopHeight: 2300,
        cloudShadowMatrices: Array.from({ length: 4 }, () => new Matrix4()),
        cloudShadowIntervals: Array.from({ length: 4 }, () => new Vector2(0, 1))
    };
}

// The fields under test are private on the node; the binding is only observable there.
type NodeInternals = {
    atmosphereContext?: FakeContext;
    _cloudShadowTexReady: boolean;
    m_cloudShadowBinding: number;
    cloudShadowArrayNode: unknown;
    cloudShadowEnabled: { value: number };
    updateBefore(frame: unknown): void;
    customCacheKey(): number;
};

function makeNode(context: FakeContext): NodeInternals {
    const node = new AtmosphereLightNode(
        new AtmosphereLight(1e5, "sun")
    ) as unknown as NodeInternals;
    node.atmosphereContext = context;
    return node;
}

describe("unlinkCloudShadow（云节点释放地面云影接线）", function () {
    it("上下文仍指向本节点的图集时解除接线", function () {
        const atlas = { id: "atlas" };
        const context = { cloudShadowEnabled: true, cloudShadowArrayNode: atlas };
        expect(unlinkCloudShadow(context, atlas)).to.equal(true);
        expect(context.cloudShadowEnabled).to.equal(false);
        expect(context.cloudShadowArrayNode).to.equal(null);
    });

    it("槽位已被新节点占用时不动", function () {
        const context = { cloudShadowEnabled: true, cloudShadowArrayNode: { id: "newer" } };
        expect(unlinkCloudShadow(context, { id: "disposed" })).to.equal(false);
        expect(context.cloudShadowEnabled).to.equal(true);
        expect(context.cloudShadowArrayNode).to.deep.equal({ id: "newer" });
    });

    it("重复解除是空操作", function () {
        const context = { cloudShadowEnabled: true, cloudShadowArrayNode: null };
        expect(unlinkCloudShadow(context, null)).to.equal(true);
        expect(unlinkCloudShadow(context, null)).to.equal(true);
        expect(context.cloudShadowEnabled).to.equal(false);
    });
});

describe("AtmosphereLightNode（地面云影图集绑定）", function () {
    it("关云 → 开云：丢弃旧图集，绑定新节点的图集，缓存键随之变化", function () {
        const context = makeContext();
        const node = makeNode(context);

        const atlasA = { id: "A" };
        context.cloudShadowEnabled = true;
        context.cloudShadowArrayNode = atlasA;
        node.updateBefore({});
        expect(node._cloudShadowTexReady).to.equal(true);
        expect(node.cloudShadowArrayNode).to.equal(atlasA);
        const keyA = node.customCacheKey();

        // Clouds switched off: the cloud node is disposed and unlinks itself.
        unlinkCloudShadow(context, atlasA);
        node.updateBefore({});
        expect(node._cloudShadowTexReady).to.equal(false);
        expect(node.cloudShadowArrayNode).to.equal(null);
        expect(node.cloudShadowEnabled.value).to.equal(0);
        const keyOff = node.customCacheKey();
        expect(keyOff).to.not.equal(keyA);

        // Clouds switched back on: a NEW node with a NEW atlas.
        const atlasB = { id: "B" };
        context.cloudShadowEnabled = true;
        context.cloudShadowArrayNode = atlasB;
        node.updateBefore({});
        expect(node._cloudShadowTexReady).to.equal(true);
        expect(node.cloudShadowArrayNode).to.equal(atlasB);
        expect(node.cloudShadowEnabled.value).to.equal(1);
        const keyB = node.customCacheKey();
        expect(keyB).to.not.equal(keyA);
        expect(keyB).to.not.equal(keyOff);
    });

    it("图集在未观察到关闭的情况下被替换：仍然重新绑定并推进缓存键", function () {
        const context = makeContext();
        const node = makeNode(context);
        context.cloudShadowEnabled = true;
        context.cloudShadowArrayNode = { id: "A" };
        node.updateBefore({});
        const keyA = node.customCacheKey();
        context.cloudShadowArrayNode = { id: "B" };
        node.updateBefore({});
        expect(node.cloudShadowArrayNode).to.deep.equal({ id: "B" });
        expect(node.customCacheKey()).to.not.equal(keyA);
    });

    it("同一图集逐帧同步不改变缓存键（不触发材质重建）", function () {
        const context = makeContext();
        const node = makeNode(context);
        const atlas = { id: "A" };
        context.cloudShadowEnabled = true;
        context.cloudShadowArrayNode = atlas;
        node.updateBefore({});
        const key = node.customCacheKey();
        for (let i = 0; i < 5; ++i) node.updateBefore({});
        expect(node.customCacheKey()).to.equal(key);
    });

    it("级联数等 uniform 跟随上下文", function () {
        const context = makeContext();
        const node = makeNode(context);
        context.cloudShadowEnabled = true;
        context.cloudShadowArrayNode = { id: "A" };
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
    type PenumbraUniforms = {
        cloudShadowSunAngularRadius: { value: number };
        cloudShadowTexelWorldSizes: { value: { x: number; y: number; z: number; w: number } };
        cloudShadowMaxFilterRadius: { value: number };
    };

    it("太阳角半径、每级联纹素世界尺寸、滤波上限跟随上下文", function () {
        const context = makeContext() as FakeContext & Record<string, unknown>;
        Object.assign(context, {
            cloudShadowEnabled: true,
            cloudShadowArrayNode: { id: "A" },
            cloudShadowSunAngularRadius: 0.05,
            cloudShadowTexelWorldSizes: [36, 75, 268, 1],
            cloudShadowMaxFilterRadius: 6
        });
        const node = makeNode(context) as unknown as PenumbraUniforms & NodeInternals;
        node.updateBefore({});
        expect(node.cloudShadowSunAngularRadius.value).to.equal(0.05);
        expect(node.cloudShadowTexelWorldSizes.value.toArray()).to.deep.equal([36, 75, 268, 1]);
        expect(node.cloudShadowMaxFilterRadius.value).to.equal(6);
    });

    it("上下文缺这些字段时回退到真实太阳角半径与安全默认值", function () {
        const context = makeContext();
        context.cloudShadowEnabled = true;
        context.cloudShadowArrayNode = { id: "A" };
        const node = makeNode(context) as unknown as PenumbraUniforms & NodeInternals;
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
        context.cloudShadowEnabled = true;
        context.cloudShadowArrayNode = { id: "A" };
        const node = makeNode(context) as unknown as SizeUniforms & NodeInternals;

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
        context.cloudShadowEnabled = true;
        context.cloudShadowArrayNode = { id: "A" };
        const node = makeNode(context) as unknown as SizeUniforms & NodeInternals;
        node.updateBefore({});
        expect(node.cloudShadowMapSize.value).to.equal(512);
        expect(node.cloudShadowTexelSize.value.toArray()).to.deep.equal([1 / 512, 1 / 512]);
    });
});
