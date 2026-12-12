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
