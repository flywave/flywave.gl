# Nanite 阴影调试交接（2026-12-19 更新）

> 状态：两个阴影缺陷已定位并修复，复现页实测恢复。**待用户肉眼验收**；未跑 karma / tsc；未在其它 Nanite 页面做回归。
>
> - 缺陷一（单墙无影）：见下文「根因」。
> - 缺陷二（完整楼整块 nanite 阴影偏大）：硬件阴影段幽灵三角形，见文末「续：完整模型」。

## 结论（一句话）

`main-wall.nanite` 无影的根因在 `@flywave/flywave-mapview/src/composing/nanite/NaniteCutPipeline.ts`：割管线 reset 内核与派发侧的"每行线程步长"不一致（本例内核 64、派发 8），每帧只清了每个实例第 0 行的簇状态，其余行残留上一帧状态被种子内核跳过。结果是一个 Nanite 实例每帧只在"CPU 剔除收下它的第一个级联"里被画。已把派发侧步长改为与内核同源（新增私有方法 `resetNodeFloor`），复现页基线差分 0 → 1180，与 GLB 参照（1192）一致。

## 环境

- 仓库：`/Users/wh/github/flywave.gl`（禁 git；改源码前先在 `/private/var/tmp` 留逐字节快照）
- 测试页源码：`@flywave/flywave-examples/src/nanite-yard-repro/index.ts`
- dev server：webpack on `http://127.0.0.1:8082`，页面 `http://127.0.0.1:8082/nanite-yard-repro.html`
  - HMR 瞬时；引擎源码改动后同样自动重建。
- 资产静态服务：nginx on port 80，`http://127.0.0.1/植被/` → `/Users/wh/data/植被/`
- 实验存档（帧、diff、脚本）：`/private/var/tmp/nanite-shadow-exp/`
- 修复前快照：`/private/var/tmp/nanite-shadow-reset-snap-20261219-010430/`（`NaniteCutPipeline.ts` + `SHA256SUM.txt`，sha256 `db845520…`；修复后 `efc6c446…`）

## 资产

- 源模型 `/Users/wh/data/植被/complex.glb`，拆出 `Main_Shell_Walls`：
  - `main-wall.glb`：20 三角、36 顶点、2 材质（`panel_grey` 4 三角、`panel_inner` 16 三角），均 doubleSided；**最短边 0.3 m（墙厚）**，包围盒 32.8 × 22.3 × 17.4，没有任何 0.22 m 量级的长度。
  - `main-wall.nanite`：1 簇、2 材质、`clusterEdgeLen` = 32.8 m、LODError = 0。
- 对照 `box-rect.nanite`：6×3×8 长方体，单材质，在 nanite-test 台架阴影正常（簇多或视图少的资产不触发本缺陷）。

## 根因

位置：`NaniteCutPipeline.ts`

- reset 内核（`buildResetKernel`，约 3859–3870 行）按每行 `perNode = max(簇数, perFloor)` 划分线程区间，`perFloor = max(材质数 + 6, 组数 × max(3, 8))`。本例 4 级联 × 2 材质 = 8 组，perFloor = 64。
- 派发侧（约 4715–4719 行）原来用 `per = max(簇数, 材质数 + 6)` = 8 算线程数。行数 × 8 ≤ 64 时 `idx / 64` 恒为 0，只清了第 0 行的簇状态掩码。
- 种子内核（约 4373–4377 行）以 `atomicMax(mask, visited)` 的旧值 `== 0` 作为认领条件；第 1 行起残留上一帧的 `drawn`/`inCut`，直接不入候选队列。掩码唯一的清零途径就是这个 reset，没有帧代际标记。
- 主视图与阴影视图各用独立的割管线，残留来自之前几帧的阴影割，与主视图无关。

触发条件：簇数很少的小资产 + 多视图割（行数 × max(簇数, 材质数 + 6) ≤ max(簇数, 组数 × 8)）。

表现（楼在主相机深度约 207–214 m 处）：

| 相机离地高度 | 第一个收下楼的级联 | 楼周围地面所在级联 | 结果 |
|---|---|---|---|
| 低（alt 2–200 m） | 级联 1 | 级联 2 | 只有更近处地面有影（差分约 368） |
| 中（alt 300–392 m） | 级联 1 | 级联 1 | 完整（约 1175–1180） |
| 高（基线 alt 409.25） | 级联 0 | 级联 1 | 全无 |

级联盒子随相机离地高度缩放、随平移移动，这就是"拉近拉远影子没了、移动一下相机又出来"。GLB 走 three 原生阴影，每个级联都画投射物，所以一直有影。

## 证据链（判据：同页同次 shadows=1/0 逐像素差分，320×180 页内回读，统计 |diff|>20 像素数）

- 海拔扫描 15 个点：≤392 m 有影、≥393 m 无影；只改经纬度不翻转。
- 只覆盖级联分裂比例改第 2 级联切片近端 d0：133.64 有影（1178）、133.65 无影（0）。阈值对应"级联 0 的光空间盒子是否碰到楼"。
- 包 `shadowViewCulls`：alt 392 强制进所有级联 1177 → 0；基线只把实例从级联 0 剔除 0 → 1181。
- 回读 `hwDrawArgs`（8 组 = 视图 × 材质）：有影时只有级联 1 的两组 instanceCount = 1；强制进 4 个级联时 8 组全 0。
- 回读原始缓冲：`counter` 每帧只体现第 0 行的发射；`visible` 缓冲两状态逐位相同（陈旧记录，分箱只读当帧计数）；`mask` 后续行恒为 4。
- **因果验证**：每帧在 `prepareViews` 入口把 `mask` 清零 → 基线 0 → 1179、强制状态 0 → 1177；只清行 1–3 结果相同；撤销后回到无影。步长实测：内核侧 64，派发侧 8。

## 修复

只动 `NaniteCutPipeline.ts`：新增私有方法 `resetNodeFloor(materialCount)`，内核构建处与派发处都用它；派发处 `per = max(n, this.resetNodeFloor(M))`。内核语义未改。`binGroupCount`、材质数、视图数都是构造函数里只赋值一次的只读字段且早于内核构建，两侧取值必然相等。

修复后实测：

| 项 | 修复前 | 修复后 | 级联 0/1/2/3 绘制实例数 |
|---|---|---|---|
| 基线 alt 409.25 | 0 | 1180 | 1 / 1 / 1 / 1 |
| alt 392 | 1177 | 1177 | 0 / 1 / 1 / 1 |
| alt 2 | 368 | 1191 | 0 / 1 / 1 / 1 |
| alt 392 + 强制进所有级联 | 0 | 1178 | — |
| GLB 参照（基线） | 1191 | 1192 | — |
| distance 400 / 150 | — | 289 / 2900（GLB 293 / 2919） | — |

主视图无回归：阴影关闭时修复前后帧差分 mean 0.5、max 3。基线保持 60 帧稳定在 1180。会话内页面报错 0 条。

## 旧版本文档里作废或需更正的结论

1. "同一资产在 nanite-test 台架有影"没有证据：台架只验证过 `box-rect.nanite`，`main-wall.nanite` 没在台架测成（页面 evaluate 超时冻结）。
2. "关闭 occlusion 无变化 ⇒ 不是遮挡剔除"实验本身无效：`theme.nanite.occlusion=false` 只关主视图遮挡，阴影视图侧的两遍遮挡照跑。后来用运行时强制关闭阴影视图侧遮挡也不翻转，遮挡确实不是根因。
3. "`hardwareRasterEdgePx=0` = 强制纯软件"不对：0 → 阈值取 64。
4. "depthNode 改成常数 0.5 仍无影 ⇒ 写出三角没被画"不成立：阴影图是反转深度（清空值 0，近处趋近 1），写出三角的 colorNode 里有 `Discard(depthInt == 0)`，常数 0.5 对近处地面不产生阴影。实测写出三角每个级联每帧都被画。
5. `shadowStats` 的 v/i 计数在 three 的 project 之前自增，不能证明实例被画。
6. `shadowLodBias` 两页相同（都是 1），不是差异。
7. `DumpShadow` 读数不可信（保留原结论）。
8. 同一机位在不同批次可能结果不同（alt 393 的 d0 离阈值只有 0.01 m，且状态依赖页面历史）：一律同页同次 A/B。

## 本轮沉淀的调试手法

- 取帧：页内 rAF + drawImage 缩到 320×180 → toDataURL 回读，不用 screenshot；单次 evaluate 只做一件事，大了会超时 32s 并冻帧。
- 阴影管线测试回读：`renderer.getArrayBufferAsync(attr)`；`backend.getShadowPipeline(asset, 0, csmShadowLights).readbackForTest(r)`。`hwDrawArgs` 每组 8 个 u32，前 4 个是 `[vertexCount, instanceCount, firstVertex, firstInstance]`，组号 = 视图 × 材质数 + 材质。
- 运行时包 `shadowViewCulls`（按 viewProjection 与各灯 `shadow.camera` 矩阵逐元素比对识别级联）、`csm.customSplitsCallback`（只改 d0）、`GpuCutPipeline.prototype.prepareViews`（清 `mask` 做因果验证）。`backend.get(attr)` 返回的是包装对象，`queue.writeBuffer` 要传 `.buffer`。
- 看结构：把存档帧按行拼网格再配 on/off 差分图，能直接看出"部分阴影"是按级联边界切的。
- 排除项（都做过运行时 A/B）：遮挡、LOD bias、合并/旧逐视图路径、硬件/软件路由、texel、normalBias、CSM caster 过滤、lightMargin、far、经纬度。

## 续：完整模型（2026-12-19）

页面新增（`index.ts`，各次改动前快照在 `/private/var/tmp/nanite-yard-*-snap-*`）：
- 左上角「模型」下拉：单墙 / 单墙单面 / 完整楼（整块 nanite）/ 完整楼（分件 nanite）/ 长方体 / 树 tree 与 tree-1…7；机位按包围球自动取景，地面按最大边放大。
- 完整楼两种模式：「整块」= `complex.nanite`（1 实例）；「分件」= `complex.glb` 拆成 38 个零件各自构建的 nanite（38 实例），资产在 `/Users/wh/data/植被/complex-parts/`，清单 `parts.json`。
- 分件模式有零件复选表单，GLB 侧按 `glbBox.children`（顶层节点 Group）顺序对应，显隐设在 Group 上。
- 分件页要串行加载 38 个容器（加载器每帧放行一个），标签页不出帧时会卡在加载阶段，`window.__boxShadow` 不会出现。

### 逐件对照结论（640×360，同页同次 A/B）
- 主视图形状：整块 vs 分件轮廓 IoU 0.9905；分件各件 vs GLB 重合度低的件（frame_white / concrete / column）近景形状一致，差在细线粗细与红/灰对比度，属量测口径。真正不显示的只有 `Merged_glass_canopy`（alphaMode=BLEND，alpha 0.38）：引擎里 BLEND 材质不走软件光栅也不建着色段，割回读 drawnClusters=1 但画面 0 像素。
- 阴影（逐件，分件）：只有 4 件明显不对——`Merged_frame_white`（GLB 94 / nanite 732）、`Merged_steel_galv`（810 / 5616）、`Merged_pilaster`（IoU 0.705）、`Drum_LouverBack`（0.874）。
- 阴影 LOD 偏置 `mapView.naniteSystem.shadowLodBias`（默认 1，`shadowErrorTargetPx = 误差像素 × 2^bias`）：`frame_white` 在 bias ≤ 0 时恢复，是 LOD 造成的；整块多出的阴影与它无关（bias −3/−6 结果不变）。

### 缺陷二：硬件阴影段幽灵三角形（已修复）
- 机制：硬件路由段每个分箱条目固定画 `HW_VERTS_PER_CLUSTER = 128×3 = 384` 个顶点（`NaniteCutPipeline.ts` 约 4205–4208），顶点着色器用 `triValid = localTriIndex < rangeNum` 标出材质区间之外的 padding 顶点（`NaniteRenderer.ts` 约 1451–1454）。主视图 `positionNode = select(triValid, worldPosFinal, vec3(0.0))`（约 1535）把无效三角形退化掉；**阴影段的 `castShadowPositionNode` / `depthNode` 没有门控**（约 1557–1579），而 three 阴影 pass 用 `castShadowPositionNode` 顶替 `positionNode`（`Renderer.js` 约 3750–3764），于是越界读到的顶点被画进阴影图。
- 为什么整块才明显：整块按材质跨零件聚合，簇被切成大量短区间（4 / 2 / 84 个三角形等），越界读取频繁；分件区间更满。与 LOD、路由、几何、量化无关（这些都做过对照）。
- 修复：`castShadowPositionNode = select(triValid, select(depthClamp, clampedWorld, worldPos), vec3(0.0))`；`depthNode = select(triValid, select(depthClamp, clamp(deviceZ,0,1), deviceZ), float(0))`。快照 `/private/var/tmp/nanite-ghosttri-snap-1797626145949378000/`。后遍阴影段与普通阴影段共用同一构建函数，一并生效。
- 实测（整块页默认机位，320×180）：Nanite 阴影 4197 / GLB 4375 / 整块多出 **5**（修复前 1295）/ GLB 多出 183 / IoU **0.957**（修复前 0.741），与分件水平（53 / 0.937）一致。主视图无回归：阴影关闭时与修复前帧差分 mean 0.012、max 5。
- 未取得（自动化标签页不出帧，页内任务超时）：修复后分件页逐件 #20/#34/#27/#26 的影子、单墙页回归、整块各距离与 60 帧稳定性。

### 遗留
- BLEND 半透明材质在 Nanite 不显示（玻璃雨棚、`sign_red`），需要产品方向：回退到普通网格渲染，还是按遮罩/不透明近似。
- 阴影 LOD 偏置默认 1 会让细杆类零件（`frame_white` 等）在默认距离投出偏粗的影子；bias 0 恢复。是否改默认值待用户决定。
- 用户肉眼验收两个修复；karma 单测与 tsc；其它 Nanite 页面回归。

## 更早的遗留与未验证

- 用户肉眼验收；karma 单测与 tsc；其它 Nanite 页面回归（nanite-test 台架页面在自动化里会冻结，没测成）。
- `visible` 缓冲每帧不清零，陈旧记录无害（分箱只读当帧计数），但回读时容易误判。
- 历史 `viewId = [1, 1, 1, 3]` 的实例表内容来源未核实。
- 级联 3 的硬件组 instanceCount 恒为 0 属正常：簇投影小于 32 px，走软件光栅。
- 用户真实场景如果走 VSM 阴影路径，是另一套未移植的机制，不在本修复范围内。
