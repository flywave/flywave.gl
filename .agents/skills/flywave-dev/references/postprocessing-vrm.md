# 后处理 / ViewRenderManager / 大气效果

后处理不在 renderer 上做——`renderer.toneMapping` 恒为 `NoToneMapping`，全部
效果在 **VRM（ViewRenderManager）的 TSL 节点图**里。VRM 由 `AtmosphereSystem`
在 `mapView.ready` 后创建（`AtmosphereSystem.ts` 的 `init2()`）——**没有
AtmosphereSystem 就没有 VRM**（planar 模式也会创建，只是效果禁用）。

核心文件：`@flywave/flywave-mapview/src/composing/vrm/ViewRenderManager.ts`、
`composing/MapRenderingManager.ts`、`composing/AtmosphereSystem.ts`；
配置类型：`@flywave/flywave-datasource-protocol/src/PostEffects.ts`、
`AtmosphereConfig.ts`、`Theme.ts`。

> 大气/云移植自 takram `three-geospatial`；与上游的对齐状态、已知 issue 与
> 复查方法见 `references/atmosphere-clouds-upstream.md`。

## 节点链实际顺序（语义即顺序，重排改变观感）

scene pass → SSR → SSAO(post 模式) → screenSpaceShadow → **decals**（投影
贴花层，见下节）→ **clouds** → **aerialPerspective**（含 CSM god rays 的
shadowLength；云必须在其前）→ **lensFlare** → **bloom**（输入是原始
colorNode × bloomIntensity MRT，不是 lensFlare 后的色彩；加法叠加）→
**localExposure**（双边网格局部曝光，tonemap 内联应用，见下节）→
**toneMapping**（在 AA 前）→ **TAA/SMAA**（`antialiasing` 字段二选一）→
**outline**（独立 mask 预 pass 的深度形态学，见下节）→ vignette →
brightnessContrast → hueSaturation → sepia → **colorGradingLUT**（成片
调色在解析调色之后）→ translucent 合成 pass → dithering。

## Theme 配置面

```typescript
theme: {
    postEffects: {                        // 类型：PostEffects.ts
        bloom:      { enabled, strength, radius, luminancePassThreshold },
        outline:    { enabled(废弃,选中驱动), thickness, color,
                      xray(默认true), hiddenColor },
        vignette:   { enabled, offset, darkness },
        sepia:       { enabled, amount },
        hueSaturation: { enabled, hue, saturation },
        brightnessContrast: { enabled, brightness, contrast },
        colorGradingLUT: { enabled, url, opacity },   // 3D LUT 调色，见下节
        decals: { enabled },                  // 投影贴花总开关，见下节
        autoExposure: { enabled, key, lowPercent, highPercent,
                        minBrightness, maxBrightness, speedUp, speedDown,
                        histogramLogMin, histogramLogMax },
        localExposure: { enabled, highlightContrastScale, shadowContrastScale,
                         detailStrength, blurredLuminanceBlend,
                         blurredLuminanceKernelSizePercent, middleGreyBias,
                         highlightThreshold, shadowThreshold,
                         highlightThresholdStrength, shadowThresholdStrength },
        antialiasing: "fsr" | "none" | "taa" | "smaa",   // 互斥，默认 "fsr"；旧 taa 布尔已废弃
        fsr: { ratio, sharpness,                // 固定上采样比(动态分辨率关时生效)/RCAS 锐度
               dynamicResolution: { enabled, frameTimeBudgetMs, targetedHeadRoom,
                                    minResolutionFraction, maxResolutionFraction, ... } }  // UE r.DynamicRes.*
    },
    toneMappingExposure: 3,               // VRM 默认
    toneMappingMode: "linear"|"reinhard"|"cineon"|"aces"|"agx"|"agx-punchy"|"neutral",
    lensFlare: { enabled, bloomIntensity, ghostIntensity, haloIntensity, glareIntensity },
    atmosphere: { ... }                    // 见下节；仅球面投影生效
}
```

注意 **clouds / lensFlare / aerialPerspective / toneMapping 不在 postEffects 里**
——它们在 `theme.atmosphere` / `theme.lensFlare` / `theme.toneMapping*`。
theme→VRM 字段名映射：`strength→intensity`、
`luminancePassThreshold→threshold`（`MapRenderingManager.syncConfigToViewRenderManager`）。

## 大气（AtmosphereThemeConfig，仅球面投影）

- `enabled`（总开关：sky/light/clouds/aerial 一起）、`sunTime`（Unix ms）、
  `sunTimeTransitionDuration`（默认 2000ms 平滑插值）、`clouds:
  boolean | CloudConfig`、`aerialPerspective: boolean | AerialPerspectiveConfig`
  （对象形式才细调，其内部布尔全默认 false）、`sunCastShadow`（**已废弃**，
  用 `Theme.enableShadows`）。
- `atmosphereParams`（rayleighScale/mieScale/groundAlbedo/miePhaseFunctionG/luminanceScale，2026-12-17 起的 uniform-fed 优化）：5 个可变物理字段在 `AtmosphereContextBase.parametersNode` 里是 **uniform 节点**（render context 挂 `renderGroup`、命名 `atmosphere*`；LUT compute context 挂默认 object group、命名 `atmosphereLut*`——shared `renderGroup` buffer 是 render pass 机制，compute dispatch 不刷新它，挂上去会全 0 黑屏），不再是 `.toConst` 里的字面量常量。`AtmosphereSystem.updateOptions` 的改动走 `applyAtmosphereParams`：写 `context.parameters` + `syncParameterUniforms()`，不造新 context、不 `vrm.needsUpdate`、不重编译任何 render shader。4 个进 LUT 的参数（rayleigh/mie/groundAlbedo/phaseG）额外 `requestLutRefresh()` 同内核重算 4 张 LUT（`lutNode.refreshTextures`，分帧、并发合并且有 pending 重跑）；`luminanceScale` 是纯输出乘子，不进 LUT——纯 uniform 写入、零编译。实测（fx-height-fog-layers 2K headless，改一次）：改前 builders+53 / 新 WGSL+13~30 / renderPipes+38 / computePipes+4、最差帧 0.9~2.9s、~4.5s 静默；改后 `luminanceScale` 全 0、最差帧 22ms；LUT 参数 builders+4~5 / renderPipes 0 / computePipes+4（仅 4 个 LUT kernel 重建，MultipleScattering kernel 的 WorkgroupArray 自动编号每刷新漂移会多 1 个 WGSL hash，约 30ms 内）/ 最差帧 32~37ms。WebGL 回退路径已验同一效果。UE 锚点：`FAtmosphereUniformShaderParameters`（SkyAtmosphereRendering.h）即 uniform buffer 参数，改参数不重编译 shader。
- `stars: { intensity }`（`StarsConfig`，2026-11-30）：星表亮度倍率，纯 uniform
  （`AtmosphereSystem.updateOptions` → `m_skyNode.starsNode.intensity`，不重建）。
  星点是 **1 个设备像素**（`PointsNodeMaterial.size`）；`StarsNodeMaterial.pointSize`
  只是立体角公式里假定的面积，必须等于 `size`——调大它只会把点调暗，不会画大。
  每颗星在 buffer 越大时每像素越亮。实测（HD、默认色调映射、曝光 1）：<1e5
  夜空为空、`5e5`（默认）夜间克制且白天看不见、≥1e6 白天也读得出、≥1e7 是
  白天里的白点。星空不按昼夜门控，只加在天空亮度上。
- `sunIntensity`（默认 1 = 物理太阳）：**只放大太阳的直射光**——场景受光面
  （`AtmosphereLight.directIntensity`）和云的向阳部分（`AtmosphereContext.sunIntensity`
  → `CloudRenderNode` 每帧拷进 `CloudUniforms.sunIntensity` → `cloudTsl.ts` 里六处
  `get("direct")` 各乘一次），天空、天光、阴影亮度不变（曝光是整体提亮，两者不同）。
  纯 uniform/数值热更新，不重建管线。**云不是被太阳灯照亮的**：云着自己从大气
  照度取样，改太阳灯碰不到云——只接场景不接云时，"太阳调到 5.3 地面过曝、云还是
  黑团"。守卫：`mapview/test/AtmosphereThemeOptionsTest.ts`（主题 → 灯与 context）、
  `atmosphere/test/atmosphereLightIntensity.test.ts`（直射项乘一次、间接项不乘）、
  `atmosphere/test/clouds/sunIntensity.test.ts`（context → 云 uniform）。
  **云影地板不随太阳强度放大**（2026-11-30）：地面云影为防死黑保留 35% 直射光
  （`groundShadowFloor`），旧实现把地板乘在已放大后的光上 → 太阳 ×5.3 时影子里
  留着 1.86× 物理光，云影被洗掉（实测同一块地面：暗 13 级 → 11.7 级）。修法
  `sunThroughCloudShadow(可见度, 地板, 强度)` = `floor·(1−v) + k·v`——地板代表
  天光（不随太阳变），可见部分吃满强度；太阳越强影子越深（修后暗 19 → 23.6 →
  27 级 @1/2/5.3）。守卫是 helper 的纯数值测试（注意 r187 里 `Fn(...)()` 不同步
  执行回调，含 `If` 的 TSL 图离线探测行不通）。
- moon 无 theme 字段：`AtmosphereSystem.init2()` 硬编码开启，月面贴图从
  `resources/moon/*.jpg` 加载。
- `CloudConfig`（`AtmosphereConfig.ts`）大而全：`quality`
  （low/medium/high/ultra）、`resolutionScale`（默认 4 = 1/4 分辨率 raymarch）、
  `coverage`（默认 0.3）、`layers[]`（每层 channel/altitude/densityScale…）、
  风/动画速度、haze、云影 CSM。已知声明不生效字段：`shadowMapSize`。
- 云的地面阴影有三个观感旋钮（2026-11-29）：`groundShadowFloor`（0..1，全阴影
  保留的直射光比例，默认 0.35——不设地板时阴影近黑）、`groundShadowFade`
  （[起,止] 米，默认 [40000, 150000]，接收点离相机超出后云影淡出到无——高空
  俯视时级联 texel 不再能分辨单朵云，残留的硬边黑斑很难看，渐隐是设计行为不是
  丢功能）。级联窗口深度不再写死 100 km：按视中心射线与椭球的交距 + 对角半
  视场 + 云层剪切余量动态算（`clouds/cloudShadowWindow.ts`，钳在
  [100 km, 500 km]），贴地机位估算恒低于默认值、行为与旧版逐位一致
  （守卫 `test/clouds/CloudShadowWindow.test.ts`，5 变异全杀）。

## 运行时 API

```typescript
// 正道：patchTheme（同步白名单覆盖 atmosphere/postEffects/toneMapping/lensFlare）
mapView.patchTheme({ atmosphere: { sunTime: Date.now() } });
mapView.patchTheme({ postEffects: { antialiasing: "smaa" } });

// sceneEnvironment（不是 environment）
mapView.sceneEnvironment.atmosphere.setCurrentDate(date, instant = false);

// 逐对象选择性 bloom（任何对象都可用，需全局 bloom.enabled 打开）
mapView.mapRenderingManager.addBloomObject(mesh);     // 材质挂 bloomIntensity MRT
mapView.mapRenderingManager.removeBloomObject(mesh);

// 投影贴花（UE deferred decal route A，见下节）
mapView.addDecal({ position: new GeoCoordinates(lat, lng, h),
                   yaw: 0.5, size: [3, 12, 12], texture: "https://…/logo.png",
                   tint: 0xffffff, emissive: 0, opacity: 1,
                   fadeStart: 1000, fadeEnd: 4000 });
mapView.removeDecal(def); // 同一对象身份

// 逐数据源后效果（目前仅 3D Tiles 一条链路）
new CesiumIonDataSource({ ..., postEffects: { bloom: { enabled: true } } });
// 或 ds.setTheme({ postEffects: { translucentDepth: { enabled: true } } })  // 地下半透明
```

## Color Grading LUT（3D LUT 成片调色）

`effects/colorGradingLUT.ts`：LUT 文件是 sRGB 显示域，而节点链在该处仍是
线性工作域（管线的 sRGB 输出变换在 dithering 之后）——查表前后用
`sRGBTransferOETF`/`sRGBTransferEOTF` 做域转换（postprocessing
LUT3DEffect 同语义），**漏掉这一步会明显偏色**（紫色变粉之类）。**持久 `texture3D` 节点槽位**（初始 8³
中性 LUT）跨 graph 重建复用，`ColorGradingLutController.setLut()` 只换
`.value` + domain uniforms（scale=(N-1)/N, offset=0.5/N）不动管线；
`enabled` 切换才重建 graph。异步加载完成经 `onNeedsRender` 钩子
（AtmosphereSystem 接到 `mapView.update()`）补帧，静态地图也能看到换装。
URL 相对路径在 `MapView.setPostEffects` 里经 `m_uriResolver` 解析
（http/data/blob 直通）。

### 内置 LUT 资源（`@flywave/flywave-map-theme/resources/lut/`）

经 `createAssetsConfig` 拷到 `dist/resources/lut/**`，业务代码只写
`"resources/lut/<文件名>"`。版权记录在同目录 `ATTRIBUTION.md`（分发须保留）：

| 文件 | 风格 | 格式/布局 |
|---|---|---|
| `presetpro-cinematic.3dl` | 电影感（PresetPro） | 3dl，32³ |
| `django-25.cube` | Django 暖调电影（RocketStock） | cube，32³ |
| `blackmagic-4.6k-film-extended-video.cube` | Blackmagic 影视 | cube，33³ |
| `fuji-160c.png` | Fuji 160C 胶片模拟 | PNG 网格，144³ |
| `fuji-800z.png` | Fuji 800Z 胶片模拟 | PNG 网格，144³ |
| `fuji-fp100c.png` | Fuji FP-100C 即拍即现 | PNG 网格，144³ |
| `kodak-e100-gx.png` | Kodak E-100 GX 反转片 | PNG 网格，144³ |
| `agfa-vista-200.png` | Agfa Vista 200 负片 | PNG 网格，144³ |
| `agfa-precisa-100.png` | Agfa Precisa 100 反转片 | PNG 网格，144³ |
| `agfa-ultra-color-100.png` | Agfa Ultra Color 100 | PNG 网格，144³ |

PNG 系全部来自 RawTherapee 胶片模拟（takram three-geospatial 上游），
**Hald 式网格布局**（正方形，size³ = width×height，如 1728² = 144³）。

### 运行时用法

```typescript
// 主题 / patchTheme（正道）
mapView.patchTheme({ postEffects: { colorGradingLUT:
    { enabled: true, url: "resources/lut/fuji-160c.png", opacity: 1 } } });
// url 也接受绝对 http(s)/data/blob；新增预设 = 文件丢进 resources/lut/ +
// ATTRIBUTION.md 记一笔（换装不重建管线，enabled 切换才重建）
```

坑：**禁用 three 的 `LUTImageLoader` 处理网格 PNG**——它只认条带布局、
取 `min(w,h)` 当立方体边长，1728² 网格图会被当成 1728³ 立方体
（≈2.3TB 描述符 → `GPUOutOfMemoryError: Failed to allocate texture` +
`WriteTexture: Data offset is too large` 级联）。仓库自带 `loadLutImageTable()`
用 `cbrt(w×h)` + 恒等拷贝（竖条带/Hald 网格的行主序**就是** r 最快扁平
表），横条带（w=size²）做 b 最快→r 最快重排，网格/条带通吃。

坑 2（2026-09-02 彩噪事故，详见设计文档 §9.2）：**重排时严禁把颜色
字节值当网格坐标**——`dst = ((b*size+g)*size+r)*4` 里的 b/g/r 若取自
`pixels[]`（0~255），越界写 `Uint8Array` 会被 **JS 静默丢弃**，表烂成
噪点且无任何报错。凡手写重排，先用离线脚本（Python 同语义）比对校验和。

坑 3：**`.cube`/`.3dl` 解析内置在 `effects/colorGradingLUT.ts`，勿引
three/addons 的 `LUTCubeLoader`/`LUT3dlLoader`**——它们内部裸
`import from "three"`，违反「three 一律从 `three/webgpu` 导入」铁律，
且 examples import map 里两者是独立模块实例（纹理会跨类域）。

调试：color-grading-lut 示例支持 `?lut=off` / `?lut=neutral` 查询参数。
深挖纹理类问题时可临时加回三板斧（2026-09 彩噪事故用过，已随修复移除）：
运行时表 FNV-1a 校验和比对离线期望值（堵"验证没读运行时字节"漏洞）、
固定 UVW 采样（区分纹理坏 vs 输入色坏）、`device.uncapturederror` 监听
（WebGPU 验证错误静默丢写入，不监听看不到）。

## Fog Light（体积灯光光晕，2026-09-02 移植）

`effects/fogLight.ts`：navara fogLight 的 TSL 移植——逐像素对每盏灯做
视线解析散射积分（最近点 h² 的 halo 衰减 + `1-exp(-t·density)` 段内散射），
加性合成在 **bloom 之前、tonemapping 之前的线性域**。只做"灯在雾里的
光晕"，**不做环境雾**（环境雾仍归 FogExp2/aerial 体系）；遮挡不判（已知
瑕疵：楼后的灯光晕照样亮），光源 uniform 留了 `visibility` 槽位给未来
遮挡 pre-pass（CPU 侧预乘进 rgb，shader 不用改）。

**注册表用法**（人机接口照 bloom 的 add/remove）：

```typescript
// position 用 GeoCoordinates；投影成世界坐标的缓存在渲染端内部
// （vrm.fogLights: Map<def, Vector3>，公开类型上没有该字段）
mapView.addFogLight({ position: new GeoCoordinates(lat, lng, h),
                      color: 0xffb45c, intensity: 1.5, radius: 60 });
mapView.removeFogLight(def); // 同一对象身份
```

- **灯的增删改不重建管线**：固定 32 槽 uniform 数组（`FOG_LIGHT_CAPACITY`），
  `MapView.render` 每帧调 `vrm.updateFogLights(cameraPos, rteCamInv)` 重写
  槽位（世界系偏移 → 乘 RTE 相机逆矩阵 → **视空间**，与 shader 里
  `positionView` 同帧）；只有 `postEffects.fogLight.enabled` 开关才重建。
- 参数域（夜景城市 1.6–2.3km 视距实测）：radius 40–80m、intensity 1–2、
  density 0.002 起步。halo 是重尾衰减 `1/(1+h²/r²)`，radius 220m 能罩住
  半屏；intensity 是"每盏 × 全局"双乘，4 盏 × intensity 4 直接全屏过曝。
- 坑：**`uniformArray(..., "vec3")` 的数据在 `.array`（原始 Vector3 数组），
  `.value` 是 BufferNode 的 null**——写槽位要 `arr[slot].set(...)` 原地改，
  UniformArrayNode 每帧自动重传（`updateType = RENDER`）。
- 坑：**`theme.atmosphere.sunTime` 只在大气系统真正初始化后生效**
  （`updateOptions` 把 currentDate/targetDate 落好才有意义）；headless
  环境大气 context 常缺资源不初始化，太阳方向 uniforms 不会被写入，
  白天/黑夜切换的目检必须在真实浏览器做。
- 示例：`fog-light/`（夜景 + 4 盏冷暖灯 + sun hour/exposure/density GUI，
  `?night=off`、`?foglight=off` 查询参数）。

## 投影贴花（decal，2026-12-06）

`effects/decal.ts`：UE deferred decal 的 route A 移植（颜色/发光"贴纸"级；
法线/粗糙度贴花是 route B，未做）。UE 参照：`DeferredDecal.usf`
（SvPositionToScreenPosition2 :105-122、盒剔除 clip :142-145、UV 的
×0.5+0.5→zyx 交换 :152-158、盒淡出 :185）、`MaterialTemplate.ush`
（ComputeDecalUVFromSvPosition :1351-1362 + 邻像素 mip 边缘技法
:1364-1389）、`Common.ush` ConvertFromDeviceZ :1373-1377、
`DecalRenderingShared.cpp` SvPositionToDecal = 像素→clip 基 × ClipToWorld ×
WorldToDecal（:261-279）。

- **结构偏离（有意）**：不做 UE 的盒体光栅化（FrustumComponentToClip VS），
  改成 fogLight 式固定 uniform 槽的屏幕空间层：逐像素从场景深度重建视空间
  位置（SSAO/SSR 同款 `screenToPositionView`），对每个贴花盒求单位盒坐标。
  UE 的像素着色器本来就用深度缓冲覆写 SvPosition.z（DeferredDecal.usf
  :129-137）再做盒测试，所以覆盖/遮挡语义一致：前景遮挡处的重建点落到盒外
  → 贴花被挡（实测：林冠缝隙里贴花只在缝隙出现，被树叶盖住的部分不显示）。
- **专用 HalfFloat RTT 层**：层着色器每槽一个纹理采样 + 深度，WebGPU 默认
  单 stage 采样纹理上限 16——曾因 16 槽全展开 + 主链纹理 = 23 个绑定炸管线
  （Invalid PipelineLayout）。所以贴花贡献渲染进独立 RTT（预乘 rgba），主链
  只多付一个纹理；容量分带 [4,8,12,14]，跨带才重建（`decalCapacityFor`），
  带内增删只写 uniform（fogLight 契约）。
- **叠放顺序 = 注册顺序，后注册的在上**（2026-12-06 修）：UE 每个贴花是独立
  混合 pass，按 `SortDecalList` 顺序画（DecalRenderingShared.cpp:457-487，
  `SortOrder` 升序——"to allow control over composited result"，靠后者在上）；
  层内等价写法是按槽位顺序 source-over：`layer = over(layer, decal)`。旧实现
  `alpha × (1 − layerAlpha)` 的"垫底"累积 = 把 UE 序列倒着画（先注册的在上），
  已废。已注册的 def 改 `position`/`yaw` 后再 `addDecal` 是**原地更新**
  （Map.set 保序、保槽位）；opacity/emissive/fade 每帧从 def 读，不用重注册。
- **盒轴来自投影**：世界系在 globe 投影下是 ECEF，"下"不是 -Z——
  `MapView.addDecal` 用 `projection.surfaceNormal(worldPos)` 求局部 up，
  叉乘世界极轴得 east/north，yaw 在切平面内旋转（逆时针为正）。**坑：`new
  THREE.Vector3(vector3LikeObject)` 不支持对象入参**（构造器是
  (x,y,z)，传对象会让 x=对象本体、y=z=0），必须逐分量拷贝——曾因此整盒
  变成 NaN 轴，贴花立成竖牌。
- **图案朝向（两处缺一不可，2026-12-06 修，曾致整图沿对角线镜像、文字反写）**：
  1. 贴花纹理必须 `flipY = false`（MapRenderingManager.addDecal 的加载回调）。
     UE 的 UV 公式 `DecalUVs = SwizzlePos.xy`（U 沿部件局部 Z、V 沿局部 Y）
     默认 **D3D 左上原点**贴图；three 默认左下（GL flipY），同一公式差一个 V
     翻转 = 镜像。
  2. yaw = 0 的盒帧：X = 局部下（投影轴）、Y = 南（贴图 V/向下）、Z = 东
     （贴图 U/向右）≙ UE rotator (Pitch −90, Yaw 90, Roll 0)：贴图上边指北，
     站在南边看是正的。三轴保持 UE 左手序（Y × Z = −X），破坏即镜像。
- **UV 梯度**：UE 邻像素技法（±1 texel 各自重建深度→UV，两侧差取短），
  经 `textureNode.grad(dx, dy)` 显式梯度采样（textureSampleGrad）——既带
  修正后的 mip 选择，也使采样合法于逐像素非均匀分支（`.sample()` 的隐式
  梯度在非均匀控制流里是 WGSL 验证错误）。
- **贴花盒轴约定**：size=[x=投影轴半深, y=纹理 V 跨度, z=纹理 U 跨度]
  （UE decal 组件约定，投影方向 = 盒局部 X = 局部"下"）。投影轴半深要盖住
  表面起伏（盒淡出 saturate(4-4·|os.x|) 在两端外 25% 渐隐，DeferredDecal
  .usf:185），贴地要留余量。
- **地形贴花的盒深由高程数据推导，不手填**（`fx-decal/scene.ts`
  `terrainRelief`/`terrainBox`）：在足迹上按 9×9 采样
  `mapView.elevationProvider.getHeight`，取 min/max；盒心放中位高度，半深 =
  起伏/2 ÷ 0.75 + 余量（起伏须落在全权重区内，余量留给网格 LOD 与高程瓦片
  的差异）。两个数据事实：① **provider 对未加载的瓦片返回 0**（本场地海拔
  300 m 上下，非正采样 = 数据未到），且它不会主动请求瓦片——高程随可见瓦片
  流式到来，贴花要轮询到数据到位再落；② 先到的可能是粗级祖先瓦片，后续细化
  时起伏可能变大，所以页面按 1 Hz 复核"盒子还装得下吗"，装不下就原地重注册
  （`position.altitude` + `size`，保槽位保序）。实测效果：300 m 棋盘贴花跨在
  120 m 起伏的冲沟上，图案随沟壑变形、边框贴地；俯视近正方形（垂直盒投影）。
- 主题 `postEffects.decals.enabled` 只武装层 pass；实例走运行时 API（主题
  面不适合逐实例贴花，与 fogLight 同理）。纹理异步加载：resolve 后写
  `vrm.decalTextures`，`updateDecals` 逐帧按槽位同步进持久纹理槽
  `.value`（LUT 换装机制），不重建。
- **示例与用例：`fx-decal/`**（独立页，不寄宿 nanite-test）。台地广场 + 柱环
  + 两张地形贴花（D 冲沟、E 西坡）都在 `fx-decal/scene.ts`，贴花、视角与用例
  共用该文件的广场局部坐标（x=东、y=北、z=上，原点 = 广场顶中心，与
  `addDecal` 的贴花帧同一套）。默认视角是全景（`VIEWS.overview`），GUI 的
  "View / 视角"可切广场特写 / D / E；视角用 `width`（铺满给定地面宽度）或
  `distance` 定义——竖屏面板按宽度算距离会自动后退，横竖屏构图一致。
  `?test=1` 跑 `decal-kernel-tests.ts` 三条用例（见下"贴花页/用例坑"）；
  测试模式下页面自己的地形贴花不挂（异步落地的贴花会压在用例探针上）。

### 贴花页 / 用例坑（2026-12-06，整日排查的真实根因）

"贴花看不见"当天的根因：页面三个（锚点朝向、机位丢海拔、贴图画法）、
引擎两个（镜像、叠放顺序），逐条都有证据：

1. **`MapAnchors` 只改位置不转朝向**（MapAnchors.update：`position =
   project(anchor) − cameraPosition`，每帧覆写）。锚点网格的局部轴 = ECEF
   轴——"水平"广场实际绕极轴倾斜（站点纬度 36.5° → 倾 53.5°），从朝北相机
   看只剩一条侧棱；而贴花盒按当地法线水平，只与倾斜板交出一条线。**场景
   必须挂在一个带四元数的锚点 Group 上**（`Matrix4.makeBasis(east, north,
   up)` → `quaternion.setFromRotationMatrix`，网格全作子节点，范式同
   `fx-ssao-probe/probeScene.ts`）；直接给锚点网格 `position.setZ(…)` 会被
   覆写。
2. **`mapView.lookAt` 的 plain `{lat, lng, alt}` 会丢 alt**：`GeoCoordinates.
   fromObject` 对 `{lat,lng}` 形态走 `isLatLngLike` 分支，只取经纬度
   （`LatLngLike` 类型本身没有 alt）。带海拔要用 `{latitude, longitude,
   altitude}` 或 `GeoCoordinates` 实例；`createExampleMap` 的 `lookAt.target`
   是替你转成 GeoCoordinates 的所以页面起始机位没问题。`distance` 是相对
   目标点（含海拔）的斜距；`zoomLevel` 换算距离时乘以视口高，构图随窗口
   变，固定构图用 `distance`。
   演示页构图注意：GUI 面板占右上角，场景要落在它下方——把 `lookAt` 的 target
   抬高/偏移即可让整组画面下移（fx-decal 全景：target 东移 120 m、抬到 640 m）。
3. **地形相机碰撞会推开 lookAt 机位**：演示页 `terrain.enableCameraCollision
   = false`（SSAO 探针同款）。
4. **canvas 画 45° 条纹只覆盖半个贴图**：`translate(d,0).rotate(45°).
   fillRect(0,−N,w,2N)` 画出的条带是 `x+y≈d` 线，`d` 必须扫满 0..2·size
   （扫 0..size 只画左上三角）——看起来像"贴花只有一半有图案"，实为贴图
   残缺。判别法：层 RTT 统计里贴花内 alpha 全 1、图案占比与视角无关。
5. **层 RTT 读回行序自上而下**（行 0 = 屏幕顶行），值是预乘线性 half。
6. **内置浏览器限帧时地形未加载完 = 整屏单色底**，加上页面自己摆的纯色
   测试体，极易被误读成"合成采样到垃圾纹理"——曾据此立过一个不存在的
   引擎 bug。**判渲染污染类问题前先在无界面 Chrome 跑同一 bundle + 读错误
   日志**（两环境一致 + 零 GPU/页面错误 = 不是管线问题），再查场景本身。

用例法（`fx-decal/decal-kernel-tests.ts`）：相机钉到广场顶正上方（tilt 0、
heading 0，北朝上），广场顶恰在相机正下方 D 处 → 米/像素 = 2·D·tan(fov/2)/
画布高，每个贴花的屏幕尺寸可解析算出。`decalCoverage`：纯洋红探针贴在
广场顶，像素数 = 解析面积（±20%）；同盒悬空 200 m → 贡献恰 0（盒剔除）；
开关 enabled → 清零/回来。`decalOrientation`：四象限标定贴图（最后注册 =
最上层）在 ±22% 处取样——yaw 0 左上→西北…（不镜像），yaw +90° 逆时针。
`decalTerrain`：机位钉到地形贴花 D 足迹中心正上方（海拔 = 足迹地形中位
高度），按高程推导盒深的洋红探针应覆盖内缩足迹（82%，地形高低让各点到
相机距离变化 ±10%）≥90%；同位置换 5 m 浅盒须漏掉大半（盒剔除对起伏有效，
也证明场地有起伏、量测有区分力）；高程数据没到则跳过。
三条都做过反向验证：改回 `flipY=true` / 旧的垫底累积 / 让盒剔除忽略深度轴，
对应用例立刻变红。机位
还原用引擎自己的机位描述（`target` + `targetDistance` + `tilt`/`heading`，
即 `MapView.tilt = …` setter 内部走的同一条 lookAt 路径）。

## 改 VRM 的注意事项

1. **类型不保护**：`ViewRenderManager.ts`、`AtmosphereSystem.ts`、
   `composing/vrm/effects/*.ts` 及 atmosphere 包全部 `@ts-nocheck`（证据：
   `_smaaNode?: ReturnType<typeof smaa>` 的 `smaa` 根本没 import）。tsc 不抓
   字段名错误，**改动必须实际渲染验证**。
2. **节点图重建很贵**：`needsUpdate` → 整条 pipeline dispose + 重建 + 着色器
   重编译。连续调参要先 diff 再置位（参考 `AtmosphereSystem.applyAtmosphereEnabled`
   的 `vrmChanged` diff 模式、cloud-mapview 示例的 "apply once until it sticks"）。
   **重建指纹 + uniform 热更新**（2026-11-13）：
   `MapRenderingManager.syncConfigToViewRenderManager` 的 `signature()` 只包含
   build 期结构性字段（各 effect 的 `enabled`、`outline` 全部字段、
   `colorGradingLUT.opacity > 0`）；强度/半径/阈值/颜色参数是 uniform-fed，
   由 `vrm.applyUniformParams()` 写进现存节点，**不置 `needsUpdate`**：
   bloom（`m_bloomNode.strength/radius/threshold`）、vignette、brightness/
   contrast、hueSaturation(仅 saturation，hue 在 shader 里无项)、sepia、
   LUT opacity、SSR 全部参数、fogLight intensity/density、lensFlare 各强度
   （`setLensFlareConfig` 只在 `enabled` 变化时重建）。
   实测（fx-post-processing，CDP 数 `device.createRenderPipeline`）：
   bloom 强度/半径/阈值改 20 次 = **0 新增管线 / 0 新增 shader module**；
   模拟旧路径（每次改值置 `needsUpdate`）10 次 = **+10 管线 / +20 shader
   module**。新增 effect 时照此分类：值进 `applyUniformParams`，结构进
   `signature()`，两者必须成对（漏写回 = 参数静默失效，漏窄化 = 白重建）。
3. **相机是 RTE 相机**：新 pass 里 `camera.position` 恒为 0，需要 geo 位置走
   `mapView.camera` 或 pickDepth 反投影（铁律 1）。
4. **跨重建的有状态节点**：cloudNode/lensFlareNode 跨 buildNodeGraph 复用
   （要处理 `onReady`/`pendingConfig`/`onTexturesSwapped` 三个异步时序）；
   其余节点每链新建。新增有状态节点照 cloudNode 模式抄。
5. **改完调 `mapView.update()`**（铁律 3）。
6. **WebGL 回退差异**（`forceWebGL: true` 或无 WebGPU）：lensFlare 的 glare
   星芒分量静默缺失；TAA 的历史 depth 拷贝被跳过（WebGL 下
   `copyTextureToTexture` 抛错，精度受影响）；LUT 纹理格式按
   `OES_texture_float_linear` 探测分支。bloom/outline/调色/SMAA/agx 均可跑。
7. **SSAO 的 IBL 因子必须真的是中性白**（2026-11-27～29 回归）：所有受光材质的
   环境光都经 `SkyEnvironmentNode.aoFactorTextureNode` 乘 `vrm.ssaoFactorTextureNode.r`
   （`AtmosphereSystem` 接线）。SSAO 未开时它应是 1×1 白占位，两个静默陷阱：
   ① 类字段按声明顺序初始化，`texture(undefined, …)` 不抛错，直接返回 three
   全 0 的 `EmptyTexture`；② `DataTexture` 不标 `needsUpdate = true` 则 version
   为 0，three 永不上传（绑定全 0 默认贴图）。任一命中 = 环境光整体被乘 0
   （暗部发黑、光泽材质丢天空间接反射），而且地形着色器里的环境光链路照常
   采样、纯耗时间。自检：`vrm.ssaoFactorTextureNode.value` 须
   `isDataTexture && image.data = [255,255,255,255] && version > 0`
   （`test/PostEffectsRebuildFingerprintTest.ts` 有守卫）。占位图是不带过滤的
   贴图，three 对它生成 `textureLoad` 而不是 `textureSampleLevel`。
8. **镜头光晕是太阳光晕的来源，默认开，不能当"纯浪费"关掉**（2026-11-29
   教训）：太阳的星芒和光晕都由 `LensFlareNode` 画，默认强度下肉眼很明显——
   我曾以"强度 1e-5 肉眼不可见却要 1.2 ms"为由把它改成默认关，用户看到太阳
   变成一个普通小圆点，当场否决并要求恢复。现状（已恢复原样）：
   `ViewRenderManager.config.lensFlare.enabled` 默认 `true`，
   `AtmosphereSystem.applyAtmosphereEnabled` 在大气生效时强制它开（所以主题
   `lensFlare.enabled: false` 会被改回 true，这是原有行为）。它确实要约
   1.2 ms（16 趟 mip 模糊 + 阈值/眩光通道，默认机位太阳不在画面内时也照跑）；
   要省这 1.2 ms 只能靠"太阳不在视锥内时跳过"这类不改变画面的办法，先征得
   用户同意再做。
   **连带的一个潜伏 bug（已修，保留）**：光晕开着时航空透视经
   `convertToTexture` 落到离屏通道，`SkyNode` 总能借到它的视线方向；一旦光晕
   关掉，节点构建顺序变了，`SkyNode` 的 CAMERA 分支会用自己的 `positionView`
   ——在全屏四边形上那是正交相机的平面坐标、没有向前分量，地平线以上约 11°
   起整片天空变黑。修法：`createSkyRayDirection`（`SkyNode.ts`）的 CAMERA
   分支与航空透视一致，用 `inverseProjectionMatrix(camera) × positionGeometry`，
   不依赖构建顺序；守卫 `test/skyRayDirection.test.ts` 离线编译 WGSL 断言。
   **规则**：改任何会改变节点图构建顺序或通道归属的默认值后，必须在**有
   天空的视角**（贴地抬头）用真实画布核对，不能只看帧时间和俯视视角。
9. **极线阴影长度链路在无投影物体时只跳过步进，不能整条短路**（2026-11-29，
   省 5.5 ms）：原因、做法与守卫见 `references/picking-collision.md` 的
   "接收端门控"与 `references/atmosphere-clouds-upstream.md` 的链路成本。
10. **`@ts-nocheck` 文件里可选链不能出现在赋值左侧**（2026-11-30）：
    `a?.b.c = v` 被 `@ts-nocheck` 压掉了 TS2779，产物原样输出——非法 JS。
    `tsc --build` 照样成功，只有 karma-webpack（acorn）解析时报
    "Optional chaining cannot appear in left-hand side"。改完 `AtmosphereSystem.ts`
    这类文件，要跑一次该包的 karma scope 或 `node --check` 一下 lib 产物。
11. **曝光 / 色调映射默认值**（查"太阳不够亮"先看这里）：引擎默认
    `exposure = 3`（`ViewRenderManager.exposure`、`AtmosphereSystem.m_toneMappingExposure`；
    平面投影为 1）+ `toneMappingMode: "agx-punchy"`；fx-atmosphere-sky 示例把
    曝光覆盖成 1.0。太阳直射光是物理量
    （`AtmosphereLightNode.setupDirect`：`solarIrradiance × transmittance ×
    sunRadianceToLuminance × luminanceScale`），与曝光无关。AgX 系高光压缩重：
    同一帧 p99 到约 213，agx-punchy 要 ×9（暗部 p5 同时抬到 164，发灰），
    neutral / aces ×3 就到（p5 约 92 / 113）。
12. **`AtmosphereLight.intensity` 对直射光是线性的，别再乘一次**（2026-11-30
    修复）：three 的 `AnalyticLightNode.update` 已把 `light.intensity` 折进
    `colorNode`（`setupShadow` 再把阴影图乘进去），`AtmosphereLightNode.setupDirect`
    的 `lightColor = 物理亮度 × colorNode` 因此已经含强度。移植版曾在物理亮度里
    又乘了自己的 `intensity` uniform → 强度是平方的（设 2 = 直射 ×4；默认 1 所以
    没暴露）。现在该 uniform 只管间接项；月亮的相对亮度 `MOON_RELATIVE_INTENSITY`
    在直接项、间接项各出现一次。守卫 `atmosphere/test/atmosphereLightIntensity.test.ts`
    （遍历 TSL 图断言直射光颜色里有 `colorNode`、没有自身 intensity uniform）。

## 选择性描边（outline，X-ray 完整轮廓）

架构（2025-08 重做，替换旧的 `outlineMask` MRT 通道方案；2026-09 加
`keepPassAlive` 默认常驻）：

1. **打标**：`mapRenderingManager.addOutlineObject(obj)` 给子树开
   `OUTLINE_LAYER_BIT`（bit 11，`TranslucentLayerEffect.ts`；bit 10 =
   translucent，bit 12 = splat 深度/surface capture）。**不动材质**。
2. **mask 预 pass**：`ViewRenderManager.buildNodeGraph` 首次选中时建
   第二个 `pass(scene, camera)`，`setLayers(bit 11)` +
   `overrideMaterial`（共享干净 MeshBasicNodeMaterial）。只有选中物体
   参与该 pass → 其深度 footprint 就是**完整投影剪影（含被遮挡部分）**，
   这就是 X-ray 的实现方式。
3. **形态学**：`vrm/effects/outline.ts` 对深度纹理做
   `dilate && !erode` 取环。"在剪影内" = `depth > 0`（**反转深度**，
   清空值 0）；`xray: false` 时逐 tap 再与主场景深度比较做遮挡剔除；
   `hiddenColor` 把环的被遮挡段涂成另一色。
4. 配置面：`IOutlineEffect`（PostEffects.ts），全局
   `mapView.postEffects.outline` / `patchTheme` / 运行时
   `mapRenderingManager.updateOutline(部分字段)`（thickness/color 等
   build 期常量，改动会触发管线重建）。
5. **重建语义（2026-09）**：mask pass 一旦武装就**默认常驻**（
   `keepPassAlive: true`）——`enabled` 兼作"pass 在图里"的 armed 标志，
   add/remove 只切 layer bit（绘制期），**零重建零闪烁**；空 mask 只有
   背景写入，反转深度下读出全 0 → 形态学天然直通。`addOutlineObject`
   只在 armed 标志为 false 时置 `needsUpdate`（首次武装/拆掉后重武装）；
   `removeOutlineObject` 仅在 `keepPassAlive: false` 且最后一个对象移除时
   拆 pass（省空转开销，代价是每次 0↔1 全链重编译——低频高敏场景才用）。
   `syncConfigToViewRenderManager` 会用 VRM 门控（`enabled && (选中 ||
   keepPassAlive)`）对齐 armed 标志，防止"卸载 keepPassAlive 后标志失真
   导致下次 add 不重建、描边静默丢失"。

### 坑：hidden 标签页会积压 needsUpdate

rAF 冻结的标签页里，启动期异步完成（云 onReady、LUT 加载等）置位的
`needsUpdate` 永远等不到消费；恢复渲染后的**第一帧**才补一次全量重建。
用 `renderSync()` 做同步测试时，先空跑一帧再计数，否则会把这笔启动账
算到被测操作头上（2026-09 实测踩过：以为是 outline 触发，判别实验证明
纯 renderSync 也 +1）。

## 坑：pass/深度采样三条硬规则（全部实测踩过）

1. **本引擎用反转深度缓冲**（`MapView.ts` 的 `reversedDepthBuffer: true`）：
   depth 清空值是 **0**（`Renderer.getClearDepth()` 返回 `1-clearDepth`），
   近处物体深度趋近 1。任何"depth < 1 = 有几何"的判断都是反的，必须写
   `depth > 0 = 有几何`；静默失效无报错，画面只是"效果消失"。
2. **后处理链里 `textureLoad()`（TSL `.load(ivec2)`）读到全 0**，连主
   pass 的 color/depth 都读不出来（WebGPU，r185）。读 RT 纹理一律用
   UV 采样 `textureNode.sample(uv)`，texel 中心 =
   `(floor(screenUV*size-0.5)+offset+0.5)/size`（参考
   `flywave-atmosphere/src/tsl/sampling.ts`、TAA）。TAA 内部能用 load
   是它自己的节点上下文，别照抄。
3. **无 MRT 的 pass 里渲染带自定义 `mrtNode` 的材质会崩**（WGSL
   "structures must have at least one member"，pipeline 创建失败）：
   `NodeMaterial` 在 `renderer MRT = null` 时用材质自己的 `mrtNode`
   替换整个片元输出。解法：给 pass 设 `overrideMaterial`（干净
   MeshBasicNodeMaterial），参考 buildingColor pass / outline mask pass。
4. **反转深度的设备 z 无需换算**（SSR 移植实测）：WebGPU（与 UE）裁剪空间
   z 本来就是 **[0,1]**（不是 WebGL 的 [−1,1]），`clip.z / clip.w` 即深度缓冲
   值；再做 `×0.5+0.5` 会得到 0.5 附近的错值。`perspectiveDepthToViewZ` 的
   reversed 分支按同一约定反推。地图场景 near/D ≈ 1e-4，把设备深度按 0..1
   灰度可视化看起来"全黑"不代表读到 0——先数值读回再判断。
5. **mip 级渲染的 pass 里 `screenUV` 只覆盖子矩形**（`screenSize` 是基级
   尺寸，`viewport` uniform 也不随级缩放）；`QuadMesh.uv()` 属性本身已是
   左上原点 [0,1]²、**不要再 flipY**。内部全屏 pass 统一用 `varying(uv())`
   自算坐标；多 mip 金字塔手动逐级 `setRenderTarget(rt, 0, level)`，且
   **乒乓双纹理**——WebGPU 禁止同一 pass 内采样与写同一纹理（连不同 mip
   都不行）。
6. **TSL 文件改完必跑未解析引用检查**：`Break`/`floor` 这类"用了没 import"
   的 TSL 自由函数，babel 语法检查抓不到，只在材质构建期抛
   `ReferenceError`，坏 shader 被 three 静默跳过（效果不出图但无报错）。
   用 `node .agents/skills/flywave-dev/scripts/tsl-imports.mjs <file.ts>`（配套语法检查 `tsl-syntax.mjs`）（作用域感知的未解析
   标识符扫描，顺带抓漏 `this.` 的成员引用）；错误钩子必须装在**首次构建
   之前**（先注入钩子，再 `patchTheme` 强制重建一次，否则漏掉构建期异常）。

另：`pass()` 复用同一 scene 渲染，**Background 不受 layers 控制**，子
pass 会把天空再画一遍（深度写到远平面、无视觉影响，但有一次天空着色
开销）——只有选中对象时才建 outline pass 就是为此。调试可用
`outline.ts` 的 `OUTLINE_DEBUG`（R/G/B = dilated/eroded/ring）。

## Local Exposure（局部曝光，UE 5.8.4 双边网格原式，2026-12-07）

文件：`vrm/effects/localExposure.ts`（`LocalExposureNode`，主题开关
`postEffects.localExposure`，仅 WebGPU）。UE 参考：`PostProcessHistogram.usf`
（`BILATERAL_GRID=1` 网格构建）、`PostProcessHistogram.cpp`
（`AddLocalExposurePass`/UVScale）、`PostProcessLocalExposure.usf`
（`SetupLogLuminanceCS`/`ApplyLocalExposureCS`）、
`PostProcessWeightedSampleSum.cpp`（`GetBlurRadius`/高斯核）、
`PostProcessTonemap.usf:411-423`（tonemap 内联应用）、
`PostProcessHistogramCommon.ush`（`CalculateBaseLogLuminance`/
`CalculateLogLocalExposure`）。

每帧 5 步（与 UE 一致，全部在半分辨率域；最后一击在 tonemap 前全分辨率）：
1. **拷贝**链头颜色到全分辨率 RGBA16F（引擎链在该处是表达式而非纹理；
   这一步是引擎适配）。
2. **网格**（compute，8×8 线程 × 8×8 循环 = 64×64 纹理砖/组）：每线程 32 桶
   直方图（workgroup 内存，AtomicAdd 打包 `(weight, logHist·weight)` 各 16 位，
   `PACK_SCALE=512`），组内 64 份归约成 `(ΣlogLum, Σweight)` 写 3D
   **rgba16float storage texture**（宽=ceil(半宽/64)×高=ceil(半高/64)×深 32）。
3. **对数亮度**：`log2(max(dot(color, 1/3), exp2(histogramLogMin)))` → R16F。
4. **高斯模糊**（两遍，UE 核 `exp(-16.7·(dx/σ)²)` 双线性对打包、归一化；
   σ=clamp(半宽×kernel%×0.005, 1e-5, 31)，半径≥7 时横向输出再降半分辨率）；镜像边界。
5. **应用**（tonemap 前内联）：三线性取网格 + 模糊按 `blurredLuminanceBlend`
   混合成 base，`CalculateLogLocalExposure` 得增益乘到颜色。

**引擎适配/口径**（算法与常数全部来自 UE）：
- 网格/模糊按半分辨率几何采样全分辨率拷贝（线性采样在半点中心 = 2×2 box）；
- `OneOverPreExposure=1`（引擎场景色本身就是 pre-exposure）；
- `GlobalExposure` 与 `EyeAdaptationData.y`（middle-grey 补偿）取
  `ViewRenderManager.exposure.value`（开 AE 时 middle-grey 取
  `autoExposureBase×key`）；**两值同时乘任何 tonemap 内置增益都会约掉**
  （因子只看 `log2(G/MC)`），所以 agx-punchy 的 ×1.5 不参与；
- UE 只对 SceneColor 施加局部曝光、bloom 不乘；引擎链是单一颜色流，
  本实现按当前链色整体施加（记录在案）；
- `middleGreyBias` 在片元内 `2^bias`；threshold 默认 0 + strength 1 时
  `ThresholdOffset` 恒为 0（数学上恒等），contrast=detail=1 时整链输出
  与关闭逐像素一致（已实测）。

**实机验证**（fx-post-effects-lab，2026-12-07）：全频道零错误（钩子先装 +
强制重建）；网格 GPU vs CPU 重算：单元权重 4086.x/4096（16 位打包截断
−0.23%）、总权重 229870/230400、桶均值最大误差 0.12 log2；模糊 GPU vs CPU
高斯 ≤0.017 log2；contrast=1 时与关闭逐像素一致（0.3% 噪声级差异）；
0.8/0.8 时 94% 像素变化（阴影抬升，亮部压缩）；仅高光 0.6/1.0 时只有
1.3% 像素变化且全部变暗（亮的柱面/山脊）——空间选择性正确。

## FSR 时域超分 + 动态分辨率（默认 AA，2026-12-12）

**AA 模式只有三个**：`"fsr"`（**引擎默认**）、`"taa"`、`"smaa"`（"none" 关闭）。
默认值写在三处且必须一致：`MapRenderingManager.antialiasing`、
`ViewRenderManager.config.antialiasing`、主题 schema（`datasource-protocol/PostEffects.ts`）。
显式写了 `antialiasing: "smaa"` 的旧主题不受默认变更影响。

### FSR（vendor 的 @pmndrs/upscaler v0.6.0）

文件：`vrm/effects/fsr/`——`core/`（`UpscalerCore` + 手写 WGSL compute，
barrier-free 逐像素 8×8 工作组）、`three/`（`Upscaler`、`UpscalePass`、
`velocitySource`、`viewOffset`、`threeWebGPU`、`textureAllocator`）、
`motion/`（motion-vectors 的 `MotionFromDepthPass`）、
`FsrTemporalUpscaleNode.ts`（VRM 内的 TSL 节点包装）。许可头标注 MIT 来源。
对外导出（mapview `src/index.ts`，聚合包 `export *` 透传）：`UpscalePass`、
`Upscaler`、`DebugView`、`QualityMode` 等——宿主可用裸 `WebGPURenderer` 直接驱动。

接线（`ViewRenderManager`）：场景 pass `setResolutionScale(1 / ratio)`（默认 ratio
1.5 = FSR Quality）；`beginFrame/endFrame` 夹住 `pipeline.render()`（施加/撤销 Halton
jitter）；`updateBefore` 里 dispatch（场景 pass 提交之后、采样者提交之前 = 同帧正确
槽位，TSR 同款契约；**不要挪到 `pipeline.render()` 之后**，那会整体滞后一帧）。

**输出必须是可以 `.sample()` 的纹理（2026-12-13 定案，两次踩坑）**：下游消费者
（SSR 的反射射线 `colorNode.sample(uv)`、大气/雾的合成分支）会按任意 UV 采样**传入的
节点对象**——`mix` 节点没有 `.sample`，构建期抛错、整帧退化为 clear color
（症状：SSR 开 = 黑/深蓝屏；另外两页表现不同但同根因）。所以输出要包
`convertToTexture(node)`，但**必须** `autoUpdate = false` + 由 FSR 节点 dispatch 后置
`textureNeedsUpdate`（`onDispatched` 回调）。默认 FRAME 更新的 RTT 会在每次
`renderer.render()` 重渲（本引擎后处理链每帧 ~55 次）——实测 `FSR [Output]` 55 次/帧、
渲染 pass 140 vs SMAA 71；修好后 2K `FSR@1.5 = 6.0ms 渲染 + 7.3ms compute`，
同场景 SMAA 38ms（旧实现 49ms）。一次/帧 RTT 的代价 <0.5ms，换来全部消费者兼容。

**节点两个必守点**（都是实机踩出来的）：
1. core 的 `configure()` **无条件销毁并重建全部纹理**——之后必须
   `textureNode.value = upscaler.outputTexture` 重指，否则屏幕采样已销毁纹理 = 陈旧显存
   （第二套错位的地球）。
2. 取场景色 GPU 尺寸用 vendor 的 `getGPUTexture(renderer, tex)` 桥
   （`backend.get(tex).texture`）；`renderer.backend.getGPUTexture` **在 r187 不存在**。

**速度 MRT**（TAA/FSR 共用，`ensureCameraVelocity`）：场景按 RTE（相机相对）渲染，
渲染相机矩阵**只有旋转和投影、没有平移**——滚轮缩放/平移是相机平移，在这对矩阵里
不可见，重投影速度≈0 → 时域消费者把旧帧原样叠加 = 缩放拖影（TAA 里一直存在的历史
bug）。修法：上一帧位置 = 本帧位置 + 相机帧间地理位移
（`updateCameraTranslation`，`MapView.render` 每帧传入 `(pointOfView ?? camera).position`）。
另：逐帧变化的 uniform **必须** `onUpdate(() => value, NodeUpdateType.FRAME)`——无回调的
uniform `updateType` 为 NONE，three 只上传一次。

**逐像素消费者**（`buildPerPixelVelocityNode(worldPos)`，2026-12-14 加）：材质自己知道
逐像素世界点时必须走这个入口，不要用 `positionNode` 的近似点。它用同一对 unjittered VP
与同一个 `cameraDelta`，但**不做 `toVertexStage()`**（结果必须在片元阶段求值）；材质侧
装成**材质级 `mrtNode` 的 `velocity` 覆盖**（three 的 `mrt.merge(materialMRT)` 按名合并，
材质级胜出；只替换 velocity，output/pickDepth/normal/ssrData 不动）。当前唯一消费者是
Nanite 软光栅 resolve 材质（全屏三角形的 `positionNode` 是常数深度 z0 平面；拿它算速度
平移项会偏 4–19×，见 `nanite-software-raster.md` 的「速度 MRT」）。注意 three 在
「有 renderTarget 但 renderer MRT 为 null」的 pass（阴影/pick）里会把材质级 `mrtNode`
当成唯一片元输出——所以只给只进场景 pass 的材质装。

**运动期历史权重钳制**（2026-12-14，UE TSR 移植，`fsr/core/shaders/accumulate.ts`）：FSR
时域累积原先的运动无关权重（`alpha = confidence/newCount`）会把运动中的历史平均成低通、
停手后按 1/A 逐帧替换（实测恢复 t95 2–3.3 s）。现按 UE TSR
`r.TSR.Velocity.WeightClamping*`（`TSRUpdateHistory.usf:1259-1282`）在 lock 加成之后、
reactive 之前给 alpha 一个下限：`alpha = max(alpha, 1 - maxValidity)`，
`maxValidity = 1 - historyWeightAmplitude·clamp(pixelVelocity·invPixelSpeed, 0, 1)`，
其上再 max 一个 luma 稳定下限（两侧 `tonemapInvert` 回线性后取 `Luma4 = r+2g+b` 的相对差，
0/0 有守卫）。**单位坑**：`pixelVelocity = length(motion * 2 * displaySize)` —— UE 的
`OutputPixelVelocity` 是 NDC 增量×显示像素 = 每帧实际像素位移的 **2 倍**，默认
`pixelSpeed = 1.0` 即 0.5 显示像素/帧满钳；阈值与渲染分辨率/ratio 无关（用 displaySize）。
默认 `amplitude = 0.75`（UE 5.9 `1 - 4/16`）；`amplitude = 0` 整块不执行、静止相机逐位不变。
**已知偏离**：`history.a` 的 age 不被钳制压低（UE 存 `OutputValidity`），所以
`DebugView.AccumulationAge` 在运动期显示未钳 age、不等于有效历史权重；详见
`effects/fsr/core/shaders/README.md` 的 Accumulation model 条目与
`effects/fsr/core/historyWeightClamp.ts`（CPU 参考 + `test/FsrHistoryWeightClampTest.ts`）。

**低分辨率场景 pass 的深度读取**：所有按屏幕像素取场景 pass 深度的地方必须用
`scenePassLoad(node, webgl)`（atmosphere `tsl/transformations.ts`）——
`node.load(screenCoordinate)` 用消费者像素坐标取低分辨率纹素，越界返回 0 =
反转深度的"天空值" → 该区域整块切到天空分支（硬边矩形的大气盖住地形）。
已修 5 处：aerial / heightFog / localFogVolumes / fogLight / SSAO 淡出。
TSR 的 `screenPercentage < 100` 当年同样中招，只是默认 100% 没暴露。

**`scenePassLoad` 的映射写法踩过的坑（2026-12-13，全球视角"变形大气"）**：第一版写成
`screenCoordinate × passSize ÷ screenSize`。它在 1:1 时数学上等价于
`.load(screenCoordinate)`，但 aerial 的全屏 pass 里 `screenSize` 那一项算出越界纹素，
`textureLoad` 读到垃圾深度 → aerial 把大片天空当表面 → 几何误差校正 + inscattering
在画面左下画出"变形的大气"（蓝紫色胶囊），地形也被错误着色。症状与 AA 模式无关
（FSR / TAA / 单采样 SMAA 都有），只要场景 pass 低于显示分辨率就暴露；"关 aerial /
关 correctGeometricError / 关 inscattering"都会让它消失，容易误判成 aerial 的 bug。
排查法（值得复用）：**强制 readyUniform=0 看原始场景色**（区分场景 pass 还是上采样器）
→ **摘掉 `scene.backgroundNode`**（区分天空通道）→ **持续隐藏一组瓦片对象**（注意瓦片
会被逐出，必须用 interval 反复设 `visible=false`）→ **在嫌疑像素做 CPU 射线求交**
（ Möller–Trumbore 遍历三角形，确认"GPU 深度有、几何没有"）。正解写法：
`texel = floor(viewportUV × vec2(node.size()))` 再 **显式 `ivec2()`** 后 `textureLoad`——
`node.size()` 是 GPU 侧 `textureSize()`（vec2<u32>），全部用 f32 算、最后转整型。

**遗留**：`aerialPerspective` 开启时其表面分支把 MapAnchor 锚定内容压黑（天空分支正常）
——`fsr-map-yard` 示例当前默认关闭 aerial。未修（可能已被上面的 scenePassLoad 修正带走，待验）。

### 动态分辨率（UE `r.DynamicRes.*`，`fsr/DynamicResolution.ts`）

UE 源码：`Engine/Private/DynamicResolution.cpp` +
`RenderCore/{Public,Private}/DynamicRenderScaling.{h,cpp}`（24 服务器
`~/UnrealEngine/Engine/Source/Runtime/`；本机 `UnrealEngine-5.9-ref` 是精简 checkout，
**没有 Renderer/RenderCore**）。逐行移植，单预算；常量与默认值对齐 UE
（预算默认 16.7ms = 60Hz，UE 出厂 33.3）。规则：Quadratic 模型
`suggested = sqrt(target/time) × 该帧 fraction` 的指数加权平均（帧权重 0.9）、
8 帧变更冷却、上调摊销 0.9（下调不摊销）、2% 变更阈值、连续超预算 2 帧 panic
（绕过冷却并清空历史）。主题面：`postEffects.fsr.dynamicResolution`
（`IDynamicResolutionEffect`，字段名对齐各 cvar）。

**度量必须是 GPU 时间，不能是帧间隔**（踩过的坑）：浏览器有 vsync，只要跟得上帧间隔
恒等于刷新周期（16.7ms）与 GPU 负载无关 → 中位数恰好压在预算上 → 单向降到下限回不来；
GPU 真超载时提交队列积压，帧间隔仍是 16.7 → 也测不出超载。**两个方向都不可靠。**
正解 = three 的 timestamp query：`backend.trackTimestamp = true`（需
`timestamp-query` 特性，缺失时启发式自动不启用）+
`renderer.resolveTimestampsAsync("render"|"compute")`。
**两个必须知道的口径 bug（2026-12-12 实锤）**：
1. `resolveQueriesAsync()` 只返回**最后一帧**的总时长（three 内部
   `framesDuration[last]`），但一次 resolve 会把窗口内**所有帧**的 query 全部排干。
   按 `返回总值 / 帧数` 会低估 N 倍（实测 25ms 被摊成 3ms，启发式永远不降档）。
   正解：`sum(timestampQueryPool[type].timestamps) / framesSinceReadback`。
2. FSR core 用**自己的 device encoder** 提交 compute，`resolveTimestampsAsync("compute")`
   完全看不到它。正解：打开 core 自带的 `upscaler.gpuTiming`，把
   `gpuMs`（`FsrTemporalUpscaleNode.gpuMs`）按帧数加进窗口。
VRM 的探针 `m_gpuFrameCost`：最多一个回读在飞、异步、按帧数均摊，在渲染前喂给
启发式——与 UE 相同的"量上一帧、定下一帧"；`frameGpuMs` 是同一口径的人类读数
（最近 16 个原始窗口值的**中位数**；不要做尖峰过滤——同一负载的单帧可因窗口覆盖
到哪些 RTT pass 而在 5~18ms 间波动，过滤高值会让读数比真实喂入值低一半）。
分辨率变化只是 `passNode.setResolutionScale(fraction)` + FSR 节点
`Upscaler.setRenderSize()`，不重建图、不重编译、**不清历史**。
UE 已核对：`ResetInternal()` 把 fraction 设为 **1.0** 起步，范围
`[0.5, 1.0]`（`kDefaultMin/MaxResolutionFraction`），`r.ScreenPercentage` 在动态
开启时不参与——所以 `ratio` 只在关闭动态时有效，这是 UE 语义，不是缺陷。

**变档必须"只换尺寸、不重初始化"（2026-12-13 修）**：旧实现里
`FsrTemporalUpscaleNode.syncResolution()` 一见输入尺寸变化就 `configure()`，而 core
的 `configure()` 无条件 `_allocateTextures() + resetHistory()`，并按新 ratio 重建抖动
相位序列（8/12/18/32 相位之间跳）。后果实测：释放预算后 0.75 秒内爬 6 档
（893×478→976×522→1069×573→1344×719→1546×828→1600×857），**每档一对
configure+resetHistory、间隔正好 8 帧冷却 × 60fps = 150ms**，24 帧累积永远填不满
→ 细线/围栏每 150ms 闪一次。现在的契约：
- core 在 `configure()` 时按 `capacityRenderWidth/Height`（动态分辨率下 = 显示尺寸）
  分配渲染尺寸相关纹理；`setRenderSize()` 只改 `_renderWidth/_renderHeight` 与每帧
  uniform（`C.renderSize`/dispatch 范围/抖动单位），容量内不重分配。
- 抖动相位数固定为 `8 × jitterPhaseRatio²`（动态分辨率下 = `1/minResolutionFraction`
  = 2 → 32 相位），变档不换相位序列。
- 变档后前几帧用旧尺寸写下的 guide（dilated depth、重建深度、阴影记忆）重投影 →
  depth clip 当遮挡失效拒掉 → 历史重新收敛；这是变档应有的瞬态，不是 bug。
- 显示尺寸变化（窗口 resize）仍走 `configure()`（并重指 `textureNode.value`）。
- 单测：`test/FsrResolutionChangeTest.ts` 锁死"render-only 变化不得 reconfigure"
  的分类（mutation：把 render 判成 display 即红）。

**细线几何的固有沸腾（2026-12-13 实测量法）**：同一静止机位、同一画面隔 40 帧两帧
做差，轨道/围栏区域 luma 差 >8/255 的像素占比：**FSR ratio 1.5 = 2.14%（约占轨道
像素 39%，单像素最大 191 级）**；FSR ratio 1.0、SMAA、无 AA 全部 **0%**（max 5~21
级）。debug 视图显示静止时累积年龄满值、锁在轨道上亮 → 不是历史被拒，而是 1.5× 下
亚像素细线的重建结果随抖动相位摆动（算法固有）。FSR2 的缓解手段是反应性掩码 +
lock；当前 VRM 不喂 reactive（全 0 dummy），细杆件/镂空/半透明若要更稳需要补（P1）。
仓库内复现页 = `examples/src/fsr-rail-stability/`（同一数据、同一机位，含 AA/动态分辨率切换与 HUD）。结论按"比例"读，不按"开关"读：960×903 同机位 20 张连拍实测 >8 级占比 —— ratio 2.0 ≈ 1.06~1.30%，ratio 1.5 ≈ 0.51~0.85%，ratio 1.0 ≈ 0.03~0.85%（受相位数/累积窗口影响，见下），SMAA = 0%。动态分辨率开在 GPU 受限页会**贴下限 0.5 = ratio 2.0**，所以看起来"一开就抖"——差异全部来自它选的比例；同比例/同相位下 动态开 vs 定比 的抖动差在噪声内（240 帧窗口 configure=0/resetHistory=0，历史保留生效）。两条实操：①细线场景把 `dynamicResolution.minResolutionFraction` 提到 0.67（最大 1.5×）或直接关动态定比 1.5；②相位数固定为 worst-case（动态下 = 1/min，默认 32）时，`maxAccumulation` 必须 ≥ 相位数，否则累积窗口转不完一圈序列、重建持续滑相位（已改为 max(24, jitterPhaseCount)）。注意测量本身会抬高 GPU 时间：截图/回读密集时启发式会把页面当重负载压到下限，裸跑时的 fraction 可能更高——判读必须先看图再信数。

**云的"跟不上相机"/颤动（2026-12-13 二次定位；首轮结论作废）**：首轮把根因记成"抖动账本 + sample-and-hold"，并据此改了 `CloudRenderNode`（上一帧改存 `jitteredProj`、块解析路径加 0.1 混合）——**两处都改错了**。上游 `CloudsMaterial.copyCameraSettings` 明写 "Jitter the previous projection matrix with the current jitter"，就是本仓库原来的写法：每帧的低分辨率采样落在"显示它的那个像素"中心，历史因此按未抖动位置存放；重投影时加**当帧**抖动恰好与当帧渲染抖动在 `currentUv − previousUv` 里抵消，速度 = 世界点真实位移。首轮"修正"让历史取回每帧偏 `(Jc_prev − Jc_cur)`，最多一个块对角线（scale 4 = 3 px）；0.1 混合把块内**唯一**的当前纹素（离被混入的像素最远一个块对角线）的 10% 折进其余 15 个像素。两处均已回退到参考实现：`jitterReprojectionMatrix`（`clouds/viewReprojection.ts`）钉死公式，`viewReprojection.test.ts` 用 three 的真实投影逐相位验证"采样落在显示它的像素中心"与"历史取回落在上一帧同一世界点的位置"，并带反例。真正的根因是下面两条（逐帧取证：`fx-atmosphere-sky` 2K，关掉数据源只留云，每帧读回画布 900×460 原分辨率裁剪，亮度掩码块匹配）：
①**云叠加隔帧才刷新（与 AA 无关，fsr/none/smaa 都有）**：云 resolve 是双缓冲，`AerialPerspectiveNode.setCloudOverlay/setCloudShadowLength` 每次 swap 置 `needsUpdate = true`。three r187 下这只让 `version` 每帧 +2，`setup` 一次都不重跑（实测 120 帧 0 次），着色器一直采样建图时绑定的那个缓冲 → 云每两帧更新一次。平移时云逐帧位移 = `−8, 0, −8, 0 …`，而地面每帧都动。修法：节点持有持久的 `TextureNode`，swap 时只改 `.value`（three 的 `SampledTexture.update()` 每帧比对 `textureNode.value` 并重建 bind group），只有"输入有无"才算图变化；`CloudRenderNode.overlayTexture/shadowLengthTexture` 改为返回**刚写完**的缓冲（swap 之后的 `historyRT`；原先返回下一帧才写的 `resolveRT`，只适合晚一帧重绑的消费者，而并没有这样的消费者）。
②**FSR 路径云慢一帧**（首轮把航空透视前移到 FSR 之前时引入）：aerial RTT 里合成了云叠加，但云节点不在它的输入链里，`updateBefore` 在 RTT 画完之后才跑（钩子序列 `beginFrame → aerialRtt → fsr.dispatch → cloud.updateBefore`）→ 进 FSR 的是上一帧的云。平移起步帧云只有 0.32 倍速度（地面 0.95），相机停下那一帧云还在动。修法：建图时先建云节点并作为该 aerial pass 的颜色输入（`ViewRenderManager.attachCloudNode`，节点是 pass-through，three 会在画这个 pass 之前跑完它输入链上的 `updateBefore`）；云**叠加**不再在 FSR 之前合成，改为 FSR 之后按显示分辨率用 `overCloudOverlay`（与 aerial 末尾同一表达式）合成，aerial 那份只保留云影长度（god rays）。
**修后实测**（同脚本同机位）：云逐帧位移 `−4.02, −4.00, −4.01 …`（三种 AA 一致）；运动中逐帧变化 >12 级的云像素 FSR 路径 8.4% → 3.5%（= 无 FSR 路径的水平；剩下的是 4×4 时域放大每帧刷新 1/16 像素的固有量）；停帧云速度 0.81 → 0.00；全场景（云叠在地形上）起步帧 云/地面 速度比 0.32/0.95 → 1.01/1.02，逐帧位移恒定；真实鼠标左键拖拽 99 个有相机位移的帧里"云图与上一帧完全相同"的帧 16 → 0（修前用 `bind:'fixed'` 运行时仿真）。运行时切换云开关 / AA / 云分辨率的 10 个状态全部正常出图、0 GPU 错误。单测：`clouds/cloudOutputBinding.test.ts`（重绑语义、访问器）、`CloudResolveNodes.test.ts`（块路径 0 混合 / 全分辨率 2 混合）、`viewReprojection.test.ts`；变异验证（三处修复分别改回去）5 条新断言全红。

**地平线/远地形轮廓的抖动（2026-12-13 定位并修复）**：现象是带地形+大气的页面看远处时，地平线下方一条 1~2 px 细带（远地形轮廓，沿 x 约 48 px 周期的小台阶）逐帧闪。实测（`terrain-local-tiles`，LAN 影像+DEM，tilt 88.5 / 1.8 km，1600×1000，地平线带 ±20 行，10 帧窗口）：修前 FSR@1.5 定比 1.13%、FSR@1.5 动态 2.24%、FSR@1.0 0.86%，SMAA/无 AA 0%，关大气 0%；把 core 的 `_jitterEnabled` 关掉仍在 0.74% → 不是相机相位本身。根因：aerial perspective 在 FSR **之后**（显示分辨率）用 `scenePassLoad` 读**低分辨率、被抖动的场景深度**；轮廓处深度在"远景↔天空"跳变 → depth clip 拒绝历史 → 该细带每帧直出，雾把"有无表面"映射成大色差 → 可见闪烁。
**修法（对齐 UE 的 base-pass 模型）**：UE 默认 `r.SkyAtmosphere.AerialPerspectiveLUT.FastApplyOnOpaque=1`，在 base pass 里按渲染分辨率把雾算进不透明像素（`BasePassPixelShader.usf` 的 `GetAerialPerspectiveLuminanceTransmittanceWithFogOver`），时域上采样在其之后 → 雾在累积器内部。我们把 aerial 改为在**场景 pass 分辨率**渲染进一张 RTT，作为 FSR 的颜色输入：`ViewRenderManager` 在 FSR 建立前调用 `aerialPerspective()`，用 `rtt()` 包成 pass 尺寸 RTT（`setResolutionScale` 与场景 pass 同步，动态分辨率变档时一起改）；每帧在 render() 里置脏；`FsrTemporalUpscaleNode.preColorNode` 在 dispatch 前显式渲染它（图求值顺序不保证）。**坑**：`convertToTexture()` 对大气节点无效——它是 TSL proxy，`isTextureNode` 恒真，函数会原样返回节点、根本不建 RTT（症状：`renderTarget` 为空、纹理仍是显示尺寸、FSR ratio 退化成 1）。用 `rtt()`。 **云在这条路径上的走法**：云节点作为该 aerial pass 的颜色输入（pass-through）先完成更新；云影长度（god rays）在 pass 内采样；云叠加不在这里合成，而是在 FSR 之后按显示分辨率合成（见下条②）。
**修复后实测**：FSR@1.5 定比 **1.13% → 0.005%**（最差单对 2.93% → 0.033%）；SMAA/无 AA 仍 0%；动态开且贴 0.5 下限（2×）仍 2.2% —— 那是 2× 下远轮廓的固有沸腾（与细线同族，雾已不在其中），建议 `minResolutionFraction ≥ 0.67`。非 FSR 模式仍走原来的下游 aerial（链路未变）。

**高度雾在 FSR 路径的同类抖动（2026-12-17 定位并修复）**：`ViewRenderManager.buildNodeGraph` 里 `heightFogNode` 原先挂在 `outputNode = fsrOutput` 之后（显示分辨率、上采样器下游），用 `scenePassLoad` 读的是场景 pass 的低分辨率抖动深度 → 逐帧雾值波动 + 等值线/剪影处 isSky 分类翻转，没有累积器平均 → 静态帧 FSR maxD 19.6 级（hot 0.001%）vs TAA/SMAA/none ≤2.3（fx-height-fog-layers 2K headless 实测；与 `atmosphereParams` uniform 化无关，改前也是 19.8 级）。TAA/SMAA 路径没问题（雾在 ToneMapping→TAA 累积器内 / 无抖动深度）。**修法**：与 aerial 同款——FSR 路径把 heightFog 也放进 upscaler 的 pre-input 链（`fsrInputSource = cloudsLeadAerial ? cloudNode : outputNode` → aerial → heightFog → 单张 `rtt()`，`setResolutionScale(m_scenePassScale)`，`m_fsrNode.preColorNode` 渲染；`heightFogInsideUpscaler` 标志让后面的下游 heightFog 块不再重复挂）；UE 锚点 `RenderFog` 把指数高度雾合成进场景色、在时域 AA 之前（`DeferredShadingRenderer.cpp`）。非 FSR/WebGL 链路不变。**修后实测**：FSR 静态 maxD **19.6 → 2.3**（hot 0 → 0），与 TAA/SMAA/none 噪声底一致；base luma 33.57（改前 33.62）画面不变；aerial 常开（球面 atmosphere 生效时 `desiredAerial = effective`，aerial+fog 共用同一 pre-input RTT）与 clouds 开启（`patchTheme({atmosphere:{clouds:true}})`，FSR 路径云 overlay 在上采样后、不再被雾覆盖——云自身运动不入 upscaler 的已知设计）均 0 错误。

**translucentDepth = UE CustomDepth X-ray / 自身材质二次绘制（2026-12-22）**：拆成四个模块——`vrm/effects/customDepth/CustomDepthPass.ts`（`"sceneColor"` 默认：UE OverlayMaterial / `bDisableDepthTest` 二次绘制，`overrideMaterial = null`，以对象自身材质画进独立深度缓冲；配置 `translucentDepth.color` 时切 `"depth"` 模式，UE CustomDepth 深度专用 `colorWrite = false`；两模式均按 `bHasCustomDepthPrimitives` 建/拆、`r.CustomDepthTemporalAAJitter=1` 保留抖动、Extent === SceneDepthZ；`"sceneColor"` 给 pass 挂独立 `ContextNode`，使 three 的节点构建缓存键（`renderer.contextNode.id/version`）为主 MRT pass 与单附件 pass 生成独立着色器变体）、`vrm/effects/SceneTextures.ts`（`scenePassLoad` 读 SceneDepth / CustomDepth）、`vrm/effects/PostProcessMaterial.ts`（`SceneColorBeforeFog` 位置、按 priority 稳定排序并左折叠成单表达式）、`vrm/effects/XRayPostProcessMaterial.ts`（按 `Selectable_HighLight_Mat.uasset` 复刻反转深度 mask；默认取自身材质色，配置 `color` 时取 flat emissive 高亮；尚无 custom stencil，用 layer-id 注册代替 stencil class）。`ViewRenderManager` 仅作宿主：`renderCustomDepthPass` 建 pass，`applyPostProcessMaterials(SceneColorBeforeFog, …)` 仅在非 FSR 路径的 cloud/aerial 之前（SSR/SSAO/贴花之后）调一次；FSR 路径改为显示分辨率独立 pass + 上采样后合成（见下）；`addPostProcessMaterial` / `removePostProcessMaterial` 管理链，`MapRenderingManager.setTranslucentRenderer` 注册一次 X-ray 材质。光照契约：灯需带 `TRANSLUCENT_LAYER_BIT` 才照亮 bit-10 pass（`AtmosphereLight` 在 `AtmosphereSystem.ts:605` 已开，`ThemeHelpers.createLight` 原有的 `layers.enableAll()` 已覆盖全部层、无需改动；`scene.environmentNode` 为场景级不被图层剔除；three 在 `StandardDrawingPipeline.js:187` 按图层剔除灯）。代价：每帧对注册网格做一次场景分辨率全着色；每材质一次性多一个着色器/管线变体；阴影不重渲（`ShadowNode.js:810-816` 帧/相机门控）。FSR 模式下 SSAO/SSR 位于上采样器之后，仍会作用到 ghost；不透明专属屏幕空间效果不属于 ghost 色。`updateDynamicResolution` 保持 `m_scenePassScale` 与启发式同步（不再缩放显示分辨率 ghost pass）；已移除无消费者的 MRT `translucentLayerId`/`translucentColor` 及注册时逐材质 `needsUpdate` 重编译。掩膜改为按 UE `UMaterialExpressionDepthFade::Compile`（`MaterialExpressions.cpp:20112-20134`）的 `saturate(DepthDiff / max(Distance, UE_DELTA))` 软过渡（`depthToViewZ` 线性化两深度至视米，去掉旧 `occlusionBias` 硬阈值以消除边界抖动爬行）；`Distance = fadeDistance * (sceneViewZ / 1000)` 按视深缩放以保持近似恒定屏幕过渡宽度，`fadeDistance`（主题 `translucentDepth.fadeDistance`，默认 5、0 为硬边）经 `updateUniforms` 实时更新。`mixFactor` 默认 0.4，通过 `uniform` 驱动（`XRayPostProcessMaterial.updateUniforms` 由 `ViewRenderManager.render()` 每帧推送），运行时 `updateTranslucentLayer` 改值实时生效、不重建节点图。透出层在 FSR 路径改为显示分辨率独立渲染（`r.SeparateTranslucencyScreenPercentage=100`，`TranslucentRendering.cpp:89-95`；`r.TSR.ForceSeparateTranslucency=1`，`SceneRendering.cpp:420-423`）：`CustomDepthPass` 以 `resolutionScale=1`、`samples:0` 绘制自身材质，独立雾链（读 CustomDepth 深度、共用 `m_vfogNode` 与 `shadowLengthNode`）生成 `m_ghostLayerRtt`，与 `XRayPostProcessMaterial` 共享的 `xRaySoftMask` 在 FSR 上采样器之后、云/SSR/SSAO/贴花之前合成；不新增时域历史；`"sceneColor"` pass 用未抖动相机（每帧同步 RTE 位姿、`clearViewOffset()`，UE `TranslucentRendering.cpp:1138-1139`；`"depth"` 模式保留抖动相机）；实测抖动开→关 ghost 高对比内部 10.88→0.76（SMAA 0.80）、>8 px 20.35%→0%、ghost 色 RTT 6.93→1.94，代价是一次额外全分辨率自身材质绘制 + 雾链。`customDepth`（显示分辨率）与 `depthNode`（场景 pass 分辨率）各自用 `scenePassLoad` 按本网格 texel 取值，`fadeDistance` 软化边缘 1–2 px 网格差；FSR 核心可选半透明输入保留但 VRM 不绑定（1×1 零 dummy、零额外取样/显存），`GhostMotionBuffer` 已移除。局限：自运动几何仍需 translucent velocity buffer（UE `EVelocityPass::Translucent`，`VelocityRendering.cpp:330-333`），未实现。

逐帧取证的两个坑：WebGPU 画布只在**该帧 render 调用返回之后、同一个 rAF 回调里** `drawImage` 读得到内容，其它时机全黑（读回值约为真值的 0.56 倍，阈值按读回值定）；本机无头 Chrome 连续重载多页后 timestamp query set 会分配失败（`Cannot allocate sample buffer`，之后 compute pass 全部 invalid、画面变黑）——取证前重启私有浏览器，并断言取证窗口内 0 条 GPU 错误。在帧回调里抛异常会让 `MapView` 的 rAF 句柄失效、页面永久冻结（`renderGuarded` 的 `finally` 只复位了 `m_drawing`，`m_animationFrameHandle` 仍留着已触发的旧句柄，`update()` 因而不重启循环）。
量法（可复用）：私有无头 Chrome + 裸 CDP（内置浏览器标签页被遮挡时 rAF 全死、定时器
节流到 1Hz，任何逐帧数据不可信；每轮先 `Page.setWebLifecycleState active` + focus
模拟）；`mv.lookAt` 驱动确定机位（勿直写相机四元数，会把整屏搞成灰底）；差分阈值用
luma（三通道和会把 1 级抖动算成 86%）；场景太阳/大气会自漂移，基线噪声 1.4~2.9 级，
需同轮对照（none/SMAA）扣底。

实测（lab 页，1280×720，2026-12-12）：GPU 13.3ms → 保持 100%；预算调到 5ms →
降到下限 50%（场景 pass 640×360，GPU 10.1ms）；调回 16.7ms → 回升 100%。
注意 GPU 时间只随场景 pass 分辨率降 24%（像素少 75%）：大气/后处理在显示分辨率上跑，
是 UE 注释里的 `A·fraction² + B` 的 B 项——启发式会降得比必要的多，与 UE 行为一致。

测试：`test/DynamicResolutionTest.ts`（13 条，13 个变异全杀）。纯 TS 模块可用仓库 tsc
转译到 /tmp + node 直接跑，不必等全仓 karma；验证靠 mutation check，**不要**写"独立参考
实现对拍"——参考按同一理解写，两份错在一起是假阳性。

**TSR（UE 时域超分）已移出主线**（2026-12-12）：在本硬件上 lane 向量 reject 网络的成本
远高于收益（约为 UE 的 30 倍），问题多且卡顿。完整实现连同当轮修复存档在分支
`feature/tsr-experimental`（提交 `4bd29ba0`）。主线无 `effects/tsr*`、无 `"tsr"` AA 模式、
无 `ITSRConfig`/`ITSREffect`。

### 场景 pass 分辨率的公开契约（2026-12-14）

- **`ViewRenderManager.prepareScenePassResolution()`**：定下本帧场景 pass 的分辨率——
  把已渲染帧的 GPU 成本喂给动态分辨率启发式，并把 pass 移到它选的比例（只
  `PassNode.setResolutionScale` + aerial RTT 同步，不重建图）。**每帧幂等**
  （`m_scenePassResolutionPrepared` 守卫）：宿主先调一次，`render()` 渲染前再调一次是
  no-op。任何必须与场景 pass 共享像素网格的消费者（Nanite 视图：
  `MapView.updateNaniteInstances`）都必须在**读尺寸之前**调它，否则比例正在变的帧会拿到
  上一帧的尺寸。
- **`getScenePassSize(target: Vector2): Vector2`**：本帧场景 pass 渲染目标的像素尺寸 =
  `floor(绘制缓冲 × pass 比例)`（three `PassNode.setSize` 的取整；FSR 关 = 1，否则 = 定比
  `1/ratio` 或动态分辨率当前 fraction）。按 texel 寻址场景 pass 的消费者必须用它，**不能
  用绘制缓冲**：FSR 下两者不同（Nanite 视图 = UE `FPackedView.ViewSizeAndInvSize`，见
  `references/nanite-software-raster.md`）。
- 两个方法都在 `IViewRenderManager`（`ViewRenderTypes.ts`）声明为公开契约；Nanite 侧的
  裁决在 `NaniteViewSize.resolveNaniteViewSize`（`max(1, floor())`、缺失回退绘制缓冲、
  视图不超过缓冲）。

## 坑清单（全部源码实证）

- **TSL 嵌套循环只能用双参数形式 `Loop(n, m, ({ i, j }) => …)`**：单参数
  `Loop(n, cb)` 的循环变量按"参数下标"固定叫 `i`，嵌套的两层都叫 `i`，
  内层遮蔽外层；闭包里若还解构了 `j`，拿到的 `j` 是 `undefined`——
  `uint(undefined)` 静默生成 `0u`（错值不报错），`Node * number` 生成
  `vec2<f32>(NaN.0, …)` 直接 WGSL 编译失败（`expected ',' for function
  call`）。localExposure 的网格/归约两处嵌套循环都踩过。

- **换一份 postEffects 时 outline 与 brightnessContrast 不在"先全关"
  清单里，旧值会残留**（`MapView.ts` 的 `setPostEffects`；outline 的
  enabled 本就由选中驱动，thickness/color/xray/hiddenColor 经
  `updateOutline` 全量合并）。
- **AA 默认值不一致**：VRM 默认 `"taa"`，MapRenderingManager 默认 `"none"`，
  首次 sync 以 MapRenderingManager 为准——**不配 theme 就没有 AA**。
- `config.taa.enabled` 字段已被 `antialiasing` 实质取代，构建只看后者。
- 非球面投影下 toneMapping 被强制 `exposure=1, mode="aces"`
  （`AtmosphereSystem`）。
- `MapViewOptions.atmosphereOptions` 是遗留字段，未被消费——主题 `atmosphere`
  才是主通道。
- SMAA 分支有 console.log 残留。
- `pixelRatio` / `dynamicPixelRatio`（`MapViewOptions`）：动态低分辨率在相机
  运动时生效，但**该模式下无 AA，细线会花**。

## 黄金示例

| 示例 | 演示 |
|---|---|
| `examples/src/post-processing-effects/` | bloom 全家桶 + 选择性 bloom 对象 + inspector 的 PostProcessingGUI 调参面板 |
| `examples/src/color-grading-lut/` | LUT 调色：10 预设热切换 + opacity；`?lut=off`/`?lut=neutral` 调试参数 |
| `examples/src/fsr-rail-stability/` | **细轨 AA 稳定性实验台**：货场孪生 `railway-track` 的同一份 OSM 股道 + 同一 260m/45° 机位（道砟/轨枕/亚像素钢轨），none/taa/smaa/fsr + 固定比例/动态分辨率同屏切换，HUD 读场景 pass/GPU；`__railLab.mapView` 钩子。实测同一 240 帧窗口 >8 级像素占比：动态开(ratio 2.0)=0.76%、定比 1.5=0.17%、ratio 1.0=0.03%、SMAA=0 |
| `examples/src/fx-post-effects-lab/` | 全部 postEffects 联调台：SSR/SSAO/AA（none/taa/smaa/**fsr** + 动态分辨率）/锐化/AE/**Local Exposure**（网格局部曝光）逐项开关 + `__postLabDebug.mapView` 自动化钩子 |
| `examples/src/cloud-mapview/` | AA 运行时切换、太阳时刻滑杆、toneMapping 时序处理（"VRM 可能还没建"） |
| `examples/src/cloud-render/` | 脱离 MapView 的独立云渲染预览（验证云节点本身） |
| `examples/src/3dtiles-terrain-overlay/` | 数据源级 translucentDepth（地下半透明） |
| `examples/src/3dtiles-animation/` | antialiasing + toneMappingExposure/Mode 组合 |

## AA 决策（2026-12-02 定案）

- **引擎默认**：`enableNativeWebglAntialias` = **false**（was true）；
  `MapRenderingManager.antialiasing` = **"fsr"**（2026-12-12 起；此前 "smaa"，
  更早 "none"）——未显式指定 AA 的应用走 FSR 时域上采样 + 动态分辨率，
  而不是完全无抗锯齿。原生 MSAA 关闭的依据见下。
- **依据（实测）**：MSAA×alphaTest 在 alpha 裁剪植被下成本 ×8（同视角
  109.6ms vs 13.8ms/单采样 7.1ms；discard 禁 early-z + 多采样深度/覆盖机制
  放大叠层叶卡着色）；且多采样场景深度不可被 compute 采样——nanite HZB
  遮挡剔除静默失效（见 nanite 运行时 setOcclusionSource 的 warn）。
- **植被台架固定组合**：`enableNativeWebglAntialias: false` +
  `postEffects.antialiasing: "smaa"`（createExampleMap 已透出前者）。
  TAA 因叶卡高对比闪烁的时域拖影被否决；纯几何场景可显式 opt-in MSAA。
- **Early-Z 预通过（UE r.EarlyZPass 同款）留作备选**：当前单采样下重载
  视角 GPU 3.7~7.1ms，预通过净收益≈0；场景规模再上量级时再上。实现要点
  （若要做）：masked 深度 prepass 写深度 + 主 pass depthWrite=false（保
  early-z），prepass 与主 pass 的 alpha 阈值/覆盖率衰减必须完全一致。
- **测量方法论**：rAF 间隔≠呈现帧率（Chrome Frame Rate 表为真值）；GPU
  执行时间用 rAF 内 `await device.queue.onSubmittedWorkDone()`；可按需
  `beginAnimation()` 维持连续渲染。
- **AA 三模式**（2026-12-12 定案）：`"fsr"`（默认，仅 WebGPU；WebGL 回退时 VRM
  走原链路）、`"taa"`、`"smaa"`。TAA 的缩放拖影已修（速度 MRT 的相机平移项，见 FSR 节）。
  **TSR 已移出主线**，存档在 `feature/tsr-experimental`。

## TSL / WebGPU 通用坑（2026-12-08 在 TSR lane 向量移植中实测；TSR 已移出主线，坑仍适用）

- **Lazy LDS reads alias**: `workgroupArray.element(i)` is a *lazy* node evaluated where it is used.
  With one shared exchange buffer, a later stage's write silently replaces an earlier stage's
  neighbour read (every level ends up seeing the last field). Fix: `.toVar()` every LDS read at the
  exchange (`exchangeVertical`, `ldsAt`). Symptom: chain output ~0.5× input; CPU parity fails everywhere.
- **StorageTexture resize does not invalidate bind groups**: `dispose()` + `image.width/height` change
  is not enough; previously-created compute bind groups keep sampling the old GPUTexture. Fix:
  `tex.needsUpdate = true` after the size change (version bump -> updateTexture -> generation -> rebuild).
  Detect: after a canvas resize, kernel reads differ from a `copyTextureToBuffer` readback of the same texture.
- **`subgroupShuffle` operand typing**: TSL infers the result type from the shorter of (value, id).
  `subgroupShuffle(float, uint)` is typed `int`, so the float is numerically converted (`i32(...)`) and
  every value < 1 truncates to 0. Fix: shuffle the raw bits — `bitcast(subgroupShuffle(bitcast(v,'uint'), id), 'float')`, id as uint.
- **Readback decode**: `DataView.getUint16(off)` defaults to **big-endian**; f16 readbacks must pass `true`.
  Wrong endianness looks like plausible tiny floats (0x4700 -> 0x0047 = 5e-6), not an obvious error.
- **Bundle staleness**: after editing, wait for webpack to finish before driving the page (a syntax error in
  one edit leaves the dev server serving the previous bundle and every measurement is meaningless).
