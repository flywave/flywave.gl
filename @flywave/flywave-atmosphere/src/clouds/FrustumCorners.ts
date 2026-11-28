/* Copyright (C) 2025 flywave.gl contributors */

import { type Matrix4, Vector3, WebGPUCoordinateSystem } from "three/webgpu";

/** The part of a camera that {@link FrustumCorners.setFromCamera} reads. */
export interface FrustumCameraLike {
    projectionMatrixInverse: Matrix4;
    /** three `WebGPUCoordinateSystem` (NDC depth [0,1]) or `WebGLCoordinateSystem` ([-1,1]). */
    coordinateSystem?: number;
    /** True once the camera's projection maps the near plane to clip z = 1 (reversed-Z). */
    reversedDepth?: boolean;
}

export class FrustumCorners {
    readonly near = [new Vector3(), new Vector3(), new Vector3(), new Vector3()];
    readonly far = [new Vector3(), new Vector3(), new Vector3(), new Vector3()];

    clone(): FrustumCorners {
        return new FrustumCorners().copy(this);
    }

    copy(other: FrustumCorners): this {
        for (let i = 0; i < 4; ++i) {
            this.near[i].copy(other.near[i]);
            this.far[i].copy(other.far[i]);
        }
        return this;
    }

    setFromCamera(camera: FrustumCameraLike, far: number): this {
        // Clip-space z of the near plane depends on two camera properties.
        // Reversed-Z: three maps the near plane to clip z = 1 and the far plane
        // to 0 for either NDC range. Standard projection: near at the low end of
        // the range, far at the high end (WebGPU [0,1], WebGL [-1,1]).
        // The engine renders reversed-Z, but a camera that never reached the
        // renderer keeps whatever flags it was built with — the cloud-shadow
        // virtual camera is cloned from the geo camera and carries a STANDARD
        // projection. Reading the flags off the camera instead of assuming keeps
        // near and far corners from silently swapping (which mirrors every
        // cascade's sub-frustum).
        const zeroToOne =
            (camera.coordinateSystem ?? WebGPUCoordinateSystem) === WebGPUCoordinateSystem;
        const reversed = camera.reversedDepth === true;
        const nearZ = reversed ? 1 : zeroToOne ? 0 : -1;
        const farZ = reversed ? 0 : 1;

        // 3 --- 0
        // |     |
        // 2 --- 1
        this.near[0].set(1, 1, nearZ);
        this.near[1].set(1, -1, nearZ);
        this.near[2].set(-1, -1, nearZ);
        this.near[3].set(-1, 1, nearZ);
        for (let i = 0; i < 4; ++i) {
            this.near[i].applyMatrix4(camera.projectionMatrixInverse);
        }

        this.far[0].set(1, 1, farZ);
        this.far[1].set(1, -1, farZ);
        this.far[2].set(-1, -1, farZ);
        this.far[3].set(-1, 1, farZ);
        for (let i = 0; i < 4; ++i) {
            const corner = this.far[i];
            corner.applyMatrix4(camera.projectionMatrixInverse);
            const absZ = Math.abs(corner.z);
            corner.multiplyScalar(Math.min(far / absZ, 1));
        }
        return this;
    }

    split(clipDepths: readonly number[], result: FrustumCorners[] = []): FrustumCorners[] {
        for (let index = 0; index < clipDepths.length; ++index) {
            const frustum = (result[index] ??= new FrustumCorners());
            if (index === 0) {
                for (let i = 0; i < 4; ++i) {
                    frustum.near[i].copy(this.near[i]);
                }
            } else {
                for (let i = 0; i < 4; ++i) {
                    frustum.near[i].lerpVectors(this.near[i], this.far[i], clipDepths[index - 1]);
                }
            }
            if (index === clipDepths.length - 1) {
                for (let i = 0; i < 4; ++i) {
                    frustum.far[i].copy(this.far[i]);
                }
            } else {
                for (let i = 0; i < 4; ++i) {
                    frustum.far[i].lerpVectors(this.near[i], this.far[i], clipDepths[index]);
                }
            }
        }
        result.length = clipDepths.length;
        return result;
    }

    applyMatrix4(matrix: Matrix4): this {
        for (let i = 0; i < 4; ++i) {
            this.near[i].applyMatrix4(matrix);
            this.far[i].applyMatrix4(matrix);
        }
        return this;
    }
}
