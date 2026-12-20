# 地形深度功能（开挖 / 刷高程 / 投影贴图 / 地层）

包：`@flywave/flywave-terrain-datasource`（聚合包全量 re-export）。四大功能
各有独立的 manager，全部从 terrainSource 上取：
`terrainSource.getGroundModificationManager()` /
`getProjectorOverlayManager()`。

⚠️ **文档陷阱**：该包 `README.md:200-270` 描述的
`GroundModificationManager.addModification(type, boundary, slopeWidth, ...)`
、kriging、`GroundModificationType` **在源码中不存在**——真实 API 是下面的
`HeightMapModifierManager` 与 `ProjectorOverlayManager`，以代码为准。

## 兼容性矩阵（先看这个再选型）

| 功能 | DEMTerrainSource | Quantized / CesiumWorld | QuantizedStratumSource |
|---|---|---|---|
| 地面修改（开挖/刷高程） | ✅ 实时 GPU 顶点位移（最佳） | ✅ 解码时烘 DEM + 回退 DEM 网格 | ⚠️ 有解码钩子，运行时 change 抛"未实现" |
| **DEM 修正层（优先级覆盖）** | ✅ 解码期烘焙进瓦片像素 | ❌（manager 存在但仅 DEM 解码路径消费） | ❌ |
| 投影贴图 ProjectorOverlay | ✅ | ❌ 材质无 projectorState | ❌ |
| 影像叠加 addWebTileDataSource | ✅ | ✅（最多 5 张 + uv transform） | ✅ |
| CSG 裁剪 clipTerrainMesh | 独立工具函数，任意 BufferGeometry | 同左 | 用 StratumClipRegion 替代 |

## DEM 网格密度

`new DEMTerrainSource({ source, tileMeshDetailLevel })`：每瓦片核心网格为
`(2^d + 1)^2` 顶点（含裙边后再加一圈），`d` 取 3..7，默认 6（65×65）。
值越大越贴合 DEM 纹理，顶点/索引开销按 4 倍增长；7 是 Uint16 索引上限下的
安全最大值，传入其它值会四舍五入并夹到 3..7。实现锚点是
`TileGeometryBuilder.tileMeshDetailLevel` 与 `TerrainSource.getTileMeshDetailLevel()`，
`DEMTerrainSource` 覆写后者把构造选项接到 geometry builder。

## DEM 修正层：DemPatchManager（多套 raster-dem 数据按优先级覆盖）

与 HeightMapModifier（笔刷、叠加/混合语义）**不同的独立子系统**：数据集级的
raster-dem 服务，其值**硬替换**基础地形高程（就是新高程），多套按 `priority`
数值裁决（高者胜；实现为"按优先级升序逐像素覆写，后写胜"）。

```typescript
const manager = terrainSource.getDemPatchManager();   // 仅 DEM 解码路径消费
manager.addPatch({
    id: "survey-2024",
    source: url | DemSourceDescription,   // 复用基础 DEM 的服务描述结构
    encoding: "mapbox",                    // 可与主 DEM 不同
    priority: 10,                          // 冲突时数值大者胜
    enabled: true
});
manager.removePatch(id); manager.updatePatch(id, { priority | enabled | source });
manager.getAllPatches(); manager.clear(); manager.version;   // 变更计数
manager.addEventListener("change", ({ changeType, affectedIds, affectedBounds }) => …);
```

**机制**（纯主线程取数 + Worker 解码期烘焙，GPU/材质零改动）：
- 烘焙在 `processDEMTile` 内、四叉树/边框构建**之前**完成 → 位移、
  `ElevationProvider`（拾取/相机碰撞）、`ElevationRangeSource` 三方天然一致；
- 层级规则 `selectPatchTileLevel`：`baseLevel < minzoom` → 无覆盖；否则取
  `min(baseLevel, maxzoom)` 级（本级 miss 向上回溯祖先，最近邻上采样）；
  **修正可见精度 ≤ 该处基础资源可达层级**；
- alpha < 1 的修正像素 = 无数据，基础透出（与笔刷掩膜约定一致）；
- 跨编码：按修正层 encoding 解码、按基础 encoding 重编码写入（0.1m 量化）；
- 变更/晚到：`change` 事件 → 数据源 debounce 后对受影响烘焙资源**后台重烘焙 +
  原子替换**（旧件渲染到替换完成，退休件延迟 30 帧才 dispose——`setResource`
  覆盖不销毁；`RangeSource` 缓存随动失效）。修正瓦片首次取到（`onTileLoaded`）
  也触发重烘焙（晚到细化）；取数失败负缓存 30s TTL。

代码锚点：`dem-terrain/dem-patch/`（`DemPatchComposite.ts` 纯函数：网格度量/
层级选择/重采样/合成；`DemPatchLayer` 取数+LRU+负缓存；`DemPatchManager`）；
接线在 `TileWorkerDecoder.processDEMTile`、`DEMTileProvider.getTile`（快照与
基础下载并行 + 版本不符重试）、`DEMTerrainSource`（失效链）。单测
`test/dem-patch/*.test.ts`（karma `KARMA_SCOPE=terrain` 可单跑，32 用例）。
⚠️ 附带修复：`DEMData.pack` 原用 `vector[3]`/`vector[2]` 数字下标访问
`THREE.Vector4`（恒 undefined→NaN→写 0），已改 `.w`/`.z` 访问器。

## 地面修改：HeightMapModifierManager（开挖 / 刷高程）

**模型：一块修改 = 一张高度纹理 + 一个 GeoBox（矩形）**。任意形状开挖靠
高度图 **alpha 通道做掩膜**。

```typescript
const manager = terrainSource.getGroundModificationManager();

// source: {type:"image", image: ImageData|canvas|ImageBitmap} 或 {type:"data", data, width, height}
// 注意 {type:"url"} 会直接抛错（不支持远程 URL 建纹理）
manager.addModifier("my-trench", { type: "image", image: imageData }, geoBox, "add");
//   heightOperation: "add"（叠加高差）| "replace"（按 alpha 混合替换）
manager.updateModifierTexture(id, dataTexture);       // 实时笔刷：直接换 GPU 纹理
manager.updateModifierHeightRange(id, min, max);      // 笔刷后手动更新高差（包围盒用）
manager.updateModifier(id, { enabled: false });       // 临时禁用
manager.removeModifier(id); manager.clear();          // 无内置 undo 栈，撤销 = remove
manager.getModifiedElevation(baseHeight, lon, lat);   // CPU 采样（拾取/高度查询）
```

**高度编码（三处必须一致的硬约定）**：RGBA8 纹理，RGB = mapbox
terrain-rgb 式 `(r*65536 + g*256 + b)/10 - 10000`（米），A = 掩膜权重。
参考实现：CPU 解码 `HeightMapModifierManager.ts`；编码范例
`@flywave/flywave-examples/src/heightmap-overlay/index.ts` 的
`encodeMapboxHeight`（向量 `[6553.6, 25.6, 0.1, 10000]` 即同一公式）；GPU 混合
`DEMTileMeshMaterial.ts` 的 `applyModifier`（add → `h + modH*alpha`；
replace → `mix(h, modH, alpha)`）。笔刷算法引擎是
`@flywave/flywave-terrain-datasource/heightmap-core.ts`（`BrushEngine` /
`HeightmapGenerator`，raise/lower/smooth/flatten/noise/erode 六种笔刷）——
注意该文件在**包根目录**而非 src/，且当前无源码引用（孤立模块，现状如实报告）。

**数据流**：DEM 路径纯 GPU（网格每帧比对 `manager.version` 懒刷新 uniforms，
零 tile 重载）；quantized 路径在 worker 里把修改器烘进 DEM（相交 tile 失效
重载，100ms debounce）。高程查询与包围盒都会计入修改（ElevationProvider /
ElevationRangeSource 走 manager）——**不会出现"看得见挖坑但拾取高度没变"**。

## 投影贴图：ProjectorOverlayManager

```typescript
const pm = terrainSource.getProjectorOverlayManager();

const id = pm.addLayer({ texture, geoBox, opacity: 1, blendMode: "normal" });
pm.updateLayer(id, { geoBox, texture, opacity });   // 改 geoBox 重算投影矩阵
pm.removeLayer(id); pm.clear();
```
- 原理：geoBox → 沿地表法线的正交相机投影矩阵，TSL 在 DEM 网格上采样
  （RTE 修正）。图片/canvas/视频纹理皆可。
- 上限 8 层（TSL 编译期展开）；blendMode 声明了 multiply/add 但
  **着色器目前只实现 normal**；只支持矩形 GeoBox。
- **仅 DEMTerrainSource 可用**。

## 地层：QuantizedStratumSource（地质体可视化）

```typescript
const stratum = new QuantizedStratumSource({ url: "https://host/layer.json" });
mapView.setElevationSource(stratum);
```
- 数据：TileJSON 风格 layer.json + `.stratum` 二进制瓦片
  （`format: "stratum-mesh-1.0"`，extensions: materials/fault/borehole/
  collapse/section）。
- 要素：地层体 `StratumLayer`、钻孔 `Borehole`、剖面 `StratumCrossSections`、断层、
  塌陷柱、体素；`StratumClipRegion
  { boundary: GeoCoordinates[] }` 多边形窗口裁剪（挖开地层看剖面）。
- 自带第二套笔刷类型（`StratumBrushType`：raise/lower/smooth/flatten/
  noise/erode），独立于 HeightMapModifier。

## CSG 裁剪：clipTerrainMesh

`clipTerrainMesh(clipers: QuantizedAreaCliper[], geometry, projection, center)`
（基于 three-bvh-csg）：`{ geoArea: GeoBox | GeoCoordinates[], topAltitude,
bottomAltitude }` 挤成垂直棱柱做布尔减——从地形网格凿洞/挖坑。
**边界**：侧面永远垂直（无边坡）、只有 SUBTRACTION、仓库内当前无调用方
（试验性工具）。

## 影像叠加与笔刷

- 影像：`terrainSource.addWebTileDataSource(new ArcGISTileProvider({...}))`
  ——tiling scheme 不一致时自动跨瓦片拼接，每 provider 100 条 ImageBitmap LRU。
- 笔刷写入口只有一个：`manager.updateModifierTexture(id, DataTexture)` 直接换
  GPU 纹理（**不重建几何，靠 DEM shader 实时位移**）。笔刷算法可用
  `heightmap-core.ts` 的 `BrushEngine.applyBrushOperation` 在 CPU 生成高度图，
  再经 `HeightMapModifierTypes` 的序列化器（`serializeHeightMapModifier[WithTransfer]`）
  走 worker 传输。⚠️ `@flywave/flywave-heightmap-painter`（React 笔刷组件）**本仓
  不存在**，不要引用该包名。

## 黄金示例

| 示例 | 演示 |
|---|---|
| `examples/src/real-world-pumped-storage/` | 投影贴图全流程：`getProjectorOverlayManager().addLayer` 校准贴图 + 柱体放置；地形用 DEM/quantized 二选一 |
| `examples/src/heightmap-overlay/` | 最短的手写 ImageData 高度图示例（`encodeMapboxHeight` + `addModifier`，quantized 地形也能用的证明） |
| `examples/src/getting-started-dem-terrain/` | 最小 DEM + 影像叠加 |
| `examples/src/terrain-brush-modification/` | ⚠️ 只剩 `index.d.ts`/`config.d.ts` 残骸（无源码），**不要引用** |

⚠️ `terrain-tools/`、`brush-processor-test/` 等目录也只有 `.d.ts` 残骸，同上。
