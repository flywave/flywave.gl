/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Nanite software-raster depth export for the VSM main-view depth pre-pass.
 *
 * UE's base-pass depth contains Nanite geometry. In this repository the software
 * rasterizer resolves into the scene pass through full-screen `nanite-resolve-<m>`
 * meshes (NaniteSoftwareRaster: `mesh.name = "nanite-resolve-" + m`, one mesh per
 * material, all sharing one rasterizer geometry). Their resolve material writes the
 * software-rasterized device depth through `depthNode = uintBitsToFloat(visDepth)`.
 *
 * To include that depth in the pre-pass WITHOUT touching `composing/nanite/**`:
 *   - find the resolve meshes in the scene (name contract `nanite-resolve-*`),
 *   - group them by geometry (one group = one rasterizer; every material's mesh
 *     reads the same visibility buffer, so one representative writes all pixels),
 *   - temporarily replace the representative's material with a light export
 *     material copying `vertexNode`, `positionNode`, `depthNode` and `side`,
 *   - hide the other meshes of the group, and restore everything afterwards,
 *   - keep the mesh's own `onBeforeRender`, which dispatches the Nanite raster
 *     compute inside the pre-pass `renderer.render` call.
 *
 * The name contract is a known weakness; it is flagged once when Nanite objects are
 * present but no resolve meshes can be found.
 */

import {
    type BufferGeometry,
    type Material,
    type Mesh,
    type Scene,
    type Texture,
    NodeMaterial,
    warnOnce
} from "three/webgpu";

/** Prefix of the software-resolve meshes and materials. */
const NANITE_RESOLVE_PREFIX = "nanite-resolve-";
const NANITE_PREFIX = "nanite-";

/** Runtime-only properties the export material copies from the resolve material. */
interface INodeMaterialCarrier {
    vertexNode?: NodeMaterial["vertexNode"];
    positionNode?: NodeMaterial["positionNode"];
    depthNode?: NodeMaterial["depthNode"];
    isNodeMaterial?: boolean;
}

/** Additional fields the depth export copies but the public typings do not list. */
interface IDisplacementCarrier {
    displacementMap?: Texture | null;
    displacementScale?: number;
    displacementBias?: number;
}

interface IExportMaterialEntry {
    version: number;
    material: NodeMaterial;
}

/** Result of one pre-pass frame's export preparation. */
export interface IVsmNaniteDepthExportState {
    /** Number of resolve meshes found in the scene. */
    readonly meshCount: number;
    /** Number of geometry groups (rasterizers) found. */
    readonly groupCount: number;
    /** Number of representative meshes that were made visible for the export. */
    readonly visibleMeshCount: number;
    /** Restores every material and visibility flag touched by {@link begin}. Idempotent. */
    restore(): void;
}

const EMPTY_STATE: IVsmNaniteDepthExportState = {
    meshCount: 0,
    groupCount: 0,
    visibleMeshCount: 0,
    restore: () => undefined
};

export class VsmNaniteDepthExport {
    private readonly m_exportMaterials = new WeakMap<Material, IExportMaterialEntry>();
    private readonly m_allExportMaterials = new Set<NodeMaterial>();
    private m_active = false;
    private m_activeRestore?: () => void;

    /**
     * Prepares the scene for a depth pre-pass render. Must be paired with
     * {@link IVsmNaniteDepthExportState.restore} in a `finally` block.
     */
    begin(scene: Scene): IVsmNaniteDepthExportState {
        // Defensive: a previous frame threw before its finally ran? Restore it.
        this.m_activeRestore?.();

        const groups = new Map<BufferGeometry, Mesh[]>();
        let naniteObjectSeen = false;
        let meshCount = 0;

        for (const child of scene.children) {
            if (!child.name.startsWith(NANITE_PREFIX)) continue;
            naniteObjectSeen = true;
            if (!child.name.startsWith(NANITE_RESOLVE_PREFIX)) continue;
            const mesh = child as Mesh;
            if (mesh.isMesh !== true) continue;
            meshCount++;
            const geometry = mesh.geometry;
            const group = groups.get(geometry);
            if (group === undefined) {
                groups.set(geometry, [mesh]);
            } else {
                group.push(mesh);
            }
        }

        if (meshCount === 0) {
            if (naniteObjectSeen) {
                warnOnce(
                    "VsmDepthPrepass: Nanite objects are present but no 'nanite-resolve-*' " +
                        "mesh was found; Nanite depth may be missing from the VSM depth source."
                );
            }
            return EMPTY_STATE;
        }

        const saved: Array<{ mesh: Mesh; material: Material | Material[]; visible: boolean }> = [];
        let visibleMeshCount = 0;

        for (const group of groups.values()) {
            let representative: Mesh | undefined;
            for (const mesh of group) {
                if (mesh.visible !== false) {
                    representative = mesh;
                    break;
                }
            }
            // Every mesh of a rasterizer is hidden together when the rasterizer did
            // not contribute this frame; nothing to export then.
            if (representative === undefined) continue;

            for (const mesh of group) {
                saved.push({ mesh, material: mesh.material, visible: mesh.visible });
            }

            representative.material = this.getExportMaterial(representative.material as Material);
            representative.visible = true;
            visibleMeshCount++;
            for (const mesh of group) {
                if (mesh !== representative) mesh.visible = false;
            }
        }

        if (saved.length === 0) {
            return EMPTY_STATE;
        }

        let restored = false;
        const restore = (): void => {
            if (restored) return;
            restored = true;
            for (const entry of saved) {
                entry.mesh.material = entry.material;
                entry.mesh.visible = entry.visible;
            }
            this.m_active = false;
            this.m_activeRestore = undefined;
        };

        this.m_active = true;
        this.m_activeRestore = restore;

        return {
            meshCount,
            groupCount: groups.size,
            visibleMeshCount,
            restore
        };
    }

    /** True for materials created by this exporter (already depth-only). */
    isExportMaterial(material: Material): boolean {
        return this.m_allExportMaterials.has(material as NodeMaterial);
    }

    /** True while an export state has not been restored yet. */
    get active(): boolean {
        return this.m_active;
    }

    dispose(): void {
        this.m_activeRestore?.();
        for (const material of this.m_allExportMaterials) {
            material.dispose();
        }
        this.m_allExportMaterials.clear();
    }

    private getExportMaterial(source: Material): NodeMaterial {
        const cached = this.m_exportMaterials.get(source);
        if (cached !== undefined && cached.version === source.version) {
            return cached.material;
        }
        if (cached !== undefined) {
            cached.material.dispose();
            this.m_allExportMaterials.delete(cached.material);
        }

        const exportMaterial = new NodeMaterial();
        exportMaterial.name = `VsmNaniteDepthExport [${source.name || source.type}]`;
        exportMaterial.colorWrite = false;
        exportMaterial.depthWrite = true;
        exportMaterial.depthTest = true;
        exportMaterial.transparent = false;
        exportMaterial.fog = false;
        exportMaterial.lights = false;
        exportMaterial.allowOverride = false;
        exportMaterial.side = source.side;

        const sourceNodes = source as Material & INodeMaterialCarrier;
        if (sourceNodes.isNodeMaterial === true) {
            exportMaterial.vertexNode = sourceNodes.vertexNode ?? null;
            exportMaterial.positionNode = sourceNodes.positionNode ?? null;
            exportMaterial.depthNode = sourceNodes.depthNode ?? null;
        }

        const displacement = source as Material & IDisplacementCarrier;
        const target = exportMaterial as NodeMaterial & IDisplacementCarrier;
        target.displacementMap = displacement.displacementMap ?? null;
        target.displacementScale = displacement.displacementScale ?? 1;
        target.displacementBias = displacement.displacementBias ?? 0;

        this.m_exportMaterials.set(source, {
            version: source.version,
            material: exportMaterial
        });
        this.m_allExportMaterials.add(exportMaterial);
        return exportMaterial;
    }
}
