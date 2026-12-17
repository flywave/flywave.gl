/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Scene object for one Nanite instance.
 *
 * The mesh is a plain `Object3D` node: it carries the instance transform and a
 * reference to the shared {@link NaniteAsset}. Geometry, materials and the cut
 * pipeline are attached lazily by {@link NaniteRenderer}, so instantiating a
 * thousand copies costs transforms, not resources.
 */

import {
    BufferGeometry,
    Matrix4,
    Mesh,
    Sphere,
    Vector3,
    type Intersection,
    type Material,
    type Raycaster
} from "three/webgpu";

import type { NaniteAsset } from "./NaniteLoader";

export class NaniteMesh extends Mesh<BufferGeometry, Material | Material[]> {
    /** Scene-graph discriminator used by the per-frame instance collection. */
    readonly isNaniteMesh = true;

    /** Shared decoded resource; never owned by the instance. */
    readonly asset: NaniteAsset;

    /**
     * UE PRIMITIVE_SCENE_DATA_FLAG_EVALUATE_WORLD_POSITION_OFFSET：本实例是否对资产上挂的 WPO 材质图
     * 求值（资产没有 WPO 时无意义）。默认关闭。开启时实例包围球按 MaxWPOExtent 外扩（UE 实例的
     * LocalBoundsExtent 在 CPU 侧已含 WPO 范围）。
     */
    worldPositionOffset = false;

    /**
     * UE InstanceWPODisableDistance（米）：实例包围盒中心到剔除视图原点（主相机）的距离超过它的实例
     * 不再求值 WPO（PRIMITIVE_SCENE_DATA_FLAG_WPO_DISABLE_DISTANCE，NaniteCullingCommon.ush:501-503）；
     * 0 = 不按距离关闭。
     */
    worldPositionOffsetDisableDistance = 0;

    /**
     * windSway 预设参数（UE SpeedTree GlobalWind 层的引擎内置风动，见 compileWindSway）：
     * 非 null 时渲染器自动为该资产的材质图挂上风动（图元自动接线，用户无需手写
     * NaniteWpoDefinition），并把本实例的 WPO 求值开关置真。null（默认）= 不参与风动——
     * 硬表面/精确放置的资产保持不动。
     */
    windSway: {
        swayMagnitude?: number;
        fullSwayHeight?: number;
        shapeExponent?: number;
        adherence?: number;
    } | null = null;

    constructor(asset: NaniteAsset) {
        super(new BufferGeometry(), []);
        this.asset = asset;
        this.frustumCulled = false;
        this.matrixAutoUpdate = true;
    }

    /**
     * Raycast against the finest-layer triangles of the resource. Correct
     * against the uncut mesh (a ray can hit geometry the current cut dropped in
     * favour of a coarser cluster); adequate for editor picking, where the
     * coarse replacement covers the same surface.
     */
    override raycast(raycaster: Raycaster, intersects: Intersection[]): void {
        const resource = this.asset.resource;
        this.updateWorldMatrix(true, false);
        const localRay = raycaster.ray.clone().applyMatrix4(this.matrixWorld.clone().invert());

        const min = this.asset.meta.boundsMin;
        const max = this.asset.meta.boundsMax;
        const center = new Vector3(
            (min[0] + max[0]) / 2,
            (min[1] + max[1]) / 2,
            (min[2] + max[2]) / 2
        );
        const radius = center.distanceTo(new Vector3(max[0], max[1], max[2]));
        if (!localRay.intersectsSphere(new Sphere(center, radius))) {
            return;
        }

        const positions = resource.positions();
        const a = new Vector3();
        const b = new Vector3();
        const c = new Vector3();
        const point = new Vector3();
        let nearest = Infinity;
        for (let cluster = 0; cluster < resource.clusterCount; cluster++) {
            if (resource.clusterMisc(cluster)[0] !== 0) {
                continue;
            }
            // Arena indirection: cluster vertices live at the page's arena base
            // (0 slot is legal for the first page — gate by the page bitmap,
            // which also skips undecoded clusters' degenerate zero triangles).
            if (!resource.isPageLoaded(resource.clusterPageOf(cluster))) {
                continue;
            }
            const base = resource.clusterArenaBase(cluster);
            const range = resource.clusterRange(cluster);
            const slots = resource.clusterIndices(cluster);
            for (let i = 0; i < range[3]; i += 3) {
                const ia = base + slots[i];
                const ib = base + slots[i + 1];
                const ic = base + slots[i + 2];
                a.set(positions[ia * 3], positions[ia * 3 + 1], positions[ia * 3 + 2]);
                b.set(positions[ib * 3], positions[ib * 3 + 1], positions[ib * 3 + 2]);
                c.set(positions[ic * 3], positions[ic * 3 + 1], positions[ic * 3 + 2]);
                if (!localRay.intersectTriangle(a, b, c, false, point)) {
                    continue;
                }
                const distance = point.distanceTo(localRay.origin);
                if (distance < nearest) {
                    nearest = distance;
                }
            }
        }
        if (nearest === Infinity) {
            return;
        }
        // Recompute the closest hit point from the distance along the ray.
        const hit = localRay.at(nearest, new Vector3()).applyMatrix4(this.matrixWorld);
        intersects.push({
            distance: raycaster.ray.origin.distanceTo(hit),
            point: hit,
            object: this
        });
    }

    /**
     * Creates another instance sharing the same asset (geometry, pages,
     * materials), optionally with an initial local matrix.
     */
    instantiate(matrix?: Matrix4): NaniteMesh {
        const instance = new NaniteMesh(this.asset);
        if (matrix) {
            matrix.decompose(instance.position, instance.quaternion, instance.scale);
        }
        return instance;
    }
}
