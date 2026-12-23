---
name: flywave-dev
description: >
  flywave.gl 3D 地图引擎（three/webgpu + TSL）monorepo 的架构知识与开发工作流。
  Use for ANY task in this repository involving @flywave/ packages: reading,
  modifying, debugging, or extending engine code — rendering loop, DataSource,
  Theme/styling, Tile/LOD, picking, camera, coordinates (RTE/geo), WebGPU/TSL
  materials, worker decoding, post-processing, tests, builds, examples.
  即使用户没有提到 flywave 或 skill，只要任务发生在本仓库——改源码、排查渲染
  不刷新/瓦片不显示/坐标偏移/文字不显示/性能卡顿、新增数据源或示例、跑测试
  lint 构建——都必须先读本 skill 再动手。
---

# flywave.gl 引擎开发

面向「在本仓库修改 `@flywave/` 源码」的场景。本文件是**路由器 + 铁律**（触发时
全文载入，保持精简）；细节知识在 `references/` 下按任务**按需读取**。
用 flywave.gl 写上层应用的 API 用法不在此范围（看 `docs/` 与
`@flywave/flywave-examples/`）。

## 心智模型（读代码前先建立这个）

flywave.gl 是基于 **three/webgpu**（`WebGPURenderer` + TSL 节点材质，可
`forceWebGL` 回退 WebGL2）的 3D 地图引擎，monorepo，架构是 harp.gl 的自研演进。
理解一切代码的四个支柱：

1. **按需渲染**：MapView 不常驻 rAF。改任何视觉状态后必须调
   `mapView.update()`，否则画面不动。帧结束时只有存在动画/挂起更新
   （`isDynamicFrame`）才继续下一帧 rAF。
2. **双相机 / 双坐标系**：`m_camera` 是 geo 世界坐标相机；实际场景渲染用
   relative-to-eye（RTE）相机 `m_rteCamera`（position 归零），规避地球尺度的
   浮点精度丢失。GPU 深度/拾取结果都在 RTE 帧，消费前必须平移回 geo 帧。
3. **场景图每帧重建**：`MapView.render()` 每帧清空 `m_sceneRoot.children`
   再把可见瓦片对象重新挂上。持久对象一律走 `MapAnchor`
   （`mapView.mapAnchors` / overlay anchor）。
4. **数据与渲染分离**：数据在 Web Worker 解码（`DataProvider` 拉原始数据 →
   `ITileDecoder` 产出 `DecodedTile`，纯 ArrayBuffer），主线程在帧外
   （TaskScheduler 的 CREATE 任务组）创建 three 几何。写新数据源两侧都要动。

## 八条铁律

违反任何一条都会产生难查的 bug。锚点 = 文件 + 符号名，可自行 grep 验证。

1. **RTE → geo 平移**：任何 unproject / GPU 深度读数都在 camera-relative
   render camera 帧里，必须平移回 geo 帧再用（误差是地球半径量级）。
   权威注释：`@flywave/flywave-mapview/src/MapView.ts` 的
   `updateLookAtSettings`（GPU 中心深度 → render camera unproject →
   平移回 geo 帧）；`@flywave/flywave-mapview/src/PickHandler.ts` 的
   `intersectMapObjects`；3DTile 侧契约见
   `@flywave/flywave-3dtile-datasource/src/TilesRenderer.ts` 的 `raycast`
   （"只信射线方向，不信原点坐标系"）。
   另外：**本引擎用反转深度缓冲**（`MapView` 的 `reversedDepthBuffer:
   true`）——深度清空值是 0，近处物体深度趋近 1；GPU 侧任何
   "有几何/无几何" 的深度判断必须按 `depth > 0` 写，写反会静默失效。
2. **永不把持久对象挂到场景根**：场景根每帧清空重建。用户/持久对象必须走
   `MapAnchor`。证据：`@flywave/flywave-mapview/src/MapView.ts` 的 `render()`
   开头 `m_sceneRoot.children.length = 0`。例外：引擎自有瓦片内容
   （`TileObjectRenderer`、HLOD `HlodTile`）每帧重挂 `m_sceneRoot` 并自己算
   RTE 位置（`root.position = anchor - cameraPosition`，identity 旋转）——
   见 `references/coordinates.md` 范式 D。
3. **改视觉状态后调 `update()`**：渲染循环是按需的。静态帧下不调
   `update()` 就不重绘。证据：`MapView.ts` 的 `update()` / `renderLoop()`。
4. **数据源名全局唯一；如实上报缓存与几何高度**：tile LRU 键含数据源名
   （`VisibleTileSet.ts` 的 `DataSourceCache`），`addDataSource` 重名抛错；
   `memoryUsage` / `maxGeometryHeight` 虚报会破坏 clip plane 与阴影视锥
   （实例：`TileRenderDataSource.ts` 的 `RootTile` 几何高度 10000→1 修复阴影消失）。
5. **新解码型数据源 = 主线程 DataSource + Worker Service 两侧都要动**：
   Worker 侧解码器必须在 `@flywave/flywave.gl/src/DecoderBundleMain.ts` 注册
   并打进 decoder bundle，漏注册是**静默**连不上（无报错）。
6. **材质/后处理只用 TSL，禁用旧 WebGL shader 体系**；`WebGPURenderer` 的
   `init()` 是异步的，构造后立刻渲染会撞未初始化。参考：
   `@flywave/flywave-mapview/src/composing/vrm/ViewRenderManager.ts` 的
   `buildNodeGraph`（注意该文件顶部 `@ts-nocheck`，类型保护弱，改动要格外小心）。
7. **GPU 拾取结果绑定"上一帧渲染内容"**：pickId 是渲染期分配的稠密 id，
   相机移动后惰性细节字段（intersection/userData/featureId/technique）可能
   变 undefined；`useGpuPick: true` 时 miss **不回退** CPU。见
   `@flywave/flywave-mapview/src/IntersectParams.ts` 与 `PickHandler.ts`
   顶部大注释（PickResult 惰性细节设计）。
8. **主题同步改用 `patchTheme`，异步段只能走 `setTheme`**：`patchTheme`
   是同步深合并但禁止改 images/styles/fontCatalogs/extends 等异步段；
   theme 未加载完成时调任一同步 API 直接 throw。见
   `@flywave/flywave-mapview/src/MapViewThemeManager.ts`。

## 任务路由

| 你要做什么 | 先读 |
|---|---|
| **引擎对外能力/API 面**：MapViewOptions / 方法 / 事件 / 核心类型 / 合成层 | `references/api-surface.md` |
| **某能力在哪个包** / 逐包能力与接口清单 / 防幻觉清单（不存在的包与导出） | `references/package-map.md` |
| 渲染不刷新 / 瓦片不显示 / 帧流程 / 性能 / Tile 生命周期 / Worker 模型 | `references/architecture.md` |
| 坐标换算 / 放置持久对象 / RTE 与 geo 帧转换 | `references/coordinates.md`（配合铁律 1/2） |
| 新增或修改数据源（DataProvider / Decoder / 栅格源 / 地形） | `references/datasource-guide.md`（含逐源接口明细）；从零新建用 `assets/datasource-template/` 四件套 |
| 主题 / 样式 / Expr / patchTheme | `references/theming.md` |
| 拾取 / 相机碰撞 / GPU 深度 / 阴影 | `references/picking-collision.md`（配合铁律 1/7） |
| 跑测试 / 验证改动 / lint / 渲染回归 / 贡献流程 | `references/testing-workflow.md`；先跑 `scripts/check-env.sh` 看实时可用链路 |
| 相机交互 / 绘制测量 / Inspector 面板 / React 封装 / glTF·Draco·泼溅 / atlas·theme·webpack CLI / topo | `references/controls-tooling.md` |
| 新增示例 demo | `assets/example-template/`（glob 自动发现，无需注册）+ `references/controls-tooling.md` 示例节 |
| 3D Tiles 样式 / batch 属性配色 / 动态高亮 | `references/3dtile-styling.md`（不走 styleSet 解码管线，是独立机制） |
| 文字/POI 不显示 / 字体 / FontCatalog / 标注排障 | `references/text-rendering.md` |
| 后处理 / bloom / 抗锯齿 / 描边 outline / 调色 LUT（内置预设清单）/ 大气云太阳 / 改 ViewRenderManager | `references/postprocessing-vrm.md` |
| Nanite 软光栅（混合路由 + 硬件路由段）/ resolve / RTE 相机坑 / IAB 测试陷阱 / 构建链法线 / 与源 GLB 对拍验收 / 近距掉帧与帧时间归因 / **软硬观感不一致的六个根因（`material.uvNode` 空操作、视空间法线、TAA 抖动惰性派发、解析导数）** / 树干全黑 = 源资产 / `writeBuffer: Number of bytes to write is too large` = 更新区间越界（融合缓冲半区） / UE 数据流移植（簇内顶点缓存、逐簇路由分箱、GPU 清屏、镜像割）/ **阴影光栅 pass（UE RenderShadowDepthAtlasNanite：阴影视图割管线 + DepthOnly 光栅 + EmitShadowMap；three 阴影 pass 的 onBeforeRender 钩子 / `_shadowSide` 翻面 / receiveShadow 门控 / receivedShadowPositionNode / 回读原子批次）/ **两遍遮挡（UE bTwoPassOcclusion：节点级 FrustumHZB、被遮挡候选、帧中 HZB、后遍剔除 / 分箱 / 光栅；后遍光栅每帧跑）/ **阴影视图 PrevAtlasHZB + 两遍遮挡（每级联一槽、帧中金字塔同址）/ HZB 判定 UE 原式（GetScreenRect (左,上,右,下)、MipLevelForRect、4×4 足迹、主遍用上一帧视图投影；半分辨率基底；缺省参数吞 undefined 哨兵坑）/ WPO（资产级 TSL 钩子 + 实例级开关，外扩盒以未位移簇为中心）/ **Nanite 视图 = 场景 pass 分辨率（FSR 黑树冠根因）/ HZB 容量布局（stage 2a+2b 已落，级表/可用性上传门控）/ 空场景冻结·实例可见性** | `references/nanite-software-raster.md` |
| 大气/云的上游（takram three-geospatial）对齐状态 / 已知 issue / 复查方法 | `references/atmosphere-clouds-upstream.md` |
| froxel 体积雾移植（四 kernel/合成节点与链顺序/主题字段与容量上限/UE 锚点/时域 UV/平台事实/验收与已知限制） | `references/volumetric-fog.md` |
| 性能 / 卡顿 / 帧统计 / 缓存与 LOD 调参 | `references/performance-tuning.md` |
| 地形开挖 / 刷高程 / 投影贴图 / 地层 / 笔刷 | `references/terrain-features.md` |
| **聚合包 `@flywave/flywave.gl`**（对外使用核心）：re-export 面 / decoder bundle / 双格式构建 / 发布 / 外部应用接入 | `references/aggregate-package.md` |
| 资源 404 / 字体图标天空盒不显示 / decoder 脚本找不到 / `FLYWAVE_BASE_URL` / 资源部署 | `references/asset-paths.md` |
| 用引擎写应用（非本仓库源码开发） | `references/aggregate-package.md` 的接入指引 + `docs/docs/` 用户指南 + `@flywave/flywave-examples/src/`（约 45 个示例） |

## 包拓扑速查

依赖方向（左依赖右）：`datasource-protocol` ← `geoutils`/`utils` ← `mapview`
← 各数据源/控件 ← `flywave.gl`（顶层聚合包）。逐包能力与接口明细见
`references/package-map.md`。

- **底座（无 @flywave 运行时依赖）**：utils、lrucache、transfer-manager、fetch、
  geoutils、geometry、materials、text-canvas、datasource-protocol、atmosphere、
  lines、mapview-decoder、map-theme（纯资源包）
- **核心**：`flywave-mapview`（MapView/Tile/渲染循环，改动最常发生地）；
  对外 API 面速查见 `references/api-surface.md`
- **中间层**：各数据源（vectortile/geojson/webtile/terrain/3dtile/features/debug）、
  map-controls、draw-controls、inspector、gltf、draco、splats、topo、react
- **工具**：atlas-tools、theme-tools、webpack-utils、test-utils、examples
- **聚合出口（对外使用核心）**：`@flywave/flywave.gl` —— 全仓唯一发布包。
  re-export 几乎所有包 + 包装版 `MapView`（自动注入 `mapAssetsUriResolver`）
  + decoder worker bundle。**改公共 API 后记得**：顶层包 re-export 是否要加、
  `pnpm docs` 重新生成（`docs/docs/api/` 是机器生成的，勿手改）。细节见
  `references/aggregate-package.md`。
- **防幻觉**：`flywave-clouds`（空壳目录）、`flywave-heightmap-painter`（不存在）、
  `GooglePhotorealistic3DTilesDataSource`（注释提及但无类）等假想符号清单见
  `references/package-map.md` 的「不存在/空壳」节。

## 代码规范速查

- 跨包 import 只能写 `@flywave/xxx`，禁止跨包相对路径；包级循环依赖会被
  `test/ImportTest.ts`（Tarjan SCC）拦截。
- three 一律从 `three/webgpu` 导入（不要裸 `three`，不要旧 WebGL 体系）。
- 私有成员 `m_` 前缀；接口 `I` 前缀；事件名枚举 `*EventNames`。
- 新 `.ts` 文件要加 Apache 版权头（`test/LicenseHeaderTest.ts` 校验）。
- prettier：printWidth 100、4 空格；eslint：`simple-import-sort`、
  `no-console`、`max-len 100` 是硬规则。修复命令见
  `references/testing-workflow.md`。
- 源码注释一律用英文（与 `MapView.ts` 基线一致）；字符串字面量里的用户可见文案可保留中文。提交信息中英混排是惯例。

## 维护本 skill

- 锚点用「文件 + 符号名」而非行号（行号会腐烂）；重构后 grep 验证锚点仍存在。
  批量校验：`scripts/verify-anchors.sh`（抽取本目录 md 里 `@flywave/…/Xxx.ts`
  与「`符号`」的引用，grep 源码验证仍存在）。
- 架构行为变化后同步更新对应 reference；测试链路修复/断裂后更新
  `references/testing-workflow.md` 的命令诚实性清单。
- 发现新的幻觉符号（README/注释宣称但源码不存在的 API）时，登记到
  `references/package-map.md` 的「不存在/空壳」节。
- 详细 API 变化后同步 `references/api-surface.md`；新包/新能力先落
  `references/package-map.md` 再在任务路由挂链。写新 reference 前先确认
  内容量大到值得拆分。
