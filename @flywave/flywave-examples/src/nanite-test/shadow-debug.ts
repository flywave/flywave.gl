/* Copyright (C) 2025 flywave.gl contributors */

/**
 * 阴影图导出（调试 / 对拍用）：把场景里每个级联的阴影深度图读成"覆盖数 + 深度分段"的降采样图。
 *
 * three 的 `copyTextureToBuffer` 对 depth32float 阴影图回读到全 0（实机），不可用；这里用阴影查找
 * 自己的机制——比较采样：`texture(depthTexture, uv).compare(ref)` = [ref ≥ 阴影图深度]（three 阴影
 * 相机继承 renderer.reversedDepthBuffer，阴影图是 reversed-Z，空纹素 = 0）。对 REFERENCE_DEPTHS 逐个
 * 比较得到每个纹素的深度分段（0 = 空，k = 深度大于前 k 个参考值）。
 */

import {
    FloatType,
    NodeMaterial,
    QuadMesh,
    RGBAFormat,
    RenderTarget,
    type Node,
    type Texture
} from "three/webgpu";
import { float, screenCoordinate, texture, vec2, vec4 } from "three/tsl";

/** 深度分段的参考值（reversed-Z 设备深度，升序） */
export const REFERENCE_DEPTHS: readonly number[] = [0.0, 0.02, 0.1, 0.5, 0.8, 0.95];

export interface ShadowMapDump {
    /** 阴影图尺寸（像素） */
    width: number;
    height: number;
    /** 级联正交宽度（米）：shadow.camera.right − left */
    extent: number;
    /** 导出图边长（像素）；每像素 = 一个采样纹素 */
    size: number;
    /** 导出图的深度分段：0 = 空纹素，k = 深度 > REFERENCE_DEPTHS[k − 1]（下标 y × size + x） */
    band: Uint8Array;
    /** 非空采样纹素的占比（0..1） */
    coverage: number;
}

interface ShadowHolder {
    shadow?: {
        map?: { width: number; height: number; depthTexture?: Texture | null } | null;
        camera?: { right?: number; left?: number };
    };
}

/**
 * 导出场景里全部阴影图（按级联范围从小到大 = 从近到远）。每个纹素做 REFERENCE_DEPTHS.length 次
 * 比较采样，分 ⌈n / 4⌉ 个 RGBA 浮点 pass 读回。
 */
export async function dumpShadowMaps(
    renderer: unknown,
    _scene: unknown,
    size: number
): Promise<ShadowMapDump[]>;
export async function dumpShadowMaps(
    renderer: {
        getRenderTarget(): unknown;
        setRenderTarget(target: unknown): void;
        readRenderTargetPixelsAsync(
            target: unknown,
            x: number,
            y: number,
            width: number,
            height: number
        ): Promise<ArrayBufferView>;
    },
    scene: { traverse(callback: (object: never) => void): void },
    size = 512
): Promise<ShadowMapDump[]> {
    const holders: Array<{
        map: { width: number; height: number; depthTexture?: Texture | null };
        extent: number;
    }> = [];
    scene.traverse(((object: ShadowHolder) => {
        const shadow = object.shadow;
        const map = shadow?.map;
        const depthTexture = map?.depthTexture;
        if (!map || !depthTexture) return;
        const camera = shadow?.camera;
        holders.push({
            map,
            extent: Math.abs((camera?.right ?? 0) - (camera?.left ?? 0))
        });
    }) as never);
    holders.sort((a, b) => a.extent - b.extent);
    const dumps: ShadowMapDump[] = [];
    for (const holder of holders) {
        const { width, height } = holder.map;
        // 导出图一个像素 = 阴影图里的一个等距抽样纹素：阴影图 uv = 导出图 uv（(x + 0.5) / size），
        // 最近采样取到该处的纹素；行序与阴影图一致（帧缓冲 y 向下 = 纹理 v 向下，渲染目标纹理不翻转）
        const band = new Uint8Array(size * size);
        const target = new RenderTarget(size, size, {
            format: RGBAFormat,
            type: FloatType,
            depthBuffer: false
        });
        const previous = renderer.getRenderTarget();
        try {
            for (let r = 0; r < REFERENCE_DEPTHS.length; r += 4) {
                const refs = REFERENCE_DEPTHS.slice(r, r + 4);
                while (refs.length < 4) refs.push(2); // 占位参考值（> 1：比较恒为 1，不计入分段）
                const material = new NodeMaterial();
                const shadowMap = texture(
                    holder.map.depthTexture as Texture,
                    screenCoordinate.xy.div(vec2(float(size), float(size)))
                );
                // @types/three 把 compare 的返回类型标成 this（TextureNode<"vec4">），
                // 运行时是 float 标量节点；vec4(Scalar…) 需要按语义收窄
                const compare = (ref: number): Node<"float"> =>
                    shadowMap.compare(ref) as unknown as Node<"float">;
                material.fragmentNode = vec4(
                    compare(refs[0]),
                    compare(refs[1]),
                    compare(refs[2]),
                    compare(refs[3])
                );
                const quad = new QuadMesh(material);
                renderer.setRenderTarget(target);
                quad.render(renderer as never);
                const pixels = (await renderer.readRenderTargetPixelsAsync(
                    target,
                    0,
                    0,
                    size,
                    size
                )) as unknown as Float32Array;
                quad.geometry.dispose();
                material.dispose();
                for (let i = 0; i < size * size; i++) {
                    for (let k = 0; k < 4 && r + k < REFERENCE_DEPTHS.length; k++) {
                        // compare(ref) = 0 ⇔ 阴影图深度 > ref
                        if (pixels[i * 4 + k] < 0.5) band[i] = r + k + 1;
                    }
                }
            }
        } finally {
            renderer.setRenderTarget(previous);
            target.dispose();
        }
        let nonEmpty = 0;
        for (let i = 0; i < band.length; i++) {
            if (band[i] > 0) nonEmpty++;
        }
        dumps.push({
            width,
            height,
            extent: holder.extent,
            size,
            band,
            coverage: nonEmpty / band.length
        });
    }
    return dumps;
}
