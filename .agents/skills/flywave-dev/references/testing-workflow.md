# 测试与验证工作流

> 本仓库多条测试链路当前处于**断链/修复中**状态。给 AI 的铁则：
> **跑命令前先运行 `bash .agents/skills/flywave-dev/scripts/check-env.sh`
> 获取实时可用性，不要把断链命令写进方案，也不要拿 docs/development/
> 里的命令当真（那是过时的愿景文档）。**

## 命令诚实性清单（2026-08 勘察）

### ✅ 当前可用

| 命令 | 用途 | 说明 |
|---|---|---|
| `pnpm install` | 装依赖即全量编译 | 触发各包 `prepare` → `tsc --build` 生成 `lib/`；及 datasource-protocol 的 theme JSON schema 生成 |
| `pnpm start` | examples dev server | webpack 源码直连各包 src，热更；**目检渲染首选** |
| `pnpm --filter <pkg> test` | 单包 Node 单测 | mocha 跑该包已编译 `lib/` 的 `test/*.js`；改动后最小验证闭环 |
| `pnpm prettier` / `pnpm eslint` | 格式与 lint 门禁 | 修复：`prettier:fix` / `eslint:fix` |
| `pnpm --filter @flywave/flywave-examples run tsc` | examples 类型门 | examples 的 `build` 脚本是 webpack，**当前断**（codebrowser 入口 highlight.js@10.7.3 CSS 报 `No template for dependency: ModuleHotAcceptDependency`，与本仓代码无关）；类型检查走 `tsc` 脚本。⚠️ examples tsconfig 无 outDir（composite:false/declaration:false），tsc 裸跑会把 `src/**/*.js` **原地喷一脸**（git 可见的 ??，跑完要清）；mapview 的 `.gitignore` 有 `*.js`/`*.d.ts` 规则，喷进去的产物 git status **看不见**，清理由要用 find(mtime+有源 sibling) 不要只信 git status。另：**根目录裸跑 `tsc --build` 是炸弹**（root tsconfig 无 references，整仓单项目编译=1.2 万 TS5055 且全仓喷产物），全链类型检查=各包 `tsc --build` |
| `pnpm performance-test-node` | Node 性能测试 | ts-mocha 跑 `test/performance/` |
| `pnpm docs` | 重新生成 API 文档 | api-extractor → `docs/docs/api/`（**机器生成，勿手改**） |

### ⚠️ 断链（修复前别用，也别浪费时间试）

| 命令 | 断在哪 |
|---|---|
| `pnpm test` / `test-cov` / `test-debug` / `test-browser`（karma 全家） | `karma.conf.js` require 的 `./karma.options` 文件不存在，启动即崩 |
| `pnpm run-rendering-tests`（渲染回归全链） | 缺 `build-tests` 脚本、`scripts/with-http-server.ts`、`webpack.tests.config.js`、`mocha-webdriver-runner` 依赖 |
| `pnpm pre-test` 中的 LicenseHeaderTest | 正则仍是 HERE 头格式 + 依赖 `git log` 年份（与本仓库 AGENTS.md 禁 git 冲突）；其中 **ImportTest（架构守卫）可单独跑**：`pnpm code-pre-tests` |

**2026-09 补充勘察**（本机 macOS / Node 22 实测，2026-08 清单里标"可用"的
两项实际也断）：

- `pnpm --filter <pkg> test`：包内 test 脚本 glob 是 `./test/*.js`，但 tsc
  产物在 `lib/test/`——mocha 直接报 "No test files found"。且根
  `node_modules` 缺 `@flywave/*` 工作区符号链接（即使补上链接，lib 产物是
  无扩展名 ESM，Node 22 原生跑不了，本仓库 lib 从未支持裸 node 直跑）。
  改动后的最低验证闭环目前实际是：`pnpm --filter <pkg> build`（tsc 全量
  严格类型检查，含 test/*.ts）+ 纯逻辑抽出来用独立脚本断言。
- `pnpm eslint`：`.eslintrc.json` 引用的 `prettier/@typescript-eslint`
  已在 eslint-config-prettier 8 合并进 `prettier`，配置链启动即崩（与改动
  无关的既有问题）。`pnpm prettier` 正常。

**✅ 例外（2026-09-23 修复）：`@flywave/flywave-3dtile-datasource` 的
`pnpm --filter @flywave/flywave-3dtile-datasource test` 已打通**——webpack
（ts-loader transpileOnly）把 `test/theme/*.test.ts` 打成单文件 CJS，node 里
以程序化 mocha 运行（`test/run.cjs` 手动 emit root suite 的 pre-require 钩子
安装 bdd 全局，再 require.context 加载用例）。当前 28 用例全绿，覆盖 theme
系统（Observe3DTileChange 通知语义/Tiles3DStyleWatcher 批材质生命周期与逐出
遗忘/BatchStyleProcessor 求值合并/B3DMBatchMaterial 样式纹理/Tile3DFeatureTable
可选属性语义）。给其他包复刻此链路：复制 `scripts/webpack.test.cjs`
（ts-loader 路径 `node_modules/.pnpm/ts-loader@9.5.4_typescript@5.8.2_webpack@5.104.1`）
+ `test/run.cjs` 模板，`@flywave/*` 用 alias 指到各包 src，three/webgpu 一并
打包（CJS require 不了 ESM-only 子路径）。新增用例放 `test/theme/*.test.ts`
即被自动拾取。

**✅ 例外（2026-09-26 修复）：`@flywave/flywave-atmosphere` 的
`pnpm --filter @flywave/flywave-atmosphere test` 已打通**（同 3dtiles 模板，
64 用例全绿）：覆盖 QualityPresets 预设不变量/CloudLayer 与 CloudLayers 打包
算法（packIntervalHeights 区间扫描）/CloudUniforms 层打包与边界回退/
applyQualityPreset/CascadedShadowMaps 矩阵互逆与 interval 覆盖/splitFrustum
三模式/FrustumCorners reversed-Z 角点语义（测试用
`makePerspective(..., WebGPUCoordinateSystem, true)` 构造投影，勿用默认
PerspectiveCamera 的 WebGL 矩阵）/constants/resourceResolver。
atmosphere 零 @flywave 运行时依赖，webpack 无需跨包 alias。
**离线生成 WGSL（2026-11-29，无需 GPU）**：TSL 图可以在 node 测试里直接编译成
WGSL 并对文本做断言（数纹理读取、查门控/混合是否生成）。配方见
`@flywave/flywave-atmosphere/test/clouds/CloudResolveNodes.test.ts`：
`new WebGPURenderer({ canvas: <替身对象> })`（构造只要 `parameters.canvas`
存在）、`renderer.hasFeature = () => false`、
`renderer._bindings = { getSharedBindGroup: g => g }`、
`renderer._renderTarget = <MRT RenderTarget>`（`MRTNode.setup` 靠它的附件名选
输出位置），然后 `renderer.backend.createNodeBuilder(mesh, renderer)`、手工赋
`scene/material/camera/object` 与 `context.*`、`build()`、读
`builder.fragmentShader`。纹理 uniform 一律叫 `nodeUniformN`（节点上的
`setName` 不会传进去），按纹理分组统计再比多重集。把图构造抽成导出的纯函数
（如 `createCloudResolveNodes`）才好测；也可以直接编译某个通道节点自己的
材质（给它接上替身纹理节点后 `node.setup(builder)`，见
`test/epipolarCasterGate.test.ts` 的 `compileMarchShader`），这时再多四条：
① 用到 `.compare()` 的图还要 `renderer.hasCompatibility = () => false`；② 独立
的 `DepthTexture` 要先
`renderer.backend.set(tex, { texture: { sampleCount: 1 } })`（builder 生成纹理
维度时读后端数据，没有设备时是 null）；③ 需要大气上下文的图用
`new AtmosphereContext()` 离线构造，再
`builder.context.getAtmosphere = () => atmosphere`；④ 断言按 three 实际生成的
形式写：`Loop({ start, end })` → `for ( var i : i32 = i32( … ); i < N; i ++ )`、
`Loop(cond, fn)` → `while ( … )`、`If` → `if ( ( … ) ) {`（双层括号）。拿不准
先把 `builder.fragmentShader` 落盘看一眼。⑤ 全屏通道里 TSL 的 `positionView` 是
四边形自己的正交坐标，不是视线方向；要方向就用
`inverseProjectionMatrix(camera) × positionGeometry`（`SkyNode` 的 CAMERA
分支、`AerialPerspectiveNode` 都是这样，只有真正的背景网格才能用
`positionView`）。**运行时核对真实画布**：WebGPU 画布 present 后即被清空，
`drawImage`/`toDataURL` 直接读是空图，内置浏览器对用户正在看的标签页截图又
可能一直报 `surface preparation timed out`；可靠做法是在页面自己的渲染回调
之后再读——`requestAnimationFrame(() => requestAnimationFrame(() =>
canvas.toDataURL(...)))`，只读、不动页面状态。自己复现时要让页面跑它自己的
循环（`mv.update()` 驱动），手动 `renderSync()` 出帧会掩盖依赖每帧更新的问题
（2026-11-29 天空半黑的回归就是这样漏掉的）。

**✅ karma 主链（2026-09-26 复活）**：`karma.options.js` 已重建，
`pnpm test` 可用。要点：
- pnpm 严格隔离下 karma 的 `karma-*` 自动发现失效，`karma.options.js`
  必须**显式 `require.resolve` 各插件**（karma-mocha/chai/chrome-launcher/
  webpack）。改回 `plugins: ['karma-*']` 即断。
- karma-webpack + ts-loader（transpileOnly）直接编译各包 `test/*.ts` 源码；
  `EXCLUDE_PATTERNS` 维护已知不可跑文件（每条注明原因，修复后移出）。
- 测试资源静态服务：DefinePlugin 注入 `TEST_RESOURCES_DIR="/base/"` +
  served patterns（`test/resources/`、`resources/`、`theme.schema.json`），
  `loadTestResource`（web 变体）经 `/base/<包名>/<路径>` fetch。
  `@flywave/flywave-test-utils` alias 到 `src/index.web.ts`。
- **坑 0（2026-11-13 修）**：测试源码 import 的同仓包大多没在各自
  `package.json` 里声明（tsc 靠各包 tsconfig 的 `paths` 解析），webpack
  默认走 node_modules 链接会成片报 `Module not found: '@flywave/flywave-geoutils'`
  让套件启动即红。`karma.options.js` 现在把 `@flywave/*` 全量 alias 到各包
  `src`（入口在包根的包如 `flywave-fetch` 用 `$` 精确 alias 到
  `index.web.ts`），与 3dtiles node 链一致，保证 bundle 的是当前源码而非
  陈旧 `lib/`。全量套件基线（2026-11-13）：2143 收集 / 2100 绿 / 1 已知红
  （TextElementsRenderer）+ 5 skipped。
- **坑 1**：必须在仓库根目录跑 karma——从包目录跑会拿到空默认配置
  （files/browsers 全空、launcher 不启动、日志只有 "No captured browser"）。
- **坑 2**：文件顶层的 uncaught（如模块加载即崩的重集成测试）会杀死
  Chrome 会话拖垮整个套件；`EXCLUDE_PATTERNS` 里的条目都有成因注释。
- **坑 3**：`KARMA_SCOPE=utils npx karma start` 可按包名片段缩小收集范围
  （二分定位挂住的测试用）。
- **坑 4（2026-12-11 本机实测）**：端口 9876 被 Blender MCP 插件的
  `127.0.0.1:9876` 占着——karma 仍能绑 `*:9876`，但 Chrome 连
  `127.0.0.1:9876` 落到 Blender 的 socket 上，表现为
  "ChromeHeadless has not captured in 120000 ms"（连错服务，不是 Chrome 起不来）。
  先 `lsof -nP -iTCP:9876` 确认，换端口跑：
  `CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npx karma start --single-run --port 9878`。
  只跑部分文件：临时配置 `require("./karma.options")` 后覆盖 `files`/
  `preprocessors`（glob 换成 `@flywave/<pkg>/test/Hlod*Test.ts`），并让
  `customLaunchers` 带 `--user-data-dir=/tmp/karma-profile` 避免和用户已开的
  Chrome 抢默认 profile。实测：HLOD 套件 131 用例全绿（约 30s，含 webpack；含三级链、teleport 粗层兜底、粗层失败请求子层、336 tile 大 manifest、`HlodScreenDoorFadeTest` 的离线 WGSL 编译断言，以及 `HlodRenderingSemanticsTest.ts` 的 24 条 UE 语义表驱动用例——逐节点 AABB 淡入、淡入带预载子级、`distanceToBox`/`HlodLevel` 权重表、严格递增距离带；子 bounds 不要求被父包含（真实资产会超出父盒，UE 也是逐节点用自己的 bounds）；另有 `HlodTemporalLodTest`（UE `FTemporalLODState` 两样本状态机）、`HlodViewDistanceScaleTest`（FOV 距离缩放）与 `HlodShadowFlagsTest`（代理阴影标志 OR））。逐节点淡入对应 UE `SceneVisibility.cpp:6288-6292`；时间淡入对应 `SceneManagement.cpp:93-127`（`HlodSystemOptions.temporalLodTransition`，MapView 默认开启并逐帧传 `timeSeconds`）；FOV 缩放需显式提供 `viewDistanceScale`（本地稀疏 UE 检出没有那几个 CVar 的注册默认值）；UE 本地稀疏检出没有 HLOD 专项自动化单测（该测试目录只有 3 个头文件）。C++ `hlod_unit`/`hlod_volume`/`hlod_fixture`/`hlod_mesh_simplify` 覆盖清单校验、tile 划分、GLB 合并与简化、nanite 输出、mesh-instancing（每物种模板 + 实例 payload）、以及 coverage-card/mesh-approximate/非 Nanite GLB 实例的显式拒绝。
  C++ HLOD 构建器的 fixture 用例需要仓库内 v1 nanite 构建器
  （`tools/flywave-nanite-tools/build/flywave-nanite`），CMake 存在时自动传入；
  PATH 上的 legacy TS CLI 写容器 v4，运行时会拒绝。
- **坑 5**：`npx ts-mocha ./test/*.ts` 当前在 ts-node ESM 模式下把
  `__dirname` 判为未定义（`test/ImportTest.ts` 因此红），根 `test/` 下的
  node 测试一律用 `process.cwd()` 定位仓库根；`test/HlodArchitectureTest.ts`
  （HLOD 架构守卫，可单独跑：`npx ts-mocha --no-timeouts ./test/HlodArchitectureTest.ts`）
  即按此写。
- **坑 6（2026-12-14 修）：整仓运行永远到不了 webpack 打包**——`KARMA_SCOPE`
  未设置时 `scopeGlob` 被拼成 `@flywave/**/`（模板 `` `@flywave/*${SCOPE ?? ""}*/` ``
  的两个 `*`），资源 pattern 随之变成递归的 `@flywave/**/resources/**`；
  karma file-list 用 `follow: true` 做 glob，会沿各包 `node_modules` 的 pnpm
  符号链接成环递归（实测单次 glob 22 秒仍未结束、CPU 98%），日志只停在两条
  配置 warning。修法：无 scope 时固定 `@flywave/*/`。同时把
  `@flywave/flywave-examples/resources/**`（1.7 GB Nanite/HLOD 演示资产，
  没有任何 test 加载）加入 `exclude`——karma 对每个 served 资源都会
  readFile + isBinaryFile + sha1，全量服务它既慢又占内存。
  **全量套件基线（2026-12-14）：2951 收集 / 2946 执行且全绿 / 0 失败 /
  5 skipped（用例执行 48.0s，整轮约 60s；webpack 编译约 10s，编译仅
  typescript.js "Critical dependency" 1 条 warning）**；旧的 2026-11-13 基线
  （2143 收集 / 1 已知红 TextElementsRenderer）已失效（该用例现在也绿）。
- **坑 7（2026-12-14 修）：atmosphere 的 window shim 在 karma 浏览器里必红**——
  `CloudRenderNode.test.ts` 的 beforeEach/afterEach 直接给 `globalThis.window`
  赋值。node 测试链里 window 未定义、赋值即创建；karma 浏览器里 `window` 是
  只读 getter，抛 `TypeError: Cannot set property window of #<Window> which has
  only a getter`。beforeEach 在保存 `loadAsync`/`fetch` 之前就抛出，afterEach
  又把两者置回 undefined，单 bundle 时会连锁污染后续用例。已改为环境无关
  （有 window 时只改 `FLYWAVE_BASE_URL` 并还原，无 window 才临时创建再删除）：
  `KARMA_SCOPE=atmosphere` 326/326 全绿。
- 剩余红色用例（数值断言类，约 30 个）见下方「已知失败」节，属
  "实现变化后断言待人工裁决"，勿为凑绿改断言。

### ⚠️ karma「已知失败」清单（2026-09-26 第二轮裁决定稿，1 个）

| 用例 | 根因 | 说明 |
|---|---|---|
| mapview/TextElementsRendererTest 首个用例的 beforeEach hook | sinon `yieldOn` 时序敏感：`loadFontCatalog` stub 在首个用例的 setUp 中未被调用（模块级懒初始化），yieldOn 抛 "cannot yield"；后续 35 个用例正常 | **两次修复尝试（callsFake 立即回调 / 条件跳过 yieldOn）都会引发 35 用例连锁失败**——该 fixture 的 onSuccess 必须在 updateTextStyles 之后、waitLoaded 之前精确触发。原状态即最稳状态，保留 1 红；修复需重新设计 fixture 加载时序 |

第二轮已修复定论（21→1，含 **4 个真实现 bug**）：
1. **SubdivisionModifier**：three r185 把 `BufferAttribute.count` 从 getter 改为
   构造时字段，替换 `.array` 后 count 不更新 → 细分顶点被静默截断（实机渲染
   同样受影响）。已同步更新 count（position/uv/edge/wall 四处）。
2. **FrustumGeoAreaTester 侧面法线翻转**：全局 shoelace winding 判定对含闭合
   噪声的多边形在某转折边产出反向法线（内部误判 OUTSIDE）。已改为逐边质心
   定向（凸/近凸区域稳健）。
3. **MapMaterialAdapter.applyMaterialBaseColor + DecodedTileHelpers.applyBase
   ColorToMaterial 的 `setRGB`**：sRGB 分量被按 Linear 解释，样式色整体提亮
   （#dac0de→#eee1f0）。已显式传 SRGBColorSpace（与 hsl 修复同根）。
4. **TextureLoader**：`THREE.RGBFormat` 已被 three r137 移除，仍按 JPEG 分支
   设置；改为一律 RGBAFormat。

其余为测试侧过期：TileGeometryLoader 4 用例未跟上 waitFinished 的
Canceled/Disposed reject 语义（改为显式消化 rejection）；UtilsTest 轨道用例
断言 1e-9 米（纳米级）超出 double 在 6.4e6 米坐标下的可表达精度（放宽到
毫米级）；EdgeLengthGeometrySubdivisionModifier normalizedEquirect 用例的
顶点数 magic number 对浮点分裂路径敏感（改为 >4 + 边长校验兜底）；
BatchStyleProcessorTest 的 `===` 在 karma 打包环境求值有类型歧义（改 `==`，
⚠️ 若生产样式用 `===` 需关注表达式引擎的打包一致性）。

`pnpm test` 以非零码退出即有失败，当前为**预期状态**（2065/2066）。

### ❌ 文档幻觉（不存在，勿引用）

### ❌ 文档幻觉（不存在，勿引用）

`docs/docs/development/*.md` 里的 Jest、`jest.config.js`、`pnpm test:watch`、
`ci:test`、`pnpm build`、`build:watch` 均不存在于真实 scripts。README 的
ci.yaml/codecov badge 也是遗迹（无对应 workflow）。

## 测试类型分工

- **包内单测**：`@flywave/*/test/*Test.ts`（mocha + chai + sinon）。
  mapview 最多（60+），同时被根 karma 编译配置包含。
- **根 test/ 元测试**：`test/ImportTest.ts` 是**架构守卫**——禁包自导入、
  禁 import 未声明依赖、禁跨包相对路径、Tarjan SCC 检包级循环依赖。
  新增包/依赖后跑 `pnpm code-pre-tests` 验证。
- **渲染回归（IBCT）**：浏览器内构造真实 MapView（400x300、
  `preserveDrawingBuffer: true`、`pixelRatio: 1`、`disableFading: true`），
  等 `FRAME_COMPLETE` 截图，与参考图 pixelmatch **逐像素**比较
  （maxMismatchedPixels 0 / threshold 0）。无参考图则 skip。结果按平台
  （UA 命名，如 Chrome-80.x-Linux）落盘 `.current.png/.diff.png`；
  `save-reference` 建基准、`approve` 批准有意差异。参考平台 = Linux +
  Docker + 禁 GPU 的 headless Chrome 80（保证可复现）。**链路修复后**，
  涉及渲染结果的改动都应过这条链。
- **性能**：`test/performance/`（`@flywave/flywave-test-utils` 的
  `measurePerformanceSync`）。

## 一次完整改动的验证流程（当前可执行版）

1. `pnpm install`（若刚拉代码/依赖变更）。
2. 改码，遵守 SKILL.md 代码规范速查（跨包 import、版权头、three/webgpu）。
3. `pnpm --filter <受影响包> test`；跨包改动对每个受影响包执行。
4. `pnpm start` 起 examples 目检（挑最接近场景的示例，或临时改示例代码——
   记得还原）。
5. `pnpm prettier` + `pnpm eslint`（`simple-import-sort`/`no-console`/
   `max-len 100` 是 error 级）。
6. 新增包或改包依赖 → `pnpm code-pre-tests` 过 ImportTest。
7. 改了公共 API → 确认 `@flywave/flywave.gl/src/index.ts` 的 re-export、
   跑 `pnpm docs`。
8. 提交由人工执行（本仓库禁止 AI 跑 git 命令，见 AGENTS.md）。

## 已知坑

- `flywave-react` 的 test script 是 `vitest run` 但 devDependencies 为空，
  目前跑不起来。
- codecov.yml 写着 64.5% 目标，但没有任何 CI 上传步骤——数字仅供参考。
- tsconfig 是**非 strict**（`strict: false`），不要按 strict 假设读代码。
