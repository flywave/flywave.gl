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
        antialiasing: "none" | "taa" | "smaa"   // 互斥；旧 taa 布尔已废弃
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
- `atmosphereParams`（rayleigh/mie 等）改动触发 LUT 重建（一次性卡顿）。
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

## TSR（UE 5.8.4 时域超分：2026-12-07 移植 / 审核，2026-12-08 LDS 平铺重写）

文件：`vrm/effects/tsr.ts`（`TemporalSuperResolutionNode`）+ `vrm/effects/tsr/`
（`common` 数学库、`uniforms`、`dilate`、`reject`、`moire`、`tile`、`history`、
`spatialAA`、`build`）。主题开关 `postEffects.antialiasing: "tsr"`
（仅 WebGPU；`screenPercentage` < 100 时场景 pass 低分辨率、TSR 放大）。
UE 参考全部在 `Engine/Shaders/Private/TemporalSuperResolution/` 与
`TemporalSuperResolution.cpp`（3780 行）。

**每帧 pass 顺序**（= `TemporalSuperResolution.cpp` 的 AddTSR 流程）：
MeasureFlickeringLuma（flickering 开）→ ClearPrevTextures（atomic 计数清零）
→（history 失效时）ResetTemporalA/B/C 清历史资源 → DilateVelocity
（3×3 深度/速度膨胀、静止速度、FindClosestDepthOffset、双边 jacobian、
深度边缘浏览、reprojection field 编码、moving mask）→ DecimateHistory
（散点最近遮挡 atomic、Catmull 重投影 guide/moire、bitmask、hole-fill 向量）
→ PrepareScene → Exposed → **moire 平铺链**（C2 / Stat / MedianMax / Final）
→ **MeasureRejection 平铺链**（C2 共享 / StatA / StatB / Final）→ GuideUpdate
（含 resurrection reprojection-field 覆写）→ SpatialAntiAliasing（AAQ 1/2）
→ UpdateHistory（ping-pong 图集）→ ResolveHistory（仅当 history 分辨率 ≠ 输出）。
q2 每帧 17 次 `compute`（旧分阶段实现 27 次）。

**执行模型：UE 的 LDS 分阶段交换，不再是分阶段全局纹理**（`tsr/tile.ts`）：
UE 的 `RejectShadingCS` 把每个 3×3 算子的**当前级**值写进 LDS
（`Write1x3CenterToLDS` → `GroupMemoryBarrierWithGroupSync` →
`AccessNeighborTexels3x1`），邻居半径恒为 1、链深不放大 halo。WebGPU 版用
`workgroupArray` 复刻：16×16 workgroup（能量核 14×14）、每级一次 barrier、
每级值只算一次。只有后续 pass 真正消费的阶段结果留在 VRAM：`c2iA/c2hA/
c2iB/c2hB`、`energyA/deltaA/energyB/deltaB`、`rejA/rejB`、`mC2/mBlur/mStat/
mMax + moireError`；其余中间量全在共享内存里。实测单像素全局流量从约
4–5KB/帧降到几百 B/帧。

- **workgroup 共享内存**：最宽核（InputC2）需要 32KiB。`MapView` 把适配器的
  `maxComputeWorkgroupStorageSize`（≥16384 时）并入 requiredLimits；取不到
  32768 的设备自动退到 10×10 tile（所有核 ≤16KiB，算子数学不变）。
- **History 目前用 rgba16f 2D 图集竖向叠 FrameStorageCount 个 slice + 双图集
  乒乓**。根因只有一条：**可写的 2D 数组纹理在 WebGPU 不存在**（Dawn 的
  `textureStore` 只有 1d/2d/3d，原生 WGSL 实测），只能 2D 竖叠。
  **格式不是限制**（2026-12-08 在 IAB/Metal 实测更正）：适配器
  `texture-formats-tier1` + `rg11b10ufloat-renderable` 下，`rg11b10ufloat`、
  `r16float`、`rg16float` 都可作 storage 且可双线性采样（实派发无 validation
  error）。所以 UE 的 R11G11B10 历史（4B/texel）可以照搬，rgba16f 只是当前
  实现的保守选择，尚未切换。
- **图集上限**：`histH × F ≤ maxTextureDimension2D`。`MapView` 已把适配器的
  `maxTextureDimension2D` 并入 requiredLimits（本机 16384 → Epic 200%×4 slice
  的输出高度门槛 2048）。再往上要把 slice 排成 ⌈√F⌉ 列近方形网格
  （未做；UV 映射从"V 偏移"换成二维 scale/offset）。
- **时序资源必须先清零**：WebGPU storage texture 初值未定义（半浮点位型可能是
  NaN），而 TSR 在首帧、以及 ring 里尚未写过的 slice 上会**先采样后写入**
  （guide / moire 历史）。UE 靠 RHI 新分配 RT 的确定性内容规避。现在
  `historyValid == false` 的帧先派发三个清零核（guide+reprojGuide+moire+
  reprojMoire；四个 history 图集；aaOffset+rejection+decimateMask）。
- 32 位编码负载（boundary/jacobian/hole-fill/AA offset）走 **rgba8 字节
  打包** + 纯浮点 decode。**storage 纹理每 pass 上限不是 4**（2026-12-08 实测
  更正）：设备默认 4 是从未申请导致的，适配器报 `maxStorageTexturesPerShaderStage
  = 8`（同时 `maxComputeInvocationsPerWorkgroup=1024`、`subgroups`、
  `shader-f16` 都在），在 MapView requiredLimits 里请求即可。UE 的
  RejectShading 是 **一个 pass 7 个 UAV**，对齐后可以一次写完（guide/moire/
  rejection/field vector/field jacobian/sceneColor/LDR luma/AA mask = 8）。
  当前的 18 个 pass 是被这个"以为只有 4"的假设逼出来的分阶段。
- ResolveHistory 用 UE `DIM_NYQUIST_WAVE_SIZE=0` 的参考路径（4×4
  Mitchell-Netravali，B=C=1/3）。100% history 时 `hist==out`，与 UE 一样
  **不派发 Resolve**（UpdateHistory 直接写 output）；只有 200% 才走 Resolve，
  且必须读**本帧写入的目标图集**的 current slice。
- 无镜头畸变 LUT、无单独 translucency（引擎颜色已是合成色，等价
  BlackAlphaOneDummy）、无 alpha 通道、不生成输出 Mip1。
- **ThinGeometry 编译关闭**：UE `r.TSR.ThinGeometryDetection` 默认 **0**
  （只有 `r.Nanite.Foliage` 非 0 才自动开），且 coverage 生产走 GBuffer
  着色范围，本引擎无对应物；与 UE 在 `DIM_THIN_GEOMETRY_DETECTION=0`
  下绑定 black dummy 的行为一致。相关 uniform 保留但恒为 0。

**质量档**（`sg.AntiAliasingQuality`，BaseScalability.ini 原文）：

| quality | history% | UpdateQuality | Flickering | RejectionAA | ReprojectionField | Resurrection |
|---|---|---|---|---|---|---|
| 0 | 100 | 0 | 0 | 0 | 0 | 0 |
| 1 | 100 | 1 | 0 | 1 | 0 | 1 |
| 2 | 100 | 2 | 1 | 1 | 1 | 1 |
| 3 (默认) | 200 | 3 | 1 | 2 | 1 | 1 |

配置链：`ITSRConfig` 中这 6 项是**可选**的——MapRenderingManager / VRM /
MapView 默认值都不写它们，由 `TemporalSuperResolutionNode.setConfig` 按
`quality` 套 profile；主题显式给值则覆盖（lab 的 quality 滑杆会先套
`TSR_QUALITY_PROFILES` 再允许单项微调）。不要把六项写回默认值，否则
quality 永远不生效。

**实机验证**（fx-post-effects-lab / IAB WebGPU / Metal，2026-12-08 重写后）：
- q0/q1/q2/q3 全部编译并跑通：q1 起 `StatB`，q2 起四个 moire 核，q3
  hist=2560×1440 并派发 `ResolveA/ResolveB`；输出纹理无 NaN、无 Inf。
- 逐级回读（正确按纹理类型取 4/8/16 B/texel）：exInput/c2/energy/rejA/rejB/
  mC2/mBlur/mStat/mMax/rejection/decimateMask 全部有限；运动 80 帧后
  rejA ∈ [0,1] 且有 4% 以上像素 <0.9，rejB 同样有效；decimateMask 字节在
  运动中非零（0x10 resurrection-offscreen 位）。
- 25% 上采样（320×180 → 1280×720）视觉正确，无 16px tile 接缝。

**开销实测（2026-12-08，GPU 硬件时间戳；此前的差分法数字作废）**：
测法：`renderer.backend.trackTimestamp = true` → 每帧后
`renderer.resolveTimestampsAsync('compute')`，读
`backend.timestampQueryPool.compute.timestamps`（uid=`c:…:<nodeId>:f<frame>`），
按 node id 映射回 `node.kernels` 的 key。这是纯 GPU 时间，不含 CPU 提交。

1440p（2560×1440，q2@100，三次一致）：**TSR 合计 45.0–54.0ms（中位 45.6）**，
逐 kernel：StatA 5.7、StatB 5.0–5.9、Final 3.5–4.6、Decimate 3.0–4.4、
Update 3.4–4.4、Dilate 2.8、moireFinal 2.4、moireStat 2.2、C2A 2.2、
C2B 2.3、moireC2 1.8、Exposed 1.8、Guide 1.6、Luma 1.6–2.7、Prepare 0.8、
moireMedianMax 0.7、Clear 0.6、SpatialAA 0.6。
q0 = 24.0–24.7ms，q1 = 35.3–38.7ms，q2 = 45.0–54.0ms →
**resurrection+AA ≈ +13ms，moire ≈ +8.4ms**。场景+后处理只有约 4ms
（45.6+4≈50ms ↔ 实测 20fps，自洽）。
720p（1280×720）q2 合计 **11.3–12.3ms**，场景约 4ms → 60fps 封顶；各 kernel
0.2–1.3ms，最大 StatA/StatB 各 1.25ms。

**UE 的真实执行模型（`TSRConvolutionNetworkPass.ush`/`LaneVectorization.ush` 实证）**：
- 32×32 tile；wave=32 时 `LANE_STRIDE_X=1`、`LANE_STRIDE_Y=2`（fp16 平台 4），
  `LANE_COUNT_X=32`、`WAVE_COUNT_Y=16` → **512 线程/workgroup、每 lane 2 像素**；
- 3×3 邻居交换走 **wave shuffle**（`AccessNeighborTexels3x1/1x3`，WAVE_COUNT_X==1 时
  全用 `WaveAccessNeighborElement`），LDS 只用于 VGPR despill（fp16 8KB）；
- `TileOverscan` 由 C++ 传入（本地稀疏检出无 C++）；按 RejectShading 的依赖半径
  （final 对 C2 半径 4、C2 对输入半径 2）可推出 overscan 至少 6，即 32×32 tile 里
  只有 20×20 是有效输出；我们目前的“全局纹理读”等价于 overscan=∞，所以正确但慢。
- 结论：**性能差距是执行模型未 port**，不是 UE 不快，也不是 WebGPU 做不到
  （1024 线程、subgroups、8 UAV、r11b10 均已实测可用）。

**与 UE 的未对齐项（都带实测代价）**：
1. **pass 数 18 vs 7**：UE 的 RejectShading 一个 pass（7 UAV，含 moire/两条链/
   guide/field）在 LDS 数组模型下放不下——依赖半径逐级放大（final←median r1←
   energy r2←blur/tv r3←c2 r3←inner r4←input r5），T=8 需 ≈63.5KB、T=4 仍
   ≈32.8KB。UE 靠 lane-vector 寄存器交换 + overscan，不是 LDS 数组。
2. **resurrection B 链无条件计算**：C2B 2.3 + StatB 5.9 ≈ 8.2ms@1440p；UE 用
   `IsWorthMeasuringRejectionOfResurrectedFrame` 按 tile 条件跳过。
3. **moire 链 4 个 pass** ≈ 8.3ms；UE 在 RejectShading 内联。
4. **StatA/StatB/Final 分开**（合计 15.7ms@1440p）：energy/delta/rej 中间纹理
   的写读往返；UE 一个 pass 内完成。合并实验（4 输出）实测 18–19fps vs 19.6–19.9，
   无收益且掩码编码回归，已回退。
5. **历史/guide 是 rgba16f（8B）**，UE 是 R11G11B10（4B）：Decimate 4.3、
   Update 4.1、Guide 1.6 里有约一半是多余带宽；适配器实测 rg11b10ufloat 可写可
   过滤，切换还差 UE 的 quantization-error 常量（C++ 不在稀疏检出）。
6. **1 像素/线程**，UE 每线程 4 像素 + wave 交换：所有 pass 的 ALU/LDS 效率差。
7. **Dilate 实现不同**（我们 atomic+closest-occluder；UE tile/velocity 5 UAV 路径）。

**移植/审核硬坑（全部踩过，改前先看）**：
- **TSL 没有 shader 级 `return`**：`If(cond, () => { return; })` 只是从 JS 回调返回，
  生成的 WGSL 是**空 if 块**，后续计算照常全量执行（实测捕获 WGSL 证实）。要“跳过”
  必须把每个阶段包进 `If(uniformGate)`、`workgroupBarrier` 留在分支外；或重构成条件
  表达式。这一条曾让 UE 的 B 链条件执行完全失效（flag=0 仍满额跑 C2B/StatB）。
- **AA mask 的归属**：UE 在 RejectShading 里算 `ShouldSpatialAntiAlias`
  (`bAliasingIsVisible && (RejectionBlendFinal<0.25 || (isDisoccluded && !bResurrect))`)
  并写 AntiAliasMask；SpatialAA 只消费 mask + LDR luma。我们把它写进 rejection.a 的
  bit2（bit0=未遮挡、bit1=resurrect），SpatialAA 只读位不重算（省 18 次采样，0.52→0.33ms）。
- **LDS 级交换的三条铁律**：①每个 workgroup 数组在读取前必须**整块写完**
  （未写槽是未定义值；填充循环用 `localIndex + k·tile²` 跨步覆盖 side² 个
  槽）；②`workgroupBarrier()` 之前**不能有 early return**；③tile 边缘的
  halo 要用 clamp 后的世界坐标填充，下标映射（stage 坐标系差 1/2 像素）
  逐级核对。
- **同一 pass 不能既采样又写同一纹理**：清零核的边界必须来自 uniform，
  用 `textureSize(目标纹理)` 会让整次派发被 WebGPU 校验静默丢弃（不报错、
  写入全无）。
- **回读探针必须按纹理真实字节宽度解码**：moire/reprojMoire/rejection 是
  rgba8unorm（4 B/texel），f16 纹理是 8 B。把 u8 当 f16 解码会凭空造出
  NaN 和 60000 级"垃圾值"，据此判定的"NaN bug"是假的。
- **帧外 `renderer.compute()` 是静默空操作**（引擎既有陷阱）；验证内核写入
  必须走 `updateBefore` 内的派发路径。
- **JS 负数位掩码常量是 float 常量**：`x.bitAnd(~0xf)` 的 `u32()` 转换是
  实现定义，Metal 上得 **0** → 整个深度被抹成 0 却不报错。必须写
  `bitAnd(uint(0xfffffff0))`。
- **i32 节点的 `>>` 是算术移位**：PCG 随机入口不 `.toUint()` 会让一半随机数
  变负。任何 `shiftRight` 前确认左值是 uint。
- **jitter 方向**：UE 的投影抖动让内容**右/下移 +J 像素**，TSR 用
  `InputPPCo = UV×Size + J`；three 的 `setViewOffset(+off)` 让内容左/上移，
  所以偏移要取负，否则历史重投影每帧偏 2×jitter（最大约 1 像素）。
- `setTransform` 只能吃原始 `{sx,sy,bx,by}`：传 uniform 包装对象 `sx` 是
  undefined → NaN（曾把整个 resurrection 重投影变成噪声）。
- 每个输入分辨率纹理**必须**出现在 `ensureSizes` 的尺寸列表里（moire 历史
  曾一直是 1×1，所有像素共享一个纹素）。
- **moire 的 C2 通道序**：UE 是 `Concatenate(InputC2, InputLumaModification,
  HistoryC2)`（TSRShadingAnalysis.ush:291）。旧分阶段实现写成
  `(inputC2, historyC2, lumaMod)`，消费端却按 UE 序读 `.g`=lumaMod、
  `.b`=history、`.b`=lumaMod（final），filtered history 与 luma 修正被互换。
  平铺核已按 UE 序存储/读取（`.r` input、`.g` lumaMod、`.b` history）。
- rejection 纹理 `.a` 是 UE 的 **2 位输出掩码**（bit0=未被遮挡，bit1=
  resurrect），不是 decimate 掩码原字节；消费端按 UE 语义解码。
- `vec2.add(scalar)` 会广播到两个分量（kernel 采样点 1 只该移 X）。
- `loadTex` 用纹素中心 `texture()` 采样：换成 `textureLoad` 在 Apple GPU 上
  反而慢 18%。
- `MitchellNetravali` 的 `if (d < 1)` 是每像素值，不能写 JS 分支（Node 无
  valueOf → 权重 0 → `0 * node` 变 NaN → WGSL 出现 `NaN` 字面量，Resolve
  管线编译失败并卡死渲染线程）；必须 TSL `select`。
- `t.movingMask` 这类参数在重排纹理预算时容易留成 undefined；moving mask
  真源是 `dilateAux.b`。
- 下游 `.sample()` 需要 `convertToTexture(tsrNode)`；setup 里必须
  `outputTexture(this, tex)` 注册；嵌套 `convertToTexture` 的 before/after
  回调不可靠 → 由 VRM 在 `pipeline.render()` 前后显式
  `m_tsrNode.beginFrame(renderer)/endFrame()`。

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
| `examples/src/fx-post-effects-lab/` | 全部 postEffects 联调台：SSR/SSAO/AA（none/taa/smaa/**tsr**）/锐化/AE/**Local Exposure**（网格局部曝光）逐项开关 + `__postLabDebug.mapView` 自动化钩子 |
| `examples/src/cloud-mapview/` | AA 运行时切换、太阳时刻滑杆、toneMapping 时序处理（"VRM 可能还没建"） |
| `examples/src/cloud-render/` | 脱离 MapView 的独立云渲染预览（验证云节点本身） |
| `examples/src/3dtiles-terrain-overlay/` | 数据源级 translucentDepth（地下半透明） |
| `examples/src/3dtiles-animation/` | antialiasing + toneMappingExposure/Mode 组合 |

## AA 决策（2026-12-02 定案）

- **引擎默认**：`enableNativeWebglAntialias` = **false**（was true）；
  `MapRenderingManager.antialiasing` = **"smaa"**（was "none"）——未显式指定
  AA 的应用走后处理 SMAA，而不是完全无抗锯齿。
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
- **TSR opt-in**：`antialiasing: "tsr"` 仅 WebGPU；WebGL 回退时 VRM 会
  dispose TSR 节点并走原链路。TSR 自带时域累积，吃掉抖动/闪烁，适合静态
  或慢速相机；地图快速旋转时 `quality` profile 会降 history 权重（见上节）。

## TSR lane-vector port pitfalls (2026-12-08, all verified on device)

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
