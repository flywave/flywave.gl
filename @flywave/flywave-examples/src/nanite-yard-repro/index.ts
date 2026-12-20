/* Copyright (C) 2026 flywave.gl contributors */

/**
 * 阴影复现台架：Nanite 版与 GLB 版同位置，按钮切换显示，白色地面接影。
 * 滚轮可自由拉近拉远（MapControls 默认启用）。?shadows=0 关闭阴影对照。
 * 模型由左上角下拉框切换（?model=<id>；model=full 保留为 complex 的别名）。
 */

import {
    ellipsoidProjection,
    GeoCoordinates,
    GLTFLoader,
    loadGLTF,
    createThreeSceneFromGLTF,
    postProcessGLTF,
    NaniteLoader
} from "@flywave/flywave.gl";
import {
    Box3,
    Color,
    Group,
    Mesh,
    MeshStandardNodeMaterial,
    PlaneGeometry,
    Vector3
} from "three/webgpu";

import { createExampleMap } from "../common";

const ANCHOR = { lat: 36.4393, lng: 118.188, alt: 409.25 };
const BASE = "http://127.0.0.1/植被/";
const PARTS_DIR = "complex-parts/";
const LIFT = 12;
const GLB_TINT = 0xff3520;

interface IPartEntry {
    index: number;
    nodeName?: string;
    meshName?: string;
    glb?: string;
    nanite?: string;
    triangles?: number;
    materials?: string[];
    worldMin?: number[];
    worldMax?: number[];
    buildOk?: boolean;
}

interface IPartManifest {
    source?: string;
    baked?: boolean;
    parts: IPartEntry[];
}

type GlbPartNode = { visible: boolean; name?: string; uuid: string };
type GlbVisNode = {
    isMesh?: boolean;
    visible: boolean;
    name: string;
    parent: GlbVisNode | null;
};
type NanitePartNode = { isNaniteMesh?: boolean; visible: boolean; name: string; uuid: string };

interface IPartState {
    index: number;
    name: string;
    glb: GlbPartNode | null;
    nanite: NanitePartNode | null;
    visible: boolean;
}

const MODEL_OPTIONS: Array<[string, string]> = [
    ["main-wall", "单墙 main-wall"],
    ["main-wall-single", "单墙单面"],
    ["complex", "完整楼（整块 nanite）"],
    ["complex-split", "完整楼（分件 nanite）"],
    ["box-rect", "长方体"],
    ["tree", "树 tree"],
    ["tree-1", "tree-1"],
    ["tree-2", "tree-2"],
    ["tree-3", "tree-3"],
    ["tree-4", "tree-4"],
    ["tree-5", "tree-5"],
    ["tree-6", "tree-6"],
    ["tree-7", "tree-7"]
];

async function main(): Promise<void> {
    const params = new URLSearchParams(location.search);
    // 不带 model = main-wall；full 是 complex 的旧别名；未知 id 也退回 main-wall
    const rawModel = params.get("model");
    const model =
        rawModel === "full"
            ? "complex"
            : rawModel && MODEL_OPTIONS.some(([id]) => id === rawModel)
            ? rawModel
            : "main-wall";
    const full = model === "complex";
    const split = model === "complex-split";
    const complexMode = full || split;

    // 树类资产：GLB 带空格/括号，nanite 在 nanite/ 子目录；其余两者同目录同名
    const isTree = model === "tree" || /^tree-[1-7]$/.test(model);
    const treeIndex = model === "tree" ? "" : model.slice("tree-".length);
    const glbFile = split
        ? "complex.glb"
        : isTree
        ? treeIndex
            ? `tree (${treeIndex}).glb`
            : "tree.glb"
        : `${model}.glb`;
    const glbUrl = `${BASE}${encodeURIComponent(glbFile)}`;
    const naniteUrl = isTree ? `${BASE}nanite/${model}.nanite` : `${BASE}${model}.nanite`;

    const canvas = document.getElementById("mapCanvas") as HTMLCanvasElement;

    // GLB 先加载：模型尺寸事先未知，需先求包围球半径推算 lookAt distance。
    // lookAt 是 createExampleMap 的构造期参数，必须在建图之前算出。
    const gltf = await loadGLTF(glbUrl, GLTFLoader);
    const glbBox = createThreeSceneFromGLTF(postProcessGLTF(gltf)).scene;
    glbBox.rotation.x = Math.PI / 2;
    glbBox.updateMatrixWorld(true);
    const bb = new Box3().setFromObject(glbBox);
    const GROUND_Z = LIFT - bb.min.z;
    glbBox.position.set(0, 0, GROUND_Z);
    glbBox.traverse(obj => {
        const mesh = obj as {
            isMesh?: boolean;
            castShadow: boolean;
            receiveShadow: boolean;
            material?: { color?: Color };
        };
        if (mesh.isMesh) {
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            if (mesh.material?.color) {
                mesh.material.color.setHex(GLB_TINT);
            }
        }
    });

    // 尺寸：按包围球半径 + 垂直 40° FOV 推算机位距离，地面按最大边放大
    const size = bb.getSize(new Vector3());
    const radius = size.length() / 2;
    const maxEdge = Math.max(size.x, size.y, size.z);
    // 垂直半视角 20°：球完整入画需 distance ≥ radius / sin(20°)，再留 1.5 倍余量；
    // 下限 214 保持原台架机位。target 仍取锚点，偏移由余量吸收。
    const distance = Math.max(214, (1.5 * radius) / Math.sin((20 * Math.PI) / 180));

    const { mapView } = await createExampleMap(canvas, {
        themeObject: {
            extends: "resources/tilezen_base_globe.json",
            lights: [{ type: "ambient", name: "ambientLight", color: "#ffffff", intensity: 0.5 }],
            atmosphere: { enabled: true, sunTime: new Date().setHours(11, 0, 0, 0) },
            postEffects: { antialiasing: "smaa" },
            enableShadows: params.get("shadows") !== "0"
        },
        enableNativeWebglAntialias: false,
        // 用户复现"无影"机位：HUD 36.4408°,118.1884°,532m,tilt55,hdg-160(heading200)
        // HUD 经纬度是相机注视点（含 distance 偏移），lookAt target 用原点 ANCHOR 即可还原
        lookAt: {
            target: { lat: ANCHOR.lat, lng: ANCHOR.lng, alt: ANCHOR.alt },
            distance,
            tilt: 55,
            heading: 200
        }
    });

    const group = Object.assign(new Group(), {
        anchor: new GeoCoordinates(ANCHOR.lat, ANCHOR.lng, ANCHOR.alt)
    });
    const upDir = ellipsoidProjection
        .projectPoint(new GeoCoordinates(ANCHOR.lat, ANCHOR.lng, ANCHOR.alt), new Vector3())
        .normalize();
    group.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), upDir);
    mapView.mapAnchors.add(group);

    // 白色接影地面：按模型最大边放大，保证模型与影子都落在地面内
    const groundSpan = Math.max(200, maxEdge * 3);
    const ground = new Mesh(
        new PlaneGeometry(groundSpan, groundSpan),
        new MeshStandardNodeMaterial({ color: 0xffffff, roughness: 1, metalness: 0 })
    );
    ground.position.set(0, 0, -0.02);
    ground.receiveShadow = true;
    group.add(ground);

    group.add(glbBox);

    // Nanite 形态：分件模式是 38 个 NaniteMesh 的 Group，其它模型仍是单个 NaniteMesh
    const loader = new NaniteLoader();
    let naniteBox: NanitePartNode | null = null;
    let naniteGroup: Group | null = null;
    if (split) {
        naniteGroup = new Group();
        // 与 naniteBox 同摆法：贴地基准一致，不加旋转
        naniteGroup.position.set(0, 0, GROUND_Z);
        group.add(naniteGroup);
    } else {
        const box = await loader.load(naniteUrl);
        box.position.set(0, 0, GROUND_Z);
        box.castShadow = true;
        box.receiveShadow = true;
        group.add(box);
        naniteBox = box;
    }
    const naniteForm: { visible: boolean } | null = split ? naniteGroup : naniteBox;

    // 失败不静默：页面底部红字提示
    const showError = (text: string): void => {
        const note = document.createElement("div");
        note.textContent = text;
        note.style.cssText =
            "position:fixed;bottom:10px;left:10px;z-index:99999;color:#ff4444;font:14px sans-serif";
        document.body.appendChild(note);
    };

    // 分件清单：complex 整块/分件两模式都取，供面板显示零件名
    let manifest: IPartManifest | null = null;
    if (complexMode) {
        try {
            const response = await fetch(`${BASE}${PARTS_DIR}parts.json`);
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const raw: object = await response.json();
            const data = raw as IPartManifest;
            if (!Array.isArray(data.parts)) {
                throw new Error("parts 字段不是数组");
            }
            manifest = data;
        } catch (error) {
            showError(`parts.json 加载失败：${String(error)}`);
        }
    }

    // GLB 零件以顶层节点 Group 为单位：多 primitive 节点会拆成多个 mesh，
    // 显隐设在 Group 上一次隐藏该节点的全部 mesh；顺序对应 parts[].index。
    const glbNodes: GlbPartNode[] = glbBox.children.map(child => child as GlbPartNode);
    // 数量不等时退化为名称匹配；three 的多 primitive 命名可能是 name、name_1…
    const nameMatches = (nodeName: string | undefined, partName: string | undefined): boolean => {
        if (!nodeName || !partName) {
            return false;
        }
        return (
            nodeName === partName ||
            nodeName.startsWith(`${partName}_`) ||
            partName.startsWith(`${nodeName}_`)
        );
    };
    const entries = manifest?.parts ?? [];
    let partsMismatch: string | null = null;
    if (complexMode && entries.length !== glbNodes.length) {
        partsMismatch = `parts.json ${entries.length} 项 / GLB ${glbNodes.length} 个顶层节点，改用名称前缀匹配`;
    }
    const byOrder = entries.length === glbNodes.length;
    const parts: IPartState[] = entries.map((entry, i) => {
        const glb = byOrder
            ? glbNodes[entry.index] ?? glbNodes[i] ?? null
            : glbNodes.find(
                  n =>
                      nameMatches(n.name, entry.nodeName) || nameMatches(n.name, entry.meshName)
              ) ?? null;
        return {
            index: entry.index,
            name: entry.nodeName || entry.meshName || `part-${i}`,
            glb,
            nanite: null,
            visible: true
        };
    });

    // 分件 nanite：逐件 load，失败只提示、不让整页崩
    if (split && naniteGroup) {
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (!entry.nanite) {
                showError(`零件 ${i + 1} 缺少 nanite 文件名`);
                continue;
            }
            try {
                const mesh = await loader.load(`${BASE}${PARTS_DIR}${entry.nanite}`);
                mesh.castShadow = true;
                mesh.receiveShadow = true;
                naniteGroup.add(mesh);
                if (parts[i]) {
                    parts[i].nanite = mesh;
                }
            } catch (error) {
                showError(`零件 ${i + 1} nanite 加载失败：${String(error)}`);
            }
        }
    }

    const checkboxes: HTMLInputElement[] = [];
    // 页内自检：逐 mesh 核对自身到 glbBox 之间（不含 glbBox）的 visible 链：
    // 全选要求整链可见，全不选要求至少一级被隐藏；glbBox 是形态开关，不纳入判定。
    const selfCheckGlbParts = (expected: boolean): string | null => {
        let reason: string | null = null;
        const glbNode = glbBox as GlbVisNode;
        glbBox.traverse(obj => {
            const node = obj as GlbVisNode;
            if (reason || node.isMesh !== true) {
                return;
            }
            let cur: GlbVisNode | null = node;
            let hidden = false;
            while (cur && cur !== glbNode) {
                if (cur.visible !== true) {
                    hidden = true;
                    if (expected) {
                        reason = `GLB ${node.name} 链上 ${cur.name}.visible=${cur.visible}，期望 true`;
                        break;
                    }
                }
                cur = cur.parent;
            }
            if (!expected && !hidden) {
                reason = `GLB ${node.name} 在全不选后仍全部可见`;
            }
        });
        return reason;
    };
    const setPartVisible = (index: number, visible: boolean): void => {
        const part = parts.find(p => p.index === index);
        if (!part) {
            return;
        }
        part.visible = visible;
        if (part.glb) {
            part.glb.visible = visible;
        }
        if (part.nanite) {
            part.nanite.visible = visible;
        }
    };
    const setAllParts = (visible: boolean): void => {
        for (const part of parts) {
            setPartVisible(part.index, visible);
        }
        for (const box of checkboxes) {
            box.checked = visible;
        }
        boxShadow.partsMismatch = selfCheckGlbParts(visible);
    };

    // 默认 Nanite
    if (naniteForm) {
        naniteForm.visible = true;
    }
    glbBox.visible = false;

    const bar = document.createElement("div");
    bar.style.cssText =
        "position:fixed;top:10px;left:10px;z-index:99999;display:flex;gap:8px;font:14px sans-serif";
    const mk = (label: string, showNanite: boolean): HTMLButtonElement => {
        const btn = document.createElement("button");
        btn.textContent = label;
        btn.style.cssText =
            "padding:8px 14px;background:#222;color:#fff;border:2px solid #888;cursor:pointer";
        btn.onclick = (): void => {
            if (naniteForm) {
                naniteForm.visible = showNanite;
            }
            glbBox.visible = !showNanite;
            naniteBtn.style.borderColor = showNanite ? "#0f0" : "#888";
            glbBtn.style.borderColor = showNanite ? "#888" : "#0f0";
        };
        return btn;
    };
    const naniteBtn = mk("Nanite(白)", true);
    const glbBtn = mk("GLB(红)", false);
    naniteBtn.style.borderColor = "#0f0";
    bar.appendChild(naniteBtn);
    bar.appendChild(glbBtn);

    // 模型下拉：改 URL 的 model 参数并重载；main-wall 是缺省，不带参数
    const modelLabel = document.createElement("span");
    modelLabel.textContent = "模型：";
    modelLabel.style.cssText = "align-self:center;color:#fff";
    bar.appendChild(modelLabel);
    const select = document.createElement("select");
    select.style.cssText =
        "padding:6px 8px;background:#222;color:#fff;border:2px solid #888;cursor:pointer;font:14px sans-serif";
    for (const [id, label] of MODEL_OPTIONS) {
        const option = document.createElement("option");
        option.value = id;
        option.textContent = label;
        select.appendChild(option);
    }
    select.value = model;
    select.onchange = (): void => {
        const url = new URL(location.href);
        if (select.value === "main-wall") {
            url.searchParams.delete("model");
        } else {
            url.searchParams.set("model", select.value);
        }
        location.href = url.toString();
    };
    bar.appendChild(select);
    document.body.appendChild(bar);

    // 零件复选面板：仅 complex 两模式显示；整块模式的复选框禁用
    if (complexMode) {
        const panel = document.createElement("div");
        panel.style.cssText = [
            "position:fixed",
            "top:52px",
            "left:10px",
            "z-index:99999",
            "max-height:60vh",
            "overflow-y:auto",
            "display:flex",
            "flex-direction:column",
            "gap:4px",
            "font:14px sans-serif",
            "color:#fff",
            "background:rgba(0,0,0,0.72)",
            "padding:8px"
        ].join(";");
        if (full) {
            const note = document.createElement("div");
            note.textContent = "整块 nanite 无法按零件隐藏，请切到分件模式";
            note.style.cssText = "color:#ffcc44;margin-bottom:4px";
            panel.appendChild(note);
        }
        const buttons = document.createElement("div");
        buttons.style.cssText = "display:flex;gap:8px";
        const mkAll = (label: string, visible: boolean): HTMLButtonElement => {
            const btn = document.createElement("button");
            btn.textContent = label;
            btn.style.cssText =
                "padding:6px 10px;background:#222;color:#fff;border:2px solid #888;cursor:pointer";
            btn.onclick = (): void => setAllParts(visible);
            return btn;
        };
        buttons.appendChild(mkAll("全选", true));
        buttons.appendChild(mkAll("全不选", false));
        panel.appendChild(buttons);
        parts.forEach(part => {
            const line = document.createElement("label");
            line.style.cssText = "display:flex;align-items:center;gap:6px;cursor:pointer";
            const box = document.createElement("input");
            box.type = "checkbox";
            box.checked = true;
            box.disabled = full;
            box.onchange = (): void => setPartVisible(part.index, box.checked);
            checkboxes.push(box);
            line.appendChild(box);
            const text = document.createElement("span");
            text.textContent = `${part.index + 1}. ${part.name}`;
            line.appendChild(text);
            panel.appendChild(line);
        });
        document.body.appendChild(panel);
    }

    const boxShadow = {
        mapView,
        naniteBox,
        glbBox,
        full,
        distance,
        bounds: bb,
        model,
        parts,
        partsMismatch,
        setPartVisible,
        setAllParts,
        naniteGroup
    };
    (window as unknown as { __boxShadow?: typeof boxShadow }).__boxShadow = boxShadow;

    mapView.beginAnimation();
}

main().catch(error => {
    console.error("nanite-yard-repro:", error);
});
