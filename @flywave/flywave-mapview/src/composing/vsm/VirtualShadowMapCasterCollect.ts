/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Per-frame collection of shadow casters for the virtual shadow map (P3 groundwork).
 *
 * UE counterpart: the shadow depth pass enumerates primitives whose `CastShadow` flag is
 * set (Engine/Source/Runtime/Renderer/Private/ShadowDepthRendering.cpp). The repository
 * previously had no such enumeration (`castShadow` only appeared inside the Nanite
 * renderer), so this module is the CPU-side collector the VSM page pool consumes.
 *
 * Collection rules (the "will this object write scene depth" judgement, the same policy
 * the T2a main-view depth pre-pass applies, see `VsmDepthPrepass`):
 *   - `object instanceof Mesh` (SkinnedMesh and every other Mesh subclass included;
 *     Line, Points and Sprite never cast here);
 *   - `object.castShadow === true`;
 *   - the `visible` chain is true: traversal runs through `scene.traverseVisible`, which
 *     skips invisible subtrees, so a nested invisible parent removes the child;
 *   - each collected material satisfies `depthWrite !== false` and `visible !== false`.
 *     A transparent material with `depthWrite: true` IS collected: it writes depth and
 *     must mark pages (the T2a review found the opposite assumption under-marks pages);
 *   - a material array is split into one entry per geometry group, matching how three
 *     draws grouped geometry (one draw per group and material, the T2b-2 conclusion);
 *     an array without groups draws nothing in three, so nothing is collected.
 *
 * Bounds: `worldSphere` composes `geometry.boundingSphere` with `object.matrixWorld` and
 * is expressed RELATIVE TO THE CAMERA (RTE frame). flywave's scene graph already carries
 * the relative-to-eye displacement in the scene root (matrixWorld products are
 * camera-relative when the RTE render camera is passed, so the subtraction below is a
 * near no-op there); when the caller instead passes an absolute-frame camera over
 * absolute geometry, the subtraction still yields the camera-relative sphere because it
 * happens in float64 BEFORE any float32 rounding - a center at 5,000,000 m keeps its
 * sub-millimetre relative precision. Callers must have updated world matrices this
 * frame (the renderer does so before rendering).
 *
 * Not handled here on purpose: `frustumCulled` and page-level culling are downstream
 * per-level culling decisions of the page pool, not part of caster collection.
 *
 * Per-frame cost: exactly one `scene.traverseVisible` walk, no cloning, no sorting, no
 * per-frame allocation - entries are pooled and the returned array identity is stable
 * across frames (`resetShadowCasters` empties it). Roughly constant work per mesh
 * (a few property reads plus one sphere-matrix composition), so a 10k-object scene
 * costs on the order of a few milliseconds single-threaded (measured 200-object
 * numbers live in VirtualShadowMapCasterCollectTest).
 */

import {
    type BufferGeometry,
    type Camera,
    type InstancedMesh,
    type Material,
    type Mesh,
    type Object3D,
    type Scene,
    Matrix4,
    Sphere,
    Vector3
} from "three/webgpu";

/** One drawable shadow-caster entry (one material, or one group of a material array). */
export interface IVsmShadowCaster {
    object: Mesh;
    geometry: BufferGeometry;
    /** Materials of this entry: `[material]`, or the single material of a split group. */
    materials: Material[];
    /** Geometry bounding sphere under the world transform, center relative to camera. */
    worldSphere: Sphere;
}

const casters: IVsmShadowCaster[] = [];
const casterPool: IVsmShadowCaster[] = [];
const _cameraPosition = new Vector3();
const _instanceMatrix = new Matrix4();
const _instanceSphere = new Sphere();

/**
 * Per-instance bounding-sphere union cache for one InstancedMesh, validated against the
 * instanceMatrix version and active count (the same conditions under which three re-uploads the
 * instance data to the GPU). A stale union would make HZB culling test the wrong volume.
 */
const instancedSphereCache = new WeakMap<
    InstancedMesh,
    { version: number; count: number; sphere: Sphere }
>();

/**
 * Local-space bounding sphere of all active instances of an InstancedMesh. The geometry
 * boundingSphere alone describes one instance at the mesh origin: using it as the caster sphere
 * made the HZB test only that single box and cull the whole instanced city on levels where that
 * box happened to be occluded (shadows vanished for those levels in fx-shadow-stress).
 */
function instancedLocalSphere(inst: InstancedMesh): Sphere {
    const version = inst.instanceMatrix.version;
    const cached = instancedSphereCache.get(inst);
    if (cached !== undefined && cached.version === version && cached.count === inst.count) {
        return cached.sphere;
    }
    const sphere = cached !== undefined ? cached.sphere : new Sphere();
    sphere.makeEmpty();
    const geometry = inst.geometry;
    let baseSphere = geometry.boundingSphere;
    if (baseSphere === null) {
        geometry.computeBoundingSphere();
        baseSphere = geometry.boundingSphere;
    }
    if (baseSphere !== null) {
        for (let i = 0; i < inst.count; ++i) {
            inst.getMatrixAt(i, _instanceMatrix);
            _instanceSphere.copy(baseSphere).applyMatrix4(_instanceMatrix);
            sphere.union(_instanceSphere);
        }
    }
    instancedSphereCache.set(inst, { version, count: inst.count, sphere });
    return sphere;
}

function createCaster(): IVsmShadowCaster {
    return {
        object: null as unknown as Mesh,
        geometry: null as unknown as BufferGeometry,
        materials: [],
        worldSphere: new Sphere()
    };
}

/** A collected material writes scene depth, so it can mark VSM pages (see T2a). */
function materialWritesDepth(material: Material): boolean {
    return material.depthWrite !== false && material.visible !== false;
}

function pushCaster(
    mesh: Mesh,
    geometry: BufferGeometry,
    material: Material,
    boundingSphere: Sphere
): void {
    const caster = casterPool.pop() ?? createCaster();
    caster.object = mesh;
    caster.geometry = geometry;
    caster.materials.length = 0;
    caster.materials.push(material);
    const instanced = mesh as unknown as InstancedMesh;
    const localSphere =
        instanced.isInstancedMesh === true ? instancedLocalSphere(instanced) : boundingSphere;
    caster.worldSphere.copy(localSphere).applyMatrix4(mesh.matrixWorld);
    caster.worldSphere.center.sub(_cameraPosition);
    casters.push(caster);
}

function visitObject(object: Object3D): void {
    const mesh = object as Mesh;
    if (mesh.isMesh !== true) return;
    if (mesh.castShadow !== true) return;
    // An InstancedMesh with count 0 draws nothing (three skips it); it has no sphere to bound.
    const instanced = mesh as unknown as InstancedMesh;
    if (instanced.isInstancedMesh === true && instanced.count <= 0) return;
    const geometry = mesh.geometry;
    if (geometry === undefined) return;
    let boundingSphere = geometry.boundingSphere;
    if (boundingSphere === null) {
        geometry.computeBoundingSphere();
        boundingSphere = geometry.boundingSphere;
    }
    if (boundingSphere === null || boundingSphere.radius < 0) return; // empty geometry
    const material = mesh.material;
    if (Array.isArray(material)) {
        const groups = geometry.groups;
        if (groups.length === 0) return;
        for (const group of groups) {
            const groupMaterial = material[group.materialIndex];
            if (groupMaterial === undefined) continue;
            if (!materialWritesDepth(groupMaterial)) continue;
            pushCaster(mesh, geometry, groupMaterial, boundingSphere);
        }
        return;
    }
    if (material === undefined) return;
    if (!materialWritesDepth(material)) return;
    pushCaster(mesh, geometry, material, boundingSphere);
}

/**
 * Collects this frame's shadow casters into a pooled, reused array. Run after world
 * matrices are updated (the renderer does that before rendering a frame). The returned
 * array is module state and stays valid until the next `collectShadowCasters` or
 * `resetShadowCasters` call.
 */
export function collectShadowCasters(scene: Scene, camera: Camera): IVsmShadowCaster[] {
    for (const caster of casters) casterPool.push(caster);
    casters.length = 0;
    _cameraPosition.setFromMatrixPosition(camera.matrixWorld);
    scene.traverseVisible(visitObject);
    return casters;
}

/** Releases the collected entries back to the pool (the shared array becomes empty). */
export function resetShadowCasters(): void {
    for (const caster of casters) casterPool.push(caster);
    casters.length = 0;
}
