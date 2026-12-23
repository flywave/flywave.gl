# FSR 时域超分（vendored pmndrs/upscaler）

引擎默认抗锯齿（`antialiasing: "fsr"`）：场景 pass 按 `ratio` 以低于显示分辨率的
尺寸渲染，经 FSR1 EASU 空间上采样 + FSR2/3 风格的时域重建（重投影、reactive
mask、shading change、切断检测）+ RCAS 锐化，解析到全分辨率。

## 溯源与许可

- 上游：<https://github.com/pmndrs/upscaler> **v0.6.0**（MIT，© Dennis Smolek /
  Poimandres），其内部包含 AMD FidelityFX Super Resolution 代码（MIT，
  © Advanced Micro Devices）。逐文件保留归属头。
- 迁移方式：**源码直接拷入本目录，不是 npm 依赖**。上游是 WebGPU-only 实现：
  手写 WGSL compute（8×8 workgroup、无 `workgroupBarrier` / `workgroupArray`、
  逐像素），刻意不走 TSL。
- `core/shaders/README.md` 是上游对各 WGSL pass 的说明（着色器契约、坐标空间、
  深度约定），保持与源码同步。

## 目录

| 路径 | 内容 |
|---|---|
| `core/` | 引擎核心：`UpscalerCore`（资源/管线/调度）、WGSL `shaders/`、`textures.ts`、`internal/GpuTimer`、`internal/ConstantsBuffer` |
| `motion/` | motion-vectors 子集：相机运动向量、cut detection、`MotionFromDepth` |
| `three/` | three/WebGPU 桥：`Upscaler`、`UpscalePass`、纹理分配、`threeWebGPU.getGPUTexture`、`viewOffset`（Halton 抖动） |
| `FsrTemporalUpscaleNode.ts` | TSL 包装：与 VRM 渲染图接线（`beginFrame` / `endFrame` / `updateBefore`） |
| `DynamicResolution.ts` | UE `FDynamicResolutionHeuristicProxy` 的逐行移植（**非上游**，见 `references/postprocessing-vrm.md`） |
| `webgpu-types.d.ts` | `@webgpu/types` 的本地副本（本仓库不依赖该包） |

## 相对上游的移植改动

- import 路径改为本仓相对路径；WebGPU 全局类型以 `webgpu-types.d.ts` 提供。
- 去掉 `@pmndrs/downsampler` 依赖：曝光/亮度计量改为
  `core/shaders/luminancePyramid.ts` 的单 workgroup 1024-tap 归约（上游用
  downsampler 生成标量归约）。
- `three/internal/threeWebGPU.ts` 提供 `getGPUTexture(renderer, tex)`：r187 的
  `renderer.backend` 没有公开 `getGPUTexture`，这里走 `backend.get(tex)?.texture`。
- `three/UpscalePass` 在核心 `configure()` 之后必须重新指向
  `textureNode.value = upscaler.outputTexture`——`configure()` 会销毁并重建全部核心
  纹理，采样旧句柄显示的是失效显存（"第二个错位地球"）。

## 接入契约（ViewRenderManager）

- `beginFrame(renderer)` 在 `RenderPipeline.render()` **之前**：应用 Halton 抖动
  （`camera.setViewOffset`）。
- `endFrame()` 在 render **之后**：只还原 view offset 并推进帧号，不 dispatch。
- dispatch 在节点 `updateBefore`：three 每个 render pass / compute group 各自提交
  命令缓冲、按图求值顺序入队，这一步正好落在 scene pass 提交之后、采样本节点的
  pass 提交之前。**不要挪到 `pipeline.render()` 之后**（会晚一帧，实测过）。
- 场景 pass 比消费节点小的时候，所有读 pass 纹理的节点必须经
  `@flywave/flywave-atmosphere` 的 `scenePassLoad`（按 pass 自身纹素取），
  直接 `.load(screenCoordinate)` 会越界读到 0。
- 运动向量 MRT 在 RTE 坐标系下**不含相机平移**（视图矩阵只有旋转+投影），
  `ViewRenderManager.ensureCameraVelocity` 显式把 `cameraDelta` 加进上一帧世界
  位置；否则滚轮缩放/平移拖影。
- 动态分辨率：`DynamicResolution.ts` 消费 GPU 时间戳
  （`renderer.resolveTimestampsAsync`）。帧间隔在 vsync 下恒等于刷新周期，两个
  方向都不能当负载度量。
- **大气透视必须在 FSR 之前（2026-12-13）**：UE 在 base pass 里按渲染分辨率把雾算进不透明像素
  （`r.SkyAtmosphere.AerialPerspectiveLUT.FastApplyOnOpaque`），时域上采样在其后。跟随这个模型：
  `ViewRenderManager` 用 `rtt()` 把 `aerialPerspective()` 包成**场景 pass 尺寸**的 RTT 作为 FSR 颜色输入，
  `setResolutionScale` 与场景 pass 同步；每帧在 `render()` 置脏；`FsrTemporalUpscaleNode.preColorNode`
  在 dispatch 前显式渲染（图求值顺序不保证）。这样雾随场景色一起被时域累积，地平线轮廓的亚像素覆盖变化
  不再每帧直出。**不要用 `convertToTexture()`**：大气节点是 TSL proxy，`isTextureNode` 恒真，
  函数会原样返回节点、不建 RTT（表现为 `renderTarget` 空、纹理仍是显示尺寸、ratio 退化成 1）。
- **高度雾 / 局部雾体同样在 FSR 之前（2026-12-18）**：`heightFog` 与 `localFogVolumes` 按 UE 的
  `RenderFog` 顺序（fog → local volume）接进同一张 pre-input RTT，对场景 pass 深度按 pass 分辨率求值；
  它们若留在 FSR 之后，会在显示分辨率下用 `scenePassLoad` 读低分辨率、逐帧 jitter 的深度，轮廓处
  “表面↔天空”跳变使雾覆盖每帧翻转（高度雾曾修的正是这个地平线抖动）。FSR 路径上游已加进 pre-input
  的节点，下游分支用 `heightFogInsideUpscaler` / `localFogVolumesInsideUpscaler` 跳过，避免叠两遍。
- **半透明层 X-ray 也在 FSR 之前（2026-12-22）**：`translucentDepth` 用 `CustomDepthPass`（默认 `"sceneColor"`
  模式，以对象自身材质二次绘制；配置 `color` 时用 `"depth"` 模式）+ `SceneColorBeforeFog` 后处理材质链，
  接在 `fsrInputSource` 初值上、在 aerial/雾之前（进 pre-input RTT 与时域累积器），CustomDepth pass 以
  `m_scenePassScale` 与 `beginFrame` 的 Halton 抖动共享场景 pass 像素网格；非 FSR 路径在同一链位置
  （SSR/SSAO/贴花之后、非 FSR 云与 aerial/雾之前）融进链表达式，不额外建 RT。FSR 模式下 SSAO/SSR
  在上采样器之后运行，仍会作用到 ghost 上。掩膜为 UE DepthFade 软过渡（`Distance = fadeDistance * (sceneViewZ/1000)`），
  `mixFactor`（默认 0.4）与 `fadeDistance`（默认 5）均为 `updateUniforms` 每帧推送的 uniform。**透出层改为显示分辨率独立渲染（2026-12-22，option 3）**：UE 用 TSR 时总是把半透明渲染到独立目标（`r.TSR.ForceSeparateTranslucency=1`，`SceneRendering.cpp:420-423`；`r.SeparateTranslucency=1`，`:404-410`），默认 `r.SeparateTranslucencyScreenPercentage=100` 即输出分辨率（`TranslucentRendering.cpp:89-95`），因此无需上采样、没有抖动闪烁，也没有独立时域历史（仅 <100% 时用 `SeparateTranslucency.ush:23-75` / `ComposeSeparateTranslucency.usf:61-103` 的双线性/最近深度邻域上采样；TSR 只把半透明作为拒绝调制输入，`PostProcessing.cpp:830,1083`、`TemporalSuperResolution.cpp:2179,3091`）。本实现：`CustomDepthPass` 在 FSR 路径以 `resolutionScale=1`（显示分辨率、`samples:0`）绘制注册对象自身材质；`m_ghostLayerRtt` 用独立雾节点（读 CustomDepth 深度、共用 `m_vfogNode` 与 `shadowLengthNode`）在显示分辨率生成雾化的层色，经 `xRaySoftMask`（与 `XRayPostProcessMaterial` 共享的软掩膜）在 FSR 上采样器之后、云/SSR/SSAO/贴花之前合成（non-FSR 路径不变；UE `TranslucentRendering.cpp:1138-1139` 同样去除独立半透明 pass 的 TAA 抖动）。`"sceneColor"` pass 用每帧同步 RTE 位姿但 `clearViewOffset()` 的未抖动相机渲染；实测抖动开→关：ghost 高对比内部 10.88→0.76（SMAA 0.80）、>8 px 20.35%→0%、ghost 色 RTT 6.93→1.94，`"depth"` 模式保留抖动相机。深度网格：`customDepth` 显示分辨率 vs `depthNode` 场景 pass 分辨率，各自用 `scenePassLoad` 按自身网格 texel 取值，`fadeDistance` 软化边缘 1–2 px 网格差。FSR 核心的可选半透明输入保留但VRM 不再绑定（1×1 零 dummy、零额外取样/显存）；代价：一次额外全分辨率自身材质绘制 + 其雾链，无新增时域历史。
- **云在这条路径上的走法（2026-12-13）**：云节点先于上面这张 aerial RTT 建立，并作为它的颜色输入
  （`attachCloudNode`，节点本身是 pass-through，只在 `updateBefore` 里渲染当帧的云目标）。three 在画一个
  pass 之前会先跑它输入链上的 `updateBefore`，所以云更新一定先于合成它的 pass——不把节点放进输入链时，
  RTT 先画、云后更新，进 FSR 的是上一帧的云（平移起步帧云只有 0.32 倍速度）。aerial 这份只采样云影长度
  （god rays）；云**叠加**不进 FSR（云节点本就按显示分辨率解析，且 FSR 的运动只有相机速度、不知道云的
  深度），而是对上采样结果用 `overCloudOverlay` 按显示分辨率合成。
- **场景 pass 尺寸变化 ≠ 重初始化**（2026-12-13）：动态分辨率每改一档只调
  `Upscaler.setRenderSize(width, height)`。core 在 `configure()` 时按
  `capacityRenderWidth/Height`（动态分辨率下 = 显示尺寸）分配渲染尺寸相关纹理，
  所以变档既不重建纹理、也不清历史/锁/相位序列，只换掉每帧 uniform
  （`C.renderSize`、dispatch 范围、抖动单位）。变档后的前几帧会拿旧尺寸写下的
  guide（dilated depth、重建深度、阴影记忆）重投影，depth clip 把这些样本当
  失效拒掉、历史重新收敛——这是变档应有的瞬态。**不要**回到"输入尺寸变就
  `configure()`"：那会顺带 `resetHistory()` 并换掉相位数（实测变档爬升 6 档/0.75s，
  每档一对 configure+resetHistory，细线每 150ms 闪一次）。显示尺寸变化（窗口 resize）
  仍然必须 `configure()`。

## 示例

- `flywave-examples/src/fsr-how-low`：上游 `s3-how-low` 的裸 three.js 移植
  （同一场景/模型，用于与上游对照保真度）。
- `flywave-examples/src/fsr-map-yard`：同一套核心跑在 MapView + VRM 管线里
  （MapAnchor 放置 + 主题式 FSR 配置 + 动态分辨率读数）。
- `flywave-examples/src/fx-post-effects-lab`：AA 三模式（fsr/taa/smaa）与
  Dynamic Res 控件。

## 从上游更新

对照上游新版本手工移植，不引入 npm 依赖；逐文件归属头、`core/shaders/README.md`
与本节同步更新。

## 运动期的历史权重钳制（2026-12-14，UE TSR 移植）

- 时域累积（`accumulate.ts`）在运动时把历史的混合权重钳到
  `1 - historyWeightAmplitude * clamp(pixelVelocity / historyWeightPixelSpeed, 0, 1)`
  （UE TSR `r.TSR.Velocity.WeightClamping*`，`TSRUpdateHistory.usf:1259-1282`），并叠加
  luma 稳定下限保住高对比细线。默认 `amplitude = 0.75`、`pixelSpeed = 1.0`（UE 5.9 推导值）。
- **单位**：`pixelVelocity = length(motion * 2 * displaySize)`，即 UE 的
  `OutputPixelVelocity`（NDC 增量 × 显示像素）＝ 每帧实际显示像素位移的 **2 倍**；
  所以 `pixelSpeed = 1.0` 对应 **0.5 显示像素/帧** 就满钳。阈值与渲染分辨率/ratio 无关
  （动态分辨率变档不改变钳制强度）。
- **开关**：`historyWeightAmplitude = 0` 时整块不执行，输出与无钳制逐位一致（A/B 用）。
  静止相机 `motion = 0`，下限恒为 0，画面逐位不变。
- **已知偏离**：历史 `.a` 里的 age（`newCount`）**不**被钳制压低（UE 存
  `OutputValidity`），因此 `DebugView.AccumulationAge` 在运动期显示的是未钳的 age，
  不再等于有效历史权重；详见 `core/shaders/README.md` 的 Accumulation model 条目。
- CPU 参考公式：`core/historyWeightClamp.ts`；表驱动 + WGSL 断言：
  `test/FsrHistoryWeightClampTest.ts`。
