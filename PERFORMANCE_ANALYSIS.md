# flywave.gl 引擎性能优化分析

> 分析对象：flywave.gl 渲染引擎（`MapView` / 瓦片 LOD / 大气与云 / 阴影 / 后处理）在场景 1（`/index?sceneId=1` 默认视角、无操作）下的帧率问题。
> **优化红线：只做用户察觉不出来的优化。** 渲染分辨率、画面输出、云/阴影/光晕/大气/抗锯齿等可见效果与现状保持一致；
> 只消除重复计算与无效计算（同一输入 → 同一输出）。一切以画质、动效、分辨率换帧率的手段都不在本文范围（见 §三末）。

## 〇、数据口径与版本纠正（先读）

- **旧 vendor 数据已作废**：早期两批复现测量用的是本地旧 dist（`flywave.gl.module.js` blob `451b8c30…`），
  其“全开+地形 36.57 fps / GPU 99%”“地形+云 45.61 fps”“地形+大气+阴影 44.76 fps”等数字**不代表当前主分支**。
- **本文采用当前 webgpu 主分支** `origin/main`（`25c8f739`）的 vendor 重测结果：
  `flywave.gl.module.js` blob `e93d8743…`、`.map` blob `7688f64…`，由只读 `git cat-file blob` 导出并校验。
  重测明细：`/tmp/perf-audit-scene1/measure/results_main_branch.md`。
- 192.168.1.6 当前实际服务的 vendor 是另一个快照（`bc27d0be…`），与主分支不同；线上完整场景的 26–27 fps 是在那上面测的。
- 重测发现：**各组合的 drawCalls / 三角形 / programs 与旧版逐一相同**，负载没有减少；增益只来自新版 map 中唯一变化的
  3 个源文件的数值健壮性修复（`cloudTsl.ts` / `CloudRenderNode.ts` / `AtmosphereLightNode.ts`：把云影半浮点统计、历史 texel、透射率的 NaN/Inf 夹回有限值）。
  即旧版的“云/大气/阴影重”里有一部分是被数值 bug 拖慢的，主分支已修掉这部分；**GPU 饱和这一结论不变**。

## 一、实测现状

线上完整场景（192.168.1.6 当前服务版本，本机 Chrome + WebGPU，canvas 1710×1117，pixelRatio 1，AA=TAA，默认视角、无任何操作）：

- 呈现 ~26–27 fps；presentation mean 38.37 ms（p50 35.83 / p95 52.37 / p99 58.83）；
  frame interval 均值 37.42 ms（p50 33.4 / p95 50.1 / p99 66.7）；JS 33.22 ms/帧。
- 主线程 32.75 ms/帧：

| 桶 | ms/帧 | 占比 |
|---|---|---|
| 主场景 pass | 10.10 | 30.8% |
| 瓦片可见性 / LOD | 7.01 | 21.4% |
| 阴影 pass（CSM 4 级联） | 4.72 | 14.4% |
| (program) | 3.00 | 9.2% |
| 列车图元 | 2.99 | 9.1% |
| 其它（other 2.08 / channel 0.96 / native 0.58 / primitive 0.35 / idle 0.29 / GC 0.26 / TAA 0.20 / text 0.20） | ~4.9 | ~15% |

- 掉帧归因：82% 的掉帧落在主线程 rAF > 16.7 ms 的窗口内。
- 已排除：DOM/style/layout/React（~0.01–0.02 ms/帧）、GC（0.8%）、稳态 shader/pipeline 重建（0）、堆增长。
- 引擎渲染统计：drawCalls 647–662、triangles 1.77–1.99M、textures 317、programs 138。

最小 MapView 复现页（只挂渲染特性；同视角参数、同太阳时间，AA 固定 TAA；**当前主分支 vendor**）隔离实测
（稳态：地形渲染完成后沉降 5 s + 采样 5 s；全部样本 `isWebGPU=true`、`deviceLost=false`、`lastError=null`）：

| 组合 | fps | GPU busy | 备注 |
|---|---|---|---|
| 基线（全关） | 59.95 | 23–27% | vsync 上限 |
| 仅云 | 59.95 | 93–96% | 顶 vsync，但 GPU 几乎打满 |
| 仅大气（天空 + 空气透视） | 59.95 | 41–46% | |
| 仅地形（DEM + 影像） | 59.95 | 47–51% | |
| 地形 + 大气 | 59.95 | 72–74% | 回到 vsync 帽 |
| 地形 + 云 | 55.96 | 97–99% | GPU 饱和 |
| 地形 + 大气 + 阴影 | 59.95 | 76–89% | 回到 vsync 帽 |
| 全开 + 地形（云+大气+阴影） | **46.81** | **96–99%** | GPU 饱和，但仍高于旧版 36.57 |

结论：**单开任一特性都不掉帧；组合起来 GPU 饱和**。当前主分支下压力集中在「云 + 地形」和「全开 + 地形」；
诊断时降低渲染分辨率可立刻回满帧 → 瓶颈在 **GPU 填充率**，所以 GPU 侧优化只针对「全屏像素级的重复 / 无效计算」
（降分辨率本身违反红线，不采用）。

## 二、根因清单（源码级）

行号基于当前主分支 vendor 的 sourcemap `sourcesContent`（blob `7688f64…`）；与旧 map 相比只有 3 个源文件有差异，
`cloudTsl.ts` 内 >577 行的引用统一 +12，其余行号不变。12 条核心机制已在分支 `feature/webgpu-support` HEAD `3c629f5` 上逐条核对成立。

### CPU（主线程）

1. **引擎永不静止（3 条自环）**
   - 3DTiles 每帧 `"update"`：`flywave-3dtile-datasource/src/TilesRenderer.ts:305-310` 每帧 `this.update(); dispatchEvent("update")`
     → `TileRenderDataSource.ts:601-604` `requestUpdate()` → `MapView.ts:2823-2825` `this.update()` → `m_updatePending=true`；
     帧首清标志（`MapView.ts:5244`）发生在派发 `WILL_RENDER`（`MapView.ts:5376`）之前，每帧清完又被置回。
   - `updateRenderList` 无条件每帧（`MapView.ts:5281-5291`，源码自注释 `TBD: Update renderList only ... changed`）。
   - 失败瓦片非终态：`Tile.ts:898-905` 失败 `dispose()` → 下一帧重建重试；`BaseTileLoader.ts:70-85` `case Failed`
     与 Ready 同组重载；DEM `maxzoom=15` 而数据只到 z14（缺瓦片 HTTP 200 + JSON 错误体）→ 永远有未完成瓦片。
2. **瓦片链 7.0 ms/帧**：`updateRenderList` 6.4（含 `update3DTileSource` 6.0、`markUsedSetLeaves` 4.0、
   `calculateTileViewError` 2.2、`FrustumIntersection.compute` 1.4、`getVisibleTileKeysForDataSources` 1.5 … 互相嵌套，勿相加）。
3. **阴影 4.7 ms/帧**：4 个级联各有独立 ShadowNode，`three.tsl.js:36707-36737` 仅按 `frameId` 去重
   → 每帧 **4 次完整 `renderer.render(scene, shadowCam)`**；`CascadedShadowMapsNode.ts:375-419` 每级联全树
   traverse（709 对象）；`AtmosphereSystem.ts:1362-1385` 每帧无条件 `csm.updateFrustums()`。
4. **逐对象 FULL 刷新**：`three.tsl.js:26944-26947` `hasNode` 真即 FULL（flywave lit 材质带 node 且接阴影/AO → 恒真）；
   `:26989-26993` `object.static` 短路在 FULL 早退之后不可达 → 每对象每帧 ~3.4 ms 的 `updateForRender/bindings`。
5. 列车图元 3.0 ms/帧（`TrainServicePrimitive.ts:1078 updateInterpolation`）——真实动画，必须保留。

### GPU（均为“屏幕空间重复 / 无效计算”）

6. **背景天空球全屏 raymarch 且被再算一遍**：`AtmosphereSystem.ts:1451-1477` 把天空设为 `scene.backgroundNode`，
   `three.webgpu.js:10934-10947` 背景球 `depthTest=false` 全屏绘制（约 85% 被地面覆盖白算）；
   `AerialPerspectiveNode.ts:434-443` 天空像素再算一遍 `SkyNode`（`SkyNode.ts:139-157`），约 2× 成本，且亮度重复叠加。
7. **空气透视 TAA 下全分辨率**（191 万像素）：`ViewRenderManager.ts:2076-2111`；低分辨率链只在 FSR 分支（`:1718-1807`）。
8. **epipolar 光柱链 6 pass**（WebGPU + CSM 自动开启，`ViewRenderManager.ts:1483-1498`）。
9. **云**：主 raymarch 实际是 1/16 分辨率（`CloudRenderNode.ts` 默认 `resolutionScale=4`；`QualityPresets.high.resolutionScale`
   无消费方）且仅天空 ~15% 像素执行（`cloudTsl.ts:1508-1568` `shouldMarch=0`）——本身不贵；贵的是
   BSM 云影图每帧 3×512² 重画（`CloudRenderNode.ts:1321-1341`）、云 resolve 27–29 读/px、
   **光柱 march 对地面像素也跑**（`cloudTsl.ts:1666-1678`，无 early-out，13–32 步/像素）、风场动画使 temporal 不能收敛。
   当前主分支已把云影半浮点统计 / 历史 texel / 透射率的 NaN/Inf 夹回有限值，消除了旧版这部分额外的数值开销，
   但上述结构性成本仍在。
10. 镜头光晕无“太阳在画内”门控（`ViewRenderManager.ts:2162-2173`，5–7 个 pass 恒跑）。

### 缺陷（用户可见，先修）

11. **面板运行期切换破坏渲染图**：场景 pass 只在 `Object.keys(mrtEntries).length > 1` 时 `setMRT`（`ViewRenderManager.ts:1630-1633`）；
    AA taa→none 后材质级 `mrtNode` 顶替输出（`three.tsl.js:27722-27724`）→ 零成员 `struct OutputType {}`（`:13745-13762`）
    → 管线失败 → calls 归零 → device lost → WebGL2。面板的关云/关雾/换 AA 都会触发；
    **只切阴影、改 pixelRatio、调 bloom 强度是安全的**。
    修复：场景 pass 无条件 `setMRT(mrt(mrtEntries))`；`velocityMrtActive` 按 `config.antialiasing` 判定（`ViewRenderManager.ts:529-534`）。
12. **主题无法关闭空气透视**：`AtmosphereSystem.ts:1405-1412` `desiredAerial = effective` 强制覆盖。
13. **bounds 未生效**：`DataSource.canGetTile`（`DataSource.ts:707-709`）/`TerrainSource.canGetTile`（`:1335-1337`）不查 bounds；
    DEM `ElevationRangeSource` 无资源永远 `PendingApproximate`。
14. **云 quality=low 启动即回退 WebGL2**（旧 vendor 上观测：`isWebGPU=false`、ready=false、0 draw；主分支 vendor 未复测此项）。

## 三、优化项（全部“用户察觉不出来”：输入不变 → 输出不变）

> **实施结果见 §七。** 本节的 A7、B1–B4、A2 等条目已被实测修正或否决，裁定以 §七 为准；这里保留原始分析作为记录。

### A. 主线程 CPU

| 编号 | 内容 | 改动点 | 收益（估） | 依赖 / 风险 |
|---|---|---|---|---|
| A1 | 断 3DTiles `"update"` 自环：`update()` 返回 changed，只在变化/加载事件时派发；加载事件置 dirty + grace frames | `TilesRenderer.ts:305-310`、`TileRenderDataSource.ts:601-604` | 0.2–0.5 ms + 让 A2/A4 成立 | 加载期不能停 |
| A2 | `updateRenderList` 脏检查：比较未抖动相机 VP/位置、storageLevel/zoom、数据源列表版本、elevationRangeSource 版本、min/maxGeometryHeight/viewRanges、pending loads、主题/投影/视口 → 未变则复用；仍执行 `onWillTouchTiled/onTouchTiledComplete`、`frustum.updateFrustum()`、`tile.update/updateClipPlanes` | `MapView.ts:5281-5291` | **6–7 ms/帧** | 依赖 A1/A5；TAA 抖动发生在 `VRM.render()` 内，此处取未抖动矩阵即可 |
| A3 | 图元逐帧更新从瓦片链解耦：`onWillTouchTiled` → 已有 `WILL_RENDER` hook | `PrimitiveDataSource.ts`、`VisibleTileSet.ts:586-588` | 0.3–0.5 ms | 与 A2 同批 |
| A4 | `isDynamicFrame` 补“连续动画”条件（14 项中不含列车/云风场/TAA 抖动；全收敛后会冻结画面） | `MapView.ts:3187-3207` | 决定能否停帧 | **必须与 A1/A2/A5 同批** |
| A5 | 失败瓦片终态化 + `canGetTile` 查 bounds + 范围外返回终态高程 | `Tile.ts:814-816,898-905`、`BaseTileLoader.ts:70-85`、`DataSource.ts:707-709` | <0.5 ms + 让 A2 脏条件成立 | 需保留显式重试入口 |
| A6 | 小开销：`checkIfTilesChanged` 改增量 hash、`FrustumIntersection.compute` 复用对象、LRU `shrinkToCapacity` dirty 门控 | `MapView.ts:5653-5680`、`FrustumIntersection.ts:206-370` | 0.2–0.5（静止）/ ~1.4（移动）ms | 低风险，可独立先做 |
| A7 | 阴影静态缓存：key = 未抖动相机矩阵 + 光源 + 级联 splits + 投射器版本，未变则 `shadow.autoUpdate=false` 且不置 needsUpdate；投射器变更 invalidate；10Hz 兜底；相机移动强制每帧；另加 caster 列表缓存（`filterCasters` 不再每级联全树 traverse） | `CascadedShadowMapsNode.ts:273-302,375-419`、`AtmosphereSystem.ts:1362-1385` | **−4.7~5.3 ms/帧（静止）、drawCalls −~256** | 与 A2/A4 共用 cameraStationary（未抖动）；key 漏项会阴影脱节；当前主分支下“地形+大气+阴影”已回到 vsync 帽，实际收益需按主分支复测 |
| A8 | patch three：`static` 短路前移到 FULL 早退之前 + `needsRefresh` 区分 OBJECT 级 node；`renderId = info.render.frame` | `three.tsl.js:26944-26946,26989`、`three.webgpu.js:24313-24317` | ~2.5–3.5 ms/帧 | 高风险（锁定版本补丁），放最后、全量视觉回归 |

> 可选：`TileObjectsRenderer` 按材质 BatchedMesh 合批（`TileObjectsRenderer.ts:38-66`）——画面相同，但需适配 pick/uniform。

### B. GPU（不改画面，只消掉重复/无效计算）

| 编号 | 内容 | 改动点 | 收益 | 视觉影响 |
|---|---|---|---|---|
| B1 | 去背景天空球与空气透视**双算**：只留一路（去掉 `scene.backgroundNode`，保留 `environmentNode`；AerialPerspective 天空分支独占，`_inputNode` 不再用背景色） | `AtmosphereSystem.ts:1451-1477`、`AerialPerspectiveNode.ts:434-443` | ~100M fetch/帧量级 | **修正亮度双重叠加（现状本就偏亮）**——修正后才是正确画面，需确认 |
| B2 | 光柱 march 提前退出：整段在云底以下直接返回 0；按云层 shell 裁剪 | `cloudTsl.ts:509-535,1582-1594,1666-1678` | 光柱采样 ~40–70%（主分支已修 NaN/Inf，实际收益需复测） | 数学等价 |
| B3 | epipolar 光柱链缓存：太阳/相机/CSM/投射器不变时跳过 epipolar march（仍每帧采样/合成） | `ShadowLengthNode.ts:122-184` | 6 pass 的 march 部分 | 输入不变 → 输出一致；动态投射器需 invalidate |
| B4 | 镜头光晕按“太阳在画内”门控（复用 `isLightOnScreen`） | `ViewRenderManager.ts:2162-2173`、`LensFlareNode.ts` | 省整条 5–7 pass 链 | 太阳不在屏时贡献为 0 |
| B5 | 输入完全不变（相机 + 动作 + 时间）时复用上一帧 resolve（TAA / 云 resolve），不推进 jitter 相位 | `TemporalAntialiasNode.ts`、`CloudRenderNode.ts:1491-1493` | 静止时大量省 | 同输入 → 同输出；云风场在动时不成立 |
| B6 | 云 BSM 云影图按输入判据缓存（相机/太阳/时间相位/风相位一致时复用） | `CloudRenderNode.ts:1321-1341` | 视命中率（主分支已修 NaN/Inf，实际收益需复测） | 只在输入一致时复用 |

**明确排除（有可见画质/动效/分辨率变化，一律不做）**：降分辨率 / pixelRatio / 动态分辨率、降云质量档、
关阴影 / 关光晕 / 关空气透视 / 关云、降 AA 质量、限帧（maxFps）、冻结云风场动画、改 TAA 抖动精度等。
诊断实验确实测过这些能大幅拉高帧率数字，但都会让用户看见变化，不属于本方案。

## 四、实施顺序

```
CPU   A6（独立先做）
      A1 + A5 + A3  ──►  A2  ──►  A4        （A4 必须同批，否则画面冻结）
                          │
                          └──►  A7（与 A2/A4 共用静止判据）
GPU   B1 / B2 / B3 / B4 / B5 / B6（彼此独立，先 B1、B2）
最后  A8（three patch，全量回归）
```

## 五、验收（每项都要过）

- **画面一致**：同视角 / 同 sunTime / 静止场景优化前后逐帧截图对比（像素差或肉眼走查）；
  动态回归（拖动 / 缩放 / 主题切换 / 标注 / 列车动画 / 云风场）。
- **性能指标**：DevTools Performance 桶表、`renderer.info`（drawCalls / triangles）、GPU busy。
- **预期**：CPU 侧主线程 32.75 ms → 约 21–24 ms/帧（估算，需实测）；GPU 侧去掉双算 / 提前退出 / 缓存后 GPU 饱和缓解。
  当前主分支下最小复现页「全开 + 地形」已从旧版 36.57 提升到 46.81 fps（GPU 仍 96–99%），
  这项提升来自数值修复而非渲染负载减少，不能替代上述结构性优化。

## 六、基线备注

- 基线为 `feature/webgpu-support` HEAD `3c629f5` / `origin/main` `25c8f739`，当前主分支 vendor blob `e93d8743…`（map `7688f64…`）。
- 192.168.1.6 当前服务的 vendor 仍是另一快照（`bc27d0be…`，与主分支差 18 个源文件）：3 个云文件已含 NaN/Inf 修复，
  16 个仍是旧版（per-object velocity / Nanite 阴影快照 / `tileMeshDetailLevel` 等），
  2 个是 192.168.1.6 本地补丁（`ScreenProjector.camera` getter + `TextElementsRenderer` 标签布局复用）——应合回分支。
- GPU 时间探针只在 FSR 模式下轮询（`ViewRenderManager.ts:712`），TAA 下 `frameGpuMs=0`；
  `fsr.ratio` 在 TAA 下也不生效（`:1614`）。

## 七、实施记录（2026-12-21 ~ 12-22，分支 `feature/webgpu-support`）

### 7.1 测量口径

- 环境：无窗口的 headless Chrome 151 + 硬件 WebGPU（AMD Radeon 780M / RADV），画布 1920×1057、pixelRatio 1；
  真实时钟，沉降 5 s 后采样 5 s。对照组是改动前冻结的 dev 构建，同一浏览器内前后交错各两轮。
- 复现页 `@flywave/flywave-examples/src/perf-mapview-repro` 新增 `tilesetUrl`（可重复）与 `wind=0`；
  N 组合挂入真实场景的 3D Tiles（`/tiles/3dtiles/tileset.json`，`errorTarget=200`）。
- 教训：这台机器没有窗口管理器，Chrome 窗口一失去焦点 rAF 就被节流到 1 Hz，会得到“1.00 fps、GPU 空闲”的假数据；
  ZCode 内置浏览器没有 WebGPU 适配器。性能测量必须用无窗口模式。
- 绝对帧率随机器状态漂移 3–10%，只比较同一轮内的前后差值。
- 画面验收：无云配置下连续截 64 帧、按 TAA 抖动序号配对；同一份构建跑两次的噪声底为 1.2–1.6% 像素差 >2/255。
  有云时云的时间抖动使跨次运行无法逐位比较（噪声底约 9–10%）。

### 7.2 基线（改动前，冻结包，其中一轮）

| 组合 | fps | GPU busy | 主线程 ms/帧 | drawCalls |
|---|---:|---:|---:|---:|
| N0 地形 + 3D Tiles | 60（封顶） | 48% | 11.9–14.0 | 396 |
| N1 地形 + 3D Tiles + 大气 + 阴影 | 43–47 | 70% | 22.2–22.8 | 432 |
| N2 全开 + 地形 + 3D Tiles | 38–44 | 92–94% | 23.0–25.1 | 436 |
| C7 地形 + 大气 + 阴影 | 56.7–59.6 | 87% | 16.6–17.9 | 333 |
| C8 全开 + 地形（无 3D Tiles） | 45–48 | 97% | 20.6–22.0 | 337 |

N1 的 GPU 只用了 70%，瓶颈在主线程；3D Tiles 每帧 `update()` 单独占约 5.5 ms/帧（N0 减 C3）。

### 7.3 已落地（3 项，均通过验收）

| 项 | 文件 | 做法 | 实测（三轮独立验证） |
|---|---|---|---|
| ① 3D Tiles 每帧跳过 | `flywave-3dtile-datasource/src/TilesRenderer.ts` | WillRender 回调里重锚定与 `update` 事件照常每帧执行；仅当签名（相机矩阵、分辨率、在途加载、内容版本、配置项）变化时才调用 `update()` | N1 **+9.5 ~ +10.6 fps**，主线程 −4.1 ~ −4.5 ms/帧；N2 +4.9 ~ +6.2 fps |
| ③ 地形网格脏标记 | `flywave-terrain-datasource/src/dem-terrain/TerrainLayerMesh.ts` | 约 300 个地形网格的逐网格均匀量写入改为输入（写入版本、投影因子、tile 中心）变化时才执行；高程淡入淡出期间始终写入 | 与 ① 合计使 N0 主线程 −4.5 ~ −6.7 ms/帧 |
| ④ 瓦片链纯函数优化 | `EllipsoidProjection.ts`、`FrustumIntersection.ts`、`VisibleTileSet.ts` | 去掉逐点 `Vector3` 分配、每帧新建的集合与工作数组；数据源缓存 key 记忆化；不改算法与遍历顺序 | C3 −0.2 ~ −0.4 ms/帧，C7 −0.5 ~ −1.0 ms/帧 |

- 归因：N1 的提升里 3D Tiles 跳过单独约 9 fps。
- 验收：无云配置画面差异不大于噪声底；相机运动的 59–64 帧里 3D Tiles 更新逐帧执行，停稳后恢复跳过；
  缩放往返后 drawCalls / 三角形偏差 <0.3%；9 个组合的 drawCalls、三角形、纹理数、程序数与改动前完全相等。
- 行为差异（不涉及画面）：`update-before` / `update-after` 事件在被跳过的帧不再派发（仓库内无监听者）；
  新增 `TilesRenderer.invalidate()`、`TilesRenderer.getUpdateSkipStats()`、`TerrainLayerMesh.writeStats`。
- 未做：类型检查（dev 构建是 transpileOnly，规则不允许 Agent 主动编译）。

### 7.4 撤回（2 项，代码已还原成基线原文）

- **A7 阴影静态缓存**：实现后未生效（计数器显示跳过，阴影 draw calls 不变），
  且只遍历引擎每帧重建的场景根，直接挂在场景上的运动投射物不会触发重画（阴影会停在原地）。
  重做条件：从实际渲染的 scene 遍历投射物；查明 `needsUpdate=false` 时仍重画的原因；
  3D Tiles 批次材质（带 `positionNode`）会被判为动态，真实场景的投影物若以它们为主则无收益。
- **B2 云光柱 march 提前退出**：构造上逐位等价，但实测无可测收益（0.1–0.5 fps，在噪声内）。

### 7.5 对 §三 的实测修正

- **B4 否决**：镜头光晕不是按太阳位置生成的，而是对画面全部高亮像素做阈值 + ghost + glare，太阳不在画内贡献也不为 0。
- **B1 否决**：天空背景球实测约 0.2 ms/帧。
- **B3 否决**：epipolar 链实测 <0.6 ms/帧（在噪声内，远低于上游文档的 4–6 ms），且它读取带抖动的场景深度。
- **A1 / A2 改为 ①**：3DTiles 自环只是每帧置一个布尔，本身无开销；整体跳过 `updateRenderList` 会卡住地形流送，
  所以只跳过 3D Tiles 的 `update()`。A3（仓库里没有该类）、A4 随之不需要。
- **B5 / B6 否决**：风吹与列车运动使输入每帧都变，缓存永不命中。
- **云影图降频更新**：否决，相机运动时云影会滞后于地面。
- **A8（three 补丁）未做**，见 7.6。

GPU 消融实测（运行时逐个关掉，pixelRatio 1.5，N2 类场景，ms/帧）：
云光柱 march 4.2、云主 raymarch 2.4、云影图 2.0、镜头光晕 1.4、云 resolve 1.2、阴影图 + epipolar 链合计 2.2、
天空背景 0.2、自动曝光 ≈0。云相关四项合计约 9.8 ms，是有云场景 GPU 饱和的主因。

### 7.6 剩余瓶颈与第二阶段候选

- 有云场景受 GPU 限制，不改画面的优化到不了 60 fps（N2 优化后约 44–46 fps）。
- 均匀量组重打包约 2.8–3.3 ms/帧（three 的 `updateGroup` / `byteLength`），需要给 three 打运行时补丁（记忆化 `byteLength`）。
  **2026-12-22 纠正**：这是六项自耗时之和，记忆化只能拿回 0.25–0.4 ms/帧，暂不做，见 7.7。
- 瓦片可见性链仍有 1.2–2.5 ms/帧：`VisibleTileSet.ts` 的 `getKey`（0.2）、`get mapView`（0.2）、
  `computeBoundsInTangentSpace`（0.3）、`getTileKeyEntry`（0.27）；做结果缓存需要完整的输入键，风险中等。
- A7 重做（见 7.4）、A5 失败瓦片退避重试（未量化）、缺陷 11（面板切换 AA 导致 device lost，修复很小）。
- 待核实：真实场景约 256 个阴影 draw call 的来源，它决定 A7 是否值得重做。

### 7.7 第二轮（2026-12-22）：候选核实，落地 1 项

**对候选的核实（以源码与实测为准）**

| 候选 | 来源 | 结论 | 依据 |
|---|---|---|---|
| E1 镜头光晕合成折叠 | UE 对照调研 | 无此 pass，收益 0 | `LensFlareNode.setup` 返回的是表达式 `input + bloom + glare + features`，由下游 TAA 的 Input pass 顺带求值；等价折叠早已在 bloom 链落地（`BloomNode.updateBefore` 的注释） |
| F1 光晕与 bloom 共享降采样源 | 同上 | 否决 | 源色时机（光晕之前 / 之后）、降采样核、阈值、输出编码四项全不同 |
| C1 云影图半分辨率追踪 | 同上 | 不可行 | UE 只在开启时域时才用半分辨率（追踪 256²、时域 512²、4 帧棋盘补回），是用时间换空间，与「每帧更新、零延迟」冲突；本引擎已有 texel snap，强制 256² 会可见粗化 |
| C1 替代项「冗余步进裁剪」 | 设计稿 | 不采纳 | 现有代码已按云壳穿越长度定步长，没有可裁的 |
| C2① 主画面单次采样 | 同上 | 否决 | 会抹掉云隙光柱 |
| C2③ froxel 体 | 同上 | 暂缓 | 工程量大，角度分辨率比现状粗 4–8 倍 |
| A8 均匀量组记忆化 | 7.6 | 暂不做 | 2.8–3.3 ms 是六项自耗时之和；C8 的 profile 里 `byteLength` 0.40 ms/帧、`updateGroup` 1.18 ms/帧，记忆化只能拿回 0.25–0.4 ms；上游 master 也未修 |
| M4 逐位等价物化 | M3 审计 | 实测无收益，已回退 | 见下 |

**M3 WGSL 审计的事实**（抓取实际生成的 181 个着色器模块）：TSL 不做公共子表达式消除，同一表达式在每个使用点重新内联
（云影图步进里同一个 `dot`、同一个 `clamp` 各被内联 4 次）；四个热循环都没有被编译器完全展开。
每步指令数（WGSL 文本运算符）：云影图步进 240、云主 raymarch 1350、云光柱步进 379，云 resolve 231/像素。由此导出 M2 与 M4。

**已落地：M2 云光柱步进的每步代数提升**

文件：`@flywave/flywave-atmosphere/src/clouds/cloudTsl.ts`（+131 / −88），本轮唯一改动的文件。
做法：`createMarchShadowLength` 里采样位置沿视线是 rayDistance 的低阶多项式，世界坐标、视空间深度、裁剪坐标、球面求交的系数
改为每像素算一次，循环内只做级联选择和一次云影图采样；级联选择用带物化的副本 `createSelectShadowCascadeHoisted`；
删除只为旧实现服务的 `createSampleShadowOpticalDepthSingle`。累加式、提前退出、采样公式与原实现逐字相同。

性能（最终树对改动前的冻结镜像，同一 Chrome 内交替加载、每轮对调顺序，每配置 8 窗口）：

| 配置 | 改动前 fps | 改动后 fps | 差值 | 折合 ms/帧 |
|---|---:|---:|---:|---:|
| N2 pixelRatio 1 | 40.96 | 43.52 | +2.56 | −1.4 |
| C8 pixelRatio 1 | 41.86 | 44.37 | +2.52 | −1.4 |
| N2 pixelRatio 1.5 | 20.34 | 21.02 | +0.68 | −1.6 |
| C8 pixelRatio 1.5 | 20.65 | 21.32 | +0.67 | −1.5 |
| N1、C7（对照，不跑这段步进） | 59.80 / 59.95 | 59.56 / 59.98 | −0.24 / +0.03（范围跨 0） | — |

另一口径独立复现（带开关的构建，同一页面内切开关）：N2@1 +2.04、C8@1 +2.43、N2@1.5 +0.95、C8@1.5 +0.96。
主线程 ms/帧同步降 1.3–1.6。

画面（同一页面内切开关，模式 1 对模式 0，斜杠后为「模式 0 第二次对第一次」的同模式噪声底）：

| 机位 | 收敛图平均差 /255 | 时间标准差比 | 步进输出相对差 RMS |
|---|---|---|---|
| 默认，太阳高度角 52.9° | 0.105 / 0.100 | 0.998 | 0.075% / 0.044% |
| 迎太阳，52.9° | 0.043 / 0.088 | 1.000 | 0.094% / 0.029% |
| 高空俯视 20 km（云顶 8 km） | 0.085 / 0.154 | 1.005 | 配对噪声主导 |
| 默认，5° | 0.130 / 0.287 | 1.005 | 1.73% / 0.42% |
| 迎太阳，5° | 0.115 / 0.148 | 1.004 | 2.39% / 0.33% |
| 默认，1° | 0.404 / 0.420 | 1.010 | 4.22% / 2.48% |
| 迎太阳，1° | 0.244 / 0.159 | 0.989 | 3.89% / 2.86% |
| clouds-off（默认机位） | 像素差 >2/255 占 1.37%（噪声底 1.54%） | — | 不经过该代码 |

- 七个有云机位里六个与同模式噪声底无法区分；没有任何机位的时间噪声变大（比值 0.989–1.010）。
- 唯一测得出的差别在太阳高度角 1°、正对太阳的极端机位：收敛图平均差 0.24/255（噪声底 0.16），2.4% 的像素差 >1/255，
  集中在近地平线的云影。太阳压低时球面求交的相对差被放大（设计阶段已预判），逐 texel RMS 升到 2–4%，但传到画面不到一级。
- 步进输出不是逐位一致：世界坐标改在局部系求值，去掉了旧实现在 ECEF（约 6.4e6 m，f32 ULP 0.5 m）里逐步物化位置的量化。
  采样位置差 ≤0.5 m，是最细级联 texel 的 ≤2.5%、起步抖动（≥50 m）的 ≤1%。

**撤回：M4 逐位等价物化**：给云影图步进等着色器里的复用点加 `.toVar()` / `.toConst()`（只改 `cloudTsl.ts`，+12 / −12，算术不变）。
冒烟通过，但三个配置的性能差值范围都跨 0（N2@1.5 −0.02、C8@1.5 −0.09、N2@1 −0.5 fps），与漂移同量级。
结论：WGSL 文本里的重复是事实，但 GPU 后端编译器已经自己消掉了，这条不需要开采。代码已还原。

**本轮的教训**

- 收尾清理时把 `createMarchShadowLength(u)`（工厂函数，返回 `Fn`）直接当 `Fn` 在调用点调用，`Fn` 从未执行，
  shadowLength 全零、云隙光柱消失，却测出 +6.2 fps 的假收益。最终认证靠回读中间纹理才抓到。
  验收必须先确认「效果还在」，再看帧率。
- 两次独立加载之间不存在确定性窗口（同构建两次加载，云影图集只有 80–86% 字节一致），跨加载的像素对比只能给统计上界；
  判定画面差异要用同一页面内切开关。
- 交错测量必须每轮对调顺序：固定让某个构建排第一，会带来约 1 fps 的位置偏差。
- dev server 的 HTML importmap 指向 CDN，不稳定；改用静态镜像 + 本地 vendor。
- 有窗口的 Chrome 开着大屏页会抢 GPU（空闲 GPU busy 39%），测量前先看空闲值。
- 有一轮认证的截图 URL 实际没有带 `wind=0`（脚本参数写反），那一轮的跨加载画面数字全部作废，以 7.7 的同页口径为准。

**剩余候选（都是近似或工程量大，未做）**

- M1：`perspectiveStepScale`（1.01）、`maxShadowLengthIterationCount`（500）、云影图步数都是 uniform，不改代码就能扫出画质-耗时曲线；
  这是改数值积分的精度，需要认可「有界近似」才做。
- C2②：光柱步进从 1/16 降到 1/32 或 1/64 再做深度引导上采样，预估省 2.7–3.5 ms，光柱细丝会被抹平。
- A8（0.25–0.4 ms/帧）；three 均匀量组更深的补丁需要 dirty 跟踪，风险高。
