# froxel 体积雾（UE 5.8/5.9 移植）

> 锚点一律「文件 + 符号名」。完整工程记录见 `~/.volumetric-fog-port/notes/` 与
> 规格卡 `~/.volumetric-fog-port/spec/`（仓库外持久工作区）。改本链代码必须按
> `feedback-unit-tests-for-render-core` 补 karma 表驱动单测 + mutation 验证 + 全量。

## 架构

- **CPU 网格数学**：`@flywave/flywave-atmosphere/src/atmosphere/VolumetricFogGrid.ts`
  的 `calculateGridZParams` / `getVolumetricFogGridZParams` / `getFroxelGridSize` /
  `buildGridMapping` / `getHistoryUVScale` / `getScreenToResourceUV` /
  `getViewGridUVToViewRectUV` / `volumetricFogTemporalRandom` / `createInvDeviceZToWorldZTransform`。
  纯 TS、无 three 依赖；所有距离是米（UE 的 cm 在边界换算一次）。
- **四个 compute kernel**：`VolumetricFogTsl.ts` 的 `VolumetricFogNode`，
  顺序由 `dispatch` 固定 = conservative depth（min(deviceZ)）→ MaterialSetup（4×4×4，
  全局雾 + LFV 注入 + 声明式雾体加法注入）→ LightScattering（时域重投影 + Halton
  抖动）→ FinalIntegration（8×8×1 沿 Z 积分），帧末 `copyTextureToTexture(Box3)` 拷历史。
  `prepare(state)` 只算网格量；相机/雾/太阳/天空 uniform 由接线侧逐帧喂。
- **合成节点与链顺序**：`VolumetricFogTsl.ts` 的 `VolumetricFogCompositeNode`
  （`Final = Lookup.rgb + A.rgb * Lookup.a`，同时接管 froxel 派发）。VRM 两条链最终都是
  `场景 → 解析高度雾 → 解析 LFV → 体积雾最前合成`（`ViewRenderManager` FSR / 非 FSR 两段）。
  `HeightFogTsl.ts` 的 `HeightFogNode` 只出解析层 A，`volumetricFog.fogVolumes` 存在时保留
  `ExcludeDistance`。**不要把透射率当不透明度**（M1 旧 bug：`A * (1-Lookup.a)`）。
- **主题字段全集**：`VolumetricFogConfig`（gridPixelSize 16 / gridSizeZ 64 /
  depthDistributionScale 32 / emissive / temporalReprojection / jitter / historyWeight .9 /
  conservativeDepth / filteringQuality 0|1|2 / localFogVolumes / fogVolumes）+
  `atmosphere.fogVolumes[]`（shape sphere|box|polygon + invert + extinction 1/m +
  albedo/emissive/sortPriority + fogMinAltitude/fogMaxAltitude）+ `atmosphere.localFogVolumes`。
  主题校验与容量截断在 `AtmosphereSystem.ts` 的 `fogVolumeCapacityOverflow` /
  `nextCapacityWarning`（从 `updateFogVolumes` 等价抽出）；排序在 `LocalFogVolumesTsl.ts`
  的 `orderLocalFogVolumes` 与 `AtmosphereContext.ts` 的 `orderFogVolumes`。
- **容量上限**：`FOG_VOLUME_MAX=16`、`FOG_VOLUME_MAX_VERTICES=64`（最后一个槽闭合环）、
  `FOG_VOLUME_STRIDE_VEC4=10`、`LOCAL_FOG_VOLUME_MAX=16`；超限 console.error 一次并丢弃。

## UE 锚点速查

| 主题 | UE 锚点 |
|---|---|
| 指数 Z 分布 | `RenderCore/Public/RenderUtils.h` `CalculateGridZParams` (721-739) |
| 网格尺寸 / UV 夹取 | `FroxelGridUtils.cpp` `GetFroxelGridSize` (20-31)、`GetFroxelGridUVMaxForSampling` (6-18) |
| 消费端 UV | `SceneRendering.cpp:1812`（`ViewGrid/ResourceGrid`，不是 `viewRect/(grid·PS)`） |
| 历史 UV 缩放 | `SceneRendering.cpp:1800-1812` + `HeightFogCommon.ush:639` |
| 时域抖动 | `VolumetricFog.cpp:270-281`（Halton R2/R3/R5）、`:289-305`（超采样量化） |
| LFV 注入 | `VolumetricFog.usf:196,205,240-251`（SphereFade^0.82、`-log(A-A·B+B)`、1/m 钳制） |
| 声明式雾体 | `VolumetricFogVoxelization.usf:68-75,275-306`（SliceFadeAlpha³、球/OBB/多边形遮罩） |
| 合成 | `HeightFogCommon.ush:581`、`HeightFogPixelShader.usf:190/211` |
| 反设备 Z | `SceneView.cpp:498-575` `CreateInvDeviceZToWorldZTransform`、`Common.ush:1354-1377` |

## 平台事实

- WebGPU **单 shader stage 最多 12 个 uniform buffer**（three r187 实测 15 个编译失败）；
  因此 8 个逐体积数组合并成 1 个 `9×vec4`/体积的打包数组（`fvPacked` stride 10）。
- three r187 的 `texture()` 在 compute 里自动发 `textureSampleLevel(…, 0)`（`_generateTextureSample`），
  天空/透射率 LUT 可直接在 compute 采样；M3 的 SH 探针与 CPU 拟合、太阳 1×1 回读缓存已退役。
- froxel **固有欠采样**：动态分辨率下 35 m 处一个 froxel ≈ 0.9×0.9×1.16 m；半径 0.8 m 的球
  可能落在采样点之间而消失（非 bug；园区边界的「落格」风险）。`gridPixelSize 8` 可减半锯齿。
- 本仓反转深度缓冲（`depth > 0` 才是几何），GPU 侧深度判定写反会静默失效。

## 验收方法

- **同视线方向对照**：把同一雾体沿视轴移动跨过 60 m 交接面，比较屏幕中心像素；
  不要拿屏幕不同位置的两个雾球比色（不同视线的天空本就不同，ΔE 里大部分是几何）。
- **像素证据要主会话解码复核**：子智能体的 ROI/远近判断必须独立解码 PNG 再确认；
  WebGPU 画布 present 后即清空，读回要在页面自己的渲染回调之后
  `requestAnimationFrame(() => requestAnimationFrame(() => canvas.toDataURL(...)))`。
- **单元测试**：`pnpm --filter @flywave/flywave-atmosphere test`（node 链，CPU/WGSL 文本）+
  `KARMA_SCOPE=atmosphere|mapview npx karma start --single-run --port <空闲>`；
  compute/L2–L6 GPGPU 读回在 karma `--disable-gpu` 下必须标注 pending，不得伪造通过。

## 已知限制

- FSR 上采样器对逐帧变化的尖锐雾特征有时域拖尾；froxel 纹理本身干净、锁动态分辨率无效，
  归属 FSR 而非雾管线；修法（reactive 标记）待用户定向，直接影响 P3 多边形边界。
- 解析 LFV 与 froxel 的交接面色差**已收口**：两侧同源调用 `runtime.ts` 的
  `getFogSkyLuminance` / `getFogSunIlluminance`；剩余小差异是 f16 读回与时域未收敛。
- 解析 LFV 多雾体重叠仍按列表序近→远叠加（UE `HeightFogCommon.ush` LFV 在前），
  与 froxel 加法注入并非逐项等价。
- 生产侧 CSM 阴影 tap 用非比较深度纹理 + 手动 GreaterEqual（compute 不能绑比较采样器）；
  直接像素证据仍缺（低太阳 + 投影体 + froxel 回读待做）。

## 环境坑

- 改共享模板 `@flywave/flywave-examples/template/example.html` 会让 8123 示例 HTML 丢
  bundle 注入（白屏）；判断注入要 `grep _bundle.js`，不是数 `<script>`。还原或重启 dev server 即恢复。
- 工作期间若出现 `ModuleNotFoundError …/.pnpm/<pkg>/…`，先查 `node_modules/.modules.yaml` 的
  mtime——多为外部 `pnpm install` 重链接的瞬时现象，不是代码问题。
- 新增示例页后**两个** dev server（用户常驻 `pnpm start` 与 8123）都要重启才会被 webpack
  启动期 glob 发现；本机同时只容得下一个新增 dev server。
- karma 只跑一个实例；跑前 `lsof -nP -iTCP:9876 -sTCP:LISTEN`（Blender 曾占 9876 导致 Chrome
  连错 socket），被占就换端口；端口空闲也建议用 9878+ 并带 `--user-data-dir`。
