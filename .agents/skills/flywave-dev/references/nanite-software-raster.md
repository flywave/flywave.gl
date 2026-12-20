# Nanite 软光栅（software rasterizer）——已验证的设计不变量与坑

运行时在 `@flywave/flywave-mapview/src/composing/nanite/`（`NaniteSoftwareRaster.ts`
光栅内核 + resolve，`NaniteCutPipeline.ts` GPU 割，`NaniteMaterialFactory.ts` 材质工厂）；
离线构建链在 `@flywave/flywave-nanite-tools`。参照物是 UE 5.8.4 源码
（`Engine/Shaders/Private/Nanite/` 与 `Private/Barycentrics.ush`），移植时以它为准，
不要凭记忆。标定页：`flywave-examples/src/nanite-test`（`?sw=1` 软光栅、`?solo=1`
钉死机位、`?src=1` 源 GLB 对照、`?viz=flat|uv|mip|tex|norm` resolve 探针）。

> **2026-12-05 起以文末「UE 数据流移植落地（2026-12-05）」一节为准**：光栅内核、簇内顶点
> 缓存、逐簇路由 + 分箱、GPU 清屏、资产硬前提、CPU 镜像割都已按 UE 5.8.4 重做；本文前面
> 各节里与之冲突的"不变量"已就地标注作废。

`rasterizer="software"` 现在是**混合光栅**：最长投影边超过 `hardwareRasterEdgePx`
（缺省 32px）或碰近裁剪面的三角形交给硬件（硬件路由段，批处理材质直接画进主 pass），
其余进软件光栅 + resolve。`hardwareRasterEdgePx ≤ 0` = 关闭阈值判据（映射为 +∞），
但软件光栅仍守住 UE `SetupTriangle` 的 64px 有效域：投影最长边 >63px 的簇仍走硬件
（`NaniteCullingRules.effectiveMinPixelsPerEdgeHW`）。UE 默认 32px 时这条边界天然成立，
源码里没有独立判据；把 `r.Nanite.MinPixelsPerEdgeHW` 调到超域（+∞）在 UE 才会裁 >64px
三角形，本仓不再允许进入那个状态。

## 验收口径（2026-12-03 定案）

- **对照方法**：把源 GLB 克隆挪到 nanite 实例同一位置、同一机位 A/B 截图，逐像素统计
  共同像素的 RGB 与相位相关位移。卡车 13 m：几何位移 dx=dy=0，共同像素平均 RGB
  差 <0.3/通道，平均 |diff| 9.7（RGB 和）。像素级对不上时先做这一步，不要凭观感下结论。
- **视觉相同的两个陷阱**：细栏杆在 30 m 外本来就有走样，源 GLB 也一样；"干净的灰色
  平板货台"是旧资产 Y/Z 互换（车侧躺）的假象。先确认资产包围盒与源 GLB 原始数据算出
  的一致，再比对渲染。
- **改光栅覆盖逻辑的验收 = 像素写入数对账**：`raster.scratchAttr` 槽 4 是深度遍实际
  写入的像素数；在页面里用 CPU 按同一公式逐像素判定（回读 counter/compact，投影后
  包围盒逐像素 `min(e_i·invArea) >= 0`）算参考值，二者必须相等（±1 浮点舍入）。
  只看截图看不出漏掉 10% 像素的条带；这个对账在 2026-12-04 连抓三个 bug。
- **帧时间怎么量才可信**：rAF 间隔只说明主线程没卡；要同时包住 `MapView.render`
  数每帧调用次数、用 `queue.onSubmittedWorkDone()` 估 GPU 完成、并用"跳过某类
  compute 派发"的消融（包 `frame.renderer.compute`）把成本归到具体内核。两个标签页
  同时渲染时 GPU 完成时间互相污染，只信 rAF 间隔与消融差值。
- **观感问题必须近景实拍，远距离像素统计不算数**（用户 2026-12-04 当场否决 194m
  的对比："这么远距离对比能看出问题？"）：怀疑某处显示不对，把相机拉到几米内，同
  机位（或对源 GLB 用**相同的相对机位**：相机相对树根的偏移与朝向不变）抓 硬件 /
  纯软件 / 源 GLB（`?src=1`）三张，出放大条带自己先看。194m 处整棵树才 110px，
  树皮质感这类问题根本看不见。先看图再谈统计。
- **外观对不上时先分"选了不同的面"还是"同一面着色不同"**：回读两路的场景深度，逐像素
  判定是否同一表面（线性深度差 ≤0.25m），把颜色差按类别拆开统计。深度一半像素不同
  说明帧本身不确定（抖动/相机在动），先让帧确定再比。
- **归因用运行时二分，不改源码**：两条路径的材质都在场景树里（硬件批处理段网格的
  材质名 = 源材质名如 `MI_EuropeanHornbeam_TwoSided`，resolve 材质名
  `nanite-resolve-<m>`；`NaniteRenderer.m_batchedMaterials` 是 WeakMap 不可迭代）。
  对两路同时把槽位钉成常数（`roughnessNode/metalnessNode`、`normalNode`、
  `envNode = vec3(0.5)`、`colorNode = vec4(0.5,…, 原 colorNode.a)`），看哪一项让偏差
  归零；全钉归零说明差在输入，全钉仍差说明是对象级上下文（灯光/位置/矩阵）。
  硬件材质的 `colorNode.aNode` 是贴图节点（`.uvNode/.value` 可取），可在运行时改成
  `.level(解析级)` 做"硬件显式 mip"对照。

## 光栅内核（UE `RasterizeTri` / `TNaniteWritePixel`）

- ~~**覆盖 = 像素中心采样**：`min(b0, b1, b2) >= 0`（三条半平面同号于 area）。~~ **作废
  （2026-12-05）**：内核现按 UE `SetupTriangle`（1/256 像素定点边函数 + 左上填充约定 +
  `MaxPixel = MinPixel + 63` 钳位）/ `RasterizeTri_Rect` / `RasterizeTri_Scanline` 原样移植，
  见文末。仍成立的教训：不要改成保守覆盖（公共边像素被两侧争抢 → 属性跳变暗线栅格）。
- **重心配对**：`edgeFunction(a, b, p)` 是边 (a→b) 的边函数 = **顶点 b 之后那个顶点**
  （即对边）的重心系数 ×area。分量 i 用对边 (i+1, i+2)：`b0 = edge(s1,s2,p)/area`，
  `b1 = edge(s2,s0,p)/area`，`b2 = edge(s0,s1,p)/area`。配错 = 三角形内深度/UV/法线
  整体旋转一份（UE `Barycentrics.ush`）。
- **不 clamp、不切质心**：中心采样下像素中心恒在三角形内，三系数天然 ∈ [0,1]。
- **深度** = 屏幕重心系数对 NDC z 的线性插值（NDC z 已是屏幕线性量，不做透视校正）。
  reversed 深度缓冲下直出，不翻转。
- **背面剔除**（单面材质）：正面 = NDC 逆时针 = y 向下屏幕坐标的 `area < 0`。源资产
  里"内翻"的平板（几何法线净朝下）单面模式下被剔是正确行为（硬件 FrontSide 同样剔）。
- **双面法线翻转在 resolve**（UE `GetNaniteTwoSidedSign`）：`sign = area < 0 ? 1 : -1`，
  等价于硬件的 `gl_FrontFacing`。全屏三角形没有面向信息，不翻就是背光面发暗。
- MASK 材质在光栅阶段逐像素 alpha 剪枝（不过阈值不参与深度竞争）；BLEND 不进可见性
  缓冲，走硬件透明回退段。
- ~~近平面：三顶点 w 都要大于近平面……纯软件模式才丢弃~~ **作废（2026-12-05）**：光栅器
  里不再有近面门控（UE 没有）。碰近/远裁剪面的簇在**剔除阶段**按 `bUseHWRaster |= Cull.bNeedsClipping`
  路由到硬件段（`GpuCutPipeline.emit`），纯软件模式（阈值 ≤0 = `MinPixelsPerEdgeHW` +∞）
  下这类簇不画。
- **可见性缓冲的半区布局两种模式必须一致**（2026-12-04 修）：非融合 = depth/payload
  各 `2N` u32（parity 选前/后半区）；融合（`atomic-vec2u-min-max`）的 packed 缓冲
  曾只开 `2N`（单缓冲），但光栅写入（`packedAtomic.element(parity·N + i)`）、resolve
  读取（`(parity·N + i)·2`）、`flipAndClear`（区间 `[parity·2N, +2N]`）全按半区索引
  → 第一次翻转（parity=1）区间越出数组。现为 `4N` u32 / `storage(…, "uvec2", 2N)`。
  **症状**：页面一打开就抛
  `OperationError: Failed to execute 'writeBuffer' on 'GPUQueue': Number of bytes to
  write is too large`（栈在 three `WebGPUAttributeUtils.updateAttribute`）。
  **这条报错与分辨率无关**：Chromium `GPUQueue::WriteBufferImpl` 的判定是
  `data_element_count > (data.size() − data_byte_offset) / bytes_per_element`
  ——请求写入量超过**源数组剩余长度**，不是任何绝对上限。看到它就去查
  `addUpdateRange(start, count)` 的 `start + count` 是否越出 `attribute.array.length`。
  本机 macOS/Metal 走 `fallback32`，融合分支在支持该特性的浏览器上才首帧触发——
  改可见性缓冲布局时必须把两种模式分别过一遍这笔账（见上例的区间核算）。
  显存：两种模式都是 16B/像素（1280×720 ≈ 14.7MB，6K 满屏 ≈ 326MB）。

## resolve（全屏三角形 + 工厂材质克隆）

- **材质必须是节点材质**（`MeshStandardNodeMaterial` / `FlywaveStandardMaterial`）。
  three r187 对经典材质的管线缓存键只取类型与属性值、不取节点内容：多个材质段的
  全屏网格会共用第一条管线（烘焙着别人的节点图）。
- **逐材质数据走 uniform，不烘焙进 WGSL 常量**（段范围 base/cap、贴图 texel 尺寸）。
- **颜色因子用 `materialReference("color", "color")`**。TSL 的 `materialColor` 是
  `MaterialNode(COLOR)`，材质挂着 `map` 时展开成 `color × map(默认 uv 属性)`——全屏
  三角形的默认 uv 是哑属性 (0,0)，等于把颜色再乘一遍角纹素。
- **Discard 只能寄生在必然求值的槽位**（colorNode），不能放 uvNode。
- **每实例矩阵块 `[MVP 16 | 模型 16]` 与光栅内核同一份 storage**，resolve 用同一 MVP
  重算顶点屏幕位置。统一 uniform 若从未赋值就是恒等矩阵，resolve 屏幕位置全错。
- **顶点 = 像素射线上 NDC 深度 z0 的视空间点**（`vertexNode = (ndc.xy, z0, 1)`，
  `positionNode = invModel × cameraWorld × invProj × (ndc, 1)`）。射线方向对屏幕坐标
  仿射，varying 逐像素精确：视线方向/线性深度跟着正确；z0 取实例中心深度。直接
  输出裁剪坐标会让 `positionView` 落在远平面（环境光取到大气层外）、视线方向是假顶点
  插值。**速度不跟着正确**：z0 是视图级常数深度（被 `Math.max(0.02, …)` 钳到
  `near/0.02`），拿它算速度会把平移项按 `z_pixel/z0` 放大——速度另有逐像素世界点，
  见下节「速度 MRT」。
- 贴图采样必须显式 `.level(解析 mip)`：storage 拉取链的隐式导数是垃圾值；不要开
  anisotropy（显式 level 不吃各向异性但驱动仍展开 8-tap）。
- TSL `select` 是 `(cond, ifTrue, ifFalse)` 的 JS 序，不是 WGSL 序。

## 速度 MRT（2026-12-14 落地）

**根因**：resolve 材质的 `positionNode` 是相机射线上常数 z0 平面的点（着色近似）。
共享速度节点（`ViewRenderManager.ensureCameraVelocity`）对它做
`ndc(VP_cur·q) − ndc(VP_prev·(q+ΔC))`：旋转项与点的深度无关（正确），**平移项 ∝ 1/z**
被按 z0 放大。`z0 = clamp(mean 实例原点 NDC z, 0.02, 0.98)`（`NaniteSoftwareRaster.ts`
`m_uResolveDepth`），页面 near=0.5 ⇒ 下限 = 25 m；实测 108 m 树冠平移项偏 **4.1×**、
249 m 偏 **9.2×**、499 m 偏 **19.3×**（z0 回读 0.0200；纯旋转下与解析值差 1.8e-6，
说明只有平移项错）。硬件批处理段不受影响（`positionLocal` 是真实 storage 世界点，
`modelWorldMatrix` = 单位阵，实测差 <1e-6）。

**修法**（对齐 UE）：resolve 已经为零延迟阴影算了逐像素真实世界点
（`perspSample(shifted.c, worldPos0..2)` → `receivedShadowPositionNode`），速度复用同一个点，
做成**材质级 `mrtNode` 的 `velocity` 覆盖**（three 按名合并，材质级胜出：
`MRTNode.merge` / `NodeMaterial.setup`）。节点来自
`ViewRenderManager.buildPerPixelVelocityNode(worldPos)`：与场景 pass 同一对 **unjittered**
VP 与 `cameraDelta`（`p_prev = p + ΔC`），**不做 `toVertexStage()`**（必须逐片元求值）。
接线：`MapView.updateNaniteInstances` → `NaniteSystem.setVelocityProvider` →
`NaniteRenderer.setVelocityProvider` → 每个 `NaniteSoftwareRaster`（阴影 pass 无 velocity
MRT，不接）。provider 晚到/更换时 raster 对已建材质原地重建 `mrtNode` + `needsUpdate`。

UE 真值：`NaniteVertexDeformation.ush:334-503` 的 `CalculateNaniteVelocity` 就是
`SVPositionToTranslatedWorld`（像素坐标 + **VisBuffer 逐像素深度**）→ `PostDeformPos ×
PrevLocalToTranslatedWorld` → `Velocity = ndc_cur − ndc_prev`（两帧 jitter 都减，
`VelocityCommon.ush:9-22`）；HW/SW 同一式（`NaniteExportGBuffer.usf:141`、
`NaniteDepthExport.usf:185`），Nanite 不走独立 velocity pass（`VelocityRendering.cpp:201-202`）。
UE 的着色本身也用这个逐像素点（`NaniteVertexFactory.ush:875-877`）。

**与 UE 的有意偏离（WPO）**：UE `NaniteExportGBuffer.usf:125` 对 WPO 簇写 0，注释原文
“Don't output velocity here for WPO clusters, as their velocity must be calculated in the
base pass.”——UE 后面有 base pass 用 `PrevLocalToWorld` 覆盖。flywave 的 resolve 就是最终
着色，没有覆盖步骤；写 0 会让风摆像素在相机运动时完全不重投影，比现状更差。因此**保留
相机项**（WPO 位移按当前帧求值，风摆运动本身仍不进速度）。

**验收（2026-12-14 实测，回读 `velocity` 附件 + 逐像素深度反投影解析值）**：`?mode=hw`、
`?sw=1`、默认混合在 108/499 m 两档纯平移，8px 公转、8px 纯旋转（相机位置不动）、0.25px 公转
——`|buffer − analytic| / |analytic|` 全部 **0.03–0.18%**（0.25px 档 |diff| 9.5e-9 NDC）；
修复前 resolve 段 k₂=4.1–19.3（同法实测）。静止整幅 2560×1440 max|v| = 3e-7（f16 底噪）。
修复的 GPU 代价（同页开关 A/B，`frameGpuMs` p50）：无阴影 +2–3 ms；`?shadows=1` +42–74 ms
（resolve 片元新增逐像素世界点插值 + 2 次 mat4，阴影下片元已重 → 寄存器压力；
「复用已插值 clip」的省法会带进 pass jitter（实测 2.9e-4 NDC）已否）。

## 调度：近距为什么曾掉到 15fps，以及现在的结构（2026-12-04 定案）

- **UE 从不软件光栅大三角形**：`NaniteClusterCulling.usf` 的 `SmallEnoughToDraw` 把
  簇送去硬件光栅（`bUseHWRaster |= ProjectedEdgeScale < HWEdgeScale * abs(EdgeLength) *
  NaniteView.LODScaleHW`；`GetProjectedEdgeScales`（`NaniteCullingCommon.ush:112`）返回的
  是簇的**保守距离** `MinZ * MinCosAngle`，所以这条判据是"簇近到投影边长超过常数"，
  即近处/大的簇送硬件；碰近裁剪面 `Cull.bNeedsClipping` 也送硬件），软件路径里的三角形
  再被 `SetupTriangle` 的 `MaxPixel = MinPixel + 63` 钳在 64×64 内。UE 是**逐簇**判定，
  本仓不碰割管线，改成光栅阶段**逐三角形**判定（见下节"硬件路由"）。
- **UE 的硬件路径也只写可见性缓冲**（`NaniteRasterizer.usf` `HWRasterizeVS/PS`：片元
  64 位图像原子 `ImageInterlockedMax`，着色统一在材质 pass）。WebGPU 片元阶段不能写
  storage buffer，这条搬不过来——本仓让硬件路由段直接画进主 pass，靠深度缓冲裁决。
- **旧结构 = 一线程一三角形、串行扫整个包围盒**：成本不在总量而在关键路径——总量
  2640 万→2950 万像素（+12%）时帧时间却 >16.7→120ms，因为最大单三角形包围盒 28.6 万
  像素由一个线程串行扫（≈210ns/迭代，发散单 lane 吃指令延迟）× 深度/载荷两遍。CPU
  侧 `render()` 的 49ms 是 GPU 队列饱和后的上传背压，不是 CPU 瓶颈。
- **现结构 = 两个内核 × 每个 pass**：`tri` 内核一线程一压实三角形，先做硬件路由
  判定（缺省下大三角形已去硬件），留在软件路径的包围盒 ≤ 64×64 就地扫描线光栅；
  纯软件模式（`hardwareRasterEdgePx ≤ 0`）或硬件表溢出时，超出一块的把 64×64 分块写
  进任务表（原子认领）；`task` 内核一线程一分块（间接派发，CPU 预写恒定参数
  `[TASK_CAPACITY/64,1,1]`，线程号 ≥ 任务数早退）。
  任务表只在第一遍生成，payload 遍复用；溢出是**逐帧标志位**，两遍读到同一个值。
- **分块必须相对三角形自己的包围盒**（`ceil(宽/64) × ceil(高/64)`，块号 `ty·nx+tx`），
  不是屏幕网格对齐——网格对齐会把跨线的小三角形拆成 2~4 个任务，而且块数用
  `ceil(宽/64)` 配网格原点会漏掉右侧/底部条带（丢 12% 像素）。
- **行循环的起止必须是本线程分块的行区间**：列范围限制了而行没限制 = 每个分块线程
  把自己那几列在全部行上重画（像素写入数翻倍）。
- **认领失败要填哨兵**（`o = TASK_INVALID`，任务内核跳过）：失败的 `atomicAdd` 仍把
  计数推过有效区，否则最后一次成功认领到 CAP 之间残留上一帧的任务被执行。
- **调试计数器禁止逐像素原子**：`atomicAdd` 打在同一个地址上 = 全局串行热点；按线程
  聚合（`wrote`）后一次累加。面积倒数每三角形算一次，像素内只做乘法。
- 实测（M 系列/Metal，无融合内核，两遍）：用户 12.7m 机位 rAF p50/p90 32.6/65.9ms →
  16.7/16.8ms，光栅内核 GPU 成本 ~120ms → ~3.5ms；4.4~8m、树 12m 冠内、森林 500 实例
  （割集 411 万三角形、零任务）全部 60fps 零报错；强制溢出（容量 1024）像素数仍恒等
  参考值。

## 硬件路由（混合光栅，2026-12-04 落地）

- **判据（`emitRasterTriangle`，只在 `piece === null` 即三角形内核里做）**：任一顶点
  `w ≤ near`，或最长投影边 `> hardwareRasterEdgePx` → 路由给硬件；否则进软件光栅。
  阈值缺省 32px（`NaniteSoftwareRaster.DEFAULT_HW_EDGE_PX`），运行时可改：
  `mapView.m_naniteSystem.hardwareRasterEdgePx`（`NaniteSystem` → `NaniteRenderer` →
  `NaniteRaster.hardwareRasterEdgePx`，`NaniteRenderBackend.hardwareRasterEdgePx` 选项）。
  `≤ 0` = 纯软件（测试对照用）。UE 的 `LODScaleHW` 在 C++ 侧，本机查不到，缺省值按
  串行化帧耗时实测取（树 12m 冠内：纯软件 22~27ms，256/128/64/32/16px =
  14.4/12.4/10~17/8.7/9.7；卡车 12m：纯软件 8.7~9.1，64/32/16 = 7.0/6.3/6.8）。
- **写入方式**：三角形内核把该三角形的 3 个打包索引 `atomicStore` 进该材质的硬件索引
  表 `raster.hwIndexAttr`（每材质 `HW_CAPACITY = 65536` 个三角形 × 3 槽的连续区，
  `atomicAdd` 认领槽位）；`scratchAttr` 布局 `[0,8)` 诊断、`[8]` 任务数、`[9]` 任务
  溢出、`[10]` 路由到硬件的三角形数、`[12 + 2m]` 材质 m 的 `[count, overflow]`、
  `[m_taskBase, …)` 任务表。只在第一遍生成；第一遍之后 `hwArgsKernel` 把各材质的
  三角形数写成间接绘制参数 `raster.hwIndirectAttr`（每材质
  `[indexCount, 1, firstIndex = m·3·HW_CAPACITY, 0, 0]`），第二遍重放时已路由的三角形
  直接跳过。
- **溢出是材质级逐帧标志**：某材质硬件表写满（`slot ≥ HW_CAPACITY`）置位，之后该材质
  的大三角形全部留在软件路径走分块任务，两遍读到同一个值。
- **消费端（`NaniteRenderer.ensureBatchedChunk(…, "hwFallback")`）**：批处理材质按
  `vertex_index` 取打包索引，与索引来源无关，所以硬件路由段只是换了索引缓冲
  （`raster.hwIndexAttr`）和间接命令（`raster.hwIndirectAttr`）；必须在本帧
  `raster.raster()` 之后建段。`castShadow = false`（软件路径其余三角形不投影）。
- **缓冲用途先声明**（`raster.declareBuffers`，首次 `raster()` 时调 `backend.
  createIndexAttribute / createIndirectStorageAttribute`）：three 的缓冲用途"谁先绑谁定"，
  先按纯 storage 绑定之后再当索引/间接缓冲用会缺用途。
- **批处理材质必须自己翻双面法线**（`negateOnBackSide(varying(…))`）：three 的
  `NodeMaterial.setupNormal` 里自定义 `normalNode` 会**整体替换**默认法线，默认路径的
  `faceDirection` 翻转随之丢失 → 背面朝向相机的面按未翻转法线着色发黑（卡车甲板上面
  在资产里绕序反向，近看整片黑；resolve 有自己的 `twoSidedSign` 所以没事）。翻转依赖
  片元内置量 `frontFacing`，必须包在 `varying()` 结果外面。
- **验收数据**：默认机位路由 + 软件像素数与 CPU 参考逐个相等（写入 16397=16397，
  路由 54=54，索引表与 compact 逐个相等）；用户 12m 机位深度覆盖 混合 99,204 / 纯软件
  99,243 / 硬件 99,297；碰近裁剪面见上；森林 500 实例默认机位 混合与纯软件逐像素
  平均差 0.96（远处三角形都小于阈值，全走软件）。
- **软/硬观感不一致——六个根因（2026-12-04 全部定位，前六个已修）**。以硬件为基准
  （硬件是 three 标准路径），逐个把软件对齐：
  1. 批处理材质 `normalNode` 交的是世界法线——three 的 `materialNormal = normalView`，
     `normalNode` 必须是**视空间**（`cameraViewMatrix × 世界法线` 再 `normalize`，外面包
     `negateOnBackSide`）。症状：同一片叶子软/硬亮度差近十倍、卡车甲板掠射角 26 vs 53。
  2. 纯软件"缺叶子"不是 bug：碰近裁剪面的三角形纯软件丢弃，混合/硬件照画（UE
     `bNeedsClipping` 语义）。混合模式才是对的那一边。
  3. 软光栅不参与 TAA 抖动（`update()` 早于管线、拿到的是未抖动投影）→ 改成场景 pass
     内惰性派发（resolve 网格 / 硬件路由段的 `onBeforeRender` 触发 `raster.
     onScenePass`，矩阵取 `camera.projectionMatrix × camera.matrixWorldInverse`）。
     注意 three 的视矩阵由 `matrixWorldInverse` 来、**不含相机缩放**——自己按
     position/quaternion 合成会多一个缩放。卡车 12m：软 vs 硬 >90 像素 14651 → 189。
  4. 解析 mip 原是"三边 UV 跨度/屏幕跨度取最大"的三角形上界（各向异性下系统性偏高，
     远景偏糊偏暗）→ 改 UE `CalculateBarycentrics` 的重心系数前向差分
     （`shiftedBarycentrics` + `perspSample`），`mip = log2(max(|DDX|,|DDY|))`（WebGPU
     各向同性 LOD）。
  5. alpha 阈值：硬件（`FlywaveStandardMaterial.createMipFadeAlphaTestNode`）对**任意
     尺寸**三角形都按 `cutoff × max(1 − smoothstep(1,5,log2(max(fwidth(uv)·texSize,1))),
     0.1)` 衰减；软件原来只对最长边 <2px 的小三角衰减（森林远景叶宽 2–6px、mip 5–6.6
     时软件阈值 0.333 对硬件 0.033 → 整片偏暗、覆盖偏少）。现两条路径同式
     （`mipFadeAlphaTest`，`fwidth = |ddx| + |ddy|`，WGSL 定义），比较语义同为
     "a <= 阈值丢弃"（three 的 `lessThanEqual(alphaTestNode).discard()`）。
  6. **`material.uvNode` 在 r187 是空操作**（`three/src` 无任何消费点）。three 的
     `MaterialNode` 对金属度/粗糙度/AO/自发光槽位用**几何 `uv()` 属性**采样，而两条路径
     的几何 uv 都是哑值（批处理几何 = 打包索引钳到末顶点、resolve 全屏三角形恒 (0,0)）
     → 不接管就是单纹素常数（hornbeam 叶材质实测：软件粗糙度恒 0.624、硬件恒末顶点
     texel，逐像素真值均值 0.82）。修法 = `NaniteMaterialSlots.ts`：`wireStandardTextureSlots`
     把 `roughnessNode/metalnessNode/aoNode/emissiveNode` 按three 公式逐条接到显式采样器
     （硬件 `texture(slot, uvFetched)`，resolve `texture(slot, uvFinal).level(槽位自己的
     解析 mip)`）；`tangentSpaceNormalMap` 同理接管法线贴图（此前 resolve 的
     `normalNode` 覆盖把法线贴图整体丢了），切线架用 three TangentUtils 的无预计算切线
     公式，导数由调用方给（硬件 `positionView/uv` 的 `dFdx/dFdy`，resolve 重心差分）。
  - 验收数据（确定性帧：TAA 关 + 屏蔽抖动，深度掩码取"同一表面"像素）：森林 402 棵
    同表面软/硬比值 0.9994（修前 R+2%/B+4%，>30 像素 7420 → 1008 且零均值）；树干近景
    7m 硬件 vs 纯软件 >30 像素 0.77%、硬件 vs 源 GLB 1.06%；深度：同模式两帧 100%
    相同，跨模式 99.78% 像素同一表面。
  - **未定案（低优先级）**：194m 远景整树（屏上 ~110px）同表面软/硬仍差 ~5–9%，
    运行时二分已定位到**基础色贴图采样**（颜色钉常数即归零；环境/法线/粗糙度钉常数
    都不归零），且把硬件也改成显式解析 mip 后偏差不变 → 不是 mip 公式，是软件路径
    自己的 UV 导数/UV 值与硬件有差，待查。近景无此问题。
  - **resolve 的位置平面是近似**：`m_uResolveDepth` = 实例原点 NDC z 均值钳到
    [0.02, 0.98]；far=2580 万 / near=0.5 时 reversed z ≈ 0.5/z，194m 处 z≈0.0026 被
    钳到 0.02 → 所有 resolve 像素的"世界位置"落在沿射线 25m 处。视线方向精确，但
    位置相关效果（天空辐照度按高度等）按一个平面近似；本次二分显示环境项不是主因，
    未改。
  - 树皮近景三路一致的黑色高光质感**不是渲染问题**，见"构建链"节的资产事实。

## 构建链（`flywave-nanite-tools`）

- **无 NORMAL 的 GLB 必须按面法线展开，不能用平滑法线**（2026-12-18 修）。glTF 允许省略
  `NORMAL`；three 的 GLTFLoader 此时 `flatShading=true`（`GLTFLoader.js:3581/3640`），逐三角形
  面法线着色。构建器 `glb_reader.cpp` 曾对缺法线图元调 `ComputeSmoothNormals` 生成平滑角点
  法线 → 同一份无 NORMAL 的 GLB，Nanite 侧与 GLB 侧明暗不同（平滑侧出现高亮带/斜向渐变，
  面法线侧均匀）。UE 的 Nanite builder 从不算法线：只消费上游 `Verts.TangentZ`
  （`NaniteBuilder.cpp:200`），所以这条兜底是本工具链独有、须与消费端 three 对齐。修法 =
  `glb_reader.cpp` 的 `ExpandFlatNormals`：无 NORMAL 时按三角形展开顶点、逐面赋几何法线
  （positions/uvs/winds/indices/顶点数同步），保留 `RotateYUpToZUp`；`ComputeSmoothNormals`
  及其 `pos_key.h` include 一并删除。有 NORMAL 的资产走原路径，新旧构建逐字节一致。
  验收：8 顶点立方体（无 NORMAL）构建后 36 顶点、每 3 顶点同面法线，与手工面法线版渲染
  逐像素一致；把法线换成 three 式对称平滑值仍错 → 锁定为着色模型差异而非法线数值。
- `parseGlb` 的法线用余因子矩阵变换：`n'_i = Σ_j C[i][j] n_j`，余因子下标转置 = 法线
  被逆旋转。只有节点带旋转的资产中招（卡车 Ry 90°：位置正转、法线反转，竖直面法线
  全反，软/硬两条路径都暗）。判据：逐三角形 `dot(Σ顶点法线, 几何法线)` 的符号分布，
  源 GLB 应 ~100% 同号。
- 判定资产朝向：用 GLB 原始节点变换（scale/rotation/translation）+ `(x, y, z) → (x, -z, y)`
  手算包围盒，与清单 `boundsMin/Max` 对照。
- **显示"不对"先验资产文件，再查渲染**：`hornbeam_field02.glb`（generator =
  `Unreal Engine 5.9.0`）里 `MI_EuropeanHornbeam_Tileable_BaseColor` 与
  `MI_EuropeanHornbeam_Decoration_BaseColor` 两张 1024² 贴图 **RGB 全为 0**（alpha
  149–255 / 镂空），`roughnessFactor = 0.0196`、`baseColorFactor = 1` → 树干是黑色近镜面
  塑料质感。nanite 转存如实（`hornbeam.tex2/3.png` 同样全黑），three 直接渲染源 GLB
  也一样。UE 的 SpeedTree 树皮靠材质图出颜色，glTF 导出器没烘进 baseColor。核对法：
  python 直接解 GLB 的 JSON chunk + `bufferViews` 取内嵌 PNG，用 PIL 统计通道——与
  引擎无关的证据。要修在导出侧/构建工具覆盖贴图，不在运行时。
  另：`MI_EuropeanHornbeam_TwoSided_Occlusion` 是 1×1 黑图，nanite 工厂不接
  `occlusionTexture`（接了 `aoMap` 就是全黑）。

### 单文件容器 v1（`.nanite`，唯一标准；legacy v4 已移除）

v3 一个资产 = manifest + 结构 + N 个顶点页 + M 张贴图（hornbeam 13 个文件；
dracaena 36 个 / 73.8MB）。上传静态宿主时文件数太多，单文件容器把整个资产装进
一个文件，运行时按 HTTP Range 只取需要的块。**容器版本唯一为 v1**（header
offset 8 与 manifest `version` 同为 1）。格式常量在
`tools/flywave-nanite-tools/src/container.h`，运行时读取器在
`flywave-mapview/src/composing/nanite/NaniteContainer.ts`——两侧常量必须同改。
读取器只接受 v1，其他版本在 `open` 直接抛错（v4 提示 legacy 已停止支持、
只接受 v1 容器）；写侧（`PackNaniteContainer`）只能写 v1。

**v4 迁移（一次性，已完成）**：旧 TS 工具链写 v4（header/TOC/payload 布局与
v1 相同，只有版本号不同）。仓库内开发资产（`flywave.gl`
`@flywave/flywave-examples/resources/nanite/**`、工具箱 `demo-assets/nanite/**`）
已全部改写为 v1 并逐个 `verify` 通过；迁移命令与 v4 读取代码已随清理删除
（风通道支持前缺 `hasWind` 的旧 manifest 在迁移时补成 false，页解码已由
verify 证明正确）。`resources/nanite/v3/` 里的**松散布局**（`.nanite.json` +
`.nanite.bin` + `.pN.bin` + 兄弟贴图）是 v3 历史格式，未迁移、运行时也不支持，
只作存档；同目录的单文件 `.nanite` 已是 v1。

**布局**（little-endian，payload 4KB 对齐）：

- header 64B：`FWNANITE` magic / version=1 / flags（bit0 贴图内嵌）/
  headerBytes / tocOffset / tocBytes / tocCount / fileBytes(u64)
- TOC 每项 40B：kind（1 manifest / 2 structure / 3 page / 4 texture）/ index /
  codec(0=raw) / flags / offset(u64) / bytes(u64) / rawBytes(u64)
- payload 顺序：manifest JSON（version=1，`sections` offset 仍相对 structure 块；
  `pages[i].file` 仅作诊断名）→ structure bin → page 0..N-1 → texture 0..M-1

**CLI（C++ `tools/flywave-nanite-tools`）**：

```sh
flywave-nanite build  <glb> <outDir> [--name x] [--up-axis y|z]   # 唯一输出 <name>.nanite（贴图恒内嵌）
flywave-nanite verify <resource.nanite>
flywave-nanite stats  <resource.nanite> [--json]
```

**v3 松散格式在运行时已停止支持**：`NaniteLoader.loadAsset` 遇到非 `.nanite`
URL 直接抛错；v3 资产迁移到单文件属于历史路径（旧 TS 工具链），C++ 工具不再
提供 `pack`。工具箱 `assetKind.ts` 只认 `.nanite`。

**运行时行为**：

- 首个 `bytes=0-65535` 一次拿 header+TOC+manifest（TOC 超出 64KB 时补取尾部）；
- structure 一次整取（割集/GPU 管线构造需要完整结构表）；顶点页按
  `streamingOrder` 一页一次；内嵌贴图在材质创建时懒加载（Range → Blob URL →
  `Image` → `Texture`，同一贴图下标只解码一次）；
- **页原始字节解码后即丢**，不保留缓存；
- 容器必须内嵌贴图（flag bit0 + 每个 texture 的 TOC 项），否则 `open` 抛错；
- 206 校验 `Content-Range` 与请求区间；200（服务器忽略 Range）整取并只告警一次；
  header.fileBytes 与 HTTP total / 实际下载长度对账；
- `TransferManager.fetchRepeatedly` 已接受 206（旧逻辑只认 200/204，206 会被当失败
  重试 5 次后抛 `Max number of retries reached`）；
- 贴图伪 URL `nanite-container-tex:<i>` 只由容器的 `TextureLoader` 解析。

**2026-12-10 实测（v4 时代；资产已迁移为 v1——payload 逐字节相同，结论对 v1 成立）**：

- v3 与 v4 解码后的 positions/normals/uvs **逐位相等**；
- 浏览器 206：首块 64KB + structure 275KB + 7 页各 ~256KB + 4 贴图块，
  `__pageErrors` 0，GPU 套件 **15 passed / 0 failed / 9 skipped**；
- 200 回退（代理删掉 Range）：一次整取 + 单条告警，渲染正常；
- v3 / 内嵌 v4 / 外置 v4 三张截图肉眼一致（叶材质贴图正常）；
- 本仓 webpack-dev-server 8084 对 `.nanite` 实测回 **206**（`Accept-Ranges` /
  `Content-Range` 都在）；unpkg 这类 CDN 实测回 200。部署侧一律用
  `curl -H "Range: bytes=0-99" -D -` 实测，不要按 server 名字推断；
- **HTTP 压缩会让 Range 偏移变成压缩流偏移**：容器必须
  `Content-Encoding: identity`；跨域还需 expose `Content-Range`。

**2026-12-10 重建资产（`build` 全链路）**：

- hornbeam / truck / tree / dracaena 全部从源 GLB 重建（up-axis y / z / y / y；
  dracaena 源 84MB 在内网）；重建后：hornbeam 697 簇/17 页/7.02MB，
  truck 644/19/7.19MB，tree 368/11/7.00MB，dracaena 2375/39/76.12MB。
  **页数比旧资产多**：这些 GLB 都有 TEXCOORD_1，当前构建器把它合成为 SpeedTree
  风通道（24B/顶点），旧资产是风通道支持之前建的、没有该通道。
- verify 全部 ✓。crack：hornbeam 五视距全过；truck 与旧资产**同一组** 47 条源
  未焊接副本误报；tree 25× 与旧资产**同一组** 11+ 条源微缝误报；dracaena 2×/6×
  与旧资产**同一组**已知残差——三者新旧逐项一致，重建未引入回归。
- 页内套件：hornbeam **15/0/9**；truck/tree **12/3/9**（`?url=` 直载），失败项与旧 v3
  资产完全相同（rasterClear 空切片 / occlusionPost 缺 30 条 / hzbPrevView 无法区分），
  是 hornbeam 机位下的台架前置条件，不是容器回归。`?test=1&truck=1` 的卡车展示机位下
  truck 为 **13/2/9**：occlusionPost 通过，只剩 rasterClear 空切片与 hzbPrevView 无法区分。
- **重建暴露并修复两个风通道 bug**：
  1. `build/encode.ts` 缺 `QUANT_HEADER_WIND_FLOATS` / `VERTEX_WIND_BYTES` 的
     import——有 TEXCOORD_1 的资产直接 `ReferenceError`（旧资产没风通道所以一直
     没炸）；
  2. 工具侧 `runtime/resource.ts` 解码风页时没传 winds 缓冲 → stride 少 24B，
     页内第二个簇起位置错位，crack 报大量"悬空边"（修后 hornbeam 全过）。
- dracaena 容器在浏览器 39/39 页 + 18 贴图、0 错误；`?count=N` 的默认机位对
  3m 灌木画 0 实例属机位前置，`?solo=1` 正常 drawn 1。

### DAG 根组缺失 → bad_alloc/SIGSEGV（2026-12-10 修）

**症状**：小网格（1.8k~31k 三角）`build` 在 `[nanite-encode] RemoveDegenerateTriangles`
之后、`ConstrainClusters` 输出之前崩；同一输入间歇性 `std::bad_alloc` 或 `SIGSEGV`
（重跑有时成功）。`/usr/bin/time -l` 峰值 RSS 仅 ~128MB，不是真 OOM；机器 swap
已满只是放大器。

**根因**（ASan 实测 `nanite_encode.cpp:460` heap-buffer-overflow）：本仓
`FClusterDAG::Build()` 漏抄 UE `ClusterDAG.cpp:1262-1312` 的根组创建。UE 在层循环
结束后建 `bRoot` 根组，并把根簇 `GroupIndex` 指向它；本仓根簇 `GroupIndex` 留在
`MAX_uint32`。`ConstrainClusters` 对 >256 顶点的簇做拆分时执行
`ClusterGroups[ClusterB.GroupIndex]`——根簇若 >256 顶点就索引 -1/越界，破坏堆，
分配器状态不同表现为 bad_alloc / SIGSEGV。

**修法**（对齐 UE，不是 guard）：
- `nanite_dag.cpp` 层循环后：对 `MeshInput[0]` 的根簇建 `FClusterGroup`，
  `Children = 根簇`、`Bounds/LODBounds` 取并集、`ParentLODError = 1e10`、
  `bRoot = true`；每个根簇 `GroupIndex = 根组索引`，并清空根簇 `ExternalEdges`
  （UE 同款）。
- `FClusterGroup` 加 `bRoot`；native 输出组时多写一个 u32 `bRoot`；TS
  `DagCliGroup/DagGroup` 加 `bRoot`，`encode.ts` 的 `rootClusters` 改为**根组
  children**（根簇 consumer 不再是 -1，不能再用 `group < 0` 判根）。
- `native/shim/CoreTypes.h` 补 `<cstdlib>`（`UE_OnOutOfMemory` 里 `abort` 的隐式
  声明问题；否则 `sh native/build.sh` 在新 clang 下编不过）。
- 调试钩子：`NANITE_KEEP_INPUT=/path.bin` 让 `runNativeProcess` 把序列化输入留盘，
  可直接喂 ASan 版 `nanite-dag` 复跑。

**验收**：两个失败资产（Red_Maple_Young_HighPoly 31k tris、White_Oak_LowPoly
1.8k tris）各连续重建 3~4 次全部成功；verify ✓、crack 全视距 ✓；新 hornbeam
（根组输出）浏览器 GPU 套件 15/0/9；Red Maple 容器运行时 278 簇、0 错误。
16 个资产批量结果：**16/16 verify ✓**；crack **11/16** ✓，5 个在粗 LOD 档有
10~12 条残差（Azalea_LowPoly 6×、Boston_Fern_HighPoly 6×、European_Linden_HighPoly
25×、Japanese_Maple_HighPoly 2×/6×、White_Oak_HighPoly 6×/25×）。Azalea_LowPoly
用新根组二进制重建后同样失败 → 与根组无关，是 Phase-A 叶分割/简化侧的粗 LOD
残差，待独立排查。

**crack 校验器的两个假阳性修复**（同轮，ASan 找 NaN 锚时暴露）：
- `PositionIds.id()` 对超出 weld 容差的简化内部顶点返回 -1；旧代码把 -1 当 id
  参与 `edgeKey`，产出负 key、`describe(-67098886)` 显示 `(NaN,NaN,NaN)`。现在
  含未锚定角点的三角形直接跳过锁校验，并在 CLI 输出 `N 个未锚定角点（简化内部
  位移，跳过锁校验）`。
- 单面边只有**两端**锚都被割内 ≥2 簇引用才是簇间边界裂缝；只有一端共享、另一端
  单簇 = 单簇内部边，豁免（旧规则一端共享就判，Red Maple 的 6× 假阳性即此）。

## three r187 事实（本仓实查）

- `renderer.getArrayBufferAsync(attr, target, offset, count)`：`target` 传 `null`，
  offset/count 单位是**字节**且为 4 的倍数。
- render object 集合在 `renderer._objects._renderObjects`；`renderer._pipelines.get(ro)`
  返回 `RenderObjectPipeline`，`.pipeline.{vertexProgram,fragmentProgram}.code` 是 WGSL。
- compact 缓冲是 GPU 写入，CPU 侧数组恒零，必须回读。
- 引擎 TAA 的速度来自顶点阶段 `positionLocal`，静态相机下 resolve 速度为 0，可稳定累积；
  软光栅不参与抖动，边缘比硬件路径硬。
- `renderer.info.render.calls` 数的是 `_renderScene` 次数（每个全屏 pass +1），**不是**
  对象绘制数，间接绘制也不计。要统计每帧真正下发的绘制：包 `renderer.backend.draw`
  （参数 `renderObject`，有 `.object/.material/.drawRange/.drawParams`）。`renderer.
  renderObject` 与 `_renderObjectDirect` 实例级替换在引擎管线下钩不到。
- `Camera.copy()` 会连 `matrixAutoUpdate` 一起拷贝——见下节 RTE 相机坑。
- **`material.uvNode` 没有任何消费点**（`three/src` 全局搜索无结果）：贴图槽位的 UV
  只能靠显式节点（`colorNode` / `roughnessNode` / … 自己 `texture(tex, uv)`），
  见"硬件路由"第 6 条。
- **`normalNode` 是视空间法线**：`NodeMaterial.setupNormal` 返回 `this.normalNode ?
  vec3(this.normalNode) : materialNormal`，`materialNormal = normalView`；默认链 =
  `modelNormalMatrix × n → cameraViewMatrix → 片元 normalize`，非平面着色再套
  `negateOnBackSide`。自定义法线贴图输出 `TBNViewMatrix × map`（`TBNViewMatrix =
  mat3(tangentView, bitangentView, normalView)`，无 `tangent` 属性时切线架来自
  `positionView`/`uv` 的屏幕导数，见 `TangentUtils.js`——哑属性上求导恒 0）。
- **视矩阵不含相机缩放**：`Camera.updateMatrixWorld` 先"exclude scale from view matrix"
  再取 `matrixWorldInverse`；需要与硬件逐位一致的 VP 时用
  `camera.projectionMatrix × camera.matrixWorldInverse`，不要自己按
  position/quaternion 合成。
- alphaTest 比较语义：`diffuseColor.a.lessThanEqual(alphaTestNode).discard()`
  —— `a <= 阈值`丢弃，严格大于才通过（`alphaToCoverage` 时改为 smoothstep）。
- `getRoughness` 会加 `getGeometryRoughness`（几何 `normal` 属性屏幕导数的最大分量）
  作为高光抗锯齿；nanite 两路的几何 normal 都是哑常量 → 导数 0，两路一致但都没有
  这项（相对源模型的已知近似）。
- **引擎 TAA 关掉后仍然抖动**：`TemporalAntialiasNode.setViewOffset` 每帧在
  `onBeforeRenderPipeline` 里被调用，`taaEnabled=false` 只是不累积（`camera.view.
  offsetX/Y` 逐帧仍是 Halton 序列）。要确定性帧必须在运行时屏蔽这次调用
  （`rte.setViewOffset = () => {}` 并 `view.enabled = false`）。该文件是用户并行文件，
  未代改，已上报。
- 引擎输出带逐帧相位移动的屏幕空间抖色/星点：背景像素是周期约 9px 的彩色噪点，
  前景像素帧间 ±1~3/255、零均值。比较用均值/中位数，别用 `differ %`（恒 ~99%）。

## 本引擎的派发陷阱

- 软光栅侧的 `.compute(N)` 直连派发：**`raster()` 帧内序列里可靠**（2026-12-04 实测：
  调试清零内核、硬件参数内核每帧都在写，计数器逐帧归零），不可靠的是帧外探针
  （`renderer.compute()` 脱离渲染序列）——详见记忆 nanite-engine-compute-dispatch-trap。
  vis-buffer 清屏仍走 CPU 上传，flip 只在本帧确有光栅写入时执行。
- **RTE 相机坑（`MapView.ts` updateCamera，用户并行文件，未代改）**：`m_rteCamera.copy(
  m_camera)` 把 geo 相机的 `matrixAutoUpdate = false` 一起拷过去，随后
  `m_rteCamera.position.setScalar(0)` 进不了 `matrix`——标定页用 `cam.matrixAutoUpdate =
  false` + 写死矩阵钉机位时，RTE 相机停在 ECEF 位置（回读 matrixWorld 平移 =
  -2822186, 4215675, 3852802），场景物体却是 RTE 坐标，于是所有走 three 标准变换链的
  绘制（硬件批处理段、硬件路由段）全部飞出视锥 = 硬件模式黑屏，只有全屏 resolve 不受
  影响。症状：`rasterizer="software"` 有图、`"hardware"` 全黑、混合模式路由出去的
  三角形不显示。测试页内的等价补丁：`rte.copy = function (src) { orig(src); this.
  matrixAutoUpdate = true; }`；根治是在 MapView 里 copy 之后强制
  `m_rteCamera.matrixAutoUpdate = true`（或直接重算 `matrix`）。
- vis-buffer 回读读 `parity.value` 直接值的半区。
- `Loop({ name: "k", … }, ({ k }) => …)` 的解构名必须等于 `name`，否则 WGSL 里出现
  `null`（管线创建失败，页面常驻错误钩子能抓到 `unresolved value 'null'`）。
- `nanite-test` 页面的 `tick` 先 `requestAnimationFrame(tick)` 再 `mapView.update()`：
  `update()` 在"上一帧已挂起渲染"时直接返回（`MapView.update` 的 `m_updatePending`），
  于是引擎恒隔帧渲染 = **呈现 30fps**（`1010…`，硬件/软光栅都一样）。量到 30fps
  先看这个，不要怪光栅；要 60 就把两行对调（页面文件，属用户所有）。

## 内置浏览器（IAB）里怎么测才不被骗（2026-12-04）

- **面板被遮挡时真实 rAF = 0、定时器 ~1Hz**：页面自己的 tick 不跑，引擎的 NaniteSystem
  在首帧才惰性创建（`m_naniteSystem` 是 undefined）。启动法：MessageChannel 版 rAF 替身
  + 自己的驱动循环每 ≥8ms 调一次 `mapView.update()`（引擎循环在"无更新挂起"时会停，
  `isDynamicFrame` false 就不再排帧）+ 直接调一次 `MapView.render()` 解开
  `m_updatePending` 卡死（会停在 pending=true 而无 rAF 句柄）。
- **截图会拿到上一帧合成过的旧画面**：切换模式后立刻截，可能截到切换前那一帧
  （TAA 下硬件模式截图与纯软件逐像素相等、SMAA 下同一画面变暗，都是这个）。判据：
  切换后等 ≥2s 再截、连截两张取第二张、并核对状态栏文字；可信的判据是**深度回读**
  （`viewRenderManager.getDepthTexture()` 上一完成帧的 1280×720 depth32float，
  `copyTextureToBuffer` + `mapAsync`），回读前先把循环暂停让 GPU 队列排空。
- **`getArrayBufferAsync` 要 GPU 空闲**：循环 ~70fps 时回读饿死超时；先停渲染再读。
- **evaluate 单次上限 3s**：重帧（纯软件树/森林）一律"页面内异步起任务 + 回轮询结果"，
  `tab.screenshot()` 偶发 30s 超时要 try/catch 兜底；每一步都要能在页面重载后自举
  （保存引擎源码会触发 liveReload，把页面连同补丁一起冲掉）。
- **帧耗时的可信口径**：串行化帧（`render()` + `queue.onSubmittedWorkDone()`，取 p50，
  头两帧丢掉；avg 会被偶发 1~10s 的节流尖峰污染），并在多个配置间交错重复；
  `maxFps = 60` 下循环帧间隔只能看出 >16.7ms 的帧。
- **页面可见、用户在看时：只做被动测量**。挂一个只读的 `requestAnimationFrame`
  时间戳记录器（取最近 240 帧算 p50/p95/超 20ms 帧数），不替换 rAF、不钉机位、不切
  模式；读 `mapView.cameraIsMoving`，相机在动时采到的帧间隔不算数。刚加载/刚切模式
  的 10~20s 是管线编译 + 新实例进场，帧率会先低后稳。用户正在操作的标签页不要动
  （导航/钉机位/改模式都会打断）；交给用户看的页面要是干净页面（无测试注入）。
- **实例数量不是流入进度**：状态栏 `drawn N instances` =
  `backend.stats.submitted` = 当前视锥内提交的实例数，随相机变化；森林成簇位置每次
  加载随机。要稳定样本先等相机静止再读。
- **地图锚点是相机相对坐标**（`MapAnchors.update`：`position = worldPosition −
  cameraPosition`）：实例 `getWorldPosition()` 读到的是 RTE 坐标，要绝对 ECEF 需加
  `mapView.camera.position`。算机位前先等场景就绪（页全部加载 + 锚点偏移非零），
  过早钉机位会把引擎拖进非法相机状态并与钉死循环互相拉扯。
- **`Vector3.copy(数组)` 得到 NaN**、three `matrix.elements` 是列主序（平移在
  [12..14]）——测试库里手搓矩阵时两处都踩过。
- **hwFallback 段生命周期（2026-12-04 修，主仓+实验副本）**：`ensureVisibilityBuffer` 按画布
  尺寸重建时旧光栅器作废，硬件路由段必须一起作废（从父节点摘除 + 清 `m_hwFallback`
  缓存），否则段留在场景里画旧光栅器冻结的索引表（`onScenePass` 因 `m_pendingFrame` 为空
  不再派发）。画布尺寸一变（全屏切换、改窗口）就触发。主仓 `HW_CAPACITY` 仍 1<<16，
  容量需用修后的构建重评。
- **测试页软/硬 A/B 调试台**（`nanite-test`，面板 `#nanite-ab-panel`）：`Tab` 硬件↔软件、
  `1/2/3` 硬件/混合/纯软件、`, .` 混合阈值、`B` 闪烁对比、`V` 分屏对比（左冻结快照右实时）、
  `S` 存 PNG；URL `?mode=hw|hybrid|pure`、`?ab=<ms>`、`?blink=1`。面板诊断行每 300ms 读
  光栅器诊断槽（`getArrayBufferAsync(attr, null, 0, 96)`，offset/count 单位字节）。抗锯齿
  默认 smaa，`?aa=taa` 才开（TAA 拖影严重，用户裁定）。
- **相机转动掉帧的测法（用户指定：记机位 → 静止 fps → 转 heading fps）**：再做逐部件消融
  （关光栅内核 / 隐藏 nanite / 关清屏上传）和误差目标扫描。定案（近正射 335m、372 棵、
  err 1px、447 万三角形/帧）：静止与纯悬停 60fps；转向混合与硬件都 44fps；err 2px 都回
  60——瓶颈=每帧三角形数，割集/HZB/清屏/拾取排除。rAF 间隔被 vsync 量化；逐帧串行 +
  `onSubmittedWorkDone` 的 GPU 计时无效。注入页面的探针脚本必须整体 try/catch：一抛错就
  进 `__pageErrors` 并触发 dev server 的 "Uncaught runtime errors" 浮层盖住整页。
- **UE 模块对账清单（2026-12-04，按"打折=欺诈"裁定逐项标注；同日晚按当前代码复核更正）**：
  - **割集输出结构：非 UE 结构（底层差异，最先要改）**。UE = 剔除发射"可见簇列表"（`EmitVisibleCluster` → `OutVisibleClusters`）+ 按材质分箱的 SW/HW 簇表（`NaniteRasterBinning.usf`），光栅器按簇读页数据；本仓 = 把三角形索引压成**全局压实流**（每材质一段）+ 间接绘制命令，光栅器一线程一个压实三角形。这是下面几条"未移植"的共同根因。
  - `NaniteRasterizer.usf` 簇内结构（工作组=簇、顶点缓存、每簇一次变换矩阵）：**当前代码未移植**（2026-12-04 复核：主仓与副本都是一线程一压实三角形、每三角形取 3 顶点解码+变换+查材质段）。副本曾做出 per-run 工作组内核并验证运行，当晚回退逐簇路由时被一并回退丢失。UE 有 groupshared `StoreVertexToLDS/LoadVertexFromLDS` 与 wave 寄存器 `WaveReadLaneAt`（`bGroupsharedCache = !COMPILER_DXC`）两个分支；本机 WebGPU 支持 subgroups、three 有 `subgroupBroadcast` → 可按 wave 分支移植。
  - `NaniteClusterCulling.usf` `SmallEnoughToDraw` → `bUseHWRaster` 逐簇路由：**未移植**（当前仍逐三角形路由+索引表）。
  - `NaniteRasterBinning.usf` 按材质分箱/每箱 SW、HW 计数：**未完整移植**（只有工作项队列 + 每材质间接绘制）。
  - `NaniteRasterClear.usf`：**当前代码未移植**（仍是 CPU 上传清屏，2560×1440 约 28MB/帧）。tiled 4×4 内核曾在副本验证（writeBuffer 29.4MB→32.7KB/帧），回退时丢失；`VisualizeClearTilesCS` 可视化部分未做。
  - `NaniteRasterizer.ush` 的 `RasterizeTri_Rect/RectSingle/Scanline/Adaptive`：当前只用 Scanline 语义；其余分支未移植（UE 平台分支）。
- **补齐顺序（用户裁定）**：① 逐簇路由（culling 侧）② 簇内顶点缓存（wave 分支）③ 分箱 ④ 再回来测 fps。任何未移植项必须单独列出并请裁定，不许默认跳过或自造替代。

## 2026-12-04 晚·用户 82.6m 机位的真实成本分解与 UE 事实更正

- **UE 事实更正（原文 + 5.8.4 源码核对，旧说法作废）**：
  - UE 小三角形软件光栅器就是**一线程一三角形**扫矩形包围盒（Karis《Nanite: A Deep Dive》Micropoly SW rasterizer）；scanline（波内协作）是给较大三角形的分支。原文：像素写入分工"测过，不划算"。
  - 原文指标："3x faster than hardware on average"；边长 <32px 的簇走软件，SW/HW 按簇选。
  - 原文承认弱项：无逐三角形剔除、HZB 是上一帧的且只剔簇，过绘来源含 "aggregates / **fast motion**"，"like leaves and grass. Overdraw is one of many reasons Nanite doesn't perform as well with those."
  - **masked = 像素可编程光栅**（`NaniteSceneProxy.h:273-278`；`PrimitiveSceneInfo.cpp:975,983`）：默认 `HWRasterizeVS/PS` 逐像素评估遮罩（真导数 + `GetDitheredMaterialMask`）再 64 位原子写可见性缓冲；`NanitePixelProgrammableDistance` 默认 0 不按距离回退。另有软件像素可编程路径（`NaniteRasterBinning.usf:415-425` + `NaniteRasterizationCommon.ush:607-633` `EvaluatePixel`）。
  - 构建器 LOD 误差 = 位置+属性混合量纲（`NaniteBuilder/Private/Cluster.cpp:945-1107`）。
- **用户机位（fov 40，k=1978，≈24.5 px/m）实测**：可见 124 棵，GPU 割集 26,020 簇 / 3,258,974 三角形**全是 L0**；软光栅 2,635,143 三角形，像素写入 44,836,585（满屏 12.1×），包围盒扫描 174,547,670（满屏 47×），硬件路由 10,430。
- **每帧成本**：混合 ≈44ms；纯硬件 ≈30ms；不画 nanite ≤16ms；软件模式每帧 CPU 上传 ≈28MB（`flipAndClear` 半区），硬件 ≈0.2MB。→ 硬件路径本身就超预算（全 L0 叶片 + 12× 过绘的 PBR）；软件光栅比硬件画同样三角形还慢 ~1.5×，与 UE 的"快 3×"差约 6×。
- **误差旋钮在该机位 5px 以下无效的原因**：hornbeam LOD 阶梯扁（L1 误差 0.159–0.180m … L8 0.997m；三角形少 111 倍误差只涨 5.9 倍）。24 px/m 下 2.5px=10cm < 17cm。选层公式本身与 UE 同形，不是 bug；阶梯是否等于 UE 构建器实跑结果未对拍。
- ~~**移植缺口清单（当前仍未做，均有 UE 出处）**~~ **2026-12-05 已落地**：簇内顶点缓存、
  逐簇路由 + 按材质分箱、GPU 清屏、单遍 64 位原子（见文末）。仍未做：阴影光栅 + WPO、遮挡第二轮。
  原清单留档：簇内顶点缓存（每簇顶点只变换一次）；逐簇路由 + 按材质分箱（现为逐三角形 + 每三角形线性查材质段）；GPU 清屏 `NaniteRasterClear.usf`（现 CPU 上传 28MB/帧）；单遍 64 位原子仅在浏览器暴露 `atomic-vec2u-min-max` 时生效；masked 材质按 `IsPixelProgrammableRaster` 的路由策略（UE 默认硬件逐像素评估；本资产 3 个材质全 MASK，现在 100% 进软件内核做逐像素 alpha）。
- **测量方法（这轮踩出来的）**：串行帧窗口里引擎自己的循环仍按 rAF 渲染，须数 LensGlare compute 次数换算单帧；页面加载后第一次转动有瓦片加载瞬态，先 ±3° 预热；`GPUQueue.writeBuffer` 的 `size` 单位是元素数；别在 `GPUCommandEncoder.prototype` 注入 timestampWrites（读数全 0 且刷 GPUValidationError）；自己的隔离 Chrome 与用户标签页共用 GPU。副本服务器 8084 必须带 `NO_HARD_SOURCE_CACHE=1` 启动（否则与主仓共用 webpack 缓存，KTX2/basis 资源冲突页面不起）。


## UE 数据流移植落地（2026-12-05）——当前权威结构

参照物 UE 5.8.4 `Engine/Shaders/Private/Nanite/`（源码在 `~/github/UnrealEngine`）。运行时文件：

| 文件 | 内容 |
|------|------|
| `NaniteCutPipeline.ts` | GPU 割：`EmitVisibleCluster` 两段（软件自下 / 硬件自顶）、`RasterBinBuild` COUNT→RESERVE→FINALIZE→SCATTER、逐簇路由 `SmallEnoughToDraw`、实例表（`INSTANCE_STRIDE 40`：k/target/loadedPages/maxScale/minScale/model(RTE)/uvp 列向量） |
| `NaniteRasterizerTriangle.ts`（TSL） | UE `NaniteRasterizer.ush` 的 `SetupTriangle`/`RasterizeTri_Rect`/`RasterizeTri_Scanline`、`CalculateSubpixelCoordinates`、像素可编程路径的 wave 滚动顶点缓存 `pullRollingVertex`、`SubgroupUniformityDiagnostic`。经 `index.ts` 以 `export * as NaniteRasterizerTriangle` 导出（与 CPU 孪生同名） |
| `NaniteRasterRules.ts`（纯 TS） | 上面每个函数的 CPU 孪生 + `simulateRollingCache` / `findConstraintViolation`；karma 单测基准 |
| `NaniteCullingRules.ts`（纯 TS） | `GetProjectedEdgeScales` / `SmallEnoughToDraw` / `BoxCullFrustumPerspective` + 镜像割 `mirrorClusterDecision` |
| `NaniteSoftwareRaster.ts` | 光栅内核（两条置换）+ `TNaniteWritePixel` + 清屏内核 + resolve |
| `NaniteSystem.ts` | CPU 镜像割（流式需求），消费 `pipeline.cullInputs()` |

### 光栅内核（UE `ClusterRasterize`，NaniteRasterizer.usf:429-883）

一个 workgroup 处理分箱里的**一个条目 = 一个簇的一个材质区间**，一线程一三角形，按材质是否
像素可编程（`IsPixelProgrammableRaster` = masked）分两条置换：

- **不透明**：`THREADGROUP_SIZE = 64`，先把整簇顶点（≤256）变换成子像素坐标写进
  `workgroupArray('vec4', 256)`，`workgroupBarrier()`，再每轮 64 个三角形从缓存取顶点
  （NaniteRasterizer.usf:751-883）。**这条路径只有全不透明资产才编译**（truck），单测必须带上它。
- **masked**：`THREADGROUP_SIZE = 32`（`NANITE_VERT_REUSE_BATCH` → `CFLAG_Wave32`），每轮
  32 个三角形，顶点滚动缓存 = 每线程最近两批（`subgroupShuffle` 读任意 lane），
  `while (subgroupAny(max(y,z) >= NumCachedVerts))` 整批补顶点（:600-749）。
- 三角形阶段（`NaniteRasterizerTriangle.ts`）：`CalculateSubpixelCoordinates`（1/256 像素整数码、
  帧缓冲左上原点 y 向下）→ `SetupTriangle`（边取反换绕序、`(Min+127)/256`/`(Max−129)/256` 取整、
  钳视口、`MaxPixel = MinPixel + 63`、重基到 MinPixel 中心、半平面常数、左上填充约定
  `C -= saturate(Edge.y + saturate(1 − Edge.x))`、深度平面、重心导数）→ `RasterizeTri_Adaptive`
  （`bScanline = 像素可编程 || WaveActiveAnyTrue(宽 > 4)`）。
- 像素写入（`TNaniteWritePixel`）：`DeviceZ = DepthPlane.x + y·C.y + z·C.z`，`saturate`，
  `asuint`；两遍回退的 depth 遍做 `EarlyDepthTest`（`atomicLoad(depth) < DepthInt`）；
  masked 材质用 `CalculateBarycentrics(Tri, C, false)` 的重心与 **屏幕线性**导数
  （`Tri.Barycentrics_dx/dy`）算 mip 做 alpha 剪枝（UE 原注释："Perspective correct derivatives
  are not worth the effort"）。这使混合 vs 硬件的叶缘散点比旧实现（透视校正导数）多：
  >30 的差异像素 4.1%（旧 1.9%）——是 UE 行为，不是 bug。
- 融合遍（`atomic<vec2u>`）**省略 EarlyDepthTest**：该扩展没有 load 内建，同一缓冲也不能再按
  `atomic<u32>` 绑第二次（WebGPU `Writable storage buffer binding aliasing`）。只省掉必然落选
  像素的材质求值，裁决不变。

### 平台适配（各有实测依据，不是 UE 原样，改动前先读）

1. **无 64 位原子 → 两遍 32 位回退**（已裁定，不再问）。
2. **硬件路径直接带材质画进主 pass**（已裁定保留；UE 是片元 64 位图像原子写可见性缓冲）。
3. `subgroupBroadcast` 的 lane 在 Metal/Tint 上必须是常量 → 用 `subgroupShuffle`，且分量与
   lane 都转 f32（three 的类型推断缺陷，见 [[three-tsl-r187-gpgpu-pitfalls]]）。
4. Tint 的一致性分析不承认 wave 一致性（本机无 `subgroup_uniformity` 扩展）→ 像素可编程内核
   带 `diagnostic( off, subgroup_uniformity )`，经 `SubgroupUniformityDiagnostic` 从
   `enableDirective` 槽发出。非一致控制流里的 `WaveActiveAnyTrue` 要先把谓词并进每 lane 的值再求。
5. UE 的 `while(true)+break` 写成按 `[Min, Max]` 计数的循环（逐像素浮点运算序列相同）；
   扫描线起点钳到 0（UE 对负 x 的越界写入被丢弃，WGSL 负浮点转 uint 是不确定值）。

### 资产硬前提（运行时不兜底，UE 也没有）

每簇 ≤256 顶点；材质区间在簇内连续且顺序 = UE `BuildMaterialRanges`（**区间三角形数降序、
材质号升序**，运行时 `buildGpuCutData` 保持资产顺序）；每区间 ≤128 三角形；顶点号满足
`ConstrainClusterFIFO` 的 32 尾随窗口。页内用例 `rollingCache` 逐簇检查，红了先怀疑资产没按
新链重建。构建命令、各资产源与 up-axis、crack 报告判读法见记忆
`nanite-asset-conformance-and-crack`。滚动缓存有 0.01~0.03% 的固有读错（x 角是唯一新顶点且
恰在 32 批边界，UE 自身行为）。

### GPU 清屏（UE `NaniteRasterClear.usf` / `FRasterClearCS`）

`buildRasterClearKernel(clearMaxX, clearMaxY, tiled, clearPixelPos)`（`NaniteSoftwareRaster.ts`，
可见性缓冲与深度专用缓冲共用）：默认 8×8 线程组一线程一像素（`r.Nanite.FastVisBufferClear=1`），
`=2` 为一线程 4×4 像素；`NaniteVisibilityBuffer.flipAndClear(renderer)` 翻 parity 后清当前半区
（UE `AddClearVisBufferPass` 的 `bClearTarget`）。只在"本帧确有割集消费"时调。清屏内核历史上出过静默失效（`.compute(N)`
直连派发），所以有 `rasterClear` 用例：往下一帧要清的半区写哨兵，翻转后必须零残留。

### CPU 镜像割（流式需求）必须与 GPU 割同构

UE 的 `RequestPageRange` 是剔除遍历顺手做的；本仓在 CPU 上重放，输入**只能**取
`pipeline.cullInputs()`（相机在原点、RTE 模型矩阵、k/target、minScale/maxScale）。曾经用
`mesh.matrixWorld`(ECEF) 求逆推相机位置 → 相机被放到 6370 km 外、所有簇判"够细"、页请求形同
虚设（测试页全部页已加载，肉眼看不出）。**禁止混乘 ECEF matrixWorld 与重基相机**。判定 =
`NaniteCullingRules.mirrorClusterDecision`（组级 `ShouldVisitChildInternal` 用消费组
`ParentLODError` → 簇级 `SmallEnoughToDraw`），球心过实例矩阵、半径乘 maxScale，逐实例求值。
页内 `mirrorCut` 用例：GPU 画的每个簇镜像割都判 drawn。

### 测试入口

- karma：`cd <repo> && KARMA_SCOPE=mapview pnpm karma-headless`（2026-12-05：769 全过；`NaniteRasterRulesTest`
  17 条、`NaniteCullingRulesTest` 含镜像割 6 条 + HZB 足迹 10 条、`NaniteVisibleClusterTest`）。
- 页内 GPU 对账：`node @flywave/flywave-examples/scripts/nanite-gpu-tests.mjs "<url>"`
  （默认资产已是 `/nanite/hornbeam.nanite` v1 容器；`?test=1` + `sw=1` / `vis32=1` 两遍回退 /
  `mode=pure` 纯软 / `url=/nanite/truck.nanite` 不透明路径 / `assets=hornbeam,dracaena`
  多资产（读 `/nanite/v3/<名>.nanite`）/ `shadows=1` 开阴影 / `wpo=static|sway` / `wpodist=<米>`
  / `pose=far`），21 条用例：visibleClusters×4、binning、culling、raster×2、rasterRules、rollingCache、
  rasterClear、mirrorCut、occlusionPost、shadowCut、shadowDepth、shadowEmit（阴影三条只在 `shadows=1`
  时跑；shadowDepth 需要不透明资产 = 卡车）、wpoFlags、wpoBounds、hzbExact、hzbPrevView、shadowHzb、
  shadowOcclusion、shadowHzbExact（见 `hzb-kernel-tests.ts`）。全矩阵脚本：`/tmp/nanite-wind/hzb/matrix/run.sh`
  （23 配置，日志在同级 `summary.log`；失败配置修复后用 `rerun.sh` 复跑）。
- 测试页调试旋钮（`index.ts`）：`?nooccl=1` 整体关遮挡判定、`?nopc=1` 跳过像素中心剔除（两者是 A/B
  像素对拍的参照，uniform / 模块级开关，运行时可切）；`naniteTest.hzbAudit()`（像素中心剔除审计，
  `hzb-debug.ts`）、`naniteTest.hzbForge({ prev, post } | null)`（伪造阴影视图同址金字塔）。
- 语法检查只用 `node /tmp/nanite-wind/syntax.mjs <files>`（babel parser）；禁止 tsc/build。
- 改完必看错误日志（隔离无界面 Chrome：`/tmp/nanite-wind/errdump.mjs <url>`），零错误才继续。

### 阴影光栅 pass（UE `RenderShadowDepthAtlasNanite` 非 VSM 路径，2026-12-05 落地）

UE 每个阴影视图建自己的 `FPackedView`（`MaxPixelsPerEdge × 2^r.Shadow.NaniteLODBias`、正交级联关闭
近裁剪 = 深度钳制）→ 剔除（`PrevAtlasHZB` + `bTwoPassOcclusion = true`）+ 分箱 → `RasterMode = DepthOnly`
光栅（只有 `OutDepthBuffer`）→ `NaniteEmitShadow` 全屏 pass 把深度图搬进阴影图。本仓对应：

- **入口** = `NaniteRenderer` 挂在帧场景的 `scene.onBeforeRender` 链上；three 的阴影 pass 是
  `renderer.render(scene, shadowCamera)`（每个级联一次，引擎 CSM 4 级联），覆盖材质带
  `isShadowPassMaterial`。在钩子里跑该视图的实例过滤（`mesh.castShadow`）→ 包围盒剔除
  （`boxCullFrustumOrtho`）→ 各阴影视图割管线 prepare/清深度/main/binning → `raster.onScenePass(shadowCamera)`
  → 点亮阴影专用物体。`renderer.compute()` 每次调用立即提交，阴影 pass 的绘制在其 `render()`
  末尾才提交，所以"先 compute 后绘制"成立。
- **独立管线**：每资产 `m_shadowPipelines`（按投射物顺序每 256 个实例一条，不借主割池槽位）、
  `m_shadowShared`（同址多槽：每个级联相机一座 PrevAtlasHZB，见下"HZB 判定与视图槽"）、
  `NaniteDepthBuffer`（随阴影图尺寸重建）。主视图管线不能复用：主视图割集要到主 pass 绘制才被消费。
  阴影视图管线被各级联轮流使用——视图指纹里带槽号，所以**每个阴影帧每个级联都重跑割**（没有跨帧缓存）。
- **`NaniteDepthBuffer`**（`NaniteSoftwareRaster.ts`）：UE DepthOnly 的单缓冲，`clearForRaster` =
  `RASTER_CLEAR_DEPTH` 置换；`NaniteSoftwareRaster` 以它构造时 `passes=["depth"]`、不建 resolve 网格。
- **深度写出三角**（NaniteEmitShadow）：`NodeMaterial`，`depthNode = bitcast(depthRead[pixel])`、0 处
  `Discard`；`shadowSide = side`（three 阴影 pass 默认把正面材质翻成画背面，全屏三角会被剔）；
  顶点裁剪 z 取 0.5（UE `NaniteEmitShadow.usf:64`；取 0 会因矩阵往返的 float32 误差落到远平面外被裁）。
- **硬件深度钳制**（UE `NaniteRasterizer.usf:2699-2705 / :3295-3310`）：阴影批处理材质
  `castShadowPositionNode` 把顶点放到 `clip.z = 0.5·w` 的平面、`depthNode` 写插值设备深度（saturate），
  `shadowSide = side`。three 无深度钳制光栅状态，这是 UE 自己的着色器变通。
- **软件路径的阴影接收**：resolve 网格 `receiveShadow = true`，且
  `material.receivedShadowPositionNode` = 透视校正的真实表面位置——`positionNode` 给 three 的是
  "像素射线上 NDC 深度 z0 平面"的点（每帧常量），直接拿它查阴影图位置不对（曾经软件路径收不到
  真实阴影、与硬件段受影差 4 倍）。
- **镜像割正交分支**：`MirrorView.ortho` → `GetProjectedEdgeScales` 恒 (1,1)
  （`NaniteCullingCommon.ush:114-118`）；缺它时阴影视图 10% 的簇与 GPU 割不一致。
- **测试页旋钮**：实例 `castShadow`（`?castshadow=0` 关）、`?shadowbias=`/N·M 键（阴影视图 LOD bias）、
  `?shnbias=`/`;`·`'` 键（阴影查找 normalBias，引擎默认 0.02 对叶卡不够，斜面自遮挡）、
  `await naniteTest.dumpShadowMaps(512)`（各级联阴影图的覆盖 + 深度分段，比较采样——深度纹理
  直接回读是全 0）。
- **回读原子性**：页面持续出帧，每帧 4 个级联轮流重写阴影视图缓冲；用例必须在同一同步段里发出
  全部回读（three 的 `getArrayBufferAsync` 调用时同步提交拷贝），否则读到不同级联的拼接。
- **开销**：每级联各自完整跑一遍（单视图管线）；UE 是一个图集的全部视图合在一次多视图剔除里
  （`FMultiViewDim`）。无界面粗测：每帧中位 18ms → 30（软件）/37（硬件）。
- **静态帧阴影跳过已删除（2026-12-18）**：曾有一套 UE 没有的跨帧复用——签名（灯/投影/实例/管线）
  一致时跳过本帧全部阴影 compute，只重画缓存的深度写出三角（snap mesh）。症状：默认无影、
  移动相机才出现、每次刷新影子都不同、移动时跳变。根因 = 跨帧阴影内容缓存 + 索引口径混用
  （完整帧旧路径 `slot-1`、合并路径 `v`、skip 帧 `v`；`shadowSlotOf` 按 Map 插入顺序分配 slot，
  与 CSM 级联的 v 不保证一致）+ 签名提交绑在末视图的加载竞态；skip 帧只在 `record.rastered`
  时点亮 snap mesh，否则 three 每帧清空阴影图后该级联无影。UE 每帧完整重算阴影、只跨帧保留
  `PrevAtlasHZB`（仅剔除效率），无此机制。修法 = **整体移除 skip**（`shadowSkipSignature`/
  `renderShadowViewSkipped`/`pipelineUid` 及 5 个状态字段全部删除），每帧走完整阴影路径。
  验收：两次连续刷新逐像素一致（mean diff 0.43，>30 差异像素 0，剩引擎抖色底噪），默认帧影子稳定。
  同轮修复独立 bug：`m_shadowSnapMeshes` 稀疏数组，4 处循环只判 `!== null` 未判 `undefined`，
  抛 `Cannot set properties of undefined (setting 'visible')`（renderShadowViewSlice）；已统一补
  `!== undefined`。
- **场站资产实测（2026-12-17，`nanite-yard-repro` 台架，2K 静止稳态）**：地形+complex+gate
  （66 材质/源 40 万三角形）开 CSM 后整帧 p90 135ms（约每 6 帧一个尖峰 = 级联切片轮流买单），
  `shadows=0` 后 p90 **17ms**；GLB 同场景同光照 p90 23.8ms 完全健康。**err 1/2.5/3px、
  `shadowLodBias` 1/3/5、实例 `castShadow=false` 全部救不回来**（nocast 使 renderer.compute
  16.6→5 次/帧但帧时间不降——固定机器成本仍在：每级联 prepare/HZB/两遍遮挡脚手架）。
  0.0.11 npm 快照无 `runNaniteComputeBatch`（每 compute 一次完整 encoder+submit），比 HEAD
  更糟。台架钩子 `window.__yardRepro`；探针坑（getHeight 0 兜底埋地、RTE 盒不可判摆位、
  实例同步 wrap 拿不到异步 GPU 成本）见记忆 nanite-yard-shadow-cost。
- **主视图软光栅掠射角成本定案（2026-12-17 终验追加，同台架）**：用户钉定贴地 77° 机位（dist≈260m）
  关阴影，稳态 nanite p50≈64ms(~15fps) vs GLB≈27ms(~38fps)@2K；**GPU 真实计算仅 ~7ms/帧**
  （xctrace：Compute 0.48 + Fragment 6.4 + Vertex 0.33），GPU 不忙、无 longtask。真机制 =
  每帧 ~36 次 `renderer.render` 逐 pass 串行，4 个全屏 quad 后处理 pass（ViewRenderManager 主链/
  SMAA/RenderTargetNode/PassNode）在 nanite 态每 pass 7.4–8.5ms（GLB 4.5–5.3），渲染相 JS 总量
  32.5ms vs 20ms；rAF gap **严格 vsync 量子化**（66.7=4×16.67 vs 33.3=2×16.67），渲染相跨过整数
  门槛后整档滑落。err/`hardwareRasterEdgePx`/拉远（成本对距离完全不敏感——屏幕空间误差设计使然）
  全无效。**判读铁律：nanite 帧墙钟要按 vsync 档位读，不能线性内插**；排查顺序 = xctrace 逐
  encoder（GPU 真算）→ 帧分相计时（renderer.render/compute JS 墙钟 + rAF gap）→ 重调用堆栈聚合。
  探针 `/private/var/tmp/hlodwork/yard-*.mjs`。
- **阴影视图两遍遮挡**（`renderShadowView` 内一气完成）：主遍（读本槽上一帧终态金字塔）→ 主遍光栅 →
  帧中 HZB（同址原地建）→ `dispatchPost` + `dispatchPostBinning` → 后遍光栅 + 后遍硬件段
  （`ensureShadowPostSegments`）→ 帧末 `dispatchHzb` 用最终深度（主遍 + 后遍）原地重建 = 下一帧的
  PrevAtlasHZB（UE `"Shadow.AtlasHZB"`，ShadowDepthRendering.cpp:1640-1653）。首帧 `built == null` =
  UE 的 `PrevAtlasHZB == nullptr`，主遍不做遮挡判定。引擎**隔帧更新阴影**：用例等待必须数"阴影帧"
  （`ctx.shadow.shadowFrames()`），伪造开关之后要等两个阴影帧才读（`settleShadow`）。
- **未做**：VSM 路径；多视图合批（`FMultiViewDim`，CSM 级联）已落地。UE 的 castShadow 是 primitive 级（`PRIMITIVE_SCENE_DATA_FLAG_CAST_SHADOWS`），本仓实例级 `mesh.castShadow` 对齐。

### 两遍遮挡（UE bTwoPassOcclusion，2026-12-05 落地，主视图）

UE 顺序（NaniteCullRaster.cpp:7003-7084）：OCCLUSION_MAIN（上一帧 HZB）→ 主遍光栅 →
`BuildPreviousOccluderHZB`（本帧光栅深度的 HZB）→ OCCLUSION_POST → PostPassBinning → 后遍光栅。本仓：

- **节点级剔除**：`cullBounds`（Frustum + HZB）同时用于簇级 ProcessCluster 与内部节点的
  ShouldVisitChild（此前只在簇发射处做）。主遍把判遮挡的节点写进 `occludedCandidatesAttr`
  （实例<<24 | 节点，计数 `[M+4]`）；`buildVisitor(v)` 是主遍 / 后遍共用的访问门，差别只在
  `v.hz`（上一帧 / 帧中金字塔读取器）、`v.prevUvpRows`（主遍 = 上一帧视图投影，后遍 = null）与
  `v.onOccluded`（记候选 / 丢弃）。
- **帧中 HZB** = `NaniteSharedCutResources.hzbPost`，从光栅目标的 `depthWordAt(pixel)` 起算
  （`setPostHzbSource` + `dispatchPostHzb`）；**同时并入场景深度**（`PostHzbSource.sceneDepth`，
  UE `BuildHZBFurthest(SceneDepth, RasterizedDepth)` 的非 DepthOnly 分支，NaniteCullRaster.cpp:7040-7055）：
  逐像素取"较近者"（任一方有近表面即算遮挡物）再按 furthest 金字塔取格内最远。
  **本引擎割跑在场景 pass 之前**，SceneDepth 只能是上一帧那张纹理（与主遍 HZB 同源）；静态机位
  与 UE 逐位一致，运动时上一帧表面在屏幕上错位只会让格子更近（抑制后遍找回），不会凭空多剔。
  缺了这项时，盒子/建筑这类非 Nanite 遮挡物在"后遍重测"里永远不算遮挡 —— 主遍按它们剔掉的簇会被
  后遍全部救回，端到端三角形数一点都不降（2026-12-09 实测：120m 盒插在相机与森林之间，
  球面/平面都是 drawnTriangles 前后完全相同；补上场景深度后 −6.3%（球面）/ −79%（平面，
  盒子正对视线时 193373→39927）。
- **后遍**：`GpuCutPipeline.dispatchPost`（候选重测）→ `dispatchPostBinning`（第二套分箱缓冲
  `*PostAttr`，只给主遍计数之后的记录分箱：偏移取 `mainCountsAttr`）→ `NaniteSoftwareRaster.dispatchPost`
  （后遍组内核，惰性构建）+ 后遍硬件段（`hwDrawArgsPostAttr`）。
- **帧内编排（NaniteRenderer.runPostOcclusion，最后一个光栅器派发完主遍时触发）**：剔除 + 分箱只在
  "本帧割重跑"的管线上做（结果随割集缓存）；**后遍光栅每帧都跑**（可见性缓冲逐帧翻转清屏）。
  `dispatchMain` 一开始就 `hasPostCut = false`：新一轮主遍从头改写可见簇缓冲，上一轮后遍结果随之作废
  （否则遮挡被关掉后的重跑帧会用陈旧的后遍分箱画一遍旧割集）。
- 用例 `occlusionPost`：把上一帧 HZB 写成全遮挡 → 主遍记候选；帧内后遍找回的割集 == 无遮挡 GPU 割集
  （金字塔写 1e9 的参照）；上一帧视图里不可见 / 碰近平面的节点不做遮挡判定，仍由主遍发射。
- 分箱 = UE `AddPass_Binning` 的 5 次派发：COUNT → `RasterGroupReserve`（一线程一组）→
  `RasterGroupFinalize`（一线程一组、**一次派发**，NaniteRasterBinning.usf:181-220；此前按材质各派发
  一次单线程内核）→ SCATTER（外加 `safeArgs`）。主遍 / 后遍各一套。
- 坑：后遍分箱线程号要加起始偏移、软件/硬件段按"后遍局部下标"判别再各加主遍段基数；惰性构建组内核前
  必须设 `m_groupIndex`；回读的硬件段记录是**缓冲序 = 发射序的逆序**（最后发射的在最前），取"主遍前
  N 条"要取末尾 N 条。

### 光栅默认 = UE 混合（2026-12-08 实测切默认）

`NaniteRenderer.rasterizer` 默认从 `"hardware"` 改为 `"software"`（= UE 的混合口径：
`r.Nanite.MinPixelsPerEdgeHW=32`，小簇走软件光栅写 VisBuffer 再单次 resolve，大簇走硬件）。
884×1237 近景森林（118 实例 / ~9600 簇）无 vsync 实测：**纯硬件 16.2ms vs 混合 11.5ms**；
远机位（163 实例）4.8 vs 5.7ms（均 60fps 余量充足）。近景差距的根因：纯硬件是逐片元完整材质 +
alpha 测试过绘制（隐藏森林后整帧只剩 4.7ms，即森林光栅 11.5ms）；UE 的 VisBuffer+resolve
每像素只着色一次。切换后滚轮抖动帧时间 = 静止帧时间（16.6ms@60Hz，无掉帧）。`?mode=hw`
仍可切回纯硬件；套件（软光栅+阴影模式）20/0。

### 平面（mercator）投影模式 `?planar=1`（2026-12-09 打通）

同一张 nanite-test 台架换平面投影：`createExampleMap({ projection: "mercator" })` + **必须换平面主题**
`resources/tilezen_base.json`（globe 主题在 mercator 下同样不出底图）；锚点姿态 `upDir = (0,0,1)`
（平面世界 Z 就是上，再按 ECEF 法向摆整片林会斜）；地理→锚点局部的换算一律走 `mapView.projection`
（球面 = ECEF、平面 = mercator，同一段代码两种投影成立）；`?solo=1` 的 ECEF 相机矩阵在平面下无意义，已忽略。
- **机位语义**：`tilt` 从天底起算，相机高度 = `distance·cos(tilt)`、水平位移 = `distance·sin(tilt)`。
  球面默认机位（target 在锚点外 219m、distance 99m）在平面下相机只有 50m 高、俯角 30°，森林整个
  在视锥外 → `visible:0` 是真实结果。平面默认机位单独一套：`target = 锚点, distance 260, tilt 55, heading -145`
  （277/500 实例可见、2218 簇 / 193373 三角形，1280×720 16.7ms）。
- **已验证**：割集/软光栅+resolve/SMAA/HZB 遮挡/卡车资产（3 实例，混合光栅 48 软 + 27 硬）全部正常；
  遮挡 A/B（120m 盒插在相机与森林之间）2218→496 簇、193373→39927 三角形。
- **阴影是引擎缺口，不是 Nanite 缺口**：`?shadows=1` 下 `shadowStats.views = 0`、场景无影 ——
  `AtmosphereSystem.applyAtmosphereEnabled` 的 `effective = m_atmosphereEnabled && isSpherical` 在平面把
  AtmosphereLight 的 `visible/castShadow` 关掉，CSM（`shadow.shadowNode`）从没被材质引用 → 级联灯
  `csm.lights.length = 0`、阴影 pass 不跑。给主题里的 `sunLight` 手动 `castShadow = true` 后 Nanite
  阴影立刻工作（views=1、500 投射实例），说明缺的是平面桥接 CSM/主题的接线。
- **页内套件**：平面（HW 与 SW+阴影）都是 14 passed / 1 failed / 9 skipped；唯一失败是 `hzbPrevView`
  的前置条件 "no record decides differently … cannot tell them apart"（伪造常量金字塔 + 1.5° 俯仰在
  该平面机位下判定没有翻转，测试无法区分两种视图；与硬件/软光栅无关，`hzbExact` 精确对账通过）。

### 割集主遍：UE 候选队列（2026-12-08，替换每实例 DFS）

运动态掉帧的根因是割集主内核：旧实现每实例 `SEED_CAP=64` 个种子线程各自深度优先下探
（线程私有 64 深栈），派发 = 实例数×64，节点访问是依赖型 storage 读 + 原子操作，延迟无法隐藏
——884×1237、118 实例时 `m_mainKernel` 单核 **4.95–5.74ms**（HZB 建塔只有 0.35ms）。
UE 的 `AddPass_NodeAndClusterCull`（NaniteCullRaster.cpp:4500-4625）是**候选驱动**的：实例剔除只产生
候选根（`NaniteClusterCulling.usf:976 PersistentNodeAndClusterCull` 或逐层 `NodeCull_<level>` +
`ClusterCull` 的间接派发，`QueueState` 里 NodeCount/ReadOffset/WriteOffset），一线程一候选节点。

本仓已按“逐层间接派发”分支重写（`buildQueueNodeKernel/buildQueueSeedKernel/buildQueueArgsKernel`）：
- 候选队列 = (instanceId, clusterIndex) 2×u32、双半区 ping-pong，容量 = 行数 × 簇数
  （每个 (实例,簇) 经 atomicMax 认领后至多入队一次）；**层计数放在队列缓冲尾部**（`m_countsBase`），
  不要单独开 buffer——节点内核 storage binding 已到设备上限 10，多一个就整帧
  “Invalid ComputePipeline / 11 > 10”。
- 流程：清计数 → 种子内核（一线程一实例把根认领入队）→ 每层 [参数内核（count→ceil(count/64) 的
  间接派发参数，并清另一侧计数）→ 节点内核（`IndirectStorageBufferAttribute` 派发）]，
  层数 = 资源最大簇 mip 级 + 1。间接派发属性要进 `declareBuffers()` 的
  `createIndirectStorageAttribute` 列表（用途“谁先用谁定”）。
- 实测：主遍 7 层合计 0.3–0.5ms（单层 0.02–0.39ms），运动态整帧 compute 5.96 → 1.11ms，
  滚轮抖动帧时间 22.9 → 20.2ms（静止 16.6ms）。
- **后遍（两遍遮挡）仍是旧 DFS**，但从根级候选起 DFS 需要更深的栈：`SUBSTACK` 64→128，
  否则 `occlusionPost` 用例丢 52/8730 条（根候选单线程栈溢出）。改 SUBSTACK 时 counter 的
  每行栈区（`SEED_CAP × SUBSTACK`）与 `m_postWave` 同步放大，容量刚好等于后遍线程数×SUBSTACK。

### 页流式与按需渲染（2026-12-16 落地）

- **规则**：顶点页只在 `NaniteSystem.update()`（渲染帧内）调度，每资产一页在途；MapView 的按需
  渲染循环必须靠 `NaniteSystem.isStreaming` 保活（视图需要的页在途、或上一帧之后有页解码），
  页到齐后循环自动回到空闲（实测到齐后 0 帧）。没有这个信号时的症状：加载后相机静止 = 大面积
  "镂空"（树只剩树干）。
- **根因不是剔除 / 资产**：淡入一结束循环就停（实测 0 帧），页停在 2–4/N，割集冻结在流式前沿——
  子页未到齐的 DAG 组按设计画粗父簇。hlod-volume 的 72 棵树瓦片停在 L5/L6 = 116 簇 9198 三角形，
  页到齐后同一机位 1695 簇 20.7 万三角形。
- **取证坑**：① `?nooccl=1` 的 A/B 是时间差假象（关遮挡那一次页恰好流得更多）；判断必须回读割集
  （`readbackForTest` 记录按 mip 分桶）与页数，不能只看截图；② 在帧外强制 `loadNextPage()` 到齐、
  之后不渲染帧，画面同样停在旧割集；③ 按用户流程复现用真实滚轮（CDP `Input.dispatchMouseEvent`），
  滚轮一停帧立即停；④ `toDataURL` 可读 IAB 用户页的 WebGPU 画布（`tab.screenshot()` 3s 超时）。
- **`isStreaming` 只对"视图需要的页"置位**：无字节预算 = 全部；有预算时 = 镜像割的 wanted 页
  （`streamingOrder`），回填被页 LRU 淘汰的无用页不保活（否则逐页到达 → 再请求帧 → 永不空闲）；
  加载失败不保活（下一个自然帧照旧重试）。测试 `test/NaniteStreamingKeepAliveTest.ts`。
- 同一页的另一个真问题：`clusterSphere` 约 60% 的簇不包本簇顶点（最大 42.6 m），而它当时是剔除
  包围体——树贴屏幕边缘时会丢可见簇。已随「剔除包围体 = 顶点精确盒」修掉（不是镂空的成因）。

### HLOD 跨层"卡一下"= 首次使用构建（2026-12-17 定性并修复）

**定性**（实机归因，hlod-volume 800m→7000m 首次跨 900m 层阈值，修复前约 1.9s 停顿簇）：
① L1 容器结构主线程解析（structureMs 只盖 Range 取字节，真正的表视图+竞技场分配在
`new NaniteResource`，此前无计时）＋并发=2 时两容器同帧解析；② 顶点竞技场页上传单帧 166MB
（u16→f32 展开数倍于压缩页字节）；③ TSL/管线首用编译 182 builders/51 WGSL/148 GPU 管线
（只占小头；第二次跨阈值三级缓存全命中=0 编译——哨兵/PrewarmCoordinator 管的缓存失效类问题
与此不同层）；④ ~600MB GPU 缓冲分配（5×126MB 顶点竞技场等）。页解码本身极快（~0.6ms/页）。

**修复**（engine 侧，四处）：
1. **粗层预加载带**（`HlodSystem.evaluate`）：相机在细层侧、距切层距离 < 2×粗层 fadeRange 时
   预请求紧邻粗层代理（镜像既有细侧 fade-band 预载规则）；开机在带内即预载。
2. **代理就绪预热**（`NaniteSystem.prewarm` 队列 + `NaniteRenderer.prewarm` + 代理工厂接线）：
   每渲染帧排空一个资产，构建割管线/顶点 GPU 缓冲/硬件段/软光栅（UE"注册时建渲染态"语义）。
   resolve 网格预热期即挂场景（幂等），让 boot 的 compileScene 盖住其材质。
3. **流式字节预算**（`NaniteSystem.pageBytesBudgetPerFrame`，默认 4MB 压缩字节）：页数预算之外
   按压缩页字节封顶，避免大页展开的单帧上传洪水（`NaniteAsset.peekNextPage`）。
4. **解析 CPU 闸门**（`NaniteLoader.enqueueCpu`）：容器解析严格每帧一个（rAF 对齐错帧），
   `nanitePerf.resourceMs` 新增解析计时。

**实测（修复后）**：首次跨阈值最差帧 716ms→195ms（38 builders/4 programs/8 renderPipes/0
computePipes——compute 的 WGSL 在开机被既有 PrewarmCoordinator 的 compileComputeAsync 盖住，
渲染材质残留为 lights 变体无法离场编译）；第二/三次跨阈值全净（≤41ms）；画面/fps 60 不变；
代价 = 开机多付对侧层的解析+预热（长帧仍在 boot，单次解析 ~300-500ms 是闸门也拆不掉的整块）。

**坑**：曾把"预热排空→重触 MapView 增量编译"接进渲染循环，结果增量 `compileAsync(整场景)` 撞上
切层+流式中途 → 1545ms 大帧，已回退——增量编译的触发时机（tilesChanged/相机静止）不可与预热
排空强耦合。`writeBuffer` 计账必须按 `size` 参数（three 传整数组+子区间参数，按 byteLength
记账会虚报几个 GB）。

### HLOD 远层树冠"网眼"= 代理资产的简化比例（2026-12-17 定案并修复）

- **症状**：簇全在（割集按 mip 分桶是 L0/L1）、页全到齐，但树冠是散点网眼；同一批树 850 m 走 L0（GLB）
  密实、950 m 切 L1（Nanite）立刻透。
- **原因**：hlod-volume 的 L1 用 `mesh-simplify`，生成器对每个材质图元用 meshoptimizer
  `meshopt_SimplifyPrune` 按比例简化；叶片是互不相连的卡片，每个顶点都在开放边上，边塌缩 = 整张卡片
  消失，L1 只留源三角形的 20%（叶片贴图二值 alpha 只有 15.7% 不透明，像素透光概率 = 0.843^视线上的
  卡片层数）。hlod-test 的 L1 是 `mesh-merge`（不简化），同距离是密的。
- **修法（生成端，用户授权改 toolkit）**：`tools/flywave-hlod-tools/src/mesh_simplify.cpp`——alpha 测试
  材质（glTF `alphaMode` MASK/BLEND）的图元一律 `meshopt_SimplifyLockBorder`，不再 `Prune`；简化器版本号
  `hlod-simplify-1 → 2` 进瓦片缓存摘要（旧缓存自动失效）。工具自带 ctest 4/4。重建 hlod-volume：两级叶片
  100% 保留、枝干照常简化；三角形 124 万 → 225 万，266 → 343 MB。实机：默认视角树冠区叶片像素
  52% → 63%；L1@950m 的叶片像素 = L0@850m 的 105%（距离面积换算后），两级连续。
- **构建配置**：此前没落盘。92 个实例的摆放是从旧 L0 瓦片用叶片卡片投票反求的（一张保留下来的卡片
  给出候选变换，同树其余卡片确认；每块瓦片源三角形数与旧缓存逐一相等），配置现存
  `flywave-web-toolkit/examples/hlod-volume/hlod-build.json`（物种 = `/Users/wh/data/植被` 的 tree*.glb）。
- **不是这些**：解析 mip（`?viz=mip` 已接近顶；覆盖率保持的 mip 链本来就逐级保持镂空比例）、遮挡剔除、
  剔除包围盒。TAA 也救不了散点：软光栅读的是抖动前的投影、按需渲染静止即停帧。
- **同批其它数据集**（hlod-volume-tex512、hlod-instancing-*、hlod-volume-allnanite*）仍是旧简化器生成，
  要密实需用新生成器重建。hlod-test 示例已加 `?viz=flat|uv|mip|tex|norm`（同 nanite-test）。

### 2026-12-17 晚终版：远景 foliage 三问题的最终解 = 按层门控的形状保持（UE 选项 + 层门控）

（前一轮的自创修法链——构建器"锁定=拒绝"、超编父簇、层停滞守卫——已全部回退，见下方失败
存档；数据集已恢复并重新生成。）

**最终方案**：`flywave-nanite-tools` 的 `Build()` 层循环按**层门控**应用 UE 自己的
`ENaniteShapePreservation::PreserveArea`：层簇数 ≤ `FClusterSettings.ShapePreservationCoarseLevelCount`
（默认 500）的粗侧层级用面积保持，细/中层用普通简化。`ReduceGroup` 增加层保持参数，
`hlod-build.json` 配置 `shapePreservation: "preserve-area"` 照常填写。全部为本仓扩展（门控本身
非 UE 原文），已在注释与 README 声明。

**原理**：面积保持的塌缩链会在中层簇里拉出 bark 纹理的长条拉伸三角形（1200 m 视距 = "悬浮
横枝"），但恰好在最粗几层保留叶冠投影面积（远距离树冠读成"一团"——UE 该选项的设计目的，
注释 Cluster.cpp:1063-1066 "Legacy foliage technique"）。两个消费距离带消费的是 DAG 的不同层：
1200 m 割集画细/中层，7–20 km 画最粗几层——门控让两个距离带各取所需。

**实测**（hlod-volume 92 实例巨树林，全距离 fps 60 零报错）：
- 1200 m：密实彩色森林，无横枝/斜带（横枝区域特写干净）；
- 7 km / 10 km：带叶色的森林色块；
- 20 km：树冠团块（树的形状，绿+黄冠团）——此前无 PreserveArea 时同距离 = 几个黑点+竖线
  （粗层叶三角形简化成不可见细长条，实测截图对照）。
- 容器 328 MB，5 瓦片 verify 全过，13 层标准 DAG。

**遗留（诚实）**：① `PreserveSurfaceArea` 的门控阈值 500 是本数据集的实测校准值（内容相关）；
② 远景 blob 上仍有零星枝干暗点（巨树真实枝干，亚像素-几像素级）；③ 门控本身是本仓扩展，
UE 原文为每网格统一应用——已注释声明。

### （失败存档）2026-12-17 晚：自创修法链的崩溃与全部回退

第一层（代理简化比例）修完用户仍报问题。后续尝试**偏离 UE 的自创修法层层叠加，最终崩溃**，
已全部回退。此处诚实存档失败链，防止重蹈：

- **运行时 alpha mip 偏置**（`NaniteSoftwareRaster.ts` resolve masked alpha 判定采样
  `min(mipVar+2, mipMax)`）：**非 UE 原文的自创平台适配**。依据：同机位三方对照软光栅洗色像素
  33% vs 纯 GLB 5%，`?viz=tex` 证明抠洞/覆盖正确、洗的是通过像素的颜色（像素 mip 4–8 上"刚好
  过阈值"的叶绿+抗锯齿青边半混纹素）。实测洗色 0.33→0.07。**当前仍在工作树，待用户裁定**（UE
  的正解 = 材质 Dither Opacity Mask + TAA，本仓按需渲染 TAA 不收敛，见下）。
- **构建器"锁定=拒绝"**（MeshSimplify 塌缩时任一端点 locked 直接跳过；UE 原文只加 LockPenalty
  排序）：改变了 UE 的塌缩选择 → **已回退**（flywave-nanite-tools 全部 7 文件与改前快照逐字节
  一致，ctest 4/4）。
- **超编父簇 + 层停滞守卫**：为补拒绝语义导致叶密集组无法缩到硬性三角形目标（UE 判失败不产
  父簇）而自创——产出 UE 从不生成的 2 层扁平 DAG（4026 根簇），运行时 `createBuffer size (12)
  too large` + GPU 进程崩溃 + 页面卡死。**已回退**。
- **PreserveArea 撤除与 tree-047/048 删除**：基于未隔离的归因（横枝可能是巨树真实枝干，拉伸带
  归因混淆）。**构建器已回退，但 hlod-build.json/数据集维持原始版本**（重建配置在
  `/private/var/tmp/hlod-recover/build/hlod-build.json`，92 实例）。
- **数据事实（可靠）**：`植被` 的 tree*.glb 源资产高 49–108 m（accessor bounds 实测），两代数据
  集的树都是百米级——"横枝"是巨树真实枝干在无参照背景下的观感，不是几何错误。
- **远距离黑点 = 页流式瞬态**（3000 m 流式中只有骨架簇，240/240 页到齐后成实心团）——此判断
  在 3000 m 实测成立；用户 10 km/10 min 仍黑点未复现定位（其页签已关）。
- **UE 的正解（本仓缺失的能力）**：远景/中景 foliage 的观感问题，UE 的设计答案是材质
  **Dither Opacity Mask（STBN 抖动）+ TAA 时域收敛**——稀疏叶覆盖以概率性像素绘制、TAA 收敛为
  半透明团。本仓按需渲染 TAA 不收敛（软光栅读抖动前投影+静止停帧，既有定案），STBN 在
  flywave-atmosphere 已有。**这是引擎能力缺口，需要立项移植，不是数据/构建器问题。**

**教训**：自创修法一个补一个（拒绝 → 超编 → 守卫），层层叠加产出 UE 不会生成的 DAG 结构直接
崩溃。正确路径 = 先实现 UE 的既有机制（dithered mask + TAA），不够再说。



### 剔除包围体 = 顶点精确盒（2026-12-17 落地）

- **UE 真值**（本地 5.8.4）：`FCluster::Bound()`（`Cluster.cpp:1400-1414`）= 顶点 AABB `Bounds` +
  Ritter `SphereBounds`（`LODBounds = SphereBounds`）；GPU 数据只带盒：`BoxBoundsCenter = (Min+Max)/2`、
  `BoxBoundsExtent = (Max−Min)/2`（`NaniteEncode.cpp:155-159`）；簇级剔除 `InitNodeCullingBounds` 取
  `Cluster.BoxBoundsCenter/Extent`（`NaniteCullingCommon.ush:54-61`）；节点级（是否下探）取
  `HierarchyNodeSlice.BoxBoundsCenter/Extent` = 组部件的簇盒并集（`Bounds += Cluster.Bounds`，
  `NaniteEncodePageAssignment.cpp:346-361`；`HNode.Bounds = Part.Bounds`，`NaniteEncodeHierarchy.cpp:239`）。
  **UE 从不拿 `SphereBounds` 做剔除**——生成器的 `Sphere.h` shim 与 `Sphere.cpp` 逐字一致（`WSqr` 在调整
  循环外只算一次是 UE 自己的写法），容器里的 `clusterSphere` 就是 UE 会算的值，只是不保证包住顶点。
- **本仓**（`NaniteCullBounds.ts` + `NaniteCutPipeline`）：容器没有逐簇盒，所以页解码后按同一定义从顶点
  重建——簇级 = 该簇顶点的 AABB（`writeClusterCullBox`）；节点级 = **整棵子树的并集**（直接子簇自身盒 ∪
  各子簇节点盒，自底向上，`writeNodeCullBox`）。两张表在 float 缓冲 `fBounds` / `fNode`（各 6 float/簇），
  `refreshAvailability` 在页位图变化时重建并显式 ranged 上传；页未就绪的部分跳过（不会被画，页到了重建）；
  未派生前填存储球的立方体占位，走不到判定（`uAvail` 门在前）。CPU 复算入口 `cullBoxFor(c)` /
  `nodeCullBoxFor(c)`（nanite-test 的 CPU 孪生读它，不再读 `resource.clusterSphere`）。
- **为什么节点级取子树并集而不是 UE 的"直接子簇并集"**：UE 依赖建树器让簇的几何包住自己的子树；C++
  工具产出的 DAG 不满足——hlod-volume L1 的根簇自身盒与直接子簇自身盒全在屏外，再下一层的并集却伸进
  屏幕（p4 根 c403：子簇矩形 x≥1142，孙辈并集 x=1092..1141）。只并直接子簇会把整条管线剔成 0（实测
  1200/950m 两个机位 p4 drawn=0，10 个簇盖着像素中心）。对嵌套良好的 DAG 两者相等。
- **证据**（hlod-volume，1142×1230，34 机位 × 三种包围体：精确盒 / 存储球立方体 / 顶点外接球立方体
  [偏大参照]）：存储球共丢 33 个簇，其中 6 个三角形盖着像素中心（分布在 4 个贴屏幕右缘的机位，
  单机位最多 2 个，一个盖 86 个像素中心）——但它们都在别的树冠后面，截图逐像素相同（>12% 差异 0 px）；
  精确盒对偏大参照：33 个机位 0 个可见簇被多剔，1 个机位出现 1 个盖 2 个像素中心的簇（p3#593），
  同机位单独复测 3 次均为 0，归因相机缓动残留。默认视角下精确盒比存储球少画 12 个整簇在屏外的 p4 簇
  （152→140），画面不变。派生盒完整性：五条管线全部可用簇的顶点越界轴数 = 0。
- **排除项**："相机移动后第一帧按上一帧 HZB 误判遮挡、割集缓存把误判冻住"——5 次平移/缩放后强制
  重割只差 0–2 个簇、0 个盖像素，不成立。
- **取证坑**：①"顶点外接球的立方体"当紧包围体会把屏外簇判成可见（外接球立方体偏大）——它只能当
  保守参照，不能当"正确答案"；②`lookAt` 后 1.4s 相机仍在缓动，两次回读机位不同会造出假的"可见缺失"，
  沉降 ≥3s 并比对 `cullInputsForTest().uvpRows`；③同页切换包围体后必须 `mapView.update()` 请求帧，
  否则割集不重算（按需渲染），对照变成空操作。
- 测试：`test/NaniteCullBoundsTest.ts`（盒 / 节点盒表驱动 + 随机包含性）、`NanitePipelineLayoutTest`
  （两张表的金值偏移）。

### HZB 判定（UE 原式）与视图槽（2026-12-05 下午落地——此前是自拟的"球投影正方形 + 1.02×/5cm 余量"）

UE 判定链（`NaniteCullingCommon.ush:594-661` + `NaniteHZBCull.ush`），`GpuCutPipeline.cullBounds` 逐步对应：

1. **Frustum**（:528-541）：`BoxCullFrustum`（正交 / 关近裁剪 → `BoxCullFrustumOrtho`）出 `RectMin/RectMax`
   （xy = NDC，z = 设备深度）；`bNeedsClipping = crossesNear || crossesFar`。
2. **像素中心矩形**（`GetScreenRect`，:69-105）：`RectUV = saturate((Min.xy, Max.xy)·(0.5,−0.5)+0.5).xwzy`
   = `(min.x′, max.y′, max.x′, min.y′)` ⟹ **`Rect.Pixels` = (左, 上, 右, 下)**，`+0.5 / −0.5` 只把中心被
   盖住的像素算进覆盖；钳到视图；`bOverlapsPixelCenter = all(zw >= xy)` → 不重叠即不可见（中心采样光栅
   下精确：盖不到任何像素中心的簇本来就画不出像素）。**坑**：`.xwzy` 读错分量顺序（把"下边行"当 x1）会
   误剔 65% 的可见簇——GPU 与 CPU 孪生同错，一致性用例查不出来，只有像素对拍（`?nopc=1` 参照）能抓。
   左 / 上缘外的盒子在这里退化成 `0 >= 0`（向零截断 `int4(−0.5) = 0`），由 Frustum 的侧面剔除负责。
3. **遮挡**：主遍（OCCLUSION_MAIN，:625-644）"HZB occlusion test against previous frame"——包围盒用
   **上一帧视图**投影（`PrevLocalToTranslatedWorld × PrevTranslatedWorldToClip`，`bSkipPrevCullFrustum = true`），
   上一帧可见且不碰近平面才测；后遍（OCCLUSION_POST，:645-659）用当前帧矩形对帧中金字塔，不碰近平面才测。
4. **`MipLevelForRect`**（:42-66）：`level = max(firstbithigh(span − 1) − 1, 0)`，`any((zw >> level) −
   (xy >> level) > 3)` 再进一级（`firstbithigh = 31 − countLeadingZeros`，TSL `countLeadingZeros`）。
5. **足迹**（`GetMinDepthFromHZB` 逐采样分支 :167-201）：所选级 x ∈ [x0, min(x0+3, x1)]、y 同理，全部纹素
   取最远表面；`visible ⟺ Rect.Depth >= MinDepth`。本仓金字塔存视轴距离 W（`BuildHZBFurthest` 的 furthest），
   同一投影下与设备深度单调对应：`visible ⟺ W_near <= max(W_footprint)`。无余量、无"投影过大不判"。
   **剔除包围体 = 簇顶点的精确盒**（UE `Cluster.BoxBoundsCenter / BoxBoundsExtent`，2026-12-17 起由
   解码顶点重建，见「剔除包围体 = 顶点精确盒」；此前用 `Cluster.SphereBounds` 的外接立方体顶替，那个球
   不保证包住顶点）。**不得用 `clusterLodBounds` 做剔除**：UE 里
   `LODBounds` 对父簇 = 生成组的组球（`ClusterDAG.cpp:1592`），可覆盖整棵树，rect 恒 300px+，HZB 粗 mip
   足迹必然混进背景 → 局部遮挡净剔除恒 0（实测 40m 盒 0 簇；修复后 60m 盒 8683→7094 簇 /
   714846→573043 三角形）。`LODBounds` 只用于 LOD 误差与 `SmallEnoughToDraw` 的
   `GetProjectedEdgeScales(Bounds.Sphere)`（`NaniteClusterCulling.usf:267/:297`，同样是 LODBounds）。
   端到端复现：`nanite-test.html?pose=far&occluder=<边长米>`，`naniteTest.occluder.setVisible(false/true)`
   做 A/B，`await naniteTest.cutReport()` 回读 `drawnClusters / drawnTriangles / occludedCandidates`；
   `?nooccl=1` 是不做遮挡判定的对照组。

- **金字塔**：最细一级 = **半分辨率 2×2 像素**（UE HZB mip 0，`Rect.HZBTexels >> 1`），之上逐级 ×2 到 1×1
  （2560×1440 = 12 级，2048² 阴影图 = 11 级）。**16px 基底在正射林地净剔除为 0**：格子越粗越容易混进一个
  更远的像素（树冠缝里的地面 / 天空），furthest 金字塔判不了遮挡。每格 = `max` 的视轴距离；空像素（清屏 0，
  UE `EmitShadowMap` 的 `DepthInt != 0`）= `HZB_EMPTY_FAR`(1e9)。
- **建塔**（`NaniteSharedCutResources.buildHzbChain`）：UE = base pass + 每 mip 一次 `AddHZBMipmapPass`；本仓
  同样的归约、每 `log2(HZB_GROUP_SIDE)+1` 级一次派发（一线程一个方块：`side² × 4` 次独立读进寄存器后块内
  取 max）。`side = 8`（256 读 / 14,400 线程）比每级一派发还慢（3.6ms vs 2.16ms，寄存器压力 + 线程太少），
  `side = 4` 持平或略好。**派发数才是主要成本**：本机一次 compute 派发约 30–60µs（GPU 侧），
  `renderer.compute` 的 CPU 侧只有 5µs。
- **深度 → W**（three r187 的 reversed / 非 reversed 投影矩阵都成立）：透视 `W = e14 / (depth + e10)`，
  正交 `W = (e14 − depth) / e10`；盒最近点：透视 = 8 角点最小 clip.w，正交 = `(z − e14) / (−e10)` 取 z 两端小的。
- **视图槽**：`NaniteSharedCutResources` 一份合并缓冲 `[槽 (w,h,base)×级数 + 格子][下一槽…]`，内核经
  `uHzbOffset` 读激活槽（切槽只改 uniform，不重编内核）。槽 0 = 主视图（**纹理来源**：上一帧场景深度，
  每帧重建）；阴影视图 = 级联相机 → 槽 1..N（**光栅深度来源**：`PostHzbSource.depthWord`），`postInPlace = true`
  ——帧中 HZB 与主遍读的金字塔**同址**（UE 阴影图集的 `PreviousOccluderHZB` 与 `AtlasHZB` 同出
  `RasterContext.DepthBuffer`）。`slot.built` = 最近一次建成时的深度约定（主遍必须用建成时的投影），
  缓冲重建（新槽登记）会清掉全部槽的 `built` → 阴影首帧不做遮挡。
- **上一帧视图**：实例表 `INSTANCE_PREV_UVP`（步长 45 → 61）= 本槽上次运行时该实例的 LocalToClip，按
  `matrixWorld` 对象身份对应（`m_prevUvpBySlot`：阴影视图管线被各 cascade 轮流使用，上一帧视图必须按槽
  分开记）；没有历史的实例取本帧的。
- **坑**：①`prepareInstances(..., occlusion = null)` 的"宿主已选槽"不能靠传 `undefined`——缺省参数会把
  显式 `undefined` 换成默认值，阴影视图每帧被重置到槽 0、级联金字塔永远建不起来（用导出的哨兵
  `OCCLUSION_FROM_ACTIVE_SLOT`）；②像素矩形的视图尺寸取自 `GpuCutPipeline.m_uViewSize`（`prepareInstances`
  的 `viewportWidth/Height`），不取 HZB 来源——遮挡关闭 / 纯硬件阴影视图也要按像素中心剔除，取自来源会在
  遮挡关闭时留下 (1,1) 把右半屏剔光；③帧中 HZB 基础内核像素下标曾写成 `py·height + px`（非正方形视口下
  整座塔读错位、在界内不越界所以静默）；④深度写出三角的行Stride 同理用宽度；⑤`readbackForTest` 的
  `hzbAttr` 开头是 `levelCount × 3` 个 float 的表，伪造 / 改写格子要跳过它。
- 用例（`hzb-kernel-tests.ts`）：`hzbExact`（主视图上一帧金字塔伪造常量 72m：1147 候选 + 40948 主遍记录
  与 CPU 重算逐条一致；再对真实金字塔复核）、`hzbPrevView`（相机俯仰 1.5° 后的第一次重跑：判定必须与
  "上一帧视图"一致，且与"当前视图"的判定有差异）、`shadowHzb`（阴影金字塔 11 级全部 == 深度缓冲的 CPU
  归约）、`shadowOcclusion`（伪造上一帧全遮挡 + 帧中全不遮挡：主遍零发射、后遍找回 == 无遮挡参照割集）、
  `shadowHzbExact`（正交级联相机下真实金字塔 + 伪造常量 3451m 两轮逐条一致）。karma
  `NaniteCullingRulesTest` 钉 CPU 孪生：`mipLevelForRect`（手算 + 穷举 / 随机"最低可覆盖级"性质）、
  `getScreenRect`（(左,上,右,下)、像素中心、钳制与左右缘不对称）、`hzbVisible`。
- **开销**（无界面粗测，2560×1440，`sw=1&shadows=1`，295 帧）：不开遮挡约 70–107 帧超 25ms；全开约
  88–148 帧（阴影帧每级联多 5 次分箱 + 4 次建塔 + 后遍）。本机这个场景里阴影视图候选为 0（稀疏树木沿
  光方向互不遮挡）、主视图约 31 个候选——两遍遮挡在这里是纯开销，但结构是 UE 的。

### WPO（UE 材质 World Position Offset，2026-12-05 落地）

- 依据：实例级 `bEnableWPO = bEvaluateWPO && bIsVisible`、带距离关闭（NaniteCullingCommon.ush:486-505）；
  根候选节点带 `NANITE_CULLING_FLAG_ENABLE_WPO`（1<<3）子节点继承（NaniteInstanceCulling.usf:429-432）；
  节点 / 簇的 `Bounds.BoxExtent += LocalWPOExtent`（= |MaxWPOExtent × InvNonUniformScale|，只在启用时，
  NaniteClusterCulling.usf:168-169、:459-465——**节点级也要外扩**）；光栅 `bEvaluateWPO = Flags & ENABLE_WPO`，
  `TranslatedWorld = LocalToTranslatedWorld × pos; += WPO; clip = TranslatedWorldToClip × TranslatedWorld`
  （NaniteRasterizer.usf:446-450/:795-820，硬件 :2623-2645）。位移是**世界空间**、加在模型变换之后。
- API：`NaniteSystem.setWorldPositionOffset(asset, NaniteWpoDefinition | null)`（`{ offset(vertex) => vec3,
  maxExtent }`，`vertex = { positionLocal, positionWorld, instanceIndex, time }`，`NaniteWorldPositionOffset.ts`）；
  实例级 `NaniteMesh.worldPositionOffset` / `worldPositionOffsetDisableDistance`；实例表 `INSTANCE_WPO_*`
  （外扩量、距离²、上限²：−1 不求值 / 1e30 不限 / 禁用距离²）。
- 三处求值同一张 TSL 图：软件内核 `If(wpoOn)` 分支（`clip = uViewProj × (model × pos + wpo)`）、硬件 /
  阴影 / 后遍批处理材质的顶点阶段（`castShadowPositionNode` 同用位移后位置）、resolve 的片元阶段
  （`worldPosAt` → 裁剪坐标 = `cameraProjectionMatrix × cameraViewMatrix × world`、阴影查找位置）。
- **语义要点**：外扩盒以**未位移**的簇为中心（位移方向任意，盒要覆盖两种可能）→ 贴边外一个外扩量之内的
  簇都会被保守发射、由光栅裁掉；"位移背离视锥"不等于"不发射"，只有图元不求值才不发射。
- 坑：被 WPO 图多次消费的节点要 `.toVar()`；测试里移动 NaniteMesh 的 `position` 在父节点（锚点）坐标系，
  世界位移要用 `parent.worldToLocal`；实例按距离重排会改变表下标（奇偶类钩子按重排后的下标判定）；
  `cameraProjectionMatrix` 在 `NaniteSoftwareRaster` 里原本没导入。

### SpeedTree 风通道切片（2026-12-06 A1~A3 落地；A4 待做）

- 通道格式（8 f32/顶点 = UE 导入表逐行核过，SpeedTreeImportFactory.cpp:2742-2776）：
  `[枝权重(UV2.x), 枝方向打包(UV2.y), 锚xyz(UV4.y/UV5.xy), 叶缩放(UV6.x), 生长向打包(UV6.y), 涟漪向打包(UV7.x)]`。
  glb.ts 按 TEXCOORD_2 有无判整资产走风通道（缺通道补零）；nanite.ts 合并段任一段有→合并段全有。
- 量化分页 24B/顶点：权重/叶缩放 u8、锚点 u16×3（簇局部 min+scale）、**三个打包方向 f32 UE 原值**
  （shader 端 UnpackNormalFromFloat 逐字保留零偏差——u8 直存打包值会把 dz 键 0.0625 的精度炸没）。
  meta.hasWind；NaniteResource.wind() 镜像 8 f32（池同布局），随页解码 addUpdateRange ×8。
- 全层预设 `compileSpeedTreeWind`（NaniteWorldPositionOffset.ts）+ 移植函数 `NaniteSpeedTreeWind.ts`
  （UnpackNormalFromFloat/TrigApproximate/Oscillate/Turbulence/Twitch/RotationMatrix/SimpleBranchWind/
  DirectionalBranchWindFrondStyle/BranchWind/LeafRipple/LeafTumble/LeafWind 全函数；旋转矩阵用三行
  vec3 dot 组合，不碰 TSL mat3 元素序）。调度 = MaterialTemplate:2863-3030：叶层（leafScale>0 数据
  驱动几何门控，GLB 链无 .srt GeometryType 标注）→ 枝层（全部几何）→ 全局（preserveShape 作用于
  层叠后位置，fLength 取入口长度）。C++ DAG 侧 serializeSections 风块在 c609ebf4（hasWind 旗标逐位对账过）。
- STData 旋钮默认 = UE 构造器默认（SpeedTreeWind.cpp SParams/SBranchWindLevel/SWindGroup）：
  曲线距离/依附/whip 全 0 = 枝叶层静止；**UE 的运动值来自 .srt 资产，宿主旋钮是它的对应物**——
  禁止自创"典型值"。频率默认 0 → 振荡时间静止（常频率下 time×频率 等价 UE 逐帧积分）。
- 三处求值点（软光栅内核/阴影遍/硬件顶点段）经 `NaniteWpoVertex.windA/windB/instanceLinear` 供给；
  hasWind 资产 applyWindSwayIfPresent 自动编全层预设。**回归坑**：类字段初始化按声明序——
  m_speedTreeUniforms 引用的 uWind* uniform 必须声明在它之前（实机 vec4 Invalid parameter 四连）。
- **A4 待做**：烘带通道的测试 GLB（TEXCOORD_2/4/5/6/7）→ 全层动画对账用例（f64 CPU 孪生逐层
  比对 Global/Branch/Leaf 位移）。

### resolve 逐像素材质查表（2026-12-10 Linden 白叶根因）

- `NaniteSoftwareRaster.triangleMaterial` 旧实现用 `Loop({ end: runCount })`（end = storage 读节点）
  动态扫簇的材质 run。该循环在本机 WebGPU 的片元着色器里**一次都不执行**（compute 内核里正常），
  `found` 恒 0 → `mat` 恒 0，所有像素按材质 0（`Cap_03` 灰白贴图）解析：远景/粗 LOD 叶子发白，
  纯软件近景也白，硬件模式正常（硬件按材质分段画）。
- 修复：在 `Fn` 内做 **JS 侧固定展开**（`for k < 8` + `If(k < runCount)`，UE 每簇材质 run ≤4），
  结果 `.toVar()` 一次求值；`If` 不能脱离 `Fn` 直接在 JS 里调（会命中 null builder：
  `Cannot read properties of null (reading 'If')`）。
- 判定口径：不要只看画面——GPU 回读 vis payload 解出的 `(cluster, tri)` 与 CPU run 表一致
  （例：c=69 tri=75 → mat3），说明数据/UV/贴图都对，错在 shader 查表；`?viz=` 探针必须保留
  `discardCheck`，否则全屏网格互相覆盖会误判成"贴图采样白"。
- 回归：纯软件 5m 近景 + 50m 500 实例森林均绿色；帧 16.7–16.9ms（改前 16.8ms）；
  `nanite-gpu-tests` 15 通过 / 0 失败 / 9 跳过。

### 全局风宿主接线（2026-12-11）

- `MapView` 新增公开访问器 `naniteSystem`（此前 `m_naniteSystem` 私有，连引擎测试页都靠
  cast 私有字段调 `setWind`）；`NaniteSystem` 新增 `wind` 回读 getter（`{directionDeg,
  strength, speed}`，后端未建时给缺省 = 关风/速度 1.3），`NaniteRenderBackend` 接口加可选
  `getWind?()`，`NaniteRenderer` 实现之。宿主链路：`RenderingConfig.wind` →
  `MapRenderEngine._applyRenderingConfigSync` → `naniteSystem.setWind`。
- 作用域语义不变：`setWind` 只影响声明 `mesh.windSway` 的资产；风强 0 = 参与实例走非 WPO
  路径、与静止逐位一致。摆幅参数（swayMagnitude 等）是**资产级**语义（风图按资产指纹
  缓存），工具箱侧组件面板只暴露 bool 开关，参数留引擎默认。

## 场景 pass 视图 / 次级修复 / HZB 容量（2026-12-13~14 落地）

### Nanite 视图 = 场景 pass 分辨率（FSR 下黑树冠 / 整片缺失的根因）

- **规则**：一帧的 Nanite 视图像素尺寸 = **场景 pass 渲染目标的尺寸**，不是绘制缓冲。
  `NaniteViewSize.ts` 的 `resolveNaniteViewSize(drawingBufferW, drawingBufferH, scenePassSize?)`
  裁决：整数量向下取整、缺失 / 非有限 / 空回退绘制缓冲、结果再 `min(绘制缓冲, scenePass)`
  （视图是可见性缓冲的子矩形，永不超过它）。`NaniteFrameState.scenePassSize`（`NaniteSystem.ts`）
  由 `MapView.updateNaniteInstances` 填：本帧先 `ViewRenderManager.prepareScenePassResolution()`
  定下比例，再 `getScenePassSize()` 读尺寸（见 `postprocessing-vrm.md`）。
- **可见性缓冲仍按绘制缓冲分配**（UE 的 `RasterContextSize`）：动态分辨率改比例时只改
  `m_viewport`，缓冲不重建。软光栅写行 stride 与 resolve 的 `pixelIndex` 取**可见性缓冲宽度**
  （`NaniteSoftwareRaster` 的 `m_vis.width`），不是视图宽度——视图是子矩形，两者不能混用。
- **割的 LOD 比例由视图自身像素尺寸推导**（UE `FPackedView::UpdateLODScales`，
  NaniteShared.cpp:195-202：`ViewToPixels = 0.5·ViewToClip[1][1]·ViewSize.Y`），所以视图尺寸
  一变就必须重割（`k` 在 `prepare` 里逐帧重算，不能缓存成编译期常量）。
- **机制**：场景 pass 半分辨率时，旧代码按显示尺寸建视图——resolve 以渲染目标像素寻址
  显示尺寸的可见性缓冲，只读到它的左上角（软件层被放大并整体错位），同时割集为从未
  光栅化的像素过度细分。
- **实测**（2560×1440）：同页模拟（`/tmp/nanite-audit-runtime/RESULTS.md` §10）比例 0.5 时
  绘制三角形 3,034,993 → 1,712,626（−43.6%）、GPU 32.0 → 20.0 ms、36.4 → 57.2 fps；落地后
  复验（`/tmp/nanite-verify-runtime/RESULTS.md`）割集逐位复现 21,852 簇 / 1,712,626 三角形，
  覆盖回到全分辨率参照（树冠黑像素 97.7% → 74.9%，全分辨率同口径 74.7–76.5%，剩余为天空
  背景）；比例 1.0 逐像素 no-op（flat-red 0.000% 像素 >8/255）。
- **不得破坏**：任何按 texel 寻址场景 pass 的消费者都用场景 pass 尺寸；可见性缓冲的**分配**
  尺寸不跟它走（否则动态分辨率每变一档就重建缓冲）。

### 五项次级修复

- **风记录偏移**（`NaniteResource.decodeClusterVertices`）：风记录从**整条基础记录之后**
  开始 = 12 B 基础记录（位置码 + 打包法线）+ 可选 4 B UV，不是只跳 UV 对。生成侧同序
  （`quantize.cpp` 的 `EncodeClusterVertices`：`byte += kVertexRecordBytes` →
  `byte += kVertexUvBytes` → 风字段）。测试 `test/NaniteResourceWindTest.ts`。
- **无预算也出页统计**（`NaniteStreamingStats.ts` 的 `sumNaniteStreamingStats`）：统计与
  `pageByteBudget` 无关（按资产去重；当前实例集 + 仍持页的历史资产）。`NaniteSystem.evictIfNeeded`
  先结账再按预算早退——旧实现预算 0 时直接 return，HUD 永远 `页 0/0`。测试 `NaniteSystemTest.ts`。
- **空场景冻结**（`NaniteRenderer.deactivate`）：最后一个实例离开时 `NaniteSystem` 只调它一次
  （`m_backendActive` 门控），隐藏全部 resolve 网格 / 段根 / 阴影深度网格并清实例状态；
  此后的空帧不再进后端。`dispose()` 摘除每个 Nanite 网格（resolve 网格挂在帧场景根、段根归
  渲染器）。测试 `test/NaniteRendererLifecycleTest.ts`。
- **实例收集的可见性语义**（`collectNaniteInstances.ts`）：`visible === false` 的节点整棵子树
  不收集（three 的 project pass 与 UE `bVisible` 同义），`MapView.updateNaniteInstances` 用它
  替代裸 traverse。测试 `test/NaniteInstanceCollectionTest.ts`。
- **页位图代数**（`NaniteResource.pageBitmapGeneration`）：`markPageLoaded` / `unmarkPageLoaded`
  各 +1，给"按页位图变化门控上传"的消费者一个不会漏掉同一帧内 驱逐 + 重解码 的信号
  （位快照比较会漏：位又复原了，`clusterArenaBase` 却变了）。消费者 =
  `NaniteCutPipeline.refreshAvailability`（P2，见下）。测试 `test/NanitePageGenerationTest.ts`。

### HZB 容量布局（stage 2a + 2b，2026-12-14 落地）

- **纯模块** `NaniteHzbLayout.ts`：`HZB_BASE_TILE = 2`（mip 0 半分辨率，UE
  `NaniteHZBCull.ush:97-101`）、`hzbLevels`（逐级 ceil 减半到 1×1）、`hzbLevelCount`、
  `hzbFloatCount`、`hzbActiveEnd`、`hzbActiveFits`。每座金字塔前 `3 × 级数` 个 float 是
  `(w, h, base)` 表，格子紧随其后。
- **容量分配**：`NaniteCutPipeline` 的 `HzbSlot` 增 `capWidth/capHeight`（只增不减），存储按
  容量 `hzbFloatCount(cap)` 分配、活动视图只是它的子矩形；`rebuildBuffer()`（布局 / 偏移 /
  新属性 + 新节点）与 `rebuildSlotKernels(i)`（该槽建塔内核）拆开，只有槽集合或容量变化才
  走重建。
- **`setSlotSource(renderer, slot, source, rasterContext?)`**：`rasterContext` = UE
  `FPackedViewParams::RasterContextSize`（NaniteShared.cpp:291-297）。容量 =
  max(活动深度尺寸, raster 上下文提示)。**纹理槽的键 = `${samples}#${tex.id}`，尺寸不进键**：
  同一纹理的活动尺寸在容量内变化只写活动级表（`writeLevelTable`，≤ `3 × 级数` 个 float 的
  ranged `backend.updateAttribute` 上传），容量、缓冲对象、内核全部保留；来源对象 / 采样数
  变化只重建该槽内核。
- **容量派发的建塔内核**：派发数 / 分组数按容量级数固定，每级体与每个 store 以 `uHzbLevels` /
  活动级表门控（`activateSlot` 写 `uHzbLevels / uHzbViewW / uHzbViewH`）；更粗的容量行保持 0，
  内核按活动级数不碰。
- **接线（stage 2b，已落）**：`NaniteRenderer` 在三个调用点传 raster 上下文：主视图
  `prepareInstances(...)` 传 `{ width: m_drawingBuffer.x, height: m_drawingBuffer.y }`
  （UE `FPackedViewParams::RasterContextSize` = 绘制缓冲）；合并阴影 `prepareViews(...)` 与
  单视图阴影 `prepareInstances(...)` 传阴影图尺寸（阴影槽容量恒等于活动尺寸）。于是主视图
  HZB 容量 = 绘制缓冲，FSR 改场景 pass 比例时容量不变：**深度尺寸变化 = 一次级表上传
  （≤144 B），不重建内核 / 缓冲**；纹理对象或采样数变化只重建该槽的建塔内核；只有容量增长
  （窗口变大）才重建缓冲。
- **页可用性上传门控（P2，已落）**：`NaniteCutPipeline.refreshAvailability(renderer)` 以
  `resource.pageBitmapGeneration` 为门（`m_availGeneration`），只在页集合变化时派生，并用
  `uploadUintsRanges(renderer, ranges)` 显式 ranged 上传三个区间 `[m_uAvail, +n)`、
  `[m_uGroupResident, +groups)`、`[m_uArenaBase, +n)`。实测空闲时该缓冲的 `queue.writeBuffer`
  696,900 B/帧 → 0，整帧写流量 735,752 → 38,852 B/帧。
- **帧中 HZB**（非同址模式）仍是独立缓冲、按自身来源尺寸重建（没有"活动 < 容量"状态）。
  重建键 = 光栅缓冲身份 + **它的**尺寸（`source.width × source.height` = 可见性缓冲 = 绘制
  缓冲，FSR 改比例时不变）+ 场景深度的纹理编号；不在键里的只有**场景深度纹理的尺寸**——它走
  `uPostSceneW / uPostSceneH`，FSR 跨 1.0 只换这两个 uniform，不重编帧中 HZB
  （`setPostHzbSource` / `postSceneInput`）。`m_lastRasterContext` 只是诊断 / 单测读取
  （断言"活动视图落在容量内"），生产路径无消费方。
- **容量化后的测试口径**：页内 `forgeMainPyramid`
  （`flywave-examples/src/nanite-test/hzb-kernel-tests.ts`）把整份容量填成常量、只校验活动区间
  `[容量表长, activeFloatCount)`；CPU 参照仍按级表索引格子，检查没有变弱。
- **UE 参照**：`SHADER_PARAMETER(FVector2f, HZBSize)`（NaniteCullRaster.cpp:534）与
  `TexelSize = (1 / HZBSize) * exp2(MipLevel)`（NaniteHZBCull.ush:138-139）——extent 是逐帧
  uniform，布局是数据。设计与不变量证明见 `/tmp/nanite-hzb/DESIGN.md`。

### HZB 端到端复验（2026-12-14）

口径：2560×1440、默认页配置、干净机、3 次取中位数。

- 空闲 30.06 fps / GPU p50 24.6 ms（全部修复前 30.0 fps / 27.7 ms）；yaw 12°/s 58.0 fps /
  18.7 ms（全部修复前 35.7 / 30.4）；yaw 60°/s 58.3 fps / 17.99 ms（全部修复前 38.3 fps）。
- 8 s 滚轮缩小：rAF 间隔 >80 ms 的帧 = 1（103.5 ms，割管线分块创建那一帧），其后 0
  （全部修复前 6 次停顿 273–475 ms，p99 446 ms）。队列延迟 p50 3.7–5.1 ms。
- **结果不变**：HZB 改动前后割集逐位一致（默认机位 21,852 簇 / 1,712,626 三角形；静态 vs
  动态、端到端遮挡 bench 逐位一致；GPU suite 11/4/9，同样四个失败）。
- **开销**：容量派发 vs 活动尺寸派发的成对 A/B（比例 0.5）差 −1.24 / +2.02 / +1.22 ms，符号
  不一致——没有确立材料性开销。

### 新坑（2026-12-14 实查）

- **storage 属性的 `addUpdateRange + needsUpdate` 是否到 GPU，取决于该绑定组这一帧是否刷新**：
  three r187 的 `Bindings.updateForCompute` 只在 `nodes.updateGroup(binding)` 为真时轮询 storage
  属性。实测两条对照：HZB 级表的绑定组在静态机位下不刷新（改表后 2.4 s GPU 上仍是旧表，
  改用显式 ranged `renderer.backend.updateAttribute` 修复）；页可用性缓冲每个非缓存帧都刷新
  （它与割内核同组，`prepareViews` 每次触碰 `instanceTableAttr.needsUpdate`），所以旧路径
  没有变陈旧。规则：绑定组可能保持安静的 storage 属性不要依赖隐式轮询，显式 ranged 上传
  （`updateAttribute` 自己清 ranges、不动 version；无 backend 时退回 `needsUpdate`）。见
  `NaniteCutPipeline.writeLevelTable` / `uploadUintsRanges`。
- **TSL `If(cond, callback)` 的 callback 在树构建时才执行**，门控值是 uniform 也一样：闭包
  捕获的循环变量读到的是**循环结束后**的值（实机 `grid[3][0] undefined`）。每轮要把当轮的
  值钉成常量（`const levelGrid = grid` 之类）再进闭包。
- **`@ts-nocheck` 文件不在 tsc 的视野里**：`NaniteRenderer.ts`、`NaniteSoftwareRaster.ts`、
  `NaniteCutPipeline.ts`、`ViewRenderManager.ts` 顶部都是 `// @ts-nocheck`，`tsc -b` 对它们
  **不报任何错**（实例：`NaniteRenderer.update()` 里重复声明 `const view` 一路通过 tsc，最后
  只有 dev-server 的 webpack 覆盖层抓出 `Module parse failed: Identifier 'view' has already
  been declared`）。这四个文件的验收门 = dev-server 编译状态 + 运行时检查，不能拿 tsc 静默
  当通过。

### 已知遗留（2026-12-14，均未修）

- **天空/背景球速度 ~0.3 NDC（~390 px）**：three 的 `Background` 用
  `SphereGeometry(1,32,32)` + `w=0` 视空间位置画天空（`Background.js:104-133`），
  `positionLocal` 是单位球上的点 ⇒ 共享速度节点把它当 1 m 处的世界点，平移项被放大
  （实测 depth=0 像素 0.16–0.39 NDC，中位 0.336；正确的天空速度≈纯旋转项）。只在背景
  像素上（pickId=0、depth=0），与 Nanite 无关；修它要碰 three 私有的背景网格材质
  （`renderer._background.get(scene).backgroundMesh.material` 的 `mrtNode`），未做。
- **第 257 个同资产实例触发割管线分块**：`m_maxInstances = 256`（`NaniteRenderer.getPipeline`
  按 `floor(slot / m_maxInstances)` 追加 `GpuCutPipeline`），出现时恰好一帧：130.3 ms 主线程
  停顿、81 次 `createBuffer` / 17.9 MB、28 个 compute pipeline + 3 个材质程序重建
  （2026-12-14 复验；修复设计正在起草）。
- **空闲仍 30 fps**：页面自己的 tick 调度隔帧渲染（见本文「本引擎的派发陷阱」的 `nanite-test`
  tick 条），且空闲 GPU p50 24.6 ms 仍高于 16.7 ms 预算；未进一步调查。
- [已修 2026-12-17] **剔除包围体是簇自身几何球的外接立方体**：UE 用逐簇精确盒；C++ 构建的
  `clusterSphere` 不包全部顶点（hornbeam 479/697 簇）。现由解码顶点重建精确盒，见
  「剔除包围体 = 顶点精确盒」。它不是黑树冠的成因（后者由视图尺寸修复解决）。
- **帧中 HZB 在场景 pass 小于绘制缓冲时没有场景深度**（`NaniteRenderer.buildPostHzb` 只在
  深度图尺寸 == 目标尺寸时并入 `sceneDepth`）：预先存在的限制，视图尺寸修复后仍如此。
- **HZB mip 0 没按 UE 向上取到 2 的幂**：UE 是 `RoundUpToPowerOfTwo(ViewRect.Width())`
  （SceneTextureReductions.cpp:132-139），本仓逐级 ceil 减半——预先存在的布局偏差，刻意不动
  （改了会动遮挡结果）。

## resolve 材质标签（2026-12-17：28 个全屏 pass 的丢弃判定降到 1 次 storage load）

- **问题**：resolve = 每材质一个全屏三角形 pass（complex 28 材质 → 28 pass）。旧
  `discardCheck` 在每个像素上重跑「可见簇记录 → `decodeTriangle` → `triangleMaterial`
  8-run 展开查表」（≈15-20 次 storage 读）。裸台架实测 @720p 单 complex GPU 帧 9.9ms：
  28 个 resolve pass ≈4.5-5ms（0.167ms/pass，随 pass 数线性）、软光栅 compute
  ≈1.85-2.6ms、硬件段 ~0.3ms；同机位 GLB 参照 2.5-3.2ms。
- **修法**：`NaniteVisibilityBuffer` 增加单缓冲 `tagAttribute`（u32/像素，无 parity 半区），
  编码 `((pipelineId + 1) << 12) | (material + 1)`（0 = 未覆盖）。光栅载荷遍的深度胜出者
  随 payload 一起写 tag（`emitRasterTriangle` 的 payload 分支，tag 由 `buildRasterKernel`
  按 `group`= 材质号经 `resolveTagOf` 生成）；`flipAndClear` 的清屏内核顺手整张清 0。
  resolve 材质在 `depthNode`（WGSL 片元入口第一个输出，Fn 内）先做 tag 比较
  `Discard(tag != expected)`，之后才读可见性缓冲深度/解码/着色；colorNode 的
  `discardCheck` 复用同一 `tagVar` 兜底，tag 路径不再把 `triangleMaterial` 展开进着色器。
- **效果**：单 pass 0.167→0.037ms（@720p 同机位 28 pass 总价 ≈4.7→≈1.0ms，GPU 帧
  9.9→6.1ms）；画面等价（台架截图像素 diff 均值 0.36/max 15，客户页 WGSL 确认
  `if (tag != 4097u) discard;` 在片元入口）。客户页（1365×1074 关阴影，7 GLB + complex
  nanite）旧 vendor p50 19.4ms≈52fps → 新 vendor p50 16.6/p90 17.9ms≈60fps（nanite 关
  16.7ms）。
- **边界**：融合路径（atomic-vec2u-min-max）原子写没有逐像素胜负判定点，
  `tagWrite/tagRead = null`，resolve 回退旧的材质查表丢弃链（该设备行为不变；本机 Metal
  无该特性，走两遍回退路径）。载荷遍 payload 与 tag 是两次独立 atomicStore，深度位完全
  相同的平局像素理论上可能跨三角形配对（旧路径本身对平局也无确定性）；截图对比未见异常。
- **验收提示**：ruoyi-ui Vite 的 `vite/plugins/vendorAssets.ts` 开发中间件把去品牌化后的
  vendor 模块缓存在进程内 `textCache`，替换 `fastengine/vendor/flywave-gl/dist` 后必须重启
  该 dev server 才会加载新产物；页面/标签页刷新无效。
- **二次手术（同日）——空组派发 + 空材质 resolve 跳过**：
  - `GpuCutPipeline.m_binGeneration`（`dispatchBinning`/`dispatchPostBinning` 递增）+
    `NaniteSoftwareRaster.updateGroupMasks`：分箱代数连续两帧不变（割缓存命中）时用
    `renderer.getArrayBufferAsync` 异步回读 `binMetaAttr` / `binMetaPostAttr`
    （`[ClusterOffset, SWCount, HWCount]`）生成主/后遍组掩码；代数变化立即视为掩码失效
    （保守全量派发），回读在途时代数又变则丢弃重试。派发时跳过 SWCount=0 的组内核
    （空组 0-workgroup 间接派发仍要切管线/绑组：complex 30 组×2 遍 + 后遍 60 个空派发实测
    ≈1.8ms GPU），后遍全空时整批 `dispatchPost` 直接返回。
  - `applyResolveMask()`（`NaniteRenderer.update` 点亮 resolve 网格后调用）：按掩码隐藏
    主/后遍 SWCount 全 0 的材质 resolve 网格（complex 28→6 个可见；被隐藏材质不可能有可见性
    缓冲像素，硬件路由段直接绘制不经 resolve）。运动帧掩码失效保持全可见。
  - 效果（@720p 裸台架单 complex）：GPU 帧 6.1→**3.1ms**（p90 2.7；同机位 GLB 3.2ms /
    p90 2.5ms → GPU 持平）；compute 批量 CPU 0.22→0.13ms、后遍批整批省掉；客户页
    1365×1074 关阴影 ON/OFF rAF p50 均 16.7ms（外层 CPU 5.39 vs 4.40ms、scene self
    3.78 vs 3.00ms、draw +6、GPU p90 17.5-18 vs 17.6ms）。
- **三次手术（同日）——相机运动掉帧（掩码失效回退）**：
  - 现象：连续移动相机时 `binGeneration` 每帧递增，CPU 组/材质掩码失效 → 28 个 resolve 全屏
    pass + 121 个 compute 派发全部恢复 + 割管线每帧重跑：客户页 rAF p50 17.7 / p80 19.5 /
    p90 21.4 / p99 42.1ms（均 54fps），静止 16.6ms。
  - `NaniteSoftwareRaster` 合并光栅内核：普通组（OPAQUE 双面非 MASK、非 BLEND）逐组内核
    代码同构，仅组号不同（binMeta 偏移 / resolve tag）。`m_plainKernelEnabled` 时主/后遍
    各只保留一个合并内核（`buildRasterKernel(pass, post, merged=true)`）：帧头 1 线程前缀
    内核把普通组 SWCount 写进排他前缀表与合并间接派发参数（主/后遍各一套，经
    `createIndirectStorageAttribute` 声明用途），合并内核按 workgroup id 二分前缀表得到组号
    与组内条目号；resolveTag 运行时按组号计算。BLEND 组不再建内核；MASK/单面组保留逐组内核；
    CPU 掩码只再用于这些例外组与静态 resolve 隐藏。
  - resolve GPU 早退：resolve 材质 `vertexNode` 读取 `binMeta/binMetaPost` 的 SWCount，主+后遍
    全 0 时把全屏三角形塌缩成零面积退化三角形（`select(active, vec4(ndc,1), vec4(0,0,0,1))`），
    光栅阶段直接丢弃、无 fragment；计数是本帧分箱刚写的 GPU 常驻数据 → 零 CPU 回读延迟，
    相机运动中同样有效，无需陈旧掩码。
  - 效果（客户页 1365×1074 关阴影）：移动中 rAF **p50 16.7 / p80 17.3 / p90 18.1 / p99 25.4ms
    （60fps 均值）**，静止 16.6/p90 17.1；移动 CPU compute 0.67→0.32ms/帧（dispatch 数
    121→≈6），GPU p50 19.7→17.4ms；裸台架 raster diag 计数逐位相同、截图 3D 区 diff 均值 0.36。
- **运行时新增 nanite 的首帧编译与预热上下文（2026-12-18，客户系统 + 2K 台架核对）**：
  - 运行时加一个 complex.nanite 首帧实际编译 88 份独立克隆材质（28 resolve + 主/后遍硬件段各
    30），首帧 `manager.render` ≈860ms（`updateNaniteInstances` 另有 107–128ms 长任务）。现有预热
    盖不住：boot 预热首帧后不重启、`NaniteRenderer.prewarm` 只走 HLOD、增量预热在首帧之后。
  - 裸 `renderer.compileAsync(scene, camera)` 以画布上下文（context id 0）建渲染对象：与真实
    scene pass 的 RenderTarget/MRT 缓存键不一致（编不到真管线）；速度 MRT 开启（`aa=fsr`/`taa`）
    时，resolve 材质的材质级 `mrt({velocity})` 在非 MRT 目标上整个取代输出（three r187
    `NodeMaterial.setup`：有 renderer MRT 才 `mrt.merge`），片元零颜色输出 → 每个 resolve 材质一条
    `Async render pipeline creation failed`（2K 台架 64 条；`smaa`/`none` 为 0；标签里的数字是
    `material.id`）。画面不受影响（真实 MRT 上下文管线正常）。正确入口 = `PassNode.compileAsync`；
    原型把首帧 860→193ms，但 async 编译墙钟 1.5–3.4s（`NodeBuilder.buildAsync` 逐 stage 等
    rAF），未合入；副本在 `/tmp/nanite-prewarm-experiment/`。
  - 稳态现状（三次手术后 vendor，客户页关阴影）：nanite 开/关 外层 CPU 5.39 vs 4.40ms、GPU 持平
    → 每帧净成本 ≈1ms CPU；减材质的稳态收益上限即此量级，大头收益在首帧编译。
  - 成本测量口径坑：被遮挡的 IAB 标签页 rAF=0（截图只能唤出一段冷帧）、`renderSync()` 帧不含
    瓦片/锚点对象（整帧 3 个渲染对象、nanite 0 draw），都不能当稳态口径；须页面可见且
    `compileStatus.phase === 'done'` 之后量。
- **四次手术（2026-12-18）——resolve 共享图（编译墙）**：
  - 机制（三段源码 + 页面实测钉死）：three r187 `Node.customCacheKey()` 返回节点实例
    id（Node.js:741）并经 `NodeMaterial.customProgramCacheKey()`（:428）递归进材质缓存键
    （RenderObject.js:807 逐属性走查 + 图 hash）。resolve 旧版逐材质新建整张图 → 64 份
    材质互异键 × 26 渲染上下文 = **1664 个 builder 状态 / 128 份唯一 WGSL**，每份各跑
    一次 3~4 万字符 WGSL 生成（首帧 +860ms 主体）。**常数→uniform 无效**（键里有
    id，跟值无关）；共享绑定从首成员克隆（NodeBuilderState.createBindings）→ 强行改键
    而数值不走材质通道会绑错材质。
  - 改法（`buildResolveMeshes` 类共享重构）：材质按特征签名（alphaMode/map 有无/
    normalMap+format/doubleSided/金属度等四槽位贴图有无）分**特征类**，每类只建一份
    节点图，成员槽位共享同批实例；逐材质数据全走 `materialReference` 属性通道——tag
    （`naniteResolveTag`，组号从 tag 低 12 位解出，避免 0 值属性把组 0 拆类）、texel
    尺寸（`naniteTexelSize[槽位名]`，raster() 每帧按贴图加载刷新）、alphaCutoff、opacity
    （屏幕门）。贴图通道：`materialReference(prop,"texture",stub)` 借 stub 过
    `setNodeType` 的引用判空（此时内部即 TextureNode，可 `.level(mip)` 显式采样），随后
    `material=null` 还原按渲染对象取值（updateType=OBJECT，updateForRender 每渲染对象
    用其材质刷新——GLB 66 材质共享 10 份 WGSL 即此通道）。再钉
    `customProgramCacheKey = () => 类签名`：没有它，属性走查的数值 0/非 0 归并
    （metalness=0 vs 1 等）仍把同类成员拆成异键、对同一份 WGSL 各自重跑生成。
  - velocity MRT（每类一份 mrtNode，`ensureResolveVelocityMrt`）/ 屏幕门 dither（每类
    一份、底透明度走 materialReference("opacity")，`screenDoorFade` 接受 Node 底值）同步
    类化；工厂遗留节点槽位在成员创建时清除（不同工厂实例会碎键）。
  - 效果（2K 台架 complex+gate，aa=fsr，同机位同口径）：resolve builder 状态
    1664→**240**（=6 类 × 渲染上下文，−85%）、唯一 WGSL 128→**6**（连跨资产共享）；
    boot 预热画布上下文的非法管线 64→3（同根因搭车收敛）。画面等价：同机位像素 diff
    楼体 mean 2.23 / 现场馆 2.44 ≈ 地形噪声地板 2.0（两次启动地形流式成熟度 + FSR 动
    分辨率档位差的量级）。
  - 残余/待验：MASK 叶片 alphaTest、HLOD 屏幕门、WPO 风摆、velocity MRT 运动期在台架
    机位未直接覆盖（代码路径结构不变，数值通道已验证）——快照
    `/tmp/nanite-prewarm-snapshots/*.before-taguniform-20261218` + WIP 保留。
  - **终局（2026-12-18）：两种通道版本均出现回归，用户裁定路线不通，整体回退**。
    ① materialReference 通道版：用户树例子中景树干闪烁/消失、树冠变稀；
    ② 地形 onObjectUpdate 通道版（照抄 DEMTileMeshMaterial.ts:50-109 单例模式，
    值挂 mesh）：近景正常，**中远距离整树消失（树干树枝全没了，只剩零星叶片）**。
    二分定位：禁用共享图顶点早退塌缩（`groupIdxRef` 从共享 tag uniform 解出的
    binMeta 元素索引）后树完整无缺——病灶=顶点阶段经共享 onObjectUpdate uniform
    通道读 tag 在远距离误判 materialActive（一行之差，但用户已裁定路线关闭）。
    旧代码同位置用的是逐材质常数（uint(m*STRIDE+1)），无此问题——共享图里"顶点
    阶段读逐对象 uniform 做 expand/collapse"是该路线的固有风险点。
    源码三文件已逐字节恢复快照（课题③ 四项优化全在），dist 重编译 md5=28c0612d…
    （与术前 vendor 逐字节一致），客户 vendor 已回滚。共享机制知识仍有效
    （id 进缓存键/referenceNode 纹理内部即 TextureNode/地形 onObjectUpdate 通道
    本身经过几千瓦片验证），**材质共享/合并路线重新立项必须用户明确授权**。
    坑：IAB 遮挡下相机阻尼只在截图唤醒时推进；demo 运行时 lookAt 的 target 误用
    mv.geoCenter（相机自身位置）会导致取景乱飞产生假"结构缺失"——用 group 的
    anchor 坐标。红屏 "Uncaught runtime errors" 截图是探针自身 bug 打崩页面。

## VSM 与 nanite 阴影不兼容（2026-12-18 yard 实测判定）

`?vsm=1` 切到 Virtual Shadow Maps 后**影子全无**（接线全生效、零报错）。根因 = nanite
投射物根本没进 VSM 页池，三层互锁：

1. nanite 阴影入口只认 three 旧 shadow pass 钩子——`NaniteRenderer.onSceneBeforeRender`
   要求 `scene.overrideMaterial.isShadowPassMaterial === true`（只有 CSM 每级联一次
   `renderer.render(scene, shadow.camera)` 满足）；VSM 页深度 pass 逐 caster 换派生
   深度材质 + band 相机（`layers.mask=1`）直接渲染，从不触发该钩子。
2. nanite 阴影段只在钩内 `showSegments` 点亮、静止恒 invisible → VSM 的
   `collectShadowCasters`（traverseVisible + `castShadow===true`）收到 0 个 nanite
   投射物（主视图段 `castShadow=false`）。
3. 段在 layer 13（`SHADOW_LAYER_BIT`）、页 pass 相机只 layer 0——双保险锁死。

定性：这不是 nanite 阴影 bug（CSM 下形状/位置正常），而是 UE per-object 阴影三套
机制里缓移植的第三套 **"Nanite 路径"** 未移植——UE 里 Nanite 软光栅直接以页池为深度
目标（`ExternalDepthBuffer = PhysicalPagePoolRDG`，ShadowDepthRendering.cpp:4243-4253；
像素阶段查页表散射物理页，NaniteRasterizationCommon.ush:636-699）。flywave 两侧能力
均已具备（nanite 光栅可往任意深度目标栅格化；VSM 页池已实测验收），缺的只是接线。
**VSM 升级为 nanite 场景正式阴影路径的前置 = Nanite→VSM 集成立项（须用户拍板）；
短期 nanite 场景阴影仍走 CSM。** 台架 `?vsm=1` 开关保留为集成工作的测试口。
