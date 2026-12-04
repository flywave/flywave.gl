# Nanite 软光栅（software rasterizer）——已验证的设计不变量与坑

运行时在 `@flywave/flywave-mapview/src/composing/nanite/`（`NaniteSoftwareRaster.ts`
光栅内核 + resolve，`NaniteCutPipeline.ts` GPU 割，`NaniteMaterialFactory.ts` 材质工厂）；
离线构建链在 `@flywave/flywave-nanite-tools`。参照物是 UE 5.8.4 源码
（`Engine/Shaders/Private/Nanite/` 与 `Private/Barycentrics.ush`），移植时以它为准，
不要凭记忆。标定页：`flywave-examples/src/nanite-test`（`?sw=1` 软光栅、`?solo=1`
钉死机位、`?src=1` 源 GLB 对照、`?viz=flat|uv|mip|tex|norm` resolve 探针）。

`rasterizer="software"` 现在是**混合光栅**：最长投影边超过 `hardwareRasterEdgePx`
（缺省 32px）或碰近裁剪面的三角形交给硬件（硬件路由段，批处理材质直接画进主 pass），
其余进软件光栅 + resolve；`hardwareRasterEdgePx ≤ 0` 才是纯软件。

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

## 光栅内核（UE `RasterizeTri` / `TNaniteWritePixel`）

- **覆盖 = 像素中心采样**：`min(b0, b1, b2) >= 0`（三条半平面同号于 area）。UE 不是保守
  覆盖。保守覆盖会让公共边像素被两侧三角形争抢，属性跳变成网格暗线栅格、细栏杆肥边。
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
- 近平面：三顶点 w 都要大于近平面，否则与近平面相交的三角形投影爆炸成全屏楔形。
  缺省（混合光栅）下这类三角形路由给硬件（硬件精确裁剪在 z=near）；只有
  `hardwareRasterEdgePx ≤ 0` 的纯软件模式才丢弃（相机贴甲板 0.35m 实测：纯软件深度
  覆盖 284,604px 满是破洞，混合 500,002px = 硬件 500,172px）。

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
  仿射，varying 逐像素精确：视线方向/速度/线性深度跟着正确；z0 取实例中心深度。直接
  输出裁剪坐标会让 `positionView` 落在远平面（环境光取到大气层外）、视线方向是假顶点
  插值。
- 贴图采样必须显式 `.level(解析 mip)`：storage 拉取链的隐式导数是垃圾值；不要开
  anisotropy（显式 level 不吃各向异性但驱动仍展开 8-tap）。
- TSL `select` 是 `(cond, ifTrue, ifFalse)` 的 JS 序，不是 WGSL 序。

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
- **软/硬观感并不一致（遗留，未解决）**：同机位硬件/混合 vs 纯软件的像素平均差
  （最大通道）——卡车 A/B 机位 5.8（甲板 68 vs 61），卡车 12m 掠射角甲板 26 vs 53
  （硬件偏暗偏蓝），树 12m 冠内 46（硬件把大叶片画成亮黄绿带叶脉，resolve 是整片暗
  绿），森林 74m 硬件 30.6（更糊更暗）。阈值越低走硬件观的三角形越多，调阈值前先定
  哪一边是基准。

## 构建链（`flywave-nanite-tools`）

- `parseGlb` 的法线用余因子矩阵变换：`n'_i = Σ_j C[i][j] n_j`，余因子下标转置 = 法线
  被逆旋转。只有节点带旋转的资产中招（卡车 Ry 90°：位置正转、法线反转，竖直面法线
  全反，软/硬两条路径都暗）。判据：逐三角形 `dot(Σ顶点法线, 几何法线)` 的符号分布，
  源 GLB 应 ~100% 同号。
- 判定资产朝向：用 GLB 原始节点变换（scale/rotation/translation）+ `(x, y, z) → (x, -z, y)`
  手算包围盒，与清单 `boundsMin/Max` 对照。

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
