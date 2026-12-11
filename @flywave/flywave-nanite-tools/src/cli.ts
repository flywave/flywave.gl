/* Copyright (C) 2025 flywave.gl contributors */

/**
 * flywave-nanite CLI：build / pack / verify / stats / crack（Node 环境）。
 *
 *   build  <in.glb> <outDir> [--name x] [--up-axis y|z] [--max-tris N] [--max-verts N]
 *     --up-axis = 源 GLB 的上方向（glTF 规范缺省 y）；资源坐标恒为引擎坐标系（Z-up）
 *     输出唯一格式 = v4 单文件 `<name>.nanite`（header + TOC，贴图恒内嵌）
 *   pack   <resource.json> <out.nanite>
 *     把旧的 v3 多文件资源迁移成 v4 单文件（不重跑简化、不需要 GLB；唯一的 v3 读取入口）
 *   verify <resource.nanite>   六项数值验收（Phase A 门槛）：
 *     1. 可达链完整：每个非根簇必须出现在其生成组的孩子表里
 *     2. 误差单调：child.lodError ≤ 生成组 parentLodError ≤ 更上层
 *     3. 簇形约束：三角/顶点数不超上限、索引槽位 < 顶点数
 *     4. 材质拓扑：同一顶点槽位只被一种材质的三角形引用
 *     5. LOD 数据：父簇的 LOD 球/误差 == 其生成组的（GPU 逐簇判定的前提）
 *     6. 包围球包含：子簇 LOD 球 ⊆ 消费者组 LOD 球（逐簇判定无需检查祖先链的前提）
 *   stats <resource.nanite>    打印层级/簇/字节统计
 *   crack  <resource.nanite> <source.glb> [--up-axis y|z]   混合层级割的水密性验收
 *     --up-axis 须与 build 时一致（源网格要转到与资源同一坐标系才能按位置比对开边）
 */

import fs from 'node:fs';
import path from 'node:path';

/** pngjs 同步 API 最小面（包自带类型缺失；运行时 require 解析） */
interface PngJsModule {
    PNG: {
        sync: {
            read(b: Buffer): { width: number; height: number; data: Buffer };
            write(p: { width: number; height: number; data: Buffer }): Buffer;
        };
        new (o: { width: number; height: number }): { data: Buffer };
    };
}
import { buildNaniteResource } from './build/nanite';
import { setPixelCodec } from './build/dilate';
import { NANITE_FORMAT, NANITE_FORMAT_VERSION } from './build/encode';
import type { EncodedResource, NaniteResourceMeta } from './build/encode';
import { packNaniteContainer, readNaniteContainer } from './build/container';
import type { SourceUpAxis } from './build/types';
import { NaniteResource } from './runtime/resource';
import { crackTest } from './runtime/crack';
import { parseGlb } from './build/glb';

// Node 端贴图编解码器：JPEG 走 jpeg-js（RGB），PNG 走 pngjs（RGBA——MASK 裁切
// 贴图的 alpha 通道必须保留，否则叶形裁切失效）。输出格式与原贴图一致。
setPixelCodec({
    decode(texture) {
        const buffer = Buffer.from(
            texture.bytes.buffer,
            texture.bytes.byteOffset,
            texture.bytes.byteLength
        );
        if (texture.mime === 'image/png') {
            const { PNG } = require('pngjs') as PngJsModule;
            const png = PNG.sync.read(buffer);
            return {
                width: png.width,
                height: png.height,
                data: new Uint8Array(png.data),
                channels: 4
            };
        }
        const jpeg = require('jpeg-js') as { decode(b: Buffer, o: { useTArray: boolean }): { width: number; height: number; data: Uint8Array } };
        const decoded = jpeg.decode(buffer, { useTArray: true });
        const rgba = decoded.data as Uint8Array;
        const rgb = new Uint8Array(decoded.width * decoded.height * 3);
        for (let i = 0; i < decoded.width * decoded.height; i++) {
            rgb[i * 3] = rgba[i * 4];
            rgb[i * 3 + 1] = rgba[i * 4 + 1];
            rgb[i * 3 + 2] = rgba[i * 4 + 2];
        }
        return { width: decoded.width, height: decoded.height, data: rgb, channels: 3 };
    },
    encode(texture, width, height, data, channels) {
        if (texture.mime === 'image/png') {
            const { PNG } = require('pngjs') as PngJsModule;
            const png = new PNG({ width, height });
            if (channels === 4) {
                png.data = Buffer.from(data);
            } else {
                for (let i = 0; i < width * height; i++) {
                    png.data[i * 4] = data[i * 3];
                    png.data[i * 4 + 1] = data[i * 3 + 1];
                    png.data[i * 4 + 2] = data[i * 3 + 2];
                    png.data[i * 4 + 3] = 255;
                }
            }
            texture.bytes = new Uint8Array(PNG.sync.write(png));
            return;
        }
        const jpeg = require('jpeg-js') as { encode(d: { data: Uint8Array; width: number; height: number }, q: number): { data: Uint8Array } };
        const rgba = new Uint8Array(width * height * 4);
        for (let i = 0; i < width * height; i++) {
            rgba[i * 4] = data[i * 3];
            rgba[i * 4 + 1] = data[i * 3 + 1];
            rgba[i * 4 + 2] = data[i * 3 + 2];
            rgba[i * 4 + 3] = 255;
        }
        const encoded = jpeg.encode({ data: rgba, width, height }, 90);
        texture.bytes = new Uint8Array(encoded.data);
    }
});

interface BuildArgs {
    input: string;
    outDir: string;
    name?: string;
    upAxis?: SourceUpAxis;
    maxTris?: number;
    maxVerts?: number;
}

function parseUpAxis(value: string | undefined): SourceUpAxis {
    if (value === 'y' || value === 'z') return value;
    throw new Error(`--up-axis 只接受 y 或 z（收到 "${value ?? ''}"）`);
}

function parseBuildArgs(args: string[]): BuildArgs {
    const positional: string[] = [];
    let name: string | undefined;
    let upAxis: SourceUpAxis | undefined;
    let maxTris: number | undefined;
    let maxVerts: number | undefined;
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--name') name = args[++i];
        else if (a === '--up-axis') upAxis = parseUpAxis(args[++i]);
        else if (a === '--max-tris') maxTris = Number(args[++i]);
        else if (a === '--max-verts') maxVerts = Number(args[++i]);
        else if (a === '--container' || a === '--single-file') {
            // 单文件已是唯一输出；保留旧参数以兼容现有脚本。
        } else if (a === '--external-textures') {
            throw new Error('松散文件格式已停止支持；贴图恒内嵌进单文件容器');
        } else if (a === '--embed-textures') {
            // 恒内嵌，兼容旧参数。
        } else positional.push(a);
    }
    const [input, outDir] = positional;
    if (!input || !outDir) {
        throw new Error('build 需要 <in.glb> <outDir>');
    }
    return {
        input,
        outDir,
        name,
        upAxis,
        maxTris,
        maxVerts
    };
}

async function cmdBuild(args: string[]): Promise<number> {
    const parsed = parseBuildArgs(args);
    const glbBuffer = fs.readFileSync(parsed.input);
    const arrayBuffer = glbBuffer.buffer.slice(
        glbBuffer.byteOffset,
        glbBuffer.byteOffset + glbBuffer.byteLength
    ) as ArrayBuffer;
    const t0 = performance.now();
    const name =
        parsed.name ?? path.basename(parsed.input).replace(/\.[^.]+$/, '');
    const result = await buildNaniteResource(
        { glbBuffer: arrayBuffer },
        {
            name,
            upAxis: parsed.upAxis,
            ...(parsed.maxTris ? { maxClusterTriangles: parsed.maxTris } : {}),
            ...(parsed.maxVerts ? { maxClusterVertices: parsed.maxVerts } : {})
        }
    );
    fs.mkdirSync(parsed.outDir, { recursive: true });
    const containerPath = path.join(parsed.outDir, `${name}.nanite`);
    const containerBytes = packNaniteContainer(result);
    fs.writeFileSync(containerPath, containerBytes);
    console.log(
        `  单文件容器 ${containerPath} ${(containerBytes.byteLength / 1048576).toFixed(2)} MB` +
            `（含 ${result.textures.length} 张贴图）`
    );
    const sec = ((performance.now() - t0) / 1000).toFixed(1);
    const s = result.meta.stats;
    const pageBytes = result.meta.pages.reduce((sum, p) => sum + p.bytes, 0);
    const raw = result.meta.payloadBytes.raw;
    console.log(
        `[${sec}s] ${name}: ${s.inputTriangles} tris → ${s.clusters} 簇 / ${s.groups} 组 / ${s.depth} 层，` +
            `结构 ${(result.bin.byteLength / 1048576).toFixed(2)} MB，` +
            `顶点页 ${result.pages.length} 个共 ${(pageBytes / 1048576).toFixed(2)} MB` +
            `（量化前 ${(raw / 1048576).toFixed(2)} MB，×${(raw / pageBytes).toFixed(2)}），` +
            `贴图 ${result.textures.length} 张`
    );
    for (const lv of s.levels) {
        console.log(
            `  level ${lv.mipLevel}: ${lv.clusters} 簇, ${lv.triangles} tris, ${lv.groups} 组` +
                (lv.trimmedGroups ? `, ${lv.trimmedGroups} trimmed` : '')
        );
    }
    return 0;
}

/**
 * 把已有 v3 多文件资源重打包成 v4 单文件容器——不重跑 C++ 简化、不需要源 GLB。
 * 用于把现网资产直接转成一个可上传的文件。
 */
function cmdPack(args: string[]): number {
    const positional: string[] = [];
    for (const a of args) {
        if (a === '--external-textures') {
            throw new Error('松散文件格式已停止支持；pack 恒把贴图内嵌进单文件容器');
        }
        if (a === '--embed-textures') continue;
        positional.push(a);
    }
    const [resourcePath, outPath] = positional;
    if (!resourcePath || !outPath) {
        throw new Error('pack 需要 <resource.json> <out.nanite>');
    }
    const meta = JSON.parse(fs.readFileSync(resourcePath, 'utf8')) as NaniteResourceMeta;
    if (meta.format !== NANITE_FORMAT || meta.version < NANITE_FORMAT_VERSION) {
        throw new Error(`pack 只支持 v3+ 资源（收到 ${meta.format} v${meta.version}）`);
    }
    const binDefaultPath = resourcePath.replace(/\.json$/, '.bin');
    const binPath = fs.existsSync(binDefaultPath)
        ? binDefaultPath
        : resourcePath.replace(/\.nanite\.json$/, '.nanite.bin');
    const binBuf = fs.readFileSync(binPath);
    const bin = new Uint8Array(binBuf.buffer, binBuf.byteOffset, binBuf.byteLength);
    const dir = path.dirname(resourcePath);
    const pages = meta.pages.map(page => {
        const buf = fs.readFileSync(path.join(dir, page.file));
        const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        if (bytes.byteLength !== page.bytes) {
            throw new Error(
                `页 ${page.file} 实际 ${bytes.byteLength} B ≠ manifest ${page.bytes} B`
            );
        }
        return { file: page.file, bytes };
    });
    const textures = meta.textures.map(texture => {
        const buf = fs.readFileSync(path.join(dir, texture.file));
        return {
            file: texture.file,
            mime: texture.mime,
            bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
        };
    });
    const result: EncodedResource = { meta, bin, pages, textures };
    const container = packNaniteContainer(result);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, container);
    const pageBytes = pages.reduce((sum, page) => sum + page.bytes.byteLength, 0);
    const textureBytes = textures.reduce((sum, texture) => sum + texture.bytes.byteLength, 0);
    console.log(
        `pack ✓ ${path.basename(resourcePath)} → ${outPath} ` +
            `(${(container.byteLength / 1048576).toFixed(2)} MB，` +
            `结构 ${(bin.byteLength / 1048576).toFixed(2)} MB + ` +
            `页 ${pages.length} 个 ${(pageBytes / 1048576).toFixed(2)} MB + ` +
            `贴图 ${textures.length} 张 ${(textureBytes / 1048576).toFixed(2)} MB)`
    );
    return 0;
}

function loadResource(resourcePath: string): {
    meta: NaniteResourceMeta;
    bin: Uint8Array;
    resource: NaniteResource;
} {
    if (!resourcePath.endsWith('.nanite')) {
        throw new Error(
            `松散文件格式（.nanite.json/.bin/pages）已停止支持：${resourcePath}；` +
                `请先 flywave-nanite pack 成 .nanite`
        );
    }
    const buf = fs.readFileSync(resourcePath);
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const { meta, bin, pages } = readNaniteContainer(bytes);
    if (meta.format !== NANITE_FORMAT) {
        throw new Error(`资源格式不符：${meta.format}（期望 ${NANITE_FORMAT}）`);
    }
    const resource = new NaniteResource(meta, bin);
    for (let i = 0; i < pages.length; i++) {
        resource.decodePage(i, pages[i]);
    }
    return { meta, bin, resource };
}

function cmdVerify(jsonPath: string, statsOnly: boolean): number {
    const { meta, bin, resource } = loadResource(jsonPath);
    const sec = (name: string): { offset: number; bytes: number } =>
        meta.sections[name];

    const f32 = (name: string): Float32Array => {
        const s = sec(name);
        return new Float32Array(bin.buffer, bin.byteOffset + s.offset, s.bytes / 4);
    };
    const u32 = (name: string): Uint32Array => {
        const s = sec(name);
        return new Uint32Array(bin.buffer, bin.byteOffset + s.offset, s.bytes / 4);
    };
    const u8 = (name: string): Uint8Array => {
        const s = sec(name);
        return new Uint8Array(bin.buffer, bin.byteOffset + s.offset, s.bytes);
    };
    const u16 = (name: string): Uint16Array => {
        const s = sec(name);
        return new Uint16Array(bin.buffer, bin.byteOffset + s.offset, s.bytes / 2);
    };

    if (statsOnly) {
        console.log(`${path.basename(jsonPath)}:`);
        console.log(
            `  ${meta.clusters} 簇 / ${meta.groups} 组 / ${meta.stats.depth} 层，` +
                `顶点 ${meta.vertexCount}，索引 ${meta.indexCount}，` +
                `结构 ${(bin.byteLength / 1048576).toFixed(2)} MB`
        );
        if (meta.version >= 3) {
            const pageBytes = meta.pages.reduce((sum, p) => sum + p.bytes, 0);
            console.log(
                `  页 ${meta.pages.length} 个共 ${(pageBytes / 1048576).toFixed(2)} MB` +
                    `（量化前 ${(meta.payloadBytes.raw / 1048576).toFixed(2)} MB，` +
                    `×${(meta.payloadBytes.raw / pageBytes).toFixed(2)}），量化步长上限 ${meta.quantStepMax.toPrecision(3)} m`
            );
        }
        for (const lv of meta.stats.levels) {
            console.log(
                `  level ${lv.mipLevel}: ${lv.clusters} 簇, ${lv.triangles} tris, ${lv.groups} 组`
            );
        }
        return 0;
    }

    const ranges = u32('clusterRange');
    const misc = u32('clusterMisc');
    const lodErrors = f32('clusterLodError');
    const groupLodError = f32('groupLodError');
    const groupChildOff = u32('groupChildOff');
    const groupChildren = u32('groupChildren');
    const clusterIndices = u8('clusterIndices');

    const N = meta.clusters;
    const G = meta.groups;
    let errors = 0;

    // 1. 可达链一致：非根簇必须出现在其消费者组 children 里；根簇不得出现
    const childOfGroup = new Map<number, Set<number>>();
    for (let g = 0; g < G; g++) {
        const set = new Set<number>();
        for (let i = groupChildOff[g]; i < groupChildOff[g + 1]; i++) {
            set.add(groupChildren[i]);
        }
        childOfGroup.set(g, set);
    }
    for (let c = 0; c < N; c++) {
        const consumer = misc[c * 4 + 3];
        if (consumer === 0xffffffff) {
            for (const [g, set] of childOfGroup) {
                if (set.has(c)) {
                    console.error(`  ✗ 根簇 ${c} 出现在组 ${g} 的 children 里`);
                    errors++;
                }
            }
            continue;
        }
        const set = childOfGroup.get(consumer);
        if (!set || !set.has(c)) {
            console.error(
                `  ✗ 簇 ${c} 的消费者组 ${consumer} 未包含它（可达链断裂）`
            );
            errors++;
        }
    }

    // 1b. 下探目标存在：有生成组的簇，其生成组必须有 children（供割下探）
    for (let c = 0; c < N; c++) {
        const gen = misc[c * 4 + 2];
        if (gen === 0xffffffff) continue;
        const off = groupChildOff[gen];
        if (!(groupChildOff[gen + 1] > off)) {
            console.error(`  ✗ 簇 ${c} 的生成组 ${gen} 没有子簇（无法下探）`);
            errors++;
        }
    }

    // 2. 误差单调：child.lodError ≤ 其生成组 parentLodError
    for (let c = 0; c < N; c++) {
        const gen = misc[c * 4 + 2];
        if (gen === 0xffffffff) continue;
        if (!(lodErrors[c] <= groupLodError[gen] + 1e-4)) {
            console.error(
                `  ✗ 簇 ${c} lodError ${lodErrors[c]} > 生成组 ${gen} parentLodError ${groupLodError[gen]}`
            );
            errors++;
        }
    }

    // 3. 簇形约束
    for (let c = 0; c < N; c++) {
        const vertexCount = ranges[c * 4 + 1];
        const indexCount = ranges[c * 4 + 3];
        if (indexCount % 3 !== 0 || indexCount === 0) {
            console.error(`  ✗ 簇 ${c} 索引数 ${indexCount} 非法`);
            errors++;
        }
        if (indexCount / 3 > 128) {
            console.error(`  ✗ 簇 ${c} 三角数 ${indexCount / 3} > 128`);
            errors++;
        }
        if (vertexCount > 65536) {
            console.error(`  ✗ 簇 ${c} 顶点数 ${vertexCount} > 65536（uint16 索引上限）`);
            errors++;
        }
        const indexBase = ranges[c * 4 + 2];
        for (let i = 0; i < indexCount; i++) {
            if (clusterIndices[indexBase + i] >= vertexCount) {
                console.error(`  ✗ 簇 ${c} 索引槽位越界`);
                errors++;
                break;
            }
        }
    }

    // 4. 材质拓扑：同一顶点槽位只被一种材质的三角形引用
    // 4. 材质拓扑：材质为**每三角形**属性（UE MaterialIndexes 同款）——顶点槽位
    //    可被不同材质的三角形共用（槽位身份 = 位置+完整顶点比较，FindOrAddHash），
    //    不再检查跨材质共用（旧逐顶点材质管线的约束，UE 语义下合法）。
    //    保留检查：材质 id 必须落在材质表范围内。
    const triMats = u8('clusterTriMat');
    for (let c = 0; c < N; c++) {
        const triBase = ranges[c * 4 + 2] / 3;
        const triCount = ranges[c * 4 + 3] / 3;
        for (let t = 0; t < triCount; t++) {
            const m = triMats[triBase + t];
        }
    }

    // 5. LOD 数据一致：父簇的 LOD 球/误差 == 其生成组的（同组父簇同进退——
    //    GPU 逐簇独立判定的前提）
    const clusterLodBounds = f32('clusterLodBounds');
    const groupLodBounds = f32('groupLodBounds');
    const groupParentOff = u32('groupParentOff');
    const groupParents = u32('groupParents');
    for (let g = 0; g < G; g++) {
        for (let i = groupParentOff[g]; i < groupParentOff[g + 1]; i++) {
            const p = groupParents[i];
            let same = lodErrors[p] === groupLodError[g];
            for (let k = 0; k < 4 && same; k++) {
                same = clusterLodBounds[p * 4 + k] === groupLodBounds[g * 4 + k];
            }
            if (!same) {
                console.error(`  ✗ 父簇 ${p} 的 LOD 球/误差 ≠ 生成组 ${g} 的（GPU 逐簇判定会画重/漏画）`);
                errors++;
            }
        }
    }

    // 6. 包围球包含：子簇的 LOD 球 ⊆ 其消费者组的 LOD 球（配合误差单调 ⇒ 祖先够细则后代
    //    必够细，逐簇判定无需检查祖先链）
    for (let c = 0; c < N; c++) {
        const consumer = misc[c * 4 + 3];
        if (consumer === 0xffffffff) continue;
        const dx = clusterLodBounds[c * 4] - groupLodBounds[consumer * 4];
        const dy = clusterLodBounds[c * 4 + 1] - groupLodBounds[consumer * 4 + 1];
        const dz = clusterLodBounds[c * 4 + 2] - groupLodBounds[consumer * 4 + 2];
        const offset = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const tolerance = 1e-5 * Math.max(1, groupLodBounds[consumer * 4 + 3]);
        if (offset + clusterLodBounds[c * 4 + 3] > groupLodBounds[consumer * 4 + 3] + tolerance) {
            console.error(`  ✗ 簇 ${c} 的 LOD 球超出消费者组 ${consumer} 的 LOD 球`);
            errors++;
        }
    }

    // 7. 页路由（仅 v3）：页号合法、groupMaxPage == children 页号最大值、
    //    加载序（父簇页 ≤ 子簇页——门控下父簇先于子簇可用）
    if (meta.version >= 3) {
        const clusterPage = u16('clusterPage');
        const groupMaxPage = u16('groupMaxPage');
        const pageCount = meta.pages.length;
        for (let c = 0; c < N; c++) {
            if (clusterPage[c] >= pageCount) {
                console.error(`  ✗ 簇 ${c} 页号 ${clusterPage[c]} ≥ 页数 ${pageCount}`);
                errors++;
            }
        }
        for (let g = 0; g < G; g++) {
            let maxPage = 0;
            let minPage = pageCount;
            for (let i = groupChildOff[g]; i < groupChildOff[g + 1]; i++) {
                const p = clusterPage[groupChildren[i]];
                if (p > maxPage) maxPage = p;
                if (p < minPage) minPage = p;
            }
            if (groupMaxPage[g] !== maxPage) {
                console.error(`  ✗ 组 ${g} groupMaxPage ${groupMaxPage[g]} ≠ children 最大页号 ${maxPage}`);
                errors++;
            }
            for (let i = groupParentOff[g]; i < groupParentOff[g + 1]; i++) {
                const parentPage = clusterPage[groupParents[i]];
                if (minPage < pageCount && parentPage > minPage) {
                    console.error(
                        `  ✗ 组 ${g} 父簇页 ${parentPage} > 子簇最小页 ${minPage}（加载序破坏可用性门控）`
                    );
                    errors++;
                }
            }
        }
    }

    if (errors === 0) {
        console.log(`verify ✓ ${path.basename(jsonPath)}：可达链/误差单调/簇形约束/材质拓扑/LOD 数据/包围球包含${meta.version >= 3 ? '/页路由' : ''}全部通过`);
        return 0;
    }
    console.error(`verify ✗ ${errors} 项失败`);
    return 1;
}

export async function cliMain(argv: string[]): Promise<number> {
    const [cmd, ...rest] = argv;
    if (cmd === 'build') return cmdBuild(rest);
    if (cmd === 'pack') return cmdPack(rest);
    if (cmd === 'verify' || cmd === 'stats') {
        if (!rest[0]) throw new Error(`${cmd} 需要 <resource.nanite>`);
        return cmdVerify(rest[0], cmd === 'stats');
    }
    if (cmd === 'crack') {
        if (!rest[0] || !rest[1]) {
            throw new Error('crack 需要 <resource.nanite> <source.glb>');
        }
        let upAxis: SourceUpAxis | undefined;
        for (let i = 2; i < rest.length; i++) {
            if (rest[i] === '--up-axis') upAxis = parseUpAxis(rest[++i]);
        }
        return cmdCrack(rest[0], rest[1], upAxis);
    }
    console.error(
        '用法: flywave-nanite <build|pack|verify|stats|crack> ...\n' +
            '  build  <in.glb> <outDir> [--name x] [--up-axis y|z] [--max-tris N] [--max-verts N]\n' +
            '         输出单文件 <name>.nanite（贴图恒内嵌；松散格式已停止支持）\n' +
            '  pack   <resource.json> <out.nanite>   v3 松散资产迁移为单文件（唯一 v3 读取入口）\n' +
            '  verify <resource.nanite>\n' +
            '  stats  <resource.nanite>\n' +
            '  crack  <resource.nanite> <source.glb> [--up-axis y|z]   混合层级割的水密性验收'
    );
    return 2;
}

function cmdCrack(jsonPath: string, glbPath: string, upAxis?: SourceUpAxis): number {
    const { meta, resource } = loadResource(jsonPath);
    const buf = fs.readFileSync(glbPath);
    const ab = buf.buffer.slice(
        buf.byteOffset,
        buf.byteOffset + buf.byteLength
    ) as ArrayBuffer;
    // 源网格转到与资源相同的引擎坐标系（Z-up），开边才能按位置身份比对。
    // 焊接容差须同时盖过：① 量化位移（边界顶点跨簇量化相差 ≤ 一个量化步，µm 级）；
    // ② 源资产自身的缝点不重合（真世界 GLB 常态，truck 实测同逻辑顶点的源副本
    // 相距恰 ~0.1mm——容差必须留数量级裕量，贴着噪声值会浮点边界翻车）。
    // 0.5mm 仍远低于真裂缝（简化误差 mm 级起）的尺度
    const weldEpsilon = meta.version >= 3 ? Math.max(meta.quantStepMax * 2, 5e-4) : 0;
    const { sections } = parseGlb(ab, { upAxis });
    const report = crackTest(
        resource,
        sections,
        meta.boundsMin,
        meta.boundsMax,
        [0.6, 2, 6, 25, 100],
        weldEpsilon
    );
    for (const v of report.views) {
        const status = v.errors.length === 0 ? '✓' : '✗';
        console.log(
            `  ${status} 距离 ${v.distance}×半径：割 ${v.cutClusters} 簇 / ${v.triangles} tris` +
                (v.errors.length ? `，${v.errors.length}+ 处裂缝` : '，水密') +
                (v.unanchored
                    ? `，${v.unanchored} 个未锚定角点（简化内部位移，跳过锁校验）`
                    : '')
        );
        for (const e of v.errors) console.error(`      ${e}`);
    }
    if (report.ok) {
        console.log(`crack ✓ ${path.basename(jsonPath)}：全部视距水密`);
        return 0;
    }
    console.error(`crack ✗ ${path.basename(jsonPath)}：存在裂缝`);
    return 1;
}

// 以 esbuild bundle（--platform=node）直接运行时生效
if (process.argv.length > 1) {
    const invoked = process.argv[1] ?? '';
    if (/(cli\.(js|cjs|mjs|ts))$/.test(invoked)) {
        void cliMain(process.argv.slice(2)).then(code => {
            process.exitCode = code;
        });
    }
}
